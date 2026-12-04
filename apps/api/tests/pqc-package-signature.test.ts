// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { RlvrCertificateSigner } from "../src/services/rlvr-store.js";
import { verifyPackageReleaseSignature } from "../src/util/package-signature.js";

test("PQC Package Signature Verification (ML-DSA-65 / Ed25519)", async (t) => {
  await t.test("verifies ML-DSA-65 SPKI PEM signature and reports quantumSafe: true", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ml-dsa-65");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const payload = Buffer.from("package PqcTest\n  Real x = 1.0;\nend PqcTest;\n", "utf8");
    const contentHash = `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
    const signature = crypto.sign(null, Buffer.from(contentHash, "utf8"), privateKey).toString("base64");

    const result = verifyPackageReleaseSignature({
      contentHash,
      signature,
      explicitPublicKey: publicKeyPem,
      packageName: "@test/PqcTest",
      packageVersion: "1.0.0",
    });

    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.algorithm, "ml-dsa-65");
    assert.strictEqual(result.quantumSafe, true);
  });

  await t.test("rejects tampered ML-DSA-65 signature", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ml-dsa-65");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const payload = Buffer.from("package PqcTamper\nend PqcTamper;\n", "utf8");
    const contentHash = `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
    const sigBuf = crypto.sign(null, Buffer.from(contentHash, "utf8"), privateKey);

    // Flip a byte in the ML-DSA-65 signature
    const tamperedBuf = Buffer.from(sigBuf);
    const firstByte = tamperedBuf.at(0) ?? 0;
    tamperedBuf.writeUInt8(firstByte ^ 0xff, 0);
    const tamperedSig = tamperedBuf.toString("base64");

    const tamperedResult = verifyPackageReleaseSignature({
      contentHash,
      signature: tamperedSig,
      explicitPublicKey: publicKeyPem,
    });

    assert.strictEqual(tamperedResult.valid, false);
    assert.strictEqual(tamperedResult.algorithm, undefined);
    assert.strictEqual(tamperedResult.quantumSafe, undefined);

    // Also reject valid signature against tampered contentHash
    const wrongHash = `sha256:${"0".repeat(64)}`;
    const wrongHashResult = verifyPackageReleaseSignature({
      contentHash: wrongHash,
      signature: sigBuf.toString("base64"),
      explicitPublicKey: publicKeyPem,
    });
    assert.strictEqual(wrongHashResult.valid, false);
  });

  await t.test("verifies Ed25519 SPKI PEM signature with quantumSafe: false", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const contentHash = `sha256:${"a".repeat(64)}`;
    const signature = crypto.sign(null, Buffer.from(contentHash, "utf8"), privateKey).toString("base64");

    const result = verifyPackageReleaseSignature({
      contentHash,
      signature,
      explicitPublicKey: publicKeyPem,
    });

    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.algorithm, "ed25519");
    assert.strictEqual(result.quantumSafe, false);
  });

  await t.test("RlvrCertificateSigner supports MSX_RLVR_SIGNING_ALGORITHM=ml-dsa-65", () => {
    const prevAlg = process.env["MSX_RLVR_SIGNING_ALGORITHM"];
    process.env["MSX_RLVR_SIGNING_ALGORITHM"] = "ml-dsa-65";
    try {
      const signer = new RlvrCertificateSigner();
      assert.strictEqual(signer.signingAlgorithm, "ml-dsa-65");
      assert.strictEqual(crypto.createPublicKey(signer.publicKeyPem).asymmetricKeyType, "ml-dsa-65");
      const payloadData = {
        certificateId: "cert_pqc_1",
        verdictSha256: "b".repeat(64),
        manifestSha256: "c".repeat(64),
        envId: "modelscript/pqc-env",
        modelId: "test-model",
        seed: 42,
        reward: 1.0,
        hardPass: true,
        timestampMs: 1700000000000,
      };
      const sig = signer.signCertificate(payloadData);
      const verified = signer.verifyCertificateSignature(
        {
          certificateId: payloadData.certificateId,
          verdictSha256: payloadData.verdictSha256,
          manifestSha256: payloadData.manifestSha256,
          timestampMs: payloadData.timestampMs,
          keyId: sig.keyId,
          algorithm: sig.algorithm,
          signatureBase64: sig.signatureBase64,
        },
        payloadData,
        sig.publicKeyPem,
      );
      assert.strictEqual(verified.valid, true);
    } finally {
      if (prevAlg === undefined) delete process.env["MSX_RLVR_SIGNING_ALGORITHM"];
      else process.env["MSX_RLVR_SIGNING_ALGORITHM"] = prevAlg;
    }
  });
});
