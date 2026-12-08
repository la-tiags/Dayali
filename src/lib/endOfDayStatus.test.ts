import { beforeEach, describe, expect, it } from "vitest";
import { clearEndOfDayStatus, markEndOfDayCompleted, readEndOfDayStatus } from "./endOfDayStatus";

const VAULT = "/vault/a";
const DAY = "2026-10-26";

describe("endOfDayStatus", () => {
  beforeEach(() => window.localStorage.clear());

  it("ne renvoie rien tant que la fin de journée n'a pas été faite", () => {
    expect(readEndOfDayStatus(VAULT, DAY)).toBeNull();
  });

  it("mémorise l'heure de fin et la relit", () => {
    markEndOfDayCompleted(VAULT, DAY, new Date("2026-10-26T20:30:00.000Z"));
    expect(readEndOfDayStatus(VAULT, DAY)).toEqual({ completedAt: "2026-10-26T20:30:00.000Z" });
  });

  it("est propre à chaque vault et à chaque jour", () => {
    markEndOfDayCompleted(VAULT, DAY, new Date("2026-10-26T20:30:00.000Z"));
    expect(readEndOfDayStatus("/vault/b", DAY)).toBeNull();
    expect(readEndOfDayStatus(VAULT, "2026-10-27")).toBeNull();
  });

  it("peut être effacé (rouvrir la fin de journée)", () => {
    markEndOfDayCompleted(VAULT, DAY, new Date("2026-10-26T20:30:00.000Z"));
    clearEndOfDayStatus(VAULT, DAY);
    expect(readEndOfDayStatus(VAULT, DAY)).toBeNull();
  });

  it("ignore un contenu corrompu au lieu de planter", () => {
    const key = `dayali:end-of-day-done:${VAULT}:${DAY}`;
    window.localStorage.setItem(key, "{pas du json");
    expect(readEndOfDayStatus(VAULT, DAY)).toBeNull();
    window.localStorage.setItem(key, JSON.stringify({ completedAt: "pas une date" }));
    expect(readEndOfDayStatus(VAULT, DAY)).toBeNull();
    window.localStorage.setItem(key, JSON.stringify({ completedAt: 42 }));
    expect(readEndOfDayStatus(VAULT, DAY)).toBeNull();
  });
});
