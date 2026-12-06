// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Linter for `@modelscript/gamess`.
 *
 * Implements diagnostic rules GMS1001–GMS4002 for GAMESS namelist closure,
 * duplicate keywords/parameters, periodic table element validation,
 * charge/multiplicity electron-count parity, and Z-matrix connectivity bounds.
 */

import { MOPAC_HAMILTONIANS, VALID_RUNTYP, VALID_SCFTYP } from "../elements.js";
import { GamessErrorCode, type GamessDiagnosticSeverity } from "../errors.js";
import { parseGamess } from "../parser/index.js";
import type { GamessProgram, GamessSpan } from "../types.js";

export interface GamessDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: GamessDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

function makeDiagnostic(
  code: number,
  id: string,
  rule: string,
  severity: GamessDiagnosticSeverity,
  message: string,
  span: GamessSpan,
): GamessDiagnostic {
  return {
    code,
    id,
    rule,
    severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

/**
 * Runs static semantic analysis on a GAMESS or MOPAC input string or parsed `GamessProgram`.
 */
export function lintGamess(textOrProgram: string | GamessProgram): GamessDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseGamess(textOrProgram) : textOrProgram;
  const diagnostics: GamessDiagnostic[] = [];

  for (const err of program.parseDiagnostics) {
    const sev: GamessDiagnosticSeverity =
      err.code === GamessErrorCode.UNCLOSED_GROUP.code
        ? GamessErrorCode.UNCLOSED_GROUP.severity
        : GamessErrorCode.SYNTAX_ERROR.severity;
    diagnostics.push(makeDiagnostic(err.code, err.id, err.rule, sev, err.message, err.span));
  }

  // Check duplicate parameters within each GAMESS namelist group
  for (const grp of program.groups) {
    const seenParams = new Set<string>();
    for (const p of grp.params) {
      if (seenParams.has(p.name)) {
        diagnostics.push(
          makeDiagnostic(
            GamessErrorCode.DUPLICATE_PARAMETER.code,
            GamessErrorCode.DUPLICATE_PARAMETER.id,
            GamessErrorCode.DUPLICATE_PARAMETER.rule,
            GamessErrorCode.DUPLICATE_PARAMETER.severity,
            GamessErrorCode.DUPLICATE_PARAMETER.message(p.name, grp.name),
            p.span,
          ),
        );
      } else {
        seenParams.add(p.name);
      }
    }
  }

  // Check duplicate MOPAC keywords
  const seenMopac = new Set<string>();
  for (const kw of program.mopacKeywords) {
    if (seenMopac.has(kw.name)) {
      diagnostics.push(
        makeDiagnostic(
          GamessErrorCode.DUPLICATE_PARAMETER.code,
          GamessErrorCode.DUPLICATE_PARAMETER.id,
          GamessErrorCode.DUPLICATE_PARAMETER.rule,
          GamessErrorCode.DUPLICATE_PARAMETER.severity,
          GamessErrorCode.DUPLICATE_PARAMETER.message(kw.name, "MOPAC header"),
          kw.span,
        ),
      );
    } else {
      seenMopac.add(kw.name);
    }
  }

  // Check missing quantum chemistry method/control header
  if (program.format === "gamess") {
    const hasContrl = program.groups.some((g) => g.name === "$CONTRL");
    if (!hasContrl && program.parseDiagnostics.length === 0) {
      diagnostics.push(
        makeDiagnostic(
          GamessErrorCode.MISSING_METHOD_KEYWORD.code,
          GamessErrorCode.MISSING_METHOD_KEYWORD.id,
          GamessErrorCode.MISSING_METHOD_KEYWORD.rule,
          GamessErrorCode.MISSING_METHOD_KEYWORD.severity,
          GamessErrorCode.MISSING_METHOD_KEYWORD.message("GAMESS deck is missing a '$CONTRL' namelist group"),
          program.span,
        ),
      );
    }
  } else {
    const hasHamiltonian = program.mopacKeywords.some((kw) => MOPAC_HAMILTONIANS.has(kw.name));
    if (!hasHamiltonian && program.parseDiagnostics.length === 0) {
      diagnostics.push(
        makeDiagnostic(
          GamessErrorCode.MISSING_METHOD_KEYWORD.code,
          GamessErrorCode.MISSING_METHOD_KEYWORD.id,
          GamessErrorCode.MISSING_METHOD_KEYWORD.rule,
          GamessErrorCode.MISSING_METHOD_KEYWORD.severity,
          GamessErrorCode.MISSING_METHOD_KEYWORD.message(
            "MOPAC deck does not specify a semi-empirical Hamiltonian (PM3, AM1, MNDO, MINDO3)",
          ),
          program.span,
        ),
      );
    }
  }

  // Validate SCFTYP, RUNTYP, and resource parameters
  for (const p of program.params) {
    if (p.group === "$CONTRL" && p.name === "SCFTYP") {
      if (!VALID_SCFTYP.has(p.rawValue.toUpperCase())) {
        diagnostics.push(
          makeDiagnostic(
            GamessErrorCode.INVALID_ELECTRON_STATE.code,
            GamessErrorCode.INVALID_ELECTRON_STATE.id,
            GamessErrorCode.INVALID_ELECTRON_STATE.rule,
            GamessErrorCode.INVALID_ELECTRON_STATE.severity,
            GamessErrorCode.INVALID_ELECTRON_STATE.message(`Unsupported SCFTYP='${p.rawValue}'`),
            p.span,
          ),
        );
      }
    } else if (p.group === "$CONTRL" && p.name === "RUNTYP") {
      if (!VALID_RUNTYP.has(p.rawValue.toUpperCase())) {
        diagnostics.push(
          makeDiagnostic(
            GamessErrorCode.INVALID_ELECTRON_STATE.code,
            GamessErrorCode.INVALID_ELECTRON_STATE.id,
            GamessErrorCode.INVALID_ELECTRON_STATE.rule,
            GamessErrorCode.INVALID_ELECTRON_STATE.severity,
            GamessErrorCode.INVALID_ELECTRON_STATE.message(`Unsupported RUNTYP='${p.rawValue}'`),
            p.span,
          ),
        );
      }
    } else if (p.group === "$SYSTEM" && (p.name === "TIMLIM" || p.name === "MEMORY")) {
      if (p.numericValue !== undefined && p.numericValue <= 0) {
        diagnostics.push(
          makeDiagnostic(
            GamessErrorCode.HIGH_RESOURCE_LIMIT.code,
            GamessErrorCode.HIGH_RESOURCE_LIMIT.id,
            GamessErrorCode.HIGH_RESOURCE_LIMIT.rule,
            GamessErrorCode.HIGH_RESOURCE_LIMIT.severity,
            GamessErrorCode.HIGH_RESOURCE_LIMIT.message(`${p.name}=${p.rawValue} should be positive`),
            p.span,
          ),
        );
      }
    }
  }

  // Validate atomic symbols and Z-matrix connectivity
  let allElementsValid = true;
  for (const atom of program.atoms) {
    if (atom.atomicNumber <= 0) {
      allElementsValid = false;
      diagnostics.push(
        makeDiagnostic(
          GamessErrorCode.UNKNOWN_ELEMENT.code,
          GamessErrorCode.UNKNOWN_ELEMENT.id,
          GamessErrorCode.UNKNOWN_ELEMENT.rule,
          GamessErrorCode.UNKNOWN_ELEMENT.severity,
          GamessErrorCode.UNKNOWN_ELEMENT.message(atom.symbol),
          atom.span,
        ),
      );
    }

    if (atom.connectivity) {
      const [na, nb, nc] = atom.connectivity;
      const refs = [na, nb, nc];
      for (const ref of refs) {
        if (ref < 0 || ref >= atom.index) {
          diagnostics.push(
            makeDiagnostic(
              GamessErrorCode.INVALID_ZMATRIX_REF.code,
              GamessErrorCode.INVALID_ZMATRIX_REF.id,
              GamessErrorCode.INVALID_ZMATRIX_REF.rule,
              GamessErrorCode.INVALID_ZMATRIX_REF.severity,
              GamessErrorCode.INVALID_ZMATRIX_REF.message(atom.index, ref),
              atom.span,
            ),
          );
        }
      }
      if ((na > 0 && (na === nb || na === nc)) || (nb > 0 && nb === nc)) {
        diagnostics.push(
          makeDiagnostic(
            GamessErrorCode.INVALID_ZMATRIX_REF.code,
            GamessErrorCode.INVALID_ZMATRIX_REF.id,
            GamessErrorCode.INVALID_ZMATRIX_REF.rule,
            GamessErrorCode.INVALID_ZMATRIX_REF.severity,
            GamessErrorCode.INVALID_ZMATRIX_REF.message(atom.index, na > 0 && (na === nb || na === nc) ? na : nb),
            atom.span,
          ),
        );
      }
    }
  }

  // Validate charge/multiplicity and geometry presence
  if (program.atoms.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        GamessErrorCode.INVALID_ELECTRON_STATE.code,
        GamessErrorCode.INVALID_ELECTRON_STATE.id,
        GamessErrorCode.INVALID_ELECTRON_STATE.rule,
        GamessErrorCode.INVALID_ELECTRON_STATE.severity,
        GamessErrorCode.INVALID_ELECTRON_STATE.message("Deck contains no atomic geometry coordinates"),
        program.span,
      ),
    );
  } else if (program.multiplicity < 1) {
    diagnostics.push(
      makeDiagnostic(
        GamessErrorCode.INVALID_ELECTRON_STATE.code,
        GamessErrorCode.INVALID_ELECTRON_STATE.id,
        GamessErrorCode.INVALID_ELECTRON_STATE.rule,
        GamessErrorCode.INVALID_ELECTRON_STATE.severity,
        GamessErrorCode.INVALID_ELECTRON_STATE.message(`Spin multiplicity MULT=${program.multiplicity} must be >= 1`),
        program.span,
      ),
    );
  } else if (allElementsValid) {
    if (program.electronCount <= 0) {
      diagnostics.push(
        makeDiagnostic(
          GamessErrorCode.INVALID_ELECTRON_STATE.code,
          GamessErrorCode.INVALID_ELECTRON_STATE.id,
          GamessErrorCode.INVALID_ELECTRON_STATE.rule,
          GamessErrorCode.INVALID_ELECTRON_STATE.severity,
          GamessErrorCode.INVALID_ELECTRON_STATE.message(
            `Total electron count (${program.electronCount}) must be positive`,
          ),
          program.span,
        ),
      );
    } else {
      const unpaired = program.multiplicity - 1;
      if (Math.abs((program.electronCount - unpaired) % 2) !== 0) {
        diagnostics.push(
          makeDiagnostic(
            GamessErrorCode.INVALID_ELECTRON_STATE.code,
            GamessErrorCode.INVALID_ELECTRON_STATE.id,
            GamessErrorCode.INVALID_ELECTRON_STATE.rule,
            GamessErrorCode.INVALID_ELECTRON_STATE.severity,
            GamessErrorCode.INVALID_ELECTRON_STATE.message(
              `${program.electronCount} electrons cannot form a state with multiplicity ${program.multiplicity}`,
            ),
            program.span,
          ),
        );
      }
    }
  }

  return diagnostics;
}
