import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Faux client Supabase en mémoire pour les tests des flux de clés, de
 * l'appairage et des préférences synchronisées : reproduit la sémantique
 * PostgREST utilisée (filtres eq/gt/is/not, insert/update/upsert/delete
 * avec select, maybeSingle/single, unicité user_keys.user_id et du code
 * d'appairage en attente, trigger updated_at). Aucun réseau, aucune
 * écriture réelle.
 */

export type FakeRow = Record<string, unknown>;

type Filter = ["eq" | "gt" | "is" | "not-is", string, unknown];
type Operation = "select" | "insert" | "update" | "upsert" | "delete";

interface FakeError {
  message: string;
  code?: string;
}

let tick = 0;
function nextTimestamp(): string {
  tick += 1;
  return new Date(Date.UTC(2026, 11, 11, 10, 0, tick)).toISOString();
}

class FakeQuery {
  private filters: Filter[] = [];

  constructor(
    private db: FakeSupabase,
    private table: string,
    private operation: Operation,
    private payload?: FakeRow,
  ) {}

  eq(column: string, value: unknown): this {
    this.filters.push(["eq", column, value]);
    return this;
  }
  gt(column: string, value: unknown): this {
    this.filters.push(["gt", column, value]);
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

  private matches(row: FakeRow): boolean {
    return this.filters.every(([kind, column, value]) => {
      const actual = row[column];
      if (kind === "eq") return actual === value;
      if (kind === "gt") return String(actual) > String(value);
      if (kind === "is") return actual === value;
      return actual !== value;
    });
  }

  private execute(): { data: FakeRow[] | null; error: FakeError | null } {
    const failure = this.db.consumeFailure(this.table, this.operation);
    if (failure) return { data: null, error: { message: failure } };
    const rows = this.db.table(this.table);

    if (this.operation === "insert") {
      const row: FakeRow = {
        created_at: nextTimestamp(),
        updated_at: nextTimestamp(),
        ...(this.payload as FakeRow),
      };
      if (this.table === "user_keys" && rows.some((existing) => existing.user_id === row.user_id)) {
        return {
          data: null,
          error: { message: "duplicate key value violates unique constraint", code: "23505" },
        };
      }
      if (
        this.table === "pairing_sessions" &&
        row.status === "pending" &&
        rows.some(
          (existing) =>
            existing.user_id === row.user_id &&
            existing.code_hash === row.code_hash &&
            existing.status === "pending",
        )
      ) {
        return {
          data: null,
          error: { message: "duplicate key value violates unique constraint", code: "23505" },
        };
      }
      rows.push(row);
      return { data: [row], error: null };
    }

    if (this.operation === "upsert") {
      // onConflict user_id (user_preferences) : une ligne par utilisateur,
      // le trigger updated_at réémet l'horodatage à chaque écriture.
      const payload = this.payload as FakeRow;
      const existing = rows.find((row) => row.user_id === payload.user_id);
      if (existing) {
        Object.assign(existing, payload, { updated_at: nextTimestamp() });
        return { data: [existing], error: null };
      }
      const row: FakeRow = { created_at: nextTimestamp(), ...payload, updated_at: nextTimestamp() };
      rows.push(row);
      return { data: [row], error: null };
    }

    if (this.operation === "update") {
      const touched: FakeRow[] = [];
      for (const row of rows) {
        if (!this.matches(row)) continue;
        Object.assign(row, this.payload, { updated_at: nextTimestamp() });
        touched.push(row);
      }
      return { data: touched, error: null };
    }

    if (this.operation === "delete") {
      const removed = rows.filter((row) => this.matches(row));
      this.db.replaceTable(
        this.table,
        rows.filter((row) => !this.matches(row)),
      );
      return { data: removed, error: null };
    }

    return { data: rows.filter((row) => this.matches(row)), error: null };
  }

  async maybeSingle(): Promise<{ data: FakeRow | null; error: FakeError | null }> {
    const { data, error } = this.execute();
    return { data: data?.[0] ?? null, error };
  }

  async single(): Promise<{ data: FakeRow | null; error: FakeError | null }> {
    const { data, error } = this.execute();
    const row = data?.[0] ?? null;
    return error || !row
      ? { data: null, error: error ?? { message: "no rows" } }
      : { data: row, error: null };
  }

  // biome-ignore lint/suspicious/noThenProperty: le query builder PostgREST est thenable, le faux aussi.
  then<TResult>(
    onFulfilled: (value: { data: FakeRow[] | null; error: FakeError | null }) => TResult,
    onRejected?: (reason: unknown) => TResult,
  ): Promise<TResult> {
    return Promise.resolve(this.execute()).then(onFulfilled, onRejected);
  }
}

export class FakeSupabase {
  private tables = new Map<string, FakeRow[]>();
  private failures: Array<{ table: string; operation: Operation; message: string }> = [];

  client = {
    from: (table: string) => ({
      select: () => new FakeQuery(this, table, "select"),
      insert: (payload: FakeRow) => new FakeQuery(this, table, "insert", payload),
      update: (payload: FakeRow) => new FakeQuery(this, table, "update", payload),
      upsert: (payload: FakeRow) => new FakeQuery(this, table, "upsert", payload),
      delete: () => new FakeQuery(this, table, "delete"),
    }),
  } as unknown as SupabaseClient;

  table(name: string): FakeRow[] {
    let rows = this.tables.get(name);
    if (!rows) {
      rows = [];
      this.tables.set(name, rows);
    }
    return rows;
  }

  replaceTable(name: string, rows: FakeRow[]): void {
    this.tables.set(name, rows);
  }

  /** Fait échouer la prochaine opération donnée sur la table donnée. */
  failNext(table: string, operation: Operation, message = "panne simulée (test)"): void {
    this.failures.push({ table, operation, message });
  }

  consumeFailure(table: string, operation: Operation): string | null {
    const index = this.failures.findIndex(
      (failure) => failure.table === table && failure.operation === operation,
    );
    if (index === -1) return null;
    const [failure] = this.failures.splice(index, 1);
    return failure?.message ?? null;
  }
}
