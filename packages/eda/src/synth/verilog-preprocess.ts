// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * IEEE 1364 / SystemVerilog Front-End Preprocessor.
 *
 * Supports:
 * - `` `define NAME body `` and function-like `` `define NAME(a, b) body `` with `\` line continuations
 * - `` `undef NAME ``
 * - Nested `` `ifdef `` / `` `ifndef `` / `` `elsif `` / `` `else `` / `` `endif ``
 * - `` `include "file.vh" `` resolved via `options.includeFiles` (exact or basename) with recursion cap <= 16
 * - Comment/string boundary preservation (never expands macros inside `//`, `/* ... *\/`, or `"..."`)
 * - Macro expansion with recursion/cycle guard and `usedMacros` tracking
 * - Clean stripping of directive-only lines (`timescale`, `default_nettype`, `celldefine`, `endcelldefine`, `resetall`)
 */

export interface VerilogPreprocessOptions {
  defines?: Record<string, string> | undefined;
  includeFiles?: Record<string, string> | undefined;
  moduleName?: string | undefined;
}

export interface VerilogPreprocessDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  moduleName: string;
  line?: number;
}

export interface VerilogPreprocessResult {
  source: string;
  usedMacros: string[];
  includedFiles: string[];
  definedMacros: Record<string, string>;
  diagnostics: VerilogPreprocessDiagnostic[];
}

interface MacroDef {
  params?: string[] | undefined;
  body: string;
}

interface CondBranch {
  parentActive: boolean;
  anyTaken: boolean;
  active: boolean;
}

interface PreprocessState {
  macros: Map<string, MacroDef>;
  usedMacrosSet: Set<string>;
  usedMacros: string[];
  includedFiles: string[];
  diagnostics: VerilogPreprocessDiagnostic[];
  includeFiles: Readonly<Record<string, string>> | undefined;
  moduleName: string;
}

const MAX_INCLUDE_DEPTH = 16;
const MAX_MACRO_EXPANSION_DEPTH = 32;

const STRIPPED_DIRECTIVES = new Set<string>([
  "timescale",
  "default_nettype",
  "celldefine",
  "endcelldefine",
  "resetall",
  "unconnected_drive",
  "nounconnected_drive",
]);

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$";
}

function isHorizSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r";
}

function resolveInclude(
  incPath: string,
  includeFiles: Readonly<Record<string, string>> | undefined,
): { key: string; content: string } | undefined {
  if (!includeFiles) return undefined;
  if (Object.prototype.hasOwnProperty.call(includeFiles, incPath)) {
    return { key: incPath, content: includeFiles[incPath]! };
  }
  const normalized = incPath.replace(/^\.\//, "");
  if (Object.prototype.hasOwnProperty.call(includeFiles, normalized)) {
    return { key: normalized, content: includeFiles[normalized]! };
  }
  const baseName = incPath.split(/[/\\]/).pop() ?? incPath;
  if (Object.prototype.hasOwnProperty.call(includeFiles, baseName)) {
    return { key: baseName, content: includeFiles[baseName]! };
  }
  for (const [k, v] of Object.entries(includeFiles)) {
    const kBase = k.split(/[/\\]/).pop() ?? k;
    if (kBase === baseName) {
      return { key: k, content: v };
    }
  }
  return undefined;
}

/**
 * Strips `//` line comments and normalizes `\\\r?\n` line continuations in a macro body
 * while preserving `"..."` strings and `/* ... *\/` block comments.
 */
function cleanMacroBody(raw: string): string {
  let out = "";
  const n = raw.length;
  let i = 0;
  while (i < n) {
    const ch = raw[i]!;
    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const c = raw[i]!;
        out += c;
        if (c === "\\" && i + 1 < n) {
          i++;
          out += raw[i]!;
          i++;
          continue;
        }
        i++;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      // Skip line comment up to newline (keep newline if followed by another continued line)
      i += 2;
      while (i < n && raw[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (raw[i] === "*" && raw[i + 1] === "/") {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "\\" && raw[i + 1] === "\r" && raw[i + 2] === "\n") {
      out += " ";
      i += 3;
      continue;
    }
    if (ch === "\\" && raw[i + 1] === "\n") {
      out += " ";
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

function substituteMacroParams(body: string, paramNames: readonly string[], argValues: readonly string[]): string {
  const paramMap = new Map<string, string>();
  for (let idx = 0; idx < paramNames.length; idx++) {
    paramMap.set(paramNames[idx]!, (argValues[idx] ?? "").trim());
  }

  let out = "";
  const n = body.length;
  let i = 0;
  while (i < n) {
    const ch = body[i]!;
    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const c = body[i]!;
        out += c;
        if (c === "\\" && i + 1 < n) {
          i++;
          out += body[i]!;
          i++;
          continue;
        }
        i++;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === "/" && body[i + 1] === "/") {
      while (i < n && body[i] !== "\n") {
        out += body[i]!;
        i++;
      }
      continue;
    }
    if (ch === "/" && body[i + 1] === "*") {
      out += "/*";
      i += 2;
      while (i < n) {
        if (body[i] === "*" && body[i + 1] === "/") {
          out += "*/";
          i += 2;
          break;
        }
        out += body[i]!;
        i++;
      }
      continue;
    }
    // Verilog token-pasting `` `` `` inside macro body
    if (ch === "`" && body[i + 1] === "`") {
      i += 2;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentChar(body[i]!)) i++;
      const word = body.slice(start, i);
      const repl = paramMap.get(word);
      out += repl !== undefined ? repl : word;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function readBalancedMacroArgs(
  src: string,
  openParenIdx: number,
  lineRef: { line: number },
): { args: string[]; endIdx: number; newlines: number } {
  const n = src.length;
  let i = openParenIdx + 1;
  let depth = 1;
  let newlines = 0;
  const args: string[] = [];
  let cur = "";

  while (i < n && depth > 0) {
    const ch = src[i]!;
    if (ch === '"') {
      cur += ch;
      i++;
      while (i < n) {
        const c = src[i]!;
        cur += c;
        if (c === "\n") {
          lineRef.line++;
          newlines++;
        }
        if (c === "\\" && i + 1 < n) {
          i++;
          cur += src[i]!;
          if (src[i] === "\n") {
            lineRef.line++;
            newlines++;
          }
          i++;
          continue;
        }
        i++;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (src[i] === "*" && src[i + 1] === "/") {
          i += 2;
          break;
        }
        if (src[i] === "\n") {
          lineRef.line++;
          newlines++;
          cur += "\n";
        }
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0 && ch === ")") {
        args.push(cur);
        i++;
        break;
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === "," && depth === 1) {
      args.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "\n") {
      lineRef.line++;
      newlines++;
    }
    cur += ch;
    i++;
  }

  if (args.length === 1 && args[0]!.trim() === "" && depth === 0) {
    return { args: [], endIdx: i, newlines };
  }
  return { args, endIdx: i, newlines };
}

function expandMacrosInFragment(
  fragment: string,
  state: PreprocessState,
  expandingStack: Set<string>,
  expansionDepth: number,
): string {
  if (expansionDepth >= MAX_MACRO_EXPANSION_DEPTH || !fragment.includes("`")) {
    return fragment;
  }

  let out = "";
  const n = fragment.length;
  let i = 0;
  const dummyLine = { line: 1 };

  while (i < n) {
    const ch = fragment[i]!;
    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const c = fragment[i]!;
        out += c;
        if (c === "\\" && i + 1 < n) {
          i++;
          out += fragment[i]!;
          i++;
          continue;
        }
        i++;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === "/" && fragment[i + 1] === "/") {
      while (i < n && fragment[i] !== "\n") {
        out += fragment[i]!;
        i++;
      }
      continue;
    }
    if (ch === "/" && fragment[i + 1] === "*") {
      out += "/*";
      i += 2;
      while (i < n) {
        if (fragment[i] === "*" && fragment[i + 1] === "/") {
          out += "*/";
          i += 2;
          break;
        }
        out += fragment[i]!;
        i++;
      }
      continue;
    }
    if (ch === "`" && i + 1 < n && isIdentStart(fragment[i + 1]!)) {
      const nameStart = i + 1;
      let j = nameStart + 1;
      while (j < n && isIdentChar(fragment[j]!)) j++;
      const name = fragment.slice(nameStart, j);
      const def = state.macros.get(name);
      if (def && !expandingStack.has(name)) {
        if (!state.usedMacrosSet.has(name)) {
          state.usedMacrosSet.add(name);
          state.usedMacros.push(name);
        }
        let bodyText = def.body;
        let nextIdx = j;
        if (def.params !== undefined) {
          let k = j;
          while (k < n && isHorizSpace(fragment[k]!)) k++;
          if (k < n && fragment[k] === "(") {
            const parsedArgs = readBalancedMacroArgs(fragment, k, dummyLine);
            bodyText = substituteMacroParams(def.body, def.params, parsedArgs.args);
            nextIdx = parsedArgs.endIdx;
          }
        }
        expandingStack.add(name);
        out += expandMacrosInFragment(bodyText, state, expandingStack, expansionDepth + 1);
        expandingStack.delete(name);
        i = nextIdx;
        continue;
      }
      out += "`" + name;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function preprocessBuffer(source: string, state: PreprocessState, includeDepth: number): string {
  const n = source.length;
  let i = 0;
  const lineRef = { line: 1 };
  const condStack: CondBranch[] = [];
  let out = "";

  const isActive = (): boolean => (condStack.length === 0 ? true : condStack[condStack.length - 1]!.active);

  const consumeRestOfLogicalLine = (withContinuations: boolean): { raw: string; newlines: number } => {
    let raw = "";
    let newlines = 0;
    while (i < n) {
      const ch = source[i]!;
      if (withContinuations && ch === "\\" && source[i + 1] === "\r" && source[i + 2] === "\n") {
        raw += "\\\r\n";
        i += 3;
        lineRef.line++;
        newlines++;
        continue;
      }
      if (withContinuations && ch === "\\" && source[i + 1] === "\n") {
        raw += "\\\n";
        i += 2;
        lineRef.line++;
        newlines++;
        continue;
      }
      if (ch === "\n") {
        // Leave the '\n' or consume it? Consume single line terminator and report newline count
        i++;
        lineRef.line++;
        newlines++;
        break;
      }
      raw += ch;
      i++;
    }
    return { raw, newlines };
  };

  while (i < n) {
    const ch = source[i]!;

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      if (isActive()) {
        out += source.slice(start, i);
      }
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      const start = i;
      let commentNewlines = 0;
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") {
          lineRef.line++;
          commentNewlines++;
        }
        i++;
      }
      if (isActive()) {
        out += source.slice(start, i);
      } else if (commentNewlines > 0) {
        out += "\n".repeat(commentNewlines);
      }
      continue;
    }

    // String literal (preserve verbatim; do not expand macros inside strings)
    if (ch === '"') {
      const start = i;
      let strNewlines = 0;
      i++;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          if (source[i + 1] === "\n") {
            lineRef.line++;
            strNewlines++;
          }
          i += 2;
          continue;
        }
        if (c === "\n") {
          lineRef.line++;
          strNewlines++;
        }
        i++;
        if (c === '"') break;
      }
      if (isActive()) {
        out += source.slice(start, i);
      } else if (strNewlines > 0) {
        out += "\n".repeat(strNewlines);
      }
      continue;
    }

    // Escaped identifier (\ident<ws>)
    if (ch === "\\" && i + 1 < n && !isHorizSpace(source[i + 1]!) && source[i + 1] !== "\n") {
      const start = i;
      i++;
      while (i < n && !isHorizSpace(source[i]!) && source[i] !== "\n") i++;
      if (isActive()) {
        out += source.slice(start, i);
      }
      continue;
    }

    // Compiler directive or macro invocation
    if (ch === "`" && i + 1 < n && isIdentStart(source[i + 1]!)) {
      const dirLine = lineRef.line;
      const nameStart = i + 1;
      i = nameStart + 1;
      while (i < n && isIdentChar(source[i]!)) i++;
      const dirName = source.slice(nameStart, i);

      if (dirName === "ifdef" || dirName === "ifndef") {
        const { raw, newlines } = consumeRestOfLogicalLine(false);
        const macroName =
          raw
            .replace(/\/\/.*$/, "")
            .trim()
            .split(/\s+/)[0] ?? "";
        const parentActive = isActive();
        const isDef = state.macros.has(macroName);
        const condTrue = dirName === "ifdef" ? isDef : !isDef;
        const branchActive = parentActive && condTrue;
        condStack.push({
          parentActive,
          anyTaken: branchActive,
          active: branchActive,
        });
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      if (dirName === "elsif") {
        const { raw, newlines } = consumeRestOfLogicalLine(false);
        const macroName =
          raw
            .replace(/\/\/.*$/, "")
            .trim()
            .split(/\s+/)[0] ?? "";
        if (condStack.length > 0) {
          const top = condStack[condStack.length - 1]!;
          if (!top.parentActive || top.anyTaken) {
            top.active = false;
          } else {
            const condTrue = state.macros.has(macroName);
            top.active = condTrue;
            top.anyTaken = condTrue;
          }
        }
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      if (dirName === "else") {
        const { newlines } = consumeRestOfLogicalLine(false);
        if (condStack.length > 0) {
          const top = condStack[condStack.length - 1]!;
          top.active = top.parentActive && !top.anyTaken;
          top.anyTaken = true;
        }
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      if (dirName === "endif") {
        const { newlines } = consumeRestOfLogicalLine(false);
        if (condStack.length > 0) condStack.pop();
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      if (dirName === "define") {
        const { raw, newlines } = consumeRestOfLogicalLine(true);
        if (isActive()) {
          // Parse macro name, optional immediate '(p1, p2)', and body
          let p = 0;
          while (p < raw.length && isHorizSpace(raw[p]!)) p++;
          const mStart = p;
          while (p < raw.length && isIdentChar(raw[p]!)) p++;
          const macroName = raw.slice(mStart, p);
          if (macroName) {
            let params: string[] | undefined;
            if (p < raw.length && raw[p] === "(") {
              const closeIdx = raw.indexOf(")", p + 1);
              if (closeIdx !== -1) {
                const paramStr = raw.slice(p + 1, closeIdx);
                params = paramStr
                  .split(",")
                  .map((s) => s.trim())
                  .filter((s) => s.length > 0);
                p = closeIdx + 1;
              }
            }
            const body = cleanMacroBody(raw.slice(p));
            state.macros.set(macroName, { params, body });
          }
        }
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      if (dirName === "undef") {
        const { raw, newlines } = consumeRestOfLogicalLine(false);
        if (isActive()) {
          const macroName =
            raw
              .replace(/\/\/.*$/, "")
              .trim()
              .split(/\s+/)[0] ?? "";
          if (macroName) state.macros.delete(macroName);
        }
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      if (dirName === "include") {
        const { raw, newlines } = consumeRestOfLogicalLine(false);
        if (isActive()) {
          const match = /["<]([^">]+)[">]/.exec(raw);
          const incPath = match?.[1]?.trim() ?? "";
          if (includeDepth >= MAX_INCLUDE_DEPTH) {
            state.diagnostics.push({
              code: "SYNTH_INCLUDE_MISSING",
              severity: "warning",
              message: `Include recursion depth exceeded (>${MAX_INCLUDE_DEPTH}) for '${incPath || raw.trim()}'.`,
              moduleName: state.moduleName,
              line: dirLine,
            });
          } else {
            const resolved = incPath ? resolveInclude(incPath, state.includeFiles) : undefined;
            if (!resolved) {
              state.diagnostics.push({
                code: "SYNTH_INCLUDE_MISSING",
                severity: "warning",
                message: `Included file '${incPath || raw.trim()}' could not be resolved.`,
                moduleName: state.moduleName,
                line: dirLine,
              });
            } else {
              state.includedFiles.push(resolved.key);
              const includedOut = preprocessBuffer(resolved.content, state, includeDepth + 1);
              out += includedOut;
              if (includedOut.length > 0 && !includedOut.endsWith("\n")) {
                out += "\n";
              }
            }
          }
        }
        if (newlines > 0 && !out.endsWith("\n")) out += "\n".repeat(newlines);
        continue;
      }

      if (STRIPPED_DIRECTIVES.has(dirName)) {
        const { newlines } = consumeRestOfLogicalLine(true);
        if (newlines > 0) out += "\n".repeat(newlines);
        continue;
      }

      // Macro invocation
      const def = state.macros.get(dirName);
      if (!isActive()) {
        if (def?.params !== undefined) {
          let k = i;
          while (k < n && isHorizSpace(source[k]!)) k++;
          if (k < n && source[k] === "(") {
            const parsedArgs = readBalancedMacroArgs(source, k, lineRef);
            i = parsedArgs.endIdx;
            if (parsedArgs.newlines > 0) out += "\n".repeat(parsedArgs.newlines);
          }
        }
        continue;
      }

      if (def) {
        if (!state.usedMacrosSet.has(dirName)) {
          state.usedMacrosSet.add(dirName);
          state.usedMacros.push(dirName);
        }
        let bodyText = def.body;
        if (def.params !== undefined) {
          let k = i;
          while (k < n && isHorizSpace(source[k]!)) k++;
          if (k < n && source[k] === "(") {
            const parsedArgs = readBalancedMacroArgs(source, k, lineRef);
            bodyText = substituteMacroParams(def.body, def.params, parsedArgs.args);
            i = parsedArgs.endIdx;
          }
        }
        const expanding = new Set<string>([dirName]);
        out += expandMacrosInFragment(bodyText, state, expanding, 0);
        continue;
      }

      // Unrecognized directive/macro: keep verbatim when active
      out += "`" + dirName;
      continue;
    }

    if (ch === "\n") {
      lineRef.line++;
      out += "\n";
      i++;
      continue;
    }

    if (isActive()) {
      out += ch;
    }
    i++;
  }

  return out;
}

/**
 * Preprocesses Verilog / SystemVerilog source text (`define/`undef, `ifdef/`ifndef/`elsif/`else/`endif,
 * `include, and directive-only line stripping) while preserving comment/string boundaries and line numbers.
 */
export function preprocessVerilog(source: string, options?: VerilogPreprocessOptions): VerilogPreprocessResult {
  const macros = new Map<string, MacroDef>();
  if (options?.defines) {
    for (const [k, v] of Object.entries(options.defines)) {
      macros.set(k, { body: v });
    }
  }

  const state: PreprocessState = {
    macros,
    usedMacrosSet: new Set<string>(),
    usedMacros: [],
    includedFiles: [],
    diagnostics: [],
    includeFiles: options?.includeFiles,
    moduleName: options?.moduleName ?? "",
  };

  const preprocessed = preprocessBuffer(source, state, 0);

  const definedMacros: Record<string, string> = {};
  for (const [k, v] of state.macros) {
    definedMacros[k] = v.params !== undefined ? `(${v.params.join(", ")}) ${v.body}` : v.body;
  }

  return {
    source: preprocessed,
    usedMacros: state.usedMacros,
    includedFiles: state.includedFiles,
    definedMacros,
    diagnostics: state.diagnostics,
  };
}
