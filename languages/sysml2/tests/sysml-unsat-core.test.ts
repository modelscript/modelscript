// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateSysML2Constraint, parseKermlExpression } from "../src/evaluator.js";
import { projectToLegacyScalar, type SysML2Value } from "../src/exact-value.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import type { PropagatedDomain } from "../src/interval-propagator.js";
import { extractBodyResultExpressionText } from "../src/model-evaluator.js";
import {
  extractMinimalUnsatCore,
  solveSysmlDisjunctiveCdclT,
  type UnsatCoreConstraintInput,
} from "../src/sysml-unsat-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function loadModelDb(source: string): Promise<QueryDB> {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///workspace/UnsatCoreCdclTTest.sysml";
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

function witnessToLegacyEnv(witness: Record<string, SysML2Value>): Record<string, number | boolean | string> {
  const env: Record<string, number | boolean | string> = {};
  for (const [k, v] of Object.entries(witness)) {
    env[k] = projectToLegacyScalar(v);
  }
  return env;
}

describe("Track 2: Minimal UNSAT Cores & Lazy CDCL(T) Disjunctive Solver", () => {
  it("extracts the exact 3-element MUS {c3, c9, c17} from a 20-constraint SysML v2 model", async () => {
    // 20 jointly asserted constraints in a SysML v2 Spacecraft model:
    // 17 constraints form a feasible baseline envelope, while {c3, c9, c17} form
    // an irreducible 3-constraint contradiction:
    //   c3:  payloadMass >= 120
    //   c9:  busMass >= 2 * payloadMass + 60    (=> busMass >= 300)
    //   c17: payloadMass + busMass <= 410       (>= 120 + 300 = 420 > 410, UNSAT!)
    // Removing ANY one of c3, c9, or c17 makes the remaining 19 constraints satisfiable!
    const src = `
      package SpacecraftSizing {
        private import ScalarValues::*;

        part def Spacecraft {
          attribute payloadMass : Real;
          attribute busMass : Real;
          attribute fuelMass : Real;
          attribute powerBudget : Real;
          attribute thermalLoad : Real;
          attribute antennaGain : Real;
          attribute thrust : Real;
          attribute isp : Real;
          attribute crewCount : Integer;
          attribute redundancyLevel : Integer;

          assert constraint c0  { fuelMass >= 50 }
          assert constraint c1  { fuelMass <= 500 }
          assert constraint c2  { powerBudget >= 100 }
          assert constraint c3  { payloadMass >= 120 }
          assert constraint c4  { powerBudget <= 2000 }
          assert constraint c5  { thermalLoad >= 10 }
          assert constraint c6  { thermalLoad <= 0.5 * powerBudget }
          assert constraint c7  { antennaGain >= 20 }
          assert constraint c8  { antennaGain <= 60 }
          assert constraint c9  { busMass >= 2 * payloadMass + 60 }
          assert constraint c10 { thrust >= 100 }
          assert constraint c11 { thrust <= 5000 }
          assert constraint c12 { isp >= 250 }
          assert constraint c13 { isp <= 450 }
          assert constraint c14 { crewCount >= 2 }
          assert constraint c15 { crewCount <= 6 }
          assert constraint c16 { redundancyLevel >= 1 }
          assert constraint c17 { payloadMass + busMass <= 410 }
          assert constraint c18 { redundancyLevel <= 4 }
          assert constraint c19 { fuelMass + payloadMass <= 600 }
        }
      }
    `;

    const db = await loadModelDb(src);
    const constraints: UnsatCoreConstraintInput[] = [];
    for (let i = 0; i < 20; i++) {
      const id = `c${i}`;
      const sym = db.byName(id).find((s: SymbolEntry) => !s.resourceId?.startsWith("sysml2://stdlib/"));
      assert.ok(sym, `Expected symbol ${id} in QueryDB`);
      const expr = extractBodyResultExpressionText(db, sym);
      assert.ok(expr, `Expected body expression for ${id}`);
      constraints.push({ id, name: id, expr, scopeSym: sym });
    }

    assert.strictEqual(constraints.length, 20);

    // 1. Deletion-based MUS extraction
    const delRes = extractMinimalUnsatCore(db, constraints);
    assert.strictEqual(delRes.isUnsat, true);
    assert.deepStrictEqual(delRes.coreIds, ["c3", "c9", "c17"]);
    assert.deepStrictEqual(delRes.coreNames, ["c3", "c9", "c17"]);
    assert.ok(delRes.iterations >= 1);

    // Verify true irreducibility: dropping each single constraint in coreIds makes the rest SAT
    for (const dropId of delRes.coreIds) {
      const withoutOne = constraints.filter((c) => c.id !== dropId);
      const subRes = extractMinimalUnsatCore(db, withoutOne);
      assert.strictEqual(subRes.isUnsat, false, `Removing ${dropId} should yield a satisfiable subset`);
      assert.deepStrictEqual(subRes.coreIds, []);
    }

    // 2. QuickXplain MUS extraction on the same 20-constraint model
    const qxRes = extractMinimalUnsatCore(db, constraints, undefined, { algorithm: "quickxplain" });
    assert.strictEqual(qxRes.isUnsat, true);
    assert.deepStrictEqual(qxRes.coreIds, ["c3", "c9", "c17"]);
  });

  it("extracts an exact MUS when constraints involve disjunctive Boolean + linear arithmetic", async () => {
    const src = `
      package DisjunctiveMus {
        private import ScalarValues::*;
        part def Config {
          attribute x : Real;
          attribute y : Real;
          attribute z : Real;
          attribute modeA : Boolean;
          attribute modeB : Boolean;
        }
      }
    `;
    const db = await loadModelDb(src);
    const scopeSym = db.byName("Config").find((s: SymbolEntry) => !s.resourceId?.startsWith("sysml2://stdlib/"));

    const constraints: UnsatCoreConstraintInput[] = [
      { id: "c0", expr: "z >= 0 and z <= 100", scopeSym },
      { id: "c1", expr: "modeA implies (x >= 20)", scopeSym },
      { id: "c2", expr: "modeB implies (x >= 25)", scopeSym },
      { id: "c3", expr: "y >= 10", scopeSym },
      { id: "c4", expr: "modeA or modeB", scopeSym },
      { id: "c5", expr: "z <= 50", scopeSym },
      { id: "c6", expr: "x <= 15", scopeSym },
      { id: "c7", expr: "y <= 40", scopeSym },
    ];

    // Contradiction requires c1, c2, c4, c6:
    // (modeA | modeB) & (modeA => x >= 20) & (modeB => x >= 25) & (x <= 15)
    const mus = extractMinimalUnsatCore(db, constraints);
    assert.strictEqual(mus.isUnsat, true);
    assert.deepStrictEqual(mus.coreIds, ["c1", "c2", "c4", "c6"]);

    for (const dropId of mus.coreIds) {
      const sub = extractMinimalUnsatCore(
        db,
        constraints.filter((c) => c.id !== dropId),
      );
      assert.strictEqual(sub.isUnsat, false, `Dropping ${dropId} should restore satisfiability`);
    }
  });

  it("returns isUnsat: false and empty coreIds for a consistent SysML v2 model", async () => {
    const src = `
      package ConsistentModel {
        private import ScalarValues::*;
        part def Drone {
          attribute frameMass : Real;
          attribute batteryMass : Real;
          attribute totalMass : Real;
          attribute rotorCount : Positive;

          assert constraint c1 { frameMass >= 1.5 and frameMass <= 3.0 }
          assert constraint c2 { batteryMass >= 0.8 and batteryMass <= 2.5 }
          assert constraint c3 { totalMass == frameMass + batteryMass }
          assert constraint c4 { totalMass <= 5.0 }
          assert constraint c5 { rotorCount >= 4 and rotorCount <= 8 }
        }
      }
    `;
    const db = await loadModelDb(src);
    const constraints: UnsatCoreConstraintInput[] = ["c1", "c2", "c3", "c4", "c5"].map((id) => {
      const sym = db.byName(id).find((s: SymbolEntry) => !s.resourceId?.startsWith("sysml2://stdlib/"))!;
      return { id, name: id, expr: extractBodyResultExpressionText(db, sym)!, scopeSym: sym };
    });

    const res = extractMinimalUnsatCore(db, constraints);
    assert.strictEqual(res.isUnsat, false);
    assert.deepStrictEqual(res.coreIds, []);
    assert.deepStrictEqual(res.coreNames, []);
    assert.strictEqual(res.status, "satisfiable");
  });

  it("solves a 16-clause coupled xor/or/implies/if-then-else variability + linear sizing formula without DNF blowup", async () => {
    // 16 coupled variability modules: 2^16 = 65,536 DNF branches (would blow up naive DNF!).
    // Each module i in 0..15 has:
    //   - (hi_i xor lo_i)
    //   - (hi_i implies m_i >= 10)
    //   - (lo_i implies (m_i >= 1 and m_i <= 3))
    //   - coupled stage constraints:
    //       even i: (hi_i or hi_{i+1})
    //       if-then-else surcharge on stage 0..3: (if hi_0 then surcharge >= 5 else surcharge >= 1)
    // Global linear sizing budget:
    //   SAT case:   m0 + m1 + ... + m15 + surcharge <= 95   (at least 8 hi_i => 8*10 + 8*1 + 1 = 89 <= 95 => SAT!)
    //   UNSAT case: m0 + m1 + ... + m15 + surcharge <= 85   (at least 8 hi_i => 8*10 + 8*1 + 5? Wait: even with 8*10 + 8*1 + 1 = 89 > 85 => UNSAT!)
    const clauses: string[] = [];
    const varDecls: string[] = [];
    const sumTerms: string[] = [];

    for (let i = 0; i < 16; i++) {
      varDecls.push(`attribute hi_${i} : Boolean;`);
      varDecls.push(`attribute lo_${i} : Boolean;`);
      varDecls.push(`attribute m_${i} : Real;`);
      sumTerms.push(`m_${i}`);

      clauses.push(`(hi_${i} xor lo_${i})`);
      clauses.push(`(hi_${i} implies (m_${i} >= 10))`);
      clauses.push(`(lo_${i} implies (m_${i} >= 1 and m_${i} <= 3))`);
      if (i % 2 === 0) {
        clauses.push(`(hi_${i} or hi_${i + 1})`);
      }
    }
    varDecls.push(`attribute surcharge : Real;`);
    clauses.push(`(if hi_0 then (surcharge >= 5) else (surcharge >= 1))`);

    const src = `
      package ProductLine {
        private import ScalarValues::*;
        part def Architecture {
          ${varDecls.join("\n          ")}
        }
      }
    `;
    const db = await loadModelDb(src);
    const scopeSym = db.byName("Architecture").find((s: SymbolEntry) => !s.resourceId?.startsWith("sysml2://stdlib/"));

    const satFormula = [...clauses, `${sumTerms.join(" + ")} + surcharge <= 95`].join(" and ");
    const satAst = parseKermlExpression(satFormula);

    const satRes = solveSysmlDisjunctiveCdclT(db, satAst, scopeSym);
    assert.strictEqual(
      satRes.status,
      "satisfiable",
      `Expected satisfiable, got ${satRes.status}${satRes.status === "unknown" ? `: ${satRes.reason}` : ""}`,
    );

    // Independently evaluate the full SysML2 formula against the returned witness!
    const evalEnv = witnessToLegacyEnv(satRes.witness);
    const check = evaluateSysML2Constraint(satFormula, evalEnv);
    assert.strictEqual(
      check.verdict,
      "satisfied",
      `Witness must satisfy the full 16-clause formula: ${check.undecidedReason}`,
    );
    assert.strictEqual(check.satisfied, true);

    // Tighten budget below minimum achievable 8*10 + 8*1 + 1 = 89 -> UNSATISFIABLE
    const unsatFormula = [...clauses, `${sumTerms.join(" + ")} + surcharge <= 85`].join(" and ");
    const unsatAst = parseKermlExpression(unsatFormula);
    const unsatRes = solveSysmlDisjunctiveCdclT(db, unsatAst, scopeSym);
    assert.strictEqual(unsatRes.status, "unsatisfiable");
  });

  it("enforces exact LIA integrality, arithmetic if-then-else, enum variability, and narrowedRanges", async () => {
    const src = `
      package MixedTheories {
        private import ScalarValues::*;
        enum def DriveMode { Eco; Sport; }
        part def Vehicle {
          attribute mode : DriveMode;
          attribute units : Integer;
          attribute cost : Real;
        }
      }
    `;
    const db = await loadModelDb(src);
    const scopeSym = db.byName("Vehicle").find((s: SymbolEntry) => !s.resourceId?.startsWith("sysml2://stdlib/"));

    // 1. LIA integrality contradiction: 2*units >= 3 and units <= 1 (fractional relaxation 1.5 is NOT integer!)
    const liaUnsat = solveSysmlDisjunctiveCdclT(
      db,
      parseKermlExpression("(2 * units >= 3 and units <= 1) or (units > 5 and units < 4)"),
      scopeSym,
    );
    assert.strictEqual(liaUnsat.status, "unsatisfiable");

    // 2. LIA + arithmetic if-then-else + Enum + narrowedRanges SAT case
    const ranges = new Map<string, PropagatedDomain>([["units", { kind: "int", lo: 1n, hi: 5n }]]);
    const mixedSat = solveSysmlDisjunctiveCdclT(
      db,
      parseKermlExpression(
        "(mode == DriveMode::Eco xor mode == DriveMode::Sport) and (2 * units >= 3) and (cost == (if mode == DriveMode::Eco then 100 else 250)) and (cost <= 150)",
      ),
      scopeSym,
      ranges,
    );
    assert.strictEqual(mixedSat.status, "satisfiable");
    assert.deepStrictEqual(mixedSat.witness["mode"], { kind: "enum", typeName: "DriveMode", literal: "Eco" });
    assert.strictEqual(mixedSat.witness["units"]?.kind, "integer");
    assert.ok((mixedSat.witness["units"] as { kind: "integer"; value: bigint }).value >= 2n);
    assert.ok((mixedSat.witness["units"] as { kind: "integer"; value: bigint }).value <= 5n);
    assert.deepStrictEqual(mixedSat.witness["cost"], { kind: "integer", value: 100n });
  });

  it("stays conservatively unknown on nonlinear atoms while still proving structural UNSAT when independent", async () => {
    const src = `
      package NonlinearFallback {
        private import ScalarValues::*;
        part def Box {
          attribute x : Real;
          attribute y : Real;
        }
      }
    `;
    const db = await loadModelDb(src);
    const scopeSym = db.byName("Box").find((s: SymbolEntry) => !s.resourceId?.startsWith("sysml2://stdlib/"));

    const unknownRes = solveSysmlDisjunctiveCdclT(db, parseKermlExpression("x * y == 12 and x >= 1"), scopeSym);
    assert.strictEqual(unknownRes.status, "unknown");

    // Structural contradiction in linear part proves UNSAT soundly despite nonlinear conjunct
    const unsatRes = solveSysmlDisjunctiveCdclT(
      db,
      parseKermlExpression("(x > 10 and x < 5) and (x * y == 12)"),
      scopeSym,
    );
    assert.strictEqual(unsatRes.status, "unsatisfiable");
  });
});
