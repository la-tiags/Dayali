//! Notes personnelles attachées à une occurrence de calendrier externe.
//!
//! Les flux iCal sont en lecture seule : leur description vient du fournisseur.
//! Une note Dayali est donc conservée **dans le vault**, séparément de
//! l'occurrence, et suit la synchronisation entre machines comme le reste.

use serde::{Deserialize, Serialize};

pub const FEED_NOTE_SCHEMA_VERSION: u32 = 1;
pub const MAX_NOTE_KEY_CHARS: usize = 1024;
pub const MAX_NOTE_TEXT_CHARS: usize = 20_000;

/// Note persistée dans `calendar/feed-notes/<sha256(key)>.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeedNote {
    pub schema_version: u32,
    /// Clé stable de l'occurrence (`calendarId|seriesUid|début`), jamais un chemin.
    pub key: String,
    pub text: String,
    pub updated_at: String,
    pub machine_id: String,
    /// Hash du fichier, ajouté à la lecture et à l'écriture ; absent sur disque.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// Réponse de `calendar_feed_note_list` : notes lisibles et fichiers ignorés.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedNotesResult {
    pub items: Vec<FeedNote>,
    pub warnings: Vec<String>,
}
