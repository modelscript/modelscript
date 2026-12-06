// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Declarative Bidirectional Triple Graph Grammar (TGG) Rules.
 *
 * Synchronizes IFC4 (ISO 16739 / ISO 10303-21) BIM entities across 7 engineering
 * partner domains: EnergyPlus, Modelica, SysML v2, EPANET, OpenDSS, STEP AP242, and OpenUSD.
 */

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

/**
 * Bidirectional TGG rules linking IFC4 BIM concepts to thermal, fluid,
 * electrical, systems-engineering, and CAD/scene representations.
 */
export const ifcTggRules = [
  // ── IFC ↔ EnergyPlus ────────────────────────────────────────────────────────
  tggRule({
    name: "IfcSpaceToEnergyPlusZone",
    sourceLang: "ifc",
    targetLang: "energyplus",
    priority: 15,
    relation: "aligned",
    source: ($, v) =>
      $["IfcSpace"]?.({
        name: v("spaceName"),
        grossVolumeM3: v("vol"),
        netFloorAreaM2: v("area"),
      }),
    target: ($, v) =>
      $["ThermalZone"]?.({
        name: v("spaceName"),
        volumeM3: v("vol"),
        floorAreaM2: v("area"),
      }),
    where: (v) => [
      tggEq(v("spaceName"), v("spaceName")),
      tggEq(v("vol"), v("vol")),
      tggEq(v("area"), v("area")),
      tggReconcilePhysics(v("vol"), v("vol"), { min: 0.5, max: 1e7 }),
      tggReconcilePhysics(v("area"), v("area"), { min: 0.2, max: 1e6 }),
      tggComplement(["globalId", "longName", "elevationM", "internalOrExternal", "predefinedType"]),
    ],
  }),

  tggRule({
    name: "IfcWallBoundaryToEnergyPlusSurface",
    sourceLang: "ifc",
    targetLang: "energyplus",
    priority: 12,
    relation: "aligned",
    source: ($, v) =>
      $["IfcRelSpaceBoundary"]?.({
        name: v("bndName"),
        spaceName: v("zoneName"),
        boundaryCondition: v("bc"),
        areaM2: v("area"),
        thermalTransmittance: v("uVal"),
      }),
    target: ($, v) =>
      $["BuildingSurface"]?.({
        name: v("bndName"),
        surfaceType: "Wall",
        zoneName: v("zoneName"),
        outsideBoundaryCondition: v("bc"),
        grossAreaM2: v("area"),
        uValueWPerM2K: v("uVal"),
      }),
    where: (v) => [
      tggEq(v("bndName"), v("bndName")),
      tggEq(v("zoneName"), v("zoneName")),
      tggEq(v("bc"), v("bc")),
      tggEq(v("area"), v("area")),
      tggEq(v("uVal"), v("uVal")),
      tggReconcilePhysics(v("area"), v("area"), { min: 0.05, max: 1e5 }),
      tggReconcilePhysics(v("uVal"), v("uVal"), { min: 0.05, max: 10.0 }),
      tggComplement(["globalId", "physicalOrVirtual", "relatedElementId", "connectionGeometry"]),
    ],
  }),

  tggRule({
    name: "IfcWindowToEnergyPlusFenestration",
    sourceLang: "ifc",
    targetLang: "energyplus",
    priority: 12,
    relation: "aligned",
    source: ($, v) =>
      $["IfcWindow"]?.({
        name: v("winName"),
        overallHeightM: v("height"),
        overallWidthM: v("width"),
        thermalTransmittance: v("uVal"),
      }),
    target: ($, v) =>
      $["FenestrationSurface"]?.({
        name: v("winName"),
        surfaceType: "Window",
        heightM: v("height"),
        widthM: v("width"),
        uValueWPerM2K: v("uVal"),
      }),
    where: (v) => [
      tggEq(v("winName"), v("winName")),
      tggEq(v("height"), v("height")),
      tggEq(v("width"), v("width")),
      tggEq(v("uVal"), v("uVal")),
      tggReconcilePhysics(v("height"), v("height"), { min: 0.1, max: 20.0 }),
      tggReconcilePhysics(v("width"), v("width"), { min: 0.1, max: 50.0 }),
      tggReconcilePhysics(v("uVal"), v("uVal"), { min: 0.2, max: 8.0 }),
      tggComplement(["globalId", "partitioningType", "operationType", "predefinedType"]),
    ],
  }),

  // ── IFC ↔ Modelica ──────────────────────────────────────────────────────────
  tggRule({
    name: "IfcSpaceToModelicaThermalZone",
    sourceLang: "ifc",
    targetLang: "modelica",
    priority: 15,
    relation: "aligned",
    source: ($, v) =>
      $["IfcSpace"]?.({
        name: v("spaceName"),
        grossVolumeM3: v("vol"),
        targetTempK: v("tSet"),
      }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("spaceName"),
        typeSpecifier: "Buildings.ThermalZones.EnergyPlus_9_6_0.ThermalZone",
        V: v("vol"),
        T_start: v("tSet"),
      }),
    where: (v) => [
      tggEq(v("spaceName"), v("spaceName")),
      tggEq(v("vol"), v("vol")),
      tggEq(v("tSet"), v("tSet")),
      tggReconcilePhysics(v("vol"), v("vol"), { min: 0.5, max: 1e7 }),
      tggReconcilePhysics(v("tSet"), v("tSet"), { min: 250.0, max: 350.0 }),
      tggComplement(["globalId", "longName", "elevationM", "netFloorAreaM2"]),
    ],
  }),

  tggRule({
    name: "IfcDuctToModelicaFluidPipe",
    sourceLang: "ifc",
    targetLang: "modelica",
    priority: 12,
    relation: "aligned",
    source: ($, v) =>
      $["IfcDuctSegment"]?.({
        name: v("ductName"),
        lengthM: v("len"),
        hydraulicDiameterM: v("diam"),
      }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("ductName"),
        typeSpecifier: "Modelica.Fluid.Pipes.DynamicPipe",
        length: v("len"),
        diameter: v("diam"),
      }),
    where: (v) => [
      tggEq(v("ductName"), v("ductName")),
      tggEq(v("len"), v("len")),
      tggEq(v("diam"), v("diam")),
      tggReconcilePhysics(v("len"), v("len"), { min: 0.01, max: 5000.0 }),
      tggReconcilePhysics(v("diam"), v("diam"), { min: 0.01, max: 10.0 }),
      tggComplement(["globalId", "tag", "predefinedType", "systemId"]),
    ],
  }),

  tggRule({
    name: "IfcBuildingToModelicaModel",
    sourceLang: "ifc",
    targetLang: "modelica",
    priority: 10,
    relation: "aligned",
    source: ($, v) =>
      $["IfcBuilding"]?.({
        name: v("bldgName"),
        elevationOfRefHeightM: v("elev"),
      }),
    target: ($, v) =>
      $["ClassDefinition"]?.({
        name: v("bldgName"),
        classKind: "model",
        elevationM: v("elev"),
      }),
    where: (v) => [
      tggEq(v("bldgName"), v("bldgName")),
      tggEq(v("elev"), v("elev")),
      tggReconcilePhysics(v("elev"), v("elev"), { min: -500.0, max: 9000.0 }),
      tggComplement(["globalId", "longName", "buildingAddress", "compositionType"]),
    ],
  }),

  // ── IFC ↔ SysML v2 ──────────────────────────────────────────────────────────
  tggRule({
    name: "IfcBuildingElementToSysmlPartDef",
    sourceLang: "ifc",
    targetLang: "sysml2",
    priority: 12,
    relation: "typed_usage",
    source: ($, v) =>
      $["IfcBuildingElement"]?.({
        name: v("elemName"),
        ifcType: v("ifcType"),
      }),
    target: ($, v) =>
      $["PartDefinition"]?.({
        declaredName: v("elemName"),
        ifcEntityType: v("ifcType"),
      }),
    where: (v) => [
      tggEq(v("elemName"), v("elemName")),
      tggEq(v("ifcType"), v("ifcType")),
      tggComplement(["globalId", "tag", "objectType", "storeyId"]),
    ],
  }),

  tggRule({
    name: "IfcSpaceToSysmlPartUsage",
    sourceLang: "ifc",
    targetLang: "sysml2",
    priority: 10,
    relation: "allocate",
    source: ($, v) =>
      $["IfcSpace"]?.({
        name: v("spaceName"),
        netFloorAreaM2: v("area"),
        grossVolumeM3: v("vol"),
      }),
    target: ($, v) =>
      $["PartUsage"]?.({
        declaredName: v("spaceName"),
        declaredType: "ThermalSpace",
        floorAreaM2: v("area"),
        volumeM3: v("vol"),
      }),
    where: (v) => [
      tggEq(v("spaceName"), v("spaceName")),
      tggEq(v("area"), v("area")),
      tggEq(v("vol"), v("vol")),
      tggReconcilePhysics(v("area"), v("area"), { min: 0.2, max: 1e6 }),
      tggReconcilePhysics(v("vol"), v("vol"), { min: 0.5, max: 1e7 }),
      tggComplement(["globalId", "longName", "elevationM", "predefinedType"]),
    ],
  }),

  tggRule({
    name: "IfcDistributionSystemToSysmlSubsystem",
    sourceLang: "ifc",
    targetLang: "sysml2",
    priority: 8,
    relation: "allocate",
    source: ($, v) =>
      $["IfcDistributionSystem"]?.({
        name: v("sysName"),
        predefinedType: v("sysType"),
      }),
    target: ($, v) =>
      $["PartUsage"]?.({
        declaredName: v("sysName"),
        declaredType: "DistributionSubsystem",
        systemDomain: v("sysType"),
      }),
    where: (v) => [
      tggEq(v("sysName"), v("sysName")),
      tggEq(v("sysType"), v("sysType")),
      tggComplement(["globalId", "longName", "objectType", "memberIds"]),
    ],
  }),

  tggRule({
    name: "IfcIdsRequirementToSysmlRequirement",
    sourceLang: "ifc",
    targetLang: "sysml2",
    priority: 10,
    relation: "satisfy",
    source: ($, v) =>
      $["IfcIdsRequirement"]?.({
        name: v("reqName"),
        propertyName: v("propName"),
        requiredValue: v("reqVal"),
      }),
    target: ($, v) =>
      $["RequirementUsage"]?.({
        declaredName: v("reqName"),
        targetProperty: v("propName"),
        requiredValue: v("reqVal"),
      }),
    where: (v) => [
      tggEq(v("reqName"), v("reqName")),
      tggEq(v("propName"), v("propName")),
      tggEq(v("reqVal"), v("reqVal")),
      tggComplement(["applicabilityFacet", "propertySetName", "cardinality"]),
    ],
  }),

  // ── IFC ↔ EPANET ────────────────────────────────────────────────────────────
  tggRule({
    name: "IfcPipeSegmentToEpanetPipe",
    sourceLang: "ifc",
    targetLang: "epanet",
    priority: 12,
    relation: "aligned",
    source: ($, v) =>
      $["IfcPipeSegment"]?.({
        name: v("pipeName"),
        lengthM: v("len"),
        diameterMm: v("diam"),
        roughnessMm: v("rough"),
      }),
    target: ($, v) =>
      $["EpanetPipe"]?.({
        id: v("pipeName"),
        length: v("len"),
        diameter: v("diam"),
        roughness: v("rough"),
      }),
    where: (v) => [
      tggEq(v("pipeName"), v("pipeName")),
      tggEq(v("len"), v("len")),
      tggEq(v("diam"), v("diam")),
      tggEq(v("rough"), v("rough")),
      tggReconcilePhysics(v("len"), v("len"), { min: 0.001, max: 1e6 }),
      tggReconcilePhysics(v("diam"), v("diam"), { min: 1.0, max: 10000.0 }),
      tggComplement(["globalId", "tag", "predefinedType", "systemId"]),
    ],
  }),

  tggRule({
    name: "IfcDistributionPortToEpanetNode",
    sourceLang: "ifc",
    targetLang: "epanet",
    priority: 10,
    relation: "aligned",
    source: ($, v) =>
      $["IfcDistributionPort"]?.({
        name: v("portName"),
        elevationM: v("elev"),
        flowRateLps: v("demand"),
      }),
    target: ($, v) =>
      $["EpanetJunction"]?.({
        id: v("portName"),
        elevation: v("elev"),
        demand: v("demand"),
      }),
    where: (v) => [
      tggEq(v("portName"), v("portName")),
      tggEq(v("elev"), v("elev")),
      tggEq(v("demand"), v("demand")),
      tggReconcilePhysics(v("elev"), v("elev"), { min: -500.0, max: 9000.0 }),
      tggComplement(["globalId", "flowDirection", "systemType", "connectedElementId"]),
    ],
  }),

  // ── IFC ↔ OpenDSS ───────────────────────────────────────────────────────────
  tggRule({
    name: "IfcCableSegmentToOpenDssLine",
    sourceLang: "ifc",
    targetLang: "opendss",
    priority: 12,
    relation: "aligned",
    source: ($, v) =>
      $["IfcCableSegment"]?.({
        name: v("cableName"),
        lengthM: v("len"),
      }),
    target: ($, v) =>
      $["LineElement"]?.({
        name: v("cableName"),
        length: v("len"),
      }),
    where: (v) => [
      tggEq(v("cableName"), v("cableName")),
      tggEq(v("len"), v("len")),
      tggReconcilePhysics(v("len"), v("len"), { min: 0.001, max: 10000.0 }),
      tggComplement(["globalId", "tag", "predefinedType", "ratedVoltageV"]),
    ],
  }),

  // ── IFC ↔ STEP AP242 & OpenUSD ──────────────────────────────────────────────
  tggRule({
    name: "IfcProductToStepProduct",
    sourceLang: "ifc",
    targetLang: "step",
    priority: 10,
    relation: "aligned",
    source: ($, v) =>
      $["IfcProduct"]?.({
        name: v("prodName"),
        globalId: v("guid"),
      }),
    target: ($, v) =>
      $["StepEntity"]?.({
        entityType: "PRODUCT",
        name: v("prodName"),
        id: v("guid"),
      }),
    where: (v) => [
      tggEq(v("prodName"), v("prodName")),
      tggEq(v("guid"), v("guid")),
      tggComplement(["objectPlacement", "representation", "ownerHistory"]),
    ],
  }),

  tggRule({
    name: "IfcElementToUsdPrim",
    sourceLang: "ifc",
    targetLang: "usd",
    priority: 10,
    relation: "aligned",
    source: ($, v) =>
      $["IfcElement"]?.({
        name: v("elemName"),
        ifcType: v("ifcType"),
      }),
    target: ($, v) =>
      $["UsdPrim"]?.({
        name: v("elemName"),
        primType: v("ifcType"),
      }),
    where: (v) => [
      tggEq(v("elemName"), v("elemName")),
      tggEq(v("ifcType"), v("ifcType")),
      tggComplement(["globalId", "tag", "storeyId", "materials"]),
    ],
  }),
];

/**
 * Polyglot TGG configuration registering IFC synchronization across
 * EnergyPlus, Modelica, SysML v2, EPANET, OpenDSS, STEP AP242, and OpenUSD.
 */
export const ifcPolyglotConfig: PolyglotConfig = {
  languages: ["energyplus", "modelica", "sysml2", "epanet", "opendss", "step", "usd"],
  rules: ifcTggRules,
  typeMaps: {
    modelica: {
      IFCLABEL: "String",
      IFCTEXT: "String",
      IFCREAL: "Real",
      IFCLENGTHMEASURE: "Modelica.Units.SI.Length",
      IFCAREAMEASURE: "Modelica.Units.SI.Area",
      IFCVOLUMEMEASURE: "Modelica.Units.SI.Volume",
      IFCTHERMODYNAMICTEMPERATUREMEASURE: "Modelica.Units.SI.Temperature",
      IFCTHERMALTRANSMITTANCEMEASURE: "Modelica.Units.SI.CoefficientOfHeatTransfer",
      IFCINTEGER: "Integer",
      IFCBOOLEAN: "Boolean",
    },
    sysml2: {
      IFCLABEL: "ScalarValues::String",
      IFCREAL: "ScalarValues::Real",
      IFCINTEGER: "ScalarValues::Integer",
      IFCBOOLEAN: "ScalarValues::Boolean",
      IFCTHERMODYNAMICTEMPERATUREMEASURE: "ISQ::TemperatureValue",
    },
  },
};
