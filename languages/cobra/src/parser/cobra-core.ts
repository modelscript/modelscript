// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — COBRA JSON & Escher Genome-Scale Metabolic Model Core Parser.
 */

import type { CobraDocument, CobraGene, CobraMetabolite, CobraRange, CobraReaction } from "../types.js";

function computeLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function offsetToRange(lineOffsets: number[], startOffset: number, endOffset: number): CobraRange {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineOffsets[mid] ?? 0) <= startOffset) lo = mid + 1;
    else hi = mid - 1;
  }
  const startLineIdx = Math.max(0, hi);
  const startColumn = startOffset - (lineOffsets[startLineIdx] ?? 0) + 1;

  let lo2 = startLineIdx;
  let hi2 = lineOffsets.length - 1;
  while (lo2 <= hi2) {
    const mid = (lo2 + hi2) >> 1;
    if ((lineOffsets[mid] ?? 0) <= endOffset) lo2 = mid + 1;
    else hi2 = mid - 1;
  }
  const endLineIdx = Math.max(startLineIdx, hi2);
  const endColumn = Math.max(startColumn + 1, endOffset - (lineOffsets[endLineIdx] ?? 0) + 1);

  return {
    startLine: startLineIdx + 1,
    startColumn,
    endLine: endLineIdx + 1,
    endColumn,
    startOffset,
    endOffset,
  };
}

function findTokenRange(
  source: string,
  lineOffsets: number[],
  id: string,
  searchFrom = 0,
): { range?: CobraRange | undefined; nextPos: number } {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const idPattern = new RegExp(`"(?:id|bigg_id)"\\s*:\\s*"${escaped}"`);
  const slice = source.slice(searchFrom);
  const match = idPattern.exec(slice);
  if (match && match.index !== undefined) {
    const startOffset = searchFrom + match.index;
    const endOffset = startOffset + match[0].length;
    return {
      range: offsetToRange(lineOffsets, startOffset, endOffset),
      nextPos: endOffset,
    };
  }
  const fallbackNeedle = `"${id}"`;
  const idx = source.indexOf(fallbackNeedle, searchFrom);
  if (idx >= 0) {
    return {
      range: offsetToRange(lineOffsets, idx, idx + fallbackNeedle.length),
      nextPos: idx + fallbackNeedle.length,
    };
  }
  return { range: undefined, nextPos: searchFrom };
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function inferCompartmentFromBiggId(biggId: string): string {
  const match = biggId.match(/_([a-zA-Z0-9]{1,3})$/);
  return match?.[1] ?? "c";
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" ? val : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function parseCobraObject(
  root: Record<string, unknown>,
  source: string,
  lineOffsets: number[],
  doc: CobraDocument,
): void {
  doc.format = "cobra-json";
  doc.id = asString(root["id"]) ?? doc.id;
  doc.name = asString(root["name"]);
  doc.version = asString(root["version"]);

  if (isRecord(root["compartments"])) {
    for (const [cid, cname] of Object.entries(root["compartments"])) {
      doc.compartments[cid] = typeof cname === "string" ? cname : String(cname);
    }
  }

  let searchCursor = 0;

  if (Array.isArray(root["metabolites"])) {
    for (const item of root["metabolites"]) {
      if (!isRecord(item)) continue;
      const id = asString(item["id"]);
      if (!id) continue;
      const loc = findTokenRange(source, lineOffsets, id, searchCursor);
      searchCursor = loc.nextPos;

      const met: CobraMetabolite = {
        id,
        name: asString(item["name"]),
        compartment: asString(item["compartment"]) ?? inferCompartmentFromBiggId(id),
        formula: asString(item["formula"]),
        charge: asNumber(item["charge"]),
        initialConcentration: asNumber(item["initialConcentration"]),
        notes: isRecord(item["notes"]) ? item["notes"] : undefined,
        annotation: isRecord(item["annotation"]) ? item["annotation"] : undefined,
        range: loc.range,
      };
      if (doc.metaboliteMap.has(id)) {
        doc.duplicateMetaboliteIds.push(id);
      } else {
        doc.metaboliteMap.set(id, met);
      }
      doc.metabolites.push(met);
    }
  }

  if (Array.isArray(root["reactions"])) {
    for (const item of root["reactions"]) {
      if (!isRecord(item)) continue;
      const id = asString(item["id"]);
      if (!id) continue;
      const loc = findTokenRange(source, lineOffsets, id, searchCursor);
      searchCursor = loc.nextPos;

      const stoich: Record<string, number> = {};
      if (isRecord(item["metabolites"])) {
        for (const [mId, coeff] of Object.entries(item["metabolites"])) {
          if (typeof coeff === "number" && Number.isFinite(coeff)) {
            stoich[mId] = coeff;
          }
        }
      }

      const rxn: CobraReaction = {
        id,
        name: asString(item["name"]),
        metabolites: stoich,
        lower_bound: asNumber(item["lower_bound"]) ?? 0,
        upper_bound: asNumber(item["upper_bound"]) ?? 1000,
        objective_coefficient: asNumber(item["objective_coefficient"]) ?? 0,
        gene_reaction_rule: asString(item["gene_reaction_rule"]),
        subsystem: asString(item["subsystem"]),
        notes: isRecord(item["notes"]) ? item["notes"] : undefined,
        annotation: isRecord(item["annotation"]) ? item["annotation"] : undefined,
        range: loc.range,
      };
      if (doc.reactionMap.has(id)) {
        doc.duplicateReactionIds.push(id);
      } else {
        doc.reactionMap.set(id, rxn);
      }
      doc.reactions.push(rxn);
    }
  }

  if (Array.isArray(root["genes"])) {
    for (const item of root["genes"]) {
      if (!isRecord(item)) continue;
      const id = asString(item["id"]);
      if (!id) continue;
      const loc = findTokenRange(source, lineOffsets, id, searchCursor);
      searchCursor = loc.nextPos;

      const gene: CobraGene = {
        id,
        name: asString(item["name"]),
        functional: typeof item["functional"] === "boolean" ? item["functional"] : undefined,
        notes: isRecord(item["notes"]) ? item["notes"] : undefined,
        annotation: isRecord(item["annotation"]) ? item["annotation"] : undefined,
        range: loc.range,
      };
      doc.geneMap.set(id, gene);
      doc.genes.push(gene);
    }
  }
}

function parseEscherMap(
  meta: Record<string, unknown> | undefined,
  canvas: Record<string, unknown>,
  source: string,
  lineOffsets: number[],
  doc: CobraDocument,
): void {
  doc.format = "escher-json";
  doc.id = asString(meta?.["map_id"]) ?? asString(meta?.["map_name"]) ?? doc.id;
  doc.name = asString(meta?.["map_name"]);
  doc.version = asString(meta?.["schema"]);

  if (isRecord(canvas["nodes"])) {
    for (const node of Object.values(canvas["nodes"])) {
      if (!isRecord(node)) continue;
      if (node["node_type"] !== "metabolite") continue;
      const biggId = asString(node["bigg_id"]);
      if (!biggId || doc.metaboliteMap.has(biggId)) continue;
      const comp = inferCompartmentFromBiggId(biggId);
      if (!(comp in doc.compartments)) {
        doc.compartments[comp] = comp;
      }
      const loc = findTokenRange(source, lineOffsets, biggId);
      const met: CobraMetabolite = {
        id: biggId,
        name: asString(node["name"]),
        compartment: comp,
        range: loc.range,
      };
      doc.metaboliteMap.set(biggId, met);
      doc.metabolites.push(met);
    }
  }

  if (isRecord(canvas["reactions"])) {
    for (const rxnRaw of Object.values(canvas["reactions"])) {
      if (!isRecord(rxnRaw)) continue;
      const id = asString(rxnRaw["bigg_id"]) ?? asString(rxnRaw["id"]);
      if (!id) continue;

      const stoich: Record<string, number> = {};
      if (Array.isArray(rxnRaw["metabolites"])) {
        for (const mRef of rxnRaw["metabolites"]) {
          if (!isRecord(mRef)) continue;
          const mId = asString(mRef["bigg_id"]) ?? asString(mRef["id"]);
          const coeff = asNumber(mRef["coefficient"]);
          if (mId && coeff !== undefined) {
            stoich[mId] = coeff;
          }
        }
      } else if (isRecord(rxnRaw["metabolites"])) {
        for (const [mId, coeff] of Object.entries(rxnRaw["metabolites"])) {
          if (typeof coeff === "number" && Number.isFinite(coeff)) {
            stoich[mId] = coeff;
          }
        }
      }

      const reversible = rxnRaw["reversibility"] === true;
      const loc = findTokenRange(source, lineOffsets, id);
      const rxn: CobraReaction = {
        id,
        name: asString(rxnRaw["name"]),
        metabolites: stoich,
        lower_bound: asNumber(rxnRaw["lower_bound"]) ?? (reversible ? -1000 : 0),
        upper_bound: asNumber(rxnRaw["upper_bound"]) ?? 1000,
        objective_coefficient: asNumber(rxnRaw["objective_coefficient"]) ?? 0,
        gene_reaction_rule: asString(rxnRaw["gene_reaction_rule"]),
        subsystem: asString(rxnRaw["subsystem"]),
        range: loc.range,
      };
      if (doc.reactionMap.has(id)) {
        doc.duplicateReactionIds.push(id);
      } else {
        doc.reactionMap.set(id, rxn);
      }
      doc.reactions.push(rxn);
    }
  }
}

export function parseCobraText(source: string, sourceFile?: string): CobraDocument {
  const lineOffsets = computeLineOffsets(source);
  const doc: CobraDocument = {
    sourceFile,
    format: "cobra-json",
    id:
      sourceFile
        ?.split("/")
        .pop()
        ?.replace(/\.(cobra|escher)?(\.json)?$/i, "") || "CobraModel",
    compartments: {},
    metabolites: [],
    reactions: [],
    genes: [],
    metaboliteMap: new Map(),
    reactionMap: new Map(),
    geneMap: new Map(),
    duplicateMetaboliteIds: [],
    duplicateReactionIds: [],
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    doc.parseError = msg;
    const posMatch = msg.match(/position\s+(\d+)/i);
    if (posMatch && posMatch[1]) {
      const off = Math.min(source.length, Math.max(0, Number(posMatch[1])));
      doc.parseErrorRange = offsetToRange(lineOffsets, off, Math.min(source.length, off + 1));
    } else {
      doc.parseErrorRange = offsetToRange(lineOffsets, 0, Math.min(source.length, 1));
    }
    return doc;
  }

  if (Array.isArray(parsed) && parsed.length >= 2 && isRecord(parsed[0]) && isRecord(parsed[1])) {
    parseEscherMap(parsed[0], parsed[1], source, lineOffsets, doc);
  } else if (isRecord(parsed)) {
    if (isRecord(parsed["reactions"]) && !Array.isArray(parsed["reactions"])) {
      parseEscherMap(undefined, parsed, source, lineOffsets, doc);
    } else {
      parseCobraObject(parsed, source, lineOffsets, doc);
    }
  } else {
    doc.parseError = "Expected top-level COBRA JSON object or Escher map array";
    doc.parseErrorRange = offsetToRange(lineOffsets, 0, Math.min(source.length, 1));
  }

  return doc;
}
