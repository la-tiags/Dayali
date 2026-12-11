import { invoke } from "@tauri-apps/api/core";
import type {
  CalendarFeed,
  CalendarListResult,
  ConfigSnapshot,
  DayState,
  FeedAddInput,
  FeedNote,
  FeedNotesResult,
  FeedStatus,
  FileRef,
  LocalCalendarEvent,
  MachineLocal,
  Reminder,
  ReminderList,
  SyncEncryptionSetup,
  SyncEncryptionStatus,
  SyncPairingLookup,
  SyncPairingPoll,
  SyncPairingStart,
  SyncReport,
  SyncStatus,
  VaultInfo,
} from "../contracts/types";
import type {
  CalendarDeleteInput,
  CalendarFileRefInput,
  CalendarImportFeedInput,
  CalendarListInput,
  CalendarSaveInput,
  ConfigPatchInput,
  FeedNoteDeleteInput,
  FeedNoteSaveInput,
  HomePhoto,
  IpcApi,
  ReminderDeleteInput,
  ReminderFileRefInput,
  ReminderListDeleteInput,
  ReminderListSaveInput,
  ReminderReportInput,
  ReminderSaveInput,
  SyncLinkInput,
  VaultCreateInput,
  VaultOpenInput,
} from "./api";

/**
 * Implémentation Tauri : un simple adaptateur typé au-dessus de `invoke`.
 * Aucune logique métier ici — les préconditions, le hash et le disque sont en Rust.
 */
export const tauriIpc: IpcApi = {
  vaultOpen: (input: VaultOpenInput) => invoke<VaultInfo>("vault_open", { path: input.path }),

  vaultCreate: (input: VaultCreateInput) =>
    invoke<VaultInfo>("vault_create", { parentPath: input.parentPath, name: input.name }),

  vaultClose: () => invoke<void>("vault_close"),

  configGet: () => invoke<ConfigSnapshot>("config_get"),

  configPatch: (input: ConfigPatchInput) =>
    invoke<ConfigSnapshot>("config_patch", {
      patch: input.patch,
      expectedRevision: input.expectedRevision,
    }),

  systemAccentColor: () => invoke<string | null>("system_accent_color"),

  machineLocalGet: () => invoke<MachineLocal>("machine_local_get"),

  dayStateGet: () => invoke<DayState>("day_state_get"),

  dayStart: (input) => invoke<DayState>("day_start", { at: input.at }),

  dayMarkLateNightShown: (input) => invoke<DayState>("day_mark_late_night_shown", { at: input.at }),
  dayEnd: (input) => invoke<DayState>("day_end", { logicalDay: input.logicalDay, at: input.at }),
  dayReopen: (input) =>
    invoke<DayState>("day_reopen", { logicalDay: input.logicalDay, at: input.at }),

  calendarList: (input: CalendarListInput) =>
    invoke<CalendarListResult>("calendar_list", { from: input.from, to: input.to }),

  calendarFileRef: (input: CalendarFileRefInput) =>
    invoke<FileRef>("calendar_file_ref", { id: input.id }),

  calendarSave: (input: CalendarSaveInput) =>
    invoke<LocalCalendarEvent>("calendar_save", { event: input.event, expected: input.expected }),

  calendarDelete: (input: CalendarDeleteInput) =>
    invoke<void>("calendar_delete", { eventId: input.eventId, expected: input.expected }),

  calendarImportFeed: (input: CalendarImportFeedInput) =>
    invoke<FeedStatus>("calendar_import_feed", { feedId: input.feedId, url: input.url }),

  calendarFeedList: () => invoke<CalendarFeed[]>("calendar_feed_list"),

  calendarFeedAdd: (input: FeedAddInput) =>
    invoke<CalendarFeed>("calendar_feed_add", {
      input: {
        name: input.name,
        url: input.url,
        visibility: input.visibility,
        color: input.color ?? null,
      },
    }),

  calendarFeedRemove: (input) => invoke<void>("calendar_feed_remove", { feedId: input.feedId }),

  calendarFeedRefresh: (input) =>
    invoke<CalendarFeed[]>("calendar_feed_refresh", { feedId: input?.feedId ?? null }),

  calendarFeedNoteList: () => invoke<FeedNotesResult>("calendar_feed_note_list"),

  calendarFeedNoteSave: (input: FeedNoteSaveInput) =>
    invoke<FeedNote>("calendar_feed_note_save", {
      note: input.note,
      expected: input.expected,
    }),

  calendarFeedNoteDelete: (input: FeedNoteDeleteInput) =>
    invoke<void>("calendar_feed_note_delete", { key: input.key, expected: input.expected }),

  reminderList: (input) => invoke<Reminder[]>("reminder_list", input ? { filter: input } : {}),

  reminderListDefs: () => invoke<ReminderList[]>("reminder_list_defs"),

  reminderFileRef: (input: ReminderFileRefInput) =>
    invoke<FileRef>("reminder_file_ref", { id: input.id }),

  reminderSave: (input: ReminderSaveInput) =>
    invoke<Reminder>("reminder_save", { reminder: input.reminder, expected: input.expected }),

  reminderDelete: (input: ReminderDeleteInput) =>
    invoke<void>("reminder_delete", { id: input.id, expected: input.expected }),

  reminderListSave: (input: ReminderListSaveInput) =>
    invoke<ReminderList>("reminder_list_save", { list: input.list, expected: input.expected }),

  reminderListDelete: (input: ReminderListDeleteInput) =>
    invoke<void>("reminder_list_delete", { id: input.id, expected: input.expected }),

  reminderReport: (input: ReminderReportInput) =>
    invoke<Reminder>("reminder_report", {
      reminderId: input.reminderId,
      action: input.action,
      newDueDate: input.newDueDate,
      expected: input.expected,
      sourceDay: input.sourceDay,
      logicalDay: input.logicalDay,
    }),

  syncStatus: () => invoke<SyncStatus>("sync_status"),

  syncLink: (input: SyncLinkInput) =>
    invoke<SyncStatus>("sync_link", {
      supabaseUrl: input.supabaseUrl,
      anonKey: input.anonKey,
      email: input.email,
      password: input.password,
    }),

  syncUnlink: () => invoke<SyncStatus>("sync_unlink"),

  syncNow: () => invoke<SyncReport>("sync_now"),

  syncPreferencesSync: () => invoke<SyncStatus>("sync_preferences_sync"),

  syncEncryptionStatus: () => invoke<SyncEncryptionStatus>("sync_encryption_status"),

  syncSetupEncryption: () => invoke<SyncEncryptionSetup>("sync_setup_encryption"),

  syncPairingStart: () => invoke<SyncPairingStart>("sync_pairing_start"),

  syncPairingPoll: (sessionId: string) =>
    invoke<SyncPairingPoll>("sync_pairing_poll", { sessionId }),

  syncPairingLookup: (codeOrQr: string) =>
    invoke<SyncPairingLookup>("sync_pairing_lookup", { codeOrQr }),

  syncPairingApprove: (sessionId: string) =>
    invoke<SyncEncryptionStatus>("sync_pairing_approve", { sessionId }),

  syncRecoverWithPhrase: (phrase: string) =>
    invoke<SyncEncryptionStatus>("sync_recover_with_phrase", { phrase }),

  syncRegenerateRecovery: () => invoke<SyncEncryptionSetup>("sync_regenerate_recovery"),

  syncTransitionLegacy: (passphrase: string) =>
    invoke<SyncEncryptionStatus>("sync_transition_legacy", { passphrase }),

  syncRemoveDevice: () => invoke<SyncStatus>("sync_remove_device"),

  syncLock: () => invoke<SyncStatus>("sync_lock"),

  homePhotoUnsplash: (input) => invoke<HomePhoto | null>("home_photo_unsplash", { input }),

  homePhotoSeenList: () => invoke<string[]>("home_photo_seen_list"),

  homePhotoSeenRecord: (input) => invoke<void>("home_photo_seen_record", { input }),
};
