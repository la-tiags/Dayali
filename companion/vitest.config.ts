import { defineConfig } from "vitest/config";

// Tests unitaires crypto : environnement Node (WebCrypto global, hash-wasm).
// Pas de tests de composants dans cette tranche.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
