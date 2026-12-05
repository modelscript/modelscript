// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fortran CFG Lowerer, ReducedProduct Transfer Functions & Ownership/Borrow Analyzer.
 *
 * Lowers parsed Fortran routines (`parseFortranModule` / source) into `@modelscript/runtime`
 * `GenericCFG` + `ReducedProductState` covering:
 *   - Control flow: `DO` / `DO WHILE` loops, `IF` / `ELSE IF` / `ELSE`, `EXIT`, `CYCLE`, `RETURN`
 *   - Memory & allocation lifecycle: `ALLOCATE`, `DEALLOCATE`, `MOVE_ALLOC`, `POINTER => TARGET`, `NULLIFY`
 *   - Typestate I/O units: `OPEN`, `READ`, `WRITE`, `CLOSE` (`FILE_PROTOCOL`)
 *   - Bitwise intrinsics (`IAND`, `IOR`, `IEOR`, `NOT`, `ISHFT`, `LSHIFT`, `RSHIFT`) via `KnownBitsDomain`
 *   - Ownership & borrow safety via `OwnershipBorrowAnalyzer`:
 *       - `MOVE_ALLOC(from, to)` ownership transfer & use-after-move (`OWNERSHIP_USE_AFTER_MOVE`)
 *       - `INTENT(INOUT)` dummy-argument aliasing (`OWNERSHIP_MUT_ALIAS`)
 *       - `POINTER => local_target` escape/return (`OWNERSHIP_DANGLING_BORROW`)
 *       - Un-deallocated local `ALLOCATABLE` / `POINTER` & unclosed `OPEN` units (`OWNERSHIP_LEAK`)
 */

import {
  ArraySegmentState,
  BasicBlock,
  CFGEdgeKind,
  FILE_PROTOCOL,
  FixpointSolver,
  GenericCFG,
  HEAP_LEAK_PROTOCOL,
  KnownBitsDomain,
  KnownBitsValue,
  OwnershipBorrowAnalyzer,
  ptrNull,
  ptrTo,
  ReducedProductState,
  TypestateDomain,
  TypestateState,
  type CFGEdge,
  type CFGInstruction,
  type EdgeTransferFunction,
  type InstructionTransferFunction,
  type OwnershipParamSpec,
  type OwnershipSummary,
  type OwnershipViolation,
  type RTECheckResult,
  type TypestateViolation,
  type VerificationSummary,
} from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";
import {
  parseFortranModule,
  parseFortranScript,
  type FortranExpr,
  type FortranModuleAst,
  type FortranRoutineSignature,
  type FortranStmt,
  type FortranUnitAst,
} from "../ast.js";
import { preprocessFortranSegment } from "../preprocessor.js";

export type FortranIntent = "in" | "out" | "inout";

export interface FortranUnitAttributes {
  readonly name: string;
  readonly kind: FortranRoutineSignature["kind"];
  readonly params: string[];
  readonly returnVar?: string | undefined;
  readonly intentByVar: Map<string, FortranIntent>;
  readonly allocatables: Set<string>;
  readonly pointers: Set<string>;
  readonly targets: Set<string>;
  readonly locals: Set<string>;
  readonly signature: FortranRoutineSignature;
}

export type FortranCfgStmt =
  | {
      kind: "assign";
      target: Extract<FortranStmt, { kind: "assign" }>["target"];
      expr: FortranExpr;
      line: number;
    }
  | { kind: "if"; condition: FortranExpr; thenBody: FortranCfgStmt[]; elseBody: FortranCfgStmt[]; line: number }
  | {
      kind: "do";
      loopVar: string;
      startExpr: FortranExpr;
      endExpr: FortranExpr;
      stepExpr?: FortranExpr | undefined;
      body: FortranCfgStmt[];
      line: number;
    }
  | { kind: "doWhile"; condition: FortranExpr; body: FortranCfgStmt[]; line: number }
  | { kind: "exit"; line: number }
  | { kind: "cycle"; line: number }
  | { kind: "return"; line: number }
  | {
      kind: "allocate";
      items: { name: string; dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[] }[];
      line: number;
    }
  | { kind: "deallocate"; names: string[]; line: number }
  | { kind: "moveAlloc"; from: string; to: string; line: number }
  | { kind: "pointerAssign"; pointer: string; target: string; isNull: boolean; line: number }
  | { kind: "nullify"; names: string[]; line: number }
  | { kind: "open"; unit: string; action: "read" | "write" | "readwrite"; line: number }
  | { kind: "close"; unit: string; line: number }
  | { kind: "io"; op: "read" | "write"; unit: string; line: number }
  | { kind: "call"; subroutine: string; args: FortranExpr[]; rawArgs: string[]; line: number };

export interface FortranCfgLoweringResult {
  readonly cfg: GenericCFG;
  readonly unit: FortranUnitAttributes;
  readonly stmts: FortranCfgStmt[];
  readonly moduleAst: FortranModuleAst;
}

export interface FortranCfgOwnershipOptions {
  /** Optional custom bounds for scalar inputs. */
  inputBounds?: Record<string, [number, number]> | undefined;
  /** Optional external module/routine ASTs for resolving callee INTENT signatures. */
  externalUnits?: Map<string, FortranUnitAst> | undefined;
  /** Optional explicit callee intent maps (ROUTINE_UPPER -> param intents in order). */
  calleeIntents?: Record<string, readonly FortranIntent[]> | undefined;
}

export interface FortranOwnershipAnalysisResult {
  readonly routineName: string;
  readonly summary: OwnershipSummary;
  readonly violations: OwnershipViolation[];
}

export interface FortranCfgVerificationResult {
  readonly cfgResult: FortranCfgLoweringResult;
  readonly summary: VerificationSummary;
  readonly ownership: FortranOwnershipAnalysisResult;
  readonly typestateViolations: TypestateViolation[];
}

// =============================================================================
// Declaration Attribute & Statement Parsing
// =============================================================================

function splitCommaTopLevel(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function stripFortranComment(rawLine: string): string {
  let quote: string | null = null;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "!") {
      return rawLine.slice(0, i).trim();
    }
  }
  return rawLine.trim();
}

function parseFortranExprText(exprText: string): FortranExpr {
  const parsed = parseFortranScript(`__expr__ = ${exprText}`);
  const first = parsed[0];
  if (first?.kind === "assign") {
    return first.expr;
  }
  const trimmed = exprText.trim();
  const num = Number(trimmed.replace(/[dD]/g, "e"));
  if (!Number.isNaN(num) && trimmed.length > 0) {
    return { kind: "number", value: num };
  }
  return { kind: "var", name: trimmed };
}

function extractUnitAttributes(lines: readonly string[], unit: FortranUnitAst): FortranUnitAttributes {
  const sig = unit.signature;
  const intentByVar = new Map<string, FortranIntent>();
  const allocatables = new Set<string>();
  const pointers = new Set<string>();
  const targets = new Set<string>();
  const locals = new Set<string>(sig.locals.map((l) => l.toUpperCase()));
  const params = sig.args.map((a) => a.toUpperCase());
  const paramSet = new Set(params);

  const startIdx = Math.max(0, unit.startLine - 1);
  const endIdx = Math.min(lines.length, unit.endLine);

  for (let i = startIdx; i < endIdx; i++) {
    const clean = stripFortranComment(lines[i] ?? "");
    if (!clean) continue;

    // Extract INTENT/ALLOCATABLE/POINTER/TARGET from `TYPE, attrs :: v1, v2`
    if (/::/.test(clean)) {
      const dcol = clean.indexOf("::");
      const attrs = clean.slice(0, dcol);
      const decls = clean.slice(dcol + 2);
      const intentM = /\bINTENT\s*\(\s*(IN\s*OUT|INOUT|IN|OUT)\s*\)/i.exec(attrs);
      const intentVal = intentM ? ((intentM[1] ?? "").replace(/\s+/g, "").toLowerCase() as FortranIntent) : undefined;
      const isAlloc = /\bALLOCATABLE\b/i.test(attrs);
      const isPtr = /\bPOINTER\b/i.test(attrs);
      const isTarget = /\bTARGET\b/i.test(attrs);

      for (const item of splitCommaTopLevel(decls)) {
        const nameM = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
        if (!nameM || !nameM[1]) continue;
        const vUpper = nameM[1].toUpperCase();
        if (intentVal) intentByVar.set(vUpper, intentVal);
        if (isAlloc) allocatables.add(vUpper);
        if (isPtr) pointers.add(vUpper);
        if (isTarget) targets.add(vUpper);
        if (!paramSet.has(vUpper) && vUpper !== sig.returnVar?.toUpperCase()) {
          locals.add(vUpper);
        }
      }
      continue;
    }

    // Standalone attribute statements: `POINTER :: p`, `ALLOCATABLE :: a`, `TARGET :: t`
    const standaloneAttr = /^(ALLOCATABLE|POINTER|TARGET)\s*(?:::)?\s*(.+)$/i.exec(clean);
    if (standaloneAttr && standaloneAttr[1] && standaloneAttr[2]) {
      const kw = standaloneAttr[1].toUpperCase();
      for (const item of splitCommaTopLevel(standaloneAttr[2])) {
        const nameM = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
        if (!nameM || !nameM[1]) continue;
        const vUpper = nameM[1].toUpperCase();
        if (kw === "ALLOCATABLE") allocatables.add(vUpper);
        else if (kw === "POINTER") pointers.add(vUpper);
        else if (kw === "TARGET") targets.add(vUpper);
      }
    }
  }

  for (const [k, spec] of Object.entries(sig.arrays)) {
    if (spec.allocatable) allocatables.add(k.toUpperCase());
  }

  return {
    name: unit.name,
    kind: unit.kind,
    params,
    returnVar: sig.returnVar?.toUpperCase(),
    intentByVar,
    allocatables,
    pointers,
    targets,
    locals,
    signature: sig,
  };
}

function parseOpenArgs(argBody: string): { unit: string; action: "read" | "write" | "readwrite" } {
  const parts = splitCommaTopLevel(argBody);
  let unit = "0";
  let action: "read" | "write" | "readwrite" = "readwrite";

  for (let i = 0; i < parts.length; i++) {
    const part = (parts[i] ?? "").trim();
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      if (i === 0) unit = part.toUpperCase();
      continue;
    }
    const key = part.slice(0, eqIdx).trim().toUpperCase();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "UNIT") {
      unit = val.toUpperCase();
    } else if (key === "ACTION") {
      const norm = val.replace(/['"]/g, "").trim().toUpperCase();
      if (norm === "READ") action = "read";
      else if (norm === "WRITE") action = "write";
      else action = "readwrite";
    }
  }
  return { unit: `unit:${unit}`, action };
}

function parseCloseOrIoUnit(argBody: string): string | null {
  const parts = splitCommaTopLevel(argBody);
  for (let i = 0; i < parts.length; i++) {
    const part = (parts[i] ?? "").trim();
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      if (i === 0) {
        if (part === "*") return null;
        return `unit:${part.toUpperCase()}`;
      }
      continue;
    }
    const key = part.slice(0, eqIdx).trim().toUpperCase();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "UNIT") {
      if (val === "*") return null;
      return `unit:${val.toUpperCase()}`;
    }
  }
  return null;
}

function parseStructuredUnitStmts(lines: readonly string[], unit: FortranUnitAst): FortranCfgStmt[] {
  const startIdx = Math.max(0, unit.startLine - 1);
  const endIdx = Math.min(lines.length, unit.endLine);

  interface LineRec {
    readonly text: string;
    readonly line: number;
  }

  const rawRecs: LineRec[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const clean = stripFortranComment(lines[i] ?? "");
    if (!clean) continue;
    rawRecs.push({ text: clean, line: i + 1 });
  }

  let cursor = 0;

  function parseLeafLine(text: string, line: number): FortranCfgStmt | null {
    // Skip headers, declarations, IMPLICIT, USE, END statements
    if (
      /^(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL|INTEGER|DOUBLE\s+PRECISION|LOGICAL|CHARACTER|COMPLEX)\b[\s\S]*?)?(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.test(
        text,
      ) &&
      !/^CALL\b/i.test(text)
    ) {
      return null;
    }
    if (
      /^(?:IMPLICIT|USE|CONTAINS|INTERFACE|END|INTEGER|REAL|DOUBLE\s+PRECISION|LOGICAL|COMPLEX|CHARACTER|PARAMETER|DIMENSION|SAVE|ALLOCATABLE|POINTER|TARGET)\b/i.test(
        text,
      )
    ) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*=(?!=)/.test(text)) {
        return null;
      }
    }

    // POINTER => TARGET
    const ptrAssignM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=>\s*(.+)$/.exec(text);
    if (ptrAssignM && ptrAssignM[1] && ptrAssignM[2]) {
      const rhsRaw = ptrAssignM[2].trim();
      const isNull = /^NULL\s*\(\s*\)$/i.test(rhsRaw);
      const targetName = rhsRaw
        .replace(/\([^)]*\)\s*$/, "")
        .trim()
        .toUpperCase();
      return {
        kind: "pointerAssign",
        pointer: ptrAssignM[1].toUpperCase(),
        target: targetName,
        isNull,
        line,
      };
    }

    // NULLIFY(p1, p2)
    const nullifyM = /^NULLIFY\s*\((.+)\)$/i.exec(text);
    if (nullifyM && nullifyM[1]) {
      const names = splitCommaTopLevel(nullifyM[1])
        .map((n) => n.trim().toUpperCase())
        .filter(Boolean);
      return { kind: "nullify", names, line };
    }

    // OPEN(...)
    const openM = /^OPEN\s*\((.+)\)$/i.exec(text);
    if (openM && openM[1]) {
      const parsed = parseOpenArgs(openM[1]);
      return { kind: "open", unit: parsed.unit, action: parsed.action, line };
    }

    // CLOSE(...)
    const closeM = /^CLOSE\s*\((.+)\)$/i.exec(text);
    if (closeM && closeM[1]) {
      const u = parseCloseOrIoUnit(closeM[1]);
      if (u) return { kind: "close", unit: u, line };
      return null;
    }

    // READ(unit, ...) / WRITE(unit, ...)
    const ioM = /^(READ|WRITE)\s*\(([^)]*)\)/i.exec(text);
    if (ioM && ioM[1] && ioM[2]) {
      const u = parseCloseOrIoUnit(ioM[2]);
      if (u) {
        return {
          kind: "io",
          op: ioM[1].toUpperCase() === "READ" ? "read" : "write",
          unit: u,
          line,
        };
      }
      return null;
    }

    // CALL MOVE_ALLOC(from, to) or general CALL
    const callM = /^CALL\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\((.*)\))?$/i.exec(text);
    if (callM && callM[1]) {
      const subName = callM[1];
      const rawArgs = callM[2] ? splitCommaTopLevel(callM[2]) : [];
      if (subName.toUpperCase() === "MOVE_ALLOC" && rawArgs.length >= 2) {
        return {
          kind: "moveAlloc",
          from: (rawArgs[0] ?? "").trim().toUpperCase(),
          to: (rawArgs[1] ?? "").trim().toUpperCase(),
          line,
        };
      }
      const parsed = parseFortranScript(text);
      const first = parsed[0];
      if (first?.kind === "call") {
        return { kind: "call", subroutine: first.subroutine, args: first.args, rawArgs, line };
      }
      return {
        kind: "call",
        subroutine: subName,
        args: rawArgs.map(parseFortranExprText),
        rawArgs,
        line,
      };
    }

    const scriptStmts = parseFortranScript(text);
    const s = scriptStmts[0];
    if (!s) return null;
    switch (s.kind) {
      case "assign":
        return { kind: "assign", target: s.target, expr: s.expr, line };
      case "allocate":
        return { kind: "allocate", items: s.items, line };
      case "deallocate":
        return { kind: "deallocate", names: s.names, line };
      case "exit":
        return { kind: "exit", line };
      case "cycle":
        return { kind: "cycle", line };
      case "return":
        return { kind: "return", line };
      case "call":
        return {
          kind: "call",
          subroutine: s.subroutine,
          args: s.args,
          rawArgs: s.args.map((a) => (a.kind === "var" ? a.name : "")),
          line,
        };
      default:
        return null;
    }
  }

  function parseBlock(stopTokens: readonly ("endif" | "else" | "enddo")[]): {
    stmts: FortranCfgStmt[];
    stoppedBy: string | null;
  } {
    const out: FortranCfgStmt[] = [];

    while (cursor < rawRecs.length) {
      const rec = rawRecs[cursor];
      if (!rec) break;
      const t = rec.text;

      if (stopTokens.includes("endif") && /^END\s*IF\b/i.test(t)) {
        cursor++;
        return { stmts: out, stoppedBy: "endif" };
      }
      if (stopTokens.includes("else") && /^ELSE\s*IF\s*\(/i.test(t)) {
        return { stmts: out, stoppedBy: "elseif" };
      }
      if (stopTokens.includes("else") && /^ELSE\b/i.test(t)) {
        cursor++;
        return { stmts: out, stoppedBy: "else" };
      }
      if (stopTokens.includes("enddo") && /^END\s*DO\b/i.test(t)) {
        cursor++;
        return { stmts: out, stoppedBy: "enddo" };
      }
      if (/^END\s*(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.test(t)) {
        cursor++;
        return { stmts: out, stoppedBy: "endunit" };
      }

      // Block IF / Single-line IF (balanced parentheses so `IF (ALLOCATED(x)) DEALLOCATE(x)` splits cleanly)
      const ifStartM = /^(?:ELSE\s*)?IF\s*\(/i.exec(t);
      if (ifStartM) {
        let depth = 1;
        let quote: string | null = null;
        let closeIdx = -1;
        for (let ci = ifStartM[0].length; ci < t.length; ci++) {
          const ch = t[ci] ?? "";
          if (quote) {
            if (ch === quote) quote = null;
            continue;
          }
          if (ch === "'" || ch === '"') {
            quote = ch;
          } else if (ch === "(") {
            depth++;
          } else if (ch === ")") {
            depth--;
            if (depth === 0) {
              closeIdx = ci;
              break;
            }
          }
        }
        if (closeIdx !== -1) {
          const condText = t.slice(ifStartM[0].length, closeIdx);
          const rest = t.slice(closeIdx + 1).trim();
          cursor++;

          if (/^THEN\b/i.test(rest)) {
            const thenRes = parseBlock(["endif", "else"]);
            let elseBody: FortranCfgStmt[] = [];
            if (thenRes.stoppedBy === "else") {
              elseBody = parseBlock(["endif"]).stmts;
            } else if (thenRes.stoppedBy === "elseif") {
              const nextRec = rawRecs[cursor];
              if (nextRec) {
                const elseIfCondM = /^ELSE\s*IF\s*\((.+)\)\s*THEN\b/i.exec(nextRec.text);
                if (elseIfCondM && elseIfCondM[1]) {
                  cursor++;
                  const nestedThen = parseBlock(["endif", "else"]);
                  const nestedElse =
                    nestedThen.stoppedBy === "else"
                      ? parseBlock(["endif"]).stmts
                      : nestedThen.stoppedBy === "elseif"
                        ? parseBlock(["endif"]).stmts
                        : [];
                  elseBody = [
                    {
                      kind: "if",
                      condition: parseFortranExprText(elseIfCondM[1]),
                      thenBody: nestedThen.stmts,
                      elseBody: nestedElse,
                      line: nextRec.line,
                    },
                  ];
                }
              }
            }
            out.push({
              kind: "if",
              condition: parseFortranExprText(condText),
              thenBody: thenRes.stmts,
              elseBody,
              line: rec.line,
            });
            continue;
          }

          // Single-line IF (cond) stmt
          if (rest.length > 0) {
            const inner = parseLeafLine(rest, rec.line);
            out.push({
              kind: "if",
              condition: parseFortranExprText(condText),
              thenBody: inner ? [inner] : [],
              elseBody: [],
              line: rec.line,
            });
          }
          continue;
        }
      }

      // DO WHILE (cond)
      const doWhileM = /^DO\s+(?:\d+\s+)?WHILE\s*\((.+)\)\s*$/i.exec(t);
      if (doWhileM && doWhileM[1]) {
        cursor++;
        const bodyRes = parseBlock(["enddo"]);
        out.push({
          kind: "doWhile",
          condition: parseFortranExprText(doWhileM[1]),
          body: bodyRes.stmts,
          line: rec.line,
        });
        continue;
      }

      // DO var = start, end [, step]
      const doM = /^DO\s+(?:\d+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i.exec(t);
      if (doM && doM[1] && doM[2]) {
        cursor++;
        const bounds = splitCommaTopLevel(doM[2]);
        const startExpr = parseFortranExprText(bounds[0] ?? "1");
        const endExpr = parseFortranExprText(bounds[1] ?? "1");
        const stepExpr = bounds[2] ? parseFortranExprText(bounds[2]) : undefined;
        const bodyRes = parseBlock(["enddo"]);
        out.push({
          kind: "do",
          loopVar: doM[1],
          startExpr,
          endExpr,
          ...(stepExpr !== undefined ? { stepExpr } : {}),
          body: bodyRes.stmts,
          line: rec.line,
        });
        continue;
      }

      cursor++;
      const leaf = parseLeafLine(t, rec.line);
      if (leaf) out.push(leaf);
    }

    return { stmts: out, stoppedBy: null };
  }

  return parseBlock([]).stmts;
}

// =============================================================================
// GenericCFG Lowerer
// =============================================================================

/**
 * Lowers a parsed Fortran routine (or source string) into a `@modelscript/runtime` `GenericCFG`.
 */
export function lowerFortranRoutineToCfg(source: string, routineName?: string): FortranCfgLoweringResult {
  const hasDirectives = /^\s*#/m.test(source) || /\$#DIM/i.test(source);
  const prep = hasDirectives ? preprocessFortranSegment(source) : null;
  const cleanSource = prep ? prep.lines.join("\n") : source;
  const lines = cleanSource.split(/\r?\n/);

  const moduleAst = parseFortranModule(cleanSource);
  const selectedUnit =
    (routineName ? moduleAst.units.get(routineName.toUpperCase()) : undefined) ?? moduleAst.entryUnit;

  const unitAttrs = extractUnitAttributes(lines, selectedUnit);
  const stmts = parseStructuredUnitStmts(lines, selectedUnit);

  const cfg = new GenericCFG();
  const entry = cfg.createBlock("entry");
  const funcExit = cfg.createBlock(`func_exit_${unitAttrs.name}`);
  cfg.exitBlockIds.add(funcExit.id);

  entry.addInstruction(
    cfg.createInstruction("f_func_enter", unitAttrs.name, [unitAttrs.name], {
      unit: unitAttrs,
      line: selectedUnit.startLine,
    }),
  );

  for (const paramName of unitAttrs.params) {
    entry.addInstruction(
      cfg.createInstruction("f_param", paramName, [paramName], {
        intent: unitAttrs.intentByVar.get(paramName),
        isPointer: unitAttrs.pointers.has(paramName),
        isAllocatable: unitAttrs.allocatables.has(paramName),
        isTarget: unitAttrs.targets.has(paramName),
        line: selectedUnit.startLine,
      }),
    );
  }

  for (const localName of unitAttrs.locals) {
    entry.addInstruction(
      cfg.createInstruction("f_decl", localName, [localName], {
        isPointer: unitAttrs.pointers.has(localName),
        isAllocatable: unitAttrs.allocatables.has(localName),
        isTarget: unitAttrs.targets.has(localName),
        line: selectedUnit.startLine,
      }),
    );
  }

  interface LoopTarget {
    breakTarget: number;
    continueTarget: number;
  }
  const loopStack: LoopTarget[] = [];

  function lowerList(list: readonly FortranCfgStmt[], cur: BasicBlock | null): BasicBlock | null {
    let current = cur;
    for (const stmt of list) {
      if (current === null) break;
      current = lowerStmt(stmt, current);
    }
    return current;
  }

  function lowerStmt(stmt: FortranCfgStmt, cur: BasicBlock): BasicBlock | null {
    switch (stmt.kind) {
      case "assign": {
        const targetName =
          stmt.target.type === "var"
            ? stmt.target.name
            : stmt.target.type === "port"
              ? `$${stmt.target.portName}`
              : stmt.target.type === "array"
                ? stmt.target.name
                : stmt.target.array.toUpperCase();
        cur.addInstruction(
          cfg.createInstruction("f_assign", targetName, [stmt.expr, stmt.target], {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;
      }

      case "allocate":
        cur.addInstruction(
          cfg.createInstruction("f_allocate", undefined, stmt.items, {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "deallocate":
        cur.addInstruction(
          cfg.createInstruction("f_deallocate", undefined, stmt.names, {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "moveAlloc":
        cur.addInstruction(
          cfg.createInstruction("f_move_alloc", stmt.to, [stmt.from, stmt.to], {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "pointerAssign":
        cur.addInstruction(
          cfg.createInstruction("f_pointer_assign", stmt.pointer, [stmt.target, stmt.isNull], {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "nullify":
        cur.addInstruction(
          cfg.createInstruction("f_nullify", undefined, stmt.names, {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "open":
        cur.addInstruction(
          cfg.createInstruction("f_open", stmt.unit, [stmt.unit, stmt.action], {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "close":
        cur.addInstruction(
          cfg.createInstruction("f_close", stmt.unit, [stmt.unit], {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "io":
        cur.addInstruction(
          cfg.createInstruction("f_io", stmt.unit, [stmt.op, stmt.unit], {
            stmt,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "call":
        cur.addInstruction(
          cfg.createInstruction("f_call", stmt.subroutine, stmt.args, {
            stmt,
            rawArgs: stmt.rawArgs,
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        return cur;

      case "if": {
        const thenBlock = cfg.createBlock("if_then");
        const elseBlock = stmt.elseBody.length > 0 ? cfg.createBlock("if_else") : null;
        cfg.addEdge(cur.id, thenBlock.id, CFGEdgeKind.TrueBranch, stmt.condition);

        if (elseBlock) {
          cfg.addEdge(cur.id, elseBlock.id, CFGEdgeKind.FalseBranch, stmt.condition);
          const thenEnd = lowerList(stmt.thenBody, thenBlock);
          const elseEnd = lowerList(stmt.elseBody, elseBlock);
          if (thenEnd === null && elseEnd === null) return null;
          const joinBlock = cfg.createBlock("if_join");
          if (thenEnd !== null) cfg.addEdge(thenEnd.id, joinBlock.id, CFGEdgeKind.Normal);
          if (elseEnd !== null) cfg.addEdge(elseEnd.id, joinBlock.id, CFGEdgeKind.Normal);
          return joinBlock;
        }

        const joinBlock = cfg.createBlock("if_join");
        cfg.addEdge(cur.id, joinBlock.id, CFGEdgeKind.FalseBranch, stmt.condition);
        const thenEnd = lowerList(stmt.thenBody, thenBlock);
        if (thenEnd !== null) cfg.addEdge(thenEnd.id, joinBlock.id, CFGEdgeKind.Normal);
        return joinBlock;
      }

      case "do": {
        cur.addInstruction(
          cfg.createInstruction("f_assign", stmt.loopVar, [stmt.startExpr, { type: "var", name: stmt.loopVar }], {
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        const headerBlock = cfg.createBlock("do_header");
        const bodyBlock = cfg.createBlock("do_body");
        const stepBlock = cfg.createBlock("do_step");
        const exitBlock = cfg.createBlock("do_exit");

        cfg.addEdge(cur.id, headerBlock.id, CFGEdgeKind.Normal);
        const condExpr: FortranExpr = {
          kind: "binary",
          op: "<=",
          left: { kind: "var", name: stmt.loopVar },
          right: stmt.endExpr,
        };
        cfg.addEdge(headerBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, condExpr);
        cfg.addEdge(headerBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, condExpr);

        loopStack.push({ breakTarget: exitBlock.id, continueTarget: stepBlock.id });
        const bodyEnd = lowerList(stmt.body, bodyBlock);
        loopStack.pop();

        if (bodyEnd !== null) cfg.addEdge(bodyEnd.id, stepBlock.id, CFGEdgeKind.Normal);
        const stepExpr: FortranExpr = stmt.stepExpr ?? { kind: "number", value: 1 };
        stepBlock.addInstruction(
          cfg.createInstruction(
            "f_assign",
            stmt.loopVar,
            [
              {
                kind: "binary",
                op: "+",
                left: { kind: "var", name: stmt.loopVar },
                right: stepExpr,
              },
              { type: "var", name: stmt.loopVar },
            ],
            { astNodeId: stmt.line, line: stmt.line },
          ),
        );
        cfg.addEdge(stepBlock.id, headerBlock.id, CFGEdgeKind.Normal);
        return exitBlock;
      }

      case "doWhile": {
        const headerBlock = cfg.createBlock("do_while_header");
        const bodyBlock = cfg.createBlock("do_while_body");
        const exitBlock = cfg.createBlock("do_while_exit");

        cfg.addEdge(cur.id, headerBlock.id, CFGEdgeKind.Normal);
        cfg.addEdge(headerBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, stmt.condition);
        cfg.addEdge(headerBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, stmt.condition);

        loopStack.push({ breakTarget: exitBlock.id, continueTarget: headerBlock.id });
        const bodyEnd = lowerList(stmt.body, bodyBlock);
        loopStack.pop();

        if (bodyEnd !== null) cfg.addEdge(bodyEnd.id, headerBlock.id, CFGEdgeKind.Normal);
        return exitBlock;
      }

      case "exit": {
        const top = loopStack[loopStack.length - 1];
        if (top) cfg.addEdge(cur.id, top.breakTarget, CFGEdgeKind.Normal);
        return null;
      }

      case "cycle": {
        const top = loopStack[loopStack.length - 1];
        if (top) cfg.addEdge(cur.id, top.continueTarget, CFGEdgeKind.Normal);
        return null;
      }

      case "return":
        cur.addInstruction(
          cfg.createInstruction("f_return", unitAttrs.returnVar, [], {
            astNodeId: stmt.line,
            line: stmt.line,
          }),
        );
        cfg.addEdge(cur.id, funcExit.id, CFGEdgeKind.Return);
        return null;
    }
  }

  const bodyEnd = lowerList(stmts, entry);
  if (bodyEnd !== null) {
    cfg.addEdge(bodyEnd.id, funcExit.id, CFGEdgeKind.Normal);
  }
  funcExit.addInstruction(
    cfg.createInstruction("f_func_exit", unitAttrs.name, [unitAttrs.name], {
      line: selectedUnit.endLine,
    }),
  );

  return {
    cfg,
    unit: unitAttrs,
    stmts,
    moduleAst,
  };
}

// =============================================================================
// ReducedProduct Transfer Functions (Intervals + KnownBits + Memory + Typestate)
// =============================================================================

export interface FortranCfgTransferFunctions {
  instructionTransfer: InstructionTransferFunction;
  edgeTransfer: EdgeTransferFunction;
  getTypestateViolations(): readonly TypestateViolation[];
}

export function createFortranCfgTransferFunctions(unit: FortranUnitAttributes): FortranCfgTransferFunctions {
  const knownBitsDomain = new KnownBitsDomain(32);
  const typestateDomain = new TypestateDomain();
  const recordedTsViolations: TypestateViolation[] = [];
  const seenTsKeys = new Set<string>();

  function withAll(
    base: ReducedProductState,
    patch: {
      intervals?: ReducedProductState["intervals"] | undefined;
      arraySegments?: ReducedProductState["arraySegments"] | undefined;
      memory?: ReducedProductState["memory"] | undefined;
      knownBits?: ReducedProductState["knownBits"] | undefined;
      typestate?: ReducedProductState["typestate"] | undefined;
      isBottomState?: boolean | undefined;
    },
  ): ReducedProductState {
    return new ReducedProductState(
      patch.intervals ?? base.intervals,
      base.octagon,
      base.varIndices,
      patch.arraySegments ?? base.arraySegments,
      patch.isBottomState ?? base.isBottomState,
      base.tvpi,
      patch.memory ?? base.memory,
      patch.knownBits ?? base.knownBits,
      patch.typestate ?? base.typestate,
    );
  }

  function recordTsViolations(
    violations: readonly TypestateViolation[],
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): void {
    for (const v of violations) {
      const key = `${v.protocol}:${v.resourceId}:${v.op}:${v.message}`;
      if (!seenTsKeys.has(key)) {
        seenTsKeys.add(key);
        recordedTsViolations.push(v);
      }
      collector({
        instId,
        category:
          v.rule === "MISRA-C-22.2" || v.op === "free"
            ? "double_free"
            : v.message.includes("NULL")
              ? "null_dereference"
              : "use_after_free",
        verdict: v.kind === "definite" ? "definite_bug" : "potential_bug",
        description: `[${v.rule}] ${v.message}`,
      });
    }
  }

  function evalKnownBitsExpr(expr: FortranExpr, state: ReducedProductState): KnownBitsValue {
    const w = 32;
    switch (expr.kind) {
      case "number":
        return Number.isInteger(expr.value)
          ? KnownBitsValue.const(BigInt(Math.trunc(expr.value)), w)
          : KnownBitsValue.top(w);
      case "boolean":
        return KnownBitsValue.const(expr.value ? 1n : 0n, w);
      case "var": {
        const kb = state.knownBits.get(expr.name.toUpperCase());
        return kb.width === w ? kb : kb.zeroExtend(w);
      }
      case "unary": {
        const inner = evalKnownBitsExpr(expr.expr, state);
        return expr.op === "-" ? inner.neg() : KnownBitsValue.top(w);
      }
      case "binary": {
        const l = evalKnownBitsExpr(expr.left, state);
        const r = evalKnownBitsExpr(expr.right, state);
        if (expr.op === "+") return l.add(r);
        if (expr.op === "-") return l.sub(r);
        return KnownBitsValue.top(w);
      }
      case "math": {
        const fn = expr.func.toLowerCase();
        const a0 = expr.args[0] ? evalKnownBitsExpr(expr.args[0], state) : KnownBitsValue.top(w);
        const a1 = expr.args[1] ? evalKnownBitsExpr(expr.args[1], state) : KnownBitsValue.top(w);
        if (fn === "iand") return a0.and(a1);
        if (fn === "ior") return a0.or(a1);
        if (fn === "ieor") return a0.xor(a1);
        if (fn === "not") return a0.not();
        if (fn === "ishft" || fn === "lshift") return a0.shl(a1);
        if (fn === "rshift") return a0.shr(a1, false);
        return KnownBitsValue.top(w);
      }
      case "arrayAccess": {
        const fn = expr.name.toLowerCase();
        if (
          fn === "iand" ||
          fn === "ior" ||
          fn === "ieor" ||
          fn === "not" ||
          fn === "ishft" ||
          fn === "lshift" ||
          fn === "rshift"
        ) {
          const arg0Sub = expr.subscripts[0];
          const arg1Sub = expr.subscripts[1];
          const a0 = arg0Sub?.kind === "index" ? evalKnownBitsExpr(arg0Sub.expr, state) : KnownBitsValue.top(w);
          const a1 = arg1Sub?.kind === "index" ? evalKnownBitsExpr(arg1Sub.expr, state) : KnownBitsValue.top(w);
          if (fn === "iand") return a0.and(a1);
          if (fn === "ior") return a0.or(a1);
          if (fn === "ieor") return a0.xor(a1);
          if (fn === "not") return a0.not();
          if (fn === "ishft" || fn === "lshift") return a0.shl(a1);
          return a0.shr(a1, false);
        }
        return KnownBitsValue.top(w);
      }
      default:
        return KnownBitsValue.top(w);
    }
  }

  function evalIntervalExpr(
    expr: FortranExpr,
    state: ReducedProductState,
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): NumericalInterval {
    switch (expr.kind) {
      case "number":
        return NumericalInterval.const(expr.value);
      case "boolean":
        return NumericalInterval.const(expr.value ? 1 : 0);
      case "var":
        return state.intervals.get(expr.name.toUpperCase());
      case "unary": {
        const inner = evalIntervalExpr(expr.expr, state, instId, collector);
        return expr.op === "-" ? new NumericalInterval(-inner.high, -inner.low) : inner;
      }
      case "binary": {
        const l = evalIntervalExpr(expr.left, state, instId, collector);
        const r = evalIntervalExpr(expr.right, state, instId, collector);
        if (expr.op === "+") return l.add(r);
        if (expr.op === "-") return l.sub(r);
        if (expr.op === "*") return l.mul(r);
        if (expr.op === "/") {
          if (r.canBeZero()) {
            collector({
              instId,
              category: "division_by_zero",
              verdict: r.isDefiniteZero() ? "definite_bug" : "potential_bug",
              description: `Potential division by zero: divisor interval [${r.low}, ${r.high}] includes 0.`,
            });
            return NumericalInterval.TOP;
          }
          return l.div(r).result;
        }
        return NumericalInterval.TOP;
      }
      case "math": {
        const fn = expr.func.toLowerCase();
        if (
          fn === "iand" ||
          fn === "ior" ||
          fn === "ieor" ||
          fn === "not" ||
          fn === "ishft" ||
          fn === "lshift" ||
          fn === "rshift"
        ) {
          const kb = evalKnownBitsExpr(expr, state);
          return kb.isTop() ? NumericalInterval.TOP : kb.toNumericalInterval(false);
        }
        return NumericalInterval.TOP;
      }
      case "arrayAccess": {
        const fn = expr.name.toLowerCase();
        if (
          fn === "iand" ||
          fn === "ior" ||
          fn === "ieor" ||
          fn === "not" ||
          fn === "ishft" ||
          fn === "lshift" ||
          fn === "rshift"
        ) {
          const kb = evalKnownBitsExpr(expr, state);
          return kb.isTop() ? NumericalInterval.TOP : kb.toNumericalInterval(false);
        }
        const arrUpper = expr.name.toUpperCase();
        const seg = state.arraySegments.get(arrUpper);
        if (seg && seg.length.high === 0) {
          collector({
            instId,
            category: "use_after_free",
            verdict: "definite_bug",
            description: `Access to unallocated/moved ALLOCATABLE array '${arrUpper}'.`,
          });
        }
        return seg ? seg.universalSummary : NumericalInterval.TOP;
      }
      default:
        return NumericalInterval.TOP;
    }
  }

  const instructionTransfer: InstructionTransferFunction = (
    inst: CFGInstruction,
    inState: ReducedProductState,
    collector: (check: RTECheckResult) => void,
  ): ReducedProductState => {
    if (inState.isBottom()) return inState;
    let state = inState.clone();
    if (state.typestate.isTopState) {
      state = withAll(state, { typestate: TypestateState.empty() });
    }

    switch (inst.op) {
      case "f_func_enter":
        return state;

      case "f_param":
      case "f_decl": {
        const nameUpper = (inst.targetVar ?? "").toUpperCase();
        if (!nameUpper) return state;
        const isAlloc = Boolean(inst.metadata?.["isAllocatable"]);
        const isPtr = Boolean(inst.metadata?.["isPointer"]);
        const isParam = inst.op === "f_param";

        let mem = state.memory;
        let arrays = state.arraySegments;
        if (isAlloc || isPtr) {
          const locId = isParam ? `param:${nameUpper}` : `alloc:${nameUpper}`;
          mem = mem
            .allocLocation(locId, isParam ? "param" : "heap", {
              liveness: isAlloc && !isParam ? "unallocated" : "alive",
            })
            .writeSlot(`stack:${nameUpper}`, ptrTo(locId, undefined, NumericalInterval.ZERO, false));
          if (isAlloc && !isParam) {
            const nextArr = new Map(arrays);
            const z = NumericalInterval.const(0);
            nextArr.set(
              nameUpper,
              new ArraySegmentState(
                z,
                NumericalInterval.BOTTOM,
                NumericalInterval.BOTTOM,
                NumericalInterval.BOTTOM,
                NumericalInterval.BOTTOM,
                [z],
              ),
            );
            arrays = nextArr;
          }
        } else {
          const locId = isParam ? `param:${nameUpper}` : `stack:${nameUpper}`;
          mem = mem.allocLocation(locId, isParam ? "param" : "stack", { liveness: "alive" });
        }
        return withAll(state, { memory: mem, arraySegments: arrays });
      }

      case "f_allocate": {
        const items = (inst.operands ?? []) as {
          name: string;
          dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[];
        }[];
        let mem = state.memory;
        let ts = state.typestate;
        const nextArrays = new Map(state.arraySegments);

        for (const item of items) {
          const arrUpper = item.name.toUpperCase();
          const dimIvs: NumericalInterval[] = [];
          let totalLen = 1;
          for (const d of item.dims) {
            const lo = d.lower ? evalIntervalExpr(d.lower, state, inst.id, collector) : NumericalInterval.const(1);
            const hi = evalIntervalExpr(d.upper, state, inst.id, collector);
            const dimIv = hi.sub(lo).add(NumericalInterval.const(1));
            const safeHi = Math.max(1, Number.isFinite(dimIv.high) ? Math.floor(dimIv.high) : 100);
            const safeLo = Math.max(1, Number.isFinite(dimIv.low) ? Math.floor(dimIv.low) : safeHi);
            dimIvs.push(new NumericalInterval(safeLo, safeHi));
            totalLen *= safeHi;
          }
          nextArrays.set(
            arrUpper,
            new ArraySegmentState(
              NumericalInterval.const(totalLen),
              NumericalInterval.ZERO,
              NumericalInterval.ZERO,
              NumericalInterval.ZERO,
              NumericalInterval.ZERO,
              dimIvs,
            ),
          );
          const allocId = `alloc:${arrUpper}`;
          mem = mem
            .allocLocation(allocId, "heap", { liveness: "alive" })
            .writeSlot(`stack:${arrUpper}`, ptrTo(allocId, undefined, NumericalInterval.ZERO, false));
          ts = typestateDomain.initResource(ts, allocId, HEAP_LEAK_PROTOCOL);
          const tr = typestateDomain.transition(ts, allocId, HEAP_LEAK_PROTOCOL, "malloc");
          ts = tr.state;
        }
        return withAll(state, { memory: mem, arraySegments: nextArrays, typestate: ts });
      }

      case "f_deallocate": {
        const names = (inst.operands ?? []) as string[];
        let mem = state.memory;
        let ts = state.typestate;
        const nextArrays = new Map(state.arraySegments);

        for (const rawName of names) {
          const arrUpper = rawName.toUpperCase();
          const ptr = mem.readSlot(`stack:${arrUpper}`);
          const freeRes = mem.freePointer(ptr);
          mem = freeRes.state;
          if (freeRes.doubleFree || freeRes.maybeDoubleFree) {
            collector({
              instId: inst.id,
              category: "double_free",
              verdict: freeRes.doubleFree ? "definite_bug" : "potential_bug",
              description: `Double DEALLOCATE of '${arrUpper}'.`,
            });
          }
          const allocId = `alloc:${arrUpper}`;
          if (ts.getResource(allocId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
            const tr = typestateDomain.transition(ts, allocId, HEAP_LEAK_PROTOCOL, "free");
            ts = tr.state;
            recordTsViolations(tr.violations, inst.id, collector);
          }
          const z = NumericalInterval.const(0);
          nextArrays.set(
            arrUpper,
            new ArraySegmentState(
              z,
              NumericalInterval.BOTTOM,
              NumericalInterval.BOTTOM,
              NumericalInterval.BOTTOM,
              NumericalInterval.BOTTOM,
              [z],
            ),
          );
        }
        return withAll(state, { memory: mem, arraySegments: nextArrays, typestate: ts });
      }

      case "f_move_alloc": {
        const fromUpper = String(inst.operands?.[0] ?? "").toUpperCase();
        const toUpper = String(inst.operands?.[1] ?? "").toUpperCase();
        if (!fromUpper || !toUpper) return state;

        let mem = state.memory;
        let ts = state.typestate;
        const nextArrays = new Map(state.arraySegments);

        const fromSeg = nextArrays.get(fromUpper);
        if (fromSeg) {
          nextArrays.set(toUpper, fromSeg);
        }
        const z = NumericalInterval.const(0);
        nextArrays.set(
          fromUpper,
          new ArraySegmentState(
            z,
            NumericalInterval.BOTTOM,
            NumericalInterval.BOTTOM,
            NumericalInterval.BOTTOM,
            NumericalInterval.BOTTOM,
            [z],
          ),
        );

        const fromPtr = mem.readSlot(`stack:${fromUpper}`);
        mem = mem.freePointer(fromPtr).state;
        const toAllocId = `alloc:${toUpper}`;
        mem = mem
          .allocLocation(toAllocId, "heap", { liveness: "alive" })
          .writeSlot(`stack:${toUpper}`, ptrTo(toAllocId, undefined, NumericalInterval.ZERO, false));

        const fromAllocId = `alloc:${fromUpper}`;
        if (ts.getResource(fromAllocId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
          ts = typestateDomain.transition(ts, fromAllocId, HEAP_LEAK_PROTOCOL, "free").state;
        }
        ts = typestateDomain.initResource(ts, toAllocId, HEAP_LEAK_PROTOCOL);
        ts = typestateDomain.transition(ts, toAllocId, HEAP_LEAK_PROTOCOL, "malloc").state;
        if (
          unit.params.includes(toUpper) ||
          unit.intentByVar.get(toUpper) === "out" ||
          unit.intentByVar.get(toUpper) === "inout" ||
          unit.returnVar === toUpper
        ) {
          ts = typestateDomain.addPointsTo(ts, "out:" + toUpper, toAllocId);
        }

        return withAll(state, { memory: mem, arraySegments: nextArrays, typestate: ts });
      }

      case "f_pointer_assign": {
        const ptrUpper = (inst.targetVar ?? "").toUpperCase();
        const targetUpper = String(inst.operands?.[0] ?? "").toUpperCase();
        const isNull = Boolean(inst.operands?.[1]);
        if (!ptrUpper) return state;

        let mem = state.memory;
        const ptrVal = isNull
          ? ptrNull()
          : mem.locations.has(`alloc:${targetUpper}`)
            ? ptrTo(`alloc:${targetUpper}`, undefined, NumericalInterval.ZERO, false)
            : mem.addressOf(`stack:${targetUpper}`);
        mem = mem.writeSlot(`stack:${ptrUpper}`, ptrVal);
        return withAll(state, { memory: mem });
      }

      case "f_nullify": {
        const names = (inst.operands ?? []) as string[];
        let mem = state.memory;
        for (const n of names) {
          mem = mem.writeSlot(`stack:${n.toUpperCase()}`, ptrNull());
        }
        return withAll(state, { memory: mem });
      }

      case "f_open": {
        const unitId = String(inst.operands?.[0] ?? inst.targetVar ?? "");
        const action = String(inst.operands?.[1] ?? "readwrite");
        const op = action === "read" ? "fopen_r" : action === "write" ? "fopen_w" : "fopen_rw";
        const ts = typestateDomain.initResource(state.typestate, unitId, FILE_PROTOCOL);
        const tr = typestateDomain.transition(ts, unitId, FILE_PROTOCOL, op);
        recordTsViolations(tr.violations, inst.id, collector);
        return withAll(state, { typestate: tr.state });
      }

      case "f_close": {
        const unitId = String(inst.operands?.[0] ?? inst.targetVar ?? "");
        const tr = typestateDomain.transition(state.typestate, unitId, FILE_PROTOCOL, "fclose");
        recordTsViolations(tr.violations, inst.id, collector);
        return withAll(state, { typestate: tr.state });
      }

      case "f_io": {
        const op = String(inst.operands?.[0] ?? "read") === "write" ? "fwrite" : "fread";
        const unitId = String(inst.operands?.[1] ?? inst.targetVar ?? "");
        const tr = typestateDomain.transition(state.typestate, unitId, FILE_PROTOCOL, op);
        recordTsViolations(tr.violations, inst.id, collector);
        return withAll(state, { typestate: tr.state });
      }

      case "f_assign": {
        const expr = inst.operands?.[0] as FortranExpr | undefined;
        const target = inst.operands?.[1] as Extract<FortranStmt, { kind: "assign" }>["target"] | undefined;
        if (!expr || !target) return state;

        if (target.type === "array") {
          const arrUpper = target.name.toUpperCase();
          const seg = state.arraySegments.get(arrUpper);
          if (seg && seg.length.high === 0) {
            collector({
              instId: inst.id,
              category: "use_after_free",
              verdict: "definite_bug",
              description: `Write to unallocated/deallocated/moved array '${arrUpper}'.`,
            });
          }
        }

        const valIv = evalIntervalExpr(expr, state, inst.id, collector);
        const targetUpper = (inst.targetVar ?? "").toUpperCase();
        if (!targetUpper) return state;

        const kbVal = evalKnownBitsExpr(expr, state);
        let nextKb = state.knownBits;
        if (!kbVal.isTop()) {
          nextKb = nextKb.set(targetUpper, kbVal);
        } else if (
          Number.isFinite(valIv.low) &&
          Number.isFinite(valIv.high) &&
          valIv.low === valIv.high &&
          Number.isInteger(valIv.low) &&
          valIv.low >= 0
        ) {
          nextKb = knownBitsDomain.assignConst(nextKb, targetUpper, BigInt(valIv.low), 32);
        } else {
          nextKb = nextKb.set(targetUpper, KnownBitsValue.top(32));
        }

        const octIdx = state.varIndices.get(targetUpper);
        if (octIdx !== undefined && octIdx < state.octagon.numVars) {
          state.octagon.forget(octIdx);
        }
        for (const pairKey of Array.from(state.tvpi.pairs.keys())) {
          const [u, v] = pairKey.split("|");
          if (u === targetUpper || v === targetUpper) {
            state.tvpi.pairs.delete(pairKey);
          }
        }

        return withAll(state, {
          intervals: state.intervals.set(targetUpper, valIv),
          knownBits: nextKb,
        }).reduce();
      }

      case "f_return": {
        let ts = state.typestate;
        if (unit.returnVar) {
          const ptrVal = state.memory.readSlot(`stack:${unit.returnVar}`);
          const escapedStack = state.memory.findEscapingStackLocations(ptrVal);
          if (escapedStack.length > 0) {
            collector({
              instId: inst.id,
              category: "stack_escape",
              verdict: "definite_bug",
              description: `Pointer return '${unit.returnVar}' escapes local target '${escapedStack[0] ?? ""}'.`,
            });
          }
          const allocId = `alloc:${unit.returnVar}`;
          if (ts.getResource(allocId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
            ts = typestateDomain.addPointsTo(ts, "return", allocId);
          }
        }
        return withAll(state, { typestate: ts });
      }

      case "f_func_exit": {
        let ts = state.typestate;
        for (const p of unit.params) {
          const intent = unit.intentByVar.get(p);
          if (intent === "out" || intent === "inout") {
            const allocId = `alloc:${p}`;
            if (ts.getResource(allocId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
              ts = typestateDomain.addPointsTo(ts, `out:${p}`, allocId);
            }
          }
        }
        const violations = typestateDomain.checkScopeExit(ts);
        recordTsViolations(violations, inst.id, collector);
        return withAll(state, { typestate: ts });
      }

      default:
        return state;
    }
  };

  const edgeTransfer: EdgeTransferFunction = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
    if (outState.isBottom()) return outState;
    if (edge.kind !== CFGEdgeKind.TrueBranch && edge.kind !== CFGEdgeKind.FalseBranch) {
      return outState;
    }
    const cond = edge.conditionExpr as FortranExpr | undefined;
    if (!cond || cond.kind !== "binary") return outState;

    const isTrue = edge.kind === CFGEdgeKind.TrueBranch;
    if (cond.left.kind === "var" && cond.right.kind === "number") {
      const vUpper = cond.left.name.toUpperCase();
      const c = cond.right.value;
      const cur = outState.intervals.get(vUpper);
      let mask = NumericalInterval.TOP;
      if ((cond.op === "<=" && isTrue) || (cond.op === ">" && !isTrue)) {
        mask = new NumericalInterval(-Infinity, c);
      } else if ((cond.op === "<" && isTrue) || (cond.op === ">=" && !isTrue)) {
        mask = new NumericalInterval(-Infinity, Number.isInteger(c) ? c - 1 : c);
      } else if ((cond.op === ">=" && isTrue) || (cond.op === "<" && !isTrue)) {
        mask = new NumericalInterval(c, Infinity);
      } else if ((cond.op === ">" && isTrue) || (cond.op === "<=" && !isTrue)) {
        mask = new NumericalInterval(Number.isInteger(c) ? c + 1 : c, Infinity);
      }
      const met = cur.meet(mask);
      if (met.isBottom()) return ReducedProductState.bottom(outState.octagon.numVars);
      return withAll(outState, { intervals: outState.intervals.set(vUpper, met) }).reduce();
    }
    if (cond.left.kind === "var" && cond.right.kind === "var") {
      const lUpper = cond.left.name.toUpperCase();
      const rUpper = cond.right.name.toUpperCase();
      const lCur = outState.intervals.get(lUpper);
      const rCur = outState.intervals.get(rUpper);
      let lMask = NumericalInterval.TOP;
      let rMask = NumericalInterval.TOP;
      if ((cond.op === "<=" && isTrue) || (cond.op === ">" && !isTrue)) {
        lMask = new NumericalInterval(-Infinity, rCur.high);
        rMask = new NumericalInterval(lCur.low, Infinity);
      } else if ((cond.op === "<" && isTrue) || (cond.op === ">=" && !isTrue)) {
        lMask = new NumericalInterval(-Infinity, Number.isInteger(rCur.high) ? rCur.high - 1 : rCur.high);
        rMask = new NumericalInterval(Number.isInteger(lCur.low) ? lCur.low + 1 : lCur.low, Infinity);
      } else if ((cond.op === ">=" && isTrue) || (cond.op === "<" && !isTrue)) {
        lMask = new NumericalInterval(rCur.low, Infinity);
        rMask = new NumericalInterval(-Infinity, lCur.high);
      } else if ((cond.op === ">" && isTrue) || (cond.op === "<=" && !isTrue)) {
        lMask = new NumericalInterval(Number.isInteger(rCur.low) ? rCur.low + 1 : rCur.low, Infinity);
        rMask = new NumericalInterval(-Infinity, Number.isInteger(lCur.high) ? lCur.high - 1 : lCur.high);
      }
      const lMet = lCur.meet(lMask);
      const rMet = rCur.meet(rMask);
      if (lMet.isBottom() || rMet.isBottom()) {
        return ReducedProductState.bottom(outState.octagon.numVars);
      }
      let nextIv = outState.intervals.set(lUpper, lMet);
      nextIv = nextIv.set(rUpper, rMet);
      return withAll(outState, { intervals: nextIv }).reduce();
    }
    return outState;
  };

  return {
    instructionTransfer,
    edgeTransfer,
    getTypestateViolations: () => recordedTsViolations,
  };
}

// =============================================================================
// Ownership & Borrow Analyzer Driver for Fortran
// =============================================================================

/**
 * Analyzes Fortran ownership & borrow semantics using `OwnershipBorrowAnalyzer`:
 *  - `MOVE_ALLOC(from, to)`: transfers ownership from `from` to `to`; subsequent use
 *    or deallocation of `from` is flagged as `OWNERSHIP_USE_AFTER_MOVE`.
 *  - `INTENT(INOUT)` / `INTENT(OUT)` aliasing in `CALL sub(x, x)` or via `POINTER => TARGET`:
 *    flagged as `OWNERSHIP_MUT_ALIAS`.
 *  - `POINTER => local_target` escaping via `FUNCTION` result or `INTENT(OUT)` dummy arg:
 *    flagged as `OWNERSHIP_DANGLING_BORROW`.
 *  - Un-deallocated local `ALLOCATABLE`s or local `ALLOCATE`d `POINTER`s at routine exit:
 *    flagged as `OWNERSHIP_LEAK`.
 */
export function analyzeFortranOwnershipAndBorrows(
  source: string,
  routineName?: string,
  options: FortranCfgOwnershipOptions = {},
): FortranOwnershipAnalysisResult {
  const lowered = lowerFortranRoutineToCfg(source, routineName);
  const { unit, stmts, moduleAst } = lowered;

  const paramSpecs: OwnershipParamSpec[] = unit.params.map((p) => ({
    name: p,
    origin: "param",
  }));
  const analyzer = new OwnershipBorrowAnalyzer(paramSpecs);

  // Seed local non-allocatable targets as stack allocations, and track unallocated allocatables.
  const unallocatedLocals = new Set<string>();
  for (const localName of unit.locals) {
    if (unit.allocatables.has(localName) || unit.pointers.has(localName)) {
      unallocatedLocals.add(localName);
    } else {
      analyzer.applyEvent({
        kind: "alloc",
        variable: localName,
        origin: "stack",
        line: unit.signature.args.length + 1,
      });
    }
  }

  let maxLine = 1;
  function bumpLine(line: number): number {
    if (line > maxLine) maxLine = line;
    return line;
  }

  function resolveCalleeIntents(calleeUpper: string, argCount: number): readonly FortranIntent[] {
    const custom = options.calleeIntents?.[calleeUpper];
    if (custom) return custom;
    const sameFile = moduleAst.units.get(calleeUpper);
    const ext = sameFile ?? options.externalUnits?.get(calleeUpper);
    if (ext) {
      const attrs = extractUnitAttributes(source.split(/\r?\n/), ext);
      return ext.signature.args.map((a) => attrs.intentByVar.get(a.toUpperCase()) ?? "inout");
    }
    // Unknown external subroutine: conservatively treat dummy args as mutable (`inout`)
    return Array.from({ length: argCount }, () => "inout" as const);
  }

  function extractAllocatedGuard(expr: FortranExpr): { varName: string; negated: boolean } | null {
    if (expr.kind === "unary" && expr.op === "!") {
      const inner = extractAllocatedGuard(expr.expr);
      return inner ? { varName: inner.varName, negated: !inner.negated } : null;
    }
    if (expr.kind === "math" && expr.func.toUpperCase() === "ALLOCATED" && expr.args[0]?.kind === "var") {
      return { varName: expr.args[0].name.toUpperCase(), negated: false };
    }
    if (
      expr.kind === "arrayAccess" &&
      expr.name.toUpperCase() === "ALLOCATED" &&
      expr.subscripts[0]?.kind === "index" &&
      expr.subscripts[0].expr.kind === "var"
    ) {
      return { varName: expr.subscripts[0].expr.name.toUpperCase(), negated: false };
    }
    return null;
  }

  function visitExprReads(expr: FortranExpr, runner: OwnershipBorrowAnalyzer, line: number): void {
    switch (expr.kind) {
      case "var": {
        const vUpper = expr.name.toUpperCase();
        if (unit.allocatables.has(vUpper) || unit.pointers.has(vUpper) || runner.getRecord(vUpper) !== undefined) {
          runner.applyEvent({ kind: "deref_read", variable: vUpper, line });
        }
        return;
      }
      case "arrayAccess": {
        const aUpper = expr.name.toUpperCase();
        if (aUpper === "ALLOCATED" || aUpper === "ASSOCIATED") {
          return;
        }
        if (unit.allocatables.has(aUpper) || unit.pointers.has(aUpper) || runner.getRecord(aUpper) !== undefined) {
          runner.applyEvent({ kind: "deref_read", variable: aUpper, line });
        }
        for (const sub of expr.subscripts) {
          if (sub.kind === "index") visitExprReads(sub.expr, runner, line);
          else {
            if (sub.start) visitExprReads(sub.start, runner, line);
            if (sub.end) visitExprReads(sub.end, runner, line);
            if (sub.stride) visitExprReads(sub.stride, runner, line);
          }
        }
        return;
      }
      case "binary":
        visitExprReads(expr.left, runner, line);
        visitExprReads(expr.right, runner, line);
        return;
      case "unary":
        visitExprReads(expr.expr, runner, line);
        return;
      case "math":
        if (expr.func.toUpperCase() === "ALLOCATED" || expr.func.toUpperCase() === "ASSOCIATED") {
          return;
        }
        for (const a of expr.args) visitExprReads(a, runner, line);
        return;
      case "arrayConstructor":
        for (const el of expr.elements) visitExprReads(el, runner, line);
        return;
      default:
        return;
    }
  }

  function emitExitEscapes(runner: OwnershipBorrowAnalyzer, line: number): void {
    if (unit.returnVar && (unit.pointers.has(unit.returnVar) || unit.allocatables.has(unit.returnVar))) {
      const rec = runner.getRecord(unit.returnVar);
      if (rec) {
        runner.applyEvent({ kind: "return_ref", variable: unit.returnVar, line });
      }
    }
    for (const p of unit.params) {
      const intent = unit.intentByVar.get(p);
      if ((intent === "out" || intent === "inout") && unit.pointers.has(p)) {
        const rec = runner.getRecord(p);
        if (rec?.borrowTarget !== undefined || rec?.origin === "heap") {
          runner.applyEvent({
            kind: "escape",
            variable: p,
            destination: "out_param",
            line,
          });
        }
      }
    }
  }

  function walkList(list: readonly FortranCfgStmt[], runner: OwnershipBorrowAnalyzer): boolean {
    for (const stmt of list) {
      const term = walkStmt(stmt, runner);
      if (term) return true;
    }
    return false;
  }

  function walkStmt(stmt: FortranCfgStmt, runner: OwnershipBorrowAnalyzer): boolean {
    const line = bumpLine(stmt.line);
    switch (stmt.kind) {
      case "allocate":
        for (const item of stmt.items) {
          const vUpper = item.name.toUpperCase();
          unallocatedLocals.delete(vUpper);
          runner.applyEvent({ kind: "alloc", variable: vUpper, origin: "heap", line });
        }
        return false;

      case "deallocate":
        for (const rawName of stmt.names) {
          const vUpper = rawName.toUpperCase();
          runner.applyEvent({ kind: "free", variable: vUpper, line });
        }
        return false;

      case "moveAlloc":
        unallocatedLocals.delete(stmt.to);
        runner.applyEvent({ kind: "move", from: stmt.from, to: stmt.to, line });
        return false;

      case "pointerAssign":
        unallocatedLocals.delete(stmt.pointer);
        if (stmt.isNull) {
          runner.applyEvent({ kind: "end_borrow", borrower: stmt.pointer, line });
        } else {
          if (unit.locals.has(stmt.target) && !runner.getRecord(stmt.target)) {
            runner.applyEvent({ kind: "alloc", variable: stmt.target, origin: "stack", line });
          }
          runner.applyEvent({
            kind: "mut_borrow",
            borrower: stmt.pointer,
            target: stmt.target,
            line,
          });
        }
        return false;

      case "nullify":
        for (const n of stmt.names) {
          runner.applyEvent({ kind: "end_borrow", borrower: n, line });
        }
        return false;

      case "assign": {
        visitExprReads(stmt.expr, runner, line);
        if (stmt.target.type === "var") {
          const tUpper = stmt.target.name.toUpperCase();
          if (unit.allocatables.has(tUpper) || unit.pointers.has(tUpper) || unit.params.includes(tUpper)) {
            runner.applyEvent({ kind: "deref_write", variable: tUpper, line });
          }
        } else if (stmt.target.type === "array") {
          const aUpper = stmt.target.name.toUpperCase();
          if (unit.allocatables.has(aUpper) || unit.pointers.has(aUpper) || unit.params.includes(aUpper)) {
            runner.applyEvent({ kind: "deref_write", variable: aUpper, line });
          }
        }
        return false;
      }

      case "call": {
        const subUpper = stmt.subroutine.toUpperCase();
        const intents = resolveCalleeIntents(subUpper, stmt.args.length);
        const callArgs: { variable: string; mutable: boolean }[] = [];

        stmt.args.forEach((arg, idx) => {
          const raw = stmt.rawArgs[idx]?.trim().toUpperCase() ?? "";
          const varName = arg.kind === "var" ? arg.name.toUpperCase() : /^[A-Z_][A-Z0-9_]*$/.test(raw) ? raw : null;
          if (varName) {
            const intent = intents[idx] ?? "inout";
            callArgs.push({
              variable: varName,
              mutable: intent === "inout" || intent === "out",
            });
          } else {
            visitExprReads(arg, runner, line);
          }
        });

        if (callArgs.length > 0) {
          runner.applyEvent({
            kind: "alias_call",
            callee: subUpper,
            args: callArgs,
            line,
          });
        }
        return false;
      }

      case "if": {
        visitExprReads(stmt.condition, runner, line);
        const allocGuard = extractAllocatedGuard(stmt.condition);
        const thenRunner = runner.clone();
        const elseRunner = runner.clone();
        if (allocGuard) {
          const unallocRunner = allocGuard.negated ? thenRunner : elseRunner;
          if (unallocRunner.getRecord(allocGuard.varName)?.state === "owned") {
            unallocRunner.applyEvent({ kind: "free", variable: allocGuard.varName, line });
          }
        }
        const thenTerm = walkList(stmt.thenBody, thenRunner);
        const elseTerm = stmt.elseBody.length > 0 ? walkList(stmt.elseBody, elseRunner) : false;

        if (thenTerm && elseTerm) {
          thenRunner.joinFrom(elseRunner);
          runner.copyStateFrom(thenRunner);
          return true;
        }
        if (thenTerm) {
          elseRunner.mergeViolationsFrom(thenRunner);
          runner.copyStateFrom(elseRunner);
          return false;
        }
        if (elseTerm) {
          thenRunner.mergeViolationsFrom(elseRunner);
          runner.copyStateFrom(thenRunner);
          return false;
        }
        thenRunner.joinFrom(elseRunner);
        runner.copyStateFrom(thenRunner);
        return false;
      }

      case "do": {
        visitExprReads(stmt.startExpr, runner, line);
        visitExprReads(stmt.endExpr, runner, line);
        const bodyRunner = runner.clone();
        walkList(stmt.body, bodyRunner);
        runner.joinFrom(bodyRunner);
        return false;
      }

      case "doWhile": {
        visitExprReads(stmt.condition, runner, line);
        const bodyRunner = runner.clone();
        walkList(stmt.body, bodyRunner);
        runner.joinFrom(bodyRunner);
        return false;
      }

      case "return":
        emitExitEscapes(runner, line);
        runner.applyEvent({ kind: "function_exit", line });
        return true;

      case "exit":
      case "cycle":
        return true;

      case "open":
      case "close":
      case "io":
        return false;
    }
  }

  const returned = walkList(stmts, analyzer);
  if (!returned) {
    emitExitEscapes(analyzer, maxLine);
    analyzer.applyEvent({ kind: "function_exit", line: maxLine });
  }

  const finalRes = analyzer.finalize(unit.name, paramSpecs, maxLine);
  return {
    routineName: unit.name,
    summary: finalRes.summary,
    violations: finalRes.violations,
  };
}

/**
 * Runs both CFG Fixpoint Verification (`GenericCFG` + `ReducedProductState` with
 * `KnownBitsDomain` & `TypestateDomain`) and `OwnershipBorrowAnalyzer` on Fortran source.
 */
export function verifyFortranCFGAndOwnership(
  source: string,
  routineName?: string,
  options: FortranCfgOwnershipOptions = {},
): FortranCfgVerificationResult {
  const cfgResult = lowerFortranRoutineToCfg(source, routineName);
  const { instructionTransfer, edgeTransfer, getTypestateViolations } = createFortranCfgTransferFunctions(
    cfgResult.unit,
  );

  let initialState = ReducedProductState.top(32);
  for (const [k, v] of Object.entries(cfgResult.moduleAst.moduleConstants)) {
    initialState = new ReducedProductState(
      initialState.intervals.set(k.toUpperCase(), NumericalInterval.const(v)),
      initialState.octagon,
      initialState.varIndices,
      initialState.arraySegments,
      false,
      initialState.tvpi,
      initialState.memory,
      initialState.knownBits,
      initialState.typestate,
    );
  }
  if (options.inputBounds) {
    for (const [k, [lo, hi]] of Object.entries(options.inputBounds)) {
      initialState = new ReducedProductState(
        initialState.intervals.set(k.toUpperCase(), new NumericalInterval(lo, hi)),
        initialState.octagon,
        initialState.varIndices,
        initialState.arraySegments,
        false,
        initialState.tvpi,
        initialState.memory,
        initialState.knownBits,
        initialState.typestate,
      );
    }
  }

  const solver = new FixpointSolver(cfgResult.cfg, instructionTransfer, [-1, 0, 1, 10, 100], 20, edgeTransfer);
  const summary = solver.solve(initialState);
  const ownership = analyzeFortranOwnershipAndBorrows(source, routineName, options);

  return {
    cfgResult,
    summary,
    ownership,
    typestateViolations: [...getTypestateViolations()],
  };
}
