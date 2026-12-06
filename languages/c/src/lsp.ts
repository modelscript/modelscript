// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/c — Language Server Protocol (LSP) Service Integration.
 *
 * Provides diagnostic validation, document symbol hierarchy extraction,
 * contextual hover assistance, and intelligent code completions for C source & headers.
 */

import { collectWasmSyntaxErrors, getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  computeSourceFingerprint,
  getSharedVerificationProofCache,
  type AiCegarRefinerOptions,
  type FloatPrecision,
} from "@modelscript/formal";
import { createWasmParserSync, type SyntaxNode } from "../src-gen/bindings.js";
import { parseCScript, type CStmt } from "./ast.js";
import { scrapeCHeader } from "./bridge/header-scraper.js";
import { verifyAcslContracts } from "./formal/acsl-contract-verifier.js";
import { analyzeCOwnershipAndBorrows, type CCfgExtendedResult } from "./formal/c-cfg-lowerer.js";
import { verifyMisraPreprocessor } from "./formal/cst-to-cfg-lowerer.js";
import { verifyControlLoopStability, verifyEmbeddedConcurrency } from "./formal/embedded-concurrency-verifier.js";
import { buildMisraComplianceReport, type MisraInputDiagnostic } from "./formal/misra-compliance.js";
import { checkMisraEssentialTypes } from "./formal/misra-essential-types.js";
import { verifyMisraSemanticRules } from "./formal/misra-semantic-checks.js";
import { verifyCRoutineUnified, type CUnifiedVerificationResult, type CVerificationResult } from "./formal/verifier.js";
import { lintCSource, type CDiagnostic, type CLintOptions, type FormalCAnalysisFacts } from "./lints/rules.js";
import {
  getStdCHeaderDeclarations,
  getStdCHeaderDescription,
  getStdCHeaderProfile,
  getStdCHeaderSymbols,
  getStdCHeaderUri,
  isStdCHeader,
  listStdCHeaders,
  type CStdHeaderDeclaration,
} from "./stdlib/index.js";

/**
 * Replaces C preprocessor directive lines (`#include`, `#define`, etc.) with spaces
 * of identical length so the WASM GLR parser preserves exact line and column offsets.
 */
function blankPreprocessorDirectives(source: string): string {
  return source.replace(/^([ \t]*#[^\r\n]*)/gm, (m) => " ".repeat(m.length));
}

function tryParseCWasm(source: string, cstTree?: { rootNode?: unknown } | null): SyntaxNode | null {
  if (cstTree?.rootNode) {
    return cstTree.rootNode as SyntaxNode;
  }
  try {
    const parser = getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
    const tree = parser.parse(blankPreprocessorDirectives(source));
    return (tree?.rootNode as SyntaxNode | undefined) ?? null;
  } catch {
    return null;
  }
}

function nodeToRange(node: SyntaxNode): LspRange {
  return {
    start: { line: node.startPosition.row, character: node.startPosition.column },
    end: { line: node.endPosition.row, character: node.endPosition.column },
  };
}

function unwrapDeclaratorName(declNode: SyntaxNode | null): { name: string; node: SyntaxNode | null } {
  if (!declNode) return { name: "", node: null };
  if (declNode.type === "IDENTIFIER") {
    return { name: declNode.text.trim(), node: declNode };
  }
  const direct = declNode.childForFieldName("name");
  if (direct) return { name: direct.text.trim(), node: direct };
  for (const child of declNode.namedChildren) {
    if (
      child.type === "VariableDeclarator" ||
      child.type === "ArrayDeclarator" ||
      child.type === "FunctionDeclarator" ||
      child.type === "FunctionPointerDeclarator" ||
      child.type === "StructDeclarator" ||
      child.type === "Declarator" ||
      child.type === "IDENTIFIER"
    ) {
      const found = unwrapDeclaratorName(child);
      if (found.name) return found;
    }
  }
  return { name: declNode.text.replace(/^\*+/, "").trim(), node: declNode };
}

function extractStructFieldsFromCst(structSpec: SyntaxNode): LspDocumentSymbol[] {
  const fields: LspDocumentSymbol[] = [];
  const body =
    structSpec.childForFieldName("body") ??
    structSpec.namedChildren.find((c) => c.type === "StructDeclarationList") ??
    null;
  if (!body) return fields;

  for (const fieldDecl of body.namedChildren) {
    if (fieldDecl.type !== "StructFieldDeclaration") continue;
    const typeNode = fieldDecl.childForFieldName("type") ?? fieldDecl.namedChildren[0] ?? null;
    const typeName = typeNode?.text.trim() ?? "";
    const declList =
      fieldDecl.childForFieldName("declarators") ??
      fieldDecl.namedChildren.find((c) => c.type === "StructDeclaratorList") ??
      null;
    const declarators = declList ? declList.namedChildren : [];
    for (const decl of declarators) {
      const { name: fieldName, node: nameNode } = unwrapDeclaratorName(decl);
      if (!fieldName) continue;
      fields.push({
        name: fieldName,
        detail: typeName,
        kind: LspSymbolKind.Field,
        range: nodeToRange(fieldDecl),
        selectionRange: nodeToRange(nameNode ?? decl),
      });
    }
  }
  return fields;
}

function extractCSymbolsFromCst(root: SyntaxNode): LspDocumentSymbol[] {
  const symbols: LspDocumentSymbol[] = [];
  const seenStructs = new Set<number>();

  for (const child of root.namedChildren) {
    if (child.type === "Declaration") {
      const storage = child.childForFieldName("storage");
      const isTypedef =
        storage?.text.trim() === "typedef" ||
        child.namedChildren.some((c) => c.type === "StorageClassSpecifier" && c.text.trim() === "typedef");
      const typeSpec =
        child.childForFieldName("type") ?? child.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
      const structSpec =
        typeSpec?.type === "StructSpecifier"
          ? typeSpec
          : (typeSpec?.namedChildren.find((c) => c.type === "StructSpecifier") ?? null);

      if (structSpec && !seenStructs.has(structSpec.id)) {
        const body =
          structSpec.childForFieldName("body") ??
          structSpec.namedChildren.find((c) => c.type === "StructDeclarationList") ??
          null;
        if (body) {
          seenStructs.add(structSpec.id);
          const nameNode = structSpec.childForFieldName("name");
          const structName = nameNode?.text.trim() ?? "";
          let alias: string | undefined;
          if (isTypedef) {
            const initList =
              child.childForFieldName("declarators") ??
              child.namedChildren.find((c) => c.type === "InitDeclaratorList") ??
              null;
            const firstInit = initList?.namedChildren[0] ?? null;
            const decl = firstInit?.childForFieldName("declarator") ?? firstInit?.namedChildren[0] ?? null;
            const { name } = unwrapDeclaratorName(decl);
            if (name) alias = name;
          }

          const fields = extractStructFieldsFromCst(structSpec);
          const displayName = structName
            ? alias
              ? `struct ${structName} (${alias})`
              : `struct ${structName}`
            : alias
              ? `struct ${alias}`
              : "struct (anonymous)";

          symbols.push({
            name: displayName,
            detail: isTypedef ? `typedef struct ${structName || alias || ""}`.trim() : `struct ${structName}`.trim(),
            kind: LspSymbolKind.Struct,
            range: nodeToRange(child),
            selectionRange: nodeToRange(nameNode ?? structSpec),
            children: fields,
          });
        }
      }
    } else if (child.type === "FunctionDefinition") {
      const returnType = child.childForFieldName("returnType")?.text.trim() ?? "void";
      const decl =
        child.childForFieldName("declarator") ??
        child.namedChildren.find((c) => c.type === "FunctionDeclarator") ??
        null;
      const nameNode = decl?.childForFieldName("name") ?? null;
      const fnName = nameNode?.text.trim() ?? "";
      if (!fnName) continue;
      const paramsNode =
        decl?.childForFieldName("parameters") ?? decl?.namedChildren.find((c) => c.type === "ParameterList") ?? null;
      const params = paramsNode?.text.trim() ?? "";

      symbols.push({
        name: `${fnName}(${params})`,
        detail: `${returnType} ${fnName}`,
        kind: LspSymbolKind.Function,
        range: nodeToRange(child),
        selectionRange: nodeToRange(nameNode ?? decl ?? child),
      });
    }
  }

  return symbols;
}

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4; // 1: Error, 2: Warning, 3: Info, 4: Hint
  code: string | number;
  source: string;
  message: string;
  tags?: (1 | 2)[] | undefined;
  relatedInformation?: Array<{ location: LspLocation; message: string }> | undefined;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export type CValidateOptions = CLintOptions & {
  misra?: boolean | undefined;
  acsl?: boolean | undefined;
  ownership?: boolean | undefined;
  controlLoop?: boolean | undefined;
  floatPrecision?: FloatPrecision | undefined;
  floatErrorTolerance?: number | undefined;
  floatRelErrorTolerance?: number | undefined;
  checkFloatPrecision?: boolean | undefined;
  checkFloatNanInf?: boolean | undefined;
  aiCegar?: boolean | AiCegarRefinerOptions | undefined;
  shape?: boolean | undefined;
  taint?: boolean | undefined;
  typestate?: boolean | undefined;
  knownBits?: boolean | undefined;
  useProofCache?: boolean | undefined;
};

const LSP_PROOF_LRU_MAX = 128;
const lspValidationLru = new Map<string, LspDiagnostic[]>();

function buildLspCacheSalt(options: CValidateOptions): string {
  return JSON.stringify({
    declaredBounds: options.declaredBounds ?? null,
    includedStdHeaders: options.includedStdHeaders ? Array.from(options.includedStdHeaders) : null,
    freestanding: options.freestanding ?? false,
    misra: options.misra ?? false,
    acsl: options.acsl ?? null,
    ownership: options.ownership !== false,
    controlLoop: options.controlLoop ?? false,
    floatPrecision: options.floatPrecision ?? null,
    floatErrorTolerance: options.floatErrorTolerance ?? null,
    floatRelErrorTolerance: options.floatRelErrorTolerance ?? null,
    checkFloatPrecision: options.checkFloatPrecision ?? false,
    checkFloatNanInf: options.checkFloatNanInf ?? false,
    aiCegar: options.aiCegar ?? false,
    shape: options.shape !== false,
    taint: options.taint !== false,
    typestate: options.typestate !== false,
    knownBits: options.knownBits !== false,
  });
}

function cloneLspDiagnostics(diags: readonly LspDiagnostic[]): LspDiagnostic[] {
  return diags.map((d) => ({
    ...d,
    range: {
      start: { ...d.range.start },
      end: { ...d.range.end },
    },
    ...(d.tags ? { tags: [...d.tags] } : {}),
    ...(d.relatedInformation
      ? {
          relatedInformation: d.relatedInformation.map((r) => ({
            ...r,
            location: {
              ...r.location,
              range: {
                start: { ...r.location.range.start },
                end: { ...r.location.range.end },
              },
            },
          })),
        }
      : {}),
  }));
}

/**
 * Validates C source code returning LSP diagnostics.
 */
export function validateC(
  source: string,
  options: CValidateOptions = {},
  cstTree?: { rootNode?: unknown } | null,
): LspDiagnostic[] {
  const canUseLspCache =
    !cstTree &&
    options.useProofCache !== false &&
    !options.formalFacts &&
    !options.externalTypes &&
    !options.externalFunctions &&
    !options.externalGlobals &&
    !options.externalMacros &&
    !options.externalFuncMacros;

  let lspFingerprint: string | undefined;
  const proofCache = canUseLspCache ? getSharedVerificationProofCache() : undefined;

  if (canUseLspCache && proofCache) {
    lspFingerprint = computeSourceFingerprint(source, buildLspCacheSalt(options));
    const cachedDiags = lspValidationLru.get(lspFingerprint);
    if (cachedDiags && proofCache.has(lspFingerprint, "c-lsp")) {
      proofCache.getOrCompute(lspFingerprint, "c-lsp", () => ({
        status: cachedDiags.some((d) => d.severity === 1) ? "FALSIFIED" : "CERTIFIED_SAFE",
        invariantOrCertificate: `c-lsp:${cachedDiags.length}-diags`,
        domain: "formal_proof",
      }));
      lspValidationLru.delete(lspFingerprint);
      lspValidationLru.set(lspFingerprint, cachedDiags);
      return cloneLspDiagnostics(cachedDiags);
    }
  }

  const diags: LspDiagnostic[] = [];

  const lines = source.split(/\r?\n/);

  // 0. Run unified formal verification pass so converged intervals and unreachable lines feed lint suppression
  let unifiedRes: CUnifiedVerificationResult | undefined;
  let verifyRes: CVerificationResult | undefined;
  let cfgExtRes: CCfgExtendedResult | undefined;
  try {
    unifiedRes = verifyCRoutineUnified(source, {
      arraySizes: options.declaredBounds,
      ...(options.acsl === true ? { acsl: true } : {}),
      ...(options.floatPrecision !== undefined ? { floatPrecision: options.floatPrecision } : {}),
      ...(options.floatErrorTolerance !== undefined ? { floatErrorTolerance: options.floatErrorTolerance } : {}),
      ...(options.floatRelErrorTolerance !== undefined
        ? { floatRelErrorTolerance: options.floatRelErrorTolerance }
        : {}),
      ...(options.checkFloatPrecision !== undefined ? { checkFloatPrecision: options.checkFloatPrecision } : {}),
      ...(options.checkFloatNanInf !== undefined ? { checkFloatNanInf: options.checkFloatNanInf } : {}),
      ...(options.aiCegar !== undefined ? { aiCegar: options.aiCegar } : {}),
      shape: options.shape,
      taint: options.taint,
      typestate: options.typestate,
      knownBits: options.knownBits,
      useProofCache: options.useProofCache,
    });
    verifyRes = unifiedRes.routineResult;
    cfgExtRes = unifiedRes.cfgExtended;
  } catch {
    // Formal verifier is best-effort on incomplete/malformed LSP buffers
  }

  const mergedIntervals = new Map<string, { min: number; max: number }>();
  if (unifiedRes) {
    for (const [k, iv] of unifiedRes.intervals) {
      mergedIntervals.set(k, iv);
    }
  }
  if (options.formalFacts?.intervals) {
    for (const [k, iv] of options.formalFacts.intervals) {
      mergedIntervals.set(k, iv);
    }
  }

  const mergedUnreachable = new Set<number>([
    ...(unifiedRes?.unreachableLines ?? []),
    ...(options.formalFacts?.unreachableLines ?? []),
  ]);

  const mergedFormalFacts: FormalCAnalysisFacts = {
    intervals: mergedIntervals,
    unreachableLines: mergedUnreachable,
    ...(options.formalFacts?.intervalsByLine
      ? { intervalsByLine: options.formalFacts.intervalsByLine }
      : cfgExtRes?.intervalsByLine
        ? { intervalsByLine: cfgExtRes.intervalsByLine }
        : {}),
  };

  // 1. Run static lint rules with AI-guided formal facts
  const rawLints: CDiagnostic[] = lintCSource(source, {
    ...options,
    formalFacts: mergedFormalFacts,
  });
  for (const lint of rawLints) {
    const lineNum = Math.min(Math.max(0, (lint.line ?? 1) - 1), Math.max(0, lines.length - 1));
    const lineText = lines[lineNum] ?? "";
    let colNum = Math.max(0, Math.min((lint.col ?? 1) - 1, lineText.length));
    if (lint.endLine === undefined || lint.endCol === undefined) {
      while (colNum < lineText.length && (lineText[colNum] === " " || lineText[colNum] === "\t")) {
        colNum++;
      }
    }
    const endLineNum =
      lint.endLine !== undefined
        ? Math.min(Math.max(lineNum, lint.endLine - 1), Math.max(0, lines.length - 1))
        : lineNum;
    const endLineText = lines[endLineNum] ?? "";
    let endCol: number;
    if (lint.endCol !== undefined) {
      endCol = Math.min(Math.max(endLineNum === lineNum ? colNum + 1 : 0, lint.endCol - 1), endLineText.length);
    } else {
      const tok = lineText.slice(colNum).match(/^[A-Za-z_][A-Za-z0-9_]*|^[0-9]+(?:\.[0-9]+)?|^[^\s;(){},]+/);
      endCol = Math.min(lineText.length, colNum + (tok ? tok[0].length : 1));
    }
    let sev: 1 | 2 | 3 | 4 = 1;
    if (lint.severity === "warning") sev = 2;
    else if (lint.severity === "info") sev = 3;
    else if (lint.severity === "hint") sev = 4;

    const tags = lint.tags
      ?.map((t) => (t === "unnecessary" ? 1 : t === "deprecated" ? 2 : undefined))
      .filter((t): t is 1 | 2 => t !== undefined);
    const relatedInformation = lint.relatedInformation
      ?.filter((rel) => rel.line !== undefined)
      .map((rel) => {
        const rLine = Math.min(Math.max(0, (rel.line ?? 1) - 1), Math.max(0, lines.length - 1));
        const rCol = Math.max(0, (rel.col ?? 1) - 1);
        const rEndLine = Math.min(Math.max(rLine, (rel.endLine ?? rel.line ?? 1) - 1), Math.max(0, lines.length - 1));
        const rEndCol = Math.max(rEndLine === rLine ? rCol + 1 : 0, (rel.endCol ?? rel.col ?? 1) - 1);
        return {
          location: {
            uri: rel.uri ?? "",
            range: {
              start: { line: rLine, character: rCol },
              end: { line: rEndLine, character: rEndCol },
            },
          },
          message: rel.message,
        };
      });

    diags.push({
      range: {
        start: { line: lineNum, character: colNum },
        end: { line: endLineNum, character: endCol },
      },
      severity: sev,
      code: `M${lint.code}`,
      source: "c-linter",
      message: lint.message,
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(relatedInformation && relatedInformation.length > 0 ? { relatedInformation } : {}),
    });
  }

  // 1b. Surface formal memory/pointer/overflow/float/CEGAR diagnostics from verifyCRoutine
  if (verifyRes) {
    const surfacedCodes = new Set([
      "C_VERIFY_DIV_BY_ZERO",
      "C_VERIFY_MATH_DOMAIN",
      "C_VERIFY_ARRAY_OUT_OF_BOUNDS",
      "C_VERIFY_NULL_DEREF",
      "C_VERIFY_UNINIT_PTR_DEREF",
      "C_VERIFY_USE_AFTER_FREE",
      "C_VERIFY_DOUBLE_FREE",
      "C_VERIFY_STACK_ESCAPE",
      "C_VERIFY_INT_OVERFLOW",
      "C_VERIFY_SHIFT_UB",
      "C_VERIFY_PTR_OOB",
      "C_VERIFY_FLOAT_PRECISION",
      "C_VERIFY_NAN_INF",
    ]);
    if (options.acsl === true) {
      surfacedCodes.add("ACSL_PARSE_ERROR");
      surfacedCodes.add("ACSL_ASSIGNS_VIOLATION");
      surfacedCodes.add("ACSL_ENSURES_VIOLATION");
      surfacedCodes.add("ACSL_LOOP_INVARIANT_VIOLATION");
      surfacedCodes.add("ACSL_TERMINATION_VIOLATION");
    }
    for (const vDiag of verifyRes.diagnostics) {
      if (!surfacedCodes.has(vDiag.code)) continue;
      const lineNum = Math.min(Math.max(0, (vDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
      // Avoid duplicating M8402 / M8403 / M8407 on the exact same line
      if (
        vDiag.code === "C_VERIFY_DIV_BY_ZERO" &&
        diags.some((d) => d.code === "M8402" && d.range.start.line === lineNum)
      ) {
        continue;
      }
      if (
        vDiag.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS" &&
        diags.some((d) => d.code === "M8403" && d.range.start.line === lineNum)
      ) {
        continue;
      }
      if (
        vDiag.code === "C_VERIFY_NULL_DEREF" &&
        diags.some((d) => d.code === "M8407" && d.range.start.line === lineNum)
      ) {
        continue;
      }
      const lineText = lines[lineNum] ?? "";
      const colNum = Math.max(0, Math.min((vDiag.col ?? 1) - 1, lineText.length));
      const endCol = Math.min(lineText.length, Math.max(colNum + 1, lineText.length));
      const diagRange = {
        start: { line: lineNum, character: colNum },
        end: { line: lineNum, character: endCol },
      };
      const relatedInformation =
        vDiag.counterexample && vDiag.counterexample.length > 0
          ? vDiag.counterexample.map((step) => ({
              location: { uri: "", range: diagRange },
              message: `Counterexample step ${step.step} (${step.predicate}): ${JSON.stringify(step.state)}${step.note ? ` — ${step.note}` : ""}`,
            }))
          : undefined;
      diags.push({
        range: diagRange,
        severity: vDiag.severity === "error" ? 1 : 2,
        code: vDiag.code,
        source: vDiag.code.startsWith("ACSL_") ? "c-acsl" : "c-verifier",
        message: vDiag.message,
        ...(relatedInformation ? { relatedInformation } : {}),
      });
    }
  }

  // 1b-ext. Surface TypestateDomain & KnownBitsDomain diagnostics from verifyCCfgExtended
  if (cfgExtRes) {
    if (options.typestate !== false) {
      for (const tsDiag of cfgExtRes.typestateViolations) {
        const lineNum = Math.min(Math.max(0, (tsDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
        const lineText = lines[lineNum] ?? "";
        const colNum = Math.max(0, Math.min((tsDiag.col ?? 1) - 1, lineText.length));
        const endCol = Math.min(lineText.length, Math.max(colNum + 1, lineText.length));
        diags.push({
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: endCol },
          },
          severity: tsDiag.severity === "error" ? 1 : 2,
          code: tsDiag.code,
          source: "c-typestate",
          message: tsDiag.message,
        });
      }
    }
    if (options.knownBits !== false) {
      for (const kbDiag of cfgExtRes.knownBitsDiagnostics) {
        const lineNum = Math.min(Math.max(0, (kbDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
        const lineText = lines[lineNum] ?? "";
        const colNum = Math.max(0, Math.min((kbDiag.col ?? 1) - 1, lineText.length));
        const endCol = Math.min(lineText.length, Math.max(colNum + 1, lineText.length));
        diags.push({
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: endCol },
          },
          severity: kbDiag.severity === "error" ? 1 : 2,
          code: kbDiag.code,
          source: "c-known-bits",
          message: kbDiag.message,
        });
      }
    }
  }

  // 1b-shape. Surface separation-logic ShapeDomain diagnostics from unified pass
  if (options.shape !== false && unifiedRes) {
    for (const sDiag of unifiedRes.shapeDiagnostics) {
      const lineNum = Math.min(Math.max(0, (sDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
      const lineText = lines[lineNum] ?? "";
      const colNum = Math.max(0, Math.min((sDiag.col ?? 1) - 1, lineText.length));
      const endCol = Math.min(lineText.length, Math.max(colNum + 1, lineText.length));
      diags.push({
        range: {
          start: { line: lineNum, character: colNum },
          end: { line: lineNum, character: endCol },
        },
        severity: sDiag.severity === "error" ? 1 : 2,
        code: sDiag.code,
        source: "c-shape",
        message: sDiag.message,
      });
    }
  }

  // 1b-taint. Surface TaintDomain & symbolic buffer/NUL-termination diagnostics from unified pass
  if (options.taint !== false && unifiedRes) {
    for (const tDiag of unifiedRes.taintDiagnostics) {
      const lineNum = Math.min(Math.max(0, (tDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
      const lineText = lines[lineNum] ?? "";
      const colNum = Math.max(0, Math.min((tDiag.col ?? 1) - 1, lineText.length));
      const endCol = Math.min(lineText.length, Math.max(colNum + 1, lineText.length));
      diags.push({
        range: {
          start: { line: lineNum, character: colNum },
          end: { line: lineNum, character: endCol },
        },
        severity: tDiag.severity === "error" ? 1 : 2,
        code: tDiag.code,
        source: "c-taint",
        message: tDiag.message,
      });
    }
  }

  // 1c. Optional MISRA C:2012/2023 semantic, preprocessor, and concurrency diagnostics (with deviation permits)
  if (options.misra) {
    try {
      const misraInputs: MisraInputDiagnostic[] = [];
      const semRep = verifyMisraSemanticRules(source);
      for (const sd of semRep.diagnostics) {
        misraInputs.push({
          code: sd.code,
          severity: sd.severity === "error" ? "error" : "warning",
          line: sd.line,
          message: sd.message,
        });
      }
      const ppDiags = verifyMisraPreprocessor(source);
      for (const pd of ppDiags) {
        misraInputs.push({
          code: pd.code,
          severity: pd.severity,
          line: pd.line,
          message: pd.message,
        });
      }
      const concRep = verifyEmbeddedConcurrency(source);
      for (const cd of concRep.diagnostics) {
        misraInputs.push({
          code: cd.code,
          severity: cd.severity === "error" ? "error" : "warning",
          line: cd.line,
          message: cd.message,
        });
      }
      const essDiags = checkMisraEssentialTypes(source);
      for (const ed of essDiags) {
        misraInputs.push({
          code: ed.code,
          severity: ed.severity === "error" ? "error" : "warning",
          line: ed.line,
          col: ed.col,
          message: ed.message,
        });
      }

      const complianceReport = buildMisraComplianceReport(source, misraInputs);
      for (const finding of complianceReport.activeFindings) {
        const lineNum = Math.min(Math.max(0, (finding.line ?? 1) - 1), Math.max(0, lines.length - 1));
        const lineText = lines[lineNum] ?? "";
        diags.push({
          range: {
            start: { line: lineNum, character: 0 },
            end: { line: lineNum, character: Math.max(1, lineText.length) },
          },
          severity: finding.severity === "error" ? 1 : 2,
          code: finding.code,
          source: "c-misra",
          message: finding.message,
        });
      }
    } catch {
      // MISRA verifier is best-effort on incomplete/malformed LSP buffers
    }
  }

  // 1d. Ownership, borrow & aliasing diagnostics (default: enabled)
  if (options.ownership !== false) {
    try {
      const preservedLines = blankPreprocessorDirectives(source);
      const stmts = parseCScript(preservedLines);
      const funcs = stmts.filter((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func");
      const ownershipResults =
        funcs.length > 0
          ? funcs.map((fn) => analyzeCOwnershipAndBorrows([fn], fn.name))
          : stmts.length > 0
            ? [analyzeCOwnershipAndBorrows(stmts)]
            : [];

      for (const res of ownershipResults) {
        for (const v of res.violations) {
          const lineNum = Math.min(Math.max(0, (v.line ?? 1) - 1), Math.max(0, lines.length - 1));
          const lineText = lines[lineNum] ?? "";
          if (diags.some((d) => d.range.start.line === lineNum && d.code === v.code && d.message === v.message)) {
            continue;
          }
          const trimmedStart = lineText.search(/\S/);
          const startChar = trimmedStart >= 0 ? trimmedStart : 0;
          diags.push({
            range: {
              start: { line: lineNum, character: startChar },
              end: { line: lineNum, character: Math.max(startChar + 1, lineText.length) },
            },
            severity: v.severity === "error" ? 1 : 2,
            code: v.code,
            source: "c-ownership",
            message: v.message,
          });
        }
      }
    } catch {
      // Ownership analyzer is best-effort on incomplete/malformed LSP buffers
    }
  }

  // 1e. Inline ACSL contract & termination diagnostics
  if (options.acsl !== false && (options.acsl === true || /\/\*@|\/\/@/.test(source))) {
    try {
      const acslRes = verifyAcslContracts(source, "c");
      for (const aDiag of acslRes.diagnostics) {
        const lineNum = Math.min(Math.max(0, (aDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
        if (diags.some((d) => d.range.start.line === lineNum && d.code === aDiag.code && d.message === aDiag.message)) {
          continue;
        }
        const lineText = lines[lineNum] ?? "";
        const colNum = Math.max(0, Math.min((aDiag.col ?? 1) - 1, lineText.length));
        diags.push({
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: Math.max(colNum + 1, lineText.length) },
          },
          severity: aDiag.severity === "error" ? 1 : 2,
          code: aDiag.code,
          source: "c-acsl",
          message: aDiag.message,
        });
      }
    } catch {
      // ACSL verifier is best-effort on incomplete/malformed LSP buffers
    }
  }

  // 1f. Opt-in control-loop numerical stability diagnostics (CONTROL_LOOP_*)
  if (options.controlLoop === true) {
    try {
      const clRes = verifyControlLoopStability(source);
      for (const clDiag of clRes.diagnostics) {
        const lineNum = Math.min(Math.max(0, (clDiag.line ?? 1) - 1), Math.max(0, lines.length - 1));
        const lineText = lines[lineNum] ?? "";
        const colNum = Math.max(0, Math.min((clDiag.col ?? 1) - 1, lineText.length));
        diags.push({
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: Math.max(colNum + 1, lineText.length) },
          },
          severity: clDiag.severity === "error" ? 1 : 2,
          code: clDiag.code,
          source: "c-control-loop",
          message: clDiag.message,
        });
      }
    } catch {
      // Control-loop stability verifier is best-effort on incomplete/malformed LSP buffers
    }
  }

  const storeLspCache = (finalDiags: LspDiagnostic[]): LspDiagnostic[] => {
    if (canUseLspCache && proofCache && lspFingerprint) {
      const snapshot = cloneLspDiagnostics(finalDiags);
      proofCache.getOrCompute(lspFingerprint, "c-lsp", () => ({
        status: snapshot.some((d) => d.severity === 1) ? "FALSIFIED" : "CERTIFIED_SAFE",
        invariantOrCertificate: `c-lsp:${snapshot.length}-diags`,
        domain: "formal_proof",
        identifier: `c-lsp::${lspFingerprint.slice(0, 12)}`,
      }));
      if (lspValidationLru.size >= LSP_PROOF_LRU_MAX) {
        const oldestKey = lspValidationLru.keys().next().value;
        if (oldestKey !== undefined) lspValidationLru.delete(oldestKey);
      }
      lspValidationLru.set(lspFingerprint, snapshot);
    }
    return finalDiags;
  };

  // 2. Structural syntax check via WASM GLR CST (deduplicated against M8400 from lintCSource)
  if (diags.some((d) => d.code === "M8400")) {
    return storeLspCache(diags);
  }
  const root = tryParseCWasm(source, cstTree);
  if (root) {
    const syntaxErrors = collectWasmSyntaxErrors(root);
    for (const err of syntaxErrors) {
      diags.push({
        range: {
          start: { line: Math.max(0, err.startLine - 1), character: Math.max(0, err.startColumn - 1) },
          end: { line: Math.max(0, err.endLine - 1), character: Math.max(0, err.endColumn - 1) },
        },
        severity: 1,
        code: "M8400",
        source: "c-parser",
        message: err.message,
      });
    }
    if (syntaxErrors.length === 0 && root.hasError) {
      const ep = root.endPosition ?? { row: Math.max(0, lines.length - 1), column: 0 };
      diags.push({
        range: {
          start: { line: Math.max(0, ep.row), character: Math.max(0, ep.column - 1) },
          end: { line: Math.max(0, ep.row), character: Math.max(1, ep.column) },
        },
        severity: 1,
        code: "M8400",
        source: "c-parser",
        message: "Syntax error: incomplete or invalid C construct.",
      });
    }
    return storeLspCache(diags);
  }

  // Fallback balanced-delimiter check when WASM parser is unavailable
  let braceCount = 0;
  let parenCount = 0;
  let bracketCount = 0;
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l]!;
    const stripped = line.replace(/\/\/.*/, "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
    for (let c = 0; c < stripped.length; c++) {
      const ch = stripped[c];
      if (ch === "{") braceCount++;
      else if (ch === "}") braceCount--;
      else if (ch === "(") parenCount++;
      else if (ch === ")") parenCount--;
      else if (ch === "[") bracketCount++;
      else if (ch === "]") bracketCount--;

      if (braceCount < 0 || parenCount < 0 || bracketCount < 0) {
        diags.push({
          range: {
            start: { line: l, character: c },
            end: { line: l, character: c + 1 },
          },
          severity: 1,
          code: "M8400",
          source: "c-parser",
          message: `Unmatched closing '${ch}' at line ${l + 1}:${c + 1}.`,
        });
        braceCount = Math.max(0, braceCount);
        parenCount = Math.max(0, parenCount);
        bracketCount = Math.max(0, bracketCount);
      }
    }
  }

  if (braceCount > 0) {
    diags.push({
      range: { start: { line: lines.length - 1, character: 0 }, end: { line: lines.length - 1, character: 1 } },
      severity: 1,
      code: "M8400",
      source: "c-parser",
      message: `Unclosed '{' (missing ${braceCount} closing brace(s)).`,
    });
  }

  return storeLspCache(diags);
}

/**
 * Extracts hierarchical document symbols (functions, structs, fields, global declarations).
 */
export function getCDocumentSymbols(source: string, cstTree?: { rootNode?: unknown } | null): LspDocumentSymbol[] {
  const root = tryParseCWasm(source, cstTree);
  if (root) {
    const cstSymbols = extractCSymbolsFromCst(root);
    if (cstSymbols.length > 0 || !root.hasError) {
      return cstSymbols;
    }
  }

  // Fallback when WASM parser is unavailable or failed to recover symbols
  const symbols: LspDocumentSymbol[] = [];

  const structRegex = /(?:typedef\s+)?struct\s+([A-Za-z0-9_]+)\s*\{([^}]*)\}\s*([A-Za-z0-9_]+)?\s*;/g;
  let sMatch: RegExpExecArray | null;
  while ((sMatch = structRegex.exec(source)) !== null) {
    const structName = sMatch[1]!;
    const body = sMatch[2]!;
    const alias = sMatch[3];
    const lineIdx = source.slice(0, sMatch.index).split("\n").length - 1;
    const range: LspRange = {
      start: { line: lineIdx, character: 0 },
      end: { line: lineIdx, character: structName.length },
    };

    const fields: LspDocumentSymbol[] = [];
    const fieldLines = body.split(";");
    for (const f of fieldLines) {
      const trimmed = f.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2) {
        const fieldName = parts[parts.length - 1]!.replace(/^\*+/, "");
        const typeName = parts.slice(0, -1).join(" ").trim();
        fields.push({
          name: fieldName,
          detail: typeName,
          kind: LspSymbolKind.Field,
          range,
          selectionRange: range,
        });
      }
    }

    symbols.push({
      name: alias ? `struct ${structName} (${alias})` : `struct ${structName}`,
      detail: `typedef struct ${structName}`,
      kind: LspSymbolKind.Struct,
      range,
      selectionRange: range,
      children: fields,
    });
  }

  const fnRegex = /\b([a-zA-Z_]\w*(?:\s*\*+)?)\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = fnRegex.exec(source)) !== null) {
    const returnType = match[1]?.trim() ?? "void";
    const fnName = match[2]?.trim() ?? "";
    const params = match[3]?.trim() ?? "";

    if (["if", "while", "for", "switch"].includes(fnName)) continue;
    if (symbols.some((s) => s.name.startsWith(fnName))) continue;

    const lineIdx = source.slice(0, match.index).split("\n").length - 1;
    const range: LspRange = {
      start: { line: lineIdx, character: 0 },
      end: { line: lineIdx, character: fnName.length },
    };

    symbols.push({
      name: `${fnName}(${params})`,
      detail: `${returnType} ${fnName}`,
      kind: LspSymbolKind.Function,
      range,
      selectionRange: range,
    });
  }

  return symbols;
}

const C_KEYWORDS_HOVER: Record<string, string> = {
  int: "`int` — Signed standard integer type (at least 16 bits, typically 32 bits).",
  double: "`double` — IEEE 754 double precision floating point number (64 bits).",
  float: "`float` — IEEE 754 single precision floating point number (32 bits).",
  void: "`void` — Empty or incomplete type / function returning no value.",
  char: "`char` — 8-bit character integer type.",
  struct: "`struct` — Aggregate data structure definition.",
  typedef: "`typedef` — Type alias declaration.",
  static: "`static` — Internal linkage or persistent storage duration.",
  const: "`const` — Read-only type qualifier.",
  extern: "`extern` — External linkage declaration.",
  return: "`return` — Returns execution and an optional value from a function.",
  sizeof: "`sizeof` — Compile-time byte size operator.",
};

function collectIncludedStdHeaders(source: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const addHeader = (h: string) => {
    if (seen.has(h) || !isStdCHeader(h)) return;
    seen.add(h);
    result.push(h);
    const syms = getStdCHeaderSymbols(h);
    if (syms?.includedStdHeaders) {
      for (const dep of syms.includedStdHeaders) {
        addHeader(dep);
      }
    }
  };
  for (const line of source.split(/\r?\n/)) {
    const m = /^\s*#\s*include\s*<([^>]+)>/.exec(line);
    if (m) addHeader(m[1]!.trim());
  }
  return result;
}

function findStdHeaderAtPosition(source: string, pos: LspPosition): { header: string; range: LspRange } | undefined {
  const lines = source.split(/\r?\n/);
  const line = lines[pos.line];
  if (!line) return undefined;
  const m = /^(\s*#\s*include\s*<)([^>]+)(>)/.exec(line);
  if (!m) return undefined;
  const header = m[2]!.trim();
  if (!isStdCHeader(header)) return undefined;
  const startChar = m[1]!.length;
  const endChar = startChar + m[2]!.length;
  return {
    header,
    range: {
      start: { line: pos.line, character: startChar },
      end: { line: pos.line, character: endChar },
    },
  };
}

function extractWordAtPosition(source: string, pos: LspPosition): string {
  const lines = source.split(/\r?\n/);
  if (pos.line >= lines.length) return "";
  const line = lines[pos.line] ?? "";
  const left = line.slice(0, pos.character).match(/[a-zA-Z_]\w*$/);
  const right = line.slice(pos.character).match(/^[a-zA-Z_]\w*/);
  if (!left && !right) return "";
  return (left ? left[0] : "") + (right ? right[0] : "");
}

function findStdDeclInIncludedHeaders(source: string, word: string): CStdHeaderDeclaration | undefined {
  for (const header of collectIncludedStdHeaders(source)) {
    const decls = getStdCHeaderDeclarations(header);
    const hit = decls.find((d) => d.name === word);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Returns contextual hover documentation for the token under the cursor.
 */
export function getCHover(
  source: string,
  pos: LspPosition,
  cstTree?: { rootNode?: unknown } | null,
): LspHover | undefined {
  const stdIncludeHit = findStdHeaderAtPosition(source, pos);
  if (stdIncludeHit) {
    const profile = getStdCHeaderProfile(stdIncludeHit.header) ?? "hosted";
    const desc = getStdCHeaderDescription(stdIncludeHit.header) ?? "";
    const declCount = getStdCHeaderDeclarations(stdIncludeHit.header).length;
    return {
      contents: {
        kind: "markdown",
        value: `### \`<${stdIncludeHit.header}>\`\n\n${desc}\n\n*Standard \`libc\` (${profile} profile, ${declCount} declarations)*`,
      },
      range: stdIncludeHit.range,
    };
  }

  let word = "";
  let hoverRange: LspRange | undefined;

  const root = tryParseCWasm(source, cstTree);
  if (root) {
    const target = root.descendantForPosition({ row: pos.line, column: pos.character });
    if (target) {
      const candidate = target.text.trim();
      if (/^[a-zA-Z_]\w*$/.test(candidate)) {
        word = candidate;
        hoverRange = nodeToRange(target);
      }
    }
  }

  if (!word) {
    word = extractWordAtPosition(source, pos);
    if (!word) return undefined;
  }

  if (C_KEYWORDS_HOVER[word]) {
    return {
      contents: {
        kind: "markdown",
        value: C_KEYWORDS_HOVER[word]!,
      },
      ...(hoverRange ? { range: hoverRange } : {}),
    };
  }

  // Look up function or struct in CST first
  if (root) {
    for (const child of root.namedChildren) {
      if (child.type === "FunctionDefinition") {
        const decl =
          child.childForFieldName("declarator") ??
          child.namedChildren.find((c) => c.type === "FunctionDeclarator") ??
          null;
        const fnName = decl?.childForFieldName("name")?.text.trim();
        if (fnName === word) {
          const returnType = child.childForFieldName("returnType")?.text.trim() ?? "void";
          const paramsNode =
            decl?.childForFieldName("parameters") ??
            decl?.namedChildren.find((c) => c.type === "ParameterList") ??
            null;
          const params = paramsNode
            ? paramsNode.namedChildren
                .filter((p) => p.type === "ParameterDeclaration")
                .map((p) => `  ${p.text.trim()}`)
                .join(",\n")
            : "";
          return {
            contents: {
              kind: "markdown",
              value: "```c\n" + `${returnType} ${fnName}(\n${params}\n);\n` + "```\n\n*C Function Definition*",
            },
            ...(hoverRange ? { range: hoverRange } : {}),
          };
        }
      } else if (child.type === "Declaration") {
        const typeSpec =
          child.childForFieldName("type") ?? child.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
        const structSpec =
          typeSpec?.type === "StructSpecifier"
            ? typeSpec
            : (typeSpec?.namedChildren.find((c) => c.type === "StructSpecifier") ?? null);
        if (structSpec) {
          const structName = structSpec.childForFieldName("name")?.text.trim();
          const initList =
            child.childForFieldName("declarators") ??
            child.namedChildren.find((c) => c.type === "InitDeclaratorList") ??
            null;
          const alias = unwrapDeclaratorName(
            initList?.namedChildren[0]?.childForFieldName("declarator") ?? initList?.namedChildren[0] ?? null,
          ).name;
          if (structName === word || alias === word) {
            const fields = extractStructFieldsFromCst(structSpec)
              .map((f) => `  ${f.detail ?? ""} ${f.name};`.trimStart())
              .map((s) => `  ${s}`)
              .join("\n");
            const displayName = structName || alias;
            return {
              contents: {
                kind: "markdown",
                value:
                  "```c\n" +
                  `typedef struct ${displayName} {\n${fields}\n} ${alias || displayName};\n` +
                  "```\n\n*C Struct Definition*",
              },
              ...(hoverRange ? { range: hoverRange } : {}),
            };
          }
        }
      }
    }
  }

  // Fallback to header scraper for prototypes / declarations not matched above
  const scraped = scrapeCHeader(source);
  const fn = scraped.functions.find((f) => f.name === word);
  if (fn) {
    const params = fn.params.map((p) => `  ${p.type} ${p.name}`).join(",\n");
    return {
      contents: {
        kind: "markdown",
        value: "```c\n" + `${fn.returnType} ${fn.name}(\n${params}\n);\n` + "```\n\n*C Function Prototype*",
      },
      ...(hoverRange ? { range: hoverRange } : {}),
    };
  }

  const st = scraped.structs.find((s) => s.name === word);
  if (st) {
    const fields = st.fields.map((f) => `  ${f.type} ${f.name};`).join("\n");
    return {
      contents: {
        kind: "markdown",
        value: "```c\n" + `typedef struct ${st.name} {\n${fields}\n} ${st.name};\n` + "```\n\n*C Struct Definition*",
      },
      ...(hoverRange ? { range: hoverRange } : {}),
    };
  }

  // Look up in included cleanroom libc headers
  const stdDecl = findStdDeclInIncludedHeaders(source, word);
  if (stdDecl) {
    return {
      contents: {
        kind: "markdown",
        value:
          "```c\n" +
          `${stdDecl.signature}\n` +
          "```\n\n" +
          `*Standard \`libc\` (${stdDecl.profile}) — \`<${stdDecl.header}>\`*`,
      },
      ...(hoverRange ? { range: hoverRange } : {}),
    };
  }

  return {
    contents: {
      kind: "markdown",
      value: `\`${word}\` (C identifier)`,
    },
    ...(hoverRange ? { range: hoverRange } : {}),
  };
}

/**
 * Provides intelligent completion suggestions, including `#include <...>` headers
 * and symbols from included cleanroom `libc` headers.
 */
export function getCCompletions(source: string, pos: LspPosition): LspCompletionItem[] {
  const lines = source.split(/\r?\n/);
  const linePrefix = (lines[pos.line] ?? "").slice(0, pos.character);
  const incMatch = /^\s*#\s*include\s*<([^>]*)$/.exec(linePrefix);
  if (incMatch) {
    const typed = incMatch[1]!.trim().toLowerCase();
    return listStdCHeaders()
      .filter((h) => !typed || h.toLowerCase().startsWith(typed))
      .map((h) => ({
        label: h,
        kind: 17, // File
        detail: `libc (${getStdCHeaderProfile(h) ?? "hosted"})`,
        documentation: getStdCHeaderDescription(h),
      }));
  }

  const items: LspCompletionItem[] = [
    { label: "int", kind: 14, detail: "Primitive 32-bit signed integer" },
    { label: "double", kind: 14, detail: "Primitive 64-bit IEEE float" },
    { label: "float", kind: 14, detail: "Primitive 32-bit IEEE float" },
    { label: "char", kind: 14, detail: "Primitive 8-bit character" },
    { label: "void", kind: 14, detail: "Void return / empty type" },
    { label: "struct", kind: 7, detail: "Struct definition", insertText: "struct ${1:Name} {\n\t$0\n};" },
    { label: "typedef", kind: 14, detail: "Type definition" },
    { label: "return", kind: 14, detail: "Return statement" },
    { label: "sizeof", kind: 3, detail: "Sizeof operator" },
    { label: "printf", kind: 3, detail: "int printf(const char *format, ...)" },
    { label: "malloc", kind: 3, detail: "void *malloc(size_t size)" },
    { label: "free", kind: 3, detail: "void free(void *ptr)" },
    { label: "memcpy", kind: 3, detail: "void *memcpy(void *dest, const void *src, size_t n)" },
  ];

  const seen = new Set(items.map((i) => i.label));
  for (const header of collectIncludedStdHeaders(source)) {
    for (const decl of getStdCHeaderDeclarations(header)) {
      if (seen.has(decl.name)) continue;
      seen.add(decl.name);
      const kind =
        decl.kind === "function"
          ? 3
          : decl.kind === "struct"
            ? 23
            : decl.kind === "typedef"
              ? 14
              : decl.kind === "macro"
                ? 21
                : 6;
      items.push({
        label: decl.name,
        kind,
        detail: `${decl.signature} (<${decl.header}>)`,
      });
    }
  }

  return items;
}

/**
 * Resolves go-to-definition for `#include <...>` directives, local symbols, and
 * symbols declared in included cleanroom `libc` headers.
 */
export function getCDefinition(
  source: string,
  pos: LspPosition,
  uri = "file:///main.c",
  cstTree?: { rootNode?: unknown } | null,
): LspLocation | null {
  const stdIncludeHit = findStdHeaderAtPosition(source, pos);
  if (stdIncludeHit) {
    return {
      uri: getStdCHeaderUri(stdIncludeHit.header),
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    };
  }

  let word = "";
  const root = tryParseCWasm(source, cstTree);
  if (root) {
    const target = root.descendantForPosition({ row: pos.line, column: pos.character });
    if (target) {
      const candidate = target.text.trim();
      if (/^[a-zA-Z_]\w*$/.test(candidate)) {
        word = candidate;
      }
    }
  }
  if (!word) {
    word = extractWordAtPosition(source, pos);
  }
  if (!word) return null;

  // Check local document symbols first
  const localSyms = getCDocumentSymbols(source, cstTree);
  const localMatch = localSyms.find(
    (s) => s.name === word || s.name.startsWith(`${word}(`) || s.name.includes(`(${word})`),
  );
  if (localMatch) {
    return { uri, range: localMatch.selectionRange };
  }

  // Check included cleanroom libc headers
  const stdDecl = findStdDeclInIncludedHeaders(source, word);
  if (stdDecl) {
    const lineIdx = Math.max(0, stdDecl.line - 1);
    const colIdx = Math.max(0, stdDecl.col - 1);
    return {
      uri: getStdCHeaderUri(stdDecl.header),
      range: {
        start: { line: lineIdx, character: colIdx },
        end: { line: lineIdx, character: colIdx + stdDecl.name.length },
      },
    };
  }

  return null;
}

/**
 * Unified C Language Server Protocol Service.
 */
export class CLspService {
  validate(source: string, options?: CValidateOptions): LspDiagnostic[] {
    return validateC(source, options);
  }

  getDocumentSymbols(source: string): LspDocumentSymbol[] {
    return getCDocumentSymbols(source);
  }

  getHover(source: string, pos: LspPosition): LspHover | undefined {
    return getCHover(source, pos);
  }

  getCompletions(source: string, pos: LspPosition): LspCompletionItem[] {
    return getCCompletions(source, pos);
  }

  getDefinition(source: string, pos: LspPosition, uri?: string): LspLocation | null {
    return getCDefinition(source, pos, uri);
  }
}
