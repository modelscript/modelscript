// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Self-contained LSP providers for ISO 16739 / ISO 10303-21 Industry Foundation Classes (IFC).
 */

export interface IfcLspPosition {
  line: number;
  character: number;
}

export interface IfcLspRange {
  start: IfcLspPosition;
  end: IfcLspPosition;
}

export interface IfcLspLocation {
  uri: string;
  range: IfcLspRange;
}

export interface IfcScannedEntity {
  id: string;
  numericId: number;
  type: string;
  argsRaw: string;
  args: string[];
  startOffset: number;
  endOffset: number;
  idEndOffset: number;
  typeStartOffset: number;
  typeEndOffset: number;
  argsStartOffset: number;
}

export interface IfcSchemaParam {
  name: string;
  type: string;
}

export interface IfcEntitySchemaEntry {
  category: string;
  description: string;
  parameters: readonly IfcSchemaParam[];
}

export const IFC_ENTITY_SCHEMA: Record<string, IfcEntitySchemaEntry> = {
  // ── Spatial Structure & Context ────────────────────────────────────────────
  IFCPROJECT: {
    category: "Kernel / Spatial",
    description: "Root context for all IFC project data, units, and geometric representation contexts.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "LongName", type: "IfcLabel" },
      { name: "Phase", type: "IfcLabel" },
      { name: "RepresentationContexts", type: "SET [1:?] OF IfcRepresentationContext" },
      { name: "UnitsInContext", type: "IfcUnitAssignment" },
    ],
  },
  IFCSITE: {
    category: "Spatial Structure",
    description: "Defined area of land on which the project construction is located.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "LongName", type: "IfcLabel" },
      { name: "CompositionType", type: "IfcElementCompositionEnum" },
      { name: "RefLatitude", type: "IfcCompoundPlaneAngleMeasure" },
      { name: "RefLongitude", type: "IfcCompoundPlaneAngleMeasure" },
      { name: "RefElevation", type: "IfcLengthMeasure" },
      { name: "LandTitleNumber", type: "IfcLabel" },
      { name: "SiteAddress", type: "IfcPostalAddress" },
    ],
  },
  IFCBUILDING: {
    category: "Spatial Structure",
    description: "Building facility enclosing spaces and building elements.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "LongName", type: "IfcLabel" },
      { name: "CompositionType", type: "IfcElementCompositionEnum" },
      { name: "ElevationOfRefHeight", type: "IfcLengthMeasure" },
      { name: "ElevationOfTerrain", type: "IfcLengthMeasure" },
      { name: "BuildingAddress", type: "IfcPostalAddress" },
    ],
  },
  IFCBUILDINGSTOREY: {
    category: "Spatial Structure",
    description: "Horizontal level or floor within a building with a defined elevation.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "LongName", type: "IfcLabel" },
      { name: "CompositionType", type: "IfcElementCompositionEnum" },
      { name: "Elevation", type: "IfcLengthMeasure" },
    ],
  },
  IFCSPACE: {
    category: "Spatial Structure",
    description: "Bounded 3D area or volume representing a room, zone, or functional space.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "LongName", type: "IfcLabel" },
      { name: "CompositionType", type: "IfcElementCompositionEnum" },
      { name: "InteriorOrExteriorSpace", type: "IfcInternalOrExternalEnum" },
      { name: "ElevationWithFlooring", type: "IfcLengthMeasure" },
    ],
  },

  // ── Architectural & Structural Elements ────────────────────────────────────
  IFCWALL: {
    category: "Building Element",
    description: "Vertical construction bounding or subdividing spaces.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcWallTypeEnum" },
    ],
  },
  IFCWALLSTANDARDCASE: {
    category: "Building Element",
    description: "Wall with constant thickness along its extrusion path (IFC2x3 / IFC4 compatibility).",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcWallTypeEnum" },
    ],
  },
  IFCSLAB: {
    category: "Building Element",
    description: "Planar horizontal or sloped structural component (floor, roof, landing, or base slab).",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcSlabTypeEnum" },
    ],
  },
  IFCDOOR: {
    category: "Building Element",
    description: "Building element providing controlled passage through an opening.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "OverallHeight", type: "IfcPositiveLengthMeasure" },
      { name: "OverallWidth", type: "IfcPositiveLengthMeasure" },
      { name: "PredefinedType", type: "IfcDoorTypeEnum" },
      { name: "OperationType", type: "IfcDoorTypeOperationEnum" },
      { name: "UserDefinedOperationType", type: "IfcLabel" },
    ],
  },
  IFCWINDOW: {
    category: "Building Element",
    description: "Building element for daylighting and ventilation inserted into an opening.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "OverallHeight", type: "IfcPositiveLengthMeasure" },
      { name: "OverallWidth", type: "IfcPositiveLengthMeasure" },
      { name: "PredefinedType", type: "IfcWindowTypeEnum" },
      { name: "PartitioningType", type: "IfcWindowTypePartitioningEnum" },
      { name: "UserDefinedPartitioningType", type: "IfcLabel" },
    ],
  },
  IFCOPENINGELEMENT: {
    category: "Feature Element",
    description: "Void or recess subtracted from a host building element (e.g. wall or slab).",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcOpeningElementTypeEnum" },
    ],
  },
  IFCCOLUMN: {
    category: "Structural Element",
    description: "Vertical structural member carrying axial compression or bending.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcColumnTypeEnum" },
    ],
  },
  IFCBEAM: {
    category: "Structural Element",
    description: "Horizontal or inclined structural member resisting loads primarily by bending.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcBeamTypeEnum" },
    ],
  },
  IFCROOF: {
    category: "Building Element",
    description: "Upper covering element protecting a building from weather.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcRoofTypeEnum" },
    ],
  },
  IFCSTAIR: {
    category: "Building Element",
    description: "Vertical circulation assembly connecting different storey elevations.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcStairTypeEnum" },
    ],
  },
  IFCCURTAINWALL: {
    category: "Building Element",
    description: "Exterior non-loadbearing facade assembly of mullions, transoms, and panels.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcCurtainWallTypeEnum" },
    ],
  },

  // ── MEP / HVAC / Distribution ──────────────────────────────────────────────
  IFCDUCTSEGMENT: {
    category: "MEP / HVAC",
    description: "Linear segment of ductwork conveying air in an HVAC distribution system.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcDuctSegmentTypeEnum" },
    ],
  },
  IFCDUCTFITTING: {
    category: "MEP / HVAC",
    description: "Junction, transition, bend, or terminal fitting in a duct network.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcDuctFittingTypeEnum" },
    ],
  },
  IFCPIPESEGMENT: {
    category: "MEP / Plumbing",
    description: "Linear pipe segment conveying fluid in a piping distribution system.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcPipeSegmentTypeEnum" },
    ],
  },
  IFCPIPEFITTING: {
    category: "MEP / Plumbing",
    description: "Junction, elbow, tee, or reducer connecting pipe segments.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "Tag", type: "IfcIdentifier" },
      { name: "PredefinedType", type: "IfcPipeFittingTypeEnum" },
    ],
  },
  IFCDISTRIBUTIONPORT: {
    category: "MEP / Connectivity",
    description: "Connection interface on a distribution element defining flow direction and system type.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "ObjectPlacement", type: "IfcObjectPlacement" },
      { name: "Representation", type: "IfcProductRepresentation" },
      { name: "FlowDirection", type: "IfcFlowDirectionEnum" },
      { name: "PredefinedType", type: "IfcDistributionPortTypeEnum" },
      { name: "SystemType", type: "IfcDistributionSystemEnum" },
    ],
  },
  IFCDISTRIBUTIONSYSTEM: {
    category: "MEP / System",
    description: "Logical grouping of interconnected distribution elements serving a common function.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "ObjectType", type: "IfcLabel" },
      { name: "LongName", type: "IfcLabel" },
      { name: "PredefinedType", type: "IfcDistributionSystemEnum" },
    ],
  },

  // ── Geometry & Placement ───────────────────────────────────────────────────
  IFCLOCALPLACEMENT: {
    category: "Placement",
    description: "Relative coordinate system placement anchored to an optional parent placement.",
    parameters: [
      { name: "PlacementRelTo", type: "IfcObjectPlacement" },
      { name: "RelativePlacement", type: "IfcAxis2Placement" },
    ],
  },
  IFCAXIS2PLACEMENT3D: {
    category: "Geometry",
    description: "3D coordinate frame defined by origin point, Z-axis direction, and X-reference direction.",
    parameters: [
      { name: "Location", type: "IfcCartesianPoint" },
      { name: "Axis", type: "IfcDirection" },
      { name: "RefDirection", type: "IfcDirection" },
    ],
  },
  IFCAXIS2PLACEMENT2D: {
    category: "Geometry",
    description: "2D coordinate frame defined by origin point and X-reference direction.",
    parameters: [
      { name: "Location", type: "IfcCartesianPoint" },
      { name: "RefDirection", type: "IfcDirection" },
    ],
  },
  IFCCARTESIANPOINT: {
    category: "Geometry",
    description: "2D or 3D Cartesian coordinate point.",
    parameters: [{ name: "Coordinates", type: "LIST [1:3] OF IfcLengthMeasure" }],
  },
  IFCDIRECTION: {
    category: "Geometry",
    description: "Unit or non-unit direction vector in 2D or 3D space.",
    parameters: [{ name: "DirectionRatios", type: "LIST [2:3] OF IfcReal" }],
  },
  IFCPRODUCTDEFINITIONSHAPE: {
    category: "Representation",
    description: "Container linking a product to its geometric shape representations.",
    parameters: [
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "Representations", type: "LIST [1:?] OF IfcRepresentation" },
    ],
  },
  IFCSHAPEREPRESENTATION: {
    category: "Representation",
    description: "Geometric representation of a product within a representation context.",
    parameters: [
      { name: "ContextOfItems", type: "IfcRepresentationContext" },
      { name: "RepresentationIdentifier", type: "IfcLabel" },
      { name: "RepresentationType", type: "IfcLabel" },
      { name: "Items", type: "SET [1:?] OF IfcRepresentationItem" },
    ],
  },
  IFCEXTRUDEDAREASOLID: {
    category: "Geometry / Solid",
    description: "Swept 3D solid formed by extruding a 2D profile along a direction vector by Depth.",
    parameters: [
      { name: "SweptArea", type: "IfcProfileDef" },
      { name: "Position", type: "IfcAxis2Placement3D" },
      { name: "ExtrudedDirection", type: "IfcDirection" },
      { name: "Depth", type: "IfcPositiveLengthMeasure" },
    ],
  },
  IFCRECTANGLEPROFILEDEF: {
    category: "Geometry / Profile",
    description: "Rectangular 2D profile centered at Position with dimensions XDim and YDim.",
    parameters: [
      { name: "ProfileType", type: "IfcProfileTypeEnum" },
      { name: "ProfileName", type: "IfcLabel" },
      { name: "Position", type: "IfcAxis2Placement2D" },
      { name: "XDim", type: "IfcPositiveLengthMeasure" },
      { name: "YDim", type: "IfcPositiveLengthMeasure" },
    ],
  },
  IFCCIRCLEPROFILEDEF: {
    category: "Geometry / Profile",
    description: "Circular 2D profile centered at Position with given Radius.",
    parameters: [
      { name: "ProfileType", type: "IfcProfileTypeEnum" },
      { name: "ProfileName", type: "IfcLabel" },
      { name: "Position", type: "IfcAxis2Placement2D" },
      { name: "Radius", type: "IfcPositiveLengthMeasure" },
    ],
  },
  IFCGEOMETRICREPRESENTATIONCONTEXT: {
    category: "Context",
    description: "Coordinate space dimension, precision, and world coordinate system for geometry.",
    parameters: [
      { name: "ContextIdentifier", type: "IfcLabel" },
      { name: "ContextType", type: "IfcLabel" },
      { name: "CoordinateSpaceDimension", type: "IfcDimensionCount" },
      { name: "Precision", type: "IfcReal" },
      { name: "WorldCoordinateSystem", type: "IfcAxis2Placement" },
      { name: "TrueNorth", type: "IfcDirection" },
    ],
  },

  // ── Properties & Quantities ────────────────────────────────────────────────
  IFCPROPERTYSET: {
    category: "Properties",
    description: "Named container of property definitions attached to IFC objects via IfcRelDefinesByProperties.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "HasProperties", type: "SET [1:?] OF IfcProperty" },
    ],
  },
  IFCPROPERTYSINGLEVALUE: {
    category: "Properties",
    description: "Single named property holding an optional typed nominal value and unit.",
    parameters: [
      { name: "Name", type: "IfcIdentifier" },
      { name: "Description", type: "IfcText" },
      { name: "NominalValue", type: "IfcValue" },
      { name: "Unit", type: "IfcUnit" },
    ],
  },
  IFCELEMENTQUANTITY: {
    category: "Quantities",
    description: "Quantity takeoff set (Qto_*) holding base physical quantities for an element or space.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "MethodOfMeasurement", type: "IfcLabel" },
      { name: "Quantities", type: "SET [1:?] OF IfcPhysicalQuantity" },
    ],
  },
  IFCQUANTITYAREA: {
    category: "Quantities",
    description: "Physical area quantity.",
    parameters: [
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "Unit", type: "IfcNamedUnit" },
      { name: "AreaValue", type: "IfcAreaMeasure" },
      { name: "Formula", type: "IfcLabel" },
    ],
  },
  IFCQUANTITYVOLUME: {
    category: "Quantities",
    description: "Physical volume quantity.",
    parameters: [
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "Unit", type: "IfcNamedUnit" },
      { name: "VolumeValue", type: "IfcVolumeMeasure" },
      { name: "Formula", type: "IfcLabel" },
    ],
  },
  IFCQUANTITYLENGTH: {
    category: "Quantities",
    description: "Physical length quantity.",
    parameters: [
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "Unit", type: "IfcNamedUnit" },
      { name: "LengthValue", type: "IfcLengthMeasure" },
      { name: "Formula", type: "IfcLabel" },
    ],
  },

  // ── Relationships ──────────────────────────────────────────────────────────
  IFCRELAGGREGATES: {
    category: "Relationship",
    description: "Whole/part aggregation linking a parent object to subordinate decomposed objects.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatingObject", type: "IfcObjectDefinition" },
      { name: "RelatedObjects", type: "SET [1:?] OF IfcObjectDefinition" },
    ],
  },
  IFCRELCONTAINEDINSPATIALSTRUCTURE: {
    category: "Relationship",
    description: "Assigns physical building or MEP elements to a spatial structure element (e.g. storey or space).",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatedElements", type: "SET [1:?] OF IfcProduct" },
      { name: "RelatingStructure", type: "IfcSpatialElement" },
    ],
  },
  IFCRELDEFINESBYPROPERTIES: {
    category: "Relationship",
    description: "Associates property sets or element quantities with one or more IFC objects.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatedObjects", type: "SET [1:?] OF IfcObjectDefinition" },
      { name: "RelatingPropertyDefinition", type: "IfcPropertySetDefinitionSelect" },
    ],
  },
  IFCRELVOIDSELEMENT: {
    category: "Relationship",
    description: "Subtracts an opening element from a host building element.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatingBuildingElement", type: "IfcElement" },
      { name: "RelatedOpeningElement", type: "IfcFeatureElementSubtraction" },
    ],
  },
  IFCRELFILLSELEMENT: {
    category: "Relationship",
    description: "Inserts a filling element (e.g. door or window) into an opening element.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatingOpeningElement", type: "IfcOpeningElement" },
      { name: "RelatedBuildingElement", type: "IfcElement" },
    ],
  },
  IFCRELSPACEBOUNDARY: {
    category: "Relationship / Thermal",
    description: "Defines a physical or virtual thermal/geometric boundary between a space and a building element.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatingSpace", type: "IfcSpaceBoundarySelect" },
      { name: "RelatedBuildingElement", type: "IfcElement" },
      { name: "ConnectionGeometry", type: "IfcConnectionGeometry" },
      { name: "PhysicalOrVirtualBoundary", type: "IfcPhysicalOrVirtualEnum" },
      { name: "InternalOrExternalBoundary", type: "IfcInternalOrExternalEnum" },
    ],
  },
  IFCRELCONNECTSPORTS: {
    category: "Relationship / MEP",
    description: "Connects two distribution ports within a building service network.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatingPort", type: "IfcPort" },
      { name: "RelatedPort", type: "IfcPort" },
      { name: "RealizingElement", type: "IfcElement" },
    ],
  },
  IFCRELCONNECTSPORTTOELEMENT: {
    category: "Relationship / MEP",
    description: "Assigns a distribution port to a distribution element.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatingPort", type: "IfcPort" },
      { name: "RelatedElement", type: "IfcDistributionElement" },
    ],
  },
  IFCRELASSIGNSTOGROUP: {
    category: "Relationship",
    description: "Assigns objects or elements to a group or distribution system.",
    parameters: [
      { name: "GlobalId", type: "IfcGloballyUniqueId" },
      { name: "OwnerHistory", type: "IfcOwnerHistory" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "RelatedObjects", type: "SET [1:?] OF IfcObjectDefinition" },
      { name: "RelatedObjectsType", type: "IfcObjectTypeEnum" },
      { name: "RelatingGroup", type: "IfcGroup" },
    ],
  },

  // ── Units, Ownership & Header Metadata ─────────────────────────────────────
  IFCUNITASSIGNMENT: {
    category: "Units",
    description: "Assigns default measurement units to the project.",
    parameters: [{ name: "Units", type: "SET [1:?] OF IfcUnit" }],
  },
  IFCSIUNIT: {
    category: "Units",
    description: "International System (SI) unit specification with optional prefix.",
    parameters: [
      { name: "Dimensions", type: "IfcDimensionalExponents" },
      { name: "UnitType", type: "IfcUnitEnum" },
      { name: "Prefix", type: "IfcSIPrefix" },
      { name: "Name", type: "IfcSIUnitName" },
    ],
  },
  IFCOWNERHISTORY: {
    category: "Metadata",
    description: "Tracks authoring person, organization, application, and modification state.",
    parameters: [
      { name: "OwningUser", type: "IfcPersonAndOrganization" },
      { name: "OwningApplication", type: "IfcApplication" },
      { name: "State", type: "IfcStateEnum" },
      { name: "ChangeAction", type: "IfcChangeActionEnum" },
      { name: "LastModifiedDate", type: "IfcTimeStamp" },
      { name: "LastModifyingUser", type: "IfcPersonAndOrganization" },
      { name: "LastModifyingApplication", type: "IfcApplication" },
      { name: "CreationDate", type: "IfcTimeStamp" },
    ],
  },
  IFCPERSON: {
    category: "Metadata",
    description: "Individual person involved in project authoring.",
    parameters: [
      { name: "Identification", type: "IfcIdentifier" },
      { name: "FamilyName", type: "IfcLabel" },
      { name: "GivenName", type: "IfcLabel" },
      { name: "MiddleNames", type: "LIST [1:?] OF IfcLabel" },
      { name: "PrefixTitles", type: "LIST [1:?] OF IfcLabel" },
      { name: "SuffixTitles", type: "LIST [1:?] OF IfcLabel" },
      { name: "Roles", type: "LIST [1:?] OF IfcActorRole" },
      { name: "Addresses", type: "LIST [1:?] OF IfcAddress" },
    ],
  },
  IFCORGANIZATION: {
    category: "Metadata",
    description: "Organization or firm responsible for authoring.",
    parameters: [
      { name: "Identification", type: "IfcIdentifier" },
      { name: "Name", type: "IfcLabel" },
      { name: "Description", type: "IfcText" },
      { name: "Roles", type: "LIST [1:?] OF IfcActorRole" },
      { name: "Addresses", type: "LIST [1:?] OF IfcAddress" },
    ],
  },
  IFCPERSONANDORGANIZATION: {
    category: "Metadata",
    description: "Links an IfcPerson to an IfcOrganization.",
    parameters: [
      { name: "ThePerson", type: "IfcPerson" },
      { name: "TheOrganization", type: "IfcOrganization" },
      { name: "Roles", type: "LIST [1:?] OF IfcActorRole" },
    ],
  },
  IFCAPPLICATION: {
    category: "Metadata",
    description: "Software application that generated or modified the IFC file.",
    parameters: [
      { name: "ApplicationDeveloper", type: "IfcOrganization" },
      { name: "Version", type: "IfcLabel" },
      { name: "ApplicationFullName", type: "IfcLabel" },
      { name: "ApplicationIdentifier", type: "IfcIdentifier" },
    ],
  },
};

const IFC_PSET_DESCRIPTIONS: Record<string, { description: string; commonProperties: readonly string[] }> = {
  Pset_WallCommon: {
    description: "Standard IFC4 common properties for walls (`IfcWall`, `IfcWallStandardCase`).",
    commonProperties: [
      "Reference",
      "AcousticRating",
      "FireRating",
      "Combustible",
      "ThermalTransmittance",
      "IsExternal",
      "LoadBearing",
      "ExtendToStructure",
    ],
  },
  Pset_SlabCommon: {
    description: "Standard IFC4 common properties for slabs (`IfcSlab`).",
    commonProperties: [
      "Reference",
      "AcousticRating",
      "FireRating",
      "ThermalTransmittance",
      "IsExternal",
      "LoadBearing",
      "Compartmentation",
    ],
  },
  Pset_DoorCommon: {
    description: "Standard IFC4 common properties for doors (`IfcDoor`).",
    commonProperties: [
      "Reference",
      "FireRating",
      "AcousticRating",
      "SecurityRating",
      "IsExternal",
      "Infiltration",
      "ThermalTransmittance",
      "FireExit",
    ],
  },
  Pset_WindowCommon: {
    description: "Standard IFC4 common properties for windows (`IfcWindow`).",
    commonProperties: [
      "Reference",
      "FireRating",
      "AcousticRating",
      "IsExternal",
      "Infiltration",
      "ThermalTransmittance",
      "GlazingAreaFraction",
    ],
  },
  Pset_SpaceThermalRequirements: {
    description: "Standard IFC4 thermal and HVAC design requirements for `IfcSpace`.",
    commonProperties: [
      "SpaceTemperatureMax",
      "SpaceTemperatureMin",
      "SpaceHumidityMax",
      "SpaceHumidityMin",
      "AirConditioning",
      "NaturalVentilation",
    ],
  },
  Pset_SpaceCommon: {
    description: "Standard IFC4 common properties for `IfcSpace`.",
    commonProperties: [
      "Reference",
      "IsExternal",
      "GrossPlannedArea",
      "NetPlannedArea",
      "PubliclyAccessible",
      "HandicapAccessible",
    ],
  },
  Qto_SpaceBaseQuantities: {
    description: "Standard IFC4 base quantity takeoff definitions for `IfcSpace`.",
    commonProperties: [
      "Height",
      "FinishCeilingHeight",
      "GrossPerimeter",
      "GrossFloorArea",
      "NetFloorArea",
      "GrossVolume",
      "NetVolume",
    ],
  },
  Qto_WallBaseQuantities: {
    description: "Standard IFC4 base quantity takeoff definitions for `IfcWall`.",
    commonProperties: [
      "Length",
      "Width",
      "Height",
      "GrossFootprintArea",
      "NetFootprintArea",
      "GrossSideArea",
      "NetSideArea",
      "GrossVolume",
      "NetVolume",
    ],
  },
};

const IFC_ENUM_VALUES: ReadonlyArray<{ literal: string; detail: string }> = [
  { literal: ".STANDARD.", detail: "Predefined wall/element type: standard construction" },
  { literal: ".NOTDEFINED.", detail: "Unspecified predefined or boundary type" },
  { literal: ".USERDEFINED.", detail: "User-defined type specified via ObjectType" },
  { literal: ".ELEMENT.", detail: "Spatial element composition: elementary unit" },
  { literal: ".PARTIAL.", detail: "Spatial element composition: partial unit" },
  { literal: ".COMPLEX.", detail: "Spatial element composition: complex aggregate" },
  { literal: ".INTERNAL.", detail: "Space or boundary faces interior conditioned zone" },
  { literal: ".EXTERNAL.", detail: "Space or boundary faces exterior environment" },
  { literal: ".EXTERNAL_EARTH.", detail: "Boundary in contact with ground/soil" },
  { literal: ".PHYSICAL.", detail: "Physical construction boundary in IfcRelSpaceBoundary" },
  { literal: ".VIRTUAL.", detail: "Virtual zoning boundary in IfcRelSpaceBoundary" },
  { literal: ".FLOOR.", detail: "IfcSlabPredefinedType: floor slab" },
  { literal: ".ROOF.", detail: "IfcSlabPredefinedType: roof slab" },
  { literal: ".BASESLAB.", detail: "IfcSlabPredefinedType: foundation base slab" },
  { literal: ".DOOR.", detail: "IfcDoorPredefinedType: standard door" },
  { literal: ".WINDOW.", detail: "IfcWindowPredefinedType: standard window" },
  { literal: ".SINGLE_SWING_LEFT.", detail: "IfcDoorTypeOperationEnum: single swing left" },
  { literal: ".SINGLE_SWING_RIGHT.", detail: "IfcDoorTypeOperationEnum: single swing right" },
  { literal: ".SINGLE_PANEL.", detail: "IfcWindowTypePartitioningEnum: single panel" },
  { literal: ".RIGIDSEGMENT.", detail: "IfcDuctSegmentTypeEnum: rigid duct segment" },
  { literal: ".SOURCE.", detail: "IfcFlowDirectionEnum: flow originates from port" },
  { literal: ".SINK.", detail: "IfcFlowDirectionEnum: flow enters port" },
  { literal: ".SOURCEANDSINK.", detail: "IfcFlowDirectionEnum: bidirectional port" },
  { literal: ".AIRCONDITIONING.", detail: "IfcDistributionSystemEnum: HVAC air conditioning" },
  { literal: ".HEATING.", detail: "IfcDistributionSystemEnum: heating system" },
  { literal: ".COOLING.", detail: "IfcDistributionSystemEnum: cooling system" },
  { literal: ".VENTILATION.", detail: "IfcDistributionSystemEnum: ventilation system" },
  { literal: ".AREA.", detail: "IfcProfileTypeEnum: closed area profile" },
  { literal: ".CURVE.", detail: "IfcProfileTypeEnum: open curve profile" },
  { literal: ".METRE.", detail: "IfcSIUnitName: meter" },
  { literal: ".SQUARE_METRE.", detail: "IfcSIUnitName: square meter" },
  { literal: ".CUBIC_METRE.", detail: "IfcSIUnitName: cubic meter" },
  { literal: ".RADIAN.", detail: "IfcSIUnitName: radian" },
  { literal: ".ADDED.", detail: "IfcChangeActionEnum: added" },
  { literal: ".T.", detail: "EXPRESS boolean TRUE" },
  { literal: ".F.", detail: "EXPRESS boolean FALSE" },
  { literal: ".U.", detail: "EXPRESS logical UNKNOWN" },
];

// ── Line & Offset Helpers ────────────────────────────────────────────────────

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosWithStarts(lineStarts: readonly number[], textLength: number, offset: number): IfcLspPosition {
  const clamped = Math.max(0, Math.min(textLength, offset));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid]!;
    if (start <= clamped) {
      if (mid + 1 >= lineStarts.length || lineStarts[mid + 1]! > clamped) {
        return { line: mid, character: clamped - start };
      }
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { line: 0, character: clamped };
}

function isWsCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isUpperAsciiOrDigitOrUnderscore(code: number): boolean {
  return (code >= 65 && code <= 90) || isDigitCode(code) || code === 95;
}

function isWordCharCode(code: number): boolean {
  return isUpperAsciiOrDigitOrUnderscore(code) || (code >= 97 && code <= 122);
}

// ── Self-Contained SPF Scanner ───────────────────────────────────────────────

export function splitIfcArgs(rawArgs: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i]!;
    if (ch === "'") {
      if (inString && rawArgs[i + 1] === "'") {
        i++;
        continue;
      }
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      args.push(rawArgs.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = rawArgs.slice(start).trim();
  if (tail.length > 0 || args.length > 0) {
    args.push(tail);
  }
  return args;
}

export function unquoteIfcString(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return "";
}

function skipWsAndBlockComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isWsCode(code)) {
      i++;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close !== -1 ? close + 2 : text.length;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Lightweight linear-time SPF entity scanner (zero backtracking, string/comment-aware).
 */
export function scanIfcEntities(text: string): IfcScannedEntity[] {
  const entities: IfcScannedEntity[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close !== -1 ? close + 2 : text.length;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch !== "#") {
      i++;
      continue;
    }

    const prevNonWs = i > 0 ? text.charCodeAt(i - 1) : 10;
    if (i > 0 && !isWsCode(prevNonWs) && prevNonWs !== 59) {
      // Only treat top-level `#id = ...` declarations, skip `#id` inside arguments
      i++;
      while (i < text.length && isDigitCode(text.charCodeAt(i))) i++;
      continue;
    }

    const idStart = i;
    let p = i + 1;
    while (p < text.length && isDigitCode(text.charCodeAt(p))) p++;
    if (p === i + 1) {
      i = p;
      continue;
    }
    const idEnd = p;
    const rawId = text.slice(idStart, idEnd);
    const numericId = Number.parseInt(rawId.slice(1), 10);

    p = skipWsAndBlockComments(text, p);
    if (text[p] !== "=") {
      i = p;
      continue;
    }
    p = skipWsAndBlockComments(text, p + 1);

    let type = "COMPLEX_ENTITY";
    let typeStartOffset = p;
    let typeEndOffset = p;
    let argsStartOffset = p;

    if (text[p] === "(") {
      // Complex entity instance
      argsStartOffset = p + 1;
    } else {
      typeStartOffset = p;
      while (p < text.length && isUpperAsciiOrDigitOrUnderscore(text.charCodeAt(p))) p++;
      if (p === typeStartOffset) {
        i = p + 1;
        continue;
      }
      typeEndOffset = p;
      type = text.slice(typeStartOffset, typeEndOffset).toUpperCase();
      p = skipWsAndBlockComments(text, p);
      if (text[p] !== "(") {
        i = p;
        continue;
      }
      argsStartOffset = p + 1;
    }

    // Scan balanced parentheses to matching `;`
    let depth = 1;
    let q = argsStartOffset;
    let inStr = false;
    while (q < text.length && depth > 0) {
      const c = text[q]!;
      if (c === "'") {
        if (inStr && text[q + 1] === "'") {
          q += 2;
          continue;
        }
        inStr = !inStr;
      } else if (!inStr) {
        if (c === "/" && text[q + 1] === "*") {
          const close = text.indexOf("*/", q + 2);
          q = close !== -1 ? close + 2 : text.length;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
      }
      q++;
    }

    const argsEndOffset = depth === 0 ? q - 1 : q;
    const semiIdx = skipWsAndBlockComments(text, q);
    const endOffset = text[semiIdx] === ";" ? semiIdx + 1 : q;
    const argsRaw = text.slice(argsStartOffset, argsEndOffset);

    entities.push({
      id: rawId,
      numericId,
      type,
      argsRaw,
      args: splitIfcArgs(argsRaw),
      startOffset: idStart,
      endOffset,
      idEndOffset: idEnd,
      typeStartOffset,
      typeEndOffset,
      argsStartOffset,
    });

    i = endOffset;
  }

  return entities;
}

interface EntityRefSpan {
  id: string;
  startOffset: number;
  endOffset: number;
}

function collectEntityRefSpans(text: string, startOffset: number, endOffset: number): EntityRefSpan[] {
  const spans: EntityRefSpan[] = [];
  let i = startOffset;
  let inStr = false;
  while (i < endOffset) {
    const ch = text[i]!;
    if (ch === "'") {
      if (inStr && text[i + 1] === "'") {
        i += 2;
        continue;
      }
      inStr = !inStr;
      i++;
      continue;
    }
    if (!inStr && ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close !== -1 && close + 2 <= endOffset ? close + 2 : endOffset;
      continue;
    }
    if (!inStr && ch === "#") {
      let j = i + 1;
      while (j < endOffset && isDigitCode(text.charCodeAt(j))) j++;
      if (j > i + 1) {
        spans.push({ id: text.slice(i, j), startOffset: i, endOffset: j });
        i = j;
        continue;
      }
    }
    i++;
  }
  return spans;
}

function extractEntityIdAtOffset(text: string, offset: number): { id: string; start: number; end: number } | null {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let probe = clamped;
  if (probe === text.length || (!isDigitCode(text.charCodeAt(probe)) && text[probe] !== "#")) {
    if (probe > 0 && (isDigitCode(text.charCodeAt(probe - 1)) || text[probe - 1] === "#")) {
      probe--;
    }
  }
  let start = probe;
  while (start > 0 && isDigitCode(text.charCodeAt(start - 1))) start--;
  if (start > 0 && text[start - 1] === "#") start--;
  else if (text[start] !== "#") return null;

  let end = start + 1;
  while (end < text.length && isDigitCode(text.charCodeAt(end))) end++;
  if (end <= start + 1) return null;
  return { id: text.slice(start, end), start, end };
}

function extractStringAtOffset(text: string, offset: number): { value: string; start: number; end: number } | null {
  let i = 0;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close !== -1 ? close + 2 : text.length;
      continue;
    }
    if (text[i] === "'") {
      const strStart = i;
      i++;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      const strEnd = i;
      if (offset >= strStart && offset <= strEnd) {
        return {
          value: unquoteIfcString(text.slice(strStart, strEnd)),
          start: strStart,
          end: strEnd,
        };
      }
      if (strStart > offset) break;
      continue;
    }
    i++;
  }
  return null;
}

function extractUpperTokenAtOffset(text: string, offset: number): { token: string; start: number; end: number } | null {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let start = clamped;
  while (start > 0 && isUpperAsciiOrDigitOrUnderscore(text.charCodeAt(start - 1))) start--;
  let end = clamped;
  while (end < text.length && isUpperAsciiOrDigitOrUnderscore(text.charCodeAt(end))) end++;
  if (end <= start) return null;
  const token = text.slice(start, end);
  if (token.charCodeAt(0) < 65 || token.charCodeAt(0) > 90) return null;
  return { token, start, end };
}

// ── Definition & References ──────────────────────────────────────────────────

/**
 * Resolves go-to-definition for an IFC `#id` reference or declaration at `offset`.
 */
export function getIfcDefinition(text: string, offset: number, uri = ""): IfcLspLocation | null {
  const token = extractEntityIdAtOffset(text, offset);
  if (!token) return null;

  const entities = scanIfcEntities(text);
  const target = entities.find((e) => e.id === token.id);
  if (!target) return null;

  const lineStarts = buildLineStarts(text);
  return {
    uri,
    range: {
      start: offsetToPosWithStarts(lineStarts, text.length, target.startOffset),
      end: offsetToPosWithStarts(lineStarts, text.length, target.idEndOffset),
    },
  };
}

/**
 * Finds the declaration and all `#id` references to the IFC entity at `offset`.
 */
export function getIfcReferences(text: string, offset: number, uri = ""): IfcLspLocation[] {
  const entities = scanIfcEntities(text);
  const token = extractEntityIdAtOffset(text, offset);
  const enclosing = entities.find((e) => offset >= e.startOffset && offset <= e.endOffset);
  const targetId = token?.id ?? enclosing?.id;
  if (!targetId) return [];

  const lineStarts = buildLineStarts(text);
  const locations: IfcLspLocation[] = [];
  const seen = new Set<string>();

  const pushSpan = (startOffset: number, endOffset: number) => {
    const start = offsetToPosWithStarts(lineStarts, text.length, startOffset);
    const end = offsetToPosWithStarts(lineStarts, text.length, endOffset);
    const key = `${start.line}:${start.character}:${end.line}:${end.character}`;
    if (seen.has(key)) return;
    seen.add(key);
    locations.push({ uri, range: { start, end } });
  };

  const decl = entities.find((e) => e.id === targetId);
  if (decl) {
    pushSpan(decl.startOffset, decl.idEndOffset);
  }

  for (const ent of entities) {
    const refs = collectEntityRefSpans(text, ent.argsStartOffset, ent.endOffset);
    for (const ref of refs) {
      if (ref.id === targetId) {
        pushSpan(ref.startOffset, ref.endOffset);
      }
    }
  }

  return locations;
}

// ── Hover ────────────────────────────────────────────────────────────────────

function buildPropertySetHoverMarkdown(psetName: string, entities: readonly IfcScannedEntity[]): string | null {
  const byId = new Map<string, IfcScannedEntity>(entities.map((e) => [e.id, e]));
  const matchingPsets = entities.filter(
    (e) =>
      (e.type === "IFCPROPERTYSET" && unquoteIfcString(e.args[2]) === psetName) ||
      (e.type === "IFCELEMENTQUANTITY" && unquoteIfcString(e.args[2]) === psetName),
  );
  const stdDoc = IFC_PSET_DESCRIPTIONS[psetName];
  if (matchingPsets.length === 0 && !stdDoc) return null;

  const lines: string[] = [`**${psetName}**`];
  if (stdDoc) {
    lines.push("", stdDoc.description);
  }

  for (const pset of matchingPsets) {
    const isQto = pset.type === "IFCELEMENTQUANTITY";
    const memberRefs = (isQto ? pset.args[5] : pset.args[4]) ?? "";
    const refs = memberRefs.match(/#\d+/g) ?? [];
    const ownerLabels: string[] = [];
    for (const rel of entities) {
      if (rel.type === "IFCRELDEFINESBYPROPERTIES" && rel.args[5]?.trim() === pset.id) {
        const objRefs = rel.args[4]?.match(/#\d+/g) ?? [];
        for (const objId of objRefs) {
          const obj = byId.get(objId);
          const objName = obj ? unquoteIfcString(obj.args[2]) : "";
          ownerLabels.push(obj ? `${objId} (${obj.type}${objName ? ` '${objName}'` : ""})` : objId);
        }
      }
    }

    lines.push(
      "",
      `- **Instance:** \`${pset.id}\` (\`${pset.type}\`)${ownerLabels.length ? ` → ${ownerLabels.join(", ")}` : ""}`,
    );

    const schema = IFC_ENTITY_SCHEMA[pset.type];
    if (schema) {
      lines.push(
        "- **Positional Parameters:** " +
          schema.parameters.map((p, idx) => `\`${idx + 1}. ${p.name}: ${p.type}\``).join(", "),
      );
    }

    for (const r of refs) {
      const propEnt = byId.get(r);
      if (!propEnt) continue;
      const propName = unquoteIfcString(propEnt.args[0]) || propEnt.id;
      const rawVal = propEnt.type === "IFCPROPERTYSINGLEVALUE" ? propEnt.args[2] : propEnt.args[3];
      lines.push(`  - \`${propName}\` = \`${rawVal ?? "$"}\``);
    }
  }

  if (stdDoc && matchingPsets.length === 0) {
    lines.push("", "**Standard Properties:**", ...stdDoc.commonProperties.map((p) => `- \`${p}\``));
  }

  return lines.join("\n");
}

function formatEntityHoverMarkdown(ent: IfcScannedEntity, text: string): string {
  const schema = IFC_ENTITY_SCHEMA[ent.type];
  const rawSnippet = text.slice(ent.startOffset, ent.endOffset).trim();
  const lines: string[] = [`**${ent.id} = ${ent.type}**`];

  if (schema) {
    lines.push(`*${schema.category}* — ${schema.description}`, "", "**Positional Attributes:**");
    for (let idx = 0; idx < schema.parameters.length; idx++) {
      const p = schema.parameters[idx]!;
      const argVal = ent.args[idx] ?? "$";
      lines.push(`${idx + 1}. \`${p.name}\` (\`${p.type}\`) = \`${argVal}\``);
    }
  } else {
    lines.push("", `Arguments (${ent.args.length}): ${ent.args.map((a, i) => `${i + 1}: \`${a}\``).join(", ")}`);
  }

  lines.push("", "```ifc", rawSnippet, "```");
  return lines.join("\n");
}

/**
 * Provides Markdown hover information for IFC `#id` entities, entity type keywords,
 * `Pset_*` / `Qto_*` property sets, and enumeration literals.
 */
export function getIfcHover(offset: number, text: string, _uri?: string) {
  const lineStarts = buildLineStarts(text);

  // 1. Check string literal at offset (e.g., 'Pset_WallCommon', 'Qto_SpaceBaseQuantities')
  const strTok = extractStringAtOffset(text, offset);
  if (strTok && (strTok.value.startsWith("Pset_") || strTok.value.startsWith("Qto_"))) {
    const entities = scanIfcEntities(text);
    const md = buildPropertySetHoverMarkdown(strTok.value, entities);
    if (md) {
      return {
        contents: { kind: "markdown" as const, value: md },
        range: {
          start: offsetToPosWithStarts(lineStarts, text.length, strTok.start),
          end: offsetToPosWithStarts(lineStarts, text.length, strTok.end),
        },
      };
    }
  }

  // 2. Check `#id` entity token
  const idTok = extractEntityIdAtOffset(text, offset);
  if (idTok) {
    const entities = scanIfcEntities(text);
    const entity = entities.find((e) => e.id === idTok.id);
    if (!entity) return null;
    return {
      contents: {
        kind: "markdown" as const,
        value: formatEntityHoverMarkdown(entity, text),
      },
      range: {
        start: offsetToPosWithStarts(lineStarts, text.length, idTok.start),
        end: offsetToPosWithStarts(lineStarts, text.length, idTok.end),
      },
    };
  }

  // 3. Check uppercase IFC entity keyword
  const upperTok = extractUpperTokenAtOffset(text, offset);
  if (upperTok) {
    const schema = IFC_ENTITY_SCHEMA[upperTok.token];
    if (schema) {
      const value = [
        `**${upperTok.token}** *(${schema.category})*`,
        "",
        schema.description,
        "",
        "**Positional Parameters:**",
        ...schema.parameters.map((p, idx) => `${idx + 1}. \`${p.name}\` — \`${p.type}\``),
      ].join("\n");
      return {
        contents: { kind: "markdown" as const, value },
        range: {
          start: offsetToPosWithStarts(lineStarts, text.length, upperTok.start),
          end: offsetToPosWithStarts(lineStarts, text.length, upperTok.end),
        },
      };
    }

    // Check enum literal `.ENUM.`
    if (upperTok.start > 0 && text[upperTok.start - 1] === "." && text[upperTok.end] === ".") {
      const lit = `.${upperTok.token}.`;
      const known = IFC_ENUM_VALUES.find((e) => e.literal === lit);
      return {
        contents: {
          kind: "markdown" as const,
          value: `**${lit}**\n\n${known ? known.detail : "IFC EXPRESS enumeration literal."}`,
        },
        range: {
          start: offsetToPosWithStarts(lineStarts, text.length, upperTok.start - 1),
          end: offsetToPosWithStarts(lineStarts, text.length, upperTok.end + 1),
        },
      };
    }
  }

  return null;
}

// ── Signature Help ───────────────────────────────────────────────────────────

function findEnclosingIfcCall(textBefore: string): { entityName: string; argsStr: string } | undefined {
  let depth = 0;
  let inStr = false;
  for (let i = textBefore.length - 1; i >= 0; i--) {
    const ch = textBefore[i]!;
    if (ch === "'") {
      if (i > 0 && textBefore[i - 1] === "'") {
        i--;
        continue;
      }
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === ")") {
      depth++;
    } else if (ch === "(") {
      if (depth > 0) {
        depth--;
        continue;
      }
      let nameEnd = i;
      while (nameEnd > 0 && isWsCode(textBefore.charCodeAt(nameEnd - 1))) nameEnd--;
      let nameStart = nameEnd;
      while (nameStart > 0 && isUpperAsciiOrDigitOrUnderscore(textBefore.charCodeAt(nameStart - 1))) nameStart--;
      if (nameStart < nameEnd) {
        const c0 = textBefore.charCodeAt(nameStart);
        if (c0 >= 65 && c0 <= 90) {
          return {
            entityName: textBefore.slice(nameStart, nameEnd),
            argsStr: textBefore.slice(i + 1),
          };
        }
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * Provides parameter signature help inside IFC entity constructor calls.
 */
export function getIfcSignatureHelp(
  doc: { getText: () => string; offsetAt: (pos: IfcLspPosition) => number },
  position: IfcLspPosition,
) {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const searchStart = Math.max(0, offset - 4000);
  const call = findEnclosingIfcCall(text.slice(searchStart, offset));
  if (!call) return null;

  const schema = IFC_ENTITY_SCHEMA[call.entityName];
  if (!schema) return null;

  let activeParameter = 0;
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < call.argsStr.length; i++) {
    const ch = call.argsStr[i]!;
    if (ch === "'") {
      if (inStr && call.argsStr[i + 1] === "'") {
        i++;
        continue;
      }
      inStr = !inStr;
    } else if (!inStr) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (depth === 0 && ch === ",") activeParameter++;
    }
  }

  return {
    signatures: [
      {
        label: `${call.entityName}(${schema.parameters.map((p) => p.name).join(", ")})`,
        documentation: schema.description,
        parameters: schema.parameters.map((p) => ({
          label: p.name,
          documentation: `Type: ${p.type}`,
        })),
      },
    ],
    activeSignature: 0,
    activeParameter,
  };
}

// ── Completions ──────────────────────────────────────────────────────────────

export interface IfcCompletionItem {
  label: string;
  kind: number;
  detail?: string;
  documentation?: string | { kind: "markdown"; value: string };
  insertText?: string;
  insertTextFormat?: 1 | 2;
  filterText?: string;
  sortText?: string;
}

const IFC_SECTION_COMPLETIONS: IfcCompletionItem[] = [
  {
    label: "ISO-10303-21;",
    kind: 14,
    detail: "STEP Part 21 / IFC exchange file opening header tag",
    insertText: "ISO-10303-21;",
    insertTextFormat: 1,
    sortText: "0_ISO-10303-21",
  },
  {
    label: "HEADER;",
    kind: 14,
    detail: "IFC Part 21 HEADER section (IFC4)",
    insertText:
      "HEADER;\nFILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');\nFILE_NAME('${1:model.ifc}','${2:2026-01-01T00:00:00}',('${3:Architect}'),('${4:Org}'),'IfcEngine 4.0','ModelScript','');\nFILE_SCHEMA(('IFC4'));\nENDSEC;",
    insertTextFormat: 2,
    sortText: "0_HEADER",
  },
  {
    label: "DATA;",
    kind: 14,
    detail: "IFC DATA section",
    insertText: "DATA;\n$0\nENDSEC;",
    insertTextFormat: 2,
    sortText: "0_DATA",
  },
  {
    label: "ENDSEC;",
    kind: 14,
    detail: "Closes current HEADER or DATA section",
    insertText: "ENDSEC;",
    insertTextFormat: 1,
    sortText: "0_ENDSEC",
  },
  {
    label: "END-ISO-10303-21;",
    kind: 14,
    detail: "IFC exchange file closing tag",
    insertText: "END-ISO-10303-21;",
    insertTextFormat: 1,
    sortText: "0_END-ISO-10303-21",
  },
];

function buildIfcSchemaSnippet(name: string, params: readonly IfcSchemaParam[]): string {
  const placeholders = params.map((p, idx) => {
    const tab = idx + 1;
    if (p.type === "IfcGloballyUniqueId") return `'$\{${tab}:0YvctVUKr0kugbFTf53O9A}'`;
    if (p.type === "IfcLabel" || p.type === "IfcText" || p.type === "IfcIdentifier") return `'$\{${tab}:${p.name}}'`;
    if (p.type.endsWith("Enum")) return `$\{${tab}:.NOTDEFINED.}`;
    if (p.type.includes("Measure") || p.type === "IfcReal" || p.type === "IfcDimensionCount") return `$\{${tab}:0.0}`;
    if (p.type.startsWith("SET") || p.type.startsWith("LIST")) return `($\{${tab}:})`;
    return `$\{${tab}:$}`;
  });
  return `${name}(${placeholders.join(", ")})`;
}

/**
 * Provides LSP completion items for IFC documents:
 * - `#id` entity references from the active document
 * - `.ENUM.` enumeration literals (`.STANDARD.`, `.AIRCONDITIONING.`, etc.)
 * - IFC4/4X3 entity constructors (`IFCWALL`, `IFCSLAB`, etc.) and section keywords
 * - Standard `Pset_*` / `Qto_*` names
 */
export function getIfcCompletions(text: string, offset: number): IfcCompletionItem[] {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let start = clamped;
  while (start > 0) {
    const code = text.charCodeAt(start - 1);
    const ch = text[start - 1]!;
    if (isWordCharCode(code) || ch === "#" || ch === "-" || ch === ".") {
      start--;
    } else {
      break;
    }
  }
  const prefix = text.slice(start, clamped);

  // 1. `#id` reference completions
  if (prefix.startsWith("#")) {
    const entities = scanIfcEntities(text);
    const items: IfcCompletionItem[] = [];
    const seen = new Set<string>();
    for (const ent of entities) {
      if (seen.has(ent.id)) continue;
      seen.add(ent.id);
      if (prefix.length > 1 && !ent.id.startsWith(prefix)) continue;
      const compactArgs = ent.argsRaw.replace(/\s+/g, " ").trim();
      const preview = compactArgs.length > 48 ? `${compactArgs.slice(0, 45)}...` : compactArgs;
      items.push({
        label: ent.id,
        kind: 18, // Reference
        detail: `${ent.type}(${preview})`,
        documentation: {
          kind: "markdown",
          value: ["```ifc", text.slice(ent.startOffset, ent.endOffset).trim(), "```"].join("\n"),
        },
        insertText: ent.id,
        insertTextFormat: 1,
        filterText: ent.id,
        sortText: String(ent.numericId).padStart(8, "0"),
      });
    }
    items.sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
    return items;
  }

  // 2. Enumeration completions when prefix starts with `.`
  if (prefix.startsWith(".")) {
    const upperPrefix = prefix.toUpperCase();
    return IFC_ENUM_VALUES.filter((e) => e.literal.includes(upperPrefix)).map((e) => ({
      label: e.literal,
      kind: 20, // EnumMember
      detail: e.detail,
      insertText: e.literal,
      insertTextFormat: 1,
      filterText: e.literal,
      sortText: e.literal.startsWith(upperPrefix) ? `0_${e.literal}` : `1_${e.literal}`,
    }));
  }

  // 3. Section keywords, IFC entity classes, and Pset_* templates
  const upperPrefix = prefix.toUpperCase();
  const items: IfcCompletionItem[] = [];

  for (const kw of IFC_SECTION_COMPLETIONS) {
    if (!upperPrefix || kw.label.toUpperCase().includes(upperPrefix)) {
      const starts = upperPrefix && kw.label.toUpperCase().startsWith(upperPrefix);
      items.push({ ...kw, sortText: `${starts ? "0" : "2"}_${kw.label}` });
    }
  }

  for (const [entityName, schema] of Object.entries(IFC_ENTITY_SCHEMA)) {
    if (upperPrefix && !entityName.includes(upperPrefix)) continue;
    const starts = !upperPrefix || entityName.startsWith(upperPrefix);
    items.push({
      label: entityName,
      kind: 7, // Class
      detail: `${entityName}(${schema.parameters.map((p) => p.name).join(", ")})`,
      documentation: {
        kind: "markdown",
        value: [
          `**${entityName}** *(${schema.category})*`,
          "",
          schema.description,
          "",
          "**Parameters:**",
          ...schema.parameters.map((p, idx) => `${idx + 1}. \`${p.name}\` — \`${p.type}\``),
        ].join("\n"),
      },
      insertText: buildIfcSchemaSnippet(entityName, schema.parameters),
      insertTextFormat: 2,
      filterText: entityName,
      sortText: `${starts ? "1" : "3"}_${entityName}`,
    });
  }

  for (const [psetName, psetDoc] of Object.entries(IFC_PSET_DESCRIPTIONS)) {
    if (upperPrefix && !psetName.toUpperCase().includes(upperPrefix)) continue;
    items.push({
      label: psetName,
      kind: 10, // Property
      detail: psetDoc.description,
      insertText: psetName,
      insertTextFormat: 1,
      filterText: psetName,
      sortText: `4_${psetName}`,
    });
  }

  items.sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
  return items;
}

// ── Document Symbols ─────────────────────────────────────────────────────────

export interface IfcDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: IfcLspRange;
  selectionRange: IfcLspRange;
  children?: IfcDocumentSymbol[];
}

function buildEntitySymbol(
  ent: IfcScannedEntity,
  lineStarts: readonly number[],
  textLength: number,
  children: IfcDocumentSymbol[] = [],
): IfcDocumentSymbol {
  const nameArg =
    ent.type === "IFCPROPERTYSINGLEVALUE" || ent.type.startsWith("IFCQUANTITY")
      ? unquoteIfcString(ent.args[0])
      : unquoteIfcString(ent.args[2]);
  const label = nameArg ? `${ent.id} ${nameArg}` : ent.id;
  const kind =
    ent.type === "IFCPROJECT" ||
    ent.type === "IFCSITE" ||
    ent.type === "IFCBUILDING" ||
    ent.type === "IFCBUILDINGSTOREY"
      ? 3 // Namespace
      : ent.type === "IFCSPACE"
        ? 2 // Module
        : ent.type === "IFCPROPERTYSET" || ent.type === "IFCELEMENTQUANTITY"
          ? 7 // Property
          : 5; // Class

  return {
    name: label,
    detail: ent.type,
    kind,
    range: {
      start: offsetToPosWithStarts(lineStarts, textLength, ent.startOffset),
      end: offsetToPosWithStarts(lineStarts, textLength, ent.endOffset),
    },
    selectionRange: {
      start: offsetToPosWithStarts(lineStarts, textLength, ent.startOffset),
      end: offsetToPosWithStarts(lineStarts, textLength, ent.typeEndOffset),
    },
    ...(children.length > 0 ? { children } : {}),
  };
}

/**
 * Builds a hierarchical LSP `DocumentSymbol[]` outline grouped by the IFC spatial
 * tree (`IfcProject` -> `IfcSite` -> `IfcBuilding` -> `IfcBuildingStorey` -> `IfcSpace` / Elements),
 * plus Property Sets and MEP Systems.
 */
export function getIfcDocumentSymbols(text: string, _uri?: string): IfcDocumentSymbol[] {
  const entities = scanIfcEntities(text);
  if (entities.length === 0) return [];

  const lineStarts = buildLineStarts(text);
  const byId = new Map<string, IfcScannedEntity>(entities.map((e) => [e.id, e]));
  const aggregatedChildren = new Map<string, string[]>();
  const containedChildren = new Map<string, string[]>();
  const placedInHierarchy = new Set<string>();

  for (const ent of entities) {
    if (ent.type === "IFCRELAGGREGATES") {
      const parentId = ent.args[4]?.trim();
      const childIds = ent.args[5]?.match(/#\d+/g) ?? [];
      if (parentId && byId.has(parentId)) {
        const list = aggregatedChildren.get(parentId) ?? [];
        for (const cid of childIds) {
          if (byId.has(cid)) {
            list.push(cid);
            placedInHierarchy.add(cid);
          }
        }
        aggregatedChildren.set(parentId, list);
      }
    } else if (ent.type === "IFCRELCONTAINEDINSPATIALSTRUCTURE") {
      const parentId = ent.args[5]?.trim();
      const elemIds = ent.args[4]?.match(/#\d+/g) ?? [];
      if (parentId && byId.has(parentId)) {
        const list = containedChildren.get(parentId) ?? [];
        for (const eid of elemIds) {
          if (byId.has(eid)) {
            list.push(eid);
            placedInHierarchy.add(eid);
          }
        }
        containedChildren.set(parentId, list);
      }
    }
  }

  const visited = new Set<string>();
  const buildTree = (entId: string): IfcDocumentSymbol | null => {
    if (visited.has(entId)) return null;
    visited.add(entId);
    const ent = byId.get(entId);
    if (!ent) return null;

    const kids: IfcDocumentSymbol[] = [];
    for (const cid of aggregatedChildren.get(entId) ?? []) {
      const sym = buildTree(cid);
      if (sym) kids.push(sym);
    }
    for (const eid of containedChildren.get(entId) ?? []) {
      const sym = buildTree(eid);
      if (sym) kids.push(sym);
    }
    return buildEntitySymbol(ent, lineStarts, text.length, kids);
  };

  const symbols: IfcDocumentSymbol[] = [];
  const projects = entities.filter((e) => e.type === "IFCPROJECT");
  for (const proj of projects) {
    const sym = buildTree(proj.id);
    if (sym) symbols.push(sym);
  }

  // Group Property Sets & Quantity Sets
  const psets = entities.filter((e) => e.type === "IFCPROPERTYSET" || e.type === "IFCELEMENTQUANTITY");
  if (psets.length > 0) {
    const first = psets[0]!;
    const last = psets[psets.length - 1]!;
    symbols.push({
      name: "Property & Quantity Sets",
      detail: `${psets.length} sets`,
      kind: 2,
      range: {
        start: offsetToPosWithStarts(lineStarts, text.length, first.startOffset),
        end: offsetToPosWithStarts(lineStarts, text.length, last.endOffset),
      },
      selectionRange: {
        start: offsetToPosWithStarts(lineStarts, text.length, first.startOffset),
        end: offsetToPosWithStarts(lineStarts, text.length, first.idEndOffset),
      },
      children: psets.map((p) => {
        visited.add(p.id);
        return buildEntitySymbol(p, lineStarts, text.length);
      }),
    });
  }

  // Group MEP Distribution Systems
  const systems = entities.filter((e) => e.type === "IFCDISTRIBUTIONSYSTEM");
  for (const sys of systems) {
    if (!visited.has(sys.id)) {
      visited.add(sys.id);
      symbols.push(buildEntitySymbol(sys, lineStarts, text.length));
    }
  }

  // Any remaining top-level building/MEP products not attached via RelAggregates/RelContained
  for (const ent of entities) {
    if (visited.has(ent.id) || placedInHierarchy.has(ent.id)) continue;
    if (
      ent.type.startsWith("IFCWALL") ||
      ent.type === "IFCSLAB" ||
      ent.type === "IFCDOOR" ||
      ent.type === "IFCWINDOW" ||
      ent.type === "IFCSPACE" ||
      ent.type === "IFCDUCTSEGMENT" ||
      ent.type === "IFCPIPESEGMENT"
    ) {
      symbols.push(buildEntitySymbol(ent, lineStarts, text.length));
    }
  }

  return symbols;
}

// ── Formatting ───────────────────────────────────────────────────────────────

function formatIfcArgsCompact(args: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < args.length) {
    const ch = args[i]!;
    if (ch === "'") {
      inString = !inString;
      out += ch;
      i++;
      continue;
    }
    if (inString) {
      out += ch;
      i++;
      continue;
    }
    if (isWsCode(ch.charCodeAt(0))) {
      while (i < args.length && isWsCode(args.charCodeAt(i))) i++;
      if (out.length > 0 && out[out.length - 1] !== "(" && out[out.length - 1] !== "," && i < args.length) {
        const next = args[i]!;
        if (next !== ")" && next !== ",") out += " ";
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

function pushIfcGapLines(gap: string, outLines: string[]): void {
  const lines = gap.split("\n");
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    outLines.push(trimmed);
  }
}

/**
 * Formats an IFC Part 21 document into canonical single-line `#id=IFC_TYPE(...);` statements.
 */
export function formatIfcDocument(document: {
  getText: () => string;
  lineCount?: number;
  offsetAt?: (pos: IfcLspPosition) => number;
}) {
  const rawText = document.getText();
  const normalized = rawText.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const entities = scanIfcEntities(normalized);
  const resultLines: string[] = [];

  let cursor = 0;
  for (const entity of entities) {
    if (entity.startOffset > cursor) {
      pushIfcGapLines(normalized.slice(cursor, entity.startOffset), resultLines);
    }
    const typePrefix = entity.type === "COMPLEX_ENTITY" ? "" : entity.type;
    resultLines.push(`${entity.id}=${typePrefix}(${formatIfcArgsCompact(entity.argsRaw)});`);
    cursor = entity.endOffset;
  }
  if (cursor < normalized.length) {
    pushIfcGapLines(normalized.slice(cursor), resultLines);
  }

  const formatted = resultLines.length > 0 ? `${resultLines.join("\n")}\n` : "";
  const lineStarts = buildLineStarts(rawText);
  const endPos = offsetToPosWithStarts(lineStarts, rawText.length, rawText.length);

  return [
    {
      range: {
        start: { line: 0, character: 0 },
        end: endPos,
      },
      newText: formatted,
    },
  ];
}

// ── CodeLens ─────────────────────────────────────────────────────────────────

export interface IfcCodeLensContext {
  uri?: string | undefined;
  flags?: {
    showBimMetrics?: boolean | undefined;
    showDiagram?: boolean | undefined;
  };
}

/**
 * Generates CodeLens summaries for IFC BIM documents (storeys, elements, Psets, MEP links).
 */
export function getIfcCodeLenses(
  text: string,
  uri = "",
  ctx: IfcCodeLensContext = {},
): Array<{
  range: IfcLspRange;
  command?: { title: string; command: string; arguments?: unknown[] };
}> {
  const entities = scanIfcEntities(text);
  const storeys = entities.filter((e) => e.type === "IFCBUILDINGSTOREY").length;
  const spaces = entities.filter((e) => e.type === "IFCSPACE").length;
  const psets = entities.filter((e) => e.type === "IFCPROPERTYSET" || e.type === "IFCELEMENTQUANTITY").length;
  const mepLinks = entities.filter((e) => e.type === "IFCRELCONNECTSPORTS").length;

  const lenses: Array<{
    range: IfcLspRange;
    command?: { title: string; command: string; arguments?: unknown[] };
  }> = [];

  const headerRange: IfcLspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  if (ctx.flags?.showBimMetrics ?? true) {
    lenses.push({
      range: headerRange,
      command: {
        title: `BIM Summary: ${entities.length} IFC Entities · ${storeys} Storeys · ${spaces} Spaces · ${psets} Psets/Qtos · ${mepLinks} MEP Port Links`,
        command: "modelscript.openIfcPanel",
        arguments: [uri],
      },
    });
  }
  if (ctx.flags?.showDiagram ?? true) {
    lenses.push({
      range: headerRange,
      command: {
        title: "Open BIM Spatial & Floorplan Diagram",
        command: "modelscript.openDiagram",
        arguments: [uri],
      },
    });
  }

  return lenses;
}

// ── Code Actions ─────────────────────────────────────────────────────────────

export interface IfcCodeAction {
  title: string;
  kind: "quickfix";
  diagnostics?: unknown[];
  isPreferred?: boolean;
  edit: {
    changes: Record<
      string,
      Array<{
        range: IfcLspRange;
        newText: string;
      }>
    >;
  };
}

function inferIfcEntityStub(text: string, entityId: string): { entityType: string; declaration: string } {
  const entities = scanIfcEntities(text);
  for (const ent of entities) {
    const schema = IFC_ENTITY_SCHEMA[ent.type];
    if (!schema) continue;
    for (let idx = 0; idx < ent.args.length; idx++) {
      const arg = ent.args[idx] ?? "";
      const refs = collectEntityRefSpans(arg, 0, arg.length);
      if (!refs.some((r) => r.id === entityId)) continue;
      const paramType = schema.parameters[idx]?.type ?? "";
      if (paramType.includes("IfcCartesianPoint")) {
        return { entityType: "IFCCARTESIANPOINT", declaration: `${entityId}=IFCCARTESIANPOINT((0.,0.,0.));` };
      }
      if (paramType.includes("IfcDirection")) {
        return { entityType: "IFCDIRECTION", declaration: `${entityId}=IFCDIRECTION((0.,0.,1.));` };
      }
      if (paramType.includes("IfcAxis2Placement")) {
        return { entityType: "IFCAXIS2PLACEMENT3D", declaration: `${entityId}=IFCAXIS2PLACEMENT3D($,$,$);` };
      }
      if (paramType.includes("IfcObjectPlacement")) {
        return { entityType: "IFCLOCALPLACEMENT", declaration: `${entityId}=IFCLOCALPLACEMENT($,$);` };
      }
      if (paramType.includes("IfcOwnerHistory")) {
        return { entityType: "IFCOWNERHISTORY", declaration: `${entityId}=IFCOWNERHISTORY($,$,$,.ADDED.,0,$,$,0);` };
      }
      if (paramType.includes("IfcPropertySet")) {
        return {
          entityType: "IFCPROPERTYSET",
          declaration: `${entityId}=IFCPROPERTYSET('0StubPset0000000000001',$,'Pset_Stub',$,());`,
        };
      }
    }
  }
  return { entityType: "IFCCARTESIANPOINT", declaration: `${entityId}=IFCCARTESIANPOINT((0.,0.,0.));` };
}

function findDataSectionEndOffset(text: string): number {
  const upper = text.toUpperCase();
  const dataIdx = upper.indexOf("DATA;");
  if (dataIdx !== -1) {
    const endSecIdx = upper.indexOf("ENDSEC;", dataIdx + 5);
    if (endSecIdx !== -1) return endSecIdx;
  }
  const endTagIdx = upper.lastIndexOf("END-ISO-10303-21;");
  return endTagIdx !== -1 ? endTagIdx : text.length;
}

/**
 * Provides QuickFix Code Actions for IFC Part 21 framing, header schema, and dangling `#id` diagnostics.
 */
export function getIfcCodeActions(
  text: string,
  diagnostics: Array<{
    code?: string | number | undefined;
    message?: string | undefined;
    range?: IfcLspRange | undefined;
  }>,
  uri = "model.ifc",
): IfcCodeAction[] {
  const actions: IfcCodeAction[] = [];
  const seenTitles = new Set<string>();
  const lineStarts = buildLineStarts(text);
  const docEndPos = offsetToPosWithStarts(lineStarts, text.length, text.length);

  const pushAction = (action: IfcCodeAction) => {
    if (seenTitles.has(action.title)) return;
    seenTitles.add(action.title);
    actions.push(action);
  };

  for (const diag of diagnostics ?? []) {
    const code = String(diag?.code ?? "");
    const message = String(diag?.message ?? "");

    if (
      (message.includes("ISO-10303-21;") && !message.includes("END-ISO-10303-21;")) ||
      (code === "I1001" && !text.trimStart().startsWith("ISO-10303-21;"))
    ) {
      pushAction({
        title: "Insert missing 'ISO-10303-21;' opening tag",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "ISO-10303-21;\n",
              },
            ],
          },
        },
      });
    }

    if (message.includes("END-ISO-10303-21;") || (code === "I1001" && !text.trimEnd().endsWith("END-ISO-10303-21;"))) {
      const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
      pushAction({
        title: "Append missing 'END-ISO-10303-21;' closing tag",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: { start: docEndPos, end: docEndPos }, newText: `${prefix}END-ISO-10303-21;\n` }],
          },
        },
      });
    }

    if (code === "I1002" || message.includes("'HEADER;'")) {
      const upper = text.toUpperCase();
      const isoIdx = upper.indexOf("ISO-10303-21;");
      const insertOffset = isoIdx !== -1 ? isoIdx + "ISO-10303-21;".length : 0;
      const insertPos = offsetToPosWithStarts(lineStarts, text.length, insertOffset);
      pushAction({
        title: "Insert minimal IFC4 'HEADER;' section",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: insertPos, end: insertPos },
                newText:
                  `${isoIdx !== -1 ? "\n" : ""}` +
                  "HEADER;\n" +
                  "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');\n" +
                  "FILE_NAME('model.ifc','2026-01-01T00:00:00',('Architect'),('Org'),'IfcEngine','ModelScript','');\n" +
                  "FILE_SCHEMA(('IFC4'));\n" +
                  "ENDSEC;\n",
              },
            ],
          },
        },
      });
    }

    if (code === "I1003" || message.includes("FILE_SCHEMA")) {
      const upper = text.toUpperCase();
      const headerIdx = upper.indexOf("HEADER;");
      const headerEndIdx = headerIdx !== -1 ? upper.indexOf("ENDSEC;", headerIdx + 7) : -1;
      const insertOffset = headerEndIdx !== -1 ? headerEndIdx : 0;
      const insertPos = offsetToPosWithStarts(lineStarts, text.length, insertOffset);
      pushAction({
        title: "Insert IFC4 'FILE_SCHEMA' header declaration",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: { start: insertPos, end: insertPos }, newText: "FILE_SCHEMA(('IFC4'));\n" }],
          },
        },
      });
    }

    if (code === "I2001" || /undefined.*#(\d+)|#(\d+).*not defined/i.test(message)) {
      const match = message.match(/#(\d+)/);
      if (match?.[1]) {
        const refId = `#${match[1]}`;
        const stub = inferIfcEntityStub(text, refId);
        const insertOffset = findDataSectionEndOffset(text);
        const insertPos = offsetToPosWithStarts(lineStarts, text.length, insertOffset);
        const needsLeadingNl = insertOffset > 0 && text[insertOffset - 1] !== "\n";
        pushAction({
          title: `Create stub ${stub.entityType} entity for ${refId}`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: insertPos, end: insertPos },
                  newText: `${needsLeadingNl ? "\n" : ""}${stub.declaration}\n`,
                },
              ],
            },
          },
        });
      }
    }
  }

  return actions;
}
