//! Commandes de journée logique (PLAN §5.10).
//!
//! L'instant est toujours injecté (`{ at }`) : les tests et l'UI peuvent fixer
//! l'horloge sans changer l'algorithme. `dayStartHour` vient de `config.json`,
//! l'état de `machines/<id>.json`, jamais de la configuration.

use tauri::State;

use crate::app_state::AppState;
use crate::commands::{parse_at, vault_context};
use crate::error::DayaliError;
use crate::models::day::DayState;
use crate::services::machine;

/// État de la journée logique courante.
#[tauri::command(async)]
pub fn day_state_get(state: State<'_, AppState>) -> Result<DayState, DayaliError> {
    // Combine les rappels et le journal de la machine : on ne doit pas les lire entre les deux
    // écritures d'un report (`reminder_report`), d'où le même verrou que les écritures.
    let _guard = state.lock_writes()?;
    let (root, machine_id, day_start_hour, time_zone) = vault_context(&state)?;
    machine::day_state(
        &root,
        &machine_id,
        day_start_hour,
        time_zone,
        chrono::Utc::now(),
    )
}

/// Démarre la journée de `at` ; idempotent par journée logique et par machine.
#[tauri::command(async)]
pub fn day_start(state: State<'_, AppState>, at: String) -> Result<DayState, DayaliError> {
    let _guard = state.lock_writes()?;
    let at = parse_at(&at)?;
    let (root, machine_id, day_start_hour, time_zone) = vault_context(&state)?;
    machine::day_start(&root, &machine_id, day_start_hour, time_zone, at)
}

/// Marque le message « il est tard » comme affiché pour la journée de `at`.
#[tauri::command(async)]
pub fn day_mark_late_night_shown(
    state: State<'_, AppState>,
    at: String,
) -> Result<DayState, DayaliError> {
    let _guard = state.lock_writes()?;
    let at = parse_at(&at)?;
    let (root, machine_id, day_start_hour, time_zone) = vault_context(&state)?;
    machine::mark_late_night_shown(&root, &machine_id, day_start_hour, time_zone, at)
}

/// Marque la fin de journée (bilan du soir) de `logical_day` comme faite sur cette machine.
///
/// La journée est passée explicitement : un bilan terminé après `dayStartHour` concerne
/// encore la veille. Idempotent par journée logique et par machine.
#[tauri::command(async)]
pub fn day_end(
    state: State<'_, AppState>,
    logical_day: String,
    at: String,
) -> Result<DayState, DayaliError> {
    let _guard = state.lock_writes()?;
    let at = parse_at(&at)?;
    let (root, machine_id, day_start_hour, time_zone) = vault_context(&state)?;
    machine::day_end(
        &root,
        &machine_id,
        day_start_hour,
        time_zone,
        &logical_day,
        at,
    )
}

/// Rouvre la fin de journée de `logical_day` : efface son marqueur sur cette machine.
#[tauri::command(async)]
pub fn day_reopen(
    state: State<'_, AppState>,
    logical_day: String,
    at: String,
) -> Result<DayState, DayaliError> {
    let _guard = state.lock_writes()?;
    let at = parse_at(&at)?;
    let (root, machine_id, day_start_hour, time_zone) = vault_context(&state)?;
    machine::day_reopen(
        &root,
        &machine_id,
        day_start_hour,
        time_zone,
        &logical_day,
        at,
    )
}
