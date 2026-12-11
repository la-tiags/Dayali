import { describe, expect, it } from "vitest";
import {
  formatPairingCode,
  formatPairingQr,
  generatePairingCode,
  generatePairingKeyPair,
  normalizePairingCode,
  openPairingPayload,
  PairingError,
  pairingCodeHash,
  pairingFingerprint,
  parsePairingQr,
  sealDataKeyForPairing,
} from "./pairing-crypto";

const SESSION_ID = "3f6b2a90-4c1d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const USER_ID = "7a8b9c0d-1e2f-43a4-b5c6-d7e8f90a1b2c";
const OTHER_USER_ID = "11111111-2222-4333-8444-555555555555";

function dataKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

describe("appairage : paire éphémère", () => {
  it("clé privée non extractible, clé publique 65 octets base64url", async () => {
    const pair = await generatePairingKeyPair();
    expect(pair.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("jwk", pair.privateKey)).rejects.toThrow();
    expect(pair.publicKeyB64).toHaveLength(87);
    expect(pair.publicKeyB64).toMatch(/^[A-Za-z0-9_-]{87}$/);
  });
});

describe("appairage : sceller / ouvrir", () => {
  it("aller-retour demandeur ↔ approbateur", async () => {
    const requester = await generatePairingKeyPair();
    const key = dataKey();
    const sealed = await sealDataKeyForPairing({
      dataKeyRaw: key,
      peerPublicKeyB64: requester.publicKeyB64,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(sealed.payload).toMatch(/^p1\.[A-Za-z0-9_-]{80}$/);
    expect(sealed.publicKeyB64).toHaveLength(87);
    const opened = await openPairingPayload({
      privateKey: requester.privateKey,
      peerPublicKeyB64: sealed.publicKeyB64,
      payload: sealed.payload,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(opened).toEqual(key);
  });

  it("mauvais sessionId refusé (salt HKDF + AAD)", async () => {
    const requester = await generatePairingKeyPair();
    const sealed = await sealDataKeyForPairing({
      dataKeyRaw: dataKey(),
      peerPublicKeyB64: requester.publicKeyB64,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    await expect(
      openPairingPayload({
        privateKey: requester.privateKey,
        peerPublicKeyB64: sealed.publicKeyB64,
        payload: sealed.payload,
        sessionId: OTHER_SESSION_ID,
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(PairingError);
  });

  it("mauvais userId refusé (AAD)", async () => {
    const requester = await generatePairingKeyPair();
    const sealed = await sealDataKeyForPairing({
      dataKeyRaw: dataKey(),
      peerPublicKeyB64: requester.publicKeyB64,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    await expect(
      openPairingPayload({
        privateKey: requester.privateKey,
        peerPublicKeyB64: sealed.publicKeyB64,
        payload: sealed.payload,
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
      }),
    ).rejects.toBeInstanceOf(PairingError);
  });

  it("payload altéré refusé, formats invalides refusés", async () => {
    const requester = await generatePairingKeyPair();
    const sealed = await sealDataKeyForPairing({
      dataKeyRaw: dataKey(),
      peerPublicKeyB64: requester.publicKeyB64,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    // Un caractère du corps modifié (en gardant un base64url canonique :
    // on touche un caractère du milieu, pas le dernier).
    const body = sealed.payload.slice(3);
    const flipped = body[10] === "A" ? "B" : "A";
    const tampered = `p1.${body.slice(0, 10)}${flipped}${body.slice(11)}`;
    const base = {
      privateKey: requester.privateKey,
      peerPublicKeyB64: sealed.publicKeyB64,
      sessionId: SESSION_ID,
      userId: USER_ID,
    };
    await expect(openPairingPayload({ ...base, payload: tampered })).rejects.toBeInstanceOf(
      PairingError,
    );
    await expect(
      openPairingPayload({ ...base, payload: sealed.payload.slice(3) }),
    ).rejects.toBeInstanceOf(PairingError);
    await expect(openPairingPayload({ ...base, payload: "p1.AAAA" })).rejects.toBeInstanceOf(
      PairingError,
    );
    await expect(
      openPairingPayload({ ...base, payload: `${sealed.payload}=` }),
    ).rejects.toBeInstanceOf(PairingError);
  });

  it("autre appareil (autre clé privée) ne peut pas ouvrir", async () => {
    const requester = await generatePairingKeyPair();
    const stranger = await generatePairingKeyPair();
    const sealed = await sealDataKeyForPairing({
      dataKeyRaw: dataKey(),
      peerPublicKeyB64: requester.publicKeyB64,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    await expect(
      openPairingPayload({
        privateKey: stranger.privateKey,
        peerPublicKeyB64: sealed.publicKeyB64,
        payload: sealed.payload,
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(PairingError);
  });

  it("entrées invalides refusées avant tout chiffrement", async () => {
    const requester = await generatePairingKeyPair();
    await expect(
      sealDataKeyForPairing({
        dataKeyRaw: new Uint8Array(31),
        peerPublicKeyB64: requester.publicKeyB64,
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(PairingError);
    await expect(
      sealDataKeyForPairing({
        dataKeyRaw: dataKey(),
        peerPublicKeyB64: "AAAA",
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(PairingError);
    await expect(
      sealDataKeyForPairing({
        dataKeyRaw: dataKey(),
        peerPublicKeyB64: requester.publicKeyB64,
        sessionId: "pas-un-uuid",
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(PairingError);
    await expect(
      sealDataKeyForPairing({
        dataKeyRaw: dataKey(),
        peerPublicKeyB64: requester.publicKeyB64,
        sessionId: SESSION_ID,
        userId: USER_ID,
        iv: new Uint8Array(11),
      }),
    ).rejects.toBeInstanceOf(PairingError);
  });
});

describe("appairage : code court", () => {
  it("génération au format XXXX-XXXX, alphabet Crockford", () => {
    for (let i = 0; i < 50; i++) {
      expect(generatePairingCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    }
  });

  it("normalisation : casse, tirets et espaces tolérés", () => {
    expect(normalizePairingCode("7k3m-9qx2")).toBe("7K3M9QX2");
    expect(normalizePairingCode(" 7K3M 9QX2 ")).toBe("7K3M9QX2");
    expect(formatPairingCode("7k3m9qx2")).toBe("7K3M-9QX2");
  });

  it("codes invalides refusés (longueur, lettres exclues I/L/O/U)", () => {
    for (const bad of ["7K3M9QX", "7K3M9QX22", "7K3M9QXU", "7K3M9QXO", "ILOU1234", ""]) {
      expect(() => normalizePairingCode(bad)).toThrow(PairingError);
    }
  });

  it("hash : hex minuscule de 64 caractères, insensible à la forme saisie", async () => {
    const hash = await pairingCodeHash("7K3M-9QX2");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await pairingCodeHash("7k3m9qx2")).toBe(hash);
    expect(await pairingCodeHash("7K3M-9QX3")).not.toBe(hash);
  });
});

describe("appairage : empreinte et QR", () => {
  it("empreinte XXXX-XXXX stable, différente par clé", async () => {
    const a = await generatePairingKeyPair();
    const b = await generatePairingKeyPair();
    const fingerprint = await pairingFingerprint(a.publicKeyB64);
    expect(fingerprint).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(await pairingFingerprint(a.publicKeyB64)).toBe(fingerprint);
    expect(await pairingFingerprint(b.publicKeyB64)).not.toBe(fingerprint);
    await expect(pairingFingerprint("AAAA")).rejects.toBeInstanceOf(PairingError);
  });

  it("aller-retour QR", async () => {
    const requester = await generatePairingKeyPair();
    const text = formatPairingQr({
      sessionId: SESSION_ID,
      code: "7k3m-9qx2",
      publicKeyB64: requester.publicKeyB64,
    });
    expect(text).toBe(`dayali-pair:v1:${SESSION_ID}:7K3M9QX2:${requester.publicKeyB64}`);
    expect(parsePairingQr(text)).toEqual({
      sessionId: SESSION_ID,
      code: "7K3M9QX2",
      publicKeyB64: requester.publicKeyB64,
    });
  });

  it("QR invalides refusés strictement", async () => {
    const requester = await generatePairingKeyPair();
    const good = formatPairingQr({
      sessionId: SESSION_ID,
      code: "7K3M9QX2",
      publicKeyB64: requester.publicKeyB64,
    });
    const bad = [
      good.replace("dayali-pair:v1", "dayali-pair:v2"),
      good.replace("dayali-pair", "autre-protocole"),
      good.replace(SESSION_ID, "pas-un-uuid"),
      good.replace("7K3M9QX2", "7k3m9qx2"), // code non normalisé dans le QR
      good.replace("7K3M9QX2", "7K3M-9QX2"),
      good.replace(requester.publicKeyB64, "AAAA"),
      `${good}:extra`,
      "dayali-pair:v1",
      "",
    ];
    for (const text of bad) {
      expect(() => parsePairingQr(text), text).toThrow(PairingError);
    }
  });
});
