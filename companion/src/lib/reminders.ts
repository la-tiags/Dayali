import type { SupabaseClient } from "@supabase/supabase-js";
import { AAD, decryptText, isEncrypted } from "./crypto";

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

/**
 * Lit les rappels de l'utilisateur et déchiffre les titres côté client.
 * Lecture seule dans cette tranche : aucune écriture PWA pour l'instant.
 * Tri local (le serveur ne voit que du chiffré pour les titres) :
 * non terminés d'abord, puis échéance croissante (sans échéance en dernier),
 * puis sort_key, puis titre.
 */
export async function fetchReminders(
  supabase: SupabaseClient,
  userId: string,
  dataKey: Uint8Array,
): Promise<Reminder[]> {
  const { data, error } = await supabase
    .from("reminders")
    .select("id,user_id,vault_id,title,done,due_at,list_id,sort_key,updated_at,deleted_at")
    .eq("user_id", userId)
    .is("deleted_at", null);
  if (error) throw new Error(`Lecture des rappels impossible : ${error.message}`);

  const rows = (data ?? []) as ReminderRow[];
  const reminders = await Promise.all(
    rows.map(async (row): Promise<Reminder & { sortKey: string | null }> => {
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
    }),
  );

  reminders.sort((a, b) => {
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

  return reminders.map(({ sortKey: _sortKey, ...reminder }) => reminder);
}
