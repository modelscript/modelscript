// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — Language Server Protocol (LSP) Services.
 */

import { lowerMmcifToDae } from "./dae/mmcif-to-dae.js";
import { lintMmcif } from "./lints/index.js";
import { parseMmcif } from "./parser/mmcif-parser.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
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

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function mmcifSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: Math.max(1, (lines[0] ?? "").trimEnd().length) },
    };
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endCol = Math.max(startCol + 1, range.endColumn - 1);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateMmcif(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseMmcif(text);
  const diags = lintMmcif(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: mmcifSpanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "mmcif-linter",
      message: d.message,
    };
  });
}

export function getMmcifDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseMmcif(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const block of doc.dataBlocks) {
    const r = mmcifSpanToLspRange(block.range, lines);
    children.push({
      name: `data_${block.id}`,
      detail: "mmCIF Data Block",
      kind: LspSymbolKind.Namespace,
      range: r,
      selectionRange: r,
    });
  }

  for (const entity of doc.entities) {
    const r = mmcifSpanToLspRange(entity.range, lines);
    children.push({
      name: `entity ${entity.id}`,
      detail: [entity.type, entity.description].filter(Boolean).join(" — ") || "Molecular Entity",
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  for (const comp of doc.chemComps) {
    const r = mmcifSpanToLspRange(comp.range, lines);
    children.push({
      name: comp.id,
      detail: comp.name ?? comp.formula ?? "Chemical Component",
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
    });
  }

  for (const loop of doc.loops) {
    const firstTag = loop.tags[0] ?? "loop_";
    const category = firstTag.includes(".") ? firstTag.split(".")[0]! : firstTag;
    const r = mmcifSpanToLspRange(loop.range, lines);
    children.push({
      name: `loop_ ${category}`,
      detail: `${loop.tags.length} col(s), ${loop.rows.length} row(s)`,
      kind: LspSymbolKind.Array,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: doc.entryId || doc.sourceFile || "MmcifStructure",
      detail: `mmCIF (${doc.atoms.length} atoms, ${doc.entities.length} entities, ${doc.chemComps.length} chem_comp)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

const CATEGORY_DOCS: Readonly<Record<string, string>> = {
  _atom_site:
    "Atomic coordinates, occupancy, B-factors, chain (`label_asym_id`), and entity (`label_entity_id`) records.",
  _entity: "Molecular entities in the asymmetric unit (`polymer`, `non-polymer`, `water`, `branched`).",
  _chem_comp: "Chemical component dictionary entries (amino acids, nucleotides, ligands, ions).",
  _struct_asym: "Asymmetric unit chain identifiers mapped to molecular entities.",
  _entry: "PDB / mmCIF entry accession identifier.",
};

export function getMmcifHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseMmcif(text);
  const targetLine = position.line + 1;

  const block = doc.dataBlocks.find((b) => targetLine >= b.range.startLine && targetLine <= b.range.endLine);
  if (block) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### mmCIF Data Block: **data_${block.id}**`,
          `- **Atoms:** ${doc.atoms.length}`,
          `- **Entities:** ${doc.entities.length}`,
          `- **Chemical Components:** ${doc.chemComps.length}`,
        ].join("\n"),
      },
    };
  }

  const atom = doc.atoms.find((a) => targetLine >= a.range.startLine && targetLine <= a.range.endLine);
  if (atom) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### mmCIF Atom Site #${atom.id} (**${atom.labelAtomId}** / ${atom.labelCompId})`,
          `- **Chain:** \`${atom.labelAsymId}\` · **Entity:** \`${atom.labelEntityId}\``,
          `- **Element:** \`${atom.typeSymbol}\``,
          `- **Coordinates (Å):** \`(${atom.x.toFixed(3)}, ${atom.y.toFixed(3)}, ${atom.z.toFixed(3)})\``,
        ].join("\n"),
      },
    };
  }

  for (const item of doc.items.values()) {
    if (targetLine >= item.range.startLine && targetLine <= item.range.endLine) {
      const cat = item.tag.split(".")[0]?.toLowerCase() ?? "";
      const docText = CATEGORY_DOCS[cat] ?? "PDBx/mmCIF scalar data item.";
      return {
        contents: {
          kind: "markdown",
          value: [
            `### mmCIF Tag: **${item.tag}**`,
            `- **Value:** \`${item.value}\``,
            `- **Category:** ${docText}`,
          ].join("\n"),
        },
      };
    }
  }

  const loop = doc.loops.find((l) => targetLine >= l.range.startLine && targetLine <= l.range.endLine);
  if (loop) {
    const firstTag = loop.tags[0] ?? "";
    const cat = firstTag.split(".")[0]?.toLowerCase() ?? "";
    const docText = CATEGORY_DOCS[cat] ?? "PDBx/mmCIF tabular `loop_` category.";
    return {
      contents: {
        kind: "markdown",
        value: [
          `### mmCIF Loop Table: **${cat || "loop_"}**`,
          `- **Columns:** ${loop.tags.length} · **Rows:** ${loop.rows.length}`,
          `- **Description:** ${docText}`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export async function executeMmcifAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintMmcif> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseMmcif(text);
  switch (action) {
    case "lint_mmcif":
      return lintMmcif(doc);
    case "mmcif_to_dae": {
      const dae = lowerMmcifToDae(doc);
      return {
        modelName: doc.entryId || doc.sourceFile || "MmcifStructure",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown mmCIF action: ${action}`);
  }
}
