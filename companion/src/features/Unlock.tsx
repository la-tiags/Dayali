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
import { deviceKeys } from "../lib/device-key";
import { updatePassphraseWrap } from "../lib/keys";
import { RememberDeviceCheckbox } from "./RememberDeviceCheckbox";

interface UnlockProps {
  supabase: SupabaseClient;
  userId: string;
  record: KeyRecord;
  onUnlocked: (dataKey: CryptoKey, rememberedOnDevice: boolean) => void;
}

/**
 * Déverrouillage de la clé de données. Par défaut, la clé convertie en
 * `CryptoKey` non extractible ne vit qu'en mémoire ; la case opt-in
 * « Rester déverrouillé sur cet appareil » (décochée par défaut) la
 * mémorise dans IndexedDB (voir device-key.ts, §12.11). Chemin principal :
 * phrase de passe. Chemin de secours : phrase de 12 mots, suivi d'une
 * proposition de nouvelle phrase de passe (ré-enveloppement, l'enveloppe
 * de secours ne change pas) ; la clé d'appareil est alors réécrite avec
 * l'empreinte des nouvelles enveloppes, ou supprimée si la case est
 * décochée — jamais d'état périmé silencieux.
 */
export function Unlock({ supabase, userId, record, onUnlocked }: UnlockProps) {
  const [mode, setMode] = useState<"passphrase" | "recovery" | "new-passphrase">("passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [recoveryPhrase, setRecoveryPhrase] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [confirmNewPassphrase, setConfirmNewPassphrase] = useState("");
  const [recoveredKey, setRecoveredKey] = useState<Uint8Array | null>(null);
  const [rememberOnDevice, setRememberOnDevice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handlePassphraseSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const rawDataKey = await unwrapWithPassphrase(record, passphrase);
      setPassphrase("");
      const dataKey = await deviceKeys.finishUnlock({
        userId,
        record,
        rawDataKey,
        remember: rememberOnDevice,
      });
      rawDataKey.fill(0);
      onUnlocked(dataKey, rememberOnDevice);
    } catch (caught) {
      setError(
        caught instanceof WrongSecretError
          ? "Phrase de passe incorrecte."
          : caught instanceof Error
            ? caught.message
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
    let passphraseUpdated = false;
    try {
      const updated = await rewrapWithPassphrase(record, recoveredKey, newPassphrase);
      await updatePassphraseWrap(supabase, userId, updated);
      passphraseUpdated = true;
      const dataKey = await deviceKeys.finishUnlock({
        userId,
        record: updated,
        rawDataKey: recoveredKey,
        remember: rememberOnDevice,
      });
      recoveredKey.fill(0);
      setRecoveredKey(null);
      onUnlocked(dataKey, rememberOnDevice);
    } catch (caught) {
      setError(
        passphraseUpdated
          ? "Nouvelle phrase de passe enregistrée, mais impossible d'appliquer le choix " +
              "« rester déverrouillé » sur cet appareil. Décochez la case puis touchez " +
              "« Plus tard » pour continuer sans mémoriser la clé."
          : caught instanceof Error
            ? caught.message
            : "Mise à jour impossible.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSkipNewPassphrase() {
    if (!recoveredKey) return;
    setError(null);
    setBusy(true);
    try {
      const dataKey = await deviceKeys.finishUnlock({
        userId,
        record,
        rawDataKey: recoveredKey,
        remember: rememberOnDevice,
      });
      recoveredKey.fill(0);
      setRecoveredKey(null);
      onUnlocked(dataKey, rememberOnDevice);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Impossible d'appliquer le choix « rester déverrouillé » sur cet appareil.",
      );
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
          <RememberDeviceCheckbox
            checked={rememberOnDevice}
            onChange={setRememberOnDevice}
            disabled={busy}
          />
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? "Un instant…" : "Enregistrer et continuer"}
          </button>
        </form>
        <p className="switch-line">
          <button
            type="button"
            className="link-button"
            disabled={busy}
            onClick={() => void handleSkipNewPassphrase()}
          >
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
          <RememberDeviceCheckbox
            checked={rememberOnDevice}
            onChange={setRememberOnDevice}
            disabled={busy}
          />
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
        <RememberDeviceCheckbox
          checked={rememberOnDevice}
          onChange={setRememberOnDevice}
          disabled={busy}
        />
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
