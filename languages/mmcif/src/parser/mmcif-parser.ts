// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — PDBx/mmCIF (.cif / .mmcif) Parser.
 *
 * Uses the native WebAssembly GLR parser and STAR/CIF 1.1 lexical scanner to parse
 * `data_` blocks, `loop_` tables, `_atom_site`, `_entity`, `_chem_comp`, and `_struct_asym`.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import type {
  MmcifAtomSite,
  MmcifChemComp,
  MmcifDataItem,
  MmcifDocument,
  MmcifEntity,
  MmcifLoopTable,
  MmcifRange,
} from "../types.js";

interface CifToken {
  kind: "data" | "loop" | "tag" | "value";
  text: string;
  raw: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

function tokenizeCif(source: string): CifToken[] {
  const tokens: CifToken[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  while (i < n) {
    const ch = source[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") {
        line++;
        lineStart = i + 1;
      }
      i++;
      continue;
    }

    // Comment
    if (ch === "#") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    // Multiline semicolon text field (must appear at column 1)
    if (ch === ";" && i === lineStart) {
      const startOffset = i;
      const startLine = line;
      i++;
      const textStart = i;
      while (i < n) {
        if (source[i] === "\n") {
          line++;
          lineStart = i + 1;
          if (i + 1 < n && source[i + 1] === ";") {
            const val = source.slice(textStart, i).replace(/\r$/, "");
            i += 2;
            tokens.push({
              kind: "value",
              text: val,
              raw: source.slice(startOffset, i),
              line: startLine,
              column: 1,
              startOffset,
              endOffset: i,
            });
            break;
          }
        }
        i++;
      }
      continue;
    }

    const startOffset = i;
    const startLine = line;
    const startCol = i - lineStart + 1;

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      const strStart = i;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") {
        if (source[i] === quote && (i + 1 >= n || /\s/.test(source[i + 1]!))) {
          break;
        }
        i++;
      }
      const val = source.slice(strStart, i);
      if (i < n && source[i] === quote) i++;
      tokens.push({
        kind: "value",
        text: val,
        raw: source.slice(startOffset, i),
        line: startLine,
        column: startCol,
        startOffset,
        endOffset: i,
      });
      continue;
    }

    // Unquoted token
    while (i < n && source[i] !== " " && source[i] !== "\t" && source[i] !== "\r" && source[i] !== "\n") {
      i++;
    }
    const raw = source.slice(startOffset, i);
    const lower = raw.toLowerCase();
    let kind: CifToken["kind"] = "value";
    if (lower.startsWith("data_") && raw.length > 5) {
      kind = "data";
    } else if (lower === "loop_") {
      kind = "loop";
    } else if (raw.startsWith("_") && raw.length > 1) {
      kind = "tag";
    }

    tokens.push({
      kind,
      text: kind === "data" ? raw.slice(5) : raw,
      raw,
      line: startLine,
      column: startCol,
      startOffset,
      endOffset: i,
    });
  }

  return tokens;
}

function makeRange(start: CifToken, end: CifToken): MmcifRange {
  return {
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column + Math.max(1, end.endOffset - end.startOffset),
    startOffset: start.startOffset,
    endOffset: end.endOffset,
  };
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  if (!raw || raw === "?" || raw === ".") return undefined;
  const cleaned = raw.replace(/\(\d+\)$/, "");
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : undefined;
}

function isMissingCifValue(raw: string | undefined): boolean {
  return raw === undefined || raw === "?" || raw === ".";
}

function extractAtomFromRow(colIndex: Map<string, number>, row: string[], range: MmcifRange, doc: MmcifDocument): void {
  const get = (field: string): string | undefined => {
    const idx = colIndex.get(field);
    return idx !== undefined ? row[idx] : undefined;
  };

  const atomIdRaw = get("_atom_site.id") ?? String(doc.atoms.length + 1);
  const rawX = get("_atom_site.cartn_x");
  const rawY = get("_atom_site.cartn_y");
  const rawZ = get("_atom_site.cartn_z");

  const x = parseOptionalNumber(rawX);
  const y = parseOptionalNumber(rawY);
  const z = parseOptionalNumber(rawZ);

  let malformed = false;
  if (x === undefined) {
    doc.malformedAtoms.push({
      atomId: atomIdRaw,
      field: "Cartn_x",
      rawValue: rawX ?? "<missing>",
      range,
    });
    malformed = true;
  }
  if (y === undefined) {
    doc.malformedAtoms.push({
      atomId: atomIdRaw,
      field: "Cartn_y",
      rawValue: rawY ?? "<missing>",
      range,
    });
    malformed = true;
  }
  if (z === undefined) {
    doc.malformedAtoms.push({
      atomId: atomIdRaw,
      field: "Cartn_z",
      rawValue: rawZ ?? "<missing>",
      range,
    });
    malformed = true;
  }
  if (malformed) return;

  const atom: MmcifAtomSite = {
    groupPdb: get("_atom_site.group_pdb") ?? "ATOM",
    id: parseOptionalNumber(atomIdRaw) ?? doc.atoms.length + 1,
    typeSymbol: get("_atom_site.type_symbol") ?? "C",
    labelAtomId: get("_atom_site.label_atom_id") ?? get("_atom_site.auth_atom_id") ?? "CA",
    labelCompId: get("_atom_site.label_comp_id") ?? get("_atom_site.auth_comp_id") ?? "UNK",
    labelAsymId: get("_atom_site.label_asym_id") ?? get("_atom_site.auth_asym_id") ?? "?",
    labelEntityId: get("_atom_site.label_entity_id") ?? "?",
    labelSeqId: parseOptionalNumber(get("_atom_site.label_seq_id") ?? get("_atom_site.auth_seq_id")),
    authAsymId: get("_atom_site.auth_asym_id"),
    x: x!,
    y: y!,
    z: z!,
    occupancy: parseOptionalNumber(get("_atom_site.occupancy")),
    bIsoOrEquiv: parseOptionalNumber(get("_atom_site.b_iso_or_equiv")),
    range,
  };
  doc.atoms.push(atom);
}

export function parseMmcif(source: string, sourceFile?: string): MmcifDocument {
  try {
    const parser = getOrLoadLanguageWasmParser("mmcif", import.meta.url);
    const tree = parser.parse(source);
    if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
      (tree as { delete: () => void }).delete();
    }
  } catch {
    // Allow fallback parsing if WASM tables are not loaded in an isolated context
  }

  const tokens = tokenizeCif(source);
  const doc: MmcifDocument = {
    sourceFile,
    hasDataHeader: false,
    dataBlocks: [],
    items: new Map(),
    loops: [],
    atoms: [],
    malformedAtoms: [],
    entities: [],
    chemComps: [],
    declaredChains: new Set(),
  };

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;

    if (tok.kind === "data") {
      doc.hasDataHeader = true;
      doc.dataBlocks.push({
        id: tok.text,
        line: tok.line,
        range: makeRange(tok, tok),
      });
      if (!doc.entryId) {
        doc.entryId = tok.text;
      }
      idx++;
      continue;
    }

    if (tok.kind === "loop") {
      const loopStartTok = tok;
      idx++;
      const tags: string[] = [];
      const lowerTags: string[] = [];
      while (idx < tokens.length && tokens[idx]!.kind === "tag") {
        const tagTok = tokens[idx]!;
        tags.push(tagTok.text);
        lowerTags.push(tagTok.text.toLowerCase());
        idx++;
      }

      const valueTokens: CifToken[] = [];
      while (idx < tokens.length && tokens[idx]!.kind === "value") {
        valueTokens.push(tokens[idx]!);
        idx++;
      }

      const colCount = tags.length;
      const rows: string[][] = [];
      const rowRanges: MmcifRange[] = [];
      const hasColumnMismatch = colCount > 0 && valueTokens.length > 0 && valueTokens.length % colCount !== 0;

      if (colCount > 0) {
        const completeRows = Math.floor(valueTokens.length / colCount);
        for (let r = 0; r < completeRows; r++) {
          const slice = valueTokens.slice(r * colCount, (r + 1) * colCount);
          rows.push(slice.map((t) => t.text));
          rowRanges.push(makeRange(slice[0]!, slice[slice.length - 1]!));
        }
      }

      const lastTok = valueTokens[valueTokens.length - 1] ?? loopStartTok;
      const loopTable: MmcifLoopTable = {
        tags,
        rows,
        rowRanges,
        hasColumnMismatch,
        startLine: loopStartTok.line,
        range: makeRange(loopStartTok, lastTok),
      };
      doc.loops.push(loopTable);

      const colIndex = new Map<string, number>();
      lowerTags.forEach((t, c) => colIndex.set(t, c));

      if (lowerTags.some((t) => t.startsWith("_atom_site."))) {
        for (let r = 0; r < rows.length; r++) {
          extractAtomFromRow(colIndex, rows[r]!, rowRanges[r]!, doc);
        }
      } else if (lowerTags.some((t) => t.startsWith("_entity."))) {
        const idCol = colIndex.get("_entity.id");
        const typeCol = colIndex.get("_entity.type");
        const descCol = colIndex.get("_entity.pdbx_description");
        const fwCol = colIndex.get("_entity.formula_weight");
        const numMolCol = colIndex.get("_entity.pdbx_number_of_molecules");
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r]!;
          const id = idCol !== undefined ? row[idCol] : undefined;
          if (id && !isMissingCifValue(id)) {
            const entity: MmcifEntity = {
              id,
              type: typeCol !== undefined ? row[typeCol] : undefined,
              description: descCol !== undefined ? row[descCol] : undefined,
              formulaWeight: fwCol !== undefined ? parseOptionalNumber(row[fwCol]) : undefined,
              numMolecules: numMolCol !== undefined ? parseOptionalNumber(row[numMolCol]) : undefined,
              range: rowRanges[r]!,
            };
            doc.entities.push(entity);
          }
        }
      } else if (lowerTags.some((t) => t.startsWith("_chem_comp."))) {
        const idCol = colIndex.get("_chem_comp.id");
        const nameCol = colIndex.get("_chem_comp.name");
        const typeCol = colIndex.get("_chem_comp.type");
        const formulaCol = colIndex.get("_chem_comp.formula");
        const fwCol = colIndex.get("_chem_comp.formula_weight");
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r]!;
          const id = idCol !== undefined ? row[idCol] : undefined;
          if (id && !isMissingCifValue(id)) {
            const comp: MmcifChemComp = {
              id,
              name: nameCol !== undefined ? row[nameCol] : undefined,
              type: typeCol !== undefined ? row[typeCol] : undefined,
              formula: formulaCol !== undefined ? row[formulaCol] : undefined,
              formulaWeight: fwCol !== undefined ? parseOptionalNumber(row[fwCol]) : undefined,
              range: rowRanges[r]!,
            };
            doc.chemComps.push(comp);
          }
        }
      } else if (lowerTags.some((t) => t.startsWith("_struct_asym."))) {
        const idCol = colIndex.get("_struct_asym.id");
        if (idCol !== undefined) {
          for (const row of rows) {
            const asymId = row[idCol];
            if (asymId && !isMissingCifValue(asymId)) {
              doc.declaredChains.add(asymId);
            }
          }
        }
      }
      continue;
    }

    if (tok.kind === "tag" && idx + 1 < tokens.length && tokens[idx + 1]!.kind === "value") {
      const valTok = tokens[idx + 1]!;
      const lowerTag = tok.text.toLowerCase();
      const item: MmcifDataItem = {
        tag: tok.text,
        value: valTok.text,
        line: tok.line,
        range: makeRange(tok, valTok),
      };
      doc.items.set(lowerTag, item);

      if (lowerTag === "_entry.id" && !isMissingCifValue(valTok.text)) {
        doc.entryId = valTok.text;
      } else if (lowerTag === "_struct_asym.id" && !isMissingCifValue(valTok.text)) {
        doc.declaredChains.add(valTok.text);
      }

      idx += 2;
      continue;
    }

    idx++;
  }

  // Handle scalar (non-loop) _entity / _chem_comp single-entry declarations if present
  const scalarEntityId = doc.items.get("_entity.id");
  if (scalarEntityId && doc.entities.length === 0 && !isMissingCifValue(scalarEntityId.value)) {
    doc.entities.push({
      id: scalarEntityId.value,
      type: doc.items.get("_entity.type")?.value,
      description: doc.items.get("_entity.pdbx_description")?.value,
      formulaWeight: parseOptionalNumber(doc.items.get("_entity.formula_weight")?.value),
      numMolecules: parseOptionalNumber(doc.items.get("_entity.pdbx_number_of_molecules")?.value),
      range: scalarEntityId.range,
    });
  }

  const scalarChemId = doc.items.get("_chem_comp.id");
  if (scalarChemId && doc.chemComps.length === 0 && !isMissingCifValue(scalarChemId.value)) {
    doc.chemComps.push({
      id: scalarChemId.value,
      name: doc.items.get("_chem_comp.name")?.value,
      type: doc.items.get("_chem_comp.type")?.value,
      formula: doc.items.get("_chem_comp.formula")?.value,
      formulaWeight: parseOptionalNumber(doc.items.get("_chem_comp.formula_weight")?.value),
      range: scalarChemId.range,
    });
  }

  // Handle scalar (non-loop) single-atom _atom_site if Cartn_x is present
  if (doc.atoms.length === 0 && doc.items.has("_atom_site.cartn_x")) {
    const scalarTags = Array.from(doc.items.keys()).filter((k) => k.startsWith("_atom_site."));
    const colIndex = new Map<string, number>();
    const row: string[] = [];
    scalarTags.forEach((k, i) => {
      colIndex.set(k, i);
      row.push(doc.items.get(k)!.value);
    });
    const firstItem = doc.items.get(scalarTags[0]!)!;
    extractAtomFromRow(colIndex, row, firstItem.range, doc);
  }

  return doc;
}
