//! Commandes d'ouverture, de création et d'information du vault.

use std::path::Path;

use chrono::Utc;
use tauri::State;

use crate::app_state::AppState;
use crate::error::DayaliError;
use crate::models::common::VaultInfo;
use crate::services::sync::{self as svc_sync, DeviceKeyStore, KeyringDeviceKeyStore};
use crate::services::vault;

/// Changement ou fermeture explicite de vault : la clé d'appareil du
/// vault quitté est supprimée du trousseau, et la clé mémoire effacée
/// (règles §12.11 conservées dans le nouveau modèle de clés). Rouvrir le **même**
/// vault ne supprime rien : il faudra réappairer ou récupérer après un
/// vrai changement. Si la liaison du vault quitté est illisible, on
/// ne peut pas identifier le compte : la mémoire est effacée et le
/// changement/fermeture procède quand même (ne pas piéger l'utilisateur
/// dans un vault corrompu).
fn forget_current_vault_device_key(
    state: &AppState,
    except_root: Option<&Path>,
) -> Result<(), DayaliError> {
    let current_root = state.with_vault(|vault| Ok(vault.root.clone())).ok();
    if let (Some(current), Some(except)) = (&current_root, except_root) {
        if current == except {
            return Ok(());
        }
    }
    if let Some(root) = &current_root {
        if let Ok(Some(binding)) = svc_sync::read_binding(root) {
            if let Some(user_id) = &binding.user_id {
                KeyringDeviceKeyStore.delete(&binding.vault_id, user_id)?;
            }
        }
    }
    if let Some((vault_id, user_id)) = state.unlocked_encryption_pair()? {
        KeyringDeviceKeyStore.delete(&vault_id, &user_id)?;
    }
    state.clear_encryption_key()
}

/// Ouvre un vault existant. Le dossier choisi EST la racine du vault.
///
/// Idempotent : un vault déjà initialisé n'est jamais réécrit. Met à jour
/// `machine.json` hors vault avec le même `machineId`. Changer de vault
/// supprime la clé mémorisée opt-in du vault quitté.
#[tauri::command(async)]
pub fn vault_open(state: State<'_, AppState>, path: String) -> Result<VaultInfo, DayaliError> {
    let _guard = state.lock_writes()?;
    let (open, local) = vault::open(&state, &path, Utc::now())?;
    let info = open.info();
    forget_current_vault_device_key(&state, Some(&open.root))?;
    state.set_local(local)?;
    state.replace_vault(Some(open))?;
    Ok(info)
}

/// Crée `<parentPath>/<name>/` puis l'ouvre comme vault.
///
/// Même verrou et même mise à jour d'état que `vault_open`. Un dossier cible
/// non vide est refusé sans modification : c'est `vault_open` qui sert à ouvrir
/// un vault existant.
#[tauri::command(async)]
pub fn vault_create(
    state: State<'_, AppState>,
    parent_path: String,
    name: String,
) -> Result<VaultInfo, DayaliError> {
    let _guard = state.lock_writes()?;
    let (open, local) = vault::create(&state, &parent_path, &name, Utc::now())?;
    let info = open.info();
    forget_current_vault_device_key(&state, Some(&open.root))?;
    state.set_local(local)?;
    state.replace_vault(Some(open))?;
    Ok(info)
}

/// Ferme le vault actif. Supprime aussi la clé d'appareil de ce vault :
/// fermer explicitement, c'est retirer cet appareil pour ce vault
/// (quitter l'app sans fermer le vault conserve la clé pour le prochain
/// lancement).
#[tauri::command(async)]
pub fn vault_close(state: State<'_, AppState>) -> Result<(), DayaliError> {
    let _guard = state.lock_writes()?;
    forget_current_vault_device_key(&state, None)?;
    vault::close(&state)
}
