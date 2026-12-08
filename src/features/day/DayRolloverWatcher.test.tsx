import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { router } from "../../app/router";
import { MOCK_DEFAULT_CONFIG } from "../../lib/contracts/defaults";
import { resetAppStore, useAppStore } from "../../stores/app.store";
import { DayRolloverWatcher, rolloverTarget } from "./DayRolloverWatcher";

// Le jour logique dépend du fuseau : on le fixe pour que le test ne dépende pas de la machine.
vi.mock("../../lib/time", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/time")>()),
  systemTimeZone: () => "UTC",
}));

const refreshDayState = vi.fn(async () => {});

function setStore(openDashboardOnLaunch = false) {
  useAppStore.setState({
    vault: { root: "/v", name: "v", machineId: "m", configRevision: "0".repeat(64) },
    config: { ...MOCK_DEFAULT_CONFIG, dayStartHour: 4, openDashboardOnLaunch },
    refreshDayState,
  });
}

async function goTo(path: string) {
  await act(async () => {
    await router.navigate(path);
  });
}

/** Avance l'horloge et laisse les navigations asynchrones se terminer. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("rolloverTarget", () => {
  it("ouvre l'accueil, ou le dashboard quand l'accueil est désactivé", () => {
    expect(rolloverTarget(false)).toBe("/today");
    expect(rolloverTarget(true)).toBe("/dashboard");
  });
});

describe("DayRolloverWatcher", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    // 3 h 59 : dix secondes avant le début de la journée suivante (4 h).
    vi.setSystemTime(new Date("2026-10-27T03:59:50.000Z"));
    refreshDayState.mockClear();
    resetAppStore();
    await goTo("/dashboard");
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAppStore();
  });

  it("ne navigue pas à l'ouverture de l'application", async () => {
    setStore();
    render(<DayRolloverWatcher />);
    await advance(1_000);
    expect(router.state.location.pathname).toBe("/dashboard");
    expect(refreshDayState).not.toHaveBeenCalled();
  });

  it("ramène à l'accueil au passage de dayStartHour", async () => {
    setStore();
    render(<DayRolloverWatcher />);
    await advance(30_000);
    expect(router.state.location.pathname).toBe("/today");
    expect(refreshDayState).toHaveBeenCalled();
  });

  it("reste sur le dashboard quand l'accueil est désactivé", async () => {
    setStore(true);
    render(<DayRolloverWatcher />);
    await advance(30_000);
    expect(router.state.location.pathname).toBe("/dashboard");
    expect(refreshDayState).toHaveBeenCalled();
  });

  it("n'interrompt pas le bilan du soir, puis ouvre la journée suivante à la sortie", async () => {
    setStore();
    await goTo("/end-of-day");
    render(<DayRolloverWatcher />);

    await advance(30_000); // 4 h passées pendant le bilan
    expect(router.state.location.pathname).toBe("/end-of-day");

    await goTo("/dashboard"); // l'utilisateur quitte le bilan
    await advance(0);
    expect(router.state.location.pathname).toBe("/today");
  });

  it("ne rejoue pas la bascule une fois effectuée", async () => {
    setStore();
    render(<DayRolloverWatcher />);
    await advance(30_000);
    expect(router.state.location.pathname).toBe("/today");

    await goTo("/dashboard");
    await advance(60_000);
    expect(router.state.location.pathname).toBe("/dashboard");
  });
});
