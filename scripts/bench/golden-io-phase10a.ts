// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 10A)
 *
 * Implements Phase 10A public Golden I/O verification suites for:
 *   jedec, datcom, hec-hms, apt
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + linter + solver/simulator APIs, and
 * verifies mathematical, physical, and semantic invariants without
 * loosening tolerances or masking real parser/solver/linter bugs.
 */

import { aptToDae, lintApt, lowerAptToCad, parseAptProgram, solveAptToClData } from "@modelscript/apt";
import { lintDatcom, parseDatcomDeck, solveDatcomCase } from "@modelscript/datcom";
import {
  computeCumulativeRunoff,
  computePotentialRetention,
  lintHmsBasin,
  lowerHmsToDae,
  parseHmsBasin,
  routeMuskingum,
  simulateSubbasinRunoff,
} from "@modelscript/hec-hms";
import {
  computeJedecFuseChecksum,
  computeJedecTransmissionChecksum,
  evaluateOutputEquation,
  extractJedecEquations,
  lintJedec,
  parseJedec,
  simulateJedecVectors,
} from "@modelscript/jedec";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE10A_LANGS = ["jedec", "datcom", "hec-hms", "apt"] as const;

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

// ── Suite 10A-1: JEDEC (Amiga 600 GAL16V8D Address Decoder Fuse Map) ─────────

async function runJedecSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/fdivitto/Amiga600GALFirmware/master/addr_decoder.jed",
    "https://cdn.jsdelivr.net/gh/fdivitto/Amiga600GALFirmware@master/addr_decoder.jed",
  ] as const;
  const caseId = "amiga600/addr_decoder.jed";
  const source = "fdivitto/Amiga600GALFirmware";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "jedec/addr_decoder.jed", urls, force);

    const doc = parseJedec(res.text, "addr_decoder.jed");
    const diags = lintJedec(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const independentFuseChecksum = computeJedecFuseChecksum(doc.fuses);
    const independentTxChecksum = computeJedecTransmissionChecksum(res.text);
    const extraction = extractJedecEquations(doc);
    const sim = simulateJedecVectors(doc);

    // Pin 19 (SPARE_CS, Amiga 0xD80000): active when A23=1,A22=1,A21=0,A20=1,A19=1,A18=0,A17=0,A16=0 (pins 1..8)
    const pin19Eq = extraction.equations.find((e) => e.pin === 19);
    const addrMatchPins = new Map<number, boolean>([
      [1, true], // A23
      [2, true], // A22
      [3, false], // A21
      [4, true], // A20
      [5, true], // A19
      [6, false], // A18
      [7, false], // A17
      [8, false], // A16
    ]);
    const addrMismatchPins = new Map<number, boolean>([
      [1, false],
      [2, true],
      [3, false],
      [4, true],
      [5, true],
      [6, false],
      [7, false],
      [8, false],
    ]);
    const evalMatch = pin19Eq ? evaluateOutputEquation(pin19Eq, addrMatchPins) : "Z";
    const evalMismatch = pin19Eq ? evaluateOutputEquation(pin19Eq, addrMismatchPins) : "Z";

    const pass =
      doc.syntaxIssues.length === 0 &&
      doc.hasStx &&
      doc.hasEtx &&
      doc.deviceName === "GAL16V8" &&
      doc.pinCount === 20 &&
      doc.fuseCount === 2194 &&
      doc.fuses.length === 2194 &&
      doc.defaultFuseState === 0 &&
      doc.declaredFuseChecksum === 0x1999 &&
      doc.computedFuseChecksum === 0x1999 &&
      independentFuseChecksum === 0x1999 &&
      doc.declaredTransmissionChecksum === 0xa790 &&
      doc.computedTransmissionChecksum === 0xa790 &&
      independentTxChecksum === 0xa790 &&
      errorDiags.length === 0 &&
      extraction.equations.length === 8 &&
      extraction.utilization.totalFuses === 2194 &&
      extraction.utilization.intactFuses === 2011 &&
      extraction.utilization.blownFuses === 183 &&
      extraction.utilization.usedProductTerms === 5 &&
      extraction.utilization.activeOutputs === 5 &&
      sim.totalVectors === 0 &&
      sim.passRate === 1.0 &&
      (pin19Eq?.activeTerms.length ?? 0) === 1 &&
      evalMatch === "L" &&
      evalMismatch === "H";

    return [
      {
        language: "jedec",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `device=${doc.deviceName}, QF=${doc.fuseCount}, C=${doc.computedFuseChecksum.toString(16).toUpperCase()}, Tx=${(doc.computedTransmissionChecksum ?? 0).toString(16).toUpperCase()}`,
        notes: `QP=${doc.pinCount}, intact=${extraction.utilization.intactFuses}/${extraction.utilization.totalFuses}, activeOutputs=${extraction.utilization.activeOutputs}, lintErr=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          deviceName: doc.deviceName,
          pinCount: doc.pinCount ?? 0,
          fuseCount: doc.fuseCount ?? 0,
          declaredFuseChecksumHex: doc.declaredFuseChecksum?.toString(16).toUpperCase() ?? "",
          computedFuseChecksumHex: doc.computedFuseChecksum.toString(16).toUpperCase(),
          declaredTxChecksumHex: doc.declaredTransmissionChecksum?.toString(16).toUpperCase() ?? "",
          computedTxChecksumHex: doc.computedTransmissionChecksum?.toString(16).toUpperCase() ?? "",
          syntaxIssues: doc.syntaxIssues.length,
          lintErrors: errorDiags.length,
          intactFuses: extraction.utilization.intactFuses,
          blownFuses: extraction.utilization.blownFuses,
          usedProductTerms: extraction.utilization.usedProductTerms,
          activeOutputs: extraction.utilization.activeOutputs,
          pin19MatchEval: evalMatch,
          pin19MismatchEval: evalMismatch,
        },
      },
    ];
  } catch (err) {
    return [errorResult("jedec", caseId, source, t0, err)];
  }
}

// ── Suite 10A-2: Digital DATCOM (USAF Approximate VISTA F-16D Deck) ──────────

async function runDatcomSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/arktools/aircraft-datcom/master/data/for005.dat",
    "https://cdn.jsdelivr.net/gh/arktools/aircraft-datcom@master/data/for005.dat",
  ] as const;
  const caseId = "datcom/vista-f16d-for005.dat";
  const source = "arktools/aircraft-datcom";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "datcom/for005.dat", urls, force);

    const deck = parseDatcomDeck(res.text);
    const diags = lintDatcom(deck);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const c0 = deck.cases[0];
    const sol = c0 ? solveDatcomCase(c0) : undefined;
    const allPolarFinite =
      sol !== undefined &&
      sol.polar.every(
        (p) => Number.isFinite(p.alphaDeg) && Number.isFinite(p.CL) && Number.isFinite(p.CD) && Number.isFinite(p.Cm),
      );

    // Strict verification of real USAF DATCOM input deck semantics:
    // - Case metadata (DIM IN, DERIV DEG), $FLTCON (NMACH=1, MACH=0.1, NALPHA=13, ALPHA(1)=...),
    //   $OPTINS (SREF=43200, CBARR=135.84, BLREF=360), $WGPLNF, $HTPLNF, $VTPLNF, $BODY,
    //   3 NACA cards (including NACA-W-6-64A204 A=0.8), 0 lint errors, 13-point polar.
    const alphaCount = c0?.fltcon?.ALSCHD?.length ?? 0;
    const wingNaca = c0?.nacaCards.find((n) => n.surface === "W");

    const pass =
      deck.parseErrors.length === 0 &&
      deck.cases.length === 1 &&
      c0 !== undefined &&
      c0.caseId === "APPROXIMATE VISTA F-16D" &&
      c0.dim === "IN" &&
      c0.deriv === "DEG" &&
      c0.fltcon?.NMACH === 1 &&
      c0.fltcon?.MACH?.[0] === 0.1 &&
      c0.fltcon?.NALPHA === 13 &&
      alphaCount === 13 &&
      c0.optins?.SREF === 43200 &&
      c0.optins?.CBARR === 135.84 &&
      c0.optins?.BLREF === 360 &&
      c0.wgplnf !== undefined &&
      c0.htplnf !== undefined &&
      c0.vtplnf !== undefined &&
      c0.body?.NX === 5 &&
      c0.nacaCards.length === 3 &&
      wingNaca?.series === 6 &&
      errorDiags.length === 0 &&
      sol !== undefined &&
      sol.polar.length === 13 &&
      allPolarFinite &&
      Number.isFinite(sol.CLalphaPerRad) &&
      sol.CLalphaPerRad > 0 &&
      relErr(sol.aspectRatio, (360 * 360) / 43200) < 1e-3;

    return [
      {
        language: "datcom",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `cases=${deck.cases.length}, alphaParsed=${alphaCount}/${c0?.fltcon?.NALPHA ?? 0}, polarPts=${sol?.polar.length ?? 0}, CL_a=${sol ? sol.CLalphaPerRad.toFixed(3) : "-"}`,
        notes: `parseErr=${deck.parseErrors.length}, lintErr=${errorDiags.length} (${errorDiags.map((d) => d.id).join(",") || "none"}), wingNacaSeries=${wingNaca?.series ?? "-"}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          casesCount: deck.cases.length,
          parseErrors: deck.parseErrors.length,
          lintErrors: errorDiags.length,
          lintWarnings: diags.filter((d) => d.severity === "warning").length,
          nalphaDeclared: c0?.fltcon?.NALPHA ?? 0,
          alphasParsed: alphaCount,
          polarLength: sol?.polar.length ?? 0,
          wingNacaSeries: wingNaca?.series ?? 0,
          mach: sol?.mach ?? 0,
          aspectRatio: sol?.aspectRatio ?? 0,
          CLalphaPerRad: sol?.CLalphaPerRad ?? 0,
          CD0: sol?.CD0 ?? 0,
        },
      },
    ];
  } catch (err) {
    return [errorResult("datcom", caseId, source, t0, err)];
  }
}

// ── Suite 10A-3: HEC-HMS (Kelani Basin_1.basin USACE HEC-HMS 4.1 Model) ───────

async function runHecHmsSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/CUrW-SL/hec-hms/master/model-template/Basin_1.basin",
    "https://cdn.jsdelivr.net/gh/CUrW-SL/hec-hms@master/model-template/Basin_1.basin",
  ] as const;
  const caseId = "curw-sl/Basin_1.basin";
  const source = "CUrW-SL/hec-hms";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "hec-hms/Basin_1.basin", urls, force);

    const basin = parseHmsBasin(res.text);
    const diags = lintHmsBasin(basin);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const upper = basin.subbasins.get("Upper");
    const lower = basin.subbasins.get("Lower");
    const reach = basin.reaches.get("Hanwella to Sea");
    const junction = basin.junctions.get("Hanwella");
    const sink = basin.sinks.get("Sea");

    // Hydrology solver checks (SCS-CN analytical + subbasin runoff + Muskingum attenuation + DAE)
    const sMetric75 = computePotentialRetention(75, "Metric");
    const q100Cn75 = computeCumulativeRunoff(100, 75, undefined, "Metric");
    const expectedS = 25400 / 75 - 254;
    const expectedIa = 0.2 * expectedS;
    const expectedQ = Math.pow(100 - expectedIa, 2) / (100 - expectedIa + expectedS);

    const hydroUpper = upper
      ? simulateSubbasinRunoff(upper, {
          precipitationTotal: 100,
          durationHours: 24,
          timeStepHours: 0.25,
          unitSystem: basin.unitSystem,
        })
      : [];
    const peakUpper = hydroUpper.length > 0 ? Math.max(...hydroUpper.map((p) => p.flow)) : 0;
    const routedUpper = hydroUpper.length > 1 ? routeMuskingum(hydroUpper, { kHours: 2.0, x: 0.2, subreaches: 2 }) : [];
    const peakRouted = routedUpper.length > 0 ? Math.max(...routedUpper.map((p) => p.flow)) : 0;
    const allFlowsFinite =
      hydroUpper.every((p) => Number.isFinite(p.timeHours) && Number.isFinite(p.flow) && p.flow >= 0) &&
      routedUpper.every((p) => Number.isFinite(p.timeHours) && Number.isFinite(p.flow) && p.flow >= 0);

    const dae = lowerHmsToDae(basin);

    // Strict check of real HEC-HMS 4.1 .basin attributes present in Basin_1.basin:
    // Subbasin Upper declares LossRate: Soil Moisture Account, Percent Impervious Area: 40.0,
    // Transform: Clark, Time of Concentration: 18, Storage Coefficient: 65.
    const pass =
      basin.name === "Basin 1" &&
      basin.unitSystem === "Metric" &&
      basin.subbasins.size === 2 &&
      basin.reaches.size === 1 &&
      basin.junctions.size === 1 &&
      basin.sinks.size === 1 &&
      upper !== undefined &&
      upper.area === 1740 &&
      upper.downstream === "Hanwella" &&
      upper.transformMethod === "Clark" &&
      upper.baseflowMethod === "Recession" &&
      upper.lossMethod === "Soil Moisture Account" &&
      upper.imperviousPercent === 40 &&
      upper.timeOfConcentrationHours === 18 &&
      upper.storageCoefficientHours === 65 &&
      lower !== undefined &&
      lower.area === 540 &&
      lower.downstream === "Sea" &&
      reach !== undefined &&
      reach.downstream === "Sea" &&
      reach.routingMethod === "Lag" &&
      junction !== undefined &&
      junction.downstream === "Hanwella to Sea" &&
      sink !== undefined &&
      errorDiags.length === 0 &&
      relErr(sMetric75, expectedS) < 1e-12 &&
      relErr(q100Cn75, expectedQ) < 1e-12 &&
      hydroUpper.length > 0 &&
      allFlowsFinite &&
      peakUpper > 0 &&
      peakRouted > 0 &&
      peakRouted < peakUpper &&
      dae.varCount === 7 &&
      dae.eqCount === 4;

    return [
      {
        language: "hec-hms",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `subbasins=${basin.subbasins.size}, Tc=${upper?.timeOfConcentrationHours ?? "-"}, R=${upper?.storageCoefficientHours ?? "-"}, peakQ=${peakUpper.toFixed(1)}->${peakRouted.toFixed(1)}`,
        notes: `lossMethod=${upper?.lossMethod ?? "undefined"}, imp%=${upper?.imperviousPercent ?? "undefined"}, lintErr=${errorDiags.length}, dae=${dae.varCount}v/${dae.eqCount}e`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          subbasins: basin.subbasins.size,
          reaches: basin.reaches.size,
          junctions: basin.junctions.size,
          sinks: basin.sinks.size,
          lintErrors: errorDiags.length,
          upperAreaKm2: upper?.area ?? 0,
          upperLossMethod: upper?.lossMethod ?? "",
          upperImperviousPct: upper?.imperviousPercent ?? -1,
          upperTcHr: upper?.timeOfConcentrationHours ?? -1,
          upperClarkRHr: upper?.storageCoefficientHours ?? -1,
          peakUpperM3s: peakUpper,
          peakRoutedM3s: peakRouted,
          daeVars: dae.varCount,
          daeEqs: dae.eqCount,
        },
      },
    ];
  } catch (err) {
    return [errorResult("hec-hms", caseId, source, t0, err)];
  }
}

// ── Suite 10A-4: APT (APT360 Square Profile Part Program) ─────────────────────

async function runAptSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/smooker/aptos-apt360/master/examples/square.apt",
    "https://cdn.jsdelivr.net/gh/smooker/aptos-apt360@master/examples/square.apt",
  ] as const;
  const caseId = "apt360/square.apt";
  const source = "smooker/aptos-apt360";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "apt/square.apt", urls, force);

    const prog = parseAptProgram(res.text);
    const diags = lintApt(res.text);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const clData = solveAptToClData(prog);
    const cad = lowerAptToCad(clData);
    const dae = aptToDae(res.text);

    const boundsSpanX = cad.bounds.max[0] - cad.bounds.min[0];
    const boundsSpanY = cad.bounds.max[1] - cad.bounds.min[1];
    const boundsFinite =
      Number.isFinite(boundsSpanX) &&
      Number.isFinite(boundsSpanY) &&
      cad.bounds.min.every(Number.isFinite) &&
      cad.bounds.max.every(Number.isFinite);

    const pass =
      prog.parseErrors.length === 0 &&
      prog.partno === "a square profile" &&
      prog.hasFini &&
      prog.geometries.size >= 10 &&
      errorDiags.length === 0 &&
      clData.errors.length === 0 &&
      clData.totalCuttingLength > 0 &&
      Number.isFinite(clData.totalCuttingLength) &&
      Number.isFinite(clData.totalRapidLength) &&
      boundsFinite &&
      boundsSpanX > 0 &&
      boundsSpanY > 0 &&
      cad.sweptSegmentCount > 0 &&
      dae.eqCount > 0;

    return [
      {
        language: "apt",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `parseErr=${prog.parseErrors.length}, lintErr=${errorDiags.length}, clErr=${clData.errors.length}, cutLen=${clData.totalCuttingLength.toFixed(2)}`,
        notes: `geoms=${prog.geometries.size}, stmts=${prog.statements.length}, clRecs=${clData.records.length}, sweptSegs=${cad.sweptSegmentCount}, firstErr=${prog.parseErrors[0]?.message ?? clData.errors[0]?.message ?? "none"}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          parseErrors: prog.parseErrors.length,
          lintErrors: errorDiags.length,
          clErrors: clData.errors.length,
          geometries: prog.geometries.size,
          statements: prog.statements.length,
          clRecords: clData.records.length,
          totalCuttingLength: clData.totalCuttingLength,
          totalRapidLength: clData.totalRapidLength,
          sweptSegmentCount: cad.sweptSegmentCount,
          daeEqCount: dae.eqCount,
        },
      },
    ];
  } catch (err) {
    return [errorResult("apt", caseId, source, t0, err)];
  }
}

export function createPhase10ARunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["jedec", (force) => runJedecSuite(helpers, force)],
    ["datcom", (force) => runDatcomSuite(helpers, force)],
    ["hec-hms", (force) => runHecHmsSuite(helpers, force)],
    ["apt", (force) => runAptSuite(helpers, force)],
  ];
}
