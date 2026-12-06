// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { antimonyToSbmlFbcXml, antimonyToSbmlXml, parseAntimony } from "../src/index.js";

function attr(elem: XmlElement, name: string): string | undefined {
  return elem.attributes.find((a) => a.name === name)?.value;
}

function findChild(elem: XmlElement, name: string): XmlElement | undefined {
  return elem.children.find((c) => c.name === name);
}

function findChildren(elem: XmlElement, name: string): XmlElement[] {
  return elem.children.filter((c) => c.name === name);
}

const GLYCOLYSIS_ANTIMONY = `
model GlycolysisFbc()
  compartment cytosol = 1.5;
  compartment extracellular = 2.0;

  species glc in cytosol = 10.0;
  species atp in cytosol = 5.0;
  species g6p in cytosol = 0.0;
  species adp in cytosol = 1.0;
  species h in cytosol = 1.0;
  species pyr in extracellular = 0.0;

  glc fbc.chemicalFormula "C6H12O6";
  glc fbc.charge "0";
  atp formula "C10H12N5O13P3";
  atp charge "-4";
  g6p fbc.chemicalFormula "C6H11O9P";
  g6p fbc.charge "-2";
  adp.chemicalFormula = "C10H12N5O10P2";
  adp.charge = -3;
  h formula "H";
  h charge "1";
  pyr formula "C3H3O3";
  pyr charge "-1";

  lb_EX_glc = -10.0;
  ub_EX_glc = 0.0;

  EX_glc: glc -> ;
  HEX1: glc + atp => g6p + adp + h; 0 <= HEX1 <= 500
  PYK_SPLIT: g6p + adp => 2 pyr + atp;
  EX_pyr: pyr => ;

  PYK_SPLIT fbc.lowerFluxBound "0";
  PYK_SPLIT fbc.upperFluxBound "250";
  model maximize "EX_pyr";
end
`;

describe("@modelscript/antimony SBML Level 3 + FBC v2 Roundtrip Export", () => {
  test("exports Antimony compartments, reactions, species formulas, charges, bounds, and objectives to valid SBML L3 + FBC v2 XML", () => {
    const xml = antimonyToSbmlFbcXml(GLYCOLYSIS_ANTIMONY);
    const parsed = parseXmlSync(xml);
    assert.equal(parsed.errors.length, 0, `Unexpected XML syntax errors: ${JSON.stringify(parsed.errors)}`);

    const sbml = parsed.root;
    assert.ok(sbml);
    assert.equal(sbml.name, "sbml");
    assert.equal(attr(sbml, "xmlns"), "http://www.sbml.org/sbml/level3/version1/core");
    assert.equal(attr(sbml, "xmlns:fbc"), "http://www.sbml.org/sbml/level3/version1/fbc/version2");
    assert.equal(attr(sbml, "level"), "3");
    assert.equal(attr(sbml, "version"), "1");
    assert.equal(attr(sbml, "fbc:required"), "false");

    const model = findChild(sbml, "model");
    assert.ok(model);
    assert.equal(attr(model, "id"), "GlycolysisFbc");
    assert.equal(attr(model, "fbc:strict"), "true");

    // Compartments
    const listOfCompartments = findChild(model, "listOfCompartments");
    assert.ok(listOfCompartments);
    const comps = findChildren(listOfCompartments, "compartment");
    assert.equal(comps.length, 2);
    const cytosol = comps.find((c) => attr(c, "id") === "cytosol");
    const extra = comps.find((c) => attr(c, "id") === "extracellular");
    assert.equal(attr(cytosol!, "size"), "1.5");
    assert.equal(attr(extra!, "size"), "2");

    // Species formulas and charges
    const listOfSpecies = findChild(model, "listOfSpecies");
    assert.ok(listOfSpecies);
    const speciesMap = new Map(findChildren(listOfSpecies, "species").map((s) => [attr(s, "id")!, s]));
    assert.equal(attr(speciesMap.get("glc")!, "fbc:chemicalFormula"), "C6H12O6");
    assert.equal(attr(speciesMap.get("glc")!, "fbc:charge"), "0");
    assert.equal(attr(speciesMap.get("atp")!, "fbc:chemicalFormula"), "C10H12N5O13P3");
    assert.equal(attr(speciesMap.get("atp")!, "fbc:charge"), "-4");
    assert.equal(attr(speciesMap.get("adp")!, "fbc:chemicalFormula"), "C10H12N5O10P2");
    assert.equal(attr(speciesMap.get("adp")!, "fbc:charge"), "-3");
    assert.equal(attr(speciesMap.get("pyr")!, "compartment"), "extracellular");

    // Parameters lookup for flux bounds
    const listOfParameters = findChild(model, "listOfParameters");
    assert.ok(listOfParameters);
    const paramValues = new Map<string, number>();
    for (const p of findChildren(listOfParameters, "parameter")) {
      const pid = attr(p, "id")!;
      assert.equal(attr(p, "constant"), "true");
      paramValues.set(pid, Number(attr(p, "value")));
    }

    // Objectives
    const listOfObjectives = findChild(model, "fbc:listOfObjectives");
    assert.ok(listOfObjectives);
    const activeObjId = attr(listOfObjectives, "fbc:activeObjective");
    const objectiveElem = findChildren(listOfObjectives, "fbc:objective").find(
      (o) => attr(o, "fbc:id") === activeObjId,
    );
    assert.ok(objectiveElem);
    assert.equal(attr(objectiveElem, "fbc:type"), "maximize");
    const fluxObjList = findChild(objectiveElem, "fbc:listOfFluxObjectives");
    assert.ok(fluxObjList);
    const fluxObjs = findChildren(fluxObjList, "fbc:fluxObjective");
    assert.equal(fluxObjs.length, 1);
    assert.equal(attr(fluxObjs[0]!, "fbc:reaction"), "EX_pyr");
    assert.equal(attr(fluxObjs[0]!, "fbc:coefficient"), "1");

    // Reactions, stoichiometry, and resolved flux bounds
    const listOfReactions = findChild(model, "listOfReactions");
    assert.ok(listOfReactions);
    const rxnMap = new Map(findChildren(listOfReactions, "reaction").map((r) => [attr(r, "id")!, r]));
    assert.equal(rxnMap.size, 4);

    const exGlc = rxnMap.get("EX_glc")!;
    assert.equal(attr(exGlc, "reversible"), "true");
    assert.equal(paramValues.get(attr(exGlc, "fbc:lowerFluxBound")!), -10);
    assert.equal(paramValues.get(attr(exGlc, "fbc:upperFluxBound")!), 0);

    const hex1 = rxnMap.get("HEX1")!;
    assert.equal(attr(hex1, "reversible"), "false");
    assert.equal(paramValues.get(attr(hex1, "fbc:lowerFluxBound")!), 0);
    assert.equal(paramValues.get(attr(hex1, "fbc:upperFluxBound")!), 500);

    const pyk = rxnMap.get("PYK_SPLIT")!;
    assert.equal(paramValues.get(attr(pyk, "fbc:lowerFluxBound")!), 0);
    assert.equal(paramValues.get(attr(pyk, "fbc:upperFluxBound")!), 250);
    const pykProds = findChildren(findChild(pyk, "listOfProducts")!, "speciesReference");
    const pyrProd = pykProds.find((s) => attr(s, "species") === "pyr")!;
    assert.equal(attr(pyrProd, "stoichiometry"), "2");

    const exPyr = rxnMap.get("EX_pyr")!;
    assert.equal(paramValues.get(attr(exPyr, "fbc:lowerFluxBound")!), 0);
    assert.equal(paramValues.get(attr(exPyr, "fbc:upperFluxBound")!), 1000);
  });

  test("supports AntimonyDocument input with programmatic FBC options and preserves antimonyToSbmlXml", () => {
    const doc = parseAntimony(`
      model MinimalFbc()
        compartment c = 1;
        species A in c = 1, B in c = 0;
        R1: A -> B;
      end
    `);

    const xml = antimonyToSbmlFbcXml(doc, {
      speciesFormulas: { A: "CH4O", B: "CH2O" },
      speciesCharges: { A: 0, B: 0 },
      fluxBounds: { R1: { lower: -5, upper: 25 } },
      objective: { R1: 1 },
      objectiveSense: "minimize",
    });

    const parsed = parseXmlSync(xml);
    assert.equal(parsed.errors.length, 0);
    const model = findChild(parsed.root!, "model")!;
    const params = new Map(
      findChildren(findChild(model, "listOfParameters")!, "parameter").map((p) => [
        attr(p, "id")!,
        Number(attr(p, "value")),
      ]),
    );
    const r1 = findChildren(findChild(model, "listOfReactions")!, "reaction")[0]!;
    assert.equal(params.get(attr(r1, "fbc:lowerFluxBound")!), -5);
    assert.equal(params.get(attr(r1, "fbc:upperFluxBound")!), 25);

    const obj = findChild(findChild(model, "fbc:listOfObjectives")!, "fbc:objective")!;
    assert.equal(attr(obj, "fbc:type"), "minimize");

    const legacyXml = antimonyToSbmlXml(doc);
    assert.ok(legacyXml.includes("http://www.sbml.org/sbml/level3/version2/core"));
  });
});
