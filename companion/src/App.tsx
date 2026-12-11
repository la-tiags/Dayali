import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App as DesktopApp } from "@/app/App";
import { setWebShell, setWebShellActions } from "@/lib/capabilities";
import { configureIpc } from "@/lib/ipc";
import { resetAppStore } from "@/stores/app.store";
import { ApprovePairing } from "./features/ApprovePairing";
import { AuthScreens } from "./features/AuthScreens";
import { PrivacyLock } from "./features/DeviceActions";
import { FirstDevice } from "./features/FirstDevice";
import { LegacyTransition } from "./features/LegacyTransition";
import { PairingRequest } from "./features/PairingRequest";
import { Recovery } from "./features/Recovery";
import { hasPassphraseWrap, type KeyRecord } from "./lib/crypto";
import { deviceKeys } from "./lib/device-key";
import {
  type KeyFlowDeps,
  removeThisDevice,
  resolveDevice,
  retryRemovePassphraseEnvelope,
  signOutAndForgetDevice,
  type UnlockResult,
} from "./lib/key-flows";
import { createPairingClient } from "./lib/pairing-client";
import { isSupabaseConfigured, supabase, supabaseUrl } from "./lib/supabase";
import { createWebIpc } from "./lib/web-ipc";

type AppState =
  | { status: "loading" }
  | { status: "signed-out" }
  /** Aucun enregistrement de clés : création automatique sur cet appareil. */
  | { status: "first-device"; userId: string }
  /** Clés existantes, absentes d'ici : appairage, ou repli phrase de secours. */
  | { status: "pairing-required"; userId: string; record: KeyRecord; showRecovery: boolean }
  /** Ancien enregistrement : phrase de passe une dernière fois, ou secours. */
  | { status: "legacy-transition"; userId: string; record: KeyRecord; showRecovery: boolean }
  /** Verrouillage de confidentialité : mémoire effacée, clé sur l'appareil. */
  | { status: "privacy-locked"; userId: string; record: KeyRecord }
  | {
      status: "unlocked";
      userId: string;
      record: KeyRecord;
      dataKey: CryptoKey;
      storedOnDevice: boolean;
      warning: string | null;
      /** Enveloppe phrase de passe encore côté serveur : suppression à réessayer. */
      legacyEnvelope: boolean;
    }
  | { status: "error"; message: string };

function userIdOf(state: AppState): string | null {
  return "userId" in state ? state.userId : null;
}

/**
 * Session déverrouillée : l'interface bureau partagée (`src/`) montée telle
 * quelle, adossée à l'IPC web. La clé de données vit dans la closure de cet
 * IPC et, sauf échec de stockage signalé, sur l'appareil (device-key.ts).
 * Au démontage (verrouillage, retrait, déconnexion), l'IPC est retiré, la
 * capacité web éteinte et le store bureau vidé : aucun rappel déchiffré ne
 * survit. La clé locale, elle, ne survit qu'au verrouillage de
 * confidentialité — retrait et déconnexion la suppriment. Avant le
 * montage de l'UI bureau, un échange des préférences synchronisées est
 * tenté (gate borné par timeout) pour appliquer thème et couleur
 * immédiatement.
 */
function UnlockedShell({
  client,
  userId,
  dataKey,
  storedOnDevice,
  legacyEnvelope,
  warning,
  onLock,
  onSignOut,
  onRemoveDevice,
  onApprovePairing,
  children,
}: {
  client: SupabaseClient;
  userId: string;
  dataKey: CryptoKey;
  storedOnDevice: boolean;
  legacyEnvelope: boolean;
  warning: string | null;
  onLock: () => void;
  onSignOut: () => void;
  onRemoveDevice: () => void;
  onApprovePairing: () => void;
  children: ReactNode;
}) {
  // Configuré avant le premier rendu de l'UI bureau, dont le bootstrap
  // appelle getIpc() dès le montage.
  const [ipc] = useState(() => {
    const created = createWebIpc({
      supabase: client,
      userId,
      dataKey,
      onDevice: storedOnDevice,
      legacyEnvelope,
      encryptionWarning: warning,
      ...(supabaseUrl ? { supabaseUrl } : {}),
    });
    configureIpc(created);
    setWebShell(true);
    // Les actions de session vivent dans les Réglages de l'UI partagée
    // (section Session) plutôt que dans une barre flottante de la coquille.
    setWebShellActions({ onLock, onSignOut, onRemoveDevice, onApprovePairing });
    return created;
  });
  // Préférences synchronisées : tenter le pull LWW avant de monter l'UI
  // bureau, pour appliquer thème/couleur immédiatement, sans rechargement.
  // Échec, hors ligne ou lenteur = on continue sans bloquer (timeout) ;
  // l'échange en arrière-plan finira ou sera retenté au prochain lancement.
  const [preferencesReady, setPreferencesReady] = useState(false);
  const preferencesStartedRef = useRef(false);
  useEffect(() => {
    if (preferencesStartedRef.current) return;
    preferencesStartedRef.current = true;
    let cancelled = false;
    const timeout = new Promise<void>((resolve) => {
      setTimeout(resolve, 4000);
    });
    void Promise.race([
      ipc.syncPreferencesSync().then(
        () => undefined,
        () => undefined,
      ),
      timeout,
    ]).then(() => {
      if (!cancelled) setPreferencesReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [ipc]);
  useEffect(
    () => () => {
      configureIpc(null);
      setWebShell(false);
      setWebShellActions(null);
      resetAppStore();
    },
    [],
  );
  return (
    <>
      {children}
      {preferencesReady ? <DesktopApp /> : <p className="loading-state">Chargement…</p>}
    </>
  );
}

/**
 * Machine à états de la PWA (nouveau modèle, plus de phrase de passe) :
 * session → résolution de l'appareil (key-flows.ts) →
 * premier appareil (création auto + phrase de secours une fois) /
 * appareil connu (clé locale, entrée directe) /
 * nouvel appareil (appairage QR + code, repli secours) /
 * transition legacy (phrase de passe une dernière fois) /
 * déverrouillé. Verrouiller = confidentialité (mémoire effacée, clé
 * conservée, redéverrouillage sans secret) ; retirer l'appareil et se
 * déconnecter suppriment la clé locale.
 */
export function App() {
  const [state, setState] = useState<AppState>({ status: "loading" });
  const [approveOpen, setApproveOpen] = useState(false);
  const [privacyBusy, setPrivacyBusy] = useState(false);
  const [privacyError, setPrivacyError] = useState<string | null>(null);
  const [legacyRetryBusy, setLegacyRetryBusy] = useState(false);
  // Dernier compte connu : permet de supprimer sa clé d'appareil lors
  // d'une déconnexion déclenchée hors de cette page (événement SIGNED_OUT).
  const currentUserIdRef = useRef<string | null>(null);
  // Avertissement de déconnexion à montrer après SIGNED_OUT, sans que
  // l'événement ne l'écrase par l'écran de connexion.
  const signOutWarningRef = useRef<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const currentUserId = userIdOf(state);
  const deps = useMemo<KeyFlowDeps | null>(() => {
    if (!supabase || !currentUserId) return null;
    return {
      supabase,
      userId: currentUserId,
      deviceKeys,
      pairing: createPairingClient({ supabase, userId: currentUserId }),
    };
  }, [currentUserId]);

  const depsFor = useCallback((userId: string): KeyFlowDeps | null => {
    if (!supabase) return null;
    return {
      supabase,
      userId,
      deviceKeys,
      pairing: createPairingClient({ supabase, userId }),
    };
  }, []);

  const resolveSession = useCallback(
    async (session: Session | null) => {
      if (!supabase) return;
      if (!session) {
        const warning = signOutWarningRef.current;
        signOutWarningRef.current = null;
        currentUserIdRef.current = null;
        setApproveOpen(false);
        setState(warning ? { status: "error", message: warning } : { status: "signed-out" });
        return;
      }
      const userId = session.user.id;
      currentUserIdRef.current = userId;
      const flowDeps = depsFor(userId);
      if (!flowDeps) return;
      try {
        const resolution = await resolveDevice(flowDeps);
        switch (resolution.kind) {
          case "first-device":
            setState({ status: "first-device", userId });
            break;
          case "ready":
            setState({
              status: "unlocked",
              userId,
              record: resolution.record,
              dataKey: resolution.dataKey,
              storedOnDevice: true,
              warning: resolution.legacyEnvelope
                ? "L'ancienne enveloppe phrase de passe est encore sur le serveur. " +
                  "Réessayez sa suppression ci-dessous."
                : null,
              legacyEnvelope: resolution.legacyEnvelope,
            });
            break;
          case "pairing-required":
            setState({
              status: "pairing-required",
              userId,
              record: resolution.record,
              showRecovery: false,
            });
            break;
          case "legacy-transition":
            setState({
              status: "legacy-transition",
              userId,
              record: resolution.record,
              showRecovery: false,
            });
            break;
        }
      } catch (caught) {
        setState({
          status: "error",
          message: caught instanceof Error ? caught.message : "Lecture des clés impossible.",
        });
      }
    },
    [depsFor],
  );

  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;
    void supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) void resolveSession(data.session);
    });
    const { data: subscription } = supabase.auth.onAuthStateChange((event, session) => {
      // SIGNED_IN / SIGNED_OUT : re-résoudre. TOKEN_REFRESHED et
      // INITIAL_SESSION ne doivent pas reverrouiller une session ouverte.
      if (event === "SIGNED_IN") {
        void resolveSession(session);
      } else if (event === "SIGNED_OUT") {
        // Déconnexion = suppression de la clé d'appareil du compte, même si
        // elle vient d'un autre onglet : sinon le seul mot de passe du
        // compte sur ce navigateur partagé suffirait à relire les données.
        const userId = currentUserIdRef.current;
        void (async () => {
          if (userId) await deviceKeys.forget(userId).catch(() => undefined);
          await resolveSession(null);
        })();
      }
    });
    return () => {
      cancelled = true;
      subscription.subscription.unsubscribe();
    };
  }, [resolveSession]);

  const handleUnlocked = useCallback((userId: string, result: UnlockResult) => {
    setState({
      status: "unlocked",
      userId,
      record: result.record,
      dataKey: result.dataKey,
      storedOnDevice: result.storedOnDevice,
      warning: result.warning,
      legacyEnvelope: result.legacyEnvelope,
    });
  }, []);

  // Verrouillage de confidentialité : démonter l'UI déverrouillée et
  // oublier la clé en mémoire, sans toucher à la clé de l'appareil.
  const handleLock = useCallback(() => {
    const current = stateRef.current;
    if (current.status !== "unlocked") return;
    setApproveOpen(false);
    setPrivacyError(null);
    setState({ status: "privacy-locked", userId: current.userId, record: current.record });
  }, []);

  const handlePrivacyUnlock = useCallback(async () => {
    const current = stateRef.current;
    if (current.status !== "privacy-locked") return;
    const flowDeps = depsFor(current.userId);
    if (!flowDeps) return;
    setPrivacyBusy(true);
    setPrivacyError(null);
    try {
      // Redéverrouillage sans secret, depuis la clé de l'appareil.
      const restored = await deviceKeys
        .restore({ userId: current.userId, record: current.record })
        .catch(() => null);
      if (restored) {
        setState({
          status: "unlocked",
          userId: current.userId,
          record: current.record,
          dataKey: restored,
          storedOnDevice: true,
          warning: null,
          legacyEnvelope: hasPassphraseWrap(current.record),
        });
        return;
      }
      // Clé locale disparue ou invalidée entre-temps : re-résoudre
      // (appairage ou transition) plutôt que rester enfermé.
      const resolution = await resolveDevice(flowDeps);
      if (resolution.kind === "ready") {
        setState({
          status: "unlocked",
          userId: current.userId,
          record: resolution.record,
          dataKey: resolution.dataKey,
          storedOnDevice: true,
          warning: null,
          legacyEnvelope: resolution.legacyEnvelope,
        });
      } else if (resolution.kind === "first-device") {
        setState({ status: "first-device", userId: current.userId });
      } else if (resolution.kind === "pairing-required") {
        setState({
          status: "pairing-required",
          userId: current.userId,
          record: resolution.record,
          showRecovery: false,
        });
      } else {
        setState({
          status: "legacy-transition",
          userId: current.userId,
          record: resolution.record,
          showRecovery: false,
        });
      }
    } catch (caught) {
      setPrivacyError(caught instanceof Error ? caught.message : "Déverrouillage impossible.");
    } finally {
      setPrivacyBusy(false);
    }
  }, [depsFor]);

  const handleSignOut = useCallback(async () => {
    if (!supabase) return;
    const client = supabase;
    const userId = userIdOf(stateRef.current) ?? currentUserIdRef.current;
    setApproveOpen(false);
    setState({ status: "loading" });
    if (!userId) {
      await client.auth.signOut();
      setState({ status: "signed-out" });
      return;
    }
    const flowDeps = depsFor(userId);
    if (!flowDeps) return;
    // Déconnexion = suppression de la clé locale (ordinateur partagé, voir
    // key-flows.ts), puis fermeture de session. Un échec de suppression est
    // signalé explicitement plutôt que masqué.
    const { warning } = await signOutAndForgetDevice(flowDeps, async () => {
      await client.auth.signOut();
    });
    signOutWarningRef.current = warning;
    currentUserIdRef.current = null;
    setState(warning ? { status: "error", message: warning } : { status: "signed-out" });
  }, [depsFor]);

  // L'écran Réglages a déjà demandé confirmation avec l'avertissement
  // (seul appareil + phrase de secours perdue = données illisibles) avant
  // d'appeler cette action : pas de seconde confirmation ici.
  const handleRemoveDevice = useCallback(async () => {
    const current = stateRef.current;
    if (current.status !== "unlocked") return;
    const flowDeps = depsFor(current.userId);
    if (!flowDeps) return;
    try {
      await removeThisDevice(flowDeps);
      setApproveOpen(false);
      // Retour par appairage (modèle actuel) ou, si l'enveloppe legacy est
      // encore là, par la transition. La session du compte reste ouverte.
      setState(
        hasPassphraseWrap(current.record)
          ? {
              status: "legacy-transition",
              userId: current.userId,
              record: current.record,
              showRecovery: false,
            }
          : {
              status: "pairing-required",
              userId: current.userId,
              record: current.record,
              showRecovery: false,
            },
      );
    } catch (caught) {
      setState({
        ...current,
        warning:
          caught instanceof Error
            ? `Retrait impossible : ${caught.message}`
            : "Retrait impossible.",
      });
    }
  }, [depsFor]);

  const handleLegacyRetry = useCallback(async () => {
    const current = stateRef.current;
    if (current.status !== "unlocked" || !current.legacyEnvelope) return;
    const flowDeps = depsFor(current.userId);
    if (!flowDeps) return;
    setLegacyRetryBusy(true);
    try {
      const result = await retryRemovePassphraseEnvelope(flowDeps, current.record);
      setState({
        status: "unlocked",
        userId: current.userId,
        record: result.record,
        dataKey: result.dataKey,
        storedOnDevice: result.storedOnDevice,
        warning: result.warning,
        legacyEnvelope: false,
      });
    } catch (caught) {
      setState({
        ...current,
        warning:
          caught instanceof Error
            ? `Suppression toujours impossible : ${caught.message} Réessayez plus tard, vos données restent accessibles sur cet appareil.`
            : "Suppression toujours impossible. Réessayez plus tard.",
      });
    } finally {
      setLegacyRetryBusy(false);
    }
  }, [depsFor]);

  if (supabase && state.status === "unlocked" && deps) {
    return (
      <UnlockedShell
        // Remonter la coquille si le statut d'appareil change (réessai de
        // transition, stockage retrouvé) pour réémettre un IPC à jour.
        key={`${state.userId}-${state.storedOnDevice}-${state.legacyEnvelope}`}
        client={supabase}
        userId={state.userId}
        dataKey={state.dataKey}
        storedOnDevice={state.storedOnDevice}
        legacyEnvelope={state.legacyEnvelope}
        warning={state.warning}
        onLock={handleLock}
        onSignOut={() => void handleSignOut()}
        onRemoveDevice={() => void handleRemoveDevice()}
        onApprovePairing={() => setApproveOpen(true)}
      >
        {state.warning && (
          <div className="shell-banner" role="alert">
            <p>{state.warning}</p>
            {state.legacyEnvelope && (
              <button
                type="button"
                className="button button-secondary"
                disabled={legacyRetryBusy}
                onClick={() => void handleLegacyRetry()}
              >
                {legacyRetryBusy ? "Suppression…" : "Réessayer la suppression"}
              </button>
            )}
            <button
              type="button"
              className="button button-ghost"
              onClick={() =>
                setState((current) =>
                  current.status === "unlocked" ? { ...current, warning: null } : current,
                )
              }
            >
              Masquer
            </button>
          </div>
        )}
        {approveOpen && (
          <ApprovePairing deps={deps} record={state.record} onClose={() => setApproveOpen(false)} />
        )}
      </UnlockedShell>
    );
  }

  const showSignOut =
    state.status === "first-device" ||
    state.status === "pairing-required" ||
    state.status === "legacy-transition";

  return (
    <div className="app">
      <header className="app-header">
        <h1 className="app-title">
          Dayali<span className="accent">Compagnon</span>
        </h1>
        {showSignOut && (
          <div className="header-actions">
            <button
              type="button"
              className="button button-ghost"
              onClick={() => void handleSignOut()}
            >
              Se déconnecter
            </button>
          </div>
        )}
      </header>

      <main>
        {!isSupabaseConfigured || !supabase ? (
          <section className="card">
            <h2>Configuration manquante</h2>
            <p>
              Les variables <code>VITE_SUPABASE_URL</code> et{" "}
              <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> ne sont pas définies. Copiez{" "}
              <code>companion/.env.example</code> en <code>companion/.env</code> puis relancez le
              build.
            </p>
          </section>
        ) : state.status === "loading" ? (
          <p className="loading-state">Chargement…</p>
        ) : state.status === "signed-out" ? (
          <AuthScreens supabase={supabase} />
        ) : state.status === "first-device" && deps ? (
          <FirstDevice deps={deps} onUnlocked={(result) => handleUnlocked(state.userId, result)} />
        ) : state.status === "pairing-required" && deps ? (
          state.showRecovery ? (
            <Recovery
              deps={deps}
              record={state.record}
              onUnlocked={(result) => handleUnlocked(state.userId, result)}
              onBack={() => setState({ ...state, showRecovery: false })}
            />
          ) : (
            <PairingRequest
              deps={deps}
              record={state.record}
              onUnlocked={(result) => handleUnlocked(state.userId, result)}
              onUseRecovery={() => setState({ ...state, showRecovery: true })}
            />
          )
        ) : state.status === "legacy-transition" && deps ? (
          state.showRecovery ? (
            <Recovery
              deps={deps}
              record={state.record}
              onUnlocked={(result) => handleUnlocked(state.userId, result)}
              onBack={() => setState({ ...state, showRecovery: false })}
            />
          ) : (
            <LegacyTransition
              deps={deps}
              record={state.record}
              onUnlocked={(result) => handleUnlocked(state.userId, result)}
              onUseRecovery={() => setState({ ...state, showRecovery: true })}
            />
          )
        ) : state.status === "privacy-locked" ? (
          <PrivacyLock
            busy={privacyBusy}
            error={privacyError}
            onUnlock={() => void handlePrivacyUnlock()}
            onSignOut={() => void handleSignOut()}
          />
        ) : state.status === "error" ? (
          <section className="card">
            <div className="form-error" role="alert">
              {state.message}
            </div>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => window.location.reload()}
            >
              Recharger
            </button>
          </section>
        ) : null}
      </main>
    </div>
  );
}
