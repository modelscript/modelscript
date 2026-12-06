// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — Pre-flight GROMACS (.mdp / .top) Linter.
 */

import { type DiagnosticItem, GromacsErrorCode } from "../errors.js";
import type { GromacsDocument } from "../types.js";

const ENERGY_MIN_INTEGRATORS = new Set(["steep", "cg", "l-bfgs"]);

const VALID_COULOMB_TYPES = new Set([
  "cut-off",
  "ewald",
  "pme",
  "p3m-ad",
  "reaction-field",
  "reaction-field-zero",
  "user",
  "pme-switch",
  "pme-user",
  "pme-user-switch",
  "shift",
  "switch",
]);

function hasConstraints(constraints: string | undefined): boolean {
  if (!constraints) return false;
  const lower = constraints.toLowerCase();
  return lower !== "none" && lower !== "no";
}

export function lintGromacs(doc: GromacsDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  const dtParam = doc.params.get("dt");
  const isMinimization = doc.integrator ? ENERGY_MIN_INTEGRATORS.has(doc.integrator) : false;

  if (doc.dt !== undefined) {
    if (doc.dt <= 0) {
      diagnostics.push({
        code: GromacsErrorCode.NON_POSITIVE_TIMESTEP.code,
        rule: GromacsErrorCode.NON_POSITIVE_TIMESTEP.rule,
        severity: GromacsErrorCode.NON_POSITIVE_TIMESTEP.severity,
        message: GromacsErrorCode.NON_POSITIVE_TIMESTEP.message(doc.dt),
        range: dtParam?.range,
      });
    } else if (!isMinimization) {
      const maxRecommended = hasConstraints(doc.constraints) ? 0.005 : 0.002;
      if (doc.dt > maxRecommended) {
        diagnostics.push({
          code: GromacsErrorCode.EXCESSIVE_TIMESTEP.code,
          rule: GromacsErrorCode.EXCESSIVE_TIMESTEP.rule,
          severity: GromacsErrorCode.EXCESSIVE_TIMESTEP.severity,
          message: GromacsErrorCode.EXCESSIVE_TIMESTEP.message(doc.dt, maxRecommended),
          range: dtParam?.range,
        });
      }
    }
  }

  const nstepsParam = doc.params.get("nsteps");
  if (doc.nsteps !== undefined && doc.nsteps <= 0) {
    diagnostics.push({
      code: GromacsErrorCode.NON_POSITIVE_NSTEPS.code,
      rule: GromacsErrorCode.NON_POSITIVE_NSTEPS.rule,
      severity: GromacsErrorCode.NON_POSITIVE_NSTEPS.severity,
      message: GromacsErrorCode.NON_POSITIVE_NSTEPS.message(doc.nsteps),
      range: nstepsParam?.range,
    });
  }

  const tcouplParam = doc.params.get("tcoupl");
  if (doc.tcoupl) {
    const tcouplLower = doc.tcoupl.toLowerCase();
    if (tcouplLower !== "no" && tcouplLower !== "none") {
      const missing: string[] = [];
      if (!doc.tcGrps || doc.tcGrps.length === 0) missing.push("tc-grps");
      if (!doc.tauT || doc.tauT.length === 0) missing.push("tau_t");
      if (!doc.refT || doc.refT.length === 0) missing.push("ref_t");

      if (missing.length > 0) {
        diagnostics.push({
          code: GromacsErrorCode.MISSING_THERMOSTAT_PARAMS.code,
          rule: GromacsErrorCode.MISSING_THERMOSTAT_PARAMS.rule,
          severity: GromacsErrorCode.MISSING_THERMOSTAT_PARAMS.severity,
          message: GromacsErrorCode.MISSING_THERMOSTAT_PARAMS.message(doc.tcoupl, missing),
          range: tcouplParam?.range,
        });
      } else if (doc.tcGrps && doc.refT && doc.tcGrps.length !== doc.refT.length) {
        diagnostics.push({
          code: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.code,
          rule: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.rule,
          severity: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.severity,
          message: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.message(doc.tcGrps.length, "ref_t", doc.refT.length),
          range: doc.params.get("ref_t")?.range ?? tcouplParam?.range,
        });
      } else if (doc.tcGrps && doc.tauT && doc.tcGrps.length !== doc.tauT.length) {
        diagnostics.push({
          code: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.code,
          rule: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.rule,
          severity: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.severity,
          message: GromacsErrorCode.THERMOSTAT_GROUP_MISMATCH.message(doc.tcGrps.length, "tau_t", doc.tauT.length),
          range: doc.params.get("tau_t")?.range ?? tcouplParam?.range,
        });
      }
    }
  }

  const pcouplParam = doc.params.get("pcoupl");
  if (doc.pcoupl) {
    const pcouplLower = doc.pcoupl.toLowerCase();
    if (pcouplLower !== "no" && pcouplLower !== "none") {
      const missing: string[] = [];
      if (!doc.tauP || doc.tauP.length === 0) missing.push("tau_p");
      if (!doc.refP || doc.refP.length === 0) missing.push("ref_p");
      if (!doc.compressibility || doc.compressibility.length === 0) missing.push("compressibility");

      if (missing.length > 0) {
        diagnostics.push({
          code: GromacsErrorCode.MISSING_BAROSTAT_PARAMS.code,
          rule: GromacsErrorCode.MISSING_BAROSTAT_PARAMS.rule,
          severity: GromacsErrorCode.MISSING_BAROSTAT_PARAMS.severity,
          message: GromacsErrorCode.MISSING_BAROSTAT_PARAMS.message(doc.pcoupl, missing),
          range: pcouplParam?.range,
        });
      }
    }
  }

  const coulParam = doc.params.get("coulombtype");
  if (doc.coulombtype && !VALID_COULOMB_TYPES.has(doc.coulombtype.toLowerCase())) {
    diagnostics.push({
      code: GromacsErrorCode.INVALID_COULOMBTYPE.code,
      rule: GromacsErrorCode.INVALID_COULOMBTYPE.rule,
      severity: GromacsErrorCode.INVALID_COULOMBTYPE.severity,
      message: GromacsErrorCode.INVALID_COULOMBTYPE.message(doc.coulombtype),
      range: coulParam?.range,
    });
  }

  if ((doc.moleculetypes.length > 0 || doc.atoms.length > 0) && !doc.systemName) {
    const firstSection = doc.sections[0];
    diagnostics.push({
      code: GromacsErrorCode.MISSING_SYSTEM_SECTION.code,
      rule: GromacsErrorCode.MISSING_SYSTEM_SECTION.rule,
      severity: GromacsErrorCode.MISSING_SYSTEM_SECTION.severity,
      message: GromacsErrorCode.MISSING_SYSTEM_SECTION.message(),
      range: firstSection?.range,
    });
  }

  return diagnostics;
}
