// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { lintSbmlFbcBalance, parseChemicalFormula, parseSbmlFbc, SbmlErrorCode } from "../src/index.js";

const GLYCOLYSIS_FBC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version1/core"
      xmlns:fbc="http://www.sbml.org/sbml/level3/version1/fbc/version2"
      level="3" version="1" fbc:required="false">
  <model id="GlycolysisFBC" name="Glycolysis FBA Subnetwork" fbc:strict="true">
    <listOfCompartments>
      <compartment id="cytosol" constant="true" size="1"/>
    </listOfCompartments>
    <listOfSpecies>
      <species id="M_glc_D_c" compartment="cytosol" fbc:chemicalFormula="C6H12O6" fbc:charge="0" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
      <species id="M_atp_c" compartment="cytosol" fbc:chemicalFormula="C10H12N5O13P3" fbc:charge="-4" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
      <species id="M_g6p_c" compartment="cytosol" fbc:chemicalFormula="C6H11O9P" fbc:charge="-2" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
      <species id="M_adp_c" compartment="cytosol" fbc:chemicalFormula="C10H12N5O10P2" fbc:charge="-3" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
      <species id="M_h_c" compartment="cytosol" fbc:chemicalFormula="H" fbc:charge="1" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
      <species id="M_pyr_c" compartment="cytosol" fbc:chemicalFormula="C3H3O3" fbc:charge="-1" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
    </listOfSpecies>
    <listOfParameters>
      <parameter id="cobra_default_lb" value="-1000" constant="true"/>
      <parameter id="cobra_0_bound" value="0" constant="true"/>
      <parameter id="cobra_default_ub" value="1000" constant="true"/>
      <parameter id="glc_uptake_lb" value="-10" constant="true"/>
    </listOfParameters>
    <fbc:listOfGeneProducts>
      <fbc:geneProduct fbc:id="G_hxk1" fbc:label="HXK1" fbc:name="Hexokinase 1"/>
      <fbc:geneProduct fbc:id="G_hxk2" fbc:label="HXK2" fbc:name="Hexokinase 2"/>
      <fbc:geneProduct fbc:id="G_pfk1" fbc:label="PFK1" fbc:name="Phosphofructokinase 1"/>
    </fbc:listOfGeneProducts>
    <fbc:listOfObjectives fbc:activeObjective="obj_pyr">
      <fbc:objective fbc:id="obj_pyr" fbc:type="maximize">
        <fbc:listOfFluxObjectives>
          <fbc:fluxObjective fbc:reaction="R_EX_pyr" fbc:coefficient="1"/>
        </fbc:listOfFluxObjectives>
      </fbc:objective>
    </fbc:listOfObjectives>
    <listOfReactions>
      <reaction id="R_EX_glc" reversible="true" fast="false" fbc:lowerFluxBound="glc_uptake_lb" fbc:upperFluxBound="cobra_0_bound">
        <listOfReactants>
          <speciesReference species="M_glc_D_c" stoichiometry="1" constant="true"/>
        </listOfReactants>
      </reaction>
      <reaction id="R_HEX1" reversible="false" fast="false" fbc:lowerFluxBound="cobra_0_bound" fbc:upperFluxBound="cobra_default_ub">
        <listOfReactants>
          <speciesReference species="M_glc_D_c" stoichiometry="1" constant="true"/>
          <speciesReference species="M_atp_c" stoichiometry="1" constant="true"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="M_g6p_c" stoichiometry="1" constant="true"/>
          <speciesReference species="M_adp_c" stoichiometry="1" constant="true"/>
          <speciesReference species="M_h_c" stoichiometry="1" constant="true"/>
        </listOfProducts>
        <fbc:geneProductAssociation>
          <fbc:or>
            <fbc:geneProductRef fbc:geneProduct="G_hxk1"/>
            <fbc:geneProductRef fbc:geneProduct="G_hxk2"/>
          </fbc:or>
        </fbc:geneProductAssociation>
      </reaction>
      <reaction id="R_PYK_SPLIT" reversible="false" fast="false" fbc:lowerFluxBound="cobra_0_bound" fbc:upperFluxBound="cobra_default_ub">
        <listOfReactants>
          <speciesReference species="M_g6p_c" stoichiometry="1" constant="true"/>
          <speciesReference species="M_adp_c" stoichiometry="1" constant="true"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="M_pyr_c" stoichiometry="2" constant="true"/>
          <speciesReference species="M_atp_c" stoichiometry="1" constant="true"/>
        </listOfProducts>
        <fbc:geneProductAssociation>
          <fbc:and>
            <fbc:geneProductRef fbc:geneProduct="G_pfk1"/>
            <fbc:or>
              <fbc:geneProductRef fbc:geneProduct="G_hxk1"/>
              <fbc:geneProductRef fbc:geneProduct="G_hxk2"/>
            </fbc:or>
          </fbc:and>
        </fbc:geneProductAssociation>
      </reaction>
      <reaction id="R_EX_pyr" reversible="false" fast="false" fbc:lowerFluxBound="cobra_0_bound" fbc:upperFluxBound="cobra_default_ub">
        <listOfReactants>
          <speciesReference species="M_pyr_c" stoichiometry="1" constant="true"/>
        </listOfReactants>
      </reaction>
    </listOfReactions>
  </model>
</sbml>`;

test("SBML FBC Parser: extracts species, reactions, stoichiometry, bounds, objective, formulas, charges, and geneRules", () => {
  const fbc = parseSbmlFbc(GLYCOLYSIS_FBC_XML);

  assert.equal(fbc.modelId, "GlycolysisFBC");
  assert.deepEqual(fbc.species, ["M_glc_D_c", "M_atp_c", "M_g6p_c", "M_adp_c", "M_h_c", "M_pyr_c"]);
  assert.deepEqual(fbc.reactions, ["R_EX_glc", "R_HEX1", "R_PYK_SPLIT", "R_EX_pyr"]);

  // Stoichiometry matrix S[species][reaction]
  assert.equal(fbc.stoichiometry.length, 6);
  assert.equal(fbc.stoichiometry[0]?.length, 4);
  // R_HEX1 (col 1): glc -1, atp -1, g6p +1, adp +1, h +1
  assert.equal(fbc.stoichiometry[0]?.[1], -1);
  assert.equal(fbc.stoichiometry[1]?.[1], -1);
  assert.equal(fbc.stoichiometry[2]?.[1], 1);
  assert.equal(fbc.stoichiometry[3]?.[1], 1);
  assert.equal(fbc.stoichiometry[4]?.[1], 1);
  // R_PYK_SPLIT (col 2): 2 M_pyr_c produced
  assert.equal(fbc.stoichiometry[5]?.[2], 2);

  // Flux bounds resolved from listOfParameters
  assert.deepEqual(fbc.lowerBounds, [-10, 0, 0, 0]);
  assert.deepEqual(fbc.upperBounds, [0, 1000, 1000, 1000]);

  // Objective
  assert.equal(fbc.activeObjective, "obj_pyr");
  assert.equal(fbc.objectiveSense, "maximize");
  assert.deepEqual(fbc.objective, { R_EX_pyr: 1 });
  assert.deepEqual(fbc.objectiveVector, [0, 0, 0, 1]);

  // Chemical formulas and charges
  assert.equal(fbc.speciesFormulas["M_glc_D_c"], "C6H12O6");
  assert.equal(fbc.speciesFormulas["M_atp_c"], "C10H12N5O13P3");
  assert.equal(fbc.speciesCharges["M_glc_D_c"], 0);
  assert.equal(fbc.speciesCharges["M_atp_c"], -4);
  assert.equal(fbc.speciesCharges["M_h_c"], 1);

  // Gene-protein-reaction (GPR) boolean rules
  assert.equal(fbc.geneRules["R_HEX1"], "G_hxk1 or G_hxk2");
  assert.equal(fbc.geneRules["R_PYK_SPLIT"], "G_pfk1 and (G_hxk1 or G_hxk2)");
});

test("SBML FBC Balance Linter: confirms balanced hexokinase reaction and catches atom & charge imbalances", () => {
  // 1. Balanced reaction (R_HEX1) + exchange reactions (skipped) + imbalanced reaction (R_BAD)
  const xmlWithImbalance = `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version1/core"
      xmlns:fbc="http://www.sbml.org/sbml/level3/version1/fbc/version2"
      level="3" version="1" fbc:required="false">
  <model id="BalanceTestModel">
    <listOfCompartments>
      <compartment id="c" constant="true" size="1"/>
    </listOfCompartments>
    <listOfSpecies>
      <species id="glc" compartment="c" fbc:chemicalFormula="C6H12O6" fbc:charge="0"/>
      <species id="atp" compartment="c" fbc:chemicalFormula="C10H12N5O13P3" fbc:charge="-4"/>
      <species id="g6p" compartment="c" fbc:chemicalFormula="C6H11O9P" fbc:charge="-2"/>
      <species id="adp" compartment="c" fbc:chemicalFormula="C10H12N5O10P2" fbc:charge="-3"/>
      <species id="h" compartment="c" fbc:chemicalFormula="H" fbc:charge="1"/>
      <species id="pyr" compartment="c" fbc:chemicalFormula="C3H3O3" fbc:charge="-1"/>
    </listOfSpecies>
    <listOfParameters>
      <parameter id="lb0" value="0" constant="true"/>
      <parameter id="ub1000" value="1000" constant="true"/>
    </listOfParameters>
    <listOfReactions>
      <reaction id="R_HEX1_BALANCED" reversible="false" fbc:lowerFluxBound="lb0" fbc:upperFluxBound="ub1000">
        <listOfReactants>
          <speciesReference species="glc" stoichiometry="1"/>
          <speciesReference species="atp" stoichiometry="1"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="g6p" stoichiometry="1"/>
          <speciesReference species="adp" stoichiometry="1"/>
          <speciesReference species="h" stoichiometry="1"/>
        </listOfProducts>
      </reaction>
      <reaction id="R_UNBALANCED_GLYCOLYSIS" reversible="false" fbc:lowerFluxBound="lb0" fbc:upperFluxBound="ub1000">
        <listOfReactants>
          <speciesReference species="glc" stoichiometry="1"/>
        </listOfReactants>
        <listOfProducts>
          <speciesReference species="pyr" stoichiometry="1"/>
        </listOfProducts>
      </reaction>
      <reaction id="R_EX_glc" reversible="true" fbc:lowerFluxBound="-10" fbc:upperFluxBound="0">
        <listOfReactants>
          <speciesReference species="glc" stoichiometry="1"/>
        </listOfReactants>
      </reaction>
    </listOfReactions>
  </model>
</sbml>`;

  const model = parseSbmlFbc(xmlWithImbalance);
  const diags = lintSbmlFbcBalance(model);

  // R_HEX1_BALANCED and R_EX_glc produce 0 diagnostics; R_UNBALANCED_GLYCOLYSIS produces atom + charge diagnostics
  assert.equal(diags.length, 2);

  const atomDiag = diags.find((d) => d.code === SbmlErrorCode.FBC_ATOM_IMBALANCE.code);
  assert.ok(atomDiag, "Expected FBC_ATOM_IMBALANCE diagnostic");
  assert.equal(atomDiag.severity, "error");
  assert.match(atomDiag.message, /R_UNBALANCED_GLYCOLYSIS/);
  assert.match(atomDiag.message, /C: -3/);
  assert.match(atomDiag.message, /H: -9/);
  assert.match(atomDiag.message, /O: -3/);

  const chargeDiag = diags.find((d) => d.code === SbmlErrorCode.FBC_CHARGE_IMBALANCE.code);
  assert.ok(chargeDiag, "Expected FBC_CHARGE_IMBALANCE diagnostic");
  assert.equal(chargeDiag.severity, "error");
  assert.match(chargeDiag.message, /R_UNBALANCED_GLYCOLYSIS/);
  assert.match(chargeDiag.message, /-1/);
});

test("SBML FBC Chemical Formula parser handles nested groups and rejects malformed formulas", () => {
  assert.deepEqual(parseChemicalFormula("C6H12O6"), { C: 6, H: 12, O: 6 });
  assert.deepEqual(parseChemicalFormula("Ca(OH)2"), { Ca: 1, O: 2, H: 2 });
  assert.deepEqual(parseChemicalFormula("Fe2(SO4)3"), { Fe: 2, S: 3, O: 12 });
  assert.equal(parseChemicalFormula("123bad"), null);
  assert.equal(parseChemicalFormula(""), null);
});
