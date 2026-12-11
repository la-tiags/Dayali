/**
 * Chiffrement de bout en bout DayaliCompagnon (phase 2, tranche 1).
 *
 * Modèle de clés (décisions Tiago, 2026-12-11 — voir
 * docs/DAYALI-COMPAGNON.md, section E2E) :
 * - Chaque utilisateur a une **clé de données** aléatoire de 256 bits,
 *   générée côté client à l'inscription. Elle ne quitte jamais l'appareil en
 *   clair. Après déverrouillage, elle est convertie en `CryptoKey` AES-GCM
 *   **non extractible** : par défaut elle ne vit qu'en mémoire ; si
 *   l'utilisateur coche « Rester déverrouillé sur cet appareil », cette
 *   `CryptoKey` (jamais ses octets bruts) est stockée dans IndexedDB
 *   (voir `device-key.ts` et docs/DAYALI-COMPAGNON.md §12.11).
 * - Le serveur (table `user_keys`) ne stocke que deux **enveloppes** de cette
 *   clé, en AES-256-GCM : une verrouillée par la phrase de passe de
 *   l'utilisateur, une par sa phrase de secours (12 mots BIP39 français,
 *   affichée une seule fois à l'inscription).
 * - La clé d'enveloppe (KEK) est dérivée par **Argon2id** (hash-wasm) :
 *   64 Mio de mémoire, 3 itérations, parallélisme 1, sortie 32 octets, sel
 *   aléatoire de 16 octets propre à chaque enveloppe. Les paramètres sont
 *   stockés dans l'enregistrement (`kdfParams`) pour pouvoir évoluer.
 * - Le contenu (titres de rappels, puis d'événements) est chiffré en
 *   AES-256-GCM avec un IV aléatoire de 12 octets par enregistrement.
 *
 * Format de stockage (titres et enveloppes) :
 *   `e1.` + base64url(iv || ciphertext || étiquette GCM)
 * Le préfixe versionne le format et distingue un titre chiffré d'un titre en
 * clair hérité (le moteur bureau écrit encore en clair tant que le gel n'est
 * pas levé — la lecture tolère les deux, l'écriture PWA chiffrera).
 *
 * Données associées (AAD) : chaque usage a son étiquette, pour qu'une
 * enveloppe ne puisse pas être rejouée comme un titre ou inversement.
 *
 * Contrat inter-langages : companion/test-vectors/e2e-v1.json fige des
 * entrées/sorties déterministes de ce format. Toute autre implémentation
 * (bureau Rust) doit reproduire ces vecteurs à l'octet près avant de toucher
 * à de vraies données (voir docs/DAYALI-COMPAGNON.md §12).
 *
 * Choix d'implémentation : hash-wasm plutôt que libsodium-wrappers — bundle
 * bien plus léger (Argon2 seul, tree-shaké, au lieu de toute la libsodium),
 * et AES-GCM vient de WebCrypto natif. @scure/bip39 pour la phrase de
 * secours (liste française, checksum intégré qui détecte les fautes de
 * recopie avant même la dérivation).
 */

import {
  entropyToMnemonic,
  generateMnemonic,
  mnemonicToEntropy,
  validateMnemonic,
} from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/french.js";
import { argon2id } from "hash-wasm";

export interface KdfParams {
  algo: "argon2id";
  /** Mémoire Argon2 en Kio. */
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  /** Taille de la clé dérivée, en octets. */
  hashLength: number;
}

export const DEFAULT_KDF_PARAMS: KdfParams = {
  algo: "argon2id",
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  hashLength: 32,
};

/** Enregistrement de clés tel que stocké dans `user_keys` (camelCase côté client). */
export interface KeyRecord {
  version: 1;
  wrappedKeyPassphrase: string;
  passphraseSalt: string;
  wrappedKeyRecovery: string;
  recoverySalt: string;
  kdfParams: KdfParams;
}

/** Phrase de passe ou phrase de secours incorrecte (échec d'authentification GCM). */
export class WrongSecretError extends Error {
  constructor(message = "Phrase de passe incorrecte.") {
    super(message);
    this.name = "WrongSecretError";
  }
}

/** Étiquettes AAD par usage. Le bureau devra utiliser exactement les mêmes. */
export const AAD = {
  wrapPassphrase: "dayali-companion:wrap:passphrase:v1",
  wrapRecovery: "dayali-companion:wrap:recovery:v1",
  reminderTitle: "dayali-companion:reminder-title:v1",
  agendaTitle: "dayali-companion:agenda-title:v1",
  // Contrôle local d'intégrité de la clé mémorisée sur l'appareil
  // (device-key.ts) : jamais stocké côté serveur, hors format e2e-v1.
  deviceUnlockCheck: "dayali-companion:device-unlock-check:v1",
} as const;

/**
 * Forme utilisable de la clé de données pour chiffrer/déchiffrer du contenu :
 * octets bruts transitoires (tests, vecteurs) ou `CryptoKey` non extractible
 * (production après déverrouillage, y compris restaurée depuis IndexedDB).
 */
export type DataKeyMaterial = Uint8Array | CryptoKey;

const FORMAT_PREFIX = "e1.";
const IV_LENGTH = 12;
const DATA_KEY_LENGTH = 32;
const SALT_LENGTH = 16;

// ---------------------------------------------------------------------------
// Encodages
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Primitives AES-256-GCM (WebCrypto)
// ---------------------------------------------------------------------------

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * Convertit les octets bruts de la clé de données (issus d'un
 * déverrouillage d'enveloppe) en `CryptoKey` AES-256-GCM **non
 * extractible**. C'est cette forme — jamais les octets — qui peut être
 * mémorisée dans IndexedDB si l'utilisateur l'autorise : le navigateur
 * refuse ensuite `exportKey`, donc un script de la page ne peut pas
 * exfiltrer la clé brute. Il pourrait en revanche l'**utiliser** sur place
 * pour déchiffrer (même origine) : limite assumée et documentée §12.11.
 * L'appelant doit effacer ses octets bruts après conversion.
 */
export async function importDataKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== DATA_KEY_LENGTH) {
    throw new Error(`Clé de données invalide : ${DATA_KEY_LENGTH} octets attendus.`);
  }
  return importAesKey(raw);
}

/** Vrai si la valeur est une `CryptoKey` AES-256-GCM non extractible utilisable. */
export function isNonExtractableDataKey(value: unknown): value is CryptoKey {
  if (typeof CryptoKey === "undefined" || !(value instanceof CryptoKey)) return false;
  const algorithm = value.algorithm as AesKeyAlgorithm;
  return (
    value.extractable === false &&
    algorithm.name === "AES-GCM" &&
    algorithm.length === 256 &&
    value.usages.includes("encrypt") &&
    value.usages.includes("decrypt")
  );
}

async function resolveAesKey(key: DataKeyMaterial): Promise<CryptoKey> {
  return key instanceof Uint8Array ? importAesKey(key) : key;
}

async function encryptBytes(
  keyMaterial: DataKeyMaterial,
  plaintext: Uint8Array,
  aad: string,
  iv: Uint8Array = crypto.getRandomValues(new Uint8Array(IV_LENGTH)),
): Promise<string> {
  if (iv.length !== IV_LENGTH) {
    throw new Error(`IV invalide : ${IV_LENGTH} octets attendus.`);
  }
  const key = await resolveAesKey(keyMaterial);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: textEncoder.encode(aad) },
    key,
    plaintext as BufferSource,
  );
  const packed = new Uint8Array(iv.length + ciphertext.byteLength);
  packed.set(iv, 0);
  packed.set(new Uint8Array(ciphertext), iv.length);
  return FORMAT_PREFIX + bytesToBase64Url(packed);
}

async function decryptBytes(
  keyMaterial: DataKeyMaterial,
  stored: string,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isEncrypted(stored)) {
    throw new Error("Format chiffré inconnu (préfixe absent).");
  }
  const packed = base64UrlToBytes(stored.slice(FORMAT_PREFIX.length));
  if (packed.length <= IV_LENGTH) {
    throw new Error("Donnée chiffrée tronquée.");
  }
  const iv = packed.subarray(0, IV_LENGTH);
  const ciphertext = packed.subarray(IV_LENGTH);
  const key = await resolveAesKey(keyMaterial);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: textEncoder.encode(aad) },
      key,
      ciphertext as BufferSource,
    );
  } catch {
    throw new WrongSecretError();
  }
  return new Uint8Array(plaintext);
}

/** Vrai si la valeur stockée suit le format chiffré versionné (`e1.…`). */
export function isEncrypted(stored: string): boolean {
  return stored.startsWith(FORMAT_PREFIX);
}

// ---------------------------------------------------------------------------
// Dérivation Argon2id
// ---------------------------------------------------------------------------

/**
 * Dérivation Argon2id de la clé d'enveloppe. Exportée pour les vecteurs de
 * test inter-langages (companion/test-vectors/e2e-v1.json) : toute autre
 * implémentation (bureau Rust) doit reproduire la même sortie à entrées
 * égales. Ne pas appeler directement depuis l'UI.
 */
export async function deriveKek(
  secret: Uint8Array,
  salt: Uint8Array,
  params: KdfParams,
): Promise<Uint8Array> {
  return argon2id({
    password: secret,
    salt,
    iterations: params.iterations,
    parallelism: params.parallelism,
    memorySize: params.memoryKiB,
    hashLength: params.hashLength,
    outputType: "binary",
  });
}

/**
 * Normalisation de la phrase de passe avant dérivation : NFKC, pour qu'une
 * même phrase tapée avec des formes Unicode différentes (accents composés ou
 * décomposés selon le clavier) déverrouille toujours. Pas de trim : les
 * espaces font partie du secret choisi. Exportée pour les vecteurs de test
 * inter-langages (voir deriveKek).
 */
export function passphraseBytes(passphrase: string): Uint8Array {
  return textEncoder.encode(passphrase.normalize("NFKC"));
}

// ---------------------------------------------------------------------------
// Clé de données et enveloppes
// ---------------------------------------------------------------------------

/** Génère la clé de données de l'utilisateur (256 bits aléatoires). */
export function generateDataKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(DATA_KEY_LENGTH));
}

/**
 * Points d'injection déterministes, réservés aux vecteurs de test
 * inter-langages (companion/test-vectors/e2e-v1.json). En production, ne
 * jamais les fournir : sels et IV doivent être aléatoires, un IV réutilisé
 * avec la même clé casse AES-GCM.
 */
export interface DeterministicOptions {
  passphraseSalt?: Uint8Array;
  recoverySalt?: Uint8Array;
  passphraseIv?: Uint8Array;
  recoveryIv?: Uint8Array;
}

function checkedSalt(salt: Uint8Array | undefined): Uint8Array {
  if (salt === undefined) return crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  if (salt.length !== SALT_LENGTH) {
    throw new Error(`Sel invalide : ${SALT_LENGTH} octets attendus.`);
  }
  return salt;
}

/**
 * Crée l'enregistrement de clés à stocker dans `user_keys` : la clé de
 * données enveloppée par la phrase de passe et par l'entropie de la phrase
 * de secours, chacune avec son sel.
 */
export async function createKeyRecord(
  dataKey: Uint8Array,
  passphrase: string,
  recoveryEntropy: Uint8Array,
  params: KdfParams = DEFAULT_KDF_PARAMS,
  deterministic: DeterministicOptions = {},
): Promise<KeyRecord> {
  const passphraseSalt = checkedSalt(deterministic.passphraseSalt);
  const recoverySalt = checkedSalt(deterministic.recoverySalt);
  const [passphraseKek, recoveryKek] = await Promise.all([
    deriveKek(passphraseBytes(passphrase), passphraseSalt, params),
    deriveKek(recoveryEntropy, recoverySalt, params),
  ]);
  const [wrappedKeyPassphrase, wrappedKeyRecovery] = await Promise.all([
    encryptBytes(passphraseKek, dataKey, AAD.wrapPassphrase, deterministic.passphraseIv),
    encryptBytes(recoveryKek, dataKey, AAD.wrapRecovery, deterministic.recoveryIv),
  ]);
  return {
    version: 1,
    wrappedKeyPassphrase,
    passphraseSalt: bytesToBase64Url(passphraseSalt),
    wrappedKeyRecovery,
    recoverySalt: bytesToBase64Url(recoverySalt),
    kdfParams: params,
  };
}

/** Déverrouille la clé de données avec la phrase de passe. Lève WrongSecretError si elle est fausse. */
export async function unwrapWithPassphrase(
  record: KeyRecord,
  passphrase: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const kek = await deriveKek(
    passphraseBytes(passphrase),
    base64UrlToBytes(record.passphraseSalt),
    record.kdfParams,
  );
  const dataKey = await decryptBytes(kek, record.wrappedKeyPassphrase, AAD.wrapPassphrase);
  if (dataKey.length !== DATA_KEY_LENGTH) throw new WrongSecretError();
  return dataKey;
}

/** Déverrouille la clé de données avec l'entropie de la phrase de secours. */
export async function unwrapWithRecovery(
  record: KeyRecord,
  recoveryEntropy: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const kek = await deriveKek(
    recoveryEntropy,
    base64UrlToBytes(record.recoverySalt),
    record.kdfParams,
  );
  const dataKey = await decryptBytes(kek, record.wrappedKeyRecovery, AAD.wrapRecovery);
  if (dataKey.length !== DATA_KEY_LENGTH) throw new WrongSecretError();
  return dataKey;
}

/**
 * Ré-enveloppe la clé de données avec une nouvelle phrase de passe (nouveau
 * sel), sans toucher à l'enveloppe de secours. Sert après un déverrouillage
 * par phrase de secours, ou pour un changement de phrase de passe.
 */
export async function rewrapWithPassphrase(
  record: KeyRecord,
  dataKey: Uint8Array,
  newPassphrase: string,
  deterministic: Pick<DeterministicOptions, "passphraseSalt" | "passphraseIv"> = {},
): Promise<KeyRecord> {
  const passphraseSalt = checkedSalt(deterministic.passphraseSalt);
  const kek = await deriveKek(passphraseBytes(newPassphrase), passphraseSalt, record.kdfParams);
  const wrappedKeyPassphrase = await encryptBytes(
    kek,
    dataKey,
    AAD.wrapPassphrase,
    deterministic.passphraseIv,
  );
  return {
    ...record,
    wrappedKeyPassphrase,
    passphraseSalt: bytesToBase64Url(passphraseSalt),
  };
}

// ---------------------------------------------------------------------------
// Phrase de secours (BIP39 français, 12 mots = 128 bits d'entropie)
// ---------------------------------------------------------------------------

export interface RecoveryPhrase {
  /** Les 12 mots, séparés par des espaces — à afficher une seule fois. */
  phrase: string;
  /** Entropie brute (16 octets) : entrée de dérivation de l'enveloppe de secours. */
  entropy: Uint8Array;
}

export function generateRecoveryPhrase(): RecoveryPhrase {
  const phrase = generateMnemonic(wordlist, 128);
  return { phrase, entropy: mnemonicToEntropy(phrase, wordlist) };
}

/**
 * Phrase de secours correspondant à une entropie donnée (16 octets = 12
 * mots). Exportée pour les vecteurs de test inter-langages : la liste de
 * mots française et le checksum doivent donner exactement la même phrase
 * dans toute implémentation.
 */
export function recoveryPhraseFromEntropy(entropy: Uint8Array): string {
  return entropyToMnemonic(entropy, wordlist);
}

/**
 * Retrouve l'entropie d'une phrase de secours saisie par l'utilisateur.
 * Tolère casse et espaces multiples ; lève une erreur si un mot est inconnu
 * ou si le checksum BIP39 ne correspond pas (faute de recopie).
 */
export function recoveryEntropyFromPhrase(phrase: string): Uint8Array {
  const normalized = phrase.normalize("NFKD").trim().toLowerCase().replace(/\s+/g, " ");
  if (!validateMnemonic(normalized, wordlist)) {
    throw new Error("Phrase de secours invalide : vérifiez les 12 mots et leur ordre.");
  }
  return mnemonicToEntropy(normalized, wordlist);
}

// ---------------------------------------------------------------------------
// Chiffrement de contenu (titres)
// ---------------------------------------------------------------------------

/**
 * Chiffre un texte (titre) avec la clé de données. IV aléatoire à chaque
 * appel ; l'option `iv` n'existe que pour les vecteurs de test
 * inter-langages (voir DeterministicOptions).
 */
export async function encryptText(
  dataKey: DataKeyMaterial,
  plaintext: string,
  aad: string,
  options: { iv?: Uint8Array } = {},
): Promise<string> {
  return encryptBytes(dataKey, textEncoder.encode(plaintext), aad, options.iv);
}

/** Déchiffre un texte stocké au format `e1.…`. Lève WrongSecretError si la clé ne convient pas. */
export async function decryptText(
  dataKey: DataKeyMaterial,
  stored: string,
  aad: string,
): Promise<string> {
  return textDecoder.decode(await decryptBytes(dataKey, stored, aad));
}

/**
 * Empreinte SHA-256 (hex) de l'enregistrement de clés courant. Sert à lier
 * une clé mémorisée sur l'appareil (§12.11) aux enveloppes exactes au moment
 * du déverrouillage : si la phrase de passe change sur un autre appareil, si
 * les clés sont recréées ou si l'enregistrement disparaît, l'empreinte ne
 * correspond plus et la clé d'appareil est invalidée au lieu de déverrouiller
 * silencieusement avec une clé périmée. Ne contient aucun secret : les
 * enveloppes et sels sont déjà stockés côté serveur.
 */
export async function keyRecordFingerprint(record: KeyRecord): Promise<string> {
  const canonical = JSON.stringify([
    record.version,
    record.wrappedKeyPassphrase,
    record.passphraseSalt,
    record.wrappedKeyRecovery,
    record.recoverySalt,
    record.kdfParams.algo,
    record.kdfParams.memoryKiB,
    record.kdfParams.iterations,
    record.kdfParams.parallelism,
    record.kdfParams.hashLength,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
