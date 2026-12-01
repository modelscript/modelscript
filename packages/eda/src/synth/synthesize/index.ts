// SPDX-License-Identifier: AGPL-3.0-or-later

export { detectRtlLanguage, synthesizeVerilogToGateNetlist, synthesizeVhdlToGateNetlist } from "./pipeline.js";
export type {
  CustomMacroSpec,
  MappedGateCell,
  MappedGateNetlist,
  StdCellKind,
  SynthesisDiagnostic,
  SynthesisOptions,
  SynthesisResult,
} from "./types.js";
