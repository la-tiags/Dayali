import { useId, useState } from "react";
import { Button } from "../../components/ui/Button";
import { DelayedStatus } from "../../components/ui/DelayedStatus";
import { SettingToggle } from "../../components/ui/SettingToggle";
import { getWebShellActions, isWebShell } from "../../lib/capabilities";
import type { NotificationSettings as NotificationSettingsValue } from "../../lib/notifications";
import {
  ACCENT_GROUPS,
  DEFAULT_ACCENT,
  normalizeAccent,
  THEME_OPTIONS,
  type ThemeChoice,
} from "../../lib/theme";
import { UpdatesPanel } from "../updates/UpdatesPanel";
import { CalendarFeedsPanel } from "./CalendarFeedsPanel";
import { NotificationSettings, type NotificationSettingsPatch } from "./NotificationSettings";
import styles from "./SettingsScreen.module.css";
import { SyncPanel } from "./SyncPanel";

export interface SettingsScreenProps {
  vaultName: string;
  vaultPath: string;
  openDashboardOnLaunch: boolean;
  theme?: ThemeChoice;
  accentColor?: string;
  /** L'accent vient de Réglages Système plutôt que d'une pastille. */
  followSystemAccent?: boolean;
  /** Accent du système lu sur la machine, `null` si indisponible. */
  systemAccentColor?: string | null;
  busy?: boolean;
  onOpenDashboardOnLaunchChange?: (value: boolean) => void;
  onThemeChange?: (value: ThemeChoice) => void;
  onAccentColorChange?: (value: string) => void;
  onFollowSystemAccentChange?: (value: boolean) => void;
  notifications?: NotificationSettingsValue;
  onNotificationsChange?: (patch: NotificationSettingsPatch) => void;
  onOpenVaultChooser?: () => void;
  version?: string;
}

export function SettingsScreen({
  vaultName,
  vaultPath,
  openDashboardOnLaunch,
  theme = "auto",
  accentColor = DEFAULT_ACCENT,
  followSystemAccent = false,
  systemAccentColor = null,
  busy = false,
  onOpenDashboardOnLaunchChange,
  onThemeChange,
  onAccentColorChange,
  onFollowSystemAccentChange,
  notifications,
  onNotificationsChange,
  onOpenVaultChooser,
  version = "0.1.0",
}: SettingsScreenProps) {
  const titleId = useId();
  const vaultSectionId = useId();
  const prefsSectionId = useId();
  const appearanceSectionId = useId();
  const followSystemId = useId();
  const currentAccent = normalizeAccent(accentColor);
  const calendarsSectionId = useId();
  const syncSectionId = useId();
  const notificationsSectionId = useId();
  const updatesSectionId = useId();
  const sessionSectionId = useId();
  const aboutSectionId = useId();
  const launchToggleId = useId();
  // Coquille web : vault local, flux ICS, liaison de synchro, notifications
  // natives et mises à jour n'ont pas d'équivalent navigateur — sections
  // masquées plutôt que simulées (docs/DAYALI-COMPAGNON.md §12.8).
  const web = isWebShell();
  // Actions de session enregistrées par la coquille web (verrouiller,
  // retirer cet appareil, approuver un appairage, se déconnecter) :
  // absentes sur bureau, où elles n'ont pas de sens. Les deux actions
  // d'appairage/retrait sont lues de façon tolérante : la coquille web les
  // fournit, un ancien enregistrement sans elles n'affiche que le reste.
  const webActions = web
    ? (getWebShellActions() as
        | (ReturnType<typeof getWebShellActions> & {
            onRemoveDevice?: () => void;
            onApprovePairing?: () => void;
          })
        | null)
    : null;
  const [confirmRemoveDevice, setConfirmRemoveDevice] = useState(false);

  return (
    <section className={styles.screen} aria-labelledby={titleId}>
      <header className={styles.header}>
        <div className={styles.titleBlock}>
          <h1 className={styles.title} id={titleId}>
            Réglages
          </h1>
          <p className={styles.meta}>
            {web
              ? "Configuration de l'application sur cet appareil."
              : "Configuration de l'application et gestion du vault actif."}
          </p>
        </div>
      </header>

      {web ? null : (
        <section className={styles.card} aria-labelledby={vaultSectionId}>
          <h2 className={styles.sectionTitle} id={vaultSectionId}>
            Vault actuel
          </h2>
          <div className={styles.vaultDetails}>
            <div className={styles.vaultInfo}>
              <p className={styles.vaultNameLabel}>
                Nom : <strong>{vaultName}</strong>
              </p>
              <p className={styles.vaultPathLabel}>
                Chemin : <code className={styles.code}>{vaultPath}</code>
              </p>
            </div>
            <div className={styles.vaultActions}>
              <Button size="sm" variant="secondary" onClick={onOpenVaultChooser} disabled={busy}>
                Changer de vault
              </Button>
            </div>
          </div>
        </section>
      )}

      <section className={styles.card} aria-labelledby={prefsSectionId}>
        <h2 className={styles.sectionTitle} id={prefsSectionId}>
          Préférences de l'application
        </h2>
        <SettingToggle
          id={launchToggleId}
          label="Ouvrir directement le dashboard"
          description="Au lancement, afficher le dashboard même si la journée n'a pas encore démarré sur cette machine."
          checked={openDashboardOnLaunch}
          disabled={busy || !onOpenDashboardOnLaunchChange}
          onChange={(value) => onOpenDashboardOnLaunchChange?.(value)}
        />
        <p className={styles.hint}>
          Sans l'accueil, les tâches non terminées de la veille sont proposées dans une fenêtre au
          début de chaque nouvelle journée ; fermer cette fenêtre les abandonne.
        </p>
      </section>

      <section className={styles.card} aria-labelledby={appearanceSectionId}>
        <h2 className={styles.sectionTitle} id={appearanceSectionId}>
          Apparence
        </h2>
        <fieldset className={styles.appearanceGroup}>
          <legend className={styles.groupLegend}>Thème</legend>
          <div className={styles.choiceRow}>
            {THEME_OPTIONS.map((option) => (
              <Button
                key={option.value}
                size="sm"
                variant={theme === option.value ? "primary" : "secondary"}
                aria-pressed={theme === option.value}
                disabled={busy || !onThemeChange}
                onClick={() => onThemeChange?.(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <p className={styles.hint}>« Automatique » suit l'apparence de macOS.</p>
        </fieldset>
        {ACCENT_GROUPS.map((group) => (
          <fieldset className={styles.appearanceGroup} key={group.id}>
            <legend className={styles.groupLegend}>{group.label}</legend>
            <div className={styles.swatchGrid}>
              {group.presets.map((preset) => {
                const selected = !followSystemAccent && currentAccent === preset.accent;
                return (
                  <Button
                    key={preset.id}
                    size="sm"
                    variant={selected ? "primary" : "secondary"}
                    aria-pressed={selected}
                    disabled={busy || followSystemAccent || !onAccentColorChange}
                    onClick={() => onAccentColorChange?.(preset.accent)}
                  >
                    <span
                      className={styles.swatch}
                      style={{ backgroundColor: preset.accent }}
                      aria-hidden="true"
                    />
                    {preset.label}
                  </Button>
                );
              })}
            </div>
          </fieldset>
        ))}
        <p className={styles.hint}>
          Le fond chaud ne change pas ; seules les touches d'accent varient.
        </p>
        <SettingToggle
          id={followSystemId}
          label="Suivre la couleur du système"
          description={
            systemAccentColor
              ? `Utiliser l'accent de Réglages Système (${systemAccentColor}) à la place d'une pastille.`
              : "Indisponible sur cette plateforme : choisis une pastille."
          }
          checked={followSystemAccent}
          disabled={busy || !systemAccentColor || !onFollowSystemAccentChange}
          onChange={(value) => onFollowSystemAccentChange?.(value)}
        />
      </section>

      {web ? null : (
        <>
          <section className={styles.card} aria-labelledby={calendarsSectionId}>
            <h2 className={styles.sectionTitle} id={calendarsSectionId}>
              Calendriers en ligne
            </h2>
            <CalendarFeedsPanel />
          </section>

          <section className={styles.card} aria-labelledby={syncSectionId}>
            <h2 className={styles.sectionTitle} id={syncSectionId}>
              Synchronisation (DayaliCompagnon)
            </h2>
            <SyncPanel />
          </section>

          <section className={styles.card} aria-labelledby={notificationsSectionId}>
            <h2 className={styles.sectionTitle} id={notificationsSectionId}>
              Notifications
            </h2>
            {notifications ? (
              <NotificationSettings
                settings={notifications}
                disabled={busy}
                onChange={onNotificationsChange}
              />
            ) : (
              <DelayedStatus>
                <p className={styles.hint}>Chargement des préférences…</p>
              </DelayedStatus>
            )}
          </section>

          <section className={styles.card} aria-labelledby={updatesSectionId}>
            <h2 className={styles.sectionTitle} id={updatesSectionId}>
              Mises à jour
            </h2>
            <UpdatesPanel />
          </section>
        </>
      )}

      {webActions ? (
        <section className={styles.card} aria-labelledby={sessionSectionId}>
          <h2 className={styles.sectionTitle} id={sessionSectionId}>
            Session
          </h2>
          <p className={styles.hint}>
            La clé de chiffrement vit sur cet appareil, sans phrase de passe. Verrouiller est une
            confidentialité temporaire : la clé est effacée de la mémoire, mais le prochain
            chargement la restaure automatiquement. Retirer cet appareil la supprime durablement :
            il faudra le réappairer depuis un appareil déverrouillé, ou utiliser la phrase de
            secours. Se déconnecter ferme aussi la session du compte.
          </p>
          {confirmRemoveDevice && webActions.onRemoveDevice ? (
            <>
              <p className={styles.hint} role="alert">
                Retirer cet appareil supprime sa clé de chiffrement. Si c'est votre seul appareil et
                que vous n'avez pas la phrase de secours (12 mots), vos données synchronisées
                deviendront illisibles.
              </p>
              <div className={styles.sessionActions}>
                <Button variant="secondary" onClick={() => setConfirmRemoveDevice(false)}>
                  Annuler
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    setConfirmRemoveDevice(false);
                    webActions.onRemoveDevice?.();
                  }}
                >
                  Retirer cet appareil
                </Button>
              </div>
            </>
          ) : (
            <div className={styles.sessionActions}>
              <Button variant="secondary" onClick={webActions.onLock}>
                Verrouiller
              </Button>
              {webActions.onApprovePairing ? (
                <Button variant="secondary" onClick={webActions.onApprovePairing}>
                  Ajouter un appareil
                </Button>
              ) : null}
              {webActions.onRemoveDevice ? (
                <Button variant="secondary" onClick={() => setConfirmRemoveDevice(true)}>
                  Retirer cet appareil
                </Button>
              ) : null}
              <Button variant="ghost" onClick={webActions.onSignOut}>
                Se déconnecter
              </Button>
            </div>
          )}
        </section>
      ) : null}

      <section className={styles.card} aria-labelledby={aboutSectionId}>
        <h2 className={styles.sectionTitle} id={aboutSectionId}>
          Informations et crédits
        </h2>
        <div className={styles.aboutContent}>
          <p className={styles.versionText}>
            {web ? "DayaliCompagnon — interface web" : `Dayali — Version ${version}`}
          </p>
          <p className={styles.legalText}>
            {web
              ? "Poste de pilotage personnel. Vos rappels sont chiffrés de bout en bout."
              : "Poste de pilotage personnel. Tous les fichiers vivent dans votre vault local."}
          </p>
          <div className={styles.creditsBlock} data-testid="settings-credits">
            <h3 className={styles.creditsTitle}>Crédits et licences</h3>
            <ul className={styles.creditsList}>
              <li>Police Lora : SIL Open Font License 1.1 (OFL)</li>
              <li>
                Photos d'accueil (mode bundlé) : Salvatore Gerace, Romain Guy, David Marcu, Agnes
                Monkelbaan — CC0 1.0 Universal
              </li>
            </ul>
          </div>
        </div>
      </section>
    </section>
  );
}
