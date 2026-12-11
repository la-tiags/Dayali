import type { FormEvent } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../components/ui/Button";
import { DelayedStatus } from "../../components/ui/DelayedStatus";
import { Icon } from "../../components/ui/Icon";
import {
  addDays,
  compareAgendaItems,
  eventsOnDate,
  instantToLocalInput,
  isLocalCalendarEvent,
  localInputToInstant,
  weekStartFor,
} from "../../lib/agenda";
import { isWebShell } from "../../lib/capabilities";
import type {
  CalendarItem,
  FeedNote,
  LocalCalendarEvent,
  LocalDate,
} from "../../lib/contracts/types";
import { formatLocalDate, logicalDay } from "../../lib/day";
import { feedNoteKey } from "../../lib/feedNotes";
import { getIpc } from "../../lib/ipc";
import { normalizeIpcError, userMessage } from "../../lib/ipc/errors";
import { countLabel } from "../../lib/plural";
import {
  formatLocalDateLong,
  localTimeInZone,
  resolveTimeZone,
  systemTimeZone,
} from "../../lib/time";
import { useClock } from "../../lib/useClock";
import { keyWarnings } from "../../lib/warnings";
import { useAppStore } from "../../stores/app.store";
import styles from "./CalendarScreen.module.css";

export type CalendarViewMode = "day" | "threeDays" | "week" | "month" | "year" | "list";

export interface CalendarScreenProps {
  /** Instant injecté (tests) ; par défaut l'horloge de l'écran. */
  now?: Date;
  /** Fuseau d'affichage injecté ; par défaut celui de la machine. */
  timeZone?: string;
  locale?: string;
  /** Premier jour de la fenêtre ; sinon calculé depuis la journée logique. */
  logicalDate?: LocalDate;
  /** Nombre de jours affichés après le premier jour (défaut : 30). */
  rangeDays?: number;
}

/** Libellé horaire d'un événement : journée entière ou plage locale. */
function eventTimeLabel(item: CalendarItem, locale: string): string {
  if ("date" in item.start) return "Journée entière";
  const start = localTimeInZone(item.start.dateTime, item.start.timeZone, locale);
  if ("date" in item.end) return start;
  const end = localTimeInZone(item.end.dateTime, item.end.timeZone, locale);
  return `${start} – ${end}`;
}

/** Libellé complet d'un événement pour la fenêtre de détails (jour de fin inclus). */
function eventRangeLabel(item: CalendarItem, locale: string): string {
  if ("date" in item.start) {
    const lastDay = "date" in item.end ? addDays(item.end.date, -1) : item.start.date;
    const range =
      lastDay === item.start.date
        ? formatLocalDateLong(item.start.date, locale)
        : `Du ${formatLocalDateLong(item.start.date, locale)} au ${formatLocalDateLong(lastDay, locale)}`;
    return `${range} · journée entière`;
  }
  const day = instantToLocalInput(item.start.dateTime, item.start.timeZone).slice(0, 10);
  const start = localTimeInZone(item.start.dateTime, item.start.timeZone, locale);
  if ("date" in item.end) return `${formatLocalDateLong(day, locale)} · ${start}`;
  const end = localTimeInZone(item.end.dateTime, item.end.timeZone, locale);
  return `${formatLocalDateLong(day, locale)} · ${start} – ${end}`;
}

function splitLocalInput(value: string): { date: string; time: string } | null {
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/);
  if (!match) return null;
  return { date: match[1] ?? "", time: match[2] ?? "" };
}

/** Journée complète, de 00:00 à 23:00 : la grille couvre 24 heures. */
const HOURS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);

const MINI_WEEKDAYS = [
  { key: "mon", label: "L" },
  { key: "tue", label: "M" },
  { key: "wed", label: "M" },
  { key: "thu", label: "J" },
  { key: "fri", label: "V" },
  { key: "sat", label: "S" },
  { key: "sun", label: "D" },
] as const;

const MONTH_INDEXES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

function getEventStartHour(item: CalendarItem, timeZone: string): number | null {
  if ("date" in item.start) return null;
  const input = instantToLocalInput(item.start.dateTime, item.start.timeZone || timeZone);
  const split = splitLocalInput(input);
  if (!split) return null;
  return Number(split.time.split(":")[0]);
}

/** Première heure et nombre d'heures couvertes par la grille horaire (00:00 → 24:00). */
const GRID_START_HOUR = 0;
const GRID_TOTAL_MINUTES = HOURS.length * 60;
const GRID_START_MINUTES = GRID_START_HOUR * 60;
/** Hauteur minimale d'un bloc, en pourcentage de la grille (≈ 20 px). */
const MIN_BLOCK_PERCENT = 2.6;

/** Minutes depuis minuit d'un instant, dans le fuseau de l'événement. */
function minutesOf(point: CalendarItem["start"], fallbackTimeZone: string): number | null {
  if ("date" in point) return null;
  const input = instantToLocalInput(point.dateTime, point.timeZone || fallbackTimeZone);
  const split = splitLocalInput(input);
  if (!split) return null;
  const [hour, minute] = split.time.split(":").map(Number) as [number, number];
  return hour * 60 + minute;
}

interface PlacedEvent {
  readonly item: CalendarItem;
  /** Position et taille en pourcentage de la grille horaire. */
  readonly top: number;
  readonly height: number;
  readonly left: number;
  readonly width: number;
}

interface TimedEntry {
  readonly item: CalendarItem;
  readonly startMinute: number;
  readonly endMinute: number;
}

/** Fiche ancrée à côté de l'événement cliqué (coordonnées viewport, en pixels). */
interface EventDetail {
  readonly item: CalendarItem;
  readonly left: number;
  readonly top: number;
  /** Élément qui avait le focus à l'ouverture, pour le lui rendre à la fermeture. */
  readonly restoreFocus: HTMLElement | null;
}

/** Largeur maximale de la fiche, et écart avec le bloc de l'événement. */
const DETAIL_POPOVER_WIDTH = 352;
const DETAIL_POPOVER_GAP = 8;

/**
 * Place les événements horaires d'une journée **sur** la grille au lieu de les empiler dans
 * la ligne de leur heure de début : `top` suit l'heure, `height` la durée, et deux événements
 * qui se chevauchent se partagent la largeur en colonnes (comme Apple Calendrier).
 */
function placeTimedEvents(items: readonly CalendarItem[], timeZone: string): PlacedEvent[] {
  const entries: TimedEntry[] = [];
  for (const item of items) {
    const start = minutesOf(item.start, timeZone);
    if (start === null) continue;
    if (start < GRID_START_MINUTES || start >= GRID_START_MINUTES + GRID_TOTAL_MINUTES) continue;
    const end = minutesOf(item.end, timeZone);
    const boundedEnd = Math.min(
      end !== null && end > start ? end : start + 30,
      GRID_START_MINUTES + GRID_TOTAL_MINUTES,
    );
    entries.push({ item, startMinute: start, endMinute: Math.max(boundedEnd, start + 15) });
  }
  entries.sort(
    (left, right) => left.startMinute - right.startMinute || left.endMinute - right.endMinute,
  );

  const placed: PlacedEvent[] = [];
  let group: TimedEntry[] = [];
  let groupEnd = -1;

  const flush = () => {
    if (group.length === 0) return;
    const laneEnds: number[] = [];
    const laneOf = new Map<TimedEntry, number>();
    for (const entry of group) {
      let lane = laneEnds.findIndex((laneEnd) => laneEnd <= entry.startMinute);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(entry.endMinute);
      } else {
        laneEnds[lane] = entry.endMinute;
      }
      laneOf.set(entry, lane);
    }
    const laneCount = Math.max(laneEnds.length, 1);
    for (const entry of group) {
      placed.push({
        item: entry.item,
        top: ((entry.startMinute - GRID_START_MINUTES) / GRID_TOTAL_MINUTES) * 100,
        height: Math.max(
          ((entry.endMinute - entry.startMinute) / GRID_TOTAL_MINUTES) * 100,
          MIN_BLOCK_PERCENT,
        ),
        left: ((laneOf.get(entry) ?? 0) / laneCount) * 100,
        width: 100 / laneCount,
      });
    }
    group = [];
    groupEnd = -1;
  };

  for (const entry of entries) {
    if (group.length > 0 && entry.startMinute >= groupEnd) flush();
    group.push(entry);
    groupEnd = Math.max(groupEnd, entry.endMinute);
  }
  flush();
  return placed;
}

function getDayNumber(date: LocalDate): number {
  return Number(date.split("-")[2]);
}

function getWeekdayShort(date: LocalDate, locale: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const obj = new Date(Date.UTC(y, m - 1, d));
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(obj);
}

/**
 * Module Agenda (temps 2a / Vague D) : calendrier local avec vues multiples
 * (Jour, Semaine, Mois, Liste), création/édition/suppression avec préconditions de hash.
 *
 * Aucune donnée métier n'est écrite ici : toutes les mutations passent par les
 * actions du store (`loadAgenda`, `saveEvent`, `deleteEvent`), qui n'appellent
 * que l'IPC du vault.
 */
export function CalendarScreen({
  now: injectedNow,
  timeZone: injectedTimeZone,
  locale: injectedLocale,
  logicalDate: injectedLogicalDate,
  rangeDays = 30,
}: CalendarScreenProps) {
  const vault = useAppStore((state) => state.vault);
  const config = useAppStore((state) => state.config);
  const dayState = useAppStore((state) => state.dayState);
  const agenda = useAppStore((state) => state.agenda);
  const agendaRange = useAppStore((state) => state.agendaRange);
  const loadAgenda = useAppStore((state) => state.loadAgenda);
  const reloadAgenda = useAppStore((state) => state.reloadAgenda);
  const saveEvent = useAppStore((state) => state.saveEvent);
  const deleteEvent = useAppStore((state) => state.deleteEvent);

  const clock = useClock(30_000);
  const now = injectedNow ?? clock;
  const resolvedZone = resolveTimeZone(injectedTimeZone ?? systemTimeZone());
  const timeZone = resolvedZone.timeZone;
  const locale = injectedLocale ?? config?.locale ?? "fr-FR";
  const startDate =
    injectedLogicalDate ??
    (config && dayState
      ? logicalDay(now, config.dayStartHour, timeZone)
      : formatLocalDate(now, timeZone));

  const [viewMode, setViewMode] = useState<CalendarViewMode>("list");
  const [anchorDate, setAnchorDate] = useState<LocalDate>(startDate);

  const todayDate =
    injectedLogicalDate ??
    (config && dayState
      ? logicalDay(now, config.dayStartHour, timeZone)
      : formatLocalDate(now, timeZone));

  const range = useMemo(() => {
    if (viewMode === "day") {
      return { from: anchorDate, to: anchorDate };
    }
    if (viewMode === "threeDays") {
      return { from: anchorDate, to: addDays(anchorDate, 2) };
    }
    if (viewMode === "week") {
      const start = weekStartFor(anchorDate, 1);
      return { from: start, to: addDays(start, 6) };
    }
    if (viewMode === "month") {
      const [year, month] = anchorDate.split("-").map(Number) as [number, number];
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
      const monthEnd = `${year}-${String(month).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
      const gridStart = weekStartFor(monthStart, 1);
      const gridEnd = addDays(weekStartFor(monthEnd, 1), 6);
      return { from: gridStart, to: gridEnd };
    }
    if (viewMode === "year") {
      const year = anchorDate.slice(0, 4);
      return { from: `${year}-01-01`, to: `${year}-12-31` };
    }
    return { from: anchorDate, to: addDays(anchorDate, rangeDays) };
  }, [viewMode, anchorDate, rangeDays]);

  const handlePrev = () => {
    if (viewMode === "day") {
      setAnchorDate(addDays(anchorDate, -1));
    } else if (viewMode === "threeDays") {
      setAnchorDate(addDays(anchorDate, -3));
    } else if (viewMode === "week") {
      setAnchorDate(addDays(anchorDate, -7));
    } else if (viewMode === "month") {
      const [year, month] = anchorDate.split("-").map(Number) as [number, number];
      const shifted = new Date(Date.UTC(year, month - 2, 1));
      const y = shifted.getUTCFullYear();
      const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
      setAnchorDate(`${y}-${m}-01`);
    } else if (viewMode === "year") {
      const [year, month, day] = anchorDate.split("-").map(Number) as [number, number, number];
      setAnchorDate(
        `${year - 1}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      );
    } else {
      setAnchorDate(addDays(anchorDate, -30));
    }
  };

  const handleNext = () => {
    if (viewMode === "day") {
      setAnchorDate(addDays(anchorDate, 1));
    } else if (viewMode === "threeDays") {
      setAnchorDate(addDays(anchorDate, 3));
    } else if (viewMode === "week") {
      setAnchorDate(addDays(anchorDate, 7));
    } else if (viewMode === "month") {
      const [year, month] = anchorDate.split("-").map(Number) as [number, number];
      const shifted = new Date(Date.UTC(year, month, 1));
      const y = shifted.getUTCFullYear();
      const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
      setAnchorDate(`${y}-${m}-01`);
    } else if (viewMode === "year") {
      const [year, month, day] = anchorDate.split("-").map(Number) as [number, number, number];
      setAnchorDate(
        `${year + 1}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      );
    } else {
      setAnchorDate(addDays(anchorDate, 30));
    }
  };

  const handleToday = () => {
    setAnchorDate(todayDate);
  };

  const titleId = useId();
  const titleInputId = useId();
  const allDayId = useId();
  const startId = useId();
  const endId = useId();
  const locationId = useId();
  const descriptionId = useId();
  const deleteConfirmId = useId();

  const [title, setTitle] = useState("");
  const [allDay, setAllDay] = useState(false);
  const [startDateValue, setStartDateValue] = useState(startDate);
  const [endDateValue, setEndDateValue] = useState(startDate);
  const [startTimeValue, setStartTimeValue] = useState("09:00");
  const [endTimeValue, setEndTimeValue] = useState("10:00");
  const [location, setLocation] = useState("");
  const [description, setDescription] = useState("");
  /** Fuseau d'origine d'un événement horaire en cours d'édition (sinon celui de l'écran). */
  const [formTimeZone, setFormTimeZone] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  /** Confirmation de suppression affichée dans la boîte de dialogue (grilles sans carte). */
  const [confirmDeleteInDialog, setConfirmDeleteInDialog] = useState(false);
  /** Événement affiché en lecture seule (local ou flux externe). */
  const [detail, setDetail] = useState<EventDetail | null>(null);
  /** Notes personnelles des occurrences de flux, stockées dans le vault. */
  const [feedNotes, setFeedNotes] = useState<ReadonlyMap<string, FeedNote>>(new Map());
  const [noteWarnings, setNoteWarnings] = useState<readonly string[]>([]);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const detailPanelRef = useRef<HTMLDivElement | null>(null);
  const multiDayContainerRef = useRef<HTMLDivElement | null>(null);
  const closeDetails = useCallback(() => setDetail(null), []);

  // La grille couvre désormais 00:00 → 24:00 : à l'ouverture d'une vue horaire,
  // on se place autour de 8 h plutôt que tout en haut de la nuit.
  useEffect(() => {
    // `anchorDate` est une dépendance volontaire : changer de jour repositionne la grille.
    if (!anchorDate) return;
    if (viewMode === "threeDays" || viewMode === "week") {
      if (multiDayContainerRef.current) multiDayContainerRef.current.scrollTop = 8 * 48;
      return;
    }
    if (viewMode !== "day") return;
    const row = document.querySelector<HTMLElement>('[data-calendar-hour="08:00"]');
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "center" });
    }
  }, [viewMode, anchorDate]);

  // Chargement initial (ou rechargement si une autre fenêtre était chargée).
  useEffect(() => {
    if (!vault) return;
    if (agendaRange?.from === range.from && agendaRange.to === range.to) return;
    void loadAgenda(range);
  }, [agendaRange, loadAgenda, range, vault]);

  // Les notes de flux vivent dans le vault : on les charge une fois par vault,
  // indépendamment de la fenêtre d'agenda affichée.
  useEffect(() => {
    if (!vault) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = await getIpc().calendarFeedNoteList();
        if (cancelled) return;
        setFeedNotes(new Map(result.items.map((note) => [note.key, note])));
        setNoteWarnings(result.warnings);
      } catch {
        // Une note illisible ne doit pas empêcher l'agenda de s'afficher ; la
        // prochaine ouverture de la fiche signalera l'erreur d'écriture.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [vault]);

  const groups = useMemo(() => {
    // Les vues grille n'utilisent pas cette liste jour par jour ; la calculer pour
    // 365 jours à chaque rendu rendait la vue Année inutilisable.
    if (viewMode !== "list") return [];
    const result: { date: LocalDate; items: CalendarItem[] }[] = [];
    for (let cursor = range.from; cursor <= range.to; cursor = addDays(cursor, 1)) {
      const items = eventsOnDate(agenda.items, cursor).slice().sort(compareAgendaItems);
      if (viewMode === "list") {
        if (items.length > 0) result.push({ date: cursor, items });
      } else {
        result.push({ date: cursor, items });
      }
    }
    return result;
  }, [agenda.items, range, viewMode]);

  const listTitle = useMemo(() => {
    if (viewMode === "day") {
      return formatLocalDateLong(anchorDate, locale);
    }
    if (viewMode === "threeDays") {
      const end = addDays(anchorDate, 2);
      return `${formatLocalDateLong(anchorDate, locale)} au ${formatLocalDateLong(end, locale)}`;
    }
    if (viewMode === "week") {
      return `Semaine du ${formatLocalDateLong(range.from, locale)} au ${formatLocalDateLong(range.to, locale)}`;
    }
    if (viewMode === "month") {
      const [year, month] = anchorDate.split("-").map(Number) as [number, number];
      const dateObj = new Date(Date.UTC(year, month - 1, 1));
      return new Intl.DateTimeFormat(locale, {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }).format(dateObj);
    }
    if (viewMode === "year") {
      return anchorDate.slice(0, 4);
    }
    return "Jour et 30 jours suivants";
  }, [viewMode, anchorDate, range, locale]);

  const currentHourMinute = useMemo(() => {
    const input = instantToLocalInput(now, timeZone);
    const split = splitLocalInput(input);
    if (!split) return null;
    const [h, m] = split.time.split(":").map(Number) as [number, number];
    return { hour: h, minute: m, date: split.date };
  }, [now, timeZone]);

  const nowPercent = useMemo(() => {
    if (!currentHourMinute) return null;
    const { hour, minute } = currentHourMinute;
    if (hour < 0 || hour > 23) return null;
    return ((hour * 60 + minute) / (24 * 60)) * 100;
  }, [currentHourMinute]);

  /**
   * Carte des événements par jour pour l'année entière, calculée **une fois** : la vue
   * Année ne refait plus `eventsOnDate` 365 fois à chaque tick d'horloge, ce qui la rendait
   * instable sur un agenda fourni.
   */
  const yearEventCounts = useMemo(() => {
    if (viewMode !== "year") return new Map<LocalDate, number>();
    const counts = new Map<LocalDate, number>();
    for (let cursor = range.from; cursor <= range.to; cursor = addDays(cursor, 1)) {
      const count = eventsOnDate(agenda.items, cursor).length;
      if (count > 0) counts.set(cursor, count);
    }
    return counts;
  }, [viewMode, range.from, range.to, agenda.items]);

  const monthGridDays = useMemo(() => {
    if (viewMode !== "month") return [];
    const [year, month] = anchorDate.split("-").map(Number) as [number, number];
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
    const monthEnd = `${year}-${String(month).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
    const gridStart = weekStartFor(monthStart, 1);
    const gridEnd = addDays(weekStartFor(monthEnd, 1), 6);
    const days: LocalDate[] = [];
    for (let c = gridStart; c <= gridEnd; c = addDays(c, 1)) {
      days.push(c);
    }
    return days;
  }, [viewMode, anchorDate]);

  const multiDays = useMemo(() => {
    if (viewMode === "threeDays") {
      return [anchorDate, addDays(anchorDate, 1), addDays(anchorDate, 2)];
    }
    if (viewMode === "week") {
      const start = weekStartFor(anchorDate, 1);
      return Array.from({ length: 7 }, (_, i) => addDays(start, i));
    }
    return [];
  }, [viewMode, anchorDate]);

  /** Le jour courant est-il dans la vue (la ligne d'avancement n'a de sens que là) ? */
  const todayInView = viewMode === "day" ? anchorDate === todayDate : multiDays.includes(todayDate);

  /** Positions des événements horaires de chaque colonne des vues 3 jours / semaine. */
  const placedByDay = useMemo(() => {
    const map = new Map<LocalDate, PlacedEvent[]>();
    for (const day of multiDays) {
      map.set(
        day,
        placeTimedEvents(
          eventsOnDate(agenda.items, day).filter((item) => !("date" in item.start)),
          timeZone,
        ),
      );
    }
    return map;
  }, [multiDays, agenda.items, timeZone]);

  const loading = agenda.status === "loading" || agenda.status === "idle";

  // Ligne d'avancement de la journée : un calque fixe **hors** de la grille. Tant qu'elle vivait
  // dans la grille défilante, chaque tick d'horloge laissait des copies périmées de la ligne dans
  // WKWebView (couche à tuiles). Ici, seule cette bande de 2 px est repeinte : la grille ne bouge pas.
  const nowLineRef = useRef<HTMLDivElement | null>(null);
  const nowPercentRef = useRef<number | null>(nowPercent);
  nowPercentRef.current = nowPercent;

  const placeNowLine = useCallback(() => {
    const line = nowLineRef.current;
    if (!line) return;
    const percent = nowPercentRef.current;
    if (percent === null) {
      line.style.display = "none";
      return;
    }
    // Vues multi-jours : la ligne traverse toute la largeur des colonnes (elle passe donc devant
    // les blocs des autres jours), pas seulement la colonne du jour. La gouttière des heures est
    // mesurée sur son en-tête, qui existe même sans aucun événement.
    const grid = document.querySelector<HTMLElement>('[data-now-grid="true"]');
    const gutter = document.querySelector<HTMLElement>('[data-now-gutter="true"]');
    if (grid && gutter) {
      const gridRect = grid.getBoundingClientRect();
      const gutterRect = gutter.getBoundingClientRect();
      const left = gutterRect.right;
      const width = Math.max(0, gridRect.right - left);
      const hidden = gridRect.bottom < 0 || gridRect.top > window.innerHeight;
      line.style.display = hidden ? "none" : "block";
      line.style.left = `${Math.round(left)}px`;
      line.style.width = `${Math.round(width)}px`;
      line.style.top = `${Math.round(gridRect.top + (gridRect.height * percent) / 100)}px`;
      return;
    }
    const track = document.querySelector<HTMLElement>('[data-now-track="true"]');
    if (!track) {
      line.style.display = "none";
      return;
    }
    const rect = track.getBoundingClientRect();
    // Grille sortie de l'écran : la ligne n'a rien à faire au-dessus du reste de la page.
    line.style.display = rect.bottom < 0 || rect.top > window.innerHeight ? "none" : "block";
    line.style.left = `${Math.round(rect.left)}px`;
    line.style.width = `${Math.round(rect.width)}px`;
    line.style.top = `${Math.round(rect.top + (rect.height * percent) / 100)}px`;
  }, []);

  // Recalage après chaque rendu (heure, jour, vue) : une mesure de case, puis trois styles.
  useEffect(() => {
    placeNowLine();
  });

  // Le défilement se fait dans la coquille : le captage attrape aussi ces défilements-là.
  useEffect(() => {
    window.addEventListener("scroll", placeNowLine, true);
    window.addEventListener("resize", placeNowLine);
    return () => {
      window.removeEventListener("scroll", placeNowLine, true);
      window.removeEventListener("resize", placeNowLine);
    };
  }, [placeNowLine]);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  // `<dialog>` natif : couche supérieure, arrière-plan inerte, focus piégé et Échap géré
  // par le navigateur. jsdom (tests) n'implémente pas `showModal` : l'attribut `open` suffit.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isFormOpen) {
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      titleInputRef.current?.focus();
      return;
    }
    if (typeof dialog.close === "function") {
      if (dialog.open) dialog.close();
      return;
    }
    dialog.removeAttribute("open");
  }, [isFormOpen]);

  // Fermeture native (Échap, clic extérieur) : on resynchronise l'état React.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onClose = () => {
      setIsFormOpen(false);
      setEditingId(null);
    };
    dialog.addEventListener("close", onClose);
    return () => dialog.removeEventListener("close", onClose);
  }, []);

  // Fiche ancrée : un panneau flottant hors de la grille, pas une modale centrée. Clic
  // extérieur, Échap, défilement ou redimensionnement la referment ; un clic sur un autre
  // événement la déplace simplement sur le nouveau bloc.
  useEffect(() => {
    if (!detail) return;
    const onPointerDown = (event: PointerEvent) => {
      const panel = detailPanelRef.current;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-calendar-event-anchor]")) return;
      closeDetails();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeDetails();
    };
    // Le défilement du panneau lui-même (description longue) ne doit pas le fermer.
    const onScroll = (event: Event) => {
      const panel = detailPanelRef.current;
      if (panel && event.target instanceof Node && panel.contains(event.target)) return;
      closeDetails();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", closeDetails);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", closeDetails);
    };
  }, [closeDetails, detail]);

  // Changer de période ou de vue invalide l'ancrage : la fiche ne doit pas rester
  // flottante à côté d'une grille qui n'affiche plus l'événement.
  const calendarViewKey = `${viewMode}:${anchorDate}`;
  useEffect(() => {
    if (!calendarViewKey) return;
    closeDetails();
  }, [calendarViewKey, closeDetails]);

  // Une fois le panneau mesuré, on borne son haut dans la fenêtre sans le déplacer
  // horizontalement ; puis on lui donne le focus pour qu'Échap fonctionne d'emblée.
  useLayoutEffect(() => {
    const panel = detailPanelRef.current;
    if (!detail || !panel) return;
    const rect = panel.getBoundingClientRect();
    const top = Math.min(
      Math.max(detail.top, 12),
      Math.max(12, window.innerHeight - rect.height - 12),
    );
    panel.style.top = `${top}px`;
    panel.focus({ preventScroll: true });
  }, [detail]);

  // Rend le focus au bloc d'origine quand la fiche se ferme.
  useEffect(() => {
    if (!detail) return;
    return () => detail.restoreFocus?.focus();
  }, [detail]);

  // `closedby` n'est pas encore pris en charge par WebKit : clic extérieur = fermeture.
  // On compare les coordonnées, pas la cible : le `<dialog>` est aussi la cible de son
  // propre remplissage et des espaces entre ses enfants.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
    const outside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = outside(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && outside(event) && typeof dialog.close === "function") {
        dialog.close();
      }
    };
    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  const resetForm = () => {
    setEditingId(null);
    setTitle("");
    setAllDay(false);
    setStartDateValue(startDate);
    setEndDateValue(startDate);
    setStartTimeValue("09:00");
    setEndTimeValue("10:00");
    setLocation("");
    setDescription("");
    setFormTimeZone(null);
    setFormError(null);
    setConfirmDeleteInDialog(false);
  };

  /** Ferme la boîte de dialogue et oublie le brouillon en cours. */
  const closeForm = () => {
    setIsFormOpen(false);
    resetForm();
  };

  /**
   * Ouvre la fiche à côté du bloc cliqué : à droite s'il reste la place, sinon à
   * gauche (bord droit de la fenêtre ou fenêtre étroite). Le haut est aligné sur
   * l'événement, puis borné à la fenêtre après mesure.
   */
  const openDetails = (item: CalendarItem, anchor: HTMLElement) => {
    setNotice(null);
    setConfirmingId(null);
    setNoteError(null);
    setNoteDraft(isLocalCalendarEvent(item) ? "" : (feedNotes.get(feedNoteKey(item))?.text ?? ""));
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(DETAIL_POPOVER_WIDTH, window.innerWidth - 24);
    const roomRight = window.innerWidth - rect.right - DETAIL_POPOVER_GAP - 12;
    const left =
      roomRight >= width
        ? rect.right + DETAIL_POPOVER_GAP
        : Math.max(12, rect.left - DETAIL_POPOVER_GAP - width);
    const top = Math.min(Math.max(rect.top, 12), Math.max(12, window.innerHeight - 280));
    setDetail({
      item,
      left,
      top,
      restoreFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    });
  };

  /** Ouvre la création dans une boîte de dialogue vierge. */
  const openCreateForm = () => {
    setNotice(null);
    setConfirmingId(null);
    resetForm();
    setIsFormOpen(true);
  };

  const reload = async () => {
    setReloading(true);
    setNotice(null);
    // Recharger pendant une édition repart de la version du vault : garder un
    // brouillon prérempli avec l'ancienne version écraserait la nouvelle.
    if (editingId) closeForm();
    await reloadAgenda();
    setReloading(false);
  };

  const toggleAllDay = (checked: boolean) => {
    setAllDay(checked);
    // Une journée entière a une fin exclusive : au minimum le lendemain.
    if (checked && endDateValue <= startDateValue) {
      setEndDateValue(addDays(startDateValue, 1));
    }
  };

  /** Enregistre (ou retire, si le texte est vide) la note vault d'une occurrence de flux. */
  const saveFeedNote = async (item: CalendarItem) => {
    if (isLocalCalendarEvent(item) || !vault) return;
    const key = feedNoteKey(item);
    const existing = feedNotes.get(key);
    const text = noteDraft.trim();
    setNoteSaving(true);
    setNoteError(null);
    setNotice(null);
    try {
      if (!text) {
        if (existing?.revision) {
          await getIpc().calendarFeedNoteDelete({ key, expected: existing.revision });
          const next = new Map(feedNotes);
          next.delete(key);
          setFeedNotes(next);
          setNotice("Note supprimée du vault.");
        }
        return;
      }
      const saved = await getIpc().calendarFeedNoteSave({
        note: {
          schemaVersion: 1,
          key,
          text,
          updatedAt: new Date().toISOString(),
          machineId: vault.machineId,
        },
        ...(existing?.revision ? { expected: existing.revision } : {}),
      });
      setFeedNotes(new Map(feedNotes).set(key, saved));
      setNotice("Note enregistrée dans le vault.");
    } catch (cause) {
      setNoteError(userMessage(normalizeIpcError(cause)));
    } finally {
      setNoteSaving(false);
    }
  };

  const beginEdit = (item: LocalCalendarEvent) => {
    setNotice(null);
    setConfirmingId(null);
    setFormError(null);
    setIsFormOpen(true);
    setEditingId(item.id);
    setTitle(item.title);
    setLocation(item.location ?? "");
    setDescription(item.description ?? "");
    const allDayEvent = "date" in item.start;
    setAllDay(allDayEvent);
    setFormTimeZone("date" in item.start ? null : item.start.timeZone);
    if ("date" in item.start) {
      setStartDateValue(item.start.date);
      setStartTimeValue("09:00");
    } else {
      const local = instantToLocalInput(item.start.dateTime, item.start.timeZone);
      const split = splitLocalInput(local);
      setStartDateValue(split?.date ?? startDate);
      setStartTimeValue(split?.time ?? "09:00");
    }
    if ("date" in item.end) {
      setEndDateValue(item.end.date);
      setEndTimeValue("10:00");
    } else {
      const local = instantToLocalInput(item.end.dateTime, item.end.timeZone);
      const split = splitLocalInput(local);
      setEndDateValue(split?.date ?? startDate);
      setEndTimeValue(split?.time ?? "10:00");
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setNotice(null);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setFormError("Le titre de l'événement est obligatoire.");
      return;
    }
    if (!startDateValue || !endDateValue) {
      setFormError("Choisissez une date de début et une date de fin.");
      return;
    }
    // Un événement horaire est édité dans son propre fuseau : le relire dans le
    // fuseau de l'écran puis l'enregistrer ainsi décalerait l'instant.
    const eventTimeZone = allDay ? timeZone : (formTimeZone ?? timeZone);
    if (allDay) {
      if (endDateValue <= startDateValue) {
        setFormError("La fin doit être postérieure au début (fin exclusive).");
        return;
      }
    } else {
      const startInstant = localInputToInstant(
        `${startDateValue}T${startTimeValue}`,
        eventTimeZone,
      );
      const endInstant = localInputToInstant(`${endDateValue}T${endTimeValue}`, eventTimeZone);
      if (!startInstant || !endInstant) {
        setFormError("Dates et heures invalides.");
        return;
      }
      if (Date.parse(endInstant) <= Date.parse(startInstant)) {
        setFormError("La fin doit être postérieure au début.");
        return;
      }
    }
    if (!vault) {
      setFormError("Aucun vault n'est ouvert.");
      return;
    }

    const start = allDay
      ? { date: startDateValue }
      : {
          dateTime: localInputToInstant(`${startDateValue}T${startTimeValue}`, eventTimeZone) ?? "",
          timeZone: eventTimeZone,
        };
    const end = allDay
      ? { date: endDateValue }
      : {
          dateTime: localInputToInstant(`${endDateValue}T${endTimeValue}`, eventTimeZone) ?? "",
          timeZone: eventTimeZone,
        };

    const current = editingId
      ? agenda.items.find(
          (item): item is LocalCalendarEvent => isLocalCalendarEvent(item) && item.id === editingId,
        )
      : undefined;
    if (editingId && !current) {
      setFormError("Cet événement n'est plus présent dans l'agenda. Rechargez la liste.");
      return;
    }

    setFormError(null);
    setSaving(true);
    const editedAt = now.toISOString();
    const draft: LocalCalendarEvent = current
      ? {
          ...current,
          title: cleanTitle,
          description: description.trim() ? description : null,
          location: location.trim() ? location : null,
          allDay,
          start,
          end,
          updatedAt: editedAt,
        }
      : {
          id: "",
          uid: "",
          calendarId: "local",
          title: cleanTitle,
          description: description.trim() ? description : null,
          location: location.trim() ? location : null,
          allDay,
          start,
          end,
          projectId: null,
          machineId: vault.machineId,
          createdAt: editedAt,
          updatedAt: editedAt,
          sequence: 0,
          status: "confirmed",
        };

    const expected = current ? agenda.refs[current.id] : undefined;
    const saved = expected
      ? await saveEvent({ event: draft, expected })
      : await saveEvent({ event: draft });
    setSaving(false);
    if (saved) {
      const wasEditing = Boolean(current);
      closeForm();
      setNotice(wasEditing ? "Événement modifié." : "Événement créé.");
    }
  };

  const remove = async (id: string) => {
    setNotice(null);
    setDeletingId(id);
    const removed = await deleteEvent(id);
    setDeletingId(null);
    if (removed) {
      setConfirmingId(null);
      if (editingId === id) closeForm();
      setNotice("Événement supprimé.");
    }
  };

  /** Clé stable d'un événement dans une vue (un événement de flux peut apparaître par jour). */
  const eventKey = (item: CalendarItem) => (isLocalCalendarEvent(item) ? item.id : item.uid);

  /**
   * Contenu d'une pastille. En compact (mois, journée entière), seul le titre
   * est rendu : l'horaire prenait la moitié de la case et rognait l'intitulé.
   * L'horaire et le lieu restent dans l'infobulle et la fiche de l'événement.
   */
  const renderChipContent = (item: CalendarItem, compact = false) =>
    compact ? (
      <span className={styles.gridEventTitle}>{item.title}</span>
    ) : (
      <>
        <span className={styles.gridEventTitle}>{item.title}</span>
        <span className={styles.gridEventMeta}>{eventTimeLabel(item, locale)}</span>
        {item.location ? <span className={styles.gridEventMeta}>{item.location}</span> : null}
      </>
    );

  const chipLabel = (item: CalendarItem) =>
    `${item.title} — ${eventTimeLabel(item, locale)}${item.location ? ` — ${item.location}` : ""}`;

  /**
   * Pastille compacte : cases du mois et ligne « journée entière » des vues
   * multi-jours. Une seule ligne (heure + titre) pour que l'intitulé reste
   * lisible dans une case étroite ; un clic ouvre la fiche de l'événement.
   */
  const renderGridChip = (item: CalendarItem, date: LocalDate) => (
    <button
      key={`${eventKey(item)}:${date}`}
      type="button"
      className={styles.chipEvent}
      title={chipLabel(item)}
      aria-label={`Voir « ${item.title} »`}
      data-calendar-event-anchor="true"
      onClick={(event) => openDetails(item, event.currentTarget)}
    >
      {renderChipContent(item, true)}
    </button>
  );

  /** Bloc positionné sur la grille horaire (Jour, 3 jours, Semaine). */
  const renderTimedBlock = (item: CalendarItem, date: LocalDate) => {
    const className = `${styles.gridEvent} ${item.status === "cancelled" ? styles.gridEventCancelled : ""}`;
    return (
      <button
        key={`${eventKey(item)}:${date}`}
        type="button"
        className={className}
        title={chipLabel(item)}
        aria-label={`Voir « ${item.title} »`}
        data-calendar-event-anchor="true"
        onClick={(event) => openDetails(item, event.currentTarget)}
      >
        {renderChipContent(item)}
      </button>
    );
  };

  const renderEventCard = (item: CalendarItem, date: LocalDate, compact = false) => {
    const key = isLocalCalendarEvent(item) ? item.id : `${item.uid}:${date}`;
    const localId = isLocalCalendarEvent(item) ? item.id : null;
    const isConfirming = localId !== null && confirmingId === localId;

    return (
      <li className={`${styles.item} ${compact ? styles.itemCompact : ""}`} key={`${date}:${key}`}>
        <div className={styles.itemMain}>
          <div className={styles.itemBody}>
            <div className={styles.itemHeaderLine}>
              <button
                type="button"
                className={styles.itemTitleButton}
                aria-label={`Voir « ${item.title} »`}
                data-calendar-event-anchor="true"
                onClick={(event) => openDetails(item, event.currentTarget)}
              >
                {item.title}
              </button>
              <button
                type="button"
                className={styles.infoButton}
                data-testid="calendar-info-btn"
                aria-label={`Voir les détails de « ${item.title} »`}
                data-calendar-event-anchor="true"
                onClick={(event) => openDetails(item, event.currentTarget)}
              >
                <span aria-hidden="true">ⓘ</span>
              </button>
            </div>
            <p className={styles.itemMeta}>
              <span className={styles.timeBadge}>{eventTimeLabel(item, locale)}</span>
              {item.location ? <span className={styles.location}>{item.location}</span> : null}
              {item.status !== "confirmed" ? (
                <span className={styles.statusBadge}>
                  {item.status === "cancelled" ? "Annulé" : "Tentative"}
                </span>
              ) : null}
            </p>
            {!compact && item.description ? (
              <p className={styles.description}>{item.description}</p>
            ) : null}
          </div>
        </div>

        {isLocalCalendarEvent(item) ? (
          <div className={styles.itemActions}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Modifier « ${item.title} »`}
              onClick={() => beginEdit(item)}
            >
              Modifier
            </Button>
            {isConfirming ? (
              <div
                className={styles.confirm}
                role="alertdialog"
                aria-labelledby={`confirm-title-${item.id}`}
              >
                <p className={styles.confirmTitle} id={`confirm-title-${item.id}`}>
                  Supprimer « {item.title} » ?
                </p>
                <p className={styles.confirmDetail}>
                  L'événement sera déplacé dans la corbeille du vault.
                </p>
                <div className={styles.formActions}>
                  <Button
                    size="sm"
                    variant="secondary"
                    autoFocus
                    disabled={deletingId === item.id}
                    onClick={() => void remove(item.id)}
                  >
                    {deletingId === item.id ? "Suppression…" : "Confirmer la suppression"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={deletingId === item.id}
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
                aria-label={`Supprimer « ${item.title} »`}
                onClick={() => {
                  setNotice(null);
                  setConfirmingId(item.id);
                }}
              >
                Supprimer
              </Button>
            )}
          </div>
        ) : (
          <p className={styles.readOnly}>
            {item.calendarName
              ? `Calendrier « ${item.calendarName} » — lecture seule`
              : "Flux externe — lecture seule"}
          </p>
        )}
      </li>
    );
  };

  return (
    <section className={styles.screen} aria-labelledby={titleId}>
      <header className={styles.header}>
        <div className={styles.titleBlock}>
          <h1 className={styles.title} id={titleId}>
            Agenda
          </h1>
          <p className={styles.meta}>
            {loading ? null : countLabel(agenda.items.length, "événement")}
          </p>
        </div>
        {isWebShell() ? null : (
          <div className={styles.headerActions}>
            <Button variant="primary" onClick={openCreateForm}>
              Nouvel événement
            </Button>
          </div>
        )}
      </header>

      <section className={styles.viewToolbar} aria-label="Commandes du calendrier">
        <div className={styles.navControls}>
          <Button
            size="sm"
            variant="secondary"
            className={styles.arrowButton}
            aria-label="Précédent (période précédente)"
            onClick={handlePrev}
          >
            ‹
          </Button>
          <Button size="sm" variant="secondary" className={styles.todayBtn} onClick={handleToday}>
            Aujourd'hui
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className={styles.arrowButton}
            aria-label="Suivant (période suivante)"
            onClick={handleNext}
          >
            ›
          </Button>
          <h2 className={styles.periodTitle} id="calendar-list-title">
            {listTitle}
          </h2>
        </div>

        <fieldset
          className={styles.viewSwitcher}
          aria-label="Vues du calendrier"
          data-view-mode={viewMode}
        >
          {(
            [
              { mode: "day", label: "Jour" },
              { mode: "threeDays", label: "3 jours" },
              { mode: "week", label: "Semaine" },
              { mode: "month", label: "Mois" },
              { mode: "year", label: "Année" },
              { mode: "list", label: "Liste" },
            ] as const
          ).map(({ mode, label }) => (
            <Button
              key={mode}
              size="sm"
              variant={viewMode === mode ? "primary" : "secondary"}
              aria-pressed={viewMode === mode}
              onClick={() => setViewMode(mode)}
            >
              {label}
            </Button>
          ))}
        </fieldset>
      </section>

      {resolvedZone.warning ? (
        <p className={styles.info} role="status" aria-live="polite">
          {resolvedZone.warning}
        </p>
      ) : null}

      {noteWarnings.length > 0 ? (
        <div className={styles.warningBlock} role="status" data-testid="feed-note-warnings">
          <p className={styles.warningTitle}>Notes de calendrier ignorées à la lecture</p>
          <ul className={styles.warningList}>
            {keyWarnings(noteWarnings).map(({ key, message }) => (
              <li key={key}>{message} — fichier non modifié.</li>
            ))}
          </ul>
        </div>
      ) : null}

      {agenda.warnings.length > 0 ? (
        <div className={styles.warningBlock} role="status" data-testid="agenda-warnings">
          <p className={styles.warningTitle}>Fichiers d'agenda ignorés à la lecture</p>
          <ul className={styles.warningList}>
            {keyWarnings(agenda.warnings).map(({ key, message }) => (
              <li key={key}>{message} — fichier non modifié.</li>
            ))}
          </ul>
          <div className={styles.formActions}>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void reload()}
              disabled={reloading}
            >
              {reloading ? "Rechargement…" : "Recharger"}
            </Button>
          </div>
        </div>
      ) : null}

      {agenda.error ? (
        <div className={styles.errorBanner} role="alert" aria-live="assertive">
          <div className={styles.errorBody}>
            <p className={styles.errorTitle}>{userMessage(agenda.error)}</p>
            <code className={styles.errorCode}>{agenda.error.code}</code>
            {agenda.error.code === "E_PRECONDITION_FAILED" || agenda.error.code === "E_CONFLICT" ? (
              <p className={styles.errorDetail}>
                Aucune version n'a été écrasée. Rechargez pour repartir de l'état actuel.
              </p>
            ) : null}
          </div>
          <Button size="sm" variant="secondary" onClick={() => void reload()} disabled={reloading}>
            {reloading ? "Rechargement…" : "Recharger"}
          </Button>
        </div>
      ) : null}

      <p className={styles.notice} role="status" aria-live="polite">
        {notice ?? ""}
      </p>

      <dialog
        ref={dialogRef}
        className={styles.formDialog}
        data-testid="calendar-event-dialog"
        aria-labelledby="calendar-form-title"
        {...({ closedby: "any" } as Record<string, string>)}
      >
        <div className={styles.formPanel}>
          <div className={styles.formHeader}>
            <h2 className={styles.formTitle} id="calendar-form-title">
              {editingId ? "Modifier l'événement" : "Nouvel événement"}
            </h2>
            <Button size="sm" variant="ghost" aria-label="Fermer" onClick={closeForm}>
              <Icon name="x" />
            </Button>
          </div>
          <form
            className={styles.eventForm}
            onSubmit={(event) => void submit(event)}
            aria-busy={saving}
          >
            <div className={styles.titleField}>
              <label className={styles.titleLabel} htmlFor={titleInputId}>
                Titre de l'événement
              </label>
              <input
                ref={titleInputRef}
                id={titleInputId}
                className={styles.titleInput}
                type="text"
                value={title}
                placeholder="Ajouter un titre"
                autoComplete="off"
                required
                aria-invalid={formError?.includes("titre") ? true : undefined}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>

            <div className={styles.formGrid}>
              <div className={styles.checkboxRow}>
                <input
                  id={allDayId}
                  type="checkbox"
                  checked={allDay}
                  onChange={(event) => toggleAllDay(event.target.checked)}
                />
                <label className={styles.label} htmlFor={allDayId}>
                  Journée entière
                </label>
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor={startId}>
                  Début
                </label>
                <input
                  id={startId}
                  className={styles.input}
                  type={allDay ? "date" : "datetime-local"}
                  value={allDay ? startDateValue : `${startDateValue}T${startTimeValue}`}
                  required
                  onChange={(event) => {
                    const value = event.target.value;
                    if (allDay) {
                      setStartDateValue(value);
                      return;
                    }
                    const split = splitLocalInput(value);
                    if (split) {
                      setStartDateValue(split.date);
                      setStartTimeValue(split.time);
                    }
                  }}
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor={endId}>
                  {allDay ? "Fin (exclue)" : "Fin"}
                </label>
                <input
                  id={endId}
                  className={styles.input}
                  type={allDay ? "date" : "datetime-local"}
                  value={allDay ? endDateValue : `${endDateValue}T${endTimeValue}`}
                  required
                  onChange={(event) => {
                    const value = event.target.value;
                    if (allDay) {
                      setEndDateValue(value);
                      return;
                    }
                    const split = splitLocalInput(value);
                    if (split) {
                      setEndDateValue(split.date);
                      setEndTimeValue(split.time);
                    }
                  }}
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor={locationId}>
                  Lieu (optionnel)
                </label>
                <input
                  id={locationId}
                  className={styles.input}
                  type="text"
                  value={location}
                  autoComplete="off"
                  onChange={(event) => setLocation(event.target.value)}
                />
              </div>

              <div className={styles.fieldWide}>
                <label className={styles.label} htmlFor={descriptionId}>
                  Description (optionnelle, texte simple)
                </label>
                <textarea
                  id={descriptionId}
                  className={styles.textarea}
                  value={description}
                  rows={3}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </div>
            </div>

            {formError ? (
              <p className={styles.formError} role="alert" aria-live="assertive">
                {formError}
              </p>
            ) : null}

            {confirmDeleteInDialog ? (
              <div
                className={styles.formDeleteConfirm}
                role="alertdialog"
                aria-labelledby={deleteConfirmId}
              >
                <p className={styles.confirmTitle} id={deleteConfirmId}>
                  Supprimer « {title} » ?
                </p>
                <p className={styles.confirmDetail}>
                  L'événement sera déplacé dans la corbeille du vault.
                </p>
                <div className={styles.formActions}>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={deletingId !== null}
                    onClick={() => {
                      if (editingId) void remove(editingId);
                    }}
                  >
                    {deletingId !== null ? "Suppression…" : "Confirmer la suppression"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={deletingId !== null}
                    onClick={() => setConfirmDeleteInDialog(false)}
                  >
                    Annuler la suppression
                  </Button>
                </div>
              </div>
            ) : null}

            <div className={styles.formFooter}>
              {editingId && !confirmDeleteInDialog ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={styles.formDeleteBtn}
                  aria-label={`Supprimer « ${title} »`}
                  disabled={saving}
                  onClick={() => setConfirmDeleteInDialog(true)}
                >
                  Supprimer
                </Button>
              ) : null}
              <Button type="button" size="sm" variant="ghost" onClick={closeForm} disabled={saving}>
                Annuler
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={saving}>
                {saving ? "Enregistrement…" : editingId ? "Enregistrer" : "Ajouter l'événement"}
              </Button>
            </div>
          </form>
        </div>
      </dialog>

      {detail
        ? createPortal(
            <div
              ref={detailPanelRef}
              className={styles.detailsPopover}
              style={{ left: `${detail.left}px`, top: `${detail.top}px` }}
              role="dialog"
              aria-labelledby="calendar-details-title"
              data-testid="calendar-event-details"
              tabIndex={-1}
            >
              <div className={styles.detailsPanel}>
                <header className={styles.detailsHeader}>
                  <div className={styles.detailsHeading}>
                    <p className={styles.detailsEyebrow}>
                      {isLocalCalendarEvent(detail.item)
                        ? "Événement local"
                        : detail.item.calendarName
                          ? `Calendrier « ${detail.item.calendarName} »`
                          : "Calendrier externe"}
                    </p>
                    <h2 className={styles.detailsTitle} id="calendar-details-title">
                      {detail.item.title}
                    </h2>
                    <p className={styles.detailsTime}>{eventRangeLabel(detail.item, locale)}</p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="Fermer les détails"
                    onClick={closeDetails}
                  >
                    <Icon name="x" />
                  </Button>
                </header>

                <dl className={styles.detailsGrid}>
                  {detail.item.location ? (
                    <div className={styles.detailsRow}>
                      <dt>Lieu</dt>
                      <dd>{detail.item.location}</dd>
                    </div>
                  ) : null}
                  {detail.item.status !== "confirmed" ? (
                    <div className={styles.detailsRow}>
                      <dt>Statut</dt>
                      <dd>{detail.item.status === "cancelled" ? "Annulé" : "Tentative"}</dd>
                    </div>
                  ) : null}
                  <div className={styles.detailsRow}>
                    <dt>Source</dt>
                    <dd>
                      {isLocalCalendarEvent(detail.item)
                        ? "Calendrier local du vault"
                        : "Flux externe — lecture seule"}
                    </dd>
                  </div>
                </dl>

                {detail.item.description ? (
                  <p className={styles.detailsDescription}>{detail.item.description}</p>
                ) : (
                  <p className={styles.detailsMuted}>Aucune description.</p>
                )}

                {!isLocalCalendarEvent(detail.item) ? (
                  <div className={styles.feedNote}>
                    <label className={styles.feedNoteLabel} htmlFor="calendar-feed-note">
                      Note personnelle (vault)
                    </label>
                    <p className={styles.feedNoteHint}>
                      Conservée dans le vault, même hors connexion. Le flux reste en lecture seule ;
                      laissez vide pour supprimer la note.
                    </p>
                    <textarea
                      id="calendar-feed-note"
                      className={styles.feedNoteInput}
                      rows={3}
                      maxLength={20_000}
                      value={noteDraft}
                      disabled={noteSaving}
                      onChange={(event) => setNoteDraft(event.currentTarget.value)}
                    />
                    {noteError ? (
                      <p className={styles.feedNoteError} role="alert">
                        {noteError}
                      </p>
                    ) : null}
                    <div className={styles.feedNoteActions}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={noteSaving}
                        onClick={() => void saveFeedNote(detail.item)}
                      >
                        {noteSaving ? "Enregistrement…" : "Enregistrer la note"}
                      </Button>
                    </div>
                  </div>
                ) : null}

                <footer className={styles.detailsFooter}>
                  {isLocalCalendarEvent(detail.item) ? (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const item = detail.item;
                          if (!isLocalCalendarEvent(item)) return;
                          closeDetails();
                          beginEdit(item);
                        }}
                      >
                        Modifier
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const item = detail.item;
                          if (!isLocalCalendarEvent(item)) return;
                          closeDetails();
                          beginEdit(item);
                          setConfirmDeleteInDialog(true);
                        }}
                      >
                        Supprimer
                      </Button>
                    </>
                  ) : null}
                  <Button size="sm" variant="secondary" onClick={closeDetails}>
                    Fermer
                  </Button>
                </footer>
              </div>
            </div>,
            document.body,
          )
        : null}

      <section className={styles.listSection} aria-labelledby="calendar-list-title">
        {loading && agenda.items.length === 0 ? (
          <DelayedStatus>
            <p className={styles.empty} role="status" aria-live="polite">
              Chargement des événements…
            </p>
          </DelayedStatus>
        ) : viewMode === "list" &&
          (groups.length === 0 || groups.every((g) => g.items.length === 0)) ? (
          <div className={styles.empty} role="status">
            <p>Aucun événement du jour ni dans les 30 jours suivants.</p>
            <p className={styles.emptyHint}>
              {isWebShell()
                ? "L'agenda n'est pas encore synchronisé : il arrivera dans une prochaine tranche. En attendant, il reste dans l'application bureau."
                : "Cliquez sur « Nouvel événement » pour en créer un ; il sera enregistré dans le calendrier local du vault."}
            </p>
          </div>
        ) : viewMode === "list" ? (
          <div className={styles.days} data-testid="calendar-grid">
            {groups.map((group) => (
              <section
                className={styles.day}
                key={group.date}
                aria-labelledby={`day-${group.date}`}
              >
                <div className={styles.dayHeaderRow}>
                  <span
                    className={group.date === todayDate ? styles.todayBadge : styles.dateCircle}
                  >
                    {getDayNumber(group.date)}
                  </span>
                  <h3 className={styles.dayTitle} id={`day-${group.date}`}>
                    {formatLocalDateLong(group.date, locale)}
                  </h3>
                </div>
                {group.items.length === 0 ? (
                  <p className={styles.emptyHint}>Aucun événement ce jour.</p>
                ) : (
                  <ul className={styles.items}>
                    {group.items.map((item) => renderEventCard(item, group.date))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        ) : viewMode === "day" ? (
          <div className={styles.timelineContainer} data-testid="calendar-grid">
            <div className={styles.dayViewHeader}>
              <span
                className={
                  anchorDate === todayDate ? styles.todayBadgeLarge : styles.dateCircleLarge
                }
              >
                {getDayNumber(anchorDate)}
              </span>
              <div>
                <h3 className={styles.dayViewTitle}>{formatLocalDateLong(anchorDate, locale)}</h3>
                <p className={styles.dayViewSubtitle}>
                  {anchorDate === todayDate ? "Aujourd'hui" : getWeekdayShort(anchorDate, locale)}
                </p>
              </div>
            </div>

            {(() => {
              const dayEvents = eventsOnDate(agenda.items, anchorDate);
              const allDayItems = dayEvents.filter((item) => "date" in item.start);
              const timedItems = dayEvents.filter((item) => !("date" in item.start));
              const outsideHoursItems = timedItems.filter(
                (item) => getEventStartHour(item, timeZone) === null,
              );
              const placedEvents = placeTimedEvents(timedItems, timeZone);

              return (
                <>
                  {allDayItems.length > 0 && (
                    <div className={styles.allDaySection}>
                      <span className={styles.allDayLabel}>Journée entière</span>
                      <ul className={styles.allDayItems}>
                        {allDayItems.map((item) => renderEventCard(item, anchorDate))}
                      </ul>
                    </div>
                  )}

                  <div className={styles.timelineGrid}>
                    {HOURS.map((hourStr) => (
                      <div
                        key={hourStr}
                        className={styles.timelineRow}
                        data-calendar-hour={hourStr}
                      >
                        <div className={styles.timelineGutter}>{hourStr}</div>
                        <div className={styles.timelineSlot} />
                      </div>
                    ))}

                    <div
                      className={styles.gridEventsLayer}
                      data-now-track={
                        anchorDate === todayDate && nowPercent !== null ? "true" : undefined
                      }
                    >
                      {placedEvents.map((entry) => (
                        <div
                          key={`${eventKey(entry.item)}:${anchorDate}`}
                          className={styles.gridEventSlot}
                          style={{
                            top: `${entry.top}%`,
                            height: `${entry.height}%`,
                            left: `${entry.left}%`,
                            width: `${entry.width}%`,
                          }}
                        >
                          {renderTimedBlock(entry.item, anchorDate)}
                        </div>
                      ))}
                    </div>
                  </div>

                  {outsideHoursItems.length > 0 && (
                    <div className={styles.outsideHoursSection}>
                      <span className={styles.outsideHoursLabel}>Autres horaires</span>
                      <ul className={styles.items}>
                        {outsideHoursItems.map((item) => renderEventCard(item, anchorDate))}
                      </ul>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        ) : viewMode === "threeDays" || viewMode === "week" ? (
          <div
            ref={multiDayContainerRef}
            className={styles.multiDayContainer}
            data-testid="calendar-grid"
          >
            <div
              className={styles.multiDayHeaderRow}
              style={{
                gridTemplateColumns: `56px repeat(${multiDays.length}, minmax(0, 1fr))`,
              }}
            >
              <div className={styles.timelineGutterHeader} data-now-gutter="true" />
              {multiDays.map((d) => (
                <div key={d} className={styles.multiDayHeaderCell}>
                  <span className={styles.multiDayWeekday}>{getWeekdayShort(d, locale)}</span>
                  <button
                    type="button"
                    className={d === todayDate ? styles.todayBadge : styles.dateCircleBtn}
                    onClick={() => {
                      setAnchorDate(d);
                      setViewMode("day");
                    }}
                    title={`Voir ${formatLocalDateLong(d, locale)}`}
                  >
                    {getDayNumber(d)}
                  </button>
                </div>
              ))}
            </div>

            {multiDays.some((d) =>
              eventsOnDate(agenda.items, d).some((it) => "date" in it.start),
            ) && (
              <div
                className={styles.multiDayAllDayRow}
                style={{
                  gridTemplateColumns: `56px repeat(${multiDays.length}, minmax(0, 1fr))`,
                }}
              >
                <div className={styles.allDayLabel}>Journée</div>
                {multiDays.map((d) => {
                  const dayAllDay = eventsOnDate(agenda.items, d).filter(
                    (it) => "date" in it.start,
                  );
                  return (
                    <div key={d} className={styles.multiDayAllDayCell}>
                      {dayAllDay.map((item) => renderGridChip(item, d))}
                    </div>
                  );
                })}
              </div>
            )}

            <div className={styles.multiDayTimelineGrid} data-now-grid="true">
              {HOURS.map((hourStr) => {
                return (
                  <div
                    key={hourStr}
                    className={styles.multiDayTimelineRow}
                    style={{
                      gridTemplateColumns: `56px repeat(${multiDays.length}, minmax(0, 1fr))`,
                    }}
                  >
                    <div className={styles.timelineGutter}>{hourStr}</div>
                    {multiDays.map((d) => (
                      <div key={d} className={styles.multiDaySlotCell} />
                    ))}
                  </div>
                );
              })}

              <div
                className={styles.multiDayEventsLayer}
                style={{
                  gridTemplateColumns: `56px repeat(${multiDays.length}, minmax(0, 1fr))`,
                }}
              >
                <span />
                {multiDays.map((d) => (
                  <div key={d} className={styles.multiDayEventsCell}>
                    {(placedByDay.get(d) ?? []).map((entry) => (
                      <div
                        key={`${eventKey(entry.item)}:${d}`}
                        className={styles.gridEventSlot}
                        style={{
                          top: `${entry.top}%`,
                          height: `${entry.height}%`,
                          left: `${entry.left}%`,
                          width: `${entry.width}%`,
                        }}
                      >
                        {renderTimedBlock(entry.item, d)}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : viewMode === "month" ? (
          <div className={styles.monthViewContainer} data-testid="calendar-grid">
            <div className={styles.monthWeekdayHeader}>
              {["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"].map((w) => (
                <div key={w} className={styles.monthWeekdayCell}>
                  {w}
                </div>
              ))}
            </div>

            <div className={styles.monthGrid}>
              {monthGridDays.map((d) => {
                const isCurrentMonth = d.slice(0, 7) === anchorDate.slice(0, 7);
                const isTodayCell = d === todayDate;
                const dayEvents = eventsOnDate(agenda.items, d);

                return (
                  <div
                    key={d}
                    className={`${styles.monthDayCell} ${!isCurrentMonth ? styles.otherMonthDay : ""}`}
                  >
                    <div className={styles.monthDayCellHeader}>
                      <button
                        type="button"
                        className={isTodayCell ? styles.todayBadge : styles.monthDayNumberBtn}
                        onClick={() => {
                          setAnchorDate(d);
                          setViewMode("day");
                        }}
                        title={`Voir ${formatLocalDateLong(d, locale)}`}
                      >
                        {getDayNumber(d)}
                      </button>
                    </div>
                    <div className={styles.monthDayEventsList}>
                      {dayEvents.map((item) => renderGridChip(item, d))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : viewMode === "year" ? (
          <div className={styles.yearViewContainer} data-testid="calendar-grid">
            <div className={styles.yearGrid}>
              {MONTH_INDEXES.map((monthIdx) => {
                const yearNum = Number(anchorDate.slice(0, 4));
                const monthObj = new Date(Date.UTC(yearNum, monthIdx, 1));
                const monthName = new Intl.DateTimeFormat(locale, {
                  month: "long",
                  timeZone: "UTC",
                }).format(monthObj);
                const firstDayWeekday = (monthObj.getUTCDay() + 6) % 7;
                const daysInMonth = new Date(Date.UTC(yearNum, monthIdx + 1, 0)).getUTCDate();

                return (
                  <div key={monthName} className={styles.yearMonthCard}>
                    <button
                      type="button"
                      className={styles.yearMonthTitleBtn}
                      onClick={() => {
                        const mStr = String(monthIdx + 1).padStart(2, "0");
                        setAnchorDate(`${yearNum}-${mStr}-01`);
                        setViewMode("month");
                      }}
                    >
                      {monthName}
                    </button>
                    <div className={styles.yearMiniWeekdayHeader}>
                      {MINI_WEEKDAYS.map((mw) => (
                        <span key={mw.key} className={styles.yearMiniWeekday}>
                          {mw.label}
                        </span>
                      ))}
                    </div>
                    <div className={styles.yearMiniDaysGrid}>
                      {Array.from({ length: firstDayWeekday }, (_, emptyIdx) => {
                        const emptyKey = `empty-${monthName}-${emptyIdx + 1}`;
                        return <span key={emptyKey} className={styles.yearMiniEmptyDay} />;
                      })}
                      {Array.from({ length: daysInMonth }, (_, dayOffset) => {
                        const dayNum = dayOffset + 1;
                        const dayStr = `${yearNum}-${String(monthIdx + 1).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
                        const isTodayYearDay = dayStr === todayDate;
                        const eventCount = yearEventCounts.get(dayStr) ?? 0;
                        const hasEvts = eventCount > 0;

                        return (
                          <button
                            key={dayNum}
                            type="button"
                            className={`${styles.yearMiniDayBtn} ${isTodayYearDay ? styles.todayBadgeMini : ""}`}
                            onClick={() => {
                              setAnchorDate(dayStr);
                              setViewMode("day");
                            }}
                            title={`${dayNum} ${monthName}${hasEvts ? ` (${eventCount} ${eventCount > 1 ? "événements" : "événement"})` : ""}`}
                          >
                            <span className={styles.yearMiniDayNum}>{dayNum}</span>
                            {hasEvts && <span className={styles.yearEventDot} />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className={styles.yearSummarySection}>
              <h3 className={styles.yearSummaryTitle}>
                Événements de l'année {anchorDate.slice(0, 4)}
              </h3>
              {yearEventCounts.size === 0 ? (
                <p className={styles.emptyHint}>Aucun événement cette année.</p>
              ) : (
                <div className={styles.yearMonthsSummary}>
                  {MONTH_INDEXES.map((monthIdx) => {
                    const yearNum = Number(anchorDate.slice(0, 4));
                    const monthObj = new Date(Date.UTC(yearNum, monthIdx, 1));
                    const monthName = new Intl.DateTimeFormat(locale, {
                      month: "long",
                      timeZone: "UTC",
                    }).format(monthObj);
                    const prefix = `${yearNum}-${String(monthIdx + 1).padStart(2, "0")}`;
                    let count = 0;
                    for (const [date, events] of yearEventCounts) {
                      if (date.startsWith(prefix)) count += events;
                    }
                    return (
                      <button
                        key={prefix}
                        type="button"
                        className={styles.yearMonthSummaryBtn}
                        onClick={() => {
                          setAnchorDate(`${prefix}-01`);
                          setViewMode("month");
                        }}
                      >
                        <span className={styles.yearMonthSummaryName}>{monthName}</span>
                        <span className={styles.yearMonthSummaryCount}>
                          {count} événement{count > 1 ? "s" : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </section>
      {nowPercent !== null && todayInView
        ? createPortal(
            <div
              ref={nowLineRef}
              className={styles.nowLine}
              data-testid="calendar-now-line"
              aria-hidden="true"
            >
              {viewMode === "day" ? <span className={styles.currentTimeDot} /> : null}
            </div>,
            document.body,
          )
        : null}
    </section>
  );
}
