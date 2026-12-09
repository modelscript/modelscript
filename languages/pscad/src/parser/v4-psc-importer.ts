// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Legacy PSCAD V4 `.psc` (case) and `.psl` (library) text-format importer.
 *
 * Detects PSCAD V4 ASCII project/library files, translates them into valid V5
 * `.pscx` / `.pslx` XML, and delegates to `parsePscx` to produce a typed
 * `PscxProject` compatible with `extractEmtNetlist`, `EmtSolver`, and LSP tools.
 */

import type { Point2D, PortKind, PscxProject } from "../types.js";
import { parsePscx } from "./pscx-parser.js";

interface V4PortIr {
  name: string;
  x: number;
  y: number;
  kind: PortKind;
  dim: number;
}

interface V4FormParamIr {
  name: string;
  defaultValue: string;
  type: string;
  unit?: string | undefined;
  desc?: string | undefined;
  min?: string | undefined;
  max?: string | undefined;
  cond?: string | undefined;
}

interface V4ScriptIr {
  name: string;
  content: string;
}

interface V4ComponentIr {
  id: string;
  defn: string;
  instanceName?: string | undefined;
  x: number;
  y: number;
  w?: number | undefined;
  h?: number | undefined;
  z?: number | undefined;
  orient?: number | undefined;
  disabled?: boolean | undefined;
  params: Map<string, string>;
  ports: V4PortIr[];
}

interface V4WireIr {
  id: string;
  vertices: Point2D[];
}

interface V4BusIr {
  id: string;
  name: string;
  x: number;
  y: number;
  length?: number | undefined;
  vbase?: number | undefined;
  phases: number;
  vertices: Point2D[];
}

interface V4StickyIr {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}

interface V4LineIr {
  id: string;
  classId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string | undefined;
}

interface V4SchematicIr {
  components: V4ComponentIr[];
  wires: V4WireIr[];
  buses: V4BusIr[];
  stickies: V4StickyIr[];
  lines: V4LineIr[];
}

interface V4DefinitionIr {
  name: string;
  id: string;
  classId: string;
  type?: string | undefined;
  description?: string | undefined;
  ports: V4PortIr[];
  parameters: V4FormParamIr[];
  scripts: V4ScriptIr[];
  schematic?: V4SchematicIr | undefined;
}

interface V4ProjectIr {
  name: string;
  version: string;
  projectType: "case" | "library";
  explicitType: boolean;
  settings: Map<string, string>;
  linkedLibraries: string[];
  globalSubstitutions: Map<string, string>;
  definitions: V4DefinitionIr[];
  topLevelSchematic: V4SchematicIr;
}

function createEmptySchematic(): V4SchematicIr {
  return {
    components: [],
    wires: [],
    buses: [],
    stickies: [],
    lines: [],
  };
}

function schematicHasItems(s: V4SchematicIr): boolean {
  return (
    s.components.length > 0 || s.wires.length > 0 || s.buses.length > 0 || s.stickies.length > 0 || s.lines.length > 0
  );
}

function escapeXmlAttr(value: string | undefined): string {
  return (value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unquote(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * Strips `!` and `//` comments outside quotes from a V4 line.
 */
function stripV4Comment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "!") {
      return line.slice(0, i);
    }
    if (ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  const trimmed = line.trim();
  if (trimmed.startsWith("#") && !/^#[0-9a-fA-F]{6,8}\b/.test(trimmed)) {
    return "";
  }
  return line;
}

function lineIndent(rawLine: string): number {
  let count = 0;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]!;
    if (ch === " ") count++;
    else if (ch === "\t") count += 2;
    else break;
  }
  return count;
}

function findUnquotedChar(text: string, target: string): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === target) return i;
  }
  return -1;
}

function isEndMarker(trimmed: string): boolean {
  return /^(?:END|END[-_](?:SECTION|DEFINITION|SCHEMATIC|GRAPHIC|SETTINGS|PARAMLIST|PARAMETERS|PORTS|SUBST|SUBSTITUTIONS|SCRIPT|USERCMP|COMPONENT|WIRE|BUS|FORM))\b/i.test(
    trimmed,
  );
}

const TOP_LEVEL_SECTION_RE =
  /^(?:PSCAD(?:\s|$|:)|DATA-FORMAT(?:\s*:|\s*=|\s+)|SECTION\s*:|SETTINGS\s*:|GLOBAL[-_]?SUBSTITUTIONS\s*:|SUBST(?:ITUTIONS)?\s*:|DEPENDENCIES\s*:|LIBRARIES\s*:|DEFINITION\s*:|USERCMPDEFN\s*:|SCHEMATIC\s*:)/i;

const SCHEMATIC_ITEM_RE =
  /^(?:USERCMP|COMPONENT|USER|WIRE\s+ORTHOGONAL|WIREORTHOGONAL|WIRE|BUS|STICKY|NOTE|LINE)\s*(?::|,|\s|$)/i;

function isSchematicItemLine(trimmed: string): boolean {
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(trimmed)) return false;
  return SCHEMATIC_ITEM_RE.test(trimmed);
}

const DEFINITION_SUBSECTION_RE =
  /^(?:DESCRIPTION|DESC|PORT|PORTS|PARAMLIST|PARAMETERS|FORM|SCHEMATIC|GRAPHIC|SCRIPT|BRANCH|FORTRAN|DSDYN|DSOUT|C|FLYBY|CHECKS)\s*:/i;

interface BlockReadResult {
  bodyLines: string[];
  inlineTail: string;
  nextIndex: number;
}

/**
 * Reads a block starting at `headerIdx`. Supports:
 * 1) `{ ... }` brace blocks (either on the header line or the following line),
 * 2) `END*` terminated blocks, or
 * 3) Implicit termination when encountering a peer/outer keyword or lower indentation.
 */
function readV4Block(
  lines: string[],
  headerIdx: number,
  headerTextAfterKeyword: string,
  stopPredicate: (trimmed: string, rawLine: string) => boolean,
): BlockReadResult {
  const bracePos = findUnquotedChar(headerTextAfterKeyword, "{");
  if (bracePos >= 0) {
    const inlineTail = headerTextAfterKeyword.slice(0, bracePos).trim();
    const firstRemainder = headerTextAfterKeyword.slice(bracePos + 1);
    return collectBracedBlock(lines, headerIdx + 1, inlineTail, firstRemainder);
  }

  // Look ahead for a standalone `{` on the next non-blank/non-comment line
  let look = headerIdx + 1;
  while (look < lines.length) {
    const c = stripV4Comment(lines[look]!).trim();
    if (c === "") {
      look++;
      continue;
    }
    if (c.startsWith("{")) {
      return collectBracedBlock(lines, look + 1, headerTextAfterKeyword.trim(), c.slice(1));
    }
    break;
  }

  const baseIndent = lineIndent(lines[headerIdx]!);
  const bodyLines: string[] = [];
  let i = headerIdx + 1;
  while (i < lines.length) {
    const raw = lines[i]!;
    const cleaned = stripV4Comment(raw);
    const trimmed = cleaned.trim();
    if (trimmed === "") {
      bodyLines.push("");
      i++;
      continue;
    }
    if (trimmed === "}") {
      break;
    }
    if (isEndMarker(trimmed)) {
      i++;
      break;
    }
    const ind = lineIndent(raw);
    if (ind <= baseIndent && stopPredicate(trimmed, raw)) {
      break;
    }
    if (TOP_LEVEL_SECTION_RE.test(trimmed) && stopPredicate(trimmed, raw)) {
      break;
    }
    bodyLines.push(cleaned);
    i++;
  }

  return {
    bodyLines,
    inlineTail: headerTextAfterKeyword.trim(),
    nextIndex: i,
  };
}

function collectBracedBlock(
  lines: string[],
  startIdx: number,
  inlineTail: string,
  firstRemainder: string,
): BlockReadResult {
  const bodyLines: string[] = [];
  let depth = 1;

  const processFragment = (frag: string): boolean => {
    let quote: string | null = null;
    let closeAt = -1;
    for (let k = 0; k < frag.length; k++) {
      const ch = frag[k]!;
      if (quote) {
        if (ch === quote && frag[k - 1] !== "\\") quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          closeAt = k;
          break;
        }
      }
    }
    if (closeAt >= 0) {
      const before = frag.slice(0, closeAt).trim();
      if (before) bodyLines.push(before);
      return true;
    }
    if (frag.trim() !== "") bodyLines.push(frag);
    return false;
  };

  if (firstRemainder.trim() !== "") {
    if (processFragment(firstRemainder)) {
      return { bodyLines, inlineTail, nextIndex: startIdx };
    }
  }

  let i = startIdx;
  while (i < lines.length) {
    const cleaned = stripV4Comment(lines[i]!);
    i++;
    if (processFragment(cleaned)) {
      break;
    }
  }
  return { bodyLines, inlineTail, nextIndex: i };
}

/**
 * Extracts `key=value` attributes (handling quotes, brackets, and `(x, y)` pairs)
 * and returns any remaining positional tokens.
 */
function parseAttrsAndRest(text: string): { attrs: Map<string, string>; rest: string } {
  const attrs = new Map<string, string>();
  const restParts: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    while (i < n && /\s/.test(text[i]!)) i++;
    if (i >= n) break;

    // Check for key=value where key is identifier
    const slice = text.slice(i);
    const kvMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*/.exec(slice);
    if (kvMatch) {
      const key = kvMatch[1]!;
      i += kvMatch[0].length;
      let val = "";
      if (i < n && (text[i] === '"' || text[i] === "'")) {
        const q = text[i]!;
        i++;
        const start = i;
        while (i < n && !(text[i] === q && text[i - 1] !== "\\")) i++;
        val = text.slice(start, i);
        if (i < n && text[i] === q) i++;
      } else if (i < n && (text[i] === "(" || text[i] === "[")) {
        const open = text[i]!;
        const close = open === "(" ? ")" : "]";
        const start = i;
        while (i < n && text[i] !== close) i++;
        if (i < n && text[i] === close) i++;
        val = text.slice(start, i);
      } else {
        const start = i;
        while (i < n && !/\s/.test(text[i]!)) i++;
        val = text.slice(start, i);
        // Include trailing `[unit]` if separated by a single space
        const rem = text.slice(i);
        const unitMatch = /^\s+(\[[^\]]*\])/.exec(rem);
        if (unitMatch) {
          val = `${val} ${unitMatch[1]!}`;
          i += unitMatch[0].length;
        }
      }
      attrs.set(key.toLowerCase(), val);
      continue;
    }

    // Positional token (keep quoted strings or parenthesized tuples intact)
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i]!;
      const start = i;
      i++;
      while (i < n && !(text[i] === q && text[i - 1] !== "\\")) i++;
      if (i < n && text[i] === q) i++;
      restParts.push(text.slice(start, i));
    } else if (text[i] === "(" || text[i] === "[") {
      const open = text[i]!;
      const close = open === "(" ? ")" : "]";
      const start = i;
      while (i < n && text[i] !== close) i++;
      if (i < n && text[i] === close) i++;
      restParts.push(text.slice(start, i));
    } else {
      const start = i;
      while (i < n && !/\s/.test(text[i]!)) i++;
      restParts.push(text.slice(start, i));
    }
  }

  return { attrs, rest: restParts.join(" ") };
}

/**
 * Parses a `key = value` or `key: value` assignment line.
 */
function parseKeyValueLine(line: string): { key: string; value: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // Strip optional leading PARAM:
  const body = trimmed.replace(/^PARAM\s*:\s*/i, "");
  const eqIdx = findUnquotedChar(body, "=");
  const colonIdx = findUnquotedChar(body, ":");

  let sepIdx = -1;
  if (eqIdx > 0 && colonIdx > 0) sepIdx = Math.min(eqIdx, colonIdx);
  else if (eqIdx > 0) sepIdx = eqIdx;
  else if (colonIdx > 0) sepIdx = colonIdx;

  if (sepIdx <= 0) return null;
  const key = body.slice(0, sepIdx).trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) return null;
  const rawVal = body.slice(sepIdx + 1).trim();
  return { key, value: unquote(rawVal) };
}

function parsePointsFromText(text: string): Point2D[] {
  const pts: Point2D[] = [];
  const tupleRe = /[([]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[,\s]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[)\]]/g;
  let m: RegExpExecArray | null;
  while ((m = tupleRe.exec(text)) !== null) {
    const x = Number(m[1]);
    const y = Number(m[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y });
  }
  if (pts.length > 0) return pts;

  // Fallback: flat numeric pairs `x1 y1 x2 y2 ...` or `x1, y1, x2, y2`
  const cleaned = text.replace(/->/g, " ").replace(/,/g, " ").trim();
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const nums: number[] = [];
  for (const tok of tokens) {
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
      nums.push(Number(tok));
    }
  }
  for (let k = 0; k + 1 < nums.length; k += 2) {
    pts.push({ x: nums[k]!, y: nums[k + 1]! });
  }
  return pts;
}

function parsePointTuple(raw: string | undefined): Point2D | undefined {
  if (!raw) return undefined;
  const pts = parsePointsFromText(raw);
  return pts[0];
}

function normalizeUnitTimeUs(rawVal: string, defaultUnit: "us" | "s"): string {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:\[([^\]]+)\])?/.exec(rawVal.trim());
  if (!m) return rawVal.trim();
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return rawVal.trim();
  const unit = (m[2] ?? defaultUnit).trim().toLowerCase();
  if (defaultUnit === "us") {
    if (unit === "s" || unit === "sec") return String(num * 1e6);
    if (unit === "ms" || unit === "msec") return String(num * 1e3);
    return String(num);
  }
  // defaultUnit === "s"
  if (unit === "ms" || unit === "msec") return String(num * 1e-3);
  if (unit === "us" || unit === "usec") return String(num * 1e-6);
  return String(num);
}

function normalizeSettingEntry(key: string, value: string, out: Map<string, string>): void {
  const lower = key.toLowerCase();
  if (lower === "time_step" || lower === "timestep") {
    out.set("time_step", normalizeUnitTimeUs(value, "us"));
  } else if (lower === "sample_step" || lower === "plot_step" || lower === "plotstep") {
    out.set("sample_step", normalizeUnitTimeUs(value, "us"));
  } else if (lower === "time_duration" || lower === "duration") {
    out.set("time_duration", normalizeUnitTimeUs(value, "s"));
  } else if (lower === "frequency" || lower === "f_base" || lower === "freq" || lower === "f") {
    const numMatch = /^([+-]?(?:\d+\.?\d*|\.\d+))/.exec(value.trim());
    out.set("Frequency", numMatch ? numMatch[1]! : value.trim());
  } else if (lower === "starttype" || lower === "start_type") {
    const vLower = value.trim().toLowerCase();
    out.set("StartType", vLower === "1" || vLower === "snapshot" || vLower === "true" ? "1" : "0");
  } else if (lower === "startup_filename" || lower === "snapshot_filename") {
    out.set("startup_filename", value.trim());
  } else if (lower === "enable_cda" || lower === "cda" || lower === "chatter_elimination") {
    const vLower = value.trim().toLowerCase();
    out.set("enable_cda", vLower === "1" || vLower === "true" ? "1" : "0");
  } else {
    out.set(key, value);
  }
}

function parseSettingsLines(lines: string[], ir: V4ProjectIr): void {
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const kv = parseKeyValueLine(trimmed);
    if (kv) {
      const kLower = kv.key.toLowerCase();
      if (kLower === "name" || kLower === "project") {
        if (ir.name === "Untitled" && kv.value) ir.name = kv.value;
      } else if (kLower === "type" || kLower === "target") {
        ir.projectType = kv.value.toLowerCase().includes("lib") ? "library" : "case";
        ir.explicitType = true;
      } else if (kLower === "version" || kLower === "data-format") {
        if (kv.value) ir.version = kv.value;
      } else {
        normalizeSettingEntry(kv.key, kv.value, ir.settings);
      }
      continue;
    }
    // Space-separated fallback: `time_duration 0.5`
    const wsMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s+(.+)$/.exec(trimmed);
    if (wsMatch) {
      normalizeSettingEntry(wsMatch[1]!, unquote(wsMatch[2]!), ir.settings);
    }
  }
}

function parseSubstitutionsLines(lines: string[], target: Map<string, string>): void {
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const kv = parseKeyValueLine(trimmed);
    if (kv) {
      target.set(kv.key, kv.value);
      continue;
    }
    const wsMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(trimmed);
    if (wsMatch) {
      target.set(wsMatch[1]!, unquote(wsMatch[2]!));
    }
  }
}

function parsePortLine(line: string): V4PortIr | null {
  const cleaned = line
    .trim()
    .replace(/^PORT\s*:\s*/i, "")
    .trim();
  if (!cleaned) return null;

  // Comma-separated PSCAD V4 style: `name, x, y, mode, dim, electype` or `name, x, y, kind, dim`
  if (cleaned.includes(",") && !cleaned.includes("(") && !cleaned.includes("=") && !cleaned.includes("[")) {
    const parts = cleaned.split(",").map((p) => unquote(p.trim()));
    if (parts.length >= 3 && parts[0]) {
      const name = parts[0];
      const x = Number(parts[1]) || 0;
      const y = Number(parts[2]) || 0;
      let kind: PortKind = "electrical";
      let dim = 1;
      if (parts[3]) {
        const p3 = parts[3].toLowerCase();
        if (p3 === "signal" || p3 === "control") kind = p3;
        else if (p3 === "electrical") kind = "electrical";
        else if (p3 === "1" || p3 === "2") kind = "signal";
        else if (p3 === "3") kind = "electrical";
      }
      if (parts[4]) {
        const d = parseInt(parts[4], 10);
        if (Number.isFinite(d) && d > 0) dim = d;
      }
      if (parts[5]) {
        const elec = parts[5].trim();
        if (elec === "0") kind = "signal";
        else if (elec === "1") kind = "electrical";
      }
      return { name, x, y, kind, dim };
    }
  }

  const { attrs, rest } = parseAttrsAndRest(cleaned);
  let name = attrs.get("name") ? unquote(attrs.get("name")!) : undefined;
  let x = attrs.has("x") ? Number(attrs.get("x")) : NaN;
  let y = attrs.has("y") ? Number(attrs.get("y")) : NaN;

  const posTuple = parsePointTuple(attrs.get("pos") ?? attrs.get("position"));
  if (posTuple) {
    if (isNaN(x)) x = posTuple.x;
    if (isNaN(y)) y = posTuple.y;
  }

  let kind: PortKind | undefined;
  const kindAttr = attrs.get("kind")?.toLowerCase();
  if (kindAttr === "electrical" || kindAttr === "signal" || kindAttr === "control") {
    kind = kindAttr;
  } else if (attrs.has("electype")) {
    const et = attrs.get("electype")!.toLowerCase();
    kind = et === "0" || et === "signal" ? "signal" : "electrical";
  } else if (attrs.has("mode")) {
    const mode = attrs.get("mode")!.trim();
    kind = mode === "3" ? "electrical" : "signal";
  }

  let dim = attrs.has("dim") ? parseInt(attrs.get("dim")!, 10) : NaN;

  // Extract inline `(x, y)` tuple from remaining positional tokens
  let remaining = rest;
  const tupleMatch = /[([]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[,\s]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[)\]]/.exec(remaining);
  if (tupleMatch) {
    if (isNaN(x)) x = Number(tupleMatch[1]);
    if (isNaN(y)) y = Number(tupleMatch[2]);
    remaining = `${remaining.slice(0, tupleMatch.index)} ${remaining.slice(tupleMatch.index + tupleMatch[0].length)}`;
  }

  const tokens = remaining
    .replace(/,/g, " ")
    .split(/\s+/)
    .map((t) => unquote(t))
    .filter(Boolean);

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === "electrical" || lower === "signal" || lower === "control") {
      kind ??= lower;
    } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
      const num = Number(tok);
      if (isNaN(x)) x = num;
      else if (isNaN(y)) y = num;
      else if (isNaN(dim)) dim = Math.trunc(num);
    } else if (!name) {
      name = tok.replace(/:$/, "");
    }
  }

  if (!name) return null;
  return {
    name,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    kind: kind ?? "electrical",
    dim: Number.isFinite(dim) && dim > 0 ? dim : 1,
  };
}

function parseFormParamLine(line: string): V4FormParamIr | null {
  const cleaned = line
    .trim()
    .replace(/^PARAM(?:ETER)?\s*:\s*/i, "")
    .trim();
  if (!cleaned) return null;

  const { attrs, rest } = parseAttrsAndRest(cleaned);
  let name = attrs.get("name") ? unquote(attrs.get("name")!) : undefined;
  let defaultValue = attrs.get("default") ?? attrs.get("value");
  const type = attrs.get("type") ?? "Real";
  const unit = attrs.get("unit");
  const desc = attrs.get("desc") ?? attrs.get("description") ?? attrs.get("label");
  const min = attrs.get("min");
  const max = attrs.get("max");
  const cond = attrs.get("cond");

  if (rest) {
    const kv = parseKeyValueLine(rest);
    if (kv) {
      name ??= kv.key;
      defaultValue ??= kv.value;
    } else {
      // Check `Name = DefaultValue` where attributes were already stripped
      const toks = rest.split(/\s+/).filter(Boolean);
      if (!name && toks[0]) {
        name = unquote(toks[0]);
        if (defaultValue === undefined && toks[1]) {
          defaultValue = unquote(toks.slice(1).join(" "));
        }
      }
    }
  } else if (!name) {
    // Edge case: `K = 1.0` was consumed as an attribute in `parseAttrsAndRest`!
    for (const [k, v] of attrs) {
      if (!["type", "unit", "desc", "description", "label", "min", "max", "cond", "default", "value"].includes(k)) {
        // Re-extract original casing from `cleaned`
        const origRe = new RegExp(`\\b(${k})\\s*=`, "i");
        const origM = origRe.exec(cleaned);
        name = origM ? origM[1]! : k;
        defaultValue = unquote(v);
        break;
      }
    }
  }

  if (!name) return null;
  return {
    name,
    defaultValue: defaultValue ?? "",
    type,
    ...(unit ? { unit } : {}),
    ...(desc ? { desc } : {}),
    ...(min ? { min } : {}),
    ...(max ? { max } : {}),
    ...(cond ? { cond } : {}),
  };
}

function parseOrientRotationMirror(attrs: Map<string, string>, fallbackOrient?: number): number | undefined {
  if (attrs.has("orient")) {
    const o = parseInt(attrs.get("orient")!, 10);
    if (Number.isFinite(o)) return o;
  }
  const hasRot = attrs.has("rotation") || attrs.has("rot");
  const hasMirror = attrs.has("mirror");
  if (!hasRot && !hasMirror) return fallbackOrient;
  const rotDeg = parseFloat(attrs.get("rotation") ?? attrs.get("rot") ?? "0") || 0;
  const mirrorRaw = (attrs.get("mirror") ?? "").toLowerCase();
  const mirror = mirrorRaw === "true" || mirrorRaw === "1";
  const steps = Math.round((((rotDeg % 360) + 360) % 360) / 90) % 4;
  return (mirror ? 4 : 0) + steps;
}

function parseSchematicLines(lines: string[], state: { nextId: number }): V4SchematicIr {
  const sch = createEmptySchematic();
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const cleaned = stripV4Comment(raw);
    const trimmed = cleaned.trim();
    if (!trimmed || isEndMarker(trimmed) || trimmed === "}") {
      i++;
      continue;
    }

    // 1. UserCmp / Component / User
    const cmpMatch = /^(?:USERCMP|COMPONENT|USER)\s*(?::|,|\s|$)(.*)$/i.exec(trimmed);
    if (cmpMatch && isSchematicItemLine(trimmed)) {
      const tail = cmpMatch[1] ?? "";
      const block = readV4Block(lines, i, tail, (t) => isSchematicItemLine(t));
      const comp = parseComponentBlock(block.inlineTail, block.bodyLines, state);
      sch.components.push(comp);
      i = block.nextIndex;
      continue;
    }

    // 2. Wire / Wire Orthogonal / WireOrthogonal
    const wireMatch = /^(?:WIRE\s+ORTHOGONAL|WIREORTHOGONAL|WIRE)\s*(?::|,|\s|$)(.*)$/i.exec(trimmed);
    if (wireMatch && isSchematicItemLine(trimmed)) {
      const tail = wireMatch[1] ?? "";
      const block = readV4Block(lines, i, tail, (t) => isSchematicItemLine(t));
      const wire = parseWireBlock(block.inlineTail, block.bodyLines, state);
      if (wire) sch.wires.push(wire);
      i = block.nextIndex;
      continue;
    }

    // 3. Bus
    const busMatch = /^BUS\s*(?::|,|\s|$)(.*)$/i.exec(trimmed);
    if (busMatch && isSchematicItemLine(trimmed)) {
      const tail = busMatch[1] ?? "";
      const block = readV4Block(lines, i, tail, (t) => isSchematicItemLine(t));
      const bus = parseBusBlock(block.inlineTail, block.bodyLines, state);
      sch.buses.push(bus);
      i = block.nextIndex;
      continue;
    }

    // 4. Sticky / Note
    const stickyMatch = /^(?:STICKY|NOTE)\s*(?::|\s|$)(.*)$/i.exec(trimmed);
    if (stickyMatch && isSchematicItemLine(trimmed)) {
      const tail = stickyMatch[1] ?? "";
      const block = readV4Block(lines, i, tail, (t) => isSchematicItemLine(t));
      const { attrs, rest } = parseAttrsAndRest(block.inlineTail);
      const pos = parsePointTuple(attrs.get("pos")) ?? {
        x: Number(attrs.get("x")) || 0,
        y: Number(attrs.get("y")) || 0,
      };
      const text =
        block.bodyLines
          .map((l) => l.trim())
          .filter(Boolean)
          .join("\n") || unquote(attrs.get("text") ?? rest);
      if (text) {
        sch.stickies.push({
          id: attrs.get("id") ?? `sticky_${state.nextId++}`,
          x: pos.x,
          y: pos.y,
          w: Number(attrs.get("w")) || 200,
          h: Number(attrs.get("h")) || 80,
          text,
        });
      }
      i = block.nextIndex;
      continue;
    }

    // 5. Divider Line
    const lineMatch = /^LINE\s*(?::|\s|$)(.*)$/i.exec(trimmed);
    if (lineMatch) {
      const tail = lineMatch[1] ?? "";
      const { attrs } = parseAttrsAndRest(tail);
      sch.lines.push({
        id: attrs.get("id") ?? `line_${state.nextId++}`,
        classId: attrs.get("classid") ?? "Divider",
        x: Number(attrs.get("x")) || 0,
        y: Number(attrs.get("y")) || 0,
        w: Number(attrs.get("w")) || 0,
        h: Number(attrs.get("h")) || 0,
        ...(attrs.has("color") ? { color: attrs.get("color")! } : {}),
      });
      i++;
      continue;
    }

    i++;
  }

  return sch;
}

function parseComponentBlock(inlineTail: string, bodyLines: string[], state: { nextId: number }): V4ComponentIr {
  let id: string | undefined;
  let defn: string | undefined;
  let instanceName: string | undefined;
  let x = 0;
  let y = 0;
  let w: number | undefined;
  let h: number | undefined;
  let z: number | undefined;
  let orient: number | undefined;
  let disabled = false;
  const params = new Map<string, string>();
  const ports: V4PortIr[] = [];

  // Handle comma-separated PSCAD V4 header: `id, defn, x, y [, w, h, orient]` or `defn, id, x, y`
  if (inlineTail.includes(",") && !inlineTail.includes("(") && !inlineTail.includes("=")) {
    const parts = inlineTail
      .split(",")
      .map((p) => unquote(p.trim()))
      .filter(Boolean);
    if (parts.length >= 2) {
      const p0IsNum = /^\d+$/.test(parts[0]!);
      if (p0IsNum && !/^\d+$/.test(parts[1]!)) {
        id = parts[0];
        defn = parts[1];
      } else {
        defn = parts[0];
        id = parts[1];
      }
      if (parts[2] !== undefined) x = Number(parts[2]) || 0;
      if (parts[3] !== undefined) y = Number(parts[3]) || 0;
      if (parts[4] !== undefined && Number.isFinite(Number(parts[4]))) w = Number(parts[4]);
      if (parts[5] !== undefined && Number.isFinite(Number(parts[5]))) h = Number(parts[5]);
      if (parts[6] !== undefined && Number.isFinite(Number(parts[6]))) orient = Number(parts[6]);
    }
  } else {
    const { attrs, rest } = parseAttrsAndRest(inlineTail);
    id = attrs.get("id") ? unquote(attrs.get("id")!) : undefined;
    defn = attrs.get("defn") ?? attrs.get("type");
    instanceName = attrs.get("name") ? unquote(attrs.get("name")!) : undefined;
    if (attrs.has("x")) x = Number(attrs.get("x")) || 0;
    if (attrs.has("y")) y = Number(attrs.get("y")) || 0;
    const pos = parsePointTuple(attrs.get("pos") ?? attrs.get("position"));
    if (pos) {
      if (!attrs.has("x")) x = pos.x;
      if (!attrs.has("y")) y = pos.y;
    }
    if (attrs.has("w")) w = Number(attrs.get("w"));
    if (attrs.has("h")) h = Number(attrs.get("h"));
    if (attrs.has("z")) z = Number(attrs.get("z"));
    orient = parseOrientRotationMirror(attrs);
    const disAttr = (attrs.get("disable") ?? attrs.get("disabled") ?? "").toLowerCase();
    if (disAttr === "true" || disAttr === "1") disabled = true;

    if (rest) {
      let rem = rest;
      const tupleMatch = /[([]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[,\s]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[)\]]/.exec(rem);
      if (tupleMatch) {
        if (!attrs.has("x")) x = Number(tupleMatch[1]) || 0;
        if (!attrs.has("y")) y = Number(tupleMatch[2]) || 0;
        rem = `${rem.slice(0, tupleMatch.index)} ${rem.slice(tupleMatch.index + tupleMatch[0].length)}`;
      }
      const toks = rem
        .replace(/\bat\b/gi, " ")
        .split(/\s+/)
        .map((t) => unquote(t))
        .filter(Boolean);
      for (const tok of toks) {
        if (!defn && !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
          defn = tok;
        }
      }
    }
  }

  let inParamSection = false;
  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^(?:PARAMLIST|PARAMETERS)\s*:/i.test(trimmed)) {
      inParamSection = true;
      continue;
    }
    if (isEndMarker(trimmed)) {
      inParamSection = false;
      continue;
    }
    if (/^PORT\s*:/i.test(trimmed)) {
      const p = parsePortLine(trimmed);
      if (p) ports.push(p);
      continue;
    }

    const kv = parseKeyValueLine(trimmed);
    if (!kv) continue;
    const lowerKey = kv.key.toLowerCase();
    const isExplicitParam = /^PARAM\s*:/i.test(trimmed) || inParamSection;

    if (!isExplicitParam) {
      if (lowerKey === "id") {
        id = kv.value;
        continue;
      }
      if (lowerKey === "defn" || lowerKey === "definition" || lowerKey === "type") {
        defn ??= kv.value;
        continue;
      }
      if (lowerKey === "x") {
        x = Number(kv.value) || 0;
        continue;
      }
      if (lowerKey === "y") {
        y = Number(kv.value) || 0;
        continue;
      }
      if (lowerKey === "pos" || lowerKey === "position") {
        const pt = parsePointTuple(kv.value);
        if (pt) {
          x = pt.x;
          y = pt.y;
        }
        continue;
      }
      if (lowerKey === "w" || lowerKey === "width") {
        w = Number(kv.value);
        continue;
      }
      if (lowerKey === "h" || lowerKey === "height") {
        h = Number(kv.value);
        continue;
      }
      if (lowerKey === "z") {
        z = Number(kv.value);
        continue;
      }
      if (lowerKey === "orient") {
        const o = parseInt(kv.value, 10);
        if (Number.isFinite(o)) orient = o;
        continue;
      }
      if (lowerKey === "rotation" || lowerKey === "rot") {
        const deg = parseFloat(kv.value) || 0;
        const mirrorBit = orient !== undefined && orient >= 4 ? 4 : 0;
        orient = mirrorBit + (Math.round((((deg % 360) + 360) % 360) / 90) % 4);
        continue;
      }
      if (lowerKey === "mirror") {
        const m = kv.value.toLowerCase() === "true" || kv.value === "1";
        const rotSteps = orient !== undefined ? orient % 4 : 0;
        orient = (m ? 4 : 0) + rotSteps;
        continue;
      }
      if (lowerKey === "disable" || lowerKey === "disabled") {
        disabled = kv.value.toLowerCase() === "true" || kv.value === "1";
        continue;
      }
    }

    params.set(kv.key, kv.value);
    if (lowerKey === "name" && !instanceName) {
      instanceName = kv.value;
    }
  }

  return {
    id: id ?? String(state.nextId++),
    defn: defn ?? instanceName ?? "Component",
    instanceName,
    x,
    y,
    w,
    h,
    z,
    orient,
    disabled: disabled || undefined,
    params,
    ports,
  };
}

function parseWireBlock(inlineTail: string, bodyLines: string[], state: { nextId: number }): V4WireIr | null {
  const { attrs, rest } = parseAttrsAndRest(inlineTail);
  let id = attrs.get("id") ? unquote(attrs.get("id")!) : undefined;
  const vertices: Point2D[] = [];

  if (attrs.has("x1") || attrs.has("x2")) {
    const x1 = Number(attrs.get("x1") ?? attrs.get("x") ?? 0);
    const y1 = Number(attrs.get("y1") ?? attrs.get("y") ?? 0);
    const x2 = Number(attrs.get("x2") ?? x1);
    const y2 = Number(attrs.get("y2") ?? y1);
    vertices.push({ x: x1, y: y1 }, { x: x2, y: y2 });
  } else if (attrs.has("w") || attrs.has("h")) {
    const x1 = Number(attrs.get("x") ?? 0);
    const y1 = Number(attrs.get("y") ?? 0);
    const w = Number(attrs.get("w") ?? 0);
    const h = Number(attrs.get("h") ?? 0);
    vertices.push({ x: x1, y: y1 }, { x: x1 + w, y: y1 + h });
  } else if (rest) {
    // Check comma-separated `id, (x1,y1), (x2,y2)`
    const tokens = rest.split(/\s+/);
    if (tokens[0] && !/^[([]/.test(tokens[0]) && !/^[+-]?(?:\d|\.\d)/.test(tokens[0])) {
      id ??= unquote(tokens[0].replace(/,$/, ""));
      vertices.push(...parsePointsFromText(tokens.slice(1).join(" ")));
    } else {
      vertices.push(...parsePointsFromText(rest));
    }
  }

  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const kv = parseKeyValueLine(trimmed);
    if (kv && kv.key.toLowerCase() === "id") {
      id ??= kv.value;
      continue;
    }
    const vStripped = trimmed.replace(/^vertex\s*[:=]?\s*/i, "");
    const { attrs: vAttrs, rest: vRest } = parseAttrsAndRest(vStripped);
    if (vAttrs.has("x") && vAttrs.has("y")) {
      vertices.push({ x: Number(vAttrs.get("x")) || 0, y: Number(vAttrs.get("y")) || 0 });
    } else if (vRest) {
      vertices.push(...parsePointsFromText(vRest));
    }
  }

  if (vertices.length < 2) return null;
  return {
    id: id ?? `wire_${state.nextId++}`,
    vertices,
  };
}

function parseBusBlock(inlineTail: string, bodyLines: string[], state: { nextId: number }): V4BusIr {
  const { attrs, rest } = parseAttrsAndRest(inlineTail);
  let id = attrs.get("id") ? unquote(attrs.get("id")!) : undefined;
  let name = attrs.get("name") ? unquote(attrs.get("name")!) : undefined;
  let x = attrs.has("x") ? Number(attrs.get("x")) : NaN;
  let y = attrs.has("y") ? Number(attrs.get("y")) : NaN;
  let length = attrs.has("length") ? Number(attrs.get("length")) : undefined;
  if (length === undefined && (attrs.has("w") || attrs.has("h"))) {
    const w = Number(attrs.get("w") ?? 0);
    const h = Number(attrs.get("h") ?? 0);
    length = Math.hypot(w, h);
  }
  let vbase = Number(attrs.get("vbase") ?? attrs.get("basekv") ?? attrs.get("v_base") ?? NaN);
  let phases = parseInt(attrs.get("phases") ?? attrs.get("phasecount") ?? "3", 10);
  const vertices: Point2D[] = [];

  if (rest) {
    const tuplePts = /[([]/.test(rest) ? parsePointsFromText(rest) : [];
    const withoutTuples = rest
      .replace(/[([][^)\]]*[)\]]/g, " ")
      .replace(/,/g, " ")
      .split(/\s+/)
      .map((t) => unquote(t))
      .filter(Boolean);

    for (const tok of withoutTuples) {
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
        if (!name) name = tok;
        else if (!id) id = tok;
      }
    }
    if (tuplePts.length > 0) {
      vertices.push(...tuplePts);
    } else {
      const nums = withoutTuples.filter((t) => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(t)).map(Number);
      if (isNaN(x) && nums[0] !== undefined) x = nums[0];
      if (isNaN(y) && nums[1] !== undefined) y = nums[1];
      if (length === undefined && nums[2] !== undefined) length = nums[2];
      if (isNaN(vbase) && nums[3] !== undefined) vbase = nums[3];
    }
  }

  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const kv = parseKeyValueLine(trimmed);
    if (kv) {
      const lk = kv.key.toLowerCase();
      if (lk === "id") id ??= kv.value;
      else if (lk === "name") name ??= kv.value;
      else if (lk === "x") x = Number(kv.value);
      else if (lk === "y") y = Number(kv.value);
      else if (lk === "length" || lk === "len") length = Number(kv.value);
      else if (lk === "vbase" || lk === "basekv" || lk === "v_base") vbase = Number(kv.value);
      else if (lk === "phases" || lk === "phasecount") phases = parseInt(kv.value, 10);
      else if (lk === "vertex") vertices.push(...parsePointsFromText(kv.value));
      continue;
    }
    const pts = parsePointsFromText(trimmed);
    if (pts.length > 0) vertices.push(...pts);
  }

  if (vertices.length >= 1) {
    if (isNaN(x)) x = vertices[0]!.x;
    if (isNaN(y)) y = vertices[0]!.y;
    if (length === undefined && vertices.length >= 2) {
      const last = vertices[vertices.length - 1]!;
      length = Math.hypot(last.x - vertices[0]!.x, last.y - vertices[0]!.y) || 50;
    }
  }

  const busNum = state.nextId++;
  const finalName = name ?? id ?? `Bus_${busNum}`;
  return {
    id: id ?? finalName,
    name: finalName,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    length: length !== undefined && Number.isFinite(length) ? length : 50,
    vbase: Number.isFinite(vbase) && vbase > 0 ? vbase : undefined,
    phases: Number.isFinite(phases) && phases > 0 ? phases : 3,
    vertices,
  };
}

function parseDefinitionBlock(inlineTail: string, bodyLines: string[], state: { nextId: number }): V4DefinitionIr {
  const { attrs, rest } = parseAttrsAndRest(inlineTail);
  let name = attrs.get("name") ? unquote(attrs.get("name")!) : undefined;
  let id = attrs.get("id") ? unquote(attrs.get("id")!) : undefined;
  let classId = attrs.get("classid") ? unquote(attrs.get("classid")!) : undefined;
  let type = attrs.get("type") ? unquote(attrs.get("type")!) : undefined;
  let description = attrs.get("description") ?? attrs.get("desc");

  if (rest) {
    const tokens = rest
      .split(/\s+/)
      .map((t) => unquote(t))
      .filter(Boolean);
    for (const tok of tokens) {
      if (!classId && /^(?:UserCmpDefn|Station|StationDefn|TLineDefn|CableDefn)$/i.test(tok)) {
        classId = tok;
      } else if (!name) {
        name = tok;
      }
    }
  }

  const ports: V4PortIr[] = [];
  const parameters: V4FormParamIr[] = [];
  const scripts: V4ScriptIr[] = [];
  let schematic: V4SchematicIr | undefined;
  const looseSchematicLines: string[] = [];

  let i = 0;
  while (i < bodyLines.length) {
    const raw = bodyLines[i]!;
    const cleaned = stripV4Comment(raw);
    const trimmed = cleaned.trim();
    if (!trimmed || isEndMarker(trimmed) || trimmed === "}") {
      i++;
      continue;
    }

    // Sub-blocks inside DEFINITION:
    if (/^PORTS\s*:/i.test(trimmed)) {
      const tail = trimmed.replace(/^PORTS\s*:\s*/i, "");
      const block = readV4Block(bodyLines, i, tail, (t) => DEFINITION_SUBSECTION_RE.test(t));
      if (block.inlineTail) {
        const p = parsePortLine(block.inlineTail);
        if (p) ports.push(p);
      }
      for (const pl of block.bodyLines) {
        if (!pl.trim()) continue;
        const p = parsePortLine(pl);
        if (p) ports.push(p);
      }
      i = block.nextIndex;
      continue;
    }

    if (/^PORT\s*:/i.test(trimmed)) {
      const p = parsePortLine(trimmed);
      if (p) ports.push(p);
      i++;
      continue;
    }

    if (/^(?:PARAMLIST|PARAMETERS|FORM)\s*:/i.test(trimmed)) {
      const tail = trimmed.replace(/^(?:PARAMLIST|PARAMETERS|FORM)\s*:\s*/i, "");
      const block = readV4Block(bodyLines, i, tail, (t) => DEFINITION_SUBSECTION_RE.test(t));
      const listName = block.inlineTail.toLowerCase();
      for (const pl of block.bodyLines) {
        if (!pl.trim()) continue;
        if (listName === "description") {
          const kv = parseKeyValueLine(pl);
          if (kv && kv.key.toLowerCase() === "description") {
            description = kv.value;
            continue;
          }
        }
        const fp = parseFormParamLine(pl);
        if (fp) parameters.push(fp);
      }
      i = block.nextIndex;
      continue;
    }

    const scriptMatch =
      /^(?:SCRIPT\s*:\s*([A-Za-z0-9_]+)|((?:BRANCH|FORTRAN|DSDYN|DSOUT|C|FLYBY|CHECKS))\s*:)(.*)$/i.exec(trimmed);
    if (scriptMatch) {
      const segName = scriptMatch[1] ?? scriptMatch[2] ?? "Fortran";
      const tail = scriptMatch[3] ?? "";
      const block = readV4Block(bodyLines, i, tail, (t) => DEFINITION_SUBSECTION_RE.test(t));
      const content = [block.inlineTail, ...block.bodyLines].filter((l) => l !== "").join("\n");
      scripts.push({ name: normalizeScriptSegmentName(segName), content });
      i = block.nextIndex;
      continue;
    }

    if (/^(?:SCHEMATIC|GRAPHIC)\s*:/i.test(trimmed)) {
      const isGraphic = /^GRAPHIC\s*:/i.test(trimmed);
      const tail = trimmed.replace(/^(?:SCHEMATIC|GRAPHIC)\s*:\s*/i, "");
      const block = readV4Block(bodyLines, i, tail, (t) => DEFINITION_SUBSECTION_RE.test(t));
      // Check for PORT declarations inside GRAPHIC:
      const schBody: string[] = [];
      for (const gl of block.bodyLines) {
        const gt = gl.trim();
        if (/^PORT\s*:/i.test(gt)) {
          const p = parsePortLine(gt);
          if (p) ports.push(p);
        } else {
          schBody.push(gl);
        }
      }
      const parsedSch = parseSchematicLines(schBody, state);
      if (!isGraphic || schematicHasItems(parsedSch)) {
        schematic ??= createEmptySchematic();
        mergeSchematic(schematic, parsedSch);
      }
      i = block.nextIndex;
      continue;
    }

    if (isSchematicItemLine(trimmed)) {
      const block = readV4Block(bodyLines, i, "", (t) => isSchematicItemLine(t) || DEFINITION_SUBSECTION_RE.test(t));
      looseSchematicLines.push(cleaned, ...block.bodyLines);
      i = block.nextIndex;
      continue;
    }

    // Metadata key-value lines at DEFINITION level
    const kv = parseKeyValueLine(trimmed);
    if (kv) {
      const lk = kv.key.toLowerCase();
      if (lk === "name") name ??= kv.value;
      else if (lk === "id") id ??= kv.value;
      else if (lk === "classid") classId ??= kv.value;
      else if (lk === "type") type ??= kv.value;
      else if (lk === "description" || lk === "desc") description = kv.value;
      else if (/^PARAM\s*:/i.test(trimmed)) {
        const fp = parseFormParamLine(trimmed);
        if (fp) parameters.push(fp);
      }
    }
    i++;
  }

  if (looseSchematicLines.length > 0) {
    const parsedLoose = parseSchematicLines(looseSchematicLines, state);
    schematic ??= createEmptySchematic();
    mergeSchematic(schematic, parsedLoose);
  }

  const finalName = name ?? `Def_${state.nextId}`;
  return {
    name: finalName,
    id: id ?? String(state.nextId++),
    classId: classId ?? "UserCmpDefn",
    ...(type ? { type } : {}),
    ...(description ? { description } : {}),
    ports,
    parameters,
    scripts,
    ...(schematic ? { schematic } : {}),
  };
}

function normalizeScriptSegmentName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "branch") return "Branch";
  if (lower === "fortran") return "Fortran";
  if (lower === "dsdyn") return "Dsdyn";
  if (lower === "dsout") return "Dsout";
  if (lower === "c") return "C";
  if (lower === "flyby") return "FlyBy";
  if (lower === "checks") return "Checks";
  return raw.trim();
}

function mergeSchematic(target: V4SchematicIr, source: V4SchematicIr): void {
  target.components.push(...source.components);
  target.wires.push(...source.wires);
  target.buses.push(...source.buses);
  target.stickies.push(...source.stickies);
  target.lines.push(...source.lines);
}

function parseV4Document(source: string, projectName?: string): V4ProjectIr {
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const state = { nextId: 1 };

  const ir: V4ProjectIr = {
    name: projectName || "Untitled",
    version: "4.2.0",
    projectType: "case",
    explicitType: false,
    settings: new Map<string, string>(),
    linkedLibraries: [],
    globalSubstitutions: new Map<string, string>(),
    definitions: [],
    topLevelSchematic: createEmptySchematic(),
  };

  function parseTopLines(scanLines: string[]): void {
    let i = 0;
    while (i < scanLines.length) {
      const raw = scanLines[i]!;
      const cleaned = stripV4Comment(raw);
      const trimmed = cleaned.trim();
      if (!trimmed || isEndMarker(trimmed) || trimmed === "}") {
        i++;
        continue;
      }

      // PSCAD header line
      const pscadMatch = /^PSCAD(?:\s+(.*))?$/i.exec(trimmed);
      if (pscadMatch) {
        const rest = (pscadMatch[1] ?? "").trim();
        const verMatch = /(\d+\.\d+(?:\.\d+)?)/.exec(rest);
        if (verMatch) ir.version = verMatch[1]!;
        if (/\blibrary\b/i.test(rest)) {
          ir.projectType = "library";
          ir.explicitType = true;
        }
        i++;
        continue;
      }

      // DATA-FORMAT header
      const dfMatch = /^DATA-FORMAT(?:\s*[:=]\s*|\s+)(.+)$/i.exec(trimmed);
      if (dfMatch) {
        const val = unquote(dfMatch[1]!);
        const verMatch = /(\d+\.\d+(?:\.\d+)?)/.exec(val);
        if (verMatch) ir.version = verMatch[1]!;
        i++;
        continue;
      }

      // SECTION: ...
      const secMatch = /^SECTION\s*:\s*(.+)$/i.exec(trimmed);
      if (secMatch) {
        const secTail = secMatch[1]!;
        const block = readV4Block(scanLines, i, secTail, (t) => TOP_LEVEL_SECTION_RE.test(t));
        const secName = block.inlineTail.toLowerCase();
        if (secName.includes("setting")) {
          parseSettingsLines(block.bodyLines, ir);
        } else if (secName.includes("subst")) {
          parseSubstitutionsLines(block.bodyLines, ir.globalSubstitutions);
        } else if (secName.includes("depend") || secName.includes("librar")) {
          parseDependenciesLines(block.bodyLines, ir.linkedLibraries);
        } else if (secName.includes("definition")) {
          parseTopLines(block.bodyLines);
        } else if (secName === "main" || secName.includes("schematic")) {
          mergeSchematic(ir.topLevelSchematic, parseSchematicLines(block.bodyLines, state));
        } else {
          // Project / general section: parse metadata lines or nested definitions
          parseSettingsLines(block.bodyLines, ir);
          parseTopLines(block.bodyLines);
        }
        i = block.nextIndex;
        continue;
      }

      // SETTINGS:
      const settingsMatch = /^SETTINGS\s*:\s*(.*)$/i.exec(trimmed);
      if (settingsMatch) {
        const block = readV4Block(scanLines, i, settingsMatch[1] ?? "", (t) => TOP_LEVEL_SECTION_RE.test(t));
        parseSettingsLines(block.bodyLines, ir);
        i = block.nextIndex;
        continue;
      }

      // GlobalSubstitutions: / GLOBAL-SUBSTITUTIONS: / SUBST:
      const substMatch = /^(?:GLOBAL[-_]?SUBSTITUTIONS|SUBST(?:ITUTIONS)?)\s*:\s*(.*)$/i.exec(trimmed);
      if (substMatch) {
        const block = readV4Block(scanLines, i, substMatch[1] ?? "", (t) => TOP_LEVEL_SECTION_RE.test(t));
        parseSubstitutionsLines(block.bodyLines, ir.globalSubstitutions);
        i = block.nextIndex;
        continue;
      }

      // DEPENDENCIES: / LIBRARIES:
      const depMatch = /^(?:DEPENDENCIES|LIBRARIES)\s*:\s*(.*)$/i.exec(trimmed);
      if (depMatch) {
        const block = readV4Block(scanLines, i, depMatch[1] ?? "", (t) => TOP_LEVEL_SECTION_RE.test(t));
        if (block.inlineTail) ir.linkedLibraries.push(unquote(block.inlineTail));
        parseDependenciesLines(block.bodyLines, ir.linkedLibraries);
        i = block.nextIndex;
        continue;
      }

      // DEFINITION: / UserCmpDefn:
      const defMatch = /^(?:DEFINITION|USERCMPDEFN)\s*:\s*(.*)$/i.exec(trimmed);
      if (defMatch) {
        const block = readV4Block(scanLines, i, defMatch[1] ?? "", (t) =>
          /^(?:DEFINITION|USERCMPDEFN|SECTION|SETTINGS|GLOBAL[-_]?SUBSTITUTIONS|SUBST(?:ITUTIONS)?|DEPENDENCIES|LIBRARIES)\s*:/i.test(
            t,
          ),
        );
        const def = parseDefinitionBlock(block.inlineTail, block.bodyLines, state);
        ir.definitions.push(def);
        i = block.nextIndex;
        continue;
      }

      // Top-level SCHEMATIC:
      const schMatch = /^SCHEMATIC\s*:\s*(.*)$/i.exec(trimmed);
      if (schMatch) {
        const block = readV4Block(scanLines, i, schMatch[1] ?? "", (t) => TOP_LEVEL_SECTION_RE.test(t));
        mergeSchematic(ir.topLevelSchematic, parseSchematicLines(block.bodyLines, state));
        i = block.nextIndex;
        continue;
      }

      // Loose top-level schematic item
      if (isSchematicItemLine(trimmed)) {
        const block = readV4Block(scanLines, i, "", (t) => isSchematicItemLine(t) || TOP_LEVEL_SECTION_RE.test(t));
        const loose = parseSchematicLines([cleaned, ...block.bodyLines], state);
        mergeSchematic(ir.topLevelSchematic, loose);
        i = block.nextIndex;
        continue;
      }

      // Top-level metadata key-value pairs
      const kv = parseKeyValueLine(trimmed);
      if (kv) {
        const lk = kv.key.toLowerCase();
        if ((lk === "project" || lk === "name") && !projectName) {
          ir.name = kv.value;
        } else if (lk === "version") {
          ir.version = kv.value;
        } else if (lk === "type" || lk === "target") {
          ir.projectType = kv.value.toLowerCase().includes("lib") ? "library" : "case";
          ir.explicitType = true;
        } else if (lk === "link" || lk === "library" || lk === "dependency") {
          if (kv.value && !ir.linkedLibraries.includes(kv.value)) ir.linkedLibraries.push(kv.value);
        } else if (
          lk === "time_step" ||
          lk === "timestep" ||
          lk === "sample_step" ||
          lk === "plot_step" ||
          lk === "plotstep" ||
          lk === "time_duration" ||
          lk === "duration" ||
          lk === "frequency" ||
          lk === "f_base" ||
          lk === "freq" ||
          lk === "starttype" ||
          lk === "start_type"
        ) {
          normalizeSettingEntry(kv.key, kv.value, ir.settings);
        }
      }

      i++;
    }
  }

  parseTopLines(lines);

  if (!ir.explicitType) {
    const hasMainDef = ir.definitions.some((d) => d.name === "Main");
    const hasTopSchematic = schematicHasItems(ir.topLevelSchematic);
    if (!hasMainDef && !hasTopSchematic && ir.definitions.length > 0) {
      ir.projectType = "library";
    }
  }

  return ir;
}

function parseDependenciesLines(lines: string[], out: string[]): void {
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const kv = parseKeyValueLine(trimmed);
    const val = kv ? kv.value : unquote(trimmed);
    if (val && !out.includes(val)) out.push(val);
  }
}

/**
 * Expands `$(key)` (and `$key` when defined in `globalSubstitutions` and not shadowed
 * by a local definition parameter) using `globalSubstitutions`.
 */
function applyGlobalSubstitutions(
  rawValue: string,
  globalSubstitutions: Map<string, string>,
  shadowedNames?: Set<string>,
): string {
  if (globalSubstitutions.size === 0 || !rawValue.includes("$")) return rawValue;
  let current = rawValue;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    // 1. $(KEY)
    current = current.replace(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g, (match, key: string) => {
      const sub = globalSubstitutions.get(key);
      if (sub !== undefined) {
        changed = true;
        return sub;
      }
      return match;
    });
    // 2. $KEY (only when not shadowed by local definition parameter)
    current = current.replace(/\$([A-Za-z_][A-Za-z0-9_]*)\b/g, (match, key: string) => {
      if (shadowedNames?.has(key)) return match;
      const sub = globalSubstitutions.get(key);
      if (sub !== undefined) {
        changed = true;
        return sub;
      }
      return match;
    });
    if (!changed) break;
  }
  return current;
}

function serializeV4Port(port: V4PortIr, indent: string): string {
  const dim = port.dim || 1;
  const elecType = port.kind === "electrical" ? "1" : "0";
  const mode = port.kind === "electrical" ? "3" : "1";
  return [
    `${indent}<Port x="${port.x}" y="${port.y}" name="${escapeXmlAttr(port.name)}" kind="${escapeXmlAttr(port.kind)}" dim="${dim}">`,
    `${indent}  <paramlist>`,
    `${indent}    <param name="Name" value="${escapeXmlAttr(port.name)}" />`,
    `${indent}    <param name="Dim" value="${dim}" />`,
    `${indent}    <param name="ElecType" value="${elecType}" />`,
    `${indent}    <param name="Mode" value="${mode}" />`,
    `${indent}  </paramlist>`,
    `${indent}</Port>`,
  ].join("\n");
}

function serializeV4Schematic(
  sch: V4SchematicIr,
  globalSubstitutions: Map<string, string>,
  shadowedNames?: Set<string>,
): string[] {
  const lines: string[] = [`    <schematic classid="GraphFrame">`];

  for (const bus of sch.buses) {
    const kvAttr = bus.vbase !== undefined ? ` vbase="${bus.vbase}"` : "";
    const lenAttr = bus.length !== undefined ? ` length="${bus.length}"` : "";
    if (bus.vertices.length >= 2) {
      lines.push(
        `      <Bus id="${escapeXmlAttr(bus.id)}" name="${escapeXmlAttr(bus.name)}" x="${bus.x}" y="${bus.y}" phases="${bus.phases}"${lenAttr}${kvAttr}>`,
      );
      for (const v of bus.vertices) {
        lines.push(`        <vertex x="${v.x - bus.x}" y="${v.y - bus.y}" />`);
      }
      lines.push(`      </Bus>`);
    } else {
      lines.push(
        `      <Bus id="${escapeXmlAttr(bus.id)}" name="${escapeXmlAttr(bus.name)}" x="${bus.x}" y="${bus.y}" phases="${bus.phases}"${lenAttr}${kvAttr} />`,
      );
    }
  }

  for (const cmp of sch.components) {
    const nameAttr = cmp.instanceName ? ` name="${escapeXmlAttr(cmp.instanceName)}"` : "";
    const wAttr = cmp.w !== undefined ? ` w="${cmp.w}"` : "";
    const hAttr = cmp.h !== undefined ? ` h="${cmp.h}"` : "";
    const zAttr = cmp.z !== undefined && cmp.z !== 0 ? ` z="${cmp.z}"` : "";
    const orientAttr = cmp.orient !== undefined ? ` orient="${cmp.orient}"` : "";
    const disAttr = cmp.disabled ? ` disable="true"` : "";
    if (cmp.params.size === 0 && cmp.ports.length === 0) {
      lines.push(
        `      <User classid="UserCmp" id="${escapeXmlAttr(cmp.id)}" defn="${escapeXmlAttr(cmp.defn)}" x="${cmp.x}" y="${cmp.y}"${nameAttr}${wAttr}${hAttr}${zAttr}${orientAttr}${disAttr} />`,
      );
    } else {
      lines.push(
        `      <User classid="UserCmp" id="${escapeXmlAttr(cmp.id)}" defn="${escapeXmlAttr(cmp.defn)}" x="${cmp.x}" y="${cmp.y}"${nameAttr}${wAttr}${hAttr}${zAttr}${orientAttr}${disAttr}>`,
      );
      if (cmp.params.size > 0) {
        lines.push(`        <paramlist>`);
        for (const [k, rawVal] of cmp.params) {
          const resolvedVal = applyGlobalSubstitutions(rawVal, globalSubstitutions, shadowedNames);
          lines.push(`          <param name="${escapeXmlAttr(k)}" value="${escapeXmlAttr(resolvedVal)}" />`);
        }
        lines.push(`        </paramlist>`);
      }
      for (const p of cmp.ports) {
        lines.push(
          `        <port name="${escapeXmlAttr(p.name)}" pos="[${p.x}, ${p.y}]" kind="${escapeXmlAttr(p.kind)}" dim="${p.dim}" />`,
        );
      }
      lines.push(`      </User>`);
    }
  }

  for (const wire of sch.wires) {
    lines.push(`      <Wire classid="WireOrthogonal" id="${escapeXmlAttr(wire.id)}" x="0" y="0">`);
    for (const v of wire.vertices) {
      lines.push(`        <vertex x="${v.x}" y="${v.y}" />`);
    }
    lines.push(`      </Wire>`);
  }

  for (const sticky of sch.stickies) {
    const safe = sticky.text.includes("]]>") ? escapeXmlText(sticky.text) : `<![CDATA[${sticky.text}]]>`;
    lines.push(
      `      <Sticky id="${escapeXmlAttr(sticky.id)}" x="${sticky.x}" y="${sticky.y}" w="${sticky.w}" h="${sticky.h}">${safe}</Sticky>`,
    );
  }

  for (const line of sch.lines) {
    const colorAttr = line.color ? ` color="${escapeXmlAttr(line.color)}"` : "";
    lines.push(
      `      <Line classid="${escapeXmlAttr(line.classId)}" id="${escapeXmlAttr(line.id)}" x="${line.x}" y="${line.y}" w="${line.w}" h="${line.h}"${colorAttr} />`,
    );
  }

  lines.push(`    </schematic>`);
  return lines;
}

function serializeV4Definition(
  def: V4DefinitionIr,
  globalSubstitutions: Map<string, string>,
  isSubModule: boolean,
): string {
  const typeAttr = isSubModule || def.type === "module" ? ` type="module"` : "";
  const lines: string[] = [
    `  <Definition classid="${escapeXmlAttr(def.classId)}" name="${escapeXmlAttr(def.name)}" id="${escapeXmlAttr(def.id)}"${typeAttr}>`,
  ];

  if (def.description) {
    lines.push(`    <paramlist name="Description">`);
    lines.push(`      <param name="Description" value="${escapeXmlAttr(def.description)}" />`);
    lines.push(`    </paramlist>`);
  }

  if (def.ports.length > 0) {
    lines.push(`    <graphics>`);
    for (const p of def.ports) {
      lines.push(serializeV4Port(p, "      "));
    }
    lines.push(`    </graphics>`);
  }

  if (def.parameters.length > 0) {
    lines.push(`    <form name="${escapeXmlAttr(def.name)}">`);
    lines.push(`      <category name="Configuration">`);
    for (const param of def.parameters) {
      const unitAttr = param.unit ? ` unit="${escapeXmlAttr(param.unit)}"` : "";
      const descAttr = param.desc ? ` desc="${escapeXmlAttr(param.desc)}"` : "";
      const minAttr = param.min ? ` min="${escapeXmlAttr(param.min)}"` : "";
      const maxAttr = param.max ? ` max="${escapeXmlAttr(param.max)}"` : "";
      const condAttr = param.cond ? ` cond="${escapeXmlAttr(param.cond)}"` : "";
      const defVal = applyGlobalSubstitutions(param.defaultValue, globalSubstitutions);
      lines.push(
        `        <parameter name="${escapeXmlAttr(param.name)}" type="${escapeXmlAttr(param.type)}"${unitAttr}${descAttr}${minAttr}${maxAttr}${condAttr}>`,
      );
      lines.push(`          <value>${escapeXmlText(defVal)}</value>`);
      lines.push(`        </parameter>`);
    }
    lines.push(`      </category>`);
    lines.push(`    </form>`);
  }

  if (def.scripts.length > 0) {
    lines.push(`    <script>`);
    for (const seg of def.scripts) {
      const body = seg.content.includes("]]>") ? escapeXmlText(seg.content) : `<![CDATA[${seg.content}]]>`;
      lines.push(`      <segment name="${escapeXmlAttr(seg.name)}">${body}</segment>`);
    }
    lines.push(`    </script>`);
  }

  if (def.schematic) {
    const shadowed = new Set(def.parameters.map((p) => p.name));
    lines.push(...serializeV4Schematic(def.schematic, globalSubstitutions, shadowed));
  }

  lines.push(`  </Definition>`);
  return lines.join("\n");
}

/**
 * Detects whether `source` is a legacy PSCAD V4 `.psc` or `.psl` ASCII text file
 * rather than a V5 XML `.pscx` / `.pslx` file.
 */
export function isPscadV4Text(source: string): boolean {
  const trimmed = source.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("<") || /<project[\s>]/i.test(trimmed)) return false;

  const lines = trimmed.replace(/\r\n?/g, "\n").split("\n");
  let entityDirectiveHits = 0;
  for (const raw of lines) {
    const line = stripV4Comment(raw).trim();
    if (!line) continue;
    if (/^PSCAD(?:\s|$|:)/i.test(line)) return true;
    if (/^DATA-FORMAT(?:\s*:|\s*=|\s+)/i.test(line)) return true;
    if (
      /^(?:SECTION|DEFINITION|USERCMPDEFN|SCHEMATIC|SETTINGS|GLOBAL[-_]?SUBSTITUTIONS|SUBST(?:ITUTIONS)?)\s*:/i.test(
        line,
      )
    ) {
      return true;
    }
    if (/^(?:USERCMP|COMPONENT|USER|WIRE\s+ORTHOGONAL|WIREORTHOGONAL|WIRE|BUS|PORT|PORTS|PARAMLIST)\s*:/i.test(line)) {
      entityDirectiveHits++;
      if (entityDirectiveHits >= 2) return true;
    }
  }
  return false;
}

/**
 * Translates legacy PSCAD V4 `.psc` (case) or `.psl` (library) text into valid
 * V5 `.pscx` / `.pslx` XML that `parsePscx` parses cleanly.
 */
export function convertV4PscToPscxXml(source: string, projectName?: string): string {
  const ir = parseV4Document(source, projectName);

  const timeStep = applyGlobalSubstitutions(ir.settings.get("time_step") ?? "50.0", ir.globalSubstitutions);
  const duration = applyGlobalSubstitutions(ir.settings.get("time_duration") ?? "1.0", ir.globalSubstitutions);
  const frequency = applyGlobalSubstitutions(ir.settings.get("Frequency") ?? "60.0", ir.globalSubstitutions);
  const startType = ir.settings.get("StartType") ?? "0";
  const sampleStep = ir.settings.get("sample_step");
  const snapshotFile = ir.settings.get("startup_filename");
  const enableCda = ir.settings.get("enable_cda");

  const targetAttr = ir.projectType === "library" ? "Library" : "Case";
  const xmlLines: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<project name="${escapeXmlAttr(ir.name)}" version="${escapeXmlAttr(ir.version)}" type="${ir.projectType}" Target="${targetAttr}">`,
    `  <paramlist name="Settings">`,
    `    <param name="time_step" value="${escapeXmlAttr(timeStep)}" />`,
  ];
  if (sampleStep !== undefined) {
    xmlLines.push(
      `    <param name="sample_step" value="${escapeXmlAttr(applyGlobalSubstitutions(sampleStep, ir.globalSubstitutions))}" />`,
    );
  }
  xmlLines.push(`    <param name="time_duration" value="${escapeXmlAttr(duration)}" />`);
  xmlLines.push(`    <param name="StartType" value="${escapeXmlAttr(startType)}" />`);
  if (snapshotFile) {
    xmlLines.push(`    <param name="startup_filename" value="${escapeXmlAttr(snapshotFile)}" />`);
  }
  xmlLines.push(`    <param name="Frequency" value="${escapeXmlAttr(frequency)}" />`);
  if (enableCda !== undefined) {
    xmlLines.push(`    <param name="enable_cda" value="${escapeXmlAttr(enableCda)}" />`);
  }
  for (const [k, v] of ir.settings) {
    if (
      [
        "time_step",
        "sample_step",
        "time_duration",
        "StartType",
        "startup_filename",
        "Frequency",
        "enable_cda",
      ].includes(k)
    ) {
      continue;
    }
    xmlLines.push(
      `    <param name="${escapeXmlAttr(k)}" value="${escapeXmlAttr(applyGlobalSubstitutions(v, ir.globalSubstitutions))}" />`,
    );
  }
  xmlLines.push(`  </paramlist>`);

  if (ir.linkedLibraries.length > 0) {
    xmlLines.push(`  <paramlist name="Dependencies">`);
    for (const lib of ir.linkedLibraries) {
      xmlLines.push(`    <dependency filepath="${escapeXmlAttr(lib)}" />`);
    }
    xmlLines.push(`  </paramlist>`);
  }

  if (ir.globalSubstitutions.size > 0) {
    xmlLines.push(`  <GlobalSubstitutions name="Default">`);
    xmlLines.push(`    <List classid="Sub">`);
    for (const [k, v] of ir.globalSubstitutions) {
      xmlLines.push(`      <Sub name="${escapeXmlAttr(k)}" value="${escapeXmlAttr(v)}" />`);
    }
    xmlLines.push(`    </List>`);
    xmlLines.push(`    <paramlist>`);
    for (const [k, v] of ir.globalSubstitutions) {
      xmlLines.push(`      <param name="${escapeXmlAttr(k)}" value="${escapeXmlAttr(v)}" />`);
    }
    xmlLines.push(`    </paramlist>`);
    xmlLines.push(`  </GlobalSubstitutions>`);
  }

  xmlLines.push(`  <definitions>`);

  let mainDef = ir.definitions.find((d) => d.name === "Main");
  if (!mainDef) {
    mainDef = {
      name: "Main",
      id: "Main",
      classId: "UserCmpDefn",
      type: "module",
      ports: [],
      parameters: [],
      scripts: [],
      schematic: createEmptySchematic(),
    };
  }
  if (schematicHasItems(ir.topLevelSchematic)) {
    mainDef.schematic ??= createEmptySchematic();
    mergeSchematic(mainDef.schematic, ir.topLevelSchematic);
  } else if (!mainDef.schematic) {
    mainDef.schematic = createEmptySchematic();
  }

  for (const def of ir.definitions) {
    if (def === mainDef) continue;
    const isSub = Boolean(def.schematic);
    xmlLines.push(serializeV4Definition(def, ir.globalSubstitutions, isSub));
  }

  xmlLines.push(serializeV4Definition(mainDef, ir.globalSubstitutions, false));
  xmlLines.push(`  </definitions>`);
  xmlLines.push(`</project>`);
  return xmlLines.join("\n");
}

/**
 * Parses a legacy PSCAD V4 `.psc` or `.psl` text file into a `PscxProject`
 * by translating it to V5 `.pscx` XML and parsing with `parsePscx`.
 */
export function parsePscadV4(source: string, projectName?: string): PscxProject {
  const xml = convertV4PscToPscxXml(source, projectName);
  return parsePscx(xml);
}
