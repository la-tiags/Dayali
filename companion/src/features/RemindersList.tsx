import type { SupabaseClient } from "@supabase/supabase-js";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  createReminder,
  deleteReminder,
  fetchReminders,
  type Reminder,
  renameReminder,
  setReminderDone,
  sortReminders,
  TITLE_MAX_LENGTH,
} from "../lib/reminders";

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

function errorMessage(caught: unknown, fallback: string): string {
  return caught instanceof Error ? caught.message : fallback;
}

/**
 * Liste des rappels synchronisés, titres déchiffrés côté client, avec
 * écriture : créer, cocher/décocher, renommer, supprimer (douce). Chaque
 * écriture attend la confirmation du serveur avant de changer l'affichage ;
 * en cas d'échec, l'état local ne bouge pas et l'erreur est montrée —
 * aucune écriture silencieusement perdue.
 */
export function RemindersList({ supabase, userId, dataKey }: RemindersListProps) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());

  // Formulaire de création.
  const [newTitle, setNewTitle] = useState("");
  const [newDue, setNewDue] = useState("");
  const [creating, setCreating] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);

  // Renommage et suppression en ligne, un seul rappel à la fois.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const reminders = await fetchReminders(supabase, userId, dataKey);
      setState({ status: "ready", reminders });
    } catch (caught) {
      setState({ status: "error", message: errorMessage(caught, "Lecture impossible.") });
    }
  }, [supabase, userId, dataKey]);

  useEffect(() => {
    void load();
  }, [load]);

  function patchReminders(patch: (reminders: Reminder[]) => Reminder[]) {
    setState((current) =>
      current.status === "ready"
        ? { status: "ready", reminders: sortReminders(patch(current.reminders)) }
        : current,
    );
  }

  async function runOnReminder(id: string, action: () => Promise<void>) {
    setActionError(null);
    setBusyIds((current) => new Set(current).add(id));
    try {
      await action();
    } catch (caught) {
      setActionError(errorMessage(caught, "Écriture impossible."));
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    if (creating) return;
    setActionError(null);
    setCreating(true);
    try {
      const dueAt = newDue ? new Date(newDue) : null;
      if (dueAt && Number.isNaN(dueAt.getTime())) {
        throw new Error("Échéance invalide.");
      }
      const reminder = await createReminder(supabase, userId, dataKey, {
        title: newTitle,
        dueAt,
      });
      patchReminders((reminders) => [...reminders, reminder]);
      setNewTitle("");
      setNewDue("");
      titleInputRef.current?.focus();
    } catch (caught) {
      // Le titre saisi reste dans le champ : rien n'est perdu.
      setActionError(errorMessage(caught, "Création impossible."));
    } finally {
      setCreating(false);
    }
  }

  function handleToggle(reminder: Reminder, done: boolean) {
    void runOnReminder(reminder.id, async () => {
      await setReminderDone(supabase, userId, reminder.id, done);
      patchReminders((reminders) =>
        reminders.map((item) => (item.id === reminder.id ? { ...item, done } : item)),
      );
    });
  }

  async function handleRename(event: FormEvent, reminder: Reminder) {
    event.preventDefault();
    await runOnReminder(reminder.id, async () => {
      const title = await renameReminder(supabase, userId, dataKey, reminder.id, editTitle);
      patchReminders((reminders) =>
        reminders.map((item) =>
          item.id === reminder.id ? { ...item, title, plaintext: false } : item,
        ),
      );
      setEditingId(null);
    });
  }

  function handleDelete(reminder: Reminder) {
    void runOnReminder(reminder.id, async () => {
      await deleteReminder(supabase, userId, reminder.id);
      patchReminders((reminders) => reminders.filter((item) => item.id !== reminder.id));
      setConfirmingDeleteId(null);
    });
  }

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

      <form className="card create-form" onSubmit={(event) => void handleCreate(event)}>
        <label className="field">
          <span className="field-label">Nouveau rappel</span>
          <input
            ref={titleInputRef}
            className="input"
            type="text"
            value={newTitle}
            onChange={(event) => setNewTitle(event.target.value)}
            maxLength={TITLE_MAX_LENGTH}
            placeholder="Ex. Appeler le dentiste"
            autoComplete="off"
            required
          />
        </label>
        <label className="field">
          <span className="field-label">Échéance (optionnel)</span>
          <input
            className="input"
            type="datetime-local"
            value={newDue}
            onChange={(event) => setNewDue(event.target.value)}
          />
        </label>
        <button type="submit" className="button button-primary" disabled={creating}>
          {creating ? "Chiffrement et envoi…" : "Ajouter le rappel"}
        </button>
        <p className="field-hint">
          Le titre est chiffré sur cet appareil avant l'envoi ; le serveur ne le voit jamais.
        </p>
      </form>

      {actionError && (
        <div className="form-error action-error" role="alert">
          {actionError}
        </div>
      )}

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
          <p>Aucun rappel pour l'instant.</p>
          <p>
            Créez-en un ci-dessus, ou liez un vault depuis Dayali bureau (Réglages →
            Synchronisation) : vos rappels apparaîtront ici, déchiffrés sur cet appareil.
          </p>
        </div>
      )}

      {state.status === "ready" && state.reminders.length > 0 && (
        <ul className="reminder-list">
          {state.reminders.map((reminder) => {
            const busy = busyIds.has(reminder.id);
            const displayTitle =
              reminder.title ?? "Titre illisible (clé différente ou donnée altérée)";
            return (
              <li
                key={reminder.id}
                className={reminder.done ? "reminder-item done" : "reminder-item"}
              >
                <div className="reminder-row">
                  <label className="reminder-check">
                    <input
                      type="checkbox"
                      checked={reminder.done}
                      disabled={busy}
                      onChange={(event) => handleToggle(reminder, event.target.checked)}
                      aria-label={`Marquer « ${displayTitle} » comme ${reminder.done ? "à faire" : "terminé"}`}
                    />
                  </label>
                  <div className="reminder-main">
                    <div className="reminder-title">{displayTitle}</div>
                    <div className="reminder-meta">
                      {reminder.dueAt && (
                        <span>Échéance : {dueFormatter.format(reminder.dueAt)}</span>
                      )}
                      {reminder.done && <span>Terminé</span>}
                      {reminder.plaintext && (
                        <span
                          className="badge"
                          title="Écrit en clair par le bureau avant le chiffrement"
                        >
                          non chiffré
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {editingId === reminder.id ? (
                  <form
                    className="reminder-edit"
                    onSubmit={(event) => void handleRename(event, reminder)}
                  >
                    <label className="field">
                      <span className="field-label">Nouveau titre</span>
                      <input
                        className="input"
                        type="text"
                        value={editTitle}
                        onChange={(event) => setEditTitle(event.target.value)}
                        maxLength={TITLE_MAX_LENGTH}
                        autoComplete="off"
                        // biome-ignore lint/a11y/noAutofocus: focus déplacé sur le champ qui vient de s'ouvrir à la demande de l'utilisateur
                        autoFocus
                        required
                      />
                    </label>
                    <div className="reminder-actions">
                      <button type="submit" className="button button-primary" disabled={busy}>
                        Enregistrer
                      </button>
                      <button
                        type="button"
                        className="button button-secondary"
                        onClick={() => setEditingId(null)}
                        disabled={busy}
                      >
                        Annuler
                      </button>
                    </div>
                  </form>
                ) : confirmingDeleteId === reminder.id ? (
                  <div className="reminder-confirm">
                    <p>Supprimer ce rappel ? Il disparaîtra de tous vos appareils synchronisés.</p>
                    <div className="reminder-actions">
                      <button
                        type="button"
                        className="button button-danger"
                        onClick={() => handleDelete(reminder)}
                        disabled={busy}
                      >
                        Oui, supprimer
                      </button>
                      <button
                        type="button"
                        className="button button-secondary"
                        onClick={() => setConfirmingDeleteId(null)}
                        disabled={busy}
                      >
                        Annuler
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="reminder-actions">
                    <button
                      type="button"
                      className="button button-ghost"
                      disabled={busy || reminder.title === null}
                      onClick={() => {
                        setConfirmingDeleteId(null);
                        setEditTitle(reminder.title ?? "");
                        setEditingId(reminder.id);
                      }}
                    >
                      Renommer
                    </button>
                    <button
                      type="button"
                      className="button button-ghost"
                      disabled={busy}
                      onClick={() => {
                        setEditingId(null);
                        setConfirmingDeleteId(reminder.id);
                      }}
                    >
                      Supprimer
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
