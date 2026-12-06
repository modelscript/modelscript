// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintMusicXmlSource } from "./lints.js";

export interface MusicXmlLspPosition {
  line: number;
  character: number;
}

export interface MusicXmlLspRange {
  start: MusicXmlLspPosition;
  end: MusicXmlLspPosition;
}

export enum MusicXmlLspSymbolKind {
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
  Key = 20,
  Struct = 23,
  Event = 24,
}

export interface MusicXmlLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: MusicXmlLspSymbolKind;
  range: MusicXmlLspRange;
  selectionRange: MusicXmlLspRange;
  children?: MusicXmlLspDocumentSymbol[] | undefined;
}

export interface MusicXmlLspDiagnostic {
  range: MusicXmlLspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface MusicXmlLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: MusicXmlLspRange | undefined;
}

export interface MusicXmlLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface ParsedXmlElement {
  name: string;
  attrs: Record<string, string>;
  children: ParsedXmlElement[];
  text: string;
  startOffset: number;
  endOffset: number;
  openTagEndOffset: number;
}

const MUSICXML_ELEMENT_DOCS: Readonly<Record<string, string>> = {
  "score-partwise": "Root element for a partwise MusicXML score (parts containing measures).",
  "part-list": "Declares all musical parts (`<score-part>`) present in the score.",
  "score-part": "Declares a single part entry in `<part-list>` with required `@id`.",
  "part-name": "Human-readable name of a `<score-part>`.",
  part: "Contains the sequence of `<measure>` elements for a declared `@id`.",
  measure: "Single musical bar/measure (`@number`, optional `@implicit`).",
  attributes: "Bar attributes: `<divisions>`, `<key>`, `<time>`, and `<clef>`.",
  divisions: "Number of duration divisions per quarter note.",
  time: "Time signature container (`<beats>` and `<beat-type>`).",
  beats: "Numerator of the time signature.",
  "beat-type": "Denominator of the time signature (note value receiving one beat).",
  clef: "Clef designation (`<sign>` and `<line>`).",
  note: "Musical note or rest containing `<pitch>`/`<rest>`, `<duration>`, optional `<chord/>`.",
  pitch: "Pitched note coordinates: `<step>`, optional `<alter>`, and `<octave>`.",
  step: "Diatonic pitch step letter (`A`–`G`).",
  alter: "Chromatic alteration in semitones (`-1` flat, `1` sharp, `0` natural).",
  octave: "Scientific pitch octave (`0`–`9`, where `4` is middle C's octave).",
  duration: "Duration in `<divisions>` units.",
  rest: "Indicates that this `<note>` is a rest.",
  chord: "Indicates that this `<note>` sounds simultaneously with the previous note.",
};

const MUSICXML_SYMBOL_TAGS = new Set([
  "score-partwise",
  "part-list",
  "score-part",
  "part",
  "measure",
  "attributes",
  "note",
]);

const STEP_SEMITONES: Readonly<Record<string, number>> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): MusicXmlLspPosition {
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

function positionToOffset(lineStarts: readonly number[], text: string, position: MusicXmlLspPosition): number {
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
): MusicXmlLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(startOffset, endOffset)),
  };
}

function parseXmlElements(source: string): ParsedXmlElement[] {
  const roots: ParsedXmlElement[] = [];
  const stack: Array<{
    name: string;
    attrs: Record<string, string>;
    children: ParsedXmlElement[];
    textParts: string[];
    startOffset: number;
    openTagEndOffset: number;
  }> = [];

  const pushEl = (el: ParsedXmlElement): void => {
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

function symbolKindForMusicXml(name: string): MusicXmlLspSymbolKind {
  switch (name) {
    case "score-partwise":
      return MusicXmlLspSymbolKind.Module;
    case "part-list":
      return MusicXmlLspSymbolKind.Package;
    case "score-part":
    case "part":
      return MusicXmlLspSymbolKind.Class;
    case "measure":
      return MusicXmlLspSymbolKind.Struct;
    case "attributes":
      return MusicXmlLspSymbolKind.Property;
    case "note":
      return MusicXmlLspSymbolKind.Event;
    default:
      return MusicXmlLspSymbolKind.Field;
  }
}

/**
 * Validates a MusicXML document and returns LSP diagnostics.
 */
export function validateMusicXml(source: string): MusicXmlLspDiagnostic[] {
  const lineStarts = buildLineStarts(source);
  return lintMusicXmlSource(source).map((d) => ({
    range: spanToRange(lineStarts, source.length, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "musicxml",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a MusicXML score.
 */
export function getMusicXmlDocumentSymbols(source: string): MusicXmlLspDocumentSymbol[] {
  if (!source.trim()) return [];
  const roots = parseXmlElements(source);
  const lineStarts = buildLineStarts(source);

  const convert = (el: ParsedXmlElement): MusicXmlLspDocumentSymbol[] => {
    const children: MusicXmlLspDocumentSymbol[] = [];
    for (const ch of el.children) {
      children.push(...convert(ch));
    }

    if (!MUSICXML_SYMBOL_TAGS.has(el.name)) {
      return children;
    }

    const range = spanToRange(lineStarts, source.length, el.startOffset, el.endOffset);
    const selectionRange = spanToRange(lineStarts, source.length, el.startOffset, el.openTagEndOffset);

    let name = el.name;
    let detail: string | undefined;

    if (el.name === "score-part") {
      const partName = el.children.find((c) => c.name === "part-name")?.text;
      name = el.attrs["id"] ? `score-part ${el.attrs["id"]}` : "score-part";
      if (partName) detail = partName;
    } else if (el.name === "part") {
      name = el.attrs["id"] ? `part ${el.attrs["id"]}` : "part";
      detail = `${el.children.length} measure(s)`;
    } else if (el.name === "measure") {
      name = el.attrs["number"] ? `measure ${el.attrs["number"]}` : "measure";
      detail = `${el.children.length} item(s)`;
    } else if (el.name === "note") {
      const isRest = el.children.some((c) => c.name === "rest");
      const durText = el.children.find((c) => c.name === "duration")?.text;
      if (isRest) {
        name = "rest";
      } else {
        const pitch = el.children.find((c) => c.name === "pitch");
        const step = pitch?.children.find((c) => c.name === "step")?.text ?? "?";
        const oct = pitch?.children.find((c) => c.name === "octave")?.text ?? "";
        name = `note ${step}${oct}`;
      }
      if (durText) detail = `dur ${durText}`;
    } else if (el.name === "attributes") {
      const div = el.children.find((c) => c.name === "divisions")?.text;
      const time = el.children.find((c) => c.name === "time");
      const beats = time?.children.find((c) => c.name === "beats")?.text;
      const beatType = time?.children.find((c) => c.name === "beat-type")?.text;
      const parts: string[] = [];
      if (div) parts.push(`div=${div}`);
      if (beats && beatType) parts.push(`${beats}/${beatType}`);
      if (parts.length > 0) detail = parts.join(" ");
    }

    return [
      {
        name,
        ...(detail !== undefined ? { detail } : {}),
        kind: symbolKindForMusicXml(el.name),
        range,
        selectionRange,
        ...(children.length > 0 ? { children } : {}),
      },
    ];
  };

  const out: MusicXmlLspDocumentSymbol[] = [];
  for (const r of roots) out.push(...convert(r));
  return out;
}

function findInnermostAtOffset(roots: readonly ParsedXmlElement[], offset: number): ParsedXmlElement | null {
  let hit: ParsedXmlElement | null = null;
  const walk = (el: ParsedXmlElement): void => {
    if (offset >= el.startOffset && offset <= el.endOffset) {
      hit = el;
      for (const ch of el.children) walk(ch);
    }
  };
  for (const r of roots) walk(r);
  return hit;
}

/**
 * Provides MusicXML hover documentation including pitch MIDI calculation,
 * duration divisions, time signatures, and element documentation.
 */
export function getMusicXmlHover(source: string, position: MusicXmlLspPosition): MusicXmlLspHover | null {
  if (!source.trim()) return null;
  const roots = parseXmlElements(source);
  const lineStarts = buildLineStarts(source);
  const offset = positionToOffset(lineStarts, source, position);
  const el = findInnermostAtOffset(roots, offset);
  if (!el) return null;

  const lines: string[] = [`### MusicXML Element \`<${el.name}>\``];
  const doc = MUSICXML_ELEMENT_DOCS[el.name];
  if (doc) lines.push(doc);

  if (el.name === "note" || el.name === "pitch") {
    const pitchEl = el.name === "pitch" ? el : el.children.find((c) => c.name === "pitch");
    if (pitchEl) {
      const step = pitchEl.children.find((c) => c.name === "step")?.text;
      const oct = pitchEl.children.find((c) => c.name === "octave")?.text;
      const alter = pitchEl.children.find((c) => c.name === "alter")?.text;
      const semi = step ? STEP_SEMITONES[step] : undefined;
      if (step && oct && semi !== undefined && /^[0-9]$/.test(oct)) {
        const alterNum = alter && /^-?\d+$/.test(alter) ? Number.parseInt(alter, 10) : 0;
        const midi = (Number.parseInt(oct, 10) + 1) * 12 + semi + alterNum;
        const accLabel = alterNum === 1 ? "#" : alterNum === -1 ? "b" : "";
        lines.push(`- **Pitch:** \`${step}${accLabel}${oct}\` (MIDI \`${midi}\`)`);
      }
    }
    const dur = el.children.find((c) => c.name === "duration")?.text;
    if (dur) lines.push(`- **Duration:** \`${dur}\` division(s)`);
  } else if (el.name === "time") {
    const beats = el.children.find((c) => c.name === "beats")?.text;
    const beatType = el.children.find((c) => c.name === "beat-type")?.text;
    if (beats && beatType) {
      lines.push(`- **Time Signature:** \`${beats}/${beatType}\``);
    }
  }

  const attrEntries = Object.entries(el.attrs);
  if (attrEntries.length > 0) {
    lines.push("**Attributes:**");
    for (const [k, v] of attrEntries) {
      lines.push(`- \`@${k}\`: \`${v}\``);
    }
  }

  if (el.text && el.children.length === 0 && el.text.length <= 120) {
    lines.push(`**Value:** \`${el.text}\``);
  }

  return {
    contents: { kind: "markdown", value: lines.join("\n\n") },
    range: spanToRange(lineStarts, source.length, el.startOffset, el.openTagEndOffset),
  };
}

/**
 * Provides context-aware MusicXML completions for steps, octaves, clefs, and elements.
 */
export function getMusicXmlCompletions(source: string, position: MusicXmlLspPosition): MusicXmlLspCompletionItem[] {
  const lineStarts = buildLineStarts(source);
  const offset = positionToOffset(lineStarts, source, position);
  const prefix = source.slice(Math.max(0, offset - 32), offset);

  if (/<step>$/.test(prefix)) {
    return ["C", "D", "E", "F", "G", "A", "B"].map((s) => ({
      label: s,
      kind: 12,
      detail: `Pitch step ${s}`,
      insertText: `${s}</step>`,
    }));
  }

  if (/<octave>$/.test(prefix)) {
    return ["3", "4", "5", "6"].map((o) => ({
      label: o,
      kind: 12,
      detail: `Octave ${o}`,
      insertText: `${o}</octave>`,
    }));
  }

  return Object.entries(MUSICXML_ELEMENT_DOCS).map(([tag, doc]) => ({
    label: tag,
    kind: 7,
    detail: "MusicXML element",
    documentation: doc,
    insertText:
      tag === "rest" || tag === "chord"
        ? `<${tag}/>`
        : tag === "note"
          ? `<note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>`
          : `<${tag}></${tag}>`,
  }));
}
