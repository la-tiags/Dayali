import type { SupabaseClient } from "@supabase/supabase-js";
import { type FormEvent, useState } from "react";
import {
  type KeyRecord,
  recoveryEntropyFromPhrase,
  rewrapWithPassphrase,
  unwrapWithPassphrase,
  unwrapWithRecovery,
  WrongSecretError,
} from "../lib/crypto";
import { updatePassphraseWrap } from "../lib/keys";

interface UnlockProps {
  supabase: SupabaseClient;
  userId: string;
  record: KeyRecord;
  onUnlocked: (dataKey: Uint8Array) => void;
}

/**
 * Déverrouillage de la clé de données, gardée ensuite en mémoire seulement
 * (pas d'IndexedDB dans cette tranche). Chemin principal : phrase de passe.
 * Chemin de secours : phrase de 12 mots, suivi d'une proposition de nouvelle
 * phrase de passe (ré-enveloppement, l'enveloppe de secours ne change pas).
 */
export function Unlock({ supabase, userId, record, onUnlocked }: UnlockProps) {
  const [mode, setMode] = useState<"passphrase" | "recovery" | "new-passphrase">("passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [recoveryPhrase, setRecoveryPhrase] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [confirmNewPassphrase, setConfirmNewPassphrase] = useState("");
  const [recoveredKey, setRecoveredKey] = useState<Uint8Array | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handlePassphraseSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const dataKey = await unwrapWithPassphrase(record, passphrase);
      setPassphrase("");
      onUnlocked(dataKey);
    } catch (caught) {
      setError(
        caught instanceof WrongSecretError
          ? "Phrase de passe incorrecte."
          : "Déverrouillage impossible.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRecoverySubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const entropy = recoveryEntropyFromPhrase(recoveryPhrase);
      const dataKey = await unwrapWithRecovery(record, entropy);
      setRecoveryPhrase("");
      setRecoveredKey(dataKey);
      setMode("new-passphrase");
    } catch (caught) {
      setError(
        caught instanceof WrongSecretError
          ? "Cette phrase de secours ne correspond pas à ce compte."
          : caught instanceof Error
            ? caught.message
            : "Déverrouillage impossible.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleNewPassphraseSubmit(event: FormEvent) {
    event.preventDefault();
    if (!recoveredKey) return;
    setError(null);
    if (newPassphrase.length < 10) {
      setError("Phrase de passe trop courte : 10 caractères minimum.");
      return;
    }
    if (newPassphrase !== confirmNewPassphrase) {
      setError("Les deux phrases de passe ne correspondent pas.");
      return;
    }
    setBusy(true);
    try {
      const updated = await rewrapWithPassphrase(record, recoveredKey, newPassphrase);
      await updatePassphraseWrap(supabase, userId, updated);
      onUnlocked(recoveredKey);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Mise à jour impossible.");
    } finally {
      setBusy(false);
    }
  }

  if (mode === "new-passphrase" && recoveredKey) {
    return (
      <section className="card" aria-labelledby="new-passphrase-title">
        <h2 id="new-passphrase-title">Nouvelle phrase de passe</h2>
        <p>
          Vos données sont déverrouillées. Choisissez une nouvelle phrase de passe pour les
          verrouiller à nouveau — votre phrase de secours reste valable.
        </p>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <form onSubmit={handleNewPassphraseSubmit}>
          <label className="field">
            <span className="field-label">Nouvelle phrase de passe</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              required
              minLength={10}
              value={newPassphrase}
              onChange={(event) => setNewPassphrase(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Confirmer</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              required
              value={confirmNewPassphrase}
              onChange={(event) => setConfirmNewPassphrase(event.target.value)}
            />
          </label>
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? "Un instant…" : "Enregistrer et continuer"}
          </button>
        </form>
        <p className="switch-line">
          <button type="button" className="link-button" onClick={() => onUnlocked(recoveredKey)}>
            Plus tard
          </button>
        </p>
      </section>
    );
  }

  if (mode === "recovery") {
    return (
      <section className="card" aria-labelledby="recovery-unlock-title">
        <h2 id="recovery-unlock-title">Phrase de secours</h2>
        <p>Saisissez vos 12 mots, dans l'ordre, séparés par des espaces.</p>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <form onSubmit={handleRecoverySubmit}>
          <label className="field">
            <span className="field-label">Vos 12 mots</span>
            <textarea
              className="textarea"
              rows={3}
              autoComplete="off"
              autoCapitalize="none"
              required
              value={recoveryPhrase}
              onChange={(event) => setRecoveryPhrase(event.target.value)}
            />
          </label>
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? "Déverrouillage…" : "Déverrouiller avec la phrase de secours"}
          </button>
        </form>
        <p className="switch-line">
          <button type="button" className="link-button" onClick={() => setMode("passphrase")}>
            Retour à la phrase de passe
          </button>
        </p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="unlock-title">
      <h2 id="unlock-title">Déverrouiller vos données</h2>
      <p>
        Votre session est ouverte. Saisissez votre phrase de passe de chiffrement pour déchiffrer
        vos rappels sur cet appareil.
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
            autoComplete="current-password"
            required
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
        </label>
        <button className="button button-primary" type="submit" disabled={busy}>
          {busy ? "Déverrouillage…" : "Déverrouiller"}
        </button>
      </form>
      <p className="switch-line">
        Phrase de passe oubliée ?{" "}
        <button type="button" className="link-button" onClick={() => setMode("recovery")}>
          Utiliser la phrase de secours
        </button>
      </p>
    </section>
  );
}
