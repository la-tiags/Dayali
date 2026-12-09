//! Notes personnelles des occurrences de calendriers externes.
//!
//! Un fichier JSON par clé d'occurrence, dans `calendar/feed-notes/`. Le nom du
//! fichier est le SHA-256 de la clé : aucune clé fournie par l'UI ne devient un
//! chemin. Les écritures passent par la même précondition de hash que les
//! rappels et les événements locaux, et une suppression va dans la corbeille.

use std::path::Path;

use chrono::{DateTime, Utc};

use crate::error::{DayaliError, ErrorCode};
use crate::models::common::{is_sha256_hex, is_uuid, nfc, parse_iso, to_iso, Precondition};
use crate::models::feed_notes::{
    FeedNote, FeedNotesResult, FEED_NOTE_SCHEMA_VERSION, MAX_NOTE_KEY_CHARS, MAX_NOTE_TEXT_CHARS,
};
use crate::services;
use crate::vault::{atomic, fs as vault_fs, hash, paths as vault_paths};

pub const NOTES_DIR: &str = "calendar/feed-notes";
const TRASH_NOTES_DIR: &str = ".dayali/trash/calendar/feed-notes";
const MAX_NOTE_BYTES: usize = 64 * 1024;
const MAX_TRASH_ATTEMPTS: usize = 100;

fn validate_key(key: &str) -> Result<String, DayaliError> {
    let key = nfc(key.trim());
    if key.is_empty() {
        return Err(DayaliError::schema_invalid("/key", "clé de note requise"));
    }
    if key.chars().count() > MAX_NOTE_KEY_CHARS {
        return Err(DayaliError::schema_invalid(
            "/key",
            format!("clé de note limitée à {MAX_NOTE_KEY_CHARS} caractères"),
        ));
    }
    if key.chars().any(char::is_control) {
        return Err(DayaliError::schema_invalid(
            "/key",
            "caractère de contrôle interdit dans la clé",
        ));
    }
    Ok(key)
}

fn validate_expected(expected: Option<&str>) -> Result<(), DayaliError> {
    if let Some(expected) = expected {
        if !is_sha256_hex(expected) {
            return Err(DayaliError::schema_invalid(
                "/expected",
                "hash attendu : SHA-256 hexadécimal minuscule de 64 caractères",
            ));
        }
    }
    Ok(())
}

fn note_rel_path(key: &str) -> String {
    format!("{NOTES_DIR}/{}.json", hash::sha256_bytes(key.as_bytes()))
}

fn validate_note(note: &FeedNote) -> Result<(), DayaliError> {
    if note.schema_version != FEED_NOTE_SCHEMA_VERSION {
        return Err(DayaliError::schema_invalid(
            "/schemaVersion",
            "version de note inconnue",
        ));
    }
    validate_key(&note.key)?;
    if note.text.chars().count() > MAX_NOTE_TEXT_CHARS {
        return Err(DayaliError::schema_invalid(
            "/text",
            format!("note limitée à {MAX_NOTE_TEXT_CHARS} caractères"),
        ));
    }
    parse_iso(&note.updated_at)?;
    if !is_uuid(&note.machine_id) {
        return Err(DayaliError::schema_invalid(
            "/machineId",
            "identifiant de machine UUID attendu",
        ));
    }
    Ok(())
}

fn read_note_at(root: &Path, rel: &str) -> Result<FeedNote, DayaliError> {
    let (text, file_ref) = vault_fs::read_text(root, rel, MAX_NOTE_BYTES)?;
    let mut note: FeedNote = services::parse_json(&text, "note de calendrier")?;
    validate_note(&note)?;
    // La clé contenue doit produire exactement ce nom de fichier : un fichier
    // renommé ou fabriqué est signalé, jamais rattaché à une occurrence.
    if note_rel_path(&note.key) != rel {
        return Err(DayaliError::schema_invalid(
            "/key",
            "la clé de la note ne correspond pas au nom du fichier",
        ));
    }
    note.revision = Some(file_ref.hash);
    Ok(note)
}

fn read_note(root: &Path, key: &str) -> Result<Option<FeedNote>, DayaliError> {
    let rel = note_rel_path(key);
    match read_note_at(root, &rel) {
        Ok(note) => Ok(Some(note)),
        Err(error) if error.code == ErrorCode::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Lit toutes les notes lisibles ; un fichier illisible est signalé et laissé intact.
pub fn list(root: &Path) -> Result<FeedNotesResult, DayaliError> {
    let dir = root.join(NOTES_DIR);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(FeedNotesResult {
                items: Vec::new(),
                warnings: Vec::new(),
            })
        }
        Err(error) => return Err(DayaliError::from_io(&error, "dossier des notes illisible")),
    };

    let mut items = Vec::new();
    let mut warnings = Vec::new();
    for entry in entries {
        let entry =
            entry.map_err(|error| DayaliError::from_io(&error, "entrée de note illisible"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| DayaliError::from_io(&error, "type de note illisible"))?;
        if !file_type.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        if name.contains(".conflict-") || !is_sha256_hex(stem) {
            continue;
        }
        let rel = format!("{NOTES_DIR}/{name}");
        match read_note_at(root, &rel) {
            Ok(note) => items.push(note),
            Err(error) => warnings.push(format!(
                "{rel} : {} — {}",
                error.code.as_str(),
                error.message
            )),
        }
    }
    items.sort_by(|left, right| left.key.cmp(&right.key));
    Ok(FeedNotesResult { items, warnings })
}

fn precondition_missing(path: &str) -> DayaliError {
    DayaliError::new(
        ErrorCode::PreconditionFailed,
        "note absente : la version attendue n'existe plus (supprimée ou jamais écrite)",
    )
    .with_details(serde_json::json!({
        "current": serde_json::Value::Null,
        "currentRevision": serde_json::Value::Null,
        "path": path,
    }))
    .retryable()
}

/// Crée ou met à jour une note. `expected` est le hash de la version lue.
pub fn save(
    root: &Path,
    incoming: FeedNote,
    expected: Option<&str>,
    machine_id: &str,
    at: DateTime<Utc>,
) -> Result<FeedNote, DayaliError> {
    validate_expected(expected)?;
    if !is_uuid(machine_id) {
        return Err(DayaliError::schema_invalid(
            "/machineId",
            "identifiant de machine UUID attendu",
        ));
    }
    let key = validate_key(&incoming.key)?;
    if incoming.text.chars().count() > MAX_NOTE_TEXT_CHARS {
        return Err(DayaliError::schema_invalid(
            "/text",
            format!("note limitée à {MAX_NOTE_TEXT_CHARS} caractères"),
        ));
    }

    let rel = note_rel_path(&key);
    let existing = read_note(root, &key)?;
    if existing.is_none() && expected.is_some() {
        return Err(precondition_missing(&rel));
    }
    let precondition = match (&existing, expected) {
        (None, None) => Precondition::must_not_exist(),
        (Some(current), Some(expected)) if current.revision.as_deref() == Some(expected) => {
            Precondition::hash(expected)
        }
        (Some(_), _) => {
            let current = vault_fs::file_ref(root, &rel)?;
            return Err(services::precondition_failed(
                "la note a changé depuis la lecture : recharge avant d'enregistrer",
                &current,
            ));
        }
        (None, Some(_expected)) => return Err(precondition_missing(&rel)),
    };

    let note = FeedNote {
        schema_version: FEED_NOTE_SCHEMA_VERSION,
        key,
        text: incoming.text,
        updated_at: to_iso(at),
        machine_id: machine_id.to_string(),
        revision: None,
    };
    validate_note(&note)?;
    let bytes = serde_json::to_vec_pretty(&note)
        .map_err(|_| DayaliError::internal("sérialisation de la note impossible"))?;
    let written = atomic::write_vault_bytes(root, &rel, &bytes, Some(&precondition), true)?;
    Ok(FeedNote {
        revision: Some(written.hash),
        ..note
    })
}

/// Déplace une note vers la corbeille, jamais d'effacement sec.
pub fn delete(
    root: &Path,
    key: &str,
    expected: &str,
    at: DateTime<Utc>,
) -> Result<(), DayaliError> {
    validate_expected(Some(expected))?;
    let key = validate_key(key)?;
    let rel = note_rel_path(&key);
    let current = read_note(root, &key)?.ok_or_else(|| {
        DayaliError::new(ErrorCode::NotFound, "note de calendrier introuvable")
            .with_details(serde_json::json!({ "key": key }))
    })?;
    if current.revision.as_deref() != Some(expected) {
        let current = vault_fs::file_ref(root, &rel)?;
        return Err(services::precondition_failed(
            "la note a changé depuis la lecture : recharge avant de supprimer",
            &current,
        ));
    }

    let source = root.join(&rel);
    let metadata = std::fs::symlink_metadata(&source)
        .map_err(|error| DayaliError::from_io(&error, "note introuvable"))?;
    if metadata.file_type().is_symlink() {
        return Err(DayaliError::path_escape(
            "suppression refusée sur un symlink de note",
        ));
    }

    let stem = rel.rsplit('/').next().unwrap_or("note.json");
    let stem = stem.strip_suffix(".json").unwrap_or(stem);
    let stamp = at.format("%Y%m%dT%H%M%SZ").to_string();
    for attempt in 0..MAX_TRASH_ATTEMPTS {
        let name = if attempt == 0 {
            format!("{stem}.json")
        } else {
            format!("{stem}-{stamp}-{attempt}.json")
        };
        let trash_rel = format!("{TRASH_NOTES_DIR}/{name}");
        match std::fs::symlink_metadata(root.join(&trash_rel)) {
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(DayaliError::from_io(&error, "corbeille inaccessible"));
            }
        }
        let destination = vault_paths::resolve_write(root, &trash_rel, true)?;
        std::fs::rename(&source, &destination.absolute).map_err(|error| {
            DayaliError::from_io(
                &error,
                "déplacement de la note vers la corbeille impossible",
            )
        })?;
        return Ok(());
    }
    Err(DayaliError::internal(
        "corbeille saturée : impossible de trouver un nom de destination libre",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::common::parse_iso;
    use crate::vault::hash::sha256_bytes;

    const MACHINE: &str = "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b";
    const T0: &str = "2026-11-12T09:00:00.000Z";

    fn vault() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        std::fs::create_dir_all(root.join(".dayali")).unwrap();
        (dir, root)
    }

    fn note(key: &str, text: &str) -> FeedNote {
        FeedNote {
            schema_version: 1,
            key: key.to_string(),
            text: text.to_string(),
            updated_at: T0.to_string(),
            machine_id: MACHINE.to_string(),
            revision: None,
        }
    }

    #[test]
    fn saves_and_lists_a_note_with_its_revision() {
        let (_dir, root) = vault();
        let mut created = save(
            &root,
            note(
                "feed-1|uid-1|2026-11-12T09:00:00.000Z",
                "Apporter le dossier",
            ),
            None,
            MACHINE,
            parse_iso(T0).unwrap(),
        )
        .unwrap();
        assert!(created.revision.is_some());
        let rel = note_rel_path(&created.key);
        assert_eq!(
            rel,
            format!("{NOTES_DIR}/{}.json", sha256_bytes(created.key.as_bytes()))
        );

        let listed = list(&root).unwrap();
        assert_eq!(listed.items.len(), 1);
        assert_eq!(listed.items[0].text, "Apporter le dossier");
        assert_eq!(listed.items[0].revision, created.revision);
        assert!(listed.warnings.is_empty());

        created.text = "Apporter le dossier et les clés".to_string();
        let updated = save(
            &root,
            created.clone(),
            created.revision.as_deref(),
            MACHINE,
            parse_iso("2026-11-12T10:00:00.000Z").unwrap(),
        )
        .unwrap();
        assert_eq!(updated.text, "Apporter le dossier et les clés");
        assert_ne!(updated.revision, created.revision);
    }

    #[test]
    fn refuses_an_update_without_the_current_hash() {
        let (_dir, root) = vault();
        let created = save(
            &root,
            note("k", "v1"),
            None,
            MACHINE,
            parse_iso(T0).unwrap(),
        )
        .unwrap();
        let error = save(
            &root,
            note("k", "v2"),
            None,
            MACHINE,
            parse_iso(T0).unwrap(),
        )
        .expect_err("une mise à jour sans hash doit être refusée");
        assert_eq!(error.code, ErrorCode::PreconditionFailed);
        assert_eq!(list(&root).unwrap().items[0].text, "v1");

        let stale = format!("0{}", created.revision.unwrap());
        assert!(save(
            &root,
            note("k", "v3"),
            Some(&stale),
            MACHINE,
            parse_iso(T0).unwrap()
        )
        .is_err());
        assert_eq!(list(&root).unwrap().items[0].text, "v1");
    }

    #[test]
    fn delete_moves_the_note_to_the_trash() {
        let (_dir, root) = vault();
        let created = save(
            &root,
            note("k", "à jeter"),
            None,
            MACHINE,
            parse_iso(T0).unwrap(),
        )
        .unwrap();
        delete(
            &root,
            "k",
            created.revision.as_deref().unwrap(),
            parse_iso(T0).unwrap(),
        )
        .unwrap();
        assert!(list(&root).unwrap().items.is_empty());
        let trash = root.join(TRASH_NOTES_DIR);
        let names: Vec<_> = std::fs::read_dir(&trash)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1);
    }

    #[test]
    fn ignores_an_unreadable_file_without_rewriting_it() {
        let (_dir, root) = vault();
        std::fs::create_dir_all(root.join(NOTES_DIR)).unwrap();
        let rel = format!("{NOTES_DIR}/{}.json", sha256_bytes(b"broken"));
        std::fs::write(root.join(&rel), b"not json").unwrap();
        let before = std::fs::read(root.join(&rel)).unwrap();
        let result = list(&root).unwrap();
        assert!(result.items.is_empty());
        assert_eq!(result.warnings.len(), 1);
        assert_eq!(std::fs::read(root.join(&rel)).unwrap(), before);
    }

    #[test]
    fn rejects_a_key_whose_file_name_does_not_match() {
        let (_dir, root) = vault();
        std::fs::create_dir_all(root.join(NOTES_DIR)).unwrap();
        let rel = format!("{NOTES_DIR}/{}.json", sha256_bytes(b"other"));
        let payload = serde_json::to_vec(&note("real", "texte")).unwrap();
        std::fs::write(root.join(&rel), payload).unwrap();
        let result = list(&root).unwrap();
        assert!(result.items.is_empty());
        assert_eq!(result.warnings.len(), 1);
    }
}
