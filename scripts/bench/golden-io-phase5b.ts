// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 5B)
 *
 * Implements Phase 5B public Golden I/O verification suites for:
 *   gtfs, vhdl, step, fits
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText` (or raw binary
 * cache for binary FITS without UTF-8 decoding), runs ModelScript's native
 * parser + solver/evaluator APIs, and verifies mathematical & physical
 * invariants without loosening tolerances.
 */

import fs from "node:fs";
import path from "node:path";

import { computeImageStatistics, extractWcsFromHeader, parseFits, pixelToWorld, worldToPixel } from "@modelscript/fits";
import { parseGtfs, solveDepotCharging, solveTractionProfiles } from "@modelscript/gtfs";
import {
  computeMeshMassProperties,
  extractStepAssembly,
  scanStepEntities,
  tessellateStepWithOcct,
} from "@modelscript/step";
import { parseVhdl, simulateVhdl } from "@modelscript/vhdl";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE5B_LANGS = ["gtfs", "vhdl", "step", "fits"] as const;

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

function isValidFitsHeaderPrefix(bytes: Uint8Array): boolean {
  if (bytes.length < 2880 || bytes.length % 2880 !== 0) return false;
  const prefix = String.fromCharCode(...bytes.subarray(0, 9));
  return prefix === "SIMPLE  =";
}

async function fetchCachedBinary(
  relCachePath: string,
  url: string,
  force: boolean,
  validator?: (bytes: Uint8Array) => boolean,
): Promise<{ bytes: Uint8Array; cached: boolean }> {
  const fullPath = path.resolve(CACHE_ROOT, relCachePath);
  if (!force && fs.existsSync(fullPath)) {
    const buf = new Uint8Array(fs.readFileSync(fullPath));
    if (buf.length > 0 && (!validator || validator(buf))) {
      return { bytes: buf, cached: true };
    }
  }

  const res = await fetch(url, {
    headers: { "User-Agent": "modelscript-golden-io/1.0" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, bytes);
  return { bytes, cached: false };
}

// ── Suite 5B-1: GTFS (Google Transit sample-feed-1 Traction & Depot Charging) ─

async function runGtfsSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const baseUrl = "https://raw.githubusercontent.com/google/transit/master/gtfs/spec/en/examples/sample-feed-1";
  const caseId = "google/transit/sample-feed-1";
  const source = "google/transit";

  try {
    const [agencyRes, stopsRes, routesRes, tripsRes, stopTimesRes, calendarRes] = await Promise.all([
      helpers.fetchCachedText("gtfs/sample-feed-1/agency.txt", `${baseUrl}/agency.txt`, force),
      helpers.fetchCachedText("gtfs/sample-feed-1/stops.txt", `${baseUrl}/stops.txt`, force),
      helpers.fetchCachedText("gtfs/sample-feed-1/routes.txt", `${baseUrl}/routes.txt`, force),
      helpers.fetchCachedText("gtfs/sample-feed-1/trips.txt", `${baseUrl}/trips.txt`, force),
      helpers.fetchCachedText("gtfs/sample-feed-1/stop_times.txt", `${baseUrl}/stop_times.txt`, force),
      helpers.fetchCachedText("gtfs/sample-feed-1/calendar.txt", `${baseUrl}/calendar.txt`, force),
    ]);

    const combinedFeed = [
      "# STOPS",
      stopsRes.text,
      "# ROUTES",
      routesRes.text,
      "# TRIPS",
      tripsRes.text,
      "# STOP_TIMES",
      stopTimesRes.text,
    ].join("\n");

    const feed = parseGtfs(combinedFeed);
    const profiles = solveTractionProfiles(feed);
    const depot = solveDepotCharging(feed);

    let sumEnergyKWh = 0;
    let totalDistanceM = 0;
    let allProfilesValid = profiles.length === feed.trips.length;
    for (const p of profiles) {
      sumEnergyKWh += p.totalEnergyKWh;
      totalDistanceM += p.totalDistanceM;
      if (
        !Number.isFinite(p.totalDistanceM) ||
        p.totalDistanceM <= 0 ||
        !Number.isFinite(p.durationSeconds) ||
        p.durationSeconds <= 0 ||
        !Number.isFinite(p.averageSpeedKmh) ||
        p.averageSpeedKmh <= 0 ||
        p.averageSpeedKmh >= 150 ||
        !Number.isFinite(p.peakTractionKW) ||
        p.peakTractionKW <= 0 ||
        !Number.isFinite(p.totalEnergyKWh) ||
        p.totalEnergyKWh <= 0 ||
        !Number.isFinite(p.finalSoc) ||
        p.finalSoc <= 0 ||
        p.finalSoc >= 100
      ) {
        allProfilesValid = false;
      }
    }

    const ab1 = profiles.find((p) => p.tripId === "AB1");
    // BEATTY_AIRPORT (36.868446, -116.784582) -> BULLFROG (36.88108, -116.81797) = 3285.377 m over 600 s
    const ab1DistErr = ab1 ? Math.abs(ab1.totalDistanceM - 3285.3774) : Infinity;

    const depotEnergyErr = Math.abs(depot.totalDailyEnergyKWh - sumEnergyKWh);
    const maxHourlyDemand = depot.hourlyDemandKW.length > 0 ? Math.max(...depot.hourlyDemandKW) : 0;
    const peakErr = Math.abs(depot.peakDemandKW - maxHourlyDemand);
    const hourlyFinite = depot.hourlyDemandKW.length === 24 && depot.hourlyDemandKW.every(Number.isFinite);

    const hasAgency = agencyRes.text.includes("DTA");
    const hasCalendar = calendarRes.text.includes("FULLW") && calendarRes.text.includes("WE");

    const pass =
      hasAgency &&
      hasCalendar &&
      feed.stops.length === 9 &&
      feed.routes.length === 5 &&
      feed.trips.length === 11 &&
      feed.stopTimes.length === 28 &&
      profiles.length === 11 &&
      allProfilesValid &&
      ab1 !== undefined &&
      ab1.durationSeconds === 600 &&
      ab1DistErr < 1.0 &&
      depot.totalFleetCount === 11 &&
      hourlyFinite &&
      depotEnergyErr < 1e-9 &&
      peakErr < 1e-9 &&
      depot.peakDemandKW > 0;

    const allCached =
      agencyRes.cached &&
      stopsRes.cached &&
      routesRes.cached &&
      tripsRes.cached &&
      stopTimesRes.cached &&
      calendarRes.cached;

    return [
      {
        language: "gtfs",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `trips=${profiles.length} E_day=${depot.totalDailyEnergyKWh.toFixed(2)}kWh P_peak=${depot.peakDemandKW.toFixed(2)}kW`,
        notes: `${feed.stops.length} stops, ${feed.routes.length} routes, ${feed.stopTimes.length} stop_times, AB1=${ab1?.totalDistanceM.toFixed(1) ?? "-"}m, totalDist=${(totalDistanceM / 1000).toFixed(2)}km`,
        durationMs: Math.round(performance.now() - t0),
        cached: allCached,
        metrics: {
          stopsCount: feed.stops.length,
          routesCount: feed.routes.length,
          tripsCount: feed.trips.length,
          stopTimesCount: feed.stopTimes.length,
          tractionProfilesCount: profiles.length,
          totalDistanceKm: totalDistanceM / 1000,
          ab1DistanceM: ab1?.totalDistanceM ?? Number.NaN,
          totalDailyEnergyKWh: depot.totalDailyEnergyKWh,
          peakDemandKW: depot.peakDemandKW,
          depotEnergyErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("gtfs", caseId, source, t0, err)];
  }
}

// ── Suite 5B-2: VHDL (VUnit User Guide tb_example.vhd) ───────────────────────

async function runVhdlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/VUnit/vunit/master/examples/vhdl/user_guide/tb_example.vhd";
  const caseId = "vunit/tb_example.vhd";
  const source = "VUnit/vunit";

  try {
    const res = await helpers.fetchCachedText("vhdl/tb_example.vhd", url, force);
    const design = parseVhdl(res.text);

    const entity = design.entities.find((e) => e.name.toLowerCase() === "tb_example");
    const arch = design.architectures.find(
      (a) => a.name.toLowerCase() === "tb" && a.entityName.toLowerCase() === "tb_example",
    );
    const mainProc = arch?.statements.find((s) => s.kind === "process" && s.label?.toLowerCase() === "main");
    const procBodyStmts = mainProc?.kind === "process" ? mainProc.body.length : 0;
    const hasLib = design.libraries.some((l) => l.libraries.some((name) => name.toLowerCase() === "vunit_lib"));
    const hasRunnerCfg = entity?.generics.some((g) => g.name.toLowerCase() === "runner_cfg") ?? false;

    let simStepsCount = 0;
    let simDeltaCycles = 0;
    let simError = "";
    if (entity && arch) {
      try {
        const steps = simulateVhdl(design, [{}], { entityName: entity.name });
        simStepsCount = steps.length;
        simDeltaCycles = steps[0]?.deltaCycles ?? 0;
      } catch (e) {
        simError = e instanceof Error ? e.message : String(e);
      }
    }

    // tb_example.vhd is valid IEEE 1076-2008 VHDL with a `context` clause and 3 sequential
    // statements (`test_runner_setup`, `report`, `test_runner_cleanup`) inside `main : process`.
    const pass =
      design.parseErrors.length === 0 &&
      hasLib &&
      entity !== undefined &&
      hasRunnerCfg &&
      arch !== undefined &&
      mainProc !== undefined &&
      procBodyStmts >= 3 &&
      simStepsCount === 1 &&
      simError.length === 0;

    const firstErr = design.parseErrors[0]?.message ?? "";
    const statusReason =
      design.parseErrors.length > 0
        ? `${design.parseErrors.length} parseErrors (${firstErr}), procBody=${procBodyStmts}/3`
        : `0 parseErrors, entity=${entity?.name ?? "-"}, arch=${arch?.name ?? "-"}, procBody=${procBodyStmts}`;

    return [
      {
        language: "vhdl",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `entities=${design.entities.length} arch=${design.architectures.length} parseErr=${design.parseErrors.length}`,
        notes: `${statusReason}, simSteps=${simStepsCount}, delta=${simDeltaCycles}${simError ? `, simErr=${simError}` : ""}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          parseErrorsCount: design.parseErrors.length,
          librariesCount: design.libraries.length,
          usesCount: design.uses.length,
          entitiesCount: design.entities.length,
          architecturesCount: design.architectures.length,
          genericsCount: entity?.generics.length ?? 0,
          portsCount: entity?.ports.length ?? 0,
          signalsCount: arch?.signals.length ?? 0,
          processesCount: arch?.statements.filter((s) => s.kind === "process").length ?? 0,
          procBodyStmts,
          simStepsCount,
          simDeltaCycles,
          firstParseError: firstErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("vhdl", caseId, source, t0, err)];
  }
}

// ── Suite 5B-3: STEP (OCCT screw.step B-Rep & Mass Properties) ───────────────

async function runStepSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/Open-Cascade-SAS/OCCT/master/data/step/screw.step";
  const caseId = "occt/screw.step";
  const source = "Open-Cascade-SAS/OCCT";

  try {
    const res = await helpers.fetchCachedText("step/screw.step", url, force);
    const entities = scanStepEntities(res.text);
    const entityCounts = new Map<string, number>();
    for (const ent of entities) {
      entityCounts.set(ent.type, (entityCounts.get(ent.type) ?? 0) + 1);
    }

    const manifoldSolids = entityCounts.get("MANIFOLD_SOLID_BREP") ?? 0;
    const closedShells = entityCounts.get("CLOSED_SHELL") ?? 0;
    const advancedFaces = entityCounts.get("ADVANCED_FACE") ?? 0;

    const asm = extractStepAssembly(res.text);
    const mesh = await tessellateStepWithOcct(res.text);
    const mass = computeMeshMassProperties(mesh);
    const asmWithMass = extractStepAssembly(res.text, mesh.triangleCount > 0 ? mesh : undefined);

    let meshArraysValid = mesh.vertexCount > 0 && mesh.triangleCount > 0;
    for (let i = 0; i < mesh.vertices.length; i++) {
      if (!Number.isFinite(mesh.vertices[i]!) || !Number.isFinite(mesh.normals[i]!)) {
        meshArraysValid = false;
        break;
      }
    }
    if (meshArraysValid) {
      for (let i = 0; i < mesh.indices.length; i++) {
        const idx = mesh.indices[i]!;
        if (idx < 0 || idx >= mesh.vertexCount) {
          meshArraysValid = false;
          break;
        }
      }
    }

    const bbox = mesh.boundingBox;
    const bboxValid =
      bbox.max[0] > bbox.min[0] &&
      bbox.max[1] > bbox.min[1] &&
      bbox.max[2] > bbox.min[2] &&
      bbox.min.every(Number.isFinite) &&
      bbox.max.every(Number.isFinite);

    const comInsideBbox =
      mass.centerOfMass[0] > bbox.min[0] &&
      mass.centerOfMass[0] < bbox.max[0] &&
      mass.centerOfMass[1] > bbox.min[1] &&
      mass.centerOfMass[1] < bbox.max[1] &&
      mass.centerOfMass[2] > bbox.min[2] &&
      mass.centerOfMass[2] < bbox.max[2];

    const I11 = mass.inertiaTensor.I_11;
    const I22 = mass.inertiaTensor.I_22;
    const I33 = mass.inertiaTensor.I_33;
    const inertiaValid =
      Number.isFinite(I11) &&
      Number.isFinite(I22) &&
      Number.isFinite(I33) &&
      I11 > 0 &&
      I22 > 0 &&
      I33 > 0 &&
      I11 + I22 > I33 &&
      I22 + I33 > I11 &&
      I11 + I33 > I22;

    const firstMassSi = [...asmWithMass.massProperties.values()][0];
    const siVolRelErr =
      firstMassSi && mass.volume > 0
        ? Math.abs(firstMassSi.volume - mass.volume * 1e-9) / (mass.volume * 1e-9)
        : Infinity;

    const expectedSurfaces = ["PLANE", "CYLINDRICAL_SURFACE", "CONICAL_SURFACE", "TOROIDAL_SURFACE"];
    const hasExpectedSurfaces = expectedSurfaces.every((s) => mesh.surfaceTypes.includes(s));

    const pass =
      entities.length === 1239 &&
      manifoldSolids === 1 &&
      closedShells === 1 &&
      advancedFaces === 10 &&
      asm.parts.size === 1 &&
      mesh.solids.length === 1 &&
      mesh.faceCount === 10 &&
      mesh.isWatertight &&
      meshArraysValid &&
      bboxValid &&
      comInsideBbox &&
      inertiaValid &&
      hasExpectedSurfaces &&
      Number.isFinite(mass.volume) &&
      mass.volume > 0 &&
      Number.isFinite(mass.surfaceArea) &&
      mass.surfaceArea > 0 &&
      siVolRelErr < 1e-9;

    return [
      {
        language: "step",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${mass.volume.toFixed(2)}mm3 A=${mass.surfaceArea.toFixed(2)}mm2 faces=${mesh.faceCount}`,
        notes: `${entities.length} entities, ${mesh.solids.length} solid, ${mesh.triangleCount} tris, watertight=${mesh.isWatertight}, surfaces=[${mesh.surfaceTypes.join(",")}]`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          entitiesCount: entities.length,
          uniqueEntityTypes: entityCounts.size,
          manifoldSolids,
          closedShells,
          advancedFaces,
          partsCount: asm.parts.size,
          solidsCount: mesh.solids.length,
          facesCount: mesh.faceCount,
          triangleCount: mesh.triangleCount,
          vertexCount: mesh.vertexCount,
          isWatertight: mesh.isWatertight,
          volumeMm3: mass.volume,
          surfaceAreaMm2: mass.surfaceArea,
          siVolumeM3: firstMassSi?.volume ?? Number.NaN,
          siVolRelErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("step", caseId, source, t0, err)];
  }
}

// ── Suite 5B-4: FITS (Astropy test0.fits Binary Multi-HDU & WCS) ─────────────

async function runFitsSuite(_helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/astropy/astropy/main/astropy/io/fits/tests/data/test0.fits";
  const caseId = "astropy/test0.fits";
  const source = "astropy/astropy";

  try {
    // test0.fits is a binary 2880-byte-framed FITS stream; UTF-8 decoding would corrupt pixel bytes >= 0x80.
    const res = await fetchCachedBinary("fits/test0.fits", url, force, isValidFitsHeaderPrefix);
    const doc = parseFits(res.bytes, "test0.fits");

    const primary = doc.hdus[0];
    const extensions = doc.hdus.slice(1);

    const primaryValid =
      primary !== undefined &&
      primary.kind === "PRIMARY" &&
      primary.header.hasEndCard &&
      primary.header.keywords["BITPIX"]?.value === 16 &&
      primary.header.keywords["NAXIS"]?.value === 0 &&
      primary.header.keywords["EXTEND"]?.value === true &&
      primary.header.keywords["NEXTEND"]?.value === 4 &&
      String(primary.header.keywords["INSTRUME"]?.value ?? "").trim() === "WFPC2";

    let extensionsValid = extensions.length === 4;
    let wcsValidCount = 0;
    let maxWcsRefErrDeg = 0;
    let maxWcsRoundTripErrPx = 0;
    const hduMedians: number[] = [];

    for (const hdu of extensions) {
      if (
        hdu.kind !== "IMAGE" ||
        hdu.name !== "SCI" ||
        !hdu.header.hasEndCard ||
        !hdu.image ||
        hdu.image.bitpix !== 16 ||
        hdu.image.naxis !== 2 ||
        hdu.image.axes[0] !== 40 ||
        hdu.image.axes[1] !== 40 ||
        hdu.image.data.length !== 1600
      ) {
        extensionsValid = false;
        continue;
      }

      const stats = computeImageStatistics(hdu.image.data);
      hduMedians.push(stats.median);
      if (
        stats.count !== 1600 ||
        !Number.isFinite(stats.min) ||
        !Number.isFinite(stats.max) ||
        !Number.isFinite(stats.mean) ||
        !Number.isFinite(stats.clippedMean) ||
        !Number.isFinite(stats.clippedRms) ||
        stats.min > stats.median ||
        stats.median > stats.max ||
        stats.stdDev <= 0 ||
        stats.clippedRms <= 0 ||
        stats.clippedCount <= 1500
      ) {
        extensionsValid = false;
      }

      const wcs = extractWcsFromHeader(hdu.header);
      if (wcs) {
        const refSky = pixelToWorld(wcs, { x: wcs.crpix1, y: wcs.crpix2 });
        const refErrDeg = Math.hypot(refSky.raDeg - wcs.crval1, refSky.decDeg - wcs.crval2);
        const testPx = { x: 20.5, y: 20.5 };
        const sky = pixelToWorld(wcs, testPx);
        const backPx = worldToPixel(wcs, sky);
        const rtErrPx = Math.hypot(backPx.x - testPx.x, backPx.y - testPx.y);

        if (refErrDeg > maxWcsRefErrDeg) maxWcsRefErrDeg = refErrDeg;
        if (rtErrPx > maxWcsRoundTripErrPx) maxWcsRoundTripErrPx = rtErrPx;

        if (wcs.projection === "TAN" && refErrDeg < 1e-9 && rtErrPx < 1e-6) {
          wcsValidCount++;
        } else {
          extensionsValid = false;
        }
      }
    }

    const hdu4Stats = extensions[3]?.image ? computeImageStatistics(extensions[3].image.data) : undefined;
    const hdu4HdrMedian = extensions[3]?.header.keywords["MEDIAN"]?.value;
    const hdu4MedianMatch =
      hdu4Stats !== undefined && typeof hdu4HdrMedian === "number" && hdu4Stats.median === hdu4HdrMedian;

    const pass =
      doc.isBinary &&
      doc.binaryByteLength === 57600 &&
      res.bytes.length % 2880 === 0 &&
      doc.hdus.length === 5 &&
      primaryValid &&
      extensionsValid &&
      wcsValidCount === 3 &&
      hdu4MedianMatch;

    return [
      {
        language: "fits",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `hdus=${doc.hdus.length} med=[${hduMedians.join(",")}] wcsRt=${_helpers.formatSci(maxWcsRoundTripErrPx)}px`,
        notes: `${res.bytes.length}B (${res.bytes.length / 2880}x2880), 4x(40x40) BITPIX=16 SCI, ${wcsValidCount} TAN WCS, maxRefErr=${_helpers.formatSci(maxWcsRefErrDeg)}deg`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          binaryBytes: res.bytes.length,
          fitsBlocks: res.bytes.length / 2880,
          hduCount: doc.hdus.length,
          imageExtensionsCount: extensions.length,
          wcsValidCount,
          maxWcsRefErrDeg,
          maxWcsRoundTripErrPx,
          hdu1Median: hduMedians[0] ?? Number.NaN,
          hdu2Median: hduMedians[1] ?? Number.NaN,
          hdu3Median: hduMedians[2] ?? Number.NaN,
          hdu4Median: hduMedians[3] ?? Number.NaN,
          hdu4ClippedMean: hdu4Stats?.clippedMean ?? Number.NaN,
          hdu4ClippedRms: hdu4Stats?.clippedRms ?? Number.NaN,
        },
      },
    ];
  } catch (err) {
    return [errorResult("fits", caseId, source, t0, err)];
  }
}

export function createPhase5BRunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["gtfs", (force) => runGtfsSuite(helpers, force)],
    ["vhdl", (force) => runVhdlSuite(helpers, force)],
    ["step", (force) => runStepSuite(helpers, force)],
    ["fits", (force) => runFitsSuite(helpers, force)],
  ];
}
