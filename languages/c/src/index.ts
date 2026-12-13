// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import type { CParamSpec, CPrototypeSpec } from "@modelscript/formal";
import { createWasmParser, createWasmParserSync, type SyntaxNode, type TreeSitterParser } from "../src-gen/bindings.js";
import { CAstParser, parseCScript, tokenizeC, type CExpr, type CStmt, type CSwitchCase, type CToken } from "./ast.js";
import {
  extractBindCCPrototypes,
  scrapeCHeader,
  type CFunctionParam,
  type CFunctionPrototype,
  type CStructDefinition,
  type CStructField,
  type ScrapedCHeader,
} from "./bridge/header-scraper.js";
import {
  bindCHeaderToModelica,
  generateModelicaFunction,
  generateModelicaRecord,
  mapCTypeToModelica,
} from "./bridge/modelica-binder.js";
import {
  buildCStepFunction,
  compileCStep,
  compileCWorkspace,
  simulateCRoutine,
  simulateCWorkspace,
  type CExecutionContext,
  type CompiledCComponent,
  type CSimulationOptions,
  type CSimulationResult,
  type CStepFunction,
  type CWorkspaceFile,
} from "./codegen/step-compiler.js";
import { compileCProgramToWasmBytecode, type CompiledWasmCProgram } from "./codegen/wasm-c-compiler.js";
import { lowerCToDae, type CDaeLoweringResult } from "./dae/lowering.js";
import { CErrorCode, type CErrorCodeKey } from "./errors.js";
import {
  analyzeCOwnershipAndBorrows,
  createCCfgTransferFunctions,
  CtoCFGLowerer,
  formatCExpr,
  verifyCCfgExtended,
  type CCfgEdgeCondition,
  type CCfgExtendedOptions,
  type CCfgExtendedResult,
  type CCfgTransferFunctions,
  type CCfgTransferOptions,
  type CKnownBitsDiagnostic,
  type COwnershipAnalysisResult,
  type CTypestateCfgDiagnostic,
} from "./formal/c-cfg-lowerer.js";
import {
  verifyCShape,
  type CShapeDiagnostic,
  type CShapeDiagnosticCode,
  type CShapeFunctionSummary,
  type CShapeVerificationOptions,
  type CShapeVerificationResult,
} from "./formal/shape-verifier.js";
import {
  verifyCTaintAndBuffers,
  type CTaintBufferDiagnostic,
  type CTaintBufferDiagnosticCode,
  type CTaintBufferOptions,
  type CTaintBufferResult,
  type CTaintFunctionSummary,
} from "./formal/taint-buffer-verifier.js";
import {
  needsWasmC11Cst,
  verifyCRoutine,
  verifyCRoutineCFG,
  verifyCRoutineUnified,
  type CUnifiedDiagnostic,
  type CUnifiedVerificationOptions,
  type CUnifiedVerificationResult,
  type CVerificationDiagnostic,
  type CVerificationDiagnosticCode,
  type CVerificationOptions,
  type CVerificationResult,
  type NumericInterval,
  type PointerAbstractState,
  type PointerStatus,
} from "./formal/verifier.js";
import { getCLanguageConfiguration, getCMonarchDefinition, getCTextMateGrammar } from "./ide/index.js";
import { canIndexCDocument, indexCDocument } from "./indexing.js";
import { cLanguage } from "./language.js";
import {
  lintC,
  lintCSource,
  type CDiagnostic,
  type CDiagnosticRelatedInformation,
  type CDiagnosticTag,
  type CEmitOptions,
  type CLintOptions,
  type FormalCAnalysisFacts,
} from "./lints/index.js";
import { evaluateCondition, preprocessCSegment, type CPreprocessOptions, type PreprocessedC } from "./preprocessor.js";

export {
  analyzeCOwnershipAndBorrows,
  bindCHeaderToModelica,
  buildCStepFunction,
  canIndexCDocument,
  CAstParser,
  CErrorCode,
  cLanguage,
  compileCProgramToWasmBytecode,
  compileCStep,
  compileCWorkspace,
  createCCfgTransferFunctions,
  CtoCFGLowerer,
  evaluateCondition,
  extractBindCCPrototypes,
  formatCExpr,
  generateModelicaFunction,
  generateModelicaRecord,
  getCLanguageConfiguration,
  getCMonarchDefinition,
  getCTextMateGrammar,
  indexCDocument,
  lintC,
  lintCSource,
  lowerCToDae,
  mapCTypeToModelica,
  needsWasmC11Cst,
  parseCScript,
  preprocessCSegment,
  scrapeCHeader,
  simulateCRoutine,
  simulateCWorkspace,
  tokenizeC,
  verifyCCfgExtended,
  verifyCRoutine,
  verifyCRoutineCFG,
  verifyCRoutineUnified,
  verifyCShape,
  verifyCTaintAndBuffers,
};

export * from "./lsp.js";

export type {
  CCfgEdgeCondition,
  CCfgExtendedOptions,
  CCfgExtendedResult,
  CCfgTransferFunctions,
  CCfgTransferOptions,
  CDaeLoweringResult,
  CDiagnostic,
  CDiagnosticRelatedInformation,
  CDiagnosticTag,
  CEmitOptions,
  CErrorCodeKey,
  CExecutionContext,
  CExpr,
  CFunctionParam,
  CFunctionPrototype,
  CKnownBitsDiagnostic,
  CLintOptions,
  CompiledCComponent,
  CompiledWasmCProgram,
  COwnershipAnalysisResult,
  CParamSpec,
  CPreprocessOptions,
  CPrototypeSpec,
  CShapeDiagnostic,
  CShapeDiagnosticCode,
  CShapeFunctionSummary,
  CShapeVerificationOptions,
  CShapeVerificationResult,
  CSimulationOptions,
  CSimulationResult,
  CStepFunction,
  CStmt,
  CStructDefinition,
  CStructField,
  CSwitchCase,
  CTaintBufferDiagnostic,
  CTaintBufferDiagnosticCode,
  CTaintBufferOptions,
  CTaintBufferResult,
  CTaintFunctionSummary,
  CToken,
  CTypestateCfgDiagnostic,
  CUnifiedDiagnostic,
  CUnifiedVerificationOptions,
  CUnifiedVerificationResult,
  CVerificationDiagnostic,
  CVerificationDiagnosticCode,
  CVerificationOptions,
  CVerificationResult,
  CWorkspaceFile,
  FormalCAnalysisFacts,
  NumericInterval,
  PointerAbstractState,
  PointerStatus,
  PreprocessedC,
  ScrapedCHeader,
  SyntaxNode,
  TreeSitterParser,
};

let cachedParser: TreeSitterParser | null = null;

/**
 * Initializes or retrieves the singleton WebAssembly GLR parser for C.
 */
export async function getCParser(wasmUrlOrBytes?: Uint8Array | ArrayBuffer | string): Promise<TreeSitterParser> {
  if (cachedParser) return cachedParser;

  if (!wasmUrlOrBytes) {
    cachedParser = getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
    return cachedParser;
  }

  const { parser } = await createWasmParser(wasmUrlOrBytes);
  cachedParser = parser;
  return parser;
}

/**
 * Parses C source code into a CST root node using the WebAssembly GLR parser.
 */
export async function parseC(source: string): Promise<SyntaxNode | null> {
  const parser = await getCParser();
  const tree = parser.parse(source);
  return tree?.rootNode ?? null;
}

export * from "./formal/acsl-contract-verifier.js";
export * from "./formal/compile-commands.js";
export * from "./formal/cst-to-cfg-lowerer.js";
export * from "./formal/embedded-concurrency-verifier.js";
export * from "./formal/misra-compliance.js";
export * from "./formal/misra-essential-types.js";
export * from "./formal/misra-semantic-checks.js";
export * from "./formal/summary-exporter.js";
export * from "./formal/workspace-verifier.js";
export * from "./lints/workspace.js";
export * from "./lsp-actions.js";
export * from "./stdlib/index.js";
