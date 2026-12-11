//! Chiffrement de bout en bout DayaliCompagnon, côté bureau (Rust).
//!
//! Miroir de `companion/src/lib/crypto.ts` : même modèle de clés, même format
//! de stockage, mêmes données associées (AAD). Le contrat inter-langages est
//! `companion/test-vectors/e2e-v1.json` : cette crate doit reproduire chaque
//! vecteur à l'octet près (tests d'intégration `tests/vectors.rs`) avant de
//! toucher à de vraies données. Conception : `docs/DAYALI-COMPAGNON.md` §12.
//!
//! Modèle :
//! - **Clé de données** par utilisateur, 256 bits aléatoires générés côté
//!   client. Elle ne quitte jamais l'appareil en clair. Déverrouillée, elle
//!   vit en mémoire (voir `DataKey`, effacée à la destruction) ; seul
//!   l'opt-in « Rester déverrouillé sur cet appareil » du bureau la copie
//!   dans le trousseau système, via [`DataKey::export_for_keyring`]
//!   (docs/DAYALI-COMPAGNON.md §12.11).
//! - Le serveur (table `user_keys`) ne stocke que deux **enveloppes** de cette
//!   clé en AES-256-GCM : une verrouillée par la phrase de passe, une par
//!   l'entropie de la phrase de secours (12 mots BIP39 français).
//! - Clé d'enveloppe (KEK) dérivée par **Argon2id** : 64 Mio, 3 itérations,
//!   parallélisme 1, sortie 32 octets, sel aléatoire de 16 octets par
//!   enveloppe. Paramètres stockés dans l'enregistrement (`kdf_params`).
//!   Phrase de passe normalisée NFKC avant dérivation, sans trim ; l'entropie
//!   de secours (octets bruts) est l'entrée de dérivation, pas la phrase.
//! - Contenu (titres) chiffré en AES-256-GCM, IV aléatoire de 12 octets par
//!   enregistrement.
//!
//! Format de stockage : `e1.` + base64url(iv || ciphertext || étiquette GCM),
//! sans padding. Le préfixe versionne le format et distingue le chiffré du
//! clair hérité (titres écrits par le bureau avant le chiffrement).

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization as _;
use zeroize::Zeroizing;

/// Appairage d'appareil (protocole p1) : ECDH P-256 + HKDF-SHA256 +
/// AES-256-GCM, code court, empreinte, QR. Miroir de
/// `companion/src/lib/pairing-crypto.ts`, vecteurs
/// `companion/test-vectors/pairing-v1.json`.
pub mod pairing;

/// Étiquettes AAD par usage. Exactement les mêmes que la PWA : une enveloppe
/// ne peut pas être rejouée comme un titre, ni l'inverse.
pub mod aad {
    pub const WRAP_PASSPHRASE: &str = "dayali-companion:wrap:passphrase:v1";
    pub const WRAP_RECOVERY: &str = "dayali-companion:wrap:recovery:v1";
    pub const REMINDER_TITLE: &str = "dayali-companion:reminder-title:v1";
    pub const AGENDA_TITLE: &str = "dayali-companion:agenda-title:v1";
    /// Payload de préférences synchronisées (`user_preferences`, JSON `v: 1`,
    /// docs/DAYALI-COMPAGNON.md §12.13). Une ligne par compte, dernier
    /// écrivain gagne côté serveur.
    pub const PREFERENCES: &str = "dayali-companion:preferences:v1";
}

const FORMAT_PREFIX: &str = "e1.";
const IV_LENGTH: usize = 12;
const DATA_KEY_LENGTH: usize = 32;
const SALT_LENGTH: usize = 16;
const RECOVERY_ENTROPY_LENGTH: usize = 16;

/// Paramètres de dérivation Argon2id, stockés dans l'enregistrement de clés
/// pour pouvoir évoluer. Sérialisation camelCase, comme la PWA et les
/// vecteurs e2e-v1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KdfParams {
    pub algo: String,
    /// Mémoire Argon2 en Kio (`memoryKiB` en JSON, comme la PWA).
    #[serde(rename = "memoryKiB")]
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    /// Taille de la clé dérivée, en octets.
    pub hash_length: u32,
}

impl Default for KdfParams {
    fn default() -> Self {
        Self {
            algo: "argon2id".to_string(),
            memory_kib: 65_536,
            iterations: 3,
            parallelism: 1,
            hash_length: 32,
        }
    }
}

impl KdfParams {
    /// Bornes de sécurité : l'enregistrement vient du serveur, un serveur
    /// compromis ne doit pas pouvoir imposer une dérivation qui épuise la
    /// machine (mémoire Argon2 démesurée) ni une KEK qui ne soit pas une clé
    /// AES-256.
    fn validate(&self) -> Result<(), CryptoError> {
        if self.algo != "argon2id" {
            return Err(CryptoError::InvalidParams(format!(
                "algorithme de dérivation inconnu : {}",
                self.algo
            )));
        }
        if !(8..=1_048_576).contains(&self.memory_kib) {
            return Err(CryptoError::InvalidParams(
                "mémoire Argon2 hors bornes".to_string(),
            ));
        }
        if !(1..=100).contains(&self.iterations) {
            return Err(CryptoError::InvalidParams(
                "itérations Argon2 hors bornes".to_string(),
            ));
        }
        if !(1..=16).contains(&self.parallelism) {
            return Err(CryptoError::InvalidParams(
                "parallélisme Argon2 hors bornes".to_string(),
            ));
        }
        if self.hash_length != DATA_KEY_LENGTH as u32 {
            return Err(CryptoError::InvalidParams(
                "longueur de clé dérivée invalide (32 octets attendus)".to_string(),
            ));
        }
        Ok(())
    }
}

/// Enregistrement de clés tel que stocké dans `user_keys` (camelCase côté
/// client, comme la PWA ; la correspondance snake_case de la table est faite
/// par l'appelant).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyRecord {
    pub version: u32,
    /// Enveloppe phrase de passe (modèle v1 legacy uniquement) : `None` en
    /// v2, le modèle appairage décidé le 2026-12-11 (docs §12.12) — la
    /// transition legacy la supprime côté serveur.
    pub wrapped_key_passphrase: Option<String>,
    pub passphrase_salt: Option<String>,
    pub wrapped_key_recovery: String,
    pub recovery_salt: String,
    pub kdf_params: KdfParams,
}

/// Erreurs de la crate. Aucune ne contient de secret ni de contenu déchiffré.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CryptoError {
    /// Phrase de passe ou phrase de secours incorrecte (échec
    /// d'authentification GCM), ou clé qui ne convient pas au contenu.
    WrongSecret,
    /// Valeur stockée illisible : préfixe absent, base64 invalide, tronquée,
    /// version d'enregistrement inconnue, phrase de secours mal recopiée.
    InvalidFormat(String),
    /// Paramètres de dérivation refusés (voir `KdfParams::validate`).
    InvalidParams(String),
    /// Le générateur aléatoire du système a échoué.
    Random,
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CryptoError::WrongSecret => {
                write!(f, "phrase de passe ou phrase de secours incorrecte")
            }
            CryptoError::InvalidFormat(message) => {
                write!(f, "donnée chiffrée illisible : {message}")
            }
            CryptoError::InvalidParams(message) => {
                write!(f, "paramètres de chiffrement refusés : {message}")
            }
            CryptoError::Random => write!(f, "générateur aléatoire du système indisponible"),
        }
    }
}

impl std::error::Error for CryptoError {}

/// Clé de données déverrouillée. Effacée de la mémoire à la destruction
/// (`Zeroizing`) ; jamais affichée (`Debug` masqué), jamais sérialisée
/// hors l'export explicite vers le trousseau système en opt-in.
#[derive(Clone)]
pub struct DataKey(Zeroizing<[u8; DATA_KEY_LENGTH]>);

impl std::fmt::Debug for DataKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DataKey(•••)")
    }
}

impl DataKey {
    /// Construit une clé depuis ses octets bruts. Réservé aux tests et au
    /// déverrouillage interne : en production, la clé naît de
    /// [`generate_data_key`] ou d'un déverrouillage d'enveloppe.
    #[doc(hidden)]
    pub fn from_bytes(bytes: [u8; DATA_KEY_LENGTH]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    fn as_bytes(&self) -> &[u8; DATA_KEY_LENGTH] {
        &self.0
    }

    /// Exporte les octets bruts **uniquement** pour l'opt-in « Rester
    /// déverrouillé sur cet appareil » du bureau : l'appelant les écrit
    /// dans le trousseau du système (entrée séparée, liée au couple
    /// vault + compte) et nulle part ailleurs — jamais sur disque hors
    /// trousseau, jamais dans l'UI, jamais dans un log. Le conteneur
    /// `Zeroizing` efface la copie à la destruction.
    pub fn export_for_keyring(&self) -> Zeroizing<[u8; DATA_KEY_LENGTH]> {
        Zeroizing::new(*self.as_bytes())
    }
}

fn random_bytes<const N: usize>() -> Result<[u8; N], CryptoError> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| CryptoError::Random)?;
    Ok(bytes)
}

/// Génère la clé de données de l'utilisateur (256 bits aléatoires système).
pub fn generate_data_key() -> Result<DataKey, CryptoError> {
    Ok(DataKey(Zeroizing::new(random_bytes()?)))
}

/// `true` si la valeur stockée suit le format chiffré versionné (`e1.…`).
pub fn is_encrypted(stored: &str) -> bool {
    stored.starts_with(FORMAT_PREFIX)
}

// ---------------------------------------------------------------------------
// Primitives AES-256-GCM
// ---------------------------------------------------------------------------

fn encrypt_bytes(
    key: &[u8; DATA_KEY_LENGTH],
    plaintext: &[u8],
    aad: &str,
    iv: [u8; IV_LENGTH],
) -> Result<String, CryptoError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| CryptoError::InvalidParams("clé AES invalide".to_string()))?;
    let ciphertext = cipher
        .encrypt(
            &Nonce::from(iv),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| CryptoError::InvalidFormat("chiffrement impossible".to_string()))?;
    let mut packed = Vec::with_capacity(IV_LENGTH + ciphertext.len());
    packed.extend_from_slice(&iv);
    packed.extend_from_slice(&ciphertext);
    Ok(format!("{FORMAT_PREFIX}{}", URL_SAFE_NO_PAD.encode(packed)))
}

fn decrypt_bytes(
    key: &[u8; DATA_KEY_LENGTH],
    stored: &str,
    aad: &str,
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let Some(encoded) = stored.strip_prefix(FORMAT_PREFIX) else {
        return Err(CryptoError::InvalidFormat(
            "préfixe de format absent".to_string(),
        ));
    };
    let packed = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| CryptoError::InvalidFormat("base64url invalide".to_string()))?;
    if packed.len() <= IV_LENGTH {
        return Err(CryptoError::InvalidFormat("donnée tronquée".to_string()));
    }
    let (iv, ciphertext) = packed.split_at(IV_LENGTH);
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| CryptoError::InvalidParams("clé AES invalide".to_string()))?;
    let plaintext = cipher
        .decrypt(
            &Nonce::try_from(iv)
                .map_err(|_| CryptoError::InvalidFormat("IV invalide".to_string()))?,
            Payload {
                msg: ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| CryptoError::WrongSecret)?;
    Ok(Zeroizing::new(plaintext))
}

// ---------------------------------------------------------------------------
// Dérivation Argon2id
// ---------------------------------------------------------------------------

/// Normalisation de la phrase de passe avant dérivation : NFKC, pour qu'une
/// même phrase tapée avec des formes Unicode différentes (accents composés ou
/// décomposés selon le clavier) déverrouille toujours. Pas de trim : les
/// espaces font partie du secret choisi.
pub fn passphrase_bytes(passphrase: &str) -> Vec<u8> {
    passphrase.nfkc().collect::<String>().into_bytes()
}

/// Dérivation Argon2id de la clé d'enveloppe. Toute implémentation doit
/// reproduire la même sortie à entrées égales (vecteurs e2e-v1).
pub fn derive_kek(
    secret: &[u8],
    salt: &[u8],
    params: &KdfParams,
) -> Result<Zeroizing<[u8; DATA_KEY_LENGTH]>, CryptoError> {
    params.validate()?;
    if !(8..=64).contains(&salt.len()) {
        return Err(CryptoError::InvalidFormat(
            "sel de dérivation hors bornes".to_string(),
        ));
    }
    let argon_params = argon2::Params::new(
        params.memory_kib,
        params.iterations,
        params.parallelism,
        Some(params.hash_length as usize),
    )
    .map_err(|error| CryptoError::InvalidParams(error.to_string()))?;
    let argon = argon2::Argon2::new(
        argon2::Algorithm::Argon2id,
        argon2::Version::V0x13,
        argon_params,
    );
    let mut kek = Zeroizing::new([0u8; DATA_KEY_LENGTH]);
    argon
        .hash_password_into(secret, salt, kek.as_mut_slice())
        .map_err(|error| CryptoError::InvalidParams(error.to_string()))?;
    Ok(kek)
}

// ---------------------------------------------------------------------------
// Clé de données et enveloppes
// ---------------------------------------------------------------------------

/// Points d'injection déterministes, réservés aux vecteurs de test
/// inter-langages. En production, ne jamais les fournir : sels et IV doivent
/// être aléatoires, un IV réutilisé avec la même clé casse AES-GCM.
#[doc(hidden)]
#[derive(Default)]
pub struct DeterministicOptions {
    pub passphrase_salt: Option<[u8; SALT_LENGTH]>,
    pub recovery_salt: Option<[u8; SALT_LENGTH]>,
    pub passphrase_iv: Option<[u8; IV_LENGTH]>,
    pub recovery_iv: Option<[u8; IV_LENGTH]>,
}

/// Crée l'enregistrement de clés à stocker dans `user_keys` : la clé de
/// données enveloppée par la phrase de passe et par l'entropie de la phrase
/// de secours, chacune avec son sel aléatoire.
pub fn create_key_record(
    data_key: &DataKey,
    passphrase: &str,
    recovery_entropy: &[u8],
    params: &KdfParams,
) -> Result<KeyRecord, CryptoError> {
    create_key_record_deterministic(
        data_key,
        passphrase,
        recovery_entropy,
        params,
        &DeterministicOptions::default(),
    )
}

/// Variante déterministe de [`create_key_record`], pour les vecteurs e2e-v1
/// uniquement (voir [`DeterministicOptions`]).
#[doc(hidden)]
pub fn create_key_record_deterministic(
    data_key: &DataKey,
    passphrase: &str,
    recovery_entropy: &[u8],
    params: &KdfParams,
    deterministic: &DeterministicOptions,
) -> Result<KeyRecord, CryptoError> {
    let passphrase_salt = match deterministic.passphrase_salt {
        Some(salt) => salt,
        None => random_bytes()?,
    };
    let recovery_salt = match deterministic.recovery_salt {
        Some(salt) => salt,
        None => random_bytes()?,
    };
    let passphrase_iv = match deterministic.passphrase_iv {
        Some(iv) => iv,
        None => random_bytes()?,
    };
    let recovery_iv = match deterministic.recovery_iv {
        Some(iv) => iv,
        None => random_bytes()?,
    };
    let passphrase_kek = derive_kek(&passphrase_bytes(passphrase), &passphrase_salt, params)?;
    let recovery_kek = derive_kek(recovery_entropy, &recovery_salt, params)?;
    Ok(KeyRecord {
        version: 1,
        wrapped_key_passphrase: Some(encrypt_bytes(
            &passphrase_kek,
            data_key.as_bytes(),
            aad::WRAP_PASSPHRASE,
            passphrase_iv,
        )?),
        passphrase_salt: Some(URL_SAFE_NO_PAD.encode(passphrase_salt)),
        wrapped_key_recovery: encrypt_bytes(
            &recovery_kek,
            data_key.as_bytes(),
            aad::WRAP_RECOVERY,
            recovery_iv,
        )?,
        recovery_salt: URL_SAFE_NO_PAD.encode(recovery_salt),
        kdf_params: params.clone(),
    })
}

fn decode_salt(encoded: &str) -> Result<Vec<u8>, CryptoError> {
    URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| CryptoError::InvalidFormat("sel base64url invalide".to_string()))
}

fn check_record_version(record: &KeyRecord) -> Result<(), CryptoError> {
    if record.version != 1 && record.version != 2 {
        return Err(CryptoError::InvalidFormat(format!(
            "version d'enregistrement de clés non prise en charge : {}",
            record.version
        )));
    }
    Ok(())
}

fn unwrap(
    record_wrapped: &str,
    kek: &[u8; DATA_KEY_LENGTH],
    aad: &str,
) -> Result<DataKey, CryptoError> {
    let bytes = decrypt_bytes(kek, record_wrapped, aad)?;
    let key: [u8; DATA_KEY_LENGTH] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::WrongSecret)?;
    Ok(DataKey(Zeroizing::new(key)))
}

/// Déverrouille la clé de données avec la phrase de passe.
/// `WrongSecret` si elle est fausse.
pub fn unwrap_with_passphrase(
    record: &KeyRecord,
    passphrase: &str,
) -> Result<DataKey, CryptoError> {
    check_record_version(record)?;
    let (Some(wrapped), Some(salt)) = (&record.wrapped_key_passphrase, &record.passphrase_salt)
    else {
        return Err(CryptoError::InvalidFormat(
            "enregistrement sans enveloppe phrase de passe (modèle appairage v2)".to_string(),
        ));
    };
    let kek = derive_kek(
        &passphrase_bytes(passphrase),
        &decode_salt(salt)?,
        &record.kdf_params,
    )?;
    unwrap(wrapped, &kek, aad::WRAP_PASSPHRASE)
}

/// Déverrouille la clé de données avec l'entropie de la phrase de secours.
pub fn unwrap_with_recovery(
    record: &KeyRecord,
    recovery_entropy: &[u8],
) -> Result<DataKey, CryptoError> {
    check_record_version(record)?;
    let kek = derive_kek(
        recovery_entropy,
        &decode_salt(&record.recovery_salt)?,
        &record.kdf_params,
    )?;
    unwrap(&record.wrapped_key_recovery, &kek, aad::WRAP_RECOVERY)
}

/// Ré-enveloppe la clé de données avec une nouvelle phrase de passe (nouveau
/// sel), sans toucher à l'enveloppe de secours. Sert après un déverrouillage
/// par phrase de secours, ou pour un changement de phrase de passe.
pub fn rewrap_with_passphrase(
    record: &KeyRecord,
    data_key: &DataKey,
    new_passphrase: &str,
) -> Result<KeyRecord, CryptoError> {
    check_record_version(record)?;
    let passphrase_salt: [u8; SALT_LENGTH] = random_bytes()?;
    let kek = derive_kek(
        &passphrase_bytes(new_passphrase),
        &passphrase_salt,
        &record.kdf_params,
    )?;
    let mut updated = record.clone();
    updated.wrapped_key_passphrase = Some(encrypt_bytes(
        &kek,
        data_key.as_bytes(),
        aad::WRAP_PASSPHRASE,
        random_bytes()?,
    )?);
    updated.passphrase_salt = Some(URL_SAFE_NO_PAD.encode(passphrase_salt));
    Ok(updated)
}

/// Crée l'enregistrement **version 2** du premier appareil (modèle
/// appairage, docs §12.12) : seule l'enveloppe phrase de secours subsiste
/// côté serveur, aucune phrase de passe. La clé de données vit sur les
/// appareils appairés.
pub fn create_key_record_without_passphrase(
    data_key: &DataKey,
    recovery_entropy: &[u8],
    params: &KdfParams,
) -> Result<KeyRecord, CryptoError> {
    let recovery_salt: [u8; SALT_LENGTH] = random_bytes()?;
    let recovery_kek = derive_kek(recovery_entropy, &recovery_salt, params)?;
    Ok(KeyRecord {
        version: 2,
        wrapped_key_passphrase: None,
        passphrase_salt: None,
        wrapped_key_recovery: encrypt_bytes(
            &recovery_kek,
            data_key.as_bytes(),
            aad::WRAP_RECOVERY,
            random_bytes()?,
        )?,
        recovery_salt: URL_SAFE_NO_PAD.encode(recovery_salt),
        kdf_params: params.clone(),
    })
}

/// Ré-enveloppe la clé de données avec une **nouvelle** phrase de secours
/// (régénération après récupération) : nouveau sel, enveloppe phrase de
/// passe éventuelle et version inchangées. L'ancienne phrase devient morte.
pub fn rewrap_with_recovery(
    record: &KeyRecord,
    data_key: &DataKey,
    new_recovery_entropy: &[u8],
) -> Result<KeyRecord, CryptoError> {
    check_record_version(record)?;
    let recovery_salt: [u8; SALT_LENGTH] = random_bytes()?;
    let kek = derive_kek(new_recovery_entropy, &recovery_salt, &record.kdf_params)?;
    let mut updated = record.clone();
    updated.wrapped_key_recovery = encrypt_bytes(
        &kek,
        data_key.as_bytes(),
        aad::WRAP_RECOVERY,
        random_bytes()?,
    )?;
    updated.recovery_salt = URL_SAFE_NO_PAD.encode(recovery_salt);
    Ok(updated)
}

// ---------------------------------------------------------------------------
// Phrase de secours (BIP39 français, 12 mots = 128 bits d'entropie)
// ---------------------------------------------------------------------------

/// Phrase de secours générée : les 12 mots à afficher une seule fois, et
/// l'entropie brute (entrée de dérivation de l'enveloppe de secours).
pub struct RecoveryPhrase {
    pub phrase: String,
    pub entropy: Zeroizing<[u8; RECOVERY_ENTROPY_LENGTH]>,
}

pub fn generate_recovery_phrase() -> Result<RecoveryPhrase, CryptoError> {
    let entropy: [u8; RECOVERY_ENTROPY_LENGTH] = random_bytes()?;
    let phrase = recovery_phrase_from_entropy(&entropy)?;
    Ok(RecoveryPhrase {
        phrase,
        entropy: Zeroizing::new(entropy),
    })
}

/// Phrase de secours correspondant à une entropie donnée (16 octets = 12
/// mots). La liste française et le checksum doivent donner exactement la
/// même phrase dans toute implémentation (vecteurs e2e-v1).
pub fn recovery_phrase_from_entropy(entropy: &[u8]) -> Result<String, CryptoError> {
    let mnemonic = bip39::Mnemonic::from_entropy_in(bip39::Language::French, entropy)
        .map_err(|_| CryptoError::InvalidFormat("entropie de secours invalide".to_string()))?;
    Ok(mnemonic.to_string())
}

/// Retrouve l'entropie d'une phrase de secours saisie par l'utilisateur.
/// Tolère casse et espaces multiples ; erreur si un mot est inconnu ou si le
/// checksum BIP39 ne correspond pas (faute de recopie). Même normalisation
/// que la PWA : NFKD, minuscules, espaces réduits.
pub fn recovery_entropy_from_phrase(
    phrase: &str,
) -> Result<Zeroizing<[u8; RECOVERY_ENTROPY_LENGTH]>, CryptoError> {
    let normalized = phrase
        .nfkd()
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mnemonic = bip39::Mnemonic::parse_in_normalized(bip39::Language::French, &normalized)
        .map_err(|_| {
            CryptoError::InvalidFormat(
                "phrase de secours invalide : vérifiez les 12 mots et leur ordre".to_string(),
            )
        })?;
    let (entropy, length) = mnemonic.to_entropy_array();
    if length != RECOVERY_ENTROPY_LENGTH {
        return Err(CryptoError::InvalidFormat(
            "phrase de secours invalide : 12 mots attendus".to_string(),
        ));
    }
    let mut out = [0u8; RECOVERY_ENTROPY_LENGTH];
    out.copy_from_slice(&entropy[..RECOVERY_ENTROPY_LENGTH]);
    Ok(Zeroizing::new(out))
}

// ---------------------------------------------------------------------------
// Chiffrement de contenu (titres)
// ---------------------------------------------------------------------------

/// Chiffre un texte (titre) avec la clé de données, IV aléatoire à chaque
/// appel.
pub fn encrypt_text(data_key: &DataKey, plaintext: &str, aad: &str) -> Result<String, CryptoError> {
    encrypt_bytes(
        data_key.as_bytes(),
        plaintext.as_bytes(),
        aad,
        random_bytes()?,
    )
}

/// Variante à IV imposé de [`encrypt_text`], pour les vecteurs e2e-v1
/// uniquement : un IV réutilisé avec la même clé casse AES-GCM.
#[doc(hidden)]
pub fn encrypt_text_with_iv(
    data_key: &DataKey,
    plaintext: &str,
    aad: &str,
    iv: [u8; IV_LENGTH],
) -> Result<String, CryptoError> {
    encrypt_bytes(data_key.as_bytes(), plaintext.as_bytes(), aad, iv)
}

/// Déchiffre un texte stocké au format `e1.…`.
/// `WrongSecret` si la clé ne convient pas (ou si le contenu est altéré).
pub fn decrypt_text(data_key: &DataKey, stored: &str, aad: &str) -> Result<String, CryptoError> {
    let bytes = decrypt_bytes(data_key.as_bytes(), stored, aad)?;
    String::from_utf8(bytes.to_vec())
        .map_err(|_| CryptoError::InvalidFormat("contenu déchiffré non UTF-8".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fast_params() -> KdfParams {
        // Paramètres allégés pour les tests unitaires ; les vecteurs e2e-v1
        // utilisent les paramètres de production.
        KdfParams {
            memory_kib: 8_192,
            iterations: 1,
            ..KdfParams::default()
        }
    }

    #[test]
    fn wrap_unwrap_round_trip_and_wrong_secret() {
        let key = generate_data_key().unwrap();
        let recovery = generate_recovery_phrase().unwrap();
        let record = create_key_record(
            &key,
            "phrase de passe éè",
            &*recovery.entropy,
            &fast_params(),
        )
        .unwrap();
        assert!(is_encrypted(
            record.wrapped_key_passphrase.as_deref().unwrap()
        ));
        let unlocked = unwrap_with_passphrase(&record, "phrase de passe éè").unwrap();
        // Même clé : elle déchiffre ce que l'originale a chiffré.
        let stored = encrypt_text(&key, "Titre secret", aad::REMINDER_TITLE).unwrap();
        assert_eq!(
            decrypt_text(&unlocked, &stored, aad::REMINDER_TITLE).unwrap(),
            "Titre secret"
        );
        // Forme décomposée (NFD) de la même phrase : NFKC la rend identique.
        let decomposed: String = "phrase de passe éè".nfkd().collect();
        assert!(unwrap_with_passphrase(&record, &decomposed).is_ok());
        assert_eq!(
            unwrap_with_passphrase(&record, "mauvaise phrase").unwrap_err(),
            CryptoError::WrongSecret
        );
        let by_recovery = unwrap_with_recovery(&record, &*recovery.entropy).unwrap();
        assert_eq!(
            decrypt_text(&by_recovery, &stored, aad::REMINDER_TITLE).unwrap(),
            "Titre secret"
        );
    }

    #[test]
    fn rewrap_keeps_recovery_envelope() {
        let key = generate_data_key().unwrap();
        let recovery = generate_recovery_phrase().unwrap();
        let record =
            create_key_record(&key, "ancienne", &*recovery.entropy, &fast_params()).unwrap();
        let updated = rewrap_with_passphrase(&record, &key, "nouvelle").unwrap();
        assert_eq!(updated.wrapped_key_recovery, record.wrapped_key_recovery);
        assert!(unwrap_with_passphrase(&updated, "ancienne").is_err());
        assert!(unwrap_with_passphrase(&updated, "nouvelle").is_ok());
        assert!(unwrap_with_recovery(&updated, &*recovery.entropy).is_ok());
    }

    #[test]
    fn recovery_phrase_round_trip_and_typo_detection() {
        let recovery = generate_recovery_phrase().unwrap();
        assert_eq!(recovery.phrase.split_whitespace().count(), 12);
        let entropy = recovery_entropy_from_phrase(&recovery.phrase).unwrap();
        assert_eq!(&*entropy, &*recovery.entropy);
        // Casse et espaces multiples tolérés.
        let messy = format!("  {}  ", recovery.phrase.to_uppercase().replace(' ', "  "));
        assert_eq!(
            &*recovery_entropy_from_phrase(&messy).unwrap(),
            &*recovery.entropy
        );
        assert!(recovery_entropy_from_phrase("pas une phrase de secours").is_err());
    }

    #[test]
    fn decrypt_rejects_plaintext_and_wrong_aad() {
        let key = generate_data_key().unwrap();
        assert!(matches!(
            decrypt_text(&key, "titre en clair", aad::REMINDER_TITLE),
            Err(CryptoError::InvalidFormat(_))
        ));
        let stored = encrypt_text(&key, "Titre", aad::REMINDER_TITLE).unwrap();
        assert_eq!(
            decrypt_text(&key, &stored, aad::AGENDA_TITLE).unwrap_err(),
            CryptoError::WrongSecret
        );
        assert!(!is_encrypted("titre en clair"));
    }

    #[test]
    fn hostile_kdf_params_are_refused() {
        let key = generate_data_key().unwrap();
        let recovery = generate_recovery_phrase().unwrap();
        let mut record =
            create_key_record(&key, "phrase", &*recovery.entropy, &fast_params()).unwrap();
        record.kdf_params.memory_kib = u32::MAX;
        assert!(matches!(
            unwrap_with_passphrase(&record, "phrase"),
            Err(CryptoError::InvalidParams(_))
        ));
        record.kdf_params = KdfParams {
            algo: "scrypt".to_string(),
            ..fast_params()
        };
        assert!(matches!(
            unwrap_with_passphrase(&record, "phrase"),
            Err(CryptoError::InvalidParams(_))
        ));
    }

    /// Vecteur inter-langages des préférences synchronisées
    /// (`companion/test-vectors/preferences-v1.json`, §12.13) : la
    /// sérialisation du payload (ordre des champs figé, `homeImageDim`
    /// sérialisé `0.35`) chiffrée sous l'AAD préférences doit reproduire le
    /// chiffré attendu à l'octet près, et le déchiffrement doit rendre le
    /// JSON exact. La struct locale miroir le payload du bureau
    /// (`services::sync::PreferencesPayload`) sans coupler la crate au
    /// modèle de configuration.
    #[test]
    fn preferences_vector_is_reproduced_byte_exact() {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload {
            v: u32,
            day_start_hour: u32,
            open_dashboard_on_launch: bool,
            locale: &'static str,
            week_starts_on: u32,
            appearance: Appearance,
            notifications: Notifications,
            end_of_day: EndOfDay,
            quotes: Quotes,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Appearance {
            theme: &'static str,
            accent_color: &'static str,
            home_image_mode: &'static str,
            home_image_query: Option<&'static str>,
            home_image_dim: f64,
            greeting_variants: bool,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Notifications {
            late_night_enabled: bool,
            late_night_after_hour: u32,
            due_reminders_enabled: bool,
            day_start_enabled: bool,
            day_start_hour: u32,
            events_enabled: bool,
            events_minutes_before: u32,
            reminders_enabled: bool,
            reminders_digest_hour: u32,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct EndOfDay {
            enabled: bool,
            propose_carry_over: bool,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Quotes {
            mode: &'static str,
            provider: &'static str,
            refresh_hour: u32,
            include_custom: bool,
        }

        let payload = Payload {
            v: 1,
            day_start_hour: 5,
            open_dashboard_on_launch: true,
            locale: "fr-FR",
            week_starts_on: 1,
            appearance: Appearance {
                theme: "dark",
                accent_color: "#75bde8",
                home_image_mode: "bundled",
                home_image_query: None,
                home_image_dim: 0.35,
                greeting_variants: true,
            },
            notifications: Notifications {
                late_night_enabled: true,
                late_night_after_hour: 23,
                due_reminders_enabled: true,
                day_start_enabled: false,
                day_start_hour: 8,
                events_enabled: true,
                events_minutes_before: 10,
                reminders_enabled: false,
                reminders_digest_hour: 18,
            },
            end_of_day: EndOfDay {
                enabled: true,
                propose_carry_over: false,
            },
            quotes: Quotes {
                mode: "bundled-only",
                provider: "none",
                refresh_hour: 4,
                include_custom: true,
            },
        };
        let plaintext = serde_json::to_string(&payload).unwrap();
        assert_eq!(
            plaintext,
            "{\"v\":1,\"dayStartHour\":5,\"openDashboardOnLaunch\":true,\"locale\":\"fr-FR\",\"weekStartsOn\":1,\"appearance\":{\"theme\":\"dark\",\"accentColor\":\"#75bde8\",\"homeImageMode\":\"bundled\",\"homeImageQuery\":null,\"homeImageDim\":0.35,\"greetingVariants\":true},\"notifications\":{\"lateNightEnabled\":true,\"lateNightAfterHour\":23,\"dueRemindersEnabled\":true,\"dayStartEnabled\":false,\"dayStartHour\":8,\"eventsEnabled\":true,\"eventsMinutesBefore\":10,\"remindersEnabled\":false,\"remindersDigestHour\":18},\"endOfDay\":{\"enabled\":true,\"proposeCarryOver\":false},\"quotes\":{\"mode\":\"bundled-only\",\"provider\":\"none\",\"refreshHour\":4,\"includeCustom\":true}}"
        );

        let mut key_bytes = [0u8; 32];
        for (index, byte) in key_bytes.iter_mut().enumerate() {
            *byte = index as u8;
        }
        let key = DataKey::from_bytes(key_bytes);
        let iv = [
            0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x5b,
        ];
        let expected = "e1.UFFSU1RVVldYWVpb6QVAVt5hlcQ410Q2uYDxoatAiJkAS68OBuaQvp4E9Ac5jeW8GULc2iW7kPC26tvtpVkDfAY_PgL8p4hhjfMm9EJHmsir3zUGR5KPXOonODf0svElzscqTpELPaR_Yu1oxMF4-CHehU1yQ1zQUERqP5Q7MzjlLGcwgaK6PsL7_vXsg6Q8N2oObKnmPGzurXU7QzJnz0it6BAdntHYjNQZkr9XiiWipPtc5FdzAAELvLU6D7zESY4OrL_kunlGaN49_6rCmLqmK4nbVNc6xx0_YKfafkxz95katAdxIEWtU-g94pLapy5YuoS56cEhh4aIk0JCigSjCP7yWYG4ot8Q1LA2yaLZoWUIBaSwKv8JR3diB9Dz3BWDjckHB9iUKE0NTfoirTXsN1C3Ab3j083YelRCld6TRdPs49VVl8ejZJN_hKNoChfBvgF6l2eQe7nNobcFPacszwYORgZRPO7atzH82C8TeRSZ_ecYtv76RhYUGyA8QdN5IVYcJl0lkj7H4lJ0DMfFlPmiT6QtzsdQbwadBleKA1AyKX-GfIHehpdVD4VgfxrD6vmO-jpRD9J23IC1Ieh212wLbRmjh-Hgcp4tXRzg87QC52oTr6xsDFIzsYz7xyXgCI8OojQQ3UTdvEDzMnLZSJOI7KrMIRCgxuDzQu92-mLNN0yLjJlZO0xErX3dAA0Ffi-WXnAKT5Cg2u-D_OFOkqmjXTknwp5Uv2hG0rQmgvshemSXDCMdLshAIpG6xj4PqleJ3OZuSWNtxPKyTrqSBX1BcJTFhOKnwcC5-vwgcb3Zrrzu_Mr9h1eTpyQixBmJn22_Usk";
        let stored = encrypt_text_with_iv(&key, &plaintext, aad::PREFERENCES, iv).unwrap();
        assert_eq!(stored, expected);
        assert_eq!(
            decrypt_text(&key, expected, aad::PREFERENCES).unwrap(),
            plaintext
        );
        // L'AAD sépare les usages : ce chiffré n'est pas un titre.
        assert_eq!(
            decrypt_text(&key, expected, aad::REMINDER_TITLE).unwrap_err(),
            CryptoError::WrongSecret
        );
    }
}
