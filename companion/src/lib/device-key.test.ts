import { describe, expect, it } from "vitest";
import {
  AAD,
  createKeyRecord,
  createKeyRecordWithoutPassphrase,
  decryptText,
  encryptText,
  generateDataKey,
  generateRecoveryPhrase,
  importDataKey,
  isEncrypted,
  isNonExtractableDataKey,
  type KdfParams,
  type KeyRecord,
  keyRecordFingerprint,
  rewrapWithRecovery,
} from "./crypto";
import {
  createDeviceKeyManager,
  createIndexedDbDeviceKeyStore,
  type DeviceKeyStore,
  type StoredDeviceKey,
  type StoredDeviceKeyV1,
  type StoredDeviceKeyV2,
} from "./device-key";

const TEST_KDF: KdfParams = {
  algo: "argon2id",
  memoryKiB: 8192,
  iterations: 1,
  parallelism: 1,
  hashLength: 32,
};

const USER_A = "11111111-2222-4333-8444-555555555555";
const USER_B = "99999999-8888-4777-a666-555555555555";
const PASSPHRASE = "correcte phrase de passe éè test";

/** Magasin mémoire qui clone comme IndexedDB (structured clone). */
class MemoryStore implements DeviceKeyStore {
  entries = new Map<string, StoredDeviceKey>();
  failNextPut = false;

  async get(userId: string): Promise<StoredDeviceKey | null> {
    const entry = this.entries.get(userId);
    return entry ? structuredClone(entry) : null;
  }
  async put(entry: StoredDeviceKey): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error("stockage refusé (test)");
    }
    this.entries.set(entry.userId, structuredClone(entry));
  }
  async delete(userId: string): Promise<void> {
    this.entries.delete(userId);
  }
}

async function fixture() {
  const rawDataKey = generateDataKey();
  const { entropy } = generateRecoveryPhrase();
  const record = await createKeyRecordWithoutPassphrase(rawDataKey, entropy, TEST_KDF);
  const store = new MemoryStore();
  const manager = createDeviceKeyManager(store, () => new Date("2026-12-11T12:00:00.000Z"));
  return { rawDataKey, record, store, manager };
}

/** Entrée v1 (ancien opt-in) cohérente avec l'enregistrement donné. */
async function legacyEntry(
  userId: string,
  record: KeyRecord,
  rawDataKey: Uint8Array,
): Promise<StoredDeviceKeyV1> {
  const key = await importDataKey(rawDataKey);
  return {
    version: 1,
    userId,
    keyRecordFingerprint: await keyRecordFingerprint(record),
    key,
    check: await encryptText(key, `dayali-device-unlock:${userId}`, AAD.deviceUnlockCheck),
    createdAt: "2026-12-11T12:00:00.000Z",
  };
}

describe("clé d'appareil v2 (toujours stockée, enveloppée)", () => {
  it("store : enveloppe e1. par clé d'appareil non extractible, restore déchiffre", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    const storedTitle = await encryptText(rawDataKey, "Secret appareil", AAD.reminderTitle);

    const dataKey = await manager.store({ userId: USER_A, record, rawDataKey });
    expect(isNonExtractableDataKey(dataKey)).toBe(true);

    const entry = store.entries.get(USER_A) as StoredDeviceKeyV2;
    expect(entry.version).toBe(2);
    expect(entry.wrapKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", entry.wrapKey)).rejects.toThrow();
    expect(isEncrypted(entry.wrappedDataKey)).toBe(true);
    expect(entry.wrappedDataKey).not.toContain("Secret");

    const restored = await manager.restore({ userId: USER_A, record });
    expect(restored).not.toBeNull();
    expect(isNonExtractableDataKey(restored)).toBe(true);
    expect(await decryptText(restored as CryptoKey, storedTitle, AAD.reminderTitle)).toBe(
      "Secret appareil",
    );
  });

  it("unwrapRawForPairing : octets bruts exacts pour approuver un appairage", async () => {
    const { rawDataKey, record, manager } = await fixture();
    await manager.store({ userId: USER_A, record, rawDataKey });

    const raw = await manager.unwrapRawForPairing({ userId: USER_A, record });
    expect(raw).toEqual(rawDataKey);
  });

  it("unwrapRawForPairing sans clé valide : refus explicite", async () => {
    const { record, manager } = await fixture();
    await expect(manager.unwrapRawForPairing({ userId: USER_A, record })).rejects.toThrow(
      /pas de clé valide/,
    );
  });

  it("isolation par userId : l'autre compte ne bénéficie pas de la clé", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.store({ userId: USER_A, record, rawDataKey });

    expect(await manager.restore({ userId: USER_B, record })).toBeNull();
    expect(store.entries.has(USER_A)).toBe(true);
    expect(await manager.restore({ userId: USER_A, record })).not.toBeNull();
  });

  it("forget supprime l'entrée (retrait d'appareil / déconnexion), idempotent", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.store({ userId: USER_A, record, rawDataKey });
    await manager.forget(USER_A);
    expect(store.entries.size).toBe(0);
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    await manager.forget(USER_A);
  });

  it("phrase de secours régénérée ailleurs : empreinte différente, entrée invalidée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.store({ userId: USER_A, record, rawDataKey });

    const regenerated = await rewrapWithRecovery(
      record,
      rawDataKey,
      generateRecoveryPhrase().entropy,
    );
    expect(await manager.restore({ userId: USER_A, record: regenerated })).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("entrée corrompue (enveloppe altérée) : supprimée, restauration refusée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.store({ userId: USER_A, record, rawDataKey });
    const entry = store.entries.get(USER_A) as StoredDeviceKeyV2;
    entry.wrappedDataKey = await encryptText(
      await importDataKey(generateDataKey()),
      "pas la clé",
      `${AAD.deviceWrap}:${USER_A}`,
    );
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("entrée corrompue (contrôle altéré) : supprimée, restauration refusée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.store({ userId: USER_A, record, rawDataKey });
    const entry = store.entries.get(USER_A) as StoredDeviceKeyV2;
    entry.check = await encryptText(
      await importDataKey(generateDataKey()),
      "pas le bon contrôle",
      AAD.deviceUnlockCheck,
    );
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("échec de stockage : erreur explicite, octets bruts intacts pour réessayer", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    const rawCopy = new Uint8Array(rawDataKey);
    store.failNextPut = true;
    await expect(manager.store({ userId: USER_A, record, rawDataKey })).rejects.toThrow(
      /stockage refusé/,
    );
    expect(rawDataKey).toEqual(rawCopy);
    expect(store.entries.size).toBe(0);
    // Réessai : stockage réussi, restauration possible.
    await manager.store({ userId: USER_A, record, rawDataKey });
    expect(await manager.restore({ userId: USER_A, record })).not.toBeNull();
  });
});

describe("entrées v1 (ancien opt-in) dans le nouveau modèle", () => {
  it("compte legacy, empreinte cohérente : jamais restaurée, conservée pour la transition", async () => {
    const rawDataKey = generateDataKey();
    const { entropy } = generateRecoveryPhrase();
    const legacyRecord = await createKeyRecord(rawDataKey, PASSPHRASE, entropy, TEST_KDF);
    const store = new MemoryStore();
    const manager = createDeviceKeyManager(store);
    store.entries.set(USER_A, await legacyEntry(USER_A, legacyRecord, rawDataKey));

    expect(await manager.restore({ userId: USER_A, record: legacyRecord })).toBeNull();
    // Conservée : la transition la remplacera par une entrée v2.
    expect(store.entries.has(USER_A)).toBe(true);
    await expect(
      manager.unwrapRawForPairing({ userId: USER_A, record: legacyRecord }),
    ).rejects.toThrow(/pas de clé valide/);
  });

  it("empreinte incohérente : invalidée et supprimée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    const other = await createKeyRecordWithoutPassphrase(
      generateDataKey(),
      generateRecoveryPhrase().entropy,
      TEST_KDF,
    );
    store.entries.set(USER_A, await legacyEntry(USER_A, other, rawDataKey));

    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("compte déjà en v2 : entrée v1 jamais restaurée ni conservée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    store.entries.set(USER_A, await legacyEntry(USER_A, record, rawDataKey));

    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    expect(store.entries.size).toBe(0);
  });
});

// --- Fausse IndexedDB minimale : exerce le vrai wrapper de production ---
// (ouverture, upgrade, transactions, structured clone des CryptoKey).
// Ne prouve pas le comportement d'un navigateur réel : à valider sur
// téléphone/desktop après déploiement (voir rapport de tranche).

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}

class FakeObjectStore {
  constructor(
    private data: Map<string, StoredDeviceKey>,
    private transaction: FakeTransaction,
  ) {}
  get(userId: string): FakeRequest<StoredDeviceKey | undefined> {
    const request = new FakeRequest<StoredDeviceKey | undefined>();
    queueMicrotask(() => {
      const entry = this.data.get(userId);
      request.result = entry ? structuredClone(entry) : undefined;
      request.onsuccess?.();
    });
    return request;
  }
  put(entry: StoredDeviceKey): FakeRequest<string> {
    const request = new FakeRequest<string>();
    queueMicrotask(() => {
      this.data.set(entry.userId, structuredClone(entry));
      request.result = entry.userId;
      request.onsuccess?.();
      this.transaction.complete();
    });
    return request;
  }
  delete(userId: string): FakeRequest<undefined> {
    const request = new FakeRequest<undefined>();
    queueMicrotask(() => {
      this.data.delete(userId);
      request.result = undefined;
      request.onsuccess?.();
      this.transaction.complete();
    });
    return request;
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  constructor(private data: Map<string, StoredDeviceKey>) {}
  objectStore(): FakeObjectStore {
    return new FakeObjectStore(this.data, this);
  }
  complete(): void {
    queueMicrotask(() => this.oncomplete?.());
  }
}

class FakeDatabase {
  data = new Map<string, StoredDeviceKey>();
  objectStoreNames = { contains: (name: string) => name === "device-keys" && this.created };
  private created = false;
  createObjectStore(): void {
    this.created = true;
  }
  transaction(): FakeTransaction {
    return new FakeTransaction(this.data);
  }
}

function fakeIndexedDb(): IDBFactory {
  const db = new FakeDatabase();
  return {
    open: () => {
      const request = new FakeRequest<FakeDatabase>();
      queueMicrotask(() => {
        request.result = db;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe("wrapper IndexedDB (fausse base, structured clone)", () => {
  it("put/get/delete d'une entrée v2 via le wrapper de production", async () => {
    const { rawDataKey, record } = await fixture();
    const store = createIndexedDbDeviceKeyStore(fakeIndexedDb());
    const manager = createDeviceKeyManager(store);

    await manager.store({ userId: USER_A, record, rawDataKey });
    const restored = await manager.restore({ userId: USER_A, record });
    expect(restored).not.toBeNull();
    expect(isNonExtractableDataKey(restored)).toBe(true);

    await manager.forget(USER_A);
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
  });

  it("base absente et listable : get/delete ne créent pas de base vide", async () => {
    let openCalls = 0;
    const factory = {
      databases: async () => [],
      open: () => {
        openCalls += 1;
        throw new Error("open ne doit pas être appelé");
      },
    } as unknown as IDBFactory;
    const store = createIndexedDbDeviceKeyStore(factory);
    expect(await store.get(USER_A)).toBeNull();
    await store.delete(USER_A);
    expect(openCalls).toBe(0);
  });

  it("IndexedDB absente : erreur explicite, pas de faux succès", async () => {
    const store = createIndexedDbDeviceKeyStore(undefined);
    await expect(store.get(USER_A)).rejects.toThrow(/IndexedDB indisponible/);
  });
});
