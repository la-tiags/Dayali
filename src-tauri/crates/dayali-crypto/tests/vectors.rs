//! Vecteurs inter-langages e2e-v1 : le bureau Rust doit reproduire à l'octet
//! près les sorties figées dans `companion/test-vectors/e2e-v1.json`
//! (générées par une implémentation indépendante, vérifiées côté PWA par
//! `companion/src/lib/crypto.vectors.test.ts`). Si un de ces tests casse, le
//! format a divergé : ne pas « corriger » les vecteurs, corriger le code —
//! les données déjà stockées suivent les vecteurs.

use dayali_crypto::{
    aad, create_key_record_deterministic, decrypt_text, derive_kek, encrypt_text_with_iv,
    passphrase_bytes, recovery_entropy_from_phrase, recovery_phrase_from_entropy,
    unwrap_with_passphrase, unwrap_with_recovery, DataKey, DeterministicOptions, KdfParams,
    KeyRecord,
};
use serde_json::Value;

fn vectors() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../companion/test-vectors/e2e-v1.json"
    );
    let text = std::fs::read_to_string(path).expect("vecteurs e2e-v1 lisibles");
    serde_json::from_str(&text).expect("vecteurs e2e-v1 JSON valide")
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

fn params(vectors: &Value) -> KdfParams {
    serde_json::from_value(vectors["inputs"]["kdfParams"].clone()).unwrap()
}

fn data_key(vectors: &Value) -> DataKey {
    DataKey::from_bytes(hex_array(vectors["inputs"]["dataKeyHex"].as_str().unwrap()))
}

#[test]
fn passphrase_normalization_bytes() {
    let v = vectors();
    let passphrase = v["inputs"]["passphrase"].as_str().unwrap();
    assert_eq!(
        to_hex(&passphrase_bytes(passphrase)),
        v["expected"]["passphraseBytesHex"].as_str().unwrap()
    );
    // Même phrase en forme décomposée (NFD) : NFKC donne les mêmes octets.
    // é = e + accent aigu combinant, è = e + accent grave combinant.
    let decomposed = "phrase de passe de test e\u{301}e\u{300} \u{2014} vecteurs";
    assert_eq!(
        to_hex(&passphrase_bytes(decomposed)),
        v["expected"]["passphraseBytesHex"].as_str().unwrap()
    );
}

#[test]
fn argon2id_keks() {
    let v = vectors();
    let params = params(&v);
    let passphrase_kek = derive_kek(
        &passphrase_bytes(v["inputs"]["passphrase"].as_str().unwrap()),
        &hex_bytes(v["inputs"]["passphraseSaltHex"].as_str().unwrap()),
        &params,
    )
    .unwrap();
    assert_eq!(
        to_hex(&*passphrase_kek),
        v["expected"]["kekPassphraseHex"].as_str().unwrap()
    );
    let recovery_kek = derive_kek(
        &hex_bytes(v["inputs"]["recoveryEntropyHex"].as_str().unwrap()),
        &hex_bytes(v["inputs"]["recoverySaltHex"].as_str().unwrap()),
        &params,
    )
    .unwrap();
    assert_eq!(
        to_hex(&*recovery_kek),
        v["expected"]["kekRecoveryHex"].as_str().unwrap()
    );
}

#[test]
fn recovery_phrase_french() {
    let v = vectors();
    let entropy = hex_bytes(v["inputs"]["recoveryEntropyHex"].as_str().unwrap());
    let phrase = recovery_phrase_from_entropy(&entropy).unwrap();
    assert_eq!(phrase, v["expected"]["recoveryPhrase"].as_str().unwrap());
    // Et le retour phrase → entropie, checksum compris.
    let back = recovery_entropy_from_phrase(&phrase).unwrap();
    assert_eq!(&*back, entropy.as_slice());
}

#[test]
fn key_record_byte_exact_and_unwraps() {
    let v = vectors();
    let deterministic = DeterministicOptions {
        passphrase_salt: Some(hex_array(
            v["inputs"]["passphraseSaltHex"].as_str().unwrap(),
        )),
        recovery_salt: Some(hex_array(v["inputs"]["recoverySaltHex"].as_str().unwrap())),
        passphrase_iv: Some(hex_array(v["inputs"]["passphraseIvHex"].as_str().unwrap())),
        recovery_iv: Some(hex_array(v["inputs"]["recoveryIvHex"].as_str().unwrap())),
    };
    let record = create_key_record_deterministic(
        &data_key(&v),
        v["inputs"]["passphrase"].as_str().unwrap(),
        &hex_bytes(v["inputs"]["recoveryEntropyHex"].as_str().unwrap()),
        &params(&v),
        &deterministic,
    )
    .unwrap();
    let expected: KeyRecord = serde_json::from_value(v["expected"]["keyRecord"].clone()).unwrap();
    assert_eq!(record, expected);

    // L'enregistrement des vecteurs se déverrouille des deux côtés, et la
    // clé obtenue déchiffre les titres des vecteurs.
    let by_passphrase =
        unwrap_with_passphrase(&expected, v["inputs"]["passphrase"].as_str().unwrap()).unwrap();
    assert_eq!(
        decrypt_text(
            &by_passphrase,
            v["expected"]["reminderTitleStored"].as_str().unwrap(),
            aad::REMINDER_TITLE
        )
        .unwrap(),
        v["inputs"]["reminderTitle"].as_str().unwrap()
    );
    let by_recovery = unwrap_with_recovery(
        &expected,
        &hex_bytes(v["inputs"]["recoveryEntropyHex"].as_str().unwrap()),
    )
    .unwrap();
    assert_eq!(
        decrypt_text(
            &by_recovery,
            v["expected"]["agendaTitleStored"].as_str().unwrap(),
            aad::AGENDA_TITLE
        )
        .unwrap(),
        v["inputs"]["agendaTitle"].as_str().unwrap()
    );
}

#[test]
fn content_titles_byte_exact() {
    let v = vectors();
    let key = data_key(&v);
    let reminder = encrypt_text_with_iv(
        &key,
        v["inputs"]["reminderTitle"].as_str().unwrap(),
        aad::REMINDER_TITLE,
        hex_array(v["inputs"]["reminderIvHex"].as_str().unwrap()),
    )
    .unwrap();
    assert_eq!(
        reminder,
        v["expected"]["reminderTitleStored"].as_str().unwrap()
    );
    let agenda = encrypt_text_with_iv(
        &key,
        v["inputs"]["agendaTitle"].as_str().unwrap(),
        aad::AGENDA_TITLE,
        hex_array(v["inputs"]["agendaIvHex"].as_str().unwrap()),
    )
    .unwrap();
    assert_eq!(agenda, v["expected"]["agendaTitleStored"].as_str().unwrap());
}
