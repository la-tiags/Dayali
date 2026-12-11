/**
 * Appairage d'appareil DayaliCompagnon — crypto du protocole p1.
 *
 * Refonte du modèle de clés (décision Tiago, 2026-12-11) : la phrase de
 * passe disparaît. Un nouvel appareil (demandeur) génère une paire éphémère,
 * affiche un QR (ou un code court à saisir) ; un appareil déjà déverrouillé
 * (approbateur) scelle la clé de données pour la clé publique du demandeur
 * et dépose le payload chiffré côté serveur (table `pairing_sessions`,
 * migration 0003). Le serveur ne voit jamais la clé de données en clair, ni
 * le code court (seul son hash y est stocké). La phrase de secours 12 mots
 * reste le filet si tous les appareils sont perdus (enveloppe inchangée,
 * voir crypto.ts).
 *
 * Protocole figé (vecteurs : companion/test-vectors/pairing-v1.json,
 * générés par une implémentation indépendante node:crypto ; le bureau Rust
 * doit les reproduire à l'octet près, crate dayali-crypto, module pairing) :
 * - **ECDH P-256.** Choix contre X25519 : WebCrypto prend P-256 en charge
 *   dans tous les navigateurs réels (Firefox et Safari compris), alors que
 *   X25519 y est encore partiel. Clé publique = point non compressé de
 *   65 octets (0x04 || X || Y), encodée base64url sans padding.
 * - Secret partagé = coordonnée X du point partagé (32 octets,
 *   `deriveBits` 256 bits).
 * - HKDF-SHA256 : ikm = secret partagé, salt = UTF-8(sessionId),
 *   info = UTF-8("dayali-companion:pairing:v1"), sortie 32 octets.
 * - Payload = "p1." + base64url(iv 12 octets || ciphertext || étiquette
 *   GCM), AES-256-GCM, clair = clé de données (32 octets), AAD =
 *   UTF-8("dayali-companion:pairing-payload:v1:" + sessionId + ":" + userId).
 *   L'AAD lie le payload à la session et au compte : un payload rejoué dans
 *   une autre session ou pour un autre utilisateur ne se déchiffre pas.
 * - Code court : 8 caractères Crockford, affiché XXXX-XXXX ; seul
 *   SHA256(code normalisé) en hex minuscule part côté serveur.
 * - Empreinte de confirmation : SHA256(clé publique), 4 premiers octets en
 *   hex majuscule XXXX-XXXX — à comparer entre les deux écrans avant
 *   d'approuver (c'est elle qui détecte un serveur qui substituerait sa
 *   propre clé publique à celle du demandeur).
 * - Chaîne QR : "dayali-pair:v1:<sessionId>:<code8 normalisé>:<clé
 *   publique du demandeur en base64url>".
 *
 * Sens du scellement : l'approbateur génère **sa propre** paire éphémère
 * pour sceller ; `sealDataKeyForPairing` renvoie donc, avec le payload, la
 * clé publique éphémère de l'approbateur. Le demandeur en a besoin pour
 * ouvrir le payload (`openPairingPayload`). Côté serveur, une seule colonne
 * `public_key` : elle porte la clé du demandeur tant que la session est
 * `pending`, puis celle de l'approbateur une fois `approved` (le demandeur
 * n'a plus besoin de la sienne côté serveur, il détient la clé privée).
 *
 * Duplication assumée : les helpers base64url de crypto.ts ne sont pas
 * exportés et ce fichier ne doit pas modifier crypto.ts (chantier parallèle
 * dessus) ; ils sont donc dupliqués ici en version stricte (validation
 * canonique). À factoriser quand crypto.ts sera libre.
 */

/** Erreur d'appairage explicite (format invalide, payload refusé…). Aucun secret dedans. */
export class PairingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingError";
  }
}

/** Paire éphémère d'appairage. La clé privée est non extractible. */
export interface PairingKeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  /** Point non compressé 65 octets, base64url sans padding (87 caractères). */
  publicKeyB64: string;
}

/** Résultat du scellement côté approbateur : à déposer côté serveur. */
export interface SealedPairing {
  /** "p1." + base64url(iv || ciphertext || étiquette GCM). */
  payload: string;
  /** Clé publique éphémère de l'approbateur (le demandeur en a besoin pour ouvrir). */
  publicKeyB64: string;
}

/** Contenu décodé d'une chaîne QR d'appairage. */
export interface PairingQr {
  sessionId: string;
  /** Code court normalisé (8 caractères Crockford, sans tiret). */
  code: string;
  /** Clé publique du demandeur, base64url sans padding. */
  publicKeyB64: string;
}

const PAYLOAD_PREFIX = "p1.";
const QR_PREFIX = "dayali-pair:v1";
const HKDF_INFO = "dayali-companion:pairing:v1";
const IV_LENGTH = 12;
const DATA_KEY_LENGTH = 32;
const PUBLIC_KEY_LENGTH = 65;
const TAG_LENGTH = 16;
const CODE_LENGTH = 8;
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const textEncoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Encodages (dupliqués de crypto.ts, non exportés là-bas — voir en-tête)
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Décodage base64url strict : alphabet exact, pas de padding, forme canonique. */
function base64UrlToBytes(text: string, what: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL_PATTERN.test(text) || text.length % 4 === 1) {
    throw new PairingError(`${what} invalide : base64url sans padding attendu.`);
  }
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new PairingError(`${what} invalide : base64url illisible.`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // Forme canonique : les bits de bourrage du dernier caractère doivent être
  // nuls, sinon deux chaînes différentes désigneraient les mêmes octets.
  if (bytesToBase64Url(bytes) !== text) {
    throw new PairingError(`${what} invalide : base64url non canonique.`);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function checkedUuid(value: string, what: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new PairingError(`${what} invalide : UUID attendu.`);
  }
  return value;
}

/** Octets d'une clé publique éphémère validée (65 octets, préfixe 0x04). */
function publicKeyBytes(publicKeyB64: string): Uint8Array<ArrayBuffer> {
  const bytes = base64UrlToBytes(publicKeyB64, "Clé publique d'appairage");
  if (bytes.length !== PUBLIC_KEY_LENGTH || bytes[0] !== 0x04) {
    throw new PairingError(
      "Clé publique d'appairage invalide : point P-256 non compressé de 65 octets attendu.",
    );
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Paire éphémère ECDH P-256
// ---------------------------------------------------------------------------

/**
 * Génère la paire éphémère d'appairage. Clé privée **non extractible**
 * (`extractable: false` ne s'applique qu'à la privée ; la publique reste
 * exportable, vérifié sur WebCrypto) : un script de la page peut l'utiliser
 * pour ouvrir un payload, pas l'exfiltrer.
 */
export async function generatePairingKeyPair(): Promise<PairingKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyB64: await exportPairingPublicKey(pair.publicKey),
  };
}

/** Exporte une clé publique ECDH P-256 en base64url (point non compressé). */
export async function exportPairingPublicKey(publicKey: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey("raw", publicKey);
  const bytes = new Uint8Array(raw);
  if (bytes.length !== PUBLIC_KEY_LENGTH || bytes[0] !== 0x04) {
    throw new PairingError("Clé publique inattendue : point P-256 non compressé attendu.");
  }
  return bytesToBase64Url(bytes);
}

/** Importe et valide la clé publique de l'autre appareil (point sur la courbe vérifié par WebCrypto). */
export async function importPairingPublicKey(publicKeyB64: string): Promise<CryptoKey> {
  const bytes = publicKeyBytes(publicKeyB64);
  try {
    return await crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      [],
    );
  } catch {
    throw new PairingError("Clé publique d'appairage invalide : point hors courbe P-256.");
  }
}

/**
 * Reconstruit une paire depuis un scalaire privé fixe et sa clé publique.
 * **Réservé aux vecteurs de test** (pairing-v1.json) : en production, la
 * paire naît de `generatePairingKeyPair` et la clé privée n'existe jamais en
 * octets. L'import JWK exige x/y, d'où la clé publique en entrée ; la
 * cohérence scalaire/point n'est pas revérifiée ici (les vecteurs la
 * prouvent par le secret partagé attendu).
 */
export async function importPairingKeyPairForTest(
  privateKeyBytes: Uint8Array,
  publicKeyB64: string,
): Promise<PairingKeyPair> {
  if (privateKeyBytes.length !== 32) {
    throw new PairingError("Clé privée de test invalide : 32 octets attendus.");
  }
  const point = publicKeyBytes(publicKeyB64);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: bytesToBase64Url(point.subarray(1, 33)),
      y: bytesToBase64Url(point.subarray(33, 65)),
      d: bytesToBase64Url(privateKeyBytes),
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  return {
    privateKey,
    publicKey: await importPairingPublicKey(publicKeyB64),
    publicKeyB64,
  };
}

// ---------------------------------------------------------------------------
// Dérivation : ECDH (coordonnée X) puis HKDF-SHA256
// ---------------------------------------------------------------------------

async function sharedSecret(
  privateKey: CryptoKey,
  peerPublicKeyB64: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const peerPublicKey = await importPairingPublicKey(peerPublicKeyB64);
  let bits: ArrayBuffer;
  try {
    bits = await crypto.subtle.deriveBits({ name: "ECDH", public: peerPublicKey }, privateKey, 256);
  } catch {
    throw new PairingError("Échange ECDH impossible avec la clé publique reçue.");
  }
  const secret = new Uint8Array(bits);
  if (secret.length !== 32) {
    throw new PairingError("Secret partagé ECDH inattendu : 32 octets attendus.");
  }
  return secret;
}

async function derivedKeyBytes(
  privateKey: CryptoKey,
  peerPublicKeyB64: string,
  sessionId: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const secret = await sharedSecret(privateKey, peerPublicKeyB64);
  try {
    const hkdfKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: textEncoder.encode(sessionId),
        info: textEncoder.encode(HKDF_INFO),
      },
      hkdfKey,
      256,
    );
    return new Uint8Array(bits);
  } finally {
    secret.fill(0);
  }
}

/**
 * Secret partagé ECDH brut. **Réservé aux vecteurs de test** : en
 * production, passer par `sealDataKeyForPairing` / `openPairingPayload`,
 * qui n'exposent aucun secret intermédiaire.
 */
export async function pairingSharedSecretForTest(
  privateKey: CryptoKey,
  peerPublicKeyB64: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return sharedSecret(privateKey, peerPublicKeyB64);
}

/** Clé AES dérivée par HKDF, en octets. **Réservé aux vecteurs de test** (voir ci-dessus). */
export async function pairingDerivedKeyForTest(
  privateKey: CryptoKey,
  peerPublicKeyB64: string,
  sessionId: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return derivedKeyBytes(
    privateKey,
    peerPublicKeyB64,
    checkedUuid(sessionId, "Session d'appairage"),
  );
}

function payloadAad(sessionId: string, userId: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(
    `dayali-companion:pairing-payload:v1:${sessionId}:${userId}`,
  ) as Uint8Array<ArrayBuffer>;
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

// ---------------------------------------------------------------------------
// Sceller / ouvrir la clé de données
// ---------------------------------------------------------------------------

/**
 * Scelle la clé de données pour l'appareil demandeur (côté approbateur,
 * déjà déverrouillé). Génère une paire éphémère d'approbateur sauf si
 * `keyPair` est fourni (vecteurs de test uniquement : en production, une
 * paire par appairage, jamais réutilisée). `iv` déterministe : tests
 * uniquement, un IV réutilisé avec la même clé casse AES-GCM.
 *
 * Renvoie le payload à stocker et la clé publique éphémère de
 * l'approbateur, que le demandeur doit recevoir pour ouvrir le payload
 * (voir l'en-tête pour la colonne serveur unique).
 */
export async function sealDataKeyForPairing(options: {
  dataKeyRaw: Uint8Array;
  peerPublicKeyB64: string;
  sessionId: string;
  userId: string;
  iv?: Uint8Array;
  keyPair?: PairingKeyPair;
}): Promise<SealedPairing> {
  const sessionId = checkedUuid(options.sessionId, "Session d'appairage");
  const userId = checkedUuid(options.userId, "Utilisateur");
  if (options.dataKeyRaw.length !== DATA_KEY_LENGTH) {
    throw new PairingError(`Clé de données invalide : ${DATA_KEY_LENGTH} octets attendus.`);
  }
  const iv = options.iv ?? crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  if (iv.length !== IV_LENGTH) {
    throw new PairingError(`IV invalide : ${IV_LENGTH} octets attendus.`);
  }
  const keyPair = options.keyPair ?? (await generatePairingKeyPair());
  const keyBytes = await derivedKeyBytes(keyPair.privateKey, options.peerPublicKeyB64, sessionId);
  try {
    const key = await importAesKey(keyBytes);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: payloadAad(sessionId, userId) },
      key,
      options.dataKeyRaw as BufferSource,
    );
    const packed = new Uint8Array(iv.length + ciphertext.byteLength);
    packed.set(iv, 0);
    packed.set(new Uint8Array(ciphertext), iv.length);
    return {
      payload: PAYLOAD_PREFIX + bytesToBase64Url(packed),
      publicKeyB64: keyPair.publicKeyB64,
    };
  } finally {
    keyBytes.fill(0);
  }
}

/**
 * Ouvre le payload d'appairage (côté demandeur) et renvoie les octets bruts
 * de la clé de données — à convertir aussitôt en `CryptoKey` non extractible
 * (`importDataKey` de crypto.ts) puis à effacer. Refuse tout payload
 * altéré, ou scellé pour une autre session / un autre utilisateur
 * (authentification GCM + AAD).
 */
export async function openPairingPayload(options: {
  privateKey: CryptoKey;
  peerPublicKeyB64: string;
  payload: string;
  sessionId: string;
  userId: string;
}): Promise<Uint8Array<ArrayBuffer>> {
  const sessionId = checkedUuid(options.sessionId, "Session d'appairage");
  const userId = checkedUuid(options.userId, "Utilisateur");
  if (!options.payload.startsWith(PAYLOAD_PREFIX)) {
    throw new PairingError("Payload d'appairage invalide : préfixe « p1. » absent.");
  }
  const packed = base64UrlToBytes(
    options.payload.slice(PAYLOAD_PREFIX.length),
    "Payload d'appairage",
  );
  if (packed.length !== IV_LENGTH + DATA_KEY_LENGTH + TAG_LENGTH) {
    throw new PairingError("Payload d'appairage invalide : longueur inattendue.");
  }
  const iv = packed.subarray(0, IV_LENGTH);
  const ciphertext = packed.subarray(IV_LENGTH);
  const keyBytes = await derivedKeyBytes(options.privateKey, options.peerPublicKeyB64, sessionId);
  try {
    const key = await importAesKey(keyBytes);
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv as BufferSource, additionalData: payloadAad(sessionId, userId) },
        key,
        ciphertext as BufferSource,
      );
    } catch {
      throw new PairingError(
        "Payload d'appairage refusé : altéré, ou scellé pour une autre session ou un autre compte.",
      );
    }
    const dataKey = new Uint8Array(plaintext);
    if (dataKey.length !== DATA_KEY_LENGTH) {
      throw new PairingError("Payload d'appairage refusé : clé de données de longueur inattendue.");
    }
    return dataKey;
  } finally {
    keyBytes.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Code court (alternative manuelle au QR)
// ---------------------------------------------------------------------------

/**
 * Génère un code court, forme d'affichage XXXX-XXXX. 8 caractères Crockford
 * = 40 bits ; chaque octet aléatoire modulo 32 est sans biais (256 est
 * multiple de 32). Le code ne part jamais côté serveur : seul son hash y
 * est stocké (voir `pairingCodeHash`), et la session expire vite.
 */
export function generatePairingCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  const code = [...bytes].map((byte) => CODE_ALPHABET[byte % 32]).join("");
  return formatPairingCode(code);
}

/**
 * Normalise un code saisi : majuscules, tirets et espaces retirés. Aucune
 * substitution tolérante (O→0, I/L→1) : l'alphabet Crockford exclut ces
 * lettres justement pour éviter l'ambiguïté, et une substitution silencieuse
 * masquerait une faute de frappe. Lève `PairingError` si le résultat n'est
 * pas exactement 8 caractères de l'alphabet.
 */
export function normalizePairingCode(input: string): string {
  const normalized = input.toUpperCase().replace(/[- ]/g, "");
  if (
    normalized.length !== CODE_LENGTH ||
    ![...normalized].every((char) => CODE_ALPHABET.includes(char))
  ) {
    throw new PairingError(
      "Code d'appairage invalide : 8 caractères attendus (lettres et chiffres, sans I, L, O, U).",
    );
  }
  return normalized;
}

/** Forme d'affichage XXXX-XXXX d'un code (normalisé d'abord). */
export function formatPairingCode(code: string): string {
  const normalized = normalizePairingCode(code);
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

/**
 * Hash du code stocké côté serveur : hex minuscule de
 * SHA256(UTF-8(code normalisé)). Accepte la forme affichée ou normalisée.
 */
export async function pairingCodeHash(code: string): Promise<string> {
  const normalized = normalizePairingCode(code);
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(normalized));
  return bytesToHex(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// Empreinte de confirmation
// ---------------------------------------------------------------------------

/**
 * Empreinte d'une clé publique éphémère : 4 premiers octets de son SHA-256,
 * hex majuscule XXXX-XXXX. À afficher sur les deux appareils et à comparer
 * avant d'approuver.
 */
export async function pairingFingerprint(publicKeyB64: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", publicKeyBytes(publicKeyB64));
  const hex = bytesToHex(new Uint8Array(digest)).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

// ---------------------------------------------------------------------------
// Chaîne QR
// ---------------------------------------------------------------------------

/** Chaîne QR du demandeur : "dayali-pair:v1:<sessionId>:<code8>:<clé publique>". */
export function formatPairingQr(qr: PairingQr): string {
  const sessionId = checkedUuid(qr.sessionId, "Session d'appairage");
  const code = normalizePairingCode(qr.code);
  publicKeyBytes(qr.publicKeyB64);
  return `${QR_PREFIX}:${sessionId}:${code}:${qr.publicKeyB64}`;
}

/**
 * Analyse stricte d'une chaîne QR scannée : préfixe et version exacts,
 * session UUID, code déjà normalisé (8 caractères Crockford majuscules,
 * sans tiret), clé publique canonique de 65 octets. Tout écart est refusé
 * plutôt que deviné — un QR d'un autre protocole ou d'une version future ne
 * doit pas être interprété de travers.
 */
export function parsePairingQr(text: string): PairingQr {
  const parts = text.trim().split(":");
  if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== QR_PREFIX) {
    throw new PairingError("QR d'appairage invalide : format « dayali-pair:v1:… » attendu.");
  }
  const sessionId = checkedUuid(parts[2] as string, "Session d'appairage");
  const code = parts[3] as string;
  if (code !== normalizePairingCode(code)) {
    throw new PairingError("QR d'appairage invalide : code non normalisé.");
  }
  const publicKeyB64 = parts[4] as string;
  publicKeyBytes(publicKeyB64);
  return { sessionId, code, publicKeyB64 };
}
