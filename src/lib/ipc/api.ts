/**
 * Interface IPC consommée par l'UI. Les noms de commandes et les chargeurs sont
 * ceux de `docs/PLAN.md` §5.6 ; les arguments JS sont en camelCase (Tauri
 * convertit vers les paramètres `snake_case` de Rust).
 */

import type { ReminderReportInput } from "../contracts/end-of-day";
import type {
  CalendarFeed,
  CalendarListResult,
  Config,
  ConfigSnapshot,
  DayState,
  DeepPartial,
  FeedAddInput,
  FeedNote,
  FeedNotesResult,
  FeedStatus,
  FileRef,
  LocalCalendarEvent,
  LocalDate,
  MachineLocal,
  Reminder,
  ReminderList,
  RemindersFilter,
  Sha256,
  SyncEncryptionSetup,
  SyncEncryptionStatus,
  SyncLinkInput,
  SyncPairingLookup,
  SyncPairingPoll,
  SyncPairingStart,
  SyncReport,
  SyncStatus,
  VaultInfo,
} from "../contracts/types";

export type { ReminderReportInput } from "../contracts/end-of-day";
export type { SyncLinkInput } from "../contracts/types";

export interface VaultOpenInput {
  /** Chemin absolu local choisi par l'utilisateur. */
  readonly path: string;
}

export interface VaultCreateInput {
  /** Dossier dans lequel le sous-dossier du vault sera créé. */
  readonly parentPath: string;
  /** Nom du sous-dossier créé ; validé côté UI avant l'appel. */
  readonly name: string;
}

export interface ConfigPatchInput {
  readonly patch: DeepPartial<Config>;
  /** SHA-256 du `config.json` lu : jamais d'écriture sans précondition. */
  readonly expectedRevision: Sha256;
}

export interface DayStartInput {
  /** Instant RFC 3339 de l'action (horloge injectable). */
  readonly at: string;
}

export interface DayEndInput {
  /** Journée logique concernée : un bilan terminé après `dayStartHour` concerne encore la veille. */
  readonly logicalDay: LocalDate;
  /** Instant RFC 3339 de l'action (horloge injectable). */
  readonly at: string;
}

/** Fenêtre d'interrogation de l'agenda (`from` inclus, `to` inclus). */
export interface CalendarListInput {
  readonly from: LocalDate;
  readonly to: LocalDate;
}

export interface CalendarSaveInput {
  readonly event: LocalCalendarEvent;
  /** SHA-256 de la version attendue ; jamais d'écriture sans précondition. */
  readonly expected?: Sha256;
}

export interface CalendarDeleteInput {
  readonly eventId: string;
  readonly expected: Sha256;
}

/** Lecture seule : hash courant du fichier d'un événement (précondition). */
export interface CalendarFileRefInput {
  readonly id: string;
}

export interface CalendarImportFeedInput {
  readonly feedId: string;
  readonly url: string;
}

export interface FeedNoteSaveInput {
  readonly note: FeedNote;
  /** Hash de la version lue ; absent seulement pour une création. */
  readonly expected?: Sha256;
}

export interface FeedNoteDeleteInput {
  readonly key: string;
  readonly expected: Sha256;
}

export interface ReminderSaveInput {
  readonly reminder: Reminder;
  /** SHA-256 de la version attendue ; jamais d'écriture sans précondition. */
  readonly expected?: Sha256;
}

export interface ReminderDeleteInput {
  readonly id: string;
  readonly expected: Sha256;
}

/** Lecture seule : hash courant du fichier d'un rappel (précondition de suppression). */
export interface ReminderFileRefInput {
  readonly id: string;
}

export interface ReminderListSaveInput {
  readonly list: ReminderList;
  readonly expected?: Sha256;
}

export interface ReminderListDeleteInput {
  readonly id: string;
  readonly expected: Sha256;
}

/** Métadonnées d'une photo Unsplash : jamais de clé ni d'octets d'image. */
export interface HomePhoto {
  readonly id: string;
  readonly src: string;
  readonly credit: string;
  readonly username: string;
  readonly source: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly title?: string;
}

export interface HomePhotoInput {
  readonly logicalDate: LocalDate;
  readonly query: string | null;
}

export interface HomePhotoSeenInput {
  readonly id: string;
  readonly logicalDate: LocalDate;
}

export interface IpcApi {
  vaultOpen(input: VaultOpenInput): Promise<VaultInfo>;
  /** Crée `<parentPath>/<name>/` puis son `.dayali/`, sans jamais écraser l'existant. */
  vaultCreate(input: VaultCreateInput): Promise<VaultInfo>;
  vaultClose(): Promise<void>;

  configGet(): Promise<ConfigSnapshot>;
  configPatch(input: ConfigPatchInput): Promise<ConfigSnapshot>;
  /** Couleur d'accent du système (`#rrggbb`), `null` si la plateforme ne l'expose pas. */
  systemAccentColor(): Promise<string | null>;

  machineLocalGet(): Promise<MachineLocal>;

  dayStateGet(): Promise<DayState>;
  dayStart(input: DayStartInput): Promise<DayState>;
  dayMarkLateNightShown(input: DayStartInput): Promise<DayState>;
  /** Marque la fin de journée de `logicalDay` comme faite sur cette machine (idempotent). */
  dayEnd(input: DayEndInput): Promise<DayState>;
  /** Rouvre la fin de journée de `logicalDay` (efface son marqueur). */
  dayReopen(input: DayEndInput): Promise<DayState>;

  // Module Agenda (étape (c)) : calendrier local (`calendar/*.ics`) + flux iCal en lecture seule.
  calendarList(input: CalendarListInput): Promise<CalendarListResult>;
  /** Lecture seule : référence du fichier pour obtenir le hash de précondition. */
  calendarFileRef(input: CalendarFileRefInput): Promise<FileRef>;
  calendarSave(input: CalendarSaveInput): Promise<LocalCalendarEvent>;
  calendarDelete(input: CalendarDeleteInput): Promise<void>;
  calendarImportFeed(input: CalendarImportFeedInput): Promise<FeedStatus>;
  // Calendriers abonnés par URL (lecture seule, propres à la machine).
  calendarFeedList(): Promise<CalendarFeed[]>;
  calendarFeedAdd(input: FeedAddInput): Promise<CalendarFeed>;
  calendarFeedRemove(input: { readonly feedId: string }): Promise<void>;
  calendarFeedRefresh(input?: { readonly feedId?: string }): Promise<CalendarFeed[]>;
  /** Notes personnelles des occurrences de flux, stockées dans le vault. */
  calendarFeedNoteList(): Promise<FeedNotesResult>;
  calendarFeedNoteSave(input: FeedNoteSaveInput): Promise<FeedNote>;
  calendarFeedNoteDelete(input: FeedNoteDeleteInput): Promise<void>;

  // Module Rappels (étape (c)) : listes multiples, « Ma journée », dates.
  reminderList(filter?: RemindersFilter): Promise<Reminder[]>;
  reminderListDefs(): Promise<ReminderList[]>;
  /** Lecture seule : référence du fichier pour obtenir le hash de précondition. */
  reminderFileRef(input: ReminderFileRefInput): Promise<FileRef>;
  reminderSave(input: ReminderSaveInput): Promise<Reminder>;
  reminderDelete(input: ReminderDeleteInput): Promise<void>;
  reminderListSave(input: ReminderListSaveInput): Promise<ReminderList>;
  reminderListDelete(input: ReminderListDeleteInput): Promise<void>;
  /** Journalise puis applique une décision de report, de replanification, abandon ou restauration. */
  reminderReport(input: ReminderReportInput): Promise<Reminder>;

  // Synchronisation DayaliCompagnon (liaison liée au vault, session au trousseau).
  syncStatus(): Promise<SyncStatus>;
  /** Lie le vault (URL + clé anon + compte Supabase Auth). Refuse si déjà lié. */
  syncLink(input: SyncLinkInput): Promise<SyncStatus>;
  /** Délie le vault (session et clé d'appareil du trousseau effacées, curseurs conservés). */
  syncUnlink(): Promise<SyncStatus>;
  /** Échange complet : pull puis push des rappels. Refuse si le chiffrement est verrouillé. */
  syncNow(): Promise<SyncReport>;
  /**
   * Échange des préférences synchronisées (thème, couleur, début de
   * journée, notifications…), dernier écrivain gagne, payload chiffré.
   * Non lié ou clé absente de cet appareil : rend le statut sans réseau,
   * la file locale des changements est conservée pour le prochain échange.
   */
  syncPreferencesSync(): Promise<SyncStatus>;
  /**
   * État du chiffrement E2E sur cet appareil : non configuré (premier
   * appareil), appairage requis, transition legacy, ou prêt. Restaure la
   * clé de l'appareil si elle est présente et cohérente avec les
   * enveloppes serveur ; sinon l'invalide explicitement.
   */
  syncEncryptionStatus(): Promise<SyncEncryptionStatus>;
  /**
   * Configuration initiale (premier appareil) : génère automatiquement la
   * clé de données, la stocke sur cet appareil, crée l'enregistrement
   * serveur v2 (seule enveloppe : la phrase de secours) et rend cette
   * phrase une seule fois. Refuse si un enregistrement existe déjà.
   */
  syncSetupEncryption(): Promise<SyncEncryptionSetup>;
  /**
   * Nouvel appareil : crée une session d'appairage (code court + chaîne QR
   * + empreinte, 5 minutes) et garde la clé privée éphémère en mémoire.
   */
  syncPairingStart(): Promise<SyncPairingStart>;
  /**
   * Nouvel appareil : interroge la session. Si elle vient d'être approuvée,
   * déchiffre la clé reçue, la stocke sur cet appareil et marque la session
   * comme récupérée (`claimed` aux appels suivants).
   */
  syncPairingPoll(sessionId: string): Promise<SyncPairingPoll>;
  /**
   * Appareil déverrouillé : retrouve une session d'appairage par code court
   * saisi ou chaîne QR collée, pour confirmation (appareil + empreinte).
   */
  syncPairingLookup(codeOrQr: string): Promise<SyncPairingLookup>;
  /**
   * Appareil déverrouillé : approuve la session (clé scellée pour le nouvel
   * appareil). Refuse une session expirée ou déjà approuvée.
   */
  syncPairingApprove(sessionId: string): Promise<SyncEncryptionStatus>;
  /**
   * Récupération par la phrase de secours (12 mots) : déballage de
   * l'enveloppe serveur, clé stockée sur cet appareil. Erreur explicite si
   * la phrase est mauvaise.
   */
  syncRecoverWithPhrase(phrase: string): Promise<SyncEncryptionStatus>;
  /**
   * Régénère la phrase de secours (nouvelle enveloppe serveur) et la rend
   * une seule fois. Les autres appareils devront être réappairés ou utiliser
   * la nouvelle phrase.
   */
  syncRegenerateRecovery(): Promise<SyncEncryptionSetup>;
  /**
   * Transition depuis l'ancien modèle : déverrouille l'enveloppe phrase de
   * passe une dernière fois, stocke la clé sur cet appareil et supprime
   * l'enveloppe serveur (v2). Si la suppression échoue, l'état reste prêt
   * localement avec un avertissement — jamais d'enfermement.
   */
  syncTransitionLegacy(passphrase: string): Promise<SyncEncryptionStatus>;
  /**
   * Retire cet appareil : supprime la clé du trousseau et de la mémoire.
   * Il faudra le réappairer (ou la phrase de secours) pour resynchroniser.
   */
  syncRemoveDevice(): Promise<SyncStatus>;
  /**
   * Verrouillage de confidentialité : efface la clé de la mémoire, la
   * conserve sur l'appareil. Le prochain statut/synchronisation la restaure
   * automatiquement, sans secret.
   */
  syncLock(): Promise<SyncStatus>;

  // Photo d'accueil Unsplash (mode en ligne optionnel). La clé de l'app reste en Rust.
  /** `null` sans clé ; l'UI garde alors la photo Wikimedia embarquée. */
  homePhotoUnsplash(input: HomePhotoInput): Promise<HomePhoto | null>;
  /**
   * Identifiants des photos déjà affichées, enregistrés dans le vault (toutes machines), du plus
   * ancien au plus récent : ils ne doivent jamais être reproposés.
   */
  homePhotoSeenList(): Promise<string[]>;
  /** Enregistre dans le vault qu'une photo a été affichée pendant cette journée logique. */
  homePhotoSeenRecord(input: HomePhotoSeenInput): Promise<void>;
}
