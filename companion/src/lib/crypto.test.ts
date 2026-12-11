import { describe, expect, it } from "vitest";
import {
  AAD,
  createKeyRecord,
  decryptText,
  encryptText,
  generateDataKey,
  generateRecoveryPhrase,
  isEncrypted,
  type KdfParams,
  recoveryEntropyFromPhrase,
  rewrapWithPassphrase,
  unwrapWithPassphrase,
  unwrapWithRecovery,
  WrongSecretError,
} from "./crypto";

// Paramètres Argon2 allégés pour la vitesse des tests (la production utilise
// DEFAULT_KDF_PARAMS : 64 Mio, 3 itérations).
const TEST_KDF: KdfParams = {
  algo: "argon2id",
  memoryKiB: 8192,
  iterations: 1,
  parallelism: 1,
  hashLength: 32,
};

const PASSPHRASE = "correcte phrase de passe éè test";

describe("enveloppes de la clé de données", () => {
  it("round-trip phrase de passe : unwrap retrouve la clé exacte", async () => {
    const dataKey = generateDataKey();
    const { entropy } = generateRecoveryPhrase();
    const record = await createKeyRecord(dataKey, PASSPHRASE, entropy, TEST_KDF);

    const unwrapped = await unwrapWithPassphrase(record, PASSPHRASE);
    expect(unwrapped).toEqual(dataKey);
    expect(record.version).toBe(1);
    expect(record.kdfParams).toEqual(TEST_KDF);
    expect(isEncrypted(record.wrappedKeyPassphrase)).toBe(true);
  });

  it("mauvaise phrase de passe : rejetée", async () => {
    const dataKey = generateDataKey();
    const { entropy } = generateRecoveryPhrase();
    const record = await createKeyRecord(dataKey, PASSPHRASE, entropy, TEST_KDF);

    await expect(unwrapWithPassphrase(record, "mauvaise phrase")).rejects.toBeInstanceOf(
      WrongSecretError,
    );
  });

  it("round-trip phrase de secours : unwrap retrouve la clé exacte", async () => {
    const dataKey = generateDataKey();
    const { phrase, entropy } = generateRecoveryPhrase();
    const record = await createKeyRecord(dataKey, PASSPHRASE, entropy, TEST_KDF);

    expect(phrase.split(" ")).toHaveLength(12);
    const recoveredEntropy = recoveryEntropyFromPhrase(phrase);
    expect(recoveredEntropy).toEqual(entropy);

    const unwrapped = await unwrapWithRecovery(record, recoveredEntropy);
    expect(unwrapped).toEqual(dataKey);
  });

  it("phrase de secours invalide : rejetée avant dérivation", () => {
    expect(() =>
      recoveryEntropyFromPhrase("pas une vraie phrase de secours du tout ici"),
    ).toThrow();
    expect(() => recoveryEntropyFromPhrase("")).toThrow();
  });

  it("ré-enveloppement : nouvelle phrase de passe, secours inchangé", async () => {
    const dataKey = generateDataKey();
    const { entropy } = generateRecoveryPhrase();
    const record = await createKeyRecord(dataKey, PASSPHRASE, entropy, TEST_KDF);

    const updated = await rewrapWithPassphrase(record, dataKey, "nouvelle phrase de passe");
    expect(updated.wrappedKeyRecovery).toBe(record.wrappedKeyRecovery);
    expect(updated.recoverySalt).toBe(record.recoverySalt);
    await expect(unwrapWithPassphrase(updated, PASSPHRASE)).rejects.toBeInstanceOf(
      WrongSecretError,
    );
    expect(await unwrapWithPassphrase(updated, "nouvelle phrase de passe")).toEqual(dataKey);
    expect(await unwrapWithRecovery(updated, entropy)).toEqual(dataKey);
  });
});

describe("chiffrement de contenu", () => {
  it("round-trip d'un titre (accents et emoji)", async () => {
    const dataKey = generateDataKey();
    const title = "Réserver le train pour Noël 🎄 — départ 7 h 42";
    const stored = await encryptText(dataKey, title, AAD.reminderTitle);

    expect(isEncrypted(stored)).toBe(true);
    expect(stored).not.toContain("train");
    expect(await decryptText(dataKey, stored, AAD.reminderTitle)).toBe(title);
  });

  it("IV aléatoire : deux chiffrements du même titre diffèrent, les deux se déchiffrent", async () => {
    const dataKey = generateDataKey();
    const title = "Appeler le dentiste";
    const [a, b] = await Promise.all([
      encryptText(dataKey, title, AAD.reminderTitle),
      encryptText(dataKey, title, AAD.reminderTitle),
    ]);

    expect(a).not.toBe(b);
    expect(await decryptText(dataKey, a, AAD.reminderTitle)).toBe(title);
    expect(await decryptText(dataKey, b, AAD.reminderTitle)).toBe(title);
  });

  it("mauvaise clé ou AAD différente : rejeté", async () => {
    const dataKey = generateDataKey();
    const stored = await encryptText(dataKey, "Secret", AAD.reminderTitle);

    await expect(decryptText(generateDataKey(), stored, AAD.reminderTitle)).rejects.toBeInstanceOf(
      WrongSecretError,
    );
    await expect(decryptText(dataKey, stored, AAD.agendaTitle)).rejects.toBeInstanceOf(
      WrongSecretError,
    );
  });

  it("texte chiffré altéré : rejeté", async () => {
    const dataKey = generateDataKey();
    const stored = await encryptText(dataKey, "Intégrité", AAD.reminderTitle);
    const tampered = stored.slice(0, -2) + (stored.endsWith("A") ? "B" : "A") + stored.slice(-1);

    await expect(decryptText(dataKey, tampered, AAD.reminderTitle)).rejects.toBeInstanceOf(
      WrongSecretError,
    );
  });

  it("titre en clair hérité : détecté, pas déchiffré", async () => {
    const dataKey = generateDataKey();
    expect(isEncrypted("Titre en clair du bureau")).toBe(false);
    await expect(
      decryptText(dataKey, "Titre en clair du bureau", AAD.reminderTitle),
    ).rejects.toThrow();
  });
});
