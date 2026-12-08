import { type KeyboardEvent, useId, useState } from "react";
import { Button } from "../../../components/ui/Button";
import { calendarItemKey, eventTimeRange } from "../../../lib/agenda";
import type {
  CalendarListResult,
  LocalDate,
  Reminder,
  ReminderList,
} from "../../../lib/contracts/types";
import { formatLocalDateLong } from "../../../lib/time";
import styles from "../EndOfDayScreen.module.css";
import type { Intents } from "../useEndOfDay";

export interface TomorrowStepProps {
  tomorrow: LocalDate;
  locale: string;
  /** Agenda de demain, vu avant de planifier les tâches. */
  events: CalendarListResult | null;
  /** Tâches ouvertes prévues demain (reportées, déjà planifiées ou ajoutées ce soir). */
  tasks: readonly Reminder[];
  createdTaskIds: readonly string[];
  intents: Intents;
  lists: readonly ReminderList[];
  targetListId: string;
  onTargetListChange: (listId: string) => void;
  onAdd: (title: string) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
  error: string | null;
  busy: boolean;
}

/** Étape 3 : voir l'agenda de demain, puis y poser les tâches à ne pas oublier. */
export function TomorrowStep({
  tomorrow,
  locale,
  events,
  tasks,
  createdTaskIds,
  intents,
  lists,
  targetListId,
  onTargetListChange,
  onAdd,
  onRemove,
  error,
  busy,
}: TomorrowStepProps) {
  const [title, setTitle] = useState("");
  const inputId = useId();
  const activeLists = lists.filter((list) => !list.archived);
  const items = events?.items ?? [];

  const submit = async () => {
    if (busy || !title.trim()) return;
    // Le champ n'est vidé qu'en cas de succès : en cas d'échec, rien n'est perdu.
    if (await onAdd(title)) setTitle("");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void submit();
  };

  return (
    <>
      <section aria-labelledby="step-agenda" className={styles.section}>
        <h2 id="step-agenda" className={styles.sectionTitle}>
          Agenda de demain
        </h2>
        <p className={styles.sectionHint}>{formatLocalDateLong(tomorrow, locale)}</p>
        {items.length === 0 ? (
          <p className={styles.emptyNote}>Rien dans l'agenda demain.</p>
        ) : (
          <ul className={styles.taskList}>
            {items.map((item) => (
              <li key={calendarItemKey(item)} className={styles.agendaItem}>
                <span className={styles.agendaTime}>{eventTimeRange(item, locale)}</span>
                <span>{item.title}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="step-tomorrow" className={styles.section}>
        <h2 id="step-tomorrow" className={styles.sectionTitle}>
          Tâches pour demain ({tasks.length})
        </h2>
        {tasks.length === 0 ? (
          <p className={styles.emptyNote}>Aucune tâche prévue demain pour l'instant.</p>
        ) : (
          <ul className={styles.quickAddList}>
            {tasks.map((task) => {
              const createdTonight = createdTaskIds.includes(task.id);
              const intent = intents[task.id];
              return (
                <li key={task.id} className={styles.quickAddItem}>
                  <span className={styles.taskTitleInfo}>
                    <span>{task.title}</span>
                    {createdTonight ? (
                      <span className={styles.taskIntent}>Ajoutée ce soir</span>
                    ) : intent ? (
                      <span className={styles.taskIntent}>Reportée</span>
                    ) : null}
                  </span>
                  {createdTonight ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Supprimer : ${task.title}`}
                      onClick={() => void onRemove(task.id)}
                    >
                      Supprimer
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        <label htmlFor={inputId} className={styles.quickAddLabel}>
          Nouvelle tâche pour demain
        </label>
        <div className={styles.quickAddRow}>
          <input
            id={inputId}
            type="text"
            className={styles.textInput}
            placeholder="Ex. préparer la réunion de cadrage"
            value={title}
            disabled={busy}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          {activeLists.length > 1 ? (
            <select
              className={styles.listSelect}
              aria-label="Liste de la nouvelle tâche"
              value={targetListId}
              onChange={(event) => onTargetListChange(event.target.value)}
            >
              {activeLists.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <p className={styles.sectionHint}>Entrée pour ajouter.</p>
        {error ? (
          <p role="alert" className={styles.taskError}>
            {error}
          </p>
        ) : null}
      </section>
    </>
  );
}
