import type { SupabaseClient } from "@supabase/supabase-js";
import { addDays } from "@/lib/agenda";
import { MOCK_DEFAULT_CONFIG } from "@/lib/contracts/defaults";
import type {
  CalendarFeed,
  CalendarListResult,
  Config,
  ConfigSnapshot,
  DayState,
  FeedNotesResult,
  FileRef,
  LocalDate,
  MachineLocal,
  Reminder,
  ReminderHistoryEntry,
  ReminderList,
  RemindersFilter,
  Sha256,
  SyncReport,
  SyncStatus,
  VaultInfo,
} from "@/lib/contracts/types";
import { formatLocalDate, logicalDay } from "@/lib/day";
import type {
  CalendarDeleteInput,
  CalendarFileRefInput,
  CalendarImportFeedInput,
  CalendarListInput,
  CalendarSaveInput,
  ConfigPatchInput,
  DayEndInput,
  DayStartInput,
  FeedNoteDeleteInput,
  FeedNoteSaveInput,
  HomePhoto,
  HomePhotoInput,
  HomePhotoSeenInput,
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
} from "@/lib/ipc/api";
import { IpcError } from "@/lib/ipc/errors";
import { applyPreferences, extractPreferences, preferencesSubsetChanged } from "@/lib/preferences";
import { applyRemindersFilter } from "@/lib/reminders";
import { localDateInZone, localTimeInZone, parseZonedDateTime, systemTimeZone } from "@/lib/time";
import { AAD, type DataKeyMaterial, decryptText, encryptText, isEncrypted } from "./crypto";
import { EMPTY_PREFERENCES_META, type PreferencesSyncMeta, syncPreferences } from "./preferences";
import { DEFAULT_LIST_ID, validateTitle, webVaultId } from "./reminders";

/**
 * Implémentation web de l'IPC bureau (DayaliCompagnon, interface phases 0+1,
 * docs/DAYALI-COMPAGNON.md §12.8).
 *
 * L'UI bureau (`src/`) est montée telle quelle dans le navigateur ; cette
 * implémentation répond à ses commandes :
 * - rappels : vrais, adossés à Supabase, titres chiffrés E2E à l'écriture et
 *   déchiffrés à la lecture. La clé de données vit dans cette closure le
 *   temps du déverrouillage et sur l'appareil (device-key.ts, nouveau
 *   modèle sans phrase de passe) ; la coquille ne monte cette IPC
 *   qu'après résolution de l'appareil (premier appareil, appairage,
 *   transition ou clé locale).
 * - shims locaux (config, état du jour, photo, synchro) : localStorage par
 *   utilisateur. La config n'est plus « par appareil » pour le
 *   sous-ensemble synchronisable (thème, couleur, heures, notifications,
 *   fin de journée, citations — src/lib/preferences.ts) : il est chiffré
 *   E2E dans `user_preferences` et échangé en dernier-écrivain-gagne par
 *   `syncPreferencesSync` (preferences.ts). Le reste de la config
 *   (dashboard, vues…) et l'état du jour restent propres à l'appareil.
 * - agenda, flux ICS, définitions de listes, vault local : pas encore
 *   synchronisés. Lecture vide honnête, écriture refusée explicitement
 *   (`E_UNSUPPORTED`), panneaux masqués côté UI (capacité web) — jamais de
 *   faux succès ni de donnée simulée.
 *
 * Préconditions : le « hash » de révision d'un rappel est dérivé de son
 * `updated_at` distant, et chaque écriture conditionne l'UPDATE serveur à
 * cette valeur exacte. Un UPDATE qui touche 0 ligne (conflit, RLS, ligne
 * supprimée) devient une erreur visible, jamais une perte silencieuse.
 */

/** Stockage local injectable (tests) ; `localStorage` par défaut. */
export interface WebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebIpcOptions {
  supabase: SupabaseClient;
  userId: string;
  /** Clé de données déverrouillée (CryptoKey non extractible en production). */
  dataKey: DataKeyMaterial;
  /**
   * Clé stockée sur cet appareil (statut UI). Faux seulement si le stockage
   * local a échoué et que la session continue seule, avec avertissement.
   */
  onDevice?: boolean;
  /** Ancienne enveloppe phrase de passe encore côté serveur (transition). */
  legacyEnvelope?: boolean;
  /** Avertissement non bloquant de la coquille (transition, stockage…). */
  encryptionWarning?: string | null;
  /** URL du projet Supabase, pour l'affichage du statut de synchro. */
  supabaseUrl?: string;
  storage?: WebStorage;
  now?: () => Date;
  timeZone?: string;
}

/** Chemin synthétique du « vault » web : le compte fait office de vault. */
const WEB_VAULT_PATH = "web://dayali-companion";

/** Titre affiché quand le déchiffrement échoue (clé différente, donnée altérée). */
export const UNREADABLE_TITLE = "Titre illisible (clé de chiffrement différente)";

const ROW_COLUMNS = "id,user_id,vault_id,title,done,due_at,list_id,sort_key,updated_at,deleted_at";

/** Ligne `reminders` telle que stockée (migration 0001 ; titre chiffré `e1.…`). */
interface ReminderRow {
  id: string;
  user_id: string;
  vault_id: string;
  title: string;
  done: boolean;
  due_at: string | null;
  list_id: string;
  sort_key: string | null;
  updated_at: string;
  deleted_at: string | null;
}

interface WebLocalState {
  lastDayStartDate: LocalDate | null;
  lastDayStartedAt: string | null;
  lastDayEndDate: LocalDate | null;
  lastDayEndedAt: string | null;
  lateNightShownFor: LocalDate | null;
  reminderHistory: ReminderHistoryEntry[];
}

function defaultLocalState(): WebLocalState {
  return {
    lastDayStartDate: null,
    lastDayStartedAt: null,
    lastDayEndDate: null,
    lastDayEndedAt: null,
    lateNightShownFor: null,
    reminderHistory: [],
  };
}

function memoryStorage(): WebStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function defaultStorage(): WebStorage {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    // Stockage refusé (navigation privée stricte) : repli mémoire de session.
  }
  return memoryStorage();
}

/** Hash local déterministe (FNV-1a étendu, même famille que le mock bureau). */
function localRevision(text: string): Sha256 {
  let hash = 0x811c9dc5;
  let output = "";
  for (let round = 0; round < 8; round += 1) {
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index) + round;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    output += hash.toString(16).padStart(8, "0");
  }
  return output.slice(0, 64);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (Array.isArray(patch)) return patch as T;
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch as T;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    merged[key] = deepMerge((base as Record<string, unknown>)[key], value);
  }
  return merged as T;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Horodatage distant (`+00:00`, microsecondes) → ISO du contrat (`Z`, ms). */
function toContractIso(value: string): string {
  const instant = Date.parse(value);
  return Number.isNaN(instant) ? value : new Date(instant).toISOString();
}

function unsupported(message: string): IpcError {
  return new IpcError("E_UNSUPPORTED", message);
}

/** Erreur Supabase/PostgREST → erreur IPC visible, jamais avalée. */
function supabaseError(action: string, error: { message: string }): IpcError {
  const network = /fetch|network|offline|timeout/i.test(error.message);
  return new IpcError(network ? "E_NETWORK" : "E_INTERNAL", `${action} : ${error.message}`, {
    retryable: network,
  });
}

export function createWebIpc(
  options: WebIpcOptions,
): IpcApi & { syncPreferencesSync(): Promise<SyncStatus> } {
  const { supabase, userId, dataKey } = options;
  const storage = options.storage ?? defaultStorage();
  const now = options.now ?? (() => new Date());
  const timeZone = options.timeZone ?? systemTimeZone();
  const prefix = `dayali.web.${userId}.`;

  // --- État de session (closure) -------------------------------------------
  // Dernières lignes vues : préservation vault/list/sort à l'édition et
  // détection des titres illisibles. `createdAt` n'existe pas côté distant :
  // première version vue dans la session, sinon `updated_at` (comme le
  // moteur bureau pour une ligne nouvelle). Le cache garantit que la liste
  // relue après une écriture est identique à l'objet renvoyé par l'écriture
  // (le store bureau compare les deux avant d'adopter un hash).
  const knownRows = new Map<string, ReminderRow>();
  const createdAtCache = new Map<string, string>();
  const unreadableIds = new Set<string>();
  // Jetons de révision émis (hash → updated_at distant exact).
  const refTokens = new Map<string, string>();
  let machineIdCache: string | null = null;
  let lastSyncedAt: string | null = null;

  async function machineId(): Promise<string> {
    machineIdCache ??= await webVaultId(`${userId}:machine`);
    return machineIdCache;
  }

  function readJson<T>(key: string): T | null {
    try {
      const raw = storage.getItem(prefix + key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  function writeJson(key: string, value: unknown): void {
    try {
      storage.setItem(prefix + key, JSON.stringify(value));
    } catch {
      // Quota ou stockage refusé : la session continue en mémoire.
    }
  }

  // --- Config locale (sous-ensemble synchronisé, reste par appareil) -------
  function loadConfig(): Config {
    const stored = readJson<Partial<Config>>("config");
    // Défauts bureau sous la config stockée : un champ ajouté plus tard au
    // schéma prend sa valeur par défaut au lieu de casser l'écran.
    return deepMerge(clone(MOCK_DEFAULT_CONFIG), stored ?? {});
  }

  function configRevision(config: Config): Sha256 {
    return localRevision(JSON.stringify(config));
  }

  function configSnapshot(): ConfigSnapshot {
    const config = loadConfig();
    return { config, revision: configRevision(config), conflictCopy: null };
  }

  // --- Méta des préférences synchronisées (par appareil) -------------------
  // { syncedAt, dirtyAt } sous la clé préfixée « preferences-meta » :
  // dirtyAt est posé par configPatch quand le sous-ensemble synchronisable
  // change, soldé par syncPreferencesSync après un push/pull confirmé.
  function loadPreferencesMeta(): PreferencesSyncMeta {
    const stored = readJson<Partial<PreferencesSyncMeta>>("preferences-meta");
    if (!stored) return { ...EMPTY_PREFERENCES_META };
    const clean = (value: unknown): string | null =>
      typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
    return {
      syncedAt: clean(stored?.syncedAt),
      dirtyAt: clean(stored?.dirtyAt),
    };
  }

  function savePreferencesMeta(meta: PreferencesSyncMeta): void {
    writeJson("preferences-meta", meta);
  }

  /** Statut de synchro partagé par syncStatus et syncPreferencesSync. */
  function buildSyncStatus(): SyncStatus {
    let supabaseHost: string | null = null;
    try {
      supabaseHost = options.supabaseUrl ? new URL(options.supabaseUrl).host : null;
    } catch {
      supabaseHost = null;
    }
    return {
      linked: true,
      supabaseHost,
      sessionPresent: true,
      // La coquille web ne monte l'UI qu'après résolution de l'appareil.
      encryptionUnlocked: true,
      encryptionOnDevice: options.onDevice ?? true,
      userId,
      lastSyncedAt,
      knownRemoteCount: knownRows.size,
    };
  }

  // --- État du jour local ---------------------------------------------------
  function loadLocalState(): WebLocalState {
    return { ...defaultLocalState(), ...(readJson<WebLocalState>("day-state") ?? {}) };
  }

  function saveLocalState(state: WebLocalState): void {
    writeJson("day-state", state);
  }

  // --- Rappels : mapping ligne distante <-> modèle bureau -------------------
  function tokenFor(row: ReminderRow): Sha256 {
    const hash = localRevision(`${row.id}:${row.updated_at}`);
    refTokens.set(`${row.id}:${hash}`, row.updated_at);
    return hash;
  }

  function expectedUpdatedAt(id: string, expected: Sha256 | undefined): string {
    if (expected === undefined) {
      throw new IpcError("E_PRECONDITION_FAILED", undefined, {
        details: { reason: "expected_missing" },
      });
    }
    const updatedAt = refTokens.get(`${id}:${expected}`);
    if (updatedAt === undefined) {
      // Jeton inconnu de cette session (périmé ou étranger) : refuser plutôt
      // que deviner la version — l'utilisateur recharge explicitement.
      throw new IpcError("E_PRECONDITION_FAILED", undefined, {
        details: { reason: "expected_unknown" },
      });
    }
    return updatedAt;
  }

  async function rowToReminder(row: ReminderRow): Promise<Reminder> {
    knownRows.set(row.id, row);
    let title: string;
    if (isEncrypted(row.title)) {
      try {
        title = await decryptText(dataKey, row.title, AAD.reminderTitle);
        unreadableIds.delete(row.id);
      } catch {
        title = UNREADABLE_TITLE;
        unreadableIds.add(row.id);
      }
    } else {
      // Titre en clair hérité (bureau avant chiffrement) : lu tel quel, il
      // deviendra chiffré à la prochaine écriture de cette ligne.
      title = row.title;
      unreadableIds.delete(row.id);
    }
    const updatedAt = toContractIso(row.updated_at);
    const createdAt = createdAtCache.get(row.id) ?? updatedAt;
    createdAtCache.set(row.id, createdAt);
    return {
      schemaVersion: 1,
      id: row.id,
      listId: row.list_id,
      title,
      notes: null,
      status: row.done ? "done" : "open",
      dueDate: row.due_at ? localDateInZone(row.due_at, timeZone) : null,
      dueTime: row.due_at ? localTimeInZone(row.due_at, timeZone) : null,
      dueTimeZone: row.due_at ? timeZone : null,
      projectId: null,
      completedAt: row.done ? updatedAt : null,
      abandonedAt: null,
      priority: null,
      recurrence: null,
      sortKey: row.sort_key,
      createdAt,
      updatedAt,
      machineId: await machineId(),
    };
  }

  /** Instant d'échéance distant : dueDate + dueTime (ou 00:00), comme Rust. */
  function dueInstant(reminder: Reminder): string | null {
    if (!reminder.dueDate) return null;
    const zone = reminder.dueTimeZone ?? timeZone;
    return parseZonedDateTime(reminder.dueDate, reminder.dueTime ?? "00:00", zone).toISOString();
  }

  async function fetchRows(): Promise<ReminderRow[]> {
    const { data, error } = await supabase
      .from("reminders")
      .select(ROW_COLUMNS)
      .eq("user_id", userId)
      .is("deleted_at", null);
    if (error) throw supabaseError("Lecture des rappels impossible", error);
    return (data ?? []) as ReminderRow[];
  }

  /** Une ligne propre, supprimée ou non (restauration, préconditions). */
  async function fetchRow(id: string): Promise<ReminderRow | null> {
    const { data, error } = await supabase
      .from("reminders")
      .select(ROW_COLUMNS)
      .eq("id", id)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw supabaseError("Lecture du rappel impossible", error);
    return (data as ReminderRow | null) ?? null;
  }

  /**
   * UPDATE conditionné à la version lue (`updated_at` exact) et vérifié :
   * 0 ligne touchée = conflit ou refus RLS, jamais un succès silencieux.
   */
  async function updateRow(
    id: string,
    expectedAt: string,
    patch: Record<string, unknown>,
    action: string,
    options: { deleted: "alive" | "deleted" | "any" } = { deleted: "alive" },
  ): Promise<ReminderRow> {
    let query = supabase
      .from("reminders")
      .update(patch)
      .eq("id", id)
      .eq("user_id", userId)
      .eq("updated_at", expectedAt);
    if (options.deleted === "alive") query = query.is("deleted_at", null);
    if (options.deleted === "deleted") query = query.not("deleted_at", "is", null);
    const { data, error } = await query.select(ROW_COLUMNS);
    if (error) throw supabaseError(`${action} impossible`, error);
    const rows = (data ?? []) as ReminderRow[];
    const row = rows[0];
    if (!row) {
      throw new IpcError(
        "E_PRECONDITION_FAILED",
        `${action} impossible : le rappel a changé entre-temps, rien n'a été écrasé. Rechargez la liste.`,
      );
    }
    knownRows.set(row.id, row);
    return row;
  }

  /** Titre à stocker : toujours chiffré, sauf titre illisible inchangé. */
  async function storedTitle(reminder: Reminder): Promise<string | null> {
    if (unreadableIds.has(reminder.id) && reminder.title === UNREADABLE_TITLE) {
      // Édition d'un autre champ (cocher, échéance) sur un titre illisible :
      // conserver le chiffré d'origine, ne jamais écraser par le placeholder.
      return null;
    }
    let title: string;
    try {
      title = validateTitle(reminder.title);
    } catch (caught) {
      throw new IpcError(
        "E_SCHEMA_INVALID",
        caught instanceof Error ? caught.message : "Titre invalide.",
        { details: { field: "title" } },
      );
    }
    return encryptText(dataKey, title, AAD.reminderTitle);
  }

  async function dayStateAt(instant: Date): Promise<DayState> {
    const config = loadConfig();
    const state = loadLocalState();
    const logical = logicalDay(instant, config.dayStartHour, timeZone);
    const sourceDay = addDays(logical, -1);
    const rows = await fetchRows();
    const reminders = await Promise.all(rows.map((row) => rowToReminder(row)));
    const candidates = reminders
      .filter(
        (reminder) =>
          reminder.status === "open" &&
          reminder.dueDate !== null &&
          reminder.dueDate <= sourceDay &&
          !unreadableIds.has(reminder.id) &&
          !state.reminderHistory.some(
            (entry) => entry.reminderId === reminder.id && entry.sourceDay === sourceDay,
          ),
      )
      .sort(
        (a, b) =>
          (a.dueDate ?? "").localeCompare(b.dueDate ?? "") ||
          (a.dueTime ?? "").localeCompare(b.dueTime ?? "") ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      );
    const unreadable = reminders.filter((reminder) => unreadableIds.has(reminder.id)).length;
    return {
      logicalDay: logical,
      dayStartHour: config.dayStartHour,
      started: state.lastDayStartDate === logical,
      lastDayStartedAt: state.lastDayStartedAt,
      ended: state.lastDayEndDate === logical,
      lastDayEndedAt: state.lastDayEndedAt,
      lateNightShownFor: state.lateNightShownFor,
      carryOverCandidates: candidates,
      carryOverWarnings:
        unreadable > 0
          ? [`${unreadable} rappel(s) illisible(s) avec cette clé, ignoré(s) pour les reports.`]
          : [],
    };
  }

  function vaultInfo(): Promise<VaultInfo> {
    return machineId().then((id) => ({
      root: WEB_VAULT_PATH,
      name: "Dayali",
      machineId: id,
      configRevision: configSnapshot().revision,
    }));
  }

  // Intersection explicite : même signature que IpcApi (api.ts), pour que
  // la coquille appelle syncPreferencesSync sans cast.
  const api: IpcApi & { syncPreferencesSync(): Promise<SyncStatus> } = {
    // --- Vault synthétique : le compte fait office de vault -----------------
    async vaultOpen(_input: VaultOpenInput): Promise<VaultInfo> {
      return vaultInfo();
    },
    async vaultCreate(_input: VaultCreateInput): Promise<VaultInfo> {
      throw unsupported("La création de vault local n'existe pas dans le navigateur.");
    },
    async vaultClose(): Promise<void> {
      // Rien à fermer : la session et la clé sont gérées par la coquille.
    },

    async configGet(): Promise<ConfigSnapshot> {
      return configSnapshot();
    },
    async configPatch(input: ConfigPatchInput): Promise<ConfigSnapshot> {
      const current = loadConfig();
      if (input.expectedRevision !== configRevision(current)) {
        throw new IpcError("E_PRECONDITION_FAILED", undefined, {
          details: { currentRevision: configRevision(current) },
        });
      }
      const next = deepMerge(current, input.patch);
      writeJson("config", next);
      // Changement du sous-ensemble synchronisable : marquer dirty pour le
      // prochain syncPreferencesSync (push LWW). Un patch purement local
      // (dashboard, vues…) ne salit rien.
      if (preferencesSubsetChanged(current, next)) {
        savePreferencesMeta({ ...loadPreferencesMeta(), dirtyAt: now().toISOString() });
      }
      return configSnapshot();
    },
    async systemAccentColor(): Promise<string | null> {
      return null;
    },

    async machineLocalGet(): Promise<MachineLocal> {
      const stored = readJson<{ createdAt: string }>("machine");
      const createdAt = stored?.createdAt ?? now().toISOString();
      if (!stored) writeJson("machine", { createdAt });
      return {
        schemaVersion: 1,
        machineId: await machineId(),
        createdAt,
        lastVaultPath: WEB_VAULT_PATH,
        recentVaults: [WEB_VAULT_PATH],
      };
    },

    async dayStateGet(): Promise<DayState> {
      return dayStateAt(now());
    },
    async dayStart(input: DayStartInput): Promise<DayState> {
      const at = new Date(input.at);
      if (Number.isNaN(at.getTime())) throw new IpcError("E_INTERNAL", "Instant invalide.");
      const config = loadConfig();
      const state = loadLocalState();
      const logical = logicalDay(at, config.dayStartHour, timeZone);
      if (state.lastDayStartDate !== logical) {
        saveLocalState({
          ...state,
          lastDayStartDate: logical,
          lastDayStartedAt: at.toISOString(),
        });
      }
      return dayStateAt(at);
    },
    async dayMarkLateNightShown(input: DayStartInput): Promise<DayState> {
      const at = new Date(input.at);
      if (Number.isNaN(at.getTime())) throw new IpcError("E_INTERNAL", "Instant invalide.");
      const config = loadConfig();
      saveLocalState({
        ...loadLocalState(),
        lateNightShownFor: logicalDay(at, config.dayStartHour, timeZone),
      });
      return dayStateAt(at);
    },
    async dayEnd(input: DayEndInput): Promise<DayState> {
      const at = new Date(input.at);
      if (Number.isNaN(at.getTime())) throw new IpcError("E_INTERNAL", "Instant invalide.");
      const state = loadLocalState();
      if (state.lastDayEndDate !== input.logicalDay) {
        saveLocalState({
          ...state,
          lastDayEndDate: input.logicalDay,
          lastDayEndedAt: at.toISOString(),
        });
      }
      return dayStateAt(at);
    },
    async dayReopen(input: DayEndInput): Promise<DayState> {
      const at = new Date(input.at);
      if (Number.isNaN(at.getTime())) throw new IpcError("E_INTERNAL", "Instant invalide.");
      const state = loadLocalState();
      if (state.lastDayEndDate === input.logicalDay) {
        saveLocalState({ ...state, lastDayEndDate: null, lastDayEndedAt: null });
      }
      return dayStateAt(at);
    },

    // --- Rappels réels, chiffrés --------------------------------------------
    async reminderList(filter?: RemindersFilter): Promise<Reminder[]> {
      const rows = await fetchRows();
      const reminders = await Promise.all(rows.map((row) => rowToReminder(row)));
      return applyRemindersFilter(reminders, filter, formatLocalDate(now(), timeZone));
    },
    async reminderFileRef(input: ReminderFileRefInput): Promise<FileRef> {
      const row = await fetchRow(input.id);
      if (!row) throw new IpcError("E_NOT_FOUND", undefined, { details: { kind: "reminder" } });
      knownRows.set(row.id, row);
      return {
        relPath: `reminders/${row.id}.json`,
        hash: tokenFor(row),
        size: row.title.length,
        mtime: toContractIso(row.updated_at),
      };
    },
    async reminderSave(input: ReminderSaveInput): Promise<Reminder> {
      const { reminder, expected } = input;
      const title = await storedTitle(reminder);
      const done = reminder.status === "done";
      const deleted = reminder.status === "cancelled" || reminder.status === "abandoned";

      if (!reminder.id || expected === undefined) {
        // Création : conventions §12.7 (vault web, liste par défaut sauf
        // cible explicite, sort_key NULL). L'id peut venir de l'UI
        // (fin de journée) ; une ligne déjà existante avec précondition
        // absente est refusée plutôt qu'écrasée.
        const id = reminder.id || crypto.randomUUID();
        if (reminder.id) {
          const existing = await fetchRow(id);
          if (existing) {
            throw new IpcError("E_PRECONDITION_FAILED", undefined, {
              details: { reason: "already_exists", currentHash: tokenFor(existing) },
            });
          }
        }
        const row: ReminderRow = {
          id,
          user_id: userId,
          vault_id: await webVaultId(userId),
          title: title ?? "",
          done,
          due_at: dueInstant(reminder),
          list_id: reminder.listId || DEFAULT_LIST_ID,
          sort_key: null,
          updated_at: now().toISOString(),
          deleted_at: deleted ? now().toISOString() : null,
        };
        const { data, error } = await supabase
          .from("reminders")
          .insert(row)
          .select(ROW_COLUMNS)
          .single();
        if (error) throw supabaseError("Création du rappel impossible", error);
        const inserted = data as ReminderRow;
        createdAtCache.set(inserted.id, reminder.createdAt || toContractIso(inserted.updated_at));
        return rowToReminder(inserted);
      }

      // Édition : précondition sur la version lue, jamais d'écrasement.
      const current = await fetchRow(reminder.id);
      if (!current || current.deleted_at !== null) {
        throw new IpcError("E_PRECONDITION_FAILED", undefined, {
          details: { reason: "missing_or_deleted" },
        });
      }
      const expectedAt = expectedUpdatedAt(reminder.id, expected);
      if (current.updated_at !== expectedAt) {
        throw new IpcError("E_PRECONDITION_FAILED", undefined, {
          details: { currentHash: tokenFor(current) },
        });
      }
      const patch: Record<string, unknown> = {
        done,
        due_at: dueInstant(reminder),
        // Liste et ordre : valeurs relues de la ligne (l'UI web ne les
        // modifie pas), donc préservées pour une ligne bureau.
        list_id: reminder.listId || current.list_id,
        sort_key: reminder.sortKey,
      };
      if (title !== null) patch.title = title;
      if (deleted) patch.deleted_at = now().toISOString();
      const updated = await updateRow(reminder.id, expectedAt, patch, "Enregistrement du rappel");
      const mapped = await rowToReminder(updated);
      return deleted
        ? {
            ...mapped,
            status: reminder.status,
            abandonedAt: reminder.status === "abandoned" ? now().toISOString() : null,
          }
        : mapped;
    },
    async reminderDelete(input: ReminderDeleteInput): Promise<void> {
      const current = await fetchRow(input.id);
      if (!current || current.deleted_at !== null) {
        throw new IpcError("E_NOT_FOUND", undefined, { details: { kind: "reminder" } });
      }
      const expectedAt = expectedUpdatedAt(input.id, input.expected);
      if (current.updated_at !== expectedAt) {
        throw new IpcError("E_PRECONDITION_FAILED", undefined, {
          details: { currentHash: tokenFor(current) },
        });
      }
      // Suppression douce, comme le moteur bureau : jamais de DELETE.
      await updateRow(
        input.id,
        expectedAt,
        { deleted_at: now().toISOString() },
        "Suppression du rappel",
      );
    },
    async reminderReport(input: ReminderReportInput): Promise<Reminder> {
      const state = loadLocalState();
      const current = await fetchRow(input.reminderId);
      if (!current) {
        throw new IpcError("E_NOT_FOUND", undefined, { details: { kind: "reminder" } });
      }
      const alreadyApplied = state.reminderHistory.some(
        (entry) =>
          entry.reminderId === input.reminderId &&
          entry.action === input.action &&
          entry.sourceDay === input.sourceDay,
      );
      if (alreadyApplied) return rowToReminder(current);
      const expectedAt = expectedUpdatedAt(input.reminderId, input.expected);
      if (current.updated_at !== expectedAt) {
        throw new IpcError("E_PRECONDITION_FAILED", undefined, {
          details: { currentHash: tokenFor(current) },
        });
      }
      const at = now().toISOString();
      let patch: Record<string, unknown>;
      let deletedOption: "alive" | "deleted" = "alive";
      if (input.action === "abandon") {
        // Abandon = suppression douce distante. La journalisation locale
        // ci-dessous sert l'idempotence et les reports sur cet appareil ;
        // l'historique synchronisé arrive avec les listes/notes.
        patch = { deleted_at: at };
      } else if (input.action === "restore") {
        patch = { deleted_at: null, done: false };
        deletedOption = "deleted";
      } else {
        const dueDate =
          input.newDueDate ?? (current.due_at ? localDateInZone(current.due_at, timeZone) : null);
        const dueTime = current.due_at ? localTimeInZone(current.due_at, timeZone) : "00:00";
        patch = {
          due_at: dueDate ? parseZonedDateTime(dueDate, dueTime, timeZone).toISOString() : null,
          done: false,
        };
      }
      const updated = await updateRow(input.reminderId, expectedAt, patch, "Report du rappel", {
        deleted: deletedOption,
      });
      saveLocalState({
        ...state,
        reminderHistory: [
          ...state.reminderHistory.filter(
            (entry) =>
              !(
                entry.reminderId === input.reminderId &&
                entry.action === input.action &&
                entry.sourceDay === input.sourceDay
              ),
          ),
          {
            id: crypto.randomUUID(),
            status: "applied" as const,
            reminderId: input.reminderId,
            action: input.action,
            sourceDay: input.sourceDay,
            logicalDay: input.logicalDay,
            dueDate: current.due_at ? localDateInZone(current.due_at, timeZone) : null,
            newDueDate: input.newDueDate ?? null,
            expectedHash: input.expected,
            createdAt: at,
            resolvedAt: at,
          },
        ],
      });
      const mapped = await rowToReminder(updated);
      return input.action === "abandon"
        ? { ...mapped, status: "abandoned", abandonedAt: at }
        : mapped;
    },

    // --- Listes : définitions pas encore synchronisées -----------------------
    async reminderListDefs(): Promise<ReminderList[]> {
      // Shim honnête : seule la liste par défaut existe côté web. Les
      // rappels d'autres listes bureau restent visibles (leur list_id est
      // préservé), leurs définitions arriveront avec la tranche listes.
      return [
        {
          schemaVersion: 1,
          id: DEFAULT_LIST_ID,
          name: "À faire",
          color: null,
          order: 0,
          archived: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          machineId: await machineId(),
        },
      ];
    },
    async reminderListSave(_input: ReminderListSaveInput): Promise<ReminderList> {
      throw unsupported(
        "Les listes ne sont pas encore synchronisées : créez et renommez-les dans l'application bureau.",
      );
    },
    async reminderListDelete(_input: ReminderListDeleteInput): Promise<void> {
      throw unsupported(
        "Les listes ne sont pas encore synchronisées : supprimez-les dans l'application bureau.",
      );
    },

    // --- Agenda : phase suivante, état vide honnête --------------------------
    async calendarList(_input: CalendarListInput): Promise<CalendarListResult> {
      return { items: [], warnings: [] };
    },
    async calendarFileRef(_input: CalendarFileRefInput): Promise<FileRef> {
      throw unsupported("L'agenda n'est pas encore synchronisé.");
    },
    async calendarSave(_input: CalendarSaveInput): Promise<never> {
      throw unsupported(
        "L'agenda n'est pas encore synchronisé : créez les événements dans l'application bureau.",
      );
    },
    async calendarDelete(_input: CalendarDeleteInput): Promise<void> {
      throw unsupported("L'agenda n'est pas encore synchronisé.");
    },
    async calendarImportFeed(_input: CalendarImportFeedInput): Promise<never> {
      throw unsupported("Les flux ICS restent dans l'application bureau pour l'instant.");
    },
    async calendarFeedList(): Promise<CalendarFeed[]> {
      return [];
    },
    async calendarFeedAdd(): Promise<never> {
      throw unsupported("Les flux ICS restent dans l'application bureau pour l'instant.");
    },
    async calendarFeedRemove(): Promise<void> {
      throw unsupported("Les flux ICS restent dans l'application bureau pour l'instant.");
    },
    async calendarFeedRefresh(): Promise<CalendarFeed[]> {
      return [];
    },
    async calendarFeedNoteList(): Promise<FeedNotesResult> {
      return { items: [], warnings: [] };
    },
    async calendarFeedNoteSave(_input: FeedNoteSaveInput): Promise<never> {
      throw unsupported("Les notes de flux restent dans l'application bureau pour l'instant.");
    },
    async calendarFeedNoteDelete(_input: FeedNoteDeleteInput): Promise<void> {
      throw unsupported("Les notes de flux restent dans l'application bureau pour l'instant.");
    },

    // --- Synchro : la session web EST la connexion ---------------------------
    async syncStatus(): Promise<SyncStatus> {
      return buildSyncStatus();
    },
    async syncLink(_input: SyncLinkInput): Promise<SyncStatus> {
      throw unsupported("Vous êtes déjà connecté : la liaison de vault se fait au bureau.");
    },
    async syncUnlink(): Promise<never> {
      throw unsupported("Pour couper l'accès web, déconnectez-vous depuis la coquille.");
    },
    async syncEncryptionStatus() {
      // L'IPC web n'existe que déverrouillée : les états not-configured,
      // pairing-required et legacy-transition sont résolus par la coquille
      // avant le montage de l'UI et ne sont jamais vus ici.
      return {
        state: "ready" as const,
        legacyPassphraseEnvelope: options.legacyEnvelope ?? false,
        warning: options.encryptionWarning ?? null,
      };
    },
    // Commandes de clés refusées explicitement : chacune est gérée par la
    // coquille companion, avant ou au-dessus de l'UI bureau. Les implémenter
    // ici contournerait ses écrans (confirmation d'empreinte, phrase
    // affichée une fois, démontage de l'UI) ; la synchro web reste
    // session + relecture (syncNow).
    async syncSetupEncryption(): Promise<never> {
      // Premier appareil : création automatique par la coquille, avant
      // montage de l'UI ; ici, les clés existent déjà.
      throw unsupported("Les clés se créent au premier appareil, dans la coquille web.");
    },
    async syncPairingStart(): Promise<never> {
      // Nouvel appareil : pas encore déverrouillé, l'UI bureau n'est pas
      // montée ; l'écran d'appairage de la coquille crée la demande.
      throw unsupported("L'appairage de cet appareil se fait dans la coquille web.");
    },
    async syncPairingPoll(): Promise<never> {
      // Idem : l'attente d'approbation vit dans l'écran d'appairage.
      throw unsupported("L'appairage de cet appareil se fait dans la coquille web.");
    },
    async syncPairingLookup(): Promise<never> {
      // Approbation : scan caméra et confirmation d'empreinte dans
      // l'overlay de la coquille (action Session), jamais sans confirmation
      // visuelle via l'IPC.
      throw unsupported("L'approbation d'un appareil se fait dans Réglages → Session.");
    },
    async syncPairingApprove(): Promise<never> {
      // Idem : seul l'écran de confirmation de la coquille envoie la clé.
      throw unsupported("L'approbation d'un appareil se fait dans Réglages → Session.");
    },
    async syncRecoverWithPhrase(): Promise<never> {
      // Récupération : avant déverrouillage, dans la coquille.
      throw unsupported("La récupération par phrase de secours se fait dans la coquille web.");
    },
    async syncRegenerateRecovery(): Promise<never> {
      // Régénération : proposée par la coquille après une récupération,
      // avec affichage unique de la nouvelle phrase ; aucun écran de l'UI
      // bureau web ne l'affiche (section synchronisation masquée).
      throw unsupported("La phrase de secours se régénère dans la coquille web.");
    },
    async syncTransitionLegacy(): Promise<never> {
      // Transition : écran de la coquille avant déverrouillage, réessai de
      // suppression par sa bannière ensuite.
      throw unsupported("La transition se fait dans la coquille web.");
    },
    async syncRemoveDevice(): Promise<never> {
      // Retrait : action Session de la coquille, qui démonte l'UI et
      // supprime la clé locale ; l'IPC seul ne peut pas démonter l'UI.
      throw unsupported("Retirez cet appareil depuis Réglages → Session.");
    },
    async syncLock(): Promise<never> {
      // Verrouillage de confidentialité : action Session de la coquille,
      // qui démonte l'UI et efface la mémoire de la page.
      throw unsupported("Verrouillez depuis Réglages → Session.");
    },
    async syncNow(): Promise<SyncReport> {
      const rows = await fetchRows();
      await Promise.all(rows.map((row) => rowToReminder(row)));
      lastSyncedAt = now().toISOString();
      return {
        pushed: 0,
        pulled: rows.length,
        pushedDeleted: 0,
        pulledDeleted: 0,
        conflicts: 0,
        warnings: [],
        syncedAt: lastSyncedAt,
      };
    },
    /**
     * Échange des préférences synchronisées (LWW, preferences.ts) : pull
     * appliqué à la config locale stockée, ou push du sous-ensemble
     * courant chiffré — jamais de clair. Non bloquant : une erreur réseau
     * ou un payload serveur illisible laisse config et dirty intacts et
     * renvoie quand même le statut (nouvel essai au prochain échange).
     */
    async syncPreferencesSync(): Promise<SyncStatus> {
      const meta = loadPreferencesMeta();
      const result = await syncPreferences({
        supabase,
        userId,
        dataKey,
        meta,
        localPayload: extractPreferences(loadConfig()),
      });
      // Un changement local survenu pendant l'échange (dirtyAt plus récent
      // que celui de départ) ne doit être ni écrasé par un pull ni soldé
      // par un push : il repartira au prochain échange.
      const currentMeta = loadPreferencesMeta();
      const changedDuring =
        currentMeta.dirtyAt !== null &&
        currentMeta.dirtyAt !== meta.dirtyAt &&
        (result.serverUpdatedAt === null ||
          Date.parse(currentMeta.dirtyAt) > Date.parse(result.serverUpdatedAt));
      if (result.action === "pulled" && result.payload && !changedDuring) {
        writeJson("config", applyPreferences(loadConfig(), result.payload));
      }
      if (result.action !== "error") {
        savePreferencesMeta(
          changedDuring
            ? { syncedAt: result.meta.syncedAt, dirtyAt: currentMeta.dirtyAt }
            : result.meta,
        );
        lastSyncedAt = now().toISOString();
      }
      return buildSyncStatus();
    },

    // --- Photo d'accueil : pas de proxy Unsplash côté web --------------------
    async homePhotoUnsplash(_input: HomePhotoInput): Promise<HomePhoto | null> {
      return null;
    },
    async homePhotoSeenList(): Promise<string[]> {
      return readJson<string[]>("seen-photos") ?? [];
    },
    async homePhotoSeenRecord(input: HomePhotoSeenInput): Promise<void> {
      const seen = readJson<string[]>("seen-photos") ?? [];
      if (!seen.includes(input.id)) writeJson("seen-photos", [...seen, input.id].slice(-200));
    },
  };
  return api;
}
