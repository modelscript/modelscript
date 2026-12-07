// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Multi-Board Real-World DFM Benchmark & `kicad-cli` Oracle Parity.
 *
 * Benchmarks ModelScript's fab-calibrated DFM audit (`runFabDfmAudit`),
 * closed-loop DFM auto-repair (`runClosedLoopDfmRepair`), LVS netlist equivalence
 * (`checkLvsNetlistEquivalence`), First-Spin Tapeout Gate (`runFirstSpinTapeoutGate`),
 * RLVR DFM reward lift (`scoreBoardForRlvrDfmReward`), and `kicad-cli pcb drc`
 * rule-level parity across a multi-board corpus.
 */

import { checkLvsNetlistEquivalence, type LvsNetlistComponent } from "@modelscript/eda";
import { runFabDfmAudit, type FabDfmReport, type FabProfileId, type NetlistGraph } from "@modelscript/eda/ecad";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { runClosedLoopDfmRepair } from "./formal/dfm-auto-repair.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import { runFirstSpinTapeoutGate, scoreBoardForRlvrDfmReward } from "./tapeout-gate.js";

// ── Public Interfaces ──

export interface DfmBenchmarkBoardCase {
  id: string;
  name: string;
  description: string;
  fabProfileId: FabProfileId;
  kicadPcb: string;
  netCurrentsA?: Record<string, number> | undefined;
  enclosureInnerHeightMm?: number | undefined;
  componentHeightsMm?: Record<string, number> | undefined;
  expectedDefectCategories?: string[] | undefined;
}

export interface KicadCliDrcViolationInput {
  type: string;
  severity?: string | undefined;
  description?: string | undefined;
}

export interface KicadCliDrcJson {
  violations?: KicadCliDrcViolationInput[] | undefined;
  unconnected_items?: unknown[] | undefined;
}

export interface KicadCliOracleParityResult {
  matchedRules: string[];
  modelscriptOnlyRules: string[];
  kicadOnlyRules: string[];
  precision: number;
  recall: number;
  f1: number;
}

export interface DfmBenchmarkOptions {
  boards?: DfmBenchmarkBoardCase[] | undefined;
  includeTortureFixture?: boolean | undefined;
  runAutoRepair?: boolean | undefined;
  verifyCamRoundTrip?: boolean | undefined;
  kicadCliPayloads?: Record<string, KicadCliDrcJson> | undefined;
}

export interface DfmBenchmarkBoardResult {
  id: string;
  name: string;
  fabProfileId: FabProfileId;
  initialErrorCount: number;
  initialWarningCount: number;
  initialScore: number;
  postRepairErrorCount: number;
  postRepairWarningCount: number;
  postRepairScore: number;
  repairConverged: boolean;
  lvsPreserved: boolean;
  camRoundTripPassed: boolean;
  tapeoutGateScore: number;
  initialReward: number;
  postRepairReward: number;
  rewardLift: number;
  runtimeMs: number;
  oracleParity?: KicadCliOracleParityResult | undefined;
}

export interface DfmBenchmarkReport {
  totalBoards: number;
  initialPassRate: number;
  postRepairPassRate: number;
  lvsPreservationRate: number;
  camRoundTripPassRate: number;
  meanInitialScore: number;
  meanPostRepairScore: number;
  meanRewardLift: number;
  totalRuntimeMs: number;
  oracleComparedCount: number;
  results: DfmBenchmarkBoardResult[];
  markdownTable: string;
}

// ── KiCad Rule Normalization Helpers ──

const KICAD_TO_CANONICAL_RULE: Readonly<Record<string, string>> = {
  clearance: "clearance",
  copper_clearance: "clearance",
  "copper-clearance": "clearance",
  track_width: "min-trace-width",
  min_track_width: "min-trace-width",
  "min-trace-width": "min-trace-width",
  via_hole_diameter: "min-via-drill",
  hole_clearance: "min-via-drill",
  hole_size: "min-via-drill",
  min_via_drill: "min-via-drill",
  "min-via-drill": "min-via-drill",
  annular_width: "min-annular-ring",
  via_annular_width: "min-annular-ring",
  min_annular_ring: "min-annular-ring",
  "min-annular-ring": "min-annular-ring",
  copper_edge_clearance: "board-edge-clearance",
  edge_clearance: "board-edge-clearance",
  board_edge_clearance: "board-edge-clearance",
  "board-edge-clearance": "board-edge-clearance",
  unconnected_items: "unconnected-net",
  unconnected_item: "unconnected-net",
  unconnected_net: "unconnected-net",
  "unconnected-net": "unconnected-net",
  silk_over_copper: "silkscreen-over-pad",
  silkscreen_over_pad: "silkscreen-over-pad",
  "silkscreen-over-pad": "silkscreen-over-pad",
  solder_mask_bridge: "solder-mask-bridge",
  soldermask_bridge: "solder-mask-bridge",
  "solder-mask-bridge": "solder-mask-bridge",
  courtyard_overlap: "courtyard-overlap",
  courtyards_overlap: "courtyard-overlap",
  "courtyard-overlap": "courtyard-overlap",
  hole_to_hole: "min-drill-to-drill",
  drill_to_drill: "min-drill-to-drill",
  "min-drill-to-drill": "min-drill-to-drill",
  silk_width: "min-silkscreen-width",
  min_silkscreen_width: "min-silkscreen-width",
  "min-silkscreen-width": "min-silkscreen-width",
};

const MODELSCRIPT_TO_CANONICAL_RULE: Readonly<Record<string, string>> = {
  "copper-clearance": "clearance",
  clearance: "clearance",
};

function normalizeKiCadRuleType(rawType: string): string {
  const key = rawType.trim().toLowerCase().replace(/[\s]+/g, "_");
  if (!key) return "unknown";
  return KICAD_TO_CANONICAL_RULE[key] ?? key.replace(/_/g, "-");
}

function normalizeModelScriptRule(rawRule: string): string {
  const key = rawRule.trim().toLowerCase();
  if (!key) return "unknown";
  return MODELSCRIPT_TO_CANONICAL_RULE[key] ?? key;
}

/**
 * Compares a ModelScript `FabDfmReport` against a `kicad-cli pcb drc --format json`
 * payload by normalizing violation types to canonical rule IDs and computing set-level
 * precision, recall, and F1.
 */
export function compareWithKicadCliDrc(
  modelscriptReport: FabDfmReport,
  kicadCliJson: KicadCliDrcJson,
): KicadCliOracleParityResult {
  const msRules = new Set<string>();
  for (const finding of modelscriptReport.findings) {
    if (finding.severity !== "error" && finding.severity !== "warning") continue;
    msRules.add(normalizeModelScriptRule(finding.rule));
  }

  const kcRules = new Set<string>();
  for (const violation of kicadCliJson.violations ?? []) {
    if (violation.type && violation.type.trim().length > 0) {
      kcRules.add(normalizeKiCadRuleType(violation.type));
    }
  }
  if (Array.isArray(kicadCliJson.unconnected_items) && kicadCliJson.unconnected_items.length > 0) {
    kcRules.add("unconnected-net");
  }

  const matchedRules = [...msRules].filter((r) => kcRules.has(r)).sort();
  const modelscriptOnlyRules = [...msRules].filter((r) => !kcRules.has(r)).sort();
  const kicadOnlyRules = [...kcRules].filter((r) => !msRules.has(r)).sort();

  if (msRules.size === 0 && kcRules.size === 0) {
    return {
      matchedRules,
      modelscriptOnlyRules,
      kicadOnlyRules,
      precision: 1,
      recall: 1,
      f1: 1,
    };
  }

  const tp = matchedRules.length;
  const precision = msRules.size === 0 ? 0 : tp / msRules.size;
  const recall = kcRules.size === 0 ? 0 : tp / kcRules.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return {
    matchedRules,
    modelscriptOnlyRules,
    kicadOnlyRules,
    precision,
    recall,
    f1,
  };
}

// ── Built-in Benchmark Board Fixtures ──

function buildEdgeCutsRect(w: number, h: number): string {
  return [
    `  (gr_line (start 0 0) (end ${w} 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))`,
    `  (gr_line (start ${w} 0) (end ${w} ${h}) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))`,
    `  (gr_line (start ${w} ${h}) (end 0 ${h}) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))`,
    `  (gr_line (start 0 ${h}) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))`,
  ].join("\n");
}

function twoLayerHeader(thicknessMm = 1.6): string {
  const coreMm = Number((thicknessMm - 0.07).toFixed(3));
  return `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (general (thickness ${thicknessMm}))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness ${coreMm}) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )`;
}

function fourLayerHeader(): string {
  return `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (general (thickness 1.59))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" power)
    (2 "In2.Cu" power)
    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.21) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "In1.Cu" (type "copper") (thickness 0.018))
      (layer "dielectric 2" (type "core") (thickness 1.06) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))
      (layer "In2.Cu" (type "copper") (thickness 0.018))
      (layer "dielectric 3" (type "prepreg") (thickness 0.21) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )`;
}

function buildClean2lMcuNodePcb(): string {
  return `${twoLayerHeader(1.6)}
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (net 3 "SDA")
  (net 4 "SCL")
${buildEdgeCutsRect(60, 50)}
  (footprint "Package_SO:SOIC-8"
    (layer "F.Cu")
    (at 22 25)
    (property "Reference" "U1")
    (property "Value" "NE555DR")
    (property "MPN" "NE555DR")
    (pad "1" smd rect (at -2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd rect (at -2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 3 "SDA"))
    (pad "3" smd rect (at -2.7 0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 4 "SCL"))
    (pad "4" smd rect (at -2.7 1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "GND"))
    (pad "5" smd rect (at 2.7 1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "GND"))
    (pad "6" smd rect (at 2.7 0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 4 "SCL"))
    (pad "7" smd rect (at 2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 3 "SDA"))
    (pad "8" smd rect (at 2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 22 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (property "MPN" "CL10B104KB8NNNC")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 38 24.365)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 3 "SDA"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 38 32)
    (property "Reference" "R2")
    (property "Value" "4.7k")
    (property "MPN" "RC0603FR-074K7L")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 4 "SCL"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
  )
  (segment (start 19.3 23.095) (end 19.3 10) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 19.3 10) (end 21.2 10) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 19.3 20) (end 24.7 20) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 24.7 23.095) (end 24.7 16) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 24.7 16) (end 42 16) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 42 16) (end 42 24.365) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 42 24.365) (end 38.8 24.365) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 42 24.365) (end 42 32) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 42 32) (end 38.8 32) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 19.3 24.365) (end 14 24.365) (width 0.25) (layer "F.Cu") (net 3))
  (via (at 14 24.365) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
  (segment (start 14 24.365) (end 14 21) (width 0.25) (layer "B.Cu") (net 3))
  (segment (start 14 21) (end 28 21) (width 0.25) (layer "B.Cu") (net 3))
  (segment (start 28 21) (end 28 24.365) (width 0.25) (layer "B.Cu") (net 3))
  (via (at 28 24.365) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
  (segment (start 24.7 24.365) (end 37.2 24.365) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 19.3 25.635) (end 14 25.635) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 14 25.635) (end 14 28) (width 0.25) (layer "F.Cu") (net 4))
  (via (at 14 28) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 4))
  (segment (start 14 28) (end 14 32) (width 0.25) (layer "B.Cu") (net 4))
  (segment (start 14 32) (end 28 32) (width 0.25) (layer "B.Cu") (net 4))
  (via (at 28 32) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 4))
  (segment (start 24.7 25.635) (end 28 25.635) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 28 25.635) (end 28 32) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 28 32) (end 37.2 32) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 22.8 10) (end 22.8 6) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 22.8 6) (end 10 6) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 10 6) (end 10 36) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 10 36) (end 24.7 36) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 19.3 26.905) (end 19.3 36) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 24.7 26.905) (end 24.7 36) (width 0.25) (layer "F.Cu") (net 2))
  (via (at 10 36) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (segment (start 10 36) (end 50 36) (width 0.8) (layer "B.Cu") (net 2))
  (segment (start 50 36) (end 50 10) (width 0.8) (layer "B.Cu") (net 2))
)`;
}

function buildClean4lUsbcLdoPcb(): string {
  return `${fourLayerHeader()}
  (net 0 "")
  (net 1 "GND")
  (net 2 "+5V")
  (net 3 "+3V3")
  (net 4 "EN")
${buildEdgeCutsRect(70, 50)}
  (footprint "Package_SO:SOIC-8"
    (layer "F.Cu")
    (at 32 25)
    (property "Reference" "U1")
    (property "Value" "NE555DR")
    (property "MPN" "NE555DR")
    (pad "1" smd rect (at -2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "+5V"))
    (pad "2" smd rect (at -2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 4 "EN"))
    (pad "3" smd rect (at -2.7 0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "4" smd rect (at -2.7 1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "5" smd rect (at 2.7 1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "6" smd rect (at 2.7 0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 3 "+3V3"))
    (pad "7" smd rect (at 2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 3 "+3V3"))
    (pad "8" smd rect (at 2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "+5V"))
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 18 18)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (property "MPN" "CL10B104KB8NNNC")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "+5V"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 46 25)
    (property "Reference" "C2")
    (property "Value" "100nF")
    (property "MPN" "CL10B104KB8NNNC")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 3 "+3V3"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 18 28)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "+5V"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 4 "EN"))
  )
  (segment (start 17.2 28) (end 13 28) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 13 28) (end 13 18) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 13 18) (end 17.2 18) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 17.2 18) (end 17.2 14) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 17.2 14) (end 29.3 14) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 29.3 14) (end 29.3 23.095) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 29.3 20) (end 34.7 20) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 34.7 20) (end 34.7 23.095) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 18.8 28) (end 24 28) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 24 28) (end 24 24.365) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 24 24.365) (end 29.3 24.365) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 34.7 24.365) (end 34.7 25.635) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 34.7 25.635) (end 45.2 25.635) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 45.2 25.635) (end 45.2 25) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 29.3 25.635) (end 29.3 36) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 29.3 36) (end 34.7 36) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 34.7 36) (end 34.7 26.905) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 18.8 18) (end 21 18) (width 0.25) (layer "F.Cu") (net 1))
  (via (at 21 18) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 21 18) (end 21 36) (width 0.8) (layer "B.Cu") (net 1))
  (segment (start 21 36) (end 46.8 36) (width 0.8) (layer "B.Cu") (net 1))
  (via (at 29.3 36) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (via (at 46.8 36) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 46.8 36) (end 46.8 25) (width 0.25) (layer "F.Cu") (net 1))
  (zone (net 1) (net_name "GND") (layer "In1.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 2 2) (xy 68 2) (xy 68 48) (xy 2 48)))
    (filled_polygon (layer "In1.Cu") (pts (xy 2 2) (xy 68 2) (xy 68 48) (xy 2 48)))
  )
  (zone (net 3) (net_name "+3V3") (layer "In2.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 2 2) (xy 68 2) (xy 68 48) (xy 2 48)))
    (filled_polygon (layer "In2.Cu") (pts (xy 2 2) (xy 68 2) (xy 68 48) (xy 2 48)))
  )
)`;
}

function buildDefectEdgeMlccNarrowPcb(): string {
  return `${twoLayerHeader(1.6)}
  (net 0 "")
  (net 1 "SIG")
  (net 2 "GND")
  (net 3 "EDGE_A")
  (net 4 "EDGE_B")
${buildEdgeCutsRect(50, 40)}
  (footprint "Capacitor_SMD:C_0805_2012Metric"
    (layer "F.Cu")
    (at 1.1 20)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (property "MPN" "CL10B104KB8NNNC")
    (pad "1" smd roundrect (at 0 -1) (size 1.4 1.2) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 3 "EDGE_A"))
    (pad "2" smd roundrect (at 0 1) (size 1.4 1.2) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 4 "EDGE_B"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 18 15)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 36 15)
    (property "Reference" "R2")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (segment (start 17.2 15) (end 17.2 10) (width 0.08) (layer "F.Cu") (net 1))
  (segment (start 17.2 10) (end 35.2 10) (width 0.08) (layer "F.Cu") (net 1))
  (segment (start 35.2 10) (end 35.2 15) (width 0.08) (layer "F.Cu") (net 1))
  (segment (start 18.8 15) (end 18.8 25) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 18.8 25) (end 36.8 25) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 36.8 25) (end 36.8 15) (width 0.25) (layer "F.Cu") (net 2))
  (via (at 28 25) (size 0.30) (drill 0.15) (layers "F.Cu" "B.Cu") (net 2))
  (segment (start 28 25) (end 42 25) (width 0.25) (layer "B.Cu") (net 2))
)`;
}

function buildDefectVippoAspectPcb(): string {
  return `${twoLayerHeader(1.6)}
  (net 0 "")
  (net 1 "SIG")
  (net 2 "GND")
${buildEdgeCutsRect(50, 40)}
  (footprint "Resistor_SMD:R_0805_2012Metric"
    (layer "F.Cu")
    (at 15 20)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0805FR-0710KL")
    (pad "1" smd rect (at -1.0 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd rect (at 1.0 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0805_2012Metric"
    (layer "F.Cu")
    (at 35 20)
    (property "Reference" "R2")
    (property "Value" "10k")
    (property "MPN" "RC0805FR-0710KL")
    (pad "1" smd rect (at -1.0 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd rect (at 1.0 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (segment (start 14 20) (end 14 12) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 14 12) (end 34 12) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 34 12) (end 34 20) (width 0.25) (layer "F.Cu") (net 1))
  (segment (start 16 20) (end 16 28) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 16 28) (end 36 28) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 36 28) (end 36 20) (width 0.25) (layer "F.Cu") (net 2))
  (via (at 14 20) (size 0.24) (drill 0.12) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 14 20) (end 34 20) (width 0.25) (layer "B.Cu") (net 1))
)`;
}

function buildDefectAcidTrapPcb(): string {
  return `${twoLayerHeader(1.6)}
  (net 0 "")
  (net 1 "SIG")
  (net 2 "GND")
${buildEdgeCutsRect(50, 40)}
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 15 20)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 35 20)
    (property "Reference" "R2")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (segment (start 14.2 20) (end 14.2 12) (width 0.09) (layer "F.Cu") (net 1))
  (segment (start 14.2 12) (end 26 12) (width 0.09) (layer "F.Cu") (net 1))
  (segment (start 26 12) (end 20 14) (width 0.09) (layer "F.Cu") (net 1))
  (segment (start 20 14) (end 34.2 14) (width 0.09) (layer "F.Cu") (net 1))
  (segment (start 34.2 14) (end 34.2 20) (width 0.09) (layer "F.Cu") (net 1))
  (segment (start 15.8 20) (end 15.8 28) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 15.8 28) (end 35.8 28) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 35.8 28) (end 35.8 20) (width 0.25) (layer "F.Cu") (net 2))
  (via (at 25 28) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (segment (start 25 28) (end 40 28) (width 0.25) (layer "B.Cu") (net 2))
)`;
}

function buildDefectThermalBuckPcb(): string {
  return `${fourLayerHeader()}
  (net 0 "")
  (net 1 "GND")
  (net 2 "VCC_SW")
  (net 3 "VOUT")
${buildEdgeCutsRect(60, 50)}
  (footprint "Package_SO:SOIC-8"
    (layer "F.Cu")
    (at 20 25)
    (property "Reference" "U1")
    (property "Value" "BUCK_SW")
    (property "MPN" "NE555DR")
    (pad "1" smd rect (at -2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "VCC_SW"))
    (pad "2" smd rect (at -2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "3" smd rect (at -2.7 0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "4" smd rect (at -2.7 1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "5" smd rect (at 2.7 1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "6" smd rect (at 2.7 0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 3 "VOUT"))
    (pad "7" smd rect (at 2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 3 "VOUT"))
    (pad "8" smd rect (at 2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "VCC_SW"))
  )
  (footprint "Resistor_SMD:R_0805_2012Metric"
    (layer "F.Cu")
    (at 42 25)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0805FR-0710KL")
    (pad "1" smd rect (at -1.0 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 2 "VCC_SW"))
    (pad "2" smd rect (at 1.0 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 3 "VOUT"))
  )
  (segment (start 17.3 23.095) (end 17.3 15) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 17.3 15) (end 22.7 15) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 22.7 15) (end 22.7 23.095) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 22.7 15) (end 41 15) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 41 15) (end 41 25) (width 0.15) (layer "F.Cu") (net 2))
  (segment (start 22.7 24.365) (end 22.7 25.635) (width 0.5) (layer "F.Cu") (net 3))
  (segment (start 22.7 25.635) (end 32 25.635) (width 0.5) (layer "F.Cu") (net 3))
  (segment (start 32 25.635) (end 32 34) (width 0.5) (layer "F.Cu") (net 3))
  (segment (start 32 34) (end 43 34) (width 0.5) (layer "F.Cu") (net 3))
  (segment (start 43 34) (end 43 25) (width 0.5) (layer "F.Cu") (net 3))
  (segment (start 17.3 24.365) (end 17.3 26.905) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 17.3 26.905) (end 17.3 36) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 17.3 36) (end 22.7 36) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 22.7 36) (end 22.7 26.905) (width 0.5) (layer "F.Cu") (net 1))
  (via (at 14 36) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 14 36) (end 46 36) (width 0.5) (layer "B.Cu") (net 1))
  (zone (net 1) (net_name "GND") (layer "In1.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 2 2) (xy 58 2) (xy 58 48) (xy 2 48)))
    (filled_polygon (layer "In1.Cu") (pts (xy 2 2) (xy 58 2) (xy 58 48) (xy 2 48)))
  )
  (zone (net 3) (net_name "VOUT") (layer "In2.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 2 2) (xy 58 2) (xy 58 48) (xy 2 48)))
    (filled_polygon (layer "In2.Cu") (pts (xy 2 2) (xy 58 2) (xy 58 48) (xy 2 48)))
  )
)`;
}

function buildDefectEnclosureCollisionPcb(): string {
  return `${twoLayerHeader(1.6)}
  (net 0 "")
  (net 1 "VIN")
  (net 2 "GND")
${buildEdgeCutsRect(60, 50)}
  (footprint "Capacitor_SMD:CP_Elec_10x10.5"
    (layer "F.Cu")
    (at 22 25)
    (property "Reference" "C_BULK")
    (property "Value" "470uF")
    (pad "1" smd rect (at -3.0 0) (size 2.5 2.0) (layers "F.Cu" "F.Mask") (net 1 "VIN"))
    (pad "2" smd rect (at 3.0 0) (size 2.5 2.0) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 42 25)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "VIN"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (segment (start 19 25) (end 19 15) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 19 15) (end 41.2 15) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 41.2 15) (end 41.2 25) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 25 25) (end 25 35) (width 0.5) (layer "F.Cu") (net 2))
  (segment (start 25 35) (end 42.8 35) (width 0.5) (layer "F.Cu") (net 2))
  (segment (start 42.8 35) (end 42.8 25) (width 0.5) (layer "F.Cu") (net 2))
  (via (at 14 25) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (segment (start 14 25) (end 48 25) (width 0.5) (layer "B.Cu") (net 2))
)`;
}

function buildDefectCostCliffExtendedPcb(): string {
  return `${twoLayerHeader(1.6)}
  (net 0 "")
  (net 1 "SIG")
  (net 2 "GND")
${buildEdgeCutsRect(60, 50)}
  (footprint "Package_SO:SOIC-8"
    (layer "F.Cu")
    (at 20 25)
    (property "Reference" "U1")
    (property "Value" "TPS62130RGTR")
    (property "MPN" "TPS62130RGTR")
    (pad "1" smd rect (at -2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd rect (at -2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Package_SO:SOIC-8"
    (layer "F.Cu")
    (at 40 25)
    (property "Reference" "U2")
    (property "Value" "TCAN1042DR")
    (property "MPN" "TCAN1042DR")
    (pad "1" smd rect (at -2.7 -1.905) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
    (pad "2" smd rect (at -2.7 -0.635) (size 1.5 0.6) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (segment (start 17.3 23.095) (end 17.3 15) (width 0.10) (layer "F.Cu") (net 1))
  (segment (start 17.3 15) (end 37.3 15) (width 0.10) (layer "F.Cu") (net 1))
  (segment (start 37.3 15) (end 37.3 23.095) (width 0.10) (layer "F.Cu") (net 1))
  (segment (start 17.3 24.365) (end 14 24.365) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 14 24.365) (end 14 35) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 14 35) (end 37.3 35) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 37.3 35) (end 37.3 24.365) (width 0.25) (layer "F.Cu") (net 2))
  (via (at 14 30) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (segment (start 14 30) (end 44 30) (width 0.25) (layer "B.Cu") (net 2))
)`;
}

function findTortureFixturePath(): string | undefined {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../tests/fixtures/torture-test.kicad_pcb"),
    path.resolve(moduleDir, "../../tests/fixtures/torture-test.kicad_pcb"),
    path.resolve(process.cwd(), "languages/kicad/tests/fixtures/torture-test.kicad_pcb"),
    path.resolve(process.cwd(), "tests/fixtures/torture-test.kicad_pcb"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Returns the built-in 8-board DFM benchmark corpus covering clean 2L/4L boards
 * and realistic geometric, thermal, mechanical, and supply-chain defects.
 */
export function getBuiltinDfmBenchmarkBoards(options?: {
  includeTortureFixture?: boolean | undefined;
}): DfmBenchmarkBoardCase[] {
  const cases: DfmBenchmarkBoardCase[] = [
    {
      id: "clean-2l-mcu-node",
      name: "Clean 2-Layer MCU Sensor Node",
      description: "Compliant 2-layer board with matched 0.25/0.5mm routing and basic JLCPCB BOM parts.",
      fabProfileId: "jlcpcb-standard-2l",
      kicadPcb: buildClean2lMcuNodePcb(),
      expectedDefectCategories: [],
    },
    {
      id: "clean-4l-usbc-ldo",
      name: "Clean 4-Layer USB-C LDO Board",
      description: "Compliant 4-layer stackup with In1.Cu/In2.Cu reference planes and decoupling caps.",
      fabProfileId: "jlcpcb-standard-4l",
      kicadPcb: buildClean4lUsbcLdoPcb(),
      expectedDefectCategories: [],
    },
    {
      id: "defect-edge-mlcc-narrow",
      name: "Edge-Stressed MLCC & Narrow Trace/Via",
      description: "MLCC C1 within V-score keepout, 0.08mm narrow trace, and 0.15mm undersized via.",
      fabProfileId: "jlcpcb-standard-2l",
      kicadPcb: buildDefectEdgeMlccNarrowPcb(),
      expectedDefectCategories: ["drc", "fab_dfm", "dfa"],
    },
    {
      id: "defect-vippo-aspect",
      name: "VIPPO & High Aspect-Ratio Drill",
      description: "Via inside SMD pad (VIPPO) with 0.12mm drill on 1.6mm board (>13:1 aspect ratio).",
      fabProfileId: "jlcpcb-standard-2l",
      kicadPcb: buildDefectVippoAspectPcb(),
      expectedDefectCategories: ["drc", "fab_dfm"],
    },
    {
      id: "defect-acid-trap",
      name: "Acute Acid-Trap Bend & Narrow Trace",
      description: "Acute <90deg copper bend forming an acid trap alongside a 0.09mm narrow trace.",
      fabProfileId: "jlcpcb-standard-2l",
      kicadPcb: buildDefectAcidTrapPcb(),
      expectedDefectCategories: ["drc", "fab_dfm"],
    },
    {
      id: "defect-thermal-buck",
      name: "Thermal Buck High-Current Trace",
      description: "0.15mm VCC_SW trace carrying 3.5A triggering IPC-2221 thermal overload in Tapeout Gate.",
      fabProfileId: "jlcpcb-standard-4l",
      kicadPcb: buildDefectThermalBuckPcb(),
      netCurrentsA: { VCC_SW: 3.5 },
      expectedDefectCategories: ["physics_thermal"],
    },
    {
      id: "defect-enclosure-collision",
      name: "3D Enclosure Height Collision",
      description: "12mm tall bulk capacitor C_BULK violating 8mm enclosure inner height limit.",
      fabProfileId: "jlcpcb-standard-2l",
      kicadPcb: buildDefectEnclosureCollisionPcb(),
      enclosureInnerHeightMm: 8,
      componentHeightsMm: { C_BULK: 12 },
      expectedDefectCategories: ["enclosure_3d"],
    },
    {
      id: "defect-cost-cliff-extended",
      name: "Cost-Cliff Fine Trace & Extended BOM",
      description: "0.10mm trace crossing standard->advanced cost cliff with extended-reel BOM parts.",
      fabProfileId: "jlcpcb-standard-2l",
      kicadPcb: buildDefectCostCliffExtendedPcb(),
      expectedDefectCategories: ["drc", "cost_cliff", "dfsc"],
    },
  ];

  if (options?.includeTortureFixture) {
    const torturePath = findTortureFixturePath();
    if (torturePath) {
      cases.push({
        id: "torture-test-4l",
        name: "Torture Test 4-Layer Reference Board",
        description: "Multi-feature USB-C / SOIC-8 torture fixture with cutouts, zones, and keepouts.",
        fabProfileId: "jlcpcb-standard-4l",
        kicadPcb: fs.readFileSync(torturePath, "utf8"),
        expectedDefectCategories: ["fab_dfm", "dfa"],
      });
    }
  }

  return cases;
}

// ── LVS & Formatting Helpers ──

function toLvsComponents(graph: NetlistGraph): LvsNetlistComponent[] {
  const compNets = new Map<string, string[]>();
  for (const net of graph.nets) {
    for (const pin of net.pins) {
      let arr = compNets.get(pin.component);
      if (!arr) {
        arr = [];
        compNets.set(pin.component, arr);
      }
      arr.push(net.id);
    }
  }
  return graph.components.map((c) => ({
    id: c.name,
    kind: c.placement?.footprint ?? c.name.replace(/\d+$/, ""),
    pins: compNets.get(c.name) ?? [],
  }));
}

function formatMarkdownTable(results: readonly DfmBenchmarkBoardResult[]): string {
  const lines: string[] = [
    "| Board | Profile | Init Errors | Post Errors | Init Score | Post Score | LVS | CAM | Reward Lift |",
    "| --- | --- | ---: | ---: | ---: | ---: | :---: | :---: | ---: |",
  ];
  for (const r of results) {
    const liftStr = `${r.rewardLift >= 0 ? "+" : ""}${r.rewardLift.toFixed(4)}`;
    lines.push(
      `| ${r.id} | ${r.fabProfileId} | ${r.initialErrorCount} | ${r.postRepairErrorCount} | ${r.initialScore} | ${r.postRepairScore} | ${r.lvsPreserved ? "PASS" : "FAIL"} | ${r.camRoundTripPassed ? "PASS" : "FAIL"} | ${liftStr} |`,
    );
  }
  return lines.join("\n");
}

// ── Main Benchmark Suite Runner ──

/**
 * Runs the multi-board DFM benchmark suite across built-in or caller-supplied
 * KiCad boards, measuring initial vs. post-repair DFM parity, LVS preservation,
 * CAM round-trip fidelity, Tapeout Gate score, RLVR reward lift, and optional
 * `kicad-cli` DRC parity.
 */
export async function runDfmBenchmarkSuite(options?: DfmBenchmarkOptions): Promise<DfmBenchmarkReport> {
  const suiteStart = performance.now();
  const boards =
    options?.boards ??
    getBuiltinDfmBenchmarkBoards(
      options?.includeTortureFixture !== undefined
        ? { includeTortureFixture: options.includeTortureFixture }
        : undefined,
    );
  const runAutoRepair = options?.runAutoRepair !== false;
  const verifyCamRoundTrip = options?.verifyCamRoundTrip !== false;

  const results: DfmBenchmarkBoardResult[] = [];

  for (const bc of boards) {
    const t0 = performance.now();
    const initialBoard = parseKiCadBoard(bc.kicadPcb);
    const initialLayout = kicadBoardToPcbLayout(initialBoard);
    const initialAudit = runFabDfmAudit(initialLayout, { profileId: bc.fabProfileId });
    const initialRewardRes = scoreBoardForRlvrDfmReward(initialBoard, bc.fabProfileId);

    let postBoardSource = bc.kicadPcb;
    let postBoard = initialBoard;
    let postAudit = initialAudit;
    let repairConverged = initialAudit.errorCount === 0;
    let lvsPreserved = true;

    if (runAutoRepair) {
      const repairResult = runClosedLoopDfmRepair(bc.kicadPcb, { fabProfileId: bc.fabProfileId });
      postBoardSource = repairResult.repairedSource;
      postBoard = repairResult.repairedBoard;
      postAudit = repairResult.finalAudit;
      repairConverged = repairResult.converged;

      const initialUnconnected = initialAudit.findings.filter((f) => f.rule === "unconnected-net").length;
      const postUnconnected = postAudit.findings.filter((f) => f.rule === "unconnected-net").length;
      const noNewUnconnected = postUnconnected <= initialUnconnected;

      const postLayout = kicadBoardToPcbLayout(postBoard);
      const lvsResult = checkLvsNetlistEquivalence(
        toLvsComponents(initialLayout.netlist),
        toLvsComponents(postLayout.netlist),
      );
      const explicitLvs = (repairResult as { lvsPreserved?: boolean | undefined }).lvsPreserved;
      lvsPreserved = (explicitLvs ?? true) && noNewUnconnected && lvsResult.equivalent;
    }

    const postRewardRes = scoreBoardForRlvrDfmReward(postBoard, bc.fabProfileId);
    const rewardLift = Number((postRewardRes.reward - initialRewardRes.reward).toFixed(4));

    const gateReport = await runFirstSpinTapeoutGate({
      kicadPcb: postBoardSource,
      fabProfileId: bc.fabProfileId,
      verifyCamRoundTrip,
      ...(bc.netCurrentsA !== undefined ? { netCurrentsA: bc.netCurrentsA } : {}),
      ...(bc.enclosureInnerHeightMm !== undefined ? { enclosureInnerHeightMm: bc.enclosureInnerHeightMm } : {}),
      ...(bc.componentHeightsMm !== undefined ? { componentHeightsMm: bc.componentHeightsMm } : {}),
    });

    const kicadCliPayload = options?.kicadCliPayloads?.[bc.id];
    const oracleParity =
      kicadCliPayload !== undefined ? compareWithKicadCliDrc(initialAudit, kicadCliPayload) : undefined;
    const runtimeMs = Number((performance.now() - t0).toFixed(2));

    results.push({
      id: bc.id,
      name: bc.name,
      fabProfileId: bc.fabProfileId,
      initialErrorCount: initialAudit.errorCount,
      initialWarningCount: initialAudit.warningCount,
      initialScore: initialAudit.fabReadinessScore,
      postRepairErrorCount: postAudit.errorCount,
      postRepairWarningCount: postAudit.warningCount,
      postRepairScore: postAudit.fabReadinessScore,
      repairConverged,
      lvsPreserved,
      camRoundTripPassed: gateReport.gates.cam.passed,
      tapeoutGateScore: gateReport.overallScore,
      initialReward: initialRewardRes.reward,
      postRepairReward: postRewardRes.reward,
      rewardLift,
      runtimeMs,
      ...(oracleParity !== undefined ? { oracleParity } : {}),
    });
  }

  const totalBoards = results.length;
  const denom = totalBoards > 0 ? totalBoards : 1;

  const initialPassRate = totalBoards === 0 ? 0 : results.filter((r) => r.initialErrorCount === 0).length / denom;
  const postRepairPassRate = totalBoards === 0 ? 0 : results.filter((r) => r.postRepairErrorCount === 0).length / denom;
  const lvsPreservationRate = totalBoards === 0 ? 0 : results.filter((r) => r.lvsPreserved).length / denom;
  const camRoundTripPassRate = totalBoards === 0 ? 0 : results.filter((r) => r.camRoundTripPassed).length / denom;
  const meanInitialScore = totalBoards === 0 ? 0 : results.reduce((sum, r) => sum + r.initialScore, 0) / denom;
  const meanPostRepairScore = totalBoards === 0 ? 0 : results.reduce((sum, r) => sum + r.postRepairScore, 0) / denom;
  const meanRewardLift = totalBoards === 0 ? 0 : results.reduce((sum, r) => sum + r.rewardLift, 0) / denom;
  const totalRuntimeMs = Number((performance.now() - suiteStart).toFixed(2));
  const oracleComparedCount = results.filter((r) => r.oracleParity !== undefined).length;
  const markdownTable = formatMarkdownTable(results);

  return {
    totalBoards,
    initialPassRate,
    postRepairPassRate,
    lvsPreservationRate,
    camRoundTripPassRate,
    meanInitialScore,
    meanPostRepairScore,
    meanRewardLift,
    totalRuntimeMs,
    oracleComparedCount,
    results,
    markdownTable,
  };
}
