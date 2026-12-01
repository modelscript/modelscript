// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 6B)
 *
 * Implements Phase 6B public Golden I/O verification suites for binary scientific formats:
 *   segy, nifti, netcdf
 *
 * Each suite fetches real, publicly available binary benchmark inputs into
 * `.cache/golden-io/<lang>/...` as raw bytes (without UTF-8 decoding), runs
 * ModelScript's native parser + solver/evaluator APIs, and verifies
 * mathematical & physical invariants without loosening tolerances.
 */

import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import {
  NC_DEFAULT_FILL,
  computeFieldStats,
  computeVariableShape,
  isNetcdfBinary,
  parseNetcdf,
  sliceVariable,
  unpackVariableValues,
} from "@modelscript/netcdf";
import { computeSformAffineDeterminant, lintNiftiDocument, parseNifti, voxelToWorldRAS } from "@modelscript/nifti";
import { SEGY_REEL_HEADER_BYTES, computeAmplitudePhaseSpectrum, decodeSegyBuffer } from "@modelscript/segy";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE6B_LANGS = ["segy", "nifti", "netcdf"] as const;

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
  if (validator && !validator(bytes)) {
    throw new Error(`Downloaded binary payload failed validation for ${relCachePath} (${bytes.length} bytes)`);
  }
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, bytes);
  return { bytes, cached: false };
}

function isValidSegyBinary(bytes: Uint8Array): boolean {
  return bytes.length >= SEGY_REEL_HEADER_BYTES;
}

function isGzipBuffer(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

// ── Suite 6B-1: SEG-Y (equinor/segyio small.sgy 3D Poststack Seismic Volume) ─

async function runSegySuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/equinor/segyio/master/test-data/small.sgy";
  const caseId = "segyio/small.sgy";
  const source = "equinor/segyio";

  try {
    const res = await fetchCachedBinary("segy/small.sgy", url, force, isValidSegyBinary);
    const segy = decodeSegyBuffer(res.bytes);
    const bh = segy.binaryHeader;
    const dtSec = bh.sampleIntervalUs / 1e6;

    let allSamplesFinite = segy.traces.length > 0 && dtSec > 0;
    let allSpectraFinite = segy.traces.length > 0;
    let totalSamples = 0;
    let sumSqAll = 0;
    let maxPeakFreqHz = 0;
    let minTraceRms = Number.POSITIVE_INFINITY;
    let maxTraceRms = 0;

    for (const trace of segy.traces) {
      if (trace.samples.length !== bh.samplesPerTrace) {
        allSamplesFinite = false;
      }
      let traceSumSq = 0;
      for (let i = 0; i < trace.samples.length; i++) {
        const v = trace.samples[i]!;
        if (!Number.isFinite(v)) {
          allSamplesFinite = false;
        } else {
          traceSumSq += v * v;
          sumSqAll += v * v;
          totalSamples++;
        }
      }
      const traceRms = trace.samples.length > 0 ? Math.sqrt(traceSumSq / trace.samples.length) : Number.NaN;
      if (!Number.isFinite(traceRms)) {
        allSamplesFinite = false;
      } else {
        if (traceRms < minTraceRms) minTraceRms = traceRms;
        if (traceRms > maxTraceRms) maxTraceRms = traceRms;
      }

      const spec = computeAmplitudePhaseSpectrum(trace.samples, dtSec);
      if (!Number.isFinite(spec.peakFrequencyHz) || !Number.isFinite(spec.peakAmplitude) || spec.peakAmplitude <= 0) {
        allSpectraFinite = false;
      } else if (spec.peakFrequencyHz > maxPeakFreqHz) {
        maxPeakFreqHz = spec.peakFrequencyHz;
      }
      for (let k = 0; k < spec.frequenciesHz.length; k++) {
        if (
          !Number.isFinite(spec.frequenciesHz[k]!) ||
          !Number.isFinite(spec.amplitude[k]!) ||
          !Number.isFinite(spec.phaseRad[k]!)
        ) {
          allSpectraFinite = false;
        }
      }
    }

    const firstTrace = segy.traces[0];
    const lastTrace = segy.traces[segy.traces.length - 1];
    const firstSpec = firstTrace ? computeAmplitudePhaseSpectrum(firstTrace.samples, dtSec) : undefined;
    const rmsAll = totalSamples > 0 ? Math.sqrt(sumSqAll / totalSamples) : Number.NaN;
    const nyquistHz = firstSpec
      ? (firstSpec.frequenciesHz[firstSpec.frequenciesHz.length - 1] ?? Number.NaN)
      : Number.NaN;

    const pass =
      segy.streamIssues.length === 0 &&
      res.bytes.length === 14600 &&
      segy.textualHeader.encoding === "ebcdic" &&
      segy.textualHeader.cards.length === 40 &&
      segy.textualHeader.rawText.includes("libsegyio") &&
      bh.sampleFormatCode === 1 &&
      bh.sampleIntervalUs === 4000 &&
      bh.samplesPerTrace === 50 &&
      bh.tracesPerEnsemble === 25 &&
      segy.traces.length === 25 &&
      totalSamples === 1250 &&
      allSamplesFinite &&
      allSpectraFinite &&
      firstTrace?.header.inline3D === 1 &&
      firstTrace?.header.crossline3D === 20 &&
      lastTrace?.header.inline3D === 5 &&
      lastTrace?.header.crossline3D === 24 &&
      Math.abs(nyquistHz - 125) < 1e-9 &&
      firstSpec !== undefined &&
      firstSpec.peakFrequencyHz === 0 &&
      Math.abs(firstSpec.peakAmplitude - 60.01223) < 1e-3 &&
      Math.abs(rmsAll - 3.517126) < 1e-4 &&
      Math.abs(minTraceRms - 1.200245) < 1e-4 &&
      Math.abs(maxTraceRms - 5.240245) < 1e-4;

    return [
      {
        language: "segy",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `traces=${segy.traces.length} dt=${bh.sampleIntervalUs}us rms=${rmsAll.toFixed(4)} fPeak=${firstSpec?.peakFrequencyHz ?? -1}Hz`,
        notes: `${res.bytes.length}B EBCDIC IBM-F32, ${segy.traces.length}x${bh.samplesPerTrace} samples, nyquist=${nyquistHz}Hz, peakAmp0=${helpers.formatSci(firstSpec?.peakAmplitude ?? Number.NaN)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          binaryBytes: res.bytes.length,
          traceCount: segy.traces.length,
          samplesPerTrace: bh.samplesPerTrace,
          sampleIntervalUs: bh.sampleIntervalUs,
          sampleFormatCode: bh.sampleFormatCode,
          totalSamples,
          rmsAmplitude: rmsAll,
          minTraceRms,
          maxTraceRms,
          peakFrequencyHz: maxPeakFreqHz,
          firstTracePeakAmplitude: firstSpec?.peakAmplitude ?? Number.NaN,
          nyquistHz,
        },
      },
    ];
  } catch (err) {
    return [errorResult("segy", caseId, source, t0, err)];
  }
}

// ── Suite 6B-2: NIfTI-1 (nipy/nibabel example4d.nii.gz 4D MRI Volume) ────────

async function runNiftiSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/nipy/nibabel/master/nibabel/tests/data/example4d.nii.gz";
  const caseId = "nibabel/example4d.nii.gz";
  const source = "nipy/nibabel";

  try {
    const res = await fetchCachedBinary("nifti/example4d.nii.gz", url, force, isGzipBuffer);
    const niiBytes = new Uint8Array(gunzipSync(res.bytes));
    const doc = parseNifti(niiBytes, "example4d.nii");
    const h = doc.header;

    const detSform = computeSformAffineDeterminant(h);
    const diagnostics = lintNiftiDocument(doc);
    const originRas = voxelToWorldRAS(h, 0, 0, 0);

    const ndim = h.dim[0];
    const nx = h.dim[1];
    const ny = h.dim[2];
    const nz = h.dim[3];
    const nt = h.dim[4];
    const expectedVoxels = nx * ny * nz * nt;

    let finiteCount = 0;
    let minIntensity = Number.POSITIVE_INFINITY;
    let maxIntensity = Number.NEGATIVE_INFINITY;
    let sumIntensity = 0;
    for (let i = 0; i < doc.voxels.length; i++) {
      const v = doc.voxels[i]!;
      if (!Number.isFinite(v)) continue;
      finiteCount++;
      if (v < minIntensity) minIntensity = v;
      if (v > maxIntensity) maxIntensity = v;
      sumIntensity += v;
    }
    const meanIntensity = finiteCount > 0 ? sumIntensity / finiteCount : Number.NaN;
    const voxelVolumeMm3 = h.pixdim[1] * h.pixdim[2] * h.pixdim[3];
    const originErr = Math.hypot(originRas[0] - h.srowX[3], originRas[1] - h.srowY[3], originRas[2] - h.srowZ[3]);

    const pass =
      doc.format === "nifti1" &&
      h.sizeofHdr === 348 &&
      h.magic === "n+1" &&
      h.datatypeCode === 4 &&
      h.bitpix === 16 &&
      ndim === 4 &&
      nx === 128 &&
      ny === 96 &&
      nz === 24 &&
      nt === 2 &&
      doc.hasExplicitVoxelPayload &&
      doc.voxels.length === expectedVoxels &&
      finiteCount === expectedVoxels &&
      h.pixdim[0] === -1 &&
      h.pixdim[1] === 2 &&
      h.pixdim[2] === 2 &&
      Math.abs(h.pixdim[3] - 2.2) < 1e-5 &&
      h.pixdim[4] === 2000 &&
      h.sformCode === 1 &&
      h.qformCode === 1 &&
      Number.isFinite(detSform) &&
      detSform < 0 &&
      Math.abs(Math.abs(detSform) - voxelVolumeMm3) < 1e-4 &&
      diagnostics.length === 0 &&
      originErr < 1e-12 &&
      minIntensity === 0 &&
      maxIntensity === 1162 &&
      Math.abs(meanIntensity - 172.908115) < 1e-4;

    return [
      {
        language: "nifti",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `dim=${nx}x${ny}x${nz}x${nt} det=${detSform.toFixed(4)} range=[${minIntensity},${maxIntensity}]`,
        notes: `${res.bytes.length}B gz -> ${niiBytes.length}B nii, INT16 pixdim=(${h.pixdim[1]},${h.pixdim[2]},${h.pixdim[3].toFixed(2)},${h.pixdim[4]}), mean=${helpers.formatSci(meanIntensity)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          compressedBytes: res.bytes.length,
          uncompressedBytes: niiBytes.length,
          ndim,
          nx,
          ny,
          nz,
          nt,
          voxelCount: doc.voxels.length,
          dxMm: h.pixdim[1],
          dyMm: h.pixdim[2],
          dzMm: h.pixdim[3],
          dtMs: h.pixdim[4],
          sformDeterminant: detSform,
          minIntensity,
          maxIntensity,
          meanIntensity,
          lintCount: diagnostics.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("nifti", caseId, source, t0, err)];
  }
}

// ── Suite 6B-3: NetCDF Classic (pydata/xarray example_1.nc Atmospheric Grid) ─

async function runNetcdfSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/pydata/xarray/main/xarray/tests/data/example_1.nc";
  const caseId = "xarray/example_1.nc";
  const source = "pydata/xarray";

  try {
    const res = await fetchCachedBinary("netcdf/example_1.nc", url, force, isNetcdfBinary);
    const dataset = parseNetcdf(res.bytes, "example_1.nc");

    const dimByName = new Map(dataset.dimensions.map((d) => [d.name, d]));
    const varByName = new Map(dataset.variables.map((v) => [v.name, v]));

    let allVarsValid = dataset.variables.length === 6;
    for (const v of dataset.variables) {
      const shape = computeVariableShape(dataset, v);
      const expectedLen = shape.reduce((acc, s) => acc * s, 1);
      const unpacked = unpackVariableValues(v);
      const stats = computeFieldStats(unpacked);
      if (
        unpacked.length !== expectedLen ||
        stats.count !== expectedLen ||
        stats.validCount !== expectedLen ||
        !Number.isFinite(stats.min) ||
        !Number.isFinite(stats.max) ||
        !Number.isFinite(stats.mean) ||
        !Number.isFinite(stats.rms)
      ) {
        allVarsValid = false;
      }
    }

    const tempVar = varByName.get("temp");
    const rhVar = varByName.get("rh");
    const latVar = varByName.get("lat");
    const lonVar = varByName.get("lon");
    const levelVar = varByName.get("level");
    const timeVar = varByName.get("time");

    const tempShape = tempVar ? computeVariableShape(dataset, tempVar) : [];
    const rhShape = rhVar ? computeVariableShape(dataset, rhVar) : [];
    const rhSlice = sliceVariable(dataset, "rh", [0, ":", ":"]);
    const rhStats = computeFieldStats(rhSlice.data);
    const latStats = latVar ? computeFieldStats(unpackVariableValues(latVar)) : undefined;
    const lonStats = lonVar ? computeFieldStats(unpackVariableValues(lonVar)) : undefined;
    const levelStats = levelVar ? computeFieldStats(unpackVariableValues(levelVar)) : undefined;
    const timeStats = timeVar ? computeFieldStats(unpackVariableValues(timeVar)) : undefined;
    const tempDefaultFillStats = tempVar
      ? computeFieldStats(unpackVariableValues(tempVar), NC_DEFAULT_FILL[tempVar.type])
      : undefined;

    const dimsValid =
      dataset.dimensions.length === 4 &&
      dimByName.get("lat")?.size === 5 &&
      dimByName.get("lon")?.size === 10 &&
      dimByName.get("level")?.size === 4 &&
      dimByName.get("time")?.size === 1 &&
      dimByName.get("time")?.isUnlimited === true;

    const shapesValid =
      tempShape.join("x") === "1x4x5x10" && rhShape.join("x") === "1x5x10" && rhSlice.shape.join("x") === "5x10";

    const statsValid =
      rhStats.count === 50 &&
      rhStats.validCount === 50 &&
      rhStats.missingCount === 0 &&
      rhStats.min === 0 &&
      Math.abs(rhStats.max - 0.9) < 1e-6 &&
      Math.abs(rhStats.mean - 0.43) < 1e-6 &&
      Math.abs(rhStats.rms - 0.5132251) < 1e-5 &&
      latStats?.min === 20 &&
      latStats?.max === 60 &&
      latStats?.mean === 40 &&
      lonStats?.min === -160 &&
      lonStats?.max === -15 &&
      lonStats?.mean === -77 &&
      levelStats?.min === 500 &&
      levelStats?.max === 1000 &&
      levelStats?.mean === 762.5 &&
      timeStats?.min === 12 &&
      timeStats?.max === 12 &&
      tempDefaultFillStats?.count === 200 &&
      tempDefaultFillStats?.missingCount === 200;

    const pass =
      dataset.format === "classic" &&
      dataset.sourceFormat === "binary" &&
      dataset.parseErrors.length === 0 &&
      dimsValid &&
      shapesValid &&
      allVarsValid &&
      statsValid;

    return [
      {
        language: "netcdf",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `dims=${dataset.dimensions.length} vars=${dataset.variables.length} rhMean=${rhStats.mean.toFixed(4)} rhRms=${rhStats.rms.toFixed(4)}`,
        notes: `${res.bytes.length}B CDF1, temp=[${tempShape.join("x")}] (NC_FILL_FLOAT), rh=[${rhShape.join("x")}] [${rhStats.min},${rhStats.max.toFixed(2)}], std=${helpers.formatSci(rhStats.std)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          binaryBytes: res.bytes.length,
          dimensionCount: dataset.dimensions.length,
          variableCount: dataset.variables.length,
          tempElements: tempDefaultFillStats?.count ?? 0,
          rhValidCount: rhStats.validCount,
          rhMin: rhStats.min,
          rhMax: rhStats.max,
          rhMean: rhStats.mean,
          rhStd: rhStats.std,
          rhRms: rhStats.rms,
          latMin: latStats?.min ?? Number.NaN,
          latMax: latStats?.max ?? Number.NaN,
          lonMin: lonStats?.min ?? Number.NaN,
          lonMax: lonStats?.max ?? Number.NaN,
        },
      },
    ];
  } catch (err) {
    return [errorResult("netcdf", caseId, source, t0, err)];
  }
}

export function createPhase6BRunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["segy", (force) => runSegySuite(helpers, force)],
    ["nifti", (force) => runNiftiSuite(helpers, force)],
    ["netcdf", (force) => runNetcdfSuite(helpers, force)],
  ];
}
