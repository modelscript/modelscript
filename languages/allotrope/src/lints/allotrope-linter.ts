// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Pre-flight Allotrope Simple Model (ASM) Linter.
 *
 * Validates:
 * - Required `$asm.manifest` metadata (M9601)
 * - Presence of `measurement aggregate document` / measurements (M9602)
 * - Valid QUDT/UCUM/Allotrope measurement units (M9603)
 * - Non-negative peak areas and retention times (M9604, M9605)
 * - Finite numeric quantity values (M9606)
 * - Empty chromatography peak lists & duplicate measurement IDs (M9607, M9608)
 */

import { AllotropeErrorCode, type DiagnosticItem } from "../errors.js";
import type { AllotropeDocument, AllotropeQuantityValue } from "../types.js";

const VALID_ASM_UNITS = new Set([
  "(unitless)",
  "unitless",
  "1",
  "ph",
  "degc",
  "°c",
  "k",
  "degf",
  "mau",
  "au",
  "aufs",
  "mau*s",
  "mau*min",
  "mau·s",
  "mau·min",
  "au*s",
  "au*min",
  "min",
  "s",
  "ms",
  "h",
  "hr",
  "nm",
  "um",
  "µm",
  "mm",
  "cm",
  "m",
  "ml",
  "ul",
  "µl",
  "l",
  "ml/min",
  "ul/min",
  "µl/min",
  "l/min",
  "l/h",
  "mg/ml",
  "ug/ml",
  "µg/ml",
  "g/l",
  "mg/l",
  "mmol/l",
  "umol/l",
  "µmol/l",
  "m",
  "mm",
  "um",
  "mol/l",
  "%",
  "% (v/v)",
  "% (w/w)",
  "% (w/v)",
  "ppm",
  "ppb",
  "bar",
  "mbar",
  "kpa",
  "pa",
  "psi",
  "mmhg",
  "rpm",
  "cells/ml",
  "10^6 cells/ml",
  "10^5 cells/ml",
  "mosm/kg",
  "ms/cm",
  "us/cm",
  "µs/cm",
  "v",
  "mv",
  "ma",
  "ua",
  "µa",
  "counts",
  "rfu",
  "od",
  "ntu",
  "da",
  "kda",
  "m/z",
  "g",
  "mg",
  "ug",
  "µg",
  "ng",
  "pg",
]);

export function isValidAllotropeUnit(unit: string): boolean {
  const normalized = unit.trim().toLowerCase();
  if (!normalized) return false;
  return VALID_ASM_UNITS.has(normalized);
}

export function lintAllotrope(doc: AllotropeDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (!doc.hasAsmManifest || !doc.asmManifest) {
    diagnostics.push({
      code: AllotropeErrorCode.MISSING_ASM_MANIFEST.code,
      rule: AllotropeErrorCode.MISSING_ASM_MANIFEST.rule,
      severity: AllotropeErrorCode.MISSING_ASM_MANIFEST.severity,
      message: AllotropeErrorCode.MISSING_ASM_MANIFEST.message(),
    });
  }

  if (!doc.hasMeasurementAggregate || doc.measurements.length === 0) {
    diagnostics.push({
      code: AllotropeErrorCode.MISSING_MEASUREMENT_AGGREGATE.code,
      rule: AllotropeErrorCode.MISSING_MEASUREMENT_AGGREGATE.rule,
      severity: AllotropeErrorCode.MISSING_MEASUREMENT_AGGREGATE.severity,
      message: AllotropeErrorCode.MISSING_MEASUREMENT_AGGREGATE.message(),
    });
  }

  const checkQuantity = (qty: AllotropeQuantityValue, measurementId: string): void => {
    if (!Number.isFinite(qty.value)) {
      diagnostics.push({
        code: AllotropeErrorCode.INVALID_QUANTITY_VALUE.code,
        rule: AllotropeErrorCode.INVALID_QUANTITY_VALUE.rule,
        severity: AllotropeErrorCode.INVALID_QUANTITY_VALUE.severity,
        message: AllotropeErrorCode.INVALID_QUANTITY_VALUE.message(qty.name, measurementId),
        range: qty.range,
      });
    }
    if (!isValidAllotropeUnit(qty.unit)) {
      diagnostics.push({
        code: AllotropeErrorCode.INVALID_MEASUREMENT_UNIT.code,
        rule: AllotropeErrorCode.INVALID_MEASUREMENT_UNIT.rule,
        severity: AllotropeErrorCode.INVALID_MEASUREMENT_UNIT.severity,
        message: AllotropeErrorCode.INVALID_MEASUREMENT_UNIT.message(qty.name, measurementId, qty.unit),
        range: qty.range,
      });
    }
  };

  const seenMeasIds = new Set<string>();
  for (const meas of doc.measurements) {
    if (seenMeasIds.has(meas.measurementId)) {
      diagnostics.push({
        code: AllotropeErrorCode.DUPLICATE_MEASUREMENT_ID.code,
        rule: AllotropeErrorCode.DUPLICATE_MEASUREMENT_ID.rule,
        severity: AllotropeErrorCode.DUPLICATE_MEASUREMENT_ID.severity,
        message: AllotropeErrorCode.DUPLICATE_MEASUREMENT_ID.message(meas.measurementId),
        range: meas.range,
      });
    } else {
      seenMeasIds.add(meas.measurementId);
    }

    for (const qty of meas.quantities.values()) {
      checkQuantity(qty, meas.measurementId);
    }

    if (meas.hasPeakList && meas.peaks.length === 0) {
      diagnostics.push({
        code: AllotropeErrorCode.EMPTY_PEAK_LIST.code,
        rule: AllotropeErrorCode.EMPTY_PEAK_LIST.rule,
        severity: AllotropeErrorCode.EMPTY_PEAK_LIST.severity,
        message: AllotropeErrorCode.EMPTY_PEAK_LIST.message(meas.measurementId),
        range: meas.range,
      });
    }

    for (let i = 0; i < meas.peaks.length; i++) {
      const peak = meas.peaks[i]!;
      const peakLabel = peak.identifier || peak.compoundName || `peak_${peak.index ?? i + 1}`;

      if (peak.retentionTime) {
        if (Number.isFinite(peak.retentionTime.value) && peak.retentionTime.value < 0) {
          diagnostics.push({
            code: AllotropeErrorCode.NEGATIVE_RETENTION_TIME.code,
            rule: AllotropeErrorCode.NEGATIVE_RETENTION_TIME.rule,
            severity: AllotropeErrorCode.NEGATIVE_RETENTION_TIME.severity,
            message: AllotropeErrorCode.NEGATIVE_RETENTION_TIME.message(peakLabel, peak.retentionTime.value),
            range: peak.retentionTime.range ?? peak.range,
          });
        }
        if (peak.retentionTime.unit !== "") {
          checkQuantity(peak.retentionTime, meas.measurementId);
        } else if (!Number.isFinite(peak.retentionTime.value)) {
          checkQuantity(peak.retentionTime, meas.measurementId);
        }
      }

      if (peak.peakArea) {
        if (Number.isFinite(peak.peakArea.value) && peak.peakArea.value < 0) {
          diagnostics.push({
            code: AllotropeErrorCode.NEGATIVE_PEAK_AREA.code,
            rule: AllotropeErrorCode.NEGATIVE_PEAK_AREA.rule,
            severity: AllotropeErrorCode.NEGATIVE_PEAK_AREA.severity,
            message: AllotropeErrorCode.NEGATIVE_PEAK_AREA.message(peakLabel, peak.peakArea.value),
            range: peak.peakArea.range ?? peak.range,
          });
        }
        if (peak.peakArea.unit !== "") {
          checkQuantity(peak.peakArea, meas.measurementId);
        } else if (!Number.isFinite(peak.peakArea.value)) {
          checkQuantity(peak.peakArea, meas.measurementId);
        }
      }

      if (peak.peakHeight && peak.peakHeight.unit !== "") {
        checkQuantity(peak.peakHeight, meas.measurementId);
      }
      if (peak.relativePeakArea && peak.relativePeakArea.unit !== "") {
        checkQuantity(peak.relativePeakArea, meas.measurementId);
      }
      if (peak.peakWidth && peak.peakWidth.unit !== "") {
        checkQuantity(peak.peakWidth, meas.measurementId);
      }
    }
  }

  return diagnostics;
}
