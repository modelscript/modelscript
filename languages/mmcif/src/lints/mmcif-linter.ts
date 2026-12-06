// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — Pre-flight PDBx/mmCIF Structural Integrity Linter.
 */

import { type DiagnosticItem, MmcifErrorCode } from "../errors.js";
import type { MmcifDocument } from "../types.js";

export function lintMmcif(doc: MmcifDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (!doc.hasDataHeader) {
    diagnostics.push({
      code: MmcifErrorCode.MISSING_DATA_HEADER.code,
      rule: MmcifErrorCode.MISSING_DATA_HEADER.rule,
      severity: MmcifErrorCode.MISSING_DATA_HEADER.severity,
      message: MmcifErrorCode.MISSING_DATA_HEADER.message(),
      range: doc.loops[0]?.range,
    });
  }

  for (const loop of doc.loops) {
    if (loop.hasColumnMismatch) {
      const valueCount = loop.rows.length * loop.tags.length;
      diagnostics.push({
        code: MmcifErrorCode.LOOP_COLUMN_MISMATCH.code,
        rule: MmcifErrorCode.LOOP_COLUMN_MISMATCH.rule,
        severity: MmcifErrorCode.LOOP_COLUMN_MISMATCH.severity,
        message: MmcifErrorCode.LOOP_COLUMN_MISMATCH.message(loop.tags.length, valueCount),
        range: loop.range,
      });
    }
  }

  for (const bad of doc.malformedAtoms) {
    diagnostics.push({
      code: MmcifErrorCode.MALFORMED_COORDINATE.code,
      rule: MmcifErrorCode.MALFORMED_COORDINATE.rule,
      severity: MmcifErrorCode.MALFORMED_COORDINATE.severity,
      message: MmcifErrorCode.MALFORMED_COORDINATE.message(bad.atomId, bad.field, bad.rawValue),
      range: bad.range,
    });
  }

  if (doc.atoms.length === 0 && doc.malformedAtoms.length === 0) {
    diagnostics.push({
      code: MmcifErrorCode.EMPTY_ATOM_SITE.code,
      rule: MmcifErrorCode.EMPTY_ATOM_SITE.rule,
      severity: MmcifErrorCode.EMPTY_ATOM_SITE.severity,
      message: MmcifErrorCode.EMPTY_ATOM_SITE.message(),
      range: doc.dataBlocks[0]?.range,
    });
  }

  const declaredEntityIds = new Set(doc.entities.map((e) => e.id));
  const declaredCompIds = new Set(doc.chemComps.map((c) => c.id));
  const hasEntities = declaredEntityIds.size > 0;
  const hasChemComps = declaredCompIds.size > 0;
  const hasDeclaredChains = doc.declaredChains.size > 0;

  for (const atom of doc.atoms) {
    if (
      hasEntities &&
      (!atom.labelEntityId ||
        atom.labelEntityId === "?" ||
        atom.labelEntityId === "." ||
        !declaredEntityIds.has(atom.labelEntityId))
    ) {
      diagnostics.push({
        code: MmcifErrorCode.UNKNOWN_ENTITY_REF.code,
        rule: MmcifErrorCode.UNKNOWN_ENTITY_REF.rule,
        severity: MmcifErrorCode.UNKNOWN_ENTITY_REF.severity,
        message: MmcifErrorCode.UNKNOWN_ENTITY_REF.message(String(atom.id), atom.labelEntityId),
        range: atom.range,
      });
    }

    const missingChain = !atom.labelAsymId || atom.labelAsymId === "?" || atom.labelAsymId === ".";
    if (missingChain || (hasDeclaredChains && !doc.declaredChains.has(atom.labelAsymId))) {
      diagnostics.push({
        code: MmcifErrorCode.UNKNOWN_CHAIN_REF.code,
        rule: MmcifErrorCode.UNKNOWN_CHAIN_REF.rule,
        severity: MmcifErrorCode.UNKNOWN_CHAIN_REF.severity,
        message: MmcifErrorCode.UNKNOWN_CHAIN_REF.message(String(atom.id), atom.labelAsymId),
        range: atom.range,
      });
    }

    if (hasChemComps && (!atom.labelCompId || !declaredCompIds.has(atom.labelCompId))) {
      diagnostics.push({
        code: MmcifErrorCode.UNKNOWN_CHEM_COMP_REF.code,
        rule: MmcifErrorCode.UNKNOWN_CHEM_COMP_REF.rule,
        severity: MmcifErrorCode.UNKNOWN_CHEM_COMP_REF.severity,
        message: MmcifErrorCode.UNKNOWN_CHEM_COMP_REF.message(String(atom.id), atom.labelCompId),
        range: atom.range,
      });
    }
  }

  return diagnostics;
}
