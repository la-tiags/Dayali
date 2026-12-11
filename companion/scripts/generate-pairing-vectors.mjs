/**
 * Génère companion/test-vectors/pairing-v1.json — les vecteurs de test
 * déterministes du protocole d'appairage d'appareil (refonte du modèle de
 * clés décidée par Tiago le 2026-12-11 : suppression de la phrase de passe,
 * appairage par QR / code court, phrase de secours conservée en filet).
 *
 * Volontairement INDÉPENDANT du code de la PWA et du bureau : ce script
 * réimplémente le protocole depuis la spécification figée avec node:crypto
 * uniquement (ECDH P-256, HKDF-SHA256, AES-256-GCM, SHA-256). Les tests
 * companion/src/lib/pairing.vectors.test.ts (WebCrypto) et
 * src-tauri/crates/dayali-crypto/tests/pairing_vectors.rs (Rust) vérifient
 * ensuite que chaque implémentation reproduit ces vecteurs à l'octet près.
 *
 * Choix de courbe : P-256 plutôt que X25519, parce que WebCrypto le prend en
 * charge dans tous les navigateurs réels (Firefox et Safari compris), alors
 * que X25519 y est encore partiel.
 *
 * Toutes les valeurs sont des données de test publiques et fixes : ne jamais
 * y mettre une vraie clé. Usage :
 *   cd companion && node scripts/generate-pairing-vectors.mjs
 * Ne régénérer que si le protocole change de version (p2.…) : modifier ces
 * vecteurs sans changer de version casse le contrat entre appareils.
 */

import { createCipheriv, createECDH, createHash, hkdfSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HKDF_INFO = "dayali-companion:pairing:v1";
const payloadAad = (sessionId, userId) =>
  `dayali-companion:pairing-payload:v1:${sessionId}:${userId}`;

const hex = (text) => Buffer.from(text, "hex");
const toHex = (bytes) => Buffer.from(bytes).toString("hex");
const toBase64Url = (bytes) => Buffer.from(bytes).toString("base64url");

// Entrées fixes (suites d'octets lisibles, aucune valeur réelle). Les deux
// clés privées éphémères sont des scalaires P-256 valides (< ordre de la
// courbe) : celle de l'appareil demandeur (nouvel appareil, affiche le QR)
// et celle de l'appareil approbateur (déjà déverrouillé, scelle la clé).
const sessionId = "3f6b2a90-4c1d-4e5f-8a9b-0c1d2e3f4a5b";
const userId = "7a8b9c0d-1e2f-43a4-b5c6-d7e8f90a1b2c";
const requesterPrivateKey = hex(
  "1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30",
);
const approverPrivateKey = hex(
  "4142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60",
);
const dataKey = hex("1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100");
const iv = hex("707172737475767778797a7b");
const code = "7K3M9QX2"; // alphabet Crockford, forme normalisée (sans tiret)

function keyPair(privateKey) {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  // Point non compressé : 0x04 || X (32 octets) || Y (32 octets).
  return { ecdh, publicKey: ecdh.getPublicKey(null, "uncompressed") };
}

const requester = keyPair(requesterPrivateKey);
const approver = keyPair(approverPrivateKey);

// Secret partagé ECDH = coordonnée X du point partagé (32 octets). Node
// renvoie déjà exactement ces 32 octets pour prime256v1 ; on le vérifie des
// deux côtés (l'ECDH est symétrique, les deux secrets doivent coïncider).
const sharedSecret = approver.ecdh.computeSecret(requester.publicKey);
const sharedSecretMirror = requester.ecdh.computeSecret(approver.publicKey);
if (sharedSecret.length !== 32 || !sharedSecret.equals(sharedSecretMirror)) {
  throw new Error("Secret partagé ECDH inattendu (longueur ou asymétrie).");
}

// HKDF-SHA256 : ikm = secret partagé, salt = UTF-8(sessionId),
// info = UTF-8("dayali-companion:pairing:v1"), sortie 32 octets.
const derivedKey = Buffer.from(
  hkdfSync("sha256", sharedSecret, Buffer.from(sessionId, "utf8"), Buffer.from(HKDF_INFO, "utf8"), 32),
);

// Payload : "p1." + base64url(iv || ciphertext || étiquette GCM), clair = clé
// de données (32 octets), AAD liant session et utilisateur.
const cipher = createCipheriv("aes-256-gcm", derivedKey, iv);
cipher.setAAD(Buffer.from(payloadAad(sessionId, userId), "utf8"));
const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
const payload = `p1.${toBase64Url(Buffer.concat([iv, ciphertext, cipher.getAuthTag()]))}`;

// Code court : hash stocké côté serveur (le code en clair n'y va jamais).
const codeHash = createHash("sha256").update(code, "utf8").digest("hex");

// Empreinte de confirmation : 4 premiers octets de SHA256(clé publique),
// hex majuscule groupé XXXX-XXXX.
function fingerprint(publicKey) {
  const digest = createHash("sha256").update(publicKey).digest("hex").toUpperCase();
  return `${digest.slice(0, 4)}-${digest.slice(4, 8)}`;
}

const qr = `dayali-pair:v1:${sessionId}:${code}:${toBase64Url(requester.publicKey)}`;

const vectors = {
  description:
    "Vecteurs de test déterministes de l'appairage d'appareil DayaliCompagnon, " +
    "protocole p1. Données de test publiques et fixes — aucune vraie clé. Toute " +
    "implémentation (PWA TypeScript/WebCrypto, bureau Rust) doit reproduire chaque " +
    "sortie à l'octet près. Générés par companion/scripts/generate-pairing-vectors.mjs " +
    "(implémentation indépendante, node:crypto).",
  format: {
    curve:
      "ECDH P-256 (WebCrypto universel dans les navigateurs réels, Firefox/Safari " +
      "compris ; X25519 WebCrypto encore partiel)",
    publicKey: "point non compressé 65 octets (0x04 || X || Y), base64url sans padding",
    sharedSecret: "coordonnée X du point partagé ECDH, 32 octets",
    hkdf: `HKDF-SHA256, ikm = secret partagé, salt = UTF-8(sessionId), info = UTF-8("${HKDF_INFO}"), sortie 32 octets`,
    payload:
      "p1. + base64url(iv 12 octets || ciphertext || étiquette GCM 16 octets), " +
      "AES-256-GCM, clair = clé de données 32 octets, " +
      "AAD = UTF-8(dayali-companion:pairing-payload:v1:<sessionId>:<userId>)",
    shortCode:
      "8 caractères, alphabet Crockford 0123456789ABCDEFGHJKMNPQRSTVWXYZ, affiché " +
      "XXXX-XXXX ; normalisation = majuscules sans tiret/espaces ; " +
      "code_hash = hex minuscule de SHA256(UTF-8(code normalisé))",
    fingerprint:
      "SHA256(octets de la clé publique), 4 premiers octets en hex majuscule, XXXX-XXXX",
    qr: "dayali-pair:v1:<sessionId>:<code8 normalisé>:<clé publique demandeur base64url>",
  },
  inputs: {
    sessionId,
    userId,
    requesterPrivateKeyHex: toHex(requesterPrivateKey),
    approverPrivateKeyHex: toHex(approverPrivateKey),
    dataKeyHex: toHex(dataKey),
    ivHex: toHex(iv),
    code,
  },
  expected: {
    requesterPublicKeyHex: toHex(requester.publicKey),
    requesterPublicKeyB64: toBase64Url(requester.publicKey),
    approverPublicKeyHex: toHex(approver.publicKey),
    approverPublicKeyB64: toBase64Url(approver.publicKey),
    sharedSecretHex: toHex(sharedSecret),
    derivedKeyHex: toHex(derivedKey),
    payload,
    codeDisplay: `${code.slice(0, 4)}-${code.slice(4)}`,
    codeHash,
    requesterFingerprint: fingerprint(requester.publicKey),
    approverFingerprint: fingerprint(approver.publicKey),
    qr,
  },
};

const outPath = join(dirname(fileURLToPath(import.meta.url)), "..", "test-vectors", "pairing-v1.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`Vecteurs écrits : ${outPath}`);
console.log(`Payload attendu : ${payload}`);
console.log(`QR attendu : ${qr}`);
