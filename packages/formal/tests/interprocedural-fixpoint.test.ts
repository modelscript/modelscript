// SPDX-License-Identifier: AGPL-3.0-or-later

import { NumericalInterval } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeCallGraphSccs,
  InterproceduralFixpointSolver,
  type InterproceduralRoutineNode,
} from "../src/abstract_interpretation/interprocedural_fixpoint.js";
import { FunctionSummaryRegistry, ptrNull, ptrTo } from "../src/index.js";

describe("Interprocedural Call-Graph Fixpoint (@modelscript/runtime)", () => {
  it("computes Tarjan SCCs in bottom-up topological order (callees before callers)", () => {
    const sccs = computeCallGraphSccs([
      { id: "main", callees: ["midA", "midB", "external_printf"] },
      { id: "midA", callees: ["leaf"] },
      { id: "midB", callees: ["leaf"] },
      { id: "leaf", callees: [] },
    ]);

    const indexOf = (id: string) => sccs.findIndex((scc) => scc.includes(id));
    assert.ok(indexOf("leaf") < indexOf("midA"), "leaf must precede midA");
    assert.ok(indexOf("leaf") < indexOf("midB"), "leaf must precede midB");
    assert.ok(indexOf("midA") < indexOf("main"), "midA must precede main");
    assert.ok(indexOf("midB") < indexOf("main"), "midB must precede main");
  });

  it("groups mutually recursive cycles into a single SCC ordered between callees and callers", () => {
    const sccs = computeCallGraphSccs([
      { id: "entry", callees: ["even"] },
      { id: "even", callees: ["odd", "base"] },
      { id: "odd", callees: ["even"] },
      { id: "base", callees: [] },
    ]);

    const cycleScc = sccs.find((scc) => scc.includes("even") && scc.includes("odd"));
    assert.ok(cycleScc, `Expected even & odd in same SCC, got: ${JSON.stringify(sccs)}`);
    assert.equal(cycleScc.length, 2);

    const baseIdx = sccs.findIndex((scc) => scc.includes("base"));
    const cycleIdx = sccs.indexOf(cycleScc);
    const entryIdx = sccs.findIndex((scc) => scc.includes("entry"));
    assert.ok(baseIdx < cycleIdx, "base must be analyzed before mutually recursive SCC");
    assert.ok(cycleIdx < entryIdx, "mutually recursive SCC must be analyzed before entry");
  });

  it("analyzes DAG routines bottom-up and propagates return intervals & diagnostics by file", () => {
    const executionOrder: string[] = [];
    const nodes: InterproceduralRoutineNode<{ code: string; message: string }>[] = [
      {
        id: "main",
        fileUri: "main.c",
        callees: ["helper"],
        analyze: (summaries) => {
          executionOrder.push("main");
          const h = summaries.get("helper");
          const diags =
            h?.returnInterval && h.returnInterval.contains(0)
              ? [{ code: "DIV_ZERO", message: "helper may return 0" }]
              : [];
          return {
            summary: { name: "main", language: "c", params: [] },
            diagnostics: diags,
          };
        },
      },
      {
        id: "helper",
        fileUri: "helper.c",
        callees: ["leaf"],
        analyze: (summaries) => {
          executionOrder.push("helper");
          const leafIv = summaries.get("leaf")?.returnInterval ?? NumericalInterval.TOP;
          return {
            summary: {
              name: "helper",
              language: "c",
              params: [],
              returnInterval: leafIv.sub(NumericalInterval.const(5)),
            },
            diagnostics: [],
          };
        },
      },
      {
        id: "leaf",
        fileUri: "leaf.c",
        callees: [],
        analyze: () => {
          executionOrder.push("leaf");
          return {
            summary: {
              name: "leaf",
              language: "c",
              params: [],
              returnInterval: NumericalInterval.const(5),
            },
            diagnostics: [],
          };
        },
      },
    ];

    const solver = new InterproceduralFixpointSolver<{ code: string; message: string }>();
    const result = solver.solve(nodes);

    assert.deepEqual(executionOrder, ["leaf", "helper", "main"]);
    assert.equal(result.converged, true);
    assert.equal(result.iterations, 3);
    assert.equal(result.summaries.get("helper")?.returnInterval?.low, 0);
    assert.equal(result.summaries.get("helper")?.returnInterval?.high, 0);
    assert.equal(result.diagnosticsByFile.get("main.c")?.length, 1);
    assert.equal(result.diagnosticsByFile.get("helper.c")?.length, 0);
    assert.equal(result.diagnosticsByFile.get("leaf.c")?.length, 0);
  });

  it("converges mutually recursive SCCs with widening within maxSccIterations", () => {
    // Bounded mutual recursion: f returns 0 or g(), g returns 1 or f() -> converges at [0, 1]
    const boundedNodes: InterproceduralRoutineNode<string>[] = [
      {
        id: "f",
        fileUri: "a.c",
        callees: ["g"],
        analyze: (summaries) => {
          const gIv = summaries.get("g")?.returnInterval ?? NumericalInterval.BOTTOM;
          const ret = NumericalInterval.ZERO.join(gIv);
          return {
            summary: { name: "f", language: "c", params: [], returnInterval: ret },
            diagnostics: [],
          };
        },
      },
      {
        id: "g",
        fileUri: "b.c",
        callees: ["f"],
        analyze: (summaries) => {
          const fIv = summaries.get("f")?.returnInterval ?? NumericalInterval.BOTTOM;
          const ret = NumericalInterval.ONE.join(fIv);
          return {
            summary: { name: "g", language: "c", params: [], returnInterval: ret },
            diagnostics: [],
          };
        },
      },
    ];

    const solver = new InterproceduralFixpointSolver<string>({ maxSccIterations: 8 });
    const boundedRes = solver.solve(boundedNodes);
    assert.equal(boundedRes.converged, true);
    assert.ok(boundedRes.iterations <= 4);
    assert.equal(boundedRes.summaries.get("f")?.returnInterval?.low, 0);
    assert.equal(boundedRes.summaries.get("f")?.returnInterval?.high, 1);
    assert.equal(boundedRes.summaries.get("g")?.returnInterval?.low, 0);
    assert.equal(boundedRes.summaries.get("g")?.returnInterval?.high, 1);

    // Growing self-recursion: h(n) = h(n-1) + 1 -> widens via thresholds to [0, +Infinity] and converges
    const growingNodes: InterproceduralRoutineNode<string>[] = [
      {
        id: "h",
        fileUri: "rec.c",
        callees: ["h"],
        analyze: (summaries) => {
          const hIv = summaries.get("h")?.returnInterval ?? NumericalInterval.BOTTOM;
          const step = hIv.isBottom() ? NumericalInterval.BOTTOM : hIv.add(NumericalInterval.ONE);
          const ret = NumericalInterval.ZERO.join(step);
          return {
            summary: {
              name: "h",
              language: "c",
              params: [],
              returnInterval: ret,
              returnPtr: hIv.isBottom() ? ptrTo("heap:1", undefined, NumericalInterval.ZERO, false) : ptrNull(),
            },
            diagnostics: [],
          };
        },
      },
    ];

    const growingRes = solver.solve(growingNodes);
    assert.equal(growingRes.converged, true);
    assert.equal(growingRes.summaries.get("h")?.returnInterval?.low, 0);
    assert.equal(growingRes.summaries.get("h")?.returnInterval?.high, Infinity);
    assert.equal(growingRes.summaries.get("h")?.returnPtr?.canBeNull, true);

    // Tight iteration cap reports converged = false when fixpoint is not reached in time
    const cappedSolver = new InterproceduralFixpointSolver<string>({ maxSccIterations: 2 });
    const cappedRes = cappedSolver.solve(growingNodes, new FunctionSummaryRegistry());
    assert.equal(cappedRes.converged, false);
    assert.equal(cappedRes.iterations, 2);
  });
});
