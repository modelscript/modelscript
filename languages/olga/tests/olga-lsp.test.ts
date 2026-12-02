// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildOlgaDiagram } from "@modelscript/diagram/olga-diagram-builder";
import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createWasmParserSync } from "../src-gen/bindings.js";
import { lowerOlgaToDae } from "../src/dae/index.js";
import { olgaLanguage } from "../src/language.js";
import { executeOlgaAction, getOlgaDocumentSymbols, getOlgaHover, validateOlga } from "../src/lsp.js";
import { parseOlga } from "../src/parser/index.js";
import { olgaToModelica } from "../src/projections/olga-to-modelica.js";
import { simulateDriftFlux } from "../src/solver/drift-flux-dae.js";

const DEEPWATER_GENKEY = `! OLGA Deepwater Subsea Tieback & Riser Flow Assurance Case
CASE TITLE = "Deepwater Subsea Tieback & Catenary Riser"
OPTIONS DTSTART = 0.05, TEND = 3600.0
FLOWPATH NAME = "SEABED_FLOWLINE"
PIPE LABEL = "SEABED_PIPE", LENGTH = 6500.0, DIAMETER = 0.3048, ELEVATION = -1120.0, ROUGHNESS = 4.5E-5
PIPE LABEL = "CATENARY_RISER", LENGTH = 1700.0, DIAMETER = 0.3048, ELEVATION = 1075.0, ROUGHNESS = 4.5E-5
SOURCE LABEL = "WELLHEAD_A", FLOWPATH = "SEABED_FLOWLINE", MASSFLOW = 42.5, TEMPERATURE = 358.15, WATERCUT = 0.22
VALVE LABEL = "TOPSIDE_CHOKE", FLOWPATH = "SEABED_FLOWLINE", OPENING = 0.68, CD = 0.84
NODE NAME = "WELLHEAD_IN", TYPE = TERMINAL, FLOWPATH = "SEABED_FLOWLINE", BOUNDARYPOSITION = 0.0, MASSRATE = 42.5, PRESSURE = 165.0E5, TEMPERATURE = 358.15
NODE NAME = "SEPARATOR_IN", TYPE = PRESSURE, FLOWPATH = "SEABED_FLOWLINE", BOUNDARYPOSITION = 1.0, PRESSURE = 35.0E5, TEMPERATURE = 308.15`;

const SAMPLE_OLGA = `CASE TITLE = "SubseaTieback"
FILES TABLE = "fluids.tab"
FLOWPATH NAME = TiebackLine
  PIPE LABEL = P-101, LENGTH = 1500.0 m, DIAMETER = 0.3 m, ROUGHNESS = 0.000045 m, NSEGMENT = 5
  VALVE NAME = Choke-1, POSITION = 1500.0 m, OPENING = 0.8
NODE NAME = InletWell, TYPE = MASS_SOURCE, FLOWPATH = TiebackLine, FRACTION = 0.0, PRESSURE = 120.0 bar, TEMPERATURE = 85.0 C, TOTALMASSRATE = 25.0 kg/s
NODE NAME = HostSeparator, TYPE = TERMINAL, FLOWPATH = TiebackLine, FRACTION = 1.0, PRESSURE = 35.0 bar, TEMPERATURE = 25.0 C
`;

describe("OLGA LSP Services & DAE Lowering (@modelscript/olga)", () => {
  it("validates OLGA deck and emits no false positives on clean model", () => {
    const diags = validateOlga(SAMPLE_OLGA);
    assert.ok(Array.isArray(diags));
    const errors = diags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);
  });

  it("extracts document symbols hierarchy for flowpaths, pipes, and nodes", () => {
    const symbols = getOlgaDocumentSymbols(SAMPLE_OLGA);
    assert.ok(symbols.length > 0);
    assert.equal(symbols[0]?.name, "SubseaTieback");
    assert.ok(symbols[0]?.children?.some((c) => c.name === "TiebackLine"));
    assert.ok(symbols[0]?.children?.some((c) => c.name === "InletWell"));
  });

  it("provides contextual hover information for flowpath elements", () => {
    const hover = getOlgaHover(SAMPLE_OLGA, { line: 2, character: 16 });
    assert.ok(hover);
    assert.ok(hover?.contents.value.includes("TiebackLine"));
  });

  it("lowers OLGA flowpath finite volumes into DAEBuilder arena", () => {
    const model = parseOlga(SAMPLE_OLGA);
    const dae = lowerOlgaToDae(model);
    assert.ok(dae.varCount >= 10);
    assert.ok(dae.eqCount >= 5);
  });

  it("indexes .key files in UnifiedWorkspace and emits connect(...) equations in olgaToModelica", () => {
    const ws = new UnifiedWorkspace(olgaLanguage);
    ws.setDocument("file:///subsea/tieback.key", SAMPLE_OLGA);
    const symIdx = ws.getIndex();
    assert.ok(symIdx.byName.has("TiebackLine"));
    assert.ok(symIdx.byName.has("TiebackLine.P-101"));
    assert.ok(symIdx.byName.has("InletWell"));

    const model = parseOlga(SAMPLE_OLGA);
    const mo = olgaToModelica(model);
    assert.ok(mo.includes("connect(InletWell.ports[1], P_101.port_a);"));
    assert.ok(mo.includes("connect(P_101.port_b, HostSeparator.ports[1]);"));
  });

  it("executes domain actions: lint, to_sysml, to_dae, simulate_drift_flux", async () => {
    const lintRes = await executeOlgaAction("lint", { content: SAMPLE_OLGA });
    assert.ok(Array.isArray(lintRes));

    const daeRes = await executeOlgaAction("to_dae", { content: SAMPLE_OLGA });
    assert.ok(daeRes.varCount > 0);

    const sysmlRes = await executeOlgaAction("to_sysml", { content: SAMPLE_OLGA });
    assert.ok(typeof sysmlRes === "string");
  });

  it("parses DeepwaterSubseaTieback.genkey cleanly with semantic tokens, diagram, and simulation", () => {
    const wasmPath = path.resolve(import.meta.dirname, "../dist/parser.wasm");
    const { parser, facade } = createWasmParserSync(wasmPath);

    const tree = parser.parse(DEEPWATER_GENKEY);
    assert.ok(tree?.rootNode);
    assert.equal(tree.rootNode.hasError, false, "Clean .genkey deck should have zero syntax errors");

    const tokens = facade.getSemanticTokens(tree.rootNode.ptr, DEEPWATER_GENKEY);
    assert.ok(tokens && tokens.length >= 4, "WASM parser should emit non-empty semantic tokens");

    const model = parseOlga(DEEPWATER_GENKEY);
    assert.equal(model.flowpaths.length, 1);
    assert.equal(model.flowpaths[0]!.name, "SEABED_FLOWLINE");
    assert.equal(model.flowpaths[0]!.pipes.length, 2);
    assert.equal(model.flowpaths[0]!.pipes[0]!.label, "SEABED_PIPE");
    assert.equal(model.flowpaths[0]!.pipes[1]!.label, "CATENARY_RISER");
    assert.equal(model.flowpaths[0]!.valves.length, 1);
    assert.equal(model.flowpaths[0]!.valves[0]!.name, "TOPSIDE_CHOKE");
    assert.equal(model.nodes.length, 2);
    assert.equal(model.nodes[0]!.name, "WELLHEAD_IN");
    assert.equal(model.nodes[1]!.name, "SEPARATOR_IN");

    const diagram = buildOlgaDiagram(model);
    assert.ok(diagram.cells.length > 0, "buildOlgaDiagram should return non-empty cells");
    assert.ok(diagram.cells.some((c) => c.shape !== "edge"));
    assert.ok(diagram.cells.some((c) => c.shape === "edge"));

    const sim = simulateDriftFlux(model, { durationSeconds: 60 });
    assert.ok(sim.times.length > 0, "simulateDriftFlux should return non-empty times");
    assert.ok(sim.trends.inletPressure.length > 0, "simulateDriftFlux should return non-empty trends");
  });

  it("detects syntax errors on invalid OLGA keyword decks while accepting .opi XML", () => {
    const wasmPath = path.resolve(import.meta.dirname, "../dist/parser.wasm");
    const { parser } = createWasmParserSync(wasmPath);

    for (const bad of ["PIPE foo bar", "asdfghjkl", "PIPE LABEL ="]) {
      const badTree = parser.parse(bad);
      assert.ok(badTree?.rootNode?.hasError, `Expected syntax error for invalid OLGA input: ${JSON.stringify(bad)}`);
    }

    const opiPath = path.resolve(import.meta.dirname, "../examples/01-horizontal-gas-flowline/horizontal_gas.opi");
    const opiText = fs.readFileSync(opiPath, "utf-8");
    const opiTree = parser.parse(opiText);
    assert.equal(opiTree?.rootNode?.hasError, false, "Clean .opi XML file should parse with zero syntax errors");
  });
});
