// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  exportCaeToCgnsJson,
  exportCaeToCgnsJsonAsync,
  runLocalCfdStudy,
  runLocalFeaStudy,
} from "../src/cae-local-runner";
import {
  canonicalizeManifestPayload,
  sha256HexAsync,
  sha256HexSync,
  signCaeProvenanceManifest,
  verifyCaeProvenanceSignature,
} from "../src/cae-provenance";
import type { CaeProvenanceManifest } from "../src/CaeSimulationTree";

const SAMPLE_FEA_INP = `*NODE
1, 0.0, 0.0, 0.0
2, 1.0, 0.0, 0.0
3, 0.0, 1.0, 0.0
4, 0.0, 0.0, 1.0
*ELEMENT, TYPE=C3D4, ELSET=EALL
1, 1, 2, 3, 4
*MATERIAL, NAME=Al6061
*ELASTIC
68900.0e6, 0.33
*BOUNDARY
1, 1, 3, 0.0
2, 1, 3, 0.0
3, 1, 3, 0.0
*CLOAD
4, 3, -1000.0`;

const SAMPLE_CFD_CFG = `SOLVER= RANS
MACH_NUMBER= 0.1
REYNOLDS_NUMBER= 100.0`;

describe("@modelscript/cad-viewer CAE Provenance SHA-256 & 21 CFR Part 11 Sign-Off", () => {
  it("sha256HexAsync and sha256HexSync match Node crypto across strings and Uint8Array slices", async () => {
    const inputs = ["", "modelscript-cae-provenance", "αβγ-unicode-test-0123456789"];
    for (const s of inputs) {
      const expected = crypto.createHash("sha256").update(s, "utf8").digest("hex");
      assert.equal(await sha256HexAsync(s), expected);
      assert.equal(sha256HexSync(s), expected);
    }

    const backing = new Uint8Array([99, 10, 20, 30, 40, 88]);
    const slice = backing.subarray(1, 5);
    const expectedSlice = crypto.createHash("sha256").update(slice).digest("hex");
    assert.equal(await sha256HexAsync(slice), expectedSlice);
    assert.equal(sha256HexSync(slice), expectedSlice);
  });

  it("canonicalizeManifestPayload is key-order independent and excludes signature", async () => {
    const m1: CaeProvenanceManifest = {
      solverName: "FeaSolver (Tet4, Static PCG)",
      backend: "wasm-cpu-pcg",
      precision: "mixed-f32-f64",
      validityStatus: "valid",
      assumptions: ["Linear small-strain elasticity", "SI units"],
      residual: 1e-8,
      inputDeckSha256: "a".repeat(64),
      meshSha256: "b".repeat(64),
      meshQuality: { nodeCount: 4, elementCount: 1 },
    };
    const m2: CaeProvenanceManifest = {
      meshQuality: { elementCount: 1, nodeCount: 4 },
      meshSha256: "b".repeat(64),
      inputDeckSha256: "a".repeat(64),
      residual: 1e-8,
      assumptions: ["Linear small-strain elasticity", "SI units"],
      validityStatus: "valid",
      precision: "mixed-f32-f64",
      backend: "wasm-cpu-pcg",
      solverName: "FeaSolver (Tet4, Static PCG)",
      signature: {
        regulation: "21 CFR Part 11",
        signerId: "eng-01",
        signerRole: "Lead Analyst",
        meaning: "approval",
        timestampIso: "2026-12-09T00:00:00.000Z",
        manifestSha256: "c".repeat(64),
        signatureSha256: "d".repeat(64),
        algorithm: "sha256",
      },
    };

    assert.equal(canonicalizeManifestPayload(m1), canonicalizeManifestPayload(m2));
  });

  it("runLocalFeaStudy populates deterministic inputDeckSha256 and meshSha256", async () => {
    const r1 = await runLocalFeaStudy(SAMPLE_FEA_INP, "fea-1", "FEA Run 1");
    const r2 = await runLocalFeaStudy(SAMPLE_FEA_INP, "fea-2", "FEA Run 2");
    const rModified = await runLocalFeaStudy(`${SAMPLE_FEA_INP}\n** comment`, "fea-3", "FEA Run 3");

    const p1 = r1.runEntry.provenance!;
    const p2 = r2.runEntry.provenance!;
    const pMod = rModified.runEntry.provenance!;

    assert.match(p1.inputDeckSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.match(p1.meshSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(p1.inputDeckSha256, p2.inputDeckSha256);
    assert.equal(p1.meshSha256, p2.meshSha256);
    assert.equal(p1.converged, true);

    assert.notEqual(p1.inputDeckSha256, pMod.inputDeckSha256);
    assert.equal(p1.meshSha256, pMod.meshSha256);
  });

  it("runLocalCfdStudy populates deterministic inputDeckSha256 and meshSha256 across LBM and FVM", async () => {
    const lbm1 = await runLocalCfdStudy(SAMPLE_CFD_CFG, "lbm-1", "LBM 1", undefined, {
      steps: 6,
      allowSyntheticCylinder: true,
    });
    const lbm2 = await runLocalCfdStudy(SAMPLE_CFD_CFG, "lbm-2", "LBM 2", undefined, {
      steps: 6,
      allowSyntheticCylinder: true,
    });
    const fvm = await runLocalCfdStudy(SAMPLE_CFD_CFG, "fvm-1", "FVM 1", undefined, {
      solverFamily: "compressible_fvm",
      steps: 4,
    });

    const p1 = lbm1.runEntry.provenance!;
    const p2 = lbm2.runEntry.provenance!;
    const pfvm = fvm.runEntry.provenance!;

    assert.match(p1.inputDeckSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.match(p1.meshSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(p1.inputDeckSha256, p2.inputDeckSha256);
    assert.equal(p1.meshSha256, p2.meshSha256);

    assert.equal(pfvm.inputDeckSha256, p1.inputDeckSha256);
    assert.match(pfvm.meshSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.notEqual(pfvm.meshSha256, p1.meshSha256);
  });

  it("exportCaeToCgnsJson stays synchronous, populates meshSha256/inputDeckSha256, and preserves signed manifests", async () => {
    const syncJson = exportCaeToCgnsJson({
      baseName: "Bracket",
      nodeCoords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
      elements: new Uint32Array([0, 1, 2, 3]),
      inputDeckContent: SAMPLE_FEA_INP,
    });
    assert.equal(typeof syncJson, "string");
    const parsedSync = JSON.parse(syncJson) as { provenance: CaeProvenanceManifest };
    assert.match(parsedSync.provenance.meshSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(parsedSync.provenance.inputDeckSha256, await sha256HexAsync(SAMPLE_FEA_INP));

    const asyncJson = await exportCaeToCgnsJsonAsync({
      baseName: "Bracket",
      nodeCoords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
      elements: new Uint32Array([0, 1, 2, 3]),
      inputDeckContent: SAMPLE_FEA_INP,
    });
    assert.equal(asyncJson, syncJson);
  });

  it("signCaeProvenanceManifest + verifyCaeProvenanceSignature pass on untouched manifest and detect tampering", async () => {
    const fea = await runLocalFeaStudy(SAMPLE_FEA_INP, "fea-sign", "FEA Signed");
    const baseManifest: CaeProvenanceManifest = {
      ...fea.runEntry.provenance!,
      equilibriumResidual: 2.5e-7,
      yPlusSummary: { min: 0.8, max: 2.4, mean: 1.3 },
    };

    const sig = await signCaeProvenanceManifest(
      baseManifest,
      {
        signerId: "user-42",
        signerName: "Ada Lovelace",
        signerRole: "Principal Stress Engineer",
        meaning: "approval",
        organization: "ModelScript Aerospace",
      },
      { timestampIso: "2026-12-09T08:00:00.000Z" },
    );

    const signedManifest: CaeProvenanceManifest = { ...baseManifest, signature: sig };
    const okRes = await verifyCaeProvenanceSignature(signedManifest);
    assert.equal(okRes.valid, true);
    assert.equal(okRes.manifestMatch, true);
    assert.equal(okRes.signatureChainValid, true);

    // Tamper checks across all critical provenance fields
    const tamperedResidual = await verifyCaeProvenanceSignature({ ...baseManifest, residual: 999.0 }, sig);
    assert.equal(tamperedResidual.valid, false);
    assert.equal(tamperedResidual.manifestMatch, false);

    const tamperedStatus = await verifyCaeProvenanceSignature(
      { ...baseManifest, validityStatus: "demo-synthetic" },
      sig,
    );
    assert.equal(tamperedStatus.valid, false);

    const tamperedInputHash = await verifyCaeProvenanceSignature(
      { ...baseManifest, inputDeckSha256: "f".repeat(64) },
      sig,
    );
    assert.equal(tamperedInputHash.valid, false);

    const tamperedMeshHash = await verifyCaeProvenanceSignature({ ...baseManifest, meshSha256: "0".repeat(64) }, sig);
    assert.equal(tamperedMeshHash.valid, false);

    const tamperedAssumptions = await verifyCaeProvenanceSignature(
      { ...baseManifest, assumptions: [...baseManifest.assumptions, "Injected assumption"] },
      sig,
    );
    assert.equal(tamperedAssumptions.valid, false);

    const tamperedSigMeta = await verifyCaeProvenanceSignature(baseManifest, {
      ...sig,
      meaning: "review",
    });
    assert.equal(tamperedSigMeta.valid, false);
    assert.equal(tamperedSigMeta.signatureChainValid, false);

    // Hash-chained second sign-off
    const reviewSig = await signCaeProvenanceManifest(
      baseManifest,
      {
        signerId: "qa-07",
        signerRole: "Independent Reviewer",
        meaning: "review",
      },
      {
        timestampIso: "2026-12-09T08:05:00.000Z",
        previousSignatureSha256: sig.signatureSha256,
      },
    );
    assert.equal(reviewSig.previousSignatureSha256, sig.signatureSha256);
    assert.equal((await verifyCaeProvenanceSignature(baseManifest, reviewSig)).valid, true);
  });

  it("supports Ed25519 sign-off and cryptographic verification hook", async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).toString("hex");

    const fea = await runLocalFeaStudy(SAMPLE_FEA_INP, "fea-ed25519", "FEA Ed25519");
    const manifest = fea.runEntry.provenance!;

    const sig = await signCaeProvenanceManifest(
      manifest,
      {
        signerId: "ee-cert-authority",
        signerRole: "Chief Certification Engineer",
        meaning: "approval",
      },
      {
        timestampIso: "2026-12-09T08:10:00.000Z",
        ed25519Signer: (digestHex) => ({
          signatureHex: crypto.sign(null, Buffer.from(digestHex, "utf8"), privateKey).toString("hex"),
          publicKeyHex,
          publicKeyPem,
        }),
      },
    );

    assert.equal(sig.algorithm, "ed25519+sha256");
    assert.match(sig.ed25519SignatureHex ?? "", /^[0-9a-f]{128}$/);
    assert.equal(sig.publicKeyHex, publicKeyHex);

    const ed25519Verifier = ({
      digestHex,
      signatureHex,
      publicKeyPem: pem,
    }: {
      digestHex: string;
      signatureHex: string;
      publicKeyPem?: string | undefined;
    }) => {
      assert.ok(pem, "Expected publicKeyPem on signature");
      return crypto.verify(
        null,
        Buffer.from(digestHex, "utf8"),
        crypto.createPublicKey(pem),
        Buffer.from(signatureHex, "hex"),
      );
    };

    const verified = await verifyCaeProvenanceSignature(manifest, sig, ed25519Verifier);
    assert.equal(verified.valid, true);
    assert.equal(verified.ed25519Valid, true);

    // Wrong public key fails Ed25519 verification
    const wrongKey = crypto.generateKeyPairSync("ed25519").publicKey;
    const wrongKeyRes = await verifyCaeProvenanceSignature(manifest, sig, ({ digestHex, signatureHex }) =>
      crypto.verify(null, Buffer.from(digestHex, "utf8"), wrongKey, Buffer.from(signatureHex, "hex")),
    );
    assert.equal(wrongKeyRes.valid, false);
    assert.equal(wrongKeyRes.ed25519Valid, false);

    // Tampered manifest fails Ed25519 verification
    const tamperedRes = await verifyCaeProvenanceSignature(
      { ...manifest, validityStatus: "unverified" },
      sig,
      ed25519Verifier,
    );
    assert.equal(tamperedRes.valid, false);
    assert.equal(tamperedRes.manifestMatch, false);
    assert.equal(tamperedRes.ed25519Valid, false);
  });
});
