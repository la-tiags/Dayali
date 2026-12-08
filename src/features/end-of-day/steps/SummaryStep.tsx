import styles from "../EndOfDayScreen.module.css";

export interface SummaryStepProps {
  doneCount: number;
  postponedCount: number;
  abandonedCount: number;
  addedCount: number;
}

/** Étape 4 : le bilan de la soirée, en quatre chiffres. */
export function SummaryStep({
  doneCount,
  postponedCount,
  abandonedCount,
  addedCount,
}: SummaryStepProps) {
  const stats = [
    { label: "Terminées", value: doneCount },
    { label: "Reportées", value: postponedCount },
    { label: "Abandonnées", value: abandonedCount },
    { label: "Ajoutées pour demain", value: addedCount },
  ];
  return (
    <section aria-labelledby="step-summary" className={styles.section}>
      <h2 id="step-summary" className={styles.sectionTitle}>
        Bilan de la journée
      </h2>
      <div className={styles.statsGrid}>
        {stats.map((stat) => (
          <div key={stat.label} className={styles.statCard}>
            <span className={styles.statValue}>{stat.value}</span>
            <span className={styles.statLabel}>{stat.label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
