import { type CSSProperties, useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { photoOfTheDay } from "../../assets/home/photos";
import { isEndOfDayFadeState } from "../../components/layout/EndOfDayTransition";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { StatusBanners } from "../../components/ui/StatusBanners";
import { addDays } from "../../lib/agenda";
import { clearEndOfDayDraft } from "../../lib/contracts/end-of-day-draft";
import type { LocalDate } from "../../lib/contracts/types";
import { DEFAULT_DAY_START_HOUR, dayOfYear, formatLocalDate, logicalDay } from "../../lib/day";
import { readCachedHomePhoto } from "../../lib/home-photos";
import { formatClock, formatLocalDateLong, resolveTimeZone, systemTimeZone } from "../../lib/time";
import { useClock } from "../../lib/useClock";
import { useAppStore } from "../../stores/app.store";
import styles from "./EndOfDayScreen.module.css";
import { Starfield } from "./Starfield";
import { DoneStep } from "./steps/DoneStep";
import { ReviewStep } from "./steps/ReviewStep";
import { SummaryStep } from "./steps/SummaryStep";
import { TomorrowStep } from "./steps/TomorrowStep";
import { useEndOfDay } from "./useEndOfDay";

export interface EndOfDayScreenProps {
  now?: Date;
  timeZone?: string;
  locale?: string;
  logicalDate?: LocalDate;
}

/** Intensité de la nuit (voile + étoiles) à chaque étape : le ciel s'assombrit au fil du bilan. */
const NIGHT_BY_STEP = [0.15, 0.4, 0.7, 0.9] as const;

/** Durée de la sortie d'une étape avant l'entrée de la suivante (doit suivre la CSS). */
const STEP_EXIT_MS = 200;

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true;
}

/**
 * Clôture : le formulaire s'efface (500 ms), le ciel finit de tomber seul un instant, puis
 * « Bonne soirée » apparaît. Doit rester cohérent avec la CSS (`closingOut`).
 */
const CLOSING_MS = 950;

const STEP_TITLES = ["Accompli", "À régler", "Demain", "Bilan"] as const;

/**
 * Fin de journée : quatre étapes (accompli, à régler, demain, bilan). Les données et les
 * décisions vivent dans `useEndOfDay` ; chaque étape est un composant à part. Cet écran ne
 * garde que le décor, la navigation et les animations.
 */
export function EndOfDayScreen({
  now: injectedNow,
  timeZone: injectedTimeZone,
  locale: injectedLocale,
  logicalDate: injectedLogicalDate,
}: EndOfDayScreenProps) {
  const navigate = useNavigate();
  // Arrivée via le bouton « Fin de journée » : les éléments apparaissent en fondu lent.
  const slowEntry = isEndOfDayFadeState(useLocation().state);

  /** Classe + délai du fondu lent d'arrivée (rien du tout pour une arrivée directe). */
  const entryFade = (delayMs: number) =>
    slowEntry
      ? { className: styles.enterFade, style: { "--enter-delay": `${delayMs}ms` } as CSSProperties }
      : { className: "", style: undefined };

  /**
   * Corps d'étape : le fondu est porté par chaque panneau et non par le conteneur. Une opacité sur
   * le conteneur crée un « backdrop root » et supprimerait le `backdrop-filter` des panneaux
   * pendant toute l'animation (le flou n'arriverait qu'à la fin du fondu).
   */
  const stepEntryFade = (delayMs: number) =>
    slowEntry
      ? {
          className: styles.enterFadeChildren,
          style: { "--enter-delay": `${delayMs}ms` } as CSSProperties,
        }
      : { className: "", style: undefined };

  // Tous les hooks sont appelés sans condition, avant le retour anticipé.
  const now = useClock(30_000);
  const vault = useAppStore((state) => state.vault);
  const config = useAppStore((state) => state.config);
  const dayState = useAppStore((state) => state.dayState);
  const busy = useAppStore((state) => state.busy);
  const error = useAppStore((state) => state.error);
  const conflictCopy = useAppStore((state) => state.configConflictCopy);
  const reloadConfig = useAppStore((state) => state.reloadConfig);
  const dismissError = useAppStore((state) => state.dismissError);
  const endDay = useAppStore((state) => state.endDay);
  const reopenDay = useAppStore((state) => state.reopenDay);

  const effectiveNow = injectedNow ?? now;
  const resolvedZone = resolveTimeZone(injectedTimeZone ?? systemTimeZone());
  const timeZone = resolvedZone.timeZone;
  const locale = injectedLocale ?? config?.locale ?? "fr-FR";
  // Figée à l'ouverture de l'écran : si la journée logique change pendant le bilan (passage de
  // `dayStartHour`), la soirée en cours reste celle d'hier jusqu'au bout. DayRolloverWatcher
  // n'ouvre la journée suivante qu'une fois cet écran quitté.
  const [logicalDate] = useState<LocalDate>(
    () =>
      injectedLogicalDate ??
      (config && dayState
        ? logicalDay(effectiveNow, config.dayStartHour, timeZone)
        : formatLocalDate(effectiveNow, timeZone)),
  );
  const daySeed = dayOfYear(effectiveNow, timeZone);
  const bundledPhoto = photoOfTheDay(daySeed);
  const cachedPhoto = readCachedHomePhoto(logicalDate);
  const photoSrc = cachedPhoto?.src ?? bundledPhoto.src;
  const backgroundStyle = { backgroundImage: `url(${JSON.stringify(photoSrc)})` };
  const vaultRoot = vault?.root ?? "default-vault";
  const tomorrow = addDays(logicalDate, 1);

  const eod = useEndOfDay({
    vaultRoot,
    machineId: vault?.machineId ?? "machine",
    logicalDate,
    tomorrow,
    dayStartHour: config?.dayStartHour ?? DEFAULT_DAY_START_HOUR,
    timeZone,
  });

  const [step, setStep] = useState<number>(0);
  // La fin de journée de ce jour a déjà été faite sur cette machine (fichier machine du vault) :
  // on l'affiche « terminée ». Elle ne vaut que pour la journée de l'écran, figée à l'ouverture.
  const [completedAt, setCompletedAt] = useState<string | null>(() =>
    dayState?.ended && dayState.logicalDay === logicalDate ? dayState.lastDayEndedAt : null,
  );
  const [isFinished, setIsFinished] = useState(completedAt !== null);
  const [finishing, setFinishing] = useState(false);
  const [direction, setDirection] = useState<1 | -1>(1);
  const [leaving, setLeaving] = useState(false);
  const [closing, setClosing] = useState(false);
  // Pas d'animation de glissement à l'arrivée : l'écran entier apparaît déjà en fondu.
  const [animateSteps, setAnimateSteps] = useState(false);
  const leaveTimer = useRef<number | undefined>(undefined);
  const titleId = useId();

  // Chaque étape (et la clôture) s'ouvre en haut de page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on remonte à chaque changement d'étape.
  useEffect(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [step, isFinished]);

  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  /** Sortie en fondu de l'étape courante, puis entrée de la suivante. */
  const runAfterExit = (dir: 1 | -1, action: () => void) => {
    setDirection(dir);
    if (prefersReducedMotion()) {
      action();
      return;
    }
    setLeaving(true);
    leaveTimer.current = window.setTimeout(() => {
      action();
      setLeaving(false);
    }, STEP_EXIT_MS);
  };

  const goToStep = (target: number) => {
    if (leaving) return;
    setAnimateSteps(true);
    runAfterExit(target > step ? 1 : -1, () => setStep(target));
  };

  const handleCloseNavigation = useCallback(() => {
    navigate("/dashboard");
  }, [navigate]);

  /** Clôt la soirée. Tout est déjà enregistré : il ne reste qu'à le noter et à jouer la clôture. */
  const handleFinish = () => {
    if (finishing) return;
    setFinishing(true);
    void endDay(logicalDate, effectiveNow);
    clearEndOfDayDraft(vaultRoot, logicalDate);
    setCompletedAt(effectiveNow.toISOString());
    if (prefersReducedMotion()) {
      setIsFinished(true);
      setFinishing(false);
      return;
    }
    setClosing(true);
    leaveTimer.current = window.setTimeout(() => {
      setIsFinished(true);
      setClosing(false);
      setFinishing(false);
    }, CLOSING_MS);
  };

  /** Reprend la soirée là où elle a été close (ajouter une tâche oubliée, changer d'avis…). */
  const handleReopen = () => {
    void reopenDay(logicalDate, effectiveNow);
    setCompletedAt(null);
    setIsFinished(false);
    setStep(0);
    setAnimateSteps(false);
    eod.reload();
  };

  const banners = (
    <StatusBanners
      error={error}
      conflictCopy={conflictCopy}
      timeZoneWarning={resolvedZone.warning}
      reloading={busy}
      onReloadConfig={() => void reloadConfig()}
      onDismissError={dismissError}
    />
  );

  // Retour anticipé UNIQUEMENT après la déclaration de tous les hooks.
  if (!vault) {
    return <main className={styles.screen} aria-busy="true" />;
  }

  const lastStep = STEP_TITLES.length - 1;
  const nightLevel = isFinished || closing ? 1 : (NIGHT_BY_STEP[step] ?? 1);
  const screenStyle = { "--night": nightLevel } as CSSProperties;
  const completedClock =
    completedAt !== null ? formatClock(new Date(completedAt), timeZone, locale) : null;

  return (
    <div
      className={[styles.screen, isFinished ? styles.screenFinished : ""].filter(Boolean).join(" ")}
      style={screenStyle}
    >
      <div className={styles.background} aria-hidden="true" style={backgroundStyle} />
      <div className={styles.veil} aria-hidden="true" />
      <div className={styles.nightVeil} aria-hidden="true" />
      <Starfield shootingStars={isFinished || closing} />
      {banners ? <div className={styles.banners}>{banners}</div> : null}
      <main
        aria-labelledby={titleId}
        className={[styles.content, slowEntry ? styles.contentSlow : ""].filter(Boolean).join(" ")}
      >
        <div
          className={[
            styles.layout,
            isFinished ? styles.layoutFinished : "",
            closing ? styles.layoutClosing : "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {isFinished ? null : (
            <div
              className={[styles.topBar, entryFade(250).className].filter(Boolean).join(" ")}
              style={entryFade(250).style}
            >
              <Button
                variant="ghost"
                size="sm"
                onClick={handleCloseNavigation}
                aria-label="Retour au dashboard"
              >
                <Icon name="arrowLeft" size={14} />
                Retour au dashboard
              </Button>
            </div>
          )}

          <header
            className={[styles.header, entryFade(550).className].filter(Boolean).join(" ")}
            style={entryFade(550).style}
          >
            <p className={styles.eyebrow}>
              {isFinished ? "Fin de journée terminée" : "Fin de journée"} ·{" "}
              {formatLocalDateLong(logicalDate, locale)}
            </p>
            <h1 id={titleId} className={styles.title}>
              {isFinished ? "Bonne soirée" : "Fin de journée"}
            </h1>
            {isFinished ? null : (
              <ol className={styles.stepper} aria-label="Progression">
                {STEP_TITLES.map((label, index) => (
                  <li
                    key={label}
                    className={[
                      styles.stepDot,
                      index === step ? styles.stepDotActive : "",
                      index < step ? styles.stepDotDone : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    aria-current={index === step ? "step" : undefined}
                  >
                    <span className={styles.stepNumber}>{index + 1}</span>
                    <span className={styles.stepName}>{label}</span>
                  </li>
                ))}
              </ol>
            )}
          </header>

          {eod.loadError ? (
            <div role="alert" className={styles.alertBox}>
              Erreur de chargement : {eod.loadError}
            </div>
          ) : null}

          {eod.loading ? null : (
            <>
              {isFinished ? null : (
                <div
                  key={step}
                  style={animateSteps ? undefined : stepEntryFade(850).style}
                  className={[
                    styles.stepBody,
                    !animateSteps
                      ? stepEntryFade(850).className
                      : leaving
                        ? direction === 1
                          ? styles.stepLeaveForward
                          : styles.stepLeaveBack
                        : direction === 1
                          ? styles.stepEnterForward
                          : styles.stepEnterBack,
                  ].join(" ")}
                >
                  {step === 0 ? <DoneStep done={eod.done} /> : null}
                  {step === 1 ? (
                    <ReviewStep
                      reminders={eod.toReview}
                      abandoned={eod.abandonedTonight}
                      untouchedCount={eod.untouchedCount}
                      intents={eod.intents}
                      taskErrors={eod.taskErrors}
                      logicalDate={logicalDate}
                      tomorrow={tomorrow}
                      locale={locale}
                      onReport={eod.report}
                    />
                  ) : null}
                  {step === 2 ? (
                    <TomorrowStep
                      tomorrow={tomorrow}
                      locale={locale}
                      events={eod.calendarTomorrow}
                      tasks={eod.tomorrowTasks}
                      createdTaskIds={eod.createdTaskIds}
                      intents={eod.intents}
                      lists={eod.lists}
                      targetListId={eod.targetListId}
                      onTargetListChange={eod.setTargetListId}
                      onAdd={eod.addTomorrowTask}
                      onRemove={eod.removeCreatedTask}
                      error={eod.quickAddError}
                      busy={eod.quickAddBusy}
                    />
                  ) : null}
                  {step === 3 ? (
                    <SummaryStep
                      doneCount={eod.done.length}
                      postponedCount={eod.postponedCount}
                      abandonedCount={eod.abandonedCount}
                      addedCount={eod.addedCount}
                    />
                  ) : null}
                </div>
              )}

              {isFinished ? (
                <div className={styles.finishedBack}>
                  {completedClock ? (
                    <p className={styles.finishedMeta}>Terminée à {completedClock}.</p>
                  ) : null}
                  <div className={styles.finishedActions}>
                    <Button size="sm" variant="ghost" onClick={handleCloseNavigation}>
                      Retour au dashboard
                    </Button>
                    <Button size="sm" variant="ghost" onClick={handleReopen}>
                      Rouvrir la fin de journée
                    </Button>
                  </div>
                </div>
              ) : (
                <div
                  className={[styles.stepNavSlot, entryFade(1150).className]
                    .filter(Boolean)
                    .join(" ")}
                  style={entryFade(1150).style}
                >
                  <div className={styles.navFade} aria-hidden="true" />
                  <div className={styles.stepNav}>
                    {step > 0 ? (
                      <Button variant="ghost" onClick={() => goToStep(step - 1)}>
                        <Icon name="arrowLeft" size={14} />
                        Précédent
                      </Button>
                    ) : (
                      <span />
                    )}
                    {step < lastStep ? (
                      <Button variant="primary" onClick={() => goToStep(step + 1)}>
                        Suivant
                        <Icon name="arrowRight" size={14} />
                      </Button>
                    ) : (
                      <Button
                        variant="primary"
                        className={styles.finishButton}
                        disabled={finishing}
                        onClick={handleFinish}
                      >
                        <Icon name="moon" size={14} />
                        Bonne soirée
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
