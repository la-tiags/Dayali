import { useCallback, useEffect, useId, useState } from "react";
import { Button } from "../../components/ui/Button";
import { DelayedStatus } from "../../components/ui/DelayedStatus";
import type { SyncReport, SyncStatus } from "../../lib/contracts/types";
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
 * Synchronisation DayaliCompagnon (Supabase, opt-in).
 *
 * La liaison est liée au vault ; la session vit dans le trousseau du système
 * de cette machine. Sur une autre machine, le vault est lié mais sans
 * session : l'utilisateur s'y reconnecte (l'URL est pré-remplie, la clé anon
 * et le mot de passe sont à saisir de nouveau). Le mot de passe n'est jamais
 * conservé : il est effacé du formulaire dès la liaison réussie.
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
    } catch (reason) {
      setActionError(messageOf(reason, "La déliaison a échoué."));
    } finally {
      setUnlinking(false);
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
          <div className={styles.formActions}>
            <Button variant="primary" onClick={() => void syncNow()} disabled={syncing}>
              {syncing ? "Synchronisation…" : "Synchroniser maintenant"}
            </Button>
            <Button variant="secondary" onClick={() => void unlink()} disabled={unlinking}>
              Délier le vault
            </Button>
          </div>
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
