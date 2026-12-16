// SPDX-License-Identifier: AGPL-3.0-or-later
// Strongly Typed @view({ ... }) Annotation Enums & Constants for 2D / 3D / VR / Animation IR.

export enum CoordSys {
  YUp = 0,
  YDown = 1,
  Geo = 2,
}

export enum Router {
  Straight = 0,
  Orthogonal = 1,
  Manhattan = 2,
  Spline = 3,
}

export enum Crossing {
  None = 0,
  SolderDot = 1,
  Jump = 2,
}

export enum VrGrab {
  None = 0,
  Free3D = 1,
  PlaneXZ = 2,
  HingeX = 3,
  HingeY = 4,
  HingeZ = 5,
  Slider = 6,
}

export enum IconKind {
  Generic = 0,
  CentrifugalPump = 1,
  GateValve = 2,
  CheckValve = 3,
  TankOpen = 4,
  TankClosed = 5,
  PressureGauge = 6,
  FlowMeter = 7,
  Blower = 8,
  CustomGraphics = 9,
}

export enum GeomKind {
  None = 0,
  Box = 1,
  Cylinder = 2,
  PipePolyline = 3,
  TankRibbed = 4,
  BasinOpen = 5,
  PumpFlanged = 6,
  HandwheelValve = 7,
  PressureGauge = 8,
  Stairs = 9,
  MeshAsset = 10,
}

export enum WidgetKind {
  None = 0,
  Plot = 1,
  Table = 2,
  Sticky = 3,
}

export enum LayoutKind {
  Manual = 0,
  Auto = 1,
  Swimlane = 2,
  Sequence = 3,
  Geo = 4,
  Floorplan = 5,
}

// Bitmask flags for SceneEntity.d2Flags
export const D2_FLAG_FLIP_X: i32 = 1;
export const D2_FLAG_FLIP_Y: i32 = 2;
export const D2_FLAG_JUMP_3D: i32 = 4;
export const D2_FLAG_COLLAPSED: i32 = 8;

// Bitmask flags for SceneMaterial.flags
export const MAT_FLAG_DOUBLE_SIDED: i32 = 1;
export const MAT_FLAG_TRANSPARENT: i32 = 2;
export const MAT_FLAG_WATER: i32 = 4;
export const MAT_FLAG_XRAY: i32 = 8;
