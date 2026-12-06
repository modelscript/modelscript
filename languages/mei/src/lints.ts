// SPDX-License-Identifier: AGPL-3.0-or-later

import { MeiErrorCode } from "./errors.js";
import {
  RATIONAL_ZERO,
  addRational,
  compareRational,
  equalsRational,
  formatRational,
  mulRational,
  parseMeiDuration,
  rational,
  type Rational,
} from "./rational.js";

export interface MeiSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: MeiSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => MeiSyntaxNode | null) | undefined;
}

export interface MeiLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface MeiElement {
  name: string;
  attrs: Record<string, string>;
  attrSpans: Record<string, { startOffset: number; endOffset: number }>;
  children: MeiElement[];
  startOffset: number;
  endOffset: number;
}

interface TimedPitchEvent {
  voiceId: string;
  start: Rational;
  end: Rational;
  midi: number;
  pitchLabel: string;
  measureLabel: string;
  startOffset: number;
  endOffset: number;
}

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

function getChildren(node: MeiSyntaxNode): MeiSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: MeiSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: MeiSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: MeiSyntaxNode, sourceText?: string): string {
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
  tagHeadNode: MeiSyntaxNode,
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

function buildMeiTreeFromCst(
  node: MeiSyntaxNode,
  sourceText: string | undefined,
  diagnostics: MeiLintDiagnostic[],
): MeiElement[] {
  if (node.type === "ERROR" || node.isError) {
    const span = spanOf(node);
    const snippet = textOf(node, sourceText).slice(0, 32);
    diagnostics.push({
      code: MeiErrorCode.PARSE_ERROR.code,
      rule: MeiErrorCode.PARSE_ERROR.rule,
      severity: MeiErrorCode.PARSE_ERROR.severity,
      message: MeiErrorCode.PARSE_ERROR.message(snippet),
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

    let headNode: MeiSyntaxNode | undefined;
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
          code: MeiErrorCode.MISMATCHED_TAG.code,
          rule: MeiErrorCode.MISMATCHED_TAG.rule,
          severity: MeiErrorCode.MISMATCHED_TAG.severity,
          message: MeiErrorCode.MISMATCHED_TAG.message(name, closeName),
          ...spanOf(closeTag),
        });
      }
    }

    const childElements: MeiElement[] = [];
    for (const c of ch) {
      if (c.type === "EmptyTag" || c.type === "StartTag" || c.type === "CloseTag") continue;
      childElements.push(...buildMeiTreeFromCst(c, sourceText, diagnostics));
    }

    return [
      {
        name,
        attrs,
        attrSpans,
        children: childElements,
        ...span,
      },
    ];
  }

  const out: MeiElement[] = [];
  for (const c of getChildren(node)) {
    out.push(...buildMeiTreeFromCst(c, sourceText, diagnostics));
  }
  return out;
}

function parseAttributesFromRaw(
  rawAttrs: string,
  baseOffset: number,
): { attrs: Record<string, string>; attrSpans: Record<string, { startOffset: number; endOffset: number }> } {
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

/** Lightweight pure-TS MEI XML tree parser for standalone linting without WASM. */
function parseMeiXmlFallback(sourceText: string, diagnostics: MeiLintDiagnostic[]): MeiElement[] {
  const roots: MeiElement[] = [];
  const stack: MeiElement[] = [];
  const tokenRe =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/([A-Za-z_:][A-Za-z0-9_.:-]*)\s*>|<([A-Za-z_:][A-Za-z0-9_.:-]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(sourceText)) !== null) {
    const full = m[0];
    if (full.startsWith("<!--") || full.startsWith("<?") || full.startsWith("<![CDATA[")) {
      continue;
    }
    if (m[1]) {
      const closeName = m[1];
      const top = stack.pop();
      if (!top) {
        diagnostics.push({
          code: MeiErrorCode.PARSE_ERROR.code,
          rule: MeiErrorCode.PARSE_ERROR.rule,
          severity: MeiErrorCode.PARSE_ERROR.severity,
          message: MeiErrorCode.PARSE_ERROR.message(full),
          startOffset: m.index,
          endOffset: m.index + full.length,
        });
      } else {
        top.endOffset = m.index + full.length;
        if (top.name !== closeName) {
          diagnostics.push({
            code: MeiErrorCode.MISMATCHED_TAG.code,
            rule: MeiErrorCode.MISMATCHED_TAG.rule,
            severity: MeiErrorCode.MISMATCHED_TAG.severity,
            message: MeiErrorCode.MISMATCHED_TAG.message(top.name, closeName),
            startOffset: m.index,
            endOffset: m.index + full.length,
          });
        }
      }
      continue;
    }

    const tagName = m[2]!;
    const rawAttrs = m[3] ?? "";
    const selfClosing = m[4] === "/";
    const attrsOffset = m.index + 1 + tagName.length;
    const { attrs, attrSpans } = parseAttributesFromRaw(rawAttrs, attrsOffset);
    const el: MeiElement = {
      name: tagName,
      attrs,
      attrSpans,
      children: [],
      startOffset: m.index,
      endOffset: m.index + full.length,
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(el);
    } else {
      roots.push(el);
    }
    if (!selfClosing) {
      stack.push(el);
    }
  }

  for (const unclosed of stack) {
    diagnostics.push({
      code: MeiErrorCode.PARSE_ERROR.code,
      rule: MeiErrorCode.PARSE_ERROR.rule,
      severity: MeiErrorCode.PARSE_ERROR.severity,
      message: MeiErrorCode.PARSE_ERROR.message(`<${unclosed.name}>`),
      startOffset: unclosed.startOffset,
      endOffset: unclosed.endOffset,
    });
  }

  return roots;
}

function validatePitchAttributes(el: MeiElement, diagnostics: MeiLintDiagnostic[]): void {
  const pname = el.attrs["pname"];
  if (pname !== undefined && !/^[a-g]$/.test(pname)) {
    const span = el.attrSpans["pname"] ?? { startOffset: el.startOffset, endOffset: el.endOffset };
    diagnostics.push({
      code: MeiErrorCode.INVALID_PNAME.code,
      rule: MeiErrorCode.INVALID_PNAME.rule,
      severity: MeiErrorCode.INVALID_PNAME.severity,
      message: MeiErrorCode.INVALID_PNAME.message(pname),
      ...span,
    });
  }

  const oct = el.attrs["oct"];
  if (oct !== undefined && !/^[0-9]$/.test(oct)) {
    const span = el.attrSpans["oct"] ?? { startOffset: el.startOffset, endOffset: el.endOffset };
    diagnostics.push({
      code: MeiErrorCode.INVALID_OCT.code,
      rule: MeiErrorCode.INVALID_OCT.rule,
      severity: MeiErrorCode.INVALID_OCT.severity,
      message: MeiErrorCode.INVALID_OCT.message(oct),
      ...span,
    });
  }
}

function computeMidiPitch(el: MeiElement): number | null {
  const pname = el.attrs["pname"];
  const oct = el.attrs["oct"];
  if (!pname || !oct || !/^[a-g]$/.test(pname) || !/^[0-9]$/.test(oct)) {
    return null;
  }
  const pc = PITCH_CLASS_SEMITONES[pname]!;
  const octNum = Number.parseInt(oct, 10);
  const accidRaw = el.attrs["accid"] ?? el.attrs["accid.ges"] ?? "";
  const accidOffset = ACCID_SEMITONES[accidRaw] ?? 0;
  return (octNum + 1) * 12 + pc + accidOffset;
}

function parseMeter(attrs: Record<string, string>): Rational | null {
  const countStr = attrs["meter.count"];
  const unitStr = attrs["meter.unit"];
  if (!countStr || !unitStr) return null;
  if (!/^\d+$/.test(countStr.trim()) || !/^\d+$/.test(unitStr.trim())) return null;
  const count = Number.parseInt(countStr.trim(), 10);
  const unit = Number.parseInt(unitStr.trim(), 10);
  if (count <= 0 || unit <= 0) return null;
  return rational(count, unit);
}

function hasAnyEventDescendant(el: MeiElement): boolean {
  if (el.name === "note" || el.name === "rest" || el.name === "chord" || el.name === "mRest" || el.name === "space") {
    return true;
  }
  return el.children.some(hasAnyEventDescendant);
}

interface LayerAccumResult {
  duration: Rational;
  hasDurationalEvents: boolean;
  events: TimedPitchEvent[];
}

function accumulateLayerEvents(
  elements: MeiElement[],
  startTime: Rational,
  voiceId: string,
  measureLabel: string,
  activeMeter: Rational | null,
  diagnostics: MeiLintDiagnostic[],
): LayerAccumResult {
  let cursor = startTime;
  let totalDur = RATIONAL_ZERO;
  let hasDurationalEvents = false;
  const events: TimedPitchEvent[] = [];

  for (const el of elements) {
    if (el.name === "note") {
      validatePitchAttributes(el, diagnostics);
      if (el.attrs["grace"] !== undefined) {
        continue;
      }
      const dur = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
      if (dur) {
        hasDurationalEvents = true;
        const end = addRational(cursor, dur);
        const midi = computeMidiPitch(el);
        if (midi !== null) {
          events.push({
            voiceId,
            start: cursor,
            end,
            midi,
            pitchLabel: `${el.attrs["pname"]!}${el.attrs["oct"]!}`,
            measureLabel,
            startOffset: el.startOffset,
            endOffset: el.endOffset,
          });
        }
        cursor = end;
        totalDur = addRational(totalDur, dur);
      } else {
        hasDurationalEvents = true;
      }
    } else if (el.name === "rest" || el.name === "space") {
      const dur = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
      hasDurationalEvents = true;
      if (dur) {
        cursor = addRational(cursor, dur);
        totalDur = addRational(totalDur, dur);
      }
    } else if (el.name === "mRest") {
      hasDurationalEvents = true;
      if (activeMeter) {
        cursor = addRational(cursor, activeMeter);
        totalDur = addRational(totalDur, activeMeter);
      }
    } else if (el.name === "chord") {
      let chordDur = parseMeiDuration(el.attrs["dur"], el.attrs["dots"]);
      const chordNotes: MeiElement[] = [];
      const collectChordNotes = (node: MeiElement): void => {
        if (node.name === "note") {
          validatePitchAttributes(node, diagnostics);
          chordNotes.push(node);
          if (!chordDur) {
            chordDur = parseMeiDuration(node.attrs["dur"], node.attrs["dots"]);
          }
          return;
        }
        for (const c of node.children) collectChordNotes(c);
      };
      collectChordNotes(el);

      hasDurationalEvents = true;
      if (chordDur) {
        const end = addRational(cursor, chordDur);
        for (const noteEl of chordNotes) {
          const midi = computeMidiPitch(noteEl);
          if (midi !== null) {
            events.push({
              voiceId,
              start: cursor,
              end,
              midi,
              pitchLabel: `${noteEl.attrs["pname"]!}${noteEl.attrs["oct"]!}`,
              measureLabel,
              startOffset: noteEl.startOffset,
              endOffset: noteEl.endOffset,
            });
          }
        }
        cursor = end;
        totalDur = addRational(totalDur, chordDur);
      }
    } else if (el.name === "beam" || el.name === "tuplet") {
      const inner = accumulateLayerEvents(el.children, cursor, voiceId, measureLabel, activeMeter, diagnostics);
      if (inner.hasDurationalEvents) hasDurationalEvents = true;
      let innerDur = inner.duration;
      if (el.name === "tuplet") {
        const num = Number.parseInt(el.attrs["num"] ?? "", 10);
        const numbase = Number.parseInt(el.attrs["numbase"] ?? "", 10);
        if (Number.isFinite(num) && Number.isFinite(numbase) && num > 0 && numbase > 0) {
          innerDur = mulRational(innerDur, rational(numbase, num));
        }
      }
      events.push(...inner.events);
      cursor = addRational(cursor, innerDur);
      totalDur = addRational(totalDur, innerDur);
    } else if (el.name === "app") {
      const lem = el.children.find((c) => c.name === "lem");
      const rdgList = el.children.filter((c) => c.name === "rdg");
      const activeReading = lem ?? rdgList[0];
      if (activeReading) {
        const res = accumulateLayerEvents(
          activeReading.children,
          cursor,
          voiceId,
          measureLabel,
          activeMeter,
          diagnostics,
        );
        if (res.hasDurationalEvents) hasDurationalEvents = true;
        events.push(...res.events);
        cursor = addRational(cursor, res.duration);
        totalDur = addRational(totalDur, res.duration);
      }
      // Also validate pitch attributes inside non-selected readings
      for (const alt of rdgList) {
        if (alt === activeReading) continue;
        validateAllNotesInSubtree(alt, diagnostics);
      }
    } else {
      const inner = accumulateLayerEvents(el.children, cursor, voiceId, measureLabel, activeMeter, diagnostics);
      if (inner.hasDurationalEvents) hasDurationalEvents = true;
      events.push(...inner.events);
      cursor = addRational(cursor, inner.duration);
      totalDur = addRational(totalDur, inner.duration);
    }
  }

  return { duration: totalDur, hasDurationalEvents, events };
}

function validateAllNotesInSubtree(el: MeiElement, diagnostics: MeiLintDiagnostic[]): void {
  if (el.name === "note") {
    validatePitchAttributes(el, diagnostics);
  }
  for (const c of el.children) {
    validateAllNotesInSubtree(c, diagnostics);
  }
}

function detectParallelVoiceLeading(
  eventsByVoice: ReadonlyMap<string, TimedPitchEvent[]>,
  diagnostics: MeiLintDiagnostic[],
): void {
  const voiceIds = [...eventsByVoice.keys()].sort();
  if (voiceIds.length < 2) return;

  for (let i = 0; i < voiceIds.length; i++) {
    for (let j = i + 1; j < voiceIds.length; j++) {
      const voiceA = voiceIds[i]!;
      const voiceB = voiceIds[j]!;
      const eventsA = eventsByVoice.get(voiceA) ?? [];
      const eventsB = eventsByVoice.get(voiceB) ?? [];
      if (eventsA.length < 2 || eventsB.length < 2) continue;

      const sliceKeys = new Map<string, Rational>();
      for (const ev of eventsA) sliceKeys.set(formatRational(ev.start), ev.start);
      for (const ev of eventsB) sliceKeys.set(formatRational(ev.start), ev.start);
      const times = [...sliceKeys.values()].sort(compareRational);

      const soundingAt = (evs: TimedPitchEvent[], t: Rational): TimedPitchEvent[] =>
        evs.filter((ev) => compareRational(ev.start, t) <= 0 && compareRational(t, ev.end) < 0);

      for (let k = 1; k < times.length; k++) {
        const tPrev = times[k - 1]!;
        const tCurr = times[k]!;
        const prevAs = soundingAt(eventsA, tPrev);
        const prevBs = soundingAt(eventsB, tPrev);
        const currAs = soundingAt(eventsA, tCurr).filter((ev) => equalsRational(ev.start, tCurr));
        const currBs = soundingAt(eventsB, tCurr).filter((ev) => equalsRational(ev.start, tCurr));
        if (prevAs.length === 0 || prevBs.length === 0 || currAs.length === 0 || currBs.length === 0) {
          continue;
        }

        let flagged = false;
        for (const pA of prevAs) {
          for (const pB of prevBs) {
            const prevInterval = Math.abs(pA.midi - pB.midi) % 12;
            if (prevInterval !== 7 && prevInterval !== 0) continue;

            for (const cA of currAs) {
              for (const cB of currBs) {
                const deltaA = cA.midi - pA.midi;
                const deltaB = cB.midi - pB.midi;
                if (deltaA === 0 || deltaB === 0 || deltaA * deltaB <= 0) continue;

                const currInterval = Math.abs(cA.midi - cB.midi) % 12;
                if (prevInterval === 7 && currInterval === 7) {
                  const detail = `${pA.pitchLabel}->${cA.pitchLabel} against ${pB.pitchLabel}->${cB.pitchLabel}`;
                  diagnostics.push({
                    code: MeiErrorCode.PARALLEL_FIFTHS.code,
                    rule: MeiErrorCode.PARALLEL_FIFTHS.rule,
                    severity: MeiErrorCode.PARALLEL_FIFTHS.severity,
                    message: MeiErrorCode.PARALLEL_FIFTHS.message(voiceA, voiceB, cA.measureLabel, detail),
                    startOffset: Math.min(cA.startOffset, cB.startOffset),
                    endOffset: Math.max(cA.endOffset, cB.endOffset),
                  });
                  flagged = true;
                  break;
                }
                if (prevInterval === 0 && currInterval === 0) {
                  const detail = `${pA.pitchLabel}->${cA.pitchLabel} against ${pB.pitchLabel}->${cB.pitchLabel}`;
                  diagnostics.push({
                    code: MeiErrorCode.PARALLEL_OCTAVES.code,
                    rule: MeiErrorCode.PARALLEL_OCTAVES.rule,
                    severity: MeiErrorCode.PARALLEL_OCTAVES.severity,
                    message: MeiErrorCode.PARALLEL_OCTAVES.message(voiceA, voiceB, cA.measureLabel, detail),
                    startOffset: Math.min(cA.startOffset, cB.startOffset),
                    endOffset: Math.max(cA.endOffset, cB.endOffset),
                  });
                  flagged = true;
                  break;
                }
              }
              if (flagged) break;
            }
            if (flagged) break;
          }
          if (flagged) break;
        }
      }
    }
  }
}

function validateMeiTrees(roots: MeiElement[], diagnostics: MeiLintDiagnostic[]): void {
  let defaultMeter: Rational | null = null;
  const staffMeters = new Map<string, Rational>();
  let measureTimeOffset = RATIONAL_ZERO;
  let measureCounter = 0;
  const eventsByVoice = new Map<string, TimedPitchEvent[]>();

  const registerStaffDefs = (el: MeiElement): void => {
    if (el.name === "staffDef") {
      const m = parseMeter(el.attrs);
      const staffN = el.attrs["n"];
      if (m && staffN) {
        staffMeters.set(staffN, m);
      }
    }
    for (const c of el.children) registerStaffDefs(c);
  };

  const processMeasure = (measureEl: MeiElement): void => {
    measureCounter++;
    const measureLabel = measureEl.attrs["n"] ? `#${measureEl.attrs["n"]}` : `#${measureCounter}`;

    if (!hasAnyEventDescendant(measureEl)) {
      diagnostics.push({
        code: MeiErrorCode.EMPTY_MEASURE.code,
        rule: MeiErrorCode.EMPTY_MEASURE.rule,
        severity: MeiErrorCode.EMPTY_MEASURE.severity,
        message: MeiErrorCode.EMPTY_MEASURE.message(measureLabel),
        startOffset: measureEl.startOffset,
        endOffset: measureEl.endOffset,
      });
      return;
    }

    const staves = measureEl.children.filter((c) => c.name === "staff");
    const staffEntries: Array<{ staffLabel: string; elements: MeiElement[]; isExplicitStaff: boolean }> =
      staves.length > 0
        ? staves.map((s, idx) => ({
            staffLabel: s.attrs["n"] ?? String(idx + 1),
            elements: s.children,
            isExplicitStaff: true,
          }))
        : [{ staffLabel: "1", elements: measureEl.children, isExplicitStaff: false }];

    let measureDuration = defaultMeter ?? RATIONAL_ZERO;

    for (const staffEntry of staffEntries) {
      const activeMeter = staffMeters.get(staffEntry.staffLabel) ?? defaultMeter;
      if (activeMeter && equalsRational(measureDuration, RATIONAL_ZERO)) {
        measureDuration = activeMeter;
      }

      const explicitLayers = staffEntry.isExplicitStaff ? staffEntry.elements.filter((c) => c.name === "layer") : [];
      const layerEntries =
        explicitLayers.length > 0
          ? explicitLayers.map((l, idx) => ({
              layerLabel: l.attrs["n"] ?? String(idx + 1),
              node: l,
              elements: l.children,
            }))
          : [{ layerLabel: "1", node: measureEl, elements: staffEntry.elements }];

      for (const layerEntry of layerEntries) {
        const voiceId = `staff ${staffEntry.staffLabel}, layer ${layerEntry.layerLabel}`;
        const acc = accumulateLayerEvents(
          layerEntry.elements,
          measureTimeOffset,
          voiceId,
          measureLabel,
          activeMeter,
          diagnostics,
        );

        if (acc.events.length > 0) {
          const list = eventsByVoice.get(voiceId) ?? [];
          list.push(...acc.events);
          eventsByVoice.set(voiceId, list);
        }

        if (activeMeter && acc.hasDurationalEvents && !equalsRational(acc.duration, activeMeter)) {
          diagnostics.push({
            code: MeiErrorCode.MEASURE_DURATION_MISMATCH.code,
            rule: MeiErrorCode.MEASURE_DURATION_MISMATCH.rule,
            severity: MeiErrorCode.MEASURE_DURATION_MISMATCH.severity,
            message: MeiErrorCode.MEASURE_DURATION_MISMATCH.message(
              measureLabel,
              staffEntry.staffLabel,
              layerEntry.layerLabel,
              formatRational(acc.duration),
              formatRational(activeMeter),
            ),
            startOffset: layerEntry.node.startOffset,
            endOffset: layerEntry.node.endOffset,
          });
        }

        if (compareRational(acc.duration, measureDuration) > 0 && !activeMeter) {
          measureDuration = acc.duration;
        }
      }
    }

    measureTimeOffset = addRational(measureTimeOffset, measureDuration);
  };

  const walk = (el: MeiElement): void => {
    if (el.name === "scoreDef") {
      const m = parseMeter(el.attrs);
      if (m) defaultMeter = m;
      registerStaffDefs(el);
      return;
    }
    if (el.name === "staffDef") {
      const m = parseMeter(el.attrs);
      const staffN = el.attrs["n"];
      if (m && staffN) staffMeters.set(staffN, m);
      return;
    }
    if (el.name === "measure") {
      processMeasure(el);
      return;
    }
    if (el.name === "note") {
      validatePitchAttributes(el, diagnostics);
      return;
    }
    for (const c of el.children) walk(c);
  };

  for (const root of roots) walk(root);
  detectParallelVoiceLeading(eventsByVoice, diagnostics);
}

/**
 * Runs static semantic and musical lints over a parsed `@modelscript/mei` WASM GLR CST:
 * - `MEI1001` / `MEI1002`: XML syntax & mismatched tag errors
 * - `MEI2001` / `MEI2002`: Invalid `@pname` (`a`–`g`) or `@oct` (`0`–`9`)
 * - `MEI3001`: Empty `<measure>`
 * - `MEI3002`: Measure duration mismatch against active `@meter.count`/`@meter.unit`
 * - `MEI4001` / `MEI4002`: Parallel fifths and parallel octaves across simultaneous voices/staves
 */
export function lintMeiDocument(rootNode: MeiSyntaxNode, sourceText?: string): MeiLintDiagnostic[] {
  const diagnostics: MeiLintDiagnostic[] = [];
  const roots = buildMeiTreeFromCst(rootNode, sourceText, diagnostics);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === MeiErrorCode.PARSE_ERROR.code)) {
    const span = spanOf(rootNode);
    diagnostics.push({
      code: MeiErrorCode.PARSE_ERROR.code,
      rule: MeiErrorCode.PARSE_ERROR.rule,
      severity: MeiErrorCode.PARSE_ERROR.severity,
      message: MeiErrorCode.PARSE_ERROR.message("document"),
      ...span,
    });
  }

  validateMeiTrees(roots, diagnostics);
  return diagnostics;
}

/**
 * Pure-TS MEI XML linter that parses and validates an MEI source string directly
 * without requiring a WASM parser instance.
 */
export function lintMeiSource(sourceText: string): MeiLintDiagnostic[] {
  const diagnostics: MeiLintDiagnostic[] = [];
  const roots = parseMeiXmlFallback(sourceText, diagnostics);
  validateMeiTrees(roots, diagnostics);
  return diagnostics;
}
