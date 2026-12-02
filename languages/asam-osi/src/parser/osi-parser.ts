// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified ASAM OSI 3.x Parser supporting 4-byte LE binary `.osi` traces and `.osi.json`.
 */

import { AsamOsiErrorCode } from "../errors.js";
import type {
  OsiBaseMoving,
  OsiBaseStationary,
  OsiDimension3d,
  OsiGroundTruth,
  OsiInterfaceVersion,
  OsiLane,
  OsiMovingObject,
  OsiMovingObjectType,
  OsiOrientation3d,
  OsiParseError,
  OsiSensorView,
  OsiStationaryObject,
  OsiTimestamp,
  OsiTraceDocument,
  OsiVector3d,
} from "../types.js";
import { decodeOsiTrace } from "./osi-protobuf.js";

const UTF8_DECODER = new TextDecoder("utf-8");

const VALID_MOVING_TYPES = new Set<OsiMovingObjectType>([
  "UNKNOWN",
  "OTHER",
  "CAR",
  "PEDESTRIAN",
  "ANIMAL",
  "TRUCK",
  "TRAILER",
  "MOTORBIKE",
  "BICYCLE",
  "BUS",
  "TRAM",
  "TRAIN",
  "WHEELCHAIR",
]);

const INT_TO_MOVING_TYPE: OsiMovingObjectType[] = [
  "UNKNOWN",
  "OTHER",
  "CAR",
  "PEDESTRIAN",
  "ANIMAL",
  "TRUCK",
  "TRAILER",
  "MOTORBIKE",
  "BICYCLE",
  "BUS",
  "TRAM",
  "TRAIN",
  "WHEELCHAIR",
];

function parseId(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (raw && typeof raw === "object" && "value" in raw) {
    return Number((raw as Record<string, unknown>)["value"]);
  }
  return 0;
}

function parseVector3d(raw: unknown): OsiVector3d {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    x: typeof obj["x"] === "number" ? obj["x"] : 0,
    y: typeof obj["y"] === "number" ? obj["y"] : 0,
    z: typeof obj["z"] === "number" ? obj["z"] : 0,
  };
}

function parseOrientation3d(raw: unknown): OsiOrientation3d {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    roll: typeof obj["roll"] === "number" ? obj["roll"] : 0,
    pitch: typeof obj["pitch"] === "number" ? obj["pitch"] : 0,
    yaw: typeof obj["yaw"] === "number" ? obj["yaw"] : 0,
  };
}

function parseDimension3d(raw: unknown): OsiDimension3d | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    length: typeof obj["length"] === "number" ? obj["length"] : 0,
    width: typeof obj["width"] === "number" ? obj["width"] : 0,
    height: typeof obj["height"] === "number" ? obj["height"] : 0,
  };
}

function parseMovingType(raw: unknown): OsiMovingObjectType {
  if (typeof raw === "number") {
    return INT_TO_MOVING_TYPE[raw] ?? "UNKNOWN";
  }
  if (typeof raw === "string") {
    const upper = raw.replace(/^TYPE_/, "").toUpperCase() as OsiMovingObjectType;
    return VALID_MOVING_TYPES.has(upper) ? upper : "UNKNOWN";
  }
  return "UNKNOWN";
}

function parseVersion(raw: unknown): OsiInterfaceVersion | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    versionMajor: typeof obj["versionMajor"] === "number" ? obj["versionMajor"] : Number(obj["version_major"] ?? 0),
    versionMinor: typeof obj["versionMinor"] === "number" ? obj["versionMinor"] : Number(obj["version_minor"] ?? 0),
    versionPatch: typeof obj["versionPatch"] === "number" ? obj["versionPatch"] : Number(obj["version_patch"] ?? 0),
  };
}

function parseTimestamp(raw: unknown): OsiTimestamp | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    seconds: typeof obj["seconds"] === "number" ? obj["seconds"] : Number(obj["seconds"] ?? 0),
    nanos: typeof obj["nanos"] === "number" ? obj["nanos"] : Number(obj["nanos"] ?? 0),
  };
}

function normalizeMovingObject(raw: Record<string, unknown>): OsiMovingObject {
  const baseRaw = (raw["base"] && typeof raw["base"] === "object" ? raw["base"] : {}) as Record<string, unknown>;
  const base: OsiBaseMoving = {
    position: parseVector3d(baseRaw["position"]),
    orientation: parseOrientation3d(baseRaw["orientation"]),
  };
  const dim = parseDimension3d(baseRaw["dimension"]);
  if (dim) base.dimension = dim;
  if (baseRaw["velocity"]) base.velocity = parseVector3d(baseRaw["velocity"]);
  if (baseRaw["acceleration"]) base.acceleration = parseVector3d(baseRaw["acceleration"]);
  if (baseRaw["orientationRate"] ?? baseRaw["orientation_rate"]) {
    base.orientationRate = parseOrientation3d(baseRaw["orientationRate"] ?? baseRaw["orientation_rate"]);
  }
  if (baseRaw["orientationAcceleration"] ?? baseRaw["orientation_acceleration"]) {
    base.orientationAcceleration = parseOrientation3d(
      baseRaw["orientationAcceleration"] ?? baseRaw["orientation_acceleration"],
    );
  }

  const rawLaneIds = (raw["assignedLaneIds"] ?? raw["assigned_lane_id"]) as unknown;
  const assignedLaneIds = Array.isArray(rawLaneIds) ? rawLaneIds.map((l) => parseId(l)) : undefined;

  const out: OsiMovingObject = {
    id: parseId(raw["id"]),
    type: parseMovingType(raw["type"]),
    base,
  };
  if (assignedLaneIds && assignedLaneIds.length > 0) out.assignedLaneIds = assignedLaneIds;
  return out;
}

function normalizeStationaryObject(raw: Record<string, unknown>): OsiStationaryObject {
  const baseRaw = (raw["base"] && typeof raw["base"] === "object" ? raw["base"] : {}) as Record<string, unknown>;
  const base: OsiBaseStationary = {
    position: parseVector3d(baseRaw["position"]),
  };
  const dim = parseDimension3d(baseRaw["dimension"]);
  if (dim) base.dimension = dim;
  if (baseRaw["orientation"]) base.orientation = parseOrientation3d(baseRaw["orientation"]);

  const out: OsiStationaryObject = {
    id: parseId(raw["id"]),
    base,
  };
  if (typeof raw["type"] === "string") out.type = raw["type"];
  return out;
}

function normalizeLane(raw: Record<string, unknown>): OsiLane {
  const cls = (
    raw["classification"] && typeof raw["classification"] === "object" ? raw["classification"] : raw
  ) as Record<string, unknown>;
  const out: OsiLane = { id: parseId(raw["id"]) };
  if (typeof cls["type"] === "string") out.type = cls["type"];
  if (typeof cls["isHostVehicleLane"] === "boolean") out.isHostVehicleLane = cls["isHostVehicleLane"];
  if (Array.isArray(cls["centerline"])) {
    out.centerline = cls["centerline"].map((pt) => parseVector3d(pt));
  }
  const leftRaw = cls["leftAdjacentLaneIds"] ?? cls["left_adjacent_lane_id"];
  if (Array.isArray(leftRaw)) out.leftAdjacentLaneIds = leftRaw.map((id) => parseId(id));
  const rightRaw = cls["rightAdjacentLaneIds"] ?? cls["right_adjacent_lane_id"];
  if (Array.isArray(rightRaw)) out.rightAdjacentLaneIds = rightRaw.map((id) => parseId(id));
  return out;
}

function normalizeGroundTruth(raw: unknown): OsiGroundTruth {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const version = parseVersion(obj["version"]);
  const timestamp = parseTimestamp(obj["timestamp"]);
  const hostRaw = obj["hostVehicleId"] ?? obj["host_vehicle_id"];
  const hostVehicleId = hostRaw !== undefined ? parseId(hostRaw) : undefined;

  const movingRaw = (obj["movingObjects"] ?? obj["moving_object"]) as unknown;
  const stationaryRaw = (obj["stationaryObjects"] ?? obj["stationary_object"]) as unknown;
  const lanesRaw = (obj["lanes"] ?? obj["lane"]) as unknown;

  const gt: OsiGroundTruth = {
    movingObjects: Array.isArray(movingRaw)
      ? movingRaw
          .filter((m): m is Record<string, unknown> => m !== null && typeof m === "object")
          .map(normalizeMovingObject)
      : [],
    stationaryObjects: Array.isArray(stationaryRaw)
      ? stationaryRaw
          .filter((s): s is Record<string, unknown> => s !== null && typeof s === "object")
          .map(normalizeStationaryObject)
      : [],
    lanes: Array.isArray(lanesRaw)
      ? lanesRaw.filter((l): l is Record<string, unknown> => l !== null && typeof l === "object").map(normalizeLane)
      : [],
  };
  if (version) gt.version = version;
  if (timestamp) gt.timestamp = timestamp;
  if (hostVehicleId !== undefined) gt.hostVehicleId = hostVehicleId;
  return gt;
}

/**
 * Parses an ASAM OSI 3.x `.osi` binary trace or `.osi.json` text/JSON payload.
 */
export function parseOsi(input: string | Uint8Array): OsiTraceDocument {
  if (typeof input === "string") {
    const trimmed = input.trim();
    const parseErrors: OsiParseError[] = [];
    if (trimmed.length === 0) {
      return { format: "json", frames: [], parseErrors };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const frames: OsiGroundTruth[] = [];
      const sensorViews: OsiSensorView[] = [];

      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          frames.push(normalizeGroundTruth(item));
        }
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj["frames"])) {
          for (const f of obj["frames"]) {
            frames.push(normalizeGroundTruth(f));
          }
        } else if (obj["globalGroundTruth"] || obj["global_ground_truth"]) {
          const gt = normalizeGroundTruth(obj["globalGroundTruth"] ?? obj["global_ground_truth"]);
          frames.push(gt);
          sensorViews.push({
            version: parseVersion(obj["version"]),
            timestamp: parseTimestamp(obj["timestamp"]),
            sensorId: obj["sensorId"] !== undefined ? parseId(obj["sensorId"]) : undefined,
            globalGroundTruth: gt,
          });
        } else if (
          "movingObjects" in obj ||
          "moving_object" in obj ||
          "hostVehicleId" in obj ||
          "host_vehicle_id" in obj ||
          "version" in obj ||
          "timestamp" in obj
        ) {
          frames.push(normalizeGroundTruth(obj));
        } else {
          parseErrors.push({
            code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
            message: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.message(
              "JSON object does not contain OSI frames, GroundTruth, or SensorView fields",
            ),
          });
        }
      } else {
        parseErrors.push({
          code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
          message: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.message("top-level JSON value must be an object or array"),
        });
      }

      const doc: OsiTraceDocument = { format: "json", frames, parseErrors };
      if (sensorViews.length > 0) doc.sensorViews = sensorViews;
      return doc;
    } catch (err) {
      return {
        format: "json",
        frames: [],
        parseErrors: [
          {
            code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
            message: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.message(err instanceof Error ? err.message : String(err)),
          },
        ],
      };
    }
  }

  // Uint8Array input: detect JSON text vs 4-byte LE length-prefixed protobuf trace
  if (input.length > 0 && (input[0] === 0x7b || input[0] === 0x5b || input[0] === 0x20 || input[0] === 0x0a)) {
    const asText = UTF8_DECODER.decode(input);
    const trimmed = asText.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return parseOsi(asText);
    }
  }

  const { frames, parseErrors } = decodeOsiTrace(input);
  return {
    format: "protobuf",
    frames,
    parseErrors,
  };
}
