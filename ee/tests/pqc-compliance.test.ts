// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  ALL_ENTERPRISE_FEATURES,
  computeAttestationDigest,
  detectPrivateKeyAlgorithm,
  detectPublicKeyAlgorithm,
  DualCustodySignoffGate,
  generateHybridLicenseKeyPair,
  generateHybridSigningKeyPair,
  generateLicenseKeyPair,
  generateSigningKeyPair,
  isPqcSupported,
  isQuantumSafeAlgorithm,
  signBytes,
  signComplianceAttestation,
  signEnterpriseLicense,
  signHybridBytes,
  verifyBytes,
  verifyComplianceAttestation,
  verifyComplianceAttestationChain,
  verifyEnterpriseLicense,
  verifyHybridBytes,
} from "../src/index.js";

describe("Enterprise Post-Quantum Cryptography (PQC) Compliance", () => {
  const nowSec = Math.floor(Date.now() / 1000);

  describe("pqc-signing crypto-agility module", () => {
    it("detects native Node 24 / OpenSSL 3.5+ ML-DSA support", () => {
      assert.equal(isPqcSupported(), true);
      assert.equal(isQuantumSafeAlgorithm("ml-dsa-65"), true);
      assert.equal(isQuantumSafeAlgorithm("ed25519+ml-dsa-65"), true);
      assert.equal(isQuantumSafeAlgorithm("ed25519"), false);
    });

    it("generates, detects, signs, and verifies ml-dsa-44, ml-dsa-65, and ml-dsa-87", () => {
      const payload = Buffer.from("modelscript-pqc-payload-check", "utf8");
      for (const alg of ["ml-dsa-44", "ml-dsa-65", "ml-dsa-87"] as const) {
        const kp = generateSigningKeyPair(alg);
        assert.equal(detectPublicKeyAlgorithm(kp.publicKeyPem), alg);
        assert.equal(detectPrivateKeyAlgorithm(kp.privateKeyPem), alg);

        const sig = signBytes(payload, kp.privateKeyPem);
        assert.equal(verifyBytes(payload, kp.publicKeyPem, sig), true);

        const tampered = Buffer.from(sig);
        tampered[0] = (tampered[0] ?? 0) ^ 0xff;
        assert.equal(verifyBytes(payload, kp.publicKeyPem, tampered), false);
      }
    });

    it("signs and verifies hybrid ed25519+ml-dsa-65 and ed25519+ml-dsa-87, rejecting single-half tampering", () => {
      const payload = Buffer.from("modelscript-hybrid-payload", "utf8");
      for (const alg of ["ed25519+ml-dsa-65", "ed25519+ml-dsa-87"] as const) {
        const hybrid = generateHybridSigningKeyPair(alg);
        const sigs = signHybridBytes(payload, {
          classicalPrivateKeyPem: hybrid.classical.privateKeyPem,
          pqcPrivateKeyPem: hybrid.pqc.privateKeyPem,
        });

        assert.equal(
          verifyHybridBytes(
            payload,
            { classicalPublicKeyPem: hybrid.classical.publicKeyPem, pqcPublicKeyPem: hybrid.pqc.publicKeyPem },
            sigs,
          ),
          true,
        );

        const badClassical = Buffer.from(sigs.classicalSignature);
        badClassical[0] = (badClassical[0] ?? 0) ^ 0xff;
        assert.equal(
          verifyHybridBytes(
            payload,
            { classicalPublicKeyPem: hybrid.classical.publicKeyPem, pqcPublicKeyPem: hybrid.pqc.publicKeyPem },
            { classicalSignature: badClassical, pqcSignature: sigs.pqcSignature },
          ),
          false,
        );

        const badPqc = Buffer.from(sigs.pqcSignature);
        badPqc[0] = (badPqc[0] ?? 0) ^ 0xff;
        assert.equal(
          verifyHybridBytes(
            payload,
            { classicalPublicKeyPem: hybrid.classical.publicKeyPem, pqcPublicKeyPem: hybrid.pqc.publicKeyPem },
            { classicalSignature: sigs.classicalSignature, pqcSignature: badPqc },
          ),
          false,
        );
      }
    });
  });

  describe("Enterprise License Verifier PQC & Hybrid Support", () => {
    it("signs and verifies pure ML-DSA-65 v2 license tokens", () => {
      const kp = generateLicenseKeyPair("ml-dsa-65");
      const token = signEnterpriseLicense(
        {
          sub: "pqc-grid-op",
          org: "Quantum Grid Utility",
          tier: "appliance",
          seats: 50,
          features: ["airgap_compliance", "digital_twins"],
          exp: nowSec + 86400,
        },
        kp.privateKeyPem,
      );

      const res = verifyEnterpriseLicense(token, {
        publicKeyPem: kp.publicKeyPem,
        nowSeconds: nowSec,
        requireQuantumSafe: true,
      });
      assert.equal(res.valid, true);
      assert.equal(res.mode, "licensed");
      assert.equal(res.claims?.v, 2);
      assert.equal(res.claims?.alg, "ml-dsa-65");
      assert.equal(res.algorithm, "ml-dsa-65");
      assert.equal(res.quantumSafe, true);
    });

    it("signs and verifies hybrid ed25519+ml-dsa-65 license tokens and rejects tampering on either half", () => {
      const hybrid = generateHybridLicenseKeyPair("ed25519+ml-dsa-65");
      const token = signEnterpriseLicense(
        {
          sub: "hybrid-aero",
          org: "Hybrid Aerospace",
          tier: "cloud-enterprise",
          seats: 100,
          features: [...ALL_ENTERPRISE_FEATURES],
          exp: nowSec + 86400,
        },
        hybrid.classical.privateKeyPem,
        { pqcPrivateKeyPem: hybrid.pqc.privateKeyPem },
      );

      const okRes = verifyEnterpriseLicense(token, {
        publicKeyPem: hybrid.classical.publicKeyPem,
        pqcPublicKeyPem: hybrid.pqc.publicKeyPem,
        nowSeconds: nowSec,
        requireQuantumSafe: true,
      });
      assert.equal(okRes.valid, true);
      assert.equal(okRes.claims?.v, 2);
      assert.equal(okRes.algorithm, "ed25519+ml-dsa-65");
      assert.equal(okRes.quantumSafe, true);

      const [payloadPart = "", classicalSigPart = "", pqcSigPart = ""] = token.slice("msx_lic_".length).split(".");
      assert.ok(payloadPart && classicalSigPart && pqcSigPart);

      // Tamper classical half
      const tamperedClassicalSig = Buffer.from(classicalSigPart, "base64url");
      tamperedClassicalSig[0] = (tamperedClassicalSig[0] ?? 0) ^ 0xff;
      const badClassicalToken = `msx_lic_${payloadPart}.${tamperedClassicalSig.toString("base64url")}.${pqcSigPart}`;
      assert.equal(
        verifyEnterpriseLicense(badClassicalToken, {
          publicKeyPem: hybrid.classical.publicKeyPem,
          pqcPublicKeyPem: hybrid.pqc.publicKeyPem,
          nowSeconds: nowSec,
        }).valid,
        false,
      );

      // Tamper PQC half
      const tamperedPqcSig = Buffer.from(pqcSigPart, "base64url");
      tamperedPqcSig[0] = (tamperedPqcSig[0] ?? 0) ^ 0xff;
      const badPqcToken = `msx_lic_${payloadPart}.${classicalSigPart}.${tamperedPqcSig.toString("base64url")}`;
      assert.equal(
        verifyEnterpriseLicense(badPqcToken, {
          publicKeyPem: hybrid.classical.publicKeyPem,
          pqcPublicKeyPem: hybrid.pqc.publicKeyPem,
          nowSeconds: nowSec,
        }).valid,
        false,
      );
    });

    it("enforces requireQuantumSafe and rejects algorithm mismatches", () => {
      const edKp = generateLicenseKeyPair("ed25519");
      const v1Token = signEnterpriseLicense(
        {
          sub: "legacy-org",
          org: "Legacy Org",
          tier: "appliance",
          seats: 5,
          features: ["airgap_compliance"],
          exp: nowSec + 3600,
        },
        edKp.privateKeyPem,
      );

      const legacyOk = verifyEnterpriseLicense(v1Token, {
        publicKeyPem: edKp.publicKeyPem,
        nowSeconds: nowSec,
      });
      assert.equal(legacyOk.valid, true);
      assert.equal(legacyOk.quantumSafe, false);

      const pqRequired = verifyEnterpriseLicense(v1Token, {
        publicKeyPem: edKp.publicKeyPem,
        nowSeconds: nowSec,
        requireQuantumSafe: true,
      });
      assert.equal(pqRequired.valid, false);
      assert.equal(pqRequired.mode, "invalid");

      // Algorithm mismatch: sign payload claiming ml-dsa-87 using an ml-dsa-65 key
      const ml65 = generateLicenseKeyPair("ml-dsa-65");
      const forgedPayloadB64 = Buffer.from(
        JSON.stringify({
          v: 2,
          alg: "ml-dsa-87",
          jti: "lic_mismatch",
          sub: "acme",
          org: "Acme",
          tier: "appliance",
          seats: 5,
          features: ["airgap_compliance"],
          iat: nowSec,
          exp: nowSec + 3600,
        }),
        "utf-8",
      ).toString("base64url");
      const sigB64 = signBytes(Buffer.from(forgedPayloadB64, "utf-8"), ml65.privateKeyPem).toString("base64url");
      const mismatchRes = verifyEnterpriseLicense(`msx_lic_${forgedPayloadB64}.${sigB64}`, {
        publicKeyPem: ml65.publicKeyPem,
        nowSeconds: nowSec,
      });
      assert.equal(mismatchRes.valid, false);
      assert.match(mismatchRes.reason ?? "", /mismatch/i);
    });
  });

  describe("DHF Compliance Attestations PQC & CNSA 2.0 Hash Chains", () => {
    const artifactSha256 = crypto.createHash("sha256").update("dhf-bundle-v1").digest("hex");

    it("signs and verifies pure ML-DSA-65 DHF attestations", () => {
      const kp = generateSigningKeyPair("ml-dsa-65");
      const signed = signComplianceAttestation(
        {
          organization: "MedTech Corp",
          standard: "FDA-21-CFR-Part-11",
          workspaceId: "ws-infusion-pump",
          artifactSha256,
        },
        kp.privateKeyPem,
      );

      assert.equal(signed.payload.v, 2);
      assert.equal(signed.algorithm, "ml-dsa-65");
      const verified = verifyComplianceAttestation(signed.bundleToken, kp.publicKeyPem, {
        requireQuantumSafe: true,
      });
      assert.equal(verified.valid, true);
      assert.equal(verified.algorithm, "ml-dsa-65");
      assert.equal(verified.quantumSafe, true);
    });

    it("verifies hybrid Ed25519+ML-DSA-65 SHA-384 CNSA 2.0 attestation chains and enforces requireQuantumSafe", () => {
      const hybrid = generateHybridSigningKeyPair("ed25519+ml-dsa-65");
      const link1 = signComplianceAttestation(
        {
          organization: "Grid Authority",
          standard: "NERC-CIP-002-014",
          workspaceId: "ws-substation-345",
          artifactSha256,
          sequenceNumber: 1,
        },
        hybrid.classical.privateKeyPem,
        { pqcPrivateKeyPem: hybrid.pqc.privateKeyPem, hashAlgorithm: "sha384" },
      );

      assert.equal(link1.payload.hashAlgorithm, "sha384");
      assert.ok(link1.pqcSignatureBase64Url);
      const digest1 = computeAttestationDigest(link1.payload);
      assert.equal(digest1.length, 96); // SHA-384 hex length

      const link2 = signComplianceAttestation(
        {
          organization: "Grid Authority",
          standard: "NERC-CIP-002-014",
          workspaceId: "ws-substation-345",
          artifactSha256,
          sequenceNumber: 2,
          previousAttestationHash: digest1,
        },
        hybrid.classical.privateKeyPem,
        { pqcPrivateKeyPem: hybrid.pqc.privateKeyPem, hashAlgorithm: "sha384" },
      );

      const chainRes = verifyComplianceAttestationChain(
        [link1.bundleToken, link2.bundleToken],
        hybrid.classical.publicKeyPem,
        { pqcPublicKeyPem: hybrid.pqc.publicKeyPem, requireQuantumSafe: true },
      );
      assert.equal(chainRes.valid, true);
      assert.equal(chainRes.chainLength, 2);

      // Classical-only Ed25519 fails when requireQuantumSafe is true
      const edKp = generateSigningKeyPair("ed25519");
      const legacyAtt = signComplianceAttestation(
        {
          organization: "Legacy Med",
          standard: "ISO-13485-DHF",
          workspaceId: "ws-legacy",
          artifactSha256,
        },
        edKp.privateKeyPem,
      );
      assert.equal(verifyComplianceAttestation(legacyAtt.bundleToken, edKp.publicKeyPem).valid, true);
      assert.equal(
        verifyComplianceAttestation(legacyAtt.bundleToken, edKp.publicKeyPem, { requireQuantumSafe: true }).valid,
        false,
      );
    });
  });

  describe("SCADA Dual-Custody Governance PQC Signoff", () => {
    const digest = crypto.createHash("sha256").update("OPEN_BREAKER_500KV_B12").digest("hex");

    it("verifies pure ML-DSA-65 dual-custody signoff", () => {
      const op1 = generateSigningKeyPair("ml-dsa-65");
      const op2 = generateSigningKeyPair("ml-dsa-65");

      const sig1 = DualCustodySignoffGate.signPayload(digest, op1.privateKeyPem);
      const sig2 = DualCustodySignoffGate.signPayload(digest, op2.privateKeyPem);

      const res = DualCustodySignoffGate.verifyDualCustody(
        digest,
        [
          { operatorId: "op-alice", publicKeyPem: op1.publicKeyPem, signatureHex: sig1, signedAtMs: 1000 },
          { operatorId: "op-bob", publicKeyPem: op2.publicKeyPem, signatureHex: sig2, signedAtMs: 1005 },
        ],
        { requireQuantumSafe: true },
      );
      assert.equal(res.approved, true);
      assert.equal(res.quantumSafe, true);
      assert.deepEqual(res.operatorIds, ["op-alice", "op-bob"]);
    });

    it("verifies hybrid dual-custody signoff, rejects tampered PQC half, and enforces requireQuantumSafe", () => {
      const h1 = generateHybridSigningKeyPair("ed25519+ml-dsa-65");
      const h2 = generateHybridSigningKeyPair("ed25519+ml-dsa-65");

      const s1 = DualCustodySignoffGate.signHybridPayload(digest, h1.classical.privateKeyPem, h1.pqc.privateKeyPem);
      const s2 = DualCustodySignoffGate.signHybridPayload(digest, h2.classical.privateKeyPem, h2.pqc.privateKeyPem);

      const okRes = DualCustodySignoffGate.verifyDualCustody(
        digest,
        [
          {
            operatorId: "op1",
            publicKeyPem: h1.classical.publicKeyPem,
            signatureHex: s1.signatureHex,
            pqcPublicKeyPem: h1.pqc.publicKeyPem,
            pqcSignatureHex: s1.pqcSignatureHex,
            signedAtMs: 2000,
          },
          {
            operatorId: "op2",
            publicKeyPem: h2.classical.publicKeyPem,
            signatureHex: s2.signatureHex,
            pqcPublicKeyPem: h2.pqc.publicKeyPem,
            pqcSignatureHex: s2.pqcSignatureHex,
            signedAtMs: 2005,
          },
        ],
        { requireQuantumSafe: true },
      );
      assert.equal(okRes.approved, true);
      assert.equal(okRes.quantumSafe, true);

      // Tamper PQC signature half of operator 2
      const badPqcHex = (s2.pqcSignatureHex.startsWith("ff") ? "00" : "ff") + s2.pqcSignatureHex.slice(2);
      const tamperedRes = DualCustodySignoffGate.verifyDualCustody(digest, [
        {
          operatorId: "op1",
          publicKeyPem: h1.classical.publicKeyPem,
          signatureHex: s1.signatureHex,
          pqcPublicKeyPem: h1.pqc.publicKeyPem,
          pqcSignatureHex: s1.pqcSignatureHex,
          signedAtMs: 2000,
        },
        {
          operatorId: "op2",
          publicKeyPem: h2.classical.publicKeyPem,
          signatureHex: s2.signatureHex,
          pqcPublicKeyPem: h2.pqc.publicKeyPem,
          pqcSignatureHex: badPqcHex,
          signedAtMs: 2005,
        },
      ]);
      assert.equal(tamperedRes.approved, false);

      // Classical-only Ed25519 operators rejected when requireQuantumSafe is true
      const ed1 = generateSigningKeyPair("ed25519");
      const ed2 = generateSigningKeyPair("ed25519");
      const edSig1 = DualCustodySignoffGate.signPayload(digest, ed1.privateKeyPem);
      const edSig2 = DualCustodySignoffGate.signPayload(digest, ed2.privateKeyPem);
      const edOnlyDenied = DualCustodySignoffGate.verifyDualCustody(
        digest,
        [
          { operatorId: "ed1", publicKeyPem: ed1.publicKeyPem, signatureHex: edSig1, signedAtMs: 3000 },
          { operatorId: "ed2", publicKeyPem: ed2.publicKeyPem, signatureHex: edSig2, signedAtMs: 3005 },
        ],
        { requireQuantumSafe: true },
      );
      assert.equal(edOnlyDenied.approved, false);
      assert.equal(edOnlyDenied.quantumSafe, false);
    });
  });
});
