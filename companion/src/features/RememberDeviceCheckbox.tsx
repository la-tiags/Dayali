/**
 * Case opt-in « Rester déverrouillé sur cet appareil » (décochée par
 * défaut, décision Tiago 2026-12-11, docs/DAYALI-COMPAGNON.md §12.11).
 * L'avertissement est en mots simples et toujours visible : cocher, c'est
 * accepter que l'appareil déverrouillé donne accès aux données sans phrase
 * de passe. Verrouiller ou se déconnecter supprime la clé mémorisée.
 */
export function RememberDeviceCheckbox({
  checked,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="checkbox-line">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <strong>Rester déverrouillé sur cet appareil</strong>
        <span className="remember-device-warning">
          Toute personne ayant accès à cet appareil déverrouillé pourra lire vos données, sans
          phrase de passe. À ne cocher que sur un appareil personnel protégé par un code ou la
          biométrie. « Verrouiller » et la déconnexion suppriment cette clé de l'appareil.
        </span>
      </span>
    </label>
  );
}
