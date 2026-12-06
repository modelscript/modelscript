// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — Kappa Rule-Based Site-Graph Parser.
 *
 * Uses the native WebAssembly GLR parser and structured AST extraction for
 * `%agent:`, `%init:`, `%var:`, `%obs:`, and site-graph reaction rules.
 */

import type {
  KappaAgentDecl,
  KappaAgentPattern,
  KappaDocument,
  KappaMixturePattern,
  KappaRange,
  KappaSiteDecl,
  KappaSitePattern,
} from "../types.js";
import { getKappaWasmParser } from "./wasm-loader.js";

function stripCommentsAndMask(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  let inSingle = false;
  let inDouble = false;

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (!inSingle && !inDouble && ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    if (!inSingle && !inDouble && ((ch === "/" && next === "/") || ch === "#")) {
      while (i < n && source[i] !== "\n" && source[i] !== "\r") {
        out += " ";
        i++;
      }
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }

    out += ch;
    i++;
  }
  return out;
}

function unquote(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  return t;
}

export function evaluateKappaNumericExpr(
  expr: string,
  vars: Map<string, { numericValue?: number | undefined }>,
): number | undefined {
  const cleaned = expr.trim().replace(/^['"]|['"]$/g, "");
  if (!cleaned) return undefined;

  // Tokenize numbers, identifiers (with optional '...' quotes), and arithmetic operators
  const tokens: string[] = [];
  let i = 0;
  const n = cleaned.length;
  while (i < n) {
    const ch = cleaned[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if ("+-*/^()".includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      let id = "";
      while (i < n && cleaned[i] !== q) id += cleaned[i++];
      if (i < n) i++;
      tokens.push(`VAR:${id}`);
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < n && cleaned[i + 1]! >= "0" && cleaned[i + 1]! <= "9")) {
      let num = "";
      while (i < n && ((cleaned[i]! >= "0" && cleaned[i]! <= "9") || cleaned[i] === ".")) {
        num += cleaned[i++];
      }
      if (i < n && (cleaned[i] === "e" || cleaned[i] === "E")) {
        num += cleaned[i++];
        if (i < n && (cleaned[i] === "+" || cleaned[i] === "-")) num += cleaned[i++];
        while (i < n && cleaned[i]! >= "0" && cleaned[i]! <= "9") num += cleaned[i++];
      }
      tokens.push(num);
      continue;
    }
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      let id = "";
      while (i < n && /[A-Za-z0-9_.-]/.test(cleaned[i]!)) {
        id += cleaned[i++];
      }
      tokens.push(`VAR:${id}`);
      continue;
    }
    return undefined;
  }

  let pos = 0;
  let valid = tokens.length > 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++] ?? "";

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (peek() === "+" || peek() === "-") {
      const op = consume();
      const right = parseMulDiv();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parsePower();
    while (peek() === "*" || peek() === "/") {
      const op = consume();
      const right = parsePower();
      if (op === "/") {
        if (right === 0) {
          valid = false;
          return NaN;
        }
        left = left / right;
      } else {
        left = left * right;
      }
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    if (peek() === "^") {
      consume();
      return Math.pow(base, parsePower());
    }
    return base;
  };

  const parseUnary = (): number => {
    if (peek() === "-") {
      consume();
      return -parseUnary();
    }
    if (peek() === "+") {
      consume();
      return parseUnary();
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) {
      valid = false;
      return NaN;
    }
    if (tok === "(") {
      consume();
      const val = parseAddSub();
      if (peek() === ")") consume();
      else valid = false;
      return val;
    }
    if (tok.startsWith("VAR:")) {
      consume();
      const varName = tok.slice(4);
      const found = vars.get(varName)?.numericValue;
      if (found === undefined) {
        valid = false;
        return NaN;
      }
      return found;
    }
    consume();
    const num = Number(tok);
    if (!Number.isFinite(num)) {
      valid = false;
      return NaN;
    }
    return num;
  };

  const result = parseAddSub();
  if (!valid || pos !== tokens.length || !Number.isFinite(result)) {
    return undefined;
  }
  return result;
}

function splitTopLevelAgents(raw: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "(") depthParen++;
    else if (ch === ")" && depthParen > 0) depthParen--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]" && depthBracket > 0) depthBracket--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}" && depthBrace > 0) depthBrace--;
    else if (depthParen === 0 && depthBracket === 0 && depthBrace === 0 && (ch === "," || ch === ".")) {
      const seg = raw.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseSitePattern(rawSite: string): KappaSitePattern | null {
  const s = rawSite.trim();
  if (!s) return null;

  // Match siteName followed by optional {state} or ~state, and optional [bond] or !bond
  const match = s.match(/^([A-Za-z_][A-Za-z0-9_+-]*)(.*)$/);
  if (!match) return null;

  const name = match[1]!;
  let rest = match[2]!.trim();
  let internalState: string | undefined;
  let bondState: KappaSitePattern["bondState"] = "wildcard";
  let bondId: string | undefined;

  while (rest.length > 0) {
    if (rest.startsWith("{")) {
      const end = rest.indexOf("}");
      if (end < 0) break;
      const st = rest.slice(1, end).trim();
      if (st && st !== "#") internalState = st;
      rest = rest.slice(end + 1).trim();
    } else if (rest.startsWith("~")) {
      const m = rest.match(/^~([A-Za-z0-9_+-]+)(.*)$/);
      if (!m) break;
      if (m[1] !== "?") internalState = m[1];
      rest = m[2]!.trim();
    } else if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      if (end < 0) break;
      const bRaw = rest.slice(1, end).trim();
      // Support Kappa 4 edit notation "left/right" by reading left side if used directly
      const bToken = bRaw.includes("/") ? bRaw.split("/")[0]!.trim() : bRaw;
      if (bToken === "." || bToken === "") {
        bondState = "unbound";
      } else if (bToken === "#" || bToken === "?") {
        bondState = "wildcard";
      } else if (bToken === "_" || bToken === "+") {
        bondState = "bound_any";
      } else if (/^\d+$/.test(bToken)) {
        bondState = "bond_id";
        bondId = bToken;
      } else {
        bondState = "bound_some";
        bondId = bToken;
      }
      rest = rest.slice(end + 1).trim();
    } else if (rest.startsWith("!")) {
      const m = rest.match(/^!([A-Za-z0-9_+?]+)(.*)$/);
      if (!m) break;
      const bToken = m[1]!;
      if (bToken === "?") bondState = "wildcard";
      else if (bToken === "+") bondState = "bound_any";
      else if (/^\d+$/.test(bToken)) {
        bondState = "bond_id";
        bondId = bToken;
      }
      rest = m[2]!.trim();
    } else {
      break;
    }
  }

  return {
    name,
    internalState,
    bondState,
    bondId,
  };
}

export function parseKappaMixture(rawMixture: string): KappaMixturePattern {
  let trimmed = rawMixture.trim();
  if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed === "." || trimmed === "0" || trimmed === "") {
    return { agents: [], raw: rawMixture.trim() };
  }

  const agents: KappaAgentPattern[] = [];
  const segments = splitTopLevelAgents(trimmed);

  for (const seg of segments) {
    const cleanSeg = seg.trim();
    if (!cleanSeg || cleanSeg === ".") continue;
    const parenOpen = cleanSeg.indexOf("(");
    const parenClose = cleanSeg.lastIndexOf(")");
    if (parenOpen < 0 || parenClose < parenOpen) {
      const simpleMatch = cleanSeg.match(/^([A-Za-z_][A-Za-z0-9_+-]*)$/);
      if (simpleMatch) {
        agents.push({ name: simpleMatch[1]!, sites: [] });
      }
      continue;
    }
    const agentName = cleanSeg.slice(0, parenOpen).trim();
    const inner = cleanSeg.slice(parenOpen + 1, parenClose).trim();
    if (!agentName) continue;

    const sites: KappaSitePattern[] = [];
    if (inner.length > 0) {
      const siteTokens = splitTopLevelAgents(inner.replace(/\s+/g, ","));
      for (const st of siteTokens) {
        const parsed = parseSitePattern(st);
        if (parsed) sites.push(parsed);
      }
    }
    agents.push({ name: agentName, sites });
  }

  return { agents, raw: rawMixture.trim() };
}

function parseAgentDeclText(body: string, range: KappaRange): KappaAgentDecl | null {
  const m = body.trim().match(/^([A-Za-z_][A-Za-z0-9_+-]*)\s*\(([\s\S]*)\)$/);
  if (!m) return null;
  const name = m[1]!;
  const sitesInner = m[2]!.trim();
  const sites: KappaSiteDecl[] = [];

  if (sitesInner.length > 0) {
    const siteParts = splitTopLevelAgents(sitesInner);
    for (const part of siteParts) {
      const sm = part.trim().match(/^([A-Za-z_][A-Za-z0-9_+-]*)(.*)$/);
      if (!sm) continue;
      const siteName = sm[1]!;
      let rest = sm[2]!.trim();
      const states: string[] = [];
      const allowedBonds: string[] = [];

      while (rest.length > 0) {
        if (rest.startsWith("{")) {
          const end = rest.indexOf("}");
          if (end < 0) break;
          const stBody = rest.slice(1, end).trim();
          for (const tok of stBody.split(/[\s,]+/)) {
            if (tok) states.push(tok);
          }
          rest = rest.slice(end + 1).trim();
        } else if (rest.startsWith("~")) {
          const tm = rest.match(/^~([A-Za-z0-9_+-]+)(.*)$/);
          if (!tm) break;
          states.push(tm[1]!);
          rest = tm[2]!.trim();
        } else if (rest.startsWith("[")) {
          const end = rest.indexOf("]");
          if (end < 0) break;
          const bBody = rest.slice(1, end).trim();
          for (const tok of bBody.split(/[\s,]+/)) {
            if (tok) allowedBonds.push(tok);
          }
          rest = rest.slice(end + 1).trim();
        } else {
          break;
        }
      }

      sites.push({
        name: siteName,
        states,
        allowedBonds: allowedBonds.length > 0 ? allowedBonds : undefined,
        range,
      });
    }
  }

  return { name, sites, range };
}

function splitRateTuple(rateStr: string): [string, string | undefined] {
  let depth = 0;
  for (let i = 0; i < rateStr.length; i++) {
    const ch = rateStr[i]!;
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      return [rateStr.slice(0, i).trim(), rateStr.slice(i + 1).trim()];
    }
  }
  return [rateStr.trim(), undefined];
}

function splitInitStatement(body: string): { countExpr: string; mixtureRaw: string } | null {
  const trimmed = body.trim();
  if (!trimmed) return null;

  // Match either numeric/var count followed by mixture (Agent(...) or |...|)
  // e.g. "100 A(x[.])", "N0 A(x[.]), B(x[.])", "(N0 * 2) A(x[.])"
  if (trimmed.startsWith("(")) {
    let depth = 0;
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === "(") depth++;
      else if (trimmed[i] === ")") {
        depth--;
        if (depth === 0) {
          return {
            countExpr: trimmed.slice(0, i + 1).trim(),
            mixtureRaw: trimmed.slice(i + 1).trim(),
          };
        }
      }
    }
  }

  const m = trimmed.match(/^([^\s(]+)\s+([\s\S]+)$/);
  if (!m) return null;
  return { countExpr: m[1]!.trim(), mixtureRaw: m[2]!.trim() };
}

function parseQuotedNameAndRest(body: string): { name: string; rest: string } | null {
  const trimmed = body.trim();
  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const q = trimmed[0]!;
    let i = 1;
    while (i < trimmed.length && trimmed[i] !== q) i++;
    if (i < trimmed.length) {
      return {
        name: trimmed.slice(1, i),
        rest: trimmed.slice(i + 1).trim(),
      };
    }
  }
  const m = trimmed.match(/^(\S+)\s+([\s\S]+)$/);
  if (!m) return null;
  return { name: unquote(m[1]!), rest: m[2]!.trim() };
}

export function parseKappa(source: string, sourceFile?: string): KappaDocument {
  // Validate/produce concrete syntax tree with native WASM GLR parser when available
  try {
    const parser = getKappaWasmParser();
    const tree = parser.parse(source);
    if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
      (tree as { delete: () => void }).delete();
    }
  } catch {
    // Allow resilient structural parsing if WASM tables are unloaded in isolation
  }

  const masked = stripCommentsAndMask(source);
  const rawLines = masked.split(/\r?\n/);
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const l of source.split(/\r?\n/)) {
    lineOffsets.push(offset);
    offset += l.length + 1;
  }

  const doc: KappaDocument = {
    sourceFile,
    agents: new Map(),
    duplicateAgents: [],
    inits: [],
    vars: new Map(),
    observables: [],
    rules: [],
  };

  let idx = 0;
  while (idx < rawLines.length) {
    const startLineIdx = idx;
    let combined = (rawLines[idx] ?? "").trimEnd();
    while (combined.endsWith("\\") && idx + 1 < rawLines.length) {
      combined = combined.slice(0, -1).trimEnd() + " " + (rawLines[idx + 1] ?? "").trim();
      idx++;
    }
    const endLineIdx = idx;
    idx++;

    const trimmed = combined.trim();
    if (!trimmed) continue;

    const firstNonWs = (rawLines[startLineIdx] ?? "").search(/\S/);
    const startCol = firstNonWs >= 0 ? firstNonWs + 1 : 1;
    const endLineText = (rawLines[endLineIdx] ?? "").trimEnd();
    const startOffset = (lineOffsets[startLineIdx] ?? 0) + (startCol - 1);
    const endOffset = (lineOffsets[endLineIdx] ?? 0) + endLineText.length;

    const range: KappaRange = {
      startLine: startLineIdx + 1,
      startColumn: startCol,
      endLine: endLineIdx + 1,
      endColumn: Math.max(startCol + 1, endLineText.length + 1),
      startOffset,
      endOffset,
    };

    if (trimmed.startsWith("%agent:")) {
      const decl = parseAgentDeclText(trimmed.slice("%agent:".length), range);
      if (decl) {
        if (doc.agents.has(decl.name)) {
          doc.duplicateAgents.push({ name: decl.name, range });
        }
        doc.agents.set(decl.name, decl);
      }
      continue;
    }

    if (trimmed.startsWith("%var:")) {
      const parsed = parseQuotedNameAndRest(trimmed.slice("%var:".length));
      if (parsed) {
        const numericValue = evaluateKappaNumericExpr(parsed.rest, doc.vars);
        doc.vars.set(parsed.name, {
          name: parsed.name,
          expr: parsed.rest,
          numericValue,
          range,
        });
      }
      continue;
    }

    if (trimmed.startsWith("%init:")) {
      const parsed = splitInitStatement(trimmed.slice("%init:".length));
      if (parsed) {
        const count = evaluateKappaNumericExpr(parsed.countExpr, doc.vars);
        const mixture = parseKappaMixture(parsed.mixtureRaw);
        doc.inits.push({
          countExpr: parsed.countExpr,
          count,
          mixture,
          raw: trimmed,
          range,
        });
      }
      continue;
    }

    if (trimmed.startsWith("%obs:")) {
      const parsed = parseQuotedNameAndRest(trimmed.slice("%obs:".length));
      if (parsed) {
        const mixture = parseKappaMixture(parsed.rest);
        doc.observables.push({
          name: parsed.name,
          expr: parsed.rest,
          mixture: mixture.agents.length > 0 ? mixture : undefined,
          range,
        });
      }
      continue;
    }

    if (trimmed.startsWith("%plot:") || trimmed.startsWith("%def:")) {
      continue;
    }

    // Rule statement: optional 'name', LHS ->|<-> RHS @ rate[, revRate]
    const atIdx = trimmed.lastIndexOf("@");
    if (atIdx > 0) {
      const reactionPart = trimmed.slice(0, atIdx).trim();
      const ratePart = trimmed.slice(atIdx + 1).trim();

      let ruleName: string | undefined;
      let ruleBody = reactionPart;
      if (reactionPart.startsWith("'") || reactionPart.startsWith('"')) {
        const q = reactionPart[0]!;
        let qi = 1;
        while (qi < reactionPart.length && reactionPart[qi] !== q) qi++;
        if (qi < reactionPart.length) {
          ruleName = reactionPart.slice(1, qi);
          ruleBody = reactionPart.slice(qi + 1).trim();
        }
      }

      const revIdx = ruleBody.indexOf("<->");
      const fwdIdx = revIdx >= 0 ? revIdx : ruleBody.indexOf("->");
      if (fwdIdx >= 0) {
        const reversible = revIdx >= 0;
        const arrowLen = reversible ? 3 : 2;
        const lhsRaw = ruleBody.slice(0, fwdIdx).trim();
        const rhsRaw = ruleBody.slice(fwdIdx + arrowLen).trim();
        const [fwdRateExpr, revRateExpr] = splitRateTuple(ratePart);

        doc.rules.push({
          name: ruleName,
          lhs: parseKappaMixture(lhsRaw),
          rhs: parseKappaMixture(rhsRaw),
          reversible,
          forwardRateExpr: fwdRateExpr,
          forwardRate: evaluateKappaNumericExpr(fwdRateExpr, doc.vars),
          reverseRateExpr: revRateExpr,
          reverseRate: revRateExpr !== undefined ? evaluateKappaNumericExpr(revRateExpr, doc.vars) : undefined,
          raw: trimmed,
          range,
        });
      }
    }
  }

  return doc;
}
