// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core TypeScript data structures for ASAM Open Simulation Interface (OSI 3.x).
 */

export interface OsiInterfaceVersion {
  versionMajor: number;
  versionMinor: number;
  versionPatch: number;
}

export interface OsiTimestamp {
  seconds: number;
  nanos: number;
}

export interface OsiVector3d {
  x: number;
  y: number;
  z: number;
}

export interface OsiOrientation3d {
  roll: number;
  pitch: number;
  yaw: number;
}

export interface OsiDimension3d {
  length: number;
  width: number;
  height: number;
}

export interface OsiBaseMoving {
  dimension?: OsiDimension3d | undefined;
  position: OsiVector3d;
  orientation: OsiOrientation3d;
  velocity?: OsiVector3d | undefined;
  acceleration?: OsiVector3d | undefined;
  orientationRate?: OsiOrientation3d | undefined;
  orientationAcceleration?: OsiOrientation3d | undefined;
}

export type OsiMovingObjectType =
  | "UNKNOWN"
  | "OTHER"
  | "CAR"
  | "PEDESTRIAN"
  | "ANIMAL"
  | "TRUCK"
  | "TRAILER"
  | "MOTORBIKE"
  | "BICYCLE"
  | "BUS"
  | "TRAM"
  | "TRAIN"
  | "WHEELCHAIR";

export interface OsiMovingObject {
  id: number;
  type: OsiMovingObjectType;
  base: OsiBaseMoving;
  assignedLaneIds?: number[] | undefined;
}

export interface OsiBaseStationary {
  dimension?: OsiDimension3d | undefined;
  position: OsiVector3d;
  orientation?: OsiOrientation3d | undefined;
}

export interface OsiStationaryObject {
  id: number;
  type?: string | undefined;
  base: OsiBaseStationary;
}

export interface OsiLane {
  id: number;
  type?: string | undefined;
  isHostVehicleLane?: boolean | undefined;
  centerline?: OsiVector3d[] | undefined;
  leftAdjacentLaneIds?: number[] | undefined;
  rightAdjacentLaneIds?: number[] | undefined;
}

export interface OsiGroundTruth {
  version?: OsiInterfaceVersion | undefined;
  timestamp?: OsiTimestamp | undefined;
  hostVehicleId?: number | undefined;
  movingObjects: OsiMovingObject[];
  stationaryObjects: OsiStationaryObject[];
  lanes: OsiLane[];
}

export interface OsiSensorView {
  version?: OsiInterfaceVersion | undefined;
  timestamp?: OsiTimestamp | undefined;
  sensorId?: number | undefined;
  globalGroundTruth?: OsiGroundTruth | undefined;
}

export interface OsiTrafficUpdate {
  version?: OsiInterfaceVersion | undefined;
  timestamp?: OsiTimestamp | undefined;
  update: OsiMovingObject[];
}

export interface OsiParseError {
  code: string;
  message: string;
  frameIndex?: number | undefined;
  offset?: number | undefined;
}

export interface OsiTraceDocument {
  format: "protobuf" | "json";
  frames: OsiGroundTruth[];
  sensorViews?: OsiSensorView[] | undefined;
  trafficUpdates?: OsiTrafficUpdate[] | undefined;
  parseErrors: OsiParseError[];
}
