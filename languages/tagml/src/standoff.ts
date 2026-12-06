// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseTagml, type TagmlOpenTag } from "./parser.js";

export interface TagmlStandoffSpan {
  readonly id: string;
  readonly tag: string;
  readonly layers: readonly string[];
  readonly start: number;
  readonly end: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly text: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly isMilestone?: boolean | undefined;
}

export interface TagmlStandoffResult {
  readonly text: string;
  readonly layers: Readonly<Record<string, TagmlStandoffSpan[]>>;
  readonly spans: readonly TagmlStandoffSpan[];
  readonly milestones: readonly TagmlStandoffSpan[];
}

interface OpenSpanEntry {
  readonly openTag: TagmlOpenTag;
  readonly id: string;
  readonly layers: readonly string[];
  readonly start: number;
  readonly attributes: Record<string, string>;
}

function attrsToRecord(attrs: TagmlOpenTag["attributes"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attr of attrs) {
    out[attr.rawName] = attr.value;
  }
  return out;
}

function layersMatch(closeLayers: readonly string[], openLayers: readonly string[]): boolean {
  if (closeLayers.length === 0) return true;
  if (closeLayers.length !== openLayers.length) return false;
  const set = new Set(openLayers);
  return closeLayers.every((l) => set.has(l));
}

/**
 * Lowers a TAGML document into plain base text and overlapping layer-tagged standoff spans.
 */
export function lowerTagmlToStandoffSpans(source: string): TagmlStandoffResult {
  const doc = parseTagml(source);
  const textChunks: string[] = [];
  let textOffset = 0;
  let seqId = 1;

  const openStack: OpenSpanEntry[] = [];
  const spans: TagmlStandoffSpan[] = [];
  const milestones: TagmlStandoffSpan[] = [];
  const layersMap: Record<string, TagmlStandoffSpan[]> = {};

  const pushToLayers = (span: TagmlStandoffSpan): void => {
    for (const layerName of span.layers) {
      let arr = layersMap[layerName];
      if (!arr) {
        arr = [];
        layersMap[layerName] = arr;
      }
      arr.push(span);
    }
  };

  for (const node of doc.nodes) {
    if (node.kind === "text") {
      textChunks.push(node.text);
      textOffset += node.text.length;
      continue;
    }

    if (node.kind === "open") {
      const attrs = attrsToRecord(node.attributes);
      const id = attrs["@id"] ?? `span-${seqId++}`;
      const layers = node.layers.length > 0 ? [...node.layers] : ["default"];
      openStack.push({
        openTag: node,
        id,
        layers,
        start: textOffset,
        attributes: attrs,
      });
      continue;
    }

    if (node.kind === "milestone") {
      const attrs = attrsToRecord(node.attributes);
      const id = attrs["@id"] ?? `milestone-${seqId++}`;
      const layers = node.layers.length > 0 ? [...node.layers] : ["default"];
      const msSpan: TagmlStandoffSpan = {
        id,
        tag: node.name,
        layers,
        start: textOffset,
        end: textOffset,
        sourceStart: node.startOffset,
        sourceEnd: node.endOffset,
        text: "",
        attributes: attrs,
        isMilestone: true,
      };
      milestones.push(msSpan);
      spans.push(msSpan);
      pushToLayers(msSpan);
      continue;
    }

    if (node.kind === "close") {
      let matchIdx = -1;
      for (let i = openStack.length - 1; i >= 0; i--) {
        const entry = openStack[i]!;
        if (entry.openTag.name === node.name && layersMatch(node.layers, entry.openTag.layers)) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) {
        for (let i = openStack.length - 1; i >= 0; i--) {
          if (openStack[i]!.openTag.name === node.name) {
            matchIdx = i;
            break;
          }
        }
      }
      if (matchIdx === -1) continue;

      const entry = openStack[matchIdx]!;
      openStack.splice(matchIdx, 1);

      const fullTextSoFar = textChunks.join("");
      const span: TagmlStandoffSpan = {
        id: entry.id,
        tag: entry.openTag.name,
        layers: entry.layers,
        start: entry.start,
        end: textOffset,
        sourceStart: entry.openTag.startOffset,
        sourceEnd: node.endOffset,
        text: fullTextSoFar.slice(entry.start, textOffset),
        attributes: entry.attributes,
      };
      spans.push(span);
      pushToLayers(span);
    }
  }

  return {
    text: textChunks.join(""),
    layers: layersMap,
    spans,
    milestones,
  };
}
