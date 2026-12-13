// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic normalizer for flat Modelica DAE comparison.
 *
 * OpenModelica and ModelScript often produce mathematically identical DAEs
 * that differ only in:
 *   1. Commutative product order (e.g. `R1.i * R1.R` vs `R1.R * R1.i`)
 *   2. Commutative sum order in flow equations (e.g. `R2.p.i + R3.p.i + R1.p.i = 0.0`)
 *   3. Flow negation factoring (e.g. `-(p1.i + p2.i) = 0.0` vs `(-p1.i) + (-p2.i) = 0.0`)
 *   4. Equation emission order between independent components
 *   5. Variable declaration order across inherited classes
 *
 * This module parses flat Modelica output into a canonical semantic representation
 * to verify equivalence without false-negative test suite failures.
 */

interface ParsedClass {
  kind: string; // 'class', 'model', 'function', etc.
  name: string;
  variables: string[]; // sorted normalized variable declarations
  equations: string[]; // sorted canonicalized equations
  initialEquations: string[];
  algorithms: string[];
  initialAlgorithms: string[];
}

function collapseArrayCtors(s: string): string {
  // Collapse contiguous 1..N element array constructors `{base[1], base[2], ..., base[N]}` -> `base`
  // and `{pre(base[1]), ..., pre(base[N])}` -> `pre(base)` (also handles singleton `{base[1]}` / `{pre(base[1])}`).
  return s.replace(/\{([^{}]+)\}/g, (match, inner: string) => {
    const parts = inner.split(",").map((p) => p.trim());
    if (parts.length === 0) return match;
    const firstWrapped = parts[0]!.match(/^(pre|der)\(([a-zA-Z0-9_.]+)\[1\]\)$/);
    if (firstWrapped) {
      const fn = firstWrapped[1]!;
      const base = firstWrapped[2]!;
      for (let i = 0; i < parts.length; i++) {
        if (parts[i] !== `${fn}(${base}[${i + 1}])`) return match;
      }
      return `${fn}(${base})`;
    }
    const firstPlain = parts[0]!.match(/^([a-zA-Z0-9_.]+)\[1\]$/);
    if (firstPlain) {
      const base = firstPlain[1]!;
      for (let i = 0; i < parts.length; i++) {
        if (parts[i] !== `${base}[${i + 1}]`) return match;
      }
      return base;
    }
    return match;
  });
}

function normalizeReciprocalAndProducts(s: string): string {
  return (
    collapseArrayCtors(s)
      .replace(/\.0+(\b|\D)/g, "$1")
      .replace(/\b\d+(?:\.\d+)?[eE]\+?\d+\b/g, (m) => {
        const n = Number(m);
        return Number.isFinite(n) ? String(n) : m;
      })
      .replace(/(?<![a-zA-Z0-9_.])-0(?![.0-9eE])/g, "0")
      // + (-num) * X -> - num * X; - (-num) * X -> + num * X
      .replace(/\+\s*\(-([0-9.]+)\)\s*\*\s*/g, "- $1 * ")
      .replace(/-\s*\(-([0-9.]+)\)\s*\*\s*/g, "+ $1 * ")
      // General decimal reciprocal multiplier: c * 1 / (expr) or c * 1 / expr or c * expr where 1/c is an integer >= 2
      .replace(/\b(0\.\d+)\s*\*\s*1\s*\/\s*(\([^()]+\)|[a-zA-Z0-9_.[\]]+)/g, (match, decStr: string, denom: string) => {
        const val = Number(decStr);
        const inv = val > 0 ? Math.round(1 / val) : 0;
        if (inv >= 2 && Math.abs(1 / val - inv) < 1e-12) {
          return `1 / ${denom} / ${inv}`;
        }
        return match;
      })
      .replace(
        /\b(0\.\d+|\d+(?:\.\d+)?[eE][+-]?\d+)\s*\*\s*(0\.\d+|\d+(?:\.\d+)?[eE][+-]?\d+)\s*\/\s*([a-zA-Z_][a-zA-Z0-9_.[\]]*)/g,
        (match, dec1: string, dec2: string, denom: string) => {
          const val1 = Number(dec1);
          const val2 = Number(dec2);
          const inv1 = val1 > 0 ? Math.round(1 / val1) : 0;
          const inv2 = val2 > 0 ? Math.round(1 / val2) : 0;
          if (inv1 >= 2 && Math.abs(1 / val1 - inv1) < 1e-12 && inv2 >= 2 && Math.abs(1 / val2 - inv2) < 1e-12) {
            return `1 / (${denom} * ${inv2}) / ${inv1}`;
          }
          return match;
        },
      )
      .replace(
        /\b(0\.\d+)\s*\*\s*([a-zA-Z_][a-zA-Z0-9_.[\]]*)(?![a-zA-Z0-9_.[\]])(?!\s*\()/g,
        (match, decStr: string, factor: string) => {
          const val = Number(decStr);
          const inv = val > 0 ? Math.round(1 / val) : 0;
          if (inv >= 2 && Math.abs(1 / val - inv) < 1e-12) {
            return `${factor} / ${inv}`;
          }
          return match;
        },
      )
      // elseif noEvent(a < (-b)) -> elseif noEvent(a < -b)
      .replace(/<\s*\(-([a-zA-Z_][a-zA-Z0-9_.[\]]*)\)/g, "< -$1")
      // -(a * (-(b / N))) -> a * b / N
      .replace(
        /(?<![a-zA-Z0-9_.\]])-\(\s*([a-zA-Z_][a-zA-Z0-9_.[\]]*)\s*\*\s*\(-\(\s*([a-zA-Z_][a-zA-Z0-9_.[\]]*)\s*\/\s*(\d+)\s*\)\)\s*\)/g,
        "$1 * $2 / $3",
      )
      // -(x / N) -> -x / N (matches `-0.5 * x` -> `-x / 2`)
      .replace(/(?<![a-zA-Z0-9_.\]])-\(\s*([a-zA-Z_][a-zA-Z0-9_.[\]]*)\s*\/\s*(\d+)\s*\)/g, "-$1 / $2")
  );
}

function compareFactors(a: string, b: string): number {
  const aIsNum = /^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(a);
  const bIsNum = /^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(b);
  if (aIsNum !== bIsNum) return aIsNum ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function splitTopLevelMulDiv(s: string): { numerators: string[]; denominators: string[] } | null {
  let depth = 0;
  let inQuotes = false;
  let inSingleQuotes = false;
  let topLevelText = "";
  const ops: { op: "*" | "/"; idx: number }[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (!inSingleQuotes && ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === "'") {
      inSingleQuotes = !inSingleQuotes;
      continue;
    }
    if (inQuotes || inSingleQuotes) continue;
    if (ch === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      if (end >= 0) {
        i = end + 1;
        continue;
      }
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth === 0) {
      topLevelText += ch;
      if (ch === "*" || ch === "/") {
        ops.push({ op: ch, idx: i });
      } else if (ch === "+" || ch === "<" || ch === ">" || ch === "=" || ch === ":" || ch === ";") {
        return null;
      } else if (ch === "-" && i > 0) {
        const prev = s.slice(0, i).trimEnd();
        const prevCh = prev[prev.length - 1];
        const isSciExp = /\d(?:\.\d*)?[eE]$/.test(prev);
        if (prevCh && prevCh !== "*" && prevCh !== "/" && prevCh !== "^" && !isSciExp) {
          return null;
        }
      }
    }
  }
  if (ops.length === 0) return null;
  if (/^(?:if|for|when)\b|\b(?:then|else|elseif|and|or)\b/.test(topLevelText.trim())) return null;

  const numerators: string[] = [];
  const denominators: string[] = [];
  let lastIdx = 0;
  let lastOp: "*" | "/" = "*";
  for (const { op, idx } of ops) {
    const part = s.slice(lastIdx, idx).trim();
    if (!part) return null;
    if (lastOp === "*") numerators.push(part);
    else denominators.push(part);
    lastIdx = idx + 1;
    lastOp = op;
  }
  const tail = s.slice(lastIdx).trim();
  if (!tail) return null;
  if (lastOp === "*") numerators.push(tail);
  else denominators.push(tail);
  return { numerators, denominators };
}

function hasTopLevelAdditiveOrKeyword(expr: string): boolean {
  let depth = 0;
  let inQuotes = false;
  let inSingleQuotes = false;
  let top = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (!inSingleQuotes && ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === "'") {
      inSingleQuotes = !inSingleQuotes;
      continue;
    }
    if (inQuotes || inSingleQuotes) continue;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth === 0) {
      top += ch;
      if (ch === "+" || ch === "<" || ch === ">" || ch === "=") return true;
      if (ch === "-" && i > 0) {
        const prev = expr.slice(0, i).trimEnd();
        const prevCh = prev[prev.length - 1];
        const isSciExp = /\d(?:\.\d*)?[eE]$/.test(prev);
        if (prevCh && prevCh !== "*" && prevCh !== "/" && prevCh !== "^" && !isSciExp) {
          return true;
        }
      }
    }
  }
  return /\b(?:if|then|else|elseif|and|or|for|when)\b/.test(top);
}

function canonicalizeMultiplicativeChain(s: string): string {
  const split = splitTopLevelMulDiv(s);
  if (!split) return s;

  const stripOuterMatchedParens = (expr: string): string => {
    let cur = expr.trim();
    while (cur.startsWith("(") && cur.endsWith(")")) {
      let d = 0;
      let wrapsAll = true;
      for (let i = 0; i < cur.length - 1; i++) {
        if (cur[i] === "(") d++;
        else if (cur[i] === ")") {
          d--;
          if (d === 0) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (!wrapsAll) break;
      cur = cur.slice(1, -1).trim();
    }
    return cur;
  };

  let negSign = false;
  const canonNums: string[] = [];
  const canonDens: string[] = [];
  const NUM_LIT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

  const collectFactor = (raw: string, isDenom: boolean): void => {
    let f = stripOuterMatchedParens(raw);
    while (f.startsWith("-")) {
      const rest = f.slice(1).trim();
      if (!rest) break;
      if (rest.startsWith("(") && stripOuterMatchedParens(rest) !== rest) {
        negSign = !negSign;
        f = stripOuterMatchedParens(rest);
        continue;
      }
      const isSimpleIdentOrCall = (expr: string): boolean => {
        if (/^[a-zA-Z_$][a-zA-Z0-9_.[\],']*$/.test(expr)) return true;
        const mCall = expr.match(/^[a-zA-Z_$][a-zA-Z0-9_.[\],']*\(/);
        if (!mCall || !expr.endsWith(")")) return false;
        let d = 0;
        for (let i = mCall[0].length - 1; i < expr.length; i++) {
          if (expr[i] === "(") d++;
          else if (expr[i] === ")") {
            d--;
            if (d === 0) return i === expr.length - 1;
          }
        }
        return false;
      };
      if (NUM_LIT_RE.test(rest) || isSimpleIdentOrCall(rest)) {
        negSign = !negSign;
        f = rest;
        continue;
      }
      break;
    }

    const innerSplit = splitTopLevelMulDiv(f);
    if (innerSplit) {
      for (const n of innerSplit.numerators) collectFactor(n, isDenom);
      for (const d of innerSplit.denominators) collectFactor(d, !isDenom);
      return;
    }

    const canon = canonicalizeExpression(f);
    const postSplit = splitTopLevelMulDiv(canon);
    if (postSplit) {
      for (const n of postSplit.numerators) collectFactor(n, isDenom);
      for (const d of postSplit.denominators) collectFactor(d, !isDenom);
      return;
    }

    if (hasTopLevelAdditiveOrKeyword(canon)) {
      let innerCanon = stripOuterMatchedParens(canon);
      if (innerCanon.startsWith("-") && !/\b(?:if|then|else|elseif|and|or|when|for|while)\b/.test(innerCanon)) {
        const terms = parseAdditiveTerms(innerCanon);
        if (terms.length >= 2 && terms[0]!.sign === -1) {
          negSign = !negSign;
          const parts = terms.map((t, i) => {
            const flippedSign = (t.sign * -1) as 1 | -1;
            if (i === 0) return flippedSign === -1 ? `-${t.expr}` : t.expr;
            return flippedSign === -1 ? `- ${t.expr}` : `+ ${t.expr}`;
          });
          innerCanon = parts.join(" ");
        }
      }
      const out = `(${innerCanon})`;
      if (isDenom) canonDens.push(out);
      else canonNums.push(out);
      return;
    }
    if (isDenom) canonDens.push(canon);
    else canonNums.push(canon);
  };

  for (const p of split.numerators) collectFactor(p, false);
  for (const p of split.denominators) collectFactor(p, true);

  // Fold pure numeric literal factors across numerators and denominators
  // (e.g. `1e5 * time / 10` and `0.1 * 1e5 * time` both become `10000 * time`,
  //  `time / 1` becomes `time`, `x / 0.0289586` becomes `34.5320561077 * x`).
  const numLitCount = canonNums.filter((f) => NUM_LIT_RE.test(f)).length;
  const denLitCount = canonDens.filter((f) => NUM_LIT_RE.test(f)).length;
  const hasLongFloat = canonNums.some((f) => NUM_LIT_RE.test(f) && f.length > 13);
  if (numLitCount >= 2 || denLitCount >= 1 || hasLongFloat) {
    let coeff = negSign ? -1 : 1;
    let valid = true;
    const symNums: string[] = [];
    const symDens: string[] = [];
    for (const f of canonNums) {
      if (NUM_LIT_RE.test(f)) {
        const v = Number(f);
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        coeff *= v;
      } else {
        symNums.push(f);
      }
    }
    if (valid) {
      for (const f of canonDens) {
        if (NUM_LIT_RE.test(f)) {
          const v = Number(f);
          if (!Number.isFinite(v) || v === 0) {
            valid = false;
            break;
          }
          coeff /= v;
        } else {
          symDens.push(f);
        }
      }
    }
    if (valid && Number.isFinite(coeff)) {
      if (coeff === 0 && symDens.length === 0) return "0";
      symNums.sort(compareFactors);
      symDens.sort(compareFactors);
      const rounded = Number(coeff.toPrecision(11));
      if (rounded === -1 && symNums.length > 0) {
        symNums[0] = symNums[0]!.startsWith("-") ? symNums[0]!.slice(1) : `-${symNums[0]}`;
      } else if (rounded !== 1 || symNums.length === 0) {
        symNums.unshift(String(rounded));
      }
      const numPartFolded = symNums.join(" * ");
      if (symDens.length === 0) return numPartFolded;
      return `${numPartFolded} / ${symDens.join(" / ")}`;
    }
  }

  canonNums.sort(compareFactors);
  canonDens.sort(compareFactors);

  const numFiltered = canonNums.length > 1 ? canonNums.filter((f) => f !== "1") : canonNums;
  const finalNums = numFiltered.length > 0 ? [...numFiltered] : ["1"];
  if (negSign && finalNums.length > 0) {
    finalNums[0] = finalNums[0]!.startsWith("-") ? finalNums[0]!.slice(1) : `-${finalNums[0]}`;
  }
  const numPart = finalNums.join(" * ");
  if (canonDens.length === 0) return numPart;
  return `${numPart} / ${canonDens.join(" / ")}`;
}

/**
 * Soundly evaluates pure `String(<int>, 0, true)` calls (outside string literals)
 * and merges adjacent string literal concatenations `"a" + "b"` -> `"ab"`.
 */
function canonicalizeStringLiterals(expr: string): string {
  if (!expr.includes('"')) return expr;
  // Pass 1: replace unquoted `String(<int>, 0, true)` with `"<int>"`
  let out = "";
  let inQuote = false;
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (inQuote) {
      out += ch;
      if (ch === "\\" && i + 1 < expr.length) {
        out += expr[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inQuote = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      out += ch;
      i++;
      continue;
    }
    if (expr.startsWith("String(", i)) {
      const m = expr
        .slice(i)
        .match(
          /^String\(\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(?:,\s*\d+\s*,\s*\d+\s*,\s*(?:true|false)|,\s*0\s*,\s*(?:true|false))\s*\)/,
        );
      if (m) {
        out += `"${Number(m[1])}"`;
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  // Pass 2: merge adjacent string literals separated by `+`: `"a" + "b"` -> `"ab"`
  let merged = "";
  inQuote = false;
  i = 0;
  while (i < out.length) {
    const ch = out[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < out.length) {
        merged += ch + out[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        // Check if followed by optional whitespace, `+`, optional whitespace, `"`
        let j = i + 1;
        while (j < out.length && (out[j] === " " || out[j] === "\t")) j++;
        if (j < out.length && out[j] === "+") {
          j++;
          while (j < out.length && (out[j] === " " || out[j] === "\t")) j++;
          if (j < out.length && out[j] === '"') {
            // Merge seamlessly by skipping `" + "`
            i = j + 1;
            continue;
          }
        }
        inQuote = false;
      }
      merged += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
    }
    merged += ch;
    i++;
  }
  return merged;
}

/**
 * Recursively canonicalizes the `then` and `else` branch expressions of a top-level
 * `if <cond> then <t> [elseif <c2> then <t2>]* else <e>` expression.
 */
function canonicalizeIfExpression(s: string): string {
  if (!/^if\b/.test(s)) return s;
  // Tokenize top-level keywords `if`, `then`, `elseif`, `else` respecting parens/brackets/quotes
  const segments: { kw: string; text: string }[] = [];
  let depth = 0;
  let inQuote = false;
  let quoteCh = "";
  let curKw = "if";
  let segStart = 2; // right after leading "if"
  const isIdentChar = (c: string) => /[a-zA-Z0-9_]/.test(c);
  for (let i = 2; i < s.length; i++) {
    const ch = s[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === quoteCh) inQuote = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = true;
      quoteCh = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      continue;
    }
    if (depth === 0) {
      const prevOk = i === 0 || !isIdentChar(s[i - 1]!);
      if (prevOk) {
        for (const kw of ["elseif", "then", "else"]) {
          if (s.startsWith(kw, i) && (i + kw.length >= s.length || !isIdentChar(s[i + kw.length]!))) {
            segments.push({ kw: curKw, text: s.slice(segStart, i).trim() });
            curKw = kw;
            segStart = i + kw.length;
            i += kw.length - 1;
            break;
          }
        }
      }
    }
  }
  segments.push({ kw: curKw, text: s.slice(segStart).trim() });
  if (segments.length < 3 || !segments.some((seg) => seg.kw === "then") || !segments.some((seg) => seg.kw === "else")) {
    return s;
  }
  const canonicalizeConditionClause = (condStr: string): string => {
    const trimmedCond = condStr.trim();
    const parts: string[] = [];
    const seps: string[] = [];
    let d = 0;
    let inQ = false;
    let qCh = "";
    let last = 0;
    for (let i = 0; i < trimmedCond.length; i++) {
      const ch = trimmedCond[i]!;
      if (inQ) {
        if (ch === "\\" && i + 1 < trimmedCond.length) {
          i++;
          continue;
        }
        if (ch === qCh) inQ = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQ = true;
        qCh = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        d++;
        continue;
      }
      if (ch === ")" || ch === "]" || ch === "}") {
        d--;
        continue;
      }
      if (d === 0) {
        const prevOk = i === 0 || !isIdentChar(trimmedCond[i - 1]!);
        if (prevOk) {
          for (const boolKw of ["and", "or"]) {
            if (
              trimmedCond.startsWith(boolKw, i) &&
              (i + boolKw.length >= trimmedCond.length || !isIdentChar(trimmedCond[i + boolKw.length]!))
            ) {
              parts.push(trimmedCond.slice(last, i).trim());
              seps.push(boolKw);
              last = i + boolKw.length;
              i += boolKw.length - 1;
              break;
            }
          }
        }
      }
    }
    if (parts.length === 0) return canonicalizeExpression(trimmedCond);
    parts.push(trimmedCond.slice(last).trim());
    let out = canonicalizeExpression(parts[0]!);
    for (let i = 0; i < seps.length; i++) {
      out += ` ${seps[i]} ${canonicalizeExpression(parts[i + 1]!)}`;
    }
    return out;
  };
  return segments
    .map((seg) => {
      if (seg.kw === "then" || seg.kw === "else") {
        return `${seg.kw} ${canonicalizeExpression(seg.text)}`;
      }
      if (seg.kw === "if" || seg.kw === "elseif") {
        return `${seg.kw} ${canonicalizeConditionClause(seg.text)}`;
      }
      return `${seg.kw} ${seg.text}`;
    })
    .join(" ");
}

/**
 * Recursively canonicalizes arguments of a single top-level function call `fn(a1, a2, ...)`
 * (excluding `assert` and `String` to preserve message/format argument structure).
 */
function tryUnrollArrayComprehension(raw: string): string | null {
  let depth = 0;
  let inQuote = false;
  let quoteCh = "";
  let forIdx = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < raw.length) {
        i++;
        continue;
      }
      if (ch === quoteCh) inQuote = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = true;
      quoteCh = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth === 0 && raw.startsWith(" for ", i)) {
      forIdx = i;
      break;
    }
  }
  if (forIdx <= 0) return null;
  const body = raw.slice(0, forIdx).trim();
  const iterClause = raw.slice(forIdx + 5).trim();
  const iterMatch = iterClause.match(/^([a-zA-Z_$][a-zA-Z0-9_$]*)\s+in\s+(-?\d+)\s*:\s*(-?\d+)$/);
  if (!iterMatch) return null;
  const iterVar = iterMatch[1]!;
  const startNum = parseInt(iterMatch[2]!, 10);
  const endNum = parseInt(iterMatch[3]!, 10);
  if (endNum < startNum || endNum - startNum >= 64) return null;
  const escapedVar = iterVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const varRe = new RegExp(`(?<![a-zA-Z0-9_$])${escapedVar}(?![a-zA-Z0-9_$])`, "g");
  const elems: string[] = [];
  for (let k = startNum; k <= endNum; k++) {
    let inst = body.replace(varRe, String(k));
    inst = simplifyBraceLiteralSubscripts(inst);
    elems.push(canonicalizeExpression(inst));
  }
  return `{${elems.join(",")}}`;
}

function simplifyBraceLiteralSubscripts(expr: string): string {
  // Replace `{e1, e2, ...}[k]` with `ek` when `k` is a 1-based integer literal.
  let cur = expr;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    let out = "";
    let i = 0;
    while (i < cur.length) {
      if (cur[i] === "{") {
        let depth = 0;
        let inQuote = false;
        let quoteCh = "";
        let closeIdx = -1;
        for (let j = i; j < cur.length; j++) {
          const ch = cur[j]!;
          if (inQuote) {
            if (ch === "\\" && j + 1 < cur.length) {
              j++;
              continue;
            }
            if (ch === quoteCh) inQuote = false;
            continue;
          }
          if (ch === '"' || ch === "'") {
            inQuote = true;
            quoteCh = ch;
            continue;
          }
          if (ch === "{" || ch === "(" || ch === "[") depth++;
          else if (ch === "}" || ch === ")" || ch === "]") {
            depth--;
            if (depth === 0 && ch === "}") {
              closeIdx = j;
              break;
            }
          }
        }
        if (closeIdx > i && cur[closeIdx + 1] === "[") {
          const rest = cur.slice(closeIdx + 1);
          const subM = rest.match(/^\[(\d+)\]/);
          if (subM) {
            const idx = parseInt(subM[1]!, 10);
            const items = splitTopLevelComma(cur.slice(i + 1, closeIdx));
            if (idx >= 1 && idx <= items.length) {
              out += items[idx - 1]!.trim();
              i = closeIdx + 1 + subM[0].length;
              changed = true;
              continue;
            }
          }
        }
      }
      out += cur[i]!;
      i++;
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

function canonicalizeCallExpression(s: string): string {
  if (s.startsWith("-") && !s.startsWith("--")) {
    const inner = s.slice(1).trim();
    const canonInner = canonicalizeCallExpression(inner);
    if (canonInner !== inner) return `-${canonInner}`;
  }
  const m = s.match(/^([$a-zA-Z_](?:[$a-zA-Z0-9_.]|'[^']*')*)\(/);
  if (!m || !s.endsWith(")")) return s;
  const fnName = m[1]!;
  if (fnName === "String") return s;
  // Verify the opening `(` after fnName matches the final `)`
  const openIdx = fnName.length;
  let depth = 0;
  let inQuote = false;
  let quoteCh = "";
  const argSpans: [number, number][] = [];
  let argStart = openIdx + 1;
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === quoteCh) inQuote = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = true;
      quoteCh = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        if (i !== s.length - 1) return s; // Not a single call (e.g. `f(x) + g(y)`)
        argSpans.push([argStart, i]);
      }
    } else if (ch === "," && depth === 1) {
      argSpans.push([argStart, i]);
      argStart = i + 1;
    }
  }
  if (depth !== 0 || argSpans.length === 0) return s;
  if (fnName === "transpose" && argSpans.length === 1) {
    const innerRaw = s.slice(argSpans[0]![0], argSpans[0]![1]).trim();
    const catM = innerRaw.match(/^cat\s*\(\s*2\s*,([\s\S]+)\)$/);
    if (catM) {
      const catArgs = splitTopLevelComma(catM[1]!);
      const unwrapped: string[] = [];
      let allPromoted = catArgs.length >= 2;
      for (const ca of catArgs) {
        const pm = ca.trim().match(/^promote\s*\(\s*([\s\S]+?)\s*,\s*2\s*\)$/);
        if (!pm) {
          allPromoted = false;
          break;
        }
        unwrapped.push(canonicalizeExpression(pm[1]!.trim()));
      }
      if (allPromoted) {
        return `{${unwrapped.join(",")}}`;
      }
    }
  }
  if (fnName === "array" && argSpans.length === 1) {
    const raw = s.slice(argSpans[0]![0], argSpans[0]![1]).trim();
    const unrolled = tryUnrollArrayComprehension(raw);
    if (unrolled !== null) return unrolled;
  }
  if ((fnName === "max" || fnName === "min") && argSpans.length === 1) {
    const raw = s.slice(argSpans[0]![0], argSpans[0]![1]).trim();
    const unrolled = tryUnrollArrayComprehension(raw);
    if (unrolled !== null && unrolled.startsWith("{") && unrolled.endsWith("}")) {
      const elems = splitTopLevelComma(unrolled.slice(1, -1));
      if (elems.length >= 2) {
        let acc = elems[elems.length - 1]!.trim();
        for (let k = elems.length - 2; k >= 0; k--) {
          acc = `${fnName}(${elems[k]!.trim()}, ${acc})`;
        }
        return acc;
      }
    }
  }
  if (fnName === "cross" && argSpans.length === 2) {
    const aRaw = s.slice(argSpans[0]![0], argSpans[0]![1]).trim();
    const bRaw = s.slice(argSpans[1]![0], argSpans[1]![1]).trim();
    const isSimpleVec = (v: string) =>
      (/^[a-zA-Z_][a-zA-Z0-9_.[\]]*$/.test(v) || (/^[a-zA-Z_][a-zA-Z0-9_.]*\(/.test(v) && v.endsWith(")"))) &&
      !hasTopLevelAdditiveOrKeyword(v);
    if (isSimpleVec(aRaw) && isSimpleVec(bRaw)) {
      const a = canonicalizeExpression(aRaw);
      const b = canonicalizeExpression(bRaw);
      const c1 = canonicalizeExpression(`${a}[2] * ${b}[3] - ${a}[3] * ${b}[2]`);
      const c2 = canonicalizeExpression(`${a}[3] * ${b}[1] - ${a}[1] * ${b}[3]`);
      const c3 = canonicalizeExpression(`${a}[1] * ${b}[2] - ${a}[2] * ${b}[1]`);
      return `{${c1},${c2},${c3}}`;
    }
  }
  if (fnName === "assert" && argSpans.length >= 1) {
    let condRaw = s.slice(argSpans[0]![0], argSpans[0]![1]).trim();
    // Unroll simple 1D `max(expr for i in a:b)` / `min(expr for i in a:b)` comprehensions inside assert conditions
    condRaw = condRaw.replace(
      /\b(max|min)\s*\(([^()]+(?:\([^()]*\)[^()]*)*?)\s+for\s+(\$?[a-zA-Z_]\w*)\s+in\s+(\d+)\s*:\s*(\d+)\s*\)/g,
      (full, fn: string, body: string, iter: string, loStr: string, hiStr: string) => {
        const lo = Number(loStr);
        const hi = Number(hiStr);
        if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo || hi - lo > 16) return full;
        const escIter = iter.replace(/\$/g, "\\$");
        const iterRe = new RegExp(`(?<![a-zA-Z0-9_$])${escIter}(?![a-zA-Z0-9_$])`, "g");
        const items: string[] = [];
        for (let k = lo; k <= hi; k++) {
          items.push(body.replace(iterRe, String(k)).trim());
        }
        return `${fn}(${items.join(", ")})`;
      },
    );
    const condCanon = condRaw ? canonicalizeExpression(condRaw) : condRaw;
    const restArgs = argSpans.slice(1).map(([st, en]) => s.slice(st, en).trim());
    return `assert(${[condCanon, ...restArgs].join(", ")})`;
  }
  const canonArgs = argSpans.map(([st, en]) => {
    const raw = s.slice(st, en).trim();
    if (!raw) return raw;
    return canonicalizeExpression(raw);
  });
  if (fnName === "$OMC$inStreamDiv" && canonArgs.length === 2) {
    return canonArgs[0]!;
  }
  if (fnName === "Modelica.Units.Conversions.to_unit1" && canonArgs.length === 1) {
    return canonArgs[0]!;
  }
  if (fnName.endsWith(".world.gravityAcceleration")) {
    return `world.gravityAcceleration(${canonArgs.join(", ")})`;
  }
  if (fnName.startsWith("Modelica.Math.")) {
    const shortMath = fnName.slice("Modelica.Math.".length);
    if (/^(?:sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|exp|log|log10|sqrt|abs)$/.test(shortMath)) {
      return `${shortMath}(${canonArgs.join(", ")})`;
    }
  }
  if ((fnName === "max" || fnName === "min") && argSpans.length === 1) {
    const rawArg = s.slice(argSpans[0]![0], argSpans[0]![1]).trim();
    const unrolled = tryUnrollArrayComprehension(`{${rawArg}}`);
    if (unrolled && unrolled.startsWith("{") && unrolled.endsWith("}")) {
      const elems = splitTopLevelComma(unrolled.slice(1, -1));
      if (elems.length >= 2) {
        return `${fnName}(${elems.map((e) => canonicalizeExpression(e)).join(", ")})`;
      }
    }
  }
  if (fnName === "smooth" && canonArgs.length === 2 && canonArgs[0] === "0") {
    let body = canonArgs[1]!;
    // Unwrap redundant nested `smooth(0, X)` inside `smooth(0, ...)`
    for (;;) {
      const idx = body.search(/\bsmooth\s*\(\s*0\s*,/);
      if (idx < 0) break;
      const openParen = body.indexOf("(", idx);
      const comma = body.indexOf(",", openParen);
      if (openParen < 0 || comma < 0) break;
      let d = 1;
      let inQ = false;
      let qCh = "";
      let closeParen = -1;
      for (let j = openParen + 1; j < body.length; j++) {
        const c = body[j]!;
        if (inQ) {
          if (c === "\\" && j + 1 < body.length) {
            j++;
            continue;
          }
          if (c === qCh) inQ = false;
          continue;
        }
        if (c === '"' || c === "'") {
          inQ = true;
          qCh = c;
          continue;
        }
        if (c === "(" || c === "[" || c === "{") d++;
        else if (c === ")" || c === "]" || c === "}") {
          d--;
          if (d === 0) {
            closeParen = j;
            break;
          }
        }
      }
      if (closeParen < 0) break;
      const inner = body.slice(comma + 1, closeParen).trim();
      body = body.slice(0, idx) + inner + body.slice(closeParen + 1);
    }
    return `smooth(0, ${canonicalizeExpression(body)})`;
  }
  if (fnName === "abs" && canonArgs.length === 1) {
    const inner = canonArgs[0]!;
    if (!/\b(?:if|then|else|elseif|and|or|when|for|while)\b/.test(inner)) {
      const terms = parseAdditiveTerms(inner);
      if (terms.length >= 2 && terms[0]!.sign === -1) {
        const flipped = terms
          .map((t, idx) => {
            const sgn = (t.sign * -1) as 1 | -1;
            if (idx === 0) return sgn === -1 ? `-${t.expr}` : t.expr;
            return sgn === -1 ? `- ${t.expr}` : `+ ${t.expr}`;
          })
          .join(" ");
        return `abs(${flipped})`;
      }
    }
    return `abs(${inner})`;
  }
  return `${fnName}(${canonArgs.join(", ")})`;
}

/**
 * Normalizes an expression with respect to commutative operations.
 */
function canonicalizeExpression(expr: string, allowAdditive = true): string {
  let s = canonicalizeStringLiterals(normalizeReciprocalAndProducts(expr.trim()));
  // Remove unnecessary outer parentheses e.g. ((x)) -> (x)
  while (s.startsWith("(") && s.endsWith(")")) {
    // Check if matching pair
    let depth = 0;
    let ok = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") {
        depth--;
        if (depth === 0) {
          ok = false;
          break;
        }
      }
    }
    if (ok) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }

  // Unwrap `$OMC$inStreamDiv(expr, fallback)` anywhere in the expression
  if (s.includes("$OMC$inStreamDiv(")) {
    for (;;) {
      const idx = s.indexOf("$OMC$inStreamDiv(");
      if (idx < 0) break;
      const openParen = idx + "$OMC$inStreamDiv".length;
      let d = 0;
      let inQ = false;
      let inSQ = false;
      let commaIdx = -1;
      let closeIdx = -1;
      for (let i = openParen; i < s.length; i++) {
        const ch = s[i]!;
        if (!inSQ && ch === '"') {
          inQ = !inQ;
          continue;
        }
        if (!inQ && ch === "'") {
          inSQ = !inSQ;
          continue;
        }
        if (inQ || inSQ) continue;
        if (ch === "(" || ch === "[" || ch === "{") d++;
        else if (ch === ")" || ch === "]" || ch === "}") {
          d--;
          if (d === 0) {
            closeIdx = i;
            break;
          }
        } else if (ch === "," && d === 1 && commaIdx < 0) {
          commaIdx = i;
        }
      }
      if (commaIdx > openParen && closeIdx > commaIdx) {
        const firstArg = s.slice(openParen + 1, commaIdx).trim();
        s = s.slice(0, idx) + firstArg + s.slice(closeIdx + 1);
      } else {
        break;
      }
    }
  }

  // Fold literal array indexing `{e1, e2, ...}[k]` (including nested inside subscripts like `rhos[{1,2}[1]]`)
  if (s.includes("}[")) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < s.length; i++) {
        if (s[i] !== "{") continue;
        let depth = 0;
        let inQ = false;
        let inSQ = false;
        let closeIdx = -1;
        for (let j = i; j < s.length; j++) {
          const ch = s[j]!;
          if (!inSQ && ch === '"') {
            inQ = !inQ;
            continue;
          }
          if (!inQ && ch === "'") {
            inSQ = !inSQ;
            continue;
          }
          if (inQ || inSQ) continue;
          if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              closeIdx = j;
              break;
            }
          }
        }
        if (closeIdx > i && s[closeIdx + 1] === "[") {
          const m = s.slice(closeIdx + 1).match(/^\[(\d+)\]/);
          if (m) {
            const k = Number(m[1]);
            const elems = splitTopLevelComma(s.slice(i + 1, closeIdx));
            if (Number.isInteger(k) && k >= 1 && k <= elems.length) {
              const picked = elems[k - 1]!.trim();
              const needsParens = /[+\-*/]/.test(picked) && !(picked.startsWith("(") && picked.endsWith(")"));
              const repl = i > 0 && s[i - 1] === "[" ? picked : needsParens ? `(${picked})` : picked;
              s = s.slice(0, i) + repl + s.slice(closeIdx + 1 + m[0]!.length);
              changed = true;
              break;
            }
          }
        }
      }
    }
  }

  // Simplify indexed array comprehension expressions:
  // `(array(body for $i in a:b))[k]` -> `body[$i := a+k-1]`
  // `(array(body for $i in a:b) * scalar)[k]` -> `body[$i := a+k-1] * scalar`
  if (s.startsWith("(") && s.includes("array(") && /\[\d+\]$/.test(s)) {
    const m = s.match(/\[(\d+)\]$/);
    if (m) {
      const k = Number(m[1]);
      const base = s.slice(0, s.length - m[0]!.length).trim();
      if (base.startsWith("(") && base.endsWith(")")) {
        let d = 0;
        let wrapsBase = true;
        let inQ = false;
        let inSQ = false;
        for (let i = 0; i < base.length - 1; i++) {
          const ch = base[i]!;
          if (!inSQ && ch === '"') {
            inQ = !inQ;
            continue;
          }
          if (!inQ && ch === "'") {
            inSQ = !inSQ;
            continue;
          }
          if (inQ || inSQ) continue;
          if (ch === "(" || ch === "[" || ch === "{") d++;
          else if (ch === ")" || ch === "]" || ch === "}") {
            d--;
            if (d === 0) {
              wrapsBase = false;
              break;
            }
          }
        }
        if (wrapsBase) {
          const inner = base.slice(1, -1).trim();
          // Find top-level `*` separating `array(...)` and scalar factor (if any)
          let mulIdx = -1;
          let md = 0;
          inQ = false;
          inSQ = false;
          for (let i = 0; i < inner.length; i++) {
            const ch = inner[i]!;
            if (!inSQ && ch === '"') {
              inQ = !inQ;
              continue;
            }
            if (!inQ && ch === "'") {
              inSQ = !inSQ;
              continue;
            }
            if (inQ || inSQ) continue;
            if (ch === "(" || ch === "[" || ch === "{") md++;
            else if (ch === ")" || ch === "]" || ch === "}") md--;
            else if (md === 0 && ch === "*") {
              mulIdx = i;
              break;
            }
          }
          const arrPart = mulIdx > 0 ? inner.slice(0, mulIdx).trim() : inner;
          const scalarPart = mulIdx > 0 ? inner.slice(mulIdx + 1).trim() : null;
          if (arrPart.startsWith("array(") && arrPart.endsWith(")")) {
            const unrolled = tryUnrollArrayComprehension(arrPart.slice("array(".length, -1).trim());
            if (unrolled && unrolled.startsWith("{") && unrolled.endsWith("}")) {
              const elems = splitTopLevelComma(unrolled.slice(1, -1));
              if (Number.isInteger(k) && k >= 1 && k <= elems.length) {
                const picked = elems[k - 1]!.trim();
                return canonicalizeExpression(scalarPart ? `(${picked}) * (${scalarPart})` : picked);
              }
            }
          }
        }
      }
    }
  }

  // Recursively canonicalize brace array constructors `{e1, e2, ...}`
  if (s.startsWith("{") && s.endsWith("}")) {
    let depth = 0;
    let wrapsAll = true;
    let inQ = false;
    let inSQ = false;
    for (let i = 0; i < s.length - 1; i++) {
      const ch = s[i]!;
      if (!inSQ && ch === '"') {
        inQ = !inQ;
        continue;
      }
      if (!inQ && ch === "'") {
        inSQ = !inSQ;
        continue;
      }
      if (inQ || inSQ) continue;
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (wrapsAll) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return "{}";
      const elems = splitTopLevelComma(inner);
      return `{${elems.map((e) => canonicalizeExpression(e)).join(",")}}`;
    }
  }

  // Recursively canonicalize branches of top-level `if ... then ... else ...`
  if (/^if\b/.test(s)) {
    return canonicalizeIfExpression(s);
  }

  // Recursively canonicalize arguments of single function calls (e.g. `integer(floor(u + 0.5))`, `smooth(0, if ...)`, `-semiLinear(...)`)
  if (/^-?[$a-zA-Z_](?:[$a-zA-Z0-9_.]|'[^']*')*\(/.test(s) && s.endsWith(")")) {
    const callCanon = canonicalizeCallExpression(s);
    if (callCanon !== s) return callCanon;
  }

  // Recursively canonicalize base and exponent of a standalone power expression `base ^ exp`
  if (s.includes("^")) {
    let d = 0;
    let inQ = false;
    let inSQ = false;
    let caretIdx = -1;
    let hasOtherTopOp = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (!inSQ && ch === '"') {
        inQ = !inQ;
        continue;
      }
      if (!inQ && ch === "'") {
        inSQ = !inSQ;
        continue;
      }
      if (inQ || inSQ) continue;
      if (ch === "(" || ch === "[" || ch === "{") d++;
      else if (ch === ")" || ch === "]" || ch === "}") d--;
      else if (d === 0) {
        if (ch === "^" && caretIdx === -1) {
          caretIdx = i;
        } else if (ch === "+" || ch === "*" || ch === "/" || ch === "<" || ch === ">" || ch === "=" || ch === ",") {
          hasOtherTopOp = true;
          break;
        } else if (ch === "-" && i > 0) {
          const prev = s.slice(0, i).trimEnd();
          const prevCh = prev[prev.length - 1];
          const isSciExp = /\d(?:\.\d*)?[eE]$/.test(prev);
          if (prevCh && prevCh !== "^" && !isSciExp) {
            hasOtherTopOp = true;
            break;
          }
        }
      }
    }
    if (caretIdx > 0 && !hasOtherTopOp) {
      const rawBase = s.slice(0, caretIdx).trim();
      const rawExp = s.slice(caretIdx + 1).trim();
      if (rawBase && rawExp) {
        const canonBase = canonicalizeExpression(rawBase);
        const canonExp = canonicalizeExpression(rawExp);
        const isAtom = (e: string) =>
          /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(e) ||
          /^[$a-zA-Z_][a-zA-Z0-9_.[\],$]*$/.test(e) ||
          (e.startsWith("(") && e.endsWith(")"));
        const wrappedBase = isAtom(canonBase) && !canonBase.startsWith("-") ? canonBase : `(${canonBase})`;
        const wrappedExp = isAtom(canonExp) && !canonExp.startsWith("-") ? canonExp : `(${canonExp})`;
        return `${wrappedBase} ^ ${wrappedExp}`;
      }
    }
  }

  // Normalize redundant parens around negated identifier or number on the left of `*`: `(-a.b) * c` -> `-a.b * c`, `(-1e-6) * c` -> `-1e-6 * c`
  s = s.replace(/\(\s*-\s*([0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?|[a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*\)\s*\*/g, "-$1 *");
  // Fold simple integer addition/subtraction in array subscripts (e.g. `[1+1]` -> `[2]`, `[2-1]` -> `[1]`)
  // and canonicalize non-trivial subscript expressions (e.g. `[1 + x, 1]` <-> `[x + 1, 1]`).
  s = s.replace(
    /\[(\d+)\s*([+-])\s*(\d+)\]/g,
    (_, a: string, op: string, b: string) => `[${op === "+" ? Number(a) + Number(b) : Number(a) - Number(b)}]`,
  );
  s = s.replace(/\[([^\[\]]+)\]/g, (full, inner: string) => {
    if (!/[+\-*/]/.test(inner)) return full;
    const parts = splitTopLevelComma(inner);
    if (parts.length === 0) return full;
    return `[${parts.map((p) => canonicalizeExpression(p.trim())).join(", ")}]`;
  });
  // Normalize `-(num * ident)` -> `-num * ident`
  s = s.replace(/(?<![a-zA-Z0-9_.\]])-\(\s*(\d+(?:\.\d+)?)\s*\*\s*([a-zA-Z_][a-zA-Z0-9_.[\]]*)\s*\)/g, "-$1 * $2");

  // Normalize `x ^ 2` or `x ^ 2.0` (including array subscripts) to `x * x`
  s = s.replace(/\b([a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*\^\s*2(?:\.0+)?\b/g, "$1 * $1");

  // Canonicalize simple single relational comparisons (e.g. `Lzer > 1 * Lnom` vs `Lzer > Lnom * 1`)
  {
    let rd = 0;
    let rInQ = false;
    let rInSQ = false;
    let relIdx = -1;
    let relOp = "";
    let relCount = 0;
    let relTopText = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (!rInSQ && ch === '"') {
        rInQ = !rInQ;
        continue;
      }
      if (!rInQ && ch === "'") {
        rInSQ = !rInSQ;
        continue;
      }
      if (rInQ || rInSQ) continue;
      if (ch === "(" || ch === "[" || ch === "{") {
        rd++;
        relTopText += " ";
      } else if (ch === ")" || ch === "]" || ch === "}") {
        rd--;
        relTopText += " ";
      } else if (rd === 0) {
        const two = s.slice(i, i + 2);
        if (two === "<=" || two === ">=" || two === "==" || two === "<>") {
          relIdx = i;
          relOp = two;
          relCount++;
          i++;
          continue;
        }
        if ((ch === "<" || ch === ">") && s[i + 1] !== "=" && (ch !== "<" || s[i + 1] !== ">")) {
          relIdx = i;
          relOp = ch;
          relCount++;
          continue;
        }
        if (ch === "=" && (i === 0 || s[i - 1] !== ":") && s[i + 1] !== "=") {
          relCount = 2; // assignment equation '=', do not split here
          break;
        }
        relTopText += ch;
      }
    }
    if (relCount === 1 && relIdx > 0 && !/\b(?:if|then|else|elseif|and|or|when|for|while|not)\b/.test(relTopText)) {
      const cLhs = canonicalizeExpression(s.slice(0, relIdx).trim());
      const cRhs = canonicalizeExpression(s.slice(relIdx + relOp.length).trim());
      return `${cLhs} ${relOp} ${cRhs}`;
    }
  }

  const hasTopLevelDelimiterOrKeyword = (expr: string): boolean => {
    let d = 0;
    let inQ = false;
    let inSQ = false;
    let topText = "";
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i]!;
      if (!inSQ && ch === '"') {
        inQ = !inQ;
        continue;
      }
      if (!inQ && ch === "'") {
        inSQ = !inSQ;
        continue;
      }
      if (inQ || inSQ) continue;
      if (ch === "(" || ch === "[" || ch === "{") {
        d++;
        topText += " ";
      } else if (ch === ")" || ch === "]" || ch === "}") {
        d--;
        topText += " ";
      } else if (d === 0) {
        if (ch === "<" || ch === ">" || ch === "=" || ch === "," || ch === ";" || ch === ":") {
          return true;
        }
        topText += ch;
      }
    }
    return /\b(?:if|then|else|elseif|and|or|when|for|while)\b/.test(topText);
  };

  const mulCanon = canonicalizeMultiplicativeChain(s);
  if (mulCanon !== s) {
    const mScalarLeft = mulCanon.match(/^([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]+\])?)\s*\*\s*(\{[\s\S]*\})$/);
    const mScalarRight = !mScalarLeft
      ? mulCanon.match(/^(\{[\s\S]*\})\s*\*\s*([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]+\])?)$/)
      : null;
    const mDivRight =
      !mScalarLeft && !mScalarRight
        ? mulCanon.match(/^(\{[\s\S]*\})\s*\/\s*([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]+\])?)$/)
        : null;
    if (mScalarLeft || mScalarRight || mDivRight) {
      const scalar = mScalarLeft ? mScalarLeft[1]! : mScalarRight ? mScalarRight[2]! : mDivRight![2]!;
      const arr = mScalarLeft ? mScalarLeft[2]! : mScalarRight ? mScalarRight[1]! : mDivRight![1]!;
      const elems = splitTopLevelComma(arr.slice(1, -1));
      if (elems.length > 0 && !elems.some((e) => e.trim().startsWith("{"))) {
        const op = mDivRight ? "/" : "*";
        return `{${elems.map((e) => canonicalizeExpression(mDivRight ? `(${e.trim()})${op}${scalar}` : `${scalar}${op}(${e.trim()})`)).join(",")}}`;
      }
    }
    return stripOuterParens(mulCanon);
  }
  if (allowAdditive && (s.includes("+") || s.includes("-")) && !hasTopLevelDelimiterOrKeyword(s) && !s.includes('"')) {
    const terms = parseAdditiveTerms(s);
    if (terms.length > 1) {
      // Combine identical signed terms (e.g. `Ta1 + Ta1` -> `2 * Ta1`) and fold multiple/zero numeric terms
      const ADD_NUM_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
      const counts = new Map<string, number>();
      const numTerms: SignedTerm[] = [];
      for (const t of terms) {
        if (ADD_NUM_RE.test(t.expr)) {
          numTerms.push(t);
        } else {
          counts.set(t.expr, (counts.get(t.expr) ?? 0) + t.sign);
        }
      }
      const combined: SignedTerm[] = [];
      if (numTerms.length === 1 && Number(numTerms[0]!.expr) !== 0) {
        combined.push(numTerms[0]!);
      } else if (numTerms.length >= 1) {
        const sum = numTerms.reduce((acc, t) => acc + t.sign * Number(t.expr), 0);
        if (sum !== 0 && Number.isFinite(sum)) {
          const absVal = Math.abs(Number(sum.toPrecision(11)));
          if (absVal !== 0) {
            combined.push({ sign: sum < 0 ? -1 : 1, expr: String(absVal) });
          }
        }
      }
      for (const [tExpr, cnt] of counts.entries()) {
        if (cnt === 0) continue;
        const absCnt = Math.abs(cnt);
        const sign: 1 | -1 = cnt < 0 ? -1 : 1;
        combined.push({
          sign,
          expr: absCnt === 1 ? tExpr : canonicalizeExpression(`${absCnt} * ${tExpr}`, false),
        });
      }
      if (combined.length === 0) return "0";
      if (combined.length >= 2 && combined.every((t) => t.expr.startsWith("{") && t.expr.endsWith("}"))) {
        const parsedArrays = combined.map((t) => splitTopLevelComma(t.expr.slice(1, -1)));
        const len = parsedArrays[0]!.length;
        if (len > 0 && parsedArrays.every((arr) => arr.length === len && !arr.some((e) => e.trim().startsWith("{")))) {
          const outElems: string[] = [];
          for (let k = 0; k < len; k++) {
            const parts: string[] = [];
            for (let ti = 0; ti < combined.length; ti++) {
              const el = parsedArrays[ti]![k]!.trim();
              const sign = combined[ti]!.sign;
              if (ti === 0) parts.push(sign === -1 ? `-(${el})` : el);
              else parts.push(sign === -1 ? `- (${el})` : `+ (${el})`);
            }
            outElems.push(canonicalizeExpression(parts.join(" ")));
          }
          return `{${outElems.join(",")}}`;
        }
      }
      if (combined.length >= 2) {
        const halfInnerTerms: { sign: 1 | -1; expr: string }[] = [];
        const nonHalfTerms: SignedTerm[] = [];
        for (const t of combined) {
          const mMul = t.expr.match(/^0\.5\s*\*\s*([\s\S]+)$/);
          const mDiv = !mMul ? t.expr.match(/^([\s\S]+?)\s*\/\s*2$/) : null;
          if (mMul || mDiv) {
            const rawInner = (mMul ? mMul[1]! : mDiv![1]!).trim();
            // Flatten parenthesized additive sub-expressions inside `0.5 * (...)`
            const subTerms =
              rawInner.startsWith("(") && rawInner.endsWith(")")
                ? parseAdditiveTerms(rawInner.slice(1, -1).trim())
                : null;
            if (subTerms && subTerms.length > 1) {
              for (const st of subTerms) {
                halfInnerTerms.push({ sign: (t.sign * st.sign) as 1 | -1, expr: st.expr });
              }
            } else {
              halfInnerTerms.push({ sign: t.sign, expr: rawInner });
            }
          } else {
            nonHalfTerms.push(t);
          }
        }
        if (halfInnerTerms.length >= 2 && nonHalfTerms.length < combined.length - 1) {
          halfInnerTerms.sort((a, b) => a.expr.localeCompare(b.expr));
          const flipHalf = halfInnerTerms[0]!.sign === -1;
          const innerStr = halfInnerTerms
            .map((t, i) => {
              const s = flipHalf ? -t.sign : t.sign;
              return i === 0 ? (s === -1 ? `-${t.expr}` : t.expr) : s === -1 ? `- ${t.expr}` : `+ ${t.expr}`;
            })
            .join(" ");
          const groupedHalf = `0.5 * (${innerStr})`;
          if (nonHalfTerms.length === 0) {
            return flipHalf ? `-${groupedHalf}` : groupedHalf;
          }
          combined.length = 0;
          combined.push({ sign: flipHalf ? -1 : 1, expr: groupedHalf }, ...nonHalfTerms);
        }
      }
      combined.sort((a, b) => a.expr.localeCompare(b.expr));
      const parts: string[] = [];
      for (let i = 0; i < combined.length; i++) {
        const t = combined[i]!;
        if (i === 0) {
          parts.push(t.sign === -1 ? `-${t.expr}` : t.expr);
        } else {
          parts.push(t.sign === -1 ? `- ${t.expr}` : `+ ${t.expr}`);
        }
      }
      return parts.join(" ");
    }
  }
  return s;
}

/**
 * Strips an optional trailing Modelica equation description comment `"..."`
 * (e.g. `coil.V_m = coil.N * coil.i "Ampere's law"`) without touching string expressions
 * like `s = "foo"` or `"a" + "b"` or `assert(..., "msg")`.
 */
function stripTrailingEquationComment(s: string): string {
  const trimmed = s.trimEnd();
  if (!trimmed.endsWith('"')) return trimmed;
  // Walk backwards to find the matching opening quote of the trailing string literal
  let openIdx = -1;
  for (let i = trimmed.length - 2; i >= 0; i--) {
    if (trimmed[i] === '"') {
      // Count preceding backslashes to handle escaped quotes `\"`
      let bs = 0;
      for (let j = i - 1; j >= 0 && trimmed[j] === "\\"; j--) bs++;
      if (bs % 2 === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return trimmed;
  const before = trimmed.slice(0, openIdx).trimEnd();
  if (!before) return trimmed;
  const lastCh = before[before.length - 1]!;
  // Only strip if preceded by a completed expression token (identifier, number, `)`, `]`, `}`)
  // and NOT an operator (`+`, `=`, `(`, `,`) or keyword (`then`, `else`)
  if (/[a-zA-Z0-9_)\]}]/.test(lastCh) && !/\b(?:then|else|elseif|return)$/.test(before)) {
    return before;
  }
  return trimmed;
}

function roundHighPrecFloats(str: string): string {
  return str.replace(/\b\d+\.\d{12,}(?:[eE][+-]?\d+)?\b/g, (m) => {
    const n = Number(m);
    if (!Number.isFinite(n)) return m;
    return String(Number(n.toPrecision(11)));
  });
}

/**
 * Canonicalizes a single equation `LHS = RHS`.
 */
export function canonicalizeEquation(eqStr: string): string {
  let s = eqStr.trim();
  if (s.endsWith(";")) s = s.slice(0, -1).trim();
  s = stripTrailingEquationComment(s);

  // Find top-level '='
  let depth = 0;
  let eqIdx = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "=" && depth === 0) {
      // Check not == or <= or >=
      const prev = i > 0 ? s[i - 1] : "";
      const next = i + 1 < s.length ? s[i + 1] : "";
      if (prev !== "=" && prev !== "<" && prev !== ">" && prev !== "!" && next !== "=") {
        eqIdx = i;
        break;
      }
    }
  }

  if (eqIdx === -1) {
    return roundHighPrecFloats(canonicalizeExpression(s));
  }

  let lhs = s.slice(0, eqIdx).trim();
  let rhs = s.slice(eqIdx + 1).trim();

  // Distribute scalar * {e1, e2, ...} or {e1, e2, ...} * scalar into `{e1 * scalar, ...}`
  {
    const mScalarLeft = rhs.match(/^([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]+\])?)\s*\*\s*(\{[\s\S]*\})$/);
    const mScalarRight = !mScalarLeft
      ? rhs.match(/^(\{[\s\S]*\})\s*\*\s*([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]+\])?)$/)
      : null;
    if (mScalarLeft || mScalarRight) {
      const scalar = mScalarLeft ? mScalarLeft[1]! : mScalarRight![2]!;
      const arr = mScalarLeft ? mScalarLeft[2]! : mScalarRight![1]!;
      const elems = splitTopLevelComma(arr.slice(1, -1));
      if (elems.length > 0 && !elems.some((e) => e.trim().startsWith("{"))) {
        rhs = `{${elems.map((e) => `${scalar}*(${e.trim()})`).join(",")}}`;
      }
    }
  }

  // Normalize `(a, _, _) = fn(...)` <-> `a = fn(...)[1]` when a multi-output tuple has a single non-wildcard target
  if (lhs.startsWith("(") && lhs.endsWith(")") && /^[a-zA-Z0-9_.']+\([\s\S]*\)$/.test(rhs)) {
    const elems = splitTopLevelComma(lhs.slice(1, -1));
    if (elems.length > 1) {
      const activeIndices: number[] = [];
      for (let i = 0; i < elems.length; i++) {
        if (elems[i]!.trim() !== "_") activeIndices.push(i);
      }
      if (activeIndices.length === 1) {
        const idx = activeIndices[0]!;
        lhs = elems[idx]!.trim();
        rhs = `${rhs}[${idx + 1}]`;
      }
    }
  }

  // Handle flow sum equation with = 0.0 or = 0
  const isZeroRhs = rhs === "0.0" || rhs === "0" || rhs === "0.00" || rhs === "-0.0" || rhs === "-0";
  const isZeroLhs = lhs === "0.0" || lhs === "0" || lhs === "0.00" || lhs === "-0.0" || lhs === "-0";

  if (isZeroRhs || isZeroLhs) {
    const nonZeroSide = canonicalizeExpression(isZeroRhs ? lhs : rhs);
    const terms = parseAdditiveTerms(nonZeroSide);
    if (terms.length > 0) {
      // Sort terms by expression string, then enforce positive sign on the first term
      // (since `a - b = 0` and `b - a = 0` / `-a - b = 0` and `a + b = 0` are identical).
      terms.sort((a, b) => a.expr.localeCompare(b.expr));
      if (terms[0]!.sign === -1) {
        for (const t of terms) t.sign = (t.sign * -1) as 1 | -1;
      }

      // Rebuild normalized equation
      const parts: string[] = [];
      for (let i = 0; i < terms.length; i++) {
        const t = terms[i]!;
        if (i === 0) {
          parts.push(t.sign === -1 ? `-${t.expr}` : t.expr);
        } else {
          parts.push(t.sign === -1 ? `- ${t.expr}` : `+ ${t.expr}`);
        }
      }
      return roundHighPrecFloats(`${parts.join(" ")} = 0.0;`);
    }
  }

  // Canonicalize assignment equation: variable = expr
  lhs = canonicalizeExpression(lhs);
  rhs = canonicalizeExpression(rhs);
  if ((rhs.includes("+") || rhs.includes("-")) && !/\b(?:if|then|else|elseif|and|or|when|for|while)\b/.test(rhs)) {
    const rhsTerms = parseAdditiveTerms(rhs);
    if (rhsTerms.length > 1) {
      rhsTerms.sort((a, b) => a.expr.localeCompare(b.expr));
      const parts: string[] = [];
      for (let i = 0; i < rhsTerms.length; i++) {
        const t = rhsTerms[i]!;
        if (i === 0) {
          parts.push(t.sign === -1 ? `-${t.expr}` : t.expr);
        } else {
          parts.push(t.sign === -1 ? `- ${t.expr}` : `+ ${t.expr}`);
        }
      }
      rhs = parts.join(" ");
    }
  }

  // If both sides are simple expressions, enforce deterministic order (e.g. p1.v = p2.v vs p2.v = p1.v for connection voltage equality)
  const isSimpleLhs = /^[a-zA-Z0-9_.[\](),]+$/.test(lhs);
  const isSimpleRhs = /^[a-zA-Z0-9_.[\](),]+$/.test(rhs);
  if (isSimpleLhs && isSimpleRhs) {
    if (lhs > rhs) {
      const tmp = lhs;
      lhs = rhs;
      rhs = tmp;
    }
  }

  return roundHighPrecFloats(`${lhs} = ${rhs};`);
}

interface SignedTerm {
  sign: 1 | -1;
  expr: string;
}

/**
 * Splits an additive expression `a + b - (c + d) + (-e)` into signed terms.
 */
function parseAdditiveTerms(expr: string): SignedTerm[] {
  let s = expr
    .trim()
    .replace(/\s*"[^"]*"\s*$/, "")
    .trim();
  // Strip outer negation: -(a + b + ...) only when the opening `(` matches the final `)`
  let outerNeg = false;
  const negOpenIdx = s.startsWith("-(") ? 1 : s.startsWith("- (") ? 2 : -1;
  if (negOpenIdx > 0 && s.endsWith(")")) {
    let d = 0;
    let wrapsAll = true;
    for (let i = negOpenIdx; i < s.length - 1; i++) {
      if (s[i] === "(") d++;
      else if (s[i] === ")") {
        d--;
        if (d === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (wrapsAll && d === 1) {
      outerNeg = true;
      s = s.slice(negOpenIdx + 1, -1).trim();
    }
  }

  const terms: SignedTerm[] = [];
  let depth = 0;
  let inQuote = false;
  let quoteCh = "";
  let curTerm = "";
  let curSign: 1 | -1 = 1;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      curTerm += ch;
      if (ch === "\\" && i + 1 < s.length) {
        curTerm += s[++i];
        continue;
      }
      if (ch === quoteCh) inQuote = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = true;
      quoteCh = ch;
      curTerm += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;

    if (depth === 0 && (ch === "+" || ch === "-") && i > 0 && curTerm.trim().length > 0) {
      const prevTrim = curTerm.trimEnd();
      const prevCh = prevTrim[prevTrim.length - 1];
      const isSciExp = /\d(?:\.\d*)?[eE]$/.test(prevTrim);
      if (isSciExp || prevCh === "*" || prevCh === "/" || prevCh === "^") {
        curTerm += ch;
        continue;
      }
      const termInfo = cleanTerm(curTerm, curSign);
      if (termInfo.expr) {
        terms.push({ sign: termInfo.sign, expr: canonicalizeExpression(termInfo.expr, false) });
      }
      curSign = ch === "-" ? -1 : 1;
      curTerm = "";
    } else {
      if (i === 0 && ch === "-") {
        curSign = -1;
      } else if (i === 0 && ch === "+") {
        curSign = 1;
      } else {
        curTerm += ch;
      }
    }
  }

  const lastTermInfo = cleanTerm(curTerm, curSign);
  if (lastTermInfo.expr) {
    terms.push({ sign: lastTermInfo.sign, expr: canonicalizeExpression(lastTermInfo.expr, false) });
  }

  if (outerNeg) {
    for (const t of terms) {
      t.sign = (t.sign * -1) as 1 | -1;
    }
  }

  return terms;
}

function cleanTerm(term: string, currentSign: 1 | -1): { sign: 1 | -1; expr: string } {
  let t = term.trim();
  let sign = currentSign;
  let changed = true;
  while (changed) {
    changed = false;
    t = t.trim();
    if (t.startsWith("(") && t.endsWith(")")) {
      let depth = 0;
      let ok = true;
      for (let i = 0; i < t.length - 1; i++) {
        if (t[i] === "(") depth++;
        else if (t[i] === ")") {
          depth--;
          if (depth === 0) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        t = t.slice(1, -1).trim();
        changed = true;
        if (t.startsWith("-")) {
          sign = (sign * -1) as 1 | -1;
          t = t.slice(1).trim();
        }
      }
    }
  }
  if (t.startsWith("(-") && t.includes(")")) {
    const closeIdx = t.indexOf(")");
    const inner = t.slice(2, closeIdx).trim();
    const isSciNum = /^[0-9]+(?:\.[0-9]+)?[eE][+-]?[0-9]+$/.test(inner);
    if (isSciNum || (!inner.includes("(") && !inner.includes("+") && !inner.includes("-"))) {
      sign = (sign * -1) as 1 | -1;
      t = `${inner}${t.slice(closeIdx + 1)}`;
    }
  }
  return { sign, expr: t };
}

function normalizeVariableDeclaration(line: string): string {
  return normalizeReciprocalAndProducts(line.replace(/\s+/g, " "))
    .replace(/,\s*/g, ", ")
    .replace(/\s*\(start\s*=\s*([0-9.+-]+)\)\s*=\s*\1\b/g, " = $1")
    .replace(/\b(\d+(?:\.\d+)?)[eE]([+-]?\d+)\b/g, (m, mant, expStr) => {
      const exp = parseInt(expStr, 10);
      if (exp >= 0 && exp <= 8) {
        const val = Number(m);
        if (!isNaN(val) && Number.isFinite(val)) return String(val);
      }
      if (mant && mant.length >= 16) {
        const val = Number(m);
        if (!isNaN(val) && Number.isFinite(val)) return val.toExponential(13).replace(/e\+/g, "e");
      }
      return m;
    });
}

export interface DaeComparisonOptions {
  sortVariables?: boolean;
  sortEquations?: boolean;
}

/**
 * Parses flat Modelica text into structured classes.
 */
export function parseFlatModelica(text: string, options?: DaeComparisonOptions): ParsedClass[] {
  const sortVariables = options?.sortVariables ?? true;
  const sortEquations = options?.sortEquations ?? true;
  const classes: ParsedClass[] = [];
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("//"));

  let currentClass: ParsedClass | null = null;
  let currentSection: "vars" | "equations" | "initialEquations" | "algorithms" | "initialAlgorithms" = "vars";

  for (const line of lines) {
    const classMatch = line.match(
      /^(?:(?:pure|impure)\s+)?(class|model|record|function|package|type|block|connector)\s+([^\s";]+)/,
    );
    const beforeQuote = line.split('"')[0] ?? line;
    if (classMatch && !beforeQuote.includes("=")) {
      currentClass = {
        kind: classMatch[1] ?? "class",
        name: classMatch[2] ?? "",
        variables: [],
        equations: [],
        initialEquations: [],
        algorithms: [],
        initialAlgorithms: [],
      };
      classes.push(currentClass);
      currentSection = "vars";
      continue;
    }

    if (line.startsWith("end ") && line.endsWith(";")) {
      const endTarget = line.slice(4, -1).trim();
      if (
        currentClass &&
        (endTarget === currentClass.name ||
          endTarget === currentClass.name.split(".").pop() ||
          endTarget === currentClass.kind)
      ) {
        currentClass = null;
        continue;
      }
      if (endTarget === "when" || endTarget === "if" || endTarget === "for") {
        // Block closing within equation/algorithm section; do not reset currentClass
      } else if (!currentClass || endTarget !== "") {
        currentClass = null;
        continue;
      }
    }

    if (!currentClass) continue;

    if (line === "equation") {
      currentSection = "equations";
      continue;
    }
    if (line === "initial equation") {
      currentSection = "initialEquations";
      continue;
    }
    if (line === "algorithm") {
      currentSection = "algorithms";
      continue;
    }
    if (line === "initial algorithm") {
      currentSection = "initialAlgorithms";
      continue;
    }

    // Process line according to current section
    if (currentSection === "vars") {
      // Normalize variable declaration: collapse spaces, ensure semicolon
      const normVar = normalizeVariableDeclaration(line);
      currentClass.variables.push(normVar);
    } else if (currentSection === "equations") {
      const canonEq = canonicalizeEquation(line);
      currentClass.equations.push(canonEq);
    } else if (currentSection === "initialEquations") {
      const canonEq = canonicalizeEquation(line);
      currentClass.initialEquations.push(canonEq);
    } else if (currentSection === "algorithms") {
      const normLine = line.replace(/\s+/g, " ");
      if (normLine === "end if;" && currentClass.algorithms[currentClass.algorithms.length - 1] === "else") {
        currentClass.algorithms.pop();
      }
      currentClass.algorithms.push(normLine);
    } else if (currentSection === "initialAlgorithms") {
      const normLine = line.replace(/\s+/g, " ");
      if (
        normLine === "end if;" &&
        currentClass.initialAlgorithms[currentClass.initialAlgorithms.length - 1] === "else"
      ) {
        currentClass.initialAlgorithms.pop();
      }
      currentClass.initialAlgorithms.push(normLine);
    }
  }

  // Sort each section when order-independent comparison is enabled
  for (const c of classes) {
    if (sortVariables) {
      c.variables.sort();
    }
    c.equations = canonicalizeEqualityCliques(c.equations);
    if (sortEquations) {
      c.equations.sort();
    }
    c.initialEquations = canonicalizeEqualityCliques(c.initialEquations);
    if (sortEquations) {
      c.initialEquations.sort();
    }
  }

  return classes;
}

export function canonicalizeEqualityCliques(equations: string[]): string[] {
  const varEqRegex = /^([a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*=\s*([a-zA-Z_][a-zA-Z0-9_.[\],]*);?$/;
  interface Edge {
    u: string;
    v: string;
    eqIdx: number;
  }
  const edges: Edge[] = [];
  const edgeIndices = new Set<number>();

  for (let i = 0; i < equations.length; i++) {
    const eq = equations[i]!.trim();
    const m = eq.match(varEqRegex);
    if (m && m[1] && m[2]) {
      const u = m[1].trim();
      const v = m[2].trim();
      if (u !== "true" && u !== "false" && v !== "true" && v !== "false" && isNaN(Number(u)) && isNaN(Number(v))) {
        edges.push({ u, v, eqIdx: i });
        edgeIndices.add(i);
      }
    }
  }

  if (edges.length === 0) return equations;

  const adj = new Map<string, { neighbor: string; eqIdx: number }[]>();
  for (const e of edges) {
    if (!adj.has(e.u)) adj.set(e.u, []);
    if (!adj.has(e.v)) adj.set(e.v, []);
    adj.get(e.u)!.push({ neighbor: e.v, eqIdx: e.eqIdx });
    adj.get(e.v)!.push({ neighbor: e.u, eqIdx: e.eqIdx });
  }

  const visited = new Set<string>();
  const replacedEqIndices = new Set<number>();
  const newEquations: string[] = [];

  for (const node of adj.keys()) {
    if (visited.has(node)) continue;
    const compNodes: string[] = [];
    const compEqIndices = new Set<number>();
    const uniqueEdgeFirstIdx = new Map<string, number>();
    const queue = [node];
    visited.add(node);

    while (queue.length > 0) {
      const curr = queue.shift()!;
      compNodes.push(curr);
      for (const edge of adj.get(curr) || []) {
        compEqIndices.add(edge.eqIdx);
        const edgeKey = curr < edge.neighbor ? `${curr}\0${edge.neighbor}` : `${edge.neighbor}\0${curr}`;
        if (!uniqueEdgeFirstIdx.has(edgeKey)) {
          uniqueEdgeFirstIdx.set(edgeKey, edge.eqIdx);
        }
        if (!visited.has(edge.neighbor)) {
          visited.add(edge.neighbor);
          queue.push(edge.neighbor);
        }
      }
    }

    if (compNodes.length > 1 && uniqueEdgeFirstIdx.size === compNodes.length - 1) {
      for (const idx of uniqueEdgeFirstIdx.values()) {
        replacedEqIndices.add(idx);
      }
      compNodes.sort();
      const rep = compNodes[0]!;
      for (let i = 1; i < compNodes.length; i++) {
        const other = compNodes[i]!;
        newEquations.push(canonicalizeEquation(`${rep} = ${other};`));
      }
    }
  }

  const result: string[] = [];
  for (let i = 0; i < equations.length; i++) {
    if (!replacedEqIndices.has(i)) {
      result.push(equations[i]!);
    }
  }
  result.push(...newEquations);

  // Also canonicalize spanning-tree cliques of `assert(abs(a - b) <= 0, "Connected constants/parameters must be equal")`
  const assertEqRegex =
    /^assert\(\s*abs\(\s*([a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*-\s*([a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*\)\s*<=\s*0(?:\.0+)?\s*,\s*"Connected constants\/parameters must be equal"\s*\);?$/;
  const assertEdges: Edge[] = [];
  for (let i = 0; i < result.length; i++) {
    const m = result[i]!.trim().match(assertEqRegex);
    if (m && m[1] && m[2]) {
      assertEdges.push({ u: m[1].trim(), v: m[2].trim(), eqIdx: i });
    }
  }
  if (assertEdges.length === 0) return result;

  const assertAdj = new Map<string, { neighbor: string; eqIdx: number }[]>();
  for (const e of assertEdges) {
    if (!assertAdj.has(e.u)) assertAdj.set(e.u, []);
    if (!assertAdj.has(e.v)) assertAdj.set(e.v, []);
    assertAdj.get(e.u)!.push({ neighbor: e.v, eqIdx: e.eqIdx });
    assertAdj.get(e.v)!.push({ neighbor: e.u, eqIdx: e.eqIdx });
  }
  const assertVisited = new Set<string>();
  const assertReplaced = new Set<number>();
  const assertNew: string[] = [];
  for (const node of assertAdj.keys()) {
    if (assertVisited.has(node)) continue;
    const compNodes: string[] = [];
    const compEqIndices = new Set<number>();
    const queue = [node];
    assertVisited.add(node);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      compNodes.push(curr);
      for (const edge of assertAdj.get(curr) || []) {
        compEqIndices.add(edge.eqIdx);
        if (!assertVisited.has(edge.neighbor)) {
          assertVisited.add(edge.neighbor);
          queue.push(edge.neighbor);
        }
      }
    }
    if (compNodes.length > 1 && compEqIndices.size === compNodes.length - 1) {
      for (const idx of compEqIndices) assertReplaced.add(idx);
      compNodes.sort();
      const rep = compNodes[0]!;
      for (let i = 1; i < compNodes.length; i++) {
        assertNew.push(
          canonicalizeEquation(
            `assert(abs(${rep} - ${compNodes[i]!}) <= 0.0, "Connected constants/parameters must be equal");`,
          ),
        );
      }
    }
  }
  if (assertReplaced.size === 0) return result;
  const finalResult: string[] = [];
  for (let i = 0; i < result.length; i++) {
    if (!assertReplaced.has(i)) finalResult.push(result[i]!);
  }
  finalResult.push(...assertNew);
  return finalResult;
}

/**
 * Checks if two flat Modelica outputs are semantically equivalent.
 */
export function areDaeOutputsEquivalent(
  expectedStr: string,
  actualStr: string,
  options?: DaeComparisonOptions,
): boolean {
  const normExpected = expectedStr.trim();
  const normActual = actualStr.trim();

  // 1. Literal match (fast path)
  if (normExpected === normActual) return true;

  // 2. Both must contain class definitions
  if (!normExpected.includes("class ") && !normExpected.includes("model ") && !normExpected.includes("function ")) {
    return false;
  }
  if (!normActual.includes("class ") && !normActual.includes("model ") && !normActual.includes("function ")) {
    return false;
  }

  // 3. Parse both outputs
  const expectedClasses = parseFlatModelica(normExpected, options);
  const actualClasses = parseFlatModelica(normActual, options);

  if (expectedClasses.length === 0 || actualClasses.length === 0) return false;
  if (expectedClasses.length !== actualClasses.length) return false;

  // Compare each class
  for (const exp of expectedClasses) {
    const act = actualClasses.find((c) => c.name === exp.name);
    if (!act) return false;

    // Check variable count and entries
    if (exp.variables.length !== act.variables.length) return false;
    for (let j = 0; j < exp.variables.length; j++) {
      if (exp.variables[j] !== act.variables[j]) {
        // Allow minor float notation diffs like 100 vs 100.0
        const vExp = exp.variables[j]!.replace(/\.0+(\b|\D)/g, "$1").replace(/,\s*/g, ", ");
        const vAct = act.variables[j]!.replace(/\.0+(\b|\D)/g, "$1").replace(/,\s*/g, ", ");
        if (vExp !== vAct) return false;
      }
    }

    // Check equation count and canonicalized equations
    if (exp.equations.length !== act.equations.length) return false;
    for (let j = 0; j < exp.equations.length; j++) {
      if (exp.equations[j] !== act.equations[j]) {
        // Compare with normalized float literals
        const eqExp = exp.equations[j]!.replace(/\.0+(\b|\D)/g, "$1");
        const eqAct = act.equations[j]!.replace(/\.0+(\b|\D)/g, "$1");
        if (eqExp !== eqAct) return false;
      }
    }

    // Check initial equations
    if (exp.initialEquations.length !== act.initialEquations.length) return false;
    for (let j = 0; j < exp.initialEquations.length; j++) {
      if (exp.initialEquations[j] !== act.initialEquations[j]) return false;
    }

    // Check algorithms
    if (exp.algorithms.length !== act.algorithms.length) return false;
    for (let j = 0; j < exp.algorithms.length; j++) {
      if (!areAlgorithmsEquivalent(exp.algorithms[j]!, act.algorithms[j]!)) return false;
    }

    // Check initial algorithms
    if (exp.initialAlgorithms.length !== act.initialAlgorithms.length) return false;
    for (let j = 0; j < exp.initialAlgorithms.length; j++) {
      if (!areAlgorithmsEquivalent(exp.initialAlgorithms[j]!, act.initialAlgorithms[j]!)) return false;
    }
  }

  return true;
}

function splitTopLevelComma(str: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripOuterParens(str: string): string {
  let s = str.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let ok = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") {
        depth--;
        if (depth === 0) {
          ok = false;
          break;
        }
      }
    }
    if (ok) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return s;
}

function canonicalizeAdditiveSignExpression(expr: string): string {
  let s = canonicalizeExpression(expr.trim());
  s = stripOuterParens(s);
  // Rewrite -(a - b) -> b - a and (-a) * b + c * d into canonical signed additive terms
  s = s.replace(/^-\s*\(\s*([^()]+?)\s*-\s*([^()]+?)\s*\)$/, "$2 - $1");
  // Distribute + ((-a) * b - c * d - e * f) * S -> - a * b * S - c * d * S - e * f * S
  s = s.replace(
    /\+\s*\(\(\s*-\s*([^()]+?)\s*\)\s*\*\s*([^()+-]+?)\s*-\s*([^()+-]+?)\s*-\s*([^()+-]+?)\)\s*\*\s*(\([^()]+\))/g,
    "- $1 * $2 * $5 - $3 * $5 - $4 * $5",
  );
  // Distribute - (A + B + C) -> - A - B - C when A, B, C have balanced parens
  s = s.replace(/-\s*\(((?:[^()]|\([^()]*\))+)\)\s*$/, (_m, inner: string) => {
    const parts: string[] = [];
    let d = 0;
    let st = 0;
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === "(" || c === "[" || c === "{") d++;
      else if (c === ")" || c === "]" || c === "}") d--;
      else if (c === "+" && d === 0) {
        parts.push(inner.slice(st, i).trim());
        st = i + 1;
      }
    }
    parts.push(inner.slice(st).trim());
    if (parts.length > 1) {
      return parts.map((p) => `- ${p}`).join(" ");
    }
    return _m;
  });
  // Split top-level + and - into signed terms
  const terms: { sign: "+" | "-"; term: string }[] = [];
  let depth = 0;
  let start = 0;
  let currentSign: "+" | "-" = "+";
  const trimmed = s.trim();
  let idx = 0;
  if (trimmed.startsWith("-")) {
    currentSign = "-";
    idx = 1;
    start = 1;
  } else if (trimmed.startsWith("+")) {
    idx = 1;
    start = 1;
  }
  for (; idx < trimmed.length; idx++) {
    const ch = trimmed[idx];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if ((ch === "+" || ch === "-") && depth === 0) {
      const prev = trimmed.slice(0, idx).trimEnd();
      const prevCh = prev[prev.length - 1];
      if (prevCh && prevCh !== "*" && prevCh !== "/" && prevCh !== "^" && prevCh !== "e" && prevCh !== "E") {
        const raw = trimmed.slice(start, idx).trim();
        if (raw) terms.push({ sign: currentSign, term: raw });
        currentSign = ch;
        start = idx + 1;
      }
    }
  }
  const lastRaw = trimmed.slice(start).trim();
  if (lastRaw) terms.push({ sign: currentSign, term: lastRaw });
  if (terms.length === 0) return s;

  const normalizedTerms = terms.map(({ sign, term }) => {
    let t = stripOuterParens(term);
    let effectiveSign = sign;
    const negPrefix = t.match(/^-\s*(.+)$/) || t.match(/^\(-\s*([^()]+)\)\s*\*\s*(.+)$/);
    if (t.startsWith("(-") && t.includes(") * ")) {
      const m = t.match(/^\(-([^()]+)\)\s*\*\s*(.+)$/);
      if (m && m[1] && m[2]) {
        effectiveSign = effectiveSign === "+" ? "-" : "+";
        t = `${m[1].trim()} * ${m[2].trim()}`;
      }
    } else if (negPrefix && negPrefix[1] && !negPrefix[2]) {
      effectiveSign = effectiveSign === "+" ? "-" : "+";
      t = stripOuterParens(negPrefix[1].trim());
    }
    if (effectiveSign === "-") {
      const subMul = t.match(/^\(([^()]+?)\s*-\s*([^()]+?)\)\s*\*\s*(.+)$/);
      if (subMul && subMul[1] && subMul[2] && subMul[3]) {
        effectiveSign = "+";
        t = `(${subMul[2].trim()} - ${subMul[1].trim()}) * ${subMul[3].trim()}`;
      }
    }
    t = canonicalizeExpression(t);
    return `${effectiveSign}${t}`;
  });
  normalizedTerms.sort();
  return normalizedTerms.join(" ");
}

export function areAlgorithmsEquivalent(expAlgo: string, actAlgo: string): boolean {
  if (expAlgo === actAlgo) return true;
  const norm = (s: string) =>
    s
      .replace(/\.0+(\b|\D)/g, "$1")
      .replace(/\s+/g, " ")
      .replace(/sqrt\(sqrt\(([^()]+)\)\)/g, "($1) ^ 0.25")
      .replace(/(\b[a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*\^\s*2\b/g, "$1 * $1")
      .replace(/\(-([a-zA-Z_][a-zA-Z0-9_.[\],]*)\)\s*\*\s*2\b/g, "(-2) * $1")
      .replace(/(\b[a-zA-Z_][a-zA-Z0-9_.[\],]*)\s*\*\s*2\b/g, "2 * $1")
      .replace(/\+\s*\(-([^()]+)\)/g, "- $1")
      .replace(/-\s*\(-([^()]+)\)/g, "+ $1")
      .replace(/\(\s*0\s*-\s*([^()]+)\)/g, "(-($1))")
      .replace(
        /\(-([a-zA-Z_][a-zA-Z0-9_.[\],]*)\)\s*\*\s*([a-zA-Z_][a-zA-Z0-9_.[\],]*)/g,
        (_m, a: string, b: string) => (a < b ? `(-${a}) * ${b}` : `(-${b}) * ${a}`),
      )
      .trim();
  if (norm(expAlgo) === norm(actAlgo)) return true;

  const expCollapsed = norm(collapseArrayCtors(expAlgo));
  const actCollapsed = norm(collapseArrayCtors(actAlgo));
  if (expCollapsed === actCollapsed) return true;

  const areAtan2CallsEquivalent = (eCall: string, aCall: string): boolean => {
    const mE = eCall.trim().match(/^atan2\(([\s\S]+)\)$/);
    const mA = aCall.trim().match(/^atan2\(([\s\S]+)\)$/);
    if (!mE || !mA) return false;
    const expArgs = splitTopLevelComma(mE[1]!);
    const actArgs = splitTopLevelComma(mA[1]!);
    if (expArgs.length !== 2 || actArgs.length !== 2) return false;
    return (
      canonicalizeAdditiveSignExpression(expArgs[0]!) === canonicalizeAdditiveSignExpression(actArgs[0]!) &&
      canonicalizeAdditiveSignExpression(expArgs[1]!) === canonicalizeAdditiveSignExpression(actArgs[1]!)
    );
  };

  // Compare atan2(y, x) expressions structurally by canonicalizing each argument's signed additive & multiplicative terms
  const atan2Re = /^(.+?)\s*:=\s*(atan2\(.+\))\s*;?$/;
  const expAtan = expCollapsed.match(atan2Re);
  const actAtan = actCollapsed.match(atan2Re);
  if (expAtan && actAtan && expAtan[1]!.trim() === actAtan[1]!.trim()) {
    if (areAtan2CallsEquivalent(expAtan[2]!, actAtan[2]!)) {
      return true;
    }
  }

  const ctorAssignRe = /^(.+?)\s*:=\s*\{([\s\S]+)\}\s*;?$/;
  const expCtor = expCollapsed.match(ctorAssignRe);
  const actCtor = actCollapsed.match(ctorAssignRe);
  if (expCtor && actCtor && expCtor[1]!.trim() === actCtor[1]!.trim()) {
    const expElems = splitTopLevelComma(expCtor[2]!);
    const actElems = splitTopLevelComma(actCtor[2]!);
    if (
      expElems.length === actElems.length &&
      expElems.every((el, idx) => el === actElems[idx] || areAtan2CallsEquivalent(el, actElems[idx]!))
    ) {
      return true;
    }
  }

  // Handle elementwise scalarized vector expression vs vectorized algebraic expression in function algorithm:
  // e.g. `{ (-mue) * r[1] / (Math.length(r) * (r[1]^2 + ...)), ... }` vs `(-1) * mue / (...) * r / Math.length(r)`
  const expMatch = expCollapsed.match(/^([a-zA-Z0-9_.[\]]+)\s*:=\s*if\s+(.+?)\s+then\s+(.+?)\s+else\s+(.+);?$/);
  const actMatch = actCollapsed.match(/^([a-zA-Z0-9_.[\]]+)\s*:=\s*if\s+(.+?)\s+then\s+(.+?)\s+else\s+(.+);?$/);
  if (
    expMatch &&
    actMatch &&
    expMatch[1] === actMatch[1] &&
    expMatch[2] === actMatch[2] &&
    expMatch[4] === actMatch[4]
  ) {
    const expThen = expMatch[3]!.trim();
    const actThen = actMatch[3]!.trim();
    if (expThen === actThen) return true;
    const isCtorExp = expThen.startsWith("{") && expThen.endsWith("}");
    const isCtorAct = actThen.startsWith("{") && actThen.endsWith("}");
    if (isCtorExp !== isCtorAct) {
      const ctorSide = isCtorExp ? expThen : actThen;
      const vecSide = isCtorExp ? actThen : expThen;
      const elements = splitTopLevelComma(ctorSide.slice(1, -1));
      if (elements.length >= 2) {
        // Identify vector variable names that are indexed 1..N across the constructor elements
        const indexedVars = new Set<string>();
        const idxMatches = ctorSide.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_.]*)\[\d+\]/g);
        for (const m of idxMatches) {
          if (m[1]) indexedVars.add(m[1]);
        }
        let allComponentsMatch = indexedVars.size > 0;
        for (let i = 0; i < elements.length && allComponentsMatch; i++) {
          const idx1 = i + 1;
          let projectedVec = vecSide;
          for (const v of indexedVars) {
            // Project unindexed occurrences of `v` that are not function arguments like `length(v)`
            const vEsc = v.replace(/\./g, "\\.");
            projectedVec = projectedVec.replace(
              new RegExp(`\\b${vEsc}\\b(?!\\s*[\\[\\(])(?<!\\([\\s]*)(?!\\s*\\))`, "g"),
              `${v}[${idx1}]`,
            );
          }
          const canonElem = canonicalizeExpression(norm(elements[i]!)).replace(/\(-1\)\s*\*\s*/g, "-");
          const canonProj = canonicalizeExpression(norm(projectedVec)).replace(/\(-1\)\s*\*\s*/g, "-");
          if (canonElem !== canonProj) {
            allComponentsMatch = false;
          }
        }
        if (allComponentsMatch) return true;
      }
    }
  }

  return false;
}
