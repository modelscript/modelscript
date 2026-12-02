// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes and severity catalog for ASAM OSI 3.x traces (.osi, .osi.json).
 */

export const AsamOsiErrorCode = {
  MALFORMED_WIRE_OR_JSON: {
    code: "M9751",
    rule: "malformed-osi-wire-or-json",
    severity: "error" as const,
    message: (detail: string) => `Malformed OSI protobuf wire frame or invalid JSON schema: ${detail}.`,
  },
  MISSING_VERSION_OR_TIMESTAMP: {
    code: "M9752",
    rule: "missing-osi-version-or-timestamp",
    severity: "error" as const,
    message: (frameIndex: number, missingField: string) =>
      `OSI frame ${frameIndex} is missing or has invalid '${missingField}'.`,
  },
  MISSING_HOST_VEHICLE: {
    code: "M9753",
    rule: "missing-host-vehicle",
    severity: "error" as const,
    message: (frameIndex: number, detail: string) =>
      `OSI frame ${frameIndex} host vehicle validation failed: ${detail}.`,
  },
  DUPLICATE_OBJECT_ID: {
    code: "M9754",
    rule: "duplicate-object-identifier",
    severity: "error" as const,
    message: (frameIndex: number, objectId: number) =>
      `Duplicate object Identifier ${objectId} in OSI GroundTruth frame ${frameIndex}.`,
  },
  NON_MONOTONIC_TIMESTAMP: {
    code: "M9755",
    rule: "non-monotonic-osi-timestamp",
    severity: "error" as const,
    message: (frameIndex: number, currSec: number, prevSec: number) =>
      `Non-monotonic OSI frame timestamp at frame ${frameIndex}: t=${currSec}s < tPrev=${prevSec}s.`,
  },
  NON_FINITE_KINEMATICS: {
    code: "M9756",
    rule: "non-finite-kinematics",
    severity: "error" as const,
    message: (frameIndex: number, objectId: number, fieldPath: string, value: number) =>
      `Non-finite numeric value (${value}) in '${fieldPath}' on object ${objectId} at frame ${frameIndex}.`,
  },
  NON_POSITIVE_DIMENSIONS: {
    code: "M9757",
    rule: "non-positive-dimensions",
    severity: "error" as const,
    message: (frameIndex: number, objectId: number, detail: string) =>
      `Non-positive bounding box dimensions on object ${objectId} at frame ${frameIndex}: ${detail}.`,
  },
  INVALID_ORIENTATION_ANGLE: {
    code: "M9758",
    rule: "invalid-iso8855-orientation",
    severity: "error" as const,
    message: (frameIndex: number, objectId: number, axis: string, rad: number) =>
      `Invalid ISO 8855 orientation angle '${axis}' (${rad} rad) outside [-2*PI, 2*PI] on object ${objectId} at frame ${frameIndex}.`,
  },
  UNREFERENCED_LANE_ID: {
    code: "M9759",
    rule: "unreferenced-lane-id",
    severity: "warning" as const,
    message: (frameIndex: number, objectId: number, laneId: number) =>
      `MovingObject ${objectId} at frame ${frameIndex} references unknown lane ID ${laneId}.`,
  },
  EMPTY_OSI_TRACE: {
    code: "M9760",
    rule: "empty-osi-trace",
    severity: "warning" as const,
    message: () => `OSI trace contains 0 frames.`,
  },
} as const;

export type AsamOsiErrorCodeKey = keyof typeof AsamOsiErrorCode;
