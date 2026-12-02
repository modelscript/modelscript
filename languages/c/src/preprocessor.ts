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

import { C_STD_LIB_HEADERS } from "./stdlib/c-std-lib-data.js";

export interface CFunctionMacro {
  params: string[];
  body: string;
  isVariadic?: boolean | undefined;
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
  staticFuncs?: Set<string> | undefined;
}

export interface CPreprocessOptions {
  /** Virtual workspace header/source files for resolving `#include "file.h"`. */
  files?: Record<string, string> | undefined;
  /** Logical filename for `__FILE__`. */
  filename?: string | undefined;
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

function escapeCStringLiteral(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function replaceIdentifierToken(text: string, ident: string, replacement: string): string {
  const re = new RegExp(`\\b${ident}\\b`, "g");
  let out = "";
  let i = 0;
  let plainStart = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      if (i > plainStart) {
        out += text.slice(plainStart, i).replace(re, () => replacement);
      }
      const q = ch;
      const strStart = i++;
      while (i < text.length) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < text.length) {
          i += 2;
        } else if (c === q) {
          i++;
          break;
        } else {
          i++;
        }
      }
      out += text.slice(strStart, i);
      plainStart = i;
      continue;
    }
    i++;
  }
  if (plainStart < text.length) {
    out += text.slice(plainStart).replace(re, () => replacement);
  }
  return out;
}

function joinAdjacentStringLiterals(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "'") {
      out += ch;
      i++;
      while (i < line.length) {
        const c = line[i]!;
        out += c;
        i++;
        if (c === "\\" && i < line.length) {
          out += line[i++]!;
        } else if (c === "'") {
          break;
        }
      }
      continue;
    }
    if (ch === '"') {
      let inner = "";
      i++;
      while (i < line.length) {
        const c = line[i]!;
        if (c === "\\" && i + 1 < line.length) {
          inner += c + line[i + 1]!;
          i += 2;
        } else if (c === '"') {
          i++;
          // Check if followed only by horizontal whitespace and another '"'
          let j = i;
          while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
          if (j < line.length && line[j] === '"') {
            i = j + 1;
            continue;
          }
          break;
        } else {
          inner += c;
          i++;
        }
      }
      out += `"${inner}"`;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function expandFunctionMacroBody(fMacro: CFunctionMacro, actuals: string[]): string {
  let body = fMacro.body;
  const vaArgsList = fMacro.isVariadic ? actuals.slice(fMacro.params.length) : [];
  const vaArgsStr = vaArgsList.join(", ");

  const lookupParamValue = (name: string): string | undefined => {
    if (name === "__VA_ARGS__" && fMacro.isVariadic) return vaArgsStr;
    const idx = fMacro.params.indexOf(name);
    if (idx >= 0) return actuals[idx] ?? "";
    return undefined;
  };

  // 1. GNU/C23 comma elision for `, ## __VA_ARGS__` when variadic args are empty
  if (fMacro.isVariadic && vaArgsList.length === 0) {
    body = body.replace(/,\s*##\s*__VA_ARGS__\b/g, "");
  }

  // 2. Token pasting `a ## b` (repeat to chain `a ## b ## c`)
  for (let pass = 0; pass < 8; pass++) {
    let pasted = false;
    body = body.replace(/([A-Za-z0-9_]+)\s*##\s*([A-Za-z0-9_]+)/g, (_m, lhs: string, rhs: string) => {
      pasted = true;
      const lVal = lookupParamValue(lhs) ?? lhs;
      const rVal = lookupParamValue(rhs) ?? rhs;
      return `${lVal.trim()}${rVal.trim()}`;
    });
    if (!pasted) break;
  }

  // 3. Stringification `#param` (avoid matching `##`)
  body = body.replace(/(^|[^#])#\s*([A-Za-z_][A-Za-z0-9_]*)/g, (m, prefix: string, paramName: string) => {
    const val = lookupParamValue(paramName);
    if (val === undefined) return m;
    return `${prefix}${escapeCStringLiteral(val.trim())}`;
  });

  // 4. Replace parameter tokens & `__VA_ARGS__` (avoid double substitution inside generated string literals)
  if (fMacro.isVariadic) {
    body = replaceIdentifierToken(body, "__VA_ARGS__", vaArgsStr);
  }
  for (let pi = 0; pi < fMacro.params.length; pi++) {
    const pName = fMacro.params[pi]!;
    const argVal = actuals[pi] ?? "";
    body = replaceIdentifierToken(body, pName, argVal);
  }
  return body;
}

function readPreprocessedMapLine(
  line: string,
  objectMacros: Map<string, string>,
  funcMacros: Map<string, CFunctionMacro>,
  hideSet: ReadonlySet<string>,
): string {
  let out = "";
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
      if (!isPrecededByDollar && !hideSet.has(ident)) {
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
              const actuals = rawArgsStr.trim().length === 0 ? [] : splitMacroArgs(rawArgsStr);
              const expanded = expandFunctionMacroBody(fMacro, actuals);
              const nextHide = new Set(hideSet);
              nextHide.add(ident);
              out += readPreprocessedMapLine(expanded, objectMacros, funcMacros, nextHide);
              i = p;
              continue;
            }
          }
        }
        const oVal = objectMacros.get(ident);
        if (oVal !== undefined) {
          const nextHide = new Set(hideSet);
          nextHide.add(ident);
          out += readPreprocessedMapLine(oVal, objectMacros, funcMacros, nextHide);
          i = end;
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
  return out;
}

function expandMacros(
  line: string,
  objectMacros: Map<string, string>,
  funcMacros: Map<string, CFunctionMacro>,
): string {
  if (objectMacros.size === 0 && funcMacros.size === 0) return line;
  return readPreprocessedMapLine(line, objectMacros, funcMacros, new Set());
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

const SIM_SKIP_OBJECT_MACROS = new Set<string>([
  "NULL",
  "bool",
  "true",
  "false",
  "alignas",
  "alignof",
  "noreturn",
  "static_assert",
]);

function seedStdHeaderDefinesForSim(
  headerName: string,
  defines: Map<string, string>,
  objectMacros: Map<string, string>,
  visited: Set<string>,
): void {
  if (visited.has(headerName)) return;
  const headerSource = C_STD_LIB_HEADERS[headerName];
  if (headerSource === undefined) return;
  visited.add(headerName);

  for (const rawLine of headerSource.split(/\r?\n/)) {
    const t = rawLine.trim();
    if (!t.startsWith("#")) continue;
    const incMatch = /^#\s*include\s*<([^>]+)>/.exec(t);
    if (incMatch) {
      seedStdHeaderDefinesForSim(incMatch[1]!.trim(), defines, objectMacros, visited);
      continue;
    }
    const defMatch = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(t);
    if (!defMatch) continue;
    const name = defMatch[1]!;
    const tail = defMatch[2] ?? "";
    if (name.startsWith("_MODELSCRIPT_") || tail.startsWith("(")) continue;
    const val = tail.trim();
    if (!defines.has(name)) {
      defines.set(name, val || "1");
    }
    if (val.length > 0 && !SIM_SKIP_OBJECT_MACROS.has(name) && !objectMacros.has(name)) {
      // Strip C integer/float literal suffixes like 4294967295U, 1000000L, 1.0F so JS/AST number parser reads cleanly
      const cleanedVal = val
        .replace(/\b([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?:ULL|LLU|UL|LU|LL|U|L|F)\b/gi, "$1")
        .replace(/\(1\.0\s*\/\s*0\.0\)/g, "INFINITY")
        .replace(/\(0\.0\s*\/\s*0\.0\)/g, "NAN");
      objectMacros.set(name, cleanedVal);
    }
  }
  if (headerName === "complex.h") {
    objectMacros.set("complex", "_Complex");
    objectMacros.set("_Complex_I", "__ms_complex_i()");
    objectMacros.set("I", "__ms_complex_i()");
  }
}

export function preprocessCSegment(
  source: string,
  params: Record<string, string | number> = {},
  options: CPreprocessOptions = {},
): PreprocessedC {
  const joinContinuations = (src: string): string[] => {
    const phys = src.split(/\r?\n/);
    const logical: string[] = [];
    let acc = "";
    for (const line of phys) {
      if (line.endsWith("\\")) {
        acc += line.slice(0, -1);
      } else {
        logical.push(acc + line);
        acc = "";
      }
    }
    if (acc.length > 0) logical.push(acc);
    return logical;
  };

  const outputLines: string[] = [];
  const referencedPorts = new Set<string>();
  const assignedPorts = new Set<string>();
  const includes: string[] = [];
  const defines = new Map<string, string>([
    ["__STDC__", "1"],
    ["__STDC_HOSTED__", "1"],
    ["__STDC_VERSION__", "201112L"],
  ]);
  const objectMacros = new Map<string, string>([
    ["__STDC__", "1"],
    ["__STDC_HOSTED__", "1"],
    ["__STDC_VERSION__", "201112L"],
    ["__DATE__", '"Dec  2 2026"'],
    ["__TIME__", '"12:00:00"'],
  ]);
  const funcMacros = new Map<string, CFunctionMacro>();
  const staticVars = new Set<string>();
  const staticFuncs = new Set<string>();

  const seedStdargMacros = () => {
    funcMacros.set("va_start", { params: ["ap", "last"], body: "__ms_va_start(ap)" });
    funcMacros.set("va_arg", { params: ["ap", "type"], body: "__ms_va_arg(ap, (type *)0)" });
    funcMacros.set("va_end", { params: ["ap"], body: "__ms_va_end(ap)" });
    funcMacros.set("va_copy", { params: ["dest", "src"], body: "(dest = src)" });
  };
  seedStdargMacros();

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

  const resolveVirtualFile = (name: string): string | undefined => {
    const files = options.files;
    if (!files) return undefined;
    if (Object.prototype.hasOwnProperty.call(files, name)) return files[name];
    const clean = name.replace(/^\.\//, "");
    if (Object.prototype.hasOwnProperty.call(files, clean)) return files[clean];
    const base = clean.split("/").pop() ?? clean;
    for (const [k, v] of Object.entries(files)) {
      if (k === base || k.endsWith(`/${base}`)) return v;
    }
    return undefined;
  };

  function processLines(rawLines: string[], includeStack: Set<string>, initialFile: string): void {
    let currentFile = initialFile;
    let lineOffset = 0;
    for (let rawIdx = 0; rawIdx < rawLines.length; rawIdx++) {
      const rawLine = rawLines[rawIdx]!;
      const logicalLine = rawIdx + 1 + lineOffset;
      const trimmed = rawLine.trim();

      // 1. Directives starting with #
      if (trimmed.startsWith("#")) {
        const parts = trimmed.slice(1).trim().split(/\s+/);
        const directive = parts[0]?.toLowerCase();
        const rest = parts.slice(1).join(" ");

        if (directive === "include") {
          let incTarget = rest.trim();
          if (!/^(?:"([^"]+)"|<([^>]+)>)/.test(incTarget)) {
            incTarget = expandMacros(incTarget, objectMacros, funcMacros).trim();
          }
          const incMatch = /^(?:"([^"]+)"|<([^>]+)>)/.exec(incTarget);
          if (incMatch) {
            const headerName = (incMatch[1] ?? incMatch[2])!;
            includes.push(headerName);
            if (incMatch[1]) {
              const localSrc = resolveVirtualFile(incMatch[1].trim());
              if (localSrc !== undefined && !includeStack.has(headerName)) {
                const nextStack = new Set(includeStack);
                nextStack.add(headerName);
                processLines(joinContinuations(localSrc), nextStack, incMatch[1].trim());
              }
            } else if (incMatch[2] && Object.prototype.hasOwnProperty.call(C_STD_LIB_HEADERS, incMatch[2].trim())) {
              const stdName = incMatch[2].trim();
              seedStdHeaderDefinesForSim(stdName, defines, objectMacros, new Set());
              if (stdName === "stdarg.h") {
                seedStdargMacros();
              } else if (stdName === "complex.h") {
                objectMacros.set("complex", "_Complex");
                objectMacros.set("_Complex_I", "__ms_complex_i()");
                objectMacros.set("I", "__ms_complex_i()");
              }
            }
          }
          continue;
        }

        if (directive === "error") {
          if (isCurrentBranchActive()) {
            throw new Error(`Preprocessor #error in ${currentFile}:${logicalLine}: ${rest}`);
          }
          continue;
        }

        if (directive === "line") {
          if (isCurrentBranchActive()) {
            const lm = /^([0-9]+)(?:\s+"([^"]+)")?/.exec(rest.trim());
            if (lm) {
              const targetLine = parseInt(lm[1]!, 10);
              lineOffset = targetLine - (rawIdx + 2);
              if (lm[2]) currentFile = lm[2];
            }
          }
          continue;
        }

        if (directive === "define") {
          const trimmedRest = rest.trim();
          const funcMatch = /^([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)\s*([\s\S]*)$/.exec(trimmedRest);
          if (funcMatch) {
            const macroName = funcMatch[1]!;
            const rawParams = funcMatch[2]!
              .split(",")
              .map((p) => p.trim())
              .filter(Boolean);
            const isVariadic = rawParams.length > 0 && rawParams[rawParams.length - 1] === "...";
            const macroParams = isVariadic ? rawParams.slice(0, -1) : rawParams;
            const macroBody = funcMatch[3]!.trim();
            funcMacros.set(macroName, { params: macroParams, body: macroBody, isVariadic });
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

      objectMacros.set("__LINE__", String(logicalLine));
      objectMacros.set("__FILE__", JSON.stringify(currentFile));
      let expandedLine = joinAdjacentStringLiterals(expandMacros(rawLine, objectMacros, funcMacros));
      if (expandedLine.includes("_Pragma")) {
        expandedLine = expandedLine.replace(/_Pragma\s*\(\s*"((?:\\.|[^"\\])*)"\s*\)/g, (_m, rawStr: string) => {
          const unesc = rawStr.replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
          if (unesc.toLowerCase().startsWith("state")) {
            parseStateAllocation(unesc, (r, i) => {
              numRealStates = Math.max(numRealStates, r);
              numIntStates = Math.max(numIntStates, i);
            });
          }
          return " ";
        });
      }
      // Track and strip leading `static` storage qualifier so the procedural C parser builds a normal decl node
      if (/^\s*static\s+/.test(expandedLine)) {
        const stripped = expandedLine.replace(/\bstatic\s+/, "");
        const fnHeaderMatch =
          /^\s*(?:(?:const|volatile|inline|unsigned|signed|long|short|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*[\s*]+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(
            stripped.split("=")[0] ?? stripped,
          );
        if (fnHeaderMatch) {
          staticFuncs.add(fnHeaderMatch[1]!);
        } else {
          for (const sName of extractDeclaredNamesFromDecl(stripped)) {
            staticVars.add(sName);
          }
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
  }

  processLines(joinContinuations(source), new Set(), options.filename ?? "<input>");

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
    staticFuncs,
  };
}

export function evaluateCondition(condExpr: string, defines: Map<string, string>): boolean {
  try {
    let replaced = condExpr
      .replace(/'((?:\\.|[^'\\])+)'/g, (_m, inner: string) => {
        if (inner === "\\0") return "0";
        if (inner === "\\n") return "10";
        if (inner === "\\t") return "9";
        if (inner === "\\r") return "13";
        if (inner === "\\\\") return "92";
        if (inner === "\\'") return "39";
        if (inner.startsWith("\\x")) return String(Number.parseInt(inner.slice(2), 16) || 0);
        if (inner.startsWith("\\") && inner.length > 1) return String(inner.charCodeAt(1));
        return String(inner.charCodeAt(0));
      })
      .replace(/\bdefined\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g, (_m, id: string) => (defines.has(id) ? "1" : "0"))
      .replace(/\bdefined\s+([A-Za-z_][A-Za-z0-9_]*)\b/g, (_m, id: string) => (defines.has(id) ? "1" : "0"));
    // Replace defined identifiers (repeating up to 4 times for nested macros in #if)
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (const [k, v] of defines.entries()) {
        const re = new RegExp(`\\b${k}\\b`, "g");
        const next = replaced.replace(re, () => v);
        if (next !== replaced) {
          replaced = next;
          changed = true;
        }
      }
      if (!changed) break;
    }
    // Strip integer suffixes (e.g. 201112L, 0U) and replace remaining undefined identifiers with 0
    replaced = replaced
      .replace(/\b([0-9]+)(?:ULL|LLU|UL|LU|LL|U|L)\b/gi, "$1")
      .replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, "0");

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
