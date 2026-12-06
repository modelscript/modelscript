// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

describe("MCP Tools: sysml2_eval, sysml2_verify, sysml2_query, sysml2_verify_contracts, sysml2_verify_stl, sysml2_dse", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (
    server as unknown as {
      _registeredTools: Record<
        string,
        { handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> }
      >;
    }
  )._registeredTools;

  const sampleModel = `
    package McpVerifyDemo {
      private import ScalarValues::*;
      private import ISQ::*;
      private import SI::*;

      part def Wheel {
        attribute mass : MassValue[1] = 10 [kg];
      }
      part def Vehicle {
        part wheels : Wheel[4];
        attribute totalMass : MassValue[1] = sum(wheels.mass);
        attribute third : Real[1] = 1 / 3;
        attribute len : LengthValue[1];
        assert constraint lenRange { len >= 500 [mm] and len <= 2 [m] }
      }
    }
  `;

  it("evaluates exact rationals and provenance via sysml2_eval", async () => {
    const tool = tools["sysml2_eval"];
    assert.ok(tool, "Expected sysml2_eval to be registered");

    const res = await tool.handler({
      source: sampleModel,
      targets: ["McpVerifyDemo::Vehicle::third", "McpVerifyDemo::Vehicle::totalMass"],
      numberFormat: "parens",
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      count: number;
      results: Array<{ name: string; value: string; kind: string; dependencies: unknown[] }>;
    };
    assert.strictEqual(data.count, 2);
    assert.strictEqual(data.results[0]?.value, "0.(3)");
    assert.strictEqual(data.results[1]?.kind, "quantity");
    assert.ok(data.results[1]!.dependencies.length >= 1);
  });

  it("verifies constraints with ranges, solving, and as-written units via sysml2_verify", async () => {
    const tool = tools["sysml2_verify"];
    assert.ok(tool, "Expected sysml2_verify to be registered");

    const res = await tool.handler({
      source: sampleModel,
      ranges: true,
      solve: true,
      valueUnits: "as-written",
      backend: "in-process",
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      satisfiedCount: number;
      violatedCount: number;
      narrowedRanges: Record<string, string>;
    };
    assert.strictEqual(data.satisfiedCount, 1);
    assert.strictEqual(data.violatedCount, 0);
    assert.strictEqual(data.narrowedRanges["len"], "[500, 2000] [mm]");
  });

  it("evaluates ownedFeature / select / istype queries via sysml2_query", async () => {
    const tool = tools["sysml2_query"];
    assert.ok(tool, "Expected sysml2_query to be registered");

    const res = await tool.handler({
      expr: "ownedFeature(McpVerifyDemo::Vehicle)->select { in p; p istype McpVerifyDemo::Wheel }",
      source: sampleModel,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      kind: string;
      value: string;
    };
    assert.strictEqual(data.kind, "sequence");
    assert.ok(data.value.includes("McpVerifyDemo::Wheel"));
  });

  it("supports polyglot externalBindings and emitCertificate on sysml2_verify", async () => {
    const tool = tools["sysml2_verify"];
    assert.ok(tool, "Expected sysml2_verify to be registered");

    const res = await tool.handler({
      source: sampleModel,
      ranges: true,
      solve: true,
      externalBindings: [
        { variable: "len", lo: 1, hi: 1.5, unit: "m", sourceDomain: "cad", sourceElement: "Frame.len" },
      ],
      emitCertificate: true,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      satisfiedCount: number;
      violatedCount: number;
      dimensionConflicts: unknown[];
      certificate: { digest: string; isCertifiedAllSatisfied: boolean; hasViolations: boolean };
    };
    assert.strictEqual(data.satisfiedCount, 1);
    assert.strictEqual(data.violatedCount, 0);
    assert.strictEqual(data.dimensionConflicts.length, 0);
    assert.ok(data.certificate.digest.length === 64);
    assert.strictEqual(data.certificate.isCertifiedAllSatisfied, true);
    assert.strictEqual(data.certificate.hasViolations, false);
  });

  it("verifies polyglot assume-guarantee contracts and synthesizes refinement on mismatch via sysml2_verify_contracts", async () => {
    const tool = tools["sysml2_verify_contracts"];
    assert.ok(tool, "Expected sysml2_verify_contracts to be registered");

    const contractModel = `
      package ContractDemo {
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

    const failRes = await tool.handler({
      source: contractModel,
      externalContracts: [
        {
          componentName: "Modelica_Powertrain_Contract",
          domain: "modelica",
          assumptions: ["ambientTemp <= 40"],
          guarantees: ["mountForce >= 100", "mountForce <= 1800"],
        },
      ],
    });
    assert.ok(!failRes.isError, failRes.content[0]?.text);
    const failData = JSON.parse(failRes.content[0]!.text) as {
      isCertifiedSafe: boolean;
      systemContractName: string;
      domainsEvaluated: string[];
      contractsCount: number;
      compositionProof: { isCompatible: boolean; isRefined: boolean };
      refinements: Array<{
        producerComponent: string;
        consumerComponent: string;
        variable: string;
        suggestedContractClause: string;
        margin: string;
        isProducerRefinable: boolean;
      }>;
      summary: string;
    };
    assert.strictEqual(failData.isCertifiedSafe, false);
    assert.ok(failData.domainsEvaluated.includes("sysml"));
    assert.ok(failData.domainsEvaluated.includes("modelica"));
    assert.strictEqual(failData.contractsCount, 3);
    assert.strictEqual(failData.refinements.length, 1);
    assert.strictEqual(failData.refinements[0]?.producerComponent, "Modelica_Powertrain_Contract");
    assert.strictEqual(failData.refinements[0]?.consumerComponent, "BracketStructuralReq");
    assert.strictEqual(failData.refinements[0]?.suggestedContractClause, "mountForce <= 1500");
    assert.strictEqual(failData.refinements[0]?.margin, "-300");
    assert.strictEqual(failData.refinements[0]?.isProducerRefinable, true);

    const passRes = await tool.handler({
      source: contractModel,
      externalContracts: [
        {
          componentName: "Modelica_Powertrain_Contract",
          domain: "modelica",
          assumptions: ["ambientTemp <= 40"],
          guarantees: ["mountForce >= 100", "mountForce <= 1800", failData.refinements[0]!.suggestedContractClause],
        },
      ],
    });
    assert.ok(!passRes.isError, passRes.content[0]?.text);
    const passData = JSON.parse(passRes.content[0]!.text) as {
      isCertifiedSafe: boolean;
      refinements: unknown[];
      compositionProof: { isCompatible: boolean; isRefined: boolean };
    };
    assert.strictEqual(passData.isCertifiedSafe, true);
    assert.strictEqual(passData.refinements.length, 0);
    assert.strictEqual(passData.compositionProof.isCompatible, true);
    assert.strictEqual(passData.compositionProof.isRefined, true);
  });

  it("evaluates SysML v2 requirements as STL robustness over safe and violating trajectories via sysml2_verify_stl", async () => {
    const tool = tools["sysml2_verify_stl"];
    assert.ok(tool, "Expected sysml2_verify_stl to be registered");

    const stlModel = `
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

    // Safe trajectory (80 degC = 353.15 K)
    const safeRes = await tool.handler({
      source: stlModel,
      times: [0, 1, 2, 3, 4],
      signals: {
        temp: [300.15, 320.15, 343.15, 335.15, 325.15],
        len: [1.2, 1.4, 1.5, 1.4, 1.3],
        active: [1, 1, 1, 1, 1],
      },
      defaultOperator: "Always",
    });
    assert.ok(!safeRes.isError, safeRes.content[0]?.text);
    const safeData = JSON.parse(safeRes.content[0]!.text) as {
      allSatisfied: boolean;
      satisfiedCount: number;
      violatedCount: number;
      rho0: number;
      criticalTime: number | null;
      results: Array<{ name: string; rho0: number; satisfied: boolean; robustnessTrajectory: number[] }>;
    };
    assert.strictEqual(safeData.allSatisfied, true);
    assert.strictEqual(safeData.satisfiedCount, 2);
    assert.strictEqual(safeData.violatedCount, 0);
    assert.ok(safeData.rho0 > 0);
    assert.strictEqual(safeData.criticalTime, null);
    const thermalSafe = safeData.results.find((r) => r.name === "ThermalLimit");
    assert.ok(thermalSafe);
    assert.ok(Math.abs(thermalSafe.rho0 - 0.5) < 1e-9);
    assert.strictEqual(thermalSafe.robustnessTrajectory.length, 5);

    // Violating trajectory: temp = 365.15 K at t = 2.5 (12 K above 353.15 K)
    const badRes = await tool.handler({
      source: stlModel,
      times: [0, 1, 2, 2.5, 3, 4],
      signals: {
        temp: [300.15, 320.15, 350.15, 365.15, 355.15, 340.15],
        len: [1.0, 1.1, 1.2, 1.2, 1.1, 1.0],
        active: [1, 1, 1, 1, 1, 1],
      },
    });
    assert.ok(!badRes.isError, badRes.content[0]?.text);
    const badData = JSON.parse(badRes.content[0]!.text) as {
      allSatisfied: boolean;
      violatedCount: number;
      rho0: number;
      criticalTime: number | null;
      results: Array<{ name: string; satisfied: boolean; rho0: number; criticalTime: number | null }>;
    };
    assert.strictEqual(badData.allSatisfied, false);
    assert.strictEqual(badData.violatedCount, 1);
    assert.ok(Math.abs(badData.rho0 - -12) < 1e-9);
    assert.strictEqual(badData.criticalTime, 2.5);
  });

  it("prunes infeasible discrete and linear configurations via sysml2_dse", async () => {
    const tool = tools["sysml2_dse"];
    assert.ok(tool, "Expected sysml2_dse to be registered");

    const dseModel = `
      package VehicleArchDse {
        attribute def Real;
        enum def EngineChoice { enum V6; enum V8; enum Electric; }
        enum def TransmissionChoice { enum Manual6; enum Auto8; enum SingleSpeed; }
        enum def WheelChoice { enum Alloy17; enum Alloy19; }

        attribute engine : EngineChoice[1];
        attribute transmission : TransmissionChoice[1];
        attribute wheel : WheelChoice[1];
        attribute batteryKwh : Real[1];
        attribute massKg : Real[1];

        assert constraint evDirectDrive {
          (engine == EngineChoice::Electric) implies (transmission == TransmissionChoice::SingleSpeed)
        }
        assert constraint iceMultiGear {
          (engine != EngineChoice::Electric) implies (transmission != TransmissionChoice::SingleSpeed)
        }
        assert constraint noV8Manual {
          not ((engine == EngineChoice::V8) and (transmission == TransmissionChoice::Manual6))
        }
        assert constraint batteryRange {
          batteryKwh >= 0.0 and batteryKwh <= 120.0
        }
        assert constraint evBatteryMin {
          (engine == EngineChoice::Electric) implies (batteryKwh >= 60.0)
        }
        assert constraint nonEvBatteryZero {
          (engine != EngineChoice::Electric) implies (batteryKwh == 0.0)
        }
        assert constraint massBudget {
          massKg >= 1200.0 and massKg <= 2200.0
        }
        assert constraint evMassFloor {
          (engine == EngineChoice::Electric) implies (massKg >= 1600.0 + 4.0 * batteryKwh)
        }
      }
    `;

    const res = await tool.handler({
      source: dseModel,
      maxConfigs: 64,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      feasibleConfigs: Array<{
        id: string;
        discreteValues: Record<string, string | boolean | number>;
        sizingBounds: Record<string, { min?: number; max?: number; isInteger: boolean }>;
      }>;
      prunedCount: number;
      totalCombinationsChecked: number;
      discreteDomains: Array<{ kind: string; name: string }>;
      domains: Record<string, { kind: string; display: string }>;
    };

    assert.strictEqual(data.totalCombinationsChecked, 18);
    assert.strictEqual(data.feasibleConfigs.length, 8);
    assert.strictEqual(data.prunedCount, 10);
    assert.ok(data.discreteDomains.length >= 3);
    assert.ok(data.domains["batteryKwh"]);

    for (const cfg of data.feasibleConfigs) {
      if (cfg.discreteValues["engine"] === "Electric") {
        assert.strictEqual(cfg.discreteValues["transmission"], "SingleSpeed");
        assert.ok((cfg.sizingBounds["batteryKwh"]?.min ?? 0) >= 60);
      } else {
        assert.notStrictEqual(cfg.discreteValues["transmission"], "SingleSpeed");
        assert.strictEqual(cfg.sizingBounds["batteryKwh"]?.min, 0);
        assert.strictEqual(cfg.sizingBounds["batteryKwh"]?.max, 0);
      }
      if (cfg.discreteValues["engine"] === "V8") {
        assert.notStrictEqual(cfg.discreteValues["transmission"], "Manual6");
      }
    }
  });

  it("extracts minimal UNSAT cores via sysml2_verify and solves OMT objectives via sysml2_optimize", async () => {
    const verifyTool = tools["sysml2_verify"];
    const optTool = tools["sysml2_optimize"];
    assert.ok(verifyTool && optTool, "Expected sysml2_verify and sysml2_optimize to be registered");

    const conflictModel = `
      package UnsatCoreMcpDemo {
        private import ScalarValues::*;
        attribute a : Real[1];
        attribute b : Real[1];
        attribute okVar : Real[1];
        assert constraint c1 { okVar >= 0.0 and okVar <= 10.0 }
        assert constraint c2 { a >= 10.0 }
        assert constraint c3 { a + b <= 15.0 }
        assert constraint c4 { b >= 8.0 }
      }
    `;
    const vRes = await verifyTool.handler({
      source: conflictModel,
      ranges: true,
      solve: true,
      unsatCore: true,
    });
    assert.ok(!vRes.isError, vRes.content[0]?.text);
    const vData = JSON.parse(vRes.content[0]!.text) as {
      unsatCore?: { isUnsat: boolean; coreNames: string[] };
    };
    assert.strictEqual(vData.unsatCore?.isUnsat, true);
    assert.deepStrictEqual(vData.unsatCore?.coreNames.slice().sort(), ["c2", "c3", "c4"]);

    const optModel = `
      package OmtMcpDemo {
        private import ScalarValues::*;
        attribute chassisMass : Real[1];
        attribute engineMass : Real[1];
        assert constraint minChassis { chassisMass >= 100.0 }
        assert constraint minEngine { engineMass >= 50.0 }
        assert constraint perfFloor { chassisMass + 2.0 * engineMass >= 250.0 }
      }
    `;
    const oRes = await optTool.handler({
      expr: "chassisMass + engineMass",
      direction: "minimize",
      source: optModel,
    });
    assert.ok(!oRes.isError, oRes.content[0]?.text);
    const oData = JSON.parse(oRes.content[0]!.text) as {
      status: string;
      objectiveValue: string;
      witness: Record<string, string>;
    };
    assert.strictEqual(oData.status, "optimal");
    assert.strictEqual(oData.objectiveValue, "175");
    assert.strictEqual(oData.witness["chassisMass"], "100");
    assert.strictEqual(oData.witness["engineMass"], "75");
  });
});
