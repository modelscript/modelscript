// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — Pre-flight PDBx/mmCIF Structural Diagnostic Definitions.
 */

import type { MmcifRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: MmcifRange | undefined;
}

export const MmcifErrorCode = {
  MISSING_DATA_HEADER: {
    code: 9701,
    rule: "missing-data-header",
    severity: "error" as DiagnosticSeverity,
    message: () => `mmCIF file is missing a required 'data_<id>' block header.`,
  },
  MALFORMED_COORDINATE: {
    code: 9702,
    rule: "malformed-coordinate",
    severity: "error" as DiagnosticSeverity,
    message: (atomId: string, field: string, rawValue: string) =>
      `Malformed Cartesian coordinate in '_atom_site' (atom ${atomId}, field '${field}'): found '${rawValue}'.`,
  },
  UNKNOWN_ENTITY_REF: {
    code: 9703,
    rule: "unknown-entity-ref",
    severity: "error" as DiagnosticSeverity,
    message: (atomId: string, entityId: string) =>
      `Atom ${atomId} references unknown '_atom_site.label_entity_id' value '${entityId}' not declared in '_entity'.`,
  },
  UNKNOWN_CHAIN_REF: {
    code: 9704,
    rule: "unknown-chain-ref",
    severity: "warning" as DiagnosticSeverity,
    message: (atomId: string, chainId: string) =>
      `Atom ${atomId} references unknown or missing chain identifier '${chainId}'.`,
  },
  UNKNOWN_CHEM_COMP_REF: {
    code: 9705,
    rule: "unknown-chem-comp-ref",
    severity: "warning" as DiagnosticSeverity,
    message: (atomId: string, compId: string) =>
      `Atom ${atomId} references residue '${compId}' not declared in '_chem_comp'.`,
  },
  EMPTY_ATOM_SITE: {
    code: 9706,
    rule: "empty-atom-site",
    severity: "warning" as DiagnosticSeverity,
    message: () => `mmCIF document does not contain any valid '_atom_site' atomic coordinates.`,
  },
  LOOP_COLUMN_MISMATCH: {
    code: 9707,
    rule: "loop-column-mismatch",
    severity: "error" as DiagnosticSeverity,
    message: (tagCount: number, valueCount: number) =>
      `mmCIF 'loop_' table has ${valueCount} values which is not a multiple of its ${tagCount} declared column tags.`,
  },
} as const;
