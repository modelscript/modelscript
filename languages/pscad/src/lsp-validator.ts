// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lintPscx } from "./lints/index.js";
import { registerPscadSource } from "./model/workspace-registry.js";
import { parsePscx } from "./parser/pscx-parser.js";

const LSP_VALIDATOR_CACHE_LIMIT = 32;
const parsedProjectByUri = new Map<string, { text: string; project: ReturnType<typeof parsePscx> }>();
const parsedXmlByUri = new Map<string, { text: string; xmlDoc: ReturnType<typeof parseXmlSync> }>();

function getCachedParsedProject(uri: string, text: string): ReturnType<typeof parsePscx> {
  const cached = parsedProjectByUri.get(uri);
  if (cached && cached.text === text) {
    parsedProjectByUri.delete(uri);
    parsedProjectByUri.set(uri, cached);
    return cached.project;
  }
  const project = parsePscx(text);
  if (parsedProjectByUri.size >= LSP_VALIDATOR_CACHE_LIMIT) {
    const oldest = parsedProjectByUri.keys().next().value;
    if (oldest !== undefined) parsedProjectByUri.delete(oldest);
  }
  parsedProjectByUri.set(uri, { text, project });
  return project;
}

function getCachedXmlSync(uri: string, text: string): ReturnType<typeof parseXmlSync> {
  const cached = parsedXmlByUri.get(uri);
  if (cached && cached.text === text) {
    parsedXmlByUri.delete(uri);
    parsedXmlByUri.set(uri, cached);
    return cached.xmlDoc;
  }
  const xmlDoc = parseXmlSync(text);
  if (parsedXmlByUri.size >= LSP_VALIDATOR_CACHE_LIMIT) {
    const oldest = parsedXmlByUri.keys().next().value;
    if (oldest !== undefined) parsedXmlByUri.delete(oldest);
  }
  parsedXmlByUri.set(uri, { text, xmlDoc });
  return xmlDoc;
}

export interface PscadLspDiagnostic {
  severity: 1 | 2 | 3 | 4;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  code?: string | undefined;
  rule?: string | undefined;
  tags?: Array<"unnecessary" | "deprecated"> | undefined;
  message: string;
  source: string;
}

export interface PscadCodeLens {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  command: {
    title: string;
    command: string;
    arguments?: unknown[];
  };
}

export interface ValidatePscadOptions {
  uri: string;
  wasmTree?: Parameters<typeof parsePscx>[1] extends { cstTree?: infer T } | undefined ? T : unknown;
  syntaxLines?: Set<number>;
  workspaceDocs?: Array<{ uri: string; text: string }>;
  positionAt: (offset: number) => { line: number; character: number };
  computeTokenEndCharacter?: (text: string, line: number, col: number) => number;
}

/**
 * Parses and lints a PSCAD project/library XML document, returning the parsed project and LSP diagnostics.
 */
export function validatePscadDocumentCore(
  text: string,
  opts: ValidatePscadOptions,
): { project: ReturnType<typeof parsePscx>; diagnostics: PscadLspDiagnostic[] } {
  const diagnostics: PscadLspDiagnostic[] = [];
  const syntaxLines = opts.syntaxLines ?? new Set<number>();

  for (const doc of opts.workspaceDocs ?? []) {
    if (/\.(pscx|pslx|pswx|psmx)$/i.test(doc.uri)) {
      registerPscadSource(doc.uri, doc.text);
    }
  }
  registerPscadSource(opts.uri, text);

  const project =
    opts.wasmTree !== undefined ? parsePscx(text, { cstTree: opts.wasmTree }) : getCachedParsedProject(opts.uri, text);
  const xmlErrors = project.xmlErrors !== undefined ? project.xmlErrors : getCachedXmlSync(opts.uri, text).errors;
  if (xmlErrors.length > 0) {
    for (const err of xmlErrors) {
      const start = opts.positionAt(err.start);
      const end = opts.positionAt(Math.max(err.start + 1, err.end));
      if (syntaxLines.has(start.line) && err.code !== "XML-1002" && err.code !== "XML-1003") {
        continue;
      }
      syntaxLines.add(start.line);
      diagnostics.push({
        severity: 1,
        range: { start, end },
        code: err.code ?? "XML-PARSE-ERROR",
        message: err.message || "XML syntax error",
        source: "pscad",
      });
    }
  }

  const lines = text.split(/\r?\n/);
  const lints = lintPscx(project, { tier: "fast" });
  for (const lint of lints) {
    let startPos: { line: number; character: number };
    let endPos: { line: number; character: number };

    if (lint.startOffset !== undefined && lint.endOffset !== undefined && lint.endOffset > lint.startOffset) {
      startPos = opts.positionAt(lint.startOffset);
      endPos = opts.positionAt(lint.endOffset);
    } else if (lint.line !== undefined) {
      const line = Math.max(0, lint.line - 1);
      const rawLine = lines[line] ?? "";
      const lead = rawLine.length - rawLine.trimStart().length;
      const trimmedEnd = Math.max(lead + 1, rawLine.trimEnd().length);
      const col = lint.column !== undefined ? Math.max(0, lint.column - 1) : lead;
      const endLine = Math.max(line, (lint.endLine ?? lint.line) - 1);
      const endCol =
        endLine === line
          ? lint.endColumn !== undefined
            ? Math.max(col + 1, lint.endColumn - 1)
            : opts.computeTokenEndCharacter
              ? opts.computeTokenEndCharacter(text, line, col)
              : trimmedEnd
          : Math.max(0, (lint.endColumn ?? 1) - 1);
      startPos = { line, character: col };
      endPos = { line: endLine, character: endCol };
    } else {
      const rawLine = lines[0] ?? "";
      const lead = rawLine.length - rawLine.trimStart().length;
      const trimmedEnd = Math.max(lead + 1, rawLine.trimEnd().length);
      startPos = { line: 0, character: lead };
      endPos = { line: 0, character: Math.min(rawLine.length, trimmedEnd) };
    }

    diagnostics.push({
      severity: lint.severity === "warning" ? 2 : lint.severity === "info" ? 3 : 1,
      range: {
        start: startPos,
        end: endPos,
      },
      code: lint.code,
      rule: lint.rule,
      ...(lint.tags ? { tags: lint.tags } : {}),
      message: `[${lint.code}] ${lint.message}`,
      source: "pscad",
    });
  }

  return { project, diagnostics };
}

export interface PscadCodeLensContext {
  uri?: string | undefined;
  flags?: {
    showSimulate?: boolean | undefined;
    showVerification?: boolean | undefined;
    showDiagram?: boolean | undefined;
  };
}

function computePscadLineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function pscadOffsetToPos(offset: number, lineOffsets: number[]): { line: number; character: number } {
  let low = 0;
  let high = lineOffsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineOffsets[mid]! <= offset) low = mid + 1;
    else high = mid - 1;
  }
  const line = Math.max(0, low - 1);
  return { line, character: offset - (lineOffsets[line] ?? 0) };
}

function getPscadXmlAttr(el: XmlElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const lower = name.toLowerCase();
    for (const a of el.attributes ?? []) {
      if (a.name.toLowerCase() === lower) return a.value;
    }
  }
  return undefined;
}

function containsAnyCI(haystack: string, needles: string[]): boolean {
  const lower = haystack.toLowerCase();
  return needles.some((n) => lower.includes(n));
}

/**
 * Generates PSCAD schematic sub-page, line-constants, and IEEE 2800 CodeLenses.
 */
export function getPscadCodeLenses(
  text: string,
  uri: string,
  ctx: PscadCodeLensContext = {},
): {
  lenses: PscadCodeLens[];
  appendUniversal: true;
} {
  const lenses: PscadCodeLens[] = [];
  if (!text) return { lenses, appendUniversal: true };

  const showSimulate = ctx.flags?.showSimulate ?? false;
  const showVerification = ctx.flags?.showVerification ?? false;
  const showDiagram = ctx.flags?.showDiagram ?? false;

  const xmlDoc = getCachedXmlSync(uri, text);
  if (xmlDoc.root) {
    const lineOffsets = computePscadLineOffsets(text);
    const walkPscad = (el: XmlElement): void => {
      const tag = (el.name.includes(":") ? el.name.slice(el.name.indexOf(":") + 1) : el.name).toLowerCase();
      if (tag === "definition" && showDiagram) {
        const defName = getPscadXmlAttr(el, "name");
        if (defName) {
          const col = text.indexOf(defName, el.start);
          const pos = pscadOffsetToPos(el.start, lineOffsets);
          const namePos = col !== -1 && col < el.end ? pscadOffsetToPos(col, lineOffsets) : pos;
          lenses.push({
            range: { start: namePos, end: { line: namePos.line, character: namePos.character + defName.length } },
            command: {
              title: `⊞ Open Schematic Sub-Page '${defName}'`,
              command: "modelscript.openDiagram",
              arguments: [uri, defName],
            },
          });
        }
      } else if (tag === "user") {
        const defn = getPscadXmlAttr(el, "defn");
        if (defn) {
          const compId = getPscadXmlAttr(el, "id") ?? defn;
          const col = text.indexOf(defn, el.start);
          const pos = pscadOffsetToPos(el.start, lineOffsets);
          const namePos = col !== -1 && col < el.end ? pscadOffsetToPos(col, lineOffsets) : pos;
          const range = { start: namePos, end: { line: namePos.line, character: namePos.character + defn.length } };
          if (containsAnyCI(defn, ["tline", "cable"]) && (showSimulate || showDiagram)) {
            lenses.push({
              range,
              command: {
                title: `🗼 Inspect Line Constants & Tower Geometry (${defn})`,
                command: "modelscript.pscad.inspect_line_constants",
                arguments: [uri, compId],
              },
            });
          } else if (
            containsAnyCI(defn, ["inverter", "ibr", "grid_forming", "vsc", "statcom"]) &&
            (showVerification || showSimulate)
          ) {
            lenses.push({
              range,
              command: {
                title: `✓ Verify IEEE 2800 Ride-Through & Sequence Current (${defn})`,
                command: "modelscript.pscad.verify_ieee2800",
                arguments: [uri, compId],
              },
            });
          }
        }
      }
      for (const child of el.children ?? []) walkPscad(child);
    };
    walkPscad(xmlDoc.root);
  }

  return { lenses, appendUniversal: true };
}

type PscadXmlToken =
  | { kind: "pi" | "doctype" | "comment" | "cdata" | "text"; raw: string }
  | { kind: "open"; name: string; raw: string; selfClosing: boolean }
  | { kind: "close"; name: string; raw: string };

function normalizeXmlOpenTag(raw: string, selfClosing: boolean): { name: string; formatted: string } {
  // raw starts with "<" and ends with "/>" or ">"
  const inner = selfClosing ? raw.slice(1, -2).trim() : raw.slice(1, -1).trim();
  let pos = 0;
  while (pos < inner.length && !/\s/.test(inner[pos]!)) pos++;
  const name = inner.slice(0, pos);
  const attrs: string[] = [];

  while (pos < inner.length) {
    while (pos < inner.length && /\s/.test(inner[pos]!)) pos++;
    if (pos >= inner.length) break;
    const attrStart = pos;
    let quote: string | null = null;
    while (pos < inner.length) {
      const ch = inner[pos]!;
      if (quote) {
        if (ch === quote) quote = null;
        pos++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        pos++;
      } else if (/\s/.test(ch)) {
        // Check if this is whitespace around '=' (e.g. attr = "val")
        let look = pos;
        while (look < inner.length && /\s/.test(inner[look]!)) look++;
        if (inner[look] === "=") {
          pos = look + 1;
          while (pos < inner.length && /\s/.test(inner[pos]!)) pos++;
          continue;
        }
        break;
      } else {
        pos++;
      }
    }
    const token = inner.slice(attrStart, pos).trim();
    if (token) attrs.push(token);
  }

  const attrPart = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
  const formatted = selfClosing ? `<${name}${attrPart} />` : `<${name}${attrPart}>`;
  return { name, formatted };
}

function tokenizePscadXml(content: string): PscadXmlToken[] {
  const tokens: PscadXmlToken[] = [];
  const len = content.length;
  let pos = 0;

  while (pos < len) {
    if (content[pos] === "<") {
      if (content.startsWith("<![CDATA[", pos)) {
        const endIdx = content.indexOf("]]>", pos + 9);
        const end = endIdx === -1 ? len : endIdx + 3;
        tokens.push({ kind: "cdata", raw: content.slice(pos, end) });
        pos = end;
        continue;
      }
      if (content.startsWith("<!--", pos)) {
        const endIdx = content.indexOf("-->", pos + 4);
        const end = endIdx === -1 ? len : endIdx + 3;
        tokens.push({ kind: "comment", raw: content.slice(pos, end) });
        pos = end;
        continue;
      }
      if (content.startsWith("<?", pos)) {
        const endIdx = content.indexOf("?>", pos + 2);
        const end = endIdx === -1 ? len : endIdx + 2;
        tokens.push({ kind: "pi", raw: content.slice(pos, end) });
        pos = end;
        continue;
      }
      if (content.startsWith("<!", pos)) {
        let i = pos + 2;
        let quote: string | null = null;
        let bracketDepth = 0;
        while (i < len) {
          const ch = content[i]!;
          if (quote) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === "[") {
            bracketDepth++;
          } else if (ch === "]" && bracketDepth > 0) {
            bracketDepth--;
          } else if (ch === ">" && bracketDepth === 0) {
            i++;
            break;
          }
          i++;
        }
        tokens.push({ kind: "doctype", raw: content.slice(pos, i) });
        pos = i;
        continue;
      }
      if (content.startsWith("</", pos)) {
        const gt = content.indexOf(">", pos + 2);
        const end = gt === -1 ? len : gt + 1;
        const raw = content.slice(pos, end);
        const name = raw.slice(2, gt === -1 ? undefined : -1).trim();
        tokens.push({ kind: "close", name, raw });
        pos = end;
        continue;
      }

      // Opening or self-closing tag — scan respecting quoted attribute values
      let i = pos + 1;
      let quote: string | null = null;
      while (i < len) {
        const ch = content[i]!;
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          i++;
          break;
        }
        i++;
      }
      const raw = content.slice(pos, i);
      if (!raw.endsWith(">")) {
        tokens.push({ kind: "text", raw });
        pos = i;
        continue;
      }
      const selfClosing = raw.endsWith("/>");
      const { name, formatted } = normalizeXmlOpenTag(raw, selfClosing);
      tokens.push({ kind: "open", name, raw: formatted, selfClosing });
      pos = i;
    } else {
      const nextLt = content.indexOf("<", pos);
      const end = nextLt === -1 ? len : nextLt;
      tokens.push({ kind: "text", raw: content.slice(pos, end) });
      pos = end;
    }
  }

  return tokens;
}

/**
 * Formats a PSCAD XML document (`.pscx`, `.pslx`, `.pswx`, `.psmx`) with clean 2-space
 * indentation while preserving attributes, CDATA blocks, XML comments, DOCTYPE declarations,
 * and `<?xml ...?>` processing instructions.
 */
export function formatPscadDocument(content: string): string {
  if (!content || content.trim().length === 0) return content;

  const normalizedInput = content.replace(/\r\n?/g, "\n");
  const hadTrailingNewline = normalizedInput.endsWith("\n");
  const tokens = tokenizePscadXml(normalizedInput);
  const lines: string[] = [];
  let depth = 0;

  const isBlankText = (t: PscadXmlToken | undefined): boolean =>
    t !== undefined && t.kind === "text" && t.raw.trim().length === 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const indent = "  ".repeat(depth);

    if (tok.kind === "pi" || tok.kind === "doctype") {
      lines.push(`${indent}${tok.raw.trim()}`);
      continue;
    }

    if (tok.kind === "comment") {
      lines.push(`${indent}${tok.raw.trim()}`);
      continue;
    }

    if (tok.kind === "cdata") {
      lines.push(`${indent}${tok.raw}`);
      continue;
    }

    if (tok.kind === "text") {
      const trimmed = tok.raw.trim();
      if (trimmed.length > 0) {
        lines.push(`${indent}${trimmed}`);
      }
      continue;
    }

    if (tok.kind === "close") {
      depth = Math.max(0, depth - 1);
      lines.push(`${"  ".repeat(depth)}</${tok.name}>`);
      continue;
    }

    if (tok.kind !== "open") {
      continue;
    }

    if (tok.selfClosing) {
      lines.push(`${indent}${tok.raw}`);
      continue;
    }

    // Fold leaf elements cleanly onto a single line (or preserve verbatim CDATA/multiline text)
    const t1 = tokens[i + 1];
    const t2 = tokens[i + 2];
    const t3 = tokens[i + 3];
    const t4 = tokens[i + 4];

    // <tag></tag>
    if (t1 && t1.kind === "close" && t1.name === tok.name) {
      lines.push(`${indent}${tok.raw}</${t1.name}>`);
      i += 1;
      continue;
    }

    // <tag>   </tag>
    if (isBlankText(t1) && t2 && t2.kind === "close" && t2.name === tok.name) {
      lines.push(`${indent}${tok.raw}</${t2.name}>`);
      i += 2;
      continue;
    }

    // <tag>text</tag>
    if (t1 && t1.kind === "text" && t2 && t2.kind === "close" && t2.name === tok.name) {
      if (!t1.raw.includes("\n")) {
        lines.push(`${indent}${tok.raw}${t1.raw.trim()}</${t2.name}>`);
      } else {
        lines.push(`${indent}${tok.raw}${t1.raw}</${t2.name}>`);
      }
      i += 2;
      continue;
    }

    // <tag><![CDATA[...]]></tag> (with optional surrounding whitespace)
    if (t1 && t1.kind === "cdata" && t2 && t2.kind === "close" && t2.name === tok.name) {
      lines.push(`${indent}${tok.raw}${t1.raw}</${t2.name}>`);
      i += 2;
      continue;
    }
    if (isBlankText(t1) && t2 && t2.kind === "cdata" && t3 && t3.kind === "close" && t3.name === tok.name) {
      lines.push(`${indent}${tok.raw}${t2.raw}</${t3.name}>`);
      i += 3;
      continue;
    }
    if (t1 && t1.kind === "cdata" && isBlankText(t2) && t3 && t3.kind === "close" && t3.name === tok.name) {
      lines.push(`${indent}${tok.raw}${t1.raw}</${t3.name}>`);
      i += 3;
      continue;
    }
    if (
      isBlankText(t1) &&
      t2 &&
      t2.kind === "cdata" &&
      isBlankText(t3) &&
      t4 &&
      t4.kind === "close" &&
      t4.name === tok.name
    ) {
      lines.push(`${indent}${tok.raw}${t2.raw}</${t4.name}>`);
      i += 4;
      continue;
    }

    lines.push(`${indent}${tok.raw}`);
    depth++;
  }

  const out = lines.join("\n");
  return hadTrailingNewline ? `${out}\n` : out;
}
