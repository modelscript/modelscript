// SPDX-License-Identifier: AGPL-3.0-or-later

import { IfcErrorCode, formatIfcErrorCode } from "../errors.js";
import {
  IFC_SCHEMA_ENTITIES,
  registerExtendedSchemaEntities,
  type IfcSchemaAttribute,
  type IfcSchemaEntityDef,
} from "../schema.js";
import type { IfcDiagnostic, IfcDocumentIndex, IfcEntityRecord, IfcParamValue } from "../types.js";

const a = (name: string, type: string, optional = false, isList = false): IfcSchemaAttribute =>
  isList ? { name, type, optional, isList: true } : { name, type, optional };

/**
 * Extended IFC4 + IFC4X3_ADD2 EXPRESS entity definitions complementing
 * `IFC_SCHEMA_ENTITIES` in `../schema.ts` with 240+ additional distinct entities
 * across Civil/Infrastructure, Structural Analysis, MEP/HVAC/Electrical/Controls,
 * Scheduling/Cost/Resources/Actors, and Advanced Geometry/Alignment/Presentation.
 */
export const IFC4X3_EXTENDED_ENTITIES: Record<string, IfcSchemaEntityDef> = {
  // ── Civil, Marine, Geotech, Elements & Types ─────────────────────────────────
  IFCMARINEPART: {
    supertype: "IFCFACILITYPART",
    attributes: [a("PredefinedType", "IfcMarinePartTypeEnum", true)],
    doc: "IFC4X3 spatial subdivision of a marine facility or port structure.",
  },
  IFCELEMENTASSEMBLY: {
    supertype: "IFCELEMENT",
    attributes: [
      a("AssemblyPlace", "IfcAssemblyPlaceEnum", true),
      a("PredefinedType", "IfcElementAssemblyTypeEnum", true),
    ],
    doc: "Composite assembly of structural, precast, or infrastructure elements.",
  },
  IFCELEMENTASSEMBLYTYPE: {
    supertype: "IFCELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcElementAssemblyTypeEnum")],
    doc: "Type definition for element assemblies.",
  },
  IFCELEMENTCOMPONENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for minor element components and fasteners.",
  },
  IFCCOURSE: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcCourseTypeEnum", true)],
    doc: "IFC4X3 layered pavement, ballast, or track bed course.",
  },
  IFCCOURSETYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcCourseTypeEnum")],
    doc: "Type definition for pavement and track courses.",
  },
  IFCGEOTECHNICALELEMENT: {
    supertype: "IFCELEMENT",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 abstract generalization of geotechnical strata, boreholes, and assemblies.",
  },
  IFCGEOTECHNICALASSEMBLY: {
    supertype: "IFCGEOTECHNICALELEMENT",
    abstract: true,
    attributes: [],
    doc: "IFC4X3 abstract container for assembled geotechnical ground models.",
  },
  IFCGEOMODEL: {
    supertype: "IFCGEOTECHNICALASSEMBLY",
    attributes: [],
    doc: "IFC4X3 3D volumetric geological or geotechnical ground model.",
  },
  IFCGEOSLICE: {
    supertype: "IFCGEOTECHNICALASSEMBLY",
    attributes: [],
    doc: "IFC4X3 2D cross-sectional slice through a geotechnical ground model.",
  },
  IFCTENDONCONDUIT: {
    supertype: "IFCREINFORCINGELEMENT",
    attributes: [a("PredefinedType", "IfcTendonConduitTypeEnum", true)],
    doc: "IFC4X3 duct or sheath housing post-tensioning tendons.",
  },
  IFCTENDONCONDUITTYPE: {
    supertype: "IFCREINFORCINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcTendonConduitTypeEnum")],
    doc: "Type definition for tendon conduits.",
  },
  IFCREINFORCINGELEMENTTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for reinforcing bars, meshes, and tendons.",
  },
  IFCREINFORCINGBARTYPE: {
    supertype: "IFCREINFORCINGELEMENTTYPE",
    attributes: [
      a("PredefinedType", "IfcReinforcingBarTypeEnum"),
      a("NominalDiameter", "IfcPositiveLengthMeasure", true),
      a("CrossSectionArea", "IfcAreaMeasure", true),
      a("BarLength", "IfcPositiveLengthMeasure", true),
      a("BarSurface", "IfcReinforcingBarSurfaceEnum", true),
      a("BendingShapeCode", "IfcLabel", true),
      a("BendingParameters", "IfcBendingParameterSelect", true, true),
    ],
    doc: "Type definition for concrete reinforcing bars.",
  },
  IFCREINFORCINGMESHTYPE: {
    supertype: "IFCREINFORCINGELEMENTTYPE",
    attributes: [
      a("PredefinedType", "IfcReinforcingMeshTypeEnum"),
      a("MeshLength", "IfcPositiveLengthMeasure", true),
      a("MeshWidth", "IfcPositiveLengthMeasure", true),
      a("LongitudinalBarNominalDiameter", "IfcPositiveLengthMeasure", true),
      a("TransverseBarNominalDiameter", "IfcPositiveLengthMeasure", true),
      a("LongitudinalBarCrossSectionArea", "IfcAreaMeasure", true),
      a("TransverseBarCrossSectionArea", "IfcAreaMeasure", true),
      a("LongitudinalBarSpacing", "IfcPositiveLengthMeasure", true),
      a("TransverseBarSpacing", "IfcPositiveLengthMeasure", true),
      a("BendingShapeCode", "IfcLabel", true),
      a("BendingParameters", "IfcBendingParameterSelect", true, true),
    ],
    doc: "Type definition for welded reinforcing meshes.",
  },
  IFCTENDONTYPE: {
    supertype: "IFCREINFORCINGELEMENTTYPE",
    attributes: [
      a("PredefinedType", "IfcTendonTypeEnum"),
      a("NominalDiameter", "IfcPositiveLengthMeasure", true),
      a("CrossSectionArea", "IfcAreaMeasure", true),
      a("SheathDiameter", "IfcPositiveLengthMeasure", true),
    ],
    doc: "Type definition for prestressing or post-tensioning tendons.",
  },
  IFCTENDONANCHORTYPE: {
    supertype: "IFCREINFORCINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcTendonAnchorTypeEnum")],
    doc: "Type definition for tendon anchorage assemblies.",
  },
  IFCDEEPFOUNDATION: {
    supertype: "IFCBUILTELEMENT",
    attributes: [],
    doc: "IFC4X3 deep foundation element transferring loads to deeper competent strata.",
  },
  IFCDEEPFOUNDATIONTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [],
    doc: "Type definition for deep foundation elements.",
  },
  IFCCAISSONFOUNDATION: {
    supertype: "IFCDEEPFOUNDATION",
    attributes: [a("PredefinedType", "IfcCaissonFoundationTypeEnum", true)],
    doc: "IFC4X3 watertight or shaft caisson deep foundation.",
  },
  IFCCAISSONFOUNDATIONTYPE: {
    supertype: "IFCDEEPFOUNDATIONTYPE",
    attributes: [a("PredefinedType", "IfcCaissonFoundationTypeEnum")],
    doc: "Type definition for caisson foundations.",
  },
  IFCBEARING: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [a("PredefinedType", "IfcBearingTypeEnum", true)],
    doc: "IFC4X3 structural bridge or building bearing accommodating loads and movements.",
  },
  IFCBEARINGTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcBearingTypeEnum")],
    doc: "Type definition for structural bearings.",
  },
  IFCVIBRATIONDAMPER: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [a("PredefinedType", "IfcVibrationDamperTypeEnum", true)],
    doc: "IFC4X3 seismic or wind energy dissipation damper.",
  },
  IFCVIBRATIONDAMPERTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcVibrationDamperTypeEnum")],
    doc: "Type definition for vibration dampers.",
  },
  IFCVIBRATIONISOLATOR: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [a("PredefinedType", "IfcVibrationIsolatorTypeEnum", true)],
    doc: "Base isolator or elastomeric vibration isolation mount.",
  },
  IFCVIBRATIONISOLATORTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcVibrationIsolatorTypeEnum")],
    doc: "Type definition for vibration isolators.",
  },
  IFCCIVILELEMENT: {
    supertype: "IFCELEMENT",
    attributes: [],
    doc: "General civil engineering element.",
  },
  IFCCIVILELEMENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    attributes: [],
    doc: "Type definition for civil engineering elements.",
  },
  IFCGEOGRAPHICELEMENT: {
    supertype: "IFCELEMENT",
    attributes: [a("PredefinedType", "IfcGeographicElementTypeEnum", true)],
    doc: "Site feature such as terrain, vegetation, or utility marker.",
  },
  IFCGEOGRAPHICELEMENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcGeographicElementTypeEnum")],
    doc: "Type definition for geographic site features.",
  },
  IFCDISCRETEACCESSORY: {
    supertype: "IFCELEMENTCOMPONENT",
    attributes: [a("PredefinedType", "IfcDiscreteAccessoryTypeEnum", true)],
    doc: "Discrete connection plate, bracket, or accessory.",
  },
  IFCDISCRETEACCESSORYTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcDiscreteAccessoryTypeEnum")],
    doc: "Type definition for discrete accessories.",
  },
  IFCFASTENERTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcFastenerTypeEnum")],
    doc: "Type definition for general fasteners.",
  },
  IFCMECHANICALFASTENERTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [
      a("PredefinedType", "IfcMechanicalFastenerTypeEnum"),
      a("NominalDiameter", "IfcPositiveLengthMeasure", true),
      a("NominalLength", "IfcPositiveLengthMeasure", true),
    ],
    doc: "Type definition for bolts, anchors, and mechanical fasteners.",
  },
  IFCPAVEMENTTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcPavementTypeEnum")],
    doc: "Type definition for road or airfield pavements.",
  },
  IFCKERBTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcKerbTypeEnum")],
    doc: "Type definition for roadway kerbs and edgings.",
  },
  IFCRAILTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcRailTypeEnum")],
    doc: "Type definition for railway running and check rails.",
  },
  IFCTRACKELEMENTTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcTrackElementTypeEnum")],
    doc: "Type definition for railway sleepers, turnouts, and track assemblies.",
  },
  IFCSIGNTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcSignTypeEnum")],
    doc: "Type definition for traffic, rail, or wayfinding signs.",
  },
  IFCSIGNALTYPE: {
    supertype: "IFCELEMENTCOMPONENTTYPE",
    attributes: [a("PredefinedType", "IfcSignalTypeEnum")],
    doc: "Type definition for traffic and railway signals.",
  },
  IFCMOORINGDEVICE: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcMooringDeviceTypeEnum", true)],
    doc: "IFC4X3 marine bollard, cleat, or mooring hook.",
  },
  IFCMOORINGDEVICETYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcMooringDeviceTypeEnum")],
    doc: "Type definition for marine mooring devices.",
  },
  IFCIMPACTPROTECTIONDEVICE: {
    supertype: "IFCBUILTELEMENT",
    attributes: [a("PredefinedType", "IfcImpactProtectionDeviceTypeEnum", true)],
    doc: "IFC4X3 crash cushion, guardrail terminal, or marine fender.",
  },
  IFCIMPACTPROTECTIONDEVICETYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcImpactProtectionDeviceTypeEnum")],
    doc: "Type definition for impact protection devices.",
  },
  IFCCONVEYORSEGMENT: {
    supertype: "IFCFLOWSEGMENT",
    attributes: [a("PredefinedType", "IfcConveyorSegmentTypeEnum", true)],
    doc: "IFC4X3 bulk material or baggage conveyor segment.",
  },
  IFCCONVEYORSEGMENTTYPE: {
    supertype: "IFCFLOWSEGMENTTYPE",
    attributes: [a("PredefinedType", "IfcConveyorSegmentTypeEnum")],
    doc: "Type definition for conveyor segments.",
  },
  IFCLIQUIDTERMINAL: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcLiquidTerminalTypeEnum", true)],
    doc: "IFC4X3 scupper, drain, or marine loading arm terminal.",
  },
  IFCLIQUIDTERMINALTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcLiquidTerminalTypeEnum")],
    doc: "Type definition for liquid terminals.",
  },
  IFCSURFACEFEATURE: {
    supertype: "IFCFEATUREELEMENT",
    attributes: [a("PredefinedType", "IfcSurfaceFeatureTypeEnum", true)],
    doc: "Surface marking, treatment, or defect feature applied to an element.",
  },
  IFCVOIDINGFEATURE: {
    supertype: "IFCFEATUREELEMENTSUBTRACTION",
    attributes: [a("PredefinedType", "IfcVoidingFeatureTypeEnum", true)],
    doc: "Cutout, chamfer, miter, or hole subtracting volume from an element.",
  },
  IFCTRANSPORTELEMENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcTransportElementTypeEnum")],
    doc: "Type definition for elevators, escalators, and transport equipment.",
  },
  IFCBUILT_SYSTEM: {
    supertype: "IFCSYSTEM",
    attributes: [a("PredefinedType", "IfcBuiltSystemTypeEnum", true)],
    doc: "IFC4X3 functional system of built elements such as structural framing or track.",
  },
  IFCBUILDINGELEMENTPROXYTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcBuildingElementProxyTypeEnum")],
    doc: "Type definition for generic building element proxies.",
  },
  IFCFOOTINGTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcFootingTypeEnum")],
    doc: "Type definition for foundation footings.",
  },
  IFCPILETYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcPileTypeEnum")],
    doc: "Type definition for foundation piles.",
  },
  IFCROOFTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcRoofTypeEnum")],
    doc: "Type definition for roof assemblies.",
  },
  IFCSTAIRTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcStairTypeEnum")],
    doc: "Type definition for stair assemblies.",
  },
  IFCSTAIRFLIGHTTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcStairFlightTypeEnum")],
    doc: "Type definition for stair flights.",
  },
  IFCRAMPTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcRampTypeEnum")],
    doc: "Type definition for ramp assemblies.",
  },
  IFCRAMPFLIGHTTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcRampFlightTypeEnum")],
    doc: "Type definition for ramp flights.",
  },
  IFCRAILINGTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcRailingTypeEnum")],
    doc: "Type definition for railings and guardrails.",
  },
  IFCCOVERINGTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcCoveringTypeEnum")],
    doc: "Type definition for floor, ceiling, or wall coverings.",
  },
  IFCCURTAINWALLTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcCurtainWallTypeEnum")],
    doc: "Type definition for curtain wall systems.",
  },
  IFCMEMBERTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcMemberTypeEnum")],
    doc: "Type definition for structural framing members.",
  },
  IFCPLATETYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcPlateTypeEnum")],
    doc: "Type definition for planar structural plates or panels.",
  },
  IFCCHIMNEYTYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcChimneyTypeEnum")],
    doc: "Type definition for chimneys and flues.",
  },
  IFCSHADINGDEVICETYPE: {
    supertype: "IFCBUILTELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcShadingDeviceTypeEnum")],
    doc: "Type definition for solar shading louvers and overhangs.",
  },
  IFCEXTERNALSPATIALSTRUCTUREELEMENT: {
    supertype: "IFCSPATIALELEMENT",
    abstract: true,
    attributes: [],
    doc: "Abstract spatial element representing external space outside the building envelope.",
  },
  IFCEXTERNALSPATIALELEMENT: {
    supertype: "IFCEXTERNALSPATIALSTRUCTUREELEMENT",
    attributes: [a("PredefinedType", "IfcExternalSpatialElementTypeEnum", true)],
    doc: "External ambient, earth, or water spatial region bounding a building.",
  },

  // ── Structural Analysis ─────────────────────────────────────────────────────
  IFCSTRUCTURALACTIVITY: {
    supertype: "IFCPRODUCT",
    abstract: true,
    attributes: [a("AppliedLoad", "IfcStructuralLoad"), a("GlobalOrLocal", "IfcGlobalOrLocalEnum")],
    doc: "Abstract structural analysis action or support reaction.",
  },
  IFCSTRUCTURALCURVEACTION: {
    supertype: "IFCSTRUCTURALACTION",
    attributes: [
      a("ProjectedOrTrue", "IfcProjectedOrTrueLengthEnum", true),
      a("PredefinedType", "IfcStructuralCurveActivityTypeEnum"),
    ],
    doc: "Structural action distributed along a 1D curve.",
  },
  IFCSTRUCTURALLINEARACTION: {
    supertype: "IFCSTRUCTURALCURVEACTION",
    attributes: [],
    doc: "Linearly varying or uniform structural action applied along a curve member.",
  },
  IFCSTRUCTURALSURFACEACTION: {
    supertype: "IFCSTRUCTURALACTION",
    attributes: [
      a("ProjectedOrTrue", "IfcProjectedOrTrueLengthEnum", true),
      a("PredefinedType", "IfcStructuralSurfaceActivityTypeEnum"),
    ],
    doc: "Structural action distributed over a 2D surface.",
  },
  IFCSTRUCTURALPLANARACTION: {
    supertype: "IFCSTRUCTURALSURFACEACTION",
    attributes: [],
    doc: "Planar structural load distributed across a surface member.",
  },
  IFCSTRUCTURALPOINTACTION: {
    supertype: "IFCSTRUCTURALACTION",
    attributes: [],
    doc: "Concentrated point force or moment applied at a structural node.",
  },
  IFCSTRUCTURALCURVEMEMBERVARYING: {
    supertype: "IFCSTRUCTURALCURVEMEMBER",
    attributes: [],
    doc: "1D structural curve member with varying cross-sectional properties.",
  },
  IFCSTRUCTURALSURFACEMEMBERVARYING: {
    supertype: "IFCSTRUCTURALSURFACEMEMBER",
    attributes: [],
    doc: "2D structural surface member with varying thickness.",
  },
  IFCSTRUCTURALCURVECONNECTION: {
    supertype: "IFCSTRUCTURALCONNECTION",
    attributes: [a("Axis", "IfcDirection")],
    doc: "1D structural line support or edge hinge connection.",
  },
  IFCSTRUCTURALSURFACECONNECTION: {
    supertype: "IFCSTRUCTURALCONNECTION",
    attributes: [],
    doc: "2D structural surface support or elastic foundation connection.",
  },
  IFCSTRUCTURALPOINTREACTION: {
    supertype: "IFCSTRUCTURALREACTION",
    attributes: [],
    doc: "Concentrated support reaction force or moment at a node.",
  },
  IFCSTRUCTURALCURVEREACTION: {
    supertype: "IFCSTRUCTURALREACTION",
    attributes: [a("PredefinedType", "IfcStructuralCurveActivityTypeEnum")],
    doc: "Support reaction distributed along a line support.",
  },
  IFCSTRUCTURALSURFACEREACTION: {
    supertype: "IFCSTRUCTURALREACTION",
    attributes: [a("PredefinedType", "IfcStructuralSurfaceActivityTypeEnum")],
    doc: "Support reaction distributed across a surface support.",
  },
  IFCSTRUCTURALANALYSISMODEL: {
    supertype: "IFCSYSTEM",
    attributes: [
      a("PredefinedType", "IfcAnalysisModelTypeEnum"),
      a("OrientationOf2DPlane", "IfcAxis2Placement3D", true),
      a("LoadedBy", "IfcStructuralLoadGroup", true, true),
      a("HasResults", "IfcStructuralResultGroup", true, true),
      a("SharedPlacement", "IfcObjectPlacement", true),
    ],
    doc: "Structural idealization model grouping members, connections, load cases, and results.",
  },
  IFCSTRUCTURALLOADGROUP: {
    supertype: "IFCGROUP",
    attributes: [
      a("PredefinedType", "IfcLoadGroupTypeEnum"),
      a("ActionType", "IfcActionTypeEnum"),
      a("ActionSource", "IfcActionSourceTypeEnum"),
      a("Coefficient", "IfcRatioMeasure", true),
      a("Purpose", "IfcLabel", true),
    ],
    doc: "Group of structural actions representing a load case or load combination.",
  },
  IFCSTRUCTURALLOADCASE: {
    supertype: "IFCSTRUCTURALLOADGROUP",
    attributes: [a("SelfWeightCoefficients", "IfcRatioMeasure", true, true)],
    doc: "Elementary structural load case with optional self-weight multipliers.",
  },
  IFCSTRUCTURALLOAD: {
    abstract: true,
    attributes: [a("Name", "IfcLabel", true)],
    doc: "Abstract structural load or displacement value.",
  },
  IFCSTRUCTURALLOADSTATIC: {
    supertype: "IFCSTRUCTURALLOAD",
    abstract: true,
    attributes: [],
    doc: "Abstract static structural load.",
  },
  IFCSTRUCTURALLOADCONFIGURATION: {
    supertype: "IFCSTRUCTURALLOAD",
    attributes: [a("Values", "IfcStructuralLoadOrResult", false, true), a("Locations", "IfcLengthMeasure", true, true)],
    doc: "Composite structural load configuration defined at multiple locations.",
  },
  IFCSTRUCTURALLOADSINGLEFORCE: {
    supertype: "IFCSTRUCTURALLOADSTATIC",
    attributes: [
      a("ForceX", "IfcForceMeasure", true),
      a("ForceY", "IfcForceMeasure", true),
      a("ForceZ", "IfcForceMeasure", true),
      a("MomentX", "IfcTorqueMeasure", true),
      a("MomentY", "IfcTorqueMeasure", true),
      a("MomentZ", "IfcTorqueMeasure", true),
    ],
    doc: "Concentrated static force and moment vector.",
  },
  IFCSTRUCTURALLOADLINEARFORCE: {
    supertype: "IFCSTRUCTURALLOADSTATIC",
    attributes: [
      a("LinearForceX", "IfcLinearForceMeasure", true),
      a("LinearForceY", "IfcLinearForceMeasure", true),
      a("LinearForceZ", "IfcLinearForceMeasure", true),
      a("LinearMomentX", "IfcLinearMomentMeasure", true),
      a("LinearMomentY", "IfcLinearMomentMeasure", true),
      a("LinearMomentZ", "IfcLinearMomentMeasure", true),
    ],
    doc: "Static line force and moment per unit length.",
  },
  IFCSTRUCTURALLOADPLANARFORCE: {
    supertype: "IFCSTRUCTURALLOADSTATIC",
    attributes: [
      a("PlanarForceX", "IfcPlanarForceMeasure", true),
      a("PlanarForceY", "IfcPlanarForceMeasure", true),
      a("PlanarForceZ", "IfcPlanarForceMeasure", true),
    ],
    doc: "Static distributed surface pressure or shear load.",
  },
  IFCSTRUCTURALLOADSINGLEDISPLACEMENT: {
    supertype: "IFCSTRUCTURALLOADSTATIC",
    attributes: [
      a("DisplacementX", "IfcLengthMeasure", true),
      a("DisplacementY", "IfcLengthMeasure", true),
      a("DisplacementZ", "IfcLengthMeasure", true),
      a("RotationalDisplacementRX", "IfcPlaneAngleMeasure", true),
      a("RotationalDisplacementRY", "IfcPlaneAngleMeasure", true),
      a("RotationalDisplacementRZ", "IfcPlaneAngleMeasure", true),
    ],
    doc: "Prescribed static nodal displacement or rotation.",
  },
  IFCSTRUCTURALLOADTEMPERATURE: {
    supertype: "IFCSTRUCTURALLOADSTATIC",
    attributes: [
      a("DeltaTConstant", "IfcThermodynamicTemperatureMeasure", true),
      a("DeltaTY", "IfcThermodynamicTemperatureMeasure", true),
      a("DeltaTZ", "IfcThermodynamicTemperatureMeasure", true),
    ],
    doc: "Uniform and gradient thermal load on structural members.",
  },
  IFCSTRUCTURALRESULTGROUP: {
    supertype: "IFCGROUP",
    attributes: [
      a("TheoryType", "IfcAnalysisTheoryTypeEnum"),
      a("ResultForLoadGroup", "IfcStructuralLoadGroup", true),
      a("IsLinear", "IfcBoolean"),
    ],
    doc: "Group of structural analysis reactions and displacements for a load group.",
  },
  IFCBOUNDARYCONDITION: {
    abstract: true,
    attributes: [a("Name", "IfcLabel", true)],
    doc: "Abstract structural support stiffness or restraint condition.",
  },
  IFCBOUNDARYNODECONDITION: {
    supertype: "IFCBOUNDARYCONDITION",
    attributes: [
      a("TranslationalStiffnessX", "IfcTranslationalStiffnessSelect", true),
      a("TranslationalStiffnessY", "IfcTranslationalStiffnessSelect", true),
      a("TranslationalStiffnessZ", "IfcTranslationalStiffnessSelect", true),
      a("RotationalStiffnessX", "IfcRotationalStiffnessSelect", true),
      a("RotationalStiffnessY", "IfcRotationalStiffnessSelect", true),
      a("RotationalStiffnessZ", "IfcRotationalStiffnessSelect", true),
    ],
    doc: "Support stiffness and restraint condition at a point node.",
  },
  IFCBOUNDARYEDGECONDITION: {
    supertype: "IFCBOUNDARYCONDITION",
    attributes: [
      a("TranslationalStiffnessByLengthX", "IfcModulusOfTranslationalSubgradeReactionSelect", true),
      a("TranslationalStiffnessByLengthY", "IfcModulusOfTranslationalSubgradeReactionSelect", true),
      a("TranslationalStiffnessByLengthZ", "IfcModulusOfTranslationalSubgradeReactionSelect", true),
      a("RotationalStiffnessByLengthX", "IfcModulusOfRotationalSubgradeReactionSelect", true),
      a("RotationalStiffnessByLengthY", "IfcModulusOfRotationalSubgradeReactionSelect", true),
      a("RotationalStiffnessByLengthZ", "IfcModulusOfRotationalSubgradeReactionSelect", true),
    ],
    doc: "Support stiffness along a 1D structural edge.",
  },
  IFCBOUNDARYFACECONDITION: {
    supertype: "IFCBOUNDARYCONDITION",
    attributes: [
      a("TranslationalStiffnessByAreaX", "IfcModulusOfSubgradeReactionSelect", true),
      a("TranslationalStiffnessByAreaY", "IfcModulusOfSubgradeReactionSelect", true),
      a("TranslationalStiffnessByAreaZ", "IfcModulusOfSubgradeReactionSelect", true),
    ],
    doc: "Winkler subgrade reaction stiffness across a 2D surface.",
  },

  // ── HVAC / MEP / Electrical / Plumbing / Fire / Controls + Types ────────────
  IFCAIRTOAIRHEATRECOVERY: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcAirToAirHeatRecoveryTypeEnum", true)],
    doc: "Sensible or enthalpy heat recovery wheel, plate, or run-around coil.",
  },
  IFCBURNER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcBurnerTypeEnum", true)],
    doc: "Gas, oil, or dual-fuel combustion burner.",
  },
  IFCCONDENSER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcCondenserTypeEnum", true)],
    doc: "Air-cooled, water-cooled, or evaporative refrigerant condenser.",
  },
  IFCCOOLEDBEAM: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcCooledBeamTypeEnum", true)],
    doc: "Active or passive chilled beam terminal heat exchanger.",
  },
  IFCCOOLINGTOWER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcCoolingTowerTypeEnum", true)],
    doc: "Open or closed circuit evaporative heat rejection cooling tower.",
  },
  IFCEVAPORATIVECOOLER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcEvaporativeCoolerTypeEnum", true)],
    doc: "Direct or indirect evaporative air cooler.",
  },
  IFCEVAPORATOR: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcEvaporatorTypeEnum", true)],
    doc: "Direct expansion or flooded refrigerant evaporator.",
  },
  IFCTUBEBUNDLE: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcTubeBundleTypeEnum", true)],
    doc: "Finned or plain heat-transfer tube bundle.",
  },
  IFCUNITARYEQUIPMENT: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcUnitaryEquipmentTypeEnum", true)],
    doc: "Packaged air handling unit, rooftop unit, or split system.",
  },
  IFCENGINE: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcEngineTypeEnum", true)],
    doc: "Internal combustion or turbine prime mover engine.",
  },
  IFCUNITARYCONTROLELEMENT: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcUnitaryControlElementTypeEnum", true)],
    doc: "Integrated thermostat, humidistat, or multi-function control panel.",
  },
  IFCINTERCEPTOR: {
    supertype: "IFCFLOWTREATMENTDEVICE",
    attributes: [a("PredefinedType", "IfcInterceptorTypeEnum", true)],
    doc: "Grease, oil, or sediment separator interceptor.",
  },
  IFCDUCTSILENCER: {
    supertype: "IFCFLOWTREATMENTDEVICE",
    attributes: [a("PredefinedType", "IfcDuctSilencerTypeEnum", true)],
    doc: "Acoustic attenuator installed in an HVAC duct.",
  },
  IFCSTACKTERMINAL: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcStackTerminalTypeEnum", true)],
    doc: "Roof exhaust cowl, vent cap, or rainwear stack terminal.",
  },
  IFCMEDICALDEVICE: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcMedicalDeviceTypeEnum", true)],
    doc: "Medical gas outlet, vacuum regulator, or clinical terminal device.",
  },
  IFCELECTRICFLOWSTORAGEDEVICE: {
    supertype: "IFCFLOWSTORAGEDEVICE",
    attributes: [a("PredefinedType", "IfcElectricFlowStorageDeviceTypeEnum", true)],
    doc: "Battery bank, UPS, or capacitor electrical energy storage.",
  },
  IFCELECTRICFLOWTREATMENTDEVICE: {
    supertype: "IFCFLOWTREATMENTDEVICE",
    attributes: [a("PredefinedType", "IfcElectricFlowTreatmentDeviceTypeEnum", true)],
    doc: "IFC4X3 harmonic filter, surge arrester, or power conditioning device.",
  },
  IFCELECTRICGENERATOR: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcElectricGeneratorTypeEnum", true)],
    doc: "Diesel, gas, or CHP electrical power generator.",
  },
  IFCELECTRICMOTOR: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcElectricMotorTypeEnum", true)],
    doc: "AC or DC electric drive motor.",
  },
  IFCELECTRICTIMECONTROL: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcElectricTimeControlTypeEnum", true)],
    doc: "Time switch, astronomical clock, or relay timer.",
  },
  IFCLAMP: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcLampTypeEnum", true)],
    doc: "Replaceable LED, fluorescent, or HID lamp source.",
  },
  IFCMOTORCONNECTION: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcMotorConnectionTypeEnum", true)],
    doc: "Direct drive, belt, or flexible coupling connecting motor to load.",
  },
  IFCOUTLET: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcOutletTypeEnum", true)],
    doc: "Electrical receptacle, data jack, or communications outlet.",
  },
  IFCPROTECTIVEDEVICETRIPPINGUNIT: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcProtectiveDeviceTrippingUnitTypeEnum", true)],
    doc: "Thermal, magnetic, or electronic relay tripping unit.",
  },
  IFCSOLARDEVICE: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcSolarDeviceTypeEnum", true)],
    doc: "Photovoltaic module or solar thermal collector.",
  },
  IFCTRANSFORMER: {
    supertype: "IFCENERGYCONVERSIONDEVICE",
    attributes: [a("PredefinedType", "IfcTransformerTypeEnum", true)],
    doc: "Step-up, step-down, or isolation electrical power transformer.",
  },
  IFCAUDIOVISUALAPPLIANCE: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcAudioVisualApplianceTypeEnum", true)],
    doc: "Display, projector, speaker, or conferencing terminal.",
  },
  IFCCOMMUNICATIONSAPPLIANCE: {
    supertype: "IFCFLOWTERMINAL",
    attributes: [a("PredefinedType", "IfcCommunicationsApplianceTypeEnum", true)],
    doc: "Router, switch, access point, or telecom device.",
  },
  IFCFLOWINSTRUMENT: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENT",
    attributes: [a("PredefinedType", "IfcFlowInstrumentTypeEnum", true)],
    doc: "Local pressure gauge, thermometer, or ammeter indicator.",
  },
  IFCCONDUITSEGMENT: {
    supertype: "IFCFLOWSEGMENT",
    attributes: [a("PredefinedType", "IfcConduitSegmentTypeEnum", true)],
    doc: "Rigid or flexible electrical conduit raceway segment.",
  },
  IFCCONDUITFITTING: {
    supertype: "IFCFLOWFITTING",
    attributes: [a("PredefinedType", "IfcConduitFittingTypeEnum", true)],
    doc: "Conduit elbow, tee, coupling, or junction fitting.",
  },
  IFCFLOWMETER: {
    supertype: "IFCFLOWCONTROLLER",
    attributes: [a("PredefinedType", "IfcFlowMeterTypeEnum", true)],
    doc: "Energy, water, gas, or electric sub-metering device.",
  },

  // MEP & Distribution Element Types
  IFCDISTRIBUTIONFLOWELEMENTTYPE: {
    supertype: "IFCDISTRIBUTIONELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for distribution flow elements.",
  },
  IFCDISTRIBUTIONCONTROLELEMENTTYPE: {
    supertype: "IFCDISTRIBUTIONELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for building automation control elements.",
  },
  IFCDISTRIBUTIONCHAMBERELEMENTTYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcDistributionChamberElementTypeEnum")],
    doc: "Type definition for manholes, valve pits, and distribution chambers.",
  },
  IFCENERGYCONVERSIONDEVICETYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for energy conversion devices.",
  },
  IFCFLOWCONTROLLERTYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for flow controllers.",
  },
  IFCFLOWFITTINGTYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for pipe, duct, and cable fittings.",
  },
  IFCFLOWMOVINGDEVICETYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for pumps, fans, and compressors.",
  },
  IFCFLOWSEGMENTTYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for pipe, duct, and cable segments.",
  },
  IFCFLOWSTORAGEDEVICETYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for tanks and storage devices.",
  },
  IFCFLOWTERMINALTYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for distribution terminals.",
  },
  IFCFLOWTREATMENTDEVICETYPE: {
    supertype: "IFCDISTRIBUTIONFLOWELEMENTTYPE",
    abstract: true,
    attributes: [],
    doc: "Abstract type definition for filters and treatment devices.",
  },
  IFCAIRTERMINALTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcAirTerminalTypeEnum")],
    doc: "Type definition for air diffusers, grilles, and registers.",
  },
  IFCAIRTERMINALBOXTYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcAirTerminalBoxTypeEnum")],
    doc: "Type definition for VAV/CAV terminal boxes.",
  },
  IFCAIRTOAIRHEATRECOVERYTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcAirToAirHeatRecoveryTypeEnum")],
    doc: "Type definition for air-to-air heat recovery units.",
  },
  IFCBOILERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcBoilerTypeEnum")],
    doc: "Type definition for boilers.",
  },
  IFCBURNERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcBurnerTypeEnum")],
    doc: "Type definition for combustion burners.",
  },
  IFCCHILLERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcChillerTypeEnum")],
    doc: "Type definition for chillers.",
  },
  IFCCOILTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcCoilTypeEnum")],
    doc: "Type definition for heat-exchange coils.",
  },
  IFCCOMPRESSORTYPE: {
    supertype: "IFCFLOWMOVINGDEVICETYPE",
    attributes: [a("PredefinedType", "IfcCompressorTypeEnum")],
    doc: "Type definition for compressors.",
  },
  IFCCONDENSERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcCondenserTypeEnum")],
    doc: "Type definition for condensers.",
  },
  IFCCOOLEDBEAMTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcCooledBeamTypeEnum")],
    doc: "Type definition for chilled beams.",
  },
  IFCCOOLINGTOWERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcCoolingTowerTypeEnum")],
    doc: "Type definition for cooling towers.",
  },
  IFCDAMPERTYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcDamperTypeEnum")],
    doc: "Type definition for air dampers.",
  },
  IFCDUCTSEGMENTTYPE: {
    supertype: "IFCFLOWSEGMENTTYPE",
    attributes: [a("PredefinedType", "IfcDuctSegmentTypeEnum")],
    doc: "Type definition for HVAC duct segments.",
  },
  IFCDUCTFITTINGTYPE: {
    supertype: "IFCFLOWFITTINGTYPE",
    attributes: [a("PredefinedType", "IfcDuctFittingTypeEnum")],
    doc: "Type definition for HVAC duct fittings.",
  },
  IFCDUCTSILENCERTYPE: {
    supertype: "IFCFLOWTREATMENTDEVICETYPE",
    attributes: [a("PredefinedType", "IfcDuctSilencerTypeEnum")],
    doc: "Type definition for duct silencers.",
  },
  IFCEVAPORATIVECOOLERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcEvaporativeCoolerTypeEnum")],
    doc: "Type definition for evaporative coolers.",
  },
  IFCEVAPORATORTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcEvaporatorTypeEnum")],
    doc: "Type definition for evaporators.",
  },
  IFCFANTYPE: {
    supertype: "IFCFLOWMOVINGDEVICETYPE",
    attributes: [a("PredefinedType", "IfcFanTypeEnum")],
    doc: "Type definition for fans.",
  },
  IFCFILTERTYPE: {
    supertype: "IFCFLOWTREATMENTDEVICETYPE",
    attributes: [a("PredefinedType", "IfcFilterTypeEnum")],
    doc: "Type definition for air and fluid filters.",
  },
  IFCHEATEXCHANGERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcHeatExchangerTypeEnum")],
    doc: "Type definition for heat exchangers.",
  },
  IFCHUMIDIFIERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcHumidifierTypeEnum")],
    doc: "Type definition for humidifiers.",
  },
  IFCPIPESEGMENTTYPE: {
    supertype: "IFCFLOWSEGMENTTYPE",
    attributes: [a("PredefinedType", "IfcPipeSegmentTypeEnum")],
    doc: "Type definition for pipe segments.",
  },
  IFCPIPEFITTINGTYPE: {
    supertype: "IFCFLOWFITTINGTYPE",
    attributes: [a("PredefinedType", "IfcPipeFittingTypeEnum")],
    doc: "Type definition for pipe fittings.",
  },
  IFCPUMPTYPE: {
    supertype: "IFCFLOWMOVINGDEVICETYPE",
    attributes: [a("PredefinedType", "IfcPumpTypeEnum")],
    doc: "Type definition for pumps.",
  },
  IFCSPACEHEATERTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcSpaceHeaterTypeEnum")],
    doc: "Type definition for radiators and space heaters.",
  },
  IFCTANKTYPE: {
    supertype: "IFCFLOWSTORAGEDEVICETYPE",
    attributes: [a("PredefinedType", "IfcTankTypeEnum")],
    doc: "Type definition for fluid storage tanks.",
  },
  IFCTUBEBUNDLETYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcTubeBundleTypeEnum")],
    doc: "Type definition for tube bundles.",
  },
  IFCUNITARYEQUIPMENTTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcUnitaryEquipmentTypeEnum")],
    doc: "Type definition for unitary HVAC equipment.",
  },
  IFCUNITARYCONTROLELEMENTTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcUnitaryControlElementTypeEnum")],
    doc: "Type definition for unitary control elements.",
  },
  IFCVALVETYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcValveTypeEnum")],
    doc: "Type definition for valves.",
  },
  IFCWASTETERMINALTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcWasteTerminalTypeEnum")],
    doc: "Type definition for floor drains and waste traps.",
  },
  IFCFIRESUPPRESSIONTERMINALTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcFireSuppressionTerminalTypeEnum")],
    doc: "Type definition for fire sprinklers and hydrants.",
  },
  IFCINTERCEPTORTYPE: {
    supertype: "IFCFLOWTREATMENTDEVICETYPE",
    attributes: [a("PredefinedType", "IfcInterceptorTypeEnum")],
    doc: "Type definition for interceptors.",
  },
  IFCSTACKTERMINALTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcStackTerminalTypeEnum")],
    doc: "Type definition for stack terminals.",
  },
  IFCSANITARYTERMINALTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcSanitaryTerminalTypeEnum")],
    doc: "Type definition for sanitary plumbing fixtures.",
  },
  IFCMEDICALDEVICETYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcMedicalDeviceTypeEnum")],
    doc: "Type definition for medical gas and clinical terminals.",
  },
  IFCELECTRICAPPLIANCETYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcElectricApplianceTypeEnum")],
    doc: "Type definition for electrical appliances.",
  },
  IFCELECTRICDISTRIBUTIONBOARDTYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcElectricDistributionBoardTypeEnum")],
    doc: "Type definition for electrical distribution panels and switchgear.",
  },
  IFCELECTRICFLOWSTORAGEDEVICETYPE: {
    supertype: "IFCFLOWSTORAGEDEVICETYPE",
    attributes: [a("PredefinedType", "IfcElectricFlowStorageDeviceTypeEnum")],
    doc: "Type definition for electrical battery and UPS storage.",
  },
  IFCELECTRICGENERATORTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcElectricGeneratorTypeEnum")],
    doc: "Type definition for electric generators.",
  },
  IFCELECTRICMOTORTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcElectricMotorTypeEnum")],
    doc: "Type definition for electric motors.",
  },
  IFCELECTRICTIMECONTROLTYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcElectricTimeControlTypeEnum")],
    doc: "Type definition for electric time controls.",
  },
  IFCJUNCTIONBOXTYPE: {
    supertype: "IFCFLOWFITTINGTYPE",
    attributes: [a("PredefinedType", "IfcJunctionBoxTypeEnum")],
    doc: "Type definition for electrical junction boxes.",
  },
  IFCLAMPTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcLampTypeEnum")],
    doc: "Type definition for lamps.",
  },
  IFCLIGHTFIXTURETYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcLightFixtureTypeEnum")],
    doc: "Type definition for luminaires and light fixtures.",
  },
  IFCMOTORCONNECTIONTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcMotorConnectionTypeEnum")],
    doc: "Type definition for motor couplings.",
  },
  IFCOUTLETTYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcOutletTypeEnum")],
    doc: "Type definition for power and data outlets.",
  },
  IFCPROTECTIVEDEVICETYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcProtectiveDeviceTypeEnum")],
    doc: "Type definition for circuit breakers and fuses.",
  },
  IFCPROTECTIVEDEVICETRIPPINGUNITTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcProtectiveDeviceTrippingUnitTypeEnum")],
    doc: "Type definition for protective tripping units.",
  },
  IFCSOLARDEVICETYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcSolarDeviceTypeEnum")],
    doc: "Type definition for solar panels and collectors.",
  },
  IFCSWITCHINGDEVICETYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcSwitchingDeviceTypeEnum")],
    doc: "Type definition for switches and contactors.",
  },
  IFCTRANSFORMERTYPE: {
    supertype: "IFCENERGYCONVERSIONDEVICETYPE",
    attributes: [a("PredefinedType", "IfcTransformerTypeEnum")],
    doc: "Type definition for transformers.",
  },
  IFCAUDIOVISUALAPPLIANCETYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcAudioVisualApplianceTypeEnum")],
    doc: "Type definition for audiovisual equipment.",
  },
  IFCCOMMUNICATIONSAPPLIANCETYPE: {
    supertype: "IFCFLOWTERMINALTYPE",
    attributes: [a("PredefinedType", "IfcCommunicationsApplianceTypeEnum")],
    doc: "Type definition for communications equipment.",
  },
  IFCACTUATORTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcActuatorTypeEnum")],
    doc: "Type definition for actuators.",
  },
  IFCALARMTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcAlarmTypeEnum")],
    doc: "Type definition for alarm devices.",
  },
  IFCCONTROLLERTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcControllerTypeEnum")],
    doc: "Type definition for controllers.",
  },
  IFCFLOWINSTRUMENTTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcFlowInstrumentTypeEnum")],
    doc: "Type definition for flow instruments.",
  },
  IFCSENSORTYPE: {
    supertype: "IFCDISTRIBUTIONCONTROLELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcSensorTypeEnum")],
    doc: "Type definition for sensors.",
  },
  IFCCABLECARRIERSEGMENTTYPE: {
    supertype: "IFCFLOWSEGMENTTYPE",
    attributes: [a("PredefinedType", "IfcCableCarrierSegmentTypeEnum")],
    doc: "Type definition for cable trays and ladders.",
  },
  IFCCABLECARRIERFITTINGTYPE: {
    supertype: "IFCFLOWFITTINGTYPE",
    attributes: [a("PredefinedType", "IfcCableCarrierFittingTypeEnum")],
    doc: "Type definition for cable tray fittings.",
  },
  IFCCABLESEGMENTTYPE: {
    supertype: "IFCFLOWSEGMENTTYPE",
    attributes: [a("PredefinedType", "IfcCableSegmentTypeEnum")],
    doc: "Type definition for power and data cables.",
  },
  IFCCABLEFITTINGTYPE: {
    supertype: "IFCFLOWFITTINGTYPE",
    attributes: [a("PredefinedType", "IfcCableFittingTypeEnum")],
    doc: "Type definition for cable glands and terminations.",
  },
  IFCCONDUITSEGMENTTYPE: {
    supertype: "IFCFLOWSEGMENTTYPE",
    attributes: [a("PredefinedType", "IfcConduitSegmentTypeEnum")],
    doc: "Type definition for electrical conduit segments.",
  },
  IFCCONDUITFITTINGTYPE: {
    supertype: "IFCFLOWFITTINGTYPE",
    attributes: [a("PredefinedType", "IfcConduitFittingTypeEnum")],
    doc: "Type definition for electrical conduit fittings.",
  },
  IFCFLOWMETERTYPE: {
    supertype: "IFCFLOWCONTROLLERTYPE",
    attributes: [a("PredefinedType", "IfcFlowMeterTypeEnum")],
    doc: "Type definition for flow meters.",
  },

  // ── Scheduling, Cost, Actors, Resources & Control ───────────────────────────
  IFCPROCESS: {
    supertype: "IFCOBJECT",
    abstract: true,
    attributes: [a("Identification", "IfcIdentifier", true), a("LongDescription", "IfcText", true)],
    doc: "Abstract activity, task, procedure, or event occurring over time.",
  },
  IFCTASK: {
    supertype: "IFCPROCESS",
    attributes: [
      a("Status", "IfcLabel", true),
      a("WorkMethod", "IfcLabel", true),
      a("IsMilestone", "IfcBoolean"),
      a("Priority", "IfcInteger", true),
      a("TaskTime", "IfcTaskTime", true),
      a("PredefinedType", "IfcTaskTypeEnum", true),
    ],
    doc: "Construction, maintenance, or operational task in a 4D schedule.",
  },
  IFCPROCEDURE: {
    supertype: "IFCPROCESS",
    attributes: [a("PredefinedType", "IfcProcedureTypeEnum", true)],
    doc: "Step-by-step operating, safety, or commissioning procedure.",
  },
  IFCEVENT: {
    supertype: "IFCPROCESS",
    attributes: [
      a("PredefinedType", "IfcEventTypeEnum", true),
      a("EventTriggerType", "IfcEventTriggerTypeEnum", true),
      a("UserDefinedEventTriggerType", "IfcLabel", true),
      a("EventOccurenceTime", "IfcEventTime", true),
    ],
    doc: "Scheduled or triggered milestone event in a process workflow.",
  },
  IFCSCHEDULINGTIME: {
    abstract: true,
    attributes: [
      a("Name", "IfcLabel", true),
      a("DataOrigin", "IfcDataOriginEnum", true),
      a("UserDefinedDataOrigin", "IfcLabel", true),
    ],
    doc: "Abstract scheduling time and duration specification.",
  },
  IFCTASKTIME: {
    supertype: "IFCSCHEDULINGTIME",
    attributes: [
      a("DurationType", "IfcTaskDurationEnum", true),
      a("ScheduleDuration", "IfcDuration", true),
      a("ScheduleStart", "IfcDateTime", true),
      a("ScheduleFinish", "IfcDateTime", true),
      a("EarlyStart", "IfcDateTime", true),
      a("EarlyFinish", "IfcDateTime", true),
      a("LateStart", "IfcDateTime", true),
      a("LateFinish", "IfcDateTime", true),
      a("FreeFloat", "IfcDuration", true),
      a("TotalFloat", "IfcDuration", true),
      a("IsCritical", "IfcBoolean", true),
      a("StatusTime", "IfcDateTime", true),
      a("ActualDuration", "IfcDuration", true),
      a("ActualStart", "IfcDateTime", true),
      a("ActualFinish", "IfcDateTime", true),
      a("RemainingTime", "IfcDuration", true),
      a("Completion", "IfcPositiveRatioMeasure", true),
    ],
    doc: "CPM schedule dates, floats, and actual progress for an `IfcTask`.",
  },
  IFCTASKTIMERECURRING: {
    supertype: "IFCTASKTIME",
    attributes: [a("Recurrence", "IfcRecurrencePattern")],
    doc: "Recurring task schedule specification.",
  },
  IFCEVENTTIME: {
    supertype: "IFCSCHEDULINGTIME",
    attributes: [
      a("ActualDate", "IfcDateTime", true),
      a("EarlyDate", "IfcDateTime", true),
      a("LateDate", "IfcDateTime", true),
      a("ScheduleDate", "IfcDateTime", true),
    ],
    doc: "Scheduled and actual occurrence dates for an `IfcEvent`.",
  },
  IFCLAGTIME: {
    supertype: "IFCSCHEDULINGTIME",
    attributes: [a("LagValue", "IfcTimeOrRatioSelect"), a("DurationType", "IfcTaskDurationEnum")],
    doc: "Lead or lag duration attached to an `IfcRelSequence` dependency.",
  },
  IFCRELSEQUENCE: {
    supertype: "IFCRELCONNECTS",
    attributes: [
      a("RelatingProcess", "IfcProcess"),
      a("RelatedProcess", "IfcProcess"),
      a("TimeLag", "IfcLagTime", true),
      a("SequenceType", "IfcSequenceEnum", true),
      a("UserDefinedSequenceType", "IfcLabel", true),
    ],
    doc: "Predecessor/successor precedence relationship (FS, SS, FF, SF) between processes.",
  },
  IFCRELASSIGNSTOPROCESS: {
    supertype: "IFCRELASSIGNS",
    attributes: [a("RelatingProcess", "IfcProcessSelect"), a("QuantityInProcess", "IfcMeasureWithUnit", true)],
    doc: "Assigns products, resources, or controls to a construction task or process.",
  },
  IFCCONTROL: {
    supertype: "IFCOBJECT",
    abstract: true,
    attributes: [a("Identification", "IfcIdentifier", true)],
    doc: "Abstract project management control governing schedules, costs, or approvals.",
  },
  IFCWORKCONTROL: {
    supertype: "IFCCONTROL",
    abstract: true,
    attributes: [
      a("CreationDate", "IfcDateTime"),
      a("Creators", "IfcPerson", true, true),
      a("Purpose", "IfcLabel", true),
      a("Duration", "IfcDuration", true),
      a("TotalFloat", "IfcDuration", true),
      a("StartTime", "IfcDateTime"),
      a("FinishTime", "IfcDateTime", true),
    ],
    doc: "Abstract container for work plans and work schedules.",
  },
  IFCWORKPLAN: {
    supertype: "IFCWORKCONTROL",
    attributes: [a("PredefinedType", "IfcWorkPlanTypeEnum", true)],
    doc: "Top-level 4D work plan grouping construction or maintenance schedules.",
  },
  IFCWORKSCHEDULE: {
    supertype: "IFCWORKCONTROL",
    attributes: [a("PredefinedType", "IfcWorkScheduleTypeEnum", true)],
    doc: "Detailed 4D construction or maintenance schedule.",
  },
  IFCWORKCALENDAR: {
    supertype: "IFCCONTROL",
    attributes: [
      a("WorkingTimes", "IfcWorkTime", true, true),
      a("ExceptionTimes", "IfcWorkTime", true, true),
      a("PredefinedType", "IfcWorkCalendarTypeEnum", true),
    ],
    doc: "Calendar defining working hours, shifts, and holiday exceptions.",
  },
  IFCWORKTIME: {
    supertype: "IFCSCHEDULINGTIME",
    attributes: [
      a("RecurrencePattern", "IfcRecurrencePattern", true),
      a("Start", "IfcDate", true),
      a("Finish", "IfcDate", true),
    ],
    doc: "Working or non-working time rule inside an `IfcWorkCalendar`.",
  },
  IFCRECURRENCEPATTERN: {
    attributes: [
      a("RecurrenceType", "IfcRecurrenceTypeEnum"),
      a("DayComponent", "IfcDayInMonthNumber", true, true),
      a("WeekdayComponent", "IfcDayInWeekNumber", true, true),
      a("MonthComponent", "IfcMonthInYearNumber", true, true),
      a("Position", "IfcInteger", true),
      a("Interval", "IfcInteger", true),
      a("Occurrences", "IfcInteger", true),
      a("TimePeriods", "IfcTimePeriod", true, true),
    ],
    doc: "Daily, weekly, monthly, or yearly recurrence pattern for calendars and tasks.",
  },
  IFCTIMEPERIOD: {
    attributes: [a("StartTime", "IfcTime"), a("EndTime", "IfcTime")],
    doc: "Start and end wall-clock time interval within a day.",
  },
  IFCCOSTSCHEDULE: {
    supertype: "IFCCONTROL",
    attributes: [
      a("PredefinedType", "IfcCostScheduleTypeEnum", true),
      a("Status", "IfcLabel", true),
      a("SubmittedOn", "IfcDateTime", true),
      a("UpdateDate", "IfcDateTime", true),
    ],
    doc: "5D cost estimate, budget, bill of quantities, or tender schedule.",
  },
  IFCCOSTITEM: {
    supertype: "IFCCONTROL",
    attributes: [
      a("PredefinedType", "IfcCostItemTypeEnum", true),
      a("CostValues", "IfcCostValue", true, true),
      a("CostQuantities", "IfcPhysicalQuantity", true, true),
    ],
    doc: "Line item in a 5D cost schedule associating unit rates with quantities.",
  },
  IFCAPPLIEDVALUE: {
    attributes: [
      a("Name", "IfcLabel", true),
      a("Description", "IfcText", true),
      a("AppliedValue", "IfcAppliedValueSelect", true),
      a("UnitBasis", "IfcMeasureWithUnit", true),
      a("ApplicableDate", "IfcDate", true),
      a("FixedUntilDate", "IfcDate", true),
      a("Category", "IfcLabel", true),
      a("Condition", "IfcLabel", true),
      a("ArithmeticOperator", "IfcArithmeticOperatorEnum", true),
      a("Components", "IfcAppliedValue", true, true),
    ],
    doc: "Parameterized numeric cost, carbon, or adjustment value with unit basis.",
  },
  IFCCOSTVALUE: {
    supertype: "IFCAPPLIEDVALUE",
    attributes: [],
    doc: "Monetary cost value with optional hierarchical cost breakdown components.",
  },
  IFCPERMIT: {
    supertype: "IFCCONTROL",
    attributes: [
      a("PredefinedType", "IfcPermitTypeEnum", true),
      a("Status", "IfcLabel", true),
      a("LongDescription", "IfcText", true),
    ],
    doc: "Work permit or regulatory authorization control.",
  },
  IFCPROJECTORDER: {
    supertype: "IFCCONTROL",
    attributes: [
      a("PredefinedType", "IfcProjectOrderTypeEnum", true),
      a("Status", "IfcLabel", true),
      a("LongDescription", "IfcText", true),
    ],
    doc: "Change order, purchase order, or maintenance work order.",
  },
  IFCACTIONREQUEST: {
    supertype: "IFCCONTROL",
    attributes: [
      a("PredefinedType", "IfcActionRequestTypeEnum", true),
      a("Status", "IfcLabel", true),
      a("LongDescription", "IfcText", true),
    ],
    doc: "Maintenance or inspection action request.",
  },
  IFCPERFORMANCEHISTORY: {
    supertype: "IFCCONTROL",
    attributes: [a("LifeCyclePhase", "IfcLabel"), a("PredefinedType", "IfcPerformanceHistoryTypeEnum", true)],
    doc: "Recorded operational performance time-series history of an occurrence.",
  },
  IFCRESOURCE: {
    supertype: "IFCOBJECT",
    abstract: true,
    attributes: [a("Identification", "IfcIdentifier", true), a("LongDescription", "IfcText", true)],
    doc: "Abstract resource consumed or utilized by processes.",
  },
  IFCCONSTRUCTIONRESOURCE: {
    supertype: "IFCRESOURCE",
    abstract: true,
    attributes: [
      a("Usage", "IfcResourceTime", true),
      a("BaseCosts", "IfcAppliedValue", true, true),
      a("BaseQuantity", "IfcPhysicalQuantity", true),
    ],
    doc: "Abstract construction crew, labor, equipment, material, or subcontract resource.",
  },
  IFCCREWRESOURCE: {
    supertype: "IFCCONSTRUCTIONRESOURCE",
    attributes: [a("PredefinedType", "IfcCrewResourceTypeEnum", true)],
    doc: "Composite crew resource grouping labor and equipment.",
  },
  IFCLABORRESOURCE: {
    supertype: "IFCCONSTRUCTIONRESOURCE",
    attributes: [a("PredefinedType", "IfcLaborResourceTypeEnum", true)],
    doc: "Skilled trade or general construction labor resource.",
  },
  IFCCONSTRUCTIONEQUIPMENTRESOURCE: {
    supertype: "IFCCONSTRUCTIONRESOURCE",
    attributes: [a("PredefinedType", "IfcConstructionEquipmentResourceTypeEnum", true)],
    doc: "Machinery, crane, or plant equipment resource.",
  },
  IFCCONSTRUCTIONMATERIALRESOURCE: {
    supertype: "IFCCONSTRUCTIONRESOURCE",
    attributes: [a("PredefinedType", "IfcConstructionMaterialResourceTypeEnum", true)],
    doc: "Consumable construction material resource.",
  },
  IFCSUBCONTRACTRESOURCE: {
    supertype: "IFCCONSTRUCTIONRESOURCE",
    attributes: [a("PredefinedType", "IfcSubContractResourceTypeEnum", true)],
    doc: "Subcontracted trade package resource.",
  },
  IFCRELASSIGNSTORESOURCE: {
    supertype: "IFCRELASSIGNS",
    attributes: [a("RelatingResource", "IfcResourceSelect")],
    doc: "Assigns sub-resources or products to a construction resource.",
  },
  IFCACTOR: {
    supertype: "IFCOBJECT",
    attributes: [a("TheActor", "IfcActorSelect")],
    doc: "Person or organization acting in a project role.",
  },
  IFCOCCUPANT: {
    supertype: "IFCACTOR",
    attributes: [a("PredefinedType", "IfcOccupantTypeEnum", true)],
    doc: "Owner, tenant, or assignee occupying a facility or space.",
  },
  IFCINVENTORY: {
    supertype: "IFCGROUP",
    attributes: [
      a("PredefinedType", "IfcInventoryTypeEnum", true),
      a("Jurisdiction", "IfcActorSelect"),
      a("ResponsiblePersons", "IfcPerson", false, true),
      a("LastUpdateDate", "IfcDate", true),
      a("CurrentValue", "IfcCostValue", true),
      a("OriginalValue", "IfcCostValue", true),
    ],
    doc: "Grouped inventory of assets, furniture, or space holdings.",
  },
  IFCASSET: {
    supertype: "IFCGROUP",
    attributes: [
      a("Identification", "IfcIdentifier", true),
      a("OriginalValue", "IfcCostValue", true),
      a("CurrentValue", "IfcCostValue", true),
      a("TotalReplacementCost", "IfcCostValue", true),
      a("Owner", "IfcActorSelect", true),
      a("User", "IfcActorSelect", true),
      a("ResponsiblePerson", "IfcPerson", true),
      a("IncorporationDate", "IfcDate", true),
      a("DepreciatedValue", "IfcCostValue", true),
    ],
    doc: "Fixed capital asset with valuation, depreciation, and lifecycle ownership.",
  },
  IFCFURNISHINGELEMENTTYPE: {
    supertype: "IFCELEMENTTYPE",
    attributes: [],
    doc: "Type definition for furnishing elements.",
  },
  IFCFURNITURETYPE: {
    supertype: "IFCFURNISHINGELEMENTTYPE",
    attributes: [a("AssemblyPlace", "IfcAssemblyPlaceEnum"), a("PredefinedType", "IfcFurnitureTypeEnum", true)],
    doc: "Type definition for movable furniture.",
  },
  IFCSYSTEMFURNITUREELEMENTTYPE: {
    supertype: "IFCFURNISHINGELEMENTTYPE",
    attributes: [a("PredefinedType", "IfcSystemFurnitureElementTypeEnum", true)],
    doc: "Type definition for modular system furniture.",
  },

  // ── Advanced Geometry, Topology, Spirals & Presentation ─────────────────────
  IFCADVANCEDBREPWITHVOIDS: {
    supertype: "IFCADVANCEDBREP",
    attributes: [a("Voids", "IfcClosedShell", false, true)],
    doc: "Advanced NURBS/analytic B-Rep solid containing internal void shells.",
  },
  IFCFACESURFACE: {
    supertype: "IFCFACE",
    attributes: [a("FaceSurface", "IfcSurface"), a("SameSense", "IfcBoolean")],
    doc: "Topological face bound to an underlying analytic or NURBS surface.",
  },
  IFCADVANCEDFACE: {
    supertype: "IFCFACESURFACE",
    attributes: [],
    doc: "Topological face restricted to elementary, swept, or B-spline surfaces.",
  },
  IFCBOUNDEDSURFACE: {
    supertype: "IFCSURFACE",
    abstract: true,
    attributes: [],
    doc: "Abstract finite-extent parametric surface.",
  },
  IFCBSPLINESURFACE: {
    supertype: "IFCBOUNDEDSURFACE",
    abstract: true,
    attributes: [
      a("UDegree", "IfcInteger"),
      a("VDegree", "IfcInteger"),
      a("ControlPointsList", "IfcCartesianPoint", false, true),
      a("SurfaceForm", "IfcBSplineSurfaceForm"),
      a("UClosed", "IfcLogical"),
      a("VClosed", "IfcLogical"),
      a("SelfIntersect", "IfcLogical"),
    ],
    doc: "Abstract piecewise polynomial parametric B-spline surface.",
  },
  IFCBSPLINESURFACEWITHKNOTS: {
    supertype: "IFCBSPLINESURFACE",
    attributes: [
      a("UMultiplicities", "IfcInteger", false, true),
      a("VMultiplicities", "IfcInteger", false, true),
      a("UKnots", "IfcParameterValue", false, true),
      a("VKnots", "IfcParameterValue", false, true),
      a("KnotSpec", "IfcKnotType"),
    ],
    doc: "Non-rational B-spline surface with explicit U/V knot vectors.",
  },
  IFCRATIONALBSPLINESURFACEWITHKNOTS: {
    supertype: "IFCBSPLINESURFACEWITHKNOTS",
    attributes: [a("WeightsData", "IfcReal", false, true)],
    doc: "NURBS rational B-spline surface with control point weights.",
  },
  IFCCYLINDRICALSURFACE: {
    supertype: "IFCELEMENTARYSURFACE",
    attributes: [a("Radius", "IfcPositiveLengthMeasure")],
    doc: "Infinite analytic circular cylinder surface.",
  },
  IFCSPHERICALSURFACE: {
    supertype: "IFCELEMENTARYSURFACE",
    attributes: [a("Radius", "IfcPositiveLengthMeasure")],
    doc: "Analytic spherical surface of given radius.",
  },
  IFCTOROIDALSURFACE: {
    supertype: "IFCELEMENTARYSURFACE",
    attributes: [a("MajorRadius", "IfcPositiveLengthMeasure"), a("MinorRadius", "IfcPositiveLengthMeasure")],
    doc: "Analytic toroidal surface with major and minor radii.",
  },
  IFCSWEPTSURFACE: {
    supertype: "IFCSURFACE",
    abstract: true,
    attributes: [a("SweptCurve", "IfcProfileDef"), a("Position", "IfcAxis2Placement3D", true)],
    doc: "Abstract surface generated by sweeping a profile curve.",
  },
  IFCSURFACEOFREVOLUTION: {
    supertype: "IFCSWEPTSURFACE",
    attributes: [a("AxisPosition", "IfcAxis1Placement")],
    doc: "Surface generated by rotating a profile curve around an axis.",
  },
  IFCSURFACEOFLINEAREXTRUSION: {
    supertype: "IFCSWEPTSURFACE",
    attributes: [a("ExtrudedDirection", "IfcDirection"), a("Depth", "IfcLengthMeasure")],
    doc: "Ruled surface generated by extruding a profile curve along a direction.",
  },
  IFCLOOP: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [],
    doc: "Closed topological circuit of vertices or oriented edges.",
  },
  IFCEDGELOOP: {
    supertype: "IFCLOOP",
    attributes: [a("EdgeList", "IfcOrientedEdge", false, true)],
    doc: "Closed topological loop defined by a sequence of oriented edges.",
  },
  IFCEDGE: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [a("EdgeStart", "IfcVertex"), a("EdgeEnd", "IfcVertex")],
    doc: "Topological edge bounded by start and end vertices.",
  },
  IFCORIENTEDEDGE: {
    supertype: "IFCEDGE",
    attributes: [a("EdgeElement", "IfcEdge"), a("Orientation", "IfcBoolean")],
    doc: "Directed traversal reference to an underlying topological edge.",
  },
  IFCEDGECURVE: {
    supertype: "IFCEDGE",
    attributes: [a("EdgeGeometry", "IfcCurve"), a("SameSense", "IfcBoolean")],
    doc: "Topological edge associated with an explicit geometric 3D curve.",
  },
  IFCVERTEX: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [],
    doc: "Topological 0D vertex.",
  },
  IFCVERTEXPOINT: {
    supertype: "IFCVERTEX",
    attributes: [a("VertexGeometry", "IfcPoint")],
    doc: "Topological vertex bound to an explicit geometric `IfcPoint`.",
  },
  IFCPATH: {
    supertype: "IFCTOPOLOGICALREPRESENTATIONITEM",
    attributes: [a("EdgeList", "IfcOrientedEdge", false, true)],
    doc: "Open or closed connected topological path of oriented edges.",
  },
  IFCORIENTEDPATH: {
    supertype: "IFCPATH",
    attributes: [a("PathElement", "IfcPath"), a("Orientation", "IfcBoolean")],
    doc: "Directed reference to an underlying topological path.",
  },
  IFCSECTIONEDSOLID: {
    supertype: "IFCSOLIDMODEL",
    abstract: true,
    attributes: [
      a("Directrix", "IfcCurve"),
      a("CrossSections", "IfcProfileDef", false, true),
      a("CrossSectionPositions", "IfcAxis2PlacementLinear", false, true),
    ],
    doc: "IFC4X3 solid lofted across positioned cross-sections along a directrix.",
  },
  IFCSECTIONEDSOLIDHORIZONTAL: {
    supertype: "IFCSECTIONEDSOLID",
    attributes: [a("FixedAxisVertical", "IfcBoolean")],
    doc: "IFC4X3 sectioned solid keeping cross-section vertical axes aligned with global Z.",
  },
  IFCSECTIONEDSPINE: {
    supertype: "IFCGEOMETRICREPRESENTATIONITEM",
    attributes: [
      a("SpineCurve", "IfcCompositeCurve"),
      a("CrossSections", "IfcProfileDef", false, true),
      a("CrossSectionPositions", "IfcAxis2Placement3D", false, true),
    ],
    doc: "Lofted surface or spine sweep defined along a 3D composite curve.",
  },
  IFCREVOLVEDAREASOLIDTAPERED: {
    supertype: "IFCREVOLVEDAREASOLID",
    attributes: [a("EndSweptArea", "IfcProfileDef")],
    doc: "Tapered solid of revolution interpolating between start and end profiles.",
  },
  IFCFIXEDREFERENCESWEPTAREASOLID: {
    supertype: "IFCSWEPTAREASOLID",
    attributes: [
      a("Directrix", "IfcCurve"),
      a("StartParam", "IfcParameterValue", true),
      a("EndParam", "IfcParameterValue", true),
      a("FixedReference", "IfcDirection"),
    ],
    doc: "Swept solid orienting the profile normal with a fixed reference direction.",
  },
  IFCSWEPTDISKSOLIDPOLYGONAL: {
    supertype: "IFCSWEPTDISKSOLID",
    attributes: [a("FilletRadius", "IfcNonNegativeLengthMeasure", true)],
    doc: "Swept circular disk solid along a polyline with optional corner fillets.",
  },
  IFCBOUNDEDCURVE: {
    supertype: "IFCCURVE",
    abstract: true,
    attributes: [],
    doc: "Abstract finite arc-length curve.",
  },
  IFCSPIRAL: {
    supertype: "IFCCURVE",
    abstract: true,
    attributes: [a("Position", "IfcAxis2Placement")],
    doc: "IFC4X3 abstract transition spiral curve for alignment geometry.",
  },
  IFCCLOTHOID: {
    supertype: "IFCSPIRAL",
    attributes: [a("ClothoidConstant", "IfcLengthMeasure")],
    doc: "IFC4X3 Euler clothoid transition spiral with linear curvature.",
  },
  IFCCOSINESPIRAL: {
    supertype: "IFCSPIRAL",
    attributes: [a("CosineTerm", "IfcLengthMeasure"), a("ConstantTerm", "IfcLengthMeasure", true)],
    doc: "IFC4X3 cosine transition curve.",
  },
  IFCSINESPIRAL: {
    supertype: "IFCSPIRAL",
    attributes: [
      a("SineTerm", "IfcLengthMeasure"),
      a("LinearTerm", "IfcLengthMeasure", true),
      a("ConstantTerm", "IfcLengthMeasure", true),
    ],
    doc: "IFC4X3 sine half-wave transition curve.",
  },
  IFCSECONDORDERPOLYNOMIALSPIRAL: {
    supertype: "IFCSPIRAL",
    attributes: [
      a("QuadraticTerm", "IfcLengthMeasure"),
      a("LinearTerm", "IfcLengthMeasure", true),
      a("ConstantTerm", "IfcLengthMeasure", true),
    ],
    doc: "IFC4X3 quadratic polynomial transition spiral.",
  },
  IFCTHIRDORDERPOLYNOMIALSPIRAL: {
    supertype: "IFCSPIRAL",
    attributes: [
      a("CubicTerm", "IfcLengthMeasure"),
      a("QuadraticTerm", "IfcLengthMeasure", true),
      a("LinearTerm", "IfcLengthMeasure", true),
      a("ConstantTerm", "IfcLengthMeasure", true),
    ],
    doc: "IFC4X3 cubic parabola transition spiral.",
  },
  IFCSEVENTHORDERPOLYNOMIALSPIRAL: {
    supertype: "IFCSPIRAL",
    attributes: [
      a("SepticTerm", "IfcLengthMeasure"),
      a("SexticTerm", "IfcLengthMeasure", true),
      a("QuinticTerm", "IfcLengthMeasure", true),
      a("QuarticTerm", "IfcLengthMeasure", true),
      a("CubicTerm", "IfcLengthMeasure", true),
      a("QuadraticTerm", "IfcLengthMeasure", true),
      a("LinearTerm", "IfcLengthMeasure", true),
      a("ConstantTerm", "IfcLengthMeasure", true),
    ],
    doc: "IFC4X3 seventh-order polynomial transition curve.",
  },
  IFCPOLYNOMIALCURVE: {
    supertype: "IFCCURVE",
    attributes: [
      a("Position", "IfcPlacement"),
      a("CoefficientsX", "IfcReal", true, true),
      a("CoefficientsY", "IfcReal", true, true),
      a("CoefficientsZ", "IfcReal", true, true),
    ],
    doc: "Explicit parametric polynomial curve.",
  },
  IFCOFFSETCURVE: {
    supertype: "IFCCURVE",
    abstract: true,
    attributes: [a("BasisCurve", "IfcCurve")],
    doc: "Abstract curve offset from a basis curve.",
  },
  IFCOFFSETCURVE2D: {
    supertype: "IFCOFFSETCURVE",
    attributes: [a("Distance", "IfcLengthMeasure"), a("SelfIntersect", "IfcLogical")],
    doc: "2D curve offset at constant normal distance from a basis curve.",
  },
  IFCOFFSETCURVE3D: {
    supertype: "IFCOFFSETCURVE",
    attributes: [
      a("Distance", "IfcLengthMeasure"),
      a("SelfIntersect", "IfcLogical"),
      a("RefDirection", "IfcDirection"),
    ],
    doc: "3D curve offset along a plane normal defined by RefDirection.",
  },
  IFCOFFSETCURVEBYDISTANCES: {
    supertype: "IFCOFFSETCURVE",
    attributes: [a("OffsetValues", "IfcPointByDistanceExpression", false, true), a("Tag", "IfcLabel", true)],
    doc: "IFC4X3 3D curve defined by station-wise lateral/vertical offsets.",
  },
  IFCRATIONALBSPLINECURVEWITHKNOTS: {
    supertype: "IFCBSPLINECURVEWITHKNOTS",
    attributes: [a("WeightsData", "IfcReal", false, true)],
    doc: "NURBS rational B-spline curve with control point weights.",
  },
  IFCSURFACECURVE: {
    supertype: "IFCCURVE",
    attributes: [
      a("Curve3D", "IfcCurve"),
      a("AssociatedGeometry", "IfcPcurve", false, true),
      a("MasterRepresentation", "IfcPreferredSurfaceCurveRepresentation"),
    ],
    doc: "Curve lying on one or two surfaces with optional p-curve representations.",
  },
  IFCINTERSECTIONCURVE: {
    supertype: "IFCSURFACECURVE",
    attributes: [],
    doc: "Surface curve formed by the intersection of two surfaces.",
  },
  IFCSEAMCURVE: {
    supertype: "IFCSURFACECURVE",
    attributes: [],
    doc: "Seam curve closing a periodic parametric surface.",
  },
  IFCPCURVE: {
    supertype: "IFCCURVE",
    attributes: [a("BasisSurface", "IfcSurface"), a("ReferenceCurve", "IfcCurve")],
    doc: "2D curve defined in the UV parameter space of a basis surface.",
  },
  IFCRIGHTCIRCULARCONE: {
    supertype: "IFCCSGPRIMITIVE3D",
    attributes: [a("Height", "IfcPositiveLengthMeasure"), a("BottomRadius", "IfcPositiveLengthMeasure")],
    doc: "CSG right circular cone primitive.",
  },
  IFCPYRAMID: {
    supertype: "IFCCSGPRIMITIVE3D",
    attributes: [
      a("XLength", "IfcPositiveLengthMeasure"),
      a("YLength", "IfcPositiveLengthMeasure"),
      a("Height", "IfcPositiveLengthMeasure"),
    ],
    doc: "CSG rectangular-base pyramid primitive.",
  },
  IFCPRESENTATIONLAYERASSIGNMENT: {
    attributes: [
      a("Name", "IfcLabel"),
      a("Description", "IfcText", true),
      a("AssignedItems", "IfcLayeredItem", false, true),
      a("Identifier", "IfcIdentifier", true),
    ],
    doc: "CAD-style presentation layer grouping geometric representations.",
  },
  IFCPRESENTATIONLAYERWITHSTYLE: {
    supertype: "IFCPRESENTATIONLAYERASSIGNMENT",
    attributes: [
      a("LayerOn", "IfcLogical"),
      a("LayerFrozen", "IfcLogical"),
      a("LayerBlocked", "IfcLogical"),
      a("LayerStyles", "IfcPresentationStyle", false, true),
    ],
    doc: "Presentation layer with visibility flags and default presentation styles.",
  },
  IFCPRESENTATIONSTYLE: {
    abstract: true,
    attributes: [a("Name", "IfcLabel", true)],
    doc: "Abstract graphic presentation style for curves, surfaces, fills, or text.",
  },
  IFCCURVESTYLE: {
    supertype: "IFCPRESENTATIONSTYLE",
    attributes: [
      a("CurveFont", "IfcCurveFontOrScaledCurveFontSelect", true),
      a("CurveWidth", "IfcSizeSelect", true),
      a("CurveColour", "IfcColour", true),
      a("ModelOrDraughting", "IfcBoolean", true),
    ],
    doc: "Line pattern, stroke width, and color style for curves.",
  },
  IFCFILLAREASTYLE: {
    supertype: "IFCPRESENTATIONSTYLE",
    attributes: [a("FillStyles", "IfcFillStyleSelect", false, true), a("ModelorDraughting", "IfcBoolean", true)],
    doc: "Hatching, tile, or solid color fill style for 2D planar regions.",
  },
  IFCTEXTSTYLE: {
    supertype: "IFCPRESENTATIONSTYLE",
    attributes: [
      a("TextCharacterAppearance", "IfcTextStyleForDefinedFont", true),
      a("TextStyle", "IfcTextStyleTextModel", true),
      a("TextFontStyle", "IfcTextFontSelect"),
      a("ModelOrDraughting", "IfcBoolean", true),
    ],
    doc: "Typography, font, and character appearance style for text annotations.",
  },
};

/**
 * Merged IFC4 + IFC4X3_ADD2 EXPRESS entity dictionary combining core entities
 * from `IFC_SCHEMA_ENTITIES` and extended entities from `IFC4X3_EXTENDED_ENTITIES`.
 */
export const IFC_COMBINED_SCHEMA_ENTITIES: Record<string, IfcSchemaEntityDef> = {
  ...IFC_SCHEMA_ENTITIES,
  ...IFC4X3_EXTENDED_ENTITIES,
};

registerExtendedSchemaEntities(IFC4X3_EXTENDED_ENTITIES);

/**
 * Returns `true` if `entityType` equals `ancestorType` or inherits from `ancestorType`
 * across `IFC_COMBINED_SCHEMA_ENTITIES` (case-insensitive).
 */
export function isExtendedSubtypeOf(entityType: string, ancestorType: string): boolean {
  let current: string | undefined = entityType.trim().toUpperCase();
  const target = ancestorType.trim().toUpperCase();
  if (!current || !target) return false;
  const visited = new Set<string>();

  while (current) {
    if (current === target) return true;
    if (visited.has(current)) break;
    visited.add(current);
    const def: IfcSchemaEntityDef | undefined = IFC_COMBINED_SCHEMA_ENTITIES[current];
    if (!def) break;
    current = def.supertype?.toUpperCase();
  }
  return false;
}

/**
 * Returns all explicit EXPRESS attributes of `entityType` flattened in positional
 * inheritance order (root supertype attributes first, subtype attributes appended)
 * using `IFC_COMBINED_SCHEMA_ENTITIES`.
 */
export function getExtendedAttributes(entityType: string): IfcSchemaAttribute[] {
  const key = entityType.trim().toUpperCase();
  const chain: IfcSchemaEntityDef[] = [];
  const visited = new Set<string>();
  let current: string | undefined = key;

  while (current) {
    if (visited.has(current)) break;
    visited.add(current);
    const def: IfcSchemaEntityDef | undefined = IFC_COMBINED_SCHEMA_ENTITIES[current];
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

const VALID_IFC_GUID_RE = /^[0-9A-Za-z_$]{22}$/;

function asNumber(val: IfcParamValue | undefined): number | undefined {
  if (!val) return undefined;
  if (val.kind === "number") return val.value;
  if (val.kind === "typed" && val.value && val.value.kind === "number") {
    return val.value.value;
  }
  return undefined;
}

function asString(val: IfcParamValue | undefined): string | undefined {
  if (!val) return undefined;
  if (val.kind === "string") return val.value;
  if (val.kind === "typed" && val.value && val.value.kind === "string") {
    return val.value.value;
  }
  return undefined;
}

function asEnum(val: IfcParamValue | undefined): string | undefined {
  if (!val) return undefined;
  if (val.kind === "enum") return val.value;
  return undefined;
}

function asRefId(val: IfcParamValue | undefined): number | undefined {
  if (!val) return undefined;
  if (val.kind === "ref") return val.id;
  return undefined;
}

function makeWhereDiagnostic(ruleName: string, detail: string, entity?: IfcEntityRecord): IfcDiagnostic {
  const spec = IfcErrorCode.EXPRESS_WHERE_VIOLATION;
  return {
    code: formatIfcErrorCode(spec.code),
    numericCode: spec.code,
    rule: spec.rule,
    severity: spec.severity,
    message: spec.message(ruleName, detail),
    line: entity?.line ?? 1,
    column: 1,
    ...(entity ? { entityId: entity.id } : {}),
  };
}

/**
 * Evaluates 14 normative IFC4 / IFC4X3 EXPRESS `WHERE` rules against an indexed
 * IFC document (`IfcDocumentIndex`) and returns any rule violations as `IfcDiagnostic[]`.
 *
 * Covered rules:
 * 1. `IfcProject.SingleProjectRoot`: exactly one `IFCPROJECT` root must exist
 * 2. `IfcRoot.ValidGlobalId`: non-empty valid 22-char compressed Base64 IFC-GUID on `IfcRoot`
 * 3. `IfcExtrudedAreaSolid.ValidExtrusionDepth`: `Depth > 0`
 * 4. `IfcDirection.MagnitudeGreaterZero`: non-zero vector magnitude
 * 5. `IfcRectangleProfileDef.PositiveDimensions`: `XDim > 0` and `YDim > 0`
 * 6. `IfcCircleProfileDef.PositiveRadius`: `Radius > 0`
 * 7. `IfcMaterialLayer.NormalizedLayerThickness`: `LayerThickness > 0`
 * 8. `IfcDoorWindow.PositiveOverallDimensions`: `OverallHeight > 0` and `OverallWidth > 0`
 * 9. `IfcLocalPlacement.ValidPlacementReferenceLoop`: non-null `RelativePlacement` and acyclic `PlacementRelTo`
 * 10. `IfcRelSpaceBoundary.ValidSpaceElementPairing`: valid space + element pairing
 * 11. `IfcSIUnit.ValidUnitNameAndDimensions`: valid `Dimensions`, non-empty `UnitType` and `Name`
 * 12. `IfcRevolvedAreaSolid.ValidRevolutionAngle`: valid `Axis` and `Angle > 0`
 * 13. `IfcSweptDiskSolid.ValidRadius`: `Radius > 0` and `0 < InnerRadius < Radius`
 * 14. `IfcCircleHollowProfileDef.ValidWallThickness`: `0 < WallThickness < Radius`
 */
export function evaluateExpressWhereRules(index: IfcDocumentIndex): IfcDiagnostic[] {
  const diagnostics: IfcDiagnostic[] = [];

  // 1. Single IfcProject root
  const projects = index.entitiesByType.get("IFCPROJECT") ?? [];
  if (projects.length === 0) {
    diagnostics.push(
      makeWhereDiagnostic(
        "IfcProject.SingleProjectRoot",
        "Model must contain exactly one 'IfcProject' root entity (found 0)",
        index.entities[0],
      ),
    );
  } else if (projects.length > 1) {
    for (const extra of projects.slice(1)) {
      diagnostics.push(
        makeWhereDiagnostic(
          "IfcProject.SingleProjectRoot",
          `Duplicate IfcProject '#${extra.id}'; IFC permits at most one root IfcProject (found ${projects.length})`,
          extra,
        ),
      );
    }
  }

  for (const ent of index.entities) {
    // 2. IfcRoot.ValidGlobalId
    if (isExtendedSubtypeOf(ent.type, "IFCROOT")) {
      const guid = asString(ent.args[0]);
      if (guid === undefined || guid.trim().length === 0) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcRoot.ValidGlobalId",
            `Entity '${ent.type}' '#${ent.id}' has empty or missing GlobalId`,
            ent,
          ),
        );
      } else if (!VALID_IFC_GUID_RE.test(guid)) {
        const spec = IfcErrorCode.INVALID_GLOBAL_ID;
        diagnostics.push({
          code: formatIfcErrorCode(spec.code),
          numericCode: spec.code,
          rule: spec.rule,
          severity: spec.severity,
          message: spec.message(guid),
          line: ent.line,
          column: 1,
          entityId: ent.id,
          globalId: guid,
        });
      }
    }

    // 3. IfcExtrudedAreaSolid.ValidExtrusionDepth
    if (isExtendedSubtypeOf(ent.type, "IFCEXTRUDEDAREASOLID")) {
      const depth = asNumber(ent.args[3]);
      if (depth === undefined || depth <= 0) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcExtrudedAreaSolid.ValidExtrusionDepth",
            `Extrusion depth on '#${ent.id}' must be strictly positive (> 0), got ${depth ?? "null"}`,
            ent,
          ),
        );
      }
    }

    // 4. IfcDirection.MagnitudeGreaterZero
    if (ent.type === "IFCDIRECTION") {
      const ratios = ent.args[0];
      if (!ratios || ratios.kind !== "list" || ratios.items.length < 2) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcDirection.MagnitudeGreaterZero",
            `Direction '#${ent.id}' must specify at least 2 numeric direction ratios`,
            ent,
          ),
        );
      } else {
        let sumSq = 0;
        for (const item of ratios.items) {
          const n = asNumber(item);
          if (n !== undefined) sumSq += n * n;
        }
        if (sumSq <= 0) {
          diagnostics.push(
            makeWhereDiagnostic(
              "IfcDirection.MagnitudeGreaterZero",
              `Direction vector '#${ent.id}' has zero magnitude`,
              ent,
            ),
          );
        }
      }
    }

    // 5. IfcRectangleProfileDef.PositiveDimensions
    if (isExtendedSubtypeOf(ent.type, "IFCRECTANGLEPROFILEDEF")) {
      const xDim = asNumber(ent.args[3]);
      const yDim = asNumber(ent.args[4]);
      if (xDim === undefined || yDim === undefined || xDim <= 0 || yDim <= 0) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcRectangleProfileDef.PositiveDimensions",
            `Rectangle profile '#${ent.id}' requires positive XDim/YDim (got ${xDim ?? "null"}, ${yDim ?? "null"})`,
            ent,
          ),
        );
      }
    }

    // 6. IfcCircleProfileDef.PositiveRadius
    if (isExtendedSubtypeOf(ent.type, "IFCCIRCLEPROFILEDEF")) {
      const radius = asNumber(ent.args[3]);
      if (radius === undefined || radius <= 0) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcCircleProfileDef.PositiveRadius",
            `Circle profile '#${ent.id}' requires positive Radius (got ${radius ?? "null"})`,
            ent,
          ),
        );
      }
    }

    // 14. IfcCircleHollowProfileDef.ValidWallThickness
    if (ent.type === "IFCCIRCLEHOLLOWPROFILEDEF") {
      const radius = asNumber(ent.args[3]);
      const wallThickness = asNumber(ent.args[4]);
      if (wallThickness === undefined || wallThickness <= 0 || (radius !== undefined && wallThickness >= radius)) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcCircleHollowProfileDef.ValidWallThickness",
            `Hollow circle profile '#${ent.id}' requires 0 < WallThickness < Radius (got WallThickness=${wallThickness ?? "null"}, Radius=${radius ?? "null"})`,
            ent,
          ),
        );
      }
    }

    // 7. IfcMaterialLayer.NormalizedLayerThickness
    if (ent.type === "IFCMATERIALLAYER") {
      const thickness = asNumber(ent.args[1]);
      if (thickness === undefined || thickness <= 0) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcMaterialLayer.NormalizedLayerThickness",
            `Material layer '#${ent.id}' requires positive LayerThickness (got ${thickness ?? "null"})`,
            ent,
          ),
        );
      }
    }

    // 8. Positive OverallWidth / OverallHeight on IfcDoor / IfcWindow
    if (isExtendedSubtypeOf(ent.type, "IFCDOOR") || isExtendedSubtypeOf(ent.type, "IFCWINDOW")) {
      const h = asNumber(ent.args[8]);
      const w = asNumber(ent.args[9]);
      if ((h !== undefined && h <= 0) || (w !== undefined && w <= 0)) {
        diagnostics.push(
          makeWhereDiagnostic(
            `${ent.type}.PositiveOverallDimensions`,
            `Element '#${ent.id}' requires positive OverallHeight/OverallWidth (got ${h ?? "null"}, ${w ?? "null"})`,
            ent,
          ),
        );
      }
    }

    // 9. IfcLocalPlacement.ValidPlacementReferenceLoop
    if (ent.type === "IFCLOCALPLACEMENT") {
      if (ent.args[1] === null || ent.args[1] === undefined) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcLocalPlacement.ValidPlacementReferenceLoop",
            `IfcLocalPlacement '#${ent.id}' has null RelativePlacement`,
            ent,
          ),
        );
      }
      const seen = new Set<number>([ent.id]);
      let curParent = asRefId(ent.args[0]);
      while (curParent !== undefined) {
        if (seen.has(curParent)) {
          diagnostics.push(
            makeWhereDiagnostic(
              "IfcLocalPlacement.ValidPlacementReferenceLoop",
              `IfcLocalPlacement '#${ent.id}' has a cyclic PlacementRelTo reference loop via '#${curParent}'`,
              ent,
            ),
          );
          break;
        }
        seen.add(curParent);
        const parentEnt = index.entitiesById.get(curParent);
        if (!parentEnt || parentEnt.type !== "IFCLOCALPLACEMENT") break;
        curParent = asRefId(parentEnt.args[0]);
      }
    }

    // 10. IfcRelSpaceBoundary.ValidSpaceElementPairing
    if (isExtendedSubtypeOf(ent.type, "IFCRELSPACEBOUNDARY")) {
      const spaceRef = asRefId(ent.args[4]);
      const elemRef = asRefId(ent.args[5]);
      const physOrVirtual = asEnum(ent.args[7]);
      const spaceEnt = spaceRef !== undefined ? index.entitiesById.get(spaceRef) : undefined;
      if (
        !spaceEnt ||
        (!isExtendedSubtypeOf(spaceEnt.type, "IFCSPACE") &&
          !isExtendedSubtypeOf(spaceEnt.type, "IFCEXTERNALSPATIALELEMENT"))
      ) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcRelSpaceBoundary.ValidSpaceElementPairing",
            `Space boundary '#${ent.id}' requires RelatingSpace to reference an IfcSpace or IfcExternalSpatialElement`,
            ent,
          ),
        );
      }
      if (physOrVirtual === "PHYSICAL" && elemRef === undefined) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcRelSpaceBoundary.ValidSpaceElementPairing",
            `Physical space boundary '#${ent.id}' requires a RelatedBuildingElement`,
            ent,
          ),
        );
      } else if (elemRef !== undefined) {
        const elemEnt = index.entitiesById.get(elemRef);
        if (!elemEnt || !isExtendedSubtypeOf(elemEnt.type, "IFCELEMENT") || elemRef === spaceRef) {
          diagnostics.push(
            makeWhereDiagnostic(
              "IfcRelSpaceBoundary.ValidSpaceElementPairing",
              `Space boundary '#${ent.id}' RelatedBuildingElement '#${elemRef}' must reference a valid IfcElement`,
              ent,
            ),
          );
        }
      }
    }

    // 11. IfcSIUnit.ValidUnitNameAndDimensions
    if (ent.type === "IFCSIUNIT") {
      const dims = ent.args[0];
      const unitType = asEnum(ent.args[1]);
      const name = asEnum(ent.args[3]);
      const dimsValid = dims !== null && dims !== undefined && (dims.kind === "derived" || dims.kind === "ref");
      if (!dimsValid || !unitType || !name) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcSIUnit.ValidUnitNameAndDimensions",
            `IfcSIUnit '#${ent.id}' requires valid derived Dimensions, UnitType, and Name`,
            ent,
          ),
        );
      }
    }

    // 12. IfcRevolvedAreaSolid.ValidRevolutionAngle
    if (isExtendedSubtypeOf(ent.type, "IFCREVOLVEDAREASOLID")) {
      const axisRef = asRefId(ent.args[2]);
      const angle = asNumber(ent.args[3]);
      if (axisRef === undefined || angle === undefined || angle <= 0) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcRevolvedAreaSolid.ValidRevolutionAngle",
            `Revolved solid '#${ent.id}' requires a valid Axis and strictly positive Angle (> 0), got ${angle ?? "null"}`,
            ent,
          ),
        );
      }
    }

    // 13. IfcSweptDiskSolid.ValidRadius
    if (isExtendedSubtypeOf(ent.type, "IFCSWEPTDISKSOLID")) {
      const radius = asNumber(ent.args[1]);
      const innerRadius = asNumber(ent.args[2]);
      if (
        radius === undefined ||
        radius <= 0 ||
        (innerRadius !== undefined && (innerRadius <= 0 || innerRadius >= radius))
      ) {
        diagnostics.push(
          makeWhereDiagnostic(
            "IfcSweptDiskSolid.ValidRadius",
            `Swept disk solid '#${ent.id}' requires Radius > 0 and 0 < InnerRadius < Radius`,
            ent,
          ),
        );
      }
    }
  }

  return diagnostics;
}
