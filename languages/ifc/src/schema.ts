// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractParamList, extractParamString, parseSpfArgs } from "./ifc-utils.js";
import type { IfcEntityRecord, IfcHeaderMetadata } from "./types.js";

export interface IfcSchemaAttribute {
  name: string;
  type: string;
  optional: boolean;
  isList?: boolean;
}

export interface IfcSchemaEntityDef {
  supertype?: string;
  abstract?: boolean;
  attributes: IfcSchemaAttribute[];
  doc: string;
}

const a = (name: string, type: string, optional = false, isList = false): IfcSchemaAttribute =>
  isList ? { name, type, optional, isList: true } : { name, type, optional };

/**
 * Comprehensive IFC4 + IFC4X3_ADD2 EXPRESS entity registry covering core roots,
 * spatial structure, architectural/structural/MEP elements, infrastructure & alignments,
 * relationships, properties/quantities, geometry/placements/profiles, units, and materials.
 */
export const IFC_SCHEMA_ENTITIES: Record<string, IfcSchemaEntityDef> = {
  // ── Root & Context ──────────────────────────────────────────────────────────
  IFCROOT: {
    abstract: true,
    attributes: [
      a("GlobalId", "IfcGloballyUniqueId"),
      a("OwnerHistory", "IfcOwnerHistory", true),
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
    ],
    doc: "Most abstract and root class for all entity definitions that roots in the kernel or in subsequent layers of the IFC object model.",
  },
  IFCOBJECTDEFINITION: {
    supertype: "IFCROOT",
    abstract: true,
    attributes: [],
    doc: "Generalization of any semantically treated thing or process, either being an occurrence object or a type object.",
  },
  IFCOBJECT: {
    supertype: "IFCOBJECTDEFINITION",
    abstract: true,
    attributes: [a("ObjectType", "IfcLabel", true)],
    doc: "Generalization of any semantically treated thing or process.",
  },
  IFCTYPEOBJECT: {
    supertype: "IFCOBJECTDEFINITION",
    attributes: [
      a("ApplicableOccurrence", "IfcIdentifier", true),
      a("HasPropertySets", "IfcPropertySetDefinition", true, true),
    ],
    doc: "Generalization of any semantically treated type information about an object.",
  },
  IFCTYPEPRODUCT: {
    supertype: "IFCTYPEOBJECT",
    attributes: [a("RepresentationMaps", "IfcRepresentationMap", true, true), a("Tag", "IfcLabel", true)],
    doc: "Defines a template for a product occurrence, including optional representation maps and tag.",
  },
  IFCELEMENTTYPE: {
    supertype: "IFCTYPEPRODUCT",
    abstract: true,
    attributes: [a("ElementType", "IfcLabel", true)],
    doc: "Defines a list of commonly shared property set definitions of an element and an optional set of product representations.",
  },
  IFCBUILDINGELEMENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Common type specification for building elements.",
  },
  IFCBUILTELEMENTTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 supertype for built element type definitions.",
  },
  IFCDISTRIBUTIONELEMENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Common type specification for MEP distribution elements.",
  },
  IFCSPACETYPE: {
    supertype: "IFCTYPEPRODUCT",
    attributes: [a("PredefinedType", "IfcSpaceTypeEnum"), a("LongName", "IfcLabel", true)],
    doc: "Type definition for spaces.",
  },
  IFCWALLTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcWallTypeEnum")],
    doc: "Type definition for walls.",
  },
  IFCSLABTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcSlabTypeEnum")],
    doc: "Type definition for slabs.",
  },
  IFCBEAMTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcBeamTypeEnum")],
    doc: "Type definition for beams.",
  },
  IFCCOLUMNTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcColumnTypeEnum")],
    doc: "Type definition for columns.",
  },
  IFCDOORTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    attributes: [
      a("PredefinedType", "IfcDoorTypeEnum"),
      a("OperationType", "IfcDoorTypeOperationEnum"),
      a("ParameterTakesPrecedence", "IfcBoolean", true),
      a("UserDefinedOperationType", "IfcLabel", true),
    ],
    doc: "Type definition for doors.",
  },
  IFCWINDOWTYPE: {
    supertype: "IFCBUILDINGELEMENTTYPE",
    attributes: [
      a("PredefinedType", "IfcWindowTypeEnum"),
      a("PartitioningType", "IfcWindowTypePartitioningEnum"),
      a("ParameterTakesPrecedence", "IfcBoolean", true),
      a("UserDefinedPartitioningType", "IfcLabel", true),
    ],
    doc: "Type definition for windows.",
  },
  IFCCONTEXT: {
    supertype: "IFCOBJECTDEFINITION",
    abstract: true,
    attributes: [
      a("ObjectType", "IfcLabel", true),
      a("LongName", "IfcLabel", true),
      a("Phase", "IfcLabel", true),
      a("RepresentationContexts", "IfcRepresentationContext", true, true),
      a("UnitsInContext", "IfcUnitAssignment", true),
    ],
    doc: "Context in which object definitions and project information are declared.",
  },
  IFCPROJECT: {
    supertype: "IFCCONTEXT",
    attributes: [],
    doc: "Root context for a building/infrastructure project, declaring representation contexts and units.",
  },
  IFCPROJECTLIBRARY: {
    supertype: "IFCCONTEXT",
    attributes: [],
    doc: "Container for reusable type definitions and property templates.",
  },

  // ── Products & Spatial Structure ────────────────────────────────────────────
  IFCPRODUCT: {
    supertype: "IFCOBJECT",
    abstract: true,
    attributes: [
      a("ObjectPlacement", "IfcObjectPlacement", true),
      a("Representation", "IfcProductRepresentation", true),
    ],
    doc: "Any object that relates to a geometric or spatial context via placement and shape representation.",
  },
  IFCSPATIALELEMENT: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [a("LongName", "IfcLabel", true)],
    doc: "Generalization of all spatial elements that might be used to define a spatial structure or spatial zone.",
  },
  IFCSPATIALSTRUCTUREELEMENT: {
    supertype: "IFCSPATIALELEMENT",
    abstract: true,
    attributes: [a("CompositionType", "IfcElementCompositionEnum", true)],
    doc: "Abstract supertype for hierarchical spatial structure elements (Site, Building, Storey, Space, Facility).",
  },
  IFCSPATIALZONE: {
    supertype: "IFCSPATIALELEMENT",
    attributes: [a("PredefinedType", "IfcSpatialZoneTypeEnum", true)],
    doc: "Non-hierarchical decomposition of space for thermal, fire, lighting, or security zoning.",
  },
  IFCSITE: {
    supertype: "IFCSPATIALSTRUCTUREELEMENT",
    attributes: [
      a("RefLatitude", "IfcCompoundPlaneAngleMeasure", true),
      a("RefLongitude", "IfcCompoundPlaneAngleMeasure", true),
      a("RefElevation", "IfcLengthMeasure", true),
      a("LandTitleNumber", "IfcLabel", true),
      a("SiteAddress", "IfcPostalAddress", true),
    ],
    doc: "A defined area of land on which the project construction is to be completed.",
  },
  IFCBUILDING: {
    supertype: "IFCSPATIALSTRUCTUREELEMENT",
    attributes: [
      a("ElevationOfRefHeight", "IfcLengthMeasure", true),
      a("ElevationOfTerrain", "IfcLengthMeasure", true),
      a("BuildingAddress", "IfcPostalAddress", true),
    ],
    doc: "A structure that provides shelter for its occupants or contents and stands in one place.",
  },
  IFCBUILDINGSTOREY: {
    supertype: "IFCSPATIALSTRUCTUREELEMENT",
    attributes: [a("Elevation", "IfcLengthMeasure", true)],
    doc: "A horizontal aggregation of spaces vertically bound within a building.",
  },
  IFCSPACE: {
    supertype: "IFCSPATIALSTRUCTUREELEMENT",
    attributes: [a("PredefinedType", "IfcSpaceTypeEnum", true), a("ElevationWithFlooring", "IfcLengthMeasure", true)],
    doc: "An area or volume bounded actually or theoretically within a building or facility.",
  },
  IFCFACILITY: {
    supertype: "IFCSPATIALSTRUCTUREELEMENT",
    attributes: [],
    doc: "IFC4X3 generalization of built facilities (buildings, bridges, roads, railways, marine facilities).",
  },
  IFCFACILITYPART: {
    supertype: "IFCSPATIALSTRUCTUREELEMENT",
    abstract: true,
    attributes: [a("UsageType", "IfcFacilityUsageEnum")],
    doc: "IFC4X3 spatial subdivision of a facility.",
  },
  IFCFACILITYPARTCOMMON: {
    supertype: "IFCFACILITYPART",
    attributes: [a("PredefinedType", "IfcFacilityPartCommonTypeEnum", true)],
    doc: "IFC4X3 generic facility part.",
  },
  IFCBRIDGE: {
    supertype: "IFCFACILITY",
    attributes: [a("PredefinedType", "IfcBridgeTypeEnum", true)],
    doc: "IFC4X3 spatial container for bridge structures.",
  },
  IFCBRIDGEPART: {
    supertype: "IFCFACILITYPART",
    attributes: [a("PredefinedType", "IfcBridgePartTypeEnum", true)],
    doc: "IFC4X3 spatial subdivision of a bridge.",
  },
  IFCROAD: {
    supertype: "IFCFACILITY",
    attributes: [a("PredefinedType", "IfcRoadTypeEnum", true)],
    doc: "IFC4X3 spatial container for road infrastructure.",
  },
  IFCROADPART: {
    supertype: "IFCFACILITYPART",
    attributes: [a("PredefinedType", "IfcRoadPartTypeEnum", true)],
    doc: "IFC4X3 spatial subdivision of a road.",
  },
  IFCRAILWAY: {
    supertype: "IFCFACILITY",
    attributes: [a("PredefinedType", "IfcRailwayTypeEnum", true)],
    doc: "IFC4X3 spatial container for railway infrastructure.",
  },
  IFCRAILWAYPART: {
    supertype: "IFCFACILITYPART",
    attributes: [a("PredefinedType", "IfcRailwayPartTypeEnum", true)],
    doc: "IFC4X3 spatial subdivision of a railway.",
  },
  IFCMARINEFACILITY: {
    supertype: "IFCFACILITY",
    attributes: [a("PredefinedType", "IfcMarineFacilityTypeEnum", true)],
    doc: "IFC4X3 spatial container for ports and marine facilities.",
  },

  // ── Elements & Building Elements ────────────────────────────────────────────
  IFCELEMENT: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [a("Tag", "IfcIdentifier", true)],
    doc: "Generalization of all components that make up an AEC product.",
  },
  IFCBUILDINGELEMENT: {
    supertype: "IFCELEMENT",
    abstract: true,
    attributes: [],
    doc: "Major functional part of a building (walls, slabs, beams, columns, doors, windows, roofs).",
  },
  IFCBUILTELEMENT: {
    supertype: "IFCBUILDINGELEMENT",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 generalization of physically constructed built elements.",
  },
  IFCBUILDINGELEMENTPROXY: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcBuildingElementProxyTypeEnum", true)],
    doc: "Proxy element for built elements without a more specific semantic IFC class.",
  },
  IFCWALL: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcWallTypeEnum", true)],
    doc: "Vertical construction that bounds or subdivides spaces.",
  },
  IFCWALLSTANDARDCASE: {
    supertype: "IFCWALL",
    attributes: [],
    doc: "Wall with constant thickness along a path and vertical extrusion.",
  },
  IFCWALLELEMENTEDCASE: {
    supertype: "IFCWALL",
    attributes: [],
    doc: "Wall decomposed into individual parts (studs, sheathing, finishes).",
  },
  IFCCURTAINWALL: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcCurtainWallTypeEnum", true)],
    doc: "Exterior non-load-bearing wall composed of framing members and infill panels.",
  },
  IFCSLAB: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcSlabTypeEnum", true)],
    doc: "Horizontal or inclined planar structural component enclosing a space vertically.",
  },
  IFCSLABSTANDARDCASE: {
    supertype: "IFCSLAB",
    attributes: [],
    doc: "Slab with uniform thickness extruded perpendicularly to its plane.",
  },
  IFCSLABELEMENTEDCASE: {
    supertype: "IFCSLAB",
    attributes: [],
    doc: "Slab decomposed into aggregated sub-elements.",
  },
  IFCROOF: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcRoofTypeEnum", true)],
    doc: "Covering of the top part of a building protecting against weather.",
  },
  IFCBEAM: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcBeamTypeEnum", true)],
    doc: "Horizontal or nearly horizontal structural member spanning between supports.",
  },
  IFCBEAMSTANDARDCASE: {
    supertype: "IFCBEAM",
    attributes: [],
    doc: "Beam with constant cross-section swept along a straight axis.",
  },
  IFCCOLUMN: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcColumnTypeEnum", true)],
    doc: "Vertical structural member transmitting axial compressive loads.",
  },
  IFCCOLUMNSTANDARDCASE: {
    supertype: "IFCCOLUMN",
    attributes: [],
    doc: "Column with constant cross-section extruded along its vertical axis.",
  },
  IFCMEMBER: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcMemberTypeEnum", true)],
    doc: "Structural member in a truss, frame, or bracing system.",
  },
  IFCMEMBERSTANDARDCASE: {
    supertype: "IFCMEMBER",
    attributes: [],
    doc: "Linear structural member with constant profile along its axis.",
  },
  IFCPLATE: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcPlateTypeEnum", true)],
    doc: "Planar and often flat part with constant thickness (e.g. steel gusset, glazing panel).",
  },
  IFCPLATESTANDARDCASE: {
    supertype: "IFCPLATE",
    attributes: [],
    doc: "Plate with uniform thickness.",
  },
  IFCDOOR: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [
      a("OverallHeight", "IfcPositiveLengthMeasure", true),
      a("OverallWidth", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcDoorTypeEnum", true),
      a("OperationType", "IfcDoorTypeOperationEnum", true),
      a("UserDefinedOperationType", "IfcLabel", true),
    ],
    doc: "Building element providing controlled access into a space through an opening.",
  },
  IFCDOORSTANDARDCASE: {
    supertype: "IFCDOOR",
    attributes: [],
    doc: "Door inserted into an opening in a standard wall.",
  },
  IFCWINDOW: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [
      a("OverallHeight", "IfcPositiveLengthMeasure", true),
      a("OverallWidth", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcWindowTypeEnum", true),
      a("PartitioningType", "IfcWindowTypePartitioningEnum", true),
      a("UserDefinedPartitioningType", "IfcLabel", true),
    ],
    doc: "Building element providing daylight and optional ventilation through an opening.",
  },
  IFCWINDOWSTANDARDCASE: {
    supertype: "IFCWINDOW",
    attributes: [],
    doc: "Window inserted into an opening in a standard wall.",
  },
  IFCSTAIR: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcStairTypeEnum", true)],
    doc: "Vertical circulation construction providing steps between levels.",
  },
  IFCSTAIRFLIGHT: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [
      a("NumberOfRisers", "IfcInteger", true),
      a("NumberOfTreads", "IfcInteger", true),
      a("RiserHeight", "IfcPositiveLengthMeasure", true),
      a("TreadLength", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcStairFlightTypeEnum", true),
    ],
    doc: "Series of steps between landings in a stair.",
  },
  IFCRAMP: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcRampTypeEnum", true)],
    doc: "Inclined passageway connecting different floor levels.",
  },
  IFCRAMPFLIGHT: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcRampFlightTypeEnum", true)],
    doc: "Single inclined segment of a ramp.",
  },
  IFCRAILING: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcRailingTypeEnum", true)],
    doc: "Safety barrier along edges of slabs, stairs, ramps, or balconies.",
  },
  IFCCOVERING: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcCoveringTypeEnum", true)],
    doc: "Element applied to floors, walls, or ceilings as finish, cladding, or insulation.",
  },
  IFCFOOTING: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcFootingTypeEnum", true)],
    doc: "Substructure foundation element transferring building loads to soil or rock.",
  },
  IFCPILE: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcPileTypeEnum", true), a("ConstructionType", "IfcPileConstructionEnum", true)],
    doc: "Slender deep foundation element driven or cast into the ground.",
  },
  IFCCHIMNEY: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcChimneyTypeEnum", true)],
    doc: "Vertical structure enclosing flues for exhausting combustion gases.",
  },
  IFCSHADINGDEVICE: {
    supertype: "IFCBUILDINGELEMENT",
    attributes: [a("PredefinedType", "IfcShadingDeviceTypeEnum", true)],
    doc: "Device protecting openings or facades from solar radiation.",
  },
  IFCFEATUREELEMENT: {
    supertype: "IFCELEMENT",
    abstract: true,
    attributes: [],
    doc: "Generalization of additive or subtractive modifiers on elements.",
  },
  IFCFEATUREELEMENTSUBTRACTION: {
    supertype: "IFCFEATUREELEMENT",
    abstract: true,
    attributes: [],
    doc: "Feature element representing a void or cutout subtracted from a host element.",
  },
  IFCFEATUREELEMENTADDITION: {
    supertype: "IFCFEATUREELEMENT",
    abstract: true,
    attributes: [],
    doc: "Feature element representing a projection or addition to a host element.",
  },
  IFCOPENINGELEMENT: {
    supertype: "IFCFEATUREELEMENTSUBTRACTION",
    attributes: [a("PredefinedType", "IfcOpeningElementTypeEnum", true)],
    doc: "Void/opening in a building element (such as a wall or slab), optionally filled by a door or window.",
  },
  IFCOPENINGSTANDARDCASE: {
    supertype: "IFCOPENINGELEMENT",
    attributes: [],
    doc: "Opening element with prismatic geometry perpendicular to the host element.",
  },
  IFCPROJECTIONELEMENT: {
    supertype: "IFCFEATUREELEMENTADDITION",
    attributes: [a("PredefinedType", "IfcProjectionElementTypeEnum", true)],
    doc: "Solid feature added to an element.",
  },
  IFCFURNISHINGELEMENT: {
    supertype: "IFCELEMENT",
    attributes: [],
    doc: "Generalization of furniture and interior equipment elements.",
  },
  IFCFURNITURE: {
    supertype: "IFCFURNISHINGELEMENT",
    attributes: [a("PredefinedType", "IfcFurnitureTypeEnum", true)],
    doc: "Movable furniture item such as a desk, chair, table, or cabinet.",
  },
  IFCSYSTEMFURNITUREELEMENT: {
    supertype: "IFCFURNISHINGELEMENT",
    attributes: [a("PredefinedType", "IfcSystemFurnitureElementTypeEnum", true)],
    doc: "Modular workstation or partition furniture assembly.",
  },
  IFCELEMENTCOMPONENT: {
    supertype: "IFCELEMENT",
    abstract: true,
    attributes: [],
    doc: "Minor discrete component of an element.",
  },
  IFCBUILDINGELEMENTPART: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [a("PredefinedType", "IfcBuildingElementPartTypeEnum", true)],
    doc: "Sub-part of an elemented wall, slab, or roof.",
  },
  IFCFASTENER: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [a("PredefinedType", "IfcFastenerTypeEnum", true)],
    doc: "General fastener connecting elements.",
  },
  IFCMECHANICALFASTENER: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [
      a("NominalDiameter", "IfcPositiveLengthMeasure", true),
      a("NominalLength", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcMechanicalFastenerTypeEnum", true),
    ],
    doc: "Bolt, anchor, screw, rivet, or nail.",
  },
  IFCREINFORCINGELEMENT: {
    supertype: "IFCELEMENTCOMPONENT",
    abstract: true,
    attributes: [a("SteelGrade", "IfcLabel", true)],
    doc: "Abstract reinforcement element embedded in concrete.",
  },
  IFCREINFORCINGBAR: {
    supertype: "IFCREINFORCINGELEMENT",
    attributes: [
      a("NominalDiameter", "IfcPositiveLengthMeasure", true),
      a("CrossSectionArea", "IfcAreaMeasure", true),
      a("BarLength", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcReinforcingBarTypeEnum", true),
      a("BarSurface", "IfcReinforcingBarSurfaceEnum", true),
    ],
    doc: "Steel reinforcing bar (rebar).",
  },
  IFCREINFORCINGMESH: {
    supertype: "IFCREINFORCINGELEMENT",
    attributes: [
      a("MeshLength", "IfcPositiveLengthMeasure", true),
      a("MeshWidth", "IfcPositiveLengthMeasure", true),
      a("LongitudinalBarNominalDiameter", "IfcPositiveLengthMeasure", true),
      a("TransverseBarNominalDiameter", "IfcPositiveLengthMeasure", true),
      a("LongitudinalBarCrossSectionArea", "IfcAreaMeasure", true),
      a("TransverseBarCrossSectionArea", "IfcAreaMeasure", true),
      a("LongitudinalBarSpacing", "IfcPositiveLengthMeasure", true),
      a("TransverseBarSpacing", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcReinforcingMeshTypeEnum", true),
    ],
    doc: "Welded wire fabric reinforcement mesh.",
  },
  IFCTENDON: {
    supertype: "IFCREINFORCINGELEMENT",
    attributes: [
      a("PredefinedType", "IfcTendonTypeEnum", true),
      a("NominalDiameter", "IfcPositiveLengthMeasure", true),
      a("CrossSectionArea", "IfcAreaMeasure", true),
      a("TensionForce", "IfcForceMeasure", true),
      a("PreStress", "IfcPressureMeasure", true),
      a("FrictionCoefficient", "IfcNormalisedRatioMeasure", true),
      a("AnchorageSlip", "IfcPositiveLengthMeasure", true),
      a("MinCurvatureRadius", "IfcPositiveLengthMeasure", true),
    ],
    doc: "Pre-stressing or post-tensioning tendon.",
  },
  IFCTENDONANCHOR: {
    supertype: "IFCREINFORCINGELEMENT",
    attributes: [a("PredefinedType", "IfcTendonAnchorTypeEnum", true)],
    doc: "Anchorage device for a tendon.",
  },
  IFCVIRTUALELEMENT: {
    supertype: "IFCELEMENT",
    attributes: [a("PredefinedType", "IfcVirtualElementTypeEnum", true)],
    doc: "Virtual boundary element used for space boundaries or logical separation.",
  },
  IFCTRANSPORTELEMENT: {
    supertype: "IFCELEMENT",
    attributes: [a("PredefinedType", "IfcTransportElementTypeEnum", true)],
    doc: "Elevator, escalator, moving walkway, or crane.",
  },

  // ── IFC4X3 Alignments & Infrastructure ──────────────────────────────────────
  IFCPOSITIONINGELEMENT: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 base class for positioning reference elements (grids, alignments, referents).",
  },
  IFCLINEARPOSITIONINGELEMENT: {
    supertype: "IFCPOSITIONINGELEMENT",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 positioning element defined along a linear reference curve.",
  },
  IFCREFERENT: {
    supertype: "IFCPOSITIONINGELEMENT",
    attributes: [a("PredefinedType", "IfcReferentTypeEnum", true)],
    doc: "IFC4X3 stationing or milestone referent along a linear positioning element.",
  },
  IFCALIGNMENT: {
    supertype: "IFCLINEARPOSITIONINGELEMENT",
    attributes: [a("PredefinedType", "IfcAlignmentTypeEnum", true)],
    doc: "IFC4X3 linear reference system defining horizontal, vertical, and cant geometry for roads/rail/bridges.",
  },
  IFCALIGNMENTHORIZONTAL: {
    supertype: "IFCLINEARPOSITIONINGELEMENT",
    attributes: [],
    doc: "IFC4X3 horizontal 2D plan view projection of an alignment.",
  },
  IFCALIGNMENTVERTICAL: {
    supertype: "IFCLINEARPOSITIONINGELEMENT",
    attributes: [],
    doc: "IFC4X3 vertical profile elevation along an alignment.",
  },
  IFCALIGNMENTCANT: {
    supertype: "IFCLINEARPOSITIONINGELEMENT",
    attributes: [a("RailHeadDistance", "IfcPositiveLengthMeasure")],
    doc: "IFC4X3 cant / superelevation definition along a railway alignment.",
  },
  IFCALIGNMENTSEGMENT: {
    supertype: "IFCLINEARPOSITIONINGELEMENT",
    attributes: [a("GeometricParameters", "IfcAlignmentParameterSegment")],
    doc: "IFC4X3 individual curve/line/spiral segment within an alignment.",
  },
  IFCALIGNMENTPARAMETERSEGMENT: {
    abstract: true,
    attributes: [a("StartTag", "IfcLabel", true), a("EndTag", "IfcLabel", true)],
    doc: "IFC4X3 abstract parameter block for horizontal, vertical, or cant alignment segments.",
  },
  IFCALIGNMENTHORIZONTALSEGMENT: {
    supertype: "IFCALIGNMENTPARAMETERSEGMENT",
    attributes: [
      a("StartPoint", "IfcCartesianPoint"),
      a("StartDirection", "IfcPlaneAngleMeasure"),
      a("StartRadiusOfCurvature", "IfcLengthMeasure"),
      a("EndRadiusOfCurvature", "IfcLengthMeasure"),
      a("SegmentLength", "IfcNonNegativeLengthMeasure"),
      a("GravityCenterLineHeight", "IfcPositiveLengthMeasure", true),
      a("PredefinedType", "IfcAlignmentHorizontalSegmentTypeEnum"),
    ],
    doc: "IFC4X3 horizontal alignment segment parameters (line, circular arc, clothoid, transition).",
  },
  IFCALIGNMENTVERTICALSEGMENT: {
    supertype: "IFCALIGNMENTPARAMETERSEGMENT",
    attributes: [
      a("StartDistAlong", "IfcLengthMeasure"),
      a("HorizontalLength", "IfcNonNegativeLengthMeasure"),
      a("StartHeight", "IfcLengthMeasure"),
      a("StartGradient", "IfcRatioMeasure"),
      a("EndGradient", "IfcRatioMeasure"),
      a("RadiusOfCurvature", "IfcLengthMeasure", true),
      a("PredefinedType", "IfcAlignmentVerticalSegmentTypeEnum"),
    ],
    doc: "IFC4X3 vertical alignment segment parameters (constant gradient, circular arc, parabolic arc).",
  },
  IFCALIGNMENTCANTSEGMENT: {
    supertype: "IFCALIGNMENTPARAMETERSEGMENT",
    attributes: [
      a("StartDistAlong", "IfcLengthMeasure"),
      a("HorizontalLength", "IfcNonNegativeLengthMeasure"),
      a("StartCantLeft", "IfcLengthMeasure"),
      a("EndCantLeft", "IfcLengthMeasure", true),
      a("StartCantRight", "IfcLengthMeasure"),
      a("EndCantRight", "IfcLengthMeasure", true),
      a("PredefinedType", "IfcAlignmentCantSegmentTypeEnum"),
    ],
    doc: "IFC4X3 railway cant segment parameters.",
  },
  IFCEARTHWORKSELEMENT: {
    supertype: "IFCBUILTELEMENT",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 abstract earthworks element.",
  },
  IFCEARTHWORKSCUT: {
    supertype: "IFCEARTHWORKSELEMENT",
    attributes: [a("PredefinedType", "IfcEarthworksCutTypeEnum", true)],
    doc: "IFC4X3 excavation/cut earthworks volume.",
  },
  IFCEARTHWORKSFILL: {
    supertype: "IFCEARTHWORKSELEMENT",
    attributes: [a("PredefinedType", "IfcEarthworksFillTypeEnum", true)],
    doc: "IFC4X3 embankment/fill earthworks volume.",
  },
  IFCPAVEMENT: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcPavementTypeEnum", true)],
    doc: "IFC4X3 paved surface structure for roads or airfields.",
  },
  IFCKERB: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcKerbTypeEnum", true)],
    doc: "IFC4X3 edge restraint along a carriageway or footway.",
  },
  IFCRAIL: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcRailTypeEnum", true)],
    doc: "IFC4X3 steel rail profile element.",
  },
  IFCTRACKELEMENT: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcTrackElementTypeEnum", true)],
    doc: "IFC4X3 railway track assembly element (sleeper, ballast, switch).",
  },
  IFCSIGN: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcSignTypeEnum", true)],
    doc: "IFC4X3 traffic or wayfinding sign.",
  },
  IFCSIGNAL: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcSignalTypeEnum", true)],
    doc: "IFC4X3 railway or road traffic signal.",
  },
  IFCBOREHOLE: {
    supertype: "IFCEARTHWORKSELEMENT",
    attributes: [a("PredefinedType", "IfcBoreholeTypeEnum", true)],
    doc: "IFC4X3 geotechnical borehole.",
  },
  IFCGEOTECHNICALSTRATUM: {
    supertype: "IFCEARTHWORKSELEMENT",
    attributes: [a("PredefinedType", "IfcGeotechnicalStratumTypeEnum", true)],
    doc: "IFC4X3 soil or rock geological stratum.",
  },

  // ── MEP / Distribution & Systems ────────────────────────────────────────────
  IFCGROUP: {
    supertype: "IFCOBJECT",
    attributes: [],
    doc: "Logical collection of objects without geometric position.",
  },
  IFCZONE: {
    supertype: "IFCGROUP",
    attributes: [a("LongName", "IfcLabel", true)],
    doc: "Collection of spaces grouped for functional, thermal, or security zoning.",
  },
  IFCSYSTEM: {
    supertype: "IFCGROUP",
    attributes: [],
    doc: "Organized combination of related parts within an AEC product composed for a common purpose.",
  },
  IFCBUILDINGSYSTEM: {
    supertype: "IFCSYSTEM",
    attributes: [a("PredefinedType", "IfcBuildingSystemTypeEnum", true), a("LongName", "IfcLabel", true)],
    doc: "System providing functional services to a building (fenestration, shading, transport).",
  },
  IFCDISTRIBUTIONSYSTEM: {
    supertype: "IFCSYSTEM",
    attributes: [a("LongName", "IfcLabel", true), a("PredefinedType", "IfcDistributionSystemEnum", true)],
    doc: "Network of distribution elements carrying fluid, air, electricity, or data.",
  },
  IFCDISTRIBUTIONCIRCUIT: {
    supertype: "IFCDISTRIBUTIONSYSTEM",
    attributes: [],
    doc: "Sub-network within a distribution system such as an electrical branch circuit.",
  },
  IFCPORT: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [],
    doc: "Connection point on an element where fluid, air, power, or signals enter or leave.",
  },
  IFCDISTRIBUTIONPORT: {
    supertype: "IFCPORT",
    attributes: [
      a("FlowDirection", "IfcFlowDirectionEnum", true),
      a("PredefinedType", "IfcDistributionPortTypeEnum", true),
      a("SystemType", "IfcDistributionSystemEnum", true),
    ],
    doc: "MEP connection port with flow direction and system discipline.",
  },
  IFCDISTRIBUTIONELEMENT: {
    supertype: "IFCELEMENT",
    attributes: [],
    doc: "Generalization of all MEP building service elements participating in a distribution system.",
  },
  IFCDISTRIBUTIONFLOWELEMENT: {
    supertype: "IFCDISTRIBUTIONELEMENT",
    attributes: [],
    doc: "MEP element that transmits or processes media flow (HVAC, piping, electrical).",
  },
  IFCDISTRIBUTIONCONTROLELEMENT: {
    supertype: "IFCDISTRIBUTIONELEMENT",
    attributes: [],
    doc: "Building automation sensor, controller, or actuator.",
  },
  IFCDISTRIBUTIONCHAMBERELEMENT: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [a("PredefinedType", "IfcDistributionChamberElementTypeEnum", true)],
    doc: "Utility manhole, trench, valve pit, or inspection chamber.",
  },
  IFCFLOWTERMINAL: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Point of origin or termination of a distribution system (diffuser, fixture, outlet).",
  },
  IFCAIRTERMINAL: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcAirTerminalTypeEnum", true)],
    doc: "Supply diffuser, return grille, or exhaust register.",
  },
  IFCAIRTERMINALBOX: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcAirTerminalBoxTypeEnum", true)],
    doc: "VAV or CAV terminal box regulating airflow to a zone.",
  },
  IFCFIRESUPPRESSIONTERMINAL: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcFireSuppressionTerminalTypeEnum", true)],
    doc: "Sprinkler head, fire hydrant, or hose reel.",
  },
  IFCLIGHTFIXTURE: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcLightFixtureTypeEnum", true)],
    doc: "Luminaire / lighting fixture.",
  },
  IFCSANITARYTERMINAL: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcSanitaryTerminalTypeEnum", true)],
    doc: "Sink, toilet, shower, or urinal.",
  },
  IFCSPACEHEATER: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcSpaceHeaterTypeEnum", true)],
    doc: "Radiator, convector, or unit heater.",
  },
  IFCWASTETERMINAL: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcWasteTerminalTypeEnum", true)],
    doc: "Floor drain, roof drain, or grease trap.",
  },
  IFCFLOWSEGMENT: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Linear conduit segment carrying flow (duct, pipe, cable).",
  },
  IFCDUCTSEGMENT: {
    supertype: "IFCFLOWSEGMENT",
    attributes: [a("PredefinedType", "IfcDuctSegmentTypeEnum", true)],
    doc: "Straight or flexible ductwork segment.",
  },
  IFCPIPESEGMENT: {
    supertype: "IFCFLOWSEGMENT",
    attributes: [a("PredefinedType", "IfcPipeSegmentTypeEnum", true)],
    doc: "Straight or flexible pipe segment.",
  },
  IFCCABLESEGMENT: {
    supertype: "IFCFLOWSEGMENT",
    attributes: [a("PredefinedType", "IfcCableSegmentTypeEnum", true)],
    doc: "Electrical or communication cable segment.",
  },
  IFCCABLECARRIERSEGMENT: {
    supertype: "IFCFLOWSEGMENT",
    attributes: [a("PredefinedType", "IfcCableCarrierSegmentTypeEnum", true)],
    doc: "Cable tray, ladder, or conduit segment.",
  },
  IFCFLOWFITTING: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Junction, bend, tee, or transition in a distribution network.",
  },
  IFCDUCTFITTING: {
    supertype: "IFCFLOWFITTING",
    attributes: [a("PredefinedType", "IfcDuctFittingTypeEnum", true)],
    doc: "Ductwork bend, tee, wye, reducer, or boot.",
  },
  IFCPIPEFITTING: {
    supertype: "IFCFLOWFITTING",
    attributes: [a("PredefinedType", "IfcPipeFittingTypeEnum", true)],
    doc: "Pipe elbow, tee, reducer, or flange.",
  },
  IFCCABLEFITTING: {
    supertype: "IFCFLOWFITTING",
    attributes: [a("PredefinedType", "IfcCableFittingTypeEnum", true)],
    doc: "Cable splice or termination fitting.",
  },
  IFCCABLECARRIERFITTING: {
    supertype: "IFCFLOWFITTING",
    attributes: [a("PredefinedType", "IfcCableCarrierFittingTypeEnum", true)],
    doc: "Cable tray bend, tee, or cross fitting.",
  },
  IFCJUNCTIONBOX: {
    supertype: "IFCFLOWFITTING",
    attributes: [a("PredefinedType", "IfcJunctionBoxTypeEnum", true)],
    doc: "Electrical junction box enclosure.",
  },
  IFCFLOWCONTROLLER: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Device regulating flow rate, pressure, or electrical circuit state.",
  },
  IFCDAMPER: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcDamperTypeEnum", true)],
    doc: "HVAC control, fire, or smoke damper.",
  },
  IFCVALVE: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcValveTypeEnum", true)],
    doc: "Piping shutoff, check, or balancing valve.",
  },
  IFCELECTRICDISTRIBUTIONBOARD: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcElectricDistributionBoardTypeEnum", true)],
    doc: "Electrical switchgear, panelboard, or motor control center.",
  },
  IFCPROTECTIVEDEVICE: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcProtectiveDeviceTypeEnum", true)],
    doc: "Circuit breaker, fuse, or surge arrestor.",
  },
  IFCSWITCHINGDEVICE: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcSwitchingDeviceTypeEnum", true)],
    doc: "Electrical switch, contactor, or relay.",
  },
  IFCFLOWMOVINGDEVICE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Mechanical equipment driving fluid or air motion.",
  },
  IFCPUMP: {
    supertype: "IFCFLOWMOVINGDEVICE",
    attributes: [a("PredefinedType", "IfcPumpTypeEnum", true)],
    doc: "Liquid pump.",
  },
  IFCFAN: {
    supertype: "IFCFLOWMOVINGDEVICE",
    attributes: [a("PredefinedType", "IfcFanTypeEnum", true)],
    doc: "Air moving fan or blower.",
  },
  IFCCOMPRESSOR: {
    supertype: "IFCFLOWMOVINGDEVICE",
    attributes: [a("PredefinedType", "IfcCompressorTypeEnum", true)],
    doc: "Gas or refrigerant compressor.",
  },
  IFCFLOWSTORAGEDEVICE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Vessel storing fluid or thermal energy.",
  },
  IFCTANK: {
    supertype: "IFCFLOWSTORAGEDEVICE",
    attributes: [a("PredefinedType", "IfcTankTypeEnum", true)],
    doc: "Storage tank or expansion vessel.",
  },
  IFCFLOWTREATMENTDEVICE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Device removing contaminants from fluid or air.",
  },
  IFCFILTER: {
    supertype: "IFCFLOWTREATMENTDEVICE",
    attributes: [a("PredefinedType", "IfcFilterTypeEnum", true)],
    doc: "Air, water, or oil filter.",
  },
  IFCENERGYCONVERSIONDEVICE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENT",
    attributes: [],
    doc: "Equipment converting energy between thermal, mechanical, and electrical forms.",
  },
  IFCBOILER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcBoilerTypeEnum", true)],
    doc: "Hot water or steam boiler.",
  },
  IFCCHILLER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcChillerTypeEnum", true)],
    doc: "Chilled water refrigeration plant.",
  },
  IFCCOIL: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcCoilTypeEnum", true)],
    doc: "Heating or cooling heat-exchange coil.",
  },
  IFCHEATEXCHANGER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcHeatExchangerTypeEnum", true)],
    doc: "Plate or shell-and-tube heat exchanger.",
  },
  IFCHUMIDIFIER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcHumidifierTypeEnum", true)],
    doc: "Air humidification unit.",
  },
  IFCELECTRICAPPLIANCE: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcElectricApplianceTypeEnum", true)],
    doc: "Electrical appliance load.",
  },
  IFCSENSOR: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcSensorTypeEnum", true)],
    doc: "Temperature, humidity, pressure, occupancy, or smoke sensor.",
  },
  IFCACTUATOR: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcActuatorTypeEnum", true)],
    doc: "Electric or pneumatic valve/damper actuator.",
  },
  IFCALARM: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcAlarmTypeEnum", true)],
    doc: "Fire or building alarm device.",
  },
  IFCCONTROLLER: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcControllerTypeEnum", true)],
    doc: "DDC/PID control device.",
  },

  // ── Relationships ───────────────────────────────────────────────────────────
  IFCRELATIONSHIP: {
    supertype: "IFCROOT",
    abstract: true,
    attributes: [],
    doc: "Abstract generalization of all objectified relationships in IFC.",
  },
  IFCRELDECOMPOSES: {
    supertype: "IFCRELATIONSHIP",
    abstract: true,
    attributes: [],
    doc: "Generalizes whole/part decomposition relationships.",
  },
  IFCRELAGGREGATES: {
    supertype: "IFCRELDECOMPOSES",
    attributes: [a("RelatingObject", "IfcObjectDefinition"), a("RelatedObjects", "IfcObjectDefinition", false, true)],
    doc: "Whole-part aggregation relationship (e.g. Project -> Site -> Building -> Storey -> Space).",
  },
  IFCRELNESTS: {
    supertype: "IFCRELDECOMPOSES",
    attributes: [a("RelatingObject", "IfcObjectDefinition"), a("RelatedObjects", "IfcObjectDefinition", false, true)],
    doc: "Ordered nesting relationship (e.g. element -> distribution ports).",
  },
  IFCRELVOIDSELEMENT: {
    supertype: "IFCRELDECOMPOSES",
    attributes: [
      a("RelatingBuildingElement", "IfcElement"),
      a("RelatedOpeningElement", "IfcFeatureElementSubtraction"),
    ],
    doc: "Subtracts an opening element from a host building element.",
  },
  IFCRELPROJECTSELEMENT: {
    supertype: "IFCRELDECOMPOSES",
    attributes: [a("RelatingElement", "IfcElement"), a("RelatedFeatureElement", "IfcFeatureElementAddition")],
    doc: "Adds a projection feature onto a host element.",
  },
  IFCRELCONNECTS: {
    supertype: "IFCRELATIONSHIP",
    abstract: true,
    attributes: [],
    doc: "Abstract generalization of connectivity relationships between objects.",
  },
  IFCRELCONTAINEDINSPATIALSTRUCTURE: {
    supertype: "IFCRELCONNECTS",
    attributes: [a("RelatedElements", "IfcProduct", false, true), a("RelatingStructure", "IfcSpatialElement")],
    doc: "Assigns physical elements to the spatial structure element (storey, space, building, site) containing them.",
  },
  IFCRELFILLSELEMENT: {
    supertype: "IFCRELCONNECTS",
    attributes: [a("RelatingOpeningElement", "IfcOpeningElement"), a("RelatedBuildingElement", "IfcElement")],
    doc: "Links a filling element (door or window) to the opening it occupies.",
  },
  IFCRELSPACEBOUNDARY: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("RelatingSpace", "IfcSpaceBoundarySelect"),
      a("RelatedBuildingElement", "IfcElement", true),
      a("ConnectionGeometry", "IfcConnectionGeometry", true),
      a("PhysicalOrVirtualBoundary", "IfcPhysicalOrVirtualEnum"),
      a("InternalOrExternalBoundary", "IfcInternalOrExternalEnum"),
    ],
    doc: "Defines the physical or virtual thermal/spatial boundary between a space and a bounding element.",
  },
  IFCRELSPACEBOUNDARY1STLEVEL: {
    supertype: "IFCRELSPACEBOUNDARY",
    attributes: [a("ParentBoundary", "IfcRelSpaceBoundary1stLevel", true)],
    doc: "First-level space boundary without subdivision for adjacent spaces on the far side.",
  },
  IFCRELSPACEBOUNDARY2NDLEVEL: {
    supertype: "IFCRELSPACEBOUNDARY1STLEVEL",
    attributes: [a("CorrespondingBoundary", "IfcRelSpaceBoundary2ndLevel", true)],
    doc: "Second-level thermal space boundary paired with the opposite space boundary for energy simulation.",
  },
  IFCRELCONNECTSELEMENTS: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("ConnectionGeometry", "IfcConnectionGeometry", true),
      a("RelatingElement", "IfcElement"),
      a("RelatedElement", "IfcElement"),
    ],
    doc: "Connects two physical elements (e.g. wall-to-wall or beam-to-column).",
  },
  IFCRELCONNECTSWITHECCENTRICITY: {
    supertype: "IFCRELCONNECTSELEMENTS",
    attributes: [a("ConnectionConstraint", "IfcConnectionGeometry")],
    doc: "Structural connection with geometric eccentricity.",
  },
  IFCRELCONNECTSWITHREALIZINGELEMENTS: {
    supertype: "IFCRELCONNECTSELEMENTS",
    attributes: [a("RealizingElements", "IfcElement", false, true), a("ConnectionType", "IfcLabel", true)],
    doc: "Element connection mediated by fasteners or weld elements.",
  },
  IFCRELCONNECTSPORTS: {
    supertype: "IFCRELCONNECTS",
    attributes: [a("RelatingPort", "IfcPort"), a("RelatedPort", "IfcPort"), a("RealizingElement", "IfcElement", true)],
    doc: "Connects two MEP distribution ports logically/topologically.",
  },
  IFCRELCONNECTSPORTTOELEMENT: {
    supertype: "IFCRELCONNECTS",
    attributes: [a("RelatingPort", "IfcPort"), a("RelatedElement", "IfcDistributionElement")],
    doc: "Associates a distribution port with its owning MEP element.",
  },
  IFCRELCONNECTSSTRUCTURALMEMBER: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("RelatingStructuralMember", "IfcStructuralMember"),
      a("RelatedStructuralConnection", "IfcStructuralConnection"),
      a("AppliedCondition", "IfcBoundaryCondition", true),
      a("AdditionalConditions", "IfcStructuralConnectionCondition", true),
      a("SupportedLength", "IfcLengthMeasure", true),
      a("ConditionCoordinateSystem", "IfcAxis2Placement3D", true),
    ],
    doc: "Connects a structural analysis member to a structural node/support.",
  },
  IFCRELCONNECTSSTRUCTURALACTIVITY: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("RelatingElement", "IfcStructuralActivityAssignmentSelect"),
      a("RelatedStructuralActivity", "IfcStructuralActivity"),
    ],
    doc: "Assigns a structural load or reaction to a structural member or connection.",
  },
  IFCRELINTERFERESELEMENTS: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("RelatingElement", "IfcElement"),
      a("RelatedElement", "IfcElement"),
      a("InterferenceGeometry", "IfcConnectionGeometry", true),
      a("InterferenceType", "IfcIdentifier", true),
      a("ImpliedOrder", "IfcLogical"),
    ],
    doc: "Records physical interference or clash between two elements.",
  },
  IFCRELPOSITIONS: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("RelatingPositioningElement", "IfcPositioningElement"),
      a("RelatedProducts", "IfcProduct", false, true),
    ],
    doc: "IFC4X3 relationship positioning products relative to an alignment or grid.",
  },
  IFCRELDEFINES: {
    supertype: "IFCRELATIONSHIP",
    abstract: true,
    attributes: [],
    doc: "Abstract relationship assigning properties, types, or templates to objects.",
  },
  IFCRELDEFINESBYPROPERTIES: {
    supertype: "IFCRELDEFINES",
    attributes: [
      a("RelatedObjects", "IfcObjectDefinition", false, true),
      a("RelatingPropertyDefinition", "IfcPropertySetDefinitionSelect"),
    ],
    doc: "Assigns property sets (`IfcPropertySet`) or element quantities (`IfcElementQuantity`) to objects.",
  },
  IFCRELDEFINESBYTYPE: {
    supertype: "IFCRELDEFINES",
    attributes: [a("RelatedObjects", "IfcObject", false, true), a("RelatingType", "IfcTypeObject")],
    doc: "Links occurrence objects to their shared `IfcTypeObject` definition.",
  },
  IFCRELDEFINESBYOBJECT: {
    supertype: "IFCRELDEFINES",
    attributes: [a("RelatedObjects", "IfcObject", false, true), a("RelatingObject", "IfcObject")],
    doc: "Links occurrence objects to a declaring object.",
  },
  IFCRELASSIGNS: {
    supertype: "IFCRELATIONSHIP",
    abstract: true,
    attributes: [],
    doc: "Abstract assignment relationship.",
  },
  IFCRELASSIGNSTOGROUP: {
    supertype: "IFCRELASSIGNS",
    attributes: [
      a("RelatedObjects", "IfcObjectDefinition", false, true),
      a("RelatedObjectsType", "IfcObjectTypeEnum", true),
      a("RelatingGroup", "IfcGroup"),
    ],
    doc: "Assigns elements to an `IfcGroup`, `IfcZone`, `IfcSystem`, or `IfcDistributionSystem`.",
  },
  IFCRELASSIGNSTOPRODUCT: {
    supertype: "IFCRELASSIGNS",
    attributes: [
      a("RelatedObjects", "IfcObjectDefinition", false, true),
      a("RelatedObjectsType", "IfcObjectTypeEnum", true),
      a("RelatingProduct", "IfcProduct"),
    ],
    doc: "Assigns objects to a product.",
  },
  IFCRELASSOCIATES: {
    supertype: "IFCRELATIONSHIP",
    abstract: true,
    attributes: [a("RelatedObjects", "IfcDefinitionSelect", false, true)],
    doc: "Abstract relationship associating external information (materials, classifications, documents) with objects.",
  },
  IFCRELASSOCIATESMATERIAL: {
    supertype: "IFCRELASSOCIATES",
    attributes: [a("RelatingMaterial", "IfcMaterialSelect")],
    doc: "Associates a material, layer set, profile set, or constituent set with objects or types.",
  },
  IFCRELASSOCIATESCLASSIFICATION: {
    supertype: "IFCRELASSOCIATES",
    attributes: [a("RelatingClassification", "IfcClassificationSelect")],
    doc: "Associates a classification reference (Uniclass, OmniClass, MasterFormat) with objects.",
  },
  IFCRELASSOCIATESDOCUMENT: {
    supertype: "IFCRELASSOCIATES",
    attributes: [a("RelatingDocument", "IfcDocumentSelect")],
    doc: "Associates a document or specification reference with objects.",
  },
  IFCRELASSOCIATESLIBRARY: {
    supertype: "IFCRELASSOCIATES",
    attributes: [a("RelatingLibrary", "IfcLibrarySelect")],
    doc: "Associates an external library reference with objects.",
  },

  // ── Properties, Quantities & Classifications ────────────────────────────────
  IFCPROPERTYDEFINITION: {
    supertype: "IFCROOT",
    abstract: true,
    attributes: [],
    doc: "Generalization of all characteristics (property sets, quantities) assignable to objects.",
  },
  IFCPROPERTYSETDEFINITION: {
    supertype: "IFCPROPERTYDEFINITION",
    abstract: true,
    attributes: [],
    doc: "Abstract supertype for property sets and quantity sets.",
  },
  IFCPROPERTYSETTEMPLATE: {
    supertype: "IFCPROPERTYDEFINITION",
    attributes: [
      a("TemplateType", "IfcPropertySetTemplateTypeEnum", true),
      a("ApplicableEntity", "IfcIdentifier", true),
      a("HasPropertyTemplates", "IfcPropertyTemplate", false, true),
    ],
    doc: "Template defining expected properties in a property set.",
  },
  IFCPROPERTYSET: {
    supertype: "IFCPROPERTYSETDEFINITION",
    attributes: [a("HasProperties", "IfcProperty", false, true)],
    doc: "Container holding named property instances (`Pset_*`).",
  },
  IFCELEMENTQUANTITY: {
    supertype: "IFCPROPERTYSETDEFINITION",
    attributes: [a("MethodOfMeasurement", "IfcLabel", true), a("Quantities", "IfcPhysicalQuantity", false, true)],
    doc: "Container holding base physical quantities (`Qto_*`).",
  },
  IFCPROPERTY: {
    abstract: true,
    attributes: [a("Name", "IfcIdentifier"), a("Description", "IfcText", true)],
    doc: "Abstract generalization of all property types.",
  },
  IFCSIMPLEPROPERTY: {
    supertype: "IFCPROPERTY",
    abstract: true,
    attributes: [],
    doc: "Abstract single-valued, enumerated, bounded, list, table, or reference property.",
  },
  IFCPROPERTYSINGLEVALUE: {
    supertype: "IFCSIMPLEPROPERTY",
    attributes: [a("NominalValue", "IfcValue", true), a("Unit", "IfcUnit", true)],
    doc: "Property with a single typed nominal value and optional unit.",
  },
  IFCPROPERTYENUMERATEDVALUE: {
    supertype: "IFCSIMPLEPROPERTY",
    attributes: [
      a("EnumerationValues", "IfcValue", true, true),
      a("EnumerationReference", "IfcPropertyEnumeration", true),
    ],
    doc: "Property whose value is chosen from an enumeration.",
  },
  IFCPROPERTYBOUNDEDVALUE: {
    supertype: "IFCSIMPLEPROPERTY",
    attributes: [
      a("UpperBoundValue", "IfcValue", true),
      a("LowerBoundValue", "IfcValue", true),
      a("Unit", "IfcUnit", true),
      a("SetPointValue", "IfcValue", true),
    ],
    doc: "Property defined by upper/lower bounds and optional setpoint.",
  },
  IFCPROPERTYLISTVALUE: {
    supertype: "IFCSIMPLEPROPERTY",
    attributes: [a("ListValues", "IfcValue", true, true), a("Unit", "IfcUnit", true)],
    doc: "Property holding an ordered list of values.",
  },
  IFCPROPERTYTABLEVALUE: {
    supertype: "IFCSIMPLEPROPERTY",
    attributes: [
      a("DefiningValues", "IfcValue", true, true),
      a("DefinedValues", "IfcValue", true, true),
      a("Expression", "IfcText", true),
      a("DefiningUnit", "IfcUnit", true),
      a("DefinedUnit", "IfcUnit", true),
      a("CurveInterpolation", "IfcCurveInterpolationEnum", true),
    ],
    doc: "Property holding a 1D lookup table of defining vs defined values.",
  },
  IFCPROPERTYREFERENCEVALUE: {
    supertype: "IFCSIMPLEPROPERTY",
    attributes: [a("UsageName", "IfcText", true), a("PropertyReference", "IfcObjectReferenceSelect", true)],
    doc: "Property referencing another IFC resource entity.",
  },
  IFCPROPERTYENUMERATION: {
    attributes: [a("Name", "IfcLabel"), a("EnumerationValues", "IfcValue", false, true), a("Unit", "IfcUnit", true)],
    doc: "Named list of allowed values for an enumerated property.",
  },
  IFCCOMPLEXPROPERTY: {
    supertype: "IFCPROPERTY",
    attributes: [a("UsageName", "IfcIdentifier", true), a("HasProperties", "IfcProperty", false, true)],
    doc: "Nested container of sub-properties.",
  },
  IFCPHYSICALQUANTITY: {
    abstract: true,
    attributes: [a("Name", "IfcLabel"), a("Description", "IfcText", true)],
    doc: "Abstract physical quantity.",
  },
  IFCPHYSICALSIMPLEQUANTITY: {
    supertype: "IFCPHYSICALQUANTITY",
    abstract: true,
    attributes: [a("Unit", "IfcNamedUnit", true)],
    doc: "Abstract simple physical quantity with optional unit.",
  },
  IFCQUANTITYLENGTH: {
    supertype: "IFCPHYSICALSIMPLEQUANTITY",
    attributes: [a("LengthValue", "IfcLengthMeasure"), a("Formula", "IfcLabel", true)],
    doc: "Physical length quantity (e.g. Height, Width, Length).",
  },
  IFCQUANTITYAREA: {
    supertype: "IFCPHYSICALSIMPLEQUANTITY",
    attributes: [a("AreaValue", "IfcAreaMeasure"), a("Formula", "IfcLabel", true)],
    doc: "Physical area quantity (e.g. NetFloorArea, GrossArea).",
  },
  IFCQUANTITYVOLUME: {
    supertype: "IFCPHYSICALSIMPLEQUANTITY",
    attributes: [a("VolumeValue", "IfcVolumeMeasure"), a("Formula", "IfcLabel", true)],
    doc: "Physical volume quantity (e.g. NetVolume, GrossVolume).",
  },
  IFCQUANTITYCOUNT: {
    supertype: "IFCPHYSICALSIMPLEQUANTITY",
    attributes: [a("CountValue", "IfcCountMeasure"), a("Formula", "IfcLabel", true)],
    doc: "Discrete count quantity.",
  },
  IFCQUANTITYWEIGHT: {
    supertype: "IFCPHYSICALSIMPLEQUANTITY",
    attributes: [a("WeightValue", "IfcMassMeasure"), a("Formula", "IfcLabel", true)],
    doc: "Physical mass/weight quantity.",
  },
  IFCQUANTITYTIME: {
    supertype: "IFCPHYSICALSIMPLEQUANTITY",
    attributes: [a("TimeValue", "IfcTimeMeasure"), a("Formula", "IfcLabel", true)],
    doc: "Physical time duration quantity.",
  },
  IFCPHYSICALCOMPLEXQUANTITY: {
    supertype: "IFCPHYSICALQUANTITY",
    attributes: [
      a("HasQuantities", "IfcPhysicalQuantity", false, true),
      a("Discrimination", "IfcLabel"),
      a("Quality", "IfcLabel", true),
      a("Usage", "IfcLabel", true),
    ],
    doc: "Grouped set of physical quantities.",
  },
  IFCEXTERNALREFERENCE: {
    abstract: true,
    attributes: [
      a("Location", "IfcURIReference", true),
      a("Identification", "IfcIdentifier", true),
      a("Name", "IfcLabel", true),
    ],
    doc: "Reference to an external classification, document, or library.",
  },
  IFCCLASSIFICATION: {
    attributes: [
      a("Source", "IfcLabel", true),
      a("Edition", "IfcLabel", true),
      a("EditionDate", "IfcDate", true),
      a("Name", "IfcLabel"),
      a("Description", "IfcText", true),
      a("Location", "IfcURIReference", true),
      a("ReferenceTokens", "IfcIdentifier", true, true),
    ],
    doc: "Classification system definition (e.g. Uniclass 2015, OmniClass, MasterFormat).",
  },
  IFCCLASSIFICATIONREFERENCE: {
    supertype: "IFCEXTERNALREFERENCE",
    attributes: [
      a("ReferencedSource", "IfcClassificationReferenceSelect", true),
      a("Description", "IfcText", true),
      a("Sort", "IfcIdentifier", true),
    ],
    doc: "Specific classification item code and title within an `IfcClassification`.",
  },
  IFCDOCUMENTINFORMATION: {
    attributes: [
      a("Identification", "IfcIdentifier"),
      a("Name", "IfcLabel"),
      a("Description", "IfcText", true),
      a("Location", "IfcURIReference", true),
      a("Purpose", "IfcText", true),
      a("IntendedUse", "IfcText", true),
      a("Scope", "IfcText", true),
      a("Revision", "IfcLabel", true),
    ],
    doc: "Metadata about an external specification or drawing document.",
  },
  IFCDOCUMENTREFERENCE: {
    supertype: "IFCEXTERNALREFERENCE",
    attributes: [a("Description", "IfcText", true), a("ReferencedDocument", "IfcDocumentInformation", true)],
    doc: "Reference to a section or sheet of an external document.",
  },

  // ── Geometry, Placements, Profiles & Representations ────────────────────────
  IFCREPRESENTATIONITEM: {
    abstract: true,
    attributes: [],
    doc: "Abstract base of geometric and topological representation items.",
  },
  IFCGEOMETRICREPRESENTATIONITEM: {
    supertype: "IFCREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract base of geometric items defined in a coordinate space.",
  },
  IFCTOPOLOGICALREPRESENTATIONITEM: {
    supertype: "IFCREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract base of topological items (shells, faces, loops, edges, vertices).",
  },
  IFCPLACEMENT: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [a("Location", "IfcPoint")],
    doc: "Abstract coordinate system placement.",
  },
  IFCAXIS1PLACEMENT: {
    supertype: "IFCPLACEMENT",
    attributes: [a("Axis", "IfcDirection", true)],
    doc: "Placement defining an origin and single Z-axis direction.",
  },
  IFCAXIS2PLACEMENT2D: {
    supertype: "IFCPLACEMENT",
    attributes: [a("RefDirection", "IfcDirection", true)],
    doc: "2D coordinate system defined by origin point and X-axis reference direction.",
  },
  IFCAXIS2PLACEMENT3D: {
    supertype: "IFCPLACEMENT",
    attributes: [a("Axis", "IfcDirection", true), a("RefDirection", "IfcDirection", true)],
    doc: "3D coordinate system defined by origin point, Z-axis (`Axis`), and X-axis (`RefDirection`).",
  },
  IFCAXIS2PLACEMENTLINEAR: {
    supertype: "IFCPLACEMENT",
    attributes: [a("Axis", "IfcDirection", true), a("RefDirection", "IfcDirection", true)],
    doc: "IFC4X3 placement along a linear curve.",
  },
  IFCOBJECTPLACEMENT: {
    abstract: true,
    attributes: [],
    doc: "Abstract placement of a product in space.",
  },
  IFCLOCALPLACEMENT: {
    supertype: "IFCOBJECTPLACEMENT",
    attributes: [a("PlacementRelTo", "IfcObjectPlacement", true), a("RelativePlacement", "IfcAxis2Placement")],
    doc: "Relative local coordinate placement chained via `PlacementRelTo`.",
  },
  IFCGRIDPLACEMENT: {
    supertype: "IFCOBJECTPLACEMENT",
    attributes: [
      a("PlacementLocation", "IfcVirtualGridIntersection"),
      a("PlacementRefDirection", "IfcGridPlacementDirectionSelect", true),
    ],
    doc: "Placement relative to structural grid intersections.",
  },
  IFCLINEARPLACEMENT: {
    supertype: "IFCOBJECTPLACEMENT",
    attributes: [
      a("PlacementRelTo", "IfcObjectPlacement", true),
      a("RelativePlacement", "IfcAxis2PlacementLinear"),
      a("CartesianPosition", "IfcAxis2Placement3D", true),
    ],
    doc: "IFC4X3 placement along a linear positioning element (alignment).",
  },
  IFCREPRESENTATION: {
    abstract: true,
    attributes: [
      a("ContextOfItems", "IfcRepresentationContext"),
      a("RepresentationIdentifier", "IfcLabel", true),
      a("RepresentationType", "IfcLabel", true),
      a("Items", "IfcRepresentationItem", false, true),
    ],
    doc: "Abstract representation grouping geometry items under a context.",
  },
  IFCSHAPEMODEL: {
    supertype: "IFCREPRESENTATION",
    abstract: true,
    attributes: [],
    doc: "Abstract shape or topology representation.",
  },
  IFCSHAPEREPRESENTATION: {
    supertype: "IFCSHAPEMODEL",
    attributes: [],
    doc: "Geometric shape representation of a product (e.g. 'Body', 'Axis', 'FootPrint').",
  },
  IFCTOPOLOGYREPRESENTATION: {
    supertype: "IFCSHAPEMODEL",
    attributes: [],
    doc: "Topological representation for structural analysis.",
  },
  IFCPRODUCTREPRESENTATION: {
    abstract: true,
    attributes: [
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("Representations", "IfcRepresentation", false, true),
    ],
    doc: "Container of representations attached to a product.",
  },
  IFCPRODUCTDEFINITIONSHAPE: {
    supertype: "IFCPRODUCTREPRESENTATION",
    attributes: [],
    doc: "Product shape representation container holding `IfcShapeRepresentation` items.",
  },
  IFCMATERIALDEFINITIONREPRESENTATION: {
    supertype: "IFCPRODUCTREPRESENTATION",
    attributes: [a("RepresentedMaterial", "IfcMaterial")],
    doc: "Presentation/style representation of a material.",
  },
  IFCREPRESENTATIONCONTEXT: {
    abstract: true,
    attributes: [a("ContextIdentifier", "IfcLabel", true), a("ContextType", "IfcLabel", true)],
    doc: "Coordinate context for representations.",
  },
  IFCGEOMETRICREPRESENTATIONCONTEXT: {
    supertype: "IFCREPRESENTATIONCONTEXT",
    attributes: [
      a("CoordinateSpaceDimension", "IfcDimensionCount"),
      a("Precision", "IfcReal", true),
      a("WorldCoordinateSystem", "IfcAxis2Placement"),
      a("TrueNorth", "IfcDirection", true),
    ],
    doc: "3D or 2D geometric coordinate context with precision and world origin.",
  },
  IFCGEOMETRICREPRESENTATIONSUBCONTEXT: {
    supertype: "IFCGEOMETRICREPRESENTATIONCONTEXT",
    attributes: [
      a("ParentContext", "IfcGeometricRepresentationContext"),
      a("TargetScale", "IfcPositiveRatioMeasure", true),
      a("TargetView", "IfcGeometricProjectionEnum"),
      a("UserDefinedTargetView", "IfcLabel", true),
    ],
    doc: "Subcontext for specific views (Plan, Elevation, Model, Clearance).",
  },
  IFCREPRESENTATIONMAP: {
    attributes: [a("MappingOrigin", "IfcAxis2Placement"), a("MappedRepresentation", "IfcRepresentation")],
    doc: "Reusable instanced geometry definition referenced by `IfcMappedItem`.",
  },
  IFCMAPPEDITEM: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [a("MappingSource", "IfcRepresentationMap"), a("MappingTarget", "IfcCartesianTransformationOperator")],
    doc: "Instanced geometric occurrence transforming an `IfcRepresentationMap`.",
  },
  IFCPOINT: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract point in 2D or 3D space.",
  },
  IFCCARTESIANPOINT: {
    supertype: "IFCPOINT",
    attributes: [a("Coordinates", "IfcLengthMeasure", false, true)],
    doc: "2D or 3D point defined by Cartesian coordinates `(x, y)` or `(x, y, z)`.",
  },
  IFCPOINTBYDISTANCEEXPRESSION: {
    supertype: "IFCPOINT",
    attributes: [
      a("DistanceAlong", "IfcCurveMeasureSelect"),
      a("OffsetLateral", "IfcLengthMeasure", true),
      a("OffsetVertical", "IfcLengthMeasure", true),
      a("OffsetLongitudinal", "IfcLengthMeasure", true),
      a("BasisCurve", "IfcCurve"),
    ],
    doc: "IFC4X3 point defined by stationing distance and offsets along a basis curve.",
  },
  IFCDIRECTION: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [a("DirectionRatios", "IfcReal", false, true)],
    doc: "Unit or non-unit direction vector `(dx, dy)` or `(dx, dy, dz)`.",
  },
  IFCVECTOR: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [a("Orientation", "IfcDirection"), a("Magnitude", "IfcLengthMeasure")],
    doc: "Vector with direction and magnitude.",
  },
  IFCCURVE: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract parametric curve.",
  },
  IFCLINE: {
    supertype: "IFCCURVE",
    attributes: [a("Pnt", "IfcCartesianPoint"), a("Dir", "IfcVector")],
    doc: "Unbounded straight line defined by point and vector.",
  },
  IFCPOLYLINE: {
    supertype: "IFCCURVE",
    attributes: [a("Points", "IfcCartesianPoint", false, true)],
    doc: "Piecewise linear curve defined by a list of Cartesian points.",
  },
  IFCINDEXEDPOLYCURVE: {
    supertype: "IFCCURVE",
    attributes: [
      a("Points", "IfcCartesianPointList"),
      a("Segments", "IfcSegmentIndexSelect", true, true),
      a("SelfIntersect", "IfcBoolean", true),
    ],
    doc: "Compact curve referencing a point list with line and arc segments.",
  },
  IFCCONIC: {
    supertype: "IFCCURVE",
    abstract: true,
    attributes: [a("Position", "IfcAxis2Placement")],
    doc: "Abstract conic section curve.",
  },
  IFCCIRCLE: {
    supertype: "IFCCONIC",
    attributes: [a("Radius", "IfcPositiveLengthMeasure")],
    doc: "Circle in 2D or 3D defined by placement and radius.",
  },
  IFCELLIPSE: {
    supertype: "IFCCONIC",
    attributes: [a("SemiAxis1", "IfcPositiveLengthMeasure"), a("SemiAxis2", "IfcPositiveLengthMeasure")],
    doc: "Ellipse defined by placement and two semi-axes.",
  },
  IFCTRIMMEDCURVE: {
    supertype: "IFCCURVE",
    attributes: [
      a("BasisCurve", "IfcCurve"),
      a("Trim1", "IfcTrimmingSelect", false, true),
      a("Trim2", "IfcTrimmingSelect", false, true),
      a("SenseAgreement", "IfcBoolean"),
      a("MasterRepresentation", "IfcTrimmingPreference"),
    ],
    doc: "Curve bounded by two trimming parameters or points.",
  },
  IFCCOMPOSITECURVE: {
    supertype: "IFCCURVE",
    attributes: [a("Segments", "IfcSegment", false, true), a("SelfIntersect", "IfcLogical")],
    doc: "Continuous chain of curve segments.",
  },
  IFCCOMPOSITECURVESEGMENT: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [a("Transition", "IfcTransitionCode"), a("SameSense", "IfcBoolean"), a("ParentCurve", "IfcCurve")],
    doc: "Segment within an `IfcCompositeCurve`.",
  },
  IFCBSPLINECURVE: {
    supertype: "IFCCURVE",
    abstract: true,
    attributes: [
      a("Degree", "IfcInteger"),
      a("ControlPointsList", "IfcCartesianPoint", false, true),
      a("CurveForm", "IfcBSplineCurveForm"),
      a("ClosedCurve", "IfcLogical"),
      a("SelfIntersect", "IfcLogical"),
    ],
    doc: "Abstract B-spline curve.",
  },
  IFCBSPLINECURVEWITHKNOTS: {
    supertype: "IFCBSPLINECURVE",
    attributes: [
      a("KnotMultiplicities", "IfcInteger", false, true),
      a("Knots", "IfcParameterValue", false, true),
      a("KnotSpec", "IfcKnotType"),
    ],
    doc: "Explicitly parameterized B-spline curve with knot vector.",
  },
  IFCSURFACE: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract parametric surface.",
  },
  IFCELEMENTARYSURFACE: {
    supertype: "IFCSURFACE",
    abstract: true,
    attributes: [a("Position", "IfcAxis2Placement3D")],
    doc: "Abstract elementary analytic surface.",
  },
  IFCPLANE: {
    supertype: "IFCELEMENTARYSURFACE",
    attributes: [],
    doc: "Unbounded planar surface.",
  },
  IFCCURVEBOUNDEDPLANE: {
    supertype: "IFCSURFACE",
    attributes: [
      a("BasisSurface", "IfcPlane"),
      a("OuterBoundary", "IfcCurve"),
      a("InnerBoundaries", "IfcCurve", false, true),
    ],
    doc: "Planar face trimmed by outer and optional inner boundary curves.",
  },
  IFCCONNECTIONSURFACEGEOMETRY: {
    attributes: [
      a("SurfaceOnRelatingElement", "IfcSurfaceOrFaceSurface"),
      a("SurfaceOnRelatedElement", "IfcSurfaceOrFaceSurface", true),
    ],
    doc: "Surface geometry describing a space boundary or element interface.",
  },
  IFCSOLIDMODEL: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract 3D solid geometry model.",
  },
  IFCSWEPTAREASOLID: {
    supertype: "IFCSOLIDMODEL",
    abstract: true,
    attributes: [a("SweptArea", "IfcProfileDef"), a("Position", "IfcAxis2Placement3D", true)],
    doc: "Abstract solid created by sweeping a 2D profile.",
  },
  IFCEXTRUDEDAREASOLID: {
    supertype: "IFCSWEPTAREASOLID",
    attributes: [a("ExtrudedDirection", "IfcDirection"), a("Depth", "IfcPositiveLengthMeasure")],
    doc: "Solid created by linear extrusion of a 2D `IfcProfileDef` along `ExtrudedDirection` by `Depth`.",
  },
  IFCEXTRUDEDAREASOLIDTAPERED: {
    supertype: "IFCEXTRUDEDAREASOLID",
    attributes: [a("EndSweptArea", "IfcProfileDef")],
    doc: "Tapered extruded solid interpolating between start and end profiles.",
  },
  IFCREVOLVEDAREASOLID: {
    supertype: "IFCSWEPTAREASOLID",
    attributes: [a("Axis", "IfcAxis1Placement"), a("Angle", "IfcPlaneAngleMeasure")],
    doc: "Solid of revolution formed by rotating a 2D profile around an axis.",
  },
  IFCSWEPTDISKSOLID: {
    supertype: "IFCSOLIDMODEL",
    attributes: [
      a("Directrix", "IfcCurve"),
      a("Radius", "IfcPositiveLengthMeasure"),
      a("InnerRadius", "IfcPositiveLengthMeasure", true),
      a("StartParam", "IfcParameterValue", true),
      a("EndParam", "IfcParameterValue", true),
    ],
    doc: "Solid pipe or rod swept along a 3D directrix curve.",
  },
  IFCSURFACECURVESWEPTAREASOLID: {
    supertype: "IFCSWEPTAREASOLID",
    attributes: [
      a("Directrix", "IfcCurve"),
      a("StartParam", "IfcParameterValue", true),
      a("EndParam", "IfcParameterValue", true),
      a("ReferenceSurface", "IfcSurface"),
    ],
    doc: "Solid swept along a 3D curve while orienting to a reference surface.",
  },
  IFCMANIFOLDSOLIDBREP: {
    supertype: "IFCSOLIDMODEL",
    abstract: true,
    attributes: [a("Outer", "IfcClosedShell")],
    doc: "Abstract manifold boundary-representation solid.",
  },
  IFCFACETEDBREP: {
    supertype: "IFCMANIFOLDSOLIDBREP",
    attributes: [],
    doc: "Polyhedral B-Rep solid bounded by planar faces.",
  },
  IFCFACETEDBREPWITHVOIDS: {
    supertype: "IFCFACETEDBREP",
    attributes: [a("Voids", "IfcClosedShell", false, true)],
    doc: "Faceted B-Rep solid with internal void shells.",
  },
  IFCADVANCEDBREP: {
    supertype: "IFCMANIFOLDSOLIDBREP",
    attributes: [],
    doc: "NURBS and analytic B-Rep solid.",
  },
  IFCTESSELLATEDITEM: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract tessellated geometry item.",
  },
  IFCTESSELLATEDFACESET: {
    supertype: "IFCTESSELLATEDITEM",
    abstract: true,
    attributes: [a("Coordinates", "IfcCartesianPointList3D")],
    doc: "Abstract tessellated mesh referencing a 3D point list.",
  },
  IFCTRIANGULATEDFACESET: {
    supertype: "IFCTESSELLATEDFACESET",
    attributes: [
      a("Normals", "IfcParameterValue", true, true),
      a("Closed", "IfcBoolean", true),
      a("CoordIndex", "IfcPositiveInteger", false, true),
      a("PnIndex", "IfcPositiveInteger", true, true),
    ],
    doc: "Indexed triangle mesh geometry representation.",
  },
  IFCPOLYGONALFACESET: {
    supertype: "IFCTESSELLATEDFACESET",
    attributes: [
      a("Closed", "IfcBoolean", true),
      a("Faces", "IfcIndexedPolygonalFace", false, true),
      a("PnIndex", "IfcPositiveInteger", true, true),
    ],
    doc: "Indexed polygonal mesh geometry representation.",
  },
  IFCBOOLEANRESULT: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [
      a("Operator", "IfcBooleanOperator"),
      a("FirstOperand", "IfcBooleanOperand"),
      a("SecondOperand", "IfcBooleanOperand"),
    ],
    doc: "Constructive solid geometry (CSG) boolean union, intersection, or difference.",
  },
  IFCBOOLEANCLIPPINGRESULT: {
    supertype: "IFCBOOLEANRESULT",
    attributes: [],
    doc: "CSG difference clipping a solid with a half-space solid.",
  },
  IFCHALFSPACESOLID: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [a("BaseSurface", "IfcSurface"), a("AgreementFlag", "IfcBoolean")],
    doc: "Infinite half-space solid defined by a separating plane.",
  },
  IFCPOLYGONALBOUNDEDHALFSPACE: {
    supertype: "IFCHALFSPACESOLID",
    attributes: [a("Position", "IfcAxis2Placement3D"), a("PolygonalBoundary", "IfcBoundedCurve")],
    doc: "Half-space solid bounded laterally by a polygonal prism.",
  },
  IFCCSGPRIMITIVE3D: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [a("Position", "IfcAxis2Placement3D")],
    doc: "Abstract 3D CSG solid primitive.",
  },
  IFCBLOCK: {
    supertype: "IFCCSGPRIMITIVE3D",
    attributes: [
      a("XLength", "IfcPositiveLengthMeasure"),
      a("YLength", "IfcPositiveLengthMeasure"),
      a("ZLength", "IfcPositiveLengthMeasure"),
    ],
    doc: "Axis-aligned rectangular CSG box primitive.",
  },
  IFCSPHERE: {
    supertype: "IFCCSGPRIMITIVE3D",
    attributes: [a("Radius", "IfcPositiveLengthMeasure")],
    doc: "Sphere CSG primitive.",
  },
  IFCRIGHTCIRCULARCYLINDER: {
    supertype: "IFCCSGPRIMITIVE3D",
    attributes: [a("Height", "IfcPositiveLengthMeasure"), a("Radius", "IfcPositiveLengthMeasure")],
    doc: "Right circular cylinder CSG primitive.",
  },
  IFCPROFILEDEF: {
    abstract: true,
    attributes: [a("ProfileType", "IfcProfileTypeEnum"), a("ProfileName", "IfcLabel", true)],
    doc: "Abstract 2D cross-section profile definition.",
  },
  IFCPARAMETERIZEDPROFILEDEF: {
    supertype: "IFCPROFILEDEF",
    abstract: true,
    attributes: [a("Position", "IfcAxis2Placement2D", true)],
    doc: "Abstract parametric 2D profile with local 2D placement.",
  },
  IFCRECTANGLEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [a("XDim", "IfcPositiveLengthMeasure"), a("YDim", "IfcPositiveLengthMeasure")],
    doc: "Solid rectangular cross-section profile (`XDim` x `YDim`).",
  },
  IFCRECTANGLEHOLLOWPROFILEDEF: {
    supertype: "IFCRECTANGLEPROFILEDEF",
    attributes: [
      a("WallThickness", "IfcPositiveLengthMeasure"),
      a("InnerFilletRadius", "IfcNonNegativeLengthMeasure", true),
      a("OuterFilletRadius", "IfcNonNegativeLengthMeasure", true),
    ],
    doc: "Hollow rectangular tube (RHS/SHS) cross-section profile.",
  },
  IFCCIRCLEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [a("Radius", "IfcPositiveLengthMeasure")],
    doc: "Solid circular cross-section profile.",
  },
  IFCCIRCLEHOLLOWPROFILEDEF: {
    supertype: "IFCCIRCLEPROFILEDEF",
    attributes: [a("WallThickness", "IfcPositiveLengthMeasure")],
    doc: "Hollow circular pipe/tube (CHS) cross-section profile.",
  },
  IFCISHAPEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [
      a("OverallWidth", "IfcPositiveLengthMeasure"),
      a("OverallDepth", "IfcPositiveLengthMeasure"),
      a("WebThickness", "IfcPositiveLengthMeasure"),
      a("FlangeThickness", "IfcPositiveLengthMeasure"),
      a("FilletRadius", "IfcNonNegativeLengthMeasure", true),
      a("FlangeEdgeRadius", "IfcNonNegativeLengthMeasure", true),
      a("FlangeSlope", "IfcPlaneAngleMeasure", true),
    ],
    doc: "Structural I-beam / wide-flange cross-section profile.",
  },
  IFCLSHAPEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [
      a("Depth", "IfcPositiveLengthMeasure"),
      a("Width", "IfcPositiveLengthMeasure", true),
      a("Thickness", "IfcPositiveLengthMeasure"),
      a("FilletRadius", "IfcNonNegativeLengthMeasure", true),
      a("EdgeRadius", "IfcNonNegativeLengthMeasure", true),
      a("LegSlope", "IfcPlaneAngleMeasure", true),
    ],
    doc: "Structural L-angle cross-section profile.",
  },
  IFCTSHAPEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [
      a("Depth", "IfcPositiveLengthMeasure"),
      a("FlangeWidth", "IfcPositiveLengthMeasure"),
      a("WebThickness", "IfcPositiveLengthMeasure"),
      a("FlangeThickness", "IfcPositiveLengthMeasure"),
      a("FilletRadius", "IfcNonNegativeLengthMeasure", true),
      a("FlangeEdgeRadius", "IfcNonNegativeLengthMeasure", true),
      a("WebEdgeRadius", "IfcNonNegativeLengthMeasure", true),
      a("WebSlope", "IfcPlaneAngleMeasure", true),
      a("FlangeSlope", "IfcPlaneAngleMeasure", true),
    ],
    doc: "Structural T-section profile.",
  },
  IFCUSHAPEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [
      a("Depth", "IfcPositiveLengthMeasure"),
      a("FlangeWidth", "IfcPositiveLengthMeasure"),
      a("WebThickness", "IfcPositiveLengthMeasure"),
      a("FlangeThickness", "IfcPositiveLengthMeasure"),
      a("FilletRadius", "IfcNonNegativeLengthMeasure", true),
      a("EdgeRadius", "IfcNonNegativeLengthMeasure", true),
      a("FlangeSlope", "IfcPlaneAngleMeasure", true),
    ],
    doc: "Structural U-channel cross-section profile.",
  },
  IFCZSHAPEPROFILEDEF: {
    supertype: "IFCPARAMETERIZEDPROFILEDEF",
    attributes: [
      a("Depth", "IfcPositiveLengthMeasure"),
      a("FlangeWidth", "IfcPositiveLengthMeasure"),
      a("WebThickness", "IfcPositiveLengthMeasure"),
      a("FlangeThickness", "IfcPositiveLengthMeasure"),
      a("FilletRadius", "IfcNonNegativeLengthMeasure", true),
      a("EdgeRadius", "IfcNonNegativeLengthMeasure", true),
    ],
    doc: "Structural Z-purlin cross-section profile.",
  },
  IFCARBITRARYCLOSEDPROFILEDEF: {
    supertype: "IFCPROFILEDEF",
    attributes: [a("OuterCurve", "IfcCurve")],
    doc: "2D profile bounded by a closed outer curve.",
  },
  IFCARBITRARYPROFILEDEFWITHVOIDS: {
    supertype: "IFCARBITRARYCLOSEDPROFILEDEF",
    attributes: [a("InnerCurves", "IfcCurve", false, true)],
    doc: "2D closed profile with internal holes.",
  },
  IFCCOMPOSITEPROFILEDEF: {
    supertype: "IFCPROFILEDEF",
    attributes: [a("Profiles", "IfcProfileDef", false, true), a("Label", "IfcLabel", true)],
    doc: "Profile composed of multiple sub-profiles.",
  },
  IFCCONNECTEDFACESET: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [a("CfsFaces", "IfcFace", false, true)],
    doc: "Connected set of topological faces.",
  },
  IFCCLOSEDSHELL: {
    supertype: "IFCCONNECTEDFACESET",
    attributes: [],
    doc: "Closed manifold shell enclosing a finite volume.",
  },
  IFCOPENSHELL: {
    supertype: "IFCCONNECTEDFACESET",
    attributes: [],
    doc: "Open topological shell.",
  },
  IFCFACE: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [a("Bounds", "IfcFaceBound", false, true)],
    doc: "Topological face bounded by one or more face bounds.",
  },
  IFCFACEBOUND: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [a("Bound", "IfcLoop"), a("Orientation", "IfcBoolean")],
    doc: "Topological boundary loop of a face.",
  },
  IFCFACEOUTERBOUND: {
    supertype: "IFCFACEBOUND",
    attributes: [],
    doc: "Outer boundary loop of a topological face.",
  },
  IFCPOLYLOOP: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [a("Polygon", "IfcCartesianPoint", false, true)],
    doc: "Closed polygonal topological loop.",
  },
  IFCCARTESIANPOINTLIST: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract list of Cartesian points.",
  },
  IFCCARTESIANPOINTLIST2D: {
    supertype: "IFCCARTESIANPOINTLIST",
    attributes: [a("CoordList", "IfcLengthMeasure", false, true), a("TagList", "IfcLabel", true, true)],
    doc: "Packed list of 2D coordinates.",
  },
  IFCCARTESIANPOINTLIST3D: {
    supertype: "IFCCARTESIANPOINTLIST",
    attributes: [a("CoordList", "IfcLengthMeasure", false, true), a("TagList", "IfcLabel", true, true)],
    doc: "Packed list of 3D coordinates.",
  },
  IFCSTYLEDITEM: {
    supertype: "IFCREPRESENTATIONITEM",
    attributes: [
      a("Item", "IfcRepresentationItem", true),
      a("Styles", "IfcStyleAssignmentSelect", false, true),
      a("Name", "IfcLabel", true),
    ],
    doc: "Associates visual surface/curve styles with a geometric representation item.",
  },
  IFCSURFACESTYLE: {
    attributes: [
      a("Name", "IfcLabel", true),
      a("Side", "IfcSurfaceSide"),
      a("Styles", "IfcSurfaceStyleElementSelect", false, true),
    ],
    doc: "Visual presentation style for surfaces.",
  },
  IFCSURFACESTYLESHADING: {
    attributes: [a("SurfaceColour", "IfcColourRgb"), a("Transparency", "IfcNormalisedRatioMeasure", true)],
    doc: "Surface base RGB color and transparency.",
  },
  IFCSURFACESTYLERENDERING: {
    supertype: "IFCSURFACESTYLESHADING",
    attributes: [
      a("DiffuseColour", "IfcColourOrFactor", true),
      a("TransmissionColour", "IfcColourOrFactor", true),
      a("DiffuseTransmissionColour", "IfcColourOrFactor", true),
      a("ReflectionColour", "IfcColourOrFactor", true),
      a("SpecularColour", "IfcColourOrFactor", true),
      a("SpecularHighlight", "IfcSpecularHighlightSelect", true),
      a("ReflectanceMethod", "IfcReflectanceMethodEnum"),
    ],
    doc: "Physically based surface rendering parameters.",
  },
  IFCCOLOURRGB: {
    attributes: [
      a("Name", "IfcLabel", true),
      a("Red", "IfcNormalisedRatioMeasure"),
      a("Green", "IfcNormalisedRatioMeasure"),
      a("Blue", "IfcNormalisedRatioMeasure"),
    ],
    doc: "Normalized RGB color `[0..1]`.",
  },
  IFCGRID: {
    supertype: "IFCPOSITIONINGELEMENT",
    attributes: [
      a("UAxes", "IfcGridAxis", false, true),
      a("VAxes", "IfcGridAxis", false, true),
      a("WAxes", "IfcGridAxis", true, true),
      a("PredefinedType", "IfcGridTypeEnum", true),
    ],
    doc: "Structural column/wall reference grid.",
  },
  IFCGRIDAXIS: {
    attributes: [a("AxisTag", "IfcLabel", true), a("AxisCurve", "IfcCurve"), a("SameSense", "IfcBoolean")],
    doc: "Single labeled axis line in an `IfcGrid`.",
  },

  // ── Units, Materials, OwnerHistory & Actors ─────────────────────────────────
  IFCUNITASSIGNMENT: {
    attributes: [a("Units", "IfcUnit", false, true)],
    doc: "Set of project measurement units assigned on `IfcProject.UnitsInContext`.",
  },
  IFCNAMEDUNIT: {
    abstract: true,
    attributes: [a("Dimensions", "IfcDimensionalExponents"), a("UnitType", "IfcUnitEnum")],
    doc: "Abstract named unit with dimensional exponents.",
  },
  IFCSIUNIT: {
    supertype: "IFCNAMEDUNIT",
    attributes: [a("Prefix", "IfcSIPrefix", true), a("Name", "IfcSIUnitName")],
    doc: "SI base or derived unit with optional decimal prefix (e.g. `MILLI`, `CENTI`).",
  },
  IFCCONVERSIONBASEDUNIT: {
    supertype: "IFCNAMEDUNIT",
    attributes: [a("Name", "IfcLabel"), a("ConversionFactor", "IfcMeasureWithUnit")],
    doc: "Unit defined by a conversion factor relative to another unit (e.g. `FOOT`, `INCH`, `DEGREE`).",
  },
  IFCCONVERSIONBASEDUNITWITHOFFSET: {
    supertype: "IFCCONVERSIONBASEDUNIT",
    attributes: [a("ConversionOffset", "IfcReal")],
    doc: "Conversion unit with additive offset (e.g. Celsius to Kelvin).",
  },
  IFCDERIVEDUNIT: {
    attributes: [
      a("Elements", "IfcDerivedUnitElement", false, true),
      a("UnitType", "IfcDerivedUnitEnum"),
      a("UserDefinedType", "IfcLabel", true),
    ],
    doc: "Unit derived from powers of named units (e.g. W/m2K).",
  },
  IFCDERIVEDUNITELEMENT: {
    attributes: [a("Unit", "IfcNamedUnit"), a("Exponent", "IfcInteger")],
    doc: "Factor and integer exponent in an `IfcDerivedUnit`.",
  },
  IFCMEASUREWITHUNIT: {
    attributes: [a("ValueComponent", "IfcValue"), a("UnitComponent", "IfcUnit")],
    doc: "Physical measure paired with its unit.",
  },
  IFCMONETARYUNIT: {
    attributes: [a("Currency", "IfcLabel")],
    doc: "Currency unit.",
  },
  IFCMATERIALDEFINITION: {
    abstract: true,
    attributes: [],
    doc: "Abstract base of material definitions.",
  },
  IFCMATERIAL: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [a("Name", "IfcLabel"), a("Description", "IfcText", true), a("Category", "IfcLabel", true)],
    doc: "Homogeneous material specification (e.g. Concrete, Steel, Gypsum).",
  },
  IFCMATERIALLAYER: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("Material", "IfcMaterial", true),
      a("LayerThickness", "IfcNonNegativeLengthMeasure"),
      a("IsVentilated", "IfcLogical", true),
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("Category", "IfcLabel", true),
      a("Priority", "IfcInteger", true),
    ],
    doc: "Single material ply with thickness inside an `IfcMaterialLayerSet`.",
  },
  IFCMATERIALLAYERSET: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("MaterialLayers", "IfcMaterialLayer", false, true),
      a("LayerSetName", "IfcLabel", true),
      a("Description", "IfcText", true),
    ],
    doc: "Ordered assembly of material layers for walls, slabs, and roofs.",
  },
  IFCMATERIALLAYERSETUSAGE: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("ForLayerSet", "IfcMaterialLayerSet"),
      a("LayerSetDirection", "IfcLayerSetDirectionEnum"),
      a("DirectionSense", "IfcDirectionSenseEnum"),
      a("OffsetFromReferenceLine", "IfcLengthMeasure"),
      a("ReferenceExtent", "IfcPositiveLengthMeasure", true),
    ],
    doc: "Orientation and offset of a material layer set on an element occurrence.",
  },
  IFCMATERIALPROFILE: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("Material", "IfcMaterial", true),
      a("Profile", "IfcProfileDef"),
      a("Priority", "IfcInteger", true),
      a("Category", "IfcLabel", true),
    ],
    doc: "Material paired with a cross-section profile.",
  },
  IFCMATERIALPROFILESET: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("MaterialProfiles", "IfcMaterialProfile", false, true),
      a("CompositeProfile", "IfcCompositeProfileDef", true),
    ],
    doc: "Set of material profiles for beams, columns, and members.",
  },
  IFCMATERIALPROFILESETUSAGE: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("ForProfileSet", "IfcMaterialProfileSet"),
      a("CardinalPoint", "IfcCardinalPointReference", true),
      a("ReferenceExtent", "IfcPositiveLengthMeasure", true),
    ],
    doc: "Alignment of a material profile set on a structural member occurrence.",
  },
  IFCMATERIALCONSTITUENT: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("Material", "IfcMaterial"),
      a("Fraction", "IfcNormalisedRatioMeasure", true),
      a("Category", "IfcLabel", true),
    ],
    doc: "Named material constituent of a multi-part assembly (e.g. Frame, Glazing).",
  },
  IFCMATERIALCONSTITUENTSET: {
    supertype: "IFCMATERIALDEFINITION",
    attributes: [
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("MaterialConstituents", "IfcMaterialConstituent", true, true),
    ],
    doc: "Collection of named material constituents for doors, windows, and assemblies.",
  },
  IFCMATERIALLIST: {
    attributes: [a("Materials", "IfcMaterial", false, true)],
    doc: "Unordered list of materials assigned to an element.",
  },
  IFCOWNERHISTORY: {
    attributes: [
      a("OwningUser", "IfcPersonAndOrganization"),
      a("OwningApplication", "IfcApplication"),
      a("State", "IfcStateEnum", true),
      a("ChangeAction", "IfcChangeActionEnum", true),
      a("LastModifiedDate", "IfcTimeStamp", true),
      a("LastModifyingUser", "IfcPersonAndOrganization", true),
      a("LastModifyingApplication", "IfcApplication", true),
      a("CreationDate", "IfcTimeStamp"),
    ],
    doc: "Ownership and modification history attached to `IfcRoot` entities.",
  },
  IFCPERSON: {
    attributes: [
      a("Identification", "IfcIdentifier", true),
      a("FamilyName", "IfcLabel", true),
      a("GivenName", "IfcLabel", true),
      a("MiddleNames", "IfcLabel", true, true),
      a("PrefixTitles", "IfcLabel", true, true),
      a("SuffixTitles", "IfcLabel", true, true),
      a("Roles", "IfcActorRole", true, true),
      a("Addresses", "IfcAddress", true, true),
    ],
    doc: "Individual human actor.",
  },
  IFCORGANIZATION: {
    attributes: [
      a("Identification", "IfcIdentifier", true),
      a("Name", "IfcLabel"),
      a("Description", "IfcText", true),
      a("Roles", "IfcActorRole", true, true),
      a("Addresses", "IfcAddress", true, true),
    ],
    doc: "Company, institution, or project organization.",
  },
  IFCPERSONANDORGANIZATION: {
    attributes: [
      a("ThePerson", "IfcPerson"),
      a("TheOrganization", "IfcOrganization"),
      a("Roles", "IfcActorRole", true, true),
    ],
    doc: "Person acting on behalf of an organization.",
  },
  IFCAPPLICATION: {
    attributes: [
      a("ApplicationDeveloper", "IfcOrganization"),
      a("Version", "IfcLabel"),
      a("ApplicationFullName", "IfcLabel"),
      a("ApplicationIdentifier", "IfcIdentifier"),
    ],
    doc: "Software application that created or modified IFC data.",
  },
  IFCPOSTALADDRESS: {
    attributes: [
      a("Purpose", "IfcAddressTypeEnum", true),
      a("Description", "IfcText", true),
      a("UserDefinedPurpose", "IfcLabel", true),
      a("InternalLocation", "IfcLabel", true),
      a("AddressLines", "IfcLabel", true, true),
      a("PostalBox", "IfcLabel", true),
      a("Town", "IfcLabel", true),
      a("Region", "IfcLabel", true),
      a("PostalCode", "IfcLabel", true),
      a("Country", "IfcLabel", true),
    ],
    doc: "Postal street address.",
  },
  IFCTELECOMADDRESS: {
    attributes: [
      a("Purpose", "IfcAddressTypeEnum", true),
      a("Description", "IfcText", true),
      a("UserDefinedPurpose", "IfcLabel", true),
      a("TelephoneNumbers", "IfcLabel", true, true),
      a("FacsimileNumbers", "IfcLabel", true, true),
      a("PagerNumber", "IfcLabel", true),
      a("ElectronicMailAddresses", "IfcLabel", true, true),
      a("WWWHomePageURL", "IfcURIReference", true),
      a("MessagingIDs", "IfcURIReference", true, true),
    ],
    doc: "Telephone, email, and web address.",
  },

  // ── Structural Analysis ─────────────────────────────────────────────────────
  IFCSTRUCTURALITEM: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [],
    doc: "Abstract structural analysis idealization item.",
  },
  IFCSTRUCTURALMEMBER: {
    supertype: "IFCSTRUCTURALITEM",
    abstract: true,
    attributes: [],
    doc: "Abstract structural analysis curve or surface member.",
  },
  IFCSTRUCTURALCURVEMEMBER: {
    supertype: "IFCSTRUCTURALMEMBER",
    attributes: [a("PredefinedType", "IfcStructuralCurveMemberTypeEnum"), a("Axis", "IfcDirection")],
    doc: "1D finite-element beam/column/truss idealization.",
  },
  IFCSTRUCTURALSURFACEMEMBER: {
    supertype: "IFCSTRUCTURALMEMBER",
    attributes: [
      a("PredefinedType", "IfcStructuralSurfaceMemberTypeEnum"),
      a("Thickness", "IfcPositiveLengthMeasure", true),
    ],
    doc: "2D finite-element shell/plate/slab idealization.",
  },
  IFCSTRUCTURALCONNECTION: {
    supertype: "IFCSTRUCTURALITEM",
    abstract: true,
    attributes: [a("AppliedCondition", "IfcBoundaryCondition", true)],
    doc: "Abstract structural node or support connection.",
  },
  IFCSTRUCTURALPOINTCONNECTION: {
    supertype: "IFCSTRUCTURALCONNECTION",
    attributes: [a("ConditionCoordinateSystem", "IfcAxis2Placement3D", true)],
    doc: "0D structural node or point support.",
  },
  IFCSTRUCTURALACTION: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [a("DestabilizingLoad", "IfcBoolean", true)],
    doc: "Abstract structural load action.",
  },
  IFCSTRUCTURALREACTION: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [],
    doc: "Abstract structural support reaction.",
  },
};

/**
 * Standard IFC4 / IFC4X3_ADD2 enumeration definitions.
 */
export const IFC_ENUMS: Record<string, string[]> = {
  IfcWallTypeEnum: [
    "MOVABLE",
    "PARAPET",
    "PARTITIONING",
    "PLUMBINGWALL",
    "SHEAR",
    "SOLIDWALL",
    "STANDARD",
    "POLYGONAL",
    "ELEMENTEDWALL",
    "RETAININGWALL",
    "WAVEWALL",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcSlabTypeEnum: [
    "FLOOR",
    "ROOF",
    "LANDING",
    "BASESLAB",
    "APPROACH_SLAB",
    "PAVING",
    "WEARING",
    "SIDEWALK",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcBeamTypeEnum: [
    "BEAM",
    "JOIST",
    "HOLLOWCORE",
    "LINTEL",
    "SPANDREL",
    "T_BEAM",
    "CORNICE",
    "EDGEBEAM",
    "DIAPHRAGM",
    "PIERCAP",
    "GIRDER_SEGMENT",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcColumnTypeEnum: ["COLUMN", "PILASTER", "PIERSTEM", "PIERSTEM_SEGMENT", "STANDCOLUMN", "USERDEFINED", "NOTDEFINED"],
  IfcDoorTypeEnum: ["DOOR", "GATE", "TRAPDOOR", "BOOM_BARRIER", "TURNSTILE", "USERDEFINED", "NOTDEFINED"],
  IfcDoorTypeOperationEnum: [
    "SINGLE_SWING_LEFT",
    "SINGLE_SWING_RIGHT",
    "DOUBLE_DOOR_SINGLE_SWING",
    "DOUBLE_DOOR_SINGLE_SWING_OPPOSITE_LEFT",
    "DOUBLE_DOOR_SINGLE_SWING_OPPOSITE_RIGHT",
    "DOUBLE_SWING_LEFT",
    "DOUBLE_SWING_RIGHT",
    "DOUBLE_DOOR_DOUBLE_SWING",
    "SLIDING_TO_LEFT",
    "SLIDING_TO_RIGHT",
    "DOUBLE_DOOR_SLIDING",
    "FOLDING_TO_LEFT",
    "FOLDING_TO_RIGHT",
    "DOUBLE_DOOR_FOLDING",
    "REVOLVING",
    "ROLLINGUP",
    "SWING_FIXED_LEFT",
    "SWING_FIXED_RIGHT",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcWindowTypeEnum: ["WINDOW", "SKYLIGHT", "LIGHTDOME", "USERDEFINED", "NOTDEFINED"],
  IfcWindowTypePartitioningEnum: [
    "SINGLE_PANEL",
    "DOUBLE_PANEL_VERTICAL",
    "DOUBLE_PANEL_HORIZONTAL",
    "TRIPLE_PANEL_VERTICAL",
    "TRIPLE_PANEL_BOTTOM",
    "TRIPLE_PANEL_TOP",
    "TRIPLE_PANEL_LEFT",
    "TRIPLE_PANEL_RIGHT",
    "TRIPLE_PANEL_HORIZONTAL",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcRoofTypeEnum: [
    "FLAT_ROOF",
    "SHED_ROOF",
    "GABLE_ROOF",
    "HIP_ROOF",
    "HIPPED_GABLE_ROOF",
    "GAMBREL_ROOF",
    "MANSARD_ROOF",
    "BARREL_ROOF",
    "RAINBOW_ROOF",
    "BUTTERFLY_ROOF",
    "PAVILION_ROOF",
    "DOME_ROOF",
    "FREEFORM",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcSpaceTypeEnum: ["SPACE", "PARKING", "GFA", "INTERNAL", "EXTERNAL", "BERTH", "USERDEFINED", "NOTDEFINED"],
  IfcElementCompositionEnum: ["COMPLEX", "ELEMENT", "PARTIAL"],
  IfcPhysicalOrVirtualEnum: ["PHYSICAL", "VIRTUAL", "NOTDEFINED"],
  IfcInternalOrExternalEnum: [
    "INTERNAL",
    "EXTERNAL",
    "EXTERNAL_EARTH",
    "EXTERNAL_WATER",
    "EXTERNAL_FIRE",
    "NOTDEFINED",
  ],
  IfcDuctSegmentTypeEnum: ["RIGIDSEGMENT", "FLEXIBLESEGMENT", "USERDEFINED", "NOTDEFINED"],
  IfcDuctFittingTypeEnum: [
    "BEND",
    "CONNECTOR",
    "ENTRY",
    "EXIT",
    "JUNCTION",
    "OBSTRUCTION",
    "TRANSITION",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcPipeSegmentTypeEnum: [
    "CULVERT",
    "FLEXIBLESEGMENT",
    "RIGIDSEGMENT",
    "SPOOL",
    "GUTTER",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcPipeFittingTypeEnum: [
    "BEND",
    "CONNECTOR",
    "ENTRY",
    "EXIT",
    "JUNCTION",
    "OBSTRUCTION",
    "TRANSITION",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcFlowDirectionEnum: ["SOURCE", "SINK", "SOURCEANDSINK", "NOTDEFINED"],
  IfcDistributionSystemEnum: [
    "AIRCONDITIONING",
    "AUDIOVISUAL",
    "CHEMICAL",
    "CHILLEDWATER",
    "COMMUNICATION",
    "COMPRESSEDAIR",
    "CONDENSERWATER",
    "CONTROL",
    "CONVEYING",
    "DATA",
    "DISPOSAL",
    "DOMESTICCOLDWATER",
    "DOMESTICHOTWATER",
    "DRAINAGE",
    "EARTHING",
    "ELECTRICAL",
    "ELECTROACOUSTIC",
    "EXHAUST",
    "FIREPROTECTION",
    "FUEL",
    "GAS",
    "HAZARDOUS",
    "HEATING",
    "LIGHTING",
    "LIGHTNINGPROTECTION",
    "MUNICIPALSOLIDWASTE",
    "OIL",
    "OPERATIONAL",
    "POWERGENERATION",
    "RAINWATER",
    "REFRIGERATION",
    "SECURITY",
    "SEWAGE",
    "SIGNAL",
    "STORMWATER",
    "TELEPHONE",
    "TV",
    "VACUUM",
    "VENT",
    "VENTILATION",
    "WASTEWATER",
    "WATERSUPPLY",
    "USERDEFINED",
    "NOTDEFINED",
  ],
  IfcUnitEnum: [
    "ABSORBEDDOSEUNIT",
    "AMOUNTOFSUBSTANCEUNIT",
    "AREAUNIT",
    "DOSEEQUIVALENTUNIT",
    "ELECTRICCAPACITANCEUNIT",
    "ELECTRICCHARGEUNIT",
    "ELECTRICCONDUCTANCEUNIT",
    "ELECTRICCURRENTUNIT",
    "ELECTRICRESISTANCEUNIT",
    "ELECTRICVOLTAGEUNIT",
    "ENERGYUNIT",
    "FORCEUNIT",
    "FREQUENCYUNIT",
    "ILLUMINANCEUNIT",
    "INDUCTANCEUNIT",
    "LENGTHUNIT",
    "LUMINOUSFLUXUNIT",
    "LUMINOUSINTENSITYUNIT",
    "MAGNETICFLUXDENSITYUNIT",
    "MAGNETICFLUXUNIT",
    "MASSUNIT",
    "PLANEANGLEUNIT",
    "POWERUNIT",
    "PRESSUREUNIT",
    "RADIOACTIVITYUNIT",
    "SOLIDANGLEUNIT",
    "THERMODYNAMICTEMPERATUREUNIT",
    "TIMEUNIT",
    "VOLUMEUNIT",
    "USERDEFINED",
  ],
  IfcSIUnitName: [
    "AMPERE",
    "BECQUEREL",
    "CANDELA",
    "COULOMB",
    "CUBIC_METRE",
    "DEGREE_CELSIUS",
    "FARAD",
    "GRAM",
    "GRAY",
    "HENRY",
    "HERTZ",
    "JOULE",
    "KELVIN",
    "LUMEN",
    "LUX",
    "METRE",
    "MOLE",
    "NEWTON",
    "OHM",
    "PASCAL",
    "RADIAN",
    "SECOND",
    "SIEMENS",
    "SIEVERT",
    "SQUARE_METRE",
    "STERADIAN",
    "TESLA",
    "VOLT",
    "WATT",
    "WEBER",
  ],
  IfcSIPrefix: [
    "EXA",
    "PETA",
    "TERA",
    "GIGA",
    "MEGA",
    "KILO",
    "HECTO",
    "DECA",
    "DECI",
    "CENTI",
    "MILLI",
    "MICRO",
    "NANO",
    "PICO",
    "FEMTO",
    "ATTO",
  ],
  IfcProfileTypeEnum: ["CURVE", "AREA"],
  IfcStateEnum: ["READWRITE", "READONLY", "LOCKED", "READWRITELOCKED", "READONLYLOCKED"],
  IfcChangeActionEnum: ["NOCHANGE", "MODIFIED", "ADDED", "DELETED", "NOTDEFINED"],
  IfcBooleanOperator: ["UNION", "INTERSECTION", "DIFFERENCE"],
  IfcAlignmentTypeEnum: ["USERDEFINED", "NOTDEFINED"],
  IfcAlignmentHorizontalSegmentTypeEnum: [
    "LINE",
    "CIRCULARARC",
    "CLOTHOID",
    "BLOSSCURVE",
    "COSINECURVE",
    "SINECURVE",
    "VIENNESEBEND",
    "HELMERTCURVE",
  ],
  IfcAlignmentVerticalSegmentTypeEnum: ["CONSTANTGRADIENT", "CIRCULARARC", "PARABOLICARC", "CLOTHOID"],
};

/**
 * Standard IFC4 / IFC4X3_ADD2 Property Set (`Pset_*`) catalog.
 */
export const IFC_PSET_CATALOG: Record<string, Array<{ name: string; dataType: string; description: string }>> = {
  Pset_WallCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this wall type." },
    { name: "AcousticRating", dataType: "IfcLabel", description: "Acoustic rating classification." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "Combustible", dataType: "IfcBoolean", description: "Whether the wall contains combustible material." },
    { name: "SurfaceSpreadOfFlame", dataType: "IfcLabel", description: "Flame spread rating." },
    { name: "ThermalTransmittance", dataType: "IfcThermalTransmittanceMeasure", description: "U-value (W/(m2·K))." },
    {
      name: "IsExternal",
      dataType: "IfcBoolean",
      description: "Whether the wall is part of the exterior building envelope.",
    },
    { name: "LoadBearing", dataType: "IfcBoolean", description: "Whether the wall carries structural loads." },
    {
      name: "ExtendToStructure",
      dataType: "IfcBoolean",
      description: "Whether the wall extends to the structural soffit above.",
    },
    {
      name: "Compartmentation",
      dataType: "IfcBoolean",
      description: "Whether the wall functions as a fire compartment boundary.",
    },
  ],
  Pset_SlabCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this slab type." },
    { name: "AcousticRating", dataType: "IfcLabel", description: "Acoustic rating classification." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "ThermalTransmittance", dataType: "IfcThermalTransmittanceMeasure", description: "U-value (W/(m2·K))." },
    {
      name: "IsExternal",
      dataType: "IfcBoolean",
      description: "Whether the slab forms part of the exterior envelope.",
    },
    { name: "LoadBearing", dataType: "IfcBoolean", description: "Whether the slab is structurally load-bearing." },
    { name: "PitchAngle", dataType: "IfcPlaneAngleMeasure", description: "Slope angle relative to horizontal." },
    {
      name: "Compartmentation",
      dataType: "IfcBoolean",
      description: "Whether the slab serves as a fire compartment barrier.",
    },
  ],
  Pset_BeamCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this beam type." },
    { name: "Span", dataType: "IfcPositiveLengthMeasure", description: "Clear span between supports." },
    { name: "Slope", dataType: "IfcPlaneAngleMeasure", description: "Slope angle relative to horizontal." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "IsExternal", dataType: "IfcBoolean", description: "Whether the beam is exposed to the exterior." },
    { name: "LoadBearing", dataType: "IfcBoolean", description: "Whether the beam carries structural load." },
  ],
  Pset_ColumnCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this column type." },
    { name: "Slope", dataType: "IfcPlaneAngleMeasure", description: "Inclination angle relative to horizontal." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "IsExternal", dataType: "IfcBoolean", description: "Whether the column is exterior." },
    { name: "LoadBearing", dataType: "IfcBoolean", description: "Whether the column is structurally load-bearing." },
  ],
  Pset_DoorCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this door type." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "AcousticRating", dataType: "IfcLabel", description: "Acoustic rating classification." },
    { name: "SecurityRating", dataType: "IfcLabel", description: "Security classification." },
    { name: "IsExternal", dataType: "IfcBoolean", description: "Whether the door separates interior from exterior." },
    { name: "ThermalTransmittance", dataType: "IfcThermalTransmittanceMeasure", description: "U-value (W/(m2·K))." },
    {
      name: "HandicapAccessible",
      dataType: "IfcBoolean",
      description: "Whether the door meets accessibility clear-width standards.",
    },
    { name: "FireExit", dataType: "IfcBoolean", description: "Whether the door is designated as a fire egress exit." },
    { name: "SelfClosing", dataType: "IfcBoolean", description: "Whether the door has a self-closing mechanism." },
    { name: "SmokeStop", dataType: "IfcBoolean", description: "Whether the door is rated as a smoke stop barrier." },
  ],
  Pset_WindowCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this window type." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "AcousticRating", dataType: "IfcLabel", description: "Acoustic rating classification." },
    { name: "ThermalTransmittance", dataType: "IfcThermalTransmittanceMeasure", description: "U-value (W/(m2·K))." },
    {
      name: "GlazingAreaFraction",
      dataType: "IfcPositiveRatioMeasure",
      description: "Fraction of total window area that is glazed.",
    },
    { name: "IsExternal", dataType: "IfcBoolean", description: "Whether the window is on the exterior envelope." },
    { name: "SmokeStop", dataType: "IfcBoolean", description: "Whether the window acts as a smoke barrier." },
  ],
  Pset_RoofCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Reference ID for this roof type." },
    { name: "FireRating", dataType: "IfcLabel", description: "Fire resistance rating." },
    { name: "ThermalTransmittance", dataType: "IfcThermalTransmittanceMeasure", description: "U-value (W/(m2·K))." },
    { name: "IsExternal", dataType: "IfcBoolean", description: "Whether the roof is part of the exterior envelope." },
    { name: "ProjectedArea", dataType: "IfcAreaMeasure", description: "Horizontal projected roof area." },
    { name: "TotalArea", dataType: "IfcAreaMeasure", description: "Total sloped surface area." },
  ],
  Pset_SpaceCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Space reference identifier." },
    {
      name: "IsExternal",
      dataType: "IfcBoolean",
      description: "Whether the space is exterior (e.g. balcony, courtyard).",
    },
    { name: "GrossPlannedArea", dataType: "IfcAreaMeasure", description: "Planned gross floor area." },
    { name: "NetPlannedArea", dataType: "IfcAreaMeasure", description: "Planned net floor area." },
    {
      name: "PubliclyAccessible",
      dataType: "IfcBoolean",
      description: "Whether the space is accessible to the public.",
    },
    {
      name: "HandicapAccessible",
      dataType: "IfcBoolean",
      description: "Whether the space meets accessibility requirements.",
    },
  ],
  Pset_SpaceThermalRequirements: [
    {
      name: "SpaceTemperatureMax",
      dataType: "IfcThermodynamicTemperatureMeasure",
      description: "Maximum allowable space temperature.",
    },
    {
      name: "SpaceTemperatureMin",
      dataType: "IfcThermodynamicTemperatureMeasure",
      description: "Minimum allowable space temperature.",
    },
    {
      name: "TargetTemperature",
      dataType: "IfcThermodynamicTemperatureMeasure",
      description: "Design setpoint temperature.",
    },
    { name: "SpaceHumidity", dataType: "IfcPositiveRatioMeasure", description: "Design relative humidity." },
    { name: "AirConditioning", dataType: "IfcBoolean", description: "Whether the space is mechanically conditioned." },
    { name: "NaturalVentilation", dataType: "IfcBoolean", description: "Whether natural ventilation is provided." },
  ],
  Pset_SpaceFireSafetyRequirements: [
    { name: "FireRiskFactor", dataType: "IfcLabel", description: "Fire load hazard classification." },
    { name: "FlammableStorage", dataType: "IfcBoolean", description: "Whether flammable materials are stored." },
    { name: "FireExit", dataType: "IfcBoolean", description: "Whether the space serves as an egress exit." },
    {
      name: "SprinklerProtection",
      dataType: "IfcBoolean",
      description: "Whether automatic sprinkler protection is provided.",
    },
  ],
  Pset_BuildingCommon: [
    { name: "BuildingID", dataType: "IfcIdentifier", description: "Unique building code or identifier." },
    { name: "IsPermanentID", dataType: "IfcBoolean", description: "Whether BuildingID is permanent." },
    { name: "NumberOfStoreys", dataType: "IfcInteger", description: "Total above-grade storeys." },
    { name: "OccupancyType", dataType: "IfcLabel", description: "Primary building occupancy classification." },
    { name: "GrossPlannedArea", dataType: "IfcAreaMeasure", description: "Planned gross floor area." },
  ],
  Pset_BuildingStoreyCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Storey reference identifier." },
    {
      name: "EntranceLevel",
      dataType: "IfcBoolean",
      description: "Whether this storey is a main building entrance level.",
    },
    { name: "AboveGround", dataType: "IfcLogical", description: "Whether the storey is above grade." },
    { name: "SprinklerProtection", dataType: "IfcBoolean", description: "Whether the storey is sprinklered." },
    { name: "GrossAreaPlanned", dataType: "IfcAreaMeasure", description: "Planned gross area of the storey." },
  ],
  Pset_DuctSegmentTypeCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Duct segment type reference." },
    { name: "WorkingPressure", dataType: "IfcPressureMeasure", description: "Design operating static pressure." },
    { name: "PressureRange", dataType: "IfcPressureMeasure", description: "Allowable pressure range." },
    {
      name: "NominalDiameterOrWidth",
      dataType: "IfcPositiveLengthMeasure",
      description: "Nominal duct diameter or width.",
    },
    { name: "NominalHeight", dataType: "IfcPositiveLengthMeasure", description: "Nominal rectangular duct height." },
  ],
  Pset_PipeSegmentTypeCommon: [
    { name: "Reference", dataType: "IfcIdentifier", description: "Pipe segment type reference." },
    { name: "WorkingPressure", dataType: "IfcPressureMeasure", description: "Design operating pressure." },
    { name: "NominalDiameter", dataType: "IfcPositiveLengthMeasure", description: "Nominal pipe diameter." },
    { name: "InnerDiameter", dataType: "IfcPositiveLengthMeasure", description: "Internal bore diameter." },
    { name: "OuterDiameter", dataType: "IfcPositiveLengthMeasure", description: "External pipe diameter." },
  ],
};

/**
 * Standard IFC4 / IFC4X3_ADD2 Quantity Set (`Qto_*`) catalog.
 */
export const IFC_QTO_CATALOG: Record<string, Array<{ name: string; kind: string; description: string }>> = {
  Qto_WallBaseQuantities: [
    { name: "Length", kind: "length", description: "Wall centerline length." },
    { name: "Width", kind: "length", description: "Wall thickness." },
    { name: "Height", kind: "length", description: "Wall height." },
    { name: "GrossFootprintArea", kind: "area", description: "Gross footprint area without openings." },
    { name: "NetFootprintArea", kind: "area", description: "Net footprint area." },
    { name: "GrossSideArea", kind: "area", description: "Gross side elevation area." },
    { name: "NetSideArea", kind: "area", description: "Net side area after subtracting openings." },
    { name: "GrossVolume", kind: "volume", description: "Gross wall volume." },
    { name: "NetVolume", kind: "volume", description: "Net wall volume after subtracting openings." },
  ],
  Qto_SlabBaseQuantities: [
    { name: "Width", kind: "length", description: "Slab thickness." },
    { name: "Perimeter", kind: "length", description: "Outer slab perimeter." },
    { name: "GrossArea", kind: "area", description: "Gross horizontal slab area." },
    { name: "NetArea", kind: "area", description: "Net area subtracting openings." },
    { name: "GrossVolume", kind: "volume", description: "Gross slab volume." },
    { name: "NetVolume", kind: "volume", description: "Net slab volume." },
  ],
  Qto_BeamBaseQuantities: [
    { name: "Length", kind: "length", description: "Beam length." },
    { name: "CrossSectionArea", kind: "area", description: "Beam cross-section area." },
    { name: "OuterSurfaceArea", kind: "area", description: "Total exposed surface area." },
    { name: "GrossVolume", kind: "volume", description: "Gross beam volume." },
    { name: "NetVolume", kind: "volume", description: "Net beam volume." },
    { name: "GrossWeight", kind: "weight", description: "Gross beam mass." },
    { name: "NetWeight", kind: "weight", description: "Net beam mass." },
  ],
  Qto_ColumnBaseQuantities: [
    { name: "Length", kind: "length", description: "Column height/length." },
    { name: "CrossSectionArea", kind: "area", description: "Cross-sectional area." },
    { name: "OuterSurfaceArea", kind: "area", description: "Exposed surface area." },
    { name: "GrossVolume", kind: "volume", description: "Gross column volume." },
    { name: "NetVolume", kind: "volume", description: "Net column volume." },
    { name: "GrossWeight", kind: "weight", description: "Gross column mass." },
  ],
  Qto_DoorBaseQuantities: [
    { name: "Width", kind: "length", description: "Overall door width." },
    { name: "Height", kind: "length", description: "Overall door height." },
    { name: "Perimeter", kind: "length", description: "Frame perimeter." },
    { name: "Area", kind: "area", description: "Door opening area." },
  ],
  Qto_WindowBaseQuantities: [
    { name: "Width", kind: "length", description: "Overall window width." },
    { name: "Height", kind: "length", description: "Overall window height." },
    { name: "Perimeter", kind: "length", description: "Window perimeter." },
    { name: "Area", kind: "area", description: "Window opening area." },
  ],
  Qto_SpaceBaseQuantities: [
    { name: "Height", kind: "length", description: "Clear floor-to-ceiling height." },
    { name: "FinishCeilingHeight", kind: "length", description: "Finish ceiling height." },
    { name: "FinishFloorHeight", kind: "length", description: "Finish floor height above structural slab." },
    { name: "GrossPerimeter", kind: "length", description: "Gross space perimeter." },
    { name: "NetPerimeter", kind: "length", description: "Net space perimeter." },
    { name: "GrossFloorArea", kind: "area", description: "Gross floor area." },
    { name: "NetFloorArea", kind: "area", description: "Net floor area." },
    { name: "GrossWallArea", kind: "area", description: "Gross bounding wall area." },
    { name: "NetWallArea", kind: "area", description: "Net bounding wall area." },
    { name: "GrossCeilingArea", kind: "area", description: "Gross ceiling area." },
    { name: "NetCeilingArea", kind: "area", description: "Net ceiling area." },
    { name: "GrossVolume", kind: "volume", description: "Gross enclosed volume." },
    { name: "NetVolume", kind: "volume", description: "Net enclosed volume." },
  ],
  Qto_BuildingStoreyBaseQuantities: [
    { name: "GrossHeight", kind: "length", description: "Floor-to-floor height." },
    { name: "NetHeight", kind: "length", description: "Clear floor-to-ceiling height." },
    { name: "GrossFloorArea", kind: "area", description: "Gross storey area." },
    { name: "NetFloorArea", kind: "area", description: "Net storey area." },
    { name: "GrossVolume", kind: "volume", description: "Gross storey volume." },
    { name: "NetVolume", kind: "volume", description: "Net storey volume." },
  ],
  Qto_BuildingBaseQuantities: [
    { name: "Height", kind: "length", description: "Total building height." },
    { name: "FootPrintArea", kind: "area", description: "Building footprint area." },
    { name: "GrossFloorArea", kind: "area", description: "Sum of gross floor areas." },
    { name: "NetFloorArea", kind: "area", description: "Sum of net floor areas." },
    { name: "GrossVolume", kind: "volume", description: "Total building gross volume." },
  ],
  Qto_DuctSegmentBaseQuantities: [
    { name: "Length", kind: "length", description: "Duct segment centerline length." },
    { name: "OuterSurfaceArea", kind: "area", description: "Outer duct sheet-metal area." },
    { name: "CrossSectionArea", kind: "area", description: "Internal airflow cross-section area." },
  ],
  Qto_PipeSegmentBaseQuantities: [
    { name: "Length", kind: "length", description: "Pipe segment length." },
    { name: "OuterSurfaceArea", kind: "area", description: "Outer pipe surface area." },
    { name: "GrossWeight", kind: "weight", description: "Dry pipe mass." },
  ],
};

/**
 * Returns `true` if `entityType` equals `ancestorType` or inherits from `ancestorType`
 * in the IFC EXPRESS type hierarchy (case-insensitive).
 */
export function isSubtypeOf(entityType: string, ancestorType: string): boolean {
  let current: string | undefined = entityType.trim().toUpperCase();
  const target = ancestorType.trim().toUpperCase();
  if (!current || !target) return false;
  const visited = new Set<string>();

  while (current) {
    if (current === target) return true;
    if (visited.has(current)) break;
    visited.add(current);
    const def: IfcSchemaEntityDef | undefined = IFC_SCHEMA_ENTITIES[current];
    if (!def) break;
    current = def.supertype?.toUpperCase();
  }
  return false;
}

/**
 * Returns all explicit EXPRESS attributes of `entityType` flattened in positional
 * inheritance order (root supertype attributes first, subtype attributes appended).
 */
export function getAllAttributes(entityType: string): IfcSchemaAttribute[] {
  const key = entityType.trim().toUpperCase();
  const chain: IfcSchemaEntityDef[] = [];
  const visited = new Set<string>();
  let current: string | undefined = key;

  while (current) {
    if (visited.has(current)) break;
    visited.add(current);
    const def: IfcSchemaEntityDef | undefined = IFC_SCHEMA_ENTITIES[current];
    if (!def) break;
    chain.push(def);
    current = def.supertype?.toUpperCase();
  }

  const result: IfcSchemaAttribute[] = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    result.push(...chain[i]!.attributes);
  }
  return result;
}

/**
 * Returns the concise IFC schema documentation string for `entityType` (case-insensitive).
 */
export function getEntityDoc(entityType: string): string | undefined {
  return IFC_SCHEMA_ENTITIES[entityType.trim().toUpperCase()]?.doc;
}

/**
 * Zero-backtracking linear scanner extracting all `#ID = TYPE(ARGS);` entity records
 * from an ISO 10303-21 IFC SPF document, respecting block comments and string literals.
 */
export function scanIfcEntities(text: string): IfcEntityRecord[] {
  const entities: IfcEntityRecord[] = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  let inGlobalString = false;

  while (i < len) {
    const ch = text.charCodeAt(i);

    if (ch === 10 /* \n */) {
      line++;
      i++;
      continue;
    }

    // Skip /* ... */ block comments outside strings
    if (!inGlobalString && ch === 47 /* / */ && i + 1 < len && text.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i < len) {
        if (text.charCodeAt(i) === 10) line++;
        if (text.charCodeAt(i) === 42 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }

    // Track single-quoted strings outside entity bodies (e.g. HEADER strings)
    if (ch === 39 /* ' */) {
      if (inGlobalString && i + 1 < len && text.charCodeAt(i + 1) === 39) {
        i += 2;
        continue;
      }
      inGlobalString = !inGlobalString;
      i++;
      continue;
    }

    if (!inGlobalString && ch === 35 /* # */) {
      const startOffset = i;
      const entityLine = line;
      i++;
      const numStart = i;
      while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      if (i === numStart) continue;

      const numStr = text.slice(numStart, i);
      const rawId = `#${numStr}`;
      const id = Number.parseInt(numStr, 10);

      // Skip whitespace/comments to '='
      while (i < len && text.charCodeAt(i) <= 32) {
        if (text.charCodeAt(i) === 10) line++;
        i++;
      }
      if (i >= len || text.charCodeAt(i) !== 61 /* = */) continue;
      i++; // skip '='

      while (i < len && text.charCodeAt(i) <= 32) {
        if (text.charCodeAt(i) === 10) line++;
        i++;
      }
      if (i >= len) break;

      let type = "";
      if (text.charCodeAt(i) === 40 /* ( */) {
        type = "COMPLEX_ENTITY";
      } else {
        const typeStart = i;
        while (i < len) {
          const tc = text.charCodeAt(i);
          if ((tc >= 65 && tc <= 90) || (tc >= 97 && tc <= 122) || (tc >= 48 && tc <= 57) || tc === 95) {
            i++;
          } else {
            break;
          }
        }
        type = text.slice(typeStart, i).toUpperCase();
      }

      while (i < len && text.charCodeAt(i) <= 32) {
        if (text.charCodeAt(i) === 10) line++;
        i++;
      }
      if (i >= len || text.charCodeAt(i) !== 40 /* ( */) continue;
      i++; // skip '('

      const argsStart = i;
      let depth = 1;
      let inStr = false;
      while (i < len && depth > 0) {
        const ac = text.charCodeAt(i);
        if (ac === 10) line++;
        if (ac === 39 /* ' */) {
          if (inStr && i + 1 < len && text.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          inStr = !inStr;
        } else if (!inStr) {
          if (ac === 40 /* ( */) {
            depth++;
          } else if (ac === 41 /* ) */) {
            depth--;
            if (depth === 0) break;
          } else if (ac === 59 /* ; */) {
            break;
          }
        }
        i++;
      }

      const argsRaw = text.slice(argsStart, i);
      if (i < len && text.charCodeAt(i) === 41 /* ) */) i++;

      while (i < len && text.charCodeAt(i) <= 32) {
        if (text.charCodeAt(i) === 10) line++;
        i++;
      }
      if (i < len && text.charCodeAt(i) === 59 /* ; */) i++;
      const endOffset = i;

      entities.push({
        id,
        rawId,
        type,
        argsRaw,
        args: parseSpfArgs(argsRaw),
        startOffset,
        endOffset,
        line: entityLine,
      });
      continue;
    }

    i++;
  }

  return entities;
}

function joinStringList(val: ReturnType<typeof parseSpfArgs>[number] | undefined): string | undefined {
  if (!val) return undefined;
  if (val.kind === "string") return val.value || undefined;
  const items = extractParamList(val)
    .map((item) => extractParamString(item))
    .filter((s): s is string => typeof s === "string" && s.length > 0);
  return items.length > 0 ? items.join(", ") : undefined;
}

/**
 * Parses ISO 10303-21 `HEADER; ... ENDSEC;` metadata (`FILE_DESCRIPTION`, `FILE_NAME`, `FILE_SCHEMA`).
 */
export function parseIfcHeader(text: string): IfcHeaderMetadata {
  const metadata: IfcHeaderMetadata = {
    descriptions: [],
    schemas: [],
  };

  const upper = text.toUpperCase();
  const headerIdx = upper.indexOf("HEADER;");
  if (headerIdx === -1) return metadata;
  const endSecIdx = upper.indexOf("ENDSEC;", headerIdx);
  const headerBody = endSecIdx !== -1 ? text.slice(headerIdx + 7, endSecIdx) : text.slice(headerIdx + 7);

  let i = 0;
  const len = headerBody.length;
  while (i < len) {
    while (i < len && headerBody.charCodeAt(i) <= 32) i++;
    if (i >= len) break;

    if (headerBody.charCodeAt(i) === 47 && headerBody.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < len && !(headerBody.charCodeAt(i) === 42 && headerBody.charCodeAt(i + 1) === 47)) i++;
      i += 2;
      continue;
    }

    const kwStart = i;
    while (i < len) {
      const c = headerBody.charCodeAt(i);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) {
        i++;
      } else {
        break;
      }
    }
    const keyword = headerBody.slice(kwStart, i).toUpperCase();
    while (i < len && headerBody.charCodeAt(i) <= 32) i++;
    if (keyword.length === 0 || i >= len || headerBody.charCodeAt(i) !== 40) {
      i++;
      continue;
    }
    i++; // skip '('

    const argsStart = i;
    let depth = 1;
    let inStr = false;
    while (i < len && depth > 0) {
      const ch = headerBody.charCodeAt(i);
      if (ch === 39) {
        if (inStr && i + 1 < len && headerBody.charCodeAt(i + 1) === 39) {
          i += 2;
          continue;
        }
        inStr = !inStr;
      } else if (!inStr) {
        if (ch === 40) depth++;
        else if (ch === 41) {
          depth--;
          if (depth === 0) break;
        }
      }
      i++;
    }
    const argsRaw = headerBody.slice(argsStart, i);
    if (i < len && headerBody.charCodeAt(i) === 41) i++;
    while (i < len && headerBody.charCodeAt(i) <= 32) i++;
    if (i < len && headerBody.charCodeAt(i) === 59) i++;

    const args = parseSpfArgs(argsRaw);
    if (keyword === "FILE_DESCRIPTION") {
      const descs = extractParamList(args[0])
        .map((item) => extractParamString(item))
        .filter((s): s is string => typeof s === "string");
      metadata.descriptions.push(...descs);
      const impl = extractParamString(args[1]);
      if (impl !== undefined) metadata.implementationLevel = impl;
    } else if (keyword === "FILE_NAME") {
      metadata.fileName = extractParamString(args[0]);
      metadata.timeStamp = extractParamString(args[1]);
      metadata.author = joinStringList(args[2]);
      metadata.organization = joinStringList(args[3]);
      metadata.preprocessorVersion = extractParamString(args[4]);
      metadata.originatingSystem = extractParamString(args[5]);
      metadata.authorization = extractParamString(args[6]);
    } else if (keyword === "FILE_SCHEMA") {
      const schemas = extractParamList(args[0])
        .map((item) => extractParamString(item))
        .filter((s): s is string => typeof s === "string");
      metadata.schemas.push(...schemas);
    }
  }

  return metadata;
}
