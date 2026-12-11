import { describe, expect, it } from "vitest";
import { validateTitle, webVaultId } from "./reminders";

/**
 * Conventions d'écriture web (§12.7). Le CRUD lui-même vit dans l'IPC web
 * et est testé dans web-ipc.test.ts.
 */
const USER_ID = "11111111-2222-4333-8444-555555555555";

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
