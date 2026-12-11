//! Commandes de synchronisation DayaliCompagnon (liaison liée au vault).
//!
//! - `sync_status` : état de la liaison (lié + session présente sur cette
//!   machine + clé en mémoire / sur l'appareil), sans jamais exposer un
//!   jeton. Restaure la clé de l'appareil si elle existe pour ce couple
//!   vault + compte et que la session de ce compte est présente.
//! - `sync_link` : valide l'URL et la clé, se connecte par password grant,
//!   enregistre la session dans le trousseau du système et écrit la liaison
//!   dans le vault. Reconnexion à un **autre** compte : la clé d'appareil
//!   de l'ancien compte est supprimée.
//! - `sync_unlink` : efface session **et clé d'appareil** du trousseau,
//!   efface la mémoire et délie le vault (curseurs et `vaultId` conservés).
//! - Cycle de vie de la clé E2E, nouveau modèle (2026-12-11) : plus de
//!   phrase de passe. `sync_setup_encryption` (premier appareil, génération
//!   automatique), `sync_pairing_start`/`sync_pairing_poll` (nouvel
//!   appareil), `sync_pairing_lookup`/`sync_pairing_approve` (appareil
//!   déverrouillé), `sync_recover_with_phrase` (filet 12 mots),
//!   `sync_regenerate_recovery`, `sync_transition_legacy` (ancienne phrase
//!   de passe, une dernière fois), `sync_remove_device` (supprime la clé de
//!   l'appareil), `sync_lock` (confidentialité : mémoire seule effacée,
//!   restauration automatique au prochain statut/synchronisation).
//!   La clé est toujours stockée dans le trousseau système, entrée séparée
//!   liée au couple vault + compte, jamais sur disque hors trousseau.
//! - `sync_preferences_sync` : échange des préférences synchronisées
//!   (§12.13, dernier écrivain gagne). Non lié ou clé absente : statut
//!   rendu sans réseau, file locale conservée. `sync_now` l'appelle aussi
//!   en best effort après l'échange des rappels.
//! - `sync_now` : échange complet (pull puis push, voir `services::sync`).
//!   **Refuse si la clé est absente de cet appareil**, avant tout appel
//!   réseau : aucun titre ne part en clair, jamais. Avant l'échange,
//!   l'empreinte des enveloppes courantes est comparée à celle connue :
//!   clés recréées ou secours régénéré ailleurs = clé d'appareil invalidée
//!   et refus explicite, jamais d'échange avec une clé périmée.
//!
//! Pas de verrou d'écriture `AppState` ici : un `MutexGuard` standard ne
//! peut pas traverser un `await` dans le futur `Send` qu'exige une commande
//! Tauri asynchrone (comme `calendar_feed_refresh`, ces commandes ne
//! prennent pas le verrou). La sérialisation est au niveau des fichiers :
//! chaque écriture porte une précondition par hash, un refus écrit une
//! copie `.conflict-*` au lieu d'écraser, et le recouvrement de curseur de
//! 5 minutes rattrape une modification locale tombée pendant l'échange.
//! La synchro est manuelle en tranche 1 et n'empêche jamais d'ouvrir le
//! vault : les erreurs réseau ou d'authentification sont rendues à l'UI,
//! pas masquées.

use chrono::Utc;
use tauri::State;
use uuid::Uuid;

use crate::app_state::{AppState, PendingPairing};
use crate::error::{DayaliError, ErrorCode};
use crate::models::sync::{
    SyncBinding, SyncEncryptionSetup, SyncEncryptionStatus, SyncPairingLookup, SyncPairingPoll,
    SyncPairingStart, SyncReport, SyncStatus,
};
use crate::services::sync::{
    self as svc_sync, DeviceKeyStore, KeyringDeviceKeyStore, KeyringSessionStore, RemoteStore,
    SessionStore, SessionTokens, SupabaseRemote,
};

/// Restaure la clé de l'appareil pour ce couple vault + compte, si la
/// session présente sur cette machine appartient bien à ce compte.
/// Rend `(en mémoire, sur l'appareil)`. Sans session du bon compte, la clé
/// seule ne déverrouille rien. L'empreinte des enveloppes est validée
/// avant tout échange (`sync_encryption_status`, `sync_now`) : ici, au
/// statut, on restaure localement sans réseau — c'est aussi ce qui rend
/// le verrouillage de confidentialité temporaire par conception.
fn restore_device_key(
    state: &AppState,
    binding: &SyncBinding,
    session: Option<&SessionTokens>,
) -> Result<(bool, bool), DayaliError> {
    let Some(user_id) = binding.user_id.as_deref() else {
        return Ok((false, false));
    };
    let on_device = KeyringDeviceKeyStore.load(&binding.vault_id, user_id)?;
    if state.encryption_key(&binding.vault_id, user_id)?.is_some() {
        return Ok((true, on_device.is_some()));
    }
    let Some(session) = session else {
        return Ok((false, on_device.is_some()));
    };
    if session.user_id != user_id {
        // Session d'un autre compte que la liaison : jamais de
        // déverrouillage croisé.
        return Ok((false, on_device.is_some()));
    }
    match on_device {
        Some(device) => {
            state.set_encryption_key(
                binding.vault_id.clone(),
                user_id.to_string(),
                device.key,
                Some(device.key_record_fingerprint),
            )?;
            Ok((true, true))
        }
        None => Ok((false, false)),
    }
}

/// Supprime la clé d'appareil des couples connus : liaison courante et/ou
/// clé en mémoire. Efface aussi la mémoire et l'appairage en attente.
/// Idempotent.
fn forget_device_keys(state: &AppState, binding: Option<&SyncBinding>) -> Result<(), DayaliError> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    if let Some(binding) = binding {
        if let Some(user_id) = &binding.user_id {
            pairs.push((binding.vault_id.clone(), user_id.clone()));
        }
    }
    if let Some(pair) = state.unlocked_encryption_pair()? {
        if !pairs.contains(&pair) {
            pairs.push(pair);
        }
    }
    for (vault_id, user_id) in pairs {
        KeyringDeviceKeyStore.delete(&vault_id, &user_id)?;
    }
    state.clear_encryption_key()?;
    state.clear_pending_pairing()
}

/// Statut courant de la liaison, clé de l'appareil restaurée au passage
/// (redéverrouillage automatique après un verrouillage de confidentialité).
fn current_status(
    state: &AppState,
    binding: Option<&SyncBinding>,
) -> Result<SyncStatus, DayaliError> {
    let session = match binding {
        Some(binding) if binding.linked => KeyringSessionStore.load(&binding.vault_id)?,
        _ => None,
    };
    let (encryption_unlocked, encryption_on_device) = match binding {
        Some(binding) if binding.linked => restore_device_key(state, binding, session.as_ref())?,
        _ => (false, false),
    };
    Ok(svc_sync::status_of(
        binding,
        session.is_some(),
        encryption_unlocked,
        encryption_on_device,
    ))
}

/// État de la liaison pour l'UI. Restaure la clé de l'appareil au passage
/// (redéverrouillage automatique après un verrouillage de confidentialité).
#[tauri::command(async)]
pub fn sync_status(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let binding = svc_sync::read_binding(&root)?;
    current_status(&state, binding.as_ref())
}

/// Liaison active du vault ouvert, ou erreur explicite.
fn active_binding(state: &AppState) -> Result<(std::path::PathBuf, SyncBinding), DayaliError> {
    let (root, _) = super::vault_ids(state)?;
    let binding = svc_sync::read_binding(&root)?.filter(|binding| binding.is_active());
    match binding {
        Some(binding) => Ok((root, binding)),
        None => Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "vault non lié : liez-le dans Réglages → Synchronisation avant de synchroniser",
        )),
    }
}

/// Client distant authentifié : session du trousseau, renouvelée si elle
/// expire. Erreur explicite si aucune session sur cette machine.
async fn authenticated_remote(binding: &SyncBinding) -> Result<SupabaseRemote, DayaliError> {
    let Some(mut tokens) = KeyringSessionStore.load(&binding.vault_id)? else {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "session absente sur cette machine : reconnectez-vous dans Réglages → Synchronisation",
        ));
    };
    let base_url = binding.supabase_url.clone().unwrap_or_default();
    let anon_key = binding.anon_key.clone().unwrap_or_default();
    if svc_sync::jwt_expires_at(&tokens.access_token)
        .is_none_or(|exp| exp <= Utc::now().timestamp() + 60)
    {
        tokens = svc_sync::refresh_session(&base_url, &anon_key, &tokens.refresh_token)
            .await
            .map_err(|_| {
                DayaliError::new(
                    ErrorCode::Unauthorized,
                    "session expirée ou révoquée : reconnectez-vous dans Réglages → Synchronisation",
                )
            })?;
        KeyringSessionStore.save(&binding.vault_id, &tokens)?;
    }
    SupabaseRemote::from_binding(binding, tokens.access_token.clone())
}

/// État du chiffrement validé contre le serveur, plus l'enregistrement
/// courant. Une clé d'appareil ou en mémoire dont l'empreinte ne
/// correspond plus aux enveloppes (clés recréées, secours régénéré
/// ailleurs, enregistrement disparu) est invalidée explicitement : état
/// `pairing-required` / `legacy-transition` / `not-configured`, jamais
/// « prêt » en silence. Sinon, la clé de l'appareil est restaurée en
/// mémoire.
async fn validated_encryption_state(
    state: &AppState,
    binding: &SyncBinding,
    remote: &SupabaseRemote,
) -> Result<(SyncEncryptionStatus, Option<dayali_crypto::KeyRecord>), DayaliError> {
    let user_id = binding.user_id.clone().unwrap_or_default();
    let record = remote.fetch_key_record().await?;
    let Some(record) = record else {
        forget_device_keys(state, Some(binding))?;
        return Ok((SyncEncryptionStatus::new("not-configured", false), None));
    };
    let legacy = svc_sync::has_legacy_envelope(&record);
    let fingerprint = svc_sync::key_record_fingerprint(&record);
    // Clé déjà en mémoire : elle ne vaut que si son empreinte correspond.
    if let Some(known) = state.encryption_fingerprint(&binding.vault_id, &user_id)? {
        if known.as_deref() == Some(fingerprint.as_str()) {
            return Ok((SyncEncryptionStatus::new("ready", legacy), Some(record)));
        }
        forget_device_keys(state, Some(binding))?;
        return Ok((
            SyncEncryptionStatus::new(
                svc_sync::encryption_state_name(Some(&record), false),
                legacy,
            ),
            Some(record),
        ));
    }
    // Sinon, restauration depuis l'appareil si l'empreinte correspond et
    // que la session de ce compte est présente.
    let session = KeyringSessionStore.load(&binding.vault_id)?;
    if session
        .as_ref()
        .is_some_and(|tokens| tokens.user_id == user_id)
    {
        if let Some(device) = KeyringDeviceKeyStore.load(&binding.vault_id, &user_id)? {
            if device.key_record_fingerprint == fingerprint {
                state.set_encryption_key(
                    binding.vault_id.clone(),
                    user_id,
                    device.key,
                    Some(fingerprint),
                )?;
                return Ok((SyncEncryptionStatus::new("ready", legacy), Some(record)));
            }
            // Empreinte périmée : invalider plutôt que restaurer.
            KeyringDeviceKeyStore.delete(&binding.vault_id, &user_id)?;
        }
    }
    Ok((
        SyncEncryptionStatus::new(
            svc_sync::encryption_state_name(Some(&record), false),
            legacy,
        ),
        Some(record),
    ))
}

/// Enregistre une clé obtenue (création, appairage, récupération,
/// transition) : mémoire d'abord, puis trousseau de l'appareil — toujours,
/// sans opt-in. Si le trousseau échoue, l'erreur est explicite et la clé
/// reste en mémoire pour la session (régénérer le secours / réappairer
/// restera possible, jamais d'enfermement silencieux).
fn finish_with_key(
    state: &AppState,
    binding: &SyncBinding,
    key: dayali_crypto::DataKey,
    record: &dayali_crypto::KeyRecord,
) -> Result<(), DayaliError> {
    let user_id = binding.user_id.clone().unwrap_or_default();
    state.set_encryption_key(
        binding.vault_id.clone(),
        user_id.clone(),
        key.clone(),
        Some(svc_sync::key_record_fingerprint(record)),
    )?;
    svc_sync::store_device_key(
        &KeyringDeviceKeyStore,
        &binding.vault_id,
        &user_id,
        &key,
        record,
    )
}

/// État du chiffrement E2E sur cet appareil : `not-configured`,
/// `pairing-required`, `legacy-transition` ou `ready`.
#[tauri::command(async)]
pub async fn sync_encryption_status(
    state: State<'_, AppState>,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (status, _) = validated_encryption_state(&state, &binding, &remote).await?;
    Ok(status)
}

/// Configuration initiale (premier appareil) : génération automatique de
/// la clé, enregistrement serveur v2 (seul filet : la phrase de secours,
/// rendue une seule fois), clé stockée sur cet appareil. Refus si un
/// enregistrement existe déjà.
#[tauri::command(async)]
pub async fn sync_setup_encryption(
    state: State<'_, AppState>,
) -> Result<SyncEncryptionSetup, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (key, recovery_phrase, record) = svc_sync::setup_encryption(&remote).await?;
    finish_with_key(&state, &binding, key, &record).map_err(|error| {
        DayaliError::new(
            error.code,
            format!(
                "clés créées, mais stockage sur cet appareil impossible ({}) : la clé reste en mémoire pour cette session, régénérez la phrase de secours dans Réglages → Synchronisation",
                error.message
            ),
        )
    })?;
    Ok(SyncEncryptionSetup { recovery_phrase })
}

/// Nouvel appareil : crée une session d'appairage (code court, chaîne QR,
/// empreinte, 5 minutes). Le secret éphémère reste en mémoire.
#[tauri::command(async)]
pub async fn sync_pairing_start(
    state: State<'_, AppState>,
) -> Result<SyncPairingStart, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let user_id = binding.user_id.clone().unwrap_or_default();
    let remote = authenticated_remote(&binding).await?;
    let (status, _) = validated_encryption_state(&state, &binding, &remote).await?;
    match status.state.as_str() {
        "ready" => {
            return Err(DayaliError::new(
                ErrorCode::Conflict,
                "cet appareil possède déjà la clé de chiffrement : l'appairage sert à ajouter un autre appareil",
            ));
        }
        "not-configured" => {
            return Err(DayaliError::new(
                ErrorCode::Unauthorized,
                "aucun enregistrement de clés pour ce compte : activez le chiffrement sur ce premier appareil",
            ));
        }
        _ => {}
    }
    let outcome =
        svc_sync::pairing_start(&remote, &user_id, &state.profile.name, Utc::now()).await?;
    let start = SyncPairingStart {
        session_id: outcome.session_id.clone(),
        code: outcome.code,
        qr_payload: outcome.qr_payload,
        fingerprint: outcome.fingerprint,
        expires_at: outcome.expires_at.clone(),
    };
    state.set_pending_pairing(PendingPairing {
        vault_id: binding.vault_id.clone(),
        user_id,
        session_id: outcome.session_id,
        public_key: outcome.public_key,
        secret: outcome.secret,
        expires_at: outcome.expires_at,
    })?;
    Ok(start)
}

/// Nouvel appareil : interroge la session d'appairage. Approuvée = clé
/// déchiffrée, stockée sur cet appareil, session marquée récupérée.
#[tauri::command(async)]
pub async fn sync_pairing_poll(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SyncPairingPoll, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let user_id = binding.user_id.clone().unwrap_or_default();
    let pending = state.take_pending_pairing(&session_id)?.ok_or_else(|| {
        DayaliError::new(
            ErrorCode::NotFound,
            "session d'appairage inconnue sur cet appareil : générez un nouveau code",
        )
    })?;
    if pending.vault_id != binding.vault_id || pending.user_id != user_id {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "session d'appairage d'un autre vault ou compte : générez un nouveau code",
        ));
    }
    let remote = authenticated_remote(&binding).await?;
    let outcome =
        svc_sync::pairing_poll(&remote, &pending.secret, &session_id, &user_id, Utc::now()).await;
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) => {
            // Erreur transitoire possible : garder le secret pour réessayer.
            state.set_pending_pairing(pending)?;
            return Err(error);
        }
    };
    match outcome.state {
        "pending" => {
            state.set_pending_pairing(pending)?;
            Ok(SyncPairingPoll {
                state: "pending".to_string(),
            })
        }
        "approved" => {
            let (Some(key), Some(record)) = (outcome.key, outcome.record) else {
                state.set_pending_pairing(pending)?;
                return Err(DayaliError::internal(
                    "appairage approuvé sans clé déchiffrée",
                ));
            };
            // Stocker d'abord : si le trousseau échoue, la charge scellée
            // reste dans le relais et un nouvel interrogatoire réessaiera.
            if let Err(error) = finish_with_key(&state, &binding, key, &record) {
                state.set_pending_pairing(pending)?;
                return Err(error);
            }
            // Marquer récupérée et effacer la charge. Un échec ici n'invalide
            // pas la clé stockée : la charge expire d'elle-même (5 minutes)
            // et un nouvel interrogatoire réécrirait la même clé.
            let _ = svc_sync::pairing_claim(&remote, &session_id).await;
            Ok(SyncPairingPoll {
                state: "approved".to_string(),
            })
        }
        other => Ok(SyncPairingPoll {
            state: other.to_string(),
        }),
    }
}

/// Exige une clé prête sur cet appareil (appareil approbateur) et la rend.
async fn require_ready_key(
    state: &AppState,
    binding: &SyncBinding,
    remote: &SupabaseRemote,
) -> Result<dayali_crypto::DataKey, DayaliError> {
    let (status, _) = validated_encryption_state(state, binding, remote).await?;
    let user_id = binding.user_id.clone().unwrap_or_default();
    if status.state != "ready" {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "cet appareil ne possède pas la clé : seul un appareil déverrouillé peut approuver un appairage",
        ));
    }
    state
        .encryption_key(&binding.vault_id, &user_id)?
        .ok_or_else(|| DayaliError::internal("clé prête introuvable en mémoire"))
}

/// Appareil déverrouillé : retrouve une session d'appairage par code court
/// saisi ou chaîne QR collée, pour confirmation avant approbation.
#[tauri::command(async)]
pub async fn sync_pairing_lookup(
    state: State<'_, AppState>,
    code_or_qr: String,
) -> Result<SyncPairingLookup, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    require_ready_key(&state, &binding, &remote).await?;
    let row = svc_sync::pairing_lookup(&remote, &code_or_qr, Utc::now()).await?;
    Ok(SyncPairingLookup {
        fingerprint: svc_sync::pairing_crypto::fingerprint(&row.public_key)
            .map_err(svc_sync::crypto_error)?,
        session_id: row.id,
        device_label: row
            .device_label
            .unwrap_or_else(|| "Appareil inconnu".to_string()),
        expires_at: row.expires_at,
    })
}

/// Appareil déverrouillé : approuve la session (clé scellée déposée dans
/// le relais). Refuse expirée ou déjà approuvée.
#[tauri::command(async)]
pub async fn sync_pairing_approve(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let user_id = binding.user_id.clone().unwrap_or_default();
    let remote = authenticated_remote(&binding).await?;
    let key = require_ready_key(&state, &binding, &remote).await?;
    svc_sync::pairing_approve(&remote, &key, &session_id, &user_id, Utc::now()).await?;
    let (status, _) = validated_encryption_state(&state, &binding, &remote).await?;
    Ok(status)
}

/// Récupération par la phrase de secours (12 mots) : clé stockée sur cet
/// appareil. Erreur explicite si la phrase est mauvaise.
#[tauri::command(async)]
pub async fn sync_recover_with_phrase(
    state: State<'_, AppState>,
    phrase: String,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (key, record) = svc_sync::recover_with_phrase(&remote, &phrase).await?;
    finish_with_key(&state, &binding, key, &record)?;
    Ok(SyncEncryptionStatus::new(
        "ready",
        svc_sync::has_legacy_envelope(&record),
    ))
}

/// Régénère la phrase de secours (nouvelle enveloppe serveur), rendue une
/// seule fois. L'empreinte de la clé d'appareil est réécrite ; les autres
/// appareils devront être réappairés ou récupérés avec la nouvelle phrase.
#[tauri::command(async)]
pub async fn sync_regenerate_recovery(
    state: State<'_, AppState>,
) -> Result<SyncEncryptionSetup, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let key = require_ready_key(&state, &binding, &remote).await?;
    let (recovery_phrase, record) = svc_sync::regenerate_recovery(&remote, &key).await?;
    finish_with_key(&state, &binding, key, &record)?;
    Ok(SyncEncryptionSetup { recovery_phrase })
}

/// Transition legacy : ancienne phrase de passe une dernière fois, clé
/// stockée sur cet appareil, enveloppe serveur supprimée (v2). Échec de
/// suppression = état prêt + avertissement, jamais d'enfermement.
#[tauri::command(async)]
pub async fn sync_transition_legacy(
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let outcome = svc_sync::transition_legacy(&remote, &passphrase).await?;
    let legacy = svc_sync::has_legacy_envelope(&outcome.record);
    finish_with_key(&state, &binding, outcome.key, &outcome.record)?;
    let mut status = SyncEncryptionStatus::new("ready", legacy);
    status.warning = outcome.warning;
    Ok(status)
}

/// Retire cet appareil : clé supprimée du trousseau et de la mémoire,
/// appairage en attente effacé. Session et liaison inchangées ; il faudra
/// réappairer ou récupérer pour resynchroniser.
#[tauri::command(async)]
pub fn sync_remove_device(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let binding = svc_sync::read_binding(&root)?;
    forget_device_keys(&state, binding.as_ref())?;
    let session_present = match &binding {
        Some(binding) if binding.linked => KeyringSessionStore.load(&binding.vault_id)?.is_some(),
        _ => false,
    };
    Ok(svc_sync::status_of(
        binding.as_ref(),
        session_present,
        false,
        false,
    ))
}

/// Verrouillage de confidentialité : clé effacée de la mémoire, conservée
/// sur l'appareil. Le statut rendu ne la restaure pas ; le prochain statut
/// ou la prochaine synchronisation la restaurera sans secret.
#[tauri::command(async)]
pub fn sync_lock(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let binding = svc_sync::read_binding(&root)?;
    state.clear_encryption_key()?;
    let (session_present, on_device) = match &binding {
        Some(binding) if binding.linked => {
            let session_present = KeyringSessionStore.load(&binding.vault_id)?.is_some();
            let on_device = match binding.user_id.as_deref() {
                Some(user_id) => KeyringDeviceKeyStore
                    .load(&binding.vault_id, user_id)?
                    .is_some(),
                None => false,
            };
            (session_present, on_device)
        }
        _ => (false, false),
    };
    Ok(svc_sync::status_of(
        binding.as_ref(),
        session_present,
        false,
        on_device,
    ))
}

/// Lie le vault à un projet Supabase et à un compte utilisateur.
///
/// La session retournée par GoTrue est enregistrée dans le trousseau du
/// système de **cette** machine ; le vault ne stocke que l'identifiant
/// utilisateur (voir `docs/DAYALI-COMPAGNON.md` §3.3). Reconnexion au même
/// compte : la clé d'appareil survit et redéverrouille. Reconnexion à un
/// autre compte : la clé d'appareil de l'ancien compte est supprimée.
#[tauri::command(async)]
pub async fn sync_link(
    state: State<'_, AppState>,
    supabase_url: String,
    anon_key: String,
    email: String,
    password: String,
) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let existing = svc_sync::read_binding(&root)?;
    // Refusé seulement si une session existe déjà pour ce vault sur cette
    // machine : un vault lié mais sans session locale (ouvert sur une autre
    // machine) accepte une reconnexion — mêmes URL/clé ou nouvelles, les
    // curseurs et le `vaultId` sont conservés.
    if let Some(binding) = &existing {
        if binding.linked && KeyringSessionStore.load(&binding.vault_id)?.is_some() {
            return Err(DayaliError::new(
                ErrorCode::Conflict,
                "vault déjà lié sur cette machine : déliez-le d'abord avant de lier un autre compte",
            ));
        }
    }
    let base_url = svc_sync::validate_supabase_url(&supabase_url)?;
    if svc_sync::is_service_role_key(&anon_key) {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "clé service_role refusée : utilisez la clé anon (publishable) du projet",
        ));
    }
    if email.trim().is_empty() || password.is_empty() {
        return Err(DayaliError::schema_invalid(
            "/email",
            "email et mot de passe requis pour lier le vault",
        ));
    }
    let tokens = svc_sync::sign_in(&base_url, &anon_key, &email, &password).await?;
    let vault_id = existing
        .as_ref()
        .map(|binding| binding.vault_id.clone())
        .unwrap_or_else(|| Uuid::now_v7().to_string());
    // Autre compte que la liaison précédente : supprimer sa clé d'appareil
    // avant d'écraser la liaison. Même compte : la clé survit.
    if let Some(previous) = &existing {
        if let Some(previous_user_id) = &previous.user_id {
            if previous_user_id != &tokens.user_id {
                KeyringDeviceKeyStore.delete(&previous.vault_id, previous_user_id)?;
                state.clear_pending_pairing()?;
            }
        }
    }
    if let Some((memory_vault_id, memory_user_id)) = state.unlocked_encryption_pair()? {
        if memory_user_id != tokens.user_id {
            KeyringDeviceKeyStore.delete(&memory_vault_id, &memory_user_id)?;
            state.clear_pending_pairing()?;
        }
    }
    let binding = SyncBinding {
        schema_version: crate::models::sync::SYNC_SCHEMA_VERSION,
        linked: true,
        supabase_url: Some(base_url),
        anon_key: Some(anon_key),
        user_id: Some(tokens.user_id.clone()),
        vault_id: vault_id.clone(),
        last_push_at: existing.as_ref().and_then(|b| b.last_push_at.clone()),
        last_pull_at: existing.as_ref().and_then(|b| b.last_pull_at.clone()),
        known_remote_ids: existing
            .as_ref()
            .map(|b| b.known_remote_ids.clone())
            .unwrap_or_default(),
        // Curseurs des préférences : conservés seulement pour le même
        // compte — ils décrivent la ligne `user_preferences` de ce compte,
        // les réutiliser pour un autre arbitrerait contre la mauvaise ligne.
        preferences_synced_at: existing
            .as_ref()
            .filter(|b| b.user_id.as_deref() == Some(tokens.user_id.as_str()))
            .and_then(|b| b.preferences_synced_at.clone()),
        preferences_dirty_at: existing
            .as_ref()
            .filter(|b| b.user_id.as_deref() == Some(tokens.user_id.as_str()))
            .and_then(|b| b.preferences_dirty_at.clone()),
        updated_at: String::new(),
    };
    // La session est écrite au trousseau avant la liaison : si l'écriture
    // de la liaison échoue ensuite, le trousseau contient une session
    // orpheline, effacée à la prochaine déliaison — l'inverse (liaison sans
    // session) laisserait un vault lié inutilisable sans message clair.
    KeyringSessionStore.save(&vault_id, &tokens)?;
    let expected = svc_sync::binding_hash(&root)?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    // Nouvelle liaison (ou reconnexion) : la clé mémoire repart de zéro,
    // puis la clé d'appareil du même compte redéverrouille immédiatement.
    state.clear_encryption_key()?;
    let (unlocked, on_device) = restore_device_key(&state, &binding, Some(&tokens))?;
    Ok(svc_sync::status_of(
        Some(&binding),
        true,
        unlocked,
        on_device,
    ))
}

/// Délie le vault : session et clé d'appareil du trousseau effacées,
/// liaison marquée déliée (curseurs et `vaultId` conservés pour une
/// re-liaison).
///
/// Ne révoque **pas** la session côté serveur : pour révoquer, changer le mot
/// de passe ou déconnecter les sessions depuis le tableau de bord Supabase.
#[tauri::command(async)]
pub fn sync_unlink(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let _guard = state.lock_writes()?;
    let (root, _) = super::vault_ids(&state)?;
    let Some(mut binding) = svc_sync::read_binding(&root)? else {
        forget_device_keys(&state, None)?;
        return Ok(svc_sync::status_of(None, false, false, false));
    };
    if !binding.linked {
        forget_device_keys(&state, Some(&binding))?;
        return Ok(svc_sync::status_of(Some(&binding), false, false, false));
    }
    forget_device_keys(&state, Some(&binding))?;
    KeyringSessionStore.delete(&binding.vault_id)?;
    binding.linked = false;
    binding.supabase_url = None;
    binding.anon_key = None;
    binding.user_id = None;
    let expected = svc_sync::binding_hash(&root)?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    Ok(svc_sync::status_of(Some(&binding), false, false, false))
}

/// Échange complet : pull puis push des rappels (voir `services::sync`).
///
/// Exige une liaison active, une session sur cette machine **et** la clé
/// sur cet appareil (restaurée automatiquement si besoin). Le refus « clé
/// absente » tombe avant tout échange de contenu : aucun titre ne part en
/// clair, jamais. Si le jeton d'accès est expiré, il est renouvelé
/// (refresh) et la nouvelle session est enregistrée au trousseau avant
/// l'échange. L'empreinte des enveloppes est revérifiée avant l'échange.
#[tauri::command(async)]
pub async fn sync_now(state: State<'_, AppState>) -> Result<SyncReport, DayaliError> {
    let (root, machine_id, _, time_zone) = super::vault_context(&state)?;
    let Some(mut binding) = svc_sync::read_binding(&root)? else {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "vault non lié : liez-le dans Réglages → Synchronisation avant de synchroniser",
        ));
    };
    if !binding.is_active() {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "vault non lié : liez-le dans Réglages → Synchronisation avant de synchroniser",
        ));
    }
    let user_id = binding.user_id.clone().unwrap_or_default();
    // Restauration automatique locale ; sans clé sur cet appareil, refus
    // avant tout appel réseau : aucun titre ne part en clair, jamais.
    let session = KeyringSessionStore.load(&binding.vault_id)?;
    restore_device_key(&state, &binding, session.as_ref())?;
    if state.encryption_key(&binding.vault_id, &user_id)?.is_none() {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "clé de chiffrement absente de cet appareil : appairez-le depuis un appareil déverrouillé, utilisez votre phrase de secours ou faites la transition dans Réglages → Synchronisation avant de synchroniser (aucun envoi en clair)",
        ));
    }
    let remote = authenticated_remote(&binding).await?;
    // Validation d'empreinte avant tout échange de contenu : enveloppes
    // modifiées depuis l'obtention de la clé = invalidation explicite.
    let (status, _) = validated_encryption_state(&state, &binding, &remote).await?;
    let Some(key) = state.encryption_key(&binding.vault_id, &user_id)? else {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            format!(
                "clés de chiffrement modifiées sur un autre appareil (état : {}) : réappairez cet appareil ou récupérez la clé avec la phrase de secours dans Réglages → Synchronisation",
                status.state
            ),
        ));
    };
    let expected = svc_sync::binding_hash(&root)?;
    let mut report = svc_sync::sync_once(
        &root,
        &machine_id,
        time_zone,
        &mut binding,
        &remote,
        &key,
        Utc::now(),
    )
    .await?;
    // Préférences synchronisées en best effort : un échec (réseau, ligne
    // illisible…) ne fait pas échouer l'échange des rappels déjà réussi,
    // il est signalé en avertissement et la file dirty est conservée pour
    // le prochain échange.
    match svc_sync::sync_preferences(&root, &mut binding, &remote, &key, Utc::now()).await {
        Ok(outcome) => {
            if let Some(warning) = outcome.warning {
                report.warnings.push(warning);
            }
        }
        Err(error) => {
            report.warnings.push(format!(
                "Préférences non synchronisées (elles partiront au prochain échange) : {}",
                error.message
            ));
        }
    }
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    Ok(report)
}

/// Échange des préférences synchronisées (§12.13), seul : dernier
/// écrivain gagne entre le sous-ensemble local de `config.json` et la
/// ligne chiffrée `user_preferences` du compte.
///
/// Non lié, session absente ou clé absente de cet appareil : le statut est
/// rendu **sans aucun appel réseau** et la file locale
/// (`preferencesDirtyAt`) est conservée telle quelle — les préférences
/// partiront au prochain déverrouillage/connexion, jamais en clair. Une
/// erreur réseau pendant l'échange est rendue proprement, file conservée
/// (la liaison n'est réécrite qu'après un échange réussi, avec sa
/// précondition par hash).
#[tauri::command(async)]
pub async fn sync_preferences_sync(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let Some(mut binding) = svc_sync::read_binding(&root)? else {
        return current_status(&state, None);
    };
    if !binding.is_active() {
        return current_status(&state, Some(&binding));
    }
    let user_id = binding.user_id.clone().unwrap_or_default();
    // Restauration automatique locale ; sans session du bon compte ou sans
    // clé sur cet appareil, statut rendu sans réseau.
    let session = KeyringSessionStore.load(&binding.vault_id)?;
    if session
        .as_ref()
        .is_none_or(|tokens| tokens.user_id != user_id)
    {
        return current_status(&state, Some(&binding));
    }
    restore_device_key(&state, &binding, session.as_ref())?;
    if state.encryption_key(&binding.vault_id, &user_id)?.is_none() {
        return current_status(&state, Some(&binding));
    }
    let remote = authenticated_remote(&binding).await?;
    // Empreinte des enveloppes revérifiée avant tout échange de contenu,
    // comme `sync_now` : clé périmée = invalidation explicite, pas
    // d'échange avec une mauvaise clé.
    let (_status, _) = validated_encryption_state(&state, &binding, &remote).await?;
    let Some(key) = state.encryption_key(&binding.vault_id, &user_id)? else {
        return current_status(&state, Some(&binding));
    };
    let expected = svc_sync::binding_hash(&root)?;
    svc_sync::sync_preferences(&root, &mut binding, &remote, &key, Utc::now()).await?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    current_status(&state, Some(&binding))
}
