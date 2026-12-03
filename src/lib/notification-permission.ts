import { isTauriRuntime } from "./ipc/runtime";
import type { NotificationCandidate } from "./notifications";

export type NotificationPermission = "granted" | "denied" | "default" | "unavailable";

/** État courant, sans jamais déclencher de demande. */
export async function notificationPermission(): Promise<NotificationPermission> {
  if (!isTauriRuntime()) return "unavailable";
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    return (await plugin.isPermissionGranted()) ? "granted" : "default";
  } catch {
    return "unavailable";
  }
}

/** Demande explicite (bouton des Réglages) : macOS affiche sa fenêtre système. */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!isTauriRuntime()) return "unavailable";
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    if (await plugin.isPermissionGranted()) return "granted";
    const result = await plugin.requestPermission();
    return result === "granted" ? "granted" : result === "denied" ? "denied" : "default";
  } catch {
    return "unavailable";
  }
}

/** Envoie une notification si la permission est déjà accordée. */
export async function sendLocalNotification(candidate: NotificationCandidate): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    if (!(await plugin.isPermissionGranted())) return false;
    plugin.sendNotification({ title: candidate.title, body: candidate.body });
    return true;
  } catch {
    return false;
  }
}
