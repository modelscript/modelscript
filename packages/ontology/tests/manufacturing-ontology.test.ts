// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  buildManufacturingOntologyAxioms,
  buildManufacturingShaclShapes,
  getBfoIofCoreAxioms,
  IOF_MFG,
  MFG_RELATIONS,
  TableauReasoner,
  WasmOntologyStore,
} from "../src/index.js";

test("Manufacturing ontology axioms load into WasmOntologyStore and subsume under BFO/IOF", () => {
  const store = new WasmOntologyStore();
  store.registerSourceLanguage("bfo");
  store.registerSourceLanguage("iof");
  store.registerSourceLanguage("iof-mfg");

  store.addAxioms("bfo", getBfoIofCoreAxioms());
  const mfgAxioms = buildManufacturingOntologyAxioms();
  store.addAxioms("iof-mfg", mfgAxioms);

  assert.ok(mfgAxioms.length > 0);
  const subtractiveSupers = store.getSuperClasses(IOF_MFG.SubtractiveProcess);
  assert.ok(
    subtractiveSupers.some((a) => a.type === "SubClassOf" && a.superClassIri === IOF_MFG.UnitManufacturingProcess),
  );

  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...mfgAxioms]);
  reasoner.classify();
  const consistency = reasoner.checkConsistency();
  assert.equal(consistency.isConsistent, true);

  assert.ok(reasoner.isSubClassOf(IOF_MFG.SubtractiveProcess, IOF_MFG.UnitManufacturingProcess));
  assert.ok(reasoner.isSubClassOf(IOF_MFG.SubtractiveProcess, BFO.Process));
  assert.ok(reasoner.isSubClassOf(IOF_MFG.AdditiveProcess, IOF_MFG.UnitManufacturingProcess));
  assert.ok(reasoner.isSubClassOf(IOF_MFG.HeatTreatmentProcess, IOF_MFG.UnitManufacturingProcess));
});

test("Manufacturing SHACL shapes pass on valid UMP + CapabilityEnvelope + ProcessPlan graph", () => {
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...buildManufacturingOntologyAxioms(),
    { type: "IndividualDeclaration", iri: "mfg:wp_in", sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: IOF_MFG.Workpiece, individualIri: "mfg:wp_in", sourceLang: "iof-mfg" },
    { type: "IndividualDeclaration", iri: "mfg:wp_out", sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: IOF_MFG.Workpiece, individualIri: "mfg:wp_out", sourceLang: "iof-mfg" },
    { type: "IndividualDeclaration", iri: "mfg:mill_1", sourceLang: "iof-mfg" },
    {
      type: "ClassAssertion",
      classIri: IOF_MFG.SubtractiveProcess,
      individualIri: "mfg:mill_1",
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: MFG_RELATIONS.transforms_input,
      subjectIri: "mfg:mill_1",
      objectIri: "mfg:wp_in",
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: MFG_RELATIONS.produces_output,
      subjectIri: "mfg:mill_1",
      objectIri: "mfg:wp_out",
      sourceLang: "iof-mfg",
    },
    { type: "IndividualDeclaration", iri: "mfg:env_1", sourceLang: "iof-mfg" },
    {
      type: "ClassAssertion",
      classIri: IOF_MFG.CapabilityEnvelope,
      individualIri: "mfg:env_1",
      sourceLang: "iof-mfg",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: MFG_RELATIONS.tolerance_min_mm,
      subjectIri: "mfg:env_1",
      value: "0.01",
      sourceLang: "iof-mfg",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: MFG_RELATIONS.max_spindle_rpm,
      subjectIri: "mfg:env_1",
      value: "8100",
      sourceLang: "iof-mfg",
    },
    { type: "IndividualDeclaration", iri: "mfg:plan_1", sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: IOF_MFG.ProcessPlan, individualIri: "mfg:plan_1", sourceLang: "iof-mfg" },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: MFG_RELATIONS.has_step,
      subjectIri: "mfg:plan_1",
      objectIri: "mfg:mill_1",
      sourceLang: "iof-mfg",
    },
  ]);
  reasoner.classify();

  const violations = reasoner.validateShacl(buildManufacturingShaclShapes());
  assert.equal(violations.length, 0);
});

test("Manufacturing SHACL shapes detect missing UMP ports, empty ProcessPlan, and non-positive envelope values", () => {
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...buildManufacturingOntologyAxioms(),
    { type: "IndividualDeclaration", iri: "mfg:bad_ump", sourceLang: "iof-mfg" },
    {
      type: "ClassAssertion",
      classIri: IOF_MFG.AdditiveProcess,
      individualIri: "mfg:bad_ump",
      sourceLang: "iof-mfg",
    },
    { type: "IndividualDeclaration", iri: "mfg:bad_env", sourceLang: "iof-mfg" },
    {
      type: "ClassAssertion",
      classIri: IOF_MFG.CapabilityEnvelope,
      individualIri: "mfg:bad_env",
      sourceLang: "iof-mfg",
    },
    {
      type: "DataPropertyAssertion",
      propertyIri: MFG_RELATIONS.max_power_kw,
      subjectIri: "mfg:bad_env",
      value: "0",
      sourceLang: "iof-mfg",
    },
    { type: "IndividualDeclaration", iri: "mfg:empty_plan", sourceLang: "iof-mfg" },
    {
      type: "ClassAssertion",
      classIri: IOF_MFG.ProcessPlan,
      individualIri: "mfg:empty_plan",
      sourceLang: "iof-mfg",
    },
  ]);
  reasoner.classify();

  const violations = reasoner.validateShacl(buildManufacturingShaclShapes());
  assert.ok(violations.some((v) => v.focusNode === "mfg:bad_ump" && v.resultPath === MFG_RELATIONS.transforms_input));
  assert.ok(violations.some((v) => v.focusNode === "mfg:bad_ump" && v.resultPath === MFG_RELATIONS.produces_output));
  assert.ok(violations.some((v) => v.focusNode === "mfg:bad_env" && v.resultPath === MFG_RELATIONS.max_power_kw));
  assert.ok(violations.some((v) => v.focusNode === "mfg:empty_plan" && v.resultPath === MFG_RELATIONS.has_step));
});
