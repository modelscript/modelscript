// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  AIG_FALSE,
  AIG_TRUE,
  AigGraph,
  aigIsInverted,
  aigNodeId,
  aigNot,
  type AigLatch,
  type AigLit,
  type AigNode,
  type AigOutput,
} from "./aig.js";
export {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  synthesizeVhdlToGateNetlist,
  type MappedGateCell,
  type MappedGateNetlist,
  type StdCellKind,
  type SynthesisOptions,
  type SynthesisResult,
} from "./synthesize.js";
