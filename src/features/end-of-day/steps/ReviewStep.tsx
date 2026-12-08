import { useState } from "react";
import { Button } from "../../../components/ui/Button";
import type { ReportAction } from "../../../lib/contracts/end-of-day";
import type { LocalDate, Reminder } from "../../../lib/contracts/types";
import { compactDueLabel } from "../../../lib/reminders";
import styles from "../EndOfDayScreen.module.css";
import type { Intents } from "../useEndOfDay";

const INTENT_LABEL = {
  tomorrow: "Reportée à demain",
  replan: "Replanifiée",
  abandon: "Abandonnée",
  restore: "Restaurée",
} as const;

export interface ReviewStepProps {
  /** Tâches à régler ce soir : prévues aujourd'hui, en retard, ou déjà traitées ce soir. */
  reminders: readonly Reminder[];
  /** Tâches abandonnées ce soir (restaurables). */
  abandoned: readonly Reminder[];
  /** Tâches ouvertes hors de ce bilan (à venir, sans échéance). */
  untouchedCount: number;
  intents: Intents;
  taskErrors: Record<string, string>;
  logicalDate: LocalDate;
  tomorrow: LocalDate;
  locale: string;
  onReport: (id: string, action: ReportAction, newDueDate?: LocalDate) => Promise<boolean>;
}

/** Étape 2 : décider du sort de chaque tâche non terminée du jour. */
export function ReviewStep({
  reminders,
  abandoned,
  untouchedCount,
  intents,
  taskErrors,
  logicalDate,
  tomorrow,
  locale,
  onReport,
}: ReviewStepProps) {
  const [replanFor, setReplanFor] = useState<string | null>(null);
  const [replanDates, setReplanDates] = useState<Record<string, LocalDate>>({});

  const confirmReplan = async (id: string) => {
    const date = replanDates[id] ?? tomorrow;
    if (await onReport(id, "replan", date)) setReplanFor(null);
  };

  return (
    <>
      <section aria-labelledby="step-review" className={styles.section}>
        <h2 id="step-review" className={styles.sectionTitle}>
          Tâches à régler ({reminders.length})
        </h2>
        {reminders.length === 0 ? (
          <p className={styles.emptyNote}>Rien à régler ce soir.</p>
        ) : (
          <ul className={styles.taskList}>
            {reminders.map((reminder) => {
              const intent = intents[reminder.id];
              const due = compactDueLabel(reminder, logicalDate, locale);
              const overdue = reminder.dueDate !== null && reminder.dueDate < logicalDate;
              const error = taskErrors[reminder.id];
              return (
                <li key={reminder.id} className={styles.taskItem}>
                  <div className={styles.taskContentRow}>
                    <div className={styles.taskTitleInfo}>
                      <strong className={styles.taskTitle}>{reminder.title}</strong>
                      {due ? (
                        <span className={overdue ? styles.taskDueOverdue : styles.taskDueDate}>
                          {due}
                        </span>
                      ) : null}
                      {intent ? (
                        <span className={styles.taskIntent}>{INTENT_LABEL[intent.action]}</span>
                      ) : null}
                    </div>
                    <div className={styles.taskActions}>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Reporter à demain : ${reminder.title}`}
                        onClick={() => void onReport(reminder.id, "tomorrow")}
                      >
                        Demain
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Replanifier : ${reminder.title}`}
                        onClick={() => setReplanFor(replanFor === reminder.id ? null : reminder.id)}
                      >
                        Replanifier
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Abandonner : ${reminder.title}`}
                        onClick={() => void onReport(reminder.id, "abandon")}
                      >
                        Abandonner
                      </Button>
                    </div>
                  </div>
                  {replanFor === reminder.id ? (
                    <div className={styles.replanForm}>
                      <input
                        type="date"
                        className={styles.dateInput}
                        aria-label={`Nouvelle date pour : ${reminder.title}`}
                        min={tomorrow}
                        value={replanDates[reminder.id] ?? tomorrow}
                        onChange={(event) =>
                          setReplanDates((prev) => ({
                            ...prev,
                            [reminder.id]: event.target.value as LocalDate,
                          }))
                        }
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        aria-label={`Confirmer la nouvelle date : ${reminder.title}`}
                        onClick={() => void confirmReplan(reminder.id)}
                      >
                        Confirmer
                      </Button>
                    </div>
                  ) : null}
                  {error ? (
                    <p role="alert" className={styles.taskError}>
                      {error}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {untouchedCount > 0 ? (
          <p className={styles.sectionHint}>
            {untouchedCount === 1
              ? "1 autre tâche ouverte (à venir ou sans échéance) n'est pas concernée."
              : `${untouchedCount} autres tâches ouvertes (à venir ou sans échéance) ne sont pas concernées.`}
          </p>
        ) : null}
      </section>

      {abandoned.length > 0 ? (
        <section aria-labelledby="step-abandoned" className={styles.section}>
          <h2 id="step-abandoned" className={styles.sectionTitle}>
            Abandonnées ce soir ({abandoned.length})
          </h2>
          <ul className={styles.taskList}>
            {abandoned.map((reminder) => (
              <li key={reminder.id} className={styles.abandonedItem}>
                <span className={styles.abandonedTitle}>{reminder.title}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Restaurer : ${reminder.title}`}
                  onClick={() => void onReport(reminder.id, "restore")}
                >
                  Restaurer
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
