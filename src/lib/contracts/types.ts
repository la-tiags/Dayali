/**
 * Contrats TypeScript consommés par l'UI à l'étape (a).
 *
 * TODO(a) : ces types sont des **types minimaux locaux** en attendant les schémas
 * Zod générés (`src/lib/schemas/generated/`, produits par
 * `scripts/generate-contracts.mjs` depuis `docs/schemas/*.schema.json`, cf.
 * docs/PLAN.md §1.8 et §5.10). Dès que les fichiers générés existent, remplacer :
 *
 *   export type Config = z.infer<typeof configSchema>;
 *   export type MachineFile = z.infer<typeof machineSchema>;
 *   export type MachineLocal = z.infer<typeof machineLocalSchema>;
 *
 * Aucun de ces types n'est une seconde source de vérité : ils décrivent
 * uniquement les champs lus/écrits par l'écran d'accueil de l'étape (a).
 */

import type { ReminderHistoryEntry } from "./end-of-day";

export type IsoDateTime = string; // UTC RFC 3339, ex. 2026-10-26T21:42:00.000Z
export type LocalDate = string; // YYYY-MM-DD
export type LocalTime = string; // HH:mm
export type MachineId = string; // UUIDv7
export type Sha256 = string; // 64 hex minuscules

export type Module = "agenda" | "reminders" | "journal" | "projects";

export interface VaultInfo {
  /** Chemin absolu local du vault. */
  readonly root: string;
  readonly name: string;
  readonly machineId: MachineId;
  readonly configRevision: Sha256;
}

export interface WidgetLayout {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WidgetPlacement {
  readonly id: string;
  readonly module: Module;
  readonly viewId: string;
  readonly title?: string;
  readonly layout: WidgetLayout;
  readonly enabled: boolean;
}

export interface SavedView {
  readonly id: string;
  readonly module: Module;
  readonly name: string;
  readonly icon?: string;
  readonly origin: "user" | "widget";
  readonly filter: Record<string, unknown>;
  readonly sort?: { field: string; direction: "asc" | "desc" };
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
}

/**
 * Sous-ensemble de `.dayali/config.json` (schéma canonique :
 * `docs/schemas/config.schema.json`). Les autres champs existent sur disque et
 * arriveront avec le contrat généré : l'UI de (a) ne les lit pas.
 */
export interface Config {
  readonly schemaVersion: number;
  readonly dayStartHour: number;
  readonly openDashboardOnLaunch: boolean;
  readonly locale: string;
  readonly weekStartsOn: 0 | 1 | 6;
  readonly dashboard: {
    readonly columns: 12;
    readonly rowHeight: number;
    readonly widgets: WidgetPlacement[];
  };
  readonly views: SavedView[];
  readonly quotes?: {
    readonly mode?: "api-preferred" | "bundled-only" | "custom-only";
    readonly api?: { readonly provider?: "none" | "wikiquote" };
    readonly refreshHour?: number;
    readonly includeCustom?: boolean;
    readonly pinnedIds?: readonly string[];
  };
  readonly notifications?: {
    readonly lateNight?: { readonly enabled?: boolean; readonly afterHour?: number };
    readonly dueReminders?: { readonly enabled?: boolean };
    readonly dayStart?: { readonly enabled?: boolean; readonly hour?: number };
    readonly events?: { readonly enabled?: boolean; readonly minutesBefore?: number };
    readonly reminders?: { readonly enabled?: boolean; readonly digestHour?: number };
  };
  readonly appearance: {
    /** Thème de l'interface. `auto` suit le système. */
    readonly theme?: "auto" | "light" | "dark" | "amoled";
    /** Couleur d'accent `#rrggbb` appliquée par src/lib/theme.ts. */
    readonly accentColor?: string;
    readonly greeting: { variants: boolean };
    readonly homeImage?: {
      readonly mode?: "bundled" | "folder" | "unsplash";
      readonly unsplashQuery?: string | null;
      readonly showCredit?: boolean;
      readonly dim?: number;
    };
  };
}

/** `.dayali/machines/<machineId>.json` — état local, jamais dans `config.json`. */
export interface LocalState {
  readonly lastDayStartDate: LocalDate | null;
  readonly lastDayStartedAt: IsoDateTime | null;
  /** Journée logique dont la fin de journée a été faite sur cette machine. */
  readonly lastDayEndDate: LocalDate | null;
  readonly lastDayEndedAt: IsoDateTime | null;
  readonly lateNightShownFor: LocalDate | null;
  readonly reminderHistory: readonly ReminderHistoryEntry[];
  readonly homeImageFolder: string | null;
  readonly lastFullScanAt: IsoDateTime | null;
}

/** `machine.json` HORS vault (schéma `machine-local`). */
export interface MachineLocal {
  readonly schemaVersion: number;
  readonly machineId: MachineId;
  readonly createdAt: IsoDateTime;
  readonly lastVaultPath: string | null;
  readonly recentVaults: readonly string[];
}

/**
 * Référence d'un fichier du vault (docs/PLAN.md §5.1). Utilisée pour les
 * préconditions : `hash` est la version attendue, jamais une révision de config.
 */
export interface FileRef {
  readonly relPath: string;
  readonly hash: Sha256;
  readonly size: number;
  readonly mtime: IsoDateTime;
}

export interface ConfigSnapshot {
  readonly config: Config;
  readonly revision: Sha256;
  /** Chemin relatif d'une copie `.conflict-*`, si une divergence a eu lieu. */
  readonly conflictCopy: string | null;
}

/** Statut d'un flux iCal externe (lecture seule, cache hors vault). */
export interface FeedStatus {
  readonly feedId: string;
  readonly url: string;
  readonly lastFetchedAt: IsoDateTime | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly eventsCount: number;
  readonly error: string | null;
}

export interface DayState {
  readonly logicalDay: LocalDate;
  readonly dayStartHour: number;
  readonly started: boolean;
  readonly lastDayStartedAt: IsoDateTime | null;
  /** La fin de journée (bilan du soir) de cette journée logique est faite sur cette machine. */
  readonly ended: boolean;
  readonly lastDayEndedAt: IsoDateTime | null;
  readonly lateNightShownFor: LocalDate | null;
  readonly carryOverCandidates: readonly Reminder[];
  /**
   * Avertissements de lecture des rappels : un fichier illisible est ignoré
   * pour le calcul des reports, jamais réécrit ni supprimé, et signalé ici.
   * Recalculés à la lecture, jamais persistés ; vide si tout est lisible.
   */
  readonly carryOverWarnings: readonly string[];
}

/**
 * Point temporel d'un événement : journée entière (`date`, sans heure ni UTC,
 * `end` exclusif comme `DTEND;VALUE=DATE`) ou horaire (`dateTime` en UTC + fuseau
 * d'origine IANA). Discriminé union : `date` présent ⇔ événement toute la journée.
 */
export type EventTimePoint =
  | { readonly date: LocalDate }
  | { readonly dateTime: IsoDateTime; readonly timeZone: string };

/** État d'un événement local (`calendar/<eventId>.ics`) — modèle interne persisté. */
export interface LocalCalendarEvent {
  readonly id: string;
  readonly uid: string;
  readonly calendarId: string;
  readonly title: string;
  readonly description: string | null;
  readonly location: string | null;
  readonly allDay: boolean;
  readonly start: EventTimePoint;
  readonly end: EventTimePoint;
  readonly projectId: string | null;
  readonly machineId: string | null;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
  readonly sequence: number;
  readonly status: CalendarStatus;
}

export type CalendarStatus = "confirmed" | "tentative" | "cancelled";

/**
 * Occurrence éphémère d'un flux iCal externe (cache hors vault, jamais persistée).
 * Jamais validée par `calendar-event.schema.json` ; `calendar_save` la refuse.
 */
export interface FeedOccurrence {
  readonly calendarId: string;
  readonly uid: string;
  readonly seriesUid: string;
  readonly occurrenceStart: EventTimePoint | IsoDateTime | LocalDate;
  readonly isRecurring: boolean;
  readonly readOnly: true;
  readonly title: string;
  readonly description: string | null;
  readonly location: string | null;
  readonly allDay: boolean;
  readonly start: EventTimePoint;
  readonly end: EventTimePoint;
  readonly status: CalendarStatus;
  readonly projectId: string | null;
  /** Nom du calendrier abonné d'où vient l'occurrence. */
  readonly calendarName?: string;
  /** Couleur `#RRGGBB` choisie pour ce calendrier. */
  readonly calendarColor?: string;
}

/** Note personnelle attachée à une occurrence de flux externe (stockée dans le vault). */
export interface FeedNote {
  readonly schemaVersion: number;
  /** Clé stable `calendarId|seriesUid|début` ; jamais un chemin de fichier. */
  readonly key: string;
  readonly text: string;
  readonly updatedAt: IsoDateTime;
  readonly machineId: MachineId;
  /** Hash de la version lue, requis pour modifier ou supprimer. */
  readonly revision?: Sha256;
}

export interface FeedNotesResult {
  readonly items: readonly FeedNote[];
  readonly warnings: readonly string[];
}

/** Confidentialité déclarée d'un calendrier abonné par URL. */
export type FeedVisibility = "public" | "private";

/**
 * Calendrier iCal auquel on est abonné par URL (lecture seule). Propre à la machine : il n'est
 * jamais écrit dans le vault. L'adresse d'un calendrier privé est, pour l'instant, stockée en
 * clair sur cet ordinateur (le coffre chiffré n'existe pas encore).
 */
export interface CalendarFeed {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly visibility: FeedVisibility;
  readonly color: string | null;
  readonly addedAt: IsoDateTime;
  readonly lastFetchedAt: IsoDateTime | null;
  readonly eventsCount: number;
  readonly error: string | null;
}

/** Entrée de `calendar_feed_add`. */
export interface FeedAddInput {
  readonly name: string;
  readonly url: string;
  readonly visibility: FeedVisibility;
  readonly color?: string | null;
}

/** Type d'affichage commun Agenda : local (écrivable) ou flux (lecture seule). */
export type CalendarItem = LocalCalendarEvent | FeedOccurrence;

/**
 * Résultat de `calendar_list` : événements de la fenêtre demandée et
 * avertissements sur les fichiers ignorés à la lecture (jamais réécrits).
 */
export interface CalendarListResult {
  readonly items: readonly CalendarItem[];
  readonly warnings: readonly string[];
}

/** Statut d'un rappel (`open` | `done` | `cancelled`). */
export type ReminderStatus = "open" | "done" | "cancelled" | "abandoned";

/**
 * Récurrence — réservée V2 (le writer V1 persiste toujours `null`). Le reader
 * tolère un objet ; aucune occurrence n'est générée en V1.
 */
export interface ReminderRecurrence {
  readonly frequency: "daily" | "weekly" | "monthly" | "yearly";
  readonly interval: number;
  readonly weekdays: readonly number[];
  readonly untilDate: LocalDate | null;
  readonly count: number | null;
  readonly timeZone: string;
}

/** Rappel persisté (`reminders/<reminderId>.json`). */
export interface Reminder {
  readonly schemaVersion: number;
  readonly id: string;
  readonly listId: string;
  readonly title: string;
  readonly notes: string | null;
  readonly status: ReminderStatus;
  readonly dueDate: LocalDate | null;
  readonly dueTime: LocalTime | null;
  readonly dueTimeZone: string | null;
  readonly projectId: string | null;
  readonly completedAt: IsoDateTime | null;
  readonly abandonedAt?: IsoDateTime | null;
  readonly priority?: "low" | "medium" | "high" | null;
  readonly recurrence: ReminderRecurrence | null;
  readonly sortKey: string | null;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
  readonly machineId: string;
}

/** Liste de rappels (`reminders/lists/<listId>.json`). « Ma journée » n'est pas une liste stockée. */
export interface ReminderList {
  readonly schemaVersion: number;
  readonly id: string;
  readonly name: string;
  readonly color: string | null;
  readonly order: number;
  readonly archived: boolean;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
  readonly machineId: string;
}

/**
 * Filtre de rappels V1 (défini par une vue enregistrée ou par « Ma journée »).
 * `dueWithinDays: 0` = échéances ≤ jour logique courant, retards inclus.
 */
export interface RemindersFilter {
  readonly statuses?: readonly ReminderStatus[];
  readonly listIds?: readonly string[];
  readonly dueWithinDays?: number;
}

export interface AgendaFilter {
  readonly rangeDays?: number;
  readonly includeAllDay?: boolean;
  readonly projectIds?: readonly string[];
}

/** Statut du module Agenda / Rappels (chargement, succès, vide, erreur). */
export type ModuleStatus = "idle" | "loading" | "ready" | "error";

/**
 * Liaison de synchronisation DayaliCompagnon (`.dayali/sync.json`, voir
 * `docs/schemas/sync.schema.json`). Ne contient **aucun jeton** : la session
 * vit dans le trousseau du système de chaque machine.
 */
export interface SyncBinding {
  readonly schemaVersion: number;
  readonly linked: boolean;
  readonly supabaseUrl: string | null;
  readonly anonKey: string | null;
  readonly userId: string | null;
  readonly vaultId: string;
  readonly lastPushAt: IsoDateTime | null;
  readonly lastPullAt: IsoDateTime | null;
  readonly knownRemoteIds: readonly string[];
  /** Préférences synchronisées (§12.13) : updated_at serveur dernière version vue. */
  readonly preferencesSyncedAt?: IsoDateTime | null;
  /** Changement local de préférences en attente d'envoi (file hors ligne). */
  readonly preferencesDirtyAt?: IsoDateTime | null;
  readonly updatedAt: IsoDateTime;
}

/** État de la liaison tel que l'affiche Réglages (sans jamais exposer un jeton). */
export interface SyncStatus {
  readonly linked: boolean;
  readonly supabaseHost: string | null;
  readonly userId: string | null;
  /** `false` sur une autre machine même si le vault est lié : reconnexion nécessaire. */
  readonly sessionPresent: boolean;
  /**
   * Clé E2E présente en mémoire, prête à synchroniser. `false` = la
   * synchronisation du contenu refuse (jamais d'envoi en clair). Après un
   * verrouillage de confidentialité, le prochain statut la restaure depuis
   * l'appareil sans secret.
   */
  readonly encryptionUnlocked: boolean;
  /**
   * Clé de données présente sur cet appareil (trousseau système au bureau,
   * liée au couple vault + compte). Depuis la refonte du modèle de clés
   * (2026-12-11), elle y est toujours stockée à la création, à l'appairage,
   * à la récupération ou à la transition : il n'y a plus de phrase de passe
   * ni d'opt-in. « Retirer cet appareil », délier, changer de compte ou de
   * vault la suppriment.
   */
  readonly encryptionOnDevice: boolean;
  readonly lastSyncedAt: IsoDateTime | null;
  readonly knownRemoteCount: number;
}

/**
 * État du chiffrement E2E du compte sur cet appareil :
 * - `not-configured` : aucun enregistrement de clés (premier appareil) ;
 * - `pairing-required` : des clés existent, mais pas sur cet appareil
 *   (appairage depuis un appareil déverrouillé, ou phrase de secours) ;
 * - `legacy-transition` : ancien enregistrement avec enveloppe phrase de
 *   passe, clé absente de cet appareil (transition expliquée, une fois) ;
 * - `ready` : clé sur cet appareil, synchronisation possible.
 */
export type SyncEncryptionState =
  | "not-configured"
  | "pairing-required"
  | "legacy-transition"
  | "ready";

export interface SyncEncryptionStatus {
  readonly state: SyncEncryptionState;
  /**
   * `true` si le serveur porte encore l'ancienne enveloppe phrase de passe
   * (enregistrement v1). Même à l'état `ready`, la transition reste à
   * proposer pour la supprimer.
   */
  readonly legacyPassphraseEnvelope: boolean;
  /**
   * Avertissement non bloquant (ex. transition réussie localement mais
   * suppression de l'enveloppe serveur échouée : jamais d'enfermement).
   */
  readonly warning: string | null;
}

/** Résultat de la configuration initiale : phrase de secours, affichée une fois. */
export interface SyncEncryptionSetup {
  readonly recoveryPhrase: string;
}

/**
 * Session d'appairage créée par un nouvel appareil : code court à saisir
 * sur un appareil déjà déverrouillé, ou chaîne QR à scanner/coller.
 * `fingerprint` (XXXX-XXXX) permet de vérifier visuellement la clé publique
 * éphémère des deux côtés. Expire vite (5 minutes).
 */
export interface SyncPairingStart {
  readonly sessionId: string;
  /** Code court affiché, forme `XXXX-XXXX`. */
  readonly code: string;
  /** Chaîne QR `dayali-pair:v1:<sessionId>:<code8>:<clé publique>`. */
  readonly qrPayload: string;
  readonly fingerprint: string;
  readonly expiresAt: IsoDateTime;
}

/** État d'une session d'appairage interrogée par le nouvel appareil. */
export interface SyncPairingPoll {
  readonly state: "pending" | "approved" | "expired" | "claimed";
}

/**
 * Session d'appairage retrouvée par l'appareil approbateur (saisie du code
 * court ou collage de la chaîne QR) : à confirmer avant approbation.
 */
export interface SyncPairingLookup {
  readonly sessionId: string;
  readonly deviceLabel: string;
  readonly fingerprint: string;
  readonly expiresAt: IsoDateTime;
}

/** Paramètres de `syncLink` : URL + clé anon du projet, identifiants du compte. */
export interface SyncLinkInput {
  readonly supabaseUrl: string;
  readonly anonKey: string;
  readonly email: string;
  readonly password: string;
}

/** Bilan d'un échange `syncNow` (pull puis push des rappels). */
export interface SyncReport {
  readonly pushed: number;
  readonly pulled: number;
  readonly pushedDeleted: number;
  readonly pulledDeleted: number;
  readonly conflicts: number;
  readonly warnings: readonly string[];
  readonly syncedAt: IsoDateTime;
}

/** Contrat fin de journée partagé avec Rust et l'adaptateur IPC. */
export type {
  ReminderHistoryEntry,
  ReminderHistoryStatus,
  ReportAction,
} from "./end-of-day";

/**
 * Patch partiel de `Config`. Les tableaux sont remplacés en bloc (cf.
 * docs/PLAN.md §5.4) : ils ne sont jamais fusionnés élément par élément.
 */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[]
    ? T[K]
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};
