import { useCallback, useEffect, useRef } from "react";
import { router } from "../../app/router";
import { logicalDay } from "../../lib/day";
import { resolveTimeZone, systemTimeZone } from "../../lib/time";
import { useClock } from "../../lib/useClock";
import { useAppStore } from "../../stores/app.store";

/** Assez court pour basculer dans les secondes qui suivent `dayStartHour`. */
const TICK_MS = 15_000;

/** Route du bilan du soir : on ne l'interrompt jamais pour changer de journée. */
export const END_OF_DAY_PATH = "/end-of-day";

/** Écran sur lequel la nouvelle journée s'ouvre : l'accueil, ou le dashboard si l'accueil est désactivé. */
export function rolloverTarget(dashboardOnLaunch: boolean): string {
  return dashboardOnLaunch ? "/dashboard" : "/today";
}

/**
 * Bascule de journée alors que l'application reste ouverte.
 *
 * Dès que la journée logique change (passage de `dayStartHour`, 4 h par défaut), l'état de
 * journée est relu (les restes de la veille sont recalculés pour la nouvelle journée) puis
 * l'accueil reprend la main. Quand l'accueil est désactivé, on reste sur le dashboard : c'est
 * la fenêtre de report qui demande une décision.
 *
 * Un bilan de fin de journée en cours n'est jamais interrompu : l'écran garde sa date figée
 * (la soirée reste celle d'hier jusqu'au bout) et le passage au jour suivant est mémorisé,
 * puis exécuté dès que l'utilisateur quitte l'écran, que le bilan soit terminé ou non.
 */
export function DayRolloverWatcher() {
  const vault = useAppStore((state) => state.vault);
  const config = useAppStore((state) => state.config);
  const refreshDayState = useAppStore((state) => state.refreshDayState);
  const now = useClock(TICK_MS);
  const { timeZone } = resolveTimeZone(systemTimeZone());
  const currentDay = config && vault ? logicalDay(now, config.dayStartHour, timeZone) : null;
  const previousDay = useRef<string | null>(null);
  const pendingRollover = useRef(false);
  const target = rolloverTarget(config?.openDashboardOnLaunch === true);
  // Toujours la dernière valeur, sans relancer l'effet de bascule quand le réglage change.
  const targetRef = useRef(target);
  targetRef.current = target;

  const openNewDay = useCallback(
    (path: string) => {
      void refreshDayState();
      if (path !== targetRef.current) router.navigate(targetRef.current, { replace: true });
    },
    [refreshDayState],
  );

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

    const path = router.state.location.pathname;
    if (path === END_OF_DAY_PATH) {
      void refreshDayState();
      pendingRollover.current = true;
      return;
    }
    openNewDay(path);
  }, [currentDay, openNewDay, refreshDayState]);

  // Le bilan se termine (ou est quitté) : la nouvelle journée peut enfin s'ouvrir.
  useEffect(
    () =>
      router.subscribe((state) => {
        if (!pendingRollover.current) return;
        const path = state.location.pathname;
        if (path === END_OF_DAY_PATH) return;
        pendingRollover.current = false;
        // Hors du callback : on ne navigue pas pendant une transition de routeur.
        queueMicrotask(() => openNewDay(path));
      }),
    [openNewDay],
  );

  return null;
}
