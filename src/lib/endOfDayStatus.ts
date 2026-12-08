import type { IsoDateTime, LocalDate } from "./contracts/types";

/**
 * Marqueur « la fin de journée de ce jour logique a été faite », propre à cette machine
 * (localStorage, comme le brouillon de la soirée). Il permet de réafficher « terminée »
 * au retour sur l'écran au lieu de recommencer, avec une porte de sortie « Rouvrir ».
 *
 * Il n'est volontairement pas dans le vault : le partager entre machines demanderait une
 * évolution du contrat (config ou état du jour) à décider séparément.
 */
export interface EndOfDayStatus {
  readonly completedAt: IsoDateTime;
}

function storageKey(vaultRoot: string, logicalDate: LocalDate): string {
  return `dayali:end-of-day-done:${vaultRoot}:${logicalDate}`;
}

export function readEndOfDayStatus(
  vaultRoot: string,
  logicalDate: LocalDate,
): EndOfDayStatus | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(storageKey(vaultRoot, logicalDate));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { completedAt?: unknown } | null;
    if (!parsed || typeof parsed.completedAt !== "string") return null;
    if (Number.isNaN(Date.parse(parsed.completedAt))) return null;
    return { completedAt: parsed.completedAt };
  } catch {
    return null;
  }
}

export function markEndOfDayCompleted(
  vaultRoot: string,
  logicalDate: LocalDate,
  completedAt: Date,
): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const status: EndOfDayStatus = { completedAt: completedAt.toISOString() };
    window.localStorage.setItem(storageKey(vaultRoot, logicalDate), JSON.stringify(status));
  } catch {
    // Stockage indisponible : la fin de journée reste refaisable, rien de grave.
  }
}

export function clearEndOfDayStatus(vaultRoot: string, logicalDate: LocalDate): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.removeItem(storageKey(vaultRoot, logicalDate));
  } catch {
    // ignore
  }
}
