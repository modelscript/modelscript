// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeCorrespondenceImpact,
  createCorrespondencePagedStore,
  evaluateWorkspaceCorrespondences,
  makePolyglotSymbolId,
  persistCorrespondenceGraphToPagedStore,
  queryCorrespondenceNeighborsFromPagedStore,
  registerLanguageDomain,
  renderCorrespondenceMermaid,
  traceCorrespondenceSymbol,
  verifyVariantBudgetsWithSat,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "../src/index.js";

function makeSymIndex(
  items: Array<{
    lang: string;
    name: string;
    kind: string;
    ruleName: string;
    filePath: string;
    startOffset?: number;
    endOffset?: number;
    metadata?: Record<string, unknown>;
  }>,
): SymbolIndex {
  const symbols = new Map<SymbolId, SymbolEntry>();
  const byName = new Map<string, SymbolId[]>();
  const childrenOf = new Map<SymbolId | null, SymbolId[]>([[null, []]]);
  const symbolsByResource = new Map<string, SymbolId[]>();

  items.forEach((it, idx) => {
    const domId = registerLanguageDomain(it.lang);
    const id = makePolyglotSymbolId(domId, idx + 1);
    const entry: SymbolEntry = {
      id,
      kind: it.kind,
      name: it.name,
      ruleName: it.ruleName,
      namePath: `${it.lang}::${it.name}`,
      startOffset: it.startOffset ?? 0,
      endOffset: it.endOffset ?? 0,
      parentId: null,
      exports: [],
      inherits: [],
      metadata: it.metadata ?? {},
      fieldName: null,
      resourceId: it.filePath,
      documentUri: it.filePath,
      language: it.lang,
    };
    symbols.set(id, entry);
    byName.set(it.name, [...(byName.get(it.name) ?? []), id]);
    childrenOf.get(null)!.push(id);
    symbolsByResource.set(it.filePath, [...(symbolsByResource.get(it.filePath) ?? []), id]);
  });

  return { symbols, byName, childrenOf, symbolsByResource };
}

test("evaluateWorkspaceCorrespondences verifies ranges, mated pins, protection, FFI, and trace/impact purely from SymbolIndex", () => {
  const index = makeSymIndex([
    {
      lang: "lang-a",
      name: "SensorTemp",
      kind: "Variable",
      ruleName: "Signal",
      filePath: "a.src",
      metadata: {
        role: "bus_signal",
        rangeMin: -40,
        rangeMax: 125,
        rawMin: 0,
        rawMax: 4095,
        requiresCorrespondence: true,
      },
    },
    {
      lang: "lang-b",
      name: "SensorTemp",
      kind: "Variable",
      ruleName: "TypedVar",
      filePath: "b.src",
      metadata: { typeMin: 0, typeMax: 255, isSigned: false, isFloat: false, typeName: "uint8_t" },
    },
    {
      lang: "lang-a",
      name: "DanglingSig",
      kind: "Variable",
      ruleName: "Signal",
      filePath: "a.src",
      metadata: { requiresCorrespondence: true },
    },
    {
      lang: "lang-c",
      name: "J1.3",
      kind: "Pin",
      ruleName: "Pin",
      filePath: "board.sch",
      metadata: { connector: "J1", pin: "3", net: "CAN_H", safetyLevel: "ASIL-D" },
    },
    {
      lang: "lang-d",
      name: "J1.3",
      kind: "Cavity",
      ruleName: "Cavity",
      filePath: "harness.dat",
      metadata: { connector: "J1", pin: "3", net: "CAN_L", safetyLevel: "ASIL-D" },
    },
    {
      lang: "lang-c",
      name: "F1",
      kind: "Fuse",
      ruleName: "Limiter",
      filePath: "board.sch",
      metadata: { ratingA: 15, nets: ["VBAT"] },
    },
    {
      lang: "lang-d",
      name: "W1.1",
      kind: "Wire",
      ruleName: "Wire",
      filePath: "harness.dat",
      metadata: {
        ampacityA: 8,
        gaugeMm2: 0.35,
        lengthM: 4.5,
        net: "VBAT",
        safetyLevel: "ASIL-D",
        sharedResources: ["SP1"],
      },
    },
    {
      lang: "lang-d",
      name: "W_HEATER.1",
      kind: "Wire",
      ruleName: "Wire",
      filePath: "harness.dat",
      metadata: { ampacityA: 22, gaugeMm2: 1.5, lengthM: 1.0, net: "HTR", safetyLevel: "QM", sharedResources: ["SP1"] },
    },
  ]);

  const report = evaluateWorkspaceCorrespondences(index);
  const codes = new Set(report.diagnostics.map((d) => d.code));
  assert.ok(codes.has("EE001"));
  assert.ok(codes.has("EE002"));
  assert.ok(codes.has("EE003"));
  assert.ok(codes.has("EE004"));
  assert.ok(codes.has("EE005"));

  const chains = traceCorrespondenceSymbol(report, "SensorTemp");
  assert.ok(chains.some((c) => c.languages.includes("lang-a") && c.languages.includes("lang-b")));
  assert.ok(renderCorrespondenceMermaid(chains, "SensorTemp").includes("flowchart LR"));

  const impact = computeCorrespondenceImpact(report, "J1.3");
  assert.ok(impact.impactedLanguages.includes("lang-c"));
  assert.ok(impact.impactedLanguages.includes("lang-d"));
  assert.ok(impact.affectedDiagnostics.some((d) => d.code === "EE002"));

  const paged = createCorrespondencePagedStore();
  const { triplesInserted } = persistCorrespondenceGraphToPagedStore(report, paged);
  assert.ok(triplesInserted > 0);
  const firstEdge = report.edges[0]!;
  const neighbors = queryCorrespondenceNeighborsFromPagedStore(paged, firstEdge.fromId);
  assert.ok(neighbors.some((n) => n.targetId === firstEdge.toId));
});

test("verifyVariantBudgetsWithSat proves generic 150% overload counterexamples", () => {
  const overload = verifyVariantBudgetsWithSat(
    {
      features: ["Base", "OptA", "OptB"],
      constraints: ["Base || OptA"],
      branches: [
        {
          name: "Branch1",
          fuseRef: "F1",
          maxCurrentA: 15,
          loads: [
            { name: "BaseLoad", currentA: 3.5, optionExpr: "true" },
            { name: "LoadA", currentA: 8.0, optionExpr: "OptA" },
            { name: "LoadB", currentA: 6.0, optionExpr: "OptB" },
          ],
        },
      ],
    },
    "variants.json",
  );
  assert.equal(overload.length, 1);
  assert.equal(overload[0]?.code, "EE006");

  const safe = verifyVariantBudgetsWithSat(
    {
      features: ["Base", "OptA", "OptB"],
      constraints: ["Base || OptA", "!OptA || !OptB"],
      branches: [
        {
          name: "Branch1",
          fuseRef: "F1",
          maxCurrentA: 15,
          loads: [
            { name: "BaseLoad", currentA: 3.5, optionExpr: "true" },
            { name: "LoadA", currentA: 8.0, optionExpr: "OptA" },
            { name: "LoadB", currentA: 6.0, optionExpr: "OptB" },
          ],
        },
      ],
    },
    "variants.json",
  );
  assert.equal(safe.length, 0);
});

test("evaluateWorkspaceCorrespondences detects EE007 startBit and bitLength layout mismatches", () => {
  const index = makeSymIndex([
    {
      lang: "lang-bus",
      name: "PackCurr",
      kind: "Variable",
      ruleName: "Signal",
      filePath: "bus.dbc",
      metadata: { startBit: 16, bitLength: 16 },
    },
    {
      lang: "lang-ecu",
      name: "PackCurr",
      kind: "Variable",
      ruleName: "ISignal",
      filePath: "ecu.arxml",
      metadata: { startBit: 8, bitLength: 12 },
    },
  ]);

  const report = evaluateWorkspaceCorrespondences(index);
  const ee007 = report.diagnostics.filter((d) => d.code === "EE007");
  assert.equal(ee007.length, 1);
  assert.ok(ee007[0]!.message.includes("startBit"));
  assert.ok(ee007[0]!.message.includes("bitLength"));
});
