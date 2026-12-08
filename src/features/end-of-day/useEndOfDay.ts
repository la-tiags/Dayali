import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReportAction } from "../../lib/contracts/end-of-day";
import {
  type EndOfDayDraftState,
  loadEndOfDayDraft,
  saveEndOfDayDraft,
} from "../../lib/contracts/end-of-day-draft";
import type {
  CalendarListResult,
  LocalDate,
  Reminder,
  ReminderList,
} from "../../lib/contracts/types";
import { logicalDay } from "../../lib/day";
import { getIpc } from "../../lib/ipc";
import { normalizeIpcError, userMessage } from "../../lib/ipc/errors";

/** Décision prise ce soir sur une tâche ; réaffichée après une fermeture accidentelle. */
export interface Intent {
  action: ReportAction;
  newDueDate?: LocalDate;
}
export type Intents = Record<string, Intent>;

export interface UseEndOfDayInput {
  vaultRoot: string;
  machineId: string;
  logicalDate: LocalDate;
  tomorrow: LocalDate;
  dayStartHour: number;
  timeZone: string;
}

function intentsFromDraft(draft: EndOfDayDraftState | null): Intents {
  const intents: Intents = {};
  for (const [id, intent] of Object.entries(draft?.intents ?? {})) {
    intents[id] = {
      action: intent.action,
      ...(intent.newDueDate ? { newDueDate: intent.newDueDate } : {}),
    };
  }
  return intents;
}

/** Liste proposée par défaut pour les tâches de demain : la première liste active. */
function pickDefaultList(lists: readonly ReminderList[]): ReminderList | undefined {
  return [...lists]
    .filter((list) => !list.archived)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, "fr"))[0];
}

/**
 * Données et actions de la fin de journée.
 *
 * Un seul modèle : chaque décision (reporter, replanifier, abandonner, restaurer, créer ou
 * supprimer une tâche de demain) est appliquée tout de suite dans le vault. Le bouton final
 * ne sauvegarde donc plus rien ; il ne fait que clore la soirée.
 */
export function useEndOfDay({
  vaultRoot,
  machineId,
  logicalDate,
  tomorrow,
  dayStartHour,
  timeZone,
}: UseEndOfDayInput) {
  const [initialDraft] = useState(() => loadEndOfDayDraft(vaultRoot, logicalDate));
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [lists, setLists] = useState<ReminderList[]>([]);
  const [calendarTomorrow, setCalendarTomorrow] = useState<CalendarListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [taskErrors, setTaskErrors] = useState<Record<string, string>>({});
  const [intents, setIntents] = useState<Intents>(() => intentsFromDraft(initialDraft));
  const [createdTaskIds, setCreatedTaskIds] = useState<string[]>(
    () => initialDraft?.createdTaskIds ?? [],
  );
  const [targetListId, setTargetListId] = useState("");
  const [quickAddBusy, setQuickAddBusy] = useState(false);
  const [quickAddError, setQuickAddError] = useState<string | null>(null);

  // --- Chargement : rappels, listes et agenda de demain -------------------------------------
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reloadKey` relance volontairement le chargement.
  useEffect(() => {
    let mounted = true;
    async function loadData() {
      try {
        setLoading(true);
        setLoadError(null);
        const [reminderItems, listDefs, calendar] = await Promise.all([
          getIpc().reminderList(),
          getIpc().reminderListDefs(),
          getIpc().calendarList({ from: tomorrow, to: tomorrow }),
        ]);
        if (!mounted) return;
        setReminders(reminderItems);
        setLists(listDefs);
        setCalendarTomorrow(calendar);
        setTargetListId((current) =>
          listDefs.some((list) => list.id === current && !list.archived)
            ? current
            : (pickDefaultList(listDefs)?.id ?? ""),
        );
      } catch (err) {
        if (!mounted) return;
        setLoadError(userMessage(normalizeIpcError(err)));
      } finally {
        if (mounted) setLoading(false);
      }
    }
    void loadData();
    return () => {
      mounted = false;
    };
  }, [tomorrow, reloadKey]);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  // --- Brouillon : mémorise l'état de la soirée sur cette machine ---------------------------
  const draftKey = `${vaultRoot}|${logicalDate}`;
  const lastDraftKey = useRef(draftKey);
  useEffect(() => {
    if (lastDraftKey.current !== draftKey) {
      // Le jour logique a changé pendant que l'écran était ouvert : on repart de ce jour-là.
      lastDraftKey.current = draftKey;
      const draft = loadEndOfDayDraft(vaultRoot, logicalDate);
      setIntents(intentsFromDraft(draft));
      setCreatedTaskIds(draft?.createdTaskIds ?? []);
      return;
    }
    if (Object.keys(intents).length === 0 && createdTaskIds.length === 0) return;
    saveEndOfDayDraft({
      vaultRoot,
      logicalDate,
      intents: Object.fromEntries(
        Object.entries(intents).map(([id, intent]) => [
          id,
          {
            reminderId: id,
            action: intent.action,
            ...(intent.newDueDate ? { newDueDate: intent.newDueDate } : {}),
          },
        ]),
      ),
      createdTaskIds,
      updatedAt: new Date().toISOString(),
    });
  }, [draftKey, vaultRoot, logicalDate, intents, createdTaskIds]);

  // --- Décisions sur les tâches non terminées ------------------------------------------------
  const report = useCallback(
    async (reminderId: string, action: ReportAction, newDueDate?: LocalDate): Promise<boolean> => {
      setTaskErrors((prev) => ({ ...prev, [reminderId]: "" }));
      try {
        const ref = await getIpc().reminderFileRef({ id: reminderId });
        const targetDueDate =
          action === "tomorrow"
            ? tomorrow
            : action === "replan"
              ? (newDueDate ?? tomorrow)
              : undefined;
        const updated = await getIpc().reminderReport({
          reminderId,
          action,
          ...(targetDueDate ? { newDueDate: targetDueDate } : {}),
          expected: ref.hash,
          sourceDay: logicalDate,
          logicalDay: logicalDate,
        });
        setReminders((prev) => prev.map((item) => (item.id === reminderId ? updated : item)));
        setIntents((prev) => ({
          ...prev,
          [reminderId]: { action, ...(targetDueDate ? { newDueDate: targetDueDate } : {}) },
        }));
        return true;
      } catch (err) {
        setTaskErrors((prev) => ({ ...prev, [reminderId]: userMessage(normalizeIpcError(err)) }));
        return false;
      }
    },
    [tomorrow, logicalDate],
  );

  // --- Tâches pour demain : créées tout de suite, erreurs visibles ---------------------------
  const addTomorrowTask = useCallback(
    async (rawTitle: string): Promise<boolean> => {
      const title = rawTitle.trim();
      if (!title) return false;
      if (!targetListId) {
        setQuickAddError("Aucune liste de rappels n'est disponible dans ce vault.");
        return false;
      }
      setQuickAddBusy(true);
      setQuickAddError(null);
      try {
        const now = new Date().toISOString();
        const saved = await getIpc().reminderSave({
          reminder: {
            schemaVersion: 1,
            id: crypto.randomUUID(),
            listId: targetListId,
            title,
            notes: null,
            status: "open",
            dueDate: tomorrow,
            dueTime: null,
            dueTimeZone: null,
            projectId: null,
            completedAt: null,
            abandonedAt: null,
            recurrence: null,
            sortKey: null,
            createdAt: now,
            updatedAt: now,
            machineId,
          },
        });
        setReminders((prev) => [...prev, saved]);
        setCreatedTaskIds((prev) => [...prev, saved.id]);
        return true;
      } catch (err) {
        setQuickAddError(userMessage(normalizeIpcError(err)));
        return false;
      } finally {
        setQuickAddBusy(false);
      }
    },
    [targetListId, tomorrow, machineId],
  );

  const removeCreatedTask = useCallback(async (reminderId: string): Promise<boolean> => {
    setQuickAddError(null);
    try {
      const ref = await getIpc().reminderFileRef({ id: reminderId });
      await getIpc().reminderDelete({ id: reminderId, expected: ref.hash });
      setReminders((prev) => prev.filter((item) => item.id !== reminderId));
      setCreatedTaskIds((prev) => prev.filter((id) => id !== reminderId));
      return true;
    } catch (err) {
      setQuickAddError(userMessage(normalizeIpcError(err)));
      return false;
    }
  }, []);

  // --- Dérivés -------------------------------------------------------------------------------
  const derived = useMemo(() => {
    const open = reminders.filter((item) => item.status === "open");
    // À régler ce soir : prévu aujourd'hui, en retard, ou déjà traité pendant cette soirée
    // (pour qu'une tâche reportée ne disparaisse pas sous les yeux de l'utilisateur).
    const toReview = open
      .filter((item) => (item.dueDate !== null && item.dueDate <= logicalDate) || intents[item.id])
      .sort(
        (a, b) =>
          (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") ||
          a.createdAt.localeCompare(b.createdAt),
      );
    const reviewIds = new Set(toReview.map((item) => item.id));
    const done = reminders.filter(
      (item) =>
        item.status === "done" &&
        item.completedAt !== null &&
        logicalDay(item.completedAt, dayStartHour, timeZone) === logicalDate,
    );
    // Abandonnées ce soir seulement : l'historique complet n'a rien à faire ici.
    const abandonedTonight = reminders.filter(
      (item) =>
        item.status === "abandoned" &&
        (intents[item.id]?.action === "abandon" ||
          (item.abandonedAt
            ? logicalDay(item.abandonedAt, dayStartHour, timeZone) === logicalDate
            : false)),
    );
    const tomorrowTasks = open
      .filter((item) => item.dueDate === tomorrow)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // Ouvertes mais hors de ce bilan : à venir plus tard, ou sans échéance.
    const untouchedCount = open.filter(
      (item) => !reviewIds.has(item.id) && item.dueDate !== tomorrow,
    ).length;
    const decisions = Object.values(intents);
    return {
      done,
      toReview,
      abandonedTonight,
      tomorrowTasks,
      untouchedCount,
      postponedCount: decisions.filter((i) => i.action === "tomorrow" || i.action === "replan")
        .length,
      abandonedCount: decisions.filter((i) => i.action === "abandon").length,
    };
  }, [reminders, intents, logicalDate, tomorrow, dayStartHour, timeZone]);

  return {
    loading,
    loadError,
    reload,
    lists,
    calendarTomorrow,
    intents,
    taskErrors,
    createdTaskIds,
    targetListId,
    setTargetListId,
    quickAddBusy,
    quickAddError,
    report,
    addTomorrowTask,
    removeCreatedTask,
    ...derived,
    addedCount: createdTaskIds.length,
  };
}
