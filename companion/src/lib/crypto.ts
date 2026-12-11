/**
 * Chiffrement de bout en bout DayaliCompagnon (phase 2, tranche 1).
 *
 * Modèle de clés (refonte décidée par Tiago le 2026-12-11 — voir
 * docs/DAYALI-COMPAGNON.md, section E2E) : **plus de phrase de passe**.
 * - Chaque utilisateur a une **clé de données** aléatoire de 256 bits,
 *   générée automatiquement côté client sur le premier appareil. Elle est
 *   stockée uniquement sur les appareils de l'utilisateur (voir
 *   `device-key.ts`) ; un nouvel appareil la reçoit par appairage approuvé
 *   depuis un appareil déverrouillé (voir `pairing-client.ts`). Elle ne
 *   transite jamais en clair par le serveur.
 * - Le serveur (table `user_keys`) ne stocke qu'une **enveloppe** de cette
 *   clé, en AES-256-GCM : celle de la phrase de secours (12 mots BIP39
 *   français, affichée une seule fois à la création), filet de sécurité si
 *   tous les appareils sont perdus. Les anciens enregistrements (version 1)
 *   portent en plus une enveloppe « phrase de passe » : elle ne sert qu'à
 *   la transition unique vers le nouveau modèle, puis elle est supprimée
 *   du serveur (enregistrement version 2, champs phrase de passe à null).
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

/**
 * Enregistrement de clés tel que stocké dans `user_keys` (camelCase côté
 * client). Version 2 = modèle actuel, sans phrase de passe : les deux
 * champs phrase de passe sont `null`, seule l'enveloppe de secours subsiste
 * côté serveur. Version 1 = ancien modèle : l'enveloppe phrase de passe est
 * encore présente et la transition (une dernière saisie, puis suppression
 * de l'enveloppe) reste à faire.
 */
export interface KeyRecord {
  version: 1 | 2;
  wrappedKeyPassphrase: string | null;
  passphraseSalt: string | null;
  wrappedKeyRecovery: string;
  recoverySalt: string;
  kdfParams: KdfParams;
}

/** Vrai si l'enregistrement porte encore l'enveloppe phrase de passe (transition à faire). */
export function hasPassphraseWrap(record: KeyRecord): boolean {
  return record.wrappedKeyPassphrase !== null && record.passphraseSalt !== null;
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
  // Préférences synchronisées (payload v1, src/lib/preferences.ts) :
  // table user_preferences, vecteur companion/test-vectors/preferences-v1.json.
  preferences: "dayali-companion:preferences:v1",
  // Contrôle local d'intégrité de la clé stockée sur l'appareil
  // (device-key.ts) : jamais stocké côté serveur, hors format e2e-v1.
  deviceUnlockCheck: "dayali-companion:device-unlock-check:v1",
  // Enveloppe locale de la clé de données par la clé d'appareil
  // (device-key.ts v2) : jamais stockée côté serveur, hors format e2e-v1.
  // L'identifiant du compte est ajouté en suffixe à l'usage, pour lier
  // l'enveloppe au compte.
  deviceWrap: "dayali-companion:device-wrap:v2",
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
 * Convertit les octets bruts de la clé de données en `CryptoKey`
 * AES-256-GCM **non extractible**, forme utilisée en session pour
 * chiffrer/déchiffrer le contenu. Le stockage sur l'appareil, lui, passe
 * par une enveloppe locale (device-key.ts v2) : un appareil déverrouillé
 * doit pouvoir récupérer les octets bruts, transitoirement, pour approuver
 * l'appairage d'un nouvel appareil — la non-extractibilité directe de la
 * clé de données est donc abandonnée, en connaissance de cause (voir
 * device-key.ts pour les limites exactes). L'appelant doit effacer ses
 * octets bruts après conversion, sauf s'il doit encore les stocker ou les
 * transmettre à un appairage approuvé.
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

/**
 * Chiffre des octets bruts au format `e1.…` avec la clé donnée. Sert à
 * l'enveloppe locale de la clé de données (device-key.ts) ; le contenu
 * utilisateur passe par `encryptText`.
 */
export async function encryptRawBytes(
  keyMaterial: DataKeyMaterial,
  plaintext: Uint8Array,
  aad: string,
): Promise<string> {
  return encryptBytes(keyMaterial, plaintext, aad);
}

/** Déchiffre des octets bruts au format `e1.…`. Lève WrongSecretError si la clé ne convient pas. */
export async function decryptRawBytes(
  keyMaterial: DataKeyMaterial,
  stored: string,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return decryptBytes(keyMaterial, stored, aad);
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
 * Crée un enregistrement de clés **version 1** (ancien modèle) : la clé de
 * données enveloppée par la phrase de passe et par l'entropie de la phrase
 * de secours, chacune avec son sel. Conservée pour les vecteurs e2e-v1 et
 * la lecture des anciens comptes ; la création d'un nouveau compte passe
 * par `createKeyRecordWithoutPassphrase`.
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

/**
 * Crée l'enregistrement de clés **version 2** du premier appareil : la clé
 * de données n'est enveloppée que par l'entropie de la phrase de secours.
 * Aucune phrase de passe n'existe ; la clé vit sur les appareils (stockage
 * local + appairage), la phrase de secours est le seul filet côté serveur.
 */
export async function createKeyRecordWithoutPassphrase(
  dataKey: Uint8Array,
  recoveryEntropy: Uint8Array,
  params: KdfParams = DEFAULT_KDF_PARAMS,
  deterministic: Pick<DeterministicOptions, "recoverySalt" | "recoveryIv"> = {},
): Promise<KeyRecord> {
  const recoverySalt = checkedSalt(deterministic.recoverySalt);
  const recoveryKek = await deriveKek(recoveryEntropy, recoverySalt, params);
  const wrappedKeyRecovery = await encryptBytes(
    recoveryKek,
    dataKey,
    AAD.wrapRecovery,
    deterministic.recoveryIv,
  );
  return {
    version: 2,
    wrappedKeyPassphrase: null,
    passphraseSalt: null,
    wrappedKeyRecovery,
    recoverySalt: bytesToBase64Url(recoverySalt),
    kdfParams: params,
  };
}

/**
 * Déverrouille la clé de données avec la phrase de passe — **transition
 * uniquement** : l'enveloppe n'existe que sur les anciens enregistrements
 * (version 1). Lève WrongSecretError si la phrase est fausse, une erreur
 * explicite si l'enveloppe a déjà été supprimée (version 2).
 */
export async function unwrapWithPassphrase(
  record: KeyRecord,
  passphrase: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (record.wrappedKeyPassphrase === null || record.passphraseSalt === null) {
    throw new Error(
      "Ce compte n'a plus de phrase de passe : utilisez un appareil déjà appairé " +
        "ou votre phrase de secours.",
    );
  }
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
 * sel), sans toucher à l'enveloppe de secours. Ancien modèle uniquement
 * (vecteurs e2e-v1, tests de transition) : le nouveau modèle ne crée plus
 * d'enveloppe phrase de passe, il la supprime.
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
    version: 1,
    wrappedKeyPassphrase,
    passphraseSalt: bytesToBase64Url(passphraseSalt),
  };
}

/**
 * Ré-enveloppe la clé de données avec une **nouvelle phrase de secours**
 * (nouvelle entropie, nouveau sel), sans toucher au reste de
 * l'enregistrement. Proposé après une récupération par l'ancienne phrase :
 * l'ancienne cesse alors de fonctionner, la nouvelle devient le seul filet.
 * L'appelant doit réécrire l'empreinte de la clé d'appareil (device-key.ts),
 * car l'enregistrement change.
 */
export async function rewrapWithRecovery(
  record: KeyRecord,
  dataKey: Uint8Array,
  newRecoveryEntropy: Uint8Array,
  deterministic: Pick<DeterministicOptions, "recoverySalt" | "recoveryIv"> = {},
): Promise<KeyRecord> {
  const recoverySalt = checkedSalt(deterministic.recoverySalt);
  const kek = await deriveKek(newRecoveryEntropy, recoverySalt, record.kdfParams);
  const wrappedKeyRecovery = await encryptBytes(
    kek,
    dataKey,
    AAD.wrapRecovery,
    deterministic.recoveryIv,
  );
  return {
    ...record,
    wrappedKeyRecovery,
    recoverySalt: bytesToBase64Url(recoverySalt),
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
 * la clé stockée sur l'appareil (device-key.ts) aux enveloppes exactes au
 * moment du stockage : transition faite sur un autre appareil (enveloppe
 * phrase de passe supprimée), phrase de secours régénérée, clés recréées ou
 * enregistrement disparu = empreinte différente = entrée d'appareil
 * invalidée au lieu d'un déverrouillage périmé silencieux. Les champs
 * phrase de passe `null` (version 2) font partie de la forme canonique.
 * Ne contient aucun secret : les enveloppes et sels sont déjà côté serveur.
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
