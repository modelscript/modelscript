// SPDX-License-Identifier: AGPL-3.0-or-later
// BFO 2020, IOF Core, & Manufacturing SHACL Suite (re-exported by std/knowledge/ontology-ext.ms).

// Extended Ontology, Manufacturing SHACL, Dense Integer SWRL, Policy Store,
// Cryptographic Semantic Attestation, Federated Dossier, Semantic History,
// Allen Interval Temporal Bridge, and Binary Warm-Start Snapshot Store.
// Ported from packages/ontology/src/{bfo_vocabulary,manufacturing_shacl,
//   swrl_int_engine,policy_store,semantic_attestation,federated_dossier,
//   semantic_history,temporal_bridge,warm_start_snapshot}.ts.

import { knAlloc, knLoadU8, knStoreU8, knLoadI32, knStoreI32, knLoadI64, knStoreI64, knLoadF64, knStoreF64, knCopy } from "./support";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "./support";
import {
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufPatch32,
  stdBufReset,
  stdBufSlice,
  stdBufStr,
  stdBufU32,
} from "./support";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "./support";
import { Octagon, octAddDiff, octAddLower, octAddUpper, octClose, octGet, octNew, octUpperBound } from "./verify-lite";
import {
  OntologyModel,
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddDomain,
  ontoAddFact,
  ontoAddRange,
  ontoAddSubClass,
  ontoAddSymmetric,
  ontoAddTransitive,
  ontoDynamicNew,
  ontoIntern,
  ontoIsSubtype,
} from "./ontology";
import { DatalogEngine, DlFact } from "./verify-lite";
import { TypeReasoner } from "./reasoner";
import { taxComputeIntervals } from "./taxonomy";
import {
  ShaclConstraint,
  ShaclDatatype,
  ShaclSeverity,
  ShaclValidator,
  ShapeId,
  TermId,
  ValidationReport,
} from "./shacl";
export * from "./ontology-ext-core";

// ============================================================================
// 1. BFO 2020 & IOF Core / Manufacturing Vocabulary (bfo_vocabulary.ts)
// ============================================================================

export enum BfoCategory {
  Entity = 0,
  Continuant = 1,
  Occurrent = 2,
  IndependentContinuant = 3,
  SpecificallyDependentContinuant = 4,
  GenericallyDependentContinuant = 5,
  MaterialEntity = 6,
  ImmaterialEntity = 7,
  Site = 8,
  SpatialRegion = 9,
  Quality = 10,
  RealizableEntity = 11,
  Role = 12,
  Disposition = 13,
  Function = 14,
  Process = 15,
  ProcessBoundary = 16,
  TemporalRegion = 17,
  SpatiotemporalRegion = 18,
}

export enum IofClass {
  MaterialArtifact = 0,
  EngineeredSystem = 1,
  Component = 2,
  Assembly = 3,
  SystemInterface = 4,
  Port = 5,
  Pin = 6,
  Flange = 7,
  Terminal = 8,
  DesignSpecification = 9,
  RequirementSpecification = 10,
  Capability = 11,
  ActuatorFunction = 12,
  SensorFunction = 13,
  PowerSupplyFunction = 14,
  TransportFunction = 15,
  ElectricalPort = 16,
  ThermalPort = 17,
  MechanicalRotationalPort = 18,
  MechanicalTranslationalPort = 19,
  HydraulicPort = 20,
  PneumaticPort = 21,
  SignalPort = 22,
  UnitManufacturingProcess = 23,
  SubtractiveProcess = 24,
  AdditiveProcess = 25,
  FormingProcess = 26,
  JoiningProcess = 27,
  HeatTreatmentProcess = 28,
  InspectionProcess = 29,
  ProcessPlan = 30,
  Workpiece = 31,
  RawMaterial = 32,
  ManufacturingResource = 33,
  MachineTool = 34,
  CuttingTool = 35,
  AdditiveSystem = 36,
  Furnace = 37,
  Fixture = 38,
  Consumable = 39,
  WasteStream = 40,
  CapabilityEnvelope = 41,
  QualitySpecification = 42,
}

export enum BfoRelation {
  HasParticipant = 0,
  ParticipatesIn = 1,
  HasPart = 2,
  PartOf = 3,
  BearerOf = 4,
  InheresIn = 5,
  SpecificallyDependsOn = 6,
  GenericallyDependsOn = 7,
  OccupiesTemporalRegion = 8,
  OccupiesSpatialRegion = 9,
  Realizes = 10,
  ConnectedTo = 11,
  Satisfies = 12,
  Verifies = 13,
  AllocatesTo = 14,
  PrescribedBy = 15,
  HasQuantityKind = 16,
  HasUnit = 17,
  TransformsInput = 18,
  ProducesOutput = 19,
  UsesResource = 20,
  UsesMaterial = 21,
  HasEnvelope = 22,
  HasStep = 23,
  VerifiedByQif = 24,
  ProvidesTrait = 25,
  RequiresTrait = 26,
  TaxonomyCode = 27,
  ToleranceMinMm = 28,
  RoughnessMinUm = 29,
  MaxPowerKw = 30,
  MaxTempK = 31,
  MaxSpindleRpm = 32,
}

export function bfoCategoryParent(cat: BfoCategory): BfoCategory {
  let parent: BfoCategory = BfoCategory.Entity;
  if (cat == BfoCategory.Entity) { parent = BfoCategory.Entity; } else if (cat == BfoCategory.Continuant) { parent = BfoCategory.Entity; } else if (cat == BfoCategory.Occurrent) { parent = BfoCategory.Entity; } else if (cat == BfoCategory.IndependentContinuant) { parent = BfoCategory.Continuant; } else if (cat == BfoCategory.SpecificallyDependentContinuant) { parent = BfoCategory.Continuant; } else if (cat == BfoCategory.GenericallyDependentContinuant) { parent = BfoCategory.Continuant; } else if (cat == BfoCategory.MaterialEntity) { parent = BfoCategory.IndependentContinuant; } else if (cat == BfoCategory.ImmaterialEntity) { parent = BfoCategory.IndependentContinuant; } else if (cat == BfoCategory.Site) { parent = BfoCategory.ImmaterialEntity; } else if (cat == BfoCategory.SpatialRegion) { parent = BfoCategory.ImmaterialEntity; } else if (cat == BfoCategory.Quality) { parent = BfoCategory.SpecificallyDependentContinuant; } else if (cat == BfoCategory.RealizableEntity) { parent = BfoCategory.SpecificallyDependentContinuant; } else if (cat == BfoCategory.Role) { parent = BfoCategory.RealizableEntity; } else if (cat == BfoCategory.Disposition) { parent = BfoCategory.RealizableEntity; } else if (cat == BfoCategory.Function) { parent = BfoCategory.RealizableEntity; } else if (cat == BfoCategory.Process) { parent = BfoCategory.Occurrent; } else if (cat == BfoCategory.ProcessBoundary) { parent = BfoCategory.Occurrent; } else if (cat == BfoCategory.TemporalRegion) { parent = BfoCategory.Occurrent; } else if (cat == BfoCategory.SpatiotemporalRegion) { parent = BfoCategory.Occurrent; }
  return parent;
}

export function bfoIsSubCategory(child: BfoCategory, ancestor: BfoCategory): bool {
  if (child == ancestor) return true;
  if (ancestor == BfoCategory.Entity) return true;
  let cur: BfoCategory = child;
  for (let step: i32 = 0; step < 6; step += 1) {
    if (cur == ancestor) return true;
    if (cur == BfoCategory.Entity) break;
    cur = bfoCategoryParent(cur);
  }
  return cur == ancestor;
}

export function bfoAreDisjointCategories(a: BfoCategory, b: BfoCategory): bool {
  if (a == b) return false;
  if (bfoIsSubCategory(a, b) || bfoIsSubCategory(b, a)) return false;
  return true;
}

function addPairwiseDisjoint(ontoPtr: usize, ids: i32*, count: i32): void {
  unsafe {
  for (let i: i32 = 0; i < count; i += 1) {
    for (let j: i32 = i + 1; j < count; j += 1) {
      ontoAddDisjoint(ontoPtr, ids[i], ids[j]);
    }
  }
  }
}

export class BfoVocabulary {
  onto: OntologyModel;
  bfoIds: i32*;
  iofIds: i32*;
  relIds: i32*;
  coreInstalled: bool;
  mfgInstalled: bool;

  static create(onto: OntologyModel): BfoVocabulary {
    unsafe {
    let model: OntologyModel = onto if (onto as usize) != 0 else (ontoDynamicNew() as OntologyModel);
    let v: BfoVocabulary = new BfoVocabulary();
    v.onto = model;
    v.bfoIds = knAlloc(19 * 4) as i32*;
    v.iofIds = knAlloc(43 * 4) as i32*;
    v.relIds = knAlloc(33 * 4) as i32*;
    v.coreInstalled = false;
    v.mfgInstalled = false;

    v.bfoIds[BfoCategory.Entity as i32] = internLit(model, "bfo:Entity" as u8*);
    v.bfoIds[BfoCategory.Continuant as i32] = internLit(model, "bfo:Continuant" as u8*);
    v.bfoIds[BfoCategory.Occurrent as i32] = internLit(model, "bfo:Occurrent" as u8*);
    v.bfoIds[BfoCategory.IndependentContinuant as i32] = internLit(model, "bfo:IndependentContinuant" as u8*);
    v.bfoIds[BfoCategory.SpecificallyDependentContinuant as i32] = internLit(model, "bfo:SpecificallyDependentContinuant" as u8*);
    v.bfoIds[BfoCategory.GenericallyDependentContinuant as i32] = internLit(model, "bfo:GenericallyDependentContinuant" as u8*);
    v.bfoIds[BfoCategory.MaterialEntity as i32] = internLit(model, "bfo:MaterialEntity" as u8*);
    v.bfoIds[BfoCategory.ImmaterialEntity as i32] = internLit(model, "bfo:ImmaterialEntity" as u8*);
    v.bfoIds[BfoCategory.Site as i32] = internLit(model, "bfo:Site" as u8*);
    v.bfoIds[BfoCategory.SpatialRegion as i32] = internLit(model, "bfo:SpatialRegion" as u8*);
    v.bfoIds[BfoCategory.Quality as i32] = internLit(model, "bfo:Quality" as u8*);
    v.bfoIds[BfoCategory.RealizableEntity as i32] = internLit(model, "bfo:RealizableEntity" as u8*);
    v.bfoIds[BfoCategory.Role as i32] = internLit(model, "bfo:Role" as u8*);
    v.bfoIds[BfoCategory.Disposition as i32] = internLit(model, "bfo:Disposition" as u8*);
    v.bfoIds[BfoCategory.Function as i32] = internLit(model, "bfo:Function" as u8*);
    v.bfoIds[BfoCategory.Process as i32] = internLit(model, "bfo:Process" as u8*);
    v.bfoIds[BfoCategory.ProcessBoundary as i32] = internLit(model, "bfo:ProcessBoundary" as u8*);
    v.bfoIds[BfoCategory.TemporalRegion as i32] = internLit(model, "bfo:TemporalRegion" as u8*);
    v.bfoIds[BfoCategory.SpatiotemporalRegion as i32] = internLit(model, "bfo:SpatiotemporalRegion" as u8*);

    v.iofIds[IofClass.MaterialArtifact as i32] = internLit(model, "iof:MaterialArtifact" as u8*);
    v.iofIds[IofClass.EngineeredSystem as i32] = internLit(model, "iof:EngineeredSystem" as u8*);
    v.iofIds[IofClass.Component as i32] = internLit(model, "iof:Component" as u8*);
    v.iofIds[IofClass.Assembly as i32] = internLit(model, "iof:Assembly" as u8*);
    v.iofIds[IofClass.SystemInterface as i32] = internLit(model, "iof:SystemInterface" as u8*);
    v.iofIds[IofClass.Port as i32] = internLit(model, "iof:Port" as u8*);
    v.iofIds[IofClass.Pin as i32] = internLit(model, "iof:Pin" as u8*);
    v.iofIds[IofClass.Flange as i32] = internLit(model, "iof:Flange" as u8*);
    v.iofIds[IofClass.Terminal as i32] = internLit(model, "iof:Terminal" as u8*);
    v.iofIds[IofClass.DesignSpecification as i32] = internLit(model, "iof:DesignSpecification" as u8*);
    v.iofIds[IofClass.RequirementSpecification as i32] = internLit(model, "iof:RequirementSpecification" as u8*);
    v.iofIds[IofClass.Capability as i32] = internLit(model, "iof:Capability" as u8*);
    v.iofIds[IofClass.ActuatorFunction as i32] = internLit(model, "iof:ActuatorFunction" as u8*);
    v.iofIds[IofClass.SensorFunction as i32] = internLit(model, "iof:SensorFunction" as u8*);
    v.iofIds[IofClass.PowerSupplyFunction as i32] = internLit(model, "iof:PowerSupplyFunction" as u8*);
    v.iofIds[IofClass.TransportFunction as i32] = internLit(model, "iof:TransportFunction" as u8*);
    v.iofIds[IofClass.ElectricalPort as i32] = internLit(model, "iof:ElectricalPort" as u8*);
    v.iofIds[IofClass.ThermalPort as i32] = internLit(model, "iof:ThermalPort" as u8*);
    v.iofIds[IofClass.MechanicalRotationalPort as i32] = internLit(model, "iof:MechanicalRotationalPort" as u8*);
    v.iofIds[IofClass.MechanicalTranslationalPort as i32] = internLit(model, "iof:MechanicalTranslationalPort" as u8*);
    v.iofIds[IofClass.HydraulicPort as i32] = internLit(model, "iof:HydraulicPort" as u8*);
    v.iofIds[IofClass.PneumaticPort as i32] = internLit(model, "iof:PneumaticPort" as u8*);
    v.iofIds[IofClass.SignalPort as i32] = internLit(model, "iof:SignalPort" as u8*);
    v.iofIds[IofClass.UnitManufacturingProcess as i32] = internLit(model, "iof-mfg:UnitManufacturingProcess" as u8*);
    v.iofIds[IofClass.SubtractiveProcess as i32] = internLit(model, "iof-mfg:SubtractiveProcess" as u8*);
    v.iofIds[IofClass.AdditiveProcess as i32] = internLit(model, "iof-mfg:AdditiveProcess" as u8*);
    v.iofIds[IofClass.FormingProcess as i32] = internLit(model, "iof-mfg:FormingProcess" as u8*);
    v.iofIds[IofClass.JoiningProcess as i32] = internLit(model, "iof-mfg:JoiningProcess" as u8*);
    v.iofIds[IofClass.HeatTreatmentProcess as i32] = internLit(model, "iof-mfg:HeatTreatmentProcess" as u8*);
    v.iofIds[IofClass.InspectionProcess as i32] = internLit(model, "iof-mfg:InspectionProcess" as u8*);
    v.iofIds[IofClass.ProcessPlan as i32] = internLit(model, "iof-mfg:ProcessPlan" as u8*);
    v.iofIds[IofClass.Workpiece as i32] = internLit(model, "iof-mfg:Workpiece" as u8*);
    v.iofIds[IofClass.RawMaterial as i32] = internLit(model, "iof-mfg:RawMaterial" as u8*);
    v.iofIds[IofClass.ManufacturingResource as i32] = internLit(model, "iof-mfg:ManufacturingResource" as u8*);
    v.iofIds[IofClass.MachineTool as i32] = internLit(model, "iof-mfg:MachineTool" as u8*);
    v.iofIds[IofClass.CuttingTool as i32] = internLit(model, "iof-mfg:CuttingTool" as u8*);
    v.iofIds[IofClass.AdditiveSystem as i32] = internLit(model, "iof-mfg:AdditiveSystem" as u8*);
    v.iofIds[IofClass.Furnace as i32] = internLit(model, "iof-mfg:Furnace" as u8*);
    v.iofIds[IofClass.Fixture as i32] = internLit(model, "iof-mfg:Fixture" as u8*);
    v.iofIds[IofClass.Consumable as i32] = internLit(model, "iof-mfg:Consumable" as u8*);
    v.iofIds[IofClass.WasteStream as i32] = internLit(model, "iof-mfg:WasteStream" as u8*);
    v.iofIds[IofClass.CapabilityEnvelope as i32] = internLit(model, "iof-mfg:CapabilityEnvelope" as u8*);
    v.iofIds[IofClass.QualitySpecification as i32] = internLit(model, "iof-mfg:QualitySpecification" as u8*);

    v.relIds[BfoRelation.HasParticipant as i32] = internLit(model, "ro:has_participant" as u8*);
    v.relIds[BfoRelation.ParticipatesIn as i32] = internLit(model, "ro:participates_in" as u8*);
    v.relIds[BfoRelation.HasPart as i32] = internLit(model, "ro:has_part" as u8*);
    v.relIds[BfoRelation.PartOf as i32] = internLit(model, "ro:part_of" as u8*);
    v.relIds[BfoRelation.BearerOf as i32] = internLit(model, "ro:bearer_of" as u8*);
    v.relIds[BfoRelation.InheresIn as i32] = internLit(model, "ro:inheres_in" as u8*);
    v.relIds[BfoRelation.SpecificallyDependsOn as i32] = internLit(model, "ro:specifically_depends_on" as u8*);
    v.relIds[BfoRelation.GenericallyDependsOn as i32] = internLit(model, "ro:generically_depends_on" as u8*);
    v.relIds[BfoRelation.OccupiesTemporalRegion as i32] = internLit(model, "bfo:occupies_temporal_region" as u8*);
    v.relIds[BfoRelation.OccupiesSpatialRegion as i32] = internLit(model, "bfo:occupies_spatial_region" as u8*);
    v.relIds[BfoRelation.Realizes as i32] = internLit(model, "bfo:realizes" as u8*);
    v.relIds[BfoRelation.ConnectedTo as i32] = internLit(model, "iof:connected_to" as u8*);
    v.relIds[BfoRelation.Satisfies as i32] = internLit(model, "iof:satisfies" as u8*);
    v.relIds[BfoRelation.Verifies as i32] = internLit(model, "iof:verifies" as u8*);
    v.relIds[BfoRelation.AllocatesTo as i32] = internLit(model, "iof:allocates_to" as u8*);
    v.relIds[BfoRelation.PrescribedBy as i32] = internLit(model, "cco:is_prescribed_by" as u8*);
    v.relIds[BfoRelation.HasQuantityKind as i32] = internLit(model, "qudt:hasQuantityKind" as u8*);
    v.relIds[BfoRelation.HasUnit as i32] = internLit(model, "qudt:unit" as u8*);
    v.relIds[BfoRelation.TransformsInput as i32] = internLit(model, "iof-mfg:transforms_input" as u8*);
    v.relIds[BfoRelation.ProducesOutput as i32] = internLit(model, "iof-mfg:produces_output" as u8*);
    v.relIds[BfoRelation.UsesResource as i32] = internLit(model, "iof-mfg:uses_resource" as u8*);
    v.relIds[BfoRelation.UsesMaterial as i32] = internLit(model, "iof-mfg:uses_material" as u8*);
    v.relIds[BfoRelation.HasEnvelope as i32] = internLit(model, "iof-mfg:has_envelope" as u8*);
    v.relIds[BfoRelation.HasStep as i32] = internLit(model, "iof-mfg:has_step" as u8*);
    v.relIds[BfoRelation.VerifiedByQif as i32] = internLit(model, "iof-mfg:verified_by_qif" as u8*);
    v.relIds[BfoRelation.ProvidesTrait as i32] = internLit(model, "iof-mfg:provides_trait" as u8*);
    v.relIds[BfoRelation.RequiresTrait as i32] = internLit(model, "iof-mfg:requires_trait" as u8*);
    v.relIds[BfoRelation.TaxonomyCode as i32] = internLit(model, "iof-mfg:taxonomy_code" as u8*);
    v.relIds[BfoRelation.ToleranceMinMm as i32] = internLit(model, "iof-mfg:tolerance_min_mm" as u8*);
    v.relIds[BfoRelation.RoughnessMinUm as i32] = internLit(model, "iof-mfg:roughness_min_um" as u8*);
    v.relIds[BfoRelation.MaxPowerKw as i32] = internLit(model, "iof-mfg:max_power_kw" as u8*);
    v.relIds[BfoRelation.MaxTempK as i32] = internLit(model, "iof-mfg:max_temp_k" as u8*);
    v.relIds[BfoRelation.MaxSpindleRpm as i32] = internLit(model, "iof-mfg:max_spindle_rpm" as u8*);

    v.installCoreAxioms();
    return v;
      }
  }

  getCategoryId(cat: BfoCategory): BfoTermId {
    unsafe {
    return this.bfoIds[cat as i32] as BfoTermId;
      }
  }

  getIofId(cls: IofClass): BfoTermId {
    unsafe {
    return this.iofIds[cls as i32] as BfoTermId;
      }
  }

  getRelationId(rel: BfoRelation): BfoTermId {
    unsafe {
    return this.relIds[rel as i32] as BfoTermId;
      }
  }

  installCoreAxioms(): void {
    unsafe {
    if (this.coreInstalled) return;
    this.coreInstalled = true;
    let op: usize = this.onto as usize;

    // 1. BFO 2020 Top-level subsumption & Continuant/Occurrent disjointness
    let bfoEnt: i32 = this.bfoIds[BfoCategory.Entity as i32];
    let cont: i32 = this.bfoIds[BfoCategory.Continuant as i32];
    let occ: i32 = this.bfoIds[BfoCategory.Occurrent as i32];
    ontoAddSubClass(op, cont, bfoEnt);
    ontoAddSubClass(op, occ, bfoEnt);
    ontoAddDisjoint(op, cont, occ);

    // 2. Continuant branches
    let indC: i32 = this.bfoIds[BfoCategory.IndependentContinuant as i32];
    let sdc: i32 = this.bfoIds[BfoCategory.SpecificallyDependentContinuant as i32];
    let gdc: i32 = this.bfoIds[BfoCategory.GenericallyDependentContinuant as i32];
    ontoAddSubClass(op, indC, cont);
    ontoAddSubClass(op, sdc, cont);
    ontoAddSubClass(op, gdc, cont);
    let contGroup: i32* = [indC, sdc, gdc] as i32*;
    addPairwiseDisjoint(op, contGroup, 3);

    // 3. IndependentContinuant (Material vs Immaterial)
    let mat: i32 = this.bfoIds[BfoCategory.MaterialEntity as i32];
    let immat: i32 = this.bfoIds[BfoCategory.ImmaterialEntity as i32];
    let site: i32 = this.bfoIds[BfoCategory.Site as i32];
    let spatial: i32 = this.bfoIds[BfoCategory.SpatialRegion as i32];
    ontoAddSubClass(op, mat, indC);
    ontoAddSubClass(op, immat, indC);
    ontoAddSubClass(op, site, immat);
    ontoAddSubClass(op, spatial, immat);
    ontoAddDisjoint(op, mat, immat);

    // 4. SpecificallyDependentContinuant (Quality vs RealizableEntity)
    let qual: i32 = this.bfoIds[BfoCategory.Quality as i32];
    let real: i32 = this.bfoIds[BfoCategory.RealizableEntity as i32];
    let role: i32 = this.bfoIds[BfoCategory.Role as i32];
    let disp: i32 = this.bfoIds[BfoCategory.Disposition as i32];
    let fnCls: i32 = this.bfoIds[BfoCategory.Function as i32];
    ontoAddSubClass(op, qual, sdc);
    ontoAddSubClass(op, real, sdc);
    ontoAddSubClass(op, role, real);
    ontoAddSubClass(op, disp, real);
    ontoAddSubClass(op, fnCls, real);
    ontoAddDisjoint(op, qual, real);

    // 5. Occurrent categories
    let proc: i32 = this.bfoIds[BfoCategory.Process as i32];
    let pb: i32 = this.bfoIds[BfoCategory.ProcessBoundary as i32];
    let tr: i32 = this.bfoIds[BfoCategory.TemporalRegion as i32];
    let str: i32 = this.bfoIds[BfoCategory.SpatiotemporalRegion as i32];
    ontoAddSubClass(op, proc, occ);
    ontoAddSubClass(op, pb, occ);
    ontoAddSubClass(op, tr, occ);
    ontoAddSubClass(op, str, occ);
    let occGroup: i32* = [proc, pb, tr, str] as i32*;
    addPairwiseDisjoint(op, occGroup, 4);

    // 5b. IOF Capabilities & Engineering Functions
    ontoAddSubClass(op, this.iofIds[IofClass.Capability as i32], fnCls);
    ontoAddSubClass(op, this.iofIds[IofClass.ActuatorFunction as i32], fnCls);
    ontoAddSubClass(op, this.iofIds[IofClass.SensorFunction as i32], fnCls);
    ontoAddSubClass(op, this.iofIds[IofClass.PowerSupplyFunction as i32], fnCls);
    ontoAddSubClass(op, this.iofIds[IofClass.TransportFunction as i32], fnCls);

    // 6. IOF Core Engineering Systems
    let matArt: i32 = this.iofIds[IofClass.MaterialArtifact as i32];
    let engSys: i32 = this.iofIds[IofClass.EngineeredSystem as i32];
    let comp: i32 = this.iofIds[IofClass.Component as i32];
    let assem: i32 = this.iofIds[IofClass.Assembly as i32];
    ontoAddSubClass(op, matArt, mat);
    ontoAddSubClass(op, engSys, matArt);
    ontoAddSubClass(op, comp, matArt);
    ontoAddSubClass(op, assem, engSys);

    // 7. Interfaces & Physical-Domain Ports
    let sysIf: i32 = this.iofIds[IofClass.SystemInterface as i32];
    let iofPort: i32 = this.iofIds[IofClass.Port as i32];
    ontoAddSubClass(op, sysIf, site);
    ontoAddSubClass(op, iofPort, sysIf);
    ontoAddSubClass(op, this.iofIds[IofClass.Pin as i32], iofPort);
    ontoAddSubClass(op, this.iofIds[IofClass.Flange as i32], iofPort);
    ontoAddSubClass(op, this.iofIds[IofClass.Terminal as i32], iofPort);

    let pElec: i32 = this.iofIds[IofClass.ElectricalPort as i32];
    let pTherm: i32 = this.iofIds[IofClass.ThermalPort as i32];
    let pRot: i32 = this.iofIds[IofClass.MechanicalRotationalPort as i32];
    let pTrans: i32 = this.iofIds[IofClass.MechanicalTranslationalPort as i32];
    let pHyd: i32 = this.iofIds[IofClass.HydraulicPort as i32];
    let pPneu: i32 = this.iofIds[IofClass.PneumaticPort as i32];
    let pSig: i32 = this.iofIds[IofClass.SignalPort as i32];
    ontoAddSubClass(op, pElec, iofPort);
    ontoAddSubClass(op, pTherm, iofPort);
    ontoAddSubClass(op, pRot, iofPort);
    ontoAddSubClass(op, pTrans, iofPort);
    ontoAddSubClass(op, pHyd, iofPort);
    ontoAddSubClass(op, pPneu, iofPort);
    ontoAddSubClass(op, pSig, iofPort);
    let domPorts: i32* = [pElec, pTherm, pRot, pTrans, pHyd, pPneu, pSig] as i32*;
    addPairwiseDisjoint(op, domPorts, 7);

    // 8. Specifications
    ontoAddSubClass(op, this.iofIds[IofClass.DesignSpecification as i32], gdc);
    ontoAddSubClass(op, this.iofIds[IofClass.RequirementSpecification as i32], gdc);

    // 9. Object properties & Domain/Range constraints
    let rConn: i32 = this.relIds[BfoRelation.ConnectedTo as i32];
    let rHasPart: i32 = this.relIds[BfoRelation.HasPart as i32];
    let rPartOf: i32 = this.relIds[BfoRelation.PartOf as i32];
    let rHasPartic: i32 = this.relIds[BfoRelation.HasParticipant as i32];
    let rBearer: i32 = this.relIds[BfoRelation.BearerOf as i32];
    let rInheres: i32 = this.relIds[BfoRelation.InheresIn as i32];
    let rRealizes: i32 = this.relIds[BfoRelation.Realizes as i32];
    let rOccTemp: i32 = this.relIds[BfoRelation.OccupiesTemporalRegion as i32];

    ontoAddSymmetric(op, rConn);
    ontoAddTransitive(op, rHasPart);
    ontoAddTransitive(op, rPartOf);
    ontoAddDomain(op, rHasPartic, proc);
    ontoAddRange(op, rHasPartic, cont);
    ontoAddDomain(op, rBearer, indC);
    ontoAddRange(op, rBearer, sdc);
    ontoAddDomain(op, rInheres, sdc);
    ontoAddRange(op, rInheres, indC);
    ontoAddDomain(op, rRealizes, proc);
    ontoAddRange(op, rRealizes, real);
    ontoAddDomain(op, rOccTemp, occ);
    ontoAddRange(op, rOccTemp, tr);
    ontoAddDomain(op, rConn, sysIf);
    ontoAddRange(op, rConn, sysIf);
      }
  }

  installManufacturingAxioms(): void {
    unsafe {
    if (this.mfgInstalled) return;
    if (!this.coreInstalled) this.installCoreAxioms();
    this.mfgInstalled = true;
    let op: usize = this.onto as usize;

    let bfoProc: i32 = this.bfoIds[BfoCategory.Process as i32];
    let bfoMat: i32 = this.bfoIds[BfoCategory.MaterialEntity as i32];
    let iofMatArt: i32 = this.iofIds[IofClass.MaterialArtifact as i32];
    let iofEngSys: i32 = this.iofIds[IofClass.EngineeredSystem as i32];
    let iofCap: i32 = this.iofIds[IofClass.Capability as i32];
    let iofReq: i32 = this.iofIds[IofClass.RequirementSpecification as i32];

    let ump: i32 = this.iofIds[IofClass.UnitManufacturingProcess as i32];
    let plan: i32 = this.iofIds[IofClass.ProcessPlan as i32];
    ontoAddSubClass(op, ump, bfoProc);
    ontoAddSubClass(op, plan, bfoProc);

    let pSub: i32 = this.iofIds[IofClass.SubtractiveProcess as i32];
    let pAdd: i32 = this.iofIds[IofClass.AdditiveProcess as i32];
    let pForm: i32 = this.iofIds[IofClass.FormingProcess as i32];
    let pJoin: i32 = this.iofIds[IofClass.JoiningProcess as i32];
    let pHeat: i32 = this.iofIds[IofClass.HeatTreatmentProcess as i32];
    let pInsp: i32 = this.iofIds[IofClass.InspectionProcess as i32];
    ontoAddSubClass(op, pSub, ump);
    ontoAddSubClass(op, pAdd, ump);
    ontoAddSubClass(op, pForm, ump);
    ontoAddSubClass(op, pJoin, ump);
    ontoAddSubClass(op, pHeat, ump);
    ontoAddSubClass(op, pInsp, ump);
    let mfgProcs: i32* = [pSub, pAdd, pForm, pJoin, pHeat, pInsp] as i32*;
    addPairwiseDisjoint(op, mfgProcs, 6);

    let wp: i32 = this.iofIds[IofClass.Workpiece as i32];
    let raw: i32 = this.iofIds[IofClass.RawMaterial as i32];
    let res: i32 = this.iofIds[IofClass.ManufacturingResource as i32];
    let cons: i32 = this.iofIds[IofClass.Consumable as i32];
    let waste: i32 = this.iofIds[IofClass.WasteStream as i32];
    ontoAddSubClass(op, wp, iofMatArt);
    ontoAddSubClass(op, raw, bfoMat);
    ontoAddSubClass(op, res, iofEngSys);
    ontoAddSubClass(op, cons, bfoMat);
    ontoAddSubClass(op, waste, bfoMat);

    ontoAddSubClass(op, this.iofIds[IofClass.MachineTool as i32], res);
    ontoAddSubClass(op, this.iofIds[IofClass.CuttingTool as i32], res);
    ontoAddSubClass(op, this.iofIds[IofClass.AdditiveSystem as i32], res);
    ontoAddSubClass(op, this.iofIds[IofClass.Furnace as i32], res);
    ontoAddSubClass(op, this.iofIds[IofClass.Fixture as i32], res);

    let env: i32 = this.iofIds[IofClass.CapabilityEnvelope as i32];
    let qualSpec: i32 = this.iofIds[IofClass.QualitySpecification as i32];
    ontoAddSubClass(op, env, iofCap);
    ontoAddSubClass(op, qualSpec, iofReq);

    let rIn: i32 = this.relIds[BfoRelation.TransformsInput as i32];
    let rOut: i32 = this.relIds[BfoRelation.ProducesOutput as i32];
    let rRes: i32 = this.relIds[BfoRelation.UsesResource as i32];
    let rMat: i32 = this.relIds[BfoRelation.UsesMaterial as i32];
    let rEnv: i32 = this.relIds[BfoRelation.HasEnvelope as i32];
    let rStep: i32 = this.relIds[BfoRelation.HasStep as i32];
    let rQif: i32 = this.relIds[BfoRelation.VerifiedByQif as i32];

    ontoAddDomain(op, rIn, ump);
    ontoAddRange(op, rIn, bfoMat);
    ontoAddDomain(op, rOut, ump);
    ontoAddRange(op, rOut, bfoMat);
    ontoAddDomain(op, rRes, ump);
    ontoAddRange(op, rRes, res);
    ontoAddDomain(op, rMat, ump);
    ontoAddRange(op, rMat, bfoMat);
    ontoAddRange(op, rEnv, env);
    ontoAddDomain(op, rStep, plan);
    ontoAddRange(op, rStep, ump);
    ontoAddRange(op, rQif, qualSpec);
      }
  }

  isContinuant(clsId: BfoTermId): bool {
    unsafe {
    return ontoIsSubtype(this.onto as usize, clsId as i32, this.bfoIds[BfoCategory.Continuant as i32]);
      }
  }

  isOccurrent(clsId: BfoTermId): bool {
    unsafe {
    return ontoIsSubtype(this.onto as usize, clsId as i32, this.bfoIds[BfoCategory.Occurrent as i32]);
      }
  }
}

// ============================================================================
// 2. Manufacturing SHACL Suite (manufacturing_shacl.ts)
// ============================================================================

export class MfgShaclSuite {
  validator: ShaclValidator;
  clsUnitMfgProcess: TermId;
  clsCapabilityEnvelope: TermId;
  clsProcessPlan: TermId;
  clsWorkpiece: TermId;
  clsQualitySpec: TermId;
  relTransformsInput: TermId;
  relProducesOutput: TermId;
  relHasStep: TermId;
  relVerifiedByQif: TermId;
  propToleranceMinMm: TermId;
  propRoughnessMinUm: TermId;
  propMaxPowerKw: TermId;
  propMaxTempK: TermId;
  propMaxSpindleRpm: TermId;

  static create(validator: ShaclValidator): MfgShaclSuite {
    unsafe {
    let sv: ShaclValidator = validator if (validator as usize) != 0 else ShaclValidator.create(0 as OntologyModel);
    let m: MfgShaclSuite = new MfgShaclSuite();
    m.validator = sv;

    m.clsUnitMfgProcess = sv.intern("iof-mfg:UnitManufacturingProcess" as usize, 32);
    m.clsCapabilityEnvelope = sv.intern("iof-mfg:CapabilityEnvelope" as usize, 26);
    m.clsProcessPlan = sv.intern("iof-mfg:ProcessPlan" as usize, 19);
    m.clsWorkpiece = sv.intern("iof-mfg:Workpiece" as usize, 17);
    m.clsQualitySpec = sv.intern("iof-mfg:QualitySpecification" as usize, 28);

    m.relTransformsInput = sv.intern("iof-mfg:transforms_input" as usize, 24);
    m.relProducesOutput = sv.intern("iof-mfg:produces_output" as usize, 23);
    m.relHasStep = sv.intern("iof-mfg:has_step" as usize, 16);
    m.relVerifiedByQif = sv.intern("iof-mfg:verified_by_qif" as usize, 23);

    m.propToleranceMinMm = sv.intern("iof-mfg:tolerance_min_mm" as usize, 24);
    m.propRoughnessMinUm = sv.intern("iof-mfg:roughness_min_um" as usize, 24);
    m.propMaxPowerKw = sv.intern("iof-mfg:max_power_kw" as usize, 20);
    m.propMaxTempK = sv.intern("iof-mfg:max_temp_k" as usize, 18);
    m.propMaxSpindleRpm = sv.intern("iof-mfg:max_spindle_rpm" as usize, 23);

    // Core ASTM E3012 Unit Manufacturing Process shapes
    sv.addMinCount(m.clsUnitMfgProcess, m.relTransformsInput, 1, ShaclSeverity.Violation);
    sv.addMinCount(m.clsUnitMfgProcess, m.relProducesOutput, 1, ShaclSeverity.Violation);

    // CapabilityEnvelope strict positivity checks
    sv.addRange(m.clsCapabilityEnvelope, m.propToleranceMinMm, ShaclConstraint.MinExclusive, 0.0, ShaclSeverity.Violation);
    sv.addRange(m.clsCapabilityEnvelope, m.propRoughnessMinUm, ShaclConstraint.MinExclusive, 0.0, ShaclSeverity.Violation);
    sv.addRange(m.clsCapabilityEnvelope, m.propMaxPowerKw, ShaclConstraint.MinExclusive, 0.0, ShaclSeverity.Violation);
    sv.addRange(m.clsCapabilityEnvelope, m.propMaxTempK, ShaclConstraint.MinExclusive, 0.0, ShaclSeverity.Violation);
    sv.addRange(m.clsCapabilityEnvelope, m.propMaxSpindleRpm, ShaclConstraint.MinExclusive, 0.0, ShaclSeverity.Violation);

    // ProcessPlan must contain >= 1 manufacturing step
    sv.addMinCount(m.clsProcessPlan, m.relHasStep, 1, ShaclSeverity.Violation);
    return m;
      }
  }

  addToleranceBound(
    targetClass: TermId,
    minMm: f64,
    maxMm: f64,
    severity: ShaclSeverity
  ): void {
    this.validator.addRange(targetClass, this.propToleranceMinMm, ShaclConstraint.MinInclusive, minMm, severity);
    this.validator.addRange(targetClass, this.propToleranceMinMm, ShaclConstraint.MaxInclusive, maxMm, severity);
  }

  addProcessCapabilityCheck(
    targetClass: TermId,
    maxRoughnessUm: f64,
    maxPowerKw: f64,
    maxTempK: f64,
    severity: ShaclSeverity
  ): void {
    if (maxRoughnessUm > 0.0) {
      this.validator.addRange(targetClass, this.propRoughnessMinUm, ShaclConstraint.MaxInclusive, maxRoughnessUm, severity);
    }
    if (maxPowerKw > 0.0) {
      this.validator.addRange(targetClass, this.propMaxPowerKw, ShaclConstraint.MaxInclusive, maxPowerKw, severity);
    }
    if (maxTempK > 0.0) {
      this.validator.addRange(targetClass, this.propMaxTempK, ShaclConstraint.MaxInclusive, maxTempK, severity);
    }
  }

  validate(): ValidationReport {
    return this.validator.validate();
  }
}

