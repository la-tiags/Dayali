/**
 * Capacité « coquille web » (DayaliCompagnon, docs/DAYALI-COMPAGNON.md §12.8).
 *
 * L'UI bureau (`src/`) est montée telle quelle dans le navigateur par le
 * compagnon web, branchée sur une implémentation web de l'IPC
 * (`companion/src/lib/web-ipc.ts`). Certaines fonctions n'ont pas
 * d'équivalent web (vault local, flux ICS, notifications natives, mises à
 * jour, champs de rappel non synchronisés) : elles sont masquées quand ce
 * drapeau est actif, plutôt que de simuler un succès.
 *
 * Défaut : `false` — le comportement bureau (Tauri, mock, tests) est
 * strictement inchangé. Seule la coquille companion l'active, avant de
 * monter l'App bureau, et le désactive au verrouillage/démontage.
 */
let webShell = false;

export function setWebShell(value: boolean): void {
  webShell = value;
}

export function isWebShell(): boolean {
  return webShell;
}

/**
 * Actions de session de la coquille web : elles n'existent pas dans
 * l'interface bureau, la coquille companion les enregistre au
 * déverrouillage et les retire au démontage. L'écran Réglages les expose
 * dans une section « Session » quand elles sont présentes — remplace
 * l'ancienne barre flottante de la coquille (tranche responsive).
 *
 * Modèle de clés actuel (plus de phrase de passe, clé stockée sur
 * l'appareil) :
 * - `onLock` : verrouillage de confidentialité — efface la mémoire de la
 *   page, conserve la clé sur l'appareil, redéverrouillage sans secret ;
 * - `onRemoveDevice` : retire cet appareil — supprime la clé locale, le
 *   retour exigera un appairage ou la phrase de secours ;
 * - `onApprovePairing` : ouvre l'écran d'approbation d'un nouvel appareil
 *   (scan QR ou saisie du code court, confirmation avant envoi) ;
 * - `onSignOut` : ferme la session du compte et supprime la clé locale.
 */
export interface WebShellActions {
  onLock: () => void;
  onSignOut: () => void;
  /**
   * Fournies par la coquille web actuelle ; optionnelles dans le type pour
   * qu'un enregistrement plus ancien n'affiche que les actions présentes
   * (l'écran Réglages les lit de façon tolérante).
   */
  onRemoveDevice?: () => void;
  onApprovePairing?: () => void;
}

let webShellActions: WebShellActions | null = null;

export function setWebShellActions(actions: WebShellActions | null): void {
  webShellActions = actions;
}

export function getWebShellActions(): WebShellActions | null {
  return webShellActions;
}
