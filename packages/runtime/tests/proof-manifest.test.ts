// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  ProofManifestGenerator,
  type DigitalThreadProofManifest,
  type ProofManifestItem,
} from "../src/formal/proof_manifest.js";

describe("Cryptographically Verifiable Digital Thread Proof Manifest Suite", () => {
  it("should generate and cryptographically verify a multi-domain proof manifest", () => {
    const sysmlCode = `requirement def SafePressureReq { doc /* pressure <= 50 bar */ }`;
    const modelicaCode = `model ValveControl ... equation p <= 50; end ValveControl;`;
    const cadStepContent = `ISO-10303-21; HEADER; ... ENDSEC; DATA; ... ENDSEC; END-ISO-10303-21;`;

    const items: ProofManifestItem[] = [
      {
        domain: "sysml",
        identifier: "SysML::SafePressureReq",
        sha256: ProofManifestGenerator.hashContent(sysmlCode),
        verificationStatus: "CERTIFIED_SAFE",
        engine: "contract_algebra",
      },
      {
        domain: "modelica",
        identifier: "file:///models/ValveControl.mo",
        sha256: ProofManifestGenerator.hashContent(modelicaCode),
        verificationStatus: "CERTIFIED_SAFE",
        engine: "dpll_t",
      },
      {
        domain: "cad",
        identifier: "file:///cad/valve_body.step",
        sha256: ProofManifestGenerator.hashContent(cadStepContent),
        verificationStatus: "CERTIFIED_SAFE",
        engine: "clearance",
      },
      {
        domain: "formal_proof",
        identifier: "ProofWitness::IC3_InductiveInvariant_P01",
        sha256: ProofManifestGenerator.hashContent("INDUCTIVE_INVARIANT_FRAME_3"),
        verificationStatus: "UNSAT",
        engine: "ic3",
      },
    ];

    const gitCommitSha = "a1b2c3d4e5f67890123456789abcdef012345678";
    const manifest = ProofManifestGenerator.generateManifest(items, gitCommitSha);

    assert.strictEqual(manifest.isCertifiedCompliant, true);
    assert.strictEqual(manifest.items.length, 4);
    assert.strictEqual(manifest.gitCommitSha, gitCommitSha);
    assert(manifest.compositeRootHash.length === 64, "SHA-256 root hash must be 64 hex characters");
    assert(manifest.signatureToken.length === 64, "Signature token must be 64 hex characters");

    // Cryptographic verification must pass
    const verification = ProofManifestGenerator.verifyManifest(manifest);
    assert.strictEqual(verification.isValid, true);
    assert.strictEqual(verification.computedRootHash, manifest.compositeRootHash);

    // Markdown generation
    const md = ProofManifestGenerator.formatMarkdownSection(manifest);
    assert(md.includes("Cryptographic Digital Thread Proof Manifest"));
    assert(md.includes("ALL FORMAL ITEMS PROVEN"));
    assert(md.includes("SysML::SafePressureReq"));
    assert(md.includes("file:///models/ValveControl.mo"));
  });

  it("should detect tampering when any artifact hash or verification status is modified", () => {
    const items: ProofManifestItem[] = [
      {
        domain: "sysml",
        identifier: "SysML::HighStressLimit",
        sha256: "abc1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcd",
        verificationStatus: "CERTIFIED_SAFE",
      },
    ];

    const manifest = ProofManifestGenerator.generateManifest(items, "commit-1234");
    assert.strictEqual(ProofManifestGenerator.verifyManifest(manifest).isValid, true);

    // 1. Tamper with SHA256 of an artifact
    const tamperedManifest1 = JSON.parse(JSON.stringify(manifest));
    tamperedManifest1.items[0].sha256 = "0000000000000000000000000000000000000000000000000000000000000000";

    const v1 = ProofManifestGenerator.verifyManifest(tamperedManifest1);
    assert.strictEqual(v1.isValid, false);
    assert(v1.reason?.includes("Composite root hash mismatch"));

    // 2. Tamper with signature token
    const tamperedManifest2 = JSON.parse(JSON.stringify(manifest));
    tamperedManifest2.signatureToken = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

    const v2 = ProofManifestGenerator.verifyManifest(tamperedManifest2);
    assert.strictEqual(v2.isValid, false);
    assert(v2.reason?.includes("signature token verification failed"));
  });

  it("should generate and verify asymmetric Ed25519 digital signatures", () => {
    const items: ProofManifestItem[] = [
      {
        domain: "formal_proof",
        identifier: "Theorem::ReachabilitySafe",
        sha256: ProofManifestGenerator.hashContent("PROOF_TERM_OMEGA"),
        verificationStatus: "CERTIFIED_SAFE",
        engine: "hybrid_reachability",
      },
    ];

    const manifest = ProofManifestGenerator.generateManifest(items, "commit-ed25519", {
      algorithm: "ed25519",
    });

    assert.strictEqual(manifest.signatureAlgorithm, "ed25519");
    assert.ok(manifest.publicKey);
    assert.ok(manifest.signatureToken.length > 64);

    const v = ProofManifestGenerator.verifyManifest(manifest);
    assert.strictEqual(v.isValid, true);

    // Tamper with signature
    const tampered = JSON.parse(JSON.stringify(manifest));
    tampered.signatureToken = "00".repeat(manifest.signatureToken.length / 2);
    const vTampered = ProofManifestGenerator.verifyManifest(tampered);
    assert.strictEqual(vTampered.isValid, false);
    assert(vTampered.reason?.includes("Ed25519"));
  });

  it("should generate, verify, and detect tampering or algorithm mismatch for ML-DSA-65 and ML-DSA-87 manifests", () => {
    const items: ProofManifestItem[] = [
      {
        domain: "formal_proof",
        identifier: "Theorem::PostQuantumSafetyShield",
        sha256: ProofManifestGenerator.hashContent("ML_DSA_PROOF_WITNESS"),
        verificationStatus: "CERTIFIED_SAFE",
        engine: "ic3",
        rigor: "rigorous",
      },
    ];

    const ed25519Key = crypto
      .generateKeyPairSync("ed25519")
      .publicKey.export({ type: "spki", format: "pem" })
      .toString();

    for (const alg of ["ml-dsa-65", "ml-dsa-87"] as const) {
      const manifest = ProofManifestGenerator.generateManifest(items, `commit-${alg}`, { algorithm: alg });
      assert.strictEqual(manifest.signatureAlgorithm, alg);
      assert.ok(manifest.publicKey);
      assert.ok(manifest.signatureToken.length > 64);

      const verified = ProofManifestGenerator.verifyManifest(manifest);
      assert.strictEqual(verified.isValid, true, `${alg} manifest must verify`);

      // Tamper with signature token
      const tamperedSig = JSON.parse(JSON.stringify(manifest)) as DigitalThreadProofManifest;
      tamperedSig.signatureToken = "00".repeat(manifest.signatureToken.length / 2);
      const vTamperedSig = ProofManifestGenerator.verifyManifest(tamperedSig);
      assert.strictEqual(vTamperedSig.isValid, false);
      assert.ok(vTamperedSig.reason?.includes(alg.toUpperCase()));

      // Tamper with gitCommitSha / compliance payload
      const tamperedRoot = JSON.parse(JSON.stringify(manifest)) as DigitalThreadProofManifest;
      tamperedRoot.items[0] = { ...items[0], verificationStatus: "FALSIFIED" };
      const vTamperedRoot = ProofManifestGenerator.verifyManifest(tamperedRoot);
      assert.strictEqual(vTamperedRoot.isValid, false);
      assert.ok(vTamperedRoot.reason?.includes("Composite root hash mismatch"));

      // Algorithm mismatch: declared algorithm disagrees with embedded public key type
      const mismatchAlg = JSON.parse(JSON.stringify(manifest)) as DigitalThreadProofManifest;
      mismatchAlg.signatureAlgorithm = alg === "ml-dsa-65" ? "ml-dsa-87" : "ml-dsa-65";
      const vMismatchAlg = ProofManifestGenerator.verifyManifest(mismatchAlg);
      assert.strictEqual(vMismatchAlg.isValid, false);
      assert.ok(vMismatchAlg.reason?.includes("algorithm mismatch"));

      // Algorithm confusion: swap publicKey to an Ed25519 key while claiming ML-DSA
      const mismatchKey = JSON.parse(JSON.stringify(manifest)) as DigitalThreadProofManifest;
      mismatchKey.publicKey = ed25519Key;
      const vMismatchKey = ProofManifestGenerator.verifyManifest(mismatchKey);
      assert.strictEqual(vMismatchKey.isValid, false);
      assert.ok(vMismatchKey.reason?.includes("algorithm mismatch"));
    }
  });

  it("should fall back to pure-JS SHA-256 when node:crypto is unavailable (browser mode) with exact parity", () => {
    const vectors: Array<string | Uint8Array> = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(128),
      "The quick brown fox jumps over the lazy dog",
      "SysML::αβγ::Ω⚡日本語::🚀",
      new Uint8Array([0, 1, 2, 127, 128, 254, 255]),
    ];

    const nativeHashes = vectors.map((v) => ProofManifestGenerator.hashContent(v));
    assert.strictEqual(nativeHashes[0], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.strictEqual(nativeHashes[1], "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    const proc = process as unknown as { getBuiltinModule?: unknown };
    const origGetBuiltinModule = proc.getBuiltinModule;
    proc.getBuiltinModule = undefined;
    try {
      const fallbackHashes = vectors.map((v) => ProofManifestGenerator.hashContent(v));
      assert.deepStrictEqual(fallbackHashes, nativeHashes);

      const items: ProofManifestItem[] = [
        {
          domain: "modelica",
          identifier: "Grid::IEEE2800",
          sha256: ProofManifestGenerator.hashContent("model IEEE2800 end IEEE2800;"),
          verificationStatus: "CERTIFIED_SAFE",
          engine: "power_grid_oracle",
        },
      ];
      const browserManifest = ProofManifestGenerator.generateManifest(items, "browser-commit");
      assert.strictEqual(ProofManifestGenerator.verifyManifest(browserManifest).isValid, true);

      // Restore native crypto and cross-verify the browser-generated manifest
      proc.getBuiltinModule = origGetBuiltinModule;
      assert.strictEqual(ProofManifestGenerator.verifyManifest(browserManifest).isValid, true);
    } finally {
      proc.getBuiltinModule = origGetBuiltinModule;
    }
  });
});
