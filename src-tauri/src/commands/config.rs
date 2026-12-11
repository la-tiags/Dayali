//! Commandes de configuration du vault (`config.json`).

use chrono::Utc;
use serde_json::Value;
use tauri::State;

use crate::app_state::AppState;
use crate::commands::vault_ids;
use crate::error::DayaliError;
use crate::models::common::to_iso;
use crate::models::config::ConfigSnapshot;
use crate::services::{config, sync as svc_sync};

/// Lit `config.json` et sa révision (aucune création implicite).
#[tauri::command(async)]
pub fn config_get(state: State<'_, AppState>) -> Result<ConfigSnapshot, DayaliError> {
    // La première lecture d'une config ancienne la migre (et la réécrit) : même verrou que
    // les écritures, sinon deux lectures simultanées se disputeraient cette migration.
    let _guard = state.lock_writes()?;
    let (root, _) = vault_ids(&state)?;
    config::snapshot(&root)
}

/// Applique un patch après vérification stricte de `expectedRevision`.
///
/// Préférences synchronisées (§12.13) : si le vault est lié et que le
/// sous-ensemble synchronisable a changé (extraction avant/après), la
/// liaison est marquée `preferencesDirtyAt = maintenant` — la file locale
/// qui partira au prochain échange, même hors ligne ou verrouillé. Vault
/// seul ou non lié : comportement strictement inchangé, aucun fichier de
/// liaison n'est créé ni touché. Le marquage est au mieux (best effort) :
/// la configuration est déjà écrite quand il a lieu, un échec de marquage
/// ne doit pas faire croire à l'UI que le patch a échoué.
#[tauri::command(async)]
pub fn config_patch(
    state: State<'_, AppState>,
    patch: Value,
    expected_revision: String,
) -> Result<ConfigSnapshot, DayaliError> {
    let _guard = state.lock_writes()?;
    let (root, _) = vault_ids(&state)?;
    // État avant, seulement si une liaison active peut recevoir la file :
    // sans liaison (ou liaison illisible, déjà signalée ailleurs), le patch
    // suit exactement le chemin historique.
    let linked = svc_sync::read_binding(&root)
        .ok()
        .flatten()
        .is_some_and(|binding| binding.is_active());
    let before = if linked {
        config::snapshot(&root).ok()
    } else {
        None
    };
    let snapshot = config::patch(&root, &patch, &expected_revision)?;
    if let Some(before) = before {
        if svc_sync::extract_preferences(&before.config)
            != svc_sync::extract_preferences(&snapshot.config)
        {
            mark_preferences_dirty(&root);
        }
    }
    Ok(snapshot)
}

/// Pose `preferencesDirtyAt = maintenant` dans la liaison, avec
/// précondition par hash. Un refus de précondition (liaison réécrite par
/// un échange concurrent, qui ne prend pas le verrou d'écriture) est
/// réessayé une fois sur la liaison relue ; au-delà, on abandonne en
/// silence : le prochain changement re-posera la file et l'extraction
/// poussera alors tout le sous-ensemble, celui-ci compris.
fn mark_preferences_dirty(root: &std::path::Path) {
    for _ in 0..2 {
        let Ok(Some(mut binding)) = svc_sync::read_binding(root) else {
            return;
        };
        if !binding.is_active() {
            return;
        }
        let Ok(expected) = svc_sync::binding_hash(root) else {
            return;
        };
        let now = Utc::now();
        binding.preferences_dirty_at = Some(to_iso(now));
        if svc_sync::write_binding(root, &binding, expected.as_deref(), now).is_ok() {
            return;
        }
    }
}
