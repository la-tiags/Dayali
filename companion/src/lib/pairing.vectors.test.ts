import { describe, expect, it } from "vitest";
import vectors from "../../test-vectors/pairing-v1.json";
import {
  formatPairingCode,
  formatPairingQr,
  importPairingKeyPairForTest,
  openPairingPayload,
  pairingCodeHash,
  pairingDerivedKeyForTest,
  pairingFingerprint,
  pairingSharedSecretForTest,
  parsePairingQr,
  sealDataKeyForPairing,
} from "./pairing-crypto";

/**
 * Vecteurs de test inter-langages de l'appairage
 * (companion/test-vectors/pairing-v1.json), générés par une implémentation
 * indépendante (companion/scripts/generate-pairing-vectors.mjs,
 * node:crypto). Ce test prouve que la PWA (WebCrypto) reproduit le
 * protocole p1 à l'octet près ; le bureau Rust passe les mêmes vecteurs
 * (src-tauri/crates/dayali-crypto/tests/pairing_vectors.rs).
 */

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const { inputs, expected } = vectors;

async function requesterPair() {
  return importPairingKeyPairForTest(
    hexToBytes(inputs.requesterPrivateKeyHex),
    expected.requesterPublicKeyB64,
  );
}

async function approverPair() {
  return importPairingKeyPairForTest(
    hexToBytes(inputs.approverPrivateKeyHex),
    expected.approverPublicKeyB64,
  );
}

describe("vecteurs pairing-v1 : clés et dérivation", () => {
  it("clés publiques attendues (point non compressé, base64url)", async () => {
    expect((await requesterPair()).publicKeyB64).toBe(expected.requesterPublicKeyB64);
    expect((await approverPair()).publicKeyB64).toBe(expected.approverPublicKeyB64);
  });

  it("secret partagé ECDH exact, des deux côtés", async () => {
    const requester = await requesterPair();
    const approver = await approverPair();
    expect(
      bytesToHex(
        await pairingSharedSecretForTest(approver.privateKey, expected.requesterPublicKeyB64),
      ),
    ).toBe(expected.sharedSecretHex);
    expect(
      bytesToHex(
        await pairingSharedSecretForTest(requester.privateKey, expected.approverPublicKeyB64),
      ),
    ).toBe(expected.sharedSecretHex);
  });

  it("clé HKDF-SHA256 exacte", async () => {
    const approver = await approverPair();
    const derived = await pairingDerivedKeyForTest(
      approver.privateKey,
      expected.requesterPublicKeyB64,
      inputs.sessionId,
    );
    expect(bytesToHex(derived)).toBe(expected.derivedKeyHex);
  });
});

describe("vecteurs pairing-v1 : payload", () => {
  it("scellement déterministe : payload exact à l'octet près", async () => {
    const sealed = await sealDataKeyForPairing({
      dataKeyRaw: hexToBytes(inputs.dataKeyHex),
      peerPublicKeyB64: expected.requesterPublicKeyB64,
      sessionId: inputs.sessionId,
      userId: inputs.userId,
      iv: hexToBytes(inputs.ivHex),
      keyPair: await approverPair(),
    });
    expect(sealed.payload).toBe(expected.payload);
    expect(sealed.publicKeyB64).toBe(expected.approverPublicKeyB64);
  });

  it("ouverture du payload attendu par le demandeur", async () => {
    const requester = await requesterPair();
    const opened = await openPairingPayload({
      privateKey: requester.privateKey,
      peerPublicKeyB64: expected.approverPublicKeyB64,
      payload: expected.payload,
      sessionId: inputs.sessionId,
      userId: inputs.userId,
    });
    expect(bytesToHex(opened)).toBe(inputs.dataKeyHex);
  });
});

describe("vecteurs pairing-v1 : code, empreintes, QR", () => {
  it("code court : affichage et hash exacts", async () => {
    expect(formatPairingCode(inputs.code)).toBe(expected.codeDisplay);
    expect(await pairingCodeHash(inputs.code)).toBe(expected.codeHash);
    expect(await pairingCodeHash(expected.codeDisplay)).toBe(expected.codeHash);
  });

  it("empreintes de confirmation exactes", async () => {
    expect(await pairingFingerprint(expected.requesterPublicKeyB64)).toBe(
      expected.requesterFingerprint,
    );
    expect(await pairingFingerprint(expected.approverPublicKeyB64)).toBe(
      expected.approverFingerprint,
    );
  });

  it("chaîne QR exacte, format et analyse", () => {
    expect(
      formatPairingQr({
        sessionId: inputs.sessionId,
        code: inputs.code,
        publicKeyB64: expected.requesterPublicKeyB64,
      }),
    ).toBe(expected.qr);
    expect(parsePairingQr(expected.qr)).toEqual({
      sessionId: inputs.sessionId,
      code: inputs.code,
      publicKeyB64: expected.requesterPublicKeyB64,
    });
  });
});
