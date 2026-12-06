// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — Pre-flight PhysiCell / MultiCellDS Diagnostics Linter.
 *
 * Validates:
 * - Required `<PhysiCell_settings>` or `<MultiCellDS>` root element (M9701)
 * - Non-negative substrate diffusion coefficients & decay rates (M9702, M9703)
 * - Valid domain bounds `x_min < x_max`, `y_min < y_max`, `z_min < z_max` (M9704)
 * - Positive overall time steps `dt_diffusion`, `dt_mechanics`, `dt_phenotype` (M9705)
 * - Non-negative cell cycle, death, and secretion/uptake rates (M9706)
 * - Duplicate substrate names & undefined secretion/chemotaxis targets (M9707, M9708)
 */

import { type DiagnosticItem, PhysiCellErrorCode } from "../errors.js";
import type { PhysiCellDocument } from "../types.js";

export function lintPhysicell(doc: PhysiCellDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (!doc.hasPhysiCellRoot) {
    diagnostics.push({
      code: PhysiCellErrorCode.MISSING_PHYSICELL_ROOT.code,
      rule: PhysiCellErrorCode.MISSING_PHYSICELL_ROOT.rule,
      severity: PhysiCellErrorCode.MISSING_PHYSICELL_ROOT.severity,
      message: PhysiCellErrorCode.MISSING_PHYSICELL_ROOT.message(),
      range: doc.range,
    });
    return diagnostics;
  }

  // Domain bounds validation
  if (doc.domain) {
    const d = doc.domain;
    if (d.xMin !== undefined && d.xMax !== undefined && d.xMin >= d.xMax) {
      diagnostics.push({
        code: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.code,
        rule: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.rule,
        severity: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.severity,
        message: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.message("x", d.xMin, d.xMax),
        range: d.range,
      });
    }
    if (d.yMin !== undefined && d.yMax !== undefined && d.yMin >= d.yMax) {
      diagnostics.push({
        code: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.code,
        rule: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.rule,
        severity: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.severity,
        message: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.message("y", d.yMin, d.yMax),
        range: d.range,
      });
    }
    if (!d.use2D && d.zMin !== undefined && d.zMax !== undefined && d.zMin >= d.zMax) {
      diagnostics.push({
        code: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.code,
        rule: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.rule,
        severity: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.severity,
        message: PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.message("z", d.zMin, d.zMax),
        range: d.range,
      });
    }
  }

  // Overall dt validation
  if (doc.overall) {
    const o = doc.overall;
    const dtFields: Array<[string, number | undefined]> = [
      ["dt_diffusion", o.dtDiffusion],
      ["dt_mechanics", o.dtMechanics],
      ["dt_phenotype", o.dtPhenotype],
    ];
    for (const [dtName, dtVal] of dtFields) {
      if (dtVal !== undefined && dtVal <= 0) {
        diagnostics.push({
          code: PhysiCellErrorCode.NON_POSITIVE_DT.code,
          rule: PhysiCellErrorCode.NON_POSITIVE_DT.rule,
          severity: PhysiCellErrorCode.NON_POSITIVE_DT.severity,
          message: PhysiCellErrorCode.NON_POSITIVE_DT.message(dtName, dtVal),
          range: o.range,
        });
      }
    }
  }

  // Microenvironment substrate validation
  const knownSubstrates = new Set<string>();
  for (const sub of doc.substrates) {
    if (knownSubstrates.has(sub.name)) {
      diagnostics.push({
        code: PhysiCellErrorCode.DUPLICATE_SUBSTRATE_ID.code,
        rule: PhysiCellErrorCode.DUPLICATE_SUBSTRATE_ID.rule,
        severity: PhysiCellErrorCode.DUPLICATE_SUBSTRATE_ID.severity,
        message: PhysiCellErrorCode.DUPLICATE_SUBSTRATE_ID.message(sub.name),
        range: sub.range,
      });
    } else {
      knownSubstrates.add(sub.name);
    }

    if (sub.diffusionCoefficient !== undefined && sub.diffusionCoefficient < 0) {
      diagnostics.push({
        code: PhysiCellErrorCode.NEGATIVE_DIFFUSION_COEFFICIENT.code,
        rule: PhysiCellErrorCode.NEGATIVE_DIFFUSION_COEFFICIENT.rule,
        severity: PhysiCellErrorCode.NEGATIVE_DIFFUSION_COEFFICIENT.severity,
        message: PhysiCellErrorCode.NEGATIVE_DIFFUSION_COEFFICIENT.message(sub.name, sub.diffusionCoefficient),
        range: sub.range,
      });
    }

    if (sub.decayRate !== undefined && sub.decayRate < 0) {
      diagnostics.push({
        code: PhysiCellErrorCode.NEGATIVE_DECAY_RATE.code,
        rule: PhysiCellErrorCode.NEGATIVE_DECAY_RATE.rule,
        severity: PhysiCellErrorCode.NEGATIVE_DECAY_RATE.severity,
        message: PhysiCellErrorCode.NEGATIVE_DECAY_RATE.message(sub.name, sub.decayRate),
        range: sub.range,
      });
    }
  }

  // Cell definition cycle, death, motility, and secretion validation
  for (const cell of doc.cellDefinitions) {
    if (cell.cycle) {
      for (const tr of cell.cycle.phaseTransitionRates) {
        if (tr.rate < 0) {
          diagnostics.push({
            code: PhysiCellErrorCode.NEGATIVE_CELL_RATE.code,
            rule: PhysiCellErrorCode.NEGATIVE_CELL_RATE.rule,
            severity: PhysiCellErrorCode.NEGATIVE_CELL_RATE.severity,
            message: PhysiCellErrorCode.NEGATIVE_CELL_RATE.message(
              cell.name,
              `cycle transition (${tr.startIndex}->${tr.endIndex})`,
              tr.rate,
            ),
            range: cell.range,
          });
        }
      }
    }

    for (const dm of cell.deathModels) {
      if (dm.deathRate !== undefined && dm.deathRate < 0) {
        diagnostics.push({
          code: PhysiCellErrorCode.NEGATIVE_CELL_RATE.code,
          rule: PhysiCellErrorCode.NEGATIVE_CELL_RATE.rule,
          severity: PhysiCellErrorCode.NEGATIVE_CELL_RATE.severity,
          message: PhysiCellErrorCode.NEGATIVE_CELL_RATE.message(cell.name, `death (${dm.name})`, dm.deathRate),
          range: dm.range ?? cell.range,
        });
      }
    }

    if (cell.motility) {
      if (cell.motility.speed !== undefined && cell.motility.speed < 0) {
        diagnostics.push({
          code: PhysiCellErrorCode.NEGATIVE_CELL_RATE.code,
          rule: PhysiCellErrorCode.NEGATIVE_CELL_RATE.rule,
          severity: PhysiCellErrorCode.NEGATIVE_CELL_RATE.severity,
          message: PhysiCellErrorCode.NEGATIVE_CELL_RATE.message(cell.name, "motility speed", cell.motility.speed),
          range: cell.range,
        });
      }
      if (
        cell.motility.chemotaxisEnabled &&
        cell.motility.chemotaxisSubstrate &&
        knownSubstrates.size > 0 &&
        !knownSubstrates.has(cell.motility.chemotaxisSubstrate)
      ) {
        diagnostics.push({
          code: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.code,
          rule: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.rule,
          severity: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.severity,
          message: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.message(
            cell.name,
            cell.motility.chemotaxisSubstrate,
          ),
          range: cell.range,
        });
      }
    }

    for (const sec of cell.secretions) {
      if (knownSubstrates.size > 0 && !knownSubstrates.has(sec.substrateName)) {
        diagnostics.push({
          code: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.code,
          rule: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.rule,
          severity: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.severity,
          message: PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.message(cell.name, sec.substrateName),
          range: cell.range,
        });
      }
      if (sec.secretionRate !== undefined && sec.secretionRate < 0) {
        diagnostics.push({
          code: PhysiCellErrorCode.NEGATIVE_CELL_RATE.code,
          rule: PhysiCellErrorCode.NEGATIVE_CELL_RATE.rule,
          severity: PhysiCellErrorCode.NEGATIVE_CELL_RATE.severity,
          message: PhysiCellErrorCode.NEGATIVE_CELL_RATE.message(
            cell.name,
            `secretion (${sec.substrateName})`,
            sec.secretionRate,
          ),
          range: cell.range,
        });
      }
      if (sec.uptakeRate !== undefined && sec.uptakeRate < 0) {
        diagnostics.push({
          code: PhysiCellErrorCode.NEGATIVE_CELL_RATE.code,
          rule: PhysiCellErrorCode.NEGATIVE_CELL_RATE.rule,
          severity: PhysiCellErrorCode.NEGATIVE_CELL_RATE.severity,
          message: PhysiCellErrorCode.NEGATIVE_CELL_RATE.message(
            cell.name,
            `uptake (${sec.substrateName})`,
            sec.uptakeRate,
          ),
          range: cell.range,
        });
      }
    }
  }

  return diagnostics;
}
