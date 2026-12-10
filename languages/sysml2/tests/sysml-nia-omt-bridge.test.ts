// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import { Rational } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseKermlExpression } from "../src/evaluator.js";
import { formatSysML2Value, toRational } from "../src/exact-value.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import type { PropagatedDomain } from "../src/interval-propagator.js";
import { optimizeSysmlObjective, solveSysmlQfNia } from "../src/sysml-nia-omt-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlParserBin = path.resolve(__dirname, "../dist/parser.tables.bin");

async function loadModelDb(source: string) {
  const { parser } = await createWasmParser(sysmlParserBin);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///workspace/NiaOmtTest.sysml";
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

describe("Track 3 Exact QF_NIA & Exact OMT Bridge", () => {
  it("QF_NIA SAT: solves n1 * n2 == 120 and n1 + n2 == 22 and n1 <= n2 over Positive", async () => {
    const src = `
      package GearRatio {
        import ScalarValues::*;
        part def Gearbox {
          attribute n1 : Positive;
          attribute n2 : Positive;
        }
      }
    `;
    const db = await loadModelDb(src);
    const gearbox = db.byName("Gearbox").find((s) => s.ruleName === "PartDefinition")!;
    const ast = parseKermlExpression("n1 * n2 == 120 and n1 + n2 == 22 and n1 <= n2");

    const res = solveSysmlQfNia(db, ast, gearbox);
    assert.strictEqual(res.status, "satisfiable");
    assert.deepStrictEqual(res.witness["n1"], { kind: "integer", value: 10n });
    assert.deepStrictEqual(res.witness["n2"], { kind: "integer", value: 12n });
  });

  it("QF_NIRA SAT: solves mixed Integer/Real polynomial with ** exponentiation", async () => {
    const src = `
      package MixedNira {
        import ScalarValues::*;
        part def Drive {
          attribute k : Positive;
          attribute x : Real;
        }
      }
    `;
    const db = await loadModelDb(src);
    const drive = db.byName("Drive").find((s) => s.ruleName === "PartDefinition")!;
    const ast = parseKermlExpression("k ** 2 == 16 and x * k == 10");

    const res = solveSysmlQfNia(db, ast, drive);
    assert.strictEqual(res.status, "satisfiable");
    assert.deepStrictEqual(res.witness["k"], { kind: "integer", value: 4n });
    const xRat = toRational(res.witness["x"]!);
    assert.ok(xRat !== null && xRat.equals(new Rational(5n, 2n, true)));
  });

  it("QF_NIA UNSAT (unbounded): proves x * x == 3 over Integer is unsatisfiable without bounds", async () => {
    const src = `
      package UnboundedSquare {
        import ScalarValues::*;
        attribute x : Integer;
      }
    `;
    const db = await loadModelDb(src);
    const ast = parseKermlExpression("x * x == 3");

    const res = solveSysmlQfNia(db, ast);
    assert.strictEqual(res.status, "unsatisfiable");
  });

  it("QF_NIA UNSAT (unbounded modular parity): proves x * x - 4 * y == 2 over Integer is unsatisfiable", async () => {
    const src = `
      package ModCheck {
        import ScalarValues::*;
        attribute x : Integer;
        attribute y : Integer;
      }
    `;
    const db = await loadModelDb(src);
    const ast = parseKermlExpression("x * x - 4 * y == 2");

    const res = solveSysmlQfNia(db, ast);
    assert.strictEqual(res.status, "unsatisfiable");
  });

  it("QF_NIA UNSAT (bounded factoring): proves x * y == 7 and x >= 2 and y >= 2 over Integer is unsatisfiable", async () => {
    const src = `
      package FactorCheck {
        import ScalarValues::*;
        attribute x : Integer;
        attribute y : Integer;
      }
    `;
    const db = await loadModelDb(src);
    const ast = parseKermlExpression("x * y == 7 and x >= 2 and y >= 2");

    const res = solveSysmlQfNia(db, ast);
    assert.strictEqual(res.status, "unsatisfiable");
  });

  it("QF_NIA supports pluggable nlpCandidateHint with rounding and strict evaluator verification", async () => {
    const src = `
      package HintTest {
        import ScalarValues::*;
        attribute a : Positive;
        attribute b : Positive;
      }
    `;
    const db = await loadModelDb(src);
    const ast = parseKermlExpression("a * b == 35 and a + b == 12 and a < b");

    // Noisy float NLP hint gets rounded to { a: 5, b: 7 } and verified exactly
    let oracleCalled = false;
    const res = solveSysmlQfNia(db, ast, null, null, {
      nlpCandidateHint: () => {
        oracleCalled = true;
        return { a: 5.0001, b: 6.9999 };
      },
    });
    assert.strictEqual(oracleCalled, true);
    assert.strictEqual(res.status, "satisfiable");
    assert.deepStrictEqual(res.witness["a"], { kind: "integer", value: 5n });
    assert.deepStrictEqual(res.witness["b"], { kind: "integer", value: 7n });

    // Bad hint is rejected by evaluator and solver falls back to exact search
    const resBadHint = solveSysmlQfNia(db, ast, null, null, {
      nlpCandidateHint: () => ({ a: 6, b: 6 }),
    });
    assert.strictEqual(resBadHint.status, "satisfiable");
    assert.deepStrictEqual(resBadHint.witness["a"], { kind: "integer", value: 5n });
    assert.deepStrictEqual(resBadHint.witness["b"], { kind: "integer", value: 7n });
  });

  it("QF_NIA stays conservative ('unknown') when node budget expires on unbounded search", async () => {
    const src = `
      package UnknownBudget {
        import ScalarValues::*;
        attribute x : Real;
        attribute y : Real;
      }
    `;
    const db = await loadModelDb(src);
    const ast = parseKermlExpression("x * y > 1000000 and x * y < 1000001");

    const res = solveSysmlQfNia(db, ast, null, null, { maxNodes: 3 });
    assert.strictEqual(res.status, "unknown");
  });

  it("OMT minimization: minimizes chassisMass + engineMass exactly with verified witness", async () => {
    const src = `
      package VehicleDesign {
        import ScalarValues::*;
        part def Vehicle {
          attribute chassisMass : Real;
          attribute engineMass : Real;
        }
      }
    `;
    const db = await loadModelDb(src);
    const vehicle = db.byName("Vehicle").find((s) => s.ruleName === "PartDefinition")!;

    const res = optimizeSysmlObjective(db, {
      objectiveExpr: "chassisMass + engineMass",
      direction: "minimize",
      scopeSym: vehicle,
      constraints: [
        { expr: "chassisMass >= 100" },
        { expr: "engineMass >= 50" },
        { expr: "chassisMass + 2 * engineMass >= 250" },
      ],
    });

    assert.strictEqual(res.status, "optimal");
    assert.ok(res.objectiveValue);
    assert.strictEqual(formatSysML2Value(res.objectiveValue), "175");
    assert.ok(res.witness);
    const cMass = toRational(res.witness["chassisMass"]!);
    const eMass = toRational(res.witness["engineMass"]!);
    assert.ok(cMass && eMass);
    assert.ok(cMass.equals(new Rational(100n, 1n, true)));
    assert.ok(eMass.equals(new Rational(75n, 1n, true)));
  });

  it("OMT MILP maximization with Gomory integrality finds exact integer optimum below LP relaxation", async () => {
    const src = `
      package MilpMax {
        import ScalarValues::*;
        part def Production {
          attribute x : Natural;
          attribute y : Natural;
        }
      }
    `;
    const db = await loadModelDb(src);
    const prod = db.byName("Production").find((s) => s.ruleName === "PartDefinition")!;

    // LP relaxation optimum is (43/16, 17/8) -> 265/16 = 16.5625.
    // True integer optimum is (2, 2) -> 14 (not 16!).
    const res = optimizeSysmlObjective(db, {
      objectiveExpr: "3 * x + 4 * y",
      direction: "maximize",
      scopeSym: prod,
      constraints: [{ expr: "2 * x + 5 * y <= 16" }, { expr: "4 * x + 2 * y <= 15" }],
    });

    assert.strictEqual(res.status, "optimal");
    assert.deepStrictEqual(res.objectiveValue, { kind: "integer", value: 14n });
    assert.deepStrictEqual(res.witness?.["x"], { kind: "integer", value: 2n });
    assert.deepStrictEqual(res.witness?.["y"], { kind: "integer", value: 2n });
  });

  it("OMT nonlinear QF_NIA minimization: minimizes x * y subject to x >= 2, y >= 2, x + y >= 9", async () => {
    const src = `
      package NonlinearOmt {
        import ScalarValues::*;
        attribute x : Positive;
        attribute y : Positive;
      }
    `;
    const db = await loadModelDb(src);
    const narrowed = new Map<string, PropagatedDomain>([
      ["x", { kind: "int", lo: 2n, hi: 20n }],
      ["y", { kind: "int", lo: 2n, hi: 20n }],
    ]);

    const res = optimizeSysmlObjective(db, {
      objectiveExpr: "x * y",
      direction: "minimize",
      narrowedRanges: narrowed,
      constraints: [{ expr: "x + y >= 9" }],
    });

    assert.strictEqual(res.status, "optimal");
    assert.deepStrictEqual(res.objectiveValue, { kind: "integer", value: 14n });
    assert.ok(res.witness);
    const xv = res.witness["x"];
    const yv = res.witness["y"];
    assert.ok(xv?.kind === "integer" && yv?.kind === "integer");
    assert.strictEqual(xv.value * yv.value, 14n);
    assert.ok(xv.value + yv.value >= 9n);
  });

  it("OMT detects unsatisfiable and unbounded optimization problems soundly", async () => {
    const src = `
      package EdgeCases {
        import ScalarValues::*;
        attribute x : Real;
        attribute y : Real;
      }
    `;
    const db = await loadModelDb(src);

    const unsatRes = optimizeSysmlObjective(db, {
      objectiveExpr: "x + y",
      direction: "minimize",
      constraints: [{ expr: "x >= 10" }, { expr: "x <= 5" }],
    });
    assert.strictEqual(unsatRes.status, "unsatisfiable");

    const unboundedRes = optimizeSysmlObjective(db, {
      objectiveExpr: "x - y",
      direction: "maximize",
      constraints: [{ expr: "x >= 0" }, { expr: "y >= 0" }],
    });
    assert.strictEqual(unboundedRes.status, "unbounded");
  });

  it("OMT solves coupled Enum + Boolean + Integer + SI Quantity constraints without explicit scopeSym", async () => {
    const src = `
      package DisjunctiveEnumOmt {
        private import ScalarValues::*;
        private import ISQ::*;
        private import SI::*;

        enum def PowerMode {
          enum FuelCell;
          enum BatteryContingency;
        }

        part def SpacecraftBudget {
          attribute mode : PowerMode;
          attribute dualGuidance : Boolean;
          attribute activeCells : Integer;
          attribute busPower : PowerValue;
          attribute csmMass : MassValue;
          attribute lmMass : MassValue;
          attribute tliPayloadMass : MassValue;

          assert constraint c1 {
            activeCells >= 1 and activeCells <= 3
          }
          assert constraint c2 {
            (mode == PowerMode::FuelCell) implies (activeCells == 3 and dualGuidance)
          }
          assert constraint c3 {
            (mode == PowerMode::BatteryContingency) implies (busPower <= 600 [W])
          }
          assert constraint c4 {
            busPower >= 3 [kW] and busPower <= 3200 [W]
          }
          assert constraint c5 {
            csmMass >= 30440 [kg] and lmMass >= 14940 [kg]
          }
          assert constraint c6 {
            tliPayloadMass >= csmMass + lmMass and tliPayloadMass <= 46000 [kg]
          }
        }
      }
    `;
    const db = await loadModelDb(src);

    const res = optimizeSysmlObjective(db, {
      objectiveExpr: "tliPayloadMass",
      direction: "minimize",
    });

    assert.strictEqual(res.status, "optimal");
    assert.deepStrictEqual(res.objectiveValue, { kind: "integer", value: 45380n });
    assert.ok(res.witness);
    assert.deepStrictEqual(res.witness["mode"], {
      kind: "enum",
      typeName: "PowerMode",
      literal: "FuelCell",
    });
    assert.deepStrictEqual(res.witness["dualGuidance"], { kind: "boolean", value: true });
    assert.deepStrictEqual(res.witness["activeCells"], { kind: "integer", value: 3n });
  });
});
