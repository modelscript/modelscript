// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateSysML2Constraint } from "../src/evaluator.js";
import { formatSysML2Value } from "../src/exact-value.js";
import { exportToSmtLib, translateConstraintToSmtLib } from "../src/exporters/smtlib-exporter.js";
import { isZ3Available } from "../src/exporters/z3-driver.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import { formatPropagatedDomain, propagateIntervalDomains, type PropagatedDomain } from "../src/interval-propagator.js";
import { verifyModelConstraints } from "../src/smt-bridge.js";
import { verifySatisfactionClaims, verifySysML2Requirements } from "../src/verification.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function loadModelDb(source: string) {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser);
  const uri = "file:///workspace/VerifySoundnessTest.sysml";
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

describe("Three-Valued Sound Verification, Interval Propagation, Satisfy Claims & SMT", () => {
  it("enforces Kleene 3-valued logic and assume => require vacuity", () => {
    const cUndec = evaluateSysML2Constraint("x > 0", {});
    assert.strictEqual(cUndec.verdict, "undecided");
    assert.strictEqual(cUndec.satisfied, false);

    // false and undecided === violated
    const shortAnd = evaluateSysML2Constraint("(1 > 2) and (x > 0)", {});
    assert.strictEqual(shortAnd.verdict, "violated");

    // true or undecided === satisfied
    const shortOr = evaluateSysML2Constraint("(2 > 1) or (x > 0)", {});
    assert.strictEqual(shortOr.verdict, "satisfied");

    // assume=false -> satisfied (vacuous); assume=undecided & require=violated -> undecided
    const reqRep = verifySysML2Requirements(
      [
        { name: "Vacuous", assumption: "cargo > 100", constraint: "mass <= 0" },
        { name: "Guarded", assumption: "unknownFlag", constraint: "10 <= 5" },
      ],
      { cargo: 0, mass: 500 },
    );

    assert.strictEqual(reqRep.results[0]!.verdict, "satisfied");
    assert.strictEqual(reqRep.results[0]!.vacuous, true);
    assert.strictEqual(reqRep.results[1]!.verdict, "undecided");
  });

  it("propagates exact-rational, integer, and enum interval domains (--ranges)", () => {
    const initial = new Map<string, PropagatedDomain>([
      ["count", { kind: "int", lo: null, hi: null }],
      ["mode", { kind: "enum", typeName: "Mode", literals: new Set(["Idle", "Run", "Fault"]) }],
    ]);

    const res = propagateIntervalDomains(
      [
        { id: "lo", expression: "wingSpan >= 10" },
        { id: "hi", expression: "wingSpan <= 200" },
        { id: "bad", expression: "count > 5 and count < 4" },
        { id: "noFault", expression: "mode != Mode::Fault" },
      ],
      initial,
    );

    assert.strictEqual(formatPropagatedDomain(res.domains.get("wingSpan")!), "[10, 200]");
    assert.strictEqual(formatPropagatedDomain(res.domains.get("count")!), "∅");
    assert.strictEqual(formatPropagatedDomain(res.domains.get("mode")!), "{Idle, Run}");

    const byId = new Map(res.verdicts.map((v) => [v.id, v]));
    assert.strictEqual(byId.get("lo")!.verdict, "satisfied");
    assert.strictEqual(byId.get("hi")!.verdict, "satisfied");
    assert.strictEqual(byId.get("bad")!.verdict, "violated");
  });

  it("verifies recursive subject-bound satisfy R by x and not satisfy claims", async () => {
    const src = `
      package Freight {
        private import ISQ::*;
        private import SI::*;
        part def Wagon {
          attribute tare : MassValue;
          attribute cargo : MassValue;
        }
        part wagon1 : Wagon {
          attribute :>> tare = 800 [kg];
          attribute :>> cargo = 150 [kg];
          satisfy wagonSpec by wagon1;
        }
        requirement wagonSpec {
          subject unit : Wagon;
          require ladenLimit { in w = unit; }
          require emptyLimit { in w = unit; }
        }
        requirement def MassCap {
          attribute actual : MassValue;
          attribute cap : MassValue;
          require constraint { actual <= cap }
        }
        requirement def WagonMassCap :> MassCap {
          subject w : Wagon;
          attribute :>> actual = w.tare + w.cargo;
          assume constraint { w.cargo > 0 [kg] }
        }
        requirement ladenLimit : WagonMassCap {
          attribute :>> cap = 1000 [kg];
        }
        requirement emptyLimit : WagonMassCap {
          attribute :>> cap = 900 [kg];
        }
      }
    `;

    const db = await loadModelDb(src);
    const claims = verifySatisfactionClaims(db);
    assert.strictEqual(claims.length, 1);
    const claim = claims[0]!;
    assert.strictEqual(claim.verdict, "violated");
    const violatedTraces = claim.traces.filter((t) => t.verdict === "violated");
    assert.strictEqual(violatedTraces.length, 1);
    assert.strictEqual(formatSysML2Value(violatedTraces[0]!.bindings["actual"]!), "950 [kg]");
    assert.strictEqual(formatSysML2Value(violatedTraces[0]!.bindings["cap"]!), "900 [kg]");
  });

  it("enforces over-approximation soundness and multi-sorted SMT-LIB translation", async () => {
    const src = `
      package SoundSmt {
        attribute def Integer;
        attribute def Real;
        enum def State { enum Idle; enum Active; }
        attribute n : Integer[1];
        attribute st : State[1];
        attribute approxVar : Real[1] = sin(n);
        assert constraint overApproxSat { approxVar <= 10.0 }
        assert constraint linearSat { n >= 2 and n <= 5 }
        assert constraint enumCheck { st == State::Idle }
      }
    `;

    const db = await loadModelDb(src);
    const smt = exportToSmtLib(db);
    assert.ok(smt.includes("(declare-const") || smt.includes("(assert"));

    const trans = translateConstraintToSmtLib(db, "approxVar <= 10.0");
    assert.strictEqual(trans.ok, true);
    if (trans.ok) {
      assert.strictEqual(trans.hasOverApproximatedVar, true);
    }

    const report = await verifyModelConstraints(db, { ranges: true, solve: true });
    const approxItem = report.constraints.find((c) => c.expression.includes("approxVar"));
    assert.ok(approxItem);
    assert.strictEqual(approxItem.verdict, "undecided");
    assert.strictEqual(approxItem.solve?.status, "unknown");

    const linearItem = report.constraints.find((c) => c.expression.includes("n >= 2"));
    assert.ok(linearItem);
    assert.strictEqual(linearItem.verdict, "satisfied");
  });

  it("runs optional Z3 subprocess driver when z3 binary is present on PATH", async (t) => {
    const available = await isZ3Available();
    if (!available) {
      t.skip("z3 binary not installed on PATH");
      return;
    }

    const src = `
      package Tank {
        attribute def Real;
        attribute radius : Real[1];
        attribute height : Real[1] = radius * 2.0;
        attribute volume : Real[1] = 3.14159 * radius * radius * height;
        assert constraint fits { volume <= 50.0 and radius >= 1.0 }
      }
    `;
    const db = await loadModelDb(src);
    const report = await verifyModelConstraints(db, { ranges: true, solve: true, backend: "z3" });
    const fits = report.constraints.find((c) => c.expression.includes("volume"));
    assert.ok(fits);
    assert.strictEqual(fits.solve?.status, "satisfiable");
    if (fits.solve?.status === "satisfiable") {
      assert.ok(fits.solve.witness["radius"]);
    }
  });

  it("solves in-process QF_LIA Gomory cuts, Enum residual constraints, and --value-units=as-written", async () => {
    const src = `
      package InProcessExact {
        private import ScalarValues::*;
        private import ISQ::*;
        private import SI::*;
        enum def Mode { enum Idle; enum Run; enum Fault; }
        attribute x : Integer[1];
        attribute y : Integer[1];
        attribute p : Integer[1];
        attribute q : Integer[1];
        attribute m : Mode[1];
        attribute len : LengthValue[1];

        assert constraint liaRangeUnsat { 2 * x == 1 }
        assert constraint liaGomoryUnsat { 2 * p + 2 * q == 1 }
        assert constraint liaSat { x >= 1 and x <= 2 and x + y == 5 and y >= 3 }
        assert constraint enumSat { m != Mode::Fault and (m == Mode::Run or m == Mode::Fault) }
        assert constraint unitWritten { len >= 500 [mm] and len <= 2 [m] }
      }
    `;

    const db = await loadModelDb(src);
    const repSi = await verifyModelConstraints(db, { ranges: true, solve: true, valueUnits: "si" });

    const liaRangeUnsat = repSi.constraints.find((c) => c.name === "liaRangeUnsat")!;
    assert.strictEqual(liaRangeUnsat.verdict, "violated");

    const liaGomoryUnsat = repSi.constraints.find((c) => c.name === "liaGomoryUnsat")!;
    assert.strictEqual(liaGomoryUnsat.solve?.status, "unsatisfiable");

    const liaSat = repSi.constraints.find((c) => c.name === "liaSat")!;
    assert.strictEqual(liaSat.solve?.status, "satisfiable");
    if (liaSat.solve?.status === "satisfiable") {
      assert.strictEqual(liaSat.solve.witness["x"]?.kind, "integer");
    }

    const enumSat = repSi.constraints.find((c) => c.name === "enumSat")!;
    assert.strictEqual(enumSat.solve?.status, "satisfiable");
    if (enumSat.solve?.status === "satisfiable") {
      const mw = enumSat.solve.witness["m"];
      assert.strictEqual(mw?.kind, "enum");
      if (mw?.kind === "enum") {
        assert.strictEqual(mw.literal, "Run");
      }
    }

    const repWritten = await verifyModelConstraints(db, { ranges: true, solve: true, valueUnits: "as-written" });
    const unitC = repWritten.constraints.find((c) => c.name === "unitWritten")!;
    assert.ok(unitC);
    const lenRange = repWritten.narrowedRanges.get("len");
    assert.ok(lenRange);
    assert.ok(formatPropagatedDomain(lenRange).includes("[mm]"));
  });

  it("exercises z3-driver subprocess protocol end-to-end with a mock z3 executable", async () => {
    const mockPath = path.join(__dirname, "_mock_z3_test.cjs");
    fs.writeFileSync(
      mockPath,
      `#!/usr/bin/env node
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  if (input.includes("(assert (not ")) {
    process.stdout.write("sat\\n");
  } else {
    process.stdout.write("sat\\n((radius (/ 3 2)))\\n");
  }
});
`,
      { mode: 0o755 },
    );

    try {
      const src = `
        package MockTank {
          attribute def Real;
          attribute radius : Real[1];
          assert constraint fits { radius * radius <= 10.0 and radius >= 1.0 }
        }
      `;
      const db = await loadModelDb(src);
      const report = await verifyModelConstraints(db, {
        ranges: true,
        solve: true,
        backend: "z3",
        z3Path: mockPath,
      });
      const fits = report.constraints.find((c) => c.name === "fits")!;
      assert.strictEqual(fits.solve?.status, "satisfiable");
      if (fits.solve?.status === "satisfiable") {
        assert.strictEqual(formatSysML2Value(fits.solve.witness["radius"]!), "1.5");
      }
    } finally {
      if (fs.existsSync(mockPath)) fs.unlinkSync(mockPath);
    }
  });
});
