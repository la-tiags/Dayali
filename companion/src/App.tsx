import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useRef, useState } from "react";
import { App as DesktopApp } from "@/app/App";
import { setWebShell, setWebShellActions } from "@/lib/capabilities";
import { configureIpc } from "@/lib/ipc";
import { resetAppStore } from "@/stores/app.store";
import { AuthScreens } from "./features/AuthScreens";
import { KeySetup } from "./features/KeySetup";
import { Unlock } from "./features/Unlock";
import type { KeyRecord } from "./lib/crypto";
import { deviceKeys } from "./lib/device-key";
import { fetchKeyRecord } from "./lib/keys";
import { isSupabaseConfigured, supabase, supabaseUrl } from "./lib/supabase";
import { createWebIpc } from "./lib/web-ipc";

type AppState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "key-setup"; userId: string }
  | { status: "locked"; userId: string; record: KeyRecord }
  | { status: "unlocked"; userId: string; dataKey: CryptoKey; rememberedOnDevice: boolean }
  | { status: "error"; message: string };

/**
 * Session déverrouillée : l'interface bureau partagée (`src/`) montée telle
 * quelle, adossée à l'IPC web. La clé de données (`CryptoKey` non
 * extractible) vit dans la closure de cet IPC ; si l'utilisateur a coché
 * l'opt-in « Rester déverrouillé », elle vit aussi dans IndexedDB
 * (device-key.ts, §12.11). Au démontage (verrouillage, déconnexion), l'IPC
 * est retiré, la capacité web éteinte, le store bureau vidé et l'entrée
 * IndexedDB supprimée — aucun rappel déchiffré ne survit au verrouillage.
 */
function UnlockedShell({
  client,
  userId,
  dataKey,
  rememberedOnDevice,
  onLock,
  onSignOut,
}: {
  client: SupabaseClient;
  userId: string;
  dataKey: CryptoKey;
  rememberedOnDevice: boolean;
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
        rememberedOnDevice,
        ...(supabaseUrl ? { supabaseUrl } : {}),
      }),
    );
    setWebShell(true);
    // Verrouiller / se déconnecter vivent dans les Réglages de l'UI partagée
    // (section Session) plutôt que dans une barre flottante de la coquille.
    setWebShellActions({ onLock, onSignOut });
    return null;
  });
  useEffect(
    () => () => {
      configureIpc(null);
      setWebShell(false);
      setWebShellActions(null);
      resetAppStore();
    },
    [],
  );
  return <DesktopApp />;
}

/**
 * Machine à états de la PWA :
 * session → (pas de clés ? configuration : clé d'appareil opt-in valide ?
 * déverrouillé direct : verrouillé) → déverrouillé.
 * Sans opt-in, la clé ne vit qu'en mémoire de la page et la phrase de
 * passe est redemandée à chaque chargement (comportement strict
 * historique). Verrouiller ou se déconnecter supprime aussi l'éventuelle
 * clé mémorisée dans IndexedDB. L'interface bureau partagée prend le
 * relais une fois déverrouillé (voir UnlockedShell).
 */
export function App() {
  const [state, setState] = useState<AppState>({ status: "loading" });
  // Dernier compte connu : permet de supprimer sa clé d'appareil lors
  // d'une déconnexion déclenchée hors de cette page (événement SIGNED_OUT).
  const currentUserIdRef = useRef<string | null>(null);
  // Erreur de suppression de clé d'appareil à montrer après déconnexion,
  // sans que l'événement SIGNED_OUT ne l'écrase par l'écran de connexion.
  const signOutForgetErrorRef = useRef<string | null>(null);

  const resolveSession = useCallback(async (session: Session | null) => {
    if (!supabase) return;
    if (!session) {
      const forgetError = signOutForgetErrorRef.current;
      signOutForgetErrorRef.current = null;
      currentUserIdRef.current = null;
      setState(forgetError ? { status: "error", message: forgetError } : { status: "signed-out" });
      return;
    }
    const userId = session.user.id;
    currentUserIdRef.current = userId;
    try {
      const record = await fetchKeyRecord(supabase, userId);
      if (!record) {
        // Clés disparues côté serveur : toute clé d'appareil est périmée.
        await deviceKeys.forget(userId).catch(() => undefined);
        setState({ status: "key-setup", userId });
        return;
      }
      // Opt-in « rester déverrouillé » : restauration seulement si l'entrée
      // appartient à ce compte et correspond aux enveloppes courantes
      // (device-key.ts invalide et supprime sinon). IndexedDB
      // indisponible/corrompue = écran verrouillé, jamais d'erreur bloquante.
      const restored = await deviceKeys.restore({ userId, record }).catch(() => null);
      setState(
        restored
          ? { status: "unlocked", userId, dataKey: restored, rememberedOnDevice: true }
          : { status: "locked", userId, record },
      );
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
      if (event === "SIGNED_IN") {
        void resolveSession(session);
      } else if (event === "SIGNED_OUT") {
        // Déconnexion = suppression de la clé d'appareil du compte, même
        // si elle vient d'un autre onglet. Best effort ici : le chemin
        // explicite (handleSignOut) signale un échec à l'utilisateur.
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

  async function handleSignOut() {
    if (!supabase) return;
    const userId =
      state.status === "key-setup" || state.status === "locked" || state.status === "unlocked"
        ? state.userId
        : currentUserIdRef.current;
    // Démonter d'abord l'UI déverrouillée, puis supprimer la clé
    // d'appareil, puis fermer la session. Un échec de suppression est
    // signalé explicitement plutôt que masqué.
    setState({ status: "loading" });
    let forgetError: string | null = null;
    if (userId) {
      try {
        await deviceKeys.forget(userId);
      } catch {
        forgetError =
          "Session fermée, mais la clé « rester déverrouillé » n'a pas pu être supprimée " +
          "de cet appareil. Effacez les données du site dans le navigateur avant de prêter " +
          "cet appareil.";
        signOutForgetErrorRef.current = forgetError;
      }
    }
    await supabase.auth.signOut();
    currentUserIdRef.current = null;
    setState(forgetError ? { status: "error", message: forgetError } : { status: "signed-out" });
  }

  function handleLock() {
    if (state.status !== "unlocked" || !supabase) return;
    const { userId } = state;
    const client = supabase;
    // Démonter l'UI déverrouillée immédiatement, puis supprimer la clé
    // d'appareil : verrouiller révoque l'opt-in sur cet appareil.
    setState({ status: "loading" });
    void (async () => {
      try {
        await deviceKeys.forget(userId);
      } catch {
        setState({
          status: "error",
          message:
            "Verrouillé sur cet écran, mais la clé « rester déverrouillé » n'a pas pu être " +
            "supprimée de cet appareil. Effacez les données du site dans le navigateur " +
            "avant de prêter cet appareil.",
        });
        return;
      }
      try {
        const record = await fetchKeyRecord(client, userId);
        setState(record ? { status: "locked", userId, record } : { status: "key-setup", userId });
      } catch (caught) {
        setState({
          status: "error",
          message: caught instanceof Error ? caught.message : "Verrouillage impossible.",
        });
      }
    })();
  }

  if (supabase && state.status === "unlocked") {
    return (
      <UnlockedShell
        client={supabase}
        userId={state.userId}
        dataKey={state.dataKey}
        rememberedOnDevice={state.rememberedOnDevice}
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
            onDone={(dataKey, rememberedOnDevice) =>
              setState({ status: "unlocked", userId: state.userId, dataKey, rememberedOnDevice })
            }
          />
        ) : state.status === "locked" ? (
          <Unlock
            supabase={supabase}
            userId={state.userId}
            record={state.record}
            onUnlocked={(dataKey, rememberedOnDevice) =>
              setState({ status: "unlocked", userId: state.userId, dataKey, rememberedOnDevice })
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
