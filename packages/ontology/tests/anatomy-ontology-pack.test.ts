// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  type AnatomicalSystemId,
  BFO,
  findAnatomyByFmaId,
  findAnatomyByName,
  FMA,
  getAnatomyBySystem,
  getAnatomyOntologyPack,
  getAnatomyPolyglotBridgeMappings,
  getBfoIofCoreAxioms,
  HUMAN_ANATOMY_CATALOG,
  QUDT_PHYSIOLOGY,
  TableauReasoner,
  UBERON,
} from "../src/index.js";

test("getAnatomyOntologyPack emits expected axiom counts and declares all vocabulary terms", () => {
  const pack = getAnatomyOntologyPack();
  assert.ok(pack.axioms.length > 0);
  assert.equal(pack.shaclShapes.length, 3);

  const classDecls = pack.axioms.filter((a) => a.type === "ClassDeclaration");
  const subClassAxioms = pack.axioms.filter((a) => a.type === "SubClassOf");
  const disjointAxioms = pack.axioms.filter((a) => a.type === "DisjointClasses");
  const objPropDecls = pack.axioms.filter((a) => a.type === "ObjectPropertyDeclaration");
  const dataPropDecls = pack.axioms.filter((a) => a.type === "DataPropertyDeclaration");

  // 13 top-level FMA + 11 organ systems + 8 UBERON + 15 QUDT_PHYSIOLOGY = 47 classes
  assert.equal(classDecls.length, 47);
  assert.equal(subClassAxioms.length, 47);
  // organ systems disjoint + structural disjoint + artery/vein disjoint + qudt disjoint = 4
  assert.equal(disjointAxioms.length, 4);
  assert.equal(objPropDecls.length, 10);
  assert.equal(dataPropDecls.length, 7);
  assert.equal(pack.axioms.length, 47 + 47 + 4 + 10 + 7);

  const declaredIris = new Set(classDecls.map((a) => a.iri));
  for (const kindIri of Object.values(QUDT_PHYSIOLOGY)) {
    assert.ok(declaredIris.has(kindIri), `Expected ClassDeclaration for ${kindIri}`);
  }
  for (const iri of [
    FMA.AnatomicalEntity,
    FMA.OrganSystem,
    FMA.Organ,
    FMA.Bone,
    FMA.SkeletalMuscle,
    FMA.BloodVessel,
    FMA.Artery,
    FMA.Vein,
    FMA.Nerve,
    FMA.BodyCavity,
    FMA.AnatomicalJoint,
    FMA.PhysiologicalProcess,
    FMA.CardiovascularSystem,
    FMA.MuscularSystem,
    UBERON.Organ,
    UBERON.Skeleton,
  ]) {
    assert.ok(declaredIris.has(iri), `Expected ClassDeclaration for ${iri}`);
  }
});

test("Anatomy ontology pack aligns cleanly to BFO 2020 hierarchy and enforces disjointness", () => {
  const pack = getAnatomyOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...pack.axioms]);
  reasoner.classify();

  assert.equal(reasoner.checkConsistency().isConsistent, true);

  // MaterialEntity alignments
  assert.equal(reasoner.isSubClassOf(FMA.AnatomicalEntity, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.Organ, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.Bone, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.SkeletalMuscle, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.Artery, FMA.BloodVessel).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.Artery, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.CardiovascularSystem, FMA.OrganSystem).holds, true);
  assert.equal(reasoner.isSubClassOf(UBERON.Skeleton, FMA.SkeletalSystem).holds, true);

  // Site & Process alignments
  assert.equal(reasoner.isSubClassOf(FMA.BodyCavity, BFO.Site).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.AnatomicalJoint, BFO.Site).holds, true);
  assert.equal(reasoner.isSubClassOf(FMA.PhysiologicalProcess, BFO.Process).holds, true);

  // Quality alignments for QUDT_PHYSIOLOGY
  for (const kindIri of Object.values(QUDT_PHYSIOLOGY)) {
    assert.equal(reasoner.isSubClassOf(kindIri, BFO.Quality).holds, true, `${kindIri} must subsume under BFO.Quality`);
  }

  // Disjointness violation check: Bone vs SkeletalMuscle
  const structConflict = new TableauReasoner();
  structConflict.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,
    { type: "IndividualDeclaration", iri: "ex:b1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "ex:b1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: FMA.SkeletalMuscle, individualIri: "ex:b1", sourceLang: "test" },
  ]);
  structConflict.classify();
  assert.equal(structConflict.checkConsistency().isConsistent, false);

  // Disjointness violation check: BloodPressure vs HeartRate
  const qudtConflict = new TableauReasoner();
  qudtConflict.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,
    { type: "IndividualDeclaration", iri: "ex:q1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: QUDT_PHYSIOLOGY.BloodPressure, individualIri: "ex:q1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: QUDT_PHYSIOLOGY.HeartRate, individualIri: "ex:q1", sourceLang: "test" },
  ]);
  qudtConflict.classify();
  assert.equal(qudtConflict.checkConsistency().isConsistent, false);
});

test("Anatomy SHACL shapes pass for valid organs, skeletal muscles, and physiological processes", () => {
  const pack = getAnatomyOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,
    { type: "IndividualDeclaration", iri: "anat:CardiovascularSystem", sourceLang: "fma" },
    {
      type: "ClassAssertion",
      classIri: FMA.CardiovascularSystem,
      individualIri: "anat:CardiovascularSystem",
      sourceLang: "fma",
    },
    { type: "IndividualDeclaration", iri: "anat:Heart", sourceLang: "fma" },
    { type: "ClassAssertion", classIri: FMA.Organ, individualIri: "anat:Heart", sourceLang: "fma" },
    {
      type: "DataPropertyAssertion",
      propertyIri: FMA.fma_id,
      subjectIri: "anat:Heart",
      value: "FMA:7088",
      sourceLang: "fma",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: FMA.part_of,
      subjectIri: "anat:Heart",
      objectIri: "anat:CardiovascularSystem",
      sourceLang: "fma",
    },

    { type: "IndividualDeclaration", iri: "anat:Pelvis", sourceLang: "opensim" },
    { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "anat:Pelvis", sourceLang: "opensim" },
    { type: "IndividualDeclaration", iri: "anat:Tibia", sourceLang: "opensim" },
    { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "anat:Tibia", sourceLang: "opensim" },
    { type: "IndividualDeclaration", iri: "anat:Quadriceps", sourceLang: "opensim" },
    { type: "ClassAssertion", classIri: FMA.SkeletalMuscle, individualIri: "anat:Quadriceps", sourceLang: "opensim" },
    {
      type: "DataPropertyAssertion",
      propertyIri: FMA.fma_id,
      subjectIri: "anat:Quadriceps",
      value: "FMA:22428",
      sourceLang: "opensim",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: FMA.attaches_to,
      subjectIri: "anat:Quadriceps",
      objectIri: "anat:Pelvis",
      sourceLang: "opensim",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: FMA.attaches_to,
      subjectIri: "anat:Quadriceps",
      objectIri: "anat:Tibia",
      sourceLang: "opensim",
    },

    { type: "IndividualDeclaration", iri: "anat:CardiacCycle", sourceLang: "modelica" },
    {
      type: "ClassAssertion",
      classIri: FMA.PhysiologicalProcess,
      individualIri: "anat:CardiacCycle",
      sourceLang: "modelica",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: FMA.participates_in,
      subjectIri: "anat:CardiacCycle",
      objectIri: "anat:Heart",
      sourceLang: "modelica",
    },
  ]);

  reasoner.classify();
  assert.equal(reasoner.checkConsistency().isConsistent, true);
  const violations = reasoner.validateShacl(pack.shaclShapes);
  assert.equal(violations.length, 0, `Expected no SHACL violations, got: ${JSON.stringify(violations)}`);
});

test("Anatomy SHACL shapes detect missing FMA ID, missing part_of, and single-attachment muscle", () => {
  const pack = getAnatomyOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,
    // Organ missing fma_id and part_of
    { type: "IndividualDeclaration", iri: "anat:BadOrgan", sourceLang: "test" },
    { type: "ClassAssertion", classIri: FMA.Organ, individualIri: "anat:BadOrgan", sourceLang: "test" },
    // Muscle with only 1 attachment
    { type: "IndividualDeclaration", iri: "anat:Femur", sourceLang: "test" },
    { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "anat:Femur", sourceLang: "test" },
    { type: "IndividualDeclaration", iri: "anat:BadMuscle", sourceLang: "test" },
    { type: "ClassAssertion", classIri: FMA.SkeletalMuscle, individualIri: "anat:BadMuscle", sourceLang: "test" },
    {
      type: "DataPropertyAssertion",
      propertyIri: FMA.fma_id,
      subjectIri: "anat:BadMuscle",
      value: "FMA:99999",
      sourceLang: "test",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: FMA.attaches_to,
      subjectIri: "anat:BadMuscle",
      objectIri: "anat:Femur",
      sourceLang: "test",
    },
  ]);

  reasoner.classify();
  const violations = reasoner.validateShacl(pack.shaclShapes);
  assert.ok(violations.length >= 3, `Expected >= 3 SHACL violations, got ${violations.length}`);
});

test("HUMAN_ANATOMY_CATALOG covers all 11 organ systems with unique FMA IDs and lookup helpers work", () => {
  const expectedSystems: AnatomicalSystemId[] = [
    "integumentary",
    "skeletal",
    "muscular",
    "cardiovascular",
    "respiratory",
    "nervous",
    "digestive",
    "urinary",
    "endocrine",
    "lymphatic",
    "reproductive",
  ];

  const seenFmaIds = new Set<string>();
  for (const entry of HUMAN_ANATOMY_CATALOG) {
    assert.ok(/^FMA:[0-9]+$/.test(entry.fmaId), `Invalid FMA ID format: ${entry.fmaId}`);
    assert.ok(/^UBERON:[0-9]+$/.test(entry.uberonId), `Invalid Uberon ID format: ${entry.uberonId}`);
    assert.equal(seenFmaIds.has(entry.fmaId), false, `Duplicate FMA ID: ${entry.fmaId}`);
    seenFmaIds.add(entry.fmaId);
  }

  for (const sys of expectedSystems) {
    const entries = getAnatomyBySystem(sys);
    assert.ok(entries.length >= 2, `Expected at least 2 catalog entries for system ${sys}`);
  }

  assert.equal(findAnatomyByFmaId("FMA:7088")?.name, "Heart");
  assert.equal(findAnatomyByFmaId("FMA7088")?.name, "Heart");
  assert.ok(findAnatomyByName("femur").some((e) => e.fmaId === "FMA:24474"));
});

test("getAnatomyPolyglotBridgeMappings covers all 10 biomedical and physiological languages", () => {
  const mappings = getAnatomyPolyglotBridgeMappings();
  assert.equal(mappings.length, 10);
  const langIds = new Set(mappings.map((m) => m.langId));
  for (const expected of [
    "opensim",
    "febio",
    "cellml",
    "nifti",
    "dicom-rt",
    "modelica",
    "pharmml",
    "bondgraph",
    "nmodl",
    "physicell",
  ]) {
    assert.ok(langIds.has(expected as (typeof mappings)[number]["langId"]), `Missing bridge mapping for ${expected}`);
  }
});
