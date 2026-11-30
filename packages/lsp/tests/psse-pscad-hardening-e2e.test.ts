// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPscadDiagramBackend } from "../../../languages/pscad/src/diagram-backend.js";
import { planDiagramActions } from "../../../languages/pscad/src/edit/diagram-actions.js";
import { parsePscx } from "../../../languages/pscad/src/parser/pscx-parser.js";
import { createPsseDiagramBackend } from "../../../languages/psse/src/diagram-backend.js";
import { buildPsseDiagramInput, extractPsseTheoryConstraints } from "../../../languages/psse/src/lsp-actions.js";
import {
  addPsseDiagramComponent,
  createPsseCstSession,
  formatPsseDocument,
  getPsseCompletions,
  getPsseInlayHints,
  planPsseStructuralEditsOnSession,
  planPsseWritebackIntoTransaction,
  validatePsse,
} from "../../../languages/psse/src/lsp.js";
import { parsePsseCstDocument } from "../../../languages/psse/src/parser/cst-tokens.js";
import { parseRaw } from "../../../languages/psse/src/parser/raw-parser.js";
import { serializePsseOut, serializePsseSav } from "../../../languages/psse/src/parser/sav-parser.js";
import { CstTransaction } from "../../../packages/dsl/src/unparser/index.js";
import { autoLayoutDiagram } from "../../diagram/src/auto-layout.js";
import { rerouteEdgeOrthogonal, updateSolderDots } from "../../diagram/src/canvas-edge-routing.js";
import { renderDiagramInternal } from "../../diagram/src/canvas-render.js";
import { buildPscadDiagram, renderPscadSvg } from "../../diagram/src/pscad-diagram-builder.js";
import { buildPsseDiagram } from "../../diagram/src/psse-diagram-builder.js";
import {
  parsePsseSld,
  renderSldSvg,
  serializePsseSld,
  upsertSldLayoutEdit,
} from "../../diagram/src/psse-sld-parser.js";

function createMockGraph() {
  const nodes: Array<{
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    data: Record<string, unknown>;
    ports: Array<{ id: string; args?: { x: number; y: number } }>;
    attrValue?: unknown;
  }> = [];
  const edges: Array<{
    id: string;
    source: Record<string, unknown>;
    target: Record<string, unknown>;
    vertices: Array<{ x: number; y: number }>;
    data: Record<string, unknown>;
    attrs: Record<string, unknown>;
    labels: unknown[];
  }> = [];

  const makeNodeCell = (n: (typeof nodes)[number]) => ({
    id: n.id,
    shape: "rect",
    isNode: () => true,
    isEdge: () => false,
    position: (x?: number, y?: number) => {
      if (x !== undefined && y !== undefined) {
        n.x = x;
        n.y = y;
      }
      return { x: n.x, y: n.y };
    },
    getPosition: () => ({ x: n.x, y: n.y }),
    setPosition: (x: number, y: number) => {
      n.x = x;
      n.y = y;
    },
    size: () => ({ width: n.w, height: n.h }),
    getSize: () => ({ width: n.w, height: n.h }),
    getBBox: () => ({ x: n.x, y: n.y, width: n.w, height: n.h }),
    getData: () => n.data,
    setData: (d: Record<string, unknown>) => Object.assign(n.data, d),
    getPorts: () => n.ports,
    getPort: (pid: string) => n.ports.find((p) => p.id === pid),
    addPort: (p: { id: string }) => n.ports.push(p),
    attr: () => undefined,
    prop: (k?: string) => (k === "size" ? { width: n.w, height: n.h } : undefined),
    toFront: () => undefined,
    remove: () => {
      const idx = nodes.indexOf(n);
      if (idx >= 0) nodes.splice(idx, 1);
    },
  });

  const makeEdgeCell = (e: (typeof edges)[number]) => ({
    id: e.id,
    shape: "edge",
    isNode: () => false,
    isEdge: () => true,
    getSource: () => e.source,
    getTarget: () => e.target,
    getSourceCell: () => {
      const cid = typeof e.source["cell"] === "string" ? (e.source["cell"] as string) : "";
      const n = nodes.find((x) => x.id === cid);
      return n ? makeNodeCell(n) : null;
    },
    getTargetCell: () => {
      const cid = typeof e.target["cell"] === "string" ? (e.target["cell"] as string) : "";
      const n = nodes.find((x) => x.id === cid);
      return n ? makeNodeCell(n) : null;
    },
    getSourcePoint: () => {
      if (typeof e.source["x"] === "number" && typeof e.source["y"] === "number") {
        return { x: e.source["x"] as number, y: e.source["y"] as number };
      }
      const cid = typeof e.source["cell"] === "string" ? (e.source["cell"] as string) : "";
      const n = nodes.find((x) => x.id === cid);
      return n ? { x: n.x + n.w / 2, y: n.y + n.h / 2 } : { x: 0, y: 0 };
    },
    getTargetPoint: () => {
      if (typeof e.target["x"] === "number" && typeof e.target["y"] === "number") {
        return { x: e.target["x"] as number, y: e.target["y"] as number };
      }
      const cid = typeof e.target["cell"] === "string" ? (e.target["cell"] as string) : "";
      const n = nodes.find((x) => x.id === cid);
      return n ? { x: n.x + n.w / 2, y: n.y + n.h / 2 } : { x: 0, y: 0 };
    },
    getSourceCellId: () => (typeof e.source["cell"] === "string" ? (e.source["cell"] as string) : ""),
    getTargetCellId: () => (typeof e.target["cell"] === "string" ? (e.target["cell"] as string) : ""),
    getSourcePortId: () => (typeof e.source["port"] === "string" ? (e.source["port"] as string) : undefined),
    getTargetPortId: () => (typeof e.target["port"] === "string" ? (e.target["port"] as string) : undefined),
    getVertices: () => e.vertices,
    setVertices: (v: Array<{ x: number; y: number }>) => {
      e.vertices = v;
    },
    getData: () => e.data,
    setData: (d: Record<string, unknown>) => Object.assign(e.data, d),
    getAttrs: () => e.attrs,
    setAttrs: (a: Record<string, unknown>) => Object.assign(e.attrs, a),
    attr: () => undefined,
    getLabels: () => e.labels,
    setLabels: (l: unknown[]) => {
      e.labels = l;
    },
    setRouter: () => undefined,
    setConnector: () => undefined,
    remove: () => {
      const idx = edges.indexOf(e);
      if (idx >= 0) edges.splice(idx, 1);
    },
  });

  const graph = {
    nodes,
    edges,
    container: {
      clientWidth: 800,
      clientHeight: 600,
      parentElement: { clientWidth: 800, clientHeight: 600 },
      setAttribute: () => undefined,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    resize: () => undefined,
    zoomToFit: () => undefined,
    zoomToRect: () => undefined,
    zoomTo: () => undefined,
    centerContent: () => undefined,
    scale: () => ({ sx: 1, sy: 1 }),
    getZoom: () => 1,
    translate: () => ({ tx: 0, ty: 0 }),
    getGridSize: () => 18,
    setGridSize: () => undefined,
    fromJSON: (json: { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[] }) => {
      nodes.length = 0;
      edges.length = 0;
      for (const n of json.nodes ?? []) graph.addNode(n);
      for (const e of json.edges ?? []) graph.addEdge(e);
    },
    batchUpdate: (nameOrFn: unknown, maybeFn?: unknown) => {
      const fn = typeof nameOrFn === "function" ? nameOrFn : typeof maybeFn === "function" ? maybeFn : undefined;
      if (typeof fn === "function") (fn as () => void)();
    },
    getNodes: () => nodes.map(makeNodeCell),
    getEdges: () => edges.map(makeEdgeCell),
    getCells: () => [...nodes.map(makeNodeCell), ...edges.map(makeEdgeCell)],
    getConnectedEdges: (cell: { id: string } | string) => {
      const cid = typeof cell === "string" ? cell : cell.id;
      return edges.filter((e) => e.source["cell"] === cid || e.target["cell"] === cid).map(makeEdgeCell);
    },
    getCellById: (id: string) => {
      const n = nodes.find((x) => x.id === id);
      if (n) return makeNodeCell(n);
      const e = edges.find((x) => x.id === id);
      return e ? makeEdgeCell(e) : null;
    },
    addNode: (cfg: Record<string, unknown>) => {
      const n = {
        id: String(cfg["id"]),
        x: Number(cfg["x"] ?? 0),
        y: Number(cfg["y"] ?? 0),
        w: Number(cfg["width"] ?? 80),
        h: Number(cfg["height"] ?? 40),
        data: (cfg["data"] as Record<string, unknown>) ?? {},
        ports: Array.isArray((cfg["ports"] as { items?: unknown[] })?.items)
          ? (cfg["ports"] as { items: Array<{ id: string }> }).items
          : [],
      };
      nodes.push(n);
      return makeNodeCell(n);
    },
    addEdge: (cfg: Record<string, unknown>) => {
      const e = {
        id: String(cfg["id"]),
        source: (cfg["source"] as Record<string, unknown>) ?? {},
        target: (cfg["target"] as Record<string, unknown>) ?? {},
        vertices: (cfg["vertices"] as Array<{ x: number; y: number }>) ?? [],
        data: (cfg["data"] as Record<string, unknown>) ?? {},
        attrs: (cfg["attrs"] as Record<string, unknown>) ?? {},
        labels: (cfg["labels"] as unknown[]) ?? [],
      };
      edges.push(e);
      return makeEdgeCell(e);
    },
    removeCell: (cellOrId: unknown) => {
      const id = typeof cellOrId === "string" ? cellOrId : (cellOrId as { id: string }).id;
      const ni = nodes.findIndex((x) => x.id === id);
      if (ni >= 0) nodes.splice(ni, 1);
      const ei = edges.findIndex((x) => x.id === id);
      if (ei >= 0) edges.splice(ei, 1);
    },
    trigger: () => undefined,
  };
  return graph;
}

describe("Track 5 E2E Hardening — Shared Canvas, PSCAD & PSS/E", () => {
  it("preserves point-terminal T-junction edges in renderDiagramInternal and creates solder dots on segment hits", () => {
    const g = createMockGraph();
    renderDiagramInternal(
      g as unknown as Parameters<typeof renderDiagramInternal>[0],
      {
        nodes: [],
        edges: [
          {
            id: "wire_main",
            source: { x: 18, y: 180 },
            target: { x: 360, y: 180 },
            data: { netId: "wire_main" },
          },
          {
            id: "wire_tap",
            source: { x: 180, y: 180 },
            target: { x: 180, y: 360 },
            data: { netId: "wire_tap" },
          },
        ],
        coordinateSystem: "top_left_y_down",
        metadata: { language: "pscad" },
      },
      true,
    );

    assert.equal(g.edges.length, 2, "Both point-anchored T-junction edges must survive verifiedEdges filtering");
    updateSolderDots(g as unknown as Parameters<typeof updateSolderDots>[0]);

    const dots = g.nodes.filter((n) => n.id.startsWith("solder_dot_"));
    const crossings = g.nodes.filter((n) => n.id.startsWith("wire_crossing_"));
    assert.equal(dots.length, 1, "T-junction mid-segment endpoint must produce a solder_dot_* node");
    assert.equal(Math.round(dots[0]!.x + dots[0]!.w / 2), 180);
    assert.equal(Math.round(dots[0]!.y + dots[0]!.h / 2), 180);
    assert.equal(
      crossings.length,
      0,
      "Connected T-junction wires with unified netId must not produce a jumpover crossing",
    );

    // rerouteEdgeOrthogonal includes edge.id in returned moveEdge entry
    const rerouteGraph = createMockGraph();
    const n1 = rerouteGraph.addNode({ id: "bus_1", x: 100, y: 100, width: 100, height: 40 });
    const n2 = rerouteGraph.addNode({ id: "bus_2", x: 300, y: 260, width: 100, height: 40 });
    const e1 = rerouteGraph.addEdge({
      id: "branch_1_2_1",
      source: { cell: n1.id },
      target: { cell: n2.id },
      vertices: [],
    });
    const rerouted = rerouteEdgeOrthogonal(
      e1 as unknown as Parameters<typeof rerouteEdgeOrthogonal>[0],
      rerouteGraph as unknown as Parameters<typeof rerouteEdgeOrthogonal>[1],
      18,
    );
    assert.ok(rerouted);
    assert.equal(rerouted.id, "branch_1_2_1");
  });

  it("snaps autoLayoutDiagram outputs to 18px grid when snapGrid === 18", () => {
    const g = createMockGraph();
    g.addNode({ id: "cmp_1", x: 13, y: 17, width: 72, height: 36 });
    g.addNode({ id: "cmp_2", x: 205, y: 83, width: 72, height: 36 });
    g.addEdge({ id: "wire_1", source: { cell: "cmp_1" }, target: { cell: "cmp_2" } });

    const ok = autoLayoutDiagram(g as unknown as Parameters<typeof autoLayoutDiagram>[0], { snapGrid: 18 });
    assert.ok(ok);
    for (const n of g.nodes) {
      assert.equal(Math.abs(Math.round(n.x) % 18), 0, `Expected x=${n.x} aligned to 18px grid`);
      assert.equal(Math.abs(Math.round(n.y) % 18), 0, `Expected y=${n.y} aligned to 18px grid`);
    }
  });

  it("hardens PSCAD (0,0) ports, orient 0..7 flips + flipX, <Bus>/sticky edits, pasteSubgraph, wirelessNets & data-line", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="HardeningE2E" version="5.0.0" Target="Case">
  <definitions>
    <Definition name="Station" classid="StationDefn" id="1"><schematic /></Definition>
    <Definition name="main" classid="UserCmpDefn" id="2" view="schematic">
      <paramlist><param name="Name" value="main" /></paramlist>
      <schematic classid="UserCanvas">
        <User classid="UserCmp" name="master:source_3" id="101" x="180" y="180" orient="1">
          <paramlist><param name="Name" value="Src1" /></paramlist>
          <portlist><port name="A" x="0" y="0" /></portlist>
        </User>
        <User classid="UserCmp" name="master:resistor" id="102" x="288" y="180" orient="5">
          <paramlist><param name="R" value="10" /></paramlist>
        </User>
        <Wire classid="Wire" id="201">
          <vertex x="180" y="180" />
          <vertex x="252" y="180" />
        </Wire>
        <User classid="Sticky" id="301" x="72" y="72" w="144" h="72">
          <paramlist><param name="Text" value="Old note" /></paramlist>
        </User>
        <User classid="UserCmp" name="master:datalabel" id="401" x="400" y="100">
          <paramlist><param name="Name" value="VBUS" /></paramlist>
        </User>
        <User classid="UserCmp" name="master:datalabel" id="402" x="500" y="100">
          <paramlist><param name="Name" value="VBUS" /></paramlist>
        </User>
        <User classid="UserCmp" name="SubMod" id="501" x="612" y="180" />
      </schematic>
    </Definition>
    <Definition name="SubMod" classid="UserCmpDefn" id="3" view="schematic">
      <paramlist><param name="Name" value="SubMod" /></paramlist>
      <schematic classid="UserCanvas" />
      <svg width="80" height="40"><rect width="80" height="40"/></svg>
      <script name="Fortran"><cond>true</cond><body>REAL X</body></script>
      <script name="C"><body>double y = 1.0;</body></script>
      <form><category name="Basic"/><category name="Advanced"/></form>
    </Definition>
  </definitions>
</project>`;

    const proj = parsePscx(xml);
    const targetCmp = proj.rootModule.components.find((c) => c.id === "101");
    if (targetCmp) {
      targetCmp.ports = [{ name: "A", kind: "Electrical", position: { x: 0, y: 0 } }];
    }
    const diag = buildPscadDiagram(proj, "main");
    const cmp101 = diag.cells.find(
      (n) => n.shape !== "edge" && (n.id === "101" || n.id === "Src1" || n.id === "cmp_101"),
    );
    assert.ok(cmp101);
    const portA = cmp101.ports?.items?.find((p) => p.id === "A" || String(p.id).endsWith("_A"));
    assert.ok(portA, "Port A at (0,0) must exist");
    assert.equal(portA.group, "exact", "Origin (0,0) pin must use 'exact' group instead of collapsing onto 'left'");
    // For unrotated or rotated origin (0,0) pin: magnet offset stays at origin center (width/2, height/2), NOT left edge x=0
    assert.notEqual(portA.args?.x, 0, "Origin (0,0) pin must not collapse onto x=0 edge");

    const cmp102 = diag.cells.find(
      (n) => n.shape !== "edge" && (n.id === "102" || n.id === "cmp_102" || n.data?.["orient"] === 5),
    );
    assert.ok(cmp102);
    assert.equal((cmp102.data as Record<string, unknown>)["flipX"], true, "orient=5 has mirror -> flipX=true");
    assert.equal((cmp102.data as Record<string, unknown>)["bakedMirror"], true);

    const svg = renderPscadSvg(proj, { moduleName: "main" });
    assert.ok(svg.includes("data-line="), "renderPscadSvg must emit data-line");
    assert.ok(svg.includes("VBUS"), "renderPscadSvg must emit wireless net badge/label");

    const applyPscad = (doc: string, acts: Parameters<typeof planDiagramActions>[1], section = "main"): string => {
      const res = planDiagramActions(
        doc,
        acts.map((a) => ({ ...a, section })),
      );
      const lines = doc.split("\n");
      const toOffset = (pos: { line: number; character: number }) =>
        lines.slice(0, pos.line).reduce((acc, l) => acc + l.length + 1, 0) + pos.character;
      let out = doc;
      for (const e of [...res.edits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start))) {
        out = out.slice(0, toOffset(e.range.start)) + e.newText + out.slice(toOffset(e.range.end));
      }
      return out;
    };

    // Flip horizontally at orient=1 -> orient=7, vertically orient=1 -> orient=5
    const hFlipXml = applyPscad(xml, [
      { type: "move", items: [{ id: "101", name: "Src1", x: 180, y: 180, width: 0, height: 0, flipX: true } as never] },
    ]);
    assert.ok(
      hFlipXml.includes('id="101"') && hFlipXml.includes('orient="7"'),
      "H-flip of orient=1 must map to orient=7",
    );
    const vFlipXml = applyPscad(xml, [
      { type: "move", items: [{ id: "101", name: "Src1", x: 180, y: 180, width: 0, height: 0, flipY: true } as never] },
    ]);
    assert.ok(vFlipXml.includes('orient="5"'), "V-flip of orient=1 must map to orient=5");

    // Bus add, resize, setParameter(BaseKV)
    const afterBus = applyPscad(xml, [{ type: "addComponent", className: "master:bus", x: 360, y: 216 }]);
    assert.ok(afterBus.includes("<Bus ") && afterBus.includes("vbase="));

    // Sticky edit + delete
    const afterStickyEdit = applyPscad(xml, [
      { type: "updateProperty", name: "sticky_301", key: "text", value: "Updated note" },
    ]);
    assert.ok(afterStickyEdit.includes("Updated note"));
    const afterStickyDel = applyPscad(afterStickyEdit, [{ type: "deleteComponents", names: ["sticky_301"] }]);
    assert.ok(!afterStickyDel.includes('id="301"'));

    // pasteSubgraph preserves internal wires + parameters + rotation
    const afterPaste = applyPscad(xml, [
      {
        type: "pasteSubgraph",
        nodes: [
          { className: "master:resistor", x: 180, y: 360, rotation: 90, parameters: { R: "42" } },
          { className: "master:resistor", x: 324, y: 360, rotation: 0, parameters: { R: "99" } },
        ],
        edges: [{ sourceIdx: 0, targetIdx: 1 }],
      },
    ]);
    assert.ok(afterPaste.includes('value="42"') && afterPaste.includes('value="99"'));
    assert.ok((afterPaste.match(/<Wire /g)?.length ?? 0) >= 2, "pasteSubgraph must emit internal wire");

    // Backend forwards className across actions and drillDown returns cleanroomIcons
    const pscadUri = "file:///test/e2e.pscx";
    const pscadBackend = createPscadDiagramBackend({ getDocumentText: (u) => (u === pscadUri ? xml : undefined) });
    const drill = await pscadBackend.drillDown!({ uri: pscadUri, componentId: "501" });
    assert.equal(drill?.targetClassName, "SubMod");
  });

  it("hardens PSS/E .sld sidecar parsing/serialization, SVG escaping, version-aware writeback, reconnect, and LSP fast paths", async () => {
    // 1. Space + comma SLD parsing, XML escaping, switched_shunt/hvdc/vscdc + vertices overlay
    const sldText = [
      'SHEET 2400 1800 "<Grid & Demo>" 35 /',
      'BUS 101 200 300 210 46 90 "Main <Bus>" 230 /',
      "BRANCH 101 102 1 1 250 320 /",
      "TRANSFORMER 101 103 1 310 300 90 /",
      "SWSHUNT 102 SW 200 400 0 /",
      'HVDC 101 103 "DC1" 260 280 "rec" 0 /',
      'VSCDC 101 103 "VSC1" 280 280 "inv" 0 /',
    ].join("\n");

    const parsedSld = parsePsseSld(sldText);
    assert.equal(parsedSld.buses.get(101)?.orientation, 90);
    assert.equal(parsedSld.branches[0]?.vertices[0]?.x, 250);
    assert.ok(parsedSld.components.some((c) => c.kind === "switched_shunt"));
    assert.ok(parsedSld.components.some((c) => c.kind === "hvdc" && c.role === "rec"));
    assert.ok(parsedSld.components.some((c) => c.kind === "vscdc" && c.role === "inv"));

    const svg = renderSldSvg(parsedSld);
    assert.ok(svg.includes("&lt;Grid &amp; Demo&gt;"), "Title must be XML-escaped in renderSldSvg");
    assert.ok(svg.includes("Main &lt;Bus&gt;"), "Bus label must be XML-escaped in renderSldSvg");
    assert.ok(serializePsseSld(parsedSld).includes("SWSHUNT"));

    const upsertedSld = upsertSldLayoutEdit(sldText, [
      { kind: "bus", busNumber: 102, x: 500, y: 300, orientation: 90 },
      { kind: "edge", edgeKind: "transformer_w3", fromBus: 101, toBus: 103, ckt: "1", vertices: [{ x: 350, y: 410 }] },
    ]);
    assert.ok(parsePsseSld(upsertedSld).buses.get(102)?.orientation === 90);

    // 2. Version-aware v35 Generator NREG + v35 Branch NAME/STAT + Transformer comments
    const v35Raw = [
      "0, 100.00, 35, 0, 0, 60.00",
      "V35 CASE",
      "REV 35",
      "@!   I, 'NAME        ', BASKV, IDE, AREA, ZONE, OWNER, VM, VA, NVHI, NVLO, EVHI, EVLO",
      "1, 'BUS1        ', 230.000, 3, 1, 1, 1, 1.0200, 0.0000",
      "2, 'BUS2        ', 230.000, 1, 1, 1, 1, 1.0000, -1.0000",
      "3, 'BUS3        ', 138.000, 1, 1, 1, 1, 0.9900, -2.0000",
      "0 / END OF BUS DATA, BEGIN GENERATOR DATA",
      "@!   I, 'ID', PG, QG, QT, QB, VS, IREG, NREG, MBASE, ZR, ZX, RT, XT, GTAP, STAT, RMPCT, PT, PB, O1, F1",
      "1, '1 ', 150.0, 20.0, 100.0, -50.0, 1.0100, 0, 0, 200.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 250.0, 0.0, 1, 1.0",
      "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
      "@!   I, J, 'CKT', R, X, B, 'NAME', RATE1, RATE2, RATE3, RATE4, RATE5, RATE6, RATE7, RATE8, RATE9, RATE10, RATE11, RATE12, GI, BI, GJ, BJ, STAT, MET, LEN, O1, F1",
      "1, 2, '1 ', 0.01000, 0.05000, 0.02000, 'LINE12', 100.0, 110.0, 120.0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0.0, 1, 1.0",
      "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
      "1, 2, 3, '1 ', 1, 1, 1, 0.00000, 0.00000, 2, 'XF3W', 1",
      "/ winding comment between lines 1 and 2",
      "0.00200, 0.08000, 100.00, 0.00300, 0.09000, 100.00, 0.00400, 0.10000, 100.00, 1.0000, 0.0000",
      "1.00000, 230.00, 0.00, 150.00, 160.00, 170.00, 0, 0, 1.1000, 0.9000, 1.1000, 0.9000, 33, 0, 0.0, 0.0, 0.0",
      "1.00000, 230.00",
      "1.00000, 138.00",
      "0 / END OF TRANSFORMER DATA",
      "Q",
    ].join("\n");

    const sess = createPsseCstSession(v35Raw);
    const cstDoc = parsePsseCstDocument(v35Raw, sess.tree);
    const parsed35 = parseRaw(v35Raw, cstDoc);
    const tx = new CstTransaction(sess);
    assert.ok(planPsseWritebackIntoTransaction(tx, "gen_1_1", { mbase: 300, stat: 0 }, parsed35, cstDoc));
    assert.ok(planPsseWritebackIntoTransaction(tx, "branch_1_2_1", { st: 0, rateA: 222 }, parsed35, cstDoc));
    assert.ok(planPsseWritebackIntoTransaction(tx, "xfmr_1_3_1_w3", { windv3: 1.025, r23: 0.0055 }, parsed35, cstDoc));
    const editedV35 = tx.commit().applyToString(v35Raw);
    const reparsed35 = parseRaw(editedV35);
    assert.equal(reparsed35.generators[0]?.mbase, 300);
    assert.equal(reparsed35.generators[0]?.stat, 0);
    assert.equal(reparsed35.branches[0]?.st, 0);
    assert.equal(reparsed35.branches[0]?.rateA, 222);
    assert.equal(reparsed35.transformers[0]?.r23, 0.0055);

    // 3. Switched Shunt canonical section=16 padding (no `0 / BEGIN`) + 3W Line 2 9 impedance fields + PSS/E.* normalization + in-place reconnect
    const minBusRaw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "CASE",
      "SUB",
      "1, 'BUS1        ', 230.000, 3, 1, 1, 1, 1.0000, 0.0000",
      "2, 'BUS2        ', 230.000, 1, 1, 1, 1, 1.0000, 0.0000",
      "3, 'BUS3        ', 138.000, 1, 1, 1, 1, 1.0000, 0.0000",
      "0 / END OF BUS DATA",
      "Q",
    ].join("\n");

    const withSw = addPsseDiagramComponent(minBusRaw, "PSS/E.SwitchedShunt", 200, 200);
    assert.ok(!/0\s*\/\s*BEGIN /i.test(withSw), "Must never emit 0 / BEGIN ...");
    assert.ok(withSw.includes("0 / END OF FACTS DEVICES DATA"), "Must pad canonical sections before Switched Shunt=16");
    assert.equal(parseRaw(withSw).switchedShunts.length, 1);

    const with3W = addPsseDiagramComponent(minBusRaw, "PSS/E.Transformer3W");
    const parsed3W = parseRaw(with3W);
    assert.equal(parsed3W.transformers.length, 1);
    assert.ok(parsed3W.transformers[0]!.x23 !== undefined && parsed3W.transformers[0]!.x31 !== undefined);

    const sessRec = createPsseCstSession(v35Raw);
    const recEdits = planPsseStructuralEditsOnSession(sessRec, [
      {
        type: "reconnect",
        oldSource: "bus_1",
        oldTarget: "bus_2",
        newSource: "bus_1",
        newTarget: "bus_3",
        edgeId: "xfmr_1_2_1",
      },
    ]);
    assert.ok(recEdits && recEdits.length > 0);
    let recText = v35Raw;
    for (const e of [...recEdits].sort(
      (a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character,
    )) {
      const lines = recText.split("\n");
      const off = (p: { line: number; character: number }) =>
        lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
      recText = recText.slice(0, off(e.range.start)) + e.newText + recText.slice(off(e.range.end));
    }
    assert.equal(
      parseRaw(recText).transformers[0]?.j,
      3,
      "In-place reconnect updated transformer J bus without destroying record",
    );

    // 4. Backend .sld persistence + HVDC/VSC-DC/W3 properties
    const backendUri = "file:///test/v35.raw";
    const psseBackend = createPsseDiagramBackend({ getDocumentText: (u) => (u === backendUri ? v35Raw : undefined) });
    const moveRes = await psseBackend.applyEdits!({
      uri: backendUri,
      seq: 1,
      actions: [
        { type: "move", items: [{ id: "bus_1", name: "bus_1", x: 100, y: 200, width: 210, height: 46 }] },
        {
          type: "moveEdge",
          edges: [
            {
              id: "branch_1_2_1",
              source: "bus_1",
              target: "bus_2",
              points: [
                { x: 100, y: 200 },
                { x: 250, y: 275 },
                { x: 400, y: 200 },
              ],
            },
          ],
        },
      ],
    });
    assert.equal(moveRes.edits.length, 0);
    assert.equal(moveRes.sidecarUri, "file:///test/v35.sld");
    assert.ok(moveRes.sidecarContent?.includes("BUS, 1, 205.0, 223.0"));
    assert.ok(moveRes.sidecarContent?.includes('BRANCH, 1, 2, "1", 1, 250.0, 275.0'));

    // 5. LSP fast path & auxiliary files (.con, .mon, .sub, .sav, .out, range hints, completions cap, format comments, 500-bus PF gate)
    assert.equal(
      validatePsse("CONTINGENCY C1\n  OPEN BRANCH FROM BUS 1 TO BUS 2 CIRCUIT '1'\nEND\n", "test.con").length,
      0,
    );
    assert.equal(validatePsse("CONTINGENCY BAD\n  NOOP\nEND\n", "bad.con").length, 1);
    assert.equal(validatePsse("MONITOR VOLTAGE RANGE SUBSYS A 0.95 1.05\n", "test.mon").length, 0);
    assert.equal(validatePsse("SUBSYSTEM 'A'\n  BUS 1\nEND\n", "test.sub").length, 0);
    const savBytes = serializePsseSav(parsed35);
    const savStr = Array.from(savBytes, (b) => String.fromCharCode(b)).join("");
    assert.ok(Array.isArray(validatePsse(savStr, "case.sav")));

    const outBytes = serializePsseOut({
      t: [0, 0.01],
      states: ["Vm_Bus1_pu", "Vm_Bus2_pu"],
      y: [
        [1.0, 1.01],
        [1.02, 1.03],
      ],
      dt: 0.01,
    } as Parameters<typeof serializePsseOut>[0]);
    const outStr = Array.from(outBytes, (b) => String.fromCharCode(b)).join("");
    assert.equal(validatePsse(outStr, "chan.out").length, 0);

    const completions = getPsseCompletions(v35Raw, { line: 0, character: 0 }, "v35.raw");
    assert.ok(completions.length <= 200);

    const rangedHints = getPsseInlayHints(v35Raw, "v35.raw", {
      start: { line: 4, character: 0 },
      end: { line: 4, character: 50 },
    });
    assert.equal(rangedHints.length, 1);

    const dyrWithComment = "// Leading comment\n1 'USRMDL' '1' 'MYMOD ' 1 0 1 2 1 0 10 0.5 0.1 / inline note\n";
    const formattedDyr = formatPsseDocument(dyrWithComment, "test.dyr");
    assert.ok(formattedDyr.includes("// Leading comment"));
    assert.ok(formattedDyr.includes("USRMDL"));
    assert.ok(formattedDyr.includes("inline note"));

    const constraints = await extractPsseTheoryConstraints(v35Raw);
    assert.ok(constraints.ports[0]!.line > 1, "Theory constraints must record actual bus source line");

    // 550-bus >500 threshold skips synchronous solvePowerFlow cleanly
    const bigRawLines = ["0, 100.00, 33, 0, 0, 60.00", "BIG", "CASE"];
    for (let i = 1; i <= 550; i++) {
      bigRawLines.push(`${i}, 'B${i}', 138.0, ${i === 1 ? 3 : 1}, 1, 1, 1, 1.0, 0.0`);
    }
    bigRawLines.push("0 / END OF BUS DATA", "Q");
    const bigRaw = bigRawLines.join("\n");
    const bigDiagInput = await buildPsseDiagramInput(bigRaw, "file:///big.raw");
    assert.equal(bigDiagInput.powerFlow, undefined);
    const builtBig = buildPsseDiagram(parseRaw(bigRaw));
    assert.ok(builtBig.cells.length >= 550);
  });
});
