import type { SupabaseClient } from "@supabase/supabase-js";
import { type FormEvent, useState } from "react";
import {
  createKeyRecord,
  generateDataKey,
  generateRecoveryPhrase,
  type KeyRecord,
} from "../lib/crypto";
import { deviceKeys } from "../lib/device-key";
import { insertKeyRecord } from "../lib/keys";
import { RememberDeviceCheckbox } from "./RememberDeviceCheckbox";

interface KeySetupProps {
  supabase: SupabaseClient;
  userId: string;
  /** Appelé une fois la phrase de secours confirmée, avec la clé déverrouillée. */
  onDone: (dataKey: CryptoKey, rememberedOnDevice: boolean) => void;
}

const MIN_PASSPHRASE_LENGTH = 10;

/**
 * Configuration du chiffrement à l'inscription (première session sans
 * enregistrement de clés) : choix de la phrase de passe, génération de la
 * clé de données et de la phrase de secours, enveloppes stockées dans
 * `user_keys`, phrase de secours affichée une seule fois avec confirmation.
 * La case opt-in « Rester déverrouillé sur cet appareil » (décochée par
 * défaut, §12.11) est proposée à l'étape phrase de secours.
 */
export function KeySetup({ supabase, userId, onDone }: KeySetupProps) {
  const [step, setStep] = useState<"passphrase" | "recovery">("passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [recoveryPhrase, setRecoveryPhrase] = useState<string | null>(null);
  const [pendingDataKey, setPendingDataKey] = useState<Uint8Array | null>(null);
  const [pendingRecord, setPendingRecord] = useState<KeyRecord | null>(null);
  const [rememberOnDevice, setRememberOnDevice] = useState(false);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function handlePassphraseSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
      setError(`Phrase de passe trop courte : ${MIN_PASSPHRASE_LENGTH} caractères minimum.`);
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setError("Les deux phrases de passe ne correspondent pas.");
      return;
    }

    setBusy(true);
    try {
      const dataKey = generateDataKey();
      const recovery = generateRecoveryPhrase();
      const record = await createKeyRecord(dataKey, passphrase, recovery.entropy);
      await insertKeyRecord(supabase, userId, record);
      // La phrase de secours n'est affichée qu'après l'enregistrement réussi :
      // si l'insertion échoue, rien n'a été montré ni perdu.
      setPendingDataKey(dataKey);
      setPendingRecord(record);
      setRecoveryPhrase(recovery.phrase);
      setPassphrase("");
      setConfirmPassphrase("");
      setStep("recovery");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Configuration impossible.");
    } finally {
      setBusy(false);
    }
  }

  async function handleContinue() {
    if (!pendingDataKey || !pendingRecord) return;
    setError(null);
    setBusy(true);
    try {
      const dataKey = await deviceKeys.finishUnlock({
        userId,
        record: pendingRecord,
        rawDataKey: pendingDataKey,
        remember: rememberOnDevice,
      });
      pendingDataKey.fill(0);
      setPendingDataKey(null);
      onDone(dataKey, rememberOnDevice);
    } catch (caught) {
      // Les clés sont déjà enregistrées côté serveur : l'utilisateur peut
      // décocher la case et continuer sans mémoriser la clé sur l'appareil.
      setError(
        caught instanceof Error
          ? `${caught.message} Décochez « Rester déverrouillé » puis continuez.`
          : "Impossible de rester déverrouillé sur cet appareil. Décochez la case puis continuez.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCopy() {
    if (!recoveryPhrase) return;
    try {
      await navigator.clipboard.writeText(recoveryPhrase);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (step === "recovery" && recoveryPhrase && pendingDataKey && pendingRecord) {
    return (
      <section className="card" aria-labelledby="recovery-title">
        <h2 id="recovery-title">Votre phrase de secours</h2>
        <p>
          Ces 12 mots sont le seul moyen de retrouver vos données si vous oubliez votre phrase de
          passe. Ils ne seront <strong>plus jamais affichés</strong>. Notez-les sur papier, dans
          l'ordre, et gardez-les en lieu sûr. Ne les partagez avec personne : quiconque les possède
          peut déchiffrer vos données.
        </p>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <ol className="recovery-words">
          {recoveryPhrase.split(" ").map((word, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: liste statique de mots, l'ordre est l'identité
            <li key={`${index}-${word}`}>{word}</li>
          ))}
        </ol>
        <button type="button" className="button button-secondary" onClick={handleCopy}>
          {copied ? "Phrase copiée" : "Copier la phrase"}
        </button>
        <label className="checkbox-line">
          <input
            type="checkbox"
            checked={savedConfirmed}
            onChange={(event) => setSavedConfirmed(event.target.checked)}
          />
          <span>
            J'ai noté ma phrase de secours en lieu sûr. Je comprends qu'elle ne sera plus affichée.
          </span>
        </label>
        <RememberDeviceCheckbox
          checked={rememberOnDevice}
          onChange={setRememberOnDevice}
          disabled={busy}
        />
        <button
          type="button"
          className="button button-primary"
          disabled={!savedConfirmed || busy}
          onClick={() => void handleContinue()}
        >
          {busy ? "Un instant…" : "Continuer"}
        </button>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="key-setup-title">
      <h2 id="key-setup-title">Votre phrase de passe de chiffrement</h2>
      <p>
        Vos données sont chiffrées de bout en bout avec une clé propre à votre compte, générée sur
        cet appareil. Votre phrase de passe la verrouille : elle ne quitte jamais votre appareil, et
        sans elle (ni la phrase de secours de l'étape suivante), personne — pas même l'opérateur du
        service — ne peut lire vos données.
      </p>

      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={handlePassphraseSubmit}>
        <label className="field">
          <span className="field-label">Phrase de passe de chiffrement</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSPHRASE_LENGTH}
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
          <span className="field-hint">
            Différente du mot de passe du compte. Une phrase longue et mémorable vaut mieux qu'un
            mot de passe compliqué.
          </span>
        </label>
        <label className="field">
          <span className="field-label">Confirmer la phrase de passe</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            required
            value={confirmPassphrase}
            onChange={(event) => setConfirmPassphrase(event.target.value)}
          />
        </label>
        <button className="button button-primary" type="submit" disabled={busy}>
          {busy ? "Activation du chiffrement…" : "Activer le chiffrement"}
        </button>
      </form>
    </section>
  );
}
