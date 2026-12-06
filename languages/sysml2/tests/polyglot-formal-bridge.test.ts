// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import { Rational } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import { formatPropagatedDomain } from "../src/interval-propagator.js";
import {
  convertUnitValue,
  getFeatureUnitDimension,
  propagatePolyglotIntervals,
  runPolyglotCegarVerification,
  type ExternalPolyglotBinding,
  type PolyglotOracle,
} from "../src/polyglot-formal-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function loadModelDb(source: string) {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///workspace/PolyglotBridgeTest.sysml";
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

describe("Polyglot Exact-Rational Digital Thread Propagation & Tiered CEGAR Waterfall", () => {
  it("converts exact units across domains (500 [mm] SysML2 + 0.5 [m] Modelica) and flags 10 [kg] vs LengthValue dimension conflict", async () => {
    const src = `
      package UnitThread {
        private import ISQ::*;
        private import SI::*;
        attribute beamLen : LengthValue[1] = 500 [mm];
        attribute stroke : LengthValue[1];
        assert constraint strokeRange { stroke >= 200 [mm] and stroke <= 800 [mm] }
        assert constraint beamMatch { beamLen == 0.5 [m] }
      }
    `;

    const db = await loadModelDb(src);

    // Direct exact rational conversion helper
    const conv = convertUnitValue(500, "mm", "m", db);
    assert.ok(conv);
    assert.strictEqual(conv.value.format("exact"), "0.5");

    const dimInfo = getFeatureUnitDimension(db, "beamLen");
    assert.ok(dimInfo);
    assert.strictEqual(dimInfo.unitDisplay, "mm");

    const strokeDim = getFeatureUnitDimension(db, "stroke");
    assert.ok(strokeDim);
    assert.strictEqual(strokeDim.unitDisplay, "LengthValue");

    const bindings: ExternalPolyglotBinding[] = [
      // Exact match: 0.5 [m] from Modelica agrees with 500 [mm] in SysML2
      {
        variable: "beamLen",
        value: new Rational(1n, 2n),
        unit: "m",
        sourceDomain: "modelica",
        sourceElement: "Actuator.L_beam",
      },
      // Interval in mm from CAD intersected with SysML2 [200 mm, 800 mm] -> [400 mm, 800 mm]
      {
        variable: "stroke",
        lo: 400,
        hi: 1200,
        unit: "mm",
        sourceDomain: "cad",
        sourceElement: "Piston.Stroke",
      },
      // Incompatible dimension: 10 [kg] bound to LengthValue attribute `stroke`
      {
        variable: "stroke",
        value: 10,
        unit: "kg",
        sourceDomain: "fea",
        sourceElement: "Mesh.Mass",
      },
    ];

    const resSi = propagatePolyglotIntervals(db, bindings, { valueUnits: "si" });

    assert.strictEqual(resSi.emptyDomains.length, 0);
    assert.strictEqual(resSi.dimensionConflicts.length, 1);
    assert.strictEqual(resSi.dimensionConflicts[0]!.variable, "stroke");
    assert.strictEqual(resSi.dimensionConflicts[0]!.externalUnit, "kg");
    assert.strictEqual(resSi.dimensionConflicts[0]!.sysmlUnit, "LengthValue");
    assert.ok(resSi.dimensionConflicts[0]!.message.includes("Dimension conflict"));

    assert.strictEqual(formatPropagatedDomain(resSi.sysmlDomains.get("beamLen")!), "[0.5, 0.5] [m]");
    assert.strictEqual(formatPropagatedDomain(resSi.sysmlDomains.get("stroke")!), "[0.4, 0.8] [m]");

    // Tightened external bound projected back to CAD unit (mm)
    const cadStroke = resSi.tightenedExternalBounds.find((b) => b.name === "stroke");
    assert.ok(cadStroke);
    assert.strictEqual(cadStroke.convertedToExternalUnit, "mm");
    assert.strictEqual(formatPropagatedDomain(cadStroke.domain), "[400, 800] [mm]");

    // As-written units mode projects SysML2 domains to written units (mm)
    const resWritten = propagatePolyglotIntervals(db, bindings, { valueUnits: "as-written" });
    assert.strictEqual(formatPropagatedDomain(resWritten.sysmlDomains.get("beamLen")!), "[500, 500] [mm]");
    assert.strictEqual(formatPropagatedDomain(resWritten.sysmlDomains.get("stroke")!), "[400, 800] [mm]");
  });

  it("detects cross-domain empty-domain contradictions when external bounds violate SysML v2 bounds", async () => {
    const src = `
      package ConflictThread {
        private import ISQ::*;
        private import SI::*;
        attribute gap : LengthValue[1];
        assert constraint minGap { gap >= 15 [mm] }
      }
    `;

    const db = await loadModelDb(src);
    const res = propagatePolyglotIntervals(db, [{ variable: "gap", lo: 2, hi: 10, unit: "mm", sourceDomain: "cad" }]);

    assert.ok(res.emptyDomains.includes("gap"));
    const minGapVerdict = res.verdicts.find((v) => v.name === "minGap");
    assert.ok(minGapVerdict);
    assert.strictEqual(minGapVerdict.verdict, "violated");
  });

  it("resolves previously undecided SysML v2 constraints and satisfy claims using external CAD/Modelica @twin bounds", async () => {
    const src = `
      package TwinSatisfy {
        private import ISQ::*;
        private import SI::*;
        part def Bracket {
          attribute mass : MassValue;
          attribute thickness : LengthValue;
        }
        part bracketA : Bracket {
          satisfy bracketSpec by bracketA;
        }
        part bracketB : Bracket {
          satisfy bracketSpec by bracketB;
        }
        requirement bracketSpec {
          subject b : Bracket;
          require constraint { b.mass <= 2.5 [kg] and b.thickness >= 10 [mm] }
        }
        attribute motorCurrent : ElectricCurrentValue[1];
        assert constraint safeCurrent { motorCurrent > 0 [A] and motorCurrent <= 12 [A] }
      }
    `;

    const db = await loadModelDb(src);

    // Without external bindings, claims & safeCurrent are undecided
    const baseline = await runPolyglotCegarVerification(db);
    assert.strictEqual(baseline.claims.length, 2);
    assert.strictEqual(baseline.claims[0]!.verdict, "undecided");
    assert.strictEqual(baseline.claims[1]!.verdict, "undecided");
    const baseCurrent = baseline.constraints.find((c) => c.name === "safeCurrent")!;
    assert.strictEqual(baseCurrent.verdict, "undecided");

    // With CAD @twin bounds for bracketA (passing) and bracketB (failing) + half-open Modelica current
    const withTwins = await runPolyglotCegarVerification(db, {
      externalBindings: [
        { variable: "bracketA.mass", value: 1800, unit: "g", sourceDomain: "cad", sourceElement: "CAD::BracketA.Mass" },
        { variable: "bracketA.thickness", lo: 12, hi: 15, unit: "mm", sourceDomain: "cad" },
        { variable: "bracketB.mass", value: 3.2, unit: "kg", sourceDomain: "cad", sourceElement: "CAD::BracketB.Mass" },
        { variable: "bracketB.thickness", value: 14, unit: "mm", sourceDomain: "cad" },
        {
          variable: "motorCurrent",
          lo: 0,
          hi: 10,
          loOpen: true,
          hiOpen: false,
          unit: "A",
          sourceDomain: "modelica",
          sourceElement: "Motor.i_rms",
        },
      ],
    });

    const claimA = withTwins.claims.find((c) => c.subjectName === "bracketA")!;
    const claimB = withTwins.claims.find((c) => c.subjectName === "bracketB")!;
    assert.strictEqual(claimA.verdict, "satisfied");
    assert.strictEqual(claimB.verdict, "violated");

    // Half-open bound (0, 10] [A] satisfies `motorCurrent > 0 [A] and motorCurrent <= 12 [A]` via Tier 2 exact LRA
    const currentCheck = withTwins.constraints.find((c) => c.name === "safeCurrent")!;
    assert.strictEqual(currentCheck.verdict, "satisfied");
    assert.strictEqual(currentCheck.solve?.status, "valid");
  });

  it("executes Tier 1 -> Tier 2 (Gomory LIA + NRA) -> Tier 3 oracle CEGAR fixpoint loop", async () => {
    const src = `
      package CegarWaterfall {
        private import ScalarValues::*;
        attribute p : Integer[1];
        attribute q : Integer[1];
        attribute x : Real[1];
        attribute y : Real[1];
        attribute thermalMargin : Real[1] = sin(x);

        // Tier 1: resolved immediately by external binding + IntervalPropagator
        assert constraint linBox { x >= 0.0 and y >= 0.0 }

        // Tier 2 (Gomory LIA): 2*p + 2*q == 1 has no integer solution
        assert constraint parityUnsat { 2 * p + 2 * q == 1 }

        // Initially contingent in Tier 1 & Tier 2 (x in [0, 10], y in [0, 10]),
        // discharged by Tier 2 SysML2NRASolver in iteration 2 once Tier 3 oracle tightens x, y!
        assert constraint nonlinearCircle { x^2 + y^2 <= 25.0 }

        // Over-approximated transcendental sin(x): remains undecided until Tier 3 oracle provides enclosure
        assert constraint thermalSafety { thermalMargin <= 0.85 }
      }
    `;

    const db = await loadModelDb(src);

    let oracleCalls = 0;
    const flowpipeOracle: PolyglotOracle = {
      name: "ModelicaFlowpipeOracle",
      domain: "modelica",
      verify: ({ undecidedConstraints }) => {
        oracleCalls++;
        const hasCircle = undecidedConstraints.some((c) => c.name === "nonlinearCircle");
        const hasThermal = undecidedConstraints.some((c) => c.name === "thermalSafety");

        if (oracleCalls === 1 && (hasCircle || hasThermal)) {
          return {
            // Feed back tighter exact rational intervals from reachability / flowpipe analysis
            learnedBindings: [
              { variable: "x", lo: 1, hi: 3, sourceDomain: "modelica", sourceElement: "Reach.x" },
              { variable: "y", lo: 1, hi: 4, sourceDomain: "modelica", sourceElement: "Reach.y" },
              {
                variable: "thermalMargin",
                lo: "-0.5",
                hi: "0.75",
                sourceDomain: "fea",
                sourceElement: "Thermal.sinMax",
              },
            ],
          };
        }
        return {};
      },
    };

    const report = await runPolyglotCegarVerification(db, {
      externalBindings: [
        { variable: "x", lo: 0, hi: 10, sourceDomain: "cad" },
        { variable: "y", lo: 0, hi: 10, sourceDomain: "cad" },
      ],
      oracles: [flowpipeOracle],
      maxIterations: 5,
    });

    // Fixpoint converged in 2 iterations: iter 1 (Tier 1 -> Tier 2 -> Tier 3 learns tighter bounds), iter 2 (Tier 1 + Tier 2 discharge all!)
    assert.strictEqual(report.iterations, 2);
    assert.strictEqual(oracleCalls, 1);

    const byName = new Map(report.constraints.map((c) => [c.name, c]));
    assert.strictEqual(byName.get("linBox")!.verdict, "satisfied");
    assert.strictEqual(byName.get("parityUnsat")!.verdict, "violated");
    assert.strictEqual(byName.get("parityUnsat")!.solve?.status, "unsatisfiable");
    assert.strictEqual(byName.get("nonlinearCircle")!.verdict, "satisfied");
    assert.strictEqual(byName.get("nonlinearCircle")!.solve?.status, "valid");
    assert.strictEqual(byName.get("thermalSafety")!.verdict, "satisfied");

    assert.strictEqual(report.violatedCount, 1);
    assert.strictEqual(report.satisfiedCount, 3);
    assert.strictEqual(report.undecidedCount, 0);

    // Verify tierTrace recorded Tier 1, Tier 2, and Tier 3 progression across iterations
    assert.ok(report.tierTrace.some((t) => t.iteration === 1 && t.tier === 1));
    assert.ok(
      report.tierTrace.some(
        (t) => t.iteration === 1 && t.tier === 2 && t.discharged.some((d) => d.name === "parityUnsat"),
      ),
    );
    assert.ok(report.tierTrace.some((t) => t.iteration === 1 && t.tier === 3 && t.learnedBindingsCount === 3));
    assert.ok(
      report.tierTrace.some(
        (t) => t.iteration === 2 && t.tier === 2 && t.discharged.some((d) => d.name === "nonlinearCircle"),
      ),
    );
  });

  it("supports Tier 3 oracle direct constraint discharge and stops cleanly at fixpoint", async () => {
    const src = `
      package DirectOracle {
        private import ScalarValues::*;
        attribute v : Real[1];
        assert constraint aeroDrag { v * v + 10.0 <= 100.0 }
      }
    `;

    const db = await loadModelDb(src);
    let calls = 0;
    const cfdOracle: PolyglotOracle = {
      name: "CfdSolver",
      domain: "fea",
      verify: ({ undecidedConstraints }) => {
        calls++;
        const target = undecidedConstraints.find((c) => c.name === "aeroDrag");
        if (!target) return {};
        return {
          discharged: [
            {
              constraintId: target.id,
              verdict: "satisfied",
              reason: "CFD envelope verified v <= 9.48 m/s",
              witness: { v: 6.5 },
            },
          ],
        };
      },
    };

    const report = await runPolyglotCegarVerification(db, {
      oracles: [cfdOracle],
      maxIterations: 4,
    });

    assert.strictEqual(calls, 1);
    assert.strictEqual(report.iterations, 1);
    assert.strictEqual(report.satisfiedCount, 1);
    assert.strictEqual(report.undecidedCount, 0);
    const aero = report.constraints.find((c) => c.name === "aeroDrag")!;
    assert.strictEqual(aero.verdict, "satisfied");
    assert.ok(aero.reason?.includes("CfdSolver/fea"));
  });

  it("handles FQN :: bindings, finite Enum domains, coupled Tier 2 LRA, and negated not satisfy claims", async () => {
    const src = `
      package FqnAndEnum {
        private import ScalarValues::*;
        enum def OpMode { enum Safe; enum Boost; enum Fault; }
        attribute mode : OpMode[1];
        attribute x : Real[1];
        attribute y : Real[1];
        part def Valve {
          attribute pressure : Real;
        }
        part v1 : Valve {
          not satisfy overPressureSpec by v1;
        }
        requirement overPressureSpec {
          subject v : Valve;
          require constraint { v.pressure > 100.0 }
        }
        assert constraint modeCheck { mode != OpMode::Fault and (mode == OpMode::Safe or mode == OpMode::Fault) }
        assert constraint coupledBase { x - y >= 4.0 }
        assert constraint coupledDerived { x >= 6.0 }
      }
    `;

    const db = await loadModelDb(src);
    const report = await runPolyglotCegarVerification(db, {
      externalBindings: [
        { variable: "FqnAndEnum::mode", value: "OpMode::Safe", sourceDomain: "verilog" },
        { variable: "FqnAndEnum::y", lo: 2, hi: 5, sourceDomain: "fmu" },
        { variable: "FqnAndEnum::v1::pressure", value: 80.0, sourceDomain: "modelica" },
      ],
    });

    const byName = new Map(report.constraints.map((c) => [c.name, c]));
    assert.strictEqual(byName.get("modeCheck")!.verdict, "satisfied");
    // coupledBase (x - y >= 4) + y in [2, 5] => x >= 6 via Tier 2 coupled LRA!
    assert.strictEqual(byName.get("coupledDerived")!.verdict, "satisfied");

    // v1.pressure = 80 violates `v.pressure > 100`, so `not satisfy overPressureSpec by v1` is satisfied!
    assert.strictEqual(report.claims.length, 1);
    assert.strictEqual(report.claims[0]!.negated, true);
    assert.strictEqual(report.claims[0]!.verdict, "satisfied");
  });
});
