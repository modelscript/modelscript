// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 4)
 *
 * Implements Phase 4 public Golden I/O verification suites for:
 *   energyplus, pdb, genbank, stl, jcamp-dx, smiles, molfile, nmea0183, iucr-cif, modflow
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText` (or binary cache
 * for binary STL), runs ModelScript's native parser + solver/evaluator APIs,
 * and verifies mathematical & physical invariants without loosening tolerances.
 */

import fs from "node:fs";
import path from "node:path";

import { parseEnergyPlus, simulateEnergyPlusDesignDay } from "@modelscript/energyplus";
import { analyzeGenbankSequence, parseGenbank } from "@modelscript/genbank";
import { computeMetricTensor, parseCifNumber, parseIucrCif, type UnitCellParams } from "@modelscript/iucr-cif";
import {
  convertSpectrumY,
  findSpectralPeaks,
  integrateBand,
  parseJcampDx,
  savitzkyGolaySmooth,
} from "@modelscript/jcamp-dx";
import { parseModflowPackages, solveGroundwaterFlow } from "@modelscript/modflow";
import { analyzeMolfileDocument, parseMolfileDocument } from "@modelscript/molfile";
import { parseNmea0183, solveNmeaTrack, verifyNmeaChecksum } from "@modelscript/nmea0183";
import { computeRamachandranAngles, parsePdb, solveProteinBiophysics } from "@modelscript/pdb";
import { parseSmiles, solveMolecularProperties } from "@modelscript/smiles";
import { analyzeStlTopology, computeStlMassProperties, parseStl } from "@modelscript/stl";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE4_LANGS = [
  "energyplus",
  "pdb",
  "genbank",
  "stl",
  "jcamp-dx",
  "smiles",
  "molfile",
  "nmea0183",
  "iucr-cif",
  "modflow",
] as const;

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

function isValidBinaryStlBuffer(bytes: Uint8Array): boolean {
  if (bytes.length < 84) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const facetCount = view.getUint32(80, true);
  return bytes.length === 84 + facetCount * 50;
}

async function fetchCachedBinary(
  relCachePath: string,
  url: string,
  force: boolean,
): Promise<{ bytes: Uint8Array; cached: boolean }> {
  const fullPath = path.resolve(CACHE_ROOT, relCachePath);
  if (!force && fs.existsSync(fullPath)) {
    const buf = new Uint8Array(fs.readFileSync(fullPath));
    if (isValidBinaryStlBuffer(buf)) {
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

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

// ── Suite 24: EnergyPlus (NREL 1ZoneUncontrolled.idf Design-Day Thermal Sim) ──

async function runEnergyPlusSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/NREL/EnergyPlus/develop/testfiles/1ZoneUncontrolled.idf";
  const caseId = "nrel/1ZoneUncontrolled.idf";
  const source = "NREL/EnergyPlus";

  try {
    const res = await helpers.fetchCachedText("energyplus/1ZoneUncontrolled.idf", url, force);
    const doc = parseEnergyPlus(res.text, "1ZoneUncontrolled.idf");
    const sim = simulateEnergyPlusDesignDay(doc);

    const zoneName = doc.zones[0]?.name ?? "ZONE ONE";
    let allFinite = sim.trajectory.length === 289;
    let minOutdoor = Infinity;
    let maxOutdoor = -Infinity;

    for (const step of sim.trajectory) {
      const tz = step.zoneTempsC[zoneName];
      const tw = step.wallTempsC[zoneName];
      const qh = step.zoneHvacLoadsW[zoneName];
      if (
        !Number.isFinite(step.outdoorTempC) ||
        !Number.isFinite(step.solarIrradianceWPerM2) ||
        tz === undefined ||
        !Number.isFinite(tz) ||
        tw === undefined ||
        !Number.isFinite(tw) ||
        qh === undefined ||
        !Number.isFinite(qh)
      ) {
        allFinite = false;
      } else {
        if (step.outdoorTempC < minOutdoor) minOutdoor = step.outdoorTempC;
        if (step.outdoorTempC > maxOutdoor) maxOutdoor = step.outdoorTempC;
      }
    }

    const minZoneTemp = sim.minZoneTempsC[zoneName] ?? Number.NaN;
    const maxZoneTemp = sim.maxZoneTempsC[zoneName] ?? Number.NaN;
    const heatingJ = sim.totalHeatingEnergyJ[zoneName] ?? Number.NaN;
    const coolingJ = sim.totalCoolingEnergyJ[zoneName] ?? Number.NaN;
    const degenerateSurfaces = doc.surfaces.filter((s) => s.vertices.length < 3).length;

    // Uncontrolled 1-zone concrete-floor building under 18+/-7 C ambient must parse all 6 surface
    // polygons (>= 3 vertices) and maintain physically realistic indoor temperatures (0..65 C).
    const pass =
      doc.zones.length === 1 &&
      doc.surfaces.length === 6 &&
      doc.constructions.length === 3 &&
      degenerateSurfaces === 0 &&
      allFinite &&
      heatingJ === 0 &&
      coolingJ === 0 &&
      Number.isFinite(minZoneTemp) &&
      Number.isFinite(maxZoneTemp) &&
      minZoneTemp >= 0.0 &&
      maxZoneTemp <= 65.0 &&
      maxZoneTemp > minZoneTemp;

    return [
      {
        language: "energyplus",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T_zone=[${minZoneTemp.toFixed(1)}, ${maxZoneTemp.toFixed(1)}]C degSurf=${degenerateSurfaces}/6`,
        notes: `${sim.trajectory.length} steps, Q_hvac=${heatingJ}/${coolingJ}J, ${degenerateSurfaces}/6 surfaces <3 vertices (v24 Space Name shift)`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          zonesCount: doc.zones.length,
          surfacesCount: doc.surfaces.length,
          degenerateSurfaces,
          stepsCount: sim.trajectory.length,
          minZoneTempC: minZoneTemp,
          maxZoneTempC: maxZoneTemp,
          minOutdoorTempC: minOutdoor,
          maxOutdoorTempC: maxOutdoor,
          totalHeatingEnergyJ: heatingJ,
          totalCoolingEnergyJ: coolingJ,
        },
      },
    ];
  } catch (err) {
    return [errorResult("energyplus", caseId, source, t0, err)];
  }
}

// ── Suite 25: PDB (Biopython 1A8O HIV-1 Capsid CTD Biophysics & Ramachandran) ─

async function runPdbSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/biopython/biopython/master/Tests/PDB/1A8O.pdb";
  const caseId = "biopython/1A8O.pdb";
  const source = "biopython/biopython";

  try {
    const res = await helpers.fetchCachedText("pdb/1A8O.pdb", url, force);
    const structure = parsePdb(res.text);
    const bio = solveProteinBiophysics(structure);
    const rama = computeRamachandranAngles(structure);

    const fluctuationsFinite =
      bio.predictedFluctuations.length === bio.caAtoms.length &&
      bio.predictedFluctuations.every((v) => Number.isFinite(v) && v >= 0);

    const ramaValid =
      rama.length === bio.caAtoms.length &&
      rama.every(
        (r) =>
          (r.phi === null || (Number.isFinite(r.phi) && r.phi >= -180 && r.phi <= 180)) &&
          (r.psi === null || (Number.isFinite(r.psi) && r.psi >= -180 && r.psi <= 180)),
      );

    const pass =
      structure.id === "1A8O" &&
      bio.atomCount === 644 &&
      bio.residueCount === 158 &&
      bio.chainCount === 1 &&
      bio.caAtoms.length === 66 &&
      fluctuationsFinite &&
      ramaValid &&
      Number.isFinite(bio.molecularWeightDa) &&
      bio.molecularWeightDa > 5000 &&
      Number.isFinite(bio.radiusOfGyration) &&
      bio.radiusOfGyration > 8.0 &&
      bio.radiusOfGyration < 25.0 &&
      bio.ramachandranFavoredFraction >= 0.9 &&
      bio.ramachandranOutlierCount === 0 &&
      Number.isFinite(bio.bFactorCorrelation) &&
      bio.bFactorCorrelation > 0;

    return [
      {
        language: "pdb",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Rg=${bio.radiusOfGyration.toFixed(2)}A ramaFav=${(bio.ramachandranFavoredFraction * 100).toFixed(1)}%`,
        notes: `${bio.atomCount} atoms, ${bio.residueCount} res (${bio.caAtoms.length} CA), MW=${bio.molecularWeightDa.toFixed(1)} Da, GNM r_B=${bio.bFactorCorrelation.toFixed(3)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          atomCount: bio.atomCount,
          heavyAtomCount: bio.heavyAtomCount,
          residueCount: bio.residueCount,
          caCount: bio.caAtoms.length,
          molecularWeightDa: bio.molecularWeightDa,
          radiusOfGyrationA: bio.radiusOfGyration,
          ramachandranFavoredFraction: bio.ramachandranFavoredFraction,
          ramachandranOutliers: bio.ramachandranOutlierCount,
          bFactorCorrelation: bio.bFactorCorrelation,
        },
      },
    ];
  } catch (err) {
    return [errorResult("pdb", caseId, source, t0, err)];
  }
}

// ── Suite 26: GenBank (Biopython cor6_6.gb Multi-Record Genomic Analysis) ────

async function runGenbankSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/biopython/biopython/master/Tests/GenBank/cor6_6.gb";
  const caseId = "biopython/cor6_6.gb";
  const source = "biopython/biopython";

  try {
    const res = await helpers.fetchCachedText("genbank/cor6_6.gb", url, force);
    const doc = parseGenbank(res.text);

    let allRecordsValid = doc.records.length === 6;
    let totalBp = 0;
    let totalOrfs = 0;
    let totalSites = 0;

    const analyses = doc.records.map((_, idx) => analyzeGenbankSequence(doc, { recordIndex: idx }));
    for (const a of analyses) {
      totalBp += a.length;
      totalOrfs += a.orfs.length;
      totalSites += a.restrictionSites.length;

      const bc = a.baseCounts;
      const baseSum = bc.A + bc.T + bc.G + bc.C + bc.U + bc.N + bc.other;
      const stdBases = bc.A + bc.T + bc.G + bc.C + bc.U;
      const expectedGcPct = stdBases > 0 ? ((bc.G + bc.C) / stdBases) * 100 : 0;

      if (
        a.length <= 0 ||
        baseSum !== a.length ||
        !Number.isFinite(a.gcPercent) ||
        Math.abs(a.gcPercent - expectedGcPct) > 1e-2 ||
        !Number.isFinite(a.meanCai) ||
        a.meanCai <= 0 ||
        a.meanCai > 1 ||
        !Number.isFinite(a.meltingTemperatureC) ||
        a.meltingTemperatureC <= 0 ||
        !Number.isFinite(a.molecularWeightDsDnaDa) ||
        a.molecularWeightDsDnaDa <= 0
      ) {
        allRecordsValid = false;
      }

      const combSum = a.combinedDigestFragmentSizes.reduce((acc, v) => acc + v, 0);
      if (combSum !== a.length) allRecordsValid = false;

      for (const frags of Object.values(a.digestFragments)) {
        const s = frags.reduce((acc, v) => acc + v, 0);
        if (s !== a.length) allRecordsValid = false;
      }
    }

    const rec0 = analyses[0];
    const pass =
      allRecordsValid &&
      rec0 !== undefined &&
      rec0.locus === "ATCOR66M" &&
      rec0.length === 513 &&
      (rec0.caiByFeature["cor6.6"] ?? 0) > 0;

    return [
      {
        language: "genbank",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `records=${doc.records.length} bp=${totalBp} GC0=${rec0?.gcPercent.toFixed(2) ?? "-"}%`,
        notes: `${rec0?.locus ?? "?"}: ${rec0?.length ?? 0}bp, CAI=${rec0?.meanCai.toFixed(3) ?? "-"}, ${totalOrfs} ORFs, ${totalSites} restriction sites`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          recordsCount: doc.records.length,
          totalLengthBp: totalBp,
          firstLocus: rec0?.locus ?? "",
          firstLengthBp: rec0?.length ?? 0,
          firstGcPercent: rec0?.gcPercent ?? Number.NaN,
          firstMeanCai: rec0?.meanCai ?? Number.NaN,
          totalOrfs,
          totalRestrictionSites: totalSites,
        },
      },
    ];
  } catch (err) {
    return [errorResult("genbank", caseId, source, t0, err)];
  }
}

// ── Suite 27: STL (trimesh unit_cube.STL Binary Mesh Mass & Topology) ────────

async function runStlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/mikedh/trimesh/main/models/unit_cube.STL";
  const caseId = "trimesh/unit_cube.STL";
  const source = "mikedh/trimesh";

  try {
    // unit_cube.STL is a 684-byte binary STL; UTF-8 text decoding corrupts IEEE-754 bytes >= 0x80.
    const res = await fetchCachedBinary("stl/unit_cube.STL", url, force);
    const doc = parseStl(res.bytes);
    const mass = computeStlMassProperties(doc);
    const topo = analyzeStlTopology(doc);

    const volErr = Math.abs(mass.volume - 1.0);
    const areaErr = Math.abs(mass.surfaceArea - 6.0);
    const extentsErr = Math.max(
      Math.abs(mass.boundingBox.extents[0] - 1.0),
      Math.abs(mass.boundingBox.extents[1] - 1.0),
      Math.abs(mass.boundingBox.extents[2] - 1.0),
    );

    const pass =
      doc.format === "binary" &&
      doc.facets.length === 12 &&
      volErr < 1e-6 &&
      areaErr < 1e-6 &&
      extentsErr < 1e-6 &&
      topo.isManifold &&
      topo.isWatertight &&
      topo.vertexCount === 8 &&
      topo.edgeCount === 18 &&
      topo.faceCount === 12 &&
      topo.eulerCharacteristic === 2 &&
      topo.estimatedGenus === 0;

    return [
      {
        language: "stl",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${mass.volume.toFixed(6)} A=${mass.surfaceArea.toFixed(6)} chi=${topo.eulerCharacteristic}`,
        notes: `${doc.format}, ${doc.facets.length} facets, V/E/F=${topo.vertexCount}/${topo.edgeCount}/${topo.faceCount}, watertight=${topo.isWatertight}, errV=${helpers.formatSci(volErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          format: doc.format,
          facets: doc.facets.length,
          volume: mass.volume,
          surfaceArea: mass.surfaceArea,
          vertexCount: topo.vertexCount,
          edgeCount: topo.edgeCount,
          faceCount: topo.faceCount,
          eulerCharacteristic: topo.eulerCharacteristic,
          isManifold: topo.isManifold,
          isWatertight: topo.isWatertight,
        },
      },
    ];
  } catch (err) {
    return [errorResult("stl", caseId, source, t0, err)];
  }
}

// ── Suite 28: JCAMP-DX (nzhagen/jcamp methane.jdx IR Spectroscopy) ───────────

async function runJcampDxSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/nzhagen/jcamp/master/data/infrared_spectra/methane.jdx";
  const caseId = "jcamp/methane.jdx";
  const source = "nzhagen/jcamp";

  try {
    const res = await helpers.fetchCachedText("jcamp-dx/methane.jdx", url, force);
    const doc = parseJcampDx(res.text);
    const block = doc.primary;
    if (!block) {
      throw new Error("No primary JCAMP-DX block parsed");
    }

    const absPoints = convertSpectrumY(block.points, "transmittance", "absorbance");
    const smoothed = savitzkyGolaySmooth(absPoints, 7, 2);
    const peaks = findSpectralPeaks(absPoints, { mode: "maxima", minProminence: 0.1, minDistance: 10 });

    const stretchPeaks = peaks.filter((p) => p.x >= 2950 && p.x <= 3100).sort((a, b) => b.prominence - a.prominence);
    const bendPeaks = peaks.filter((p) => p.x >= 1250 && p.x <= 1360).sort((a, b) => b.prominence - a.prominence);
    const chStretchPeak = stretchPeaks[0];
    const chBendPeak = bendPeaks[0];

    const stretchArea = integrateBand(absPoints, 2800, 3200);
    const bendArea = integrateBand(absPoints, 1200, 1450);

    const smoothedFinite =
      smoothed.length === block.points.length && smoothed.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y));

    const stretchErr = chStretchPeak ? Math.abs(chStretchPeak.x - 3019) : Infinity;
    const bendErr = chBendPeak ? Math.abs(chBendPeak.x - 1306) : Infinity;

    const pass =
      block.parseErrors.length === 0 &&
      block.points.length === 3583 &&
      smoothedFinite &&
      chStretchPeak !== undefined &&
      chBendPeak !== undefined &&
      stretchErr <= 10.0 &&
      bendErr <= 10.0 &&
      Number.isFinite(stretchArea) &&
      Number.isFinite(bendArea) &&
      stretchArea > 20 &&
      bendArea > 20;

    return [
      {
        language: "jcamp-dx",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `nu3=${chStretchPeak?.x.toFixed(1) ?? "-"} nu4=${chBendPeak?.x.toFixed(1) ?? "-"} cm^-1`,
        notes: `${block.points.length} pts, ${peaks.length} peaks, area(2800..3200)=${stretchArea.toFixed(1)}, area(1200..1450)=${bendArea.toFixed(1)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          pointsCount: block.points.length,
          peaksCount: peaks.length,
          chStretchPeakCm1: chStretchPeak?.x ?? Number.NaN,
          chBendPeakCm1: chBendPeak?.x ?? Number.NaN,
          chStretchIntegral: stretchArea,
          chBendIntegral: bendArea,
        },
      },
    ];
  } catch (err) {
    return [errorResult("jcamp-dx", caseId, source, t0, err)];
  }
}

// ── Suite 29: SMILES (DeepChem Delaney ESOL Molecular Properties) ─────────────

async function runSmilesSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/deepchem/deepchem/master/datasets/delaney-processed.csv";
  const caseId = "deepchem/delaney_top10";
  const source = "deepchem/deepchem";

  try {
    const res = await helpers.fetchCachedText("smiles/delaney-processed.csv", url, force);
    const lines = res.text.trim().split(/\r?\n/);
    if (lines.length < 11) {
      throw new Error(`Expected >= 11 CSV lines, found ${lines.length}`);
    }

    let maxMwErr = 0;
    let maxTpsaErr = 0;
    let hbdMatches = 0;
    let ringMatches = 0;
    let tpsaExactMatches = 0;
    const rowsChecked = 10;

    for (let i = 1; i <= rowsChecked; i++) {
      const cols = parseCsvLine(lines[i]!);
      const name = cols[0] ?? `row_${i}`;
      const mwRef = Number(cols[3]);
      const hbdRef = Number(cols[4]);
      const ringsRef = Number(cols[5]);
      const tpsaRef = Number(cols[7]);
      const smilesStr = (cols[9] ?? "").trim();

      const mol = parseSmiles(smilesStr, name);
      const sol = solveMolecularProperties(mol);
      const p = sol.primary;

      const mwErr = Math.abs(p.molecularWeight - mwRef);
      const tpsaErr = Math.abs(p.tpsa - tpsaRef);
      if (mwErr > maxMwErr) maxMwErr = mwErr;
      if (tpsaErr > maxTpsaErr) maxTpsaErr = tpsaErr;
      if (p.hBondDonors === hbdRef) hbdMatches++;
      if (p.ringCount === ringsRef) ringMatches++;
      if (tpsaErr < 0.1) tpsaExactMatches++;
    }

    const pass =
      maxMwErr < 0.05 &&
      hbdMatches === rowsChecked &&
      ringMatches === rowsChecked &&
      tpsaExactMatches === rowsChecked &&
      maxTpsaErr < 0.1;

    return [
      {
        language: "smiles",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `MW_err=${maxMwErr.toFixed(3)}Da HBD=${hbdMatches}/10 TPSA=${tpsaExactMatches}/10`,
        notes: `10 rows: Rings=${ringMatches}/10, maxTpsaErr=${maxTpsaErr.toFixed(2)}A^2 (Dieldrin 3-ring epoxide O=9.23 vs 12.53)`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          rowsChecked,
          maxMwErrDa: maxMwErr,
          hbdExactMatches: hbdMatches,
          ringExactMatches: ringMatches,
          tpsaExactMatches,
          maxTpsaErrA2: maxTpsaErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("smiles", caseId, source, t0, err)];
  }
}

// ── Suite 30: Molfile (RDKit NCI first_200.props.sdf Molecular Analyzer) ──────

async function runMolfileSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/rdkit/rdkit/master/Data/NCI/first_200.props.sdf";
  const caseId = "rdkit/first_200.props.sdf";
  const source = "rdkit/rdkit";

  try {
    const res = await helpers.fetchCachedText("molfile/first_200.props.sdf", url, force);
    const doc = parseMolfileDocument(res.text);
    const analyses = analyzeMolfileDocument(doc);

    let totalParseErrors = 0;
    let comparedAmw = 0;
    let maxMwErr = 0;
    let allFinite = doc.records.length === 200 && analyses.length === 200;

    for (let i = 0; i < doc.records.length; i++) {
      const rec = doc.records[i]!;
      const an = analyses[i]!;
      totalParseErrors += rec.parseErrors.length;
      if (!Number.isFinite(an.molecularWeight) || !Number.isFinite(an.exactMass) || an.heavyAtomCount <= 0) {
        allFinite = false;
      }
      const amwTag = rec.sdfDataItems.find((item) => item.tag === "AMW");
      if (amwTag) {
        const amwRef = Number(amwTag.value);
        if (Number.isFinite(amwRef)) {
          comparedAmw++;
          const diff = Math.abs(an.molecularWeight - amwRef);
          if (diff > maxMwErr) maxMwErr = diff;
        }
      }
    }

    const first = analyses[0];
    const pass =
      allFinite &&
      totalParseErrors === 0 &&
      comparedAmw === 200 &&
      maxMwErr < 0.05 &&
      first !== undefined &&
      first.formula === "C7H6O2" &&
      first.heavyAtomCount === 9 &&
      first.ringCount === 1;

    return [
      {
        language: "molfile",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `mols=${doc.records.length} maxAMW_err=${maxMwErr.toFixed(4)}Da`,
        notes: `200/200 AMW matched (<0.05 Da), first=${first?.formula ?? "?"} MW=${first?.molecularWeight.toFixed(2) ?? "-"}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          recordsCount: doc.records.length,
          parseErrors: totalParseErrors,
          comparedAmwCount: comparedAmw,
          maxAmwErrDa: maxMwErr,
          firstFormula: first?.formula ?? "",
          firstMwDa: first?.molecularWeight ?? Number.NaN,
        },
      },
    ];
  } catch (err) {
    return [errorResult("molfile", caseId, source, t0, err)];
  }
}

// ── Suite 31: NMEA 0183 (pynmea2 data.log Checksum, Parsing & Geodesy) ───────

async function runNmea0183Suite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/Knio/pynmea2/master/examples/data.log";
  const caseId = "pynmea2/data.log";
  const source = "Knio/pynmea2";

  try {
    const res = await helpers.fetchCachedText("nmea0183/data.log", url, force);
    const doc = parseNmea0183(res.text);
    const track = solveNmeaTrack(doc);

    const nonEmptyLines = res.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));

    let verifiedChecksums = 0;
    for (const line of nonEmptyLines) {
      if (verifyNmeaChecksum(line).valid) verifiedChecksums++;
    }

    const gga = doc.sentences.find((s) => s.payload.kind === "GGA");
    const mwv = doc.sentences.find((s) => s.payload.kind === "MWV");
    const ggaPayload = gga?.payload.kind === "GGA" ? gga.payload : undefined;
    const mwvPayload = mwv?.payload.kind === "MWV" ? mwv.payload : undefined;

    const expectedLat = -(19 + 29.045 / 60);
    const expectedLon = 24 + 10.506 / 60;
    const latErr = ggaPayload?.latitudeDeg !== undefined ? Math.abs(ggaPayload.latitudeDeg - expectedLat) : Infinity;
    const lonErr = ggaPayload?.longitudeDeg !== undefined ? Math.abs(ggaPayload.longitudeDeg - expectedLon) : Infinity;

    const epoch0 = track.epochs[0];
    const ecefR = epoch0 ? Math.hypot(epoch0.ecef.x, epoch0.ecef.y, epoch0.ecef.z) : Number.NaN;

    const pass =
      doc.sentences.length === 4 &&
      doc.parseErrors.length === 1 &&
      doc.parseErrors[0]?.raw === "foobar" &&
      verifiedChecksums === 4 &&
      doc.sentences.every((s) => s.checksumValid) &&
      !verifyNmeaChecksum("foobar").valid &&
      ggaPayload?.utcRaw === "184353.07" &&
      latErr < 1e-6 &&
      lonErr < 1e-6 &&
      ggaPayload?.altitudeM === 100 &&
      mwvPayload?.windAngleDeg === 271 &&
      mwvPayload?.windSpeed === 0.2 &&
      track.epochs.length === 1 &&
      Number.isFinite(ecefR) &&
      ecefR > 6356000 &&
      ecefR < 6379000;

    return [
      {
        language: "nmea0183",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `valid=${verifiedChecksums}/4 lat=${ggaPayload?.latitudeDeg?.toFixed(4) ?? "-"} lon=${ggaPayload?.longitudeDeg?.toFixed(4) ?? "-"}`,
        notes: `${doc.sentences.length} sentences (${doc.formatters.join(",")}), ${doc.parseErrors.length} expected parseErr ('foobar'), UTC=${ggaPayload?.utcRaw ?? "-"}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          sentencesCount: doc.sentences.length,
          parseErrors: doc.parseErrors.length,
          verifiedChecksums,
          ggaUtcRaw: ggaPayload?.utcRaw ?? "",
          ggaLatDeg: ggaPayload?.latitudeDeg ?? Number.NaN,
          ggaLonDeg: ggaPayload?.longitudeDeg ?? Number.NaN,
          mwvWindAngleDeg: mwvPayload?.windAngleDeg ?? Number.NaN,
          ecefRadiusM: ecefR,
        },
      },
    ];
  } catch (err) {
    return [errorResult("nmea0183", caseId, source, t0, err)];
  }
}

// ── Suite 32: IUCr CIF (Biopython 1A8O.cif Metric Tensor & Cell Volume) ──────

async function runIucrCifSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/biopython/biopython/master/Tests/PDB/1A8O.cif";
  const caseId = "biopython/1A8O.cif";
  const source = "biopython/biopython";

  try {
    const res = await helpers.fetchCachedText("iucr-cif/1A8O.cif", url, force);
    const doc = parseIucrCif(res.text);
    const block = doc.blocks[0];
    if (!block) {
      throw new Error("No CIF data block parsed");
    }

    const readNumTag = (...names: string[]): number | undefined => {
      for (const name of names) {
        const entry = block.tags.get(name.toLowerCase());
        if (entry?.value.numeric) return entry.value.numeric.value;
        if (entry?.value.value) {
          const parsed = parseCifNumber(entry.value.value);
          if (parsed) return parsed.value;
        }
      }
      return undefined;
    };

    const a = readNumTag("_cell_length_a", "_cell.length_a");
    const b = readNumTag("_cell_length_b", "_cell.length_b");
    const c = readNumTag("_cell_length_c", "_cell.length_c");
    const alpha = readNumTag("_cell_angle_alpha", "_cell.angle_alpha");
    const beta = readNumTag("_cell_angle_beta", "_cell.angle_beta");
    const gamma = readNumTag("_cell_angle_gamma", "_cell.angle_gamma");

    if (
      a === undefined ||
      b === undefined ||
      c === undefined ||
      alpha === undefined ||
      beta === undefined ||
      gamma === undefined
    ) {
      throw new Error("Missing unit cell parameters in CIF block");
    }

    const cell: UnitCellParams = { a, b, c, alpha, beta, gamma };
    const metric = computeMetricTensor(cell);

    const deg2rad = Math.PI / 180;
    const ca = Math.cos(alpha * deg2rad);
    const cb = Math.cos(beta * deg2rad);
    const cg = Math.cos(gamma * deg2rad);
    const analyticalVol = a * b * c * Math.sqrt(1 - ca * ca - cb * cb - cg * cg + 2 * ca * cb * cg);
    const volErr = Math.abs(metric.volume - analyticalVol);
    const detErr = Math.abs(metric.detG - analyticalVol * analyticalVol);

    const pass =
      doc.errors.length === 0 &&
      Math.abs(a - 41.98) < 1e-6 &&
      Math.abs(b - 41.98) < 1e-6 &&
      Math.abs(c - 88.92) < 1e-6 &&
      metric.crystalSystem === "tetragonal" &&
      volErr < 1e-9 &&
      detErr < 1e-6;

    return [
      {
        language: "iucr-cif",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${metric.volume.toFixed(2)}A^3 err=${helpers.formatSci(volErr)}`,
        notes: `${metric.crystalSystem} (${a}x${b}x${c} A), det(G)=${metric.detG.toFixed(1)}, block=${block.name}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          a,
          b,
          c,
          alpha,
          beta,
          gamma,
          crystalSystem: metric.crystalSystem,
          metricVolumeA3: metric.volume,
          analyticalVolumeA3: analyticalVol,
          volumeErrA3: volErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("iucr-cif", caseId, source, t0, err)];
  }
}

// ── Suite 33: MODFLOW (USGS MF6 test001a_Tharmonic Unconfined Flow) ─────────

function parseMf6LstHeadsAndBudget(lstText: string): {
  heads: number[];
  totalIn: number;
  totalOut: number;
} {
  const headMatch = lstText.match(/HEAD IN LAYER\s+1\s+AT END OF TIME STEP[\s\S]*?\.{10,}\r?\n\s*1\s+([^\r\n]+)/);
  const heads = headMatch
    ? headMatch[1]!
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((n) => Number.isFinite(n))
    : [];
  const inMatch = lstText.match(/TOTAL IN\s*=\s*([0-9.Ee+-]+)/);
  const outMatch = lstText.match(/TOTAL OUT\s*=\s*([0-9.Ee+-]+)/);
  return {
    heads,
    totalIn: inMatch ? Number(inMatch[1]) : Number.NaN,
    totalOut: outMatch ? Number(outMatch[1]) : Number.NaN,
  };
}

async function runModflowSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const base = "https://raw.githubusercontent.com/modflowpy/flopy/develop/examples/data/mf6/test001a_Tharmonic";
  const caseId = "flopy/mf6/test001a_Tharmonic";
  const source = "modflowpy/flopy (USGS MF6)";

  try {
    const [disRes, npfRes, icRes, chdRes, lstRes] = await Promise.all([
      helpers.fetchCachedText("modflow/test001a_Tharmonic/flow15.dis", `${base}/flow15.dis`, force),
      helpers.fetchCachedText("modflow/test001a_Tharmonic/flow15.npf", `${base}/flow15.npf`, force),
      helpers.fetchCachedText("modflow/test001a_Tharmonic/flow15.ic", `${base}/flow15.ic`, force),
      helpers.fetchCachedText("modflow/test001a_Tharmonic/flow15_constant.chd", `${base}/flow15_constant.chd`, force),
      helpers.fetchCachedText("modflow/test001a_Tharmonic/flow15.lst", `${base}/flow15.lst`, force),
    ]);

    const model = parseModflowPackages(
      {
        dis: disRes.text,
        npf: npfRes.text,
        ic: icRes.text,
        chd: chdRes.text,
      },
      "flow15",
    );

    const bal = solveGroundwaterFlow(model);
    const ref = parseMf6LstHeadsAndBudget(lstRes.text);
    const totalCells = model.dis.nlay * model.dis.nrow * model.dis.ncol;
    const solvedHeads = bal.heads?.[0]?.[0] ?? [];

    let maxHeadDiff = Number.POSITIVE_INFINITY;
    if (ref.heads.length === totalCells && solvedHeads.length === totalCells) {
      maxHeadDiff = 0;
      for (let i = 0; i < totalCells; i++) {
        const diff = Math.abs(solvedHeads[i]! - ref.heads[i]!);
        if (diff > maxHeadDiff) maxHeadDiff = diff;
      }
    }

    const totalIn = bal.totalIn ?? 0;
    const totalOut = bal.totalOut ?? 0;
    const massImbalance = Math.abs(totalIn - totalOut);
    const budgetRelErr =
      Number.isFinite(ref.totalIn) && ref.totalIn > 0
        ? Math.abs(totalIn - ref.totalIn) / ref.totalIn
        : Number.POSITIVE_INFINITY;

    const pass =
      model.dis.nlay === 1 &&
      model.dis.nrow === 1 &&
      model.dis.ncol === 10 &&
      model.npf.k === 10 &&
      model.npf.icelltype === 1 &&
      model.chds.length === 2 &&
      bal.converged === true &&
      bal.cellBudgets.length === totalCells &&
      (bal.maxResidual ?? Number.POSITIVE_INFINITY) < 1e-8 &&
      massImbalance < 1e-8 &&
      maxHeadDiff < 0.001 &&
      budgetRelErr < 1e-5;

    return [
      {
        language: "modflow",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Q=${totalIn.toFixed(2)} maxHeadErr=${maxHeadDiff.toExponential(2)}m`,
        notes: `${model.dis.nlay}x${model.dis.nrow}x${model.dis.ncol} unconfined harmonic MF6; budgetErr=${budgetRelErr.toExponential(2)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: disRes.cached && npfRes.cached && icRes.cached && chdRes.cached && lstRes.cached,
        metrics: {
          cells: totalCells,
          totalIn,
          totalOut,
          refTotalIn: ref.totalIn,
          maxHeadDiff,
          budgetRelErr,
          maxResidual: bal.maxResidual ?? -1,
          massImbalance,
          iterations: bal.iterations ?? 0,
        },
      },
    ];
  } catch (err) {
    return [errorResult("modflow", caseId, source, t0, err)];
  }
}

export function createPhase4Runners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["energyplus", (force) => runEnergyPlusSuite(helpers, force)],
    ["pdb", (force) => runPdbSuite(helpers, force)],
    ["genbank", (force) => runGenbankSuite(helpers, force)],
    ["stl", (force) => runStlSuite(helpers, force)],
    ["jcamp-dx", (force) => runJcampDxSuite(helpers, force)],
    ["smiles", (force) => runSmilesSuite(helpers, force)],
    ["molfile", (force) => runMolfileSuite(helpers, force)],
    ["nmea0183", (force) => runNmea0183Suite(helpers, force)],
    ["iucr-cif", (force) => runIucrCifSuite(helpers, force)],
    ["modflow", (force) => runModflowSuite(helpers, force)],
  ];
}
