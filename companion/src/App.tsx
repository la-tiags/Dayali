import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useState } from "react";
import { App as DesktopApp } from "@/app/App";
import { setWebShell } from "@/lib/capabilities";
import { configureIpc } from "@/lib/ipc";
import { resetAppStore } from "@/stores/app.store";
import { AuthScreens } from "./features/AuthScreens";
import { KeySetup } from "./features/KeySetup";
import { Unlock } from "./features/Unlock";
import type { KeyRecord } from "./lib/crypto";
import { fetchKeyRecord } from "./lib/keys";
import { isSupabaseConfigured, supabase, supabaseUrl } from "./lib/supabase";
import { createWebIpc } from "./lib/web-ipc";

type AppState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "key-setup"; userId: string }
  | { status: "locked"; userId: string; record: KeyRecord }
  | { status: "unlocked"; userId: string; dataKey: Uint8Array }
  | { status: "error"; message: string };

/**
 * Session déverrouillée : l'interface bureau partagée (`src/`) montée telle
 * quelle, adossée à l'IPC web. La clé de données ne vit que dans la closure
 * de cet IPC ; au démontage (verrouillage, déconnexion), l'IPC est retiré,
 * la capacité web éteinte et le store bureau vidé — aucun rappel déchiffré
 * ne survit au verrouillage.
 */
function UnlockedShell({
  client,
  userId,
  dataKey,
  onLock,
  onSignOut,
}: {
  client: SupabaseClient;
  userId: string;
  dataKey: Uint8Array;
  onLock: () => void;
  onSignOut: () => void;
}) {
  // Configuré avant le premier rendu de l'UI bureau, dont le bootstrap
  // appelle getIpc() dès le montage.
  useState(() => {
    configureIpc(
      createWebIpc({
        supabase: client,
        userId,
        dataKey,
        ...(supabaseUrl ? { supabaseUrl } : {}),
      }),
    );
    setWebShell(true);
    return null;
  });
  useEffect(
    () => () => {
      configureIpc(null);
      setWebShell(false);
      resetAppStore();
    },
    [],
  );
  return (
    <>
      <DesktopApp />
      <div className="shell-bar">
        <button type="button" className="button button-ghost" onClick={onLock}>
          Verrouiller
        </button>
        <button type="button" className="button button-ghost" onClick={onSignOut}>
          Se déconnecter
        </button>
      </div>
    </>
  );
}

/**
 * Machine à états de la PWA :
 * session → (pas de clés ? configuration : verrouillé) → déverrouillé.
 * La clé de données déverrouillée ne vit qu'en mémoire de la page :
 * verrouiller ou se déconnecter la fait disparaître, et l'interface bureau
 * partagée prend alors le relais (voir UnlockedShell).
 */
export function App() {
  const [state, setState] = useState<AppState>({ status: "loading" });

  const resolveSession = useCallback(async (session: Session | null) => {
    if (!supabase) return;
    if (!session) {
      setState({ status: "signed-out" });
      return;
    }
    const userId = session.user.id;
    try {
      const record = await fetchKeyRecord(supabase, userId);
      setState(record ? { status: "locked", userId, record } : { status: "key-setup", userId });
    } catch (caught) {
      setState({
        status: "error",
        message: caught instanceof Error ? caught.message : "Lecture des clés impossible.",
      });
    }
  }, []);

  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;
    void supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) void resolveSession(data.session);
    });
    const { data: subscription } = supabase.auth.onAuthStateChange((event, session) => {
      // SIGNED_IN / SIGNED_OUT / USER_UPDATED : re-résoudre. TOKEN_REFRESHED
      // et INITIAL_SESSION ne doivent pas reverrouiller une session ouverte.
      if (event === "SIGNED_IN" || event === "SIGNED_OUT") {
        void resolveSession(session);
      }
    });
    return () => {
      cancelled = true;
      subscription.subscription.unsubscribe();
    };
  }, [resolveSession]);

  async function handleSignOut() {
    if (!supabase) return;
    await supabase.auth.signOut();
    setState({ status: "signed-out" });
  }

  function handleLock() {
    if (state.status !== "unlocked" || !supabase) return;
    const { userId } = state;
    setState({ status: "loading" });
    void fetchKeyRecord(supabase, userId).then(
      (record) =>
        setState(record ? { status: "locked", userId, record } : { status: "key-setup", userId }),
      (caught: unknown) =>
        setState({
          status: "error",
          message: caught instanceof Error ? caught.message : "Verrouillage impossible.",
        }),
    );
  }

  if (supabase && state.status === "unlocked") {
    return (
      <UnlockedShell
        client={supabase}
        userId={state.userId}
        dataKey={state.dataKey}
        onLock={handleLock}
        onSignOut={() => void handleSignOut()}
      />
    );
  }

  return (
    <div className="app">
      <header className="app-header">
        <h1 className="app-title">
          Dayali<span className="accent">Compagnon</span>
        </h1>
        {state.status === "locked" && (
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
        ) : state.status === "key-setup" ? (
          <KeySetup
            supabase={supabase}
            userId={state.userId}
            onDone={(dataKey) => setState({ status: "unlocked", userId: state.userId, dataKey })}
          />
        ) : state.status === "locked" ? (
          <Unlock
            supabase={supabase}
            userId={state.userId}
            record={state.record}
            onUnlocked={(dataKey) =>
              setState({ status: "unlocked", userId: state.userId, dataKey })
            }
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
