import { describe, expect, it } from "vitest";
import vectors from "../../test-vectors/e2e-v1.json";
import {
  AAD,
  createKeyRecord,
  decryptText,
  deriveKek,
  encryptText,
  type KdfParams,
  passphraseBytes,
  recoveryEntropyFromPhrase,
  recoveryPhraseFromEntropy,
  unwrapWithPassphrase,
  unwrapWithRecovery,
} from "./crypto";

/**
 * Vecteurs de test inter-langages (companion/test-vectors/e2e-v1.json),
 * générés par une implémentation indépendante
 * (companion/scripts/generate-test-vectors.mjs, node:crypto). Ce test prouve
 * que la PWA (WebCrypto) reproduit le format e1. à l'octet près ; le bureau
 * Rust devra passer les mêmes vecteurs avant la levée du gel.
 * Paramètres Argon2 de production : ce fichier prend quelques secondes.
 */

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const { inputs, expected } = vectors;
const kdfParams = inputs.kdfParams as KdfParams;
const dataKey = hexToBytes(inputs.dataKeyHex);

describe("vecteurs e2e-v1 : dérivation", () => {
  it("phrase de passe normalisée NFKC puis UTF-8", () => {
    expect(bytesToHex(passphraseBytes(inputs.passphrase))).toBe(expected.passphraseBytesHex);
    // Forme décomposée (NFD) de la même phrase : mêmes octets après NFKC.
    expect(bytesToHex(passphraseBytes(inputs.passphrase.normalize("NFD")))).toBe(
      expected.passphraseBytesHex,
    );
  });

  it("Argon2id phrase de passe : sortie exacte", async () => {
    const kek = await deriveKek(
      passphraseBytes(inputs.passphrase),
      hexToBytes(inputs.passphraseSaltHex),
      kdfParams,
    );
    expect(bytesToHex(kek)).toBe(expected.kekPassphraseHex);
  });

  it("Argon2id entropie de secours : sortie exacte", async () => {
    const kek = await deriveKek(
      hexToBytes(inputs.recoveryEntropyHex),
      hexToBytes(inputs.recoverySaltHex),
      kdfParams,
    );
    expect(bytesToHex(kek)).toBe(expected.kekRecoveryHex);
  });

  it("phrase de secours BIP39 française depuis l'entropie, et retour", () => {
    const entropy = hexToBytes(inputs.recoveryEntropyHex);
    expect(recoveryPhraseFromEntropy(entropy)).toBe(expected.recoveryPhrase);
    expect(recoveryEntropyFromPhrase(expected.recoveryPhrase)).toEqual(entropy);
  });
});

describe("vecteurs e2e-v1 : enveloppes", () => {
  it("createKeyRecord déterministe reproduit l'enregistrement attendu", async () => {
    const record = await createKeyRecord(
      dataKey,
      inputs.passphrase,
      hexToBytes(inputs.recoveryEntropyHex),
      kdfParams,
      {
        passphraseSalt: hexToBytes(inputs.passphraseSaltHex),
        recoverySalt: hexToBytes(inputs.recoverySaltHex),
        passphraseIv: hexToBytes(inputs.passphraseIvHex),
        recoveryIv: hexToBytes(inputs.recoveryIvHex),
      },
    );
    expect(record).toEqual(expected.keyRecord);
  });

  it("déverrouillage des enveloppes attendues, deux chemins", async () => {
    const record = { ...expected.keyRecord, version: 1 as const, kdfParams };
    expect(await unwrapWithPassphrase(record, inputs.passphrase)).toEqual(dataKey);
    expect(await unwrapWithRecovery(record, hexToBytes(inputs.recoveryEntropyHex))).toEqual(
      dataKey,
    );
  });
});

describe("vecteurs e2e-v1 : titres", () => {
  it("titre de rappel chiffré à l'octet près, et déchiffré", async () => {
    const stored = await encryptText(dataKey, inputs.reminderTitle, AAD.reminderTitle, {
      iv: hexToBytes(inputs.reminderIvHex),
    });
    expect(stored).toBe(expected.reminderTitleStored);
    expect(await decryptText(dataKey, expected.reminderTitleStored, AAD.reminderTitle)).toBe(
      inputs.reminderTitle,
    );
  });

  it("titre d'agenda chiffré à l'octet près, et déchiffré", async () => {
    const stored = await encryptText(dataKey, inputs.agendaTitle, AAD.agendaTitle, {
      iv: hexToBytes(inputs.agendaIvHex),
    });
    expect(stored).toBe(expected.agendaTitleStored);
    expect(await decryptText(dataKey, expected.agendaTitleStored, AAD.agendaTitle)).toBe(
      inputs.agendaTitle,
    );
  });
});
