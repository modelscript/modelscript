// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { exportActivSg2000RawString, generateActivSg2000Case } from "../src/benchmarking/activsg2000.js";
import { lowerPsseToDae } from "../src/dae/index.js";
import {
  addPsseDiagramComponent,
  applyPsseDiagramWriteback,
  connectPsseDiagramBuses,
  deletePsseDiagramComponents,
  disconnectPsseDiagramBuses,
  executePsseAction,
  formatPsseDocument,
  getPsseCodeActions,
  getPsseCompletions,
  getPsseDefinition,
  getPsseDocumentSymbols,
  getPsseHover,
  getPsseInlayHints,
  getPsseReferences,
  getPsseRenameEdits,
  validatePsse,
} from "../src/lsp.js";
import { parseDyr } from "../src/parser/dyr-parser.js";
import { parseRaw } from "../src/parser/raw-parser.js";
import { simulatePsseTransient, solvePowerFlow } from "../src/solver/ac-powerflow.js";

const IEEE_14_RAW = `0, 100.00, 33, 0, 0, 60.00 / PSS/E-33.0 IEEE 14 BUS TEST CASE
IEEE 14 BUS TEST CASE
TRANSMISSION PLANNING MODEL
1, 'BUS 1       ', 0.6900, 3, 1, 1, 1, 1.0600, 0.0000
2, 'BUS 2       ', 0.6900, 2, 1, 1, 1, 1.0450, -4.9800
3, 'BUS 3       ', 0.6900, 2, 1, 1, 1, 1.0100, -12.7200
4, 'BUS 4       ', 0.6900, 1, 1, 1, 1, 1.0190, -10.3300
5, 'BUS 5       ', 0.6900, 1, 1, 1, 1, 1.0200, -8.7800
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 21.700, 12.700, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
3, '1 ', 1, 1, 1, 94.200, 19.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
4, '1 ', 1, 1, 1, 47.800, -3.900, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
5, '1 ', 1, 1, 1, 7.600, 1.600, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 232.400, -16.900, 10.000, -9999.000, 1.0600, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 9999.000, -9999.000
2, '1 ', 40.000, 42.400, 50.000, -40.000, 1.0450, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 9999.000, -9999.000
3, '1 ', 0.000, 23.400, 40.000, 0.000, 1.0100, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 9999.000, -9999.000
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01938, 0.05917, 0.05280, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
1, 5, '1 ', 0.05403, 0.22304, 0.04920, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 3, '1 ', 0.04699, 0.19797, 0.04380, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 4, '1 ', 0.05811, 0.17632, 0.03400, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 5, '1 ', 0.05695, 0.17388, 0.03460, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
3, 4, '1 ', 0.06701, 0.17103, 0.01280, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
4, 5, '1 ', 0.01335, 0.04211, 0.00000, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
`;

const SAMPLE_DYR = `// Dynamic data
1 'GENROU' '1' 6.50 0.05 0.50 0.06 5.14 2.00 1.80 1.70 0.60 0.80 0.20 0.13 0.09 0.35 /
1 'EXST1'  '1' 0.02 1.15 -1.15 1.00 10.0 200.0 0.05 5.00 -5.00 0.10 0.03 0.0 /
`;

describe("PSS/E LSP Services & DAE Lowering (@modelscript/psse)", () => {
  it("validates RAW case and produces 0 error diagnostics for valid model", () => {
    const diags = validatePsse(IEEE_14_RAW);
    assert.ok(Array.isArray(diags));
    const errors = diags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);
  });

  it("extracts document symbols hierarchy for buses, generators, and branches with accurate line ranges", () => {
    const symbols = getPsseDocumentSymbols(IEEE_14_RAW);
    assert.ok(symbols.length > 0);
    assert.ok(symbols[0]?.name.includes("IEEE 14 BUS TEST CASE"));
    const bus1Sym = symbols[0]?.children?.find((c) => c.name.includes("Bus 1"));
    assert.ok(bus1Sym);
    assert.equal(bus1Sym.range.start.line, 3);
    assert.ok(symbols[0]?.children?.some((c) => c.name.includes("Gen Bus 1")));
    assert.ok(symbols[0]?.children?.some((c) => c.name.includes("Line 1 -> 2")));
  });

  it("provides contextual hover information for bus, generator, and branch records", () => {
    const hoverBus = getPsseHover(IEEE_14_RAW, { line: 3, character: 10 });
    assert.ok(hoverBus);
    assert.ok(hoverBus?.contents.value.includes("BUS 1"));
    assert.ok(hoverBus?.contents.value.includes("Swing / Slack"));

    const hoverGen = getPsseHover(IEEE_14_RAW, { line: 15, character: 12 });
    assert.ok(hoverGen);
    assert.ok(hoverGen?.contents.value.includes("Synchronous Generator"));

    const hoverBr = getPsseHover(IEEE_14_RAW, { line: 19, character: 18 });
    assert.ok(hoverBr);
    assert.ok(hoverBr?.contents.value.includes("AC Transmission Branch"));
  });

  it("supports Go-to-Definition, Find References, Completions, and .dyr LSP features", () => {
    const uri = "file:///workspace/ieee14.raw";
    // Line 19 is branch "1, 2, '1 ', ..." -> clicking on bus 2 (character 3) jumps to Bus 2 declaration on line 4
    const def = getPsseDefinition(IEEE_14_RAW, { line: 19, character: 3 }, uri);
    assert.ok(def);
    assert.equal(def.range.start.line, 4);

    // References to Bus 2 (declared on line 4, load on line 9, gen on line 16, branches on lines 19, 21, 22, 23)
    const refs = getPsseReferences(IEEE_14_RAW, { line: 4, character: 0 }, uri);
    assert.ok(refs.length >= 6);

    // Completions
    const completions = getPsseCompletions(IEEE_14_RAW, { line: 3, character: 0 });
    assert.ok(completions.length > 5);
    assert.ok(completions.some((c) => c.label.includes("END OF BUS DATA")));

    // .dyr symbols, hover, and validation
    const dyrSyms = getPsseDocumentSymbols(SAMPLE_DYR);
    assert.equal(dyrSyms.length, 1);
    assert.equal(dyrSyms[0]?.children?.length, 2);
    const dyrHover = getPsseHover(SAMPLE_DYR, { line: 1, character: 5 });
    assert.ok(dyrHover?.contents.value.includes("GENROU"));
    const dyrDiags = validatePsse(SAMPLE_DYR);
    assert.equal(dyrDiags.filter((d) => d.severity === 1).length, 0);
  });

  it("lowers PSS/E case into a coupled, square linear-memory DAE arena", () => {
    const psseCase = parseRaw(IEEE_14_RAW);
    const dae = lowerPsseToDae(psseCase);
    assert.ok(dae.varCount >= 20);
    assert.equal(dae.varCount, dae.eqCount, "Expected square DAE system (varCount === eqCount)");
  });

  it("executes domain actions: lint, extract_netlist, to_modelica, to_pscad, to_dae, solve_powerflow, simulate_transient, analyze_n1_contingencies", async () => {
    const lintRes = await executePsseAction("lint", { content: IEEE_14_RAW });
    assert.ok(Array.isArray(lintRes));

    const netlistRes = (await executePsseAction("extract_netlist", { content: IEEE_14_RAW })) as {
      nBuses: number;
      ybusNonZeros: number;
      reportText: string;
    };
    assert.equal(netlistRes.nBuses, 5);
    assert.ok(netlistRes.ybusNonZeros > 0);
    assert.ok(netlistRes.reportText.includes("SPARSE NODAL ADMITTANCE MATRIX"));

    const moRes = await executePsseAction("to_modelica", { content: IEEE_14_RAW });
    assert.ok(typeof moRes === "string" && moRes.includes("model"));

    const pscadRes = await executePsseAction("to_pscad", { content: IEEE_14_RAW });
    assert.ok(pscadRes);

    const daeRes = (await executePsseAction("to_dae", { content: IEEE_14_RAW })) as {
      varCount: number;
      eqCount: number;
    };
    assert.ok(daeRes.varCount > 0);
    assert.equal(daeRes.varCount, daeRes.eqCount);

    const pfRes = (await executePsseAction("solve_powerflow", { content: IEEE_14_RAW })) as {
      converged: boolean;
      reportText: string;
    };
    assert.ok(pfRes.converged);
    assert.ok(pfRes.reportText.includes("AC POWER FLOW SOLUTION REPORT"));

    const n1Res = (await executePsseAction("analyze_n1_contingencies", { content: IEEE_14_RAW })) as {
      totalContingencies: number;
      reportText: string;
    };
    assert.equal(n1Res.totalContingencies, 9);
    assert.ok(n1Res.reportText.includes("N-1 CONTINGENCY SECURITY SCREENING REPORT"));

    const scRes = (await executePsseAction("solve_short_circuit", { content: IEEE_14_RAW })) as {
      buses: unknown[];
      maxFaultCurrentKa: number;
      reportText: string;
    };
    assert.equal(scRes.buses.length, 5);
    assert.ok(scRes.maxFaultCurrentKa > 0);
    assert.ok(scRes.reportText.includes("SHORT-CIRCUIT FAULT DUTY REPORT"));

    const simRes = (await executePsseAction("simulate_transient", {
      content: IEEE_14_RAW,
      stopTime: 1.0,
    })) as {
      t: number[];
      states: string[];
      y: number[][];
      summary: { stable: boolean; convergedPowerFlow: boolean };
    };
    assert.ok(simRes.t.length > 10);
    assert.ok(simRes.states.length >= 6);
    assert.equal(simRes.y.length, simRes.states.length);
    assert.equal(simRes.summary.convergedPowerFlow, true);
    assert.equal(simRes.summary.stable, true);
  });

  it("pairs companion .raw and .dyr files in UnifiedWorkspace and enables cross-file hover and Go-to-Definition", async () => {
    const { UnifiedWorkspace } = await import("@modelscript/runtime");
    const { psseLanguage, findCompanionPsseDyr, findCompanionPsseRaw, getMergedPsseCase } =
      await import("../src/index.js");
    const ws = new UnifiedWorkspace(psseLanguage);
    const rawUri = "file:///workspace/ieee14.raw";
    const dyrUri = "file:///workspace/ieee14.dyr";
    ws.setDocument(rawUri, IEEE_14_RAW);
    ws.setDocument(dyrUri, SAMPLE_DYR);

    assert.equal(findCompanionPsseDyr(ws, rawUri)?.uri, dyrUri);
    assert.equal(findCompanionPsseRaw(ws, dyrUri)?.uri, rawUri);
    const merged = getMergedPsseCase(ws, rawUri);
    assert.ok(merged?.dyr);
    assert.equal(merged?.dyr?.records.length, 2);

    // Hovering Generator 1 in ieee14.raw (line 15) shows attached GENROU + EXST1 from ieee14.dyr
    const genHover = getPsseHover(IEEE_14_RAW, { line: 15, character: 5 }, rawUri, ws);
    assert.ok(genHover?.contents.value.includes("Dynamic Stack"));
    assert.ok(genHover?.contents.value.includes("GENROU"));
    assert.ok(genHover?.contents.value.includes("EXST1"));

    // Hovering GENROU in ieee14.dyr (line 1) shows connected Bus 1 from ieee14.raw
    const dyrHover = getPsseHover(SAMPLE_DYR, { line: 1, character: 5 }, dyrUri, ws);
    assert.ok(dyrHover?.contents.value.includes("Connected `.raw` Bus"));
    assert.ok(dyrHover?.contents.value.includes("BUS 1"));

    // Go-to-Definition from ieee14.dyr record (line 1) jumps to Bus 1 in ieee14.raw
    const defToRaw = getPsseDefinition(SAMPLE_DYR, { line: 1, character: 0 }, dyrUri, ws);
    assert.equal(defToRaw?.uri, rawUri);
    assert.equal(defToRaw?.range.start.line, 3);

    // Cross-file Find References on Bus 1 in ieee14.raw includes companion .dyr records
    const crossRefs = getPsseReferences(IEEE_14_RAW, { line: 3, character: 0 }, rawUri, ws);
    assert.ok(crossRefs.some((r) => r.uri === dyrUri));
  });

  it("supports Inlay Hints, Atomic Bus Rename (F2), Quick Fix Code Actions, Writeback (branch_/shunt_), and WECC IBR .dyr models", async () => {
    const rawHints = getPsseInlayHints(IEEE_14_RAW, "ieee14.raw");
    assert.ok(rawHints.length >= 10);
    assert.ok(rawHints.some((h) => h.label.includes("Slack")));

    const dyrHints = getPsseInlayHints(SAMPLE_DYR, "ieee14.dyr");
    assert.equal(dyrHints.length, 2);
    assert.ok(dyrHints[0]?.label.includes("Td0p=6.5"));

    // Atomic Bus Rename: renumber Bus 1 -> Bus 101 across .raw and companion .dyr
    const { UnifiedWorkspace } = await import("@modelscript/runtime");
    const { psseLanguage } = await import("../src/index.js");
    const ws = new UnifiedWorkspace(psseLanguage);
    const rawUri = "file:///workspace/ieee14.raw";
    const dyrUri = "file:///workspace/ieee14.dyr";
    ws.setDocument(rawUri, IEEE_14_RAW);
    ws.setDocument(dyrUri, SAMPLE_DYR);

    const renameEdit = getPsseRenameEdits(IEEE_14_RAW, { line: 3, character: 0 }, "101", rawUri, ws);
    assert.ok(renameEdit);
    assert.ok(renameEdit.changes[rawUri]);
    assert.ok(renameEdit.changes[dyrUri]);
    const renumberedCase = parseRaw(renameEdit.changes[rawUri]![0]!.newText);
    assert.ok(renumberedCase.buses.has(101));
    assert.ok(!renumberedCase.buses.has(1));

    // Diagram writeback for branch_1_2_1 (used by buildPsseDiagram)
    const afterBranchEdit = applyPsseDiagramWriteback(IEEE_14_RAW, "branch_1_2_1", { x: 0.0888, st: 0 });
    const editedCase = parseRaw(afterBranchEdit);
    const br12 = editedCase.branches.find((b) => b.i === 1 && b.j === 2);
    assert.ok(br12);
    assert.equal(br12.x, 0.0888);
    assert.equal(br12.st, 0);

    // Quick Fix Code Action for P3001 (inverted Qmin/Qmax)
    const badGenRaw = applyPsseDiagramWriteback(IEEE_14_RAW, "gen_2_1", { qb: 100.0, qt: -50.0 });
    const diags = validatePsse(badGenRaw, rawUri);
    const p3001 = diags.find((d) => d.code === "P3001");
    assert.ok(p3001);
    const actions = getPsseCodeActions(badGenRaw, p3001.range, [p3001], rawUri);
    assert.equal(actions.length, 1);
    const lines = badGenRaw.split("\n");
    const off = (p: { line: number; character: number }) =>
      lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
    let fixedRaw = badGenRaw;
    for (const ed of [...actions[0]!.edit.changes[rawUri]!].sort((a, b) => off(b.range.start) - off(a.range.start))) {
      fixedRaw = fixedRaw.slice(0, off(ed.range.start)) + ed.newText + fixedRaw.slice(off(ed.range.end));
    }
    const fixedCase = parseRaw(fixedRaw);
    const gen2 = fixedCase.generators.find((g) => g.i === 2)!;
    assert.ok(gen2.qb <= gen2.qt);

    // WECC 2nd-gen Renewable IBR dynamic models (REGC_A, REEC_A, REPC_A)
    const ibrDyrText = `
1 'REGC_A' '1' 0.02 10.0 0.9 0.4 1.22 1.2 0.8 0.4 -1.3 0.01 0.7 999.0 -999.0 0.7 /
1 'REEC_A' '1' 0.85 1.15 0.01 -0.05 0.05 2.0 1.05 -1.05 1.0 0.0 0.0 0.0 0.05 0.436 -0.436 1.1 0.9 0.0 0.1 0.0 40.0 0.02 99.0 -99.0 1.0 0.0 1.3 0.02 /
`;
    const ibrDyr = parseDyr(ibrDyrText);
    assert.equal(ibrDyr.records.length, 2);
    assert.equal(ibrDyr.records[0]?.model, "REGC_A");
    assert.equal(ibrDyr.records[0]?.namedParams["Tg"], 0.02);
    const ibrCase = parseRaw(IEEE_14_RAW);
    ibrCase.dyr = ibrDyr;
    const ibrDae = lowerPsseToDae(ibrCase);
    assert.equal(ibrDae.varCount, ibrDae.eqCount);

    // Formatting
    const formattedDyr = formatPsseDocument(ibrDyrText, "ibr.dyr");
    assert.ok(formattedDyr.includes("@! IBUS"));
    assert.ok(formattedDyr.includes("'REGC_A'"));
  });

  it("supports diagram addComponent, deleteComponents, connect, disconnect, suppresses false P6004 on isolated buses, and simulates Slack-only networks without all-zero voltages", () => {
    const minimalRaw = [
      "0, 100.0, 33, 0, 1, 60.0 / PSS/E 2-Bus Sample",
      "1, 'BUS 1 ', 230.0, 3, 1, 1, 1, 1.02, 0.0 /",
      "2, 'BUS 2 ', 230.0, 1, 1, 1, 1, 1.00, -2.5 /",
      "0 / END OF BUS DATA, BEGIN LOAD DATA",
      "2, '1 ', 1, 1, 1, 120.0, 40.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
      "0 / END OF LOAD DATA",
      "",
    ].join("\n");

    // 1. Isolated bus should emit P2001, NOT bogus P6004 Q-V collapse
    const diags = validatePsse(minimalRaw, "sample.raw");
    assert.ok(
      diags.some((d) => d.code === "P2001"),
      "Expected P2001 for isolated buses",
    );
    assert.ok(
      !diags.some((d) => d.code === "P6004"),
      `Did not expect P6004 on isolated bus, got: ${diags.map((d) => d.code).join(", ")}`,
    );

    // 2. Simulate Slack + isolated PQ bus (no generators): Slack bus must hold ~1.02 pu, not 0.0000
    const parsedMinimal = parseRaw(minimalRaw);
    const simMinimal = simulatePsseTransient(parsedMinimal, { stopTime: 0.2, timeStep: 0.02 });
    const vm1Idx = simMinimal.states.indexOf("Vm_Bus1_pu");
    assert.ok(vm1Idx >= 0, "Expected Vm_Bus1_pu state");
    assert.ok(
      Math.abs((simMinimal.y[vm1Idx]?.[0] ?? 0) - 1.02) < 0.01,
      `Expected Vm_Bus1_pu ~ 1.02, got ${simMinimal.y[vm1Idx]?.[0]}`,
    );

    // 3. Connect Bus 1 and Bus 2, then simulate: Bus 2 should be energized (~0.98+ pu, not 0)
    const connectedRaw = connectPsseDiagramBuses(minimalRaw, "bus_1", "bus_2");
    const parsedConnected = parseRaw(connectedRaw);
    assert.equal(parsedConnected.branches.length, 1);
    const simConnected = simulatePsseTransient(parsedConnected, { stopTime: 0.2, timeStep: 0.02 });
    const vm2Idx = simConnected.states.indexOf("Vm_Bus2_pu");
    assert.ok(vm2Idx >= 0);
    assert.ok(
      (simConnected.y[vm2Idx]?.[0] ?? 0) > 0.8,
      `Expected connected Bus 2 voltage > 0.8 pu, got ${simConnected.y[vm2Idx]?.[0]}`,
    );

    // 4. Add components (bus, generator, PSSEDynamics.ABBSVC1) and delete load/branch/bus
    const withBus = addPsseDiagramComponent(minimalRaw, "psse:bus_pv");
    assert.equal(parseRaw(withBus).buses.size, 3);

    const withGen = addPsseDiagramComponent(withBus, "psse:generator");
    assert.equal(parseRaw(withGen).generators.length, 1);

    const withSvc = addPsseDiagramComponent(withGen, "PSSEDynamics.ABBSVC1");
    assert.equal(parseRaw(withSvc).fixedShunts.length, 1);

    const afterDeleteLoad = deletePsseDiagramComponents(connectedRaw, ["load_2_1"]);
    assert.equal(parseRaw(afterDeleteLoad).loads.length, 0);

    const afterDisconnect = disconnectPsseDiagramBuses(connectedRaw, "bus_1", "bus_2");
    assert.equal(parseRaw(afterDisconnect).branches.length, 0);

    const afterDeleteBus = deletePsseDiagramComponents(connectedRaw, ["bus_2"]);
    const afterBusCase = parseRaw(afterDeleteBus);
    assert.equal(afterBusCase.buses.has(2), false);
    assert.equal(afterBusCase.loads.length, 0);
    assert.equal(afterBusCase.branches.length, 0);
  });

  it("handles edge-ID disconnect, parallel circuit preservation, stale @edge cleanup, and connectedOnly moves", async () => {
    const { createPsseDiagramBackend } = await import("../src/diagram-backend.js");
    const baseRaw = [
      "0, 100.00, 33, 0, 1, 60.00",
      "PARALLEL BRANCH TEST",
      "",
      "1, 'SLACK       ', 138.000, 3, 1, 1, 1, 1.0200, 0.0000",
      "2, 'LOADBUS     ', 138.000, 1, 1, 1, 1, 1.0000, 0.0000",
      "3, 'AUXBUS      ', 138.000, 1, 1, 1, 1, 1.0000, 0.0000",
      "0 / END OF BUS DATA, BEGIN LOAD DATA",
      "2, '1 ', 1, 1, 1, 50.000, 10.000, 0.000, 0.000, 0.000, 0.000, 1",
      "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
      "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
      "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
      "1, 2, '1 ', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00",
      "1, 2, '2 ', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00",
      "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
      "0 / END OF TRANSFORMER DATA",
      "Q",
      "@! @edge branch_1_2_1 vertices=150,200;250,200",
      "",
    ].join("\n");

    // 1. Disconnect a single parallel circuit by edge ID (as canvas-node-editing.ts sends for portless edges)
    const afterSingleDisc = disconnectPsseDiagramBuses(baseRaw, "branch_1_2_1", "branch_1_2_1");
    const parsedSingle = parseRaw(afterSingleDisc);
    assert.equal(parsedSingle.branches.length, 1, "only circuit 1 should be deleted");
    assert.equal(parsedSingle.branches[0]!.ckt.trim(), "2", "sibling circuit 2 must remain");
    assert.ok(
      !afterSingleDisc.includes("@edge branch_1_2_1"),
      "stale @edge comment for deleted branch must be removed",
    );

    // 2. Disconnect a bus-to-load lead by wire ID
    const afterLoadWireDisc = disconnectPsseDiagramBuses(baseRaw, "wire_bus_2_to_load_2_1", "wire_bus_2_to_load_2_1");
    assert.equal(parseRaw(afterLoadWireDisc).loads.length, 0, "load lead disconnect removes the load");

    // 3. Backend move skips connectedOnly neighbors, and moveEdge persists vertices keyed by edge.id into .sld sidecar
    const uri = "file:///test/parallel.raw";
    const docs = new Map<string, string>([[uri, baseRaw]]);
    const backend = createPsseDiagramBackend({
      getDocumentText: (u: string) => docs.get(u),
    } as never);

    const applyEditsToString = (
      doc: string,
      edits: Array<{
        range: { start: { line: number; character: number }; end: { line: number; character: number } };
        newText: string;
      }>,
    ) => {
      const lines = doc.split("\n");
      const off = (p: { line: number; character: number }) =>
        lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
      let out = doc;
      for (const e of [...edits].sort((a, b) => off(b.range.start) - off(a.range.start))) {
        out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
      }
      return out;
    };
    const commitRes = (res: Awaited<ReturnType<NonNullable<typeof backend.applyEdits>>>) => {
      if (res.edits.length > 0) {
        docs.set(uri, applyEditsToString(docs.get(uri)!, res.edits));
      }
      if (res.sidecarUri && res.sidecarContent !== undefined) {
        docs.set(res.sidecarUri, res.sidecarContent);
      }
    };

    const moveRes = await backend.applyEdits!({
      uri,
      seq: 1,
      actions: [
        {
          type: "move",
          items: [
            { id: "bus_1", name: "bus_1", x: 100, y: 200, width: 156, height: 40 },
            { id: "bus_2", name: "bus_2", x: 400, y: 200, width: 156, height: 40, connectedOnly: true } as never,
          ],
        },
      ],
    });
    commitRes(moveRes);
    const rawDocAfterMove = docs.get(uri)!;
    assert.ok(!rawDocAfterMove.includes("@pos(178, 220)"), ".raw stays clean without @pos mutation");
    const sldDocAfterMove = docs.get(moveRes.sidecarUri!)!;
    assert.ok(sldDocAfterMove.includes("178"), "moved bus_1 persists x=178 in .sld sidecar");
    assert.ok(sldDocAfterMove.includes("220"), "moved bus_1 persists y=220 in .sld sidecar");
    const bus2Line = rawDocAfterMove.split("\n").find((l) => l.startsWith("2, 'LOADBUS"))!;
    assert.ok(!bus2Line.includes("@pos("), "connectedOnly bus_2 must not be modified");

    // 4. moveEdge keyed by edge.id round-trips through getData via .sld sidecar
    const edgeMoveRes = await backend.applyEdits!({
      uri,
      seq: 2,
      actions: [
        {
          type: "moveEdge",
          edges: [
            {
              id: "branch_1_2_2",
              source: "bus_1",
              target: "bus_2",
              points: [
                { x: 178, y: 220 },
                { x: 300, y: 260 },
                { x: 478, y: 220 },
              ],
            },
          ],
        },
      ],
    });
    commitRes(edgeMoveRes);
    assert.ok(!docs.get(uri)!.includes("@edge branch_1_2_2"), ".raw stays clean without moved @edge comment");
    assert.ok(
      edgeMoveRes.sidecarContent?.includes("300") && edgeMoveRes.sidecarContent?.includes("260"),
      "moved edge waypoint persists into .sld sidecar",
    );
    const diag = await backend.getData({ uri });
    const br2Edge = diag?.edges.find((e) => e.id === "branch_1_2_2") as
      { vertices?: { x: number; y: number }[] } | undefined;
    assert.deepEqual(br2Edge?.vertices, [{ x: 300, y: 260 }]);
  });

  it("places new buses at drop coordinates and attaches equipment to nearest bus", () => {
    const baseRaw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "TEST",
      "CASE",
      "1, 'BUS1        ', 230.000, 3, 1, 1, 1, 1.0000, 0.0000 / @pos(100, 100)",
      "2, 'BUS2        ', 230.000, 1, 1, 1, 1, 1.0000, 0.0000 / @pos(500, 500)",
      "0 / END OF BUS DATA, BEGIN LOAD DATA",
      "0 / END OF LOAD DATA, BEGIN GENERATOR DATA",
      "0 / END OF GENERATOR DATA",
      "Q",
    ].join("\n");

    const withBus = addPsseDiagramComponent(baseRaw, "psse:bus_pq", 320, 240);
    assert.ok(withBus.includes("@pos(320, 240)"), "dropped bus should record @pos(320, 240)");

    const withLoadNearBus2 = addPsseDiagramComponent(baseRaw, "psse:load", 490, 510);
    assert.ok(/'1\s*',.*@pos\(490,\s*510\)/.test(withLoadNearBus2), "load should record @pos(490, 510)");
    const parsedLoadNearBus2 = parseRaw(withLoadNearBus2);
    assert.equal(
      parsedLoadNearBus2.buses.size,
      parseRaw(baseRaw).buses.size,
      "load should attach to nearest existing bus without creating a phantom bus",
    );
    assert.equal(parsedLoadNearBus2.loads[0]?.i, 2, "load dropped near Bus 2 should attach to Bus 2");
  });

  it("drops ABBSVC1, buses, switched shunts, and edits onto 3-bus case3.raw without phantom buses or layout shift", async () => {
    const { createPsseDiagramBackend } = await import("../src/diagram-backend.js");
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const case3Raw = fs.readFileSync(path.resolve(testDir, "../examples/01-three-bus-powerflow/case3.raw"), "utf-8");

    const applyEditsToString = (
      doc: string,
      edits: Array<{
        range: { start: { line: number; character: number }; end: { line: number; character: number } };
        newText: string;
      }>,
    ) => {
      const lines = doc.split("\n");
      const off = (p: { line: number; character: number }) =>
        lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
      let out = doc;
      for (const e of [...edits].sort((a, b) => off(b.range.start) - off(a.range.start))) {
        out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
      }
      return out;
    };

    const uri = "file:///workspace/case3.raw";
    const docs = new Map<string, string>([[uri, case3Raw]]);
    const backend = createPsseDiagramBackend({
      getDocumentText: (u: string) => docs.get(u),
    } as never);
    const applyBackendRes = (res: Awaited<ReturnType<NonNullable<typeof backend.applyEdits>>>) => {
      if (res.edits.length > 0) {
        docs.set(uri, applyEditsToString(docs.get(uri)!, res.edits));
      }
      if (res.sidecarUri && res.sidecarContent !== undefined) {
        docs.set(res.sidecarUri, res.sidecarContent);
      }
      return docs.get(uri)!;
    };

    // 1. Capture initial coordinates of Bus 1, 2, 3
    const initialDiag = await backend.getData({ uri });
    assert.ok(initialDiag, "initial case3 diagram must render");
    const initialBusPos = new Map(
      initialDiag.nodes.filter((n) => n.id.startsWith("bus_")).map((n) => [n.id, { x: n.x, y: n.y }]),
    );
    assert.equal(initialBusPos.size, 3);

    // 2. Drop ABBSVC1 at (497, 421) via backend.applyEdits (position persisted in .sld sidecar, .raw stays clean)
    const dropSvcRes = await backend.applyEdits!({
      uri,
      seq: 1,
      actions: [{ type: "addComponent", className: "psse:ABBSVC1", x: 497, y: 421 }],
    });
    assert.equal(dropSvcRes.renderHint, "immediate");
    let currentDoc = applyBackendRes(dropSvcRes);

    const parsedAfterSvc = parseRaw(currentDoc);
    assert.equal(parsedAfterSvc.buses.size, 3, "must NOT create an automatic Bus 4 when dropping ABBSVC1");
    assert.equal(parsedAfterSvc.fixedShunts.length, 1, "ABBSVC1 must create 1 fixed shunt");
    assert.equal(parsedAfterSvc.fixedShunts[0]?.i, 2, "ABBSVC1 at (497, 421) should attach to nearest Bus 2");
    assert.ok(dropSvcRes.sidecarContent?.includes("497") && dropSvcRes.sidecarContent?.includes("421"));
    assert.ok(currentDoc.includes("/* ABBSVC1 */"), "ABBSVC1 model comment should be preserved");
    assert.equal(
      currentDoc.match(/END OF FIXED SHUNT DATA/gi)?.length ?? 0,
      1,
      "shunt must be inserted into existing FIXED SHUNT section without duplicating section markers",
    );
    assert.equal(
      currentDoc.match(/BEGIN FIXED SHUNT DATA/gi)?.length ?? 0,
      0,
      "must not append a duplicate BEGIN FIXED SHUNT DATA block",
    );

    // Zero errors and zero P2001 isolated-bus warnings
    const diags = validatePsse(currentDoc);
    assert.equal(diags.filter((d) => d.severity === 1).length, 0, "expected 0 errors after dropping ABBSVC1");
    assert.equal(
      diags.filter((d) => d.code === "P2001").length,
      0,
      "expected 0 P2001 isolated-bus warnings after dropping ABBSVC1",
    );

    // Power flow converges with healthy bus voltages
    const pfAfterSvc = solvePowerFlow(parsedAfterSvc);
    assert.equal(pfAfterSvc.converged, true, "power flow must still converge");
    for (const b of pfAfterSvc.buses) {
      assert.ok(b.vm > 0.9, `expected healthy voltage > 0.9 pu on Bus ${b.busNumber}, got ${b.vm}`);
    }

    // Rebuilt diagram keeps Bus 1..3 unshifted and places shunt_2_1 centered at (497, 421)
    const diagAfterSvc = await backend.getData({ uri });
    assert.ok(diagAfterSvc);
    for (const busId of ["bus_1", "bus_2", "bus_3"]) {
      const busNode = diagAfterSvc.nodes.find((n) => n.id === busId);
      assert.ok(busNode);
      assert.deepEqual({ x: busNode.x, y: busNode.y }, initialBusPos.get(busId), `${busId} must not shift`);
    }
    const shuntNode = diagAfterSvc.nodes.find((n) => n.id === "shunt_2_1") as
      { x: number; y: number; width?: number; height?: number } | undefined;
    assert.ok(shuntNode, "diagram must contain shunt_2_1");
    assert.equal(Math.round(shuntNode.x + (shuntNode.width ?? 102) / 2), 497);
    assert.equal(Math.round(shuntNode.y + (shuntNode.height ?? 36) / 2), 421);

    // 3. Drop a new PQ bus at (497, 339): inherits 138 kV and does not shift Bus 1..3
    const dropBusRes = await backend.applyEdits!({
      uri,
      seq: 2,
      actions: [{ type: "addComponent", className: "psse:bus_pq", x: 497, y: 339 }],
    });
    currentDoc = applyBackendRes(dropBusRes);
    const parsedAfterBus = parseRaw(currentDoc);
    assert.equal(parsedAfterBus.buses.size, 4);
    assert.equal(parsedAfterBus.buses.get(4)?.baseKv, 138, "new bus should inherit existing 138 kV baseKv");
    const diagAfterBus = await backend.getData({ uri });
    assert.ok(diagAfterBus);
    const bus4Node = diagAfterBus.nodes.find((n) => n.id === "bus_4") as
      { x: number; y: number; width?: number; height?: number } | undefined;
    assert.ok(bus4Node);
    assert.equal(Math.round(bus4Node.x + (bus4Node.width ?? 210) / 2), 497);
    assert.equal(Math.round(bus4Node.y + (bus4Node.height ?? 46) / 2), 339);
    for (const busId of ["bus_1", "bus_2", "bus_3"]) {
      const busNode = diagAfterBus.nodes.find((n) => n.id === busId);
      assert.ok(busNode);
      assert.deepEqual({ x: busNode.x, y: busNode.y }, initialBusPos.get(busId), `${busId} must not shift`);
    }

    // 4. Connect Bus 2 and Bus 4: inserts cleanly into existing BRANCH section without duplicating markers
    const connRes = await backend.applyEdits!({
      uri,
      seq: 3,
      actions: [{ type: "connect", source: "bus_2", target: "bus_4" }],
    });
    currentDoc = applyBackendRes(connRes);
    assert.equal(parseRaw(currentDoc).branches.length, 4);
    assert.equal(currentDoc.match(/END OF BRANCH DATA/gi)?.length ?? 0, 1);
    assert.equal(currentDoc.match(/BEGIN BRANCH DATA/gi)?.length ?? 0, 0);

    // 5. Switched shunt drop at (750, 320), move to (790, 360), and round-trip via .sld sidecar
    const swRes = await backend.applyEdits!({
      uri,
      seq: 4,
      actions: [{ type: "addComponent", className: "psse:switched_shunt", x: 750, y: 320 }],
    });
    currentDoc = applyBackendRes(swRes);
    assert.equal(parseRaw(currentDoc).switchedShunts.length, 1);
    const diagAfterSw = await backend.getData({ uri });
    const swNode1 = diagAfterSw?.nodes.find((n) => n.id === "swshunt_2_SW");
    assert.ok(swNode1);

    const swMoveRes = await backend.applyEdits!({
      uri,
      seq: 5,
      actions: [
        { type: "move", items: [{ id: "swshunt_2_SW", name: "swshunt_2_SW", x: 758, y: 345, width: 64, height: 30 }] },
      ],
    });
    currentDoc = applyBackendRes(swMoveRes);
    const diagAfterSwMove = await backend.getData({ uri });
    const swNode2 = diagAfterSwMove?.nodes.find((n) => n.id === "swshunt_2_SW") as
      { x: number; y: number; width?: number; height?: number } | undefined;
    assert.ok(swNode2);
    assert.equal(Math.round(swNode2.x + (swNode2.width ?? 102) / 2), 790);
    assert.equal(Math.round(swNode2.y + (swNode2.height ?? 36) / 2), 360);

    // 6. Disconnect branch_2_4_1 and delete shunt_2_1, swshunt_2_SW, bus_4 cleanly
    const discRes = await backend.applyEdits!({
      uri,
      seq: 6,
      actions: [{ type: "disconnect", source: "bus_2", target: "bus_4", id: "branch_2_4_1" }],
    });
    currentDoc = applyBackendRes(discRes);
    assert.equal(parseRaw(currentDoc).branches.length, 3);

    const delRes = await backend.applyEdits!({
      uri,
      seq: 7,
      actions: [{ type: "deleteComponents", names: ["shunt_2_1", "swshunt_2_SW", "bus_4"] }],
    });
    currentDoc = applyBackendRes(delRes);
    const parsedEnd = parseRaw(currentDoc);
    assert.equal(parsedEnd.buses.size, 3);
    assert.equal(parsedEnd.fixedShunts.length, 0);
    assert.equal(parsedEnd.switchedShunts.length, 0);
  });

  it("supports rotate and toggleDisable via createPsseDiagramBackend", async () => {
    const baseRaw = [
      "0, 100.00, 33, 0, 0, 60.00",
      "TEST",
      "CASE",
      "1, 'BUS1        ', 230.000, 3, 1, 1, 1, 1.0000, 0.0000 / @pos(100, 100)",
      "2, 'BUS2        ', 230.000, 1, 1, 1, 1, 1.0000, 0.0000 / @pos(500, 500)",
      "0 / END OF BUS DATA, BEGIN BRANCH DATA",
      "1, 2, '1 ', 0.01000, 0.05000, 0.02000, 100.00, 120.00, 140.00, 0, 0, 0, 0, 1, 1, 0",
      "0 / END OF BRANCH DATA",
      "Q",
    ].join("\n");
    const uri = "file:///tmp/psse-rotate-disable.raw";
    const docs = new Map<string, string>([[uri, baseRaw]]);
    const { createPsseDiagramBackend } = await import("../src/diagram-backend.js");
    const backend = createPsseDiagramBackend({ getDocumentText: (u) => docs.get(u) });

    const res = await backend.applyEdits!({
      uri,
      seq: 1,
      actions: [
        { type: "rotate", item: { name: "bus_1", x: 100, y: 100, width: 156, height: 40, rotation: 90 } },
        { type: "toggleDisable", name: "branch_1_2_1", disabled: true },
      ],
    });
    assert.equal(res.renderHint, "none");
    let currentDoc = baseRaw;
    const lines = currentDoc.split("\n");
    const toOffset = (pos: { line: number; character: number }) =>
      lines.slice(0, pos.line).reduce((acc, l) => acc + l.length + 1, 0) + pos.character;
    for (const ed of [...res.edits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start))) {
      currentDoc =
        currentDoc.slice(0, toOffset(ed.range.start)) + ed.newText + currentDoc.slice(toOffset(ed.range.end));
    }
    docs.set(uri, currentDoc);
    if (res.sidecarUri && res.sidecarContent !== undefined) {
      docs.set(res.sidecarUri, res.sidecarContent);
    }
    assert.ok(!currentDoc.includes("@orient(90)"), ".raw stays free of @orient spatial comment");
    const diagAfterRot = await backend.getData({ uri });
    const bus1Node = diagAfterRot?.nodes.find((n) => n.id === "bus_1") as
      { data?: { orientation?: number } } | undefined;
    assert.equal(bus1Node?.data?.orientation, 90, "bus_1 rotation should persist in .sld sidecar and diagram");
    const parsedAfter = parseRaw(currentDoc);
    assert.equal(parsedAfter.branches[0]?.st, 0, "branch_1_2_1 should be disabled (st=0)");
  });

  it("scaffolds header and bus when dropping ABBSVC1 or other components onto a blank .raw file", async () => {
    const { createPsseDiagramBackend } = await import("../src/diagram-backend.js");

    const afterSvc = addPsseDiagramComponent("", "psse:ABBSVC1", 1600, 552);
    const parsedSvc = parseRaw(afterSvc);
    assert.equal(parsedSvc.buses.size, 1, "blank drop of ABBSVC1 should create Bus 1");
    assert.equal(parsedSvc.fixedShunts.length, 1, "blank drop of ABBSVC1 should create 1 fixed shunt");

    const uri = "file:///tmp/blank-drop.raw";
    const backend = createPsseDiagramBackend({ getDocumentText: (u) => (u === uri ? afterSvc : undefined) });
    const diag = await backend.getData({ uri });
    assert.ok(diag, "diagram data should be non-null after dropping ABBSVC1 onto blank file");
    const nodeIds = new Set(diag.nodes.map((n) => n.id));
    assert.ok(nodeIds.has("bus_1"), "diagram should include bus_1");
    assert.ok(nodeIds.has("shunt_1_1"), "diagram should include shunt_1_1");

    const afterBus = addPsseDiagramComponent("", "psse:bus_pq", 200, 200);
    assert.equal(parseRaw(afterBus).buses.size, 1, "blank drop of bus_pq should create 1 bus");

    const afterLoad = addPsseDiagramComponent("", "psse:load", 300, 300);
    const parsedLoad = parseRaw(afterLoad);
    assert.equal(parsedLoad.buses.size, 1);
    assert.equal(parsedLoad.loads.length, 1);

    const afterGen = addPsseDiagramComponent("", "psse:generator", 400, 400);
    const parsedGen = parseRaw(afterGen);
    assert.equal(parsedGen.buses.size, 1);
    assert.equal(parsedGen.generators.length, 1);

    const afterBranch = addPsseDiagramComponent("", "psse:branch", 500, 500);
    const parsedBranch = parseRaw(afterBranch);
    assert.equal(parsedBranch.buses.size, 2);
    assert.equal(parsedBranch.branches.length, 1);
  });

  it("does not misparse section-marker fragments as title1 or emit phantom library symbols for empty .raw files", async () => {
    const { UnifiedWorkspace } = await import("@modelscript/runtime");
    const { psseLanguage } = await import("../src/language.js");

    // 1. Headerless fragment starting with a section marker
    const fragment = [
      "0 / BEGIN FIXED SHUNT DATA",
      "1, '1 ', 1, 0.000, 25.000 / @pos(1600, 552)",
      "0 / END OF FIXED SHUNT DATA",
    ].join("\n");
    const parsedFrag = parseRaw(fragment);
    assert.equal(parsedFrag.title1, "", "section-marker fragment must not consume data line as title1");
    assert.equal(parsedFrag.title2, "", "section-marker fragment must not consume terminator as title2");
    assert.equal(parsedFrag.fixedShunts.length, 1, "fixed shunt record must be parsed");
    assert.equal(parsedFrag.fixedShunts[0]?.bl, 25);
    assert.deepEqual(parsedFrag.fixedShunts[0]?.position, { x: 1600, y: 552 });

    const ws = new UnifiedWorkspace(psseLanguage);
    ws.setDocument("file:///tmp/frag.raw", fragment);
    const fragSymbols = [...ws.getIndex().symbols.values()].filter((s) => s.resourceId === "file:///tmp/frag.raw");
    const classSym = fragSymbols.find((s) => s.kind === "Class");
    assert.equal(classSym?.name, "PsseCase", "symbol name must fall back to PsseCase, not sanitized data line");
    assert.ok(
      fragSymbols.some((s) => s.name === "Shunt_1_1"),
      "fixed shunt should be indexed as a child component",
    );

    // 2. Standard header with blank title2 line must not consume '0 / END OF BUS DATA' as title2
    const blankTitle2 = "0, 100.00, 33, 0, 1, 60.00 / PSS/E-33.0\nNEW PSS/E CASE\n\n0 / END OF BUS DATA\nQ\n";
    const parsedBlankTitle2 = parseRaw(blankTitle2);
    assert.equal(parsedBlankTitle2.title1, "NEW PSS/E CASE");
    assert.equal(parsedBlankTitle2.title2, "");

    // 3. Completely empty .raw file must not emit a phantom Class symbol
    ws.setDocument("file:///tmp/empty.raw", "");
    const emptySymbols = [...ws.getIndex().symbols.values()].filter((s) => s.resourceId === "file:///tmp/empty.raw");
    assert.equal(emptySymbols.length, 0, "empty .raw file should emit zero symbols");
  });

  it("handles 2,000-bus ACTIVSg2000 LSP validation, symbols, and hover without WASM GLR overflow", () => {
    const raw2k = exportActivSg2000RawString(generateActivSg2000Case());
    const uri = "file:///tmp/ACTIVSg2000.raw";
    // Warm parse cache once, then measure keystroke delta < 50 ms
    validatePsse(raw2k, uri, undefined, { tier: "fast" });
    const t0 = performance.now();
    const diags = validatePsse(`${raw2k}\n! keystroke`, uri, undefined, { tier: "fast" });
    const elapsedMs = performance.now() - t0;
    assert.ok(Array.isArray(diags));
    const fastBudgetMs = process.env["CI"] ? 500 : 150;
    assert.ok(
      elapsedMs < fastBudgetMs,
      `Expected < ${fastBudgetMs}ms fast validation on 2k-bus deck, took ${elapsedMs.toFixed(1)}ms`,
    );

    const syms = getPsseDocumentSymbols(raw2k, uri);
    assert.ok(syms.length > 0, "document symbols should succeed on 2k-bus deck");
    const hover = getPsseHover(raw2k, { line: 3, character: 1 }, uri);
    assert.ok(hover !== undefined, "hover should resolve on 2k-bus deck");
  });
});
