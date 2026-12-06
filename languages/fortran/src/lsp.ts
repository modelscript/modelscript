// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/fortran — Language Server Protocol (LSP) Service Integration.
 *
 * Provides diagnostic validation, hierarchical document symbols (programs, modules, subroutines, functions),
 * contextual hover assistance with intrinsic procedure specs, and intelligent code completions for Fortran 90/95/2003/2008.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode } from "../src-gen/bindings.js";
import { parseFortranModule } from "./ast.js";
import { verifyFortranLoopParallelSafety } from "./formal/array-aliasing-verifier.js";
import { analyzeFortranOwnershipAndBorrows, collectFormalFactsForFortranSource } from "./formal/fortran-cfg-lowerer.js";
import { verifyFortranShape } from "./formal/shape-verifier.js";
import { analyzeFortranMemoryAndContracts, verifyFortranSource } from "./formal/verifier.js";
import { lintFortranSource, type FortranDiagnostic, type FortranRelatedLocation } from "./lints/index.js";
import { preprocessFortranSegment } from "./preprocessor.js";

function tryParseFortranWasm(source: string, cstTree?: { rootNode?: unknown } | null): SyntaxNode | null {
  if (cstTree?.rootNode) {
    return cstTree.rootNode as SyntaxNode;
  }
  try {
    const parser = getOrLoadLanguageWasmParser("fortran", import.meta.url, createWasmParserSync);
    const tree = parser.parse(source);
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

function extractFortranSymbolsFromCst(root: SyntaxNode): LspDocumentSymbol[] {
  const symbols: LspDocumentSymbol[] = [];

  const visitUnit = (node: SyntaxNode, parentChildren: LspDocumentSymbol[] | null): void => {
    if (node.type === "ProgramDeclaration") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text.trim() ?? "";
      if (!name) return;
      const children: LspDocumentSymbol[] = [];
      for (const child of node.namedChildren) {
        if (child.type === "SubroutineDeclaration" || child.type === "FunctionDeclaration") {
          visitUnit(child, children);
        }
      }
      const sym: LspDocumentSymbol = {
        name: `program ${name}`,
        detail: "Main Program Unit",
        kind: LspSymbolKind.Module,
        range: nodeToRange(node),
        selectionRange: nodeToRange(nameNode ?? node),
        children,
      };
      (parentChildren ?? symbols).push(sym);
      return;
    }

    if (node.type === "ModuleDeclaration") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text.trim() ?? "";
      if (!name) return;
      const children: LspDocumentSymbol[] = [];
      for (const child of node.namedChildren) {
        if (child.type === "SubroutineDeclaration" || child.type === "FunctionDeclaration") {
          visitUnit(child, children);
        }
      }
      const sym: LspDocumentSymbol = {
        name: `module ${name}`,
        detail: "Fortran Module",
        kind: LspSymbolKind.Package,
        range: nodeToRange(node),
        selectionRange: nodeToRange(nameNode ?? node),
        children,
      };
      (parentChildren ?? symbols).push(sym);
      return;
    }

    if (node.type === "SubroutineDeclaration") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text.trim() ?? "";
      if (!name) return;
      const params =
        node.childForFieldName("parameters")?.text.trim() ??
        node.namedChildren.find((c) => c.type === "ParameterList")?.text.trim() ??
        "";
      const sym: LspDocumentSymbol = {
        name: `${name}(${params})`,
        detail: `subroutine ${name}`,
        kind: LspSymbolKind.Method,
        range: nodeToRange(node),
        selectionRange: nodeToRange(nameNode ?? node),
      };
      (parentChildren ?? symbols).push(sym);
      return;
    }

    if (node.type === "FunctionDeclaration") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text.trim() ?? "";
      if (!name) return;
      const params =
        node.childForFieldName("parameters")?.text.trim() ??
        node.namedChildren.find((c) => c.type === "ParameterList")?.text.trim() ??
        "";
      const sym: LspDocumentSymbol = {
        name: `${name}(${params})`,
        detail: `function ${name}`,
        kind: LspSymbolKind.Function,
        range: nodeToRange(node),
        selectionRange: nodeToRange(nameNode ?? node),
      };
      (parentChildren ?? symbols).push(sym);
      return;
    }

    for (const child of node.namedChildren) {
      visitUnit(child, parentChildren);
    }
  };

  visitUnit(root, null);
  return symbols;
}

function findFortranSymbolHoverInCst(root: SyntaxNode, lowerWord: string): string | null {
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "SubroutineDeclaration") {
      const name = node.childForFieldName("name")?.text.trim();
      if (name && name.toLowerCase() === lowerWord) {
        const params =
          node.childForFieldName("parameters")?.text.trim() ??
          node.namedChildren.find((c) => c.type === "ParameterList")?.text.trim() ??
          "";
        return "```fortran\n" + `subroutine ${name}(${params})\n` + "```\n\n*Fortran Subroutine*";
      }
    } else if (node.type === "FunctionDeclaration") {
      const name = node.childForFieldName("name")?.text.trim();
      if (name && name.toLowerCase() === lowerWord) {
        const ret = node.childForFieldName("returnType")?.text.trim();
        const params =
          node.childForFieldName("parameters")?.text.trim() ??
          node.namedChildren.find((c) => c.type === "ParameterList")?.text.trim() ??
          "";
        const prefix = ret ? `${ret} ` : "";
        return "```fortran\n" + `${prefix}function ${name}(${params})\n` + "```\n\n*Fortran Function*";
      }
    } else if (node.type === "ModuleDeclaration") {
      const name = node.childForFieldName("name")?.text.trim();
      if (name && name.toLowerCase() === lowerWord) {
        return "```fortran\n" + `module ${name}\n` + "```\n\n*Fortran Module*";
      }
    } else if (node.type === "ProgramDeclaration") {
      const name = node.childForFieldName("name")?.text.trim();
      if (name && name.toLowerCase() === lowerWord) {
        return "```fortran\n" + `program ${name}\n` + "```\n\n*Fortran Main Program*";
      }
    }
    for (let i = node.namedChildren.length - 1; i >= 0; i--) {
      stack.push(node.namedChildren[i]!);
    }
  }
  return null;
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
  code: string;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?: FortranRelatedLocation[] | undefined;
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

export interface FortranValidationOptions {
  ownership?: boolean | undefined;
  typestate?: boolean | undefined;
  shape?: boolean | undefined;
  useProofCache?: boolean | undefined;
}

function lineRange(lines: readonly string[], rawLine: number): LspRange {
  const line0 = Math.min(Math.max(0, rawLine - 1), Math.max(0, lines.length - 1));
  const lineText = lines[line0] ?? "";
  let startChar = 0;
  while (startChar < lineText.length && (lineText[startChar] === " " || lineText[startChar] === "\t")) {
    startChar++;
  }
  if (startChar >= lineText.length) startChar = 0;
  return {
    start: { line: line0, character: startChar },
    end: { line: line0, character: Math.max(startChar + 1, lineText.length) },
  };
}

function collectFortranUnitNames(source: string): (string | undefined)[] {
  try {
    const hasDirectives = /^\s*#/m.test(source) || /\$#DIM/i.test(source);
    const cleanSource = hasDirectives ? preprocessFortranSegment(source).lines.join("\n") : source;
    const mod = parseFortranModule(cleanSource);
    const names = Array.from(mod.units.keys());
    return names.length > 0 ? names : [undefined];
  } catch {
    return [undefined];
  }
}

/**
 * Validates Fortran source returning LSP diagnostics.
 */
export function validateFortran(
  source: string,
  _cstTree?: { rootNode?: unknown } | null,
  options?: FortranValidationOptions,
): LspDiagnostic[] {
  const diags: LspDiagnostic[] = [];
  const lines = source.split(/\r?\n/);

  const unitNames = collectFortranUnitNames(source);
  const { formalFacts, cfgResults } = collectFormalFactsForFortranSource(source);

  const rawLints: FortranDiagnostic[] = lintFortranSource(source, formalFacts ? { formalFacts } : undefined);

  for (const lint of rawLints) {
    const lineNum = Math.min(Math.max(0, (lint.line ?? 1) - 1), Math.max(0, lines.length - 1));
    const lineText = lines[lineNum] ?? "";
    let colNum = Math.max(0, Math.min((lint.column ?? 1) - 1, lineText.length));
    while (colNum < lineText.length && (lineText[colNum] === " " || lineText[colNum] === "\t")) {
      colNum++;
    }
    const tok = lineText.slice(colNum).match(/^[A-Za-z_][A-Za-z0-9_]*|^[0-9]+(?:\.[0-9]+)?|^[^\s,;()]+/);
    const fallbackEndCol = Math.min(lineText.length, colNum + (tok ? tok[0].length : 1));
    let sev: 1 | 2 | 3 | 4 = 1;
    if (lint.severity === "warning") sev = 2;
    else if (lint.severity === "info") sev = 3;

    const endLineNum = lint.endLine !== undefined ? Math.max(0, lint.endLine - 1) : lineNum;
    const endColNum =
      lint.endColumn !== undefined
        ? endLineNum === lineNum
          ? Math.max(colNum + 1, lint.endColumn - 1)
          : Math.max(0, lint.endColumn - 1)
        : fallbackEndCol;

    diags.push({
      range: {
        start: { line: lineNum, character: colNum },
        end: {
          line: endLineNum,
          character: endColNum,
        },
      },
      severity: sev,
      code: lint.id,
      rule: lint.rule,
      source: "fortran-linter",
      message: lint.message,
      ...(lint.tags ? { tags: lint.tags } : {}),
      ...(lint.relatedInformation ? { relatedInformation: lint.relatedInformation } : {}),
    });
  }

  // Run formal CFG abstract interpretation & DAE reachability verification
  try {
    const verification = verifyFortranSource(source, { useProofCache: options?.useProofCache });
    const outcomes = verification.cegarRefinement?.outcomes ?? [];
    for (const check of verification.checks) {
      if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
      // Memory/contract checks are surfaced below with dedicated F_VERIFY_* codes
      if (
        check.category === "use_after_free" ||
        check.category === "double_free" ||
        check.category === "alias_violation" ||
        check.category === "uninitialized_read"
      ) {
        continue;
      }
      const line0 = Math.max(0, (check.astNodeId ?? 1) - 1);
      const alreadyReportedOnLine = diags.some(
        (d) =>
          d.range.start.line === line0 &&
          ((check.category === "division_by_zero" && String(d.code).includes("4072")) ||
            (check.category === "math_domain" && String(d.code).includes("4084")) ||
            (check.category === "array_out_of_bounds" && String(d.code).includes("4073"))),
      );
      if (!alreadyReportedOnLine) {
        const lineText = lines[line0] ?? "";
        let startChar = 0;
        while (startChar < lineText.length && (lineText[startChar] === " " || lineText[startChar] === "\t")) {
          startChar++;
        }
        if (startChar >= lineText.length) startChar = 0;

        let code = "M4085";
        let rule = `formal-${check.category.replace(/_/g, "-")}`;
        let message = `[M4085] Formal Verifier (${check.category}): ${check.description}`;
        const tagMatch = /^\[(F_VERIFY_[A-Z0-9_]+)\]\s*(.*)$/.exec(check.description);
        if (
          tagMatch?.[1] === "F_VERIFY_FLOAT_PRECISION" ||
          tagMatch?.[1] === "F_VERIFY_NAN_INF" ||
          tagMatch?.[1] === "F_VERIFY_UNIT_MISMATCH"
        ) {
          code = tagMatch[1];
          rule = code.toLowerCase().replace(/_/g, "-");
          message = check.description;
        }

        const relatedInformation: FortranRelatedLocation[] = [];
        const matchedOutcome = outcomes.find(
          (oc) =>
            oc.instId === check.instId || (check.astNodeId !== undefined && oc.alarmId === `line_${check.astNodeId}`),
        );
        if (matchedOutcome?.invariant) {
          relatedInformation.push({
            message: `Invariant / refinement predicate: ${matchedOutcome.invariant}`,
            line: line0 + 1,
            col: 1,
          });
        }
        const witnessObj = matchedOutcome?.counterexample ?? check.witnessValues;
        if (witnessObj && Object.keys(witnessObj).length > 0) {
          const fmt = Object.entries(witnessObj)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ");
          relatedInformation.push({
            message: `Counterexample witness: ${fmt}`,
            line: line0 + 1,
            col: 1,
          });
        }
        if (matchedOutcome?.counterexampleTrace && matchedOutcome.counterexampleTrace.length > 0) {
          for (const step of matchedOutcome.counterexampleTrace.slice(0, 3)) {
            const vals = Array.from(step.state.entries())
              .map(([k, v]) => `${k}=${v}`)
              .join(", ");
            relatedInformation.push({
              message: `CEGAR trace step ${step.step}: ${step.predicate}${vals ? ` (${vals})` : ""}`,
              line: line0 + 1,
              col: 1,
            });
          }
        }

        diags.push({
          severity: check.verdict === "definite_bug" ? 1 : 2,
          range: {
            start: { line: line0, character: startChar },
            end: { line: line0, character: Math.max(startChar + 1, lineText.length) },
          },
          code,
          rule,
          message,
          source: "fortran-verifier",
          ...(relatedInformation.length > 0 ? { relatedInformation } : {}),
        });
      }
    }
  } catch {
    // Formal verifier is best-effort on incomplete/invalid source
  }

  // Run DO CONCURRENT / !$OMP PARALLEL DO affine loop-carried data-race detection
  try {
    const loopSafety = verifyFortranLoopParallelSafety(source);
    const seenLoopRaces = new Set<string>();
    for (const d of loopSafety.diagnostics) {
      const witnessKey = d.witness ? `${d.witness.i}:${d.witness.j}` : "0:0";
      const key = `${d.arrayName}:${d.writeLine}:${d.otherLine}:${witnessKey}`;
      if (seenLoopRaces.has(key)) continue;
      seenLoopRaces.add(key);
      const witnessSuffix = d.witness ? ` (witness: i=${d.witness.i}, j=${d.witness.j})` : "";
      diags.push({
        range: lineRange(lines, d.writeLine),
        severity: 1,
        code: d.code,
        rule: "f-verify-loop-race",
        source: "fortran-verifier",
        message: `[${d.code}] ${d.message}`,
        relatedInformation: [
          {
            message: `Conflicting ${d.accessKind} access to '${d.arrayName}' on line ${d.otherLine}${witnessSuffix}`,
            line: d.otherLine,
            col: 1,
          },
        ],
      });
    }
  } catch {
    // Parallel loop analyzer is best-effort
  }

  // Run Separation-Logic ShapeDomain verification for derived-type POINTER linked structures
  if (options?.shape !== false) {
    try {
      const shapeRes = verifyFortranShape(source);
      const seenShape = new Set<string>();
      for (const sd of shapeRes.diagnostics) {
        const range = lineRange(lines, sd.line);
        const key = `${sd.code}:${range.start.line}:${sd.message}`;
        if (seenShape.has(key)) continue;
        seenShape.add(key);
        diags.push({
          range,
          severity: sd.severity === "error" ? 1 : 2,
          code: sd.code,
          rule: sd.code.toLowerCase().replace(/_/g, "-"),
          source: "fortran-shape",
          message: `[${sd.code}] ${sd.message}`,
        });
      }
    } catch {
      // Shape verifier is best-effort on incomplete/malformed buffers
    }
  }

  // Run Fortran MemoryStoreState & contract verification (ALLOCATABLE lifecycle, aliasing, implicit SAVE, INTENT(OUT))
  try {
    const memoryChecks = analyzeFortranMemoryAndContracts(source);
    for (const check of memoryChecks) {
      if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
      let code = "F_VERIFY_CONTRACT";
      if (check.category === "use_after_free") {
        code = "F_VERIFY_USE_AFTER_FREE";
      } else if (check.category === "double_free") {
        code = "F_VERIFY_DOUBLE_FREE";
      } else if (check.category === "alias_violation") {
        code = "F_VERIFY_ALIAS";
      } else if (check.category === "uninitialized_read") {
        if (check.description.includes("Implicit SAVE")) {
          code = "F_VERIFY_IMPLICIT_SAVE";
        } else if (check.description.includes("INTENT(OUT)")) {
          code = "F_VERIFY_INTENT_OUT";
        } else {
          code = "F_VERIFY_UNINITIALIZED";
        }
      }

      const lineMatch = /\bon line (\d+)\b/i.exec(check.description);
      const rawLine = check.astNodeId ?? (lineMatch ? parseInt(lineMatch[1]!, 10) : 1);
      const line0 = Math.min(Math.max(0, rawLine - 1), Math.max(0, lines.length - 1));
      const lineText = lines[line0] ?? "";
      let startChar = 0;
      while (startChar < lineText.length && (lineText[startChar] === " " || lineText[startChar] === "\t")) {
        startChar++;
      }
      if (startChar >= lineText.length) startChar = 0;

      diags.push({
        severity: check.verdict === "definite_bug" ? 1 : 2,
        range: {
          start: { line: line0, character: startChar },
          end: { line: line0, character: Math.max(startChar + 1, lineText.length) },
        },
        code,
        rule: code.toLowerCase().replace(/_/g, "-"),
        message: `[${code}] ${check.description}`,
        source: "fortran-verifier",
      });
    }
  } catch {
    // Memory/contract verifier is best-effort on incomplete/malformed buffers
  }

  // Run Ownership & Borrow Analyzer (MOVE_ALLOC use-after-move, INTENT(INOUT) aliasing, dangling pointers, leaks)
  if (options?.ownership !== false) {
    try {
      const seenOwnership = new Set<string>();
      for (const unitName of unitNames) {
        const ownership = analyzeFortranOwnershipAndBorrows(source, unitName);
        for (const v of ownership.violations) {
          const range = lineRange(lines, v.line);
          const dedupKey = `${v.code}:${v.variable}:${range.start.line}:${v.message}`;
          if (seenOwnership.has(dedupKey)) continue;
          seenOwnership.add(dedupKey);
          diags.push({
            range,
            severity: v.severity === "error" ? 1 : 2,
            code: v.code,
            rule: v.code.toLowerCase().replace(/_/g, "-"),
            source: "fortran-ownership",
            message: `[${v.code}] ${v.message}`,
          });
        }
      }
    } catch {
      // Ownership analyzer is best-effort on incomplete/malformed buffers
    }
  }

  // Run CFG Typestate Verification (FILE_PROTOCOL, OPTIONAL_ARG_PROTOCOL, ALLOCATABLE_PROTOCOL) + KnownBits checks
  if (options?.typestate !== false) {
    try {
      const seenTypestate = new Set<string>();
      const seenBitmask = new Set<string>();
      for (const { result: cfgVerification } of cfgResults) {
        const instLineById = new Map<number, number>();
        const openLineByUnit = new Map<string, number>();
        for (const block of cfgVerification.cfgResult.cfg.blocks.values()) {
          for (const inst of block.instructions) {
            const instLine = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : undefined;
            if (instLine !== undefined) {
              instLineById.set(inst.id, instLine);
              if (inst.op === "f_open" && inst.targetVar) {
                openLineByUnit.set(inst.targetVar, instLine);
              }
            }
          }
        }

        const checkLinesByDesc = new Map<string, number[]>();
        for (const chk of cfgVerification.summary.checks) {
          const ln = instLineById.get(chk.instId);
          if (ln !== undefined) {
            const arr = checkLinesByDesc.get(chk.description) ?? [];
            arr.push(ln);
            checkLinesByDesc.set(chk.description, arr);
          }
        }

        for (const v of cfgVerification.typestateViolations) {
          let diagCode: string;
          if (v.protocol === "FILE_PROTOCOL") {
            diagCode = "FILE_PROTOCOL";
          } else if (v.protocol === "OPTIONAL_ARG_PROTOCOL") {
            diagCode = v.rule === "OPTIONAL_ABSENT_USE" ? "F_VERIFY_OPTIONAL_ABSENT" : "F_VERIFY_OPTIONAL_UNCHECKED";
          } else if (v.protocol === "ALLOCATABLE_PROTOCOL") {
            if (v.rule === "ALLOCATABLE_DOUBLE_DEALLOCATE") {
              diagCode = "F_VERIFY_ALLOCATABLE_DOUBLE_DEALLOCATE";
            } else if (v.rule === "ALLOCATABLE_ALREADY_ALLOCATED") {
              diagCode = "F_VERIFY_ALLOCATABLE_ALREADY_ALLOCATED";
            } else {
              diagCode = "F_VERIFY_ALLOCATABLE_UNALLOCATED";
            }
          } else {
            continue;
          }

          const formattedDesc = `[${v.rule}] ${v.message}`;
          const matchedLines = checkLinesByDesc.get(formattedDesc);
          const matchedLine = matchedLines && matchedLines.length > 0 ? matchedLines.shift() : undefined;
          const rawLine =
            (v.op === "scope_exit" ? openLineByUnit.get(v.resourceId) : undefined) ??
            matchedLine ??
            openLineByUnit.get(v.resourceId) ??
            1;
          const range = lineRange(lines, rawLine);
          const dedupKey = `${diagCode}:${v.resourceId}:${v.op}:${range.start.line}:${v.message}`;
          if (seenTypestate.has(dedupKey)) continue;
          seenTypestate.add(dedupKey);
          diags.push({
            range,
            severity: v.kind === "definite" ? 1 : 2,
            code: diagCode,
            rule: v.rule.toLowerCase().replace(/_/g, "-"),
            source: "fortran-typestate",
            message: `[${v.rule}] ${v.message}`,
          });
        }

        for (const bm of cfgVerification.bitmaskChecks) {
          const key = `${bm.line}:${bm.message}`;
          if (seenBitmask.has(key)) continue;
          seenBitmask.add(key);
          diags.push({
            range: lineRange(lines, bm.line),
            severity: 2,
            code: bm.code,
            rule: "f-verify-tautological-bitmask",
            source: "fortran-verifier",
            message: `[${bm.code}] ${bm.message}`,
          });
        }
      }
    } catch {
      // Typestate verifier is best-effort on incomplete/malformed buffers
    }
  }

  return diags;
}

/**
 * Extracts hierarchical document symbols for programs, modules, subroutines, and functions.
 */
export function getFortranDocumentSymbols(
  source: string,
  cstTree?: { rootNode?: unknown } | null,
): LspDocumentSymbol[] {
  const root = tryParseFortranWasm(source, cstTree);
  if (root) {
    const cstSymbols = extractFortranSymbolsFromCst(root);
    if (cstSymbols.length > 0 || !root.hasError) {
      return cstSymbols;
    }
  }

  // Fallback for F90/F95 constructs not yet covered by the WASM grammar or when WASM is unavailable
  const symbols: LspDocumentSymbol[] = [];
  const lines = source.split(/\r?\n/);

  let currentParent: LspDocumentSymbol | null = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    const line = rawLine.replace(/!.*$/, "").trim(); // strip comments
    if (!line) continue;

    // 1. Program
    const progMatch = line.match(/^program\s+([a-zA-Z_]\w*)/i);
    if (progMatch) {
      const progName = progMatch[1]!;
      const sym: LspDocumentSymbol = {
        name: `program ${progName}`,
        detail: "Main Program Unit",
        kind: LspSymbolKind.Module,
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        selectionRange: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        children: [],
      };
      symbols.push(sym);
      currentParent = sym;
      continue;
    }

    // 2. Module
    const modMatch = line.match(/^module\s+([a-zA-Z_]\w*)/i);
    if (modMatch && !line.match(/^module\s+procedure/i)) {
      const modName = modMatch[1]!;
      const sym: LspDocumentSymbol = {
        name: `module ${modName}`,
        detail: "Fortran Module",
        kind: LspSymbolKind.Package,
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        selectionRange: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        children: [],
      };
      symbols.push(sym);
      currentParent = sym;
      continue;
    }

    // 3. Subroutine
    const subMatch = line.match(/\bsubroutine\s+([a-zA-Z_]\w*)\s*(?:\(([^)]*)\))?/i);
    if (subMatch && !line.match(/^end\s+subroutine/i)) {
      const subName = subMatch[1]!;
      const params = subMatch[2] ?? "";
      const sym: LspDocumentSymbol = {
        name: `${subName}(${params})`,
        detail: `subroutine ${subName}`,
        kind: LspSymbolKind.Method,
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        selectionRange: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
      };

      if (currentParent && currentParent.children) {
        currentParent.children.push(sym);
      } else {
        symbols.push(sym);
      }
      continue;
    }

    // 4. Function
    const fnMatch = line.match(/\bfunction\s+([a-zA-Z_]\w*)\s*(?:\(([^)]*)\))?/i);
    if (fnMatch && !line.match(/^end\s+function/i)) {
      const fnName = fnMatch[1]!;
      const params = fnMatch[2] ?? "";
      const sym: LspDocumentSymbol = {
        name: `${fnName}(${params})`,
        detail: `function ${fnName}`,
        kind: LspSymbolKind.Function,
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        selectionRange: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
      };

      if (currentParent && currentParent.children) {
        currentParent.children.push(sym);
      } else {
        symbols.push(sym);
      }
      continue;
    }

    // 5. End of parent unit
    if (line.match(/^end\s+(?:program|module)\b/i)) {
      if (currentParent) {
        currentParent.range.end = { line: idx, character: line.length };
      }
      currentParent = null;
    }
  }

  return symbols;
}

const FORTRAN_INTRINSICS: Record<string, string> = {
  matmul: "### `matmul(matrix_a, matrix_b)`\nPerforms matrix multiplication of two matrices or a matrix and vector.",
  dot_product: "### `dot_product(vector_a, vector_b)`\nComputes the scalar dot product of two numeric vectors.",
  size: "### `size(array, [dim, kind])`\nReturns the extent of an array along a specified dimension or the total count.",
  shape: "### `shape(source, [kind])`\nReturns the shape vector representing dimensions of an array.",
  reshape:
    "### `reshape(source, shape, [pad, order])`\nConstructs an array with specified shape from elements of source array.",
  allocated: "### `allocated(array)`\nReturns `.true.` if an allocatable array is currently allocated.",
  sum: "### `sum(array, [dim, mask])`\nReturns the sum of all elements along specified array dimensions.",
  maxval: "### `maxval(array, [dim, mask])`\nReturns the maximum value of array elements.",
  minval: "### `minval(array, [dim, mask])`\nReturns the minimum value of array elements.",
  sqrt: "### `sqrt(x)`\nCalculates the principal square root of an argument `x >= 0`.",
  sin: "### `sin(x)`\nComputes the sine of an angle `x` specified in radians.",
  cos: "### `cos(x)`\nComputes the cosine of an angle `x` specified in radians.",
  exp: "### `exp(x)`\nComputes the exponential function $e^x$.",
  log: "### `log(x)`\nComputes the natural logarithm $\\ln(x)$ for $x > 0$.",
  implicit:
    "### `implicit none`\nDisables implicit data typing based on initial letters, requiring all variables to be explicitly declared.",
};

/**
 * Returns contextual hover documentation for Fortran keywords, intrinsics, and symbols.
 */
export function getFortranHover(
  source: string,
  pos: LspPosition,
  cstTree?: { rootNode?: unknown } | null,
): LspHover | undefined {
  let word = "";
  let hoverRange: LspRange | undefined;

  const root = tryParseFortranWasm(source, cstTree);
  if (root) {
    const target = root.descendantForPosition({ row: pos.line, column: pos.character });
    if (target) {
      const candidate = target.text.trim();
      if (/^[a-zA-Z_]\w*$/.test(candidate)) {
        word = candidate.toLowerCase();
        hoverRange = nodeToRange(target);
      }
    }
  }

  if (!word) {
    const lines = source.split(/\r?\n/);
    if (pos.line >= lines.length) return undefined;
    const line = lines[pos.line] ?? "";
    const left = line.slice(0, pos.character).match(/[a-zA-Z_]\w*$/);
    const right = line.slice(pos.character).match(/^[a-zA-Z_]\w*/);
    if (!left && !right) return undefined;
    word = ((left ? left[0] : "") + (right ? right[0] : "")).toLowerCase();
    if (!word) return undefined;
  }

  if (FORTRAN_INTRINSICS[word]) {
    return {
      contents: {
        kind: "markdown",
        value: FORTRAN_INTRINSICS[word]!,
      },
      ...(hoverRange ? { range: hoverRange } : {}),
    };
  }

  if (root) {
    const cstDoc = findFortranSymbolHoverInCst(root, word);
    if (cstDoc) {
      return {
        contents: {
          kind: "markdown",
          value: cstDoc,
        },
        ...(hoverRange ? { range: hoverRange } : {}),
      };
    }
  }

  return {
    contents: {
      kind: "markdown",
      value: `\`${word}\` (Fortran procedure / variable)`,
    },
    ...(hoverRange ? { range: hoverRange } : {}),
  };
}

/**
 * Intelligent completion proposals for Fortran language constructs.
 */
export function getFortranCompletions(_source: string, _pos: LspPosition): LspCompletionItem[] {
  return [
    { label: "implicit none", kind: 14, detail: "Strict typing directive" },
    {
      label: "subroutine",
      kind: 7,
      detail: "Subroutine definition",
      insertText: "subroutine ${1:name}(${2:args})\n\timplicit none\n\t$0\nend subroutine ${1:name}",
    },
    {
      label: "function",
      kind: 7,
      detail: "Function definition",
      insertText: "function ${1:name}(${2:args}) result(${3:res})\n\timplicit none\n\t$0\nend function ${1:name}",
    },
    {
      label: "module",
      kind: 7,
      detail: "Module definition",
      insertText: "module ${1:name}\n\timplicit none\n\tcontains\n\t$0\nend module ${1:name}",
    },
    {
      label: "program",
      kind: 7,
      detail: "Main program",
      insertText: "program ${1:main}\n\timplicit none\n\t$0\nend program ${1:main}",
    },
    { label: "intent(in)", kind: 14, detail: "Immutable input argument" },
    { label: "intent(out)", kind: 14, detail: "Output argument" },
    { label: "intent(inout)", kind: 14, detail: "Mutable in/out argument" },
    { label: "matmul", kind: 3, detail: "Matrix multiplication intrinsic" },
    { label: "dot_product", kind: 3, detail: "Vector dot product intrinsic" },
    { label: "size", kind: 3, detail: "Array size intrinsic" },
    { label: "allocated", kind: 3, detail: "Allocatable array status intrinsic" },
  ];
}

/**
 * Unified Fortran Language Server Protocol Service.
 */
export class FortranLspService {
  validate(source: string, options?: FortranValidationOptions): LspDiagnostic[] {
    return validateFortran(source, undefined, options);
  }

  getDocumentSymbols(source: string): LspDocumentSymbol[] {
    return getFortranDocumentSymbols(source);
  }

  getHover(source: string, pos: LspPosition): LspHover | undefined {
    return getFortranHover(source, pos);
  }

  getCompletions(source: string, pos: LspPosition): LspCompletionItem[] {
    return getFortranCompletions(source, pos);
  }
}
