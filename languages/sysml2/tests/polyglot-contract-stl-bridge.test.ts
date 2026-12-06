// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import { Rational, type QueryDB } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import type { TaggedAssumeGuaranteeContract } from "../src/multidomain-contract-bridge.js";
import {
  buildUncertainParameterBoxFromSysml,
  evaluateSysmlRequirementsAsStl,
  extractSysmlAssumeGuaranteeContracts,
  verifyPolyglotAssumeGuarantee,
} from "../src/polyglot-contract-stl-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function parseSysmlToDb(source: string): Promise<QueryDB> {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///test/PolyglotContractStlBridge.sysml";
  const tree = parser.parse(source);
  ws.register(uri, () => (tree ? (tree.rootNode as any) : null));
  const index = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(index, tree);
  return qe.toQueryDB();
}

describe("Track 3: Compositional Assume-Guarantee + Craig Refinement & STL/Uncertain-Box Bridge", () => {
  it("extracts SysML v2 requirement assume/require contracts and certifies matching Modelica composition", async () => {
    const source = `
      package ThermalActuatorArchitecture {
        part def ActuatorBracket;
        requirement def BracketStructuralReq {
          subject b : ActuatorBracket;
          assume constraint { mountForce <= 1500; }
          require constraint { vonMisesStress <= 180000000; }
        }
        requirement SystemThermalSafety {
          assume constraint { ambientTemp <= 35; }
          require constraint { vonMisesStress <= 200000000; }
        }
      }
    `;

    const db = await parseSysmlToDb(source);
    const extracted = extractSysmlAssumeGuaranteeContracts(db);

    assert.strictEqual(extracted.length, 2);
    const bracketReq = extracted.find((c) => c.name === "BracketStructuralReq");
    const sysReq = extracted.find((c) => c.name === "SystemThermalSafety");
    assert.ok(bracketReq, "Expected BracketStructuralReq contract");
    assert.ok(sysReq, "Expected SystemThermalSafety contract");
    assert.strictEqual(bracketReq.domain, "sysml");
    assert.deepStrictEqual(bracketReq.assumptions, ["mountForce <= 1500"]);
    assert.deepStrictEqual(bracketReq.guarantees, ["vonMisesStress <= 180000000"]);
    assert.strictEqual(sysReq.domain, "sysml");
    assert.deepStrictEqual(sysReq.assumptions, ["ambientTemp <= 35"]);
    assert.deepStrictEqual(sysReq.guarantees, ["vonMisesStress <= 200000000"]);

    const modelicaPowertrain: TaggedAssumeGuaranteeContract = {
      name: "Modelica_Powertrain_Contract",
      domain: "modelica",
      assumptions: ["ambientTemp <= 40"],
      guarantees: ["mountForce <= 1200"],
      inputs: ["ambientTemp"],
      outputs: ["mountForce"],
      isSourceCertifiedSafe: true,
      sourceRigor: "rigorous",
    };

    const result = verifyPolyglotAssumeGuarantee(db, [modelicaPowertrain]);
    assert.strictEqual(result.certified, true);
    assert.strictEqual(result.isCertifiedSafe, true);
    assert.strictEqual(result.refinements.length, 0);
    assert.strictEqual(result.compositionProof.isCompatible, true);
    assert.strictEqual(result.compositionProof.isRefined, true);
    assert.ok(result.multiDomainResult.domainsEvaluated.includes("sysml"));
    assert.ok(result.multiDomainResult.domainsEvaluated.includes("modelica"));
  });

  it("detects assume/guarantee mismatch and synthesizes exact-rational Craig-style interface refinement", async () => {
    const source = `
      package WeakModelicaMismatch {
        requirement def BracketStructuralReq {
          assume constraint { mountForce <= 1500; }
          require constraint { vonMisesStress <= 180000000; }
        }
        requirement def SystemSafetyReq {
          assume constraint { ambientTemp <= 35; }
          require constraint { vonMisesStress <= 200000000; }
        }
      }
    `;

    const db = await parseSysmlToDb(source);

    // Modelica powertrain emits up to 1800 N, exceeding SysML bracket assumption of 1500 N
    const weakModelica: TaggedAssumeGuaranteeContract = {
      name: "Modelica_Powertrain_Contract",
      domain: "modelica",
      assumptions: ["ambientTemp <= 40"],
      guarantees: ["mountForce >= 100", "mountForce <= 1800"],
      inputs: ["ambientTemp"],
      outputs: ["mountForce"],
      isSourceCertifiedSafe: true,
    };

    const failed = verifyPolyglotAssumeGuarantee(db, [weakModelica]);
    assert.strictEqual(failed.certified, false);
    assert.strictEqual(failed.refinements.length, 1);

    const ref = failed.refinements[0]!;
    assert.strictEqual(ref.producerComponent, "Modelica_Powertrain_Contract");
    assert.strictEqual(ref.consumerComponent, "BracketStructuralReq");
    assert.strictEqual(ref.variable, "mountForce");
    assert.strictEqual(ref.operator, "<=");
    assert.strictEqual(ref.requiredBound, "mountForce <= 1500");
    assert.strictEqual(ref.currentProducerBound, "mountForce <= 1800");
    assert.strictEqual(ref.suggestedContractClause, "mountForce <= 1500");
    assert.strictEqual(ref.obligationKind, "compatibility");
    assert.strictEqual(ref.isProducerRefinable, true);
    assert.ok(ref.margin.equals(new Rational(-300n, 1n)), `Expected -300, got ${ref.margin.toString()}`);

    // Applying the synthesized minimal refinement clause makes composition certified!
    const refinedModelica: TaggedAssumeGuaranteeContract = {
      ...weakModelica,
      guarantees: [...weakModelica.guarantees, ref.suggestedContractClause],
    };
    const reVerified = verifyPolyglotAssumeGuarantee(db, [refinedModelica]);
    assert.strictEqual(reVerified.certified, true);
    assert.strictEqual(reVerified.refinements.length, 0);
  });

  it("synthesizes exact-rational multi-variable projection refinements when producer has coupled linear bounds", async () => {
    const source = `
      package CoupledRefinement {
        requirement def ConsumerReq {
          assume constraint { f1 <= 800; }
          require constraint { safetyOk >= 1; }
        }
        requirement def TopReq {
          require constraint { safetyOk >= 1; }
        }
      }
    `;

    const db = await parseSysmlToDb(source);
    // Producer guarantees f1 + f2 <= 1200 and f2 >= 200 => tightest entailed bound on f1 is f1 <= 1000
    const coupledProducer: TaggedAssumeGuaranteeContract = {
      name: "Modelica_CoupledActuator_Contract",
      domain: "modelica",
      assumptions: [],
      guarantees: ["f1 + f2 <= 1200", "f2 >= 200"],
      outputs: ["f1", "f2"],
      isSourceCertifiedSafe: true,
    };

    const res = verifyPolyglotAssumeGuarantee(db, [coupledProducer]);
    assert.strictEqual(res.certified, false);
    assert.strictEqual(res.refinements.length, 1);

    const ref = res.refinements[0]!;
    assert.strictEqual(ref.producerComponent, "Modelica_CoupledActuator_Contract");
    assert.strictEqual(ref.consumerComponent, "ConsumerReq");
    assert.strictEqual(ref.variable, "f1");
    assert.strictEqual(ref.currentProducerBound, "f1 <= 1000");
    assert.strictEqual(ref.suggestedContractClause, "f1 <= 800");
    assert.ok(ref.margin.equals(new Rational(-200n, 1n)), `Expected -200, got ${ref.margin.toString()}`);
    assert.strictEqual(ref.isProducerRefinable, true);
  });

  it("builds an uncertain parameter box with exact Rational SI endpoints from --ranges propagation", async () => {
    const source = `
      package UncertainDesignSpace {
        import ScalarValues::*;
        import ISQ::*;
        part def BeamSpec {
          attribute len : LengthValue;
          attribute ratio : Real;
          attribute steps : Integer;
          assert constraint lenBound { len >= 500 [mm] and len <= 2 [m] }
          assert constraint ratioBound { ratio >= 1 / 3 and ratio <= 0.75 }
          assert constraint stepsBound { steps >= 2 and steps <= 5 }
        }
      }
    `;

    const db = await parseSysmlToDb(source);
    const box = await buildUncertainParameterBoxFromSysml(db);

    assert.strictEqual(box.hasEmptyDomain, false);
    assert.strictEqual(box.valueUnits, "si");

    const len = box.variables["len"];
    assert.ok(len, "Expected 'len' in uncertain parameter box");
    assert.strictEqual(len.isInteger, false);
    assert.strictEqual(len.isBounded, true);
    assert.strictEqual(len.unitDisplay, "m");
    assert.ok(len.loExact?.equals(new Rational(1n, 2n)), `Expected 1/2, got ${len.loExact?.toString()}`);
    assert.ok(len.hiExact?.equals(new Rational(2n, 1n)), `Expected 2, got ${len.hiExact?.toString()}`);
    assert.strictEqual(len.lo, 0.5);
    assert.strictEqual(len.hi, 2);

    const ratio = box.variables["ratio"];
    assert.ok(ratio, "Expected 'ratio' in uncertain parameter box");
    assert.strictEqual(ratio.isInteger, false);
    assert.ok(ratio.loExact?.equals(new Rational(1n, 3n)), `Expected 1/3, got ${ratio.loExact?.toString()}`);
    assert.ok(ratio.hiExact?.equals(new Rational(3n, 4n)), `Expected 3/4, got ${ratio.hiExact?.toString()}`);

    const steps = box.variables["steps"];
    assert.ok(steps, "Expected 'steps' in uncertain parameter box");
    assert.strictEqual(steps.isInteger, true);
    assert.strictEqual(steps.lo, 2);
    assert.strictEqual(steps.hi, 5);
    assert.ok(steps.loExact?.equals(new Rational(2n, 1n)));
    assert.ok(steps.hiExact?.equals(new Rational(5n, 1n)));
  });

  it("reports empty domain when --ranges propagation encounters contradictory parameter bounds", async () => {
    const source = `
      package ContradictoryBox {
        import ScalarValues::*;
        part def BadSpec {
          attribute pressure : Real;
          assert constraint { pressure >= 10 and pressure <= 5; }
        }
      }
    `;

    const db = await parseSysmlToDb(source);
    const box = await buildUncertainParameterBoxFromSysml(db);

    assert.strictEqual(box.hasEmptyDomain, true);
    assert.ok(box.emptyVariables.includes("pressure"));
    assert.strictEqual(box.variables["pressure"]?.isEmpty, true);
  });

  it("evaluates SysML v2 constraints & SI-rescaled units via StlMonitor on safe and violating trajectories", async () => {
    const source = `
      package ThermalBatteryMonitor {
        part def BatteryCell {
          assert constraint ThermalLimit {
            temp <= 80 [degC] and len <= 2 [m];
          }
        }
        requirement def ActiveCoolingReq {
          assume constraint { active == 1; }
          require constraint { temp >= 290; }
        }
      }
    `;

    const db = await parseSysmlToDb(source);

    // 80 [degC] = 353.15 K
    const safeTrajectory = {
      times: [0, 1, 2, 3, 4],
      signals: {
        temp: [300.15, 320.15, 343.15, 335.15, 325.15], // max = 343.15 K (margin = +10 K)
        len: [1.2, 1.4, 1.5, 1.4, 1.3], // max = 1.5 m (margin = +0.5 m)
        active: [1, 1, 1, 1, 1],
      },
    };

    const safeReport = evaluateSysmlRequirementsAsStl(db, safeTrajectory);
    assert.strictEqual(safeReport.allSatisfied, true);
    assert.strictEqual(safeReport.violatedCount, 0);
    assert.strictEqual(safeReport.satisfiedCount, 2);
    assert.ok(safeReport.rho0 > 0, `Expected positive rho0, got ${safeReport.rho0}`);
    assert.strictEqual(safeReport.criticalTime, undefined);

    const thermalSafe = safeReport.results.find((r) => r.name === "ThermalLimit")!;
    assert.ok(thermalSafe);
    assert.strictEqual(thermalSafe.satisfied, true);
    // min(353.15 - 343.15 = 10, 2 - 1.5 = 0.5) = 0.5
    assert.ok(Math.abs(thermalSafe.rho0 - 0.5) < 1e-9, `Expected rho0=0.5, got ${thermalSafe.rho0}`);
    assert.strictEqual(thermalSafe.criticalTime, undefined);

    // Violating trajectory: temp spikes to 365.15 K at t = 2.5 s (12 K over 353.15 K = 80 degC)
    const violatingTrajectory = {
      time: new Float64Array([0, 1, 2, 2.5, 3, 4]),
      signals: {
        temp: new Float64Array([300.15, 320.15, 350.15, 365.15, 355.15, 340.15]),
        len: new Float64Array([1.0, 1.1, 1.2, 1.2, 1.1, 1.0]),
        active: new Float64Array([1, 1, 1, 1, 1, 1]),
      },
    };

    const badReport = evaluateSysmlRequirementsAsStl(db, violatingTrajectory);
    assert.strictEqual(badReport.allSatisfied, false);
    assert.strictEqual(badReport.violatedCount, 1);
    assert.ok(badReport.rho0 < 0, `Expected negative rho0, got ${badReport.rho0}`);
    assert.ok(Math.abs(badReport.rho0 - -12) < 1e-9, `Expected rho0=-12, got ${badReport.rho0}`);
    assert.strictEqual(badReport.criticalTime, 2.5);

    const thermalBad = badReport.results.find((r) => r.name === "ThermalLimit")!;
    assert.strictEqual(thermalBad.satisfied, false);
    assert.ok(Math.abs(thermalBad.minMargin - -12) < 1e-9);
    assert.strictEqual(thermalBad.criticalTime, 2.5);
  });

  it("supports Eventually temporal operator, boolean connectives (or/not/implies), and degC signalUnits", async () => {
    const source = `
      package ReachGoalAndCompoundStl {
        part def Controller {
          /* @Eventually */
          assert constraint TargetReached {
            temp >= 75 [degC] and not (err > 5)
          }
          assert constraint CoupledBudget {
            (x + y <= 10) or (override == 1)
          }
        }
      }
    `;

    const db = await parseSysmlToDb(source);

    const report = evaluateSysmlRequirementsAsStl(
      db,
      {
        times: [0, 1, 2, 3],
        signals: {
          temp: [25, 50, 78, 70], // Celsius via signalUnits
          err: [1, 2, 1, 1],
          x: [4, 6, 8, 5],
          y: [3, 3, 4, 2], // at t=2, x+y=12 > 10, but override==1 rescues via OR!
          override: [0, 0, 1, 0],
        },
      },
      {
        signalUnits: { temp: "degC" },
      },
    );

    assert.strictEqual(report.allSatisfied, true);
    const target = report.results.find((r) => r.name === "TargetReached")!;
    assert.strictEqual(target.temporalOperator, "eventually");
    assert.strictEqual(target.satisfied, true);
    // At t=2, temp=78 degC => 78-75=+3, err=1 => 5-1=+4 => min(+3, +4)=+3
    assert.ok(Math.abs(target.rho0 - 3) < 1e-9, `Expected rho0=3, got ${target.rho0}`);

    const budget = report.results.find((r) => r.name === "CoupledBudget")!;
    assert.strictEqual(budget.temporalOperator, "always");
    assert.strictEqual(budget.satisfied, true);
    // At t=2, x+y=12 (-2 margin), override==1 gives -|1-1|=0 => max(-2, 0)=0
    assert.strictEqual(budget.rho0, 0);
  });
});
