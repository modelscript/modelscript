// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractModelicaEquations, splitModelicaStatements } from "@modelscript/modelica";
import fs from "node:fs";
import path from "node:path";
import { parseSysmlSourceMetadata } from "../artifacts/sysml-handler.js";

export { extractModelicaEquations, splitModelicaStatements };

export interface ExtractedClassComponent {
  component_name: string;
  type_name: string;
  description: string | null;
  causality: string | null;
  variability: string | null;
  modifiers: { modifier_name: string; modifier_value: string | null }[];
}

export interface InspectedClassSource {
  sourceFile: string | null;
  sourceCode: string | null;
  equations: string[];
  extractedComponents: ExtractedClassComponent[];
  sysmlConfig?: ReturnType<typeof parseSysmlSourceMetadata> | undefined;
  cadResourceUrl?: string | undefined;
}

function listAllFiles(dir: string, relPrefix = ""): { fullPath: string; relPath: string }[] {
  const results: { fullPath: string; relPath: string }[] = [];
  if (!fs.existsSync(dir)) return results;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...listAllFiles(fullPath, relPath));
      } else if (entry.isFile()) {
        results.push({ fullPath, relPath });
      }
    }
  } catch {
    // ignore read errors
  }
  return results;
}

/**
 * Lightweight fallback parser for Modelica component declarations when a class was indexed without full CST components.
 */
export function extractModelicaComponentsFromSource(code: string): ExtractedClassComponent[] {
  const components: ExtractedClassComponent[] = [];
  const lines = code.split(/\r?\n/);
  let inEquationOrAlgo = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*")) continue;
    if (/^(?:initial\s+)?(?:equation|algorithm)\b/.test(line)) {
      inEquationOrAlgo = true;
      continue;
    }
    if (/^(?:public|protected)\b/.test(line)) {
      inEquationOrAlgo = false;
      continue;
    }
    if (/^end\s+[A-Za-z_][A-Za-z0-9_]*\s*;/.test(line)) {
      break;
    }
    if (inEquationOrAlgo) continue;
    if (/^(?:within|model|block|class|connector|record|package|function|type|extends|import|annotation)\b/.test(line)) {
      continue;
    }

    // Match component declaration: [parameter|constant|discrete] [input|output] <Type> <name>[(mods)] [= val] ["desc"];
    const declMatch = line.match(
      /^(?:(parameter|constant|discrete)\s+)?(?:(input|output)\s+)?([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]*\])?)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?(?:\s*=\s*([^";]+))?(?:\s*"([^"]*)")?\s*;/,
    );
    if (declMatch) {
      const variability = declMatch[1] ?? null;
      const causality = declMatch[2] ?? null;
      const typeName = declMatch[3]!;
      const compName = declMatch[4]!;
      const rawMods = declMatch[5]?.trim();
      const bindingVal = declMatch[6]?.trim();
      const description = declMatch[7]?.trim() ?? null;

      const modifiers: { modifier_name: string; modifier_value: string | null }[] = [];
      if (bindingVal) {
        modifiers.push({ modifier_name: "value", modifier_value: bindingVal });
      }
      if (rawMods) {
        for (const part of rawMods.split(",")) {
          const kv = part.split("=");
          if (kv.length === 2 && kv[0] && kv[1]) {
            modifiers.push({ modifier_name: kv[0].trim(), modifier_value: kv[1].trim().replace(/^["']|["']$/g, "") });
          }
        }
      }

      components.push({
        component_name: compName,
        type_name: typeName,
        description,
        causality,
        variability,
        modifiers,
      });
    }
  }

  return components;
}

/**
 * Extract components (attributes, ports, parts, requirements) from SysML v2 source code.
 */
export function extractSysmlComponentsFromSource(code: string): ExtractedClassComponent[] {
  const components: ExtractedClassComponent[] = [];
  const seen = new Set<string>();

  // Attributes: attribute <name> : <Type> = <val>;
  const attrRegex =
    /\battribute\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z_][A-Za-z0-9_.:]*))?(?:\s*=\s*([^;{\n]+))?\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(code)) !== null) {
    const name = m[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    const typeName = m[2]?.trim() || "Real";
    const defaultVal = m[3]?.trim() || null;
    components.push({
      component_name: name,
      type_name: typeName,
      description: null,
      causality: null,
      variability: "parameter",
      modifiers: defaultVal ? [{ modifier_name: "value", modifier_value: defaultVal }] : [],
    });
  }

  // Ports: port [in|out|inout] <name> : <Type>
  const portRegex =
    /\bport\s+(?!def\b)(?:(in|out|inout)\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z_][A-Za-z0-9_.:]*))?/g;
  while ((m = portRegex.exec(code)) !== null) {
    const dir = m[1];
    const name = m[2]!;
    if (seen.has(name)) continue;
    seen.add(name);
    const typeName = m[3]?.trim() || "Port";
    components.push({
      component_name: name,
      type_name: typeName,
      description: null,
      causality: dir === "in" ? "input" : dir === "out" ? "output" : "connector",
      variability: null,
      modifiers: [],
    });
  }

  // Parts: part <name> : <Type>[mult]
  const parsed = parseSysmlSourceMetadata(code);
  for (const part of parsed.parts) {
    if (seen.has(part.name)) continue;
    seen.add(part.name);
    components.push({
      component_name: part.name,
      type_name: part.type,
      description: part.description ?? null,
      causality: null,
      variability: null,
      modifiers:
        part.multiplicity && part.multiplicity !== "1"
          ? [{ modifier_name: "multiplicity", modifier_value: part.multiplicity }]
          : [],
    });
  }

  return components;
}

/**
 * Extract a specific package or definition block (with any leading `doc` comment) from SysML v2 / KerML source.
 */
export function extractSysmlDeclarationBlock(content: string, className: string): string | null {
  const parts = className.split(".");
  const shortName = parts[parts.length - 1] ?? className;
  const parentName = parts.length > 1 ? parts[parts.length - 2] : null;

  let searchSpace = content;
  if (parentName) {
    const parentBlock = extractSingleSysmlBlock(content, parentName);
    if (!parentBlock) {
      return null;
    }
    searchSpace = parentBlock;
  }

  return extractSingleSysmlBlock(searchSpace, shortName);
}

function extractSingleSysmlBlock(source: string, shortName: string): string | null {
  const escaped = shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRegex = new RegExp(
    `\\b(?:abstract\\s+|standard\\s+|library\\s+)*(?:package|(?:attribute|part|item|port|connection|interface|allocation|action|state|constraint|requirement|calc|calculation|case|analysis|verification|use\\s+case|view|viewpoint|rendering|metadata|enum|enumeration|occurrence|flow|individual)\\s+def|datatype|classifier|struct|class|assoc|behavior|function|predicate|interaction|part|attribute|port|requirement|action|state|constraint|calc|item)\\s+(?:<[^>]+>\\s+)?'?${escaped}'?\\b`,
    "m",
  );
  const match = declRegex.exec(source);
  if (!match || match.index === undefined) return null;

  const startIdx = match.index;
  // Scan forward from the end of match to find either ';' (before '{') or balanced '{ ... }'
  let i = startIdx + match[0].length;
  let depth = 0;
  let foundBrace = false;
  let inBlockComment = false;
  let inLineComment = false;
  let inString: string | null = null;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (inString) {
      if (ch === "\\" && next) {
        i += 2;
        continue;
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      i++;
      continue;
    }

    if (ch === "{") {
      foundBrace = true;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (foundBrace && depth === 0) {
        return source.slice(startIdx, i + 1).trim();
      }
    } else if (ch === ";" && !foundBrace) {
      return source.slice(startIdx, i + 1).trim();
    }
    i++;
  }

  return source.slice(startIdx).trim();
}

/**
 * Inspect extracted package files to enrich a class detail response with source code,
 * equations, fallback components, and embedded SysML/CAD viewer descriptors.
 */
export function inspectClassSource(
  extractedDir: string,
  packageName: string,
  version: string,
  className: string,
  classKind: string,
): InspectedClassSource {
  const result: InspectedClassSource = {
    sourceFile: null,
    sourceCode: null,
    equations: [],
    extractedComponents: [],
  };

  if (!extractedDir || !fs.existsSync(extractedDir)) {
    return result;
  }

  const allFiles = listAllFiles(extractedDir);
  const fqnParts = className.split(".");
  const shortName = fqnParts[fqnParts.length - 1] ?? className;
  const colonIdx = shortName.lastIndexOf(":");
  const unqualifiedName = colonIdx >= 0 ? shortName.slice(colonIdx + 1) : shortName;
  const parentFqn = fqnParts.length > 1 ? fqnParts.slice(0, -1).join(".") : null;
  const encodedPkgPath = packageName.startsWith("@")
    ? packageName
        .split("/")
        .map((s) => encodeURIComponent(s))
        .join("/")
    : encodeURIComponent(packageName);
  const encodedVer = encodeURIComponent(version);

  // 1. Check STEP CAD class
  const lowerKind = classKind.toLowerCase();
  if (lowerKind.includes("cad") || lowerKind.includes("step") || lowerKind.includes("product")) {
    const stepFiles = allFiles.filter(
      (f) => f.relPath.toLowerCase().endsWith(".step") || f.relPath.toLowerCase().endsWith(".stp"),
    );
    const matchingStep =
      stepFiles.find((f) => path.basename(f.relPath).toLowerCase().includes(shortName.toLowerCase())) ?? stepFiles[0];
    if (matchingStep) {
      result.sourceFile = matchingStep.relPath;
      result.cadResourceUrl = `/api/v1/libraries/${encodedPkgPath}/${encodedVer}/resources/${matchingStep.relPath}`;
      try {
        const content = fs.readFileSync(matchingStep.fullPath, "utf-8");
        result.sourceCode = content.length > 16000 ? `${content.slice(0, 16000)}\n/* ... truncated ... */` : content;
      } catch {
        // ignore
      }
      return result;
    }
  }

  // 2. Check SysML v2 / KerML files
  const sysmlFiles = allFiles.filter(
    (f) => f.relPath.toLowerCase().endsWith(".sysml") || f.relPath.toLowerCase().endsWith(".kerml"),
  );
  // Sort so files matching top-level package name or shortName come first
  const topPkg = fqnParts[0] ?? shortName;
  const sortedSysml = [...sysmlFiles].sort((a, b) => {
    const aBase = path.basename(a.relPath, path.extname(a.relPath)).toLowerCase();
    const bBase = path.basename(b.relPath, path.extname(b.relPath)).toLowerCase();
    const targetLower = topPkg.toLowerCase();
    if (aBase === targetLower && bBase !== targetLower) return -1;
    if (bBase === targetLower && aBase !== targetLower) return 1;
    return a.relPath.localeCompare(b.relPath);
  });

  for (const sf of sortedSysml) {
    try {
      const content = fs.readFileSync(sf.fullPath, "utf-8");
      const scopedBlock = extractSysmlDeclarationBlock(content, className);
      if (scopedBlock) {
        result.sourceFile = sf.relPath;
        result.sourceCode = scopedBlock;
        const sysmlMeta = parseSysmlSourceMetadata(scopedBlock, sf.relPath);
        sysmlMeta.systemName = className;
        result.sysmlConfig = sysmlMeta;
        result.extractedComponents = extractSysmlComponentsFromSource(scopedBlock);
        result.equations = sysmlMeta.connections.map(
          (c) => `connect ${c.source} to ${c.target}${c.flowType ? ` /* ${c.flowType} */` : ""};`,
        );
        return result;
      }
    } catch {
      // ignore
    }
  }
  // Fallback for root package (e.g. className === "SysML" when file is KerML.sysml/SysML.sysml)
  if (sortedSysml.length > 0 && !allFiles.some((f) => f.relPath.endsWith(".mo"))) {
    const sf = sortedSysml[0]!;
    try {
      const content = fs.readFileSync(sf.fullPath, "utf-8");
      result.sourceFile = sf.relPath;
      result.sourceCode = content;
      const sysmlMeta = parseSysmlSourceMetadata(content, sf.relPath);
      sysmlMeta.systemName = className;
      result.sysmlConfig = sysmlMeta;
      result.extractedComponents = extractSysmlComponentsFromSource(content);
      result.equations = sysmlMeta.connections.map(
        (c) => `connect ${c.source} to ${c.target}${c.flowType ? ` /* ${c.flowType} */` : ""};`,
      );
      return result;
    } catch {
      // ignore
    }
  }

  // 3. Check Modelica (.mo) files with FQN-aware candidate ranking
  const moFiles = allFiles.filter((f) => f.relPath.toLowerCase().endsWith(".mo"));
  const escapedShort = shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const classBlockRegex = new RegExp(
    `((?:partial\\s+|encapsulated\\s+|expandable\\s+|replaceable\\s+|redeciare\\s+)*(?:model|block|class|connector|record|package|function|type|operator\\s+record|operator\\s+function|operator)\\s+${escapedShort}\\b[\\s\\S]*?\\bend\\s+${escapedShort}\\s*;)`,
  );
  const shortClassRegex = new RegExp(
    `((?:replaceable\\s+|redeclare\\s+)*(?:model|block|class|connector|record|type|package|function)\\s+${escapedShort}\\s*=\\s*[^;]+;)`,
  );

  // Build expected relative paths from FQN (both with and without leading root package segment)
  const relSegmentsWithRoot = fqnParts.join("/");
  const relSegmentsWithoutRoot = fqnParts.length > 1 ? fqnParts.slice(1).join("/") : fqnParts[0]!;
  const parentWithRoot = fqnParts.length > 1 ? fqnParts.slice(0, -1).join("/") : "";
  const parentWithoutRoot = fqnParts.length > 2 ? fqnParts.slice(1, -1).join("/") : "";

  const scoreMoFile = (relPath: string): number => {
    const norm = relPath.replace(/\\/g, "/");
    if (
      norm === `${relSegmentsWithoutRoot}.mo` ||
      norm === `${relSegmentsWithRoot}.mo` ||
      norm === `${relSegmentsWithoutRoot}/package.mo` ||
      norm === `${relSegmentsWithRoot}/package.mo`
    ) {
      return 100;
    }
    if (fqnParts.length === 1 && norm === "package.mo") {
      return 100;
    }
    if (
      (parentWithoutRoot && (norm === `${parentWithoutRoot}.mo` || norm === `${parentWithoutRoot}/package.mo`)) ||
      (parentWithRoot && (norm === `${parentWithRoot}.mo` || norm === `${parentWithRoot}/package.mo`))
    ) {
      return 90;
    }
    if (parentWithoutRoot && norm.startsWith(`${parentWithoutRoot}/`)) {
      return 80;
    }
    if (parentWithRoot && norm.startsWith(`${parentWithRoot}/`)) {
      return 75;
    }
    const base = path.basename(norm, ".mo");
    if (base === shortName) return 50;
    return 0;
  };

  const sortedMo = [...moFiles]
    .map((f) => ({ ...f, score: scoreMoFile(f.relPath) }))
    .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  const withinMatchesParent = (content: string): boolean => {
    if (!parentFqn) return true;
    const withinMatch = content.match(/^\s*within\s+([A-Za-z0-9_.]+)\s*;/m);
    if (!withinMatch?.[1]) return true;
    const fileWithin = withinMatch[1].trim();
    return parentFqn === fileWithin || parentFqn.startsWith(`${fileWithin}.`);
  };

  // Pass 1: strict `within` verification + block or short class match
  for (const mf of sortedMo) {
    if (mf.score === 0 && sortedMo[0] && sortedMo[0].score >= 75) continue;
    try {
      const content = fs.readFileSync(mf.fullPath, "utf-8");
      if (!withinMatchesParent(content)) continue;
      const blockMatch = content.match(classBlockRegex);
      if (blockMatch?.[1]) {
        result.sourceFile = mf.relPath;
        result.sourceCode = blockMatch[1].trim();
        result.equations = extractModelicaEquations(result.sourceCode);
        result.extractedComponents = extractModelicaComponentsFromSource(result.sourceCode);
        return result;
      }
      const shortMatch = content.match(shortClassRegex);
      if (shortMatch?.[1]) {
        result.sourceFile = mf.relPath;
        result.sourceCode = shortMatch[1].trim();
        return result;
      }
    } catch {
      // ignore
    }
  }

  // Pass 2: fallback without `within` constraint
  for (const mf of sortedMo) {
    try {
      const content = fs.readFileSync(mf.fullPath, "utf-8");
      const blockMatch = content.match(classBlockRegex);
      if (blockMatch?.[1]) {
        result.sourceFile = mf.relPath;
        result.sourceCode = blockMatch[1].trim();
        result.equations = extractModelicaEquations(result.sourceCode);
        result.extractedComponents = extractModelicaComponentsFromSource(result.sourceCode);
        return result;
      }
      const shortMatch = content.match(shortClassRegex);
      if (shortMatch?.[1]) {
        result.sourceFile = mf.relPath;
        result.sourceCode = shortMatch[1].trim();
        return result;
      }
    } catch {
      // ignore
    }
  }

  // 4. Cleanroom standard library (`symbols.json` + `src/*.ts`) inspection
  const cleanroomMatch = inspectCleanroomStdlibSource(extractedDir, allFiles, className, unqualifiedName);
  if (cleanroomMatch) {
    result.sourceFile = cleanroomMatch.sourceFile;
    result.sourceCode = cleanroomMatch.sourceCode;
    return result;
  }

  // 5. Polyglot fallback across all other engineering languages
  const excludedMetadataBasenames = new Set([
    "modelscript.yaml",
    "modelscript.yml",
    "license",
    "license.txt",
    "license.md",
    "notice",
    "notice.txt",
    "changelog",
    "changelog.md",
  ]);
  const polyglotCandidates = allFiles.filter((f) => {
    const lower = f.relPath.toLowerCase();
    const baseName = path.basename(lower);
    if (baseName.startsWith(".") || excludedMetadataBasenames.has(baseName)) {
      return false;
    }
    return (
      !lower.endsWith(".mo") &&
      !lower.endsWith(".sysml") &&
      !lower.endsWith(".kerml") &&
      !lower.endsWith(".step") &&
      !lower.endsWith(".stp") &&
      !lower.endsWith(".json") &&
      !lower.endsWith(".md") &&
      !lower.endsWith(".sha256") &&
      !lower.endsWith(".zip") &&
      !lower.endsWith(".png") &&
      !lower.endsWith(".jpg") &&
      !lower.endsWith(".svg") &&
      !lower.endsWith(".wasm") &&
      !lower.endsWith(".map") &&
      !lower.endsWith(".lock") &&
      !lower.endsWith(".d.ts")
    );
  });

  const matchingPolyglot =
    polyglotCandidates.find((f) => {
      const base = path.basename(f.relPath, path.extname(f.relPath)).toLowerCase();
      return base === shortName.toLowerCase() || base === unqualifiedName.toLowerCase();
    }) ??
    polyglotCandidates.find((f) => {
      try {
        const text = fs.readFileSync(f.fullPath, "utf-8");
        return text.includes(shortName) || text.includes(unqualifiedName);
      } catch {
        return false;
      }
    }) ??
    polyglotCandidates[0];

  if (matchingPolyglot) {
    try {
      const content = fs.readFileSync(matchingPolyglot.fullPath, "utf-8");
      result.sourceFile = matchingPolyglot.relPath;
      result.sourceCode = content.length > 24000 ? `${content.slice(0, 24000)}\n/* ... truncated ... */` : content;
    } catch {
      // ignore
    }
  }

  return result;
}

interface CleanroomSymbolEntry {
  name?: string | undefined;
  namePath?: string | undefined;
  kind?: string | undefined;
  metadata?:
    | {
        archetypeId?: number | undefined;
        wasmKernel?: string | undefined;
        daeArchetype?: string | undefined;
        category?: string | undefined;
        headerKind?: string | undefined;
        aliases?: string[] | undefined;
      }
    | undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateSource(content: string, maxChars = 24000): string {
  return content.length > maxChars ? `${content.slice(0, maxChars)}\n/* ... truncated ... */` : content;
}

function findMatchingDelimiter(source: string, openIdx: number, openChar: string, closeChar: string): number {
  let i = openIdx;
  let depth = 0;
  let inBlockComment = false;
  let inLineComment = false;
  let inString: string | null = null;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (inString) {
      if (ch === "\\" && next) {
        i += 2;
        continue;
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inString = ch;
      i++;
      continue;
    }

    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
    i++;
  }

  return -1;
}

function prependLeadingComments(source: string, startIdx: number): number {
  let lineStart = source.lastIndexOf("\n", Math.max(0, startIdx - 1)) + 1;

  // Walk backward over contiguous `//` comments or `@decorator` lines
  let cursor = lineStart;
  while (cursor > 0) {
    const prevLineEnd = cursor - 1; // points at '\n'
    const prevLineStart = source.lastIndexOf("\n", Math.max(0, prevLineEnd - 1)) + 1;
    const prevTrimmed = source.slice(prevLineStart, prevLineEnd).trim();
    if (prevTrimmed.startsWith("//") || prevTrimmed.startsWith("@")) {
      lineStart = prevLineStart;
      cursor = prevLineStart;
      continue;
    }
    if (prevTrimmed.endsWith("*/")) {
      const commentStart = source.lastIndexOf("/*", prevLineEnd);
      if (commentStart >= 0) {
        const commentLineStart = source.lastIndexOf("\n", Math.max(0, commentStart - 1)) + 1;
        if (source.slice(commentLineStart, commentStart).trim() === "") {
          lineStart = commentLineStart;
        }
      }
    }
    break;
  }

  return lineStart;
}

function mergeSourceRanges(ranges: { start: number; end: number }[]): { start: number; end: number }[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]!;
    const curr = sorted[i]!;
    if (curr.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function computeLineRange(content: string, startIdx: number, endIdx: number): { startLine: number; endLine: number } {
  let startLine = 1;
  for (let i = 0; i < startIdx && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) startLine++;
  }
  let endLine = startLine;
  const clampedEnd = Math.min(Math.max(startIdx, endIdx - 1), content.length);
  for (let i = startIdx; i < clampedEnd; i++) {
    if (content.charCodeAt(i) === 10) endLine++;
  }
  return { startLine, endLine };
}

function formatLineAnchoredPath(relPath: string, startLine: number, endLine: number): string {
  return endLine > startLine ? `${relPath}#L${startLine}-L${endLine}` : `${relPath}#L${startLine}`;
}

interface ExtractedSourceSnippet {
  sourceCode: string;
  startLine: number;
  endLine: number;
}

function extractArchetypeBlocksFromFile(
  content: string,
  targets: string[],
  constLinesInFile: string[],
): ExtractedSourceSnippet | null {
  const ranges: { start: number; end: number }[] = [];

  for (const target of targets) {
    const escapedTarget = escapeRegExp(target);
    const condHasTarget = new RegExp(`(?:===|==)\\s*${escapedTarget}(?![A-Za-z0-9_])`);

    // 1. Match `if (...) { ... }` or `else if (...) { ... }`
    const ifRegex = /\b(?:else\s+)?if\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = ifRegex.exec(content)) !== null) {
      const openParen = m.index + m[0].length - 1;
      const closeParen = findMatchingDelimiter(content, openParen, "(", ")");
      if (closeParen < 0) continue;

      const condText = content.slice(openParen + 1, closeParen);
      if (!condHasTarget.test(condText)) continue;

      let braceIdx = closeParen + 1;
      while (braceIdx < content.length && /\s/.test(content[braceIdx]!)) braceIdx++;
      if (content[braceIdx] !== "{") continue;

      const closeBrace = findMatchingDelimiter(content, braceIdx, "{", "}");
      if (closeBrace < 0) continue;

      ranges.push({
        start: prependLeadingComments(content, m.index),
        end: closeBrace + 1,
      });
    }

    // 2. Match `case <target>:` inside `switch`
    const caseRegex = new RegExp(`\\bcase\\s+${escapedTarget}\\s*:`, "g");
    while ((m = caseRegex.exec(content)) !== null) {
      let i = m.index + m[0].length;
      let braceDepth = 0;
      let inBlockComment = false;
      let inLineComment = false;
      let inString: string | null = null;
      let caseEnd = content.length;

      while (i < content.length) {
        const ch = content[i]!;
        const next = content[i + 1];

        if (inLineComment) {
          if (ch === "\n") inLineComment = false;
          i++;
          continue;
        }
        if (inBlockComment) {
          if (ch === "*" && next === "/") {
            inBlockComment = false;
            i += 2;
            continue;
          }
          i++;
          continue;
        }
        if (inString) {
          if (ch === "\\" && next) {
            i += 2;
            continue;
          }
          if (ch === inString) inString = null;
          i++;
          continue;
        }
        if (ch === "/" && next === "/") {
          inLineComment = true;
          i += 2;
          continue;
        }
        if (ch === "/" && next === "*") {
          inBlockComment = true;
          i += 2;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          inString = ch;
          i++;
          continue;
        }

        if (ch === "{") {
          braceDepth++;
        } else if (ch === "}") {
          if (braceDepth === 0) {
            caseEnd = i;
            break;
          }
          braceDepth--;
        } else if (braceDepth === 0) {
          const rest = content.slice(i);
          if (/^(?:case\b|default\s*:)/.test(rest)) {
            caseEnd = i;
            break;
          }
        }
        i++;
      }

      ranges.push({
        start: prependLeadingComments(content, m.index),
        end: caseEnd,
      });
    }
  }

  if (ranges.length === 0) return null;

  const merged = mergeSourceRanges(ranges);
  const snippets = merged.map((r) => content.slice(r.start, r.end).trimEnd());
  const missingConsts = constLinesInFile.filter((cl) => !snippets.some((s) => s.includes(cl)));
  const combined = [...missingConsts, ...snippets].join("\n\n");
  const { startLine, endLine } = computeLineRange(content, merged[0]!.start, merged[merged.length - 1]!.end);
  return { sourceCode: truncateSource(combined), startLine, endLine };
}

function extractNamedFunctionsFromFile(content: string, candidates: string[]): ExtractedSourceSnippet | null {
  const ranges: { start: number; end: number }[] = [];

  for (const cand of candidates) {
    const fnRegex = new RegExp(`\\b(?:export\\s+)?function\\s+${escapeRegExp(cand)}\\s*\\(`, "g");
    let m: RegExpExecArray | null;
    while ((m = fnRegex.exec(content)) !== null) {
      const openParen = m.index + m[0].length - 1;
      const closeParen = findMatchingDelimiter(content, openParen, "(", ")");
      if (closeParen < 0) continue;

      // Scan forward from ')' to opening '{' (skipping return type annotation)
      let braceIdx = closeParen + 1;
      let inTypeString: string | null = null;
      while (braceIdx < content.length) {
        const ch = content[braceIdx]!;
        if (inTypeString) {
          if (ch === "\\" && content[braceIdx + 1]) {
            braceIdx += 2;
            continue;
          }
          if (ch === inTypeString) inTypeString = null;
          braceIdx++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          inTypeString = ch;
          braceIdx++;
          continue;
        }
        if (ch === "{") break;
        if (ch === ";") {
          braceIdx = content.length;
          break;
        }
        braceIdx++;
      }
      if (content[braceIdx] !== "{") continue;

      const closeBrace = findMatchingDelimiter(content, braceIdx, "{", "}");
      if (closeBrace < 0) continue;

      ranges.push({
        start: prependLeadingComments(content, m.index),
        end: closeBrace + 1,
      });
    }
  }

  if (ranges.length === 0) return null;
  const merged = mergeSourceRanges(ranges);
  const { startLine, endLine } = computeLineRange(content, merged[0]!.start, merged[merged.length - 1]!.end);
  return {
    sourceCode: truncateSource(merged.map((r) => content.slice(r.start, r.end).trimEnd()).join("\n\n")),
    startLine,
    endLine,
  };
}

function resolveCategoryModulePath(metadata: CleanroomSymbolEntry["metadata"]): string | null {
  if (!metadata) return null;
  const daeArchetype = (metadata.daeArchetype || "").toLowerCase();
  const headerKind = (metadata.headerKind || "").toLowerCase();
  const category = (metadata.category || "").toLowerCase();

  if (daeArchetype.startsWith("gen_") || headerKind === "generator" || category === "generator") {
    return "src/generators.ts";
  }
  if (
    daeArchetype.startsWith("exc_") ||
    daeArchetype.startsWith("oel_") ||
    daeArchetype.startsWith("uel_") ||
    headerKind === "exciter" ||
    category === "exciter"
  ) {
    return "src/exciters.ts";
  }
  if (
    daeArchetype.startsWith("gov_") ||
    headerKind === "governor" ||
    headerKind === "turbine" ||
    category === "governor"
  ) {
    return "src/governors.ts";
  }
  if (daeArchetype.startsWith("pss_") || headerKind === "stabilizer" || category === "stabilizer") {
    return "src/stabilizers.ts";
  }
  if (daeArchetype.startsWith("load_") || headerKind === "load" || category === "load") {
    return "src/loads.ts";
  }
  if (
    daeArchetype.startsWith("ibr_") ||
    daeArchetype.includes("repc") ||
    daeArchetype.includes("reec") ||
    daeArchetype.includes("regc") ||
    daeArchetype.includes("wtg") ||
    category === "ibr"
  ) {
    return "src/ibr.ts";
  }
  if (
    daeArchetype.startsWith("facts_") ||
    daeArchetype.startsWith("hvdc_") ||
    daeArchetype.startsWith("relay_") ||
    daeArchetype.startsWith("meas_") ||
    headerKind === "facts" ||
    category === "facts"
  ) {
    return "src/facts-hvdc-relays.ts";
  }
  return null;
}

function inspectCleanroomStdlibSource(
  extractedDir: string,
  allFiles: { fullPath: string; relPath: string }[],
  className: string,
  unqualifiedName: string,
): { sourceFile: string; sourceCode: string } | null {
  const srcSymbolsPath = path.join(extractedDir, "src", "symbols.json");
  const distSymbolsPath = path.join(extractedDir, "dist", "symbols.json");
  const symbolsPath = fs.existsSync(srcSymbolsPath)
    ? srcSymbolsPath
    : fs.existsSync(distSymbolsPath)
      ? distSymbolsPath
      : null;
  if (!symbolsPath) return null;

  const tsFiles = allFiles
    .map((f) => ({ ...f, normRel: f.relPath.replace(/\\/g, "/") }))
    .filter((f) => f.normRel.startsWith("src/") && f.normRel.endsWith(".ts") && !f.normRel.endsWith(".d.ts"))
    .sort((a, b) => {
      if (a.normRel === "src/models.ts" && b.normRel !== "src/models.ts") return -1;
      if (b.normRel === "src/models.ts" && a.normRel !== "src/models.ts") return 1;
      return a.normRel.localeCompare(b.normRel);
    });
  if (tsFiles.length === 0) return null;

  let symbols: CleanroomSymbolEntry[];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(symbolsPath, "utf-8"));
    if (!Array.isArray(parsed)) return null;
    symbols = parsed as CleanroomSymbolEntry[];
  } catch {
    return null;
  }

  const sym = symbols.find((s) => s.namePath === className || s.name === className || s.name === unqualifiedName);

  const loadedTsFiles: { relPath: string; content: string }[] = [];
  for (const tf of tsFiles) {
    try {
      loadedTsFiles.push({ relPath: tf.normRel, content: fs.readFileSync(tf.fullPath, "utf-8") });
    } catch {
      // ignore
    }
  }
  if (loadedTsFiles.length === 0) return null;

  // Strategy 1: Archetype ID constant + branch/case dispatch extraction
  const archId = sym?.metadata?.archetypeId;
  if (typeof archId === "number") {
    const constRegex = new RegExp(`^.*\\bconst\\s+([A-Z][A-Z0-9_]*)\\s*(?::\\s*i32)?\\s*=\\s*${archId}\\s*;.*$`, "gm");
    const constNames = new Set<string>();
    const constLinesByFile = new Map<string, string[]>();

    for (const tf of loadedTsFiles) {
      constRegex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = constRegex.exec(tf.content)) !== null) {
        if (m[1]) {
          constNames.add(m[1]);
          const list = constLinesByFile.get(tf.relPath) ?? [];
          list.push(m[0].trim());
          constLinesByFile.set(tf.relPath, list);
        }
      }
    }

    const targets = [...constNames, String(archId)];
    for (const tf of loadedTsFiles) {
      const extracted = extractArchetypeBlocksFromFile(tf.content, targets, constLinesByFile.get(tf.relPath) ?? []);
      if (extracted) {
        return {
          sourceFile: formatLineAnchoredPath(tf.relPath, extracted.startLine, extracted.endLine),
          sourceCode: extracted.sourceCode,
        };
      }
    }
  }

  // Strategy 2: Named exported/helper functions matching wasmKernel or symbol name
  const fnCandidates = Array.from(
    new Set(
      [
        sym?.metadata?.wasmKernel,
        sym?.name,
        unqualifiedName,
        sym?.name ? `${sym.name}_init` : undefined,
        sym?.name ? `${sym.name}_step` : undefined,
        unqualifiedName && unqualifiedName !== sym?.name ? `${unqualifiedName}_init` : undefined,
        unqualifiedName && unqualifiedName !== sym?.name ? `${unqualifiedName}_step` : undefined,
      ].filter((c): c is string => Boolean(c && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c))),
    ),
  );
  if (fnCandidates.length > 0) {
    for (const tf of loadedTsFiles) {
      const extracted = extractNamedFunctionsFromFile(tf.content, fnCandidates);
      if (extracted) {
        return {
          sourceFile: formatLineAnchoredPath(tf.relPath, extracted.startLine, extracted.endLine),
          sourceCode: extracted.sourceCode,
        };
      }
    }
  }

  // Strategy 3: Category / daeArchetype module routing (e.g. PSSE split modules)
  if (loadedTsFiles.length > 1) {
    const routedPath = resolveCategoryModulePath(sym?.metadata);
    if (routedPath) {
      const targetFile = loadedTsFiles.find((tf) => tf.relPath === routedPath);
      if (targetFile) {
        return { sourceFile: targetFile.relPath, sourceCode: truncateSource(targetFile.content) };
      }
    }
  }

  // Strategy 4: Cleanroom fallback to file mentioning symbol/aliases, else src/models.ts
  const searchTerms = [sym?.name, unqualifiedName, ...(sym?.metadata?.aliases ?? [])].filter((s): s is string =>
    Boolean(s && s.length > 0),
  );
  const matchingFile =
    loadedTsFiles.find((tf) => searchTerms.some((term) => tf.content.includes(term))) ??
    loadedTsFiles.find((tf) => tf.relPath === "src/models.ts") ??
    loadedTsFiles[0]!;

  return {
    sourceFile: matchingFile.relPath,
    sourceCode: truncateSource(matchingFile.content),
  };
}
