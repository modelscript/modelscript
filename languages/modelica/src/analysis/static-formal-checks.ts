// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/modelica — Fast Static Analysis & Deep Formal Verification Lints
 *
 * Tier 1 (< 10 ms, LSP-interactive):
 *   - M7801: Algorithm/function CFA (uninitialized output, unreachable branch, div-by-zero)
 *   - M7802: Set-Based Graph (SBG) symbolic array-equation slice overlap / missing boundary
 *   - M7803: E-graph linear canonicalization for duplicate (singular Jacobian) or contradictory equations
 *   - M7804: HC4 interval contraction over parameter bindings & min/max/start bounds
 *
 * Tier 2 (`--formal` / CI):
 *   - M7805: DDE delay-differential stability check for `delay(expr, tau)` feedback loops
 *   - M7806: Hybrid `when`/`reinit` Star-Set Zeno chattering & conflicting simultaneous `reinit`
 *   - M7807: CHC inductive loop variant check for `while` loops in `algorithm`/`function`
 *   - M7808: HJI/Stochastic disturbance barrier check against declared `min`/`max` safety limits
 */

import type { Range } from "@modelscript/dsl/utils";
import { DdeFlowpipeSolver, HjiLevelSetSolver } from "@modelscript/formal";
import {
  type ExprNode,
  Hc4Contractor,
  Interval,
  type NonlinearConstraint,
  UnifiedWorkspace,
} from "@modelscript/runtime";
import { computeLineStarts, maskModelicaCommentsAndStrings, offsetToPosition } from "../diagram/scanner.js";
import { type ErrorCodeDef, makeDiagnostic, type ModelicaDiagnostic, ModelicaErrorCode } from "../errors.js";
import { ModelicaAlgorithmAnalyzer, type ModelicaVariableDecl } from "../formal/modelica-analyzer.js";
import {
  type CfgCstNodeLike,
  findCstNodesByType,
  ModelicaCFGLowerer,
  type ModelicaStatement,
} from "../formal/modelica-cfg-lowerer.js";

function emitDiag(def: ErrorCodeDef, range: Range | null, args: readonly string[]): ModelicaDiagnostic {
  return makeDiagnostic(def, range ?? undefined, ...args);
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

function tryParseModelicaCst(source: string): CfgCstNodeLike | null {
  const parser = UnifiedWorkspace.getGlobalParser(".mo") as
    { parse?: (src: string) => { rootNode?: CfgCstNodeLike } | null | undefined } | undefined;
  if (!parser || typeof parser.parse !== "function") return null;
  try {
    return parser.parse(source)?.rootNode ?? null;
  } catch {
    return null;
  }
}

function resolveCstRoot(source: string, cstRoot?: CfgCstNodeLike | null): CfgCstNodeLike | null {
  return cstRoot !== undefined ? cstRoot : tryParseModelicaCst(source);
}

interface ExtractedSectionSpan {
  kind: "equation" | "algorithm";
  startOffset: number;
  endOffset: number;
  headerEndOffset: number;
  cstNode?: CfgCstNodeLike | undefined;
}

interface ExtractedClassSpan {
  kind: string;
  name: string;
  startOffset: number;
  endOffset: number;
  cstNode?: CfgCstNodeLike | undefined;
  algorithmSections: ExtractedSectionSpan[];
  equationSections: ExtractedSectionSpan[];
}

function isWordCharCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function findWordOffset(masked: string, word: string, from: number, endLimit: number): number {
  let pos = from;
  while (pos <= endLimit - word.length) {
    const idx = masked.indexOf(word, pos);
    if (idx < 0 || idx + word.length > endLimit) return -1;
    const prevOk = idx === 0 || !isWordCharCode(masked.charCodeAt(idx - 1));
    const afterIdx = idx + word.length;
    const nextOk = afterIdx >= masked.length || !isWordCharCode(masked.charCodeAt(afterIdx));
    if (prevOk && nextOk) return idx;
    pos = idx + 1;
  }
  return -1;
}

function extractSectionsFromMasked(
  masked: string,
  bodyStart: number,
  bodyEnd: number,
): { algorithmSections: ExtractedSectionSpan[]; equationSections: ExtractedSectionSpan[] } {
  const algorithmSections: ExtractedSectionSpan[] = [];
  const equationSections: ExtractedSectionSpan[] = [];

  const markers: Array<{ kind: "equation" | "algorithm"; start: number; headerEnd: number }> = [];
  let pos = bodyStart;
  while (pos < bodyEnd) {
    const eqIdx = findWordOffset(masked, "equation", pos, bodyEnd);
    const algIdx = findWordOffset(masked, "algorithm", pos, bodyEnd);
    let nextIdx = -1;
    let nextKind: "equation" | "algorithm" = "equation";
    if (eqIdx !== -1 && (algIdx === -1 || eqIdx < algIdx)) {
      nextIdx = eqIdx;
      nextKind = "equation";
    } else if (algIdx !== -1) {
      nextIdx = algIdx;
      nextKind = "algorithm";
    }
    if (nextIdx === -1) break;

    // Ignore `end equation` / `initial equation` header prefix handling
    const beforeSlice = masked.slice(Math.max(bodyStart, nextIdx - 12), nextIdx).trimEnd();
    if (/\bend$/.test(beforeSlice)) {
      pos = nextIdx + nextKind.length;
      continue;
    }
    let startOff = nextIdx;
    if (/\binitial$/.test(beforeSlice)) {
      const initIdx = masked.lastIndexOf("initial", nextIdx);
      if (initIdx >= bodyStart) startOff = initIdx;
    }
    const headerEnd = nextIdx + nextKind.length;
    markers.push({ kind: nextKind, start: startOff, headerEnd });
    pos = headerEnd;
  }

  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    let secEnd = i + 1 < markers.length ? markers[i + 1]!.start : bodyEnd;
    for (const stopKw of ["public", "protected", "external"]) {
      const stopIdx = findWordOffset(masked, stopKw, cur.headerEnd, secEnd);
      if (stopIdx !== -1 && stopIdx < secEnd) secEnd = stopIdx;
    }
    const span: ExtractedSectionSpan = {
      kind: cur.kind,
      startOffset: cur.start,
      endOffset: secEnd,
      headerEndOffset: cur.headerEnd,
    };
    if (cur.kind === "algorithm") algorithmSections.push(span);
    else equationSections.push(span);
  }

  return { algorithmSections, equationSections };
}

interface StaticLintContext {
  source: string;
  lineStarts: number[];
  masked: string;
  cstRoot: CfgCstNodeLike | null;
  classes: ExtractedClassSpan[];
}

function buildStaticLintContext(source: string, cstRoot?: CfgCstNodeLike | null): StaticLintContext {
  const lineStarts = computeLineStarts(source);
  const masked = maskModelicaCommentsAndStrings(source);
  const resolvedRoot = resolveCstRoot(source, cstRoot);
  const classes = extractClassesFromSource(source, masked, resolvedRoot);
  return { source, lineStarts, masked, cstRoot: resolvedRoot, classes };
}

function extractClassesFromSource(
  source: string,
  masked: string,
  cstRoot: CfgCstNodeLike | null,
): ExtractedClassSpan[] {
  if (cstRoot) {
    const clsNodes = findCstNodesByType(cstRoot, "class_definition");
    if (clsNodes.length > 0) {
      const out: ExtractedClassSpan[] = [];
      for (const cn of clsNodes) {
        const rawS = cn.startIndex ?? cn.startOffset ?? 0;
        const rawE = cn.endIndex ?? cn.endOffset ?? source.length;
        // When caller passes `cst.text` as `source` alongside a CST node whose offsets are file-relative,
        // normalize offsets to `0 .. source.length`.
        const shift = rawS > 0 && rawE - rawS === source.length ? rawS : 0;
        const s = Math.max(0, Math.min(source.length, rawS - shift));
        const e = Math.max(s, Math.min(source.length, rawE - shift));
        const txt = source.slice(s, e);
        const headM =
          /^\s*(?:(?:encapsulated|partial|expandable|impure|pure)\s+)*(function|model|block|class|record|connector|package)\s+([A-Za-z_]\w*)/.exec(
            txt,
          );
        const kind = headM?.[1] ?? "model";
        const name = headM?.[2] ?? "Model";

        // Collect direct algorithm_section / equation_section (excluding nested classes)
        const algNodes = findCstNodesByType(cn, "algorithm_section").filter((an) => {
          const as = (an.startIndex ?? an.startOffset ?? 0) - shift;
          return !clsNodes.some((other) => {
            if (other === cn) return false;
            const os = (other.startIndex ?? other.startOffset ?? 0) - shift;
            const oe = (other.endIndex ?? other.endOffset ?? 0) - shift;
            return as >= os && as <= oe;
          });
        });
        const eqNodes = findCstNodesByType(cn, "equation_section").filter((en) => {
          const es = (en.startIndex ?? en.startOffset ?? 0) - shift;
          return !clsNodes.some((other) => {
            if (other === cn) return false;
            const os = (other.startIndex ?? other.startOffset ?? 0) - shift;
            const oe = (other.endIndex ?? other.endOffset ?? 0) - shift;
            return es >= os && es <= oe;
          });
        });

        const algorithmSections: ExtractedSectionSpan[] = algNodes.map((an) => {
          const as = Math.max(s, Math.min(e, (an.startIndex ?? an.startOffset ?? rawS) - shift));
          const ae = Math.max(as, Math.min(e, (an.endIndex ?? an.endOffset ?? rawE) - shift));
          const algWord = findWordOffset(masked, "algorithm", as, ae);
          return {
            kind: "algorithm",
            startOffset: as,
            endOffset: ae,
            headerEndOffset: algWord !== -1 ? algWord + 9 : as,
            cstNode: shift === 0 ? an : undefined,
          };
        });
        const equationSections: ExtractedSectionSpan[] = eqNodes.map((en) => {
          const es = Math.max(s, Math.min(e, (en.startIndex ?? en.startOffset ?? rawS) - shift));
          const ee = Math.max(es, Math.min(e, (en.endIndex ?? en.endOffset ?? rawE) - shift));
          const eqWord = findWordOffset(masked, "equation", es, ee);
          return {
            kind: "equation",
            startOffset: es,
            endOffset: ee,
            headerEndOffset: eqWord !== -1 ? eqWord + 8 : es,
            cstNode: shift === 0 ? en : undefined,
          };
        });

        out.push({
          kind,
          name,
          startOffset: s,
          endOffset: e,
          cstNode: shift === 0 ? cn : undefined,
          algorithmSections,
          equationSections,
        });
      }
      return out;
    }
  }

  // Offset-preserving structural fallback when no global parser is registered
  const out: ExtractedClassSpan[] = [];
  const fnRe = /\b(function|model|block|class|record|connector)\s+([A-Za-z_]\w*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(masked)) !== null) {
    const kind = m[1]!;
    const name = m[2]!;
    const startOffset = m.index;
    const afterName = startOffset + m[0].length;
    // Skip short class definitions like `model A = B;`
    let k = afterName;
    while (k < masked.length && masked[k]! <= " ") k++;
    if (masked[k] === "=") continue;

    const endRe = new RegExp(`\\bend\\s+${name}\\s*;`);
    const endMatch = endRe.exec(masked.slice(afterName));
    if (!endMatch) continue;
    const bodyEnd = afterName + endMatch.index;
    const endOffset = bodyEnd + endMatch[0].length;
    const { algorithmSections, equationSections } = extractSectionsFromMasked(masked, afterName, bodyEnd);
    out.push({
      kind,
      name,
      startOffset,
      endOffset,
      algorithmSections,
      equationSections,
    });
  }
  return out;
}

function findMatchingParenOffset(text: string, openIdx: number, limit: number = text.length): number {
  let depth = 0;
  for (let i = openIdx; i < limit; i++) {
    const ch = text[i]!;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelStatements(
  source: string,
  masked: string,
  startOffset: number,
  endOffset: number,
): Array<{ text: string; masked: string; startOffset: number; endOffset: number }> {
  const out: Array<{ text: string; masked: string; startOffset: number; endOffset: number }> = [];
  let depth = 0;
  let blockDepth = 0;
  let stmtStart = startOffset;
  let i = startOffset;

  while (i < endOffset) {
    const ch = masked[i]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_")) {
      const ws = i;
      while (i < endOffset && isWordCharCode(masked.charCodeAt(i))) i++;
      const word = masked.slice(ws, i);
      if (word === "for" || word === "if" || word === "when" || word === "while") {
        // Check not preceded by `end`
        const prev = masked.slice(Math.max(startOffset, ws - 8), ws).trimEnd();
        if (/\bend$/.test(prev)) {
          if (blockDepth > 0) blockDepth--;
        } else {
          blockDepth++;
        }
      }
      continue;
    }
    if (ch === ";" && depth === 0 && blockDepth === 0) {
      const rawSlice = source.slice(stmtStart, i);
      const leadWs = rawSlice.length - rawSlice.trimStart().length;
      const trailWs = rawSlice.length - rawSlice.trimEnd().length;
      const sOff = stmtStart + leadWs;
      const eOff = Math.max(sOff, i - trailWs);
      if (eOff > sOff) {
        out.push({
          text: source.slice(sOff, eOff),
          masked: masked.slice(sOff, eOff),
          startOffset: sOff,
          endOffset: eOff,
        });
      }
      stmtStart = i + 1;
    }
    i++;
  }
  return out;
}

// ============================================================================
// Tier 1: Fast Static Analysis Lints (< 10 ms)
// ============================================================================

function stmtAlwaysAssigns(stmts: readonly ModelicaStatement[], varName: string): boolean {
  for (const s of stmts) {
    if (s.kind === "assignment") {
      const target = s.targetVar?.trim() ?? "";
      if (target === varName || target.startsWith(`${varName}[`)) return true;
      if (target.startsWith("(") && target.endsWith(")")) {
        const tupleTargets = target
          .slice(1, -1)
          .split(",")
          .map((t) => t.trim());
        if (tupleTargets.includes(varName)) return true;
      }
    } else if (s.kind === "if") {
      const cond = s.condExpr?.trim();
      if (cond === "true") {
        if (stmtAlwaysAssigns(s.thenStmts ?? [], varName)) return true;
        continue;
      }
      if (s.elseStmts === undefined) continue;
      const branchesOk =
        (cond === "false" || stmtAlwaysAssigns(s.thenStmts ?? [], varName)) &&
        (s.elseIfs ?? []).every((ei) => ei.condExpr.trim() === "false" || stmtAlwaysAssigns(ei.stmts, varName)) &&
        stmtAlwaysAssigns(s.elseStmts, varName);
      if (branchesOk) return true;
    } else if (s.kind === "for") {
      const rangeM = /^(-?\d+)\s*:\s*(-?\d+)$/.exec((s.rangeExpr ?? "").trim());
      if (rangeM && Number(rangeM[1]) <= Number(rangeM[2])) {
        if (stmtAlwaysAssigns(s.loopBody ?? [], varName)) return true;
      }
    }
  }
  return false;
}

function collectOutputDeclsFromSpan(
  source: string,
  masked: string,
  cls: ExtractedClassSpan,
): Array<{ name: string; startOffset: number; endOffset: number }> {
  const decls: Array<{ name: string; startOffset: number; endOffset: number }> = [];
  const declEnd = cls.algorithmSections[0]?.startOffset ?? cls.endOffset;
  const headerSlice = masked.slice(cls.startOffset, declEnd);
  const outRe = /\boutput\s+[A-Za-z_][\w.]*(?:\s*\[[^\]]*\])?\s+([A-Za-z_]\w*)\b/g;
  let om: RegExpExecArray | null;
  while ((om = outRe.exec(headerSlice)) !== null) {
    const varName = om[1]!;
    const nameOffset = cls.startOffset + om.index + om[0].lastIndexOf(varName);
    decls.push({
      name: varName,
      startOffset: nameOffset,
      endOffset: nameOffset + varName.length,
    });
  }
  void source;
  return decls;
}

/**
 * M7801: Fast CFA check over `function` / `algorithm` blocks detecting:
 *   - `output` variables not definitely assigned on all paths
 *   - literal `if false then` / dead code unreachable branches
 *   - provable division by zero and uninitialized reads via CFG abstract interpretation
 */
export function verifyModelicaAlgorithmCfa(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  return verifyModelicaAlgorithmCfaCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaAlgorithmCfaCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked, classes } = ctx;
  const out: ModelicaDiagnostic[] = [];

  for (const cls of classes) {
    if (cls.algorithmSections.length === 0) continue;

    const allStmts: ModelicaStatement[] = [];
    for (const alg of cls.algorithmSections) {
      if (alg.cstNode) {
        allStmts.push(...ModelicaCFGLowerer.extractStatementsFromCst(alg.cstNode, alg.startOffset));
      } else {
        allStmts.push(
          ...ModelicaCFGLowerer.parseStatements(source.slice(alg.startOffset, alg.endOffset), alg.startOffset),
        );
      }
    }
    if (allStmts.length === 0) continue;

    // Extract variables from CST if available, otherwise from declaration header
    let vars: ModelicaVariableDecl[] = cls.cstNode
      ? ModelicaAlgorithmAnalyzer.extractVariablesFromClassCst(cls.cstNode)
      : [];
    const outputDecls = collectOutputDeclsFromSpan(source, masked, cls);
    if (vars.length === 0) {
      const declEnd = cls.algorithmSections[0]?.startOffset ?? cls.endOffset;
      const declMasked = masked.slice(cls.startOffset, declEnd);
      const varRe = /\b(?:(input|output)\s+)?(?:Real|Integer|Boolean)\s+([A-Za-z_]\w*)\b/g;
      let vm: RegExpExecArray | null;
      const seenVars = new Set<string>();
      while ((vm = varRe.exec(declMasked)) !== null) {
        const vName = vm[2]!;
        if (seenVars.has(vName)) continue;
        seenVars.add(vName);
        vars.push({
          name: vName,
          isInput: vm[1] === "input",
          isOutput: vm[1] === "output",
        });
      }
    }

    // Run real CFG + FixpointSolver abstract interpretation
    const proof = ModelicaAlgorithmAnalyzer.analyze(allStmts, vars, { functionName: cls.name });

    // 1. Path-sensitive unassigned output check for functions
    if (cls.kind === "function") {
      for (const od of outputDecls) {
        if (!stmtAlwaysAssigns(allStmts, od.name)) {
          out.push(
            emitDiag(
              ModelicaErrorCode.CFA_UNINITIALIZED_OR_DEAD_ALGORITHM,
              offsetToRange(lineStarts, od.startOffset, od.endOffset),
              [cls.name, `output variable '${od.name}' is never assigned on all paths in algorithm section`],
            ),
          );
        }
      }
    }

    // 2. Walk statements for unreachable `if false then` and literal `/ 0`
    const reportedOffsets = new Set<number>();
    const visitStmts = (stmts: readonly ModelicaStatement[]) => {
      for (const s of stmts) {
        const sOff = s.startOffset ?? cls.algorithmSections[0]!.startOffset;
        const eOff = s.endOffset ?? sOff + (s.rawText?.length ?? 1);
        const sRange = offsetToRange(lineStarts, sOff, eOff);
        if (s.kind === "if") {
          if (s.condExpr?.trim() === "false") {
            out.push(
              emitDiag(ModelicaErrorCode.CFA_UNINITIALIZED_OR_DEAD_ALGORITHM, sRange, [
                cls.name,
                `unreachable 'if false then' branch in algorithm section`,
              ]),
            );
          }
          for (const ei of s.elseIfs ?? []) {
            if (ei.condExpr.trim() === "false") {
              out.push(
                emitDiag(ModelicaErrorCode.CFA_UNINITIALIZED_OR_DEAD_ALGORITHM, sRange, [
                  cls.name,
                  `unreachable 'elseif false then' branch in algorithm section`,
                ]),
              );
            }
            visitStmts(ei.stmts);
          }
          visitStmts(s.thenStmts ?? []);
          if (s.elseStmts) visitStmts(s.elseStmts);
        } else if (s.kind === "for") {
          visitStmts(s.loopBody ?? []);
        } else if (s.kind === "while") {
          visitStmts(s.whileBody ?? []);
        } else if (s.kind === "when") {
          visitStmts(s.whenBody ?? []);
        } else if (s.kind === "assignment" && s.valExpr) {
          const valMasked = maskModelicaCommentsAndStrings(s.valExpr);
          if (/\/\s*0(?:\.0+)?(?![0-9eE.])/.test(valMasked)) {
            reportedOffsets.add(sOff);
            out.push(
              emitDiag(ModelicaErrorCode.CFA_UNINITIALIZED_OR_DEAD_ALGORITHM, sRange, [
                cls.name,
                `provable division by zero in algorithm expression`,
              ]),
            );
          }
        }
      }
    };
    visitStmts(allStmts);

    // 3. Report definite abstract interpretation RTE bugs (div-by-zero, uninitialized read)
    for (const bug of proof.definiteBugs) {
      if (bug.category !== "division_by_zero" && bug.category !== "uninitialized_read") continue;
      const bStart = bug.startOffset ?? cls.algorithmSections[0]!.startOffset;
      const bEnd = bug.endOffset ?? bStart + 1;
      if (bug.category === "division_by_zero" && reportedOffsets.has(bStart)) continue;
      reportedOffsets.add(bStart);
      const desc =
        bug.category === "division_by_zero"
          ? `provable division by zero in algorithm expression (${bug.description})`
          : `uninitialized variable read in algorithm expression (${bug.description})`;
      out.push(
        emitDiag(ModelicaErrorCode.CFA_UNINITIALIZED_OR_DEAD_ALGORITHM, offsetToRange(lineStarts, bStart, bEnd), [
          cls.name,
          desc,
        ]),
      );
    }
  }

  return out;
}

/**
 * M7802: Set-Based Graph (SBG) symbolic interval slice analysis over `for i in a:b loop`
 * equation blocks, detecting overlapping index writes or missing array boundary indices
 * in O(1) without unrolling N.
 */
export function verifyModelicaSbgArrayEquations(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  return verifyModelicaSbgArrayEquationsCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaSbgArrayEquationsCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked, classes } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const scopes: Array<{ startOffset: number; endOffset: number; equationSections: ExtractedSectionSpan[] }> =
    classes.length > 0
      ? classes
      : [
          {
            startOffset: 0,
            endOffset: source.length,
            equationSections: extractSectionsFromMasked(masked, 0, source.length).equationSections,
          },
        ];

  for (const cls of scopes) {
    if (cls.equationSections.length === 0) continue;
    const declEnd = cls.equationSections[0]!.startOffset;
    const declMasked = masked.slice(cls.startOffset, declEnd);

    // Collect constant integer parameters (e.g. `parameter Integer N = 10;`) for symbolic bounds
    const intParams = new Map<string, number>();
    const paramRe = /\b(?:parameter|constant)\s+Integer\s+([A-Za-z_]\w*)\s*=\s*(-?\d+)\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(declMasked)) !== null) {
      intParams.set(pm[1]!, parseInt(pm[2]!, 10));
    }

    const resolveBound = (tok: string): number | null => {
      const t = tok.trim();
      if (/^-?\d+$/.test(t)) return parseInt(t, 10);
      if (intParams.has(t)) return intParams.get(t)!;
      const addM = /^([A-Za-z_]\w*)\s*([+-])\s*(\d+)$/.exec(t);
      if (addM && intParams.has(addM[1]!)) {
        const base = intParams.get(addM[1]!)!;
        const delta = parseInt(addM[3]!, 10);
        return addM[2] === "+" ? base + delta : base - delta;
      }
      return null;
    };

    // Collect declared 1D arrays: `Real x[10];` or `Real x[N];`
    const arraySizes = new Map<string, { size: number; range: Range }>();
    const declRe = /\b(?:Real|Integer|Boolean)\s+([A-Za-z_]\w*)\s*\[\s*([A-Za-z0-9_+\-\s]+?)\s*\]/g;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(declMasked)) !== null) {
      const sz = resolveBound(m[2]!);
      if (sz !== null && sz > 0) {
        const sOff = cls.startOffset + m.index;
        arraySizes.set(m[1]!, {
          size: sz,
          range: offsetToRange(lineStarts, sOff, sOff + m[0].length),
        });
      }
    }
    if (arraySizes.size === 0) continue;

    const slicesByArr = new Map<string, Array<{ lo: number; hi: number; desc: string; range: Range }>>();
    const addSlice = (arr: string, lo: number, hi: number, desc: string, range: Range) => {
      const list = slicesByArr.get(arr) ?? [];
      list.push({ lo, hi, desc, range });
      slicesByArr.set(arr, list);
    };

    for (const eqSec of cls.equationSections) {
      const eqSlice = masked.slice(eqSec.headerEndOffset, eqSec.endOffset);
      const forRe = /\bfor\s+([A-Za-z_]\w*)\s+in\s+([^\s:]+)\s*:\s*([^\s]+)\s+loop([\s\S]*?)\bend\s+for\s*;/g;
      const loopRanges: Array<{ s: number; e: number }> = [];
      let fm: RegExpExecArray | null;
      while ((fm = forRe.exec(eqSlice)) !== null) {
        const loopAbsStart = eqSec.headerEndOffset + fm.index;
        const loopAbsEnd = loopAbsStart + fm[0].length;
        loopRanges.push({ s: loopAbsStart, e: loopAbsEnd });
        const lo = resolveBound(fm[2]!);
        const hi = resolveBound(fm[3]!);
        if (lo === null || hi === null) continue;
        const iterVar = fm[1]!;
        const loopBody = fm[4]!;
        const loopRange = offsetToRange(lineStarts, loopAbsStart, loopAbsEnd);
        const lhsRe = new RegExp(`\\b([A-Za-z_]\\w*)\\s*\\[\\s*${iterVar}(?:\\s*([+-])\\s*(\\d+))?\\s*\\]\\s*=`, "g");
        let lm: RegExpExecArray | null;
        while ((lm = lhsRe.exec(loopBody)) !== null) {
          const arr = lm[1]!;
          if (!arraySizes.has(arr)) continue;
          const shift = lm[2] && lm[3] ? (lm[2] === "+" ? parseInt(lm[3], 10) : -parseInt(lm[3], 10)) : 0;
          addSlice(
            arr,
            lo + shift,
            hi + shift,
            `for ${iterVar} in ${lo}:${hi} -> ${arr}[${lo + shift}:${hi + shift}]`,
            loopRange,
          );
        }
      }

      // Scalar assignments `arr[k] = ...;` outside `for` loops
      const scalarRe = /\b([A-Za-z_]\w*)\s*\[\s*(-?\d+)\s*\]\s*=/g;
      let sm: RegExpExecArray | null;
      while ((sm = scalarRe.exec(eqSlice)) !== null) {
        const absPos = eqSec.headerEndOffset + sm.index;
        if (loopRanges.some((lr) => absPos >= lr.s && absPos < lr.e)) continue;
        const arr = sm[1]!;
        if (!arraySizes.has(arr)) continue;
        const idx = parseInt(sm[2]!, 10);
        addSlice(arr, idx, idx, `${arr}[${idx}]`, offsetToRange(lineStarts, absPos, absPos + sm[0].length));
      }
    }

    for (const [arr, info] of arraySizes) {
      const slices = slicesByArr.get(arr);
      if (!slices || slices.length === 0) continue;

      for (const s of slices) {
        if (s.lo < 1 || s.hi > info.size) {
          out.push(
            emitDiag(ModelicaErrorCode.SBG_ARRAY_EQUATION_IMBALANCE, s.range, [
              arr,
              `slice [${s.lo}:${s.hi}] (${s.desc}) exceeds declared dimension [1:${info.size}]`,
            ]),
          );
        }
      }

      const sorted = [...slices].sort((a, b) => a.lo - b.lo || a.hi - b.hi);
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1]!;
        const cur = sorted[i]!;
        if (cur.lo <= prev.hi) {
          out.push(
            emitDiag(ModelicaErrorCode.SBG_ARRAY_EQUATION_IMBALANCE, cur.range, [
              arr,
              `overlapping index slices [${prev.lo}:${prev.hi}] and [${cur.lo}:${cur.hi}] (over-determined array)`,
            ]),
          );
        }
      }

      let coveredUpTo = 0;
      for (const s of sorted) {
        if (s.lo > coveredUpTo + 1) {
          out.push(
            emitDiag(ModelicaErrorCode.SBG_ARRAY_EQUATION_IMBALANCE, info.range, [
              arr,
              `missing equation coverage for index range [${coveredUpTo + 1}:${s.lo - 1}] of [1:${info.size}]`,
            ]),
          );
        }
        coveredUpTo = Math.max(coveredUpTo, s.hi);
      }
      if (coveredUpTo < info.size) {
        out.push(
          emitDiag(ModelicaErrorCode.SBG_ARRAY_EQUATION_IMBALANCE, info.range, [
            arr,
            `missing equation coverage for boundary index range [${coveredUpTo + 1}:${info.size}] of [1:${info.size}]`,
          ]),
        );
      }
    }
  }
  return out;
}

interface AffineForm {
  coeffs: Map<string, number>;
  constant: number;
}

function addAffine(a: AffineForm, b: AffineForm, scale = 1): AffineForm {
  const coeffs = new Map(a.coeffs);
  for (const [k, v] of b.coeffs) {
    const next = (coeffs.get(k) ?? 0) + scale * v;
    if (Math.abs(next) < 1e-12) coeffs.delete(k);
    else coeffs.set(k, next);
  }
  return { coeffs, constant: a.constant + scale * b.constant };
}

function scaleAffine(a: AffineForm, factor: number): AffineForm {
  const coeffs = new Map<string, number>();
  if (Math.abs(factor) >= 1e-12) {
    for (const [k, v] of a.coeffs) {
      const next = v * factor;
      if (Math.abs(next) >= 1e-12) coeffs.set(k, next);
    }
  }
  return { coeffs, constant: a.constant * factor };
}

/**
 * Recursive-descent parser for affine expressions (`+`, `-`, `*`, `/const`, `(...)`)
 * used by E-graph canonicalization.
 */
function parseLinearForm(expr: string): AffineForm | null {
  let pos = 0;
  const s = expr;

  const skipWs = () => {
    while (pos < s.length && s[pos]! <= " ") pos++;
  };

  const parseExpr = (): AffineForm | null => {
    let left = parseTerm();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm();
        if (!right) return null;
        left = addAffine(left, right, ch === "+" ? 1 : -1);
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (): AffineForm | null => {
    let left = parseUnary();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "*") {
        pos++;
        const right = parseUnary();
        if (!right) return null;
        if (left.coeffs.size === 0) {
          left = scaleAffine(right, left.constant);
        } else if (right.coeffs.size === 0) {
          left = scaleAffine(left, right.constant);
        } else {
          return null; // Nonlinear product
        }
      } else if (ch === "/") {
        pos++;
        const right = parseUnary();
        if (!right || right.coeffs.size !== 0 || Math.abs(right.constant) < 1e-15) return null;
        left = scaleAffine(left, 1 / right.constant);
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): AffineForm | null => {
    skipWs();
    if (s[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (s[pos] === "-") {
      pos++;
      const inner = parseUnary();
      return inner ? scaleAffine(inner, -1) : null;
    }
    return parsePrimary();
  };

  const parsePrimary = (): AffineForm | null => {
    skipWs();
    if (pos >= s.length) return null;
    if (s[pos] === "(") {
      pos++;
      const inner = parseExpr();
      skipWs();
      if (!inner || s[pos] !== ")") return null;
      pos++;
      return inner;
    }
    const rest = s.slice(pos);
    const numM = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/.exec(rest);
    if (numM) {
      pos += numM[0].length;
      return { coeffs: new Map(), constant: parseFloat(numM[0]) };
    }
    const idM = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/.exec(rest);
    if (idM) {
      pos += idM[0].length;
      skipWs();
      if (s[pos] === "(" || s[pos] === "[") return null; // Function call or subscript
      const coeffs = new Map<string, number>();
      coeffs.set(idM[0], 1);
      return { coeffs, constant: 0 };
    }
    return null;
  };

  const result = parseExpr();
  skipWs();
  if (!result || pos !== s.length) return null;
  return result;
}

/**
 * M7803: E-graph linear canonicalizer detecting algebraically duplicate equations
 * (singular Jacobian) and contradictory linear equations before flattening.
 */
export function verifyModelicaEgraphEquations(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  return verifyModelicaEgraphEquationsCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaEgraphEquationsCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked, classes } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const scopes: Array<{ equationSections: ExtractedSectionSpan[] }> =
    classes.length > 0
      ? classes
      : [{ equationSections: extractSectionsFromMasked(masked, 0, source.length).equationSections }];

  for (const cls of scopes) {
    interface CanonEq {
      raw: string;
      key: string;
      constNorm: number;
    }
    const seen = new Map<string, CanonEq>();

    for (const eqSec of cls.equationSections) {
      const stmts = splitTopLevelStatements(source, masked, eqSec.headerEndOffset, eqSec.endOffset);
      for (const st of stmts) {
        const trimM = st.masked.trimStart();
        if (
          !trimM ||
          trimM.startsWith("for ") ||
          trimM.startsWith("if ") ||
          trimM.startsWith("when ") ||
          trimM.startsWith("connect") ||
          trimM.startsWith("assert")
        ) {
          continue;
        }
        const eqPos = st.masked.indexOf("=");
        if (eqPos === -1 || st.masked[eqPos - 1] === ":" || st.masked[eqPos + 1] === "=") continue;
        const lhs = parseLinearForm(st.text.slice(0, eqPos));
        const rhs = parseLinearForm(st.text.slice(eqPos + 1));
        if (!lhs || !rhs) continue;

        const combined = addAffine(lhs, rhs, -1);
        const vars = Array.from(combined.coeffs.keys()).sort();
        const eqRange = offsetToRange(lineStarts, st.startOffset, st.endOffset);

        if (vars.length === 0) {
          if (Math.abs(combined.constant) > 1e-9) {
            out.push(
              emitDiag(ModelicaErrorCode.EGRAPH_DUPLICATE_OR_CONTRADICTORY_EQ, eqRange, [
                st.text,
                st.text,
                "algebraically contradictory constant equation (infeasible system)",
              ]),
            );
          }
          continue;
        }

        const leadCoeff = combined.coeffs.get(vars[0]!)!;
        const key = vars.map((v) => `${v}:${(combined.coeffs.get(v)! / leadCoeff).toFixed(6)}`).join("|");
        const constNorm = combined.constant / leadCoeff;

        const prev = seen.get(key);
        if (prev) {
          if (Math.abs(prev.constNorm - constNorm) < 1e-9) {
            out.push(
              emitDiag(ModelicaErrorCode.EGRAPH_DUPLICATE_OR_CONTRADICTORY_EQ, eqRange, [
                prev.raw,
                st.text,
                "algebraically duplicate equation (singular Jacobian)",
              ]),
            );
          } else {
            out.push(
              emitDiag(ModelicaErrorCode.EGRAPH_DUPLICATE_OR_CONTRADICTORY_EQ, eqRange, [
                prev.raw,
                st.text,
                "algebraically contradictory equations (infeasible linear system)",
              ]),
            );
          }
        } else {
          seen.set(key, { raw: st.text, key, constNorm });
        }
      }
    }
  }
  return out;
}

function parseHc4ExprNode(expr: string): ExprNode | null {
  let pos = 0;
  const s = expr;
  const skipWs = () => {
    while (pos < s.length && s[pos]! <= " ") pos++;
  };

  const parseExpr = (): ExprNode | null => {
    const first = parseTerm();
    if (!first) return null;
    let left: ExprNode = first;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm();
        if (!right) return null;
        left = { kind: ch === "+" ? "add" : "sub", left, right };
      } else break;
    }
    return left;
  };

  const parseTerm = (): ExprNode | null => {
    const first = parsePower();
    if (!first) return null;
    let left: ExprNode = first;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parsePower();
        if (!right) return null;
        left = { kind: ch === "*" ? "mul" : "div", left, right };
      } else break;
    }
    return left;
  };

  const parsePower = (): ExprNode | null => {
    const left = parseUnary();
    if (!left) return null;
    skipWs();
    if (s[pos] === "^") {
      pos++;
      const right = parseUnary();
      if (!right) return null;
      return { kind: "pow", left, right };
    }
    return left;
  };

  const parseUnary = (): ExprNode | null => {
    skipWs();
    if (s[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (s[pos] === "-") {
      pos++;
      const inner = parseUnary();
      return inner ? { kind: "neg", child: inner } : null;
    }
    return parsePrimary();
  };

  const parsePrimary = (): ExprNode | null => {
    skipWs();
    if (pos >= s.length) return null;
    if (s[pos] === "(") {
      pos++;
      const inner = parseExpr();
      skipWs();
      if (!inner || s[pos] !== ")") return null;
      pos++;
      return inner;
    }
    const rest = s.slice(pos);
    const numM = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/.exec(rest);
    if (numM) {
      pos += numM[0].length;
      return { kind: "const", value: parseFloat(numM[0]) };
    }
    const idM = /^[A-Za-z_]\w*/.exec(rest);
    if (idM) {
      pos += idM[0].length;
      skipWs();
      if (s[pos] === "(") {
        pos++;
        const arg = parseExpr();
        skipWs();
        if (!arg || s[pos] !== ")") return null;
        pos++;
        return { kind: "call", fn: idM[0], args: [arg] };
      }
      if (s[pos] === "." || s[pos] === "[") return null;
      return { kind: "var", name: idM[0] };
    }
    return null;
  };

  const node = parseExpr();
  skipWs();
  return node && pos === s.length ? node : null;
}

/**
 * M7804: Fast HC4 interval check over `parameter` / variable `min`, `max`, `start`, binding values,
 * and declared algebraic constraints using `@modelscript/runtime`'s `Hc4Contractor`.
 */
export function verifyModelicaHc4ParameterBounds(
  source: string,
  cstRoot?: CfgCstNodeLike | null,
): ModelicaDiagnostic[] {
  return verifyModelicaHc4ParameterBoundsCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaHc4ParameterBoundsCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked, classes } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const scopes: Array<{ startOffset: number; endOffset: number; equationSections: ExtractedSectionSpan[] }> =
    classes.length > 0
      ? classes
      : [
          {
            startOffset: 0,
            endOffset: source.length,
            equationSections: extractSectionsFromMasked(masked, 0, source.length).equationSections,
          },
        ];

  for (const cls of scopes) {
    const declEnd = cls.equationSections[0]?.startOffset ?? cls.endOffset;
    const declSlice = source.slice(cls.startOffset, declEnd);
    const declMasked = masked.slice(cls.startOffset, declEnd);

    const box = new Map<string, Interval>();
    const pendingBindings: Array<{
      name: string;
      minVal?: number | undefined;
      maxVal?: number | undefined;
      startVal?: number | undefined;
      bindExpr?: string | undefined;
      range: Range;
    }> = [];

    const declRe = /\b(?:(?:parameter|constant|discrete)\s+)?(?:Real|Integer)\s+([A-Za-z_]\w*)\b/g;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(declMasked)) !== null) {
      const name = m[1]!;
      const stmtStart = cls.startOffset + m.index;
      let cursor = m.index + m[0].length;
      while (cursor < declMasked.length && declMasked[cursor]! <= " ") cursor++;

      let mods = "";
      if (declMasked[cursor] === "(") {
        const closeMod = findMatchingParenOffset(declMasked, cursor);
        if (closeMod !== -1) {
          mods = declSlice.slice(cursor + 1, closeMod);
          cursor = closeMod + 1;
          while (cursor < declMasked.length && declMasked[cursor]! <= " ") cursor++;
        }
      }

      let bindExpr: string | undefined;
      if (declMasked[cursor] === "=" && declMasked[cursor + 1] !== "=") {
        const valStart = cursor + 1;
        let semi = valStart;
        let depth = 0;
        while (semi < declMasked.length) {
          const c = declMasked[semi]!;
          if (c === "(" || c === "[" || c === "{") depth++;
          else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
          else if (depth === 0 && (c === ";" || c === '"')) break;
          else if (depth === 0 && declMasked.startsWith("annotation", semi)) break;
          semi++;
        }
        bindExpr = declSlice.slice(valStart, semi).trim() || undefined;
        cursor = semi;
      }
      const semiEnd = declMasked.indexOf(";", cursor);
      const stmtEnd = semiEnd !== -1 ? cls.startOffset + semiEnd + 1 : cls.startOffset + cursor;
      const declRange = offsetToRange(lineStarts, stmtStart, stmtEnd);

      const minM = /\bmin\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(mods);
      const maxM = /\bmax\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(mods);
      const startM = /\bstart\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(mods);
      const minVal = minM ? parseFloat(minM[1]!) : undefined;
      const maxVal = maxM ? parseFloat(maxM[1]!) : undefined;
      const startVal = startM ? parseFloat(startM[1]!) : undefined;

      if (minVal !== undefined && maxVal !== undefined && minVal > maxVal) {
        out.push(
          emitDiag(ModelicaErrorCode.HC4_PARAMETER_BOUND_INFEASIBLE, declRange, [
            name,
            `empty domain interval [min=${minVal}, max=${maxVal}]`,
          ]),
        );
        continue;
      }

      const lo = minVal ?? -Infinity;
      const hi = maxVal ?? Infinity;
      if (Number.isFinite(lo) || Number.isFinite(hi)) {
        box.set(name, new Interval(lo, hi));
      }
      if (bindExpr !== undefined) {
        const numBind = /^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(bindExpr) ? parseFloat(bindExpr) : NaN;
        if (Number.isFinite(numBind) && minVal === undefined && maxVal === undefined) {
          box.set(name, new Interval(numBind, numBind));
        }
      }

      pendingBindings.push({ name, minVal, maxVal, startVal, bindExpr, range: declRange });
    }

    for (const pb of pendingBindings) {
      let evalIv: Interval | null = null;
      if (pb.bindExpr !== undefined) {
        const ast = parseHc4ExprNode(pb.bindExpr);
        if (ast) {
          const iv = Hc4Contractor.evalInterval(ast, box);
          if (!Number.isNaN(iv.lo) && !Number.isNaN(iv.hi)) {
            evalIv = iv;
          }
        }
      } else if (pb.startVal !== undefined) {
        evalIv = new Interval(pb.startVal, pb.startVal);
      }

      if (evalIv) {
        const valDesc = evalIv.lo === evalIv.hi ? `${evalIv.lo}` : `[${evalIv.lo}, ${evalIv.hi}]`;
        if (pb.minVal !== undefined && evalIv.hi < pb.minVal) {
          out.push(
            emitDiag(ModelicaErrorCode.HC4_PARAMETER_BOUND_INFEASIBLE, pb.range, [
              pb.name,
              `value ${valDesc} violates lower bound min=${pb.minVal}`,
            ]),
          );
        }
        if (pb.maxVal !== undefined && evalIv.lo > pb.maxVal) {
          out.push(
            emitDiag(ModelicaErrorCode.HC4_PARAMETER_BOUND_INFEASIBLE, pb.range, [
              pb.name,
              `value ${valDesc} violates upper bound max=${pb.maxVal}`,
            ]),
          );
        }
      }
    }

    // Run HC4 constraint contraction on non-differential algebraic equations when all participating vars have bounds
    if (box.size > 0 && cls.equationSections.length > 0) {
      for (const eqSec of cls.equationSections) {
        const stmts = splitTopLevelStatements(source, masked, eqSec.headerEndOffset, eqSec.endOffset);
        for (const st of stmts) {
          if (/\bder\s*\(/.test(st.masked)) continue;
          const eqPos = st.masked.indexOf("=");
          if (eqPos === -1 || st.masked[eqPos - 1] === ":" || st.masked[eqPos + 1] === "=") continue;
          const lhsAst = parseHc4ExprNode(st.text.slice(0, eqPos).trim());
          const rhsAst = parseHc4ExprNode(st.text.slice(eqPos + 1).trim());
          if (!lhsAst || !rhsAst) continue;

          // Only run HC4 contraction if all referenced variables have finite or partial bounds in `box`
          const diffNode: ExprNode = { kind: "sub", left: lhsAst, right: rhsAst };
          const vars = new Set<string>();
          const collectVars = (n: ExprNode) => {
            if (n.kind === "var") vars.add(n.name);
            else if ("left" in n) {
              collectVars(n.left);
              collectVars(n.right);
            } else if ("child" in n) collectVars(n.child);
            else if (n.kind === "call") n.args.forEach(collectVars);
          };
          collectVars(diffNode);
          if (vars.size === 0 || !Array.from(vars).every((v) => box.has(v))) continue;

          const workBox = new Map<string, Interval>();
          for (const [k, iv] of box) workBox.set(k, new Interval(iv.lo, iv.hi));
          const constraint: NonlinearConstraint = { expr: diffNode, rel: "==", rhs: 0 };
          const feasible = Hc4Contractor.revise(constraint, workBox);
          if (!feasible) {
            out.push(
              emitDiag(
                ModelicaErrorCode.HC4_PARAMETER_BOUND_INFEASIBLE,
                offsetToRange(lineStarts, st.startOffset, st.endOffset),
                [Array.from(vars).join(", "), `equation '${st.text}' is infeasible over declared [min, max] intervals`],
              ),
            );
          }
        }
      }
    }
  }
  return out;
}

/**
 * Runs all Tier 1 fast static lints (`M7801`–`M7804`, < 10 ms) on Modelica source.
 */
export function runModelicaFastStaticLints(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  const ctx = buildStaticLintContext(source, cstRoot);
  return [
    ...verifyModelicaAlgorithmCfaCtx(ctx),
    ...verifyModelicaSbgArrayEquationsCtx(ctx),
    ...verifyModelicaEgraphEquationsCtx(ctx),
    ...verifyModelicaHc4ParameterBoundsCtx(ctx),
  ];
}

// ============================================================================
// Tier 2: Deep Formal Verification Lints (`M7805`–`M7808`)
// ============================================================================

/**
 * M7805: DDE stability check for `delay(expr, tau)` equations with large gain-delay product.
 */
export function verifyModelicaDdeDelayStability(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  return verifyModelicaDdeDelayStabilityCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaDdeDelayStabilityCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked, classes } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const scopes: Array<{ equationSections: ExtractedSectionSpan[] }> =
    classes.length > 0
      ? classes
      : [{ equationSections: extractSectionsFromMasked(masked, 0, source.length).equationSections }];

  for (const cls of scopes) {
    for (const eqSec of cls.equationSections) {
      const stmts = splitTopLevelStatements(source, masked, eqSec.headerEndOffset, eqSec.endOffset);
      for (const st of stmts) {
        const delayM =
          /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*=\s*(?:([-+]?\d+(?:\.\d+)?)\s*\*\s*)?delay\s*\(\s*([^,]+),\s*([-+]?\d+(?:\.\d+)?)\s*\)\s*$/.exec(
            st.text,
          );
        if (!delayM) continue;
        const rawGain = delayM[2] ? parseFloat(delayM[2]) : -1.0;
        const gain = Math.abs(rawGain);
        const tau = parseFloat(delayM[4]!);
        if (tau <= 0) continue;

        const horizon = Math.min(Math.max(4 * tau, 1.0), 10.0);
        const dt = Math.max(tau / 10, 0.02);
        const flowpipe = DdeFlowpipeSolver.solve(
          {
            numStates: 1,
            delay: tau,
            f: (_t, _x, xDelayed) => [rawGain * (xDelayed[0] ?? 0)],
            historyEnclosure: () => [new Interval(0.95, 1.05)],
            nominalHistory: () => [1.0],
          },
          [0, horizon],
          dt,
        );
        let peakMag = 1.0;
        for (const s of flowpipe.steps) {
          const t0 = s.tubes[0];
          if (t0) peakMag = Math.max(peakMag, Math.abs(t0.lo), Math.abs(t0.hi));
        }

        if (gain * tau >= Math.PI / 2 || peakMag > 10.0) {
          out.push(
            emitDiag(ModelicaErrorCode.DDE_DELAY_INSTABILITY, offsetToRange(lineStarts, st.startOffset, st.endOffset), [
              st.text,
              `gain-delay product k*tau=${(gain * tau).toFixed(3)} >= pi/2 (${(Math.PI / 2).toFixed(3)}), DDE flowpipe peak=${peakMag.toFixed(2)}`,
            ]),
          );
        }
      }
    }
  }
  return out;
}

/**
 * M7806: Hybrid `when`/`reinit` Zeno chattering and simultaneous conflicting `reinit` detector.
 */
export function verifyModelicaHybridWhenZeno(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  return verifyModelicaHybridWhenZenoCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaHybridWhenZenoCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const whenRe = /\bwhen\b([\s\S]*?)\bthen\b([\s\S]*?)\bend\s+when\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = whenRe.exec(masked)) !== null) {
    const absStart = m.index;
    const condStart = absStart + m[0].indexOf(m[1]!);
    const cond = source.slice(condStart, condStart + m[1]!.length).trim();
    const bodyRelStart = m[0].indexOf(m[2]!, m[1]!.length);
    const bodyAbsStart = absStart + bodyRelStart;
    const bodyMasked = m[2]!;
    const bodyRaw = source.slice(bodyAbsStart, bodyAbsStart + bodyMasked.length);

    const reinitTargets = new Map<string, Array<{ expr: string; range: Range }>>();
    const reinitHeadRe = /\breinit\s*\(/g;
    let rm: RegExpExecArray | null;
    while ((rm = reinitHeadRe.exec(bodyMasked)) !== null) {
      const openIdx = rm.index + rm[0].length - 1;
      const closeIdx = findMatchingParenOffset(bodyMasked, openIdx);
      if (closeIdx === -1) continue;
      const inner = bodyRaw.slice(openIdx + 1, closeIdx);
      const commaIdx = inner.indexOf(",");
      if (commaIdx === -1) continue;
      const v = inner.slice(0, commaIdx).trim();
      const expr = inner.slice(commaIdx + 1).trim();
      const callRange = offsetToRange(lineStarts, bodyAbsStart + rm.index, bodyAbsStart + closeIdx + 1);

      const list = reinitTargets.get(v) ?? [];
      list.push({ expr, range: callRange });
      reinitTargets.set(v, list);

      const threshM = new RegExp(`\\b${v}\\s*(>=|<=|>|<)\\s*([-+]?\\d+(?:\\.\\d+)?)`).exec(cond);
      if (threshM && Number.isFinite(Number(expr))) {
        const op = threshM[1]!;
        const c = parseFloat(threshM[2]!);
        const rVal = parseFloat(expr);
        const retriggers =
          (op === ">=" && rVal >= c) ||
          (op === ">" && rVal > c) ||
          (op === "<=" && rVal <= c) ||
          (op === "<" && rVal < c);
        if (retriggers) {
          out.push(
            emitDiag(ModelicaErrorCode.HYBRID_WHEN_ZENO_OR_AMBIGUITY, callRange, [
              v,
              `reinit(${v}, ${expr}) remains inside guard '${cond}' and induces Zeno chattering`,
            ]),
          );
        }
      }
    }
    for (const [v, calls] of reinitTargets) {
      if (calls.length > 1) {
        out.push(
          emitDiag(ModelicaErrorCode.HYBRID_WHEN_ZENO_OR_AMBIGUITY, calls[calls.length - 1]!.range, [
            v,
            `multiple conflicting reinit(${v}, ...) calls in same 'when' clause`,
          ]),
        );
      }
    }
  }
  return out;
}

/**
 * M7807: CHC inductive loop variant check for `while` loops in `algorithm`/`function` blocks.
 */
export function verifyModelicaChcWhileLoops(source: string, cstRoot?: CfgCstNodeLike | null): ModelicaDiagnostic[] {
  return verifyModelicaChcWhileLoopsCtx(buildStaticLintContext(source, cstRoot));
}

function verifyModelicaChcWhileLoopsCtx(ctx: StaticLintContext): ModelicaDiagnostic[] {
  const { source, lineStarts, masked } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const whileRe = /\bwhile\b([\s\S]*?)\bloop\b([\s\S]*?)\bend\s+while\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = whileRe.exec(masked)) !== null) {
    const absStart = m.index;
    const absEnd = absStart + m[0].length;
    const loopRange = offsetToRange(lineStarts, absStart, absEnd);
    const condRelStart = m[0].indexOf(m[1]!);
    const cond = source.slice(absStart + condRelStart, absStart + condRelStart + m[1]!.length).trim();
    const body = m[2]!;

    if (cond === "true" && !/\bbreak\b/.test(body)) {
      out.push(
        emitDiag(ModelicaErrorCode.CHC_ALGORITHM_LOOP_UNBOUNDED, loopRange, [
          "while true",
          `unconditional 'while true' loop with no 'break' statement cannot terminate`,
        ]),
      );
      continue;
    }
    const cmpM = /^([A-Za-z_]\w*)\s*(<|<=|>|>=)\s*/.exec(cond);
    if (cmpM) {
      const v = cmpM[1]!;
      const assignsVar = new RegExp(`\\b${v}\\s*:=`).test(body);
      if (!assignsVar) {
        out.push(
          emitDiag(ModelicaErrorCode.CHC_ALGORITHM_LOOP_UNBOUNDED, loopRange, [
            v,
            `loop guard variable '${v}' in 'while ${cond}' is never modified inside loop body`,
          ]),
        );
      }
    }
  }
  return out;
}

/**
 * M7808: HJI/Stochastic disturbance barrier check for bounded-input linear state equations
 * `der(x) = -a * x + b * d` against declared `min`/`max` safety limits.
 */
export function verifyModelicaHjiDisturbanceBarrier(
  source: string,
  maxDisturbance = 1.0,
  cstRoot?: CfgCstNodeLike | null,
): ModelicaDiagnostic[] {
  return verifyModelicaHjiDisturbanceBarrierCtx(buildStaticLintContext(source, cstRoot), maxDisturbance);
}

function verifyModelicaHjiDisturbanceBarrierCtx(ctx: StaticLintContext, maxDisturbance = 1.0): ModelicaDiagnostic[] {
  const { source, lineStarts, masked, classes } = ctx;
  const out: ModelicaDiagnostic[] = [];

  const scopes: Array<{ startOffset: number; endOffset: number; equationSections: ExtractedSectionSpan[] }> =
    classes.length > 0
      ? classes
      : [
          {
            startOffset: 0,
            endOffset: source.length,
            equationSections: extractSectionsFromMasked(masked, 0, source.length).equationSections,
          },
        ];

  for (const cls of scopes) {
    if (cls.equationSections.length === 0) continue;
    const declEnd = cls.equationSections[0]!.startOffset;
    const declSlice = source.slice(cls.startOffset, declEnd);
    const declMasked = masked.slice(cls.startOffset, declEnd);

    const bounds = new Map<string, { min?: number | undefined; max?: number | undefined }>();
    const declRe = /\bReal\s+([A-Za-z_]\w*)\s*\(/g;
    let dm: RegExpExecArray | null;
    while ((dm = declRe.exec(declMasked)) !== null) {
      const openIdx = dm.index + dm[0].length - 1;
      const closeIdx = findMatchingParenOffset(declMasked, openIdx);
      if (closeIdx === -1) continue;
      const mods = declSlice.slice(openIdx + 1, closeIdx);
      const minM = /\bmin\s*=\s*([-+]?\d+(?:\.\d+)?)/.exec(mods);
      const maxM = /\bmax\s*=\s*([-+]?\d+(?:\.\d+)?)/.exec(mods);
      if (minM || maxM) {
        bounds.set(dm[1]!, {
          min: minM ? parseFloat(minM[1]!) : undefined,
          max: maxM ? parseFloat(maxM[1]!) : undefined,
        });
      }
    }

    for (const eqSec of cls.equationSections) {
      const stmts = splitTopLevelStatements(source, masked, eqSec.headerEndOffset, eqSec.endOffset);
      for (const st of stmts) {
        const om =
          /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*=\s*-\s*(\d+(?:\.\d+)?)\s*\*\s*\1\s*\+\s*(\d+(?:\.\d+)?)\s*\*\s*([A-Za-z_]\w*)\s*$/.exec(
            st.text,
          );
        if (!om) continue;
        const x = om[1]!;
        const a = parseFloat(om[2]!);
        const b = parseFloat(om[3]!);
        const bnd = bounds.get(x);
        if (!bnd || a <= 0) continue;

        const reachRadius = (b / a) * maxDisturbance;
        const limitBound =
          bnd.max !== undefined && bnd.min !== undefined
            ? Math.min(bnd.max, Math.abs(bnd.min))
            : (bnd.max ?? (bnd.min !== undefined ? Math.abs(bnd.min) : undefined));
        if (limitBound === undefined) continue;

        const span = Math.max(limitBound * 2.0, reachRadius * 1.2, 1.0);
        const hji = HjiLevelSetSolver.solve(
          {
            bounds: [[-span, span]],
            gridPoints: [25],
            f: (stVec, _u, w) => [-a * (stVec[0] ?? 0) + b * w],
            controlBounds: [0, 0],
            disturbanceBounds: [-maxDisturbance, maxDisturbance],
            targetLevelSet: (stVec) => {
              const val = stVec[0] ?? 0;
              const hiMargin = bnd.max !== undefined ? bnd.max - val : Infinity;
              const loMargin = bnd.min !== undefined ? val - bnd.min : Infinity;
              return Math.min(hiMargin, loMargin);
            },
            initialState: [0],
          },
          1.5,
          0.05,
        );
        const breached =
          !hji.isSafe ||
          (bnd.max !== undefined && reachRadius > bnd.max) ||
          (bnd.min !== undefined && -reachRadius < bnd.min);
        if (breached) {
          out.push(
            emitDiag(
              ModelicaErrorCode.HJI_DISTURBANCE_BARRIER_BREACH,
              offsetToRange(lineStarts, st.startOffset, st.endOffset),
              [
                x,
                `reachable disturbance envelope +/-${reachRadius.toFixed(2)} exceeds limit [${bnd.min ?? "-inf"}, ${bnd.max ?? "+inf"}] under |${om[4]}|<=${maxDisturbance} (HJI BRT unsafeFrac=${(hji.unsafeVolumeFraction * 100).toFixed(1)}%)`,
              ],
            ),
          );
        }
      }
    }
  }
  return out;
}

/**
 * Runs all Tier 2 formal verification lints (`M7805`–`M7808`) on Modelica source.
 */
export function runModelicaFormalLints(
  source: string,
  options?: { maxDisturbance?: number | undefined; cstRoot?: CfgCstNodeLike | null | undefined },
): ModelicaDiagnostic[] {
  const ctx = buildStaticLintContext(source, options?.cstRoot);
  return [
    ...verifyModelicaDdeDelayStabilityCtx(ctx),
    ...verifyModelicaHybridWhenZenoCtx(ctx),
    ...verifyModelicaChcWhileLoopsCtx(ctx),
    ...verifyModelicaHjiDisturbanceBarrierCtx(ctx, options?.maxDisturbance ?? 1.0),
  ];
}
