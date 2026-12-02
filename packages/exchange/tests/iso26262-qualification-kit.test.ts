// SPDX-License-Identifier: AGPL-3.0-or-later

import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyToolConfidenceLevel,
  generateIso26262QualificationDossier,
  getRequiredQualificationMethods,
  renderQualificationDossierMarkdown,
} from "../src/compliance/iso26262-qualification-kit.js";

describe("ISO 26262 TCL3 (ASIL-D) & ISO 21448 (SOTIF) Tool Qualification Kit", () => {
  it("should classify Tool Confidence Levels (TCL1..TCL3) accurately per ISO 26262-8 Table 3", () => {
    assert.equal(classifyToolConfidenceLevel("TI1", "TD1"), "TCL1");
    assert.equal(classifyToolConfidenceLevel("TI1", "TD2"), "TCL1");
    assert.equal(classifyToolConfidenceLevel("TI1", "TD3"), "TCL1");
    assert.equal(classifyToolConfidenceLevel("TI2", "TD1"), "TCL1");
    assert.equal(classifyToolConfidenceLevel("TI2", "TD2"), "TCL2");
    assert.equal(classifyToolConfidenceLevel("TI2", "TD3"), "TCL3");

    assert.deepEqual(getRequiredQualificationMethods("TCL1", "ASIL_D"), []);
    const tcl3Methods = getRequiredQualificationMethods("TCL3", "ASIL_D");
    assert.ok(tcl3Methods.includes("ValidationOfSoftwareTool"));
    assert.ok(tcl3Methods.includes("DevelopmentInAccordanceWithSafetyStandard"));
  });

  it("should generate an ASIL-D TCL3 dossier with Ed25519 signature verified by ProofManifestGenerator and render Markdown", () => {
    const dossier = generateIso26262QualificationDossier({
      targetAsil: "ASIL_D",
      gitCommitSha: "abc1234deadbeef",
      signEd25519: true,
    });

    assert.equal(dossier.targetAsil, "ASIL_D");
    assert.equal(dossier.overallTcl, "TCL3");
    assert.equal(dossier.overallQualificationStatus, "QUALIFIED");
    assert.ok(dossier.componentClassifications.some((c) => c.component === "ModelicaFlattener" && c.tcl === "TCL3"));
    assert.ok(dossier.componentClassifications.some((c) => c.component === "DAEBuilder" && c.tcl === "TCL3"));
    assert.ok(dossier.componentClassifications.some((c) => c.component === "verifyOddReachability"));
    assert.ok(dossier.traceabilityMatrix.length >= 4);
    assert.equal(dossier.sotifOddSummary.status, "PASS");

    assert.equal(dossier.proofManifest.signatureAlgorithm, "ed25519");
    assert.ok(dossier.proofManifest.publicKey);
    assert.equal(dossier.proofManifest.isCertifiedCompliant, true);

    const verification = ProofManifestGenerator.verifyManifest(dossier.proofManifest);
    assert.equal(verification.isValid, true);
    assert.equal(verification.computedRootHash, dossier.proofManifest.compositeRootHash);

    // Tamper test
    const tampered = {
      ...dossier.proofManifest,
      gitCommitSha: "tampered_sha",
    };
    const tamperedResult = ProofManifestGenerator.verifyManifest(tampered);
    assert.equal(tamperedResult.isValid, false);

    const md = renderQualificationDossierMarkdown(dossier);
    assert.ok(md.includes("# ISO 26262 Tool Qualification & ISO 21448 SOTIF Dossier"));
    assert.ok(md.includes("ModelicaFlattener"));
    assert.ok(md.includes("DAEBuilder"));
    assert.ok(md.includes("verifyOddReachability"));
    assert.ok(md.includes("ISO 21448 (SOTIF)"));
    assert.ok(md.includes("Cryptographic Digital Thread Proof Manifest"));
  });

  it("should mark qualification NON_COMPLIANT when a traceability requirement fails", () => {
    const dossier = generateIso26262QualificationDossier({
      targetAsil: "ASIL_D",
      traceabilityMatrix: [
        {
          requirementId: "REQ-FAIL-01",
          toolComponent: "verifyOddReachability",
          asil: "ASIL_D",
          testSuite: "sotif-regression",
          passed: false,
          evidenceSha256: ProofManifestGenerator.hashContent("failed-case"),
        },
      ],
    });

    assert.equal(dossier.overallQualificationStatus, "NON_COMPLIANT");
    assert.equal(dossier.proofManifest.isCertifiedCompliant, false);
    const verified = ProofManifestGenerator.verifyManifest(dossier.proofManifest);
    assert.equal(verified.isValid, true);
  });
});
