//! État partagé de l'application (PLAN §5.2, §5.9).
//!
//! Un seul vault est actif à la fois. Les commandes Tauri sont synchrones : les
//! verrous `std` ne traversent donc jamais un `await`, et toutes les écritures
//! d'un même processus sont sérialisées par `writes` (verrou intra-processus).
//! Le verrou inter-processus et le watcher sont explicitement hors périmètre (a).

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, RwLock};

use dayali_crypto::DataKey;

use crate::error::DayaliError;
use crate::models::common::{AppPaths, VaultInfo};
use crate::models::machine::MachineProfile;
use crate::models::machine_local::MachineLocal;

/// Vault ouvert et ses métadonnées vérifiées.
#[derive(Debug, Clone)]
pub struct OpenVault {
    /// Racine canonique (symlinks de la racine résolus).
    pub root: PathBuf,
    /// Forme d'affichage NFC du chemin choisi par l'utilisateur.
    pub display_root: String,
    pub name: String,
    pub machine_id: String,
    /// Hash du `config.json` au moment de l'ouverture (recalculé à chaque lecture).
    pub config_revision: String,
}

impl OpenVault {
    pub fn info(&self) -> VaultInfo {
        VaultInfo {
            root: self.display_root.clone(),
            name: self.name.clone(),
            machine_id: self.machine_id.clone(),
            config_revision: self.config_revision.clone(),
        }
    }
}

/// `machine.json` chargé au démarrage. Une corruption est une erreur explicite
/// conservée jusqu'à ce que l'utilisateur la corrige : jamais de réécriture.
#[derive(Debug)]
pub enum LocalSlot {
    Ready(MachineLocal),
    Broken(DayaliError),
}

/// Clé de chiffrement E2E déverrouillée, liée au vault et au compte pour
/// lesquels elle a été déverrouillée.
///
/// Par défaut **mémoire seule, jamais persistée** : phrase de passe à
/// chaque lancement. Seule exception, l'opt-in explicite « Rester
/// déverrouillé sur cet appareil » (décoché par défaut) copie la clé dans
/// le trousseau du système, entrée séparée liée au couple vault + compte,
/// pour un déverrouillage automatique au lancement. Compromis assumé et
/// documenté : appareil déverrouillé compromis = données synchronisées
/// lisibles ; le serveur reste aveugle et le E2E intact. Verrouillage,
/// déliaison, reconnexion à un autre compte, changement/fermeture de
/// vault suppriment l'entrée trousseau. Voir
/// docs/DAYALI-COMPAGNON.md §12.11.
pub struct UnlockedEncryption {
    pub vault_id: String,
    pub user_id: String,
    pub key: DataKey,
    /// Empreinte de l'enregistrement `user_keys` au déverrouillage :
    /// détecte une phrase changée ailleurs / des clés recréées avant
    /// tout échange avec une clé périmée.
    pub key_record_fingerprint: Option<String>,
    /// `true` si l'opt-in appareil est actif pour ce couple vault + compte.
    pub remembered_on_device: bool,
}

pub struct AppState {
    pub paths: AppPaths,
    pub local_path: PathBuf,
    pub profile: MachineProfile,
    /// Fuseau IANA de la machine, validé au démarrage (repli `UTC`).
    pub time_zone: String,
    local: Mutex<LocalSlot>,
    vault: RwLock<Option<OpenVault>>,
    writes: Mutex<()>,
    encryption: Mutex<Option<UnlockedEncryption>>,
}

impl AppState {
    pub fn new(
        paths: AppPaths,
        local_path: PathBuf,
        profile: MachineProfile,
        time_zone: String,
        local: LocalSlot,
    ) -> Self {
        Self {
            paths,
            local_path,
            profile,
            time_zone,
            local: Mutex::new(local),
            vault: RwLock::new(None),
            writes: Mutex::new(()),
            encryption: Mutex::new(None),
        }
    }

    /// Sérialise les read-modify-write d'un même processus.
    pub fn lock_writes(&self) -> Result<MutexGuard<'_, ()>, DayaliError> {
        self.writes
            .lock()
            .map_err(|_| DayaliError::internal("verrou d'écriture empoisonné"))
    }

    pub fn local(&self) -> Result<MachineLocal, DayaliError> {
        let guard = self
            .local
            .lock()
            .map_err(|_| DayaliError::internal("état machine empoisonné"))?;
        match &*guard {
            LocalSlot::Ready(local) => Ok(local.clone()),
            LocalSlot::Broken(error) => Err(error.clone()),
        }
    }

    pub fn local_path(&self) -> &Path {
        &self.local_path
    }

    pub fn set_local(&self, local: MachineLocal) -> Result<(), DayaliError> {
        let mut guard = self
            .local
            .lock()
            .map_err(|_| DayaliError::internal("état machine empoisonné"))?;
        *guard = LocalSlot::Ready(local);
        Ok(())
    }

    pub fn with_vault<T>(
        &self,
        action: impl FnOnce(&OpenVault) -> Result<T, DayaliError>,
    ) -> Result<T, DayaliError> {
        let guard = self
            .vault
            .read()
            .map_err(|_| DayaliError::internal("état du vault empoisonné"))?;
        match guard.as_ref() {
            Some(vault) => action(vault),
            None => Err(DayaliError::vault_not_open()),
        }
    }

    pub fn replace_vault(&self, vault: Option<OpenVault>) -> Result<(), DayaliError> {
        // Changer ou fermer le vault verrouille le chiffrement : la clé
        // déverrouillée appartenait au vault précédent.
        self.clear_encryption_key()?;
        let mut guard = self
            .vault
            .write()
            .map_err(|_| DayaliError::internal("état du vault empoisonné"))?;
        *guard = vault;
        Ok(())
    }

    /// Enregistre la clé déverrouillée pour ce vault et ce compte.
    pub fn set_encryption_key(
        &self,
        vault_id: String,
        user_id: String,
        key: DataKey,
        key_record_fingerprint: Option<String>,
        remembered_on_device: bool,
    ) -> Result<(), DayaliError> {
        let mut guard = self
            .encryption
            .lock()
            .map_err(|_| DayaliError::internal("état du chiffrement empoisonné"))?;
        *guard = Some(UnlockedEncryption {
            vault_id,
            user_id,
            key,
            key_record_fingerprint,
            remembered_on_device,
        });
        Ok(())
    }

    /// Couple (vault, compte) de la clé en mémoire, s'il y en a une.
    /// Sert aux suppressions d'entrée trousseau (verrouillage, déliaison)
    /// même quand la liaison du vault ne donne plus le compte.
    pub fn unlocked_encryption_pair(&self) -> Result<Option<(String, String)>, DayaliError> {
        let guard = self
            .encryption
            .lock()
            .map_err(|_| DayaliError::internal("état du chiffrement empoisonné"))?;
        Ok(guard
            .as_ref()
            .map(|unlocked| (unlocked.vault_id.clone(), unlocked.user_id.clone())))
    }

    /// Empreinte + opt-in de la clé déverrouillée pour ce vault et ce
    /// compte, `None` si verrouillée ou déverrouillée pour un autre couple.
    pub fn encryption_remembered_state(
        &self,
        vault_id: &str,
        user_id: &str,
    ) -> Result<Option<(Option<String>, bool)>, DayaliError> {
        let guard = self
            .encryption
            .lock()
            .map_err(|_| DayaliError::internal("état du chiffrement empoisonné"))?;
        Ok(match guard.as_ref() {
            Some(unlocked) if unlocked.vault_id == vault_id && unlocked.user_id == user_id => {
                Some((
                    unlocked.key_record_fingerprint.clone(),
                    unlocked.remembered_on_device,
                ))
            }
            _ => None,
        })
    }

    /// Verrouille le chiffrement : la clé est effacée de la mémoire.
    pub fn clear_encryption_key(&self) -> Result<(), DayaliError> {
        let mut guard = self
            .encryption
            .lock()
            .map_err(|_| DayaliError::internal("état du chiffrement empoisonné"))?;
        *guard = None;
        Ok(())
    }

    /// Clé déverrouillée pour ce vault et ce compte, `None` si verrouillée
    /// ou déverrouillée pour un autre vault/compte.
    pub fn encryption_key(
        &self,
        vault_id: &str,
        user_id: &str,
    ) -> Result<Option<DataKey>, DayaliError> {
        let guard = self
            .encryption
            .lock()
            .map_err(|_| DayaliError::internal("état du chiffrement empoisonné"))?;
        Ok(match guard.as_ref() {
            Some(unlocked) if unlocked.vault_id == vault_id && unlocked.user_id == user_id => {
                Some(unlocked.key.clone())
            }
            _ => None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::machine::{Arch, Platform};

    fn state(local: LocalSlot) -> AppState {
        AppState::new(
            AppPaths {
                config_dir: "/tmp/dayali-config".to_string(),
                data_dir: "/tmp/dayali-data".to_string(),
                cache_dir: "/tmp/dayali-cache".to_string(),
                log_dir: "/tmp/dayali-log".to_string(),
            },
            PathBuf::from("/tmp/dayali-config/machine.json"),
            MachineProfile {
                name: "Test".to_string(),
                platform: Platform::Macos,
                arch: Arch::Arm64,
                hostname: None,
                os_version: None,
                app_version: "0.1.0".to_string(),
            },
            "Europe/Paris".to_string(),
            local,
        )
    }

    fn local() -> MachineLocal {
        MachineLocal::new(
            "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b".to_string(),
            "2026-10-20T07:05:00.000Z".to_string(),
        )
    }

    #[test]
    fn vault_is_absent_until_replaced_and_cleared() {
        let state = state(LocalSlot::Ready(local()));
        assert_eq!(
            state.with_vault(|vault| Ok(vault.info())).unwrap_err().code,
            crate::error::ErrorCode::VaultNotOpen
        );

        state
            .replace_vault(Some(OpenVault {
                root: PathBuf::from("/tmp/vault"),
                display_root: "/tmp/vault".to_string(),
                name: "vault".to_string(),
                machine_id: local().machine_id,
                config_revision: "a".repeat(64),
            }))
            .unwrap();
        let info = state.with_vault(|vault| Ok(vault.info())).unwrap();
        assert_eq!(info.machine_id, local().machine_id);
        assert_eq!(info.root, "/tmp/vault");

        state.replace_vault(None).unwrap();
        assert_eq!(
            state.with_vault(|vault| Ok(vault.info())).unwrap_err().code,
            crate::error::ErrorCode::VaultNotOpen
        );
    }

    #[test]
    fn broken_local_state_is_reported_not_hidden() {
        let state = state(LocalSlot::Broken(DayaliError::schema_invalid(
            "/machineId",
            "machineId invalide",
        )));
        let error = state.local().unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::SchemaInvalid);
        assert_eq!(error.details.unwrap()["path"], "/machineId");
    }

    #[test]
    fn write_lock_serializes_and_recovers_after_release() {
        let state = state(LocalSlot::Ready(local()));
        {
            let _guard = state.lock_writes().unwrap();
        }
        assert!(state.lock_writes().is_ok());
    }
}
