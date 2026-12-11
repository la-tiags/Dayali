import { useState } from "react";

/**
 * Affichage unique d'une phrase de secours (12 mots) avec confirmation
 * explicite. Utilisé à la création du premier appareil et après une
 * régénération : dans les deux cas, la phrase ne sera plus jamais affichée
 * et elle est le seul filet si tous les appareils sont perdus.
 */
export function RecoveryPhraseDisplay({
  phrase,
  title,
  intro,
  confirmLabel,
  busy,
  error,
  onConfirm,
}: {
  phrase: string;
  title: string;
  intro: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
}) {
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(phrase);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="card" aria-labelledby="recovery-phrase-title">
      <h2 id="recovery-phrase-title">{title}</h2>
      <p>{intro}</p>
      <p>
        Notez ces 12 mots sur papier, dans l'ordre, et gardez-les en lieu sûr. Ils ne seront{" "}
        <strong>plus jamais affichés</strong>. Ne les partagez avec personne : quiconque les possède
        peut déchiffrer vos données.
      </p>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <ol className="recovery-words" aria-label="Vos 12 mots de secours">
        {phrase.split(" ").map((word, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: liste statique de mots, l'ordre est l'identité
          <li key={`${index}-${word}`}>{word}</li>
        ))}
      </ol>
      <button type="button" className="button button-secondary" onClick={() => void handleCopy()}>
        {copied ? "Phrase copiée" : "Copier la phrase"}
      </button>
      <label className="checkbox-line">
        <input
          type="checkbox"
          checked={savedConfirmed}
          onChange={(event) => setSavedConfirmed(event.target.checked)}
        />
        <span>
          J'ai noté ma phrase de secours en lieu sûr. Je comprends qu'elle ne sera plus affichée, et
          que sans elle ni appareil appairé, mes données synchronisées seront illisibles.
        </span>
      </label>
      <button
        type="button"
        className="button button-primary"
        disabled={!savedConfirmed || busy}
        onClick={onConfirm}
      >
        {busy ? "Un instant…" : confirmLabel}
      </button>
    </section>
  );
}
