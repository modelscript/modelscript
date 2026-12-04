// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, describe, it } from "node:test";
import request from "supertest";
import {
  JWT_SECRET,
  SESSION_JWT_AUDIENCE,
  SESSION_JWT_ISSUER,
  SESSION_JWT_PURPOSE,
  getAllowedSessionJwtAlgorithms,
  getSessionJwtAlgorithm,
  optionalAuth,
  requireAuth,
  setAuthDatabase,
  signSessionJwt,
} from "../src/middleware/auth-middleware.js";
import {
  FactoryProvisioningService,
  generateDeviceKemKeyPair,
} from "../src/services/security/factory-provisioning-service.js";

describe("PQC Factory Provisioning (ML-DSA-65 / ML-KEM-768) & CNSA 2.0 JWT", () => {
  const originalJwtAlg = process.env["MSX_JWT_ALGORITHM"];
  const originalCnsa2 = process.env["MSX_CNSA_2_MODE"];

  afterEach(() => {
    if (originalJwtAlg === undefined) {
      delete process.env["MSX_JWT_ALGORITHM"];
    } else {
      process.env["MSX_JWT_ALGORITHM"] = originalJwtAlg;
    }
    if (originalCnsa2 === undefined) {
      delete process.env["MSX_CNSA_2_MODE"];
    } else {
      process.env["MSX_CNSA_2_MODE"] = originalCnsa2;
    }
  });

  it("signs device certificates with ML-DSA-65 by default and verifies with crypto.verify", () => {
    const prov = new FactoryProvisioningService();
    const batch = prov.createBatch({
      sku: "ECU-PQC-01",
      cmPartnerId: "OEM-FAB-01",
      authorizedQuota: 5,
      firmwareHash: "a".repeat(64),
    });

    const rootKeyObj = crypto.createPublicKey(batch.rootPublicKey);
    assert.equal(rootKeyObj.asymmetricKeyType, "ml-dsa-65");

    const deviceSignKeys = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const res = prov.provisionDevice({
      batchId: batch.batchId,
      ateFixtureId: "ATE-PQC-1",
      devicePublicKey: deviceSignKeys.publicKey,
      deviceUid: "UID-MLDSA-0001",
    });

    const cert = JSON.parse(res.deviceCertificate) as {
      payload: string;
      signature: string;
      signatureAlgorithm: string;
      rootPublicKey: string;
    };

    assert.equal(cert.signatureAlgorithm, "ml-dsa-65");
    assert.equal(cert.rootPublicKey, batch.rootPublicKey);

    const isValid = crypto.verify(
      null,
      Buffer.from(cert.payload),
      cert.rootPublicKey,
      Buffer.from(cert.signature, "base64"),
    );
    assert.equal(isValid, true);

    const tamperedValid = crypto.verify(
      null,
      Buffer.from(`${cert.payload} `),
      cert.rootPublicKey,
      Buffer.from(cert.signature, "base64"),
    );
    assert.equal(tamperedValid, false);
  });

  it("supports ML-KEM-768 personalization blob wrapping, roundtrip decryption, and rejects tampering or wrong deviceId", () => {
    const prov = new FactoryProvisioningService({ rootAlgorithm: "ml-dsa-87" });
    const batch = prov.createBatch({
      sku: "GATEWAY-KEM-01",
      cmPartnerId: "OEM-FAB-02",
      authorizedQuota: 5,
      firmwareHash: "b".repeat(64),
    });

    const deviceSignKeys = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const deviceKemKeys = generateDeviceKemKeyPair("ml-kem-768");

    const res = prov.provisionDevice({
      batchId: batch.batchId,
      ateFixtureId: "ATE-KEM-1",
      devicePublicKey: deviceSignKeys.publicKey,
      deviceUid: "UID-MLKEM-0001",
      deviceKemPublicKey: deviceKemKeys.publicKey,
    });

    const cert = JSON.parse(res.deviceCertificate) as { signatureAlgorithm: string };
    assert.equal(cert.signatureAlgorithm, "ml-dsa-87");

    const blob = JSON.parse(res.encryptedPersonalizationBlob) as {
      alg: string;
      kemCiphertext: string;
      iv: string;
      ciphertext: string;
      tag: string;
      wrappedKey?: unknown;
    };

    assert.equal(blob.alg, "ml-kem-768+hkdf-sha384+aes-256-gcm");
    assert.equal("wrappedKey" in blob, false);
    assert.ok(typeof blob.kemCiphertext === "string" && blob.kemCiphertext.length > 0);

    const decryptedJson = FactoryProvisioningService.decryptPersonalizationBlob(
      res.encryptedPersonalizationBlob,
      deviceKemKeys.privateKey,
      res.deviceId,
    );
    const decrypted = JSON.parse(decryptedJson) as {
      provisioningToken: string;
      fleetEndpoint: string;
    };
    assert.ok(decrypted.provisioningToken.length === 32);
    assert.equal(decrypted.fleetEndpoint, "https://modelscript.net/telemetry");

    // Wrong deviceId must fail HKDF key derivation / GCM auth
    assert.throws(() => {
      FactoryProvisioningService.decryptPersonalizationBlob(
        res.encryptedPersonalizationBlob,
        deviceKemKeys.privateKey,
        "dev_wrong_device_id",
      );
    });

    // Tampered AES-GCM ciphertext must fail auth tag verification
    const tamperedCipherBytes = Buffer.from(blob.ciphertext, "base64");
    tamperedCipherBytes[0] = (tamperedCipherBytes[0] ?? 0) ^ 0xff;
    const tamperedBlob = JSON.stringify({
      ...blob,
      ciphertext: tamperedCipherBytes.toString("base64"),
    });
    assert.throws(() => {
      FactoryProvisioningService.decryptPersonalizationBlob(tamperedBlob, deviceKemKeys.privateKey, res.deviceId);
    });

    // Tampered ML-KEM ciphertext must produce wrong shared secret and fail GCM auth
    const tamperedKemBytes = Buffer.from(blob.kemCiphertext, "base64");
    tamperedKemBytes[0] = (tamperedKemBytes[0] ?? 0) ^ 0xff;
    const tamperedKemBlob = JSON.stringify({
      ...blob,
      kemCiphertext: tamperedKemBytes.toString("base64"),
    });
    assert.throws(() => {
      FactoryProvisioningService.decryptPersonalizationBlob(tamperedKemBlob, deviceKemKeys.privateKey, res.deviceId);
    });
  });

  it("signs and verifies session JWTs with HS384 and HS512, and enforces CNSA 2.0 mode", async () => {
    setAuthDatabase(null as unknown as Parameters<typeof setAuthDatabase>[0]);

    const app = express();
    app.get("/protected", requireAuth, (req, res) => {
      res.json({ user: req.user });
    });
    app.get("/optional", optionalAuth, (req, res) => {
      res.json({ user: req.user ?? null });
    });

    const sampleUser = {
      id: 42,
      username: "pqc_user",
      email: "pqc@modelscript.test",
      role: "user",
      accountType: "user",
    };

    // Default mode: HS256
    delete process.env["MSX_CNSA_2_MODE"];
    delete process.env["MSX_JWT_ALGORITHM"];
    assert.equal(getSessionJwtAlgorithm(), "HS256");
    assert.deepEqual(getAllowedSessionJwtAlgorithms(), ["HS256", "HS384", "HS512"]);

    // MSX_JWT_ALGORITHM=HS384
    process.env["MSX_JWT_ALGORITHM"] = "HS384";
    assert.equal(getSessionJwtAlgorithm(), "HS384");
    const hs384Token = signSessionJwt(sampleUser, "1h");
    const hs384Header = jwt.decode(hs384Token, { complete: true })?.header;
    assert.equal(hs384Header?.alg, "HS384");
    const verified384 = jwt.verify(hs384Token, JWT_SECRET, {
      algorithms: getAllowedSessionJwtAlgorithms(),
    }) as { id: number; purpose: string };
    assert.equal(verified384.id, 42);
    assert.equal(verified384.purpose, SESSION_JWT_PURPOSE);

    const res384 = await request(app).get("/protected").set("Authorization", `Bearer ${hs384Token}`);
    assert.equal(res384.status, 200);
    assert.equal(res384.body.user.id, 42);

    // MSX_JWT_ALGORITHM=HS512
    process.env["MSX_JWT_ALGORITHM"] = "HS512";
    assert.equal(getSessionJwtAlgorithm(), "HS512");
    const hs512Token = signSessionJwt(sampleUser, "1h");
    const hs512Header = jwt.decode(hs512Token, { complete: true })?.header;
    assert.equal(hs512Header?.alg, "HS512");

    const res512 = await request(app).get("/protected").set("Authorization", `Bearer ${hs512Token}`);
    assert.equal(res512.status, 200);
    assert.equal(res512.body.user.id, 42);

    // CNSA 2.0 mode: defaults signing to HS384, restricts verify to [HS384, HS512], rejects HS256
    delete process.env["MSX_JWT_ALGORITHM"];
    process.env["MSX_CNSA_2_MODE"] = "true";
    assert.equal(getSessionJwtAlgorithm(), "HS384");
    assert.deepEqual(getAllowedSessionJwtAlgorithms(), ["HS384", "HS512"]);

    const cnsaToken = signSessionJwt(sampleUser, "1h");
    const cnsaHeader = jwt.decode(cnsaToken, { complete: true })?.header;
    assert.equal(cnsaHeader?.alg, "HS384");

    const resCnsa = await request(app).get("/protected").set("Authorization", `Bearer ${cnsaToken}`);
    assert.equal(resCnsa.status, 200);
    assert.equal(resCnsa.body.user.id, 42);

    const hs256Token = jwt.sign({ ...sampleUser, purpose: SESSION_JWT_PURPOSE }, JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "1h",
      issuer: SESSION_JWT_ISSUER,
      audience: SESSION_JWT_AUDIENCE,
    });

    assert.throws(() => {
      jwt.verify(hs256Token, JWT_SECRET, { algorithms: getAllowedSessionJwtAlgorithms() });
    }, /invalid algorithm/i);

    const rejectedRes = await request(app).get("/protected").set("Authorization", `Bearer ${hs256Token}`);
    assert.equal(rejectedRes.status, 401);

    const optionalRes = await request(app).get("/optional").set("Authorization", `Bearer ${hs256Token}`);
    assert.equal(optionalRes.status, 200);
    assert.equal(optionalRes.body.user, null);
  });
});
