import type { ReportAction } from "./end-of-day";
import type { LocalDate, Sha256 } from "./types";

export type EndOfDayDraftAction = ReportAction;

export interface PendingTaskIntent {
  readonly reminderId: string;
  readonly action: EndOfDayDraftAction;
  readonly newDueDate?: LocalDate;
  readonly expectedHash?: Sha256 | null;
}

/**
 * Brouillon de la soirée, propre à cette machine (localStorage). Toutes les décisions sont
 * appliquées au fil de l'eau : le brouillon ne garde que de quoi réafficher l'état de la soirée
 * (« reportée », « ajoutée ce soir ») après une fermeture accidentelle.
 */
export interface EndOfDayDraftState {
  readonly vaultRoot: string;
  readonly logicalDate: LocalDate;
  readonly intents: Record<string, PendingTaskIntent>;
  /** Tâches créées pendant cette soirée (pour pouvoir les retirer et les compter au bilan). */
  readonly createdTaskIds: string[];
  readonly updatedAt: string;
}

export function getStorageKey(vaultRoot: string, logicalDate: LocalDate): string {
  return `dayali:e3-draft:${vaultRoot}:${logicalDate}`;
}

export function loadEndOfDayDraft(
  vaultRoot: string,
  logicalDate: LocalDate,
): EndOfDayDraftState | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(getStorageKey(vaultRoot, logicalDate));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EndOfDayDraftState> | null;
    if (!parsed || typeof parsed !== "object") return null;
    // Brouillons d'anciennes versions : on ne garde que ce que cette version sait relire
    // (les anciennes tâches « en attente » et la note de journal sont abandonnées).
    return {
      vaultRoot,
      logicalDate,
      intents:
        parsed.intents && typeof parsed.intents === "object"
          ? (parsed.intents as Record<string, PendingTaskIntent>)
          : {},
      createdTaskIds: Array.isArray(parsed.createdTaskIds)
        ? parsed.createdTaskIds.filter((id): id is string => typeof id === "string")
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

export function saveEndOfDayDraft(state: EndOfDayDraftState): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const key = getStorageKey(state.vaultRoot, state.logicalDate);
    window.localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // ignore
  }
}

export function clearEndOfDayDraft(vaultRoot: string, logicalDate: LocalDate): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const key = getStorageKey(vaultRoot, logicalDate);
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}
