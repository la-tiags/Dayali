import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyRecord } from "../lib/crypto";
import { completePairing, type KeyFlowDeps, type UnlockResult } from "../lib/key-flows";
import type { PairingRequest as PairingRequestData } from "../lib/pairing-client";

/**
 * Nouvel appareil : demande d'appairage. Affiche un QR et un code court à
 * valider sur un appareil déjà déverrouillé, avec l'empreinte à comparer,
 * puis attend l'approbation (interrogation régulière du relais). Le code
 * seul ne donne rien : seule l'approbation dépose la clé, chiffrée pour cet
 * appareil. Repli : phrase de secours.
 */
export function PairingRequest({
  deps,
  record,
  onUnlocked,
  onUseRecovery,
}: {
  deps: KeyFlowDeps;
  record: KeyRecord;
  onUnlocked: (result: UnlockResult) => void;
  onUseRecovery: () => void;
}) {
  const [request, setRequest] = useState<PairingRequestData | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [status, setStatus] = useState("Création de la demande d'appairage…");
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);
  const startedRef = useRef(false);
  const claimingRef = useRef(false);

  const start = useCallback(async () => {
    setError(null);
    setExpired(false);
    setQrDataUrl(null);
    setStatus("Création de la demande d'appairage…");
    try {
      const created = await deps.pairing.startPairing();
      setRequest(created);
      setStatus("En attente d'approbation sur un appareil déjà déverrouillé…");
      try {
        // Chargé à la demande : inutile dans le bundle initial.
        const { default: QRCode } = await import("qrcode");
        setQrDataUrl(await QRCode.toDataURL(created.qrPayload, { width: 264, margin: 2 }));
      } catch {
        // QR illisible à générer : le code court reste utilisable.
        setQrDataUrl(null);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Demande d'appairage impossible.");
      setStatus("");
    }
  }, [deps]);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void start();
  }, [start]);

  // Compte à rebours d'expiration (5 minutes).
  useEffect(() => {
    if (!request || expired) return;
    const tick = () => {
      const remaining = Math.max(
        0,
        Math.round((Date.parse(request.expiresAt) - Date.now()) / 1000),
      );
      setRemainingSeconds(remaining);
      if (remaining === 0) {
        setExpired(true);
        setStatus("Ce code a expiré. Générez-en un nouveau.");
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [request, expired]);

  // Interrogation du relais jusqu'à approbation, puis réclamation.
  useEffect(() => {
    if (!request || expired) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const state = await deps.pairing.pollPairing(request);
        if (cancelled) return;
        if (state === "approved" && !claimingRef.current) {
          claimingRef.current = true;
          setStatus("Approuvé : réception de la clé…");
          try {
            const stored = await completePairing(deps, record, request);
            if (!cancelled) {
              onUnlocked({ ...stored, record, legacyEnvelope: false });
            }
          } catch (caught) {
            claimingRef.current = false;
            if (!cancelled) {
              setError(
                caught instanceof Error ? caught.message : "Réception de la clé impossible.",
              );
              setExpired(true);
            }
          }
        } else if (state === "expired" || state === "claimed") {
          setExpired(true);
          setStatus(
            state === "claimed"
              ? "Ce code a déjà été utilisé. Générez-en un nouveau."
              : "Ce code a expiré. Générez-en un nouveau.",
          );
        }
      } catch {
        // Erreur réseau transitoire : on réessaiera au prochain tour,
        // jusqu'à expiration du code.
        if (!cancelled) setStatus("Connexion interrompue, nouvel essai…");
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [deps, record, request, expired, onUnlocked]);

  async function handleRegenerate() {
    if (request) {
      // Annuler l'ancienne demande encore en attente, sans bloquer si elle
      // vient d'être approuvée ou a expiré entre-temps.
      await deps.pairing.cancelPairing(request).catch(() => false);
    }
    claimingRef.current = false;
    await start();
  }

  const minutes = remainingSeconds !== null ? Math.floor(remainingSeconds / 60) : null;
  const seconds = remainingSeconds !== null ? remainingSeconds % 60 : null;

  return (
    <section className="card" aria-labelledby="pairing-request-title">
      <h2 id="pairing-request-title">Appairer cet appareil</h2>
      <p>
        Vos clés existent déjà, mais pas sur cet appareil. Sur un appareil déjà déverrouillé, ouvrez
        Réglages → Session → « Appairer un nouvel appareil », puis scannez ce QR ou saisissez le
        code. Comparez l'empreinte affichée des deux côtés avant d'approuver.
      </p>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {request && !expired && (
        <>
          {qrDataUrl ? (
            <img
              className="pairing-qr"
              src={qrDataUrl}
              alt="QR code d'appairage à scanner avec un appareil déjà déverrouillé"
              width={264}
              height={264}
            />
          ) : (
            <p>QR indisponible : saisissez le code ci-dessous sur l'autre appareil.</p>
          )}
          <p className="pairing-code">{request.code}</p>
          <p>
            Empreinte à comparer :{" "}
            <strong className="pairing-fingerprint">{request.fingerprint}</strong>
          </p>
          {minutes !== null && seconds !== null && (
            <p aria-live="off">
              Expire dans {minutes} min {String(seconds).padStart(2, "0")} s.
            </p>
          )}
        </>
      )}
      <p aria-live="polite">{status}</p>
      {expired && (
        <button
          type="button"
          className="button button-primary"
          onClick={() => void handleRegenerate()}
        >
          Générer un nouveau code
        </button>
      )}
      <p className="switch-line">
        Aucun appareil déverrouillé sous la main ?{" "}
        <button type="button" className="link-button" onClick={onUseRecovery}>
          Utiliser la phrase de secours
        </button>
      </p>
    </section>
  );
}
