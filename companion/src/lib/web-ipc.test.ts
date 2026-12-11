import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import type { Reminder } from "@/lib/contracts/types";
import { AAD, decryptText, encryptText, generateDataKey, isEncrypted } from "./crypto";
import { DEFAULT_LIST_ID, webVaultId } from "./reminders";
import { createWebIpc, UNREADABLE_TITLE, type WebStorage } from "./web-ipc";

/**
 * IPC web sur faux client Supabase : le faux reproduit la sémantique
 * PostgREST utilisée (filtres eq/is/not, insert/update avec select,
 * trigger updated_at) pour vérifier mapping, chiffrement à l'écriture et
 * préconditions sans réseau.
 */

interface Row {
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

const USER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER = "99999999-8888-4777-a666-555555555555";
const DESKTOP_VAULT = "0199a1b2-7ff0-7a01-8a01-0000000000aa";

let tick = 0;
function nextTimestamp(): string {
  tick += 1;
  return new Date(Date.UTC(2026, 11, 11, 10, 0, tick)).toISOString();
}

type Filter = ["eq" | "is" | "not-is", string, unknown];

class FakeQuery {
  filters: Filter[] = [];
  constructor(
    private db: FakeDb,
    private operation: "select" | "insert" | "update",
    private payload?: Record<string, unknown>,
  ) {}
  eq(column: string, value: unknown): this {
    this.filters.push(["eq", column, value]);
    return this;
  }
  is(column: string, value: unknown): this {
    this.filters.push(["is", column, value]);
    return this;
  }
  not(column: string, operator: string, value: unknown): this {
    if (operator !== "is") throw new Error(`opérateur non simulé : ${operator}`);
    this.filters.push(["not-is", column, value]);
    return this;
  }
  select(): this {
    return this;
  }
  private matches(row: Row): boolean {
    return this.filters.every(([kind, column, value]) => {
      const actual = row[column as keyof Row];
      if (kind === "eq") return actual === value;
      if (kind === "is") return actual === value;
      return actual !== value;
    });
  }
  private execute(): { data: unknown; error: { message: string } | null } {
    if (this.db.failNext) {
      const message = this.db.failNext;
      this.db.failNext = null;
      return { data: null, error: { message } };
    }
    if (this.operation === "insert") {
      const row = { ...(this.payload as unknown as Row), updated_at: nextTimestamp() };
      if (this.db.rows.some((existing) => existing.id === row.id)) {
        return { data: null, error: { message: "duplicate key value" } };
      }
      this.db.rows.push(row);
      return { data: [row], error: null };
    }
    if (this.operation === "update") {
      if (this.db.mutateBeforeUpdate) {
        this.db.mutateBeforeUpdate();
        this.db.mutateBeforeUpdate = null;
      }
      const touched: Row[] = [];
      for (const row of this.db.rows) {
        if (!this.matches(row)) continue;
        Object.assign(row, this.payload, { updated_at: nextTimestamp() });
        touched.push(row);
      }
      return { data: touched, error: null };
    }
    return { data: this.db.rows.filter((row) => this.matches(row)), error: null };
  }
  async maybeSingle(): Promise<{ data: unknown; error: { message: string } | null }> {
    const { data, error } = this.execute();
    const rows = (data as Row[] | null) ?? [];
    return { data: rows[0] ?? null, error };
  }
  async single(): Promise<{ data: unknown; error: { message: string } | null }> {
    const { data, error } = this.execute();
    const rows = (data as Row[] | null) ?? [];
    return error || rows.length === 0
      ? { data: null, error: error ?? { message: "no rows" } }
      : { data: rows[0], error: null };
  }
  // biome-ignore lint/suspicious/noThenProperty: le query builder PostgREST est thenable, le faux aussi.
  then<TResult>(
    onFulfilled: (value: { data: unknown; error: { message: string } | null }) => TResult,
  ): Promise<TResult> {
    return Promise.resolve(this.execute()).then(onFulfilled);
  }
}

class FakeDb {
  rows: Row[] = [];
  failNext: string | null = null;
  mutateBeforeUpdate: (() => void) | null = null;
  client = {
    from: (_table: string) => ({
      select: () => new FakeQuery(this, "select"),
      insert: (payload: Record<string, unknown>) => new FakeQuery(this, "insert", payload),
      update: (payload: Record<string, unknown>) => new FakeQuery(this, "update", payload),
    }),
  } as unknown as SupabaseClient;
}

function memoryStorage(): WebStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function setup(now = new Date("2026-12-11T09:00:00.000Z")) {
  const db = new FakeDb();
  const dataKey = generateDataKey();
  const storage = memoryStorage();
  const ipc = createWebIpc({
    supabase: db.client,
    userId: USER_ID,
    dataKey,
    supabaseUrl: "https://example.supabase.co",
    storage,
    now: () => now,
    timeZone: "Europe/Paris",
  });
  return { db, dataKey, storage, ipc };
}

function draft(overrides: Partial<Reminder> = {}): Reminder {
  return {
    schemaVersion: 1,
    id: "",
    listId: DEFAULT_LIST_ID,
    title: "Appeler le dentiste",
    notes: null,
    status: "open",
    dueDate: null,
    dueTime: null,
    dueTimeZone: null,
    projectId: null,
    completedAt: null,
    abandonedAt: null,
    priority: null,
    recurrence: null,
    sortKey: null,
    createdAt: "2026-12-11T09:00:00.000Z",
    updatedAt: "2026-12-11T09:00:00.000Z",
    machineId: "web",
    ...overrides,
  };
}

async function desktopRow(
  db: FakeDb,
  dataKey: Uint8Array,
  overrides: Partial<Row> = {},
): Promise<Row> {
  const row: Row = {
    id: "0199a1b2-7ff0-7a01-8a01-0000000000bb",
    user_id: USER_ID,
    vault_id: DESKTOP_VAULT,
    title: await encryptText(dataKey, "Rappel bureau", AAD.reminderTitle),
    done: false,
    due_at: "2026-12-12T08:30:00.000Z",
    list_id: "0199a1b2-7ff0-7a01-8a01-0000000000cc",
    sort_key: "a0",
    updated_at: nextTimestamp(),
    deleted_at: null,
    ...overrides,
  };
  db.rows.push(row);
  return row;
}

describe("création et lecture", () => {
  it("titre chiffré, conventions §12.7, échéance convertie dans le fuseau", async () => {
    const { db, dataKey, ipc } = setup();
    const saved = await ipc.reminderSave({
      reminder: draft({ dueDate: "2026-12-24", dueTime: "07:42", dueTimeZone: "Europe/Paris" }),
    });
    const row = db.rows[0];
    expect(row?.user_id).toBe(USER_ID);
    expect(row?.vault_id).toBe(await webVaultId(USER_ID));
    expect(row?.list_id).toBe(DEFAULT_LIST_ID);
    expect(row?.sort_key).toBeNull();
    expect(isEncrypted(row?.title ?? "")).toBe(true);
    expect(row?.title).not.toContain("dentiste");
    expect(await decryptText(dataKey, row?.title ?? "", AAD.reminderTitle)).toBe(
      "Appeler le dentiste",
    );
    // 07:42 à Paris (UTC+1 en décembre) = 06:42 UTC.
    expect(row?.due_at).toBe("2026-12-24T06:42:00.000Z");
    expect(saved.title).toBe("Appeler le dentiste");
    expect(saved.dueDate).toBe("2026-12-24");
    expect(saved.dueTime).toBe("07:42");
    expect(saved.dueTimeZone).toBe("Europe/Paris");
  });

  it("échéance sans heure : minuit local, relu comme 00:00 (miroir Rust)", async () => {
    const { db, ipc } = setup();
    const saved = await ipc.reminderSave({ reminder: draft({ dueDate: "2026-12-24" }) });
    expect(db.rows[0]?.due_at).toBe("2026-12-23T23:00:00.000Z");
    expect(saved.dueDate).toBe("2026-12-24");
    expect(saved.dueTime).toBe("00:00");
  });

  it("id fourni par l'UI (fin de journée) accepté, doublon refusé", async () => {
    const { ipc } = setup();
    const id = "0199a1b2-7ff0-7a01-8a01-0000000000dd";
    const saved = await ipc.reminderSave({ reminder: draft({ id }) });
    expect(saved.id).toBe(id);
    await expect(ipc.reminderSave({ reminder: draft({ id }) })).rejects.toMatchObject({
      code: "E_PRECONDITION_FAILED",
    });
  });

  it("liste : déchiffre, lit le clair hérité, placeholder si clé différente, filtre", async () => {
    const { db, dataKey, ipc } = setup();
    await desktopRow(db, dataKey);
    await desktopRow(db, dataKey, {
      id: "0199a1b2-7ff0-7a01-8a01-0000000000ee",
      title: "Ancien titre en clair",
      done: true,
    });
    await desktopRow(db, generateDataKey(), {
      id: "0199a1b2-7ff0-7a01-8a01-0000000000ff",
    });
    await desktopRow(db, dataKey, {
      id: "0199a1b2-7ff0-7a01-8a01-000000000011",
      user_id: OTHER_USER,
    });
    const all = await ipc.reminderList();
    expect(all.map((reminder) => reminder.title).sort()).toEqual(
      ["Ancien titre en clair", "Rappel bureau", UNREADABLE_TITLE].sort(),
    );
    const open = await ipc.reminderList({ statuses: ["open"] });
    expect(open).toHaveLength(2);
    const done = all.find((reminder) => reminder.status === "done");
    expect(done?.completedAt).not.toBeNull();
  });

  it("objet sauvé identique à l'objet relu (stabilité exigée par le store)", async () => {
    const { ipc } = setup();
    const saved = await ipc.reminderSave({
      reminder: draft({ dueDate: "2026-12-24", dueTime: "07:42", dueTimeZone: "Europe/Paris" }),
    });
    const [listed] = await ipc.reminderList();
    expect(JSON.stringify(listed)).toBe(JSON.stringify(saved));
  });
});

describe("édition et préconditions", () => {
  it("renommer une ligne bureau préserve vault, liste et sort_key ; titre rechiffré", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey);
    const [listed] = await ipc.reminderList();
    const ref = await ipc.reminderFileRef({ id: row.id });
    const saved = await ipc.reminderSave({
      reminder: { ...(listed as Reminder), title: "Nouveau titre" },
      expected: ref.hash,
    });
    expect(saved.title).toBe("Nouveau titre");
    expect(row.vault_id).toBe(DESKTOP_VAULT);
    expect(row.list_id).toBe("0199a1b2-7ff0-7a01-8a01-0000000000cc");
    expect(row.sort_key).toBe("a0");
    expect(isEncrypted(row.title)).toBe(true);
    expect(await decryptText(dataKey, row.title, AAD.reminderTitle)).toBe("Nouveau titre");
  });

  it("renommer une ligne en clair héritée la fait passer en chiffré", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey, { title: "En clair" });
    const [listed] = await ipc.reminderList();
    const ref = await ipc.reminderFileRef({ id: row.id });
    await ipc.reminderSave({
      reminder: { ...(listed as Reminder), title: "Maintenant chiffré" },
      expected: ref.hash,
    });
    expect(isEncrypted(row.title)).toBe(true);
    expect(await decryptText(dataKey, row.title, AAD.reminderTitle)).toBe("Maintenant chiffré");
  });

  it("version périmée : refus explicite, rien écrasé", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey);
    const [listed] = await ipc.reminderList();
    const ref = await ipc.reminderFileRef({ id: row.id });
    row.updated_at = nextTimestamp(); // un autre appareil a écrit entre-temps
    await expect(
      ipc.reminderSave({
        reminder: { ...(listed as Reminder), title: "Écrasement" },
        expected: ref.hash,
      }),
    ).rejects.toMatchObject({ code: "E_PRECONDITION_FAILED" });
    expect(await decryptText(dataKey, row.title, AAD.reminderTitle)).toBe("Rappel bureau");
  });

  it("changement concurrent pendant l'UPDATE (0 ligne) : erreur visible", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey);
    const [listed] = await ipc.reminderList();
    const ref = await ipc.reminderFileRef({ id: row.id });
    db.mutateBeforeUpdate = () => {
      row.updated_at = nextTimestamp();
    };
    await expect(
      ipc.reminderSave({
        reminder: { ...(listed as Reminder), title: "Trop tard" },
        expected: ref.hash,
      }),
    ).rejects.toMatchObject({ code: "E_PRECONDITION_FAILED" });
  });

  it("jeton inconnu de la session : refus plutôt que devinette", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey);
    const [listed] = await ipc.reminderList();
    await expect(
      ipc.reminderSave({
        reminder: { ...(listed as Reminder), title: "X" },
        expected: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "E_PRECONDITION_FAILED" });
    expect(row.done).toBe(false);
  });

  it("cocher un titre illisible préserve le chiffré d'origine", async () => {
    const { db, ipc } = setup();
    const row = await desktopRow(db, generateDataKey());
    const ciphertext = row.title;
    const [listed] = await ipc.reminderList();
    expect(listed?.title).toBe(UNREADABLE_TITLE);
    const ref = await ipc.reminderFileRef({ id: row.id });
    const saved = await ipc.reminderSave({
      reminder: { ...(listed as Reminder), status: "done" },
      expected: ref.hash,
    });
    expect(saved.status).toBe("done");
    expect(row.title).toBe(ciphertext);
  });

  it("suppression douce conditionnée, puis introuvable", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey);
    const ref = await ipc.reminderFileRef({ id: row.id });
    await ipc.reminderDelete({ id: row.id, expected: ref.hash });
    expect(row.deleted_at).not.toBeNull();
    expect(await ipc.reminderList()).toHaveLength(0);
    await expect(ipc.reminderDelete({ id: row.id, expected: ref.hash })).rejects.toMatchObject({
      code: "E_NOT_FOUND",
    });
  });

  it("erreur serveur remontée, jamais avalée", async () => {
    const { db, ipc } = setup();
    db.failNext = "panne réseau";
    await expect(ipc.reminderList()).rejects.toThrow("panne réseau");
  });
});

describe("reports (fin de journée, carry-over)", () => {
  it("demain : échéance déplacée, heure préservée ; idempotent", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey); // due 2026-12-12 09:30 Paris
    const ref = await ipc.reminderFileRef({ id: row.id });
    const input = {
      reminderId: row.id,
      action: "tomorrow" as const,
      newDueDate: "2026-12-13",
      expected: ref.hash,
      sourceDay: "2026-12-11",
      logicalDay: "2026-12-11",
    };
    const updated = await ipc.reminderReport(input);
    expect(updated.dueDate).toBe("2026-12-13");
    expect(updated.dueTime).toBe("09:30");
    const again = await ipc.reminderReport(input);
    expect(again.dueDate).toBe("2026-12-13");
  });

  it("abandon = suppression douce, restauration possible dans la session", async () => {
    const { db, dataKey, ipc } = setup();
    const row = await desktopRow(db, dataKey);
    const ref = await ipc.reminderFileRef({ id: row.id });
    const abandoned = await ipc.reminderReport({
      reminderId: row.id,
      action: "abandon",
      expected: ref.hash,
      sourceDay: "2026-12-11",
      logicalDay: "2026-12-11",
    });
    expect(abandoned.status).toBe("abandoned");
    expect(row.deleted_at).not.toBeNull();
    const ref2 = await ipc.reminderFileRef({ id: row.id });
    const restored = await ipc.reminderReport({
      reminderId: row.id,
      action: "restore",
      expected: ref2.hash,
      sourceDay: "2026-12-11",
      logicalDay: "2026-12-11",
    });
    expect(restored.status).toBe("open");
    expect(row.deleted_at).toBeNull();
  });
});

describe("shims honnêtes", () => {
  it("listes : défaut « À faire », écritures refusées explicitement", async () => {
    const { ipc } = setup();
    const defs = await ipc.reminderListDefs();
    expect(defs).toHaveLength(1);
    expect(defs[0]?.id).toBe(DEFAULT_LIST_ID);
    expect(defs[0]?.name).toBe("À faire");
    await expect(
      ipc.reminderListSave({
        list: { ...(defs[0] as NonNullable<(typeof defs)[0]>), name: "Autre" },
      }),
    ).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
    await expect(
      ipc.reminderListDelete({ id: DEFAULT_LIST_ID, expected: "0".repeat(64) }),
    ).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
  });

  it("agenda vide honnête, création refusée explicitement", async () => {
    const { ipc } = setup();
    expect(await ipc.calendarList({ from: "2026-12-11", to: "2026-12-18" })).toEqual({
      items: [],
      warnings: [],
    });
    expect(await ipc.calendarFeedList()).toEqual([]);
    await expect(ipc.calendarSave({ event: {} as never })).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
  });

  it("vault synthétique et machine locale stables", async () => {
    const { ipc } = setup();
    const vault = await ipc.vaultOpen({ path: "peu importe" });
    expect(vault.name).toBe("Dayali");
    const machine = await ipc.machineLocalGet();
    expect(machine.lastVaultPath).toBe(vault.root);
    expect(machine.recentVaults).toEqual([vault.root]);
    await expect(ipc.vaultCreate({ parentPath: "/tmp", name: "X" })).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
  });

  it("config locale : défauts, patch conditionné, persistance par appareil", async () => {
    const { ipc, storage } = setup();
    const initial = await ipc.configGet();
    expect(initial.config.dayStartHour).toBe(4);
    const patched = await ipc.configPatch({
      patch: { dayStartHour: 5 },
      expectedRevision: initial.revision,
    });
    expect(patched.config.dayStartHour).toBe(5);
    await expect(
      ipc.configPatch({ patch: { dayStartHour: 6 }, expectedRevision: initial.revision }),
    ).rejects.toMatchObject({ code: "E_PRECONDITION_FAILED" });
    const other = createWebIpc({
      supabase: new FakeDb().client,
      userId: USER_ID,
      dataKey: generateDataKey(),
      storage,
      timeZone: "Europe/Paris",
    });
    expect((await other.configGet()).config.dayStartHour).toBe(5);
  });

  it("état du jour : candidat carry-over, retiré après report journalisé", async () => {
    const { db, dataKey, ipc } = setup(new Date("2026-12-11T09:00:00.000Z"));
    const row = await desktopRow(db, dataKey, { due_at: "2026-12-10T08:00:00.000Z" });
    const before = await ipc.dayStateGet();
    expect(before.logicalDay).toBe("2026-12-11");
    expect(before.carryOverCandidates.map((candidate) => candidate.id)).toEqual([row.id]);
    const ref = await ipc.reminderFileRef({ id: row.id });
    await ipc.reminderReport({
      reminderId: row.id,
      action: "replan",
      newDueDate: "2026-12-10",
      expected: ref.hash,
      sourceDay: "2026-12-10",
      logicalDay: "2026-12-11",
    });
    const after = await ipc.dayStateGet();
    expect(after.carryOverCandidates).toHaveLength(0);
  });

  it("synchro : session liée, syncNow relit sans rien pousser", async () => {
    const { db, dataKey, ipc } = setup();
    await desktopRow(db, dataKey);
    const status = await ipc.syncStatus();
    expect(status.linked).toBe(true);
    expect(status.sessionPresent).toBe(true);
    expect(status.userId).toBe(USER_ID);
    expect(status.supabaseHost).toBe("example.supabase.co");
    const report = await ipc.syncNow();
    expect(report.pushed).toBe(0);
    expect(report.pulled).toBe(1);
    await expect(ipc.syncUnlink()).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
  });

  it("chiffrement : état ready, clé sur l'appareil, commandes de clés refusées (coquille)", async () => {
    const { ipc } = setup();
    const status = await ipc.syncStatus();
    expect(status.encryptionUnlocked).toBe(true);
    expect(status.encryptionOnDevice).toBe(true);
    expect(await ipc.syncEncryptionStatus()).toEqual({
      state: "ready",
      legacyPassphraseEnvelope: false,
      warning: null,
    });
    // Gérées par la coquille (écrans appairage/transition/récupération,
    // actions Session) : refus explicite, jamais de faux succès.
    await expect(ipc.syncSetupEncryption()).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
    await expect(ipc.syncPairingStart()).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
    await expect(ipc.syncPairingPoll("session")).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
    await expect(ipc.syncPairingLookup("AAAA-AAAA")).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
    await expect(ipc.syncPairingApprove("session")).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
    await expect(ipc.syncRecoverWithPhrase("douze mots")).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
    await expect(ipc.syncRegenerateRecovery()).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
    await expect(ipc.syncTransitionLegacy("phrase")).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
    await expect(ipc.syncRemoveDevice()).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
    await expect(ipc.syncLock()).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
  });

  it("photo d'accueil : pas d'Unsplash web, vues mémorisées localement", async () => {
    const { ipc } = setup();
    expect(await ipc.homePhotoUnsplash({ logicalDate: "2026-12-11", query: null })).toBeNull();
    await ipc.homePhotoSeenRecord({ id: "photo-1", logicalDate: "2026-12-11" });
    await ipc.homePhotoSeenRecord({ id: "photo-1", logicalDate: "2026-12-11" });
    expect(await ipc.homePhotoSeenList()).toEqual(["photo-1"]);
    expect(await ipc.systemAccentColor()).toBeNull();
  });
});
