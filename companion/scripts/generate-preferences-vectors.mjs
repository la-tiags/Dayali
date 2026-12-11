/**
 * Génère companion/test-vectors/preferences-v1.json — le vecteur de test
 * déterministe des préférences synchronisées DayaliCompagnon (payload v1,
 * src/lib/preferences.ts, table Supabase `user_preferences`).
 *
 * Volontairement INDÉPENDANT du code de la PWA et du bureau : ce script
 * réimplémente le chiffrement depuis la spécification figée avec
 * node:crypto uniquement (AES-256-GCM). Les tests
 * companion/src/lib/preferences.test.ts (WebCrypto) vérifient ensuite que
 * l'implémentation reproduit ce vecteur à l'octet près ; le bureau devra
 * faire de même avant de toucher à de vraies données.
 *
 * Format : `e1.` + base64url(iv || ciphertext || étiquette GCM), clair =
 * JSON du payload v1 sérialisé dans l'ordre de champs figé (604 octets
 * UTF-8 pour ce vecteur), AAD = "dayali-companion:preferences:v1".
 *
 * Toutes les valeurs sont des données de test publiques et fixes : ne
 * jamais y mettre une vraie clé. Usage :
 *   cd companion && node scripts/generate-preferences-vectors.mjs
 * Ne régénérer que si le payload change de version (v:2) : modifier ce
 * vecteur sans changer de version casse le contrat entre appareils.
 */

import { createCipheriv, createDecipheriv } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AAD = "dayali-companion:preferences:v1";

const hex = (text) => Buffer.from(text, "hex");
const toHex = (bytes) => Buffer.from(bytes).toString("hex");
const toBase64Url = (bytes) => Buffer.from(bytes).toString("base64url");

// Entrées fixes (suites d'octets lisibles, aucune valeur réelle).
const dataKey = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const iv = hex("505152535455565758595a5b");

// Payload v1 dans l'ordre de champs figé : l'ordre des clés de cet objet
// est celui de la sérialisation (JSON.stringify le préserve).
const payload = {
  v: 1,
  dayStartHour: 5,
  openDashboardOnLaunch: true,
  locale: "fr-FR",
  weekStartsOn: 1,
  appearance: {
    theme: "dark",
    accentColor: "#75bde8",
    homeImageMode: "bundled",
    homeImageQuery: null,
    homeImageDim: 0.35,
    greetingVariants: true,
  },
  notifications: {
    lateNightEnabled: true,
    lateNightAfterHour: 23,
    dueRemindersEnabled: true,
    dayStartEnabled: false,
    dayStartHour: 8,
    eventsEnabled: true,
    eventsMinutesBefore: 10,
    remindersEnabled: false,
    remindersDigestHour: 18,
  },
  endOfDay: {
    enabled: true,
    proposeCarryOver: false,
  },
  quotes: {
    mode: "bundled-only",
    provider: "none",
    refreshHour: 4,
    includeCustom: true,
  },
};

const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
if (plaintext.length !== 604) {
  throw new Error(`Payload inattendu : ${plaintext.length} octets UTF-8, 604 attendus.`);
}

const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
cipher.setAAD(Buffer.from(AAD, "utf8"));
const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
const encrypted = `e1.${toBase64Url(Buffer.concat([iv, ciphertext, cipher.getAuthTag()]))}`;

// Contrôle aller-retour : le déchiffrement doit redonner le clair exact.
const packed = Buffer.from(encrypted.slice("e1.".length), "base64url");
const decipher = createDecipheriv("aes-256-gcm", dataKey, packed.subarray(0, 12));
decipher.setAAD(Buffer.from(AAD, "utf8"));
decipher.setAuthTag(packed.subarray(packed.length - 16));
const roundTrip = Buffer.concat([
  decipher.update(packed.subarray(12, packed.length - 16)),
  decipher.final(),
]);
if (!roundTrip.equals(plaintext)) {
  throw new Error("Aller-retour de déchiffrement incohérent.");
}

const vectors = {
  description:
    "Vecteur de test déterministe des préférences synchronisées DayaliCompagnon, " +
    "payload v1. Données de test publiques et fixes — aucune vraie clé. Toute " +
    "implémentation (PWA TypeScript/WebCrypto, bureau) doit reproduire la sortie " +
    "à l'octet près. Généré par companion/scripts/generate-preferences-vectors.mjs " +
    "(implémentation indépendante, node:crypto).",
  format: {
    payload:
      "JSON v:1, ordre de champs fixe : v, dayStartHour, openDashboardOnLaunch, " +
      "locale, weekStartsOn, appearance{theme, accentColor, homeImageMode, " +
      "homeImageQuery, homeImageDim, greetingVariants}, notifications{" +
      "lateNightEnabled, lateNightAfterHour, dueRemindersEnabled, dayStartEnabled, " +
      "dayStartHour, eventsEnabled, eventsMinutesBefore, remindersEnabled, " +
      "remindersDigestHour}, endOfDay{enabled, proposeCarryOver}, quotes{mode, " +
      "provider, refreshHour, includeCustom}",
    encryption:
      "e1. + base64url(iv 12 octets || ciphertext || étiquette GCM 16 octets), " +
      `AES-256-GCM, clair = JSON UTF-8 du payload, AAD = UTF-8("${AAD}")`,
    table: "user_preferences (user_id, encrypted_payload, updated_at)",
  },
  inputs: {
    dataKeyHex: toHex(dataKey),
    ivHex: toHex(iv),
    aad: AAD,
    payload,
    payloadJson: plaintext.toString("utf8"),
    payloadUtf8Bytes: plaintext.length,
  },
  expected: {
    encrypted,
  },
};

const outPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-vectors",
  "preferences-v1.json",
);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`Vecteurs écrits : ${outPath}`);
console.log(`Payload : ${plaintext.length} octets UTF-8`);
console.log(`Chiffré attendu : ${encrypted}`);
