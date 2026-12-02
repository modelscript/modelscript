// SPDX-License-Identifier: AGPL-3.0-or-later

import { MolfileErrorCode, type MolfileSeverity } from "../errors.js";
import { computeAllowedValences, computeBondLength3D, effectiveBondOrder, isKnownElement } from "../solver/index.js";
import type { MolfileDocument, MolRecord, SourceRange } from "../types.js";

export interface MolfileDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: MolfileSeverity;
  message: string;
  line: number;
  recordName: string;
  range: SourceRange;
}

const VALID_BOND_STEREO_FLAGS = new Set([0, 1, 3, 4, 6]);

interface LineEntry {
  line: number;
  startOffset: number;
  length: number;
}

function buildLineTable(rawText: string): LineEntry[] {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const entries: LineEntry[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const length = lines[i]!.length;
    entries.push({ line: i + 1, startOffset: offset, length });
    offset += length + 1;
  }
  return entries;
}

function toLineRange(entry: LineEntry): SourceRange {
  return {
    startLine: entry.line,
    startColumn: 1,
    endLine: entry.line,
    endColumn: entry.length + 1,
    startOffset: entry.startOffset,
    endOffset: entry.startOffset + entry.length,
  };
}

function resolveRecordLineRange(record: MolRecord, targetLine: number, lineTable?: LineEntry[]): SourceRange {
  if (lineTable && lineTable.length > 0) {
    const clamped = Math.max(1, Math.min(targetLine, lineTable.length));
    const exact = lineTable[clamped - 1];
    if (exact && exact.length > 0) {
      return toLineRange(exact);
    }

    const recordStart = Math.max(1, Math.min(record.range.startLine, lineTable.length));
    const recordEnd = Math.min(lineTable.length, Math.max(recordStart, record.range.endLine));

    for (let ln = clamped - 1; ln >= recordStart; ln--) {
      const candidate = lineTable[ln - 1];
      if (candidate && candidate.length > 0) {
        return toLineRange(candidate);
      }
    }
    for (let ln = clamped + 1; ln <= recordEnd; ln++) {
      const candidate = lineTable[ln - 1];
      if (candidate && candidate.length > 0) {
        return toLineRange(candidate);
      }
    }
  }

  let line = Math.max(1, targetLine);
  let length = 0;
  if (line === record.counts.line && record.counts.raw.length > 0) {
    length = record.counts.raw.length;
  } else if (line === record.range.startLine && record.header.title.length > 0) {
    length = record.header.title.length;
  } else if (line === record.range.startLine + 1 && record.header.programLine.length > 0) {
    length = record.header.programLine.length;
  } else if (line === record.range.endLine && record.range.endColumn > 1) {
    length = record.range.endColumn - 1;
  } else if (record.header.title.length > 0) {
    line = Math.max(1, record.range.startLine);
    length = record.header.title.length;
  } else if (record.header.programLine.length > 0) {
    line = Math.max(1, record.range.startLine + 1);
    length = record.header.programLine.length;
  } else {
    length = 1;
  }

  const startOffset = Math.max(0, record.range.startOffset);
  const endOffset = Math.max(startOffset + 1, startOffset + length);
  return {
    startLine: line,
    startColumn: 1,
    endLine: line,
    endColumn: Math.max(2, length + 1),
    startOffset,
    endOffset,
  };
}

function lintMolRecordWithLines(record: MolRecord, lineTable?: LineEntry[]): MolfileDiagnostic[] {
  const diags: MolfileDiagnostic[] = [];

  const pushDiag = (
    spec: { code: string; numericCode: number; rule: string; severity: MolfileSeverity },
    message: string,
    targetLine: number,
  ): void => {
    const range = resolveRecordLineRange(record, targetLine, lineTable);
    diags.push({
      code: spec.code,
      numericCode: spec.numericCode,
      rule: spec.rule,
      severity: spec.severity,
      message,
      line: range.startLine,
      recordName: record.name,
      range,
    });
  };

  // MOL1001: Syntax / parse errors reported by parser
  for (const err of record.parseErrors) {
    pushDiag(MolfileErrorCode.SYNTAX_ERROR, MolfileErrorCode.SYNTAX_ERROR.message(err.message), err.line);
  }

  // MOL1002: Missing M  END terminator
  if (!record.hasMEnd) {
    pushDiag(MolfileErrorCode.MISSING_M_END, MolfileErrorCode.MISSING_M_END.message(record.name), record.range.endLine);
  }

  // MOL2001: Atom count mismatch with counts line
  if (record.counts.atomCount !== record.atoms.length) {
    pushDiag(
      MolfileErrorCode.ATOM_COUNT_MISMATCH,
      MolfileErrorCode.ATOM_COUNT_MISMATCH.message(String(record.counts.atomCount), String(record.atoms.length)),
      record.counts.line,
    );
  }

  // MOL2002: Bond count mismatch with counts line
  if (record.counts.bondCount !== record.bonds.length) {
    pushDiag(
      MolfileErrorCode.BOND_COUNT_MISMATCH,
      MolfileErrorCode.BOND_COUNT_MISMATCH.message(String(record.counts.bondCount), String(record.bonds.length)),
      record.counts.line,
    );
  }

  const atomByIdx = new Map(record.atoms.map((a) => [a.index, a]));
  const maxAtomIdx = record.atoms.length;

  // MOL3001: Unknown element symbol & MOL5002: Unusual formal charge
  for (const atom of record.atoms) {
    if (!isKnownElement(atom.element)) {
      pushDiag(
        MolfileErrorCode.UNKNOWN_ELEMENT,
        MolfileErrorCode.UNKNOWN_ELEMENT.message(String(atom.index), atom.element),
        atom.line,
      );
    }
    if (Math.abs(atom.charge) > 4) {
      pushDiag(
        MolfileErrorCode.INVALID_FORMAL_CHARGE,
        MolfileErrorCode.INVALID_FORMAL_CHARGE.message(String(atom.index), atom.element, String(atom.charge)),
        atom.line,
      );
    }
  }

  // Bond checks: MOL2003, MOL3002, MOL3003, MOL4001, MOL4002, MOL5006
  const seenPairs = new Set<string>();
  const bondOrderSum = new Map<number, number>();
  for (const a of record.atoms) bondOrderSum.set(a.index, 0);

  for (const bond of record.bonds) {
    let endpointsValid = true;
    if (bond.atom1 < 1 || bond.atom1 > maxAtomIdx || !atomByIdx.has(bond.atom1)) {
      endpointsValid = false;
      pushDiag(
        MolfileErrorCode.BOND_ATOM_OUT_OF_RANGE,
        MolfileErrorCode.BOND_ATOM_OUT_OF_RANGE.message(String(bond.index), String(bond.atom1), String(maxAtomIdx)),
        bond.line,
      );
    }
    if (bond.atom2 < 1 || bond.atom2 > maxAtomIdx || !atomByIdx.has(bond.atom2)) {
      endpointsValid = false;
      pushDiag(
        MolfileErrorCode.BOND_ATOM_OUT_OF_RANGE,
        MolfileErrorCode.BOND_ATOM_OUT_OF_RANGE.message(String(bond.index), String(bond.atom2), String(maxAtomIdx)),
        bond.line,
      );
    }

    // MOL3002: Invalid bond order
    if (bond.order < 1 || bond.order > 8) {
      pushDiag(
        MolfileErrorCode.INVALID_BOND_ORDER,
        MolfileErrorCode.INVALID_BOND_ORDER.message(String(bond.index), String(bond.order)),
        bond.line,
      );
    }

    // MOL3003: Invalid bond stereo flag
    if (!VALID_BOND_STEREO_FLAGS.has(bond.stereo)) {
      pushDiag(
        MolfileErrorCode.INVALID_BOND_STEREO,
        MolfileErrorCode.INVALID_BOND_STEREO.message(String(bond.index), String(bond.stereo)),
        bond.line,
      );
    }

    // MOL4001: Self-loop bond
    if (bond.atom1 === bond.atom2) {
      pushDiag(
        MolfileErrorCode.SELF_LOOP_BOND,
        MolfileErrorCode.SELF_LOOP_BOND.message(String(bond.index), String(bond.atom1)),
        bond.line,
      );
      continue;
    }

    // MOL4002: Duplicate bond between same atom pair
    const lo = Math.min(bond.atom1, bond.atom2);
    const hi = Math.max(bond.atom1, bond.atom2);
    const pairKey = `${lo}:${hi}`;
    if (seenPairs.has(pairKey)) {
      pushDiag(
        MolfileErrorCode.DUPLICATE_BOND,
        MolfileErrorCode.DUPLICATE_BOND.message(String(bond.index), String(lo), String(hi)),
        bond.line,
      );
    } else {
      seenPairs.add(pairKey);
    }

    if (endpointsValid) {
      const bo = effectiveBondOrder(bond.order);
      bondOrderSum.set(bond.atom1, (bondOrderSum.get(bond.atom1) ?? 0) + bo);
      bondOrderSum.set(bond.atom2, (bondOrderSum.get(bond.atom2) ?? 0) + bo);

      // MOL5006: Zero-length bond when 3D coordinates are present
      if (record.header.dimensionCode === "3D") {
        const a1 = atomByIdx.get(bond.atom1)!;
        const a2 = atomByIdx.get(bond.atom2)!;
        if (computeBondLength3D(a1, a2) < 1e-6) {
          pushDiag(
            MolfileErrorCode.ZERO_LENGTH_BOND,
            MolfileErrorCode.ZERO_LENGTH_BOND.message(String(bond.index), String(bond.atom1), String(bond.atom2)),
            bond.line,
          );
        }
      }
    }
  }

  // MOL5001: Valence violation (e.g. pentavalent neutral carbon)
  for (const atom of record.atoms) {
    if (!isKnownElement(atom.element)) continue;
    const sum = bondOrderSum.get(atom.index) ?? 0;
    const allowed = computeAllowedValences(atom.element, atom.charge);
    if (allowed.length === 0) continue;
    const maxValence = Math.max(...allowed);
    if (sum > maxValence + 1e-6) {
      pushDiag(
        MolfileErrorCode.VALENCE_VIOLATION,
        MolfileErrorCode.VALENCE_VIOLATION.message(String(atom.index), atom.element, String(sum), String(maxValence)),
        atom.line,
      );
    }
  }

  return diags;
}

/**
 * Lints a single `MolRecord` for syntax, structural framing, counts parity,
 * bond connectivity, element validity, stereo flags, formal charges, and valence bounds.
 */
export function lintMolRecord(record: MolRecord, rawText?: string): MolfileDiagnostic[] {
  const lineTable = rawText !== undefined ? buildLineTable(rawText) : undefined;
  return lintMolRecordWithLines(record, lineTable);
}

/**
 * Lints all records in a `MolfileDocument`.
 */
export function lintMolfile(doc: MolfileDocument): MolfileDiagnostic[] {
  const lineTable = doc.rawText ? buildLineTable(doc.rawText) : undefined;
  const out: MolfileDiagnostic[] = [];
  for (const record of doc.records) {
    out.push(...lintMolRecordWithLines(record, lineTable));
  }
  return out;
}
