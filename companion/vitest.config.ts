import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests unitaires : environnement Node (WebCrypto global, hash-wasm).
// Pas de tests de composants dans cette tranche. Mêmes alias que le build :
// "@" vers l'UI bureau partagée, modules Tauri vers le stub navigateur.
const desktopSrc = fileURLToPath(new URL("../src", import.meta.url));
const tauriStub = fileURLToPath(new URL("./src/stubs/tauri.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\/(.*)$/, replacement: `${desktopSrc}/$1` },
      { find: /^@tauri-apps\/.*$/, replacement: tauriStub },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
