/**
 * Préférences synchronisées DayaliCompagnon — échange PWA <-> Supabase.
 *
 * Une ligne par utilisateur dans `user_preferences` (user_id,
 * encrypted_payload, updated_at) : le payload v1 du sous-ensemble
 * synchronisable de la config (src/lib/preferences.ts) chiffré E2E en
 * AES-256-GCM avec `AAD.preferences`. Le serveur ne voit jamais de clair ;
 * `updated_at` (trigger serveur) est l'horloge de référence du
 * dernier-écrivain-gagne (LWW).
 *
 * Méta locale par appareil : { syncedAt, dirtyAt }.
 * - `dirtyAt` : instant du dernier changement local du sous-ensemble pas
 *   encore poussé (null = rien en attente).
 * - `syncedAt` : `updated_at` serveur de la dernière version connue ici
 *   (poussée ou tirée), null = jamais synchronisé sur cet appareil.
 *
 * Décision (pure, testable — decidePreferencesSync) :
 * - pas de ligne serveur          -> push d'amorçage (même sans dirty) ;
 * - dirtyAt > updated_at serveur  -> push (le local est plus récent) ;
 * - updated_at > syncedAt et updated_at > dirtyAt -> pull / apply ;
 * - sinon                         -> rien (déjà à jour, ou égalité).
 *
 * Erreurs réseau / serveur : résultat explicite `action: "error"`, méta
 * inchangée (dirty conservé, nouvel essai au prochain échange), jamais
 * d'exception qui bloquerait l'ouverture. Payload serveur illisible
 * (déchiffrement impossible, JSON invalide, v !== 1) : `action:
 * "invalid"`, rien n'est appliqué ni écrasé, repli sur la config locale ;
 * `syncedAt` avance jusqu'à cette version pour ne pas la retirer en
 * boucle (une version serveur plus récente sera quand même tirée).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  type ParsedPreferencesPayload,
  type PreferencesPayload,
  parsePreferencesPayload,
  serializePreferences,
} from "@/lib/preferences";
import { AAD, type DataKeyMaterial, decryptText, encryptText } from "./crypto";

/** Méta locale de synchronisation des préférences (par appareil). */
export interface PreferencesSyncMeta {
  /** `updated_at` serveur de la dernière version connue, ou null. */
  syncedAt: string | null;
  /** Dernier changement local non poussé, ou null. */
  dirtyAt: string | null;
}

export const EMPTY_PREFERENCES_META: PreferencesSyncMeta = { syncedAt: null, dirtyAt: null };

export type PreferencesSyncDecision = "push-seed" | "push" | "pull" | "none";

export interface PreferencesSyncResult {
  action: "pushed" | "pulled" | "none" | "invalid" | "error";
  /** Méta à persister (inchangée en cas d'erreur : dirty conservé). */
  meta: PreferencesSyncMeta;
  /** Payload à appliquer à la config locale, si `action === "pulled"`. */
  payload: ParsedPreferencesPayload | null;
  /** `updated_at` serveur vu pendant l'échange, si une ligne existe. */
  serverUpdatedAt: string | null;
  /** Message explicite en cas d'erreur ou de payload invalide, sinon null. */
  error: string | null;
}

export interface PreferencesSyncDeps {
  supabase: SupabaseClient;
  userId: string;
  dataKey: DataKeyMaterial;
  meta: PreferencesSyncMeta;
  /** Sous-ensemble local courant (extractPreferences de la config locale). */
  localPayload: PreferencesPayload;
}

/** Instant en ms, ou null si absent / illisible. */
function instantOf(value: string | null): number | null {
  if (value === null) return null;
  const instant = Date.parse(value);
  return Number.isNaN(instant) ? null : instant;
}

/**
 * Décision LWW pure. `serverUpdatedAt` null = pas de ligne serveur.
 * Un `updated_at` serveur présent mais illisible ne déclenche rien :
 * on ne pousse pas par-dessus une version qu'on ne sait pas dater.
 */
export function decidePreferencesSync(
  meta: PreferencesSyncMeta,
  serverUpdatedAt: string | null,
): PreferencesSyncDecision {
  if (serverUpdatedAt === null) return "push-seed";
  const server = instantOf(serverUpdatedAt);
  if (server === null) return "none";
  const dirty = instantOf(meta.dirtyAt);
  const synced = instantOf(meta.syncedAt);
  if (dirty !== null && dirty > server) return "push";
  if ((synced === null || server > synced) && (dirty === null || server > dirty)) return "pull";
  return "none";
}

interface PreferencesRow {
  user_id: string;
  encrypted_payload: string;
  updated_at: string;
}

const ROW_COLUMNS = "user_id,encrypted_payload,updated_at";

function errorResult(
  meta: PreferencesSyncMeta,
  serverUpdatedAt: string | null,
  message: string,
): PreferencesSyncResult {
  return { action: "error", meta, payload: null, serverUpdatedAt, error: message };
}

/**
 * Un échange complet : lecture de la ligne serveur, décision LWW, puis
 * push (upsert chiffré, `updated_at` relu et vérifié : exactement une
 * ligne) ou pull (déchiffrement + validation, payload renvoyé à
 * l'appelant qui l'applique à sa config locale). Ne lève pas pour les
 * erreurs réseau / serveur / payload : tout passe par le résultat.
 */
export async function syncPreferences(deps: PreferencesSyncDeps): Promise<PreferencesSyncResult> {
  const { supabase, userId, dataKey, meta, localPayload } = deps;

  let row: PreferencesRow | null;
  try {
    const { data, error } = await supabase
      .from("user_preferences")
      .select(ROW_COLUMNS)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) {
      return errorResult(meta, null, `Lecture des préférences impossible : ${error.message}`);
    }
    row = (data as PreferencesRow | null) ?? null;
  } catch (caught) {
    return errorResult(
      meta,
      null,
      `Lecture des préférences impossible : ${caught instanceof Error ? caught.message : "réseau"}`,
    );
  }

  const serverUpdatedAt = row?.updated_at ?? null;
  const decision = decidePreferencesSync(meta, serverUpdatedAt);

  if (decision === "none") {
    return { action: "none", meta, payload: null, serverUpdatedAt, error: null };
  }

  if (decision === "pull") {
    // row est non null ici (pull suppose une ligne serveur datée).
    const serverRow = row as PreferencesRow;
    let payload: ParsedPreferencesPayload | null = null;
    try {
      const plaintext = await decryptText(dataKey, serverRow.encrypted_payload, AAD.preferences);
      payload = parsePreferencesPayload(plaintext);
    } catch {
      payload = null;
    }
    if (payload === null) {
      // Illisible (autre clé, altéré, version inconnue) : ne rien
      // appliquer ni écraser. syncedAt avance jusqu'à cette version et
      // le dirty antérieur est soldé (le serveur a « gagné », même si sa
      // version est inutilisable ici) ; un changement local ultérieur
      // reposera un dirtyAt et poussera normalement.
      return {
        action: "invalid",
        meta: { syncedAt: serverRow.updated_at, dirtyAt: null },
        payload: null,
        serverUpdatedAt,
        error: "Préférences serveur illisibles : config locale conservée.",
      };
    }
    return {
      action: "pulled",
      meta: { syncedAt: serverRow.updated_at, dirtyAt: null },
      payload,
      serverUpdatedAt,
      error: null,
    };
  }

  // push / push-seed : chiffrer le sous-ensemble courant, jamais de clair.
  let encrypted: string;
  try {
    encrypted = await encryptText(dataKey, serializePreferences(localPayload), AAD.preferences);
  } catch (caught) {
    return errorResult(
      meta,
      serverUpdatedAt,
      `Chiffrement des préférences impossible : ${caught instanceof Error ? caught.message : "erreur"}`,
    );
  }
  try {
    const { data, error } = await supabase
      .from("user_preferences")
      .upsert({ user_id: userId, encrypted_payload: encrypted }, { onConflict: "user_id" })
      .select(ROW_COLUMNS);
    if (error) {
      return errorResult(
        meta,
        serverUpdatedAt,
        `Envoi des préférences impossible : ${error.message}`,
      );
    }
    const rows = (data ?? []) as PreferencesRow[];
    const written = rows[0];
    if (rows.length !== 1 || !written || typeof written.updated_at !== "string") {
      return errorResult(
        meta,
        serverUpdatedAt,
        "Envoi des préférences non confirmé par le serveur (ligne relue absente ou multiple).",
      );
    }
    return {
      action: "pushed",
      meta: { syncedAt: written.updated_at, dirtyAt: null },
      payload: null,
      serverUpdatedAt: written.updated_at,
      error: null,
    };
  } catch (caught) {
    return errorResult(
      meta,
      serverUpdatedAt,
      `Envoi des préférences impossible : ${caught instanceof Error ? caught.message : "réseau"}`,
    );
  }
}
