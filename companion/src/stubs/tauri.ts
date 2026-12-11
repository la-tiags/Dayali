/**
 * Stub navigateur des modules Tauri importés par l'UI bureau partagée.
 *
 * Tous les appels Tauri de `src/` sont gardés par `isTauriRuntime()` :
 * dans le navigateur ils ne sont jamais atteints. Ce stub existe pour que
 * le bundler companion résolve les imports (statiques dans
 * `src/lib/ipc/tauri.ts` et `dialog.ts`, dynamiques ailleurs) sans embarquer
 * les paquets Tauri. Si un appel y arrivait malgré tout, il échoue
 * explicitement plutôt que de simuler un succès.
 */

function unavailable(): never {
  throw new Error("Module Tauri indisponible dans le navigateur.");
}

export function invoke<T>(_command: string, _args?: Record<string, unknown>): Promise<T> {
  return Promise.reject(new Error("Module Tauri indisponible dans le navigateur."));
}

export function open(_options?: Record<string, unknown>): Promise<string | string[] | null> {
  unavailable();
}

export function openUrl(_url: string): Promise<void> {
  unavailable();
}

export function isPermissionGranted(): Promise<boolean> {
  return Promise.resolve(false);
}

export function requestPermission(): Promise<string> {
  return Promise.resolve("denied");
}

export function sendNotification(_options: { title: string; body?: string }): void {
  unavailable();
}

/** Forme minimale de l'objet Update du plugin, pour typer l'UI partagée. */
export interface StubUpdate {
  version: string;
  currentVersion: string;
  body?: string;
  date?: string;
  downloadAndInstall(
    onEvent?: (event: {
      event: string;
      data: { contentLength?: number; chunkLength: number };
    }) => void,
  ): Promise<void>;
}

export function check(): Promise<StubUpdate | null> {
  return Promise.resolve(null);
}

export function relaunch(): Promise<void> {
  unavailable();
}

export function getVersion(): Promise<string> {
  return Promise.resolve("web");
}
