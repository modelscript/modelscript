// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — BFO 2020 (ISO/IEC 21838-2) and IOF Core Ontological Vocabulary.
 *
 * Provides standardized top-level and mid-level ontology definitions, IRIs, and
 * core foundational axioms for cyber-physical systems engineering.
 */

import type { OWL2Axiom } from "./wasm_ontology.js";

export const BFO = {
  Entity: "bfo:Entity",
  Continuant: "bfo:Continuant",
  Occurrent: "bfo:Occurrent",
  IndependentContinuant: "bfo:IndependentContinuant",
  SpecificallyDependentContinuant: "bfo:SpecificallyDependentContinuant",
  GenericallyDependentContinuant: "bfo:GenericallyDependentContinuant",
  MaterialEntity: "bfo:MaterialEntity",
  ImmaterialEntity: "bfo:ImmaterialEntity",
  Site: "bfo:Site",
  SpatialRegion: "bfo:SpatialRegion",
  Quality: "bfo:Quality",
  RealizableEntity: "bfo:RealizableEntity",
  Role: "bfo:Role",
  Disposition: "bfo:Disposition",
  Function: "bfo:Function",
  Process: "bfo:Process",
  ProcessBoundary: "bfo:ProcessBoundary",
  TemporalRegion: "bfo:TemporalRegion",
  SpatiotemporalRegion: "bfo:SpatiotemporalRegion",
} as const;

export const IOF = {
  MaterialArtifact: "iof:MaterialArtifact",
  EngineeredSystem: "iof:EngineeredSystem",
  Component: "iof:Component",
  Assembly: "iof:Assembly",
  SystemInterface: "iof:SystemInterface",
  Port: "iof:Port",
  Pin: "iof:Pin",
  Flange: "iof:Flange",
  Terminal: "iof:Terminal",
  DesignSpecification: "iof:DesignSpecification",
  RequirementSpecification: "iof:RequirementSpecification",
  Capability: "iof:Capability",
  ActuatorFunction: "iof:ActuatorFunction",
  SensorFunction: "iof:SensorFunction",
  PowerSupplyFunction: "iof:PowerSupplyFunction",
  TransportFunction: "iof:TransportFunction",
} as const;

export const PHYSICAL_DOMAINS = {
  ElectricalPort: "iof:ElectricalPort",
  ThermalPort: "iof:ThermalPort",
  MechanicalRotationalPort: "iof:MechanicalRotationalPort",
  MechanicalTranslationalPort: "iof:MechanicalTranslationalPort",
  HydraulicPort: "iof:HydraulicPort",
  PneumaticPort: "iof:PneumaticPort",
  SignalPort: "iof:SignalPort",
} as const;

export const RELATIONS = {
  has_participant: "ro:has_participant",
  participates_in: "ro:participates_in",
  has_part: "ro:has_part",
  part_of: "ro:part_of",
  bearer_of: "ro:bearer_of",
  inheres_in: "ro:inheres_in",
  specifically_depends_on: "ro:specifically_depends_on",
  generically_depends_on: "ro:generically_depends_on",
  occupies_temporal_region: "bfo:occupies_temporal_region",
  occupies_spatial_region: "bfo:occupies_spatial_region",
  realizes: "bfo:realizes",
  connected_to: "iof:connected_to",
  satisfies: "iof:satisfies",
  verifies: "iof:verifies",
  allocates_to: "iof:allocates_to",
  prescribed_by: "cco:is_prescribed_by",
  has_quantity_kind: "qudt:hasQuantityKind",
  has_unit: "qudt:unit",
} as const;

/**
 * ASTM E3012 / DIN 8580 / IOF Manufacturing Extension Vocabulary.
 */
export const IOF_MFG = {
  // Processes (BFO.Process)
  UnitManufacturingProcess: "iof-mfg:UnitManufacturingProcess",
  SubtractiveProcess: "iof-mfg:SubtractiveProcess",
  AdditiveProcess: "iof-mfg:AdditiveProcess",
  FormingProcess: "iof-mfg:FormingProcess",
  JoiningProcess: "iof-mfg:JoiningProcess",
  HeatTreatmentProcess: "iof-mfg:HeatTreatmentProcess",
  InspectionProcess: "iof-mfg:InspectionProcess",
  ProcessPlan: "iof-mfg:ProcessPlan",
  // Continuants / Resources
  Workpiece: "iof-mfg:Workpiece",
  RawMaterial: "iof-mfg:RawMaterial",
  ManufacturingResource: "iof-mfg:ManufacturingResource",
  MachineTool: "iof-mfg:MachineTool",
  CuttingTool: "iof-mfg:CuttingTool",
  AdditiveSystem: "iof-mfg:AdditiveSystem",
  Furnace: "iof-mfg:Furnace",
  Fixture: "iof-mfg:Fixture",
  Consumable: "iof-mfg:Consumable",
  WasteStream: "iof-mfg:WasteStream",
  CapabilityEnvelope: "iof-mfg:CapabilityEnvelope",
  QualitySpecification: "iof-mfg:QualitySpecification",
} as const;

export const MFG_RELATIONS = {
  // Object properties
  transforms_input: "iof-mfg:transforms_input",
  produces_output: "iof-mfg:produces_output",
  uses_resource: "iof-mfg:uses_resource",
  uses_material: "iof-mfg:uses_material",
  has_envelope: "iof-mfg:has_envelope",
  has_step: "iof-mfg:has_step",
  verified_by_qif: "iof-mfg:verified_by_qif",
  // Data properties
  provides_trait: "iof-mfg:provides_trait",
  requires_trait: "iof-mfg:requires_trait",
  taxonomy_code: "iof-mfg:taxonomy_code",
  tolerance_min_mm: "iof-mfg:tolerance_min_mm",
  roughness_min_um: "iof-mfg:roughness_min_um",
  max_power_kw: "iof-mfg:max_power_kw",
  max_temp_k: "iof-mfg:max_temp_k",
  max_spindle_rpm: "iof-mfg:max_spindle_rpm",
} as const;

/**
 * Returns the foundational, mathematically proven axioms of BFO 2020 and IOF Core,
 * including top-level taxonomical subsumptions and core disjointness constraints.
 */
export function getBfoIofCoreAxioms(): OWL2Axiom[] {
  const axioms: OWL2Axiom[] = [
    // 1. Declarations: Top-level Continuant / Occurrent
    { type: "ClassDeclaration", iri: BFO.Entity, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.Continuant, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.Occurrent, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.Continuant, superClassIri: BFO.Entity, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.Occurrent, superClassIri: BFO.Entity, sourceLang: "bfo" },

    // BFO Axiom 1: Continuant and Occurrent are strictly disjoint
    {
      type: "DisjointClasses",
      classIris: [BFO.Continuant, BFO.Occurrent],
      sourceLang: "bfo",
    },

    // 2. Declarations: Continuant branches
    { type: "ClassDeclaration", iri: BFO.IndependentContinuant, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.SpecificallyDependentContinuant, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.GenericallyDependentContinuant, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.IndependentContinuant, superClassIri: BFO.Continuant, sourceLang: "bfo" },
    {
      type: "SubClassOf",
      subClassIri: BFO.SpecificallyDependentContinuant,
      superClassIri: BFO.Continuant,
      sourceLang: "bfo",
    },
    {
      type: "SubClassOf",
      subClassIri: BFO.GenericallyDependentContinuant,
      superClassIri: BFO.Continuant,
      sourceLang: "bfo",
    },

    // BFO Axiom 2: Disjointness among Continuant categories
    {
      type: "DisjointClasses",
      classIris: [BFO.IndependentContinuant, BFO.SpecificallyDependentContinuant, BFO.GenericallyDependentContinuant],
      sourceLang: "bfo",
    },

    // 3. Declarations: Independent Continuant (Material vs Immaterial)
    { type: "ClassDeclaration", iri: BFO.MaterialEntity, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.ImmaterialEntity, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.Site, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.SpatialRegion, sourceLang: "bfo" },
    {
      type: "SubClassOf",
      subClassIri: BFO.MaterialEntity,
      superClassIri: BFO.IndependentContinuant,
      sourceLang: "bfo",
    },
    {
      type: "SubClassOf",
      subClassIri: BFO.ImmaterialEntity,
      superClassIri: BFO.IndependentContinuant,
      sourceLang: "bfo",
    },
    { type: "SubClassOf", subClassIri: BFO.Site, superClassIri: BFO.ImmaterialEntity, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.SpatialRegion, superClassIri: BFO.ImmaterialEntity, sourceLang: "bfo" },

    {
      type: "DisjointClasses",
      classIris: [BFO.MaterialEntity, BFO.ImmaterialEntity],
      sourceLang: "bfo",
    },

    // 4. Declarations: Specifically Dependent Continuant (Quality vs RealizableEntity)
    { type: "ClassDeclaration", iri: BFO.Quality, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.RealizableEntity, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.Role, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.Disposition, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.Function, sourceLang: "bfo" },
    {
      type: "SubClassOf",
      subClassIri: BFO.Quality,
      superClassIri: BFO.SpecificallyDependentContinuant,
      sourceLang: "bfo",
    },
    {
      type: "SubClassOf",
      subClassIri: BFO.RealizableEntity,
      superClassIri: BFO.SpecificallyDependentContinuant,
      sourceLang: "bfo",
    },
    { type: "SubClassOf", subClassIri: BFO.Role, superClassIri: BFO.RealizableEntity, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.Disposition, superClassIri: BFO.RealizableEntity, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.Function, superClassIri: BFO.RealizableEntity, sourceLang: "bfo" },

    {
      type: "DisjointClasses",
      classIris: [BFO.Quality, BFO.RealizableEntity],
      sourceLang: "bfo",
    },

    // 5. Declarations: Occurrent categories
    { type: "ClassDeclaration", iri: BFO.Process, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.ProcessBoundary, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.TemporalRegion, sourceLang: "bfo" },
    { type: "ClassDeclaration", iri: BFO.SpatiotemporalRegion, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.Process, superClassIri: BFO.Occurrent, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.ProcessBoundary, superClassIri: BFO.Occurrent, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.TemporalRegion, superClassIri: BFO.Occurrent, sourceLang: "bfo" },
    { type: "SubClassOf", subClassIri: BFO.SpatiotemporalRegion, superClassIri: BFO.Occurrent, sourceLang: "bfo" },

    {
      type: "DisjointClasses",
      classIris: [BFO.Process, BFO.ProcessBoundary, BFO.TemporalRegion, BFO.SpatiotemporalRegion],
      sourceLang: "bfo",
    },

    // 5b. IOF Capabilities & Engineering Functions (BFO.Function)
    { type: "ClassDeclaration", iri: IOF.Capability, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.ActuatorFunction, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.SensorFunction, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.PowerSupplyFunction, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.TransportFunction, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Capability, superClassIri: BFO.Function, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.ActuatorFunction, superClassIri: BFO.Function, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.SensorFunction, superClassIri: BFO.Function, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.PowerSupplyFunction, superClassIri: BFO.Function, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.TransportFunction, superClassIri: BFO.Function, sourceLang: "iof" },

    // 6. IOF Core Engineering Systems Subsumptions
    { type: "ClassDeclaration", iri: IOF.MaterialArtifact, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.EngineeredSystem, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.Component, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.Assembly, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.MaterialArtifact, superClassIri: BFO.MaterialEntity, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.EngineeredSystem, superClassIri: IOF.MaterialArtifact, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Component, superClassIri: IOF.MaterialArtifact, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Assembly, superClassIri: IOF.EngineeredSystem, sourceLang: "iof" },

    // 7. IOF Core Interfaces & Boundaries
    { type: "ClassDeclaration", iri: IOF.SystemInterface, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.Port, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.Pin, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.Flange, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.Terminal, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.SystemInterface, superClassIri: BFO.Site, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Port, superClassIri: IOF.SystemInterface, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Pin, superClassIri: IOF.Port, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Flange, superClassIri: IOF.Port, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: IOF.Terminal, superClassIri: IOF.Port, sourceLang: "iof" },

    // 7b. QUDT-aligned Physical-Domain Ports (mutually disjoint)
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.ElectricalPort, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.ThermalPort, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.MechanicalRotationalPort, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.MechanicalTranslationalPort, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.HydraulicPort, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.PneumaticPort, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: PHYSICAL_DOMAINS.SignalPort, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: PHYSICAL_DOMAINS.ElectricalPort, superClassIri: IOF.Port, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: PHYSICAL_DOMAINS.ThermalPort, superClassIri: IOF.Port, sourceLang: "iof" },
    {
      type: "SubClassOf",
      subClassIri: PHYSICAL_DOMAINS.MechanicalRotationalPort,
      superClassIri: IOF.Port,
      sourceLang: "iof",
    },
    {
      type: "SubClassOf",
      subClassIri: PHYSICAL_DOMAINS.MechanicalTranslationalPort,
      superClassIri: IOF.Port,
      sourceLang: "iof",
    },
    { type: "SubClassOf", subClassIri: PHYSICAL_DOMAINS.HydraulicPort, superClassIri: IOF.Port, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: PHYSICAL_DOMAINS.PneumaticPort, superClassIri: IOF.Port, sourceLang: "iof" },
    { type: "SubClassOf", subClassIri: PHYSICAL_DOMAINS.SignalPort, superClassIri: IOF.Port, sourceLang: "iof" },
    {
      type: "DisjointClasses",
      classIris: [
        PHYSICAL_DOMAINS.ElectricalPort,
        PHYSICAL_DOMAINS.ThermalPort,
        PHYSICAL_DOMAINS.MechanicalRotationalPort,
        PHYSICAL_DOMAINS.MechanicalTranslationalPort,
        PHYSICAL_DOMAINS.HydraulicPort,
        PHYSICAL_DOMAINS.PneumaticPort,
        PHYSICAL_DOMAINS.SignalPort,
      ],
      sourceLang: "iof",
    },

    // 8. IOF Specifications & Requirements
    { type: "ClassDeclaration", iri: IOF.DesignSpecification, sourceLang: "iof" },
    { type: "ClassDeclaration", iri: IOF.RequirementSpecification, sourceLang: "iof" },
    {
      type: "SubClassOf",
      subClassIri: IOF.DesignSpecification,
      superClassIri: BFO.GenericallyDependentContinuant,
      sourceLang: "iof",
    },
    {
      type: "SubClassOf",
      subClassIri: IOF.RequirementSpecification,
      superClassIri: BFO.GenericallyDependentContinuant,
      sourceLang: "iof",
    },

    // 9. Object Properties & Domain/Range Constraints
    {
      type: "ObjectPropertyDeclaration",
      iri: RELATIONS.connected_to,
      sourceLang: "iof",
      characteristics: ["Symmetric"],
    },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.has_part, sourceLang: "ro", characteristics: ["Transitive"] },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.part_of, sourceLang: "ro", characteristics: ["Transitive"] },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.bearer_of, sourceLang: "ro" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.inheres_in, sourceLang: "ro" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.has_participant, sourceLang: "ro" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.participates_in, sourceLang: "ro" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.realizes, sourceLang: "bfo" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.occupies_temporal_region, sourceLang: "bfo" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.satisfies, sourceLang: "iof" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.verifies, sourceLang: "iof" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.allocates_to, sourceLang: "iof" },
    { type: "ObjectPropertyDeclaration", iri: RELATIONS.prescribed_by, sourceLang: "cco" },

    {
      type: "ObjectPropertyDomain",
      propertyIri: RELATIONS.has_participant,
      domainIri: BFO.Process,
      sourceLang: "ro",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: RELATIONS.has_participant,
      rangeIri: BFO.Continuant,
      sourceLang: "ro",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: RELATIONS.bearer_of,
      domainIri: BFO.IndependentContinuant,
      sourceLang: "ro",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: RELATIONS.bearer_of,
      rangeIri: BFO.SpecificallyDependentContinuant,
      sourceLang: "ro",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: RELATIONS.inheres_in,
      domainIri: BFO.SpecificallyDependentContinuant,
      sourceLang: "ro",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: RELATIONS.inheres_in,
      rangeIri: BFO.IndependentContinuant,
      sourceLang: "ro",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: RELATIONS.realizes,
      domainIri: BFO.Process,
      sourceLang: "bfo",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: RELATIONS.realizes,
      rangeIri: BFO.RealizableEntity,
      sourceLang: "bfo",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: RELATIONS.occupies_temporal_region,
      domainIri: BFO.Occurrent,
      sourceLang: "bfo",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: RELATIONS.occupies_temporal_region,
      rangeIri: BFO.TemporalRegion,
      sourceLang: "bfo",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: RELATIONS.connected_to,
      domainIri: IOF.SystemInterface,
      sourceLang: "iof",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: RELATIONS.connected_to,
      rangeIri: IOF.SystemInterface,
      sourceLang: "iof",
    },
  ];

  return axioms;
}

/**
 * Returns OWL 2 axioms grounding ASTM E3012 Unit Manufacturing Processes, resources,
 * workpieces, capability envelopes, and relations under BFO 2020 and IOF Core.
 */
export function buildManufacturingOntologyAxioms(): OWL2Axiom[] {
  const processSubclasses = [
    IOF_MFG.SubtractiveProcess,
    IOF_MFG.AdditiveProcess,
    IOF_MFG.FormingProcess,
    IOF_MFG.JoiningProcess,
    IOF_MFG.HeatTreatmentProcess,
    IOF_MFG.InspectionProcess,
  ] as const;

  const resourceSubclasses = [
    IOF_MFG.MachineTool,
    IOF_MFG.CuttingTool,
    IOF_MFG.AdditiveSystem,
    IOF_MFG.Furnace,
    IOF_MFG.Fixture,
  ] as const;

  const axioms: OWL2Axiom[] = [
    // Processes
    { type: "ClassDeclaration", iri: IOF_MFG.UnitManufacturingProcess, sourceLang: "iof-mfg" },
    { type: "ClassDeclaration", iri: IOF_MFG.ProcessPlan, sourceLang: "iof-mfg" },
    {
      type: "SubClassOf",
      subClassIri: IOF_MFG.UnitManufacturingProcess,
      superClassIri: BFO.Process,
      sourceLang: "iof-mfg",
    },
    { type: "SubClassOf", subClassIri: IOF_MFG.ProcessPlan, superClassIri: BFO.Process, sourceLang: "iof-mfg" },

    ...processSubclasses.flatMap((iri): OWL2Axiom[] => [
      { type: "ClassDeclaration", iri, sourceLang: "iof-mfg" },
      {
        type: "SubClassOf",
        subClassIri: iri,
        superClassIri: IOF_MFG.UnitManufacturingProcess,
        sourceLang: "iof-mfg",
      },
    ]),
    {
      type: "DisjointClasses",
      classIris: [...processSubclasses],
      sourceLang: "iof-mfg",
    },

    // Continuants & Material Artifacts
    { type: "ClassDeclaration", iri: IOF_MFG.Workpiece, sourceLang: "iof-mfg" },
    { type: "ClassDeclaration", iri: IOF_MFG.RawMaterial, sourceLang: "iof-mfg" },
    { type: "ClassDeclaration", iri: IOF_MFG.ManufacturingResource, sourceLang: "iof-mfg" },
    { type: "ClassDeclaration", iri: IOF_MFG.Consumable, sourceLang: "iof-mfg" },
    { type: "ClassDeclaration", iri: IOF_MFG.WasteStream, sourceLang: "iof-mfg" },
    { type: "SubClassOf", subClassIri: IOF_MFG.Workpiece, superClassIri: IOF.MaterialArtifact, sourceLang: "iof-mfg" },
    { type: "SubClassOf", subClassIri: IOF_MFG.RawMaterial, superClassIri: BFO.MaterialEntity, sourceLang: "iof-mfg" },
    {
      type: "SubClassOf",
      subClassIri: IOF_MFG.ManufacturingResource,
      superClassIri: IOF.EngineeredSystem,
      sourceLang: "iof-mfg",
    },
    { type: "SubClassOf", subClassIri: IOF_MFG.Consumable, superClassIri: BFO.MaterialEntity, sourceLang: "iof-mfg" },
    { type: "SubClassOf", subClassIri: IOF_MFG.WasteStream, superClassIri: BFO.MaterialEntity, sourceLang: "iof-mfg" },

    ...resourceSubclasses.flatMap((iri): OWL2Axiom[] => [
      { type: "ClassDeclaration", iri, sourceLang: "iof-mfg" },
      {
        type: "SubClassOf",
        subClassIri: iri,
        superClassIri: IOF_MFG.ManufacturingResource,
        sourceLang: "iof-mfg",
      },
    ]),

    // Capability & Quality Specifications
    { type: "ClassDeclaration", iri: IOF_MFG.CapabilityEnvelope, sourceLang: "iof-mfg" },
    { type: "ClassDeclaration", iri: IOF_MFG.QualitySpecification, sourceLang: "iof-mfg" },
    {
      type: "SubClassOf",
      subClassIri: IOF_MFG.CapabilityEnvelope,
      superClassIri: IOF.Capability,
      sourceLang: "iof-mfg",
    },
    {
      type: "SubClassOf",
      subClassIri: IOF_MFG.QualitySpecification,
      superClassIri: IOF.RequirementSpecification,
      sourceLang: "iof-mfg",
    },

    // Object properties & domain/range constraints
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.transforms_input, sourceLang: "iof-mfg" },
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.produces_output, sourceLang: "iof-mfg" },
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.uses_resource, sourceLang: "iof-mfg" },
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.uses_material, sourceLang: "iof-mfg" },
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.has_envelope, sourceLang: "iof-mfg" },
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.has_step, sourceLang: "iof-mfg" },
    { type: "ObjectPropertyDeclaration", iri: MFG_RELATIONS.verified_by_qif, sourceLang: "iof-mfg" },

    {
      type: "ObjectPropertyDomain",
      propertyIri: MFG_RELATIONS.transforms_input,
      domainIri: IOF_MFG.UnitManufacturingProcess,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.transforms_input,
      rangeIri: BFO.MaterialEntity,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: MFG_RELATIONS.produces_output,
      domainIri: IOF_MFG.UnitManufacturingProcess,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.produces_output,
      rangeIri: BFO.MaterialEntity,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: MFG_RELATIONS.uses_resource,
      domainIri: IOF_MFG.UnitManufacturingProcess,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.uses_resource,
      rangeIri: IOF_MFG.ManufacturingResource,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: MFG_RELATIONS.uses_material,
      domainIri: IOF_MFG.UnitManufacturingProcess,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.uses_material,
      rangeIri: BFO.MaterialEntity,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.has_envelope,
      rangeIri: IOF_MFG.CapabilityEnvelope,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyDomain",
      propertyIri: MFG_RELATIONS.has_step,
      domainIri: IOF_MFG.ProcessPlan,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.has_step,
      rangeIri: IOF_MFG.UnitManufacturingProcess,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyRange",
      propertyIri: MFG_RELATIONS.verified_by_qif,
      rangeIri: IOF_MFG.QualitySpecification,
      sourceLang: "iof-mfg",
    },

    // Data properties
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.provides_trait, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.requires_trait, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.taxonomy_code, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.tolerance_min_mm, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.roughness_min_um, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.max_power_kw, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.max_temp_k, sourceLang: "iof-mfg" },
    { type: "DataPropertyDeclaration", iri: MFG_RELATIONS.max_spindle_rpm, sourceLang: "iof-mfg" },
  ];

  return axioms;
}
