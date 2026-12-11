//! Commandes d'information sur l'application (lecture seule).

use crate::error::DayaliError;

/// Couleur d'accent choisie dans le système, ou `null` si la plateforme ne
/// l'expose pas (l'UI masque alors l'option « suivre la couleur du système »).
#[tauri::command]
pub fn system_accent_color() -> Result<Option<String>, DayaliError> {
    Ok(crate::services::system_accent::read_accent_color())
}
