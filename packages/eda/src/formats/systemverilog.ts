// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SystemVerilog (IEEE 1800) Design Parser & RTL/SVA Linter.
 * Supports packages, interfaces/modports, packed structs/enums, ANSI parameterized
 * modules, always_comb/always_ff/always_latch blocks, and SVA assertions.
 */

export interface SvTypedef {
  name: string;
  kind: "enum" | "struct" | "union" | "alias";
  packed?: boolean;
  members: string[];
}

export interface SvPackage {
  name: string;
  typedefs: SvTypedef[];
  parameters: Array<{ name: string; value?: string }>;
}

export interface SvModport {
  name: string;
  directions: Array<{ direction: "input" | "output" | "inout"; signal: string }>;
}

export interface SvInterface {
  name: string;
  signals: Array<{ type: string; name: string }>;
  modports: SvModport[];
}

export interface SvPort {
  direction: "input" | "output" | "inout" | "ref" | "interface";
  dataType: string;
  name: string;
}

export interface SvAlwaysBlock {
  kind: "always_comb" | "always_ff" | "always_latch";
  sensitivity?: string;
  body: string;
  line: number;
}

export interface SvAssertion {
  label?: string;
  kind: "assert" | "assume" | "cover";
  expression: string;
  line: number;
}

export interface SvModule {
  name: string;
  imports: string[];
  parameters: Array<{ name: string; defaultValue?: string }>;
  ports: SvPort[];
  typedefs: SvTypedef[];
  alwaysBlocks: SvAlwaysBlock[];
  assertions: SvAssertion[];
}

export interface SvDesign {
  packages: SvPackage[];
  interfaces: SvInterface[];
  modules: SvModule[];
}

export interface SvLintDiagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  moduleOrScope: string;
  line: number;
  message: string;
}

function stripSvComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/.*$/gm, "");
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function extractTypedefs(body: string): SvTypedef[] {
  const typedefs: SvTypedef[] = [];
  const re = /typedef\s+(enum|struct|union)\s*(packed\s*)?(?:[^{;]*)\{([^}]*)\}\s*([A-Za-z_]\w*)\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const kind = m[1] as "enum" | "struct" | "union";
    const packed = Boolean(m[2]);
    const members = m[3]!
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    typedefs.push({ name: m[4]!, kind, ...(packed ? { packed } : {}), members });
  }
  return typedefs;
}

function parseAnsiPorts(portList: string): SvPort[] {
  if (!portList.trim()) return [];
  const ports: SvPort[] = [];
  let prevDir: SvPort["direction"] = "input";
  let prevType = "logic";

  for (const raw of portList.split(",")) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const dirMatch = /^(input|output|inout|ref)\b(.*)$/.exec(cleaned);
    let rest = cleaned;
    if (dirMatch) {
      prevDir = dirMatch[1] as SvPort["direction"];
      rest = dirMatch[2]!.trim();
    }
    const tokens = rest.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[tokens.length - 1]!.replace(/\[.*$/, "");
    const typeTokens = tokens.slice(0, -1);
    const dataType = typeTokens.length > 0 ? typeTokens.join(" ") : prevType;
    if (typeTokens.length > 0) prevType = dataType;
    ports.push({ direction: prevDir, dataType, name });
  }
  return ports;
}

function extractBalancedBlock(text: string, openParenIdx: number): { content: string; endIdx: number } {
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    i++;
  }
  return { content: text.slice(openParenIdx + 1, i - 1), endIdx: i };
}

function extractBeginEndBody(text: string, startIdx: number): string {
  const slice = text.slice(startIdx).trimStart();
  if (slice.startsWith("begin")) {
    let depth = 0;
    const tokRe = /\b(begin|end)\b/g;
    let m: RegExpExecArray | null;
    let firstStart = -1;
    while ((m = tokRe.exec(slice)) !== null) {
      if (m[1] === "begin") {
        if (firstStart < 0) firstStart = m.index + 5;
        depth++;
      } else {
        depth--;
        if (depth === 0) return slice.slice(firstStart, m.index).trim();
      }
    }
  }
  const semi = slice.indexOf(";");
  return semi >= 0 ? slice.slice(0, semi + 1).trim() : slice;
}

export function parseSystemVerilog(source: string): SvDesign {
  const clean = stripSvComments(source);
  const packages: SvPackage[] = [];
  const interfaces: SvInterface[] = [];
  const modules: SvModule[] = [];

  // 1. Packages
  const pkgRe = /\bpackage\s+([A-Za-z_]\w*)\s*;([\s\S]*?)\bendpackage\b/g;
  let m: RegExpExecArray | null;
  while ((m = pkgRe.exec(clean)) !== null) {
    const body = m[2]!;
    const parameters: SvPackage["parameters"] = [];
    const paramRe = /\b(?:parameter|localparam)\b[^=;]*\b([A-Za-z_]\w*)\s*=\s*([^;]+)/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(body)) !== null) {
      parameters.push({ name: pm[1]!, value: pm[2]!.trim() });
    }
    packages.push({ name: m[1]!, typedefs: extractTypedefs(body), parameters });
  }

  // 2. Interfaces
  const ifcRe = /\binterface\s+([A-Za-z_]\w*)(?:\s*#\([^)]*\))?(?:\s*\([^)]*\))?\s*;([\s\S]*?)\bendinterface\b/g;
  while ((m = ifcRe.exec(clean)) !== null) {
    const body = m[2]!;
    const modports: SvModport[] = [];
    const mpRe = /\bmodport\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*;/g;
    let mpm: RegExpExecArray | null;
    while ((mpm = mpRe.exec(body)) !== null) {
      const dirs: SvModport["directions"] = [];
      let curDir: "input" | "output" | "inout" = "input";
      for (const item of mpm[2]!.split(",")) {
        const t = item.trim();
        if (!t) continue;
        const dm = /^(input|output|inout)\s+(.+)$/.exec(t);
        if (dm) {
          curDir = dm[1] as "input" | "output" | "inout";
          dirs.push({ direction: curDir, signal: dm[2]!.trim() });
        } else {
          dirs.push({ direction: curDir, signal: t });
        }
      }
      modports.push({ name: mpm[1]!, directions: dirs });
    }
    const signals: Array<{ type: string; name: string }> = [];
    const sigRe = /\b(logic|bit|wire|reg)(?:\s*\[[^\]]+\])?\s+([A-Za-z_]\w*)\s*;/g;
    let sm: RegExpExecArray | null;
    while ((sm = sigRe.exec(body)) !== null) {
      signals.push({ type: sm[1]!, name: sm[2]! });
    }
    interfaces.push({ name: m[1]!, signals, modports });
  }

  // 3. Modules
  const modHeaderRe = /\bmodule\s+([A-Za-z_]\w*)/g;
  while ((m = modHeaderRe.exec(clean)) !== null) {
    const modName = m[1]!;
    let cursor = m.index + m[0].length;
    const endModIdx = clean.indexOf("endmodule", cursor);
    if (endModIdx < 0) continue;

    // Optional package imports right after module name
    const imports: string[] = [];
    const parameters: Array<{ name: string; defaultValue?: string }> = [];
    let ports: SvPort[] = [];

    const headerEndSemi = clean.indexOf(";", cursor);
    if (headerEndSemi > 0 && headerEndSemi < endModIdx) {
      const headerSlice = clean.slice(cursor, headerEndSemi);
      const impRe = /\bimport\s+([A-Za-z_]\w*(?:::\w+|\s*::\s*\*))/g;
      let im: RegExpExecArray | null;
      while ((im = impRe.exec(headerSlice)) !== null) imports.push(im[1]!.replace(/\s+/g, ""));

      const hashIdx = headerSlice.indexOf("#(");
      if (hashIdx >= 0) {
        const blk = extractBalancedBlock(headerSlice, hashIdx + 1);
        for (const p of blk.content.split(",")) {
          const pm = /([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/.exec(p.trim());
          if (pm) parameters.push({ name: pm[1]!, ...(pm[2] ? { defaultValue: pm[2].trim() } : {}) });
        }
        const openPort = headerSlice.indexOf("(", blk.endIdx);
        if (openPort >= 0) {
          ports = parseAnsiPorts(extractBalancedBlock(headerSlice, openPort).content);
        }
      } else {
        const openPort = headerSlice.indexOf("(");
        if (openPort >= 0) {
          ports = parseAnsiPorts(extractBalancedBlock(headerSlice, openPort).content);
        }
      }
      cursor = headerEndSemi + 1;
    }

    const body = clean.slice(cursor, endModIdx);
    const bodyBaseOffset = cursor;
    const impBodyRe = /\bimport\s+([A-Za-z_]\w*(?:::\w+|\s*::\s*\*))\s*;/g;
    let ibm: RegExpExecArray | null;
    while ((ibm = impBodyRe.exec(body)) !== null) imports.push(ibm[1]!.replace(/\s+/g, ""));

    const alwaysBlocks: SvAlwaysBlock[] = [];
    const alwRe = /\b(always_comb|always_ff|always_latch)\b(?:\s*@\s*\(([^)]*)\))?/g;
    let am: RegExpExecArray | null;
    while ((am = alwRe.exec(body)) !== null) {
      const kind = am[1] as SvAlwaysBlock["kind"];
      const after = am.index + am[0].length;
      alwaysBlocks.push({
        kind,
        ...(am[2] ? { sensitivity: am[2].trim() } : {}),
        body: extractBeginEndBody(body, after),
        line: lineNumberAt(clean, bodyBaseOffset + am.index),
      });
    }

    const assertions: SvAssertion[] = [];
    const svaRe = /(?:([A-Za-z_]\w*)\s*:\s*)?\b(assert|assume|cover)\s+property\s*\(([^;]+)\)\s*;/g;
    let svm: RegExpExecArray | null;
    while ((svm = svaRe.exec(body)) !== null) {
      assertions.push({
        ...(svm[1] ? { label: svm[1] } : {}),
        kind: svm[2] as SvAssertion["kind"],
        expression: svm[3]!.trim(),
        line: lineNumberAt(clean, bodyBaseOffset + svm.index),
      });
    }

    modules.push({
      name: modName,
      imports,
      parameters,
      ports,
      typedefs: extractTypedefs(body),
      alwaysBlocks,
      assertions,
    });
  }

  return { packages, interfaces, modules };
}

export function lintSystemVerilog(design: SvDesign): SvLintDiagnostic[] {
  const diagnostics: SvLintDiagnostic[] = [];

  for (const mod of design.modules) {
    for (const blk of mod.alwaysBlocks) {
      if (blk.kind === "always_ff") {
        // Check for blocking assignments `=` (excluding `<=`, `==`, `!=`, `>=`, `<=`)
        if (/(?<![<!=>])=(?!=)/.test(blk.body)) {
          diagnostics.push({
            severity: "warning",
            code: "SV_BLOCKING_IN_FF",
            moduleOrScope: mod.name,
            line: blk.line,
            message: `Blocking assignment '=' inside always_ff in module '${mod.name}'; use non-blocking '<='.`,
          });
        }
        if (
          blk.sensitivity &&
          !/\b(rst|reset|arst|srst)\b/i.test(blk.sensitivity) &&
          !/\b(rst|reset)\b/i.test(blk.body)
        ) {
          diagnostics.push({
            severity: "info",
            code: "SV_FF_NO_RESET",
            moduleOrScope: mod.name,
            line: blk.line,
            message: `always_ff block in module '${mod.name}' has no reset signal.`,
          });
        }
      } else if (blk.kind === "always_comb") {
        if (/<=/.test(blk.body)) {
          diagnostics.push({
            severity: "warning",
            code: "SV_NONBLOCKING_IN_COMB",
            moduleOrScope: mod.name,
            line: blk.line,
            message: `Non-blocking assignment '<=' inside always_comb in module '${mod.name}'; use blocking '='.`,
          });
        }
      }
    }
  }

  // Check unused modports across modules
  const referencedModports = new Set<string>();
  for (const mod of design.modules) {
    for (const p of mod.ports) {
      const dotIdx = p.dataType.indexOf(".");
      if (dotIdx > 0) referencedModports.add(p.dataType);
    }
  }
  for (const ifc of design.interfaces) {
    for (const mp of ifc.modports) {
      const qualified = `${ifc.name}.${mp.name}`;
      if (!referencedModports.has(qualified) && design.modules.length > 0) {
        diagnostics.push({
          severity: "info",
          code: "SV_UNUSED_MODPORT",
          moduleOrScope: ifc.name,
          line: 1,
          message: `Modport '${qualified}' is declared but not bound on any module port.`,
        });
      }
    }
  }

  return diagnostics;
}
