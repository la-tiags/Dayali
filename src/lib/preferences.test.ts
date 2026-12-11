import { describe, expect, it } from "vitest";
import { MOCK_DEFAULT_CONFIG } from "./contracts/defaults";
import {
  applyPreferences,
  extractPreferences,
  type PreferencesConfig,
  type PreferencesPayload,
  parsePreferencesPayload,
  preferencesEqual,
  preferencesSubsetChanged,
  serializePreferences,
} from "./preferences";

/** Payload du vecteur déterministe figé (companion/test-vectors/preferences-v1.json). */
const VECTOR_PAYLOAD: PreferencesPayload = {
  v: 1,
  dayStartHour: 5,
  openDashboardOnLaunch: true,
  locale: "fr-FR",
  weekStartsOn: 1,
  appearance: {
    theme: "dark",
    accentColor: "#75bde8",
    homeImageMode: "bundled",
    homeImageQuery: null,
    homeImageDim: 0.35,
    greetingVariants: true,
  },
  notifications: {
    lateNightEnabled: true,
    lateNightAfterHour: 23,
    dueRemindersEnabled: true,
    dayStartEnabled: false,
    dayStartHour: 8,
    eventsEnabled: true,
    eventsMinutesBefore: 10,
    remindersEnabled: false,
    remindersDigestHour: 18,
  },
  endOfDay: { enabled: true, proposeCarryOver: false },
  quotes: { mode: "bundled-only", provider: "none", refreshHour: 4, includeCustom: true },
};

const VECTOR_JSON =
  '{"v":1,"dayStartHour":5,"openDashboardOnLaunch":true,"locale":"fr-FR","weekStartsOn":1,' +
  '"appearance":{"theme":"dark","accentColor":"#75bde8","homeImageMode":"bundled",' +
  '"homeImageQuery":null,"homeImageDim":0.35,"greetingVariants":true},' +
  '"notifications":{"lateNightEnabled":true,"lateNightAfterHour":23,"dueRemindersEnabled":true,' +
  '"dayStartEnabled":false,"dayStartHour":8,"eventsEnabled":true,"eventsMinutesBefore":10,' +
  '"remindersEnabled":false,"remindersDigestHour":18},' +
  '"endOfDay":{"enabled":true,"proposeCarryOver":false},' +
  '"quotes":{"mode":"bundled-only","provider":"none","refreshHour":4,"includeCustom":true}}';

function fullConfig(): PreferencesConfig {
  return {
    ...MOCK_DEFAULT_CONFIG,
    dayStartHour: 5,
    openDashboardOnLaunch: true,
    appearance: {
      theme: "dark",
      accentColor: "#75bde8",
      greeting: { variants: true },
      homeImage: { mode: "bundled", unsplashQuery: null, showCredit: true, dim: 0.35 },
    },
    notifications: {
      lateNight: { enabled: true, afterHour: 23 },
      dueReminders: { enabled: true },
      dayStart: { enabled: false, hour: 8 },
      events: { enabled: true, minutesBefore: 10 },
      reminders: { enabled: false, digestHour: 18 },
    },
    endOfDay: { enabled: true, proposeCarryOver: false },
    quotes: {
      mode: "bundled-only",
      api: { provider: "none" },
      refreshHour: 4,
      includeCustom: true,
      pinnedIds: ["x"],
    },
  };
}

describe("extractPreferences / serializePreferences", () => {
  it("extrait le payload du vecteur, sérialisé à l'octet près (604 octets)", () => {
    const payload = extractPreferences(fullConfig());
    expect(payload).toEqual(VECTOR_PAYLOAD);
    expect(serializePreferences(payload)).toBe(VECTOR_JSON);
    expect(new TextEncoder().encode(VECTOR_JSON)).toHaveLength(604);
  });

  it("sérialise dans l'ordre figé quel que soit l'ordre d'entrée", () => {
    const shuffled = JSON.parse(VECTOR_JSON) as PreferencesPayload;
    const reversed = Object.fromEntries(Object.entries(shuffled).reverse()) as PreferencesPayload;
    expect(serializePreferences(reversed)).toBe(VECTOR_JSON);
  });

  it("applique les défauts du schéma aux champs optionnels absents", () => {
    const minimal: PreferencesConfig = {
      schemaVersion: 3,
      dayStartHour: 4,
      openDashboardOnLaunch: false,
      locale: "fr-FR",
      weekStartsOn: 1,
      dashboard: { columns: 12, rowHeight: 40, widgets: [] },
      views: [],
      appearance: { greeting: { variants: false } },
    };
    expect(extractPreferences(minimal)).toEqual({
      v: 1,
      dayStartHour: 4,
      openDashboardOnLaunch: false,
      locale: "fr-FR",
      weekStartsOn: 1,
      appearance: {
        theme: "auto",
        accentColor: "#c2703d",
        homeImageMode: "unsplash",
        homeImageQuery: null,
        homeImageDim: 0.35,
        greetingVariants: false,
      },
      notifications: {
        lateNightEnabled: true,
        lateNightAfterHour: 23,
        dueRemindersEnabled: false,
        dayStartEnabled: false,
        dayStartHour: 8,
        eventsEnabled: false,
        eventsMinutesBefore: 10,
        remindersEnabled: false,
        remindersDigestHour: 18,
      },
      endOfDay: { enabled: true, proposeCarryOver: true },
      quotes: { mode: "bundled-only", provider: "none", refreshHour: 4, includeCustom: true },
    });
  });

  it("n'inclut rien d'autre (dashboard, vues, pinnedIds, showCredit exclus)", () => {
    const serialized = serializePreferences(extractPreferences(fullConfig()));
    for (const excluded of ["dashboard", "views", "pinnedIds", "showCredit", "schemaVersion"]) {
      expect(serialized).not.toContain(excluded);
    }
  });
});

describe("parsePreferencesPayload", () => {
  it("relit le payload complet (objet ou chaîne JSON)", () => {
    expect(parsePreferencesPayload(VECTOR_JSON)).toEqual(VECTOR_PAYLOAD);
    expect(parsePreferencesPayload(JSON.parse(VECTOR_JSON))).toEqual(VECTOR_PAYLOAD);
  });

  it("ignore entièrement v !== 1, JSON illisible et non-objets", () => {
    expect(parsePreferencesPayload({ ...VECTOR_PAYLOAD, v: 2 })).toBeNull();
    expect(parsePreferencesPayload({ dayStartHour: 5 })).toBeNull();
    expect(parsePreferencesPayload("{pas du json")).toBeNull();
    expect(parsePreferencesPayload(null)).toBeNull();
    expect(parsePreferencesPayload([1, 2])).toBeNull();
    expect(parsePreferencesPayload(42)).toBeNull();
  });

  it("ignore les champs inconnus et les champs invalides, garde les autres", () => {
    const parsed = parsePreferencesPayload({
      v: 1,
      dayStartHour: 24, // hors bornes
      locale: "FR_fr", // regex
      weekStartsOn: 2,
      inconnu: "x",
      appearance: { theme: "neon", accentColor: "bleu", homeImageDim: 0.9, greetingVariants: true },
      notifications: { eventsMinutesBefore: 181, lateNightAfterHour: 22 },
      quotes: { mode: "autre", provider: "wikiquote" },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.dayStartHour).toBeUndefined();
    expect(parsed?.locale).toBeUndefined();
    expect(parsed?.weekStartsOn).toBeUndefined();
    expect(parsed?.appearance?.theme).toBeUndefined();
    expect(parsed?.appearance?.accentColor).toBeUndefined();
    expect(parsed?.appearance?.homeImageDim).toBeUndefined();
    expect(parsed?.appearance?.greetingVariants).toBe(true);
    expect(parsed?.notifications?.eventsMinutesBefore).toBeUndefined();
    expect(parsed?.notifications?.lateNightAfterHour).toBe(22);
    expect(parsed?.quotes?.mode).toBeUndefined();
    expect(parsed?.quotes?.provider).toBe("wikiquote");
    expect(parsed).not.toHaveProperty("inconnu");
  });

  it("distingue homeImageQuery null (explicite) d'un champ invalide (absent)", () => {
    expect(
      parsePreferencesPayload({ v: 1, appearance: { homeImageQuery: null } })?.appearance
        ?.homeImageQuery,
    ).toBeNull();
    expect(
      parsePreferencesPayload({ v: 1, appearance: { homeImageQuery: 42 } })?.appearance
        ?.homeImageQuery,
    ).toBeUndefined();
  });

  it("tolère des sections du mauvais type", () => {
    const parsed = parsePreferencesPayload({ v: 1, appearance: "dark", dayStartHour: 6 });
    expect(parsed?.appearance).toBeUndefined();
    expect(parsed?.dayStartHour).toBe(6);
  });
});

describe("applyPreferences", () => {
  it("applique le payload complet sans muter l'entrée ni perdre le non-synchronisé", () => {
    const config = fullConfig();
    const before = structuredClone(config);
    const changed: PreferencesPayload = {
      ...VECTOR_PAYLOAD,
      dayStartHour: 7,
      appearance: { ...VECTOR_PAYLOAD.appearance, theme: "amoled", homeImageQuery: "neige" },
      endOfDay: { enabled: false, proposeCarryOver: true },
      quotes: { mode: "custom-only", provider: "wikiquote", refreshHour: 6, includeCustom: false },
    };
    const next = applyPreferences(config, changed);
    expect(config).toEqual(before);
    expect(next).not.toBe(config);
    expect(next.dayStartHour).toBe(7);
    expect(next.appearance.theme).toBe("amoled");
    expect(next.appearance.homeImage?.unsplashQuery).toBe("neige");
    expect(next.appearance.homeImage?.showCredit).toBe(true);
    expect(next.endOfDay).toEqual({ enabled: false, proposeCarryOver: true });
    expect(next.quotes?.mode).toBe("custom-only");
    expect(next.quotes?.api?.provider).toBe("wikiquote");
    expect(next.quotes?.pinnedIds).toEqual(["x"]);
    expect(next.dashboard).toBe(config.dashboard);
    expect(next.views).toBe(config.views);
    // Aller-retour : extraire la config appliquée redonne le payload.
    expect(extractPreferences(next)).toEqual(changed);
  });

  it("un payload partiel ne touche que ses champs ; un payload vide ne change rien", () => {
    const config = fullConfig();
    const next = applyPreferences(config, { v: 1, appearance: { theme: "light" } });
    expect(next.appearance.theme).toBe("light");
    expect(next.appearance.accentColor).toBe("#75bde8");
    expect(next.dayStartHour).toBe(5);
    expect(applyPreferences(config, { v: 1 })).toEqual(config);
  });

  it("crée les sections absentes seulement si le payload les apporte", () => {
    const minimal: PreferencesConfig = {
      schemaVersion: 3,
      dayStartHour: 4,
      openDashboardOnLaunch: false,
      locale: "fr-FR",
      weekStartsOn: 1,
      dashboard: { columns: 12, rowHeight: 40, widgets: [] },
      views: [],
      appearance: { greeting: { variants: true } },
    };
    const untouched = applyPreferences(minimal, { v: 1, dayStartHour: 6 });
    expect(untouched.notifications).toBeUndefined();
    expect(untouched.quotes).toBeUndefined();
    expect(untouched.endOfDay).toBeUndefined();
    expect(untouched.appearance.homeImage).toBeUndefined();

    const filled = applyPreferences(minimal, VECTOR_PAYLOAD);
    expect(filled.notifications?.events).toEqual({ enabled: true, minutesBefore: 10 });
    expect(filled.quotes?.api).toEqual({ provider: "none" });
    expect(filled.endOfDay).toEqual({ enabled: true, proposeCarryOver: false });
    expect(filled.appearance.homeImage).toEqual({
      mode: "bundled",
      unsplashQuery: null,
      dim: 0.35,
    });
  });
});

describe("preferencesEqual / preferencesSubsetChanged", () => {
  it("compare les payloads complets", () => {
    expect(preferencesEqual(VECTOR_PAYLOAD, structuredClone(VECTOR_PAYLOAD))).toBe(true);
    expect(preferencesEqual(VECTOR_PAYLOAD, { ...VECTOR_PAYLOAD, dayStartHour: 6 })).toBe(false);
  });

  it("détecte un changement du sous-ensemble, pas un changement local", () => {
    const config = fullConfig();
    expect(preferencesSubsetChanged(config, config)).toBe(false);
    expect(
      preferencesSubsetChanged(config, {
        ...config,
        dashboard: { ...config.dashboard, rowHeight: 48 },
      }),
    ).toBe(false);
    expect(
      preferencesSubsetChanged(config, {
        ...config,
        appearance: { ...config.appearance, theme: "light" },
      }),
    ).toBe(true);
    expect(
      preferencesSubsetChanged(config, {
        ...config,
        endOfDay: { enabled: false, proposeCarryOver: false },
      }),
    ).toBe(true);
  });
});
