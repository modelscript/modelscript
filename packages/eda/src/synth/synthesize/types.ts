// SPDX-License-Identifier: AGPL-3.0-or-later

import type { VerilogModule } from "@modelscript/verilog";
import type { AigGraph } from "../aig.js";
import type { PlaTruthTable } from "../pla-infer.js";

export type StdCellKind =
  | "INV_X1"
  | "INV_X2"
  | "BUF_X1"
  | "BUF_X2"
  | "BUF_X4"
  | "AND2_X1"
  | "NAND2_X1"
  | "OR2_X1"
  | "NOR2_X1"
  | "AND3_X1"
  | "NAND3_X1"
  | "OR3_X1"
  | "NOR3_X1"
  | "XOR2_X1"
  | "XNOR2_X1"
  | "MUX2_X1"
  | "AOI21_X1"
  | "OAI21_X1"
  | "DFF_X1"
  | "DFFR_X1"
  | "SRAM_1RW"
  | "PLA_ROM"
  | "TIEHI"
  | "TIELO";

export interface MappedGateCell {
  id: string;
  cellType: StdCellKind;
  macroName?: string | undefined;
  /** Functional floorplan group inferred from RTL hierarchy / signal provenance (e.g. "pla", "control", "datapath", "alu"). */
  regionGroup?: string | undefined;
  /** Bit-slice lane index for vector datapath flip-flops and combinational cones (e.g. 0..7 or 0..15). */
  bitSlice?: number | undefined;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
}

export interface CustomMacroSpec {
  widthDb: number;
  heightDb: number;
  areaUm2: number;
  pins: Record<string, { xDb: number; yDb: number; layer: number }>;
  addrBits?: number | undefined;
  dataWidth?: number | undefined;
  plaInputs?: number | undefined;
  plaOutputs?: number | undefined;
  plaTerms?: number | undefined;
  plaTable?: PlaTruthTable | undefined;
}

export interface MappedGateNetlist {
  moduleName: string;
  inputs: string[];
  outputs: string[];
  clockNet?: string | undefined;
  resetNet?: string | undefined;
  cells: MappedGateCell[];
  nets: string[];
  gateCount: number;
  cellAreaUm2: number;
  logicDepth: number;
  customMacros?: Record<string, CustomMacroSpec> | undefined;
}

export interface SynthesisDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  moduleName: string;
  line?: number | undefined;
  column?: number | undefined;
}

export interface SynthesisResult {
  aig: AigGraph;
  netlist: MappedGateNetlist;
  diagnostics: SynthesisDiagnostic[];
}

export interface SynthesisOptions {
  /** Optional explicit top module name when synthesizing multi-module or multi-file designs. */
  topModule?: string | undefined;
  /** Additional Verilog or VHDL source strings concatenated into the module registry. */
  extraSources?: readonly string[] | undefined;
  /** Whether to use the `@modelscript/runtime` WASM AIG kernel when available (default: `true`). */
  useWasmAig?: boolean | undefined;
  /** Whether to optimize/sweep the AIG before technology mapping (default: `true`). */
  optimizeAig?: boolean | undefined;
  /** Optional cache of parsed `VerilogModule` ASTs keyed by module name. */
  moduleAstCache?: Map<string, VerilogModule> | undefined;
  /** Preprocessor macro definitions (`\`define`) injected prior to parsing. */
  defines?: Record<string, string> | undefined;
  /** Virtual `\`include` file contents keyed by path or basename. */
  includeFiles?: Record<string, string> | undefined;
  /** Technology mapper strategy: k-cut supergate mapper (default: `"cuts"`) or direct 2-input AIG mapper (`"direct"`). */
  techMapMode?: "cuts" | "direct" | undefined;
  /** Enable automatic behavioral `SRAM_1RW` hard-macro inference (default: `true`). */
  inferSram?: boolean | undefined;
  /** Minimum array capacity in bits for `SRAM_1RW` inference (default: `256`). */
  inferSramThresholdBits?: number | undefined;
  /** Enable automatic behavioral `PLA_ROM` decode-table hard-macro inference (default: `true`). */
  inferPla?: boolean | undefined;
}

export const CELL_AREA_UM2: Record<StdCellKind, number> = {
  TIEHI: 0.448,
  TIELO: 0.448,
  INV_X1: 1.12,
  INV_X2: 1.568,
  BUF_X1: 1.568,
  BUF_X2: 2.24,
  BUF_X4: 3.584,
  NAND2_X1: 1.568,
  NOR2_X1: 1.568,
  AND2_X1: 2.016,
  OR2_X1: 2.016,
  NAND3_X1: 2.016,
  NOR3_X1: 2.016,
  AND3_X1: 2.464,
  OR3_X1: 2.464,
  XOR2_X1: 3.136,
  XNOR2_X1: 3.136,
  MUX2_X1: 3.136,
  AOI21_X1: 2.24,
  OAI21_X1: 2.24,
  DFF_X1: 5.376,
  DFFR_X1: 6.272,
  SRAM_1RW: 64.0,
  PLA_ROM: 96.0,
};
