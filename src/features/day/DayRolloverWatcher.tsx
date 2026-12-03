import { useEffect, useRef } from "react";
import { router } from "../../app/router";
import { logicalDay } from "../../lib/day";
import { resolveTimeZone, systemTimeZone } from "../../lib/time";
import { useClock } from "../../lib/useClock";
import { useAppStore } from "../../stores/app.store";

/** Assez court pour basculer dans les secondes qui suivent `dayStartHour`. */
const TICK_MS = 15_000;

/**
 * Bascule de journée alors que l'application reste ouverte.
 *
 * L'horloge des écrans ne changeait jusqu'ici que la date affichée : au passage
 * de `dayStartHour` (4 h par défaut) l'application continuait sur le tableau de
 * bord de la veille. Dès que la journée logique change, l'état de journée est
 * relu (les restes de la veille sont recalculés pour la nouvelle journée) puis
 * l'accueil reprend la main. Quand l'accueil est désactivé, on reste sur le
 * dashboard : c'est la fenêtre de report qui demande une décision.
 */
export function DayRolloverWatcher() {
  const vault = useAppStore((state) => state.vault);
  const config = useAppStore((state) => state.config);
  const refreshDayState = useAppStore((state) => state.refreshDayState);
  const now = useClock(TICK_MS);
  const { timeZone } = resolveTimeZone(systemTimeZone());
  const currentDay = config && vault ? logicalDay(now, config.dayStartHour, timeZone) : null;
  const previousDay = useRef<string | null>(null);
  const dashboardOnLaunch = config?.openDashboardOnLaunch === true;

  useEffect(() => {
    if (!currentDay) return;
    // Premier passage : on mémorise la journée en cours sans naviguer, sinon une
    // ouverture d'application déclencherait un aller-retour vers l'accueil.
    if (previousDay.current === null) {
      previousDay.current = currentDay;
      return;
    }
    if (previousDay.current === currentDay) return;
    previousDay.current = currentDay;
    void refreshDayState();

    const path = router.state.location.pathname;
    // Un bilan de fin de journée en cours ne doit pas être interrompu.
    if (path === "/end-of-day") return;
    const target = dashboardOnLaunch ? "/dashboard" : "/today";
    if (path !== target) router.navigate(target, { replace: true });
  }, [currentDay, dashboardOnLaunch, refreshDayState]);

  return null;
}
