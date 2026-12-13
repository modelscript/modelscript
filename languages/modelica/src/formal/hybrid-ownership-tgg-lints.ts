// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/hybrid-ownership-tgg-lints
 *
 * Modelica Niche Untapped Formal Engines (`M7827`–`M7829`):
 *   - `M7827` (`FORMAL_CPZ_HYBRID_BREACH`): `ConstrainedPolynomialZonotope` guarded hybrid
 *     mode-switching reachability over multi-mode `when`/`if` hybrid ODEs against `min`/`max` bounds.
 *   - `M7828` (`FORMAL_EXTERNAL_OWNERSHIP_SHAPE`): `OwnershipBorrowAnalyzer` (`OwnershipDomain`) +
 *     `ShapeDomain` over `external "C"` / pointer-handle `algorithm` blocks to detect
 *     use-after-move/free, aliasing conflicts, null/dangling dereferences, or leaked allocations.
 *   - `M7829` (`FORMAL_TGG_CONFLUENCE_CONFLICT`): `runCPA` (from `@modelscript/dsl`) over Modelica
 *     `@SysmlSync` / `annotation(__modelscript(tgg=...))` bidirectional sync rules to flag
 *     non-confluent overlaps, target collisions, and cyclic translation loops.
 */

import { runCPA, type TGGConstraint, type TGGRuleOptions } from "@modelscript/dsl";
import type { Range } from "@modelscript/dsl/utils";
import {
  biAbducePrecondition,
  checkDerefSafety,
  ConstrainedPolynomialZonotope,
  type HybridAutomaton,
  type HybridMode,
  type HybridTransition,
  isAcyclic,
  OwnershipBorrowAnalyzer,
  type OwnershipParamSpec,
  propagateHybridStepWithCpz,
  ShapeDomain,
  ShapeState,
  type SpatialAtom,
  type SymbolicHeap,
  TaylorModel,
  verifyDoublyLinkedSymmetry,
} from "@modelscript/formal";
import { type DAEBuilder, Interval } from "@modelscript/runtime";
import { computeLineStarts, maskModelicaCommentsAndStrings, offsetToPosition } from "../diagram/scanner.js";
import { type ErrorCodeDef, makeDiagnostic, type ModelicaDiagnostic, ModelicaErrorCode } from "../errors.js";

// =============================================================================
// Shared Source Scanning & Range Utilities
// =============================================================================

interface VarDeclInfo {
  name: string;
  typeName: string;
  isParameter: boolean;
  isConstant: boolean;
  isDiscrete: boolean;
  isInput: boolean;
  isOutput: boolean;
  isPointerTagged: boolean;
  min?: number | undefined;
  max?: number | undefined;
  start?: number | undefined;
  boolStart?: boolean | undefined;
  value?: number | undefined;
  initInterval?: [number, number] | undefined;
  range: Range;
}

interface StatementSpan {
  text: string;
  maskedText: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  range: Range;
}

interface ExternalClauseInfo {
  language: string;
  routineName: string;
  lhsOutput?: string | undefined;
  args: string[];
  range: Range;
  line: number;
}

interface ClassScope {
  kind: string;
  name: string;
  startOffset: number;
  headerEnd: number;
  endOffset: number;
  range: Range;
  vars: Map<string, VarDeclInfo>;
  equations: StatementSpan[];
  initialEquations: StatementSpan[];
  algorithms: StatementSpan[];
  initialAlgorithms: StatementSpan[];
  annotations: Array<{ text: string; range: Range; startOffset: number }>;
  externalClauses: ExternalClauseInfo[];
}

function offsetToRange(lineStarts: number[], startOffset: number, endOffset: number): Range {
  const s = Math.max(0, startOffset);
  const e = Math.max(s, endOffset);
  const sp = offsetToPosition(lineStarts, s);
  const ep = offsetToPosition(lineStarts, e);
  return {
    startIndex: s,
    endIndex: e,
    startPosition: { row: sp.line, column: sp.character },
    endPosition: { row: ep.line, column: ep.character },
  };
}

function emitDiag(def: ErrorCodeDef, range: Range | null, ...args: string[]): ModelicaDiagnostic {
  return makeDiagnostic(def, range ?? undefined, ...args);
}

function findMatchingDelimiter(text: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelStatementsWithOffsets(
  source: string,
  masked: string,
  startOffset: number,
  endOffset: number,
  lineStarts: number[],
): StatementSpan[] {
  const out: StatementSpan[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let blockDepth = 0;
  let stmtStart = startOffset;

  const pushSpan = (endIdx: number) => {
    const rawMasked = masked.slice(stmtStart, endIdx);
    const firstCode = rawMasked.search(/\S/);
    if (firstCode >= 0) {
      const s = stmtStart + firstCode;
      const trimmedEnd = rawMasked.trimEnd().length;
      const e = Math.max(s, stmtStart + trimmedEnd);
      const text = source.slice(s, e).trim();
      const maskedText = masked.slice(s, e).trim();
      if (text.length > 0) {
        const startLine = offsetToPosition(lineStarts, s).line + 1;
        out.push({
          text,
          maskedText,
          startOffset: s,
          endOffset: e,
          startLine,
          range: offsetToRange(lineStarts, s, e),
        });
      }
    }
    stmtStart = endIdx + 1;
  };

  for (let i = startOffset; i < endOffset; i++) {
    const ch = masked[i]!;
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const prevOk = i === 0 || !/[A-Za-z0-9_]/.test(masked[i - 1]!);
      if (prevOk) {
        const sub = masked.slice(i, endOffset);
        const endBlk = /^end\s+(?:if|when|for|while)\b/i.exec(sub);
        if (endBlk) {
          if (blockDepth > 0) blockDepth--;
          i += endBlk[0].length - 1;
          continue;
        }
        const startBlk = /^(?:if|when|for|while)\b/i.exec(sub);
        if (startBlk) {
          // Only treat `if`/`when`/`for`/`while` as block opener when it starts a statement
          // (not inline `x = if c then a else b;`), i.e., nothing non-whitespace since `stmtStart`.
          const prefix = masked.slice(stmtStart, i).trim();
          if (prefix.length === 0) {
            blockDepth++;
            i += startBlk[0].length - 1;
            continue;
          }
        }
      }
      if (ch === ";" && blockDepth === 0) {
        pushSpan(i);
      }
    }
  }
  if (stmtStart < endOffset) {
    pushSpan(endOffset);
  }
  return out;
}

function extractClassScopes(source: string, arena?: DAEBuilder | null, targetClassName?: string): ClassScope[] {
  const lineStarts = computeLineStarts(source);
  const masked = maskModelicaCommentsAndStrings(source);

  const classMatches: Array<{ kind: string; name: string; startOffset: number; headerEnd: number; endOffset: number }> =
    [];
  const stack: Array<{ kind: string; name: string; startOffset: number; headerEnd: number }> = [];

  const tokenRe =
    /\b(?:(model|class|block|function|record|connector|package)\s+([A-Za-z_]\w*)|end\s+([A-Za-z_]\w*)\s*;)/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(masked)) !== null) {
    if (tm[1] && tm[2]) {
      stack.push({
        kind: tm[1],
        name: tm[2],
        startOffset: tm.index,
        headerEnd: tm.index + tm[0].length,
      });
    } else if (tm[3]) {
      const endName = tm[3];
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.name === endName) {
          const popped = stack.splice(i, 1)[0]!;
          classMatches.push({
            kind: popped.kind,
            name: popped.name,
            startOffset: popped.startOffset,
            headerEnd: popped.headerEnd,
            endOffset: tm.index + tm[0].length,
          });
          break;
        }
      }
    }
  }

  let selected = classMatches.filter((c) => {
    if (c.kind === "package") {
      const hasInner = classMatches.some(
        (other) => other !== c && other.startOffset > c.startOffset && other.endOffset < c.endOffset,
      );
      return !hasInner;
    }
    return true;
  });

  if (targetClassName) {
    const exact = selected.filter((c) => c.name === targetClassName);
    if (exact.length > 0) selected = exact;
  }

  if (selected.length === 0) {
    selected = [
      {
        kind: "model",
        name: targetClassName ?? "Model",
        startOffset: 0,
        headerEnd: 0,
        endOffset: source.length,
      },
    ];
  }

  const scopes: ClassScope[] = [];
  for (const cls of selected) {
    const clsMasked = masked.slice(cls.startOffset, cls.endOffset);
    const sectionHeaders: Array<{
      kind: "initial_equation" | "equation" | "initial_algorithm" | "algorithm" | "public" | "protected" | "external";
      startOffset: number;
      headerEnd: number;
    }> = [];
    const secRe = /\b(initial\s+equation|equation|initial\s+algorithm|algorithm|public|protected|external)\b/g;
    let sm: RegExpExecArray | null;
    while ((sm = secRe.exec(clsMasked)) !== null) {
      // Skip `end external;` or `external` inside annotation/strings (already masked)
      const kw = sm[1]!.replace(/\s+/g, "_").toLowerCase() as
        "initial_equation" | "equation" | "initial_algorithm" | "algorithm" | "public" | "protected" | "external";
      sectionHeaders.push({
        kind: kw,
        startOffset: cls.startOffset + sm.index,
        headerEnd: cls.startOffset + sm.index + sm[0].length,
      });
    }

    const equations: StatementSpan[] = [];
    const initialEquations: StatementSpan[] = [];
    const algorithms: StatementSpan[] = [];
    const initialAlgorithms: StatementSpan[] = [];
    const externalClauses: ExternalClauseInfo[] = [];

    const clsEndKeywordMatch = /\bend\s+[A-Za-z_]\w*\s*;\s*$/.exec(clsMasked);
    const bodyEnd = clsEndKeywordMatch ? cls.startOffset + clsEndKeywordMatch.index : cls.endOffset;

    for (let i = 0; i < sectionHeaders.length; i++) {
      const sec = sectionHeaders[i]!;
      const nextStart = i + 1 < sectionHeaders.length ? sectionHeaders[i + 1]!.startOffset : bodyEnd;
      if (sec.kind === "public" || sec.kind === "protected") continue;
      if (sec.kind === "external") {
        const extRaw = source.slice(sec.startOffset, nextStart);
        const extMatch = /\bexternal\s*(?:"([^"]*)"\s*)?(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_][\w.]*)\s*\(([^)]*)\)/.exec(
          extRaw,
        );
        const langMatch = /\bexternal\s*"([^"]*)"/.exec(extRaw);
        const language = (extMatch?.[1] ?? langMatch?.[1] ?? "C").trim();
        const lhsOutput = extMatch?.[2];
        const routineName = extMatch?.[3] ?? cls.name;
        const args = extMatch?.[4]
          ? extMatch[4]
              .split(",")
              .map((a) => a.trim())
              .filter(Boolean)
          : [];
        externalClauses.push({
          language,
          routineName,
          lhsOutput,
          args,
          range: offsetToRange(lineStarts, sec.startOffset, nextStart),
          line: offsetToPosition(lineStarts, sec.startOffset).line + 1,
        });
        continue;
      }

      const stmts = splitTopLevelStatementsWithOffsets(source, masked, sec.headerEnd, nextStart, lineStarts);
      if (sec.kind === "equation") equations.push(...stmts);
      else if (sec.kind === "initial_equation") initialEquations.push(...stmts);
      else if (sec.kind === "algorithm") algorithms.push(...stmts);
      else if (sec.kind === "initial_algorithm") initialAlgorithms.push(...stmts);
    }

    // Collect declaration statements from header and public/protected sections
    const declSegments: Array<[number, number]> = [];
    const firstNonDecl = sectionHeaders.find((s) => s.kind !== "public" && s.kind !== "protected");
    const firstLimit = firstNonDecl ? firstNonDecl.startOffset : bodyEnd;
    declSegments.push([cls.headerEnd, firstLimit]);

    const vars = new Map<string, VarDeclInfo>();
    for (const [segStart, segEnd] of declSegments) {
      const declStmts = splitTopLevelStatementsWithOffsets(source, masked, segStart, segEnd, lineStarts);
      for (const st of declStmts) {
        const stMasked = masked.slice(st.startOffset, st.endOffset);
        if (/^\s*annotation\b/i.test(stMasked)) continue;
        const declMatch =
          /^\s*((?:(?:public|protected|final|replaceable|inner|outer|flow|stream|discrete|input|output)\s+)*)(?:(parameter|constant)\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_]\w*)\b/.exec(
            stMasked,
          );
        if (!declMatch) continue;
        const prefixStr = declMatch[1]?.toLowerCase() ?? "";
        const qualifier = declMatch[2]?.toLowerCase();
        const typeName = declMatch[3]!;
        const varName = declMatch[4]!;
        if (typeName === "import" || typeName === "extends" || typeName === "redeclare") continue;

        const leadingNonWs = stMasked.search(/\S/);
        const declLocalOffset = leadingNonWs >= 0 ? leadingNonWs : declMatch.index;
        const declText = st.text.slice(declLocalOffset);
        const declRange = offsetToRange(lineStarts, st.startOffset + declLocalOffset, st.endOffset);
        const restText = st.text.slice(declMatch[0].length);
        const restMasked = stMasked.slice(declMatch[0].length);

        let modsText = "";
        let afterModsIdx = 0;
        for (let pass = 0; pass < 2; pass++) {
          const subMasked = restMasked.slice(afterModsIdx);
          const trimmedLead = subMasked.search(/\S/);
          if (trimmedLead < 0) break;
          const ch = subMasked[trimmedLead];
          if (ch === "(" && modsText === "") {
            const closeParen = findMatchingDelimiter(restMasked, afterModsIdx + trimmedLead, "(", ")");
            if (closeParen > afterModsIdx + trimmedLead) {
              modsText = restText.slice(afterModsIdx + trimmedLead + 1, closeParen);
              afterModsIdx = closeParen + 1;
              continue;
            }
          } else if (ch === "[") {
            const closeBrk = findMatchingDelimiter(restMasked, afterModsIdx + trimmedLead, "[", "]");
            if (closeBrk > afterModsIdx + trimmedLead) {
              afterModsIdx = closeBrk + 1;
              continue;
            }
          }
          break;
        }

        const minM = /\bmin\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(modsText);
        const maxM = /\bmax\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(modsText);
        const startNumM = /\bstart\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(modsText);
        const startBoolM = /\bstart\s*=\s*(true|false)\b/i.exec(modsText);
        const valNumM = /^\s*(?::?=)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(restMasked.slice(afterModsIdx));
        const valBoolM = /^\s*(?::?=)\s*(true|false)\b/i.exec(restMasked.slice(afterModsIdx));

        const lineEndIdx = source.indexOf("\n", st.endOffset);
        const trailingComment = lineEndIdx >= 0 ? source.slice(st.endOffset, lineEndIdx) : source.slice(st.endOffset);
        const fullTagText = `${declText} ${trailingComment}`;
        const initIvM = /@InitInterval\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/i.exec(fullTagText);

        const isPtrType =
          /^(?:ExternalObject|CPointer|Pointer|Handle|MemHandle|BufferHandle|NodePtr)$/i.test(
            typeName.split(".").pop() ?? typeName,
          ) || /@(?:Pointer|Owned|Heap|Handle)\b/i.test(fullTagText);

        vars.set(varName, {
          name: varName,
          typeName,
          isParameter: qualifier === "parameter",
          isConstant: qualifier === "constant",
          isDiscrete: /\bdiscrete\b/.test(prefixStr) || typeName === "Boolean" || typeName === "Integer",
          isInput: /\binput\b/.test(prefixStr),
          isOutput: /\boutput\b/.test(prefixStr),
          isPointerTagged: isPtrType,
          min: minM ? parseFloat(minM[1]!) : undefined,
          max: maxM ? parseFloat(maxM[1]!) : undefined,
          start: startNumM ? parseFloat(startNumM[1]!) : undefined,
          boolStart: startBoolM
            ? startBoolM[1]!.toLowerCase() === "true"
            : valBoolM
              ? valBoolM[1]!.toLowerCase() === "true"
              : undefined,
          value: valNumM ? parseFloat(valNumM[1]!) : undefined,
          initInterval: initIvM ? [parseFloat(initIvM[1]!), parseFloat(initIvM[2]!)] : undefined,
          range: declRange,
        });
      }
    }

    // Enrich with DAEBuilder arena metadata when provided
    if (arena) {
      for (const av of arena.variables()) {
        const existing = vars.get(av.name);
        if (existing) {
          if (existing.start === undefined && Number.isFinite(av.start)) {
            existing.start = av.start;
          }
          const minExprId = arena.getVarAttr(av.id, "min");
          const maxExprId = arena.getVarAttr(av.id, "max");
          if (existing.min === undefined && minExprId !== undefined) {
            const ae = arena.expr(minExprId);
            const v = ae.realValue ?? ae.intValue;
            if (v !== null && Number.isFinite(v)) existing.min = v;
          }
          if (existing.max === undefined && maxExprId !== undefined) {
            const ae = arena.expr(maxExprId);
            const v = ae.realValue ?? ae.intValue;
            if (v !== null && Number.isFinite(v)) existing.max = v;
          }
        }
      }
    }

    const annotations: Array<{ text: string; range: Range; startOffset: number }> = [];
    const msAnnRe = /__modelscript\s*\(/g;
    let am: RegExpExecArray | null;
    while ((am = msAnnRe.exec(clsMasked)) !== null) {
      const openIdx = cls.startOffset + am.index + am[0].length - 1;
      const closeIdx = findMatchingDelimiter(masked, openIdx, "(", ")");
      if (closeIdx > openIdx) {
        annotations.push({
          text: source.slice(openIdx + 1, closeIdx),
          range: offsetToRange(lineStarts, cls.startOffset + am.index, closeIdx + 1),
          startOffset: cls.startOffset + am.index,
        });
      }
    }

    scopes.push({
      kind: cls.kind,
      name: cls.name,
      startOffset: cls.startOffset,
      headerEnd: cls.headerEnd,
      endOffset: cls.endOffset,
      range: offsetToRange(lineStarts, cls.startOffset, cls.endOffset),
      vars,
      equations,
      initialEquations,
      algorithms,
      initialAlgorithms,
      annotations,
      externalClauses,
    });
  }

  return scopes;
}

// =============================================================================
// Arithmetic Expression AST & Evaluators
// =============================================================================

type ExprAst =
  | { kind: "num"; value: number }
  | { kind: "var"; name: string }
  | { kind: "neg"; child: ExprAst }
  | { kind: "bin"; op: "+" | "-" | "*" | "/" | "^"; left: ExprAst; right: ExprAst }
  | { kind: "call"; name: string; args: ExprAst[] };

type ExprToken =
  | { type: "num"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "punct"; value: string };

function tokenizeExpr(text: string): ExprToken[] | null {
  const tokens: ExprToken[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(text[i + 1]!))) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (!m) return null;
      tokens.push({ type: "num", value: parseFloat(m[0]!) });
      i += m[0]!.length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(text.slice(i));
      if (!m) return null;
      tokens.push({ type: "ident", value: m[0]! });
      i += m[0]!.length;
      continue;
    }
    if ((ch === "." && i + 1 < n && "+-*/^".includes(text[i + 1]!)) || ch === "<" || ch === ">" || ch === "=") {
      if (ch === ".") {
        tokens.push({ type: "op", value: text[i + 1]! });
        i += 2;
        continue;
      }
      const two = text.slice(i, i + 2);
      if (two === "<=" || two === ">=" || two === "==" || two === "<>") {
        tokens.push({ type: "op", value: two });
        i += 2;
        continue;
      }
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    if ("+-*/^".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    if ("(),[]{}".includes(ch)) {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    return null;
  }
  return tokens;
}

function parseExprAst(text: string): ExprAst | null {
  const tokens = tokenizeExpr(text);
  if (!tokens || tokens.length === 0) return null;
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseAddSub = (): ExprAst | null => {
    let left = parseMulDiv();
    if (!left) return null;
    while (pos < tokens.length) {
      const t = peek();
      if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
        consume();
        const right = parseMulDiv();
        if (!right) return null;
        left = { kind: "bin", op: t.value, left, right };
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): ExprAst | null => {
    let left = parseUnary();
    if (!left) return null;
    while (pos < tokens.length) {
      const t = peek();
      if (t?.type === "op" && (t.value === "*" || t.value === "/")) {
        consume();
        const right = parseUnary();
        if (!right) return null;
        left = { kind: "bin", op: t.value, left, right };
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): ExprAst | null => {
    const t = peek();
    if (t?.type === "op" && (t.value === "-" || t.value === "+")) {
      consume();
      const child = parseUnary();
      if (!child) return null;
      return t.value === "-" ? { kind: "neg", child } : child;
    }
    return parsePow();
  };

  const parsePow = (): ExprAst | null => {
    const base = parsePrimary();
    if (!base) return null;
    const t = peek();
    if (t?.type === "op" && t.value === "^") {
      consume();
      const exp = parseUnary();
      if (!exp) return null;
      return { kind: "bin", op: "^", left: base, right: exp };
    }
    return base;
  };

  const parsePrimary = (): ExprAst | null => {
    const t = peek();
    if (!t) return null;
    if (t.type === "num") {
      consume();
      return { kind: "num", value: t.value };
    }
    if (t.type === "ident") {
      consume();
      if (peek()?.type === "punct" && peek()!.value === "(") {
        consume();
        const args: ExprAst[] = [];
        if (!(peek()?.type === "punct" && peek()!.value === ")")) {
          while (true) {
            const arg = parseAddSub();
            if (!arg) return null;
            args.push(arg);
            if (peek()?.type === "punct" && peek()!.value === ",") {
              consume();
            } else {
              break;
            }
          }
        }
        if (peek()?.type !== "punct" || peek()!.value !== ")") return null;
        consume();
        // Unwrap pre(x) in reset expressions to x
        if (t.value === "pre" && args.length === 1) {
          return args[0]!;
        }
        return { kind: "call", name: t.value, args };
      }
      return { kind: "var", name: t.value };
    }
    if (t.type === "punct" && t.value === "(") {
      consume();
      const inner = parseAddSub();
      if (!inner || peek()?.type !== "punct" || peek()!.value !== ")") return null;
      consume();
      return inner;
    }
    return null;
  };

  const res = parseAddSub();
  if (!res || pos !== tokens.length) return null;
  return res;
}

function splitTopLevelEquation(
  stmtText: string,
): { lhs: string; op: "=" | "<=" | ">=" | "<" | ">" | ":="; rhs: string } | null {
  let depth = 0;
  for (let i = 0; i < stmtText.length; i++) {
    const ch = stmtText[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
    else if (depth === 0) {
      const two = stmtText.slice(i, i + 2);
      if (two === "<=" || two === ">=" || two === ":=") {
        return { lhs: stmtText.slice(0, i).trim(), op: two, rhs: stmtText.slice(i + 2).trim() };
      }
      if (two === "==") {
        i++;
        continue;
      }
      if (ch === "=" || ch === "<" || ch === ">") {
        return { lhs: stmtText.slice(0, i).trim(), op: ch, rhs: stmtText.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function astToLinearTerms(
  ast: ExprAst,
  params: Map<string, number>,
): { coeffs: Map<string, number>; constant: number } | null {
  switch (ast.kind) {
    case "num":
      return { coeffs: new Map(), constant: ast.value };
    case "var": {
      if (params.has(ast.name)) {
        return { coeffs: new Map(), constant: params.get(ast.name)! };
      }
      return { coeffs: new Map([[ast.name, 1]]), constant: 0 };
    }
    case "neg": {
      const c = astToLinearTerms(ast.child, params);
      if (!c) return null;
      const m = new Map<string, number>();
      for (const [k, v] of c.coeffs) m.set(k, -v);
      return { coeffs: m, constant: -c.constant };
    }
    case "bin": {
      const l = astToLinearTerms(ast.left, params);
      const r = astToLinearTerms(ast.right, params);
      if (!l || !r) return null;
      if (ast.op === "+" || ast.op === "-") {
        const s = ast.op === "+" ? 1 : -1;
        const m = new Map(l.coeffs);
        for (const [k, v] of r.coeffs) m.set(k, (m.get(k) ?? 0) + s * v);
        return { coeffs: m, constant: l.constant + s * r.constant };
      }
      if (ast.op === "*") {
        if (l.coeffs.size === 0) {
          const m = new Map<string, number>();
          for (const [k, v] of r.coeffs) m.set(k, v * l.constant);
          return { coeffs: m, constant: r.constant * l.constant };
        }
        if (r.coeffs.size === 0) {
          const m = new Map<string, number>();
          for (const [k, v] of l.coeffs) m.set(k, v * r.constant);
          return { coeffs: m, constant: l.constant * r.constant };
        }
        return null;
      }
      if (ast.op === "/" && r.coeffs.size === 0 && r.constant !== 0) {
        const m = new Map<string, number>();
        for (const [k, v] of l.coeffs) m.set(k, v / r.constant);
        return { coeffs: m, constant: l.constant / r.constant };
      }
      return null;
    }
    case "call":
      return null;
  }
}

function evalAstNumber(ast: ExprAst, env: Map<string, number>): number | null {
  switch (ast.kind) {
    case "num":
      return ast.value;
    case "var":
      return env.get(ast.name) ?? null;
    case "neg": {
      const v = evalAstNumber(ast.child, env);
      return v === null ? null : -v;
    }
    case "bin": {
      const l = evalAstNumber(ast.left, env);
      const r = evalAstNumber(ast.right, env);
      if (l === null || r === null) return null;
      switch (ast.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? null : l / r;
        case "^":
          return Math.pow(l, r);
      }
      return null;
    }
    case "call": {
      if (ast.args.length !== 1) return null;
      const a = evalAstNumber(ast.args[0]!, env);
      if (a === null) return null;
      if (ast.name === "sin") return Math.sin(a);
      if (ast.name === "cos") return Math.cos(a);
      if (ast.name === "exp") return Math.exp(a);
      if (ast.name === "sqrt") return a >= 0 ? Math.sqrt(a) : null;
      if (ast.name === "abs") return Math.abs(a);
      return null;
    }
  }
}

function evalAstTaylorModel(
  ast: ExprAst,
  stateTMs: Map<string, TaylorModel>,
  params: Map<string, number>,
  template: TaylorModel,
): TaylorModel | null {
  switch (ast.kind) {
    case "num":
      return TaylorModel.constant(ast.value, template.numVars, template.domain, template.order);
    case "var": {
      const tm = stateTMs.get(ast.name);
      if (tm) return tm;
      const pv = params.get(ast.name);
      if (pv !== undefined) {
        return TaylorModel.constant(pv, template.numVars, template.domain, template.order);
      }
      return null;
    }
    case "neg": {
      const c = evalAstTaylorModel(ast.child, stateTMs, params, template);
      return c ? c.scale(-1) : null;
    }
    case "bin": {
      const l = evalAstTaylorModel(ast.left, stateTMs, params, template);
      if (!l) return null;
      if (ast.op === "^") {
        const expVal = evalAstNumber(ast.right, params);
        if (expVal === null || !Number.isInteger(expVal) || expVal < 0) return null;
        let acc = TaylorModel.constant(1, template.numVars, template.domain, template.order);
        for (let k = 0; k < expVal; k++) acc = acc.mul(l);
        return acc;
      }
      const r = evalAstTaylorModel(ast.right, stateTMs, params, template);
      if (!r) return null;
      switch (ast.op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        case "/": {
          const rNum = evalAstNumber(ast.right, params);
          if (rNum !== null && rNum !== 0) return l.scale(1 / rNum);
          return null;
        }
      }
      return null;
    }
    case "call": {
      if (ast.args.length !== 1) return null;
      const a = evalAstTaylorModel(ast.args[0]!, stateTMs, params, template);
      if (!a) return null;
      if (ast.name === "sin") return a.sin();
      if (ast.name === "cos") return a.cos();
      if (ast.name === "exp") return a.exp();
      return null;
    }
  }
}

// =============================================================================
// M7827: ConstrainedPolynomialZonotope Guarded Hybrid Mode-Switching Reachability
// =============================================================================

interface LinearGuardClause {
  normal: number[];
  threshold: number;
}

interface ParsedHybridGuard {
  raw: string;
  /** Nonlinear / TM representation g(y) <= 0 */
  polyAsts: Array<{ ast: ExprAst; invert: boolean }>;
  /** Linear clauses normal^T x <= threshold (exact conjunction when non-null) */
  linearClauses: Array<{ coeffs: Map<string, number>; threshold: number }> | null;
  /** Optional boolean mode variable test */
  boolPred?: { varName: string; expected: boolean } | undefined;
}

interface ParsedIfBranch {
  condStr: string | null; // null => else
  stmts: StatementSpan[];
}

interface ParsedWhenBranch {
  condStr: string;
  stmts: StatementSpan[];
  range: Range;
}

function buildParamMap(scope: ClassScope): Map<string, number> {
  const params = new Map<string, number>();
  for (const [name, info] of scope.vars) {
    if ((info.isParameter || info.isConstant) && info.value !== undefined && Number.isFinite(info.value)) {
      params.set(name, info.value);
    }
  }
  return params;
}

function parseIfBlock(stmt: StatementSpan): ParsedIfBranch[] | null {
  const m = /^if\b([\s\S]*)\bend\s+if\s*$/i.exec(stmt.maskedText);
  if (!m) return null;
  const body = stmt.text.slice(2, stmt.text.length - (/end\s+if\s*$/i.exec(stmt.text)?.[0].length ?? 0));
  const bodyMasked = stmt.maskedText.slice(
    2,
    stmt.maskedText.length - (/end\s+if\s*$/i.exec(stmt.maskedText)?.[0].length ?? 0),
  );

  // Split by top-level `elseif` / `else`
  const branches: ParsedIfBranch[] = [];
  let pos = 0;
  let blockDepth = 0;
  let currentCond: string | null = null;
  const splits: Array<{ kind: "if" | "elseif" | "else"; cond: string | null; bodyStart: number; endOfPrev: number }> =
    [];

  // First `then` for opening `if`
  const findTopThen = (from: number): number => {
    let pDepth = 0;
    const sub = bodyMasked.slice(from);
    const thenRe = /\bthen\b/gi;
    let tm: RegExpExecArray | null;
    while ((tm = thenRe.exec(sub)) !== null) {
      pDepth = 0;
      for (let k = 0; k < tm.index; k++) {
        const ch = sub[k]!;
        if (ch === "(" || ch === "[") pDepth++;
        else if ((ch === ")" || ch === "]") && pDepth > 0) pDepth--;
      }
      if (pDepth === 0) return from + tm.index;
    }
    return -1;
  };

  const firstThen = findTopThen(0);
  if (firstThen < 0) return null;
  currentCond = body.slice(0, firstThen).trim();
  let curBodyStart = firstThen + 4;
  pos = curBodyStart;

  const lineStarts = computeLineStarts(body);
  while (pos < bodyMasked.length) {
    const ch = bodyMasked[pos]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      pos++;
      continue;
    }
    const prevOk = pos === 0 || !/[A-Za-z0-9_]/.test(bodyMasked[pos - 1]!);
    if (prevOk) {
      const sub = bodyMasked.slice(pos);
      const endNested = /^end\s+(?:if|when|for|while)\b/i.exec(sub);
      if (endNested) {
        if (blockDepth > 0) blockDepth--;
        pos += endNested[0].length;
        continue;
      }
      const startNested = /^(?:if|when|for|while)\b/i.exec(sub);
      if (startNested) {
        const prevLine = bodyMasked.slice(0, pos).trimEnd();
        if (
          prevLine.length === 0 ||
          /[;:\n]$/.test(prevLine) ||
          /\bthen\b$/i.test(prevLine) ||
          /\belse\b$/i.test(prevLine)
        ) {
          blockDepth++;
          pos += startNested[0].length;
          continue;
        }
      }
      if (blockDepth === 0) {
        const elseifM = /^elseif\b/i.exec(sub);
        if (elseifM) {
          const tIdx = findTopThen(pos + elseifM[0].length);
          if (tIdx >= 0) {
            splits.push({ kind: "if", cond: currentCond, bodyStart: curBodyStart, endOfPrev: pos });
            currentCond = body.slice(pos + elseifM[0].length, tIdx).trim();
            curBodyStart = tIdx + 4;
            pos = curBodyStart;
            continue;
          }
        }
        const elseM = /^else\b/i.exec(sub);
        if (elseM) {
          splits.push({ kind: "if", cond: currentCond, bodyStart: curBodyStart, endOfPrev: pos });
          currentCond = null;
          curBodyStart = pos + elseM[0].length;
          pos = curBodyStart;
          continue;
        }
      }
    }
    pos++;
  }
  splits.push({ kind: "if", cond: currentCond, bodyStart: curBodyStart, endOfPrev: body.length });

  for (const sp of splits) {
    const innerStmts = splitTopLevelStatementsWithOffsets(body, bodyMasked, sp.bodyStart, sp.endOfPrev, lineStarts);
    // Remap statement offsets back to original source coordinates
    const baseOff = stmt.startOffset + 2;
    const remapped = innerStmts.map((s) => ({
      ...s,
      startOffset: baseOff + s.startOffset,
      endOffset: baseOff + s.endOffset,
      startLine: stmt.startLine + s.startLine - 1,
    }));
    branches.push({ condStr: sp.cond, stmts: remapped });
  }
  return branches;
}

function parseWhenBlock(stmt: StatementSpan): ParsedWhenBranch[] | null {
  if (!/^when\b/i.test(stmt.maskedText) || !/\bend\s+when\s*$/i.test(stmt.maskedText)) return null;
  const endM = /\bend\s+when\s*$/i.exec(stmt.text);
  const body = stmt.text.slice(4, stmt.text.length - (endM?.[0].length ?? 0));
  const bodyMasked = stmt.maskedText.slice(4, stmt.maskedText.length - (endM?.[0].length ?? 0));

  const findTopThen = (from: number): number => {
    const sub = bodyMasked.slice(from);
    const thenRe = /\bthen\b/gi;
    let tm: RegExpExecArray | null;
    while ((tm = thenRe.exec(sub)) !== null) {
      let d = 0;
      for (let k = 0; k < tm.index; k++) {
        const ch = sub[k]!;
        if (ch === "(" || ch === "[") d++;
        else if ((ch === ")" || ch === "]") && d > 0) d--;
      }
      if (d === 0) return from + tm.index;
    }
    return -1;
  };

  const firstThen = findTopThen(0);
  if (firstThen < 0) return null;

  const branches: ParsedWhenBranch[] = [];
  const lineStarts = computeLineStarts(body);
  let curCond = body.slice(0, firstThen).trim();
  let curBodyStart = firstThen + 4;
  let pos = curBodyStart;

  while (pos < bodyMasked.length) {
    const prevOk = pos === 0 || !/[A-Za-z0-9_]/.test(bodyMasked[pos - 1]!);
    if (prevOk) {
      const ewM = /^elsewhen\b/i.exec(bodyMasked.slice(pos));
      if (ewM) {
        const tIdx = findTopThen(pos + ewM[0].length);
        if (tIdx >= 0) {
          const stmts = splitTopLevelStatementsWithOffsets(body, bodyMasked, curBodyStart, pos, lineStarts);
          branches.push({ condStr: curCond, stmts, range: stmt.range });
          curCond = body.slice(pos + ewM[0].length, tIdx).trim();
          curBodyStart = tIdx + 4;
          pos = curBodyStart;
          continue;
        }
      }
    }
    pos++;
  }
  const stmts = splitTopLevelStatementsWithOffsets(body, bodyMasked, curBodyStart, body.length, lineStarts);
  branches.push({ condStr: curCond, stmts, range: stmt.range });
  return branches;
}

function parseGuardExpression(
  condStr: string,
  params: Map<string, number>,
  boolVars: ReadonlySet<string>,
): ParsedHybridGuard | null {
  const trimmed = condStr
    .trim()
    .replace(/^\((.+)\)$/, "$1")
    .trim();

  // Boolean mode guard: `active` or `not active`
  const notBoolM = /^not\s+([A-Za-z_]\w*)$/i.exec(trimmed);
  if (notBoolM && boolVars.has(notBoolM[1]!)) {
    return {
      raw: trimmed,
      polyAsts: [],
      linearClauses: null,
      boolPred: { varName: notBoolM[1]!, expected: false },
    };
  }
  if (/^[A-Za-z_]\w*$/.test(trimmed) && boolVars.has(trimmed)) {
    return {
      raw: trimmed,
      polyAsts: [],
      linearClauses: null,
      boolPred: { varName: trimmed, expected: true },
    };
  }

  // Split conjunctions `a and b`
  const parts = trimmed
    .split(/\band\b/i)
    .map((p) => p.trim())
    .filter(Boolean);
  const polyAsts: Array<{ ast: ExprAst; invert: boolean }> = [];
  const linearClauses: Array<{ coeffs: Map<string, number>; threshold: number }> = [];
  let allLinear = true;

  for (const part of parts) {
    const cleanPart = part.replace(/^\((.+)\)$/, "$1").trim();
    const rel = splitTopLevelEquation(cleanPart);
    if (!rel || rel.op === "=" || rel.op === ":=") return null;
    const lhsAst = parseExprAst(rel.lhs);
    const rhsAst = parseExprAst(rel.rhs);
    if (!lhsAst || !rhsAst) return null;

    // Canonicalize into `diff <= 0`
    // lhs <= rhs  => (lhs - rhs) <= 0
    // lhs <  rhs  => (lhs - rhs) <= 0
    // lhs >= rhs  => (rhs - lhs) <= 0
    // lhs >  rhs  => (rhs - lhs) <= 0
    const invert = rel.op === ">=" || rel.op === ">";
    const diffAst: ExprAst = invert
      ? { kind: "bin", op: "-", left: rhsAst, right: lhsAst }
      : { kind: "bin", op: "-", left: lhsAst, right: rhsAst };
    polyAsts.push({ ast: diffAst, invert: false });

    const lin = astToLinearTerms(diffAst, params);
    if (lin) {
      linearClauses.push({ coeffs: lin.coeffs, threshold: -lin.constant });
    } else {
      allLinear = false;
    }
  }

  if (polyAsts.length === 0) return null;
  return {
    raw: trimmed,
    polyAsts,
    linearClauses: allLinear ? linearClauses : null,
  };
}

function negateParsedGuard(guard: ParsedHybridGuard): ParsedHybridGuard {
  if (guard.boolPred) {
    return {
      raw: `not (${guard.raw})`,
      polyAsts: [],
      linearClauses: null,
      boolPred: { varName: guard.boolPred.varName, expected: !guard.boolPred.expected },
    };
  }
  // Negate single-clause guard `g(x) <= 0` -> `-g(x) <= 0` (closure of g(x) > 0)
  const negatedPolyAsts = guard.polyAsts.map((p) => ({
    ast: { kind: "neg", child: p.ast } as ExprAst,
    invert: false,
  }));
  const negatedLin = guard.linearClauses
    ? guard.linearClauses.map((cl) => {
        const inv = new Map<string, number>();
        for (const [k, v] of cl.coeffs) inv.set(k, -v);
        return { coeffs: inv, threshold: -cl.threshold };
      })
    : null;
  return {
    raw: `not (${guard.raw})`,
    polyAsts: negatedPolyAsts,
    linearClauses: negatedLin,
  };
}

function guardToLinearNormal(
  clause: { coeffs: Map<string, number>; threshold: number },
  stateIdxMap: Map<string, number>,
  totalDim: number,
): LinearGuardClause {
  const normal = new Array<number>(totalDim).fill(0);
  for (const [v, c] of clause.coeffs) {
    const idx = stateIdxMap.get(v);
    if (idx !== undefined) normal[idx] = c;
  }
  return { normal, threshold: clause.threshold };
}

function intersectCpzWithParsedGuard(
  cpz: ConstrainedPolynomialZonotope,
  guard: ParsedHybridGuard,
  stateNames: readonly string[],
  stateIdxMap: Map<string, number>,
  params: Map<string, number>,
  order = 2,
): { feasible: boolean; cpz: ConstrainedPolynomialZonotope; enclosure: Interval[] } {
  let cur = cpz;
  if (guard.linearClauses && guard.linearClauses.length > 0) {
    for (const cl of guard.linearClauses) {
      const lg = guardToLinearNormal(cl, stateIdxMap, cur.dim);
      const res = cur.intersectGuardWithDomainSplitting(
        { normal: lg.normal, threshold: lg.threshold, operator: "<=" },
        { maxSplits: 4, maxSubdomains: 16 },
      );
      if (!res.feasible) {
        return { feasible: false, cpz: res.cpz, enclosure: res.enclosure };
      }
      cur = res.cpz;
    }
    return { feasible: true, cpz: cur, enclosure: cur.toIntervalBox() };
  }

  for (const pa of guard.polyAsts) {
    const res = cur.intersectGuardWithDomainSplitting(
      {
        evalCpz: (c) => {
          const box = c.toIntervalBox();
          const halfWidths = box.map((iv) => 0.5 * iv.width);
          const dom = halfWidths.map((hw) => new Interval(-hw, hw));
          const tmpl = TaylorModel.constant(0, box.length, dom, order);
          const stateTMs = new Map<string, TaylorModel>();
          for (let i = 0; i < stateNames.length; i++) {
            stateTMs.set(stateNames[i]!, TaylorModel.variable(i, dom, order, box[i]!.mid));
          }
          const gTm = evalAstTaylorModel(pa.ast, stateTMs, params, tmpl);
          if (!gTm) {
            // Fallback constant feasible polynomial if expression couldn't be lowered
            return c.pz.linearMap([new Array<number>(c.dim).fill(0)], [-1]);
          }
          const cVal = gTm.coeffs[0] ?? 0;
          const lin = new Array<number>(c.dim).fill(0);
          const n = Math.min(c.dim, gTm.basis.numVars);
          for (let m = 1; m < gTm.basis.totalMonomials; m++) {
            const coeff = gTm.coeffs[m]!;
            if (Math.abs(coeff) <= 1e-14) continue;
            const exps = gTm.basis.exponents[m]!;
            let deg = 0;
            let linVar = -1;
            for (let j = 0; j < n; j++) {
              const e = exps[j] ?? 0;
              deg += e;
              if (e === 1) linVar = j;
            }
            if (deg === 1 && linVar >= 0) {
              lin[linVar] = lin[linVar]! + coeff;
            }
          }
          // Project via TaylorModel enclosure on CPZ's box
          const remMid = 0.5 * (gTm.remainder.lo + gTm.remainder.hi);
          let offset = cVal + remMid;
          for (let j = 0; j < n; j++) offset -= lin[j]! * box[j]!.mid;
          return c.pz.linearMap([lin], [offset]);
        },
        operator: "<=",
      },
      { maxSplits: 4, maxSubdomains: 16 },
    );
    if (!res.feasible) {
      return { feasible: false, cpz: res.cpz, enclosure: res.enclosure };
    }
    cur = res.cpz;
  }
  return { feasible: true, cpz: cur, enclosure: cur.toIntervalBox() };
}

function hullBoxes(a: Interval[], b: Interval[]): Interval[] {
  const n = Math.min(a.length, b.length);
  const out: Interval[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = new Interval(Math.min(a[i]!.lo, b[i]!.lo), Math.max(a[i]!.hi, b[i]!.hi));
  }
  return out;
}

/**
 * M7827 (`FORMAL_CPZ_HYBRID_BREACH`):
 * Runs `ConstrainedPolynomialZonotope` guarded hybrid mode-switching reachability
 * (`propagateHybridStepWithCpz`) over multi-mode `when`/`if` hybrid ODEs against declared `min`/`max` bounds.
 */
export function verifyModelicaCpzHybridReach(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);
    const boolVars = new Set<string>();
    const boolInitials = new Map<string, boolean>();
    for (const [vn, info] of scope.vars) {
      if (info.typeName === "Boolean") {
        boolVars.add(vn);
        boolInitials.set(vn, info.boolStart ?? false);
      }
    }

    let horizon = 2.0;
    let dt = 0.05;
    for (const ann of scope.annotations) {
      const hM = /\b(?:horizon|StopTime)\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      const dtM = /\b(?:dt|stepSize)\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      if (hM) horizon = Math.max(0.05, parseFloat(hM[1]!));
      if (dtM) dt = Math.max(0.005, parseFloat(dtM[1]!));
    }
    const hybridTag = /@Hybrid\s*\(([^)]+)\)/i.exec(source.slice(scope.startOffset, scope.endOffset));
    if (hybridTag) {
      const hM = /\bhorizon\s*=\s*([-+0-9.eE]+)/i.exec(hybridTag[1]!);
      const dtM = /\bdt\s*=\s*([-+0-9.eE]+)/i.exec(hybridTag[1]!);
      if (hM) horizon = Math.max(0.05, parseFloat(hM[1]!));
      if (dtM) dt = Math.max(0.005, parseFloat(dtM[1]!));
    }

    // Collect baseline ODEs, `if` mode blocks, inline `if` ODEs, and `when` blocks
    const baseOdes = new Map<string, { rhsAst: ExprAst; stmt: StatementSpan }>();
    const inlineIfOdes: Array<{
      state: string;
      condStr: string;
      thenAst: ExprAst;
      elseAst: ExprAst;
      stmt: StatementSpan;
    }> = [];
    const ifBlocks: ParsedIfBranch[][] = [];
    const whenBranches: ParsedWhenBranch[] = [];

    for (const st of scope.equations) {
      if (/^if\b/i.test(st.maskedText)) {
        const parsed = parseIfBlock(st);
        if (parsed && parsed.length >= 2) {
          ifBlocks.push(parsed);
          continue;
        }
      }
      if (/^when\b/i.test(st.maskedText)) {
        const parsed = parseWhenBlock(st);
        if (parsed && parsed.length >= 1) {
          whenBranches.push(...parsed);
          continue;
        }
      }

      const eq = splitTopLevelEquation(st.text);
      if (!eq || eq.op !== "=") continue;
      const dm = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
      if (!dm) continue;
      const stateName = dm[1]!;

      const inlineIfM = /^\s*if\s+([\s\S]+?)\s+then\s+([\s\S]+?)\s+else\s+([\s\S]+)$/i.exec(eq.rhs);
      if (inlineIfM) {
        const thenAst = parseExprAst(inlineIfM[2]!);
        const elseAst = parseExprAst(inlineIfM[3]!);
        if (thenAst && elseAst) {
          inlineIfOdes.push({ state: stateName, condStr: inlineIfM[1]!.trim(), thenAst, elseAst, stmt: st });
          continue;
        }
      }

      const rhsAst = parseExprAst(eq.rhs);
      if (rhsAst) {
        baseOdes.set(stateName, { rhsAst, stmt: st });
      }
    }

    // Require hybrid constructs (`if` mode block, inline `if` ODE, or `when` block)
    const hasHybridConstruct = ifBlocks.length > 0 || inlineIfOdes.length > 0 || whenBranches.length > 0;
    if (!hasHybridConstruct) continue;

    // Collect all continuous ODE state variables
    const stateSet = new Set<string>(baseOdes.keys());
    for (const il of inlineIfOdes) stateSet.add(il.state);
    for (const blk of ifBlocks) {
      for (const br of blk) {
        for (const s of br.stmts) {
          const eq = splitTopLevelEquation(s.text);
          if (!eq || eq.op !== "=") continue;
          const dm = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
          if (dm) stateSet.add(dm[1]!);
        }
      }
    }
    if (stateSet.size === 0) continue;

    const stateNames = Array.from(stateSet);
    const n = stateNames.length;
    const stateIdxMap = new Map<string, number>(stateNames.map((s, idx) => [s, idx]));

    // Require at least one declared min/max bound on a continuous state
    const boundedStates = stateNames.filter((s) => {
      const info = scope.vars.get(s);
      return info?.min !== undefined || info?.max !== undefined;
    });
    if (boundedStates.length === 0) continue;

    // Build mode specifications
    interface ModeSpec {
      id: string;
      odes: Map<string, ExprAst>;
      stayGuards: ParsedHybridGuard[];
      boolAssigns: Map<string, boolean>;
    }

    interface TransitionSpec {
      id: string;
      sourceModeId: string;
      targetModeId: string;
      guard: ParsedHybridGuard;
      reinits: Map<string, ExprAst>;
      isWhenEdge: boolean;
    }

    const modeSpecs: ModeSpec[] = [];
    const transitionSpecs: TransitionSpec[] = [];

    if (ifBlocks.length > 0) {
      // Primary multi-mode `if` equation block
      const primaryBlk = ifBlocks[0]!;
      const parsedConds: Array<ParsedHybridGuard | null> = primaryBlk.map((br) =>
        br.condStr ? parseGuardExpression(br.condStr, params, boolVars) : null,
      );

      for (let bi = 0; bi < primaryBlk.length; bi++) {
        const br = primaryBlk[bi]!;
        const odeMap = new Map<string, ExprAst>();
        for (const [k, v] of baseOdes) odeMap.set(k, v.rhsAst);
        for (const s of br.stmts) {
          const eq = splitTopLevelEquation(s.text);
          if (!eq || eq.op !== "=") continue;
          const dm = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
          if (dm) {
            const ast = parseExprAst(eq.rhs);
            if (ast) odeMap.set(dm[1]!, ast);
          }
        }
        const stayGuards: ParsedHybridGuard[] = [];
        const cond = parsedConds[bi];
        if (cond && !cond.boolPred) {
          stayGuards.push(cond);
        } else if (bi === primaryBlk.length - 1 && parsedConds[0] && !parsedConds[0].boolPred) {
          // Else branch: negation of earlier branch guards
          for (let prev = 0; prev < bi; prev++) {
            const pc = parsedConds[prev];
            if (pc && !pc.boolPred) stayGuards.push(negateParsedGuard(pc));
          }
        }

        const boolAssigns = new Map<string, boolean>();
        if (cond?.boolPred) {
          boolAssigns.set(cond.boolPred.varName, cond.boolPred.expected);
        } else if (bi === primaryBlk.length - 1 && parsedConds[0]?.boolPred) {
          boolAssigns.set(parsedConds[0].boolPred.varName, !parsedConds[0].boolPred.expected);
        }

        modeSpecs.push({
          id: `mode_${bi}`,
          odes: odeMap,
          stayGuards,
          boolAssigns,
        });
      }

      // Create transitions between `if` modes
      for (let bi = 0; bi < modeSpecs.length; bi++) {
        const cond = parsedConds[bi];
        if (cond && !cond.boolPred) {
          for (let other = 0; other < modeSpecs.length; other++) {
            if (other === bi) continue;
            if (other < bi) {
              // Entering `bi` from earlier branch `other` requires `cond`
              transitionSpecs.push({
                id: `tr_${other}_to_${bi}`,
                sourceModeId: modeSpecs[other]!.id,
                targetModeId: modeSpecs[bi]!.id,
                guard: cond,
                reinits: new Map(),
                isWhenEdge: false,
              });
            } else {
              // Entering `other` (e.g. else) from `bi` requires `not cond`
              transitionSpecs.push({
                id: `tr_${bi}_to_${other}`,
                sourceModeId: modeSpecs[bi]!.id,
                targetModeId: modeSpecs[other]!.id,
                guard: negateParsedGuard(cond),
                reinits: new Map(),
                isWhenEdge: false,
              });
            }
          }
        }
      }
    } else if (inlineIfOdes.length > 0) {
      const primary = inlineIfOdes[0]!;
      const cond = parseGuardExpression(primary.condStr, params, boolVars);
      const thenOdes = new Map<string, ExprAst>();
      const elseOdes = new Map<string, ExprAst>();
      for (const [k, v] of baseOdes) {
        thenOdes.set(k, v.rhsAst);
        elseOdes.set(k, v.rhsAst);
      }
      for (const il of inlineIfOdes) {
        thenOdes.set(il.state, il.thenAst);
        elseOdes.set(il.state, il.elseAst);
      }
      const boolAssignThen = new Map<string, boolean>();
      const boolAssignElse = new Map<string, boolean>();
      if (cond?.boolPred) {
        boolAssignThen.set(cond.boolPred.varName, cond.boolPred.expected);
        boolAssignElse.set(cond.boolPred.varName, !cond.boolPred.expected);
      }
      modeSpecs.push({
        id: "mode_then",
        odes: thenOdes,
        stayGuards: cond && !cond.boolPred ? [cond] : [],
        boolAssigns: boolAssignThen,
      });
      modeSpecs.push({
        id: "mode_else",
        odes: elseOdes,
        stayGuards: cond && !cond.boolPred ? [negateParsedGuard(cond)] : [],
        boolAssigns: boolAssignElse,
      });
      if (cond && !cond.boolPred) {
        transitionSpecs.push({
          id: "tr_then_to_else",
          sourceModeId: "mode_then",
          targetModeId: "mode_else",
          guard: negateParsedGuard(cond),
          reinits: new Map(),
          isWhenEdge: false,
        });
        transitionSpecs.push({
          id: "tr_else_to_then",
          sourceModeId: "mode_else",
          targetModeId: "mode_then",
          guard: cond,
          reinits: new Map(),
          isWhenEdge: false,
        });
      }
    } else {
      // Pure `when` hybrid automaton (single continuous mode with discrete resets)
      const odeMap = new Map<string, ExprAst>();
      for (const [k, v] of baseOdes) odeMap.set(k, v.rhsAst);
      modeSpecs.push({
        id: "mode_0",
        odes: odeMap,
        stayGuards: [],
        boolAssigns: new Map(),
      });
    }

    // Attach `when` transitions (mode boolean flips and/or `reinit(var, expr)`)
    for (let wi = 0; wi < whenBranches.length; wi++) {
      const wb = whenBranches[wi]!;
      const guard = parseGuardExpression(wb.condStr, params, boolVars);
      if (!guard || guard.boolPred) continue;

      const reinits = new Map<string, ExprAst>();
      const boolUpdates = new Map<string, boolean>();
      for (const ws of wb.stmts) {
        const rm = /^\s*reinit\s*\(\s*([A-Za-z_]\w*)\s*,\s*([\s\S]+)\)\s*$/i.exec(ws.text);
        if (rm) {
          const rAst = parseExprAst(rm[2]!);
          if (rAst) reinits.set(rm[1]!, rAst);
          continue;
        }
        const eq = splitTopLevelEquation(ws.text);
        if (eq && (eq.op === "=" || eq.op === ":=") && boolVars.has(eq.lhs)) {
          const bVal = eq.rhs.trim().toLowerCase();
          if (bVal === "true" || bVal === "false") {
            boolUpdates.set(eq.lhs, bVal === "true");
          }
        }
      }

      if (boolUpdates.size > 0 && modeSpecs.length >= 2) {
        for (const srcMode of modeSpecs) {
          const targetMode = modeSpecs.find((m) => {
            for (const [bk, bv] of boolUpdates) {
              if (m.boolAssigns.get(bk) !== bv) return false;
            }
            return true;
          });
          if (targetMode && targetMode.id !== srcMode.id) {
            transitionSpecs.push({
              id: `when_${wi}_${srcMode.id}_to_${targetMode.id}`,
              sourceModeId: srcMode.id,
              targetModeId: targetMode.id,
              guard,
              reinits,
              isWhenEdge: true,
            });
          }
        }
      } else if (reinits.size > 0) {
        for (const srcMode of modeSpecs) {
          transitionSpecs.push({
            id: `when_reinit_${wi}_${srcMode.id}`,
            sourceModeId: srcMode.id,
            targetModeId: srcMode.id,
            guard,
            reinits,
            isWhenEdge: true,
          });
        }
      }
    }

    // Determine whether all mode ODEs and reinits are affine so we can use exact CPZ linearDynamics
    const modeAffineMats = new Map<string, number[][]>();
    const transAffineResets = new Map<string, { matrix: number[][]; offset?: number[] }>();
    let allAffine = true;

    for (const ms of modeSpecs) {
      const mat = Array.from({ length: n + 1 }, () => new Array<number>(n + 1).fill(0));
      for (let row = 0; row < n; row++) {
        const sName = stateNames[row]!;
        const rhs = ms.odes.get(sName);
        if (!rhs) continue;
        const lin = astToLinearTerms(rhs, params);
        if (!lin) {
          allAffine = false;
          break;
        }
        for (const [vn, c] of lin.coeffs) {
          const col = stateIdxMap.get(vn);
          if (col !== undefined) mat[row]![col] = c;
          else allAffine = false;
        }
        mat[row]![n] = lin.constant;
      }
      if (!allAffine) break;
      modeAffineMats.set(ms.id, mat);
    }

    if (allAffine) {
      for (const ts of transitionSpecs) {
        if (ts.reinits.size === 0) continue;
        const rMat: number[][] = Array.from({ length: n + 1 }, (_, r) =>
          Array.from({ length: n + 1 }, (__, c): number => (r === c ? 1 : 0)),
        );
        for (const [sName, rAst] of ts.reinits) {
          const row = stateIdxMap.get(sName);
          if (row === undefined) continue;
          const lin = astToLinearTerms(rAst, params);
          if (!lin) {
            allAffine = false;
            break;
          }
          rMat[row]!.fill(0);
          for (const [vn, coef] of lin.coeffs) {
            const col = stateIdxMap.get(vn);
            if (col !== undefined) rMat[row]![col] = coef;
            else allAffine = false;
          }
          rMat[row]![n] = lin.constant;
        }
        if (!allAffine) break;
        transAffineResets.set(ts.id, { matrix: rMat });
      }
    }

    const totalDim = allAffine ? n + 1 : n;

    // Build initial box & CPZ
    const initIntervals: Interval[] = [];
    for (const sName of stateNames) {
      const info = scope.vars.get(sName);
      if (info?.initInterval) {
        initIntervals.push(new Interval(info.initInterval[0], info.initInterval[1]));
      } else {
        const stVal = info?.start ?? 0;
        initIntervals.push(new Interval(stVal, stVal));
      }
    }
    if (allAffine) initIntervals.push(new Interval(1, 1));
    const initCpz = ConstrainedPolynomialZonotope.fromBox(initIntervals);

    // Build HybridAutomaton
    const hybridModes: HybridMode[] = modeSpecs.map((ms) => {
      if (allAffine) {
        return {
          id: ms.id,
          dynamics: (_t, y) => y.map((yi) => TaylorModel.constant(0, yi.numVars, yi.domain, yi.order)),
          linearDynamics: { A: modeAffineMats.get(ms.id)! },
        };
      }
      return {
        id: ms.id,
        dynamics: (_t, y) => {
          const tmpl = y[0]!;
          const stateTMs = new Map<string, TaylorModel>();
          for (let i = 0; i < n; i++) stateTMs.set(stateNames[i]!, y[i]!);
          return stateNames.map((sn) => {
            const rhs = ms.odes.get(sn);
            if (!rhs) return TaylorModel.constant(0, tmpl.numVars, tmpl.domain, tmpl.order);
            return (
              evalAstTaylorModel(rhs, stateTMs, params, tmpl) ??
              TaylorModel.constant(0, tmpl.numVars, tmpl.domain, tmpl.order)
            );
          });
        },
      };
    });

    const hybridTransitions: HybridTransition[] = transitionSpecs.map((ts) => {
      const linReset = allAffine ? transAffineResets.get(ts.id) : undefined;
      const firstLin = ts.guard.linearClauses?.[0];
      const linearGuard =
        ts.guard.linearClauses && ts.guard.linearClauses.length === 1 && firstLin
          ? { ...guardToLinearNormal(firstLin, stateIdxMap, totalDim), operator: "<=" as const }
          : undefined;
      const poly0 = ts.guard.polyAsts[0]?.ast;
      return {
        id: ts.id,
        sourceModeId: ts.sourceModeId,
        targetModeId: ts.targetModeId,
        linearGuard,
        guard: (y: TaylorModel[]) => {
          const tmpl = y[0]!;
          if (!poly0) return TaylorModel.constant(1, tmpl.numVars, tmpl.domain, tmpl.order);
          const stateTMs = new Map<string, TaylorModel>();
          for (let i = 0; i < n; i++) stateTMs.set(stateNames[i]!, y[i]!);
          return (
            evalAstTaylorModel(poly0, stateTMs, params, tmpl) ??
            TaylorModel.constant(1, tmpl.numVars, tmpl.domain, tmpl.order)
          );
        },
        linearReset: linReset,
        reset:
          !linReset && ts.reinits.size > 0
            ? (pre: Interval[]) => {
                const env = new Map<string, number>(params);
                for (let i = 0; i < n; i++) env.set(stateNames[i]!, pre[i]!.mid);
                return pre.map((iv, idx) => {
                  const sn = stateNames[idx];
                  if (!sn) return iv;
                  const rAst = ts.reinits.get(sn);
                  if (!rAst) return iv;
                  const v = evalAstNumber(rAst, env);
                  return v !== null ? new Interval(v, v) : iv;
                });
              }
            : undefined,
      };
    });

    const automaton: HybridAutomaton = { modes: hybridModes, transitions: hybridTransitions };
    const modeSpecById = new Map<string, ModeSpec>(modeSpecs.map((m) => [m.id, m]));
    const transSpecById = new Map<string, TransitionSpec>(transitionSpecs.map((t) => [t.id, t]));

    // Pick initial feasible mode(s)
    interface BranchState {
      modeId: string;
      cpz: ConstrainedPolynomialZonotope;
      time: number;
      activeGuards: Set<string>;
    }
    const activeBranches: BranchState[] = [];
    for (const ms of modeSpecs) {
      let boolOk = true;
      for (const [bk, bv] of ms.boolAssigns) {
        if ((boolInitials.get(bk) ?? false) !== bv) {
          boolOk = false;
          break;
        }
      }
      if (!boolOk) continue;

      let branchCpz = initCpz;
      let feasible = true;
      for (const sg of ms.stayGuards) {
        const res = intersectCpzWithParsedGuard(branchCpz, sg, stateNames, stateIdxMap, params);
        if (!res.feasible) {
          feasible = false;
          break;
        }
        branchCpz = res.cpz;
      }
      if (feasible) {
        activeBranches.push({ modeId: ms.id, cpz: branchCpz, time: 0, activeGuards: new Set() });
      }
    }
    if (activeBranches.length === 0) {
      activeBranches.push({ modeId: modeSpecs[0]!.id, cpz: initCpz, time: 0, activeGuards: new Set() });
    }

    const breachedStates = new Map<string, { detail: string; range: Range }>();
    const checkBoxBounds = (box: Interval[], contextLabel: string): void => {
      for (let i = 0; i < n; i++) {
        const sName = stateNames[i]!;
        if (breachedStates.has(sName)) continue;
        const info = scope.vars.get(sName);
        const iv = box[i]!;
        if (iv.lo > iv.hi + 1e-9) continue;
        if (info?.max !== undefined && iv.hi > info.max + 1e-6) {
          breachedStates.set(sName, {
            detail: `${contextLabel} reaches ${sName}_hi=${iv.hi.toFixed(4)} > max=${info.max}`,
            range: info.range,
          });
        } else if (info?.min !== undefined && iv.lo < info.min - 1e-6) {
          breachedStates.set(sName, {
            detail: `${contextLabel} reaches ${sName}_lo=${iv.lo.toFixed(4)} < min=${info.min}`,
            range: info.range,
          });
        }
      }
    };

    // Check initial state bounds
    checkBoxBounds(initCpz.toIntervalBox(), `initial state in '${modeSpecs[0]!.id}'`);

    const numSteps = Math.max(1, Math.min(80, Math.ceil(horizon / dt)));
    let worklist = activeBranches;

    for (let step = 0; step < numSteps && worklist.length > 0 && breachedStates.size < boundedStates.length; step++) {
      const nextWorklist: BranchState[] = [];
      const seenModeSignatures = new Set<string>();

      for (const br of worklist) {
        const prevBox = br.cpz.toIntervalBox();
        let stepRes;
        try {
          stepRes = propagateHybridStepWithCpz({
            automaton,
            modeId: br.modeId,
            state: br.cpz,
            dt,
            time: br.time,
            maxSplits: 4,
            maxSubdomains: 16,
          });
        } catch {
          continue;
        }

        const ms = modeSpecById.get(br.modeId)!;
        // Intersect continuous result with stay invariant (if `if` mode has one)
        let stayCpz = stepRes.continuousCpz;
        let stayFeasible = stepRes.modeInvariantFeasible;
        if (stayFeasible && ms.stayGuards.length > 0) {
          for (const sg of ms.stayGuards) {
            const stayRes = intersectCpzWithParsedGuard(stayCpz, sg, stateNames, stateIdxMap, params);
            if (!stayRes.feasible) {
              stayFeasible = false;
              break;
            }
            stayCpz = stayRes.cpz;
          }
        }

        // Check bounds on stay set (or tube clipped to stay invariant when stepping across a switching surface)
        const hasTriggeredTransition = stepRes.triggeredTransitions.length > 0;
        const triggeredWhenEdge = stepRes.triggeredTransitions.find(
          (t) => transSpecById.get(t.transitionId)?.isWhenEdge,
        );
        const triggeredWhenSpec = triggeredWhenEdge ? transSpecById.get(triggeredWhenEdge.transitionId) : undefined;
        const prevSatisfiedWhen =
          triggeredWhenSpec !== undefined &&
          intersectCpzWithParsedGuard(br.cpz, triggeredWhenSpec.guard, stateNames, stateIdxMap, params).feasible;

        if (stayFeasible) {
          const stayBox = stayCpz.toIntervalBox();
          if (!triggeredWhenEdge || prevSatisfiedWhen) {
            checkBoxBounds(stayBox, `mode '${br.modeId}' at t=${stepRes.nextTime.toFixed(3)}`);
          } else if (triggeredWhenSpec) {
            // Edge-triggered `when` crossed guard during (t, t+dt]: check pre-jump tube clipped to !guard
            const tubeBox = hullBoxes(prevBox, stepRes.continuousEnclosure);
            const preStay = intersectCpzWithParsedGuard(
              ConstrainedPolynomialZonotope.fromBox(tubeBox),
              negateParsedGuard(triggeredWhenSpec.guard),
              stateNames,
              stateIdxMap,
              params,
            );
            checkBoxBounds(
              preStay.feasible ? preStay.enclosure : triggeredWhenEdge.preJumpEnclosure,
              `mode '${br.modeId}' pre-jump at t=${stepRes.nextTime.toFixed(3)}`,
            );
          }
          if (!triggeredWhenEdge || triggeredWhenSpec?.reinits.size === 0 || prevSatisfiedWhen) {
            const sig = `${br.modeId}:${stayBox
              .slice(0, n)
              .map((iv) => `${iv.lo.toFixed(3)},${iv.hi.toFixed(3)}`)
              .join("|")}`;
            if (!seenModeSignatures.has(sig) && nextWorklist.length < 24) {
              seenModeSignatures.add(sig);
              const nextActive = new Set<string>();
              for (const tr of stepRes.triggeredTransitions) nextActive.add(tr.transitionId);
              nextWorklist.push({ modeId: br.modeId, cpz: stayCpz, time: stepRes.nextTime, activeGuards: nextActive });
            }
          }
        } else if (hasTriggeredTransition) {
          // Entire step crossed out of stay invariant; check tube clipped to stay invariant
          const tubeBox = hullBoxes(prevBox, stepRes.continuousEnclosure);
          let tubeStay = ConstrainedPolynomialZonotope.fromBox(tubeBox);
          let tubeOk = true;
          for (const sg of ms.stayGuards) {
            const r = intersectCpzWithParsedGuard(tubeStay, sg, stateNames, stateIdxMap, params);
            if (!r.feasible) {
              tubeOk = false;
              break;
            }
            tubeStay = r.cpz;
          }
          if (tubeOk) {
            checkBoxBounds(
              tubeStay.toIntervalBox(),
              `mode '${br.modeId}' switching surface at t=${stepRes.nextTime.toFixed(3)}`,
            );
          }
        }

        // Process triggered outgoing transitions
        for (const tr of stepRes.triggeredTransitions) {
          const tSpec = transSpecById.get(tr.transitionId);
          if (tSpec?.isWhenEdge && br.activeGuards.has(tr.transitionId)) {
            // Edge-triggered `when` already fired while guard remained active
            continue;
          }

          let jumpCpz = tr.postJumpCpz;
          // If crossing an `if` boundary from a stay-infeasible step, refine crossing on tube hull
          if (tSpec && !tSpec.isWhenEdge && !stayFeasible && tSpec.reinits.size === 0) {
            const tubeBox = hullBoxes(prevBox, stepRes.continuousEnclosure);
            const tubeCpz = ConstrainedPolynomialZonotope.fromBox(tubeBox);
            const refined = intersectCpzWithParsedGuard(tubeCpz, tSpec.guard, stateNames, stateIdxMap, params);
            if (refined.feasible) {
              const targetMs = modeSpecById.get(tr.targetModeId);
              let refinedTarget = refined.cpz;
              if (targetMs) {
                for (const sg of targetMs.stayGuards) {
                  const sr = intersectCpzWithParsedGuard(refinedTarget, sg, stateNames, stateIdxMap, params);
                  if (sr.feasible) refinedTarget = sr.cpz;
                }
              }
              jumpCpz = refinedTarget;
            }
          } else if (tSpec?.isWhenEdge && tSpec.reinits.size > 0 && !prevSatisfiedWhen) {
            // Refine `when` zero-crossing on the step tube boundary g(x) == 0 before applying reset
            const tubeBox = hullBoxes(prevBox, stepRes.continuousEnclosure);
            const tubeCpz = ConstrainedPolynomialZonotope.fromBox(tubeBox);
            const firstClause = tSpec.guard.linearClauses?.[0];
            if (tSpec.guard.linearClauses?.length === 1 && firstClause) {
              const lg = guardToLinearNormal(firstClause, stateIdxMap, totalDim);
              const cross = tubeCpz.intersectGuardWithDomainSplitting(
                { normal: lg.normal, threshold: lg.threshold, operator: "==" },
                { maxSplits: 4, maxSubdomains: 16 },
              );
              if (cross.feasible) {
                const ht = hybridTransitions.find((h) => h.id === tr.transitionId);
                if (ht?.linearReset) {
                  jumpCpz = cross.cpz.linearMap(ht.linearReset.matrix, ht.linearReset.offset);
                } else if (ht?.reset) {
                  jumpCpz = ConstrainedPolynomialZonotope.fromBox(ht.reset(cross.enclosure));
                }
              }
            }
          }

          const jumpBox = jumpCpz.toIntervalBox();
          checkBoxBounds(
            jumpBox,
            `transition '${tr.transitionId}' -> '${tr.targetModeId}' at t=${stepRes.nextTime.toFixed(3)}`,
          );

          const sig = `${tr.targetModeId}:${jumpBox
            .slice(0, n)
            .map((iv) => `${iv.lo.toFixed(3)},${iv.hi.toFixed(3)}`)
            .join("|")}`;
          if (!seenModeSignatures.has(sig) && nextWorklist.length < 24) {
            seenModeSignatures.add(sig);
            const nextActive = new Set<string>(br.activeGuards);
            nextActive.add(tr.transitionId);
            nextWorklist.push({
              modeId: tr.targetModeId,
              cpz: jumpCpz,
              time: stepRes.nextTime,
              activeGuards: nextActive,
            });
          }
        }
      }

      worklist = nextWorklist;
    }

    for (const [varName, breach] of breachedStates) {
      out.push(emitDiag(ModelicaErrorCode.FORMAL_CPZ_HYBRID_BREACH, breach.range, varName, breach.detail));
    }
  }

  return out;
}

// =============================================================================
// M7828: External "C" / Pointer-Handle Ownership & Shape Verification
// =============================================================================

type AlgStmt =
  | { kind: "assign"; lhs: string; lhsField?: string | undefined; rhs: string; line: number; range: Range }
  | { kind: "call"; fn: string; args: string[]; line: number; range: Range }
  | { kind: "if"; cond: string; thenBody: AlgStmt[]; elseBody: AlgStmt[]; line: number; range: Range }
  | { kind: "loop"; body: AlgStmt[]; line: number; range: Range }
  | { kind: "return"; expr?: string | undefined; line: number; range: Range };

const ALLOC_FN_RE =
  /^(?:malloc|calloc|realloc|alloc|alloc_handle|alloc_buffer|c_alloc|c_malloc|create_handle|create_buffer|new_node|new_handle|allocate)$/i;
const FREE_FN_RE = /^(?:free|c_free|dealloc|deallocate|free_handle|free_buffer|release|destroy|destructor)$/i;
const MOVE_FN_RE = /^(?:move|transfer|take|std\.move)$/i;
const MUT_BORROW_FN_RE = /^(?:borrow_mut|mut_borrow|mut_ref|ref_mut)$/i;
const SHARED_BORROW_FN_RE = /^(?:borrow|borrow_shared|shared_borrow|ref|const_ref)$/i;
const END_BORROW_FN_RE = /^(?:end_borrow|drop_borrow|release_borrow)$/i;
const DEREF_READ_FN_RE = /^(?:deref|read_ptr|load_ptr|peek|get_val|read_handle)$/i;
const DEREF_WRITE_FN_RE = /^(?:write_ptr|store_ptr|poke|set_val|write_handle)$/i;

function splitArgList(argStr: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      const part = argStr.slice(start, i).trim();
      if (part) args.push(part);
      start = i + 1;
    }
  }
  const tail = argStr.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

function parseAlgorithmStmts(stmts: StatementSpan[], lineStarts: number[]): AlgStmt[] {
  const out: AlgStmt[] = [];
  for (const st of stmts) {
    if (/^if\b/i.test(st.maskedText)) {
      const branches = parseIfBlock(st);
      if (branches && branches.length >= 1) {
        const buildIfChain = (idx: number): AlgStmt => {
          const br = branches[idx]!;
          const thenBody = parseAlgorithmStmts(br.stmts, lineStarts);
          let elseBody: AlgStmt[] = [];
          if (idx + 1 < branches.length) {
            const nxt = branches[idx + 1]!;
            if (nxt.condStr === null) {
              elseBody = parseAlgorithmStmts(nxt.stmts, lineStarts);
            } else {
              elseBody = [buildIfChain(idx + 1)];
            }
          }
          return {
            kind: "if",
            cond: br.condStr ?? "true",
            thenBody,
            elseBody,
            line: st.startLine,
            range: st.range,
          };
        };
        out.push(buildIfChain(0));
        continue;
      }
    }
    if (/^(?:for|while)\b/i.test(st.maskedText)) {
      const loopM = /^(?:for|while)\b[\s\S]*?\bloop\b([\s\S]*?)\bend\s+(?:for|while)\s*$/i.exec(st.text);
      const loopMaskedM = /^(?:for|while)\b[\s\S]*?\bloop\b([\s\S]*?)\bend\s+(?:for|while)\s*$/i.exec(st.maskedText);
      if (loopM && loopMaskedM) {
        const bodyText = loopM[1]!;
        const bodyMasked = loopMaskedM[1]!;
        const inner = splitTopLevelStatementsWithOffsets(bodyText, bodyMasked, 0, bodyText.length, lineStarts);
        out.push({
          kind: "loop",
          body: parseAlgorithmStmts(inner, lineStarts),
          line: st.startLine,
          range: st.range,
        });
        continue;
      }
    }
    const retM = /^\s*return\b(?:\s+([\s\S]+))?$/i.exec(st.text);
    if (retM) {
      out.push({ kind: "return", expr: retM[1]?.trim(), line: st.startLine, range: st.range });
      continue;
    }

    const eq = splitTopLevelEquation(st.text);
    if (eq && (eq.op === ":=" || eq.op === "=")) {
      const fieldM = /^([A-Za-z_]\w*)(?:->|\.)([A-Za-z_]\w*)$/.exec(eq.lhs);
      if (fieldM) {
        out.push({
          kind: "assign",
          lhs: fieldM[1]!,
          lhsField: fieldM[2]!,
          rhs: eq.rhs,
          line: st.startLine,
          range: st.range,
        });
      } else {
        out.push({
          kind: "assign",
          lhs: eq.lhs.trim(),
          rhs: eq.rhs.trim(),
          line: st.startLine,
          range: st.range,
        });
      }
      continue;
    }

    const callM = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\(([\s\S]*)\)\s*$/.exec(st.text);
    if (callM) {
      out.push({
        kind: "call",
        fn: callM[1]!,
        args: splitArgList(callM[2]!),
        line: st.startLine,
        range: st.range,
      });
    }
  }
  return out;
}

function updateHeapPts(
  heap: SymbolicHeap,
  varName: string,
  updater: (fields: Record<string, string>) => Record<string, string> | null,
): SymbolicHeap {
  const nextSpatial: SpatialAtom[] = [];
  let updated = false;
  for (const atom of heap.spatial) {
    if (atom.kind === "pts" && atom.varName === varName) {
      const nextFields = updater({ ...atom.fields });
      if (nextFields !== null) {
        nextSpatial.push({ kind: "pts", varName, fields: nextFields });
      }
      updated = true;
    } else {
      nextSpatial.push(atom);
    }
  }
  if (!updated) {
    const initFields = updater({});
    if (initFields !== null) {
      nextSpatial.push({ kind: "pts", varName, fields: initFields });
    }
  }
  return { pure: [...heap.pure], spatial: nextSpatial };
}

function removeHeapPtsAndNullFacts(heap: SymbolicHeap, varName: string): SymbolicHeap {
  return {
    pure: heap.pure.filter((c) => {
      if (c.kind === "nonNull" || c.kind === "isNull") return c.varName !== varName;
      return true;
    }),
    spatial: heap.spatial.filter((a) => !(a.kind === "pts" && a.varName === varName)),
  };
}

/**
 * M7828 (`FORMAL_EXTERNAL_OWNERSHIP_SHAPE`):
 * Runs `OwnershipBorrowAnalyzer` (`OwnershipDomain`) + `ShapeDomain` over `external "C"`
 * and pointer-handle `algorithm` blocks to detect use-after-move/free, aliasing conflicts,
 * null/dangling dereferences, or leaked allocations.
 */
export function verifyModelicaExternalOwnershipShape(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const lineStarts = computeLineStarts(source);
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];
  const shapeDom = new ShapeDomain();

  for (const scope of scopes) {
    const allAlgStmts = [...scope.initialAlgorithms, ...scope.algorithms];
    const hasExternal = scope.externalClauses.length > 0;
    const hasPtrTaggedVars = Array.from(scope.vars.values()).some((v) => v.isPointerTagged);
    const hasPtrOpsInAlg = allAlgStmts.some((st) =>
      /\b(?:malloc|calloc|realloc|alloc|alloc_handle|alloc_buffer|c_alloc|c_malloc|free|c_free|dealloc|release|destroy|move|borrow|borrow_mut|end_borrow|deref|read_ptr|write_ptr)\s*\(|->|\.(?:next|prev)\b/i.test(
        st.maskedText,
      ),
    );

    if (!hasExternal && !hasPtrTaggedVars && !hasPtrOpsInAlg) continue;

    // Collect parameters and pointer-handle variables
    const paramSpecs: OwnershipParamSpec[] = [];
    const pointerVars = new Set<string>();
    const outputVars = new Set<string>();
    const varRanges = new Map<string, Range>();

    for (const [vn, info] of scope.vars) {
      varRanges.set(vn, info.range);
      if (info.isInput) {
        paramSpecs.push({ name: vn, origin: "param" });
      }
      if (info.isOutput) {
        outputVars.add(vn);
      }
      if (info.isPointerTagged) {
        pointerVars.add(vn);
      }
    }

    const parsedStmts = parseAlgorithmStmts(allAlgStmts, lineStarts);
    const analyzer = new OwnershipBorrowAnalyzer(paramSpecs);
    const initialHeap: SymbolicHeap = {
      pure: paramSpecs.map((p) => ({ kind: "nonNull", varName: p.name })),
      spatial: paramSpecs
        .filter((p) => pointerVars.has(p.name))
        .map((p) => ({ kind: "pts" as const, varName: p.name, fields: { next: "NULL", prev: "NULL" } })),
    };
    const initShape = ShapeState.fromHeaps([initialHeap]);

    const shapeIssues: Array<{ handleName: string; detail: string; range: Range }> = [];
    const recordedShapeKeys = new Set<string>();
    const addShapeIssue = (handleName: string, detail: string, range: Range) => {
      const k = `${handleName}|${range.startPosition.row}|${detail}`;
      if (recordedShapeKeys.has(k)) return;
      recordedShapeKeys.add(k);
      shapeIssues.push({ handleName, detail, range });
    };

    const callRe = /([A-Za-z_][A-Za-z0-9_.]*)\s*\(([^()]*)\)/g;
    const fieldRefRe = /\b([A-Za-z_]\w*)(?:->|\.)([A-Za-z_]\w*)\b/g;

    const inspectExprReads = (
      expr: string,
      runner: OwnershipBorrowAnalyzer,
      shape: ShapeState,
      line: number,
      range: Range,
    ): ShapeState => {
      let curShape = shape;
      // 1. Field dereference reads: `p->next` or `p.next`
      let fm: RegExpExecArray | null;
      fieldRefRe.lastIndex = 0;
      while ((fm = fieldRefRe.exec(expr)) !== null) {
        const ptr = fm[1]!;
        const field = fm[2]!;
        if (!pointerVars.has(ptr) && field !== "next" && field !== "prev" && field !== "data") continue;
        pointerVars.add(ptr);
        runner.applyEvent({ kind: "deref_read", variable: ptr, field, line });
        for (const h of curShape.disjuncts) {
          const safety = checkDerefSafety(h, ptr, field);
          if (!safety.safe) {
            const abduced = biAbducePrecondition(h, ptr, field);
            if (safety.definiteNull || abduced.nullDerefRisk || safety.mayBeDanglingOrMissing) {
              addShapeIssue(ptr, safety.reason, range);
            }
          }
        }
      }

      // 2. Call expressions inside RHS (`deref(p)`, `read_ptr(p)`, `c_fn(a, b)`)
      let cm: RegExpExecArray | null;
      callRe.lastIndex = 0;
      while ((cm = callRe.exec(expr)) !== null) {
        const fn = cm[1]!;
        const baseFn = fn.split(".").pop() ?? fn;
        const args = splitArgList(cm[2]!);
        if (DEREF_READ_FN_RE.test(baseFn) && args[0]) {
          const ptr = args[0].trim();
          if (/^[A-Za-z_]\w*$/.test(ptr)) {
            pointerVars.add(ptr);
            runner.applyEvent({ kind: "deref_read", variable: ptr, line });
            for (const h of curShape.disjuncts) {
              const safety = checkDerefSafety(h, ptr, "next");
              if (!safety.safe && (safety.definiteNull || safety.mayBeDanglingOrMissing)) {
                addShapeIssue(ptr, safety.reason, range);
              }
            }
          }
        } else if (
          !ALLOC_FN_RE.test(baseFn) &&
          !MOVE_FN_RE.test(baseFn) &&
          !MUT_BORROW_FN_RE.test(baseFn) &&
          !SHARED_BORROW_FN_RE.test(baseFn)
        ) {
          const ptrArgs = args.map((a) => a.trim()).filter((a) => pointerVars.has(a));
          if (ptrArgs.length > 0) {
            runner.applyEvent({
              kind: "alias_call",
              callee: fn,
              args: ptrArgs.map((a) => ({ variable: a, mutable: true })),
              line,
            });
            for (const h of curShape.disjuncts) {
              runner.verifyShapeSeparation(h, ptrArgs, "next", line);
            }
          }
        }
      }
      return curShape;
    };

    const walkStmts = (
      stmts: readonly AlgStmt[],
      runner: OwnershipBorrowAnalyzer,
      shape: ShapeState,
    ): { runner: OwnershipBorrowAnalyzer; shape: ShapeState } => {
      let curRunner = runner;
      let curShape = shape;

      for (const stmt of stmts) {
        if (stmt.kind === "if") {
          const thenRes = walkStmts(stmt.thenBody, curRunner.clone(), curShape.clone());
          const elseRes = walkStmts(stmt.elseBody, curRunner.clone(), curShape.clone());
          thenRes.runner.joinFrom(elseRes.runner);
          curRunner = thenRes.runner;
          curShape = shapeDom.join(thenRes.shape, elseRes.shape);
          continue;
        }
        if (stmt.kind === "loop") {
          const bodyRes = walkStmts(stmt.body, curRunner.clone(), curShape.clone());
          curRunner.joinFrom(bodyRes.runner);
          curShape = shapeDom.widen(curShape, shapeDom.join(curShape, bodyRes.shape));
          continue;
        }
        if (stmt.kind === "return") {
          if (stmt.expr && pointerVars.has(stmt.expr)) {
            curRunner.applyEvent({ kind: "return_ref", variable: stmt.expr, line: stmt.line });
          }
          continue;
        }
        if (stmt.kind === "call") {
          const baseFn = stmt.fn.split(".").pop() ?? stmt.fn;
          if (FREE_FN_RE.test(baseFn) && stmt.args[0]) {
            const target = stmt.args[0].trim();
            if (/^[A-Za-z_]\w*$/.test(target)) {
              pointerVars.add(target);
              curRunner.applyEvent({ kind: "free", variable: target, line: stmt.line });
              curShape = ShapeState.fromHeaps(curShape.disjuncts.map((h) => removeHeapPtsAndNullFacts(h, target)));
            }
          } else if (END_BORROW_FN_RE.test(baseFn) && stmt.args[0]) {
            const borrower = stmt.args[0].trim();
            curRunner.applyEvent({ kind: "end_borrow", borrower, line: stmt.line });
          } else if (DEREF_WRITE_FN_RE.test(baseFn) && stmt.args[0]) {
            const target = stmt.args[0].trim();
            if (/^[A-Za-z_]\w*$/.test(target)) {
              pointerVars.add(target);
              curRunner.applyEvent({ kind: "deref_write", variable: target, line: stmt.line });
              for (const h of curShape.disjuncts) {
                const safety = checkDerefSafety(h, target, "next");
                if (!safety.safe && (safety.definiteNull || safety.mayBeDanglingOrMissing)) {
                  addShapeIssue(target, safety.reason, stmt.range);
                }
              }
            }
          } else if (DEREF_READ_FN_RE.test(baseFn) && stmt.args[0]) {
            const target = stmt.args[0].trim();
            if (/^[A-Za-z_]\w*$/.test(target)) {
              pointerVars.add(target);
              curRunner.applyEvent({ kind: "deref_read", variable: target, line: stmt.line });
              for (const h of curShape.disjuncts) {
                const safety = checkDerefSafety(h, target, "next");
                if (!safety.safe && (safety.definiteNull || safety.mayBeDanglingOrMissing)) {
                  addShapeIssue(target, safety.reason, stmt.range);
                }
              }
            }
          } else {
            const ptrArgs = stmt.args.map((a) => a.trim()).filter((a) => pointerVars.has(a));
            if (ptrArgs.length > 0) {
              curRunner.applyEvent({
                kind: "alias_call",
                callee: stmt.fn,
                args: ptrArgs.map((a) => ({ variable: a, mutable: true })),
                line: stmt.line,
              });
              for (const h of curShape.disjuncts) {
                curRunner.verifyShapeSeparation(h, ptrArgs, "next", stmt.line);
              }
            }
          }
          continue;
        }

        // Assignment statement
        if (stmt.lhsField) {
          // `p->next := val` or `p.next := val`
          pointerVars.add(stmt.lhs);
          curRunner.applyEvent({ kind: "deref_write", variable: stmt.lhs, field: stmt.lhsField, line: stmt.line });
          curShape = inspectExprReads(stmt.rhs, curRunner, curShape, stmt.line, stmt.range);
          const rhsIdent = /^[A-Za-z_]\w*$/.test(stmt.rhs) ? stmt.rhs : "NULL";
          const nextHeaps: SymbolicHeap[] = [];
          for (const h of curShape.disjuncts) {
            const safety = checkDerefSafety(h, stmt.lhs, stmt.lhsField);
            if (!safety.safe && (safety.definiteNull || safety.mayBeDanglingOrMissing)) {
              addShapeIssue(stmt.lhs, safety.reason, stmt.range);
            }
            const updated = updateHeapPts(h, stmt.lhs, (fields) => {
              fields[stmt.lhsField!] = rhsIdent;
              return fields;
            });
            if (stmt.lhsField === "next" || stmt.lhsField === "prev") {
              if (!isAcyclic(updated, stmt.lhs, "next") && rhsIdent === stmt.lhs) {
                addShapeIssue(
                  stmt.lhs,
                  `Self-referential cycle created on '${stmt.lhs}->${stmt.lhsField}'`,
                  stmt.range,
                );
              }
              const lhsPts = updated.spatial.find(
                (a): a is Extract<SpatialAtom, { kind: "pts" }> => a.kind === "pts" && a.varName === stmt.lhs,
              );
              if (stmt.lhsField === "prev" || Object.prototype.hasOwnProperty.call(lhsPts?.fields ?? {}, "prev")) {
                const sym = verifyDoublyLinkedSymmetry(updated, "next", "prev");
                for (const v of sym.violations) {
                  if (v.kind === "mismatched-backlink" || v.kind === "mismatched-forward-link") {
                    addShapeIssue(v.node, v.message, stmt.range);
                  }
                }
              }
            }
            nextHeaps.push(updated);
          }
          curShape = ShapeState.fromHeaps(nextHeaps);
          continue;
        }

        // Plain `lhs := rhs`
        const rhsCallM = /^([A-Za-z_][A-Za-z0-9_.]*)\s*\(([\s\S]*)\)$/.exec(stmt.rhs);
        if (rhsCallM) {
          const fn = rhsCallM[1]!;
          const baseFn = fn.split(".").pop() ?? fn;
          const args = splitArgList(rhsCallM[2]!);
          if (ALLOC_FN_RE.test(baseFn) || (/constructor$/i.test(baseFn) && pointerVars.has(stmt.lhs))) {
            pointerVars.add(stmt.lhs);
            curRunner.applyEvent({ kind: "alloc", variable: stmt.lhs, origin: "heap", line: stmt.line });
            curShape = ShapeState.fromHeaps(
              curShape.disjuncts.map((h) => ({
                pure: [...removeHeapPtsAndNullFacts(h, stmt.lhs).pure, { kind: "nonNull", varName: stmt.lhs }],
                spatial: [
                  ...removeHeapPtsAndNullFacts(h, stmt.lhs).spatial,
                  { kind: "pts", varName: stmt.lhs, fields: { next: "NULL", prev: "NULL" } },
                ],
              })),
            );
            continue;
          }
          if (MOVE_FN_RE.test(baseFn) && args[0]) {
            const srcPtr = args[0].trim();
            pointerVars.add(srcPtr);
            pointerVars.add(stmt.lhs);
            curRunner.applyEvent({ kind: "move", from: srcPtr, to: stmt.lhs, line: stmt.line });
            curShape = ShapeState.fromHeaps(
              curShape.disjuncts.map((h) => {
                const srcPts = h.spatial.find((a) => a.kind === "pts" && a.varName === srcPtr);
                const cleaned = removeHeapPtsAndNullFacts(removeHeapPtsAndNullFacts(h, stmt.lhs), srcPtr);
                if (srcPts && srcPts.kind === "pts") {
                  cleaned.pure.push({ kind: "nonNull", varName: stmt.lhs });
                  cleaned.spatial.push({ kind: "pts", varName: stmt.lhs, fields: { ...srcPts.fields } });
                }
                return cleaned;
              }),
            );
            continue;
          }
          if (MUT_BORROW_FN_RE.test(baseFn) && args[0]) {
            const target = args[0].trim();
            pointerVars.add(target);
            pointerVars.add(stmt.lhs);
            curRunner.applyEvent({ kind: "mut_borrow", borrower: stmt.lhs, target, line: stmt.line });
            curShape = ShapeState.fromHeaps(
              curShape.disjuncts.map((h) => ({
                pure: [...h.pure, { kind: "eq", lhs: stmt.lhs, rhs: target }],
                spatial: [...h.spatial],
              })),
            );
            continue;
          }
          if (SHARED_BORROW_FN_RE.test(baseFn) && args[0]) {
            const target = args[0].trim();
            pointerVars.add(target);
            pointerVars.add(stmt.lhs);
            curRunner.applyEvent({ kind: "shared_borrow", borrower: stmt.lhs, target, line: stmt.line });
            continue;
          }
        }

        // NULL assignment
        if (/^(?:NULL|null|nullptr)$/i.test(stmt.rhs) && pointerVars.has(stmt.lhs)) {
          const prevRec = curRunner.getRecord(stmt.lhs);
          if (prevRec && prevRec.origin === "heap" && prevRec.state === "owned" && !prevRec.escaped) {
            addShapeIssue(stmt.lhs, `Heap handle '${stmt.lhs}' overwritten with NULL without freeing`, stmt.range);
          }
          curShape = ShapeState.fromHeaps(
            curShape.disjuncts.map((h) => ({
              pure: [...removeHeapPtsAndNullFacts(h, stmt.lhs).pure, { kind: "isNull", varName: stmt.lhs }],
              spatial: removeHeapPtsAndNullFacts(h, stmt.lhs).spatial,
            })),
          );
          continue;
        }

        // Direct pointer alias `q := p`
        if (/^[A-Za-z_]\w*$/.test(stmt.rhs) && pointerVars.has(stmt.rhs)) {
          pointerVars.add(stmt.lhs);
          curRunner.applyEvent({ kind: "mut_borrow", borrower: stmt.lhs, target: stmt.rhs, line: stmt.line });
          curShape = ShapeState.fromHeaps(
            curShape.disjuncts.map((h) => ({
              pure: [...h.pure, { kind: "eq", lhs: stmt.lhs, rhs: stmt.rhs }],
              spatial: [...h.spatial],
            })),
          );
          continue;
        }

        curShape = inspectExprReads(stmt.rhs, curRunner, curShape, stmt.line, stmt.range);
      }

      return { runner: curRunner, shape: curShape };
    };

    const finalRes = walkStmts(parsedStmts, analyzer, initShape);

    // Check `external "C"` call arguments for aliasing across pointer args
    for (const ext of scope.externalClauses) {
      const ptrArgs = ext.args.filter((a) => pointerVars.has(a));
      if (ptrArgs.length > 0) {
        finalRes.runner.applyEvent({
          kind: "alias_call",
          callee: ext.routineName,
          args: ptrArgs.map((a) => ({ variable: a, mutable: true })),
          line: ext.line,
        });
        for (const h of finalRes.shape.disjuncts) {
          finalRes.runner.verifyShapeSeparation(h, ptrArgs, "next", ext.line);
        }
      }
    }

    // Mark returned output pointers as escaped so output handles aren't flagged as leaked
    for (const outVar of outputVars) {
      if (pointerVars.has(outVar)) {
        const rec = finalRes.runner.getRecord(outVar);
        if (rec && rec.state !== "freed" && rec.state !== "moved") {
          finalRes.runner.applyEvent({
            kind: "escape",
            variable: outVar,
            destination: "return",
            line: parsedStmts[parsedStmts.length - 1]?.line ?? 1,
          });
        }
      }
    }

    const exitLine =
      scope.externalClauses[0]?.line ??
      parsedStmts[parsedStmts.length - 1]?.line ??
      offsetToPosition(lineStarts, scope.endOffset).line + 1;
    const summaryRes = finalRes.runner.finalize(scope.name, paramSpecs, exitLine);

    const emittedDiagKeys = new Set<string>();
    for (const v of summaryRes.violations) {
      const targetStmt = allAlgStmts.find((s) => s.startLine === v.line);
      const range = targetStmt?.range ?? varRanges.get(v.variable) ?? scope.range;
      const key = `${v.variable}|${v.line}|${v.code}`;
      if (emittedDiagKeys.has(key)) continue;
      emittedDiagKeys.add(key);
      out.push(
        emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_OWNERSHIP_SHAPE, range, v.variable, `${v.code}: ${v.message}`),
      );
    }

    for (const si of shapeIssues) {
      const line = si.range.startPosition.row + 1;
      const key = `${si.handleName}|${line}`;
      if (
        summaryRes.violations.some((v) => v.variable === si.handleName && v.line === line) ||
        emittedDiagKeys.has(key)
      ) {
        continue;
      }
      emittedDiagKeys.add(key);
      out.push(emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_OWNERSHIP_SHAPE, si.range, si.handleName, si.detail));
    }
  }

  return out;
}

// =============================================================================
// M7829: Critical Pair Analysis (`runCPA`) — Bidirectional Modelica<->SysML2 TGG
// =============================================================================

function parseKeyValueFields(raw: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const pairRe = /([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^,)\]}]+))/g;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(raw)) !== null) {
    const k = m[1]!;
    const v = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    fields[k] = v;
  }
  return fields;
}

function defaultModelicaNodeForKind(kind: string): string {
  switch (kind.toLowerCase()) {
    case "block":
      return "ModelicaBlock";
    case "connector":
      return "ModelicaConnector";
    case "class":
      return "ClassDefinition";
    default:
      return "ModelicaModel";
  }
}

function defaultSysmlTargetForKind(kind: string): string {
  return kind.toLowerCase() === "connector" ? "PortDefinition" : "PartDefinition";
}

function buildTggRuleFromFields(
  fields: Record<string, string>,
  fallbackName: string,
  enclosingKind: string,
): TGGRuleOptions {
  const ruleName = fields["name"] ?? fields["ruleName"] ?? fields["rule"] ?? fields["id"] ?? fallbackName;
  const sourceNode =
    fields["source"] ??
    fields["sourceType"] ??
    fields["from"] ??
    fields["modelicaType"] ??
    defaultModelicaNodeForKind(enclosingKind);
  const targetNode =
    fields["target"] ??
    fields["targetType"] ??
    fields["to"] ??
    fields["sysmlType"] ??
    defaultSysmlTargetForKind(enclosingKind);
  const sourceLang = fields["sourceLang"] ?? fields["fromLang"] ?? "modelica";
  const targetLang = fields["targetLang"] ?? fields["toLang"] ?? "sysml2";
  const priority =
    fields["priority"] !== undefined && Number.isFinite(Number(fields["priority"])) ? Number(fields["priority"]) : 0;
  const discriminator = fields["kind"] ?? fields["discriminator"] ?? fields["guard"] ?? fields["stereotype"];
  const targetKind = fields["targetKind"] ?? fields["targetDiscriminator"];
  const bindKeys = (fields["bind"] ?? fields["binding"] ?? fields["attr"] ?? "name")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const nac = fields["nac"] ?? fields["not"];

  const whereConstraints: TGGConstraint[] = [];
  if (nac) {
    whereConstraints.push({ kind: "not", args: [nac] });
  }
  if (fields["dialect"]) {
    whereConstraints.push({ kind: "exprMap", args: ["expr", "targetExpr", fields["dialect"]] });
  }

  return {
    name: ruleName,
    sourceLang,
    targetLang,
    priority,
    source: ($: unknown, v: (n: string) => string) => {
      const proxy = $ as Record<string, (bindings: Record<string, unknown>) => unknown>;
      const bindings: Record<string, unknown> = {};
      for (const bk of bindKeys) bindings[bk] = v(bk);
      if (discriminator !== undefined) bindings["kind"] = discriminator;
      return proxy[sourceNode]!(bindings);
    },
    target: ($: unknown, v: (n: string) => string) => {
      const proxy = $ as Record<string, (bindings: Record<string, unknown>) => unknown>;
      const bindings: Record<string, unknown> = {};
      for (const bk of bindKeys) bindings[bk] = v(bk);
      if (targetKind !== undefined) bindings["kind"] = targetKind;
      return proxy[targetNode]!(bindings);
    },
    ...(whereConstraints.length > 0 ? { where: () => whereConstraints } : {}),
  };
}

/**
 * M7829 (`FORMAL_TGG_CONFLUENCE_CONFLICT`):
 * Runs `runCPA` from `@modelscript/dsl` over Modelica `@SysmlSync` and
 * `annotation(__modelscript(tgg=...))` bidirectional sync rules to flag
 * non-confluent overlaps, target collisions, or cyclic translation loops.
 */
export function verifyModelicaTggConfluence(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const lineStarts = computeLineStarts(source);
  const scopes = extractClassScopes(source, arena, className);

  interface ExtractedRule {
    rule: TGGRuleOptions;
    range: Range;
  }
  const extracted: ExtractedRule[] = [];
  const seenSpans = new Set<string>();

  const findEnclosingKind = (offset: number): string => {
    let best: ClassScope | undefined;
    for (const s of scopes) {
      if (offset >= s.startOffset && offset <= s.endOffset) {
        if (!best || s.endOffset - s.startOffset < best.endOffset - best.startOffset) {
          best = s;
        }
      }
    }
    return best?.kind ?? "model";
  };

  const findEnclosingName = (offset: number): string => {
    let best: ClassScope | undefined;
    for (const s of scopes) {
      if (offset >= s.startOffset && offset <= s.endOffset) {
        if (!best || s.endOffset - s.startOffset < best.endOffset - best.startOffset) {
          best = s;
        }
      }
    }
    return best?.name ?? "Model";
  };

  const inRequestedScope = (offset: number): boolean => {
    if (!className) return true;
    return scopes.some((s) => offset >= s.startOffset && offset <= s.endOffset);
  };

  // 1. Scan `@SysmlSync(...)` / `@TggRule(...)` / `@SyncRule(...)` comment directives
  const syncTagRe = /@(?:SysmlSync|TggRule|SyncRule)\s*\(/gi;
  let sm: RegExpExecArray | null;
  while ((sm = syncTagRe.exec(source)) !== null) {
    const openIdx = sm.index + sm[0].length - 1;
    const closeIdx = findMatchingDelimiter(source, openIdx, "(", ")");
    if (closeIdx <= openIdx) continue;
    if (!inRequestedScope(sm.index)) continue;

    const spanKey = `${sm.index}:${closeIdx}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);

    const inner = source.slice(openIdx + 1, closeIdx);
    const fields = parseKeyValueFields(inner);
    const encName = findEnclosingName(sm.index);
    const encKind = findEnclosingKind(sm.index);
    const rule = buildTggRuleFromFields(fields, `${encName}_SysmlSync_${extracted.length + 1}`, encKind);
    extracted.push({
      rule,
      range: offsetToRange(lineStarts, sm.index, closeIdx + 1),
    });
  }

  // 2. Scan `annotation(__modelscript(tgg=...))` / `annotation(__modelscript(tgg(...)))`
  const msRe = /__modelscript\s*\(/g;
  let mm: RegExpExecArray | null;
  while ((mm = msRe.exec(source)) !== null) {
    const openIdx = mm.index + mm[0].length - 1;
    const closeIdx = findMatchingDelimiter(source, openIdx, "(", ")");
    if (closeIdx <= openIdx) continue;
    if (!inRequestedScope(mm.index)) continue;

    const body = source.slice(openIdx + 1, closeIdx);
    const encName = findEnclosingName(mm.index);
    const encKind = findEnclosingKind(mm.index);

    // Match `tgg(...)`, `tgg = (...)`, `tgg = {...}`, `tgg = "..."`, `sysmlSync(...)`, `sync(...)`
    const subTagRe = /\b(?:tgg|tggRule|sysmlSync|syncRule|sync)\b\s*(?:=\s*)?(?:(\()|(\{)|"([^"]*)")/gi;
    let sub: RegExpExecArray | null;
    while ((sub = subTagRe.exec(body)) !== null) {
      let innerRaw = "";
      let absStart = openIdx + 1 + sub.index;
      let absEnd = absStart + sub[0].length;
      if (sub[1]) {
        const subOpen = sub.index + sub[0].length - 1;
        const subClose = findMatchingDelimiter(body, subOpen, "(", ")");
        if (subClose > subOpen) {
          innerRaw = body.slice(subOpen + 1, subClose);
          absEnd = openIdx + 1 + subClose + 1;
        }
      } else if (sub[2]) {
        const subOpen = sub.index + sub[0].length - 1;
        const subClose = findMatchingDelimiter(body, subOpen, "{", "}");
        if (subClose > subOpen) {
          innerRaw = body.slice(subOpen + 1, subClose);
          absEnd = openIdx + 1 + subClose + 1;
        }
      } else if (sub[3] !== undefined) {
        innerRaw = sub[3];
      }

      if (!innerRaw.trim()) continue;
      const spanKey = `${absStart}:${absEnd}`;
      if (seenSpans.has(spanKey)) continue;
      seenSpans.add(spanKey);

      const fields = parseKeyValueFields(innerRaw);
      const rule = buildTggRuleFromFields(fields, `${encName}_Tgg_${extracted.length + 1}`, encKind);
      extracted.push({
        rule,
        range: offsetToRange(lineStarts, absStart, absEnd),
      });
    }
  }

  if (extracted.length < 2 && extracted.every((e) => e.rule.sourceLang !== e.rule.targetLang)) {
    return [];
  }

  const report = runCPA(extracted.map((e) => e.rule));
  if (!report.hasConflicts) return [];

  const rangeByRule = new Map<string, Range>(extracted.map((e) => [e.rule.name, e.range]));
  const emittedPairs = new Set<string>();
  const out: ModelicaDiagnostic[] = [];

  for (const conflict of report.conflicts) {
    const pairKey = `${conflict.kind}:${conflict.rule1}:${conflict.rule2 ?? ""}`;
    if (emittedPairs.has(pairKey)) continue;
    emittedPairs.add(pairKey);

    const range = rangeByRule.get(conflict.rule1) ?? rangeByRule.get(conflict.rule2 ?? "") ?? extracted[0]!.range;
    out.push(emitDiag(ModelicaErrorCode.FORMAL_TGG_CONFLUENCE_CONFLICT, range, conflict.rule1, conflict.description));
  }

  return out;
}

// =============================================================================
// Unified Entrypoint (`M7827`–`M7829`)
// =============================================================================

/**
 * Runs all three Modelica niche formal verification engines (`M7827`–`M7829`):
 *   - `M7827`: `ConstrainedPolynomialZonotope` guarded hybrid mode-switching reachability
 *   - `M7828`: `OwnershipDomain` + `ShapeDomain` over `external "C"` / pointer-handle `algorithm` blocks
 *   - `M7829`: `runCPA` over `@SysmlSync` / `annotation(__modelscript(tgg=...))` TGG rules
 */
export function verifyModelicaHybridOwnershipTggLints(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  return [
    ...verifyModelicaCpzHybridReach(source, arena, className),
    ...verifyModelicaExternalOwnershipShape(source, arena, className),
    ...verifyModelicaTggConfluence(source, arena, className),
  ];
}
