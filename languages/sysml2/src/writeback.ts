// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CstUnparser,
  type SyntaxNode,
  type WritebackContext,
  type WritebackEdit,
  type WritebackHandler,
} from "@modelscript/dsl";
import {
  collectCstLeaves,
  findMatchingDelimiterLeaf,
  parseSysmlSource,
  sliceLeavesInRange,
  trimTrailingChars,
  type CstLeaf,
} from "./cst-utils.js";

function isAsciiIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === "_";
}

function extractTrailingUnitSuffix(rawVal: string): string {
  const trimmed = rawVal.trimEnd();
  if (!trimmed.endsWith("]")) return "";
  const prefix = "attribute _w = ";
  const leaves = collectCstLeaves(parseSysmlSource(`${prefix}${trimmed};`));
  if (leaves.length < 4 || leaves[leaves.length - 1]!.text !== ";" || leaves[leaves.length - 2]!.text !== "]") {
    return "";
  }
  const closeIdx = leaves.length - 2;
  let depth = 0;
  let openIdx = -1;
  for (let i = closeIdx; i >= 0; i--) {
    const tok = leaves[i]!.text;
    if (tok === "=" || tok === ":=") break;
    if (tok === "]") depth++;
    else if (tok === "[") {
      depth--;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx < 0) return "";
  // Ensure we didn't capture a multi-bracket expression if another ']' exists unpaired; findMatchingDelimiterLeaf confirms match
  if (findMatchingDelimiterLeaf(leaves, openIdx, "[", "]") !== closeIdx) return "";
  const startInVal = leaves[openIdx]!.start - prefix.length;
  const endInVal = leaves[closeIdx]!.end - prefix.length;
  if (startInVal < 0 || endInVal !== trimmed.length) return "";
  return trimmed.slice(startInVal, endInVal);
}

function formatSysmlValueWithUnit(rawVal: string, newValue: string): string {
  let replacement = newValue.trim();
  const unitSuffix = extractTrailingUnitSuffix(rawVal);
  if (unitSuffix && !replacement.includes("[")) {
    replacement = `${replacement} ${unitSuffix}`;
  }
  return replacement;
}

function buildWritebackEdit(fullText: string, valStart: number, valEnd: number, newValue: string): WritebackEdit {
  const rawVal = fullText.substring(valStart, valEnd);
  return {
    startOffset: valStart,
    endOffset: valEnd,
    newText: formatSysmlValueWithUnit(rawVal, newValue),
  };
}

function skipAssignOperatorAndSpace(slice: string): number {
  let offset = 0;
  if (slice.startsWith(":=")) {
    offset = 2;
  } else if (slice.startsWith("=") && slice[1] !== "=" && slice[1] !== ">") {
    offset = 1;
  } else {
    return 0;
  }
  while (
    offset < slice.length &&
    (slice[offset] === " " || slice[offset] === "\t" || slice[offset] === "\r" || slice[offset] === "\n")
  ) {
    offset++;
  }
  return offset;
}

function findValueSpanAfterAssignLeaf(
  _fullText: string,
  leaves: readonly CstLeaf[],
  opIdx: number,
): { startOffset: number; endOffset: number } | null {
  if (opIdx < 0 || opIdx + 1 >= leaves.length) return null;
  const firstLeaf = leaves[opIdx + 1]!;
  if (firstLeaf.text === ";" || firstLeaf.text === "}") return null;

  let lastLeaf = firstLeaf;
  for (let i = opIdx + 1; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    if (leaf.text === ";" || leaf.text === "}") break;
    lastLeaf = leaf;
  }
  return { startOffset: firstLeaf.start, endOffset: lastLeaf.end };
}

interface ScopeSymbolLike {
  parentId?: number | null | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
}

function resolveEnclosingBlockRange(
  ctx: WritebackContext,
  cstRoot: SyntaxNode | null,
): { startOffset: number; endOffset: number } | null {
  const { entry, queryEngine } = ctx;

  // 1. Try queryEngine / symbol index parent lookup
  if (entry.parentId != null && queryEngine && typeof queryEngine === "object") {
    const qe = queryEngine as {
      toQueryDB?: () => { symbol(id: number): ScopeSymbolLike | undefined };
      symbol?: (id: number) => ScopeSymbolLike | undefined;
      getIndex?: () => { symbols?: Map<number, ScopeSymbolLike> };
    };
    const lookupSymbol = (id: number): ScopeSymbolLike | undefined =>
      qe.toQueryDB?.().symbol(id) ?? qe.symbol?.(id) ?? qe.getIndex?.()?.symbols?.get(id);

    let currId: number | null | undefined = entry.parentId;
    const visited = new Set<number>();
    while (currId != null && !visited.has(currId)) {
      visited.add(currId);
      const parent = lookupSymbol(currId);
      if (!parent) break;
      if (
        typeof parent.startOffset === "number" &&
        typeof parent.endOffset === "number" &&
        parent.endOffset > parent.startOffset
      ) {
        return { startOffset: parent.startOffset, endOffset: parent.endOffset };
      }
      currId = parent.parentId;
    }
  }

  // 2. Fallback: find innermost enclosing PartDefinition / Package / Definition block in CST containing entry.startOffset
  if (cstRoot && typeof entry.startOffset === "number" && entry.startOffset > 0) {
    const targetOff = entry.startOffset;
    let best: { startOffset: number; endOffset: number; span: number } | null = null;
    const visit = (node: SyntaxNode | null | undefined) => {
      if (!node) return;
      const s = node.startIndex;
      const e = node.endIndex;
      if (typeof s === "number" && typeof e === "number") {
        if (targetOff < s || targetOff > e) return;
        const t = node.type || "";
        if (t === "Package" || t.endsWith("Definition") || t === "PartUsage") {
          const span = e - s;
          if (!best || span < best.span) {
            best = { startOffset: s, endOffset: e, span };
          }
        }
      }
      const count = node.childCount ?? node.children?.length ?? 0;
      for (let i = 0; i < count; i++) {
        const ch = typeof node.child === "function" ? node.child(i) : node.children?.[i];
        visit(ch);
      }
    };
    visit(cstRoot);
    if (best) {
      return {
        startOffset: (best as { startOffset: number }).startOffset,
        endOffset: (best as { endOffset: number }).endOffset,
      };
    }
  }

  return null;
}

/**
 * First-class writeback handler for SysML v2 / KerML.
 * Uses CstUnparser for surgical CST field/value replacement while preserving unit brackets (e.g. `[kg]`).
 */
export const sysml2Writeback: WritebackHandler = (ctx: WritebackContext): WritebackEdit | WritebackEdit[] | null => {
  const { entry, fullText, newValue, rootCst } = ctx;
  if (!entry) return null;

  const cstRoot =
    ((rootCst as { rootNode?: SyntaxNode } | undefined)?.rootNode ??
      (rootCst as SyntaxNode | undefined) ??
      (parseSysmlSource(fullText) as unknown as SyntaxNode | null)) ||
    null;

  // 0. Canonical CstUnparser CST field/value patching
  const cstUnparse = CstUnparser.patchWritebackValue(fullText, cstRoot, entry, newValue, {
    valueFields: ["value", "expression", "ownedRelatedElement", "featureValue", "defaultValue"],
    operators: [":=", "="],
    formatValue: formatSysmlValueWithUnit,
  });
  if (cstUnparse) {
    return {
      startOffset: cstUnparse.startIndex,
      endOffset: cstUnparse.endIndex,
      newText: cstUnparse.text,
    };
  }

  // Fallback CST leaf slice if fieldRanges didn't align cleanly
  if (entry.fieldRanges) {
    const valField =
      entry.fieldRanges["value"] ??
      entry.fieldRanges["expression"] ??
      entry.fieldRanges["ownedRelatedElement"] ??
      entry.fieldRanges["featureValue"];
    if (
      valField &&
      valField.startOffset != null &&
      valField.endOffset != null &&
      valField.endOffset > valField.startOffset
    ) {
      let valStart = valField.startOffset;
      let valEnd = valField.endOffset;
      const valSlice = fullText.substring(valStart, valEnd);
      valStart += skipAssignOperatorAndSpace(valSlice);
      const rawVal = trimTrailingChars(fullText.substring(valStart, valEnd), ";}\r\n \t");
      valEnd = valStart + rawVal.length;
      if (valEnd > valStart) {
        return buildWritebackEdit(fullText, valStart, valEnd, newValue);
      }
    }
  }

  const docLeaves = collectCstLeaves((cstRoot as Parameters<typeof collectCstLeaves>[0]) ?? parseSysmlSource(fullText));

  // 1. Precise CST byte-range replacement within the indexed declaration
  if (entry.startOffset != null && entry.endOffset != null && entry.endOffset > entry.startOffset) {
    const entryLeaves = sliceLeavesInRange(docLeaves, entry.startOffset, entry.endOffset);
    const opIdx = entryLeaves.findIndex((leaf) => leaf.text === "=" || leaf.text === ":=");
    if (opIdx >= 0) {
      const span = findValueSpanAfterAssignLeaf(fullText, entryLeaves, opIdx);
      if (span) {
        return buildWritebackEdit(fullText, span.startOffset, span.endOffset, newValue);
      }
    }
  }

  // 2. Lexical CST fallback scoped to enclosing part def / package block
  const name = entry.name;
  if (name) {
    const scopeRange = resolveEnclosingBlockRange(ctx, cstRoot);
    const searchLeaves = scopeRange
      ? sliceLeavesInRange(docLeaves, scopeRange.startOffset, scopeRange.endOffset)
      : docLeaves;
    for (let i = 0; i < searchLeaves.length; i++) {
      const leaf = searchLeaves[i]!;
      if (leaf.text !== name || leaf.text.length === 0 || !isAsciiIdentChar(leaf.text[0]!)) continue;
      let opIdx = -1;
      let j = i + 1;
      if (j < searchLeaves.length && (searchLeaves[j]!.text === "=" || searchLeaves[j]!.text === ":=")) {
        opIdx = j;
      } else if (j < searchLeaves.length && searchLeaves[j]!.text === ":") {
        j++;
        while (j < searchLeaves.length) {
          const tok = searchLeaves[j]!.text;
          if (tok === "=" || tok === ":=") {
            opIdx = j;
            break;
          }
          if (tok === ";" || tok === "{" || tok === "}" || tok === ",") break;
          j++;
        }
      }
      if (opIdx >= 0) {
        const span = findValueSpanAfterAssignLeaf(fullText, searchLeaves, opIdx);
        if (span) {
          return buildWritebackEdit(fullText, span.startOffset, span.endOffset, newValue);
        }
      }
    }
  }

  return null;
};
