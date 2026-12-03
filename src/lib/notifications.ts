import type { CalendarItem, Config, LocalDate, Reminder } from "./contracts/types";
import {
  hourInZone,
  localDateInZone,
  localTimeInZone,
  minuteInZone,
  parseZonedDateTime,
} from "./time";

/** Une notification à présenter une seule fois pour sa clé stable. */
export interface NotificationCandidate {
  readonly key: string;
  readonly title: string;
  readonly body: string;
}

/** Réglages effectifs, défauts compris. */
export interface NotificationSettings {
  readonly lateNight: { readonly enabled: boolean; readonly afterHour: number };
  readonly dueReminders: { readonly enabled: boolean };
  readonly dayStart: { readonly enabled: boolean; readonly hour: number };
  readonly events: { readonly enabled: boolean; readonly minutesBefore: number };
  readonly reminders: { readonly enabled: boolean; readonly digestHour: number };
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  lateNight: { enabled: true, afterHour: 23 },
  dueReminders: { enabled: false },
  dayStart: { enabled: false, hour: 8 },
  events: { enabled: false, minutesBefore: 10 },
  reminders: { enabled: false, digestHour: 18 },
};

/** Applique les défauts du contrat aux champs absents d'une config plus ancienne. */
export function resolveNotificationSettings(
  config: Config["notifications"] | undefined,
): NotificationSettings {
  return {
    lateNight: {
      enabled: config?.lateNight?.enabled ?? DEFAULT_NOTIFICATION_SETTINGS.lateNight.enabled,
      afterHour: config?.lateNight?.afterHour ?? DEFAULT_NOTIFICATION_SETTINGS.lateNight.afterHour,
    },
    dueReminders: {
      enabled: config?.dueReminders?.enabled ?? DEFAULT_NOTIFICATION_SETTINGS.dueReminders.enabled,
    },
    dayStart: {
      enabled: config?.dayStart?.enabled ?? DEFAULT_NOTIFICATION_SETTINGS.dayStart.enabled,
      hour: config?.dayStart?.hour ?? DEFAULT_NOTIFICATION_SETTINGS.dayStart.hour,
    },
    events: {
      enabled: config?.events?.enabled ?? DEFAULT_NOTIFICATION_SETTINGS.events.enabled,
      minutesBefore:
        config?.events?.minutesBefore ?? DEFAULT_NOTIFICATION_SETTINGS.events.minutesBefore,
    },
    reminders: {
      enabled: config?.reminders?.enabled ?? DEFAULT_NOTIFICATION_SETTINGS.reminders.enabled,
      digestHour:
        config?.reminders?.digestHour ?? DEFAULT_NOTIFICATION_SETTINGS.reminders.digestHour,
    },
  };
}

export interface NotificationTickInput {
  readonly now: Date;
  readonly timeZone: string;
  /** Journée logique en cours (peut être la veille avant `dayStartHour`). */
  readonly logicalDate: LocalDate;
  readonly dayStarted: boolean;
  readonly lateNightShownFor: LocalDate | null;
  readonly reminders: readonly Reminder[];
  readonly agenda: readonly CalendarItem[];
  readonly settings: NotificationSettings;
}

function eventKey(item: CalendarItem): string {
  if ("id" in item) return item.id;
  const start = item.occurrenceStart;
  const startKey =
    typeof start === "string" ? start : "date" in start ? start.date : start.dateTime;
  return `${item.calendarId}:${item.uid}:${startKey}`;
}

/**
 * Calcule les notifications dues à cet instant. Fonction pure : la déduplication
 * et l'envoi sont la responsabilité de l'appelant, ce qui rend les règles
 * testables sans horloge ni permission système.
 */
export function collectNotifications(input: NotificationTickInput): NotificationCandidate[] {
  const { now, timeZone, logicalDate, settings } = input;
  const nowMinutes = hourInZone(now, timeZone) * 60 + minuteInZone(now, timeZone);
  // Une échéance est une date civile : à 00 h 30, un rappel du nouveau jour
  // doit encore être notifié même si la journée logique est la veille.
  const civilDate = localDateInZone(now, timeZone);
  const candidates: NotificationCandidate[] = [];

  if (settings.dayStart.enabled && !input.dayStarted && nowMinutes >= settings.dayStart.hour * 60) {
    candidates.push({
      key: `day-start:${logicalDate}`,
      title: "Démarrer la journée",
      body: "Votre journée vous attend dans Dayali : ouvrez l'accueil pour la commencer.",
    });
  }

  if (settings.events.enabled) {
    const before = settings.events.minutesBefore;
    for (const item of input.agenda) {
      if ("date" in item.start || item.status === "cancelled") continue;
      const start = new Date(item.start.dateTime);
      if (Number.isNaN(start.getTime())) continue;
      // Comparaison d'instants, pas de minutes locales : un événement dans un
      // autre fuseau doit déclencher au bon moment réel.
      const triggerMs = start.getTime() - before * 60_000;
      if (now.getTime() < triggerMs || now.getTime() >= start.getTime() + 5 * 60_000) continue;
      const remaining = Math.ceil((start.getTime() - now.getTime()) / 60_000);
      const time = localTimeInZone(start, item.start.timeZone, "fr-FR");
      candidates.push({
        key: `event:${eventKey(item)}`,
        title: item.title,
        body: `${remaining > 0 ? `Dans ${remaining} min` : "Maintenant"} · ${time}${item.location ? ` · ${item.location}` : ""}`,
      });
    }
  }

  if (settings.dueReminders.enabled) {
    for (const reminder of input.reminders) {
      if (
        reminder.status !== "open" ||
        reminder.dueDate !== civilDate ||
        !reminder.dueTime ||
        !reminder.dueTimeZone
      ) {
        continue;
      }
      const due = parseZonedDateTime(reminder.dueDate, reminder.dueTime, reminder.dueTimeZone);
      const delta = now.getTime() - due.getTime();
      // Une heure de tolérance : un rappel de 9 h 30 reste utile si Dayali est
      // rouverte à 10 h 10, au lieu d'être silencieusement perdu.
      if (delta < 0 || delta >= 60 * 60_000) continue;
      candidates.push({
        key: `reminder:${reminder.id}:${reminder.dueDate}:${reminder.dueTime}`,
        title: reminder.title,
        body: "Ce rappel arrive à échéance.",
      });
    }
  }

  if (settings.reminders.enabled && nowMinutes >= settings.reminders.digestHour * 60) {
    const remaining = input.reminders.filter(
      (reminder) =>
        reminder.status === "open" && reminder.dueDate !== null && reminder.dueDate <= logicalDate,
    );
    if (remaining.length > 0) {
      candidates.push({
        key: `digest:${logicalDate}`,
        title: "Il reste des tâches aujourd'hui",
        body: `${remaining.length} rappel${remaining.length > 1 ? "s" : ""} encore ouvert${remaining.length > 1 ? "s" : ""}. Ouvrez Dayali pour faire le point.`,
      });
    }
  }

  if (
    settings.lateNight.enabled &&
    input.lateNightShownFor !== logicalDate &&
    nowMinutes >= settings.lateNight.afterHour * 60
  ) {
    candidates.push({
      key: `late-night:${logicalDate}`,
      title: "Il est tard",
      body: "Pensez à terminer votre journée et à aller vous reposer. Dayali peut faire le bilan avec vous.",
    });
  }

  return candidates;
}

/** Date civile utilisée pour les événements (indépendante de la journée logique). */
export function civilDateAt(now: Date, timeZone: string): LocalDate {
  return localDateInZone(now, timeZone);
}
