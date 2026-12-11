import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createKeyRecordWithoutPassphrase,
  generateDataKey,
  generateRecoveryPhrase,
  hasPassphraseWrap,
  importDataKey,
  type KeyRecord,
  recoveryEntropyFromPhrase,
  rewrapWithRecovery,
  unwrapWithPassphrase,
  unwrapWithRecovery,
  WrongSecretError,
} from "./crypto";
import type { DeviceKeyManager } from "./device-key";
import { fetchKeyRecord, insertKeyRecord, removePassphraseWrap, updateRecoveryWrap } from "./keys";
import type { PairingClient, PairingLookup, PairingRequest } from "./pairing-client";

/**
 * Flux de clés de la coquille web, hors React pour être testables sur faux
 * client Supabase : premier appareil, appareil connu, nouvel appareil
 * (appairage), transition legacy, récupération par phrase de secours,
 * retrait d'appareil, déconnexion.
 *
 * Invariants du nouveau modèle (plus de phrase de passe) :
 * - la clé de données vit sur les appareils ; le serveur ne porte que
 *   l'enveloppe de secours (et, avant transition, l'ancienne enveloppe
 *   phrase de passe) ;
 * - aucun échec secondaire (suppression d'enveloppe, stockage local)
 *   n'enferme l'utilisateur hors de ses données quand la clé vient d'être
 *   récupérée : on déverrouille la session avec un avertissement clair et
 *   un réessai proposé ;
 * - les octets bruts sont effacés dès qu'ils ne servent plus.
 */

export interface KeyFlowDeps {
  supabase: SupabaseClient;
  userId: string;
  deviceKeys: DeviceKeyManager;
  pairing: PairingClient;
}

/** Résolution d'une session ouverte : où en est cet appareil ? */
export type DeviceResolution =
  /** Aucun enregistrement serveur : ce compte n'a pas encore de clés. */
  | { kind: "first-device" }
  /** Clé locale valide : entrée directe, sans secret. */
  | { kind: "ready"; record: KeyRecord; dataKey: CryptoKey; legacyEnvelope: boolean }
  /** Des clés existent, pas sur cet appareil : appairage ou secours. */
  | { kind: "pairing-required"; record: KeyRecord }
  /** Ancien enregistrement, clé absente d'ici : transition une fois. */
  | { kind: "legacy-transition"; record: KeyRecord };

export async function resolveDevice(deps: KeyFlowDeps): Promise<DeviceResolution> {
  const record = await fetchKeyRecord(deps.supabase, deps.userId);
  if (!record) {
    // Clés disparues côté serveur : toute clé d'appareil est périmée.
    await deps.deviceKeys.forget(deps.userId);
    return { kind: "first-device" };
  }
  // IndexedDB indisponible/corrompue = pas de restauration, jamais une
  // erreur bloquante : l'écran appairage/transition prend le relais et le
  // stockage échouera explicitement si l'appareil ne peut pas stocker.
  const restored = await deps.deviceKeys.restore({ userId: deps.userId, record }).catch(() => null);
  if (restored) {
    // `legacyEnvelope` vrai = transition faite localement (clé sur
    // l'appareil) mais enveloppe phrase de passe encore côté serveur :
    // proposer de réessayer sa suppression, sans redemander la phrase.
    return { kind: "ready", record, dataKey: restored, legacyEnvelope: hasPassphraseWrap(record) };
  }
  return hasPassphraseWrap(record)
    ? { kind: "legacy-transition", record }
    : { kind: "pairing-required", record };
}

/**
 * Premier appareil : génère automatiquement la clé de données et la phrase
 * de secours, crée l'enregistrement serveur v2 (enveloppe de secours
 * seule). La phrase n'est rendue qu'après l'insertion réussie : si elle
 * échoue, rien n'a été montré ni perdu. L'appelant affiche la phrase une
 * fois, fait confirmer, puis appelle `finishStoringDeviceKey`.
 */
export async function createFirstDeviceKeys(deps: KeyFlowDeps): Promise<{
  record: KeyRecord;
  recoveryPhrase: string;
  rawDataKey: Uint8Array;
}> {
  const rawDataKey = generateDataKey();
  const recovery = generateRecoveryPhrase();
  try {
    const record = await createKeyRecordWithoutPassphrase(rawDataKey, recovery.entropy);
    await insertKeyRecord(deps.supabase, deps.userId, record);
    return { record, recoveryPhrase: recovery.phrase, rawDataKey };
  } catch (caught) {
    rawDataKey.fill(0);
    throw caught;
  }
}

/** Résultat d'un déverrouillage réussi, transmis à la machine à états (App). */
export interface UnlockResult {
  dataKey: CryptoKey;
  record: KeyRecord;
  storedOnDevice: boolean;
  warning: string | null;
  legacyEnvelope: boolean;
}

export interface StoredOrSessionOnly {
  dataKey: CryptoKey;
  /** Faux si le stockage local a échoué : session seule, avertissement requis. */
  storedOnDevice: boolean;
  warning: string | null;
}

const STORE_FAILURE_WARNING =
  "La clé n'a pas pu être stockée sur cet appareil. Vous pouvez continuer " +
  "pour cette session, mais au prochain chargement il faudra appairer cet " +
  "appareil depuis un autre, ou utiliser la phrase de secours.";

/**
 * Stocke la clé récupérée sur l'appareil et rend la clé de session. En cas
 * d'échec de stockage, déverrouille quand même la session avec un
 * avertissement explicite plutôt que d'enfermer l'utilisateur. Les octets
 * bruts sont effacés dans tous les cas.
 */
export async function finishStoringDeviceKey(
  deps: KeyFlowDeps,
  record: KeyRecord,
  rawDataKey: Uint8Array,
): Promise<StoredOrSessionOnly> {
  try {
    const dataKey = await deps.deviceKeys.store({
      userId: deps.userId,
      record,
      rawDataKey,
    });
    return { dataKey, storedOnDevice: true, warning: null };
  } catch {
    return {
      dataKey: await importDataKey(rawDataKey),
      storedOnDevice: false,
      warning: STORE_FAILURE_WARNING,
    };
  } finally {
    rawDataKey.fill(0);
  }
}

/**
 * Transition legacy : phrase de passe une dernière fois, clé stockée sur
 * l'appareil, enveloppe phrase de passe supprimée du serveur. Si la
 * suppression échoue, on déverrouille quand même (clé stockée localement,
 * empreinte de l'ancien enregistrement) avec un avertissement et un
 * réessai proposé — jamais d'enfermement. Mauvaise phrase : erreur
 * explicite, rien ne change.
 */
export async function transitionLegacy(
  deps: KeyFlowDeps,
  record: KeyRecord,
  passphrase: string,
): Promise<StoredOrSessionOnly & { record: KeyRecord; legacyEnvelope: boolean }> {
  let rawDataKey: Uint8Array;
  try {
    rawDataKey = await unwrapWithPassphrase(record, passphrase);
  } catch (caught) {
    if (caught instanceof WrongSecretError) {
      throw new WrongSecretError("Phrase de passe incorrecte.");
    }
    throw caught;
  }
  let finalRecord = record;
  let removalWarning: string | null = null;
  try {
    finalRecord = await removePassphraseWrap(deps.supabase, deps.userId, record);
  } catch {
    removalWarning =
      "Vos données sont déverrouillées et la clé est sur cet appareil, mais " +
      "l'ancienne enveloppe phrase de passe n'a pas pu être supprimée du " +
      "serveur. Réessayez depuis les réglages quand la connexion ira mieux.";
  }
  const stored = await finishStoringDeviceKey(deps, finalRecord, rawDataKey);
  return {
    ...stored,
    warning: [removalWarning, stored.warning].filter(Boolean).join(" ") || null,
    record: finalRecord,
    legacyEnvelope: hasPassphraseWrap(finalRecord),
  };
}

/**
 * Réessaie la suppression de l'enveloppe phrase de passe depuis un
 * appareil déjà déverrouillé (transition locale faite, suppression serveur
 * ratée). Réécrit ensuite l'empreinte de la clé d'appareil.
 */
export async function retryRemovePassphraseEnvelope(
  deps: KeyFlowDeps,
  record: KeyRecord,
): Promise<StoredOrSessionOnly & { record: KeyRecord; legacyEnvelope: boolean }> {
  const rawDataKey = await deps.deviceKeys.unwrapRawForPairing({
    userId: deps.userId,
    record,
  });
  let updated: KeyRecord;
  try {
    updated = await removePassphraseWrap(deps.supabase, deps.userId, record);
  } catch (caught) {
    rawDataKey.fill(0);
    throw caught;
  }
  const stored = await finishStoringDeviceKey(deps, updated, rawDataKey);
  return { ...stored, record: updated, legacyEnvelope: false };
}

/**
 * Récupération par la phrase de secours (12 mots) : déballage de
 * l'enveloppe serveur, clé stockée sur cet appareil. Phrase invalide ou
 * ne correspondant pas au compte : erreur explicite, rien ne change.
 * L'écran propose ensuite de régénérer une nouvelle phrase de secours.
 */
export async function recoverWithPhrase(
  deps: KeyFlowDeps,
  record: KeyRecord,
  phrase: string,
): Promise<StoredOrSessionOnly> {
  const entropy = recoveryEntropyFromPhrase(phrase);
  let rawDataKey: Uint8Array;
  try {
    rawDataKey = await unwrapWithRecovery(record, entropy);
  } catch (caught) {
    if (caught instanceof WrongSecretError) {
      throw new WrongSecretError("Cette phrase de secours ne correspond pas à ce compte.");
    }
    throw caught;
  }
  return finishStoringDeviceKey(deps, record, rawDataKey);
}

/**
 * Régénère la phrase de secours : nouvelle enveloppe serveur, empreinte
 * d'appareil réécrite, nouvelle phrase rendue une seule fois. L'ancienne
 * phrase cesse de fonctionner dès la mise à jour serveur réussie ; les
 * autres appareils devront être réappairés ou utiliser la nouvelle phrase
 * (leur empreinte locale ne correspondra plus). Si le stockage local échoue
 * après la mise à jour serveur, la phrase est quand même rendue — elle est
 * déjà la seule valable — avec un avertissement.
 */
export async function regenerateRecoveryPhrase(
  deps: KeyFlowDeps,
  record: KeyRecord,
): Promise<StoredOrSessionOnly & { record: KeyRecord; recoveryPhrase: string }> {
  const rawDataKey = await deps.deviceKeys.unwrapRawForPairing({
    userId: deps.userId,
    record,
  });
  const recovery = generateRecoveryPhrase();
  let updated: KeyRecord;
  try {
    updated = await rewrapWithRecovery(record, rawDataKey, recovery.entropy);
    await updateRecoveryWrap(deps.supabase, deps.userId, updated);
  } catch (caught) {
    rawDataKey.fill(0);
    throw caught;
  }
  const stored = await finishStoringDeviceKey(deps, updated, rawDataKey);
  return { ...stored, record: updated, recoveryPhrase: recovery.phrase };
}

/**
 * Nouvel appareil : réclame la clé approuvée et la stocke sur l'appareil.
 * Refus du relais (expiré, déjà utilisé, pas approuvé) : erreur explicite
 * du client d'appairage, rien n'est stocké.
 */
export async function completePairing(
  deps: KeyFlowDeps,
  record: KeyRecord,
  request: PairingRequest,
): Promise<StoredOrSessionOnly> {
  const rawDataKey = await deps.pairing.claimPairing(request);
  return finishStoringDeviceKey(deps, record, rawDataKey);
}

/**
 * Appareil déverrouillé : approuve la demande confirmée à l'écran. Les
 * octets bruts ne vivent que le temps du scellement, puis sont effacés.
 */
export async function approvePairingFromDevice(
  deps: KeyFlowDeps,
  record: KeyRecord,
  lookup: PairingLookup,
): Promise<void> {
  const rawDataKey = await deps.deviceKeys.unwrapRawForPairing({
    userId: deps.userId,
    record,
  });
  try {
    await deps.pairing.approvePairing({ lookup, rawDataKey });
  } finally {
    rawDataKey.fill(0);
  }
}

/**
 * « Retirer cet appareil » : supprime la clé locale. Le retour exigera un
 * appairage depuis un autre appareil déverrouillé, ou la phrase de secours.
 * À distinguer de « Verrouiller » (confidentialité), qui conserve la clé
 * sur l'appareil et redéverrouille sans secret.
 */
export async function removeThisDevice(deps: KeyFlowDeps): Promise<void> {
  await deps.deviceKeys.forget(deps.userId);
}

/**
 * Déconnexion : supprime la clé locale **et** ferme la session. Justifié
 * par l'ordinateur partagé : si la clé restait, le seul mot de passe du
 * compte sur ce navigateur suffirait à relire les données, ce qui
 * contredirait le modèle (l'appareil appairé est la clé, pas le compte).
 * Si la suppression échoue, la session est quand même fermée et
 * l'avertissement dit quoi faire.
 */
export async function signOutAndForgetDevice(
  deps: KeyFlowDeps,
  signOut: () => Promise<void>,
): Promise<{ warning: string | null }> {
  let warning: string | null = null;
  try {
    await deps.deviceKeys.forget(deps.userId);
  } catch {
    warning =
      "Session fermée, mais la clé de cet appareil n'a pas pu être supprimée. " +
      "Effacez les données du site dans le navigateur avant de prêter cet appareil.";
  }
  await signOut();
  return { warning };
}
