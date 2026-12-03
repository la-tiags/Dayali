import { useEffect, useRef } from "react";
import { logicalDay } from "../../lib/day";
import { getIpc } from "../../lib/ipc";
import { sendLocalNotification } from "../../lib/notification-permission";
import { collectNotifications, resolveNotificationSettings } from "../../lib/notifications";
import { localDateInZone, systemTimeZone } from "../../lib/time";
import { useAppStore } from "../../stores/app.store";

const TICK_MS = 30_000;
const SENT_KEY = "dayali.notifications.sent.v1";
const MAX_SENT = 500;

function loadSent(): Set<string> {
  try {
    const raw = window.localStorage.getItem(SENT_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((value): value is string => typeof value === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function persistSent(sent: Set<string>): void {
  try {
    window.localStorage.setItem(SENT_KEY, JSON.stringify([...sent].slice(-MAX_SENT)));
  } catch {
    // Stockage indisponible : la déduplication reste en mémoire pour la session.
  }
}

/**
 * Planificateur de notifications de l'application ouverte.
 *
 * Limite assumée : `tauri-plugin-notification` envoie à l'instant présent ; une
 * application fermée ne peut pas être réveillée sans agent système. Dayali
 * vérifie donc toutes les 30 s tant qu'elle tourne, et une fois au retour de
 * veille/focus. Les clés déjà envoyées sont mémorisées localement pour ne jamais
 * doubler une notification.
 */
export function NotificationScheduler() {
  const vault = useAppStore((state) => state.vault);
  const config = useAppStore((state) => state.config);
  const sentRef = useRef<Set<string>>(loadSent());
  const runningRef = useRef(false);

  useEffect(() => {
    if (!vault || !config) return;
    let cancelled = false;

    const tick = async () => {
      if (runningRef.current || cancelled) return;
      runningRef.current = true;
      try {
        const now = new Date();
        const timeZone = systemTimeZone();
        const civilDate = localDateInZone(now, timeZone);
        const logicalDate = logicalDay(now, config.dayStartHour, timeZone);
        const [dayState, reminders, agenda] = await Promise.all([
          getIpc().dayStateGet(),
          getIpc().reminderList({ statuses: ["open"] }),
          getIpc().calendarList({ from: civilDate, to: civilDate }),
        ]);
        if (cancelled) return;

        const candidates = collectNotifications({
          now,
          timeZone,
          logicalDate,
          dayStarted: dayState.started,
          lateNightShownFor: dayState.lateNightShownFor,
          reminders,
          agenda: agenda.items,
          settings: resolveNotificationSettings(config.notifications),
        });

        let changed = false;
        for (const candidate of candidates) {
          if (sentRef.current.has(candidate.key)) continue;
          if (await sendLocalNotification(candidate)) {
            sentRef.current.add(candidate.key);
            changed = true;
          }
        }
        if (changed) persistSent(sentRef.current);
      } catch {
        // Silencieux : une erreur IPC ne doit pas interrompre l'application.
      } finally {
        runningRef.current = false;
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), TICK_MS);
    const onWake = () => void tick();
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [config, vault]);

  return null;
}
