// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { HmErrorCode, computeHarrisMatrix, lintHarrisMatrixDocument, parseEdtfRange } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("Harris Matrix DSL Parser, Validator & DAG Analyzer (@modelscript/harris-matrix)", () => {
  it("parses valid Harris Matrix and computes transitive reduction and topological strata layers", () => {
    const src = `
matrix Trench_East {
  unit 101 {
    type: deposit;
    period: "Modern";
    edtf: "1920";
    above: 102, 104;
  }
  unit 102 {
    type: cut;
    period: "Medieval";
    edtf: "1350/1400";
    cuts: 103;
  }
  unit 103 {
    type: deposit;
    period: "Roman";
    edtf: "0120";
    equal: 104;
  }
  unit 104 {
    type: deposit;
    period: "Roman";
    edtf: "011X";
  }
}`;

    const tree = parser.parse(src);
    const hasErr =
      typeof (tree.rootNode as any).hasError === "function"
        ? (tree.rootNode as any).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasErr, false);
    assert.deepEqual(lintHarrisMatrixDocument(tree.rootNode as any, src), []);

    const result = computeHarrisMatrix(src);
    assert.equal(result.matrixName, "Trench_East");
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.units.length, 4);

    // 101 -> 103 (via 104 equal 103) is redundant because 101 -> 102 -> 103
    assert.deepEqual(result.reducedEdges, [
      { from: "101", to: "102" },
      { from: "102", to: "103" },
    ]);
    assert.deepEqual(result.layers, [["101"], ["102"], ["103", "104"]]);
  });

  it("detects stratigraphic cycles across above, cuts, and equal equivalences", () => {
    const cycleSrc = `
matrix CycleSite {
  unit A {
    type: deposit;
    above: B;
  }
  unit B {
    type: cut;
    cuts: C;
  }
  unit C {
    type: deposit;
    equal: D;
  }
  unit D {
    type: fill;
    above: A;
  }
}`;
    const tree = parser.parse(cycleSrc);
    const diags = lintHarrisMatrixDocument(tree.rootNode as any, cycleSrc);
    assert.ok(diags.some((d) => d.code === HmErrorCode.STRATIGRAPHIC_CYCLE.code));

    const res = computeHarrisMatrix(cycleSrc);
    assert.ok(res.diagnostics.some((d) => d.code === HmErrorCode.STRATIGRAPHIC_CYCLE.code));
    assert.deepEqual(res.reducedEdges, []);
  });

  it("detects self-references, undefined context IDs, and duplicate units", () => {
    const badRefs = `
matrix RefErrors {
  unit U1 {
    type: interface;
    above: U1, MISSING_CTX;
  }
  unit U1 {
    type: deposit;
  }
}`;
    const tree = parser.parse(badRefs);
    const diags = lintHarrisMatrixDocument(tree.rootNode as any, badRefs);
    assert.ok(diags.some((d) => d.code === HmErrorCode.SELF_REFERENCE.code));
    assert.ok(diags.some((d) => d.code === HmErrorCode.UNDEFINED_CONTEXT.code));
    assert.ok(diags.some((d) => d.code === HmErrorCode.DUPLICATE_UNIT.code));
  });

  it("detects EDTF chronological inversions across above and cuts relations", () => {
    assert.deepEqual(parseEdtfRange("192X")?.minYear, 1920);
    assert.deepEqual(parseEdtfRange("192X")?.maxYear, 1929);

    const invSrc = `
matrix InversionSite {
  unit U1 {
    type: deposit;
    edtf: "-0200/-0100";
    above: U2;
  }
  unit U2 {
    type: structure;
    edtf: "0050/0100";
  }
  unit C1 {
    type: cut;
    edtf: "1200";
    cuts: U3;
  }
  unit U3 {
    type: deposit;
    edtf: "1450";
  }
}`;
    const tree = parser.parse(invSrc);
    const diags = lintHarrisMatrixDocument(tree.rootNode as any, invSrc);
    const inversions = diags.filter((d) => d.code === HmErrorCode.CHRONOLOGICAL_INVERSION.code);
    assert.equal(inversions.length, 2);
  });
});
