import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { DelayedStatus } from "../../components/ui/DelayedStatus";
import type {
  SyncEncryptionStatus,
  SyncPairingLookup,
  SyncPairingStart,
  SyncReport,
  SyncStatus,
} from "../../lib/contracts/types";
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

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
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
 * Synchronisation DayaliCompagnon (Supabase, opt-in).
 *
 * La liaison est liée au vault ; la session vit dans le trousseau du système
 * de cette machine. Sur une autre machine, le vault est lié mais sans
 * session : l'utilisateur s'y reconnecte (l'URL est pré-remplie, la clé anon
 * et le mot de passe sont à saisir de nouveau). Le mot de passe n'est jamais
 * conservé : il est effacé du formulaire dès la liaison réussie.
 *
 * Chiffrement de bout en bout, nouveau modèle de clés (2026-12-11) : plus
 * de phrase de passe. La clé de données est créée automatiquement sur le
 * premier appareil et stockée uniquement sur chaque appareil (trousseau,
 * lié au couple vault + compte). Un nouvel appareil est appairé par code
 * court / QR approuvé depuis un appareil déverrouillé ; la phrase de
 * secours (12 mots) est le seul filet côté serveur. Les anciens comptes
 * passent par une transition expliquée, une seule fois. Sans clé sur cet
 * appareil, la synchronisation du contenu est refusée — aucun envoi en
 * clair, jamais.
 */
export function SyncPanel() {
  const urlId = useId();
  const keyId = useId();
  const emailId = useId();
  const passwordId = useId();
  const recoveryPhraseId = useId();
  const legacyPassphraseId = useId();
  const approveCodeId = useId();
  const qrPayloadId = useId();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [supabaseUrl, setSupabaseUrl] = useState("");
  const [anonKey, setAnonKey] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [linking, setLinking] = useState(false);
  const [formError, setFormError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [encryption, setEncryption] = useState<SyncEncryptionStatus | null>(null);
  const [encryptionError, setEncryptionError] = useState("");
  const [encryptionBusy, setEncryptionBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // Phrase de secours affichée une seule fois (activation ou régénération).
  const [shownRecoveryPhrase, setShownRecoveryPhrase] = useState<string | null>(null);
  const [recoverySaved, setRecoverySaved] = useState(false);
  // Appairage de cet appareil (nouvel appareil).
  const [pairing, setPairing] = useState<SyncPairingStart | null>(null);
  const [pairingExpired, setPairingExpired] = useState(false);
  // Image QR de la chaîne d'appairage, générée localement (chunk paresseux)
  // pour qu'un téléphone déjà déverrouillé scanne l'écran du bureau.
  const [pairingQrDataUrl, setPairingQrDataUrl] = useState<string | null>(null);
  const [pairingQrFailed, setPairingQrFailed] = useState(false);
  // Approbation d'un autre appareil depuis celui-ci.
  const [showApprove, setShowApprove] = useState(false);
  const [approveInput, setApproveInput] = useState("");
  const [approveLookup, setApproveLookup] = useState<SyncPairingLookup | null>(null);
  // Récupération par phrase de secours.
  const [showRecoveryForm, setShowRecoveryForm] = useState(false);
  const [recoveryInput, setRecoveryInput] = useState("");
  const [justRecovered, setJustRecovered] = useState(false);
  // Transition legacy (ancienne phrase de passe, une dernière fois).
  const [legacyPassphrase, setLegacyPassphrase] = useState("");
  // Confirmations explicites avant actions lourdes.
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  // Verrouillage de confidentialité : mémoire effacée, clé toujours sur
  // l'appareil ; le prochain statut la restaure sans secret.
  const [lockedPrivacy, setLockedPrivacy] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [actionError, setActionError] = useState("");
  const [report, setReport] = useState<SyncReport | null>(null);
  const pairingRef = useRef<SyncPairingStart | null>(null);
  pairingRef.current = pairing;

  const load = useCallback(async () => {
    try {
      const next = await getIpc().syncStatus();
      setStatus(next);
      setLoadError("");
      setLockedPrivacy(false);
      if (next.linked && next.supabaseHost) {
        setSupabaseUrl(`https://${next.supabaseHost}`);
      }
      if (next.linked && next.sessionPresent) {
        try {
          // Toujours vérifier : une clé d'appareil incohérente avec les
          // enveloppes serveur (clés recréées, secours régénéré ailleurs)
          // est invalidée côté Rust au lieu de rester « prête » en silence.
          const state = await getIpc().syncEncryptionStatus();
          setEncryption(state);
          setEncryptionError("");
          if (state.state !== "ready") {
            setStatus({ ...next, encryptionUnlocked: false, encryptionOnDevice: false });
          }
        } catch (reason) {
          if (next.encryptionUnlocked) {
            // Hors ligne avec clé sur l'appareil : l'état local reste prêt,
            // la synchronisation échouera explicitement.
            setEncryption({
              state: "ready",
              legacyPassphraseEnvelope: false,
              warning: null,
            });
            setEncryptionError("");
          } else {
            setEncryption(null);
            setEncryptionError(messageOf(reason, "Impossible de lire l'état du chiffrement."));
          }
        }
      } else {
        setEncryption(null);
      }
    } catch (reason) {
      setStatus(null);
      setLoadError(messageOf(reason, "Impossible de lire l'état de la synchronisation."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Attente d'approbation : interrogation régulière de la session
  // d'appairage. Approuvée = clé reçue et stockée côté Rust ; on recharge.
  useEffect(() => {
    if (!pairing || pairingExpired) return;
    let cancelled = false;
    const poll = async () => {
      const current = pairingRef.current;
      if (!current) return;
      try {
        const result = await getIpc().syncPairingPoll(current.sessionId);
        if (cancelled) return;
        if (result.state === "approved" || result.state === "claimed") {
          setPairing(null);
          setNotice("Appareil appairé : la clé de chiffrement est maintenant sur cet appareil.");
          await load();
        } else if (result.state === "expired") {
          setPairingExpired(true);
        }
      } catch (reason) {
        if (!cancelled) {
          setEncryptionError(messageOf(reason, "L'appairage a échoué."));
          setPairing(null);
        }
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pairing, pairingExpired, load]);

  // Image QR de la session en cours : régénérée à chaque nouveau code,
  // effacée dès que la session change pour ne jamais montrer un QR périmé.
  // Mêmes paramètres que l'écran d'appairage du companion.
  const pairingQrPayload = pairing && !pairingExpired ? pairing.qrPayload : null;
  useEffect(() => {
    setPairingQrDataUrl(null);
    setPairingQrFailed(false);
    if (!pairingQrPayload) return;
    let cancelled = false;
    void (async () => {
      try {
        // Chargé à la demande : inutile dans le bundle initial.
        const { default: QRCode } = await import("qrcode");
        const dataUrl = await QRCode.toDataURL(pairingQrPayload, { width: 264, margin: 2 });
        if (!cancelled) setPairingQrDataUrl(dataUrl);
      } catch {
        // QR illisible à générer : le code court reste utilisable.
        if (!cancelled) setPairingQrFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pairingQrPayload]);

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
      setEncryption(null);
      setPairing(null);
      setShownRecoveryPhrase(null);
      setLockedPrivacy(false);
    } catch (reason) {
      setActionError(messageOf(reason, "La déliaison a échoué."));
    } finally {
      setUnlinking(false);
    }
  };

  /** Exécute une action de chiffrement avec busy/erreur uniformes. */
  const runEncryption = async (action: () => Promise<void>, fallback: string) => {
    setEncryptionBusy(true);
    setEncryptionError("");
    setNotice("");
    try {
      await action();
    } catch (reason) {
      setEncryptionError(messageOf(reason, fallback));
    } finally {
      setEncryptionBusy(false);
    }
  };

  const setupEncryption = () =>
    runEncryption(async () => {
      const setup = await getIpc().syncSetupEncryption();
      setRecoverySaved(false);
      setShownRecoveryPhrase(setup.recoveryPhrase);
      await load();
    }, "L'activation du chiffrement a échoué.");

  const startPairing = () =>
    runEncryption(async () => {
      const start = await getIpc().syncPairingStart();
      setPairingExpired(false);
      setPairing(start);
    }, "La création de la session d'appairage a échoué.");

  const lookupPairing = () =>
    runEncryption(async () => {
      const lookup = await getIpc().syncPairingLookup(approveInput);
      setApproveLookup(lookup);
    }, "Session d'appairage introuvable.");

  const approvePairing = () =>
    runEncryption(async () => {
      if (!approveLookup) return;
      const next = await getIpc().syncPairingApprove(approveLookup.sessionId);
      setEncryption(next);
      setApproveLookup(null);
      setApproveInput("");
      setShowApprove(false);
      setNotice(
        "Appairage approuvé : l'autre appareil reçoit la clé de chiffrement. Vérifiez qu'il l'a bien reçue avant de fermer cet écran.",
      );
    }, "L'approbation de l'appairage a échoué.");

  const recoverWithPhrase = () =>
    runEncryption(async () => {
      const next = await getIpc().syncRecoverWithPhrase(recoveryInput);
      setRecoveryInput("");
      setShowRecoveryForm(false);
      setEncryption(next);
      setJustRecovered(true);
      setNotice("Clé récupérée et stockée sur cet appareil.");
      await load();
    }, "La récupération a échoué.");

  const regenerateRecovery = () =>
    runEncryption(async () => {
      const setup = await getIpc().syncRegenerateRecovery();
      setConfirmRegenerate(false);
      setJustRecovered(false);
      setRecoverySaved(false);
      setShownRecoveryPhrase(setup.recoveryPhrase);
      await load();
    }, "La régénération de la phrase de secours a échoué.");

  const transitionLegacy = () =>
    runEncryption(async () => {
      const next = await getIpc().syncTransitionLegacy(legacyPassphrase);
      setLegacyPassphrase("");
      setEncryption(next);
      if (!next.warning) {
        setNotice(
          "Transition terminée : plus de phrase de passe, la clé vit sur vos appareils et la phrase de secours reste le filet.",
        );
      }
      await load();
      // load() relit l'état serveur ; l'avertissement de transition doit
      // rester visible même si l'état relu n'en porte pas.
      if (next.warning) setEncryption(next);
    }, "La transition a échoué.");

  const lock = () =>
    runEncryption(async () => {
      const next = await getIpc().syncLock();
      setStatus(next);
      setLockedPrivacy(true);
      setReport(null);
    }, "Le verrouillage a échoué.");

  const removeDevice = () =>
    runEncryption(async () => {
      const next = await getIpc().syncRemoveDevice();
      setStatus(next);
      setConfirmRemove(false);
      setLockedPrivacy(false);
      setNotice(
        "Appareil retiré : la clé a été supprimée de cette machine. Il faudra le réappairer ou utiliser la phrase de secours pour resynchroniser.",
      );
      await load();
    }, "Le retrait de l'appareil a échoué.");

  const copyQrPayload = async () => {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.qrPayload);
      setNotice("Chaîne QR copiée.");
    } catch {
      setEncryptionError("Copie impossible : sélectionnez la chaîne QR et copiez-la à la main.");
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
  const encryptionState = encryption?.state ?? null;
  const ready = encryptionState === "ready" && !lockedPrivacy;

  const recoveryForm = (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void recoverWithPhrase();
      }}
    >
      <p className={styles.muted}>
        Saisissez vos 12 mots de secours, dans l'ordre. La clé sera stockée sur cet appareil ; vous
        pourrez ensuite régénérer une nouvelle phrase de secours.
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
      <div className={styles.formActions}>
        <Button
          variant="secondary"
          onClick={() => {
            setEncryptionError("");
            setShowRecoveryForm(false);
          }}
        >
          Retour
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={encryptionBusy || recoveryInput.trim() === ""}
        >
          {encryptionBusy ? "Récupération…" : "Récupérer la clé"}
        </Button>
      </div>
    </form>
  );

  const legacyForm = (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void transitionLegacy();
      }}
    >
      <p className={styles.muted}>
        Votre compte utilise encore l'ancien modèle : une phrase de passe verrouille la clé côté
        serveur. Saisissez-la <strong>une dernière fois</strong> : la clé sera stockée sur cet
        appareil, l'ancienne enveloppe phrase de passe sera supprimée du serveur, et vous n'aurez
        plus jamais à la taper. La phrase de secours (12 mots) reste le filet si vous perdez tous
        vos appareils.
      </p>
      <div className={styles.field}>
        <label className={styles.label} htmlFor={legacyPassphraseId}>
          Ancienne phrase de passe de chiffrement
        </label>
        <input
          id={legacyPassphraseId}
          className={styles.input}
          type="password"
          autoComplete="current-password"
          value={legacyPassphrase}
          onChange={(event) => setLegacyPassphrase(event.target.value)}
        />
      </div>
      <div className={styles.formActions}>
        <Button
          type="submit"
          variant="primary"
          disabled={encryptionBusy || legacyPassphrase === ""}
        >
          {encryptionBusy ? "Transition…" : "Faire la transition"}
        </Button>
      </div>
    </form>
  );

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
          {encryption?.warning && (
            <p className={styles.warning} role="alert">
              {encryption.warning}
            </p>
          )}
          {notice && (
            <p className={styles.muted} role="status">
              {notice}
            </p>
          )}

          {shownRecoveryPhrase && (
            <div className={styles.form}>
              <p className={styles.label}>Votre phrase de secours</p>
              <p className={styles.muted}>
                Ces 12 mots sont le seul moyen de retrouver vos données si vous perdez tous vos
                appareils. Ils ne seront <strong>plus jamais affichés</strong>. Notez-les sur
                papier, dans l'ordre, et gardez-les en lieu sûr. Ne les partagez avec personne :
                quiconque les possède peut déchiffrer vos données.
              </p>
              <p className={styles.recoveryPhrase}>{shownRecoveryPhrase}</p>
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
                  onClick={() => setShownRecoveryPhrase(null)}
                >
                  Continuer
                </Button>
              </div>
            </div>
          )}

          {!shownRecoveryPhrase && encryptionState === "not-configured" && (
            <div className={styles.form}>
              <p className={styles.muted}>
                Vos rappels sont chiffrés de bout en bout avec une clé propre à votre compte, créée
                automatiquement sur cet appareil — sans phrase de passe à retenir. La clé reste sur
                vos appareils : le serveur ne voit que du chiffré. Pour ajouter un appareil, vous
                l'appairerez depuis celui-ci ; la phrase de secours de l'étape suivante est le filet
                si vous perdez tous vos appareils. Tant que le chiffrement n'est pas activé, aucune
                synchronisation n'a lieu.
              </p>
              <p className={styles.warning}>
                Toute personne ayant accès à cet appareil déverrouillé pourra lire vos données
                synchronisées. Ne l'activez que sur un appareil personnel protégé.
              </p>
              <div className={styles.formActions}>
                <Button
                  variant="primary"
                  disabled={encryptionBusy}
                  onClick={() => void setupEncryption()}
                >
                  {encryptionBusy ? "Activation…" : "Activer le chiffrement"}
                </Button>
              </div>
            </div>
          )}

          {!shownRecoveryPhrase && encryptionState === "pairing-required" && !showRecoveryForm && (
            <div className={styles.form}>
              <p className={styles.muted}>
                Des clés existent déjà pour ce compte, mais pas sur cet appareil. Appairez-le depuis
                un appareil déjà déverrouillé (téléphone ou autre ordinateur), ou récupérez la clé
                avec votre phrase de secours.
              </p>
              {pairing && !pairingExpired && (
                <>
                  <p className={styles.muted} role="status">
                    En attente d'approbation… Sur votre appareil déjà déverrouillé, ouvrez Réglages
                    → Synchronisation → « Ajouter un appareil », puis scannez ce QR ou saisissez ce
                    code, avant {formatTime(pairing.expiresAt)} :
                  </p>
                  {pairingQrDataUrl ? (
                    <img
                      className={styles.pairingQr}
                      src={pairingQrDataUrl}
                      alt="QR code d'appairage à scanner avec un appareil déjà déverrouillé"
                      width={264}
                      height={264}
                    />
                  ) : pairingQrFailed ? (
                    <p className={styles.muted}>
                      QR indisponible : saisissez le code ci-dessous sur l'autre appareil.
                    </p>
                  ) : null}
                  <p className={styles.recoveryPhrase}>{pairing.code}</p>
                  <p className={styles.muted}>
                    Empreinte à vérifier des deux côtés : <strong>{pairing.fingerprint}</strong>
                  </p>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor={qrPayloadId}>
                      Chaîne QR (à coller sur l'autre appareil si le code ne suffit pas)
                    </label>
                    <input
                      id={qrPayloadId}
                      className={styles.input}
                      type="text"
                      readOnly
                      value={pairing.qrPayload}
                      onFocus={(event) => event.target.select()}
                    />
                  </div>
                  <div className={styles.formActions}>
                    <Button variant="secondary" onClick={() => void copyQrPayload()}>
                      Copier la chaîne QR
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setPairing(null);
                        setPairingExpired(false);
                      }}
                    >
                      Annuler l'appairage
                    </Button>
                  </div>
                </>
              )}
              {pairing && pairingExpired && (
                <>
                  <p className={styles.warning} role="alert">
                    Ce code d'appairage a expiré. Générez-en un nouveau.
                  </p>
                  <div className={styles.formActions}>
                    <Button
                      variant="primary"
                      disabled={encryptionBusy}
                      onClick={() => void startPairing()}
                    >
                      Générer un nouveau code
                    </Button>
                  </div>
                </>
              )}
              {!pairing && (
                <div className={styles.formActions}>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setEncryptionError("");
                      setShowRecoveryForm(true);
                    }}
                  >
                    Utiliser la phrase de secours
                  </Button>
                  <Button
                    variant="primary"
                    disabled={encryptionBusy}
                    onClick={() => void startPairing()}
                  >
                    {encryptionBusy ? "Création du code…" : "Appairer cet appareil"}
                  </Button>
                </div>
              )}
            </div>
          )}

          {!shownRecoveryPhrase &&
            encryptionState === "pairing-required" &&
            showRecoveryForm &&
            recoveryForm}

          {!shownRecoveryPhrase && encryptionState === "legacy-transition" && !showRecoveryForm && (
            <>
              {legacyForm}
              <div className={styles.formActions}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setEncryptionError("");
                    setShowRecoveryForm(true);
                  }}
                >
                  Phrase de passe oubliée ? Utiliser la phrase de secours
                </Button>
              </div>
            </>
          )}

          {!shownRecoveryPhrase &&
            encryptionState === "legacy-transition" &&
            showRecoveryForm &&
            recoveryForm}

          {!shownRecoveryPhrase && ready && (
            <>
              <p className={styles.muted} role="status">
                Chiffrement prêt : la clé est sur cet appareil, les titres partent chiffrés, seuls
                vous pouvez les lire.
              </p>
              <p className={styles.muted}>
                Vos préférences (thème, couleur, début de journée, notifications…) suivent aussi
                votre compte, chiffrées de la même façon.
              </p>

              {encryption?.legacyPassphraseEnvelope && (
                <>
                  <p className={styles.warning} role="alert">
                    L'ancienne enveloppe phrase de passe existe encore côté serveur. Terminez la
                    transition pour la supprimer.
                  </p>
                  {legacyForm}
                </>
              )}

              {justRecovered && (
                <div className={styles.form}>
                  <p className={styles.muted}>
                    Vous venez d'utiliser votre phrase de secours. Si elle a pu être vue par
                    quelqu'un, régénérez-en une nouvelle : l'ancienne ne fonctionnera plus.
                  </p>
                  <div className={styles.formActions}>
                    <Button variant="secondary" onClick={() => setJustRecovered(false)}>
                      Plus tard
                    </Button>
                    <Button
                      variant="primary"
                      disabled={encryptionBusy}
                      onClick={() => void regenerateRecovery()}
                    >
                      Régénérer la phrase de secours
                    </Button>
                  </div>
                </div>
              )}

              {showApprove && !approveLookup && (
                <form
                  className={styles.form}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void lookupPairing();
                  }}
                >
                  <p className={styles.muted}>
                    Sur le nouvel appareil, ouvrez Réglages → Synchronisation → « Appairer cet
                    appareil », puis saisissez ici le code affiché (ou collez sa chaîne QR).
                  </p>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor={approveCodeId}>
                      Code d'appairage ou chaîne QR
                    </label>
                    <input
                      id={approveCodeId}
                      className={styles.input}
                      type="text"
                      autoComplete="off"
                      value={approveInput}
                      onChange={(event) => setApproveInput(event.target.value)}
                    />
                  </div>
                  <div className={styles.formActions}>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setShowApprove(false);
                        setApproveInput("");
                        setEncryptionError("");
                      }}
                    >
                      Annuler
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={encryptionBusy || approveInput.trim() === ""}
                    >
                      {encryptionBusy ? "Recherche…" : "Rechercher l'appareil"}
                    </Button>
                  </div>
                </form>
              )}

              {showApprove && approveLookup && (
                <div className={styles.form}>
                  <p className={styles.muted}>
                    Appareil à appairer : <strong>{approveLookup.deviceLabel}</strong>
                  </p>
                  <p className={styles.muted}>
                    Empreinte affichée sur le nouvel appareil :{" "}
                    <strong>{approveLookup.fingerprint}</strong>. N'approuvez que si elle correspond
                    exactement, et si c'est bien votre appareil (code valable jusqu'à{" "}
                    {formatTime(approveLookup.expiresAt)}). Approuver lui transmet la clé de
                    chiffrement de votre compte.
                  </p>
                  <div className={styles.formActions}>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setApproveLookup(null);
                        setEncryptionError("");
                      }}
                    >
                      Retour
                    </Button>
                    <Button
                      variant="primary"
                      disabled={encryptionBusy}
                      onClick={() => void approvePairing()}
                    >
                      {encryptionBusy ? "Approbation…" : "Approuver cet appareil"}
                    </Button>
                  </div>
                </div>
              )}

              {confirmRegenerate && (
                <div className={styles.form}>
                  <p className={styles.warning} role="alert">
                    Une nouvelle phrase de secours remplacera l'actuelle, qui ne fonctionnera plus.
                    Vos autres appareils devront être réappairés depuis un appareil déverrouillé, ou
                    récupérés avec la nouvelle phrase. Continuez seulement si vous pouvez noter la
                    nouvelle phrase tout de suite.
                  </p>
                  <div className={styles.formActions}>
                    <Button variant="secondary" onClick={() => setConfirmRegenerate(false)}>
                      Annuler
                    </Button>
                    <Button
                      variant="primary"
                      disabled={encryptionBusy}
                      onClick={() => void regenerateRecovery()}
                    >
                      {encryptionBusy ? "Régénération…" : "Régénérer quand même"}
                    </Button>
                  </div>
                </div>
              )}

              {confirmRemove && (
                <div className={styles.form}>
                  <p className={styles.warning} role="alert">
                    Retirer cet appareil supprime la clé de chiffrement de cette machine. La
                    synchronisation y deviendra impossible jusqu'à un nouvel appairage depuis un
                    appareil déverrouillé, ou une récupération avec la phrase de secours. Si c'est
                    votre seul appareil et que vous n'avez pas la phrase de secours, vos données
                    synchronisées deviendront illisibles.
                  </p>
                  <div className={styles.formActions}>
                    <Button variant="secondary" onClick={() => setConfirmRemove(false)}>
                      Annuler
                    </Button>
                    <Button
                      variant="primary"
                      disabled={encryptionBusy}
                      onClick={() => void removeDevice()}
                    >
                      {encryptionBusy ? "Retrait…" : "Retirer cet appareil"}
                    </Button>
                  </div>
                </div>
              )}

              {!showApprove && !confirmRegenerate && !confirmRemove && !justRecovered && (
                <div className={styles.formActions}>
                  <Button
                    variant="secondary"
                    disabled={encryptionBusy}
                    onClick={() => {
                      setNotice("");
                      setShowApprove(true);
                    }}
                  >
                    Ajouter un appareil
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={encryptionBusy}
                    onClick={() => setConfirmRegenerate(true)}
                  >
                    Régénérer la phrase de secours
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={encryptionBusy}
                    onClick={() => setConfirmRemove(true)}
                  >
                    Retirer cet appareil
                  </Button>
                </div>
              )}
            </>
          )}

          {!shownRecoveryPhrase && encryptionState === "ready" && lockedPrivacy && (
            <div className={styles.form}>
              <p className={styles.muted} role="status">
                Verrouillé pour la confidentialité : la clé a été effacée de la mémoire, mais elle
                reste sur cet appareil. Le prochain statut ou la prochaine synchronisation la
                restaurera automatiquement, sans secret. Pour empêcher durablement cet appareil de
                synchroniser, utilisez « Retirer cet appareil » après déverrouillage.
              </p>
              <div className={styles.formActions}>
                <Button variant="primary" onClick={() => void load()}>
                  Déverrouiller
                </Button>
              </div>
            </div>
          )}

          <div className={styles.formActions}>
            <Button
              variant="primary"
              onClick={() => void syncNow()}
              disabled={syncing || !ready || shownRecoveryPhrase !== null}
            >
              {syncing ? "Synchronisation…" : "Synchroniser maintenant"}
            </Button>
            {ready && !shownRecoveryPhrase && (
              <Button
                variant="secondary"
                onClick={() => void lock()}
                disabled={encryptionBusy || syncing}
              >
                Verrouiller
              </Button>
            )}
            <Button variant="secondary" onClick={() => void unlink()} disabled={unlinking}>
              Délier le vault
            </Button>
          </div>
          {!ready && (
            <p className={styles.hint}>
              La synchronisation exige la clé de chiffrement sur cet appareil : aucun titre ne part
              en clair.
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
