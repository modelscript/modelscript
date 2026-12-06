// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildDexpiPidDiagram, buildMetabolicFluxDiagram } from "@modelscript/diagram";
import {
  createOmexBundle,
  parseBatchMlRecipe,
  parseDexpiPid,
  parseOmexManifestXml,
  validateBatchRecipe,
  validateOmexBundle,
} from "@modelscript/exchange";
import {
  CHEBI,
  ONTOCAPE,
  SBO,
  TableauReasoner,
  getBfoIofCoreAxioms,
  getBioChemOntologyPack,
  type OWL2Axiom,
} from "@modelscript/ontology";
import { runDynamicFba, verifyNetworkBalances, type NetworkReactionSpec } from "@modelscript/simulate";

const __dirname = dirname(fileURLToPath(import.meta.url));

function readTwinArtifact(filename: string): string {
  return readFileSync(join(__dirname, filename), "utf8");
}

interface ParsedSbmlSpecies {
  id: string;
  name: string;
  compartment: string;
  formula?: string;
  charge?: number;
}

interface ParsedSbmlReaction {
  id: string;
  name: string;
  reversible: boolean;
  reactants: Record<string, number>;
  products: Record<string, number>;
}

function parseAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    attrs[match[1]!] = match[2]!;
  }
  return attrs;
}

function parseSbmlModel(xml: string): {
  species: ParsedSbmlSpecies[];
  reactions: ParsedSbmlReaction[];
} {
  const species: ParsedSbmlSpecies[] = [];
  const speciesRe = /<species\b([^>]*)\/>/g;
  let sMatch: RegExpExecArray | null;
  while ((sMatch = speciesRe.exec(xml)) !== null) {
    const attrs = parseAttrs(sMatch[1]!);
    const sp: ParsedSbmlSpecies = {
      id: attrs["id"] ?? "",
      name: attrs["name"] ?? attrs["id"] ?? "",
      compartment: attrs["compartment"] ?? "c",
    };
    if (attrs["fbc:chemicalFormula"]) sp.formula = attrs["fbc:chemicalFormula"];
    if (attrs["fbc:charge"] !== undefined) sp.charge = Number(attrs["fbc:charge"]);
    species.push(sp);
  }

  const reactions: ParsedSbmlReaction[] = [];
  const rxnRe = /<reaction\b([^>]*)>([\s\S]*?)<\/reaction>/g;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = rxnRe.exec(xml)) !== null) {
    const attrs = parseAttrs(rMatch[1]!);
    const body = rMatch[2]!;

    const extractRefs = (tag: string): Record<string, number> => {
      const result: Record<string, number> = {};
      const blockMatch = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body);
      if (!blockMatch) return result;
      const refRe = /<speciesReference\b([^>]*)\/>/g;
      let refMatch: RegExpExecArray | null;
      while ((refMatch = refRe.exec(blockMatch[1]!)) !== null) {
        const refAttrs = parseAttrs(refMatch[1]!);
        const spId = refAttrs["species"];
        const stoich = Number(refAttrs["stoichiometry"] ?? "1");
        if (spId) result[spId] = (result[spId] ?? 0) + stoich;
      }
      return result;
    };

    reactions.push({
      id: attrs["id"] ?? "",
      name: attrs["name"] ?? attrs["id"] ?? "",
      reversible: attrs["reversible"] === "true",
      reactants: extractRefs("listOfReactants"),
      products: extractRefs("listOfProducts"),
    });
  }

  return { species, reactions };
}

function formatFormulaWithCharge(formula: string, charge?: number): string {
  if (!charge) return formula;
  return charge > 0 ? `${formula}+${charge}` : `${formula}${charge}`;
}

describe("Workstream 5: End-to-End Polyglot Bioprocess Digital Twin", () => {
  const sbmlXml = readTwinArtifact("metabolism.sbml");
  const modelicaSource = readTwinArtifact("bioreactor.mo");
  const dexpiXml = readTwinArtifact("plant.dexpi.xml");
  const batchMlXml = readTwinArtifact("recipe.batchml.xml");
  const manifestXml = readTwinArtifact("manifest.xml");

  it("parses and validates DEXPI P&ID, ISA-88 BatchML recipe, and COMBINE OMEX archive bundle", () => {
    // 1. DEXPI Proteus XML P&ID
    const pid = parseDexpiPid(dexpiXml);
    assert.equal(pid.schemaVersion, "4.0.1");
    assert.deepEqual(
      pid.equipment.map((e) => e.tagName),
      ["V-101", "R-201", "E-201", "P-201"],
    );
    assert.equal(pid.pipingNetworkSegments.length, 3);
    assert.deepEqual(
      pid.instrumentationFunctions.map((i) => i.tagName),
      ["TIC-201", "AIC-201"],
    );
    assert.equal(pid.instrumentationFunctions[0]?.processVariable, "Temperature");
    assert.equal(pid.instrumentationFunctions[1]?.processVariable, "DissolvedOxygen");

    // 2. ISA-88 / BatchML Master Recipe
    const recipe = parseBatchMlRecipe(batchMlXml);
    assert.equal(recipe.id, "REC-BIOPROCESS-DT-001");
    assert.equal(recipe.equipmentRequirements.length, 4);
    assert.deepEqual(
      recipe.unitProcedures.map((up) => up.name),
      ["Sterilize", "Inoculate", "Fed-Batch Growth", "Harvest"],
    );

    const recipeValidation = validateBatchRecipe(recipe);
    assert.equal(
      recipeValidation.valid,
      true,
      `Expected valid BatchML recipe, got: ${JSON.stringify(recipeValidation.issues)}`,
    );

    // 3. COMBINE .omex Manifest & Bundle Validation
    const manifestEntries = parseOmexManifestXml(manifestXml);
    const locations = manifestEntries.map((e) => e.location);
    assert.ok(locations.includes("./metabolism.sbml"));
    assert.ok(locations.includes("./bioreactor.mo"));
    assert.ok(locations.includes("./plant.dexpi.xml"));
    assert.ok(locations.includes("./recipe.batchml.xml"));

    const contentByLocation: Record<string, string> = {
      "./metabolism.sbml": sbmlXml,
      "./bioreactor.mo": modelicaSource,
      "./plant.dexpi.xml": dexpiXml,
      "./recipe.batchml.xml": batchMlXml,
    };

    const bundle = createOmexBundle(
      manifestEntries.map((entry) => ({
        ...entry,
        content: contentByLocation[entry.location],
      })),
    );
    const omexValidation = validateOmexBundle(bundle);
    assert.equal(
      omexValidation.valid,
      true,
      `Expected valid OMEX bundle, got: ${JSON.stringify(omexValidation.issues)}`,
    );

    // Confirm Modelica bioreactor file exposes required states and controls
    assert.ok(modelicaSource.includes("model FedBatchBioreactor"));
    for (const sym of ["Real V(", "Real X(", "Real S(", "Real P(", "Real DO(", "Real F ", "Real Q_cool "]) {
      assert.ok(modelicaSource.includes(sym), `Expected '${sym}' in bioreactor.mo`);
    }
  });

  it("verifies metabolic atom/charge conservation and executes fed-batch dynamic FBA", () => {
    const sbml = parseSbmlModel(sbmlXml);
    assert.equal(sbml.species.length, 18);
    assert.equal(sbml.reactions.length, 11);

    const formulaMap: Record<string, string> = {};
    for (const sp of sbml.species) {
      if (sp.formula) {
        formulaMap[sp.id] = formatFormulaWithCharge(sp.formula, sp.charge);
      }
    }

    // Verify atom & charge balance for all chemical reactions (excluding lumped biomass pseudoreaction)
    const chemicalReactions: NetworkReactionSpec[] = sbml.reactions
      .filter((r) => r.id !== "R_BIOMASS")
      .map((r) => ({
        name: r.id,
        reactants: r.reactants,
        products: r.products,
      }));

    const balanceResult = verifyNetworkBalances(chemicalReactions, formulaMap);
    assert.equal(
      balanceResult.balanced,
      true,
      `Expected balanced metabolic network, diagnostics: ${balanceResult.diagnostics.join("; ")}`,
    );
    assert.equal(balanceResult.imbalancedIndices.length, 0);

    // Construct stoichiometric matrix S (9 balanced intracellular metabolites x 11 reactions)
    // Columns: [EX_glc, R_HEX1, R_PGI, R_PFK, R_FBA, R_GLY_LOW, R_FERM, R_RESP, R_ATPM, R_ETOHt, R_BIOMASS]
    const trackedMetabolites = ["glc_c", "g6p_c", "f6p_c", "fbp_c", "g3p_c", "pyr_c", "etoh_c", "nadh_c", "atp_c"];
    const rxnIds = [
      "R_GLCt",
      "R_HEX1",
      "R_PGI",
      "R_PFK",
      "R_FBA",
      "R_GLY_LOW",
      "R_FERM",
      "R_RESP",
      "R_ATPM",
      "R_ETOHt",
      "R_BIOMASS",
    ];
    const rxnById = new Map(sbml.reactions.map((r) => [r.id, r]));

    const S: number[][] = trackedMetabolites.map((metId) =>
      rxnIds.map((rxnId, colIdx) => {
        // Exchange convention in runDynamicFba: EX_glc <= 0 means uptake into glc_c
        if (colIdx === 0) {
          return metId === "glc_c" ? -1 : 0;
        }
        const rxn = rxnById.get(rxnId)!;
        const prod = rxn.products[metId] ?? 0;
        const react = rxn.reactants[metId] ?? 0;
        return prod - react;
      }),
    );

    const dfba = runDynamicFba({
      stoichiometry: S,
      // [EX_glc, HEX1, PGI, PFK, FBA, GLY_LOW, FERM, RESP, ATPM, ETOHt, BIOMASS]
      lowerBounds: [-10, 0, -50, 0, 0, 0, 0, 0, 0.2, 0, 0],
      upperBounds: [0, 50, 50, 50, 50, 50, 50, 1.5, 50, 50, 2.0],
      objective: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      biomassFluxIndex: 10,
      initialBiomass: 0.5,
      initialVolume: 100.0,
      feedRate: 2.5,
      metabolites: [
        {
          name: "glucose",
          exchangeFluxIndex: 0,
          initialConcentration: 10.0,
          feedConcentration: 40.0,
          vmax: 4.0,
          km: 0.25,
          isSubstrate: true,
        },
        {
          name: "ethanol",
          exchangeFluxIndex: 9,
          initialConcentration: 0.0,
          isSubstrate: false,
        },
      ],
      tEnd: 4.0,
      dt: 0.25,
      maxFbaIterations: 12000,
    });

    assert.equal(dfba.times.length, 17);
    assert.equal(dfba.feasibleSteps, 16);
    assert.ok(Math.abs(dfba.volume[dfba.volume.length - 1]! - 110.0) < 1e-9);
    assert.ok(dfba.biomass[dfba.biomass.length - 1]! > dfba.biomass[0]!, "Biomass must grow during fed-batch");
    const eth = dfba.metabolites["ethanol"]!;
    assert.ok(eth[eth.length - 1]! > 0, "Ethanol product must accumulate");
    assert.ok(
      dfba.metabolites["glucose"]!.every((c) => c >= 0),
      "Glucose must remain non-negative",
    );
  });

  it("audits cross-domain bioprocess knowledge graph against BFO/ChEBI/SBO/OntoCAPE SHACL shapes", () => {
    const pack = getBioChemOntologyPack();
    const sbml = parseSbmlModel(sbmlXml);
    const pid = parseDexpiPid(dexpiXml);
    const recipe = parseBatchMlRecipe(batchMlXml);

    const projectedAxioms: OWL2Axiom[] = [];

    // Project SBML species as ChEBI MolecularEntity / Metabolite
    for (const sp of sbml.species) {
      const iri = `sbml:${sp.id}`;
      projectedAxioms.push({ type: "IndividualDeclaration", iri, sourceLang: "sbml" });
      projectedAxioms.push({
        type: "ClassAssertion",
        classIri: CHEBI.Metabolite,
        individualIri: iri,
        sourceLang: "sbml",
      });
      if (sp.formula) {
        projectedAxioms.push({
          type: "DataPropertyAssertion",
          propertyIri: CHEBI.has_chemical_formula,
          subjectIri: iri,
          value: formatFormulaWithCharge(sp.formula, sp.charge),
          sourceLang: "sbml",
        });
      }
    }

    // Project SBML reactions (with both reactants and products) as SBO MetabolicReaction
    for (const rxn of sbml.reactions) {
      const reactants = Object.keys(rxn.reactants);
      const products = Object.keys(rxn.products);
      if (reactants.length === 0 || products.length === 0) continue;

      const iri = `sbml:${rxn.id}`;
      projectedAxioms.push({ type: "IndividualDeclaration", iri, sourceLang: "sbml" });
      projectedAxioms.push({
        type: "ClassAssertion",
        classIri: SBO.MetabolicReaction,
        individualIri: iri,
        sourceLang: "sbml",
      });
      for (const r of reactants) {
        projectedAxioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: SBO.has_reactant,
          subjectIri: iri,
          objectIri: `sbml:${r}`,
          sourceLang: "sbml",
        });
      }
      for (const p of products) {
        projectedAxioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: SBO.has_product,
          subjectIri: iri,
          objectIri: `sbml:${p}`,
          sourceLang: "sbml",
        });
      }
      projectedAxioms.push({
        type: "DataPropertyAssertion",
        propertyIri: SBO.has_flux_bound,
        subjectIri: iri,
        value: rxn.reversible ? "[-50, 50]" : "[0, 50]",
        sourceLang: "sbml",
      });
    }

    // Project DEXPI piping segments as OntoCAPE MaterialStreams
    for (const seg of pid.pipingNetworkSegments) {
      const streamIri = `dexpi:${seg.id}`;
      projectedAxioms.push({ type: "IndividualDeclaration", iri: streamIri, sourceLang: "dexpi" });
      projectedAxioms.push({
        type: "ClassAssertion",
        classIri: ONTOCAPE.MaterialStream,
        individualIri: streamIri,
        sourceLang: "dexpi",
      });
    }
    // Feed and harvest boundary streams for peripheral units
    for (const boundaryStream of ["dexpi:SeedFeedStream", "dexpi:CoolingReturnStream", "dexpi:HarvestProductStream"]) {
      projectedAxioms.push({ type: "IndividualDeclaration", iri: boundaryStream, sourceLang: "dexpi" });
      projectedAxioms.push({
        type: "ClassAssertion",
        classIri: boundaryStream.includes("Feed") ? ONTOCAPE.FeedStream : ONTOCAPE.ProductStream,
        individualIri: boundaryStream,
        sourceLang: "dexpi",
      });
    }

    // Project DEXPI equipment & ISA-88 recipe reference
    const unitClassByDexpi: Record<string, string> = {
      Bioreactor: ONTOCAPE.Bioreactor,
      HeatExchanger: ONTOCAPE.HeatExchanger,
      Vessel: ONTOCAPE.ProcessUnit,
      CentrifugalPump: ONTOCAPE.ProcessUnit,
    };
    const inletByEquipId: Record<string, string> = {
      "EQ-V101": "dexpi:SeedFeedStream",
      "EQ-R201": "dexpi:SEG-101",
      "EQ-E201": "dexpi:SEG-201",
      "EQ-P201": "dexpi:SEG-202",
    };
    const outletByEquipId: Record<string, string> = {
      "EQ-V101": "dexpi:SEG-101",
      "EQ-R201": "dexpi:SEG-202",
      "EQ-E201": "dexpi:CoolingReturnStream",
      "EQ-P201": "dexpi:HarvestProductStream",
    };

    for (const eq of pid.equipment) {
      const eqIri = `dexpi:${eq.id}`;
      const cls = unitClassByDexpi[eq.componentClass] ?? ONTOCAPE.ProcessUnit;
      projectedAxioms.push({ type: "IndividualDeclaration", iri: eqIri, sourceLang: "dexpi" });
      projectedAxioms.push({ type: "ClassAssertion", classIri: cls, individualIri: eqIri, sourceLang: "dexpi" });
      projectedAxioms.push({
        type: "ObjectPropertyAssertion",
        propertyIri: ONTOCAPE.has_inlet_stream,
        subjectIri: eqIri,
        objectIri: inletByEquipId[eq.id]!,
        sourceLang: "dexpi",
      });
      projectedAxioms.push({
        type: "ObjectPropertyAssertion",
        propertyIri: ONTOCAPE.has_outlet_stream,
        subjectIri: eqIri,
        objectIri: outletByEquipId[eq.id]!,
        sourceLang: "dexpi",
      });
      projectedAxioms.push({
        type: "DataPropertyAssertion",
        propertyIri: ONTOCAPE.has_recipe_reference,
        subjectIri: eqIri,
        value: recipe.id,
        sourceLang: "s88",
      });
    }

    const reasoner = new TableauReasoner();
    reasoner.loadOntology([...getBfoIofCoreAxioms(), ...pack.axioms, ...projectedAxioms]);
    reasoner.classify();

    const consistency = reasoner.checkConsistency();
    assert.equal(consistency.isConsistent, true, consistency.explanation ?? "Expected consistent ontology");

    const violations = reasoner.validateShacl(pack.shaclShapes);
    assert.equal(violations.length, 0, `Expected 0 SHACL violations, got: ${JSON.stringify(violations)}`);
  });

  it("renders DEXPI P&ID and Escher-style metabolic flux diagrams as valid SVGs", () => {
    const pid = parseDexpiPid(dexpiXml);
    const sbml = parseSbmlModel(sbmlXml);

    // 1. DEXPI P&ID SVG Diagram
    const dexpiClassToDiagramKind: Record<string, string> = {
      Vessel: "Vessel",
      Bioreactor: "Reactor",
      HeatExchanger: "HeatExchanger",
      CentrifugalPump: "Pump",
    };

    const pidDiagram = buildDexpiPidDiagram({
      title: "Fed-Batch Bioprocess Digital Twin P&ID",
      equipment: [
        ...pid.equipment.map((eq) => ({
          id: eq.id,
          tag: eq.tagName,
          name: eq.attributes?.["Service"] ?? eq.componentClass,
          kind: dexpiClassToDiagramKind[eq.componentClass] ?? "Vessel",
        })),
        ...pid.instrumentationFunctions.map((inst) => ({
          id: inst.id,
          tag: inst.tagName,
          kind: "InstrumentBubble" as const,
          setpoint: inst.tagName === "TIC-201" ? "303.15 K" : "30% DO",
        })),
      ],
      piping: [
        ...pid.pipingNetworkSegments.map((seg, idx) => ({
          id: seg.id,
          from: seg.fromId!,
          to: seg.toId!,
          lineNumber: seg.tagName,
          streamId: `S${idx + 1}`,
          T: seg.id === "SEG-201" ? 288.15 : 303.15,
          P: seg.id === "SEG-202" ? 2.8 : 1.2,
          molarFlow: seg.id === "SEG-101" ? 2.5 : 18.0,
          vaporFraction: 0.0,
        })),
        ...pid.instrumentationFunctions.map((inst) => ({
          id: `SIG-${inst.id}`,
          from: inst.targetId!,
          to: inst.id,
          kind: "instrument" as const,
          label: inst.processVariable,
        })),
      ],
    });

    assert.equal(pidDiagram.nodes.length, 6); // 4 equipment + 2 instruments
    assert.equal(pidDiagram.edges.length, 5); // 3 process lines + 2 instrument signals
    assert.equal(pidDiagram.streamTable.length, 3);
    assert.ok(pidDiagram.svg.startsWith("<svg"));
    assert.ok(pidDiagram.svg.trimEnd().endsWith("</svg>"));
    assert.ok(pidDiagram.svg.includes("V-101"));
    assert.ok(pidDiagram.svg.includes("R-201"));
    assert.ok(pidDiagram.svg.includes("E-201"));
    assert.ok(pidDiagram.svg.includes("P-201"));
    // ISA-5.1 InstrumentBubble splits "TIC-201" / "AIC-201" across the horizontal centerline
    assert.ok(pidDiagram.svg.includes('data-id="PIF-TIC201"'));
    assert.ok(pidDiagram.svg.includes('data-id="PIF-AIC201"'));
    assert.ok(pidDiagram.svg.includes(">TIC<"));
    assert.ok(pidDiagram.svg.includes(">AIC<"));
    assert.ok(pidDiagram.svg.includes(">201<"));

    // 2. Metabolic Flux Pathway SVG Diagram
    const primaryCarbonIds = new Set([
      "glc_e",
      "glc_c",
      "g6p_c",
      "f6p_c",
      "fbp_c",
      "g3p_c",
      "pyr_c",
      "etoh_c",
      "etoh_e",
      "co2_c",
    ]);
    const fluxReactions = sbml.reactions.filter((r) =>
      ["R_GLCt", "R_HEX1", "R_PGI", "R_PFK", "R_FBA", "R_GLY_LOW", "R_FERM", "R_ETOHt"].includes(r.id),
    );

    const fluxMap: Record<string, number> = {
      R_GLCt: 10.0,
      R_HEX1: 10.0,
      R_PGI: 9.2,
      R_PFK: 9.2,
      R_FBA: 9.2,
      R_GLY_LOW: 18.4,
      R_FERM: 16.8,
      R_ETOHt: 16.8,
    };

    const fluxDiagram = buildMetabolicFluxDiagram(
      {
        title: "Central Carbon Metabolism Flux Map",
        metabolites: sbml.species
          .filter((s) => primaryCarbonIds.has(s.id))
          .map((s) => ({
            id: s.id,
            label: s.name,
            compartment: s.compartment,
          })),
        reactions: fluxReactions.map((r) => ({
          id: r.id,
          label: r.id,
          reversible: r.reversible,
          reactants: Object.entries(r.reactants)
            .filter(([sp]) => primaryCarbonIds.has(sp))
            .map(([metabolite, stoichiometry]) => ({ metabolite, stoichiometry })),
          products: Object.entries(r.products)
            .filter(([sp]) => primaryCarbonIds.has(sp))
            .map(([metabolite, stoichiometry]) => ({ metabolite, stoichiometry })),
        })),
      },
      fluxMap,
    );

    assert.equal(fluxDiagram.nodes.length, primaryCarbonIds.size + fluxReactions.length);
    assert.equal(fluxDiagram.maxAbsFlux, 18.4);
    assert.ok(fluxDiagram.svg.startsWith("<svg"));
    assert.ok(fluxDiagram.svg.trimEnd().endsWith("</svg>"));
    assert.ok(fluxDiagram.svg.includes("R_GLY_LOW"));
    assert.ok(fluxDiagram.svg.includes("R_FERM"));
  });
});
