//! Commandes de synchronisation DayaliCompagnon (liaison liée au vault).
//!
//! - `sync_status` : état de la liaison (lié + session présente sur cette
//!   machine + chiffrement déverrouillé/mémorisé), sans jamais exposer un
//!   jeton. Restaure la clé mémorisée opt-in si elle existe pour ce couple
//!   vault + compte et que la session de ce compte est présente.
//! - `sync_link` : valide l'URL et la clé, se connecte par password grant,
//!   enregistre la session dans le trousseau du système et écrit la liaison
//!   dans le vault. Reconnexion à un **autre** compte : la clé mémorisée de
//!   l'ancien compte est supprimée.
//! - `sync_unlink` : efface session **et clé mémorisée** du trousseau,
//!   verrouille le chiffrement et délie le vault (curseurs et `vaultId`
//!   conservés).
//! - `sync_encryption_status` / `sync_setup_encryption` / `sync_unlock` /
//!   `sync_unlock_recovery` / `sync_lock` : cycle de vie de la clé E2E.
//!   Par défaut la clé déverrouillée vit en mémoire seule (`AppState`) ;
//!   l'opt-in « Rester déverrouillé sur cet appareil » (décoché par défaut)
//!   la copie dans le trousseau système, entrée séparée liée au couple
//!   vault + compte, jamais sur disque hors trousseau
//!   (voir `docs/DAYALI-COMPAGNON.md` §12.11). Verrouiller supprime
//!   l'entrée trousseau.
//! - `sync_now` : échange complet (pull puis push, voir `services::sync`).
//!   **Refuse si le chiffrement est verrouillé**, avant tout appel réseau :
//!   aucun titre ne part en clair, jamais. Avant l'échange, l'empreinte des
//!   enveloppes courantes est comparée à celle du déverrouillage : phrase
//!   changée ailleurs ou clés recréées = clé mémorisée invalidée et refus
//!   explicite, jamais d'échange avec une clé périmée.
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

use crate::app_state::AppState;
use crate::error::{DayaliError, ErrorCode};
use crate::models::sync::{
    SyncBinding, SyncEncryptionSetup, SyncEncryptionStatus, SyncReport, SyncStatus,
};
use crate::services::sync::{
    self as svc_sync, DeviceKeyStore, KeyringDeviceKeyStore, KeyringSessionStore, SessionStore,
    SessionTokens, SupabaseRemote,
};

/// Restaure la clé mémorisée opt-in pour ce couple vault + compte, si la
/// session présente sur cette machine appartient bien à ce compte.
/// Rend `(déverrouillé, mémorisé)`. Sans session du bon compte, la clé
/// seule ne déverrouille rien. L'empreinte des enveloppes est validée
/// avant tout échange (`sync_encryption_status`, `sync_now`) : ici, au
/// statut, on déverrouille localement sans réseau.
fn restore_remembered_key(
    state: &AppState,
    binding: &SyncBinding,
    session: Option<&SessionTokens>,
) -> Result<(bool, bool), DayaliError> {
    let Some(user_id) = binding.user_id.as_deref() else {
        return Ok((false, false));
    };
    if let Some((_, remembered)) = state.encryption_remembered_state(&binding.vault_id, user_id)? {
        return Ok((true, remembered));
    }
    let Some(session) = session else {
        return Ok((false, false));
    };
    if session.user_id != user_id {
        // Session d'un autre compte que la liaison : jamais de
        // déverrouillage croisé.
        return Ok((false, false));
    }
    match KeyringDeviceKeyStore.load(&binding.vault_id, user_id)? {
        Some(remembered) => {
            state.set_encryption_key(
                binding.vault_id.clone(),
                user_id.to_string(),
                remembered.key,
                Some(remembered.key_record_fingerprint),
                true,
            )?;
            Ok((true, true))
        }
        None => Ok((false, false)),
    }
}

/// Supprime la clé mémorisée des couples connus : liaison courante et/ou
/// clé en mémoire. Idempotent.
fn forget_remembered_keys(
    state: &AppState,
    binding: Option<&SyncBinding>,
) -> Result<(), DayaliError> {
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
    Ok(())
}

/// État de la liaison pour l'UI.
#[tauri::command(async)]
pub fn sync_status(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let binding = svc_sync::read_binding(&root)?;
    let session = match &binding {
        Some(binding) if binding.linked => KeyringSessionStore.load(&binding.vault_id)?,
        _ => None,
    };
    let (encryption_unlocked, encryption_remembered) = match &binding {
        Some(binding) if binding.linked => {
            restore_remembered_key(&state, binding, session.as_ref())?
        }
        _ => (false, false),
    };
    Ok(svc_sync::status_of(
        binding.as_ref(),
        session.is_some(),
        encryption_unlocked,
        encryption_remembered,
    ))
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

/// Longueur minimale de la phrase de passe, comme la PWA.
const MIN_PASSPHRASE_LENGTH: usize = 10;

fn check_passphrase_length(passphrase: &str) -> Result<(), DayaliError> {
    if passphrase.chars().count() < MIN_PASSPHRASE_LENGTH {
        return Err(DayaliError::schema_invalid(
            "/passphrase",
            format!("phrase de passe trop courte : {MIN_PASSPHRASE_LENGTH} caractères minimum"),
        ));
    }
    Ok(())
}

/// État du chiffrement E2E : `not-configured` (premier appareil), `locked`
/// ou `unlocked`. Valide l'empreinte des enveloppes courantes : une clé
/// mémorisée périmée (phrase changée sur un autre appareil, clés recréées,
/// enregistrement disparu) est supprimée et l'état redevient verrouillé /
/// non configuré, jamais « déverrouillé » en silence.
#[tauri::command(async)]
pub async fn sync_encryption_status(
    state: State<'_, AppState>,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let user_id = binding.user_id.clone().unwrap_or_default();
    let remote = authenticated_remote(&binding).await?;
    let current_fingerprint = svc_sync::current_key_record_fingerprint(&remote).await?;
    let Some(current_fingerprint) = current_fingerprint else {
        // Plus d'enregistrement de clés côté serveur : toute clé
        // mémorisée ou en mémoire pour ce couple est périmée.
        forget_remembered_keys(&state, Some(&binding))?;
        state.clear_encryption_key()?;
        return Ok(SyncEncryptionStatus {
            state: "not-configured".to_string(),
        });
    };
    if let Some((fingerprint, _)) =
        state.encryption_remembered_state(&binding.vault_id, &user_id)?
    {
        if fingerprint.as_deref() == Some(current_fingerprint.as_str()) {
            return Ok(SyncEncryptionStatus {
                state: "unlocked".to_string(),
            });
        }
        // Enveloppes modifiées depuis le déverrouillage : invalider.
        forget_remembered_keys(&state, Some(&binding))?;
        state.clear_encryption_key()?;
        return Ok(SyncEncryptionStatus {
            state: "locked".to_string(),
        });
    }
    // Pas encore déverrouillé en mémoire : tenter la restauration opt-in,
    // seulement si l'empreinte mémorisée correspond aux enveloppes.
    let session = KeyringSessionStore.load(&binding.vault_id)?;
    let (unlocked, _) = restore_remembered_key(&state, &binding, session.as_ref())?;
    if unlocked {
        let (fingerprint, _) = state
            .encryption_remembered_state(&binding.vault_id, &user_id)?
            .unwrap_or((None, false));
        if fingerprint.as_deref() == Some(current_fingerprint.as_str()) {
            return Ok(SyncEncryptionStatus {
                state: "unlocked".to_string(),
            });
        }
        forget_remembered_keys(&state, Some(&binding))?;
        state.clear_encryption_key()?;
    }
    Ok(SyncEncryptionStatus {
        state: "locked".to_string(),
    })
}

/// Applique le choix opt-in après un déverrouillage manuel réussi, puis
/// enregistre la clé en mémoire. Un échec trousseau lève avant tout
/// déverrouillage affiché : l'utilisateur peut décocher et réessayer.
fn finish_unlock(
    state: &AppState,
    binding: &SyncBinding,
    key: dayali_crypto::DataKey,
    record: &dayali_crypto::KeyRecord,
    remember_on_device: bool,
) -> Result<(), DayaliError> {
    let user_id = binding.user_id.clone().unwrap_or_default();
    svc_sync::remember_or_forget(
        &KeyringDeviceKeyStore,
        &binding.vault_id,
        &user_id,
        &key,
        record,
        remember_on_device,
    )?;
    state.set_encryption_key(
        binding.vault_id.clone(),
        user_id,
        key,
        Some(svc_sync::key_record_fingerprint(record)),
        remember_on_device,
    )
}

/// Configuration initiale du chiffrement (premier appareil = bureau) :
/// génère clé + phrase de secours, crée l'enregistrement `user_keys`,
/// déverrouille. La phrase de secours n'est rendue qu'ici, une seule fois.
/// `remember_on_device` : opt-in « Rester déverrouillé sur cet appareil ».
#[tauri::command(async)]
pub async fn sync_setup_encryption(
    state: State<'_, AppState>,
    passphrase: String,
    remember_on_device: bool,
) -> Result<SyncEncryptionSetup, DayaliError> {
    check_passphrase_length(&passphrase)?;
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (key, recovery_phrase, record) = svc_sync::setup_encryption(&remote, &passphrase).await?;
    finish_unlock(&state, &binding, key, &record, remember_on_device)?;
    Ok(SyncEncryptionSetup { recovery_phrase })
}

/// Déverrouille le chiffrement avec la phrase de passe.
/// `remember_on_device` : opt-in « Rester déverrouillé sur cet appareil ».
#[tauri::command(async)]
pub async fn sync_unlock(
    state: State<'_, AppState>,
    passphrase: String,
    remember_on_device: bool,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (key, record) = svc_sync::unlock_with_passphrase(&remote, &passphrase).await?;
    finish_unlock(&state, &binding, key, &record, remember_on_device)?;
    Ok(SyncEncryptionStatus {
        state: "unlocked".to_string(),
    })
}

/// Déverrouille avec la phrase de secours (12 mots), avec nouvelle phrase
/// de passe optionnelle (ré-enveloppement de l'enveloppe phrase de passe).
/// La clé mémorisée éventuelle est réécrite avec l'empreinte des
/// enveloppes après ré-enveloppement, ou supprimée si l'opt-in est décoché.
#[tauri::command(async)]
pub async fn sync_unlock_recovery(
    state: State<'_, AppState>,
    phrase: String,
    new_passphrase: Option<String>,
    remember_on_device: bool,
) -> Result<SyncEncryptionStatus, DayaliError> {
    if let Some(new_passphrase) = &new_passphrase {
        check_passphrase_length(new_passphrase)?;
    }
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (key, record) =
        svc_sync::unlock_with_recovery(&remote, &phrase, new_passphrase.as_deref()).await?;
    finish_unlock(&state, &binding, key, &record, remember_on_device)?;
    Ok(SyncEncryptionStatus {
        state: "unlocked".to_string(),
    })
}

/// Verrouille le chiffrement : clé effacée de la mémoire **et** entrée
/// trousseau de l'opt-in supprimée. La session et la liaison ne bougent
/// pas. Si la suppression trousseau échoue, la mémoire est quand même
/// effacée et l'erreur est rendue explicitement.
#[tauri::command(async)]
pub fn sync_lock(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let binding = super::vault_ids(&state)
        .ok()
        .and_then(|(root, _)| svc_sync::read_binding(&root).ok().flatten());
    let forget_result = forget_remembered_keys(&state, binding.as_ref());
    state.clear_encryption_key()?;
    forget_result?;
    sync_status(state)
}

/// Lie le vault à un projet Supabase et à un compte utilisateur.
///
/// La session retournée par GoTrue est enregistrée dans le trousseau du
/// système de **cette** machine ; le vault ne stocke que l'identifiant
/// utilisateur (voir `docs/DAYALI-COMPAGNON.md` §3.3). Reconnexion au même
/// compte : l'opt-in appareil survit et redéverrouille. Reconnexion à un
/// autre compte : la clé mémorisée de l'ancien compte est supprimée.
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
    // Autre compte que la liaison précédente : supprimer sa clé mémorisée
    // avant d'écraser la liaison. Même compte : l'opt-in survit.
    if let Some(previous) = &existing {
        if let Some(previous_user_id) = &previous.user_id {
            if previous_user_id != &tokens.user_id {
                KeyringDeviceKeyStore.delete(&previous.vault_id, previous_user_id)?;
            }
        }
    }
    if let Some((memory_vault_id, memory_user_id)) = state.unlocked_encryption_pair()? {
        if memory_user_id != tokens.user_id {
            KeyringDeviceKeyStore.delete(&memory_vault_id, &memory_user_id)?;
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
    // puis l'opt-in du même compte redéverrouille immédiatement s'il existe.
    state.clear_encryption_key()?;
    let (unlocked, remembered) = restore_remembered_key(&state, &binding, Some(&tokens))?;
    Ok(svc_sync::status_of(
        Some(&binding),
        true,
        unlocked,
        remembered,
    ))
}

/// Délie le vault : session et clé mémorisée du trousseau effacées,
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
        forget_remembered_keys(&state, None)?;
        state.clear_encryption_key()?;
        return Ok(svc_sync::status_of(None, false, false, false));
    };
    if !binding.linked {
        forget_remembered_keys(&state, Some(&binding))?;
        state.clear_encryption_key()?;
        return Ok(svc_sync::status_of(Some(&binding), false, false, false));
    }
    forget_remembered_keys(&state, Some(&binding))?;
    state.clear_encryption_key()?;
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
/// Exige une liaison active, une session sur cette machine **et** le
/// chiffrement déverrouillé (mémoire, ou opt-in appareil restauré). Le
/// refus « verrouillé » tombe avant tout appel réseau : aucun titre ne
/// part en clair, jamais. Si le jeton d'accès est expiré, il est renouvelé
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
    if state.encryption_key(&binding.vault_id, &user_id)?.is_none() {
        let session = KeyringSessionStore.load(&binding.vault_id)?;
        restore_remembered_key(&state, &binding, session.as_ref())?;
    }
    let Some(key) = state.encryption_key(&binding.vault_id, &user_id)? else {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "chiffrement verrouillé : déverrouillez avec votre phrase de passe dans Réglages → Synchronisation avant de synchroniser (aucun envoi en clair)",
        ));
    };
    let remote = authenticated_remote(&binding).await?;
    // Enveloppes modifiées depuis le déverrouillage (phrase changée sur un
    // autre appareil, clés recréées) : invalider plutôt qu'échanger avec
    // une clé périmée.
    if let Some((fingerprint, _)) =
        state.encryption_remembered_state(&binding.vault_id, &user_id)?
    {
        let current = svc_sync::current_key_record_fingerprint(&remote).await?;
        if current.as_deref() != fingerprint.as_deref() {
            forget_remembered_keys(&state, Some(&binding))?;
            state.clear_encryption_key()?;
            return Err(DayaliError::new(
                ErrorCode::Unauthorized,
                "clés de chiffrement modifiées sur un autre appareil : déverrouillez de nouveau avec votre phrase de passe dans Réglages → Synchronisation",
            ));
        }
    }
    let expected = svc_sync::binding_hash(&root)?;
    let report = svc_sync::sync_once(
        &root,
        &machine_id,
        time_zone,
        &mut binding,
        &remote,
        &key,
        Utc::now(),
    )
    .await?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    Ok(report)
}
