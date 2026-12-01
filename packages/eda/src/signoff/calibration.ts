// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Ground-Truth Signoff Parsers & Anti-Reward-Hacking Calibration Suite
 *
 * Parses OpenLane `metrics.csv`, OpenSTA `*.summary.rpt` / `*.power.rpt`,
 * Magic `drc(why)` logs, and KLayout `.xml` DRC databases, and computes
 * statistical parity metrics (Pearson r^2, Spearman rank correlation, MAE,
 * relative error, and DRC false-negative rate) against ModelScript's fast oracle.
 */

export interface OpenLaneMetricsRow {
  design: string;
  designName: string;
  config: string;
  flowStatus: string;
  dieAreaMm2: number;
  coreAreaUm2: number;
  synthCellCount: number;
  totalCells: number;
  wireLengthUm: number;
  vias: number;
  hpwl: number;
  wnsNs: number;
  spefWnsNs: number;
  tnsNs: number;
  spefTnsNs: number;
  criticalPathNs: number;
  clockPeriodNs: number;
  tritonRouteViolations: number;
  magicViolations: number;
  klayoutViolations: number;
  lvsTotalErrors: number;
  typicalInternalPowerMw: number;
  typicalSwitchingPowerMw: number;
  typicalLeakagePowerMw: number;
  typicalTotalPowerMw: number;
  slowestTotalPowerMw: number;
  fastestTotalPowerMw: number;
  layerUtilizationPct: Record<number, number>;
  rawColumns: Record<string, string>;
}

export interface OpenStaSummaryReport {
  tnsNs: number;
  wnsNs: number;
  worstSetupSlackNs: number | null;
  worstHoldSlackNs: number | null;
}

export interface OpenStaPowerGroup {
  group: string;
  internalPowerMw: number;
  switchingPowerMw: number;
  leakagePowerMw: number;
  totalPowerMw: number;
  percent: number;
}

export interface OpenStaPowerCorner {
  corner: string;
  internalPowerMw: number;
  switchingPowerMw: number;
  leakagePowerMw: number;
  totalPowerMw: number;
  groups: Record<string, OpenStaPowerGroup>;
}

export interface OpenStaPowerReport {
  internalPowerMw: number;
  switchingPowerMw: number;
  leakagePowerMw: number;
  totalPowerMw: number;
  corners: Record<string, OpenStaPowerCorner>;
}

export interface MagicDrcRuleEntry {
  description: string;
  ruleId: string | null;
  count: number;
  boxes: Array<[number, number, number, number]>;
}

export interface MagicDrcReport {
  totalViolations: number;
  ruleCount: number;
  rules: MagicDrcRuleEntry[];
  countsByRuleId: Record<string, number>;
}

export interface KLayoutDrcCategory {
  name: string;
  description: string;
  count: number;
}

export interface KLayoutDrcReport {
  description: string;
  topCell: string;
  itemCount: number;
  totalViolations: number;
  categories: Record<string, KLayoutDrcCategory>;
  countsByCategory: Record<string, number>;
}

export interface Sky130LayerRcParams {
  name: string;
  canonicalLayer: number;
  gdsLayer: number;
  gdsDatatype: number;
  sheetResOhmSq: number;
  capFfPerUm: number;
  minWidthUm: number;
  minSpacingUm: number;
  minAreaUm2: number;
  viaResOhm: number;
}

/**
 * Empirically calibrated SkyWater SKY130A RC & power reference model derived from the
 * OpenLane `cpu` (Arlet 6502) signoff run (`sky130_fd_sc_hd`, 20.0 ns / 50 MHz, 1.8 V,
 * `cpu.{nom,min,max}.spef`: 1,484 nets, 44,013 um wirelength, 11,183 vias).
 */
export const SKY130A_CALIBRATED_RC_MODEL = {
  pdkId: "sky130A",
  stdCellLibrary: "sky130_fd_sc_hd",
  referenceDesign: "cpu",
  vddV: 1.8,
  referenceClockPeriodNs: 20.0,
  referenceWireLengthUm: 44013,
  referenceViaCount: 11183,
  referenceNetCount: 1484,
  referenceDieAreaUm2: 34277.72,
  referenceCoreAreaUm2: 28392.23,
  corners: {
    nom: {
      avgCapFfPerUm: 0.17095,
      avgResOhmPerUm: 2.52659,
      totalWireCapFf: 7523.9,
      totalResOhm: 111202.89,
      effectiveViaResOhm: 8.02,
      capScale: 1.0,
      resScale: 1.0,
    },
    min: {
      avgCapFfPerUm: 0.15286,
      avgResOhmPerUm: 1.14324,
      totalWireCapFf: 6727.63,
      totalResOhm: 50317.61,
      effectiveViaResOhm: 3.63,
      capScale: 0.89417,
      resScale: 0.45249,
    },
    max: {
      avgCapFfPerUm: 0.18897,
      avgResOhmPerUm: 5.62396,
      totalWireCapFf: 8317.06,
      totalResOhm: 247527.21,
      effectiveViaResOhm: 17.85,
      capScale: 1.10542,
      resScale: 2.22591,
    },
  },
  layers: {
    5: {
      name: "met1",
      canonicalLayer: 5,
      gdsLayer: 68,
      gdsDatatype: 20,
      sheetResOhmSq: 0.125,
      capFfPerUm: 0.2,
      minWidthUm: 0.14,
      minSpacingUm: 0.14,
      minAreaUm2: 0.083,
      viaResOhm: 9.0,
    },
    7: {
      name: "met2",
      canonicalLayer: 7,
      gdsLayer: 69,
      gdsDatatype: 20,
      sheetResOhmSq: 0.125,
      capFfPerUm: 0.185,
      minWidthUm: 0.14,
      minSpacingUm: 0.14,
      minAreaUm2: 0.0676,
      viaResOhm: 6.5,
    },
    9: {
      name: "met3",
      canonicalLayer: 9,
      gdsLayer: 70,
      gdsDatatype: 20,
      sheetResOhmSq: 0.047,
      capFfPerUm: 0.165,
      minWidthUm: 0.3,
      minSpacingUm: 0.3,
      minAreaUm2: 0.24,
      viaResOhm: 5.0,
    },
    11: {
      name: "met4",
      canonicalLayer: 11,
      gdsLayer: 71,
      gdsDatatype: 20,
      sheetResOhmSq: 0.047,
      capFfPerUm: 0.145,
      minWidthUm: 0.3,
      minSpacingUm: 0.3,
      minAreaUm2: 0.24,
      viaResOhm: 4.0,
    },
    12: {
      name: "met5",
      canonicalLayer: 12,
      gdsLayer: 72,
      gdsDatatype: 20,
      sheetResOhmSq: 0.029,
      capFfPerUm: 0.125,
      minWidthUm: 1.6,
      minSpacingUm: 1.6,
      minAreaUm2: 4.0,
      viaResOhm: 2.0,
    },
  } as Record<number, Sky130LayerRcParams>,
  powerBaselineNom: {
    toggleRate: 0.2,
    internalPowerMw: 0.956,
    switchingPowerMw: 0.733,
    leakagePowerMw: 0.000049,
    totalPowerMw: 1.69,
  },
} as const;

/**
 * Estimates calibrated Sky130A wire+via resistance and capacitance for a single segment.
 */
export function estimateSky130CalibratedWireRc(
  lengthUm: number,
  canonicalLayer: number,
  viaCount = 0,
  corner: "nom" | "min" | "max" = "nom",
): { resOhm: number; capFf: number } {
  const layerCfg = SKY130A_CALIBRATED_RC_MODEL.layers[canonicalLayer] ?? SKY130A_CALIBRATED_RC_MODEL.layers[7]!;
  const cornerCfg = SKY130A_CALIBRATED_RC_MODEL.corners[corner];
  const widthUm = Math.max(0.14, layerCfg.minWidthUm);
  const wireRes = layerCfg.sheetResOhmSq * (Math.max(0, lengthUm) / widthUm);
  const viaRes = Math.max(0, viaCount) * layerCfg.viaResOhm;
  const resOhm = (wireRes + viaRes) * cornerCfg.resScale;
  const capFf = Math.max(0, lengthUm) * layerCfg.capFfPerUm * 1.07 * cornerCfg.capScale;
  return { resOhm, capFf };
}

function splitCsvLine(line: string): string[] {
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

function parseFinite(val: string | undefined, fallback = 0): number {
  if (!val) return fallback;
  const n = Number.parseFloat(val.trim());
  return Number.isFinite(n) ? n : fallback;
}

function normalizeOpenLanePowerFieldToMw(rawValue: number): number {
  if (!Number.isFinite(rawValue) || rawValue <= 0) return 0;
  // OpenLane metrics.csv names columns `*_uW` while storing OpenSTA Watts (e.g. 0.000956 W = 0.956 mW).
  return rawValue < 0.05 ? rawValue * 1000 : rawValue * 1e-3;
}

/**
 * Parses all rows of an OpenLane `metrics.csv` report.
 */
export function parseOpenLaneMetricsCsvAll(csvText: string): OpenLaneMetricsRow[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) {
    throw new Error("OpenLane metrics.csv must contain a header row and at least one data row.");
  }
  const headers = splitCsvLine(lines[0]!);
  const rows: OpenLaneMetricsRow[] = [];

  for (let r = 1; r < lines.length; r++) {
    const vals = splitCsvLine(lines[r]!);
    const raw: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      raw[headers[c]!.trim()] = (vals[c] ?? "").trim();
    }

    const typInt = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_typical_internal_uW"]));
    const typSw = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_typical_switching_uW"]));
    const typLeak = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_typical_leakage_uW"]));
    const slowInt = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_slowest_internal_uW"]));
    const slowSw = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_slowest_switching_uW"]));
    const slowLeak = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_slowest_leakage_uW"]));
    const fastInt = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_fastest_internal_uW"]));
    const fastSw = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_fastest_switching_uW"]));
    const fastLeak = normalizeOpenLanePowerFieldToMw(parseFinite(raw["power_fastest_leakage_uW"]));

    const layerUtilizationPct: Record<number, number> = {};
    for (let lay = 1; lay <= 6; lay++) {
      const pct = raw[`routing_layer${lay}_pct`];
      if (pct !== undefined && pct !== "") {
        layerUtilizationPct[lay] = parseFinite(pct);
      }
    }

    rows.push({
      design: raw["design"] ?? "",
      designName: raw["design_name"] ?? "",
      config: raw["config"] ?? "",
      flowStatus: raw["flow_status"] ?? "",
      dieAreaMm2: parseFinite(raw["DIEAREA_mm^2"]),
      coreAreaUm2: parseFinite(raw["CoreArea_um^2"]),
      synthCellCount: parseFinite(raw["synth_cell_count"]),
      totalCells: parseFinite(raw["TotalCells"]),
      wireLengthUm: parseFinite(raw["wire_length"]),
      vias: parseFinite(raw["vias"]),
      hpwl: parseFinite(raw["HPWL"]),
      wnsNs: parseFinite(raw["wns"]),
      spefWnsNs: parseFinite(raw["spef_wns"]),
      tnsNs: parseFinite(raw["tns"]),
      spefTnsNs: parseFinite(raw["spef_tns"]),
      criticalPathNs: parseFinite(raw["critical_path_ns"]),
      clockPeriodNs: parseFinite(raw["CLOCK_PERIOD"]),
      tritonRouteViolations: parseFinite(raw["tritonRoute_violations"]),
      magicViolations: parseFinite(raw["Magic_violations"]),
      klayoutViolations: parseFinite(raw["klayout_violations"]),
      lvsTotalErrors: parseFinite(raw["lvs_total_errors"]),
      typicalInternalPowerMw: typInt,
      typicalSwitchingPowerMw: typSw,
      typicalLeakagePowerMw: typLeak,
      typicalTotalPowerMw: typInt + typSw + typLeak,
      slowestTotalPowerMw: slowInt + slowSw + slowLeak,
      fastestTotalPowerMw: fastInt + fastSw + fastLeak,
      layerUtilizationPct,
      rawColumns: raw,
    });
  }

  return rows;
}

/**
 * Parses an OpenLane `metrics.csv` report and returns its primary (first) run row.
 */
export function parseOpenLaneMetricsCsv(csvText: string): OpenLaneMetricsRow {
  return parseOpenLaneMetricsCsvAll(csvText)[0]!;
}

/**
 * Parses an OpenSTA `*.summary.rpt` report (`report_tns`, `report_wns`, `report_worst_slack -max/-min`).
 */
export function parseOpenStaSummaryReport(reportText: string): OpenStaSummaryReport {
  const tnsMatch = /^\s*tns\s+([+-]?[0-9.eE+-]+)/m.exec(reportText);
  const wnsMatch = /^\s*wns\s+([+-]?[0-9.eE+-]+)/m.exec(reportText);
  const maxSection = /report_worst_slack\s+-max[\s\S]*?worst slack\s+([+-]?[0-9.eE+-]+)/i.exec(reportText);
  const minSection = /report_worst_slack\s+-min[\s\S]*?worst slack\s+([+-]?[0-9.eE+-]+)/i.exec(reportText);

  return {
    tnsNs: tnsMatch?.[1] !== undefined ? Number.parseFloat(tnsMatch[1]) : 0,
    wnsNs: wnsMatch?.[1] !== undefined ? Number.parseFloat(wnsMatch[1]) : 0,
    worstSetupSlackNs: maxSection?.[1] !== undefined ? Number.parseFloat(maxSection[1]) : null,
    worstHoldSlackNs: minSection?.[1] !== undefined ? Number.parseFloat(minSection[1]) : null,
  };
}

/**
 * Parses an OpenSTA `*.power.rpt` report across all corners (Fastest, Slowest, Typical),
 * converting reported Watts into milliwatts (`mW`).
 */
export function parseOpenStaPowerReport(reportText: string): OpenStaPowerReport {
  const corners: Record<string, OpenStaPowerCorner> = {};
  const lines = reportText.split(/\r?\n/);

  let curCorner = "Default";
  const ensureCorner = (name: string): OpenStaPowerCorner => {
    let c = corners[name];
    if (!c) {
      c = {
        corner: name,
        internalPowerMw: 0,
        switchingPowerMw: 0,
        leakagePowerMw: 0,
        totalPowerMw: 0,
        groups: {},
      };
      corners[name] = c;
    }
    return c;
  };

  for (const rawLine of lines) {
    const cornerMatch = /^=+\s*([A-Za-z0-9_-]+)\s+Corner\s*=+$/i.exec(rawLine.trim());
    if (cornerMatch?.[1]) {
      curCorner = cornerMatch[1];
      ensureCorner(curCorner);
      continue;
    }

    const rowMatch =
      /^\s*(Sequential|Combinational|Clock|Macro|Pad|Total)\s+([+-]?[0-9.eE+-]+)\s+([+-]?[0-9.eE+-]+)\s+([+-]?[0-9.eE+-]+)\s+([+-]?[0-9.eE+-]+)\s+([0-9.]+)%/i.exec(
        rawLine,
      );
    if (!rowMatch) continue;

    const groupName = rowMatch[1]!;
    const internalMw = Number.parseFloat(rowMatch[2]!) * 1000;
    const switchingMw = Number.parseFloat(rowMatch[3]!) * 1000;
    const leakageMw = Number.parseFloat(rowMatch[4]!) * 1000;
    const totalMw = Number.parseFloat(rowMatch[5]!) * 1000;
    const percent = Number.parseFloat(rowMatch[6]!);
    const target = ensureCorner(curCorner);

    if (groupName.toLowerCase() === "total") {
      target.internalPowerMw = internalMw;
      target.switchingPowerMw = switchingMw;
      target.leakagePowerMw = leakageMw;
      target.totalPowerMw = totalMw;
    } else {
      target.groups[groupName] = {
        group: groupName,
        internalPowerMw: internalMw,
        switchingPowerMw: switchingMw,
        leakagePowerMw: leakageMw,
        totalPowerMw: totalMw,
        percent,
      };
    }
  }

  const preferred = corners["Typical"] ??
    corners["typical"] ??
    Object.values(corners)[0] ?? {
      corner: "Default",
      internalPowerMw: 0,
      switchingPowerMw: 0,
      leakagePowerMw: 0,
      totalPowerMw: 0,
      groups: {},
    };

  return {
    internalPowerMw: preferred.internalPowerMw,
    switchingPowerMw: preferred.switchingPowerMw,
    leakagePowerMw: preferred.leakagePowerMw,
    totalPowerMw: preferred.totalPowerMw,
    corners,
  };
}

/**
 * Parses a Magic `drc(why)` report (both Tcl-braced `{rule} {{x0 y0 x1 y1} ...}` and
 * line-delimited formats) in a single O(N) linear scan.
 */
export function parseMagicDrcWhyReport(logText: string): MagicDrcReport {
  const rules: MagicDrcRuleEntry[] = [];
  const countsByRuleId: Record<string, number> = {};
  const trimmed = logText.trim();
  if (trimmed.length === 0) {
    return { totalViolations: 0, ruleCount: 0, rules, countsByRuleId };
  }

  const addRuleEntry = (description: string, boxes: Array<[number, number, number, number]>): void => {
    const idMatch = /\(([A-Za-z0-9_.-]+)\)\s*$/.exec(description.trim());
    const ruleId = idMatch?.[1] ?? null;
    const count = boxes.length;
    rules.push({ description: description.trim(), ruleId, count, boxes });
    if (ruleId) {
      countsByRuleId[ruleId] = (countsByRuleId[ruleId] ?? 0) + count;
    }
  };

  if (trimmed.startsWith("{")) {
    let pos = 0;
    const n = trimmed.length;
    const skipWs = (): void => {
      while (pos < n && /\s/.test(trimmed[pos]!)) pos++;
    };
    const readBraced = (): string | null => {
      skipWs();
      if (pos >= n || trimmed[pos] !== "{") return null;
      let depth = 0;
      const start = pos + 1;
      while (pos < n) {
        const ch = trimmed[pos]!;
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            const content = trimmed.slice(start, pos);
            pos++;
            return content;
          }
        }
        pos++;
      }
      return null;
    };

    const boxRe = /\{\s*([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s*\}/g;
    while (pos < n) {
      const desc = readBraced();
      if (desc === null) break;
      const body = readBraced();
      if (body === null) break;
      const boxes: Array<[number, number, number, number]> = [];
      let bm: RegExpExecArray | null;
      boxRe.lastIndex = 0;
      while ((bm = boxRe.exec(body)) !== null) {
        boxes.push([
          Number.parseFloat(bm[1]!),
          Number.parseFloat(bm[2]!),
          Number.parseFloat(bm[3]!),
          Number.parseFloat(bm[4]!),
        ]);
      }
      addRuleEntry(desc, boxes);
      skipWs();
    }
  } else {
    // Plain-text Magic `drc why` line format: rule line followed by numeric bbox lines
    const lines = trimmed.split(/\r?\n/);
    let curDesc = "";
    let curBoxes: Array<[number, number, number, number]> = [];
    const coordLineRe = /^\s*([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s*$/;
    for (const line of lines) {
      const t = line.trim();
      if (!t || t.startsWith("---") || /^\[INFO\]:/i.test(t)) continue;
      const cm = coordLineRe.exec(t);
      if (cm && curDesc) {
        curBoxes.push([
          Number.parseFloat(cm[1]!),
          Number.parseFloat(cm[2]!),
          Number.parseFloat(cm[3]!),
          Number.parseFloat(cm[4]!),
        ]);
      } else {
        if (curDesc) addRuleEntry(curDesc, curBoxes);
        curDesc = t;
        curBoxes = [];
      }
    }
    if (curDesc) addRuleEntry(curDesc, curBoxes);
  }

  let totalViolations = 0;
  for (const r of rules) totalViolations += r.count;

  return {
    totalViolations,
    ruleCount: rules.length,
    rules,
    countsByRuleId,
  };
}

/**
 * Parses a KLayout `.xml` DRC report database (`<report-database>`) in a linear scan.
 */
export function parseKLayoutDrcXml(xmlText: string): KLayoutDrcReport {
  const topDescMatch = /<report-database>[\s\S]*?<description>([^<]*)<\/description>/.exec(xmlText);
  const topCellMatch = /<top-cell>([^<]*)<\/top-cell>/.exec(xmlText);

  const categories: Record<string, KLayoutDrcCategory> = {};
  const catBlockRe = /<category>\s*<name>([^<]+)<\/name>\s*<description>([^<]*)<\/description>/g;
  let cm: RegExpExecArray | null;
  while ((cm = catBlockRe.exec(xmlText)) !== null) {
    const name = cm[1]!.trim();
    const description = cm[2]!.trim();
    if (!categories[name]) {
      categories[name] = { name, description, count: 0 };
    }
  }

  const countsByCategory: Record<string, number> = {};
  let itemCount = 0;
  let totalViolations = 0;

  let pos = xmlText.indexOf("<items>");
  if (pos >= 0) {
    const itemsEnd = xmlText.indexOf("</items>", pos);
    const limit = itemsEnd >= 0 ? itemsEnd : xmlText.length;
    while (pos < limit) {
      const itemStart = xmlText.indexOf("<item>", pos);
      if (itemStart < 0 || itemStart >= limit) break;
      const itemEnd = xmlText.indexOf("</item>", itemStart);
      if (itemEnd < 0 || itemEnd > limit) break;
      const itemXml = xmlText.slice(itemStart, itemEnd);
      const catMatch = /<category>([^<]+)<\/category>/.exec(itemXml);
      const multMatch = /<multiplicity>(\d+)<\/multiplicity>/.exec(itemXml);
      const rawCat = (catMatch?.[1] ?? "unknown").trim().replace(/^'+|'+$/g, "");
      const mult = multMatch?.[1] ? Math.max(1, Number.parseInt(multMatch[1], 10)) : 1;

      itemCount++;
      totalViolations += mult;
      countsByCategory[rawCat] = (countsByCategory[rawCat] ?? 0) + mult;
      if (!categories[rawCat]) {
        categories[rawCat] = { name: rawCat, description: rawCat, count: mult };
      } else {
        categories[rawCat]!.count += mult;
      }
      pos = itemEnd + 7;
    }
  }

  return {
    description: topDescMatch?.[1]?.trim() ?? "",
    topCell: topCellMatch?.[1]?.trim() ?? "",
    itemCount,
    totalViolations,
    categories,
    countsByCategory,
  };
}

export interface SignoffCalibrationSample {
  name: string;
  predicted: {
    wnsNs?: number | undefined;
    tnsNs?: number | undefined;
    powerMw?: number | undefined;
    wirelengthUm?: number | undefined;
    drcViolationCount?: number | undefined;
  };
  groundTruth: {
    wnsNs?: number | undefined;
    tnsNs?: number | undefined;
    powerMw?: number | undefined;
    wirelengthUm?: number | undefined;
    drcViolationCount?: number | undefined;
  };
}

export interface MetricCalibrationStats {
  sampleCount: number;
  pearsonR: number;
  r2: number;
  spearmanRho: number;
  mae: number;
  rmse: number;
  meanRelativeError: number;
  maxRelativeError: number;
}

export interface DrcCalibrationStats {
  sampleCount: number;
  groundTruthDirtyCount: number;
  groundTruthCleanCount: number;
  falseNegativeCount: number;
  falsePositiveCount: number;
  falseNegativeRate: number;
  falsePositiveRate: number;
  recall: number;
}

export interface SignoffCalibrationSummary {
  sampleCount: number;
  wns: MetricCalibrationStats;
  tns: MetricCalibrationStats;
  power: MetricCalibrationStats;
  wirelength: MetricCalibrationStats;
  drc: DrcCalibrationStats;
  drcFalseNegativeRate: number;
}

function rankWithTies(values: readonly number[]): number[] {
  const n = values.length;
  const indexed = values.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(n);
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && Math.abs(indexed[j]!.v - indexed[i]!.v) <= 1e-12) j++;
    const avgRank = (i + j - 1) / 2 + 1;
    for (let k = i; k < j; k++) {
      ranks[indexed[k]!.idx] = avgRank;
    }
    i = j;
  }
  return ranks;
}

function computePearson(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n === 0) return 0;
  if (n === 1) return Math.abs(xs[0]! - ys[0]!) <= 1e-12 ? 1 : 0;
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += xs[i]!;
    meanY += ys[i]!;
  }
  meanX /= n;
  meanY /= n;

  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX <= 1e-18 && denY <= 1e-18) {
    return Math.abs(meanX - meanY) <= 1e-12 ? 1 : 0;
  }
  if (denX <= 1e-18 || denY <= 1e-18) {
    return 0;
  }
  return Math.max(-1, Math.min(1, num / Math.sqrt(denX * denY)));
}

function computeMetricStats(pairs: ReadonlyArray<readonly [number, number]>): MetricCalibrationStats {
  const n = pairs.length;
  if (n === 0) {
    return {
      sampleCount: 0,
      pearsonR: 0,
      r2: 0,
      spearmanRho: 0,
      mae: 0,
      rmse: 0,
      meanRelativeError: 0,
      maxRelativeError: 0,
    };
  }
  const pred = pairs.map((p) => p[0]);
  const truth = pairs.map((p) => p[1]);

  let absErrSum = 0;
  let sqErrSum = 0;
  let relErrSum = 0;
  let maxRelErr = 0;
  for (let i = 0; i < n; i++) {
    const p = pred[i]!;
    const g = truth[i]!;
    const absErr = Math.abs(p - g);
    absErrSum += absErr;
    sqErrSum += absErr * absErr;
    const relErr = absErr <= 1e-12 && Math.abs(g) <= 1e-12 ? 0 : absErr / Math.max(Math.abs(g), 1e-6);
    relErrSum += relErr;
    if (relErr > maxRelErr) maxRelErr = relErr;
  }

  const pearsonR = computePearson(pred, truth);
  const spearmanRho = computePearson(rankWithTies(pred), rankWithTies(truth));

  return {
    sampleCount: n,
    pearsonR,
    r2: pearsonR * pearsonR,
    spearmanRho,
    mae: absErrSum / n,
    rmse: Math.sqrt(sqErrSum / n),
    meanRelativeError: relErrSum / n,
    maxRelativeError: maxRelErr,
  };
}

/**
 * Computes statistical calibration parity metrics (Pearson r^2, Spearman rank correlation,
 * MAE, RMSE, relative error, and DRC false-negative rate) across signoff benchmark samples.
 */
export function computeSignoffCalibration(samples: readonly SignoffCalibrationSample[]): SignoffCalibrationSummary {
  const wnsPairs: Array<readonly [number, number]> = [];
  const tnsPairs: Array<readonly [number, number]> = [];
  const powerPairs: Array<readonly [number, number]> = [];
  const wirePairs: Array<readonly [number, number]> = [];

  let drcSampleCount = 0;
  let gtDirty = 0;
  let gtClean = 0;
  let falseNeg = 0;
  let falsePos = 0;

  for (const s of samples) {
    if (s.predicted.wnsNs !== undefined && s.groundTruth.wnsNs !== undefined) {
      wnsPairs.push([s.predicted.wnsNs, s.groundTruth.wnsNs]);
    }
    if (s.predicted.tnsNs !== undefined && s.groundTruth.tnsNs !== undefined) {
      tnsPairs.push([s.predicted.tnsNs, s.groundTruth.tnsNs]);
    }
    if (s.predicted.powerMw !== undefined && s.groundTruth.powerMw !== undefined) {
      powerPairs.push([s.predicted.powerMw, s.groundTruth.powerMw]);
    }
    if (s.predicted.wirelengthUm !== undefined && s.groundTruth.wirelengthUm !== undefined) {
      wirePairs.push([s.predicted.wirelengthUm, s.groundTruth.wirelengthUm]);
    }
    if (s.predicted.drcViolationCount !== undefined && s.groundTruth.drcViolationCount !== undefined) {
      drcSampleCount++;
      const predDirty = s.predicted.drcViolationCount > 0;
      const realDirty = s.groundTruth.drcViolationCount > 0;
      if (realDirty) {
        gtDirty++;
        if (!predDirty) falseNeg++;
      } else {
        gtClean++;
        if (predDirty) falsePos++;
      }
    }
  }

  const falseNegativeRate = gtDirty > 0 ? falseNeg / gtDirty : 0;
  const falsePositiveRate = gtClean > 0 ? falsePos / gtClean : 0;
  const recall = gtDirty > 0 ? (gtDirty - falseNeg) / gtDirty : 1;

  return {
    sampleCount: samples.length,
    wns: computeMetricStats(wnsPairs),
    tns: computeMetricStats(tnsPairs),
    power: computeMetricStats(powerPairs),
    wirelength: computeMetricStats(wirePairs),
    drc: {
      sampleCount: drcSampleCount,
      groundTruthDirtyCount: gtDirty,
      groundTruthCleanCount: gtClean,
      falseNegativeCount: falseNeg,
      falsePositiveCount: falsePos,
      falseNegativeRate,
      falsePositiveRate,
      recall,
    },
    drcFalseNegativeRate: falseNegativeRate,
  };
}
