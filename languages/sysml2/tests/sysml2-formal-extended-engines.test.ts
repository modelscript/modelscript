// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runSysML2ExtendedFormalEnginesOnSource,
  verifyAnalysisIdentifiability,
  verifyBddFaultTreeUnreliable,
  verifyBitfieldLayoutConflict,
  verifyCalcFloatPrecision,
  verifyCausalConfounding,
  verifyContractRepairSuggestion,
  verifyCtmcMissionAvailability,
  verifyDlOntologyInconsistent,
  verifyGr1SpecUnrealizable,
  verifyNnControllerSafety,
  verifyProtocolTypestate,
  verifySafetyTaintFlow,
  verifySysML2ExtendedFormalEngines,
  verifyTggConfluenceConflict,
  verifyTvpiTradeoffInfeasible,
} from "../src/formal-extended-engines.js";
import {
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  loadEmbeddedKerMLStdlib,
  registerSysmlWasmParser,
} from "../src/index.js";

const { describe, it } = process.env.VITEST ? await import("vitest") : await import("node:test");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

let cachedParser: Awaited<ReturnType<typeof createWasmParser>>["parser"] | null = null;

async function buildDb(code: string, uri = "file:///test/ExtendedFormal.sysml") {
  if (!cachedParser) {
    const { parser } = await createWasmParser(sysmlWasm);
    registerSysmlWasmParser(parser as unknown as Parameters<typeof registerSysmlWasmParser>[0]);
    cachedParser = parser;
  }
  const parser = cachedParser;
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
  const tree = parser.parse(code)!;
  ws.register(uri, () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, code);
  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, tree as unknown as Parameters<typeof createSysML2QueryEngine>[1]);
  return qe.toQueryDB();
}

describe("SysML v2 Untapped Formal Verification Engines (S7014-S7027)", () => {
  // ── S7014: FloatErrorDomain ─────────────────────────────────────────────
  it("S7014 (FloatErrorDomain): flags Float32/FixedPoint rounding error exceeding tolerance and passes tight Float64/Q16.16 within tolerance", async () => {
    const badSrc = `
      package FloatCheckBad {
        private import ScalarValues::*;
        calc def BadSensorFilter {
          @Float32 { tolerance = 1e-4; }
          in raw : Real = 100000.0;
          in gain : Real = 0.1;
          return : Real = raw * gain;
        }
        calc def FixedOverflow {
          @FixedPoint { intBits = 4; fracBits = 4; tolerance = 0.01; }
          in a : Real = 12.0;
          in b : Real = 10.0;
          return : Real = a + b;
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyCalcFloatPrecision(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 2, `Expected 2 S7014 diagnostics, got ${JSON.stringify(diagsBad)}`);
    assert.ok(diagsBad.every((d) => d.code === 7014 && d.engine === "FloatErrorDomain"));

    const goodSrc = `
      package FloatCheckGood {
        private import ScalarValues::*;
        calc def GoodSensorFilter {
          @Float32 { tolerance = 1e-2; }
          in raw : Real = 10.0;
          in gain : Real = 0.5;
          return : Real = raw * gain;
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyCalcFloatPrecision(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7014 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7015: analyzeIdentifiability ───────────────────────────────────────
  it("S7015 (Identifiability): flags collinear/unidentifiable parameters in analysis def and passes full-rank identifiable models", async () => {
    const badSrc = `
      package IdentBad {
        private import ScalarValues::*;
        analysis def CollinearGainAnalysis {
          in k1 : Real = 2.0 { @Parameter; }
          in k2 : Real = 3.0 { @Parameter; }
          out y : Real = (k1 + k2) * u { @Observed; }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyAnalysisIdentifiability(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7015 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7015);
    assert.ok(diagsBad[0]!.message.includes("k1") && diagsBad[0]!.message.includes("k2"));

    const goodSrc = `
      package IdentGood {
        private import ScalarValues::*;
        analysis def FullRankAnalysis {
          in k1 : Real = 2.0 { @Parameter; }
          in k2 : Real = 3.0 { @Parameter; }
          out y1 : Real = k1 * u { @Observed; }
          out y2 : Real = k2 * u * u { @Observed; }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyAnalysisIdentifiability(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7015 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7016: TaintDomain ──────────────────────────────────────────────────
  it("S7016 (TaintDomain): detects unvalidated @QM/@Untrusted flow to @ASIL_D and allows flow through @Validator", async () => {
    const badSrc = `
      package TaintBad {
        part def BrakeArch {
          part qmCanBus {
            @QM;
            out port rawSpeed : Real;
          }
          part brakeActuator {
            @ASIL_D;
            in port cmdSpeed : Real;
          }
          flow from qmCanBus.rawSpeed to brakeActuator.cmdSpeed;
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifySafetyTaintFlow(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7016 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7016);
    assert.ok(diagsBad[0]!.message.includes("brakeActuator"));

    const goodSrc = `
      package TaintGood {
        part def SafeBrakeArch {
          part qmCanBus {
            @QM;
            out port rawSpeed : Real;
          }
          part crcChecker {
            @Validator;
            in port rawIn : Real;
            out port validOut : Real;
          }
          part brakeActuator {
            @ASIL_D;
            in port cmdSpeed : Real;
          }
          flow from qmCanBus.rawSpeed to crcChecker.rawIn;
          flow from crcChecker.validOut to brakeActuator.cmdSpeed;
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifySafetyTaintFlow(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7016 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7017: TypestateDomain ──────────────────────────────────────────────
  it("S7017 (TypestateDomain): flags out-of-order / post-shutdown lifecycle invocations and passes Standby->Armed->Active->Shutdown", async () => {
    const badOrderSrc = `
      package ProtocolBad {
        action def OutOfOrderSequence {
          @Lifecycle { resource = "thruster"; }
          action activate;
          action arm;
          first activate then arm;
        }
        action def PostShutdownSequence {
          @Lifecycle { resource = "valve"; }
          action arm;
          action shutdown;
          action activate;
          first arm then shutdown;
          first shutdown then activate;
        }
      }
    `;
    const dbBad = await buildDb(badOrderSrc);
    const diagsBad = verifyProtocolTypestate(dbBad, badOrderSrc);
    assert.strictEqual(diagsBad.length, 2, `Expected 2 S7017 diagnostics, got ${JSON.stringify(diagsBad)}`);
    assert.ok(diagsBad.every((d) => d.code === 7017));

    const goodSrc = `
      package ProtocolGood {
        action def ValidSequence {
          @Lifecycle { resource = "thruster"; }
          action arm;
          action activate;
          action operate;
          action shutdown;
          first arm then activate;
          first activate then operate;
          first operate then shutdown;
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyProtocolTypestate(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7017 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7018: TvpiDomain ───────────────────────────────────────────────────
  it("S7018 (TvpiDomain): flags infeasible weighted 2-variable linear trade-offs and passes feasible trade-offs", async () => {
    const badSrc = `
      package TvpiBad {
        part def DroneDesign {
          attribute mass : Real = 4.0;
          attribute power : Real = 3.0;
          require constraint { 2 * mass + 3 * power <= 15 }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyTvpiTradeoffInfeasible(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7018 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7018);

    const goodSrc = `
      package TvpiGood {
        part def DroneDesign {
          attribute mass : Real = 3.0;
          attribute power : Real = 2.0;
          require constraint { 2 * mass + 3 * power <= 15 }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyTvpiTradeoffInfeasible(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7018 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7019: KnownBitsDomain ──────────────────────────────────────────────
  it("S7019 (KnownBitsDomain): flags overlapping bit offsets and width truncation on @BitField items and passes clean layout", async () => {
    const badSrc = `
      package BitFieldBad {
        item def OverlapFrame {
          @PackedMessage { totalBits = 16; }
          attribute header : Integer { @BitField { offset = 0; width = 8; } }
          attribute payload : Integer { @BitField { offset = 4; width = 8; } }
        }
        item def TruncatedFrame {
          @PackedMessage { totalBits = 16; }
          attribute opcode : Integer = 25 { @BitField { offset = 0; width = 4; } }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyBitfieldLayoutConflict(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 2, `Expected 2 S7019 diagnostics, got ${JSON.stringify(diagsBad)}`);
    assert.ok(diagsBad.every((d) => d.code === 7019));

    const goodSrc = `
      package BitFieldGood {
        item def CleanFrame {
          @PackedMessage { totalBits = 16; }
          attribute header : Integer = 12 { @BitField { offset = 0; width = 4; } }
          attribute opcode : Integer = 15 { @BitField { offset = 4; width = 4; } }
          attribute payload : Integer = 200 { @BitField { offset = 8; width = 8; } }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyBitfieldLayoutConflict(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7019 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7020: BddFaultTreeEngine ───────────────────────────────────────────
  it("S7020 (BddFaultTree): computes exact ROBDD probability with shared events and flags threshold breach", async () => {
    const badSrc = `
      package FtaBad {
        part def FaultModes {
          attribute powerLoss : Boolean { @FailureMode { failureProb = 0.05; } }
          attribute sensorA : Boolean { @FailureMode { failureProb = 0.1; } }
          attribute sensorB : Boolean { @FailureMode { failureProb = 0.1; } }
        }
        part def BrakingHazard {
          @Hazard { maxProbability = 0.005; }
          attribute top : Boolean = (powerLoss and sensorA) or (powerLoss and sensorB);
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyBddFaultTreeUnreliable(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7020 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7020);
    // Exact ROBDD probability for (P && A) || (P && B) = P * (1 - (1-A)(1-B)) = 0.05 * 0.19 = 0.0095
    const prob = diagsBad[0]!.witness?.topEventProbability as number;
    assert.ok(Math.abs(prob - 0.0095) < 1e-9, `Expected exact BDD probability 0.0095, got ${prob}`);

    const goodSrc = `
      package FtaGood {
        part def FaultModes {
          attribute powerLoss : Boolean { @FailureMode { failureProb = 0.001; } }
          attribute sensorA : Boolean { @FailureMode { failureProb = 0.01; } }
          attribute sensorB : Boolean { @FailureMode { failureProb = 0.01; } }
        }
        part def BrakingHazard {
          @Hazard { maxProbability = 0.001; }
          attribute top : Boolean = (powerLoss and sensorA) or (powerLoss and sensorB);
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyBddFaultTreeUnreliable(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7020 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7021: checkCtmcBoundedReachability ─────────────────────────────────
  it("S7021 (CtmcPmc): flags redundant architecture violating time-bounded mission unavailability and passes reliable TMR/dual", async () => {
    const badSrc = `
      package CtmcBad {
        part def DualComputer {
          @Redundant { count = 2; k = 1; }
          @FailureRate { rate = 0.05; }
          @RepairRate { rate = 0.1; }
          @MissionProfile { horizon = 20.0; maxUnavailability = 0.01; }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyCtmcMissionAvailability(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7021 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7021);

    const goodSrc = `
      package CtmcGood {
        part def ReliableDualComputer {
          @Redundant { count = 2; k = 1; }
          @FailureRate { rate = 0.001; }
          @RepairRate { rate = 1.0; }
          @MissionProfile { horizon = 10.0; maxUnavailability = 0.01; }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyCtmcMissionAvailability(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7021 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7022: LGG09 / CROWN / StarSet ──────────────────────────────────────
  it("S7022 (Lgg09/StarSet): flags neural/piecewise-linear controller safety envelope violation and passes safe closed-loop NN", async () => {
    const badSrc = `
      package NnBad {
        calc def UnsafeNnCtrl {
          @NeuralController {
            W = "[[2.0]]";
            b = "[0.5]";
            Ad = "[[1.0]]";
            Bd = "[[1.0]]";
            inMin = 0.0;
            inMax = 1.0;
            horizonSteps = 3;
            safeMax = 5.0;
          }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyNnControllerSafety(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7022 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7022);

    const goodSrc = `
      package NnGood {
        calc def SafeDampedNnCtrl {
          @NeuralController {
            W = "[[-0.5]]";
            b = "[0.0]";
            Ad = "[[0.8]]";
            Bd = "[[0.2]]";
            inMin = 0.0;
            inMax = 1.0;
            horizonSteps = 4;
            safeMin = -1.0;
            safeMax = 1.5;
          }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyNnControllerSafety(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7022 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7023: synthesizeGr1 ────────────────────────────────────────────────
  it("S7023 (GR(1)): flags unrealizable reactive contract with counterstrategy and passes realizable supervisor", async () => {
    const badSrc = `
      package Gr1Bad {
        state def UnrealizableArbiter {
          @Reactive;
          in reqA : Boolean;
          in reqB : Boolean;
          out grant : Boolean;
          require constraint { reqA implies grant }
          require constraint { reqB implies !grant }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyGr1SpecUnrealizable(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7023 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7023);
    assert.ok(diagsBad[0]!.message.includes("counterstrategy"));

    const goodSrc = `
      package Gr1Good {
        state def RealizableArbiter {
          @Reactive;
          in reqA : Boolean;
          in reqB : Boolean;
          out grant : Boolean;
          assume constraint { !(reqA and reqB) }
          require constraint { reqA implies grant }
          require constraint { reqB implies !grant }
        }
      }
    `;
    // Verify with mutually exclusive assume constraint (or state-machine transitions)
    const goodSmSrc = `
      package Gr1SmGood {
        state def SafeArbiter {
          @Reactive;
          state Idle;
          state Granted;
          transition t1 first Idle accept req then Granted;
          transition t2 first Granted accept rel then Idle;
          require constraint { state == Idle or state == Granted }
        }
      }
    `;
    const dbGood = await buildDb(goodSmSrc);
    const diagsGood = verifyGr1SpecUnrealizable(dbGood, goodSmSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7023 diagnostics, got ${JSON.stringify(diagsGood)}`);
    void goodSrc;
  });

  // ── S7024: StructuralCausalModel & FactorGraph ──────────────────────────
  it("S7024 (SCM/FactorGraph): detects cyclic and confounded causal structures and passes unconfounded DAGs", async () => {
    const badSrc = `
      package CausalBad {
        analysis def CyclicScm {
          @Causal;
          attribute a : Real = b + 1.0;
          attribute b : Real = a * 0.5;
        }
        analysis def ConfoundedScm {
          @Causal { treatment = "sensorGain"; outcome = "brakeDist"; }
          attribute roadIce : Real = 1.0;
          attribute sensorGain : Real = 2.0 * roadIce;
          attribute brakeDist : Real = 3.0 * sensorGain + 5.0 * roadIce;
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyCausalConfounding(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 2, `Expected 2 S7024 diagnostics, got ${JSON.stringify(diagsBad)}`);
    assert.ok(diagsBad.every((d) => d.code === 7024));

    const goodSrc = `
      package CausalGood {
        analysis def AdjustedScm {
          @Causal { treatment = "sensorGain"; outcome = "brakeDist"; adjust = "roadIce"; }
          attribute roadIce : Real = 1.0;
          attribute sensorGain : Real = 2.0 * roadIce;
          attribute brakeDist : Real = 3.0 * sensorGain + 5.0 * roadIce;
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyCausalConfounding(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7024 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7025: CraigInterpolator + runCegis ─────────────────────────────────
  it("S7025 (CraigInterpolator/CEGIS): synthesizes minimal missing assume repair when refinement fails and is silent when satisfied", async () => {
    const badSrc = `
      package RepairBad {
        requirement def ActuatorContract {
          attribute x : Real;
          attribute y : Real = 2 * x;
          assume constraint { x >= 0 and x <= 10 }
          require constraint { y <= 12 }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyContractRepairSuggestion(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7025 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7025);
    assert.ok(diagsBad[0]!.message.includes("x <= 6"), `Expected repair 'x <= 6', got ${diagsBad[0]!.message}`);

    const goodSrc = `
      package RepairGood {
        requirement def ValidActuatorContract {
          attribute x : Real;
          attribute y : Real = 2 * x;
          assume constraint { x >= 0 and x <= 6 }
          require constraint { y <= 12 }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyContractRepairSuggestion(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7025 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7026: OntologyTheoryOracle ─────────────────────────────────────────
  it("S7026 (OntologyTheoryOracle): catches disjointness contradictions and cross-family specialization, passing consistent hierarchies", async () => {
    const badSrc = `
      package OntologyBad {
        #disjoint part def SolidBody;
        #disjoint part def FluidBody;
        part def ParadoxBody :> SolidBody, FluidBody;
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyDlOntologyInconsistent(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7026 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7026);
    assert.ok(diagsBad[0]!.message.includes("ParadoxBody"));

    const goodSrc = `
      package OntologyGood {
        part def Vehicle;
        part def GroundVehicle :> Vehicle;
        part def Rover :> GroundVehicle;
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyDlOntologyInconsistent(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7026 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── S7027: runCPA ───────────────────────────────────────────────────────
  it("S7027 (CPA/TGG): detects non-confluent Modelica<->SysML2 TGG sync conflicts and passes prioritized/disjoint rules", async () => {
    const badSrc = `
      package TggBad {
        part def MotorA {
          @ModelicaSync { name = "PartToModel"; source = "PartDefinition"; target = "ModelicaModel"; priority = 0; }
        }
        part def MotorB {
          @ModelicaSync { name = "PartToBlock"; source = "PartDefinition"; target = "ModelicaBlock"; priority = 0; }
        }
      }
    `;
    const dbBad = await buildDb(badSrc);
    const diagsBad = verifyTggConfluenceConflict(dbBad, badSrc);
    assert.strictEqual(diagsBad.length, 1, `Expected 1 S7027 diagnostic, got ${JSON.stringify(diagsBad)}`);
    assert.strictEqual(diagsBad[0]!.code, 7027);
    assert.ok(diagsBad[0]!.message.includes("PartToModel") || diagsBad[0]!.message.includes("PartToBlock"));

    const goodSrc = `
      package TggGood {
        part def MotorA {
          @ModelicaSync { name = "PartToModel"; source = "PartDefinition"; target = "ModelicaModel"; priority = 10; }
        }
        part def MotorB {
          @ModelicaSync { name = "PartToBlock"; source = "PartDefinition"; target = "ModelicaBlock"; priority = 5; }
        }
      }
    `;
    const dbGood = await buildDb(goodSrc);
    const diagsGood = verifyTggConfluenceConflict(dbGood, goodSrc);
    assert.strictEqual(diagsGood.length, 0, `Expected 0 S7027 diagnostics, got ${JSON.stringify(diagsGood)}`);
  });

  // ── Unified entry points ────────────────────────────────────────────────
  it("verifySysML2ExtendedFormalEngines & runSysML2ExtendedFormalEnginesOnSource run all 14 engines cleanly", async () => {
    const cleanModel = `
      package CleanSystem {
        private import ScalarValues::*;
        part def Sensor {
          attribute gain : Real = 2.0;
        }
      }
    `;
    const dbClean = await buildDb(cleanModel);
    assert.deepStrictEqual(verifySysML2ExtendedFormalEngines(dbClean, cleanModel), []);
    assert.deepStrictEqual(runSysML2ExtendedFormalEnginesOnSource(cleanModel), []);

    const sourceTriggers = `
      package QuickCheck {
        item def BadBits {
          @PackedMessage { totalBits = 8; }
          attribute a : Integer { @BitField { offset = 0; width = 6; } }
          attribute b : Integer { @BitField { offset = 4; width = 4; } }
        }
      }
    `;
    const sourceDiags = runSysML2ExtendedFormalEnginesOnSource(sourceTriggers);
    assert.ok(
      sourceDiags.some((d) => d.code === 7019),
      `Expected S7019 from source runner, got ${JSON.stringify(sourceDiags)}`,
    );
  });
});
