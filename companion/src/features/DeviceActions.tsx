/**
 * Verrouillage de confidentialité et retrait d'appareil — deux gestes à ne
 * pas confondre :
 * - Verrouiller efface la mémoire de la page (aucun rappel déchiffré ne
 *   reste à l'écran), conserve la clé sur l'appareil et redéverrouille
 *   sans secret. C'est le geste « je pose mon téléphone ».
 * - Retirer cet appareil (Réglages → Session, confirmation avec
 *   avertissement là-bas, exécution dans App.tsx) supprime la clé locale :
 *   le retour exigera un appairage ou la phrase de secours. C'est le geste
 *   « je prête / je vends / je perds cet appareil ».
 */

export function PrivacyLock({
  busy,
  error,
  onUnlock,
  onSignOut,
}: {
  busy: boolean;
  error: string | null;
  onUnlock: () => void;
  onSignOut: () => void;
}) {
  return (
    <section className="card" aria-labelledby="privacy-lock-title">
      <h2 id="privacy-lock-title">Verrouillé</h2>
      <p>
        Vos données ne sont plus affichées. La clé reste sur cet appareil : déverrouillez sans
        secret quand vous voulez. Pour couper complètement l'accès de cet appareil, utilisez «
        Retirer cet appareil » dans les réglages, ou déconnectez-vous.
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
        onClick={onUnlock}
        // biome-ignore lint/a11y/noAutofocus: écran de verrouillage, le focus va à l'action principale
        autoFocus
      >
        {busy ? "Déverrouillage…" : "Déverrouiller"}
      </button>
      <p className="switch-line">
        <button type="button" className="link-button" disabled={busy} onClick={onSignOut}>
          Se déconnecter
        </button>
      </p>
    </section>
  );
}
