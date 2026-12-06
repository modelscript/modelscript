// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  CHEBI,
  getBfoIofCoreAxioms,
  getBioChemOntologyPack,
  getBioChemPolyglotBridgeMappings,
  IOF,
  ONTOCAPE,
  QUDT_BIOCHEM,
  SBO,
  TableauReasoner,
} from "../src/index.js";

test("getBioChemOntologyPack emits expected axiom counts and declares all vocabulary terms", () => {
  const pack = getBioChemOntologyPack();
  assert.ok(pack.axioms.length > 0);
  assert.equal(pack.shaclShapes.length, 3);

  const classDecls = pack.axioms.filter((a) => a.type === "ClassDeclaration");
  const subClassAxioms = pack.axioms.filter((a) => a.type === "SubClassOf");
  const disjointAxioms = pack.axioms.filter((a) => a.type === "DisjointClasses");
  const objPropDecls = pack.axioms.filter((a) => a.type === "ObjectPropertyDeclaration");
  const dataPropDecls = pack.axioms.filter((a) => a.type === "DataPropertyDeclaration");

  // 6 ChEBI + 5 SBO + 7 ProcessUnit + 4 MaterialStream? (5 MaterialStream) + 2 UnitOperation + 12 QUDT_BIOCHEM = 37 classes
  assert.equal(classDecls.length, 37);
  assert.equal(subClassAxioms.length, 37);
  assert.equal(disjointAxioms.length, 6);
  assert.equal(objPropDecls.length, 6);
  assert.equal(dataPropDecls.length, 8);
  assert.equal(pack.axioms.length, 37 + 37 + 6 + 6 + 8);

  const declaredIris = new Set(classDecls.map((a) => a.iri));
  for (const kindIri of Object.values(QUDT_BIOCHEM)) {
    assert.ok(declaredIris.has(kindIri), `Expected ClassDeclaration for ${kindIri}`);
  }
  for (const iri of [
    CHEBI.ChemicalEntity,
    CHEBI.MolecularEntity,
    SBO.BiochemicalReaction,
    ONTOCAPE.ProcessUnit,
    ONTOCAPE.Bioreactor,
    ONTOCAPE.MaterialStream,
    ONTOCAPE.UnitOperation,
  ]) {
    assert.ok(declaredIris.has(iri), `Expected ClassDeclaration for ${iri}`);
  }
});

test("BioChem ontology pack aligns cleanly to BFO/IOF hierarchy and enforces disjointness", () => {
  const pack = getBioChemOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...pack.axioms]);
  reasoner.classify();

  assert.equal(reasoner.checkConsistency().isConsistent, true);

  // MaterialEntity alignments
  assert.equal(reasoner.isSubClassOf(CHEBI.ChemicalEntity, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(CHEBI.MolecularEntity, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(CHEBI.Metabolite, CHEBI.ChemicalEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.MaterialStream, BFO.MaterialEntity).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.FeedStream, BFO.MaterialEntity).holds, true);

  // Process alignments
  assert.equal(reasoner.isSubClassOf(SBO.BiochemicalReaction, BFO.Process).holds, true);
  assert.equal(reasoner.isSubClassOf(SBO.MetabolicReaction, BFO.Process).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.UnitOperation, BFO.Process).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.BatchRecipeStep, BFO.Process).holds, true);

  // IOF.Component alignments
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.ProcessUnit, IOF.Component).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.Bioreactor, ONTOCAPE.ProcessUnit).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.Bioreactor, IOF.Component).holds, true);
  assert.equal(reasoner.isSubClassOf(ONTOCAPE.Bioreactor, BFO.MaterialEntity).holds, true);

  // BFO.Quality alignments for bio/chem QUDT quantity kinds
  for (const kindIri of Object.values(QUDT_BIOCHEM)) {
    assert.equal(reasoner.isSubClassOf(kindIri, BFO.Quality).holds, true, `${kindIri} must subsume under BFO.Quality`);
  }

  // Disjointness violation check: QUDT quantity kinds are mutually disjoint
  const conflictReasoner = new TableauReasoner();
  conflictReasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,
    { type: "IndividualDeclaration", iri: "ex:q1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: QUDT_BIOCHEM.Molarity, individualIri: "ex:q1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: QUDT_BIOCHEM.Enthalpy, individualIri: "ex:q1", sourceLang: "test" },
  ]);
  conflictReasoner.classify();
  assert.equal(conflictReasoner.checkConsistency().isConsistent, false);

  // Disjointness violation check: ChemicalEntity vs BiochemicalReaction
  const crossConflictReasoner = new TableauReasoner();
  crossConflictReasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,
    { type: "IndividualDeclaration", iri: "ex:x1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: CHEBI.MolecularEntity, individualIri: "ex:x1", sourceLang: "test" },
    { type: "ClassAssertion", classIri: SBO.BiochemicalReaction, individualIri: "ex:x1", sourceLang: "test" },
  ]);
  crossConflictReasoner.classify();
  assert.equal(crossConflictReasoner.checkConsistency().isConsistent, false);
});

test("BioChem SHACL shapes pass for valid reactions, process units/bioreactors, and molecular entities", () => {
  const pack = getBioChemOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,

    // Valid molecular entities
    { type: "IndividualDeclaration", iri: "sbml:Glucose", sourceLang: "sbml" },
    { type: "ClassAssertion", classIri: CHEBI.Metabolite, individualIri: "sbml:Glucose", sourceLang: "sbml" },
    {
      type: "DataPropertyAssertion",
      propertyIri: CHEBI.has_chemical_formula,
      subjectIri: "sbml:Glucose",
      value: "C6H12O6",
      sourceLang: "sbml",
    },
    { type: "IndividualDeclaration", iri: "sbml:Pyruvate", sourceLang: "sbml" },
    { type: "ClassAssertion", classIri: CHEBI.MolecularEntity, individualIri: "sbml:Pyruvate", sourceLang: "sbml" },
    {
      type: "DataPropertyAssertion",
      propertyIri: CHEBI.has_chemical_formula,
      subjectIri: "sbml:Pyruvate",
      value: "C3H3O3-",
      sourceLang: "sbml",
    },

    // Valid reaction using rate law
    { type: "IndividualDeclaration", iri: "sbml:Glycolysis", sourceLang: "sbml" },
    {
      type: "ClassAssertion",
      classIri: SBO.BiochemicalReaction,
      individualIri: "sbml:Glycolysis",
      sourceLang: "sbml",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: SBO.has_reactant,
      subjectIri: "sbml:Glycolysis",
      objectIri: "sbml:Glucose",
      sourceLang: "sbml",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: SBO.has_product,
      subjectIri: "sbml:Glycolysis",
      objectIri: "sbml:Pyruvate",
      sourceLang: "sbml",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: SBO.has_rate_law,
      subjectIri: "sbml:Glycolysis",
      value: "k1 * Glucose",
      sourceLang: "sbml",
    },

    // Valid metabolic reaction (subclass) using flux bound instead of rate law
    { type: "IndividualDeclaration", iri: "sbml:FBA_Flux", sourceLang: "sbml" },
    {
      type: "ClassAssertion",
      classIri: SBO.MetabolicReaction,
      individualIri: "sbml:FBA_Flux",
      sourceLang: "sbml",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: SBO.has_reactant,
      subjectIri: "sbml:FBA_Flux",
      objectIri: "sbml:Glucose",
      sourceLang: "sbml",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: SBO.has_product,
      subjectIri: "sbml:FBA_Flux",
      objectIri: "sbml:Pyruvate",
      sourceLang: "sbml",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: SBO.has_flux_bound,
      subjectIri: "sbml:FBA_Flux",
      value: "[0, 10]",
      sourceLang: "sbml",
    },

    // Valid streams
    { type: "IndividualDeclaration", iri: "aspen:Feed1", sourceLang: "aspen" },
    { type: "ClassAssertion", classIri: ONTOCAPE.FeedStream, individualIri: "aspen:Feed1", sourceLang: "aspen" },
    { type: "IndividualDeclaration", iri: "aspen:Prod1", sourceLang: "aspen" },
    { type: "ClassAssertion", classIri: ONTOCAPE.ProductStream, individualIri: "aspen:Prod1", sourceLang: "aspen" },

    // Valid ProcessUnit with thermo package
    { type: "IndividualDeclaration", iri: "aspen:Reactor1", sourceLang: "aspen" },
    { type: "ClassAssertion", classIri: ONTOCAPE.ProcessUnit, individualIri: "aspen:Reactor1", sourceLang: "aspen" },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: ONTOCAPE.has_inlet_stream,
      subjectIri: "aspen:Reactor1",
      objectIri: "aspen:Feed1",
      sourceLang: "aspen",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: ONTOCAPE.has_outlet_stream,
      subjectIri: "aspen:Reactor1",
      objectIri: "aspen:Prod1",
      sourceLang: "aspen",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: ONTOCAPE.has_thermo_package,
      subjectIri: "aspen:Reactor1",
      value: "NRTL",
      sourceLang: "aspen",
    },

    // Valid Bioreactor (subclass of ProcessUnit) with recipe reference
    { type: "IndividualDeclaration", iri: "s88:Bio1", sourceLang: "s88" },
    { type: "ClassAssertion", classIri: ONTOCAPE.Bioreactor, individualIri: "s88:Bio1", sourceLang: "s88" },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: ONTOCAPE.has_inlet_stream,
      subjectIri: "s88:Bio1",
      objectIri: "aspen:Feed1",
      sourceLang: "s88",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: ONTOCAPE.has_outlet_stream,
      subjectIri: "s88:Bio1",
      objectIri: "aspen:Prod1",
      sourceLang: "s88",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: ONTOCAPE.has_recipe_reference,
      subjectIri: "s88:Bio1",
      value: "S88-Master-Fermentation-v2",
      sourceLang: "s88",
    },
  ]);
  reasoner.classify();

  const violations = reasoner.validateShacl(pack.shaclShapes);
  assert.equal(violations.length, 0);
});

test("BioChem SHACL shapes detect missing reaction participants/kinetics, bioreactor streams/recipe, and molecular formulas", () => {
  const pack = getBioChemOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...pack.axioms,

    // Incomplete BiochemicalReaction
    { type: "IndividualDeclaration", iri: "sbml:BadRxn", sourceLang: "sbml" },
    {
      type: "ClassAssertion",
      classIri: SBO.BiochemicalReaction,
      individualIri: "sbml:BadRxn",
      sourceLang: "sbml",
    },

    // Incomplete Bioreactor (inherits ProcessUnit shape)
    { type: "IndividualDeclaration", iri: "gproms:BadBio", sourceLang: "gproms" },
    {
      type: "ClassAssertion",
      classIri: ONTOCAPE.Bioreactor,
      individualIri: "gproms:BadBio",
      sourceLang: "gproms",
    },

    // MolecularEntity missing chemical formula
    { type: "IndividualDeclaration", iri: "chebi:MissingFormula", sourceLang: "chebi" },
    {
      type: "ClassAssertion",
      classIri: CHEBI.MolecularEntity,
      individualIri: "chebi:MissingFormula",
      sourceLang: "chebi",
    },

    // MolecularEntity with malformed chemical formula
    { type: "IndividualDeclaration", iri: "chebi:BadFormula", sourceLang: "chebi" },
    {
      type: "ClassAssertion",
      classIri: CHEBI.MolecularEntity,
      individualIri: "chebi:BadFormula",
      sourceLang: "chebi",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: CHEBI.has_chemical_formula,
      subjectIri: "chebi:BadFormula",
      value: "123 invalid formula",
      sourceLang: "chebi",
    },
  ]);
  reasoner.classify();

  const violations = reasoner.validateShacl(pack.shaclShapes);

  // Reaction violations: reactant, product, rate_law/flux_bound
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "sbml:BadRxn" &&
        v.resultPath === SBO.has_reactant &&
        v.constraintComponent === "sh:MinCountConstraintComponent",
    ),
  );
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "sbml:BadRxn" &&
        v.resultPath === SBO.has_product &&
        v.constraintComponent === "sh:MinCountConstraintComponent",
    ),
  );
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "sbml:BadRxn" &&
        v.resultPath === SBO.has_rate_law &&
        v.constraintComponent === "sh:OrConstraintComponent",
    ),
  );

  // Bioreactor violations: inlet_stream, outlet_stream, thermo_package/recipe_reference
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "gproms:BadBio" &&
        v.resultPath === ONTOCAPE.has_inlet_stream &&
        v.constraintComponent === "sh:MinCountConstraintComponent",
    ),
  );
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "gproms:BadBio" &&
        v.resultPath === ONTOCAPE.has_outlet_stream &&
        v.constraintComponent === "sh:MinCountConstraintComponent",
    ),
  );
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "gproms:BadBio" &&
        v.resultPath === ONTOCAPE.has_thermo_package &&
        v.constraintComponent === "sh:OrConstraintComponent",
    ),
  );

  // MolecularEntity formula violations
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "chebi:MissingFormula" &&
        v.resultPath === CHEBI.has_chemical_formula &&
        v.constraintComponent === "sh:MinCountConstraintComponent",
    ),
  );
  assert.ok(
    violations.some(
      (v) =>
        v.focusNode === "chebi:BadFormula" &&
        v.resultPath === CHEBI.has_chemical_formula &&
        v.constraintComponent === "sh:PatternConstraintComponent",
    ),
  );
  assert.equal(violations.length, 8);
});

test("getBioChemPolyglotBridgeMappings covers all 8 biochem/process languages with valid BFO/IOF alignments", () => {
  const mappings = getBioChemPolyglotBridgeMappings();
  const expectedLangs = ["sbml", "antimony", "cantera", "chemkin", "aspen", "gproms", "dexpi", "s88"];
  assert.deepEqual(
    mappings.map((m) => m.langId),
    expectedLangs,
  );

  const pack = getBioChemOntologyPack();
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...pack.axioms]);
  reasoner.classify();

  for (const mapping of mappings) {
    assert.ok(mapping.domainFocus.length > 0);
    assert.ok(mapping.primaryOntologyIris.length > 0);
    assert.ok(mapping.constructMappings.length > 0);
    assert.ok(mapping.bridgingAxiomClasses.length > 0);
    assert.ok(mapping.canonicalUnitsSystem.length > 0);

    for (const cm of mapping.constructMappings) {
      assert.ok(
        cm.ontologyClassIri === cm.bfoIofSuperClassIri ||
          reasoner.isSubClassOf(cm.ontologyClassIri, cm.bfoIofSuperClassIri).holds,
        `Mapping ${mapping.langId}:${cm.constructKind} (${cm.ontologyClassIri}) must align under ${cm.bfoIofSuperClassIri}`,
      );
    }
  }
});
