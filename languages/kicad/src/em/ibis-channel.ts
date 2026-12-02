// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Clean-Room IBIS (`.ibs`) Parser & Channel Eye Simulator.
 *
 * Implements:
 * 1. IBIS 3.2–7.x ASCII parser (`parseIbisFile`) supporting `[Component]`,
 *    `[Package]`, `[Pin]`, `[Model]`, `[Voltage Range]`, `[Ramp]`, `[Pullup]`,
 *    `[Pulldown]`, `[GND Clamp]`, `[POWER Clamp]`, `[Rising Waveform]`,
 *    `[Falling Waveform]`, `[Model Spec]`, SI scaling suffixes (`f`..`T`, `meg`),
 *    comments (`|`), and `NA` entries.
 * 2. Frequency-domain + nonlinear-boundary IBIS channel eye simulator
 *    (`simulateIbisChannel`) cascading driver output impedance & `C_comp`,
 *    causal dispersive lossy transmission line, optional 3D EM via S-parameter
 *    discontinuity (`Via3dEmResult`), and receiver `C_comp` / ODT / ESD clamps,
 *    with deterministic PRBS-7 stimulus and CDR-aligned eye metric extraction.
 */

import type { Via3dEmResult, Via3dFrequencyPoint } from "./via-3d-em.js";

const C0 = 2.99792458e8; // m/s
const DB_TO_NP = 1 / 8.685889638065035;

// ---------------------------------------------------------------------------
// Public Types — Parser
// ---------------------------------------------------------------------------

export type IbisCorner = "typ" | "min" | "max";

export interface IbisTriple {
  typ: number;
  min?: number | undefined;
  max?: number | undefined;
}

export interface IbisCurvePoint {
  voltage: number;
  typ: number;
  min?: number | undefined;
  max?: number | undefined;
}

export interface IbisWaveformPoint {
  timeNs: number;
  typ: number;
  min?: number | undefined;
  max?: number | undefined;
}

export interface IbisWaveformTable {
  rFixtureOhm: number;
  vFixtureV: number;
  points: IbisWaveformPoint[];
}

export interface IbisRamp {
  dVTyp: number;
  dtTypNs: number;
  dVMin?: number;
  dtMinNs?: number;
  dVMax?: number;
  dtMaxNs?: number;
}

export interface IbisModel {
  name: string;
  modelType: string;
  polarity?: string | undefined;
  enable?: string | undefined;
  vinh?: number | undefined;
  vinl?: number | undefined;
  cCompPf: IbisTriple;
  voltageRangeV: IbisTriple;
  rampDvDt?: IbisRamp | undefined;
  pullup: IbisCurvePoint[];
  pulldown: IbisCurvePoint[];
  gndClamp: IbisCurvePoint[];
  powerClamp: IbisCurvePoint[];
  risingWaveforms: IbisWaveformTable[];
  fallingWaveforms: IbisWaveformTable[];
}

export interface IbisPin {
  pin: string;
  signalName: string;
  modelName: string;
  rPinOhm?: number | undefined;
  lPinNh?: number | undefined;
  cPinPf?: number | undefined;
}

export interface IbisComponent {
  name: string;
  manufacturer?: string | undefined;
  packageRlc: {
    rPkgOhm: IbisTriple;
    lPkgNh: IbisTriple;
    cPkgPf: IbisTriple;
  };
  pins: IbisPin[];
}

export interface IbisFile {
  ibisVersion: string;
  fileName: string;
  components: IbisComponent[];
  models: Record<string, IbisModel>;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Public Types — Channel Eye Simulator
// ---------------------------------------------------------------------------

export interface IbisChannelOptions {
  ibis: IbisFile | string;
  driverModelName: string;
  receiverModelName?: string | undefined;
  corner?: IbisCorner | undefined;
  dataRateGbps: number;
  channelLengthMm: number;
  channelZ0Ohm?: number | undefined;
  attenuationDbPerMmAt10GHz?: number | undefined;
  er?: number | undefined;
  viaEmResult?: Via3dEmResult | undefined;
  bitCount?: number | undefined;
  samplesPerUi?: number | undefined;
  terminationOhm?: number | undefined;
  requiredEyeHeightMv?: number | undefined;
  requiredEyeWidthUi?: number | undefined;
}

export interface IbisEyeResult {
  driverModel: string;
  receiverModel: string;
  corner: IbisCorner;
  dataRateGbps: number;
  uiPs: number;
  driverImpedanceOhm: number;
  driverSwingV: number;
  riseTime2080Ps: number;
  receiverCcompPf: number;
  eyeHeightMv: number;
  eyeWidthPs: number;
  eyeWidthUi: number;
  jitterPs: number;
  overshootMv: number;
  undershootMv: number;
  eyeMaskPassed: boolean;
  eyeGridStats: {
    midpointV: number;
    upperBoundV: number;
    lowerBoundV: number;
  };
  sampledTracesMv: number[][];
}

// ---------------------------------------------------------------------------
// IBIS Number, SI Suffix, and Line Helpers
// ---------------------------------------------------------------------------

const SI_SCALE: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
};

const IBIS_NUMBER_RE =
  /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(meg|MEG|Meg|[fpnumkKMGT])?(?:ohm|OHM|Ohm|Hz|hz|HZ|[vVaAfFhHsS])?$/;

function parseIbisNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toUpperCase() === "NA") {
    return undefined;
  }
  const match = IBIS_NUMBER_RE.exec(trimmed);
  if (!match) return undefined;
  const mantissa = Number(match[1]);
  if (!Number.isFinite(mantissa)) return undefined;
  const suffix = match[2];
  if (suffix === undefined) return mantissa;
  const lower = suffix.toLowerCase();
  if (lower === "meg") {
    return mantissa * 1e6;
  }
  const factor = SI_SCALE[suffix];
  return factor !== undefined ? mantissa * factor : mantissa;
}

function parseIbisTriple(tokens: readonly string[], scale = 1, fallbackTyp = 0): IbisTriple {
  const typRaw = parseIbisNumber(tokens[0]);
  const minRaw = parseIbisNumber(tokens[1]);
  const maxRaw = parseIbisNumber(tokens[2]);
  const typ =
    typRaw !== undefined
      ? typRaw * scale
      : minRaw !== undefined && maxRaw !== undefined
        ? 0.5 * (minRaw + maxRaw) * scale
        : (minRaw ?? maxRaw ?? fallbackTyp) * (minRaw !== undefined || maxRaw !== undefined ? scale : 1);

  const out: IbisTriple = { typ };
  if (minRaw !== undefined) out.min = minRaw * scale;
  if (maxRaw !== undefined) out.max = maxRaw * scale;
  return out;
}

function parseRampPair(token: string | undefined): { dV: number; dtNs: number } | undefined {
  if (token === undefined) return undefined;
  const trimmed = token.trim();
  if (trimmed.length === 0 || trimmed.toUpperCase() === "NA") return undefined;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const dV = parseIbisNumber(trimmed.slice(0, slashIdx));
  const dtS = parseIbisNumber(trimmed.slice(slashIdx + 1));
  if (dV === undefined || dtS === undefined || dtS <= 0) return undefined;
  return { dV, dtNs: dtS * 1e9 };
}

function stripComment(line: string, commentChar: string): string {
  const idx = line.indexOf(commentChar);
  return idx >= 0 ? line.slice(0, idx) : line;
}

function splitTokens(line: string): string[] {
  return line
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

function extractEqualsSubparam(line: string): { key: string; valueTokens: string[] } | undefined {
  const eqIdx = line.indexOf("=");
  if (eqIdx >= 0) {
    const key = line.slice(0, eqIdx).trim();
    const rhs = line.slice(eqIdx + 1).trim();
    if (key.length > 0) {
      return { key, valueTokens: splitTokens(rhs) };
    }
  }
  const tokens = splitTokens(line);
  if (tokens.length >= 2) {
    return { key: tokens[0]!, valueTokens: tokens.slice(1) };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Clean-Room IBIS Parser
// ---------------------------------------------------------------------------

type ActiveSection =
  | { kind: "none" }
  | { kind: "ignore" }
  | { kind: "package" }
  | { kind: "pin" }
  | { kind: "model_header" }
  | { kind: "voltage_range" }
  | { kind: "ramp" }
  | { kind: "model_spec" }
  | { kind: "curve"; target: "pullup" | "pulldown" | "gndClamp" | "powerClamp" }
  | { kind: "waveform"; table: IbisWaveformTable };

function createDefaultModel(name: string): IbisModel {
  return {
    name,
    modelType: "I/O",
    cCompPf: { typ: 0 },
    voltageRangeV: { typ: 3.3 },
    pullup: [],
    pulldown: [],
    gndClamp: [],
    powerClamp: [],
    risingWaveforms: [],
    fallingWaveforms: [],
  };
}

function parseCurveRow(
  tokens: readonly string[],
  warnings: string[],
  lineNum: number,
  sectionName: string,
): IbisCurvePoint | undefined {
  if (tokens.length < 2) return undefined;
  const v = parseIbisNumber(tokens[0]);
  if (v === undefined) {
    warnings.push(`Line ${lineNum}: invalid voltage '${tokens[0]}' in [${sectionName}]`);
    return undefined;
  }
  const minVal = parseIbisNumber(tokens[2]);
  const maxVal = parseIbisNumber(tokens[3]);
  const typRaw = parseIbisNumber(tokens[1]);
  let typVal = typRaw;
  if (typVal === undefined) {
    if (minVal !== undefined && maxVal !== undefined) {
      typVal = 0.5 * (minVal + maxVal);
    } else if (minVal !== undefined) {
      typVal = minVal;
    } else if (maxVal !== undefined) {
      typVal = maxVal;
    } else {
      return undefined;
    }
  }
  const pt: IbisCurvePoint = { voltage: v, typ: typVal };
  if (minVal !== undefined) pt.min = minVal;
  if (maxVal !== undefined) pt.max = maxVal;
  return pt;
}

function parseWaveformRow(
  tokens: readonly string[],
  warnings: string[],
  lineNum: number,
): IbisWaveformPoint | undefined {
  if (tokens.length < 2) return undefined;
  const tS = parseIbisNumber(tokens[0]);
  if (tS === undefined) {
    warnings.push(`Line ${lineNum}: invalid time '${tokens[0]}' in waveform table`);
    return undefined;
  }
  const minVal = parseIbisNumber(tokens[2]);
  const maxVal = parseIbisNumber(tokens[3]);
  const typRaw = parseIbisNumber(tokens[1]);
  let typVal = typRaw;
  if (typVal === undefined) {
    if (minVal !== undefined && maxVal !== undefined) {
      typVal = 0.5 * (minVal + maxVal);
    } else if (minVal !== undefined) {
      typVal = minVal;
    } else if (maxVal !== undefined) {
      typVal = maxVal;
    } else {
      return undefined;
    }
  }
  const pt: IbisWaveformPoint = { timeNs: tS * 1e9, typ: typVal };
  if (minVal !== undefined) pt.min = minVal;
  if (maxVal !== undefined) pt.max = maxVal;
  return pt;
}

/**
 * Parses an ASCII IBIS (`.ibs`) file into structured component, package, pin,
 * and behavioral buffer model records.
 */
export function parseIbisFile(source: string): IbisFile {
  let ibisVersion = "";
  let fileName = "";
  let commentChar = "|";
  const components: IbisComponent[] = [];
  const models: Record<string, IbisModel> = {};
  const warnings: string[] = [];

  let currentComponent: IbisComponent | undefined;
  let currentModel: IbisModel | undefined;
  let section: ActiveSection = { kind: "none" };
  let sawCComp = false;

  const lines = source.split(/\r\n|\n|\r/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineNum = lineIdx + 1;
    const rawLine = lines[lineIdx] ?? "";
    const stripped = stripComment(rawLine, commentChar).trim();
    if (stripped.length === 0) continue;

    // Check for [Keyword]
    if (stripped.startsWith("[")) {
      const closeBracket = stripped.indexOf("]");
      if (closeBracket > 0) {
        const keyword = stripped.slice(1, closeBracket).trim();
        const kwLower = keyword.toLowerCase();
        const rest = stripped.slice(closeBracket + 1).trim();

        if (kwLower === "end") {
          break;
        }
        if (kwLower === "comment char") {
          if (rest.length > 0) commentChar = rest[0]!;
          section = { kind: "ignore" };
          continue;
        }
        if (kwLower === "ibis ver") {
          ibisVersion = rest;
          section = { kind: "ignore" };
          continue;
        }
        if (kwLower === "file name") {
          fileName = rest;
          section = { kind: "ignore" };
          continue;
        }
        if (
          kwLower === "file rev" ||
          kwLower === "date" ||
          kwLower === "source" ||
          kwLower === "notes" ||
          kwLower === "disclaimer" ||
          kwLower === "copyright"
        ) {
          section = { kind: "ignore" };
          continue;
        }
        if (kwLower === "component") {
          const compName = rest.length > 0 ? rest : `Component_${components.length + 1}`;
          currentComponent = {
            name: compName,
            packageRlc: {
              rPkgOhm: { typ: 0 },
              lPkgNh: { typ: 0 },
              cPkgPf: { typ: 0 },
            },
            pins: [],
          };
          components.push(currentComponent);
          currentModel = undefined;
          section = { kind: "ignore" };
          continue;
        }
        if (kwLower === "manufacturer") {
          if (currentComponent && rest.length > 0) {
            currentComponent.manufacturer = rest;
          }
          section = { kind: "ignore" };
          continue;
        }
        if (kwLower === "package") {
          section = currentComponent ? { kind: "package" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "pin") {
          section = currentComponent ? { kind: "pin" } : { kind: "ignore" };
          continue;
        }
        if (
          kwLower === "pin mapping" ||
          kwLower === "diff pin" ||
          kwLower === "series pin mapping" ||
          kwLower === "series switch groups" ||
          kwLower === "package model" ||
          kwLower === "model selector"
        ) {
          section = { kind: "ignore" };
          continue;
        }
        if (kwLower === "model") {
          const modelName = splitTokens(rest)[0] ?? `Model_${Object.keys(models).length + 1}`;
          currentModel = createDefaultModel(modelName);
          models[modelName] = currentModel;
          sawCComp = false;
          section = { kind: "model_header" };
          continue;
        }
        if (kwLower === "voltage range") {
          section = currentModel ? { kind: "voltage_range" } : { kind: "ignore" };
          if (currentModel && rest.length > 0) {
            currentModel.voltageRangeV = parseIbisTriple(splitTokens(rest), 1, 3.3);
          }
          continue;
        }
        if (kwLower === "ramp") {
          section = currentModel ? { kind: "ramp" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "model spec") {
          section = currentModel ? { kind: "model_spec" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "pullup") {
          section = currentModel ? { kind: "curve", target: "pullup" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "pulldown") {
          section = currentModel ? { kind: "curve", target: "pulldown" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "gnd clamp") {
          section = currentModel ? { kind: "curve", target: "gndClamp" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "power clamp") {
          section = currentModel ? { kind: "curve", target: "powerClamp" } : { kind: "ignore" };
          continue;
        }
        if (kwLower === "rising waveform") {
          if (currentModel) {
            const table: IbisWaveformTable = { rFixtureOhm: 50, vFixtureV: 0, points: [] };
            currentModel.risingWaveforms.push(table);
            section = { kind: "waveform", table };
          } else {
            section = { kind: "ignore" };
          }
          continue;
        }
        if (kwLower === "falling waveform") {
          if (currentModel) {
            const table: IbisWaveformTable = { rFixtureOhm: 50, vFixtureV: 0, points: [] };
            currentModel.fallingWaveforms.push(table);
            section = { kind: "waveform", table };
          } else {
            section = { kind: "ignore" };
          }
          continue;
        }

        // Other IBIS keywords (e.g. [Temperature Range], [Pullup Reference], [Submodel], etc.)
        section = { kind: "ignore" };
        continue;
      }
    }

    // Parse active section body
    if (section.kind === "package" && currentComponent) {
      const tokens = splitTokens(stripped);
      const param = tokens[0]?.toLowerCase();
      const valTokens = tokens.slice(1);
      if (param === "r_pkg") {
        currentComponent.packageRlc.rPkgOhm = parseIbisTriple(valTokens, 1, 0);
      } else if (param === "l_pkg") {
        currentComponent.packageRlc.lPkgNh = parseIbisTriple(valTokens, 1e9, 0);
      } else if (param === "c_pkg") {
        currentComponent.packageRlc.cPkgPf = parseIbisTriple(valTokens, 1e12, 0);
      }
      continue;
    }

    if (section.kind === "pin" && currentComponent) {
      const tokens = splitTokens(stripped);
      if (tokens.length >= 3) {
        if (tokens[0]!.toLowerCase() === "pin" && tokens[1]!.toLowerCase() === "signal_name") {
          continue;
        }
        const pinObj: IbisPin = {
          pin: tokens[0]!,
          signalName: tokens[1]!,
          modelName: tokens[2]!,
        };
        const rPin = parseIbisNumber(tokens[3]);
        const lPin = parseIbisNumber(tokens[4]);
        const cPin = parseIbisNumber(tokens[5]);
        if (rPin !== undefined) pinObj.rPinOhm = rPin;
        if (lPin !== undefined) pinObj.lPinNh = lPin * 1e9;
        if (cPin !== undefined) pinObj.cPinPf = cPin * 1e12;
        currentComponent.pins.push(pinObj);
      }
      continue;
    }

    if (section.kind === "model_header" && currentModel) {
      const parsed = extractEqualsSubparam(stripped);
      if (!parsed) continue;
      const keyLower = parsed.key.toLowerCase();
      if (keyLower === "model_type" && parsed.valueTokens[0] !== undefined) {
        currentModel.modelType = parsed.valueTokens[0];
      } else if (keyLower === "polarity" && parsed.valueTokens[0] !== undefined) {
        currentModel.polarity = parsed.valueTokens[0];
      } else if (keyLower === "enable" && parsed.valueTokens[0] !== undefined) {
        currentModel.enable = parsed.valueTokens[0];
      } else if (keyLower === "vinh") {
        const val = parseIbisNumber(parsed.valueTokens[0]);
        if (val !== undefined) currentModel.vinh = val;
      } else if (keyLower === "vinl") {
        const val = parseIbisNumber(parsed.valueTokens[0]);
        if (val !== undefined) currentModel.vinl = val;
      } else if (keyLower === "c_comp") {
        currentModel.cCompPf = parseIbisTriple(parsed.valueTokens, 1e12, 0);
        sawCComp = true;
      } else if (
        !sawCComp &&
        (keyLower === "c_comp_pullup" ||
          keyLower === "c_comp_pulldown" ||
          keyLower === "c_comp_power_clamp" ||
          keyLower === "c_comp_gnd_clamp")
      ) {
        const part = parseIbisTriple(parsed.valueTokens, 1e12, 0);
        currentModel.cCompPf.typ += part.typ;
        if (part.min !== undefined) {
          currentModel.cCompPf.min = (currentModel.cCompPf.min ?? 0) + part.min;
        }
        if (part.max !== undefined) {
          currentModel.cCompPf.max = (currentModel.cCompPf.max ?? 0) + part.max;
        }
      }
      continue;
    }

    if (section.kind === "voltage_range" && currentModel) {
      const tokens = splitTokens(stripped);
      if (tokens.length >= 1) {
        currentModel.voltageRangeV = parseIbisTriple(tokens, 1, 3.3);
      }
      continue;
    }

    if (section.kind === "model_spec" && currentModel) {
      const parsed = extractEqualsSubparam(stripped);
      if (!parsed) continue;
      const keyLower = parsed.key.toLowerCase();
      if (keyLower === "vinh" && currentModel.vinh === undefined) {
        const val = parseIbisNumber(parsed.valueTokens[0]);
        if (val !== undefined) currentModel.vinh = val;
      } else if (keyLower === "vinl" && currentModel.vinl === undefined) {
        const val = parseIbisNumber(parsed.valueTokens[0]);
        if (val !== undefined) currentModel.vinl = val;
      }
      continue;
    }

    if (section.kind === "ramp" && currentModel) {
      const parsed = extractEqualsSubparam(stripped);
      if (!parsed) continue;
      const keyLower = parsed.key.toLowerCase();
      if (keyLower === "dv/dt_r" || keyLower === "dv/dt_f") {
        const typPair = parseRampPair(parsed.valueTokens[0]);
        const minPair = parseRampPair(parsed.valueTokens[1]);
        const maxPair = parseRampPair(parsed.valueTokens[2]);
        if (typPair !== undefined) {
          const ramp: IbisRamp = {
            dVTyp: typPair.dV,
            dtTypNs: typPair.dtNs,
          };
          if (minPair !== undefined) {
            ramp.dVMin = minPair.dV;
            ramp.dtMinNs = minPair.dtNs;
          }
          if (maxPair !== undefined) {
            ramp.dVMax = maxPair.dV;
            ramp.dtMaxNs = maxPair.dtNs;
          }
          // Prefer dV/dt_r if both are specified, use dV/dt_f as fallback
          if (keyLower === "dv/dt_r" || currentModel.rampDvDt === undefined) {
            currentModel.rampDvDt = ramp;
          }
        }
      }
      continue;
    }

    if (section.kind === "curve" && currentModel) {
      const tokens = splitTokens(stripped);
      const pt = parseCurveRow(tokens, warnings, lineNum, section.target);
      if (pt) {
        currentModel[section.target].push(pt);
      }
      continue;
    }

    if (section.kind === "waveform") {
      const eqIdx = stripped.indexOf("=");
      if (eqIdx >= 0) {
        const keyLower = stripped.slice(0, eqIdx).trim().toLowerCase();
        const rhsTokens = splitTokens(stripped.slice(eqIdx + 1));
        const val = parseIbisNumber(rhsTokens[0]);
        if (val !== undefined) {
          if (keyLower === "r_fixture") {
            section.table.rFixtureOhm = val;
          } else if (keyLower === "v_fixture") {
            section.table.vFixtureV = val;
          }
        }
        continue;
      }
      const tokens = splitTokens(stripped);
      const lower0 = tokens[0]?.toLowerCase() ?? "";
      if (
        lower0 === "r_fixture" ||
        lower0 === "v_fixture" ||
        lower0 === "v_fixture_min" ||
        lower0 === "v_fixture_max" ||
        lower0 === "c_fixture" ||
        lower0 === "l_fixture" ||
        lower0 === "r_dut" ||
        lower0 === "l_dut" ||
        lower0 === "c_dut"
      ) {
        const val = parseIbisNumber(tokens[1]);
        if (val !== undefined) {
          if (lower0 === "r_fixture") section.table.rFixtureOhm = val;
          else if (lower0 === "v_fixture") section.table.vFixtureV = val;
        }
        continue;
      }
      const pt = parseWaveformRow(tokens, warnings, lineNum);
      if (pt) {
        section.table.points.push(pt);
      }
    }
  }

  // Sort I-V curves by voltage ascending for fast interpolation
  for (const model of Object.values(models)) {
    model.pullup.sort((a, b) => a.voltage - b.voltage);
    model.pulldown.sort((a, b) => a.voltage - b.voltage);
    model.gndClamp.sort((a, b) => a.voltage - b.voltage);
    model.powerClamp.sort((a, b) => a.voltage - b.voltage);
  }

  if (ibisVersion.length === 0) {
    warnings.push("Missing [IBIS Ver] header.");
  }
  for (const comp of components) {
    for (const pin of comp.pins) {
      const mUpper = pin.modelName.toUpperCase();
      if (mUpper === "POWER" || mUpper === "GND" || mUpper === "NC") continue;
      if (models[pin.modelName] === undefined) {
        warnings.push(`Pin '${pin.pin}' (${pin.signalName}) references undefined model '${pin.modelName}'.`);
      }
    }
  }

  return {
    ibisVersion,
    fileName,
    components,
    models,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Corner Extraction & I-V Curve / Ramp / Waveform Physics Helpers
// ---------------------------------------------------------------------------

function pickTriple(triple: IbisTriple, corner: IbisCorner): number {
  if (corner === "min" && triple.min !== undefined) return triple.min;
  if (corner === "max" && triple.max !== undefined) return triple.max;
  return triple.typ;
}

function pickCurveValue(
  pt: { typ: number; min?: number | undefined; max?: number | undefined },
  corner: IbisCorner,
): number {
  if (corner === "min" && pt.min !== undefined) return pt.min;
  if (corner === "max" && pt.max !== undefined) return pt.max;
  return pt.typ;
}

function interpolateCurve(points: readonly IbisCurvePoint[], voltage: number, corner: IbisCorner): number {
  const n = points.length;
  if (n === 0) return 0;
  const first = points[0]!;
  const last = points[n - 1]!;
  if (n === 1) return pickCurveValue(first, corner);

  if (voltage <= first.voltage) {
    const second = points[1]!;
    const dv = second.voltage - first.voltage;
    const i0 = pickCurveValue(first, corner);
    if (dv <= 1e-12) return i0;
    const slope = (pickCurveValue(second, corner) - i0) / dv;
    return i0 + slope * (voltage - first.voltage);
  }
  if (voltage >= last.voltage) {
    const prev = points[n - 2]!;
    const dv = last.voltage - prev.voltage;
    const i1 = pickCurveValue(last, corner);
    if (dv <= 1e-12) return i1;
    const slope = (i1 - pickCurveValue(prev, corner)) / dv;
    return i1 + slope * (voltage - last.voltage);
  }

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.voltage <= voltage) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const p0 = points[lo]!;
  const p1 = points[hi]!;
  const dv = p1.voltage - p0.voltage;
  const i0 = pickCurveValue(p0, corner);
  const i1 = pickCurveValue(p1, corner);
  if (dv <= 1e-12) return 0.5 * (i0 + i1);
  const t = (voltage - p0.voltage) / dv;
  return i0 + t * (i1 - i0);
}

interface DriverElectricalParams {
  vddV: number;
  vOhOpenV: number;
  vOlOpenV: number;
  driverSwingV: number;
  driverImpedanceOhm: number;
  riseTime2080Ps: number;
  cCompTxPf: number;
}

function solveRootBisection(fn: (v: number) => number, lo: number, hi: number): number {
  let a = lo;
  let b = hi;
  let fa = fn(a);
  const fb = fn(b);
  if (fa * fb > 0) {
    return Math.abs(fa) < Math.abs(fb) ? a : b;
  }
  for (let iter = 0; iter < 50; iter++) {
    const mid = 0.5 * (a + b);
    const fm = fn(mid);
    if (Math.abs(fm) < 1e-12 || b - a < 1e-9) return mid;
    if (fa * fm <= 0) {
      b = mid;
    } else {
      a = mid;
      fa = fm;
    }
  }
  return 0.5 * (a + b);
}

function extractDriverParams(model: IbisModel, corner: IbisCorner): DriverElectricalParams {
  const vddV = Math.max(0.1, pickTriple(model.voltageRangeV, corner));
  const cCompTxPf = Math.max(0, pickTriple(model.cCompPf, corner));

  // Detect IBIS pullup sign convention (standard IBIS: V_table = Vdd - V_pad, I < 0 when V_table > 0)
  const puProbe = interpolateCurve(model.pullup, 0.3 * vddV, corner);
  const puOutSign = puProbe <= 0 ? -1 : 1; // positive when sourcing current out of pin

  const pdProbe = interpolateCurve(model.pulldown, 0.3 * vddV, corner);
  const pdSinkSign = pdProbe >= 0 ? 1 : -1; // positive when sinking current into pin

  // Solve open-circuit V_oh and V_ol from pullup/pulldown I-V curves
  const loBound = -vddV;
  const hiBound = 2 * vddV;

  let vOhOpenV = vddV;
  if (model.pullup.length >= 2) {
    vOhOpenV = solveRootBisection(
      (vPad) => puOutSign * interpolateCurve(model.pullup, vddV - vPad, corner),
      loBound,
      hiBound,
    );
  }

  let vOlOpenV = 0;
  if (model.pulldown.length >= 2) {
    vOlOpenV = solveRootBisection(
      (vPad) => -pdSinkSign * interpolateCurve(model.pulldown, vPad, corner),
      loBound,
      hiBound,
    );
  }

  if (vOhOpenV <= vOlOpenV + 1e-3) {
    vOhOpenV = vddV;
    vOlOpenV = 0;
  }

  const driverSwingV = Math.max(0.05, vOhOpenV - vOlOpenV);

  // Extract incremental output impedance around active operating region
  const deltaV = Math.max(0.05, 0.25 * driverSwingV);
  const impedances: number[] = [];

  if (model.pulldown.length >= 2) {
    const i0 = pdSinkSign * interpolateCurve(model.pulldown, vOlOpenV, corner);
    const i1 = pdSinkSign * interpolateCurve(model.pulldown, vOlOpenV + deltaV, corner);
    const di = Math.abs(i1 - i0);
    if (di > 1e-6) {
      impedances.push(deltaV / di);
    }
  }

  if (model.pullup.length >= 2) {
    const vTbl0 = vddV - vOhOpenV;
    const i0 = puOutSign * interpolateCurve(model.pullup, vTbl0, corner);
    const i1 = puOutSign * interpolateCurve(model.pullup, vTbl0 + deltaV, corner);
    const di = Math.abs(i1 - i0);
    if (di > 1e-6) {
      impedances.push(deltaV / di);
    }
  }

  const rawRdrv = impedances.length > 0 ? impedances.reduce((acc, r) => acc + r, 0) / impedances.length : 50;
  const driverImpedanceOhm = Math.min(1000, Math.max(1, rawRdrv));

  // Extract 20%-80% rise time from [Rising Waveform] or [Ramp]
  let riseTime2080Ps: number | undefined;
  for (const wf of model.risingWaveforms) {
    if (wf.points.length < 2) continue;
    const vStart = pickCurveValue(wf.points[0]!, corner);
    const vEnd = pickCurveValue(wf.points[wf.points.length - 1]!, corner);
    const span = vEnd - vStart;
    if (Math.abs(span) < 1e-4) continue;
    const v20 = vStart + 0.2 * span;
    const v80 = vStart + 0.8 * span;
    const t20 = findCrossingTimeNs(wf.points, v20, span > 0, corner);
    const t80 = findCrossingTimeNs(wf.points, v80, span > 0, corner);
    if (t20 !== undefined && t80 !== undefined && t80 > t20) {
      riseTime2080Ps = (t80 - t20) * 1000;
      break;
    }
  }

  if (riseTime2080Ps === undefined && model.rampDvDt !== undefined) {
    const ramp = model.rampDvDt;
    if (corner === "min" && ramp.dtMinNs !== undefined) {
      riseTime2080Ps = ramp.dtMinNs * 1000;
    } else if (corner === "max" && ramp.dtMaxNs !== undefined) {
      riseTime2080Ps = ramp.dtMaxNs * 1000;
    } else {
      riseTime2080Ps = ramp.dtTypNs * 1000;
    }
  }

  if (riseTime2080Ps === undefined || !Number.isFinite(riseTime2080Ps) || riseTime2080Ps <= 0) {
    riseTime2080Ps = Math.max(15, 2.2 * driverImpedanceOhm * Math.max(0.5, cCompTxPf));
  }

  return {
    vddV,
    vOhOpenV,
    vOlOpenV,
    driverSwingV,
    driverImpedanceOhm,
    riseTime2080Ps,
    cCompTxPf,
  };
}

function findCrossingTimeNs(
  points: readonly IbisWaveformPoint[],
  targetV: number,
  rising: boolean,
  corner: IbisCorner,
): number | undefined {
  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1]!;
    const p1 = points[i]!;
    const v0 = pickCurveValue(p0, corner);
    const v1 = pickCurveValue(p1, corner);
    const crossed = rising ? v0 <= targetV && v1 >= targetV : v0 >= targetV && v1 <= targetV;
    if (crossed) {
      const dv = v1 - v0;
      if (Math.abs(dv) < 1e-12) return p0.timeNs;
      const frac = (targetV - v0) / dv;
      return p0.timeNs + frac * (p1.timeNs - p0.timeNs);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Complex Arithmetic, 2-Port ABCD Network & Radix-2 FFT
// ---------------------------------------------------------------------------

type Complex = readonly [number, number];
type AbcdMatrix = readonly [Complex, Complex, Complex, Complex];

function cAdd(a: Complex, b: Complex): Complex {
  return [a[0] + b[0], a[1] + b[1]];
}

function cSub(a: Complex, b: Complex): Complex {
  return [a[0] - b[0], a[1] - b[1]];
}

function cMul(a: Complex, b: Complex): Complex {
  return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
}

function cScale(a: Complex, s: number): Complex {
  return [a[0] * s, a[1] * s];
}

function cDiv(a: Complex, b: Complex): Complex {
  const denom = Math.max(1e-30, b[0] * b[0] + b[1] * b[1]);
  return [(a[0] * b[0] + a[1] * b[1]) / denom, (a[1] * b[0] - a[0] * b[1]) / denom];
}

function cCosh(re: number, im: number): Complex {
  const r = Math.min(25, Math.max(-25, re));
  return [Math.cosh(r) * Math.cos(im), Math.sinh(r) * Math.sin(im)];
}

function cSinh(re: number, im: number): Complex {
  const r = Math.min(25, Math.max(-25, re));
  return [Math.sinh(r) * Math.cos(im), Math.cosh(r) * Math.sin(im)];
}

function abcdMul(m1: AbcdMatrix, m2: AbcdMatrix): AbcdMatrix {
  return [
    cAdd(cMul(m1[0], m2[0]), cMul(m1[1], m2[2])),
    cAdd(cMul(m1[0], m2[1]), cMul(m1[1], m2[3])),
    cAdd(cMul(m1[2], m2[0]), cMul(m1[3], m2[2])),
    cAdd(cMul(m1[2], m2[1]), cMul(m1[3], m2[3])),
  ];
}

function lineAbcd(lengthM: number, z0Ohm: number, alpha10GHzNpPerM: number, er: number, freqHz: number): AbcdMatrix {
  if (lengthM <= 0) {
    return [
      [1, 0],
      [0, 0],
      [0, 0],
      [1, 0],
    ];
  }
  const f = Math.max(0, freqHz);
  const fRatio = f / 1e10;
  const alphaCond = alpha10GHzNpPerM * 0.5 * Math.sqrt(fRatio);
  const alphaDiel = alpha10GHzNpPerM * 0.5 * fRatio;
  const alphaTotal = alphaCond + alphaDiel;
  // Causal propagation constant: lossless delay + skin-effect internal inductance dispersion
  const beta = (2 * Math.PI * f * Math.sqrt(er)) / C0 + alphaCond;
  const re = alphaTotal * lengthM;
  const im = beta * lengthM;
  const ch = cCosh(re, im);
  const sh = cSinh(re, im);
  return [ch, cScale(sh, z0Ohm), cScale(sh, 1 / z0Ohm), ch];
}

function interpolateViaSParams(sweep: readonly Via3dFrequencyPoint[], freqGHz: number): { s11: Complex; s21: Complex } {
  const first = sweep[0];
  const last = sweep[sweep.length - 1];
  if (!first || !last) {
    return { s11: [0, 0], s21: [1, 0] };
  }
  if (freqGHz <= 0) {
    return { s11: [0, 0], s21: [1, 0] };
  }
  if (freqGHz < first.freqGHz) {
    const t = freqGHz / Math.max(1e-9, first.freqGHz);
    return {
      s11: [t * first.s11Complex[0], t * first.s11Complex[1]],
      s21: [1 + t * (first.s21Complex[0] - 1), t * first.s21Complex[1]],
    };
  }
  if (freqGHz >= last.freqGHz) {
    return {
      s11: [last.s11Complex[0], last.s11Complex[1]],
      s21: [last.s21Complex[0], last.s21Complex[1]],
    };
  }

  let lo = 0;
  let hi = sweep.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (sweep[mid]!.freqGHz <= freqGHz) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const p0 = sweep[lo]!;
  const p1 = sweep[hi]!;
  const span = p1.freqGHz - p0.freqGHz;
  if (span <= 0) {
    return {
      s11: [p0.s11Complex[0], p0.s11Complex[1]],
      s21: [p0.s21Complex[0], p0.s21Complex[1]],
    };
  }
  const t = (freqGHz - p0.freqGHz) / span;
  return {
    s11: [
      p0.s11Complex[0] + t * (p1.s11Complex[0] - p0.s11Complex[0]),
      p0.s11Complex[1] + t * (p1.s11Complex[1] - p0.s11Complex[1]),
    ],
    s21: [
      p0.s21Complex[0] + t * (p1.s21Complex[0] - p0.s21Complex[0]),
      p0.s21Complex[1] + t * (p1.s21Complex[1] - p0.s21Complex[1]),
    ],
  };
}

function viaSParamsToAbcd(via: Via3dEmResult, freqHz: number): AbcdMatrix {
  const { s11, s21 } = interpolateViaSParams(via.sweep, freqHz * 1e-9);
  const zRef = Math.max(1, via.geometry.referenceImpedanceOhm);
  const s21Mag = Math.hypot(s21[0], s21[1]);
  const safeS21: Complex = s21Mag >= 1e-6 ? s21 : s21Mag > 1e-12 ? cScale(s21, 1e-6 / s21Mag) : [1e-6, 0];

  const one: Complex = [1, 0];
  const onePlusS11 = cAdd(one, s11);
  const oneMinusS11 = cSub(one, s11);
  const s21Sq = cMul(safeS21, safeS21);
  const twoS21 = cScale(safeS21, 2);

  // Symmetric 2-port (S22 = S11, S12 = S21):
  // A = D = ((1 + S11)(1 - S11) + S21^2) / (2 * S21)
  const aNum = cAdd(cMul(onePlusS11, oneMinusS11), s21Sq);
  const bNum = cSub(cMul(onePlusS11, onePlusS11), s21Sq);
  const cNum = cSub(cMul(oneMinusS11, oneMinusS11), s21Sq);

  const a = cDiv(aNum, twoS21);
  const b = cScale(cDiv(bNum, twoS21), zRef);
  const c = cScale(cDiv(cNum, twoS21), 1 / zRef);
  return [a, b, c, a];
}

/**
 * In-place radix-2 Cooley-Tukey FFT (`inverse = false` for forward, `true` for inverse).
 */
function fftRadix2(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tmpRe = re[i]!;
      re[i] = re[j]!;
      re[j] = tmpRe;
      const tmpIm = im[i]!;
      im[i] = im[j]!;
      im[j] = tmpIm;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const halfLen = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < halfLen; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + halfLen;
        const uRe = re[uIdx]!;
        const uIm = im[uIdx]!;
        const vr = re[vIdx]!;
        const vi = im[vIdx]!;
        const tRe = vr * wRe - vi * wIm;
        const tIm = vr * wIm + vi * wRe;
        re[uIdx] = uRe + tRe;
        im[uIdx] = uIm + tIm;
        re[vIdx] = uRe - tRe;
        im[vIdx] = uIm - tIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] = re[i]! * invN;
      im[i] = im[i]! * invN;
    }
  }
}

// ---------------------------------------------------------------------------
// PRBS-7 Generator, Driver Stimulus & Receiver Clamp Helpers
// ---------------------------------------------------------------------------

function generatePrbs7(seed: number, count: number): number[] {
  let state = seed & 0x7f;
  if (state === 0) state = 0x5a;
  const bits = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    bits[i] = state & 1;
    const feedback = ((state >> 6) ^ (state >> 5)) & 1;
    state = ((state << 1) | feedback) & 0x7f;
  }
  return bits;
}

/**
 * Generates a continuous-time PRBS waveform with exact 20%-80% raised-cosine edges,
 * naturally handling transitions both faster and slower than 1 UI via linear
 * step superposition.
 */
function buildDriverWaveform(
  bits: readonly number[],
  totalSamples: number,
  dtS: number,
  uiS: number,
  riseTime2080Ps: number,
  vLowV: number,
  vHighV: number,
): Float64Array {
  const out = new Float64Array(totalSamples);
  const initLevel = (bits[0] ?? 0) === 1 ? vHighV : vLowV;
  out.fill(initLevel);

  const swing = vHighV - vLowV;
  // For raised-cosine step 0.5*(1 - cos(pi*u)), 20%-80% span = 0.40966 * T_edge
  const tEdgeS = Math.max(dtS, (riseTime2080Ps * 1e-12) / 0.40966);
  const edgeSamples = Math.ceil(tEdgeS / dtS) + 1;

  for (let b = 1; b < bits.length; b++) {
    const prev = bits[b - 1] ?? 0;
    const cur = bits[b] ?? 0;
    if (cur === prev) continue;
    const delta = (cur - prev) * swing;
    const t0S = b * uiS;
    const startIdx = Math.max(0, Math.floor(t0S / dtS));
    const rampEndIdx = Math.min(totalSamples, startIdx + edgeSamples);

    for (let k = startIdx; k < rampEndIdx; k++) {
      const localS = k * dtS - t0S;
      if (localS <= 0) continue;
      if (localS >= tEdgeS) {
        out[k] = out[k]! + delta;
      } else {
        const u = 0.5 * (1 - Math.cos((Math.PI * localS) / tEdgeS));
        out[k] = out[k]! + delta * u;
      }
    }
    for (let k = rampEndIdx; k < totalSamples; k++) {
      out[k] = out[k]! + delta;
    }
  }

  return out;
}

function applyReceiverClamps(
  waveform: Float64Array,
  receiver: IbisModel | undefined,
  corner: IbisCorner,
  zLineOhm: number,
): void {
  if (!receiver) return;
  if (receiver.gndClamp.length < 2 && receiver.powerClamp.length < 2) return;

  const vddRx = Math.max(0.1, pickTriple(receiver.voltageRangeV, corner));
  const hasGnd = receiver.gndClamp.length >= 2;
  const hasPwr = receiver.powerClamp.length >= 2;

  for (let i = 0; i < waveform.length; i++) {
    const v = waveform[i]!;
    if (hasGnd && v < -0.1) {
      const iGnd = interpolateCurve(receiver.gndClamp, v, corner);
      if (iGnd < -1e-4) {
        // Clamp diode current limits undershoot through line impedance
        const clamped = solveRootBisection(
          (vc) => (vc - v) / zLineOhm + interpolateCurve(receiver.gndClamp, vc, corner),
          Math.min(v - 1, -3),
          0,
        );
        waveform[i] = clamped;
      }
    } else if (hasPwr && v > vddRx + 0.1) {
      const iPwr = interpolateCurve(receiver.powerClamp, vddRx - v, corner);
      if (iPwr > 1e-4) {
        const clamped = solveRootBisection(
          (vc) => (vc - v) / zLineOhm + interpolateCurve(receiver.powerClamp, vddRx - vc, corner),
          vddRx,
          Math.max(v + 1, vddRx + 3),
        );
        waveform[i] = clamped;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Channel Eye Simulator
// ---------------------------------------------------------------------------

/**
 * Simulates an IBIS driver-channel-receiver link with frequency-domain ABCD
 * cascade (including optional 3D via EM S-parameters), deterministic PRBS-7
 * bit stream, and CDR-aligned eye diagram extraction.
 */
export function simulateIbisChannel(options: IbisChannelOptions): IbisEyeResult {
  const ibis = typeof options.ibis === "string" ? parseIbisFile(options.ibis) : options.ibis;
  const corner: IbisCorner = options.corner ?? "typ";

  const driver = ibis.models[options.driverModelName];
  if (!driver) {
    const available = Object.keys(ibis.models).join(", ") || "(none)";
    throw new Error(`Driver IBIS model '${options.driverModelName}' not found. Available models: ${available}`);
  }

  let receiver: IbisModel | undefined;
  if (options.receiverModelName !== undefined) {
    receiver = ibis.models[options.receiverModelName];
    if (!receiver) {
      const available = Object.keys(ibis.models).join(", ") || "(none)";
      throw new Error(`Receiver IBIS model '${options.receiverModelName}' not found. Available models: ${available}`);
    }
  }

  if (!Number.isFinite(options.dataRateGbps) || options.dataRateGbps <= 0) {
    throw new Error(`dataRateGbps must be > 0, got ${options.dataRateGbps}`);
  }
  if (!Number.isFinite(options.channelLengthMm) || options.channelLengthMm < 0) {
    throw new Error(`channelLengthMm must be >= 0, got ${options.channelLengthMm}`);
  }

  const dataRateGbps = options.dataRateGbps;
  const channelLengthMm = options.channelLengthMm;
  const channelZ0Ohm = Math.max(5, options.channelZ0Ohm ?? 50);
  const attenuationDbPerMmAt10GHz = Math.max(0, options.attenuationDbPerMmAt10GHz ?? 0.035);
  const er = Math.max(1.0, options.er ?? 4.0);
  const bitCount = Math.max(16, Math.round(options.bitCount ?? 127));
  const samplesPerUi = Math.max(8, Math.round(options.samplesPerUi ?? 32));
  const terminationOhm =
    options.terminationOhm !== undefined && Number.isFinite(options.terminationOhm) && options.terminationOhm > 0
      ? options.terminationOhm
      : undefined;

  const uiPs = 1000 / dataRateGbps;
  const uiS = uiPs * 1e-12;
  const dtS = uiS / samplesPerUi;

  const drvParams = extractDriverParams(driver, corner);
  const receiverCcompPf = receiver ? Math.max(0, pickTriple(receiver.cCompPf, corner)) : 0;

  const lengthM = channelLengthMm * 1e-3;
  const tPropS = (lengthM * Math.sqrt(er)) / C0;
  const delayUis = Math.ceil(tPropS / uiS);
  const warmupBits = 12;
  const totalBits = warmupBits + delayUis + bitCount + 12;
  const totalStimSamples = totalBits * samplesPerUi;
  const tailSamples = Math.ceil((tPropS + 16 * uiS) / dtS);
  const minFftLen = totalStimSamples + tailSamples;
  let nFft = 1024;
  while (nFft < minFftLen) {
    nFft <<= 1;
  }

  const bits = generatePrbs7(0x5a, totalBits);
  const vSrc = buildDriverWaveform(
    bits,
    totalStimSamples,
    dtS,
    uiS,
    drvParams.riseTime2080Ps,
    drvParams.vOlOpenV,
    drvParams.vOhOpenV,
  );

  // Pad trailing stimulus samples with the final bit level to avoid end-of-window step artifacts
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  re.set(vSrc);
  const finalBitLevel = vSrc[totalStimSamples - 1] ?? drvParams.vOlOpenV;
  for (let i = totalStimSamples; i < nFft; i++) {
    re[i] = finalBitLevel;
  }

  fftRadix2(re, im, false);

  const alpha10GHzNpPerM = attenuationDbPerMmAt10GHz * 1000 * DB_TO_NP;
  const cTxF = drvParams.cCompTxPf * 1e-12;
  const cRxF = receiverCcompPf * 1e-12;
  const rDrv = drvParams.driverImpedanceOhm;
  const gTerm = terminationOhm !== undefined ? 1 / terminationOhm : 0;
  const via = options.viaEmResult;
  const halfLengthM = 0.5 * lengthM;
  const fNyqHz = 0.5 / dtS;
  const dfHz = 1 / (nFft * dtS);
  const taperStartHz = 0.85 * fNyqHz;

  const halfN = nFft >> 1;
  let dcGain = 1;
  let channelGroupDelayS = tPropS;

  for (let k = 0; k <= halfN; k++) {
    const fHz = k * dfHz;
    const omega = 2 * Math.PI * fHz;

    // 1. Driver C_comp shunt admittance
    const mCcompTx: AbcdMatrix = [
      [1, 0],
      [0, 0],
      [0, omega * cTxF],
      [1, 0],
    ];

    // 2. Transmission line (split around optional 3D via discontinuity)
    let abcd: AbcdMatrix;
    if (via !== undefined) {
      const mLineHalf = lineAbcd(halfLengthM, channelZ0Ohm, alpha10GHzNpPerM, er, fHz);
      const mVia = viaSParamsToAbcd(via, fHz);
      abcd = abcdMul(abcdMul(abcdMul(mCcompTx, mLineHalf), mVia), mLineHalf);
    } else {
      const mLine = lineAbcd(lengthM, channelZ0Ohm, alpha10GHzNpPerM, er, fHz);
      abcd = abcdMul(mCcompTx, mLine);
    }

    // 3. Receiver load admittance Y_L = 1/R_term + j*omega*C_comp_rx
    const yL: Complex = [gTerm, omega * cRxF];
    const [a, b, c, d] = abcd;
    const vRatioDenom = cAdd(cAdd(a, cMul(b, yL)), cScale(cAdd(c, cMul(d, yL)), rDrv));
    let h = cDiv([1, 0], vRatioDenom);

    if (k === 1) {
      const phaseLag = -Math.atan2(h[1], h[0]);
      if (phaseLag > 0) {
        channelGroupDelayS = phaseLag / (2 * Math.PI * fHz);
      }
    }

    if (fHz > taperStartHz) {
      const w = 0.5 * (1 + Math.cos((Math.PI * (fHz - taperStartHz)) / (fNyqHz - taperStartHz)));
      h = cScale(h, w);
    }

    if (k === 0) {
      dcGain = h[0];
      re[0] = re[0]! * h[0];
      im[0] = 0;
    } else if (k === halfN) {
      re[halfN] = re[halfN]! * h[0];
      im[halfN] = 0;
    } else {
      const xr = re[k]!;
      const xi = im[k]!;
      const yr = xr * h[0] - xi * h[1];
      const yi = xr * h[1] + xi * h[0];
      re[k] = yr;
      im[k] = yi;
      re[nFft - k] = yr;
      im[nFft - k] = -yi;
    }
  }

  fftRadix2(re, im, true);

  // Extract causal active time-domain receiver waveform (including clamps)
  const vRx = re.subarray(0, totalStimSamples);
  applyReceiverClamps(vRx, receiver, corner, channelZ0Ohm);

  // Steady-state DC received levels
  const vMidOc = 0.5 * (drvParams.vOhOpenV + drvParams.vOlOpenV);
  const vHighRx = vMidOc + dcGain * (drvParams.vOhOpenV - vMidOc);
  const vLowRx = vMidOc + dcGain * (drvParams.vOlOpenV - vMidOc);

  // Active bit window after warm-up and propagation + RC + driver-edge delay
  const firstActiveBit = warmupBits + 2;
  const lastActiveBit = firstActiveBit + bitCount - 2;
  const tEdgeS = Math.max(dtS, (drvParams.riseTime2080Ps * 1e-12) / 0.40966);
  const nominalCenterSamples = Math.round((channelGroupDelayS + 0.5 * tEdgeS + 0.5 * uiS) / dtS);

  // CDR alignment: search within bit b's eye window (width < 1 UI), then center on
  // the recovered transition edge + 0.5 UI (with plateau-midpoint fallback).
  const halfUiSamples = Math.floor(samplesPerUi / 2);
  const searchMinOff = Math.max(0, nominalCenterSamples - Math.floor(0.35 * samplesPerUi));
  const searchMaxOff = nominalCenterSamples + Math.ceil(0.35 * samplesPerUi);
  const diffs: Array<{ off: number; diff: number }> = [];
  let bestCenterDiff = -Infinity;

  for (let off = searchMinOff; off <= searchMaxOff; off++) {
    let minOne = Infinity;
    let maxZero = -Infinity;
    for (let b = firstActiveBit; b < lastActiveBit; b++) {
      const idx = b * samplesPerUi + off;
      if (idx < 0 || idx >= vRx.length) continue;
      const v = vRx[idx]!;
      if ((bits[b] ?? 0) === 1) {
        if (v < minOne) minOne = v;
      } else {
        if (v > maxZero) maxZero = v;
      }
    }
    const diff = minOne - maxZero;
    diffs.push({ off, diff });
    if (diff > bestCenterDiff) {
      bestCenterDiff = diff;
    }
  }

  // Plateau midpoint fallback if transition crossing search fails
  const plateauTol = Math.max(1e-4, 0.98 * bestCenterDiff);
  let plateauSum = 0;
  let plateauCount = 0;
  for (const entry of diffs) {
    if (entry.diff >= plateauTol) {
      plateauSum += entry.off;
      plateauCount++;
    }
  }
  let bestCenterOff = plateauCount > 0 ? Math.round(plateauSum / plateauCount) : nominalCenterSamples;

  // Bang-bang / threshold-crossing CDR: lock startOff to mean bit-boundary crossing
  const vMidMidpoint = 0.5 * (vHighRx + vLowRx);
  const edgeSearchMin = nominalCenterSamples - samplesPerUi;
  const edgeSearchMax = nominalCenterSamples;
  let edgeSum = 0;
  let edgeCount = 0;
  for (let b = firstActiveBit + 1; b < lastActiveBit; b++) {
    const cur = bits[b] ?? 0;
    const prev = bits[b - 1] ?? 0;
    if (cur === prev) continue;
    const rising = cur === 1;
    for (let off = Math.max(0, edgeSearchMin); off < edgeSearchMax; off++) {
      const idx0 = b * samplesPerUi + off;
      const idx1 = idx0 + 1;
      if (idx0 < 0 || idx1 >= vRx.length) continue;
      const v0 = vRx[idx0]!;
      const v1 = vRx[idx1]!;
      const crossed = rising ? v0 <= vMidMidpoint && v1 >= vMidMidpoint : v0 >= vMidMidpoint && v1 <= vMidMidpoint;
      if (crossed) {
        const dv = v1 - v0;
        const frac = Math.abs(dv) > 1e-12 ? (vMidMidpoint - v0) / dv : 0.5;
        edgeSum += off + frac;
        edgeCount++;
        break;
      }
    }
  }
  if (edgeCount >= 2) {
    bestCenterOff = Math.round(edgeSum / edgeCount) + halfUiSamples;
  }

  const startOff = bestCenterOff - halfUiSamples;

  // Fold received bits into 1-UI eye envelope
  const minOneEnv = new Float64Array(samplesPerUi);
  const maxZeroEnv = new Float64Array(samplesPerUi);
  const phaseOpening = new Float64Array(samplesPerUi);

  let vWaveMin = Infinity;
  let vWaveMax = -Infinity;

  for (let phi = 0; phi < samplesPerUi; phi++) {
    let minOne = Infinity;
    let maxZero = -Infinity;
    for (let b = firstActiveBit; b < lastActiveBit; b++) {
      const idx = b * samplesPerUi + startOff + phi;
      if (idx < 0 || idx >= vRx.length) continue;
      const v = vRx[idx]!;
      if (v < vWaveMin) vWaveMin = v;
      if (v > vWaveMax) vWaveMax = v;
      if ((bits[b] ?? 0) === 1) {
        if (v < minOne) minOne = v;
      } else {
        if (v > maxZero) maxZero = v;
      }
    }
    minOneEnv[phi] = Number.isFinite(minOne) ? minOne : vHighRx;
    maxZeroEnv[phi] = Number.isFinite(maxZero) ? maxZero : vLowRx;
    phaseOpening[phi] = minOneEnv[phi]! - maxZeroEnv[phi]!;
  }

  // Vertical eye height over central 20% UI aperture
  const centerStartPhi = Math.max(0, Math.floor(0.4 * samplesPerUi));
  const centerEndPhi = Math.min(samplesPerUi - 1, Math.ceil(0.6 * samplesPerUi));
  let rawCenterHeightV = Infinity;
  for (let phi = centerStartPhi; phi <= centerEndPhi; phi++) {
    const open = phaseOpening[phi] ?? 0;
    if (open < rawCenterHeightV) rawCenterHeightV = open;
  }
  const eyeHeightV = Math.max(0, Number.isFinite(rawCenterHeightV) ? rawCenterHeightV : 0);
  const eyeHeightMv = eyeHeightV * 1000;

  // Horizontal eye width around CDR center with sub-sample linear interpolation
  let eyeWidthUi = 0;
  const centerPhi = halfUiSamples;
  if ((phaseOpening[centerPhi] ?? 0) > 0) {
    let leftPhi = centerPhi;
    while (leftPhi > 0 && (phaseOpening[leftPhi - 1] ?? 0) > 0) {
      leftPhi--;
    }
    let leftEdge = leftPhi;
    if (leftPhi > 0) {
      const o0 = phaseOpening[leftPhi - 1]!;
      const o1 = phaseOpening[leftPhi]!;
      leftEdge = leftPhi - o1 / Math.max(1e-12, o1 - o0);
    }

    let rightPhi = centerPhi;
    while (rightPhi < samplesPerUi - 1 && (phaseOpening[rightPhi + 1] ?? 0) > 0) {
      rightPhi++;
    }
    let rightEdge = rightPhi;
    if (rightPhi < samplesPerUi - 1) {
      const o0 = phaseOpening[rightPhi]!;
      const o1 = phaseOpening[rightPhi + 1]!;
      rightEdge = rightPhi + o0 / Math.max(1e-12, o0 - o1);
    }
    eyeWidthUi = Math.min(1, Math.max(0, (rightEdge - leftEdge) / samplesPerUi));
  }
  const eyeWidthPs = eyeWidthUi * uiPs;

  // Midpoint crossing jitter across bit transitions
  const midpointV = 0.5 * (vHighRx + vLowRx);
  let minCrossUi = Infinity;
  let maxCrossUi = -Infinity;
  let crossCount = 0;
  const scanLo = -Math.floor(samplesPerUi * 0.4);
  const scanHi = Math.floor(samplesPerUi * 0.5);

  for (let b = firstActiveBit + 1; b < lastActiveBit; b++) {
    const cur = bits[b] ?? 0;
    const prev = bits[b - 1] ?? 0;
    if (cur === prev) continue;
    const rising = cur === 1;
    for (let d = scanLo; d < scanHi; d++) {
      const idx0 = b * samplesPerUi + startOff + d;
      const idx1 = idx0 + 1;
      if (idx0 < 0 || idx1 >= vRx.length) continue;
      const v0 = vRx[idx0]!;
      const v1 = vRx[idx1]!;
      const crossed = rising ? v0 <= midpointV && v1 >= midpointV : v0 >= midpointV && v1 <= midpointV;
      if (crossed) {
        const dv = v1 - v0;
        const frac = Math.abs(dv) > 1e-12 ? (midpointV - v0) / dv : 0.5;
        const crossUi = (d + frac) / samplesPerUi;
        if (crossUi < minCrossUi) minCrossUi = crossUi;
        if (crossUi > maxCrossUi) maxCrossUi = crossUi;
        crossCount++;
        break;
      }
    }
  }

  const jitterPs = crossCount >= 2 ? Math.max(0, (maxCrossUi - minCrossUi) * uiPs) : uiPs;

  const overshootMv = Math.max(0, (vWaveMax - vHighRx) * 1000);
  const undershootMv = Math.max(0, (vLowRx - vWaveMin) * 1000);

  const upperBoundV = Number.isFinite(vWaveMax) ? Math.max(vWaveMax, vHighRx) : vHighRx;
  const lowerBoundV = Number.isFinite(vWaveMin) ? Math.min(vWaveMin, vLowRx) : vLowRx;

  const reqHeightMv = options.requiredEyeHeightMv ?? Math.max(50, 0.25 * (vHighRx - vLowRx) * 1000);
  const reqWidthUi = options.requiredEyeWidthUi ?? 0.4;
  const eyeMaskPassed = eyeHeightMv >= reqHeightMv && eyeWidthUi >= reqWidthUi;

  // Subset of 2-UI overlaid eye traces in mV for visualization
  const twoUiSamples = 2 * samplesPerUi;
  const maxTraces = 64;
  const sampledTracesMv: number[][] = [];
  const bitStep = Math.max(1, Math.floor((lastActiveBit - firstActiveBit - 2) / maxTraces));
  for (let b = firstActiveBit; b < lastActiveBit - 1 && sampledTracesMv.length < maxTraces; b += bitStep) {
    const baseIdx = b * samplesPerUi + startOff;
    if (baseIdx < 0 || baseIdx + twoUiSamples > vRx.length) continue;
    const trace = new Array<number>(twoUiSamples);
    for (let s = 0; s < twoUiSamples; s++) {
      trace[s] = vRx[baseIdx + s]! * 1000;
    }
    sampledTracesMv.push(trace);
  }

  return {
    driverModel: driver.name,
    receiverModel: receiver?.name ?? "ideal_rx",
    corner,
    dataRateGbps,
    uiPs,
    driverImpedanceOhm: drvParams.driverImpedanceOhm,
    driverSwingV: drvParams.driverSwingV,
    riseTime2080Ps: drvParams.riseTime2080Ps,
    receiverCcompPf,
    eyeHeightMv,
    eyeWidthPs,
    eyeWidthUi,
    jitterPs,
    overshootMv,
    undershootMv,
    eyeMaskPassed,
    eyeGridStats: {
      midpointV,
      upperBoundV,
      lowerBoundV,
    },
    sampledTracesMv,
  };
}
