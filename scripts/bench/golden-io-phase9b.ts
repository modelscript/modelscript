// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 9B)
 *
 * Implements Phase 9B public Golden I/O verification suites for:
 *   apdl, plot3d, hec-ras, optical, nmtran
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText` or `fetchCachedBinary`,
 * runs ModelScript's native parser + linter + solver/simulator APIs, and verifies
 * mathematical, physical, and semantic invariants without loosening tolerances
 * or masking real parser/solver bugs.
 */

import fs from "node:fs";
import path from "node:path";

import { apdlToDae, expandApdlMacros, lintApdl, parseApdl, solveApdlStatic } from "@modelscript/apdl";
import {
  computeNormalDepth,
  lintHecRas,
  lowerHecRasToDae,
  parseFlow,
  parseGeometry,
  solveWaterSurfaceProfile,
} from "@modelscript/hec-ras";
import { lintNmtran, lowerNmtranToDae, parseNmtran, solveNmtranPkPd } from "@modelscript/nmtran";
import { lintOpticalTopology, lintSorDocument, parseOpenRoadmTopology, parseSor } from "@modelscript/optical";
import { computeGridMetrics, lintPlot3dGrid, parsePlot3dGridAscii, plot3dToDae } from "@modelscript/plot3d";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE9B_LANGS = ["apdl", "plot3d", "hec-ras", "optical", "nmtran"] as const;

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

function isValidSorRev2Binary(bytes: Uint8Array): boolean {
  // Telcordia SR-4731 Rev 2.0 begins with null-terminated "Map\0"
  return bytes.length >= 16 && bytes[0] === 0x4d && bytes[1] === 0x61 && bytes[2] === 0x70 && bytes[3] === 0x00;
}

// ── Suite 9B-1: APDL (Ansys PyMAPDL Verification Manual VM1) ─────────────────

async function runApdlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/ansys/pymapdl/main/src/ansys/mapdl/core/examples/verif/vm1.dat",
  ] as const;
  const caseId = "pymapdl-verif/vm1.dat";
  const source = "ansys/pymapdl";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "apdl/vm1.dat", urls, force);
    const deck = parseApdl(res.text);
    const diags = lintApdl(res.text);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const model = expandApdlMacros(deck);

    let converged = false;
    let maxDisp = Number.NaN;
    let r1Abs = Number.NaN;
    let r4Abs = Number.NaN;
    let solveError = "";
    try {
      const sol = solveApdlStatic(model);
      converged = sol.converged;
      maxDisp = sol.maxDisplacement;
      r1Abs = Math.abs(sol.reactions.get(1)?.fy ?? Number.NaN);
      r4Abs = Math.abs(sol.reactions.get(4)?.fy ?? Number.NaN);
    } catch (err) {
      solveError = err instanceof Error ? err.message : String(err);
    }

    const dae = apdlToDae(model);
    const daeVars = dae.getVarCount();
    const daeEqs = dae.getEqCount();

    // VM1 (Timoshenko Part 1, p.26 Prob.10): 4 nodes (y=0,4,7,10), 3 LINK180 bars (EGEN,3,1,1),
    // fixed at nodes 1 & 4 (D,1,ALL,,,4,3), FY=-500 at node 2, FY=-1000 at node 3.
    // Exact analytical reactions: |R_node4| = 900.0 lb, |R_node1| = 600.0 lb.
    const r4Err = Math.abs(r4Abs - 900.0);
    const r1Err = Math.abs(r1Abs - 600.0);

    const pass =
      deck.syntaxErrors.length === 0 &&
      errorDiags.length === 0 &&
      model.nodes.size === 4 &&
      model.elements.size === 3 &&
      model.constraints.length >= 2 &&
      converged &&
      approxEq(r4Abs, 900.0, 1e-3) &&
      approxEq(r1Abs, 600.0, 1e-3) &&
      daeVars > 0 &&
      daeEqs > 0;

    const rootCauseNotes: string[] = [];
    if (deck.syntaxErrors.length > 0) {
      rootCauseNotes.push(`syntaxErr=${deck.syntaxErrors.length} (C***/format lines)`);
    }
    if (model.elements.size !== 3) {
      rootCauseNotes.push(`elems=${model.elements.size}/3 (EGEN ignored)`);
    }
    if (model.constraints.length < 2) {
      rootCauseNotes.push(`bcs=${model.constraints.length}/2 (D NEND/NINC ignored)`);
    }
    if (solveError) {
      rootCauseNotes.push(`solveErr=${solveError}`);
    }

    return [
      {
        language: "apdl",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `elems=${model.elements.size}/3 bcs=${model.constraints.length}/2 R4=${Number.isFinite(r4Abs) ? r4Abs.toFixed(1) : "NaN"} (ref=900)`,
        notes: `${model.nodes.size} nodes, R1=${Number.isFinite(r1Abs) ? r1Abs.toFixed(1) : "NaN"} (ref=600), lintErr=${errorDiags.length}, DAE=${daeVars}x${daeEqs}${rootCauseNotes.length > 0 ? "; " + rootCauseNotes.join(", ") : ""}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          syntaxErrors: deck.syntaxErrors.length,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
          nodesCount: model.nodes.size,
          elementsCount: model.elements.size,
          constraintsCount: model.constraints.length,
          forcesCount: model.forces.length,
          converged,
          maxDisplacement: maxDisp,
          reactionNode1FyAbs: r1Abs,
          reactionNode4FyAbs: r4Abs,
          reactionNode1Err: r1Err,
          reactionNode4Err: r4Err,
          daeVars,
          daeEqs,
        },
      },
    ];
  } catch (err) {
    return [errorResult("apdl", caseId, source, t0, err)];
  }
}

// ── Suite 9B-2: Plot3D (NASA Plot3D_utilities cross_plane_pair.p3d) ──────────

async function runPlot3dSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/nasa/Plot3D_utilities/main/tests/data/cross_plane_pair.p3d",
  ] as const;
  const caseId = "Plot3D_utilities/cross_plane_pair.p3d";
  const source = "nasa/Plot3D_utilities";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "plot3d/cross_plane_pair.p3d", urls, force);
    const grid = parsePlot3dGridAscii(res.text);
    const diags = lintPlot3dGrid(grid);
    const errorDiags = diags.filter((d) => d.severity === "error");

    let allDimsMatch =
      grid.blocks.length === 2 &&
      grid.blocks[0]?.ni === 25 &&
      grid.blocks[0]?.nj === 409 &&
      grid.blocks[0]?.nk === 13 &&
      grid.blocks[1]?.ni === 409 &&
      grid.blocks[1]?.nj === 13 &&
      grid.blocks[1]?.nk === 25;

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    let allFinite = true;
    let totalNodes = 0;

    for (const block of grid.blocks) {
      const expectedNodes = block.ni * block.nj * block.nk;
      totalNodes += expectedNodes;
      if (block.x.length !== expectedNodes || block.y.length !== expectedNodes || block.z.length !== expectedNodes) {
        allDimsMatch = false;
        allFinite = false;
        continue;
      }
      for (let i = 0; i < expectedNodes; i++) {
        const x = block.x[i]!;
        const y = block.y[i]!;
        const z = block.z[i]!;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          allFinite = false;
          break;
        }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }

    const dx = maxX - minX;
    const dy = maxY - minY;
    const dz = maxZ - minZ;
    const bboxValid =
      allFinite && Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz) && dx > 0 && dy > 0 && dz > 0;

    const metrics = computeGridMetrics(grid);
    const expectedCells = 24 * 408 * 12 + 408 * 12 * 24;
    const dae = plot3dToDae(grid);
    const daeVars = dae.getVarCount();
    const daeEqs = dae.getEqCount();

    const pass =
      grid.format === "ascii" &&
      grid.dimension === "3d" &&
      grid.multiBlock &&
      allDimsMatch &&
      allFinite &&
      bboxValid &&
      errorDiags.length === 0 &&
      diags.length === 0 &&
      metrics.totalCellCount === expectedCells &&
      metrics.invertedCellCount === 0 &&
      Number.isFinite(metrics.minJacobian) &&
      metrics.minJacobian > 0 &&
      Number.isFinite(metrics.totalVolume) &&
      metrics.totalVolume > 0 &&
      daeVars > 0 &&
      daeEqs > 0;

    const dimsLabel = grid.blocks.map((b) => `${b.ni}x${b.nj}x${b.nk}`).join("+");
    return [
      {
        language: "plot3d",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `blocks=${dimsLabel} vol=${helpers.formatSci(metrics.totalVolume)} inv=${metrics.invertedCellCount}`,
        notes: `${totalNodes} nodes, ${metrics.totalCellCount} cells, bbox=[${dx.toFixed(4)}x${dy.toFixed(4)}x${dz.toFixed(4)}], minJ=${helpers.formatSci(metrics.minJacobian)}, DAE=${daeVars}x${daeEqs}, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          blocksCount: grid.blocks.length,
          totalNodes,
          totalCellCount: metrics.totalCellCount,
          invertedCellCount: metrics.invertedCellCount,
          totalVolume: metrics.totalVolume,
          minJacobian: metrics.minJacobian,
          bboxDx: dx,
          bboxDy: dy,
          bboxDz: dz,
          daeVars,
          daeEqs,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("plot3d", caseId, source, t0, err)];
  }
}

// ── Suite 9B-3: HEC-RAS (USACE 1D Steady Flow Ch.4 EX1.g01 + EX1.F01) ───────

async function runHecRasSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const geomUrls = [
    "https://raw.githubusercontent.com/mikebannis/rascontrol/master/tests/models/507/1D%20Steady%20Flow%20Hydraulics/Chapter%204%20Example%20Data/EX1.g01",
  ] as const;
  const flowUrls = [
    "https://raw.githubusercontent.com/mikebannis/rascontrol/master/tests/models/507/1D%20Steady%20Flow%20Hydraulics/Chapter%204%20Example%20Data/EX1.F01",
  ] as const;
  const caseId = "usace-ch4/EX1.g01+EX1.F01";
  const source = "USACE HEC-RAS (mikebannis/rascontrol)";

  try {
    const [geomRes, flowRes] = await Promise.all([
      fetchCachedTextWithFallback(helpers, "hec-ras/EX1.g01", geomUrls, force),
      fetchCachedTextWithFallback(helpers, "hec-ras/EX1.F01", flowUrls, force),
    ]);

    const geom = parseGeometry(geomRes.text);
    const flow = parseFlow(flowRes.text);
    const diags = lintHecRas(geom, flow);
    const errorDiags = diags.filter((d) => d.severity === "error");

    // Count actual USACE cross-section headers in the source file (`Type RM Length L Ch R = 1 ,...`)
    const rawXsHeaders = geomRes.text
      .split(/\r?\n/)
      .filter((l) => /^Type RM Length L Ch R\s*=\s*1\b/.test(l.trim())).length;

    let solvedCount = 0;
    let normalDepthValid = false;
    let subcriticalValid = false;
    let daeVars = 0;
    let daeEqs = 0;

    if (geom.crossSections.length > 0) {
      const dsCs = geom.crossSections[geom.crossSections.length - 1]!;
      const minElev = Math.min(...dsCs.stationElevations.map((p) => p.elevation));
      const normalStage = computeNormalDepth(dsCs, 600.0, 0.0004);
      normalDepthValid = Number.isFinite(normalStage) && normalStage > minElev;

      const profile = solveWaterSurfaceProfile(geom, {
        discharge: 600.0,
        frictionSlope: 0.0004,
      });
      solvedCount = profile.length;
      subcriticalValid =
        profile.length === geom.crossSections.length &&
        profile.every(
          (r) => Number.isFinite(r.waterSurfaceElevation) && Number.isFinite(r.froudeNumber) && r.froudeNumber < 1.0,
        );

      const dae = lowerHecRasToDae(geom, flow);
      daeVars = dae.getVarCount();
      daeEqs = dae.getEqCount();
    }

    const pass =
      geom.reaches.length === 3 &&
      rawXsHeaders > 0 &&
      geom.crossSections.length === rawXsHeaders &&
      flow.boundaryConditions.length > 0 &&
      errorDiags.length === 0 &&
      normalDepthValid &&
      subcriticalValid &&
      daeVars > 0 &&
      daeEqs > 0;

    const failureReason =
      geom.crossSections.length === 0
        ? `parseGeometry missed all ${rawXsHeaders} USACE XS (expects 'Type RM CEM CS='/'Station Elevation Data=' instead of 'Type RM Length L Ch R ='/'#Sta/Elev='); parseFlow missed BCs (expects 'Boundary for River Reach & Node=' instead of 'Boundary for River Rch & Prof#=')`
        : `solved=${solvedCount}/${geom.crossSections.length}, lintErr=${errorDiags.length}`;

    return [
      {
        language: "hec-ras",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `reaches=${geom.reaches.length}/3 xs=${geom.crossSections.length}/${rawXsHeaders} BCs=${flow.boundaryConditions.length}`,
        notes: pass
          ? `${geom.crossSections.length} XS, solved=${solvedCount}, DAE=${daeVars}x${daeEqs}, lint=${diags.length}`
          : failureReason,
        durationMs: Math.round(performance.now() - t0),
        cached: geomRes.cached && flowRes.cached,
        metrics: {
          reachesCount: geom.reaches.length,
          expectedCrossSections: rawXsHeaders,
          parsedCrossSections: geom.crossSections.length,
          parsedFlowBcs: flow.boundaryConditions.length,
          solvedProfiles: solvedCount,
          lintErrors: errorDiags.length,
          daeVars,
          daeEqs,
        },
      },
    ];
  } catch (err) {
    return [errorResult("hec-ras", caseId, source, t0, err)];
  }
}

// ── Suite 9B-4: Optical (Telcordia .sor OTDR + TIP GNPy JSON) ────────────────

async function runOpticalSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const sorUrls = ["https://raw.githubusercontent.com/sid5432/pyOTDR/master/data/sample1310_lowDR.sor"] as const;
  const gnpyUrls = [
    "https://raw.githubusercontent.com/Telecominfraproject/oopt-gnpy/master/gnpy/example-data/edfa_example_network.json",
  ] as const;
  const caseId = "pyOTDR/sample1310_lowDR.sor+gnpy";
  const source = "sid5432/pyOTDR + Telecominfraproject/oopt-gnpy";

  try {
    const [sorRes, gnpyRes] = await Promise.all([
      fetchCachedBinary("optical/sample1310_lowDR.sor", sorUrls, force, isValidSorRev2Binary),
      fetchCachedTextWithFallback(helpers, "optical/edfa_example_network.json", gnpyUrls, force),
    ]);

    // 1. Telcordia SR-4731 Rev 2.0 OTDR binary trace (.sor)
    let sorParsed = false;
    let sorPoints = 0;
    let sorLengthM = Number.NaN;
    let sorError = "";
    let sorLintErrors = 0;
    try {
      const sor = parseSor(sorRes.bytes);
      const sorDiags = lintSorDocument(sor);
      sorLintErrors = sorDiags.filter((d) => d.severity === "error").length;
      sorPoints = sor.dataPoints.numPoints;
      sorLengthM = sor.fiberLengthMeters();
      sorParsed =
        sor.version === "2.0" &&
        sorPoints === 15736 &&
        Number.isFinite(sorLengthM) &&
        sorLengthM > 1000 &&
        sorLintErrors === 0;
    } catch (err) {
      sorError = err instanceof Error ? err.message : String(err);
    }

    // 2. TIP GNPy optical network JSON (note: @modelscript/optical targets Telcordia .sor + OpenROADM/GNPy, not Zemax .zmx)
    let gnpyNodes = 0;
    let gnpySpans = 0;
    let gnpyLintErrors = 0;
    let gnpyError = "";
    try {
      const topo = parseOpenRoadmTopology(gnpyRes.text);
      const topoDiags = lintOpticalTopology(topo);
      gnpyNodes = topo.nodes.size;
      gnpySpans = topo.spans.size;
      gnpyLintErrors = topoDiags.filter((d) => d.severity === "error").length;
    } catch (err) {
      gnpyError = err instanceof Error ? err.message : String(err);
    }

    const gnpyValid = gnpyNodes > 0 && gnpySpans > 0 && gnpyLintErrors === 0 && !gnpyError;
    const pass = sorParsed && gnpyValid;

    const failures: string[] = [];
    if (!sorParsed) {
      failures.push(
        `parseSor(SR-4731 Rev2.0) threw '${sorError}' (sor-parser loops i<numBlocks instead of numBlocks-1)`,
      );
    }
    if (!gnpyValid) {
      failures.push(
        `parseOpenRoadmTopology(GNPy) parsed nodes=${gnpyNodes} spans=${gnpySpans} (ignores uid/connections/Fiber elements)`,
      );
    }

    return [
      {
        language: "optical",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `sorPts=${sorPoints}/15736 gnpyNodes=${gnpyNodes} gnpySpans=${gnpySpans}`,
        notes: pass
          ? `SOR Rev2.0 ${sorPoints} pts (${sorLengthM.toFixed(1)} m), GNPy ${gnpyNodes} nodes/${gnpySpans} spans`
          : failures.join("; "),
        durationMs: Math.round(performance.now() - t0),
        cached: sorRes.cached && gnpyRes.cached,
        metrics: {
          sorParsed,
          sorPoints,
          sorLengthMeters: sorLengthM,
          sorLintErrors,
          gnpyNodes,
          gnpySpans,
          gnpyLintErrors,
        },
      },
    ];
  } catch (err) {
    return [errorResult("optical", caseId, source, t0, err)];
  }
}

// ── Suite 9B-5: NM-TRAN (NONMEM Bauer 2021 Warfarin ADVAN2 TRANS2) ──────────

async function runNmtranSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/nlmixr2/nonmem2rx/main/inst/mods/bauer_2021_cptpsp_design_tutorial/example1/warfarin.ctl",
  ] as const;
  const caseId = "nonmem2rx/warfarin.ctl";
  const source = "nlmixr2/nonmem2rx";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "nmtran/warfarin.ctl", urls, force);
    const doc = parseNmtran(res.text, "warfarin.ctl");
    const diags = lintNmtran(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const duration = 24.0;
    const timeStep = 0.05;
    const sim = solveNmtranPkPd(doc, { duration, timeStep });
    const dae = lowerNmtranToDae(doc);

    // Exact analytical 1-compartment oral Bateman equation for warfarin.ctl parameters:
    // CL = 0.15 L/h, V = 8.0 L, KA = 1.0 /h, F1 = 1.0, default bolus Dose = 100 mg at t = 0
    const dose = 100.0;
    const cl = 0.15;
    const v = 8.0;
    const ka = 1.0;
    const ke = cl / v; // 0.01875 /h
    const exactTmax = Math.log(ka / ke) / (ka - ke);
    const exactCmax = (dose / v) * (ka / (ka - ke)) * (Math.exp(-ke * exactTmax) - Math.exp(-ka * exactTmax));
    const exactAucInf = dose / cl;

    const clErr = Math.abs(sim.metrics.clearance - cl);
    const vErr = Math.abs(sim.metrics.centralVolume - v);
    const tMaxErr = Math.abs(sim.metrics.tMax - exactTmax);
    const cMaxRelErr = Math.abs(sim.metrics.cMax - exactCmax) / exactCmax;
    const aucInfRelErr = Math.abs(sim.metrics.auc0ToInf - exactAucInf) / exactAucInf;

    const allFiniteNonNeg =
      sim.trajectory.length >= Math.round(duration / timeStep) &&
      sim.trajectory.every((pt) => Number.isFinite(pt.centralConcentration) && pt.centralConcentration >= -1e-12);

    const cs = doc.controlStream;
    const pass =
      cs.hasProblemRecord &&
      cs.problem === "WARFARIN" &&
      cs.subroutines.advan === "ADVAN2" &&
      cs.subroutines.trans === "TRANS2" &&
      cs.thetas.length === 3 &&
      cs.omegas.length === 3 &&
      cs.sigmas.length === 2 &&
      errorDiags.length === 0 &&
      diags.length === 0 &&
      sim.compartmentCount === 2 &&
      allFiniteNonNeg &&
      clErr < 1e-12 &&
      vErr < 1e-12 &&
      tMaxErr <= timeStep + 1e-9 &&
      cMaxRelErr < 1e-4 &&
      aucInfRelErr < 1e-4 &&
      dae.varCount > 0 &&
      dae.varCount === dae.eqCount;

    return [
      {
        language: "nmtran",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Cmax=${sim.metrics.cMax.toFixed(4)} (ref=${exactCmax.toFixed(4)}) AUCinf=${sim.metrics.auc0ToInf.toFixed(2)}`,
        notes: `${cs.subroutines.advan}/${cs.subroutines.trans}, 2 cmt, Tmax=${sim.metrics.tMax.toFixed(2)}h (ref=${exactTmax.toFixed(2)}h), cMaxRelErr=${helpers.formatSci(cMaxRelErr)}, DAE=${dae.varCount}x${dae.eqCount}, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          thetasCount: cs.thetas.length,
          omegasCount: cs.omegas.length,
          sigmasCount: cs.sigmas.length,
          compartmentCount: sim.compartmentCount,
          clearance: sim.metrics.clearance,
          centralVolume: sim.metrics.centralVolume,
          cMax: sim.metrics.cMax,
          exactCmax,
          cMaxRelErr,
          tMax: sim.metrics.tMax,
          exactTmax,
          auc0ToInf: sim.metrics.auc0ToInf,
          exactAucInf,
          aucInfRelErr,
          daeVars: dae.varCount,
          daeEqs: dae.eqCount,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("nmtran", caseId, source, t0, err)];
  }
}

export function createPhase9BRunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["apdl", (force) => runApdlSuite(helpers, force)],
    ["plot3d", (force) => runPlot3dSuite(helpers, force)],
    ["hec-ras", (force) => runHecRasSuite(helpers, force)],
    ["optical", (force) => runOpticalSuite(helpers, force)],
    ["nmtran", (force) => runNmtranSuite(helpers, force)],
  ];
}
