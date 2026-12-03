import { describe, expect, it } from "vitest";
import type { LocalCalendarEvent, Reminder } from "./contracts/types";
import {
  collectNotifications,
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationSettings,
  resolveNotificationSettings,
} from "./notifications";

const TZ = "UTC";
const DAY = "2026-11-12";

function at(hour: number, minute = 0): Date {
  return new Date(Date.UTC(2026, 10, 12, hour, minute, 0, 0));
}

function settings(overrides: Partial<NotificationSettings> = {}): NotificationSettings {
  return { ...DEFAULT_NOTIFICATION_SETTINGS, ...overrides };
}

function reminder(overrides: Partial<Reminder> = {}): Reminder {
  return {
    schemaVersion: 1,
    id: "0199a1b2-0000-7000-8000-000000000001",
    listId: "0199a1b2-0000-7000-8000-000000000002",
    title: "Ranger le bureau",
    notes: null,
    status: "open",
    dueDate: DAY,
    dueTime: null,
    dueTimeZone: null,
    projectId: null,
    completedAt: null,
    priority: null,
    recurrence: null,
    sortKey: null,
    createdAt: "2026-11-01T08:00:00.000Z",
    updatedAt: "2026-11-01T08:00:00.000Z",
    machineId: "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
    ...overrides,
  };
}

function event(overrides: Partial<LocalCalendarEvent> = {}): LocalCalendarEvent {
  return {
    id: "event-1",
    uid: "event-1@dayali.local",
    calendarId: "local",
    title: "Réunion",
    description: null,
    location: "Bureau",
    allDay: false,
    start: { dateTime: "2026-11-12T10:00:00.000Z", timeZone: TZ },
    end: { dateTime: "2026-11-12T11:00:00.000Z", timeZone: TZ },
    projectId: null,
    machineId: null,
    createdAt: "2026-11-01T08:00:00.000Z",
    updatedAt: "2026-11-01T08:00:00.000Z",
    sequence: 0,
    status: "confirmed",
    ...overrides,
  };
}

function base(overrides: Partial<Parameters<typeof collectNotifications>[0]> = {}) {
  return {
    now: at(8, 0),
    timeZone: TZ,
    logicalDate: DAY,
    dayStarted: false,
    lateNightShownFor: null,
    reminders: [],
    agenda: [],
    settings: settings(),
    ...overrides,
  };
}

describe("resolveNotificationSettings", () => {
  it("applique les défauts aux configs antérieures", () => {
    expect(resolveNotificationSettings(undefined)).toEqual({
      lateNight: { enabled: true, afterHour: 23 },
      dueReminders: { enabled: false },
      dayStart: { enabled: false, hour: 8 },
      events: { enabled: false, minutesBefore: 10 },
      reminders: { enabled: false, digestHour: 18 },
    });
  });

  it("garde les valeurs présentes et complète les champs manquants", () => {
    const resolved = resolveNotificationSettings({
      lateNight: { enabled: false, afterHour: 22 },
      events: { enabled: true },
    });
    expect(resolved.lateNight).toEqual({ enabled: false, afterHour: 22 });
    expect(resolved.events).toEqual({ enabled: true, minutesBefore: 10 });
    expect(resolved.dayStart).toEqual({ enabled: false, hour: 8 });
  });
});

describe("collectNotifications", () => {
  it("rappelle de démarrer la journée une fois l'heure passée, seulement si elle n'est pas démarrée", () => {
    const enabled = settings({ dayStart: { enabled: true, hour: 8 } });
    expect(collectNotifications(base({ settings: enabled }))).toMatchObject([
      { key: `day-start:${DAY}`, title: "Démarrer la journée" },
    ]);
    expect(collectNotifications(base({ settings: enabled, dayStarted: true }))).toEqual([]);
    expect(collectNotifications(base({ settings: enabled, now: at(7, 59) }))).toEqual([]);
  });

  it("prévient avant un événement horaire, avec son heure et son lieu", () => {
    const enabled = settings({ events: { enabled: true, minutesBefore: 10 } });
    const candidates = collectNotifications(
      base({ settings: enabled, now: at(9, 50), agenda: [event()] }),
    );
    expect(candidates).toEqual([
      expect.objectContaining({
        key: "event:event-1",
        title: "Réunion",
        body: "Dans 10 min · 10:00 · Bureau",
      }),
    ]);
    // Réveil deux minutes avant : le texte reflète le temps restant réel.
    expect(
      collectNotifications(base({ settings: enabled, now: at(9, 58), agenda: [event()] })),
    ).toEqual([expect.objectContaining({ body: "Dans 2 min · 10:00 · Bureau" })]);
    // Réveil après le début : la notification reste utile quelques minutes.
    expect(
      collectNotifications(base({ settings: enabled, now: at(10, 2), agenda: [event()] })),
    ).toEqual([expect.objectContaining({ body: "Maintenant · 10:00 · Bureau" })]);
    expect(
      collectNotifications(base({ settings: enabled, now: at(10, 10), agenda: [event()] })),
    ).toEqual([]);
  });

  it("notifie un rappel à son heure d'échéance, pas avant, et le rattrape dans l'heure", () => {
    const enabled = settings({ dueReminders: { enabled: true } });
    const due = reminder({ dueTime: "09:30", dueTimeZone: TZ });
    expect(
      collectNotifications(base({ settings: enabled, now: at(9, 29), reminders: [due] })),
    ).toEqual([]);
    expect(
      collectNotifications(base({ settings: enabled, now: at(9, 30), reminders: [due] })),
    ).toMatchObject([{ key: "reminder:0199a1b2-0000-7000-8000-000000000001:2026-11-12:09:30" }]);
    expect(
      collectNotifications(base({ settings: enabled, now: at(9, 36), reminders: [due] })),
    ).toHaveLength(1);
    expect(
      collectNotifications(base({ settings: enabled, now: at(10, 31), reminders: [due] })),
    ).toEqual([]);
  });

  it("notifie une échéance après minuit même si la journée logique est la veille", () => {
    const enabled = settings({ dueReminders: { enabled: true } });
    const due = reminder({ dueDate: DAY, dueTime: "00:30", dueTimeZone: TZ });
    expect(
      collectNotifications(
        base({ settings: enabled, now: at(0, 30), logicalDate: "2026-11-11", reminders: [due] }),
      ),
    ).toHaveLength(1);
  });

  it("pousse un bilan s'il reste des tâches ouvertes à l'heure choisie", () => {
    const enabled = settings({ reminders: { enabled: true, digestHour: 18 } });
    const candidates = collectNotifications(
      base({
        settings: enabled,
        now: at(18, 0),
        reminders: [reminder(), reminder({ id: "r2", title: "Appeler" })],
      }),
    );
    expect(candidates).toEqual([
      expect.objectContaining({
        key: `digest:${DAY}`,
        title: "Il reste des tâches aujourd'hui",
        body: "2 rappels encore ouverts. Ouvrez Dayali pour faire le point.",
      }),
    ]);
    expect(
      collectNotifications(
        base({ settings: enabled, now: at(18, 0), reminders: [reminder({ status: "done" })] }),
      ),
    ).toEqual([]);
  });

  it("rappelle la fin de journée, sauf si elle a déjà été proposée", () => {
    const late = settings({ lateNight: { enabled: true, afterHour: 23 } });
    expect(collectNotifications(base({ settings: late, now: at(23, 0) }))).toMatchObject([
      { key: `late-night:${DAY}`, title: "Il est tard" },
    ]);
    expect(
      collectNotifications(base({ settings: late, now: at(23, 0), lateNightShownFor: DAY })),
    ).toEqual([]);
  });
});
