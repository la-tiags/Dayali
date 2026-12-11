import type { FormEvent, KeyboardEvent } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { DelayedStatus } from "../../components/ui/DelayedStatus";
import { Icon } from "../../components/ui/Icon";
import { isWebShell } from "../../lib/capabilities";
import type { LocalDate, Reminder, ReminderList } from "../../lib/contracts/types";
import { formatLocalDate, logicalDay } from "../../lib/day";
import { userMessage } from "../../lib/ipc/errors";
import { countLabel } from "../../lib/plural";
import {
  applyRemindersFilter,
  filterForMaJournee,
  prioritizeReminders,
  toggleReminderStatus,
} from "../../lib/reminders";
import { resolveTimeZone, systemTimeZone } from "../../lib/time";
import { useClock } from "../../lib/useClock";
import { useAppStore } from "../../stores/app.store";
import { ReminderRow } from "./ReminderRow";
import styles from "./RemindersScreen.module.css";

export interface RemindersScreenProps {
  /** Instant injecté (tests) ; par défaut l'horloge de l'écran. */
  now?: Date;
  /** Fuseau d'affichage injecté ; par défaut celui de la machine. */
  timeZone?: string;
  locale?: string;
  /** Journée logique injectée ; sinon calculée depuis la config et l'état de journée. */
  logicalDate?: LocalDate;
}

function sortByOrder(lists: readonly ReminderList[]): ReminderList[] {
  return [...lists].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, "fr"));
}

/**
 * Module Rappels (Vague C — Pattern Apple Rappels) :
 * - Saisie rapide en haut de la liste avec Entrée.
 * - Panneau de propriétés avancées `(i)` (date, heure, priorité, notes, récurrence, liste).
 * - Listes claires avec cases à cocher, hiérarchie visuelle, échéances discrètes et séparation des tâches terminées.
 */
export function RemindersScreen({
  now: injectedNow,
  timeZone: injectedTimeZone,
  locale: injectedLocale,
  logicalDate: injectedLogicalDate,
}: RemindersScreenProps) {
  const vault = useAppStore((state) => state.vault);
  const config = useAppStore((state) => state.config);
  const dayState = useAppStore((state) => state.dayState);
  const reminders = useAppStore((state) => state.reminders);
  const activeFilter = useAppStore((state) => state.remindersFilter);
  const loadReminders = useAppStore((state) => state.loadReminders);
  const reloadReminders = useAppStore((state) => state.reloadReminders);
  const saveReminder = useAppStore((state) => state.saveReminder);
  const deleteReminder = useAppStore((state) => state.deleteReminder);
  const saveReminderList = useAppStore((state) => state.saveReminderList);

  // Coquille web : notes, priorité et définitions de listes ne sont pas
  // synchronisées (docs/DAYALI-COMPAGNON.md §5.5) — champs masqués plutôt
  // que faussement enregistrables (perte silencieuse).
  const web = isWebShell();
  const clock = useClock(30_000);
  const now = injectedNow ?? clock;
  const resolvedZone = resolveTimeZone(injectedTimeZone ?? systemTimeZone());
  const timeZone = resolvedZone.timeZone;
  const locale = injectedLocale ?? config?.locale ?? "fr-FR";
  const logicalDate =
    injectedLogicalDate ??
    (config && dayState
      ? logicalDay(now, config.dayStartHour, timeZone)
      : formatLocalDate(now, timeZone));

  const titleId = useId();
  const quickDateId = useId();
  const quickListFieldId = useId();

  const [quickTitle, setQuickTitle] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [selectedListId, setSelectedListId] = useState<string | null>(null);
  // Saisie rapide : échéance et liste de destination (null = valeur par défaut déduite de la vue).
  const [quickDate, setQuickDate] = useState<string | null>(null);
  const [quickListId, setQuickListId] = useState<string | null>(null);
  const [isCreatingList, setIsCreatingList] = useState(false);
  const [newListName, setNewListName] = useState("");

  // Panneau avancé (i)
  const [inspectingReminder, setInspectingReminder] = useState<Reminder | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editDueDate, setEditDueDate] = useState("");
  const [editDueTime, setEditDueTime] = useState("");
  const [editPriority, setEditPriority] = useState<"low" | "medium" | "high" | null>(null);
  const [editListId, setEditListId] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [showCompleted, setShowCompleted] = useState(true);

  const selectList = (id: string | null) => {
    setSelectedListId(id);
    setQuickListId(null);
  };

  const lists = useMemo(() => sortByOrder(reminders.lists), [reminders.lists]);
  const availableLists = useMemo(() => lists.filter((list) => !list.archived), [lists]);
  const resolvedListId = availableLists[0]?.id ?? "";
  const quickTargetListId = quickListId ?? selectedListId ?? resolvedListId;
  const showListNames = selectedListId === null && availableLists.length > 1;
  const listNames = useMemo(() => new Map(lists.map((list) => [list.id, list.name])), [lists]);
  const orderedItems = useMemo(
    () => applyRemindersFilter(reminders.items, null, logicalDate),
    [reminders.items, logicalDate],
  );

  // Par défaut (aucun filtre) on voit tous les rappels : « Ma journée » sert à prioriser.
  const view: "today" | "all" = activeFilter?.dueWithinDays === 0 ? "today" : "all";
  // Dans « Ma journée » un nouveau rappel est daté d'aujourd'hui, sinon il disparaîtrait de la vue.
  const quickDueDate = quickDate ?? (view === "today" && !selectedListId ? logicalDate : "");

  // Les rappels du jour (et en retard) passent devant, puis les datés, puis ceux sans échéance.
  const openItems = useMemo(() => {
    const listFiltered = selectedListId
      ? orderedItems.filter((item) => item.listId === selectedListId)
      : orderedItems;
    return prioritizeReminders(
      listFiltered.filter((item) => item.status === "open"),
      logicalDate,
    );
  }, [orderedItems, selectedListId, logicalDate]);

  const completedItems = useMemo(() => {
    const listFiltered = selectedListId
      ? orderedItems.filter((item) => item.listId === selectedListId)
      : orderedItems;
    return listFiltered.filter(
      (item) =>
        item.status === "done" || item.status === "cancelled" || item.status === "abandoned",
    );
  }, [orderedItems, selectedListId]);

  // À l'ouverture de l'écran : charge tous les rappels si le store est vide ou n'a chargé
  // que « Ma journée » (filtre partiel). Ne recharge pas si le store est déjà prêt avec tous.
  const initialized = useRef(false);
  useEffect(() => {
    if (!vault || initialized.current) return;
    initialized.current = true;
    // On recharge seulement si le store est vide/en attente, ou si le filtre actif est
    // restrictif (Ma journée = dueWithinDays:0) pour avoir la vue complète dès l'ouverture.
    if (reminders.status === "idle" || reminders.status === "loading") {
      void loadReminders({});
    } else if (reminders.status === "ready" && activeFilter?.dueWithinDays === 0) {
      // Filtre partiel en store : recharge silencieusement en arrière-plan sans spinner.
      void loadReminders({});
    }
  }, [vault, reminders.status, activeFilter, loadReminders]);

  const loading = reminders.status === "loading" || reminders.status === "idle";
  const error = reminders.error;
  const conflictLike = error?.code === "E_PRECONDITION_FAILED" || error?.code === "E_CONFLICT";
  const canReload = error?.code === "E_PRECONDITION_FAILED" || error?.retryable === true;

  const changeView = async (next: "today" | "all") => {
    if (next === view) return;
    setNotice(null);
    await loadReminders(next === "today" ? filterForMaJournee() : {});
  };

  const reload = async () => {
    setReloading(true);
    setNotice(null);
    await reloadReminders();
    setReloading(false);
  };

  // Saisie rapide par Entrée (Pattern Apple Rappels)
  const handleQuickCreate = async (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    setNotice(null);
    const cleanTitle = quickTitle.trim();
    if (!cleanTitle) {
      setFormError("Le titre du rappel est obligatoire.");
      return;
    }
    const targetListId = quickTargetListId;
    if (!targetListId) {
      setFormError("Aucune liste de rappels n'est disponible dans ce vault.");
      return;
    }
    if (!vault) {
      setFormError("Aucun vault n'est ouvert.");
      return;
    }
    setFormError(null);
    setCreating(true);
    const instant = now.toISOString();
    const reminder: Reminder = {
      schemaVersion: 1,
      id: "",
      listId: targetListId,
      title: cleanTitle,
      notes: null,
      status: "open",
      dueDate: quickDueDate || null,
      dueTime: null,
      dueTimeZone: null,
      projectId: null,
      completedAt: null,
      priority: null,
      recurrence: null,
      sortKey: null,
      createdAt: instant,
      updatedAt: instant,
      machineId: vault.machineId,
    };
    const saved = await saveReminder({ reminder });
    setCreating(false);
    if (saved) {
      setQuickTitle("");
      setQuickDate(null);
      setNotice("Rappel créé.");
    }
  };

  const handleCreateList = async (event: FormEvent) => {
    event.preventDefault();
    const clean = newListName.trim();
    if (!clean) return;
    if (!vault) return;
    const instant = now.toISOString();
    const newList: ReminderList = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      name: clean,
      color: null,
      order: lists.length,
      archived: false,
      createdAt: instant,
      updatedAt: instant,
      machineId: vault.machineId,
    };
    const saved = await saveReminderList(newList);
    if (saved) {
      selectList(newList.id);
      setNewListName("");
      setIsCreatingList(false);
      setNotice(`Liste « ${clean} » créée.`);
    }
  };

  // Ouvre le <dialog> en modal dès qu'il est monté : Échap, piège de focus et fond inerte sont natifs.
  const openModal = useCallback((dialog: HTMLDialogElement | null) => {
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector<HTMLElement>("#adv-title")?.focus();
  }, []);

  const openAdvanced = (reminder: Reminder) => {
    setNotice(null);
    setConfirmingId(null);
    setInspectingReminder(reminder);
    setEditTitle(reminder.title);
    setEditNotes(reminder.notes ?? "");
    setEditDueDate(reminder.dueDate ?? "");
    setEditDueTime(reminder.dueTime ?? "");
    setEditPriority(reminder.priority ?? null);
    setEditListId(reminder.listId);
  };

  const saveAdvancedEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!inspectingReminder) return;
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) return;
    if (editDueTime && !editDueDate) return;
    setNotice(null);
    setSavingEdit(true);
    const saved = await saveReminder({
      reminder: {
        ...inspectingReminder,
        title: cleanTitle,
        notes: web ? inspectingReminder.notes : editNotes.trim() ? editNotes : null,
        dueDate: editDueDate || null,
        dueTime: editDueDate && editDueTime ? editDueTime : null,
        dueTimeZone: editDueDate && editDueTime ? timeZone : null,
        priority: web ? (inspectingReminder.priority ?? null) : editPriority,
        listId: web ? inspectingReminder.listId : editListId || inspectingReminder.listId,
        updatedAt: now.toISOString(),
      },
    });
    setSavingEdit(false);
    if (saved) {
      setInspectingReminder(null);
      setNotice("Rappel modifié.");
    }
  };

  const toggle = async (reminder: Reminder) => {
    if (reminder.status === "cancelled") return;
    setNotice(null);
    setTogglingId(reminder.id);
    const nextStatus = reminder.status === "done" ? "open" : "done";
    const toggled = toggleReminderStatus(reminder, nextStatus, now.toISOString());
    const saved = await saveReminder({
      reminder: { ...toggled, updatedAt: now.toISOString() },
    });
    setTogglingId(null);
    if (saved) {
      setNotice(nextStatus === "done" ? "Rappel terminé." : "Rappel rouvert.");
    }
  };

  /** Vue « Tous » : ramène un rappel à la journée courante sans ouvrir ses propriétés. */
  const addToToday = async (reminder: Reminder) => {
    setNotice(null);
    setMovingId(reminder.id);
    const saved = await saveReminder({
      reminder: { ...reminder, dueDate: logicalDate, updatedAt: now.toISOString() },
    });
    setMovingId(null);
    if (saved) setNotice("Rappel ajouté à aujourd'hui.");
  };

  /** Renommage direct depuis la liste ; renvoie `false` si l'écriture échoue (le titre revient). */
  const rename = async (reminder: Reminder, title: string): Promise<boolean> => {
    setNotice(null);
    const saved = await saveReminder({
      reminder: { ...reminder, title, updatedAt: now.toISOString() },
    });
    if (saved) setNotice("Rappel renommé.");
    return saved;
  };

  const remove = async (id: string) => {
    setNotice(null);
    setDeletingId(id);
    const removed = await deleteReminder(id);
    setDeletingId(null);
    if (removed) {
      setConfirmingId(null);
      setInspectingReminder(null);
      setNotice("Rappel déplacé dans la corbeille.");
    }
  };

  return (
    <section className={styles.screen} aria-labelledby={titleId}>
      <header className={styles.header}>
        <div className={styles.titleBlock}>
          <h1 className={styles.title} id={titleId}>
            Rappels
          </h1>
          <p className={styles.meta}>
            {loading ? null : countLabel(orderedItems.length, "rappel")}
          </p>
        </div>
        <fieldset className={styles.viewSwitch}>
          <legend className={styles.viewSwitchLegend}>Filtre des rappels</legend>
          <Button
            size="sm"
            variant={view === "today" && selectedListId === null ? "primary" : "secondary"}
            aria-pressed={view === "today" && selectedListId === null}
            onClick={() => {
              selectList(null);
              void changeView("today");
            }}
            disabled={loading}
          >
            Ma journée
          </Button>
          <Button
            size="sm"
            variant={view === "all" && selectedListId === null ? "primary" : "secondary"}
            aria-pressed={view === "all" && selectedListId === null}
            onClick={() => {
              selectList(null);
              void changeView("all");
            }}
            disabled={loading}
          >
            Tous
          </Button>
          {availableLists.map((l) => (
            <Button
              key={l.id}
              size="sm"
              variant={selectedListId === l.id ? "primary" : "secondary"}
              aria-pressed={selectedListId === l.id}
              onClick={() => {
                selectList(l.id);
                if (view !== "all") void changeView("all");
              }}
              disabled={loading}
            >
              {l.name}
            </Button>
          ))}
          {web ? null : isCreatingList ? (
            <form className={styles.createListInline} onSubmit={(e) => void handleCreateList(e)}>
              <input
                type="text"
                className={styles.listInput}
                placeholder="Nom..."
                value={newListName}
                onChange={(e) => setNewListName(e.target.value)}
              />
              <Button size="sm" variant="primary" type="submit">
                OK
              </Button>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                aria-label="Annuler"
                onClick={() => setIsCreatingList(false)}
              >
                <Icon name="x" />
              </Button>
            </form>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setIsCreatingList(true)}
              disabled={loading}
              title="Créer une nouvelle liste"
            >
              + Liste
            </Button>
          )}
        </fieldset>
      </header>

      {resolvedZone.warning ? (
        <p className={styles.info} role="status" aria-live="polite">
          {resolvedZone.warning}
        </p>
      ) : null}

      {error ? (
        <div className={styles.errorBanner} role="alert" aria-live="assertive">
          <div className={styles.errorBody}>
            <p className={styles.errorTitle}>{userMessage(error)}</p>
            <code className={styles.errorCode}>{error.code}</code>
            {conflictLike ? (
              <p className={styles.errorDetail}>
                Une copie de conflit est conservée dans le vault ; rien n'a été écrasé.
                {canReload ? " Rechargez pour repartir de l'état actuel." : ""}
              </p>
            ) : null}
          </div>
          {canReload ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void reload()}
              disabled={reloading}
            >
              {reloading ? "Rechargement…" : "Recharger"}
            </Button>
          ) : null}
        </div>
      ) : null}

      <p className={styles.notice} role="status" aria-live="polite">
        {notice ?? ""}
      </p>

      {/* Saisie rapide Apple Rappels */}
      <div className={styles.quickInputContainer}>
        <input
          type="text"
          className={styles.quickInput}
          placeholder="+ Ajouter un rappel (appuyez sur Entrée)…"
          value={quickTitle}
          disabled={creating || availableLists.length === 0}
          onChange={(e) => setQuickTitle(e.target.value)}
          onKeyDown={(e) => void handleQuickCreate(e)}
          aria-label="Titre du nouveau rappel"
        />
        <div className={styles.quickMeta}>
          <div className={styles.quickMetaField}>
            <label className={styles.quickMetaLabel} htmlFor={quickDateId}>
              Pour le
            </label>
            <input
              id={quickDateId}
              type="date"
              className={styles.quickMetaInput}
              value={quickDueDate}
              onChange={(e) => setQuickDate(e.target.value)}
            />
          </div>
          {web ? null : (
            <div className={styles.quickMetaField}>
              <label className={styles.quickMetaLabel} htmlFor={quickListFieldId}>
                Dans la liste
              </label>
              <select
                id={quickListFieldId}
                className={styles.quickMetaInput}
                value={quickTargetListId}
                onChange={(e) => setQuickListId(e.target.value)}
              >
                {availableLists.map((list) => (
                  <option key={list.id} value={list.id}>
                    {list.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        {formError ? (
          <p className={styles.formError} role="alert" aria-live="polite">
            {formError}
          </p>
        ) : null}
      </div>

      <section className={styles.listSection} aria-labelledby="reminders-list-title">
        <h2 className={styles.panelTitle} id="reminders-list-title">
          {selectedListId
            ? (listNames.get(selectedListId) ?? "Liste")
            : view === "today"
              ? "Ma journée"
              : "Tous les rappels"}
        </h2>

        {loading ? (
          <DelayedStatus>
            <p className={styles.empty} role="status" aria-live="polite">
              Chargement des rappels…
            </p>
          </DelayedStatus>
        ) : orderedItems.length === 0 ? (
          <div className={styles.empty} role="status">
            <p>
              {view === "today"
                ? "Aucun rappel ouvert à traiter aujourd'hui."
                : "Aucun rappel dans ce vault pour le moment."}
            </p>
            <p className={styles.emptyHint}>
              {view === "today"
                ? "Les rappels sans échéance ou prévus plus tard apparaissent dans « Tous »."
                : "Tapez un titre ci-dessus et appuyez sur Entrée pour ajouter un rappel."}
            </p>
          </div>
        ) : (
          <div className={styles.listsContainer}>
            {/* Tâches ouvertes / à faire */}
            <ul className={styles.items}>
              {openItems.map((reminder) => (
                <ReminderRow
                  key={reminder.id}
                  reminder={reminder}
                  listName={listNames.get(reminder.listId) ?? reminder.listId}
                  showListName={showListNames}
                  logicalDate={logicalDate}
                  locale={locale}
                  busy={togglingId === reminder.id || movingId === reminder.id}
                  showAddToToday={
                    view === "all" &&
                    selectedListId === null &&
                    reminder.status === "open" &&
                    reminder.dueDate !== logicalDate
                  }
                  onToggle={() => void toggle(reminder)}
                  onRename={(title) => rename(reminder, title)}
                  onOpenInfo={() => openAdvanced(reminder)}
                  onAddToToday={() => void addToToday(reminder)}
                />
              ))}
            </ul>

            {/* Tâches terminées séparées */}
            {completedItems.length > 0 ? (
              <div className={styles.completedSection}>
                <button
                  type="button"
                  className={styles.completedToggle}
                  onClick={() => setShowCompleted(!showCompleted)}
                  aria-expanded={showCompleted}
                >
                  <span>Terminés ({completedItems.length})</span>
                  <span className={styles.completedHint} aria-hidden="true">
                    {showCompleted ? "Masquer" : "Afficher"}
                    <Icon name={showCompleted ? "chevronUp" : "chevronDown"} size={14} />
                  </span>
                </button>
                {showCompleted ? (
                  <ul className={styles.items}>
                    {completedItems.map((reminder) => (
                      <ReminderRow
                        key={reminder.id}
                        reminder={reminder}
                        listName={listNames.get(reminder.listId) ?? reminder.listId}
                        showListName={showListNames}
                        logicalDate={logicalDate}
                        locale={locale}
                        busy={togglingId === reminder.id}
                        showAddToToday={
                          view === "all" &&
                          selectedListId === null &&
                          reminder.status === "open" &&
                          reminder.dueDate !== logicalDate
                        }
                        onToggle={() => void toggle(reminder)}
                        onRename={(title) => rename(reminder, title)}
                        onOpenInfo={() => openAdvanced(reminder)}
                        onAddToToday={() => void addToToday(reminder)}
                      />
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </section>

      {/* Panneau secondaire / popover avancé (i) */}
      {inspectingReminder ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: la fermeture au clavier est native (Échap déclenche `close`) ; le clic sur le fond n'est qu'un raccourci souris.
        <dialog
          ref={openModal}
          // `closedby` : fermeture déclarative (Échap + clic extérieur) là où c'est supporté ; le onClick ci-dessous sert de repli.
          {...{ closedby: "any" }}
          className={styles.advancedDialog}
          aria-labelledby="advanced-title"
          data-testid="reminder-advanced-dialog"
          onClose={() => setInspectingReminder(null)}
          onClick={(event) => {
            // Un clic sur le fond (le <dialog> lui-même, pas son contenu) ferme le panneau.
            if (event.target === event.currentTarget) setInspectingReminder(null);
          }}
        >
          <div className={styles.advancedPanel}>
            <div className={styles.advancedHeader}>
              <h3 id="advanced-title" className={styles.panelTitle}>
                Propriétés avancées du rappel
              </h3>
              <Button size="sm" variant="ghost" onClick={() => setInspectingReminder(null)}>
                Fermer
              </Button>
            </div>
            <form
              className={styles.advancedForm}
              onSubmit={(e) => void saveAdvancedEdit(e)}
              aria-busy={savingEdit}
            >
              <div className={styles.field}>
                <label className={styles.label} htmlFor="adv-title">
                  Titre
                </label>
                <input
                  id="adv-title"
                  className={styles.input}
                  type="text"
                  value={editTitle}
                  required
                  onChange={(e) => setEditTitle(e.target.value)}
                />
              </div>

              {web ? null : (
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="adv-list">
                    Liste
                  </label>
                  <select
                    id="adv-list"
                    className={styles.input}
                    value={editListId}
                    onChange={(e) => setEditListId(e.target.value)}
                  >
                    {availableLists.map((list) => (
                      <option key={list.id} value={list.id}>
                        {list.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className={styles.field}>
                <label className={styles.label} htmlFor="adv-duedate">
                  Date d'échéance
                </label>
                <input
                  id="adv-duedate"
                  className={styles.input}
                  type="date"
                  value={editDueDate}
                  onChange={(e) => {
                    setEditDueDate(e.target.value);
                    if (!e.target.value) setEditDueTime("");
                  }}
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="adv-duetime">
                  Heure d'échéance
                </label>
                <input
                  id="adv-duetime"
                  className={styles.input}
                  type="time"
                  value={editDueTime}
                  disabled={!editDueDate}
                  onChange={(e) => setEditDueTime(e.target.value)}
                />
              </div>

              {web ? (
                <p className={styles.emptyHint}>
                  Notes, priorité et listes : disponibles dans l'application bureau, leur
                  synchronisation arrive dans une prochaine tranche.
                </p>
              ) : (
                <>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="adv-priority">
                      Priorité
                    </label>
                    <select
                      id="adv-priority"
                      className={styles.input}
                      value={editPriority ?? ""}
                      onChange={(e) =>
                        setEditPriority(
                          e.target.value ? (e.target.value as "low" | "medium" | "high") : null,
                        )
                      }
                    >
                      <option value="">Aucune</option>
                      <option value="low">Basse</option>
                      <option value="medium">Moyenne</option>
                      <option value="high">Haute</option>
                    </select>
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="adv-notes">
                      Notes (markdown)
                    </label>
                    <textarea
                      id="adv-notes"
                      className={styles.textarea}
                      value={editNotes}
                      rows={4}
                      onChange={(e) => setEditNotes(e.target.value)}
                    />
                  </div>
                </>
              )}

              <div className={styles.formActions}>
                <Button type="submit" size="sm" variant="primary" disabled={savingEdit}>
                  {savingEdit ? "Enregistrement…" : "Enregistrer"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={savingEdit}
                  onClick={() => setInspectingReminder(null)}
                >
                  Annuler
                </Button>
              </div>
            </form>

            <div className={styles.dangerZone}>
              {confirmingId === inspectingReminder.id ? (
                <div
                  className={styles.confirm}
                  role="alertdialog"
                  aria-labelledby={`confirm-title-${inspectingReminder.id}`}
                  aria-describedby={`confirm-detail-${inspectingReminder.id}`}
                >
                  <p className={styles.confirmTitle} id={`confirm-title-${inspectingReminder.id}`}>
                    Supprimer « {inspectingReminder.title} » ?
                  </p>
                  <p
                    className={styles.confirmDetail}
                    id={`confirm-detail-${inspectingReminder.id}`}
                  >
                    Le rappel sera déplacé dans la corbeille, pas effacé du disque.
                  </p>
                  <div className={styles.formActions}>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={deletingId === inspectingReminder.id}
                      onClick={() => void remove(inspectingReminder.id)}
                    >
                      {deletingId === inspectingReminder.id
                        ? "Suppression…"
                        : "Confirmer la suppression"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={deletingId === inspectingReminder.id}
                      onClick={() => setConfirmingId(null)}
                    >
                      Annuler
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setNotice(null);
                    setConfirmingId(inspectingReminder.id);
                  }}
                >
                  Supprimer le rappel
                </Button>
              )}
            </div>
          </div>
        </dialog>
      ) : null}
    </section>
  );
}
