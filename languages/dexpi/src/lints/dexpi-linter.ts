// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dexpi — Pre-flight P&ID Topology & Tag Diagnostics Linter.
 *
 * Implements OpenModelica-style diagnostic codes (M8901 - M8908) for DEXPI / Proteus XML:
 * - Duplicate TagName / ID detection
 * - Dangling piping connection endpoint references
 * - Missing equipment ComponentClass and TagName attributes
 * - Non-positive nominal parameters
 */

import { type DiagnosticItem, DexpiErrorCode } from "../errors.js";
import type { DexpiDocument } from "../types.js";

export function lintDexpi(doc: DexpiDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const model = doc.model;

  // M8901: Missing <PlantModel> root element
  if (!model.hasPlantModelElement) {
    diagnostics.push({
      code: DexpiErrorCode.MISSING_PLANT_MODEL.code,
      rule: DexpiErrorCode.MISSING_PLANT_MODEL.rule,
      severity: DexpiErrorCode.MISSING_PLANT_MODEL.severity,
      message: DexpiErrorCode.MISSING_PLANT_MODEL.message(),
      range: model.range,
    });
    return diagnostics;
  }

  const seenIds = new Set<string>();
  const seenTags = new Set<string>();
  const knownEndpoints = new Set<string>();

  const registerId = (id: string, kind: string, range: DiagnosticItem["range"]): void => {
    if (!id) return;
    if (seenIds.has(id)) {
      diagnostics.push({
        code: DexpiErrorCode.DUPLICATE_ID.code,
        rule: DexpiErrorCode.DUPLICATE_ID.rule,
        severity: DexpiErrorCode.DUPLICATE_ID.severity,
        message: DexpiErrorCode.DUPLICATE_ID.message(id, kind),
        range,
      });
    } else {
      seenIds.add(id);
    }
    knownEndpoints.add(id);
  };

  const registerTag = (tag: string | undefined, kind: string, range: DiagnosticItem["range"]): void => {
    if (!tag) return;
    if (seenTags.has(tag)) {
      diagnostics.push({
        code: DexpiErrorCode.DUPLICATE_TAG_NAME.code,
        rule: DexpiErrorCode.DUPLICATE_TAG_NAME.rule,
        severity: DexpiErrorCode.DUPLICATE_TAG_NAME.severity,
        message: DexpiErrorCode.DUPLICATE_TAG_NAME.message(tag, kind),
        range,
      });
    } else {
      seenTags.add(tag);
    }
    knownEndpoints.add(tag);
  };

  // Pass 1: Collect equipment, nozzles, piping systems, segments, instruments and check duplicates / classes
  for (const eq of model.equipment) {
    registerId(eq.id, "Equipment", eq.range);
    if (!eq.tagName || eq.tagName.trim() === "") {
      diagnostics.push({
        code: DexpiErrorCode.MISSING_EQUIPMENT_TAG.code,
        rule: DexpiErrorCode.MISSING_EQUIPMENT_TAG.rule,
        severity: DexpiErrorCode.MISSING_EQUIPMENT_TAG.severity,
        message: DexpiErrorCode.MISSING_EQUIPMENT_TAG.message(eq.id || "<anonymous>"),
        range: eq.range,
      });
    } else {
      registerTag(eq.tagName, "Equipment", eq.range);
    }

    if (!eq.componentClass || eq.componentClass.trim() === "") {
      diagnostics.push({
        code: DexpiErrorCode.MISSING_EQUIPMENT_CLASS.code,
        rule: DexpiErrorCode.MISSING_EQUIPMENT_CLASS.rule,
        severity: DexpiErrorCode.MISSING_EQUIPMENT_CLASS.severity,
        message: DexpiErrorCode.MISSING_EQUIPMENT_CLASS.message(eq.tagName || eq.id || "<anonymous>"),
        range: eq.range,
      });
    }

    if (eq.designPressureBar !== undefined && eq.designPressureBar <= 0) {
      diagnostics.push({
        code: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.code,
        rule: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.rule,
        severity: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.severity,
        message: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.message(
          eq.tagName || eq.id,
          "DesignPressure",
          eq.designPressureBar,
        ),
        range: eq.range,
      });
    }

    for (const noz of eq.nozzles) {
      registerId(noz.id, "Nozzle", noz.range);
      registerTag(noz.tagName, "Nozzle", noz.range);
      if (noz.nominalDiameterMm !== undefined && noz.nominalDiameterMm <= 0) {
        diagnostics.push({
          code: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.code,
          rule: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.rule,
          severity: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.severity,
          message: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.message(
            noz.tagName || noz.id,
            "NominalDiameter",
            noz.nominalDiameterMm,
          ),
          range: noz.range,
        });
      }
    }
  }

  for (const sys of model.pipingSystems) {
    registerId(sys.id, "PipingNetworkSystem", sys.range);
    registerTag(sys.tagName, "PipingNetworkSystem", sys.range);
    for (const seg of sys.segments) {
      registerId(seg.id, "PipingNetworkSegment", seg.range);
      registerTag(seg.tagName, "PipingNetworkSegment", seg.range);
      if (seg.nominalDiameterMm !== undefined && seg.nominalDiameterMm <= 0) {
        diagnostics.push({
          code: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.code,
          rule: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.rule,
          severity: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.severity,
          message: DexpiErrorCode.INVALID_NOMINAL_PARAMETER.message(
            seg.tagName || seg.id,
            "NominalDiameter",
            seg.nominalDiameterMm,
          ),
          range: seg.range,
        });
      }
    }
  }

  for (const inst of model.instruments) {
    registerId(inst.id, "ProcessInstrument", inst.range);
    registerTag(inst.tagName, "ProcessInstrument", inst.range);
  }

  // Pass 2: Verify piping segment connections do not dangle
  for (const sys of model.pipingSystems) {
    for (const seg of sys.segments) {
      const segLabel = seg.tagName || seg.id || sys.tagName || sys.id;
      const conn = seg.connection;
      if (!conn) {
        diagnostics.push({
          code: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.code,
          rule: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.rule,
          severity: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.severity,
          message: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.message(segLabel, "From/To"),
          range: seg.range,
        });
        continue;
      }

      const fromRef = conn.fromId || conn.fromNode;
      const toRef = conn.toId || conn.toNode;

      if (!fromRef) {
        diagnostics.push({
          code: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.code,
          rule: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.rule,
          severity: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.severity,
          message: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.message(segLabel, "From"),
          range: conn.range ?? seg.range,
        });
      } else {
        if (conn.fromId && !knownEndpoints.has(conn.fromId)) {
          diagnostics.push({
            code: DexpiErrorCode.DANGLING_PIPING_CONNECTION.code,
            rule: DexpiErrorCode.DANGLING_PIPING_CONNECTION.rule,
            severity: DexpiErrorCode.DANGLING_PIPING_CONNECTION.severity,
            message: DexpiErrorCode.DANGLING_PIPING_CONNECTION.message(segLabel, "FromID", conn.fromId),
            range: conn.range ?? seg.range,
          });
        } else if (!conn.fromId && conn.fromNode && !knownEndpoints.has(conn.fromNode)) {
          diagnostics.push({
            code: DexpiErrorCode.DANGLING_PIPING_CONNECTION.code,
            rule: DexpiErrorCode.DANGLING_PIPING_CONNECTION.rule,
            severity: DexpiErrorCode.DANGLING_PIPING_CONNECTION.severity,
            message: DexpiErrorCode.DANGLING_PIPING_CONNECTION.message(segLabel, "FromNode", conn.fromNode),
            range: conn.range ?? seg.range,
          });
        }
      }

      if (!toRef) {
        diagnostics.push({
          code: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.code,
          rule: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.rule,
          severity: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.severity,
          message: DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.message(segLabel, "To"),
          range: conn.range ?? seg.range,
        });
      } else {
        if (conn.toId && !knownEndpoints.has(conn.toId)) {
          diagnostics.push({
            code: DexpiErrorCode.DANGLING_PIPING_CONNECTION.code,
            rule: DexpiErrorCode.DANGLING_PIPING_CONNECTION.rule,
            severity: DexpiErrorCode.DANGLING_PIPING_CONNECTION.severity,
            message: DexpiErrorCode.DANGLING_PIPING_CONNECTION.message(segLabel, "ToID", conn.toId),
            range: conn.range ?? seg.range,
          });
        } else if (!conn.toId && conn.toNode && !knownEndpoints.has(conn.toNode)) {
          diagnostics.push({
            code: DexpiErrorCode.DANGLING_PIPING_CONNECTION.code,
            rule: DexpiErrorCode.DANGLING_PIPING_CONNECTION.rule,
            severity: DexpiErrorCode.DANGLING_PIPING_CONNECTION.severity,
            message: DexpiErrorCode.DANGLING_PIPING_CONNECTION.message(segLabel, "ToNode", conn.toNode),
            range: conn.range ?? seg.range,
          });
        }
      }
    }
  }

  return diagnostics;
}
