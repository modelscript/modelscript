// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  AIG_FALSE,
  AIG_TRUE,
  AigGraph,
  aigIsInverted,
  aigNodeId,
  aigNot,
  type AigGraphOptions,
  type AigLatch,
  type AigLit,
  type AigNode,
  type AigOutput,
  type AigSweepResult,
} from "./aig.js";
export { detectBehavioralPlas, type InferredPlaSpec, type PlaProductTerm, type PlaTruthTable } from "./pla-infer.js";
export { detectBehavioralSrams, type InferredSramSpec } from "./sram-infer.js";
export {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  synthesizeVhdlToGateNetlist,
  type CustomMacroSpec,
  type MappedGateCell,
  type MappedGateNetlist,
  type StdCellKind,
  type SynthesisDiagnostic,
  type SynthesisOptions,
  type SynthesisResult,
} from "./synthesize.js";
export {
  SUPERGATE_TABLE,
  technologyMapAigWithCuts,
  type ExtraRootBinding,
  type SupergateMatch,
  type SupergatePinBinding,
  type TechMapOptions,
} from "./techmap.js";
export {
  preprocessVerilog,
  type VerilogPreprocessDiagnostic,
  type VerilogPreprocessOptions,
  type VerilogPreprocessResult,
} from "./verilog-preprocess.js";
