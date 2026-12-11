import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncBinding } from "../../lib/contracts/types";
import { configureIpc, resetIpc } from "../../lib/ipc";
import { createMockIpc } from "../../lib/ipc/mock";
import { SyncPanel } from "./SyncPanel";

const NOW = new Date("2026-12-11T09:00:00.000Z");
const PROJECT_URL = "https://abcdef.supabase.co";
const RECOVERY_PHRASE =
  "abricot banane cerise datte figue grenade kiwi litchi mangue nectarine orange poire";

function setup(
  options: {
    syncBinding?: SyncBinding;
    syncEncryption?: {
      recoveryPhrase: string;
      legacyPassphrase?: string;
      onDevice?: boolean;
    };
    syncPairingAutoApprove?: boolean;
    syncTransitionClearFails?: boolean;
  } = {},
) {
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

async function linkVault(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByText(/Aucune synchronisation pour l'instant/);
  await fillLinkForm(user);
  await user.click(screen.getByRole("button", { name: "Lier le vault" }));
  await screen.findByRole("button", { name: "Synchroniser maintenant" });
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
  afterEach(() => {
    resetIpc();
    vi.useRealTimers();
  });

  it("indique que le vault n'est pas lié et exige tous les champs pour lier", async () => {
    const user = userEvent.setup();
    setup();

    expect(await screen.findByText(/Aucune synchronisation pour l'instant/)).toBeInTheDocument();
    expect(screen.queryByText(/préférences.*suivent aussi/)).not.toBeInTheDocument();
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

  it("premier appareil : activation sans phrase de passe, secours une fois, synchro, déliaison", async () => {
    const user = userEvent.setup();
    const ipc = setup();
    await linkVault(user);

    // Aucune phrase de passe demandée : génération automatique.
    expect(screen.queryByLabelText(/Phrase de passe/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();
    await expect(ipc.syncNow()).rejects.toThrow(/aucun envoi en clair/);
    await user.click(screen.getByRole("button", { name: "Activer le chiffrement" }));

    // Phrase de secours affichée une fois, confirmation exigée.
    expect(await screen.findByText(/Votre phrase de secours/)).toBeInTheDocument();
    expect(screen.getByText(RECOVERY_PHRASE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continuer" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Continuer" }));
    expect(screen.queryByText(/Votre phrase de secours/)).not.toBeInTheDocument();
    expect(await screen.findByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeEnabled();
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(true);

    await user.click(screen.getByRole("button", { name: "Synchroniser maintenant" }));
    expect(await screen.findByText(/0 poussé · 0 récupéré/)).toBeInTheDocument();
    expect(screen.getByText(/synchronisée le/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Délier le vault" }));
    expect(await screen.findByText(/Aucune synchronisation pour l'instant/)).toBeInTheDocument();
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(false);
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

  it("nouvel appareil : appairage par code, attente puis clé reçue", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const ipc = setup({ syncEncryption: { recoveryPhrase: RECOVERY_PHRASE } });
    await linkVault(user);

    expect(await screen.findByText(/pas sur cet appareil/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();
    await expect(ipc.syncNow()).rejects.toThrow(/aucun envoi en clair/);

    await user.click(screen.getByRole("button", { name: "Appairer cet appareil" }));
    // Code, empreinte et chaîne QR copiable affichés pendant l'attente.
    expect(await screen.findByText("7K3M-9QX2")).toBeInTheDocument();
    expect(screen.getByText(/D4C3-6F11/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Chaîne QR/)).toHaveValue(
      "dayali-pair:v1:mock-pairing-session:7K3M9QX2:mock-public-key",
    );
    expect(screen.getByText(/En attente d'approbation/)).toBeInTheDocument();

    // L'autre appareil approuve : le poll suivant reçoit la clé.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByText(/Appareil appairé/)).toBeInTheDocument();
    expect(await screen.findByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeEnabled();
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(true);
    await expect(ipc.syncPairingPoll("mock-pairing-session")).resolves.toEqual({
      state: "claimed",
    });
  });

  it("nouvel appareil : image QR affichée pour le scan par téléphone, repli code conservé", async () => {
    const user = userEvent.setup();
    setup({
      syncEncryption: { recoveryPhrase: RECOVERY_PHRASE },
      syncPairingAutoApprove: false,
    });
    await linkVault(user);
    await screen.findByText(/pas sur cet appareil/);

    await user.click(screen.getByRole("button", { name: "Appairer cet appareil" }));
    // Image QR générée localement depuis la chaîne d'appairage, avec texte
    // alternatif ; code, empreinte et chaîne copiable restent en repli.
    const qr = await screen.findByRole("img", {
      name: "QR code d'appairage à scanner avec un appareil déjà déverrouillé",
    });
    expect(qr.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(screen.getByText("7K3M-9QX2")).toBeInTheDocument();
    expect(screen.getByText(/D4C3-6F11/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Chaîne QR/)).toHaveValue(
      "dayali-pair:v1:mock-pairing-session:7K3M9QX2:mock-public-key",
    );

    // Annuler retire l'image ; relancer l'appairage la régénère.
    await user.click(screen.getByRole("button", { name: "Annuler l'appairage" }));
    expect(
      screen.queryByRole("img", {
        name: "QR code d'appairage à scanner avec un appareil déjà déverrouillé",
      }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Appairer cet appareil" }));
    expect(
      await screen.findByRole("img", {
        name: "QR code d'appairage à scanner avec un appareil déjà déverrouillé",
      }),
    ).toBeInTheDocument();
  });

  it("nouvel appareil : récupération par phrase de secours, puis proposition de régénération", async () => {
    const user = userEvent.setup();
    const ipc = setup({ syncEncryption: { recoveryPhrase: RECOVERY_PHRASE } });
    await linkVault(user);
    await screen.findByText(/pas sur cet appareil/);

    await user.click(screen.getByRole("button", { name: "Utiliser la phrase de secours" }));
    await user.type(screen.getByLabelText("Phrase de secours (12 mots)"), "mots incorrects");
    await user.click(screen.getByRole("button", { name: "Récupérer la clé" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/incorrecte/);
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();

    await user.clear(screen.getByLabelText("Phrase de secours (12 mots)"));
    await user.type(screen.getByLabelText("Phrase de secours (12 mots)"), RECOVERY_PHRASE);
    await user.click(screen.getByRole("button", { name: "Récupérer la clé" }));
    expect(await screen.findByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(true);

    // Régénération proposée après récupération : nouvelle phrase une fois,
    // l'ancienne ne récupère plus.
    await user.click(screen.getByRole("button", { name: "Régénérer la phrase de secours" }));
    expect(await screen.findByText(/Votre phrase de secours/)).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Continuer" }));
    await ipc.syncRemoveDevice();
    await expect(ipc.syncRecoverWithPhrase(RECOVERY_PHRASE)).rejects.toThrow(/incorrecte/);
  });

  it("transition legacy : ancienne phrase une dernière fois, puis plus de phrase de passe", async () => {
    const user = userEvent.setup();
    const ipc = setup({
      syncEncryption: {
        recoveryPhrase: RECOVERY_PHRASE,
        legacyPassphrase: "phrase-de-passe-solide",
      },
    });
    await linkVault(user);

    expect(await screen.findByText(/une dernière fois/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();

    await user.type(
      screen.getByLabelText("Ancienne phrase de passe de chiffrement"),
      "mauvaise-phrase",
    );
    await user.click(screen.getByRole("button", { name: "Faire la transition" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/incorrecte/);

    await user.clear(screen.getByLabelText("Ancienne phrase de passe de chiffrement"));
    await user.type(
      screen.getByLabelText("Ancienne phrase de passe de chiffrement"),
      "phrase-de-passe-solide",
    );
    await user.click(screen.getByRole("button", { name: "Faire la transition" }));
    expect(await screen.findByText(/Transition terminée/)).toBeInTheDocument();
    expect(await screen.findByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/phrase de passe/)).not.toBeInTheDocument();
    expect((await ipc.syncEncryptionStatus()).legacyPassphraseEnvelope).toBe(false);
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(true);
  });

  it("transition legacy : échec de suppression serveur = prêt avec avertissement", async () => {
    const user = userEvent.setup();
    setup({
      syncEncryption: {
        recoveryPhrase: RECOVERY_PHRASE,
        legacyPassphrase: "phrase-de-passe-solide",
      },
      syncTransitionClearFails: true,
    });
    await linkVault(user);
    await screen.findByText(/une dernière fois/);
    await user.type(
      screen.getByLabelText("Ancienne phrase de passe de chiffrement"),
      "phrase-de-passe-solide",
    );
    await user.click(screen.getByRole("button", { name: "Faire la transition" }));

    // Pas d'enfermement : prêt, synchro possible, avertissement visible et
    // transition à terminer proposée.
    expect(await screen.findByText(/suppression de l'ancienne enveloppe/)).toBeInTheDocument();
    expect(screen.getByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeEnabled();
    expect(screen.getByLabelText("Ancienne phrase de passe de chiffrement")).toBeInTheDocument();
  });

  it("prêt : approuver un autre appareil par code, avec confirmation d'empreinte", async () => {
    const user = userEvent.setup();
    const ipc = setup({
      syncEncryption: { recoveryPhrase: RECOVERY_PHRASE, onDevice: true },
    });
    await linkVault(user);
    expect(await screen.findByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect(screen.getByText(/préférences.*suivent aussi/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Ajouter un appareil" }));
    await user.type(screen.getByLabelText("Code d'appairage ou chaîne QR"), "abcd-efgh");
    await user.click(screen.getByRole("button", { name: "Rechercher l'appareil" }));
    expect(await screen.findByText(/Autre appareil/)).toBeInTheDocument();
    expect(screen.getByText(/AB12-CD34/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Approuver cet appareil" }));
    expect(await screen.findByText(/Appairage approuvé/)).toBeInTheDocument();
    // Deuxième approbation de la même session refusée côté IPC.
    await expect(ipc.syncPairingApprove("mock-pairing-ABCDEFGH")).rejects.toThrow(/déjà/);
  });

  it("prêt : verrouiller = confidentialité temporaire, redéverrouillage sans secret", async () => {
    const user = userEvent.setup();
    const ipc = setup({
      syncEncryption: { recoveryPhrase: RECOVERY_PHRASE, onDevice: true },
    });
    await linkVault(user);
    await screen.findByText(/Chiffrement prêt/);

    await user.click(screen.getByRole("button", { name: "Verrouiller" }));
    expect(await screen.findByText(/Verrouillé pour la confidentialité/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();
    // La clé reste sur l'appareil ; le prochain statut la restaure.
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(true);
    expect((await ipc.syncStatus()).encryptionUnlocked).toBe(true);

    await user.click(screen.getByRole("button", { name: "Déverrouiller" }));
    expect(await screen.findByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeEnabled();
  });

  it("prêt : retirer cet appareil exige confirmation et supprime la clé", async () => {
    const user = userEvent.setup();
    const ipc = setup({
      syncEncryption: { recoveryPhrase: RECOVERY_PHRASE, onDevice: true },
    });
    await linkVault(user);
    await screen.findByText(/Chiffrement prêt/);

    await user.click(screen.getByRole("button", { name: "Retirer cet appareil" }));
    expect(await screen.findByText(/supprime la clé de chiffrement/)).toBeInTheDocument();
    // Annulation : rien ne change.
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByText(/Chiffrement prêt/)).toBeInTheDocument();
    expect((await ipc.syncStatus()).encryptionOnDevice).toBe(true);

    await user.click(screen.getByRole("button", { name: "Retirer cet appareil" }));
    const confirmButtons = screen.getAllByRole("button", { name: "Retirer cet appareil" });
    await user.click(confirmButtons.at(-1) as HTMLElement);
    expect(await screen.findByText(/Appareil retiré/)).toBeInTheDocument();
    expect(await screen.findByText(/pas sur cet appareil/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Synchroniser maintenant" })).toBeDisabled();
    const status = await ipc.syncStatus();
    expect(status.encryptionOnDevice).toBe(false);
    expect(status.encryptionUnlocked).toBe(false);
    await expect(ipc.syncNow()).rejects.toThrow(/aucun envoi en clair/);
  });
});
