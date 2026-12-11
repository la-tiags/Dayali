import { useEffect } from "react";
import { RouterProvider } from "react-router";
import { AppearanceSync } from "@/app/AppearanceSync";
import { BootstrapGate } from "@/app/BootstrapGate";
import { Providers } from "@/app/providers";
import { router } from "@/app/router";
import { DayRolloverWatcher } from "@/features/day/DayRolloverWatcher";
import { NotificationScheduler } from "@/features/notifications/NotificationScheduler";
import { UpdateToast } from "@/features/updates/UpdateToast";
import { isWebShell } from "@/lib/capabilities";
import { useUpdaterStore } from "@/stores/updater.store";

/** Délai avant la vérification de fond : on laisse d'abord l'écran d'accueil se poser. */
const AUTO_CHECK_DELAY_MS = 6000;

/** Lit la version installée, vérifie en silence s'il existe une release plus récente, et affiche la notification. */
function UpdaterBootstrap() {
  useEffect(() => {
    const { init, checkForUpdates } = useUpdaterStore.getState();
    void init();
    const timer = window.setTimeout(
      () => void checkForUpdates({ silent: true }),
      AUTO_CHECK_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, []);
  return <UpdateToast />;
}

/**
 * Racine réelle de l'application : sans `BootstrapGate`, le lancement
 * n'ouvrirait jamais le dernier vault et afficherait toujours l'écran de choix,
 * contrairement à SPEC §6. L'`ErrorBoundary` évite aussi une fenêtre blanche.
 */
export function App() {
  // Coquille web (DayaliCompagnon) : pas de notifications natives ni de
  // mises à jour applicatives dans le navigateur (push web = phase 3).
  const web = isWebShell();
  return (
    <Providers>
      <BootstrapGate>
        <AppearanceSync />
        <DayRolloverWatcher />
        {web ? null : <NotificationScheduler />}
        <RouterProvider router={router} />
        {web ? null : <UpdaterBootstrap />}
      </BootstrapGate>
    </Providers>
  );
}
