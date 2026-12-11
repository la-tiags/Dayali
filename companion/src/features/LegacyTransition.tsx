import { type FormEvent, useId, useState } from "react";
import type { KeyRecord } from "../lib/crypto";
import { type KeyFlowDeps, transitionLegacy, type UnlockResult } from "../lib/key-flows";

/**
 * Transition depuis l'ancien modèle : explication, phrase de passe une
 * dernière fois, clé stockée sur cet appareil, enveloppe phrase de passe
 * supprimée du serveur. Si la suppression échoue, l'utilisateur entre quand
 * même (avertissement + réessai dans les réglages) : jamais d'enfermement.
 * Repli si la phrase est oubliée : phrase de secours.
 */
export function LegacyTransition({
  deps,
  record,
  onUnlocked,
  onUseRecovery,
}: {
  deps: KeyFlowDeps;
  record: KeyRecord;
  onUnlocked: (result: UnlockResult) => void;
  onUseRecovery: () => void;
}) {
  const passphraseId = useId();
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const result = await transitionLegacy(deps, record, passphrase);
      setPassphrase("");
      onUnlocked(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Transition impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="legacy-transition-title">
      <h2 id="legacy-transition-title">Plus de phrase de passe</h2>
      <p>
        Dayali change de modèle : votre clé de chiffrement vivra sur vos appareils appairés, plus
        derrière une phrase de passe. Saisissez-la <strong>une dernière fois</strong> : la clé sera
        stockée sur cet appareil et l'enveloppe phrase de passe sera supprimée du serveur. Ensuite,
        cet appareil s'ouvrira sans secret, et les nouveaux appareils seront appairés depuis
        celui-ci. Votre phrase de secours de 12 mots reste valable comme filet.
      </p>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <form onSubmit={(event) => void handleSubmit(event)}>
        <label className="field" htmlFor={passphraseId}>
          <span className="field-label">Phrase de passe de chiffrement (dernière fois)</span>
          <input
            id={passphraseId}
            className="input"
            type="password"
            autoComplete="current-password"
            required
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
        </label>
        <button className="button button-primary" type="submit" disabled={busy}>
          {busy ? "Transition…" : "Stocker la clé sur cet appareil"}
        </button>
      </form>
      <p className="switch-line">
        Phrase de passe oubliée ?{" "}
        <button type="button" className="link-button" onClick={onUseRecovery}>
          Utiliser la phrase de secours
        </button>
      </p>
    </section>
  );
}
