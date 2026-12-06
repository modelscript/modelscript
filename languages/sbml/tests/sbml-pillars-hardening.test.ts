// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, UnifiedWorkspace, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  SbmlErrorCode,
  executeSbmlAction,
  getSbmlDocumentSymbols,
  getSbmlHover,
  lintSbml,
  lintSbmlFbcBalance,
  lowerSbmlToDae,
  parseSbml,
  parseSbmlFbc,
  sbmlActionHandlers,
  sbmlLanguage,
  simulateSbmlGillespie,
  simulateSbmlReactions,
  validateSbml,
} from "../src/index.js";
import { sbmlBenchmarkAdapter } from "./sbml-benchmark-runner.js";

const CLEAN_CONSECUTIVE_SBML = `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level2/version4" level="2" version="4">
  <model id="ConsecutiveDecay" name="A -> B -> C Chain">
    <listOfCompartments>
      <compartment id="cytosol" size="1.0" constant="true"/>
    </listOfCompartments>
    <listOfSpecies>
      <species id="A" name="Reactant A" compartment="cytosol" initialConcentration="4.0" constant="false"/>
      <species id="B" name="Intermediate B" compartment="cytosol" initialConcentration="0.0" constant="false"/>
      <species id="C" name="Product C" compartment="cytosol" initialConcentration="0.0" constant="false"/>
    </listOfSpecies>
    <listOfParameters>
      <parameter id="k1" value="0.5" constant="true"/>
      <parameter id="k2" value="0.2" constant="true"/>
    </listOfParameters>
    <listOfReactions>
      <reaction id="r1" name="First step" reversible="false">
        <listOfReactants>
          <speciesReference species="A" stoichiometry="1"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="B" stoichiometry="1"/>
        </listOfProducts>
        <kineticLaw>
          <formula>k1 * A</formula>
        </kineticLaw>
      </reaction>
      <reaction id="r2" name="Second step" reversible="false">
        <listOfReactants>
          <speciesReference species="B" stoichiometry="1"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="C" stoichiometry="1"/>
        </listOfProducts>
        <kineticLaw>
          <formula>k2 * B</formula>
        </kineticLaw>
      </reaction>
    </listOfReactions>
  </model>
</sbml>`;

describe("@modelscript/sbml Pillar Hardening", () => {
  test("Negative error-code coverage: triggers all declared codes M8800 through M8813", () => {
    // M8800: Malformed XML / missing <model> element via LSP validator
    const syntaxDiags = validateSbml("<not-sbml><foo/></not-sbml>");
    assert.equal(syntaxDiags.length, 1);
    assert.equal(syntaxDiags[0]?.code, "M8800");
    assert.equal(syntaxDiags[0]?.severity, 1);

    // M8801..M8810: Core SBML linter diagnostics
    const flawedCoreXml = `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level2/version4" level="2" version="4">
  <model id="">
    <listOfCompartments>
      <compartment id="cytosol" size="1.0"/>
      <compartment id="badComp" size="-2.0"/>
    </listOfCompartments>
    <listOfSpecies>
      <species id="S_valid" compartment="cytosol" initialConcentration="2.0"/>
      <species id="S_noComp" compartment="missing_comp" initialAmount="-3.0"/>
      <species id="S_negConc" compartment="cytosol" initialConcentration="-1.5"/>
    </listOfSpecies>
    <listOfReactions>
      <reaction id="r_empty" reversible="false"/>
      <reaction id="r_noLaw" reversible="false">
        <listOfReactants>
          <speciesReference species="S_valid" stoichiometry="0"/>
          <speciesReference species="GhostReactant" stoichiometry="1"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="GhostProduct" stoichiometry="-1"/>
        </listOfProducts>
        <listOfModifiers>
          <modifierSpeciesReference species="GhostModifier"/>
        </listOfModifiers>
      </reaction>
      <reaction id="r_undefParam_circular" reversible="false">
        <listOfReactants>
          <speciesReference species="S_valid" stoichiometry="1"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="S_valid" stoichiometry="1"/>
        </listOfProducts>
        <kineticLaw>
          <formula>missing_k * S_valid</formula>
        </kineticLaw>
      </reaction>
    </listOfReactions>
  </model>
</sbml>`;

    const coreDoc = parseSbml(flawedCoreXml);
    const coreDiags = lintSbml(coreDoc);
    const coreCodes = new Set(coreDiags.map((d) => d.code));

    assert.ok(coreCodes.has(SbmlErrorCode.MISSING_MODEL_ID.code), "Expected M8801");
    assert.ok(coreCodes.has(SbmlErrorCode.UNDEFINED_COMPARTMENT_REFERENCE.code), "Expected M8802");
    assert.ok(coreCodes.has(SbmlErrorCode.UNDEFINED_SPECIES_REFERENCE.code), "Expected M8803");
    assert.ok(coreCodes.has(SbmlErrorCode.NEGATIVE_COMPARTMENT_SIZE.code), "Expected M8804");
    assert.ok(coreCodes.has(SbmlErrorCode.NEGATIVE_INITIAL_AMOUNT_CONCENTRATION.code), "Expected M8805");
    assert.ok(coreCodes.has(SbmlErrorCode.EMPTY_REACTION.code), "Expected M8806");
    assert.ok(coreCodes.has(SbmlErrorCode.MISSING_KINETIC_LAW.code), "Expected M8807");
    assert.ok(coreCodes.has(SbmlErrorCode.NEGATIVE_STOICHIOMETRY.code), "Expected M8808");
    assert.ok(coreCodes.has(SbmlErrorCode.UNDEFINED_KINETIC_PARAMETER.code), "Expected M8809");
    assert.ok(coreCodes.has(SbmlErrorCode.CIRCULAR_SPECIES_ASSIGNMENT.code), "Expected M8810");

    // Verify specific M8803 roles and M8807/M8808 details
    assert.ok(coreDiags.some((d) => d.code === 8803 && d.message.includes("reactant species 'GhostReactant'")));
    assert.ok(coreDiags.some((d) => d.code === 8803 && d.message.includes("product species 'GhostProduct'")));
    assert.ok(coreDiags.some((d) => d.code === 8803 && d.message.includes("modifier species 'GhostModifier'")));
    assert.ok(coreDiags.some((d) => d.code === 8807 && d.severity === "warning"));
    assert.ok(coreDiags.some((d) => d.code === 8808 && d.severity === "error"));

    // M8811, M8812, M8813: FBC atom/charge balance & invalid chemical formula
    const flawedFbcXml = `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version1/core"
      xmlns:fbc="http://www.sbml.org/sbml/level3/version1/fbc/version2"
      level="3" version="1" fbc:required="false">
  <model id="FbcErrors">
    <listOfCompartments>
      <compartment id="c" constant="true" size="1"/>
    </listOfCompartments>
    <listOfSpecies>
      <species id="glc" compartment="c" fbc:chemicalFormula="C6H12O6" fbc:charge="0"/>
      <species id="pyr" compartment="c" fbc:chemicalFormula="C3H3O3" fbc:charge="-1"/>
      <species id="bad_sp" compartment="c" fbc:chemicalFormula="123_invalid" fbc:charge="0"/>
    </listOfSpecies>
    <listOfReactions>
      <reaction id="R_imbalanced" reversible="false">
        <listOfReactants><speciesReference species="glc" stoichiometry="1"/></listOfReactants>
        <listOfProducts><speciesReference species="pyr" stoichiometry="1"/></listOfProducts>
      </reaction>
    </listOfReactions>
  </model>
</sbml>`;

    const fbcModel = parseSbmlFbc(flawedFbcXml);
    const fbcDiags = lintSbmlFbcBalance(fbcModel);
    const fbcCodes = new Set(fbcDiags.map((d) => d.code));

    assert.ok(fbcCodes.has(SbmlErrorCode.FBC_ATOM_IMBALANCE.code), "Expected M8811");
    assert.ok(fbcCodes.has(SbmlErrorCode.FBC_CHARGE_IMBALANCE.code), "Expected M8812");
    assert.ok(fbcCodes.has(SbmlErrorCode.FBC_INVALID_CHEMICAL_FORMULA.code), "Expected M8813");
  });

  test("LSP services: diagnostics, symbols, hover across tags, actions, and UnifiedWorkspace indexing", async () => {
    // Clean document has zero diagnostics
    assert.equal(validateSbml(CLEAN_CONSECUTIVE_SBML).length, 0);

    // Document symbols
    const symbols = getSbmlDocumentSymbols(CLEAN_CONSECUTIVE_SBML);
    assert.equal(symbols.length, 1);
    const rootSym = symbols[0]!;
    assert.equal(rootSym.name, "ConsecutiveDecay");
    assert.ok(rootSym.children?.some((c) => c.name === "A"));
    assert.ok(rootSym.children?.some((c) => c.name === "B"));
    assert.ok(rootSym.children?.some((c) => c.name === "r1"));
    assert.ok(rootSym.children?.some((c) => c.name === "r2"));

    // Hover on <species>, <speciesReference>, <reaction>, and outside
    const lines = CLEAN_CONSECUTIVE_SBML.split("\n");
    const speciesLine = lines.findIndex((l) => l.includes('<species id="A"'));
    const refLine = lines.findIndex((l) => l.includes('<speciesReference species="B"'));
    const rxnLine = lines.findIndex((l) => l.includes('<reaction id="r1"'));
    assert.ok(speciesLine >= 0 && refLine >= 0 && rxnLine >= 0);

    const spHover = getSbmlHover(CLEAN_CONSECUTIVE_SBML, { line: speciesLine, character: 12 });
    assert.ok(spHover?.contents.value.includes("SBML Species: **A**"));

    const refHover = getSbmlHover(CLEAN_CONSECUTIVE_SBML, { line: refLine, character: 16 });
    assert.ok(refHover?.contents.value.includes("SBML Species: **B**"));

    const rxnHover = getSbmlHover(CLEAN_CONSECUTIVE_SBML, { line: rxnLine, character: 12 });
    assert.ok(rxnHover?.contents.value.includes("SBML Reaction: **r1**"));
    assert.ok(rxnHover?.contents.value.includes("k1 * A"));

    const noHover = getSbmlHover(CLEAN_CONSECUTIVE_SBML, { line: 0, character: 2 });
    assert.equal(noHover, null);

    // Action handlers & executeSbmlAction
    const lintHandlerRes = await sbmlActionHandlers["lint_sbml"]!({ documentText: CLEAN_CONSECUTIVE_SBML });
    assert.deepEqual(lintHandlerRes, []);
    const daeAction = await executeSbmlAction("sbml_to_dae", CLEAN_CONSECUTIVE_SBML);
    assert.equal(daeAction.variableCount, daeAction.equationCount);

    // UnifiedWorkspace indexing
    const ws = new UnifiedWorkspace(sbmlLanguage);
    ws.setDocument("file:///bio/chain.sbml", CLEAN_CONSECUTIVE_SBML);
    assert.ok(ws.findSymbolsByName("ConsecutiveDecay").length >= 1);
    assert.ok(ws.findSymbolsByName("k1").length >= 1);
    assert.ok(ws.findSymbolsByName("r2").length >= 1);
  });

  test("DAE arena lowering: verifies DAEBuilder squareness, variable metadata, custom builder, and jump channels", () => {
    const doc = parseSbml(CLEAN_CONSECUTIVE_SBML);
    const customBuilder = new DAEBuilder(undefined, "CustomChainDae");
    const dae = lowerSbmlToDae(doc, { builder: customBuilder, emitJumps: true });

    const vars = dae.variables();
    const eqs = dae.equations();
    assert.equal(vars.length, 8, "1 compartment + 2 params + 3 species + 2 reactions = 8 vars");
    assert.equal(vars.length, eqs.length, "SBML DAE must be structurally square");

    const k1Var = dae.variable("param_k1");
    assert.ok(k1Var);
    assert.equal(k1Var.variability, Variability.Parameter);
    assert.equal(k1Var.start, 0.5);

    const aVar = dae.variable("S_A");
    assert.ok(aVar);
    assert.equal(aVar.variability, Variability.Continuous);
    assert.equal(aVar.start, 4.0);

    assert.notEqual(dae.lookupVariable("v_r1"), -1);
    assert.notEqual(dae.lookupVariable("v_r2"), -1);

    // Jump SSA lowering verification
    assert.equal(dae.jumps.count, 2);
    assert.equal(dae.jumps.getJumps().length, 2);
  });

  test("Numerical benchmarks: verifies ODE trajectory RMSE against analytical solution, mass conservation, and benchmark adapter", async () => {
    const doc = parseSbml(CLEAN_CONSECUTIVE_SBML);
    const k1 = 0.5;
    const k2 = 0.2;
    const a0 = 4.0;

    const exactA = (t: number) => a0 * Math.exp(-k1 * t);
    const exactB = (t: number) => ((a0 * k1) / (k2 - k1)) * (Math.exp(-k1 * t) - Math.exp(-k2 * t));

    for (const method of ["rk4", "rosenbrock"] as const) {
      const sim = simulateSbmlReactions(doc, { duration: 5.0, timeStep: 0.02, method });
      let sumSqA = 0;
      let sumSqB = 0;
      let maxMassErr = 0;

      for (const step of sim.trajectory) {
        const a = step.concentrations["A"] ?? 0;
        const b = step.concentrations["B"] ?? 0;
        const c = step.concentrations["C"] ?? 0;
        sumSqA += (a - exactA(step.time)) ** 2;
        sumSqB += (b - exactB(step.time)) ** 2;
        maxMassErr = Math.max(maxMassErr, Math.abs(a + b + c - a0));
      }

      const rmseA = Math.sqrt(sumSqA / sim.trajectory.length);
      const rmseB = Math.sqrt(sumSqB / sim.trajectory.length);
      const tol = method === "rk4" ? 1e-4 : 5e-3;
      assert.ok(rmseA <= tol, `${method} RMSE(A) = ${rmseA} exceeded tolerance ${tol}`);
      assert.ok(rmseB <= tol, `${method} RMSE(B) = ${rmseB} exceeded tolerance ${tol}`);
      assert.ok(maxMassErr <= 1e-9, `${method} mass conservation residual = ${maxMassErr}`);
    }

    // Stochastic Gillespie SSA mass conservation
    doc.model.species.get("A")!.initialAmount = 200;
    doc.model.species.get("A")!.initialConcentration = undefined;
    const ssa = simulateSbmlGillespie(doc, { duration: 4.0, seed: 99 });
    const finalSum = (ssa.finalCounts["A"] ?? 0) + (ssa.finalCounts["B"] ?? 0) + (ssa.finalCounts["C"] ?? 0);
    assert.equal(finalSum, 200);

    // Benchmark adapter check
    const benchResults = await sbmlBenchmarkAdapter.runCases({ tolerance: 1e-3 });
    assert.ok(benchResults.length >= 2);
    for (const r of benchResults) {
      assert.equal(r.passed, true, `Benchmark ${r.id} failed: rmse=${r.measuredError}`);
      assert.ok((r.measuredError ?? Infinity) <= 1e-3);
    }
  });
});
