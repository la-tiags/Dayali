//! Appairage d'appareil DayaliCompagnon — crypto du protocole p1, côté
//! bureau (Rust).
//!
//! Miroir de `companion/src/lib/pairing-crypto.ts` : même protocole figé,
//! mêmes formats. Le contrat inter-langages est
//! `companion/test-vectors/pairing-v1.json` (générés par une implémentation
//! indépendante node:crypto) : cette crate doit reproduire chaque vecteur à
//! l'octet près (`tests/pairing_vectors.rs`) avant de toucher à de vraies
//! données.
//!
//! Refonte du modèle de clés (décision Tiago, 2026-12-11) : la phrase de
//! passe disparaît. Un nouvel appareil (demandeur) génère une paire
//! éphémère, affiche un QR (ou un code court à saisir) ; un appareil déjà
//! déverrouillé (approbateur) scelle la clé de données pour la clé publique
//! du demandeur et dépose le payload chiffré côté serveur (table
//! `pairing_sessions`, migration 0003). Le serveur ne voit jamais la clé de
//! données en clair, ni le code court (seul son hash y est stocké). La
//! phrase de secours 12 mots reste le filet si tous les appareils sont
//! perdus (enveloppe inchangée, voir la racine de la crate).
//!
//! Protocole figé :
//! - **ECDH P-256.** Choix contre X25519 : WebCrypto prend P-256 en charge
//!   dans tous les navigateurs réels (Firefox et Safari compris), alors que
//!   X25519 y est encore partiel ; le bureau suit la même courbe pour
//!   interopérer. Clé publique = point non compressé de 65 octets
//!   (0x04 || X || Y), encodée base64url sans padding.
//! - Secret partagé = coordonnée X du point partagé (32 octets, secret brut
//!   ECDH de p256 — même valeur que `deriveBits` 256 bits côté WebCrypto).
//! - HKDF-SHA256 : ikm = secret partagé, salt = UTF-8(sessionId),
//!   info = UTF-8("dayali-companion:pairing:v1"), sortie 32 octets.
//! - Payload = "p1." + base64url(iv 12 octets || ciphertext || étiquette
//!   GCM), AES-256-GCM, clair = clé de données (32 octets), AAD =
//!   UTF-8("dayali-companion:pairing-payload:v1:" + sessionId + ":" +
//!   userId). L'AAD lie le payload à la session et au compte : un payload
//!   rejoué dans une autre session ou pour un autre utilisateur ne se
//!   déchiffre pas.
//! - Code court : 8 caractères Crockford, affiché XXXX-XXXX ; seul
//!   SHA256(code normalisé) en hex minuscule part côté serveur.
//! - Empreinte de confirmation : SHA256(clé publique), 4 premiers octets en
//!   hex majuscule XXXX-XXXX — à comparer entre les deux écrans avant
//!   d'approuver (c'est elle qui détecte un serveur qui substituerait sa
//!   propre clé publique à celle du demandeur).
//! - Chaîne QR : "dayali-pair:v1:<sessionId>:<code8 normalisé>:<clé
//!   publique du demandeur en base64url>".
//!
//! Sens du scellement : l'approbateur génère **sa propre** paire éphémère
//! pour sceller ; [`seal_data_key_for_pairing`] renvoie donc, avec le
//! payload, la clé publique éphémère de l'approbateur. Le demandeur en a
//! besoin pour ouvrir le payload ([`open_pairing_payload`]). Côté serveur,
//! une seule colonne `public_key` : elle porte la clé du demandeur tant que
//! la session est `pending`, puis celle de l'approbateur une fois
//! `approved` (le demandeur n'a plus besoin de la sienne côté serveur, il
//! détient la clé privée).
//!
//! Erreurs : réutilise [`CryptoError`] sans nouvelle variante (les `match`
//! exhaustifs existants côté bureau ne doivent pas casser) ; un payload
//! refusé est un `InvalidFormat` au message explicite, jamais un
//! `WrongSecret` (dont le libellé parle de phrase de passe).
//!
//! Secrets : secret partagé et clé dérivée en `Zeroizing`, effacés dès
//! l'usage ; la clé privée éphémère vit dans `p256::SecretKey` (effacée à
//! la destruction par la crate) et n'est jamais affichée (`Debug` masqué).

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hkdf::Hkdf;
use p256::ecdh::diffie_hellman;
use p256::elliptic_curve::sec1::ToEncodedPoint as _;
use p256::{PublicKey, SecretKey};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::{random_bytes, CryptoError, DataKey, DATA_KEY_LENGTH, IV_LENGTH};

const PAYLOAD_PREFIX: &str = "p1.";
const QR_PREFIX: &str = "dayali-pair:v1";
const HKDF_INFO: &[u8] = b"dayali-companion:pairing:v1";
const PUBLIC_KEY_LENGTH: usize = 65;
const TAG_LENGTH: usize = 16;
const CODE_LENGTH: usize = 8;
const CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Paire éphémère d'appairage. La clé privée ne sort jamais de ce type :
/// aucun accesseur, `Debug` masqué, effacée à la destruction.
pub struct PairingKeyPair {
    secret: SecretKey,
}

impl std::fmt::Debug for PairingKeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PairingKeyPair(•••)")
    }
}

impl PairingKeyPair {
    /// Clé publique éphémère : point non compressé 65 octets, base64url
    /// sans padding (87 caractères).
    pub fn public_key_b64(&self) -> String {
        let point = self.secret.public_key().to_encoded_point(false);
        URL_SAFE_NO_PAD.encode(point.as_bytes())
    }

    /// Reconstruit une paire depuis un scalaire privé fixe.
    /// **Réservé aux vecteurs de test** (pairing-v1.json) : en production,
    /// la paire naît de [`generate_pairing_key_pair`] et la clé privée
    /// n'existe jamais en octets hors de ce type.
    #[doc(hidden)]
    pub fn from_private_bytes(bytes: [u8; 32]) -> Result<Self, CryptoError> {
        let bytes = Zeroizing::new(bytes);
        let secret = SecretKey::from_slice(bytes.as_slice()).map_err(|_| {
            CryptoError::InvalidFormat("clé privée d'appairage de test invalide".to_string())
        })?;
        Ok(Self { secret })
    }
}

/// Résultat du scellement côté approbateur : à déposer côté serveur.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedPairing {
    /// "p1." + base64url(iv || ciphertext || étiquette GCM).
    pub payload: String,
    /// Clé publique éphémère de l'approbateur (le demandeur en a besoin
    /// pour ouvrir le payload).
    pub public_key_b64: String,
}

/// Contenu décodé d'une chaîne QR d'appairage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingQr {
    pub session_id: String,
    /// Code court normalisé (8 caractères Crockford, sans tiret).
    pub code: String,
    /// Clé publique du demandeur, base64url sans padding.
    pub public_key_b64: String,
}

fn invalid(message: impl Into<String>) -> CryptoError {
    CryptoError::InvalidFormat(message.into())
}

/// Validation UUID stricte (session et utilisateur sont des UUID côté
/// serveur) : 8-4-4-4-12 hexadécimal, sans accolades.
fn checked_uuid<'a>(value: &'a str, what: &str) -> Result<&'a str, CryptoError> {
    let bytes = value.as_bytes();
    let ok = bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        });
    if ok {
        Ok(value)
    } else {
        Err(invalid(format!("{what} invalide : UUID attendu")))
    }
}

/// Décodage base64url strict : alphabet exact, pas de padding, forme
/// canonique (les bits de bourrage du dernier caractère doivent être nuls,
/// sinon deux chaînes différentes désigneraient les mêmes octets).
fn base64url_decode_strict(text: &str, what: &str) -> Result<Vec<u8>, CryptoError> {
    if text.is_empty()
        || text.len() % 4 == 1
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(invalid(format!(
            "{what} invalide : base64url sans padding attendu"
        )));
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(text)
        .map_err(|_| invalid(format!("{what} invalide : base64url illisible")))?;
    if URL_SAFE_NO_PAD.encode(&bytes) != text {
        return Err(invalid(format!(
            "{what} invalide : base64url non canonique"
        )));
    }
    Ok(bytes)
}

/// Octets d'une clé publique éphémère validée (65 octets, préfixe 0x04).
fn public_key_bytes(public_key_b64: &str) -> Result<Vec<u8>, CryptoError> {
    let bytes = base64url_decode_strict(public_key_b64, "clé publique d'appairage")?;
    if bytes.len() != PUBLIC_KEY_LENGTH || bytes[0] != 0x04 {
        return Err(invalid(
            "clé publique d'appairage invalide : point P-256 non compressé de 65 octets attendu",
        ));
    }
    Ok(bytes)
}

/// Importe et valide la clé publique de l'autre appareil (point sur la
/// courbe vérifié par p256).
fn import_public_key(public_key_b64: &str) -> Result<PublicKey, CryptoError> {
    let bytes = public_key_bytes(public_key_b64)?;
    PublicKey::from_sec1_bytes(&bytes)
        .map_err(|_| invalid("clé publique d'appairage invalide : point hors courbe P-256"))
}

// ---------------------------------------------------------------------------
// Paire éphémère ECDH P-256
// ---------------------------------------------------------------------------

/// Génère la paire éphémère d'appairage. Scalaire tiré du générateur
/// système (getrandom, comme le reste de la crate) avec rejet hors
/// [1, ordre-1] — probabilité négligeable, boucle par correction.
pub fn generate_pairing_key_pair() -> Result<PairingKeyPair, CryptoError> {
    loop {
        let bytes = Zeroizing::new(random_bytes::<32>()?);
        if let Ok(secret) = SecretKey::from_slice(bytes.as_slice()) {
            return Ok(PairingKeyPair { secret });
        }
    }
}

// ---------------------------------------------------------------------------
// Dérivation : ECDH (coordonnée X) puis HKDF-SHA256
// ---------------------------------------------------------------------------

fn shared_secret(
    key_pair: &PairingKeyPair,
    peer_public_key_b64: &str,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let peer = import_public_key(peer_public_key_b64)?;
    let shared = diffie_hellman(key_pair.secret.to_nonzero_scalar(), peer.as_affine());
    let raw = shared.raw_secret_bytes();
    let mut secret = Zeroizing::new([0u8; 32]);
    secret.copy_from_slice(raw.as_slice());
    Ok(secret)
}

fn derived_key(
    key_pair: &PairingKeyPair,
    peer_public_key_b64: &str,
    session_id: &str,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let secret = shared_secret(key_pair, peer_public_key_b64)?;
    let hkdf = Hkdf::<Sha256>::new(Some(session_id.as_bytes()), secret.as_slice());
    let mut key = Zeroizing::new([0u8; 32]);
    hkdf.expand(HKDF_INFO, key.as_mut_slice())
        .map_err(|_| invalid("dérivation HKDF d'appairage impossible"))?;
    Ok(key)
}

/// Secret partagé ECDH brut. **Réservé aux vecteurs de test** : en
/// production, passer par [`seal_data_key_for_pairing`] /
/// [`open_pairing_payload`], qui n'exposent aucun secret intermédiaire.
#[doc(hidden)]
pub fn pairing_shared_secret(
    key_pair: &PairingKeyPair,
    peer_public_key_b64: &str,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    shared_secret(key_pair, peer_public_key_b64)
}

/// Clé AES dérivée par HKDF, en octets. **Réservé aux vecteurs de test**
/// (voir ci-dessus).
#[doc(hidden)]
pub fn pairing_derived_key(
    key_pair: &PairingKeyPair,
    peer_public_key_b64: &str,
    session_id: &str,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    derived_key(
        key_pair,
        peer_public_key_b64,
        checked_uuid(session_id, "session d'appairage")?,
    )
}

fn payload_aad(session_id: &str, user_id: &str) -> String {
    format!("dayali-companion:pairing-payload:v1:{session_id}:{user_id}")
}

// ---------------------------------------------------------------------------
// Sceller / ouvrir la clé de données
// ---------------------------------------------------------------------------

/// Scelle la clé de données pour l'appareil demandeur (côté approbateur,
/// déjà déverrouillé), avec une paire éphémère d'approbateur fraîche.
/// Renvoie le payload à stocker et la clé publique éphémère de
/// l'approbateur, que le demandeur doit recevoir pour ouvrir le payload
/// (voir l'en-tête du module pour la colonne serveur unique).
pub fn seal_data_key_for_pairing(
    data_key: &DataKey,
    peer_public_key_b64: &str,
    session_id: &str,
    user_id: &str,
) -> Result<SealedPairing, CryptoError> {
    let key_pair = generate_pairing_key_pair()?;
    seal_data_key_for_pairing_with(
        &key_pair,
        data_key,
        peer_public_key_b64,
        session_id,
        user_id,
        random_bytes()?,
    )
}

/// Variante à paire et IV imposés de [`seal_data_key_for_pairing`], pour
/// les vecteurs pairing-v1 uniquement : en production, une paire par
/// appairage, jamais réutilisée, et un IV aléatoire (un IV réutilisé avec
/// la même clé casse AES-GCM).
#[doc(hidden)]
pub fn seal_data_key_for_pairing_with(
    key_pair: &PairingKeyPair,
    data_key: &DataKey,
    peer_public_key_b64: &str,
    session_id: &str,
    user_id: &str,
    iv: [u8; IV_LENGTH],
) -> Result<SealedPairing, CryptoError> {
    let session_id = checked_uuid(session_id, "session d'appairage")?;
    let user_id = checked_uuid(user_id, "utilisateur")?;
    let key = derived_key(key_pair, peer_public_key_b64, session_id)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| invalid("clé AES d'appairage invalide"))?;
    let ciphertext = cipher
        .encrypt(
            &Nonce::from(iv),
            Payload {
                msg: data_key.as_bytes().as_slice(),
                aad: payload_aad(session_id, user_id).as_bytes(),
            },
        )
        .map_err(|_| invalid("chiffrement du payload d'appairage impossible"))?;
    let mut packed = Vec::with_capacity(IV_LENGTH + ciphertext.len());
    packed.extend_from_slice(&iv);
    packed.extend_from_slice(&ciphertext);
    Ok(SealedPairing {
        payload: format!("{PAYLOAD_PREFIX}{}", URL_SAFE_NO_PAD.encode(packed)),
        public_key_b64: key_pair.public_key_b64(),
    })
}

/// Ouvre le payload d'appairage (côté demandeur) et renvoie la clé de
/// données. Refuse tout payload altéré, ou scellé pour une autre session /
/// un autre utilisateur (authentification GCM + AAD).
pub fn open_pairing_payload(
    key_pair: &PairingKeyPair,
    peer_public_key_b64: &str,
    payload: &str,
    session_id: &str,
    user_id: &str,
) -> Result<DataKey, CryptoError> {
    let session_id = checked_uuid(session_id, "session d'appairage")?;
    let user_id = checked_uuid(user_id, "utilisateur")?;
    let encoded = payload
        .strip_prefix(PAYLOAD_PREFIX)
        .ok_or_else(|| invalid("payload d'appairage invalide : préfixe « p1. » absent"))?;
    let packed = base64url_decode_strict(encoded, "payload d'appairage")?;
    if packed.len() != IV_LENGTH + DATA_KEY_LENGTH + TAG_LENGTH {
        return Err(invalid(
            "payload d'appairage invalide : longueur inattendue",
        ));
    }
    let (iv, ciphertext) = packed.split_at(IV_LENGTH);
    let key = derived_key(key_pair, peer_public_key_b64, session_id)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| invalid("clé AES d'appairage invalide"))?;
    let plaintext = cipher
        .decrypt(
            &Nonce::try_from(iv).map_err(|_| invalid("IV d'appairage invalide"))?,
            Payload {
                msg: ciphertext,
                aad: payload_aad(session_id, user_id).as_bytes(),
            },
        )
        .map_err(|_| {
            invalid(
                "payload d'appairage refusé : altéré, ou scellé pour une autre session \
                 ou un autre compte",
            )
        })?;
    let plaintext = Zeroizing::new(plaintext);
    let bytes: [u8; DATA_KEY_LENGTH] = plaintext
        .as_slice()
        .try_into()
        .map_err(|_| invalid("payload d'appairage refusé : clé de longueur inattendue"))?;
    Ok(DataKey::from_bytes(bytes))
}

// ---------------------------------------------------------------------------
// Code court (alternative manuelle au QR)
// ---------------------------------------------------------------------------

/// Génère un code court, forme d'affichage XXXX-XXXX. 8 caractères
/// Crockford = 40 bits ; chaque octet aléatoire modulo 32 est sans biais
/// (256 est multiple de 32). Le code ne part jamais côté serveur : seul son
/// hash y est stocké (voir [`pairing_code_hash`]), et la session expire
/// vite.
pub fn generate_pairing_code() -> Result<String, CryptoError> {
    let bytes = random_bytes::<CODE_LENGTH>()?;
    let code: String = bytes
        .iter()
        .map(|byte| CODE_ALPHABET[(byte % 32) as usize] as char)
        .collect();
    format_pairing_code(&code)
}

/// Normalise un code saisi : majuscules, tirets et espaces retirés. Aucune
/// substitution tolérante (O→0, I/L→1) : l'alphabet Crockford exclut ces
/// lettres justement pour éviter l'ambiguïté, et une substitution
/// silencieuse masquerait une faute de frappe. Erreur si le résultat n'est
/// pas exactement 8 caractères de l'alphabet.
pub fn normalize_pairing_code(input: &str) -> Result<String, CryptoError> {
    let normalized: String = input
        .chars()
        .filter(|char| *char != '-' && *char != ' ')
        .flat_map(|char| char.to_uppercase())
        .collect();
    if normalized.len() != CODE_LENGTH
        || !normalized.bytes().all(|byte| CODE_ALPHABET.contains(&byte))
    {
        return Err(invalid(
            "code d'appairage invalide : 8 caractères attendus \
             (lettres et chiffres, sans I, L, O, U)",
        ));
    }
    Ok(normalized)
}

/// Forme d'affichage XXXX-XXXX d'un code (normalisé d'abord).
pub fn format_pairing_code(code: &str) -> Result<String, CryptoError> {
    let normalized = normalize_pairing_code(code)?;
    Ok(format!("{}-{}", &normalized[..4], &normalized[4..]))
}

/// Hash du code stocké côté serveur : hex minuscule de
/// SHA256(UTF-8(code normalisé)). Accepte la forme affichée ou normalisée.
pub fn pairing_code_hash(code: &str) -> Result<String, CryptoError> {
    let normalized = normalize_pairing_code(code)?;
    let digest = Sha256::digest(normalized.as_bytes());
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

// ---------------------------------------------------------------------------
// Empreinte de confirmation
// ---------------------------------------------------------------------------

/// Empreinte d'une clé publique éphémère : 4 premiers octets de son
/// SHA-256, hex majuscule XXXX-XXXX. À afficher sur les deux appareils et à
/// comparer avant d'approuver.
pub fn pairing_fingerprint(public_key_b64: &str) -> Result<String, CryptoError> {
    let bytes = public_key_bytes(public_key_b64)?;
    let digest = Sha256::digest(&bytes);
    let hex: String = digest[..4]
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect();
    Ok(format!("{}-{}", &hex[..4], &hex[4..]))
}

// ---------------------------------------------------------------------------
// Chaîne QR
// ---------------------------------------------------------------------------

/// Chaîne QR du demandeur :
/// "dayali-pair:v1:<sessionId>:<code8>:<clé publique>".
pub fn format_pairing_qr(qr: &PairingQr) -> Result<String, CryptoError> {
    let session_id = checked_uuid(&qr.session_id, "session d'appairage")?;
    let code = normalize_pairing_code(&qr.code)?;
    public_key_bytes(&qr.public_key_b64)?;
    Ok(format!(
        "{QR_PREFIX}:{session_id}:{code}:{}",
        qr.public_key_b64
    ))
}

/// Analyse stricte d'une chaîne QR scannée : préfixe et version exacts,
/// session UUID, code déjà normalisé (8 caractères Crockford majuscules,
/// sans tiret), clé publique canonique de 65 octets. Tout écart est refusé
/// plutôt que deviné — un QR d'un autre protocole ou d'une version future
/// ne doit pas être interprété de travers.
pub fn parse_pairing_qr(text: &str) -> Result<PairingQr, CryptoError> {
    let parts: Vec<&str> = text.trim().split(':').collect();
    if parts.len() != 5 || format!("{}:{}", parts[0], parts[1]) != QR_PREFIX {
        return Err(invalid(
            "QR d'appairage invalide : format « dayali-pair:v1:… » attendu",
        ));
    }
    let session_id = checked_uuid(parts[2], "session d'appairage")?.to_string();
    let code = parts[3];
    if normalize_pairing_code(code)? != code {
        return Err(invalid("QR d'appairage invalide : code non normalisé"));
    }
    public_key_bytes(parts[4])?;
    Ok(PairingQr {
        session_id,
        code: code.to_string(),
        public_key_b64: parts[4].to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generate_data_key;

    const SESSION_ID: &str = "3f6b2a90-4c1d-4e5f-8a9b-0c1d2e3f4a5b";
    const OTHER_SESSION_ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const USER_ID: &str = "7a8b9c0d-1e2f-43a4-b5c6-d7e8f90a1b2c";
    const OTHER_USER_ID: &str = "11111111-2222-4333-8444-555555555555";

    #[test]
    fn seal_open_round_trip() {
        let requester = generate_pairing_key_pair().unwrap();
        let data_key = generate_data_key().unwrap();
        let sealed =
            seal_data_key_for_pairing(&data_key, &requester.public_key_b64(), SESSION_ID, USER_ID)
                .unwrap();
        assert!(sealed.payload.starts_with("p1."));
        assert_eq!(sealed.payload.len(), 3 + 80);
        assert_eq!(sealed.public_key_b64.len(), 87);
        let opened = open_pairing_payload(
            &requester,
            &sealed.public_key_b64,
            &sealed.payload,
            SESSION_ID,
            USER_ID,
        )
        .unwrap();
        assert_eq!(opened.as_bytes(), data_key.as_bytes());
    }

    #[test]
    fn wrong_session_user_tampered_and_stranger_are_refused() {
        let requester = generate_pairing_key_pair().unwrap();
        let data_key = generate_data_key().unwrap();
        let sealed =
            seal_data_key_for_pairing(&data_key, &requester.public_key_b64(), SESSION_ID, USER_ID)
                .unwrap();
        assert!(open_pairing_payload(
            &requester,
            &sealed.public_key_b64,
            &sealed.payload,
            OTHER_SESSION_ID,
            USER_ID
        )
        .is_err());
        assert!(open_pairing_payload(
            &requester,
            &sealed.public_key_b64,
            &sealed.payload,
            SESSION_ID,
            OTHER_USER_ID
        )
        .is_err());
        // Un caractère du corps modifié (milieu, pour rester canonique).
        let mut tampered = sealed.payload.clone().into_bytes();
        tampered[13] = if tampered[13] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).unwrap();
        assert!(open_pairing_payload(
            &requester,
            &sealed.public_key_b64,
            &tampered,
            SESSION_ID,
            USER_ID
        )
        .is_err());
        let stranger = generate_pairing_key_pair().unwrap();
        assert!(open_pairing_payload(
            &stranger,
            &sealed.public_key_b64,
            &sealed.payload,
            SESSION_ID,
            USER_ID
        )
        .is_err());
        // Formats invalides.
        assert!(open_pairing_payload(
            &requester,
            &sealed.public_key_b64,
            &sealed.payload[3..],
            SESSION_ID,
            USER_ID
        )
        .is_err());
        assert!(
            open_pairing_payload(&requester, "AAAA", &sealed.payload, SESSION_ID, USER_ID).is_err()
        );
        assert!(seal_data_key_for_pairing(
            &data_key,
            &requester.public_key_b64(),
            "pas-un-uuid",
            USER_ID
        )
        .is_err());
    }

    #[test]
    fn short_code_generation_normalization_and_hash() {
        for _ in 0..50 {
            let code = generate_pairing_code().unwrap();
            assert_eq!(code.len(), 9);
            assert_eq!(code.as_bytes()[4], b'-');
            assert_eq!(normalize_pairing_code(&code).unwrap().len(), 8);
        }
        assert_eq!(normalize_pairing_code("7k3m-9qx2").unwrap(), "7K3M9QX2");
        assert_eq!(normalize_pairing_code(" 7K3M 9QX2 ").unwrap(), "7K3M9QX2");
        assert_eq!(format_pairing_code("7k3m9qx2").unwrap(), "7K3M-9QX2");
        for bad in ["7K3M9QX", "7K3M9QX22", "7K3M9QXU", "7K3M9QXO", ""] {
            assert!(normalize_pairing_code(bad).is_err(), "{bad}");
        }
        let hash = pairing_code_hash("7K3M-9QX2").unwrap();
        assert_eq!(hash.len(), 64);
        assert!(hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()));
        assert_eq!(pairing_code_hash("7k3m9qx2").unwrap(), hash);
        assert_ne!(pairing_code_hash("7K3M-9QX3").unwrap(), hash);
    }

    #[test]
    fn fingerprint_and_qr() {
        let requester = generate_pairing_key_pair().unwrap();
        let other = generate_pairing_key_pair().unwrap();
        let fingerprint = pairing_fingerprint(&requester.public_key_b64()).unwrap();
        assert_eq!(fingerprint.len(), 9);
        assert_eq!(fingerprint.as_bytes()[4], b'-');
        assert_ne!(
            pairing_fingerprint(&other.public_key_b64()).unwrap(),
            fingerprint
        );
        assert!(pairing_fingerprint("AAAA").is_err());

        let qr = PairingQr {
            session_id: SESSION_ID.to_string(),
            code: "7k3m-9qx2".to_string(),
            public_key_b64: requester.public_key_b64(),
        };
        let text = format_pairing_qr(&qr).unwrap();
        assert_eq!(
            text,
            format!(
                "dayali-pair:v1:{SESSION_ID}:7K3M9QX2:{}",
                requester.public_key_b64()
            )
        );
        assert_eq!(
            parse_pairing_qr(&text).unwrap(),
            PairingQr {
                code: "7K3M9QX2".to_string(),
                ..qr
            }
        );
        for bad in [
            text.replace("dayali-pair:v1", "dayali-pair:v2"),
            text.replace(SESSION_ID, "pas-un-uuid"),
            text.replace("7K3M9QX2", "7k3m9qx2"),
            text.replace(&requester.public_key_b64(), "AAAA"),
            format!("{text}:extra"),
            String::new(),
        ] {
            assert!(parse_pairing_qr(&bad).is_err(), "{bad}");
        }
    }
}
