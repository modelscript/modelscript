// SPDX-License-Identifier: AGPL-3.0-or-later

/** Physical dimensions, clearances, and utility demands for a factory machine footprint. */
export interface MachineFootprintSpec {
  widthMm: number;
  depthMm: number;
  heightMm: number;
  operatorClearanceMm: number;
  maintenanceClearanceMm: number;
  powerKw: number;
  compressedAirLpm?: number | undefined;
  exhaustCfm?: number | undefined;
  inertGas?: boolean | undefined;
  urdfAssetUri?: string | undefined;
}

/** Envelope and utility limits of the factory building floor shell. */
export interface FactoryFloorShell {
  widthMm: number;
  depthMm: number;
  ceilingHeightMm: number;
  aisleWidthMm: number;
  maxPowerKw: number;
  loadingDockMm: [number, number, number];
  shippingDockMm: [number, number, number];
}

/** Concrete machine instance placed on the factory floor. */
export interface PlacedStation {
  stationId: string;
  instanceId: string;
  label: string;
  umpKind: string;
  machinePackage: string;
  positionMm: [number, number, number];
  footprint: MachineFootprintSpec;
}

/** Industrial robot tender placed to serve a cluster of adjacent stations. */
export interface PlacedRobot {
  robotId: string;
  urdfPackage: string;
  positionMm: [number, number, number];
  reachRadiusMm: number;
  servedStationIds: readonly string[];
}

/** Work-in-progress (WIP) buffer rack positioned between upstream and downstream stations. */
export interface PlacedBuffer {
  bufferId: string;
  positionMm: [number, number, number];
  widthMm: number;
  depthMm: number;
  capacity: number;
  upstreamStationId: string;
  downstreamStationId: string;
}

/** Orthogonal Manhattan AGV material-handling route segment. */
export interface AgvPathEdge {
  edgeId: string;
  fromId: string;
  toId: string;
  waypointsMm: readonly [number, number, number][];
  lengthMm: number;
  partsPerHour: number;
}

/** Design-rule check (DRC) violation detected on a factory floor layout. */
export interface FactoryDrcViolation {
  code: string;
  severity: "error" | "warning";
  message: string;
  entityIds: readonly string[];
}

/** Complete factory layout model including stations, robots, buffers, AGV routes, and DRC results. */
export interface FactoryLayoutModel {
  factoryId: string;
  shell: FactoryFloorShell;
  stations: readonly PlacedStation[];
  robots: readonly PlacedRobot[];
  buffers: readonly PlacedBuffer[];
  agvPaths: readonly AgvPathEdge[];
  totalFlowDistanceMm: number;
  totalPowerKw: number;
  drcViolations: readonly FactoryDrcViolation[];
}
