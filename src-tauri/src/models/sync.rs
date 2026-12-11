//! Modèles de la liaison de synchronisation DayaliCompagnon.
//!
//! Source de vérité : `docs/schemas/sync.schema.json` et les types TypeScript
//! `SyncBinding`, `SyncStatus`, `SyncReport` (`src/lib/contracts/types.ts`).
//!
//! La liaison est liée au **vault**, pas à la machine : le fichier
//! `.dayali/sync.json` voyage avec le vault, donc un autre PC qui ouvre le
//! vault sait quel compte Supabase et quel vault synchroniser (voir
//! `docs/DAYALI-COMPAGNON.md` §3). **La session (jetons) n'est pas dans ce
//! fichier** : elle vit dans le trousseau du système d'exploitation de chaque
//! machine (`services::sync::SessionStore`) ; sur une autre machine,
//! l'utilisateur se reconnecte. Le vault stocke l'identifiant utilisateur,
//! pas le jeton. La clé `service_role` y est interdite (refusée à la liaison).
//!
//! Règles de sérialisation, comme les autres modèles du vault :
//!  - `camelCase` à la frontière JSON ;
//!  - `additionalProperties: false` → `deny_unknown_fields` ;
//!  - tous les champs sont **présents** (les nullables valent `null`).

use serde::{Deserialize, Serialize};

/// Version du format de `.dayali/sync.json`.
pub const SYNC_SCHEMA_VERSION: u32 = 1;

/// Liaison de synchronisation persistée dans `.dayali/sync.json`.
///
/// Ne contient **aucun jeton** : la session vit dans le trousseau du système
/// (voir `services::sync::SessionStore`). Le vault stocke l'identifiant
/// utilisateur, pas le jeton.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncBinding {
    pub schema_version: u32,
    /// `false` = délié : curseurs et `vault_id` conservés ; la session du
    /// trousseau est effacée séparément.
    pub linked: bool,
    /// URL du projet Supabase (`https://<ref>.supabase.co`), `null` si délié.
    pub supabase_url: Option<String>,
    /// Clé `anon` (publishable) du projet. Jamais la `service_role`.
    pub anon_key: Option<String>,
    /// UUID Supabase Auth de l'utilisateur, `null` si délié.
    pub user_id: Option<String>,
    /// Identifiant stable de ce vault, généré à la première liaison.
    pub vault_id: String,
    /// Curseur de push : max des `updated_at` locaux poussés.
    pub last_push_at: Option<String>,
    /// Curseur de pull : max des `updated_at` distants appliqués.
    pub last_pull_at: Option<String>,
    /// Identifiants de rappels connus à distance au dernier échange.
    pub known_remote_ids: Vec<String>,
    /// Préférences synchronisées (§12.13) : `updated_at` **serveur** de la
    /// ligne `user_preferences` au dernier échange réussi (push ou pull),
    /// `null` si jamais synchronisées. C'est le curseur du dernier
    /// écrivain gagne, jamais une horloge locale.
    ///
    /// `serde(default)` : un `sync.json` écrit avant les préférences
    /// synchronisées se relit tel quel (`None`), sans bump de
    /// `schema_version` — l'ajout est purement additif et optionnel, et un
    /// ancien binaire refusera le fichier (`deny_unknown_fields`) plutôt
    /// que de l'écraser en silence, ce qui est le comportement voulu.
    #[serde(default)]
    pub preferences_synced_at: Option<String>,
    /// File locale des préférences : instant (horloge locale) du dernier
    /// changement du sous-ensemble synchronisable pas encore poussé,
    /// `null` si rien n'attend. Posé par `config_patch` même hors ligne ou
    /// verrouillé ; effacé après un push/pull réussi couvrant ce
    /// changement. Comparé au `updated_at` serveur pour arbitrer le
    /// dernier écrivain gagne.
    #[serde(default)]
    pub preferences_dirty_at: Option<String>,
    /// Dernière écriture de ce fichier.
    pub updated_at: String,
}

impl SyncBinding {
    /// Liaison vierge, non liée, pour un vault donné.
    pub fn unlinked(vault_id: String, at: String) -> Self {
        Self {
            schema_version: SYNC_SCHEMA_VERSION,
            linked: false,
            supabase_url: None,
            anon_key: None,
            user_id: None,
            vault_id,
            last_push_at: None,
            last_pull_at: None,
            known_remote_ids: Vec::new(),
            preferences_synced_at: None,
            preferences_dirty_at: None,
            updated_at: at,
        }
    }

    /// `true` si la liaison est active et complète (URL + clé + utilisateur).
    /// La présence d'une session sur **cette** machine n'est pas détectée
    /// ici : c'est le trousseau, consulté à l'échange, qui tranche
    /// (`SyncStatus.session_present`).
    pub fn is_active(&self) -> bool {
        self.linked
            && self.supabase_url.is_some()
            && self.anon_key.is_some()
            && self.user_id.is_some()
    }
}

/// État de la liaison tel que l'affiche l'UI (sans jamais exposer un jeton).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub linked: bool,
    /// Hôte du projet Supabase (`<ref>.supabase.co`), `null` si délié.
    pub supabase_host: Option<String>,
    pub user_id: Option<String>,
    /// `true` si une session existe dans le trousseau de **cette** machine.
    /// `false` sur une autre machine même si le vault est lié : l'utilisateur
    /// doit s'y reconnecter.
    pub session_present: bool,
    /// `true` si la clé de chiffrement E2E est en mémoire, prête à
    /// synchroniser. Sans elle, `sync_now` refuse plutôt que d'envoyer du
    /// clair. Après un verrouillage de confidentialité, le prochain statut
    /// la restaure depuis l'appareil sans secret.
    pub encryption_unlocked: bool,
    /// `true` si la clé de données est présente sur cet appareil (trousseau
    /// système, liée au couple vault + compte). Depuis la refonte du modèle
    /// de clés (2026-12-11), elle y est toujours stockée à la création, à
    /// l'appairage, à la récupération ou à la transition : plus de phrase
    /// de passe ni d'opt-in. Retrait de l'appareil, déliaison, changement
    /// de compte ou de vault la suppriment.
    pub encryption_on_device: bool,
    /// Dernière synchro réussie (fin de `sync_now`), `null` si jamais.
    pub last_synced_at: Option<String>,
    /// Nombre de rappels connus à distance au dernier échange.
    pub known_remote_count: usize,
}

/// État du chiffrement E2E pour l'UI, après lecture de `user_keys`.
///
/// `state` : `not-configured` (aucun enregistrement : premier appareil),
/// `pairing-required` (clés existantes, absentes de cet appareil),
/// `legacy-transition` (ancien enregistrement avec enveloppe phrase de
/// passe, clé absente de cet appareil), `ready` (clé sur cet appareil).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEncryptionStatus {
    pub state: String,
    /// `true` si le serveur porte encore l'ancienne enveloppe phrase de
    /// passe (v1) : même à l'état `ready`, la transition reste à proposer.
    pub legacy_passphrase_envelope: bool,
    /// Avertissement non bloquant (ex. transition réussie localement mais
    /// suppression de l'enveloppe serveur échouée).
    pub warning: Option<String>,
}

impl SyncEncryptionStatus {
    pub fn new(state: &str, legacy_passphrase_envelope: bool) -> Self {
        Self {
            state: state.to_string(),
            legacy_passphrase_envelope,
            warning: None,
        }
    }
}

/// Résultat de la configuration initiale (ou d'une régénération) : la
/// phrase de secours, affichée **une seule fois** par l'UI puis oubliée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEncryptionSetup {
    pub recovery_phrase: String,
}

/// Session d'appairage créée par un nouvel appareil : code court à saisir
/// sur un appareil déverrouillé, ou chaîne QR à scanner/coller, empreinte
/// de la clé publique éphémère à vérifier des deux côtés. Expire en
/// 5 minutes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPairingStart {
    pub session_id: String,
    /// Code court affiché, forme `XXXX-XXXX`.
    pub code: String,
    /// Chaîne QR `dayali-pair:v1:<sessionId>:<code8>:<clé publique>`.
    pub qr_payload: String,
    pub fingerprint: String,
    pub expires_at: String,
}

/// État d'une session d'appairage interrogée par le nouvel appareil :
/// `pending`, `approved` (clé reçue et stockée à cet appel), `expired`,
/// `claimed` (déjà récupérée).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPairingPoll {
    pub state: String,
}

/// Session d'appairage retrouvée par l'appareil approbateur (code saisi ou
/// chaîne QR collée) : à confirmer (appareil + empreinte) avant approbation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPairingLookup {
    pub session_id: String,
    pub device_label: String,
    pub fingerprint: String,
    pub expires_at: String,
}

/// Compte rendu d'un échange `sync_now`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    /// Rappels poussés (créés ou mis à jour à distance).
    pub pushed: usize,
    /// Rappels tirés et appliqués localement (créés ou mis à jour).
    pub pulled: usize,
    /// Rappels supprimés à distance (suppression locale propagée).
    pub pushed_deleted: usize,
    /// Rappels supprimés localement (suppression distante appliquée).
    pub pulled_deleted: usize,
    /// Conflits rencontrés (le plus récent a gagné, la version perdante est
    /// conservée en copie `.conflict-*`).
    pub conflicts: usize,
    /// Avertissements lisibles (fichier illisible ignoré, liste inconnue
    /// repliée sur « À faire », …).
    pub warnings: Vec<String>,
    /// Fin de l'échange.
    pub synced_at: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlinked_binding_is_not_active_and_round_trips() {
        let binding = SyncBinding::unlinked(
            "0199a1b2-7ff0-7a01-8a01-000000000042".to_string(),
            "2026-12-11T08:00:00.000Z".to_string(),
        );
        assert!(!binding.is_active());
        let json = serde_json::to_string(&binding).unwrap();
        let back: SyncBinding = serde_json::from_str(&json).unwrap();
        assert_eq!(back, binding);
        // Tous les champs sont présents, y compris les nulls.
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["supabaseUrl"], serde_json::Value::Null);
        assert_eq!(value["knownRemoteIds"], serde_json::json!([]));
        assert_eq!(value["preferencesSyncedAt"], serde_json::Value::Null);
        assert_eq!(value["preferencesDirtyAt"], serde_json::Value::Null);
    }

    #[test]
    fn binding_written_before_preferences_still_reads() {
        // `sync.json` d'avant les préférences synchronisées : les deux
        // champs sont absents, `serde(default)` les relit à `None` sans
        // bump de schemaVersion.
        let json = serde_json::json!({
            "schemaVersion": 1,
            "linked": true,
            "supabaseUrl": "https://exemple.supabase.co",
            "anonKey": "cle-anon",
            "userId": "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
            "vaultId": "0199a1b2-7ff0-7a01-8a01-000000000042",
            "lastPushAt": null,
            "lastPullAt": null,
            "knownRemoteIds": [],
            "updatedAt": "2026-12-11T08:00:00.000Z"
        });
        let binding: SyncBinding = serde_json::from_value(json).unwrap();
        assert_eq!(binding.preferences_synced_at, None);
        assert_eq!(binding.preferences_dirty_at, None);
        assert!(binding.is_active());
    }

    #[test]
    fn unknown_field_is_refused() {
        let json = serde_json::json!({
            "schemaVersion": 1,
            "linked": false,
            "supabaseUrl": null,
            "anonKey": null,
            "userId": null,
            "vaultId": "0199a1b2-7ff0-7a01-8a01-000000000042",
            "lastPushAt": null,
            "lastPullAt": null,
            "knownRemoteIds": [],
            "updatedAt": "2026-12-11T08:00:00.000Z",
            "champInconnu": true
        });
        assert!(serde_json::from_value::<SyncBinding>(json).is_err());
    }

    #[test]
    fn active_requires_link_url_key_and_user_but_no_token() {
        let mut binding = SyncBinding::unlinked(
            "0199a1b2-7ff0-7a01-8a01-000000000042".to_string(),
            "2026-12-11T08:00:00.000Z".to_string(),
        );
        binding.linked = true;
        assert!(!binding.is_active());
        binding.supabase_url = Some("https://exemple.supabase.co".to_string());
        binding.anon_key = Some("cle-anon".to_string());
        binding.user_id = Some("0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b".to_string());
        // Active sans jeton : la session vit dans le trousseau, pas dans le
        // fichier — sa présence est vérifiée à l'échange, pas ici.
        assert!(binding.is_active());
    }
}
