// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * C Macro Preprocessor & Simulation Directive Evaluator.
 *
 * Handles:
 *  - Conditional compilation: #if, #elif, #else, #endif, #ifdef, #ifndef
 *  - State allocations: #pragma state real:M int:N or #STORAGE REAL:M INT:N
 *  - Port substitutions: $Port -> inputs/setOutput bindings
 *  - Include tracking: #include "..." / #include <...>
 */

export interface CFunctionMacro {
  params: string[];
  body: string;
}

export interface PreprocessedC {
  lines: string[];
  numRealStates: number;
  numIntStates: number;
  referencedPorts: Set<string>;
  assignedPorts: Set<string>;
  includes: string[];
  defines: Map<string, string>;
  funcMacros: Map<string, CFunctionMacro>;
  staticVars: Set<string>;
}

function splitMacroArgs(rawArgs: string): string[] {
  const args: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < rawArgs.length) {
        cur += rawArgs[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0 || args.length > 0) {
    args.push(cur.trim());
  }
  return args;
}

function expandMacroLineOnce(
  line: string,
  objectMacros: Map<string, string>,
  funcMacros: Map<string, CFunctionMacro>,
): { text: string; changed: boolean } {
  let out = "";
  let changed = false;
  let i = 0;
  let quote: string | null = null;

  while (i < line.length) {
    const ch = line[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < line.length) {
        out += line[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < line.length && /[A-Za-z0-9_]/.test(line[end]!)) end++;
      const ident = line.slice(i, end);
      const isPrecededByDollar = i > 0 && line[i - 1] === "$";
      if (!isPrecededByDollar) {
        const fMacro = funcMacros.get(ident);
        if (fMacro) {
          let wsEnd = end;
          while (wsEnd < line.length && /\s/.test(line[wsEnd]!)) wsEnd++;
          if (line[wsEnd] === "(") {
            let p = wsEnd + 1;
            let depth = 1;
            let innerQ: string | null = null;
            while (p < line.length && depth > 0) {
              const c = line[p]!;
              if (innerQ) {
                if (c === "\\" && p + 1 < line.length) p++;
                else if (c === innerQ) innerQ = null;
              } else if (c === '"' || c === "'") {
                innerQ = c;
              } else if (c === "(") {
                depth++;
              } else if (c === ")") {
                depth--;
              }
              p++;
            }
            if (depth === 0) {
              const rawArgsStr = line.slice(wsEnd + 1, p - 1);
              const actuals = splitMacroArgs(rawArgsStr);
              let expanded = fMacro.body;
              for (let pi = 0; pi < fMacro.params.length; pi++) {
                const pName = fMacro.params[pi]!;
                const argVal = actuals[pi] ?? "";
                expanded = expanded.replace(new RegExp(`\\b${pName}\\b`, "g"), () => argVal);
              }
              out += expanded;
              i = p;
              changed = true;
              continue;
            }
          }
        }
        const oVal = objectMacros.get(ident);
        if (oVal !== undefined) {
          out += oVal;
          i = end;
          changed = true;
          continue;
        }
      }
      out += ident;
      i = end;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, changed };
}

function expandMacros(
  line: string,
  objectMacros: Map<string, string>,
  funcMacros: Map<string, CFunctionMacro>,
): string {
  if (objectMacros.size === 0 && funcMacros.size === 0) return line;
  let cur = line;
  for (let pass = 0; pass < 8; pass++) {
    const res = expandMacroLineOnce(cur, objectMacros, funcMacros);
    cur = res.text;
    if (!res.changed) break;
  }
  return cur;
}

function extractDeclaredNamesFromDecl(strippedLine: string): string[] {
  const noComment = strippedLine
    .replace(/\/\/.*$/, "")
    .replace(/;[\s\S]*$/, "")
    .trim();
  const typeMatch =
    /^(?:(?:unsigned|signed|long|short|const|volatile)\s+)*(?:double|float|int|char|bool|void|size_t|uint8_t|uint16_t|uint32_t|int8_t|int16_t|int32_t)\b(?:\s*\*+)?\s+([\s\S]+)$/i.exec(
      noComment,
    );
  if (!typeMatch) return [];
  const names: string[] = [];
  let depth = 0;
  let cur = "";
  const rhs = typeMatch[1]!;
  for (let i = 0; i < rhs.length; i++) {
    const c = rhs[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      const m = /^\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(cur);
      if (m) names.push(m[1]!);
      cur = "";
      continue;
    }
    cur += c;
  }
  const last = /^\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(cur);
  if (last) names.push(last[1]!);
  return names;
}

export function preprocessCSegment(source: string, params: Record<string, string | number> = {}): PreprocessedC {
  const rawLines = source.split(/\r?\n/);
  const outputLines: string[] = [];
  const referencedPorts = new Set<string>();
  const assignedPorts = new Set<string>();
  const includes: string[] = [];
  const defines = new Map<string, string>();
  const objectMacros = new Map<string, string>();
  const funcMacros = new Map<string, CFunctionMacro>();
  const staticVars = new Set<string>();

  // Initialize defines from params
  for (const [k, v] of Object.entries(params)) {
    const cleaned = typeof v === "string" ? v.replace(/\s*\[[^\]]*\]\s*$/, "").trim() : String(v);
    defines.set(k, cleaned);
  }

  let numRealStates = 0;
  let numIntStates = 0;

  // Conditional compilation stack: { active: boolean, matched: boolean }
  const condStack: { active: boolean; matched: boolean }[] = [];

  function isCurrentBranchActive(): boolean {
    return condStack.every((c) => c.active);
  }

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();

    // 1. Directives starting with #
    if (trimmed.startsWith("#")) {
      const parts = trimmed.slice(1).trim().split(/\s+/);
      const directive = parts[0]?.toLowerCase();
      const rest = parts.slice(1).join(" ");

      if (directive === "include") {
        const incMatch = /^(?:"([^"]+)"|<([^>]+)>)/.exec(rest.trim());
        if (incMatch) includes.push((incMatch[1] ?? incMatch[2])!);
        continue;
      }

      if (directive === "define") {
        const trimmedRest = rest.trim();
        const funcMatch = /^([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)\s*([\s\S]*)$/.exec(trimmedRest);
        if (funcMatch) {
          const macroName = funcMatch[1]!;
          const macroParams = funcMatch[2]!
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean);
          const macroBody = funcMatch[3]!.trim();
          funcMacros.set(macroName, { params: macroParams, body: macroBody });
          defines.set(macroName, macroBody || "1");
          continue;
        }
        const spaceIdx = trimmedRest.search(/\s/);
        if (spaceIdx === -1) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedRest)) {
            defines.set(trimmedRest, "1");
            objectMacros.set(trimmedRest, "1");
          }
        } else {
          const name = trimmedRest.slice(0, spaceIdx);
          const val = trimmedRest.slice(spaceIdx).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            defines.set(name, val);
            objectMacros.set(name, val);
          }
        }
        continue;
      }

      if (directive === "undef") {
        const name = rest.trim();
        defines.delete(name);
        objectMacros.delete(name);
        funcMacros.delete(name);
        continue;
      }

      if (directive === "ifdef") {
        const name = rest.trim();
        const active = isCurrentBranchActive() && defines.has(name);
        condStack.push({ active, matched: active });
        continue;
      }

      if (directive === "ifndef") {
        const name = rest.trim();
        const active = isCurrentBranchActive() && !defines.has(name);
        condStack.push({ active, matched: active });
        continue;
      }

      if (directive === "if") {
        const condVal = evaluateCondition(rest, defines);
        const active = isCurrentBranchActive() && condVal;
        condStack.push({ active, matched: active });
        continue;
      }

      if (directive === "elif") {
        if (condStack.length > 0) {
          const top = condStack[condStack.length - 1]!;
          if (top.matched) {
            top.active = false;
          } else {
            const parentActive = condStack.slice(0, -1).every((c) => c.active);
            const condVal = evaluateCondition(rest, defines);
            top.active = parentActive && condVal;
            if (top.active) top.matched = true;
          }
        }
        continue;
      }

      if (directive === "else") {
        if (condStack.length > 0) {
          const top = condStack[condStack.length - 1]!;
          const parentActive = condStack.slice(0, -1).every((c) => c.active);
          top.active = parentActive && !top.matched;
          top.matched = true;
        }
        continue;
      }

      if (directive === "endif") {
        condStack.pop();
        continue;
      }

      // State allocation directives: #pragma state real:N int:M or #STORAGE REAL:N INTEGER:M
      if (directive === "pragma" && rest.toLowerCase().startsWith("state")) {
        parseStateAllocation(rest, (r, i) => {
          numRealStates = Math.max(numRealStates, r);
          numIntStates = Math.max(numIntStates, i);
        });
        continue;
      }
      if (directive === "storage") {
        parseStateAllocation(rest, (r, i) => {
          numRealStates = Math.max(numRealStates, r);
          numIntStates = Math.max(numIntStates, i);
        });
        continue;
      }

      continue;
    }

    if (!isCurrentBranchActive()) continue;

    let expandedLine = expandMacros(rawLine, objectMacros, funcMacros);
    // Track and strip leading `static` storage qualifier so the procedural C parser builds a normal decl node
    if (/^\s*static\s+/.test(expandedLine)) {
      const stripped = expandedLine.replace(/\bstatic\s+/, "");
      for (const sName of extractDeclaredNamesFromDecl(stripped)) {
        staticVars.add(sName);
      }
      expandedLine = stripped;
    }

    const expandedTrimmed = expandedLine.trim();
    // Scan for port references ($Port)
    const portMatches = expandedTrimmed.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g);
    for (const match of portMatches) {
      const portName = match[1]!;
      // Check if it appears on the LHS of assignment
      const assignIdx = expandedTrimmed.indexOf("=");
      if (assignIdx > 0 && expandedTrimmed.indexOf(match[0]) < assignIdx) {
        assignedPorts.add(portName);
      } else {
        referencedPorts.add(portName);
      }
    }

    outputLines.push(expandedLine);
  }

  return {
    lines: outputLines,
    numRealStates: Math.max(numRealStates, 1),
    numIntStates: Math.max(numIntStates, 1),
    referencedPorts,
    assignedPorts,
    includes,
    defines,
    funcMacros,
    staticVars,
  };
}

export function evaluateCondition(condExpr: string, defines: Map<string, string>): boolean {
  try {
    let replaced = condExpr;
    // Replace defined identifiers
    for (const [k, v] of defines.entries()) {
      const re = new RegExp(`\\b${k}\\b`, "g");
      replaced = replaced.replace(re, v);
    }
    // Replace remaining identifiers with 0
    replaced = replaced.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, "0");

    // Safe mathematical expression evaluation
    const sanitized = replaced.replace(/[^0-9+\-*/%<>=!&|^() ]/g, "");
    const tokens = tokenizeCCondition(sanitized);
    const parser = new CConditionParser(tokens);
    return Boolean(parser.parse());
  } catch {
    return false;
  }
}

function tokenizeCCondition(expr: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||", "<<", ">>"].includes(two)) {
      tokens.push(two);
      i += 2;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let num = "";
      while (i < expr.length && /[0-9.]/.test(expr[i]!)) {
        num += expr[i]!;
        i++;
      }
      tokens.push(num);
      continue;
    }
    tokens.push(ch);
    i++;
  }
  return tokens;
}

class CConditionParser {
  private pos = 0;
  constructor(private tokens: string[]) {}

  parse(): number {
    return this.parseLogicalOr();
  }

  private peek(): string | undefined {
    return this.tokens[this.pos];
  }

  private consume(): string {
    return this.tokens[this.pos++] ?? "";
  }

  private parseLogicalOr(): number {
    let left = this.parseLogicalAnd();
    while (this.peek() === "||") {
      this.consume();
      const right = this.parseLogicalAnd();
      left = left !== 0 || right !== 0 ? 1 : 0;
    }
    return left;
  }

  private parseLogicalAnd(): number {
    let left = this.parseBitwiseOr();
    while (this.peek() === "&&") {
      this.consume();
      const right = this.parseBitwiseOr();
      left = left !== 0 && right !== 0 ? 1 : 0;
    }
    return left;
  }

  private parseBitwiseOr(): number {
    let left = this.parseBitwiseXor();
    while (this.peek() === "|") {
      this.consume();
      left = left | this.parseBitwiseXor();
    }
    return left;
  }

  private parseBitwiseXor(): number {
    let left = this.parseBitwiseAnd();
    while (this.peek() === "^") {
      this.consume();
      left = left ^ this.parseBitwiseAnd();
    }
    return left;
  }

  private parseBitwiseAnd(): number {
    let left = this.parseEquality();
    while (this.peek() === "&") {
      this.consume();
      left = left & this.parseEquality();
    }
    return left;
  }

  private parseEquality(): number {
    let left = this.parseRelational();
    while (this.peek() === "==" || this.peek() === "!=") {
      const op = this.consume();
      const right = this.parseRelational();
      left = (op === "==" ? left === right : left !== right) ? 1 : 0;
    }
    return left;
  }

  private parseRelational(): number {
    let left = this.parseShift();
    while (["<", "<=", ">", ">="].includes(this.peek() ?? "")) {
      const op = this.consume();
      const right = this.parseShift();
      if (op === "<") left = left < right ? 1 : 0;
      else if (op === "<=") left = left <= right ? 1 : 0;
      else if (op === ">") left = left > right ? 1 : 0;
      else if (op === ">=") left = left >= right ? 1 : 0;
    }
    return left;
  }

  private parseShift(): number {
    let left = this.parseAdditive();
    while (this.peek() === "<<" || this.peek() === ">>") {
      const op = this.consume();
      const right = this.parseAdditive();
      left = op === "<<" ? left << right : left >> right;
    }
    return left;
  }

  private parseAdditive(): number {
    let left = this.parseMultiplicative();
    while (this.peek() === "+" || this.peek() === "-") {
      const op = this.consume();
      const right = this.parseMultiplicative();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  private parseMultiplicative(): number {
    let left = this.parseUnary();
    while (this.peek() === "*" || this.peek() === "/" || this.peek() === "%") {
      const op = this.consume();
      const right = this.parseUnary();
      if (op === "*") left = left * right;
      else if (op === "/") left = right !== 0 ? left / right : 0;
      else left = right !== 0 ? left % right : 0;
    }
    return left;
  }

  private parseUnary(): number {
    const tok = this.peek();
    if (tok === "!" || tok === "-" || tok === "+" || tok === "~") {
      this.consume();
      const val = this.parseUnary();
      if (tok === "!") return val === 0 ? 1 : 0;
      if (tok === "-") return -val;
      if (tok === "~") return ~val;
      return val;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): number {
    const tok = this.consume();
    if (tok === "(") {
      const val = this.parse();
      if (this.peek() === ")") this.consume();
      return val;
    }
    const n = Number(tok);
    return Number.isNaN(n) ? 0 : n;
  }
}

function parseStateAllocation(str: string, cb: (real: number, int: number) => void): void {
  let r = 0;
  let i = 0;
  const realMatch = /(?:REAL|real)\s*:\s*([0-9]+)/i.exec(str);
  if (realMatch) r = parseInt(realMatch[1]!, 10);
  const intMatch = /(?:INTEGER|INT|int)\s*:\s*([0-9]+)/i.exec(str);
  if (intMatch) i = parseInt(intMatch[1]!, 10);
  cb(r, i);
}
