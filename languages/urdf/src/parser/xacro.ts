// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/urdf — ROS Xacro (XML Macro) Expansion Preprocessor.
 *
 * Expands:
 *   - `<xacro:property name="..." value="..."/>` and `${expression}` math/trig substitutions
 *   - `<xacro:arg name="..." default="..."/>` and `$(arg name)` substitutions
 *   - `<xacro:if value="...">` and `<xacro:unless value="...">` conditional blocks
 *   - `<xacro:macro name="..." params="...">` macro definitions (with optional `param:=default`) and instantiations
 *   - `<xacro:include filename="..."/>` external file inclusion via optional `resolveInclude` callback
 */

import type { XmlDocument, XmlElement } from "@modelscript/dsl/xml";
import { parseUrdfXmlDocument } from "./wasm-loader.js";

export interface ExpandXacroOptions {
  /** Optional pre-parsed WASM CST tree for the root XML document. */
  cstTree?: { rootNode?: unknown } | null | undefined;
  /** Optional resolver for `<xacro:include filename="..."/>`. Returns XML source string for the filename. */
  resolveInclude?: ((filename: string) => string | undefined) | undefined;
  /** Optional override values for `<xacro:arg name="..." default="..."/>` and `$(arg name)`. */
  args?: Record<string, string | number> | Map<string, string | number> | undefined;
  /** Maximum nested `<xacro:include>` recursion depth (default: 16). */
  maxIncludeDepth?: number | undefined;
}

const MATH_FUNCTIONS: Readonly<Record<string, (...args: number[]) => number>> = {
  sin: (x = 0) => Math.sin(x),
  cos: (x = 0) => Math.cos(x),
  tan: (x = 0) => Math.tan(x),
  asin: (x = 0) => Math.asin(x),
  acos: (x = 0) => Math.acos(x),
  atan: (x = 0) => Math.atan(x),
  atan2: (y = 0, x = 0) => Math.atan2(y, x),
  sqrt: (x = 0) => Math.sqrt(x),
  abs: (x = 0) => Math.abs(x),
  pow: (x = 0, y = 0) => Math.pow(x, y),
  radians: (deg = 0) => (deg * Math.PI) / 180,
  degrees: (rad = 0) => (rad * 180) / Math.PI,
  min: (...xs: number[]) => (xs.length > 0 ? Math.min(...xs) : 0),
  max: (...xs: number[]) => (xs.length > 0 ? Math.max(...xs) : 0),
  floor: (x = 0) => Math.floor(x),
  ceil: (x = 0) => Math.ceil(x),
  round: (x = 0) => Math.round(x),
  exp: (x = 0) => Math.exp(x),
  log: (x = 1) => Math.log(x),
};

/**
 * Evaluates math & trigonometric expressions inside `${...}` in Xacro attributes.
 * Supports `+`, `-`, `*`, `/`, `%`, `**`, comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`),
 * parentheses, numbers (including scientific notation), `pi`, property lookups,
 * and functions: `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `sqrt`,
 * `abs`, `pow`, `radians`, `degrees`, `min`, `max`.
 */
export function evaluateXacroExpr(expr: string, properties: Map<string, number | string>): number {
  const src = expr.trim();
  if (!src) return 0;

  let pos = 0;

  function skipWhitespace(): void {
    while (pos < src.length && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\r" || src[pos] === "\n")) {
      pos++;
    }
  }

  function parseComparison(): number {
    let left = parseAddSub();
    skipWhitespace();
    while (pos < src.length) {
      if (src.startsWith("==", pos)) {
        pos += 2;
        const right = parseAddSub();
        left = Math.abs(left - right) <= 1e-12 ? 1 : 0;
      } else if (src.startsWith("!=", pos)) {
        pos += 2;
        const right = parseAddSub();
        left = Math.abs(left - right) > 1e-12 ? 1 : 0;
      } else if (src.startsWith("<=", pos)) {
        pos += 2;
        const right = parseAddSub();
        left = left <= right ? 1 : 0;
      } else if (src.startsWith(">=", pos)) {
        pos += 2;
        const right = parseAddSub();
        left = left >= right ? 1 : 0;
      } else if (src[pos] === "<") {
        pos += 1;
        const right = parseAddSub();
        left = left < right ? 1 : 0;
      } else if (src[pos] === ">") {
        pos += 1;
        const right = parseAddSub();
        left = left > right ? 1 : 0;
      } else {
        break;
      }
      skipWhitespace();
    }
    return left;
  }

  function parseAddSub(): number {
    let res = parseMulDiv();
    while (pos < src.length) {
      skipWhitespace();
      const ch = src[pos];
      if (ch === "+") {
        pos++;
        res += parseMulDiv();
      } else if (ch === "-") {
        pos++;
        res -= parseMulDiv();
      } else {
        break;
      }
    }
    return res;
  }

  function parseMulDiv(): number {
    let res = parsePower();
    while (pos < src.length) {
      skipWhitespace();
      if (src.startsWith("**", pos)) {
        break;
      }
      const ch = src[pos];
      if (ch === "*") {
        pos++;
        res *= parsePower();
      } else if (ch === "/") {
        pos++;
        const denom = parsePower();
        res = denom !== 0 ? res / denom : 0;
      } else if (ch === "%") {
        pos++;
        const denom = parsePower();
        res = denom !== 0 ? res % denom : 0;
      } else {
        break;
      }
    }
    return res;
  }

  function parsePower(): number {
    const base = parseUnary();
    skipWhitespace();
    if (src.startsWith("**", pos)) {
      pos += 2;
      const exp = parsePower();
      return Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary(): number {
    skipWhitespace();
    if (pos >= src.length) return 0;
    const ch = src[pos];
    if (ch === "+") {
      pos++;
      return parseUnary();
    }
    if (ch === "-") {
      pos++;
      return -parseUnary();
    }
    if (ch === "!") {
      pos++;
      return parseUnary() === 0 ? 1 : 0;
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    skipWhitespace();
    if (pos >= src.length) return 0;

    const ch = src[pos]!;
    if (ch === "(") {
      pos++;
      const res = parseComparison();
      skipWhitespace();
      if (src[pos] === ")") pos++;
      return res;
    }

    // Identifier: function call, constant, or property lookup
    if (/[A-Za-z_]/.test(ch)) {
      const start = pos;
      while (pos < src.length && /[A-Za-z0-9_]/.test(src[pos]!)) {
        pos++;
      }
      const ident = src.slice(start, pos);

      // Unary `not` keyword
      if (ident === "not") {
        return parseUnary() === 0 ? 1 : 0;
      }

      skipWhitespace();
      if (src[pos] === "(") {
        // Function call
        pos++; // skip '('
        const fnArgs: number[] = [];
        skipWhitespace();
        if (src[pos] !== ")") {
          while (pos < src.length) {
            fnArgs.push(parseComparison());
            skipWhitespace();
            if (src[pos] === ",") {
              pos++;
              continue;
            }
            break;
          }
        }
        if (src[pos] === ")") pos++;

        const fn = MATH_FUNCTIONS[ident] ?? MATH_FUNCTIONS[ident.toLowerCase()];
        if (fn) {
          const out = fn(...fnArgs);
          return Number.isFinite(out) ? out : 0;
        }
        return 0;
      }

      // Property lookup
      if (properties.has(ident)) {
        const raw = properties.get(ident);
        if (typeof raw === "number") return raw;
        if (typeof raw === "string") {
          const parsed = Number.parseFloat(raw);
          return Number.isNaN(parsed) ? 0 : parsed;
        }
      }
      if (ident === "pi" || ident === "PI") return Math.PI;
      if (ident === "e" || ident === "E") return Math.E;
      if (ident === "true" || ident === "True") return 1;
      if (ident === "false" || ident === "False") return 0;
      return 0;
    }

    // Number literal (supports decimals and signed scientific notation e.g. 1.5e-3)
    const numStart = pos;
    while (pos < src.length && ((src[pos]! >= "0" && src[pos]! <= "9") || src[pos] === ".")) {
      pos++;
    }
    if (pos > numStart && pos < src.length && (src[pos] === "e" || src[pos] === "E")) {
      const expStart = pos;
      pos++;
      if (pos < src.length && (src[pos] === "+" || src[pos] === "-")) {
        pos++;
      }
      const digitsStart = pos;
      while (pos < src.length && src[pos]! >= "0" && src[pos]! <= "9") {
        pos++;
      }
      if (pos === digitsStart) {
        // Not a valid exponent, rewind
        pos = expStart;
      }
    }

    const numStr = src.slice(numStart, pos);
    const val = Number.parseFloat(numStr);
    return Number.isNaN(val) ? 0 : val;
  }

  return parseComparison();
}

interface XacroMacroParam {
  name: string;
  defaultValue?: string | undefined;
}

interface XacroMacroDef {
  name: string;
  params: XacroMacroParam[];
  element: XmlElement;
}

function isExpandXacroOptions(val: unknown): val is ExpandXacroOptions {
  if (!val || typeof val !== "object") return false;
  return "resolveInclude" in val || "args" in val || "cstTree" in val || "maxIncludeDepth" in val;
}

function parseMacroParams(paramStr: string): XacroMacroParam[] {
  return paramStr
    .split(/\s+/)
    .map((p) => p.trim())
    .filter((p) => Boolean(p))
    .map((raw) => {
      const stripped = raw.startsWith("*") ? raw.slice(1) : raw;
      const defIdx = stripped.indexOf(":=");
      if (defIdx >= 0) {
        const name = stripped.slice(0, defIdx).trim();
        let defVal = stripped.slice(defIdx + 2).trim();
        if ((defVal.startsWith("'") && defVal.endsWith("'")) || (defVal.startsWith('"') && defVal.endsWith('"'))) {
          defVal = defVal.slice(1, -1);
        }
        return { name, defaultValue: defVal };
      }
      const eqIdx = stripped.indexOf("=");
      if (eqIdx >= 0) {
        const name = stripped.slice(0, eqIdx).trim();
        let defVal = stripped.slice(eqIdx + 1).trim();
        if ((defVal.startsWith("'") && defVal.endsWith("'")) || (defVal.startsWith('"') && defVal.endsWith('"'))) {
          defVal = defVal.slice(1, -1);
        }
        return { name, defaultValue: defVal };
      }
      return { name: stripped };
    });
}

function parseScalarValue(raw: string): number | string {
  const trimmed = raw.trim();
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number.parseFloat(trimmed);
    if (!Number.isNaN(num)) return num;
  }
  return raw;
}

function evaluateConditionTruthy(rawVal: string): boolean {
  const trimmed = rawVal.trim().toLowerCase();
  if (
    trimmed === "" ||
    trimmed === "false" ||
    trimmed === "0" ||
    trimmed === "0.0" ||
    trimmed === "no" ||
    trimmed === "none" ||
    trimmed === "null"
  ) {
    return false;
  }
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes") {
    return true;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return Number.parseFloat(trimmed) !== 0;
  }
  return true;
}

function tryEvalStringComparison(expr: string, props: Map<string, number | string>): string | undefined {
  const m = expr.match(/^(.+?)\s*(==|!=)\s*(.+)$/);
  if (!m) return undefined;
  const lhsRaw = m[1]!.trim();
  const op = m[2]!;
  const rhsRaw = m[3]!.trim();

  const isQuoted = (s: string) => (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'));
  if (!isQuoted(lhsRaw) && !isQuoted(rhsRaw)) {
    // Check if either side is a non-numeric string property
    const lhsProp = props.get(lhsRaw);
    const rhsProp = props.get(rhsRaw);
    if (typeof lhsProp !== "string" && typeof rhsProp !== "string") {
      return undefined;
    }
  }

  const resolveOperand = (s: string): string => {
    if (isQuoted(s)) return s.slice(1, -1);
    if (props.has(s)) return String(props.get(s));
    return s;
  };

  const lhs = resolveOperand(lhsRaw);
  const rhs = resolveOperand(rhsRaw);
  const equal = lhs === rhs;
  return (op === "==" ? equal : !equal) ? "true" : "false";
}

/**
 * Expands Xacro properties, arguments (`<xacro:arg>` / `$(arg ...)`),
 * conditionals (`<xacro:if>` / `<xacro:unless>`), macros (`<xacro:macro>`),
 * and includes (`<xacro:include>`) within an XML string, returning expanded URDF XML text.
 */
export function expandXacro(
  sourceXml: string,
  cstTreeOrOptions?: { rootNode?: unknown } | ExpandXacroOptions | null,
  extraOptions?: ExpandXacroOptions,
): string {
  let cstTree: { rootNode?: unknown } | null | undefined;
  let opts: ExpandXacroOptions = {};

  if (isExpandXacroOptions(cstTreeOrOptions)) {
    opts = { ...cstTreeOrOptions, ...extraOptions };
    cstTree = opts.cstTree;
  } else {
    cstTree = cstTreeOrOptions ?? extraOptions?.cstTree;
    if (extraOptions) opts = extraOptions;
  }

  // If no xacro namespace, tags, ${...} expressions, or $(...) substitutions, return original
  if (!sourceXml.includes("xacro:") && !sourceXml.includes("${") && !sourceXml.includes("$(")) {
    return sourceXml;
  }

  let doc: XmlDocument;
  try {
    doc = parseUrdfXmlDocument(sourceXml, cstTree);
  } catch {
    return sourceXml;
  }

  const root = doc.root;
  if (!root) return sourceXml;

  const properties = new Map<string, number | string>();
  const macros = new Map<string, XacroMacroDef>();
  const args = new Map<string, string>();
  const explicitArgs = new Set<string>();
  const maxIncludeDepth = opts.maxIncludeDepth ?? 16;

  // Seed externally provided args (override <xacro:arg default="..."/>)
  if (opts.args) {
    const entries = opts.args instanceof Map ? Array.from(opts.args.entries()) : Object.entries(opts.args);
    for (const [k, v] of entries) {
      args.set(k, String(v));
      explicitArgs.add(k);
    }
  }

  function getAttribute(el: XmlElement, name: string): string | undefined {
    const lower = name.toLowerCase();
    for (const a of el.attributes) {
      if (a.name.toLowerCase() === lower) {
        return a.value;
      }
    }
    return undefined;
  }

  function substituteArgs(text: string): string {
    if (!text.includes("$(")) return text;
    return text.replace(/\$\(\s*arg\s+([A-Za-z0-9_.:-]+)\s*\)/g, (_match, argName: string) => {
      return args.get(argName) ?? "";
    });
  }

  function substituteVars(text: string, props: Map<string, number | string>): string {
    let result = substituteArgs(text);

    // Replace ${...} (supports nested expressions by resolving innermost or sequential occurrences)
    let guard = 0;
    while (result.includes("${") && guard < 128) {
      guard++;
      const start = result.indexOf("${");
      const end = result.indexOf("}", start);
      if (end === -1) break;

      const inner = result.slice(start + 2, end).trim();
      let replacement = "";
      if (props.has(inner)) {
        replacement = String(props.get(inner));
      } else {
        const strCmp = tryEvalStringComparison(inner, props);
        if (strCmp !== undefined) {
          replacement = strCmp;
        } else {
          const num = evaluateXacroExpr(inner, props);
          replacement = String(num);
        }
      }

      result = result.slice(0, start) + replacement + result.slice(end + 1);
    }
    return result;
  }

  function registerArg(el: XmlElement, localProps: Map<string, number | string>): void {
    const name = getAttribute(el, "name");
    if (!name) return;
    if (explicitArgs.has(name)) return; // caller override wins over default
    const defVal = getAttribute(el, "default");
    if (defVal !== undefined) {
      args.set(name, substituteVars(defVal, localProps));
    } else if (!args.has(name)) {
      args.set(name, "");
    }
  }

  function registerProperty(el: XmlElement, localProps: Map<string, number | string>): void {
    const name = getAttribute(el, "name");
    const valStr = getAttribute(el, "value");
    if (name && valStr !== undefined) {
      const expanded = substituteVars(valStr, localProps);
      localProps.set(name, parseScalarValue(expanded));
    }
  }

  function registerMacro(el: XmlElement): void {
    const name = getAttribute(el, "name");
    const paramStr = getAttribute(el, "params") ?? "";
    if (name) {
      macros.set(name, { name, params: parseMacroParams(paramStr), element: el });
    }
  }

  // 1. Pre-pass: Collect top-level args, macros, and properties (so forward macro refs work)
  for (const child of root.children) {
    const tag = child.name.toLowerCase();
    if (tag === "xacro:arg") {
      registerArg(child, properties);
    } else if (tag === "xacro:macro") {
      registerMacro(child);
    }
  }
  for (const child of root.children) {
    const tag = child.name.toLowerCase();
    if (tag === "xacro:property") {
      registerProperty(child, properties);
    }
  }

  // 2. Pass: Expand elements, conditionals, includes, and macros in document order
  function serializeElement(el: XmlElement, localProps: Map<string, number | string>, includeDepth: number): string {
    const tag = el.name;
    const lowerTag = tag.toLowerCase();

    // Register & skip definition directives from the final output
    if (lowerTag === "xacro:arg") {
      registerArg(el, localProps);
      return "";
    }
    if (lowerTag === "xacro:property") {
      registerProperty(el, localProps);
      return "";
    }
    if (lowerTag === "xacro:macro") {
      registerMacro(el);
      return "";
    }

    // Conditional blocks: <xacro:if value="..."> and <xacro:unless value="...">
    if (lowerTag === "xacro:if" || lowerTag === "xacro:unless") {
      const rawCond = getAttribute(el, "value") ?? "";
      const evaluatedCond = substituteVars(rawCond, localProps);
      const condTruthy = evaluateConditionTruthy(evaluatedCond);
      const shouldInclude = lowerTag === "xacro:if" ? condTruthy : !condTruthy;
      if (!shouldInclude) return "";

      const out: string[] = [];
      for (const c of el.children) {
        const expanded = serializeElement(c, localProps, includeDepth);
        if (expanded) out.push(expanded);
      }
      return out.join("\n");
    }

    // External inclusion: <xacro:include filename="..."/>
    if (lowerTag === "xacro:include") {
      const rawFilename = getAttribute(el, "filename");
      if (!rawFilename || !opts.resolveInclude || includeDepth >= maxIncludeDepth) {
        return "";
      }
      const filename = substituteVars(rawFilename, localProps).trim();
      if (!filename) return "";
      const includedXml = opts.resolveInclude(filename);
      if (!includedXml) return "";

      let incDoc: XmlDocument;
      try {
        incDoc = parseUrdfXmlDocument(includedXml);
      } catch {
        return "";
      }
      const incRoot = incDoc.root;
      if (!incRoot) return "";

      const incRootTag = incRoot.name.toLowerCase();
      const elementsToProcess = incRootTag === "robot" || incRootTag === "xacro:robot" ? incRoot.children : [incRoot];

      // Pre-register args & macros from included root
      for (const child of elementsToProcess) {
        const cTag = child.name.toLowerCase();
        if (cTag === "xacro:arg") registerArg(child, localProps);
        else if (cTag === "xacro:macro") registerMacro(child);
      }

      const out: string[] = [];
      for (const child of elementsToProcess) {
        const expanded = serializeElement(child, localProps, includeDepth + 1);
        if (expanded) out.push(expanded);
      }
      return out.join("\n");
    }

    // Check if this element is an instantiation of a macro: <xacro:macro_name ... />
    let macroName = "";
    if (lowerTag.startsWith("xacro:")) {
      macroName = tag.slice(6);
    } else if (macros.has(tag)) {
      macroName = tag;
    }

    if (macroName && macros.has(macroName)) {
      const macro = macros.get(macroName)!;
      const macroCallProps = new Map(localProps);

      // Apply parameter defaults first
      for (const p of macro.params) {
        if (p.defaultValue !== undefined) {
          const defExpanded = substituteVars(p.defaultValue, localProps);
          macroCallProps.set(p.name, parseScalarValue(defExpanded));
        }
      }

      // Override with attributes passed at call site
      for (const attr of el.attributes) {
        const attrVal = substituteVars(attr.value, localProps);
        macroCallProps.set(attr.name, parseScalarValue(attrVal));
      }

      // Serialize macro children
      const macroOutput: string[] = [];
      for (const mChild of macro.element.children) {
        const expanded = serializeElement(mChild, macroCallProps, includeDepth);
        if (expanded) macroOutput.push(expanded);
      }
      return macroOutput.join("\n");
    }

    // Regular XML element serialization with substituted attributes
    const attrsStr = el.attributes
      .map((a) => {
        const val = substituteVars(a.value, localProps);
        return `${a.name}="${val}"`;
      })
      .join(" ");

    const openTag = attrsStr ? `<${tag} ${attrsStr}>` : `<${tag}>`;
    const closeTag = `</${tag}>`;

    const childrenStr = el.children
      .map((c) => serializeElement(c, localProps, includeDepth))
      .filter((s) => Boolean(s))
      .join("\n");

    const textContent = substituteVars(el.text?.trim() ?? "", localProps);

    if (!childrenStr && !textContent) {
      return attrsStr ? `<${tag} ${attrsStr} />` : `<${tag} />`;
    }

    if (textContent && !childrenStr) {
      return `${openTag}${textContent}${closeTag}`;
    }

    return `${openTag}\n${childrenStr}\n${closeTag}`;
  }

  return serializeElement(root, properties, 0);
}
