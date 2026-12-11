import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Base path configurable : "/" en développement, "/Dayali/" sur GitHub Pages
// (voir .github/workflows/companion-pages.yml). Le manifest et le service
// worker utilisent des URL relatives / %BASE_URL% pour suivre cette base.
export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? "/",
  plugins: [react()],
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
});
