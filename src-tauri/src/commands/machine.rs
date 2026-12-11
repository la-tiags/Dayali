//! Commandes d'identité et d'état local de la machine.

use tauri::State;

use crate::app_state::AppState;
use crate::error::DayaliError;
use crate::models::machine_local::MachineLocal;
use crate::services::machine;

/// Lit `machine.json` hors vault (identité + dernier vault). Ne modifie rien.
#[tauri::command(async)]
pub fn machine_local_get(state: State<'_, AppState>) -> Result<MachineLocal, DayaliError> {
    machine::read_local(state.local_path()).map(|(local, _)| local)
}
