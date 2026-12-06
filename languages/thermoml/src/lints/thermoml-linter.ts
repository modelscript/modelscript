// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/thermoml — Pre-flight ThermoML Data Integrity & Consistency Linter.
 *
 * Implements OpenModelica-style diagnostic codes (M9651 - M9658) for IUPAC ThermoML XML:
 * - Missing <DataReport> root element
 * - Duplicate Compound RegNum nOrgNum
 * - Missing Compound reference in PureOrMixtureData components or variables
 * - Negative / non-positive Temperature (K) or negative Pressure
 * - Invalid mole fraction values or sums (> 1.0 or != 1.0 when complete mixture is specified)
 * - Undefined Variable / Property numbers in NumValues
 */

import { type DiagnosticItem, ThermoMLErrorCode } from "../errors.js";
import type { ThermoMLDocument, ThermoMLVariable } from "../types.js";

export function lintThermoML(doc: ThermoMLDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const report = doc.report;

  // M9651: Missing <DataReport> root element
  if (!report.hasDataReportElement) {
    diagnostics.push({
      code: ThermoMLErrorCode.MISSING_DATA_REPORT.code,
      rule: ThermoMLErrorCode.MISSING_DATA_REPORT.rule,
      severity: ThermoMLErrorCode.MISSING_DATA_REPORT.severity,
      message: ThermoMLErrorCode.MISSING_DATA_REPORT.message(),
      range: report.range,
    });
    return diagnostics;
  }

  // Pass 1: Register Compounds and detect duplicate nOrgNum
  const knownCompounds = new Set<number>();
  for (const comp of report.compounds) {
    if (knownCompounds.has(comp.orgNum)) {
      diagnostics.push({
        code: ThermoMLErrorCode.DUPLICATE_COMPOUND_NUM.code,
        rule: ThermoMLErrorCode.DUPLICATE_COMPOUND_NUM.rule,
        severity: ThermoMLErrorCode.DUPLICATE_COMPOUND_NUM.severity,
        message: ThermoMLErrorCode.DUPLICATE_COMPOUND_NUM.message(comp.orgNum),
        range: comp.range,
      });
    } else {
      knownCompounds.add(comp.orgNum);
    }
  }

  // Pass 2: Validate each PureOrMixtureData dataset
  for (const dataset of report.pureOrMixtureData) {
    const dNum = dataset.dataNumber;

    // Component refs
    for (const compRef of dataset.components) {
      if (!knownCompounds.has(compRef.orgNum)) {
        diagnostics.push({
          code: ThermoMLErrorCode.MISSING_COMPOUND_REF.code,
          rule: ThermoMLErrorCode.MISSING_COMPOUND_REF.rule,
          severity: ThermoMLErrorCode.MISSING_COMPOUND_REF.severity,
          message: ThermoMLErrorCode.MISSING_COMPOUND_REF.message(dNum, compRef.orgNum),
          range: compRef.range ?? dataset.range,
        });
      }
    }

    const varMap = new Map<number, ThermoMLVariable>();
    for (const v of dataset.variables) {
      varMap.set(v.varNumber, v);
      if (v.componentOrgNum !== undefined && !knownCompounds.has(v.componentOrgNum)) {
        diagnostics.push({
          code: ThermoMLErrorCode.MISSING_COMPOUND_REF.code,
          rule: ThermoMLErrorCode.MISSING_COMPOUND_REF.rule,
          severity: ThermoMLErrorCode.MISSING_COMPOUND_REF.severity,
          message: ThermoMLErrorCode.MISSING_COMPOUND_REF.message(dNum, v.componentOrgNum),
          range: v.range ?? dataset.range,
        });
      }
    }

    const propNums = new Set<number>(dataset.properties.map((p) => p.propNumber));

    for (let ptIdx = 0; ptIdx < dataset.numValues.length; ptIdx++) {
      const nv = dataset.numValues[ptIdx]!;
      const pointNum = ptIdx + 1;
      const moleFractions: number[] = [];

      for (const vv of nv.variableValues) {
        const varDef = varMap.get(vv.varNumber);
        if (!varDef) {
          diagnostics.push({
            code: ThermoMLErrorCode.UNDEFINED_VARIABLE_NUMBER.code,
            rule: ThermoMLErrorCode.UNDEFINED_VARIABLE_NUMBER.rule,
            severity: ThermoMLErrorCode.UNDEFINED_VARIABLE_NUMBER.severity,
            message: ThermoMLErrorCode.UNDEFINED_VARIABLE_NUMBER.message(dNum, vv.varNumber),
            range: vv.range ?? nv.range,
          });
          continue;
        }

        if (varDef.varKind === "temperature" && vv.value <= 0) {
          diagnostics.push({
            code: ThermoMLErrorCode.NEGATIVE_TEMPERATURE.code,
            rule: ThermoMLErrorCode.NEGATIVE_TEMPERATURE.rule,
            severity: ThermoMLErrorCode.NEGATIVE_TEMPERATURE.severity,
            message: ThermoMLErrorCode.NEGATIVE_TEMPERATURE.message(dNum, pointNum, vv.value),
            range: vv.range ?? nv.range,
          });
        } else if (varDef.varKind === "pressure" && vv.value < 0) {
          diagnostics.push({
            code: ThermoMLErrorCode.NEGATIVE_PRESSURE.code,
            rule: ThermoMLErrorCode.NEGATIVE_PRESSURE.rule,
            severity: ThermoMLErrorCode.NEGATIVE_PRESSURE.severity,
            message: ThermoMLErrorCode.NEGATIVE_PRESSURE.message(dNum, pointNum, vv.value),
            range: vv.range ?? nv.range,
          });
        } else if (varDef.varKind === "mole-fraction") {
          moleFractions.push(vv.value);
        }
      }

      if (moleFractions.length > 0) {
        const sum = moleFractions.reduce((acc, x) => acc + x, 0);
        const hasOutOfBounds = moleFractions.some((x) => x < 0 || x > 1.0);
        const exceedsOne = sum > 1.0 + 1e-3;
        const completeMixtureMismatch =
          dataset.components.length >= 2 &&
          moleFractions.length >= dataset.components.length &&
          Math.abs(sum - 1.0) > 1e-3;

        if (hasOutOfBounds || exceedsOne || completeMixtureMismatch) {
          diagnostics.push({
            code: ThermoMLErrorCode.INVALID_MOLE_FRACTION_SUM.code,
            rule: ThermoMLErrorCode.INVALID_MOLE_FRACTION_SUM.rule,
            severity: ThermoMLErrorCode.INVALID_MOLE_FRACTION_SUM.severity,
            message: ThermoMLErrorCode.INVALID_MOLE_FRACTION_SUM.message(dNum, pointNum, sum),
            range: nv.range ?? dataset.range,
          });
        }
      }

      for (const pv of nv.propertyValues) {
        if (!propNums.has(pv.propNumber)) {
          diagnostics.push({
            code: ThermoMLErrorCode.UNDEFINED_PROPERTY_NUMBER.code,
            rule: ThermoMLErrorCode.UNDEFINED_PROPERTY_NUMBER.rule,
            severity: ThermoMLErrorCode.UNDEFINED_PROPERTY_NUMBER.severity,
            message: ThermoMLErrorCode.UNDEFINED_PROPERTY_NUMBER.message(dNum, pv.propNumber),
            range: pv.range ?? nv.range,
          });
        }
      }
    }
  }

  return diagnostics;
}
