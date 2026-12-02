// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ibis — Pre-Flight Signal Integrity & Buffer Linter (Codes M8303, M8305, M8316–M8325).
 */

import { IbisErrorCode } from "../errors.js";
import type { IbisDeck, TableRow } from "../types.js";

export interface IbisRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export type IbisDiagnosticTag = "unnecessary" | "deprecated";

export interface IbisDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface IbisDiagnostic {
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  range: IbisRange;
  tags?: IbisDiagnosticTag[] | undefined;
  relatedInformation?: IbisDiagnosticRelatedInformation[] | undefined;
}

function makeLineRange(line: number, textLength: number): IbisRange {
  const safeLine = Math.max(1, line);
  return {
    startLine: safeLine,
    startCol: 1,
    endLine: safeLine,
    endCol: Math.max(2, 1 + textLength),
  };
}

export function lintIbis(deck: IbisDeck): IbisDiagnostic[] {
  const diags: IbisDiagnostic[] = [];

  // 1. M8322: No models defined
  if (deck.models.size === 0) {
    const firstComp = deck.components.values().next().value;
    const firstSelector = deck.modelSelectors?.values().next().value;
    const targetLine = firstComp?.line ?? firstSelector?.line ?? 1;
    const headerText = firstComp
      ? `[Component] ${firstComp.name}`
      : firstSelector
        ? `[Model Selector] ${firstSelector.name}`
        : `[IBIS Ver] ${deck.ibisVer}`;
    diags.push({
      code: IbisErrorCode.NO_MODELS_DEFINED.code,
      rule: IbisErrorCode.NO_MODELS_DEFINED.rule,
      severity: IbisErrorCode.NO_MODELS_DEFINED.severity,
      message: IbisErrorCode.NO_MODELS_DEFINED.message(),
      range: makeLineRange(targetLine, headerText.length),
    });
  }

  // 2. Component and Pin Checks
  for (const [, comp] of deck.components) {
    const compRange = makeLineRange(comp.line, `[Component] ${comp.name}`.length);
    if (comp.pins.size === 0) {
      diags.push({
        code: IbisErrorCode.MISSING_COMPONENT_PINS.code,
        rule: IbisErrorCode.MISSING_COMPONENT_PINS.rule,
        severity: IbisErrorCode.MISSING_COMPONENT_PINS.severity,
        message: IbisErrorCode.MISSING_COMPONENT_PINS.message(comp.name),
        range: compRange,
      });
    }

    // Check package parasitics
    if (comp.package.rPkg.typ < 0) {
      diags.push({
        code: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.code,
        rule: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.rule,
        severity: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.severity,
        message: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.message(comp.name, "R_pkg", String(comp.package.rPkg.typ)),
        range: compRange,
      });
    }
    if (comp.package.lPkg.typ < 0) {
      diags.push({
        code: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.code,
        rule: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.rule,
        severity: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.severity,
        message: IbisErrorCode.NEGATIVE_PACKAGE_PARASITIC.message(comp.name, "L_pkg", String(comp.package.lPkg.typ)),
        range: compRange,
      });
    }

    // Check Pin Model bindings
    for (const [, pin] of comp.pins) {
      const mName = pin.modelName;
      // Skip standard power/gnd pins
      if (mName.toUpperCase() !== "POWER" && mName.toUpperCase() !== "GND" && mName.toUpperCase() !== "NC") {
        const pinRange = makeLineRange(pin.line, `${pin.pinName} ${pin.signalName} ${pin.modelName}`.length);
        const selector = deck.modelSelectors?.get(mName);
        if (selector) {
          const missingEntry = selector.entries.find((e) => !deck.models.has(e.modelName));
          if (selector.entries.length === 0 || missingEntry) {
            diags.push({
              code: IbisErrorCode.MISSING_PIN_MODEL_BINDING.code,
              rule: IbisErrorCode.MISSING_PIN_MODEL_BINDING.rule,
              severity: IbisErrorCode.MISSING_PIN_MODEL_BINDING.severity,
              message: IbisErrorCode.MISSING_PIN_MODEL_BINDING.message(
                pin.pinName,
                missingEntry ? missingEntry.modelName : mName,
              ),
              range: pinRange,
            });
          }
        } else if (!deck.models.has(mName)) {
          diags.push({
            code: IbisErrorCode.MISSING_PIN_MODEL_BINDING.code,
            rule: IbisErrorCode.MISSING_PIN_MODEL_BINDING.rule,
            severity: IbisErrorCode.MISSING_PIN_MODEL_BINDING.severity,
            message: IbisErrorCode.MISSING_PIN_MODEL_BINDING.message(pin.pinName, mName),
            range: pinRange,
          });
        }
      }
    }
  }

  // 3. Model Checks
  for (const [, mod] of deck.models) {
    const modRange = makeLineRange(mod.line, `[Model] ${mod.name}`.length);
    // Voltage Range
    if (mod.voltageRange.min > mod.voltageRange.max) {
      diags.push({
        code: IbisErrorCode.INVALID_VOLTAGE_RANGE.code,
        rule: IbisErrorCode.INVALID_VOLTAGE_RANGE.rule,
        severity: IbisErrorCode.INVALID_VOLTAGE_RANGE.severity,
        message: IbisErrorCode.INVALID_VOLTAGE_RANGE.message(mod.name, mod.voltageRange.min, mod.voltageRange.max),
        range: modRange,
      });
    }

    // C_comp
    if (mod.cComp.typ <= 0) {
      diags.push({
        code: IbisErrorCode.NEGATIVE_DIE_CAPACITANCE.code,
        rule: IbisErrorCode.NEGATIVE_DIE_CAPACITANCE.rule,
        severity: IbisErrorCode.NEGATIVE_DIE_CAPACITANCE.severity,
        message: IbisErrorCode.NEGATIVE_DIE_CAPACITANCE.message(mod.name, String(mod.cComp.typ)),
        range: modRange,
      });
    }

    // Missing Pullup/Pulldown on drivers
    const isDriver = mod.modelType === "Output" || mod.modelType === "I/O" || mod.modelType === "3-state";
    if (isDriver) {
      const hasTables = (mod.pullup && mod.pullup.length > 0) || (mod.pulldown && mod.pulldown.length > 0);
      if (!hasTables && !mod.ramp) {
        diags.push({
          code: IbisErrorCode.MISSING_PULLUP_PULLDOWN.code,
          rule: IbisErrorCode.MISSING_PULLUP_PULLDOWN.rule,
          severity: IbisErrorCode.MISSING_PULLUP_PULLDOWN.severity,
          message: IbisErrorCode.MISSING_PULLUP_PULLDOWN.message(mod.name, mod.modelType),
          range: modRange,
        });
      }
    }

    // Check monotonic slope on I/V tables
    checkMonotonicTable(diags, mod.name, "Pulldown", mod.pulldown, modRange, true);
    checkMonotonicTable(diags, mod.name, "Pullup", mod.pullup, modRange, false);
    checkMonotonicTable(diags, mod.name, "GND Clamp", mod.gndClamp, modRange, true);
    checkMonotonicTable(diags, mod.name, "Power Clamp", mod.powerClamp, modRange, false);

    // M8318: Clamping diode divergence (> 10A)
    checkClampDivergence(diags, mod.name, "GND_Clamp", mod.gndClamp, modRange);
    checkClampDivergence(diags, mod.name, "POWER_Clamp", mod.powerClamp, modRange);
  }

  return diags;
}

function checkClampDivergence(
  diags: IbisDiagnostic[],
  modelName: string,
  clampType: string,
  table: TableRow[] | undefined,
  range: IbisRange,
): void {
  if (!table) return;
  for (const row of table) {
    if (Math.abs(row.typ) > 10.0) {
      diags.push({
        code: IbisErrorCode.CLAMPING_DIODE_DIVERGENCE.code,
        rule: IbisErrorCode.CLAMPING_DIODE_DIVERGENCE.rule,
        severity: IbisErrorCode.CLAMPING_DIODE_DIVERGENCE.severity,
        message: IbisErrorCode.CLAMPING_DIODE_DIVERGENCE.message(modelName, clampType, row.typ),
        range,
      });
      break;
    }
  }
}

function checkMonotonicTable(
  diags: IbisDiagnostic[],
  modelName: string,
  tableName: string,
  table: TableRow[] | undefined,
  range: IbisRange,
  increasingWithTableV: boolean,
): void {
  if (!table || table.length < 2) return;

  for (let i = 0; i < table.length - 1; i++) {
    const p0 = table[i]!;
    const p1 = table[i + 1]!;
    if (p1.vOrT <= p0.vOrT) continue;
    // GND-referenced tables (Pulldown, GND Clamp) increase with V_table = V_pin;
    // Vcc-referenced tables (Pullup, Power Clamp) decrease with V_table = Vcc - V_pin.
    const violates = increasingWithTableV ? p1.typ < p0.typ - 1e-4 : p1.typ > p0.typ + 1e-4;
    if (violates) {
      diags.push({
        code: IbisErrorCode.NON_MONOTONIC_IV_CURVE.code,
        rule: IbisErrorCode.NON_MONOTONIC_IV_CURVE.rule,
        severity: IbisErrorCode.NON_MONOTONIC_IV_CURVE.severity,
        message: IbisErrorCode.NON_MONOTONIC_IV_CURVE.message(modelName, tableName, p0.vOrT, p1.vOrT),
        range,
      });
      break; // Only report once per table
    }
  }
}
