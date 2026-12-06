// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseLmnl, type LmnlAnnotation, type LmnlOpenTag } from "./parser.js";

export interface LmnlAnnotationSpan {
  readonly ownerId: string;
  readonly ownerTag: string;
  readonly name: string;
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
}

export interface LmnlStandoffSpan {
  readonly id: string;
  readonly tag: string;
  readonly start: number;
  readonly end: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly text: string;
  readonly annotations: Readonly<Record<string, readonly string[]>>;
  readonly isMilestone?: boolean | undefined;
}

export interface LmnlStandoffResult {
  readonly text: string;
  readonly spans: readonly LmnlStandoffSpan[];
  readonly annotations: readonly LmnlAnnotationSpan[];
  readonly milestones: readonly LmnlStandoffSpan[];
  readonly rangesByTag: Readonly<Record<string, readonly LmnlStandoffSpan[]>>;
}

interface OpenRangeEntry {
  readonly openTag: LmnlOpenTag;
  readonly id: string;
  readonly start: number;
  readonly rawAnnotations: LmnlAnnotation[];
}

function collectAnnotationMap(anns: readonly LmnlAnnotation[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const ann of anns) {
    let arr = out[ann.name];
    if (!arr) {
      arr = [];
      out[ann.name] = arr;
    }
    arr.push(ann.value);
  }
  return out;
}

/**
 * Lowers an LMNL document into plain base text, overlapping range spans,
 * inline annotation spans, and empty milestone spans.
 */
export function lowerLmnlToStandoffSpans(source: string): LmnlStandoffResult {
  const doc = parseLmnl(source);
  const textChunks: string[] = [];
  let textOffset = 0;
  let seqId = 1;

  const openStack: OpenRangeEntry[] = [];
  const spans: LmnlStandoffSpan[] = [];
  const annotationSpans: LmnlAnnotationSpan[] = [];
  const milestones: LmnlStandoffSpan[] = [];
  const rangesByTag: Record<string, LmnlStandoffSpan[]> = {};

  const indexSpan = (span: LmnlStandoffSpan): void => {
    let arr = rangesByTag[span.tag];
    if (!arr) {
      arr = [];
      rangesByTag[span.tag] = arr;
    }
    arr.push(span);
  };

  const recordAnnotations = (
    ownerId: string,
    ownerTag: string,
    start: number,
    end: number,
    anns: readonly LmnlAnnotation[],
  ): void => {
    for (const ann of anns) {
      annotationSpans.push({
        ownerId,
        ownerTag,
        name: ann.name,
        value: ann.value,
        start,
        end,
        sourceStart: ann.startOffset,
        sourceEnd: ann.endOffset,
      });
    }
  };

  for (const node of doc.nodes) {
    if (node.kind === "text") {
      textChunks.push(node.text);
      textOffset += node.text.length;
      continue;
    }

    if (node.kind === "open") {
      const id = `range-${seqId++}`;
      openStack.push({
        openTag: node,
        id,
        start: textOffset,
        rawAnnotations: [...node.annotations],
      });
      continue;
    }

    if (node.kind === "milestone") {
      const id = `milestone-${seqId++}`;
      const msSpan: LmnlStandoffSpan = {
        id,
        tag: node.name,
        start: textOffset,
        end: textOffset,
        sourceStart: node.startOffset,
        sourceEnd: node.endOffset,
        text: "",
        annotations: collectAnnotationMap(node.annotations),
        isMilestone: true,
      };
      milestones.push(msSpan);
      spans.push(msSpan);
      indexSpan(msSpan);
      recordAnnotations(id, node.name, textOffset, textOffset, node.annotations);
      continue;
    }

    if (node.kind === "close") {
      let matchIdx = -1;
      for (let i = openStack.length - 1; i >= 0; i--) {
        if (openStack[i]!.openTag.name === node.name) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) continue;

      const entry = openStack[matchIdx]!;
      openStack.splice(matchIdx, 1);

      const combinedAnns = [...entry.rawAnnotations, ...node.annotations];
      const fullText = textChunks.join("");
      const span: LmnlStandoffSpan = {
        id: entry.id,
        tag: entry.openTag.name,
        start: entry.start,
        end: textOffset,
        sourceStart: entry.openTag.startOffset,
        sourceEnd: node.endOffset,
        text: fullText.slice(entry.start, textOffset),
        annotations: collectAnnotationMap(combinedAnns),
      };
      spans.push(span);
      indexSpan(span);
      recordAnnotations(entry.id, entry.openTag.name, entry.start, textOffset, combinedAnns);
    }
  }

  return {
    text: textChunks.join(""),
    spans,
    annotations: annotationSpans,
    milestones,
    rangesByTag,
  };
}
