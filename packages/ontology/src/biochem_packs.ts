// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Biochemical & Process Engineering Domain Packs.
 *
 * Provides curated OWL 2 axioms, SHACL validation shapes, and polyglot bridge
 * alignment metadata for:
 *   1. ChEBI chemical & molecular entities (`BFO.MaterialEntity`)
 *   2. SBO biochemical reactions & kinetics/FBA (`BFO.Process`)
 *   3. OntoCAPE process units (`IOF.Component`), material streams (`BFO.MaterialEntity`),
 *      and unit operations / ISA-88 batch steps (`BFO.Process`)
 *   4. QUDT biochemical & thermodynamic quantity kinds (`BFO.Quality`)
 *   5. Cross-language alignment across `sbml`, `antimony`, `cantera`, `chemkin`,
 *      `aspen`, `gproms`, `dexpi`, and `s88`.
 */

import { BFO, IOF } from "./bfo_vocabulary.js";
import type { OWL2Axiom, SHACLNodeShape } from "./owl2-types.js";

export const CHEBI = {
  ChemicalEntity: "chebi:ChemicalEntity",
  MolecularEntity: "chebi:MolecularEntity",
  Biomacromolecule: "chebi:Biomacromolecule",
  Metabolite: "chebi:Metabolite",
  Catalyst: "chebi:Catalyst",
  Polymer: "chebi:Polymer",
  has_chemical_formula: "chebi:hasChemicalFormula",
  molecular_weight: "chebi:molecularWeight",
  inchi_key: "chebi:inchiKey",
  smiles: "chebi:smiles",
} as const;

export const SBO = {
  BiochemicalReaction: "sbo:BiochemicalReaction",
  TransportReaction: "sbo:TransportReaction",
  CatalyticReaction: "sbo:CatalyticReaction",
  MetabolicReaction: "sbo:MetabolicReaction",
  Compartment: "sbo:Compartment",
  has_reactant: "sbo:hasReactant",
  has_product: "sbo:hasProduct",
  has_modifier: "sbo:hasModifier",
  has_rate_law: "sbo:hasRateLaw",
  has_flux_bound: "sbo:hasFluxBound",
} as const;

export const ONTOCAPE = {
  ProcessUnit: "ontocape:ProcessUnit",
  Bioreactor: "ontocape:Bioreactor",
  ChemicalReactor: "ontocape:ChemicalReactor",
  HeatExchanger: "ontocape:HeatExchanger",
  SeparationColumn: "ontocape:SeparationColumn",
  Mixer: "ontocape:Mixer",
  Splitter: "ontocape:Splitter",
  MaterialStream: "ontocape:MaterialStream",
  FeedStream: "ontocape:FeedStream",
  ProductStream: "ontocape:ProductStream",
  RecycleStream: "ontocape:RecycleStream",
  PurgeStream: "ontocape:PurgeStream",
  UnitOperation: "ontocape:UnitOperation",
  BatchRecipeStep: "ontocape:BatchRecipeStep",
  has_inlet_stream: "ontocape:hasInletStream",
  has_outlet_stream: "ontocape:hasOutletStream",
  has_thermo_package: "ontocape:hasThermoPackage",
  has_recipe_reference: "ontocape:hasRecipeReference",
  contains_chemical_entity: "ontocape:containsChemicalEntity",
} as const;

export const QUDT_BIOCHEM = {
  Molarity: "qudt:Molarity",
  Molality: "qudt:Molality",
  MolarMass: "qudt:MolarMass",
  ReactionRate: "qudt:ReactionRate",
  EnzymeActivity: "qudt:EnzymeActivity",
  GibbsEnergy: "qudt:GibbsEnergy",
  Enthalpy: "qudt:Enthalpy",
  Entropy: "qudt:Entropy",
  PhValue: "qudt:PhValue",
  Osmolality: "qudt:Osmolality",
  OpticalDensity: "qudt:OpticalDensity",
  DissolvedOxygen: "qudt:DissolvedOxygen",
} as const;

export type BioChemLanguageId = "sbml" | "antimony" | "cantera" | "chemkin" | "aspen" | "gproms" | "dexpi" | "s88";

export interface BioChemConstructMapping {
  readonly constructKind: string;
  readonly ontologyClassIri: string;
  readonly bfoIofSuperClassIri: string;
  readonly notes?: string | undefined;
}

export interface BioChemPolyglotBridgeMapping {
  readonly langId: BioChemLanguageId;
  readonly domainFocus: string;
  readonly primaryOntologyIris: readonly string[];
  readonly constructMappings: readonly BioChemConstructMapping[];
  readonly bridgingAxiomClasses: readonly string[];
  readonly canonicalUnitsSystem: string;
}

/**
 * Returns BFO/IOF-aligned OWL 2 axioms and SHACL validation shapes for biochemical
 * reaction networks, chemical entities, process engineering units, and bio/chem QUDT quantities.
 */
export function getBioChemOntologyPack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const qudtKinds = Object.values(QUDT_BIOCHEM);

  const axioms: OWL2Axiom[] = [
    // 1. ChEBI Chemical Entities (BFO.MaterialEntity)
    { type: "ClassDeclaration", iri: CHEBI.ChemicalEntity, sourceLang: "chebi" },
    { type: "ClassDeclaration", iri: CHEBI.MolecularEntity, sourceLang: "chebi" },
    { type: "ClassDeclaration", iri: CHEBI.Biomacromolecule, sourceLang: "chebi" },
    { type: "ClassDeclaration", iri: CHEBI.Metabolite, sourceLang: "chebi" },
    { type: "ClassDeclaration", iri: CHEBI.Catalyst, sourceLang: "chebi" },
    { type: "ClassDeclaration", iri: CHEBI.Polymer, sourceLang: "chebi" },
    { type: "SubClassOf", subClassIri: CHEBI.ChemicalEntity, superClassIri: BFO.MaterialEntity, sourceLang: "chebi" },
    {
      type: "SubClassOf",
      subClassIri: CHEBI.MolecularEntity,
      superClassIri: CHEBI.ChemicalEntity,
      sourceLang: "chebi",
    },
    {
      type: "SubClassOf",
      subClassIri: CHEBI.Biomacromolecule,
      superClassIri: CHEBI.MolecularEntity,
      sourceLang: "chebi",
    },
    { type: "SubClassOf", subClassIri: CHEBI.Metabolite, superClassIri: CHEBI.MolecularEntity, sourceLang: "chebi" },
    { type: "SubClassOf", subClassIri: CHEBI.Catalyst, superClassIri: CHEBI.ChemicalEntity, sourceLang: "chebi" },
    { type: "SubClassOf", subClassIri: CHEBI.Polymer, superClassIri: CHEBI.ChemicalEntity, sourceLang: "chebi" },
    {
      type: "DisjointClasses",
      classIris: [CHEBI.Biomacromolecule, CHEBI.Metabolite],
      sourceLang: "chebi",
    },

    // 2. SBO Biochemical Reactions & Compartments (BFO.Process / BFO.Site)
    { type: "ClassDeclaration", iri: SBO.BiochemicalReaction, sourceLang: "sbo" },
    { type: "ClassDeclaration", iri: SBO.TransportReaction, sourceLang: "sbo" },
    { type: "ClassDeclaration", iri: SBO.CatalyticReaction, sourceLang: "sbo" },
    { type: "ClassDeclaration", iri: SBO.MetabolicReaction, sourceLang: "sbo" },
    { type: "ClassDeclaration", iri: SBO.Compartment, sourceLang: "sbo" },
    { type: "SubClassOf", subClassIri: SBO.BiochemicalReaction, superClassIri: BFO.Process, sourceLang: "sbo" },
    {
      type: "SubClassOf",
      subClassIri: SBO.TransportReaction,
      superClassIri: SBO.BiochemicalReaction,
      sourceLang: "sbo",
    },
    {
      type: "SubClassOf",
      subClassIri: SBO.CatalyticReaction,
      superClassIri: SBO.BiochemicalReaction,
      sourceLang: "sbo",
    },
    {
      type: "SubClassOf",
      subClassIri: SBO.MetabolicReaction,
      superClassIri: SBO.BiochemicalReaction,
      sourceLang: "sbo",
    },
    { type: "SubClassOf", subClassIri: SBO.Compartment, superClassIri: BFO.Site, sourceLang: "sbo" },
    {
      type: "DisjointClasses",
      classIris: [SBO.TransportReaction, SBO.CatalyticReaction, SBO.MetabolicReaction],
      sourceLang: "sbo",
    },

    // 3. OntoCAPE Process Units (IOF.Component)
    { type: "ClassDeclaration", iri: ONTOCAPE.ProcessUnit, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.Bioreactor, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.ChemicalReactor, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.HeatExchanger, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.SeparationColumn, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.Mixer, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.Splitter, sourceLang: "ontocape" },
    { type: "SubClassOf", subClassIri: ONTOCAPE.ProcessUnit, superClassIri: IOF.Component, sourceLang: "ontocape" },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.Bioreactor,
      superClassIri: ONTOCAPE.ProcessUnit,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.ChemicalReactor,
      superClassIri: ONTOCAPE.ProcessUnit,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.HeatExchanger,
      superClassIri: ONTOCAPE.ProcessUnit,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.SeparationColumn,
      superClassIri: ONTOCAPE.ProcessUnit,
      sourceLang: "ontocape",
    },
    { type: "SubClassOf", subClassIri: ONTOCAPE.Mixer, superClassIri: ONTOCAPE.ProcessUnit, sourceLang: "ontocape" },
    { type: "SubClassOf", subClassIri: ONTOCAPE.Splitter, superClassIri: ONTOCAPE.ProcessUnit, sourceLang: "ontocape" },
    {
      type: "DisjointClasses",
      classIris: [
        ONTOCAPE.Bioreactor,
        ONTOCAPE.ChemicalReactor,
        ONTOCAPE.HeatExchanger,
        ONTOCAPE.SeparationColumn,
        ONTOCAPE.Mixer,
        ONTOCAPE.Splitter,
      ],
      sourceLang: "ontocape",
    },

    // 4. OntoCAPE Material Streams (BFO.MaterialEntity) & Unit Operations (BFO.Process)
    { type: "ClassDeclaration", iri: ONTOCAPE.MaterialStream, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.FeedStream, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.ProductStream, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.RecycleStream, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.PurgeStream, sourceLang: "ontocape" },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.MaterialStream,
      superClassIri: BFO.MaterialEntity,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.FeedStream,
      superClassIri: ONTOCAPE.MaterialStream,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.ProductStream,
      superClassIri: ONTOCAPE.MaterialStream,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.RecycleStream,
      superClassIri: ONTOCAPE.MaterialStream,
      sourceLang: "ontocape",
    },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.PurgeStream,
      superClassIri: ONTOCAPE.MaterialStream,
      sourceLang: "ontocape",
    },
    {
      type: "DisjointClasses",
      classIris: [ONTOCAPE.FeedStream, ONTOCAPE.ProductStream, ONTOCAPE.RecycleStream, ONTOCAPE.PurgeStream],
      sourceLang: "ontocape",
    },
    { type: "ClassDeclaration", iri: ONTOCAPE.UnitOperation, sourceLang: "ontocape" },
    { type: "ClassDeclaration", iri: ONTOCAPE.BatchRecipeStep, sourceLang: "ontocape" },
    { type: "SubClassOf", subClassIri: ONTOCAPE.UnitOperation, superClassIri: BFO.Process, sourceLang: "ontocape" },
    {
      type: "SubClassOf",
      subClassIri: ONTOCAPE.BatchRecipeStep,
      superClassIri: ONTOCAPE.UnitOperation,
      sourceLang: "ontocape",
    },

    // 5. Cross-Domain Disjointness (Chemical Entities vs Reactions vs Process Units vs Streams)
    {
      type: "DisjointClasses",
      classIris: [CHEBI.ChemicalEntity, SBO.BiochemicalReaction, ONTOCAPE.ProcessUnit, ONTOCAPE.MaterialStream],
      sourceLang: "biochem",
    },

    // 6. Bio/Chem QUDT Quantity Kinds (BFO.Quality, mutually disjoint)
    ...qudtKinds.flatMap((iri): OWL2Axiom[] => [
      { type: "ClassDeclaration", iri, sourceLang: "qudt-biochem" },
      { type: "SubClassOf", subClassIri: iri, superClassIri: BFO.Quality, sourceLang: "qudt-biochem" },
    ]),
    {
      type: "DisjointClasses",
      classIris: qudtKinds,
      sourceLang: "qudt-biochem",
    },

    // 7. Object & Data Properties
    { type: "ObjectPropertyDeclaration", iri: SBO.has_reactant, sourceLang: "sbo" },
    { type: "ObjectPropertyDeclaration", iri: SBO.has_product, sourceLang: "sbo" },
    { type: "ObjectPropertyDeclaration", iri: SBO.has_modifier, sourceLang: "sbo" },
    { type: "ObjectPropertyDeclaration", iri: ONTOCAPE.has_inlet_stream, sourceLang: "ontocape" },
    { type: "ObjectPropertyDeclaration", iri: ONTOCAPE.has_outlet_stream, sourceLang: "ontocape" },
    { type: "ObjectPropertyDeclaration", iri: ONTOCAPE.contains_chemical_entity, sourceLang: "ontocape" },

    { type: "DataPropertyDeclaration", iri: CHEBI.has_chemical_formula, sourceLang: "chebi" },
    { type: "DataPropertyDeclaration", iri: CHEBI.molecular_weight, sourceLang: "chebi" },
    { type: "DataPropertyDeclaration", iri: CHEBI.inchi_key, sourceLang: "chebi" },
    { type: "DataPropertyDeclaration", iri: CHEBI.smiles, sourceLang: "chebi" },
    { type: "DataPropertyDeclaration", iri: SBO.has_rate_law, sourceLang: "sbo" },
    { type: "DataPropertyDeclaration", iri: SBO.has_flux_bound, sourceLang: "sbo" },
    { type: "DataPropertyDeclaration", iri: ONTOCAPE.has_thermo_package, sourceLang: "ontocape" },
    { type: "DataPropertyDeclaration", iri: ONTOCAPE.has_recipe_reference, sourceLang: "ontocape" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: SBO.BiochemicalReaction,
      propertyShapes: [
        { path: SBO.has_reactant, minCount: 1 },
        { path: SBO.has_product, minCount: 1 },
        {
          path: SBO.has_rate_law,
          or: [
            { path: SBO.has_rate_law, minCount: 1 },
            { path: SBO.has_flux_bound, minCount: 1 },
          ],
        },
      ],
    },
    {
      targetClass: ONTOCAPE.ProcessUnit,
      propertyShapes: [
        { path: ONTOCAPE.has_inlet_stream, minCount: 1 },
        { path: ONTOCAPE.has_outlet_stream, minCount: 1 },
        {
          path: ONTOCAPE.has_thermo_package,
          or: [
            { path: ONTOCAPE.has_thermo_package, minCount: 1 },
            { path: ONTOCAPE.has_recipe_reference, minCount: 1 },
          ],
        },
      ],
    },
    {
      targetClass: CHEBI.MolecularEntity,
      propertyShapes: [
        {
          path: CHEBI.has_chemical_formula,
          minCount: 1,
          pattern: "^[A-Z][A-Za-z0-9()+\\-\\[\\].*^]*$",
        },
      ],
    },
  ];

  return { axioms, shaclShapes };
}

/**
 * Returns canonical semantic alignment metadata across biochemical, kinetic,
 * and chemical process engineering languages.
 */
export function getBioChemPolyglotBridgeMappings(): readonly BioChemPolyglotBridgeMapping[] {
  return [
    {
      langId: "sbml",
      domainFocus: "Systems Biology & Biochemical Reaction Networks",
      primaryOntologyIris: [SBO.BiochemicalReaction, CHEBI.MolecularEntity, SBO.Compartment, QUDT_BIOCHEM.Molarity],
      constructMappings: [
        { constructKind: "species", ontologyClassIri: CHEBI.MolecularEntity, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "reaction", ontologyClassIri: SBO.BiochemicalReaction, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "compartment", ontologyClassIri: SBO.Compartment, bfoIofSuperClassIri: BFO.Site },
        { constructKind: "parameter", ontologyClassIri: QUDT_BIOCHEM.ReactionRate, bfoIofSuperClassIri: BFO.Quality },
      ],
      bridgingAxiomClasses: [CHEBI.MolecularEntity, SBO.BiochemicalReaction, SBO.Compartment],
      canonicalUnitsSystem: "SI-mole-liter",
    },
    {
      langId: "antimony",
      domainFocus: "Modular Biochemical & Kinetic Reaction Networks",
      primaryOntologyIris: [SBO.BiochemicalReaction, CHEBI.MolecularEntity, QUDT_BIOCHEM.ReactionRate],
      constructMappings: [
        { constructKind: "species", ontologyClassIri: CHEBI.MolecularEntity, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "reaction", ontologyClassIri: SBO.BiochemicalReaction, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "compartment", ontologyClassIri: SBO.Compartment, bfoIofSuperClassIri: BFO.Site },
        { constructKind: "model", ontologyClassIri: IOF.EngineeredSystem, bfoIofSuperClassIri: BFO.MaterialEntity },
      ],
      bridgingAxiomClasses: [CHEBI.MolecularEntity, SBO.BiochemicalReaction, IOF.EngineeredSystem],
      canonicalUnitsSystem: "SI-mole-liter",
    },
    {
      langId: "cantera",
      domainFocus: "Chemical Kinetics, Thermodynamics & Reacting Flows",
      primaryOntologyIris: [
        CHEBI.MolecularEntity,
        SBO.CatalyticReaction,
        ONTOCAPE.ChemicalReactor,
        QUDT_BIOCHEM.Enthalpy,
      ],
      constructMappings: [
        { constructKind: "species", ontologyClassIri: CHEBI.MolecularEntity, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "reaction", ontologyClassIri: SBO.CatalyticReaction, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "reactor", ontologyClassIri: ONTOCAPE.ChemicalReactor, bfoIofSuperClassIri: IOF.Component },
        { constructKind: "phase", ontologyClassIri: ONTOCAPE.MaterialStream, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "thermo", ontologyClassIri: QUDT_BIOCHEM.Enthalpy, bfoIofSuperClassIri: BFO.Quality },
      ],
      bridgingAxiomClasses: [CHEBI.MolecularEntity, SBO.CatalyticReaction, ONTOCAPE.ChemicalReactor],
      canonicalUnitsSystem: "SI-kmol-J",
    },
    {
      langId: "chemkin",
      domainFocus: "Gas-Phase & Surface Chemical Reaction Mechanisms",
      primaryOntologyIris: [CHEBI.MolecularEntity, SBO.BiochemicalReaction, QUDT_BIOCHEM.GibbsEnergy],
      constructMappings: [
        { constructKind: "SPECIES", ontologyClassIri: CHEBI.MolecularEntity, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "REACTION", ontologyClassIri: SBO.BiochemicalReaction, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "THERMO", ontologyClassIri: QUDT_BIOCHEM.GibbsEnergy, bfoIofSuperClassIri: BFO.Quality },
        { constructKind: "ELEMENT", ontologyClassIri: CHEBI.ChemicalEntity, bfoIofSuperClassIri: BFO.MaterialEntity },
      ],
      bridgingAxiomClasses: [CHEBI.ChemicalEntity, CHEBI.MolecularEntity, SBO.BiochemicalReaction],
      canonicalUnitsSystem: "CGS-mol-cal",
    },
    {
      langId: "aspen",
      domainFocus: "Chemical Process Flowsheet & Thermodynamic Unit Operations",
      primaryOntologyIris: [ONTOCAPE.ProcessUnit, ONTOCAPE.MaterialStream, CHEBI.ChemicalEntity, QUDT_BIOCHEM.Enthalpy],
      constructMappings: [
        { constructKind: "BLOCK", ontologyClassIri: ONTOCAPE.ProcessUnit, bfoIofSuperClassIri: IOF.Component },
        { constructKind: "STREAM", ontologyClassIri: ONTOCAPE.MaterialStream, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "COMPONENT", ontologyClassIri: CHEBI.ChemicalEntity, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "REACTOR", ontologyClassIri: ONTOCAPE.ChemicalReactor, bfoIofSuperClassIri: IOF.Component },
        { constructKind: "PROP_SET", ontologyClassIri: QUDT_BIOCHEM.GibbsEnergy, bfoIofSuperClassIri: BFO.Quality },
      ],
      bridgingAxiomClasses: [ONTOCAPE.ProcessUnit, ONTOCAPE.MaterialStream, CHEBI.ChemicalEntity],
      canonicalUnitsSystem: "SI-process",
    },
    {
      langId: "gproms",
      domainFocus: "Equation-Oriented Process & Bioprocess Modeling",
      primaryOntologyIris: [
        ONTOCAPE.Bioreactor,
        ONTOCAPE.ProcessUnit,
        ONTOCAPE.MaterialStream,
        QUDT_BIOCHEM.ReactionRate,
      ],
      constructMappings: [
        { constructKind: "MODEL", ontologyClassIri: ONTOCAPE.ProcessUnit, bfoIofSuperClassIri: IOF.Component },
        { constructKind: "BIOREACTOR", ontologyClassIri: ONTOCAPE.Bioreactor, bfoIofSuperClassIri: IOF.Component },
        { constructKind: "STREAM", ontologyClassIri: ONTOCAPE.MaterialStream, bfoIofSuperClassIri: BFO.MaterialEntity },
        { constructKind: "PROCESS", ontologyClassIri: ONTOCAPE.UnitOperation, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "VARIABLE", ontologyClassIri: QUDT_BIOCHEM.Molarity, bfoIofSuperClassIri: BFO.Quality },
      ],
      bridgingAxiomClasses: [ONTOCAPE.Bioreactor, ONTOCAPE.ProcessUnit, ONTOCAPE.UnitOperation],
      canonicalUnitsSystem: "SI",
    },
    {
      langId: "dexpi",
      domainFocus: "Process Plant P&ID Equipment & Stream Topology",
      primaryOntologyIris: [ONTOCAPE.ProcessUnit, ONTOCAPE.MaterialStream, ONTOCAPE.HeatExchanger, IOF.Port],
      constructMappings: [
        { constructKind: "Equipment", ontologyClassIri: ONTOCAPE.ProcessUnit, bfoIofSuperClassIri: IOF.Component },
        {
          constructKind: "HeatExchanger",
          ontologyClassIri: ONTOCAPE.HeatExchanger,
          bfoIofSuperClassIri: IOF.Component,
        },
        {
          constructKind: "PipingNetworkSegment",
          ontologyClassIri: ONTOCAPE.MaterialStream,
          bfoIofSuperClassIri: BFO.MaterialEntity,
        },
        { constructKind: "Nozzle", ontologyClassIri: IOF.Port, bfoIofSuperClassIri: BFO.Site },
      ],
      bridgingAxiomClasses: [ONTOCAPE.ProcessUnit, ONTOCAPE.MaterialStream, IOF.Port],
      canonicalUnitsSystem: "SI-piping",
    },
    {
      langId: "s88",
      domainFocus: "ISA-88 Batch Control Recipes & Biomanufacturing Execution",
      primaryOntologyIris: [ONTOCAPE.BatchRecipeStep, ONTOCAPE.UnitOperation, ONTOCAPE.Bioreactor],
      constructMappings: [
        { constructKind: "UnitProcedure", ontologyClassIri: ONTOCAPE.UnitOperation, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "Operation", ontologyClassIri: ONTOCAPE.BatchRecipeStep, bfoIofSuperClassIri: BFO.Process },
        { constructKind: "Unit", ontologyClassIri: ONTOCAPE.Bioreactor, bfoIofSuperClassIri: IOF.Component },
        {
          constructKind: "ProcessCell",
          ontologyClassIri: IOF.EngineeredSystem,
          bfoIofSuperClassIri: BFO.MaterialEntity,
        },
      ],
      bridgingAxiomClasses: [ONTOCAPE.BatchRecipeStep, ONTOCAPE.Bioreactor, IOF.EngineeredSystem],
      canonicalUnitsSystem: "SI-batch",
    },
  ];
}
