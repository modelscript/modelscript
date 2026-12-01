// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 8B)
 *
 * Implements Phase 8B public Golden I/O verification suites for:
 *   gdsii, gcode, ibis, sbol, nec2
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText` or `fetchCachedBinary`,
 * runs ModelScript's native parser + linter + solver/simulator APIs, and verifies
 * mathematical, physical, and semantic invariants without loosening tolerances
 * or masking real parser/solver bugs.
 */

import fs from "node:fs";
import path from "node:path";

import { gcodeToDae, lintGCode, parseGCode, simulateToolpath } from "@modelscript/gcode";
import {
  lintGdsii,
  lowerGdsiiToGeometry,
  parseGdsii,
  renderGdsiiDieShot,
  simulateGdsiiLithography,
} from "@modelscript/gdsii";
import {
  calculateOutputResistance,
  evaluateBufferCurrent,
  lintIbis,
  parseIbis,
  simulateIbisChannel,
} from "@modelscript/ibis";
import { expandNec2Geometry, lintNec2, parseNec2Deck, solveNec2Deck } from "@modelscript/nec2";
import { lintSbol, parseSbol, solveGeneticCircuit } from "@modelscript/sbol";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE8B_LANGS = ["gdsii", "gcode", "ibis", "sbol", "nec2"] as const;

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_ROOT = path.resolve(REPO_ROOT, ".cache/golden-io");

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

function approxEq(a: number, b: number, tol: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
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

async function fetchCachedBinary(
  relCachePath: string,
  urls: readonly string[],
  force: boolean,
  validator?: (bytes: Uint8Array) => boolean,
): Promise<{ bytes: Uint8Array; cached: boolean; usedUrl: string }> {
  const fullPath = path.resolve(CACHE_ROOT, relCachePath);
  if (!force && fs.existsSync(fullPath)) {
    const buf = new Uint8Array(fs.readFileSync(fullPath));
    if (buf.length > 0 && (!validator || validator(buf))) {
      return { bytes: buf, cached: true, usedUrl: "cache" };
    }
  }

  let lastErr: unknown;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "modelscript-golden-io/1.0" },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (validator && !validator(bytes)) {
        throw new Error(`Downloaded binary payload failed validation for ${relCachePath} (${bytes.length} bytes)`);
      }
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, bytes);
      return { bytes, cached: false, usedUrl: url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function isValidGdsiiBinary(bytes: Uint8Array): boolean {
  // GDSII stream begins with 6-byte HEADER record: length=0x0006, recordType=0x0002
  return bytes.length >= 28 && bytes[0] === 0x00 && bytes[1] === 0x06 && bytes[2] === 0x00 && bytes[3] === 0x02;
}

// ── Suite 8B-1: GDSII (KLayout testdata/gds/alm.gds) ─────────────────────────

async function runGdsiiSuite(_helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/KLayout/klayout/master/testdata/gds/alm.gds",
    "https://github.com/KLayout/klayout/raw/master/testdata/gds/alm.gds",
  ] as const;
  const caseId = "klayout/alm.gds";
  const source = "KLayout/klayout";

  try {
    const res = await fetchCachedBinary("gdsii/alm.gds", urls, force, isValidGdsiiBinary);
    const lib = parseGdsii(res.bytes);
    const diags = lintGdsii(lib);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const geom = lowerGdsiiToGeometry(lib);
    const bb = geom.bboxUm;
    const layerCount = Object.keys(geom.areaByLayerUm2).length;

    const die = renderGdsiiDieShot(lib, { width: 128, height: 128 });
    const litho = simulateGdsiiLithography(lib, { layers: [1], gridSize: 64 });

    const unitsValid =
      approxEq(lib.units.dbUnitInUserUnits, 1e-3, 1e-12) && approxEq(lib.units.dbUnitInMeters, 1e-9, 1e-18);

    const geomValid =
      geom.topStructure === "TOP" &&
      geom.polygons.length === 50 &&
      geom.instanceCount === 1 &&
      layerCount === 4 &&
      approxEq(geom.totalAreaUm2, 6.1975, 1e-4) &&
      approxEq(geom.areaByLayerUm2[1] ?? 0, 2.53, 1e-6) &&
      approxEq(geom.areaByLayerUm2[2] ?? 0, 2.05, 1e-6) &&
      approxEq(geom.areaByLayerUm2[42] ?? 0, 0.7775, 1e-6) &&
      approxEq(geom.areaByLayerUm2[100] ?? 0, 0.84, 1e-6) &&
      bb !== null &&
      approxEq(bb.minX, 0, 1e-9) &&
      approxEq(bb.minY, 0, 1e-9) &&
      approxEq(bb.width, 2.9, 1e-6) &&
      approxEq(bb.height, 10.7, 1e-6);

    const renderAndSimValid =
      die.width === 128 &&
      die.height === 128 &&
      die.rgba.length === 128 * 128 * 4 &&
      litho.gridSize === 64 &&
      Number.isFinite(litho.maxIntensity) &&
      litho.maxIntensity > 0 &&
      Number.isFinite(litho.nils) &&
      litho.nils > 0;

    const pass =
      (lib.parseErrors?.length ?? 0) === 0 &&
      lib.version === 600 &&
      lib.name === "LIB" &&
      lib.structures.length === 1 &&
      lib.structures[0]?.name === "TOP" &&
      diags.length === 0 &&
      errorDiags.length === 0 &&
      unitsValid &&
      geomValid &&
      renderAndSimValid;

    return [
      {
        language: "gdsii",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `${geom.polygons.length} polys, ${layerCount} layers, area=${geom.totalAreaUm2.toFixed(4)}um2`,
        notes: `v${lib.version} LIB=${lib.name}, top=${geom.topStructure}, bbox=${bb?.width.toFixed(2) ?? "?"}x${bb?.height.toFixed(2) ?? "?"}um, lithoMax=${litho.maxIntensity.toFixed(3)}, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          bytes: res.bytes.length,
          version: lib.version,
          structureCount: lib.structures.length,
          polygonCount: geom.polygons.length,
          layerCount,
          instanceCount: geom.instanceCount,
          totalAreaUm2: geom.totalAreaUm2,
          layer1AreaUm2: geom.areaByLayerUm2[1] ?? 0,
          layer2AreaUm2: geom.areaByLayerUm2[2] ?? 0,
          layer42AreaUm2: geom.areaByLayerUm2[42] ?? 0,
          layer100AreaUm2: geom.areaByLayerUm2[100] ?? 0,
          bboxWidthUm: bb?.width ?? Number.NaN,
          bboxHeightUm: bb?.height ?? Number.NaN,
          dieShotPixels: die.width * die.height,
          lithoMaxIntensity: litho.maxIntensity,
          lithoNils: litho.nils,
          lintErrors: errorDiags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("gdsii", caseId, source, t0, err)];
  }
}

// ── Suite 8B-2: G-Code (LinuxCNC nc_files/arcspiral.ngc) ─────────────────────

async function runGCodeSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/LinuxCNC/linuxcnc/master/nc_files/arcspiral.ngc",
    "https://github.com/LinuxCNC/linuxcnc/raw/master/nc_files/arcspiral.ngc",
  ] as const;
  const caseId = "linuxcnc/arcspiral.ngc";
  const source = "LinuxCNC/linuxcnc";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "gcode/arcspiral.ngc", urls, force);
    const prog = parseGCode(res.text, "arcspiral.ngc");
    const diags = lintGCode(prog);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const sim = simulateToolpath(prog);
    const dae = gcodeToDae(prog, { modelName: "arcspiral" });

    const rapidMoves = sim.segments.filter((s) => s.kind === "rapid").length;
    const linearMoves = sim.segments.filter((s) => s.kind === "linear").length;
    const arcCwMoves = sim.segments.filter((s) => s.kind === "arc_cw").length;
    const arcCcwMoves = sim.segments.filter((s) => s.kind === "arc_ccw").length;
    const bb = sim.boundingBox;

    const bboxValid =
      Number.isFinite(bb.minX) &&
      Number.isFinite(bb.maxX) &&
      Number.isFinite(bb.minY) &&
      Number.isFinite(bb.maxY) &&
      Number.isFinite(bb.minZ) &&
      Number.isFinite(bb.maxZ) &&
      bb.maxX > bb.minX &&
      bb.maxY > bb.minY &&
      bb.maxZ > bb.minZ;

    const pass =
      prog.parseErrors.length === 0 &&
      prog.blocks.length === 1008 &&
      diags.length === 0 &&
      errorDiags.length === 0 &&
      sim.unitMode === "G20" &&
      sim.segments.length === 1003 &&
      rapidMoves === 3 &&
      linearMoves === 1 &&
      arcCwMoves === 999 &&
      arcCcwMoves === 0 &&
      approxEq(sim.feedrateMaxMmPerMin, 609.6, 1e-2) &&
      sim.spindleRpmMax === 3400 &&
      approxEq(sim.cuttingLengthMm, 2569.3665, 1e-2) &&
      approxEq(sim.rapidLengthMm, 104.14, 1e-2) &&
      sim.totalCycleTimeSec > 0 &&
      bboxValid &&
      dae.getEqCount() === 7 &&
      dae.getVarCount() >= 16;

    return [
      {
        language: "gcode",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `${sim.segments.length} segs, cut=${sim.cuttingLengthMm.toFixed(1)}mm, Fmax=${sim.feedrateMaxMmPerMin.toFixed(1)}mm/min`,
        notes: `${prog.blocks.length} blocks, G0=${rapidMoves} G1=${linearMoves} G2=${arcCwMoves}, Smax=${sim.spindleRpmMax}rpm, t=${sim.totalCycleTimeSec.toFixed(1)}s, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          blockCount: prog.blocks.length,
          parseErrors: prog.parseErrors.length,
          segmentCount: sim.segments.length,
          rapidMoves,
          linearMoves,
          arcCwMoves,
          arcCcwMoves,
          cuttingLengthMm: sim.cuttingLengthMm,
          rapidLengthMm: sim.rapidLengthMm,
          totalLengthMm: sim.totalLengthMm,
          totalCycleTimeSec: sim.totalCycleTimeSec,
          feedrateMaxMmPerMin: sim.feedrateMaxMmPerMin,
          spindleRpmMax: sim.spindleRpmMax,
          bboxMinXMm: bb.minX,
          bboxMaxXMm: bb.maxX,
          bboxMinYMm: bb.minY,
          bboxMaxYMm: bb.maxY,
          bboxMinZMm: bb.minZ,
          bboxMaxZMm: bb.maxZ,
          daeVars: dae.getVarCount(),
          daeEqs: dae.getEqCount(),
          lintErrors: errorDiags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("gcode", caseId, source, t0, err)];
  }
}

// ── Suite 8B-3: IBIS (russdill/pybis samples/sample1.ibs) ────────────────────

async function runIbisSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/russdill/pybis/master/samples/sample1.ibs",
    "https://github.com/russdill/pybis/raw/master/samples/sample1.ibs",
  ] as const;
  const caseId = "pybis/sample1.ibs";
  const source = "russdill/pybis";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "ibis/sample1.ibs", urls, force);
    const deck = parseIbis(res.text, "sample1.ibs");
    const diags = lintIbis(deck);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const comp = deck.components.get("WXY123");
    const model = deck.models.get("BT2Z50CX");
    if (!comp || !model) {
      throw new Error("Parsed IBIS deck missing expected component 'WXY123' or model 'BT2Z50CX'");
    }

    const rOn = calculateOutputResistance(model);
    const currHigh = evaluateBufferCurrent(model, 2.7, 1);
    const currLow = evaluateBufferCurrent(model, 0.6, 0);
    const channel = simulateIbisChannel(model, { dataRateGbps: 1.0, channelLossDb: 6.0 });

    const tablesPresent =
      (model.pulldown?.length ?? 0) > 10 &&
      (model.pullup?.length ?? 0) > 10 &&
      (model.gndClamp?.length ?? 0) > 10 &&
      (model.risingWaveforms?.length ?? 0) >= 1 &&
      (model.fallingWaveforms?.length ?? 0) >= 1;

    // Strict physical and semantic checks (exposes real @modelscript/ibis bugs if failing):
    // 1. Real IBIS v3.2 [Model Selector] BUSB6AU must resolve without false M8305 errors.
    // 2. Logic HIGH sourcing current out of buffer must be positive (currHigh.iTotal > 0),
    //    consistent with logic LOW sinking current (currLow.iTotal < 0) and ibis-solver.test.ts.
    const solverValid =
      Number.isFinite(rOn.rOnLow) &&
      rOn.rOnLow > 10 &&
      rOn.rOnLow < 150 &&
      Number.isFinite(rOn.rOnHigh) &&
      rOn.rOnHigh > 10 &&
      rOn.rOnHigh < 150 &&
      Number.isFinite(currHigh.iTotal) &&
      currHigh.iTotal > 0 &&
      Number.isFinite(currLow.iTotal) &&
      currLow.iTotal < 0 &&
      Number.isFinite(channel.eyeHeightV) &&
      channel.eyeHeightV > 0 &&
      Number.isFinite(channel.eyeWidthPs) &&
      channel.eyeWidthPs > 0;

    const pass =
      deck.ibisVer === "3.2" &&
      deck.components.size === 1 &&
      comp.pins.size === 231 &&
      deck.models.size === 14 &&
      errorDiags.length === 0 &&
      tablesPresent &&
      solverValid;

    return [
      {
        language: "ibis",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `${comp.pins.size} pins, ${deck.models.size} models, Ron=${rOn.rOnLow.toFixed(1)}/${rOn.rOnHigh.toFixed(1)}Ohm, Ihigh=${(currHigh.iTotal * 1e3).toFixed(2)}mA`,
        notes: `v${deck.ibisVer}, eye=${channel.eyeHeightV.toFixed(3)}V/${channel.eyeWidthPs.toFixed(0)}ps, Ilow=${(currLow.iTotal * 1e3).toFixed(2)}mA, lintErr=${errorDiags.length} (${errorDiags[0]?.message ?? "ok"})`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          componentsCount: deck.components.size,
          pinsCount: comp.pins.size,
          modelsCount: deck.models.size,
          bt2z50cxPulldownRows: model.pulldown?.length ?? 0,
          bt2z50cxPullupRows: model.pullup?.length ?? 0,
          bt2z50cxGndClampRows: model.gndClamp?.length ?? 0,
          rOnLowOhms: rOn.rOnLow,
          rOnHighOhms: rOn.rOnHigh,
          iHighTotalA: currHigh.iTotal,
          iHighPullupA: currHigh.iPullup,
          iLowTotalA: currLow.iTotal,
          iLowPulldownA: currLow.iPulldown,
          eyeHeightV: channel.eyeHeightV,
          eyeWidthPs: channel.eyeWidthPs,
          eyeHeightBer1e12V: channel.eyeHeightBer1e12V,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("ibis", caseId, source, t0, err)];
  }
}

// ── Suite 8B-4: SBOL3 (SynBioDex/SBOLTestSuite toggle_switch.rdf) ───────────

async function runSbolSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/SynBioDex/SBOLTestSuite/master/SBOL3/toggle_switch/toggle_switch.rdf",
    "https://github.com/SynBioDex/SBOLTestSuite/raw/master/SBOL3/toggle_switch/toggle_switch.rdf",
  ] as const;
  const caseId = "SBOLTestSuite/SBOL3/toggle_switch.rdf";
  const source = "SynBioDex/SBOLTestSuite";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "sbol/toggle_switch.rdf", urls, force);
    const doc = parseSbol(res.text, "toggle_switch.rdf");
    const diags = lintSbol(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const sim = solveGeneticCircuit(doc, { duration: 20.0, timeStep: 0.1 });

    let totalSubComponents = 0;
    let emptyInstanceOfCount = 0;
    for (const comp of doc.components) {
      totalSubComponents += comp.subComponents.length;
      for (const sub of comp.subComponents) {
        if (!sub.instanceOf || sub.instanceOf.trim().length === 0) {
          emptyInstanceOfCount++;
        }
      }
    }

    let totalParticipations = 0;
    let emptyParticipantCount = 0;
    for (const inter of doc.interactions) {
      totalParticipations += inter.participants.length;
      for (const part of inter.participants) {
        if (!part.participant || part.participant.trim().length === 0) {
          emptyParticipantCount++;
        }
      }
    }

    const hasEmptySpecies = sim.speciesNames.some((s) => s.trim().length === 0);
    const simFinite =
      sim.stepsCount === 200 &&
      sim.speciesNames.length > 0 &&
      !hasEmptySpecies &&
      Object.values(sim.finalConcentrations).every((v) => Number.isFinite(v) && v >= 0);

    // Strict semantic & linter checks on official SynBioDex SBOL3 toggle_switch.rdf:
    // Exposes real @modelscript/sbol bugs (nested RDF/XML instanceOf/participant not unwrapped,
    // and M9509 duplicate-display-id false positives on component-scoped interactions).
    const pass =
      doc.components.length === 20 &&
      doc.interactions.length === 7 &&
      totalSubComponents > 0 &&
      emptyInstanceOfCount === 0 &&
      totalParticipations > 0 &&
      emptyParticipantCount === 0 &&
      errorDiags.length === 0 &&
      simFinite;

    return [
      {
        language: "sbol",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `${doc.components.length} comps, ${doc.interactions.length} inters, emptyPart=${emptyParticipantCount}, lintErr=${errorDiags.length}`,
        notes: `subComps=${totalSubComponents} (emptyInst=${emptyInstanceOfCount}), parts=${totalParticipations} (empty=${emptyParticipantCount}), simSpecies=${sim.speciesNames.length} (hasEmpty=${hasEmptySpecies}), ${errorDiags[0]?.message ?? "ok"}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          componentsCount: doc.components.length,
          sequencesCount: doc.sequences.length,
          interactionsCount: doc.interactions.length,
          totalSubComponents,
          emptyInstanceOfCount,
          totalParticipations,
          emptyParticipantCount,
          simSpeciesCount: sim.speciesNames.length,
          hasEmptySpecies,
          simStepsCount: sim.stepsCount,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("sbol", caseId, source, t0, err)];
  }
}

// ── Suite 8B-5: NEC-2 (tmolteno/necpp example/example1.nec) ──────────────────

async function runNec2Suite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/tmolteno/necpp/master/example/example1.nec",
    "https://github.com/tmolteno/necpp/raw/master/example/example1.nec",
  ] as const;
  const caseId = "necpp/example1.nec";
  const source = "tmolteno/necpp";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "nec2/example1.nec", urls, force);
    const deck = parseNec2Deck(res.text);
    const diags = lintNec2(deck);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const wires = expandNec2Geometry(deck);
    const totalSegments = wires.reduce((sum, w) => sum + w.segments, 0);

    const solved = solveNec2Deck(deck, {
      z0: 50.0,
      computeFarField: true,
      thetaSamples: 37,
      phiSamples: 16,
    });
    const pt = solved.points[0];
    if (!pt) {
      throw new Error("NEC-2 solver returned zero frequency result points");
    }

    // Physics verification for center-fed 0.5m dipole at 300 MHz with LD series load (10 Ohm, 3 nH, 53 pF):
    // Bare 7-seg dipole ~ 80.8 + j42.4 Ohm; LD load at 300 MHz ~ 10 - j4.36 Ohm -> Z_in ~ 90.8 + j38.0 Ohm,
    // half-wave directivity ~ 2.15 dBi, efficiency < 1 due to 10 Ohm resistor.
    const physicsValid =
      approxEq(pt.frequencyMhz, 300.0, 1e-6) &&
      Number.isFinite(pt.feedpointImpedance.re) &&
      pt.feedpointImpedance.re > 75.0 &&
      pt.feedpointImpedance.re < 105.0 &&
      Number.isFinite(pt.feedpointImpedance.im) &&
      pt.feedpointImpedance.im > 25.0 &&
      pt.feedpointImpedance.im < 55.0 &&
      approxEq(pt.peakDirectivityDbi, 2.15, 0.1) &&
      pt.efficiency > 0.8 &&
      pt.efficiency < 0.95 &&
      pt.peakGainDbi < pt.peakDirectivityDbi &&
      pt.vswr > 1.5 &&
      pt.vswr < 3.0 &&
      pt.returnLossDb > 6.0;

    const pass =
      deck.parseErrors.length === 0 &&
      deck.hasCommentEnd &&
      deck.hasGeometryEnd &&
      deck.hasEnd &&
      diags.length === 0 &&
      errorDiags.length === 0 &&
      wires.length === 1 &&
      totalSegments === 7 &&
      deck.loads.length === 1 &&
      deck.excitations.length === 1 &&
      solved.points.length === 1 &&
      physicsValid;

    return [
      {
        language: "nec2",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Zin=${pt.feedpointImpedance.re.toFixed(2)}+j${pt.feedpointImpedance.im.toFixed(2)}Ohm, D=${pt.peakDirectivityDbi.toFixed(2)}dBi, VSWR=${pt.vswr.toFixed(2)}`,
        notes: `f=${pt.frequencyMhz}MHz, segs=${totalSegments}, G=${pt.peakGainDbi.toFixed(2)}dBi, eff=${(pt.efficiency * 100).toFixed(1)}%, RL=${pt.returnLossDb.toFixed(2)}dB, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          wireCount: wires.length,
          segmentCount: totalSegments,
          loadCount: deck.loads.length,
          excitationCount: deck.excitations.length,
          frequencyMhz: pt.frequencyMhz,
          wavelengthM: pt.wavelengthM,
          zInReOhm: pt.feedpointImpedance.re,
          zInImOhm: pt.feedpointImpedance.im,
          vswr: pt.vswr,
          returnLossDb: pt.returnLossDb,
          inputPowerW: pt.inputPowerW,
          radiatedPowerW: pt.radiatedPowerW,
          efficiency: pt.efficiency,
          peakDirectivityDbi: pt.peakDirectivityDbi,
          peakGainDbi: pt.peakGainDbi,
          lintErrors: errorDiags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("nec2", caseId, source, t0, err)];
  }
}

export function createPhase8BRunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["gdsii", (force) => runGdsiiSuite(helpers, force)],
    ["gcode", (force) => runGCodeSuite(helpers, force)],
    ["ibis", (force) => runIbisSuite(helpers, force)],
    ["sbol", (force) => runSbolSuite(helpers, force)],
    ["nec2", (force) => runNec2Suite(helpers, force)],
  ];
}
