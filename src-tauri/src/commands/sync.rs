//! Commandes de synchronisation DayaliCompagnon (liaison liée au vault).
//!
//! - `sync_status` : état de la liaison (lié + session présente sur cette
//!   machine), sans jamais exposer un jeton.
//! - `sync_link` : valide l'URL et la clé, se connecte par password grant,
//!   enregistre la session dans le trousseau du système et écrit la liaison
//!   dans le vault.
//! - `sync_unlink` : efface la session du trousseau et délie le vault
//!   (curseurs et `vaultId` conservés).
//! - `sync_now` : échange complet (pull puis push, voir `services::sync`).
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
use crate::models::sync::{SyncBinding, SyncReport, SyncStatus};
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
    Ok(svc_sync::status_of(binding.as_ref(), session_present))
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
    Ok(svc_sync::status_of(Some(&binding), true))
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
        return Ok(svc_sync::status_of(None, false));
    };
    if !binding.linked {
        return Ok(svc_sync::status_of(Some(&binding), false));
    }
    KeyringSessionStore.delete(&binding.vault_id)?;
    binding.linked = false;
    binding.supabase_url = None;
    binding.anon_key = None;
    binding.user_id = None;
    let expected = svc_sync::binding_hash(&root)?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    Ok(svc_sync::status_of(Some(&binding), false))
}

/// Échange complet : pull puis push des rappels (voir `services::sync`).
///
/// Exige une liaison active **et** une session sur cette machine. Si le
/// jeton d'accès est expiré, il est renouvelé (refresh) et la nouvelle
/// session est enregistrée au trousseau avant l'échange.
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
    let remote = SupabaseRemote::from_binding(&binding, tokens.access_token.clone())?;
    let expected = svc_sync::binding_hash(&root)?;
    let report = svc_sync::sync_once(
        &root,
        &machine_id,
        time_zone,
        &mut binding,
        &remote,
        Utc::now(),
    )
    .await?;
    svc_sync::write_binding(&root, &binding, expected.as_deref(), Utc::now())?;
    Ok(report)
}
