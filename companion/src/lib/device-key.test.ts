import { describe, expect, it } from "vitest";
import {
  AAD,
  createKeyRecord,
  decryptText,
  encryptText,
  generateDataKey,
  generateRecoveryPhrase,
  importDataKey,
  isNonExtractableDataKey,
  type KdfParams,
  rewrapWithPassphrase,
} from "./crypto";
import {
  createDeviceKeyManager,
  createIndexedDbDeviceKeyStore,
  type DeviceKeyStore,
  type StoredDeviceKey,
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
  const record = await createKeyRecord(rawDataKey, PASSPHRASE, entropy, TEST_KDF);
  const store = new MemoryStore();
  const manager = createDeviceKeyManager(store, () => new Date("2026-12-11T12:00:00.000Z"));
  return { rawDataKey, record, store, manager };
}

describe("clé d'appareil opt-in (device-key)", () => {
  it("opt-in coché : stocke une CryptoKey non extractible, restaure et déchiffre", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    const storedTitle = await encryptText(rawDataKey, "Secret appareil", AAD.reminderTitle);

    const dataKey = await manager.finishUnlock({
      userId: USER_A,
      record,
      rawDataKey,
      remember: true,
    });
    expect(isNonExtractableDataKey(dataKey)).toBe(true);
    expect(store.entries.size).toBe(1);
    const entry = store.entries.get(USER_A);
    expect(entry?.key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", entry?.key as CryptoKey)).rejects.toThrow();

    const restored = await manager.restore({ userId: USER_A, record });
    expect(restored).not.toBeNull();
    expect(isNonExtractableDataKey(restored)).toBe(true);
    expect(await decryptText(restored as CryptoKey, storedTitle, AAD.reminderTitle)).toBe(
      "Secret appareil",
    );
  });

  it("opt-in décoché : rien n'est stocké, et une entrée existante est supprimée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();

    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: false });
    expect(store.entries.size).toBe(0);
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();

    // Entrée préexistante + déverrouillage manuel case décochée = suppression.
    const dataKey = await importDataKey(rawDataKey);
    await manager.remember({ userId: USER_A, record, dataKey });
    expect(store.entries.size).toBe(1);
    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: false });
    expect(store.entries.size).toBe(0);
  });

  it("isolation par userId : l'autre compte ne bénéficie pas du déverrouillage", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true });

    expect(await manager.restore({ userId: USER_B, record })).toBeNull();
    // L'entrée de A n'a pas été touchée par la tentative de B.
    expect(store.entries.has(USER_A)).toBe(true);
    expect(await manager.restore({ userId: USER_A, record })).not.toBeNull();
  });

  it("forget supprime l'entrée (verrouillage / déconnexion)", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true });
    await manager.forget(USER_A);
    expect(store.entries.size).toBe(0);
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    // Idempotent.
    await manager.forget(USER_A);
  });

  it("phrase changée ailleurs : empreinte différente, entrée invalidée et supprimée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true });

    const changedElsewhere = await rewrapWithPassphrase(record, rawDataKey, "autre phrase longue");
    expect(await manager.restore({ userId: USER_A, record: changedElsewhere })).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("récupération + nouvelle phrase avec opt-in : entrée réécrite pour les nouvelles enveloppes", async () => {
    const { rawDataKey, record, manager } = await fixture();
    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true });

    const updated = await rewrapWithPassphrase(record, rawDataKey, "nouvelle phrase longue");
    await manager.finishUnlock({
      userId: USER_A,
      record: updated,
      rawDataKey,
      remember: true,
    });
    expect(await manager.restore({ userId: USER_A, record: updated })).not.toBeNull();
    // Les anciennes enveloppes ne restaurent plus rien (et invalident).
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
  });

  it("entrée corrompue ou altérée : supprimée, restauration refusée", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true });
    const entry = store.entries.get(USER_A) as StoredDeviceKey;
    entry.check = await encryptText(
      await importDataKey(generateDataKey()),
      "pas le bon contrôle",
      AAD.deviceUnlockCheck,
    );
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("clé extractible refusée à la mémorisation", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    const extractable = await crypto.subtle.importKey(
      "raw",
      rawDataKey as BufferSource,
      { name: "AES-GCM" },
      true,
      ["encrypt", "decrypt"],
    );
    await expect(
      manager.remember({ userId: USER_A, record, dataKey: extractable }),
    ).rejects.toThrow(/non extractible/);
    expect(store.entries.size).toBe(0);
  });

  it("échec de stockage : erreur explicite, octets bruts intacts pour réessayer décoché", async () => {
    const { rawDataKey, record, store, manager } = await fixture();
    const rawCopy = new Uint8Array(rawDataKey);
    store.failNextPut = true;
    await expect(
      manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true }),
    ).rejects.toThrow(/stockage refusé/);
    expect(rawDataKey).toEqual(rawCopy);
    expect(store.entries.size).toBe(0);
    // Réessai case décochée : déverrouillage mémoire seule, rien stocké.
    const dataKey = await manager.finishUnlock({
      userId: USER_A,
      record,
      rawDataKey,
      remember: false,
    });
    expect(isNonExtractableDataKey(dataKey)).toBe(true);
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
  it("put/get/delete d'une CryptoKey non extractible via le wrapper de production", async () => {
    const { rawDataKey, record } = await fixture();
    const store = createIndexedDbDeviceKeyStore(fakeIndexedDb());
    const manager = createDeviceKeyManager(store);

    await manager.finishUnlock({ userId: USER_A, record, rawDataKey, remember: true });
    const restored = await manager.restore({ userId: USER_A, record });
    expect(restored).not.toBeNull();
    expect(isNonExtractableDataKey(restored)).toBe(true);

    await manager.forget(USER_A);
    expect(await manager.restore({ userId: USER_A, record })).toBeNull();
  });

  it("base absente et listable : get/delete ne créent pas de base vide (opt-in éteint)", async () => {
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
