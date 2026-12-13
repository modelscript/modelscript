// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical shared data contracts for `@modelscript/ifc`.
 * Frozen during Wave 0 so indexing, CAD compilation, LSP, diagrams, linting,
 * formal verification, TGG rules, and DAE lowering interoperate cleanly.
 */

export type IfcParamValue =
  | null
  | { kind: "derived" }
  | { kind: "ref"; id: number; raw: string }
  | { kind: "string"; value: string }
  | { kind: "number"; value: number; isInteger?: boolean }
  | { kind: "enum"; value: string }
  | { kind: "typed"; type: string; value: IfcParamValue }
  | { kind: "list"; items: IfcParamValue[] };

export interface IfcEntityRecord {
  id: number;
  rawId: string;
  type: string;
  argsRaw: string;
  args: IfcParamValue[];
  startOffset: number;
  endOffset: number;
  line: number;
}

export interface IfcPropertyValue {
  name: string;
  value: string | number | boolean | null;
  valueType?: string | undefined;
  entityId: number;
}

export interface IfcPropertySet {
  id: number;
  globalId?: string | undefined;
  name: string;
  properties: Record<string, IfcPropertyValue>;
}

export interface IfcQuantityValue {
  name: string;
  kind: "length" | "area" | "volume" | "count" | "weight" | "time";
  value: number;
  unit?: string | undefined;
  entityId: number;
}

export interface IfcQuantitySet {
  id: number;
  globalId?: string | undefined;
  name: string;
  quantities: Record<string, IfcQuantityValue>;
}

export interface IfcSpatialNode {
  id: number;
  globalId?: string | undefined;
  ifcType: string;
  name: string;
  longName?: string | undefined;
  elevationM?: number | undefined;
  children: IfcSpatialNode[];
  containedElementIds: number[];
}

export interface IfcSpaceBoundaryRecord {
  id: number;
  spaceId: number;
  relatedElementId?: number | undefined;
  physicalOrVirtual: "PHYSICAL" | "VIRTUAL" | "NOTDEFINED" | string;
  internalOrExternal:
    "INTERNAL" | "EXTERNAL" | "EXTERNAL_EARTH" | "EXTERNAL_WATER" | "EXTERNAL_FIRE" | "NOTDEFINED" | string;
  areaM2?: number | undefined;
}

export interface IfcMepPortConnection {
  relId: number;
  relatingPortId: number;
  relatedPortId: number;
  relatingElementId?: number | undefined;
  relatedElementId?: number | undefined;
  flowDirection?: string | undefined;
  systemId?: number | undefined;
}

export interface IfcUnitScale {
  lengthToMeter: number;
  areaToSqMeter: number;
  volumeToCubicMeter: number;
  angleToRadian: number;
}

export interface IfcGeoreferencingInfo {
  crsName?: string | undefined;
  crsDescription?: string | undefined;
  geodeticDatum?: string | undefined;
  verticalDatum?: string | undefined;
  mapProjection?: string | undefined;
  mapZone?: string | undefined;
  mapUnitToMeter: number;
  eastings: number;
  northings: number;
  orthogonalHeight: number;
  xAxisAbscissa?: number | undefined;
  xAxisOrdinate?: number | undefined;
  scale: number;
  scaleZ?: number | undefined;
}

export interface IfcHeaderMetadata {
  descriptions: string[];
  implementationLevel?: string | undefined;
  fileName?: string | undefined;
  timeStamp?: string | undefined;
  author?: string | undefined;
  organization?: string | undefined;
  preprocessorVersion?: string | undefined;
  originatingSystem?: string | undefined;
  authorization?: string | undefined;
  schemas: string[];
}

export interface IfcDocumentIndex {
  schema: string;
  header: IfcHeaderMetadata;
  entities: IfcEntityRecord[];
  entitiesById: Map<number, IfcEntityRecord>;
  entitiesByGuid: Map<string, IfcEntityRecord[]>;
  entitiesByType: Map<string, IfcEntityRecord[]>;
  spatialTree: IfcSpatialNode[];
  containedInStoreyByElementId: Map<number, number>;
  propertySetsByElementId: Map<number, IfcPropertySet[]>;
  quantitiesByElementId: Map<number, IfcQuantitySet[]>;
  voidsByElementId: Map<number, number[]>;
  fillsByOpeningId: Map<number, number[]>;
  spaceBoundaries: IfcSpaceBoundaryRecord[];
  portConnections: IfcMepPortConnection[];
  systemsByElementId: Map<number, number[]>;
  materialsByElementId: Map<number, string[]>;
  classificationsByElementId: Map<number, Array<{ system?: string; itemReference: string; name?: string }>>;
  typeByElementId?: Map<number, number> | undefined;
  predefinedTypeByElementId?: Map<number, string> | undefined;
  units: IfcUnitScale;
  georeferencing?: IfcGeoreferencingInfo | undefined;
}

export interface IfcSerializedMesh {
  id: number;
  globalId?: string | undefined;
  name: string;
  ifcType: string;
  storeyId?: number | undefined;
  color: [number, number, number];
  opacity?: number | undefined;
  vertices: number[];
  normals: number[];
  indices: number[];
  aabb: {
    min: [number, number, number];
    max: [number, number, number];
  };
}

export interface IfcFloorplanSegment {
  entityId: number;
  ifcType: string;
  name?: string | undefined;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface IfcFloorplanSpace {
  entityId: number;
  name: string;
  polygon: Array<[number, number]>;
  areaM2: number;
  centroid: [number, number];
}

export interface IfcFloorplanSlice {
  storeyId: number;
  storeyName: string;
  elevationM: number;
  cutHeightM: number;
  segments: IfcFloorplanSegment[];
  spaces: IfcFloorplanSpace[];
}

export interface IfcDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  entityId?: number | undefined;
  globalId?: string | undefined;
}

export interface IfcClashReportItem {
  id: string;
  kind: "hard-clash" | "soft-clearance";
  severity: "error" | "warning";
  elementA: { id: number; ifcType: string; name: string; globalId?: string | undefined };
  elementB: { id: number; ifcType: string; name: string; globalId?: string | undefined };
  penetrationDepthM: number;
  clearanceDistanceM: number;
  overlapAabb: { min: [number, number, number]; max: [number, number, number] };
  message: string;
}

export interface IfcVerificationWitness {
  ruleId: string;
  category: "egress" | "fire" | "envelope" | "clearance";
  status: "sat" | "unsat" | "unknown";
  passed: boolean;
  message: string;
  entityIds: number[];
  globalIds: string[];
  values: Record<string, number | string | boolean>;
  smtLib?: string | undefined;
}
