/*
 * Réapplique le dernier thème et le dernier accent avant le premier rendu.
 *
 * La config du vault (appearance.theme / appearance.accentColor) n'arrive qu'après
 * le démarrage de React et un appel IPC. Sans ce script, l'app s'afficherait
 * d'abord avec les couleurs par défaut, puis changerait de fond.
 *
 * `applyAppearance` (src/lib/theme.ts) écrit ce cache à chaque application ;
 * la clé et le format doivent rester identiques des deux côtés.
 * Script classique et synchrone, volontairement sans dépendance, qui ne lève
 * jamais : au pire, l'app démarre avec les valeurs par défaut.
 */
(() => {
  try {
    const raw = window.localStorage.getItem("dayali.appearance");
    if (!raw) return;
    const saved = JSON.parse(raw);
    const root = document.documentElement;
    if (saved.theme === "light" || saved.theme === "dark" || saved.theme === "amoled") {
      root.setAttribute("data-scheme", saved.theme);
    }
    if (typeof saved.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(saved.accent)) {
      root.style.setProperty("--accent-base", saved.accent.toLowerCase());
    }
  } catch {
    /* stockage indisponible ou cache corrompu : valeurs par défaut */
  }
})();
