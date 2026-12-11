//! Vecteurs inter-langages pairing-v1 : le bureau Rust doit reproduire à
//! l'octet près les sorties figées dans
//! `companion/test-vectors/pairing-v1.json` (générées par une implémentation
//! indépendante node:crypto, vérifiées côté PWA par
//! `companion/src/lib/pairing.vectors.test.ts`). Si un de ces tests casse,
//! le protocole a divergé : ne pas « corriger » les vecteurs, corriger le
//! code — les appareils déjà appairés suivent les vecteurs.

use dayali_crypto::pairing::{
    format_pairing_code, format_pairing_qr, open_pairing_payload, pairing_code_hash,
    pairing_derived_key, pairing_fingerprint, pairing_shared_secret, parse_pairing_qr,
    seal_data_key_for_pairing_with, PairingKeyPair, PairingQr,
};
use dayali_crypto::DataKey;
use serde_json::Value;

fn vectors() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../companion/test-vectors/pairing-v1.json"
    );
    let text = std::fs::read_to_string(path).expect("vecteurs pairing-v1 lisibles");
    serde_json::from_str(&text).expect("vecteurs pairing-v1 JSON valide")
}

fn hex_bytes(text: &str) -> Vec<u8> {
    assert_eq!(text.len() % 2, 0, "hex impair");
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("hex valide"))
        .collect()
}

fn hex_array<const N: usize>(text: &str) -> [u8; N] {
    hex_bytes(text).try_into().expect("longueur hex attendue")
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn str_at<'a>(value: &'a Value, path: &[&str]) -> &'a str {
    let mut current = value;
    for key in path {
        current = &current[key];
    }
    current.as_str().expect("chaîne attendue dans les vecteurs")
}

fn requester(v: &Value) -> PairingKeyPair {
    PairingKeyPair::from_private_bytes(hex_array(str_at(v, &["inputs", "requesterPrivateKeyHex"])))
        .unwrap()
}

fn approver(v: &Value) -> PairingKeyPair {
    PairingKeyPair::from_private_bytes(hex_array(str_at(v, &["inputs", "approverPrivateKeyHex"])))
        .unwrap()
}

#[test]
fn public_keys_match_vectors() {
    let v = vectors();
    assert_eq!(
        requester(&v).public_key_b64(),
        str_at(&v, &["expected", "requesterPublicKeyB64"])
    );
    assert_eq!(
        approver(&v).public_key_b64(),
        str_at(&v, &["expected", "approverPublicKeyB64"])
    );
}

#[test]
fn shared_secret_and_hkdf_match_vectors() {
    let v = vectors();
    let session_id = str_at(&v, &["inputs", "sessionId"]);
    // Secret partagé exact, des deux côtés (ECDH symétrique).
    let from_approver = pairing_shared_secret(
        &approver(&v),
        str_at(&v, &["expected", "requesterPublicKeyB64"]),
    )
    .unwrap();
    assert_eq!(
        to_hex(from_approver.as_slice()),
        str_at(&v, &["expected", "sharedSecretHex"])
    );
    let from_requester = pairing_shared_secret(
        &requester(&v),
        str_at(&v, &["expected", "approverPublicKeyB64"]),
    )
    .unwrap();
    assert_eq!(
        to_hex(from_requester.as_slice()),
        str_at(&v, &["expected", "sharedSecretHex"])
    );
    let derived = pairing_derived_key(
        &approver(&v),
        str_at(&v, &["expected", "requesterPublicKeyB64"]),
        session_id,
    )
    .unwrap();
    assert_eq!(
        to_hex(derived.as_slice()),
        str_at(&v, &["expected", "derivedKeyHex"])
    );
}

#[test]
fn sealed_payload_matches_vectors_and_opens() {
    let v = vectors();
    let session_id = str_at(&v, &["inputs", "sessionId"]);
    let user_id = str_at(&v, &["inputs", "userId"]);
    let data_key = DataKey::from_bytes(hex_array(str_at(&v, &["inputs", "dataKeyHex"])));
    let sealed = seal_data_key_for_pairing_with(
        &approver(&v),
        &data_key,
        str_at(&v, &["expected", "requesterPublicKeyB64"]),
        session_id,
        user_id,
        hex_array(str_at(&v, &["inputs", "ivHex"])),
    )
    .unwrap();
    assert_eq!(sealed.payload, str_at(&v, &["expected", "payload"]));
    assert_eq!(
        sealed.public_key_b64,
        str_at(&v, &["expected", "approverPublicKeyB64"])
    );

    // Ouverture du payload figé par le demandeur : même clé de données,
    // prouvée en re-scellant déterministiquement vers l'approbateur et en
    // comparant au payload attendu (DataKey n'expose pas ses octets).
    let opened = open_pairing_payload(
        &requester(&v),
        str_at(&v, &["expected", "approverPublicKeyB64"]),
        str_at(&v, &["expected", "payload"]),
        session_id,
        user_id,
    )
    .unwrap();
    let resealed = seal_data_key_for_pairing_with(
        &approver(&v),
        &opened,
        str_at(&v, &["expected", "requesterPublicKeyB64"]),
        session_id,
        user_id,
        hex_array(str_at(&v, &["inputs", "ivHex"])),
    )
    .unwrap();
    assert_eq!(resealed.payload, str_at(&v, &["expected", "payload"]));
}

#[test]
fn code_fingerprints_and_qr_match_vectors() {
    let v = vectors();
    let code = str_at(&v, &["inputs", "code"]);
    assert_eq!(
        format_pairing_code(code).unwrap(),
        str_at(&v, &["expected", "codeDisplay"])
    );
    assert_eq!(
        pairing_code_hash(code).unwrap(),
        str_at(&v, &["expected", "codeHash"])
    );
    assert_eq!(
        pairing_code_hash(str_at(&v, &["expected", "codeDisplay"])).unwrap(),
        str_at(&v, &["expected", "codeHash"])
    );
    assert_eq!(
        pairing_fingerprint(str_at(&v, &["expected", "requesterPublicKeyB64"])).unwrap(),
        str_at(&v, &["expected", "requesterFingerprint"])
    );
    assert_eq!(
        pairing_fingerprint(str_at(&v, &["expected", "approverPublicKeyB64"])).unwrap(),
        str_at(&v, &["expected", "approverFingerprint"])
    );

    let qr = PairingQr {
        session_id: str_at(&v, &["inputs", "sessionId"]).to_string(),
        code: code.to_string(),
        public_key_b64: str_at(&v, &["expected", "requesterPublicKeyB64"]).to_string(),
    };
    assert_eq!(
        format_pairing_qr(&qr).unwrap(),
        str_at(&v, &["expected", "qr"])
    );
    assert_eq!(
        parse_pairing_qr(str_at(&v, &["expected", "qr"])).unwrap(),
        qr
    );
}
