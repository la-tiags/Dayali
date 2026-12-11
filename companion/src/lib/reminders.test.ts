import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { AAD, decryptText, generateDataKey, isEncrypted } from "./crypto";
import {
  createReminder,
  DEFAULT_LIST_ID,
  deleteReminder,
  renameReminder,
  setReminderDone,
  validateTitle,
  webVaultId,
} from "./reminders";

/**
 * Faux client Supabase : enregistre les appels et répond selon le scénario.
 * Vérifie ce que la PWA envoie (titre chiffré, conventions vault_id /
 * list_id / sort_key, suppression douce), pas le comportement du serveur —
 * RLS est vérifiée côté Supabase (voir docs/DAYALI-COMPAGNON.md §4.3).
 */
interface RecordedCall {
  table: string;
  operation: "insert" | "update" | "select";
  payload?: Record<string, unknown>;
  filters: Array<[string, string, unknown]>;
}

type FakeResult = { data: unknown; error: { message: string } | null };

class FakeQuery {
  filters: Array<[string, string, unknown]> = [];

  constructor(
    private readonly call: RecordedCall,
    private readonly result: FakeResult,
  ) {}

  select(): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    this.call.filters.push(["eq", column, value]);
    return this;
  }

  is(column: string, value: unknown): this {
    this.call.filters.push(["is", column, value]);
    return this;
  }

  async single(): Promise<FakeResult> {
    return this.result;
  }

  // biome-ignore lint/suspicious/noThenProperty: imite le builder PostgREST, awaitable
  then<TResult1 = FakeResult, TResult2 = never>(
    onFulfilled?: ((value: FakeResult) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.result).then(onFulfilled, onRejected);
  }
}

function fakeSupabase(respond: FakeResult | ((call: RecordedCall) => FakeResult)): {
  client: SupabaseClient;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const resultFor = (call: RecordedCall): FakeResult =>
    typeof respond === "function" ? respond(call) : respond;
  const client = {
    from(table: string) {
      return {
        insert(payload: Record<string, unknown>) {
          const call: RecordedCall = { table, operation: "insert", payload, filters: [] };
          calls.push(call);
          return new FakeQuery(call, resultFor(call));
        },
        update(payload: Record<string, unknown>) {
          const call: RecordedCall = { table, operation: "update", payload, filters: [] };
          calls.push(call);
          return new FakeQuery(call, resultFor(call));
        },
        select() {
          const call: RecordedCall = { table, operation: "select", filters: [] };
          calls.push(call);
          return new FakeQuery(call, resultFor(call));
        },
      };
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const USER_ID = "11111111-2222-4333-8444-555555555555";

function insertedRow(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    ...payload,
    updated_at: "2026-12-11T10:00:00.000Z",
    deleted_at: null,
  };
}

describe("conventions d'écriture", () => {
  it("webVaultId : déterministe, UUIDv5, distinct par utilisateur", async () => {
    const first = await webVaultId(USER_ID);
    expect(await webVaultId(USER_ID)).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await webVaultId("99999999-8888-4777-a666-555555555555")).not.toBe(first);
  });

  it("validateTitle : trim, vide refusé, 200 caractères maximum", () => {
    expect(validateTitle("  Appeler le dentiste  ")).toBe("Appeler le dentiste");
    expect(() => validateTitle("   ")).toThrow();
    expect(validateTitle("a".repeat(200))).toHaveLength(200);
    expect(() => validateTitle("a".repeat(201))).toThrow();
  });
});

describe("createReminder", () => {
  it("titre chiffré à l'écriture, conventions vault/list/sort respectées", async () => {
    const dataKey = generateDataKey();
    // Le faux serveur renvoie la ligne insérée, comme PostgREST avec select.
    const { client, calls } = fakeSupabase((call) => ({
      data: insertedRow(call.payload as Record<string, unknown>),
      error: null,
    }));
    const reminder = await createReminder(client, USER_ID, dataKey, {
      title: "  Réserver le train  ",
      dueAt: new Date("2026-12-24T06:42:00.000Z"),
    });

    const sent = calls[0]?.payload as Record<string, unknown>;
    expect(calls[0]?.table).toBe("reminders");
    expect(sent.user_id).toBe(USER_ID);
    expect(sent.vault_id).toBe(await webVaultId(USER_ID));
    expect(sent.list_id).toBe(DEFAULT_LIST_ID);
    expect(sent.sort_key).toBeNull();
    expect(sent.done).toBe(false);
    expect(sent.due_at).toBe("2026-12-24T06:42:00.000Z");
    expect(isEncrypted(sent.title as string)).toBe(true);
    expect(sent.title).not.toContain("train");
    expect(await decryptText(dataKey, sent.title as string, AAD.reminderTitle)).toBe(
      "Réserver le train",
    );
    expect(reminder.title).toBe("Réserver le train");
    expect(reminder.plaintext).toBe(false);
  });

  it("erreur serveur : remontée, pas avalée", async () => {
    const { client } = fakeSupabase({ data: null, error: { message: "panne réseau" } });
    await expect(
      createReminder(client, USER_ID, generateDataKey(), { title: "Test" }),
    ).rejects.toThrow("panne réseau");
  });
});

describe("mises à jour", () => {
  it("cocher : update done, filtré par id + user_id + non supprimé", async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: "r1" }], error: null });
    await setReminderDone(client, USER_ID, "r1", true);
    expect(calls[0]?.payload).toEqual({ done: true });
    expect(calls[0]?.filters).toEqual([
      ["eq", "id", "r1"],
      ["eq", "user_id", USER_ID],
      ["is", "deleted_at", null],
    ]);
  });

  it("renommer : nouveau titre chiffré (une ligne en clair devient chiffrée)", async () => {
    const dataKey = generateDataKey();
    const { client, calls } = fakeSupabase({ data: [{ id: "r1" }], error: null });
    const title = await renameReminder(client, USER_ID, dataKey, "r1", "Nouveau titre");
    const sent = calls[0]?.payload as Record<string, unknown>;
    expect(title).toBe("Nouveau titre");
    expect(isEncrypted(sent.title as string)).toBe(true);
    expect(await decryptText(dataKey, sent.title as string, AAD.reminderTitle)).toBe(
      "Nouveau titre",
    );
  });

  it("supprimer : suppression douce via deleted_at, pas de DELETE", async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: "r1" }], error: null });
    await deleteReminder(client, USER_ID, "r1");
    const sent = calls[0]?.payload as Record<string, unknown>;
    expect(typeof sent.deleted_at).toBe("string");
    expect(Number.isNaN(Date.parse(sent.deleted_at as string))).toBe(false);
  });

  it("0 ligne modifiée : erreur explicite, pas de perte silencieuse", async () => {
    const { client } = fakeSupabase({ data: [], error: null });
    await expect(setReminderDone(client, USER_ID, "r1", true)).rejects.toThrow("introuvable");
    await expect(deleteReminder(client, USER_ID, "r1")).rejects.toThrow("introuvable");
  });
});
