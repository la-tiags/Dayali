/**
 * « Rester déverrouillé sur cet appareil » (opt-in, décision Tiago
 * 2026-12-11 — voir docs/DAYALI-COMPAGNON.md §12.11).
 *
 * Mécanisme choisi : la clé de données elle-même, sous forme de
 * `CryptoKey` AES-256-GCM **non extractible**, stockée telle quelle dans
 * IndexedDB (structured clone). Pas d'enveloppe par clé d'appareil : elle
 * n'ajouterait qu'une indirection, car la clé d'appareil vivrait dans la
 * même IndexedDB, accessible au même code de la même origine. La forme
 * directe est plus simple et plus honnête.
 *
 * Ce que la non-extractibilité protège : `exportKey` est refusé par le
 * navigateur, donc un script malveillant dans la page ne peut pas
 * **exfiltrer la clé brute** pour l'utiliser ailleurs ou plus tard.
 * Ce qu'elle ne protège pas : le même script, tant qu'il tourne dans la
 * page, peut **utiliser** la clé sur place pour déchiffrer les données.
 * Et toute personne ayant accès à l'appareil déverrouillé peut ouvrir
 * DayaliCompagnon sans phrase de passe. C'est le compromis explicite de
 * l'opt-in, décoché par défaut ; sans opt-in, rien n'est stocké ici et le
 * comportement strict historique (mémoire seule) est inchangé.
 *
 * Liaisons et invalidations :
 * - entrée indexée par `userId` : un autre compte sur le même navigateur
 *   ne bénéficie jamais du déverrouillage du premier ;
 * - empreinte de l'enregistrement de clés (`keyRecordFingerprint`) :
 *   changement de phrase de passe sur un autre appareil, clés recréées ou
 *   enregistrement disparu = empreinte différente = entrée supprimée et
 *   phrase de passe redemandée, jamais de déverrouillage périmé silencieux ;
 * - valeur de contrôle chiffrée avec la clé : une entrée corrompue ou
 *   altérée est détectée, supprimée, et l'écran verrouillé s'affiche ;
 * - Verrouiller et Se déconnecter suppriment l'entrée (voir App.tsx).
 */

import {
  AAD,
  decryptText,
  encryptText,
  importDataKey,
  isNonExtractableDataKey,
  type KeyRecord,
  keyRecordFingerprint,
} from "./crypto";

/** Entrée IndexedDB d'un compte ayant coché l'opt-in sur cet appareil. */
export interface StoredDeviceKey {
  version: 1;
  userId: string;
  /** Empreinte des enveloppes au moment du déverrouillage mémorisé. */
  keyRecordFingerprint: string;
  /** Clé de données non extractible (structured clone IndexedDB). */
  key: CryptoKey;
  /** Texte connu chiffré avec la clé : contrôle d'intégrité à la restauration. */
  check: string;
  createdAt: string;
}

/**
 * Stockage bas niveau injectable : IndexedDB en production, mémoire dans
 * les tests. Ne connaît ni la sémantique d'opt-in ni les invalidations.
 */
export interface DeviceKeyStore {
  get(userId: string): Promise<StoredDeviceKey | null>;
  put(entry: StoredDeviceKey): Promise<void>;
  delete(userId: string): Promise<void>;
}

const DB_NAME = "dayali-companion-device-keys";
const DB_VERSION = 1;
const STORE_NAME = "device-keys";

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB : requête en échec."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB : transaction en échec."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB : transaction interrompue."));
  });
}

/** Stockage IndexedDB réel (navigateur). `factory` injectable pour les tests. */
export function createIndexedDbDeviceKeyStore(
  factory: IDBFactory | undefined = globalThis.indexedDB,
): DeviceKeyStore {
  let dbPromise: Promise<IDBDatabase> | null = null;

  /**
   * Vrai si la base existe déjà, `null` si le navigateur ne sait pas
   * lister ses bases. Évite de créer une base vide chez les utilisateurs
   * qui n'ont jamais coché l'opt-in : éteint = rien de stocké, pas même
   * une base IndexedDB vide quand c'est évitable.
   */
  async function databaseExists(): Promise<boolean | null> {
    if (!factory || typeof factory.databases !== "function") return null;
    try {
      const databases = await factory.databases();
      return databases.some((database) => database.name === DB_NAME);
    } catch {
      return null;
    }
  }

  function openDb(): Promise<IDBDatabase> {
    if (!factory) {
      return Promise.reject(
        new Error("IndexedDB indisponible sur cet appareil : impossible de rester déverrouillé."),
      );
    }
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "userId" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("IndexedDB : ouverture impossible."));
      request.onblocked = () =>
        reject(new Error("IndexedDB bloquée par un autre onglet : fermez-le puis réessayez."));
    }).catch((error: unknown) => {
      // Ne pas mémoriser un échec : un nouvel essai doit pouvoir réussir.
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  }

  return {
    async get(userId) {
      if (!dbPromise && (await databaseExists()) === false) return null;
      const db = await openDb();
      const transaction = db.transaction(STORE_NAME, "readonly");
      const result = await requestToPromise(
        transaction.objectStore(STORE_NAME).get(userId) as IDBRequest<StoredDeviceKey | undefined>,
      );
      return result ?? null;
    },
    async put(entry) {
      const db = await openDb();
      const transaction = db.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put(entry);
      await transactionDone(transaction);
    },
    async delete(userId) {
      if (!dbPromise && (await databaseExists()) === false) return;
      const db = await openDb();
      const transaction = db.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).delete(userId);
      await transactionDone(transaction);
    },
  };
}

function checkPlaintext(userId: string): string {
  return `dayali-device-unlock:${userId}`;
}

export interface DeviceKeyManager {
  /** Mémorise la clé déverrouillée pour ce compte et ces enveloppes exactes. */
  remember(input: { userId: string; record: KeyRecord; dataKey: CryptoKey }): Promise<void>;
  /**
   * Restaure la clé mémorisée si elle appartient à ce compte, correspond
   * aux enveloppes courantes et passe le contrôle d'intégrité. Sinon
   * supprime l'entrée périmée/corrompue et rend `null` (écran verrouillé).
   */
  restore(input: { userId: string; record: KeyRecord }): Promise<CryptoKey | null>;
  /** Supprime l'entrée de ce compte (verrouillage, déconnexion, opt-out). */
  forget(userId: string): Promise<void>;
  /**
   * Termine un déverrouillage manuel : convertit les octets bruts en
   * `CryptoKey` non extractible, puis applique le choix de l'utilisateur
   * — mémoriser si `remember`, supprimer toute entrée existante sinon.
   * Un échec de stockage lève : on ne prétend jamais avoir mémorisé (ou
   * oublié) quand ce n'est pas le cas, et les octets bruts restent intacts
   * pour permettre un nouvel essai case décochée. L'appelant efface ses
   * octets bruts après un succès.
   */
  finishUnlock(input: {
    userId: string;
    record: KeyRecord;
    rawDataKey: Uint8Array;
    remember: boolean;
  }): Promise<CryptoKey>;
}

export function createDeviceKeyManager(
  store: DeviceKeyStore = createIndexedDbDeviceKeyStore(),
  now: () => Date = () => new Date(),
): DeviceKeyManager {
  const manager: DeviceKeyManager = {
    async remember({ userId, record, dataKey }) {
      if (!isNonExtractableDataKey(dataKey)) {
        throw new Error(
          "Clé d'appareil refusée : seule une clé non extractible peut être mémorisée.",
        );
      }
      const [fingerprint, check] = await Promise.all([
        keyRecordFingerprint(record),
        encryptText(dataKey, checkPlaintext(userId), AAD.deviceUnlockCheck),
      ]);
      await store.put({
        version: 1,
        userId,
        keyRecordFingerprint: fingerprint,
        key: dataKey,
        check,
        createdAt: now().toISOString(),
      });
    },

    async restore({ userId, record }) {
      const entry = await store.get(userId);
      if (!entry) return null;
      const fingerprint = await keyRecordFingerprint(record);
      const validShape =
        entry.version === 1 &&
        entry.userId === userId &&
        entry.keyRecordFingerprint === fingerprint &&
        typeof entry.check === "string" &&
        isNonExtractableDataKey(entry.key);
      if (!validShape) {
        await store.delete(userId);
        return null;
      }
      try {
        const plaintext = await decryptText(entry.key, entry.check, AAD.deviceUnlockCheck);
        if (plaintext !== checkPlaintext(userId)) throw new Error("contrôle incohérent");
      } catch {
        await store.delete(userId);
        return null;
      }
      return entry.key;
    },

    async forget(userId) {
      await store.delete(userId);
    },

    async finishUnlock({ userId, record, rawDataKey, remember }) {
      const dataKey = await importDataKey(rawDataKey);
      if (remember) {
        await manager.remember({ userId, record, dataKey });
      } else {
        await manager.forget(userId);
      }
      return dataKey;
    },
  };
  return manager;
}

/** Gestionnaire de production (IndexedDB du navigateur). */
export const deviceKeys: DeviceKeyManager = createDeviceKeyManager();
