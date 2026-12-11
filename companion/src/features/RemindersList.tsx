import type { SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useState } from "react";
import { fetchReminders, type Reminder } from "../lib/reminders";

interface RemindersListProps {
  supabase: SupabaseClient;
  userId: string;
  dataKey: Uint8Array;
}

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; reminders: Reminder[] };

const dueFormatter = new Intl.DateTimeFormat("fr-FR", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Liste des rappels synchronisés, titres déchiffrés côté client.
 * Lecture seule dans cette tranche (création et « marquer fait » ensuite).
 */
export function RemindersList({ supabase, userId, dataKey }: RemindersListProps) {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  const load = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const reminders = await fetchReminders(supabase, userId, dataKey);
      setState({ status: "ready", reminders });
    } catch (caught) {
      setState({
        status: "error",
        message: caught instanceof Error ? caught.message : "Lecture impossible.",
      });
    }
  }, [supabase, userId, dataKey]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section aria-labelledby="reminders-title">
      <div className="section-head">
        <h2 id="reminders-title">Vos rappels</h2>
        <button
          type="button"
          className="button button-secondary"
          onClick={() => void load()}
          disabled={state.status === "loading"}
        >
          Actualiser
        </button>
      </div>

      {state.status === "loading" && <p className="loading-state">Chargement et déchiffrage…</p>}

      {state.status === "error" && (
        <div className="card">
          <div className="form-error" role="alert">
            {state.message}
          </div>
          <button type="button" className="button button-secondary" onClick={() => void load()}>
            Réessayer
          </button>
        </div>
      )}

      {state.status === "ready" && state.reminders.length === 0 && (
        <div className="empty-state">
          <p>Aucun rappel synchronisé pour l'instant.</p>
          <p>
            Liez un vault depuis Dayali bureau (Réglages → Synchronisation) puis lancez une
            synchronisation : vos rappels apparaîtront ici, déchiffrés sur cet appareil.
          </p>
        </div>
      )}

      {state.status === "ready" && state.reminders.length > 0 && (
        <ul className="reminder-list">
          {state.reminders.map((reminder) => (
            <li
              key={reminder.id}
              className={reminder.done ? "reminder-item done" : "reminder-item"}
            >
              <div className="reminder-title">
                {reminder.title ?? "Titre illisible (clé différente ou donnée altérée)"}
              </div>
              <div className="reminder-meta">
                {reminder.dueAt && <span>Échéance : {dueFormatter.format(reminder.dueAt)}</span>}
                {reminder.done && <span>Terminé</span>}
                {reminder.plaintext && (
                  <span className="badge" title="Écrit en clair par le bureau avant le chiffrement">
                    non chiffré
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="readonly-note">Lecture seule pour l'instant — l'écriture arrive ensuite.</p>
    </section>
  );
}
