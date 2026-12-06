// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pds3 — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes NASA PDS3 ODL labels (.lbl, .pds, .odl) and sniffed documents
 * containing `PDS_VERSION_ID` into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parsePds3 } from "./parser/index.js";
import type { Pds3Attribute, Pds3Block, Pds3Program } from "./types.js";

function deriveLabelName(program: Pds3Program, uri: string): string {
  const preferredKeys = ["PRODUCT_ID", "DATA_SET_ID", "INSTRUMENT_ID", "TARGET_NAME"];
  for (const key of preferredKeys) {
    const attr = program.attributes.find((a) => a.key === key && a.value.kind !== "sequence");
    if (attr && attr.value.kind !== "sequence") {
      const val = String(attr.value.value).trim();
      if (val.length > 0) return val;
    }
  }
  const cleanUri = uri.split(/[?#]/)[0] ?? uri;
  const slashIdx = Math.max(cleanUri.lastIndexOf("/"), cleanUri.lastIndexOf("\\"));
  const fileName = slashIdx >= 0 ? cleanUri.slice(slashIdx + 1) : cleanUri;
  const dotIdx = fileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  return stem || "pds3_label";
}

function summarizeAttrValue(attr: Pds3Attribute): string | number {
  if (attr.value.kind === "number") return attr.value.value;
  if (attr.value.kind === "sequence") {
    return `${attr.value.delimiter}${attr.value.items.length} items${attr.value.delimiter === "(" ? ")" : "}"}`;
  }
  return attr.value.value;
}

function indexBlockRecursive(ctx: DslIndexFileContext, block: Pds3Block, parentId: number): void {
  const blockId = ctx.addSymbol(
    block.name,
    block.kind === "object" ? "Class" : "Namespace",
    parentId,
    block.span.startOffset,
    block.span.endOffset,
    {
      blockKind: block.kind.toUpperCase(),
      path: block.path,
      attributeCount: block.attributes.length,
      childCount: block.children.length,
    },
    {
      ruleName: block.kind === "object" ? "ObjectBlock" : "GroupBlock",
      namePath: block.path,
    },
  );

  for (const attr of block.attributes) {
    indexAttribute(ctx, attr, blockId);
  }
  for (const child of block.children) {
    indexBlockRecursive(ctx, child, blockId);
  }
}

function indexAttribute(ctx: DslIndexFileContext, attr: Pds3Attribute, parentId: number): void {
  const symbolName = attr.isPointer ? `^${attr.key}` : attr.key;
  ctx.addSymbol(
    symbolName,
    attr.key === "PDS_VERSION_ID" ? "Constant" : "Property",
    parentId,
    attr.span.startOffset,
    attr.span.endOffset,
    {
      value: summarizeAttrValue(attr),
      valueKind: attr.value.kind,
      unit: attr.unit,
      isPointer: attr.isPointer,
      path: attr.path,
    },
    {
      ruleName: attr.isPointer ? "PointerAssignment" : "AttributeAssignment",
      namePath: attr.path,
    },
  );
}

export const pds3Indexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const cleanUri = (uri.split(/[?#]/)[0] ?? uri).toLowerCase();
    if (cleanUri.endsWith(".lbl") || cleanUri.endsWith(".pds") || cleanUri.endsWith(".odl")) {
      return true;
    }
    if (!text) return false;
    return /\bPDS_VERSION_ID\b/.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parsePds3(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = deriveLabelName(program, ctx.uri);
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        pdsVersionId: program.pdsVersionId ?? "unknown",
        hasEnd: program.hasEnd,
        attributeCount: program.allAttributes.length,
        blockCount: program.allBlocks.length,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    for (const attr of program.attributes) {
      indexAttribute(ctx, attr, rootId);
    }
    for (const block of program.blocks) {
      indexBlockRecursive(ctx, block, rootId);
    }
  },
};
