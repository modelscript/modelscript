// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeInterproceduralCfa, extractActivityGraphsFromText } from "../src/activity-cfa.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

describe("Apollo 11 SysML v2 Lint Audit Regression Suite", () => {
  it("keeps S3015 catching the real 3-vs-4 argument bug on calculateDeltaV(isp, initialMass, finalMass)", async () => {
    const { parser } = await createWasmParser(sysmlWasm);
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser as any);

    const code = `
      package CalcAudit {
        private import ISQ::*;
        private import ScalarValues::*;

        calc def calculateDeltaV {
          in isp : Real;
          in g0 :> ISQ::acceleration;
          in m0 :> ISQ::mass;
          in mf :> ISQ::mass;
          return deltaV :> ISQ::speed = isp * g0;
        }

        calc def calculateLaunchStageDeltaV {
          in isp : Real;
          in initialMass :> ISQ::mass;
          in finalMass :> ISQ::mass;
          return deltaV :> ISQ::speed = calculateDeltaV(isp, initialMass, finalMass);
        }
      }
    `;

    const uri = "file:///workspace/CalcAudit.sysml";
    ws.register(uri, () => parser.parse(code)?.rootNode as any, code);

    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified, parser.parse(code));
    const db = qe.toQueryDB();

    const caller = db.byName("calculateLaunchStageDeltaV").find((s) => s.ruleName === "CalculationDefinition");
    assert.ok(caller, "calculateLaunchStageDeltaV should be indexed");

    const diags: any[] = [];
    for (const sym of [caller, ...db.childrenOf(caller.id)]) {
      try {
        const res = qe.fetch("lint__invocationAndTriggers", sym.id);
        if (res) {
          diags.push(...(Array.isArray(res) ? res : [res]));
        }
      } catch {
        // Ignore symbols without invocationAndTriggers hook
      }
    }

    const s3015 = diags.find((d) => d.code === 3015);
    assert.ok(s3015, `Expected S3015 argument-count mismatch diagnostic, got: ${JSON.stringify(diags)}`);
    assert.ok(
      s3015.message.includes("calculateDeltaV") && s3015.message.includes("4") && s3015.message.includes("3"),
      `Unexpected S3015 message: ${s3015.message}`,
    );
  });

  it("resolves subsetted :> ISQ::power so powerMargin > 0[W] produces 0 S3003 errors (while 0[m] still errors)", async () => {
    const { parser } = await createWasmParser(sysmlWasm);
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser as any);

    const code = `
      package PowerAnalysisAudit {
        private import ISQ::*;
        private import SI::*;

        analysis def SystemPowerAnalysis {
          out totalPowerGenerated :> ISQ::power;
          out totalPowerLoad :> ISQ::power;
          out powerMargin :> ISQ::power = totalPowerGenerated - totalPowerLoad;

          assert constraint validCheck {
            powerMargin > 0[W]
          }

          assert constraint invalidCheck {
            powerMargin > 0[m]
          }
        }
      }
    `;

    const uri = "file:///workspace/PowerAnalysisAudit.sysml";
    ws.register(uri, () => parser.parse(code)?.rootNode as any, code);

    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified, parser.parse(code));
    const db = qe.toQueryDB();

    const validConstraint = db.byName("validCheck").find((s) => s.ruleName === "AssertConstraintUsage");
    assert.ok(validConstraint, "validCheck AssertConstraintUsage should be indexed");
    const validDiag = qe.fetch("lint__dimensionalConstraint", validConstraint.id);
    assert.strictEqual(
      validDiag,
      null,
      `Expected 0 S3003 errors on powerMargin > 0[W], got: ${JSON.stringify(validDiag)}`,
    );

    const invalidConstraint = db.byName("invalidCheck").find((s) => s.ruleName === "AssertConstraintUsage");
    assert.ok(invalidConstraint, "invalidCheck AssertConstraintUsage should be indexed");
    const invalidDiag = qe.fetch("lint__dimensionalConstraint", invalidConstraint.id) as any;
    assert.ok(invalidDiag, "Expected S3003 error on incompatible powerMargin > 0[m]");
    assert.strictEqual(invalidDiag.code, 3003);
  });

  it("emits 0 S5011/S5004 diagnostics for purely structural action decompositions while preserving them for wired workflows", async () => {
    const { parser } = await createWasmParser(sysmlWasm);
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser as any);

    const code = `
      package StructuralActionAudit {
        item def MissionPlan;
        item def VehicleStatus;
        item def MissionReport;

        action def ExecuteOutboundJourney {
          in launchReadySystem : VehicleStatus;
          out vehicleInLunarOrbit : VehicleStatus;
        }

        action def ConductLunarOperations {
          in vehicleInLunarOrbit : VehicleStatus;
          out returnReadyVehicle : VehicleStatus;
        }

        action def PerformLunarMission {
          in plan : MissionPlan;
          in vehicleSystem : VehicleStatus;
          out finalReport : MissionReport;

          action outbound : ExecuteOutboundJourney;
          action lunarOps : ConductLunarOperations;
        }

        action performMissionUsage : PerformLunarMission {
          action outbound : ExecuteOutboundJourney;
          action lunarOps : ConductLunarOperations;
        }

        action def WiredMissingPinWorkflow {
          in launchReadySystem : VehicleStatus;
          action outbound : ExecuteOutboundJourney;
          action lunarOps : ConductLunarOperations;
          first outbound then lunarOps;
        }
      }
    `;

    const uri = "file:///workspace/StructuralActionAudit.sysml";
    ws.register(uri, () => parser.parse(code)?.rootNode as any, code);

    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified, parser.parse(code));
    const db = qe.toQueryDB();

    // 1. Structural ActionDefinition: 0 S5004 and 0 S5011
    const structuralDef = db.byName("PerformLunarMission").find((s) => s.ruleName === "ActionDefinition");
    assert.ok(structuralDef);
    assert.strictEqual(qe.fetch("lint__activitySoundness", structuralDef.id), null);
    assert.strictEqual(qe.fetch("lint__interproceduralContracts", structuralDef.id), null);

    // 2. Structural ActionUsage: 0 S5004 and 0 S5011
    const structuralUsage = db.byName("performMissionUsage").find((s) => s.ruleName === "ActionUsage");
    assert.ok(structuralUsage);
    assert.strictEqual(qe.fetch("lint__activitySoundness", structuralUsage.id), null);
    assert.strictEqual(qe.fetch("lint__interproceduralContracts", structuralUsage.id), null);

    // 3. Wired workflow with missing required input pins still triggers S5011
    const wiredDef = db.byName("WiredMissingPinWorkflow").find((s) => s.ruleName === "ActionDefinition");
    assert.ok(wiredDef);
    const wiredInterproc = qe.fetch("lint__interproceduralContracts", wiredDef.id) as any;
    assert.ok(wiredInterproc, "Wired workflow with unfulfilled required input pin must trigger S5011");
    assert.strictEqual(wiredInterproc.code, 5011);
    assert.ok(wiredInterproc.message.includes("launchReadySystem"));

    // 4. Direct text-based interprocedural CFA consistency check
    const graphs = extractActivityGraphsFromText(code);
    const resStructural = analyzeInterproceduralCfa(graphs, "PerformLunarMission");
    assert.strictEqual(resStructural.isSound, true);
    assert.strictEqual(resStructural.diagnostics.length, 0);

    const resWired = analyzeInterproceduralCfa(graphs, "WiredMissingPinWorkflow");
    assert.strictEqual(resWired.isSound, false);
    assert.ok(resWired.diagnostics.some((d) => d.rule === "unfulfilled-callee-input"));
  });
});
