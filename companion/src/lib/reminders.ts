import type { SupabaseClient } from "@supabase/supabase-js";
import { AAD, decryptText, encryptText, isEncrypted } from "./crypto";

/**
 * Lecture et écriture des rappels synchronisés (phase 2, tranche 2).
 *
 * Conventions d'écriture PWA (voir docs/DAYALI-COMPAGNON.md §12.7) :
 * - `vault_id` : un utilisateur web-only n'a pas de vault bureau. On dérive
 *   un identifiant de « vault web » déterministe, UUIDv5(espace de noms
 *   ci-dessous, user_id) : stable sur tous les appareils sans rien stocker,
 *   distinct de tout vrai vaultId bureau (UUIDv7 aléatoire). Le moteur
 *   bureau ne filtre pas par vault_id au pull (il tire toutes les lignes de
 *   l'utilisateur) : un rappel créé sur le web entre donc dans le vault lié,
 *   et le bureau réécrira son propre vault_id au prochain push modifié.
 * - `list_id` : la liste par défaut « À faire », dont l'identifiant est une
 *   constante stable partagée avec le bureau (DEFAULT_LIST_ID dans
 *   src-tauri/src/services/reminders.rs). Le bureau la crée paresseusement :
 *   le rappel web y atterrit sans repli ni avertissement.
 * - `sort_key` : NULL, comme les rappels créés au bureau (le tri effectif
 *   bureau retombe alors sur l'échéance, puis la date de création).
 * - Titre toujours chiffré à l'écriture (format e1.), borne métier de 200
 *   caractères en clair appliquée avant chiffrement (migration 0002 a
 *   supprimé la contrainte SQL). Renommer une ligne héritée en clair la
 *   fait passer en chiffré.
 * - Suppression douce (`deleted_at`), jamais de DELETE physique, comme le
 *   moteur bureau.
 */

/** Liste par défaut « À faire » — même constante que le bureau (voir ci-dessus). */
export const DEFAULT_LIST_ID = "0199a1b2-7ff0-7a01-8a01-000000000001";

/** Espace de noms UUIDv5 du vault web (fixe, public, ne jamais changer). */
const WEB_VAULT_NAMESPACE = "99922975-4742-48f4-8945-fbdafbd86598";

/** Borne métier du titre en clair (même borne que le vault bureau). */
export const TITLE_MAX_LENGTH = 200;

/** Ligne `reminders` telle que stockée (migration 0001 ; titre chiffré `e1.…`). */
interface ReminderRow {
  id: string;
  user_id: string;
  vault_id: string;
  title: string;
  done: boolean;
  due_at: string | null;
  list_id: string;
  sort_key: string | null;
  updated_at: string;
  deleted_at: string | null;
}

export interface Reminder {
  id: string;
  /** Titre déchiffré, ou titre en clair hérité, ou null si illisible. */
  title: string | null;
  /** Vrai si le titre stocké n'était pas chiffré (écrit par le bureau avant le gel). */
  plaintext: boolean;
  done: boolean;
  dueAt: Date | null;
  updatedAt: Date;
}

const ROW_COLUMNS = "id,user_id,vault_id,title,done,due_at,list_id,sort_key,updated_at,deleted_at";

function uuidToBytes(uuid: string): Uint8Array<ArrayBuffer> {
  const hex = uuid.replaceAll("-", "");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Identifiant du « vault web » de l'utilisateur : UUIDv5 (RFC 4122, SHA-1)
 * de son user_id dans l'espace de noms DayaliCompagnon. Déterministe :
 * même résultat sur chaque appareil, rien à stocker ni synchroniser.
 */
export async function webVaultId(userId: string): Promise<string> {
  const namespace = uuidToBytes(WEB_VAULT_NAMESPACE);
  const name = new TextEncoder().encode(userId);
  const input = new Uint8Array(namespace.length + name.length);
  input.set(namespace, 0);
  input.set(name, namespace.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
  const bytes = hash.slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variante RFC 4122
  return bytesToUuid(bytes);
}

/** Valide et normalise un titre saisi : trim, 1 à 200 caractères (points de code). */
export function validateTitle(raw: string): string {
  const title = raw.trim();
  if (title.length === 0) throw new Error("Le titre ne peut pas être vide.");
  if ([...title].length > TITLE_MAX_LENGTH) {
    throw new Error(`Titre trop long : ${TITLE_MAX_LENGTH} caractères maximum.`);
  }
  return title;
}

async function rowToReminder(
  row: ReminderRow,
  dataKey: Uint8Array,
): Promise<Reminder & { sortKey: string | null }> {
  let title: string | null;
  let plaintext = false;
  if (isEncrypted(row.title)) {
    try {
      title = await decryptText(dataKey, row.title, AAD.reminderTitle);
    } catch {
      title = null; // Clé différente ou donnée altérée : item illisible, pas un crash.
    }
  } else {
    title = row.title;
    plaintext = true;
  }
  return {
    id: row.id,
    title,
    plaintext,
    done: row.done,
    dueAt: row.due_at ? new Date(row.due_at) : null,
    updatedAt: new Date(row.updated_at),
    sortKey: row.sort_key,
  };
}

/**
 * Tri local (le serveur ne voit que du chiffré pour les titres) :
 * non terminés d'abord, puis échéance croissante (sans échéance en dernier),
 * puis sort_key, puis titre.
 */
export function sortReminders<T extends Reminder & { sortKey?: string | null }>(
  reminders: T[],
): T[] {
  return [...reminders].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.dueAt && b.dueAt) {
      const byDue = a.dueAt.getTime() - b.dueAt.getTime();
      if (byDue !== 0) return byDue;
    } else if (a.dueAt || b.dueAt) {
      return a.dueAt ? -1 : 1;
    }
    const bySortKey = (a.sortKey ?? "").localeCompare(b.sortKey ?? "");
    if (bySortKey !== 0) return bySortKey;
    return (a.title ?? "").localeCompare(b.title ?? "", "fr");
  });
}

/** Lit les rappels de l'utilisateur et déchiffre les titres côté client. */
export async function fetchReminders(
  supabase: SupabaseClient,
  userId: string,
  dataKey: Uint8Array,
): Promise<Reminder[]> {
  const { data, error } = await supabase
    .from("reminders")
    .select(ROW_COLUMNS)
    .eq("user_id", userId)
    .is("deleted_at", null);
  if (error) throw new Error(`Lecture des rappels impossible : ${error.message}`);

  const rows = (data ?? []) as ReminderRow[];
  const reminders = await Promise.all(rows.map((row) => rowToReminder(row, dataKey)));
  return sortReminders(reminders).map(({ sortKey: _sortKey, ...reminder }) => reminder);
}

/**
 * Crée un rappel : titre chiffré à l'écriture, échéance optionnelle.
 * La ligne insérée est relue pour récupérer l'`updated_at` serveur.
 */
export async function createReminder(
  supabase: SupabaseClient,
  userId: string,
  dataKey: Uint8Array,
  input: { title: string; dueAt?: Date | null },
): Promise<Reminder> {
  const title = validateTitle(input.title);
  const [storedTitle, vaultId] = await Promise.all([
    encryptText(dataKey, title, AAD.reminderTitle),
    webVaultId(userId),
  ]);
  const { data, error } = await supabase
    .from("reminders")
    .insert({
      id: crypto.randomUUID(),
      user_id: userId,
      vault_id: vaultId,
      title: storedTitle,
      done: false,
      due_at: input.dueAt ? input.dueAt.toISOString() : null,
      list_id: DEFAULT_LIST_ID,
      sort_key: null,
    })
    .select(ROW_COLUMNS)
    .single();
  if (error) throw new Error(`Création du rappel impossible : ${error.message}`);
  const { sortKey: _sortKey, ...reminder } = await rowToReminder(data as ReminderRow, dataKey);
  return reminder;
}

/**
 * Met à jour une ligne propre et vérifie qu'exactement une ligne a changé.
 * Sans ce contrôle, un UPDATE bloqué par RLS (ou une ligne supprimée entre
 * temps) renverrait 0 ligne en silence : l'écriture serait perdue sans que
 * l'utilisateur le sache.
 */
async function updateOwnReminder(
  supabase: SupabaseClient,
  userId: string,
  id: string,
  patch: Record<string, unknown>,
  action: string,
): Promise<void> {
  const { data, error } = await supabase
    .from("reminders")
    .update(patch)
    .eq("id", id)
    .eq("user_id", userId)
    .is("deleted_at", null)
    .select("id");
  if (error) throw new Error(`${action} impossible : ${error.message}`);
  if (!data || data.length === 0) {
    throw new Error(`${action} impossible : rappel introuvable ou déjà supprimé.`);
  }
}

/** Coche ou décoche un rappel. */
export async function setReminderDone(
  supabase: SupabaseClient,
  userId: string,
  id: string,
  done: boolean,
): Promise<void> {
  await updateOwnReminder(supabase, userId, id, { done }, done ? "Marquer fait" : "Rouvrir");
}

/**
 * Renomme un rappel : le nouveau titre est chiffré. Une ligne héritée en
 * clair (badge « non chiffré ») devient chiffrée au passage.
 */
export async function renameReminder(
  supabase: SupabaseClient,
  userId: string,
  dataKey: Uint8Array,
  id: string,
  rawTitle: string,
): Promise<string> {
  const title = validateTitle(rawTitle);
  const storedTitle = await encryptText(dataKey, title, AAD.reminderTitle);
  await updateOwnReminder(supabase, userId, id, { title: storedTitle }, "Renommage");
  return title;
}

/** Suppression douce : pose `deleted_at`, comme le moteur bureau. */
export async function deleteReminder(
  supabase: SupabaseClient,
  userId: string,
  id: string,
): Promise<void> {
  await updateOwnReminder(
    supabase,
    userId,
    id,
    { deleted_at: new Date().toISOString() },
    "Suppression",
  );
}
