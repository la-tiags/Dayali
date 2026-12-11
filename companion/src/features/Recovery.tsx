import { type FormEvent, useId, useState } from "react";
import { hasPassphraseWrap, type KeyRecord } from "../lib/crypto";
import {
  type KeyFlowDeps,
  recoverWithPhrase,
  regenerateRecoveryPhrase,
  type StoredOrSessionOnly,
  type UnlockResult,
} from "../lib/key-flows";
import { RecoveryPhraseDisplay } from "./RecoveryPhraseDisplay";

/**
 * Récupération par la phrase de secours (12 mots) : la clé est déballée et
 * stockée sur cet appareil, puis une nouvelle phrase de secours est
 * proposée — l'ancienne a pu être vue ou copiée, la régénérer la rend
 * inutilisable. Refuser la régénération reste possible.
 */
export function Recovery({
  deps,
  record,
  onUnlocked,
  onBack,
}: {
  deps: KeyFlowDeps;
  record: KeyRecord;
  onUnlocked: (result: UnlockResult) => void;
  onBack: () => void;
}) {
  const phraseId = useId();
  const [step, setStep] = useState<"phrase" | "propose-regeneration" | "new-phrase">("phrase");
  const [phrase, setPhrase] = useState("");
  const [recovered, setRecovered] = useState<StoredOrSessionOnly | null>(null);
  const [regenerated, setRegenerated] = useState<{
    stored: StoredOrSessionOnly;
    record: KeyRecord;
    recoveryPhrase: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handlePhraseSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const stored = await recoverWithPhrase(deps, record, phrase);
      setPhrase("");
      if (!stored.storedOnDevice) {
        // Sans clé stockée localement, impossible de régénérer proprement :
        // entrer avec l'avertissement de session seule.
        onUnlocked({ ...stored, record, legacyEnvelope: hasPassphraseWrap(record) });
        return;
      }
      setRecovered(stored);
      setStep("propose-regeneration");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Récupération impossible.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRegenerate() {
    setError(null);
    setBusy(true);
    try {
      const result = await regenerateRecoveryPhrase(deps, record);
      setRegenerated({
        stored: result,
        record: result.record,
        recoveryPhrase: result.recoveryPhrase,
      });
      setStep("new-phrase");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? `${caught.message} Votre ancienne phrase de secours reste valable.`
          : "Régénération impossible. Votre ancienne phrase de secours reste valable.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (step === "new-phrase" && regenerated) {
    return (
      <RecoveryPhraseDisplay
        phrase={regenerated.recoveryPhrase}
        title="Votre nouvelle phrase de secours"
        intro="L'ancienne phrase ne fonctionne plus. Ces 12 mots sont désormais le seul filet si vous perdez tous vos appareils appairés. Les autres appareils devront être réappairés ou utiliser cette nouvelle phrase."
        confirmLabel="Continuer"
        busy={busy}
        error={regenerated.stored.warning}
        onConfirm={() =>
          onUnlocked({
            ...regenerated.stored,
            record: regenerated.record,
            legacyEnvelope: hasPassphraseWrap(regenerated.record),
          })
        }
      />
    );
  }

  if (step === "propose-regeneration" && recovered) {
    return (
      <section className="card" aria-labelledby="regenerate-title">
        <h2 id="regenerate-title">Nouvelle phrase de secours ?</h2>
        <p>
          Vos données sont déverrouillées et la clé est stockée sur cet appareil. Si votre phrase de
          secours a pu être vue, copiée ou partagée, régénérez-en une nouvelle : l'ancienne cessera
          de fonctionner. Les autres appareils devront alors être réappairés ou utiliser la nouvelle
          phrase.
        </p>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <button
          type="button"
          className="button button-primary"
          disabled={busy}
          onClick={() => void handleRegenerate()}
        >
          {busy ? "Un instant…" : "Régénérer ma phrase de secours"}
        </button>
        <p className="switch-line">
          <button
            type="button"
            className="link-button"
            disabled={busy}
            onClick={() =>
              onUnlocked({ ...recovered, record, legacyEnvelope: hasPassphraseWrap(record) })
            }
          >
            Garder ma phrase actuelle
          </button>
        </p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="recovery-title">
      <h2 id="recovery-title">Phrase de secours</h2>
      <p>
        Saisissez vos 12 mots, dans l'ordre, séparés par des espaces. La clé sera stockée sur cet
        appareil : vous n'aurez plus à les saisir ici.
      </p>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <form onSubmit={(event) => void handlePhraseSubmit(event)}>
        <label className="field" htmlFor={phraseId}>
          <span className="field-label">Vos 12 mots</span>
          <textarea
            id={phraseId}
            className="textarea"
            rows={3}
            autoComplete="off"
            autoCapitalize="none"
            required
            value={phrase}
            onChange={(event) => setPhrase(event.target.value)}
          />
        </label>
        <button className="button button-primary" type="submit" disabled={busy}>
          {busy ? "Déverrouillage…" : "Déverrouiller avec la phrase de secours"}
        </button>
      </form>
      <p className="switch-line">
        <button type="button" className="link-button" onClick={onBack}>
          Retour à l'appairage
        </button>
      </p>
    </section>
  );
}
