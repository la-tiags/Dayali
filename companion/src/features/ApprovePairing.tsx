import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyRecord } from "../lib/crypto";
import { approvePairingFromDevice, type KeyFlowDeps } from "../lib/key-flows";
import type { PairingLookup } from "../lib/pairing-client";

/** BarcodeDetector n'est pas encore dans les types DOM de TypeScript. */
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>>;
}
type BarcodeDetectorConstructor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

/**
 * Approbation d'un nouvel appareil depuis un appareil déverrouillé : scan du
 * QR (BarcodeDetector si disponible, sinon jsQR sur le flux vidéo), sinon
 * saisie du code court. L'écran de confirmation montre l'appareil demandeur
 * et l'empreinte à comparer avec l'autre écran avant tout envoi ; annuler
 * ne dépose rien. Seule cette approbation explicite envoie la clé,
 * chiffrée pour le nouvel appareil.
 */
export function ApprovePairing({
  deps,
  record,
  onClose,
}: {
  deps: KeyFlowDeps;
  record: KeyRecord;
  onClose: () => void;
}) {
  const codeId = useId();
  const [step, setStep] = useState<"choose" | "confirm" | "done">("choose");
  const [code, setCode] = useState("");
  const [lookup, setLookup] = useState<PairingLookup | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);

  const stopCamera = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => {
      track.stop();
    });
    streamRef.current = null;
    setScanning(false);
  }, []);

  useEffect(() => stopCamera, [stopCamera]);

  const handleLookup = useCallback(
    async (codeOrQr: string) => {
      setError(null);
      setBusy(true);
      try {
        const found = await deps.pairing.lookupPairing(codeOrQr);
        setLookup(found);
        setStep("confirm");
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Demande introuvable.");
      } finally {
        setBusy(false);
      }
    },
    [deps],
  );

  async function startCamera() {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Caméra indisponible sur cet appareil : saisissez le code court ci-dessous.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
    } catch {
      setError("Accès à la caméra refusé ou indisponible : saisissez le code court ci-dessous.");
      return;
    }
    streamRef.current = stream;
    setScanning(true);
    // Laisser le <video> se monter avant de lui attacher le flux.
    window.setTimeout(() => {
      const video = videoRef.current;
      if (!video || streamRef.current !== stream) return;
      video.srcObject = stream;
      void video.play().catch(() => undefined);

      const Detector = (window as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
      const detector = Detector ? new Detector({ formats: ["qr_code"] }) : null;
      const canvas = document.createElement("canvas");
      let detecting = false;
      scanTimerRef.current = window.setInterval(() => {
        if (detecting || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
        detecting = true;
        void (async () => {
          try {
            let text: string | null = null;
            if (detector) {
              const results = await detector.detect(video);
              text = results[0]?.rawValue ?? null;
            } else {
              // Repli jsQR : analyser une image réduite du flux vidéo.
              const scale = Math.min(1, 640 / (video.videoWidth || 640));
              canvas.width = Math.round((video.videoWidth || 640) * scale);
              canvas.height = Math.round((video.videoHeight || 480) * scale);
              const context = canvas.getContext("2d", { willReadFrequently: true });
              if (context) {
                context.drawImage(video, 0, 0, canvas.width, canvas.height);
                const image = context.getImageData(0, 0, canvas.width, canvas.height);
                // Chargé à la demande : seulement si BarcodeDetector absent.
                const { default: jsQR } = await import("jsqr");
                text = jsQR(image.data, image.width, image.height)?.data ?? null;
              }
            }
            if (text) {
              stopCamera();
              await handleLookup(text);
            }
          } catch {
            // Image illisible : on continue de scanner.
          } finally {
            detecting = false;
          }
        })();
      }, 300);
    }, 0);
  }

  async function handleCodeSubmit(event: FormEvent) {
    event.preventDefault();
    stopCamera();
    await handleLookup(code);
  }

  async function handleApprove() {
    if (!lookup) return;
    setError(null);
    setBusy(true);
    try {
      await approvePairingFromDevice(deps, record, lookup);
      setStep("done");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Approbation impossible.");
    } finally {
      setBusy(false);
    }
  }

  function handleCancelConfirmation() {
    // Annuler ne dépose aucun payload : la demande expirera d'elle-même.
    setLookup(null);
    setCode("");
    setError(null);
    setStep("choose");
  }

  return (
    <div
      className="pairing-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="approve-pairing-title"
    >
      <section className="card pairing-overlay-card">
        <h2 id="approve-pairing-title">Appairer un nouvel appareil</h2>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}

        {step === "choose" && (
          <>
            <p>
              Sur le nouvel appareil, affichez la demande d'appairage, puis scannez son QR ici ou
              saisissez son code court. Rien ne sera envoyé avant votre confirmation.
            </p>
            {scanning ? (
              <>
                <video ref={videoRef} className="pairing-video" playsInline muted />
                <button type="button" className="button button-secondary" onClick={stopCamera}>
                  Arrêter la caméra
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button button-secondary"
                disabled={busy}
                onClick={() => void startCamera()}
              >
                Scanner le QR avec la caméra
              </button>
            )}
            <form onSubmit={(event) => void handleCodeSubmit(event)}>
              <label className="field" htmlFor={codeId}>
                <span className="field-label">Ou code court du nouvel appareil</span>
                <input
                  id={codeId}
                  className="input pairing-code-input"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  placeholder="XXXX-XXXX"
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <button className="button button-primary" type="submit" disabled={busy}>
                {busy ? "Recherche…" : "Retrouver la demande"}
              </button>
            </form>
            <p className="switch-line">
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  stopCamera();
                  onClose();
                }}
              >
                Fermer
              </button>
            </p>
          </>
        )}

        {step === "confirm" && lookup && (
          <>
            <p>
              Un appareil demande votre clé de chiffrement. Vérifiez qu'il s'agit bien du vôtre et
              que l'empreinte ci-dessous est <strong>identique</strong> à celle affichée sur le
              nouvel appareil. En cas de doute, annulez : rien ne sera envoyé.
            </p>
            <dl className="pairing-confirm-details">
              <div>
                <dt>Appareil demandeur</dt>
                <dd>{lookup.deviceLabel}</dd>
              </div>
              <div>
                <dt>Empreinte à comparer</dt>
                <dd className="pairing-fingerprint">{lookup.fingerprint}</dd>
              </div>
            </dl>
            <button
              type="button"
              className="button button-primary"
              disabled={busy}
              onClick={() => void handleApprove()}
            >
              {busy ? "Envoi chiffré…" : "Approuver cet appareil"}
            </button>
            <p className="switch-line">
              <button
                type="button"
                className="link-button"
                disabled={busy}
                onClick={handleCancelConfirmation}
              >
                Annuler, ne rien envoyer
              </button>
            </p>
          </>
        )}

        {step === "done" && (
          <>
            <p aria-live="polite">
              Appareil approuvé : la clé lui a été envoyée chiffrée. Il devrait s'ouvrir dans
              quelques secondes.
            </p>
            <button type="button" className="button button-primary" onClick={onClose}>
              Terminer
            </button>
          </>
        )}
      </section>
    </div>
  );
}
