// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Allotrope Simple Model (ASM) JSON Parser.
 *
 * Uses the native `allotrope` WASM GLR JSON parser (`parseJsonFromLinearCst`)
 * to parse `$asm.manifest`, `measurement aggregate document`, chromatography peaks,
 * spectrometry data cubes, and bioreactor measurement quantities.
 */

import type {
  AllotropeDataCube,
  AllotropeDeviceControl,
  AllotropeDocument,
  AllotropeMeasurementAggregate,
  AllotropeMeasurementChannel,
  AllotropePeak,
  AllotropeQuantityValue,
  AllotropeRange,
  AllotropeTechnique,
} from "../types.js";
import { parseAllotropeJsonValue } from "./wasm-loader.js";

export interface ParseAllotropeOptions {
  cstTree?: unknown;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function offsetToRange(source: string, startOffset: number, endOffset: number): AllotropeRange {
  let line = 1;
  let col = 1;
  let startLine = 1;
  let startCol = 1;
  let endLine = 1;
  let endCol = 1;
  const clampedStart = Math.max(0, Math.min(startOffset, source.length));
  const clampedEnd = Math.max(clampedStart, Math.min(endOffset, source.length));

  for (let i = 0; i <= source.length; i++) {
    if (i === clampedStart) {
      startLine = line;
      startCol = col;
    }
    if (i === clampedEnd) {
      endLine = line;
      endCol = col;
      break;
    }
    if (i < source.length) {
      if (source.charCodeAt(i) === 10) {
        line++;
        col = 1;
      } else {
        col++;
      }
    }
  }

  return {
    startLine,
    startColumn: startCol,
    endLine: Math.max(startLine, endLine),
    endColumn: Math.max(1, endCol),
    startOffset: clampedStart,
    endOffset: clampedEnd,
  };
}

function findKeyRange(source: string, needle: string, fromIndex = 0): AllotropeRange | undefined {
  if (!needle) return undefined;
  const quoted = JSON.stringify(needle);
  let idx = source.indexOf(quoted, fromIndex);
  if (idx < 0 && fromIndex > 0) {
    idx = source.indexOf(quoted);
  }
  if (idx < 0) return undefined;
  return offsetToRange(source, idx, idx + quoted.length);
}

function parseQuantityObject(
  name: string,
  raw: unknown,
  source: string,
  defaultUnit = "",
): AllotropeQuantityValue | undefined {
  if (typeof raw === "number") {
    return {
      name,
      value: raw,
      unit: defaultUnit,
      range: findKeyRange(source, name),
    };
  }
  if (!isPlainObject(raw)) return undefined;
  if (!("value" in raw) && !("unit" in raw)) return undefined;

  const rawVal = raw["value"];
  let numVal = NaN;
  if (typeof rawVal === "number") {
    numVal = rawVal;
  } else if (typeof rawVal === "string" && rawVal.trim() !== "") {
    const parsed = Number(rawVal);
    if (Number.isFinite(parsed)) numVal = parsed;
  }

  const rawUnit = raw["unit"];
  const unit = typeof rawUnit === "string" ? rawUnit.trim() : "";

  return {
    name,
    value: numVal,
    unit,
    range: findKeyRange(source, name),
  };
}

function parsePeak(raw: unknown, idx: number, source: string): AllotropePeak | undefined {
  if (!isPlainObject(raw)) return undefined;

  const identifier =
    typeof raw["peak identifier"] === "string"
      ? raw["peak identifier"]
      : typeof raw["identifier"] === "string"
        ? raw["identifier"]
        : undefined;

  const peakIndex = typeof raw["peak index"] === "number" ? raw["peak index"] : idx + 1;

  const compoundName =
    typeof raw["written name"] === "string"
      ? raw["written name"]
      : typeof raw["compound name"] === "string"
        ? raw["compound name"]
        : undefined;

  const retentionTime = parseQuantityObject(
    "peak retention time",
    raw["peak retention time"] ?? raw["retention time"],
    source,
  );
  const peakArea = parseQuantityObject("peak area", raw["peak area"], source);
  const peakHeight = parseQuantityObject("peak height", raw["peak height"], source);
  const relativePeakArea = parseQuantityObject("relative peak area", raw["relative peak area"], source);
  const peakWidth = parseQuantityObject("peak width", raw["peak width at half height"] ?? raw["peak width"], source);

  const range =
    (identifier ? findKeyRange(source, identifier) : undefined) ??
    peakArea?.range ??
    retentionTime?.range ??
    findKeyRange(source, "peak");

  return {
    identifier,
    index: peakIndex,
    compoundName,
    retentionTime,
    peakArea,
    peakHeight,
    relativePeakArea,
    peakWidth,
    range,
  };
}

function extractNumericArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  if (raw.length === 0) return [];
  if (Array.isArray(raw[0])) {
    return extractNumericArray(raw[0]);
  }
  const nums: number[] = [];
  for (const item of raw) {
    if (typeof item === "number" && Number.isFinite(item)) {
      nums.push(item);
    }
  }
  return nums;
}

function parseDataCube(name: string, raw: unknown, source: string): AllotropeDataCube | undefined {
  if (!isPlainObject(raw)) return undefined;
  const label = typeof raw["label"] === "string" ? raw["label"] : undefined;
  const dataObj = isPlainObject(raw["data"]) ? raw["data"] : undefined;
  const dimensions = dataObj ? extractNumericArray(dataObj["dimensions"]) : [];
  const measures = dataObj ? extractNumericArray(dataObj["measures"]) : [];

  let unit: string | undefined;
  const structure = isPlainObject(raw["cube-structure"]) ? raw["cube-structure"] : undefined;
  if (structure && Array.isArray(structure["measures"]) && structure["measures"].length > 0) {
    const firstMeasure = structure["measures"][0];
    if (isPlainObject(firstMeasure) && typeof firstMeasure["unit"] === "string") {
      unit = firstMeasure["unit"];
    }
  }

  return {
    name,
    label,
    dimensions,
    measures,
    unit,
    range: findKeyRange(source, name),
  };
}

function inferTechnique(
  techniqueKey: string | undefined,
  measObj: Record<string, unknown>,
  quantities: Map<string, AllotropeQuantityValue>,
  peaks: AllotropePeak[],
  dataCubes: AllotropeDataCube[],
): AllotropeTechnique {
  const hint =
    `${techniqueKey ?? ""} ${String(measObj["device type"] ?? "")} ${String(measObj["detection type"] ?? "")}`.toLowerCase();
  if (
    hint.includes("chromatograph") ||
    peaks.length > 0 ||
    "peak list" in measObj ||
    dataCubes.some((c) => c.name.toLowerCase().includes("chromatogram"))
  ) {
    return "chromatography";
  }
  if (
    hint.includes("bioreactor") ||
    hint.includes("cell culture") ||
    hint.includes("ferment") ||
    quantities.has("pH") ||
    quantities.has("dissolved oxygen") ||
    quantities.has("viable cell density")
  ) {
    return "bioreactor";
  }
  if (
    hint.includes("spectrom") ||
    hint.includes("uv") ||
    hint.includes("fluorescence") ||
    hint.includes("absorbance") ||
    quantities.has("absorbance") ||
    quantities.has("wavelength") ||
    dataCubes.some((c) => c.name.toLowerCase().includes("spectrum"))
  ) {
    return "spectrometry";
  }
  return "analytical";
}

function collectQuantitiesFromObject(
  obj: Record<string, unknown>,
  out: Map<string, AllotropeQuantityValue>,
  source: string,
  depth = 0,
): void {
  if (depth > 3) return;
  for (const [key, val] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === "peak list" || lowerKey.includes("data cube") || lowerKey === "$asm.manifest") {
      continue;
    }
    if (isPlainObject(val)) {
      if ("value" in val || "unit" in val) {
        const q = parseQuantityObject(key, val, source);
        if (q) out.set(key, q);
      } else {
        collectQuantitiesFromObject(val, out, source, depth + 1);
      }
    }
  }
}

function parseMeasurementDocument(
  measObj: Record<string, unknown>,
  idx: number,
  techniqueKey: string | undefined,
  defaultDeviceType: string | undefined,
  source: string,
): AllotropeMeasurementChannel {
  const measurementId =
    typeof measObj["measurement identifier"] === "string" && measObj["measurement identifier"].trim() !== ""
      ? measObj["measurement identifier"].trim()
      : `measurement_${idx + 1}`;

  const measurementTime = typeof measObj["measurement time"] === "string" ? measObj["measurement time"] : undefined;

  let sampleId: string | undefined;
  if (typeof measObj["sample identifier"] === "string") {
    sampleId = measObj["sample identifier"];
  } else if (
    isPlainObject(measObj["sample document"]) &&
    typeof measObj["sample document"]["sample identifier"] === "string"
  ) {
    sampleId = measObj["sample document"]["sample identifier"];
  }

  const deviceType = typeof measObj["device type"] === "string" ? measObj["device type"] : defaultDeviceType;
  const detectionType = typeof measObj["detection type"] === "string" ? measObj["detection type"] : undefined;

  const quantities = new Map<string, AllotropeQuantityValue>();
  collectQuantitiesFromObject(measObj, quantities, source);

  const peaks: AllotropePeak[] = [];
  const rawPeakList = measObj["peak list"];
  const hasPeakList = rawPeakList !== undefined;
  if (Array.isArray(rawPeakList)) {
    for (let i = 0; i < rawPeakList.length; i++) {
      const p = parsePeak(rawPeakList[i], i, source);
      if (p) peaks.push(p);
    }
  } else if (isPlainObject(rawPeakList)) {
    const peakItems = Array.isArray(rawPeakList["peak"])
      ? rawPeakList["peak"]
      : isPlainObject(rawPeakList["peak"])
        ? [rawPeakList["peak"]]
        : [];
    for (let i = 0; i < peakItems.length; i++) {
      const p = parsePeak(peakItems[i], i, source);
      if (p) peaks.push(p);
    }
  }

  const dataCubes: AllotropeDataCube[] = [];
  for (const [key, val] of Object.entries(measObj)) {
    if (key.toLowerCase().includes("data cube")) {
      const cube = parseDataCube(key, val, source);
      if (cube) dataCubes.push(cube);
    }
  }

  const technique = inferTechnique(techniqueKey, measObj, quantities, peaks, dataCubes);
  const range = findKeyRange(source, measurementId) ?? findKeyRange(source, "measurement document");

  return {
    measurementId,
    technique,
    measurementTime,
    sampleId,
    deviceType,
    detectionType,
    quantities,
    peaks,
    hasPeakList,
    dataCubes,
    range,
  };
}

function parseDeviceControl(rootObj: Record<string, unknown>): AllotropeDeviceControl | undefined {
  let dcObj: Record<string, unknown> | undefined;
  if (isPlainObject(rootObj["device control aggregate document"])) {
    const agg = rootObj["device control aggregate document"];
    const doc = agg["device control document"];
    if (Array.isArray(doc) && isPlainObject(doc[0])) {
      dcObj = doc[0];
    } else if (isPlainObject(doc)) {
      dcObj = doc;
    }
  } else if (isPlainObject(rootObj["device control document"])) {
    dcObj = rootObj["device control document"];
  }
  if (!dcObj) return undefined;
  return {
    deviceType: typeof dcObj["device type"] === "string" ? dcObj["device type"] : undefined,
    productManufacturer: typeof dcObj["product manufacturer"] === "string" ? dcObj["product manufacturer"] : undefined,
    modelNumber: typeof dcObj["model number"] === "string" ? dcObj["model number"] : undefined,
    serialNumber: typeof dcObj["serial number"] === "string" ? dcObj["serial number"] : undefined,
  };
}

export function parseAllotrope(
  source: string,
  sourceFile?: string,
  options?: ParseAllotropeOptions,
): AllotropeDocument {
  const { value: root, errors } = parseAllotropeJsonValue(source, options?.cstTree);
  const rawKeys = Object.keys(root);

  const rawManifest = root["$asm.manifest"];
  const asmManifest = typeof rawManifest === "string" && rawManifest.trim() !== "" ? rawManifest.trim() : undefined;
  const hasAsmManifest = asmManifest !== undefined;

  let techniqueKey: string | undefined;
  let containerObj: Record<string, unknown> = root;
  for (const key of rawKeys) {
    if (key === "$asm.manifest") continue;
    const val = root[key];
    if (
      isPlainObject(val) &&
      (key.toLowerCase().includes("aggregate document") || "measurement aggregate document" in val)
    ) {
      techniqueKey = key;
      containerObj = val;
      break;
    }
  }

  const deviceControl = parseDeviceControl(containerObj) ?? parseDeviceControl(root);

  const aggregates: AllotropeMeasurementAggregate[] = [];
  const allMeasurements: AllotropeMeasurementChannel[] = [];
  let hasMeasurementAggregate = false;

  const extractMeasurementsFromContainer = (target: Record<string, unknown>, aggId: string): void => {
    const measAggRaw = target["measurement aggregate document"];
    if (isPlainObject(measAggRaw)) {
      hasMeasurementAggregate = true;
      const measDocRaw = measAggRaw["measurement document"];
      const measItems = Array.isArray(measDocRaw) ? measDocRaw : isPlainObject(measDocRaw) ? [measDocRaw] : [];
      const channels: AllotropeMeasurementChannel[] = [];
      for (let i = 0; i < measItems.length; i++) {
        const item = measItems[i];
        if (!isPlainObject(item)) continue;
        const ch = parseMeasurementDocument(item, i, techniqueKey, deviceControl?.deviceType, source);
        channels.push(ch);
        allMeasurements.push(ch);
      }
      aggregates.push({
        aggregateId: aggId,
        techniqueKey,
        measurements: channels,
        range: findKeyRange(source, "measurement aggregate document"),
      });
    } else if ("measurement document" in target) {
      hasMeasurementAggregate = true;
      const measDocRaw = target["measurement document"];
      const measItems = Array.isArray(measDocRaw) ? measDocRaw : isPlainObject(measDocRaw) ? [measDocRaw] : [];
      const channels: AllotropeMeasurementChannel[] = [];
      for (let i = 0; i < measItems.length; i++) {
        const item = measItems[i];
        if (!isPlainObject(item)) continue;
        const ch = parseMeasurementDocument(item, i, techniqueKey, deviceControl?.deviceType, source);
        channels.push(ch);
        allMeasurements.push(ch);
      }
      aggregates.push({
        aggregateId: aggId,
        techniqueKey,
        measurements: channels,
        range: findKeyRange(source, "measurement document"),
      });
    }
  };

  if (techniqueKey === "measurement aggregate document") {
    extractMeasurementsFromContainer(root, "measurement aggregate document");
  } else {
    extractMeasurementsFromContainer(containerObj, techniqueKey ?? "measurement aggregate document");
  }

  return {
    asmManifest,
    hasAsmManifest,
    hasMeasurementAggregate,
    techniqueKey,
    deviceControl,
    aggregates,
    measurements: allMeasurements,
    rawKeys,
    parseErrors: errors,
    sourceFile,
  };
}
