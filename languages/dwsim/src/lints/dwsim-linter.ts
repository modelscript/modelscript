// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dwsim — Pre-flight Flowsheet Topology & Thermodynamic Validation Linter.
 *
 * Implements OpenModelica-style diagnostic codes (M9601 - M9608) for DWSIM XML:
 * - Missing <DWSIM_Simulation_Data> root element
 * - Missing or unresolved PropertyPackage references
 * - Dangling stream connections on unit operations or <Connections>
 * - Non-positive thermodynamic Temperature (K) or Pressure (Pa)
 * - Duplicate simulation object IDs / names and negative mass flows
 */

import { type DiagnosticItem, DwsimErrorCode } from "../errors.js";
import type { DwsimDocument } from "../types.js";

export function lintDwsim(doc: DwsimDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const model = doc.model;

  // M9601: Missing <DWSIM_Simulation_Data> root element
  if (!model.hasSimulationDataElement) {
    diagnostics.push({
      code: DwsimErrorCode.MISSING_SIMULATION_DATA.code,
      rule: DwsimErrorCode.MISSING_SIMULATION_DATA.rule,
      severity: DwsimErrorCode.MISSING_SIMULATION_DATA.severity,
      message: DwsimErrorCode.MISSING_SIMULATION_DATA.message(),
      range: model.range,
    });
    return diagnostics;
  }

  // M9602: Missing property package
  if (model.propertyPackages.length === 0) {
    diagnostics.push({
      code: DwsimErrorCode.MISSING_PROPERTY_PACKAGE.code,
      rule: DwsimErrorCode.MISSING_PROPERTY_PACKAGE.rule,
      severity: DwsimErrorCode.MISSING_PROPERTY_PACKAGE.severity,
      message: DwsimErrorCode.MISSING_PROPERTY_PACKAGE.message(),
      range: model.range,
    });
  }

  const knownPackageRefs = new Set<string>();
  const seenIds = new Set<string>();
  const knownObjects = new Set<string>();

  const registerId = (id: string, tag: string | undefined, kind: string, range: DiagnosticItem["range"]): void => {
    if (id) {
      if (seenIds.has(id)) {
        diagnostics.push({
          code: DwsimErrorCode.DUPLICATE_OBJECT_ID.code,
          rule: DwsimErrorCode.DUPLICATE_OBJECT_ID.rule,
          severity: DwsimErrorCode.DUPLICATE_OBJECT_ID.severity,
          message: DwsimErrorCode.DUPLICATE_OBJECT_ID.message(id, kind),
          range,
        });
      } else {
        seenIds.add(id);
      }
      knownObjects.add(id);
    }
    if (tag && tag !== id) {
      knownObjects.add(tag);
    }
  };

  for (const pkg of model.propertyPackages) {
    if (pkg.id) knownPackageRefs.add(pkg.id);
    if (pkg.name) knownPackageRefs.add(pkg.name);
    registerId(pkg.id, pkg.name, "PropertyPackage", pkg.range);
  }

  // Pass 1: Validate streams & unit operations, collect known object references
  for (const stream of model.materialStreams) {
    const label = stream.tag || stream.name || stream.id || "<anonymous>";
    registerId(stream.id, stream.tag, "MaterialStream", stream.range);

    if (stream.temperatureK !== undefined && stream.temperatureK <= 0) {
      diagnostics.push({
        code: DwsimErrorCode.INVALID_STREAM_TEMPERATURE.code,
        rule: DwsimErrorCode.INVALID_STREAM_TEMPERATURE.rule,
        severity: DwsimErrorCode.INVALID_STREAM_TEMPERATURE.severity,
        message: DwsimErrorCode.INVALID_STREAM_TEMPERATURE.message(label, stream.temperatureK),
        range: stream.range,
      });
    }

    if (stream.pressurePa !== undefined && stream.pressurePa <= 0) {
      diagnostics.push({
        code: DwsimErrorCode.INVALID_STREAM_PRESSURE.code,
        rule: DwsimErrorCode.INVALID_STREAM_PRESSURE.rule,
        severity: DwsimErrorCode.INVALID_STREAM_PRESSURE.severity,
        message: DwsimErrorCode.INVALID_STREAM_PRESSURE.message(label, stream.pressurePa),
        range: stream.range,
      });
    }

    if (stream.massFlowKgS !== undefined && stream.massFlowKgS < 0) {
      diagnostics.push({
        code: DwsimErrorCode.NEGATIVE_MASS_FLOW.code,
        rule: DwsimErrorCode.NEGATIVE_MASS_FLOW.rule,
        severity: DwsimErrorCode.NEGATIVE_MASS_FLOW.severity,
        message: DwsimErrorCode.NEGATIVE_MASS_FLOW.message(label, stream.massFlowKgS),
        range: stream.range,
      });
    }

    if (stream.propertyPackageRef && !knownPackageRefs.has(stream.propertyPackageRef)) {
      diagnostics.push({
        code: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.code,
        rule: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.rule,
        severity: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.severity,
        message: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.message(label, stream.propertyPackageRef),
        range: stream.range,
      });
    }
  }

  for (const es of model.energyStreams) {
    registerId(es.id, es.tag, "EnergyStream", es.range);
  }

  for (const unit of model.unitOperations) {
    const label = unit.tag || unit.name || unit.id || "<anonymous>";
    registerId(unit.id, unit.tag, "UnitOperation", unit.range);

    if (unit.propertyPackageRef && !knownPackageRefs.has(unit.propertyPackageRef)) {
      diagnostics.push({
        code: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.code,
        rule: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.rule,
        severity: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.severity,
        message: DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.message(label, unit.propertyPackageRef),
        range: unit.range,
      });
    }
  }

  // Pass 2: Validate unit operation port references & flowsheet connections
  for (const unit of model.unitOperations) {
    const label = unit.tag || unit.name || unit.id || "<anonymous>";
    for (const ref of unit.inletStreamIds) {
      if (!knownObjects.has(ref)) {
        diagnostics.push({
          code: DwsimErrorCode.DANGLING_STREAM_CONNECTION.code,
          rule: DwsimErrorCode.DANGLING_STREAM_CONNECTION.rule,
          severity: DwsimErrorCode.DANGLING_STREAM_CONNECTION.severity,
          message: DwsimErrorCode.DANGLING_STREAM_CONNECTION.message(label, "InletStream", ref),
          range: unit.range,
        });
      }
    }
    for (const ref of unit.outletStreamIds) {
      if (!knownObjects.has(ref)) {
        diagnostics.push({
          code: DwsimErrorCode.DANGLING_STREAM_CONNECTION.code,
          rule: DwsimErrorCode.DANGLING_STREAM_CONNECTION.rule,
          severity: DwsimErrorCode.DANGLING_STREAM_CONNECTION.severity,
          message: DwsimErrorCode.DANGLING_STREAM_CONNECTION.message(label, "OutletStream", ref),
          range: unit.range,
        });
      }
    }
    for (const ref of unit.energyStreamIds) {
      if (!knownObjects.has(ref)) {
        diagnostics.push({
          code: DwsimErrorCode.DANGLING_STREAM_CONNECTION.code,
          rule: DwsimErrorCode.DANGLING_STREAM_CONNECTION.rule,
          severity: DwsimErrorCode.DANGLING_STREAM_CONNECTION.severity,
          message: DwsimErrorCode.DANGLING_STREAM_CONNECTION.message(label, "EnergyStream", ref),
          range: unit.range,
        });
      }
    }
  }

  for (const conn of model.connections) {
    const label = conn.id || `${conn.fromId}->${conn.toId}`;
    if (!conn.fromId || !knownObjects.has(conn.fromId)) {
      diagnostics.push({
        code: DwsimErrorCode.DANGLING_STREAM_CONNECTION.code,
        rule: DwsimErrorCode.DANGLING_STREAM_CONNECTION.rule,
        severity: DwsimErrorCode.DANGLING_STREAM_CONNECTION.severity,
        message: DwsimErrorCode.DANGLING_STREAM_CONNECTION.message(label, "From", conn.fromId || "<empty>"),
        range: conn.range,
      });
    }
    if (!conn.toId || !knownObjects.has(conn.toId)) {
      diagnostics.push({
        code: DwsimErrorCode.DANGLING_STREAM_CONNECTION.code,
        rule: DwsimErrorCode.DANGLING_STREAM_CONNECTION.rule,
        severity: DwsimErrorCode.DANGLING_STREAM_CONNECTION.severity,
        message: DwsimErrorCode.DANGLING_STREAM_CONNECTION.message(label, "To", conn.toId || "<empty>"),
        range: conn.range,
      });
    }
    if (conn.streamId && !knownObjects.has(conn.streamId)) {
      diagnostics.push({
        code: DwsimErrorCode.DANGLING_STREAM_CONNECTION.code,
        rule: DwsimErrorCode.DANGLING_STREAM_CONNECTION.rule,
        severity: DwsimErrorCode.DANGLING_STREAM_CONNECTION.severity,
        message: DwsimErrorCode.DANGLING_STREAM_CONNECTION.message(label, "Stream", conn.streamId),
        range: conn.range,
      });
    }
  }

  return diagnostics;
}
