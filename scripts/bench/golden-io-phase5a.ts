// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 5A)
 *
 * Implements Phase 5A public Golden I/O verification suites for:
 *   obj, opensim, rinex, comtrade, owl2
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + solver/reasoner APIs, and verifies
 * mathematical & physical invariants without loosening tolerances.
 */

import { extractPhasor, lowerComtradeToDae, parseComtradeConfig, readComtrade } from "@modelscript/comtrade";
import { computeBoundingBox, computeMeshMetrics, computeSmoothVertexNormals, parseObj } from "@modelscript/obj";
import { parseOpenSim, simulateMuscleDynamics } from "@modelscript/opensim";
import { Owl2TableauReasoner, parseOwl2ToAxioms } from "@modelscript/owl2";
import { ecefToGeodetic, parseRinex, parseRinexObs } from "@modelscript/rinex";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE5A_LANGS = ["obj", "opensim", "rinex", "comtrade", "owl2"] as const;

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

function getAnalogChannelArray(
  analogData: Map<string, Float64Array> | number[][],
  channelName: string,
  channelIndex: number,
): Float64Array | number[] | undefined {
  if (analogData instanceof Map) {
    return analogData.get(channelName);
  }
  return analogData[channelIndex];
}

function getDigitalChannelArray(
  digitalData: Map<string, Uint8Array> | number[][],
  channelName: string,
  channelIndex: number,
): Uint8Array | number[] | undefined {
  if (digitalData instanceof Map) {
    return digitalData.get(channelName);
  }
  return digitalData[channelIndex];
}

// ── Suite 1: Wavefront OBJ (trimesh cube.OBJ) ────────────────────────────────

async function runObjSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/mikedh/trimesh/main/models/cube.OBJ";
  const caseId = "trimesh/cube.OBJ";
  const source = "mikedh/trimesh";

  try {
    const res = await helpers.fetchCachedText("obj/cube.OBJ", url, force);
    const doc = parseObj(res.text);
    const metrics = computeMeshMetrics(doc);
    const bbox = computeBoundingBox(doc);
    const smoothNormals = computeSmoothVertexNormals(doc);

    const tol = 1e-9;
    const expectedDiag = Math.sqrt(3);
    const expectedInertia = 1 / 6;

    const bboxValid =
      Math.abs(bbox.min[0] - -0.5) < tol &&
      Math.abs(bbox.min[1] - -0.5) < tol &&
      Math.abs(bbox.min[2] - -0.5) < tol &&
      Math.abs(bbox.max[0] - 0.5) < tol &&
      Math.abs(bbox.max[1] - 0.5) < tol &&
      Math.abs(bbox.max[2] - 0.5) < tol &&
      Math.abs(bbox.size[0] - 1.0) < tol &&
      Math.abs(bbox.size[1] - 1.0) < tol &&
      Math.abs(bbox.size[2] - 1.0) < tol &&
      Math.abs(bbox.diagonal - expectedDiag) < tol;

    const centroidValid =
      Math.abs(metrics.centroid[0]) < tol && Math.abs(metrics.centroid[1]) < tol && Math.abs(metrics.centroid[2]) < tol;

    const inertia = metrics.unitDensityInertia;
    const inertiaValid =
      Math.abs(inertia.ixx - expectedInertia) < tol &&
      Math.abs(inertia.iyy - expectedInertia) < tol &&
      Math.abs(inertia.izz - expectedInertia) < tol &&
      Math.abs(inertia.ixy) < tol &&
      Math.abs(inertia.ixz) < tol &&
      Math.abs(inertia.iyz) < tol;

    let maxNormalNormErr = 0;
    let normalsOutward = smoothNormals.length === doc.vertices.length;
    for (let i = 0; i < doc.vertices.length; i++) {
      const v = doc.vertices[i]!;
      const n = smoothNormals[i];
      if (!n) {
        normalsOutward = false;
        continue;
      }
      const norm = Math.hypot(n[0], n[1], n[2]);
      const normErr = Math.abs(norm - 1.0);
      if (!Number.isFinite(normErr) || normErr > maxNormalNormErr) {
        maxNormalNormErr = normErr;
      }
      const dot = v.x * n[0] + v.y * n[1] + v.z * n[2];
      if (!Number.isFinite(dot) || dot <= 0.5) {
        normalsOutward = false;
      }
    }

    const pass =
      doc.errors.length === 0 &&
      doc.vertices.length === 8 &&
      doc.faces.length === 12 &&
      metrics.triangleCount === 12 &&
      metrics.edgeCount === 18 &&
      metrics.boundaryEdgeCount === 0 &&
      metrics.nonManifoldEdgeCount === 0 &&
      metrics.isWatertight &&
      metrics.eulerCharacteristic === 2 &&
      Math.abs(metrics.surfaceArea - 6.0) < tol &&
      Math.abs(metrics.volume - 1.0) < tol &&
      Math.abs(metrics.signedVolume - 1.0) < tol &&
      bboxValid &&
      centroidValid &&
      inertiaValid &&
      normalsOutward &&
      maxNormalNormErr < tol;

    return [
      {
        language: "obj",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${metrics.volume.toFixed(6)} A=${metrics.surfaceArea.toFixed(4)} chi=${metrics.eulerCharacteristic}`,
        notes: `verts=${doc.vertices.length} tris=${metrics.triangleCount} watertight=${metrics.isWatertight} normalErr=${helpers.formatSci(maxNormalNormErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          vertices: doc.vertices.length,
          faces: doc.faces.length,
          triangles: metrics.triangleCount,
          edges: metrics.edgeCount,
          eulerCharacteristic: metrics.eulerCharacteristic,
          watertight: metrics.isWatertight,
          surfaceArea: metrics.surfaceArea,
          volume: metrics.volume,
          signedVolume: metrics.signedVolume,
          inertiaIxx: inertia.ixx,
          maxNormalNormErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("obj", caseId, source, t0, err)];
  }
}

// ── Suite 2: OpenSim (opensim-models double_pendulum.osim) ───────────────────

async function runOpensimSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url =
    "https://raw.githubusercontent.com/opensim-org/opensim-models/master/Models/Pendulum/double_pendulum.osim";
  const caseId = "opensim/double_pendulum.osim";
  const source = "opensim-org/opensim-models";

  try {
    const res = await helpers.fetchCachedText("opensim/double_pendulum.osim", url, force);
    const doc = parseOpenSim(res.text, "double_pendulum.osim");
    const sim = simulateMuscleDynamics(doc, { duration: 1.0, dt: 0.01 });

    const rod1 = doc.bodies.find((b) => b.name === "rod1");
    const rod2 = doc.bodies.find((b) => b.name === "rod2");
    const pin1 = doc.joints.find((j) => j.name === "pin1");
    const pin2 = doc.joints.find((j) => j.name === "pin2");
    const q1Coord = pin1?.coordinates.find((c) => c.name === "q1");
    const q2Coord = pin2?.coordinates.find((c) => c.name === "q2");

    const q1Traj = sim.coordinates["q1"];
    const q2Traj = sim.coordinates["q2"];

    let allFinite =
      sim.time.length === 101 &&
      q1Traj !== undefined &&
      q2Traj !== undefined &&
      q1Traj.q.length === 101 &&
      q2Traj.q.length === 101;

    if (allFinite && q1Traj && q2Traj) {
      for (let i = 0; i < sim.time.length; i++) {
        if (
          !Number.isFinite(sim.time[i]!) ||
          !Number.isFinite(q1Traj.q[i]!) ||
          !Number.isFinite(q1Traj.u[i]!) ||
          !Number.isFinite(q1Traj.qdd[i]!) ||
          !Number.isFinite(q2Traj.q[i]!) ||
          !Number.isFinite(q2Traj.u[i]!) ||
          !Number.isFinite(q2Traj.qdd[i]!)
        ) {
          allFinite = false;
          break;
        }
      }
    }

    const q1InitErr = q1Traj && q1Coord ? Math.abs(q1Traj.q[0]! - q1Coord.defaultValue) : Number.NaN;
    const q2InitErr = q2Traj && q2Coord ? Math.abs(q2Traj.q[0]! - q2Coord.defaultValue) : Number.NaN;
    const q1Final = sim.finalState.coordinates["q1"]?.q ?? Number.NaN;
    const q2Final = sim.finalState.coordinates["q2"]?.q ?? Number.NaN;

    const gravityValid =
      Math.abs(doc.gravity[0]) < 1e-9 && Math.abs(doc.gravity[1] - -9.80665) < 1e-9 && Math.abs(doc.gravity[2]) < 1e-9;

    const structureValid =
      doc.modelName === "double_pendulum" &&
      doc.version === "40000" &&
      doc.bodies.length === 2 &&
      rod1 !== undefined &&
      rod2 !== undefined &&
      Math.abs(rod1.mass - 1.0) < 1e-9 &&
      Math.abs(rod2.mass - 1.0) < 1e-9 &&
      doc.joints.length === 2 &&
      pin1?.jointType === "PinJoint" &&
      pin2?.jointType === "PinJoint" &&
      pin1.parentFrame === "/ground" &&
      pin1.childFrame === "rod1" &&
      pin2.parentFrame === "rod1" &&
      pin2.childFrame === "rod2" &&
      q1Coord !== undefined &&
      q2Coord !== undefined &&
      Math.abs(q1Coord.defaultValue - -Math.PI / 4) < 1e-6 &&
      Math.abs(q2Coord.defaultValue - -Math.PI / 3) < 1e-6;

    const dynamicsValid =
      allFinite &&
      sim.steps === 100 &&
      q1InitErr < 1e-12 &&
      q2InitErr < 1e-12 &&
      (q1Traj?.qdd[0] ?? 0) > 0 &&
      (q2Traj?.qdd[0] ?? 0) > 0 &&
      Number.isFinite(q1Final) &&
      Number.isFinite(q2Final);

    const pass = gravityValid && structureValid && dynamicsValid;

    return [
      {
        language: "opensim",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `bodies=${doc.bodies.length} joints=${doc.joints.length} q1(1s)=${q1Final.toFixed(4)}rad`,
        notes: `model=${doc.modelName} v${doc.version} q2(1s)=${q2Final.toFixed(4)}rad steps=${sim.steps}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          bodies: doc.bodies.length,
          joints: doc.joints.length,
          muscles: doc.muscles.length,
          steps: sim.steps,
          q1Initial: q1Coord?.defaultValue ?? Number.NaN,
          q2Initial: q2Coord?.defaultValue ?? Number.NaN,
          q1Final,
          q2Final,
        },
      },
    ];
  } catch (err) {
    return [errorResult("opensim", caseId, source, t0, err)];
  }
}

// ── Suite 3: RINEX v2.11 (georinex demo.10o) ─────────────────────────────────

async function runRinexSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/geospace-code/georinex/main/src/georinex/tests/data/demo.10o";
  const caseId = "georinex/demo.10o";
  const source = "geospace-code/georinex";

  try {
    const res = await helpers.fetchCachedText("rinex/demo.10o", url, force);
    const doc = parseRinexObs(res.text);
    const docGeneric = parseRinex(res.text);

    const uniqueSats = new Set<string>();
    let obsCount = 0;
    let allObsFinite = true;
    let c1InRange = true;
    let c1Count = 0;

    for (const ep of doc.epochs) {
      for (const sat of ep.satellites) {
        uniqueSats.add(sat.prn);
        for (const [obsType, obs] of Object.entries(sat.observations)) {
          obsCount++;
          if (!Number.isFinite(obs.value)) {
            allObsFinite = false;
          }
          if (obsType === "C1") {
            c1Count++;
            if (obs.value < 1.5e7 || obs.value > 4.5e7) {
              c1InRange = false;
            }
          }
        }
      }
    }

    const approx = doc.header.approxPositionXyz;
    const expectedXyz = { x: 4789028.4701, y: 176610.0133, z: 4195017.031 };
    const posErrM = approx
      ? Math.hypot(approx.x - expectedXyz.x, approx.y - expectedXyz.y, approx.z - expectedXyz.z)
      : Number.POSITIVE_INFINITY;

    const geo = approx ? ecefToGeodetic(approx) : undefined;
    const geoValid =
      geo !== undefined &&
      Number.isFinite(geo.latDeg) &&
      Number.isFinite(geo.lonDeg) &&
      Number.isFinite(geo.altM) &&
      geo.latDeg > 41 &&
      geo.latDeg < 42 &&
      geo.lonDeg > 2 &&
      geo.lonDeg < 3;

    const obsMatchGeneric = doc.epochs.length === docGeneric.epochs.length;
    const obsValid =
      doc.fileType === "O" &&
      Math.abs(doc.header.version - 2.11) < 1e-6 &&
      doc.header.markerName === "MRKR" &&
      doc.header.observationTypes.length === 7 &&
      doc.epochs.length === 2 &&
      doc.epochs[0]?.satellites.length === 14 &&
      doc.epochs[1]?.satellites.length === 8 &&
      uniqueSats.size === 14 &&
      obsCount > 0 &&
      c1Count === 22 &&
      allObsFinite &&
      c1InRange &&
      obsMatchGeneric;

    const pass = obsValid && approx !== undefined && posErrM < 1e-3 && geoValid && doc.parseIssues.length === 0;

    const issueSummary = doc.parseIssues.length > 0 ? `; issue="${doc.parseIssues[0]!.message}"` : "";

    return [
      {
        language: "rinex",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: approx
          ? `epochs=${doc.epochs.length} sats=${uniqueSats.size} posErr=${helpers.formatSci(posErrM)}m`
          : `epochs=${doc.epochs.length} sats=${uniqueSats.size} approxPos=missing`,
        notes: `marker=${doc.header.markerName ?? "?"} v${doc.header.version} obs=${obsCount} issues=${doc.parseIssues.length}${issueSummary}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          version: doc.header.version,
          epochs: doc.epochs.length,
          uniqueSats: uniqueSats.size,
          obsCount,
          c1Count,
          parseIssues: doc.parseIssues.length,
          hasApproxPos: approx !== undefined,
          posErrM: Number.isFinite(posErrM) ? posErrM : -1,
        },
      },
    ];
  } catch (err) {
    return [errorResult("rinex", caseId, source, t0, err)];
  }
}

// ── Suite 4: COMTRADE (python-comtrade sample_ascii.cfg + .dat) ──────────────

async function runComtradeSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const cfgUrl =
    "https://raw.githubusercontent.com/dparrini/python-comtrade/master/tests/sample_files/sample_ascii.cfg";
  const datUrl =
    "https://raw.githubusercontent.com/dparrini/python-comtrade/master/tests/sample_files/sample_ascii.dat";
  const caseId = "comtrade/sample_ascii";
  const source = "dparrini/python-comtrade";

  try {
    const [cfgRes, datRes] = await Promise.all([
      helpers.fetchCachedText("comtrade/sample_ascii.cfg", cfgUrl, force),
      helpers.fetchCachedText("comtrade/sample_ascii.dat", datUrl, force),
    ]);

    const cfg = parseComtradeConfig(cfgRes.text);
    const rec = readComtrade(cfgRes.text, datRes.text);
    const dae = lowerComtradeToDae(rec);

    const times = rec.timeSec ?? rec.timestamps ?? [];
    const nSamples = times.length;
    let monotonicTime = nSamples === 40;
    for (let i = 1; i < nSamples; i++) {
      if (!Number.isFinite(times[i]!) || times[i]! <= times[i - 1]!) {
        monotonicTime = false;
        break;
      }
    }

    const chNames = cfg.analogChannels.map((c) => c.name);
    const ia = getAnalogChannelArray(rec.analogData, "IA", 0);
    const ib = getAnalogChannelArray(rec.analogData, "IB", 1);
    const ic = getAnalogChannelArray(rec.analogData, "IC", 2);
    const i30 = getAnalogChannelArray(rec.analogData, "3I0", 3);

    const computeRms = (arr: Float64Array | number[] | undefined, len?: number): number => {
      if (!arr || arr.length === 0) return Number.NaN;
      const count = len !== undefined ? Math.min(len, arr.length) : arr.length;
      let sumSq = 0;
      for (let i = 0; i < count; i++) {
        const v = arr[i]!;
        if (!Number.isFinite(v)) return Number.NaN;
        sumSq += v * v;
      }
      return Math.sqrt(sumSq / count);
    };

    const rmsIA = computeRms(ia);
    const rmsIB = computeRms(ib);
    const rmsIC = computeRms(ic);
    const rms3I0 = computeRms(i30);

    const phIA = extractPhasor(rec, "IA");
    const phIB = extractPhasor(rec, "IB");
    const phIC = extractPhasor(rec, "IC");
    const ph3I0 = extractPhasor(rec, "3I0");

    // 1200 Hz / 60 Hz = 20 samples per cycle -> 40 - 20 + 1 = 21 sliding DFT points
    const expectedPhasors = 21;
    const phasorsValid =
      phIA.phasors.length === expectedPhasors &&
      phIB.phasors.length === expectedPhasors &&
      phIC.phasors.length === expectedPhasors &&
      ph3I0.phasors.length === expectedPhasors &&
      Number.isFinite(phIA.phasors[0]?.magnitudeRms) &&
      Number.isFinite(phIB.phasors[0]?.magnitudeRms) &&
      Number.isFinite(phIC.phasors[0]?.magnitudeRms) &&
      Number.isFinite(ph3I0.phasors[0]?.magnitudeRms);

    // Check Kirchhoff residual sum: IA + IB + IC = 3I0 (+ 2 * offsetB due to affine offset on 3 summed channels)
    // Quantization tolerance is 1 ADC LSB (= multiplierA).
    const chA = cfg.analogChannels[0];
    const multA = chA?.multiplierA ?? 0;
    const offB = chA?.offsetB ?? 0;
    let maxNeutralErr = Number.POSITIVE_INFINITY;
    if (ia && ib && ic && i30 && ia.length === 40 && ib.length === 40 && ic.length === 40 && i30.length === 40) {
      maxNeutralErr = 0;
      for (let k = 0; k < 40; k++) {
        const err = Math.abs(ia[k]! + ib[k]! + ic[k]! - (i30[k]! + 2 * offB));
        if (err > maxNeutralErr) maxNeutralErr = err;
      }
    }

    const d51A = getDigitalChannelArray(rec.digitalData, "51A", 0);
    const d51B = getDigitalChannelArray(rec.digitalData, "51B", 1);
    const d51C = getDigitalChannelArray(rec.digitalData, "51C", 2);
    const d51N = getDigitalChannelArray(rec.digitalData, "51N", 3);
    const digitalsValid =
      d51A !== undefined &&
      d51B !== undefined &&
      d51C !== undefined &&
      d51N !== undefined &&
      d51A[0] === 0 &&
      d51A[39] === 1 &&
      d51B[0] === 0 &&
      d51B[39] === 1 &&
      d51C[0] === 0 &&
      d51C[39] === 0 &&
      d51N[0] === 0 &&
      d51N[39] === 1;

    const pass =
      cfg.stationName === "SMARTSTATION" &&
      cfg.recordingDeviceId === "IED123" &&
      cfg.standardVersionYear === 2013 &&
      cfg.analogChannels.length === 4 &&
      cfg.digitalChannels.length === 4 &&
      chNames.join(",") === "IA,IB,IC,3I0" &&
      Math.abs(cfg.lineFrequencyHz - 60) < 1e-9 &&
      cfg.samplingRates[0]?.rateHz === 1200 &&
      cfg.dataFormat === "ASCII" &&
      monotonicTime &&
      Number.isFinite(rmsIA) &&
      Number.isFinite(rmsIB) &&
      Number.isFinite(rmsIC) &&
      Number.isFinite(rms3I0) &&
      rmsIA > 17 &&
      rmsIB > 14 &&
      rmsIC < 2 &&
      rms3I0 > 12 &&
      phasorsValid &&
      maxNeutralErr <= multA * 1.0001 &&
      digitalsValid &&
      dae.varCount === 9 &&
      dae.eqCount === 8;

    return [
      {
        language: "comtrade",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `IA_rms=${rmsIA.toFixed(2)}A DFT1=${(phIA.phasors[0]?.magnitudeRms ?? 0).toFixed(2)}A`,
        notes: `samples=${nSamples} 4A/4D neutralErr=${helpers.formatSci(maxNeutralErr)}A dae=${dae.varCount}v/${dae.eqCount}e`,
        durationMs: Math.round(performance.now() - t0),
        cached: cfgRes.cached && datRes.cached,
        metrics: {
          samples: nSamples,
          analogChannels: cfg.analogChannels.length,
          digitalChannels: cfg.digitalChannels.length,
          lineFreqHz: cfg.lineFrequencyHz,
          sampleRateHz: cfg.samplingRates[0]?.rateHz ?? 0,
          rmsIA,
          rmsIB,
          rmsIC,
          rms3I0,
          dftIA0: phIA.phasors[0]?.magnitudeRms ?? Number.NaN,
          maxNeutralErr,
          daeVars: dae.varCount,
          daeEqs: dae.eqCount,
        },
      },
    ];
  } catch (err) {
    return [errorResult("comtrade", caseId, source, t0, err)];
  }
}

// ── Suite 5: OWL 2 (owlapi pizza.owl) ────────────────────────────────────────

async function runOwl2Suite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/owlcs/owlapi/version5/contract/src/test/resources/pizza.owl";
  const caseId = "owlapi/pizza.owl";
  const source = "owlcs/owlapi";

  try {
    const res = await helpers.fetchCachedText("owl2/pizza.owl", url, force);
    const axioms = parseOwl2ToAxioms(res.text, { fileUri: "pizza.owl" });
    const reasoner = new Owl2TableauReasoner(axioms);
    const reasoning = reasoner.checkConsistency();

    const unsatNamed = reasoning.unsatisfiableClasses.filter((c) => c !== "owl:Nothing");
    const pizzaSat = reasoner.isClassSatisfiable(":Pizza");
    const margheritaSat = reasoner.isClassSatisfiable(":Margherita");
    const namedPizzaSat = reasoner.isClassSatisfiable(":NamedPizza");
    const vegPizzaSat = reasoner.isClassSatisfiable(":VegetarianPizza");
    const nonVegPizzaSat = reasoner.isClassSatisfiable(":NonVegetarianPizza");
    const iceCreamSat = reasoner.isClassSatisfiable(":IceCream");
    const cheesyVegSat = reasoner.isClassSatisfiable(":CheeseyVegetableTopping");

    const margheritaSubPizza = reasoner.isSubClassOf(":Margherita", ":Pizza");
    const margheritaSubVeg = reasoner.isSubClassOf(":Margherita", ":VegetarianPizza");
    const margheritaSubNonVeg = reasoner.isSubClassOf(":Margherita", ":NonVegetarianPizza");

    // In the Manchester Pizza ontology, the ontology is consistent, :IceCream and
    // :CheeseyVegetableTopping are deliberately unsatisfiable, and :Pizza/:Margherita/
    // :NamedPizza/:VegetarianPizza/:NonVegetarianPizza must remain satisfiable.
    const pass =
      axioms.length >= 1000 &&
      reasoner.classes.size >= 90 &&
      reasoning.consistent &&
      !iceCreamSat &&
      !cheesyVegSat &&
      pizzaSat &&
      margheritaSat &&
      namedPizzaSat &&
      vegPizzaSat &&
      nonVegPizzaSat &&
      margheritaSubPizza &&
      margheritaSubVeg &&
      !margheritaSubNonVeg;

    return [
      {
        language: "owl2",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `axioms=${axioms.length} unsat=${unsatNamed.length} pizzaSat=${pizzaSat}`,
        notes: `classes=${reasoner.classes.size} consistent=${reasoning.consistent} margheritaSat=${margheritaSat} margheritaSubNonVeg=${margheritaSubNonVeg}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          axioms: axioms.length,
          classes: reasoner.classes.size,
          consistent: reasoning.consistent,
          unsatisfiableCount: unsatNamed.length,
          pizzaSatisfiable: pizzaSat,
          margheritaSatisfiable: margheritaSat,
          iceCreamSatisfiable: iceCreamSat,
          cheesyVegSatisfiable: cheesyVegSat,
          margheritaSubPizza,
          margheritaSubVeg,
          margheritaSubNonVeg,
        },
      },
    ];
  } catch (err) {
    return [errorResult("owl2", caseId, source, t0, err)];
  }
}

export function createPhase5ARunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["obj", (force) => runObjSuite(helpers, force)],
    ["opensim", (force) => runOpensimSuite(helpers, force)],
    ["rinex", (force) => runRinexSuite(helpers, force)],
    ["comtrade", (force) => runComtradeSuite(helpers, force)],
    ["owl2", (force) => runOwl2Suite(helpers, force)],
  ];
}
