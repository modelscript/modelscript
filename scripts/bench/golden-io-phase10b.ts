// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 10B)
 *
 * Implements Phase 10B public Golden I/O verification suites for:
 *   mlxtran, bufr, igtl
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText` or `fetchCachedBinary`,
 * runs ModelScript's native parser + linter + solver/simulator APIs, and verifies
 * mathematical, physical, and semantic invariants without loosening tolerances
 * or masking real parser/solver bugs.
 */

import fs from "node:fs";
import path from "node:path";

import { lintBufr, parseBufr } from "@modelscript/bufr";
import {
  computeOrthogonalityError,
  computeRotationDeterminant,
  lintIgtlDocument,
  parseIgtl,
  type Matrix4x4,
} from "@modelscript/igtl";
import { lintMlxtran, lowerMlxtranToDae, parseMlxtran, solveMlxtranPk } from "@modelscript/mlxtran";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE10B_LANGS = ["mlxtran", "bufr", "igtl"] as const;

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

function isValidBufrBinary(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const magic = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  const trailer = String.fromCharCode(
    bytes[bytes.length - 4]!,
    bytes[bytes.length - 3]!,
    bytes[bytes.length - 2]!,
    bytes[bytes.length - 1]!,
  );
  return magic === "BUFR" && trailer === "7777";
}

// ── Suite 10B-1: MLXTRAN (nlmixr2/babelmixr2 Monolix PK/PD Structural Model) ──

async function runMlxtranSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/nlmixr2/babelmixr2/main/vignettes/articles/pk.turnover.emax3-monolix.txt",
    "https://cdn.jsdelivr.net/gh/nlmixr2/babelmixr2@main/vignettes/articles/pk.turnover.emax3-monolix.txt",
  ] as const;
  const caseId = "babelmixr2/pk.turnover.emax3-monolix.txt";
  const source = "nlmixr2/babelmixr2";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "mlxtran/pk.turnover.emax3-monolix.txt", urls, force);

    const doc = parseMlxtran(res.text);
    const diags = lintMlxtran(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const dae = lowerMlxtranToDae(doc, { defaultDose: 100.0 });

    const expectedInputs = ["ktr", "ka", "cl", "v", "emax", "ec50", "kout", "e0"];
    const parsedInputNames = doc.model.inputs.map((inp) => inp.name);
    const inputsMatch =
      parsedInputNames.length === expectedInputs.length &&
      expectedInputs.every((name, idx) => parsedInputNames[idx] === name);

    const derivativeEqs = doc.model.equations.filter((eq) => eq.isDerivative);
    const hasExpectedStates = ["depot", "gut", "center", "effect"].every((st) =>
      derivativeEqs.some((eq) => eq.stateName === st),
    );
    const hasCompartmentMacro = doc.model.macros.some(
      (m) => m.kind === "compartment" && m.params["amount"] === "depot",
    );
    const hasDepotMacro = doc.model.macros.some((m) => m.kind === "depot" && m.params["target"] === "depot");
    const outputsMatch =
      doc.model.outputs.length === 2 &&
      doc.model.outputs[0] === "rx_pred_cp" &&
      doc.model.outputs[1] === "rx_pred_effect";

    // Simulate 1-compartment oral PK trajectory and verify against exact Bateman analytical solution
    const tEnd = 24.0;
    const dt = 0.01;
    const ka = 1.0;
    const v = 10.0;
    const cl = 2.0;
    const ke = cl / v;
    const dose1 = 100.0;
    const dose2 = 200.0;

    const sim100 = solveMlxtranPk(doc, {
      tEnd,
      dt,
      dose: dose1,
      params: { ka, v, cl },
    });
    const sim200 = solveMlxtranPk(doc, {
      tEnd,
      dt,
      dose: dose2,
      params: { ka, v, cl },
    });

    const exactTmax = Math.log(ka / ke) / (ka - ke);
    const exactCmax = ((dose1 * ka) / (v * (ka - ke))) * (Math.exp(-ke * exactTmax) - Math.exp(-ka * exactTmax));
    const exactAuc24 =
      ((dose1 * ka) / (v * (ka - ke))) * ((1 - Math.exp(-ke * tEnd)) / ke - (1 - Math.exp(-ka * tEnd)) / ka);
    const exactHalfLife = Math.LN2 / ke;

    const cmaxRelErr = relErr(sim100.cmax, exactCmax);
    const aucRelErr = relErr(sim100.auc, exactAuc24);
    const tmaxAbsErr = Math.abs(sim100.tmax - exactTmax);
    const halfLifeRelErr = relErr(sim100.halfLife, exactHalfLife);
    const aucDoseLinearityErr = Math.abs(sim200.auc / sim100.auc - 2.0);
    const cmaxDoseLinearityErr = Math.abs(sim200.cmax / sim100.cmax - 2.0);

    const ccSeries = sim100.concentrations["Cc"] ?? [];
    const allFiniteNonNeg =
      ccSeries.length === Math.floor(tEnd / dt) + 1 && ccSeries.every((c) => Number.isFinite(c) && c >= 0);

    const pass =
      inputsMatch &&
      doc.model.equations.length === 11 &&
      derivativeEqs.length === 4 &&
      hasExpectedStates &&
      hasCompartmentMacro &&
      hasDepotMacro &&
      outputsMatch &&
      errorDiags.length === 0 &&
      diags.length === 0 &&
      dae.varCount > 0 &&
      dae.varCount === dae.eqCount &&
      allFiniteNonNeg &&
      cmaxRelErr < 5e-3 &&
      aucRelErr < 1e-3 &&
      tmaxAbsErr <= 0.02 &&
      halfLifeRelErr < 1e-12 &&
      aucDoseLinearityErr < 1e-9 &&
      cmaxDoseLinearityErr < 1e-9;

    return [
      {
        language: "mlxtran",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Cmax=${sim100.cmax.toFixed(4)} (ref=${exactCmax.toFixed(4)}), AUC24=${sim100.auc.toFixed(3)}`,
        notes: `${doc.model.inputs.length} inputs, ${derivativeEqs.length} ODEs, DAE=${dae.varCount}x${dae.eqCount}, cmaxErr=${helpers.formatSci(cmaxRelErr)}, aucErr=${helpers.formatSci(aucRelErr)}, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          inputsCount: doc.model.inputs.length,
          equationsCount: doc.model.equations.length,
          derivativeCount: derivativeEqs.length,
          macrosCount: doc.model.macros.length,
          outputsCount: doc.model.outputs.length,
          daeVars: dae.varCount,
          daeEqs: dae.eqCount,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
          cmax: sim100.cmax,
          exactCmax,
          cmaxRelErr,
          tmax: sim100.tmax,
          exactTmax,
          auc24: sim100.auc,
          exactAuc24,
          aucRelErr,
          halfLife: sim100.halfLife,
          aucDoseLinearityErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("mlxtran", caseId, source, t0, err)];
  }
}

// ── Suite 10B-2: BUFR (UKMO WMO Ed. 4 SYNOP Binary Message 3-07-080) ─────────

async function runBufrSuite(_helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/gbvalor/bufr2synop/master/examples/20141018211119_ISIN03_EGRR_182100.bufr",
    "https://cdn.jsdelivr.net/gh/gbvalor/bufr2synop@master/examples/20141018211119_ISIN03_EGRR_182100.bufr",
  ] as const;
  const caseId = "bufr2synop/20141018211119_ISIN03_EGRR_182100.bufr";
  const source = "gbvalor/bufr2synop (UK Met Office EGRR SYNOP)";

  try {
    const res = await fetchCachedBinary("bufr/20141018211119_ISIN03_EGRR_182100.bufr", urls, force, isValidBufrBinary);

    const msg = parseBufr(res.bytes);
    const diags = lintBufr(msg);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const s0 = msg.section0;
    const s1 = msg.section1;
    const s3 = msg.section3;

    const headerOk =
      s0.magic === "BUFR" &&
      s0.edition === 4 &&
      s0.totalLength === res.bytes.length &&
      msg.hasEndMarker &&
      s1.originatingCentre === 74 &&
      s1.year === 2014 &&
      s1.month === 10 &&
      s1.day === 18 &&
      s1.hour === 21 &&
      s3.subsetCount === 58 &&
      s3.descriptors.length === 1 &&
      s3.descriptors[0]?.code === "3-07-080" &&
      msg.subsets.length === 58;

    // Validate decoded subset values against physical meteorological bounds and Section 1 report time
    let validYearCount = 0;
    let validCoordCount = 0;
    let validTempCount = 0;
    let validPressureCount = 0;

    for (const subset of msg.subsets) {
      const getNum = (desc: string): number | null => {
        const val = subset.values.find((v) => v.descriptor === desc)?.value;
        return typeof val === "number" && Number.isFinite(val) ? val : null;
      };
      const yr = getNum("0-04-001");
      const mo = getNum("0-04-002");
      const day = getNum("0-04-003");
      const lat = getNum("0-05-001");
      const lon = getNum("0-06-001");
      const tempK = getNum("0-12-101");
      const pressPa = getNum("0-10-004");

      if (yr === 2014 && mo === 10 && day === 18) validYearCount++;
      if (lat !== null && lat >= -90 && lat <= 90 && lon !== null && lon >= -180 && lon <= 180) {
        validCoordCount++;
      }
      if (tempK !== null && tempK >= 180 && tempK <= 340) validTempCount++;
      if (pressPa !== null && pressPa >= 30000 && pressPa <= 110000) validPressureCount++;
    }

    const firstYear = msg.subsets[0]?.values.find((v) => v.descriptor === "0-04-001")?.value ?? null;
    const firstTemp = msg.subsets[0]?.values.find((v) => v.descriptor === "0-12-101")?.value ?? null;

    const decodedValuesOk =
      validYearCount === msg.subsets.length &&
      validCoordCount === msg.subsets.length &&
      validTempCount > 0 &&
      validPressureCount > 0;

    const pass = headerOk && decodedValuesOk && errorDiags.length === 0 && diags.length === 0;

    const failureDetail = pass
      ? `Ed.${s0.edition}, centre=${s1.originatingCentre}, ${s3.subsetCount} subsets, 0 lint diags`
      : `Headers Ed.${s0.edition} (centre=${s1.originatingCentre}, ${s3.subsetCount} subsets, 3-07-080) ok, but Section 4 bit-stream misaligned (validDate=${validYearCount}/58, validCoord=${validCoordCount}/58, lintErr=${errorDiags.length}, 1stYear=${String(firstYear)}, 1stTempK=${String(firstTemp)}): WMO_TABLE_D['3-07-080'] uses simplified 18-item stub instead of WMO-No.306 3-07-080`;

    return [
      {
        language: "bufr",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `ed=${s0.edition}, subsets=${msg.subsets.length}/${s3.subsetCount}, validDate=${validYearCount}/58, lintErr=${errorDiags.length}`,
        notes: failureDetail,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          bytes: res.bytes.length,
          edition: s0.edition,
          totalLength: s0.totalLength,
          hasEndMarker: msg.hasEndMarker,
          originatingCentre: s1.originatingCentre,
          headerYear: s1.year,
          subsetCount: s3.subsetCount,
          decodedSubsets: msg.subsets.length,
          validDateSubsets: validYearCount,
          validCoordSubsets: validCoordCount,
          validTempSubsets: validTempCount,
          validPressureSubsets: validPressureCount,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("bufr", caseId, source, t0, err)];
  }
}

// ── Suite 10B-3: OpenIGTLink (Official OpenIGTLink Binary TRANSFORM Frame) ────

function parseCArrayHexBytes(cHeaderText: string): Uint8Array {
  const bytes: number[] = [];
  for (const m of cHeaderText.matchAll(/0x([0-9a-fA-F]{2})/g)) {
    bytes.push(Number.parseInt(m[1]!, 16));
  }
  return Uint8Array.from(bytes);
}

interface OpenIgtlRawHeader {
  version: number;
  messageType: string;
  deviceName: string;
  timestamp: bigint;
  bodySize: bigint;
  crc64: bigint;
  matrix?: Matrix4x4;
}

function inspectOpenIgtlBinaryFrame(frame: Uint8Array): OpenIgtlRawHeader {
  if (frame.length < 58) {
    throw new Error(`OpenIGTLink frame too short (${frame.length} < 58 bytes)`);
  }
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const decodeAscii = (start: number, end: number): string =>
    Buffer.from(frame.subarray(start, end)).toString("ascii").replace(/\0+$/, "");

  const version = dv.getUint16(0, false);
  const messageType = decodeAscii(2, 14);
  const deviceName = decodeAscii(14, 34);
  const timestamp = dv.getBigUint64(34, false);
  const bodySize = dv.getBigUint64(42, false);
  const crc64 = dv.getBigUint64(50, false);

  let matrix: Matrix4x4 | undefined;
  if (messageType === "TRANSFORM" && frame.length >= 106) {
    const f = (idx: number): number => dv.getFloat32(58 + idx * 4, false);
    // OpenIGTLink TRANSFORM payload: float32[12] = [tx,ty,tz, sx,sy,sz, nx,ny,nz, px,py,pz]
    matrix = [f(0), f(3), f(6), f(9), f(1), f(4), f(7), f(10), f(2), f(5), f(8), f(11), 0, 0, 0, 1];
  }

  return matrix !== undefined
    ? { version, messageType, deviceName, timestamp, bodySize, crc64, matrix }
    : { version, messageType, deviceName, timestamp, bodySize, crc64 };
}

async function runIgtlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/openigtlink/OpenIGTLink/master/Testing/igtlutil/igtl_test_data_transform.h",
    "https://cdn.jsdelivr.net/gh/openigtlink/OpenIGTLink@master/Testing/igtlutil/igtl_test_data_transform.h",
  ] as const;
  const caseId = "OpenIGTLink/igtl_test_data_transform.h";
  const source = "openigtlink/OpenIGTLink";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "igtl/igtl_test_data_transform.h", urls, force);

    const frameBytes = parseCArrayHexBytes(res.text);
    const cacheBinPath = path.resolve(CACHE_ROOT, "igtl/test_transform_message.igtl");
    if (force || !fs.existsSync(cacheBinPath)) {
      fs.mkdirSync(path.dirname(cacheBinPath), { recursive: true });
      fs.writeFileSync(cacheBinPath, frameBytes);
    }

    const expectedHeader = inspectOpenIgtlBinaryFrame(frameBytes);
    if (!expectedHeader.matrix) {
      throw new Error("Expected 4x4 TRANSFORM matrix in OpenIGTLink reference test vector");
    }
    const refDet = computeRotationDeterminant(expectedHeader.matrix);
    const refOrthoErr = computeOrthogonalityError(expectedHeader.matrix);

    // Feed real OpenIGTLink binary wire frame to @modelscript/igtl
    const rawBinaryText = Buffer.from(frameBytes).toString("latin1");
    const doc = parseIgtl(rawBinaryText, "file:///test_transform_message.igtl");
    const diags = lintIgtlDocument(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const parsedMsg = doc.messages[0];
    const parsedTf = doc.transforms[0];
    const decodedMatrix = parsedMsg?.matrix ?? parsedTf?.matrix;

    const decodedDet = decodedMatrix ? computeRotationDeterminant(decodedMatrix) : Number.NaN;
    const decodedOrthoErr = decodedMatrix ? computeOrthogonalityError(decodedMatrix) : Number.NaN;

    const pass =
      frameBytes.length === 106 &&
      expectedHeader.version === 1 &&
      expectedHeader.messageType === "TRANSFORM" &&
      expectedHeader.crc64 === 0xf6dd2b8eb4df6dd2n &&
      Math.abs(refDet - 1.0) < 1e-5 &&
      refOrthoErr < 1e-4 &&
      doc.messages.length === 1 &&
      parsedMsg?.messageType === "TRANSFORM" &&
      parsedMsg.deviceName === "DeviceName" &&
      doc.transforms.length === 1 &&
      decodedMatrix !== undefined &&
      Math.abs(decodedDet - 1.0) < 1e-5 &&
      decodedOrthoErr < 1e-4 &&
      errorDiags.length === 0;

    const notes = pass
      ? `v${expectedHeader.version} ${expectedHeader.messageType}, CRC64=0x${expectedHeader.crc64.toString(16)}, det=${decodedDet.toFixed(6)}, ortho=${helpers.formatSci(decodedOrthoErr)}`
      : `Reference 106B binary frame has v${expectedHeader.version} '${expectedHeader.messageType}' (device='${expectedHeader.deviceName}', CRC64=0x${expectedHeader.crc64.toString(16)}, det=${refDet.toFixed(6)}, ortho=${helpers.formatSci(refOrthoErr)}), but parseIgtl() decoded messages=${doc.messages.length}, transforms=${doc.transforms.length}: @modelscript/igtl only parses PLUS XML/JSON and lacks binary OpenIGTLink header/CRC64/payload decoding`;

    return [
      {
        language: "igtl",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `frame=${frameBytes.length}B, parsedMsg=${doc.messages.length}, parsedTf=${doc.transforms.length}, refDet=${refDet.toFixed(6)}`,
        notes,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          frameBytes: frameBytes.length,
          expectedVersion: expectedHeader.version,
          expectedType: expectedHeader.messageType,
          expectedBodySize: Number(expectedHeader.bodySize),
          expectedCrc64: `0x${expectedHeader.crc64.toString(16)}`,
          refDet,
          refOrthoErr,
          parsedMessages: doc.messages.length,
          parsedTransforms: doc.transforms.length,
          lintErrors: errorDiags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("igtl", caseId, source, t0, err)];
  }
}

export function createPhase10BRunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["mlxtran", (force) => runMlxtranSuite(helpers, force)],
    ["bufr", (force) => runBufrSuite(helpers, force)],
    ["igtl", (force) => runIgtlSuite(helpers, force)],
  ];
}
