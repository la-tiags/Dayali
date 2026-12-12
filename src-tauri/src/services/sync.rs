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
//! Chiffrement : de bout en bout, obligatoire. Les titres partent chiffrés
//! (format `e1.`, crate `dayali-crypto`, vecteurs e2e-v1) et sont déchiffrés
//! à la réception ; les titres en clair hérités sont lus tels quels et
//! re-chiffrés au prochain envoi modifié. `sync_once` exige la clé
//! déverrouillée : sans elle, aucun échange n'a lieu — jamais d'envoi en
//! clair par accident (c'est le cœur du gel, docs/DAYALI-COMPAGNON.md §12.5).
//! Nouveau modèle de clés (2026-12-11) : plus de phrase de passe. La clé
//! de données est créée sur le premier appareil et stockée uniquement sur
//! chaque appareil (trousseau système, entrée séparée liée au couple
//! vault + compte) ; un nouvel appareil est appairé (code court / QR,
//! relais `pairing_sessions`) depuis un appareil déverrouillé ; la phrase
//! de secours est la seule enveloppe serveur (enregistrement v2). Les
//! anciens enregistrements v1 passent par une transition explicite.
//! Restent en clair côté serveur, par conception : identifiants, échéance,
//! fait/non fait, liste, tri, horodatages de synchro (§12.3).

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use chrono::{DateTime, TimeZone, Utc};
use chrono_tz::Tz;
use dayali_crypto::{aad, CryptoError, DataKey, KeyRecord};
use serde::{Deserialize, Serialize};

use crate::error::{DayaliError, ErrorCode};
use crate::models::common::{is_uuid, parse_iso, to_iso};
use crate::models::config::{Config, HomeImageMode, QuotesMode, QuotesProvider, Theme};
use crate::models::reminders::{Reminder, ReminderStatus};
use crate::models::sync::SyncBinding;
use crate::services::{config as svc_config, day as svc_day, reminders as svc_reminders};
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
    encryption_unlocked: bool,
    encryption_on_device: bool,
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
            encryption_unlocked,
            encryption_on_device,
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
            encryption_unlocked: false,
            encryption_on_device: false,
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

/// Ligne `reminders` telle qu'échangée avec PostgREST (colonnes snake_case,
/// comme la table). `title` est le titre **stocké** : chiffré `e1.…`, ou en
/// clair hérité pour les lignes écrites avant le chiffrement.
///
/// `updated_at` est **lu** (curseurs, comparaisons) mais jamais envoyé : le
/// trigger côté serveur l'impose à `now()` à chaque écriture.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

/// Ligne `user_keys` telle qu'échangée avec PostgREST (snake_case,
/// migrations 0002/0003). Ne contient que des enveloppes : en v2, seule
/// l'enveloppe de secours subsiste (`wrapped_key_passphrase` et
/// `passphrase_salt` sont `null`) ; en v1 legacy, l'enveloppe phrase de
/// passe est encore là, en attente de transition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserKeysRow {
    pub user_id: String,
    pub version: u32,
    pub wrapped_key_passphrase: Option<String>,
    pub passphrase_salt: Option<String>,
    pub wrapped_key_recovery: String,
    pub recovery_salt: String,
    pub kdf_params: dayali_crypto::KdfParams,
    #[serde(skip_serializing, default)]
    pub created_at: String,
    #[serde(skip_serializing, default)]
    pub updated_at: String,
}

impl UserKeysRow {
    pub fn to_record(&self) -> KeyRecord {
        KeyRecord {
            version: self.version,
            wrapped_key_passphrase: self.wrapped_key_passphrase.clone(),
            passphrase_salt: self.passphrase_salt.clone(),
            wrapped_key_recovery: self.wrapped_key_recovery.clone(),
            recovery_salt: self.recovery_salt.clone(),
            kdf_params: self.kdf_params.clone(),
        }
    }

    pub fn from_record(user_id: &str, record: &KeyRecord) -> Self {
        Self {
            user_id: user_id.to_string(),
            version: record.version,
            wrapped_key_passphrase: record.wrapped_key_passphrase.clone(),
            passphrase_salt: record.passphrase_salt.clone(),
            wrapped_key_recovery: record.wrapped_key_recovery.clone(),
            recovery_salt: record.recovery_salt.clone(),
            kdf_params: record.kdf_params.clone(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }
}

/// Ligne `user_preferences` (migration 0004, §12.13) : une par compte,
/// `user_id` clé primaire. Le serveur ne voit que `encrypted_payload`
/// (format `e1.`, AAD [`aad::PREFERENCES`]) ; `updated_at` est posé par le
/// serveur (trigger) et arbitre le dernier écrivain gagne — il n'est
/// jamais envoyé par le client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemotePreferencesRow {
    pub encrypted_payload: String,
    pub updated_at: String,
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

/// Titre local de remplacement quand un titre distant chiffré est
/// illisible (mauvaise clé, corruption) : même libellé que le web (§12.8).
/// Le chiffré d'origine est préservé à l'envoi tant que l'utilisateur n'a
/// pas renommé le rappel (voir `push_reminders`).
pub const UNREADABLE_TITLE: &str = "Titre illisible (clé de chiffrement différente)";

/// Titre distant stocké → titre en clair. Le clair hérité (écrit avant le
/// chiffrement) est lu tel quel ; le chiffré `e1.…` est déchiffré.
/// `Err` = illisible avec cette clé.
pub fn decrypt_remote_title(key: &DataKey, stored: &str) -> Result<String, CryptoError> {
    if dayali_crypto::is_encrypted(stored) {
        dayali_crypto::decrypt_text(key, stored, aad::REMINDER_TITLE)
    } else {
        Ok(stored.to_string())
    }
}

/// Chiffre le titre d'une ligne avant envoi. Toujours, sans exception :
/// aucun titre ne part en clair une fois la clé déverrouillée.
fn encrypt_row_title(row: &mut RemoteReminderRow, key: &DataKey) -> Result<(), DayaliError> {
    row.title =
        dayali_crypto::encrypt_text(key, &row.title, aad::REMINDER_TITLE).map_err(crypto_error)?;
    Ok(())
}

/// Traduit une erreur crypto en erreur applicative, sans secret ni contenu.
pub fn crypto_error(error: CryptoError) -> DayaliError {
    match error {
        CryptoError::WrongSecret => DayaliError::new(
            ErrorCode::Unauthorized,
            "secret incorrect : vérifiez la phrase saisie",
        ),
        CryptoError::Random => {
            DayaliError::internal("générateur aléatoire du système indisponible")
        }
        other => DayaliError::new(ErrorCode::SchemaInvalid, other.to_string()),
    }
}

/// Ligne distante → rappel local.
///
/// `existing` (fichier local, s'il existe) fournit ce que la ligne ne porte
/// pas : `createdAt`, `notes`, `projectId`, récurrence. `effective_list_id`
/// est la liste à utiliser (la liste distante, ou la liste par défaut si elle
/// n'existe pas localement — décidée par l'appelant). `title` est le titre
/// **déchiffré** (ou le placeholder si illisible), jamais le titre stocké.
pub fn row_to_reminder(
    row: &RemoteReminderRow,
    title: String,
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
        title,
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
///
/// Les titres sont comparés **en clair** : la ligne locale porte le titre en
/// clair, la ligne distante le titre stocké (chiffré, IV aléatoire à chaque
/// écriture — deux chiffrés du même titre ne sont jamais égaux). Un titre
/// distant illisible n'est jamais « égal » : la version locale, si elle est
/// poussée, répare la ligne.
pub fn rows_equal_for_sync(
    local: &RemoteReminderRow,
    remote: &RemoteReminderRow,
    key: &DataKey,
) -> bool {
    decrypt_remote_title(key, &remote.title).is_ok_and(|title| title == local.title)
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
    /// Enregistrement de clés E2E de l'utilisateur, `None` s'il n'a pas
    /// encore configuré le chiffrement (premier appareil).
    fn fetch_key_record(
        &self,
    ) -> impl std::future::Future<Output = Result<Option<KeyRecord>, DayaliError>> + Send;
    /// Crée l'enregistrement de clés. Échoue si un enregistrement existe
    /// déjà (configuré sur un autre appareil) : ne jamais écraser des
    /// enveloppes existantes, ce serait rendre les données illisibles.
    fn insert_key_record(
        &self,
        record: &KeyRecord,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Met à jour la seule enveloppe de secours (régénération de la phrase
    /// de secours). Erreur si aucune ligne n'a changé.
    fn update_recovery_wrap(
        &self,
        record: &KeyRecord,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Transition legacy : supprime l'enveloppe phrase de passe côté
    /// serveur (`null` + version 2). Erreur si aucune ligne n'a changé.
    fn clear_passphrase_wrap(
        &self,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Crée une session d'appairage dans le relais `pairing_sessions`.
    fn create_pairing_session(
        &self,
        row: &PairingSessionRow,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Session d'appairage par identifiant, `None` si inconnue (ou autre
    /// compte : RLS ne rend que les lignes propres).
    fn fetch_pairing_session(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = Result<Option<PairingSessionRow>, DayaliError>> + Send;
    /// Session d'appairage en attente par empreinte du code court.
    fn fetch_pairing_session_by_code_hash(
        &self,
        code_hash: &str,
    ) -> impl std::future::Future<Output = Result<Option<PairingSessionRow>, DayaliError>> + Send;
    /// Approuve une session en attente en y déposant la clé scellée et la
    /// clé publique éphémère de l'approbateur (la colonne `public_key`
    /// porte celle du demandeur en `pending`, celle de l'approbateur une
    /// fois `approved` : le demandeur en a besoin pour ouvrir la charge).
    /// Conditionnel (`status = pending`) et vérifié à 1 ligne : une session
    /// déjà approuvée/récupérée est refusée, jamais écrasée.
    fn approve_pairing_session(
        &self,
        session_id: &str,
        encrypted_payload: &str,
        approver_public_key: &str,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Incrémente le compteur de codes faux d'une session en attente
    /// (best effort, plafond 5 côté client comme la PWA).
    fn record_pairing_failed_attempt(
        &self,
        session_id: &str,
        attempts: i64,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Marque une session approuvée comme récupérée et efface la charge
    /// scellée. Conditionnel (`status = approved`), vérifié à 1 ligne.
    fn claim_pairing_session(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = Result<(), DayaliError>> + Send;
    /// Ligne de préférences synchronisées de ce compte, `None` si aucun
    /// appareil n'a encore déposé les siennes (amorçage à faire).
    fn fetch_preferences(
        &self,
    ) -> impl std::future::Future<Output = Result<Option<RemotePreferencesRow>, DayaliError>> + Send;
    /// Upsert de la ligne de préférences (`on conflict (user_id)`),
    /// vérifié à exactement 1 ligne rendue ; rend le `updated_at`
    /// **serveur** de la ligne écrite (arbitre du dernier écrivain gagne).
    /// `encrypted_payload` est déjà chiffré (`e1.`) : jamais de clair.
    fn upsert_preferences(
        &self,
        user_id: &str,
        encrypted_payload: &str,
    ) -> impl std::future::Future<Output = Result<String, DayaliError>> + Send;
}

/// Résultat du pull : compteurs + lignes récupérées (pour que le push
/// puisse comparer avant d'écrire).
pub struct PullOutcome {
    pub pulled: usize,
    pub pulled_deleted: usize,
    pub conflicts: usize,
    pub warnings: Vec<String>,
    pub fetched: Vec<RemoteReminderRow>,
    /// Titres distants chiffrés illisibles avec la clé déverrouillée
    /// (id → chiffré d'origine). Le push les réémet tels quels tant que
    /// l'utilisateur n'a pas renommé le rappel : modifier un autre champ
    /// ne doit pas détruire un chiffré qu'on ne sait pas relire.
    pub undecryptable_titles: BTreeMap<String, String>,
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
///
/// La clé de chiffrement déverrouillée est **exigée** : il n'existe pas de
/// chemin d'échange en clair. L'appelant (commande) refuse avant tout appel
/// réseau si la clé est verrouillée.
pub async fn sync_once<R: RemoteStore>(
    root: &Path,
    machine_id: &str,
    time_zone: Tz,
    binding: &mut SyncBinding,
    remote: &R,
    key: &DataKey,
    at: DateTime<Utc>,
) -> Result<crate::models::sync::SyncReport, DayaliError> {
    let pull = pull_reminders(root, machine_id, time_zone, binding, remote, key, at).await?;
    let push = push_reminders(root, time_zone, binding, remote, &pull, key, at).await?;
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

// ---------------------------------------------------------------------------
// Préférences synchronisées (§12.13)
// ---------------------------------------------------------------------------

/// Payload de préférences synchronisées, JSON `v: 1` chiffré sous
/// [`aad::PREFERENCES`] dans `user_preferences`. L'ordre des champs est
/// figé par le contrat inter-langages
/// (`companion/test-vectors/preferences-v1.json`) : la sérialisation doit
/// reproduire le vecteur à l'octet près, `homeImageDim: 0.35` compris.
/// Sous-ensemble scalaire de `config.json` uniquement — dashboard, vues,
/// versioning, limites, section sync, citations épinglées et état machine
/// restent hors synchronisation.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesPayload {
    pub v: u32,
    pub day_start_hour: u32,
    pub open_dashboard_on_launch: bool,
    pub locale: String,
    pub week_starts_on: u32,
    pub appearance: PreferencesAppearance,
    pub notifications: PreferencesNotifications,
    pub end_of_day: PreferencesEndOfDay,
    pub quotes: PreferencesQuotes,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesAppearance {
    pub theme: Theme,
    pub accent_color: String,
    pub home_image_mode: HomeImageMode,
    pub home_image_query: Option<String>,
    pub home_image_dim: f64,
    pub greeting_variants: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesNotifications {
    pub late_night_enabled: bool,
    pub late_night_after_hour: u32,
    pub due_reminders_enabled: bool,
    pub day_start_enabled: bool,
    pub day_start_hour: u32,
    pub events_enabled: bool,
    pub events_minutes_before: u32,
    pub reminders_enabled: bool,
    pub reminders_digest_hour: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesEndOfDay {
    pub enabled: bool,
    pub propose_carry_over: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesQuotes {
    pub mode: QuotesMode,
    pub provider: QuotesProvider,
    pub refresh_hour: u32,
    pub include_custom: bool,
}

/// Extrait le sous-ensemble synchronisable d'une configuration locale.
/// Les sections notifications optionnelles du modèle web (`dayStart`,
/// `events`, `reminders`) portent déjà leurs défauts dans le modèle Rust
/// (`false`/8, `false`/10, `false`/18 à la désérialisation) : l'extraction
/// les rend telles quelles, comme le web.
pub fn extract_preferences(config: &Config) -> PreferencesPayload {
    PreferencesPayload {
        v: 1,
        day_start_hour: config.day_start_hour,
        open_dashboard_on_launch: config.open_dashboard_on_launch,
        locale: config.locale.clone(),
        week_starts_on: config.week_starts_on,
        appearance: PreferencesAppearance {
            theme: config.appearance.theme,
            accent_color: config.appearance.accent_color.clone(),
            home_image_mode: config.appearance.home_image.mode,
            home_image_query: config.appearance.home_image.unsplash_query.clone(),
            home_image_dim: config.appearance.home_image.dim,
            greeting_variants: config.appearance.greeting.variants,
        },
        notifications: PreferencesNotifications {
            late_night_enabled: config.notifications.late_night.enabled,
            late_night_after_hour: config.notifications.late_night.after_hour,
            due_reminders_enabled: config.notifications.due_reminders.enabled,
            day_start_enabled: config.notifications.day_start.enabled,
            day_start_hour: config.notifications.day_start.hour,
            events_enabled: config.notifications.events.enabled,
            events_minutes_before: config.notifications.events.minutes_before,
            reminders_enabled: config.notifications.reminders.enabled,
            reminders_digest_hour: config.notifications.reminders.digest_hour,
        },
        end_of_day: PreferencesEndOfDay {
            enabled: config.end_of_day.enabled,
            propose_carry_over: config.end_of_day.propose_carry_over,
        },
        quotes: PreferencesQuotes {
            mode: config.quotes.mode,
            provider: config.quotes.api.provider,
            refresh_hour: config.quotes.refresh_hour,
            include_custom: config.quotes.include_custom,
        },
    }
}

/// Sérialise le payload dans l'ordre figé du contrat (JSON compact).
fn preferences_plaintext(config: &Config) -> Result<String, DayaliError> {
    serde_json::to_string(&extract_preferences(config)).map_err(|error| {
        DayaliError::internal(format!(
            "sérialisation des préférences impossible : {error}"
        ))
    })
}

/// Résultat d'un échange de préférences : ce qui a bougé, et un
/// avertissement éventuel (payload distant ignoré) à remonter sans faire
/// échouer l'échange.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PreferencesOutcome {
    pub pushed: bool,
    pub pulled: bool,
    pub warning: Option<String>,
}

/// Échange des préférences synchronisées, dernier écrivain gagne arbitré
/// par le `updated_at` **serveur** de la ligne `user_preferences` :
///
/// - pas de ligne distante → **amorçage** : push du sous-ensemble local ;
/// - file locale (`preferences_dirty_at`) plus récente que la ligne
///   serveur → push ;
/// - ligne serveur plus récente que le dernier échange
///   (`preferences_synced_at`) et que la file locale → pull : déchiffrer,
///   valider champ par champ, appliquer à `config.json` via
///   `services::config::patch` (révision/hash respectés, jamais de
///   contournement) ;
/// - sinon rien.
///
/// Un payload distant illisible, d'une version inconnue ou au JSON
/// invalide est **ignoré** (avertissement, préférences locales intactes,
/// curseur avancé pour ne pas le relire en boucle ; le prochain changement
/// local le remplacera). La clé déverrouillée est exigée comme pour
/// [`sync_once`] : jamais de clair, ni sur le réseau ni en file. La
/// liaison mutée est persistée par l'appelant avec sa précondition ; en
/// cas d'erreur réseau, la file dirty est conservée telle quelle.
pub async fn sync_preferences<R: RemoteStore>(
    root: &Path,
    binding: &mut SyncBinding,
    remote: &R,
    key: &DataKey,
    at: DateTime<Utc>,
) -> Result<PreferencesOutcome, DayaliError> {
    let Some(user_id) = binding.user_id.clone() else {
        return Err(not_linked());
    };
    let dirty_at = binding
        .preferences_dirty_at
        .as_deref()
        .and_then(|value| parse_instant_lenient(value).ok());
    let synced_at = binding
        .preferences_synced_at
        .as_deref()
        .and_then(|value| parse_instant_lenient(value).ok());

    let Some(row) = remote.fetch_preferences().await? else {
        // Amorçage : premier appareil déverrouillé, il dépose ses
        // préférences locales.
        return push_preferences(root, binding, remote, key, &user_id, dirty_at, at).await;
    };
    let server_at = match parse_instant_lenient(&row.updated_at) {
        Ok(instant) => instant,
        Err(_) => {
            return Ok(PreferencesOutcome {
                pushed: false,
                pulled: false,
                warning: Some(
                    "Préférences distantes ignorées : horodatage serveur illisible.".to_string(),
                ),
            });
        }
    };

    if dirty_at.is_some_and(|dirty| dirty > server_at) {
        return push_preferences(root, binding, remote, key, &user_id, dirty_at, at).await;
    }
    let server_is_newer = synced_at.is_none_or(|synced| server_at > synced)
        && dirty_at.is_none_or(|dirty| server_at > dirty);
    if !server_is_newer {
        return Ok(PreferencesOutcome::default());
    }

    // Pull : le serveur a gagné. Déchiffrer et valider avant de toucher à
    // quoi que ce soit ; un payload refusé ne change rien localement.
    let warning = match dayali_crypto::decrypt_text(key, &row.encrypted_payload, aad::PREFERENCES)
    {
        Ok(plaintext) => {
            let snapshot = svc_config::snapshot(root)?;
            match preferences_patch(&plaintext, &snapshot.config) {
            Some(patch) => {
                if !patch.as_object().is_some_and(|object| object.is_empty()) {
                    // Révision/hash du fichier lu : si `config.json` a
                    // changé entre-temps, le patch refuse (précondition)
                    // et l'erreur remonte — jamais d'écrasement silencieux,
                    // le curseur n'avance pas et le prochain échange
                    // réessaiera.
                    svc_config::patch(root, &patch, &snapshot.revision)?;
                }
                None
            }
            None => Some(
                "Préférences distantes ignorées : format ou version non pris en charge, vos réglages locaux sont conservés."
                    .to_string(),
            ),
            }
        }
        Err(_) => Some(
            "Préférences distantes illisibles (clé différente ou ligne altérée) : vos réglages locaux sont conservés."
                .to_string(),
        ),
    };
    binding.preferences_synced_at = Some(row.updated_at.clone());
    // La ligne serveur est plus récente que la file locale : le changement
    // en attente a perdu, la file est soldée.
    binding.preferences_dirty_at = None;
    Ok(PreferencesOutcome {
        pushed: false,
        pulled: warning.is_none(),
        warning,
    })
}

/// Push du sous-ensemble courant, chiffré. `synced_at` devient le
/// `updated_at` rendu par le serveur ; la file dirty n'est effacée que si
/// elle ne couvre pas un changement postérieur au début du push.
async fn push_preferences<R: RemoteStore>(
    root: &Path,
    binding: &mut SyncBinding,
    remote: &R,
    key: &DataKey,
    user_id: &str,
    dirty_at: Option<DateTime<Utc>>,
    at: DateTime<Utc>,
) -> Result<PreferencesOutcome, DayaliError> {
    let snapshot = svc_config::snapshot(root)?;
    let plaintext = preferences_plaintext(&snapshot.config)?;
    let encrypted =
        dayali_crypto::encrypt_text(key, &plaintext, aad::PREFERENCES).map_err(crypto_error)?;
    let server_updated_at = remote.upsert_preferences(user_id, &encrypted).await?;
    binding.preferences_synced_at = Some(server_updated_at);
    if dirty_at.is_none_or(|dirty| dirty <= at) {
        binding.preferences_dirty_at = None;
    }
    Ok(PreferencesOutcome {
        pushed: true,
        pulled: false,
        warning: None,
    })
}

/// Payload déchiffré → patch `config.json` ne contenant que les champs
/// **valides**. `None` si le JSON est illisible, n'est pas un objet ou si
/// `v != 1` : le payload entier est alors ignoré. Sinon, chaque champ est
/// validé indépendamment (type, bornes de la configuration) : un champ
/// invalide ou inconnu est ignoré, les autres s'appliquent — jamais de
/// crash ni d'écrasement silencieux. Les sections optionnelles
/// (notifications `dayStart`/`events`/`reminders`) sont créées par le
/// patch si elles manquent localement.
fn preferences_patch(plaintext: &str, current: &Config) -> Option<serde_json::Value> {
    let value = serde_json::from_str::<serde_json::Value>(plaintext).ok()?;
    let object = value.as_object()?;
    if object.get("v").and_then(serde_json::Value::as_u64) != Some(1) {
        return None;
    }
    // La configuration courante ne sert qu'à l'invariant croisé des
    // citations (mode bundled/custom ⇒ provider `none`) : sans elle, un
    // payload individuellement valide pourrait rendre le patch invalide
    // en bloc.

    let mut patch = serde_json::Map::new();
    if let Some(hour) = valid_hour(object, "dayStartHour") {
        patch.insert("dayStartHour".to_string(), hour.into());
    }
    if let Some(enabled) = valid_bool(object, "openDashboardOnLaunch") {
        patch.insert("openDashboardOnLaunch".to_string(), enabled.into());
    }
    if let Some(locale) = object
        .get("locale")
        .and_then(serde_json::Value::as_str)
        .filter(|locale| is_valid_locale(locale))
    {
        patch.insert("locale".to_string(), locale.into());
    }
    if let Some(week_starts_on) = valid_u32(object, "weekStartsOn", &[0, 1, 6]) {
        patch.insert("weekStartsOn".to_string(), week_starts_on.into());
    }

    if let Some(appearance) = object
        .get("appearance")
        .and_then(serde_json::Value::as_object)
    {
        let mut section = serde_json::Map::new();
        if let Some(theme) = valid_enum(appearance, "theme", &["auto", "light", "dark", "amoled"]) {
            section.insert("theme".to_string(), theme.into());
        }
        if let Some(color) = appearance
            .get("accentColor")
            .and_then(serde_json::Value::as_str)
            .filter(|color| is_valid_accent_color(color))
        {
            section.insert("accentColor".to_string(), color.into());
        }
        let mut home_image = serde_json::Map::new();
        if let Some(mode) = valid_enum(
            appearance,
            "homeImageMode",
            &["bundled", "folder", "unsplash"],
        ) {
            home_image.insert("mode".to_string(), mode.into());
        }
        // `null` explicite = effacer la requête ; absent = ne pas toucher ;
        // autre type ou trop long = ignoré.
        match appearance.get("homeImageQuery") {
            Some(serde_json::Value::Null) => {
                home_image.insert("unsplashQuery".to_string(), serde_json::Value::Null);
            }
            Some(serde_json::Value::String(query)) if query.chars().count() <= 120 => {
                home_image.insert("unsplashQuery".to_string(), query.clone().into());
            }
            _ => {}
        }
        if let Some(dim) = appearance
            .get("homeImageDim")
            .and_then(serde_json::Value::as_f64)
            .filter(|dim| dim.is_finite() && (0.0..=0.85).contains(dim))
        {
            home_image.insert("dim".to_string(), dim.into());
        }
        if !home_image.is_empty() {
            section.insert("homeImage".to_string(), home_image.into());
        }
        if let Some(variants) = valid_bool(appearance, "greetingVariants") {
            section.insert(
                "greeting".to_string(),
                serde_json::json!({ "variants": variants }),
            );
        }
        if !section.is_empty() {
            patch.insert("appearance".to_string(), section.into());
        }
    }

    if let Some(notifications) = object
        .get("notifications")
        .and_then(serde_json::Value::as_object)
    {
        let mut section = serde_json::Map::new();
        let mut late_night = serde_json::Map::new();
        if let Some(enabled) = valid_bool(notifications, "lateNightEnabled") {
            late_night.insert("enabled".to_string(), enabled.into());
        }
        if let Some(hour) = valid_hour(notifications, "lateNightAfterHour") {
            late_night.insert("afterHour".to_string(), hour.into());
        }
        if !late_night.is_empty() {
            section.insert("lateNight".to_string(), late_night.into());
        }
        if let Some(enabled) = valid_bool(notifications, "dueRemindersEnabled") {
            section.insert(
                "dueReminders".to_string(),
                serde_json::json!({ "enabled": enabled }),
            );
        }
        let mut day_start = serde_json::Map::new();
        if let Some(enabled) = valid_bool(notifications, "dayStartEnabled") {
            day_start.insert("enabled".to_string(), enabled.into());
        }
        if let Some(hour) = valid_hour(notifications, "dayStartHour") {
            day_start.insert("hour".to_string(), hour.into());
        }
        if !day_start.is_empty() {
            section.insert("dayStart".to_string(), day_start.into());
        }
        let mut events = serde_json::Map::new();
        if let Some(enabled) = valid_bool(notifications, "eventsEnabled") {
            events.insert("enabled".to_string(), enabled.into());
        }
        if let Some(minutes) = valid_u32_range(notifications, "eventsMinutesBefore", 180) {
            events.insert("minutesBefore".to_string(), minutes.into());
        }
        if !events.is_empty() {
            section.insert("events".to_string(), events.into());
        }
        let mut reminders = serde_json::Map::new();
        if let Some(enabled) = valid_bool(notifications, "remindersEnabled") {
            reminders.insert("enabled".to_string(), enabled.into());
        }
        if let Some(hour) = valid_hour(notifications, "remindersDigestHour") {
            reminders.insert("digestHour".to_string(), hour.into());
        }
        if !reminders.is_empty() {
            section.insert("reminders".to_string(), reminders.into());
        }
        if !section.is_empty() {
            patch.insert("notifications".to_string(), section.into());
        }
    }

    if let Some(end_of_day) = object
        .get("endOfDay")
        .and_then(serde_json::Value::as_object)
    {
        let mut section = serde_json::Map::new();
        if let Some(enabled) = valid_bool(end_of_day, "enabled") {
            section.insert("enabled".to_string(), enabled.into());
        }
        if let Some(carry_over) = valid_bool(end_of_day, "proposeCarryOver") {
            section.insert("proposeCarryOver".to_string(), carry_over.into());
        }
        if !section.is_empty() {
            patch.insert("endOfDay".to_string(), section.into());
        }
    }

    if let Some(quotes) = object.get("quotes").and_then(serde_json::Value::as_object) {
        let mut section = serde_json::Map::new();
        let mode = valid_enum(
            quotes,
            "mode",
            &["api-preferred", "bundled-only", "custom-only"],
        );
        let provider = valid_enum(quotes, "provider", &["none", "wikiquote"]);
        if let Some(mode) = mode {
            section.insert("mode".to_string(), mode.into());
        }
        // Invariant de la configuration : hors `api-preferred`, le provider
        // doit valoir `none`. Un provider incompatible avec le mode
        // résultant est ignoré (et forcé à `none` si le payload change le
        // mode) plutôt que de faire échouer tout le patch.
        let current_mode = match current.quotes.mode {
            QuotesMode::ApiPreferred => "api-preferred",
            QuotesMode::BundledOnly => "bundled-only",
            QuotesMode::CustomOnly => "custom-only",
        };
        let effective_mode = mode.unwrap_or(current_mode);
        if effective_mode == "api-preferred" {
            if let Some(provider) = provider {
                section.insert(
                    "api".to_string(),
                    serde_json::json!({ "provider": provider }),
                );
            }
        } else if mode.is_some() || provider == Some("none") {
            section.insert("api".to_string(), serde_json::json!({ "provider": "none" }));
        }
        if let Some(hour) = valid_hour(quotes, "refreshHour") {
            section.insert("refreshHour".to_string(), hour.into());
        }
        if let Some(include_custom) = valid_bool(quotes, "includeCustom") {
            section.insert("includeCustom".to_string(), include_custom.into());
        }
        if !section.is_empty() {
            patch.insert("quotes".to_string(), section.into());
        }
    }

    Some(serde_json::Value::Object(patch))
}

fn valid_bool(object: &serde_json::Map<String, serde_json::Value>, key: &str) -> Option<bool> {
    object.get(key).and_then(serde_json::Value::as_bool)
}

fn valid_u32(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    allowed: &[u64],
) -> Option<u64> {
    object
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .filter(|value| allowed.contains(value))
}

fn valid_u32_range(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    max: u64,
) -> Option<u64> {
    object
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .filter(|value| *value <= max)
}

fn valid_hour(object: &serde_json::Map<String, serde_json::Value>, key: &str) -> Option<u64> {
    valid_u32_range(object, key, 23)
}

fn valid_enum<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
    allowed: &[&str],
) -> Option<&'a str> {
    object
        .get(key)
        .and_then(serde_json::Value::as_str)
        .filter(|value| allowed.contains(value))
}

/// Même règle que la validation de `config.json` (`fr-FR`, `en-US`, `fr`).
fn is_valid_locale(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() == 2 {
        return bytes.iter().all(|byte| byte.is_ascii_lowercase());
    }
    bytes.len() == 5
        && bytes[0..2].iter().all(|byte| byte.is_ascii_lowercase())
        && bytes[2] == b'-'
        && bytes[3..5].iter().all(|byte| byte.is_ascii_uppercase())
}

fn is_valid_accent_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|byte| byte.is_ascii_hexdigit())
}

// ---------------------------------------------------------------------------
// Clés de chiffrement : état, déverrouillage, configuration initiale
// ---------------------------------------------------------------------------

/// `true` si l'enregistrement porte encore l'ancienne enveloppe phrase de
/// passe (v1 legacy, transition à faire ou à terminer).
pub fn has_legacy_envelope(record: &KeyRecord) -> bool {
    record.wrapped_key_passphrase.is_some() || record.passphrase_salt.is_some()
}

/// État du chiffrement pour l'UI, fonction pure de l'enregistrement
/// serveur et de la présence d'une clé utilisable sur cet appareil :
/// `not-configured` (premier appareil), `ready` (clé sur l'appareil),
/// `legacy-transition` (ancien modèle, clé absente), `pairing-required`
/// (clés existantes, clé absente de cet appareil).
pub fn encryption_state_name(record: Option<&KeyRecord>, key_on_device: bool) -> &'static str {
    match record {
        None => "not-configured",
        Some(_) if key_on_device => "ready",
        Some(record) if has_legacy_envelope(record) => "legacy-transition",
        Some(_) => "pairing-required",
    }
}

/// Empreinte SHA-256 (hex) de l'enregistrement de clés courant, même
/// forme canonique que la PWA (`keyRecordFingerprint`). Lie la clé de
/// l'appareil aux enveloppes exactes connues : clés recréées, secours
/// régénéré ailleurs ou enregistrement disparu = empreinte différente =
/// invalidation propre au lieu d'un déverrouillage périmé silencieux.
/// Aucun secret : enveloppes et sels sont déjà stockés côté serveur.
pub fn key_record_fingerprint(record: &KeyRecord) -> String {
    let canonical = serde_json::json!([
        record.version,
        record.wrapped_key_passphrase,
        record.passphrase_salt,
        record.wrapped_key_recovery,
        record.recovery_salt,
        record.kdf_params.algo,
        record.kdf_params.memory_kib,
        record.kdf_params.iterations,
        record.kdf_params.parallelism,
        record.kdf_params.hash_length,
    ])
    .to_string();
    crate::vault::hash::sha256_bytes(canonical.as_bytes())
}

/// Empreinte de l'enregistrement courant côté serveur, `None` s'il
/// n'existe pas (clés jamais configurées ou supprimées).
pub async fn current_key_record_fingerprint<R: RemoteStore>(
    remote: &R,
) -> Result<Option<String>, DayaliError> {
    Ok(remote
        .fetch_key_record()
        .await?
        .map(|record| key_record_fingerprint(&record)))
}

fn no_key_record() -> DayaliError {
    DayaliError::new(
        ErrorCode::Unauthorized,
        "aucun enregistrement de clés pour ce compte : configurez le chiffrement d'abord",
    )
}

/// Configuration initiale (premier appareil) : génère automatiquement la
/// clé de données et la phrase de secours, crée l'enregistrement v2
/// (seule enveloppe : le secours). Refuse si un enregistrement existe
/// déjà — écraser des enveloppes rendrait les données illisibles. Rend la
/// clé (à stocker sur l'appareil par l'appelant), la phrase de secours
/// (à afficher une seule fois) et l'enregistrement créé.
pub async fn setup_encryption<R: RemoteStore>(
    remote: &R,
) -> Result<(DataKey, String, KeyRecord), DayaliError> {
    if remote.fetch_key_record().await?.is_some() {
        return Err(DayaliError::new(
            ErrorCode::Conflict,
            "des clés existent déjà pour ce compte (configurées sur un autre appareil) : appairez cet appareil ou utilisez votre phrase de secours",
        ));
    }
    let key = dayali_crypto::generate_data_key().map_err(crypto_error)?;
    let recovery = dayali_crypto::generate_recovery_phrase().map_err(crypto_error)?;
    let record = dayali_crypto::create_key_record_without_passphrase(
        &key,
        &recovery.entropy[..],
        &dayali_crypto::KdfParams::default(),
    )
    .map_err(crypto_error)?;
    remote.insert_key_record(&record).await?;
    Ok((key, recovery.phrase, record))
}

/// Récupération par la phrase de secours (12 mots) : déballage de
/// l'enveloppe serveur. Erreur explicite si la phrase est mauvaise
/// (`E_UNAUTHORIZED`) ou mal recopiée (`E_SCHEMA_INVALID`).
pub async fn recover_with_phrase<R: RemoteStore>(
    remote: &R,
    phrase: &str,
) -> Result<(DataKey, KeyRecord), DayaliError> {
    let entropy = dayali_crypto::recovery_entropy_from_phrase(phrase).map_err(crypto_error)?;
    let record = remote.fetch_key_record().await?.ok_or_else(no_key_record)?;
    let key =
        dayali_crypto::unwrap_with_recovery(&record, &entropy[..]).map_err(
            |error| match error {
                CryptoError::WrongSecret => DayaliError::new(
                    ErrorCode::Unauthorized,
                    "phrase de secours incorrecte pour ce compte",
                ),
                other => crypto_error(other),
            },
        )?;
    Ok((key, record))
}

/// Régénère la phrase de secours : nouvelle enveloppe serveur pour la même
/// clé de données. Rend la nouvelle phrase (affichée une fois) et
/// l'enregistrement après mise à jour, pour réécrire l'empreinte de la
/// clé d'appareil. Les autres appareils, dont l'empreinte ne correspondra
/// plus, devront être réappairés ou récupérés avec la nouvelle phrase.
pub async fn regenerate_recovery<R: RemoteStore>(
    remote: &R,
    key: &DataKey,
) -> Result<(String, KeyRecord), DayaliError> {
    let record = remote.fetch_key_record().await?.ok_or_else(no_key_record)?;
    let recovery = dayali_crypto::generate_recovery_phrase().map_err(crypto_error)?;
    let updated = dayali_crypto::rewrap_with_recovery(&record, key, &recovery.entropy[..])
        .map_err(crypto_error)?;
    remote.update_recovery_wrap(&updated).await?;
    Ok((recovery.phrase, updated))
}

/// Résultat d'une transition legacy : clé et enregistrement à jour, plus
/// un avertissement éventuel si la suppression serveur a échoué (état prêt
/// localement, jamais d'enfermement).
pub struct TransitionOutcome {
    pub key: DataKey,
    pub record: KeyRecord,
    pub warning: Option<String>,
}

impl std::fmt::Debug for TransitionOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransitionOutcome")
            .field("key", &self.key)
            .field("record", &self.record)
            .field("warning", &self.warning)
            .finish()
    }
}

/// Transition depuis l'ancien modèle : déverrouille l'enveloppe phrase de
/// passe une dernière fois, puis supprime cette enveloppe côté serveur
/// (`null` + version 2). Si la suppression échoue, la clé reste utilisable
/// localement et l'avertissement explique de réessayer ; l'empreinte
/// rendue est alors celle de l'ancien enregistrement, cohérente avec le
/// serveur.
pub async fn transition_legacy<R: RemoteStore>(
    remote: &R,
    passphrase: &str,
) -> Result<TransitionOutcome, DayaliError> {
    let record = remote.fetch_key_record().await?.ok_or_else(no_key_record)?;
    if !has_legacy_envelope(&record) {
        return Err(DayaliError::new(
            ErrorCode::Conflict,
            "aucune ancienne enveloppe phrase de passe à transitionner pour ce compte",
        ));
    }
    let key =
        dayali_crypto::unwrap_with_passphrase(&record, passphrase).map_err(
            |error| match error {
                CryptoError::WrongSecret => {
                    DayaliError::new(ErrorCode::Unauthorized, "phrase de passe incorrecte")
                }
                other => crypto_error(other),
            },
        )?;
    match remote.clear_passphrase_wrap().await {
        Ok(()) => {
            let mut updated = record;
            updated.version = 2;
            updated.wrapped_key_passphrase = None;
            updated.passphrase_salt = None;
            Ok(TransitionOutcome {
                key,
                record: updated,
                warning: None,
            })
        }
        Err(error) => Ok(TransitionOutcome {
            key,
            record,
            warning: Some(format!(
                "clé stockée sur cet appareil, mais la suppression de l'ancienne enveloppe phrase de passe côté serveur a échoué ({}) : réessayez la transition plus tard, vos données restent accessibles",
                error.message
            )),
        }),
    }
}

// ---------------------------------------------------------------------------
// Appairage d'appareil (relais `pairing_sessions`)
// ---------------------------------------------------------------------------

/// Durée de vie d'une session d'appairage, imposée côté client à la
/// création (`expires_at`) et revérifiée à chaque lecture.
pub const PAIRING_TTL_MINUTES: i64 = 5;

/// Plafond de codes faux présentés contre une session : au-delà, elle est
/// abandonnée et il faut générer un nouveau code (même plafond que la PWA).
pub const PAIRING_MAX_ATTEMPTS: i64 = 5;

/// Ligne `pairing_sessions` telle qu'échangée avec PostgREST (snake_case,
/// migration 0003). Ne contient aucun secret en clair : empreinte du code
/// court, clé publique éphémère du nouvel appareil, et — une fois
/// approuvée — la clé de données scellée pour cette clé publique.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingSessionRow {
    pub id: String,
    pub user_id: String,
    pub code_hash: String,
    pub public_key: String,
    pub device_label: Option<String>,
    /// `pending`, `approved` ou `claimed` (l'expiration est calculée
    /// depuis `expires_at`, pas stockée).
    pub status: String,
    pub encrypted_payload: Option<String>,
    pub attempts: i64,
    pub expires_at: String,
    #[serde(skip_serializing, default)]
    pub created_at: String,
    #[serde(skip_serializing, default)]
    pub updated_at: String,
}

impl PairingSessionRow {
    /// `true` si la session a dépassé son `expires_at` (illisible = expirée,
    /// jamais le contraire).
    pub fn is_expired(&self, now: DateTime<Utc>) -> bool {
        parse_iso(&self.expires_at).map_or(true, |expires| expires <= now)
    }
}

/// Adaptateur vers `dayali_crypto::pairing` (chantier A, protocole p1).
///
/// Sens du scellement : l'approbateur génère sa propre paire éphémère ;
/// `seal` rend la charge `p1.…` et sa clé publique, déposée dans la
/// colonne `public_key` du relais à l'approbation (elle portait celle du
/// demandeur en `pending`). Le demandeur ouvre avec sa paire et cette clé
/// publique d'approbateur.
pub mod pairing_crypto {
    use dayali_crypto::{CryptoError, DataKey};

    pub use dayali_crypto::pairing::PairingKeyPair;

    /// Charge scellée + clé publique éphémère de l'approbateur.
    pub struct Sealed {
        pub payload: String,
        pub approver_public_key: String,
    }

    pub fn generate_keypair() -> Result<PairingKeyPair, CryptoError> {
        dayali_crypto::pairing::generate_pairing_key_pair()
    }

    pub fn seal(
        data_key: &DataKey,
        requester_public_b64: &str,
        session_id: &str,
        user_id: &str,
    ) -> Result<Sealed, CryptoError> {
        let sealed = dayali_crypto::pairing::seal_data_key_for_pairing(
            data_key,
            requester_public_b64,
            session_id,
            user_id,
        )?;
        Ok(Sealed {
            payload: sealed.payload,
            approver_public_key: sealed.public_key_b64,
        })
    }

    pub fn open(
        key_pair: &PairingKeyPair,
        approver_public_b64: &str,
        payload: &str,
        session_id: &str,
        user_id: &str,
    ) -> Result<DataKey, CryptoError> {
        dayali_crypto::pairing::open_pairing_payload(
            key_pair,
            approver_public_b64,
            payload,
            session_id,
            user_id,
        )
    }

    /// Code court normalisé (8 caractères, sans tiret), fraîchement généré.
    pub fn generate_code8() -> Result<String, CryptoError> {
        let display = dayali_crypto::pairing::generate_pairing_code()?;
        dayali_crypto::pairing::normalize_pairing_code(&display)
    }

    /// Normalise un code saisi (casse, tirets, espaces tolérés).
    pub fn normalize_code(input: &str) -> Option<String> {
        dayali_crypto::pairing::normalize_pairing_code(input).ok()
    }

    /// Empreinte SHA-256 hex du code normalisé, stockée dans le relais.
    pub fn code_hash(code8: &str) -> Result<String, CryptoError> {
        dayali_crypto::pairing::pairing_code_hash(code8)
    }

    /// Empreinte affichable d'une clé publique, forme `XXXX-XXXX`.
    pub fn fingerprint(public_b64: &str) -> Result<String, CryptoError> {
        dayali_crypto::pairing::pairing_fingerprint(public_b64)
    }

    pub fn format_qr(
        session_id: &str,
        code8: &str,
        public_b64: &str,
    ) -> Result<String, CryptoError> {
        dayali_crypto::pairing::format_pairing_qr(&dayali_crypto::pairing::PairingQr {
            session_id: session_id.to_string(),
            code: code8.to_string(),
            public_key_b64: public_b64.to_string(),
        })
    }

    /// Chaîne QR décomposée : session, code normalisé, clé publique.
    pub struct ParsedQr {
        pub session_id: String,
        pub code8: String,
        pub public_key: String,
    }

    pub fn parse_qr(input: &str) -> Result<ParsedQr, CryptoError> {
        let parsed = dayali_crypto::pairing::parse_pairing_qr(input)?;
        Ok(ParsedQr {
            session_id: parsed.session_id,
            code8: parsed.code,
            public_key: parsed.public_key_b64,
        })
    }
}

/// Session d'appairage créée par ce nouvel appareil : le secret éphémère
/// reste en mémoire (jamais persisté), le reste est affiché à l'utilisateur.
pub struct PairingStartOutcome {
    pub secret: pairing_crypto::PairingKeyPair,
    pub public_key: String,
    pub session_id: String,
    /// Code affiché, forme `XXXX-XXXX`.
    pub code: String,
    pub qr_payload: String,
    pub fingerprint: String,
    pub expires_at: String,
}

/// Nouvel appareil : génère la paire éphémère et le code court, crée la
/// session dans le relais (TTL 5 minutes). Refuse si aucun enregistrement
/// de clés n'existe (premier appareil : c'est `setup_encryption`).
pub async fn pairing_start<R: RemoteStore>(
    remote: &R,
    user_id: &str,
    device_label: &str,
    now: DateTime<Utc>,
) -> Result<PairingStartOutcome, DayaliError> {
    if remote.fetch_key_record().await?.is_none() {
        return Err(no_key_record());
    }
    let secret = pairing_crypto::generate_keypair().map_err(crypto_error)?;
    let public_key = secret.public_key_b64();
    let code8 = pairing_crypto::generate_code8().map_err(crypto_error)?;
    let session_id = uuid::Uuid::now_v7().to_string();
    let expires_at = to_iso(now + chrono::Duration::minutes(PAIRING_TTL_MINUTES));
    let row = PairingSessionRow {
        id: session_id.clone(),
        user_id: user_id.to_string(),
        code_hash: pairing_crypto::code_hash(&code8).map_err(crypto_error)?,
        public_key: public_key.clone(),
        device_label: Some(device_label.to_string()),
        status: "pending".to_string(),
        encrypted_payload: None,
        attempts: 0,
        expires_at: expires_at.clone(),
        created_at: String::new(),
        updated_at: String::new(),
    };
    remote.create_pairing_session(&row).await?;
    Ok(PairingStartOutcome {
        secret,
        qr_payload: pairing_crypto::format_qr(&session_id, &code8, &public_key)
            .map_err(crypto_error)?,
        fingerprint: pairing_crypto::fingerprint(&public_key).map_err(crypto_error)?,
        code: format!("{}-{}", &code8[..4], &code8[4..]),
        public_key,
        session_id,
        expires_at,
    })
}

/// Résultat d'une interrogation d'appairage par le nouvel appareil. Si
/// `approved`, la clé est déchiffrée mais la session n'est pas encore
/// marquée récupérée : l'appelant stocke d'abord la clé sur l'appareil,
/// puis appelle [`pairing_claim`] — un échec de stockage ne doit pas
/// perdre la clé scellée.
pub struct PairingPollOutcome {
    /// `pending`, `approved`, `expired` ou `claimed`.
    pub state: &'static str,
    pub key: Option<DataKey>,
    pub record: Option<KeyRecord>,
}

pub async fn pairing_poll<R: RemoteStore>(
    remote: &R,
    secret: &pairing_crypto::PairingKeyPair,
    session_id: &str,
    user_id: &str,
    now: DateTime<Utc>,
) -> Result<PairingPollOutcome, DayaliError> {
    let row = remote
        .fetch_pairing_session(session_id)
        .await?
        .ok_or_else(|| {
            DayaliError::new(
                ErrorCode::NotFound,
                "session d'appairage introuvable : générez un nouveau code",
            )
        })?;
    let outcome = |state: &'static str| PairingPollOutcome {
        state,
        key: None,
        record: None,
    };
    if row.status == "claimed" {
        return Ok(outcome("claimed"));
    }
    if row.is_expired(now) {
        return Ok(outcome("expired"));
    }
    if row.status == "pending" {
        return Ok(outcome("pending"));
    }
    if row.status != "approved" {
        return Err(DayaliError::new(
            ErrorCode::SchemaInvalid,
            format!("état de session d'appairage inconnu : {}", row.status),
        ));
    }
    let payload = row.encrypted_payload.as_deref().ok_or_else(|| {
        DayaliError::new(
            ErrorCode::SchemaInvalid,
            "session approuvée sans charge scellée : générez un nouveau code",
        )
    })?;
    // En `approved`, `public_key` porte la clé éphémère de l'approbateur.
    let key = pairing_crypto::open(secret, &row.public_key, payload, session_id, user_id)
        .map_err(|error| match error {
            CryptoError::WrongSecret => DayaliError::new(
                ErrorCode::Unauthorized,
                "charge d'appairage illisible : générez un nouveau code et réapprouvez depuis l'autre appareil",
            ),
            other => crypto_error(other),
        })?;
    let record = remote.fetch_key_record().await?.ok_or_else(no_key_record)?;
    Ok(PairingPollOutcome {
        state: "approved",
        key: Some(key),
        record: Some(record),
    })
}

/// Marque la session récupérée (et efface la charge scellée côté relais).
pub async fn pairing_claim<R: RemoteStore>(
    remote: &R,
    session_id: &str,
) -> Result<(), DayaliError> {
    remote.claim_pairing_session(session_id).await
}

/// Appareil approbateur : retrouve une session en attente par code court
/// saisi ou chaîne QR collée. En mode QR, session, code et clé publique
/// sont recoupés avec la ligne du relais (anti-substitution) ; en mode
/// code, l'empreinte du code désigne la session. Refuse expirée ou déjà
/// traitée.
pub async fn pairing_lookup<R: RemoteStore>(
    remote: &R,
    code_or_qr: &str,
    now: DateTime<Utc>,
) -> Result<PairingSessionRow, DayaliError> {
    let input = code_or_qr.trim();
    let row = if input.starts_with("dayali-pair:") {
        let parsed = pairing_crypto::parse_qr(input).map_err(|_| {
            DayaliError::schema_invalid(
                "/codeOrQr",
                "chaîne QR d'appairage illisible : collez-la en entier, ou saisissez le code à 8 caractères",
            )
        })?;
        let row = remote
            .fetch_pairing_session(&parsed.session_id)
            .await?
            .ok_or_else(pairing_not_found)?;
        let code8 = pairing_crypto::normalize_code(&parsed.code8).ok_or_else(|| {
            DayaliError::schema_invalid("/codeOrQr", "code d'appairage illisible dans la chaîne QR")
        })?;
        if row.code_hash != pairing_crypto::code_hash(&code8).map_err(crypto_error)?
            || row.public_key != parsed.public_key
        {
            let _ = remote
                .record_pairing_failed_attempt(&row.id, row.attempts)
                .await;
            return Err(DayaliError::new(
                ErrorCode::Unauthorized,
                "chaîne QR incohérente avec la session d'appairage : ne l'approuvez pas, régénérez un code sur le nouvel appareil",
            ));
        }
        row
    } else {
        let code8 = pairing_crypto::normalize_code(input).ok_or_else(|| {
            DayaliError::schema_invalid(
                "/codeOrQr",
                "code d'appairage illisible : saisissez le code à 8 caractères ou collez la chaîne QR complète",
            )
        })?;
        remote
            .fetch_pairing_session_by_code_hash(
                &pairing_crypto::code_hash(&code8).map_err(crypto_error)?,
            )
            .await?
            .ok_or_else(pairing_not_found)?
    };
    if row.is_expired(now) {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "code d'appairage expiré : générez-en un nouveau sur le nouvel appareil",
        ));
    }
    if row.status != "pending" {
        return Err(DayaliError::new(
            ErrorCode::Conflict,
            "cette session d'appairage a déjà été approuvée ou récupérée",
        ));
    }
    if row.attempts >= PAIRING_MAX_ATTEMPTS {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "trop de codes faux présentés contre cette demande : elle est abandonnée, générez un nouveau code sur le nouvel appareil",
        ));
    }
    Ok(row)
}

fn pairing_not_found() -> DayaliError {
    DayaliError::new(
        ErrorCode::NotFound,
        "aucune session d'appairage en attente pour ce code : vérifiez le code et qu'il n'a pas expiré",
    )
}

/// Appareil approbateur déverrouillé : scelle la clé de données pour la
/// clé publique éphémère du nouvel appareil et dépose la charge dans le
/// relais. Refuse expirée ou déjà approuvée (revérifié, puis écriture
/// conditionnelle à 1 ligne côté relais).
pub async fn pairing_approve<R: RemoteStore>(
    remote: &R,
    key: &DataKey,
    session_id: &str,
    user_id: &str,
    now: DateTime<Utc>,
) -> Result<(), DayaliError> {
    let row = remote
        .fetch_pairing_session(session_id)
        .await?
        .ok_or_else(pairing_not_found)?;
    if row.is_expired(now) {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "code d'appairage expiré : générez-en un nouveau sur le nouvel appareil",
        ));
    }
    if row.status != "pending" {
        return Err(DayaliError::new(
            ErrorCode::Conflict,
            "cette session d'appairage a déjà été approuvée ou récupérée",
        ));
    }
    if row.attempts >= PAIRING_MAX_ATTEMPTS {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "trop de codes faux présentés contre cette demande : elle est abandonnée, générez un nouveau code sur le nouvel appareil",
        ));
    }
    let sealed =
        pairing_crypto::seal(key, &row.public_key, session_id, user_id).map_err(crypto_error)?;
    remote
        .approve_pairing_session(session_id, &sealed.payload, &sealed.approver_public_key)
        .await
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
    key: &DataKey,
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
        undecryptable_titles: BTreeMap::new(),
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

        // Ligne vivante : déchiffrer le titre avant toute application. Le
        // clair hérité est lu tel quel. Un titre illisible (mauvaise clé,
        // corruption) n'écrase jamais un titre local lisible : si un fichier
        // local existe, la ligne est ignorée avec avertissement ; sinon le
        // rappel est créé avec le placeholder et le chiffré d'origine est
        // préservé pour l'envoi (voir `push_reminders`).
        let decrypted_title = decrypt_remote_title(key, &row.title);
        if decrypted_title.is_err() {
            outcome
                .undecryptable_titles
                .insert(row.id.clone(), row.title.clone());
            if local.is_some() {
                outcome.warnings.push(format!(
                    "reminders/{}.json : titre distant illisible avec la clé déverrouillée, version locale conservée",
                    row.id
                ));
                continue;
            }
            outcome.warnings.push(format!(
                "reminders/{}.json : titre distant illisible avec la clé déverrouillée, placeholder affiché",
                row.id
            ));
        }
        let title = decrypted_title.unwrap_or_else(|_| UNREADABLE_TITLE.to_string());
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
                match row_to_reminder(row, title, None, &list_id, machine_id, time_zone) {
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
                    Ok(local_row) if rows_equal_for_sync(&local_row, row, key) => continue,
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
                match row_to_reminder(row, title, Some(local), &list_id, machine_id, time_zone) {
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
/// identique sur les champs synchronisés (elle vient d'être tirée) — la
/// comparaison des titres est sémantique (clair local vs distant déchiffré).
/// Tout titre envoyé est chiffré, y compris celui d'une suppression douce
/// `cancelled`/`abandoned` ; seule la ligne de suppression d'un fichier
/// absent porte un titre vide (aucun contenu à protéger). Un rappel au
/// titre placeholder dont le chiffré d'origine est connu
/// (`undecryptable_titles`) réémet ce chiffré tel quel : modifier un autre
/// champ ne détruit pas un titre qu'on ne sait pas relire ; le renommer
/// (titre différent du placeholder) le remplace par un nouveau chiffré.
pub async fn push_reminders<R: RemoteStore>(
    root: &Path,
    time_zone: Tz,
    binding: &mut SyncBinding,
    remote: &R,
    pull: &PullOutcome,
    key: &DataKey,
    at: DateTime<Utc>,
) -> Result<PushOutcome, DayaliError> {
    let fetched = &pull.fetched;
    let undecryptable_titles = &pull.undecryptable_titles;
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
                    encrypt_row_title(&mut row, key)?;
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
                let mut row = reminder_to_row(reminder, &user_id, &vault_id, time_zone)?;
                if let Some(remote_row) = fetched_by_id.get(reminder.id.as_str()) {
                    if rows_equal_for_sync(&row, remote_row, key) {
                        continue;
                    }
                }
                if updated > max_pushed_updated.unwrap_or(DateTime::<Utc>::MIN_UTC) {
                    max_pushed_updated = Some(updated);
                }
                match undecryptable_titles.get(&reminder.id) {
                    Some(ciphertext) if reminder.title == UNREADABLE_TITLE => {
                        row.title = ciphertext.clone();
                    }
                    _ => encrypt_row_title(&mut row, key)?,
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

// ---------------------------------------------------------------------------
// Clé sur l'appareil (trousseau système, liée vault + compte)
// ---------------------------------------------------------------------------

/// AAD du contrôle d'intégrité local de la clé d'appareil. Même étiquette
/// que la PWA ; jamais stockée côté serveur, hors format e2e-v1.
const DEVICE_UNLOCK_CHECK_AAD: &str = "dayali-companion:device-unlock-check:v1";

/// Clé de données restaurée depuis le trousseau de cet appareil, avec
/// l'empreinte des enveloppes au moment où elle a été stockée.
pub struct DeviceDataKey {
    pub key: DataKey,
    pub key_record_fingerprint: String,
}

/// Charge utile JSON de l'entrée trousseau. La clé y est en hexadécimal :
/// c'est le trousseau du système qui la protège au repos, jamais un
/// fichier du vault ni du disque applicatif.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeviceKeyPayload {
    version: u32,
    vault_id: String,
    user_id: String,
    key_hex: String,
    key_record_fingerprint: String,
    /// Texte connu chiffré avec la clé : détecte corruption/altération.
    check: String,
}

fn device_check_plaintext(vault_id: &str, user_id: &str) -> String {
    format!("dayali-device-unlock:{vault_id}:{user_id}")
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hex_decode_32(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (index, pair) in text.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let hi = char::from(pair[0]).to_digit(16)?;
        let lo = char::from(pair[1]).to_digit(16)?;
        out[index] = ((hi << 4) | lo) as u8;
    }
    Some(out)
}

fn encode_device_key(
    vault_id: &str,
    user_id: &str,
    key: &DataKey,
    key_record_fingerprint: &str,
) -> Result<String, DayaliError> {
    let check = dayali_crypto::encrypt_text(
        key,
        &device_check_plaintext(vault_id, user_id),
        DEVICE_UNLOCK_CHECK_AAD,
    )
    .map_err(crypto_error)?;
    let payload = DeviceKeyPayload {
        version: 1,
        vault_id: vault_id.to_string(),
        user_id: user_id.to_string(),
        key_hex: hex_encode(&*key.export_for_keyring()),
        key_record_fingerprint: key_record_fingerprint.to_string(),
        check,
    };
    serde_json::to_string(&payload).map_err(|error| {
        DayaliError::internal(format!(
            "sérialisation de la clé d'appareil impossible : {error}"
        ))
    })
}

/// Décode et valide une charge utile pour ce couple exact vault + compte.
/// `None` = absente de fait : corrompue, altérée ou pour un autre couple
/// (l'appelant supprime alors l'entrée ; il faudra réappairer ou récupérer).
fn decode_device_key(json: &str, vault_id: &str, user_id: &str) -> Option<DeviceDataKey> {
    let payload: DeviceKeyPayload = serde_json::from_str(json).ok()?;
    if payload.version != 1 || payload.vault_id != vault_id || payload.user_id != user_id {
        return None;
    }
    let key = DataKey::from_bytes(hex_decode_32(&payload.key_hex)?);
    let plaintext =
        dayali_crypto::decrypt_text(&key, &payload.check, DEVICE_UNLOCK_CHECK_AAD).ok()?;
    if plaintext != device_check_plaintext(vault_id, user_id) {
        return None;
    }
    Some(DeviceDataKey {
        key,
        key_record_fingerprint: payload.key_record_fingerprint,
    })
}

/// Stockage de la clé sur cet appareil, lié au couple vault + compte.
/// Production : trousseau du système, même service que la session mais
/// entrée séparée (`KeyringDeviceKeyStore`). Tests : mémoire
/// (`InMemoryDeviceKeyStore`), même sérialisation/validation.
pub trait DeviceKeyStore {
    /// Clé de ce couple, `None` si absente ou invalide (invalide = entrée
    /// supprimée au passage, jamais utilisée).
    fn load(&self, vault_id: &str, user_id: &str) -> Result<Option<DeviceDataKey>, DayaliError>;
    /// Stocke (ou remplace) la clé de ce couple, avec l'empreinte des
    /// enveloppes courantes.
    fn save(
        &self,
        vault_id: &str,
        user_id: &str,
        key: &DataKey,
        key_record_fingerprint: &str,
    ) -> Result<(), DayaliError>;
    /// Supprime l'entrée de ce couple (retrait de l'appareil, déliaison,
    /// changement de compte ou de vault).
    fn delete(&self, vault_id: &str, user_id: &str) -> Result<(), DayaliError>;
}

/// Nom de compte trousseau de la clé d'appareil : distinct de l'entrée de
/// session (qui porte le seul `vault_id`), lié au couple vault + compte.
fn device_key_account(vault_id: &str, user_id: &str) -> String {
    format!("data-key:v1:{vault_id}:{user_id}")
}

/// Implémentation trousseau du système (même service que la session).
pub struct KeyringDeviceKeyStore;

impl DeviceKeyStore for KeyringDeviceKeyStore {
    fn load(&self, vault_id: &str, user_id: &str) -> Result<Option<DeviceDataKey>, DayaliError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &device_key_account(vault_id, user_id))
            .map_err(keyring_error)?;
        match entry.get_password() {
            Ok(json) => match decode_device_key(&json, vault_id, user_id) {
                Some(remembered) => Ok(Some(remembered)),
                None => {
                    // Entrée corrompue/altérée : la supprimer plutôt que
                    // déverrouiller avec une clé douteuse.
                    self.delete(vault_id, user_id)?;
                    Ok(None)
                }
            },
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(keyring_error(error)),
        }
    }

    fn save(
        &self,
        vault_id: &str,
        user_id: &str,
        key: &DataKey,
        key_record_fingerprint: &str,
    ) -> Result<(), DayaliError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &device_key_account(vault_id, user_id))
            .map_err(keyring_error)?;
        let json = encode_device_key(vault_id, user_id, key, key_record_fingerprint)?;
        entry.set_password(&json).map_err(keyring_error)
    }

    fn delete(&self, vault_id: &str, user_id: &str) -> Result<(), DayaliError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &device_key_account(vault_id, user_id))
            .map_err(keyring_error)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(keyring_error(error)),
        }
    }
}

/// Implémentation mémoire, pour les tests (aucun trousseau requis, même
/// charge utile JSON que la production).
#[cfg(test)]
#[derive(Default)]
pub struct InMemoryDeviceKeyStore {
    entries: std::sync::Mutex<std::collections::HashMap<(String, String), String>>,
}

#[cfg(test)]
impl InMemoryDeviceKeyStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Injecte une charge utile brute (tests de corruption).
    pub fn insert_raw(&self, vault_id: &str, user_id: &str, json: String) {
        self.entries
            .lock()
            .unwrap()
            .insert((vault_id.to_string(), user_id.to_string()), json);
    }

    pub fn contains(&self, vault_id: &str, user_id: &str) -> bool {
        self.entries
            .lock()
            .unwrap()
            .contains_key(&(vault_id.to_string(), user_id.to_string()))
    }
}

#[cfg(test)]
impl DeviceKeyStore for InMemoryDeviceKeyStore {
    fn load(&self, vault_id: &str, user_id: &str) -> Result<Option<DeviceDataKey>, DayaliError> {
        let json = self
            .entries
            .lock()
            .unwrap()
            .get(&(vault_id.to_string(), user_id.to_string()))
            .cloned();
        match json {
            None => Ok(None),
            Some(json) => match decode_device_key(&json, vault_id, user_id) {
                Some(remembered) => Ok(Some(remembered)),
                None => {
                    self.delete(vault_id, user_id)?;
                    Ok(None)
                }
            },
        }
    }

    fn save(
        &self,
        vault_id: &str,
        user_id: &str,
        key: &DataKey,
        key_record_fingerprint: &str,
    ) -> Result<(), DayaliError> {
        let json = encode_device_key(vault_id, user_id, key, key_record_fingerprint)?;
        self.entries
            .lock()
            .unwrap()
            .insert((vault_id.to_string(), user_id.to_string()), json);
        Ok(())
    }

    fn delete(&self, vault_id: &str, user_id: &str) -> Result<(), DayaliError> {
        self.entries
            .lock()
            .unwrap()
            .remove(&(vault_id.to_string(), user_id.to_string()));
        Ok(())
    }
}

/// Stocke la clé sur cet appareil, avec l'empreinte des enveloppes
/// courantes. Toujours, sans opt-in : c'est le modèle de clés (création,
/// appairage, récupération, transition). Un échec lève : on ne prétend
/// jamais avoir stocké la clé quand ce n'est pas le cas.
pub fn store_device_key<S: DeviceKeyStore>(
    store: &S,
    vault_id: &str,
    user_id: &str,
    key: &DataKey,
    record: &KeyRecord,
) -> Result<(), DayaliError> {
    store.save(vault_id, user_id, key, &key_record_fingerprint(record))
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

    /// PATCH `user_keys` de ce compte, vérifié à exactement 1 ligne.
    async fn patch_user_keys(
        &self,
        body: serde_json::Value,
        context: &str,
    ) -> Result<(), DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .patch(format!(
                "{}/rest/v1/user_keys?user_id=eq.{}",
                self.base_url, self.user_id
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .header("Prefer", "return=representation")
            .json(&body)
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, context))?;
        if !response.status().is_success() {
            return Err(map_http_status(response.status(), context));
        }
        let rows: Vec<UserKeysRow> = response
            .json()
            .await
            .map_err(|error| map_reqwest_error(error, context))?;
        if rows.len() != 1 {
            return Err(DayaliError::new(
                ErrorCode::NotFound,
                format!("{context} impossible : enregistrement introuvable ou ambigu"),
            ));
        }
        Ok(())
    }

    /// Première session d'appairage de ce compte matching le filtre
    /// PostgREST donné (sans le `?` initial).
    async fn fetch_pairing_session_where(
        &self,
        filter: &str,
    ) -> Result<Option<PairingSessionRow>, DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .get(format!(
                "{}/rest/v1/pairing_sessions?select=*&user_id=eq.{}&{}&limit=1",
                self.base_url, self.user_id, filter
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "lecture de la session d'appairage"))?;
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "lecture de la session d'appairage",
            ));
        }
        let rows: Vec<PairingSessionRow> = response
            .json()
            .await
            .map_err(|error| map_reqwest_error(error, "lecture de la session d'appairage"))?;
        Ok(rows.into_iter().next())
    }

    /// PATCH conditionnel d'une session d'appairage (`status` attendu),
    /// vérifié à exactement 1 ligne : une course (déjà approuvée ou
    /// récupérée entre-temps) est un conflit explicite, jamais un écrasement.
    async fn patch_pairing_session(
        &self,
        session_id: &str,
        expected_status: &str,
        body: serde_json::Value,
        context: &str,
    ) -> Result<(), DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .patch(format!(
                "{}/rest/v1/pairing_sessions?id=eq.{}&user_id=eq.{}&status=eq.{}",
                self.base_url, session_id, self.user_id, expected_status
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .header("Prefer", "return=representation")
            .json(&body)
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, context))?;
        if !response.status().is_success() {
            return Err(map_http_status(response.status(), context));
        }
        let rows: Vec<PairingSessionRow> = response
            .json()
            .await
            .map_err(|error| map_reqwest_error(error, context))?;
        if rows.len() != 1 {
            return Err(DayaliError::new(
                ErrorCode::Conflict,
                format!(
                    "{context} impossible : session déjà traitée ou expirée, générez un nouveau code"
                ),
            ));
        }
        Ok(())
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

    async fn fetch_key_record(&self) -> Result<Option<KeyRecord>, DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .get(format!(
                "{}/rest/v1/user_keys?select=*&user_id=eq.{}",
                self.base_url, self.user_id
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "lecture des clés de chiffrement"))?;
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "lecture des clés de chiffrement",
            ));
        }
        let rows: Vec<UserKeysRow> = response
            .json()
            .await
            .map_err(|error| map_reqwest_error(error, "lecture des clés de chiffrement"))?;
        Ok(rows.first().map(UserKeysRow::to_record))
    }

    async fn insert_key_record(&self, record: &KeyRecord) -> Result<(), DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let row = UserKeysRow::from_record(&self.user_id, record);
        let response = self
            .client
            .post(format!("{}/rest/v1/user_keys", self.base_url))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .json(&row)
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "enregistrement des clés de chiffrement"))?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            return Err(DayaliError::new(
                ErrorCode::Conflict,
                "des clés existent déjà pour ce compte (configurées sur un autre appareil) : appairez cet appareil ou utilisez votre phrase de secours",
            ));
        }
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "enregistrement des clés de chiffrement",
            ));
        }
        Ok(())
    }

    async fn update_recovery_wrap(&self, record: &KeyRecord) -> Result<(), DayaliError> {
        self.patch_user_keys(
            serde_json::json!({
                "wrapped_key_recovery": record.wrapped_key_recovery,
                "recovery_salt": record.recovery_salt,
            }),
            "mise à jour des clés de chiffrement",
        )
        .await
    }

    async fn clear_passphrase_wrap(&self) -> Result<(), DayaliError> {
        self.patch_user_keys(
            serde_json::json!({
                "wrapped_key_passphrase": null,
                "passphrase_salt": null,
                "version": 2,
            }),
            "suppression de l'ancienne enveloppe phrase de passe",
        )
        .await
    }

    async fn create_pairing_session(&self, row: &PairingSessionRow) -> Result<(), DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .post(format!("{}/rest/v1/pairing_sessions", self.base_url))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .json(row)
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "création de la session d'appairage"))?;
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "création de la session d'appairage",
            ));
        }
        Ok(())
    }

    async fn fetch_pairing_session(
        &self,
        session_id: &str,
    ) -> Result<Option<PairingSessionRow>, DayaliError> {
        self.fetch_pairing_session_where(&format!("id=eq.{session_id}"))
            .await
    }

    async fn fetch_pairing_session_by_code_hash(
        &self,
        code_hash: &str,
    ) -> Result<Option<PairingSessionRow>, DayaliError> {
        self.fetch_pairing_session_where(&format!("code_hash=eq.{code_hash}&order=created_at.desc"))
            .await
    }

    async fn approve_pairing_session(
        &self,
        session_id: &str,
        encrypted_payload: &str,
        approver_public_key: &str,
    ) -> Result<(), DayaliError> {
        self.patch_pairing_session(
            session_id,
            "pending",
            serde_json::json!({
                "status": "approved",
                "encrypted_payload": encrypted_payload,
                "public_key": approver_public_key,
            }),
            "approbation de l'appairage",
        )
        .await
    }

    async fn record_pairing_failed_attempt(
        &self,
        session_id: &str,
        attempts: i64,
    ) -> Result<(), DayaliError> {
        // Best effort : un échec d'incrément ne doit pas masquer le refus.
        let _ = self
            .patch_pairing_session(
                session_id,
                "pending",
                serde_json::json!({ "attempts": (attempts + 1).min(10) }),
                "compteur de tentatives d'appairage",
            )
            .await;
        Ok(())
    }

    async fn claim_pairing_session(&self, session_id: &str) -> Result<(), DayaliError> {
        self.patch_pairing_session(
            session_id,
            "approved",
            serde_json::json!({
                "status": "claimed",
                "encrypted_payload": null,
            }),
            "récupération de l'appairage",
        )
        .await
    }

    async fn fetch_preferences(&self) -> Result<Option<RemotePreferencesRow>, DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .get(format!(
                "{}/rest/v1/user_preferences?select=encrypted_payload,updated_at&user_id=eq.{}",
                self.base_url, self.user_id
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "lecture des préférences distantes"))?;
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "lecture des préférences distantes",
            ));
        }
        let rows: Vec<RemotePreferencesRow> = response
            .json()
            .await
            .map_err(|error| map_reqwest_error(error, "lecture des préférences distantes"))?;
        Ok(rows.into_iter().next())
    }

    async fn upsert_preferences(
        &self,
        user_id: &str,
        encrypted_payload: &str,
    ) -> Result<String, DayaliError> {
        let (anon_key, access_token) = self.rest_headers();
        let response = self
            .client
            .post(format!(
                "{}/rest/v1/user_preferences?on_conflict=user_id",
                self.base_url
            ))
            .header("apikey", &anon_key)
            .header("Authorization", format!("Bearer {access_token}"))
            .header(
                "Prefer",
                "resolution=merge-duplicates,return=representation",
            )
            .json(&serde_json::json!({
                "user_id": user_id,
                "encrypted_payload": encrypted_payload,
            }))
            .send()
            .await
            .map_err(|error| map_reqwest_error(error, "envoi des préférences distantes"))?;
        if !response.status().is_success() {
            return Err(map_http_status(
                response.status(),
                "envoi des préférences distantes",
            ));
        }
        let rows: Vec<RemotePreferencesRow> = response
            .json()
            .await
            .map_err(|error| map_reqwest_error(error, "envoi des préférences distantes"))?;
        if rows.len() != 1 {
            return Err(DayaliError::new(
                ErrorCode::NotFound,
                "envoi des préférences distantes impossible : ligne introuvable ou ambiguë",
            ));
        }
        Ok(rows.into_iter().next().unwrap().updated_at)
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
        key_record: Mutex<Option<KeyRecord>>,
        pairing_sessions: Mutex<BTreeMap<String, PairingSessionRow>>,
        clear_passphrase_fails: Mutex<bool>,
        preferences: Mutex<Option<RemotePreferencesRow>>,
        /// Horloge « serveur » rendue par l'upsert des préférences.
        preferences_server_at: Mutex<String>,
        preferences_fails: Mutex<bool>,
    }

    impl MockRemote {
        fn new() -> Self {
            Self {
                rows: Mutex::new(BTreeMap::new()),
                key_record: Mutex::new(None),
                pairing_sessions: Mutex::new(BTreeMap::new()),
                clear_passphrase_fails: Mutex::new(false),
                preferences: Mutex::new(None),
                preferences_server_at: Mutex::new(T2.to_string()),
                preferences_fails: Mutex::new(false),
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

        fn put_preferences(&self, row: RemotePreferencesRow) {
            *self.preferences.lock().unwrap() = Some(row);
        }

        fn get_preferences(&self) -> Option<RemotePreferencesRow> {
            self.preferences.lock().unwrap().clone()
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

        async fn fetch_key_record(&self) -> Result<Option<KeyRecord>, DayaliError> {
            Ok(self.key_record.lock().unwrap().clone())
        }

        async fn insert_key_record(&self, record: &KeyRecord) -> Result<(), DayaliError> {
            let mut slot = self.key_record.lock().unwrap();
            if slot.is_some() {
                return Err(DayaliError::new(
                    ErrorCode::Conflict,
                    "des clés existent déjà pour ce compte",
                ));
            }
            *slot = Some(record.clone());
            Ok(())
        }

        async fn update_recovery_wrap(&self, record: &KeyRecord) -> Result<(), DayaliError> {
            let mut slot = self.key_record.lock().unwrap();
            match slot.as_mut() {
                Some(existing) => {
                    existing.wrapped_key_recovery = record.wrapped_key_recovery.clone();
                    existing.recovery_salt = record.recovery_salt.clone();
                    Ok(())
                }
                None => Err(DayaliError::new(
                    ErrorCode::NotFound,
                    "enregistrement introuvable",
                )),
            }
        }

        async fn clear_passphrase_wrap(&self) -> Result<(), DayaliError> {
            if *self.clear_passphrase_fails.lock().unwrap() {
                return Err(DayaliError::new(
                    ErrorCode::Network,
                    "réseau simulé en échec",
                ));
            }
            let mut slot = self.key_record.lock().unwrap();
            match slot.as_mut() {
                Some(existing) => {
                    existing.version = 2;
                    existing.wrapped_key_passphrase = None;
                    existing.passphrase_salt = None;
                    Ok(())
                }
                None => Err(DayaliError::new(
                    ErrorCode::NotFound,
                    "enregistrement introuvable",
                )),
            }
        }

        async fn create_pairing_session(&self, row: &PairingSessionRow) -> Result<(), DayaliError> {
            self.pairing_sessions
                .lock()
                .unwrap()
                .insert(row.id.clone(), row.clone());
            Ok(())
        }

        async fn fetch_pairing_session(
            &self,
            session_id: &str,
        ) -> Result<Option<PairingSessionRow>, DayaliError> {
            Ok(self
                .pairing_sessions
                .lock()
                .unwrap()
                .get(session_id)
                .cloned())
        }

        async fn fetch_pairing_session_by_code_hash(
            &self,
            code_hash: &str,
        ) -> Result<Option<PairingSessionRow>, DayaliError> {
            Ok(self
                .pairing_sessions
                .lock()
                .unwrap()
                .values()
                .find(|row| row.code_hash == code_hash)
                .cloned())
        }

        async fn approve_pairing_session(
            &self,
            session_id: &str,
            encrypted_payload: &str,
            approver_public_key: &str,
        ) -> Result<(), DayaliError> {
            let mut sessions = self.pairing_sessions.lock().unwrap();
            match sessions.get_mut(session_id) {
                Some(row) if row.status == "pending" => {
                    row.status = "approved".to_string();
                    row.encrypted_payload = Some(encrypted_payload.to_string());
                    row.public_key = approver_public_key.to_string();
                    Ok(())
                }
                _ => Err(DayaliError::new(
                    ErrorCode::Conflict,
                    "session déjà traitée",
                )),
            }
        }

        async fn record_pairing_failed_attempt(
            &self,
            session_id: &str,
            attempts: i64,
        ) -> Result<(), DayaliError> {
            let mut sessions = self.pairing_sessions.lock().unwrap();
            if let Some(row) = sessions.get_mut(session_id) {
                if row.status == "pending" {
                    row.attempts = (attempts + 1).min(10);
                }
            }
            Ok(())
        }

        async fn claim_pairing_session(&self, session_id: &str) -> Result<(), DayaliError> {
            let mut sessions = self.pairing_sessions.lock().unwrap();
            match sessions.get_mut(session_id) {
                Some(row) if row.status == "approved" => {
                    row.status = "claimed".to_string();
                    row.encrypted_payload = None;
                    Ok(())
                }
                _ => Err(DayaliError::new(
                    ErrorCode::Conflict,
                    "session déjà traitée",
                )),
            }
        }

        async fn fetch_preferences(&self) -> Result<Option<RemotePreferencesRow>, DayaliError> {
            if *self.preferences_fails.lock().unwrap() {
                return Err(DayaliError::new(
                    ErrorCode::Network,
                    "réseau simulé en échec",
                ));
            }
            Ok(self.preferences.lock().unwrap().clone())
        }

        async fn upsert_preferences(
            &self,
            _user_id: &str,
            encrypted_payload: &str,
        ) -> Result<String, DayaliError> {
            if *self.preferences_fails.lock().unwrap() {
                return Err(DayaliError::new(
                    ErrorCode::Network,
                    "réseau simulé en échec",
                ));
            }
            let updated_at = self.preferences_server_at.lock().unwrap().clone();
            *self.preferences.lock().unwrap() = Some(RemotePreferencesRow {
                encrypted_payload: encrypted_payload.to_string(),
                updated_at: updated_at.clone(),
            });
            Ok(updated_at)
        }
    }

    /// Clé de test fixe : les titres poussés sont chiffrés avec elle, les
    /// lignes distantes injectées en clair restent lisibles (clair hérité).
    fn test_key() -> DataKey {
        DataKey::from_bytes([7u8; 32])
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
                preferences_synced_at: None,
                preferences_dirty_at: None,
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
        assert!(status_of(Some(&read), true, false, false).linked);
        assert!(status_of(Some(&read), true, false, false).session_present);
        assert!(!status_of(Some(&read), false, false, false).session_present);
        assert_eq!(
            status_of(Some(&read), true, false, false)
                .supabase_host
                .as_deref(),
            Some("exemple.supabase.co")
        );
        assert!(!status_of(None, false, false, false).linked);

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
            "Distant".to_string(),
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
            "Ouvert".to_string(),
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
        assert!(rows_equal_for_sync(&left, &right, &test_key()));
        right.title = "Différent".to_string();
        assert!(!rows_equal_for_sync(&left, &right, &test_key()));
        right.title = "Même".to_string();
        right.done = true;
        assert!(!rows_equal_for_sync(&left, &right, &test_key()));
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
            &test_key(),
            instant(T1),
        )
        .await
        .unwrap();
        assert_eq!(report.pushed, 2);
        assert_eq!(report.pulled, 0);
        assert_eq!(h.remote.len(), 2);
        let stored_title = h.remote.get(REMINDER_ID).unwrap().title;
        assert!(dayali_crypto::is_encrypted(&stored_title));
        assert_eq!(
            decrypt_remote_title(&test_key(), &stored_title).unwrap(),
            "Premier"
        );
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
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
            &test_key(),
            instant(T1),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unauthorized);
    }
    // -- Chiffrement E2E ------------------------------------------------------

    #[tokio::test]
    async fn push_never_sends_plaintext_titles() {
        let h = Harness::new();
        let reminder = h.create_reminder(REMINDER_ID, "Titre secret", instant(T0));
        h.create_reminder(OTHER_ID, "Autre secret", instant(T0));
        let mut binding = h.binding();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant(T1),
        )
        .await
        .unwrap();
        for id in [REMINDER_ID, OTHER_ID] {
            let title = h.remote.get(id).unwrap().title;
            assert!(
                dayali_crypto::is_encrypted(&title),
                "titre en clair : {title}"
            );
            assert!(!title.contains("secret"));
        }
        // Annulation locale : la ligne de suppression douce est chiffrée aussi.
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
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        let row = h.remote.get(REMINDER_ID).unwrap();
        assert!(row.deleted_at.is_some());
        assert!(dayali_crypto::is_encrypted(&row.title));
        assert_eq!(
            decrypt_remote_title(&test_key(), &row.title).unwrap(),
            "Titre secret"
        );
    }

    #[tokio::test]
    async fn legacy_plaintext_is_read_then_reencrypted_on_modified_push() {
        let h = Harness::new();
        // Ligne héritée écrite en clair par l'ancien bureau.
        h.remote
            .put(remote_row(REMINDER_ID, "Ancien titre clair", T1));
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 1);
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .title,
            "Ancien titre clair"
        );
        // Sans modification locale, la ligne distante reste en clair
        // (migration douce : re-chiffrement au prochain envoi modifié).
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(
            h.remote.get(REMINDER_ID).unwrap().title,
            "Ancien titre clair"
        );
        // Modification locale puis envoi : le titre part chiffré.
        let file_ref = svc_reminders::get_file_ref(&h.root, REMINDER_ID).unwrap();
        let mut local = svc_reminders::read_reminder(&h.root, REMINDER_ID).unwrap();
        local.status = ReminderStatus::Done;
        local.completed_at = Some("2026-10-27T11:00:00.000Z".to_string());
        svc_reminders::save(
            &h.root,
            local,
            Some(&file_ref.hash),
            &h.machine_id,
            instant("2026-10-27T11:00:00.000Z"),
        )
        .unwrap();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant("2026-10-27T11:00:00.000Z"),
        )
        .await
        .unwrap();
        let stored = h.remote.get(REMINDER_ID).unwrap().title;
        assert!(dayali_crypto::is_encrypted(&stored));
        assert_eq!(
            decrypt_remote_title(&test_key(), &stored).unwrap(),
            "Ancien titre clair"
        );
    }

    #[tokio::test]
    async fn undecryptable_title_placeholder_and_ciphertext_preserved() {
        let h = Harness::new();
        let other_key = DataKey::from_bytes([9u8; 32]);
        let ciphertext =
            dayali_crypto::encrypt_text(&other_key, "Titre d'une autre clé", aad::REMINDER_TITLE)
                .unwrap();
        h.remote.put(remote_row(REMINDER_ID, &ciphertext, T1));
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 1);
        assert!(!report.warnings.is_empty());
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .title,
            UNREADABLE_TITLE
        );
        // Modifier un autre champ (échéance) ne détruit pas le chiffré.
        let file_ref = svc_reminders::get_file_ref(&h.root, REMINDER_ID).unwrap();
        let mut local = svc_reminders::read_reminder(&h.root, REMINDER_ID).unwrap();
        local.due_date = Some("2026-11-01".to_string());
        svc_reminders::save(
            &h.root,
            local,
            Some(&file_ref.hash),
            &h.machine_id,
            instant("2026-10-27T11:00:00.000Z"),
        )
        .unwrap();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant("2026-10-27T11:00:00.000Z"),
        )
        .await
        .unwrap();
        let row = h.remote.get(REMINDER_ID).unwrap();
        assert_eq!(row.title, ciphertext);
        assert!(row.due_at.is_some());
        // Renommer remplace le chiffré par un nouveau, lisible avec notre clé.
        let file_ref = svc_reminders::get_file_ref(&h.root, REMINDER_ID).unwrap();
        let mut local = svc_reminders::read_reminder(&h.root, REMINDER_ID).unwrap();
        local.title = "Titre renommé".to_string();
        svc_reminders::save(
            &h.root,
            local,
            Some(&file_ref.hash),
            &h.machine_id,
            instant("2026-10-27T12:00:00.000Z"),
        )
        .unwrap();
        sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant("2026-10-27T12:00:00.000Z"),
        )
        .await
        .unwrap();
        assert_eq!(
            decrypt_remote_title(&test_key(), &h.remote.get(REMINDER_ID).unwrap().title).unwrap(),
            "Titre renommé"
        );
    }

    #[tokio::test]
    async fn undecryptable_title_does_not_overwrite_local() {
        let h = Harness::new();
        h.create_reminder(REMINDER_ID, "Titre local lisible", instant(T0));
        let other_key = DataKey::from_bytes([9u8; 32]);
        let ciphertext =
            dayali_crypto::encrypt_text(&other_key, "Illisible", aad::REMINDER_TITLE).unwrap();
        h.remote.put(remote_row(REMINDER_ID, &ciphertext, T1));
        let mut binding = h.binding();
        let report = sync_once(
            &h.root,
            &h.machine_id,
            chrono_tz::UTC,
            &mut binding,
            &h.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(report.pulled, 0);
        assert!(!report.warnings.is_empty());
        assert_eq!(
            svc_reminders::read_reminder(&h.root, REMINDER_ID)
                .unwrap()
                .title,
            "Titre local lisible"
        );
    }

    #[tokio::test]
    async fn key_setup_recovery_and_regenerate_flow() {
        let remote = MockRemote::new();
        assert_eq!(encryption_state_name(None, false), "not-configured");
        // Récupérer avant configuration : erreur explicite.
        let error = recover_with_phrase(&remote, "pas les bons mots")
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::SchemaInvalid);

        // Premier appareil : génération automatique, enregistrement v2 sans
        // enveloppe phrase de passe.
        let (key, phrase, record) = setup_encryption(&remote).await.unwrap();
        assert_eq!(phrase.split_whitespace().count(), 12);
        assert_eq!(record.version, 2);
        assert!(!has_legacy_envelope(&record));
        assert_eq!(
            encryption_state_name(Some(&record), false),
            "pairing-required"
        );
        assert_eq!(encryption_state_name(Some(&record), true), "ready");
        // Deuxième configuration refusée : ne jamais écraser les enveloppes.
        let error = setup_encryption(&remote).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);

        let stored = dayali_crypto::encrypt_text(&key, "Secret", aad::REMINDER_TITLE).unwrap();
        // Mauvaise phrase de secours : erreur explicite dédiée.
        let other = dayali_crypto::generate_recovery_phrase().unwrap();
        let error = recover_with_phrase(&remote, &other.phrase)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unauthorized);
        assert!(error.message.contains("incorrecte"));
        let (recovered, _) = recover_with_phrase(&remote, &phrase).await.unwrap();
        assert_eq!(
            dayali_crypto::decrypt_text(&recovered, &stored, aad::REMINDER_TITLE).unwrap(),
            "Secret"
        );

        // Régénération : nouvelle phrase, ancienne invalide, même clé.
        let (new_phrase, updated) = regenerate_recovery(&remote, &key).await.unwrap();
        assert_ne!(new_phrase, phrase);
        assert!(recover_with_phrase(&remote, &phrase).await.is_err());
        let (recovered, _) = recover_with_phrase(&remote, &new_phrase).await.unwrap();
        assert_eq!(
            dayali_crypto::decrypt_text(&recovered, &stored, aad::REMINDER_TITLE).unwrap(),
            "Secret"
        );
        assert_ne!(
            key_record_fingerprint(&record),
            key_record_fingerprint(&updated)
        );
    }

    /// Enregistrement legacy v1 construit comme l'ancien modèle.
    fn legacy_remote() -> (MockRemote, DataKey, String) {
        let remote = MockRemote::new();
        let key = test_key();
        let recovery = dayali_crypto::generate_recovery_phrase().unwrap();
        let record = dayali_crypto::create_key_record(
            &key,
            "phrase de passe éè",
            &recovery.entropy[..],
            &dayali_crypto::KdfParams {
                memory_kib: 8_192,
                iterations: 1,
                ..dayali_crypto::KdfParams::default()
            },
        )
        .unwrap();
        *remote.key_record.lock().unwrap() = Some(record);
        (remote, key, recovery.phrase)
    }

    #[tokio::test]
    async fn legacy_transition_clears_passphrase_envelope() {
        let (remote, key, _phrase) = legacy_remote();
        let record = remote.fetch_key_record().await.unwrap().unwrap();
        assert!(has_legacy_envelope(&record));
        assert_eq!(
            encryption_state_name(Some(&record), false),
            "legacy-transition"
        );

        let stored = dayali_crypto::encrypt_text(&key, "Secret", aad::REMINDER_TITLE).unwrap();
        let error = transition_legacy(&remote, "mauvaise phrase")
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unauthorized);
        assert!(error.message.contains("incorrecte"));

        let outcome = transition_legacy(&remote, "phrase de passe éè")
            .await
            .unwrap();
        assert!(outcome.warning.is_none());
        assert_eq!(outcome.record.version, 2);
        assert!(!has_legacy_envelope(&outcome.record));
        assert_eq!(
            dayali_crypto::decrypt_text(&outcome.key, &stored, aad::REMINDER_TITLE).unwrap(),
            "Secret"
        );
        // Le serveur ne porte plus l'enveloppe ; re-transition refusée.
        let server = remote.fetch_key_record().await.unwrap().unwrap();
        assert!(!has_legacy_envelope(&server));
        assert_eq!(
            transition_legacy(&remote, "phrase de passe éè")
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
    }

    #[tokio::test]
    async fn legacy_transition_clear_failure_stays_ready_with_warning() {
        let (remote, _key, _phrase) = legacy_remote();
        *remote.clear_passphrase_fails.lock().unwrap() = true;
        let outcome = transition_legacy(&remote, "phrase de passe éè")
            .await
            .unwrap();
        // Prêt localement, avertissement clair, enveloppe toujours là :
        // jamais d'enfermement, la transition pourra être réessayée.
        assert!(outcome.warning.is_some());
        assert!(has_legacy_envelope(&outcome.record));
        *remote.clear_passphrase_fails.lock().unwrap() = false;
        let retry = transition_legacy(&remote, "phrase de passe éè")
            .await
            .unwrap();
        assert!(retry.warning.is_none());
        assert!(!has_legacy_envelope(&retry.record));
    }

    #[tokio::test]
    async fn pairing_flow_code_qr_approve_poll_claim() {
        let remote = MockRemote::new();
        let (key, _phrase, _record) = setup_encryption(&remote).await.unwrap();
        let stored = dayali_crypto::encrypt_text(&key, "Secret", aad::REMINDER_TITLE).unwrap();

        // Nouvel appareil : session créée, en attente.
        let start = pairing_start(&remote, USER_ID, "Nouvel appareil", instant(T0))
            .await
            .unwrap();
        assert_eq!(start.code.len(), 9);
        assert!(start.qr_payload.starts_with("dayali-pair:v1:"));
        let poll = pairing_poll(
            &remote,
            &start.secret,
            &start.session_id,
            USER_ID,
            instant(T0),
        )
        .await
        .unwrap();
        assert_eq!(poll.state, "pending");

        // Approbateur : recherche par code saisi en minuscules avec tiret,
        // puis par chaîne QR collée — même session, même empreinte.
        let by_code = pairing_lookup(&remote, &start.code.to_lowercase(), instant(T0))
            .await
            .unwrap();
        assert_eq!(by_code.id, start.session_id);
        assert_eq!(by_code.device_label.as_deref(), Some("Nouvel appareil"));
        let by_qr = pairing_lookup(&remote, &start.qr_payload, instant(T0))
            .await
            .unwrap();
        assert_eq!(by_qr.id, start.session_id);
        assert_eq!(
            pairing_crypto::fingerprint(&by_qr.public_key).unwrap(),
            start.fingerprint
        );

        // Approbation, puis récupération par le nouvel appareil : même clé.
        pairing_approve(&remote, &key, &start.session_id, USER_ID, instant(T0))
            .await
            .unwrap();
        // Deuxième approbation refusée.
        assert_eq!(
            pairing_approve(&remote, &key, &start.session_id, USER_ID, instant(T0))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        let poll = pairing_poll(
            &remote,
            &start.secret,
            &start.session_id,
            USER_ID,
            instant(T0),
        )
        .await
        .unwrap();
        assert_eq!(poll.state, "approved");
        let received = poll.key.unwrap();
        assert_eq!(
            dayali_crypto::decrypt_text(&received, &stored, aad::REMINDER_TITLE).unwrap(),
            "Secret"
        );
        pairing_claim(&remote, &start.session_id).await.unwrap();
        let poll = pairing_poll(
            &remote,
            &start.secret,
            &start.session_id,
            USER_ID,
            instant(T0),
        )
        .await
        .unwrap();
        assert_eq!(poll.state, "claimed");
    }

    #[tokio::test]
    async fn pairing_expired_and_unknown_code_are_refused() {
        let remote = MockRemote::new();
        let (key, _phrase, _record) = setup_encryption(&remote).await.unwrap();
        let start = pairing_start(&remote, USER_ID, "Nouvel appareil", instant(T0))
            .await
            .unwrap();
        let later = instant(T0) + chrono::Duration::minutes(PAIRING_TTL_MINUTES + 1);
        let poll = pairing_poll(&remote, &start.secret, &start.session_id, USER_ID, later)
            .await
            .unwrap();
        assert_eq!(poll.state, "expired");
        assert!(pairing_lookup(&remote, &start.code, later).await.is_err());
        assert!(
            pairing_approve(&remote, &key, &start.session_id, USER_ID, later)
                .await
                .is_err()
        );
        // Code inconnu ou illisible : erreurs explicites distinctes.
        assert_eq!(
            pairing_lookup(&remote, "ZZZZ-ZZZZ", instant(T0))
                .await
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
        assert_eq!(
            pairing_lookup(&remote, "pas un code", instant(T0))
                .await
                .unwrap_err()
                .code,
            ErrorCode::SchemaInvalid
        );
    }

    // -- Clé sur l'appareil (trousseau) -------------------------------------

    fn test_record() -> KeyRecord {
        KeyRecord {
            version: 2,
            wrapped_key_passphrase: None,
            passphrase_salt: None,
            wrapped_key_recovery: "e1.enveloppe-secours".to_string(),
            recovery_salt: "sel-secours".to_string(),
            kdf_params: dayali_crypto::KdfParams::default(),
        }
    }

    #[test]
    fn device_key_store_round_trip_isolation_and_delete() {
        let store = InMemoryDeviceKeyStore::new();
        let key = test_key();
        let record = test_record();
        let stored = dayali_crypto::encrypt_text(&key, "Secret", aad::REMINDER_TITLE).unwrap();
        assert!(store.load(VAULT_ID, USER_ID).unwrap().is_none());

        // Stockage toujours (plus d'opt-in) : restauration de la même clé
        // + empreinte.
        store_device_key(&store, VAULT_ID, USER_ID, &key, &record).unwrap();
        let restored = store.load(VAULT_ID, USER_ID).unwrap().unwrap();
        assert_eq!(
            restored.key_record_fingerprint,
            key_record_fingerprint(&record)
        );
        assert_eq!(
            dayali_crypto::decrypt_text(&restored.key, &stored, aad::REMINDER_TITLE).unwrap(),
            "Secret"
        );

        // Isolation : autre compte ou autre vault = rien, entrée intacte.
        assert!(store.load(VAULT_ID, OTHER_ID).unwrap().is_none());
        assert!(store.load(OTHER_ID, USER_ID).unwrap().is_none());
        assert!(store.contains(VAULT_ID, USER_ID));

        // Suppression explicite idempotente (retrait/déliaison).
        store.delete(VAULT_ID, USER_ID).unwrap();
        store.delete(VAULT_ID, USER_ID).unwrap();
        assert!(store.load(VAULT_ID, USER_ID).unwrap().is_none());
    }

    #[test]
    fn device_key_store_rejects_corrupt_or_foreign_payload() {
        let store = InMemoryDeviceKeyStore::new();
        let key = test_key();
        let record = test_record();
        store_device_key(&store, VAULT_ID, USER_ID, &key, &record).unwrap();

        // Charge utile illisible : refusée et supprimée.
        store.insert_raw(VAULT_ID, USER_ID, "pas du json".to_string());
        assert!(store.load(VAULT_ID, USER_ID).unwrap().is_none());
        assert!(!store.contains(VAULT_ID, USER_ID));

        // Charge utile valide mais pour un autre couple : refusée.
        let foreign =
            encode_device_key(OTHER_ID, USER_ID, &key, &key_record_fingerprint(&record)).unwrap();
        store.insert_raw(VAULT_ID, USER_ID, foreign);
        assert!(store.load(VAULT_ID, USER_ID).unwrap().is_none());
        assert!(!store.contains(VAULT_ID, USER_ID));
    }

    #[test]
    fn key_record_fingerprint_changes_with_envelopes() {
        let record = test_record();
        let mut changed = record.clone();
        changed.wrapped_key_recovery = "e1.autre-enveloppe".to_string();
        changed.recovery_salt = "autre-sel".to_string();
        assert_ne!(
            key_record_fingerprint(&record),
            key_record_fingerprint(&changed)
        );
        // Le passage v1 -> v2 (transition) change aussi l'empreinte.
        let mut legacy = record.clone();
        legacy.version = 1;
        legacy.wrapped_key_passphrase = Some("e1.enveloppe-phrase".to_string());
        legacy.passphrase_salt = Some("sel-phrase".to_string());
        assert_ne!(
            key_record_fingerprint(&record),
            key_record_fingerprint(&legacy)
        );
        assert_eq!(
            key_record_fingerprint(&record),
            key_record_fingerprint(&record.clone())
        );
        assert_eq!(key_record_fingerprint(&record).len(), 64);
    }

    // -- Préférences synchronisées -----------------------------------------

    fn encrypted_preferences(plaintext: &str, key: &DataKey) -> String {
        dayali_crypto::encrypt_text(key, plaintext, aad::PREFERENCES).unwrap()
    }

    #[test]
    fn preferences_extraction_matches_the_frozen_vector_payload() {
        let mut config = Config {
            day_start_hour: 5,
            open_dashboard_on_launch: true,
            ..Config::default()
        };
        config.appearance.theme = Theme::Dark;
        config.appearance.accent_color = "#75bde8".to_string();
        config.appearance.home_image.mode = HomeImageMode::Bundled;
        config.notifications.due_reminders.enabled = true;
        config.notifications.events.enabled = true;
        config.end_of_day.propose_carry_over = false;
        assert_eq!(
            preferences_plaintext(&config).unwrap(),
            "{\"v\":1,\"dayStartHour\":5,\"openDashboardOnLaunch\":true,\"locale\":\"fr-FR\",\"weekStartsOn\":1,\"appearance\":{\"theme\":\"dark\",\"accentColor\":\"#75bde8\",\"homeImageMode\":\"bundled\",\"homeImageQuery\":null,\"homeImageDim\":0.35,\"greetingVariants\":true},\"notifications\":{\"lateNightEnabled\":true,\"lateNightAfterHour\":23,\"dueRemindersEnabled\":true,\"dayStartEnabled\":false,\"dayStartHour\":8,\"eventsEnabled\":true,\"eventsMinutesBefore\":10,\"remindersEnabled\":false,\"remindersDigestHour\":18},\"endOfDay\":{\"enabled\":true,\"proposeCarryOver\":false},\"quotes\":{\"mode\":\"bundled-only\",\"provider\":\"none\",\"refreshHour\":4,\"includeCustom\":true}}"
        );
    }

    #[tokio::test]
    async fn preferences_bootstrap_pushes_local_subset_encrypted() {
        let harness = Harness::new();
        let mut binding = harness.binding();
        let outcome = sync_preferences(
            &harness.root,
            &mut binding,
            &harness.remote,
            &test_key(),
            instant(T1),
        )
        .await
        .unwrap();
        assert!(outcome.pushed);
        assert!(!outcome.pulled);
        let row = harness.remote.get_preferences().unwrap();
        assert!(row.encrypted_payload.starts_with("e1."));
        assert!(!row.encrypted_payload.contains("dayStartHour"));
        let plaintext =
            dayali_crypto::decrypt_text(&test_key(), &row.encrypted_payload, aad::PREFERENCES)
                .unwrap();
        let config = svc_config::snapshot(&harness.root).unwrap().config;
        assert_eq!(plaintext, preferences_plaintext(&config).unwrap());
        // Curseur = updated_at serveur rendu par l'upsert, file soldée.
        assert_eq!(binding.preferences_synced_at.as_deref(), Some(T2));
        assert_eq!(binding.preferences_dirty_at, None);
    }

    #[tokio::test]
    async fn preferences_pull_applies_newer_remote_and_clears_dirty() {
        let harness = Harness::new();
        let payload = serde_json::json!({
            "v": 1,
            "dayStartHour": 6,
            "appearance": { "theme": "dark", "accentColor": "#75bde8" },
            "notifications": {
                "dayStartEnabled": true, "dayStartHour": 7,
                "eventsEnabled": true, "eventsMinutesBefore": 15,
                "remindersEnabled": true, "remindersDigestHour": 19
            },
            "endOfDay": { "enabled": false, "proposeCarryOver": true }
        })
        .to_string();
        harness.remote.put_preferences(RemotePreferencesRow {
            encrypted_payload: encrypted_preferences(&payload, &test_key()),
            updated_at: T2.to_string(),
        });
        let mut binding = harness.binding();
        binding.preferences_synced_at = Some(T0.to_string());
        binding.preferences_dirty_at = Some(T1.to_string());
        let outcome = sync_preferences(
            &harness.root,
            &mut binding,
            &harness.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert!(outcome.pulled);
        assert_eq!(outcome.warning, None);
        let config = svc_config::snapshot(&harness.root).unwrap().config;
        assert_eq!(config.day_start_hour, 6);
        assert_eq!(config.appearance.theme, Theme::Dark);
        assert_eq!(config.appearance.accent_color, "#75bde8");
        // Sections optionnelles créées par l'application.
        assert!(config.notifications.day_start.enabled);
        assert_eq!(config.notifications.day_start.hour, 7);
        assert!(config.notifications.events.enabled);
        assert_eq!(config.notifications.events.minutes_before, 15);
        assert!(config.notifications.reminders.enabled);
        assert_eq!(config.notifications.reminders.digest_hour, 19);
        assert!(!config.end_of_day.enabled);
        assert!(config.end_of_day.propose_carry_over);
        // Hors sous-ensemble : intact.
        assert_eq!(config.dashboard.columns, 12);
        assert_eq!(binding.preferences_synced_at.as_deref(), Some(T2));
        assert_eq!(binding.preferences_dirty_at, None);
    }

    #[tokio::test]
    async fn preferences_dirty_newer_than_server_pushes() {
        let harness = Harness::new();
        let snapshot = svc_config::snapshot(&harness.root).unwrap();
        svc_config::patch(
            &harness.root,
            &serde_json::json!({ "appearance": { "theme": "amoled" } }),
            &snapshot.revision,
        )
        .unwrap();
        harness.remote.put_preferences(RemotePreferencesRow {
            encrypted_payload: encrypted_preferences("{\"v\":1,\"dayStartHour\":3}", &test_key()),
            updated_at: T1.to_string(),
        });
        let mut binding = harness.binding();
        binding.preferences_synced_at = Some(T1.to_string());
        binding.preferences_dirty_at = Some(T2.to_string());
        let outcome = sync_preferences(
            &harness.root,
            &mut binding,
            &harness.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert!(outcome.pushed);
        let row = harness.remote.get_preferences().unwrap();
        let plaintext =
            dayali_crypto::decrypt_text(&test_key(), &row.encrypted_payload, aad::PREFERENCES)
                .unwrap();
        assert!(plaintext.contains("\"theme\":\"amoled\""));
        // Le pull n'a pas eu lieu : le réglage local n'est pas écrasé.
        let config = svc_config::snapshot(&harness.root).unwrap().config;
        assert_eq!(config.day_start_hour, 4);
        assert_eq!(binding.preferences_dirty_at, None);
    }

    #[tokio::test]
    async fn preferences_nothing_when_server_is_not_newer() {
        let harness = Harness::new();
        harness.remote.put_preferences(RemotePreferencesRow {
            encrypted_payload: encrypted_preferences("{\"v\":1,\"dayStartHour\":3}", &test_key()),
            updated_at: T1.to_string(),
        });
        let mut binding = harness.binding();
        binding.preferences_synced_at = Some(T1.to_string());
        let outcome = sync_preferences(
            &harness.root,
            &mut binding,
            &harness.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert_eq!(outcome, PreferencesOutcome::default());
        let config = svc_config::snapshot(&harness.root).unwrap().config;
        assert_eq!(config.day_start_hour, 4);
    }

    #[tokio::test]
    async fn preferences_invalid_fields_are_ignored_valid_ones_applied() {
        let harness = Harness::new();
        let payload = serde_json::json!({
            "v": 1,
            "dayStartHour": 99,
            "locale": "FR-fr",
            "weekStartsOn": 3,
            "champInconnu": true,
            "appearance": {
                "theme": "dark",
                "accentColor": "rouge",
                "homeImageDim": 2.0,
                "greetingVariants": false
            },
            "notifications": { "eventsMinutesBefore": 999, "remindersDigestHour": 20 },
            "quotes": { "mode": "bundled-only", "provider": "wikiquote", "refreshHour": 5 }
        })
        .to_string();
        harness.remote.put_preferences(RemotePreferencesRow {
            encrypted_payload: encrypted_preferences(&payload, &test_key()),
            updated_at: T2.to_string(),
        });
        let mut binding = harness.binding();
        let outcome = sync_preferences(
            &harness.root,
            &mut binding,
            &harness.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap();
        assert!(outcome.pulled);
        let before = Config::default();
        let config = svc_config::snapshot(&harness.root).unwrap().config;
        // Valides appliqués…
        assert_eq!(config.appearance.theme, Theme::Dark);
        assert!(!config.appearance.greeting.variants);
        assert_eq!(config.notifications.reminders.digest_hour, 20);
        assert_eq!(config.quotes.refresh_hour, 5);
        // …invalides ignorés, jamais d'écrasement.
        assert_eq!(config.day_start_hour, before.day_start_hour);
        assert_eq!(config.locale, before.locale);
        assert_eq!(config.week_starts_on, before.week_starts_on);
        assert_eq!(
            config.appearance.accent_color,
            before.appearance.accent_color
        );
        assert_eq!(
            config.appearance.home_image.dim,
            before.appearance.home_image.dim
        );
        assert_eq!(
            config.notifications.events.minutes_before,
            before.notifications.events.minutes_before
        );
        // Invariant croisé : bundled-only force provider none.
        assert_eq!(config.quotes.mode, QuotesMode::BundledOnly);
        assert_eq!(config.quotes.api.provider, QuotesProvider::None);
    }

    #[tokio::test]
    async fn preferences_future_version_and_unreadable_payload_are_ignored() {
        for encrypted in [
            encrypted_preferences("{\"v\":2,\"dayStartHour\":3}", &test_key()),
            encrypted_preferences("pas du json", &test_key()),
            encrypted_preferences(
                "{\"v\":1,\"dayStartHour\":3}",
                &DataKey::from_bytes([9u8; 32]),
            ),
        ] {
            let harness = Harness::new();
            harness.remote.put_preferences(RemotePreferencesRow {
                encrypted_payload: encrypted,
                updated_at: T2.to_string(),
            });
            let mut binding = harness.binding();
            binding.preferences_dirty_at = Some(T1.to_string());
            let outcome = sync_preferences(
                &harness.root,
                &mut binding,
                &harness.remote,
                &test_key(),
                instant(T2),
            )
            .await
            .unwrap();
            assert!(!outcome.pulled);
            assert!(outcome.warning.is_some());
            let config = svc_config::snapshot(&harness.root).unwrap().config;
            assert_eq!(config.day_start_hour, Config::default().day_start_hour);
            // Curseur avancé : pas de relecture en boucle, file soldée
            // (le serveur était plus récent).
            assert_eq!(binding.preferences_synced_at.as_deref(), Some(T2));
            assert_eq!(binding.preferences_dirty_at, None);
        }
    }

    #[tokio::test]
    async fn preferences_network_failure_keeps_the_dirty_queue() {
        let harness = Harness::new();
        *harness.remote.preferences_fails.lock().unwrap() = true;
        let mut binding = harness.binding();
        binding.preferences_synced_at = Some(T0.to_string());
        binding.preferences_dirty_at = Some(T1.to_string());
        let error = sync_preferences(
            &harness.root,
            &mut binding,
            &harness.remote,
            &test_key(),
            instant(T2),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert_eq!(binding.preferences_synced_at.as_deref(), Some(T0));
        assert_eq!(binding.preferences_dirty_at.as_deref(), Some(T1));
    }
}
