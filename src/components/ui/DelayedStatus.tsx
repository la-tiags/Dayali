import { type ReactNode, useEffect, useState } from "react";

/**
 * Délai avant d'afficher un indicateur de chargement. En dessous, l'attente passe inaperçue
 * et le texte ne ferait que clignoter ; au-delà, il rassure sur le fait que quelque chose se passe.
 */
export const LOADING_INDICATOR_DELAY_MS = 400;

/** Vrai une fois `delayMs` écoulées depuis le montage du composant qui l'appelle. */
function useAfterDelay(delayMs: number = LOADING_INDICATOR_DELAY_MS): boolean {
  const [elapsed, setElapsed] = useState(delayMs <= 0);
  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = window.setTimeout(() => setElapsed(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs]);
  return elapsed;
}

export interface DelayedStatusProps {
  children: ReactNode;
  delayMs?: number;
}

/**
 * Affiche `children` seulement si le composant reste monté plus de `delayMs`. À monter quand
 * le chargement commence, à démonter quand il se termine : un chargement rapide n'affiche rien.
 */
export function DelayedStatus({ children, delayMs }: DelayedStatusProps): ReactNode {
  const visible = useAfterDelay(delayMs);
  return visible ? children : null;
}
