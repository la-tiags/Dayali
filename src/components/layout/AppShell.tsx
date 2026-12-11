import { type MouseEvent, type ReactNode, useState } from "react";
import { NavLink, useNavigate } from "react-router";
import { CarryOverPrompt } from "../../features/day/CarryOverPrompt";
import { Icon } from "../ui/Icon";
import { SkipLink } from "../ui/SkipLink";
import styles from "./AppShell.module.css";
import { END_OF_DAY_FADE_STATE, EndOfDayTransition } from "./EndOfDayTransition";
import { useFeedAutoRefresh } from "./useFeedAutoRefresh";

export interface AppShellProps {
  vaultName: string;
  banners?: ReactNode;
  onOpenVaultChooser: () => void;
  /** Laisse le contenu occuper toute la largeur (calendrier plein cadre). */
  wide?: boolean;
  children: ReactNode;
}

/** Coquille des écrans vault ouvert : sidebar latérale responsive, navigation clavier, bandeaux persistants. */
export function AppShell({
  vaultName,
  banners,
  onOpenVaultChooser,
  wide = false,
  children,
}: AppShellProps) {
  const navigate = useNavigate();
  const [isTransitioning, setIsTransitioning] = useState(false);
  useFeedAutoRefresh();

  const handleGoEndOfDay = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    setIsTransitioning(true);
  };

  return (
    <div className={styles.shell}>
      <CarryOverPrompt />
      {isTransitioning ? (
        <EndOfDayTransition
          onCovered={() => navigate("/end-of-day", { state: END_OF_DAY_FADE_STATE })}
        />
      ) : null}
      <SkipLink />
      <aside className={styles.sidebar} aria-label="Navigation principale et vault">
        <div className={styles.topSection}>
          <NavLink
            to="/today"
            state={{ reviewHome: true }}
            className={({ isActive }) =>
              [styles.backHomeLink, isActive ? styles.active : ""].filter(Boolean).join(" ")
            }
            aria-label="Démarrage de journée"
          >
            <Icon name="arrowLeft" className={styles.backArrow} />
            {/* Navigation basse téléphone : soleil + libellé court (CSS ≤ 48 rem). */}
            <Icon name="sun" className={styles.todayIcon} />
            <span className={styles.backLabel}>
              <span className={styles.backLabelLong}>Démarrage de journée</span>
              <span className={styles.backLabelShort}>Aujourd'hui</span>
            </span>
          </NavLink>
          {vaultName !== "Dayali" && (
            <div className={styles.vaultInfo}>
              <span className={styles.vaultName} title={vaultName}>
                {vaultName}
              </span>
              <button
                type="button"
                className={styles.vaultChangeBtn}
                onClick={onOpenVaultChooser}
                title="Changer de vault"
                aria-label="Changer de vault"
              >
                <Icon name="folder" className={styles.icon} />
                <span className={styles.vaultChangeLabel}>Changer</span>
              </button>
            </div>
          )}
        </div>

        <nav className={styles.nav} aria-label="Modules Dayali">
          <NavLink to="/dashboard" className={styles.navLink ?? ""} aria-label="Dashboard">
            <Icon name="dashboard" className={styles.navIcon} />
            <span className={styles.navText}>Dashboard</span>
          </NavLink>
          <NavLink to="/calendar" className={styles.navLink ?? ""} aria-label="Agenda">
            <Icon name="calendar" className={styles.navIcon} />
            <span className={styles.navText}>Agenda</span>
          </NavLink>
          <NavLink to="/reminders" className={styles.navLink ?? ""} aria-label="Rappels">
            <Icon name="reminders" className={styles.navIcon} />
            <span className={styles.navText}>Rappels</span>
          </NavLink>
        </nav>

        <div className={styles.footer}>
          <NavLink
            to="/end-of-day"
            onClick={handleGoEndOfDay}
            className={({ isActive }) =>
              [styles.endOfDayLink, isActive ? styles.active : ""].filter(Boolean).join(" ")
            }
            aria-label="Fin de journée"
          >
            <Icon name="moon" className={styles.navIcon} />
            <span className={styles.navText}>Fin de journée</span>
          </NavLink>
          <NavLink to="/settings" className={styles.navLink ?? ""} aria-label="Réglages">
            <Icon name="settings" className={styles.navIcon} />
            <span className={styles.navText}>Réglages</span>
          </NavLink>
        </div>
      </aside>
      <div className={styles.contentArea}>
        {banners ? (
          <div className={wide ? `${styles.banners} ${styles.wide}` : styles.banners}>
            {banners}
          </div>
        ) : null}
        <main className={styles.main} id="contenu" tabIndex={-1}>
          <div className={wide ? `${styles.content} ${styles.wide}` : styles.content}>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
