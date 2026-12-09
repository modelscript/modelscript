// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { buildPsseDiagram, renderPsseSvg } from "../../../packages/diagram/src/psse-diagram-builder.js";
import { computeAdaptiveGridLayoutScales, extractPsse3dScene, pickFreeSectorAngles } from "../src/cad.js";
import { createPsseDiagramBackend } from "../src/diagram-backend.js";
import { lintPsseWorkspace } from "../src/lints/workspace.js";
import { applyPsseDiagramWriteback, deletePsseDiagramComponents, getPsseDefinition, getPsseHover } from "../src/lsp.js";
import { extractDyrCstRecords, parsePsseCstDocument, unquoteCstValue } from "../src/parser/cst-tokens.js";
import { parseRaw } from "../src/parser/raw-parser.js";

function applyEditsToString(
  doc: string,
  edits: Array<{
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
    newText: string;
  }>,
): string {
  const lines = doc.split("\n");
  const off = (p: { line: number; character: number }) =>
    lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  let out = doc;
  for (const e of [...edits].sort((a, b) => off(b.range.start) - off(a.range.start))) {
    out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
  }
  return out;
}

describe("PSS/E Diagram & Parser Hardening", () => {
  it("supports @orient(0|90) end-to-end across raw-parser, diagram-builder, SVG, backend properties, and simultaneous move+rotate", async () => {
    const raw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "ORIENT TEST",
      "CASE",
      "1, 'BUS ONE     ', 230.000, 3, 1, 1, 1, 1.0200, 0.0000 / @pos(300, 200) @orient(90)",
      "2, 'BUS TWO     ', 230.000, 1, 1, 1, 1, 1.0000, -2.5000",
      "0 / END OF BUS DATA, BEGIN BRANCH DATA",
      "1, 2, '1 ', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0, 0, 0, 0, 1, 1, 0",
      "0 / END OF BRANCH DATA",
      "Q",
    ].join("\n");

    const parsed = parseRaw(raw);
    assert.equal(parsed.buses.get(1)?.orientation, 90);
    assert.equal(parsed.buses.get(2)?.orientation, undefined);

    const graph = buildPsseDiagram(parsed);
    const bus1Node = graph.cells.find((c) => c.id === "bus_1");
    assert.ok(bus1Node);
    assert.equal(bus1Node.width, 56);
    assert.ok((bus1Node.height ?? 0) >= 120);
    assert.equal(Math.round((bus1Node.x ?? 0) + (bus1Node.width ?? 0) / 2), 300);
    assert.equal(Math.round((bus1Node.y ?? 0) + (bus1Node.height ?? 0) / 2), 200);
    assert.equal(bus1Node.data?.["orientation"], 90);

    const bus2Node = graph.cells.find((c) => c.id === "bus_2");
    assert.ok(bus2Node);
    assert.equal(bus2Node.data?.["orientation"], 0);
    assert.ok((bus2Node.width ?? 0) > (bus2Node.height ?? 0));

    const svg = renderPsseSvg(parsed);
    assert.ok(svg.includes('data-orient="90"'));
    assert.ok(svg.includes("rotate(-90 "));

    // Backend getComponentProperties exposes orientation
    const uri = "file:///workspace/orient.raw";
    let currentDoc = raw;
    const backend = createPsseDiagramBackend({ getDocumentText: (u) => (u === uri ? currentDoc : undefined) });
    const props1 = await backend.getComponentProperties!({ uri, componentName: "bus_1" });
    assert.equal(props1?.values?.["orientation"], 90);
    const props2 = await backend.getComponentProperties!({ uri, componentName: "bus_2" });
    assert.equal(props2?.values?.["orientation"], 0);

    // Simultaneous move + rotate on bus_2 persists into `.sld` sidecar without mutating `.raw`
    const editRes = await backend.applyEdits!({
      uri,
      seq: 1,
      actions: [
        { type: "move", items: [{ id: "bus_2", name: "bus_2", x: 522, y: 380, width: 156, height: 40 }] },
        { type: "rotate", item: { id: "bus_2", name: "bus_2", x: 522, y: 380, rotation: 90 } },
      ],
    });
    assert.equal(editRes.edits.length, 0, "Spatial move/rotate must keep .raw untouched");
    assert.equal(editRes.sidecarUri, "file:///workspace/orient.sld");
    assert.ok(editRes.sidecarContent?.includes("BUS, 2, 600.0, 400.0"));

    const overlaidData = await backend.getData!({ uri, sidecarContent: editRes.sidecarContent });
    const cells =
      (
        overlaidData as {
          cells?: Array<{
            id: string;
            x?: number;
            y?: number;
            width?: number;
            height?: number;
            data?: Record<string, unknown>;
          }>;
        }
      )?.cells ?? [];
    const overlaidBus1 = cells.find((c) => c.id === "bus_1");
    const overlaidBus2 = cells.find((c) => c.id === "bus_2");
    assert.ok(overlaidBus1 && overlaidBus2);
    // Legacy @pos(300, 200) @orient(90) still honored on bus_1
    assert.equal(overlaidBus1.data?.["orientation"], 90);
    assert.equal(Math.round((overlaidBus1.x ?? 0) + (overlaidBus1.width ?? 0) / 2), 300);
    // Sidecar position + orientation honored on bus_2
    assert.equal(overlaidBus2.data?.["orientation"], 90);
    assert.equal(Math.round((overlaidBus2.x ?? 0) + (overlaidBus2.width ?? 0) / 2), 600);
    assert.equal(Math.round((overlaidBus2.y ?? 0) + (overlaidBus2.height ?? 0) / 2), 400);

    // Fallback writeback preserves existing @orient(90) when editing another field on a malformed/truncated line
    const malformedBusRaw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "MALFORMED",
      "CASE",
      "1, 'BUS1', 230, 3, 1, 1, 1, 1.0, 0.0 / @pos(300, 200) @orient(90)",
      "0 / END OF BUS DATA",
      "Q",
    ].join("\n");
    const afterVm = applyPsseDiagramWriteback(malformedBusRaw, "bus_1", { vm: 1.04 });
    assert.ok(afterVm.includes("@orient(90)"));
    assert.ok(afterVm.includes("@pos(300, 200)"));
  });

  it("parses SwitchedShuntRecord n2..n8 and b2..b8 blocks", () => {
    const raw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "SW SHUNT",
      "CASE",
      "1, 'BUS 1       ', 230.000, 3, 1, 1, 1, 1.0000, 0.0000",
      "0 / END OF BUS DATA",
      "0 / END OF LOAD DATA",
      "0 / END OF FIXED SHUNT DATA",
      "0 / END OF GENERATOR DATA",
      "0 / END OF BRANCH DATA",
      "0 / END OF TRANSFORMER DATA",
      "0 / END OF AREA DATA",
      "0 / END OF TWO-TERMINAL DC DATA",
      "0 / END OF VSC DC DATA",
      "1, 2, 0, 1, 1.0500, 0.9500, 0, 100.0, '        ', 20.000, 2, 10.0, 3, 15.0, 4, -20.0, 1, 5.0, 2, 7.5, 3, 12.5, 1, 25.0, 2, 30.0",
      "0 / END OF SWITCHED SHUNT DATA",
      "Q",
    ].join("\n");

    const parsed = parseRaw(raw);
    assert.equal(parsed.switchedShunts.length, 1);
    const sw = parsed.switchedShunts[0]!;
    assert.equal(sw.n1, 2);
    assert.equal(sw.b1, 10);
    assert.equal(sw.n2, 3);
    assert.equal(sw.b2, 15);
    assert.equal(sw.n3, 4);
    assert.equal(sw.b3, -20);
    assert.equal(sw.n4, 1);
    assert.equal(sw.b4, 5);
    assert.equal(sw.n5, 2);
    assert.equal(sw.b5, 7.5);
    assert.equal(sw.n6, 3);
    assert.equal(sw.b6, 12.5);
    assert.equal(sw.n7, 1);
    assert.equal(sw.b7, 25);
    assert.equal(sw.n8, 2);
    assert.equal(sw.b8, 30);
  });

  it("unescapes doubled Fortran single quotes and passes source into extractDyrCstRecords", () => {
    assert.equal(unquoteCstValue({ type: "QuotedString", text: "'O''BRIEN  '" }), "O'BRIEN");
    assert.equal(unquoteCstValue({ type: "QuotedString", text: '"PLAIN"' }), "PLAIN");

    const dyr = "1 'EXST1' '1' 0.02 1.15 -1.15 1.00 10.0 200.0 0.05 5.00 -5.00 0.10 0.03 0.0 /\n";
    const cstDoc = parsePsseCstDocument(dyr);
    assert.equal(cstDoc.source, dyr);
    const recs = extractDyrCstRecords(cstDoc);
    assert.equal(recs.length, 1);
    const negField = recs[0]!.conFields.find((f) => f.value === "-1.15");
    assert.ok(negField, "expected composite negative field -1.15 to preserve exact rawText from doc.source");
    assert.equal(negField.rawText, "-1.15");
    assert.equal(dyr.slice(negField.startOffset, negField.endOffset), "-1.15");
  });

  it("handles negative br.j metered-end branches, 11-col transformer writeback, and non-destructive writeback fallback", async () => {
    const raw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "NEG J & 11-COL XFMR",
      "CASE",
      "1, 'BUS 1       ', 230.000, 3, 1, 1, 1, 1.0200, 0.0000",
      "2, 'BUS 2       ', 230.000, 1, 1, 1, 1, 1.0000, -1.0000",
      "3, 'BUS 3       ', 138.000, 1, 1, 1, 1, 0.9900, -2.0000",
      "0 / END OF BUS DATA",
      "0 / END OF LOAD DATA",
      "0 / END OF FIXED SHUNT DATA",
      "0 / END OF GENERATOR DATA",
      "1, -2, '1 ', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0, 0, 0, 0, 1, 1, 0",
      "0 / END OF BRANCH DATA",
      "1, 3, 0, '1 ', 1, 1, 0.00000, 0.00000, 2, 'T1          ', 1",
      "0.00200, 0.05000, 100.00",
      "1.0000, 230.00, 0.00, 150.00, 0.00, 0.00, 0, 0, 1.1000, 0.9000, 1.1000, 0.9000, 33, 0, 0.00000, 0.00000, 0.00",
      "1.0000, 138.00",
      "0 / END OF TRANSFORMER DATA",
      "Q",
    ].join("\n");

    const parsed = parseRaw(raw);
    const graph = buildPsseDiagram(parsed);
    const brCell = graph.cells.find((c) => c.id === "branch_1_2_1");
    assert.ok(brCell, "negative br.j (-2) should produce cell branch_1_2_1");
    assert.equal((brCell.target as { cell?: string })?.cell, "bus_2");
    assert.equal(brCell.data?.["toBus"], 2);

    const svg = renderPsseSvg(parsed);
    assert.ok(svg.includes('id="branch_1_2_1"'));

    const uri = "file:///workspace/negj.raw";
    const backend = createPsseDiagramBackend({ getDocumentText: (u) => (u === uri ? raw : undefined) });
    const brProps = await backend.getComponentProperties!({ uri, componentName: "branch_1_2_1" });
    assert.ok(brProps, "getComponentProperties should resolve branch_1_2_1 for negative br.j");
    assert.equal(brProps?.values?.["j"], -2);

    // Branch writeback via branch_1_2_1
    const afterBr = applyPsseDiagramWriteback(raw, "branch_1_2_1", { x: 0.075, st: 0 });
    const parsedBr = parseRaw(afterBr);
    assert.equal(parsedBr.branches[0]?.x, 0.075);
    assert.equal(parsedBr.branches[0]?.st, 0);

    // 11-column transformer writeback updates col 9 (NAME) and col 10 (STAT) without shifting columns
    const afterXf = applyPsseDiagramWriteback(raw, "xfmr_1_3_1", { name: "MAIN_T1", stat: 0 });
    const parsedXf = parseRaw(afterXf);
    assert.equal(parsedXf.transformers[0]?.name.trim(), "MAIN_T1");
    assert.equal(parsedXf.transformers[0]?.stat, 0);

    // Unhandled cellId (e.g. 3W tertiary leg or HVDC) returns sourceText unchanged instead of calling writeRaw()
    const unchanged = applyPsseDiagramWriteback(raw, "xfmr_1_3_1_w3", { stat: 0 });
    assert.equal(unchanged, raw);
    const unchangedHvdc = applyPsseDiagramWriteback(raw, "hvdc_1_2_1", { mdc: 0 });
    assert.equal(unchangedHvdc, raw);
  });

  it("supports .dyr diagram cell IDs end-to-end and companion .dyr colon lookup keys", async () => {
    const dyr = [
      "// Dynamic data",
      "1 'GENROU' '1' 6.50 0.05 0.50 0.06 5.14 2.00 1.80 1.70 0.60 0.80 0.20 0.13 0.09 0.35 /",
      "1 'EXST1'  '1' 0.02 1.15 -1.15 1.00 10.0 200.0 0.05 5.00 -5.00 0.10 0.03 0.0 /",
    ].join("\n");

    const uri = "file:///workspace/case.dyr";
    let currentDyr = dyr;
    const backend = createPsseDiagramBackend({ getDocumentText: (u) => (u === uri ? currentDyr : undefined) });

    // 1. getData emits consistent dyr_<ibus>_<id>_<model> IDs
    const diag = await backend.getData({ uri });
    assert.ok(diag);
    const nodeIds = new Set(diag.nodes.map((n) => n.id));
    assert.ok(nodeIds.has("dyr_1_1_GENROU"), `expected dyr_1_1_GENROU in ${[...nodeIds].join(", ")}`);
    assert.ok(nodeIds.has("dyr_1_1_EXST1"), `expected dyr_1_1_EXST1 in ${[...nodeIds].join(", ")}`);

    // 2. getComponentProperties works for dyr_1_1_GENROU
    const props = await backend.getComponentProperties!({ uri, componentName: "dyr_1_1_GENROU" });
    assert.ok(props);
    assert.equal(props?.values?.["H"], 5.14);

    // 3. applyEdits parameter update on dyr_1_1_GENROU updates H surgically
    const editRes = await backend.applyEdits!({
      uri,
      seq: 1,
      actions: [{ type: "updateProperty", name: "dyr_1_1_GENROU", key: "H", value: 6.25 }],
    });
    currentDyr = applyEditsToString(currentDyr, editRes.edits);
    assert.ok(currentDyr.includes("6.25"));
    assert.ok(currentDyr.includes("// Dynamic data"));

    // 4. deletePsseDiagramComponents deletes dyr_1_1_EXST1 cleanly
    const afterDel = deletePsseDiagramComponents(currentDyr, ["dyr_1_1_EXST1"]);
    assert.ok(afterDel.includes("GENROU"));
    assert.ok(!afterDel.includes("EXST1"));

    // 5. Companion .dyr lookup with `${ibus}:${id}` colon keys in hover and definition
    const raw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "COMPANION",
      "CASE",
      "1, 'BUS 1       ', 230.000, 3, 1, 1, 1, 1.0000, 0.0000",
      "0 / END OF BUS DATA",
      "0 / END OF LOAD DATA",
      "0 / END OF FIXED SHUNT DATA",
      "1, '2 ', 100.000, 0.000, 50.000, -50.000, 1.0000, 0, 100.00, 0.00000, 0.20000, 0.00000, 0.00000, 1.0000, 1, 100.0, 200.000, 0.000",
      "0 / END OF GENERATOR DATA",
      "Q",
    ].join("\n");
    const colonGenRec = {
      ibus: 1,
      model: "GENROU",
      id: "2",
      category: "generator" as const,
      con: [6.5, 0.05, 0.5, 0.06, 7.77],
      namedParams: { H: 7.77 },
      span: { startOffset: 0, endOffset: 20, line: 1, column: 1 },
    };
    const mockWorkspace = {
      getNativeFileIndex: () => ({}),
      indexDocumentText: () => {},
      findCompanionUri: () => "file:///workspace/comp.dyr",
      listDocumentUris: () => ["file:///workspace/comp.dyr"],
      getParsedModel: () => ({
        records: [colonGenRec],
        generatorsByBusId: new Map([["1:2", colonGenRec]]),
        excitersByBusId: new Map(),
        governorsByBusId: new Map(),
        stabilizersByBusId: new Map(),
      }),
    };
    const hover = getPsseHover(raw, { line: 7, character: 4 }, "file:///workspace/comp.raw", mockWorkspace as never);
    assert.ok(hover?.contents.value.includes("7.77"), "hover should resolve companion .dyr via 1:2 colon key");
    const def = getPsseDefinition(raw, { line: 7, character: 4 }, "file:///workspace/comp.raw", mockWorkspace as never);
    assert.equal(def?.uri, "file:///workspace/comp.dyr");
  });

  it("matches companion .dyr against matching user .raw even when stdlib .raw precedes it", () => {
    const stdlibRaw = [
      "0, 100.00, 33, 0, 1, 60.00",
      "STDLIB",
      "CASE",
      "1, 'STD1', 230.0, 3, 1, 1, 1, 1.0, 0.0",
      "0 / END OF BUS DATA",
      "Q",
    ].join("\n");
    const userRaw = [
      "0, 100.00, 35, 0, 1, 50.00",
      "SYRIA",
      "CASE",
      "101, 'DEIR_ALI', 400.0, 3, 1, 1, 1, 1.02, 0.0",
      "0 / END OF BUS DATA",
      "0 / END OF LOAD DATA",
      "0 / END OF FIXED SHUNT DATA",
      "101, '1 ', 400.0, 0.0, 200.0, -100.0, 1.02, 0, 0, 500.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 500.0, 50.0, 1, 1.0",
      "0 / END OF GENERATOR DATA",
      "Q",
    ].join("\n");
    const userDyr = "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 2.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /";

    const docs = new Map<string, string>([
      ["psse://stdlib/IEEE9.raw", stdlibRaw],
      ["file:///SyriaGrid400kV.raw", userRaw],
      ["file:///SyriaGrid400kV.dyr", userDyr],
    ]);
    const diags = lintPsseWorkspace(docs, "file:///SyriaGrid400kV.dyr");
    const errs = diags.filter((d) => d.severity === "error");
    assert.equal(
      errs.length,
      0,
      `Expected 0 errors when stdlib precedes user .raw, got: ${errs.map((e) => e.message).join("; ")}`,
    );
  });

  it("extracts a procedural 3D power grid scene with substations, voltage pillars, and elevated lines", () => {
    const raw = [
      "0, 100.00, 35, 0, 1, 50.00",
      "GEO3D",
      "TEST",
      "101, 'HUB_400     ', 400.0, 3, 1, 1, 1, 1.02, 0.0",
      "201, 'HUB_230     ', 230.0, 1, 1, 1, 1, 0.99, -2.0",
      "202, 'SPUR_230    ', 230.0, 1, 1, 1, 1, 0.94, -6.0",
      "0 / END OF BUS DATA, BEGIN LOAD DATA",
      "202, '1 ', 1, 1, 1, 80.0, 20.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
      "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
      "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
      "101, '1 ', 82.0, 20.0, 200.0, -100.0, 1.02, 0, 0, 250.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 10.0, 1, 1.0",
      "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
      "201, 202, '1 ', 0.01, 0.06, 0.03, 250.0, 250.0, 250.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 50.0, 1, 1.0",
      "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
      "101, 201, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_400_230', 1, 1, 1.0",
      "0.001, 0.02, 100.0",
      "1.0, 400.0, 0.0, 400.0, 400.0, 400.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0",
      "1.0, 230.0",
      "0 / END OF TRANSFORMER DATA, BEGIN SUBSTATION DATA",
      "1, 'HUB', 33.5127, 36.3104, 100.0",
      "1, 'N101', 101, 1",
      "2, 'N201', 201, 1",
      "0 / END OF SUBSTATION NODE DATA",
      "0 / END OF SWITCHING DEVICE DATA",
      "0 / END OF SUBSTATION TERMINALS",
      "2, 'SPUR', 37.0514, 41.2208, 100.0",
      "1, 'N202', 202, 1",
      "0 / END OF SUBSTATION NODE DATA",
      "0 / END OF SWITCHING DEVICE DATA",
      "0 / END OF SUBSTATION TERMINALS",
      "0 / END OF SUBSTATION DATA",
      "Q",
    ].join("\n");
    const scene = extractPsse3dScene(raw);
    const terrain = scene.components.find((c) => c.name === "GridTerrain");
    assert.ok(terrain, "Expected GridTerrain component");
    assert.ok(terrain.proceduralMesh.vertexColors, "Expected IDW vertexColors on GridTerrain");
    assert.equal(terrain.proceduralMesh.vertexColors.length, terrain.proceduralMesh.vertices.length);
    assert.ok(
      scene.components.some((c) => c.name === "GridBorder"),
      "Expected Syria GridBorder spline",
    );
    assert.ok(
      scene.components.some((c) => c.name === "GridRiver"),
      "Expected Euphrates GridRiver spline",
    );

    const bus101 = scene.components.find((c) => c.name.startsWith("Bus_101_"));
    assert.ok(bus101);
    assert.equal(bus101.defaults.isHubLabel, true);
    assert.ok(Array.isArray(bus101.defaults.labelPos));
    assert.ok(scene.components.some((c) => c.name.startsWith("Voltage_202_")));
    assert.ok(scene.components.some((c) => c.name.startsWith("Gen_101_")));
    const line = scene.components.find((c) => c.name.startsWith("Line_201_202_"));
    assert.ok(line);
    assert.ok(Array.isArray(line.defaults.p1) && Array.isArray(line.defaults.p2));
    assert.equal(typeof line.defaults.sag, "number");
    assert.ok(scene.components.some((c) => c.name.startsWith("Xfmr_101_201_")));
    assert.equal(scene.tour?.sourceFormat, "psse");
    assert.equal(scene.tour?.stops.length, 3);

    for (const comp of scene.components) {
      const m = comp.proceduralMesh;
      assert.ok(m.vertices.every(Number.isFinite), `${comp.name} vertices must be finite`);
      assert.ok(m.normals.every(Number.isFinite), `${comp.name} normals must be finite`);
      if (m.vertexColors) {
        assert.equal(m.vertexColors.length, m.vertices.length);
        assert.ok(m.vertexColors.every(Number.isFinite), `${comp.name} vertexColors must be finite`);
      }
    }
  });

  it("deduplicates mirrored/alias .dyr URIs in lintPsseWorkspace to prevent false P5002 duplicates", () => {
    const raw = [
      "0, 100.00, 35, 0, 1, 50.00",
      "SYRIA TEST",
      "50 HZ",
      "101, 'DAMASCUS    ', 400.0, 3, 1, 1, 1, 1.02, 0.0",
      "0 / END OF BUS DATA, BEGIN LOAD DATA",
      "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
      "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
      "101, '1 ', 200.0, 40.0, 300.0, -150.0, 1.02, 0, 0, 400.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 400.0, 20.0, 1, 1.0",
      "0 / END OF GENERATOR DATA",
      "Q",
    ].join("\n");
    const dyr = [
      "// Dynamic data",
      "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 2.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
      "101 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /",
      "101 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /",
    ].join("\n");
    const docs = new Map<string, string>([
      ["file:///embed_2/SyriaGrid400kV.raw", raw],
      ["file:///sandbox/SyriaGrid400kV.dyr", dyr],
      ["file:///embed_2/SyriaGrid400kV.dyr", dyr],
      ["file:/sandbox/SyriaGrid400kV.dyr", dyr],
    ]);
    for (const root of ["file:///sandbox/SyriaGrid400kV.dyr", "file:///embed_2/SyriaGrid400kV.raw"]) {
      const diags = lintPsseWorkspace(docs, root);
      const p5002 = diags.filter((d) => d.code === "P5002");
      assert.equal(
        p5002.length,
        0,
        `Unexpected P5002 duplicate errors for root=${root}: ${p5002.map((d) => d.message).join("; ")}`,
      );
      const errs = diags.filter((d) => d.severity === "error");
      assert.equal(errs.length, 0, `Unexpected errors for root=${root}: ${errs.map((d) => d.message).join("; ")}`);
    }
  });

  it("extracts SyriaGrid400kV 3D scene and resolves root-relative .tables.bin to sibling modelscript-core.wasm in browser context", () => {
    const examplesPath = path.resolve(
      import.meta.dirname,
      "../../../apps/docs/docs/.vitepress/theme/data/language-examples.generated.json",
    );
    if (fs.existsSync(examplesPath)) {
      const examples = JSON.parse(fs.readFileSync(examplesPath, "utf8")) as Array<{ slug: string; code: string }>;
      const psseExample = examples.find((e) => e.slug === "psse");
      assert.ok(psseExample, "Expected psse landing page example in language-examples.generated.json");
      const scene = extractPsse3dScene(psseExample.code);
      assert.ok(scene.components.length > 50, `Expected SyriaGrid400kV 3D components, got ${scene.components.length}`);
      const syriaTerrain = scene.components.find((c) => c.name === "GridTerrain");
      assert.ok(syriaTerrain?.proceduralMesh.vertexColors?.length, "Syria GridTerrain must include IDW vertexColors");
      assert.ok(
        scene.components.some((c) => c.name === "GridBorder"),
        "Syria scene must include GridBorder",
      );
      assert.ok(
        scene.components.some((c) => c.name === "GridRiver"),
        "Syria scene must include GridRiver",
      );
      const hubCount = scene.components.filter((c) => c.defaults?.isHubLabel === true).length;
      assert.ok(hubCount >= 3 && hubCount <= 7, `Expected 3..7 spaced hub labels, got ${hubCount}`);
      const towers = scene.components.filter((c) => c.name.startsWith("Tower_"));
      assert.ok(towers.length > 0, "Expected instanced lattice Tower_* components along Syria corridors");
      assert.ok(
        towers.every((t) => t.shapeType === "lattice_tower" && t.proceduralMesh.vertices.length > 0),
        "Every Tower_* component must use non-empty lattice_tower geometry",
      );
      const busComps = scene.components.filter((c) => c.name.startsWith("Bus_"));
      assert.ok(
        busComps.every((b) => typeof b.defaults?.busScale === "number" && Number.isFinite(b.defaults.busScale)),
        "Every Bus_* component must carry finite defaults.busScale",
      );
      const lineComps = scene.components.filter((c) => c.name.startsWith("Line_"));
      assert.ok(
        lineComps.every((l) => typeof l.defaults?.beadRadius === "number" && Number.isFinite(l.defaults.beadRadius)),
        "Every Line_* component must carry finite defaults.beadRadius",
      );
      assert.equal(scene.tour?.sourceFormat, "psse");
    }

    const bindingsPath = path.resolve(import.meta.dirname, "../src-gen/bindings.js");
    const bindingsSrc = fs.readFileSync(bindingsPath, "utf8");
    const fnMatch = bindingsSrc.match(/function isRemoteUrl[\s\S]*?function resolveCoreWasmLocation\([\s\S]*?\n\}/);
    assert.ok(fnMatch, "Expected resolveCoreWasmLocation in languages/psse/src-gen/bindings.js");

    const sandbox: Record<string, unknown> = {
      URL,
      window: {},
      location: { href: "https://modelscript.org/" },
      getNodePathModule: () => null,
      getNodeFsModule: () => null,
      getCoreWasmModuleCache: () => new Map(),
    };
    vm.runInNewContext(
      `${fnMatch[0]}; globalThis.__resolved = resolveCoreWasmLocation("/lsp/server/dist/psse.tables.bin");`,
      sandbox,
    );
    assert.equal(sandbox.__resolved, "https://modelscript.org/lsp/server/dist/modelscript-core.wasm");
  });

  it("computes density-adaptive 3D scales and places equipment in widest unoccupied angular sectors", () => {
    const busPos = new Map<number, { x: number; z: number }>([
      [1, { x: 0, z: 0 }],
      [2, { x: 1.5, z: 0.4 }],
      [3, { x: 0.8, z: 1.3 }],
      [4, { x: 2.0, z: 1.5 }],
      [5, { x: 24, z: 20 }],
    ]);
    const equipmentCounts = new Map<number, number>([
      [1, 3],
      [2, 2],
      [3, 2],
      [4, 2],
      [5, 1],
    ]);
    const { busScale, sceneScale } = computeAdaptiveGridLayoutScales(busPos, equipmentCounts, {
      minX: 0,
      maxX: 24,
      minZ: 0,
      maxZ: 20,
    });
    assert.ok(Number.isFinite(sceneScale) && sceneScale > 0, `Expected positive sceneScale, got ${sceneScale}`);
    const denseScale = busScale.get(1)!;
    const sparseScale = busScale.get(5)!;
    assert.ok(Number.isFinite(denseScale) && denseScale > 0);
    assert.ok(Number.isFinite(sparseScale) && sparseScale > 0);
    assert.ok(
      denseScale < sparseScale,
      `Expected dense cluster busScale (${denseScale}) < sparse busScale (${sparseScale})`,
    );

    const occupied = [0, 0.2, -0.2];
    const picked = pickFreeSectorAngles(occupied, 2);
    assert.equal(picked.length, 2);
    for (const angle of picked) {
      for (const occ of occupied) {
        const diff = Math.abs(Math.atan2(Math.sin(angle - occ), Math.cos(angle - occ)));
        assert.ok(diff > 0.8, `Expected picked angle ${angle} away from occupied ${occ} (diff=${diff})`);
      }
    }
  });
});
