import type { SupabaseClient } from "@supabase/supabase-js";
import {
  formatPairingCode,
  formatPairingQr,
  generatePairingCode,
  generatePairingKeyPair,
  normalizePairingCode,
  openPairingPayload,
  PairingError as PairingCryptoError,
  pairingCodeHash,
  pairingFingerprint,
  parsePairingQr,
  sealDataKeyForPairing,
} from "./pairing-crypto";

/**
 * Client du relais d'appairage (table `pairing_sessions`, migration 0003).
 *
 * Protocole, côté demandeur (nouvel appareil) : générer une paire éphémère
 * et un code court, déposer la session `pending` (seul le hash du code part
 * côté serveur), afficher QR + code + empreinte, attendre. Côté approbateur
 * (appareil déverrouillé) : retrouver la session par code ou QR, montrer
 * l'appareil et l'empreinte à comparer, puis — seulement après confirmation
 * explicite — sceller la clé de données pour la clé publique du demandeur
 * et déposer le payload chiffré. Le demandeur réclame le payload, le
 * déchiffre avec sa clé privée éphémère, marque la session `claimed` et la
 * supprime.
 *
 * Le code court seul ne donne jamais la clé : il ne fait que désigner une
 * session. Seule l'approbation d'un appareil déverrouillé dépose un payload,
 * et ce payload n'est lisible que par la clé privée éphémère du demandeur.
 * Le serveur ne voit ni le code, ni la clé de données en clair.
 *
 * Sens des clés publiques (voir pairing-crypto.ts) : la colonne
 * `public_key` porte la clé du demandeur tant que la session est `pending`,
 * puis celle de l'approbateur une fois `approved` — le demandeur en a
 * besoin pour ouvrir le payload, et il détient déjà sa propre clé privée.
 *
 * Durée de vie : 5 minutes, fixée côté client à la création et revérifiée à
 * chaque étape (recherche, approbation, réclamation). Un code expiré ou une
 * session déjà approuvée/réclamée est refusé explicitement, jamais rejoué.
 */

/** Durée de vie d'une session d'appairage : 5 minutes. */
export const PAIRING_TTL_MS = 5 * 60 * 1000;

/**
 * Plafond client de codes faux présentés contre une session (colonne
 * `attempts`, bornée à 10 côté SQL) : au-delà, la session est abandonnée et
 * il faut générer un nouveau code.
 */
export const PAIRING_MAX_ATTEMPTS = 5;

export type PairingClientErrorCode =
  | "invalid-code"
  | "not-found"
  | "expired"
  | "already-used"
  | "not-approved"
  | "refused";

/** Refus d'appairage explicite et affichable. Ne contient aucun secret. */
export class PairingClientError extends Error {
  readonly code: PairingClientErrorCode;
  constructor(code: PairingClientErrorCode, message: string) {
    super(message);
    this.name = "PairingClientError";
    this.code = code;
  }
}

/**
 * Fonctions crypto d'appairage utilisées (pairing-crypto.ts, chantier A).
 * Injectables pour les tests ; par défaut, les vraies fonctions.
 */
export interface PairingCrypto {
  generatePairingKeyPair: typeof generatePairingKeyPair;
  sealDataKeyForPairing: typeof sealDataKeyForPairing;
  openPairingPayload: typeof openPairingPayload;
  generatePairingCode: typeof generatePairingCode;
  formatPairingCode: typeof formatPairingCode;
  normalizePairingCode: typeof normalizePairingCode;
  pairingCodeHash: typeof pairingCodeHash;
  pairingFingerprint: typeof pairingFingerprint;
  formatPairingQr: typeof formatPairingQr;
  parsePairingQr: typeof parsePairingQr;
}

const defaultCrypto: PairingCrypto = {
  generatePairingKeyPair,
  sealDataKeyForPairing,
  openPairingPayload,
  generatePairingCode,
  formatPairingCode,
  normalizePairingCode,
  pairingCodeHash,
  pairingFingerprint,
  formatPairingQr,
  parsePairingQr,
};

/** Session créée par le nouvel appareil, en attente d'approbation. */
export interface PairingRequest {
  sessionId: string;
  /** Code court affiché, forme XXXX-XXXX. */
  code: string;
  /** Chaîne à encoder en QR : dayali-pair:v1:<session>:<code>:<clé publique>. */
  qrPayload: string;
  /** Empreinte de la clé publique éphémère, à comparer des deux côtés. */
  fingerprint: string;
  expiresAt: string;
  deviceLabel: string;
  /** Clé privée éphémère, mémoire seulement : elle ouvre le payload reçu. */
  privateKey: CryptoKey;
  publicKeyB64: string;
}

/** Session retrouvée par l'approbateur, à confirmer avant tout envoi. */
export interface PairingLookup {
  sessionId: string;
  deviceLabel: string;
  fingerprint: string;
  expiresAt: string;
  /** Clé publique éphémère du demandeur (celle pour qui sceller). */
  publicKeyB64: string;
}

export type PairingPollState = "pending" | "approved" | "expired" | "claimed";

/** Ligne `pairing_sessions` telle que stockée (migration 0003). */
interface PairingSessionRow {
  id: string;
  user_id: string;
  code_hash: string;
  public_key: string;
  device_label: string | null;
  status: "pending" | "approved" | "claimed";
  encrypted_payload: string | null;
  attempts: number;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

/**
 * Étiquette d'appareil prudente, déduite du navigateur sans empreinte
 * fine : famille de navigateur + système, rien d'identifiant. Elle sert à
 * l'approbateur pour reconnaître l'appareil qui demande.
 */
export function defaultDeviceLabel(
  userAgent: string = globalThis.navigator?.userAgent ?? "",
): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\/|Chromium\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Navigateur";
  const system = /iPhone|iPad/.test(userAgent)
    ? "iPhone/iPad"
    : /Android/.test(userAgent)
      ? "Android"
      : /Macintosh|Mac OS/.test(userAgent)
        ? "Mac"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : "appareil inconnu";
  return `${browser} sur ${system}`;
}

export interface PairingClient {
  /** Nouvel appareil : crée la session et rend QR, code et empreinte à afficher. */
  startPairing(input?: { deviceLabel?: string }): Promise<PairingRequest>;
  /** Nouvel appareil : état courant de la session (sans réclamer le payload). */
  pollPairing(request: PairingRequest): Promise<PairingPollState>;
  /**
   * Nouvel appareil : réclame la clé approuvée (octets bruts, à stocker
   * puis effacer). Marque la session `claimed`, efface le payload et
   * supprime la ligne. Refuse une session expirée, déjà réclamée ou pas
   * encore approuvée.
   */
  claimPairing(request: PairingRequest): Promise<Uint8Array>;
  /** Nouvel appareil : annule une session encore en attente. */
  cancelPairing(request: PairingRequest): Promise<boolean>;
  /**
   * Approbateur : retrouve une session par code court saisi ou chaîne QR
   * scannée/collée, pour l'écran de confirmation. Refuse un code invalide,
   * inconnu, expiré ou déjà utilisé, et toute incohérence QR/serveur
   * (substitution de clé publique).
   */
  lookupPairing(codeOrQr: string): Promise<PairingLookup>;
  /**
   * Approbateur : scelle la clé de données pour le demandeur et dépose le
   * payload. Revérifie la session (en attente, non expirée, même clé
   * publique que celle confirmée) et exige exactement une ligne touchée.
   * L'appelant efface ses octets bruts après l'appel, succès ou échec.
   */
  approvePairing(input: { lookup: PairingLookup; rawDataKey: Uint8Array }): Promise<void>;
}

export function createPairingClient(options: {
  supabase: SupabaseClient;
  userId: string;
  crypto?: PairingCrypto;
  now?: () => Date;
  newSessionId?: () => string;
}): PairingClient {
  const { supabase, userId } = options;
  const pairingCrypto = options.crypto ?? defaultCrypto;
  const now = options.now ?? (() => new Date());
  const newSessionId = options.newSessionId ?? (() => crypto.randomUUID());

  function isExpired(row: PairingSessionRow): boolean {
    return Date.parse(row.expires_at) <= now().getTime();
  }

  async function fetchRowById(sessionId: string): Promise<PairingSessionRow | null> {
    const { data, error } = await supabase
      .from("pairing_sessions")
      .select("*")
      .eq("id", sessionId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error(`Lecture de la session d'appairage impossible : ${error.message}`);
    return (data as PairingSessionRow | null) ?? null;
  }

  /** Refus explicites communs : expirée, déjà approuvée ou réclamée. */
  function assertPending(row: PairingSessionRow): void {
    if (row.status === "claimed") {
      throw new PairingClientError(
        "already-used",
        "Ce code a déjà été utilisé. Générez un nouveau code sur le nouvel appareil.",
      );
    }
    if (row.status === "approved") {
      throw new PairingClientError(
        "already-used",
        "Cette demande a déjà été approuvée. Générez un nouveau code sur le nouvel appareil si besoin.",
      );
    }
    if (isExpired(row)) {
      throw new PairingClientError(
        "expired",
        "Ce code a expiré (5 minutes). Générez-en un nouveau sur le nouvel appareil.",
      );
    }
    if (row.attempts >= PAIRING_MAX_ATTEMPTS) {
      throw new PairingClientError(
        "refused",
        "Trop de codes faux présentés contre cette demande : elle est abandonnée. " +
          "Générez un nouveau code sur le nouvel appareil.",
      );
    }
  }

  /** Incrémente le compteur de codes faux d'une session (best effort). */
  async function recordFailedAttempt(row: PairingSessionRow): Promise<void> {
    await supabase
      .from("pairing_sessions")
      .update({ attempts: Math.min(10, row.attempts + 1) })
      .eq("id", row.id)
      .eq("user_id", userId)
      .eq("status", "pending")
      .then(
        () => undefined,
        () => undefined,
      );
  }

  return {
    async startPairing(input = {}) {
      const deviceLabel = input.deviceLabel ?? defaultDeviceLabel();
      const keyPair = await pairingCrypto.generatePairingKeyPair();
      const sessionId = newSessionId();
      const expiresAt = new Date(now().getTime() + PAIRING_TTL_MS).toISOString();
      // Un même code ne peut pas désigner deux sessions en attente du compte
      // (index unique partiel) : en cas de collision, régénérer le code.
      let code = pairingCrypto.generatePairingCode();
      for (let attempt = 0; ; attempt += 1) {
        const { error } = await supabase.from("pairing_sessions").insert({
          id: sessionId,
          user_id: userId,
          code_hash: await pairingCrypto.pairingCodeHash(code),
          public_key: keyPair.publicKeyB64,
          device_label: deviceLabel,
          status: "pending",
          encrypted_payload: null,
          attempts: 0,
          expires_at: expiresAt,
        });
        if (!error) break;
        if (error.code === "23505" && attempt < 2) {
          code = pairingCrypto.generatePairingCode();
          continue;
        }
        throw new Error(`Création de la demande d'appairage impossible : ${error.message}`);
      }
      return {
        sessionId,
        code: pairingCrypto.formatPairingCode(code),
        qrPayload: pairingCrypto.formatPairingQr({
          sessionId,
          code,
          publicKeyB64: keyPair.publicKeyB64,
        }),
        fingerprint: await pairingCrypto.pairingFingerprint(keyPair.publicKeyB64),
        expiresAt,
        deviceLabel,
        privateKey: keyPair.privateKey,
        publicKeyB64: keyPair.publicKeyB64,
      };
    },

    async pollPairing(request) {
      const row = await fetchRowById(request.sessionId);
      // Ligne disparue (réclamée puis supprimée, ou nettoyée) : rien à attendre.
      if (!row) return "expired";
      if (row.status === "claimed") return "claimed";
      if (isExpired(row)) return "expired";
      return row.status;
    },

    async claimPairing(request) {
      const row = await fetchRowById(request.sessionId);
      if (!row) {
        throw new PairingClientError(
          "already-used",
          "Cette demande d'appairage n'existe plus (déjà réclamée ou expirée). " +
            "Générez un nouveau code.",
        );
      }
      if (row.status === "claimed") {
        throw new PairingClientError(
          "already-used",
          "Ce code a déjà été utilisé. Générez un nouveau code sur le nouvel appareil.",
        );
      }
      if (isExpired(row)) {
        throw new PairingClientError(
          "expired",
          "Ce code a expiré (5 minutes) avant la fin de l'appairage. Générez-en un nouveau.",
        );
      }
      if (row.status !== "approved" || !row.encrypted_payload) {
        throw new PairingClientError(
          "not-approved",
          "Cette demande n'a pas encore été approuvée sur un appareil déverrouillé.",
        );
      }
      // Déchiffrer avant de marquer `claimed` : un payload illisible ne doit
      // pas consommer la session.
      const rawDataKey = await pairingCrypto.openPairingPayload({
        privateKey: request.privateKey,
        peerPublicKeyB64: row.public_key,
        payload: row.encrypted_payload,
        sessionId: request.sessionId,
        userId,
      });
      const { data, error } = await supabase
        .from("pairing_sessions")
        .update({ status: "claimed", encrypted_payload: null })
        .eq("id", request.sessionId)
        .eq("user_id", userId)
        .eq("status", "approved")
        .select("id");
      if (error || data?.length !== 1) {
        rawDataKey.fill(0);
        throw new PairingClientError(
          "already-used",
          "Cette demande vient d'être réclamée ailleurs. Générez un nouveau code si besoin.",
        );
      }
      // Nettoyage : la ligne réclamée n'a plus d'usage. Best effort — le
      // payload est déjà effacé, un échec ici n'invalide pas l'appairage.
      await supabase
        .from("pairing_sessions")
        .delete()
        .eq("id", request.sessionId)
        .eq("user_id", userId)
        .eq("status", "claimed")
        .then(
          () => undefined,
          () => undefined,
        );
      return rawDataKey;
    },

    async cancelPairing(request) {
      const { data, error } = await supabase
        .from("pairing_sessions")
        .delete()
        .eq("id", request.sessionId)
        .eq("user_id", userId)
        .eq("status", "pending")
        .select("id");
      if (error) throw new Error(`Annulation de l'appairage impossible : ${error.message}`);
      return data?.length === 1;
    },

    async lookupPairing(codeOrQr) {
      const input = codeOrQr.trim();
      let row: PairingSessionRow | null;
      if (input.startsWith("dayali-pair:")) {
        let qr: ReturnType<PairingCrypto["parsePairingQr"]>;
        try {
          qr = pairingCrypto.parsePairingQr(input);
        } catch (caught) {
          throw new PairingClientError(
            "invalid-code",
            caught instanceof PairingCryptoError ? caught.message : "QR d'appairage invalide.",
          );
        }
        row = await fetchRowById(qr.sessionId);
        if (!row) {
          throw new PairingClientError(
            "not-found",
            "Demande d'appairage introuvable : elle a peut-être expiré ou déjà été utilisée.",
          );
        }
        assertPending(row);
        // Le QR engage la clé publique et le code : toute divergence avec le
        // serveur est une substitution possible, refusée avant confirmation.
        const codeHash = await pairingCrypto.pairingCodeHash(qr.code);
        if (row.public_key !== qr.publicKeyB64 || row.code_hash !== codeHash) {
          // Code faux présenté contre cette session : compté, puis refusé.
          await recordFailedAttempt(row);
          throw new PairingClientError(
            "refused",
            "La demande reçue ne correspond pas au QR scanné. Appairage refusé par sécurité.",
          );
        }
      } else {
        let codeHash: string;
        try {
          codeHash = await pairingCrypto.pairingCodeHash(pairingCrypto.normalizePairingCode(input));
        } catch (caught) {
          throw new PairingClientError(
            "invalid-code",
            caught instanceof PairingCryptoError
              ? caught.message
              : "Code d'appairage invalide : 8 caractères attendus.",
          );
        }
        const { data, error } = await supabase
          .from("pairing_sessions")
          .select("*")
          .eq("user_id", userId)
          .eq("code_hash", codeHash)
          .maybeSingle();
        if (error) {
          throw new Error(`Recherche de la demande d'appairage impossible : ${error.message}`);
        }
        row = (data as PairingSessionRow | null) ?? null;
        if (!row) {
          throw new PairingClientError(
            "not-found",
            "Aucune demande ne correspond à ce code : vérifiez la saisie, " +
              "ou le code a expiré (5 minutes).",
          );
        }
        assertPending(row);
      }
      return {
        sessionId: row.id,
        deviceLabel: row.device_label ?? "Appareil inconnu",
        fingerprint: await pairingCrypto.pairingFingerprint(row.public_key),
        expiresAt: row.expires_at,
        publicKeyB64: row.public_key,
      };
    },

    async approvePairing({ lookup, rawDataKey }) {
      // Relire la session au moment d'approuver : entre la confirmation et
      // l'envoi, elle a pu expirer, être approuvée ailleurs, ou sa clé
      // publique a pu changer.
      const row = await fetchRowById(lookup.sessionId);
      if (!row) {
        throw new PairingClientError(
          "not-found",
          "Demande d'appairage introuvable : elle a peut-être expiré ou déjà été utilisée.",
        );
      }
      assertPending(row);
      if (row.public_key !== lookup.publicKeyB64) {
        throw new PairingClientError(
          "refused",
          "La clé de l'appareil demandeur a changé depuis la confirmation. " +
            "Appairage refusé par sécurité.",
        );
      }
      const sealed = await pairingCrypto.sealDataKeyForPairing({
        dataKeyRaw: rawDataKey,
        peerPublicKeyB64: row.public_key,
        sessionId: row.id,
        userId,
      });
      const { data, error } = await supabase
        .from("pairing_sessions")
        .update({
          // La colonne bascule sur la clé publique de l'approbateur, dont le
          // demandeur a besoin pour ouvrir le payload (voir en-tête).
          public_key: sealed.publicKeyB64,
          encrypted_payload: sealed.payload,
          status: "approved",
        })
        .eq("id", row.id)
        .eq("user_id", userId)
        .eq("status", "pending")
        .gt("expires_at", now().toISOString())
        .select("id");
      if (error) throw new Error(`Approbation impossible : ${error.message}`);
      if (data?.length !== 1) {
        throw new PairingClientError(
          "already-used",
          "Cette demande vient d'être approuvée ailleurs ou a expiré. Rien n'a été envoyé.",
        );
      }
    },
  };
}
