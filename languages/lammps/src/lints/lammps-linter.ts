// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — Pre-flight Molecular Dynamics Script Linter.
 */

import { type DiagnosticItem, LammpsErrorCode } from "../errors.js";
import type { LammpsDocument } from "../types.js";

const VALID_UNITS_STYLES = new Set(["lj", "real", "metal", "si", "cgs", "electron", "micro", "nano"]);

const TIME_INTEGRATOR_STYLES = new Set([
  "nve",
  "nvt",
  "npt",
  "nph",
  "nve/limit",
  "nve/sphere",
  "nvt/sphere",
  "npt/sphere",
  "nve/asphere",
  "nvt/asphere",
  "npt/asphere",
  "rigid",
  "rigid/nve",
  "rigid/nvt",
  "rigid/npt",
]);

const MAX_TIMESTEP_BY_UNITS: Readonly<Record<string, number>> = {
  lj: 0.02,
  real: 4.0,
  metal: 0.005,
  si: 5e-15,
  cgs: 5e-15,
  electron: 2.0,
  micro: 0.05,
  nano: 0.05,
};

export function lintLammps(doc: LammpsDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (doc.unitsExplicit && !VALID_UNITS_STYLES.has(doc.units)) {
    diagnostics.push({
      code: LammpsErrorCode.INVALID_UNITS_STYLE.code,
      rule: LammpsErrorCode.INVALID_UNITS_STYLE.rule,
      severity: LammpsErrorCode.INVALID_UNITS_STYLE.severity,
      message: LammpsErrorCode.INVALID_UNITS_STYLE.message(doc.units),
      range: doc.unitsRange,
    });
  }

  if (!doc.atomStyle) {
    diagnostics.push({
      code: LammpsErrorCode.MISSING_ATOM_STYLE.code,
      rule: LammpsErrorCode.MISSING_ATOM_STYLE.rule,
      severity: LammpsErrorCode.MISSING_ATOM_STYLE.severity,
      message: LammpsErrorCode.MISSING_ATOM_STYLE.message(),
      range: doc.commands[0]?.range,
    });
  }

  if (doc.pairStyle && doc.pairStyle.style !== "none" && doc.pairStyle.style !== "zero") {
    if (doc.pairCoeffs.length === 0) {
      diagnostics.push({
        code: LammpsErrorCode.MISSING_PAIR_COEFF.code,
        rule: LammpsErrorCode.MISSING_PAIR_COEFF.rule,
        severity: LammpsErrorCode.MISSING_PAIR_COEFF.severity,
        message: LammpsErrorCode.MISSING_PAIR_COEFF.message(doc.pairStyle.style),
        range: doc.pairStyle.range,
      });
    }
  } else if (doc.runs.length > 0 && doc.pairCoeffs.length === 0) {
    diagnostics.push({
      code: LammpsErrorCode.MISSING_PAIR_COEFF.code,
      rule: LammpsErrorCode.MISSING_PAIR_COEFF.rule,
      severity: LammpsErrorCode.MISSING_PAIR_COEFF.severity,
      message: LammpsErrorCode.MISSING_PAIR_COEFF.message(doc.pairStyle?.style ?? "unspecified"),
      range: doc.runs[0]?.range,
    });
  }

  for (const coeff of doc.pairCoeffs) {
    if (coeff.epsilon !== undefined && coeff.epsilon < 0) {
      diagnostics.push({
        code: LammpsErrorCode.NEGATIVE_PAIR_COEFF.code,
        rule: LammpsErrorCode.NEGATIVE_PAIR_COEFF.rule,
        severity: LammpsErrorCode.NEGATIVE_PAIR_COEFF.severity,
        message: LammpsErrorCode.NEGATIVE_PAIR_COEFF.message(
          coeff.typeI,
          coeff.typeJ,
          `negative epsilon (${coeff.epsilon})`,
        ),
        range: coeff.range,
      });
    }
    if (coeff.sigma !== undefined && coeff.sigma <= 0) {
      diagnostics.push({
        code: LammpsErrorCode.NEGATIVE_PAIR_COEFF.code,
        rule: LammpsErrorCode.NEGATIVE_PAIR_COEFF.rule,
        severity: LammpsErrorCode.NEGATIVE_PAIR_COEFF.severity,
        message: LammpsErrorCode.NEGATIVE_PAIR_COEFF.message(
          coeff.typeI,
          coeff.typeJ,
          `non-positive sigma (${coeff.sigma})`,
        ),
        range: coeff.range,
      });
    }
  }

  const hasTimeIntegrator = doc.fixes.some((f) => TIME_INTEGRATOR_STYLES.has(f.style.toLowerCase()));
  for (const run of doc.runs) {
    if (run.steps > 0 && !hasTimeIntegrator) {
      diagnostics.push({
        code: LammpsErrorCode.MISSING_TIME_INTEGRATOR.code,
        rule: LammpsErrorCode.MISSING_TIME_INTEGRATOR.rule,
        severity: LammpsErrorCode.MISSING_TIME_INTEGRATOR.severity,
        message: LammpsErrorCode.MISSING_TIME_INTEGRATOR.message(run.steps),
        range: run.range,
      });
    }
  }

  if (doc.timestep) {
    const dt = doc.timestep.value;
    if (dt <= 0) {
      diagnostics.push({
        code: LammpsErrorCode.NON_POSITIVE_TIMESTEP.code,
        rule: LammpsErrorCode.NON_POSITIVE_TIMESTEP.rule,
        severity: LammpsErrorCode.NON_POSITIVE_TIMESTEP.severity,
        message: LammpsErrorCode.NON_POSITIVE_TIMESTEP.message(dt),
        range: doc.timestep.range,
      });
    } else {
      const maxDt = MAX_TIMESTEP_BY_UNITS[doc.units];
      if (maxDt !== undefined && dt > maxDt) {
        diagnostics.push({
          code: LammpsErrorCode.EXCESSIVE_TIMESTEP.code,
          rule: LammpsErrorCode.EXCESSIVE_TIMESTEP.rule,
          severity: LammpsErrorCode.EXCESSIVE_TIMESTEP.severity,
          message: LammpsErrorCode.EXCESSIVE_TIMESTEP.message(dt, doc.units, maxDt),
          range: doc.timestep.range,
        });
      }
    }
  }

  return diagnostics;
}
