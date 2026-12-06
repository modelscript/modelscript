// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gamess — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes GAMESS (`.gms`) and MOPAC / Z-matrix (`.mop`, `.zmat`) quantum chemistry
 * input decks into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseGamess } from "./parser/index.js";

export const gamessIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".gms") || lower.endsWith(".mop") || lower.endsWith(".zmat")) {
      return true;
    }
    if (!text) return false;
    return /\$(?:CONTRL|DATA|END)\b/i.test(text) || /\b(?:PM3|AM1|MNDO)\b/.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseGamess(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: program.format,
        title: program.title,
        atomCount: program.effectiveAtomCount,
        uniqueAtomCount: program.uniqueAtomCount,
        electronCount: program.electronCount,
        charge: program.charge,
        multiplicity: program.multiplicity,
        molecularMass: program.molecularMass,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    const groupSymbolIds = new Map<string, number>();
    for (const grp of program.groups) {
      const grpId = ctx.addSymbol(
        grp.name,
        "Class",
        rootId,
        grp.span.startOffset,
        grp.span.endOffset,
        {
          kind: grp.isDataBlock ? "geometry" : "namelist",
          closed: grp.closed,
          paramCount: grp.params.length,
        },
        {
          ruleName: "NamelistGroup",
          namePath: `${program.name}.${grp.name}`,
        },
      );
      groupSymbolIds.set(grp.name, grpId);
    }

    for (const kw of program.mopacKeywords) {
      ctx.addSymbol(
        kw.name,
        "Constant",
        rootId,
        kw.span.startOffset,
        kw.span.endOffset,
        {
          kind: "mopac-keyword",
          rawValue: kw.rawValue ?? kw.name,
        },
        {
          ruleName: "MopacKeyword",
          namePath: `${program.name}.${kw.name}`,
        },
      );
    }

    for (const param of program.params) {
      if (param.group === "MOPAC") continue;
      const parentId = groupSymbolIds.get(param.group) ?? rootId;
      ctx.addSymbol(
        param.name,
        "Variable",
        parentId,
        param.span.startOffset,
        param.span.endOffset,
        {
          kind: "parameter",
          valueType: param.valueType,
          value: param.numericValue ?? param.booleanValue ?? param.rawValue,
        },
        {
          ruleName: "ParamSuffix",
          namePath: `${program.name}.${param.group}.${param.name}`,
        },
      );
    }

    const dataParentId = groupSymbolIds.get("$DATA") ?? rootId;
    for (const atom of program.atoms) {
      ctx.addSymbol(
        `${atom.symbol}${atom.index}`,
        "Property",
        dataParentId,
        atom.span.startOffset,
        atom.span.endOffset,
        {
          kind: "atom",
          symbol: atom.symbol,
          atomicNumber: atom.atomicNumber,
          atomicMass: atom.atomicMass,
          symmetryMultiplicity: atom.symmetryMultiplicity,
          coordKind: atom.coordKind,
        },
        {
          ruleName: "AtomCoords",
          namePath: `${program.name}.atoms.${atom.symbol}${atom.index}`,
        },
      );
    }
  },
};
