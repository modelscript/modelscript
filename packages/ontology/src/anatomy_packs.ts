// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Full-Body Human Anatomy & Physiology Domain Packs.
 *
 * Provides curated BFO 2020-aligned OWL 2 axioms, SHACL validation shapes,
 * canonical FMA/Uberon full-body catalog entries across all 11 organ systems,
 * QUDT physiological/biomechanical quantity kinds, and polyglot bridge mappings
 * across `opensim`, `febio`, `cellml`, `nifti`, `dicom-rt`, `modelica`,
 * `pharmml`, `bondgraph`, `nmodl`, and `physicell`.
 */

import { BFO } from "./bfo_vocabulary.js";
import type { OWL2Axiom, SHACLNodeShape } from "./owl2-types.js";

export const FMA = {
  // Top-level structural & process classes
  AnatomicalEntity: "fma:AnatomicalEntity",
  OrganSystem: "fma:OrganSystem",
  Organ: "fma:Organ",
  Bone: "fma:Bone",
  SkeletalMuscle: "fma:SkeletalMuscle",
  BloodVessel: "fma:BloodVessel",
  Artery: "fma:Artery",
  Vein: "fma:Vein",
  Nerve: "fma:Nerve",
  Tissue: "fma:Tissue",
  BodyCavity: "fma:BodyCavity",
  AnatomicalJoint: "fma:AnatomicalJoint",
  PhysiologicalProcess: "fma:PhysiologicalProcess",

  // 11 Human Organ Systems
  IntegumentarySystem: "fma:IntegumentarySystem",
  SkeletalSystem: "fma:SkeletalSystem",
  MuscularSystem: "fma:MuscularSystem",
  CardiovascularSystem: "fma:CardiovascularSystem",
  RespiratorySystem: "fma:RespiratorySystem",
  NervousSystem: "fma:NervousSystem",
  DigestiveSystem: "fma:DigestiveSystem",
  UrinarySystem: "fma:UrinarySystem",
  EndocrineSystem: "fma:EndocrineSystem",
  LymphaticSystem: "fma:LymphaticSystem",
  ReproductiveSystem: "fma:ReproductiveSystem",

  // Object Properties
  part_of: "fma:partOf",
  regional_part_of: "fma:regionalPartOf",
  constitutional_part_of: "fma:constitutionalPartOf",
  arterial_supply: "fma:arterialSupply",
  venous_drainage: "fma:venousDrainage",
  nerve_supply: "fma:nerveSupply",
  attaches_to: "fma:attachesTo",
  articulates_with: "fma:articulatesWith",
  bounds_cavity: "fma:boundsCavity",
  participates_in: "fma:participatesIn",

  // Data Properties
  fma_id: "fma:fmaId",
  uberon_id: "fma:uberonId",
  laterality: "fma:laterality",
  mass_kg: "fma:massKg",
  volume_ml: "fma:volumeMl",
  blood_flow_ml_min: "fma:bloodFlowMlMin",
  mesh_asset_uri: "fma:meshAssetUri",
} as const;

export const UBERON = {
  MulticellularOrganism: "uberon:MulticellularOrganism",
  AnatomicalSystem: "uberon:AnatomicalSystem",
  Organ: "uberon:Organ",
  Tissue: "uberon:Tissue",
  Vasculature: "uberon:Vasculature",
  Skeleton: "uberon:Skeleton",
  Musculature: "uberon:Musculature",
  NervousSystem: "uberon:NervousSystem",
} as const;

export const QUDT_PHYSIOLOGY = {
  BloodPressure: "qudt:BloodPressure",
  CardiacOutput: "qudt:CardiacOutput",
  HeartRate: "qudt:HeartRate",
  VascularResistance: "qudt:VascularResistance",
  VascularCompliance: "qudt:VascularCompliance",
  TidalVolume: "qudt:TidalVolume",
  OxygenSaturation: "qudt:OxygenSaturation",
  MetabolicRate: "qudt:MetabolicRate",
  CoreTemperature: "qudt:CoreTemperature",
  MuscleForce: "qudt:MuscleForce",
  JointTorque: "qudt:JointTorque",
  TissueStress: "qudt:TissueStress",
  TissueStrain: "qudt:TissueStrain",
  AbsorbedDoseGy: "qudt:AbsorbedDoseGy",
  DrugConcentration: "qudt:DrugConcentration",
} as const;

export type AnatomicalSystemId =
  | "integumentary"
  | "skeletal"
  | "muscular"
  | "cardiovascular"
  | "respiratory"
  | "nervous"
  | "digestive"
  | "urinary"
  | "endocrine"
  | "lymphatic"
  | "reproductive";

export type AnatomicalLaterality = "left" | "right" | "midline" | "bilateral";

export interface AnatomyStructureEntry {
  readonly fmaId: string;
  readonly uberonId: string;
  readonly name: string;
  readonly systemId: AnatomicalSystemId;
  readonly laterality: AnatomicalLaterality;
  readonly ontologyClassIri: string;
  /** Canonical center position in meters in RAS anatomical frame (origin at pelvis center). */
  readonly centerRasM: readonly [number, number, number];
  readonly massKg?: number | undefined;
  readonly bloodFlowMlMin?: number | undefined;
  readonly meshHint?: string | undefined;
}

/**
 * Curated canonical full-body human anatomy catalog spanning all 11 organ systems.
 * Coordinates are expressed in meters in the RAS anatomical frame (+X Right, +Y Anterior,
 * +Z Superior) with origin at the pelvis center for an ~1.75 m reference adult.
 */
export const HUMAN_ANATOMY_CATALOG: readonly AnatomyStructureEntry[] = [
  // 1. Integumentary
  {
    fmaId: "FMA:7163",
    uberonId: "UBERON:0002097",
    name: "Skin",
    systemId: "integumentary",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.0, 0.15],
    massKg: 3.6,
    bloodFlowMlMin: 350,
    meshHint: "skin_envelope",
  },
  {
    fmaId: "FMA:64784",
    uberonId: "UBERON:0002072",
    name: "Subcutaneous tissue",
    systemId: "integumentary",
    laterality: "midline",
    ontologyClassIri: FMA.Tissue,
    centerRasM: [0.0, 0.0, 0.14],
    massKg: 10.5,
    bloodFlowMlMin: 250,
    meshHint: "subcutaneous_adipose",
  },

  // 2. Skeletal
  {
    fmaId: "FMA:46565",
    uberonId: "UBERON:0003129",
    name: "Skull",
    systemId: "skeletal",
    laterality: "midline",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.0, 0.01, 0.78],
    massKg: 1.25,
    meshHint: "cranium_mandible",
  },
  {
    fmaId: "FMA:13478",
    uberonId: "UBERON:0001130",
    name: "Vertebral column",
    systemId: "skeletal",
    laterality: "midline",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.0, -0.06, 0.34],
    massKg: 1.8,
    meshHint: "spine_vertebrae",
  },
  {
    fmaId: "FMA:7480",
    uberonId: "UBERON:0001443",
    name: "Rib cage",
    systemId: "skeletal",
    laterality: "bilateral",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.0, 0.01, 0.41],
    massKg: 1.4,
    meshHint: "thoracic_rib_cage",
  },
  {
    fmaId: "FMA:9578",
    uberonId: "UBERON:0002355",
    name: "Pelvis",
    systemId: "skeletal",
    laterality: "midline",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.0, 0.0, 0.0],
    massKg: 1.35,
    meshHint: "pelvic_girdle",
  },
  {
    fmaId: "FMA:13303",
    uberonId: "UBERON:0000976",
    name: "Humerus",
    systemId: "skeletal",
    laterality: "bilateral",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.21, -0.01, 0.38],
    massKg: 0.42,
    meshHint: "humerus",
  },
  {
    fmaId: "FMA:24474",
    uberonId: "UBERON:0000981",
    name: "Femur",
    systemId: "skeletal",
    laterality: "bilateral",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.1, 0.0, -0.22],
    massKg: 0.85,
    meshHint: "femur",
  },
  {
    fmaId: "FMA:24476",
    uberonId: "UBERON:0000979",
    name: "Tibia",
    systemId: "skeletal",
    laterality: "bilateral",
    ontologyClassIri: FMA.Bone,
    centerRasM: [0.1, 0.0, -0.62],
    massKg: 0.55,
    meshHint: "tibia",
  },

  // 3. Muscular
  {
    fmaId: "FMA:13295",
    uberonId: "UBERON:0001103",
    name: "Diaphragm",
    systemId: "muscular",
    laterality: "midline",
    ontologyClassIri: FMA.SkeletalMuscle,
    centerRasM: [0.0, 0.01, 0.29],
    massKg: 0.28,
    bloodFlowMlMin: 120,
    meshHint: "thoracic_diaphragm",
  },
  {
    fmaId: "FMA:9626",
    uberonId: "UBERON:0001382",
    name: "Deltoid",
    systemId: "muscular",
    laterality: "bilateral",
    ontologyClassIri: FMA.SkeletalMuscle,
    centerRasM: [0.22, 0.0, 0.52],
    massKg: 0.38,
    meshHint: "deltoid_muscle",
  },
  {
    fmaId: "FMA:37670",
    uberonId: "UBERON:0001507",
    name: "Biceps brachii",
    systemId: "muscular",
    laterality: "bilateral",
    ontologyClassIri: FMA.SkeletalMuscle,
    centerRasM: [0.21, 0.03, 0.39],
    massKg: 0.31,
    meshHint: "biceps_brachii",
  },
  {
    fmaId: "FMA:22428",
    uberonId: "UBERON:0001377",
    name: "Quadriceps femoris",
    systemId: "muscular",
    laterality: "bilateral",
    ontologyClassIri: FMA.SkeletalMuscle,
    centerRasM: [0.1, 0.04, -0.2],
    massKg: 1.9,
    bloodFlowMlMin: 380,
    meshHint: "quadriceps_femoris",
  },
  {
    fmaId: "FMA:43875",
    uberonId: "UBERON:0001374",
    name: "Hamstring muscle group",
    systemId: "muscular",
    laterality: "bilateral",
    ontologyClassIri: FMA.SkeletalMuscle,
    centerRasM: [0.1, -0.04, -0.22],
    massKg: 1.25,
    meshHint: "hamstrings",
  },
  {
    fmaId: "FMA:22541",
    uberonId: "UBERON:0001388",
    name: "Gastrocnemius",
    systemId: "muscular",
    laterality: "bilateral",
    ontologyClassIri: FMA.SkeletalMuscle,
    centerRasM: [0.1, -0.04, -0.56],
    massKg: 0.68,
    meshHint: "gastrocnemius",
  },

  // 4. Cardiovascular
  {
    fmaId: "FMA:7088",
    uberonId: "UBERON:0000948",
    name: "Heart",
    systemId: "cardiovascular",
    laterality: "left",
    ontologyClassIri: FMA.Organ,
    centerRasM: [-0.03, 0.04, 0.4],
    massKg: 0.33,
    bloodFlowMlMin: 250,
    meshHint: "heart_myocardium",
  },
  {
    fmaId: "FMA:3734",
    uberonId: "UBERON:0000947",
    name: "Aorta",
    systemId: "cardiovascular",
    laterality: "midline",
    ontologyClassIri: FMA.Artery,
    centerRasM: [-0.01, 0.0, 0.32],
    massKg: 0.09,
    bloodFlowMlMin: 5200,
    meshHint: "thoracic_abdominal_aorta",
  },
  {
    fmaId: "FMA:10951",
    uberonId: "UBERON:0001514",
    name: "Superior vena cava",
    systemId: "cardiovascular",
    laterality: "right",
    ontologyClassIri: FMA.Vein,
    centerRasM: [0.03, 0.02, 0.47],
    massKg: 0.03,
    bloodFlowMlMin: 1800,
    meshHint: "superior_vena_cava",
  },
  {
    fmaId: "FMA:10952",
    uberonId: "UBERON:0001072",
    name: "Inferior vena cava",
    systemId: "cardiovascular",
    laterality: "right",
    ontologyClassIri: FMA.Vein,
    centerRasM: [0.02, -0.01, 0.18],
    massKg: 0.05,
    bloodFlowMlMin: 3400,
    meshHint: "inferior_vena_cava",
  },
  {
    fmaId: "FMA:66326",
    uberonId: "UBERON:0002012",
    name: "Pulmonary artery",
    systemId: "cardiovascular",
    laterality: "midline",
    ontologyClassIri: FMA.Artery,
    centerRasM: [-0.01, 0.03, 0.44],
    massKg: 0.04,
    bloodFlowMlMin: 5200,
    meshHint: "pulmonary_trunk",
  },

  // 5. Respiratory
  {
    fmaId: "FMA:7394",
    uberonId: "UBERON:0003126",
    name: "Trachea",
    systemId: "respiratory",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.02, 0.56],
    massKg: 0.04,
    meshHint: "trachea_bronchi",
  },
  {
    fmaId: "FMA:7195",
    uberonId: "UBERON:0002048",
    name: "Lung",
    systemId: "respiratory",
    laterality: "bilateral",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.01, 0.43],
    massKg: 1.1,
    bloodFlowMlMin: 5200,
    meshHint: "lungs_bilateral",
  },
  {
    fmaId: "FMA:55097",
    uberonId: "UBERON:0001737",
    name: "Larynx",
    systemId: "respiratory",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.03, 0.64],
    massKg: 0.05,
    meshHint: "larynx",
  },

  // 6. Nervous
  {
    fmaId: "FMA:50801",
    uberonId: "UBERON:0000955",
    name: "Brain",
    systemId: "nervous",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.0, 0.8],
    massKg: 1.4,
    bloodFlowMlMin: 750,
    meshHint: "encephalon_brain",
  },
  {
    fmaId: "FMA:7647",
    uberonId: "UBERON:0002240",
    name: "Spinal cord",
    systemId: "nervous",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, -0.05, 0.39],
    massKg: 0.035,
    bloodFlowMlMin: 25,
    meshHint: "spinal_cord",
  },
  {
    fmaId: "FMA:5731",
    uberonId: "UBERON:0001759",
    name: "Vagus nerve",
    systemId: "nervous",
    laterality: "bilateral",
    ontologyClassIri: FMA.Nerve,
    centerRasM: [0.02, 0.01, 0.54],
    massKg: 0.01,
    meshHint: "vagus_nerve",
  },
  {
    fmaId: "FMA:19034",
    uberonId: "UBERON:0001322",
    name: "Sciatic nerve",
    systemId: "nervous",
    laterality: "bilateral",
    ontologyClassIri: FMA.Nerve,
    centerRasM: [0.09, -0.04, -0.15],
    massKg: 0.04,
    meshHint: "sciatic_nerve",
  },

  // 7. Digestive
  {
    fmaId: "FMA:7131",
    uberonId: "UBERON:0001043",
    name: "Esophagus",
    systemId: "digestive",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, -0.02, 0.44],
    massKg: 0.08,
    meshHint: "esophagus",
  },
  {
    fmaId: "FMA:7148",
    uberonId: "UBERON:0000945",
    name: "Stomach",
    systemId: "digestive",
    laterality: "left",
    ontologyClassIri: FMA.Organ,
    centerRasM: [-0.05, 0.03, 0.24],
    massKg: 0.16,
    bloodFlowMlMin: 350,
    meshHint: "stomach",
  },
  {
    fmaId: "FMA:7197",
    uberonId: "UBERON:0002107",
    name: "Liver",
    systemId: "digestive",
    laterality: "right",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.06, 0.03, 0.26],
    massKg: 1.55,
    bloodFlowMlMin: 1450,
    meshHint: "liver",
  },
  {
    fmaId: "FMA:7200",
    uberonId: "UBERON:0002108",
    name: "Small intestine",
    systemId: "digestive",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.03, 0.11],
    massKg: 0.65,
    bloodFlowMlMin: 700,
    meshHint: "small_intestine",
  },
  {
    fmaId: "FMA:7201",
    uberonId: "UBERON:0000059",
    name: "Large intestine",
    systemId: "digestive",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.02, 0.12],
    massKg: 0.37,
    bloodFlowMlMin: 300,
    meshHint: "colon_large_intestine",
  },

  // 8. Urinary
  {
    fmaId: "FMA:7203",
    uberonId: "UBERON:0002113",
    name: "Kidney",
    systemId: "urinary",
    laterality: "bilateral",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.06, -0.04, 0.21],
    massKg: 0.3,
    bloodFlowMlMin: 1100,
    meshHint: "kidneys_bilateral",
  },
  {
    fmaId: "FMA:15900",
    uberonId: "UBERON:0001255",
    name: "Urinary bladder",
    systemId: "urinary",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.05, -0.02],
    massKg: 0.05,
    meshHint: "urinary_bladder",
  },

  // 9. Endocrine
  {
    fmaId: "FMA:9603",
    uberonId: "UBERON:0002046",
    name: "Thyroid gland",
    systemId: "endocrine",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.03, 0.62],
    massKg: 0.025,
    bloodFlowMlMin: 50,
    meshHint: "thyroid_gland",
  },
  {
    fmaId: "FMA:7198",
    uberonId: "UBERON:0001264",
    name: "Pancreas",
    systemId: "endocrine",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [-0.01, 0.0, 0.22],
    massKg: 0.09,
    bloodFlowMlMin: 110,
    meshHint: "pancreas",
  },
  {
    fmaId: "FMA:9604",
    uberonId: "UBERON:0002369",
    name: "Adrenal gland",
    systemId: "endocrine",
    laterality: "bilateral",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.05, -0.03, 0.25],
    massKg: 0.01,
    bloodFlowMlMin: 20,
    meshHint: "adrenal_glands",
  },

  // 10. Lymphatic
  {
    fmaId: "FMA:7196",
    uberonId: "UBERON:0002106",
    name: "Spleen",
    systemId: "lymphatic",
    laterality: "left",
    ontologyClassIri: FMA.Organ,
    centerRasM: [-0.09, -0.02, 0.26],
    massKg: 0.15,
    bloodFlowMlMin: 220,
    meshHint: "spleen",
  },
  {
    fmaId: "FMA:9607",
    uberonId: "UBERON:0002370",
    name: "Thymus",
    systemId: "lymphatic",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.04, 0.48],
    massKg: 0.025,
    meshHint: "thymus",
  },

  // 11. Reproductive
  {
    fmaId: "FMA:17558",
    uberonId: "UBERON:0000995",
    name: "Uterus",
    systemId: "reproductive",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.02, -0.02],
    massKg: 0.06,
    meshHint: "uterus",
  },
  {
    fmaId: "FMA:9600",
    uberonId: "UBERON:0002367",
    name: "Prostate",
    systemId: "reproductive",
    laterality: "midline",
    ontologyClassIri: FMA.Organ,
    centerRasM: [0.0, 0.03, -0.05],
    massKg: 0.02,
    meshHint: "prostate",
  },
];

const FMA_INDEX = new Map<string, AnatomyStructureEntry>(
  HUMAN_ANATOMY_CATALOG.map((entry) => [entry.fmaId.toUpperCase(), entry]),
);

/** Look up a curated human anatomical structure by canonical FMA identifier (e.g. `"FMA:7088"`). */
export function findAnatomyByFmaId(fmaId: string): AnatomyStructureEntry | undefined {
  const normalized = fmaId.trim().toUpperCase();
  const withColon = normalized.startsWith("FMA:") ? normalized : normalized.replace(/^FMA(\d+)$/, "FMA:$1");
  return FMA_INDEX.get(withColon);
}

/** Return all curated anatomical structures belonging to a given human organ system. */
export function getAnatomyBySystem(systemId: AnatomicalSystemId): readonly AnatomyStructureEntry[] {
  return HUMAN_ANATOMY_CATALOG.filter((entry) => entry.systemId === systemId);
}

/** Search curated human anatomical structures by case-insensitive substring on name, FMA ID, or Uberon ID. */
export function findAnatomyByName(query: string): readonly AnatomyStructureEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return HUMAN_ANATOMY_CATALOG.filter(
    (entry) =>
      entry.name.toLowerCase().includes(needle) ||
      entry.fmaId.toLowerCase().includes(needle) ||
      entry.uberonId.toLowerCase().includes(needle),
  );
}

export type AnatomyLanguageId =
  "opensim" | "febio" | "cellml" | "nifti" | "dicom-rt" | "modelica" | "pharmml" | "bondgraph" | "nmodl" | "physicell";

export interface AnatomyConstructMapping {
  readonly constructKind: string;
  readonly ontologyClassIri: string;
  readonly bfoSuperClassIri: string;
  readonly notes?: string | undefined;
}

export interface AnatomyPolyglotBridgeMapping {
  readonly langId: AnatomyLanguageId;
  readonly domainFocus: string;
  readonly primaryOntologyIris: readonly string[];
  readonly constructMappings: readonly AnatomyConstructMapping[];
  readonly bridgingAxiomClasses: readonly string[];
  readonly coordinateFrame: string;
}

const ORGAN_SYSTEM_CLASSES = [
  FMA.IntegumentarySystem,
  FMA.SkeletalSystem,
  FMA.MuscularSystem,
  FMA.CardiovascularSystem,
  FMA.RespiratorySystem,
  FMA.NervousSystem,
  FMA.DigestiveSystem,
  FMA.UrinarySystem,
  FMA.EndocrineSystem,
  FMA.LymphaticSystem,
  FMA.ReproductiveSystem,
] as const;

/**
 * Returns BFO 2020-aligned OWL 2 axioms and SHACL validation shapes for full-body
 * human anatomy (FMA, Uberon) and physiological/biomechanical QUDT quantity kinds.
 */
export function getAnatomyOntologyPack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const qudtKinds = Object.values(QUDT_PHYSIOLOGY);

  const axioms: OWL2Axiom[] = [
    // 1. Top-level FMA Material Entities, Sites, and Physiological Processes
    { type: "ClassDeclaration", iri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.OrganSystem, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.Organ, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.Bone, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.SkeletalMuscle, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.BloodVessel, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.Artery, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.Vein, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.Nerve, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.Tissue, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.BodyCavity, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.AnatomicalJoint, sourceLang: "fma" },
    { type: "ClassDeclaration", iri: FMA.PhysiologicalProcess, sourceLang: "fma" },

    { type: "SubClassOf", subClassIri: FMA.AnatomicalEntity, superClassIri: BFO.MaterialEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.OrganSystem, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.Organ, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.Bone, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.SkeletalMuscle, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.BloodVessel, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.Artery, superClassIri: FMA.BloodVessel, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.Vein, superClassIri: FMA.BloodVessel, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.Nerve, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.Tissue, superClassIri: FMA.AnatomicalEntity, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.BodyCavity, superClassIri: BFO.Site, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.AnatomicalJoint, superClassIri: BFO.Site, sourceLang: "fma" },
    { type: "SubClassOf", subClassIri: FMA.PhysiologicalProcess, superClassIri: BFO.Process, sourceLang: "fma" },

    // 2. All 11 Human Organ Systems (mutually disjoint subclasses of FMA.OrganSystem)
    ...ORGAN_SYSTEM_CLASSES.flatMap((iri): OWL2Axiom[] => [
      { type: "ClassDeclaration", iri, sourceLang: "fma" },
      { type: "SubClassOf", subClassIri: iri, superClassIri: FMA.OrganSystem, sourceLang: "fma" },
    ]),
    {
      type: "DisjointClasses",
      classIris: [...ORGAN_SYSTEM_CLASSES],
      sourceLang: "fma",
    },

    // 3. Structural & Vascular Disjointness
    {
      type: "DisjointClasses",
      classIris: [
        FMA.OrganSystem,
        FMA.Organ,
        FMA.Bone,
        FMA.SkeletalMuscle,
        FMA.BloodVessel,
        FMA.Nerve,
        FMA.Tissue,
        FMA.BodyCavity,
        FMA.AnatomicalJoint,
        FMA.PhysiologicalProcess,
      ],
      sourceLang: "fma",
    },
    {
      type: "DisjointClasses",
      classIris: [FMA.Artery, FMA.Vein],
      sourceLang: "fma",
    },

    // 4. Uberon Cross-Species Alignment Classes
    { type: "ClassDeclaration", iri: UBERON.MulticellularOrganism, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.AnatomicalSystem, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.Organ, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.Tissue, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.Vasculature, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.Skeleton, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.Musculature, sourceLang: "uberon" },
    { type: "ClassDeclaration", iri: UBERON.NervousSystem, sourceLang: "uberon" },
    {
      type: "SubClassOf",
      subClassIri: UBERON.MulticellularOrganism,
      superClassIri: BFO.MaterialEntity,
      sourceLang: "uberon",
    },
    { type: "SubClassOf", subClassIri: UBERON.AnatomicalSystem, superClassIri: FMA.OrganSystem, sourceLang: "uberon" },
    { type: "SubClassOf", subClassIri: UBERON.Organ, superClassIri: FMA.Organ, sourceLang: "uberon" },
    { type: "SubClassOf", subClassIri: UBERON.Tissue, superClassIri: FMA.Tissue, sourceLang: "uberon" },
    {
      type: "SubClassOf",
      subClassIri: UBERON.Vasculature,
      superClassIri: FMA.CardiovascularSystem,
      sourceLang: "uberon",
    },
    { type: "SubClassOf", subClassIri: UBERON.Skeleton, superClassIri: FMA.SkeletalSystem, sourceLang: "uberon" },
    { type: "SubClassOf", subClassIri: UBERON.Musculature, superClassIri: FMA.MuscularSystem, sourceLang: "uberon" },
    { type: "SubClassOf", subClassIri: UBERON.NervousSystem, superClassIri: FMA.NervousSystem, sourceLang: "uberon" },

    // 5. Physiological & Biomechanical QUDT Quantity Kinds (BFO.Quality, mutually disjoint)
    ...qudtKinds.flatMap((iri): OWL2Axiom[] => [
      { type: "ClassDeclaration", iri, sourceLang: "qudt-physiology" },
      { type: "SubClassOf", subClassIri: iri, superClassIri: BFO.Quality, sourceLang: "qudt-physiology" },
    ]),
    {
      type: "DisjointClasses",
      classIris: qudtKinds,
      sourceLang: "qudt-physiology",
    },

    // 6. Object & Data Properties
    { type: "ObjectPropertyDeclaration", iri: FMA.part_of, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.regional_part_of, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.constitutional_part_of, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.arterial_supply, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.venous_drainage, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.nerve_supply, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.attaches_to, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.articulates_with, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.bounds_cavity, sourceLang: "fma" },
    { type: "ObjectPropertyDeclaration", iri: FMA.participates_in, sourceLang: "fma" },

    { type: "DataPropertyDeclaration", iri: FMA.fma_id, sourceLang: "fma" },
    { type: "DataPropertyDeclaration", iri: FMA.uberon_id, sourceLang: "fma" },
    { type: "DataPropertyDeclaration", iri: FMA.laterality, sourceLang: "fma" },
    { type: "DataPropertyDeclaration", iri: FMA.mass_kg, sourceLang: "fma" },
    { type: "DataPropertyDeclaration", iri: FMA.volume_ml, sourceLang: "fma" },
    { type: "DataPropertyDeclaration", iri: FMA.blood_flow_ml_min, sourceLang: "fma" },
    { type: "DataPropertyDeclaration", iri: FMA.mesh_asset_uri, sourceLang: "fma" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: FMA.Organ,
      propertyShapes: [
        { path: FMA.fma_id, minCount: 1, pattern: "^FMA:[0-9]+$" },
        { path: FMA.part_of, minCount: 1 },
      ],
    },
    {
      targetClass: FMA.SkeletalMuscle,
      propertyShapes: [
        { path: FMA.fma_id, minCount: 1, pattern: "^FMA:[0-9]+$" },
        { path: FMA.attaches_to, minCount: 2 },
      ],
    },
    {
      targetClass: FMA.PhysiologicalProcess,
      propertyShapes: [{ path: FMA.participates_in, minCount: 1 }],
    },
  ];

  return { axioms, shaclShapes };
}

/**
 * Returns canonical semantic alignment metadata across all ModelScript languages
 * that participate in whole-body anatomical, biomechanical, imaging, and physiological modeling.
 */
export function getAnatomyPolyglotBridgeMappings(): readonly AnatomyPolyglotBridgeMapping[] {
  return [
    {
      langId: "opensim",
      domainFocus: "Whole-Body Musculoskeletal Rigid-Body & Hill Muscle Dynamics",
      primaryOntologyIris: [FMA.Bone, FMA.SkeletalMuscle, FMA.AnatomicalJoint, QUDT_PHYSIOLOGY.MuscleForce],
      constructMappings: [
        { constructKind: "Body", ontologyClassIri: FMA.Bone, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "Joint", ontologyClassIri: FMA.AnatomicalJoint, bfoSuperClassIri: BFO.Site },
        { constructKind: "Muscle", ontologyClassIri: FMA.SkeletalMuscle, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "Marker", ontologyClassIri: FMA.AnatomicalEntity, bfoSuperClassIri: BFO.MaterialEntity },
      ],
      bridgingAxiomClasses: [FMA.Bone, FMA.SkeletalMuscle, FMA.AnatomicalJoint],
      coordinateFrame: "isb_opensim",
    },
    {
      langId: "febio",
      domainFocus: "Soft-Tissue Hyperelastic, Biphasic & Cardiac Finite Element Biomechanics",
      primaryOntologyIris: [FMA.Tissue, FMA.Organ, QUDT_PHYSIOLOGY.TissueStress, QUDT_PHYSIOLOGY.TissueStrain],
      constructMappings: [
        { constructKind: "Material", ontologyClassIri: FMA.Tissue, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "MeshPart", ontologyClassIri: FMA.Organ, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "BoundaryCondition", ontologyClassIri: FMA.BodyCavity, bfoSuperClassIri: BFO.Site },
        { constructKind: "Step", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.Tissue, FMA.Organ, FMA.PhysiologicalProcess],
      coordinateFrame: "ras",
    },
    {
      langId: "cellml",
      domainFocus: "Electrophysiology, Hemodynamic & Organ-Compartment ODE/DAE Models",
      primaryOntologyIris: [FMA.PhysiologicalProcess, FMA.Organ, QUDT_PHYSIOLOGY.BloodPressure],
      constructMappings: [
        { constructKind: "component", ontologyClassIri: FMA.Organ, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "variable", ontologyClassIri: QUDT_PHYSIOLOGY.BloodPressure, bfoSuperClassIri: BFO.Quality },
        { constructKind: "math", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.Organ, FMA.PhysiologicalProcess],
      coordinateFrame: "non-spatial",
    },
    {
      langId: "nifti",
      domainFocus: "Volumetric MRI/CT Medical Imaging & Segmented Organ Isosurfaces",
      primaryOntologyIris: [FMA.Organ, FMA.Bone, FMA.BodyCavity],
      constructMappings: [
        { constructKind: "VolumeHeader", ontologyClassIri: FMA.BodyCavity, bfoSuperClassIri: BFO.Site },
        { constructKind: "SegmentationLabel", ontologyClassIri: FMA.Organ, bfoSuperClassIri: BFO.MaterialEntity },
      ],
      bridgingAxiomClasses: [FMA.Organ, FMA.BodyCavity],
      coordinateFrame: "ras",
    },
    {
      langId: "dicom-rt",
      domainFocus: "Radiation Oncology Structure Sets (RTSTRUCT) & Organ-at-Risk Dosimetry",
      primaryOntologyIris: [FMA.Organ, FMA.BodyCavity, QUDT_PHYSIOLOGY.AbsorbedDoseGy],
      constructMappings: [
        { constructKind: "ROIContour", ontologyClassIri: FMA.Organ, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "DoseGrid", ontologyClassIri: QUDT_PHYSIOLOGY.AbsorbedDoseGy, bfoSuperClassIri: BFO.Quality },
        { constructKind: "Beam", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.Organ, QUDT_PHYSIOLOGY.AbsorbedDoseGy],
      coordinateFrame: "lps",
    },
    {
      langId: "modelica",
      domainFocus: "Multi-Domain Acausal Whole-Body Physiology & Organ Coupling",
      primaryOntologyIris: [
        FMA.CardiovascularSystem,
        FMA.RespiratorySystem,
        FMA.PhysiologicalProcess,
        QUDT_PHYSIOLOGY.CardiacOutput,
      ],
      constructMappings: [
        { constructKind: "model", ontologyClassIri: FMA.OrganSystem, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "connector", ontologyClassIri: FMA.BloodVessel, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "equation", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.OrganSystem, FMA.BloodVessel, FMA.PhysiologicalProcess],
      coordinateFrame: "threejs",
    },
    {
      langId: "pharmml",
      domainFocus: "Whole-Body PBPK Pharmacokinetics & Organ Clearance",
      primaryOntologyIris: [FMA.Organ, FMA.BloodVessel, QUDT_PHYSIOLOGY.DrugConcentration],
      constructMappings: [
        { constructKind: "Compartment", ontologyClassIri: FMA.Organ, bfoSuperClassIri: BFO.MaterialEntity },
        {
          constructKind: "Parameter",
          ontologyClassIri: QUDT_PHYSIOLOGY.DrugConcentration,
          bfoSuperClassIri: BFO.Quality,
        },
        { constructKind: "Process", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.Organ, QUDT_PHYSIOLOGY.DrugConcentration],
      coordinateFrame: "non-spatial",
    },
    {
      langId: "bondgraph",
      domainFocus: "Energy-Conserving Vascular Windkessel & Cardio-Respiratory Power Flow",
      primaryOntologyIris: [
        FMA.CardiovascularSystem,
        QUDT_PHYSIOLOGY.VascularResistance,
        QUDT_PHYSIOLOGY.VascularCompliance,
      ],
      constructMappings: [
        { constructKind: "C_element", ontologyClassIri: FMA.BloodVessel, bfoSuperClassIri: BFO.MaterialEntity },
        {
          constructKind: "R_element",
          ontologyClassIri: QUDT_PHYSIOLOGY.VascularResistance,
          bfoSuperClassIri: BFO.Quality,
        },
        { constructKind: "Junction", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.CardiovascularSystem, FMA.BloodVessel],
      coordinateFrame: "non-spatial",
    },
    {
      langId: "nmodl",
      domainFocus: "Ion Channel & Neural Conduction Biophysics",
      primaryOntologyIris: [FMA.Nerve, FMA.PhysiologicalProcess],
      constructMappings: [
        { constructKind: "NEURON", ontologyClassIri: FMA.Nerve, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "BREAKPOINT", ontologyClassIri: FMA.PhysiologicalProcess, bfoSuperClassIri: BFO.Process },
      ],
      bridgingAxiomClasses: [FMA.Nerve, FMA.PhysiologicalProcess],
      coordinateFrame: "non-spatial",
    },
    {
      langId: "physicell",
      domainFocus: "Multicellular Tissue Microenvironment & Tumor-Organoid Simulation",
      primaryOntologyIris: [FMA.Tissue, FMA.PhysiologicalProcess],
      constructMappings: [
        { constructKind: "cell_definition", ontologyClassIri: FMA.Tissue, bfoSuperClassIri: BFO.MaterialEntity },
        { constructKind: "microenvironment", ontologyClassIri: FMA.BodyCavity, bfoSuperClassIri: BFO.Site },
      ],
      bridgingAxiomClasses: [FMA.Tissue, FMA.BodyCavity],
      coordinateFrame: "ras",
    },
  ];
}
