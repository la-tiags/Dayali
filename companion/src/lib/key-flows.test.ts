import { describe, expect, it } from "vitest";
import {
  AAD,
  createKeyRecord,
  decryptText,
  encryptText,
  generateDataKey,
  generateRecoveryPhrase,
  type KdfParams,
  unwrapWithPassphrase,
} from "./crypto";
import {
  createDeviceKeyManager,
  type DeviceKeyManager,
  type DeviceKeyStore,
  type StoredDeviceKey,
} from "./device-key";
import { FakeSupabase } from "./fake-supabase.test-helper";
import {
  approvePairingFromDevice,
  completePairing,
  createFirstDeviceKeys,
  finishStoringDeviceKey,
  type KeyFlowDeps,
  recoverWithPhrase,
  regenerateRecoveryPhrase,
  removeThisDevice,
  resolveDevice,
  retryRemovePassphraseEnvelope,
  signOutAndForgetDevice,
  transitionLegacy,
} from "./key-flows";
import { fetchKeyRecord, insertKeyRecord } from "./keys";
import { createPairingClient, defaultDeviceLabel } from "./pairing-client";

/**
 * Flux complets du nouveau modèle sur faux client Supabase en mémoire :
 * deux « appareils » (deux magasins de clé distincts, même compte, même
 * faux serveur). Aucune écriture Supabase réelle.
 */

const TEST_KDF: KdfParams = {
  algo: "argon2id",
  memoryKiB: 8192,
  iterations: 1,
  parallelism: 1,
  hashLength: 32,
};

const USER_ID = "11111111-2222-4333-8444-555555555555";
const PASSPHRASE = "correcte phrase de passe éè test";

class MemoryStore implements DeviceKeyStore {
  entries = new Map<string, StoredDeviceKey>();
  failDelete = false;
  async get(userId: string): Promise<StoredDeviceKey | null> {
    const entry = this.entries.get(userId);
    return entry ? structuredClone(entry) : null;
  }
  async put(entry: StoredDeviceKey): Promise<void> {
    this.entries.set(entry.userId, structuredClone(entry));
  }
  async delete(userId: string): Promise<void> {
    if (this.failDelete) throw new Error("suppression refusée (test)");
    this.entries.delete(userId);
  }
}

interface Device {
  deps: KeyFlowDeps;
  store: MemoryStore;
  deviceKeys: DeviceKeyManager;
}

/** Horloge mutable partagée, pour tester l'expiration des codes. */
function makeWorld() {
  const db = new FakeSupabase();
  let clock = new Date("2026-12-11T12:00:00.000Z");
  const now = () => new Date(clock);
  const advanceMinutes = (minutes: number) => {
    clock = new Date(clock.getTime() + minutes * 60_000);
  };
  function device(): Device {
    const store = new MemoryStore();
    const deviceKeys = createDeviceKeyManager(store, now);
    return {
      store,
      deviceKeys,
      deps: {
        supabase: db.client,
        userId: USER_ID,
        deviceKeys,
        pairing: createPairingClient({ supabase: db.client, userId: USER_ID, now }),
      },
    };
  }
  return { db, device, advanceMinutes };
}

/** Premier appareil complet : création auto, phrase confirmée, clé stockée. */
async function firstDevice(world: ReturnType<typeof makeWorld>) {
  const deviceA = world.device();
  expect((await resolveDevice(deviceA.deps)).kind).toBe("first-device");
  const created = await createFirstDeviceKeys(deviceA.deps);
  const stored = await finishStoringDeviceKey(deviceA.deps, created.record, created.rawDataKey);
  expect(stored.storedOnDevice).toBe(true);
  return { deviceA, record: created.record, recoveryPhrase: created.recoveryPhrase };
}

describe("premier appareil et appareil connu", () => {
  it("création automatique v2, phrase une fois, entrée directe ensuite", async () => {
    const world = makeWorld();
    const { deviceA, record, recoveryPhrase } = await firstDevice(world);

    expect(recoveryPhrase.split(" ")).toHaveLength(12);
    const row = world.db.table("user_keys")[0];
    expect(row?.version).toBe(2);
    expect(row?.wrapped_key_passphrase).toBeNull();
    expect(row?.passphrase_salt).toBeNull();
    expect(row?.wrapped_key_recovery).toBe(record.wrappedKeyRecovery);

    const resolution = await resolveDevice(deviceA.deps);
    expect(resolution.kind).toBe("ready");
    if (resolution.kind === "ready") expect(resolution.legacyEnvelope).toBe(false);
  });

  it("second premier appareil : doublon refusé explicitement", async () => {
    const world = makeWorld();
    await firstDevice(world);
    const deviceB = world.device();
    await expect(createFirstDeviceKeys(deviceB.deps)).rejects.toThrow(/existent déjà/);
  });

  it("verrouillage de confidentialité : mémoire effacée, redéverrouillage sans secret", async () => {
    const world = makeWorld();
    const { deviceA, record } = await firstDevice(world);
    const raw = await deviceA.deviceKeys.unwrapRawForPairing({ userId: USER_ID, record });
    const title = await encryptText(raw, "À relire après verrouillage", AAD.reminderTitle);
    raw.fill(0);

    // Verrouiller = oublier la clé en mémoire ; l'entrée appareil survit.
    expect(deviceA.store.entries.size).toBe(1);
    const restored = await deviceA.deviceKeys.restore({ userId: USER_ID, record });
    expect(restored).not.toBeNull();
    expect(await decryptText(restored as CryptoKey, title, AAD.reminderTitle)).toBe(
      "À relire après verrouillage",
    );
  });
});

describe("appairage complet entre deux appareils", () => {
  it("demande, confirmation par code, approbation, réclamation, entrée directe", async () => {
    const world = makeWorld();
    const { deviceA, record } = await firstDevice(world);
    const deviceB = world.device();
    expect((await resolveDevice(deviceB.deps)).kind).toBe("pairing-required");

    const request = await deviceB.deps.pairing.startPairing({ deviceLabel: "Firefox sur Linux" });
    expect(request.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(request.qrPayload.startsWith("dayali-pair:v1:")).toBe(true);

    // Le code seul ne donne jamais la clé : pas d'approbation, pas de clé.
    await expect(deviceB.deps.pairing.claimPairing(request)).rejects.toThrow(
      /pas encore été approuvée/,
    );
    expect(await deviceB.deps.pairing.pollPairing(request)).toBe("pending");

    const lookup = await deviceA.deps.pairing.lookupPairing(request.code);
    expect(lookup.deviceLabel).toBe("Firefox sur Linux");
    expect(lookup.fingerprint).toBe(request.fingerprint);

    await approvePairingFromDevice(deviceA.deps, record, lookup);
    expect(await deviceB.deps.pairing.pollPairing(request)).toBe("approved");

    const stored = await completePairing(deviceB.deps, record, request);
    expect(stored.storedOnDevice).toBe(true);
    // Session réclamée puis supprimée du relais.
    expect(world.db.table("pairing_sessions")).toHaveLength(0);
    expect((await resolveDevice(deviceB.deps)).kind).toBe("ready");

    // Même clé des deux côtés : B déchiffre ce que A chiffre.
    const rawA = await deviceA.deviceKeys.unwrapRawForPairing({ userId: USER_ID, record });
    const title = await encryptText(rawA, "Partagé entre appareils", AAD.reminderTitle);
    rawA.fill(0);
    const restoredB = await deviceB.deviceKeys.restore({ userId: USER_ID, record });
    expect(await decryptText(restoredB as CryptoKey, title, AAD.reminderTitle)).toBe(
      "Partagé entre appareils",
    );
  });

  it("recherche par chaîne QR scannée", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    const deviceB = world.device();
    const request = await deviceB.deps.pairing.startPairing();
    const lookup = await deviceA.deps.pairing.lookupPairing(request.qrPayload);
    expect(lookup.sessionId).toBe(request.sessionId);
    expect(lookup.fingerprint).toBe(request.fingerprint);
  });

  it("approbation annulée : rien n'est déposé, la demande expire proprement", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    const deviceB = world.device();
    const request = await deviceB.deps.pairing.startPairing();

    // L'approbateur regarde, puis annule : aucun payload côté serveur.
    await deviceA.deps.pairing.lookupPairing(request.code);
    const row = world.db.table("pairing_sessions")[0];
    expect(row?.status).toBe("pending");
    expect(row?.encrypted_payload).toBeNull();
    await expect(deviceB.deps.pairing.claimPairing(request)).rejects.toThrow(/pas encore/);

    // Le demandeur annule sa demande : le code ne désigne plus rien.
    expect(await deviceB.deps.pairing.cancelPairing(request)).toBe(true);
    await expect(deviceA.deps.pairing.lookupPairing(request.code)).rejects.toThrow(
      /Aucune demande/,
    );
  });

  it("code expiré : recherche, approbation et réclamation refusées", async () => {
    const world = makeWorld();
    const { deviceA, record } = await firstDevice(world);
    const deviceB = world.device();
    const request = await deviceB.deps.pairing.startPairing();
    const lookup = await deviceA.deps.pairing.lookupPairing(request.code);

    world.advanceMinutes(6);
    expect(await deviceB.deps.pairing.pollPairing(request)).toBe("expired");
    await expect(deviceA.deps.pairing.lookupPairing(request.code)).rejects.toThrow(/expiré/);
    await expect(approvePairingFromDevice(deviceA.deps, record, lookup)).rejects.toThrow(/expiré/);
    await expect(deviceB.deps.pairing.claimPairing(request)).rejects.toThrow(/expiré/);
    expect(deviceB.store.entries.size).toBe(0);
  });

  it("code réutilisé : seconde approbation et seconde réclamation refusées", async () => {
    const world = makeWorld();
    const { deviceA, record } = await firstDevice(world);
    const deviceB = world.device();
    const request = await deviceB.deps.pairing.startPairing();
    const lookup = await deviceA.deps.pairing.lookupPairing(request.code);
    await approvePairingFromDevice(deviceA.deps, record, lookup);

    // Déjà approuvée : ni re-recherche, ni ré-approbation.
    await expect(deviceA.deps.pairing.lookupPairing(request.code)).rejects.toThrow(
      /déjà été approuvée/,
    );
    await expect(approvePairingFromDevice(deviceA.deps, record, lookup)).rejects.toThrow(/déjà/);

    await completePairing(deviceB.deps, record, request);
    await expect(deviceB.deps.pairing.claimPairing(request)).rejects.toThrow(/n'existe plus|déjà/);
  });

  it("code faux ou inconnu : refus explicite, sans session touchée", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    await expect(deviceA.deps.pairing.lookupPairing("pas un code")).rejects.toThrow(/invalide/);
    await expect(deviceA.deps.pairing.lookupPairing("AAAA-AAAA")).rejects.toThrow(/Aucune demande/);
  });

  it("substitution de clé publique après confirmation : approbation refusée", async () => {
    const world = makeWorld();
    const { deviceA, record } = await firstDevice(world);
    const deviceB = world.device();
    const request = await deviceB.deps.pairing.startPairing();
    const lookup = await deviceA.deps.pairing.lookupPairing(request.code);

    const row = world.db.table("pairing_sessions")[0] as Record<string, unknown>;
    row.public_key = "A".repeat(87);
    await expect(approvePairingFromDevice(deviceA.deps, record, lookup)).rejects.toThrow(
      /a changé depuis la confirmation/,
    );
    expect(row.encrypted_payload).toBeNull();
  });

  it("QR au code falsifié : compté dans attempts et refusé ; plafond atteint = abandon", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    const deviceB = world.device();
    const request = await deviceB.deps.pairing.startPairing();
    const parts = request.qrPayload.split(":");
    parts[3] = parts[3] === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA";
    await expect(deviceA.deps.pairing.lookupPairing(parts.join(":"))).rejects.toThrow(
      /ne correspond pas au QR/,
    );
    expect(world.db.table("pairing_sessions")[0]?.attempts).toBe(1);

    const row = world.db.table("pairing_sessions")[0] as Record<string, unknown>;
    row.attempts = 5;
    await expect(deviceA.deps.pairing.lookupPairing(request.code)).rejects.toThrow(
      /Trop de codes faux/,
    );
  });

  it("étiquette d'appareil prudente déduite du navigateur", () => {
    expect(
      defaultDeviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"),
    ).toBe("Firefox sur Linux");
    expect(
      defaultDeviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605 Safari/604"),
    ).toBe("Safari sur iPhone/iPad");
    expect(defaultDeviceLabel("")).toBe("Navigateur sur appareil inconnu");
  });
});

describe("récupération par phrase de secours et régénération", () => {
  it("mauvaise phrase refusée, bonne phrase stocke la clé sur le nouvel appareil", async () => {
    const world = makeWorld();
    const { record, recoveryPhrase } = await firstDevice(world);
    const deviceB = world.device();

    const wrong = generateRecoveryPhrase().phrase;
    await expect(recoverWithPhrase(deviceB.deps, record, wrong)).rejects.toThrow(
      /ne correspond pas à ce compte/,
    );
    await expect(recoverWithPhrase(deviceB.deps, record, "pas douze mots")).rejects.toThrow(
      /Phrase de secours invalide/,
    );
    expect(deviceB.store.entries.size).toBe(0);

    const stored = await recoverWithPhrase(deviceB.deps, record, recoveryPhrase);
    expect(stored.storedOnDevice).toBe(true);
    expect((await resolveDevice(deviceB.deps)).kind).toBe("ready");
  });

  it("régénération : ancienne phrase morte, nouvelle valable, autres appareils à réappairer", async () => {
    const world = makeWorld();
    const { deviceA, record, recoveryPhrase } = await firstDevice(world);
    const deviceB = world.device();
    await recoverWithPhrase(deviceB.deps, record, recoveryPhrase);

    const regenerated = await regenerateRecoveryPhrase(deviceB.deps, record);
    expect(regenerated.recoveryPhrase).not.toBe(recoveryPhrase);
    expect((await resolveDevice(deviceB.deps)).kind).toBe("ready");

    // L'appareil A, empreinte périmée, devra être réappairé.
    expect((await resolveDevice(deviceA.deps)).kind).toBe("pairing-required");
    expect(deviceA.store.entries.size).toBe(0);

    const deviceC = world.device();
    await expect(
      recoverWithPhrase(deviceC.deps, regenerated.record, recoveryPhrase),
    ).rejects.toThrow(/ne correspond pas/);
    const stored = await recoverWithPhrase(
      deviceC.deps,
      regenerated.record,
      regenerated.recoveryPhrase,
    );
    expect(stored.storedOnDevice).toBe(true);
  });
});

describe("transition legacy", () => {
  async function legacyWorld() {
    const world = makeWorld();
    const rawDataKey = generateDataKey();
    const recovery = generateRecoveryPhrase();
    const legacyRecord = await createKeyRecord(rawDataKey, PASSPHRASE, recovery.entropy, TEST_KDF);
    const deviceA = world.device();
    await insertKeyRecord(world.db.client, USER_ID, legacyRecord);
    return { world, deviceA, legacyRecord, recoveryPhrase: recovery.phrase };
  }

  it("succès : phrase une dernière fois, enveloppe supprimée, entrée directe ensuite", async () => {
    const { world, deviceA, legacyRecord } = await legacyWorld();
    expect((await resolveDevice(deviceA.deps)).kind).toBe("legacy-transition");

    await expect(transitionLegacy(deviceA.deps, legacyRecord, "mauvaise phrase")).rejects.toThrow(
      /Phrase de passe incorrecte/,
    );
    expect(world.db.table("user_keys")[0]?.version).toBe(1);

    const result = await transitionLegacy(deviceA.deps, legacyRecord, PASSPHRASE);
    expect(result.legacyEnvelope).toBe(false);
    expect(result.storedOnDevice).toBe(true);
    expect(result.warning).toBeNull();
    const row = world.db.table("user_keys")[0];
    expect(row?.version).toBe(2);
    expect(row?.wrapped_key_passphrase).toBeNull();
    expect(row?.passphrase_salt).toBeNull();

    const resolution = await resolveDevice(deviceA.deps);
    expect(resolution.kind).toBe("ready");
    if (resolution.kind === "ready") {
      await expect(unwrapWithPassphrase(resolution.record, PASSPHRASE)).rejects.toThrow(
        /plus de phrase de passe/,
      );
    }
  });

  it("échec de suppression serveur : déverrouillé quand même, réessai proposé et réussi", async () => {
    const { world, deviceA, legacyRecord } = await legacyWorld();
    world.db.failNext("user_keys", "update", "panne réseau simulée");

    const result = await transitionLegacy(deviceA.deps, legacyRecord, PASSPHRASE);
    expect(result.legacyEnvelope).toBe(true);
    expect(result.storedOnDevice).toBe(true);
    expect(result.warning).toMatch(/n'a pas pu être supprimée/);

    // Prochain chargement : entrée directe, pas de phrase redemandée,
    // transition toujours signalée.
    const resolution = await resolveDevice(deviceA.deps);
    expect(resolution.kind).toBe("ready");
    if (resolution.kind !== "ready") throw new Error("résolution inattendue");
    expect(resolution.legacyEnvelope).toBe(true);

    const retried = await retryRemovePassphraseEnvelope(deviceA.deps, resolution.record);
    expect(retried.legacyEnvelope).toBe(false);
    expect(world.db.table("user_keys")[0]?.version).toBe(2);
    const after = await resolveDevice(deviceA.deps);
    expect(after.kind).toBe("ready");
    if (after.kind === "ready") expect(after.legacyEnvelope).toBe(false);
  });

  it("lecture v1/v2 et enregistrement incohérent refusé", async () => {
    const { world, legacyRecord } = await legacyWorld();
    expect(await fetchKeyRecord(world.db.client, USER_ID)).toEqual(legacyRecord);

    const row = world.db.table("user_keys")[0] as Record<string, unknown>;
    row.version = 2; // v2 avec enveloppe phrase de passe : incohérent
    await expect(fetchKeyRecord(world.db.client, USER_ID)).rejects.toThrow(/incohérent/);
    row.version = 3;
    await expect(fetchKeyRecord(world.db.client, USER_ID)).rejects.toThrow(/non prise en charge/);
  });
});

describe("retrait d'appareil et déconnexion", () => {
  it("retirer cet appareil : clé locale supprimée, retour par appairage", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    await removeThisDevice(deviceA.deps);
    expect(deviceA.store.entries.size).toBe(0);
    expect((await resolveDevice(deviceA.deps)).kind).toBe("pairing-required");
  });

  it("déconnexion : clé locale supprimée et session fermée", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    let signedOut = false;
    const { warning } = await signOutAndForgetDevice(deviceA.deps, async () => {
      signedOut = true;
    });
    expect(warning).toBeNull();
    expect(signedOut).toBe(true);
    expect(deviceA.store.entries.size).toBe(0);
  });

  it("déconnexion avec suppression impossible : session fermée quand même, avertissement clair", async () => {
    const world = makeWorld();
    const { deviceA } = await firstDevice(world);
    deviceA.store.failDelete = true;
    let signedOut = false;
    const { warning } = await signOutAndForgetDevice(deviceA.deps, async () => {
      signedOut = true;
    });
    expect(signedOut).toBe(true);
    expect(warning).toMatch(/n'a pas pu être supprimée/);
  });
});
