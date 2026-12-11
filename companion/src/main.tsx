import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
// Styles de l'UI bureau partagée (polices, tokens, base), puis ceux de la
// coquille (écrans d'authentification et de déverrouillage).
import "@/styles/fonts.css";
import "@/styles/tokens.css";
import "@/styles/global.css";
import "./styles/app.css";

// Service worker : production uniquement (le dev Vite sert ses propres
// modules). Scope = base de déploiement ("/" ou "/Dayali/" sur Pages).
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, {
      scope: import.meta.env.BASE_URL,
    });
  });
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Élément #root introuvable.");
createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
