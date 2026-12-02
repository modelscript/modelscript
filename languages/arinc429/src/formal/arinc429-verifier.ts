// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal ARINC 429 word-field, octal-label, bus-capacity, and KnownBitsValue
 * BNR/BCD/DISCRETE physical-range verifier with SI unit extraction.
 */

import { KnownBitsValue } from "@modelscript/runtime";
import { lookupStandardArinc429Label } from "../catalog/arinc429-std-schemas.js";
import { ARINC429_BITS_PER_WORD_WITH_GAP, ARINC429_HIGH_SPEED_BPS, ARINC429_LOW_SPEED_BPS } from "../solver/index.js";
import type { Arinc429BusRate, Arinc429Encoding } from "../types.js";

export type Arinc429FormalDiagnosticCode =
  "ARINC429_LABEL_INVALID" | "ARINC429_FIELD_OVERLAP" | "ARINC429_FRAME_OVERFLOW" | "ARINC429_BITWIDTH_OVERFLOW";

export interface Arinc429FormalDiagnostic {
  code: Arinc429FormalDiagnosticCode;
  severity: "error" | "warning";
  line: number;
  message: string;
  labelOctal?: string | undefined;
  signalName?: string | undefined;
}

export interface Arinc429FormalLabelSpec {
  labelOctal: string;
  labelValue: number;
  labelValid: boolean;
  name: string;
  encoding: Arinc429Encoding;
  sdi?: number | undefined;
  startBit: number;
  endBit: number;
  bitLength: number;
  range?: number | undefined;
  resolution?: number | undefined;
  min?: number | undefined;
  max?: number | undefined;
  units?: string | undefined;
  rateHz?: number | undefined;
  line: number;
}

export interface Arinc429VerificationResult {
  verified: boolean;
  busName: string;
  rate: Arinc429BusRate;
  labelsChecked: number;
  framesChecked: number;
  diagnostics: Arinc429FormalDiagnostic[];
  signalUnits: Record<string, string>;
}

interface ParsedFormalWordEntry {
  hexToken: string;
  bitWidth: number;
  line: number;
}

interface ParsedFormalDocument {
  busName: string;
  rate: Arinc429BusRate;
  labels: Arinc429FormalLabelSpec[];
  words: ParsedFormalWordEntry[];
}

const ARINC429_DATA_START_BIT = 11;
const ARINC429_DATA_END_BIT = 29;
const ARINC429_DATA_BITS = 19;
const ARINC429_MAX_BCD_VALUE = 79999;

const SI_UNIT_MAP: Record<string, string> = {
  // Length -> m
  m: "m",
  meter: "m",
  meters: "m",
  km: "m",
  cm: "m",
  mm: "m",
  um: "m",
  nm: "m",
  nmi: "m",
  ft: "m",
  foot: "m",
  feet: "m",
  in: "m",
  yd: "m",
  mi: "m",
  // Time -> s
  s: "s",
  sec: "s",
  secs: "s",
  second: "s",
  seconds: "s",
  ms: "s",
  us: "s",
  ns: "s",
  min: "s",
  h: "s",
  hr: "s",
  hrs: "s",
  // Velocity -> m/s
  "m/s": "m/s",
  kt: "m/s",
  kts: "m/s",
  knot: "m/s",
  knots: "m/s",
  fpm: "m/s",
  "ft/min": "m/s",
  "ft/s": "m/s",
  fps: "m/s",
  "km/h": "m/s",
  kph: "m/s",
  mph: "m/s",
  // Acceleration -> m/s^2
  "m/s^2": "m/s^2",
  "m/s2": "m/s^2",
  "ft/s^2": "m/s^2",
  "ft/s2": "m/s^2",
  // Angle -> rad
  rad: "rad",
  radian: "rad",
  radians: "rad",
  deg: "rad",
  degs: "rad",
  degree: "rad",
  degrees: "rad",
  "°": "rad",
  // Angular velocity -> rad/s
  "rad/s": "rad/s",
  "deg/s": "rad/s",
  "°/s": "rad/s",
  rpm: "rad/s",
  // Temperature -> K
  K: "K",
  k: "K",
  kelvin: "K",
  degC: "K",
  degc: "K",
  "°C": "K",
  celsius: "K",
  degF: "K",
  degf: "K",
  "°F": "K",
  // Pressure -> Pa
  Pa: "Pa",
  pa: "Pa",
  pascal: "Pa",
  hPa: "Pa",
  hpa: "Pa",
  kPa: "Pa",
  kpa: "Pa",
  MPa: "Pa",
  mpa: "Pa",
  bar: "Pa",
  mbar: "Pa",
  psi: "Pa",
  inHg: "Pa",
  inhg: "Pa",
  mmHg: "Pa",
  atm: "Pa",
  // Mass -> kg
  kg: "kg",
  kilogram: "kg",
  g: "kg",
  mg: "kg",
  lb: "kg",
  lbs: "kg",
  oz: "kg",
  t: "kg",
  // Mass flow -> kg/s
  "kg/s": "kg/s",
  pph: "kg/s",
  "lb/h": "kg/s",
  "lb/hr": "kg/s",
  "kg/h": "kg/s",
  // Frequency -> Hz
  Hz: "Hz",
  hz: "Hz",
  mHz: "Hz",
  kHz: "Hz",
  khz: "Hz",
  MHz: "Hz",
  mhz: "Hz",
  GHz: "Hz",
  ghz: "Hz",
  // Electrical / Force / Power / Energy
  V: "V",
  mV: "V",
  kV: "V",
  A: "A",
  mA: "A",
  kA: "A",
  W: "W",
  mW: "W",
  kW: "W",
  MW: "W",
  N: "N",
  kN: "N",
  J: "J",
  kJ: "J",
  MJ: "J",
};

/**
 * Normalizes an engineering unit string to its canonical SI unit symbol when known,
 * preserving unrecognized non-empty unit tokens as trimmed strings.
 */
export function normalizeArinc429SiUnit(rawUnit: string): string {
  const trimmed = rawUnit.replace(/^["']|["']$/g, "").trim();
  if (trimmed.length === 0) return "";
  const direct = SI_UNIT_MAP[trimmed];
  if (direct !== undefined) return direct;
  const lower = SI_UNIT_MAP[trimmed.toLowerCase()];
  if (lower !== undefined) return lower;
  return trimmed;
}

function parseOctalLabelZeroInclusive(token: string): number {
  const trimmed = token.trim();
  if (!/^[0-7]{1,3}$/.test(trimmed)) return Number.NaN;
  const val = Number.parseInt(trimmed, 8);
  if (val < 0 || val > 0o377) return Number.NaN;
  return val;
}

function parseBitsSpec(spec: string): { startBit: number; endBit: number } | null {
  const rangeMatch = spec.match(/^(-?\d+)(?:\.\.|-)(-?\d+)$/);
  if (rangeMatch && rangeMatch[1] !== undefined && rangeMatch[2] !== undefined) {
    return {
      startBit: Number.parseInt(rangeMatch[1], 10),
      endBit: Number.parseInt(rangeMatch[2], 10),
    };
  }
  const singleMatch = spec.match(/^(-?\d+)$/);
  if (singleMatch && singleMatch[1] !== undefined) {
    const bit = Number.parseInt(singleMatch[1], 10);
    return { startBit: bit, endBit: bit };
  }
  return null;
}

function parseArinc429ForVerification(source: string): ParsedFormalDocument {
  let busName = "ARINC429_BUS";
  let rate: Arinc429BusRate = "LOW";
  const labels: Arinc429FormalLabelSpec[] = [];
  const words: ParsedFormalWordEntry[] = [];

  const labelKeywords = new Set([
    "ENCODING",
    "SDI",
    "RANGE",
    "RESOLUTION",
    "UNITS",
    "RATE",
    "EQUIPMENT",
    "BITS",
    "MIN",
    "MAX",
  ]);

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const lineNum = i + 1;
    const hashIdx = rawLine.indexOf("#");
    const body = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim();
    if (!body) continue;

    const tokens = body.split(/\s+/);
    const keyword = (tokens[0] ?? "").toUpperCase();

    if (keyword === "BUS" && tokens[1]) {
      busName = tokens[1];
      continue;
    }

    if (keyword === "RATE") {
      const rateTok = (tokens[1] ?? "").toUpperCase();
      if (rateTok === "HIGH" || rateTok === "LOW") {
        rate = rateTok;
      }
      continue;
    }

    if (keyword === "LABEL") {
      const octalTok = tokens[1];
      if (!octalTok) continue;

      const labelValue = parseOctalLabelZeroInclusive(octalTok);
      const labelValid = !Number.isNaN(labelValue);
      const labelOctal = labelValid ? octalTok.padStart(3, "0") : octalTok;
      const std = labelValid ? lookupStandardArinc429Label(labelOctal) : undefined;

      let idx = 2;
      let name = std?.name ?? `LABEL_${labelOctal}`;
      const maybeName = tokens[idx];
      if (maybeName && !labelKeywords.has(maybeName.toUpperCase())) {
        name = maybeName;
        idx++;
      }

      let encoding: Arinc429Encoding = std?.encoding ?? "BNR";
      let sdi: number | undefined;
      let range: number | undefined = std?.range;
      let resolution: number | undefined = std?.resolution;
      let min: number | undefined;
      let max: number | undefined;
      let units: string | undefined = std?.units;
      let rateHz: number | undefined = std?.defaultRateHz;
      let startBit = ARINC429_DATA_START_BIT;
      let endBit = ARINC429_DATA_END_BIT;

      while (idx < tokens.length) {
        const key = (tokens[idx] ?? "").toUpperCase();
        const val = tokens[idx + 1];
        if (!val) break;

        switch (key) {
          case "ENCODING": {
            const encUp = val.toUpperCase();
            if (encUp === "BNR" || encUp === "BCD" || encUp === "DISCRETE") {
              encoding = encUp;
            }
            break;
          }
          case "SDI": {
            const parsed = Number.parseInt(val, 10);
            if (!Number.isNaN(parsed)) sdi = parsed;
            break;
          }
          case "RANGE": {
            const parsed = Number.parseFloat(val);
            if (Number.isFinite(parsed)) range = parsed;
            break;
          }
          case "RESOLUTION": {
            const parsed = Number.parseFloat(val);
            if (Number.isFinite(parsed)) resolution = parsed;
            break;
          }
          case "MIN": {
            const parsed = Number.parseFloat(val);
            if (Number.isFinite(parsed)) min = parsed;
            break;
          }
          case "MAX": {
            const parsed = Number.parseFloat(val);
            if (Number.isFinite(parsed)) max = parsed;
            break;
          }
          case "UNITS": {
            units = val.replace(/^["']|["']$/g, "");
            break;
          }
          case "RATE": {
            const parsed = Number.parseFloat(val);
            if (Number.isFinite(parsed)) rateHz = parsed;
            break;
          }
          case "BITS": {
            const parsedBits = parseBitsSpec(val);
            if (parsedBits) {
              startBit = parsedBits.startBit;
              endBit = parsedBits.endBit;
            }
            break;
          }
          default:
            break;
        }
        idx += 2;
      }

      labels.push({
        labelOctal,
        labelValue,
        labelValid,
        name,
        encoding,
        sdi,
        startBit,
        endBit,
        bitLength: endBit - startBit + 1,
        range,
        resolution,
        min,
        max,
        units,
        rateHz,
        line: lineNum,
      });
      continue;
    }

    if (keyword === "FRAME" || keyword === "WORD") {
      let hexTok: string | undefined;
      if (keyword === "WORD") {
        hexTok = tokens[1];
      } else if (tokens.length >= 4 && (tokens[2] ?? "").toUpperCase() === "WORD") {
        hexTok = tokens[3];
      } else if (tokens.length === 2) {
        hexTok = tokens[1];
      } else if (tokens.length === 3 && (tokens[1] ?? "").toUpperCase() === "WORD") {
        hexTok = tokens[2];
      }

      if (hexTok && /^0[xX][0-9a-fA-F]+$/.test(hexTok)) {
        const val = BigInt(hexTok);
        const bitWidth = val === 0n ? 1 : val.toString(2).length;
        words.push({ hexToken: hexTok, bitWidth, line: lineNum });
      }
    }
  }

  return { busName, rate, labels, words };
}

/**
 * Extracts normalized SI unit strings per ARINC 429 parameter/signal name.
 */
export function extractArinc429SignalUnits(source: string): Record<string, string> {
  const doc = parseArinc429ForVerification(source);
  const units: Record<string, string> = {};

  for (const label of doc.labels) {
    if (label.units !== undefined && label.units.trim().length > 0) {
      const normalized = normalizeArinc429SiUnit(label.units);
      if (normalized.length > 0) {
        units[label.name] = normalized;
      }
    }
  }

  return units;
}

function describeReservedArinc429Field(startBit: number, endBit: number): string {
  const regions: string[] = [];
  if (startBit <= 8 && endBit >= 1) regions.push("label bits 1..8");
  if (startBit <= 10 && endBit >= 9) regions.push("SDI bits 9..10");
  if (startBit <= 31 && endBit >= 30) regions.push("SSM bits 30..31");
  if (startBit <= 32 && endBit >= 32) regions.push("parity bit 32");
  return regions.join(", ");
}

function checkLabelBitwidthRepresentability(
  label: Arinc429FormalLabelSpec,
  diagnostics: Arinc429FormalDiagnostic[],
): void {
  const effectiveBits =
    label.bitLength > 0 && label.startBit >= ARINC429_DATA_START_BIT && label.endBit <= ARINC429_DATA_END_BIT
      ? label.bitLength
      : ARINC429_DATA_BITS;

  if (label.resolution !== undefined && (!Number.isFinite(label.resolution) || label.resolution <= 0)) {
    diagnostics.push({
      code: "ARINC429_BITWIDTH_OVERFLOW",
      severity: "error",
      line: label.line,
      labelOctal: label.labelOctal,
      signalName: label.name,
      message: `Label '${label.labelOctal}' (${label.name}) has non-positive resolution '${label.resolution}'.`,
    });
    return;
  }

  if (label.encoding === "BNR") {
    const knownBits = KnownBitsValue.top(effectiveBits);
    const rawInterval = knownBits.toNumericalInterval(true);
    const fullScaleSteps = Math.max(Math.abs(rawInterval.low), rawInterval.high);

    if (label.min !== undefined || label.max !== undefined) {
      const res = label.resolution ?? (label.range !== undefined ? label.range / fullScaleSteps : 1);
      const reqMin = label.min ?? (label.range !== undefined ? -label.range : 0);
      const reqMax = label.max ?? (label.range !== undefined ? label.range : 0);
      const physMin = rawInterval.low * res;
      const physMax = rawInterval.high * res;
      const tol = Math.max(1e-12, res * 1e-9, Math.abs(physMax - physMin) * 1e-12);

      if (reqMin < physMin - tol || reqMax > physMax + tol || reqMin > reqMax) {
        diagnostics.push({
          code: "ARINC429_BITWIDTH_OVERFLOW",
          severity: "error",
          line: label.line,
          labelOctal: label.labelOctal,
          signalName: label.name,
          message: `BNR label '${label.labelOctal}' (${label.name}) physical range [${reqMin}..${reqMax}] exceeds ${effectiveBits}-bit signed representable range [${physMin}..${physMax}] at resolution ${res}.`,
        });
      }
      return;
    }

    if (label.range !== undefined) {
      const res = label.resolution ?? label.range / fullScaleSteps;
      const maxRepresentable = fullScaleSteps * res;
      const tol = Math.max(1e-12, res * 1e-9, Math.abs(maxRepresentable) * 1e-12);

      if (label.range < 0 || label.range > maxRepresentable + tol) {
        diagnostics.push({
          code: "ARINC429_BITWIDTH_OVERFLOW",
          severity: "error",
          line: label.line,
          labelOctal: label.labelOctal,
          signalName: label.name,
          message: `BNR label '${label.labelOctal}' (${label.name}) full-scale range ±${label.range} at resolution ${res} exceeds ${effectiveBits}-bit signed capacity ±${maxRepresentable}.`,
        });
      }
    }
    return;
  }

  if (label.encoding === "BCD") {
    const knownBits = KnownBitsValue.top(effectiveBits);
    const unsignedInterval = knownBits.toNumericalInterval(false);
    const maxBcdSteps = Math.min(ARINC429_MAX_BCD_VALUE, unsignedInterval.high);
    const res = label.resolution ?? 1;
    const maxRepresentable = maxBcdSteps * res;
    const tol = Math.max(1e-12, res * 1e-9, Math.abs(maxRepresentable) * 1e-12);

    const reqMagnitude =
      label.min !== undefined || label.max !== undefined
        ? Math.max(Math.abs(label.min ?? 0), Math.abs(label.max ?? 0))
        : label.range;

    if (reqMagnitude !== undefined && (reqMagnitude < 0 || reqMagnitude > maxRepresentable + tol)) {
      diagnostics.push({
        code: "ARINC429_BITWIDTH_OVERFLOW",
        severity: "error",
        line: label.line,
        labelOctal: label.labelOctal,
        signalName: label.name,
        message: `BCD label '${label.labelOctal}' (${label.name}) magnitude ${reqMagnitude} at resolution ${res} exceeds 5-digit ${effectiveBits}-bit BCD capacity ${maxRepresentable}.`,
      });
    }
    return;
  }

  // DISCRETE
  if (label.range !== undefined) {
    const knownBits = KnownBitsValue.top(effectiveBits);
    const unsignedInterval = knownBits.toNumericalInterval(false);
    const res = label.resolution ?? 1;
    const maxRepresentable = unsignedInterval.high * res;
    const tol = Math.max(1e-12, res * 1e-9, Math.abs(maxRepresentable) * 1e-12);
    if (label.range < 0 || label.range > maxRepresentable + tol) {
      diagnostics.push({
        code: "ARINC429_BITWIDTH_OVERFLOW",
        severity: "error",
        line: label.line,
        labelOctal: label.labelOctal,
        signalName: label.name,
        message: `DISCRETE label '${label.labelOctal}' (${label.name}) range ${label.range} exceeds ${effectiveBits}-bit unsigned capacity ${maxRepresentable}.`,
      });
    }
  }
}

/**
 * Formally verifies ARINC 429 octal label validity (`000`–`377`), 32-bit word
 * data field boundaries/overlaps, bus frame capacity, and `KnownBitsValue`-based
 * BNR/BCD/DISCRETE physical range representability.
 */
export function verifyArinc429Formal(source: string): Arinc429VerificationResult {
  const doc = parseArinc429ForVerification(source);
  const diagnostics: Arinc429FormalDiagnostic[] = [];

  const labelsByOctal = new Map<string, Arinc429FormalLabelSpec[]>();
  let scheduledWordsPerSec = 0;

  for (const label of doc.labels) {
    if (!label.labelValid) {
      diagnostics.push({
        code: "ARINC429_LABEL_INVALID",
        severity: "error",
        line: label.line,
        labelOctal: label.labelOctal,
        signalName: label.name,
        message: `Invalid ARINC 429 octal label '${label.labelOctal}'; must be an octal identifier in '000'..'377'.`,
      });
    }

    if (label.sdi !== undefined && (label.sdi < 0 || label.sdi > 3 || !Number.isInteger(label.sdi))) {
      diagnostics.push({
        code: "ARINC429_FRAME_OVERFLOW",
        severity: "error",
        line: label.line,
        labelOctal: label.labelOctal,
        signalName: label.name,
        message: `SDI value '${label.sdi}' on label '${label.labelOctal}' overflows 2-bit SDI field (bits 9..10, valid 0..3).`,
      });
    }

    if (label.startBit < 1 || label.endBit > 32 || label.startBit > label.endBit) {
      diagnostics.push({
        code: "ARINC429_FRAME_OVERFLOW",
        severity: "error",
        line: label.line,
        labelOctal: label.labelOctal,
        signalName: label.name,
        message: `Data field [${label.startBit}..${label.endBit}] on label '${label.labelOctal}' (${label.name}) exceeds 32-bit ARINC 429 word bounds [1..32].`,
      });
    } else if (label.startBit < ARINC429_DATA_START_BIT || label.endBit > ARINC429_DATA_END_BIT) {
      const reserved = describeReservedArinc429Field(label.startBit, label.endBit);
      diagnostics.push({
        code: "ARINC429_FIELD_OVERLAP",
        severity: "error",
        line: label.line,
        labelOctal: label.labelOctal,
        signalName: label.name,
        message: `Data field [${label.startBit}..${label.endBit}] on label '${label.labelOctal}' (${label.name}) overlaps reserved ARINC 429 ${reserved} outside data bits 11..29.`,
      });
    }

    if (label.labelValid) {
      const bucket = labelsByOctal.get(label.labelOctal) ?? [];
      for (const existing of bucket) {
        const sdiConflict = label.sdi === undefined || existing.sdi === undefined || label.sdi === existing.sdi;
        const bitsOverlap = label.startBit <= existing.endBit && existing.startBit <= label.endBit;
        if (sdiConflict && bitsOverlap) {
          diagnostics.push({
            code: "ARINC429_FIELD_OVERLAP",
            severity: "error",
            line: label.line,
            labelOctal: label.labelOctal,
            signalName: label.name,
            message: `Label '${label.labelOctal}' (${label.name}) data bits [${label.startBit}..${label.endBit}] overlap with '${existing.name}' [${existing.startBit}..${existing.endBit}] on the same bus/SDI.`,
          });
          break;
        }
      }
      bucket.push(label);
      labelsByOctal.set(label.labelOctal, bucket);
    }

    checkLabelBitwidthRepresentability(label, diagnostics);

    const std = label.labelValid ? lookupStandardArinc429Label(label.labelOctal) : undefined;
    scheduledWordsPerSec += label.rateHz ?? std?.defaultRateHz ?? 1;
  }

  for (const word of doc.words) {
    if (word.bitWidth > 32) {
      diagnostics.push({
        code: "ARINC429_FRAME_OVERFLOW",
        severity: "error",
        line: word.line,
        message: `Word literal '${word.hexToken}' (${word.bitWidth} bits) overflows 32-bit ARINC 429 frame width.`,
      });
    }
  }

  const bitRateBps = doc.rate === "HIGH" ? ARINC429_HIGH_SPEED_BPS : ARINC429_LOW_SPEED_BPS;
  const maxWordsPerSec = bitRateBps / ARINC429_BITS_PER_WORD_WITH_GAP;
  if (scheduledWordsPerSec > maxWordsPerSec) {
    diagnostics.push({
      code: "ARINC429_FRAME_OVERFLOW",
      severity: "error",
      line: 1,
      message: `Scheduled bus load (${scheduledWordsPerSec.toFixed(1)} words/s) overflows '${doc.rate}' ARINC 429 bus capacity (${maxWordsPerSec.toFixed(1)} words/s).`,
    });
  }

  const signalUnits = extractArinc429SignalUnits(source);
  const verified = diagnostics.every((d) => d.severity !== "error");

  return {
    verified,
    busName: doc.busName,
    rate: doc.rate,
    labelsChecked: doc.labels.length,
    framesChecked: doc.words.length,
    diagnostics,
    signalUnits,
  };
}
