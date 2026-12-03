import { useEffect, useId, useState } from "react";
import { Button } from "../../components/ui/Button";
import { SettingToggle } from "../../components/ui/SettingToggle";
import type { Config, DeepPartial } from "../../lib/contracts/types";
import {
  type NotificationPermission,
  notificationPermission,
  requestNotificationPermission,
} from "../../lib/notification-permission";
import type { NotificationSettings as NotificationSettingsValue } from "../../lib/notifications";
import styles from "./SettingsScreen.module.css";

export type NotificationSettingsPatch = DeepPartial<NonNullable<Config["notifications"]>>;

export interface NotificationSettingsProps {
  settings: NotificationSettingsValue;
  disabled?: boolean;
  onChange?: ((patch: NotificationSettingsPatch) => void) | undefined;
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const LEAD_TIMES = [0, 5, 10, 15, 30, 60] as const;

function permissionLabel(permission: NotificationPermission): string {
  switch (permission) {
    case "granted":
      return "Notifications autorisées par le système.";
    case "denied":
      return "Notifications refusées. Autorisez Dayali dans Réglages Système › Notifications.";
    case "unavailable":
      return "Disponible dans l'application installée (pas dans l'aperçu navigateur).";
    default:
      return "Dayali n'a pas encore la permission d'afficher des notifications.";
  }
}

/**
 * Réglages des notifications système. Les heures sont locales ; une application
 * fermée ne peut pas être réveillée, ces rappels partent donc pendant que Dayali
 * tourne (le planificateur vérifie au retour de veille).
 */
export function NotificationSettings({
  settings,
  disabled = false,
  onChange,
}: NotificationSettingsProps) {
  const dayStartId = useId();
  const eventsId = useId();
  const dueId = useId();
  const digestId = useId();
  const lateId = useId();
  const dayStartHourId = useId();
  const eventsLeadId = useId();
  const digestHourId = useId();
  const lateHourId = useId();
  const [permission, setPermission] = useState<NotificationPermission>("unavailable");
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    void notificationPermission().then(setPermission);
  }, []);

  const askPermission = async () => {
    setRequesting(true);
    setPermission(await requestNotificationPermission());
    setRequesting(false);
  };

  const patch = (value: NotificationSettingsPatch) => onChange?.(value);

  return (
    <div className={styles.notificationSettings}>
      <div className={styles.notificationPermission}>
        <p className={styles.hint}>{permissionLabel(permission)}</p>
        {permission === "default" ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled || requesting}
            onClick={() => void askPermission()}
          >
            {requesting ? "Demande en cours…" : "Autoriser les notifications"}
          </Button>
        ) : null}
      </div>

      <div className={styles.notificationRow}>
        <SettingToggle
          id={dayStartId}
          label="Démarrer la journée"
          description="Un rappel pour ouvrir Dayali et lancer la journée."
          checked={settings.dayStart.enabled}
          disabled={disabled}
          onChange={(enabled) => patch({ dayStart: { enabled } })}
        />
        <label className={styles.notificationTime} htmlFor={dayStartHourId}>
          Heure
          <select
            id={dayStartHourId}
            className={styles.notificationSelect}
            value={settings.dayStart.hour}
            disabled={disabled || !settings.dayStart.enabled}
            onChange={(event) => patch({ dayStart: { hour: Number(event.currentTarget.value) } })}
          >
            {HOURS.map((hour) => (
              <option key={hour} value={hour}>
                {String(hour).padStart(2, "0")}:00
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className={styles.notificationRow}>
        <SettingToggle
          id={eventsId}
          label="Événements de l'agenda"
          description="Un rappel avant chaque événement horaire du jour."
          checked={settings.events.enabled}
          disabled={disabled}
          onChange={(enabled) => patch({ events: { enabled } })}
        />
        <label className={styles.notificationTime} htmlFor={eventsLeadId}>
          Avance
          <select
            id={eventsLeadId}
            className={styles.notificationSelect}
            value={settings.events.minutesBefore}
            disabled={disabled || !settings.events.enabled}
            onChange={(event) =>
              patch({ events: { minutesBefore: Number(event.currentTarget.value) } })
            }
          >
            {LEAD_TIMES.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes === 0 ? "Au début" : `${minutes} min`}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className={styles.notificationRow}>
        <SettingToggle
          id={dueId}
          label="Rappels à l'heure d'échéance"
          description="Une notification quand un rappel daté avec une heure arrive à échéance."
          checked={settings.dueReminders.enabled}
          disabled={disabled}
          onChange={(enabled) => patch({ dueReminders: { enabled } })}
        />
      </div>

      <div className={styles.notificationRow}>
        <SettingToggle
          id={digestId}
          label="Bilan des tâches restantes"
          description="Un rappel quotidien s'il reste des tâches ouvertes, pour pousser à ouvrir Dayali."
          checked={settings.reminders.enabled}
          disabled={disabled}
          onChange={(enabled) => patch({ reminders: { enabled } })}
        />
        <label className={styles.notificationTime} htmlFor={digestHourId}>
          Heure
          <select
            id={digestHourId}
            className={styles.notificationSelect}
            value={settings.reminders.digestHour}
            disabled={disabled || !settings.reminders.enabled}
            onChange={(event) =>
              patch({ reminders: { digestHour: Number(event.currentTarget.value) } })
            }
          >
            {HOURS.map((hour) => (
              <option key={hour} value={hour}>
                {String(hour).padStart(2, "0")}:00
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className={styles.notificationRow}>
        <SettingToggle
          id={lateId}
          label="Fin de journée"
          description="Si vous êtes encore actif tard, un rappel pour terminer la journée et aller dormir."
          checked={settings.lateNight.enabled}
          disabled={disabled}
          onChange={(enabled) => patch({ lateNight: { enabled } })}
        />
        <label className={styles.notificationTime} htmlFor={lateHourId}>
          À partir de
          <select
            id={lateHourId}
            className={styles.notificationSelect}
            value={settings.lateNight.afterHour}
            disabled={disabled || !settings.lateNight.enabled}
            onChange={(event) =>
              patch({ lateNight: { afterHour: Number(event.currentTarget.value) } })
            }
          >
            {HOURS.map((hour) => (
              <option key={hour} value={hour}>
                {String(hour).padStart(2, "0")}:00
              </option>
            ))}
          </select>
        </label>
      </div>

      <p className={styles.hint}>
        Ces rappels partent pendant que Dayali est ouverte, y compris après une veille de
        l'ordinateur. Les tâches déjà envoyées ne sont jamais notifiées deux fois.
      </p>
    </div>
  );
}
