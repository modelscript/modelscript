// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 9A)
 *
 * Implements Phase 9A public Golden I/O verification suites for:
 *   sysml2, esterel, edif, srec, lsdyna
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + linter + solver/simulator APIs, and
 * verifies mathematical, physical, and semantic invariants without
 * loosening tolerances or masking real parser/solver bugs.
 */

import { createWasmParser } from "@modelscript/dsl";
import { flattenEdifNetlist, lintEdif, parseEdif } from "@modelscript/edif";
import { lintEsterel, parseEsterel, simulateEsterelTrace } from "@modelscript/esterel";
import {
  barWaveSpeed,
  computeCflAnalysis,
  lintLsDynaDeck,
  parseLsDynaDeck,
  solveLsDynaExplicit,
} from "@modelscript/lsdyna";
import {
  buildBinaryImage,
  computeCrc32,
  computeSrecChecksum,
  lintSrec,
  parseSrec,
  solveSrecMemory,
} from "@modelscript/srec";
import {
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  loadEmbeddedKerMLStdlib,
  registerSysmlWasmParser,
  verifySysML2EgraphRequirements,
  verifySysML2Requirements,
} from "@modelscript/sysml2";
import { createRequire } from "node:module";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

const require = createRequire(import.meta.url);

export const PHASE9A_LANGS = ["sysml2", "esterel", "edif", "srec", "lsdyna"] as const;

function errorResult(language: string, caseId: string, source: string, t0: number, err: unknown): CaseResult {
  return {
    language,
    caseId,
    source,
    status: "ERROR",
    keyMetric: "-",
    notes: err instanceof Error ? err.message : String(err),
    durationMs: Math.round(performance.now() - t0),
  };
}

function relErr(actual: number, expected: number): number {
  return Math.abs(actual - expected) / Math.max(1e-15, Math.abs(expected));
}

async function fetchCachedTextWithFallback(
  helpers: Phase3Helpers,
  relCachePath: string,
  urls: readonly string[],
  force: boolean,
): Promise<{ text: string; cached: boolean; usedUrl: string }> {
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const res = await helpers.fetchCachedText(relCachePath, url, force);
      return { ...res, usedUrl: url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ── Suite 9A-1: SysML v2 (OMG SysML-v2-Release MassConstraintExample.sysml) ────

async function runSysml2Suite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/Systems-Modeling/SysML-v2-Release/master/sysml/src/examples/Mass%20Roll-up%20Example/MassConstraintExample.sysml",
    "https://cdn.jsdelivr.net/gh/Systems-Modeling/SysML-v2-Release@master/sysml/src/examples/Mass%20Roll-up%20Example/MassConstraintExample.sysml",
  ] as const;
  const caseId = "omg-sysml2/MassConstraintExample.sysml";
  const source = "Systems-Modeling/SysML-v2-Release";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "sysml2/MassConstraintExample.sysml", urls, force);

    const wasmPath = require.resolve("@modelscript/sysml2/parser.wasm");
    const { parser, facade } = await createWasmParser(wasmPath);
    registerSysmlWasmParser(parser as unknown as Parameters<typeof registerSysmlWasmParser>[0]);

    const tree = parser.parse(res.text);
    if (!tree?.rootNode) {
      throw new Error("SysML v2 WASM parser returned null rootNode");
    }

    facade.loadSource?.(res.text);
    const wasmDiags = facade.getDiagnostics(tree.rootPtr, 0, 0, res.text);
    const wasmErrors = wasmDiags.filter((d) => d.severity === 1);

    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
    ws.register(
      "file:///MassConstraintExample.sysml",
      () => tree.rootNode as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
      res.text,
    );
    const cstTree = {
      getText(startOffset: number, endOffset: number): string | null {
        if (startOffset < 0 || endOffset < startOffset || startOffset > res.text.length) return null;
        return res.text.slice(startOffset, Math.min(endOffset, res.text.length));
      },
      getNode(startOffset: number, endOffset: number): unknown | null {
        const root = tree.rootNode as { descendantForIndex?(s: number, e: number): unknown } | null;
        if (!root || typeof root.descendantForIndex !== "function") return null;
        return root.descendantForIndex(startOffset, endOffset);
      },
    };
    const unified = await ws.getIndexAsync();
    const qe = createSysML2QueryEngine(unified, cstTree);
    const db = qe.toQueryDB();

    const expectedDefs = [
      "Engine",
      "Transmission",
      "Vehicle1",
      "Vehicle2",
      "Vehicle3",
      "Vehicle4",
      "Vehicle5",
      "MassConstraint3",
      "MassConstraint4",
      "MassLimit",
    ] as const;
    const allDefsIndexed = expectedDefs.every((name) => db.byName(name).length > 0);

    const vehicle1 = db.byName("Vehicle1")[0];
    const v1Children = vehicle1 ? db.childrenOf(vehicle1.id) : [];
    const mAttr = v1Children.find((c) => c.name === "m");
    const engPart = v1Children.find((c) => c.name === "eng");
    const transPart = v1Children.find((c) => c.name === "trans");

    const mTypeName = (mAttr ? db.query<{ name?: string } | null>("resolvedType", mAttr.id) : null)?.name;
    const engTypeName = (engPart ? db.query<{ name?: string } | null>("resolvedType", engPart.id) : null)?.name;
    const transTypeName = (transPart ? db.query<{ name?: string } | null>("resolvedType", transPart.id) : null)?.name;

    let queryLintErrors = 0;
    const checkedPartDefs = ["Engine", "Transmission", "Vehicle1", "Vehicle2", "Vehicle3", "Vehicle4", "Vehicle5"];
    for (const defName of checkedPartDefs) {
      const sym = db.byName(defName)[0];
      if (!sym) {
        queryLintErrors++;
        continue;
      }
      if (db.query<unknown>("lint__duplicateFeatureName", sym.id) !== null) queryLintErrors++;
      if (db.query<unknown>("lint__circularSpecialization", sym.id) !== null) queryLintErrors++;
      if (db.query<unknown>("lint__emptyDefinition", sym.id) !== null) queryLintErrors++;
    }

    const egraphDiags = verifySysML2EgraphRequirements(res.text);
    const reqPassReport = verifySysML2Requirements([{ name: "MassLimit", constraint: "mass <= maxMass" }], {
      mass: 1800,
      maxMass: 2500,
    });
    const reqFailReport = verifySysML2Requirements([{ name: "MassLimit", constraint: "mass <= maxMass" }], {
      mass: 2600,
      maxMass: 2500,
    });

    const rootHasError = Boolean(tree.rootNode.hasError);

    const pass =
      !rootHasError &&
      wasmDiags.length === 0 &&
      wasmErrors.length === 0 &&
      allDefsIndexed &&
      mTypeName === "MassValue" &&
      engTypeName === "Engine" &&
      transTypeName === "Transmission" &&
      queryLintErrors === 0 &&
      egraphDiags.length === 0 &&
      reqPassReport.allSatisfied &&
      reqPassReport.minMargin === 700 &&
      !reqFailReport.allSatisfied &&
      reqFailReport.minMargin === -100;

    return [
      {
        language: "sysml2",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `symbols=${unified.symbols.size}, wasmDiags=${wasmDiags.length}, types=${mTypeName}/${engTypeName}`,
        notes: `10 defs indexed, KerML ISQ MassValue resolved, queryLintErr=${queryLintErrors}, egraph=${egraphDiags.length}, MassLimit margin=${reqPassReport.minMargin}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          rootHasError,
          wasmDiagnostics: wasmDiags.length,
          wasmErrors: wasmErrors.length,
          indexedSymbols: unified.symbols.size,
          allDefsIndexed,
          mTypeResolved: mTypeName ?? "",
          engTypeResolved: engTypeName ?? "",
          transTypeResolved: transTypeName ?? "",
          queryLintErrors,
          egraphDiagnostics: egraphDiags.length,
          massLimitPassMargin: reqPassReport.minMargin,
          massLimitFailMargin: reqFailReport.minMargin,
        },
      },
    ];
  } catch (err) {
    return [errorResult("sysml2", caseId, source, t0, err)];
  }
}

// ── Suite 9A-2: Esterel (Columbia Esterel Compiler test-counter1.strl) ─────────

async function runEsterelSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const strlUrls = [
    "https://raw.githubusercontent.com/dilawar/cec-esteral/master/tests/test-counter1.strl",
    "https://cdn.jsdelivr.net/gh/dilawar/cec-esteral@master/tests/test-counter1.strl",
  ] as const;
  const tvUrls = [
    "https://raw.githubusercontent.com/dilawar/cec-esteral/master/tests/test-counter1.tv",
    "https://cdn.jsdelivr.net/gh/dilawar/cec-esteral@master/tests/test-counter1.tv",
  ] as const;
  const simoutUrls = [
    "https://raw.githubusercontent.com/dilawar/cec-esteral/master/tests/test-counter1.simout",
    "https://cdn.jsdelivr.net/gh/dilawar/cec-esteral@master/tests/test-counter1.simout",
  ] as const;
  const caseId = "cec/test-counter1.strl";
  const source = "dilawar/cec-esteral";

  try {
    const [strlRes, tvRes, simoutRes] = await Promise.all([
      fetchCachedTextWithFallback(helpers, "esterel/test-counter1.strl", strlUrls, force),
      fetchCachedTextWithFallback(helpers, "esterel/test-counter1.tv", tvUrls, force),
      fetchCachedTextWithFallback(helpers, "esterel/test-counter1.simout", simoutUrls, force),
    ]);

    const prog = parseEsterel(strlRes.text);
    const diags = lintEsterel(prog);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const tvLines = tvRes.text
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const simoutLines = simoutRes.text
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const inputs: string[][] = tvLines.map((line) => (line[0] === "1" ? ["A"] : []));

    const sim1 = simulateEsterelTrace(prog, inputs, { moduleName: "test_counter1" });
    const sim2 = simulateEsterelTrace(prog, inputs, { moduleName: "test_counter1" });

    let goldenMismatches = 0;
    let deterministic = sim1.reactions.length === sim2.reactions.length;
    const comparableTicks = Math.min(inputs.length, simoutLines.length, sim1.reactions.length);

    for (let i = 0; i < comparableTicks; i++) {
      const expectedOutputs: string[] = [];
      const tokens = simoutLines[i]!.split(/\s+/).slice(1);
      for (const tok of tokens) {
        const [sig, val] = tok.split("=");
        if (sig && val === "1") expectedOutputs.push(sig);
      }
      expectedOutputs.sort();

      const actual1 = sim1.reactions[i]!.outputs.slice().sort();
      const actual2 = sim2.reactions[i]!.outputs.slice().sort();
      if (JSON.stringify(actual1) !== JSON.stringify(actual2)) {
        deterministic = false;
      }
      if (JSON.stringify(actual1) !== JSON.stringify(expectedOutputs)) {
        goldenMismatches++;
      }
    }

    let postTermQuiet = true;
    for (let i = comparableTicks; i < sim1.reactions.length; i++) {
      if (sim1.reactions[i]!.outputs.length !== 0) postTermQuiet = false;
      if (JSON.stringify(sim1.reactions[i]!.outputs) !== JSON.stringify(sim2.reactions[i]!.outputs)) {
        deterministic = false;
      }
    }

    const mod = prog.modules[0];
    const terminatedAtExpectedTick = Boolean(sim1.reactions[comparableTicks - 1]?.terminated);
    const pass =
      prog.errors.length === 0 &&
      diags.length === 0 &&
      errorDiags.length === 0 &&
      prog.modules.length === 1 &&
      mod?.name === "test_counter1" &&
      sim1.allConstructive &&
      simoutLines.length === 15 &&
      sim1.reactions.length === 100 &&
      comparableTicks === simoutLines.length &&
      terminatedAtExpectedTick &&
      postTermQuiet &&
      goldenMismatches === 0 &&
      deterministic;

    return [
      {
        language: "esterel",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `ticks=${comparableTicks}/${simoutLines.length}, parityErr=${goldenMismatches}, det=${deterministic}`,
        notes: `module=${mod?.name ?? "?"}, constructive=${sim1.allConstructive}, lint=${diags.length}, B emitted & terminated at tick ${comparableTicks - 1}`,
        durationMs: Math.round(performance.now() - t0),
        cached: strlRes.cached && tvRes.cached && simoutRes.cached,
        metrics: {
          modulesCount: prog.modules.length,
          syntaxErrors: prog.errors.length,
          lintTotal: diags.length,
          lintErrors: errorDiags.length,
          ticksSimulated: sim1.reactions.length,
          goldenTicksCompared: comparableTicks,
          terminatedAtTick: comparableTicks - 1,
          allConstructive: sim1.allConstructive,
          goldenMismatches,
          deterministic,
        },
      },
    ];
  } catch (err) {
    return [errorResult("esterel", caseId, source, t0, err)];
  }
}

// ── Suite 9A-3: EDIF 2.0.0 (Xilinx/RapidWrightDCP test_clock_detection.edif) ──

async function runEdifSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/Xilinx/RapidWrightDCP/master/test_clock_detection.edif",
    "https://cdn.jsdelivr.net/gh/Xilinx/RapidWrightDCP@master/test_clock_detection.edif",
  ] as const;
  const caseId = "rapidwright/test_clock_detection.edif";
  const source = "Xilinx/RapidWrightDCP";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "edif/test_clock_detection.edif", urls, force);
    const doc = parseEdif(res.text);
    const diags = lintEdif(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const flat = flattenEdifNetlist(doc);

    const netNames = new Set(flat.nets.map((n) => n.name));
    let allPortNetsExist = true;
    for (const inst of flat.instances) {
      for (const netName of Object.values(inst.portToNet)) {
        if (!netNames.has(netName)) {
          allPortNetsExist = false;
        }
      }
    }

    const versionOk =
      Array.isArray(doc.edifVersion) &&
      doc.edifVersion.length === 3 &&
      doc.edifVersion[0] === 2 &&
      doc.edifVersion[1] === 0 &&
      doc.edifVersion[2] === 0;
    const topPortNetsCount = flat.nets.filter((n) => n.isTopPort).length;

    const pass =
      versionOk &&
      doc.edifLevel === 0 &&
      doc.syntaxErrors.length === 0 &&
      errorDiags.length === 0 &&
      doc.design?.name === "test_clock_detection" &&
      doc.libraries.length === 2 &&
      flat.topCellName === "test_clock_detection" &&
      flat.topPorts.length === 6 &&
      topPortNetsCount === 6 &&
      flat.instances.length === 32 &&
      flat.nets.length === 79 &&
      allPortNetsExist;

    return [
      {
        language: "edif",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `inst=${flat.instances.length}, nets=${flat.nets.length}, ports=${flat.topPorts.length}, err=${errorDiags.length}`,
        notes: `EDIF 2.0.0 Vivado netlist, libs=${doc.libraries.length}, topPortNets=${topPortNetsCount}, lintWarn=${diags.length - errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          syntaxErrors: doc.syntaxErrors.length,
          lintErrors: errorDiags.length,
          lintWarnings: diags.length - errorDiags.length,
          librariesCount: doc.libraries.length,
          topPortsCount: flat.topPorts.length,
          topPortNetsCount,
          flatInstancesCount: flat.instances.length,
          flatNetsCount: flat.nets.length,
          allPortNetsExist,
        },
      },
    ];
  } catch (err) {
    return [errorResult("edif", caseId, source, t0, err)];
  }
}

// ── Suite 9A-4: Motorola S-Record (eerimoq/bincopy evkbimxrt1050_iled_blinky_sdram.s19) ──

async function runSrecSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/eerimoq/bincopy/master/tests/files/evkbimxrt1050_iled_blinky_sdram.s19",
    "https://cdn.jsdelivr.net/gh/eerimoq/bincopy@master/tests/files/evkbimxrt1050_iled_blinky_sdram.s19",
  ] as const;
  const caseId = "bincopy/evkbimxrt1050_iled_blinky_sdram.s19";
  const source = "eerimoq/bincopy";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "srec/evkbimxrt1050_iled_blinky_sdram.s19", urls, force);
    const parsed = parseSrec(res.text, "evkbimxrt1050_iled_blinky_sdram.s19");
    const diags = lintSrec(parsed);
    const errorDiags = diags.filter((d) => d.severity === "error");

    let checksumMismatches = 0;
    let byteCountMismatches = 0;
    for (const rec of parsed.records) {
      const recomputed = computeSrecChecksum(rec.byteCount, rec.address, rec.addressBytes, rec.data);
      if (recomputed !== rec.checksum || !rec.checksumValid) checksumMismatches++;
      if (!rec.byteCountValid) byteCountMismatches++;
    }

    const solved = solveSrecMemory(parsed);
    const img = buildBinaryImage(parsed, 0xff);
    const recomputedCrc32 = computeCrc32(img.data);

    const expectedBaseAddr = 0x80002000;
    const expectedEndAddr = 0x80006ba8;
    const expectedEntryAddr = 0x80002305;
    const expectedBytes = 19368;
    const expectedCrc32 = 0x47388840;

    const pass =
      parsed.parseErrors.length === 0 &&
      parsed.records.length === 608 &&
      parsed.dataRecordCount === 606 &&
      parsed.declaredRecordCount === 606 &&
      parsed.terminationType === "S7" &&
      parsed.startAddress === expectedEntryAddr &&
      parsed.totalDataBytes === expectedBytes &&
      checksumMismatches === 0 &&
      byteCountMismatches === 0 &&
      errorDiags.length === 0 &&
      solved.regions.length === 1 &&
      solved.overlappingAddresses.length === 0 &&
      solved.minAddress === expectedBaseAddr &&
      solved.maxAddress === expectedEndAddr &&
      solved.addressSpan === expectedBytes &&
      solved.entryPointValid &&
      img.baseAddress === expectedBaseAddr &&
      img.endAddress === expectedEndAddr &&
      img.data.length === expectedBytes &&
      img.crc32 === expectedCrc32 &&
      solved.overallCrc32 === expectedCrc32 &&
      recomputedCrc32 === expectedCrc32;

    return [
      {
        language: "srec",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `recs=${parsed.records.length}, span=0x${solved.addressSpan.toString(16)}, crc32=0x${img.crc32.toString(16)}`,
        notes: `${parsed.dataRecordCount} S3 + S5 count match + S7=0x${(parsed.startAddress ?? 0).toString(16)}, chkErr=${checksumMismatches}, lintErr=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          recordsCount: parsed.records.length,
          dataRecordCount: parsed.dataRecordCount,
          declaredRecordCount: parsed.declaredRecordCount ?? -1,
          totalDataBytes: parsed.totalDataBytes,
          checksumMismatches,
          byteCountMismatches,
          lintErrors: errorDiags.length,
          regionsCount: solved.regions.length,
          minAddressHex: `0x${solved.minAddress.toString(16)}`,
          maxAddressHex: `0x${solved.maxAddress.toString(16)}`,
          addressSpan: solved.addressSpan,
          entryPointValid: solved.entryPointValid,
          crc32Hex: `0x${img.crc32.toString(16)}`,
        },
      },
    ];
  } catch (err) {
    return [errorResult("srec", caseId, source, t0, err)];
  }
}

// ── Suite 9A-5: LS-DYNA (ansys/pydyna frf_plate_damping.k) ────────────────────

async function runLsDynaSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/ansys/pydyna/main/tests/testfiles/standard/nvh/frf_plate_damping.k",
    "https://cdn.jsdelivr.net/gh/ansys/pydyna@main/tests/testfiles/standard/nvh/frf_plate_damping.k",
  ] as const;
  const caseId = "pydyna/frf_plate_damping.k";
  const source = "ansys/pydyna";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "lsdyna/frf_plate_damping.k", urls, force);
    const deck = parseLsDynaDeck(res.text);
    const diags = lintLsDynaDeck(deck);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const mat = deck.materials.get(1);
    const cfl = computeCflAnalysis(deck);
    const expectedWaveSpeed = barWaveSpeed(2.07e11, 7870.0);
    const waveSpeedRelErr = relErr(cfl.maxWaveSpeed, expectedWaveSpeed);
    const dtParityRelErr = relErr(cfl.stableDt, cfl.minDtCritical * cfl.tssfac);

    const sim = solveLsDynaExplicit(deck, {
      maxSteps: 10,
      dt: cfl.stableDt * 0.5,
    });
    const allSamplesFinite =
      sim.samples.length === 11 &&
      sim.samples.every(
        (s) =>
          Number.isFinite(s.time) &&
          Number.isFinite(s.kineticEnergy) &&
          Number.isFinite(s.internalEnergy) &&
          Number.isFinite(s.totalEnergy),
      );

    const pass =
      deck.parseErrors.length === 0 &&
      deck.hasKeywordHeader &&
      deck.hasEndCard &&
      deck.nodes.size === 651 &&
      deck.elements.size === 600 &&
      deck.parts.size === 1 &&
      deck.materials.size === 1 &&
      deck.sections.size === 1 &&
      mat !== undefined &&
      relErr(mat.ro, 7870.0) < 1e-12 &&
      relErr(mat.e, 2.07e11) < 1e-12 &&
      relErr(mat.pr, 0.292) < 1e-12 &&
      errorDiags.length === 0 &&
      cfl.elements.length === 600 &&
      cfl.minDtCritical > 0 &&
      waveSpeedRelErr < 1e-12 &&
      dtParityRelErr < 1e-12 &&
      sim.steps === 10 &&
      allSamplesFinite &&
      sim.maxEnergyDriftRatio <= 1e-6;

    return [
      {
        language: "lsdyna",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `nodes=${deck.nodes.size}, shell=${deck.elements.size}, c=${cfl.maxWaveSpeed.toFixed(1)}m/s`,
        notes: `dt_cr=${helpers.formatSci(cfl.minDtCritical)}s, steps=${sim.steps}, drift=${helpers.formatSci(sim.maxEnergyDriftRatio)}, lintErr=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          nodesCount: deck.nodes.size,
          elementsCount: deck.elements.size,
          partsCount: deck.parts.size,
          materialsCount: deck.materials.size,
          sectionsCount: deck.sections.size,
          parseErrors: deck.parseErrors.length,
          lintErrors: errorDiags.length,
          lintWarnings: diags.length - errorDiags.length,
          maxWaveSpeedMs: cfl.maxWaveSpeed,
          waveSpeedRelErr,
          minDtCriticalS: cfl.minDtCritical,
          stableDtS: cfl.stableDt,
          simSteps: sim.steps,
          maxEnergyDriftRatio: sim.maxEnergyDriftRatio,
        },
      },
    ];
  } catch (err) {
    return [errorResult("lsdyna", caseId, source, t0, err)];
  }
}

export function createPhase9ARunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["sysml2", (force) => runSysml2Suite(helpers, force)],
    ["esterel", (force) => runEsterelSuite(helpers, force)],
    ["edif", (force) => runEdifSuite(helpers, force)],
    ["srec", (force) => runSrecSuite(helpers, force)],
    ["lsdyna", (force) => runLsDynaSuite(helpers, force)],
  ];
}
