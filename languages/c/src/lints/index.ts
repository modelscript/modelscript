// SPDX-License-Identifier: AGPL-3.0-or-later

export { CErrorCode, type CErrorCodeKey } from "../errors.js";
export { STANDARD_C_HEADERS, preprocessCSource, type CFuncMacroDef, type PreprocessResult } from "./preprocess.js";
export {
  extractCHeaderSymbols,
  getStdCHeaderSymbols,
  lintCSource as lintC,
  lintCSource,
  type CDiagnostic,
  type CDiagnosticRelatedInformation,
  type CDiagnosticTag,
  type CEmitOptions,
  type CExternalTypes,
  type CHeaderSymbols,
  type CLintOptions,
  type CTypeInfo,
  type FormalCAnalysisFacts,
  type FuncSig,
  type VarSymbol,
} from "./rules.js";

export * from "./workspace.js";
