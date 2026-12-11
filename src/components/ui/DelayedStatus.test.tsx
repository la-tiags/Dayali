import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DelayedStatus, LOADING_INDICATOR_DELAY_MS } from "./DelayedStatus";

describe("DelayedStatus", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("n'affiche rien tant que le chargement est rapide", () => {
    render(
      <DelayedStatus>
        <p>Chargement…</p>
      </DelayedStatus>,
    );
    expect(screen.queryByText("Chargement…")).toBeNull();
    act(() => vi.advanceTimersByTime(LOADING_INDICATOR_DELAY_MS - 1));
    expect(screen.queryByText("Chargement…")).toBeNull();
  });

  it("affiche l'indicateur quand l'attente dépasse le délai", () => {
    render(
      <DelayedStatus>
        <p>Chargement…</p>
      </DelayedStatus>,
    );
    act(() => vi.advanceTimersByTime(LOADING_INDICATOR_DELAY_MS));
    expect(screen.getByText("Chargement…")).toBeInTheDocument();
  });

  it("repart de zéro à chaque nouveau chargement (démontage puis remontage)", () => {
    const { rerender } = render(
      <DelayedStatus>
        <p>Chargement…</p>
      </DelayedStatus>,
    );
    act(() => vi.advanceTimersByTime(LOADING_INDICATOR_DELAY_MS));
    expect(screen.getByText("Chargement…")).toBeInTheDocument();

    rerender(<div />); // chargement terminé
    expect(screen.queryByText("Chargement…")).toBeNull();

    rerender(
      <DelayedStatus>
        <p>Chargement…</p>
      </DelayedStatus>,
    ); // nouveau chargement
    expect(screen.queryByText("Chargement…")).toBeNull();
  });

  it("accepte un délai personnalisé", () => {
    render(
      <DelayedStatus delayMs={1000}>
        <p>Ouverture…</p>
      </DelayedStatus>,
    );
    act(() => vi.advanceTimersByTime(999));
    expect(screen.queryByText("Ouverture…")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText("Ouverture…")).toBeInTheDocument();
  });
});
