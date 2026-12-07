// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeTopologyBridges,
  executeIdv,
  executePythonPsspyScript,
  fmuToPsse,
  indexPsseDocument,
  isLikelyDyrContent,
  isNumericCstToken,
  lintPsse,
  lintPsseWorkspace,
  normalizeConForArchetype,
  parseDyr,
  parseMon,
  parseRaw,
  parseRawToSoa,
  parseSeq,
  parseSub,
  psseLanguage,
  pssePolyglotConfig,
  psseToEmtNetlist,
  psseToModelica,
  psseToP3743Boundaries,
  psseToPscxSchematic,
  PsspySession,
  serializePsseRaw,
  serializePsseSeq,
  verifyDyrRawConsistencyAndMonotonicity,
  verifyN1UnslackedIslandBridges,
  writeRaw,
} from "../src/index.js";

describe("Track 1 Pre-Production Hardening", () => {
  it("resolves bare-0 v33 section 9 as Impedance Correction and section 16 as Switched Shunt, and detects bare-0 v34 SWD vs Xfmr", () => {
    const rawV33Bare0 = `0, 100.0, 33, 0, 0, 60.0
BARE0 V33 TEST
LINE 2
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0, 0.0
2, 'LOAD ', 230.0, 1, 1, 1, 1, 1.0, 0.0
0
2, '1 ', 1, 1, 1, 100.0, 20.0, 0, 0, 0, 0, 1, 1, 0
0
0
1, '1 ', 100.0, 0.0, 200.0, -200.0, 1.0, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
0
1, 2, '1 ', 0.01, 0.05, 0.02, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 0.0
0
0
1, 1, 0.0, 10.0, 'AREA1'
0
0
0
1, 0.90, 1.05, 0.95, 1.01
0
0
0
1, 'ZONE1'
0
0
0
0
2, 1, 0, 1, 1.05, 0.95, 0, 100.0, '', 50.0, 2, 25.0, 2, 25.0
0
Q
`;
    const parsedV33 = parseRaw(rawV33Bare0);
    assert.equal(parsedV33.switchedShunts.length, 1);
    assert.equal(parsedV33.switchedShunts[0]?.i, 2);
    assert.equal(parsedV33.switchedShunts[0]?.binit, 50.0);
    assert.equal(parsedV33.switchedShunts[0]?.n2, 2);
    assert.equal(parsedV33.switchedShunts[0]?.b2, 25.0);
    assert.equal(parsedV33.rawSections?.get("impedanceCorrection")?.length, 1);
    assert.equal(parsedV33.rawSections?.get("zone")?.length, 1);

    // Round-trip through writeRaw & serializePsseRaw preserves unmodeled rawSections and n2/b2 blocks
    const written = writeRaw(parsedV33);
    const reparsed = parseRaw(written);
    assert.equal(reparsed.rawSections?.get("impedanceCorrection")?.length, 1);
    assert.equal(reparsed.rawSections?.get("zone")?.length, 1);
    assert.equal(reparsed.switchedShunts[0]?.n2, 2);
    assert.equal(reparsed.switchedShunts[0]?.b2, 25.0);

    const serialized = serializePsseRaw(parsedV33);
    const reparsedSer = parseRaw(serialized);
    assert.equal(reparsedSer.rawSections?.get("impedanceCorrection")?.length, 1);
    assert.equal(reparsedSer.switchedShunts[0]?.n2, 2);

    // Bare-0 v34/v35 SWD before Transformers without BEGIN comment
    const rawV34Bare0Swd = `0, 100.0, 34, 0, 1, 60.0
BARE0 V34 SWD TEST
LINE 2
1, 'B1', 230.0, 3, 1, 1, 1, 1.0, 0.0
2, 'B2', 230.0, 1, 1, 1, 1, 1.0, 0.0
3, 'B3', 138.0, 1, 1, 1, 1, 1.0, 0.0
0
0
0
1, '1 ', 50.0, 0.0, 100.0, -100.0, 1.0, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
0
1, 2, '1 ', 0.01, 0.05, 0.0, 100.0, 100.0, 100.0, 0, 0, 0, 0, 1, 1, 0.0
0
2, 3, '99', 0.0001, 300.0, 300.0, 300.0, 1, 1, 1, 1, 'BREAKER_99'
0
2, 3, 0, '1 ', 1, 2, 1, 0.0, 0.0, 2, 'XFMR_A', 1, 1, 1.0
0.002, 0.08, 100.0
1.0, 230.0, 0.0, 100.0, 100.0, 100.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 138.0
0
Q
`;
    const parsedSwd = parseRaw(rawV34Bare0Swd);
    assert.equal(parsedSwd.systemSwitchingDevices?.length, 1);
    assert.equal(parsedSwd.systemSwitchingDevices?.[0]?.name, "BREAKER_99");
    assert.equal(parsedSwd.transformers.length, 1);
    assert.equal(parsedSwd.transformers[0]?.cz, 2);
  });

  it("normalizes Fortran D/d exponents, respects v35+ / @! column maps, interleaved DC comments & 3-line DC round-trip", () => {
    assert.equal(isNumericCstToken({ type: "Identifier", text: "1.25D-3" }), true);
    assert.equal(isNumericCstToken({ type: "Identifier", text: "2.5d+2" }), true);

    const rawV35 = `0, 100.0, 35, 0, 1, 60.0
V35 COLUMN AND FORTRAN D TEST
LINE 2
@! I, 'NAME', BASKV, IDE, AREA, ZONE, OWNER, VM, VA, NVHI, NVLO, EVHI, EVLO
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0D0, 0.0d0, 1.1, 0.9, 1.1, 0.9
2, 'LOAD ', 138.0, 1, 1, 1, 1, 1.0, 0.0, 1.1, 0.9, 1.1, 0.9
0 / END OF BUS DATA
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
@! I, 'ID', PG, QG, QT, QB, VS, IREG, NREG, MBASE, ZR, ZX, RT, XT, GTAP, STAT, RMPCT, PT, PB, O1, F1
1, '1 ', 1.0D2, 0.0, 200.0, -200.0, 1.02, 0, 0, 150.0, 0.001, 0.25, 0.0, 0.0, 0.95, 0, 100.0, 200.0, 0.0, 1, 1.0
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
@! I, J, K, 'CKT', CW, CZ, CM, MAG1, MAG2, NMETR, 'NAME', STAT, O1, F1
1, 2, 0, '1 ', 1, 2, 1, 0.0, 0.0, 2, 'V35_XFMR', 1, 1, 1.0
0.002, 0.08, 100.0
@! WINDV1, NOMV1, ANG1, RATE1, RATE2, RATE3, RATE4, RATE5, RATE6, RATE7, RATE8, RATE9, RATE10, RATE11, RATE12, COD1, CONT1, RMA1, RMI1, VMA1, VMI1, NTP1, TAB1, CR1, CX1, CNXA1
1.05, 230.0, 0.0, 100, 110, 120, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 1.12, 0.88, 1.05, 0.95, 33, 0, 0.0, 0.0, 0.0
1.0, 138.0
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
'DC_A', 1, 2.5, 100.0, 500.0, 0.0, 0.0, 0.0
// Interleaved comment inside 3-line Two-Terminal DC
1, 12, 25.0, 15.0, 0.01, 0.05, 230.0, 1.0, 1.0, 1.2, 0.8, 0.01, 1, 0, 0, 0, 0
2, 12, 25.0, 18.0, 0.01, 0.05, 138.0, 1.0, 1.0, 1.2, 0.8, 0.01, 1, 0, 0, 0, 0
0 / END OF TWO-TERMINAL DC DATA
'VSC_A', 1, 1.5, 1, 1.0
// Interleaved comment inside 3-line VSC DC
1, 1, 0.0, 0.0, 1.0, 100.0, 0.0, 0.0, 0.0, 1.0, 50.0, -50.0, 0.0, 1.0, 0.0
2, 2, 500.0, 0.0, 1.0, 100.0, 0.0, 0.0, 0.0, 1.0, 50.0, -50.0, 0.0, 1.0, 0.0
0 / END OF VSC DC DATA
@! I, 'ID', MODSW, ADJM, STAT, VSWHI, VSWLO, SWREM, RMPCT, 'RMIDNT', BINIT, N1, B1
2, 'S1', 1, 0, 1, 1.04, 0.96, 2, 100.0, 'RMT', 30.0, 3, 10.0
0 / END OF SWITCHED SHUNT DATA
Q
`;
    const soa = parseRawToSoa(rawV35);
    assert.equal(soa.nBuses, 2);
    assert.equal(soa.genPg[0], 100);
    assert.equal(soa.genMbase[0], 150);
    assert.equal(soa.genZx[0], 0.25);
    assert.equal(soa.genStat[0], 0, "v35 generator STAT=0 must read col 15 after NREG, not GTAP (0.95 -> 1)");

    const c = parseRaw(rawV35);
    assert.equal(c.transformers[0]?.cod1, 1);
    assert.equal(c.transformers[0]?.cont1, 2);
    assert.equal(c.twoTerminalDc[0]?.ipr, 1);
    assert.equal(c.twoTerminalDc[0]?.ipi, 2);
    assert.equal(c.vscDc[0]?.ibus1, 1);
    assert.equal(c.vscDc[0]?.ibus2, 2);
    assert.equal(c.switchedShunts[0]?.id, "S1");
    assert.equal(c.switchedShunts[0]?.binit, 30.0);

    // 3-line 2T-DC, VSC-DC, and v35 Transformer COD1/CONT1 round-trip cleanly through writeRaw
    const c2 = parseRaw(writeRaw(c));
    assert.equal(c2.transformers[0]?.cod1, 1);
    assert.equal(c2.transformers[0]?.cont1, 2);
    assert.equal(c2.twoTerminalDc[0]?.ipr, 1);
    assert.equal(c2.twoTerminalDc[0]?.ipi, 2);
    assert.equal(c2.vscDc[0]?.ibus1, 1);
    assert.equal(c2.vscDc[0]?.ibus2, 2);
    assert.equal(c2.switchedShunts[0]?.id, "S1");
  });

  it("handles language.ts block comments, standalone DYR slash lines, and companion DYR in simulate_psse_transient", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const __dir = path.dirname(fileURLToPath(import.meta.url));
    const langSrc = fs.readFileSync(path.resolve(__dir, "../src/language.ts"), "utf8");
    // Verify Wave 1 grammar updates (parser.wasm rebuild happens in Wave 2)
    assert.ok(langSrc.includes("BlockComment:"), "language.ts must define BlockComment token");
    assert.ok(langSrc.includes('$["SlashTerminator"]!'), "DyrFile must allow standalone SlashTerminator lines");

    const simAction = psseLanguage.actions?.find((a) => a.id === "simulate_psse_transient");
    assert.ok(simAction);
    const simOut = (await simAction.execute(
      {
        uri: "file:///case/test.raw",
        projectFiles: {
          "file:///case/test.dyr": "1 'GENCLS' 1 3.5 1.5 /\n",
        },
      },
      {
        documentText: `0, 100.0, 33, 0, 1, 60.0 /
TEST CASE
LINE 2
1, 'SLACK', 138.0, 3, 1, 1, 1, 1.0, 0.0 /
2, 'LOAD', 138.0, 1, 1, 1, 1, 1.0, 0.0 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 50.0, 10.0, 0, 0, 0, 0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 50.0, 10.0, 200.0, -200.0, 1.0, 0, 100.0, 0, 0.2, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.05, 0.0, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 0.0 /
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
Q
`,
        stopTime: 0.2,
      },
    )) as { t: number[]; summary: { convergedPowerFlow: boolean } };
    assert.equal(simOut.summary.convergedPowerFlow, true);
    assert.ok(simOut.t.length > 5);
  });

  it("hardens DYR detection, CON/MON/SUB, SEQ 3-winding, wasm-dyr-loader TF, IDV, and psspy", () => {
    // 1. isLikelyDyrContent skips comments/@!, accepts @! IBUS 'MODEL', rejects .raw bus 'GEN1'
    assert.equal(isLikelyDyrContent("/* comment */\n/ comment\n@! IBUS, 'MODEL', ID, H, D\n"), true);
    assert.equal(isLikelyDyrContent("0, 100.0, 33\n1, 'GEN1', 13.8, 2, 1, 1, 1, 1.0, 0.0\n0 /\n"), false);
    assert.equal(isLikelyDyrContent("1, 'GEN1', 13.8, 2, 1, 1, 1, 1.0, 0.0"), false);

    // 2. wasm-dyr-loader archCode=12 reads TF / TF1 instead of E1
    const conArr = normalizeConForArchetype(12, [], { TR: 0.01, KA: 50, TA: 0.02, KF: 0.04, TF1: 0.75, E1: 3.2 });
    assert.equal(conArr[10], 0.75);

    // 3. con-parser MONITOR BRANCH IN SUBSYSTEM comes before generic BRANCH
    const mon = parseMon("MONITOR BRANCH IN SUBSYSTEM 'EAST'\nMONITOR BRANCH 1 TO 2 CKT 1\nEND\n");
    assert.deepEqual(mon.monitoredSubsystems, ["EAST"]);
    assert.equal(mon.monitoredBranches.length, 1);

    // 4. sub-mon-parser keeps quoted names containing '/' intact when stripping trailing comments
    const sub = parseSub("SUBSYSTEM 'SUB/WEST' / comment\nBUS 101\nEND\n");
    assert.ok(sub.subsystems.has("SUB/WEST"));

    // 5. seq-parser preserves 3W k, rg3, xg3, r03, x03 (section 4 after 4 zero-terminators: Gen/Load/Branch/Mutual)
    const seqText = `0, 33 / SEQ
0 /
0 /
0 /
0 /
1, 2, 3, '1 ', 1, 0.01, 0.05, 0.02, 0.08, 0.01, 0.04, 0.03, 0.09, 0.01, 0.03, 0.04, 0.11
0 /
0 /
Q
`;
    const seqParsed = parseSeq(seqText);
    assert.equal(seqParsed.transformers[0]?.k, 3);
    assert.equal(seqParsed.transformers[0]?.r03, 0.04);
    assert.equal(seqParsed.transformers[0]?.x03, 0.11);
    const seqRt = parseSeq(serializePsseSeq(seqParsed));
    assert.equal(seqRt.transformers[0]?.k, 3);
    assert.equal(seqRt.transformers[0]?.x03, 0.11);

    // 6. IDV unknownCommands fails honestly; OPEN/CLOSE works on Xfmr & SWD; SCALE LOAD scales ip/iq/yp/yq
    const baseRaw = parseRaw(`0, 100.0, 34, 0, 1, 60.0 /
IDV TEST
LINE 2
1, 'B1', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
2, 'B2', 138.0, 1, 1, 1, 1, 1.0, 0.0 /
3, 'B3', 138.0, 1, 1, 1, 1, 1.0, 0.0 /
0 /
2, '1 ', 1, 1, 1, 100.0, 20.0, 5.0, 1.0, 2.0, -3.0, 1, 1, 0 /
0 /
0 /
1, '1 ', 100.0, 20.0, 200.0, -200.0, 1.0, 0, 100.0, 0, 0.2, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
0 /
0 /
0 / BEGIN SYSTEM SWITCHING DEVICE DATA
2, 3, '9', 0.0001, 200.0, 200.0, 200.0, 1, 1, 1, 1, 'SW9' /
0 / END OF SYSTEM SWITCHING DEVICE DATA, BEGIN TRANSFORMER DATA
1, 2, 0, '1 ', 1, 2, 1, 0.0, 0.0, 2, 'T1', 1, 1, 1.0 /
0.002, 0.08, 100.0 /
1.0, 230.0, 0.0, 100.0, 100.0, 100.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0, 0, 0 /
1.0, 138.0 /
0 /
0 /
0 /
0 /
0 /
Q
`);
    const badIdv = executeIdv("FROBNICATE, 123\n", undefined, { initialCase: baseRaw });
    assert.equal(badIdv.success, false);
    assert.deepEqual(badIdv.unknownCommands, ["FROBNICATE"]);
    assert.ok(badIdv.warnings.length > 0);

    const goodIdv = executeIdv("OPEN, 1, 2, '1'\nOPEN, 2, 3, '9'\nSCALE, LOAD, 1.5\n", undefined, {
      initialCase: baseRaw,
    });
    assert.equal(goodIdv.success, true);
    assert.equal(baseRaw.transformers[0]?.stat, 0);
    assert.equal(baseRaw.systemSwitchingDevices?.[0]?.stat, 0);
    assert.equal(baseRaw.loads[0]?.ip, 7.5);
    assert.equal(baseRaw.loads[0]?.iq, 1.5);
    assert.equal(baseRaw.loads[0]?.yp, 3.0);
    assert.equal(baseRaw.loads[0]?.yq, -4.5);

    // 7. psspy balanced parens, restricted variable substitution, incremental psspy.run
    const sess = executePythonPsspyScript(
      `
run = 999
tpause = 0.25
psspy.case('test.raw')
psspy.dyre_new([1,1,1,1], 'test.dyr')
psspy.strt([0,0], 'dyn.out')
psspy.busdat(1, 'PU(1)')
psspy.run(0, tpause)
psspy.dist_bus_fault(2, 1, 0.0, [0.0, -500.0])
psspy.run(0, 0.40)
psspy.dist_clear_fault(1)
psspy.run(0, 0.80)
`,
      {
        "test.raw": writeRaw({
          ...baseRaw,
          transformers: [{ ...baseRaw.transformers[0]!, stat: 1 }],
          systemSwitchingDevices: [{ ...baseRaw.systemSwitchingDevices![0]!, stat: 1 }],
        }),
        "test.dyr": "1 'GENCLS' 1 4.0 1.0 /\n",
      },
    );
    assert.ok(sess.lastTransient);
    assert.ok(sess.lastTransient.t[sess.lastTransient.t.length - 1]! >= 0.79);
    // Regression: calling run() again with earlier time does not reset currentSimTime back to 0
    const lenBefore = sess.lastTransient.t.length;
    sess.run(0, 0.2);
    assert.equal(sess.lastTransient.t.length, lenBefore);
    assert.ok(sess instanceof PsspySession);
  });

  it("fixes assembly/dyr-kernel.ts continuation heuristic so ICON + quoted CKT never prematurely splits an open record", async () => {
    const asc = await import("assemblyscript/asc");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const __dir = path.dirname(fileURLToPath(import.meta.url));
    const assemblyDir = path.resolve(__dir, "../assembly");
    const stderr = asc.createMemoryStream();
    let wasmBytes: Uint8Array | undefined;
    const { error } = await asc.main(
      ["--baseDir", assemblyDir, "dyr-kernel.ts", "-o", "dyr-kernel.wasm", "--exportRuntime"],
      {
        stderr,
        readFile: (name: string) => {
          const p = path.resolve(assemblyDir, name);
          return fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : null;
        },
        writeFile: (name: string, contents: Uint8Array | string) => {
          if (name === "dyr-kernel.wasm" && contents instanceof Uint8Array) wasmBytes = contents;
        },
        listFiles: (dir: string) => {
          const p = path.resolve(assemblyDir, dir);
          return fs.existsSync(p) ? fs.readdirSync(p) : [];
        },
      },
    );
    assert.equal(error ?? null, null, `dyr-kernel.ts must compile cleanly with AssemblyScript: ${stderr.toString()}`);
    assert.ok(wasmBytes && wasmBytes.byteLength > 0);
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        abort: () => {
          throw new Error("dyr-kernel abort");
        },
      },
    });
    const exp = instance.exports as Record<string, CallableFunction> & { memory: WebAssembly.Memory };
    // Open slash-terminated multi-line DYR record where line 2 starts with ICON `2` + quoted `'1'` (CKT)
    const dyrSample = `101 'GENCLS' 1
2 '1' 3.5 1.2 /
`;
    const enc = new TextEncoder().encode(dyrSample);
    const ptr = exp.dyr_allocInput(enc.byteLength) as number;
    new Uint8Array(exp.memory.buffer, ptr, enc.byteLength).set(enc);
    const rc = exp.dyr_parse(enc.byteLength) as number;
    assert.equal(rc, 1, `Expected 1 multi-line DYR record (not split on '2 ''1'''), got ${rc}`);
    const rowOffPtr = exp.dyr_getParamRowOffPtr() as number;
    const offsets = new Int32Array(exp.memory.buffer, rowOffPtr, 2);
    assert.equal(offsets[1]! - offsets[0]!, 4, "All 4 parameters (1, 2, 3.5, 1.2) belong to the single record");
  });

  it("caps indexPsseDocument on 2500-bus RAW, caches workspace parses, attributes multi-DYR URIs, and cleans P8011/P8012/P8015 lints", () => {
    // 1. indexPsseDocument skips parseRaw on .con/.dyr/.sav and uses fast SoA capped <= 2000 on 2500-bus RAW
    const emitted: Array<{ ruleName?: string; children?: unknown[]; metadata?: Record<string, unknown> }> = [];
    const mkCtx = (uri: string, text: string) => ({
      uri,
      text,
      emitSymbol: (s: { ruleName?: string; children?: unknown[]; metadata?: Record<string, unknown> }) =>
        emitted.push(s),
      setParsedModel: () => {},
      getParsedModel: () => undefined,
      findCompanionUri: () => undefined,
      listDocumentUris: () => [],
    });
    indexPsseDocument(mkCtx("file:///case/test.con", "CONTINGENCY C1\nEND\n") as never);
    assert.equal(emitted[0]?.ruleName, "psse_con_file");

    emitted.length = 0;
    const bigRawLines = ["0, 100.0, 33, 0, 0, 60.0 /", "BIG 2500", "LINE 2"];
    for (let i = 1; i <= 2500; i++) {
      bigRawLines.push(`${i}, 'B${i}', 138.0, ${i === 1 ? 3 : 1}, 1, 1, 1, 1.0, 0.0 /`);
    }
    bigRawLines.push("0 /", "Q");
    indexPsseDocument(mkCtx("file:///case/big.raw", bigRawLines.join("\n")) as never);
    assert.equal(emitted[0]?.metadata?.nBuses, 2500);
    assert.equal(emitted[0]?.metadata?.indexedTruncated, true);
    assert.ok((emitted[0]?.children?.length ?? 0) <= 2000);

    // 2. Standalone DYR (no buses) and STAT=0 offline generator do NOT trigger false P8012 binding errors
    const standaloneDyr = parseDyr("1 'GENROU' 1 6.0 0.05 0.6 0.05 4.0 1.0 1.8 1.7 0.3 0.5 0.2 0.1 /\n");
    const emptyRaw = parseRaw("0, 100.0, 33, 0, 0, 60.0 /\nEMPTY\nCASE\n0 /\nQ\n");
    assert.equal(
      verifyDyrRawConsistencyAndMonotonicity(emptyRaw, standaloneDyr).filter((d) => d.code === "P8012").length,
      0,
    );

    const offlineGenRaw = parseRaw(`0, 100.0, 33, 0, 0, 60.0 /
OFFLINE GEN TEST
CASE
1, 'B1', 138.0, 3, 1, 1, 1, 1.0, 0.0 /
0 /
0 /
0 /
1, '1 ', 0.0, 0.0, 100.0, -100.0, 1.0, 0, 100.0, 0, 0.2, 0, 0, 1, 0, 100.0, 100.0, 0.0 /
0 /
0 /
0 /
Q
`);
    assert.equal(
      verifyDyrRawConsistencyAndMonotonicity(offlineGenRaw, standaloneDyr).filter((d) => d.code === "P8012").length,
      0,
    );

    // 3. P8011 includes 3W tf.k and HVDC links (HVDC link 1->3 closes loop with branch 2-3, eliminating bridges)
    const raw3wRadial = parseRaw(`0, 100.0, 33, 0, 0, 60.0 /
3W BRIDGE TEST
CASE
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
2, 'SEC  ', 138.0, 1, 1, 1, 1, 1.0, 0.0 /
3, 'TERT ', 13.8, 1, 1, 1, 1, 1.0, 0.0 /
0 /
0 /
0 /
1, '1 ', 50.0, 0.0, 100.0, -100.0, 1.0, 0, 100.0, 0, 0.2, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
0 /
2, 3, '1 ', 0.01, 0.05, 0.0, 100.0, 100.0, 100.0, 0, 0, 0, 0, 1, 1, 0.0 /
0 /
1, 2, 3, '1 ', 1, 2, 1, 0.0, 0.0, 2, 'TX3', 1, 1, 1.0 /
0.001, 0.05, 100.0, 0.001, 0.05, 100.0, 0.001, 0.05, 100.0, 1.0, 0.0 /
1.0, 230.0, 0.0, 100, 100, 100, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0, 0, 0 /
1.0, 138.0, 0.0, 100, 100, 100 /
1.0, 13.8, 0.0, 50, 50, 50 /
0 /
0 /
'DC1', 1, 2.5, 100.0, 500.0, 0.0, 0.0, 0.0 /
1, 12, 25, 15, 0.01, 0.05, 230, 1, 1, 1.2, 0.8, 0.01, 1, 0, 0, 0, 0 /
3, 12, 25, 18, 0.01, 0.05, 13.8, 1, 1, 1.2, 0.8, 0.01, 1, 0, 0, 0, 0 /
0 /
0 /
0 /
Q
`);
    // 1-star-2-3-DC1-1 forms a loop so HVDC link eliminates bridge to {2,3}
    assert.equal(verifyN1UnslackedIslandBridges(raw3wRadial).length, 0);
    assert.equal(analyzeTopologyBridges(raw3wRadial).unslackedBridges.length, 0);

    // 4. Deduplication: lintPsse deduplicates P3004/P5005 vs P8012 and P8015 vs P8001
    const dupCase = parseRaw(`0, 100.0, 33, 0, 0, 60.0 /
DEDUP TEST
CASE
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
0 /
0 /
0 /
1, '1 ', 50.0, 0.0, 100.0, -100.0, 1.0, 0, 100.0, 0, 0.2, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
0 /
0 /
0 /
0 /
0 /
0 /
0 /
Q
`);
    dupCase.dyr = parseDyr(
      `1 'GENROU' 1 0.5 1.0 0.5 0.1 0.0 1.5 1.0 1.2 0.8 0.3 0.25 0.1 /\n1 'FRQTPAT' 1 60.2 59.8 0.1 0.1 /\n`,
    );
    const formalDiags = lintPsse(dupCase, { tier: "formal" });
    assert.ok(formalDiags.some((d) => d.code === "P3004"));
    assert.ok(formalDiags.some((d) => d.code === "P5005"));
    assert.equal(formalDiags.filter((d) => d.code === "P8012").length, 0);
    assert.ok(formalDiags.some((d) => d.code === "P8001"));
    assert.equal(formalDiags.filter((d) => d.code === "P8015").length, 0);

    // 5. Multi-DYR workspace attribution + default tier: "fast"
    const wsDiags = lintPsseWorkspace(
      new Map([
        ["file:///w/base.raw", writeRaw(dupCase)],
        ["file:///w/area1.dyr", "1 'GENCLS' 1 4.0 1.0 /\n"],
        ["file:///w/area2.dyr", "999 'GENCLS' 1 4.0 1.0 /\n"],
      ]),
      "file:///w/base.raw",
    );
    const p8012OrP5010 = wsDiags.filter((d) => d.code === "P8012" || d.code === "P5010");
    assert.ok(p8012OrP5010.length > 0);
    for (const d of p8012OrP5010) {
      assert.equal(d.uri, "file:///w/area2.dyr", `Expected bus 999 diagnostic to attribute to area2.dyr, got ${d.uri}`);
    }
  });

  it("fixes PSCAD schematic/EMT, Modelica, FMU, IEEE P3743 projections, and TGG rules", () => {
    const raw = parseRaw(`0, 100.0, 33, 0, 1, 60.0 /
PROJECTION CASE
LINE 2
1, 'GEN_BUS', 20.0, 3, 1, 1, 1, 1.02, 0.0
2, 'HV_BUS', 230.0, 1, 1, 1, 1, 1.01, -2.0
3, 'LOAD_BUS', 230.0, 1, 1, 1, 1, 0.99, -5.0
4, 'TERT_BUS', 13.8, 1, 1, 1, 1, 1.00, -3.0
0 / END OF BUS DATA
3, 'A-1', 1, 1, 1, 120.0, 30.0, 0, 0, 0, 0, 1, 1, 0
0 / END OF LOAD DATA
3, 'F1', 1, 5.0, 25.0
0 / END OF FIXED SHUNT DATA
1, '1 ', 120.0, 30.0, 300.0, -200.0, 1.02, 0, 150.0, 0.01, 0.20, 0, 0, 1, 1, 100.0, 250.0, 0.0
0 / END OF GENERATOR DATA
2, -3, 'C-1', 0.005, 0.05, 0.02, 300.0, 350.0, 400.0, 0, 0, 0, 0, 1, 1, 40.0
0 / END OF BRANCH DATA
1, 2, 4, 'T1', 1, 2, 1, 0.0, 0.0, 2, 'GSU_3W', 1, 1, 1.0
0.002, 0.08, 100.0, 0.003, 0.12, 100.0, 0.002, 0.10, 100.0, 1.0, 0.0
1.05, 20.0, 0.0, 300, 300, 300, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0, 0, 0
1.0, 230.0, 0.0, 300, 300, 300
1.0, 13.8, -30.0, 100, 100, 100
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
3, 1, 0, 1, 1.05, 0.95, 3, 100.0, '', 20.0, 2, 10.0
0 / END OF SWITCHED SHUNT DATA
Q
`);
    raw.dyr = parseDyr(
      "1 'GENSAL' 1 5.0 0.04 0.06 3.5 1.0 1.6 1.1 0.35 0.22 0.15 /\n1 'SEXS' 1 0.1 10.0 100.0 0.05 -4.0 4.0 /\n",
    );
    raw.seq = parseSeq(`0, 33 /
1, '1 ', 0.001, 0.20, 0.001, 0.20, 0.005, 0.10, 0.0, 0.0 /
0 /
0 /
2, 3, 'C-1', 0.02, 0.10, 0.0, 0.0, 0.0, 0.0, 0.0 /
0 /
0 /
0 /
0 /
Q
`);

    // 1. PSCAD EMT + Schematic XML
    const { pscxXml, netlist } = psseToPscxSchematic(raw, { dyrCase: raw.dyr, autoSelectBergeron: false });
    assert.ok(!pscxXml.includes("master:pi_section"), "Must never emit unmodeled master:pi_section");
    assert.ok(pscxXml.includes("master:tline"));
    assert.ok(pscxXml.includes(`<param name="model" value="pi" />`));
    assert.ok(pscxXml.includes(`vbase="230"`));
    assert.ok(pscxXml.includes(`master:fixed_load`));
    assert.ok(pscxXml.includes(`<param name="PO"`));
    assert.ok(pscxXml.includes(`<param name="Connection"`));
    assert.ok(pscxXml.includes(`<param name="V"`));
    assert.ok(netlist.buses.has("STAR_1_2_4_T1"), "3W transformer must create delta-to-star internal star bus");
    assert.ok(netlist.loads.some((l) => l.fromBus === "3" && l.id.startsWith("SWSHUNT_")));
    const gensal = netlist.dynamicModels?.find((d) => d.psseModelName === "GENSAL");
    const sexs = netlist.dynamicModels?.find((d) => d.psseModelName === "SEXS");
    assert.equal(gensal?.params["H"], 3.5);
    assert.equal(sexs?.params["Vrmin"], -4.0);
    assert.equal(sexs?.params["Vrmax"], 4.0);
    assert.ok((sexs?.params["Vrmin"] ?? 0) < (sexs?.params["Vrmax"] ?? 0));

    // Switched shunt must NOT double-count sw.binit + sw.n1 * sw.b1
    const emtOnly = psseToEmtNetlist(raw);
    const swCap = emtOnly.loads.find((l) => l.id.startsWith("SWSHUNT_"));
    const expectedC = 20.0 / (2 * Math.PI * 60.0 * 230.0 * 230.0);
    assert.ok(swCap && Math.abs(swCap.capacitanceF - expectedC) / expectedC < 1e-3);

    // 2. Modelica projection
    const mo = psseToModelica(raw);
    assert.ok(mo.includes("_star;"), "Modelica must emit 3W star-point T-equivalent pin");
    assert.ok(!mo.includes("bus_-3"), "Modelica must use Math.abs(br.j)");
    assert.ok(mo.includes("_R(") && mo.includes("_L("), "Generators must include zr+j*zx impedance");
    assert.ok(mo.includes("_G("), "Fixed shunts must include sh.gl conductance");
    assert.ok(!mo.includes("A-1"), "Modelica identifiers must be sanitized");

    // 3. FMU to PSS/E: includes NI=0 in USRMDL & classifies input variables
    const fmuRes = fmuToPsse({
      modelName: "ExciterFmu",
      variables: [
        { name: "Kp", causality: "parameter", type: "Real", valueReference: 1, start: 25.0 },
        { name: "Vt_err", causality: "input", type: "Real", valueReference: 2 },
        { name: "Efd", causality: "output", type: "Real", valueReference: 3 },
      ],
    });
    assert.ok(fmuRes.dyrRecord.includes("'USRMDL' '1' 'EXCITERFMU' 1 1 0 1 0 1"));
    assert.equal(fmuRes.totalInputs, 1);
    assert.equal(fmuRes.inputMap[0]?.name, "Vt_err");

    // 4. IEEE P3743 boundaries
    const p3743 = psseToP3743Boundaries(raw, [3]);
    assert.equal(p3743[0]?.busId, "3");
    assert.ok((p3743[0]?.z0Ohm.r ?? 0) > 0);

    // 5. TGG rules include psse <-> pscad correspondences
    const ruleNames = pssePolyglotConfig.rules.map((r) => r.name);
    assert.ok(ruleNames.includes("PsseCaseToPscadProject"));
    assert.ok(ruleNames.includes("PsseDyrRecordToPscadComponent"));
    assert.ok(ruleNames.includes("PssePortToPscadPort"));
  });

  it("parses RAW files whose title lines contain unmatched apostrophes without multi-line string swallowing", () => {
    const rawWithApostrophe = `0, 100.00, 32, 0, 1, 60.00 / PSS(R)E 32 RAW
MODIFIED KUNDUR'S TWO-AREA TEST SYSTEM
SECOND TITLE LINE WITH "UNMATCHED DOUBLE QUOTE
     1,'1           ',  20.0000,3,   1,   1,   1,1.00000,  32.6732
     2,'2           ',  20.0000,2,   1,   1,   1,1.00000,  21.6548
 0 /End of Bus data, Begin Load data
     2,'1 ',1,   1,   1,  100.000,    20.000,     0.000,     0.000,     0.000,     0.000,   1,1
 0 /End of Load data, Begin Fixed shunt data
 0 /End of Fixed shunt data, Begin Generator data
     1,'1 ',   105.000,    20.000,   600.000,     0.000,1.00000,     0,   900.000, 0.0, 0.25, 0.0, 0.0,1.0,1, 100.0, 900.0, 0.0, 1, 1.0
 0 /End of Generator data, Begin Branch data
     1,     2,'1 ', 0.005, 0.05, 0.02, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0,1,1, 0.0, 1,1.0
 0 /End of Branch data
Q
`;
    const parsed = parseRaw(rawWithApostrophe);
    assert.equal(parsed.buses.size, 2);
    assert.equal(parsed.loads.length, 1);
    assert.equal(parsed.generators.length, 1);
    assert.equal(parsed.branches.length, 1);
  });
});
