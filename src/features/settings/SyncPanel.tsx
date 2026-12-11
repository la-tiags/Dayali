import { useCallback, useEffect, useId, useState } from "react";
import { Button } from "../../components/ui/Button";
import { DelayedStatus } from "../../components/ui/DelayedStatus";
import type { SyncEncryptionState, SyncReport, SyncStatus } from "../../lib/contracts/types";
import { getIpc } from "../../lib/ipc";
import styles from "./SyncPanel.module.css";

function messageOf(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

function formatSyncedAt(iso: string | null): string {
  if (!iso) return "jamais synchronisée";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "jamais synchronisée";
  return `synchronisée le ${date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}`;
}

function reportSummary(report: SyncReport): string {
  const parts = [
    `${report.pushed} poussé${report.pushed > 1 ? "s" : ""}`,
    `${report.pulled} récupéré${report.pulled > 1 ? "s" : ""}`,
  ];
  if (report.pushedDeleted > 0) parts.push(`${report.pushedDeleted} suppression(s) poussée(s)`);
  if (report.pulledDeleted > 0) parts.push(`${report.pulledDeleted} suppression(s) récupérée(s)`);
  if (report.conflicts > 0)
    parts.push(`${report.conflicts} conflit(s) — copie .conflict-* conservée`);
  return parts.join(" · ");
}

/**
 * Case opt-in « Rester déverrouillé sur cet appareil » (décochée par
 * défaut, §12.11) : la clé de données va dans le trousseau système de
 * cette machine, liée au couple vault + compte. L'avertissement est en
 * mots simples ; Verrouiller, délier, changer de vault ou de compte
 * suppriment l'entrée.
 */
function RememberDeviceCheckbox({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className={styles.checkboxLine}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <strong>Rester déverrouillé sur cet appareil</strong>
        <span className={styles.rememberWarning}>
          Toute personne ayant accès à cet appareil déverrouillé pourra lire vos données
          synchronisées, sans phrase de passe. À ne cocher que sur un appareil personnel protégé. «
          Verrouiller le chiffrement » supprime cette clé de l'appareil.
        </span>
      </span>
    </label>
  );
}

/**
 * Synchronisation DayaliCompagnon (Supabase, opt-in).
 *
 * La liaison est liée au vault ; la session vit dans le trousseau du système
 * de cette machine. Sur une autre machine, le vault est lié mais sans
 * session : l'utilisateur s'y reconnecte (l'URL est pré-remplie, la clé anon
 * et le mot de passe sont à saisir de nouveau). Le mot de passe n'est jamais
 * conservé : il est effacé du formulaire dès la liaison réussie.
 *
 * Les titres sont chiffrés de bout en bout (E2E, §12 du doc DayaliCompagnon) :
 * par défaut la clé vit en mémoire seule, déverrouillée par phrase de passe
 * (ou phrase de secours) à chaque lancement. L'opt-in « Rester déverrouillé
 * sur cet appareil » (§12.11) la mémorise dans le trousseau système.
 * Verrouillé ou non configuré, la synchronisation du contenu est refusée —
 * aucun envoi en clair, jamais.
 */
export function SyncPanel() {
  const urlId = useId();
  const keyId = useId();
  const emailId = useId();
  const passwordId = useId();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [supabaseUrl, setSupabaseUrl] = useState("");
  const [anonKey, setAnonKey] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [linking, setLinking] = useState(false);
  const [formError, setFormError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const setupPassphraseId = useId();
  const setupConfirmId = useId();
  const unlockPassphraseId = useId();
  const recoveryPhraseId = useId();
  const recoveryNewPassphraseId = useId();
  const [encryptionState, setEncryptionState] = useState<SyncEncryptionState | null>(null);
  const [encryptionError, setEncryptionError] = useState("");
  const [encryptionBusy, setEncryptionBusy] = useState(false);
  const [setupPassphrase, setSetupPassphrase] = useState("");
  const [setupConfirm, setSetupConfirm] = useState("");
  const [unlockPassphrase, setUnlockPassphrase] = useState("");
  const [showRecoveryForm, setShowRecoveryForm] = useState(false);
  const [recoveryInput, setRecoveryInput] = useState("");
  const [recoveryNewPassphrase, setRecoveryNewPassphrase] = useState("");
  const [rememberOnDevice, setRememberOnDevice] = useState(false);
  // Phrase de secours affichée une seule fois après configuration initiale.
  const [setupRecoveryPhrase, setSetupRecoveryPhrase] = useState<string | null>(null);
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [actionError, setActionError] = useState("");
  const [report, setReport] = useState<SyncReport | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getIpc().syncStatus();
      setStatus(next);
      setLoadError("");
      // Reconnexion sur une autre machine : l'URL est connue, la clé anon et
      // le mot de passe sont à saisir de nouveau.
      if (next.linked && next.supabaseHost) {
        setSupabaseUrl(`https://${next.supabaseHost}`);
      }
      if (next.linked && next.sessionPresent) {
        try {
          // Toujours vérifier : une clé mémorisée périmée (phrase changée
          // sur un autre appareil, clés recréées) est invalidée côté Rust
          // au lieu de rester « déverrouillée » en silence.
          const encryption = await getIpc().syncEncryptionStatus();
          setEncryptionState(encryption.state);
          setEncryptionError("");
          if (encryption.state !== "unlocked") {
            setStatus({ ...next, encryptionUnlocked: false, encryptionRemembered: false });
          }
        } catch (reason) {
          if (next.encryptionUnlocked) {
            // Hors ligne avec clé mémorisée : l'état local reste
            // déverrouillé, la synchronisation échouera explicitement.
            setEncryptionState("unlocked");
            setEncryptionError("");
          } else {
            setEncryptionState(null);
            setEncryptionError(messageOf(reason, "Impossible de lire l'état du chiffrement."));
          }
        }
      } else {
        setEncryptionState(null);
      }
    } catch (reason) {
      setStatus(null);
      setLoadError(messageOf(reason, "Impossible de lire l'état de la synchronisation."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const canLink =
    supabaseUrl.trim() !== "" &&
    anonKey.trim() !== "" &&
    email.trim() !== "" &&
    password !== "" &&
    !linking;

  const link = async () => {
    if (!canLink) return;
    setLinking(true);
    setFormError("");
    setActionError("");
    try {
      const next = await getIpc().syncLink({
        supabaseUrl: supabaseUrl.trim(),
        anonKey: anonKey.trim(),
        email: email.trim(),
        password,
      });
      setStatus(next);
      // Le mot de passe et la clé ne restent pas dans le formulaire.
      setAnonKey("");
      setPassword("");
      setReport(null);
      await load();
    } catch (reason) {
      setFormError(messageOf(reason, "La liaison a échoué."));
    } finally {
      setLinking(false);
    }
  };

  const syncNow = async () => {
    setSyncing(true);
    setActionError("");
    try {
      const next = await getIpc().syncNow();
      setReport(next);
      await load();
    } catch (reason) {
      setActionError(messageOf(reason, "La synchronisation a échoué."));
    } finally {
      setSyncing(false);
    }
  };

  const unlink = async () => {
    setUnlinking(true);
    setActionError("");
    try {
      const next = await getIpc().syncUnlink();
      setStatus(next);
      setReport(null);
      setEncryptionState(null);
      setRememberOnDevice(false);
      setSetupRecoveryPhrase(null);
    } catch (reason) {
      setActionError(messageOf(reason, "La déliaison a échoué."));
    } finally {
      setUnlinking(false);
    }
  };

  const setupEncryption = async () => {
    if (setupPassphrase.length < 10) {
      setEncryptionError("Phrase de passe trop courte : 10 caractères minimum.");
      return;
    }
    if (setupPassphrase !== setupConfirm) {
      setEncryptionError("Les deux phrases de passe ne correspondent pas.");
      return;
    }
    setEncryptionBusy(true);
    setEncryptionError("");
    try {
      const setup = await getIpc().syncSetupEncryption(setupPassphrase, rememberOnDevice);
      setSetupPassphrase("");
      setSetupConfirm("");
      setRecoverySaved(false);
      setSetupRecoveryPhrase(setup.recoveryPhrase);
      setEncryptionState("unlocked");
      setStatus((current) =>
        current
          ? { ...current, encryptionUnlocked: true, encryptionRemembered: rememberOnDevice }
          : current,
      );
      setRememberOnDevice(false);
    } catch (reason) {
      setEncryptionError(messageOf(reason, "La configuration du chiffrement a échoué."));
    } finally {
      setEncryptionBusy(false);
    }
  };

  const unlock = async () => {
    setEncryptionBusy(true);
    setEncryptionError("");
    try {
      const next = await getIpc().syncUnlock(unlockPassphrase, rememberOnDevice);
      setUnlockPassphrase("");
      setEncryptionState(next.state);
      setStatus((current) =>
        current
          ? { ...current, encryptionUnlocked: true, encryptionRemembered: rememberOnDevice }
          : current,
      );
      setRememberOnDevice(false);
    } catch (reason) {
      setEncryptionError(messageOf(reason, "Le déverrouillage a échoué."));
    } finally {
      setEncryptionBusy(false);
    }
  };

  const unlockRecovery = async () => {
    if (recoveryNewPassphrase !== "" && recoveryNewPassphrase.length < 10) {
      setEncryptionError("Phrase de passe trop courte : 10 caractères minimum.");
      return;
    }
    setEncryptionBusy(true);
    setEncryptionError("");
    try {
      const next = await getIpc().syncUnlockRecovery(
        recoveryInput,
        recoveryNewPassphrase === "" ? undefined : recoveryNewPassphrase,
        rememberOnDevice,
      );
      setRecoveryInput("");
      setRecoveryNewPassphrase("");
      setShowRecoveryForm(false);
      setEncryptionState(next.state);
      setStatus((current) =>
        current
          ? { ...current, encryptionUnlocked: true, encryptionRemembered: rememberOnDevice }
          : current,
      );
      setRememberOnDevice(false);
    } catch (reason) {
      setEncryptionError(messageOf(reason, "Le déverrouillage a échoué."));
    } finally {
      setEncryptionBusy(false);
    }
  };

  const lock = async () => {
    setEncryptionBusy(true);
    setEncryptionError("");
    try {
      const next = await getIpc().syncLock();
      setStatus(next);
      setEncryptionState("locked");
      setRememberOnDevice(false);
      setReport(null);
    } catch (reason) {
      setEncryptionError(messageOf(reason, "Le verrouillage a échoué."));
      // La mémoire est effacée même si la suppression au trousseau a
      // échoué : recharger l'état réel plutôt que rester « déverrouillé ».
      await load();
    } finally {
      setEncryptionBusy(false);
    }
  };

  if (loadError) {
    return (
      <div className={styles.panel}>
        <p className={styles.error} role="alert">
          {loadError}
        </p>
        <div className={styles.formActions}>
          <Button variant="secondary" onClick={() => void load()}>
            Réessayer
          </Button>
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <DelayedStatus>
        <p className={styles.muted}>Chargement de l'état de la synchronisation…</p>
      </DelayedStatus>
    );
  }

  const needsReconnect = status.linked && !status.sessionPresent;

  return (
    <div className={styles.panel}>
      <p className={styles.intro}>
        {status.linked
          ? `Vault lié au projet ${status.supabaseHost ?? "Supabase"} — ${formatSyncedAt(status.lastSyncedAt)}.`
          : "Aucune synchronisation pour l'instant : Dayali reste 100 % local. Lier ce vault à Supabase permet de retrouver vos rappels sur mobile (DayaliCompagnon)."}
      </p>

      {needsReconnect && (
        <p className={styles.warning} role="alert">
          Ce vault est lié, mais aucune session n'existe sur cette machine : reconnectez-vous
          ci-dessous (l'adresse du projet est déjà remplie, la clé anon et le mot de passe sont à
          saisir de nouveau).
        </p>
      )}

      {status.linked && status.sessionPresent && (
        <>
          <p className={styles.muted}>
            Compte : {status.userId} · {status.knownRemoteCount} rappel(s) connu(s) à distance.
          </p>

          {encryptionError && (
            <p className={styles.error} role="alert">
              {encryptionError}
            </p>
          )}

          {setupRecoveryPhrase && (
            <div className={styles.form}>
              <p className={styles.label}>Votre phrase de secours</p>
              <p className={styles.muted}>
                Ces 12 mots sont le seul moyen de retrouver vos données si vous oubliez votre phrase
                de passe. Ils ne seront <strong>plus jamais affichés</strong>. Notez-les sur papier,
                dans l'ordre, et gardez-les en lieu sûr. Ne les partagez avec personne : quiconque
                les possède peut déchiffrer vos données.
              </p>
              <p className={styles.recoveryPhrase}>{setupRecoveryPhrase}</p>
              <label className={styles.checkboxLine}>
                <input
                  type="checkbox"
                  checked={recoverySaved}
                  onChange={(event) => setRecoverySaved(event.target.checked)}
                />
                <span>
                  J'ai noté ma phrase de secours en lieu sûr. Je comprends qu'elle ne sera plus
                  affichée.
                </span>
              </label>
              <div className={styles.formActions}>
                <Button
                  variant="primary"
                  disabled={!recoverySaved}
                  onClick={() => setSetupRecoveryPhrase(null)}
                >
                  Continuer
                </Button>
              </div>
            </div>
          )}

          {!setupRecoveryPhrase && encryptionState === "not-configured" && (
            <form
              className={styles.form}
              onSubmit={(event) => {
                event.preventDefault();
                void setupEncryption();
              }}
            >
              <p className={styles.muted}>
                Vos rappels sont chiffrés de bout en bout avec une clé propre à votre compte,
                générée sur cet appareil. Votre phrase de passe la verrouille : elle ne quitte
                jamais votre appareil, et sans elle (ni la phrase de secours de l'étape suivante),
                personne — pas même l'opérateur du service — ne peut lire vos données. Tant que le
                chiffrement n'est pas activé, aucune synchronisation n'a lieu.
              </p>
              <div className={styles.field}>
                <label className={styles.label} htmlFor={setupPassphraseId}>
                  Phrase de passe de chiffrement
                </label>
                <input
                  id={setupPassphraseId}
                  className={styles.input}
                  type="password"
                  autoComplete="new-password"
                  minLength={10}
                  value={setupPassphrase}
                  onChange={(event) => setSetupPassphrase(event.target.value)}
                />
                <p className={styles.hint}>
                  10 caractères minimum. Différente du mot de passe du compte : c'est elle qui
                  protège vos données.
                </p>
              </div>
              <div className={styles.field}>
                <label className={styles.label} htmlFor={setupConfirmId}>
                  Confirmez la phrase de passe
                </label>
                <input
                  id={setupConfirmId}
                  className={styles.input}
                  type="password"
                  autoComplete="new-password"
                  minLength={10}
                  value={setupConfirm}
                  onChange={(event) => setSetupConfirm(event.target.value)}
                />
              </div>
              <RememberDeviceCheckbox
                checked={rememberOnDevice}
                onChange={setRememberOnDevice}
                disabled={encryptionBusy}
              />
              <div className={styles.formActions}>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={encryptionBusy || setupPassphrase === "" || setupConfirm === ""}
                >
                  {encryptionBusy ? "Activation…" : "Activer le chiffrement"}
                </Button>
              </div>
            </form>
          )}

          {!setupRecoveryPhrase && encryptionState === "locked" && !showRecoveryForm && (
            <form
              className={styles.form}
              onSubmit={(event) => {
                event.preventDefault();
                void unlock();
              }}
            >
              <p className={styles.muted}>
                Chiffrement verrouillé : déverrouillez pour synchroniser. Sans la case ci-dessous,
                la clé reste en mémoire seule et sera redemandée à chaque lancement de
                l'application.
              </p>
              <div className={styles.field}>
                <label className={styles.label} htmlFor={unlockPassphraseId}>
                  Phrase de passe de chiffrement
                </label>
                <input
                  id={unlockPassphraseId}
                  className={styles.input}
                  type="password"
                  autoComplete="current-password"
                  value={unlockPassphrase}
                  onChange={(event) => setUnlockPassphrase(event.target.value)}
                />
              </div>
              <RememberDeviceCheckbox
                checked={rememberOnDevice}
                onChange={setRememberOnDevice}
                disabled={encryptionBusy}
              />
              <div className={styles.formActions}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setEncryptionError("");
                    setShowRecoveryForm(true);
                  }}
                >
                  Phrase de passe oubliée ?
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={encryptionBusy || unlockPassphrase === ""}
                >
                  {encryptionBusy ? "Déverrouillage…" : "Déverrouiller"}
                </Button>
              </div>
            </form>
          )}

          {!setupRecoveryPhrase && encryptionState === "locked" && showRecoveryForm && (
            <form
              className={styles.form}
              onSubmit={(event) => {
                event.preventDefault();
                void unlockRecovery();
              }}
            >
              <p className={styles.muted}>
                Saisissez vos 12 mots de secours, dans l'ordre. Vous pouvez définir une nouvelle
                phrase de passe au passage.
              </p>
              <div className={styles.field}>
                <label className={styles.label} htmlFor={recoveryPhraseId}>
                  Phrase de secours (12 mots)
                </label>
                <input
                  id={recoveryPhraseId}
                  className={styles.input}
                  type="text"
                  autoComplete="off"
                  value={recoveryInput}
                  onChange={(event) => setRecoveryInput(event.target.value)}
                />
              </div>
              <div className={styles.field}>
                <label className={styles.label} htmlFor={recoveryNewPassphraseId}>
                  Nouvelle phrase de passe (optionnel)
                </label>
                <input
                  id={recoveryNewPassphraseId}
                  className={styles.input}
                  type="password"
                  autoComplete="new-password"
                  minLength={10}
                  value={recoveryNewPassphrase}
                  onChange={(event) => setRecoveryNewPassphrase(event.target.value)}
                />
              </div>
              <RememberDeviceCheckbox
                checked={rememberOnDevice}
                onChange={setRememberOnDevice}
                disabled={encryptionBusy}
              />
              <div className={styles.formActions}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setEncryptionError("");
                    setShowRecoveryForm(false);
                  }}
                >
                  Retour à la phrase de passe
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={encryptionBusy || recoveryInput.trim() === ""}
                >
                  {encryptionBusy ? "Déverrouillage…" : "Déverrouiller avec la phrase de secours"}
                </Button>
              </div>
            </form>
          )}

          {!setupRecoveryPhrase && encryptionState === "unlocked" && (
            <p className={styles.muted} role="status">
              Chiffrement déverrouillé : les titres partent chiffrés, seuls vous pouvez les lire.
              {status.encryptionRemembered
                ? " « Rester déverrouillé sur cet appareil » est actif : la clé est dans le " +
                  "trousseau de cette machine. Verrouiller la supprime."
                : ""}
            </p>
          )}

          <div className={styles.formActions}>
            <Button
              variant="primary"
              onClick={() => void syncNow()}
              disabled={syncing || encryptionState !== "unlocked" || setupRecoveryPhrase !== null}
            >
              {syncing ? "Synchronisation…" : "Synchroniser maintenant"}
            </Button>
            {encryptionState === "unlocked" && !setupRecoveryPhrase && (
              <Button
                variant="secondary"
                onClick={() => void lock()}
                disabled={encryptionBusy || syncing}
              >
                Verrouiller le chiffrement
              </Button>
            )}
            <Button variant="secondary" onClick={() => void unlink()} disabled={unlinking}>
              Délier le vault
            </Button>
          </div>
          {encryptionState !== "unlocked" && (
            <p className={styles.hint}>
              La synchronisation exige le chiffrement déverrouillé : aucun titre ne part en clair.
            </p>
          )}
          {report && (
            <p className={styles.muted} role="status">
              Dernière synchronisation : {reportSummary(report)}.
              {report.warnings.length > 0 ? ` Avertissements : ${report.warnings.join(" ")}` : ""}
            </p>
          )}
        </>
      )}

      {(!status.linked || needsReconnect) && (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void link();
          }}
        >
          <div className={styles.field}>
            <label className={styles.label} htmlFor={urlId}>
              URL du projet Supabase
            </label>
            <input
              id={urlId}
              className={styles.input}
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="https://<ref>.supabase.co"
              value={supabaseUrl}
              onChange={(event) => setSupabaseUrl(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={keyId}>
              Clé anon (publishable)
            </label>
            <input
              id={keyId}
              className={styles.input}
              type="password"
              autoComplete="off"
              value={anonKey}
              onChange={(event) => setAnonKey(event.target.value)}
            />
            <p className={styles.hint}>
              La clé anon est publique par conception. N'utilisez jamais la clé service_role : elle
              contourne les protections et est refusée par l'app.
            </p>
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={emailId}>
              Email du compte Supabase
            </label>
            <input
              id={emailId}
              className={styles.input}
              type="email"
              inputMode="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={passwordId}>
              Mot de passe
            </label>
            <input
              id={passwordId}
              className={styles.input}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <p className={styles.hint}>
              Le mot de passe sert uniquement à ouvrir la session : il n'est jamais stocké. La
              session est conservée dans le trousseau du système de cette machine.
            </p>
          </div>
          {formError && (
            <p className={styles.error} role="alert">
              {formError}
            </p>
          )}
          <div className={styles.formActions}>
            <Button type="submit" variant="primary" disabled={!canLink}>
              {linking ? "Liaison…" : needsReconnect ? "Se reconnecter" : "Lier le vault"}
            </Button>
          </div>
        </form>
      )}

      {actionError && (
        <p className={styles.error} role="alert">
          {actionError}
        </p>
      )}
    </div>
  );
}
