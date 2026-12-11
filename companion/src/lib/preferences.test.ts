import { describe, expect, it } from "vitest";
import {
  extractPreferences,
  type PreferencesPayload,
  parsePreferencesPayload,
  serializePreferences,
} from "@/lib/preferences";
import vectors from "../../test-vectors/preferences-v1.json";
import { AAD, decryptText, encryptText, generateDataKey } from "./crypto";
import { FakeSupabase } from "./fake-supabase.test-helper";
import {
  decidePreferencesSync,
  EMPTY_PREFERENCES_META,
  type PreferencesSyncMeta,
  syncPreferences,
} from "./preferences";
import { createWebIpc, type WebStorage } from "./web-ipc";

/**
 * Préférences synchronisées : vecteur déterministe inter-langages, décision
 * LWW pure, échange pull/push sur faux Supabase (aucun réseau, aucune
 * écriture réelle) et intégration IPC web (dirty sur configPatch, pull
 * appliqué à la config locale, payload invalide ignoré).
 */

const USER_ID = "11111111-2222-4333-8444-555555555555";
const SERVER_AT = "2026-12-11T09:00:00.000Z";
const BEFORE = "2026-12-11T08:00:00.000Z";
const AFTER = "2026-12-11T12:00:00.000Z";

/** Valeur figée du contrat : le script indépendant et WebCrypto doivent la reproduire. */
const EXPECTED_ENCRYPTED =
  "e1.UFFSU1RVVldYWVpb6QVAVt5hlcQ410Q2uYDxoatAiJkAS68OBuaQvp4E9Ac5jeW8GULc2iW7kPC26tvtpVkDfAY_PgL8p4hhjfMm9EJHmsir3zUGR5KPXOonODf0svElzscqTpELPaR_Yu1oxMF4-CHehU1yQ1zQUERqP5Q7MzjlLGcwgaK6PsL7_vXsg6Q8N2oObKnmPGzurXU7QzJnz0it6BAdntHYjNQZkr9XiiWipPtc5FdzAAELvLU6D7zESY4OrL_kunlGaN49_6rCmLqmK4nbVNc6xx0_YKfafkxz95katAdxIEWtU-g94pLapy5YuoS56cEhh4aIk0JCigSjCP7yWYG4ot8Q1LA2yaLZoWUIBaSwKv8JR3diB9Dz3BWDjckHB9iUKE0NTfoirTXsN1C3Ab3j083YelRCld6TRdPs49VVl8ejZJN_hKNoChfBvgF6l2eQe7nNobcFPacszwYORgZRPO7atzH82C8TeRSZ_ecYtv76RhYUGyA8QdN5IVYcJl0lkj7H4lJ0DMfFlPmiT6QtzsdQbwadBleKA1AyKX-GfIHehpdVD4VgfxrD6vmO-jpRD9J23IC1Ieh212wLbRmjh-Hgcp4tXRzg87QC52oTr6xsDFIzsYz7xyXgCI8OojQQ3UTdvEDzMnLZSJOI7KrMIRCgxuDzQu92-mLNN0yLjJlZO0xErX3dAA0Ffi-WXnAKT5Cg2u-D_OFOkqmjXTknwp5Uv2hG0rQmgvshemSXDCMdLshAIpG6xj4PqleJ3OZuSWNtxPKyTrqSBX1BcJTFhOKnwcC5-vwgcb3Zrrzu_Mr9h1eTpyQixBmJn22_Usk";

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

const LOCAL_PAYLOAD = vectors.inputs.payload as PreferencesPayload;

async function seedServerRow(
  db: FakeSupabase,
  dataKey: Uint8Array,
  payload: PreferencesPayload,
  updatedAt = SERVER_AT,
): Promise<void> {
  db.table("user_preferences").push({
    user_id: USER_ID,
    encrypted_payload: await encryptText(dataKey, serializePreferences(payload), AAD.preferences),
    updated_at: updatedAt,
  });
}

async function serverPayload(db: FakeSupabase, dataKey: Uint8Array) {
  const row = db.table("user_preferences")[0];
  if (!row) return null;
  const plaintext = await decryptText(dataKey, row.encrypted_payload as string, AAD.preferences);
  return parsePreferencesPayload(plaintext);
}

describe("vecteur déterministe preferences-v1", () => {
  it("le fichier vecteurs porte la valeur figée du contrat (604 octets)", () => {
    expect(vectors.expected.encrypted).toBe(EXPECTED_ENCRYPTED);
    expect(vectors.inputs.payloadUtf8Bytes).toBe(604);
    expect(new TextEncoder().encode(vectors.inputs.payloadJson)).toHaveLength(604);
    expect(serializePreferences(LOCAL_PAYLOAD)).toBe(vectors.inputs.payloadJson);
  });

  it("WebCrypto reproduit le chiffré à l'octet près (AAD preferences)", async () => {
    expect(AAD.preferences).toBe("dayali-companion:preferences:v1");
    const encrypted = await encryptText(
      hexToBytes(vectors.inputs.dataKeyHex),
      serializePreferences(LOCAL_PAYLOAD),
      AAD.preferences,
      { iv: hexToBytes(vectors.inputs.ivHex) },
    );
    expect(encrypted).toBe(EXPECTED_ENCRYPTED);
    const plaintext = await decryptText(
      hexToBytes(vectors.inputs.dataKeyHex),
      EXPECTED_ENCRYPTED,
      AAD.preferences,
    );
    expect(parsePreferencesPayload(plaintext)).toEqual(LOCAL_PAYLOAD);
  });
});

describe("decidePreferencesSync (LWW pur)", () => {
  const meta = (syncedAt: string | null, dirtyAt: string | null): PreferencesSyncMeta => ({
    syncedAt,
    dirtyAt,
  });

  it("pas de ligne serveur : push d'amorçage, dirty ou non", () => {
    expect(decidePreferencesSync(EMPTY_PREFERENCES_META, null)).toBe("push-seed");
    expect(decidePreferencesSync(meta(BEFORE, AFTER), null)).toBe("push-seed");
  });

  it("local plus récent (dirtyAt > serveur) : push", () => {
    expect(decidePreferencesSync(meta(BEFORE, AFTER), SERVER_AT)).toBe("push");
    // Les deux ont bougé depuis syncedAt : le plus récent gagne.
    expect(decidePreferencesSync(meta(BEFORE, AFTER), "2026-12-11T10:00:00.000Z")).toBe("push");
  });

  it("serveur plus récent que syncedAt et que dirtyAt : pull", () => {
    expect(decidePreferencesSync(meta(BEFORE, null), SERVER_AT)).toBe("pull");
    expect(decidePreferencesSync(meta(null, null), SERVER_AT)).toBe("pull");
    expect(decidePreferencesSync(meta(BEFORE, BEFORE), SERVER_AT)).toBe("pull");
  });

  it("déjà à jour, égalités et horodatage serveur illisible : rien", () => {
    expect(decidePreferencesSync(meta(SERVER_AT, null), SERVER_AT)).toBe("none");
    expect(decidePreferencesSync(meta(BEFORE, SERVER_AT), SERVER_AT)).toBe("none");
    expect(decidePreferencesSync(meta(AFTER, null), SERVER_AT)).toBe("none");
    expect(decidePreferencesSync(meta(BEFORE, AFTER), "pas une date")).toBe("none");
  });
});

describe("syncPreferences (faux Supabase)", () => {
  it("amorçage sans ligne : push chiffré, méta soldée, jamais de clair", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    const result = await syncPreferences({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      meta: { syncedAt: null, dirtyAt: AFTER },
      localPayload: LOCAL_PAYLOAD,
    });
    expect(result.action).toBe("pushed");
    expect(result.meta.dirtyAt).toBeNull();
    expect(result.meta.syncedAt).toBe(db.table("user_preferences")[0]?.updated_at);
    const stored = db.table("user_preferences")[0]?.encrypted_payload as string;
    expect(stored.startsWith("e1.")).toBe(true);
    expect(stored).not.toContain("dark");
    expect(await serverPayload(db, dataKey)).toEqual(LOCAL_PAYLOAD);
  });

  it("serveur plus récent : pull, payload renvoyé, méta avancée", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    const remote: PreferencesPayload = {
      ...LOCAL_PAYLOAD,
      appearance: { ...LOCAL_PAYLOAD.appearance, theme: "light" },
    };
    await seedServerRow(db, dataKey, remote);
    const result = await syncPreferences({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      meta: { syncedAt: BEFORE, dirtyAt: null },
      localPayload: LOCAL_PAYLOAD,
    });
    expect(result.action).toBe("pulled");
    expect(result.payload?.appearance?.theme).toBe("light");
    expect(result.meta).toEqual({ syncedAt: SERVER_AT, dirtyAt: null });
  });

  it("local plus récent : push écrase la ligne serveur (une seule ligne)", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    await seedServerRow(db, dataKey, {
      ...LOCAL_PAYLOAD,
      appearance: { ...LOCAL_PAYLOAD.appearance, theme: "light" },
    });
    const result = await syncPreferences({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      meta: { syncedAt: BEFORE, dirtyAt: AFTER },
      localPayload: LOCAL_PAYLOAD,
    });
    expect(result.action).toBe("pushed");
    expect(db.table("user_preferences")).toHaveLength(1);
    expect((await serverPayload(db, dataKey))?.appearance?.theme).toBe("dark");
    expect(result.meta.dirtyAt).toBeNull();
  });

  it("à jour : aucun échange, ligne intacte", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    await seedServerRow(db, dataKey, LOCAL_PAYLOAD);
    const before = db.table("user_preferences")[0]?.encrypted_payload;
    const result = await syncPreferences({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      meta: { syncedAt: SERVER_AT, dirtyAt: null },
      localPayload: { ...LOCAL_PAYLOAD, dayStartHour: 9 },
    });
    expect(result.action).toBe("none");
    expect(db.table("user_preferences")[0]?.encrypted_payload).toBe(before);
  });

  it("payload serveur invalide (v2, autre clé) : ignoré, rien écrasé", async () => {
    for (const seed of ["v2", "wrong-key"] as const) {
      const db = new FakeSupabase();
      const dataKey = generateDataKey();
      const encrypted =
        seed === "v2"
          ? await encryptText(dataKey, JSON.stringify({ v: 2, dayStartHour: 9 }), AAD.preferences)
          : await encryptText(
              generateDataKey(),
              serializePreferences(LOCAL_PAYLOAD),
              AAD.preferences,
            );
      db.table("user_preferences").push({
        user_id: USER_ID,
        encrypted_payload: encrypted,
        updated_at: SERVER_AT,
      });
      const result = await syncPreferences({
        supabase: db.client,
        userId: USER_ID,
        dataKey,
        meta: { syncedAt: BEFORE, dirtyAt: null },
        localPayload: LOCAL_PAYLOAD,
      });
      expect(result.action).toBe("invalid");
      expect(result.payload).toBeNull();
      expect(result.error).toBeTruthy();
      // syncedAt avance (pas de re-pull en boucle), ligne serveur intacte.
      expect(result.meta).toEqual({ syncedAt: SERVER_AT, dirtyAt: null });
      expect(db.table("user_preferences")[0]?.encrypted_payload).toBe(encrypted);
    }
  });

  it("erreur réseau : résultat explicite, dirty conservé", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    const meta: PreferencesSyncMeta = { syncedAt: BEFORE, dirtyAt: AFTER };
    db.failNext("user_preferences", "select", "panne réseau simulée");
    const read = await syncPreferences({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      meta,
      localPayload: LOCAL_PAYLOAD,
    });
    expect(read.action).toBe("error");
    expect(read.meta).toEqual(meta);
    expect(read.error).toContain("panne réseau");

    db.failNext("user_preferences", "upsert", "panne réseau simulée");
    const write = await syncPreferences({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      meta,
      localPayload: LOCAL_PAYLOAD,
    });
    expect(write.action).toBe("error");
    expect(write.meta).toEqual(meta);
    expect(db.table("user_preferences")).toHaveLength(0);
  });
});

describe("IPC web : syncPreferencesSync + dirty sur configPatch", () => {
  function memoryStorage(): WebStorage & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
  }

  function metaOf(storage: { map: Map<string, string> }): PreferencesSyncMeta {
    const raw = storage.map.get(`dayali.web.${USER_ID}.preferences-meta`);
    return raw ? (JSON.parse(raw) as PreferencesSyncMeta) : { syncedAt: null, dirtyAt: null };
  }

  it("pull appliqué à la config locale stockée (thème/couleur immédiats)", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    await seedServerRow(db, dataKey, LOCAL_PAYLOAD);
    const storage = memoryStorage();
    const ipc = createWebIpc({ supabase: db.client, userId: USER_ID, dataKey, storage });
    expect((await ipc.configGet()).config.appearance.theme).toBe("auto");

    const status = await ipc.syncPreferencesSync();
    expect(status.linked).toBe(true);
    const config = (await ipc.configGet()).config;
    expect(config.appearance.theme).toBe("dark");
    expect(config.appearance.accentColor).toBe("#75bde8");
    expect(config.dayStartHour).toBe(5);
    // Le non-synchronisé local (dashboard du défaut) est préservé.
    expect(config.dashboard.widgets.length).toBeGreaterThan(0);
    expect(metaOf(storage)).toEqual({ syncedAt: SERVER_AT, dirtyAt: null });
  });

  it("amorçage puis push au changement : configPatch salit, l'échange pousse", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    const storage = memoryStorage();
    let clock = new Date("2026-12-11T13:00:00.000Z");
    const ipc = createWebIpc({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      storage,
      now: () => clock,
    });

    // Amorçage : pas de ligne serveur, le sous-ensemble local est poussé.
    await ipc.syncPreferencesSync();
    expect(db.table("user_preferences")).toHaveLength(1);
    expect(metaOf(storage).dirtyAt).toBeNull();
    expect(await serverPayload(db, dataKey)).toEqual(
      extractPreferences((await ipc.configGet()).config),
    );

    // Patch purement local (dashboard) : pas de dirty.
    const snapshot = await ipc.configGet();
    await ipc.configPatch({
      expectedRevision: snapshot.revision,
      patch: { dashboard: { ...snapshot.config.dashboard, rowHeight: 48 } },
    });
    expect(metaOf(storage).dirtyAt).toBeNull();

    // Patch du sous-ensemble : dirtyAt posé, puis push à l'échange.
    clock = new Date("2026-12-11T14:00:00.000Z");
    const before = await ipc.configGet();
    await ipc.configPatch({
      expectedRevision: before.revision,
      patch: { appearance: { ...before.config.appearance, theme: "amoled" } },
    });
    expect(metaOf(storage).dirtyAt).toBe("2026-12-11T14:00:00.000Z");

    await ipc.syncPreferencesSync();
    expect(metaOf(storage).dirtyAt).toBeNull();
    expect((await serverPayload(db, dataKey))?.appearance?.theme).toBe("amoled");
    expect(db.table("user_preferences")).toHaveLength(1);
  });

  it("payload serveur invalide : config locale inchangée, pas de crash", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    db.table("user_preferences").push({
      user_id: USER_ID,
      encrypted_payload: await encryptText(
        dataKey,
        JSON.stringify({ v: 2, appearance: { theme: "dark" } }),
        AAD.preferences,
      ),
      updated_at: SERVER_AT,
    });
    const storage = memoryStorage();
    const ipc = createWebIpc({ supabase: db.client, userId: USER_ID, dataKey, storage });
    const status = await ipc.syncPreferencesSync();
    expect(status.linked).toBe(true);
    expect((await ipc.configGet()).config.appearance.theme).toBe("auto");
    expect(metaOf(storage)).toEqual({ syncedAt: SERVER_AT, dirtyAt: null });
  });

  it("hors ligne : statut renvoyé, dirty conservé pour le prochain échange", async () => {
    const db = new FakeSupabase();
    const dataKey = generateDataKey();
    const storage = memoryStorage();
    const ipc = createWebIpc({
      supabase: db.client,
      userId: USER_ID,
      dataKey,
      storage,
      now: () => new Date(AFTER),
    });
    const snapshot = await ipc.configGet();
    await ipc.configPatch({
      expectedRevision: snapshot.revision,
      patch: { dayStartHour: 6 },
    });
    expect(metaOf(storage).dirtyAt).toBe(AFTER);

    db.failNext("user_preferences", "select", "panne réseau simulée");
    const status = await ipc.syncPreferencesSync();
    expect(status.linked).toBe(true);
    expect(metaOf(storage).dirtyAt).toBe(AFTER);
    expect(db.table("user_preferences")).toHaveLength(0);

    // Réseau revenu : l'amorçage pousse le changement en attente.
    await ipc.syncPreferencesSync();
    expect(metaOf(storage).dirtyAt).toBeNull();
    expect((await serverPayload(db, dataKey))?.dayStartHour).toBe(6);
  });
});
