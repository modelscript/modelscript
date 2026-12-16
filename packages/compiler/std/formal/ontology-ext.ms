// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended Ontology, Manufacturing SHACL, Dense Integer SWRL, Policy Store,
// Cryptographic Semantic Attestation, Federated Dossier, Semantic History,
// Allen Interval Temporal Bridge, and Binary Warm-Start Snapshot Store.
// Ported from packages/ontology/src/{bfo_vocabulary,manufacturing_shacl,
//   swrl_int_engine,policy_store,semantic_attestation,federated_dossier,
//   semantic_history,temporal_bridge,warm_start_snapshot}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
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
} from "../text/buf";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../text/interner";
import { Octagon, octAddDiff, octAddLower, octAddUpper, octClose, octGet, octNew, octUpperBound } from "./octagon";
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
import { DatalogEngine, DlFact } from "./datalog";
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

export newtype BfoTermId = i32;
export newtype SwrlTermId = i32;
export newtype PolicyId = i32;
export newtype SnapshotId = i32;
export newtype DossierAxiomId = i32;

@no_gc
function extStrLen(s: ptr<u8>): i32 {
  if ((s as usize) == 0) return 0;
  let n: i32 = 0;
  while (s[n] != (0 as u8)) n += 1;
  return n;
}

@no_gc
function extBytesEq(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aLen <= 0) return true;
  if (a == 0 || b == 0) return false;
  for (let i: i32 = 0; i < aLen; i += 1) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

@no_gc
function extStartsWith(sPtr: usize, sLen: i32, pfxPtr: usize, pfxLen: i32): bool {
  if (sLen < pfxLen || sPtr == 0 || pfxPtr == 0) return false;
  for (let i: i32 = 0; i < pfxLen; i += 1) {
    if (load<u8>(sPtr + (i as usize)) != load<u8>(pfxPtr + (i as usize))) return false;
  }
  return true;
}

@no_gc
function extHash1(a: i32): i32 {
  return (a * 73856093) & 0x7fffffff;
}

@no_gc
function extHash2(a: i32, b: i32): i32 {
  return ((a * 73856093) ^ (b * 19349663)) & 0x7fffffff;
}

@no_gc
function extHash3(a: i32, b: i32, c: i32): i32 {
  return ((a * 73856093) ^ (b * 19349663) ^ (c * 83492791)) & 0x7fffffff;
}

@no_gc
function extNextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) p = p * 2;
  return p;
}

function internLit(onto: ptr<OntologyModel>, s: ptr<u8>): i32 {
  return ontoIntern(onto as usize, s as usize, extStrLen(s));
}

function bufWriteF64(bPtr: usize, val: f64): void {
  if (val < 0.0) {
    stdBufByte(bPtr, 45);
    val = -val;
  }
  let scaled: i64 = (val * 10000.0 + 0.5) as i64;
  let ip: i64 = scaled / 10000;
  let fp: i64 = scaled % 10000;
  stdBufI32(bPtr, ip as i32);
  if (fp > 0) {
    stdBufByte(bPtr, 46);
    if (fp < 1000) stdBufByte(bPtr, 48);
    if (fp < 100) stdBufByte(bPtr, 48);
    if (fp < 10) stdBufByte(bPtr, 48);
    stdBufI32(bPtr, fp as i32);
  }
}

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

@no_gc
export fn bfoCategoryParent(cat: BfoCategory): BfoCategory {
  let parent: BfoCategory = BfoCategory.Entity;
  match (cat) {
    Entity => { parent = BfoCategory.Entity; },
    Continuant => { parent = BfoCategory.Entity; },
    Occurrent => { parent = BfoCategory.Entity; },
    IndependentContinuant => { parent = BfoCategory.Continuant; },
    SpecificallyDependentContinuant => { parent = BfoCategory.Continuant; },
    GenericallyDependentContinuant => { parent = BfoCategory.Continuant; },
    MaterialEntity => { parent = BfoCategory.IndependentContinuant; },
    ImmaterialEntity => { parent = BfoCategory.IndependentContinuant; },
    Site => { parent = BfoCategory.ImmaterialEntity; },
    SpatialRegion => { parent = BfoCategory.ImmaterialEntity; },
    Quality => { parent = BfoCategory.SpecificallyDependentContinuant; },
    RealizableEntity => { parent = BfoCategory.SpecificallyDependentContinuant; },
    Role => { parent = BfoCategory.RealizableEntity; },
    Disposition => { parent = BfoCategory.RealizableEntity; },
    Function => { parent = BfoCategory.RealizableEntity; },
    Process => { parent = BfoCategory.Occurrent; },
    ProcessBoundary => { parent = BfoCategory.Occurrent; },
    TemporalRegion => { parent = BfoCategory.Occurrent; },
    SpatiotemporalRegion => { parent = BfoCategory.Occurrent; },
  }
  return parent;
}

@no_gc
export fn bfoIsSubCategory(child: BfoCategory, ancestor: BfoCategory): bool {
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

@no_gc
export fn bfoAreDisjointCategories(a: BfoCategory, b: BfoCategory): bool {
  if (a == b) return false;
  if (bfoIsSubCategory(a, b) || bfoIsSubCategory(b, a)) return false;
  return true;
}

function addPairwiseDisjoint(ontoPtr: usize, ids: ptr<i32>, count: i32): void {
  for (let i: i32 = 0; i < count; i += 1) {
    for (let j: i32 = i + 1; j < count; j += 1) {
      ontoAddDisjoint(ontoPtr, ids[i], ids[j]);
    }
  }
}

export struct BfoVocabulary {
  onto: ptr<OntologyModel>;
  bfoIds: ptr<i32>;
  iofIds: ptr<i32>;
  relIds: ptr<i32>;
  coreInstalled: bool;
  mfgInstalled: bool;

  fn create(onto: ptr<OntologyModel>): ptr<BfoVocabulary> {
    let model: ptr<OntologyModel> = (onto as usize) != 0 ? onto : (ontoDynamicNew() as ptr<OntologyModel>);
    let v: ptr<BfoVocabulary> = stdAlloc(sizeof(BfoVocabulary) as i32) as ptr<BfoVocabulary>;
    v.onto = model;
    v.bfoIds = stdAlloc(19 * 4) as ptr<i32>;
    v.iofIds = stdAlloc(43 * 4) as ptr<i32>;
    v.relIds = stdAlloc(33 * 4) as ptr<i32>;
    v.coreInstalled = false;
    v.mfgInstalled = false;

    v.bfoIds[BfoCategory.Entity as i32] = internLit(model, "bfo:Entity" as ptr<u8>);
    v.bfoIds[BfoCategory.Continuant as i32] = internLit(model, "bfo:Continuant" as ptr<u8>);
    v.bfoIds[BfoCategory.Occurrent as i32] = internLit(model, "bfo:Occurrent" as ptr<u8>);
    v.bfoIds[BfoCategory.IndependentContinuant as i32] = internLit(model, "bfo:IndependentContinuant" as ptr<u8>);
    v.bfoIds[BfoCategory.SpecificallyDependentContinuant as i32] = internLit(model, "bfo:SpecificallyDependentContinuant" as ptr<u8>);
    v.bfoIds[BfoCategory.GenericallyDependentContinuant as i32] = internLit(model, "bfo:GenericallyDependentContinuant" as ptr<u8>);
    v.bfoIds[BfoCategory.MaterialEntity as i32] = internLit(model, "bfo:MaterialEntity" as ptr<u8>);
    v.bfoIds[BfoCategory.ImmaterialEntity as i32] = internLit(model, "bfo:ImmaterialEntity" as ptr<u8>);
    v.bfoIds[BfoCategory.Site as i32] = internLit(model, "bfo:Site" as ptr<u8>);
    v.bfoIds[BfoCategory.SpatialRegion as i32] = internLit(model, "bfo:SpatialRegion" as ptr<u8>);
    v.bfoIds[BfoCategory.Quality as i32] = internLit(model, "bfo:Quality" as ptr<u8>);
    v.bfoIds[BfoCategory.RealizableEntity as i32] = internLit(model, "bfo:RealizableEntity" as ptr<u8>);
    v.bfoIds[BfoCategory.Role as i32] = internLit(model, "bfo:Role" as ptr<u8>);
    v.bfoIds[BfoCategory.Disposition as i32] = internLit(model, "bfo:Disposition" as ptr<u8>);
    v.bfoIds[BfoCategory.Function as i32] = internLit(model, "bfo:Function" as ptr<u8>);
    v.bfoIds[BfoCategory.Process as i32] = internLit(model, "bfo:Process" as ptr<u8>);
    v.bfoIds[BfoCategory.ProcessBoundary as i32] = internLit(model, "bfo:ProcessBoundary" as ptr<u8>);
    v.bfoIds[BfoCategory.TemporalRegion as i32] = internLit(model, "bfo:TemporalRegion" as ptr<u8>);
    v.bfoIds[BfoCategory.SpatiotemporalRegion as i32] = internLit(model, "bfo:SpatiotemporalRegion" as ptr<u8>);

    v.iofIds[IofClass.MaterialArtifact as i32] = internLit(model, "iof:MaterialArtifact" as ptr<u8>);
    v.iofIds[IofClass.EngineeredSystem as i32] = internLit(model, "iof:EngineeredSystem" as ptr<u8>);
    v.iofIds[IofClass.Component as i32] = internLit(model, "iof:Component" as ptr<u8>);
    v.iofIds[IofClass.Assembly as i32] = internLit(model, "iof:Assembly" as ptr<u8>);
    v.iofIds[IofClass.SystemInterface as i32] = internLit(model, "iof:SystemInterface" as ptr<u8>);
    v.iofIds[IofClass.Port as i32] = internLit(model, "iof:Port" as ptr<u8>);
    v.iofIds[IofClass.Pin as i32] = internLit(model, "iof:Pin" as ptr<u8>);
    v.iofIds[IofClass.Flange as i32] = internLit(model, "iof:Flange" as ptr<u8>);
    v.iofIds[IofClass.Terminal as i32] = internLit(model, "iof:Terminal" as ptr<u8>);
    v.iofIds[IofClass.DesignSpecification as i32] = internLit(model, "iof:DesignSpecification" as ptr<u8>);
    v.iofIds[IofClass.RequirementSpecification as i32] = internLit(model, "iof:RequirementSpecification" as ptr<u8>);
    v.iofIds[IofClass.Capability as i32] = internLit(model, "iof:Capability" as ptr<u8>);
    v.iofIds[IofClass.ActuatorFunction as i32] = internLit(model, "iof:ActuatorFunction" as ptr<u8>);
    v.iofIds[IofClass.SensorFunction as i32] = internLit(model, "iof:SensorFunction" as ptr<u8>);
    v.iofIds[IofClass.PowerSupplyFunction as i32] = internLit(model, "iof:PowerSupplyFunction" as ptr<u8>);
    v.iofIds[IofClass.TransportFunction as i32] = internLit(model, "iof:TransportFunction" as ptr<u8>);
    v.iofIds[IofClass.ElectricalPort as i32] = internLit(model, "iof:ElectricalPort" as ptr<u8>);
    v.iofIds[IofClass.ThermalPort as i32] = internLit(model, "iof:ThermalPort" as ptr<u8>);
    v.iofIds[IofClass.MechanicalRotationalPort as i32] = internLit(model, "iof:MechanicalRotationalPort" as ptr<u8>);
    v.iofIds[IofClass.MechanicalTranslationalPort as i32] = internLit(model, "iof:MechanicalTranslationalPort" as ptr<u8>);
    v.iofIds[IofClass.HydraulicPort as i32] = internLit(model, "iof:HydraulicPort" as ptr<u8>);
    v.iofIds[IofClass.PneumaticPort as i32] = internLit(model, "iof:PneumaticPort" as ptr<u8>);
    v.iofIds[IofClass.SignalPort as i32] = internLit(model, "iof:SignalPort" as ptr<u8>);
    v.iofIds[IofClass.UnitManufacturingProcess as i32] = internLit(model, "iof-mfg:UnitManufacturingProcess" as ptr<u8>);
    v.iofIds[IofClass.SubtractiveProcess as i32] = internLit(model, "iof-mfg:SubtractiveProcess" as ptr<u8>);
    v.iofIds[IofClass.AdditiveProcess as i32] = internLit(model, "iof-mfg:AdditiveProcess" as ptr<u8>);
    v.iofIds[IofClass.FormingProcess as i32] = internLit(model, "iof-mfg:FormingProcess" as ptr<u8>);
    v.iofIds[IofClass.JoiningProcess as i32] = internLit(model, "iof-mfg:JoiningProcess" as ptr<u8>);
    v.iofIds[IofClass.HeatTreatmentProcess as i32] = internLit(model, "iof-mfg:HeatTreatmentProcess" as ptr<u8>);
    v.iofIds[IofClass.InspectionProcess as i32] = internLit(model, "iof-mfg:InspectionProcess" as ptr<u8>);
    v.iofIds[IofClass.ProcessPlan as i32] = internLit(model, "iof-mfg:ProcessPlan" as ptr<u8>);
    v.iofIds[IofClass.Workpiece as i32] = internLit(model, "iof-mfg:Workpiece" as ptr<u8>);
    v.iofIds[IofClass.RawMaterial as i32] = internLit(model, "iof-mfg:RawMaterial" as ptr<u8>);
    v.iofIds[IofClass.ManufacturingResource as i32] = internLit(model, "iof-mfg:ManufacturingResource" as ptr<u8>);
    v.iofIds[IofClass.MachineTool as i32] = internLit(model, "iof-mfg:MachineTool" as ptr<u8>);
    v.iofIds[IofClass.CuttingTool as i32] = internLit(model, "iof-mfg:CuttingTool" as ptr<u8>);
    v.iofIds[IofClass.AdditiveSystem as i32] = internLit(model, "iof-mfg:AdditiveSystem" as ptr<u8>);
    v.iofIds[IofClass.Furnace as i32] = internLit(model, "iof-mfg:Furnace" as ptr<u8>);
    v.iofIds[IofClass.Fixture as i32] = internLit(model, "iof-mfg:Fixture" as ptr<u8>);
    v.iofIds[IofClass.Consumable as i32] = internLit(model, "iof-mfg:Consumable" as ptr<u8>);
    v.iofIds[IofClass.WasteStream as i32] = internLit(model, "iof-mfg:WasteStream" as ptr<u8>);
    v.iofIds[IofClass.CapabilityEnvelope as i32] = internLit(model, "iof-mfg:CapabilityEnvelope" as ptr<u8>);
    v.iofIds[IofClass.QualitySpecification as i32] = internLit(model, "iof-mfg:QualitySpecification" as ptr<u8>);

    v.relIds[BfoRelation.HasParticipant as i32] = internLit(model, "ro:has_participant" as ptr<u8>);
    v.relIds[BfoRelation.ParticipatesIn as i32] = internLit(model, "ro:participates_in" as ptr<u8>);
    v.relIds[BfoRelation.HasPart as i32] = internLit(model, "ro:has_part" as ptr<u8>);
    v.relIds[BfoRelation.PartOf as i32] = internLit(model, "ro:part_of" as ptr<u8>);
    v.relIds[BfoRelation.BearerOf as i32] = internLit(model, "ro:bearer_of" as ptr<u8>);
    v.relIds[BfoRelation.InheresIn as i32] = internLit(model, "ro:inheres_in" as ptr<u8>);
    v.relIds[BfoRelation.SpecificallyDependsOn as i32] = internLit(model, "ro:specifically_depends_on" as ptr<u8>);
    v.relIds[BfoRelation.GenericallyDependsOn as i32] = internLit(model, "ro:generically_depends_on" as ptr<u8>);
    v.relIds[BfoRelation.OccupiesTemporalRegion as i32] = internLit(model, "bfo:occupies_temporal_region" as ptr<u8>);
    v.relIds[BfoRelation.OccupiesSpatialRegion as i32] = internLit(model, "bfo:occupies_spatial_region" as ptr<u8>);
    v.relIds[BfoRelation.Realizes as i32] = internLit(model, "bfo:realizes" as ptr<u8>);
    v.relIds[BfoRelation.ConnectedTo as i32] = internLit(model, "iof:connected_to" as ptr<u8>);
    v.relIds[BfoRelation.Satisfies as i32] = internLit(model, "iof:satisfies" as ptr<u8>);
    v.relIds[BfoRelation.Verifies as i32] = internLit(model, "iof:verifies" as ptr<u8>);
    v.relIds[BfoRelation.AllocatesTo as i32] = internLit(model, "iof:allocates_to" as ptr<u8>);
    v.relIds[BfoRelation.PrescribedBy as i32] = internLit(model, "cco:is_prescribed_by" as ptr<u8>);
    v.relIds[BfoRelation.HasQuantityKind as i32] = internLit(model, "qudt:hasQuantityKind" as ptr<u8>);
    v.relIds[BfoRelation.HasUnit as i32] = internLit(model, "qudt:unit" as ptr<u8>);
    v.relIds[BfoRelation.TransformsInput as i32] = internLit(model, "iof-mfg:transforms_input" as ptr<u8>);
    v.relIds[BfoRelation.ProducesOutput as i32] = internLit(model, "iof-mfg:produces_output" as ptr<u8>);
    v.relIds[BfoRelation.UsesResource as i32] = internLit(model, "iof-mfg:uses_resource" as ptr<u8>);
    v.relIds[BfoRelation.UsesMaterial as i32] = internLit(model, "iof-mfg:uses_material" as ptr<u8>);
    v.relIds[BfoRelation.HasEnvelope as i32] = internLit(model, "iof-mfg:has_envelope" as ptr<u8>);
    v.relIds[BfoRelation.HasStep as i32] = internLit(model, "iof-mfg:has_step" as ptr<u8>);
    v.relIds[BfoRelation.VerifiedByQif as i32] = internLit(model, "iof-mfg:verified_by_qif" as ptr<u8>);
    v.relIds[BfoRelation.ProvidesTrait as i32] = internLit(model, "iof-mfg:provides_trait" as ptr<u8>);
    v.relIds[BfoRelation.RequiresTrait as i32] = internLit(model, "iof-mfg:requires_trait" as ptr<u8>);
    v.relIds[BfoRelation.TaxonomyCode as i32] = internLit(model, "iof-mfg:taxonomy_code" as ptr<u8>);
    v.relIds[BfoRelation.ToleranceMinMm as i32] = internLit(model, "iof-mfg:tolerance_min_mm" as ptr<u8>);
    v.relIds[BfoRelation.RoughnessMinUm as i32] = internLit(model, "iof-mfg:roughness_min_um" as ptr<u8>);
    v.relIds[BfoRelation.MaxPowerKw as i32] = internLit(model, "iof-mfg:max_power_kw" as ptr<u8>);
    v.relIds[BfoRelation.MaxTempK as i32] = internLit(model, "iof-mfg:max_temp_k" as ptr<u8>);
    v.relIds[BfoRelation.MaxSpindleRpm as i32] = internLit(model, "iof-mfg:max_spindle_rpm" as ptr<u8>);

    v.installCoreAxioms();
    return v;
  }

  fn getCategoryId(self: ptr<BfoVocabulary>, cat: BfoCategory): BfoTermId {
    return self.bfoIds[cat as i32] as BfoTermId;
  }

  fn getIofId(self: ptr<BfoVocabulary>, cls: IofClass): BfoTermId {
    return self.iofIds[cls as i32] as BfoTermId;
  }

  fn getRelationId(self: ptr<BfoVocabulary>, rel: BfoRelation): BfoTermId {
    return self.relIds[rel as i32] as BfoTermId;
  }

  fn installCoreAxioms(self: ptr<BfoVocabulary>): void {
    if (self.coreInstalled) return;
    self.coreInstalled = true;
    let op: usize = self.onto as usize;

    // 1. BFO 2020 Top-level subsumption & Continuant/Occurrent disjointness
    let bfoEnt: i32 = self.bfoIds[BfoCategory.Entity as i32];
    let cont: i32 = self.bfoIds[BfoCategory.Continuant as i32];
    let occ: i32 = self.bfoIds[BfoCategory.Occurrent as i32];
    ontoAddSubClass(op, cont, bfoEnt);
    ontoAddSubClass(op, occ, bfoEnt);
    ontoAddDisjoint(op, cont, occ);

    // 2. Continuant branches
    let indC: i32 = self.bfoIds[BfoCategory.IndependentContinuant as i32];
    let sdc: i32 = self.bfoIds[BfoCategory.SpecificallyDependentContinuant as i32];
    let gdc: i32 = self.bfoIds[BfoCategory.GenericallyDependentContinuant as i32];
    ontoAddSubClass(op, indC, cont);
    ontoAddSubClass(op, sdc, cont);
    ontoAddSubClass(op, gdc, cont);
    let contGroup: ptr<i32> = [indC, sdc, gdc] as ptr<i32>;
    addPairwiseDisjoint(op, contGroup, 3);

    // 3. IndependentContinuant (Material vs Immaterial)
    let mat: i32 = self.bfoIds[BfoCategory.MaterialEntity as i32];
    let immat: i32 = self.bfoIds[BfoCategory.ImmaterialEntity as i32];
    let site: i32 = self.bfoIds[BfoCategory.Site as i32];
    let spatial: i32 = self.bfoIds[BfoCategory.SpatialRegion as i32];
    ontoAddSubClass(op, mat, indC);
    ontoAddSubClass(op, immat, indC);
    ontoAddSubClass(op, site, immat);
    ontoAddSubClass(op, spatial, immat);
    ontoAddDisjoint(op, mat, immat);

    // 4. SpecificallyDependentContinuant (Quality vs RealizableEntity)
    let qual: i32 = self.bfoIds[BfoCategory.Quality as i32];
    let real: i32 = self.bfoIds[BfoCategory.RealizableEntity as i32];
    let role: i32 = self.bfoIds[BfoCategory.Role as i32];
    let disp: i32 = self.bfoIds[BfoCategory.Disposition as i32];
    let fnCls: i32 = self.bfoIds[BfoCategory.Function as i32];
    ontoAddSubClass(op, qual, sdc);
    ontoAddSubClass(op, real, sdc);
    ontoAddSubClass(op, role, real);
    ontoAddSubClass(op, disp, real);
    ontoAddSubClass(op, fnCls, real);
    ontoAddDisjoint(op, qual, real);

    // 5. Occurrent categories
    let proc: i32 = self.bfoIds[BfoCategory.Process as i32];
    let pb: i32 = self.bfoIds[BfoCategory.ProcessBoundary as i32];
    let tr: i32 = self.bfoIds[BfoCategory.TemporalRegion as i32];
    let str: i32 = self.bfoIds[BfoCategory.SpatiotemporalRegion as i32];
    ontoAddSubClass(op, proc, occ);
    ontoAddSubClass(op, pb, occ);
    ontoAddSubClass(op, tr, occ);
    ontoAddSubClass(op, str, occ);
    let occGroup: ptr<i32> = [proc, pb, tr, str] as ptr<i32>;
    addPairwiseDisjoint(op, occGroup, 4);

    // 5b. IOF Capabilities & Engineering Functions
    ontoAddSubClass(op, self.iofIds[IofClass.Capability as i32], fnCls);
    ontoAddSubClass(op, self.iofIds[IofClass.ActuatorFunction as i32], fnCls);
    ontoAddSubClass(op, self.iofIds[IofClass.SensorFunction as i32], fnCls);
    ontoAddSubClass(op, self.iofIds[IofClass.PowerSupplyFunction as i32], fnCls);
    ontoAddSubClass(op, self.iofIds[IofClass.TransportFunction as i32], fnCls);

    // 6. IOF Core Engineering Systems
    let matArt: i32 = self.iofIds[IofClass.MaterialArtifact as i32];
    let engSys: i32 = self.iofIds[IofClass.EngineeredSystem as i32];
    let comp: i32 = self.iofIds[IofClass.Component as i32];
    let assem: i32 = self.iofIds[IofClass.Assembly as i32];
    ontoAddSubClass(op, matArt, mat);
    ontoAddSubClass(op, engSys, matArt);
    ontoAddSubClass(op, comp, matArt);
    ontoAddSubClass(op, assem, engSys);

    // 7. Interfaces & Physical-Domain Ports
    let sysIf: i32 = self.iofIds[IofClass.SystemInterface as i32];
    let iofPort: i32 = self.iofIds[IofClass.Port as i32];
    ontoAddSubClass(op, sysIf, site);
    ontoAddSubClass(op, iofPort, sysIf);
    ontoAddSubClass(op, self.iofIds[IofClass.Pin as i32], iofPort);
    ontoAddSubClass(op, self.iofIds[IofClass.Flange as i32], iofPort);
    ontoAddSubClass(op, self.iofIds[IofClass.Terminal as i32], iofPort);

    let pElec: i32 = self.iofIds[IofClass.ElectricalPort as i32];
    let pTherm: i32 = self.iofIds[IofClass.ThermalPort as i32];
    let pRot: i32 = self.iofIds[IofClass.MechanicalRotationalPort as i32];
    let pTrans: i32 = self.iofIds[IofClass.MechanicalTranslationalPort as i32];
    let pHyd: i32 = self.iofIds[IofClass.HydraulicPort as i32];
    let pPneu: i32 = self.iofIds[IofClass.PneumaticPort as i32];
    let pSig: i32 = self.iofIds[IofClass.SignalPort as i32];
    ontoAddSubClass(op, pElec, iofPort);
    ontoAddSubClass(op, pTherm, iofPort);
    ontoAddSubClass(op, pRot, iofPort);
    ontoAddSubClass(op, pTrans, iofPort);
    ontoAddSubClass(op, pHyd, iofPort);
    ontoAddSubClass(op, pPneu, iofPort);
    ontoAddSubClass(op, pSig, iofPort);
    let domPorts: ptr<i32> = [pElec, pTherm, pRot, pTrans, pHyd, pPneu, pSig] as ptr<i32>;
    addPairwiseDisjoint(op, domPorts, 7);

    // 8. Specifications
    ontoAddSubClass(op, self.iofIds[IofClass.DesignSpecification as i32], gdc);
    ontoAddSubClass(op, self.iofIds[IofClass.RequirementSpecification as i32], gdc);

    // 9. Object properties & Domain/Range constraints
    let rConn: i32 = self.relIds[BfoRelation.ConnectedTo as i32];
    let rHasPart: i32 = self.relIds[BfoRelation.HasPart as i32];
    let rPartOf: i32 = self.relIds[BfoRelation.PartOf as i32];
    let rHasPartic: i32 = self.relIds[BfoRelation.HasParticipant as i32];
    let rBearer: i32 = self.relIds[BfoRelation.BearerOf as i32];
    let rInheres: i32 = self.relIds[BfoRelation.InheresIn as i32];
    let rRealizes: i32 = self.relIds[BfoRelation.Realizes as i32];
    let rOccTemp: i32 = self.relIds[BfoRelation.OccupiesTemporalRegion as i32];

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

  fn installManufacturingAxioms(self: ptr<BfoVocabulary>): void {
    if (self.mfgInstalled) return;
    if (!self.coreInstalled) self.installCoreAxioms();
    self.mfgInstalled = true;
    let op: usize = self.onto as usize;

    let bfoProc: i32 = self.bfoIds[BfoCategory.Process as i32];
    let bfoMat: i32 = self.bfoIds[BfoCategory.MaterialEntity as i32];
    let iofMatArt: i32 = self.iofIds[IofClass.MaterialArtifact as i32];
    let iofEngSys: i32 = self.iofIds[IofClass.EngineeredSystem as i32];
    let iofCap: i32 = self.iofIds[IofClass.Capability as i32];
    let iofReq: i32 = self.iofIds[IofClass.RequirementSpecification as i32];

    let ump: i32 = self.iofIds[IofClass.UnitManufacturingProcess as i32];
    let plan: i32 = self.iofIds[IofClass.ProcessPlan as i32];
    ontoAddSubClass(op, ump, bfoProc);
    ontoAddSubClass(op, plan, bfoProc);

    let pSub: i32 = self.iofIds[IofClass.SubtractiveProcess as i32];
    let pAdd: i32 = self.iofIds[IofClass.AdditiveProcess as i32];
    let pForm: i32 = self.iofIds[IofClass.FormingProcess as i32];
    let pJoin: i32 = self.iofIds[IofClass.JoiningProcess as i32];
    let pHeat: i32 = self.iofIds[IofClass.HeatTreatmentProcess as i32];
    let pInsp: i32 = self.iofIds[IofClass.InspectionProcess as i32];
    ontoAddSubClass(op, pSub, ump);
    ontoAddSubClass(op, pAdd, ump);
    ontoAddSubClass(op, pForm, ump);
    ontoAddSubClass(op, pJoin, ump);
    ontoAddSubClass(op, pHeat, ump);
    ontoAddSubClass(op, pInsp, ump);
    let mfgProcs: ptr<i32> = [pSub, pAdd, pForm, pJoin, pHeat, pInsp] as ptr<i32>;
    addPairwiseDisjoint(op, mfgProcs, 6);

    let wp: i32 = self.iofIds[IofClass.Workpiece as i32];
    let raw: i32 = self.iofIds[IofClass.RawMaterial as i32];
    let res: i32 = self.iofIds[IofClass.ManufacturingResource as i32];
    let cons: i32 = self.iofIds[IofClass.Consumable as i32];
    let waste: i32 = self.iofIds[IofClass.WasteStream as i32];
    ontoAddSubClass(op, wp, iofMatArt);
    ontoAddSubClass(op, raw, bfoMat);
    ontoAddSubClass(op, res, iofEngSys);
    ontoAddSubClass(op, cons, bfoMat);
    ontoAddSubClass(op, waste, bfoMat);

    ontoAddSubClass(op, self.iofIds[IofClass.MachineTool as i32], res);
    ontoAddSubClass(op, self.iofIds[IofClass.CuttingTool as i32], res);
    ontoAddSubClass(op, self.iofIds[IofClass.AdditiveSystem as i32], res);
    ontoAddSubClass(op, self.iofIds[IofClass.Furnace as i32], res);
    ontoAddSubClass(op, self.iofIds[IofClass.Fixture as i32], res);

    let env: i32 = self.iofIds[IofClass.CapabilityEnvelope as i32];
    let qualSpec: i32 = self.iofIds[IofClass.QualitySpecification as i32];
    ontoAddSubClass(op, env, iofCap);
    ontoAddSubClass(op, qualSpec, iofReq);

    let rIn: i32 = self.relIds[BfoRelation.TransformsInput as i32];
    let rOut: i32 = self.relIds[BfoRelation.ProducesOutput as i32];
    let rRes: i32 = self.relIds[BfoRelation.UsesResource as i32];
    let rMat: i32 = self.relIds[BfoRelation.UsesMaterial as i32];
    let rEnv: i32 = self.relIds[BfoRelation.HasEnvelope as i32];
    let rStep: i32 = self.relIds[BfoRelation.HasStep as i32];
    let rQif: i32 = self.relIds[BfoRelation.VerifiedByQif as i32];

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

  fn isContinuant(self: ptr<BfoVocabulary>, clsId: BfoTermId): bool {
    return ontoIsSubtype(self.onto as usize, clsId as i32, self.bfoIds[BfoCategory.Continuant as i32]);
  }

  fn isOccurrent(self: ptr<BfoVocabulary>, clsId: BfoTermId): bool {
    return ontoIsSubtype(self.onto as usize, clsId as i32, self.bfoIds[BfoCategory.Occurrent as i32]);
  }
}

// ============================================================================
// 2. Manufacturing SHACL Suite (manufacturing_shacl.ts)
// ============================================================================

export struct MfgShaclSuite {
  validator: ptr<ShaclValidator>;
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

  fn create(validator: ptr<ShaclValidator>): ptr<MfgShaclSuite> {
    let sv: ptr<ShaclValidator> = (validator as usize) != 0 ? validator : ShaclValidator.create(0 as ptr<OntologyModel>);
    let m: ptr<MfgShaclSuite> = stdAlloc(sizeof(MfgShaclSuite) as i32) as ptr<MfgShaclSuite>;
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

  fn addToleranceBound(
    self: ptr<MfgShaclSuite>,
    targetClass: TermId,
    minMm: f64,
    maxMm: f64,
    severity: ShaclSeverity
  ): void {
    self.validator.addRange(targetClass, self.propToleranceMinMm, ShaclConstraint.MinInclusive, minMm, severity);
    self.validator.addRange(targetClass, self.propToleranceMinMm, ShaclConstraint.MaxInclusive, maxMm, severity);
  }

  fn addProcessCapabilityCheck(
    self: ptr<MfgShaclSuite>,
    targetClass: TermId,
    maxRoughnessUm: f64,
    maxPowerKw: f64,
    maxTempK: f64,
    severity: ShaclSeverity
  ): void {
    if (maxRoughnessUm > 0.0) {
      self.validator.addRange(targetClass, self.propRoughnessMinUm, ShaclConstraint.MaxInclusive, maxRoughnessUm, severity);
    }
    if (maxPowerKw > 0.0) {
      self.validator.addRange(targetClass, self.propMaxPowerKw, ShaclConstraint.MaxInclusive, maxPowerKw, severity);
    }
    if (maxTempK > 0.0) {
      self.validator.addRange(targetClass, self.propMaxTempK, ShaclConstraint.MaxInclusive, maxTempK, severity);
    }
  }

  fn validate(self: ptr<MfgShaclSuite>): ptr<ValidationReport> {
    return self.validator.validate();
  }
}

// ============================================================================
// 3. Dense Integer & Bitwise SWRL Rule Engine (swrl_int_engine.ts)
// ============================================================================

export enum SwrlIntAtomKind {
  ClassAtom = 0,
  IndividualPropertyAtom = 1,
  DataPropertyAtom = 2,
  SameIndividualAtom = 3,
  DifferentIndividualsAtom = 4,
  BuiltInAtom = 5,
}

export enum SwrlIntBuiltIn {
  Add = 0,
  Subtract = 1,
  Multiply = 2,
  Divide = 3,
  Mod = 4,
  BitAnd = 5,
  BitOr = 6,
  BitXor = 7,
  BitShl = 8,
  BitShr = 9,
  Equal = 10,
  NotEqual = 11,
  LessThan = 12,
  LessThanOrEqual = 13,
  GreaterThan = 14,
  GreaterThanOrEqual = 15,
}

export struct SwrlIntAtom {
  kind: SwrlIntAtomKind;
  builtIn: SwrlIntBuiltIn;
  predOrClass: i32; // positive SwrlTermId
  arg1: i32;        // >0 = term ID, <0 = variable -(slot + 1)
  arg2: i32;        // >0 = term ID or inline i32, <0 = variable -(slot + 1)
  arg3: i32;        // >0 = term ID or inline i32, <0 = variable -(slot + 1)
  arg2IsImm: bool;  // true if arg2 is an immediate i32 literal (for data/builtin ops)
  arg3IsImm: bool;  // true if arg3 is an immediate i32 literal (for builtin ops)
}

export struct SwrlIntRule {
  bodyStart: i32;
  bodyLen: i32;
  headStart: i32;
  headLen: i32;
}

@no_gc
export fn swrlIntVar(slot: i32): i32 {
  return -(slot + 1);
}

@no_gc
export fn swrlIntEvalBuiltInOp(op: SwrlIntBuiltIn, a: i32, b: i32, outOk: ptr<u8>): i32 {
  outOk[0] = 1 as u8;
  let res: i32 = 0;
  match (op) {
    Add => { res = a + b; },
    Subtract => { res = a - b; },
    Multiply => { res = a * b; },
    Divide => {
      if (b == 0) { outOk[0] = 0 as u8; res = 0; }
      else { res = a / b; }
    },
    Mod => {
      if (b == 0) { outOk[0] = 0 as u8; res = 0; }
      else { res = a % b; }
    },
    BitAnd => { res = a & b; },
    BitOr => { res = a | b; },
    BitXor => { res = a ^ b; },
    BitShl => { res = a << (b & 31); },
    BitShr => { res = a >> (b & 31); },
    Equal => { res = a == b ? 1 : 0; },
    NotEqual => { res = a != b ? 1 : 0; },
    LessThan => { res = a < b ? 1 : 0; },
    LessThanOrEqual => { res = a <= b ? 1 : 0; },
    GreaterThan => { res = a > b ? 1 : 0; },
    GreaterThanOrEqual => { res = a >= b ? 1 : 0; },
  }
  return res;
}

@no_gc
function swrlIsComparisonBuiltIn(op: SwrlIntBuiltIn): bool {
  return op == SwrlIntBuiltIn.Equal ||
    op == SwrlIntBuiltIn.NotEqual ||
    op == SwrlIntBuiltIn.LessThan ||
    op == SwrlIntBuiltIn.LessThanOrEqual ||
    op == SwrlIntBuiltIn.GreaterThan ||
    op == SwrlIntBuiltIn.GreaterThanOrEqual;
}

struct SwrlIntRowBuffer {
  width: i32;
  curRows: ptr<i32>;
  curCap: i32;
  curCount: i32;
  nextRows: ptr<i32>;
  nextCap: i32;
  nextCount: i32;

  fn create(width: i32, initCap: i32): ptr<SwrlIntRowBuffer> {
    let w: i32 = width > 1 ? width : 1;
    let c: i32 = initCap > 16 ? initCap : 32;
    let b: ptr<SwrlIntRowBuffer> = stdAlloc(sizeof(SwrlIntRowBuffer) as i32) as ptr<SwrlIntRowBuffer>;
    b.width = w;
    b.curCap = c;
    b.nextCap = c;
    b.curRows = stdAlloc(c * w * 4) as ptr<i32>;
    b.nextRows = stdAlloc(c * w * 4) as ptr<i32>;
    b.curCount = 1;
    b.nextCount = 0;
    for (let i: i32 = 0; i < w; i += 1) b.curRows[i] = 0;
    return b;
  }

  fn ensureNextCap(self: ptr<SwrlIntRowBuffer>): void {
    if (self.nextCount < self.nextCap) return;
    let nc: i32 = self.nextCap * 2;
    let nr: ptr<i32> = stdAlloc(nc * self.width * 4) as ptr<i32>;
    let total: i32 = self.nextCount * self.width;
    for (let i: i32 = 0; i < total; i += 1) nr[i] = self.nextRows[i];
    self.nextRows = nr;
    self.nextCap = nc;
  }

  fn appendCopy(self: ptr<SwrlIntRowBuffer>, srcRow: i32): void {
    self.ensureNextCap();
    let w: i32 = self.width;
    let sOff: i32 = srcRow * w;
    let dOff: i32 = self.nextCount * w;
    for (let k: i32 = 0; k < w; k += 1) self.nextRows[dOff + k] = self.curRows[sOff + k];
    self.nextCount += 1;
  }

  fn appendCopy1(self: ptr<SwrlIntRowBuffer>, srcRow: i32, col1: i32, val1: i32): void {
    self.ensureNextCap();
    let w: i32 = self.width;
    let sOff: i32 = srcRow * w;
    let dOff: i32 = self.nextCount * w;
    for (let k: i32 = 0; k < w; k += 1) self.nextRows[dOff + k] = self.curRows[sOff + k];
    self.nextRows[dOff + col1] = val1;
    self.nextCount += 1;
  }

  fn appendCopy2(self: ptr<SwrlIntRowBuffer>, srcRow: i32, col1: i32, val1: i32, col2: i32, val2: i32): void {
    self.ensureNextCap();
    let w: i32 = self.width;
    let sOff: i32 = srcRow * w;
    let dOff: i32 = self.nextCount * w;
    for (let k: i32 = 0; k < w; k += 1) self.nextRows[dOff + k] = self.curRows[sOff + k];
    self.nextRows[dOff + col1] = val1;
    self.nextRows[dOff + col2] = val2;
    self.nextCount += 1;
  }

  fn commitStep(self: ptr<SwrlIntRowBuffer>): i32 {
    let tmpR: ptr<i32> = self.curRows;
    let tmpC: i32 = self.curCap;
    self.curRows = self.nextRows;
    self.curCap = self.nextCap;
    self.curCount = self.nextCount;
    self.nextRows = tmpR;
    self.nextCap = tmpC;
    self.nextCount = 0;
    return self.curCount;
  }
}

export struct SwrlIntEngine {
  interner: ptr<StringInterner>;
  scratch: ptr<ScratchPool>;
  maxVars: i32;

  // Class assertions (SoA)
  clsIds: ptr<i32>;
  clsInds: ptr<i32>;
  clsCount: i32;
  clsCap: i32;

  // Object property edges (SoA)
  objSubj: ptr<i32>;
  objPred: ptr<i32>;
  objObj: ptr<i32>;
  objCount: i32;
  objCap: i32;

  // Integer data property assertions (SoA)
  dataSubj: ptr<i32>;
  dataPred: ptr<i32>;
  dataVal: ptr<i32>;
  dataCount: i32;
  dataCap: i32;

  // Same/Different individual pairs
  sameA: ptr<i32>;
  sameB: ptr<i32>;
  sameCount: i32;
  diffA: ptr<i32>;
  diffB: ptr<i32>;
  diffCount: i32;
  pairCap: i32;

  // SoA Rules & Atoms pool
  atomKind: ptr<i32>;
  atomBuiltIn: ptr<i32>;
  atomPred: ptr<i32>;
  atomArg1: ptr<i32>;
  atomArg2: ptr<i32>;
  atomArg3: ptr<i32>;
  atomArg2Imm: ptr<u8>;
  atomArg3Imm: ptr<u8>;
  atomRuleId: ptr<i32>;
  atomIsHead: ptr<u8>;
  atomCount: i32;
  atomCap: i32;
  ruleCount: i32;

  okFlag: ptr<u8>;

  fn create(maxVars: i32): ptr<SwrlIntEngine> {
    let e: ptr<SwrlIntEngine> = stdAlloc(sizeof(SwrlIntEngine) as i32) as ptr<SwrlIntEngine>;
    e.interner = stringInternerNew(0, 256, 8192) as ptr<StringInterner>;
    e.scratch = scratchPoolNew(8192);
    e.maxVars = maxVars > 1 ? maxVars : 16;

    e.clsCap = 256;
    e.clsCount = 0;
    e.clsIds = stdAlloc(e.clsCap * 4) as ptr<i32>;
    e.clsInds = stdAlloc(e.clsCap * 4) as ptr<i32>;

    e.objCap = 256;
    e.objCount = 0;
    e.objSubj = stdAlloc(e.objCap * 4) as ptr<i32>;
    e.objPred = stdAlloc(e.objCap * 4) as ptr<i32>;
    e.objObj = stdAlloc(e.objCap * 4) as ptr<i32>;

    e.dataCap = 256;
    e.dataCount = 0;
    e.dataSubj = stdAlloc(e.dataCap * 4) as ptr<i32>;
    e.dataPred = stdAlloc(e.dataCap * 4) as ptr<i32>;
    e.dataVal = stdAlloc(e.dataCap * 4) as ptr<i32>;

    e.pairCap = 64;
    e.sameCount = 0;
    e.sameA = stdAlloc(e.pairCap * 4) as ptr<i32>;
    e.sameB = stdAlloc(e.pairCap * 4) as ptr<i32>;
    e.diffCount = 0;
    e.diffA = stdAlloc(e.pairCap * 4) as ptr<i32>;
    e.diffB = stdAlloc(e.pairCap * 4) as ptr<i32>;

    e.atomCap = 256;
    e.atomCount = 0;
    e.atomKind = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomBuiltIn = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomPred = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomArg1 = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomArg2 = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomArg3 = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomArg2Imm = stdAlloc(e.atomCap) as ptr<u8>;
    e.atomArg3Imm = stdAlloc(e.atomCap) as ptr<u8>;
    e.atomRuleId = stdAlloc(e.atomCap * 4) as ptr<i32>;
    e.atomIsHead = stdAlloc(e.atomCap) as ptr<u8>;
    e.ruleCount = 0;
    e.okFlag = stdAlloc(8) as ptr<u8>;
    return e;
  }

  fn intern(self: ptr<SwrlIntEngine>, sPtr: usize, sLen: i32): SwrlTermId {
    let raw: i32 = stringInternerIntern(self.interner as usize, sPtr, sLen);
    return (raw >= 0 ? raw + 1 : 0) as SwrlTermId;
  }

  fn hasClassAssertion(self: ptr<SwrlIntEngine>, clsId: i32, indId: i32): bool {
    for (let i: i32 = 0; i < self.clsCount; i += 1) {
      if (self.clsIds[i] == clsId && self.clsInds[i] == indId) return true;
    }
    return false;
  }

  fn addClassAssertion(self: ptr<SwrlIntEngine>, clsId: i32, indId: i32): bool {
    if (clsId <= 0 || indId <= 0) return false;
    if (self.hasClassAssertion(clsId, indId)) return false;
    if (self.clsCount >= self.clsCap) {
      let nc: i32 = self.clsCap * 2;
      let nC: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nI: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.clsCount; i += 1) { nC[i] = self.clsIds[i]; nI[i] = self.clsInds[i]; }
      self.clsIds = nC;
      self.clsInds = nI;
      self.clsCap = nc;
    }
    self.clsIds[self.clsCount] = clsId;
    self.clsInds[self.clsCount] = indId;
    self.clsCount += 1;
    return true;
  }

  fn hasObjectAssertion(self: ptr<SwrlIntEngine>, subj: i32, pred: i32, obj: i32): bool {
    for (let i: i32 = 0; i < self.objCount; i += 1) {
      if (self.objSubj[i] == subj && self.objPred[i] == pred && self.objObj[i] == obj) return true;
    }
    return false;
  }

  fn addObjectAssertion(self: ptr<SwrlIntEngine>, subj: i32, pred: i32, obj: i32): bool {
    if (subj <= 0 || pred <= 0 || obj <= 0) return false;
    if (self.hasObjectAssertion(subj, pred, obj)) return false;
    if (self.objCount >= self.objCap) {
      let nc: i32 = self.objCap * 2;
      let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.objCount; i += 1) { nS[i] = self.objSubj[i]; nP[i] = self.objPred[i]; nO[i] = self.objObj[i]; }
      self.objSubj = nS;
      self.objPred = nP;
      self.objObj = nO;
      self.objCap = nc;
    }
    self.objSubj[self.objCount] = subj;
    self.objPred[self.objCount] = pred;
    self.objObj[self.objCount] = obj;
    self.objCount += 1;
    return true;
  }

  fn hasDataAssertion(self: ptr<SwrlIntEngine>, subj: i32, pred: i32, val: i32): bool {
    for (let i: i32 = 0; i < self.dataCount; i += 1) {
      if (self.dataSubj[i] == subj && self.dataPred[i] == pred && self.dataVal[i] == val) return true;
    }
    return false;
  }

  fn addDataAssertion(self: ptr<SwrlIntEngine>, subj: i32, pred: i32, val: i32): bool {
    if (subj <= 0 || pred <= 0) return false;
    if (self.hasDataAssertion(subj, pred, val)) return false;
    if (self.dataCount >= self.dataCap) {
      let nc: i32 = self.dataCap * 2;
      let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nV: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.dataCount; i += 1) { nS[i] = self.dataSubj[i]; nP[i] = self.dataPred[i]; nV[i] = self.dataVal[i]; }
      self.dataSubj = nS;
      self.dataPred = nP;
      self.dataVal = nV;
      self.dataCap = nc;
    }
    self.dataSubj[self.dataCount] = subj;
    self.dataPred[self.dataCount] = pred;
    self.dataVal[self.dataCount] = val;
    self.dataCount += 1;
    return true;
  }

  fn addSameIndividual(self: ptr<SwrlIntEngine>, a: i32, b: i32): void {
    if (self.sameCount >= self.pairCap) return;
    self.sameA[self.sameCount] = a;
    self.sameB[self.sameCount] = b;
    self.sameCount += 1;
  }

  fn addDifferentIndividuals(self: ptr<SwrlIntEngine>, a: i32, b: i32): void {
    if (self.diffCount >= self.pairCap) return;
    self.diffA[self.diffCount] = a;
    self.diffB[self.diffCount] = b;
    self.diffCount += 1;
  }

  fn isSameInd(self: ptr<SwrlIntEngine>, a: i32, b: i32): bool {
    if (a == b) return true;
    for (let i: i32 = 0; i < self.sameCount; i += 1) {
      if ((self.sameA[i] == a && self.sameB[i] == b) || (self.sameA[i] == b && self.sameB[i] == a)) return true;
    }
    return false;
  }

  fn isDiffInd(self: ptr<SwrlIntEngine>, a: i32, b: i32): bool {
    if (self.isSameInd(a, b)) return false;
    for (let i: i32 = 0; i < self.diffCount; i += 1) {
      if ((self.diffA[i] == a && self.diffB[i] == b) || (self.diffA[i] == b && self.diffB[i] == a)) return true;
    }
    return a != b;
  }

  fn ensureAtomCap(self: ptr<SwrlIntEngine>): void {
    if (self.atomCount < self.atomCap) return;
    let nc: i32 = self.atomCap * 2;
    let nK: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nB: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nA1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nA2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nA3: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nI2: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nI3: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nR: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nH: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    for (let i: i32 = 0; i < self.atomCount; i += 1) {
      nK[i] = self.atomKind[i];
      nB[i] = self.atomBuiltIn[i];
      nP[i] = self.atomPred[i];
      nA1[i] = self.atomArg1[i];
      nA2[i] = self.atomArg2[i];
      nA3[i] = self.atomArg3[i];
      nI2[i] = self.atomArg2Imm[i];
      nI3[i] = self.atomArg3Imm[i];
      nR[i] = self.atomRuleId[i];
      nH[i] = self.atomIsHead[i];
    }
    self.atomKind = nK;
    self.atomBuiltIn = nB;
    self.atomPred = nP;
    self.atomArg1 = nA1;
    self.atomArg2 = nA2;
    self.atomArg3 = nA3;
    self.atomArg2Imm = nI2;
    self.atomArg3Imm = nI3;
    self.atomRuleId = nR;
    self.atomIsHead = nH;
    self.atomCap = nc;
  }

  fn pushAtomFields(
    self: ptr<SwrlIntEngine>,
    ruleId: i32,
    isHead: bool,
    kind: SwrlIntAtomKind,
    builtIn: SwrlIntBuiltIn,
    pred: i32,
    arg1: i32,
    arg2: i32,
    arg3: i32,
    arg2IsImm: bool,
    arg3IsImm: bool
  ): i32 {
    self.ensureAtomCap();
    let idx: i32 = self.atomCount;
    self.atomKind[idx] = kind as i32;
    self.atomBuiltIn[idx] = builtIn as i32;
    self.atomPred[idx] = pred;
    self.atomArg1[idx] = arg1;
    self.atomArg2[idx] = arg2;
    self.atomArg3[idx] = arg3;
    self.atomArg2Imm[idx] = (arg2IsImm ? 1 : 0) as u8;
    self.atomArg3Imm[idx] = (arg3IsImm ? 1 : 0) as u8;
    self.atomRuleId[idx] = ruleId;
    self.atomIsHead[idx] = (isHead ? 1 : 0) as u8;
    self.atomCount = idx + 1;
    return idx;
  }

  fn beginRule(self: ptr<SwrlIntEngine>): i32 {
    let rid: i32 = self.ruleCount;
    self.ruleCount = rid + 1;
    return rid;
  }

  fn addBodyClass(self: ptr<SwrlIntEngine>, ruleId: i32, clsId: i32, arg1: i32): void {
    self.pushAtomFields(ruleId, false, SwrlIntAtomKind.ClassAtom, SwrlIntBuiltIn.Add, clsId, arg1, 0, 0, false, false);
  }

  fn addBodyObjProp(self: ptr<SwrlIntEngine>, ruleId: i32, predId: i32, arg1: i32, arg2: i32): void {
    self.pushAtomFields(ruleId, false, SwrlIntAtomKind.IndividualPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, false, false);
  }

  fn addBodyDataProp(self: ptr<SwrlIntEngine>, ruleId: i32, predId: i32, arg1: i32, arg2: i32, arg2IsImm: bool): void {
    self.pushAtomFields(ruleId, false, SwrlIntAtomKind.DataPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, arg2IsImm, false);
  }

  fn addBodyBuiltIn(
    self: ptr<SwrlIntEngine>,
    ruleId: i32,
    op: SwrlIntBuiltIn,
    arg1: i32,
    arg2: i32,
    arg3: i32,
    arg2IsImm: bool,
    arg3IsImm: bool
  ): void {
    self.pushAtomFields(ruleId, false, SwrlIntAtomKind.BuiltInAtom, op, 0, arg1, arg2, arg3, arg2IsImm, arg3IsImm);
  }

  fn addHeadClass(self: ptr<SwrlIntEngine>, ruleId: i32, clsId: i32, arg1: i32): void {
    self.pushAtomFields(ruleId, true, SwrlIntAtomKind.ClassAtom, SwrlIntBuiltIn.Add, clsId, arg1, 0, 0, false, false);
  }

  fn addHeadObjProp(self: ptr<SwrlIntEngine>, ruleId: i32, predId: i32, arg1: i32, arg2: i32): void {
    self.pushAtomFields(ruleId, true, SwrlIntAtomKind.IndividualPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, false, false);
  }

  fn addHeadDataProp(self: ptr<SwrlIntEngine>, ruleId: i32, predId: i32, arg1: i32, arg2: i32, arg2IsImm: bool): void {
    self.pushAtomFields(ruleId, true, SwrlIntAtomKind.DataPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, arg2IsImm, false);
  }

  fn addRule(self: ptr<SwrlIntEngine>, body: ptr<SwrlIntAtom>, bodyLen: i32, head: ptr<SwrlIntAtom>, headLen: i32): i32 {
    let rid: i32 = self.beginRule();
    let stride: i32 = sizeof(SwrlIntAtom) as i32;
    for (let i: i32 = 0; i < bodyLen; i += 1) {
      let a: ptr<SwrlIntAtom> = ((body as usize) + ((i * stride) as usize)) as ptr<SwrlIntAtom>;
      self.pushAtomFields(rid, false, a.kind, a.builtIn, a.predOrClass, a.arg1, a.arg2, a.arg3, a.arg2IsImm, a.arg3IsImm);
    }
    for (let i: i32 = 0; i < headLen; i += 1) {
      let a: ptr<SwrlIntAtom> = ((head as usize) + ((i * stride) as usize)) as ptr<SwrlIntAtom>;
      self.pushAtomFields(rid, true, a.kind, a.builtIn, a.predOrClass, a.arg1, a.arg2, a.arg3, a.arg2IsImm, a.arg3IsImm);
    }
    return rid;
  }

  fn estimateAtomSlotCost(self: ptr<SwrlIntEngine>, atomIdx: i32, boundMask: ptr<u8>): i32 {
    let kind: SwrlIntAtomKind = self.atomKind[atomIdx] as SwrlIntAtomKind;
    let builtIn: SwrlIntBuiltIn = self.atomBuiltIn[atomIdx] as SwrlIntBuiltIn;
    let predOrClass: i32 = self.atomPred[atomIdx];
    let arg1: i32 = self.atomArg1[atomIdx];
    let arg2: i32 = self.atomArg2[atomIdx];
    let arg3: i32 = self.atomArg3[atomIdx];
    let arg2IsImm: bool = self.atomArg2Imm[atomIdx] != (0 as u8);
    let arg3IsImm: bool = self.atomArg3Imm[atomIdx] != (0 as u8);
    let cost: i32 = 1000000;
    match (kind) {
      ClassAtom => {
        let v: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
        if (v < 0 || (v < self.maxVars && boundMask[v] != (0 as u8))) {
          cost = 1;
        } else {
          let card: i32 = 0;
          for (let i: i32 = 0; i < self.clsCount; i += 1) {
            if (self.clsIds[i] == predOrClass) card += 1;
          }
          cost = 2 + card;
        }
      },
      IndividualPropertyAtom => {
        let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
        let v2: i32 = arg2 < 0 ? ((-arg2) - 1) : -1;
        let b1: bool = v1 < 0 || (v1 < self.maxVars && boundMask[v1] != (0 as u8));
        let b2: bool = v2 < 0 || (v2 < self.maxVars && boundMask[v2] != (0 as u8));
        if (b1 && b2) cost = 1;
        else if (b1 || b2) cost = 10;
        else cost = 50 + self.objCount;
      },
      DataPropertyAtom => {
        let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
        let v2: i32 = (!arg2IsImm && arg2 < 0) ? ((-arg2) - 1) : -1;
        let b1: bool = v1 < 0 || (v1 < self.maxVars && boundMask[v1] != (0 as u8));
        let b2: bool = arg2IsImm || v2 < 0 || (v2 < self.maxVars && boundMask[v2] != (0 as u8));
        if (b1 && b2) cost = 1;
        else if (b1) cost = 8;
        else cost = 40 + self.dataCount;
      },
      SameIndividualAtom => {
        let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
        let v2: i32 = arg2 < 0 ? ((-arg2) - 1) : -1;
        let b1: bool = v1 < 0 || (v1 < self.maxVars && boundMask[v1] != (0 as u8));
        let b2: bool = v2 < 0 || (v2 < self.maxVars && boundMask[v2] != (0 as u8));
        cost = (b1 && b2) ? 0 : 1000000;
      },
      DifferentIndividualsAtom => {
        let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
        let v2: i32 = arg2 < 0 ? ((-arg2) - 1) : -1;
        let b1: bool = v1 < 0 || (v1 < self.maxVars && boundMask[v1] != (0 as u8));
        let b2: bool = v2 < 0 || (v2 < self.maxVars && boundMask[v2] != (0 as u8));
        cost = (b1 && b2) ? 0 : 1000000;
      },
      BuiltInAtom => {
        if (swrlIsComparisonBuiltIn(builtIn)) {
          let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
          let v2: i32 = (!arg2IsImm && arg2 < 0) ? ((-arg2) - 1) : -1;
          let b1: bool = v1 < 0 || (v1 < self.maxVars && boundMask[v1] != (0 as u8));
          let b2: bool = arg2IsImm || v2 < 0 || (v2 < self.maxVars && boundMask[v2] != (0 as u8));
          cost = (b1 && b2) ? 0 : 1000000;
        } else {
          let v2: i32 = (!arg2IsImm && arg2 < 0) ? ((-arg2) - 1) : -1;
          let v3: i32 = (!arg3IsImm && arg3 < 0) ? ((-arg3) - 1) : -1;
          let b2: bool = arg2IsImm || v2 < 0 || (v2 < self.maxVars && boundMask[v2] != (0 as u8));
          let b3: bool = arg3IsImm || v3 < 0 || (v3 < self.maxVars && boundMask[v3] != (0 as u8));
          cost = (b2 && b3) ? 0 : 1000000;
        }
      },
    }
    return cost;
  }

  fn markBoundFromSlot(self: ptr<SwrlIntEngine>, atomIdx: i32, boundMask: ptr<u8>): void {
    let kind: SwrlIntAtomKind = self.atomKind[atomIdx] as SwrlIntAtomKind;
    let builtIn: SwrlIntBuiltIn = self.atomBuiltIn[atomIdx] as SwrlIntBuiltIn;
    let arg1: i32 = self.atomArg1[atomIdx];
    let arg2: i32 = self.atomArg2[atomIdx];
    let arg2IsImm: bool = self.atomArg2Imm[atomIdx] != (0 as u8);
    if (kind == SwrlIntAtomKind.ClassAtom) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < self.maxVars) boundMask[v] = 1 as u8; }
    } else if (kind == SwrlIntAtomKind.IndividualPropertyAtom) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < self.maxVars) boundMask[v] = 1 as u8; }
      if (arg2 < 0) { let v: i32 = (-arg2) - 1; if (v < self.maxVars) boundMask[v] = 1 as u8; }
    } else if (kind == SwrlIntAtomKind.DataPropertyAtom) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < self.maxVars) boundMask[v] = 1 as u8; }
      if (!arg2IsImm && arg2 < 0) { let v: i32 = (-arg2) - 1; if (v < self.maxVars) boundMask[v] = 1 as u8; }
    } else if (kind == SwrlIntAtomKind.BuiltInAtom && !swrlIsComparisonBuiltIn(builtIn)) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < self.maxVars) boundMask[v] = 1 as u8; }
    }
  }

  fn evalAtomIndices(
    self: ptr<SwrlIntEngine>,
    atomIndices: ptr<i32>,
    bodyLen: i32,
    outRows: ptr<i32>,
    maxOutRows: i32
  ): i32 {
    if (bodyLen <= 0) return 1;
    let w: i32 = self.maxVars;
    let buf: ptr<SwrlIntRowBuffer> = SwrlIntRowBuffer.create(w, 32);

    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let used: ptr<u8> = sc.allocU8(bodyLen);
      let order: ptr<i32> = sc.allocI32(bodyLen);
      let boundMask: ptr<u8> = sc.allocU8(w);
      let stepBound: ptr<u8> = sc.allocU8(w);
      for (let i: i32 = 0; i < bodyLen; i += 1) used[i] = 0 as u8;
      for (let i: i32 = 0; i < w; i += 1) {
        boundMask[i] = 0 as u8;
        stepBound[i] = 0 as u8;
      }

      for (let step: i32 = 0; step < bodyLen; step += 1) {
        let bestIdx: i32 = -1;
        let bestCost: i32 = 10000000;
        for (let i: i32 = 0; i < bodyLen; i += 1) {
          if (used[i] != (0 as u8)) continue;
          let c: i32 = self.estimateAtomSlotCost(atomIndices[i], boundMask);
          if (bestIdx < 0 || c < bestCost) {
            bestCost = c;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) bestIdx = 0;
        used[bestIdx] = 1 as u8;
        order[step] = atomIndices[bestIdx];
        self.markBoundFromSlot(atomIndices[bestIdx], boundMask);
      }

      for (let step: i32 = 0; step < bodyLen; step += 1) {
        let rowCount: i32 = buf.curCount;
        if (rowCount == 0) break;
        let aIdx: i32 = order[step];
        let kind: SwrlIntAtomKind = self.atomKind[aIdx] as SwrlIntAtomKind;
        let builtIn: SwrlIntBuiltIn = self.atomBuiltIn[aIdx] as SwrlIntBuiltIn;
        let predOrClass: i32 = self.atomPred[aIdx];
        let arg1: i32 = self.atomArg1[aIdx];
        let arg2: i32 = self.atomArg2[aIdx];
        let arg3: i32 = self.atomArg3[aIdx];
        let arg2IsImm: bool = self.atomArg2Imm[aIdx] != (0 as u8);
        let arg3IsImm: bool = self.atomArg3Imm[aIdx] != (0 as u8);

        match (kind) {
          ClassAtom => {
            let isVar: bool = arg1 < 0;
            let col: i32 = isVar ? ((-arg1) - 1) : -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let bound: i32 = isVar ? buf.curRows[r * w + col] : arg1;
              if (bound != 0) {
                if (self.hasClassAssertion(predOrClass, bound)) buf.appendCopy(r);
              } else if (isVar) {
                for (let i: i32 = 0; i < self.clsCount; i += 1) {
                  if (self.clsIds[i] == predOrClass) buf.appendCopy1(r, col, self.clsInds[i]);
                }
              }
            }
          },
          IndividualPropertyAtom => {
            let sIsVar: bool = arg1 < 0;
            let oIsVar: bool = arg2 < 0;
            let sCol: i32 = sIsVar ? ((-arg1) - 1) : -1;
            let oCol: i32 = oIsVar ? ((-arg2) - 1) : -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let rOff: i32 = r * w;
              let sVal: i32 = sIsVar ? buf.curRows[rOff + sCol] : arg1;
              let oVal: i32 = oIsVar ? buf.curRows[rOff + oCol] : arg2;
              if (sVal != 0 && oVal != 0) {
                if (self.hasObjectAssertion(sVal, predOrClass, oVal)) buf.appendCopy(r);
              } else if (sVal != 0 && oIsVar) {
                for (let i: i32 = 0; i < self.objCount; i += 1) {
                  if (self.objPred[i] == predOrClass && self.objSubj[i] == sVal) buf.appendCopy1(r, oCol, self.objObj[i]);
                }
              } else if (oVal != 0 && sIsVar) {
                for (let i: i32 = 0; i < self.objCount; i += 1) {
                  if (self.objPred[i] == predOrClass && self.objObj[i] == oVal) buf.appendCopy1(r, sCol, self.objSubj[i]);
                }
              } else if (sIsVar && oIsVar) {
                let sameCol: bool = sCol == oCol;
                for (let i: i32 = 0; i < self.objCount; i += 1) {
                  if (self.objPred[i] != predOrClass) continue;
                  let sv: i32 = self.objSubj[i];
                  let ov: i32 = self.objObj[i];
                  if (sameCol) {
                    if (sv == ov) buf.appendCopy1(r, sCol, sv);
                  } else {
                    buf.appendCopy2(r, sCol, sv, oCol, ov);
                  }
                }
              }
            }
          },
          DataPropertyAtom => {
            let sIsVar: bool = arg1 < 0;
            let vIsVar: bool = (!arg2IsImm) && (arg2 < 0);
            let sCol: i32 = sIsVar ? ((-arg1) - 1) : -1;
            let vCol: i32 = vIsVar ? ((-arg2) - 1) : -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let rOff: i32 = r * w;
              let sVal: i32 = sIsVar ? buf.curRows[rOff + sCol] : arg1;
              let vVal: i32 = vIsVar ? buf.curRows[rOff + vCol] : arg2;
              if (sVal != 0 && (!vIsVar || (stepBound[vCol] != (0 as u8) && vVal != 0))) {
                if (self.hasDataAssertion(sVal, predOrClass, vVal)) buf.appendCopy(r);
              } else if (sVal != 0 && vIsVar) {
                for (let i: i32 = 0; i < self.dataCount; i += 1) {
                  if (self.dataPred[i] == predOrClass && self.dataSubj[i] == sVal) buf.appendCopy1(r, vCol, self.dataVal[i]);
                }
              } else if (sIsVar && !vIsVar) {
                for (let i: i32 = 0; i < self.dataCount; i += 1) {
                  if (self.dataPred[i] == predOrClass && self.dataVal[i] == arg2) buf.appendCopy1(r, sCol, self.dataSubj[i]);
                }
              } else if (sIsVar && vIsVar) {
                for (let i: i32 = 0; i < self.dataCount; i += 1) {
                  if (self.dataPred[i] == predOrClass) buf.appendCopy2(r, sCol, self.dataSubj[i], vCol, self.dataVal[i]);
                }
              }
            }
          },
          SameIndividualAtom => {
            let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
            let v2: i32 = arg2 < 0 ? ((-arg2) - 1) : -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let a: i32 = v1 >= 0 ? buf.curRows[r * w + v1] : arg1;
              let b: i32 = v2 >= 0 ? buf.curRows[r * w + v2] : arg2;
              if (a != 0 && b != 0 && self.isSameInd(a, b)) buf.appendCopy(r);
            }
          },
          DifferentIndividualsAtom => {
            let v1: i32 = arg1 < 0 ? ((-arg1) - 1) : -1;
            let v2: i32 = arg2 < 0 ? ((-arg2) - 1) : -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let a: i32 = v1 >= 0 ? buf.curRows[r * w + v1] : arg1;
              let b: i32 = v2 >= 0 ? buf.curRows[r * w + v2] : arg2;
              if (a != 0 && b != 0 && self.isDiffInd(a, b)) buf.appendCopy(r);
            }
          },
          BuiltInAtom => {
            let isCmp: bool = swrlIsComparisonBuiltIn(builtIn);
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let rOff: i32 = r * w;
              if (isCmp) {
                let a: i32 = arg1 < 0 ? buf.curRows[rOff + ((-arg1) - 1)] : arg1;
                let b: i32 = (!arg2IsImm && arg2 < 0) ? buf.curRows[rOff + ((-arg2) - 1)] : arg2;
                let res: i32 = swrlIntEvalBuiltInOp(builtIn, a, b, self.okFlag);
                if (self.okFlag[0] != (0 as u8) && res != 0) buf.appendCopy(r);
              } else {
                let a: i32 = (!arg2IsImm && arg2 < 0) ? buf.curRows[rOff + ((-arg2) - 1)] : arg2;
                let b: i32 = (!arg3IsImm && arg3 < 0) ? buf.curRows[rOff + ((-arg3) - 1)] : arg3;
                let outVal: i32 = swrlIntEvalBuiltInOp(builtIn, a, b, self.okFlag);
                if (self.okFlag[0] == (0 as u8)) continue;
                if (arg1 < 0) {
                  let outCol: i32 = (-arg1) - 1;
                  if (stepBound[outCol] != (0 as u8)) {
                    if (buf.curRows[rOff + outCol] == outVal) buf.appendCopy(r);
                  } else {
                    buf.appendCopy1(r, outCol, outVal);
                  }
                } else if (arg1 == outVal) {
                  buf.appendCopy(r);
                }
              }
            }
          },
        }
        self.markBoundFromSlot(aIdx, stepBound);
        if (buf.commitStep() == 0) break;
      }
    }

    let copyRows: i32 = buf.curCount < maxOutRows ? buf.curCount : maxOutRows;
    if ((outRows as usize) != 0 && copyRows > 0) {
      let total: i32 = copyRows * w;
      for (let i: i32 = 0; i < total; i += 1) outRows[i] = buf.curRows[i];
    }
    return buf.curCount;
  }

  fn evalFixpoint(self: ptr<SwrlIntEngine>, maxPasses: i32): i32 {
    let totalAdded: i32 = 0;
    let w: i32 = self.maxVars;
    let maxRows: i32 = 512;
    let rowBuf: ptr<i32> = stdAlloc(maxRows * w * 4) as ptr<i32>;
    let bodyIdxBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let headIdxBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;

    for (let pass: i32 = 0; pass < maxPasses; pass += 1) {
      let passAdded: i32 = 0;
      for (let ri: i32 = 0; ri < self.ruleCount; ri += 1) {
        let bLen: i32 = 0;
        let hLen: i32 = 0;
        for (let ai: i32 = 0; ai < self.atomCount; ai += 1) {
          if (self.atomRuleId[ai] != ri) continue;
          if (self.atomIsHead[ai] == (0 as u8)) {
            if (bLen < 64) { bodyIdxBuf[bLen] = ai; bLen += 1; }
          } else {
            if (hLen < 64) { headIdxBuf[hLen] = ai; hLen += 1; }
          }
        }
        let nRows: i32 = self.evalAtomIndices(bodyIdxBuf, bLen, rowBuf, maxRows);
        let limit: i32 = nRows < maxRows ? nRows : maxRows;
        for (let r: i32 = 0; r < limit; r += 1) {
          let rOff: i32 = r * w;
          for (let hi: i32 = 0; hi < hLen; hi += 1) {
            let haIdx: i32 = headIdxBuf[hi];
            let kind: SwrlIntAtomKind = self.atomKind[haIdx] as SwrlIntAtomKind;
            let pred: i32 = self.atomPred[haIdx];
            let a1: i32 = self.atomArg1[haIdx];
            let a2: i32 = self.atomArg2[haIdx];
            let a2Imm: bool = self.atomArg2Imm[haIdx] != (0 as u8);
            match (kind) {
              ClassAtom => {
                let ind: i32 = a1 < 0 ? rowBuf[rOff + ((-a1) - 1)] : a1;
                if (self.addClassAssertion(pred, ind)) passAdded += 1;
              },
              IndividualPropertyAtom => {
                let s: i32 = a1 < 0 ? rowBuf[rOff + ((-a1) - 1)] : a1;
                let o: i32 = a2 < 0 ? rowBuf[rOff + ((-a2) - 1)] : a2;
                if (self.addObjectAssertion(s, pred, o)) passAdded += 1;
              },
              DataPropertyAtom => {
                let s: i32 = a1 < 0 ? rowBuf[rOff + ((-a1) - 1)] : a1;
                let v: i32 = (!a2Imm && a2 < 0) ? rowBuf[rOff + ((-a2) - 1)] : a2;
                if (self.addDataAssertion(s, pred, v)) passAdded += 1;
              },
              SameIndividualAtom => {
                let a: i32 = a1 < 0 ? rowBuf[rOff + ((-a1) - 1)] : a1;
                let b: i32 = a2 < 0 ? rowBuf[rOff + ((-a2) - 1)] : a2;
                if (!self.isSameInd(a, b)) {
                  self.addSameIndividual(a, b);
                  passAdded += 1;
                }
              },
              _ => {},
            }
          }
        }
      }
      totalAdded += passAdded;
      if (passAdded == 0) break;
    }
    return totalAdded;
  }
}

// ============================================================================
// 4. Policy Store (policy_store.ts) — Compliance & RBAC Policy Engine
// ============================================================================

export enum PolicyKind {
  ComplianceShape = 0,
  RbacAccess = 1,
}

export enum PolicyRole {
  Viewer = 0,
  Engineer = 1,
  Reviewer = 2,
  Auditor = 3,
  Admin = 4,
}

export enum PolicyEffect {
  Deny = 0,
  Allow = 1,
}

export struct PolicyStore {
  count: i32;
  cap: i32;
  kinds: ptr<i32>;
  namePtrs: ptr<usize>;
  nameLens: ptr<i32>;
  stdRefPtrs: ptr<usize>;
  stdRefLens: ptr<i32>;
  targetClasses: ptr<i32>;
  paths: ptr<i32>;
  constraints: ptr<i32>;
  severities: ptr<i32>;
  minCounts: ptr<i32>;
  maxCounts: ptr<i32>;
  minVals: ptr<f64>;
  maxVals: ptr<f64>;
  minRoles: ptr<i32>;
  resourceIds: ptr<i32>;
  actionIds: ptr<i32>;
  effects: ptr<i32>;
  enabled: ptr<u8>;

  fn create(initCap: i32): ptr<PolicyStore> {
    let c: i32 = initCap > 8 ? initCap : 32;
    let ps: ptr<PolicyStore> = stdAlloc(sizeof(PolicyStore) as i32) as ptr<PolicyStore>;
    ps.count = 0;
    ps.cap = c;
    ps.kinds = stdAlloc(c * 4) as ptr<i32>;
    ps.namePtrs = stdAlloc(c * 8) as ptr<usize>;
    ps.nameLens = stdAlloc(c * 4) as ptr<i32>;
    ps.stdRefPtrs = stdAlloc(c * 8) as ptr<usize>;
    ps.stdRefLens = stdAlloc(c * 4) as ptr<i32>;
    ps.targetClasses = stdAlloc(c * 4) as ptr<i32>;
    ps.paths = stdAlloc(c * 4) as ptr<i32>;
    ps.constraints = stdAlloc(c * 4) as ptr<i32>;
    ps.severities = stdAlloc(c * 4) as ptr<i32>;
    ps.minCounts = stdAlloc(c * 4) as ptr<i32>;
    ps.maxCounts = stdAlloc(c * 4) as ptr<i32>;
    ps.minVals = stdAlloc(c * 8) as ptr<f64>;
    ps.maxVals = stdAlloc(c * 8) as ptr<f64>;
    ps.minRoles = stdAlloc(c * 4) as ptr<i32>;
    ps.resourceIds = stdAlloc(c * 4) as ptr<i32>;
    ps.actionIds = stdAlloc(c * 4) as ptr<i32>;
    ps.effects = stdAlloc(c * 4) as ptr<i32>;
    ps.enabled = stdAlloc(c) as ptr<u8>;
    return ps;
  }

  fn ensureCap(self: ptr<PolicyStore>): void {
    if (self.count < self.cap) return;
    let nc: i32 = self.cap * 2;
    let nK: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nNp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
    let nNl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
    let nSl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nTc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSe: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMx: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nXv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nMr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nRs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nEf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nEn: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    for (let i: i32 = 0; i < self.count; i += 1) {
      nK[i] = self.kinds[i];
      nNp[i] = self.namePtrs[i];
      nNl[i] = self.nameLens[i];
      nSp[i] = self.stdRefPtrs[i];
      nSl[i] = self.stdRefLens[i];
      nTc[i] = self.targetClasses[i];
      nPa[i] = self.paths[i];
      nCo[i] = self.constraints[i];
      nSe[i] = self.severities[i];
      nMn[i] = self.minCounts[i];
      nMx[i] = self.maxCounts[i];
      nMv[i] = self.minVals[i];
      nXv[i] = self.maxVals[i];
      nMr[i] = self.minRoles[i];
      nRs[i] = self.resourceIds[i];
      nAc[i] = self.actionIds[i];
      nEf[i] = self.effects[i];
      nEn[i] = self.enabled[i];
    }
    self.kinds = nK;
    self.namePtrs = nNp;
    self.nameLens = nNl;
    self.stdRefPtrs = nSp;
    self.stdRefLens = nSl;
    self.targetClasses = nTc;
    self.paths = nPa;
    self.constraints = nCo;
    self.severities = nSe;
    self.minCounts = nMn;
    self.maxCounts = nMx;
    self.minVals = nMv;
    self.maxVals = nXv;
    self.minRoles = nMr;
    self.resourceIds = nRs;
    self.actionIds = nAc;
    self.effects = nEf;
    self.enabled = nEn;
    self.cap = nc;
  }

  fn addComplianceRule(
    self: ptr<PolicyStore>,
    namePtr: usize,
    nameLen: i32,
    stdRefPtr: usize,
    stdRefLen: i32,
    targetClass: TermId,
    path: TermId,
    constraint: ShaclConstraint,
    minCount: i32,
    maxCount: i32,
    minVal: f64,
    maxVal: f64,
    severity: ShaclSeverity
  ): PolicyId {
    self.ensureCap();
    let idx: i32 = self.count;
    self.kinds[idx] = PolicyKind.ComplianceShape as i32;
    self.namePtrs[idx] = namePtr;
    self.nameLens[idx] = nameLen;
    self.stdRefPtrs[idx] = stdRefPtr;
    self.stdRefLens[idx] = stdRefLen;
    self.targetClasses[idx] = targetClass as i32;
    self.paths[idx] = path as i32;
    self.constraints[idx] = constraint as i32;
    self.severities[idx] = severity as i32;
    self.minCounts[idx] = minCount;
    self.maxCounts[idx] = maxCount;
    self.minVals[idx] = minVal;
    self.maxVals[idx] = maxVal;
    self.minRoles[idx] = 0;
    self.resourceIds[idx] = 0;
    self.actionIds[idx] = 0;
    self.effects[idx] = PolicyEffect.Allow as i32;
    self.enabled[idx] = 1 as u8;
    self.count = idx + 1;
    return idx as PolicyId;
  }

  fn addRbacRule(
    self: ptr<PolicyStore>,
    namePtr: usize,
    nameLen: i32,
    minRole: PolicyRole,
    resourceId: i32,
    actionId: i32,
    effect: PolicyEffect
  ): PolicyId {
    self.ensureCap();
    let idx: i32 = self.count;
    self.kinds[idx] = PolicyKind.RbacAccess as i32;
    self.namePtrs[idx] = namePtr;
    self.nameLens[idx] = nameLen;
    self.stdRefPtrs[idx] = 0;
    self.stdRefLens[idx] = 0;
    self.targetClasses[idx] = 0;
    self.paths[idx] = 0;
    self.constraints[idx] = 0;
    self.severities[idx] = 0;
    self.minCounts[idx] = 0;
    self.maxCounts[idx] = 0;
    self.minVals[idx] = 0.0;
    self.maxVals[idx] = 0.0;
    self.minRoles[idx] = minRole as i32;
    self.resourceIds[idx] = resourceId;
    self.actionIds[idx] = actionId;
    self.effects[idx] = effect as i32;
    self.enabled[idx] = 1 as u8;
    self.count = idx + 1;
    return idx as PolicyId;
  }

  fn setEnabled(self: ptr<PolicyStore>, id: PolicyId, isEnabled: bool): void {
    let idx: i32 = id as i32;
    if (idx < 0 || idx >= self.count) return;
    self.enabled[idx] = (isEnabled ? 1 : 0) as u8;
  }

  fn isEnabled(self: ptr<PolicyStore>, id: PolicyId): bool {
    let idx: i32 = id as i32;
    if (idx < 0 || idx >= self.count) return false;
    return self.enabled[idx] != (0 as u8);
  }

  // Deny-overrides evaluation: if any enabled RBAC rule for (resourceId, actionId) with matching role
  // specifies Deny, returns false. Otherwise requires at least one matching Allow rule.
  fn evaluateAccess(self: ptr<PolicyStore>, role: PolicyRole, resourceId: i32, actionId: i32): bool {
    let allowed: bool = false;
    let roleRank: i32 = role as i32;
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (self.enabled[i] == (0 as u8)) continue;
      if (self.kinds[i] != (PolicyKind.RbacAccess as i32)) continue;
      let resMatch: bool = self.resourceIds[i] == 0 || self.resourceIds[i] == resourceId;
      let actMatch: bool = self.actionIds[i] == 0 || self.actionIds[i] == actionId;
      if (!resMatch || !actMatch) continue;
      let eff: PolicyEffect = self.effects[i] as PolicyEffect;
      match (eff) {
        Deny => {
          if (roleRank <= self.minRoles[i]) return false;
        },
        Allow => {
          if (roleRank >= self.minRoles[i]) allowed = true;
        },
      }
    }
    return allowed;
  }

  fn mergeIntoShacl(self: ptr<PolicyStore>, validator: ptr<ShaclValidator>): i32 {
    if ((validator as usize) == 0) return 0;
    let merged: i32 = 0;
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (self.enabled[i] == (0 as u8)) continue;
      if (self.kinds[i] != (PolicyKind.ComplianceShape as i32)) continue;
      let tc: TermId = self.targetClasses[i] as TermId;
      let pa: TermId = self.paths[i] as TermId;
      let cons: ShaclConstraint = self.constraints[i] as ShaclConstraint;
      let sev: ShaclSeverity = self.severities[i] as ShaclSeverity;
      match (cons) {
        MinCount => { validator.addMinCount(tc, pa, self.minCounts[i], sev); },
        MaxCount => { validator.addMaxCount(tc, pa, self.maxCounts[i], sev); },
        MinInclusive => { validator.addRange(tc, pa, cons, self.minVals[i], sev); },
        MinExclusive => { validator.addRange(tc, pa, cons, self.minVals[i], sev); },
        MaxInclusive => { validator.addRange(tc, pa, cons, self.maxVals[i], sev); },
        MaxExclusive => { validator.addRange(tc, pa, cons, self.maxVals[i], sev); },
        _ => {},
      }
      merged += 1;
    }
    return merged;
  }

  fn serializeJson(self: ptr<PolicyStore>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "{\"schemaVersion\":\"1.0\",\"policies\":[" as ptr<u8>);
    let first: bool = true;
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (!first) stdBufByte(bPtr, 44);
      first = false;
      stdBufStr(bPtr, "{\"policyId\":\"" as ptr<u8>);
      if (self.namePtrs[i] != 0 && self.nameLens[i] > 0) {
        stdBufSlice(bPtr, self.namePtrs[i], self.nameLens[i]);
      } else {
        stdBufI32(bPtr, i);
      }
      stdBufStr(bPtr, "\",\"enabled\":" as ptr<u8>);
      stdBufStr(bPtr, (self.enabled[i] != (0 as u8) ? "true" : "false") as ptr<u8>);
      if (self.stdRefPtrs[i] != 0 && self.stdRefLens[i] > 0) {
        stdBufStr(bPtr, ",\"standardRef\":\"" as ptr<u8>);
        stdBufSlice(bPtr, self.stdRefPtrs[i], self.stdRefLens[i]);
        stdBufByte(bPtr, 34);
      }
      stdBufByte(bPtr, 125);
    }
    stdBufStr(bPtr, "]}" as ptr<u8>);
    return stdBufLen(bPtr) - startLen;
  }
}

// ============================================================================
// 5. SHA-256, Semantic Attestation & Federated Dossier
//    (semantic_attestation.ts & federated_dossier.ts)
// ============================================================================

@no_gc
function sha256Rotr(x: u32, n: u32): u32 {
  return (x >> n) | (x << ((32 as u32) - n));
}

@no_gc
function sha256FillK(k64: ptr<u32>): void {
  k64[0] = 0x428a2f98 as u32; k64[1] = 0x71374491 as u32; k64[2] = 0xb5c0fbcf as u32; k64[3] = 0xe9b5dba5 as u32;
  k64[4] = 0x3956c25b as u32; k64[5] = 0x59f111f1 as u32; k64[6] = 0x923f82a4 as u32; k64[7] = 0xab1c5ed5 as u32;
  k64[8] = 0xd807aa98 as u32; k64[9] = 0x12835b01 as u32; k64[10] = 0x243185be as u32; k64[11] = 0x550c7dc3 as u32;
  k64[12] = 0x72be5d74 as u32; k64[13] = 0x80deb1fe as u32; k64[14] = 0x9bdc06a7 as u32; k64[15] = 0xc19bf174 as u32;
  k64[16] = 0xe49b69c1 as u32; k64[17] = 0xefbe4786 as u32; k64[18] = 0x0fc19dc6 as u32; k64[19] = 0x240ca1cc as u32;
  k64[20] = 0x2de92c6f as u32; k64[21] = 0x4a7484aa as u32; k64[22] = 0x5cb0a9dc as u32; k64[23] = 0x76f988da as u32;
  k64[24] = 0x983e5152 as u32; k64[25] = 0xa831c66d as u32; k64[26] = 0xb00327c8 as u32; k64[27] = 0xbf597fc7 as u32;
  k64[28] = 0xc6e00bf3 as u32; k64[29] = 0xd5a79147 as u32; k64[30] = 0x06ca6351 as u32; k64[31] = 0x14292967 as u32;
  k64[32] = 0x27b70a85 as u32; k64[33] = 0x2e1b2138 as u32; k64[34] = 0x4d2c6dfc as u32; k64[35] = 0x53380d13 as u32;
  k64[36] = 0x650a7354 as u32; k64[37] = 0x766a0abb as u32; k64[38] = 0x81c2c92e as u32; k64[39] = 0x92722c85 as u32;
  k64[40] = 0xa2bfe8a1 as u32; k64[41] = 0xa81a664b as u32; k64[42] = 0xc24b8b70 as u32; k64[43] = 0xc76c51a3 as u32;
  k64[44] = 0xd192e819 as u32; k64[45] = 0xd6990624 as u32; k64[46] = 0xf40e3585 as u32; k64[47] = 0x106aa070 as u32;
  k64[48] = 0x19a4c116 as u32; k64[49] = 0x1e376c08 as u32; k64[50] = 0x2748774c as u32; k64[51] = 0x34b0bcb5 as u32;
  k64[52] = 0x391c0cb3 as u32; k64[53] = 0x4ed8aa4a as u32; k64[54] = 0x5b9cca4f as u32; k64[55] = 0x682e6ff3 as u32;
  k64[56] = 0x748f82ee as u32; k64[57] = 0x78a5636f as u32; k64[58] = 0x84c87814 as u32; k64[59] = 0x8cc70208 as u32;
  k64[60] = 0x90befffa as u32; k64[61] = 0xa4506ceb as u32; k64[62] = 0xbef9a3f7 as u32; k64[63] = 0xc67178f2 as u32;
}

@no_gc
function sha256CompressBlock(block64: ptr<u8>, state8: ptr<u32>, w64: ptr<u32>, k64: ptr<u32>): void {
  for (let i: i32 = 0; i < 16; i += 1) {
    let off: i32 = i * 4;
    w64[i] = ((block64[off] as u32) << (24 as u32)) |
      ((block64[off + 1] as u32) << (16 as u32)) |
      ((block64[off + 2] as u32) << (8 as u32)) |
      (block64[off + 3] as u32);
  }
  for (let i: i32 = 16; i < 64; i += 1) {
    let x15: u32 = w64[i - 15];
    let x2: u32 = w64[i - 2];
    let s0: u32 = sha256Rotr(x15, 7 as u32) ^ sha256Rotr(x15, 18 as u32) ^ (x15 >> (3 as u32));
    let s1: u32 = sha256Rotr(x2, 17 as u32) ^ sha256Rotr(x2, 19 as u32) ^ (x2 >> (10 as u32));
    w64[i] = w64[i - 16] + s0 + w64[i - 7] + s1;
  }

  let a: u32 = state8[0];
  let b: u32 = state8[1];
  let c: u32 = state8[2];
  let d: u32 = state8[3];
  let e: u32 = state8[4];
  let f: u32 = state8[5];
  let g: u32 = state8[6];
  let hh: u32 = state8[7];

  for (let i: i32 = 0; i < 64; i += 1) {
    let s1: u32 = sha256Rotr(e, 6 as u32) ^ sha256Rotr(e, 11 as u32) ^ sha256Rotr(e, 25 as u32);
    let ch: u32 = (e & f) ^ ((~e) & g);
    let temp1: u32 = hh + s1 + ch + k64[i] + w64[i];
    let s0: u32 = sha256Rotr(a, 2 as u32) ^ sha256Rotr(a, 13 as u32) ^ sha256Rotr(a, 22 as u32);
    let maj: u32 = (a & b) ^ (a & c) ^ (b & c);
    let temp2: u32 = s0 + maj;
    hh = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  state8[0] = state8[0] + a;
  state8[1] = state8[1] + b;
  state8[2] = state8[2] + c;
  state8[3] = state8[3] + d;
  state8[4] = state8[4] + e;
  state8[5] = state8[5] + f;
  state8[6] = state8[6] + g;
  state8[7] = state8[7] + hh;
}

@no_gc
export fn sha256Compute(dataPtr: usize, dataLen: i32, outDigest32: ptr<u8>, scratch: ptr<ScratchPool>): void {
  let len: i32 = dataLen > 0 ? dataLen : 0;
  let sc: ScratchScope = scratchScope(scratch);
  with (sc) {
    let state8: ptr<u32> = sc.allocBytes(32) as ptr<u32>;
    let w64: ptr<u32> = sc.allocBytes(256) as ptr<u32>;
    let k64: ptr<u32> = sc.allocBytes(256) as ptr<u32>;
    let block: ptr<u8> = sc.allocU8(64);
    sha256FillK(k64);

    state8[0] = 0x6a09e667 as u32;
    state8[1] = 0xbb67ae85 as u32;
    state8[2] = 0x3c6ef372 as u32;
    state8[3] = 0xa54ff53a as u32;
    state8[4] = 0x510e527f as u32;
    state8[5] = 0x9b05688c as u32;
    state8[6] = 0x1f83d9ab as u32;
    state8[7] = 0x5be0cd19 as u32;

    let pos: i32 = 0;
    while (pos + 64 <= len) {
      for (let i: i32 = 0; i < 64; i += 1) {
        block[i] = load<u8>(dataPtr + ((pos + i) as usize));
      }
      sha256CompressBlock(block, state8, w64, k64);
      pos += 64;
    }

    let rem: i32 = len - pos;
    for (let i: i32 = 0; i < 64; i += 1) block[i] = 0 as u8;
    for (let i: i32 = 0; i < rem; i += 1) {
      block[i] = load<u8>(dataPtr + ((pos + i) as usize));
    }
    block[rem] = 0x80 as u8;
    if (rem >= 56) {
      sha256CompressBlock(block, state8, w64, k64);
      for (let i: i32 = 0; i < 64; i += 1) block[i] = 0 as u8;
    }
    let bitLen: u64 = (len as u64) * (8 as u64);
    for (let i: i32 = 0; i < 8; i += 1) {
      let sh: u64 = ((7 - i) * 8) as u64;
      block[56 + i] = ((bitLen >> sh) & (0xff as u64)) as u8;
    }
    sha256CompressBlock(block, state8, w64, k64);

    for (let i: i32 = 0; i < 8; i += 1) {
      let word: u32 = state8[i];
      outDigest32[i * 4] = ((word >> (24 as u32)) & (0xff as u32)) as u8;
      outDigest32[i * 4 + 1] = ((word >> (16 as u32)) & (0xff as u32)) as u8;
      outDigest32[i * 4 + 2] = ((word >> (8 as u32)) & (0xff as u32)) as u8;
      outDigest32[i * 4 + 3] = (word & (0xff as u32)) as u8;
    }
  }
}

@no_gc
export fn sha256ToHex(digest32: ptr<u8>, outHex64: ptr<u8>): void {
  let hexDigits: ptr<u8> = "0123456789abcdef" as ptr<u8>;
  for (let i: i32 = 0; i < 32; i += 1) {
    let b: i32 = digest32[i] as i32;
    outHex64[i * 2] = hexDigits[(b >> 4) & 15];
    outHex64[i * 2 + 1] = hexDigits[b & 15];
  }
}

export struct SemanticAttestation {
  schemaVersion: i32;
  shaclProfilePtr: usize;
  shaclProfileLen: i32;
  commitShaPtr: usize;
  commitShaLen: i32;
  timestampPtr: usize;
  timestampLen: i32;
  isConsistent: bool;
  shaclViolationCount: i32;
  axiomCount: i32;
  payloadPtr: usize;
  payloadLen: i32;
  payloadDigest32: ptr<u8>;
  payloadHex64: ptr<u8>;
  manifestDigest32: ptr<u8>;
  manifestHex64: ptr<u8>;
  scratch: ptr<ScratchPool>;

  fn computeManifestBytes(self: ptr<SemanticAttestation>, outBuf: ptr<StdBuf>): void {
    let bPtr: usize = outBuf as usize;
    stdBufReset(bPtr);
    stdBufSlice(bPtr, self.payloadHex64 as usize, 64);
    stdBufByte(bPtr, 124); // '|'
    if (self.shaclProfilePtr != 0 && self.shaclProfileLen > 0) {
      stdBufSlice(bPtr, self.shaclProfilePtr, self.shaclProfileLen);
    }
    stdBufByte(bPtr, 124);
    stdBufStr(bPtr, (self.isConsistent ? "true" : "false") as ptr<u8>);
    stdBufByte(bPtr, 124);
    stdBufI32(bPtr, self.shaclViolationCount);
    stdBufByte(bPtr, 124);
    if (self.commitShaPtr != 0 && self.commitShaLen > 0) {
      stdBufSlice(bPtr, self.commitShaPtr, self.commitShaLen);
    }
    stdBufByte(bPtr, 124);
    if (self.timestampPtr != 0 && self.timestampLen > 0) {
      stdBufSlice(bPtr, self.timestampPtr, self.timestampLen);
    }
  }

  fn create(
    payloadPtr: usize,
    payloadLen: i32,
    shaclProfilePtr: usize,
    shaclProfileLen: i32,
    isConsistent: bool,
    shaclViolationCount: i32,
    axiomCount: i32,
    commitShaPtr: usize,
    commitShaLen: i32,
    timestampPtr: usize,
    timestampLen: i32
  ): ptr<SemanticAttestation> {
    let sa: ptr<SemanticAttestation> = stdAlloc(sizeof(SemanticAttestation) as i32) as ptr<SemanticAttestation>;
    sa.schemaVersion = 1;
    sa.shaclProfilePtr = shaclProfilePtr;
    sa.shaclProfileLen = shaclProfileLen;
    sa.commitShaPtr = commitShaPtr;
    sa.commitShaLen = commitShaLen;
    sa.timestampPtr = timestampPtr;
    sa.timestampLen = timestampLen;
    sa.isConsistent = isConsistent;
    sa.shaclViolationCount = shaclViolationCount;
    sa.axiomCount = axiomCount;
    sa.payloadPtr = payloadPtr;
    sa.payloadLen = payloadLen;
    sa.payloadDigest32 = stdAlloc(32) as ptr<u8>;
    sa.payloadHex64 = stdAlloc(65) as ptr<u8>;
    sa.manifestDigest32 = stdAlloc(32) as ptr<u8>;
    sa.manifestHex64 = stdAlloc(65) as ptr<u8>;
    sa.scratch = scratchPoolNew(4096);

    sha256Compute(payloadPtr, payloadLen, sa.payloadDigest32, sa.scratch);
    sha256ToHex(sa.payloadDigest32, sa.payloadHex64);
    sa.payloadHex64[64] = 0 as u8;

    let mBuf: ptr<StdBuf> = stdBufNew(256) as ptr<StdBuf>;
    sa.computeManifestBytes(mBuf);
    let mbPtr: usize = mBuf as usize;
    sha256Compute(stdBufDataPtr(mbPtr), stdBufLen(mbPtr), sa.manifestDigest32, sa.scratch);
    sha256ToHex(sa.manifestDigest32, sa.manifestHex64);
    sa.manifestHex64[64] = 0 as u8;
    return sa;
  }

  fn verify(self: ptr<SemanticAttestation>): bool {
    let actualPayload: ptr<u8> = stdAlloc(32) as ptr<u8>;
    sha256Compute(self.payloadPtr, self.payloadLen, actualPayload, self.scratch);
    for (let i: i32 = 0; i < 32; i += 1) {
      if (actualPayload[i] != self.payloadDigest32[i]) return false;
    }
    let mBuf: ptr<StdBuf> = stdBufNew(256) as ptr<StdBuf>;
    self.computeManifestBytes(mBuf);
    let mbPtr: usize = mBuf as usize;
    let actualManifest: ptr<u8> = stdAlloc(32) as ptr<u8>;
    sha256Compute(stdBufDataPtr(mbPtr), stdBufLen(mbPtr), actualManifest, self.scratch);
    for (let i: i32 = 0; i < 32; i += 1) {
      if (actualManifest[i] != self.manifestDigest32[i]) return false;
    }
    return true;
  }

  fn formatSummary(self: ptr<SemanticAttestation>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "{\"schemaVersion\":1,\"consistent\":" as ptr<u8>);
    stdBufStr(bPtr, (self.isConsistent ? "true" : "false") as ptr<u8>);
    stdBufStr(bPtr, ",\"shaclViolations\":" as ptr<u8>);
    stdBufI32(bPtr, self.shaclViolationCount);
    stdBufStr(bPtr, ",\"axioms\":" as ptr<u8>);
    stdBufI32(bPtr, self.axiomCount);
    stdBufStr(bPtr, ",\"payloadSha256\":\"" as ptr<u8>);
    stdBufSlice(bPtr, self.payloadHex64 as usize, 64);
    stdBufStr(bPtr, "\",\"manifestSha256\":\"" as ptr<u8>);
    stdBufSlice(bPtr, self.manifestHex64 as usize, 64);
    stdBufStr(bPtr, "\"}" as ptr<u8>);
    return stdBufLen(bPtr) - startLen;
  }
}

export enum DossierAxiomKind {
  ClassDecl = 0,
  IndividualDecl = 1,
  SubClassOf = 2,
  ClassAssertion = 3,
  ObjectPropAssertion = 4,
  DataPropAssertion = 5,
}

export struct FederatedImportResult {
  trusted: bool;
  importedCount: i32;
  filteredCount: i32;
  reasonPtr: usize;
  reasonLen: i32;
}

function isStandardPublicIriPrefix(p: usize, len: i32, supPtr: usize, supLen: i32): bool {
  if (extStartsWith(p, len, "bfo:" as usize, 4)) return true;
  if (extStartsWith(p, len, "iof:" as usize, 4)) return true;
  if (extStartsWith(p, len, "ro:" as usize, 3)) return true;
  if (extStartsWith(p, len, "cco:" as usize, 4)) return true;
  if (extStartsWith(p, len, "qudt:" as usize, 5)) return true;
  if (extStartsWith(p, len, "lca:" as usize, 4)) return true;
  if (supLen > 0 && extStartsWith(p, len, "supplier:" as usize, 9)) {
    let remPtr: usize = p + 9;
    let remLen: i32 = len - 9;
    if (remLen > supLen && extStartsWith(remPtr, remLen, supPtr, supLen) && load<u8>(remPtr + (supLen as usize)) == 58) {
      return true;
    }
  }
  return false;
}

function isPublicInterfaceClassIri(p: usize, len: i32): bool {
  if (extBytesEq(p, len, "iof:Port" as usize, 8)) return true;
  if (extBytesEq(p, len, "iof:SystemInterface" as usize, 19)) return true;
  if (extBytesEq(p, len, "iof:RequirementSpecification" as usize, 28)) return true;
  if (extBytesEq(p, len, "iof:EngineeredSystem" as usize, 20)) return true;
  if (extBytesEq(p, len, "iof:Component" as usize, 13)) return true;
  if (extBytesEq(p, len, "iof:VerifiedEntity" as usize, 18)) return true;
  if (extBytesEq(p, len, "iof:ViolatedEntity" as usize, 18)) return true;
  if (extBytesEq(p, len, "iof:ElectricalPort" as usize, 18)) return true;
  if (extBytesEq(p, len, "iof:ThermalPort" as usize, 17)) return true;
  if (extBytesEq(p, len, "iof:MechanicalRotationalPort" as usize, 28)) return true;
  if (extBytesEq(p, len, "iof:MechanicalTranslationalPort" as usize, 31)) return true;
  if (extBytesEq(p, len, "iof:HydraulicPort" as usize, 19)) return true;
  if (extBytesEq(p, len, "iof:PneumaticPort" as usize, 19)) return true;
  if (extBytesEq(p, len, "iof:SignalPort" as usize, 14)) return true;
  return false;
}

function isPublicInterfacePropIri(p: usize, len: i32): bool {
  if (extBytesEq(p, len, "iof:connected_to" as usize, 16)) return true;
  if (extBytesEq(p, len, "iof:satisfies" as usize, 13)) return true;
  if (extBytesEq(p, len, "iof:verifies" as usize, 12)) return true;
  if (extBytesEq(p, len, "qudt:unit" as usize, 9)) return true;
  if (extBytesEq(p, len, "iof:safetyMargin" as usize, 16)) return true;
  if (extBytesEq(p, len, "iof:verifiedByOracle" as usize, 20)) return true;
  return false;
}

export struct FederatedDossier {
  supplierIdPtr: usize;
  supplierIdLen: i32;
  attestation: ptr<SemanticAttestation>;
  interner: ptr<StringInterner>;
  scratchBuf: ptr<StdBuf>;
  axCount: i32;
  axCap: i32;
  axKinds: ptr<i32>;
  axA: ptr<i32>;
  axB: ptr<i32>;
  axC: ptr<i32>;

  fn create(supplierIdPtr: usize, supplierIdLen: i32, attestation: ptr<SemanticAttestation>): ptr<FederatedDossier> {
    let fd: ptr<FederatedDossier> = stdAlloc(sizeof(FederatedDossier) as i32) as ptr<FederatedDossier>;
    fd.supplierIdPtr = supplierIdPtr;
    fd.supplierIdLen = supplierIdLen;
    fd.attestation = attestation;
    fd.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    fd.scratchBuf = stdBufNew(256) as ptr<StdBuf>;
    fd.axCap = 64;
    fd.axCount = 0;
    fd.axKinds = stdAlloc(fd.axCap * 4) as ptr<i32>;
    fd.axA = stdAlloc(fd.axCap * 4) as ptr<i32>;
    fd.axB = stdAlloc(fd.axCap * 4) as ptr<i32>;
    fd.axC = stdAlloc(fd.axCap * 4) as ptr<i32>;
    return fd;
  }

  fn internStr(self: ptr<FederatedDossier>, p: usize, len: i32): i32 {
    if (p == 0 || len <= 0) return 0;
    let raw: i32 = stringInternerIntern(self.interner as usize, p, len);
    return raw >= 0 ? raw + 1 : 0;
  }

  fn termPtr(self: ptr<FederatedDossier>, id: i32): usize {
    return id > 0 ? stringInternerPtr(self.interner as usize, id - 1) : 0;
  }

  fn termLen(self: ptr<FederatedDossier>, id: i32): i32 {
    return id > 0 ? stringInternerLen(self.interner as usize, id - 1) : 0;
  }

  fn addAxiom(
    self: ptr<FederatedDossier>,
    kind: DossierAxiomKind,
    aPtr: usize,
    aLen: i32,
    bPtr: usize,
    bLen: i32,
    cPtr: usize,
    cLen: i32
  ): DossierAxiomId {
    if (self.axCount >= self.axCap) {
      let nc: i32 = self.axCap * 2;
      let nK: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nA: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nB: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nC: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.axCount; i += 1) {
        nK[i] = self.axKinds[i];
        nA[i] = self.axA[i];
        nB[i] = self.axB[i];
        nC[i] = self.axC[i];
      }
      self.axKinds = nK;
      self.axA = nA;
      self.axB = nB;
      self.axC = nC;
      self.axCap = nc;
    }
    let idx: i32 = self.axCount;
    self.axKinds[idx] = kind as i32;
    self.axA[idx] = self.internStr(aPtr, aLen);
    self.axB[idx] = self.internStr(bPtr, bLen);
    self.axC[idx] = self.internStr(cPtr, cLen);
    self.axCount = idx + 1;
    return idx as DossierAxiomId;
  }

  fn internNamespacedInto(self: ptr<FederatedDossier>, targetOnto: ptr<OntologyModel>, termId: i32): i32 {
    if (termId <= 0) return 0;
    let p: usize = self.termPtr(termId);
    let len: i32 = self.termLen(termId);
    if (p == 0 || len <= 0) return 0;
    if (isStandardPublicIriPrefix(p, len, self.supplierIdPtr, self.supplierIdLen)) {
      return ontoIntern(targetOnto as usize, p, len);
    }
    let bPtr: usize = self.scratchBuf as usize;
    stdBufReset(bPtr);
    stdBufStr(bPtr, "supplier:" as ptr<u8>);
    if (self.supplierIdPtr != 0 && self.supplierIdLen > 0) {
      stdBufSlice(bPtr, self.supplierIdPtr, self.supplierIdLen);
    }
    stdBufByte(bPtr, 58); // ':'
    stdBufSlice(bPtr, p, len);
    return ontoIntern(targetOnto as usize, stdBufDataPtr(bPtr), stdBufLen(bPtr));
  }

  fn isAxiomPublic(self: ptr<FederatedDossier>, idx: i32): bool {
    let kind: DossierAxiomKind = self.axKinds[idx] as DossierAxiomKind;
    let ok: bool = false;
    match (kind) {
      ClassDecl => { ok = true; },
      IndividualDecl => { ok = true; },
      SubClassOf => {
        let sup: i32 = self.axB[idx];
        ok = isPublicInterfaceClassIri(self.termPtr(sup), self.termLen(sup));
      },
      ClassAssertion => {
        let cls: i32 = self.axA[idx];
        ok = isPublicInterfaceClassIri(self.termPtr(cls), self.termLen(cls));
      },
      ObjectPropAssertion => {
        let prop: i32 = self.axA[idx];
        ok = isPublicInterfacePropIri(self.termPtr(prop), self.termLen(prop));
      },
      DataPropAssertion => {
        let prop: i32 = self.axA[idx];
        ok = isPublicInterfacePropIri(self.termPtr(prop), self.termLen(prop));
      },
    }
    return ok;
  }

  fn verifyAndImport(
    self: ptr<FederatedDossier>,
    targetOnto: ptr<OntologyModel>,
    strictInterfaceOnly: bool
  ): ptr<FederatedImportResult> {
    let res: ptr<FederatedImportResult> = stdAlloc(sizeof(FederatedImportResult) as i32) as ptr<FederatedImportResult>;
    res.trusted = false;
    res.importedCount = 0;
    res.filteredCount = 0;
    res.reasonPtr = 0;
    res.reasonLen = 0;

    if ((self.attestation as usize) == 0 || !self.attestation.verify()) {
      let msg: ptr<u8> = "Supplier dossier failed SHA-256 TriG integrity verification." as ptr<u8>;
      res.reasonPtr = msg as usize;
      res.reasonLen = extStrLen(msg);
      return res;
    }
    if (!self.attestation.isConsistent) {
      let msg: ptr<u8> = "Supplier dossier reports an inconsistent ontology state." as ptr<u8>;
      res.reasonPtr = msg as usize;
      res.reasonLen = extStrLen(msg);
      return res;
    }

    let op: usize = targetOnto as usize;
    let isAId: i32 = targetOnto.isAPredId;
    for (let i: i32 = 0; i < self.axCount; i += 1) {
      if (strictInterfaceOnly && !self.isAxiomPublic(i)) {
        res.filteredCount += 1;
        continue;
      }
      let kind: DossierAxiomKind = self.axKinds[i] as DossierAxiomKind;
      match (kind) {
        ClassDecl => {
          self.internNamespacedInto(targetOnto, self.axA[i]);
          res.importedCount += 1;
        },
        IndividualDecl => {
          self.internNamespacedInto(targetOnto, self.axA[i]);
          res.importedCount += 1;
        },
        SubClassOf => {
          let subId: i32 = self.internNamespacedInto(targetOnto, self.axA[i]);
          let supId: i32 = self.internNamespacedInto(targetOnto, self.axB[i]);
          ontoAddSubClass(op, subId, supId);
          res.importedCount += 1;
        },
        ClassAssertion => {
          let clsId: i32 = self.internNamespacedInto(targetOnto, self.axA[i]);
          let indId: i32 = self.internNamespacedInto(targetOnto, self.axB[i]);
          ontoAddFact(op, isAId, indId, clsId, 0, 1);
          res.importedCount += 1;
        },
        ObjectPropAssertion => {
          let propId: i32 = self.internNamespacedInto(targetOnto, self.axA[i]);
          let subjId: i32 = self.internNamespacedInto(targetOnto, self.axB[i]);
          let objId: i32 = self.internNamespacedInto(targetOnto, self.axC[i]);
          ontoAddFact(op, propId, subjId, objId, 0, 1);
          res.importedCount += 1;
        },
        DataPropAssertion => {
          let propId: i32 = self.internNamespacedInto(targetOnto, self.axA[i]);
          let subjId: i32 = self.internNamespacedInto(targetOnto, self.axB[i]);
          let valId: i32 = ontoIntern(op, self.termPtr(self.axC[i]), self.termLen(self.axC[i]));
          ontoAddFact(op, propId, subjId, valId, 0, 1);
          res.importedCount += 1;
        },
      }
    }
    if (targetOnto.reasonerPtr != 0) {
      taxComputeIntervals(changetype<TypeReasoner>(targetOnto.reasonerPtr).taxPtr);
    }
    res.trusted = true;
    return res;
  }
}

// ============================================================================
// 6. Semantic History & Temporal Bridge (semantic_history.ts & temporal_bridge.ts)
// ============================================================================

export enum VerdictStatus {
  Unknown = 0,
  Verified = 1,
  Violated = 2,
}

export struct MarginRegressionBlame {
  found: bool;
  entityId: i32;
  regressedAtSnapshot: SnapshotId;
  commitPtr: usize;
  commitLen: i32;
  timestampPtr: usize;
  timestampLen: i32;
  hasPreviousMargin: bool;
  previousMargin: f64;
  hasNewMargin: bool;
  newMargin: f64;
  newStatus: VerdictStatus;
  suspectFileStart: i32;
  suspectFileCount: i32;
}

export struct SemanticHistory {
  interner: ptr<StringInterner>;
  snapCount: i32;
  snapCap: i32;
  commitPtrs: ptr<usize>;
  commitLens: ptr<i32>;
  tsPtrs: ptr<usize>;
  tsLens: ptr<i32>;
  trigPtrs: ptr<usize>;
  trigLens: ptr<i32>;
  fileStarts: ptr<i32>;
  fileCounts: ptr<i32>;
  verdictStarts: ptr<i32>;
  verdictCounts: ptr<i32>;

  filePtrs: ptr<usize>;
  fileLens: ptr<i32>;
  filePoolLen: i32;
  filePoolCap: i32;

  vEntities: ptr<i32>;
  vStatuses: ptr<i32>;
  vMargins: ptr<f64>;
  vHasMargins: ptr<u8>;
  verdictPoolLen: i32;
  verdictPoolCap: i32;

  fn create(initCap: i32): ptr<SemanticHistory> {
    let sc: i32 = initCap > 8 ? initCap : 32;
    let sh: ptr<SemanticHistory> = stdAlloc(sizeof(SemanticHistory) as i32) as ptr<SemanticHistory>;
    sh.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    sh.snapCap = sc;
    sh.snapCount = 0;
    sh.commitPtrs = stdAlloc(sc * 8) as ptr<usize>;
    sh.commitLens = stdAlloc(sc * 4) as ptr<i32>;
    sh.tsPtrs = stdAlloc(sc * 8) as ptr<usize>;
    sh.tsLens = stdAlloc(sc * 4) as ptr<i32>;
    sh.trigPtrs = stdAlloc(sc * 8) as ptr<usize>;
    sh.trigLens = stdAlloc(sc * 4) as ptr<i32>;
    sh.fileStarts = stdAlloc(sc * 4) as ptr<i32>;
    sh.fileCounts = stdAlloc(sc * 4) as ptr<i32>;
    sh.verdictStarts = stdAlloc(sc * 4) as ptr<i32>;
    sh.verdictCounts = stdAlloc(sc * 4) as ptr<i32>;

    sh.filePoolCap = sc * 4;
    sh.filePoolLen = 0;
    sh.filePtrs = stdAlloc(sh.filePoolCap * 8) as ptr<usize>;
    sh.fileLens = stdAlloc(sh.filePoolCap * 4) as ptr<i32>;

    sh.verdictPoolCap = sc * 8;
    sh.verdictPoolLen = 0;
    sh.vEntities = stdAlloc(sh.verdictPoolCap * 4) as ptr<i32>;
    sh.vStatuses = stdAlloc(sh.verdictPoolCap * 4) as ptr<i32>;
    sh.vMargins = stdAlloc(sh.verdictPoolCap * 8) as ptr<f64>;
    sh.vHasMargins = stdAlloc(sh.verdictPoolCap) as ptr<u8>;
    return sh;
  }

  fn internEntity(self: ptr<SemanticHistory>, namePtr: usize, nameLen: i32): i32 {
    let raw: i32 = stringInternerIntern(self.interner as usize, namePtr, nameLen);
    return raw >= 0 ? raw + 1 : 0;
  }

  fn beginSnapshot(
    self: ptr<SemanticHistory>,
    commitPtr: usize,
    commitLen: i32,
    tsPtr: usize,
    tsLen: i32,
    trigPtr: usize,
    trigLen: i32
  ): SnapshotId {
    if (self.snapCount >= self.snapCap) {
      let nc: i32 = self.snapCap * 2;
      let nCp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nCl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nTp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nTl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nGp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nGl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nFs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nFc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nVs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nVc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.snapCount; i += 1) {
        nCp[i] = self.commitPtrs[i];
        nCl[i] = self.commitLens[i];
        nTp[i] = self.tsPtrs[i];
        nTl[i] = self.tsLens[i];
        nGp[i] = self.trigPtrs[i];
        nGl[i] = self.trigLens[i];
        nFs[i] = self.fileStarts[i];
        nFc[i] = self.fileCounts[i];
        nVs[i] = self.verdictStarts[i];
        nVc[i] = self.verdictCounts[i];
      }
      self.commitPtrs = nCp;
      self.commitLens = nCl;
      self.tsPtrs = nTp;
      self.tsLens = nTl;
      self.trigPtrs = nGp;
      self.trigLens = nGl;
      self.fileStarts = nFs;
      self.fileCounts = nFc;
      self.verdictStarts = nVs;
      self.verdictCounts = nVc;
      self.snapCap = nc;
    }
    let idx: i32 = self.snapCount;
    self.commitPtrs[idx] = commitPtr;
    self.commitLens[idx] = commitLen;
    self.tsPtrs[idx] = tsPtr;
    self.tsLens[idx] = tsLen;
    self.trigPtrs[idx] = trigPtr;
    self.trigLens[idx] = trigLen;
    self.fileStarts[idx] = self.filePoolLen;
    self.fileCounts[idx] = 0;
    self.verdictStarts[idx] = self.verdictPoolLen;
    self.verdictCounts[idx] = 0;
    self.snapCount = idx + 1;
    return idx as SnapshotId;
  }

  fn addChangedFile(self: ptr<SemanticHistory>, snapId: SnapshotId, pathPtr: usize, pathLen: i32): void {
    let sid: i32 = snapId as i32;
    if (sid != self.snapCount - 1) return;
    if (self.filePoolLen >= self.filePoolCap) {
      let nc: i32 = self.filePoolCap * 2;
      let np: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.filePoolLen; i += 1) { np[i] = self.filePtrs[i]; nl[i] = self.fileLens[i]; }
      self.filePtrs = np;
      self.fileLens = nl;
      self.filePoolCap = nc;
    }
    self.filePtrs[self.filePoolLen] = pathPtr;
    self.fileLens[self.filePoolLen] = pathLen;
    self.filePoolLen += 1;
    self.fileCounts[sid] += 1;
  }

  fn addVerdict(
    self: ptr<SemanticHistory>,
    snapId: SnapshotId,
    entityId: i32,
    status: VerdictStatus,
    safetyMargin: f64,
    hasMargin: bool
  ): void {
    let sid: i32 = snapId as i32;
    if (sid != self.snapCount - 1) return;
    if (self.verdictPoolLen >= self.verdictPoolCap) {
      let nc: i32 = self.verdictPoolCap * 2;
      let nE: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nM: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nH: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      for (let i: i32 = 0; i < self.verdictPoolLen; i += 1) {
        nE[i] = self.vEntities[i];
        nS[i] = self.vStatuses[i];
        nM[i] = self.vMargins[i];
        nH[i] = self.vHasMargins[i];
      }
      self.vEntities = nE;
      self.vStatuses = nS;
      self.vMargins = nM;
      self.vHasMargins = nH;
      self.verdictPoolCap = nc;
    }
    let idx: i32 = self.verdictPoolLen;
    self.vEntities[idx] = entityId;
    self.vStatuses[idx] = status as i32;
    self.vMargins[idx] = safetyMargin;
    self.vHasMargins[idx] = (hasMargin ? 1 : 0) as u8;
    self.verdictPoolLen = idx + 1;
    self.verdictCounts[sid] += 1;
  }

  fn blameMarginRegression(self: ptr<SemanticHistory>, entityId: i32, minMarginThreshold: f64): ptr<MarginRegressionBlame> {
    let blame: ptr<MarginRegressionBlame> = stdAlloc(sizeof(MarginRegressionBlame) as i32) as ptr<MarginRegressionBlame>;
    blame.found = false;
    blame.entityId = entityId;
    blame.regressedAtSnapshot = (-1) as SnapshotId;
    blame.commitPtr = 0;
    blame.commitLen = 0;
    blame.timestampPtr = 0;
    blame.timestampLen = 0;
    blame.hasPreviousMargin = false;
    blame.previousMargin = 0.0;
    blame.hasNewMargin = false;
    blame.newMargin = 0.0;
    blame.newStatus = VerdictStatus.Unknown;
    blame.suspectFileStart = 0;
    blame.suspectFileCount = 0;

    let prevMargin: f64 = 0.0;
    let hasPrev: bool = false;
    let wasHealthy: bool = true;

    for (let s: i32 = 0; s < self.snapCount; s += 1) {
      let vStart: i32 = self.verdictStarts[s];
      let vCount: i32 = self.verdictCounts[s];
      let vIdx: i32 = -1;
      for (let k: i32 = 0; k < vCount; k += 1) {
        if (self.vEntities[vStart + k] == entityId) {
          vIdx = vStart + k;
          break;
        }
      }
      if (vIdx < 0) continue;

      let hasM: bool = self.vHasMargins[vIdx] != (0 as u8);
      let m: f64 = self.vMargins[vIdx];
      let st: VerdictStatus = self.vStatuses[vIdx] as VerdictStatus;
      let marginBreached: bool = hasM && m < minMarginThreshold;
      let statusViolated: bool = st == VerdictStatus.Violated;

      if ((marginBreached || statusViolated) && wasHealthy) {
        blame.found = true;
        blame.regressedAtSnapshot = s as SnapshotId;
        blame.commitPtr = self.commitPtrs[s];
        blame.commitLen = self.commitLens[s];
        blame.timestampPtr = self.tsPtrs[s];
        blame.timestampLen = self.tsLens[s];
        blame.hasPreviousMargin = hasPrev;
        blame.previousMargin = prevMargin;
        blame.hasNewMargin = hasM;
        blame.newMargin = m;
        blame.newStatus = st;
        blame.suspectFileStart = self.fileStarts[s];
        blame.suspectFileCount = self.fileCounts[s];
        return blame;
      }

      if (hasM) {
        prevMargin = m;
        hasPrev = true;
      }
      wasHealthy = !marginBreached && !statusViolated;
    }
    return blame;
  }

  fn serializeJsonl(self: ptr<SemanticHistory>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    for (let s: i32 = 0; s < self.snapCount; s += 1) {
      if (s > 0) stdBufByte(bPtr, 10);
      stdBufStr(bPtr, "{\"commitSha\":\"" as ptr<u8>);
      if (self.commitPtrs[s] != 0 && self.commitLens[s] > 0) stdBufSlice(bPtr, self.commitPtrs[s], self.commitLens[s]);
      stdBufStr(bPtr, "\",\"timestampIso\":\"" as ptr<u8>);
      if (self.tsPtrs[s] != 0 && self.tsLens[s] > 0) stdBufSlice(bPtr, self.tsPtrs[s], self.tsLens[s]);
      stdBufStr(bPtr, "\",\"verdictCount\":" as ptr<u8>);
      stdBufI32(bPtr, self.verdictCounts[s]);
      stdBufByte(bPtr, 125);
    }
    return stdBufLen(bPtr) - startLen;
  }
}

export enum AllenRelation {
  Before = 0,
  Meets = 1,
  Overlaps = 2,
  Starts = 3,
  During = 4,
  Finishes = 5,
  Equals = 6,
  WithinDeadline = 7,
}

export struct TimeInterval {
  start: i32;
  end: i32;
}

@no_gc
export fn allenSatisfies(a: TimeInterval, rel: AllenRelation, b: TimeInterval): bool {
  if (a.start > a.end || b.start > b.end) return false;
  let ok: bool = false;
  match (rel) {
    Before => { ok = a.end < b.start; },
    Meets => { ok = a.end == b.start; },
    Overlaps => { ok = a.start < b.start && a.end > b.start && a.end < b.end; },
    Starts => { ok = a.start == b.start && a.end < b.end; },
    During => { ok = a.start > b.start && a.end < b.end; },
    Finishes => { ok = a.start > b.start && a.end == b.end; },
    Equals => { ok = a.start == b.start && a.end == b.end; },
    WithinDeadline => { ok = a.start <= b.start && a.end <= b.end; },
  }
  return ok;
}

export struct TemporalBridge {
  oct: ptr<Octagon>;
  maxIntervals: i32;
  regionCount: i32;
  regionSyms: ptr<i32>;

  // SoA temporal constraint log
  cCount: i32;
  cCap: i32;
  cSrc: ptr<i32>;
  cTgt: ptr<i32>;
  cRel: ptr<i32>;
  cMinDelay: ptr<i32>;
  cMaxDelay: ptr<i32>;

  fn create(maxIntervals: i32): ptr<TemporalBridge> {
    let mi: i32 = maxIntervals > 8 ? maxIntervals : 32;
    let tb: ptr<TemporalBridge> = stdAlloc(sizeof(TemporalBridge) as i32) as ptr<TemporalBridge>;
    tb.maxIntervals = mi;
    tb.oct = octNew(mi * 2) as ptr<Octagon>;
    tb.regionCount = 0;
    tb.regionSyms = stdAlloc(mi * 4) as ptr<i32>;
    tb.cCap = mi * 4;
    tb.cCount = 0;
    tb.cSrc = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cTgt = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cRel = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cMinDelay = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cMaxDelay = stdAlloc(tb.cCap * 4) as ptr<i32>;
    return tb;
  }

  fn internRegion(self: ptr<TemporalBridge>, symId: i32): i32 {
    for (let i: i32 = 0; i < self.regionCount; i += 1) {
      if (self.regionSyms[i] == symId) return i;
    }
    if (self.regionCount >= self.maxIntervals) return -1;
    let idx: i32 = self.regionCount;
    self.regionSyms[idx] = symId;
    self.regionCount = idx + 1;
    let vStart: i32 = idx * 2;
    let vEnd: i32 = vStart + 1;
    // Invariant: start <= end  <==>  start - end <= 0
    octAddDiff(self.oct as usize, vStart, vEnd, 0);
    return idx;
  }

  fn setBounds(self: ptr<TemporalBridge>, symId: i32, startMin: i32, startMax: i32, endMin: i32, endMax: i32): bool {
    let idx: i32 = self.internRegion(symId);
    if (idx < 0) return false;
    let oPtr: usize = self.oct as usize;
    let vStart: i32 = idx * 2;
    let vEnd: i32 = vStart + 1;
    octAddLower(oPtr, vStart, startMin);
    octAddUpper(oPtr, vStart, startMax);
    octAddLower(oPtr, vEnd, endMin);
    octAddUpper(oPtr, vEnd, endMax);
    return true;
  }

  fn addConstraint(
    self: ptr<TemporalBridge>,
    rel: AllenRelation,
    srcSymId: i32,
    tgtSymId: i32,
    minDelay: i32,
    maxDelay: i32
  ): bool {
    let ia: i32 = self.internRegion(srcSymId);
    let ib: i32 = self.internRegion(tgtSymId);
    if (ia < 0 || ib < 0) return false;
    let oPtr: usize = self.oct as usize;
    let aS: i32 = ia * 2;
    let aE: i32 = aS + 1;
    let bS: i32 = ib * 2;
    let bE: i32 = bS + 1;

    match (rel) {
      Before => {
        // minDelay <= bS - aE <= maxDelay  ==>  aE - bS <= -minDelay && bS - aE <= maxDelay
        octAddDiff(oPtr, aE, bS, -minDelay);
        octAddDiff(oPtr, bS, aE, maxDelay);
      },
      Meets => {
        // aE == bS
        octAddDiff(oPtr, aE, bS, 0);
        octAddDiff(oPtr, bS, aE, 0);
      },
      Overlaps => {
        // aS + 1 <= bS, bS + 1 <= aE, aE + 1 <= bE
        octAddDiff(oPtr, aS, bS, -1);
        octAddDiff(oPtr, bS, aE, -1);
        octAddDiff(oPtr, aE, bE, -1);
      },
      Starts => {
        // aS == bS && aE <= bE - 1
        octAddDiff(oPtr, aS, bS, 0);
        octAddDiff(oPtr, bS, aS, 0);
        octAddDiff(oPtr, aE, bE, -1);
      },
      During => {
        // bS <= aS && aE <= bE && (bE - aS <= maxDelay)
        octAddDiff(oPtr, bS, aS, 0);
        octAddDiff(oPtr, aE, bE, 0);
        if (maxDelay < 100000000) octAddDiff(oPtr, bE, aS, maxDelay);
      },
      Finishes => {
        // bS + 1 <= aS && aE == bE
        octAddDiff(oPtr, bS, aS, -1);
        octAddDiff(oPtr, aE, bE, 0);
        octAddDiff(oPtr, bE, aE, 0);
      },
      Equals => {
        octAddDiff(oPtr, aS, bS, 0);
        octAddDiff(oPtr, bS, aS, 0);
        octAddDiff(oPtr, aE, bE, 0);
        octAddDiff(oPtr, bE, aE, 0);
      },
      WithinDeadline => {
        // minDelay <= bE - aS <= maxDelay
        octAddDiff(oPtr, aS, bE, -minDelay);
        octAddDiff(oPtr, bE, aS, maxDelay);
      },
    }

    if (self.cCount < self.cCap) {
      let ci: i32 = self.cCount;
      self.cSrc[ci] = srcSymId;
      self.cTgt[ci] = tgtSymId;
      self.cRel[ci] = rel as i32;
      self.cMinDelay[ci] = minDelay;
      self.cMaxDelay[ci] = maxDelay;
      self.cCount = ci + 1;
    }
    return true;
  }

  fn checkConsistent(self: ptr<TemporalBridge>): bool {
    return octClose(self.oct as usize);
  }

  fn projectFromOntology(self: ptr<TemporalBridge>, onto: ptr<OntologyModel>, occupiesRelId: i32): i32 {
    if ((onto as usize) == 0 || occupiesRelId <= 0) return 0;
    let dl: DatalogEngine = changetype<DatalogEngine>(onto.dlPtr);
    let projected: i32 = 0;
    for (let i: i32 = 0; i < dl.factCount; i += 1) {
      let f: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
      if (f.pred == occupiesRelId && f.arg1 > 0 && f.arg2 > 0) {
        if (self.addConstraint(AllenRelation.Equals, f.arg1, f.arg2, 0, 0)) {
          projected += 1;
        }
      }
    }
    return projected;
  }

  fn getMaxEnd(self: ptr<TemporalBridge>, symId: i32): i32 {
    let idx: i32 = self.internRegion(symId);
    if (idx < 0) return 0;
    return octUpperBound(self.oct as usize, idx * 2 + 1);
  }

  fn getMinStart(self: ptr<TemporalBridge>, symId: i32): i32 {
    let idx: i32 = self.internRegion(symId);
    if (idx < 0) return 0;
    let oPtr: usize = self.oct as usize;
    let vStart: i32 = idx * 2;
    let raw: i32 = octGet(oPtr, vStart * 2, vStart * 2 + 1);
    return raw >= 0 ? -(raw / 2) : -((raw - 1) / 2);
  }
}

// ============================================================================
// 7. Packed SoA Axiom Store & Binary MSOS Warm-Start Snapshot
//    (warm_start_snapshot.ts)
// ============================================================================

export enum WarmStartAxiomTag {
  ClassDecl = 1,
  IndDecl = 2,
  ObjPropDecl = 3,
  DataPropDecl = 4,
  SubClassOf = 5,
  ClassAssert = 6,
  ObjPropAssert = 7,
  DataPropAssert = 8,
}

const MSOS_HEADER_BYTES: i32 = 16;
const MSOS_VERSION_V2: i32 = 2;

@no_gc
export fn fnv1a32Bytes(dataPtr: usize, len: i32): u32 {
  let h: u32 = 0x811c9dc5 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (load<u8>(dataPtr + (i as usize)) as u32);
    h = h * (0x01000193 as u32);
  }
  return h;
}

@no_gc
function readU32LE(p: usize): u32 {
  let b0: u32 = load<u8>(p) as u32;
  let b1: u32 = load<u8>(p + 1) as u32;
  let b2: u32 = load<u8>(p + 2) as u32;
  let b3: u32 = load<u8>(p + 3) as u32;
  return b0 | (b1 << (8 as u32)) | (b2 << (16 as u32)) | (b3 << (24 as u32));
}

@no_gc
export fn verifyWarmStartSnapshotBytes(dataPtr: usize, dataLen: i32): bool {
  if (dataPtr == 0 || dataLen < MSOS_HEADER_BYTES) return false;
  if (load<u8>(dataPtr) != (0x4d as u8) ||
      load<u8>(dataPtr + 1) != (0x53 as u8) ||
      load<u8>(dataPtr + 2) != (0x4f as u8) ||
      load<u8>(dataPtr + 3) != (0x53 as u8)) {
    return false;
  }
  let ver: i32 = readU32LE(dataPtr + 4) as i32;
  if (ver != MSOS_VERSION_V2) return false;
  let payloadLen: i32 = readU32LE(dataPtr + 8) as i32;
  if (payloadLen < 0 || dataLen - MSOS_HEADER_BYTES != payloadLen) return false;
  let expectedCsum: u32 = readU32LE(dataPtr + 12);
  let actualCsum: u32 = fnv1a32Bytes(dataPtr + (MSOS_HEADER_BYTES as usize), payloadLen);
  return actualCsum == expectedCsum;
}

export struct PackedSoAAxiomStore {
  interner: ptr<StringInterner>;
  cap: i32;
  count: i32;
  liveCount: i32;
  typeCodes: ptr<i32>;
  subjectIds: ptr<i32>;
  predicateIds: ptr<i32>;
  objectIds: ptr<i32>;
  flagsArr: ptr<i32>;
  extraArr: ptr<i32>;
  partitions: ptr<i32>;
  tombstones: ptr<u8>;

  fn create(initCap: i32): ptr<PackedSoAAxiomStore> {
    let c: i32 = initCap > 16 ? initCap : 64;
    let s: ptr<PackedSoAAxiomStore> = stdAlloc(sizeof(PackedSoAAxiomStore) as i32) as ptr<PackedSoAAxiomStore>;
    s.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    s.cap = c;
    s.count = 0;
    s.liveCount = 0;
    s.typeCodes = stdAlloc(c * 4) as ptr<i32>;
    s.subjectIds = stdAlloc(c * 4) as ptr<i32>;
    s.predicateIds = stdAlloc(c * 4) as ptr<i32>;
    s.objectIds = stdAlloc(c * 4) as ptr<i32>;
    s.flagsArr = stdAlloc(c * 4) as ptr<i32>;
    s.extraArr = stdAlloc(c * 4) as ptr<i32>;
    s.partitions = stdAlloc(c * 4) as ptr<i32>;
    s.tombstones = stdAlloc(c) as ptr<u8>;
    return s;
  }

  fn intern(self: ptr<PackedSoAAxiomStore>, p: usize, len: i32): i32 {
    if (p == 0 || len <= 0) return 0;
    let raw: i32 = stringInternerIntern(self.interner as usize, p, len);
    return raw >= 0 ? raw + 1 : 0;
  }

  fn termPtr(self: ptr<PackedSoAAxiomStore>, id: i32): usize {
    return id > 0 ? stringInternerPtr(self.interner as usize, id - 1) : 0;
  }

  fn termLen(self: ptr<PackedSoAAxiomStore>, id: i32): i32 {
    return id > 0 ? stringInternerLen(self.interner as usize, id - 1) : 0;
  }

  fn ensureCap(self: ptr<PackedSoAAxiomStore>): void {
    if (self.count < self.cap) return;
    let nc: i32 = self.cap * 2;
    let nTc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nF: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nE: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nT: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    for (let i: i32 = 0; i < self.count; i += 1) {
      nTc[i] = self.typeCodes[i];
      nS[i] = self.subjectIds[i];
      nP[i] = self.predicateIds[i];
      nO[i] = self.objectIds[i];
      nF[i] = self.flagsArr[i];
      nE[i] = self.extraArr[i];
      nPa[i] = self.partitions[i];
      nT[i] = self.tombstones[i];
    }
    self.typeCodes = nTc;
    self.subjectIds = nS;
    self.predicateIds = nP;
    self.objectIds = nO;
    self.flagsArr = nF;
    self.extraArr = nE;
    self.partitions = nPa;
    self.tombstones = nT;
    self.cap = nc;
  }

  fn insertRowIds(
    self: ptr<PackedSoAAxiomStore>,
    typeCode: i32,
    sId: i32,
    pId: i32,
    oId: i32,
    flags: i32,
    extra: i32,
    partitionId: i32
  ): i32 {
    self.ensureCap();
    let idx: i32 = self.count;
    self.typeCodes[idx] = typeCode;
    self.subjectIds[idx] = sId;
    self.predicateIds[idx] = pId;
    self.objectIds[idx] = oId;
    self.flagsArr[idx] = flags;
    self.extraArr[idx] = extra;
    self.partitions[idx] = partitionId;
    self.tombstones[idx] = 0 as u8;
    self.count = idx + 1;
    self.liveCount += 1;
    return idx;
  }

  fn retractPartition(self: ptr<PackedSoAAxiomStore>, partitionId: i32): i32 {
    let retracted: i32 = 0;
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (self.tombstones[i] == (0 as u8) && self.partitions[i] == partitionId) {
        self.tombstones[i] = 1 as u8;
        self.liveCount -= 1;
        retracted += 1;
      }
    }
    return retracted;
  }

  fn compact(self: ptr<PackedSoAAxiomStore>): i32 {
    let dead: i32 = self.count - self.liveCount;
    if (dead <= 0) return 0;
    let w: i32 = 0;
    for (let r: i32 = 0; r < self.count; r += 1) {
      if (self.tombstones[r] != (0 as u8)) continue;
      self.typeCodes[w] = self.typeCodes[r];
      self.subjectIds[w] = self.subjectIds[r];
      self.predicateIds[w] = self.predicateIds[r];
      self.objectIds[w] = self.objectIds[r];
      self.flagsArr[w] = self.flagsArr[r];
      self.extraArr[w] = self.extraArr[r];
      self.partitions[w] = self.partitions[r];
      self.tombstones[w] = 0 as u8;
      w += 1;
    }
    self.count = w;
    self.liveCount = w;
    return dead;
  }

  fn queryBySubject(self: ptr<PackedSoAAxiomStore>, sId: i32, outRows: ptr<i32>, maxOut: i32): i32 {
    let n: i32 = 0;
    for (let i: i32 = 0; i < self.count && n < maxOut; i += 1) {
      if (self.tombstones[i] == (0 as u8) && self.subjectIds[i] == sId) {
        outRows[n] = i;
        n += 1;
      }
    }
    return n;
  }

  fn memoryBytes(self: ptr<PackedSoAAxiomStore>): i32 {
    return self.cap * 24;
  }
}

export struct WarmStartSnapshot {
  version: i32;
  workspaceHashPtr: usize;
  workspaceHashLen: i32;
  checksum: u32;
  store: ptr<PackedSoAAxiomStore>;
  entities: ptr<i32>;
  entityCount: i32;
  entityCap: i32;

  // Closure tables: classSuperClosure & individualTypes in SoA pools
  closureKeys: ptr<i32>;
  closureStarts: ptr<i32>;
  closureCounts: ptr<i32>;
  closureLen: i32;
  closureCap: i32;
  closurePool: ptr<i32>;
  closurePoolLen: i32;
  closurePoolCap: i32;

  indKeys: ptr<i32>;
  indStarts: ptr<i32>;
  indCounts: ptr<i32>;
  indLen: i32;
  indCap: i32;
  indPool: ptr<i32>;
  indPoolLen: i32;
  indPoolCap: i32;

  fn create(wsHashPtr: usize, wsHashLen: i32): ptr<WarmStartSnapshot> {
    let ws: ptr<WarmStartSnapshot> = stdAlloc(sizeof(WarmStartSnapshot) as i32) as ptr<WarmStartSnapshot>;
    ws.version = MSOS_VERSION_V2;
    ws.workspaceHashPtr = wsHashPtr;
    ws.workspaceHashLen = wsHashLen;
    ws.checksum = 0 as u32;
    ws.store = PackedSoAAxiomStore.create(64);
    ws.entityCap = 128;
    ws.entityCount = 0;
    ws.entities = stdAlloc(ws.entityCap * 4) as ptr<i32>;

    ws.closureCap = 64;
    ws.closureLen = 0;
    ws.closureKeys = stdAlloc(ws.closureCap * 4) as ptr<i32>;
    ws.closureStarts = stdAlloc(ws.closureCap * 4) as ptr<i32>;
    ws.closureCounts = stdAlloc(ws.closureCap * 4) as ptr<i32>;
    ws.closurePoolCap = 256;
    ws.closurePoolLen = 0;
    ws.closurePool = stdAlloc(ws.closurePoolCap * 4) as ptr<i32>;

    ws.indCap = 64;
    ws.indLen = 0;
    ws.indKeys = stdAlloc(ws.indCap * 4) as ptr<i32>;
    ws.indStarts = stdAlloc(ws.indCap * 4) as ptr<i32>;
    ws.indCounts = stdAlloc(ws.indCap * 4) as ptr<i32>;
    ws.indPoolCap = 256;
    ws.indPoolLen = 0;
    ws.indPool = stdAlloc(ws.indPoolCap * 4) as ptr<i32>;
    return ws;
  }

  fn intern(self: ptr<WarmStartSnapshot>, p: usize, len: i32): i32 {
    return self.store.intern(p, len);
  }

  fn addEntity(self: ptr<WarmStartSnapshot>, iriPtr: usize, iriLen: i32): i32 {
    let id: i32 = self.intern(iriPtr, iriLen);
    if (id <= 0) return 0;
    if (self.entityCount >= self.entityCap) {
      let nc: i32 = self.entityCap * 2;
      let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.entityCount; i += 1) ne[i] = self.entities[i];
      self.entities = ne;
      self.entityCap = nc;
    }
    self.entities[self.entityCount] = id;
    self.entityCount += 1;
    return id;
  }

  fn addSimpleAxiom(
    self: ptr<WarmStartSnapshot>,
    tag: WarmStartAxiomTag,
    aPtr: usize,
    aLen: i32,
    bPtr: usize,
    bLen: i32,
    cPtr: usize,
    cLen: i32,
    srcPtr: usize,
    srcLen: i32
  ): i32 {
    let aId: i32 = self.intern(aPtr, aLen);
    let bId: i32 = self.intern(bPtr, bLen);
    let cId: i32 = self.intern(cPtr, cLen);
    let srcId: i32 = self.intern(srcPtr, srcLen);
    return self.store.insertRowIds(tag as i32, aId, bId, cId, 0, srcId, 0);
  }

  fn addSuperClosureEntry(self: ptr<WarmStartSnapshot>, clsId: i32, supers: ptr<i32>, supCount: i32): void {
    if (self.closureLen >= self.closureCap) return;
    if (self.closurePoolLen + supCount > self.closurePoolCap) return;
    let start: i32 = self.closurePoolLen;
    for (let i: i32 = 0; i < supCount; i += 1) self.closurePool[start + i] = supers[i];
    self.closurePoolLen = start + supCount;
    self.closureKeys[self.closureLen] = clsId;
    self.closureStarts[self.closureLen] = start;
    self.closureCounts[self.closureLen] = supCount;
    self.closureLen += 1;
  }

  fn addIndividualTypeEntry(self: ptr<WarmStartSnapshot>, indId: i32, types: ptr<i32>, typeCount: i32): void {
    if (self.indLen >= self.indCap) return;
    if (self.indPoolLen + typeCount > self.indPoolCap) return;
    let start: i32 = self.indPoolLen;
    for (let i: i32 = 0; i < typeCount; i += 1) self.indPool[start + i] = types[i];
    self.indPoolLen = start + typeCount;
    self.indKeys[self.indLen] = indId;
    self.indStarts[self.indLen] = start;
    self.indCounts[self.indLen] = typeCount;
    self.indLen += 1;
  }

  fn serializeToBuf(self: ptr<WarmStartSnapshot>, outBuf: ptr<StdBuf>): bool {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return false;
    let headerOff: i32 = stdBufLen(bPtr);

    // 16-byte MSOS header: magic + version(2) + payloadLen(patched) + checksum(patched)
    stdBufByte(bPtr, 0x4d); // 'M'
    stdBufByte(bPtr, 0x53); // 'S'
    stdBufByte(bPtr, 0x4f); // 'O'
    stdBufByte(bPtr, 0x53); // 'S'
    stdBufU32(bPtr, MSOS_VERSION_V2);
    stdBufU32(bPtr, 0);
    stdBufU32(bPtr, 0);

    let payloadStart: i32 = stdBufLen(bPtr);

    // 1. workspaceHash
    let wsLen: i32 = self.workspaceHashLen > 0 ? self.workspaceHashLen : 0;
    stdBufU32(bPtr, wsLen);
    if (wsLen > 0 && self.workspaceHashPtr != 0) {
      stdBufSlice(bPtr, self.workspaceHashPtr, wsLen);
    }

    // 2. string table (1-based IDs 1..si.count)
    let si: ptr<StringInterner> = self.store.interner;
    let strCount: i32 = si.count;
    stdBufU32(bPtr, strCount);
    for (let id: i32 = 0; id < strCount; id += 1) {
      let sp: usize = stringInternerPtr(si as usize, id);
      let sl: i32 = stringInternerLen(si as usize, id);
      stdBufU32(bPtr, sl);
      if (sl > 0) stdBufSlice(bPtr, sp, sl);
    }

    // 3. entities
    stdBufU32(bPtr, self.entityCount);
    for (let i: i32 = 0; i < self.entityCount; i += 1) {
      stdBufU32(bPtr, self.entities[i]);
    }

    // 4. live simple axioms (tag, a, b, c, src)
    stdBufU32(bPtr, self.store.liveCount);
    for (let i: i32 = 0; i < self.store.count; i += 1) {
      if (self.store.tombstones[i] != (0 as u8)) continue;
      stdBufU32(bPtr, self.store.typeCodes[i]);
      stdBufU32(bPtr, self.store.subjectIds[i]);
      stdBufU32(bPtr, self.store.predicateIds[i]);
      stdBufU32(bPtr, self.store.objectIds[i]);
      stdBufU32(bPtr, self.store.extraArr[i]);
    }

    // 5. complexAxioms JSON tail (empty "[]")
    stdBufU32(bPtr, 2);
    stdBufByte(bPtr, 91);
    stdBufByte(bPtr, 93);

    // 6. classSuperClosure
    stdBufU32(bPtr, self.closureLen);
    for (let i: i32 = 0; i < self.closureLen; i += 1) {
      stdBufU32(bPtr, self.closureKeys[i]);
      let cnt: i32 = self.closureCounts[i];
      let st: i32 = self.closureStarts[i];
      stdBufU32(bPtr, cnt);
      for (let j: i32 = 0; j < cnt; j += 1) {
        stdBufU32(bPtr, self.closurePool[st + j]);
      }
    }

    // 7. individualTypes
    stdBufU32(bPtr, self.indLen);
    for (let i: i32 = 0; i < self.indLen; i += 1) {
      stdBufU32(bPtr, self.indKeys[i]);
      let cnt: i32 = self.indCounts[i];
      let st: i32 = self.indStarts[i];
      stdBufU32(bPtr, cnt);
      for (let j: i32 = 0; j < cnt; j += 1) {
        stdBufU32(bPtr, self.indPool[st + j]);
      }
    }

    let payloadLen: i32 = stdBufLen(bPtr) - payloadStart;
    let payloadPtr: usize = stdBufDataPtr(bPtr) + (payloadStart as usize);
    let csum: u32 = fnv1a32Bytes(payloadPtr, payloadLen);
    self.checksum = csum;
    stdBufPatch32(bPtr, headerOff + 8, payloadLen);
    stdBufPatch32(bPtr, headerOff + 12, csum as i32);
    return true;
  }

  fn verifyBytes(dataPtr: usize, dataLen: i32): bool {
    return verifyWarmStartSnapshotBytes(dataPtr, dataLen);
  }

  fn deserializeFromBytes(dataPtr: usize, dataLen: i32): ptr<WarmStartSnapshot> {
    if (!WarmStartSnapshot.verifyBytes(dataPtr, dataLen)) return 0 as ptr<WarmStartSnapshot>;
    let end: i32 = dataLen;
    let off: i32 = MSOS_HEADER_BYTES;

    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let wsLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (wsLen < 0 || off + wsLen > end) return 0 as ptr<WarmStartSnapshot>;
    let wsCopy: ptr<u8> = stdAlloc(wsLen + 1) as ptr<u8>;
    for (let i: i32 = 0; i < wsLen; i += 1) wsCopy[i] = load<u8>(dataPtr + ((off + i) as usize));
    wsCopy[wsLen] = 0 as u8;
    off += wsLen;

    let snap: ptr<WarmStartSnapshot> = WarmStartSnapshot.create(wsCopy as usize, wsLen);
    snap.checksum = readU32LE(dataPtr + 12);

    // 2. String table
    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let strCount: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (strCount < 0) return 0 as ptr<WarmStartSnapshot>;
    let idMap: ptr<i32> = stdAlloc((strCount + 2) * 4) as ptr<i32>;
    idMap[0] = 0;
    for (let i: i32 = 1; i <= strCount; i += 1) {
      if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
      let sl: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      if (sl < 0 || off + sl > end) return 0 as ptr<WarmStartSnapshot>;
      idMap[i] = sl > 0 ? snap.intern(dataPtr + (off as usize), sl) : 0;
      off += sl;
    }

    // 3. Entities
    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let entCount: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (entCount < 0 || off + entCount * 4 > end) return 0 as ptr<WarmStartSnapshot>;
    for (let i: i32 = 0; i < entCount; i += 1) {
      let rawId: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      let mapped: i32 = (rawId > 0 && rawId <= strCount) ? idMap[rawId] : 0;
      if (mapped > 0) {
        let p: usize = snap.store.termPtr(mapped);
        let l: i32 = snap.store.termLen(mapped);
        snap.addEntity(p, l);
      }
    }

    // 4. Simple axioms
    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let axCount: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (axCount < 0 || off + axCount * 20 > end) return 0 as ptr<WarmStartSnapshot>;
    for (let i: i32 = 0; i < axCount; i += 1) {
      let tag: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      let ra: i32 = readU32LE(dataPtr + ((off + 4) as usize)) as i32;
      let rb: i32 = readU32LE(dataPtr + ((off + 8) as usize)) as i32;
      let rc: i32 = readU32LE(dataPtr + ((off + 12) as usize)) as i32;
      let rsrc: i32 = readU32LE(dataPtr + ((off + 16) as usize)) as i32;
      off += 20;
      let ma: i32 = (ra > 0 && ra <= strCount) ? idMap[ra] : 0;
      let mb: i32 = (rb > 0 && rb <= strCount) ? idMap[rb] : 0;
      let mc: i32 = (rc > 0 && rc <= strCount) ? idMap[rc] : 0;
      let msrc: i32 = (rsrc > 0 && rsrc <= strCount) ? idMap[rsrc] : 0;
      snap.store.insertRowIds(tag, ma, mb, mc, 0, msrc, 0);
    }

    // 5. Skip complex tail
    if (off + 4 > end) return snap;
    let complexLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4 + (complexLen > 0 ? complexLen : 0);

    // 6. classSuperClosure
    if (off + 4 <= end) {
      let cLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      for (let i: i32 = 0; i < cLen && off + 8 <= end; i += 1) {
        let rawCls: i32 = readU32LE(dataPtr + (off as usize)) as i32;
        let sCnt: i32 = readU32LE(dataPtr + ((off + 4) as usize)) as i32;
        off += 8;
        if (sCnt < 0 || off + sCnt * 4 > end) break;
        let buf: ptr<i32> = stdAlloc((sCnt > 0 ? sCnt : 1) * 4) as ptr<i32>;
        for (let j: i32 = 0; j < sCnt; j += 1) {
          let rs: i32 = readU32LE(dataPtr + (off as usize)) as i32;
          off += 4;
          buf[j] = (rs > 0 && rs <= strCount) ? idMap[rs] : 0;
        }
        let mc: i32 = (rawCls > 0 && rawCls <= strCount) ? idMap[rawCls] : 0;
        snap.addSuperClosureEntry(mc, buf, sCnt);
      }
    }

    // 7. individualTypes
    if (off + 4 <= end) {
      let iLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      for (let i: i32 = 0; i < iLen && off + 8 <= end; i += 1) {
        let rawInd: i32 = readU32LE(dataPtr + (off as usize)) as i32;
        let tCnt: i32 = readU32LE(dataPtr + ((off + 4) as usize)) as i32;
        off += 8;
        if (tCnt < 0 || off + tCnt * 4 > end) break;
        let buf: ptr<i32> = stdAlloc((tCnt > 0 ? tCnt : 1) * 4) as ptr<i32>;
        for (let j: i32 = 0; j < tCnt; j += 1) {
          let rt: i32 = readU32LE(dataPtr + (off as usize)) as i32;
          off += 4;
          buf[j] = (rt > 0 && rt <= strCount) ? idMap[rt] : 0;
        }
        let mi: i32 = (rawInd > 0 && rawInd <= strCount) ? idMap[rawInd] : 0;
        snap.addIndividualTypeEntry(mi, buf, tCnt);
      }
    }

    return snap;
  }

  fn hydrateOntology(self: ptr<WarmStartSnapshot>, onto: ptr<OntologyModel>): i32 {
    if ((onto as usize) == 0) return 0;
    let op: usize = onto as usize;
    let isAId: i32 = onto.isAPredId;
    let hydrated: i32 = 0;
    for (let i: i32 = 0; i < self.store.count; i += 1) {
      if (self.store.tombstones[i] != (0 as u8)) continue;
      let tag: WarmStartAxiomTag = self.store.typeCodes[i] as WarmStartAxiomTag;
      let aId: i32 = self.store.subjectIds[i];
      let bId: i32 = self.store.predicateIds[i];
      let cId: i32 = self.store.objectIds[i];
      let oa: i32 = aId > 0 ? ontoIntern(op, self.store.termPtr(aId), self.store.termLen(aId)) : 0;
      let ob: i32 = bId > 0 ? ontoIntern(op, self.store.termPtr(bId), self.store.termLen(bId)) : 0;
      let oc: i32 = cId > 0 ? ontoIntern(op, self.store.termPtr(cId), self.store.termLen(cId)) : 0;
      match (tag) {
        ClassDecl => { hydrated += 1; },
        IndDecl => { hydrated += 1; },
        ObjPropDecl => { hydrated += 1; },
        DataPropDecl => { hydrated += 1; },
        SubClassOf => { ontoAddSubClass(op, oa, ob); hydrated += 1; },
        ClassAssert => { ontoAddFact(op, isAId, ob, oa, 0, 1); hydrated += 1; },
        ObjPropAssert => { ontoAddFact(op, oa, ob, oc, 0, 1); hydrated += 1; },
        DataPropAssert => { ontoAddFact(op, oa, ob, oc, 0, 1); hydrated += 1; },
      }
    }
    if (onto.reasonerPtr != 0) {
      taxComputeIntervals(changetype<TypeReasoner>(onto.reasonerPtr).taxPtr);
    }
    return hydrated;
  }
}
