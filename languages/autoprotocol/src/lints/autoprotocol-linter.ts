// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — Pre-flight Laboratory Protocol Linter.
 */

import { AutoprotocolErrorCode, type DiagnosticItem } from "../errors.js";
import type { AutoprotocolDocument } from "../types.js";

const MIN_TEMP_C = -196.0;
const MAX_BLOCK_TEMP_C = 110.0;
const MAX_LID_TEMP_C = 120.0;

export function lintAutoprotocol(doc: AutoprotocolDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (doc.parseError) {
    diagnostics.push({
      code: AutoprotocolErrorCode.JSON_PARSE_ERROR.code,
      rule: AutoprotocolErrorCode.JSON_PARSE_ERROR.rule,
      severity: AutoprotocolErrorCode.JSON_PARSE_ERROR.severity,
      message: AutoprotocolErrorCode.JSON_PARSE_ERROR.message(doc.parseError),
    });
    return diagnostics;
  }

  if (doc.refs.size === 0 && doc.instructions.length === 0) {
    diagnostics.push({
      code: AutoprotocolErrorCode.EMPTY_PROTOCOL.code,
      rule: AutoprotocolErrorCode.EMPTY_PROTOCOL.rule,
      severity: AutoprotocolErrorCode.EMPTY_PROTOCOL.severity,
      message: AutoprotocolErrorCode.EMPTY_PROTOCOL.message(),
    });
    return diagnostics;
  }

  for (const inst of doc.instructions) {
    for (const container of inst.referencedContainers) {
      if (!doc.refs.has(container)) {
        diagnostics.push({
          code: AutoprotocolErrorCode.UNDEFINED_CONTAINER_REF.code,
          rule: AutoprotocolErrorCode.UNDEFINED_CONTAINER_REF.rule,
          severity: AutoprotocolErrorCode.UNDEFINED_CONTAINER_REF.severity,
          message: AutoprotocolErrorCode.UNDEFINED_CONTAINER_REF.message(inst.index, inst.op, container),
          range: inst.range,
        });
      }
    }

    if (inst.volumeUl !== undefined && inst.volumeUl < 0) {
      diagnostics.push({
        code: AutoprotocolErrorCode.NEGATIVE_VOLUME.code,
        rule: AutoprotocolErrorCode.NEGATIVE_VOLUME.rule,
        severity: AutoprotocolErrorCode.NEGATIVE_VOLUME.severity,
        message: AutoprotocolErrorCode.NEGATIVE_VOLUME.message(inst.index, inst.op, inst.volumeUl),
        range: inst.range,
      });
    }

    if (inst.transfers) {
      for (const tr of inst.transfers) {
        if (tr.volumeUl !== undefined && tr.volumeUl < 0) {
          diagnostics.push({
            code: AutoprotocolErrorCode.NEGATIVE_VOLUME.code,
            rule: AutoprotocolErrorCode.NEGATIVE_VOLUME.rule,
            severity: AutoprotocolErrorCode.NEGATIVE_VOLUME.severity,
            message: AutoprotocolErrorCode.NEGATIVE_VOLUME.message(inst.index, inst.op, tr.volumeUl),
            range: inst.range,
          });
        }
      }
    }

    if (inst.dispenseColumns) {
      for (const col of inst.dispenseColumns) {
        if (col.volumeUl !== undefined && col.volumeUl < 0) {
          diagnostics.push({
            code: AutoprotocolErrorCode.NEGATIVE_VOLUME.code,
            rule: AutoprotocolErrorCode.NEGATIVE_VOLUME.rule,
            severity: AutoprotocolErrorCode.NEGATIVE_VOLUME.severity,
            message: AutoprotocolErrorCode.NEGATIVE_VOLUME.message(inst.index, inst.op, col.volumeUl),
            range: inst.range,
          });
        }
      }
    }

    if (inst.durationS !== undefined && inst.durationS < 0) {
      diagnostics.push({
        code: AutoprotocolErrorCode.NEGATIVE_DURATION.code,
        rule: AutoprotocolErrorCode.NEGATIVE_DURATION.rule,
        severity: AutoprotocolErrorCode.NEGATIVE_DURATION.severity,
        message: AutoprotocolErrorCode.NEGATIVE_DURATION.message(inst.index, inst.op, inst.durationS),
        range: inst.range,
      });
    }

    if (inst.temperatureC !== undefined && (inst.temperatureC < MIN_TEMP_C || inst.temperatureC > MAX_BLOCK_TEMP_C)) {
      diagnostics.push({
        code: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.code,
        rule: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.rule,
        severity: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.severity,
        message: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.message(
          inst.index,
          inst.op,
          inst.temperatureC,
          MIN_TEMP_C,
          MAX_BLOCK_TEMP_C,
        ),
        range: inst.range,
      });
    }

    if (
      inst.lidTemperatureC !== undefined &&
      (inst.lidTemperatureC < MIN_TEMP_C || inst.lidTemperatureC > MAX_LID_TEMP_C)
    ) {
      diagnostics.push({
        code: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.code,
        rule: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.rule,
        severity: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.severity,
        message: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.message(
          inst.index,
          `${inst.op} lid`,
          inst.lidTemperatureC,
          MIN_TEMP_C,
          MAX_LID_TEMP_C,
        ),
        range: inst.range,
      });
    }

    if (inst.groups) {
      for (const grp of inst.groups) {
        if (grp.cycles <= 0) {
          diagnostics.push({
            code: AutoprotocolErrorCode.INVALID_THERMOCYCLE_CYCLES.code,
            rule: AutoprotocolErrorCode.INVALID_THERMOCYCLE_CYCLES.rule,
            severity: AutoprotocolErrorCode.INVALID_THERMOCYCLE_CYCLES.severity,
            message: AutoprotocolErrorCode.INVALID_THERMOCYCLE_CYCLES.message(inst.index, grp.cycles),
            range: inst.range,
          });
        }
        for (const step of grp.steps) {
          if (step.durationS !== undefined && step.durationS < 0) {
            diagnostics.push({
              code: AutoprotocolErrorCode.NEGATIVE_DURATION.code,
              rule: AutoprotocolErrorCode.NEGATIVE_DURATION.rule,
              severity: AutoprotocolErrorCode.NEGATIVE_DURATION.severity,
              message: AutoprotocolErrorCode.NEGATIVE_DURATION.message(inst.index, inst.op, step.durationS),
              range: inst.range,
            });
          }
          if (
            step.temperatureC !== undefined &&
            (step.temperatureC < MIN_TEMP_C || step.temperatureC > MAX_BLOCK_TEMP_C)
          ) {
            diagnostics.push({
              code: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.code,
              rule: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.rule,
              severity: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.severity,
              message: AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.message(
                inst.index,
                inst.op,
                step.temperatureC,
                MIN_TEMP_C,
                MAX_BLOCK_TEMP_C,
              ),
              range: inst.range,
            });
          }
        }
      }
    }
  }

  return diagnostics;
}
