import { addDays } from "./agenda";
import type { LocalDate, Reminder } from "./contracts/types";
import { getIpc } from "./ipc";

/** Décision prise pour un reste de la veille. */
export type CarryOverDecision =
  | { readonly action: "done" }
  | { readonly action: "replan"; readonly newDueDate: LocalDate }
  | { readonly action: "abandon" };

/**
 * Applique une décision de report sur un rappel resté ouvert.
 *
 * La veille de la journée logique courante sert de `sourceDay`, comme pour
 * l'écran de fin de journée : c'est cette entrée d'historique qui retire le
 * rappel des candidats au report, sans jamais supprimer ni réécrire un fichier
 * illisible. Le hash est relu juste avant l'écriture pour que la précondition
 * décrive bien la version sur laquelle porte la décision.
 */
export async function resolveCarryOver(
  reminder: Reminder,
  decision: CarryOverDecision,
  logicalDate: LocalDate,
): Promise<void> {
  const ref = await getIpc().reminderFileRef({ id: reminder.id });
  if (decision.action === "done") {
    // Un reste oublié peut avoir été fait sans que l'écran de fin de journée
    // ait été ouvert : il sort des candidats par son statut, sans entrée
    // d'historique (rien n'a été reporté).
    const at = new Date().toISOString();
    await getIpc().reminderSave({
      reminder: { ...reminder, status: "done", completedAt: at, updatedAt: at },
      expected: ref.hash,
    });
    return;
  }
  await getIpc().reminderReport({
    reminderId: reminder.id,
    action: decision.action,
    ...(decision.action === "replan" ? { newDueDate: decision.newDueDate } : {}),
    expected: ref.hash,
    sourceDay: addDays(logicalDate, -1),
    logicalDay: logicalDate,
  });
}
