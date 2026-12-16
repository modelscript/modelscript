// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Mode-Aware Pre-flight Validator (M9401 - M9410).
 */

import { CmgErrorCode, type DiagnosticItem } from "../errors.js";
import type { CmgDeck } from "../types.js";

function isNonPhysicalTemperature(temp: number, tempUnit: "C" | "F" | "K" | undefined): boolean {
  if (tempUnit === "K") return temp <= 0.0;
  if (tempUnit === "F") return temp <= -459.67;
  return temp <= -273.15;
}

export function lintCmg(deck: CmgDeck): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const { grid } = deck;

  // M9401: Invalid grid dimensions
  if (grid.ni <= 0 || grid.nj <= 0 || grid.nk <= 0) {
    diagnostics.push({
      code: CmgErrorCode.INVALID_GRID_DIMENSIONS.code,
      rule: CmgErrorCode.INVALID_GRID_DIMENSIONS.rule,
      severity: CmgErrorCode.INVALID_GRID_DIMENSIONS.severity,
      message: CmgErrorCode.INVALID_GRID_DIMENSIONS.message(grid.ni, grid.nj, grid.nk),
      range: grid.range,
    });
  }

  // M9402: Porosity out of range (0, 1)
  if (grid.poro <= 0.0 || grid.poro >= 1.0) {
    diagnostics.push({
      code: CmgErrorCode.POROSITY_OUT_OF_RANGE.code,
      rule: CmgErrorCode.POROSITY_OUT_OF_RANGE.rule,
      severity: CmgErrorCode.POROSITY_OUT_OF_RANGE.severity,
      message: CmgErrorCode.POROSITY_OUT_OF_RANGE.message(grid.poro, "porosity"),
      range: grid.range,
    });
  }
  if (grid.matrixPoro !== undefined && (grid.matrixPoro <= 0.0 || grid.matrixPoro >= 1.0)) {
    diagnostics.push({
      code: CmgErrorCode.POROSITY_OUT_OF_RANGE.code,
      rule: CmgErrorCode.POROSITY_OUT_OF_RANGE.rule,
      severity: CmgErrorCode.POROSITY_OUT_OF_RANGE.severity,
      message: CmgErrorCode.POROSITY_OUT_OF_RANGE.message(grid.matrixPoro, "matrix porosity"),
      range: grid.range,
    });
  }
  if (grid.fracturePoro !== undefined && (grid.fracturePoro <= 0.0 || grid.fracturePoro >= 1.0)) {
    diagnostics.push({
      code: CmgErrorCode.POROSITY_OUT_OF_RANGE.code,
      rule: CmgErrorCode.POROSITY_OUT_OF_RANGE.rule,
      severity: CmgErrorCode.POROSITY_OUT_OF_RANGE.severity,
      message: CmgErrorCode.POROSITY_OUT_OF_RANGE.message(grid.fracturePoro, "fracture porosity"),
      range: grid.range,
    });
  }

  // M9403: Non-positive permeability
  if (grid.permI <= 0.0) {
    diagnostics.push({
      code: CmgErrorCode.NON_POSITIVE_PERMEABILITY.code,
      rule: CmgErrorCode.NON_POSITIVE_PERMEABILITY.rule,
      severity: CmgErrorCode.NON_POSITIVE_PERMEABILITY.severity,
      message: CmgErrorCode.NON_POSITIVE_PERMEABILITY.message("permI", grid.permI),
      range: grid.range,
    });
  }
  if (grid.permJ <= 0.0) {
    diagnostics.push({
      code: CmgErrorCode.NON_POSITIVE_PERMEABILITY.code,
      rule: CmgErrorCode.NON_POSITIVE_PERMEABILITY.rule,
      severity: CmgErrorCode.NON_POSITIVE_PERMEABILITY.severity,
      message: CmgErrorCode.NON_POSITIVE_PERMEABILITY.message("permJ", grid.permJ),
      range: grid.range,
    });
  }
  if (grid.permK <= 0.0) {
    diagnostics.push({
      code: CmgErrorCode.NON_POSITIVE_PERMEABILITY.code,
      rule: CmgErrorCode.NON_POSITIVE_PERMEABILITY.rule,
      severity: CmgErrorCode.NON_POSITIVE_PERMEABILITY.severity,
      message: CmgErrorCode.NON_POSITIVE_PERMEABILITY.message("permK", grid.permK),
      range: grid.range,
    });
  }

  // M9404 & M9405: GEM compositional validations
  if (deck.mode === "GEM") {
    if (deck.components.length > 0) {
      const moleSum = deck.components.reduce((acc, c) => acc + c.moleFraction, 0);
      if (Math.abs(moleSum - 1.0) > 1e-3) {
        diagnostics.push({
          code: CmgErrorCode.MOLE_FRACTION_SUM_MISMATCH.code,
          rule: CmgErrorCode.MOLE_FRACTION_SUM_MISMATCH.rule,
          severity: CmgErrorCode.MOLE_FRACTION_SUM_MISMATCH.severity,
          message: CmgErrorCode.MOLE_FRACTION_SUM_MISMATCH.message(moleSum),
        });
      }
    }

    if (!deck.eos) {
      diagnostics.push({
        code: CmgErrorCode.MISSING_EOS_MODEL.code,
        rule: CmgErrorCode.MISSING_EOS_MODEL.rule,
        severity: CmgErrorCode.MISSING_EOS_MODEL.severity,
        message: CmgErrorCode.MISSING_EOS_MODEL.message(),
      });
    }
  }

  // M9406: STARS thermal temperature and steam quality checks
  if (deck.mode === "STARS") {
    if (isNonPhysicalTemperature(deck.initialTemp, deck.tempUnit)) {
      diagnostics.push({
        code: CmgErrorCode.INVALID_THERMAL_CONDITION.code,
        rule: CmgErrorCode.INVALID_THERMAL_CONDITION.rule,
        severity: CmgErrorCode.INVALID_THERMAL_CONDITION.severity,
        message: CmgErrorCode.INVALID_THERMAL_CONDITION.message(
          `initial reservoir temperature ${deck.initialTemp} (${deck.tempUnit ?? "C"}) is below absolute zero`,
        ),
      });
    }
  }
  for (const well of deck.wells.values()) {
    if (well.injTemp !== undefined && isNonPhysicalTemperature(well.injTemp, deck.tempUnit)) {
      diagnostics.push({
        code: CmgErrorCode.INVALID_THERMAL_CONDITION.code,
        rule: CmgErrorCode.INVALID_THERMAL_CONDITION.rule,
        severity: CmgErrorCode.INVALID_THERMAL_CONDITION.severity,
        message: CmgErrorCode.INVALID_THERMAL_CONDITION.message(
          `well '${well.name}' injection temperature ${well.injTemp} (${deck.tempUnit ?? "C"}) is below absolute zero`,
        ),
        range: well.range,
      });
    }
    if (well.steamQuality !== undefined && (well.steamQuality < 0.0 || well.steamQuality > 1.0)) {
      diagnostics.push({
        code: CmgErrorCode.INVALID_THERMAL_CONDITION.code,
        rule: CmgErrorCode.INVALID_THERMAL_CONDITION.rule,
        severity: CmgErrorCode.INVALID_THERMAL_CONDITION.severity,
        message: CmgErrorCode.INVALID_THERMAL_CONDITION.message(
          `well '${well.name}' steam quality (${well.steamQuality}) must be within [0, 1]`,
        ),
        range: well.range,
      });
    }
  }

  // M9407: Dual-porosity / dual-permeability missing fracture spacing
  if (
    (grid.dualPorosity || grid.dualPermeability) &&
    (!grid.fractureSpacing ||
      grid.fractureSpacing.dx <= 0 ||
      grid.fractureSpacing.dy <= 0 ||
      grid.fractureSpacing.dz <= 0)
  ) {
    diagnostics.push({
      code: CmgErrorCode.MISSING_FRACTURE_SPACING.code,
      rule: CmgErrorCode.MISSING_FRACTURE_SPACING.rule,
      severity: CmgErrorCode.MISSING_FRACTURE_SPACING.severity,
      message: CmgErrorCode.MISSING_FRACTURE_SPACING.message(),
      range: grid.range,
    });
  }

  // M9408: Undefined well in *PERF / *OPERATE
  for (const ref of deck.undefinedWellReferences ?? []) {
    diagnostics.push({
      code: CmgErrorCode.UNDEFINED_WELL_REFERENCE.code,
      rule: CmgErrorCode.UNDEFINED_WELL_REFERENCE.rule,
      severity: CmgErrorCode.UNDEFINED_WELL_REFERENCE.severity,
      message: CmgErrorCode.UNDEFINED_WELL_REFERENCE.message(ref.wellName, ref.keyword),
      range: ref.range,
    });
  }

  // M9409: Well perforation bounds
  if (grid.ni > 0 && grid.nj > 0 && grid.nk > 0) {
    for (const well of deck.wells.values()) {
      const perfs = well.perforations ?? [];
      if (perfs.length > 0) {
        for (const p of perfs) {
          if (
            p.i < 1 ||
            p.i > grid.ni ||
            p.j < 1 ||
            p.j > grid.nj ||
            p.k1 < 1 ||
            p.k1 > grid.nk ||
            p.k2 < 1 ||
            p.k2 > grid.nk
          ) {
            diagnostics.push({
              code: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.code,
              rule: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.rule,
              severity: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.severity,
              message: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.message(
                well.name,
                p.i,
                p.j,
                p.k1,
                p.k2,
                grid.ni,
                grid.nj,
                grid.nk,
              ),
              range: p.range ?? well.range,
            });
          }
        }
      } else if (
        well.i < 1 ||
        well.i > grid.ni ||
        well.j < 1 ||
        well.j > grid.nj ||
        well.k1 < 1 ||
        well.k1 > grid.nk ||
        well.k2 < 1 ||
        well.k2 > grid.nk
      ) {
        diagnostics.push({
          code: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.code,
          rule: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.rule,
          severity: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.severity,
          message: CmgErrorCode.PERFORATION_OUT_OF_BOUNDS.message(
            well.name,
            well.i,
            well.j,
            well.k1,
            well.k2,
            grid.ni,
            grid.nj,
            grid.nk,
          ),
          range: well.range,
        });
      }
    }
  }

  // M9410: STARS reaction missing reactants or products
  for (const rxn of deck.reactions) {
    const hasReactants = Object.keys(rxn.reactants).length > 0;
    const hasProducts = Object.keys(rxn.products).length > 0;
    if (!hasReactants || !hasProducts) {
      const missing =
        !hasReactants && !hasProducts ? "reactants and products" : !hasReactants ? "reactants" : "products";
      diagnostics.push({
        code: CmgErrorCode.INCOMPLETE_STARS_REACTION.code,
        rule: CmgErrorCode.INCOMPLETE_STARS_REACTION.rule,
        severity: CmgErrorCode.INCOMPLETE_STARS_REACTION.severity,
        message: CmgErrorCode.INCOMPLETE_STARS_REACTION.message(rxn.name, missing),
        range: rxn.range,
      });
    }
  }

  return diagnostics;
}
