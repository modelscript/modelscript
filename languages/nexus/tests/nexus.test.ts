// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  canIndexNexus,
  createNexusTggTransformer,
  executeNexusAction,
  getNexusDeck,
  getNexusDocumentSymbols,
  getNexusHover,
  lintNexus,
  lowerNexusToDae,
  NEXUS_SECTIONS,
  nexusLanguage,
  nexusPolyglotConfig,
  nexusTggPlan,
  nexusToModelica,
  parseNexus,
  serializeNexus,
  solveCoupledNexus,
  validateNexus,
} from "../src/index.js";

const COUPLED_NEXUS_DECK = `! Halliburton Nexus Coupled Reservoir + Surface Gathering Network
TITLE Offshore Coupled Field Asset
ENGLISH

GRID
NX 10
NY 10
NZ 3
DX CON 150.0
DY CON 150.0
DZ CON 25.0
PORO CON 0.22
KX CON 180.0
KY CON 180.0
KZ CON 30.0
PRESSURE CON 4200.0
SW CON 0.20

WELLSPEC PROD1
  IW JW L RADW SKIN WI
  2  3  1 0.25 0.0  15.0
  2  3  2 0.25 0.0  15.0
ENDWELLSPEC

WELLSPEC PROD2
  IW JW L RADW SKIN WI
  7  8  1 0.25 0.0  12.0
ENDWELLSPEC

NODES
  NAME   TYPE      DEPTH   PFIXED
  WH1    WELLHEAD  0.0     NA
  WH2    WELLHEAD  0.0     NA
  MAN1   MANIFOLD  0.0     NA
  SEP1   SEPARATOR 0.0     250.0
ENDNODES

CONNS
  NAME   NODEIN NODEOUT DIAM LENGTH  ROUGH   CHOKE
  FL1    WH1    MAN1    6.0  1500.0  0.00015 2.0
  FL2    WH2    MAN1    6.0  1800.0  0.00015 2.0
  TRUNK  MAN1   SEP1    10.0 4000.0  0.00015 NA
ENDCONNS

WELLHEAD
  WELL   NODE
  PROD1  WH1
  PROD2  WH2
ENDWELLHEAD

CONSTRAINTS
  TARGET MAXRATE MINP   MAXP
  PROD1  3500.0  1500.0 5000.0
  PROD2  3000.0  1500.0 5000.0
ENDCONSTRAINTS

TIME 30 60 90 180 365
END
`;

describe("@modelscript/nexus Coupled Reservoir-Network Suite", () => {
  test("parses .fcs master file and resolves referenced deck files", () => {
    const fcsSource = `! Nexus Master Control File
TITLE Multi-File FCS Field Study
ENGLISH
RUNCONTROL_FILE runcontrol.dat
GRID_FILE       grid.dat
WELLS_FILE      wells.dat
SURFACE_FILE    surface.dat
RECURRENT_FILE  recurrent.dat
`;

    const files: Record<string, string> = {
      "runcontrol.dat": `! Runcontrol
TIME 30 90
`,
      "grid.dat": `! Grid properties
NX 8
NY 8
NZ 2
DX CON 120.0
DY CON 120.0
DZ CON 20.0
PORO CON 0.24
PERMX CON 200.0
PERMY CON 200.0
PERMZ CON 25.0
PINIT CON 3900.0
`,
      "wells.dat": `WELLSPEC P_A
  IW JW L RADW SKIN
  3  4  1 0.25 0.0
ENDWELLSPEC
`,
      "surface.dat": `NODES
  NAME  TYPE      DEPTH PFIXED
  WH_A  WELLHEAD  0.0   NA
  SEP_A SEPARATOR 0.0   200.0
ENDNODES
CONNS
  NAME NODEIN NODEOUT DIAM LENGTH
  L_A  WH_A   SEP_A   6.0  1200.0
ENDCONNS
WELLHEAD
  P_A WH_A
ENDWELLHEAD
`,
      "recurrent.dat": `TIME 180 365
`,
    };

    const deck = parseNexus(fcsSource, "field.fcs", (p) => files[p]);
    assert.equal(deck.title, "Multi-File FCS Field Study");
    assert.equal(deck.units, "ENGLISH");
    assert.equal(deck.fcsFiles["RUNCONTROL_FILE"], "runcontrol.dat");
    assert.equal(deck.fcsFiles["GRID_FILE"], "grid.dat");
    assert.equal(deck.fcsFiles["WELLS_FILE"], "wells.dat");
    assert.equal(deck.fcsFiles["SURFACE_FILE"], "surface.dat");
    assert.equal(deck.fcsFiles["RECURRENT_FILE"], "recurrent.dat");
    assert.equal(deck.grid.nx, 8);
    assert.equal(deck.grid.ny, 8);
    assert.equal(deck.grid.nz, 2);
    assert.equal(deck.grid.poro, 0.24);
    assert.equal(deck.grid.permX, 200.0);
    assert.equal(deck.initialPressure, 3900.0);
    assert.equal(deck.wells.size, 1);
    assert.equal(deck.network.nodes.size, 2);
    assert.equal(deck.network.connections.length, 1);
    assert.equal(deck.network.wellheads.get("P_A"), "WH_A");
    assert.deepEqual(deck.timeSteps, [30, 90, 180, 365]);
  });

  test("parses and round-trips coupled surface-subsurface deck", () => {
    const deck = parseNexus(COUPLED_NEXUS_DECK, "coupled.nex");
    assert.equal(deck.title, "Offshore Coupled Field Asset");
    assert.equal(deck.units, "ENGLISH");
    assert.equal(deck.grid.nx, 10);
    assert.equal(deck.grid.poro, 0.22);
    assert.equal(deck.wells.size, 2);
    assert.equal(deck.wells.get("PROD1")?.completions.length, 2);
    assert.equal(deck.network.nodes.size, 4);
    assert.equal(deck.network.connections.length, 3);
    assert.equal(deck.network.wellheads.get("PROD1"), "WH1");
    assert.equal(deck.network.constraints.length, 2);
    assert.deepEqual(deck.timeSteps, [30, 60, 90, 180, 365]);

    const serialized = serializeNexus(deck);
    const reparsed = parseNexus(serialized);
    assert.equal(reparsed.wells.size, deck.wells.size);
    assert.equal(reparsed.network.nodes.size, deck.network.nodes.size);
    assert.equal(reparsed.network.connections.length, deck.network.connections.length);
  });

  test("linter: clean coupled deck produces zero errors", () => {
    const deck = parseNexus(COUPLED_NEXUS_DECK);
    const diags = lintNexus(deck);
    assert.equal(diags.length, 0, `Unexpected diagnostics: ${JSON.stringify(diags)}`);
  });

  test("linter: detects subsurface grid and completion errors M9501-M9504", () => {
    const flawed = `TITLE Bad Subsurface
NX 0
NY 5
NZ 2
PORO 1.2
KX -10.0
WELLSPEC W1
  5 10 1 0.25 0.0
ENDWELLSPEC
`;
    const diags = lintNexus(parseNexus(flawed));
    assert.ok(
      diags.some((d) => d.code === 9501),
      "Expected M9501 invalid grid dimensions",
    );
    assert.ok(
      diags.some((d) => d.code === 9502),
      "Expected M9502 porosity out of range",
    );
    assert.ok(
      diags.some((d) => d.code === 9503),
      "Expected M9503 non-positive permeability",
    );
    assert.ok(
      diags.some((d) => d.code === 9504),
      "Expected M9504 completion out of grid bounds",
    );
  });

  test("linter: detects network topology and schedule errors M9505-M9510", () => {
    const badNetwork = `TITLE Bad Network Topology
NX 5
NY 5
NZ 1
PORO 0.2
KX 100.0
KY 100.0
KZ 10.0

WELLSPEC PROD1
  2 2 1 0.25 0.0
ENDWELLSPEC

NODES
  NAME    TYPE      DEPTH PFIXED
  WH1     WELLHEAD  0.0   NA
  WH_ORPH WELLHEAD  0.0   NA
  MAN1    MANIFOLD  0.0   NA
ENDNODES

CONNS
  NAME  NODEIN NODEOUT DIAM LENGTH CHOKE
  BAD_C WH1    GHOST   -4.0 1000.0 -1.0
ENDCONNS

WELLHEAD
  PROD1    WH1
  GHOST_W  MAN1
ENDWELLHEAD

CONSTRAINTS
  PROD1 1000.0 -50.0 2000.0
ENDCONSTRAINTS

TIME 60 30 30
`;

    const diags = lintNexus(parseNexus(badNetwork));
    assert.ok(
      diags.some((d) => d.code === 9505),
      "Expected M9505 undefined connection node",
    );
    assert.ok(
      diags.some((d) => d.code === 9506),
      "Expected M9506 WELLHEAD references undefined well",
    );
    assert.ok(
      diags.some((d) => d.code === 9507),
      "Expected M9507 missing separator/sink with fixedPressure",
    );
    assert.ok(
      diags.some((d) => d.code === 9508),
      "Expected M9508 non-positive diameter/choke or negative pressure",
    );
    assert.ok(
      diags.some((d) => d.code === 9509),
      "Expected M9509 non-monotonic TIME steps",
    );
    assert.ok(
      diags.some((d) => d.code === 9510),
      "Expected M9510 disconnected wellhead",
    );
  });

  test("coupled nodal solver: solves P_res -> P_wf -> P_wh -> P_manifold -> P_sep cascade", () => {
    const deck = parseNexus(COUPLED_NEXUS_DECK);
    const res = solveCoupledNexus(deck);

    assert.ok(res.poreVolume > 1e5);
    assert.ok(res.stoiip > 1e5);
    assert.equal(res.stepsCount, 5);
    assert.ok(res.finalPressure < res.initialPressure, "Reservoir pressure should deplete");
    assert.ok(res.cumulativeOilProduced > 0);

    const step0 = res.trajectory[0]!;
    const pRes = step0.reservoirPressure;
    const pWh1 = step0.nodePressures["WH1"]!;
    const pMan1 = step0.nodePressures["MAN1"]!;
    const pSep1 = step0.nodePressures["SEP1"]!;
    const prod1 = step0.wells.find((w) => w.wellName === "PROD1")!;

    assert.equal(pSep1, 250.0);
    assert.ok(prod1.oilRate > 0);
    assert.ok(pRes >= prod1.bhp, `Expected P_res (${pRes}) >= P_wf (${prod1.bhp})`);
    assert.ok(prod1.bhp >= pWh1, `Expected P_wf (${prod1.bhp}) >= P_wh (${pWh1})`);
    assert.ok(pWh1 > pMan1, `Expected P_wh (${pWh1}) > P_manifold (${pMan1})`);
    assert.ok(pMan1 > pSep1, `Expected P_manifold (${pMan1}) > P_sep (${pSep1})`);

    const trunkFlow = step0.connectionFlows["TRUNK"]!;
    assert.ok(trunkFlow > 0, "Trunk flow into separator should be positive");
  });

  test("DAE lowering: emits reservoir, well, and surface nodal equations into DAEBuilder", () => {
    const deck = parseNexus(COUPLED_NEXUS_DECK);
    const dae = lowerNexusToDae(deck);

    assert.notEqual(dae.lookupVariable("P_avg"), -1);
    assert.notEqual(dae.lookupVariable("S_w"), -1);
    assert.notEqual(dae.lookupVariable("Np"), -1);
    assert.notEqual(dae.lookupVariable("P_wf_PROD1"), -1);
    assert.notEqual(dae.lookupVariable("q_oil_PROD1"), -1);
    assert.notEqual(dae.lookupVariable("P_node_WH1"), -1);
    assert.notEqual(dae.lookupVariable("P_node_MAN1"), -1);
    assert.notEqual(dae.lookupVariable("P_node_SEP1"), -1);
    assert.notEqual(dae.lookupVariable("q_conn_FL1"), -1);
    assert.notEqual(dae.lookupVariable("q_conn_TRUNK"), -1);
    assert.ok(dae.equations().length >= 12);
  });

  test("Modelica projection: synthesizes coupled subsurface + surface Modelica 3.x model", () => {
    const deck = parseNexus(COUPLED_NEXUS_DECK);
    const mo = nexusToModelica(deck, "OffshoreNexusAsset");

    assert.ok(mo.includes("model OffshoreNexusAsset"));
    assert.ok(mo.includes("Real P_avg(start = 4200.00)"));
    assert.ok(mo.includes("Real P_node_WH1"));
    assert.ok(mo.includes("Real P_node_SEP1"));
    assert.ok(mo.includes("q_oil_PROD1 = PI_PROD1 * (P_avg - P_wf_PROD1);"));
    assert.ok(mo.includes("P_node_WH1 - P_node_MAN1 = R_conn_FL1 * q_conn_FL1;"));
    assert.ok(mo.includes("der(Np) = Q_oil_total;"));
    assert.ok(mo.includes("end OffshoreNexusAsset;"));
  });

  test("sections schema: defines refSections for CONNS and WELLHEAD", () => {
    assert.equal(NEXUS_SECTIONS.CONNS.kind, "positional");
    const fromField = NEXUS_SECTIONS.CONNS.fields.find((f) => f.name === "fromNode");
    const toField = NEXUS_SECTIONS.CONNS.fields.find((f) => f.name === "toNode");
    assert.deepEqual(fromField?.refSections, ["NODES"]);
    assert.deepEqual(toField?.refSections, ["NODES"]);

    assert.equal(NEXUS_SECTIONS.WELLHEAD.kind, "positional");
    const wellField = NEXUS_SECTIONS.WELLHEAD.fields.find((f) => f.name === "well");
    const nodeField = NEXUS_SECTIONS.WELLHEAD.fields.find((f) => f.name === "node");
    assert.deepEqual(wellField?.refSections, ["WELLSPEC"]);
    assert.deepEqual(nodeField?.refSections, ["NODES"]);
  });

  test("indexing & UnifiedWorkspace: sniffs .fcs / Nexus decks and indexes symbols", () => {
    assert.equal(canIndexNexus("asset.fcs"), true);
    assert.equal(canIndexNexus("model.dat", "! Nexus\nRUNCONTROL\nWELLSPEC P1\nNODES\nCONNS"), true);
    assert.equal(canIndexNexus("eclipse.dat", "RUNSPEC\nDIMENS\n10 10 3 /\nEND"), false);

    const ws = new UnifiedWorkspace(nexusLanguage);
    const uri = "file:///nexus/coupled.nex";
    ws.setDocument(uri, COUPLED_NEXUS_DECK);

    assert.equal(ws.fileCount, 1);
    assert.equal(getNexusDeck(ws, uri)?.title, "Offshore Coupled Field Asset");
    assert.ok(ws.findSymbolsByName("NexusGrid").length >= 1);
    assert.ok(ws.findSymbolsByName("PROD1").length >= 1);
    assert.ok(ws.findSymbolsByName("MAN1").length >= 1);
    assert.ok(ws.findSymbolsByName("TRUNK").length >= 1);
  });

  test("LSP: validateNexus, symbols, hover, and actions", async () => {
    assert.equal(validateNexus(COUPLED_NEXUS_DECK).length, 0);

    const badDiags = validateNexus("NODES\nWH1 WELLHEAD 0 NA\nENDNODES\n");
    assert.ok(badDiags.some((d) => d.code === "M9507"));
    assert.ok(badDiags.some((d) => d.code === "M9510"));

    const symbols = getNexusDocumentSymbols(COUPLED_NEXUS_DECK);
    assert.equal(symbols.length, 1);
    assert.ok(symbols[0]!.children?.some((c) => c.name === "PROD1"));
    assert.ok(symbols[0]!.children?.some((c) => c.name === "SEP1"));

    const prodLine = COUPLED_NEXUS_DECK.split("\n").findIndex((l) => l.includes("WELLSPEC PROD1"));
    const hover = getNexusHover(COUPLED_NEXUS_DECK, { line: prodLine, character: 10 });
    assert.ok(hover);
    assert.ok(hover.contents.value.includes("Nexus Well: **PROD1**"));

    const solveRes = await executeNexusAction("nexus_coupled_solve", COUPLED_NEXUS_DECK, {
      options: { totalDays: 90, stepDays: 30 },
    });
    assert.equal(solveRes.stepsCount, 3);
    assert.ok(solveRes.cumulativeOilProduced > 0);

    const daeRes = await executeNexusAction("nexus_to_dae", COUPLED_NEXUS_DECK);
    assert.ok(daeRes.variableCount >= 10);
    assert.ok(daeRes.equationCount >= 10);

    const mo = await executeNexusAction("nexus_to_modelica", COUPLED_NEXUS_DECK, { modelName: "LspModel" });
    assert.ok(mo.includes("model LspModel"));
  });

  test("TGG: compiles Nexus <-> OLGA & Modelica rules into CompiledTGGPlan", () => {
    assert.deepEqual(nexusPolyglotConfig.languages, ["olga", "modelica"]);
    assert.ok(nexusTggPlan.rules.length >= 3);
    const transformer = createNexusTggTransformer();
    assert.ok(transformer);
  });
});
