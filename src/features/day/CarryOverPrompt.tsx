import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { type CarryOverDecision, resolveCarryOver } from "../../lib/carryOver";
import type { Reminder } from "../../lib/contracts/types";
import { normalizeIpcError, userMessage } from "../../lib/ipc/errors";
import { formatLocalDateLong } from "../../lib/time";
import { useAppStore } from "../../stores/app.store";
import { CarryOverActions } from "../today/CarryOverActions";
import styles from "./CarryOverPrompt.module.css";

/**
 * Fenêtre de report du début de journée, pour qui a désactivé l'accueil.
 *
 * Les restes de la veille doivent être tranchés : les replanifier ou les
 * abandonner. Fermer la fenêtre (bouton, Échap, clic extérieur) revient à
 * ignorer : les tâches encore en attente sont alors abandonnées pour qu'elles
 * ne traînent pas indéfiniment dans « Ma journée ».
 */
export function CarryOverPrompt() {
  const config = useAppStore((state) => state.config);
  const dayState = useAppStore((state) => state.dayState);
  const refreshDayState = useAppStore((state) => state.refreshDayState);
  const reloadReminders = useAppStore((state) => state.reloadReminders);

  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enabled = config?.openDashboardOnLaunch === true;
  const logicalDate = dayState?.logicalDay ?? null;
  const candidates = enabled ? (dayState?.carryOverCandidates ?? []) : [];
  // La fenêtre reste ouverte tant qu'une tâche attend une décision : c'est le
  // seul report possible quand l'accueil est désactivé.
  const open = candidates.length > 0;
  const locale = config?.locale ?? "fr-FR";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      return;
    }
    if (typeof dialog.close === "function") {
      if (dialog.open) dialog.close();
      return;
    }
    dialog.removeAttribute("open");
  }, [open]);

  // Fermeture = journée non traitée : on abandonne explicitement les restes.
  const ignoreAll = useCallback(async () => {
    if (pending || !logicalDate) return;
    setPending(true);
    setError(null);
    try {
      for (const reminder of candidates) {
        await resolveCarryOver(reminder, { action: "abandon" }, logicalDate);
      }
      await refreshDayState();
      await reloadReminders();
    } catch (cause) {
      // Un échec ne doit pas simuler l'abandon des tâches restantes : la
      // fenêtre reste ouverte avec l'erreur, et un nouvel essai est possible.
      setError(userMessage(normalizeIpcError(cause)));
    } finally {
      setPending(false);
    }
  }, [candidates, logicalDate, pending, refreshDayState, reloadReminders]);

  const resolveOne = useCallback(
    async (reminder: Reminder, decision: CarryOverDecision) => {
      if (!logicalDate) return;
      await resolveCarryOver(reminder, decision, logicalDate);
      await refreshDayState();
      await reloadReminders();
    },
    [logicalDate, refreshDayState, reloadReminders],
  );

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      data-testid="carry-over-prompt"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        void ignoreAll();
      }}
    >
      <div className={styles.panel}>
        <header className={styles.header}>
          <p className={styles.eyebrow}>
            Nouvelle journée
            {logicalDate ? ` · ${formatLocalDateLong(logicalDate, locale)}` : null}
          </p>
          <h2 className={styles.title} id={titleId}>
            Des tâches attendent une décision
          </h2>
          <p className={styles.intro}>
            Ces tâches étaient prévues au plus tard hier et n'ont pas été terminées. Replanifiez-les
            pour aujourd'hui, demain ou un autre jour, ou abandonnez-les.
          </p>
        </header>

        <ul className={styles.list}>
          {candidates.map((reminder) => (
            <li className={styles.item} key={reminder.id}>
              <span className={styles.itemTitle}>{reminder.title}</span>
              <CarryOverActions
                reminder={reminder}
                logicalDate={logicalDate ?? ""}
                onResolve={resolveOne}
              />
            </li>
          ))}
        </ul>

        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}

        <footer className={styles.footer}>
          <p className={styles.warning}>
            Fermer cette fenêtre abandonne les tâches encore en attente. Aucun fichier n'est
            supprimé : elles passent au statut « abandonné » et restent récupérables.
          </p>
          <div className={styles.footerActions}>
            <Button
              variant="secondary"
              onClick={() => void ignoreAll()}
              disabled={pending}
              aria-label="Ignorer et abandonner les tâches non traitées"
            >
              {pending ? "Abandon…" : "Ignorer et abandonner"}
            </Button>
            <Button
              variant="ghost"
              onClick={() => void ignoreAll()}
              disabled={pending}
              aria-label="Fermer et abandonner les tâches non traitées"
            >
              <Icon name="x" />
            </Button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
