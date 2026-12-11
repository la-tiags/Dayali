/**
 * Génère companion/test-vectors/e2e-v1.json — les vecteurs de test
 * déterministes du format de chiffrement E2E (voir
 * docs/DAYALI-COMPAGNON.md §12).
 *
 * Volontairement INDÉPENDANT du code de la PWA : ce script réimplémente le
 * format depuis la spécification avec node:crypto (AES-256-GCM), hash-wasm
 * (Argon2id) et @scure/bip39 (phrase de secours française). Le test vitest
 * companion/src/lib/crypto.vectors.test.ts vérifie ensuite que la PWA
 * (WebCrypto) reproduit chaque vecteur à l'octet près. Toute future
 * implémentation — bureau Rust en premier — doit passer les mêmes vecteurs
 * avant de toucher à de vraies données.
 *
 * Toutes les valeurs sont des données de test publiques et fixes : ne jamais
 * y mettre une vraie clé, phrase de passe ou phrase de secours.
 *
 * Usage : cd companion && node scripts/generate-test-vectors.mjs
 * Ne régénérer que si le format change de version (e2.…) : modifier ces
 * vecteurs sans changer de version casse le contrat avec les données déjà
 * stockées.
 */

import { createCipheriv } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/french.js";
import { argon2id } from "hash-wasm";

const AAD = {
  wrapPassphrase: "dayali-companion:wrap:passphrase:v1",
  wrapRecovery: "dayali-companion:wrap:recovery:v1",
  reminderTitle: "dayali-companion:reminder-title:v1",
  agendaTitle: "dayali-companion:agenda-title:v1",
};

const KDF_PARAMS = {
  algo: "argon2id",
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  hashLength: 32,
};

const hex = (text) => Buffer.from(text, "hex");
const toHex = (bytes) => Buffer.from(bytes).toString("hex");
const toBase64Url = (bytes) => Buffer.from(bytes).toString("base64url");

/** Format de stockage : "e1." + base64url(iv || ciphertext || étiquette GCM). */
function encryptStored(key, iv, plaintext, aad) {
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `e1.${toBase64Url(Buffer.concat([iv, ciphertext, tag]))}`;
}

async function deriveKek(secret, salt) {
  return argon2id({
    password: secret,
    salt,
    iterations: KDF_PARAMS.iterations,
    parallelism: KDF_PARAMS.parallelism,
    memorySize: KDF_PARAMS.memoryKiB,
    hashLength: KDF_PARAMS.hashLength,
    outputType: "binary",
  });
}

// Entrées fixes (suites d'octets lisibles, aucune valeur réelle).
const dataKey = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const passphrase = "phrase de passe de test éè — vecteurs";
const passphraseSalt = hex("101112131415161718191a1b1c1d1e1f");
const passphraseIv = hex("303132333435363738393a3b");
const recoveryEntropy = hex("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf");
const recoverySalt = hex("202122232425262728292a2b2c2d2e2f");
const recoveryIv = hex("404142434445464748494a4b");
const reminderTitle = "Réserver le train pour Noël 🎄 — départ 7 h 42";
const reminderIv = hex("505152535455565758595a5b");
const agendaTitle = "Rendez-vous dentiste — contrôle annuel";
const agendaIv = hex("606162636465666768696a6b");

const passphraseBytes = Buffer.from(passphrase.normalize("NFKC"), "utf8");
const [kekPassphrase, kekRecovery] = await Promise.all([
  deriveKek(passphraseBytes, passphraseSalt),
  deriveKek(recoveryEntropy, recoverySalt),
]);

const vectors = {
  description:
    "Vecteurs de test déterministes du chiffrement E2E DayaliCompagnon, format e1. " +
    "Données de test publiques et fixes — aucune vraie clé. Toute implémentation " +
    "(PWA TypeScript, bureau Rust) doit reproduire chaque sortie à l'octet près. " +
    "Spécification : docs/DAYALI-COMPAGNON.md §12. Générés par " +
    "companion/scripts/generate-test-vectors.mjs (implémentation indépendante).",
  format: {
    storedValue: "e1. + base64url(iv 12 octets || ciphertext || étiquette GCM 16 octets)",
    cipher: "AES-256-GCM, AAD par usage (chaînes UTF-8 ci-dessous)",
    aad: AAD,
    passphraseNormalization: "NFKC puis UTF-8, sans trim",
    recoveryDerivationInput: "entropie BIP39 brute (16 octets), pas la phrase",
  },
  inputs: {
    dataKeyHex: toHex(dataKey),
    passphrase,
    passphraseSaltHex: toHex(passphraseSalt),
    passphraseIvHex: toHex(passphraseIv),
    recoveryEntropyHex: toHex(recoveryEntropy),
    recoverySaltHex: toHex(recoverySalt),
    recoveryIvHex: toHex(recoveryIv),
    kdfParams: KDF_PARAMS,
    reminderTitle,
    reminderIvHex: toHex(reminderIv),
    agendaTitle,
    agendaIvHex: toHex(agendaIv),
  },
  expected: {
    passphraseBytesHex: toHex(passphraseBytes),
    kekPassphraseHex: toHex(kekPassphrase),
    kekRecoveryHex: toHex(kekRecovery),
    recoveryPhrase: entropyToMnemonic(recoveryEntropy, wordlist),
    keyRecord: {
      version: 1,
      wrappedKeyPassphrase: encryptStored(kekPassphrase, passphraseIv, dataKey, AAD.wrapPassphrase),
      passphraseSalt: toBase64Url(passphraseSalt),
      wrappedKeyRecovery: encryptStored(kekRecovery, recoveryIv, dataKey, AAD.wrapRecovery),
      recoverySalt: toBase64Url(recoverySalt),
      kdfParams: KDF_PARAMS,
    },
    reminderTitleStored: encryptStored(
      dataKey,
      reminderIv,
      Buffer.from(reminderTitle, "utf8"),
      AAD.reminderTitle,
    ),
    agendaTitleStored: encryptStored(
      dataKey,
      agendaIv,
      Buffer.from(agendaTitle, "utf8"),
      AAD.agendaTitle,
    ),
  },
};

const outPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-vectors",
  "e2e-v1.json",
);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`Vecteurs écrits : ${outPath}`);
console.log(`Phrase de secours attendue : ${vectors.expected.recoveryPhrase}`);
