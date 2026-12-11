import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Base path configurable : "/" en développement, "/Dayali/" sur GitHub Pages
// (voir .github/workflows/companion-pages.yml). Le manifest et le service
// worker utilisent des URL relatives / %BASE_URL% pour suivre cette base.
//
// Interface partagée : l'alias "@" pointe vers l'UI bureau (../src), montée
// telle quelle après déverrouillage E2E (voir docs/DAYALI-COMPAGNON.md
// §12.8). Les modules Tauri importés par cette UI sont aliasés vers un stub
// navigateur : tous leurs appels sont gardés par isTauriRuntime().
const desktopSrc = fileURLToPath(new URL("../src", import.meta.url));
const tauriStub = fileURLToPath(new URL("./src/stubs/tauri.ts", import.meta.url));

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? "/",
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^@\/(.*)$/, replacement: `${desktopSrc}/$1` },
      { find: /^@tauri-apps\/.*$/, replacement: tauriStub },
    ],
    // Une seule copie de React et de ses bibliothèques d'état entre la
    // coquille companion et l'UI bureau importée.
    dedupe: ["react", "react-dom", "react-router", "zustand"],
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    // Pas de sourcemaps en production : le code source complet n'a pas à
    // être servi aux visiteurs de la PWA.
    sourcemap: false,
  },
});
