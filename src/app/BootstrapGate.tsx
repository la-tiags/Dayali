import { type ReactNode, useEffect } from "react";
import { DelayedStatus } from "../components/ui/DelayedStatus";
import { useAppStore } from "../stores/app.store";

/**
 * Écran d'attente du vault : juste le nom, aux couleurs choisies par l'utilisateur.
 * Pas de « chargement en cours » visible, l'ouverture est trop rapide pour que ce
 * texte soit lu ; `aria-label` garde l'information pour les lecteurs d'écran.
 */
function Splash({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      style={{
        display: "flex",
        minHeight: "100%",
        alignItems: "center",
        justifyContent: "center",
        flexDirection: "column",
        gap: "var(--space-2)",
        color: "var(--color-text-muted)",
      }}
    >
      <p
        aria-hidden="true"
        style={{ margin: 0, fontFamily: "var(--font-display)", fontSize: "var(--text-figure)" }}
      >
        Dayali
      </p>
      {/* L'étape en cours n'apparaît que si l'attente dure : sinon, le nom seul suffit. */}
      <DelayedStatus delayMs={1000}>
        <p aria-hidden="true" style={{ margin: 0, fontSize: "var(--text-sm)" }}>
          {label}
        </p>
      </DelayedStatus>
    </div>
  );
}

/**
 * Exécute `bootstrap()` une seule fois (lecture de `machine.json` hors vault,
 * réouverture du dernier vault) puis rend l'application. En cas d'échec de
 * réouverture, l'écran de choix affiche l'erreur et la liste des récents.
 */
export function BootstrapGate({ children }: { children: ReactNode }) {
  const status = useAppStore((state) => state.status);
  const bootstrap = useAppStore((state) => state.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (status !== "ready") {
    return <Splash label={status === "loading" ? "Ouverture du vault…" : "Chargement…"} />;
  }
  return <>{children}</>;
}
