import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SyncBinding } from "../../lib/contracts/types";
import { configureIpc, resetIpc } from "../../lib/ipc";
import { createMockIpc } from "../../lib/ipc/mock";
import { SyncPanel } from "./SyncPanel";

const NOW = new Date("2026-12-11T09:00:00.000Z");
const PROJECT_URL = "https://abcdef.supabase.co";

function setup(options: { syncBinding?: SyncBinding } = {}) {
  const ipc = createMockIpc({
    timeZone: "Europe/Paris",
    now: () => NOW,
    initialVaultPath: "/vault-test",
    ...options,
  });
  configureIpc(ipc);
  render(<SyncPanel />);
  return ipc;
}

async function fillLinkForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("URL du projet Supabase"), PROJECT_URL);
  await user.type(screen.getByLabelText("Clé anon (publishable)"), "cle-anon-publique");
  await user.type(screen.getByLabelText("Email du compte Supabase"), "tiago@exemple.fr");
  await user.type(screen.getByLabelText("Mot de passe"), "mot-de-passe");
}

const LINKED_BINDING: SyncBinding = {
  schemaVersion: 1,
  linked: true,
  supabaseUrl: PROJECT_URL,
  anonKey: "cle-anon-publique",
  userId: "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
  vaultId: "0199a1b2-7ff0-7a01-8a01-000000000042",
  lastPushAt: null,
  lastPullAt: null,
  knownRemoteIds: [],
  updatedAt: "2026-12-11T08:00:00.000Z",
};

describe("SyncPanel", () => {
  beforeEach(() => resetIpc());
  afterEach(() => resetIpc());

  it("indique que le vault n'est pas lié et exige tous les champs pour lier", async () => {
    const user = userEvent.setup();
    setup();

    expect(await screen.findByText(/Aucune synchronisation pour l'instant/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lier le vault" })).toBeDisabled();

    await user.type(screen.getByLabelText("URL du projet Supabase"), PROJECT_URL);
    expect(screen.getByRole("button", { name: "Lier le vault" })).toBeDisabled();

    await user.type(screen.getByLabelText("Clé anon (publishable)"), "cle-anon-publique");
    await user.type(screen.getByLabelText("Email du compte Supabase"), "tiago@exemple.fr");
    await user.type(screen.getByLabelText("Mot de passe"), "mot-de-passe");
    expect(screen.getByRole("button", { name: "Lier le vault" })).toBeEnabled();
  });

  it("lie le vault, affiche l'état lié et efface le mot de passe du formulaire", async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText(/Aucune synchronisation pour l'instant/);
    await fillLinkForm(user);
    await user.click(screen.getByRole("button", { name: "Lier le vault" }));

    expect(await screen.findByText(/Vault lié au projet abcdef\.supabase\.co/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Mot de passe")).not.toBeInTheDocument();
  });

  it("refuse une URL qui n'est pas un projet Supabase", async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText(/Aucune synchronisation pour l'instant/);
    await user.type(screen.getByLabelText("URL du projet Supabase"), "https://exemple.org");
    await user.type(screen.getByLabelText("Clé anon (publishable)"), "cle-anon-publique");
    await user.type(screen.getByLabelText("Email du compte Supabase"), "tiago@exemple.fr");
    await user.type(screen.getByLabelText("Mot de passe"), "mot-de-passe");
    await user.click(screen.getByRole("button", { name: "Lier le vault" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/supabase\.co/);
    expect(screen.getByText(/Aucune synchronisation pour l'instant/)).toBeInTheDocument();
  });

  it("synchronise et affiche le bilan, puis délie le vault", async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText(/Aucune synchronisation pour l'instant/);
    await fillLinkForm(user);
    await user.click(screen.getByRole("button", { name: "Lier le vault" }));
    await screen.findByRole("button", { name: "Synchroniser maintenant" });

    await user.click(screen.getByRole("button", { name: "Synchroniser maintenant" }));
    expect(await screen.findByText(/0 poussé · 0 récupéré/)).toBeInTheDocument();
    expect(screen.getByText(/synchronisée le/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Délier le vault" }));
    expect(await screen.findByText(/Aucune synchronisation pour l'instant/)).toBeInTheDocument();
  });

  it("sur une autre machine, demande une reconnexion avec l'URL déjà remplie", async () => {
    const user = userEvent.setup();
    const ipc = setup({ syncBinding: LINKED_BINDING });

    expect(
      await screen.findByText(/aucune session n'existe sur cette machine/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Se reconnecter" })).toBeInTheDocument();
    expect(screen.getByLabelText("URL du projet Supabase")).toHaveValue(PROJECT_URL);
    expect(
      screen.queryByRole("button", { name: "Synchroniser maintenant" }),
    ).not.toBeInTheDocument();

    // Sans session, la synchro est refusée côté IPC.
    await expect(ipc.syncNow()).rejects.toThrow(/reconnectez-vous/);

    await user.type(screen.getByLabelText("Clé anon (publishable)"), "cle-anon-publique");
    await user.type(screen.getByLabelText("Email du compte Supabase"), "tiago@exemple.fr");
    await user.type(screen.getByLabelText("Mot de passe"), "mot-de-passe");
    await user.click(screen.getByRole("button", { name: "Se reconnecter" }));

    expect(
      await screen.findByRole("button", { name: "Synchroniser maintenant" }),
    ).toBeInTheDocument();
    await waitFor(async () => {
      expect((await ipc.syncStatus()).sessionPresent).toBe(true);
    });
  });
});
