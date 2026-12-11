/**
 * Préférences synchronisées DayaliCompagnon — payload partagé bureau / PWA.
 *
 * Sous-ensemble de `Config` qui suit l'utilisateur d'un appareil à l'autre
 * (thème, couleur, heures, notifications, fin de journée, citations) :
 * chiffré E2E côté companion (`AAD.preferences`), stocké dans la table
 * Supabase `user_preferences`. Tout le reste de la config reste local au
 * vault / à l'appareil : dashboard, vues, versioning, limits, sync,
 * `quotes.pinnedIds`, `appearance.homeImage.showCredit`… ne sont jamais
 * dans le payload.
 *
 * Format figé v1, ordre de champs fixe à la sérialisation (extract et
 * serialize construisent dans cet ordre, le vecteur déterministe
 * companion/test-vectors/preferences-v1.json le verrouille à l'octet près) :
 *   {"v":1,"dayStartHour":…,"openDashboardOnLaunch":…,"locale":…,
 *    "weekStartsOn":…,"appearance":{…},"notifications":{…},
 *    "endOfDay":{…},"quotes":{…}}
 *
 * Lecture tolérante, jamais bloquante : chaque champ est optionnel et
 * validé individuellement (bornes du schéma config) ; un champ invalide
 * est ignoré, les champs inconnus aussi. `v !== 1` ou JSON illisible =
 * payload ignoré entièrement : repli sur la config locale, jamais de
 * crash ni d'écrasement.
 */

import { z } from "zod";
import type { Config } from "./contracts/types";

/**
 * `Config` du contrat UI ne déclare pas encore `endOfDay` (présent dans
 * docs/schemas/config.schema.json et sur disque) : ce type étendu le lit
 * et l'écrit sans toucher au contrat. `applyPreferences` renvoie ce type,
 * sous-type de `Config`.
 */
export interface PreferencesConfig extends Config {
  readonly endOfDay?: {
    readonly enabled?: boolean;
    readonly proposeCarryOver?: boolean;
  };
}

export type PreferencesTheme = "auto" | "light" | "dark" | "amoled";
export type PreferencesHomeImageMode = "unsplash" | "bundled" | "folder";
export type PreferencesQuotesMode = "api-preferred" | "bundled-only" | "custom-only";
export type PreferencesQuotesProvider = "none" | "wikiquote";

/** Payload complet, tel qu'extrait d'une config et chiffré pour envoi. */
export interface PreferencesPayload {
  v: 1;
  dayStartHour: number;
  openDashboardOnLaunch: boolean;
  locale: string;
  weekStartsOn: 0 | 1 | 6;
  appearance: {
    theme: PreferencesTheme;
    accentColor: string;
    homeImageMode: PreferencesHomeImageMode;
    homeImageQuery: string | null;
    homeImageDim: number;
    greetingVariants: boolean;
  };
  notifications: {
    lateNightEnabled: boolean;
    lateNightAfterHour: number;
    dueRemindersEnabled: boolean;
    dayStartEnabled: boolean;
    dayStartHour: number;
    eventsEnabled: boolean;
    eventsMinutesBefore: number;
    remindersEnabled: boolean;
    remindersDigestHour: number;
  };
  endOfDay: {
    enabled: boolean;
    proposeCarryOver: boolean;
  };
  quotes: {
    mode: PreferencesQuotesMode;
    provider: PreferencesQuotesProvider;
    refreshHour: number;
    includeCustom: boolean;
  };
}

/**
 * Payload relu (déchiffré puis validé) : chaque champ peut être absent
 * (manquant ou invalide à la lecture). `applyPreferences` ne touche qu'aux
 * champs présents ; `homeImageQuery: null` est une valeur explicite
 * (« pas de mots-clés »), distincte d'un champ absent.
 */
export interface ParsedPreferencesPayload {
  v: 1;
  dayStartHour?: number | undefined;
  openDashboardOnLaunch?: boolean | undefined;
  locale?: string | undefined;
  weekStartsOn?: 0 | 1 | 6 | undefined;
  appearance?:
    | {
        theme?: PreferencesTheme | undefined;
        accentColor?: string | undefined;
        homeImageMode?: PreferencesHomeImageMode | undefined;
        homeImageQuery?: string | null | undefined;
        homeImageDim?: number | undefined;
        greetingVariants?: boolean | undefined;
      }
    | undefined;
  notifications?:
    | {
        lateNightEnabled?: boolean | undefined;
        lateNightAfterHour?: number | undefined;
        dueRemindersEnabled?: boolean | undefined;
        dayStartEnabled?: boolean | undefined;
        dayStartHour?: number | undefined;
        eventsEnabled?: boolean | undefined;
        eventsMinutesBefore?: number | undefined;
        remindersEnabled?: boolean | undefined;
        remindersDigestHour?: number | undefined;
      }
    | undefined;
  endOfDay?:
    | {
        enabled?: boolean | undefined;
        proposeCarryOver?: boolean | undefined;
      }
    | undefined;
  quotes?:
    | {
        mode?: PreferencesQuotesMode | undefined;
        provider?: PreferencesQuotesProvider | undefined;
        refreshHour?: number | undefined;
        includeCustom?: boolean | undefined;
      }
    | undefined;
}

// Bornes du schéma config (docs/schemas/config.schema.json). Chaque champ
// est optionnel avec repli `undefined` : un champ hors bornes ou du
// mauvais type est ignoré sans invalider le reste du payload.
const hour = z.number().int().min(0).max(23);
const bool = z.boolean();

const parsedPreferencesSchema = z.object({
  v: z.literal(1),
  dayStartHour: hour.optional().catch(undefined),
  openDashboardOnLaunch: bool.optional().catch(undefined),
  locale: z
    .string()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
    .optional()
    .catch(undefined),
  weekStartsOn: z
    .union([z.literal(0), z.literal(1), z.literal(6)])
    .optional()
    .catch(undefined),
  appearance: z
    .object({
      theme: z.enum(["auto", "light", "dark", "amoled"]).optional().catch(undefined),
      accentColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional()
        .catch(undefined),
      homeImageMode: z.enum(["unsplash", "bundled", "folder"]).optional().catch(undefined),
      homeImageQuery: z.string().max(120).nullable().optional().catch(undefined),
      homeImageDim: z.number().min(0).max(0.85).optional().catch(undefined),
      greetingVariants: bool.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  notifications: z
    .object({
      lateNightEnabled: bool.optional().catch(undefined),
      lateNightAfterHour: hour.optional().catch(undefined),
      dueRemindersEnabled: bool.optional().catch(undefined),
      dayStartEnabled: bool.optional().catch(undefined),
      dayStartHour: hour.optional().catch(undefined),
      eventsEnabled: bool.optional().catch(undefined),
      eventsMinutesBefore: z.number().int().min(0).max(180).optional().catch(undefined),
      remindersEnabled: bool.optional().catch(undefined),
      remindersDigestHour: hour.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  endOfDay: z
    .object({
      enabled: bool.optional().catch(undefined),
      proposeCarryOver: bool.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  quotes: z
    .object({
      mode: z.enum(["api-preferred", "bundled-only", "custom-only"]).optional().catch(undefined),
      provider: z.enum(["none", "wikiquote"]).optional().catch(undefined),
      refreshHour: hour.optional().catch(undefined),
      includeCustom: bool.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/**
 * Valide un payload relu (objet déjà parsé, ou chaîne JSON). Renvoie
 * `null` si le payload doit être ignoré entièrement : JSON illisible,
 * pas un objet, ou `v !== 1`. Sinon, les champs invalides ou inconnus
 * sont simplement absents du résultat.
 */
export function parsePreferencesPayload(input: unknown): ParsedPreferencesPayload | null {
  let value: unknown = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if ((value as { v?: unknown }).v !== 1) return null;
  const result = parsedPreferencesSchema.safeParse(value);
  return result.success ? (result.data as ParsedPreferencesPayload) : null;
}

/**
 * Extrait le sous-ensemble synchronisable d'une config, dans l'ordre de
 * champs figé du format v1. Les champs optionnels absents de la config
 * prennent les défauts du schéma config (notifications dayStart/events/
 * reminders : false/8, false/10, false/18).
 */
export function extractPreferences(config: PreferencesConfig): PreferencesPayload {
  return {
    v: 1,
    dayStartHour: config.dayStartHour,
    openDashboardOnLaunch: config.openDashboardOnLaunch,
    locale: config.locale,
    weekStartsOn: config.weekStartsOn,
    appearance: {
      theme: config.appearance.theme ?? "auto",
      accentColor: config.appearance.accentColor ?? "#c2703d",
      homeImageMode: config.appearance.homeImage?.mode ?? "unsplash",
      homeImageQuery: config.appearance.homeImage?.unsplashQuery ?? null,
      homeImageDim: config.appearance.homeImage?.dim ?? 0.35,
      greetingVariants: config.appearance.greeting.variants,
    },
    notifications: {
      lateNightEnabled: config.notifications?.lateNight?.enabled ?? true,
      lateNightAfterHour: config.notifications?.lateNight?.afterHour ?? 23,
      dueRemindersEnabled: config.notifications?.dueReminders?.enabled ?? false,
      dayStartEnabled: config.notifications?.dayStart?.enabled ?? false,
      dayStartHour: config.notifications?.dayStart?.hour ?? 8,
      eventsEnabled: config.notifications?.events?.enabled ?? false,
      eventsMinutesBefore: config.notifications?.events?.minutesBefore ?? 10,
      remindersEnabled: config.notifications?.reminders?.enabled ?? false,
      remindersDigestHour: config.notifications?.reminders?.digestHour ?? 18,
    },
    endOfDay: {
      enabled: config.endOfDay?.enabled ?? true,
      proposeCarryOver: config.endOfDay?.proposeCarryOver ?? true,
    },
    quotes: {
      mode: config.quotes?.mode ?? "bundled-only",
      provider: config.quotes?.api?.provider ?? "none",
      refreshHour: config.quotes?.refreshHour ?? 4,
      includeCustom: config.quotes?.includeCustom ?? true,
    },
  };
}

/**
 * Sérialise un payload complet en JSON à ordre de champs fixe (reconstruit
 * l'objet dans l'ordre figé, quel que soit l'ordre d'entrée) : c'est cette
 * chaîne exacte qui est chiffrée, des deux côtés.
 */
export function serializePreferences(payload: PreferencesPayload): string {
  return JSON.stringify({
    v: 1,
    dayStartHour: payload.dayStartHour,
    openDashboardOnLaunch: payload.openDashboardOnLaunch,
    locale: payload.locale,
    weekStartsOn: payload.weekStartsOn,
    appearance: {
      theme: payload.appearance.theme,
      accentColor: payload.appearance.accentColor,
      homeImageMode: payload.appearance.homeImageMode,
      homeImageQuery: payload.appearance.homeImageQuery,
      homeImageDim: payload.appearance.homeImageDim,
      greetingVariants: payload.appearance.greetingVariants,
    },
    notifications: {
      lateNightEnabled: payload.notifications.lateNightEnabled,
      lateNightAfterHour: payload.notifications.lateNightAfterHour,
      dueRemindersEnabled: payload.notifications.dueRemindersEnabled,
      dayStartEnabled: payload.notifications.dayStartEnabled,
      dayStartHour: payload.notifications.dayStartHour,
      eventsEnabled: payload.notifications.eventsEnabled,
      eventsMinutesBefore: payload.notifications.eventsMinutesBefore,
      remindersEnabled: payload.notifications.remindersEnabled,
      remindersDigestHour: payload.notifications.remindersDigestHour,
    },
    endOfDay: {
      enabled: payload.endOfDay.enabled,
      proposeCarryOver: payload.endOfDay.proposeCarryOver,
    },
    quotes: {
      mode: payload.quotes.mode,
      provider: payload.quotes.provider,
      refreshHour: payload.quotes.refreshHour,
      includeCustom: payload.quotes.includeCustom,
    },
  });
}

/** Égalité de deux payloads complets (via la sérialisation canonique). */
export function preferencesEqual(a: PreferencesPayload, b: PreferencesPayload): boolean {
  return serializePreferences(a) === serializePreferences(b);
}

/** Vrai si le sous-ensemble synchronisable diffère entre deux configs. */
export function preferencesSubsetChanged(
  before: PreferencesConfig,
  after: PreferencesConfig,
): boolean {
  return !preferencesEqual(extractPreferences(before), extractPreferences(after));
}

/** Entrées définies uniquement, pour ne pas écraser un champ absent du payload. */
function defined<T extends Record<string, unknown>>(
  entries: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) kept[key] = value;
  }
  return kept as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/**
 * Applique un payload relu à une config : renvoie une **nouvelle** config
 * (l'entrée n'est pas mutée), seuls les champs présents du payload sont
 * repris, tout le reste — y compris les champs non synchronisés imbriqués
 * (`homeImage.showCredit`, `quotes.pinnedIds`…) — est préservé tel quel.
 */
export function applyPreferences(
  config: PreferencesConfig,
  payload: ParsedPreferencesPayload,
): PreferencesConfig {
  const appearance = payload.appearance;
  const notifications = payload.notifications;
  const quotes = payload.quotes;

  const homeImagePatch = defined({
    mode: appearance?.homeImageMode,
    unsplashQuery: appearance?.homeImageQuery,
    dim: appearance?.homeImageDim,
  });
  const lateNightPatch = defined({
    enabled: notifications?.lateNightEnabled,
    afterHour: notifications?.lateNightAfterHour,
  });
  const dueRemindersPatch = defined({ enabled: notifications?.dueRemindersEnabled });
  const dayStartPatch = defined({
    enabled: notifications?.dayStartEnabled,
    hour: notifications?.dayStartHour,
  });
  const eventsPatch = defined({
    enabled: notifications?.eventsEnabled,
    minutesBefore: notifications?.eventsMinutesBefore,
  });
  const remindersPatch = defined({
    enabled: notifications?.remindersEnabled,
    digestHour: notifications?.remindersDigestHour,
  });
  const quotesApiPatch = defined({ provider: quotes?.provider });
  const endOfDayPatch = defined({
    enabled: payload.endOfDay?.enabled,
    proposeCarryOver: payload.endOfDay?.proposeCarryOver,
  });

  // Un sous-objet absent de la config n'est créé que si le payload apporte
  // au moins un de ses champs : appliquer un payload vide ne change rien.
  const mergeSection = <T extends object>(
    current: T | undefined,
    patch: Partial<T>,
  ): T | undefined =>
    current === undefined && Object.keys(patch).length === 0
      ? undefined
      : ({ ...current, ...patch } as T);

  const homeImage = mergeSection(config.appearance.homeImage, homeImagePatch);
  const nextNotifications = mergeSection(config.notifications, {
    ...defined({
      lateNight: mergeSection(config.notifications?.lateNight, lateNightPatch),
      dueReminders: mergeSection(config.notifications?.dueReminders, dueRemindersPatch),
      dayStart: mergeSection(config.notifications?.dayStart, dayStartPatch),
      events: mergeSection(config.notifications?.events, eventsPatch),
      reminders: mergeSection(config.notifications?.reminders, remindersPatch),
    }),
  });
  const nextQuotes = mergeSection(config.quotes, {
    ...defined({
      mode: quotes?.mode,
      refreshHour: quotes?.refreshHour,
      includeCustom: quotes?.includeCustom,
      api: mergeSection(config.quotes?.api, quotesApiPatch),
    }),
  });
  const nextEndOfDay = mergeSection(config.endOfDay, endOfDayPatch);

  return {
    ...config,
    ...defined({
      dayStartHour: payload.dayStartHour,
      openDashboardOnLaunch: payload.openDashboardOnLaunch,
      locale: payload.locale,
      weekStartsOn: payload.weekStartsOn,
    }),
    appearance: {
      ...config.appearance,
      ...defined({
        theme: appearance?.theme,
        accentColor: appearance?.accentColor,
      }),
      greeting: {
        ...config.appearance.greeting,
        ...defined({ variants: appearance?.greetingVariants }),
      },
      ...(homeImage === undefined ? {} : { homeImage }),
    },
    ...(nextNotifications === undefined ? {} : { notifications: nextNotifications }),
    ...(nextQuotes === undefined ? {} : { quotes: nextQuotes }),
    ...(nextEndOfDay === undefined ? {} : { endOfDay: nextEndOfDay }),
  };
}
