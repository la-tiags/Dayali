/**
 * Clé de données stockée sur l'appareil (nouveau modèle, décision Tiago
 * 2026-12-11 : plus de phrase de passe).
 *
 * La clé de données est **toujours** stockée sur chaque appareil appairé —
 * c'est elle, et non un secret tapé, qui déverrouille. Fin de l'ancien
 * opt-in « Rester déverrouillé » : sans clé locale, un appareil ne peut
 * rien lire et doit être appairé depuis un appareil déverrouillé (ou
 * récupéré avec la phrase de secours).
 *
 * Mécanisme v2 : une **clé d'appareil** AES-256-GCM non extractible,
 * générée par le navigateur et stockée dans IndexedDB (structured clone),
 * enveloppe les octets de la clé de données au format `e1.…` avec une AAD
 * dédiée liée au compte. Pourquoi une enveloppe plutôt que la clé de
 * données non extractible directe (ancien opt-in) ? Parce qu'un appareil
 * approbateur doit pouvoir récupérer les octets bruts, transitoirement,
 * pour les transmettre chiffrés au nouvel appareil pendant l'appairage.
 * Par construction, un appareil approbateur peut donc exporter la clé.
 *
 * Limites, noir sur blanc :
 * - un script exécuté dans la page (XSS, extension compromise) peut
 *   déballer l'enveloppe avec la clé d'appareil — elle est dans la même
 *   IndexedDB, accessible au même code de la même origine — et
 *   **exfiltrer la clé de données brute**, pas seulement l'utiliser sur
 *   place. La non-extractibilité directe est abandonnée pour cette raison
 *   d'appairage ; l'enveloppe ne protège que contre la lecture passive du
 *   stockage (copie du profil navigateur sans exécution de code), pas
 *   contre du code dans l'origine.
 * - toute personne ayant accès à l'appareil/navigateur déverrouillé, avec
 *   la session du compte ouverte, peut lire les données. C'est le modèle :
 *   l'appareil appairé est la clé. « Retirer cet appareil » et la
 *   déconnexion suppriment l'entrée ; « Verrouiller » (confidentialité)
 *   n'efface que la mémoire de la page et redéverrouille sans secret.
 * - le serveur reste aveugle : Supabase ne voit que du `e1.…`, l'enveloppe
 *   de secours et les relais d'appairage chiffrés. L'opérateur ne peut
 *   toujours pas lire les données.
 *
 * Liaisons et invalidations :
 * - entrée indexée par `userId` : un autre compte sur le même navigateur
 *   ne bénéficie jamais de la clé du premier ;
 * - empreinte de l'enregistrement de clés (`keyRecordFingerprint`) :
 *   transition ou régénération de la phrase de secours sur un autre
 *   appareil, clés recréées, enregistrement disparu = empreinte différente
 *   = entrée supprimée et nouvel appairage (ou secours), jamais de
 *   déverrouillage périmé silencieux ;
 * - valeur de contrôle chiffrée avec la clé de données : une entrée
 *   corrompue ou altérée est détectée et supprimée ;
 * - entrées v1 (ancien opt-in, clé non extractible directe) : jamais
 *   restaurées dans le nouveau modèle. Si l'enregistrement serveur porte
 *   encore l'enveloppe phrase de passe, l'entrée v1 est conservée le temps
 *   de la transition (qui la remplacera par une entrée v2) ; si
 *   l'empreinte est incohérente, elle est invalidée et supprimée. Une
 *   entrée v1 ne peut de toute façon pas approuver d'appairage : ses
 *   octets bruts sont irrécupérables.
 */

import {
  AAD,
  decryptRawBytes,
  decryptText,
  encryptRawBytes,
  encryptText,
  hasPassphraseWrap,
  importDataKey,
  isNonExtractableDataKey,
  type KeyRecord,
  keyRecordFingerprint,
} from "./crypto";

/** Entrée v1 (ancien opt-in) : clé de données non extractible directe. */
export interface StoredDeviceKeyV1 {
  version: 1;
  userId: string;
  keyRecordFingerprint: string;
  key: CryptoKey;
  check: string;
  createdAt: string;
}

/** Entrée v2 (modèle actuel) : clé de données enveloppée par la clé d'appareil. */
export interface StoredDeviceKeyV2 {
  version: 2;
  userId: string;
  /** Empreinte des enveloppes serveur au moment du stockage. */
  keyRecordFingerprint: string;
  /** Clé d'appareil AES-256-GCM non extractible (structured clone IndexedDB). */
  wrapKey: CryptoKey;
  /** Octets de la clé de données, format `e1.…`, AAD dédiée liée au compte. */
  wrappedDataKey: string;
  /** Texte connu chiffré avec la clé de données : contrôle d'intégrité. */
  check: string;
  createdAt: string;
}

export type StoredDeviceKey = StoredDeviceKeyV1 | StoredDeviceKeyV2;

/**
 * Stockage bas niveau injectable : IndexedDB en production, mémoire dans
 * les tests. Ne connaît ni la sémantique ni les invalidations.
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
   * lister ses bases. Évite de créer une base vide sur un navigateur qui
   * n'a jamais appairé d'appareil.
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
        new Error(
          "IndexedDB indisponible sur cet appareil : impossible d'y stocker la clé de données.",
        ),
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

function wrapAad(userId: string): string {
  return `${AAD.deviceWrap}:${userId}`;
}

/** Vrai si la valeur est une clé d'appareil AES-256-GCM non extractible utilisable. */
function isDeviceWrapKey(value: unknown): value is CryptoKey {
  return isNonExtractableDataKey(value);
}

export interface DeviceKeyManager {
  /**
   * Stocke la clé de données sur cet appareil (toujours, sans opt-in) :
   * nouvelle clé d'appareil non extractible, enveloppe `e1.…`, contrôle
   * d'intégrité, empreinte des enveloppes serveur courantes. Rend la
   * `CryptoKey` de session. Un échec de stockage lève : on ne prétend
   * jamais avoir stocké quand ce n'est pas le cas, et les octets bruts de
   * l'appelant restent intacts pour réessayer ou continuer en session
   * seule en connaissance de cause.
   */
  store(input: { userId: string; record: KeyRecord; rawDataKey: Uint8Array }): Promise<CryptoKey>;
  /**
   * Restaure la clé de session si une entrée v2 valide appartient à ce
   * compte et correspond aux enveloppes serveur courantes. Sinon rend
   * `null` (nouvel appareil à appairer, ou transition à faire) après avoir
   * supprimé toute entrée périmée/corrompue. Une entrée v1 n'est jamais
   * restaurée (voir en-tête du fichier).
   */
  restore(input: { userId: string; record: KeyRecord }): Promise<CryptoKey | null>;
  /**
   * Récupère les octets bruts de la clé de données, transitoirement, pour
   * approuver l'appairage d'un nouvel appareil. L'appelant doit les
   * effacer (`fill(0)`) dès l'envoi du payload chiffré. Lève une erreur
   * explicite si cet appareil n'a pas de clé valide (il ne peut alors pas
   * approuver : seul un appareil appairé le peut).
   */
  unwrapRawForPairing(input: { userId: string; record: KeyRecord }): Promise<Uint8Array>;
  /**
   * Supprime la clé de cet appareil (« Retirer cet appareil »,
   * déconnexion). Le retour exigera un appairage ou la phrase de secours.
   * « Verrouiller » (confidentialité) n'appelle pas ceci : il n'efface que
   * la mémoire de la page.
   */
  forget(userId: string): Promise<void>;
}

export function createDeviceKeyManager(
  store: DeviceKeyStore = createIndexedDbDeviceKeyStore(),
  now: () => Date = () => new Date(),
): DeviceKeyManager {
  /**
   * Charge et valide l'entrée v2, rend les octets bruts. Toute incohérence
   * (empreinte, forme, contrôle) supprime l'entrée et rend `null`, sauf
   * l'entrée v1 cohérente d'un compte en transition, conservée jusqu'à ce
   * que la transition la remplace.
   */
  async function loadRaw(userId: string, record: KeyRecord): Promise<Uint8Array | null> {
    const entry = await store.get(userId);
    if (!entry) return null;
    const fingerprint = await keyRecordFingerprint(record);

    if (entry.version === 1) {
      // Ancien opt-in : jamais restauré silencieusement. Conservé seulement
      // si la transition est encore à faire et l'empreinte cohérente (la
      // transition le remplacera) ; sinon invalidé.
      const keepForTransition =
        entry.userId === userId &&
        entry.keyRecordFingerprint === fingerprint &&
        hasPassphraseWrap(record);
      if (!keepForTransition) await store.delete(userId);
      return null;
    }

    const validShape =
      entry.version === 2 &&
      entry.userId === userId &&
      entry.keyRecordFingerprint === fingerprint &&
      typeof entry.wrappedDataKey === "string" &&
      typeof entry.check === "string" &&
      isDeviceWrapKey(entry.wrapKey);
    if (!validShape) {
      await store.delete(userId);
      return null;
    }
    try {
      const raw = await decryptRawBytes(entry.wrapKey, entry.wrappedDataKey, wrapAad(userId));
      if (raw.length !== 32) throw new Error("clé de données de taille invalide");
      const dataKey = await importDataKey(raw);
      const plaintext = await decryptText(dataKey, entry.check, AAD.deviceUnlockCheck);
      if (plaintext !== checkPlaintext(userId)) throw new Error("contrôle incohérent");
      return raw;
    } catch {
      await store.delete(userId);
      return null;
    }
  }

  return {
    async store({ userId, record, rawDataKey }) {
      const dataKey = await importDataKey(rawDataKey);
      const wrapKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
      const [fingerprint, wrappedDataKey, check] = await Promise.all([
        keyRecordFingerprint(record),
        encryptRawBytes(wrapKey, rawDataKey, wrapAad(userId)),
        encryptText(dataKey, checkPlaintext(userId), AAD.deviceUnlockCheck),
      ]);
      await store.put({
        version: 2,
        userId,
        keyRecordFingerprint: fingerprint,
        wrapKey,
        wrappedDataKey,
        check,
        createdAt: now().toISOString(),
      });
      return dataKey;
    },

    async restore({ userId, record }) {
      const raw = await loadRaw(userId, record);
      if (!raw) return null;
      try {
        return await importDataKey(raw);
      } finally {
        raw.fill(0);
      }
    },

    async unwrapRawForPairing({ userId, record }) {
      const raw = await loadRaw(userId, record);
      if (!raw) {
        throw new Error(
          "Cet appareil n'a pas de clé valide : seul un appareil déjà appairé " +
            "peut approuver un nouvel appareil.",
        );
      }
      return raw;
    },

    async forget(userId) {
      await store.delete(userId);
    },
  };
}

/** Gestionnaire de production (IndexedDB du navigateur). */
export const deviceKeys: DeviceKeyManager = createDeviceKeyManager();
