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
    /// `true` si la clé de chiffrement E2E est déverrouillée en mémoire sur
    /// cette machine. Sans elle, `sync_now` refuse plutôt que d'envoyer du
    /// clair.
    pub encryption_unlocked: bool,
    /// `true` si l'opt-in « Rester déverrouillé sur cet appareil » est
    /// actif : clé mémorisée dans le trousseau système de cette machine,
    /// liée au couple vault + compte (§12.11 de la doc). Décoché par
    /// défaut ; verrouillage/déliaison/changement de vault ou de compte
    /// suppriment l'entrée.
    pub encryption_remembered: bool,
    /// Dernière synchro réussie (fin de `sync_now`), `null` si jamais.
    pub last_synced_at: Option<String>,
    /// Nombre de rappels connus à distance au dernier échange.
    pub known_remote_count: usize,
}

/// État du chiffrement E2E pour l'UI, après lecture de `user_keys`.
///
/// `state` : `not-configured` (aucun enregistrement de clés pour ce compte :
/// premier appareil, configuration à faire), `locked` (enregistrement
/// présent, clé non déverrouillée sur cette machine), `unlocked`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEncryptionStatus {
    pub state: String,
}

/// Résultat de la configuration initiale du chiffrement : la phrase de
/// secours, affichée **une seule fois** par l'UI puis oubliée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEncryptionSetup {
    pub recovery_phrase: String,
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
