// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and ISO 8859/8855 linter (`M9751`–`M9760`) for ASAM OSI 3.x traces.
 */

import { AsamOsiErrorCode } from "../errors.js";
import type { OsiGroundTruth, OsiOrientation3d, OsiTraceDocument, OsiVector3d } from "../types.js";

export interface AsamOsiDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  frameIndex?: number | undefined;
  objectId?: number | undefined;
}

export interface AsamOsiLintOptions {
  /** Require assignedLaneIds on moving objects to exist in frame.lanes (default: true). */
  validateLaneReferences?: boolean | undefined;
}

const TWO_PI = 2 * Math.PI;

function checkVector3dFinite(
  vec: OsiVector3d | undefined,
  prefix: string,
  frameIdx: number,
  objId: number,
  out: AsamOsiDiagnostic[],
): void {
  if (!vec) return;
  const axes: Array<["x" | "y" | "z", number]> = [
    ["x", vec.x],
    ["y", vec.y],
    ["z", vec.z],
  ];
  for (const [axis, val] of axes) {
    if (!Number.isFinite(val)) {
      out.push({
        code: AsamOsiErrorCode.NON_FINITE_KINEMATICS.code,
        rule: AsamOsiErrorCode.NON_FINITE_KINEMATICS.rule,
        severity: AsamOsiErrorCode.NON_FINITE_KINEMATICS.severity,
        message: AsamOsiErrorCode.NON_FINITE_KINEMATICS.message(frameIdx, objId, `${prefix}.${axis}`, val),
        frameIndex: frameIdx,
        objectId: objId,
      });
    }
  }
}

function checkOrientation(
  ori: OsiOrientation3d | undefined,
  prefix: string,
  frameIdx: number,
  objId: number,
  out: AsamOsiDiagnostic[],
): void {
  if (!ori) return;
  const axes: Array<["roll" | "pitch" | "yaw", number]> = [
    ["roll", ori.roll],
    ["pitch", ori.pitch],
    ["yaw", ori.yaw],
  ];
  for (const [axis, val] of axes) {
    if (!Number.isFinite(val)) {
      out.push({
        code: AsamOsiErrorCode.NON_FINITE_KINEMATICS.code,
        rule: AsamOsiErrorCode.NON_FINITE_KINEMATICS.rule,
        severity: AsamOsiErrorCode.NON_FINITE_KINEMATICS.severity,
        message: AsamOsiErrorCode.NON_FINITE_KINEMATICS.message(frameIdx, objId, `${prefix}.${axis}`, val),
        frameIndex: frameIdx,
        objectId: objId,
      });
    } else if (val < -TWO_PI - 1e-9 || val > TWO_PI + 1e-9) {
      out.push({
        code: AsamOsiErrorCode.INVALID_ORIENTATION_ANGLE.code,
        rule: AsamOsiErrorCode.INVALID_ORIENTATION_ANGLE.rule,
        severity: AsamOsiErrorCode.INVALID_ORIENTATION_ANGLE.severity,
        message: AsamOsiErrorCode.INVALID_ORIENTATION_ANGLE.message(frameIdx, objId, axis, val),
        frameIndex: frameIdx,
        objectId: objId,
      });
    }
  }
}

function checkFrameDimensions(
  dim: { length: number; width: number; height: number } | undefined,
  frameIdx: number,
  objId: number,
  out: AsamOsiDiagnostic[],
): void {
  if (!dim) return;
  if (!Number.isFinite(dim.length) || !Number.isFinite(dim.width) || !Number.isFinite(dim.height)) {
    out.push({
      code: AsamOsiErrorCode.NON_FINITE_KINEMATICS.code,
      rule: AsamOsiErrorCode.NON_FINITE_KINEMATICS.rule,
      severity: AsamOsiErrorCode.NON_FINITE_KINEMATICS.severity,
      message: AsamOsiErrorCode.NON_FINITE_KINEMATICS.message(
        frameIdx,
        objId,
        "base.dimension",
        !Number.isFinite(dim.length) ? dim.length : !Number.isFinite(dim.width) ? dim.width : dim.height,
      ),
      frameIndex: frameIdx,
      objectId: objId,
    });
    return;
  }
  if (dim.length <= 0 || dim.width <= 0 || dim.height <= 0) {
    out.push({
      code: AsamOsiErrorCode.NON_POSITIVE_DIMENSIONS.code,
      rule: AsamOsiErrorCode.NON_POSITIVE_DIMENSIONS.rule,
      severity: AsamOsiErrorCode.NON_POSITIVE_DIMENSIONS.severity,
      message: AsamOsiErrorCode.NON_POSITIVE_DIMENSIONS.message(
        frameIdx,
        objId,
        `length=${dim.length}, width=${dim.width}, height=${dim.height}`,
      ),
      frameIndex: frameIdx,
      objectId: objId,
    });
  }
}

function timestampSec(frame: OsiGroundTruth): number | null {
  if (!frame.timestamp) return null;
  if (!Number.isFinite(frame.timestamp.seconds) || !Number.isFinite(frame.timestamp.nanos)) return null;
  return frame.timestamp.seconds + frame.timestamp.nanos * 1e-9;
}

/**
 * Validates an `OsiTraceDocument` against rules `M9751`–`M9760`.
 */
export function lintOsi(doc: OsiTraceDocument, options?: AsamOsiLintOptions): AsamOsiDiagnostic[] {
  const diagnostics: AsamOsiDiagnostic[] = [];
  const validateLanes = options?.validateLaneReferences ?? true;

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
      rule: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.rule,
      severity: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.severity,
      message: err.message,
      frameIndex: err.frameIndex,
    });
  }

  if (doc.frames.length === 0) {
    diagnostics.push({
      code: AsamOsiErrorCode.EMPTY_OSI_TRACE.code,
      rule: AsamOsiErrorCode.EMPTY_OSI_TRACE.rule,
      severity: AsamOsiErrorCode.EMPTY_OSI_TRACE.severity,
      message: AsamOsiErrorCode.EMPTY_OSI_TRACE.message(),
    });
    return diagnostics;
  }

  let prevTimeSec: number | null = null;
  let monotonicBroken = false;

  for (let fi = 0; fi < doc.frames.length; fi++) {
    const frame = doc.frames[fi]!;

    // M9752: missing or invalid version / timestamp
    if (
      !frame.version ||
      !Number.isFinite(frame.version.versionMajor) ||
      !Number.isFinite(frame.version.versionMinor) ||
      frame.version.versionMajor <= 0
    ) {
      diagnostics.push({
        code: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.code,
        rule: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.rule,
        severity: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.severity,
        message: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.message(fi, "version"),
        frameIndex: fi,
      });
    }

    if (
      !frame.timestamp ||
      !Number.isFinite(frame.timestamp.seconds) ||
      !Number.isFinite(frame.timestamp.nanos) ||
      frame.timestamp.nanos < 0 ||
      frame.timestamp.nanos >= 1_000_000_000
    ) {
      diagnostics.push({
        code: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.code,
        rule: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.rule,
        severity: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.severity,
        message: AsamOsiErrorCode.MISSING_VERSION_OR_TIMESTAMP.message(fi, "timestamp"),
        frameIndex: fi,
      });
    } else {
      const tCurr = timestampSec(frame);
      if (tCurr !== null) {
        if (prevTimeSec !== null && tCurr < prevTimeSec && !monotonicBroken) {
          monotonicBroken = true;
          diagnostics.push({
            code: AsamOsiErrorCode.NON_MONOTONIC_TIMESTAMP.code,
            rule: AsamOsiErrorCode.NON_MONOTONIC_TIMESTAMP.rule,
            severity: AsamOsiErrorCode.NON_MONOTONIC_TIMESTAMP.severity,
            message: AsamOsiErrorCode.NON_MONOTONIC_TIMESTAMP.message(fi, tCurr, prevTimeSec),
            frameIndex: fi,
          });
        }
        prevTimeSec = tCurr;
      }
    }

    // M9753: missing hostVehicleId or host not in movingObjects
    if (frame.hostVehicleId === undefined) {
      diagnostics.push({
        code: AsamOsiErrorCode.MISSING_HOST_VEHICLE.code,
        rule: AsamOsiErrorCode.MISSING_HOST_VEHICLE.rule,
        severity: AsamOsiErrorCode.MISSING_HOST_VEHICLE.severity,
        message: AsamOsiErrorCode.MISSING_HOST_VEHICLE.message(fi, "missing 'hostVehicleId'"),
        frameIndex: fi,
      });
    } else if (!frame.movingObjects.some((m) => m.id === frame.hostVehicleId)) {
      diagnostics.push({
        code: AsamOsiErrorCode.MISSING_HOST_VEHICLE.code,
        rule: AsamOsiErrorCode.MISSING_HOST_VEHICLE.rule,
        severity: AsamOsiErrorCode.MISSING_HOST_VEHICLE.severity,
        message: AsamOsiErrorCode.MISSING_HOST_VEHICLE.message(
          fi,
          `hostVehicleId ${frame.hostVehicleId} is not present in movingObjects`,
        ),
        frameIndex: fi,
        objectId: frame.hostVehicleId,
      });
    }

    const seenIds = new Set<number>();
    const laneIds = new Set<number>(frame.lanes.map((l) => l.id));

    for (const mo of frame.movingObjects) {
      // M9754: duplicate object ID
      if (seenIds.has(mo.id)) {
        diagnostics.push({
          code: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.code,
          rule: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.rule,
          severity: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.severity,
          message: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.message(fi, mo.id),
          frameIndex: fi,
          objectId: mo.id,
        });
      } else {
        seenIds.add(mo.id);
      }

      // M9756 & M9757 & M9758
      checkFrameDimensions(mo.base.dimension, fi, mo.id, diagnostics);
      checkVector3dFinite(mo.base.position, "base.position", fi, mo.id, diagnostics);
      checkVector3dFinite(mo.base.velocity, "base.velocity", fi, mo.id, diagnostics);
      checkVector3dFinite(mo.base.acceleration, "base.acceleration", fi, mo.id, diagnostics);
      checkOrientation(mo.base.orientation, "base.orientation", fi, mo.id, diagnostics);

      // M9759: unreferenced lane ID
      if (validateLanes && mo.assignedLaneIds) {
        for (const lid of mo.assignedLaneIds) {
          if (!laneIds.has(lid)) {
            diagnostics.push({
              code: AsamOsiErrorCode.UNREFERENCED_LANE_ID.code,
              rule: AsamOsiErrorCode.UNREFERENCED_LANE_ID.rule,
              severity: AsamOsiErrorCode.UNREFERENCED_LANE_ID.severity,
              message: AsamOsiErrorCode.UNREFERENCED_LANE_ID.message(fi, mo.id, lid),
              frameIndex: fi,
              objectId: mo.id,
            });
          }
        }
      }
    }

    for (const so of frame.stationaryObjects) {
      if (seenIds.has(so.id)) {
        diagnostics.push({
          code: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.code,
          rule: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.rule,
          severity: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.severity,
          message: AsamOsiErrorCode.DUPLICATE_OBJECT_ID.message(fi, so.id),
          frameIndex: fi,
          objectId: so.id,
        });
      } else {
        seenIds.add(so.id);
      }
      checkFrameDimensions(so.base.dimension, fi, so.id, diagnostics);
      checkVector3dFinite(so.base.position, "base.position", fi, so.id, diagnostics);
      checkOrientation(so.base.orientation, "base.orientation", fi, so.id, diagnostics);
    }
  }

  return diagnostics;
}
