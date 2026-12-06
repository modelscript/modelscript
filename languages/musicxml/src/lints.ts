// SPDX-License-Identifier: AGPL-3.0-or-later

import { MusicXmlErrorCode } from "./errors.js";
import {
  RATIONAL_ZERO,
  addRational,
  equalsRational,
  expectedMusicXmlMeasureDuration,
  formatRational,
  rational,
  subRational,
  type Rational,
} from "./rational.js";

export interface MusicXmlSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: MusicXmlSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => MusicXmlSyntaxNode | null) | undefined;
}

export interface MusicXmlLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface MusicXmlElement {
  name: string;
  attrs: Record<string, string>;
  attrSpans: Record<string, { startOffset: number; endOffset: number }>;
  children: MusicXmlElement[];
  text: string;
  startOffset: number;
  endOffset: number;
}

function getChildren(node: MusicXmlSyntaxNode): MusicXmlSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: MusicXmlSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: MusicXmlSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: MusicXmlSyntaxNode, sourceText?: string): string {
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset).trim();
  }
  if (node.text !== undefined) return node.text.trim();
  return getChildren(node)
    .map((c) => textOf(c, sourceText))
    .join(" ")
    .trim();
}

function stripQuotes(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function extractTagHead(
  tagHeadNode: MusicXmlSyntaxNode,
  sourceText?: string,
): {
  name: string;
  attrs: Record<string, string>;
  attrSpans: Record<string, { startOffset: number; endOffset: number }>;
} {
  const ch = getChildren(tagHeadNode);
  const nameNode = ch.find((c) => c.type === "XmlName");
  const name = nameNode ? textOf(nameNode, sourceText) : "";
  const attrs: Record<string, string> = {};
  const attrSpans: Record<string, { startOffset: number; endOffset: number }> = {};

  for (const child of ch) {
    if (child.type === "Attribute") {
      const attrCh = getChildren(child);
      const attrNameNode = attrCh.find((c) => c.type === "XmlName");
      const attrValNode = attrCh.find((c) => c.type === "AttrValue");
      if (attrNameNode && attrValNode) {
        const attrName = textOf(attrNameNode, sourceText);
        attrs[attrName] = stripQuotes(textOf(attrValNode, sourceText));
        attrSpans[attrName] = spanOf(attrValNode);
      }
    }
  }
  return { name, attrs, attrSpans };
}

function buildMusicXmlTreeFromCst(
  node: MusicXmlSyntaxNode,
  sourceText: string | undefined,
  diagnostics: MusicXmlLintDiagnostic[],
): MusicXmlElement[] {
  if (node.type === "ERROR" || node.isError) {
    const span = spanOf(node);
    const snippet = textOf(node, sourceText).slice(0, 32);
    diagnostics.push({
      code: MusicXmlErrorCode.PARSE_ERROR.code,
      rule: MusicXmlErrorCode.PARSE_ERROR.rule,
      severity: MusicXmlErrorCode.PARSE_ERROR.severity,
      message: MusicXmlErrorCode.PARSE_ERROR.message(snippet),
      ...span,
    });
    return [];
  }

  if (node.type === "Element") {
    const ch = getChildren(node);
    const emptyTag = ch.find((c) => c.type === "EmptyTag");
    const startTag = ch.find((c) => c.type === "StartTag");
    const closeTag = ch.find((c) => c.type === "CloseTag");
    const span = spanOf(node);

    let headNode: MusicXmlSyntaxNode | undefined;
    if (emptyTag) {
      headNode = getChildren(emptyTag).find((c) => c.type === "TagHead");
    } else if (startTag) {
      headNode = getChildren(startTag).find((c) => c.type === "TagHead");
    }

    const { name, attrs, attrSpans } = headNode
      ? extractTagHead(headNode, sourceText)
      : { name: "", attrs: {}, attrSpans: {} };

    if (closeTag && name) {
      const closeNameNode = getChildren(closeTag).find((c) => c.type === "XmlName");
      const closeName = closeNameNode ? textOf(closeNameNode, sourceText) : "";
      if (closeName && closeName !== name) {
        diagnostics.push({
          code: MusicXmlErrorCode.MISMATCHED_TAG.code,
          rule: MusicXmlErrorCode.MISMATCHED_TAG.rule,
          severity: MusicXmlErrorCode.MISMATCHED_TAG.severity,
          message: MusicXmlErrorCode.MISMATCHED_TAG.message(name, closeName),
          ...spanOf(closeTag),
        });
      }
    }

    const childElements: MusicXmlElement[] = [];
    const textChunks: string[] = [];
    for (const c of ch) {
      if (c.type === "EmptyTag" || c.type === "StartTag" || c.type === "CloseTag") continue;
      if (c.type === "Text" || c.type === "TextChunk") {
        const txt = textOf(c, sourceText);
        if (txt) textChunks.push(txt);
        continue;
      }
      if (c.type === "CData") {
        const raw = textOf(c, sourceText);
        const inner = raw.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "");
        if (inner) textChunks.push(inner);
        continue;
      }
      childElements.push(...buildMusicXmlTreeFromCst(c, sourceText, diagnostics));
    }

    let text = textChunks.join(" ").trim();
    if (text.length === 0 && childElements.length === 0 && startTag && closeTag && sourceText !== undefined) {
      const startEnd = spanOf(startTag).endOffset;
      const closeStart = spanOf(closeTag).startOffset;
      if (closeStart >= startEnd) {
        text = sourceText.slice(startEnd, closeStart).replace(/\s+/g, " ").trim();
      }
    }

    return [
      {
        name,
        attrs,
        attrSpans,
        children: childElements,
        text,
        ...span,
      },
    ];
  }

  const out: MusicXmlElement[] = [];
  for (const c of getChildren(node)) {
    out.push(...buildMusicXmlTreeFromCst(c, sourceText, diagnostics));
  }
  return out;
}

function parseAttributesFromRaw(
  rawAttrs: string,
  baseOffset: number,
): {
  attrs: Record<string, string>;
  attrSpans: Record<string, { startOffset: number; endOffset: number }>;
} {
  const attrs: Record<string, string> = {};
  const attrSpans: Record<string, { startOffset: number; endOffset: number }> = {};
  const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    const key = m[1]!;
    const val = m[2] ?? m[3] ?? "";
    const eqIdx = m[0].indexOf("=");
    const valStart = baseOffset + m.index + eqIdx + 1;
    attrs[key] = val;
    attrSpans[key] = { startOffset: valStart, endOffset: baseOffset + m.index + m[0].length };
  }
  return { attrs, attrSpans };
}

/** Lightweight pure-TS MusicXML tree parser for standalone linting without WASM. */
function parseMusicXmlFallback(sourceText: string, diagnostics: MusicXmlLintDiagnostic[]): MusicXmlElement[] {
  const roots: MusicXmlElement[] = [];
  const stack: Array<{
    el: MusicXmlElement;
    textParts: string[];
  }> = [];

  const tokenRe =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[\s\S]*?>|<\/([A-Za-z_:][A-Za-z0-9_.:-]*)\s*>|<([A-Za-z_:][A-Za-z0-9_.:-]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

  let lastCursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(sourceText)) !== null) {
    if (m.index > lastCursor && stack.length > 0) {
      stack[stack.length - 1]!.textParts.push(sourceText.slice(lastCursor, m.index));
    }
    lastCursor = m.index + m[0].length;

    const full = m[0];
    if (full.startsWith("<!--") || full.startsWith("<?") || full.startsWith("<!DOCTYPE")) {
      continue;
    }
    if (m[1] !== undefined) {
      if (stack.length > 0) stack[stack.length - 1]!.textParts.push(m[1]);
      continue;
    }
    if (m[2]) {
      const closeName = m[2];
      const topFrame = stack.pop();
      if (!topFrame) {
        diagnostics.push({
          code: MusicXmlErrorCode.PARSE_ERROR.code,
          rule: MusicXmlErrorCode.PARSE_ERROR.rule,
          severity: MusicXmlErrorCode.PARSE_ERROR.severity,
          message: MusicXmlErrorCode.PARSE_ERROR.message(full),
          startOffset: m.index,
          endOffset: m.index + full.length,
        });
      } else {
        topFrame.el.endOffset = m.index + full.length;
        topFrame.el.text = topFrame.textParts.join("").replace(/\s+/g, " ").trim();
        if (topFrame.el.name !== closeName) {
          diagnostics.push({
            code: MusicXmlErrorCode.MISMATCHED_TAG.code,
            rule: MusicXmlErrorCode.MISMATCHED_TAG.rule,
            severity: MusicXmlErrorCode.MISMATCHED_TAG.severity,
            message: MusicXmlErrorCode.MISMATCHED_TAG.message(topFrame.el.name, closeName),
            startOffset: m.index,
            endOffset: m.index + full.length,
          });
        }
      }
      continue;
    }

    const tagName = m[3]!;
    const rawAttrs = m[4] ?? "";
    const selfClosing = m[5] === "/";
    const attrsOffset = m.index + 1 + tagName.length;
    const { attrs, attrSpans } = parseAttributesFromRaw(rawAttrs, attrsOffset);
    const el: MusicXmlElement = {
      name: tagName,
      attrs,
      attrSpans,
      children: [],
      text: "",
      startOffset: m.index,
      endOffset: m.index + full.length,
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.el.children.push(el);
    } else {
      roots.push(el);
    }
    if (!selfClosing) {
      stack.push({ el, textParts: [] });
    }
  }

  for (const unclosed of stack) {
    unclosed.el.text = unclosed.textParts.join("").replace(/\s+/g, " ").trim();
    diagnostics.push({
      code: MusicXmlErrorCode.PARSE_ERROR.code,
      rule: MusicXmlErrorCode.PARSE_ERROR.rule,
      severity: MusicXmlErrorCode.PARSE_ERROR.severity,
      message: MusicXmlErrorCode.PARSE_ERROR.message(`<${unclosed.el.name}>`),
      startOffset: unclosed.el.startOffset,
      endOffset: unclosed.el.endOffset,
    });
  }

  return roots;
}

function findChild(el: MusicXmlElement, name: string): MusicXmlElement | undefined {
  return el.children.find((c) => c.name === name);
}

function findChildren(el: MusicXmlElement, name: string): MusicXmlElement[] {
  return el.children.filter((c) => c.name === name);
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return n > 0 ? n : null;
}

function parseNonNegativeDuration(raw: string | undefined): Rational | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return rational(Number.parseInt(trimmed, 10), 1);
  }
  return null;
}

function validatePitchSubtree(el: MusicXmlElement, diagnostics: MusicXmlLintDiagnostic[]): void {
  if (el.name === "step") {
    const val = el.text.trim();
    if (!/^[A-G]$/.test(val)) {
      diagnostics.push({
        code: MusicXmlErrorCode.INVALID_STEP.code,
        rule: MusicXmlErrorCode.INVALID_STEP.rule,
        severity: MusicXmlErrorCode.INVALID_STEP.severity,
        message: MusicXmlErrorCode.INVALID_STEP.message(val),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }
  } else if (el.name === "octave") {
    const val = el.text.trim();
    if (!/^[0-9]$/.test(val)) {
      diagnostics.push({
        code: MusicXmlErrorCode.INVALID_OCTAVE.code,
        rule: MusicXmlErrorCode.INVALID_OCTAVE.rule,
        severity: MusicXmlErrorCode.INVALID_OCTAVE.severity,
        message: MusicXmlErrorCode.INVALID_OCTAVE.message(val),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }
  }
  for (const child of el.children) {
    validatePitchSubtree(child, diagnostics);
  }
}

function validateMusicXmlTrees(roots: MusicXmlElement[], diagnostics: MusicXmlLintDiagnostic[]): void {
  const declaredParts = new Set<string>();
  let hasPartList = false;

  const collectPartList = (el: MusicXmlElement): void => {
    if (el.name === "part-list") {
      hasPartList = true;
      for (const sp of findChildren(el, "score-part")) {
        const id = sp.attrs["id"];
        if (id) declaredParts.add(id);
      }
      return;
    }
    for (const c of el.children) collectPartList(c);
  };

  for (const root of roots) collectPartList(root);

  const validatePart = (partEl: MusicXmlElement): void => {
    const partId = partEl.attrs["id"] ?? "";
    if (hasPartList && (!partId || !declaredParts.has(partId))) {
      const span = partEl.attrSpans["id"] ?? {
        startOffset: partEl.startOffset,
        endOffset: partEl.endOffset,
      };
      diagnostics.push({
        code: MusicXmlErrorCode.UNDECLARED_PART.code,
        rule: MusicXmlErrorCode.UNDECLARED_PART.rule,
        severity: MusicXmlErrorCode.UNDECLARED_PART.severity,
        message: MusicXmlErrorCode.UNDECLARED_PART.message(partId),
        ...span,
      });
    }

    let divisions: number | null = null;
    let beats: number | null = null;
    let beatType: number | null = null;
    let measureIndex = 0;

    for (const measureEl of findChildren(partEl, "measure")) {
      measureIndex++;
      const measureNum = measureEl.attrs["number"] ?? String(measureIndex);

      for (const attrEl of findChildren(measureEl, "attributes")) {
        const divEl = findChild(attrEl, "divisions");
        if (divEl) {
          const parsedDiv = parsePositiveInt(divEl.text);
          if (parsedDiv !== null) divisions = parsedDiv;
        }
        const timeEl = findChild(attrEl, "time");
        if (timeEl) {
          const beatsEl = findChild(timeEl, "beats");
          const beatTypeEl = findChild(timeEl, "beat-type");
          const parsedBeats = parsePositiveInt(beatsEl?.text);
          const parsedBeatType = parsePositiveInt(beatTypeEl?.text);
          if (parsedBeats !== null && parsedBeatType !== null) {
            beats = parsedBeats;
            beatType = parsedBeatType;
          }
        }
      }

      // Validate all <step> and <octave> elements in this measure
      validatePitchSubtree(measureEl, diagnostics);

      const expected =
        divisions !== null && beats !== null && beatType !== null
          ? expectedMusicXmlMeasureDuration(divisions, beats, beatType)
          : null;

      if (measureEl.attrs["implicit"] === "yes" || expected === null) {
        continue;
      }

      // Track cursor and per-voice sums cleanly across <note>, <chord>, <forward>, <backup>
      let hasTimedNotes = false;
      const voiceTotals = new Map<string, Rational>();
      let hasExplicitVoice = false;
      let cursor = RATIONAL_ZERO;
      let usedBackup = false;

      for (const child of measureEl.children) {
        if (child.name === "note") {
          if (findChild(child, "grace") || findChild(child, "chord")) {
            continue;
          }
          const durEl = findChild(child, "duration");
          const dur = parseNonNegativeDuration(durEl?.text);
          if (dur === null) continue;
          hasTimedNotes = true;
          cursor = addRational(cursor, dur);
          const voiceEl = findChild(child, "voice");
          const voiceId = voiceEl?.text.trim() || "1";
          if (voiceEl && voiceEl.text.trim()) hasExplicitVoice = true;
          voiceTotals.set(voiceId, addRational(voiceTotals.get(voiceId) ?? RATIONAL_ZERO, dur));
        } else if (child.name === "forward") {
          const durEl = findChild(child, "duration");
          const dur = parseNonNegativeDuration(durEl?.text);
          if (dur === null) continue;
          hasTimedNotes = true;
          cursor = addRational(cursor, dur);
          const voiceEl = findChild(child, "voice");
          const voiceId = voiceEl?.text.trim() || "1";
          if (voiceEl && voiceEl.text.trim()) hasExplicitVoice = true;
          voiceTotals.set(voiceId, addRational(voiceTotals.get(voiceId) ?? RATIONAL_ZERO, dur));
        } else if (child.name === "backup") {
          const durEl = findChild(child, "duration");
          const dur = parseNonNegativeDuration(durEl?.text);
          if (dur !== null) {
            usedBackup = true;
            cursor = subRational(cursor, dur);
          }
        }
      }

      if (!hasTimedNotes) continue;

      if (hasExplicitVoice) {
        for (const total of voiceTotals.values()) {
          if (!equalsRational(total, expected)) {
            diagnostics.push({
              code: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.code,
              rule: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.rule,
              severity: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.severity,
              message: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.message(
                partId || "?",
                measureNum,
                formatRational(total),
                formatRational(expected),
              ),
              startOffset: measureEl.startOffset,
              endOffset: measureEl.endOffset,
            });
            break;
          }
        }
      } else if (!usedBackup) {
        const total = voiceTotals.get("1") ?? RATIONAL_ZERO;
        if (!equalsRational(total, expected)) {
          diagnostics.push({
            code: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.code,
            rule: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.rule,
            severity: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.severity,
            message: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.message(
              partId || "?",
              measureNum,
              formatRational(total),
              formatRational(expected),
            ),
            startOffset: measureEl.startOffset,
            endOffset: measureEl.endOffset,
          });
        }
      } else if (!equalsRational(cursor, expected) && !equalsRational(cursor, RATIONAL_ZERO)) {
        diagnostics.push({
          code: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.code,
          rule: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.rule,
          severity: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.severity,
          message: MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.message(
            partId || "?",
            measureNum,
            formatRational(cursor),
            formatRational(expected),
          ),
          startOffset: measureEl.startOffset,
          endOffset: measureEl.endOffset,
        });
      }
    }
  };

  const walk = (el: MusicXmlElement): void => {
    if (el.name === "part") {
      validatePart(el);
      return;
    }
    if (el.name === "note" || el.name === "pitch" || el.name === "step" || el.name === "octave") {
      validatePitchSubtree(el, diagnostics);
      return;
    }
    for (const c of el.children) walk(c);
  };

  for (const root of roots) walk(root);
}

/**
 * Runs static semantic and musical lints over a parsed `@modelscript/musicxml` WASM GLR CST:
 * - `MXML1001` / `MXML1002`: XML syntax & mismatched tag errors
 * - `MXML2001`: Undeclared `<part id="...">` not listed in `<part-list>`
 * - `MXML2002` / `MXML2003`: Invalid `<step>` (`A`–`G`) or `<octave>` (`0`–`9`)
 * - `MXML3001`: Exact rational measure duration sum mismatch vs `<divisions>*<beats>*4/<beat-type>`
 */
export function lintMusicXmlDocument(rootNode: MusicXmlSyntaxNode, sourceText?: string): MusicXmlLintDiagnostic[] {
  const diagnostics: MusicXmlLintDiagnostic[] = [];
  const roots = buildMusicXmlTreeFromCst(rootNode, sourceText, diagnostics);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === MusicXmlErrorCode.PARSE_ERROR.code)) {
    const span = spanOf(rootNode);
    diagnostics.push({
      code: MusicXmlErrorCode.PARSE_ERROR.code,
      rule: MusicXmlErrorCode.PARSE_ERROR.rule,
      severity: MusicXmlErrorCode.PARSE_ERROR.severity,
      message: MusicXmlErrorCode.PARSE_ERROR.message("document"),
      ...span,
    });
  }

  validateMusicXmlTrees(roots, diagnostics);
  return diagnostics;
}

/**
 * Pure-TS MusicXML linter usable when no pre-parsed CST is supplied.
 */
export function lintMusicXmlSource(sourceText: string): MusicXmlLintDiagnostic[] {
  const diagnostics: MusicXmlLintDiagnostic[] = [];
  const roots = parseMusicXmlFallback(sourceText, diagnostics);
  validateMusicXmlTrees(roots, diagnostics);
  return diagnostics;
}
