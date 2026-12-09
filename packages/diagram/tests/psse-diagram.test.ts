// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { buildPscadDiagram } from "../src/pscad-diagram-builder.js";
import { buildVoltageContourField, extractIsoContours, renderVoltageContourSvg } from "../src/psse-contour.js";
import {
  buildPsseCanvasScene,
  buildPsseDiagram,
  buildPsseDiagramUnderlay,
  classifyGeneratorKind,
  getVoltageColor,
  renderPsseSvg,
  type PsseCaseLike,
} from "../src/psse-diagram-builder.js";
import { resolveDefaultGeoBackdrop } from "../src/psse-geo-basemaps.js";

const sampleCase: PsseCaseLike = {
  title1: "Test Grid Case",
  buses: [
    { i: 101, name: "BUS101", baseKv: 500, ide: 3, vm: 1.035, nvhi: 1.05, nvlo: 0.95, evhi: 1.1, evlo: 0.9 },
    { i: 102, name: "BUS102", baseKv: 230, ide: 2 },
    { i: 103, name: "BUS103", baseKv: 138, ide: 1 },
  ],
  branches: [
    { i: 102, j: 103, ckt: "1", r: 0.01, x: 0.05, b: 0.02, st: 1 },
    { i: 102, j: 103, ckt: "2", r: 0.012, x: 0.055, b: 0.02, st: 1 },
  ],
  transformers: [{ i: 101, j: 102, ckt: "1", windv1: 1.02, stat: 1 }],
  generators: [
    { i: 101, id: "1", pg: 250.0, qg: 10.0, stat: 1 },
    { i: 102, id: "W1", pg: 120.0, qg: 5.0, stat: 1 },
    { i: 102, id: "SC", pg: 0.0, qg: 62.5, pt: 0.0, pb: 0.0, stat: 1 },
  ],
  loads: [{ i: 103, id: "1", pl: 80.0, ql: 25.0, status: 1 }],
  fixedShunts: [{ i: 103, id: "C1", status: 1, gl: 0.0, bl: 65.0 }],
  switchedShunts: [{ i: 102, stat: 1, binit: 50.0 }],
  twoTerminalDc: [{ i: 1, mdc: 1, ipr: 101, ipi: 103 }],
};

test("PSS/E Voltage Colors: Maps voltage levels to standardized colors", () => {
  assert.equal(getVoltageColor(500), "#E53935");
  assert.equal(getVoltageColor(400), "#E53935");
  assert.equal(getVoltageColor(230), "#FB8C00");
  assert.equal(getVoltageColor(138), "#1E88E5");
  assert.equal(getVoltageColor(69), "#43A047");
  assert.equal(getVoltageColor(13.8), "#38BDF8");
});

test("PSS/E Generator Classification: Distinguishes Sync, Wind, Solar, and Condenser", () => {
  assert.equal(classifyGeneratorKind({ i: 1, id: "G1", pg: 200, qg: 30, stat: 1 }, "MAIN_GEN"), "sync");
  assert.equal(classifyGeneratorKind({ i: 6, id: "W1", pg: 185, qg: 35, stat: 1 }, "WIND_GEN"), "wind");
  assert.equal(classifyGeneratorKind({ i: 3, id: "S1", pg: 160, qg: 25, stat: 1 }, "SOLAR_HUB"), "solar");
  assert.equal(
    classifyGeneratorKind({ i: 4, id: "SC", pg: 0, qg: 62.5, pt: 0, stat: 1 }, "RENEW_COLLECT"),
    "condenser",
  );
});

test("PSS/E Diagram: Builds X6 graph model with buses, branches, generators, loads, and shunts", () => {
  const diag = buildPsseDiagram(sampleCase);
  assert.equal(diag.title, "Test Grid Case");
  assert.ok(diag.cells.length >= 10);

  const bus101 = diag.cells.find((c) => c.id === "bus_101");
  assert.ok(bus101);
  assert.equal((bus101.data as any)?.busNumber, 101);
  assert.equal((bus101.data as any)?.baseKv, 500);
  // 1.035 pu is within nvhi=1.05, so 500 kV bus must retain its 500 kV red stroke color
  assert.equal((bus101.attrs as any)?.body?.stroke, "#E53935");

  const bus102 = diag.cells.find((c) => c.id === "bus_102");
  const bus103 = diag.cells.find((c) => c.id === "bus_103");
  assert.ok(bus102 && bus103);
  // Verify voltage-level tier vertical ordering (EHV above HV above Sub-transmission)
  assert.ok((bus101.y ?? 0) < (bus102.y ?? 0), "500kV bus must be in higher tier than 230kV");
  assert.ok((bus102.y ?? 0) < (bus103.y ?? 0), "230kV bus must be in higher tier than 138kV");

  const gen101 = diag.cells.find((c) => c.id === "gen_101_1");
  assert.ok(gen101);
  assert.equal(gen101.shape, "rect");

  const load103 = diag.cells.find((c) => c.id === "load_103_1");
  assert.ok(load103);
  assert.equal(load103.shape, "rect");

  const shunt103 = diag.cells.find((c) => c.id === "shunt_103_C1");
  assert.ok(shunt103);
  assert.equal(shunt103.shape, "rect");

  const swshunt102 = diag.cells.find((c) => c.id === "swshunt_102_SW");
  assert.ok(swshunt102);

  const branch1 = diag.cells.find((c) => c.id === "branch_102_103_1");
  const branch2 = diag.cells.find((c) => c.id === "branch_102_103_2");
  assert.ok(branch1 && branch2);
  assert.equal((branch1.data as any)?.parallelCount, 2);

  const xfmr = diag.cells.find((c) => c.id === "xfmr_101_102_1");
  assert.ok(xfmr);

  const hvdc = diag.cells.find((c) => c.id === "hvdc_101_103_1");
  assert.ok(hvdc);
  assert.equal(hvdc.label, "HVDC 1: 101⇒103");
});

test("PSS/E Diagram: Supports PowerFlowSolution schema (pgMw/pFromMw/loadingPercent) directly", () => {
  const diag = buildPsseDiagram(sampleCase, {
    converged: true,
    iterations: 4,
    maxMismatch: 1e-7,
    buses: [
      { busNumber: 101, vm: 1.035, va: 0.0, pgMw: 252.4, qgMvar: 14.2, plMw: 0, qlMvar: 0 },
      { busNumber: 102, vm: 1.015, va: -3.2, pgMw: 120.0, qgMvar: 48.0, plMw: 0, qlMvar: 0 },
      { busNumber: 103, vm: 0.985, va: -6.5, pgMw: 0, qgMvar: 0, plMw: 80.0, qlMvar: 25.0 },
    ],
    branches: [
      {
        fromBus: 102,
        toBus: 103,
        ckt: "1",
        pFromMw: 41.2,
        qFromMvar: 12.6,
        pToMw: -40.8,
        qToMvar: -11.9,
        lossMw: 0.4,
        lossMvar: 0.7,
        mvaFlow: 43.1,
        loadingPercent: 64.5,
      },
    ],
  });

  const br = diag.cells.find((c) => c.id === "branch_102_103_1");
  assert.ok(br);
  assert.ok(br.label?.includes("41.2 MW"));
  assert.ok(br.label?.includes("[65%]"));
});

test("PSS/E SVG: Renders valid standalone SVG markup with generator callouts and shunt symbols", () => {
  const svg = renderPsseSvg(sampleCase);
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("BUS101"));
  assert.ok(svg.includes("BUS102"));
  assert.ok(svg.includes("BUS103"));
  assert.ok(svg.includes("shunt-node"));
  assert.ok(svg.includes("WTG W1"));
  assert.ok(svg.includes("SC · 0.0 MW"));
  assert.ok(svg.endsWith("</svg>\n"));
});

test("PSS/E Scale: Viewport frustum culling, automatic LOD (>500 buses), and Canvas 2D scene builder", () => {
  const largeCase: PsseCaseLike = {
    title1: "600-Bus Synthetic Grid",
    buses: [],
    branches: [],
    generators: [],
    loads: [],
  };
  for (let i = 1; i <= 600; i++) {
    largeCase.buses.push({ i, name: `B${i}`, baseKv: 230, ide: i === 1 ? 3 : 1, vm: 1.0 });
    if (i > 1) {
      largeCase.branches.push({ i: i - 1, j: i, ckt: "1", r: 0.01, x: 0.05, b: 0.01, st: 1 });
    }
    if (i % 10 === 0) {
      largeCase.generators.push({ i, id: "1", pg: 50, qg: 10, stat: 1 });
      largeCase.loads.push({ i, id: "1", pl: 40, ql: 15, status: 1 });
    }
  }

  // 1. Automatic LOD mode (600 > 500 buses) omits secondary generator/load sub-nodes and edge labels
  const lodDiag = buildPsseDiagram(largeCase);
  assert.equal(
    lodDiag.cells.filter((c) => c.id.startsWith("gen_") || c.id.startsWith("load_")).length,
    0,
    "LOD mode should skip secondary generator/load nodes above 500 buses",
  );
  assert.equal(lodDiag.cells.filter((c) => c.id.startsWith("bus_")).length, 600);

  // 2. Viewport frustum culling restricts emitted cells to visible spatial window
  const culledDiag = buildPsseDiagram(largeCase, undefined, {
    viewport: { minX: 0, minY: 0, maxX: 600, maxY: 600 },
  });
  const culledBusCount = culledDiag.cells.filter((c) => c.id.startsWith("bus_")).length;
  assert.ok(culledBusCount > 0 && culledBusCount < 60, `Expected culled bus count < 60, got ${culledBusCount}`);

  // 3. Flat Canvas 2D scene descriptor
  const scene = buildPsseCanvasScene(largeCase);
  assert.equal(scene.buses.length, 600);
  assert.equal(scene.edges.length, 599);
});

test("PSCAD Scale: Viewport frustum culling and LOD mode in buildPscadDiagram", () => {
  const project = {
    name: "LargeSchem",
    rootModule: {
      name: "Main",
      buses: [
        { id: "b1", name: "Bus1", position: { x: 100, y: 100 }, length: 80 },
        { id: "b2", name: "Bus2", position: { x: 5000, y: 5000 }, length: 80 },
      ],
      components: [
        { id: "c1", definitionName: "master:source3", position: { x: 120, y: 100 }, parameters: {} },
        { id: "c2", definitionName: "master:xfmr-3p2w", position: { x: 5100, y: 5000 }, parameters: {} },
      ],
      wires: [
        {
          id: "w1",
          vertices: [
            { x: 100, y: 100 },
            { x: 120, y: 100 },
          ],
        },
        {
          id: "w2",
          vertices: [
            { x: 5000, y: 5000 },
            { x: 5100, y: 5000 },
          ],
        },
      ],
    },
  };

  const culled = buildPscadDiagram(project, undefined, {
    viewport: { minX: 0, minY: 0, maxX: 400, maxY: 400 },
    zoom: 0.3,
  });
  assert.equal(culled.metadata.nodeCount, 2);
  assert.equal(culled.metadata.edgeCount, 1);
});

test("PSS/E Diagram: Bus nodes expose magnet ports for interactive wire dragging", () => {
  const diag = buildPsseDiagram({
    baseMva: 100,
    buses: new Map([
      [1, { i: 1, name: "BUS1", baseKv: 230, ide: 3, vm: 1.0, va: 0 }],
      [2, { i: 2, name: "BUS2", baseKv: 230, ide: 1, vm: 0.99, va: -2 }],
    ]),
    loads: [],
    generators: [],
    fixedShunts: [],
    switchedShunts: [],
    branches: [],
    transformers: [],
  });
  const bus1 = diag.cells.find((c) => c.id === "bus_1") as
    | {
        ports?: {
          items?: Array<{ id?: string; group?: string }>;
          groups?: Record<string, { attrs?: { circle?: { magnet?: boolean } } }>;
        };
      }
    | undefined;
  assert.ok(bus1?.ports?.items && bus1.ports.items.length >= 4, "bus_1 should have 4 connection ports");
  assert.equal(bus1.ports?.groups?.left?.attrs?.circle?.magnet, true, "bus ports must be magnetic");
});

test("PSS/E Diagram: All non-edge nodes expose lightweight properties for ComponentList", () => {
  const diag = buildPsseDiagram(sampleCase);
  const nonEdgeCells = diag.cells.filter((c) => c.shape !== "edge");
  assert.ok(nonEdgeCells.length >= 9, "Expected buses, generators, loads, and shunts");

  for (const cell of nonEdgeCells) {
    assert.ok(cell.properties, `Expected properties on non-edge cell '${cell.id}'`);
    assert.ok(cell.properties.name.length > 0, `Expected non-empty properties.name on '${cell.id}'`);
    assert.ok(cell.properties.className.length > 0, `Expected non-empty properties.className on '${cell.id}'`);
    assert.ok(
      cell.properties.classKind && cell.properties.classKind.length > 0,
      `Expected non-empty properties.classKind on '${cell.id}'`,
    );
    assert.ok(cell.properties.description.length > 0, `Expected non-empty properties.description on '${cell.id}'`);
    assert.ok(Array.isArray(cell.properties.parameters), `Expected properties.parameters array on '${cell.id}'`);
  }

  const bus101 = nonEdgeCells.find((c) => c.id === "bus_101");
  assert.equal(bus101?.properties?.className, "PSS/E.SlackBus");
  assert.equal(bus101?.properties?.name, "Bus 101: BUS101");

  const gen101 = nonEdgeCells.find((c) => c.id === "gen_101_1");
  assert.equal(gen101?.properties?.className, "PSS/E.Generator");
  assert.equal(gen101?.properties?.name, "Gen 101:1");

  const genW1 = nonEdgeCells.find((c) => c.id === "gen_102_W1");
  assert.equal(genW1?.properties?.className, "PSS/E.WindGenerator");

  const genSc = nonEdgeCells.find((c) => c.id === "gen_102_SC");
  assert.equal(genSc?.properties?.className, "PSS/E.SyncCondenser");

  const load103 = nonEdgeCells.find((c) => c.id === "load_103_1");
  assert.equal(load103?.properties?.className, "PSS/E.Load");
  assert.equal(load103?.properties?.name, "Load 103:1");

  const shunt103 = nonEdgeCells.find((c) => c.id === "shunt_103_C1");
  assert.equal(shunt103?.properties?.className, "PSS/E.FixedShunt");
  assert.equal(shunt103?.properties?.name, "Cap 103:C1");

  const swshunt102 = nonEdgeCells.find((c) => c.id === "swshunt_102_SW");
  assert.equal(swshunt102?.properties?.className, "PSS/E.SwitchedShunt");
  assert.equal(swshunt102?.properties?.name, "SwCap 102:SW");
});

test("PSS/E Diagram: Positioned buses do not shift unpositioned buses and switched shunts honor position", () => {
  const base3Bus: PsseCaseLike = {
    title1: "3-Bus Base",
    buses: [
      { i: 1, name: "SLACK", baseKv: 138, ide: 3 },
      { i: 2, name: "PVGEN", baseKv: 138, ide: 2 },
      { i: 3, name: "LOAD", baseKv: 138, ide: 1 },
    ],
    branches: [
      { i: 1, j: 2, ckt: "1", r: 0.015, x: 0.08, b: 0.024, st: 1 },
      { i: 1, j: 3, ckt: "1", r: 0.02, x: 0.1, b: 0.03, st: 1 },
      { i: 2, j: 3, ckt: "1", r: 0.018, x: 0.095, b: 0.028, st: 1 },
    ],
    loads: [{ i: 3, id: "1", pl: 140, ql: 45, status: 1 }],
    generators: [
      { i: 1, id: "1", pg: 82, qg: 25, stat: 1 },
      { i: 2, id: "1", pg: 60, qg: 20, stat: 1 },
    ],
  };

  const before = buildPsseDiagram(base3Bus);
  const posBefore = new Map(
    before.cells.filter((c) => c.id.startsWith("bus_")).map((c) => [c.id, { x: c.x!, y: c.y! }]),
  );

  const withPositionedBusAndSwShunt: PsseCaseLike = {
    ...base3Bus,
    buses: [
      ...(base3Bus.buses as any[]),
      // Higher voltage tier (230 kV vs 138 kV) with explicit @pos
      { i: 4, name: "BUS 4", baseKv: 230, ide: 1, position: { x: 497, y: 339 } },
    ],
    switchedShunts: [{ i: 2, stat: 1, binit: 25, position: { x: 750, y: 320 } }],
  };

  const after = buildPsseDiagram(withPositionedBusAndSwShunt);
  for (const busId of ["bus_1", "bus_2", "bus_3"]) {
    const cell = after.cells.find((c) => c.id === busId);
    assert.ok(cell, `Expected ${busId} in diagram`);
    assert.deepEqual(
      { x: cell.x, y: cell.y },
      posBefore.get(busId),
      `${busId} must not shift when adding a positioned bus of another voltage tier`,
    );
  }

  const bus4 = after.cells.find((c) => c.id === "bus_4")!;
  assert.equal(Math.round(bus4.x! + bus4.width! / 2), 497);
  assert.equal(Math.round(bus4.y! + bus4.height! / 2), 339);

  const sw = after.cells.find((c) => c.id === "swshunt_2_SW")!;
  assert.ok(sw, "Expected switched shunt node");
  assert.equal(Math.round(sw.x! + sw.width! / 2), 750);
  assert.equal(Math.round(sw.y! + sw.height! / 2), 320);
});

test("PSS/E Diagram: Geographic layout offsets co-located buses and renders heatmap + animated flows", () => {
  const geoCase: PsseCaseLike = {
    title1: "Geo Grid",
    buses: [
      { i: 101, name: "HUB_400", baseKv: 400, ide: 3, vm: 1.02 },
      { i: 201, name: "HUB_230", baseKv: 230, ide: 1, vm: 0.99 },
      { i: 202, name: "SPUR_230", baseKv: 230, ide: 1, vm: 0.94 },
    ],
    branches: [{ i: 201, j: 202, ckt: "1", r: 0.02, x: 0.1, b: 0.02, st: 1 }],
    transformers: [{ i: 101, j: 201, ckt: "1", windv1: 1.0, stat: 1 }],
    substations: [
      {
        is: 1,
        name: "HUB",
        lati: 33.5127,
        long: 36.3104,
        nodes: [
          { ni: 1, ibus: 101 },
          { ni: 2, ibus: 201 },
        ],
      },
      {
        is: 2,
        name: "SPUR",
        lati: 37.0514,
        long: 41.2208,
        nodes: [{ ni: 1, ibus: 202 }],
      },
    ],
  };

  const pf = {
    buses: [
      { busNumber: 101, vm: 1.02, va: 0 },
      { busNumber: 201, vm: 0.99, va: -2.1 },
      { busNumber: 202, vm: 0.94, va: -8.4 },
    ],
    branches: [{ fromBus: 201, toBus: 202, ckt: "1", pFromMw: 120.0, qFromMvar: 30.0, loadingPercent: 65 }],
  };

  const diag = buildPsseDiagram(geoCase, pf, { layoutMode: "geographic" });
  const b101 = diag.cells.find((c) => c.id === "bus_101")!;
  const b201 = diag.cells.find((c) => c.id === "bus_201")!;
  const b202 = diag.cells.find((c) => c.id === "bus_202")!;
  assert.ok(b101 && b201 && b202);
  assert.notEqual(b101.y, b201.y, "Co-located 400 kV and 230 kV buses must be separated vertically");
  assert.ok((b101.y ?? 0) < (b201.y ?? 0), "400 kV bus should sit above 230 kV bus at the same substation");
  assert.ok((b202.x ?? 0) > (b201.x ?? 0), "Eastern substation must project to larger x");
  assert.ok((b202.y ?? 0) < (b201.y ?? 0), "Northern substation must project to smaller y");

  const svg = renderPsseSvg(geoCase, pf, {
    layoutMode: "geographic",
    showVoltageHeatmap: true,
    animateFlows: true,
  });
  assert.ok(svg.includes('id="sld-geo-graticule-layer"'), "SVG should include geographic graticule layer");
  assert.ok(svg.includes('id="sld-voltage-heatmap-layer"'), "SVG should include voltage heatmap layer");
  assert.ok(svg.includes("sld-flow-forward"), "SVG should include animated flow keyframes");
  assert.ok(svg.includes('class="flow-anim"'), "SVG should include animated flow overlay lines");
});

test("PSS/E Diagram: Dense geographic cluster resolves with zero node/generator/load bounding-box overlaps", () => {
  const denseGeoCase = {
    title1: "DAMASCUS CORRIDOR CLUSTER",
    buses: [
      { i: 101, name: "DEIR_ALI_400", baseKv: 400, ide: 3, vm: 1.02, va: 0 },
      { i: 102, name: "DAMASCUS_400", baseKv: 400, ide: 1, vm: 1.01, va: -2.3 },
      { i: 202, name: "DAMASCUS_230", baseKv: 230, ide: 1, vm: 1.0, va: -3.2 },
      { i: 103, name: "ADRAA_400", baseKv: 400, ide: 2, vm: 1.025, va: 1.6 },
      { i: 104, name: "NASRIEH_400", baseKv: 400, ide: 2, vm: 1.02, va: 2.2 },
      { i: 501, name: "ZAHLE_400", baseKv: 400, ide: 1, vm: 1.005, va: -2.5 },
      { i: 201, name: "DARAA_230", baseKv: 230, ide: 1, vm: 0.973, va: -5.2 },
      { i: 302, name: "IRBID_230", baseKv: 230, ide: 1, vm: 0.969, va: -5.7 },
      { i: 301, name: "AMMAN_N_400", baseKv: 400, ide: 2, vm: 1.02, va: 1.5 },
      { i: 218, name: "SWEDIEH_230", baseKv: 230, ide: 2, vm: 1.0, va: -10.0 },
    ],
    loads: [
      { i: 101, id: "1", status: 1, pl: 40, ql: 12 },
      { i: 102, id: "1", status: 1, pl: 240, ql: 75 },
      { i: 202, id: "1", status: 1, pl: 210, ql: 65 },
      { i: 103, id: "1", status: 1, pl: 55, ql: 15 },
      { i: 104, id: "1", status: 1, pl: 30, ql: 10 },
      { i: 501, id: "1", status: 1, pl: 90, ql: 25 },
      { i: 201, id: "1", status: 1, pl: 95, ql: 30 },
      { i: 302, id: "1", status: 1, pl: 45, ql: 14 },
      { i: 301, id: "1", status: 1, pl: 180, ql: 50 },
    ],
    generators: [
      { i: 101, id: "1", pg: 442.5, qg: 60, stat: 1 },
      { i: 103, id: "1", pg: 450.0, qg: -47, stat: 1 },
      { i: 104, id: "1", pg: 350.0, qg: -56, stat: 1 },
      { i: 301, id: "1", pg: 260.0, qg: -29, stat: 1 },
    ],
    branches: [
      { i: 101, j: 102, ckt: "1", r: 0.002, x: 0.02, b: 0.05, rateA: 600, st: 1 },
      { i: 101, j: 103, ckt: "1", r: 0.003, x: 0.03, b: 0.05, rateA: 600, st: 1 },
      { i: 103, j: 104, ckt: "1", r: 0.002, x: 0.02, b: 0.04, rateA: 600, st: 1 },
      { i: 202, j: 201, ckt: "1", r: 0.01, x: 0.06, b: 0.02, rateA: 300, st: 1 },
      { i: 201, j: 302, ckt: "1", r: 0.01, x: 0.05, b: 0.02, rateA: 250, st: 1 },
      { i: 301, j: 101, ckt: "1", r: 0.008, x: 0.05, b: 0.08, rateA: 600, st: 1 },
    ],
    transformers: [{ i: 102, j: 202, ckt: "1", windv1: 1.0, stat: 1 }],
    substations: [
      { is: 1, name: "Deir Ali", lati: 33.2803, long: 36.3031, nodes: [{ ni: 1, ibus: 101 }] },
      {
        is: 2,
        name: "Damascus",
        lati: 33.5127,
        long: 36.3104,
        nodes: [
          { ni: 1, ibus: 102 },
          { ni: 2, ibus: 202 },
        ],
      },
      { is: 3, name: "Adraa", lati: 33.6072, long: 36.5148, nodes: [{ ni: 1, ibus: 103 }] },
      { is: 4, name: "Nasrieh", lati: 33.738, long: 36.6018, nodes: [{ ni: 1, ibus: 104 }] },
      { is: 5, name: "Zahle", lati: 33.8472, long: 35.9007, nodes: [{ ni: 1, ibus: 501 }] },
      { is: 6, name: "Daraa", lati: 32.6237, long: 36.1096, nodes: [{ ni: 1, ibus: 201 }] },
      { is: 7, name: "Irbid", lati: 32.5546, long: 35.8485, nodes: [{ ni: 1, ibus: 302 }] },
      { is: 8, name: "Amman", lati: 31.9507, long: 35.9231, nodes: [{ ni: 1, ibus: 301 }] },
      { is: 9, name: "Swedieh", lati: 36.9548, long: 42.1574, nodes: [{ ni: 1, ibus: 218 }] },
    ],
  };

  const diag = buildPsseDiagram(denseGeoCase, undefined, { layoutMode: "geographic" });
  const nodes = diag.cells.filter((c) => c.shape !== "edge" && c.x !== undefined && c.y !== undefined);
  assert.ok(nodes.length >= 20);
  const overlaps: string[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    const ax1 = a.x!;
    const ay1 = a.y!;
    const ax2 = ax1 + (a.width ?? 100);
    const ay2 = ay1 + (a.height ?? 40);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const bx1 = b.x!;
      const by1 = b.y!;
      const bx2 = bx1 + (b.width ?? 100);
      const by2 = by1 + (b.height ?? 40);
      if (ax1 < bx2 && ax2 > bx1 && ay1 < by2 && ay2 > by1) {
        overlaps.push(`${a.id} <-> ${b.id}`);
      }
    }
  }
  assert.deepEqual(
    overlaps,
    [],
    `Expected zero overlapping nodes in dense geographic cluster, found: ${overlaps.join(", ")}`,
  );
});

test("PSS/E SOTA 2D: IDW contour field, marching-squares isolines, and edge-case safety", () => {
  const field = buildVoltageContourField(
    [
      { x: 100, y: 100, vm: 1.03 },
      { x: 500, y: 300, vm: 0.94 },
    ],
    { minX: 0, minY: 0, width: 600, height: 400 },
    { cols: 24, rows: 16 },
  );
  assert.ok(field);
  const isolines = extractIsoContours(field, [0.95, 0.97, 1.0]);
  assert.ok(isolines.length >= 2, "Expected isolines between 0.94 and 1.03 pu");
  for (const iso of isolines) {
    assert.ok(!iso.pathD.includes("NaN"), `Isoline ${iso.level} must not contain NaN`);
  }

  // Flat single-bus field should render cleanly with zero isolines and zero NaNs
  const flatSvg = renderVoltageContourSvg([{ x: 200, y: 200, vm: 1.0 }], { minX: 0, minY: 0, width: 400, height: 400 });
  assert.ok(flatSvg.includes('id="sld-voltage-heatmap-layer"'));
  assert.ok(!flatSvg.includes("NaN"));
});

test("PSS/E SOTA 2D: Geographic basemap auto-detection, breakers, loading pies, split P/Q, dual-kV xfmr, and HUD legend", () => {
  assert.ok(resolveDefaultGeoBackdrop(35.7, 42.1, 32.6, 37.0), "Syria bounding box should resolve basemap");
  assert.equal(resolveDefaultGeoBackdrop(-122.5, -120.0, 36.5, 38.5), null, "Non-Syria coords should return null");

  const syriaLikeCase: PsseCaseLike = {
    title1: "SYRIA SOTA TEST",
    buses: [
      { i: 101, name: "ALEPPO_400", baseKv: 400, ide: 3, vm: 1.02 },
      { i: 201, name: "HOMS_230", baseKv: 230, ide: 1, vm: 0.985 },
      { i: 202, name: "DAMASCUS_230", baseKv: 230, ide: 1, vm: 0.935 },
    ],
    branches: [
      { i: 201, j: 202, ckt: "1", r: 0.01, x: 0.06, b: 0.02, rateA: 300, st: 1 },
      { i: 101, j: 202, ckt: "1", r: 0.02, x: 0.1, b: 0.02, rateA: 300, st: 0 },
    ],
    transformers: [{ i: 101, j: 201, ckt: "1", windv1: 1.025, ang1: 4.5, stat: 1 }],
    generators: [{ i: 101, id: "1", pg: 420, qg: 45, stat: 1 }],
    loads: [{ i: 202, id: "1", pl: 390, ql: 110, status: 1 }],
    substations: [
      { is: 1, name: "Aleppo", lati: 36.2, long: 37.16, nodes: [{ ni: 1, ibus: 101 }] },
      { is: 2, name: "Homs", lati: 34.73, long: 36.72, nodes: [{ ni: 1, ibus: 201 }] },
      { is: 3, name: "Damascus", lati: 33.51, long: 36.29, nodes: [{ ni: 1, ibus: 202 }] },
    ],
  };

  const pf = {
    converged: true,
    iterations: 5,
    totalGenMw: 425.2,
    totalLoadMw: 390.0,
    totalLossMw: 35.2,
    buses: [
      { busNumber: 101, vm: 1.02, va: 0 },
      { busNumber: 201, vm: 0.985, va: -4.2 },
      { busNumber: 202, vm: 0.935, va: -11.4 },
    ],
    branches: [
      { fromBus: 201, toBus: 202, ckt: "1", pFromMw: 260, qFromMvar: 55, lossMw: 8.4, loadingPercent: 108 },
      { fromBus: 101, toBus: 201, ckt: "1", pFromMw: 270, qFromMvar: 60, lossMw: 2.1, loadingPercent: 85 },
    ],
  };

  const svg = renderPsseSvg(syriaLikeCase, pf, {
    layoutMode: "geographic",
    showVoltageHeatmap: true,
    voltageContourStyle: "contour",
    animateFlows: true,
    showBreakers: true,
    showLoadingPies: true,
    showLegend: true,
  });

  assert.ok(!svg.includes("NaN"), "Rendered SVG must not contain NaN");
  assert.ok(svg.includes('id="sld-geo-basemap-layer"'), "Should emit geographic basemap layer");
  assert.ok(svg.includes('id="sld-geo-land-clip"'), "Should emit landmass clipPath");
  assert.ok(svg.includes('clip-path="url(#sld-geo-land-clip)"'), "Contour layer should clip to landmass");
  assert.ok(svg.includes('filter="url(#sld-contour-blur)"'), "Contour layer should use Gaussian blur");
  const blurMatch = /<filter id="sld-contour-blur"[\s\S]*?<feGaussianBlur stdDeviation="(\d+)"/.exec(svg);
  assert.ok(
    blurMatch && Number(blurMatch[1]) >= 24,
    `Expected smooth scaled contour blur >= 24, got ${blurMatch?.[1]}`,
  );
  assert.ok(svg.includes('data-breaker="closed"'), "In-service lines should emit closed breakers");
  assert.ok(svg.includes('data-breaker="open"'), "Out-of-service branch (st=0) should emit open breaker");
  assert.ok(
    svg.includes("sld-loading-pie") && svg.includes("loading-overload"),
    "Overloaded line should emit pulsing loading pie",
  );
  assert.ok(svg.includes('data-from-bus="201" data-to-bus="202"'), "Branch group should carry N-1 metadata");
  assert.ok(svg.includes('id="sld-hud-legend"'), "Should emit HUD legend strip when showLegend=true");
  assert.ok(svg.includes("AC-PF OK (5 it)"), "HUD should report solved PF status");

  const svgNoLegend = renderPsseSvg(syriaLikeCase, pf, { showLegend: false });
  assert.ok(!svgNoLegend.includes('id="sld-hud-legend"'), "showLegend=false must suppress HUD legend");

  const underlay = buildPsseDiagramUnderlay(syriaLikeCase, pf, { layoutMode: "geographic" });
  assert.ok(underlay, "Underlay should be produced for non-empty geographic case");
  assert.equal(underlay.coordinateSystem.boundsStyle?.visible, false);
  assert.ok(underlay.coordinateSystem.width >= 400 && underlay.coordinateSystem.height >= 300);
  const bgJson = JSON.stringify(underlay.diagramBackground);
  assert.ok(bgJson.includes("psse-canvas-graticule"), "Underlay should emit lat/lon graticule");
  assert.ok(bgJson.includes("psse-canvas-basemap"), "Underlay should emit Syria landmass/waterways/cities");
  assert.ok(bgJson.includes("psse-canvas-heatmap"), "Underlay should emit voltage heatmap layer");
  assert.ok(bgJson.includes("psse-canvas-hub-labels"), "Underlay should emit zoomed-out hub watermark labels");
  assert.ok(bgJson.includes("ALEPPO 400"), "Underlay hub labels should include ALEPPO 400");
});
