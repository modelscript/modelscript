// SPDX-License-Identifier: AGPL-3.0-or-later

import { ProofManifestGenerator, SemanticTheoryCoordinator } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { KiCadEcadTheoryOracle, verifyKiCadBoardFormal } from "../src/formal/ecad-theory.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — Nelson-Oppen Formal ECAD Verification", () => {
  it("coordinates KiCadEcadTheoryOracle inside SemanticTheoryCoordinator for feasible and infeasible Z0/skew constraints", () => {
    // 1. Feasible ECAD assertions + shared parameter equality
    const coordSat = new SemanticTheoryCoordinator();
    const oracleSat = new KiCadEcadTheoryOracle();
    coordSat.registerOracle(oracleSat);

    coordSat.assertLiteral({
      predicate: "ecad_z0",
      args: [
        {
          net: "RF_TX",
          layer: "F.Cu",
          varName: "ecad.z0.RF_TX",
          z0MinOhm: 47.2,
          z0MaxOhm: 52.8,
          targetZ0Ohm: 50,
          z0TolOhm: 5,
        },
        "ecad.z0.RF_TX",
      ],
      domain: "custom",
    });
    coordSat.assertLiteral({
      predicate: "ecad_ampacity",
      args: [
        {
          net: "VCC_3V3",
          layer: "F.Cu",
          varName: "ecad.imax.VCC_3V3",
          maxCurrentMinA: 1.85,
          requiredCurrentA: 1.0,
        },
        "ecad.imax.VCC_3V3",
      ],
      domain: "custom",
    });
    coordSat.assertLiteral({
      predicate: "ecad_skew",
      args: [
        {
          pairName: "USB_D",
          varName: "ecad.skew.USB_D",
          skewMm: 0.12,
          maxSkewMm: 0.5,
        },
        "ecad.skew.USB_D",
      ],
      domain: "custom",
    });
    coordSat.assertLiteral({
      predicate: "ecad_crosstalk",
      args: [
        {
          net: "CLK",
          aggressorNet: "DATA",
          layer: "F.Cu",
          varName: "ecad.next.CLK",
          nextCoeff: 0.02,
          maxCrosstalkNext: 0.05,
        },
        "ecad.next.CLK",
      ],
      domain: "custom",
    });

    const satRes = coordSat.checkSat();
    assert.strictEqual(satRes.isSat, true);
    assert.strictEqual(satRes.status, "SAT");
    assert.strictEqual(satRes.conflict, undefined);

    // 2. Infeasible Z0 constraint produces UNSAT with conflict clause
    const coordBadZ0 = new SemanticTheoryCoordinator();
    const oracleBadZ0 = new KiCadEcadTheoryOracle();
    coordBadZ0.registerOracle(oracleBadZ0);

    coordBadZ0.assertLiteral({
      predicate: "ecad_z0",
      args: [
        {
          net: "RF_BAD",
          layer: "F.Cu",
          varName: "ecad.z0.RF_BAD",
          z0MinOhm: 68.0,
          z0MaxOhm: 76.5,
          targetZ0Ohm: 50,
          z0TolOhm: 5,
        },
        "ecad.z0.RF_BAD",
      ],
      domain: "custom",
    });

    const badZ0Res = coordBadZ0.checkSat();
    assert.strictEqual(badZ0Res.isSat, false);
    assert.strictEqual(badZ0Res.status, "UNSAT");
    assert(badZ0Res.conflict !== undefined);
    assert(badZ0Res.conflict.explanation.includes("RF_BAD"));
    assert(badZ0Res.conflict.culpritEntities.includes("RF_BAD"));

    // 3. Infeasible skew constraint produces UNSAT with conflict clause
    const coordBadSkew = new SemanticTheoryCoordinator();
    const oracleBadSkew = new KiCadEcadTheoryOracle();
    coordBadSkew.registerOracle(oracleBadSkew);

    coordBadSkew.assertLiteral({
      predicate: "ecad_skew",
      args: ["LVDS_CLK", 1.75, 0.5],
      domain: "custom",
    });

    const badSkewRes = coordBadSkew.checkSat();
    assert.strictEqual(badSkewRes.isSat, false);
    assert.strictEqual(badSkewRes.status, "UNSAT");
    assert(badSkewRes.conflict !== undefined);
    assert(badSkewRes.conflict.explanation.includes("LVDS_CLK"));

    // 4. Shared parameter equality conflict across Nelson-Oppen bus
    const coordShared = new SemanticTheoryCoordinator();
    const oracleShared = new KiCadEcadTheoryOracle();
    coordShared.registerOracle(oracleShared);

    coordShared.assertLiteral({
      predicate: "ecad_z0",
      args: [
        {
          net: "NET_A",
          varName: "ecad.z0.NET_A",
          z0MinOhm: 48,
          z0MaxOhm: 52,
          targetZ0Ohm: 50,
          z0TolOhm: 5,
        },
        "ecad.z0.NET_A",
      ],
    });
    coordShared.assertLiteral({
      predicate: "interval",
      args: ["ecad.z0.NET_B", 65, 70],
    });
    coordShared.assertLiteral({
      predicate: "equal",
      args: ["ecad.z0.NET_A", "ecad.z0.NET_B"],
    });

    const sharedRes = coordShared.checkSat();
    assert.strictEqual(sharedRes.isSat, false);
    assert.strictEqual(sharedRes.status, "UNSAT");
    assert(sharedRes.conflict !== undefined);

    // 5. Incremental pushLevel/popLevel and retractLiteral recovery
    coordShared.pushLevel();
    coordShared.popLevel();
    const coordInc = new SemanticTheoryCoordinator();
    const oracleInc = new KiCadEcadTheoryOracle();
    coordInc.registerOracle(oracleInc);
    coordInc.assertLiteral({
      predicate: "ecad_z0",
      args: ["SIG_OK", 50, 50, 5],
      domain: "custom",
    });
    const badId = coordInc.assertLiteral({
      predicate: "ecad_z0",
      args: ["SIG_BAD", 85, 50, 5],
      domain: "custom",
    });
    assert.strictEqual(coordInc.checkSat().isSat, false);
    coordInc.retractLiteral(badId);
    assert.strictEqual(coordInc.checkSat().isSat, true);
  });

  it("certifies a clean 50 ohm microstrip board with 8-corner bounds, 0 repairs, and valid proof manifest", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "In1.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 2" (type "core") (thickness 1.0) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "GND")
      (net 2 "RF_OUT")
      (net 3 "USB_P")
      (net 4 "USB_N")
      (segment (start 0 0) (end 40 0) (width 0.36) (layer "F.Cu") (net 2))
      (segment (start 0 5) (end 30 5) (width 0.36) (layer "F.Cu") (net 3))
      (segment (start 0 7) (end 30 7) (width 0.36) (layer "F.Cu") (net 4))
    )`);

    const report = verifyKiCadBoardFormal(board, {
      targetZ0Ohm: 50,
      z0TolOhm: 6,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.05,
      defaultSignalCurrentA: 0.1,
    });

    assert.strictEqual(report.sat, true);
    assert.strictEqual(report.coordinatorResult.isSat, true);
    assert.strictEqual(report.repairs.length, 0);
    assert.strictEqual(report.skewDiagnosticsCount, 0);
    assert.strictEqual(report.certificates.length, 3);

    for (const cert of report.certificates) {
      assert.strictEqual(cert.certified, true, `Expected net '${cert.net}' to be certified`);
      assert.strictEqual(cert.z0Satisfied, true);
      assert.strictEqual(cert.ampacitySatisfied, true);
      assert.strictEqual(cert.crosstalkSatisfied, true);
      assert(cert.z0MinOhm <= cert.nominalZ0Ohm && cert.nominalZ0Ohm <= cert.z0MaxOhm);
      assert(cert.z0MinOhm >= 44 && cert.z0MaxOhm <= 56);
    }

    assert(report.proofManifest.items.length >= 4);
    assert.strictEqual(report.proofManifest.isCertifiedCompliant, true);
    const verified = ProofManifestGenerator.verifyManifest(report.proofManifest);
    assert.strictEqual(verified.isValid, true);
  });

  it("detects impedance, ampacity, diff-pair skew, and crosstalk violations and synthesizes actionable repairs", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "HIGH_Z_SIG")
      (net 2 "PWR_5V")
      (net 3 "CLK_AGGRESSOR")
      (net 4 "DATA_VICTIM")
      (net 5 "PCI_P")
      (net 6 "PCI_N")
      (segment (start 0 0) (end 30 0) (width 0.12) (layer "F.Cu") (net 1))
      (segment (start 0 10) (end 25 10) (width 0.15) (layer "F.Cu") (net 2))
      (segment (start 0 20) (end 20 20) (width 0.36) (layer "F.Cu") (net 3))
      (segment (start 0 20.46) (end 20 20.46) (width 0.36) (layer "F.Cu") (net 4))
      (segment (start 0 30) (end 20 30) (width 0.36) (layer "F.Cu") (net 5))
      (segment (start 0 33) (end 23.5 33) (width 0.36) (layer "F.Cu") (net 6))
    )`);

    const report = verifyKiCadBoardFormal(board, {
      targetZ0Ohm: 50,
      z0TolOhm: 5,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.05,
      netCurrentsA: {
        PWR_5V: 2.5,
      },
      defaultSignalCurrentA: 0.1,
    });

    assert.strictEqual(report.sat, false);
    assert.strictEqual(report.coordinatorResult.isSat, false);
    assert(report.skewDiagnosticsCount >= 1);
    assert.strictEqual(report.proofManifest.isCertifiedCompliant, false);
    assert.strictEqual(ProofManifestGenerator.verifyManifest(report.proofManifest).isValid, true);

    const repairKinds = new Set(report.repairs.map((r) => r.kind));
    assert(repairKinds.has("trace_width"), "Expected trace_width repair for out-of-spec Z0");
    assert(repairKinds.has("ampacity_width"), "Expected ampacity_width repair for over-current PWR_5V");
    assert(repairKinds.has("trace_spacing"), "Expected trace_spacing repair for tight CLK_AGGRESSOR<->DATA_VICTIM");
    assert(repairKinds.has("diff_pair_length"), "Expected diff_pair_length repair for skewed PCI_P/PCI_N");

    const z0Repair = report.repairs.find((r) => r.kind === "trace_width" && r.target === "HIGH_Z_SIG");
    assert(z0Repair !== undefined);
    assert(z0Repair.suggestedValue > 0.3 && z0Repair.suggestedValue < 0.45);

    const ampRepair = report.repairs.find((r) => r.kind === "ampacity_width" && r.target === "PWR_5V");
    assert(ampRepair !== undefined);
    assert(ampRepair.suggestedValue > ampRepair.currentValue);

    const spacingRepair = report.repairs.find((r) => r.kind === "trace_spacing");
    assert(spacingRepair !== undefined);
    assert(spacingRepair.suggestedValue > spacingRepair.currentValue);

    const skewRepair = report.repairs.find((r) => r.kind === "diff_pair_length" && r.target === "PCI_P");
    assert(skewRepair !== undefined);
    assert(Math.abs(skewRepair.suggestedValue - 23.5) < 1e-3);
  });
});
