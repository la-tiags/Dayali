//! Moteur de synchronisation DayaliCompagnon (tranche 1 : rappels).
//!
//! Protocole (docs/DAYALI-COMPAGNON.md §5) : **récupération → application
//! locale → poussée**. L'ordre compte : on ne peut décider ce qui doit être
//! poussé (le plus récent gagne) qu'après avoir vu l'état distant.
//!
//! Règles absolues :
//!  - aucune écriture locale ne contourne `services::reminders::save` :
//!    précondition par hash, copie `.conflict-*` en cas de refus, suppression
//!    = déplacement en corbeille ;
//!  - les suppressions sont douces des deux côtés (`deleted_at` à distance,
//!    corbeille en local) ;
//!  - le client distant est abstrait derrière le trait [`RemoteStore`] :
//!    aucun appel réseau dans les tests (le mock tient en mémoire) ;
//!  - les curseurs avancent seulement sur ce qui a réussi ; un échange en
//!    échec ne fait rien avancer (le suivant recommence, idempotent) ;
//!  - `sync.json` est réécrit par l'appelant (commande), avec la précondition
//!    lue avant l'échange : si le fichier a changé entre-temps, l'écriture
//!    échoue et les curseurs ne bougent pas (le travail local, lui, est déjà
//!    appliqué et idempotent).
//!
//! Chiffrement : aucun. Les données partent en clair (TLS) vers Supabase et y
//! sont stockées en clair (voir docs/DAYALI-COMPAGNON.md §9).

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use chrono::{DateTime, TimeZone, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

use crate::error::{DayaliError, ErrorCode};
use crate::models::common::{is_uuid, parse_iso, to_iso};
use crate::models::reminders::{Reminder, ReminderStatus};
use crate::models::sync::SyncBinding;
use crate::services::{day as svc_day, reminders as svc_reminders};
use crate::vault::fs as vault_fs;

/// Fichier de liaison, relatif à la racine du vault.
pub const SYNC_FILE: &str = ".dayali/sync.json";
/// Plafond de lecture de `sync.json`.
pub const MAX_SYNC_BYTES: usize = 64 * 1024;
/// Recouvrement des curseurs : les requêtes repartent 5 minutes avant le
/// curseur, pour absorber les décalages d'horloge entre machines. L'application
/// est idempotente (comparaison d'instants), donc relire quelques lignes en
/// trop est sans danger.
pub const CURSOR_OVERLAP_MINUTES: i64 = 5;

// ---------------------------------------------------------------------------
// Liaison : lecture / écriture
// ---------------------------------------------------------------------------

/// Lit la liaison du vault. `Ok(None)` si le vault n'a jamais été lié.
pub fn read_binding(root: &Path) -> Result<Option<SyncBinding>, DayaliError> {
    let (text, _) = match vault_fs::read_text(root, SYNC_FILE, MAX_SYNC_BYTES) {
        Ok(found) => found,
        Err(error) if error.code == ErrorCode::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let binding: SyncBinding = crate::services::parse_json(&text, SYNC_FILE)?;
    if binding.schema_version != crate::models::sync::SYNC_SCHEMA_VERSION {
        return Err(DayaliError::schema_invalid(
            "/schemaVersion",
            "schemaVersion de sync.json inconnu",
        ));
    }
    Ok(Some(binding))
}

/// Hash SHA-256 du fichier de liaison, pour la précondition d'écriture.
/// `Ok(None)` si le fichier est absent (première liaison).
pub fn binding_hash(root: &Path) -> Result<Option<String>, DayaliError> {
    match vault_fs::read_text(root, SYNC_FILE, MAX_SYNC_BYTES) {
        Ok((_, file_ref)) => Ok(Some(file_ref.hash)),
        Err(error) if error.code == ErrorCode::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Écrit la liaison de façon atomique, avec précondition.
/// `expected = None` exige un fichier absent (première liaison).
pub fn write_binding(
    root: &Path,
    binding: &SyncBinding,
    expected: Option<&str>,
    at: DateTime<Utc>,
) -> Result<(), DayaliError> {
    let mut binding = binding.clone();
    binding.updated_at = to_iso(at);
    let mut bytes = serde_json::to_vec_pretty(&binding).map_err(|error| {
        DayaliError::internal(format!("sérialisation de sync.json impossible : {error}"))
    })?;
    bytes.push(b'\n');
    let precondition = match expected {
        None => crate::models::common::Precondition::must_not_exist(),
        Some(hash) => crate::models::common::Precondition::hash(hash.to_string()),
    };
    crate::vault::atomic::write_vault_bytes(root, SYNC_FILE, &bytes, Some(&precondition), true)?;
    Ok(())
}

/// État de la liaison pour l'UI (sans jamais exposer un jeton).
///
/// `session_present` dit si une session existe dans le trousseau de **cette**
/// machine : `false` sur une autre machine même si le vault est lié.
pub fn status_of(
    binding: Option<&SyncBinding>,
    session_present: bool,
) -> crate::models::sync::SyncStatus {
    match binding {
        Some(binding) if binding.linked => crate::models::sync::SyncStatus {
            linked: true,
            supabase_host: binding.supabase_url.as_ref().and_then(|url| {
                url.strip_prefix("https://")
                    .map(|host| host.trim_end_matches('/').to_string())
            }),
            user_id: binding.user_id.clone(),
            session_present,
            last_synced_at: [binding.last_pull_at.clone(), binding.last_push_at.clone()]
                .into_iter()
                .flatten()
                .max(),
            known_remote_count: binding.known_remote_ids.len(),
        },
        _ => crate::models::sync::SyncStatus {
            linked: false,
            supabase_host: None,
            user_id: None,
            session_present: false,
            last_synced_at: None,
            known_remote_count: 0,
        },
    }
}

// ---------------------------------------------------------------------------
// Validation de la liaison
// ---------------------------------------------------------------------------

/// Normalise l'URL Supabase (`https://<ref>.supabase.co`, sans slash final).
/// Les instances auto-hébergées ne sont pas supportées en tranche 1.
pub fn validate_supabase_url(raw: &str) -> Result<String, DayaliError> {
    let url = raw.trim().trim_end_matches('/');
    let Some(host) = url.strip_prefix("https://") else {
        return Err(DayaliError::schema_invalid(
            "/supabaseUrl",
            "URL Supabase attendue : https://<ref>.supabase.co",
        ));
    };
    if !host.ends_with(".supabase.co") || host.len() <= ".supabase.co".len() {
        return Err(DayaliError::schema_invalid(
            "/supabaseUrl",
            "URL Supabase attendue : https://<ref>.supabase.co",
        ));
    }
    if host.contains('/') || host.contains(':') || host.contains(' ') {
        return Err(DayaliError::schema_invalid(
            "/supabaseUrl",
            "URL Supabase invalide (chemin, port ou espace interdit)",
        ));
    }
    Ok(url.to_string())
}

/// Décode base64url (sans padding) — le minimum pour lire un payload JWT.
fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let mut values = Vec::with_capacity(input.len() * 3 / 4);
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            values.push((buffer >> bits) as u8);
        }
    }
    Some(values)
}

/// Lit un champ du payload d'un JWT, **sans vérifier la signature** : sert
/// uniquement à distinguer une clé `anon` d'une `service_role` et à lire
/// l'expiration — jamais à faire confiance au contenu.
pub fn jwt_claim(token: &str, claim: &str) -> Option<serde_json::Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64url_decode(payload)?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value.get(claim).cloned()
}

/// `true` si le jeton porte le rôle `service_role` : une telle clé ne doit
/// jamais être stockée dans le vault (elle contourne RLS).
pub fn is_service_role_key(key: &str) -> bool {
    jwt_claim(key, "role").is_some_and(|role| role == "service_role")
}

/// Secondes d'expiration (`exp`) d'un JWT, `None` si illisible.
pub fn jwt_expires_at(token: &str) -> Option<i64> {
    jwt_claim(token, "exp")?.as_i64()
}

// ---------------------------------------------------------------------------
// Lignes distantes
// ---------------------------------------------------------------------------

/// Ligne `reminders` telle qu'échangée avec PostgREST.
///
/// `updated_at` est **lu** (curseurs, comparaisons) mais jamais envoyé : le
/// trigger côté serveur l'impose à `now()` à chaque écriture.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteReminderRow {
    pub id: String,
    pub user_id: String,
    pub vault_id: String,
    pub title: String,
    pub done: bool,
    /// Instant d'échéance RFC 3339 (`Z`), `null` si aucune.
    pub due_at: Option<String>,
    pub list_id: String,
    pub sort_key: Option<String>,
    #[serde(skip_serializing, default)]
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

/// Ligne `agenda_events` (table créée en tranche 1, moteur en phase 2).
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgendaEventRow {
    pub id: String,
    pub user_id: String,
    pub vault_id: String,
    pub title: String,
    pub start_at: String,
    pub end_at: String,
    pub source_feed: Option<String>,
    #[serde(skip_serializing, default)]
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

// ---------------------------------------------------------------------------
// Mapping rappels <-> lignes
// ---------------------------------------------------------------------------

/// Instant d'échéance d'un rappel : `dueDate` + `dueTime` (ou 00:00) dans
/// `dueTimeZone`, sinon le fuseau de la machine. `None` sans `dueDate`.
pub fn reminder_due_instant(
    reminder: &Reminder,
    time_zone: Tz,
) -> Result<Option<DateTime<Utc>>, DayaliError> {
    let Some(due_date) = &reminder.due_date else {
        return Ok(None);
    };
    let date = chrono::NaiveDate::parse_from_str(due_date, "%Y-%m-%d").map_err(|_| {
        DayaliError::schema_invalid("/dueDate", "dueDate invalide dans un rappel local")
    })?;
    let (hour, minute) = match &reminder.due_time {
        Some(time) => {
            let parts: Vec<&str> = time.split(':').collect();
            let hour: u32 = parts[0].parse().map_err(|_| {
                DayaliError::schema_invalid("/dueTime", "dueTime invalide dans un rappel local")
            })?;
            let minute: u32 = parts[1].parse().map_err(|_| {
                DayaliError::schema_invalid("/dueTime", "dueTime invalide dans un rappel local")
            })?;
            (hour, minute)
        }
        None => (0, 0),
    };
    let zone = match &reminder.due_time_zone {
        Some(name) => svc_day::parse_time_zone(name).unwrap_or(time_zone),
        None => time_zone,
    };
    let naive = date
        .and_hms_opt(hour, minute, 0)
        .ok_or_else(|| DayaliError::schema_invalid("/dueTime", "heure d'échéance impossible"))?;
    let instant = zone
        .from_local_datetime(&naive)
        .single()
        .or_else(|| zone.from_local_datetime(&naive).earliest())
        .ok_or_else(|| {
            DayaliError::schema_invalid(
                "/dueTime",
                "heure d'échéance ambiguë ou inexistante dans ce fuseau (changement d'heure)",
            )
        })?;
    Ok(Some(instant.with_timezone(&Utc)))
}

/// Rappel local → ligne distante. Les statuts `cancelled` / `abandoned` ne
/// sont pas représentables : l'appelant les traduit en `deleted_at` (voir
/// [`push_reminders`]).
pub fn reminder_to_row(
    reminder: &Reminder,
    user_id: &str,
    vault_id: &str,
    time_zone: Tz,
) -> Result<RemoteReminderRow, DayaliError> {
    Ok(RemoteReminderRow {
        id: reminder.id.clone(),
        user_id: user_id.to_string(),
        vault_id: vault_id.to_string(),
        title: reminder.title.clone(),
        done: reminder.status == ReminderStatus::Done,
        due_at: reminder_due_instant(reminder, time_zone)?.map(to_iso),
        list_id: reminder.list_id.clone(),
        sort_key: reminder.sort_key.clone(),
        updated_at: reminder.updated_at.clone(),
        deleted_at: None,
    })
}

/// Ligne distante → rappel local.
///
/// `existing` (fichier local, s'il existe) fournit ce que la ligne ne porte
/// pas : `createdAt`, `notes`, `projectId`, récurrence. `effective_list_id`
/// est la liste à utiliser (la liste distante, ou la liste par défaut si elle
/// n'existe pas localement — décidée par l'appelant).
pub fn row_to_reminder(
    row: &RemoteReminderRow,
    existing: Option<&Reminder>,
    effective_list_id: &str,
    machine_id: &str,
    time_zone: Tz,
) -> Result<Reminder, DayaliError> {
    if !is_uuid(&row.id) {
        return Err(DayaliError::schema_invalid(
            "/id",
            "identifiant distant non UUID : ligne ignorée",
        ));
    }
    if !is_uuid(&row.list_id) {
        return Err(DayaliError::schema_invalid(
            "/listId",
            "listId distant non UUID : ligne ignorée",
        ));
    }
    let remote_updated = parse_instant_lenient(&row.updated_at)?;
    let (status, completed_at) = if row.done {
        (
            ReminderStatus::Done,
            // Normalisé au format de contrat (`Z`, millisecondes) : le
            // `updated_at` distant porte `+00:00` et des microsecondes, que
            // `parse_iso` (contrat local) refuserait.
            Some(to_iso(remote_updated)),
        )
    } else {
        (ReminderStatus::Open, None)
    };
    let (due_date, due_time, due_time_zone) =
        due_instant_to_local(row.due_at.as_deref(), existing, time_zone)?;
    Ok(Reminder {
        schema_version: crate::models::common::SCHEMA_VERSION,
        id: row.id.clone(),
        list_id: effective_list_id.to_string(),
        title: row.title.clone(),
        notes: existing.and_then(|reminder| reminder.notes.clone()),
        status,
        due_date,
        due_time,
        due_time_zone,
        project_id: existing.and_then(|reminder| reminder.project_id.clone()),
        completed_at,
        abandoned_at: None,
        recurrence: existing.and_then(|reminder| reminder.recurrence.clone()),
        sort_key: row.sort_key.clone(),
        created_at: existing
            .map(|reminder| reminder.created_at.clone())
            .unwrap_or_else(|| to_iso(remote_updated)),
        // `save` impose `updatedAt = at` à l'écriture ; la valeur ci-dessous
        // sert aux comparaisons avant écriture, pas au fichier final.
        updated_at: to_iso(remote_updated),
        machine_id: machine_id.to_string(),
        extra: serde_json::Map::new(),
    })
}

/// Parse un horodatage distant (PostgREST renvoie `+00:00` et des
/// microsecondes, pas le `Z` millisecondes du contrat local).
pub fn parse_instant_lenient(value: &str) -> Result<DateTime<Utc>, DayaliError> {
    DateTime::parse_from_rfc3339(value)
        .map(|parsed| parsed.with_timezone(&Utc))
        .map_err(|_| {
            DayaliError::schema_invalid("/", format!("horodatage distant invalide : {value}"))
        })
}

/// Échéance locale : `(dueDate, dueTime, dueTimeZone)`.
type LocalDue = (Option<String>, Option<String>, Option<String>);

/// Instant d'échéance distant → `(dueDate, dueTime, dueTimeZone)` locaux.
/// Le fuseau du fichier existant est conservé quand il y en a un, sinon le
/// fuseau de la machine.
fn due_instant_to_local(
    due_at: Option<&str>,
    existing: Option<&Reminder>,
    time_zone: Tz,
) -> Result<LocalDue, DayaliError> {
    let Some(due_at) = due_at else {
        return Ok((None, None, None));
    };
    let instant = parse_instant_lenient(due_at)?;
    let zone = existing
        .and_then(|reminder| reminder.due_time_zone.as_deref())
        .and_then(svc_day::parse_time_zone)
        .unwrap_or(time_zone);
    let local = instant.with_timezone(&zone);
    Ok((
        Some(local.format("%Y-%m-%d").to_string()),
        Some(local.format("%H:%M").to_string()),
        Some(zone.name().to_string()),
    ))
}

/// Égalité des champs synchronisés (hors `updated_at`, qui bouge à chaque
/// écriture serveur). Sert à ne pas re-pousser une ligne qui vient d'être
/// tirée, sinon le trigger `updated_at` distant tournerait en boucle.
pub fn rows_equal_for_sync(local: &RemoteReminderRow, remote: &RemoteReminderRow) -> bool {
    local.title == remote.title
        && local.done == remote.done
        && due_instants_equal(local.due_at.as_deref(), remote.due_at.as_deref())
        && local.list_id == remote.list_id
        && local.sort_key == remote.sort_key
        && local.deleted_at.is_some() == remote.deleted_at.is_some()
}

fn due_instants_equal(left: Option<&str>, right: Option<&str>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => {
            parse_instant_lenient(left).ok() == parse_instant_lenient(right).ok()
        }
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Client distant (trait testable)
// ---------------------------------------------------------------------------

/// Ce que le moteur attend du distant. `SupabaseRemote` l'implémente avec
/// `reqwest` ; les tests utilisent un mock en mémoire.
///
/// Les méthodes sont désucrées en `fn -> impl Future + Send` (plutôt
/// qu'`async fn` en trait) : la borne `Send` est explicite, et le futur
/// reste `await`able comme avant — c'est ce qu'exige la commande Tauri
/// asynchrone qui fait tourner le moteur.
pub trait RemoteStore {
    /// Lignes modifiées depuis `since` (`None` = tout), triées par
    /// `updated_at` croissant. `since` inclut déjà le recouvrement.
    fn fetch_reminders(
        &self,
        since: Option<DateTime<Utc>>,
    ) -> impl std::future::Future<Output = Result<Vec<RemoteReminderRow>, DayaliError>> + Send;
    /// Upsert (création ou mise à jour) des lignes, `deleted_at` compris.
    fn upsert_reminders(
        &self,
        rows: &[RemoteReminderRow],
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
}

/// Résultat du pull : compteurs + lignes récupérées (pour que le push
/// puisse comparer avant d'écrire).
pub struct PullOutcome {
    pub pulled: usize,
    pub pulled_deleted: usize,
    pub conflicts: usize,
    pub warnings: Vec<String>,
    pub fetched: Vec<RemoteReminderRow>,
}

/// Résultat du push.
#[derive(Default)]
pub struct PushOutcome {
    pub pushed: usize,
    pub pushed_deleted: usize,
    pub warnings: Vec<String>,
}

/// Échange complet : pull puis push, curseurs avancés sur le succès.
/// La liaison mutée est rendue par l'appelant avec sa précondition.
pub async fn sync_once<R: RemoteStore>(
    root: &Path,
    machine_id: &str,
    time_zone: Tz,
    binding: &mut SyncBinding,
    remote: &R,
    at: DateTime<Utc>,
) -> Result<crate::models::sync::SyncReport, DayaliError> {
    let pull = pull_reminders(root, machine_id, time_zone, binding, remote, at).await?;
    let push = push_reminders(root, time_zone, binding, remote, &pull.fetched, at).await?;
    let mut warnings = pull.warnings;
    warnings.extend(push.warnings);
    Ok(crate::models::sync::SyncReport {
        pushed: push.pushed,
        pulled: pull.pulled,
        pushed_deleted: push.pushed_deleted,
        pulled_deleted: pull.pulled_deleted,
        conflicts: pull.conflicts,
        warnings,
        synced_at: to_iso(at),
    })
}

/// Erreur « vault non lié » : l'échange exige une liaison active.
fn not_linked() -> DayaliError {
    DayaliError::new(
        ErrorCode::Unauthorized,
        "vault non lié : liez-le dans Réglages → Synchronisation avant de synchroniser",
    )
}

/// Curseur de lecture : 5 minutes avant le dernier échange réussi.
fn cursor_since(cursor: &Option<String>) -> Option<DateTime<Utc>> {
    cursor
        .as_deref()
        .and_then(|value| parse_iso(value).ok())
        .map(|instant| instant - chrono::Duration::minutes(CURSOR_OVERLAP_MINUTES))
}

fn parse_cursor(cursor: &Option<String>) -> Option<DateTime<Utc>> {
    cursor.as_deref().and_then(|value| parse_iso(value).ok())
}

/// Pull : applique les lignes distantes dans le vault.
///
/// - ligne supprimée (`deleted_at`) : suppression locale (corbeille) si le
///   local n'est pas plus récent, sinon conflit (le local sera repoussé) ;
/// - pas de fichier local : création (`save`, sans précondition) ;
/// - fichier existant, distant plus récent : `save` avec le hash courant
///   (un refus écrit une copie `.conflict-*` et compte un conflit) ;
/// - local plus récent ou égal : ignoré.
///
/// Après chaque application, `last_push_at` avance au moins jusqu'à
/// l'`updated_at` local écrit : sinon le push qui suit re-pousserait la même
/// ligne, le trigger distant ferait bouger `updated_at`, et l'échange
/// suivant la retirerait — boucle sans fin.
pub async fn pull_reminders<R: RemoteStore>(
    root: &Path,
    machine_id: &str,
    time_zone: Tz,
    binding: &mut SyncBinding,
    remote: &R,
    at: DateTime<Utc>,
) -> Result<PullOutcome, DayaliError> {
    if !binding.linked || binding.user_id.is_none() {
        return Err(not_linked());
    }
    let user_id = binding.user_id.clone().unwrap_or_default();
    let vault_id = binding.vault_id.clone();
    let fetched = remote
        .fetch_reminders(cursor_since(&binding.last_pull_at))
        .await?;
    let mut outcome = PullOutcome {
        pulled: 0,
        pulled_deleted: 0,
        conflicts: 0,
        warnings: Vec::new(),
        fetched: fetched.clone(),
    };
    let mut max_remote_updated: Option<DateTime<Utc>> = parse_cursor(&binding.last_pull_at);
    let mut applied_local_updated: Option<DateTime<Utc>> = None;

    // Liste par défaut, créée paresseusement si besoin (repli quand la liste
    // distante n'existe pas localement).
    let mut default_list_id: Option<String> = None;
    let mut default_list = |root: &Path| -> Result<String, DayaliError> {
        if let Some(id) = &default_list_id {
            return Ok(id.clone());
        }
        let lists = svc_reminders::list_defs(root, machine_id, at)?;
        let id = lists
            .first()
            .map(|list| list.id.clone())
            .unwrap_or_else(|| svc_reminders::DEFAULT_LIST_ID.to_string());
        default_list_id = Some(id.clone());
        Ok(id)
    };

    for row in &fetched {
        if let Ok(remote_updated) = parse_instant_lenient(&row.updated_at) {
            max_remote_updated = Some(match max_remote_updated {
                Some(current) if current >= remote_updated => current,
                _ => remote_updated,
            });
        }
        let local = match svc_reminders::read_reminder(root, &row.id) {
            Ok(reminder) => Some(reminder),
            Err(error) if error.code == ErrorCode::NotFound => None,
            Err(error) => {
                outcome.warnings.push(format!(
                    "reminders/{}.json : {} — ligne distante ignorée",
                    row.id, error.message
                ));
                continue;
            }
        };

        if row.deleted_at.is_some() {
            // Suppression distante.
            match &local {
                None => {
                    binding.known_remote_ids.retain(|id| id != &row.id);
                }
                Some(local) => {
                    let local_updated =
                        parse_iso(&local.updated_at).unwrap_or(DateTime::<Utc>::MIN_UTC);
                    let remote_updated =
                        parse_instant_lenient(&row.updated_at).unwrap_or(DateTime::<Utc>::MIN_UTC);
                    if local_updated < remote_updated {
                        match svc_reminders::get_file_ref(root, &row.id) {
                            Ok(file_ref) => {
                                match svc_reminders::delete(root, &row.id, &file_ref.hash, at) {
                                    Ok(()) => {
                                        outcome.pulled_deleted += 1;
                                        binding.known_remote_ids.retain(|id| id != &row.id);
                                    }
                                    Err(error) if error.code == ErrorCode::PreconditionFailed => {
                                        outcome.conflicts += 1;
                                        outcome.warnings.push(format!(
                                            "reminders/{}.json : modifié localement pendant la synchro, suppression distante ignorée (conflit)",
                                            row.id
                                        ));
                                    }
                                    Err(error) => {
                                        outcome.warnings.push(format!(
                                            "reminders/{}.json : suppression impossible ({})",
                                            row.id, error.message
                                        ));
                                    }
                                }
                            }
                            Err(error) => {
                                outcome.warnings.push(format!(
                                    "reminders/{}.json : lecture du hash impossible ({})",
                                    row.id, error.message
                                ));
                            }
                        }
                    } else {
                        // Local plus récent : il sera repoussé, la suppression
                        // distante est un résidu d'horloge.
                        outcome.conflicts += 1;
                        outcome.warnings.push(format!(
                            "reminders/{}.json : version locale plus récente que la suppression distante (conflit, le local sera repoussé)",
                            row.id
                        ));
                    }
                }
            }
            continue;
        }

        // Ligne vivante.
        match &local {
            None => {
                // Connu à distance, fichier absent : supprimé localement.
                // Ne pas le ressusciter — le push qui suit marquera la
                // suppression douce à distance (c'est le rôle de
                // `known_remote_ids`). La ligne reste en corbeille locale.
                if binding.known_remote_ids.contains(&row.id) {
                    continue;
                }
                let list_id = if vault_fs::exists(
                    root,
                    &format!("{}/lists/{}.json", svc_reminders::LISTS_DIR, row.list_id),
                ) {
                    row.list_id.clone()
                } else {
                    match default_list(root) {
                        Ok(id) => {
                            outcome.warnings.push(format!(
                                "reminders/{}.json : liste {} inconnue localement, repli sur la liste par défaut",
                                row.id, row.list_id
                            ));
                            id
                        }
                        Err(error) => {
                            outcome.warnings.push(format!(
                                "reminders/{}.json : liste par défaut inaccessible ({})",
                                row.id, error.message
                            ));
                            continue;
                        }
                    }
                };
                match row_to_reminder(row, None, &list_id, machine_id, time_zone) {
                    Ok(incoming) => {
                        match svc_reminders::save(root, incoming, None, machine_id, at) {
                            Ok(_) => {
                                outcome.pulled += 1;
                                applied_local_updated = Some(at);
                                if !binding.known_remote_ids.contains(&row.id) {
                                    binding.known_remote_ids.push(row.id.clone());
                                }
                            }
                            Err(error) => outcome.warnings.push(format!(
                                "reminders/{}.json : création impossible ({})",
                                row.id, error.message
                            )),
                        }
                    }
                    Err(error) => outcome.warnings.push(format!(
                        "reminders/{}.json : ligne distante invalide ({})",
                        row.id, error.message
                    )),
                }
            }
            Some(local) => {
                let local_updated =
                    parse_iso(&local.updated_at).unwrap_or(DateTime::<Utc>::MIN_UTC);
                let remote_updated =
                    parse_instant_lenient(&row.updated_at).unwrap_or(DateTime::<Utc>::MIN_UTC);
                if remote_updated <= local_updated {
                    // Local plus récent ou égal : rien à appliquer.
                    continue;
                }
                // Contenu identique (réécriture distante sans changement,
                // ou ligne déjà appliquée puis relue dans le recouvrement) :
                // ne pas réécrire le fichier pour rien.
                match reminder_to_row(local, &user_id, &vault_id, time_zone) {
                    Ok(local_row) if rows_equal_for_sync(&local_row, row) => continue,
                    Ok(_) => {}
                    Err(error) => {
                        outcome.warnings.push(format!(
                            "reminders/{}.json : rappel local illisible pour comparaison ({})",
                            row.id, error.message
                        ));
                        continue;
                    }
                }
                let list_id = if vault_fs::exists(
                    root,
                    &format!("{}/lists/{}.json", svc_reminders::LISTS_DIR, row.list_id),
                ) {
                    row.list_id.clone()
                } else {
                    match default_list(root) {
                        Ok(id) => {
                            outcome.warnings.push(format!(
                                "reminders/{}.json : liste {} inconnue localement, repli sur la liste par défaut",
                                row.id, row.list_id
                            ));
                            id
                        }
                        Err(error) => {
                            outcome.warnings.push(format!(
                                "reminders/{}.json : liste par défaut inaccessible ({})",
                                row.id, error.message
                            ));
                            continue;
                        }
                    }
                };
                match row_to_reminder(row, Some(local), &list_id, machine_id, time_zone) {
                    Ok(incoming) => {
                        match svc_reminders::get_file_ref(root, &row.id) {
                            Ok(file_ref) => {
                                match svc_reminders::save(
                                    root,
                                    incoming,
                                    Some(&file_ref.hash),
                                    machine_id,
                                    at,
                                ) {
                                    Ok(_) => {
                                        outcome.pulled += 1;
                                        applied_local_updated = Some(at);
                                    }
                                    Err(error) if error.code == ErrorCode::PreconditionFailed => {
                                        // `save` a déjà écrit une copie
                                        // `.conflict-*` : rien n'est perdu.
                                        outcome.conflicts += 1;
                                        outcome.warnings.push(format!(
                                            "reminders/{}.json : modifié localement pendant la synchro (conflit, copie .conflict-* conservée)",
                                            row.id
                                        ));
                                    }
                                    Err(error) => outcome.warnings.push(format!(
                                        "reminders/{}.json : mise à jour impossible ({})",
                                        row.id, error.message
                                    )),
                                }
                            }
                            Err(error) => outcome.warnings.push(format!(
                                "reminders/{}.json : lecture du hash impossible ({})",
                                row.id, error.message
                            )),
                        }
                    }
                    Err(error) => outcome.warnings.push(format!(
                        "reminders/{}.json : ligne distante invalide ({})",
                        row.id, error.message
                    )),
                }
            }
        }
    }

    if let Some(max) = max_remote_updated {
        binding.last_pull_at = Some(to_iso(max));
    }
    // Une ligne tirée ne doit pas être repoussée telle quelle (voir l'en-tête
    // de `pull_reminders`) : le curseur de push avance jusqu'à l'écriture.
    if let Some(applied) = applied_local_updated {
        binding.last_push_at = Some(match parse_cursor(&binding.last_push_at) {
            Some(current) if current >= applied => to_iso(current),
            _ => to_iso(applied),
        });
    }
    Ok(outcome)
}

/// Push : envoie les rappels locaux modifiés depuis le curseur, et les
/// suppressions locales (ids connus à distance, fichiers absents).
///
/// Une ligne n'est pas poussée si la version distante récupérée au pull est
/// identique sur les champs synchronisés (elle vient d'être tirée).
pub async fn push_reminders<R: RemoteStore>(
    root: &Path,
    time_zone: Tz,
    binding: &mut SyncBinding,
    remote: &R,
    fetched: &[RemoteReminderRow],
    at: DateTime<Utc>,
) -> Result<PushOutcome, DayaliError> {
    let Some(user_id) = binding.user_id.clone() else {
        return Err(not_linked());
    };
    let vault_id = binding.vault_id.clone();
    let mut outcome = PushOutcome::default();
    let (mut items, warnings) = svc_reminders::list_tolerant(root)?;
    outcome.warnings.extend(warnings);
    items.sort_by(|left, right| left.updated_at.cmp(&right.updated_at));

    let push_since = cursor_since(&binding.last_push_at);
    let fetched_by_id: BTreeMap<&str, &RemoteReminderRow> =
        fetched.iter().map(|row| (row.id.as_str(), row)).collect();
    let mut rows: Vec<RemoteReminderRow> = Vec::new();
    let mut max_pushed_updated: Option<DateTime<Utc>> = parse_cursor(&binding.last_push_at);
    let mut local_ids: HashSet<&str> = HashSet::new();

    for reminder in &items {
        local_ids.insert(reminder.id.as_str());
        let updated = parse_iso(&reminder.updated_at).unwrap_or(DateTime::<Utc>::MIN_UTC);
        let newer_than_cursor = match push_since {
            None => true,
            Some(since) => updated > since,
        };
        match reminder.status {
            ReminderStatus::Cancelled | ReminderStatus::Abandoned => {
                // Statut non synchronisable : si la ligne était connue à
                // distance, elle y est marquée supprimée (le fichier local
                // garde son vrai statut).
                if binding.known_remote_ids.contains(&reminder.id) && newer_than_cursor {
                    let mut row = reminder_to_row(reminder, &user_id, &vault_id, time_zone)?;
                    row.deleted_at = Some(to_iso(at));
                    rows.push(row);
                    outcome.pushed_deleted += 1;
                    binding.known_remote_ids.retain(|id| id != &reminder.id);
                }
            }
            _ => {
                if !newer_than_cursor {
                    continue;
                }
                let row = reminder_to_row(reminder, &user_id, &vault_id, time_zone)?;
                if let Some(remote_row) = fetched_by_id.get(reminder.id.as_str()) {
                    if rows_equal_for_sync(&row, remote_row) {
                        continue;
                    }
                }
                if updated > max_pushed_updated.unwrap_or(DateTime::<Utc>::MIN_UTC) {
                    max_pushed_updated = Some(updated);
                }
                rows.push(row);
                outcome.pushed += 1;
            }
        }
    }

    // Suppressions locales : connu à distance, fichier absent.
    for id in binding.known_remote_ids.clone() {
        if local_ids.contains(id.as_str()) {
            continue;
        }
        let row = RemoteReminderRow {
            id: id.clone(),
            user_id: user_id.clone(),
            vault_id: vault_id.clone(),
            title: String::new(),
            done: false,
            due_at: None,
            list_id: svc_reminders::DEFAULT_LIST_ID.to_string(),
            sort_key: None,
            updated_at: to_iso(at),
            deleted_at: Some(to_iso(at)),
        };
        rows.push(row);
        outcome.pushed_deleted += 1;
        binding.known_remote_ids.retain(|known| known != &id);
    }

    if !rows.is_empty() {
        remote.upsert_reminders(&rows).await?;
        for row in &rows {
            if row.deleted_at.is_none() && !binding.known_remote_ids.contains(&row.id) {
                binding.known_remote_ids.push(row.id.clone());
            }
        }
    }
    if let Some(max) = max_pushed_updated {
        binding.last_push_at = Some(to_iso(max));
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// Client Supabase (PostgREST + GoTrue, via reqwest — déjà dépendant)
// ---------------------------------------------------------------------------

/// Session GoTrue (password grant ou refresh).
///
/// Sérialisée en JSON dans le trousseau du système (jamais dans `sync.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub user_id: String,
}

fn map_http_status(status: reqwest::StatusCode, context: &str) -> DayaliError {
    // Le corps d'erreur Supabase n'est jamais recopié : seul le statut compte.
    match status.as_u16() {
        401 | 403 => DayaliError::new(
            ErrorCode::Unauthorized,
            format!("{context} : accès refusé (identifiants ou session invalide)"),
        ),
        429 => DayaliError::new(
            ErrorCode::RateLimited,
            format!("{context} : trop de requêtes"),
        )
        .retryable(),
        _ if status.is_server_error() => DayaliError::new(
            ErrorCode::Network,
            format!("{context} : serveur distant en erreur ({status})"),
        )
        .retryable(),
        _ => DayaliError::new(
            ErrorCode::Network,
            format!("{context} : réponse inattendue ({status})"),
        )
        .retryable(),
    }
}

fn map_reqwest_error(error: reqwest::Error, context: &str) -> DayaliError {
    if let Some(status) = error.status() {
        return map_http_status(status, context);
    }
    DayaliError::new(
        ErrorCode::Network,
        format!("{context} : réseau indisponible ({error})"),
    )
    .retryable()
}

async fn gotrue_token(
    base_url: &str,
    anon_key: &str,
    grant_type: &str,
    body: serde_json::Value,
) -> Result<SessionTokens, DayaliError> {
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{base_url}/auth/v1/token?grant_type={grant_type}"))
        .header("apikey", anon_key)
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|error| map_reqwest_error(error, "authentification Supabase"))?;
    if !response.status().is_success() {
        return Err(map_http_status(
            response.status(),
            "authentification Supabase",
        ));
    }
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|error| map_reqwest_error(error, "authentification Supabase"))?;
    let access_token = value["access_token"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let refresh_token = value["refresh_token"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let user_id = value["user"]["id"].as_str().unwrap_or_default().to_string();
    if access_token.is_empty() || refresh_token.is_empty() || user_id.is_empty() {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "authentification Supabase : réponse incomplète",
        ));
    }
    Ok(SessionTokens {
        access_token,
        refresh_token,
        user_id,
    })
}

/// Connexion email + mot de passe (password grant). Le mot de passe n'est
/// jamais stocké : les jetons retournés vont dans le trousseau du système
/// (`SessionStore`), jamais dans `sync.json`.
pub async fn sign_in(
    base_url: &str,
    anon_key: &str,
    email: &str,
    password: &str,
) -> Result<SessionTokens, DayaliError> {
    gotrue_token(
        base_url,
        anon_key,
        "password",
        serde_json::json!({ "email": email, "password": password }),
    )
    .await
}

/// Renouvellement de session. En échec : la session est révoquée ou expirée,
/// l'utilisateur doit se relier.
pub async fn refresh_session(
    base_url: &str,
    anon_key: &str,
    refresh_token: &str,
) -> Result<SessionTokens, DayaliError> {
    gotrue_token(
        base_url,
        anon_key,
        "refresh_token",
        serde_json::json!({ "refresh_token": refresh_token }),
    )
    .await
}

// ---------------------------------------------------------------------------
// Stockage de la session (trousseau du système, jamais `sync.json`)
// ---------------------------------------------------------------------------

/// Stockage de la session Supabase pour un vault.
///
/// La session est liée à la **machine**, pas au vault : le vault stocke
/// l'identifiant utilisateur, le trousseau stocke les jetons. Sur une autre
/// machine, le vault est lié mais sans session locale — l'utilisateur s'y
/// reconnecte. Production : trousseau du système d'exploitation
/// (`KeyringSessionStore`). Tests : mémoire (`InMemorySessionStore`).
pub trait SessionStore {
    /// Session enregistrée pour ce vault, `None` si absente (jamais lié sur
    /// cette machine, ou délié).
    fn load(&self, vault_id: &str) -> Result<Option<SessionTokens>, DayaliError>;
    /// Enregistre (ou remplace) la session de ce vault.
    fn save(&self, vault_id: &str, tokens: &SessionTokens) -> Result<(), DayaliError>;
    /// Efface la session de ce vault (déliaison).
    fn delete(&self, vault_id: &str) -> Result<(), DayaliError>;
}

/// Service du trousseau (Keychain macOS, Credential Manager Windows,
/// Secret Service Linux).
pub const KEYRING_SERVICE: &str = "dayali-compagnon";

/// Implémentation trousseau du système.
pub struct KeyringSessionStore;

fn keyring_error(error: keyring::Error) -> DayaliError {
    // Le texte d'erreur de la plateforme ne contient pas de secret, mais il
    // n'aide pas l'utilisateur : message stable et actionnable.
    DayaliError::new(
        ErrorCode::Internal,
        format!("trousseau du système inaccessible ({error:?})"),
    )
}

impl SessionStore for KeyringSessionStore {
    fn load(&self, vault_id: &str) -> Result<Option<SessionTokens>, DayaliError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, vault_id).map_err(keyring_error)?;
        match entry.get_password() {
            Ok(json) => {
                let tokens: SessionTokens = serde_json::from_str(&json).map_err(|_| {
                    DayaliError::new(
                        ErrorCode::Internal,
                        "session enregistrée illisible : reconnectez-vous",
                    )
                })?;
                Ok(Some(tokens))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(keyring_error(error)),
        }
    }

    fn save(&self, vault_id: &str, tokens: &SessionTokens) -> Result<(), DayaliError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, vault_id).map_err(keyring_error)?;
        let json = serde_json::to_string(tokens).map_err(|error| {
            DayaliError::internal(format!("sérialisation de la session impossible : {error}"))
        })?;
        entry.set_password(&json).map_err(keyring_error)
    }

    fn delete(&self, vault_id: &str) -> Result<(), DayaliError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, vault_id).map_err(keyring_error)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(keyring_error(error)),
        }
    }
}

/// Implémentation mémoire, pour les tests (aucun trousseau requis).
#[cfg(test)]
#[derive(Default)]
pub struct InMemorySessionStore {
    sessions: std::sync::Mutex<std::collections::HashMap<String, SessionTokens>>,
}

#[cfg(test)]
impl InMemorySessionStore {
    pub fn new() -> Self {
        Self {
            sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
}

#[cfg(test)]
impl SessionStore for InMemorySessionStore {
    fn load(&self, vault_id: &str) -> Result<Option<SessionTokens>, DayaliError> {
        Ok(self.sessions.lock().unwrap().get(vault_id).cloned())
    }

    fn save(&self, vault_id: &str, tokens: &SessionTokens) -> Result<(), DayaliError> {
        self.sessions
            .lock()
            .unwrap()
            .insert(vault_id.to_string(), tokens.clone());
        Ok(())
    }

    fn delete(&self, vault_id: &str) -> Result<(), DayaliError> {
        self.sessions.lock().unwrap().remove(vault_id);
        Ok(())
    }
}

/// Client PostgREST construit depuis une liaison active.
pub struct SupabaseRemote {
    base_url: String,
    anon_key: String,
    access_token: String,
    user_id: String,
    client: reqwest::Client,
}

impl SupabaseRemote {
    /// Construit le client depuis une liaison active et une session chargée
    /// du trousseau. Le jeton n'est jamais lu dans `sync.json` (il n'y est
    /// pas).
    pub fn from_binding(binding: &SyncBinding, access_token: String) -> Result<Self, DayaliError> {
        let Some(base_url) = binding.supabase_url.clone() else {
            return Err(not_linked());
        };
        let Some(anon_key) = binding.anon_key.clone() else {
            return Err(not_linked());
        };
        let Some(user_id) = binding.user_id.clone() else {
            return Err(not_linked());
        };
        Ok(Self {
            base_url,
            anon_key,
            access_token,
            user_id,
            client: reqwest::Client::new(),
        })
    }

    /// Remplace le jeton d'accès (après refresh) sans reconstruire le client.
    pub fn set_access_token(&mut self, access_token: String) {
        self.access_token = access_token;
    }

    fn rest_headers(&self) -> (String, String) {
        (self.anon_key.clone(), self.access_token.clone())
    }
}

impl RemoteStore for SupabaseRemote {
    async fn fetch_reminders(
        &self,
        since: Option<DateTime<Utc>>,
    ) -> Result<Vec<RemoteReminderRow>, DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let mut rows = Vec::new();
        let mut offset = 0;
        loop {
            let mut url = format!(
                "{}/rest/v1/reminders?select=*&user_id=eq.{}&order=updated_at.asc,id.asc&limit=1000&offset={}",
                self.base_url, self.user_id, offset
            );
            if let Some(since) = since {
                url.push_str(&format!("&updated_at=gt.{}", to_iso(since)));
            }
            let response = self
                .client
                .get(&url)
                .header("apikey", &anon_key)
                .header("Authorization", format!("Bearer {access_token}"))
                .send()
                .await
                .map_err(|error| map_reqwest_error(error, "lecture des rappels distants"))?;
            if !response.status().is_success() {
                return Err(map_http_status(
                    response.status(),
                    "lecture des rappels distants",
                ));
            }
            let page: Vec<RemoteReminderRow> = response
                .json()
                .await
                .map_err(|error| map_reqwest_error(error, "lecture des rappels distants"))?;
            let count = page.len();
            rows.extend(page);
            if count < 1000 {
                break;
            }
            offset += 1000;
        }
        Ok(rows)
    }

    async fn upsert_reminders(&self, rows: &[RemoteReminderRow]) -> Result<(), DayaliError> {
        if rows.is_empty() {
            return Ok(());
        }
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .post(format!(
                "{}/rest/v1/reminders?on_conflict=id",
                self.base_url
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .header("Prefer", "resolution=merge-duplicates")
            .json(rows)
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "envoi des rappels distants"))?;
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "envoi des rappels distants",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use crate::app_state::{AppState, LocalSlot};
    use crate::models::common::{AppPaths, SCHEMA_VERSION};
    use crate::models::machine::{Arch, MachineProfile, Platform};
    use crate::services::{machine, vault};

    const T0: &str = "2026-10-27T08:00:00.000Z";
    const T1: &str = "2026-10-27T09:30:00.000Z";
    const T2: &str = "2026-10-27T10:00:00.000Z";
    const USER_ID: &str = "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b";
    const VAULT_ID: &str = "0199a1b2-7ff0-7a01-8a01-000000000042";
    const LIST_ID: &str = "0199a1b2-7081-7c92-8d4e-5f6a7b8c9d0e";
    const REMINDER_ID: &str = "0199a1b2-6f70-7b81-8c3d-4e5f6a7b8c9d";
    const OTHER_ID: &str = "0199a1b2-6f70-7b81-8c3d-4e5f6a7b8c9e";

    fn instant(iso: &str) -> DateTime<Utc> {
        parse_iso(iso).unwrap()
    }

    // -- Mock distant -------------------------------------------------------

    /// Distant en mémoire : `fetch` filtre par `since` comme PostgREST,
    /// `upsert` écrase sans toucher `updated_at` (le trigger réel le ferait ;
    /// les tests fixent `updated_at` explicitement sur les lignes injectées).
    struct MockRemote {
        rows: Mutex<BTreeMap<String, RemoteReminderRow>>,
    }

    impl MockRemote {
        fn new() -> Self {
            Self {
                rows: Mutex::new(BTreeMap::new()),
            }
        }

        fn put(&self, row: RemoteReminderRow) {
            self.rows.lock().unwrap().insert(row.id.clone(), row);
        }

        fn get(&self, id: &str) -> Option<RemoteReminderRow> {
            self.rows.lock().unwrap().get(id).cloned()
        }

        fn len(&self) -> usize {
            self.rows.lock().unwrap().len()
        }
    }

    impl RemoteStore for MockRemote {
        async fn fetch_reminders(
            &self,
            since: Option<DateTime<Utc>>,
        ) -> Result<Vec<RemoteReminderRow>, DayaliError> {
            let rows = self.rows.lock().unwrap();
            let mut out: Vec<RemoteReminderRow> = rows
                .values()
                .filter(|row| match since {
                    None => true,
                    Some(since) => parse_instant_lenient(&row.updated_at)
                        .map(|updated| updated > since)
                        .unwrap_or(false),
                })
                .cloned()
                .collect();
            out.sort_by(|left, right| left.updated_at.cmp(&right.updated_at));
            Ok(out)
        }

        async fn upsert_reminders(&self, rows: &[RemoteReminderRow]) -> Result<(), DayaliError> {
            let mut map = self.rows.lock().unwrap();
            for row in rows {
                map.insert(row.id.clone(), row.clone());
            }
            Ok(())
        }
    }

    // -- Harnais vault réel -------------------------------------------------

    fn profile() -> MachineProfile {
        MachineProfile {
            name: "MacBook de test".to_string(),
            platform: Platform::Macos,
            arch: Arch::Arm64,
            hostname: Some("macbook-test.local".to_string()),
            os_version: Some("macOS 26.0".to_string()),
            app_version: "0.1.0".to_string(),
        }
    }

    fn app_state(dir: &Path) -> AppState {
        let config_dir = dir.join("app-config");
        let local_path = config_dir.join("machine.json");
        let (local, _) = machine::load_or_init_local(&local_path, instant(T0)).unwrap();
        AppState::new(
            AppPaths {
                config_dir: config_dir.to_string_lossy().to_string(),
                data_dir: dir.join("app-data").to_string_lossy().to_string(),
                cache_dir: dir.join("app-cache").to_string_lossy().to_string(),
                log_dir: dir.join("app-log").to_string_lossy().to_string(),
            },
            local_path,
            profile(),
            "Europe/Paris".to_string(),
            LocalSlot::Ready(local),
        )
    }

    struct Harness {
        // Gardé vivant : sa destruction effacerait le vault du harnais.
        #[allow(dead_code)]
        dir: tempfile::TempDir,
        #[allow(dead_code)]
        state: AppState,
        root: PathBuf,
        machine_id: String,
        remote: MockRemote,
    }

    impl Harness {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let state = app_state(dir.path());
            let parent = dir.path().join("vaults");
            std::fs::create_dir(&parent).unwrap();
            let (open, _) =
                vault::create(&state, parent.to_str().unwrap(), "Vault", instant(T0)).unwrap();
            state.replace_vault(Some(open)).unwrap();
            let (root, machine_id) = state
                .with_vault(|open| Ok((open.root.clone(), open.machine_id.clone())))
                .unwrap();
            Self {
                dir,
                state,
                root,
                machine_id,
                remote: MockRemote::new(),
            }
        }

        fn binding(&self) -> SyncBinding {
            SyncBinding {
                schema_version: crate::models::sync::SYNC_SCHEMA_VERSION,
                linked: true,
                supabase_url: Some("https://exemple.supabase.co".to_string()),
                anon_key: Some("cle-anon".to_string()),
                user_id: Some(USER_ID.to_string()),
                vault_id: VAULT_ID.to_string(),
                last_push_at: None,
                last_pull_at: None,
                known_remote_ids: Vec::new(),
                updated_at: T0.to_string(),
            }
        }

        fn default_list_id(&self) -> String {
            let lists =
                svc_reminders::list_defs(&self.root, &self.machine_id, instant(T0)).unwrap();
            assert_eq!(lists.len(), 1);
            lists[0].id.clone()
        }

        fn new_reminder(&self, id: &str, title: &str) -> Reminder {
            Reminder {
                schema_version: SCHEMA_VERSION,
                id: id.to_string(),
                list_id: self.default_list_id(),
                title: title.to_string(),
                notes: None,
                status: ReminderStatus::Open,
                due_date: None,
                due_time: None,
                due_time_zone: None,
                project_id: None,
                completed_at: None,
                abandoned_at: None,
                recurrence: None,
                sort_key: None,
                created_at: String::new(),
                updated_at: String::new(),
                machine_id: String::new(),
                extra: serde_json::Map::new(),
            }
        }

        fn create_reminder(&self, id: &str, title: &str, at: DateTime<Utc>) -> Reminder {
            let reminder = self.new_reminder(id, title);
            svc_reminders::save(&self.root, reminder, None, &self.machine_id, at).unwrap()
        }
    }

    fn remote_row(id: &str, title: &str, updated_at: &str) -> RemoteReminderRow {
        RemoteReminderRow {
            id: id.to_string(),
            user_id: USER_ID.to_string(),
            vault_id: VAULT_ID.to_string(),
            title: title.to_string(),
            done: false,
            due_at: None,
            list_id: svc_reminders::DEFAULT_LIST_ID.to_string(),
            sort_key: None,
            updated_at: updated_at.to_string(),
            deleted_at: None,
        }
    }

    // -- Validation ---------------------------------------------------------

    #[test]
    fn supabase_url_validation() {
        assert_eq!(
            validate_supabase_url("https://abcdefghijklmnopqrst.supabase.co").unwrap(),
            "https://abcdefghijklmnopqrst.supabase.co"
        );
        assert_eq!(
            validate_supabase_url("https://abcdefghijklmnopqrst.supabase.co/").unwrap(),
            "https://abcdefghijklmnopqrst.supabase.co"
        );
        assert!(validate_supabase_url("http://exemple.supabase.co").is_err());
        assert!(validate_supabase_url("https://exemple.com").is_err());
        assert!(validate_supabase_url("https://supabase.co").is_err());
        assert!(validate_supabase_url("https://ref.supabase.co/chemin").is_err());
    }

    #[test]
    fn service_role_key_is_detected_from_jwt_payload() {
        // header {"alg":"HS256","typ":"JWT"} ; payload {"role":"..."} ; signature factice.
        let anon = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.fausse";
        let service = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.fausse";
        assert!(!is_service_role_key(anon));
        assert!(is_service_role_key(service));
        assert!(!is_service_role_key("pas-un-jwt"));
        assert!(!is_service_role_key(""));
        // `exp` se lit aussi (payload {"exp": 1700000000}).
        let exp_token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJleHAiOjE3MDAwMDAwMDB9.fausse";
        assert_eq!(jwt_expires_at(exp_token), Some(1_700_000_000));
        assert_eq!(jwt_expires_at(anon), None);
    }

    // -- Liaison ------------------------------------------------------------

    #[test]
    fn binding_round_trip_with_precondition() {
        let h = Harness::new();
        assert!(read_binding(&h.root).unwrap().is_none());
        let binding = h.binding();
        write_binding(&h.root, &binding, None, instant(T0)).unwrap();
        // Une deuxième liaison sans précondition est refusée.
        assert!(write_binding(&h.root, &binding, None, instant(T0)).is_err());
        let read = read_binding(&h.root).unwrap().unwrap();
        assert_eq!(read, binding);
        assert!(status_of(Some(&read), true).linked);
        assert!(status_of(Some(&read), true).session_present);
        assert!(!status_of(Some(&read), false).session_present);
        assert_eq!(
            status_of(Some(&read), true).supabase_host.as_deref(),
            Some("exemple.supabase.co")
        );
        assert!(!status_of(None, false).linked);

        // Mise à jour avec le bon hash, refus avec un hash périmé.
        let file_ref = vault_fs::file_ref(&h.root, SYNC_FILE).unwrap();
        let mut updated = read.clone();
        updated.last_push_at = Some(T1.to_string());
        write_binding(&h.root, &updated, Some(&file_ref.hash), instant(T1)).unwrap();
        assert_eq!(
            read_binding(&h.root)
                .unwrap()
                .unwrap()
                .last_push_at
                .as_deref(),
            Some(T1)
        );
        let error =
            write_binding(&h.root, &binding, Some(&file_ref.hash), instant(T2)).unwrap_err();
        assert_eq!(error.code, ErrorCode::PreconditionFailed);
    }

    // -- Mapping ------------------------------------------------------------

    #[test]
    fn mapping_reminder_to_row_computes_due_instant_in_its_zone() {
        let h = Harness::new();
        let mut reminder = h.new_reminder(REMINDER_ID, "Dentiste");
        reminder.due_date = Some("2026-10-28".to_string());
        reminder.due_time = Some("09:30".to_string());
        reminder.due_time_zone = Some("Europe/Paris".to_string());
        reminder.status = ReminderStatus::Done;
        reminder.completed_at = Some(T0.to_string());
        let row = reminder_to_row(&reminder, USER_ID, VAULT_ID, chrono_tz::UTC).unwrap();
        assert!(row.done);
        // 09:30 à Paris fin octobre (CET, UTC+1) = 08:30 UTC.
        assert_eq!(row.due_at.as_deref(), Some("2026-10-28T08:30:00.000Z"));
        assert_eq!(row.updated_at, "");

        let mut no_due = h.new_reminder(OTHER_ID, "Sans échéance");
        no_due.due_date = None;
        let row = reminder_to_row(&no_due, USER_ID, VAULT_ID, chrono_tz::UTC).unwrap();
        assert_eq!(row.due_at, None);
    }

    #[test]
    fn mapping_row_to_reminder_restores_done_and_preserves_local_fields() {
        let h = Harness::new();
        let mut row = remote_row(REMINDER_ID, "Distant", T1);
        row.done = true;
        row.due_at = Some("2026-10-28T08:30:00.123456+00:00".to_string());
        let existing = h.create_reminder(REMINDER_ID, "Local", instant(T0));
        let mut existing = existing;
        existing.notes = Some("note locale à conserver".to_string());
        let reminder = row_to_reminder(
            &row,
            Some(&existing),
            &h.default_list_id(),
            &h.machine_id,
            chrono_tz::Europe::Paris,
        )
        .unwrap();
        assert_eq!(reminder.status, ReminderStatus::Done);
        // `completedAt` normalisé au format de contrat (Z, millisecondes).
        assert_eq!(
            reminder.completed_at.as_deref(),
            Some("2026-10-27T09:30:00.000Z")
        );
        assert_eq!(reminder.notes.as_deref(), Some("note locale à conserver"));
        assert_eq!(reminder.created_at, existing.created_at);
        // 08:30 UTC = 09:30 à Paris.
        assert_eq!(reminder.due_date.as_deref(), Some("2026-10-28"));
        assert_eq!(reminder.due_time.as_deref(), Some("09:30"));
        assert_eq!(reminder.due_time_zone.as_deref(), Some("Europe/Paris"));

        let mut open_row = remote_row(OTHER_ID, "Ouvert", T1);
        open_row.done = false;
        let reminder = row_to_reminder(
            &open_row,
            None,
            &h.default_list_id(),
            &h.machine_id,
            chrono_tz::UTC,
        )
        .unwrap();
        assert_eq!(reminder.status, ReminderStatus::Open);
        assert_eq!(reminder.completed_at, None);
        assert_eq!(reminder.due_date, None);
    }

    #[test]
    fn rows_equal_for_sync_ignores_updated_at() {
        let left = remote_row(REMINDER_ID, "Même", T0);
        let mut right = remote_row(REMINDER_ID, "Même", T1);
        assert!(rows_equal_for_sync(&left, &right));
        right.title = "Différent".to_string();
        assert!(!rows_equal_for_sync(&left, &right));
        right.title = "Même".to_string();
        right.done = true;
        assert!(!rows_equal_for_sync(&left, &right));
    }

    // -- Push / pull ----------------------------------------------------------

    #[tokio::test]
    async fn push_sends_new_reminders_then_nothing() {
        let h = Harness::new();
        h.create_reminder(REMINDER_ID, "Premier", instant(T0));
        h.create_reminder(OTHER_ID, "Second", instant(T0));
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T1),
        )
        .await
        .unwrap();
        assert_eq!(report.pushed, 2);
        assert_eq!(report.pulled, 0);
        assert_eq!(h.remote.len(), 2);
        assert_eq!(h.remote.get(REMINDER_ID).unwrap().title, "Premier");
        assert_eq!(binding.last_push_at.as_deref(), Some(T0));
        assert_eq!(binding.known_remote_ids.len(), 2);

        // Deuxième échange : rien à pousser (le pull récupère les lignes et
        // l'égalité de contenu évite la re-poussée).
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pushed, 0);
        assert_eq!(report.pulled, 0);
        assert_eq!(report.conflicts, 0);
    }

    #[tokio::test]
    async fn pull_creates_missing_reminder() {
        let h = Harness::new();
        let mut row = remote_row(REMINDER_ID, "Venu du mobile", T1);
        row.done = true;
        h.remote.put(row);
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 1);
        assert_eq!(report.pushed, 0);
        let local = svc_reminders::read_reminder(&h.root, REMINDER_ID).unwrap();
        assert_eq!(local.title, "Venu du mobile");
        assert_eq!(local.status, ReminderStatus::Done);
        assert!(local.completed_at.is_some());
        assert_eq!(binding.last_pull_at.as_deref(), Some(T1));
    }

    #[tokio::test]
    async fn pull_applies_newer_remote_but_not_older() {
        let h = Harness::new();
        let local = h.create_reminder(REMINDER_ID, "Local", instant(T0));
        // Distant plus récent : appliqué.
        let mut row = remote_row(REMINDER_ID, "Distant plus récent", T1);
        h.remote.put(row.clone());
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 1);
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .title,
            "Distant plus récent"
        );

        // Distant plus ancien que le local : ignoré (le local a été réécrit
        // à T2 par le pull précédent, donc T1 < T2).
        row.title = "Distant périmé".to_string();
        row.updated_at = T1.to_string();
        h.remote.put(row);
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 0);
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .title,
            "Distant plus récent"
        );
        let _ = local;
    }

    #[tokio::test]
    async fn unknown_list_falls_back_to_default_with_warning() {
        let h = Harness::new();
        let mut row = remote_row(REMINDER_ID, "Liste inconnue", T1);
        row.list_id = LIST_ID.to_string();
        h.remote.put(row);
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 1);
        assert!(!report.warnings.is_empty());
        let local = svc_reminders::read_reminder(&h.root, REMINDER_ID).unwrap();
        assert_eq!(local.list_id, h.default_list_id());
    }

    #[tokio::test]
    async fn remote_delete_removes_local_file_to_trash() {
        let h = Harness::new();
        h.create_reminder(REMINDER_ID, "À supprimer", instant(T0));
        let mut binding = h.binding();
        // Premier échange : le rappel est poussé, donc connu à distance.
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T1),
        )
        .await
        .unwrap();
        assert!(h.remote.get(REMINDER_ID).is_some());

        // Suppression distante (plus récente que le local).
        let mut row = h.remote.get(REMINDER_ID).unwrap();
        row.deleted_at = Some(T2.to_string());
        row.updated_at = T2.to_string();
        h.remote.put(row);
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled_deleted, 1);
        assert!(svc_reminders::read_reminder(&h.root, REMINDER_ID).is_err());
        // Le fichier est en corbeille, pas détruit.
        let trash = std::fs::read_dir(h.root.join(svc_reminders::TRASH_REMINDERS_DIR)).unwrap();
        assert_eq!(trash.count(), 1);
    }

    #[tokio::test]
    async fn local_delete_is_pushed_as_soft_delete() {
        let h = Harness::new();
        let reminder = h.create_reminder(REMINDER_ID, "À supprimer", instant(T0));
        let mut binding = h.binding();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T1),
        )
        .await
        .unwrap();

        // Suppression locale (corbeille) via le service.
        let file_ref = svc_reminders::get_file_ref(&h.root, REMINDER_ID).unwrap();
        svc_reminders::delete(&h.root, REMINDER_ID, &file_ref.hash, instant(T1)).unwrap();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pushed_deleted, 1);
        let row = h.remote.get(REMINDER_ID).unwrap();
        assert!(row.deleted_at.is_some());
        let _ = reminder;
    }

    #[tokio::test]
    async fn local_newer_wins_over_remote_delete() {
        let h = Harness::new();
        h.create_reminder(REMINDER_ID, "Modifié localement", instant(T0));
        let mut binding = h.binding();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T1),
        )
        .await
        .unwrap();
        // Le local est modifié après la poussée (T2), puis le distant est
        // marqué supprimé avec un horodatage plus ancien (T1).
        let file_ref = svc_reminders::get_file_ref(&h.root, REMINDER_ID).unwrap();
        let mut local = svc_reminders::read_reminder(&h.root, REMINDER_ID).unwrap();
        local.title = "Version locale plus récente".to_string();
        svc_reminders::save(
            &h.root,
            local,
            Some(&file_ref.hash),
            &h.machine_id,
            instant(T2),
        )
        .unwrap();
        let mut row = h.remote.get(REMINDER_ID).unwrap();
        row.deleted_at = Some(T1.to_string());
        row.updated_at = T1.to_string();
        h.remote.put(row);
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.conflicts, 1);
        assert_eq!(report.pulled_deleted, 0);
        // Le fichier local est toujours là : il sera repoussé.
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .title,
            "Version locale plus récente"
        );
    }

    #[tokio::test]
    async fn cancelled_local_is_soft_deleted_remotely() {
        let h = Harness::new();
        let reminder = h.create_reminder(REMINDER_ID, "Annulé ensuite", instant(T0));
        let mut binding = h.binding();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T1),
        )
        .await
        .unwrap();
        let file_ref = svc_reminders::get_file_ref(&h.root, REMINDER_ID).unwrap();
        let mut cancelled = reminder;
        cancelled.status = ReminderStatus::Cancelled;
        svc_reminders::save(
            &h.root,
            cancelled,
            Some(&file_ref.hash),
            &h.machine_id,
            instant(T2),
        )
        .unwrap();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pushed_deleted, 1);
        assert_eq!(report.pushed, 0);
        // Le fichier local garde son vrai statut.
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .status,
            ReminderStatus::Cancelled
        );
        assert!(h.remote.get(REMINDER_ID).unwrap().deleted_at.is_some());
    }

    #[tokio::test]
    async fn cursor_overlap_refetches_recent_rows_only() {
        let h = Harness::new();
        let mut binding = h.binding();
        binding.last_pull_at = Some(T1.to_string());
        // Ligne mise à jour 3 minutes avant le curseur : dans le recouvrement.
        let recent = remote_row(REMINDER_ID, "Récente", "2026-10-27T09:27:00.000Z");
        // Ligne mise à jour 10 minutes avant le curseur : hors recouvrement.
        let old = remote_row(OTHER_ID, "Ancienne", "2026-10-27T09:20:00.000Z");
        h.remote.put(recent);
        h.remote.put(old);
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 1);
        assert!(svc_reminders::read_reminder(&h.root, REMINDER_ID).is_ok());
        assert!(svc_reminders::read_reminder(&h.root, OTHER_ID).is_err());
    }

    #[tokio::test]
    async fn sync_requires_a_linked_vault() {
        let h = Harness::new();
        let mut binding = h.binding();
        binding.linked = false;
        binding.user_id = None;
        let error = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            instant(T1),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unauthorized);
    }
}
