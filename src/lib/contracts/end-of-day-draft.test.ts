import { beforeEach, describe, expect, it } from "vitest";
import {
  clearEndOfDayDraft,
  getStorageKey,
  loadEndOfDayDraft,
  saveEndOfDayDraft,
} from "./end-of-day-draft";

const VAULT = "/vault/a";
const DAY = "2026-10-26";

describe("end-of-day-draft", () => {
  beforeEach(() => window.localStorage.clear());

  it("relit ce qui a été enregistré", () => {
    saveEndOfDayDraft({
      vaultRoot: VAULT,
      logicalDate: DAY,
      intents: { "rem-1": { reminderId: "rem-1", action: "tomorrow", newDueDate: "2026-10-27" } },
      createdTaskIds: ["rem-9"],
      updatedAt: "2026-10-26T20:00:00.000Z",
    });
    const draft = loadEndOfDayDraft(VAULT, DAY);
    expect(draft?.createdTaskIds).toEqual(["rem-9"]);
    expect(draft?.intents["rem-1"]?.action).toBe("tomorrow");
  });

  it("lit un ancien brouillon sans planter et en abandonne les champs disparus", () => {
    // Format d'avant : tâches « en attente » et note de journal, sans createdTaskIds.
    window.localStorage.setItem(
      getStorageKey(VAULT, DAY),
      JSON.stringify({
        vaultRoot: VAULT,
        logicalDate: DAY,
        intents: { "rem-1": { reminderId: "rem-1", action: "abandon" } },
        quickAddTasks: [{ tempId: "t1", title: "Ancienne tâche", dueDate: "2026-10-27" }],
        journalNote: "Une note",
        updatedAt: "2026-10-26T20:00:00.000Z",
      }),
    );
    const draft = loadEndOfDayDraft(VAULT, DAY);
    expect(draft).not.toBeNull();
    expect(draft?.intents["rem-1"]?.action).toBe("abandon");
    expect(draft?.createdTaskIds).toEqual([]);
    expect(draft).not.toHaveProperty("quickAddTasks");
    expect(draft).not.toHaveProperty("journalNote");
  });

  it("renvoie null pour un contenu corrompu et peut être effacé", () => {
    window.localStorage.setItem(getStorageKey(VAULT, DAY), "{pas du json");
    expect(loadEndOfDayDraft(VAULT, DAY)).toBeNull();
    clearEndOfDayDraft(VAULT, DAY);
    expect(window.localStorage.getItem(getStorageKey(VAULT, DAY))).toBeNull();
  });
});
