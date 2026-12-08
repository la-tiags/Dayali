import { Icon } from "../../../components/ui/Icon";
import type { Reminder } from "../../../lib/contracts/types";
import styles from "../EndOfDayScreen.module.css";

export interface DoneStepProps {
  done: readonly Reminder[];
}

/** Étape 1 : ce qui a été fait aujourd'hui. On commence par le positif, pas par les retards. */
export function DoneStep({ done }: DoneStepProps) {
  return (
    <section aria-labelledby="step-done" className={styles.section}>
      <h2 id="step-done" className={styles.sectionTitle}>
        Accompli aujourd'hui ({done.length})
      </h2>
      {done.length === 0 ? (
        <p className={styles.emptyNote}>Aucune tâche terminée aujourd'hui.</p>
      ) : (
        <ul className={styles.taskList}>
          {done.map((reminder) => (
            <li key={reminder.id} className={styles.doneTaskItem}>
              <span className={styles.doneCheckBadge}>
                <Icon name="check" size={12} />
              </span>
              <span className={styles.doneTaskTitle}>{reminder.title}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
