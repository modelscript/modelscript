// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import {
  generatePolyglotVerificationCertificate,
  runArchitectureFeasibleDse,
  solveFeasibleSysmlConfigurations,
  verifyPolyglotCertificate,
} from "../src/polyglot-dse-proof-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function loadModelDb(source: string, uri = "file:///workspace/PolyglotDseProofTest.sysml") {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  ws.register(
    uri,
    () => {
      const tree = parser.parse(source);
      return tree ? (tree.rootNode as any) : null;
    },
    source,
  );
  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (s, e, entry) => (entry?.resourceId === uri ? source.slice(s, e) : null),
    getNode: () => null,
  });
  return qe.toQueryDB();
}

describe("Track 4: Architecture-Feasible Polyglot DSE & Cryptographic Proof Certificates", () => {
  it("enumerates feasible Enum + linear QF_LRA/QF_LIA configurations and prunes infeasible ones", async () => {
    const src = `
      package VehicleArch {
        attribute def Real;
        attribute def Integer;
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

    const db = await loadModelDb(src);
    const solved = await solveFeasibleSysmlConfigurations(db);

    // Total discrete combos: 3 (Engine) * 3 (Transmission) * 2 (Wheel) = 18
    // Feasible (Engine, Transmission) pairs:
    //   (V6, Manual6), (V6, Auto8), (V8, Auto8), (Electric, SingleSpeed) -> 4 pairs * 2 wheels = 8 feasible
    // Pruned: 18 - 8 = 10
    assert.strictEqual(solved.totalCombinationsChecked, 18);
    assert.strictEqual(solved.feasibleConfigs.length, 8);
    assert.strictEqual(solved.prunedCount, 10);

    for (const cfg of solved.feasibleConfigs) {
      const eng = cfg.discreteValues["engine"];
      const tr = cfg.discreteValues["transmission"];
      if (eng === "Electric") {
        assert.strictEqual(tr, "SingleSpeed");
        assert.ok((cfg.sizingBounds["batteryKwh"]?.min ?? 0) >= 60);
      } else {
        assert.notStrictEqual(tr, "SingleSpeed");
        assert.strictEqual(cfg.sizingBounds["batteryKwh"]?.min, 0);
        assert.strictEqual(cfg.sizingBounds["batteryKwh"]?.max, 0);
      }
      if (eng === "V8") {
        assert.notStrictEqual(tr, "Manual6");
      }
    }
  });

  it("prunes infeasible discrete and linear-bound candidates BEFORE invoking DSE evaluate callback", async () => {
    const src = `
      package DroneTradeStudy {
        attribute def Real;
        enum def PropulsionChoice { enum Gas; enum Electric; }
        enum def GearboxChoice { enum MultiSpeed; enum DirectDrive; }

        attribute propulsion : PropulsionChoice[1];
        attribute gearbox : GearboxChoice[1];
        attribute batteryKwh : Real[1];
        attribute structuralMass : Real[1];

        assert constraint propGearCouple1 {
          (propulsion == PropulsionChoice::Electric) implies (gearbox == GearboxChoice::DirectDrive)
        }
        assert constraint propGearCouple2 {
          (propulsion == PropulsionChoice::Gas) implies (gearbox == GearboxChoice::MultiSpeed)
        }
        assert constraint boundsRule {
          batteryKwh >= 20.0 and batteryKwh <= 100.0 and structuralMass >= 100.0 and structuralMass <= 300.0
        }
        assert constraint coupledLinearLimit {
          2.0 * batteryKwh + structuralMass <= 350.0
        }
      }
    `;

    const db = await loadModelDb(src);
    const evaluatedCalls: Array<Record<string, number>> = [];

    const result = await runArchitectureFeasibleDse(db, {
      name: "DroneArchDSE",
      sampleCount: 30,
      seed: 2026,
      parameters: [
        // Deliberately span full discrete indices (0..1 x 0..1) and out-of-bounds continuous ranges
        { name: "propulsion", min: 0, max: 1, isInteger: true },
        { name: "gearbox", min: 0, max: 1, isInteger: true },
        { name: "batteryKwh", min: 0.0, max: 150.0 },
        { name: "structuralMass", min: 50.0, max: 400.0 },
      ],
      objectives: [
        { name: "totalMass", direction: "minimize", weight: 1.0 },
        { name: "endurance", direction: "maximize", weight: 1.5 },
      ],
      evaluate: (params) => {
        evaluatedCalls.push({ ...params });

        // STRICT ASSERTION: evaluate MUST NEVER be called on infeasible discrete combos or linear violations!
        const isElectricDirect = params["propulsion"] === 1 && params["gearbox"] === 1;
        const isGasMulti = params["propulsion"] === 0 && params["gearbox"] === 0;
        assert.ok(
          isElectricDirect || isGasMulti,
          `Evaluator invoked on infeasible discrete pair: propulsion=${params["propulsion"]}, gearbox=${params["gearbox"]}`,
        );
        assert.ok(
          params["batteryKwh"]! >= 20 - 1e-9 && params["batteryKwh"]! <= 100 + 1e-9,
          `Evaluator invoked with out-of-bounds batteryKwh=${params["batteryKwh"]}`,
        );
        assert.ok(
          params["structuralMass"]! >= 100 - 1e-9 && params["structuralMass"]! <= 300 + 1e-9,
          `Evaluator invoked with out-of-bounds structuralMass=${params["structuralMass"]}`,
        );
        assert.ok(
          2.0 * params["batteryKwh"]! + params["structuralMass"]! <= 350.0 + 1e-9,
          `Evaluator invoked on violated coupled linear constraint: 2*${params["batteryKwh"]}+${params["structuralMass"]}`,
        );

        const totalMass = params["structuralMass"]! + 1.8 * params["batteryKwh"]!;
        const efficiencyBoost = params["propulsion"] === 1 ? 1.25 : 1.0;
        const endurance = (params["batteryKwh"]! * efficiencyBoost) / (0.01 * totalMass);
        return { totalMass, endurance };
      },
    });

    assert.ok(
      result.prunedDiscreteConfigsCount === 2,
      `Expected 2 discrete configs pruned, got ${result.prunedDiscreteConfigsCount}`,
    );
    assert.ok(result.prunedSamplesCount > 0, "Expected out-of-bounds / infeasible LHS samples to be pruned");
    assert.ok(result.prunedByFormalConstraintsCount > 2);
    assert.strictEqual(result.evaluatedCount, evaluatedCalls.length);
    assert.ok(result.evaluatedCount > 0, "Expected feasible designs to be evaluated");
    assert.ok(result.paretoFrontier.length > 0, "Expected non-empty Pareto frontier");
    assert.ok(result.recommendedCandidate !== undefined, "Expected TOPSIS recommended candidate");
    assert.ok((result.recommendedCandidate!.topsisScore ?? 0) > 0);

    // Every Pareto candidate must carry valid discreteConfig metadata
    for (const c of result.paretoFrontier) {
      assert.strictEqual(c.isFeasible, true);
      assert.ok(c.discreteConfig !== undefined);
    }
  });

  it("never invokes evaluate when SysML v2 constraints are globally unsatisfiable", async () => {
    const src = `
      package UnsatArch {
        attribute def Real;
        enum def Mode { enum Low; enum High; }
        attribute mode : Mode[1];
        attribute power : Real[1];

        assert constraint c1 { power >= 100.0 }
        assert constraint c2 { power <= 50.0 }
      }
    `;
    const db = await loadModelDb(src);
    let evalCount = 0;

    const result = await runArchitectureFeasibleDse(db, {
      sampleCount: 12,
      parameters: [
        { name: "mode", min: 0, max: 1, isInteger: true },
        { name: "power", min: 0, max: 200 },
      ],
      objectives: [{ name: "power", direction: "minimize" }],
      evaluate: (p) => {
        evalCount++;
        return { power: p["power"]! };
      },
    });

    assert.strictEqual(evalCount, 0);
    assert.strictEqual(result.evaluatedCount, 0);
    assert.strictEqual(result.feasibleConfigurations.length, 0);
    assert.strictEqual(result.paretoFrontier.length, 0);
    assert.strictEqual(result.recommendedCandidate, undefined);
    assert.ok(result.prunedByFormalConstraintsCount >= 2);
  });

  it("generates a cryptographic DigitalThreadProofManifest and detects artifact or verdict tampering", async () => {
    const sysmlSrc = `
      package RoverPower {
        private import ISQ::*;
        private import SI::*;
        attribute def Real;
        enum def BatteryChem { enum LiIon; enum LiFePO4; }

        part def Rover {
          attribute chassisMass : MassValue;
          attribute batteryMass : MassValue;
          attribute totalMass : MassValue;
        }

        part rover1 : Rover {
          attribute :>> chassisMass = 120 [kg];
          attribute :>> batteryMass = 30 [kg];
          attribute :>> totalMass = chassisMass + batteryMass;
          satisfy massReq by rover1;
        }

        requirement massReq {
          subject r : Rover;
          require constraint { r.totalMass <= 160 [kg] }
        }

        attribute chem : BatteryChem[1];
        attribute busVoltage : Real[1];

        assert constraint voltageWindow {
          busVoltage >= 24.0 and busVoltage <= 48.0
        }
        assert constraint chemChoice {
          chem == BatteryChem::LiIon or chem == BatteryChem::LiFePO4
        }
      }
    `;

    const modelicaSrc = `
      model RoverThermal
        parameter Real C = 450.0;
        Real T(start = 293.15);
      equation
        C * der(T) = 15.0 - 0.5 * (T - 293.15);
      end RoverThermal;
    `;
    const cadSrc = `
      // Rover battery enclosure parametric OpenSCAD
      module enclosure(w=300, d=200, h=120) {
        cube([w, d, h]);
      }
      enclosure();
    `;
    const svSrc = `
      module bms_cutoff(input logic clk, input logic overtemp, output logic relay_open);
        always_ff @(posedge clk) relay_open <= overtemp;
      endmodule
    `;

    const db = await loadModelDb(sysmlSrc, "file:///workspace/RoverPower.sysml");
    const hmacSecret = "track4-signing-secret-key-2026";

    const artifacts = [
      { domain: "sysml", pathOrUri: "file:///workspace/RoverPower.sysml", content: sysmlSrc },
      { domain: "modelica", pathOrUri: "file:///workspace/RoverThermal.mo", content: modelicaSrc },
      { domain: "scad", pathOrUri: "file:///workspace/Enclosure.scad", content: cadSrc },
      { domain: "sv", pathOrUri: "file:///workspace/bms_cutoff.sv", content: svSrc },
    ];

    const cert = await generatePolyglotVerificationCertificate(db, {
      modelName: "RoverPowerThread",
      gitCommitSha: "deadbeef12345678",
      artifacts,
      evaluatedTargets: ["RoverPower::rover1::totalMass"],
      signWithHmacSecret: hmacSecret,
    });

    assert.strictEqual(cert.hasViolations, false);
    assert.strictEqual(cert.isCertifiedAllSatisfied, true);
    assert.strictEqual(cert.manifest.isCertifiedCompliant, true);
    assert.strictEqual(cert.digest, cert.manifest.compositeRootHash);
    assert.strictEqual(cert.manifest.gitCommitSha, "deadbeef12345678");
    assert.ok(cert.manifest.hmacSignature && cert.manifest.hmacSignature.length === 64);

    // Verify provenance graph from EvaluationReport.dependencies
    const evalTargets = cert.manifest.polyglotCertificate?.evaluationTargets ?? [];
    assert.strictEqual(evalTargets.length, 1);
    assert.strictEqual(evalTargets[0]!.value, "150 [kg]");
    const depNames = evalTargets[0]!.dependencies.map((d) => d.qualifiedName);
    assert.ok(depNames.some((n) => n.endsWith("totalMass")));
    assert.ok(depNames.some((n) => n.endsWith("chassisMass")));
    assert.ok(depNames.some((n) => n.endsWith("batteryMass")));

    // Verify ProofManifestGenerator directly and via verifyPolyglotCertificate
    assert.strictEqual(ProofManifestGenerator.verifyManifest(cert.manifest).isValid, true);

    const artifactContents = {
      "file:///workspace/RoverPower.sysml": sysmlSrc,
      "file:///workspace/RoverThermal.mo": modelicaSrc,
      "file:///workspace/Enclosure.scad": cadSrc,
      "file:///workspace/bms_cutoff.sv": svSrc,
    };
    assert.deepStrictEqual(verifyPolyglotCertificate(cert.manifest, artifactContents, hmacSecret), { valid: true });

    // 1. Tamper with Modelica artifact content
    const tamperedMo = verifyPolyglotCertificate(
      cert.manifest,
      { ...artifactContents, "file:///workspace/RoverThermal.mo": modelicaSrc + "\n// tampered" },
      hmacSecret,
    );
    assert.strictEqual(tamperedMo.valid, false);
    assert.ok(tamperedMo.reason?.includes("RoverThermal.mo"));

    // 2. Tamper with CAD artifact content
    const tamperedCad = verifyPolyglotCertificate(
      cert.manifest,
      { ...artifactContents, "file:///workspace/Enclosure.scad": cadSrc.replace("300", "999") },
      hmacSecret,
    );
    assert.strictEqual(tamperedCad.valid, false);

    // 3. Tamper with HMAC secret
    const wrongHmac = verifyPolyglotCertificate(cert.manifest, artifactContents, "wrong-secret");
    assert.strictEqual(wrongHmac.valid, false);

    // 4. Tamper with a manifest item's verificationStatus
    const clonedForStatusTamper = structuredClone(cert.manifest);
    clonedForStatusTamper.items[0]!.verificationStatus = "FALSIFIED";
    const tamperedStatus = verifyPolyglotCertificate(clonedForStatusTamper, artifactContents);
    assert.strictEqual(tamperedStatus.valid, false);

    // 5. Tamper with a serialized constraint verdict inside polyglotCertificate
    const clonedForVerdictTamper = structuredClone(cert.manifest);
    clonedForVerdictTamper.polyglotCertificate!.constraints[0]!.verdict = "violated";
    const tamperedVerdict = verifyPolyglotCertificate(clonedForVerdictTamper, artifactContents);
    assert.strictEqual(tamperedVerdict.valid, false);
  });

  it("marks certificate non-compliant on violated SysML v2 constraints and rejects falsification tampering", async () => {
    const violatedSrc = `
      package ViolatedModel {
        attribute def Real;
        attribute x : Real[1] = 250.0;
        assert constraint maxLimit { x <= 200.0 }
      }
    `;
    const db = await loadModelDb(violatedSrc, "file:///workspace/ViolatedModel.sysml");
    const cert = await generatePolyglotVerificationCertificate(db, {
      modelName: "ViolatedCheck",
      artifacts: [{ domain: "sysml", pathOrUri: "file:///workspace/ViolatedModel.sysml", content: violatedSrc }],
    });

    assert.strictEqual(cert.hasViolations, true);
    assert.strictEqual(cert.isCertifiedAllSatisfied, false);
    assert.strictEqual(cert.manifest.isCertifiedCompliant, false);
    assert.strictEqual(verifyPolyglotCertificate(cert.manifest).valid, true);

    // Attempt to forge compliance flag or item status from FALSIFIED -> CERTIFIED_SAFE
    const forged = structuredClone(cert.manifest);
    forged.isCertifiedCompliant = true;
    for (const item of forged.items) {
      if (item.verificationStatus === "FALSIFIED") {
        item.verificationStatus = "CERTIFIED_SAFE";
      }
    }
    const forgedCheck = verifyPolyglotCertificate(forged);
    assert.strictEqual(forgedCheck.valid, false);
  });

  it("enforces bounded Integer + Boolean variability and continuous linear constraints before DSE evaluate", async () => {
    const src = `
      package BatteryPackSizing {
        attribute def Real;
        attribute def Integer;
        attribute def Boolean;

        attribute seriesCells : Integer[1];
        attribute liquidCooled : Boolean[1];
        attribute cellWidthMm : Real[1];

        assert constraint cellCountRange {
          seriesCells >= 4 and seriesCells <= 8
        }
        assert constraint coolingRule {
          (seriesCells >= 7) implies liquidCooled
        }
        assert constraint packagingLimit {
          seriesCells * 10.0 + cellWidthMm <= 100.0 and cellWidthMm >= 15.0
        }
      }
    `;

    const db = await loadModelDb(src, "file:///workspace/BatteryPackSizing.sysml");
    const solved = await solveFeasibleSysmlConfigurations(db, { enumerateBoundedIntegers: true });
    // seriesCells in {4,5,6} * {false,true} = 6; seriesCells in {7,8} * {true} = 2 => 8 feasible, 2 pruned
    assert.strictEqual(solved.feasibleConfigs.length, 8);
    assert.strictEqual(solved.prunedCount, 2);

    const evalInputs: Array<Record<string, number>> = [];
    const dseRes = await runArchitectureFeasibleDse(db, {
      sampleCount: 24,
      seed: 77,
      solveOptions: { enumerateBoundedIntegers: true },
      parameters: [
        { name: "seriesCells", min: 2, max: 10, isInteger: true },
        { name: "liquidCooled", min: 0, max: 1, isInteger: true },
        { name: "cellWidthMm", min: 5.0, max: 80.0 },
      ],
      objectives: [
        { name: "packLengthMm", direction: "minimize" },
        { name: "capacityScore", direction: "maximize" },
      ],
      evaluate: (p) => {
        evalInputs.push({ ...p });
        assert.ok(p["seriesCells"]! >= 4 && p["seriesCells"]! <= 8);
        if (p["seriesCells"]! >= 7) {
          assert.strictEqual(p["liquidCooled"], 1);
        }
        assert.ok(p["cellWidthMm"]! >= 15.0 - 1e-9);
        assert.ok(p["seriesCells"]! * 10.0 + p["cellWidthMm"]! <= 100.0 + 1e-9);
        return {
          packLengthMm: p["seriesCells"]! * 10.0 + p["cellWidthMm"]!,
          capacityScore: p["seriesCells"]! * p["cellWidthMm"]! * (p["liquidCooled"] ? 1.15 : 1.0),
        };
      },
    });

    assert.strictEqual(dseRes.evaluatedCount, evalInputs.length);
    assert.ok(dseRes.evaluatedCount > 0);
    assert.ok(dseRes.prunedByFormalConstraintsCount >= 2);
    assert.ok(dseRes.paretoFrontier.length > 0);
  });
});
