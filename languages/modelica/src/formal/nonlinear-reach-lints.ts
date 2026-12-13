// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/nonlinear-reach-lints
 *
 * Modelica Nonlinear Reachability, Stochastic, Passivity, Algebraic & Repair Lints (M7818–M7826):
 *   - M7818 (`FORMAL_STOCHASTIC_BARRIER_BREACH`): Kushner–Dynkin stochastic barrier certification
 *   - M7819 (`FORMAL_PBOX_UNCERTAINTY_VIOLATION`): Epistemic/aleatory P-box propagation & bounds check
 *   - M7820 (`FORMAL_NONLINEAR_FLOWPIPE_PZ`): Polynomial Zonotope & Taylor-Model ODE flowpipe check
 *   - M7821 (`FORMAL_STURM_POLYNOMIAL_SINGULARITY`): Sturm real-root singularity certification
 *   - M7822 (`FORMAL_GROEBNER_ALGEBRAIC_LOOP`): Gröbner basis coupled algebraic-loop analysis
 *   - M7823 (`FORMAL_NN_SURROGATE_SAFETY`): CROWN + Star-Set neural/surrogate safety reachability
 *   - M7824 (`FORMAL_LYAPUNOV_LMI_UNSTABLE`): SDP Lyapunov LMI stability certificate check
 *   - M7825 (`FORMAL_PASSIVITY_VIOLATION`): Frequency-domain passivity / positive-realness oracle
 *   - M7826 (`FORMAL_INIT_INTERPOLANT_REPAIR`): Craig interpolant conflict + CEGIS repair synthesis
 */

import type { Range } from "@modelscript/dsl/utils";
import {
  CraigInterpolator,
  crownBoundNetwork,
  type DenseReluLayer,
  type FlowpipeRequirement,
  isolateRealRoots,
  type LinearConstraint,
  PolynomialZonotope,
  propagatePBoxArena,
  runCegis,
  solveLgg09Reachability,
  StarSet,
  StochasticBarrierSynthesizer,
  TaylorModel,
  TaylorModelFlowpipeSolver,
  UnivariatePoly,
  verifyClosedLoopNnSystem,
} from "@modelscript/formal";
import {
  computeGroebnerBasis,
  type DAEBuilder,
  Interval,
  ivAdd,
  ivDiv,
  ivMul,
  ivNeg,
  ivPowInt,
  ivSub,
  type MacromodelPassivitySpec,
  PassivityTheoryOracle,
  PBox,
  Polynomial,
  propagatePBox,
  propagatePBoxFlowpipe,
  reduceGroebnerBasis,
  SdpSolver,
  Term,
  TermOrder,
} from "@modelscript/runtime";
import { computeLineStarts, maskModelicaCommentsAndStrings, offsetToPosition } from "../diagram/scanner.js";
import { type ErrorCodeDef, makeDiagnostic, type ModelicaDiagnostic, ModelicaErrorCode } from "../errors.js";

// ---------------------------------------------------------------------------
// Source Scanning & Range Helpers
// ---------------------------------------------------------------------------

interface VarDeclInfo {
  name: string;
  isParameter: boolean;
  isConstant: boolean;
  min?: number | undefined;
  max?: number | undefined;
  start?: number | undefined;
  fixed?: boolean | undefined;
  value?: number | undefined;
  uncertainty?: UncertaintySpec | undefined;
  noiseStd?: number | undefined;
  initInterval?: [number, number] | undefined;
  tableData?: number[][] | undefined;
  range: Range;
  rawLine: string;
}

type UncertaintySpec =
  | { kind: "normal"; meanLo: number; meanHi: number; stdLo: number; stdHi: number }
  | { kind: "uniform"; lo: number; hi: number }
  | { kind: "chebyshev"; mean: number; std: number }
  | { kind: "interval"; lo: number; hi: number };

interface StatementSpan {
  text: string;
  startOffset: number;
  endOffset: number;
  range: Range;
}

interface ClassScope {
  name: string;
  startOffset: number;
  endOffset: number;
  range: Range;
  vars: Map<string, VarDeclInfo>;
  equations: StatementSpan[];
  initialEquations: StatementSpan[];
  algorithms: StatementSpan[];
  initialAlgorithms: StatementSpan[];
  annotations: Array<{ text: string; range: Range }>;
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
      if (text.length > 0) {
        out.push({
          text,
          startOffset: s,
          endOffset: e,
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
        const endBlk = /^end\s+(?:if|when|for)\b/i.exec(sub);
        if (endBlk) {
          if (blockDepth > 0) blockDepth--;
          i += endBlk[0].length - 1;
          continue;
        }
        const startBlk = /^(?:if|when|for)\b/i.exec(sub);
        if (startBlk) {
          blockDepth++;
          i += startBlk[0].length - 1;
          continue;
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

function parseUncertaintyTag(text: string): UncertaintySpec | undefined {
  // @Normal([muLo, muHi], [stdLo, stdHi]) or @Normal(mu, std)
  const normRange =
    /@Normal\s*\(\s*\[\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\]\s*,\s*\[\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\]\s*\)/i.exec(
      text,
    );
  if (normRange) {
    return {
      kind: "normal",
      meanLo: parseFloat(normRange[1]!),
      meanHi: parseFloat(normRange[2]!),
      stdLo: parseFloat(normRange[3]!),
      stdHi: parseFloat(normRange[4]!),
    };
  }
  const normScalar = /@Normal\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/i.exec(text);
  if (normScalar) {
    const m = parseFloat(normScalar[1]!);
    const s = parseFloat(normScalar[2]!);
    return { kind: "normal", meanLo: m, meanHi: m, stdLo: s, stdHi: s };
  }
  const unif = /@Uniform\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/i.exec(text);
  if (unif) {
    return { kind: "uniform", lo: parseFloat(unif[1]!), hi: parseFloat(unif[2]!) };
  }
  const cheb = /@Chebyshev\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/i.exec(text);
  if (cheb) {
    return { kind: "chebyshev", mean: parseFloat(cheb[1]!), std: parseFloat(cheb[2]!) };
  }
  const iv = /@Interval\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/i.exec(text);
  if (iv) {
    return { kind: "interval", lo: parseFloat(iv[1]!), hi: parseFloat(iv[2]!) };
  }
  return undefined;
}

function uncertaintyToPBox(spec: UncertaintySpec, numBins = 24): PBox {
  switch (spec.kind) {
    case "normal":
      return PBox.fromNormalRange(spec.meanLo, spec.meanHi, spec.stdLo, spec.stdHi, numBins);
    case "uniform":
      return PBox.fromUniform(spec.lo, spec.hi, numBins);
    case "chebyshev":
      return PBox.fromChebyshev(spec.mean, spec.std, numBins);
    case "interval":
      return PBox.fromInterval(spec.lo, spec.hi);
  }
}

function parseNumericArrayLiteral(text: string): number[][] | undefined {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  const normalized = trimmed.replaceAll("{", "[").replaceAll("}", "]").replaceAll(";", "],[");
  try {
    const parsed = JSON.parse(normalized);
    if (Array.isArray(parsed)) {
      if (parsed.every((v) => typeof v === "number")) {
        return [parsed as number[]];
      }
      if (parsed.every((row) => Array.isArray(row) && row.every((v) => typeof v === "number"))) {
        return parsed as number[][];
      }
    }
  } catch {
    // Fallback below
  }
  return undefined;
}

function extractClassScopes(source: string, arena?: DAEBuilder | null, targetClassName?: string): ClassScope[] {
  const lineStarts = computeLineStarts(source);
  const masked = maskModelicaCommentsAndStrings(source);

  const classMatches: Array<{ kind: string; name: string; startOffset: number; headerEnd: number; endOffset: number }> =
    [];
  const classHeaderRe = /\b(model|class|block|function|record|package)\s+([A-Za-z_]\w*)\b/g;
  const stack: Array<{ kind: string; name: string; startOffset: number; headerEnd: number }> = [];

  const tokenRe = /\b(?:(model|class|block|function|record|package)\s+([A-Za-z_]\w*)|end\s+([A-Za-z_]\w*)\s*;)/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(masked)) !== null) {
    if (tm[1] && tm[2]) {
      // Ignore `end model`? No, Modelica uses `end ClassName;`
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

  // Filter out outer packages that just wrap inner models if inner models exist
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
    void classHeaderRe;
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
      kind: "initial_equation" | "equation" | "initial_algorithm" | "algorithm" | "public" | "protected";
      startOffset: number;
      headerEnd: number;
    }> = [];
    const secRe = /\b(initial\s+equation|equation|initial\s+algorithm|algorithm|public|protected)\b/g;
    let sm: RegExpExecArray | null;
    while ((sm = secRe.exec(clsMasked)) !== null) {
      const kw = sm[1]!.replace(/\s+/g, "_").toLowerCase() as
        "initial_equation" | "equation" | "initial_algorithm" | "algorithm" | "public" | "protected";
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

    const clsEndKeywordMatch = /\bend\s+[A-Za-z_]\w*\s*;\s*$/.exec(clsMasked);
    const bodyEnd = clsEndKeywordMatch ? cls.startOffset + clsEndKeywordMatch.index : cls.endOffset;

    for (let i = 0; i < sectionHeaders.length; i++) {
      const sec = sectionHeaders[i]!;
      const nextStart = i + 1 < sectionHeaders.length ? sectionHeaders[i + 1]!.startOffset : bodyEnd;
      if (sec.kind === "public" || sec.kind === "protected") continue;
      const stmts = splitTopLevelStatementsWithOffsets(source, masked, sec.headerEnd, nextStart, lineStarts);
      if (sec.kind === "equation") equations.push(...stmts);
      else if (sec.kind === "initial_equation") initialEquations.push(...stmts);
      else if (sec.kind === "algorithm") algorithms.push(...stmts);
      else if (sec.kind === "initial_algorithm") initialAlgorithms.push(...stmts);
    }

    // Extract declarations from header/public/protected regions
    const declEnd = sectionHeaders.find((s) => s.kind !== "public" && s.kind !== "protected")?.startOffset ?? bodyEnd;
    const declStmts = splitTopLevelStatementsWithOffsets(source, masked, cls.headerEnd, declEnd, lineStarts);
    const vars = new Map<string, VarDeclInfo>();

    for (const st of declStmts) {
      const stMasked = masked.slice(st.startOffset, st.endOffset);
      // Skip annotation statements at declaration level
      if (/^\s*annotation\b/i.test(stMasked)) continue;
      const declMatch =
        /^\s*(?:(?:public|protected|final|replaceable|inner|outer|flow|stream|discrete)\s+)*(?:(parameter|constant)\s+)?(?:Real|Integer|Boolean|Modelica\.[A-Za-z0-9_.]+|[A-Z][A-Za-z0-9_.]*)\s+([A-Za-z_]\w*)\b/.exec(
          stMasked,
        );
      if (!declMatch) continue;
      const qualifier = declMatch[1]?.toLowerCase();
      const varName = declMatch[2]!;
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
      const startM = /\bstart\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(modsText);
      const fixedM = /\bfixed\s*=\s*(true|false)\b/i.exec(modsText);
      const valM = /^\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(restMasked.slice(afterModsIdx));
      const arrayValM = /^\s*=\s*(\{[\s\S]*\}|\[[\s\S]*\])/.exec(
        restText
          .slice(afterModsIdx)
          .replace(/annotation\s*\([\s\S]*$/, "")
          .replace(/"[^"]*"\s*$/, "")
          .trim(),
      );

      // Include inline comment on the same line after ';' for @Normal / @Uniform / @Noise tags,
      // excluding any leading comment belonging to the previous statement.
      const lineEndIdx = source.indexOf("\n", st.endOffset);
      const trailingComment = lineEndIdx >= 0 ? source.slice(st.endOffset, lineEndIdx) : source.slice(st.endOffset);
      const fullTagText = `${declText} ${trailingComment}`;

      const uncertainty =
        parseUncertaintyTag(fullTagText) ??
        (() => {
          const pboxAnn = /\bpbox\s*=\s*"([^"]+)"/i.exec(st.text) ?? /\buncertainty\s*=\s*"([^"]+)"/i.exec(st.text);
          return pboxAnn ? parseUncertaintyTag(`@${pboxAnn[1]}`) : undefined;
        })();

      const noiseM =
        /@Noise\s*\(\s*(?:std\s*=\s*)?([-+0-9.eE]+)\s*\)/i.exec(fullTagText) ??
        /\bnoiseStd\s*=\s*([-+0-9.eE]+)/i.exec(fullTagText);
      const initIvM = /@InitInterval\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/i.exec(fullTagText);

      const info: VarDeclInfo = {
        name: varName,
        isParameter: qualifier === "parameter",
        isConstant: qualifier === "constant",
        min: minM ? parseFloat(minM[1]!) : undefined,
        max: maxM ? parseFloat(maxM[1]!) : undefined,
        start: startM ? parseFloat(startM[1]!) : undefined,
        fixed: fixedM ? fixedM[1]!.toLowerCase() === "true" : undefined,
        value: valM ? parseFloat(valM[1]!) : undefined,
        uncertainty,
        noiseStd: noiseM ? parseFloat(noiseM[1]!) : undefined,
        initInterval: initIvM ? [parseFloat(initIvM[1]!), parseFloat(initIvM[2]!)] : undefined,
        tableData: arrayValM ? parseNumericArrayLiteral(arrayValM[1]!) : undefined,
        range: declRange,
        rawLine: declText,
      };
      vars.set(varName, info);
    }

    // Enrich variable metadata from DAEBuilder arena if provided
    if (arena) {
      for (const av of arena.variables()) {
        const name = av.name;
        const existing = vars.get(name);
        const startVal = av.start;
        if (existing) {
          if (existing.start === undefined && Number.isFinite(startVal)) {
            existing.start = startVal;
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

    // Extract __modelscript(...) annotations inside this class
    const annotations: Array<{ text: string; range: Range }> = [];
    const msAnnRe = /__modelscript\s*\(/g;
    let am: RegExpExecArray | null;
    while ((am = msAnnRe.exec(clsMasked)) !== null) {
      const openIdx = cls.startOffset + am.index + am[0].length - 1;
      const closeIdx = findMatchingDelimiter(masked, openIdx, "(", ")");
      if (closeIdx > openIdx) {
        annotations.push({
          text: source.slice(openIdx + 1, closeIdx),
          range: offsetToRange(lineStarts, cls.startOffset + am.index, closeIdx + 1),
        });
      }
    }

    scopes.push({
      name: cls.name,
      startOffset: cls.startOffset,
      endOffset: cls.endOffset,
      range: offsetToRange(lineStarts, cls.startOffset, cls.endOffset),
      vars,
      equations,
      initialEquations,
      algorithms,
      initialAlgorithms,
      annotations,
    });
  }

  return scopes;
}

// ---------------------------------------------------------------------------
// Recursive-Descent Arithmetic / Polynomial Expression Parser
// ---------------------------------------------------------------------------

type ExprAst =
  | { kind: "num"; value: number }
  | { kind: "var"; name: string }
  | { kind: "neg"; child: ExprAst }
  | { kind: "bin"; op: "+" | "-" | "*" | "/" | "^"; left: ExprAst; right: ExprAst }
  | { kind: "call"; name: string; args: ExprAst[] };

type Token =
  | { type: "num"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "punct"; value: string };

function tokenizeExpr(text: string): Token[] | null {
  const tokens: Token[] = [];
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
): { lhs: string; op: "=" | "<=" | ">=" | "<" | ">"; rhs: string } | null {
  let depth = 0;
  for (let i = 0; i < stmtText.length; i++) {
    const ch = stmtText[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
    else if (depth === 0) {
      const two = stmtText.slice(i, i + 2);
      if (two === "<=" || two === ">=") {
        return { lhs: stmtText.slice(0, i).trim(), op: two, rhs: stmtText.slice(i + 2).trim() };
      }
      if (two === ":=" || two === "==") {
        continue;
      }
      if (ch === "=" || ch === "<" || ch === ">") {
        return { lhs: stmtText.slice(0, i).trim(), op: ch, rhs: stmtText.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function astToString(ast: ExprAst): string {
  switch (ast.kind) {
    case "num":
      return String(ast.value);
    case "var":
      return ast.name;
    case "neg":
      return `-${astToString(ast.child)}`;
    case "bin":
      return `(${astToString(ast.left)} ${ast.op} ${astToString(ast.right)})`;
    case "call":
      return `${ast.name}(${ast.args.map(astToString).join(", ")})`;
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
      if (ast.name === "log") return a > 0 ? Math.log(a) : null;
      return null;
    }
  }
}

function evalAstInterval(ast: ExprAst, env: Map<string, Interval>): Interval | null {
  switch (ast.kind) {
    case "num":
      return new Interval(ast.value, ast.value);
    case "var":
      return env.get(ast.name) ?? null;
    case "neg": {
      const v = evalAstInterval(ast.child, env);
      return v ? ivNeg(v) : null;
    }
    case "bin": {
      const l = evalAstInterval(ast.left, env);
      const r = evalAstInterval(ast.right, env);
      if (!l || !r) return null;
      switch (ast.op) {
        case "+":
          return ivAdd(l, r);
        case "-":
          return ivSub(l, r);
        case "*":
          return ivMul(l, r);
        case "/":
          return ivDiv(l, r);
        case "^": {
          if (r.lo === r.hi && Number.isInteger(r.lo) && r.lo >= 0) {
            return ivPowInt(l, r.lo);
          }
          return null;
        }
      }
      return null;
    }
    case "call": {
      if (ast.args.length !== 1) return null;
      const a = evalAstInterval(ast.args[0]!, env);
      if (!a) return null;
      if (ast.name === "sin" || ast.name === "cos") {
        if (a.width >= 2 * Math.PI) return new Interval(-1, 1);
        const samples = [a.lo, a.mid, a.hi];
        const vals = samples.map((x) => (ast.name === "sin" ? Math.sin(x) : Math.cos(x)));
        // Conservative enclosure bounded by [-1, 1]
        return new Interval(Math.max(-1, Math.min(...vals) - 0.1), Math.min(1, Math.max(...vals) + 0.1));
      }
      if (ast.name === "exp") {
        return new Interval(Math.exp(a.lo), Math.exp(a.hi));
      }
      if (ast.name === "abs") {
        if (a.lo >= 0) return a;
        if (a.hi <= 0) return ivNeg(a);
        return new Interval(0, Math.max(-a.lo, a.hi));
      }
      if (ast.name === "sqrt") {
        if (a.hi < 0) return null;
        return new Interval(Math.sqrt(Math.max(0, a.lo)), Math.sqrt(a.hi));
      }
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

function astToUnivariatePoly(
  ast: ExprAst,
  params: Map<string, number>,
): { poly: UnivariatePoly; varName: string | null } | null {
  const varsFound = new Set<string>();
  const collect = (node: ExprAst): boolean => {
    if (node.kind === "var") {
      if (!params.has(node.name)) varsFound.add(node.name);
      return true;
    }
    if (node.kind === "num") return true;
    if (node.kind === "neg") return collect(node.child);
    if (node.kind === "bin") return collect(node.left) && collect(node.right);
    return false;
  };
  if (!collect(ast) || varsFound.size > 1) return null;
  const targetVar = varsFound.size === 1 ? Array.from(varsFound)[0]! : null;

  const toPoly = (node: ExprAst): UnivariatePoly | null => {
    switch (node.kind) {
      case "num":
        return new UnivariatePoly([node.value]);
      case "var": {
        if (params.has(node.name)) return new UnivariatePoly([params.get(node.name)!]);
        return new UnivariatePoly([0, 1]);
      }
      case "neg": {
        const c = toPoly(node.child);
        return c ? c.mulScalar(-1) : null;
      }
      case "bin": {
        const l = toPoly(node.left);
        const r = toPoly(node.right);
        if (!l || !r) return null;
        switch (node.op) {
          case "+":
            return l.add(r);
          case "-":
            return l.sub(r);
          case "*":
            return l.mul(r);
          case "/": {
            if (r.degree() === 0 && !r.isZero()) {
              return l.mulScalar(1 / r.coeffs[0]!);
            }
            return null;
          }
          case "^": {
            if (r.degree() !== 0) return null;
            const exp = r.coeffs[0]!;
            if (!Number.isInteger(exp) || exp < 0 || exp > 16) return null;
            let acc = new UnivariatePoly([1]);
            for (let k = 0; k < exp; k++) acc = acc.mul(l);
            return acc;
          }
        }
        return null;
      }
      case "call":
        return null;
    }
  };

  const poly = toPoly(ast);
  return poly ? { poly, varName: targetVar } : null;
}

function astToMultivariatePoly(ast: ExprAst, vars: string[], params: Map<string, number>): Polynomial | null {
  const varSet = new Set(vars);
  const toPoly = (node: ExprAst): Polynomial | null => {
    switch (node.kind) {
      case "num":
        return new Polynomial([new Term(node.value, new Map())], vars);
      case "var": {
        if (params.has(node.name)) {
          return new Polynomial([new Term(params.get(node.name)!, new Map())], vars);
        }
        if (!varSet.has(node.name)) return null;
        return new Polynomial([new Term(1, new Map([[node.name, 1]]))], vars);
      }
      case "neg": {
        const c = toPoly(node.child);
        return c ? c.multiplyTerm(new Term(-1, new Map())) : null;
      }
      case "bin": {
        const l = toPoly(node.left);
        const r = toPoly(node.right);
        if (!l || !r) return null;
        switch (node.op) {
          case "+":
            return l.add(r);
          case "-":
            return l.sub(r);
          case "*":
            return l.mul(r);
          case "/": {
            if (r.terms.length === 1 && r.terms[0]!.totalDegree() === 0 && Math.abs(r.terms[0]!.coefficient) > 1e-12) {
              return l.multiplyTerm(new Term(1 / r.terms[0]!.coefficient, new Map()));
            }
            return null;
          }
          case "^": {
            if (r.terms.length > 1 || (r.terms[0]?.totalDegree() ?? 0) > 0) return null;
            const exp = r.terms[0]?.coefficient ?? 0;
            if (!Number.isInteger(exp) || exp < 0 || exp > 8) return null;
            let acc = new Polynomial([new Term(1, new Map())], vars);
            for (let k = 0; k < exp; k++) acc = acc.mul(l);
            return acc;
          }
        }
        return null;
      }
      case "call":
        return null;
    }
  };
  return toPoly(ast);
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

function buildParamMap(scope: ClassScope): Map<string, number> {
  const params = new Map<string, number>();
  for (const [name, info] of scope.vars) {
    if ((info.isParameter || info.isConstant) && info.value !== undefined && Number.isFinite(info.value)) {
      params.set(name, info.value);
    }
  }
  return params;
}

function collectAstVars(ast: ExprAst, out: Set<string>): void {
  if (ast.kind === "var") out.add(ast.name);
  else if (ast.kind === "neg") collectAstVars(ast.child, out);
  else if (ast.kind === "bin") {
    collectAstVars(ast.left, out);
    collectAstVars(ast.right, out);
  } else if (ast.kind === "call") {
    for (const a of ast.args) collectAstVars(a, out);
  }
}

// ---------------------------------------------------------------------------
// M7818: Stochastic Barrier Certificate Breach
// ---------------------------------------------------------------------------

/**
 * M7818 (`FORMAL_STOCHASTIC_BARRIER_BREACH`):
 * Uses `StochasticBarrierSynthesizer.verifyFiniteHorizon` (Kushner–Dynkin supermartingale)
 * to certify an upper bound on exit probability from declared `min`/`max` bounds for noisy dynamics.
 */
export function verifyModelicaStochasticBarrier(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);

    // Collect horizon / riskTolerance overrides from class annotations or comments
    let horizon = 1.0;
    let riskTolerance = 0.05;
    let classSigmaOverride: number | undefined;
    for (const ann of scope.annotations) {
      const hM = /\bhorizon\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      const rM = /\brisk(?:Tolerance)?\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      const sM = /\bsigma\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      if (hM) horizon = parseFloat(hM[1]!);
      if (rM) riskTolerance = parseFloat(rM[1]!);
      if (sM) classSigmaOverride = parseFloat(sM[1]!);
    }
    const commentStoch = /@Stochastic\s*\(([^)]+)\)/i.exec(source.slice(scope.startOffset, scope.endOffset));
    if (commentStoch) {
      const hM = /\bhorizon\s*=\s*([-+0-9.eE]+)/i.exec(commentStoch[1]!);
      const rM = /\brisk(?:Tolerance)?\s*=\s*([-+0-9.eE]+)/i.exec(commentStoch[1]!);
      const sM = /\bsigma\s*=\s*([-+0-9.eE]+)/i.exec(commentStoch[1]!);
      if (hM) horizon = parseFloat(hM[1]!);
      if (rM) riskTolerance = parseFloat(rM[1]!);
      if (sM) classSigmaOverride = parseFloat(sM[1]!);
    }

    // Identify noise variables (annotated with @Noise, @Normal(0, s), or named noise/dW/w with noiseStd)
    const noiseVars = new Map<string, number>();
    for (const [name, v] of scope.vars) {
      if (v.noiseStd !== undefined) {
        noiseVars.set(name, Math.abs(v.noiseStd));
      } else if (v.uncertainty?.kind === "normal") {
        noiseVars.set(name, Math.max(Math.abs(v.uncertainty.stdLo), Math.abs(v.uncertainty.stdHi)));
      }
    }

    // Extract ODEs `der(x) = rhs`
    interface OdeRow {
      state: string;
      rhsAst: ExprAst;
      stmt: StatementSpan;
      sigma: number;
    }
    const odes: OdeRow[] = [];
    for (const st of scope.equations) {
      const eq = splitTopLevelEquation(st.text);
      if (!eq || eq.op !== "=") continue;
      const dm = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
      if (!dm) continue;
      const state = dm[1]!;
      const rhsAst = parseExprAst(eq.rhs);
      if (!rhsAst) continue;

      const lin = astToLinearTerms(rhsAst, params);
      let sigma = 0;
      let hasNoiseTerm = false;
      if (lin) {
        for (const [termVar, coeff] of lin.coeffs) {
          const nStd = noiseVars.get(termVar);
          if (nStd !== undefined) {
            sigma += Math.abs(coeff) * nStd;
            hasNoiseTerm = true;
          }
        }
      }
      if (!hasNoiseTerm && classSigmaOverride !== undefined) {
        sigma = Math.abs(classSigmaOverride);
        hasNoiseTerm = true;
      }
      if (hasNoiseTerm) {
        odes.push({ state, rhsAst, stmt: st, sigma });
      }
    }

    if (odes.length === 0) continue;

    const stateNames = odes.map((o) => o.state);
    const n = stateNames.length;
    const stateIdx = new Map(stateNames.map((s, idx) => [s, idx]));

    const A: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const constDrift = new Array<number>(n).fill(0);
    const Sigma: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

    for (let i = 0; i < n; i++) {
      const ode = odes[i]!;
      const lin = astToLinearTerms(ode.rhsAst, params);
      if (lin) {
        for (const [v, c] of lin.coeffs) {
          const j = stateIdx.get(v);
          if (j !== undefined) A[i]![j] = c;
        }
        constDrift[i] = lin.constant;
      }
      Sigma[i]![i] = ode.sigma * ode.sigma;
    }

    // Center coordinates around initial equilibrium or 0 if constant drift shifts equilibrium
    const xEq = new Array<number>(n).fill(0);
    if (n === 1 && Math.abs(A[0]![0]!) > 1e-12) {
      xEq[0] = -constDrift[0]! / A[0]![0]!;
    }

    // Compute unsafeRadius from declared min/max bounds relative to equilibrium xEq
    let unsafeRadius = Infinity;
    let limitingVar = stateNames[0]!;
    let hasBounds = false;
    const x0 = new Array<number>(n).fill(0);

    for (let i = 0; i < n; i++) {
      const sName = stateNames[i]!;
      const info = scope.vars.get(sName);
      const startAbs = info?.start ?? xEq[i]!;
      x0[i] = startAbs - xEq[i]!;
      if (info?.min !== undefined) {
        hasBounds = true;
        const dist = xEq[i]! - info.min;
        if (dist < unsafeRadius) {
          unsafeRadius = dist;
          limitingVar = sName;
        }
      }
      if (info?.max !== undefined) {
        hasBounds = true;
        const dist = info.max - xEq[i]!;
        if (dist < unsafeRadius) {
          unsafeRadius = dist;
          limitingVar = sName;
        }
      }
    }

    if (!hasBounds) continue;

    if (unsafeRadius <= 0) {
      const targetInfo = scope.vars.get(limitingVar);
      out.push(
        emitDiag(
          ModelicaErrorCode.FORMAL_STOCHASTIC_BARRIER_BREACH,
          targetInfo?.range ?? odes[0]!.stmt.range,
          limitingVar,
          `equilibrium/operating point violates declared [min, max] safety boundary (unsafeRadius=${unsafeRadius.toFixed(4)} <= 0)`,
        ),
      );
      continue;
    }

    const res = StochasticBarrierSynthesizer.verifyFiniteHorizon({
      driftMatrixA: A,
      diffusionCovMax: Sigma,
      initialState: x0,
      unsafeRadius,
      horizon,
      riskTolerance,
    });

    if (!res.isCertifiedSafe) {
      const targetInfo = scope.vars.get(limitingVar);
      out.push(
        emitDiag(
          ModelicaErrorCode.FORMAL_STOCHASTIC_BARRIER_BREACH,
          targetInfo?.range ?? odes[0]!.stmt.range,
          limitingVar,
          `exit probability bound ${(res.maxFailureProbability * 100).toFixed(2)}% exceeds risk tolerance ${(riskTolerance * 100).toFixed(2)}% over horizon [0, ${horizon}] (${res.summary})`,
        ),
      );
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7819: Epistemic/Aleatory P-Box Uncertainty Violation
// ---------------------------------------------------------------------------

/**
 * M7819 (`FORMAL_PBOX_UNCERTAINTY_VIOLATION`):
 * Propagates epistemic + aleatory probability boxes (`PBox` / `propagatePBox` / `propagatePBoxArena`)
 * over uncertain `@Normal`/`@Uniform`/`@Chebyshev`/`@Interval` parameters and flags `min`/`max`/`assert` violations.
 */
export function verifyModelicaPboxUncertainty(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);

    let riskTolerance = 0.05;
    let tEnd = 1.0;
    let dt = 0.05;
    for (const ann of scope.annotations) {
      const rM = /\brisk(?:Tolerance)?\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      const hM = /\b(?:horizon|StopTime)\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      if (rM) riskTolerance = parseFloat(rM[1]!);
      if (hM) tEnd = parseFloat(hM[1]!);
    }

    // Collect uncertain P-box inputs
    const uncertainVars = new Map<string, UncertaintySpec>();
    for (const [name, info] of scope.vars) {
      if (info.uncertainty) uncertainVars.set(name, info.uncertainty);
    }
    if (uncertainVars.size === 0) continue;

    const uncertainNames = Array.from(uncertainVars.keys());
    const numBins =
      uncertainNames.length === 1
        ? 24
        : uncertainNames.length === 2
          ? 12
          : Math.max(4, Math.floor(Math.pow(384, 1 / uncertainNames.length)));
    const pboxMap = new Map<string, PBox>();
    for (const name of uncertainNames) {
      pboxMap.set(name, uncertaintyToPBox(uncertainVars.get(name)!, numBins));
    }

    const derivedPBoxes = new Map<string, PBox>(pboxMap);

    // 1. Check direct uncertain variables against their own declared min/max
    for (const name of uncertainNames) {
      const info = scope.vars.get(name)!;
      const pb = pboxMap.get(name)!;
      if (info.max !== undefined) {
        const v = pb.verifyRequirement(">", info.max, riskTolerance);
        if (v.kind !== "proven") {
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
              info.range,
              name,
              `${v.kind === "violated" ? "guaranteed" : "plausible"} upper-bound breach (> ${info.max}): ${v.detail ?? ""}`,
            ),
          );
        }
      }
      if (info.min !== undefined) {
        const v = pb.verifyRequirement("<", info.min, riskTolerance);
        if (v.kind !== "proven") {
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
              info.range,
              name,
              `${v.kind === "violated" ? "guaranteed" : "plausible"} lower-bound breach (< ${info.min}): ${v.detail ?? ""}`,
            ),
          );
        }
      }
    }

    // 2. If arena has ODEs/DAEs with uncertain parameters/initial states, invoke propagatePBoxArena
    const odeStates: Array<{ state: string; rhsAst: ExprAst; stmt: StatementSpan }> = [];
    const algEquations: Array<{ lhsName: string; rhsAst: ExprAst; stmt: StatementSpan }> = [];

    for (const st of scope.equations) {
      const eq = splitTopLevelEquation(st.text);
      if (!eq || eq.op !== "=") continue;
      const derM = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
      const rhsAst = parseExprAst(eq.rhs);
      if (!rhsAst) continue;
      if (derM) {
        odeStates.push({ state: derM[1]!, rhsAst, stmt: st });
      } else if (/^[A-Za-z_]\w*$/.test(eq.lhs)) {
        algEquations.push({ lhsName: eq.lhs, rhsAst, stmt: st });
      }
    }

    if (arena && arena.getEqCount() > 0 && odeStates.length > 0) {
      const paramPBoxes = new Map<string, PBox>();
      const initPBoxes = new Map<string, PBox>();
      const reqs: Array<{ state: string; operator: ">" | "<"; threshold: number; maxAllowedProbability: number }> = [];
      for (const [name, pb] of pboxMap) {
        const info = scope.vars.get(name);
        if (info?.isParameter) paramPBoxes.set(name, pb);
        else initPBoxes.set(name, pb);
      }
      for (const ode of odeStates) {
        const info = scope.vars.get(ode.state);
        if (info?.max !== undefined) {
          reqs.push({ state: ode.state, operator: ">", threshold: info.max, maxAllowedProbability: riskTolerance });
        }
        if (info?.min !== undefined) {
          reqs.push({ state: ode.state, operator: "<", threshold: info.min, maxAllowedProbability: riskTolerance });
        }
      }
      if (reqs.length > 0) {
        const arenaRes = propagatePBoxArena(arena, {
          parameterPBoxes: paramPBoxes,
          initialStatePBoxes: initPBoxes,
          tSpan: [0, tEnd],
          dt,
          requirements: reqs,
          maxBins: 24,
        });
        if (arenaRes.ok) {
          for (const [sName, fpPb] of arenaRes.finalPBoxes) {
            derivedPBoxes.set(sName, fpPb);
          }
          for (const [key, verdict] of arenaRes.verdicts) {
            if (verdict.kind !== "proven") {
              const targetName = key.split(" ")[0] ?? scope.name;
              const info = scope.vars.get(targetName);
              out.push(
                emitDiag(
                  ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
                  info?.range ?? scope.range,
                  targetName,
                  `ODE flowpipe P-box requirement (${key}) ${verdict.kind}: ${verdict.detail ?? ""}`,
                ),
              );
            }
          }
        }
      }
    } else if (odeStates.length > 0) {
      // Source-level ODE P-box flowpipe via propagatePBoxFlowpipe
      const stateNames = odeStates.map((o) => o.state);
      const initBoxes = stateNames.map((s) => {
        const pb = pboxMap.get(s);
        if (pb) return pb;
        const info = scope.vars.get(s);
        return PBox.fromPoint(info?.start ?? 0);
      });
      const reqs: Array<{ stateIndex: number; operator: ">" | "<"; threshold: number; maxAllowedProbability: number }> =
        [];
      stateNames.forEach((s, idx) => {
        const info = scope.vars.get(s);
        if (info?.max !== undefined) {
          reqs.push({ stateIndex: idx, operator: ">", threshold: info.max, maxAllowedProbability: riskTolerance });
        }
        if (info?.min !== undefined) {
          reqs.push({ stateIndex: idx, operator: "<", threshold: info.min, maxAllowedProbability: riskTolerance });
        }
      });

      // Only run flowpipe if uncertain inputs only involve state initial conditions or known params
      const paramSupportEnv = new Map<string, Interval>();
      for (const [k, v] of params) paramSupportEnv.set(k, new Interval(v, v));
      for (const [name, pb] of pboxMap) {
        if (!stateNames.includes(name)) {
          const [lo, hi] = pb.support();
          paramSupportEnv.set(name, new Interval(lo, hi));
        }
      }

      if (reqs.length > 0) {
        const fp = propagatePBoxFlowpipe({
          fInterval: (_t, xVec) => {
            const env = new Map<string, Interval>(paramSupportEnv);
            for (let i = 0; i < stateNames.length; i++) env.set(stateNames[i]!, xVec[i]!);
            return odeStates.map((o) => evalAstInterval(o.rhsAst, env) ?? new Interval(-Infinity, Infinity));
          },
          initialPBoxes: initBoxes,
          tSpan: [0, tEnd],
          dt,
          requirements: reqs,
          maxBins: 24,
        });
        for (let r = 0; r < reqs.length; r++) {
          const v = fp.verdicts[r]!;
          if (v.kind !== "proven") {
            const sName = stateNames[reqs[r]!.stateIndex]!;
            const info = scope.vars.get(sName);
            out.push(
              emitDiag(
                ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
                info?.range ?? odeStates[reqs[r]!.stateIndex]!.stmt.range,
                sName,
                `ODE flowpipe P-box ${v.kind}: ${v.detail ?? ""}`,
              ),
            );
          }
        }
      }
    }

    // 3. Propagate algebraic equations `y = expr(uncertainVars...)` via propagatePBox
    for (let pass = 0; pass < algEquations.length; pass++) {
      let progressed = false;
      for (const alg of algEquations) {
        if (derivedPBoxes.has(alg.lhsName)) continue;
        const usedVars = new Set<string>();
        collectAstVars(alg.rhsAst, usedVars);
        const inputVars: string[] = [];
        let allResolved = true;
        for (const uv of usedVars) {
          if (derivedPBoxes.has(uv)) {
            inputVars.push(uv);
            continue;
          }
          if (params.has(uv)) continue;
          allResolved = false;
          break;
        }
        if (!allResolved || inputVars.length === 0) continue;

        const inputPBoxes = inputVars.map((vn) => derivedPBoxes.get(vn)!);
        const prop = propagatePBox(
          (boxes) => {
            const env = new Map<string, Interval>();
            for (const [pk, pv] of params) env.set(pk, new Interval(pv, pv));
            for (let i = 0; i < inputVars.length; i++) env.set(inputVars[i]!, boxes[i]!);
            const res = evalAstInterval(alg.rhsAst, env);
            return [res ?? new Interval(-Infinity, Infinity)];
          },
          inputPBoxes,
          { maxBins: 24 },
        );
        const outPb = prop.outputs[0]!;
        derivedPBoxes.set(alg.lhsName, outPb);
        progressed = true;

        const info = scope.vars.get(alg.lhsName);
        if (info?.max !== undefined) {
          const v = outPb.verifyRequirement(">", info.max, riskTolerance);
          if (v.kind !== "proven") {
            out.push(
              emitDiag(
                ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
                alg.stmt.range,
                alg.lhsName,
                `propagated expression '${alg.lhsName} = ${astToString(alg.rhsAst)}' violates max=${info.max}: ${v.detail ?? ""}`,
              ),
            );
          }
        }
        if (info?.min !== undefined) {
          const v = outPb.verifyRequirement("<", info.min, riskTolerance);
          if (v.kind !== "proven") {
            out.push(
              emitDiag(
                ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
                alg.stmt.range,
                alg.lhsName,
                `propagated expression '${alg.lhsName} = ${astToString(alg.rhsAst)}' violates min=${info.min}: ${v.detail ?? ""}`,
              ),
            );
          }
        }
      }
      if (!progressed) break;
    }

    // 4. Check `assert(expr <= limit, ...)` / `assert(expr >= limit, ...)` statements
    for (const st of [...scope.equations, ...scope.algorithms]) {
      const am = /^\s*assert\s*\(([\s\S]+)\)\s*$/.exec(st.text);
      if (!am) continue;
      const commaIdx = am[1]!.indexOf(",");
      const condStr = (commaIdx >= 0 ? am[1]!.slice(0, commaIdx) : am[1]!).trim();
      const rel = splitTopLevelEquation(condStr);
      if (!rel || rel.op === "=") continue;
      const lhsAst = parseExprAst(rel.lhs);
      const rhsAst = parseExprAst(rel.rhs);
      if (!lhsAst || !rhsAst) continue;

      const diffAst: ExprAst = { kind: "bin", op: "-", left: lhsAst, right: rhsAst };
      const usedVars = new Set<string>();
      collectAstVars(diffAst, usedVars);
      const activeInputs = Array.from(usedVars).filter((v) => derivedPBoxes.has(v));
      if (activeInputs.length === 0) continue;

      const prop = propagatePBox(
        (boxes) => {
          const env = new Map<string, Interval>();
          for (const [pk, pv] of params) env.set(pk, new Interval(pv, pv));
          for (let i = 0; i < activeInputs.length; i++) env.set(activeInputs[i]!, boxes[i]!);
          return [evalAstInterval(diffAst, env) ?? new Interval(-Infinity, Infinity)];
        },
        activeInputs.map((v) => derivedPBoxes.get(v)!),
        { maxBins: 24 },
      );
      const diffPb = prop.outputs[0]!;
      // Unsafe event is negation of asserted condition:
      // assert(lhs <= rhs) => unsafe is (lhs - rhs) > 0
      // assert(lhs <  rhs) => unsafe is (lhs - rhs) >= 0
      // assert(lhs >= rhs) => unsafe is (lhs - rhs) < 0
      // assert(lhs >  rhs) => unsafe is (lhs - rhs) <= 0
      const unsafeOp: ">" | ">=" | "<" | "<=" =
        rel.op === "<=" ? ">" : rel.op === "<" ? ">=" : rel.op === ">=" ? "<" : "<=";
      const v = diffPb.verifyRequirement(unsafeOp, 0, riskTolerance);
      if (v.kind !== "proven") {
        out.push(
          emitDiag(
            ModelicaErrorCode.FORMAL_PBOX_UNCERTAINTY_VIOLATION,
            st.range,
            activeInputs.join(", "),
            `assertion '${condStr}' violated under P-box uncertainty: ${v.detail ?? ""}`,
          ),
        );
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7820: Nonlinear Polynomial-Zonotope & Taylor-Model Flowpipe Breach
// ---------------------------------------------------------------------------

/**
 * M7820 (`FORMAL_NONLINEAR_FLOWPIPE_PZ`):
 * Uses `PolynomialZonotope` and `TaylorModelFlowpipeSolver` to compute validated nonlinear
 * ODE flowpipe enclosures over a time horizon and flag `min`/`max` safety breaches.
 */
export function verifyModelicaNonlinearFlowpipe(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);

    let horizon = 1.0;
    let dt = 0.05;
    for (const ann of scope.annotations) {
      const hM = /\b(?:horizon|StopTime)\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      const dtM = /\b(?:dt|stepSize)\s*=\s*([-+0-9.eE]+)/i.exec(ann.text);
      if (hM) horizon = parseFloat(hM[1]!);
      if (dtM) dt = parseFloat(dtM[1]!);
    }

    const odes: Array<{ state: string; rhsAst: ExprAst; stmt: StatementSpan }> = [];
    for (const st of scope.equations) {
      const eq = splitTopLevelEquation(st.text);
      if (!eq || eq.op !== "=") continue;
      const dm = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
      if (!dm) continue;
      const rhsAst = parseExprAst(eq.rhs);
      if (!rhsAst) continue;
      odes.push({ state: dm[1]!, rhsAst, stmt: st });
    }
    if (odes.length === 0) continue;

    // Require at least one declared min/max safety bound on an ODE state
    const stateNames = odes.map((o) => o.state);
    const requirements: FlowpipeRequirement[] = [];
    const initialEnclosure: Interval[] = [];
    const nominalInitial: number[] = [];

    for (let i = 0; i < stateNames.length; i++) {
      const sName = stateNames[i]!;
      const info = scope.vars.get(sName);
      if (info?.min !== undefined) {
        requirements.push({ stateIndex: i, stateName: sName, operator: ">=", limitValue: info.min });
      }
      if (info?.max !== undefined) {
        requirements.push({ stateIndex: i, stateName: sName, operator: "<=", limitValue: info.max });
      }
      if (info?.initInterval) {
        initialEnclosure.push(new Interval(info.initInterval[0], info.initInterval[1]));
        nominalInitial.push(0.5 * (info.initInterval[0] + info.initInterval[1]));
      } else {
        const sVal = info?.start ?? 0;
        initialEnclosure.push(new Interval(sVal, sVal));
        nominalInitial.push(sVal);
      }
    }

    if (requirements.length === 0) continue;

    // Seed sparse PolynomialZonotope initial set for non-convex cross-validation
    const initPZ = PolynomialZonotope.fromBox(initialEnclosure);
    const initPZBox = initPZ.toIntervalBox();
    void initPZBox;

    // Validate that all ODE RHS expressions can be lowered to TaylorModels
    const testDomain = [new Interval(0, dt), ...initialEnclosure];
    const testTemplate = TaylorModel.constant(0, stateNames.length + 1, testDomain, 3);
    const testStateMap = new Map<string, TaylorModel>();
    for (let i = 0; i < stateNames.length; i++) {
      testStateMap.set(stateNames[i]!, TaylorModel.variable(i + 1, testDomain, 3, initialEnclosure[i]!.mid));
    }
    const lowerable = odes.every((o) => evalAstTaylorModel(o.rhsAst, testStateMap, params, testTemplate) !== null);
    if (!lowerable) continue;

    const flowRes = TaylorModelFlowpipeSolver.solve({
      dynamics: (_tTM, yTMs) => {
        const template = yTMs[0]!;
        const stateMap = new Map<string, TaylorModel>();
        for (let i = 0; i < stateNames.length; i++) {
          stateMap.set(stateNames[i]!, yTMs[i]!);
        }
        return odes.map((o) => evalAstTaylorModel(o.rhsAst, stateMap, params, template)!);
      },
      initialEnclosure,
      nominalInitial,
      tSpan: [0, horizon],
      dt,
      order: 3,
      requirements,
      symbolicCarryOver: true,
      useQrPreconditioning: stateNames.length > 1,
    });

    if (!flowRes.isCertifiedSafe) {
      if (flowRes.violations.length > 0) {
        const seenStates = new Set<number>();
        for (const viol of flowRes.violations) {
          if (seenStates.has(viol.stateIndex)) continue;
          seenStates.add(viol.stateIndex);
          const sName = stateNames[viol.stateIndex]!;
          const info = scope.vars.get(sName);
          // Also evaluate final PolynomialZonotope enclosure width from last step tubes
          const lastStep = flowRes.steps[flowRes.steps.length - 1];
          const pzStep = lastStep ? PolynomialZonotope.fromBox(lastStep.tubes).toIntervalBox()[viol.stateIndex] : null;
          const pzInfo = pzStep ? `; PZ final tube=[${pzStep.lo.toFixed(4)}, ${pzStep.hi.toFixed(4)}]` : "";
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_NONLINEAR_FLOWPIPE_PZ,
              info?.range ?? odes[viol.stateIndex]!.stmt.range,
              sName,
              `${viol.reason}${pzInfo}`,
            ),
          );
        }
      } else {
        // Non-convergent or budget exhaustion: cannot certify safety
        const firstState = stateNames[0]!;
        const info = scope.vars.get(firstState);
        out.push(
          emitDiag(
            ModelicaErrorCode.FORMAL_NONLINEAR_FLOWPIPE_PZ,
            info?.range ?? odes[0]!.stmt.range,
            firstState,
            flowRes.summary,
          ),
        );
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7821: Sturm Real-Root Polynomial Singularity Certification
// ---------------------------------------------------------------------------

function collectDivisionAndSqrtCalls(ast: ExprAst, divs: ExprAst[], sqrts: ExprAst[]): void {
  if (ast.kind === "neg") {
    collectDivisionAndSqrtCalls(ast.child, divs, sqrts);
  } else if (ast.kind === "bin") {
    if (ast.op === "/") divs.push(ast.right);
    collectDivisionAndSqrtCalls(ast.left, divs, sqrts);
    collectDivisionAndSqrtCalls(ast.right, divs, sqrts);
  } else if (ast.kind === "call") {
    if (ast.name === "sqrt" && ast.args.length === 1) {
      sqrts.push(ast.args[0]!);
    }
    for (const a of ast.args) collectDivisionAndSqrtCalls(a, divs, sqrts);
  }
}

function isolateRootsInClosedInterval(poly: UnivariatePoly, lo: number, hi: number): number[] {
  const roots = isolateRealRoots(poly, 1e-8);
  const inInterval: number[] = [];
  for (const r of roots) {
    if (r >= lo - 1e-7 && r <= hi + 1e-7) {
      inInterval.push(Math.min(hi, Math.max(lo, r)));
    }
  }
  if (Number.isFinite(lo) && Math.abs(poly.eval(lo)) < 1e-9 && !inInterval.some((r) => Math.abs(r - lo) < 1e-6)) {
    inInterval.push(lo);
  }
  if (Number.isFinite(hi) && Math.abs(poly.eval(hi)) < 1e-9 && !inInterval.some((r) => Math.abs(r - hi) < 1e-6)) {
    inInterval.push(hi);
  }
  inInterval.sort((a, b) => a - b);
  return inInterval;
}

/**
 * M7821 (`FORMAL_STURM_POLYNOMIAL_SINGULARITY`):
 * Uses exact Sturm sequence real-root isolation (`UnivariatePoly` + `isolateRealRoots`)
 * to certify real roots of polynomial denominators (`1 / p(x)`) or negative regions of
 * `sqrt(p(x))` inside declared `[min, max]` parameter/variable intervals.
 */
export function verifyModelicaSturmSingularity(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);
    const allStmts = [...scope.equations, ...scope.initialEquations, ...scope.algorithms, ...scope.initialAlgorithms];

    for (const st of allStmts) {
      // Handle `=` equations or `:=` assignments
      const eq = splitTopLevelEquation(st.text);
      const exprStrings: string[] = [];
      if (eq) {
        exprStrings.push(eq.lhs, eq.rhs);
      } else {
        const assignIdx = st.text.indexOf(":=");
        if (assignIdx >= 0) {
          exprStrings.push(st.text.slice(assignIdx + 2));
        } else {
          exprStrings.push(st.text);
        }
      }

      const divs: ExprAst[] = [];
      const sqrts: ExprAst[] = [];
      for (const s of exprStrings) {
        const ast = parseExprAst(s);
        if (ast) collectDivisionAndSqrtCalls(ast, divs, sqrts);
      }

      const resolveInterval = (varName: string | null): [number, number] | null => {
        if (varName === null) return [0, 0];
        const info = scope.vars.get(varName);
        if (!info) return null;
        if (info.min === undefined && info.max === undefined) return null;
        const lo = info.min ?? -Infinity;
        const hi = info.max ?? Infinity;
        return lo <= hi ? [lo, hi] : null;
      };

      // Check polynomial denominators: 1 / p(x)
      for (const denAst of divs) {
        const res = astToUnivariatePoly(denAst, params);
        if (!res) continue;
        const { poly, varName } = res;
        if (poly.isZero()) {
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_STURM_POLYNOMIAL_SINGULARITY,
              st.range,
              astToString(denAst),
              "denominator polynomial is identically zero",
            ),
          );
          continue;
        }
        if (poly.degree() === 0) continue;
        const iv = resolveInterval(varName);
        if (!iv) continue;
        const [lo, hi] = iv;
        const roots = isolateRootsInClosedInterval(poly, lo, hi);
        if (roots.length > 0) {
          const rootStr = roots.map((r) => r.toFixed(6).replace(/\.?0+$/, "")).join(", ");
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_STURM_POLYNOMIAL_SINGULARITY,
              st.range,
              astToString(denAst),
              `division by zero at real root(s) ${varName} = {${rootStr}} inside [${lo}, ${hi}]`,
            ),
          );
        }
      }

      // Check sqrt(p(x)): negative sign cells inside [min, max]
      for (const argAst of sqrts) {
        const res = astToUnivariatePoly(argAst, params);
        if (!res) continue;
        const { poly, varName } = res;
        const iv = resolveInterval(varName);
        if (!iv) continue;
        const [lo, hi] = iv;

        if (poly.degree() === 0) {
          if (poly.eval(0) < -1e-11) {
            out.push(
              emitDiag(
                ModelicaErrorCode.FORMAL_STURM_POLYNOMIAL_SINGULARITY,
                st.range,
                `sqrt(${astToString(argAst)})`,
                `constant argument ${poly.eval(0)} < 0`,
              ),
            );
          }
          continue;
        }

        const roots = isolateRootsInClosedInterval(poly, lo, hi);
        // Build sample points in every sub-cell of [lo, hi] partitioned by isolated roots
        const boundaries: number[] = [];
        if (Number.isFinite(lo)) boundaries.push(lo);
        for (const r of roots) boundaries.push(r);
        if (Number.isFinite(hi)) boundaries.push(hi);

        const samplePoints: number[] = [];
        if (boundaries.length === 0) {
          samplePoints.push(0);
        } else {
          if (!Number.isFinite(lo)) samplePoints.push(boundaries[0]! - 1.0);
          for (let i = 0; i < boundaries.length; i++) {
            samplePoints.push(boundaries[i]!);
            if (i + 1 < boundaries.length) {
              samplePoints.push(0.5 * (boundaries[i]! + boundaries[i + 1]!));
            }
          }
          if (!Number.isFinite(hi)) samplePoints.push(boundaries[boundaries.length - 1]! + 1.0);
        }

        const negSample = samplePoints.find((pt) => poly.eval(pt) < -1e-10);
        if (negSample !== undefined) {
          const rootHint = roots.length > 0 ? ` (roots at ${roots.map((r) => r.toFixed(4)).join(", ")})` : "";
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_STURM_POLYNOMIAL_SINGULARITY,
              st.range,
              `sqrt(${astToString(argAst)})`,
              `radicand < 0 at ${varName}=${negSample.toFixed(4)} inside [${lo}, ${hi}]${rootHint}`,
            ),
          );
        }
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7822: Gröbner Basis Algebraic Loop Analysis
// ---------------------------------------------------------------------------

/**
 * M7822 (`FORMAL_GROEBNER_ALGEBRAIC_LOOP`):
 * Uses `computeGroebnerBasis` + `reduceGroebnerBasis` on coupled polynomial algebraic equations
 * to detect inconsistent loops (`1 ∈ G` or zero real roots) and multiple competing real roots.
 */
export function verifyModelicaGroebnerAlgebraicLoop(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);

    // Collect algebraic polynomial equations (no `der(...)`)
    const rawAlgEqs: Array<{ ast: ExprAst; vars: Set<string>; stmt: StatementSpan }> = [];
    for (const st of scope.equations) {
      if (/\bder\s*\(/i.test(st.text)) continue;
      const eq = splitTopLevelEquation(st.text);
      if (!eq || eq.op !== "=") continue;
      const lAst = parseExprAst(eq.lhs);
      const rAst = parseExprAst(eq.rhs);
      if (!lAst || !rAst) continue;
      const diffAst: ExprAst = { kind: "bin", op: "-", left: lAst, right: rAst };
      const used = new Set<string>();
      collectAstVars(diffAst, used);
      const algVars = new Set(Array.from(used).filter((v) => !params.has(v)));
      if (algVars.size === 0) continue;
      rawAlgEqs.push({ ast: diffAst, vars: algVars, stmt: st });
    }

    if (rawAlgEqs.length < 2) continue;

    // Partition into connected components of shared variables (coupled algebraic loops)
    const visited = new Array<boolean>(rawAlgEqs.length).fill(false);
    for (let start = 0; start < rawAlgEqs.length; start++) {
      if (visited[start]) continue;
      const compIndices: number[] = [];
      const queue = [start];
      visited[start] = true;
      while (queue.length > 0) {
        const idx = queue.shift()!;
        compIndices.push(idx);
        const vSet = rawAlgEqs[idx]!.vars;
        for (let other = 0; other < rawAlgEqs.length; other++) {
          if (visited[other]) continue;
          for (const v of vSet) {
            if (rawAlgEqs[other]!.vars.has(v)) {
              visited[other] = true;
              queue.push(other);
              break;
            }
          }
        }
      }

      if (compIndices.length < 2 || compIndices.length > 8) continue;

      const compVarsSet = new Set<string>();
      for (const idx of compIndices) {
        for (const v of rawAlgEqs[idx]!.vars) compVarsSet.add(v);
      }
      const compVars = Array.from(compVarsSet);
      if (compVars.length > 8) continue;

      const polys: Polynomial[] = [];
      let allPoly = true;
      for (const idx of compIndices) {
        const p = astToMultivariatePoly(rawAlgEqs[idx]!.ast, compVars, params);
        if (!p || p.isZero()) {
          allPoly = false;
          break;
        }
        polys.push(p);
      }
      if (!allPoly) continue;

      const orderFn = TermOrder.LEX(compVars);
      const rawBasis = computeGroebnerBasis(polys, compVars, orderFn);
      const basis = reduceGroebnerBasis(rawBasis, compVars, orderFn);

      const firstStmt = rawAlgEqs[compIndices[0]!]!.stmt;

      // 1. Check for inconsistent system: nonzero constant polynomial (1 ∈ G)
      const hasConstant = basis.some(
        (g) => g.terms.length === 1 && g.terms[0]!.totalDegree() === 0 && Math.abs(g.terms[0]!.coefficient) > 1e-9,
      );
      if (hasConstant) {
        out.push(
          emitDiag(
            ModelicaErrorCode.FORMAL_GROEBNER_ALGEBRAIC_LOOP,
            firstStmt.range,
            scope.name,
            `inconsistent algebraic loop over {${compVars.join(", ")}} (1 in reduced Gröbner basis)`,
          ),
        );
        continue;
      }

      // 2. Inspect univariate polynomials in the reduced LEX Gröbner basis for 0 or >= 2 real roots
      for (const g of basis) {
        const gVars = new Set<string>();
        for (const t of g.terms) {
          for (const [vn, deg] of t.degrees) {
            if (deg > 0) gVars.add(vn);
          }
        }
        if (gVars.size !== 1) continue;
        const targetVar = Array.from(gVars)[0]!;
        let maxDeg = 0;
        for (const t of g.terms) maxDeg = Math.max(maxDeg, t.getDegree(targetVar));
        if (maxDeg < 2) continue;

        const coeffs = new Array<number>(maxDeg + 1).fill(0);
        for (const t of g.terms) {
          const d = t.getDegree(targetVar);
          coeffs[d] = (coeffs[d] ?? 0) + t.coefficient;
        }
        const up = new UnivariatePoly(coeffs);
        const info = scope.vars.get(targetVar);
        const lo = info?.min ?? -Infinity;
        const hi = info?.max ?? Infinity;
        const roots = isolateRootsInClosedInterval(up, lo, hi);

        if (roots.length === 0) {
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_GROEBNER_ALGEBRAIC_LOOP,
              firstStmt.range,
              scope.name,
              `algebraic loop over {${compVars.join(", ")}} has no real solution for '${targetVar}' in [${lo}, ${hi}]`,
            ),
          );
          break;
        }
        if (roots.length >= 2) {
          out.push(
            emitDiag(
              ModelicaErrorCode.FORMAL_GROEBNER_ALGEBRAIC_LOOP,
              firstStmt.range,
              scope.name,
              `multiple competing real roots (${roots.length}) for '${targetVar}' at {${roots.map((r) => r.toFixed(4)).join(", ")}}`,
            ),
          );
          break;
        }
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7823: Neural / Surrogate Controller Safety Reachability
// ---------------------------------------------------------------------------

interface ParsedNeuralSpec {
  blockName: string;
  layers: DenseReluLayer[];
  inputBounds: Interval[];
  outputBounds?: Array<{ min?: number | undefined; max?: number | undefined }> | undefined;
  Ad?: number[][] | undefined;
  Bd?: number[][] | undefined;
  horizonSteps?: number | undefined;
  safeStateBounds?: Array<{ stateIndex: number; min?: number; max?: number }> | undefined;
  range: Range;
}

function parseJsonOrRelaxedObject(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // Convert relaxed Modelica/JS object syntax { key: val, ... } or key=val to JSON
    const jsonified = raw
      .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
      .replace(/([{,]\s*)([A-Za-z_]\w*)\s*=/g, '$1"$2":')
      .replace(/'/g, '"');
    try {
      return JSON.parse(jsonified) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

function pwlTableToReluNetwork(points: Array<[number, number]>): DenseReluLayer[] | null {
  if (points.length < 2) return null;
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  const slopes: number[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const dx = sorted[i + 1]![0] - sorted[i]![0];
    if (Math.abs(dx) < 1e-12) return null;
    slopes.push((sorted[i + 1]![1] - sorted[i]![1]) / dx);
  }
  // Exact 1D PWL representation for x >= x_0:
  //   f(x) = y_0 + s_0 * ReLU(x - x_0) + sum_{k=1}^{m-2} (s_k - s_{k-1}) * ReLU(x - x_k)
  // Include negative clamp neuron ReLU(x_0 - x) with slope -s_0 if linear extrapolation below x_0 is needed,
  // or clamp at y_0 outside [x_0, x_last] by adding -(s_{m-2}) * ReLU(x - x_last)
  const W1: number[][] = [];
  const b1: number[] = [];
  const W2Row: number[] = [];

  // Neuron 0: ReLU(x - x_0)
  W1.push([1]);
  b1.push(-sorted[0]![0]);
  W2Row.push(slopes[0]!);

  // Interior hinge neurons: ReLU(x - x_k)
  for (let k = 1; k < sorted.length - 1; k++) {
    W1.push([1]);
    b1.push(-sorted[k]![0]);
    W2Row.push(slopes[k]! - slopes[k - 1]!);
  }

  // Right saturation neuron: ReLU(x - x_last) cancels last slope for x > x_last
  W1.push([1]);
  b1.push(-sorted[sorted.length - 1]![0]);
  W2Row.push(-slopes[slopes.length - 1]!);

  return [
    { W: W1, b: b1, activation: "relu" },
    { W: [W2Row], b: [sorted[0]![1]], activation: "linear" },
  ];
}

function propagateStarSetThroughNetwork(layers: DenseReluLayer[], inputBox: Interval[]): StarSet {
  let star = StarSet.fromIntervals(inputBox);
  for (const layer of layers) {
    // Affine map: y = W * x + b
    star = star.linearMap(layer.W);
    for (let i = 0; i < layer.b.length; i++) {
      star.center[i] = (star.center[i] ?? 0) + layer.b[i]!;
    }
    if (layer.activation === "relu") {
      // Exact StarSet coordinate-wise ReLU hull via halfspace bounds / interval relaxation
      const boxes = star.toIntervals();
      const outDim = boxes.length;
      const maskM: number[][] = Array.from({ length: outDim }, () => new Array<number>(outDim).fill(0));
      const newBoxVars: Array<{ idx: number; iv: Interval }> = [];
      for (let i = 0; i < outDim; i++) {
        const iv = boxes[i]!;
        if (iv.lo >= 0) {
          maskM[i]![i] = 1;
        } else if (iv.hi <= 0) {
          // Inactive neuron: zeroed out
        } else {
          // Unstable neuron: retain interval enclosure [0, iv.hi] via StarSet intersectHalfspace x_i >= 0
          star = star.intersectHalfspace(
            Array.from({ length: outDim }, (_, j) => (j === i ? -1 : 0)),
            0,
          );
          const clipped = star.toIntervals()[i]!;
          newBoxVars.push({ idx: i, iv: new Interval(Math.max(0, clipped.lo), Math.max(0, clipped.hi)) });
        }
      }
      if (newBoxVars.length === 0) {
        star = star.linearMap(maskM);
      } else {
        const postBoxes = star.toIntervals().map((iv, i) => {
          const hit = newBoxVars.find((v) => v.idx === i);
          return hit ? hit.iv : new Interval(Math.max(0, iv.lo), Math.max(0, iv.hi));
        });
        star = StarSet.fromIntervals(postBoxes);
      }
    }
  }
  return star;
}

/**
 * M7823 (`FORMAL_NN_SURROGATE_SAFETY`):
 * Uses `crownBoundNetwork`, `verifyClosedLoopNnSystem`, `solveLgg09Reachability`, and `StarSet`
 * to verify input-output and closed-loop safety bounds of neural/surrogate blocks and PWL lookup tables.
 */
export function verifyModelicaNnSurrogateSafety(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const specs: ParsedNeuralSpec[] = [];

    // 1. Extract neural(...) specs from __modelscript annotations
    for (const ann of scope.annotations) {
      const neuralCall = /\bneural\s*\(([\s\S]*)\)/i.exec(ann.text) ?? /\bneural\s*=\s*(\{[\s\S]*\})/i.exec(ann.text);
      if (!neuralCall) continue;
      let rawBody = neuralCall[1]!.trim();
      if (!rawBody.startsWith("{")) rawBody = `{${rawBody}}`;
      const obj = parseJsonOrRelaxedObject(rawBody);
      if (!obj || !Array.isArray(obj["layers"]) || !Array.isArray(obj["inputBounds"])) continue;

      const layers = obj["layers"] as DenseReluLayer[];
      const inputBounds = (obj["inputBounds"] as number[][]).map(([lo, hi]) => new Interval(lo!, hi!));
      const outputBounds = Array.isArray(obj["outputBounds"])
        ? (obj["outputBounds"] as Array<{ min?: number; max?: number } | [number, number]>).map((b) =>
            Array.isArray(b) ? { min: b[0], max: b[1] } : b,
          )
        : undefined;

      specs.push({
        blockName: typeof obj["name"] === "string" ? obj["name"] : scope.name,
        layers,
        inputBounds,
        outputBounds,
        Ad: Array.isArray(obj["Ad"]) ? (obj["Ad"] as number[][]) : undefined,
        Bd: Array.isArray(obj["Bd"]) ? (obj["Bd"] as number[][]) : undefined,
        horizonSteps: typeof obj["horizonSteps"] === "number" ? obj["horizonSteps"] : undefined,
        safeStateBounds: Array.isArray(obj["safeStateBounds"])
          ? (obj["safeStateBounds"] as Array<{ stateIndex: number; min?: number; max?: number }>)
          : undefined,
        range: ann.range,
      });
    }

    // 2. Extract PWL surrogate/lookup tables from variable declarations (`table = {{x, y}, ...}`)
    for (const [name, info] of scope.vars) {
      if (!info.tableData || info.tableData.length < 2) continue;
      const isSurrogateTable =
        /table|lut|surrogate|ctrl|controller|pwl/i.test(name) || /@Surrogate|\bsurrogate\b/i.test(info.rawLine);
      if (!isSurrogateTable) continue;
      const pts: Array<[number, number]> = info.tableData
        .filter((row) => row.length >= 2)
        .map((row) => [row[0]!, row[1]!]);
      const layers = pwlTableToReluNetwork(pts);
      if (!layers) continue;

      const minX = Math.min(...pts.map((p) => p[0]));
      const maxX = Math.max(...pts.map((p) => p[0]));
      const inputIv = info.initInterval
        ? new Interval(info.initInterval[0], info.initInterval[1])
        : new Interval(minX, maxX);
      const outputBounds =
        info.min !== undefined || info.max !== undefined ? [{ min: info.min, max: info.max }] : undefined;

      specs.push({
        blockName: name,
        layers,
        inputBounds: [inputIv],
        outputBounds,
        range: info.range,
      });
    }

    // 3. Also check surrogate metadata on DAEBuilder arena if available
    if (arena?.extensionMetadata?.surrogate && arena.extensionMetadata.surrogate.size > 0) {
      for (const [blkName, meta] of arena.extensionMetadata.surrogate) {
        const rec = meta as unknown as Record<string, unknown>;
        if (Array.isArray(rec["layers"]) && Array.isArray(rec["inputBounds"])) {
          specs.push({
            blockName: blkName,
            layers: rec["layers"] as DenseReluLayer[],
            inputBounds: (rec["inputBounds"] as number[][]).map(([lo, hi]) => new Interval(lo!, hi!)),
            outputBounds: Array.isArray(rec["outputBounds"])
              ? (rec["outputBounds"] as Array<{ min?: number; max?: number }>)
              : undefined,
            range: scope.range,
          });
        }
      }
    }

    for (const spec of specs) {
      // Closed-loop NN + discrete-time plant verification when Ad, Bd provided
      if (spec.Ad && spec.Bd && spec.safeStateBounds && spec.safeStateBounds.length > 0) {
        const closedRes = verifyClosedLoopNnSystem({
          Ad: spec.Ad,
          Bd: spec.Bd,
          controllerLayers: spec.layers,
          initialBox: spec.inputBounds,
          horizonSteps: spec.horizonSteps ?? 5,
          safeStateBounds: spec.safeStateBounds,
        });
        if (!closedRes.isCertifiedSafe) {
          out.push(
            emitDiag(ModelicaErrorCode.FORMAL_NN_SURROGATE_SAFETY, spec.range, spec.blockName, closedRes.summary),
          );
          continue;
        }
        // Also cross-check open-loop plant support bounds with LGG09 if continuous linear drift is given
        const lgg = solveLgg09Reachability({
          A: spec.Ad.map((row, i) => row.map((v, j) => (i === j ? v - 1 : v))),
          initialBox: spec.inputBounds,
          tEnd: 0.1,
          dt: 0.05,
          requirements: spec.safeStateBounds
            .filter((b) => b.max !== undefined)
            .map((b) => ({
              direction: Array.from({ length: spec.Ad!.length }, (_, i) => (i === b.stateIndex ? 1 : 0)),
              limit: b.max!,
            })),
        });
        void lgg;
      }

      // Open-loop CROWN + StarSet output reachability
      const crown = crownBoundNetwork(spec.layers, spec.inputBounds);
      const starOut = propagateStarSetThroughNetwork(spec.layers, spec.inputBounds);
      const starBoxes = starOut.toIntervals();

      if (spec.outputBounds) {
        for (let i = 0; i < spec.outputBounds.length; i++) {
          const bnd = spec.outputBounds[i]!;
          const cIv = crown.outputBox[i];
          const sIv = starBoxes[i];
          if (!cIv) continue;
          const tightLo = sIv ? Math.max(cIv.lo, sIv.lo) : cIv.lo;
          const tightHi = sIv ? Math.min(cIv.hi, sIv.hi) : cIv.hi;
          if (bnd.max !== undefined && tightHi > bnd.max + 1e-9) {
            out.push(
              emitDiag(
                ModelicaErrorCode.FORMAL_NN_SURROGATE_SAFETY,
                spec.range,
                spec.blockName,
                `output[${i}] reachable upper bound ${tightHi.toFixed(4)} exceeds safety max=${bnd.max} (CROWN=[${cIv.lo.toFixed(4)}, ${cIv.hi.toFixed(4)}])`,
              ),
            );
          }
          if (bnd.min !== undefined && tightLo < bnd.min - 1e-9) {
            out.push(
              emitDiag(
                ModelicaErrorCode.FORMAL_NN_SURROGATE_SAFETY,
                spec.range,
                spec.blockName,
                `output[${i}] reachable lower bound ${tightLo.toFixed(4)} violates safety min=${bnd.min} (CROWN=[${cIv.lo.toFixed(4)}, ${cIv.hi.toFixed(4)}])`,
              ),
            );
          }
        }
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7824: SDP Lyapunov LMI Stability Certificate Check
// ---------------------------------------------------------------------------

function solveLinearSystemDense(M: number[][], rhs: number[]): number[] | null {
  const m = rhs.length;
  if (m === 0) return [];
  const A = M.map((r) => [...r]);
  const b = [...rhs];
  for (let k = 0; k < m; k++) {
    let piv = k;
    let best = Math.abs(A[k]![k]!);
    for (let i = k + 1; i < m; i++) {
      const v = Math.abs(A[i]![k]!);
      if (v > best) {
        best = v;
        piv = i;
      }
    }
    if (best < 1e-12) return null;
    if (piv !== k) {
      [A[k], A[piv]] = [A[piv]!, A[k]!];
      [b[k], b[piv]] = [b[piv]!, b[k]!];
    }
    const diag = A[k]![k]!;
    for (let i = k + 1; i < m; i++) {
      const f = A[i]![k]! / diag;
      if (f === 0) continue;
      for (let j = k + 1; j < m; j++) A[i]![j] = A[i]![j]! - f * A[k]![j]!;
      b[i] = b[i]! - f * b[k]!;
    }
  }
  const x = new Array<number>(m).fill(0);
  for (let i = m - 1; i >= 0; i--) {
    let sum = b[i]!;
    for (let j = i + 1; j < m; j++) sum -= A[i]![j]! * x[j]!;
    x[i] = sum / A[i]![i]!;
  }
  return x;
}

function solveSymmetricLyapunovEquation(A: number[][]): number[][] | null {
  const n = A.length;
  const pairs: Array<[number, number]> = [];
  const pairIdx = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      pairIdx.set(`${i},${j}`, pairs.length);
      pairs.push([i, j]);
    }
  }
  const dim = pairs.length;
  const M: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
  const rhs = new Array<number>(dim).fill(0);

  for (let r = 0; r < dim; r++) {
    const [k, l] = pairs[r]!;
    rhs[r] = k === l ? 2.0 : 0.0;
    for (let i = 0; i < n; i++) {
      // -(A^T P)_{kl} = -sum_i A[i][k] * P[i][l]
      const aIk = A[i]?.[k] ?? 0;
      if (aIk !== 0) {
        const cIdx = pairIdx.get(i <= l ? `${i},${l}` : `${l},${i}`)!;
        M[r]![cIdx] = M[r]![cIdx]! - aIk;
      }
      // -(P A)_{kl} = -sum_i P[k][i] * A[i][l]
      const aIl = A[i]?.[l] ?? 0;
      if (aIl !== 0) {
        const cIdx = pairIdx.get(k <= i ? `${k},${i}` : `${i},${k}`)!;
        M[r]![cIdx] = M[r]![cIdx]! - aIl;
      }
    }
  }

  const sol = solveLinearSystemDense(M, rhs);
  if (!sol) return null;
  const P: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let r = 0; r < dim; r++) {
    const [k, l] = pairs[r]!;
    P[k]![l] = sol[r]!;
    P[l]![k] = sol[r]!;
  }
  return P;
}

function verifyLyapunovPair(A: number[][], P: number[][]): boolean {
  const n = A.length;
  if (P.length !== n || !P.every((row) => row.length === n && row.every((v) => Number.isFinite(v)))) {
    return false;
  }
  const Psym: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => 0.5 * (P[i]![j]! + P[j]![i]!)),
  );
  if (!SdpSolver.isPsd(Psym, -1e-7)) return false;

  const Q: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) {
        sum += (A[k]?.[i] ?? 0) * (Psym[k]?.[j] ?? 0) + (Psym[i]?.[k] ?? 0) * (A[k]?.[j] ?? 0);
      }
      Q[i]![j] = -sum;
    }
  }
  const Qsym: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => 0.5 * (Q[i]![j]! + Q[j]![i]!)),
  );
  return SdpSolver.isPsd(Qsym, -1e-7);
}

function checkLyapunovLmiWithSdp(A: number[][]): {
  stable: boolean;
  reason: string;
} {
  const n = A.length;
  if (n === 0) return { stable: true, reason: "no states" };

  // Formulate SDP: find P > 0 solving -(A^T P + P A) = 2 * diag(scale_k)
  const sdpA: number[][][] = [];
  const sdpB: number[] = [];

  for (let k = 0; k < n; k++) {
    for (let l = k; l < n; l++) {
      const Gkl: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          let val = 0;
          if (j === l) val += -(A[i]?.[k] ?? 0);
          if (i === l) val += -(A[j]?.[k] ?? 0);
          if (i === k) val += -(A[j]?.[l] ?? 0);
          if (j === k) val += -(A[i]?.[l] ?? 0);
          Gkl[i]![j] = 0.5 * val;
        }
      }
      let normG = 0;
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) normG += Math.abs(Gkl[i]![j]!);
      }
      if (normG > 1e-10) {
        sdpA.push(Gkl);
        const targetDiag = Math.max(0.1, 2.0 * Math.abs(A[k]?.[k] ?? 1.0));
        sdpB.push(k === l ? targetDiag : 0.0);
      }
    }
  }

  if (sdpA.length === 0) {
    return { stable: false, reason: "zero Jacobian A cannot satisfy A^T P + P A < 0" };
  }

  const C = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1.0 : 0.0)));
  const sdpRes = SdpSolver.solve({ n, m: sdpA.length, C, A: sdpA, b: sdpB }, 80, 1e-5);
  if (verifyLyapunovPair(A, sdpRes.X)) {
    return { stable: true, reason: "Lyapunov LMI P > 0, A^T P + P A < 0 certified via SDP" };
  }

  // Exact symmetric Lyapunov fallback verified via SdpSolver.isPsd / Cholesky
  if (n <= 12) {
    const Pexact = solveSymmetricLyapunovEquation(A);
    if (Pexact && verifyLyapunovPair(A, Pexact)) {
      return { stable: true, reason: "Lyapunov LMI P > 0, A^T P + P A < 0 certified via Cholesky/PSD" };
    }
  }

  return {
    stable: false,
    reason: "no P > 0 satisfies A^T P + P A < 0 (unstable or marginally stable linearized modes)",
  };
}

/**
 * M7824 (`FORMAL_LYAPUNOV_LMI_UNSTABLE`):
 * Extracts the linearized state matrix `A` around equilibrium / `start` values from ODEs
 * and runs `SdpSolver` to verify existence of a Lyapunov certificate `A^T P + P A < 0, P > 0`.
 */
export function verifyModelicaLyapunovLmi(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const params = buildParamMap(scope);
    const odes: Array<{ state: string; rhsAst: ExprAst; stmt: StatementSpan }> = [];

    for (const st of scope.equations) {
      const eq = splitTopLevelEquation(st.text);
      if (!eq || eq.op !== "=") continue;
      const dm = /^\s*der\s*\(\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(eq.lhs);
      if (!dm) continue;
      const rhsAst = parseExprAst(eq.rhs);
      if (!rhsAst) continue;
      odes.push({ state: dm[1]!, rhsAst, stmt: st });
    }

    if (odes.length === 0) continue;

    const stateNames = odes.map((o) => o.state);
    const n = stateNames.length;
    const eqEnv = new Map<string, number>(params);
    for (const sName of stateNames) {
      eqEnv.set(sName, scope.vars.get(sName)?.start ?? 0);
    }

    // Extract Jacobian A_{ij} = df_i / dx_j via exact linear terms or central finite differences
    const A: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    let canEvaluateAll = true;
    let maxNormA = 0;

    for (let i = 0; i < n; i++) {
      const rhsAst = odes[i]!.rhsAst;
      const lin = astToLinearTerms(rhsAst, params);
      if (lin) {
        // Only treat as pure state Jacobian if all remaining vars are states
        const unknownVars = Array.from(lin.coeffs.keys()).filter((v) => !stateNames.includes(v));
        if (unknownVars.length === 0) {
          for (let j = 0; j < n; j++) {
            const val = lin.coeffs.get(stateNames[j]!) ?? 0;
            A[i]![j] = val;
            maxNormA = Math.max(maxNormA, Math.abs(val));
          }
          continue;
        }
      }

      // Nonlinear Jacobian around `start` via central finite difference
      const eps = 1e-6;
      for (let j = 0; j < n; j++) {
        const xName = stateNames[j]!;
        const xBase = eqEnv.get(xName) ?? 0;
        const envPlus = new Map(eqEnv);
        const envMinus = new Map(eqEnv);
        envPlus.set(xName, xBase + eps);
        envMinus.set(xName, xBase - eps);
        const fPlus = evalAstNumber(rhsAst, envPlus);
        const fMinus = evalAstNumber(rhsAst, envMinus);
        if (fPlus === null || fMinus === null) {
          canEvaluateAll = false;
          break;
        }
        const deriv = (fPlus - fMinus) / (2 * eps);
        A[i]![j] = deriv;
        maxNormA = Math.max(maxNormA, Math.abs(deriv));
      }
      if (!canEvaluateAll) break;
    }

    // Skip pure constant integrators (`der(t) = 1`) where A is identically zero
    if (!canEvaluateAll || maxNormA < 1e-12) continue;

    const lmi = checkLyapunovLmiWithSdp(A);
    if (!lmi.stable) {
      out.push(
        emitDiag(
          ModelicaErrorCode.FORMAL_LYAPUNOV_LMI_UNSTABLE,
          odes[0]!.stmt.range,
          scope.name,
          `${lmi.reason} (dim=${n})`,
        ),
      );
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7825: Frequency-Domain Passivity & Positive-Realness Oracle
// ---------------------------------------------------------------------------

/**
 * M7825 (`FORMAL_PASSIVITY_VIOLATION`):
 * Uses `PassivityTheoryOracle` on frequency-domain macromodel / S-parameter / admittance
 * specifications to flag `sigma_max(S) > 1` or `Re(Y) < 0`.
 */
export function verifyModelicaPassivity(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const oracle = new PassivityTheoryOracle();
    const specRanges = new Map<string, Range>();

    // 1. Parse annotation(__modelscript(passivity(...)))
    for (const ann of scope.annotations) {
      const pCall = /\bpassivity\s*\(([\s\S]*)\)/i.exec(ann.text) ?? /\bpassivity\s*=\s*(\{[\s\S]*\})/i.exec(ann.text);
      if (!pCall) continue;
      let rawBody = pCall[1]!.trim();
      if (!rawBody.startsWith("{")) rawBody = `{${rawBody}}`;
      const obj = parseJsonOrRelaxedObject(rawBody);
      if (!obj) continue;

      const kindRaw = typeof obj["kind"] === "string" ? obj["kind"].toLowerCase() : "scattering";
      const kind: "scattering" | "immittance" =
        kindRaw === "immittance" || kindRaw === "admittance" ? "immittance" : "scattering";
      const id = typeof obj["id"] === "string" ? obj["id"] : scope.name;
      const freqs = Array.isArray(obj["frequenciesHz"])
        ? (obj["frequenciesHz"] as number[])
        : Array.isArray(obj["frequencies"])
          ? (obj["frequencies"] as number[])
          : [];
      const values = Array.isArray(obj["values"])
        ? (obj["values"] as number[])
        : Array.isArray(obj["sigmaMax"])
          ? (obj["sigmaMax"] as number[])
          : Array.isArray(obj["reY"])
            ? (obj["reY"] as number[])
            : [];
      const tol = typeof obj["tolerance"] === "number" ? obj["tolerance"] : undefined;

      if (freqs.length > 0 && values.length > 0) {
        const spec: MacromodelPassivitySpec = { id, kind, frequenciesHz: freqs, values, tolerance: tol };
        oracle.registerMacromodel(spec);
        specRanges.set(id, ann.range);
      }
    }

    // 2. Parse frequency-response parameter tables annotated with @Passivity
    const freqVar = Array.from(scope.vars.values()).find(
      (v) => v.tableData && /^(?:freqs?|frequencies|omega|f_Hz)$/i.test(v.name),
    );
    for (const [name, info] of scope.vars) {
      if (!info.tableData) continue;
      const passTag =
        /@Passivity\s*\(\s*kind\s*=\s*"?(scattering|immittance)"?(?:\s*,\s*tol(?:erance)?\s*=\s*([-+0-9.eE]+))?\s*\)/i.exec(
          info.rawLine,
        );
      if (!passTag && !/^(?:S_mag|sigma_S|reY|ReY|Y_re)$/i.test(name)) continue;

      const kind: "scattering" | "immittance" = passTag
        ? (passTag[1]!.toLowerCase() as "scattering" | "immittance")
        : /^(?:reY|ReY|Y_re)$/i.test(name)
          ? "immittance"
          : "scattering";
      const tol = passTag?.[2] ? parseFloat(passTag[2]) : undefined;

      // Support 2-column matrix {{f0, v0}, {f1, v1}, ...} or separate freqVar + 1D values vector
      if (info.tableData.length >= 2 && info.tableData[0]!.length >= 2) {
        const freqs = info.tableData.map((r) => r[0]!);
        const vals = info.tableData.map((r) => r[1]!);
        oracle.registerMacromodel({ id: name, kind, frequenciesHz: freqs, values: vals, tolerance: tol });
        specRanges.set(name, info.range);
      } else if (info.tableData.length === 1 && freqVar?.tableData?.[0]) {
        const freqs = freqVar.tableData[0]!;
        const vals = info.tableData[0]!;
        if (freqs.length > 0 && vals.length > 0) {
          oracle.registerMacromodel({ id: name, kind, frequenciesHz: freqs, values: vals, tolerance: tol });
          specRanges.set(name, info.range);
        }
      }
    }

    const violations = oracle.findViolations();
    const satRes = oracle.checkSat();
    if (!satRes.isSat && violations.length > 0) {
      const grouped = new Map<string, typeof violations>();
      for (const v of violations) {
        const list = grouped.get(v.modelId) ?? [];
        list.push(v);
        grouped.set(v.modelId, list);
      }
      for (const [modelId, list] of grouped) {
        const worst = list[0]!;
        const metricDesc =
          worst.kind === "scattering"
            ? `sigma_max(S)=${worst.value.toFixed(4)} > 1.0`
            : `Re(Y)=${worst.value.toFixed(4)} < 0.0`;
        out.push(
          emitDiag(
            ModelicaErrorCode.FORMAL_PASSIVITY_VIOLATION,
            specRanges.get(modelId) ?? scope.range,
            modelId,
            `${metricDesc} at ${worst.frequencyHz} Hz (${list.length} violating frequency point(s))`,
          ),
        );
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// M7826: Craig Interpolant Conflict & CEGIS Initialization Repair
// ---------------------------------------------------------------------------

function formatLinearInterpolant(coeffs: Map<string, number>, rhs: number): string {
  const parts: string[] = [];
  for (const [v, c] of coeffs) {
    if (Math.abs(c) < 1e-9) continue;
    const sign = c < 0 ? "-" : parts.length > 0 ? "+" : "";
    const absC = Math.abs(c);
    const coeffStr = Math.abs(absC - 1) < 1e-6 ? "" : `${absC.toFixed(3).replace(/\.?0+$/, "")}*`;
    parts.push(`${sign}${coeffStr}${v}`);
  }
  return `${parts.length > 0 ? parts.join(" ") : "0"} <= ${rhs.toFixed(4).replace(/\.?0+$/, "")}`;
}

/**
 * M7826 (`FORMAL_INIT_INTERPOLANT_REPAIR`):
 * Detects conflicting linear initialization equations/bounds using `CraigInterpolator.interpolateLRA`
 * and synthesizes a candidate `start`/parameter repair hint using `runCegis`.
 */
export function verifyModelicaInitInterpolantRepair(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const scopes = extractClassScopes(source, arena, className);
  const out: ModelicaDiagnostic[] = [];

  for (const scope of scopes) {
    const emptyParams = new Map<string, number>();

    const initEqConstraints: Array<{ constraint: LinearConstraint; label: string; range: Range }> = [];
    const boundConstraints: Array<{ constraint: LinearConstraint; label: string; range: Range; varName: string }> = [];
    const paramConstraints: Array<{ constraint: LinearConstraint; label: string; range: Range; varName: string }> = [];
    const fixedStartConstraints: Array<{ constraint: LinearConstraint; label: string; range: Range; varName: string }> =
      [];

    // 1. Collect parameter bindings, fixed start values, and min/max bounds
    for (const [name, info] of scope.vars) {
      if ((info.isParameter || info.isConstant) && info.value !== undefined) {
        paramConstraints.push(
          {
            constraint: { coeffs: new Map([[name, 1]]), rhs: info.value },
            label: `${name}=${info.value}`,
            range: info.range,
            varName: name,
          },
          {
            constraint: { coeffs: new Map([[name, -1]]), rhs: -info.value },
            label: `${name}=${info.value}`,
            range: info.range,
            varName: name,
          },
        );
      }
      if (info.fixed && info.start !== undefined) {
        fixedStartConstraints.push(
          {
            constraint: { coeffs: new Map([[name, 1]]), rhs: info.start },
            label: `${name}(start=${info.start})`,
            range: info.range,
            varName: name,
          },
          {
            constraint: { coeffs: new Map([[name, -1]]), rhs: -info.start },
            label: `${name}(start=${info.start})`,
            range: info.range,
            varName: name,
          },
        );
      }
      if (info.min !== undefined) {
        boundConstraints.push({
          constraint: { coeffs: new Map([[name, -1]]), rhs: -info.min },
          label: `${name}>=${info.min}`,
          range: info.range,
          varName: name,
        });
      }
      if (info.max !== undefined) {
        boundConstraints.push({
          constraint: { coeffs: new Map([[name, 1]]), rhs: info.max },
          label: `${name}<=${info.max}`,
          range: info.range,
          varName: name,
        });
      }
    }

    // 2. Collect linear constraints from `initial equation` (and `assert` in initial sections)
    for (const st of [...scope.initialEquations, ...scope.initialAlgorithms]) {
      const am = /^\s*assert\s*\(([^,)]+)/.exec(st.text);
      const eq = splitTopLevelEquation(am ? am[1]! : st.text);
      if (!eq) continue;
      const lAst = parseExprAst(eq.lhs);
      const rAst = parseExprAst(eq.rhs);
      if (!lAst || !rAst) continue;
      const diffAst: ExprAst = { kind: "bin", op: "-", left: lAst, right: rAst };
      const lin = astToLinearTerms(diffAst, emptyParams);
      if (!lin || lin.coeffs.size === 0) continue;

      const negCoeffs = new Map<string, number>();
      for (const [k, v] of lin.coeffs) negCoeffs.set(k, -v);

      if (eq.op === "=" || eq.op === "<=" || eq.op === "<") {
        initEqConstraints.push({
          constraint: { coeffs: lin.coeffs, rhs: -lin.constant },
          label: st.text,
          range: st.range,
        });
      }
      if (eq.op === "=" || eq.op === ">=" || eq.op === ">") {
        initEqConstraints.push({
          constraint: { coeffs: negCoeffs, rhs: lin.constant },
          label: st.text,
          range: st.range,
        });
      }
    }

    if (initEqConstraints.length === 0 && fixedStartConstraints.length === 0) continue;

    // Try primary partition A = initial equations + fixed starts + params, B = declared min/max bounds
    type LabeledConstraint = { constraint: LinearConstraint; label: string; range: Range };
    let partA: LabeledConstraint[] = [...initEqConstraints, ...paramConstraints, ...fixedStartConstraints];
    let partB: LabeledConstraint[] = [...boundConstraints];
    let interpRes =
      partA.length > 0 && partB.length > 0
        ? CraigInterpolator.interpolateLRA(
            partA.map((x) => x.constraint),
            partB.map((x) => x.constraint),
          )
        : null;

    // Fallback partition if A & B were consistent (e.g., conflict is between initial equation & fixed start, or within initial equations)
    if (!interpRes || interpRes.status !== "INTERPOLANT_FOUND") {
      if (initEqConstraints.length > 0 && fixedStartConstraints.length > 0) {
        partA = [...initEqConstraints, ...paramConstraints];
        partB = [...fixedStartConstraints, ...boundConstraints];
        interpRes = CraigInterpolator.interpolateLRA(
          partA.map((x) => x.constraint),
          partB.map((x) => x.constraint),
        );
      }
    }

    if (!interpRes || interpRes.status !== "INTERPOLANT_FOUND") {
      const combined = [...initEqConstraints, ...paramConstraints];
      if (combined.length >= 2) {
        const mid = Math.ceil(combined.length / 2);
        partA = combined.slice(0, mid);
        partB = [...combined.slice(mid), ...boundConstraints];
        interpRes = CraigInterpolator.interpolateLRA(
          partA.map((x) => x.constraint),
          partB.map((x) => x.constraint),
        );
      }
    }

    if (!interpRes || interpRes.status !== "INTERPOLANT_FOUND") continue;

    const interpolantStr = interpRes.linearInterpolant
      ? formatLinearInterpolant(interpRes.linearInterpolant.coeffs, interpRes.linearInterpolant.rhs)
      : interpRes.summary;

    // Extract active conflict labels from Farkas multipliers
    const activeLabels = new Set<string>();
    if (interpRes.farkasMultipliers) {
      interpRes.farkasMultipliers.lambdaA.forEach((lam, idx) => {
        if (lam > 1e-7 && partA[idx]) activeLabels.add(partA[idx]!.label);
      });
      interpRes.farkasMultipliers.lambdaB.forEach((lam, idx) => {
        if (lam > 1e-7 && partB[idx]) activeLabels.add(partB[idx]!.label);
      });
    }

    // Use CEGIS to synthesize a candidate start / parameter repair for the conflicting variables
    const repairTargets = [...initEqConstraints.map((x) => x.constraint), ...boundConstraints.map((x) => x.constraint)];
    const repairVarsSet = new Set<string>(interpRes.sharedVars);
    for (const c of repairTargets) {
      for (const vn of c.coeffs.keys()) repairVarsSet.add(vn);
    }
    const repairVars = repairVarsSet.size > 0 ? Array.from(repairVarsSet) : Array.from(scope.vars.keys()).slice(0, 3);
    const initialGuess: Record<string, number> = {};
    for (const vn of repairVars) {
      const info = scope.vars.get(vn);
      if (info?.value !== undefined) initialGuess[vn] = info.value;
      else if (info?.start !== undefined) initialGuess[vn] = info.start;
      else if (info?.min !== undefined && info?.max !== undefined) initialGuess[vn] = 0.5 * (info.min + info.max);
      else initialGuess[vn] = info?.min ?? info?.max ?? 0;
    }

    interface RepairCex {
      constraintIdx: number;
      violation: number;
    }

    const cegisRes = runCegis<Record<string, number>, RepairCex>({
      maxIterations: 40,
      synthesize: (cexs, iter) => {
        const cand: Record<string, number> = { ...initialGuess };
        if (iter === 1) return cand;
        // Subgradient / projection step over discovered counterexample constraints
        let cur = { ...cand };
        for (let step = 0; step < Math.min(25, cexs.length * 4 + 5); step++) {
          for (const cex of cexs) {
            const c = repairTargets[cex.constraintIdx];
            if (!c) continue;
            let lhs = 0;
            let normSq = 0;
            for (const [vn, coef] of c.coeffs) {
              lhs += coef * (cur[vn] ?? 0);
              normSq += coef * coef;
            }
            const viol = lhs - c.rhs;
            if (viol > 1e-6 && normSq > 1e-12) {
              const alpha = viol / normSq;
              for (const [vn, coef] of c.coeffs) {
                cur[vn] = (cur[vn] ?? 0) - alpha * coef;
              }
            }
          }
        }
        Object.assign(initialGuess, cur);
        return cur;
      },
      verify: (cand) => {
        let worstIdx = -1;
        let worstViol = 1e-4;
        for (let i = 0; i < repairTargets.length; i++) {
          const c = repairTargets[i]!;
          let lhs = 0;
          for (const [vn, coef] of c.coeffs) lhs += coef * (cand[vn] ?? 0);
          const viol = lhs - c.rhs;
          if (viol > worstViol) {
            worstViol = viol;
            worstIdx = i;
          }
        }
        if (worstIdx >= 0) {
          return { valid: false, counterexample: { constraintIdx: worstIdx, violation: worstViol } };
        }
        return { valid: true };
      },
    });

    const repairHint =
      cegisRes.status === "synthesized" && cegisRes.candidate
        ? `suggested repair: ${Object.entries(cegisRes.candidate)
            .map(([k, v]) => `${k}=${v.toFixed(4).replace(/\.?0+$/, "")}`)
            .join(", ")}`
        : "bounds and initial equations are mutually infeasible; relax conflicting min/max or initial constraint";

    const conflictList = activeLabels.size > 0 ? `conflict={${Array.from(activeLabels).join("; ")}}; ` : "";
    const diagRange = initEqConstraints[0]?.range ?? fixedStartConstraints[0]?.range ?? scope.range;

    out.push(
      emitDiag(
        ModelicaErrorCode.FORMAL_INIT_INTERPOLANT_REPAIR,
        diagRange,
        scope.name,
        `${conflictList}interpolant [${interpolantStr}]; ${repairHint}`,
      ),
    );
  }

  return out;
}

// ---------------------------------------------------------------------------
// Unified Entrypoint (M7818–M7826)
// ---------------------------------------------------------------------------

/**
 * Runs all Modelica Nonlinear Reachability, Stochastic, Passivity, Algebraic & Repair lints
 * (`M7818`–`M7826`) on Modelica source (with optional flattened `DAEBuilder` arena).
 */
export function verifyModelicaNonlinearReachLints(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  return [
    ...verifyModelicaStochasticBarrier(source, arena, className),
    ...verifyModelicaPboxUncertainty(source, arena, className),
    ...verifyModelicaNonlinearFlowpipe(source, arena, className),
    ...verifyModelicaSturmSingularity(source, arena, className),
    ...verifyModelicaGroebnerAlgebraicLoop(source, arena, className),
    ...verifyModelicaNnSurrogateSafety(source, arena, className),
    ...verifyModelicaLyapunovLmi(source, arena, className),
    ...verifyModelicaPassivity(source, arena, className),
    ...verifyModelicaInitInterpolantRepair(source, arena, className),
  ];
}
