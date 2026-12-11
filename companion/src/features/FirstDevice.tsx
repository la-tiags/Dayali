import { useEffect, useRef, useState } from "react";
import type { KeyRecord } from "../lib/crypto";
import {
  createFirstDeviceKeys,
  finishStoringDeviceKey,
  type KeyFlowDeps,
  type UnlockResult,
} from "../lib/key-flows";
import { RecoveryPhraseDisplay } from "./RecoveryPhraseDisplay";

/**
 * Premier appareil d'un compte sans clés : création automatique (aucune
 * phrase de passe à choisir), phrase de secours affichée une fois avec
 * confirmation, puis clé stockée sur cet appareil et entrée directe.
 */
export function FirstDevice({
  deps,
  onUnlocked,
}: {
  deps: KeyFlowDeps;
  onUnlocked: (result: UnlockResult) => void;
}) {
  const [pending, setPending] = useState<{
    record: KeyRecord;
    recoveryPhrase: string;
    rawDataKey: Uint8Array;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    // Création automatique, une seule fois même en double montage StrictMode.
    if (startedRef.current) return;
    startedRef.current = true;
    void (async () => {
      try {
        setPending(await createFirstDeviceKeys(deps));
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Création des clés impossible.");
      }
    })();
  }, [deps]);

  async function handleConfirm() {
    if (!pending) return;
    setBusy(true);
    try {
      const stored = await finishStoringDeviceKey(deps, pending.record, pending.rawDataKey);
      onUnlocked({ ...stored, record: pending.record, legacyEnvelope: false });
    } finally {
      setBusy(false);
    }
  }

  if (!pending) {
    return (
      <section className="card" aria-labelledby="first-device-title">
        <h2 id="first-device-title">Premier appareil</h2>
        {error ? (
          <>
            <div className="form-error" role="alert">
              {error}
            </div>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => window.location.reload()}
            >
              Recharger
            </button>
          </>
        ) : (
          <p aria-live="polite">
            Création de votre clé de chiffrement sur cet appareil… Vos données seront chiffrées de
            bout en bout : même l'opérateur du service ne pourra pas les lire. Il n'y a pas de
            phrase de passe : cet appareil, une fois appairé, est la clé.
          </p>
        )}
      </section>
    );
  }

  return (
    <RecoveryPhraseDisplay
      phrase={pending.recoveryPhrase}
      title="Votre phrase de secours"
      intro="Votre clé a été créée sur cet appareil. Ces 12 mots sont le seul moyen de retrouver vos données si vous perdez tous vos appareils appairés."
      confirmLabel="Continuer"
      busy={busy}
      error={error}
      onConfirm={() => void handleConfirm()}
    />
  );
}
