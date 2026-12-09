import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalDate, Reminder, ReminderList } from "../../lib/contracts/types";
import { configureIpc, resetIpc } from "../../lib/ipc";
import { createMockIpc, MOCK_MACHINE_ID } from "../../lib/ipc/mock";
import { resetAppStore, useAppStore } from "../../stores/app.store";
import { EndOfDayScreen } from "./EndOfDayScreen";

const VAULT = "/Users/mock/Documents/Dayali";
const NOW = new Date("2026-10-27T09:00:00.000Z");

describe("EndOfDayScreen", () => {
  const MOCK_REMINDER: Reminder = {
    schemaVersion: 1,
    id: "rem-1",
    listId: "list-1",
    title: "Tâche test 1",
    notes: null,
    status: "open",
    dueDate: "2026-10-26",
    dueTime: null,
    dueTimeZone: null,
    projectId: null,
    completedAt: null,
    recurrence: null,
    sortKey: null,
    abandonedAt: null,
    createdAt: "2026-10-20T00:00:00.000Z",
    updatedAt: "2026-10-20T00:00:00.000Z",
    machineId: MOCK_MACHINE_ID,
  };

  const makeList = (id: string, name: string, order: number): ReminderList => ({
    schemaVersion: 1,
    id,
    name,
    color: null,
    order,
    archived: false,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    machineId: MOCK_MACHINE_ID,
  });
  const LISTS = [makeList("list-travail", "Travail", 0), makeList("list-perso", "Personnel", 1)];

  beforeEach(() => {
    window.localStorage.clear();
    resetAppStore();
    resetIpc();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetAppStore();
    resetIpc();
  });

  function next(times = 1) {
    for (let i = 0; i < times; i++) {
      fireEvent.click(screen.getByRole("button", { name: /Suivant/i }));
    }
  }

  function renderScreen(logicalDate: LocalDate = "2026-10-26") {
    return render(
      <MemoryRouter>
        <EndOfDayScreen
          now={NOW}
          timeZone="Europe/Paris"
          locale="fr-FR"
          logicalDate={logicalDate}
        />
      </MemoryRouter>,
    );
  }

  async function seed(items: Reminder[] = [MOCK_REMINDER], lists: ReminderList[] = LISTS) {
    const ipc = createMockIpc({
      timeZone: "Europe/Paris",
      now: () => NOW,
      moduleData: { reminders: items, lists },
    });
    configureIpc(ipc);
    await ipc.vaultOpen({ path: VAULT });
    useAppStore.setState({
      vault: {
        root: VAULT,
        name: "Dayali",
        machineId: MOCK_MACHINE_ID,
        configRevision: "0".repeat(64),
      },
    });
    return ipc;
  }

  async function defaultListId(ipc: Awaited<ReturnType<typeof seed>>) {
    const lists = (await ipc.reminderListDefs())
      .filter((list) => !list.archived)
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, "fr"));
    return lists[0]?.id;
  }

  it("affiche les tâches à régler et applique les décisions (demain, abandon) tout de suite", async () => {
    await seed([MOCK_REMINDER]);
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next();
    expect(await screen.findByText("Tâche test 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Reporter à demain : Tâche test 1/i }));
    await waitFor(() => {
      expect(screen.getByText("Reportée à demain")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Abandonner : Tâche test 1/i }));
    await waitFor(() => {
      expect(screen.getByText("Abandonnées ce soir (1)")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Restaurer : Tâche test 1/i })).toBeInTheDocument();
    });
  });

  it("ne propose à l'étape « À régler » que les tâches d'aujourd'hui ou en retard", async () => {
    await seed([
      { ...MOCK_REMINDER, id: "today", title: "Prévue aujourd'hui", dueDate: "2026-10-26" },
      { ...MOCK_REMINDER, id: "late", title: "En retard", dueDate: "2026-10-20" },
      { ...MOCK_REMINDER, id: "future", title: "Dans trois semaines", dueDate: "2026-11-16" },
      { ...MOCK_REMINDER, id: "undated", title: "Sans échéance", dueDate: null },
    ]);
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next();

    expect(await screen.findByText("Prévue aujourd'hui")).toBeInTheDocument();
    expect(screen.getByText("En retard", { selector: "strong" })).toBeInTheDocument();
    expect(screen.queryByText("Dans trois semaines")).toBeNull();
    expect(screen.queryByText("Sans échéance")).toBeNull();
    expect(screen.getByText("Tâches à régler (2)")).toBeInTheDocument();
    expect(
      screen.getByText(
        "2 autres tâches ouvertes (à venir ou sans échéance) ne sont pas concernées.",
      ),
    ).toBeInTheDocument();
  });

  it("ne liste que les abandons de ce soir, pas tout l'historique", async () => {
    await seed([
      MOCK_REMINDER,
      {
        ...MOCK_REMINDER,
        id: "old-abandoned",
        title: "Abandonnée il y a longtemps",
        status: "abandoned",
        abandonedAt: "2026-09-01T10:00:00.000Z",
      },
    ]);
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next();
    expect(await screen.findByText("Tâche test 1")).toBeInTheDocument();
    expect(screen.queryByText("Abandonnée il y a longtemps")).toBeNull();
    expect(screen.queryByText(/Abandonnées ce soir/)).toBeNull();
  });

  it("handles partial errors when reminderReport fails", async () => {
    const ipc = await seed([MOCK_REMINDER]);
    vi.spyOn(ipc, "reminderReport").mockRejectedValueOnce(new Error("E_PRECONDITION_FAILED"));
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next();
    expect(await screen.findByText("Tâche test 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Reporter à demain : Tâche test 1/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/E_PRECONDITION_FAILED|Conflit/i);
    });
  });

  it("crée tout de suite les tâches de demain dans la liste choisie, et la fin ne sauvegarde plus rien", async () => {
    const ipc = await seed([MOCK_REMINDER]);
    const saveSpy = vi.spyOn(ipc, "reminderSave");
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(2);

    // L'agenda de demain est vu AVANT de planifier les tâches.
    expect(screen.getByRole("heading", { name: /Agenda de demain/i })).toBeInTheDocument();

    const input = screen.getByLabelText(/Nouvelle tâche pour demain/i);
    fireEvent.change(input, { target: { value: "Nouvelle tâche demain" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", charCode: 13 });

    expect(await screen.findByText("Nouvelle tâche demain")).toBeInTheDocument();
    expect(screen.getByText("Ajoutée ce soir")).toBeInTheDocument();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        reminder: expect.objectContaining({
          title: "Nouvelle tâche demain",
          dueDate: "2026-10-27",
          listId: await defaultListId(ipc),
        }),
      }),
    );
    expect(input).toHaveValue("");

    next();
    expect(await screen.findByRole("heading", { name: "Bilan de la journée" })).toBeInTheDocument();
    const added = screen.getByText("Ajoutées pour demain").parentElement as HTMLElement;
    expect(within(added).getByText("1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Bonne soirée/i }));

    expect(await screen.findByRole("heading", { name: "Bonne soirée" })).toBeInTheDocument();
    expect(saveSpy).toHaveBeenCalledTimes(1); // rien de plus à la clôture
    expect(screen.queryByRole("heading", { name: "Bilan de la journée" })).toBeNull();
    expect(screen.getByRole("button", { name: /Retour au dashboard/i })).toBeInTheDocument();
  });

  it("explique qu'il faut une liste quand le vault n'en a aucune, sans rien créer", async () => {
    const ipc = await seed([MOCK_REMINDER], []);
    const saveSpy = vi.spyOn(ipc, "reminderSave");
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(2);

    const input = screen.getByLabelText(/Nouvelle tâche pour demain/i);
    fireEvent.change(input, { target: { value: "Tâche sans liste" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", charCode: 13 });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Aucune liste de rappels/i);
    });
    expect(saveSpy).not.toHaveBeenCalled();
    expect(input).toHaveValue("Tâche sans liste");
  });

  it("propose le choix de la liste quand il y en a plusieurs", async () => {
    const ipc = await seed([MOCK_REMINDER]);
    const saveSpy = vi.spyOn(ipc, "reminderSave");
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(2);

    const select = screen.getByLabelText("Liste de la nouvelle tâche");
    expect(select).toHaveValue("list-travail");
    fireEvent.change(select, { target: { value: "list-perso" } });

    const input = screen.getByLabelText(/Nouvelle tâche pour demain/i);
    fireEvent.change(input, { target: { value: "Appeler le médecin" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", charCode: 13 });

    expect(await screen.findByText("Appeler le médecin")).toBeInTheDocument();
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ reminder: expect.objectContaining({ listId: "list-perso" }) }),
    );
  });

  it("garde le texte saisi et affiche l'erreur quand la création échoue", async () => {
    const ipc = await seed([MOCK_REMINDER]);
    vi.spyOn(ipc, "reminderSave").mockRejectedValueOnce(new Error("E_IO"));
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(2);

    const input = screen.getByLabelText(/Nouvelle tâche pour demain/i);
    fireEvent.change(input, { target: { value: "Ne pas perdre ce texte" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", charCode: 13 });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(input).toHaveValue("Ne pas perdre ce texte");
    expect(screen.queryByText("Ajoutée ce soir")).toBeNull();
  });

  it("permet de supprimer une tâche ajoutée ce soir", async () => {
    const ipc = await seed([MOCK_REMINDER]);
    const deleteSpy = vi.spyOn(ipc, "reminderDelete");
    renderScreen();

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(2);

    const input = screen.getByLabelText(/Nouvelle tâche pour demain/i);
    fireEvent.change(input, { target: { value: "Erreur de saisie" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", charCode: 13 });
    expect(await screen.findByText("Erreur de saisie")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Supprimer : Erreur de saisie/i }));
    await waitFor(() => {
      expect(screen.queryByText("Erreur de saisie")).toBeNull();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it("mémorise la fin de journée dans le fichier machine, l'affiche terminée au retour et permet de la rouvrir", async () => {
    // Journée logique de « maintenant » (27/10 à 10 h) : c'est celle que le fichier machine connaît.
    const ipc = await seed([MOCK_REMINDER]);
    const dayEndSpy = vi.spyOn(ipc, "dayEnd");
    const first = renderScreen("2026-10-27");

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(3);
    fireEvent.click(screen.getByRole("button", { name: /Bonne soirée/i }));
    expect(await screen.findByRole("heading", { name: "Bonne soirée" })).toBeInTheDocument();
    await waitFor(() => {
      expect(useAppStore.getState().dayState?.ended).toBe(true);
    });
    expect(dayEndSpy).toHaveBeenCalledWith(
      expect.objectContaining({ logicalDay: "2026-10-27", at: NOW.toISOString() }),
    );
    first.unmount();

    // Retour sur l'écran : la soirée est déjà faite, inutile de tout refaire.
    renderScreen("2026-10-27");
    expect(await screen.findByRole("heading", { name: "Bonne soirée" })).toBeInTheDocument();
    expect(screen.getByText(/Terminée à 10:00/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Rouvrir la fin de journée/i }));
    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Progression" })).toBeInTheDocument();
    await waitFor(() => {
      expect(useAppStore.getState().dayState?.ended).toBe(false);
    });
  });

  it("marque la journée figée de l'écran, pas celle de l'instant, quand le bilan finit après dayStartHour", async () => {
    const ipc = await seed([MOCK_REMINDER]);
    const dayEndSpy = vi.spyOn(ipc, "dayEnd");
    renderScreen("2026-10-26"); // la soirée du 26, alors que « maintenant » est déjà le 27

    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    next(3);
    fireEvent.click(screen.getByRole("button", { name: /Bonne soirée/i }));
    await waitFor(() => {
      expect(dayEndSpy).toHaveBeenCalledWith(expect.objectContaining({ logicalDay: "2026-10-26" }));
    });
    // La journée en cours (le 27) n'est, elle, pas terminée.
    expect(useAppStore.getState().dayState?.ended).toBe(false);
  });

  it("garde la date de la soirée quand le jour logique change pendant le bilan", async () => {
    await seed([MOCK_REMINDER]);
    const { rerender } = render(
      <MemoryRouter>
        <EndOfDayScreen now={NOW} timeZone="Europe/Paris" locale="fr-FR" />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/mardi 27 octobre 2026/)).toBeInTheDocument();

    // Le lendemain matin (passage de `dayStartHour`) : la soirée en cours reste celle d'hier.
    rerender(
      <MemoryRouter>
        <EndOfDayScreen
          now={new Date("2026-10-28T09:00:00.000Z")}
          timeZone="Europe/Paris"
          locale="fr-FR"
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/mardi 27 octobre 2026/)).toBeInTheDocument();
    expect(screen.queryByText(/mercredi 28 octobre 2026/)).toBeNull();
  });

  it("n'affiche aucun texte « chargement » pendant le chargement", async () => {
    await seed([MOCK_REMINDER]);
    renderScreen();

    expect(screen.queryByText(/chargement/i)).toBeNull();
    expect(await screen.findByRole("heading", { name: "Fin de journée" })).toBeInTheDocument();
    await screen.findByText("Accompli aujourd'hui (0)");
    expect(screen.queryByText(/chargement/i)).toBeNull();
  });

  it("lists only the tasks completed during the current day on the first step", async () => {
    await seed([
      {
        ...MOCK_REMINDER,
        id: "done-today",
        title: "Faite aujourd'hui",
        status: "done",
        completedAt: "2026-10-26T10:00:00.000Z",
      },
      {
        ...MOCK_REMINDER,
        id: "done-before",
        title: "Faite la semaine dernière",
        status: "done",
        completedAt: "2026-10-19T10:00:00.000Z",
      },
    ]);
    renderScreen();

    expect(await screen.findByText("Faite aujourd'hui")).toBeInTheDocument();
    expect(screen.queryByText("Faite la semaine dernière")).toBeNull();
  });
});
