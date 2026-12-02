// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal IEEE C37.118.2 synchrophasor reporting-rate, frame byte-size capacity,
 * and KnownBitsValue 16-bit integer phasor/analog range verifier with SI unit extraction.
 */

import { KnownBitsValue } from "@modelscript/runtime";

export type C37118FormalDiagnosticCode =
  "C37118_RATE_INVALID" | "C37118_FRAME_OVERFLOW" | "C37118_PHASOR_RANGE_OVERFLOW";

export interface C37118FormalDiagnostic {
  code: C37118FormalDiagnosticCode;
  severity: "error" | "warning";
  line: number;
  message: string;
  channelName?: string | undefined;
}

export interface C37118FormalPhasorSpec {
  name: string;
  type: "V" | "I";
  format: "polar" | "rectangular";
  scaleFactor: number;
  initialMag?: number | undefined;
  initialAngleDeg?: number | undefined;
  min?: number | undefined;
  max?: number | undefined;
  units?: string | undefined;
  line: number;
}

export interface C37118FormalAnalogSpec {
  name: string;
  units?: string | undefined;
  scaleFactor: number;
  initialValue?: number | undefined;
  min?: number | undefined;
  max?: number | undefined;
  line: number;
}

export interface C37118FormalFrameEntry {
  timestamp: string;
  freqHz: number;
  rocofHzPerSec: number;
  phasors: { mag: number; angleDeg: number }[];
  line: number;
}

export interface C37118VerificationResult {
  verified: boolean;
  stn: string;
  fnom: number;
  dataRate: number;
  dataFrameBytes: number;
  cfg2FrameBytes: number;
  phasorsChecked: number;
  analogsChecked: number;
  diagnostics: C37118FormalDiagnostic[];
  signalUnits: Record<string, string>;
}

interface ParsedC37118Formal {
  stn: string;
  idcode: number;
  fnom: number;
  dataRate: number;
  pmuLine: number;
  maxBytes?: number | undefined;
  explicitFrameSize?: number | undefined;
  phasors: C37118FormalPhasorSpec[];
  analogs: C37118FormalAnalogSpec[];
  digitalCount: number;
  frames: C37118FormalFrameEntry[];
}

const C37118_MAX_FRAMESIZE_BYTES = 65535;
const C37118_DATA_HEADER_AND_TRAILER_BYTES = 22; // SYNC(2)+FRAMESIZE(2)+IDCODE(2)+SOC(4)+FRACSEC(4)+STAT(2)+FREQ(2)+DFREQ(2)+CHK(2)
const C37118_CFG2_FIXED_BYTES = 54; // Header(20)+STN(16)+IDCODE(2)+FORMAT(2)+PHNMR(2)+ANNMR(2)+DGNMR(2)+FNOM(2)+CFGCNT(2)+DATA_RATE(2)+CHK(2)

const C37118_SI_UNIT_MAP: Record<string, string> = {
  V: "V",
  v: "V",
  volt: "V",
  volts: "V",
  mV: "V",
  mv: "V",
  kV: "V",
  kv: "V",
  MV: "V",
  A: "A",
  a: "A",
  amp: "A",
  amps: "A",
  ampere: "A",
  amperes: "A",
  mA: "A",
  ma: "A",
  kA: "A",
  ka: "A",
  Hz: "Hz",
  hz: "Hz",
  mHz: "Hz",
  kHz: "Hz",
  khz: "Hz",
  MHz: "Hz",
  mhz: "Hz",
  "Hz/s": "Hz/s",
  "hz/s": "Hz/s",
  rad: "rad",
  radian: "rad",
  radians: "rad",
  deg: "rad",
  degs: "rad",
  degree: "rad",
  degrees: "rad",
  "°": "rad",
  "rad/s": "rad/s",
  "deg/s": "rad/s",
  W: "W",
  w: "W",
  watt: "W",
  watts: "W",
  mW: "W",
  kW: "W",
  kw: "W",
  MW: "W",
  mw: "W",
  GW: "W",
  gw: "W",
  VA: "W",
  kVA: "W",
  MVA: "W",
  var: "W",
  kvar: "W",
  MVAR: "W",
  Mvar: "W",
  Ohm: "Ohm",
  ohm: "Ohm",
  Ω: "Ohm",
  kOhm: "Ohm",
  s: "s",
  sec: "s",
  ms: "s",
  min: "s",
  h: "s",
  K: "K",
  kelvin: "K",
  degC: "K",
  "°C": "K",
};

/**
 * Normalizes a C37.118 engineering unit string to a clean SI unit symbol.
 */
export function normalizeC37118SiUnit(rawUnit: string): string {
  const trimmed = rawUnit.replace(/^["']|["']$/g, "").trim();
  if (trimmed.length === 0) return "";
  const direct = C37118_SI_UNIT_MAP[trimmed];
  if (direct !== undefined) return direct;
  const lower = C37118_SI_UNIT_MAP[trimmed.toLowerCase()];
  if (lower !== undefined) return lower;
  return trimmed;
}

function findLineForToken(lines: string[], token: string, fallback: number = 1): number {
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").includes(token)) {
      return i + 1;
    }
  }
  return fallback;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseJsonC37118(source: string): ParsedC37118Formal {
  const lines = source.split(/\r?\n/);
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(source);
    if (typeof parsed === "object" && parsed !== null) {
      raw = parsed as Record<string, unknown>;
    }
  } catch {
    return {
      stn: "PMU_1",
      idcode: 1,
      fnom: 60,
      dataRate: 30,
      pmuLine: 1,
      phasors: [],
      analogs: [],
      digitalCount: 0,
      frames: [],
    };
  }

  const stn = typeof raw["stn"] === "string" ? raw["stn"] : "PMU_1";
  const idcode = asFiniteNumber(raw["idcode"]) ?? 1;
  const fnom = asFiniteNumber(raw["fnom"]) ?? 60;
  const dataRate = asFiniteNumber(raw["dataRate"] ?? raw["rate"]) ?? 30;
  const maxBytes = asFiniteNumber(raw["maxBytes"] ?? raw["mtu"]);
  const explicitFrameSize = asFiniteNumber(raw["framesize"] ?? raw["frameSize"]);

  const rawPhasors = Array.isArray(raw["phasors"]) ? raw["phasors"] : [];
  const phasors: C37118FormalPhasorSpec[] = [];
  for (const item of rawPhasors) {
    if (typeof item !== "object" || item === null) continue;
    const p = item as Record<string, unknown>;
    const name = typeof p["name"] === "string" ? p["name"] : `PHASOR_${phasors.length + 1}`;
    const typeRaw = typeof p["type"] === "string" ? p["type"].toUpperCase() : "V";
    const type: "V" | "I" = typeRaw === "I" ? "I" : "V";
    const format: "polar" | "rectangular" = p["format"] === "rectangular" ? "rectangular" : "polar";
    const scaleFactor = asFiniteNumber(p["scaleFactor"] ?? p["scale"]) ?? 1.0;
    const initialMag = asFiniteNumber(p["initialMag"] ?? p["mag"]);
    const initialAngleDeg = asFiniteNumber(p["initialAngleDeg"] ?? p["ang"]);
    const min = asFiniteNumber(p["min"]);
    const max = asFiniteNumber(p["max"]);
    const units = typeof p["units"] === "string" ? p["units"] : undefined;
    phasors.push({
      name,
      type,
      format,
      scaleFactor,
      initialMag,
      initialAngleDeg,
      min,
      max,
      units,
      line: findLineForToken(lines, `"${name}"`, 1),
    });
  }

  const rawAnalogs = Array.isArray(raw["analogs"]) ? raw["analogs"] : [];
  const analogs: C37118FormalAnalogSpec[] = [];
  for (const item of rawAnalogs) {
    if (typeof item !== "object" || item === null) continue;
    const a = item as Record<string, unknown>;
    const name = typeof a["name"] === "string" ? a["name"] : `ANALOG_${analogs.length + 1}`;
    const units = typeof a["units"] === "string" ? a["units"] : undefined;
    const scaleFactor = asFiniteNumber(a["scaleFactor"] ?? a["scale"]) ?? 1.0;
    const initialValue = asFiniteNumber(a["initialValue"] ?? a["init"]);
    const min = asFiniteNumber(a["min"]);
    const max = asFiniteNumber(a["max"]);
    analogs.push({
      name,
      units,
      scaleFactor,
      initialValue,
      min,
      max,
      line: findLineForToken(lines, `"${name}"`, 1),
    });
  }

  const rawDigitals = Array.isArray(raw["digitals"]) ? raw["digitals"] : [];
  const digitalCount = rawDigitals.length;

  const rawFrames = Array.isArray(raw["frames"]) ? raw["frames"] : [];
  const frames: C37118FormalFrameEntry[] = [];
  for (const item of rawFrames) {
    if (typeof item !== "object" || item === null) continue;
    const f = item as Record<string, unknown>;
    const timestamp = typeof f["timestamp"] === "string" ? f["timestamp"] : "";
    const freqHz = asFiniteNumber(f["freqHz"] ?? f["freq"]) ?? fnom;
    const rocofHzPerSec = asFiniteNumber(f["rocofHzPerSec"] ?? f["rocof"]) ?? 0;
    const rawFramePhasors = Array.isArray(f["phasors"]) ? f["phasors"] : [];
    const framePhasors: { mag: number; angleDeg: number }[] = [];
    for (const fp of rawFramePhasors) {
      if (typeof fp !== "object" || fp === null) continue;
      const fpRec = fp as Record<string, unknown>;
      framePhasors.push({
        mag: asFiniteNumber(fpRec["mag"]) ?? 0,
        angleDeg: asFiniteNumber(fpRec["angleDeg"] ?? fpRec["ang"]) ?? 0,
      });
    }
    frames.push({
      timestamp,
      freqHz,
      rocofHzPerSec,
      phasors: framePhasors,
      line: timestamp ? findLineForToken(lines, timestamp, 1) : 1,
    });
  }

  return {
    stn,
    idcode,
    fnom,
    dataRate,
    pmuLine: findLineForToken(lines, `"dataRate"`, findLineForToken(lines, `"fnom"`, 1)),
    maxBytes,
    explicitFrameSize,
    phasors,
    analogs,
    digitalCount,
    frames,
  };
}

function parseC37118ForVerification(source: string): ParsedC37118Formal {
  const trimmed = source.trim();
  if (trimmed.startsWith("{")) {
    return parseJsonC37118(trimmed);
  }

  let stn = "PMU_1";
  let idcode = 1;
  let fnom = 60;
  let dataRate = 30;
  let pmuLine = 1;
  let maxBytes: number | undefined;
  let explicitFrameSize: number | undefined;
  const phasors: C37118FormalPhasorSpec[] = [];
  const analogs: C37118FormalAnalogSpec[] = [];
  let digitalCount = 0;
  const frames: C37118FormalFrameEntry[] = [];

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const lineNum = i + 1;
    const line = rawLine
      .replace(/#.*$/, "")
      .replace(/\/\/.*$/, "")
      .trim();
    if (!line) continue;

    const parts = line.split(/\s+/);
    const cmd = (parts[0] ?? "").toLowerCase();

    if (cmd === "pmu") {
      pmuLine = lineNum;
      stn = parts[1] ?? stn;
      for (const tok of parts.slice(2)) {
        const eqIdx = tok.indexOf("=");
        if (eqIdx <= 0) continue;
        const k = tok.slice(0, eqIdx).toLowerCase();
        const v = tok.slice(eqIdx + 1);
        const n = Number(v);
        if (!Number.isFinite(n)) continue;
        if (k === "idcode") idcode = n;
        else if (k === "fnom") fnom = n;
        else if (k === "rate" || k === "datarate") dataRate = n;
        else if (k === "mtu" || k === "maxbytes") maxBytes = n;
        else if (k === "framesize") explicitFrameSize = n;
      }
      continue;
    }

    if (cmd === "phasor" && parts.length >= 3) {
      const name = parts[1] ?? `PHASOR_${phasors.length + 1}`;
      const type = (parts[2] ?? "").toUpperCase() === "I" ? "I" : "V";
      let format: "polar" | "rectangular" = "polar";
      let scaleFactor = 1.0;
      let initialMag: number | undefined;
      let initialAngleDeg: number | undefined;
      let min: number | undefined;
      let max: number | undefined;
      let units: string | undefined;

      for (const tok of parts.slice(3)) {
        const eqIdx = tok.indexOf("=");
        if (eqIdx <= 0) continue;
        const k = tok.slice(0, eqIdx).toLowerCase();
        const v = tok.slice(eqIdx + 1);
        if (k === "format" && v === "rectangular") format = "rectangular";
        else if (k === "units") units = v;
        else {
          const n = Number(v);
          if (!Number.isFinite(n)) continue;
          if (k === "scale" || k === "scalefactor") scaleFactor = n;
          else if (k === "mag") initialMag = n;
          else if (k === "ang") initialAngleDeg = n;
          else if (k === "min") min = n;
          else if (k === "max") max = n;
        }
      }

      phasors.push({
        name,
        type,
        format,
        scaleFactor,
        initialMag,
        initialAngleDeg,
        min,
        max,
        units,
        line: lineNum,
      });
      continue;
    }

    if (cmd === "analog" && parts.length >= 2) {
      const name = parts[1] ?? `ANALOG_${analogs.length + 1}`;
      let units: string | undefined;
      let scaleFactor = 1.0;
      let initialValue: number | undefined;
      let min: number | undefined;
      let max: number | undefined;

      for (const tok of parts.slice(2)) {
        const eqIdx = tok.indexOf("=");
        if (eqIdx <= 0) continue;
        const k = tok.slice(0, eqIdx).toLowerCase();
        const v = tok.slice(eqIdx + 1);
        if (k === "units") {
          units = v;
        } else {
          const n = Number(v);
          if (!Number.isFinite(n)) continue;
          if (k === "scale" || k === "scalefactor") scaleFactor = n;
          else if (k === "init") initialValue = n;
          else if (k === "min") min = n;
          else if (k === "max") max = n;
        }
      }

      analogs.push({
        name,
        units,
        scaleFactor,
        initialValue,
        min,
        max,
        line: lineNum,
      });
      continue;
    }

    if (cmd === "digital" && parts.length >= 2) {
      digitalCount++;
      continue;
    }

    if (cmd === "frame" && parts.length >= 4) {
      const timestamp = parts[1] ?? "";
      const freqHz = Number(parts[2]);
      const rocofHzPerSec = Number(parts[3]);
      frames.push({
        timestamp,
        freqHz,
        rocofHzPerSec,
        phasors: [],
        line: lineNum,
      });
    }
  }

  return {
    stn,
    idcode,
    fnom,
    dataRate,
    pmuLine,
    maxBytes,
    explicitFrameSize,
    phasors,
    analogs,
    digitalCount,
    frames,
  };
}

/**
 * Extracts normalized SI unit strings (`V`, `A`, `Hz`, `rad`, `W`, etc.) per C37.118 channel name.
 */
export function extractC37118SignalUnits(source: string): Record<string, string> {
  const cfg = parseC37118ForVerification(source);
  const units: Record<string, string> = {};

  for (const ph of cfg.phasors) {
    if (ph.units !== undefined && ph.units.trim().length > 0) {
      const norm = normalizeC37118SiUnit(ph.units);
      if (norm.length > 0) {
        units[ph.name] = norm;
      }
    } else {
      units[ph.name] = ph.type === "I" ? "A" : "V";
    }
  }

  for (const an of cfg.analogs) {
    if (an.units !== undefined && an.units.trim().length > 0) {
      const norm = normalizeC37118SiUnit(an.units);
      if (norm.length > 0) {
        units[an.name] = norm;
      }
    }
  }

  return units;
}

function isReportingRateCompatibleWithFnom(fnom: number, dataRate: number): boolean {
  if (!Number.isFinite(dataRate) || dataRate <= 0) return false;
  if (fnom !== 50 && fnom !== 60) return false;
  if (dataRate > fnom * 4) return false;

  if (dataRate >= 1) {
    const dividesFnom = Math.abs(fnom / dataRate - Math.round(fnom / dataRate)) < 1e-6;
    const multipleOfFnom = Math.abs(dataRate / fnom - Math.round(dataRate / fnom)) < 1e-6;
    return dividesFnom || multipleOfFnom;
  }

  const secondsPerFrame = 1 / dataRate;
  return Math.abs(secondsPerFrame - Math.round(secondsPerFrame)) < 1e-6;
}

/**
 * Formally verifies IEEE C37.118 PMU reporting rate & nominal frequency validity,
 * 16-bit FRAMESIZE byte capacity, and `KnownBitsValue`-based 16-bit integer
 * phasor/analog range representability.
 */
export function verifyC37118Formal(source: string): C37118VerificationResult {
  const cfg = parseC37118ForVerification(source);
  const diagnostics: C37118FormalDiagnostic[] = [];

  // 1. Nominal frequency & reporting rate check (C37118_RATE_INVALID)
  if (cfg.fnom !== 50 && cfg.fnom !== 60) {
    diagnostics.push({
      code: "C37118_RATE_INVALID",
      severity: "error",
      line: cfg.pmuLine,
      message: `PMU '${cfg.stn}' nominal frequency ${cfg.fnom} Hz is invalid; IEEE C37.118 requires 50 or 60 Hz.`,
    });
  } else if (!isReportingRateCompatibleWithFnom(cfg.fnom, cfg.dataRate)) {
    diagnostics.push({
      code: "C37118_RATE_INVALID",
      severity: "error",
      line: cfg.pmuLine,
      message: `PMU '${cfg.stn}' reporting rate ${cfg.dataRate} frames/s is invalid or incompatible with ${cfg.fnom} Hz nominal frequency.`,
    });
  }

  // 2. Frame byte-size capacity check (C37118_FRAME_OVERFLOW)
  const digitalWords = Math.ceil(cfg.digitalCount / 16);
  const dataFrameBytes =
    C37118_DATA_HEADER_AND_TRAILER_BYTES + cfg.phasors.length * 4 + cfg.analogs.length * 2 + digitalWords * 2;
  const cfg2FrameBytes =
    C37118_CFG2_FIXED_BYTES +
    (cfg.phasors.length + cfg.analogs.length + digitalWords * 16) * 16 +
    cfg.phasors.length * 4 +
    cfg.analogs.length * 4 +
    digitalWords * 4;

  const byteLimit =
    cfg.maxBytes !== undefined && cfg.maxBytes > 0
      ? Math.min(cfg.maxBytes, C37118_MAX_FRAMESIZE_BYTES)
      : C37118_MAX_FRAMESIZE_BYTES;

  if (cfg.explicitFrameSize !== undefined && cfg.explicitFrameSize > C37118_MAX_FRAMESIZE_BYTES) {
    diagnostics.push({
      code: "C37118_FRAME_OVERFLOW",
      severity: "error",
      line: cfg.pmuLine,
      message: `PMU '${cfg.stn}' declared FRAMESIZE ${cfg.explicitFrameSize} bytes exceeds 16-bit C37.118 limit (${C37118_MAX_FRAMESIZE_BYTES} bytes).`,
    });
  }

  if (dataFrameBytes > byteLimit || cfg2FrameBytes > byteLimit) {
    const actualMax = Math.max(dataFrameBytes, cfg2FrameBytes);
    diagnostics.push({
      code: "C37118_FRAME_OVERFLOW",
      severity: "error",
      line: cfg.pmuLine,
      message: `PMU '${cfg.stn}' frame size (${actualMax} bytes; data=${dataFrameBytes} B, cfg2=${cfg2FrameBytes} B) overflows ${byteLimit}-byte frame capacity.`,
    });
  }

  for (const frame of cfg.frames) {
    if (frame.phasors.length > cfg.phasors.length) {
      diagnostics.push({
        code: "C37118_FRAME_OVERFLOW",
        severity: "error",
        line: frame.line,
        message: `Data frame '${frame.timestamp}' carries ${frame.phasors.length} phasor(s), exceeding CFG-2 channel count (${cfg.phasors.length}).`,
      });
    }
  }

  // 3. KnownBitsValue 16-bit integer phasor & analog representability check (C37118_PHASOR_RANGE_OVERFLOW)
  const known16 = KnownBitsValue.top(16);
  const signed16 = known16.toNumericalInterval(true);
  const unsigned16 = known16.toNumericalInterval(false);

  for (const ph of cfg.phasors) {
    if (!Number.isFinite(ph.scaleFactor) || ph.scaleFactor <= 0) {
      diagnostics.push({
        code: "C37118_PHASOR_RANGE_OVERFLOW",
        severity: "error",
        line: ph.line,
        channelName: ph.name,
        message: `Phasor channel '${ph.name}' has non-positive scaleFactor (${ph.scaleFactor}), preventing 16-bit integer encoding.`,
      });
      continue;
    }

    const interval = ph.format === "polar" ? unsigned16 : signed16;
    const physMin = interval.low * ph.scaleFactor;
    const physMax = interval.high * ph.scaleFactor;
    const tol = Math.max(1e-12, ph.scaleFactor * 1e-9, Math.abs(physMax - physMin) * 1e-12);

    if (ph.initialMag !== undefined && (ph.initialMag < physMin - tol || ph.initialMag > physMax + tol)) {
      const kindLabel = ph.format === "polar" ? "16-bit unsigned polar" : "16-bit signed rectangular";
      diagnostics.push({
        code: "C37118_PHASOR_RANGE_OVERFLOW",
        severity: "error",
        line: ph.line,
        channelName: ph.name,
        message: `Phasor '${ph.name}' magnitude ${ph.initialMag} (scale=${ph.scaleFactor}) overflows ${kindLabel} representable range [${physMin}..${physMax}].`,
      });
      continue;
    }

    if (ph.min !== undefined || ph.max !== undefined) {
      const reqMin = ph.min ?? physMin;
      const reqMax = ph.max ?? physMax;
      if (reqMin < physMin - tol || reqMax > physMax + tol || reqMin > reqMax) {
        diagnostics.push({
          code: "C37118_PHASOR_RANGE_OVERFLOW",
          severity: "error",
          line: ph.line,
          channelName: ph.name,
          message: `Phasor '${ph.name}' range [${reqMin}..${reqMax}] overflows 16-bit representable range [${physMin}..${physMax}] at scale=${ph.scaleFactor}.`,
        });
      }
    }
  }

  for (const an of cfg.analogs) {
    if (!Number.isFinite(an.scaleFactor) || an.scaleFactor <= 0) {
      diagnostics.push({
        code: "C37118_PHASOR_RANGE_OVERFLOW",
        severity: "error",
        line: an.line,
        channelName: an.name,
        message: `Analog channel '${an.name}' has non-positive scaleFactor (${an.scaleFactor}), preventing 16-bit signed encoding.`,
      });
      continue;
    }

    const physMin = signed16.low * an.scaleFactor;
    const physMax = signed16.high * an.scaleFactor;
    const tol = Math.max(1e-12, an.scaleFactor * 1e-9, Math.abs(physMax - physMin) * 1e-12);

    if (an.initialValue !== undefined && (an.initialValue < physMin - tol || an.initialValue > physMax + tol)) {
      diagnostics.push({
        code: "C37118_PHASOR_RANGE_OVERFLOW",
        severity: "error",
        line: an.line,
        channelName: an.name,
        message: `Analog channel '${an.name}' value ${an.initialValue} (scale=${an.scaleFactor}) overflows 16-bit signed representable range [${physMin}..${physMax}].`,
      });
      continue;
    }

    if (an.min !== undefined || an.max !== undefined) {
      const reqMin = an.min ?? physMin;
      const reqMax = an.max ?? physMax;
      if (reqMin < physMin - tol || reqMax > physMax + tol || reqMin > reqMax) {
        diagnostics.push({
          code: "C37118_PHASOR_RANGE_OVERFLOW",
          severity: "error",
          line: an.line,
          channelName: an.name,
          message: `Analog channel '${an.name}' range [${reqMin}..${reqMax}] overflows 16-bit signed representable range [${physMin}..${physMax}] at scale=${an.scaleFactor}.`,
        });
      }
    }
  }

  for (const frame of cfg.frames) {
    const count = Math.min(frame.phasors.length, cfg.phasors.length);
    for (let idx = 0; idx < count; idx++) {
      const ph = cfg.phasors[idx];
      const val = frame.phasors[idx];
      if (!ph || !val || !Number.isFinite(ph.scaleFactor) || ph.scaleFactor <= 0) continue;
      const interval = ph.format === "polar" ? unsigned16 : signed16;
      const physMin = interval.low * ph.scaleFactor;
      const physMax = interval.high * ph.scaleFactor;
      const tol = Math.max(1e-12, ph.scaleFactor * 1e-9, Math.abs(physMax - physMin) * 1e-12);
      if (val.mag < physMin - tol || val.mag > physMax + tol) {
        diagnostics.push({
          code: "C37118_PHASOR_RANGE_OVERFLOW",
          severity: "error",
          line: frame.line,
          channelName: ph.name,
          message: `Frame '${frame.timestamp}' phasor '${ph.name}' magnitude ${val.mag} overflows 16-bit range [${physMin}..${physMax}].`,
        });
      }
    }
  }

  const signalUnits = extractC37118SignalUnits(source);
  const verified = diagnostics.every((d) => d.severity !== "error");

  return {
    verified,
    stn: cfg.stn,
    fnom: cfg.fnom,
    dataRate: cfg.dataRate,
    dataFrameBytes,
    cfg2FrameBytes,
    phasorsChecked: cfg.phasors.length,
    analogsChecked: cfg.analogs.length,
    diagnostics,
    signalUnits,
  };
}
