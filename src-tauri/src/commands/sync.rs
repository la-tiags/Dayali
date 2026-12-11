//! Commandes de synchronisation DayaliCompagnon (liaison liée au vault).
//!
//! - `sync_status` : état de la liaison (lié + session présente sur cette
//!   machine + chiffrement déverrouillé), sans jamais exposer un jeton.
//! - `sync_link` : valide l'URL et la clé, se connecte par password grant,
//!   enregistre la session dans le trousseau du système et écrit la liaison
//!   dans le vault.
//! - `sync_unlink` : efface la session du trousseau, verrouille le
//!   chiffrement et délie le vault (curseurs et `vaultId` conservés).
//! - `sync_encryption_status` / `sync_setup_encryption` / `sync_unlock` /
//!   `sync_unlock_recovery` / `sync_lock` : cycle de vie de la clé E2E.
//!   La clé déverrouillée vit en mémoire seule (`AppState`), jamais sur
//!   disque ni dans le trousseau (voir `docs/DAYALI-COMPAGNON.md` §12.5).
//! - `sync_now` : échange complet (pull puis push, voir `services::sync`).
//!   **Refuse si le chiffrement est verrouillé**, avant tout appel réseau :
//!   aucun titre ne part en clair, jamais.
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
use crate::services::sync::{self as svc_sync, KeyringSessionStore, SessionStore, SupabaseRemote};

/// État de la liaison pour l'UI.
#[tauri::command(async)]
pub fn sync_status(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let (root, _) = super::vault_ids(&state)?;
    let binding = svc_sync::read_binding(&root)?;
    let session_present = match &binding {
        Some(binding) if binding.linked => KeyringSessionStore.load(&binding.vault_id)?.is_some(),
        _ => false,
    };
    let encryption_unlocked = match &binding {
        Some(binding) if binding.linked => match &binding.user_id {
            Some(user_id) => state.encryption_key(&binding.vault_id, user_id)?.is_some(),
            None => false,
        },
        _ => false,
    };
    Ok(svc_sync::status_of(
        binding.as_ref(),
        session_present,
        encryption_unlocked,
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
/// ou `unlocked`. Lit `user_keys` si la clé n'est pas déjà en mémoire.
#[tauri::command(async)]
pub async fn sync_encryption_status(
    state: State<'_, AppState>,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let user_id = binding.user_id.clone().unwrap_or_default();
    let unlocked = state.encryption_key(&binding.vault_id, &user_id)?.is_some();
    if unlocked {
        return Ok(SyncEncryptionStatus {
            state: "unlocked".to_string(),
        });
    }
    let remote = authenticated_remote(&binding).await?;
    let state_name = svc_sync::encryption_state(&remote, false).await?;
    Ok(SyncEncryptionStatus {
        state: state_name.to_string(),
    })
}

/// Configuration initiale du chiffrement (premier appareil = bureau) :
/// génère clé + phrase de secours, crée l'enregistrement `user_keys`,
/// déverrouille en mémoire. La phrase de secours n'est rendue qu'ici,
/// une seule fois.
#[tauri::command(async)]
pub async fn sync_setup_encryption(
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<SyncEncryptionSetup, DayaliError> {
    check_passphrase_length(&passphrase)?;
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let (key, recovery_phrase) = svc_sync::setup_encryption(&remote, &passphrase).await?;
    state.set_encryption_key(
        binding.vault_id.clone(),
        binding.user_id.clone().unwrap_or_default(),
        key,
    )?;
    Ok(SyncEncryptionSetup { recovery_phrase })
}

/// Déverrouille le chiffrement avec la phrase de passe.
#[tauri::command(async)]
pub async fn sync_unlock(
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<SyncEncryptionStatus, DayaliError> {
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let key = svc_sync::unlock_with_passphrase(&remote, &passphrase).await?;
    state.set_encryption_key(
        binding.vault_id.clone(),
        binding.user_id.clone().unwrap_or_default(),
        key,
    )?;
    Ok(SyncEncryptionStatus {
        state: "unlocked".to_string(),
    })
}

/// Déverrouille avec la phrase de secours (12 mots), avec nouvelle phrase
/// de passe optionnelle (ré-enveloppement de l'enveloppe phrase de passe).
#[tauri::command(async)]
pub async fn sync_unlock_recovery(
    state: State<'_, AppState>,
    phrase: String,
    new_passphrase: Option<String>,
) -> Result<SyncEncryptionStatus, DayaliError> {
    if let Some(new_passphrase) = &new_passphrase {
        check_passphrase_length(new_passphrase)?;
    }
    let (_, binding) = active_binding(&state)?;
    let remote = authenticated_remote(&binding).await?;
    let key = svc_sync::unlock_with_recovery(&remote, &phrase, new_passphrase.as_deref()).await?;
    state.set_encryption_key(
        binding.vault_id.clone(),
        binding.user_id.clone().unwrap_or_default(),
        key,
    )?;
    Ok(SyncEncryptionStatus {
        state: "unlocked".to_string(),
    })
}

/// Verrouille le chiffrement : la clé est effacée de la mémoire. La session
/// et la liaison ne bougent pas.
#[tauri::command(async)]
pub fn sync_lock(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    state.clear_encryption_key()?;
    sync_status(state)
}

/// Lie le vault à un projet Supabase et à un compte utilisateur.
///
/// La session retournée par GoTrue est enregistrée dans le trousseau du
/// système de **cette** machine ; le vault ne stocke que l'identifiant
/// utilisateur (voir `docs/DAYALI-COMPAGNON.md` §3.3).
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
    // Nouvelle liaison (ou reconnexion) : le chiffrement repart verrouillé,
    // l'UI enchaîne sur le déverrouillage ou la configuration.
    state.clear_encryption_key()?;
    Ok(svc_sync::status_of(Some(&binding), true, false))
}

/// Délie le vault : session du trousseau effacée, liaison marquée déliée
/// (curseurs et `vaultId` conservés pour une re-liaison).
///
/// Ne révoque **pas** la session côté serveur : pour révoquer, changer le mot
/// de passe ou déconnecter les sessions depuis le tableau de bord Supabase.
#[tauri::command(async)]
pub fn sync_unlink(state: State<'_, AppState>) -> Result<SyncStatus, DayaliError> {
    let _guard = state.lock_writes()?;
    let (root, _) = super::vault_ids(&state)?;
    let Some(mut binding) = svc_sync::read_binding(&root)? else {
        state.clear_encryption_key()?;
        return Ok(svc_sync::status_of(None, false, false));
    };
    if !binding.linked {
        state.clear_encryption_key()?;
        return Ok(svc_sync::status_of(Some(&binding), false, false));
    }
    state.clear_encryption_key()?;
    KeyringSessionStore.delete(&binding.vault_id)?;
    binding.linked = false;
    binding.supabase_url = None;
    binding.anon_key = None;
    binding.user_id = None;
    let expected = svc_sync::binding_hash(&root)?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    Ok(svc_sync::status_of(Some(&binding), false, false))
}

/// Échange complet : pull puis push des rappels (voir `services::sync`).
///
/// Exige une liaison active, une session sur cette machine **et** le
/// chiffrement déverrouillé. Le refus « verrouillé » tombe avant tout appel
/// réseau : aucun titre ne part en clair, jamais. Si le jeton d'accès est
/// expiré, il est renouvelé (refresh) et la nouvelle session est
/// enregistrée au trousseau avant l'échange.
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
    let Some(key) = state.encryption_key(&binding.vault_id, &user_id)? else {
        return Err(DayaliError::new(
            ErrorCode::Unauthorized,
            "chiffrement verrouillé : déverrouillez avec votre phrase de passe dans Réglages → Synchronisation avant de synchroniser (aucun envoi en clair)",
        ));
    };
    let remote = authenticated_remote(&binding).await?;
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
