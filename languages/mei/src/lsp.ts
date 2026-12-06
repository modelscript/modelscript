// SPDX-License-Identifier: AGPL-3.0-or-later

import { formatRational, parseMeiDuration } from "./rational.js";

export interface MeiLspPosition {
  line: number;
  character: number;
}

export interface MeiLspRange {
  start: MeiLspPosition;
  end: MeiLspPosition;
}

export enum MeiLspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface MeiLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: MeiLspSymbolKind;
  range: MeiLspRange;
  selectionRange: MeiLspRange;
  children?: MeiLspDocumentSymbol[] | undefined;
}

export interface MeiLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: MeiLspRange | undefined;
}

export interface MeiLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface ParsedMeiElement {
  name: string;
  attrs: Record<string, string>;
  children: ParsedMeiElement[];
  text: string;
  startOffset: number;
  endOffset: number;
  openTagEndOffset: number;
}

const MEI_ELEMENT_DOCS: Readonly<Record<string, string>> = {
  mei: "Root container for an MEI (Music Encoding Initiative) document.",
  meiHead: "Supplies the descriptive and declarative metadata header of an MEI file.",
  fileDesc: "Contains a full bibliographic description of the MEI file.",
  titleStmt: "Groups title and responsibility metadata for the encoded musical work.",
  title: "Contains the title of a musical work or collection.",
  music: "Contains a single musical text or collection of musical texts.",
  body: "Contains the main musical body.",
  mdiv: "Musical division: contains a subdivision of the body of a musical text.",
  score: "Full score view of the musical material.",
  scoreDef: "Container for score-wide meta-information (meter, key signature, tempo, staff definitions).",
  staffGrp: "Group of bracketed or braced staves.",
  staffDef: "Container for staff meta-information (staff number `@n`, `@lines`, `@clef.shape`, `@meter.count`).",
  section: "Segment of music data (often containing `<measure>` elements).",
  measure: "Unit of musical time containing `<staff>` and `<layer>` content.",
  staff: "Single staff within a measure (`@n` links to `<staffDef>`).",
  layer: "Independent voice/layer within a staff (`@n`).",
  note: "Musical note with `@pname` (`a`–`g`), `@oct` (`0`–`9`), `@dur`, and optional `@dots`/`@accid`.",
  rest: "Non-sounding musical rest with `@dur` and optional `@dots`.",
  chord: "Simultaneous collection of `<note>` elements sharing duration `@dur`.",
  beam: "Beamed group of eighth or shorter notes/chords.",
  app: "Critical musical apparatus entry containing `<lem>` and `<rdg>` variants.",
  lem: "Lemma reading in a critical apparatus.",
  rdg: "Variant reading in a critical apparatus.",
};

const MEI_SYMBOL_TAGS = new Set([
  "mei",
  "meiHead",
  "titleStmt",
  "title",
  "music",
  "mdiv",
  "score",
  "scoreDef",
  "staffDef",
  "section",
  "measure",
  "staff",
  "layer",
  "note",
  "rest",
  "chord",
  "app",
]);

const PITCH_CLASS_SEMITONES: Readonly<Record<string, number>> = {
  c: 0,
  d: 2,
  e: 4,
  f: 5,
  g: 7,
  a: 9,
  b: 11,
};

const ACCID_SEMITONES: Readonly<Record<string, number>> = {
  s: 1,
  "#": 1,
  ss: 2,
  x: 2,
  f: -1,
  b: -1,
  ff: -2,
  n: 0,
};

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): MeiLspPosition {
  const clamped = Math.max(0, Math.min(offset, textLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: clamped - (lineStarts[line] ?? 0) };
}

function positionToOffset(lineStarts: readonly number[], text: string, position: MeiLspPosition): number {
  if (lineStarts.length === 0) return 0;
  const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));
  const lineStart = lineStarts[line] ?? 0;
  const nextLineStart = line + 1 < lineStarts.length ? (lineStarts[line + 1] ?? text.length) : text.length;
  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, position.character), lineEnd));
}

function spanToRange(
  lineStarts: readonly number[],
  textLength: number,
  startOffset: number,
  endOffset: number,
): MeiLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(startOffset, endOffset)),
  };
}

function parseMeiXmlElements(source: string): ParsedMeiElement[] {
  const roots: ParsedMeiElement[] = [];
  const stack: Array<{
    name: string;
    attrs: Record<string, string>;
    children: ParsedMeiElement[];
    textParts: string[];
    startOffset: number;
    openTagEndOffset: number;
  }> = [];

  const pushEl = (el: ParsedMeiElement): void => {
    const top = stack[stack.length - 1];
    if (top) top.children.push(el);
    else roots.push(el);
  };

  let i = 0;
  const len = source.length;
  while (i < len) {
    const lt = source.indexOf("<", i);
    if (lt === -1) break;
    if (lt > i && stack.length > 0) {
      stack[stack.length - 1]!.textParts.push(source.slice(i, lt));
    }

    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      const end = source.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    if (source.startsWith("</", lt)) {
      const gt = source.indexOf(">", lt + 2);
      if (gt === -1) break;
      const closeName = source.slice(lt + 2, gt).trim();
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.name === closeName) {
          while (stack.length - 1 >= s) {
            const frame = stack.pop()!;
            pushEl({
              name: frame.name,
              attrs: frame.attrs,
              children: frame.children,
              text: frame.textParts.join("").replace(/\s+/g, " ").trim(),
              startOffset: frame.startOffset,
              endOffset: gt + 1,
              openTagEndOffset: frame.openTagEndOffset,
            });
          }
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    let cursor = lt + 1;
    while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
    const nameStart = cursor;
    while (cursor < len && /[A-Za-z0-9_.:-]/.test(source[cursor] ?? "")) cursor++;
    const tagName = source.slice(nameStart, cursor);
    if (!tagName) {
      i = lt + 1;
      continue;
    }

    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (cursor < len) {
      while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
      if (source.startsWith("/>", cursor)) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (source[cursor] === ">") {
        cursor++;
        break;
      }
      const attrStart = cursor;
      while (cursor < len && /[A-Za-z0-9_.:-]/.test(source[cursor] ?? "")) cursor++;
      const attrName = source.slice(attrStart, cursor);
      if (!attrName) {
        cursor++;
        continue;
      }
      while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
      if (source[cursor] !== "=") continue;
      cursor++;
      while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
      const q = source[cursor];
      if (q === '"' || q === "'") {
        cursor++;
        const closeQ = source.indexOf(q, cursor);
        if (closeQ === -1) {
          attrs[attrName] = source.slice(cursor);
          cursor = len;
          break;
        }
        attrs[attrName] = source.slice(cursor, closeQ);
        cursor = closeQ + 1;
      } else {
        const vs = cursor;
        while (cursor < len && !/[\s>]/.test(source[cursor] ?? "")) cursor++;
        attrs[attrName] = source.slice(vs, cursor);
      }
    }

    if (selfClosing) {
      pushEl({
        name: tagName,
        attrs,
        children: [],
        text: "",
        startOffset: lt,
        endOffset: cursor,
        openTagEndOffset: cursor,
      });
    } else {
      stack.push({
        name: tagName,
        attrs,
        children: [],
        textParts: [],
        startOffset: lt,
        openTagEndOffset: cursor,
      });
    }
    i = cursor;
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    pushEl({
      name: frame.name,
      attrs: frame.attrs,
      children: frame.children,
      text: frame.textParts.join("").replace(/\s+/g, " ").trim(),
      startOffset: frame.startOffset,
      endOffset: len,
      openTagEndOffset: frame.openTagEndOffset,
    });
  }

  return roots;
}

function symbolKindForMei(name: string): MeiLspSymbolKind {
  switch (name) {
    case "mei":
    case "music":
      return MeiLspSymbolKind.Module;
    case "meiHead":
    case "staff":
      return MeiLspSymbolKind.Package;
    case "mdiv":
    case "score":
    case "section":
      return MeiLspSymbolKind.Namespace;
    case "measure":
      return MeiLspSymbolKind.Struct;
    case "layer":
      return MeiLspSymbolKind.Array;
    case "note":
    case "rest":
    case "chord":
      return MeiLspSymbolKind.Event;
    default:
      return MeiLspSymbolKind.Property;
  }
}

function computeMidi(pname?: string, oct?: string, accid?: string): number | null {
  if (!pname || !oct || !/^\d+$/.test(oct)) return null;
  const pc = PITCH_CLASS_SEMITONES[pname.toLowerCase()];
  if (pc === undefined) return null;
  const octNum = Number.parseInt(oct, 10);
  const acc = accid ? (ACCID_SEMITONES[accid] ?? 0) : 0;
  return (octNum + 1) * 12 + pc + acc;
}

/**
 * Extracts hierarchical LSP DocumentSymbols for an MEI XML musical score.
 */
export function getMeiDocumentSymbols(text: string): MeiLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const roots = parseMeiXmlElements(text);
  const lineStarts = buildLineStarts(text);

  const convert = (el: ParsedMeiElement): MeiLspDocumentSymbol[] => {
    const children: MeiLspDocumentSymbol[] = [];
    for (const ch of el.children) {
      children.push(...convert(ch));
    }

    if (!MEI_SYMBOL_TAGS.has(el.name)) {
      return children;
    }

    const range = spanToRange(lineStarts, text.length, el.startOffset, el.endOffset);
    const selectionRange = spanToRange(lineStarts, text.length, el.startOffset, el.openTagEndOffset);

    let name = el.name;
    let detail: string | undefined;

    if (el.name === "measure") {
      name = el.attrs["n"] ? `measure ${el.attrs["n"]}` : "measure";
      detail = `${el.children.length} items`;
    } else if (el.name === "staff" || el.name === "layer" || el.name === "staffDef") {
      name = el.attrs["n"] ? `${el.name} ${el.attrs["n"]}` : el.name;
      if (el.attrs["lines"]) detail = `${el.attrs["lines"]} lines`;
    } else if (el.name === "scoreDef") {
      const mc = el.attrs["meter.count"];
      const mu = el.attrs["meter.unit"];
      if (mc && mu) detail = `meter ${mc}/${mu}`;
    } else if (el.name === "note") {
      const pitch = `${el.attrs["pname"] ?? "?"}${el.attrs["oct"] ?? ""}`;
      name = `note ${pitch}`;
      const rat = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
      detail = rat ? `dur ${formatRational(rat)} whole` : el.attrs["dur"];
    } else if (el.name === "rest") {
      const rat = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
      detail = rat ? `dur ${formatRational(rat)} whole` : el.attrs["dur"];
    } else if (el.name === "title" && el.text) {
      detail = el.text;
    }

    return [
      {
        name,
        ...(detail !== undefined ? { detail } : {}),
        kind: symbolKindForMei(el.name),
        range,
        selectionRange,
        ...(children.length > 0 ? { children } : {}),
      },
    ];
  };

  const out: MeiLspDocumentSymbol[] = [];
  for (const r of roots) out.push(...convert(r));
  return out;
}

function findInnermostMeiAtOffset(roots: readonly ParsedMeiElement[], offset: number): ParsedMeiElement | null {
  let hit: ParsedMeiElement | null = null;
  const walk = (el: ParsedMeiElement): void => {
    if (offset >= el.startOffset && offset <= el.endOffset) {
      hit = el;
      for (const ch of el.children) walk(ch);
    }
  };
  for (const r of roots) walk(r);
  return hit;
}

/**
 * Provides MEI hover documentation including exact rational duration, MIDI pitch calculation,
 * meter signatures, and element reference docs.
 */
export function getMeiHover(text: string, position: MeiLspPosition): MeiLspHover | null {
  if (!text.trim()) return null;
  const roots = parseMeiXmlElements(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const el = findInnermostMeiAtOffset(roots, offset);
  if (!el) return null;

  const lines: string[] = [`### MEI Element \`<${el.name}>\``];
  const doc = MEI_ELEMENT_DOCS[el.name];
  if (doc) lines.push(doc);

  if (el.name === "note") {
    const pname = el.attrs["pname"];
    const oct = el.attrs["oct"];
    const accid = el.attrs["accid"] ?? el.attrs["accid.ges"];
    const midi = computeMidi(pname, oct, accid);
    const durRat = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
    if (pname) {
      lines.push(
        `- **Pitch:** \`${pname}${accid ? ` (${accid})` : ""}${oct ?? ""}\`${midi !== null ? ` (MIDI \`${midi}\`)` : ""}`,
      );
    }
    if (durRat) {
      lines.push(`- **Exact Duration:** \`${formatRational(durRat)}\` whole note(s)`);
    }
  } else if (el.name === "rest" || el.name === "chord") {
    const durRat = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
    if (durRat) {
      lines.push(`- **Exact Duration:** \`${formatRational(durRat)}\` whole note(s)`);
    }
  } else if (el.name === "scoreDef" || el.name === "staffDef") {
    const mc = el.attrs["meter.count"];
    const mu = el.attrs["meter.unit"];
    if (mc && mu) {
      lines.push(`- **Time Signature:** \`${mc}/${mu}\``);
    }
  }

  const attrEntries = Object.entries(el.attrs);
  if (attrEntries.length > 0) {
    lines.push("**Attributes:**");
    for (const [k, v] of attrEntries) {
      lines.push(`- \`@${k}\`: \`${v}\``);
    }
  }

  if (el.text && el.text.length <= 120) {
    lines.push(`**Text:** ${el.text}`);
  }

  return {
    contents: { kind: "markdown", value: lines.join("\n\n") },
    range: spanToRange(lineStarts, text.length, el.startOffset, el.openTagEndOffset),
  };
}

/**
 * Provides context-aware MEI completions for `@dur`, `@pname`, `@accid`, `@clef.shape`,
 * MEI elements, and musical encoding attributes.
 */
export function getMeiCompletions(text: string, position: MeiLspPosition): MeiLspCompletionItem[] {
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const prefix = text.slice(Math.max(0, offset - 40), offset);

  if (/\bdur\s*=\s*["'][^"']*$/.test(prefix)) {
    return [
      { label: "long", kind: 22, detail: "4 whole notes", insertText: "long" },
      { label: "breve", kind: 22, detail: "2 whole notes", insertText: "breve" },
      { label: "1", kind: 22, detail: "Whole note (1/1)", insertText: "1" },
      { label: "2", kind: 22, detail: "Half note (1/2)", insertText: "2" },
      { label: "4", kind: 22, detail: "Quarter note (1/4)", insertText: "4" },
      { label: "8", kind: 22, detail: "Eighth note (1/8)", insertText: "8" },
      { label: "16", kind: 22, detail: "Sixteenth note (1/16)", insertText: "16" },
      { label: "32", kind: 22, detail: "32nd note (1/32)", insertText: "32" },
      { label: "64", kind: 22, detail: "64th note (1/64)", insertText: "64" },
    ];
  }

  if (/\bpname\s*=\s*["'][^"']*$/.test(prefix)) {
    return ["c", "d", "e", "f", "g", "a", "b"].map((p) => ({
      label: p,
      kind: 22,
      detail: `Pitch class ${p.toUpperCase()}`,
      insertText: p,
    }));
  }

  if (/\baccid(?:\.ges)?\s*=\s*["'][^"']*$/.test(prefix)) {
    return [
      { label: "s", kind: 22, detail: "Sharp (+1 semitone)", insertText: "s" },
      { label: "f", kind: 22, detail: "Flat (-1 semitone)", insertText: "f" },
      { label: "n", kind: 22, detail: "Natural (0)", insertText: "n" },
      { label: "ss", kind: 22, detail: "Double sharp (+2 semitones)", insertText: "ss" },
      { label: "ff", kind: 22, detail: "Double flat (-2 semitones)", insertText: "ff" },
    ];
  }

  if (/\bclef\.shape\s*=\s*["'][^"']*$/.test(prefix)) {
    return [
      { label: "G", kind: 22, detail: "Treble / G clef", insertText: "G" },
      { label: "F", kind: 22, detail: "Bass / F clef", insertText: "F" },
      { label: "C", kind: 22, detail: "Alto / Tenor C clef", insertText: "C" },
    ];
  }

  const items: MeiLspCompletionItem[] = Object.entries(MEI_ELEMENT_DOCS).map(([tag, doc]) => ({
    label: tag,
    kind: 7,
    detail: "MEI element",
    documentation: doc,
    insertText:
      tag === "note" ? `<note pname="c" oct="4" dur="4"/>` : tag === "rest" ? `<rest dur="4"/>` : `<${tag}></${tag}>`,
  }));

  for (const attr of [
    "pname",
    "oct",
    "dur",
    "dots",
    "accid",
    "meter.count",
    "meter.unit",
    "clef.shape",
    "clef.line",
    "n",
    "xml:id",
  ]) {
    items.push({
      label: attr,
      kind: 10,
      detail: "MEI attribute",
      insertText: `${attr}=""`,
    });
  }

  return items;
}
