// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLINICAL_SCENARIO_PRESETS,
  evaluateSurgicalTrajectoryClearance,
  evaluateVascularResectionRisk,
  simulateClosedLoopClinicalIntervention,
} from "../src/clinical-twin";

describe("Clinical Digital Twin, Medical Devices & Surgical Risk Analysis", () => {
  it("evaluates healthy baseline as ISO 14971 safe across all hemodynamic invariants", () => {
    assert.equal(Object.keys(CLINICAL_SCENARIO_PRESETS).length, 6);
    const healthy = simulateClosedLoopClinicalIntervention("healthy_rest", "none");
    assert.equal(healthy.overallSafe, true);
    assert.ok(healthy.metrics.mapMmhg >= 65, `Expected MAP >= 65 mmHg, got ${healthy.metrics.mapMmhg}`);
    assert.ok(
      healthy.metrics.ejectionFractionPct >= 40,
      `Expected EF >= 40%, got ${healthy.metrics.ejectionFractionPct}`,
    );
    assert.ok(healthy.metrics.spo2Pct >= 92);
    assert.ok(healthy.metrics.lvAortaGradientMmhg < 40);
  });

  it("detects septic shock hypotension and rescues MAP with closed-loop vasopressor titration", () => {
    const untreated = simulateClosedLoopClinicalIntervention("septic_shock", "none");
    const mapVerdictUntreated = untreated.safetyVerdicts.find((v) => v.id === "map_perfusion");
    assert.equal(untreated.overallSafe, false);
    assert.equal(mapVerdictUntreated?.passed, false);
    assert.ok(untreated.metrics.mapMmhg < 65, `Expected septic MAP < 65, got ${untreated.metrics.mapMmhg}`);

    const rescued = simulateClosedLoopClinicalIntervention("septic_shock", "vasopressor");
    const mapVerdictRescued = rescued.safetyVerdicts.find((v) => v.id === "map_perfusion");
    assert.equal(mapVerdictRescued?.passed, true);
    assert.ok(rescued.metrics.mapMmhg >= 65, `Expected rescued MAP >= 65, got ${rescued.metrics.mapMmhg}`);
    assert.ok((rescued.deviceTelemetry.vasopressorDoseMcgKgMin ?? 0) > 0);
  });

  it("identifies systolic heart failure (HFrEF) and boosts systemic perfusion with an LVAD", () => {
    const hfref = simulateClosedLoopClinicalIntervention("systolic_heart_failure", "none");
    const efVerdict = hfref.safetyVerdicts.find((v) => v.id === "ef_contractility");
    assert.equal(efVerdict?.passed, false);
    assert.ok(hfref.metrics.ejectionFractionPct < 40, `Expected EF < 40%, got ${hfref.metrics.ejectionFractionPct}`);

    const supported = simulateClosedLoopClinicalIntervention("systolic_heart_failure", "lvad");
    assert.ok(
      supported.metrics.cardiacOutputLPerMin > hfref.metrics.cardiacOutputLPerMin,
      "LVAD should increase total cardiac output",
    );
    assert.ok(supported.metrics.cardiacOutputLPerMin >= 4.0);
    assert.equal(supported.overallSafe, true);
  });

  it("detects elevated transvalvular pressure gradient in severe aortic stenosis and enforces pacemaker rate floor", () => {
    const stenosis = simulateClosedLoopClinicalIntervention("aortic_stenosis", "none");
    const avVerdict = stenosis.safetyVerdicts.find((v) => v.id === "aortic_gradient");
    assert.equal(avVerdict?.passed, false);
    assert.ok(
      stenosis.metrics.lvAortaGradientMmhg >= 40,
      `Expected AS gradient >= 40 mmHg, got ${stenosis.metrics.lvAortaGradientMmhg}`,
    );

    const paced = simulateClosedLoopClinicalIntervention("healthy_rest", "pacemaker", {
      heartRateOverrideBpm: 38,
      pacemakerFloorBpm: 80,
    });
    assert.equal(paced.metrics.heartRateBpm, 80);
    assert.equal(paced.deviceTelemetry.pacedBpm, 80);
  });

  it("computes 3D surgical trajectory clearance to critical organs and vascular resection risk", () => {
    // Trajectory passing straight through the aortic root in thorax
    const dangerPath = evaluateSurgicalTrajectoryClearance([-0.08, 0.04, 0.36], [0.06, -0.03, 0.36]);
    assert.equal(dangerPath.overallStatus, "danger");
    assert.ok(dangerPath.minClearanceMm < 3.0);

    // Safe superficial lateral thigh / flank trajectory > 10 mm clear of thoracoabdominal organs
    const safePath = evaluateSurgicalTrajectoryClearance([0.24, 0.15, -0.25], [0.22, 0.05, -0.35]);
    assert.equal(safePath.overallStatus, "safe");
    assert.ok(safePath.minClearanceMm > 10.0);

    // Aorta resection/clamping impacts major downstream organs with critical ischemia risk
    const aortaReport = evaluateVascularResectionRisk(["FMA:3734"]);
    assert.equal(aortaReport.riskLevel, "critical");
    const affectedIds = new Set(aortaReport.affectedOrgans.map((o) => o.fmaId));
    assert.ok(affectedIds.has("FMA:7088"), "Heart downstream of aorta");
    assert.ok(affectedIds.has("FMA:50801"), "Brain downstream of aorta");
    assert.ok(affectedIds.has("FMA:7197"), "Liver downstream of aorta");
    assert.ok(affectedIds.has("FMA:7203"), "Kidney downstream of aorta");

    const safeResection = evaluateVascularResectionRisk(["FMA:999999"]);
    assert.equal(safeResection.riskLevel, "low");
    assert.equal(safeResection.affectedOrgans.length, 0);
  });
});
