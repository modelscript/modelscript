// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 7A)
 *
 * Implements Phase 7A public Golden I/O verification suites for:
 *   opendrive, openscenario, gerber, ihex
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + solver/evaluator APIs, and verifies
 * mathematical & physical invariants without loosening tolerances.
 */

import { computeApertureAreaMm2, lintGerber, lowerGerberToGeometry, parseGerber } from "@modelscript/gerber";
import { computeCrc32, computeFletcher16, lintIhex, parseIhex, solveIhexImage } from "@modelscript/ihex";
import { evaluateGeometry, lintOpenDrive, parseOpenDrive, sampleRoadTrack } from "@modelscript/opendrive";
import { parseOpenScenario, simulateScenario } from "@modelscript/openscenario";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE7A_LANGS = ["opendrive", "openscenario", "gerber", "ihex"] as const;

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

// ── Suite 7A-1: OpenDRIVE (esmini straight_500m.xodr) ────────────────────────

async function runOpenDriveSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/esmini/esmini/master/resources/xodr/straight_500m.xodr";
  const caseId = "esmini/straight_500m.xodr";
  const source = "esmini/esmini";

  try {
    const res = await helpers.fetchCachedText("opendrive/straight_500m.xodr", url, force);
    const doc = parseOpenDrive(res.text, "straight_500m.xodr");
    const diags = lintOpenDrive(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const road = doc.roads[0];
    const geom = road?.planView[0];
    const laneSection = road?.lanes.laneSections[0];
    if (!road || !geom || !laneSection) {
      throw new Error("Parsed OpenDRIVE document missing primary road, geometry, or laneSection");
    }

    const p0 = evaluateGeometry(geom, 0);
    const p250 = evaluateGeometry(geom, 250);
    const p500 = evaluateGeometry(geom, 500);
    const track = sampleRoadTrack(road, 10);

    const trackValid =
      track.length === 51 &&
      track.every(
        (pt) =>
          Number.isFinite(pt.s) &&
          Number.isFinite(pt.x) &&
          Number.isFinite(pt.y) &&
          Number.isFinite(pt.z) &&
          Number.isFinite(pt.hdg) &&
          Number.isFinite(pt.curvature) &&
          Number.isFinite(pt.roll) &&
          Number.isFinite(pt.pitch) &&
          approxEq(pt.x, pt.s, 1e-9) &&
          approxEq(pt.y, 0, 1e-9) &&
          approxEq(pt.hdg, 0, 1e-9) &&
          approxEq(pt.curvature, 0, 1e-12),
      );

    const leftCount = laneSection.leftLanes.length;
    const rightCount = laneSection.rightLanes.length;
    const drivingCount = [...laneSection.leftLanes, ...laneSection.rightLanes].filter(
      (l) => l.type === "driving",
    ).length;

    const geomValid =
      geom.type === "line" &&
      approxEq(road.length, 500, 1e-9) &&
      approxEq(geom.length, 500, 1e-9) &&
      approxEq(p0.x, 0, 1e-9) &&
      approxEq(p0.y, 0, 1e-9) &&
      approxEq(p0.hdg, 0, 1e-9) &&
      approxEq(p250.x, 250, 1e-9) &&
      approxEq(p250.y, 0, 1e-9) &&
      approxEq(p250.hdg, 0, 1e-9) &&
      approxEq(p500.x, 500, 1e-9) &&
      approxEq(p500.y, 0, 1e-9) &&
      approxEq(p500.hdg, 0, 1e-9);

    const lanesValid =
      road.lanes.laneSections.length === 1 &&
      leftCount === 3 &&
      rightCount === 3 &&
      laneSection.centerLane.id === 0 &&
      drivingCount === 2;

    const pass =
      doc.header.revMajor === 1 &&
      doc.header.revMinor === 4 &&
      doc.roads.length === 1 &&
      doc.junctions.length === 0 &&
      road.planView.length === 1 &&
      errorDiags.length === 0 &&
      geomValid &&
      trackValid &&
      lanesValid;

    return [
      {
        language: "opendrive",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `L=${road.length.toFixed(1)}m x(500)=${p500.x.toFixed(1)}m lanes=${leftCount}+1+${rightCount}`,
        notes: `v${doc.header.revMajor}.${doc.header.revMinor}, hdg=${p500.hdg.toFixed(4)}rad, driving=${drivingCount}, trackPts=${track.length}, lintErr=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          roadsCount: doc.roads.length,
          junctionsCount: doc.junctions.length,
          roadLengthM: road.length,
          geometryCount: road.planView.length,
          leftLanes: leftCount,
          rightLanes: rightCount,
          drivingLanes: drivingCount,
          trackPoints: track.length,
          xAt0: p0.x,
          xAt250: p250.x,
          xAt500: p500.x,
          yAt500: p500.y,
          hdgAt500Rad: p500.hdg,
          lintErrors: errorDiags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("opendrive", caseId, source, t0, err)];
  }
}

// ── Suite 7A-2: OpenSCENARIO (esmini cut-in.xosc) ────────────────────────────

async function runOpenScenarioSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/esmini/esmini/master/resources/xosc/cut-in.xosc";
  const caseId = "esmini/cut-in.xosc";
  const source = "esmini/esmini";

  try {
    const res = await helpers.fetchCachedText("openscenario/cut-in.xosc", url, force);
    const doc = parseOpenScenario(res.text, "cut-in.xosc");

    const egoEnt = doc.entities.get("Ego");
    const overtakerEnt = doc.entities.get("OverTaker");

    let actsCount = 0;
    let maneuverGroupsCount = 0;
    let maneuversCount = 0;
    let eventsCount = 0;
    let actionsCount = 0;
    for (const story of doc.stories) {
      for (const act of story.acts) {
        actsCount++;
        for (const mg of act.maneuverGroups) {
          maneuverGroupsCount++;
          for (const m of mg.maneuvers) {
            maneuversCount++;
            for (const ev of m.events) {
              eventsCount++;
              actionsCount += ev.actions.length;
            }
          }
        }
      }
    }

    const sim = simulateScenario(doc, { duration: 10.0, stepSize: 0.1 });

    let trajectoryFinite = sim.trajectory.length === 101 && sim.stepsCount === 101;
    let prevT = -Infinity;
    for (const step of sim.trajectory) {
      if (!Number.isFinite(step.time) || step.time <= prevT) {
        trajectoryFinite = false;
        break;
      }
      prevT = step.time;
      for (const actor of Object.values(step.actors)) {
        if (
          !Number.isFinite(actor.x) ||
          !Number.isFinite(actor.y) ||
          !Number.isFinite(actor.speed) ||
          !Number.isFinite(actor.acceleration) ||
          !Number.isFinite(actor.lane)
        ) {
          trajectoryFinite = false;
          break;
        }
      }
      if (!trajectoryFinite) break;
    }

    const firstStep = sim.trajectory[0];
    const egoInit = firstStep?.actors["Ego"];
    const overtakerInit = firstStep?.actors["OverTaker"];
    const egoFinal = sim.finalStates["Ego"];
    const overtakerFinal = sim.finalStates["OverTaker"];

    const entitiesValid =
      doc.entities.size === 2 &&
      egoEnt?.objectType === "vehicle" &&
      egoEnt.isEgo === true &&
      egoEnt.initialPosition?.kind === "lane" &&
      egoEnt.initialPosition.lane?.laneId === -3 &&
      egoEnt.initialPosition.lane?.s === 50 &&
      overtakerEnt?.objectType === "vehicle" &&
      overtakerEnt.initialPosition?.kind === "lane" &&
      overtakerEnt.initialPosition.lane?.laneId === -2 &&
      overtakerEnt.initialPosition.lane?.s === 25;

    const storyboardValid =
      doc.initActions.length === 3 &&
      doc.stories.length === 1 &&
      actsCount === 1 &&
      maneuverGroupsCount === 1 &&
      maneuversCount === 1 &&
      eventsCount === 3 &&
      actionsCount === 3 &&
      doc.stopTriggers.length === 1;

    const kinematicsValid =
      trajectoryFinite &&
      approxEq(sim.totalDuration, 10.0, 1e-9) &&
      egoInit !== undefined &&
      overtakerInit !== undefined &&
      egoFinal !== undefined &&
      overtakerFinal !== undefined &&
      approxEq(egoInit.x, 50, 1e-6) &&
      overtakerFinal.x > overtakerInit.x;

    const pass =
      doc.header.revMajor === 1 &&
      doc.header.revMinor === 1 &&
      doc.parameters.length === 7 &&
      entitiesValid &&
      storyboardValid &&
      kinematicsValid;

    return [
      {
        language: "openscenario",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `entities=${doc.entities.size} events=${eventsCount} steps=${sim.stepsCount}`,
        notes: `v${doc.header.revMajor}.${doc.header.revMinor}, maneuvers=${maneuversCount}, OverTaker x: ${overtakerInit?.x.toFixed(1) ?? "?"}→${overtakerFinal?.x.toFixed(1) ?? "?"}m, Ego x=${egoFinal?.x.toFixed(1) ?? "?"}m`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          entitiesCount: doc.entities.size,
          parametersCount: doc.parameters.length,
          initActionsCount: doc.initActions.length,
          storiesCount: doc.stories.length,
          actsCount,
          maneuverGroupsCount,
          maneuversCount,
          eventsCount,
          stepsCount: sim.stepsCount,
          totalDurationS: sim.totalDuration,
          egoStartX: egoInit?.x ?? Number.NaN,
          egoFinalX: egoFinal?.x ?? Number.NaN,
          overtakerStartX: overtakerInit?.x ?? Number.NaN,
          overtakerFinalX: overtakerFinal?.x ?? Number.NaN,
          minDistanceM: sim.minDistance,
          minTtcS: sim.minTtc,
          hasCollision: sim.hasCollision,
        },
      },
    ];
  } catch (err) {
    return [errorResult("openscenario", caseId, source, t0, err)];
  }
}

// ── Suite 7A-3: Gerber RS-274X (tracespace arduino-uno.cmp) ──────────────────

async function runGerberSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url =
    "https://raw.githubusercontent.com/tracespace/tracespace/main/packages/fixtures/boards/arduino-uno/arduino-uno.cmp";
  const caseId = "tracespace/arduino-uno.cmp";
  const source = "tracespace/tracespace";

  try {
    const res = await helpers.fetchCachedText("gerber/arduino-uno.cmp", url, force);
    const doc = parseGerber(res.text, "arduino-uno.cmp");
    const diags = lintGerber(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const warningDiags = diags.filter((d) => d.severity === "warning");

    const unit = doc.unit ?? "MM";
    let allAperturesValid = doc.apertures.size > 0;
    let uniqueApertureAreaMm2 = 0;
    for (const ap of doc.apertures.values()) {
      const areaMm2 = computeApertureAreaMm2(ap, unit);
      if (!Number.isFinite(areaMm2) || areaMm2 <= 0) {
        allAperturesValid = false;
      }
      uniqueApertureAreaMm2 += areaMm2;
    }

    const geom = lowerGerberToGeometry(doc);
    const bb = geom.boundingBox;

    const allFlashesValid =
      geom.flashes.length === geom.padCount && geom.flashes.every((f) => Number.isFinite(f.areaMm2) && f.areaMm2 > 0);
    const allStrokesValid =
      geom.strokes.length === geom.traceCount + geom.arcCount &&
      geom.strokes.every(
        (s) => Number.isFinite(s.lengthMm) && s.lengthMm >= 0 && Number.isFinite(s.areaMm2) && s.areaMm2 > 0,
      );

    const bboxValid =
      Number.isFinite(bb.minX) &&
      Number.isFinite(bb.minY) &&
      Number.isFinite(bb.maxX) &&
      Number.isFinite(bb.maxY) &&
      Number.isFinite(bb.width) &&
      Number.isFinite(bb.height) &&
      bb.width > 0 &&
      bb.height > 0 &&
      approxEq(bb.maxX - bb.minX, bb.width, 1e-9) &&
      approxEq(bb.maxY - bb.minY, bb.height, 1e-9);

    const pass =
      doc.parseErrors.length === 0 &&
      doc.formatSpec !== null &&
      doc.unit === "IN" &&
      doc.hasEof &&
      doc.apertures.size === 35 &&
      doc.macros.size === 1 &&
      errorDiags.length === 0 &&
      allAperturesValid &&
      geom.unit === "MM" &&
      geom.padCount === 108 &&
      geom.traceCount === 11271 &&
      allFlashesValid &&
      allStrokesValid &&
      bboxValid &&
      Number.isFinite(geom.copperAreaMm2) &&
      geom.copperAreaMm2 > 0 &&
      Number.isFinite(geom.traceLengthMm) &&
      geom.traceLengthMm > 0;

    return [
      {
        language: "gerber",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `bbox=${bb.width.toFixed(2)}x${bb.height.toFixed(2)}mm area=${geom.copperAreaMm2.toFixed(1)}mm2`,
        notes: `${doc.apertures.size} apertures, ${geom.padCount} flashes, ${geom.traceCount} draws, traceLen=${geom.traceLengthMm.toFixed(1)}mm, DFMwarn=${warningDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          apertureCount: doc.apertures.size,
          macroCount: doc.macros.size,
          commandCount: doc.commands.length,
          padCount: geom.padCount,
          traceCount: geom.traceCount,
          arcCount: geom.arcCount,
          regionCount: geom.regionCount,
          uniqueApertureAreaMm2,
          copperAreaMm2: geom.copperAreaMm2,
          traceLengthMm: geom.traceLengthMm,
          bboxMinXMm: bb.minX,
          bboxMinYMm: bb.minY,
          bboxMaxXMm: bb.maxX,
          bboxMaxYMm: bb.maxY,
          bboxWidthMm: bb.width,
          bboxHeightMm: bb.height,
          lintErrors: errorDiags.length,
          lintWarnings: warningDiags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("gerber", caseId, source, t0, err)];
  }
}

// ── Suite 7A-4: Intel HEX (Arduino optiboot_atmega328.hex) ───────────────────

async function runIhexSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url =
    "https://raw.githubusercontent.com/arduino/ArduinoCore-avr/master/bootloaders/optiboot/optiboot_atmega328.hex";
  const caseId = "arduino/optiboot_atmega328.hex";
  const source = "arduino/ArduinoCore-avr";

  try {
    const res = await helpers.fetchCachedText("ihex/optiboot_atmega328.hex", url, force);
    const model = parseIhex(res.text, "optiboot_atmega328.hex");
    const diags = lintIhex(model);
    const solved = solveIhexImage(model);

    const directCrc32 = computeCrc32(solved.binaryImage);
    const directFletcher16 = computeFletcher16(solved.binaryImage);
    const allRecordsValid =
      model.records.length === 35 && model.records.every((r) => r.checksumValid && r.byteCountValid);

    const crc32Hex = "0x" + directCrc32.toString(16).padStart(8, "0");
    const fletcher16Hex = "0x" + directFletcher16.toString(16).padStart(4, "0");
    const minAddrHex = "0x" + solved.memoryMap.minAddress.toString(16).toUpperCase();
    const maxInclHex = "0x" + (solved.memoryMap.maxAddress - 1).toString(16).toUpperCase();

    const pass =
      model.format === "I16HEX" &&
      model.parseErrors.length === 0 &&
      model.hasEof &&
      diags.length === 0 &&
      allRecordsValid &&
      solved.recordCount === 35 &&
      solved.validChecksumCount === 35 &&
      solved.checksumRmse === 0 &&
      solved.memoryMap.overlaps.length === 0 &&
      solved.memoryMap.segments.length === 2 &&
      solved.memoryMap.minAddress === 0x7e00 &&
      solved.memoryMap.maxAddress === 0x8000 &&
      solved.memoryMap.totalDataBytes === 502 &&
      solved.memoryMap.totalSpanBytes === 512 &&
      solved.memoryMap.totalGapBytes === 10 &&
      solved.binaryImage.length === 512 &&
      model.startSegmentAddress?.cs === 0x0000 &&
      model.startSegmentAddress?.ip === 0x7e00 &&
      directCrc32 === solved.imageCrc32 &&
      directFletcher16 === solved.imageFletcher16;

    return [
      {
        language: "ihex",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `${minAddrHex}..${maxInclHex} (${solved.memoryMap.totalSpanBytes}B span, ${solved.memoryMap.totalDataBytes}B data)`,
        notes: `${solved.validChecksumCount}/${solved.recordCount} checksums valid, crc32=${crc32Hex}, fletcher16=${fletcher16Hex}, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          recordCount: solved.recordCount,
          validChecksumCount: solved.validChecksumCount,
          checksumErrors: solved.recordCount - solved.validChecksumCount,
          checksumRmse: solved.checksumRmse,
          segmentCount: solved.memoryMap.segments.length,
          overlapCount: solved.memoryMap.overlaps.length,
          minAddress: solved.memoryMap.minAddress,
          maxAddressInclusive: solved.memoryMap.maxAddress - 1,
          minAddressHex: minAddrHex,
          maxAddressInclusiveHex: maxInclHex,
          totalDataBytes: solved.memoryMap.totalDataBytes,
          totalSpanBytes: solved.memoryMap.totalSpanBytes,
          totalGapBytes: solved.memoryMap.totalGapBytes,
          crc32: directCrc32,
          crc32Hex,
          fletcher16: directFletcher16,
          fletcher16Hex,
          flashUtilization: solved.flashUtilization,
          lintDiagnostics: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("ihex", caseId, source, t0, err)];
  }
}

export function createPhase7ARunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["opendrive", (force) => runOpenDriveSuite(helpers, force)],
    ["openscenario", (force) => runOpenScenarioSuite(helpers, force)],
    ["gerber", (force) => runGerberSuite(helpers, force)],
    ["ihex", (force) => runIhexSuite(helpers, force)],
  ];
}
