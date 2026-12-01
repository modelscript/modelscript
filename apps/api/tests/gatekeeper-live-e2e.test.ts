// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
// eslint-disable-next-line no-restricted-imports
import {
  buildRegulatoryDossier,
  generateLicenseKeyPair,
  runGatekeeperScreeningPipelineAsync,
  verifyComplianceAttestation,
  type GatekeeperScorecard,
  type RegulatoryDossierFinding,
} from "@modelscript/ee";
import { createLivePowerGridEvaluator } from "../src/services/gatekeeper-live-evaluator.js";

const MINIMAL_RAW_FIXTURE = `0, 100.0, 33, 0, 1, 60.0 / 3-BUS LIVE GATEKEEPER FIXTURE
SOLAR HORIZON 138KV INTERCONNECTION
TEST CASE
1, 'SLACK_GEN   ', 138.0, 3, 1, 1, 1, 1.03, 0.0
2, 'IBR_BUS     ', 138.0, 2, 1, 1, 1, 1.02, 0.0
3, 'POI_BUS     ', 138.0, 1, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA, BEGIN LOAD DATA
3, '1 ', 1, 1, 1, 120.0, 40.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
1, '1 ', 75.0, 20.0, 100.0, -50.0, 1.03, 0, 120.0, 0.002, 0.18, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
2, '1 ', 48.0, 10.0, 80.0, -40.0, 1.02, 0, 100.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 80.0, 0.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
1, 3, '1 ', 0.008, 0.065, 0.04, 250.0, 280.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 25.0
2, 3, '1 ', 0.010, 0.075, 0.04, 250.0, 280.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 30.0
1, 2, '1 ', 0.012, 0.080, 0.03, 250.0, 280.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 35.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA
Q
`;

const MINIMAL_DYR_FIXTURE = `1 'GENROU' '1' 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 /
1 'ESAC1A' '1' 0.02 0.0 0.0 200.0 0.04 8.0 -6.0 0.8 0.03 1.0 0.2 0.35 1.0 3.1 0.03 4.2 0.1 /
1 'HYGOV'  '1' 0.05 0.3 5.0 0.05 0.5 0.2 1.0 0.0 1.2 1.2 0.5 0.08 /
1 'PSS2B'  '1' 1 0 3 0 5 1 5.0 5.0 0.0 5.0 0.0 5.0 0.5 1.0 0.5 0.1 10.0 0.25 0.04 0.15 0.03 0.0 0.0 0.1 -0.1 /
2 'REGC_A' '1' 1 0.02 10.0 0.9 0.4 1.22 1.2 0.8 0.4 -1.3 0.02 0.7 999.0 -999.0 0.7 /
`;

const MINIMAL_PSCX_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<project name="SolarHorizon_138kV" version="5.0.0" type="normal">
  <param name="time_step" value="10.0"/>
  <param name="time_duration" value="0.2"/>
  <param name="start_type" value="0"/>
  <param name="f_base" value="60.0"/>
  <hierarchy>
    <call name="Main" link="10001" />
  </hierarchy>
  <definitions>
    <definition name="Main" type="module">
      <schematic>
        <User classid="UserCmp" defn="source_3p" id="1" x="100" y="200" orient="0">
          <param name="Name" value="GridSource"/>
          <param name="V" value="138.0"/>
          <param name="MVA" value="150.0"/>
          <port name="out" pos="[20, 0]"/>
        </User>
        <Bus name="Bus1" id="B1" x="120" y="200" length="60" vbase="138.0"/>
        <User classid="UserCmp" defn="tline_3p" id="2" x="250" y="200" orient="0">
          <param name="Name" value="TieLine_1_2"/>
          <param name="Length" value="50.0"/>
          <param name="R" value="0.01"/>
          <param name="L" value="0.0005"/>
          <param name="C" value="1.0e-8"/>
          <port name="in" pos="[-30, 0]"/>
          <port name="out" pos="[30, 0]"/>
        </User>
        <Bus name="Bus2" id="B2" x="350" y="200" length="60" vbase="138.0"/>
        <Wire>
          <vertex x="120" y="200"/>
          <vertex x="220" y="200"/>
        </Wire>
        <Wire>
          <vertex x="280" y="200"/>
          <vertex x="350" y="200"/>
        </Wire>
      </schematic>
    </definition>
  </definitions>
</project>
`;

function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

function scorecardToFindings(scorecard: GatekeeperScorecard): RegulatoryDossierFinding[] {
  const stageStandards: Record<number, string> = {
    1: "MOD-032-1",
    2: "MOD-026-1",
    3: "TPL-001-4",
    4: "IEEE-2800-2022",
    5: "FERC-Order-901",
  };

  return scorecard.stages.map((st) => ({
    standard: stageStandards[st.stageNumber] ?? "NERC-MOD-032-1",
    element: scorecard.plantName,
    rule: `gatekeeper-stage-${st.stageNumber}`,
    severity: st.verdict === "PASS" ? "pass" : st.verdict === "WARN" ? "warning" : "violation",
    description:
      st.criticalIssues[0] ?? st.warnings[0] ?? `${st.stageName} passed live verification (score ${st.scorePercent}%).`,
    observedValue: `${st.scorePercent}%`,
    expectedRange: "100%",
    verificationMethod: "live-psse-pscad-gatekeeper",
  }));
}

describe("Live Power Grid Gatekeeper E2E Pipeline & Regulatory Dossier Compilation", () => {
  it("evaluates real .raw, .dyr, and .pscx fixtures through live gatekeeper and compiles signed CEII dossier", async () => {
    const liveEvaluator = createLivePowerGridEvaluator();

    const scorecard = await runGatekeeperScreeningPipelineAsync(
      {
        submissionId: "SUB-LIVE-E2E-001",
        developerOrganization: "Horizon Clean Energy LLC",
        plantName: "SOLAR_HORIZON_138KV",
        gridInterconnection: "ERCOT",
        ratedMva: 100.0,
        poiKv: 138.0,
        hasRawPowerFlow: true,
        hasDyrDynamics: true,
        hasPscadModel: true,
        hasWasmFirmware: true,
        rawPowerFlowContent: MINIMAL_RAW_FIXTURE,
        dyrDynamicsContent: MINIMAL_DYR_FIXTURE,
        pscadModelContent: MINIMAL_PSCX_FIXTURE,
      },
      liveEvaluator,
    );

    assert.equal(scorecard.submissionId, "SUB-LIVE-E2E-001");
    assert.equal(scorecard.plantName, "SOLAR_HORIZON_138KV");
    assert.equal(scorecard.stages.length, 5);
    assert.ok(scorecard.compositeScorePercent >= 80 && scorecard.compositeScorePercent <= 100);
    assert.ok(scorecard.summaryMarkdown.includes("SOLAR_HORIZON_138KV"));
    assert.ok(scorecard.summaryMarkdown.includes("SUB-LIVE-E2E-001"));
    assert.notEqual(scorecard.overallVerdict, "REJECTED", "Live screening should not reject clean fixture");
    assert.notEqual(scorecard.stages[0]?.verdict, "FAIL", "Stage 1 MOD-032 parsing should have 0 errors");
    assert.equal(scorecard.stages[1]?.verdict, "PASS", "Stage 2 flat-start equilibrium should pass");
    assert.equal(scorecard.stages[2]?.verdict, "PASS", "Stage 3 weak-grid SCR sweep should pass");
    assert.equal(scorecard.stages[3]?.verdict, "PASS", "Stage 4 IEEE 2800 ride-through should pass");
    assert.equal(scorecard.stages[4]?.verdict, "PASS", "Stage 5 EMT/RMS parity should pass");

    const rawHash = sha256Hex(MINIMAL_RAW_FIXTURE);
    const dyrHash = sha256Hex(MINIMAL_DYR_FIXTURE);
    const pscxHash = sha256Hex(MINIMAL_PSCX_FIXTURE);

    const findings = scorecardToFindings(scorecard);
    assert.equal(findings.length, 5);

    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const overallStatus =
      scorecard.overallVerdict === "APPROVED"
        ? "COMPLIANT"
        : scorecard.overallVerdict === "NEEDS_REVISION"
          ? "CONDITIONAL"
          : "NON-COMPLIANT";

    const dossier = buildRegulatoryDossier(
      {
        organizationName: "Horizon Clean Energy LLC",
        utilityNercId: "NCR04242",
        plantName: scorecard.plantName,
        gridInterconnection: "ERCOT",
        baseKv: 138.0,
        totalMva: 100.0,
        generatorCount: 2,
        overallStatus,
        findings,
        simulationArtifactHashes: {
          "SOLAR_HORIZON_138KV.raw": rawHash,
          "SOLAR_HORIZON_138KV.dyr": dyrHash,
          "SOLAR_HORIZON_138KV.pscx": pscxHash,
        },
        isCeiiRestricted: true,
      },
      privateKeyPem,
    );

    assert.ok(dossier.dossierId.startsWith("DOSSIER-"));
    assert.equal(dossier.plantName, "SOLAR_HORIZON_138KV");
    assert.equal(dossier.overallStatus, overallStatus);

    // Verify FERC CEII watermark & headers
    assert.ok(dossier.ceiiWatermarkNotice.includes("CRITICAL ENERGY/ELECTRIC INFRASTRUCTURE INFORMATION"));
    assert.ok(dossier.ceiiWatermarkNotice.includes("18 C.F.R. § 388.113"));
    assert.ok(dossier.rsawMarkdown.includes("CRITICAL ENERGY/ELECTRIC INFRASTRUCTURE INFORMATION"));
    assert.ok(dossier.rsawMarkdown.includes("18 C.F.R. § 388.113"));
    assert.ok(dossier.rsawMarkdown.includes("NERC Reliability Standard Audit Worksheet (RSAW)"));

    // Verify findings & artifact hashes in RSAW and OSCAL
    for (const f of findings) {
      assert.ok(dossier.rsawMarkdown.includes(f.standard), `RSAW should include standard ${f.standard}`);
      assert.ok(dossier.rsawMarkdown.includes(f.rule), `RSAW should include rule ${f.rule}`);
    }
    assert.ok(dossier.rsawMarkdown.includes(rawHash));
    assert.ok(dossier.rsawMarkdown.includes(dyrHash));
    assert.ok(dossier.rsawMarkdown.includes(pscxHash));

    const oscal = JSON.parse(dossier.oscalAssessmentResultsJson) as {
      "assessment-results": {
        metadata: { "oscal-version": string };
        results: Array<{ observations: unknown[]; findings: unknown[] }>;
      };
    };
    assert.equal(oscal["assessment-results"].metadata["oscal-version"], "1.1.0");
    assert.equal(oscal["assessment-results"].results[0]?.observations.length, 5);
    assert.equal(oscal["assessment-results"].results[0]?.findings.length, 5);

    // Verify SHA-256 manifest digest and Ed25519 attestation signature
    assert.match(dossier.manifestDigestSha256, /^[a-f0-9]{64}$/);
    const expectedManifestDigest = crypto
      .createHash("sha256")
      .update(dossier.rsawMarkdown)
      .update(dossier.oscalAssessmentResultsJson)
      .update(rawHash)
      .update(dyrHash)
      .update(pscxHash)
      .digest("hex");
    assert.equal(dossier.manifestDigestSha256, expectedManifestDigest);

    const attestationVerify = verifyComplianceAttestation(dossier.signedAttestation.bundleToken, publicKeyPem);
    assert.equal(attestationVerify.valid, true, `Attestation should verify: ${attestationVerify.reason}`);
    assert.equal(attestationVerify.payload?.workspaceId, "SOLAR_HORIZON_138KV");
    assert.equal(attestationVerify.payload?.artifactSha256, dossier.manifestDigestSha256);
  });
});
