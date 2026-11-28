// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified Digital EDA Intermediate Representation (IR) shared across
 * Verilog, VHDL, EDIF, Schematic/FSM Diagrams, VCD Waveforms, and Formal Verification.
 */

export type DigitalLogicVal = "0" | "1" | "X" | "Z";

export type DigitalSourceLanguage = "verilog" | "vhdl" | "edif";

export interface DigitalSpan {
  line: number;
  column: number;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
}

export interface DigitalPort {
  name: string;
  direction: "input" | "output" | "inout";
  width: number;
  span?: DigitalSpan | undefined;
}

export interface DigitalNet {
  name: string;
  kind: "wire" | "reg" | "signal" | "param";
  width: number;
  span?: DigitalSpan | undefined;
}

export type DigitalCellKind =
  | "and"
  | "nand"
  | "or"
  | "nor"
  | "xor"
  | "xnor"
  | "buf"
  | "not"
  | "tristate"
  | "mux"
  | "dff"
  | "alu"
  | "assign"
  | "process"
  | "submodule"
  | "passive";

export interface DigitalPinRef {
  pin: string;
  net: string;
}

export interface DigitalCell {
  id: string;
  name: string;
  kind: DigitalCellKind;
  moduleType?: string | undefined;
  inputs: DigitalPinRef[];
  outputs: DigitalPinRef[];
  label?: string | undefined;
  span?: DigitalSpan | undefined;
}

export interface DigitalFsmState {
  name: string;
  encoding?: string | undefined;
  isReset?: boolean | undefined;
  mooreOutputs: Record<string, string>;
  isReachable?: boolean | undefined;
}

export interface DigitalFsmTransition {
  from: string;
  to: string;
  condition: string;
  mealyOutputs?: Record<string, string> | undefined;
  isCounterexample?: boolean | undefined;
}

export interface DigitalFsm {
  name: string;
  stateSignal: string;
  nextStateSignal?: string | undefined;
  clockSignal?: string | undefined;
  resetSignal?: string | undefined;
  resetState?: string | undefined;
  states: DigitalFsmState[];
  transitions: DigitalFsmTransition[];
  unreachableStates: string[];
}

export interface DigitalModule {
  name: string;
  sourceLanguage: DigitalSourceLanguage;
  ports: DigitalPort[];
  nets: DigitalNet[];
  cells: DigitalCell[];
  fsms: DigitalFsm[];
  span?: DigitalSpan | undefined;
}

export interface DigitalDesign {
  topModule: string;
  sourceLanguage: DigitalSourceLanguage;
  modules: DigitalModule[];
}

export interface DigitalWaveformSignal {
  name: string;
  width: number;
  values: string[];
}

export interface DigitalWaveform {
  timescale: string;
  times: number[];
  signals: DigitalWaveformSignal[];
}
