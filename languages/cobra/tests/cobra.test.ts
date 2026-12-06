// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import {
  CobraErrorCode,
  cobraLanguage,
  executeCobraAction,
  getCobraDocumentSymbols,
  getCobraHover,
  getCobraWasmParser,
  getCobraWasmPath,
  lintCobra,
  lowerCobraToDae,
  parseCobra,
  validateCobra,
} from "../src/index.js";

const VALID_COBRA_MODEL = JSON.stringify(
  {
    id: "e_coli_glycolysis_mini",
    name: "E. coli Mini Glycolysis",
    version: "1",
    compartments: {
      c: "cytosol",
      e: "extracellular space",
    },
    metabolites: [
      { id: "glc__D_e", name: "D-Glucose", compartment: "e", formula: "C6H12O6", charge: 0 },
      { id: "glc__D_c", name: "D-Glucose", compartment: "c", formula: "C6H12O6", charge: 0 },
      { id: "g6p_c", name: "D-Glucose 6-phosphate", compartment: "c", formula: "C6H11O9P", charge: -2 },
      { id: "atp_c", name: "ATP", compartment: "c", formula: "C10H12N5O13P3", charge: -4 },
      { id: "adp_c", name: "ADP", compartment: "c", formula: "C10H12N5O10P2", charge: -3 },
    ],
    reactions: [
      {
        id: "EX_glc__D_e",
        name: "D-Glucose exchange",
        metabolites: { glc__D_e: -1 },
        lower_bound: -10.0,
        upper_bound: 1000.0,
        objective_coefficient: 0.0,
      },
      {
        id: "GLCt2",
        name: "D-Glucose transport",
        metabolites: { glc__D_e: -1, glc__D_c: 1 },
        lower_bound: 0.0,
        upper_bound: 1000.0,
        objective_coefficient: 0.0,
        gene_reaction_rule: "b2943",
      },
      {
        id: "HEX1",
        name: "Hexokinase (D-glucose:ATP)",
        metabolites: { glc__D_c: -1, atp_c: -1, g6p_c: 1, adp_c: 1 },
        lower_bound: 0.0,
        upper_bound: 1000.0,
        objective_coefficient: 1.0,
        gene_reaction_rule: "b2388",
      },
    ],
    genes: [
      { id: "b2943", name: "galP" },
      { id: "b2388", name: "glk" },
    ],
  },
  null,
  2,
);

const VALID_ESCHER_MAP = JSON.stringify(
  [
    {
      map_id: "escher_mini",
      map_name: "Escher Mini Pathway",
      schema: "https://escher.github.io/escher/jsonschema/1-0-0#",
    },
    {
      nodes: {
        "1": { node_type: "metabolite", bigg_id: "pyr_c", name: "Pyruvate" },
        "2": { node_type: "metabolite", bigg_id: "lac__L_c", name: "L-Lactate" },
      },
      reactions: {
        "10": {
          bigg_id: "LDH_L",
          name: "L-lactate dehydrogenase",
          reversibility: true,
          metabolites: [
            { bigg_id: "pyr_c", coefficient: -1 },
            { bigg_id: "lac__L_c", coefficient: 1 },
          ],
        },
      },
    },
  ],
  null,
  2,
);

test("COBRA Language & WASM Parser: exports JSON grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(cobraLanguage.name, "cobra");
  assert.ok(cobraLanguage.fileExtensions?.includes(".cobra.json"));
  assert.ok(cobraLanguage.fileExtensions?.includes(".escher.json"));

  const ruleNames = Object.keys(cobraLanguage.rules ?? {});
  for (const required of ["Document", "JsonObject", "JsonPair", "JsonArray"]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getCobraWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getCobraWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");

  const tree = parser.parse(VALID_COBRA_MODEL);
  assert.ok(tree, "Expected valid CST parse tree from WASM GLR parser");
  if (typeof (tree as { delete?: () => void }).delete === "function") {
    (tree as { delete: () => void }).delete();
  }
});

test("COBRA Parser: parses COBRA JSON and Escher metabolic pathway JSON", () => {
  const doc = parseCobra(VALID_COBRA_MODEL, "mini.cobra.json");
  assert.equal(doc.format, "cobra-json");
  assert.equal(doc.id, "e_coli_glycolysis_mini");
  assert.deepEqual(doc.compartments, { c: "cytosol", e: "extracellular space" });
  assert.equal(doc.metabolites.length, 5);
  assert.equal(doc.reactions.length, 3);
  assert.equal(doc.genes.length, 2);

  const hex1 = doc.reactionMap.get("HEX1");
  assert.ok(hex1);
  assert.equal(hex1.lower_bound, 0);
  assert.equal(hex1.upper_bound, 1000);
  assert.equal(hex1.objective_coefficient, 1);
  assert.equal(hex1.metabolites["glc__D_c"], -1);
  assert.equal(hex1.metabolites["g6p_c"], 1);
  assert.equal(hex1.gene_reaction_rule, "b2388");

  const escherDoc = parseCobra(VALID_ESCHER_MAP, "mini.escher.json");
  assert.equal(escherDoc.format, "escher-json");
  assert.equal(escherDoc.id, "escher_mini");
  assert.equal(escherDoc.metabolites.length, 2);
  assert.equal(escherDoc.reactions.length, 1);
  assert.equal(escherDoc.reactionMap.get("LDH_L")?.lower_bound, -1000);
});

test("COBRA Linter: valid COBRA model produces zero diagnostics", () => {
  const doc = parseCobra(VALID_COBRA_MODEL);
  const diags = lintCobra(doc);
  assert.equal(diags.length, 0);
});

test("COBRA Linter: detects undefined metabolite refs, inverted bounds (lb > ub), and missing objective reaction", () => {
  const flawed = JSON.stringify(
    {
      id: "flawed_gem",
      compartments: { c: "cytosol" },
      metabolites: [{ id: "a_c", compartment: "c" }],
      reactions: [
        {
          id: "R_BAD",
          metabolites: { a_c: -1, missing_met_c: 1 },
          lower_bound: 50,
          upper_bound: 10,
          objective_coefficient: 0,
          gene_reaction_rule: "g_unknown",
        },
      ],
      genes: [{ id: "g_known" }],
    },
    null,
    2,
  );

  const doc = parseCobra(flawed);
  const diags = lintCobra(doc);

  assert.ok(
    diags.some((d) => d.code === CobraErrorCode.UNDEFINED_METABOLITE_REF.code && d.message.includes("missing_met_c")),
    "Expected UNDEFINED_METABOLITE_REF",
  );
  assert.ok(
    diags.some((d) => d.code === CobraErrorCode.INVERTED_FLUX_BOUNDS.code && d.message.includes("R_BAD")),
    "Expected INVERTED_FLUX_BOUNDS",
  );
  assert.ok(
    diags.some((d) => d.code === CobraErrorCode.MISSING_OBJECTIVE_REACTION.code),
    "Expected MISSING_OBJECTIVE_REACTION",
  );
  assert.ok(
    diags.some((d) => d.code === CobraErrorCode.UNDEFINED_GENE_REF.code && d.message.includes("g_unknown")),
    "Expected UNDEFINED_GENE_REF",
  );

  const badJsonDiags = lintCobra(parseCobra("{ invalid json"));
  assert.ok(badJsonDiags.some((d) => d.code === CobraErrorCode.INVALID_JSON_SYNTAX.code));
});

test("COBRA DAE Lowering: lowers stoichiometric ODEs d[m]/dt = S*v into structurally square DAEBuilder", () => {
  const doc = parseCobra(VALID_COBRA_MODEL);
  const dae = lowerCobraToDae(doc, { modelName: "EColiGlycolysis" });

  // 3 reactions * 5 vars (lb, ub, obj_c, v_ref, v) + 1 Z_obj + 5 metabolites = 21 vars/eqs
  assert.equal(dae.variables().length, 21);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");

  assert.notEqual(dae.lookupVariable("M_glc__D_c"), -1);
  assert.notEqual(dae.lookupVariable("M_g6p_c"), -1);
  assert.notEqual(dae.lookupVariable("v_HEX1"), -1);
  assert.notEqual(dae.lookupVariable("lb_EX_glc__D_e"), -1);
  assert.notEqual(dae.lookupVariable("ub_HEX1"), -1);
  assert.notEqual(dae.lookupVariable("Z_obj"), -1);

  const printed = printArenaDAE(dae);
  assert.ok(printed.includes("der(M_glc__D_c)"), `Expected stoichiometric ODE for glc__D_c in:\n${printed}`);
  assert.ok(printed.includes("der(M_g6p_c)"), `Expected stoichiometric ODE for g6p_c in:\n${printed}`);
});

test("COBRA LSP: validateCobra, getCobraDocumentSymbols, getCobraHover, and executeCobraAction", async () => {
  assert.equal(validateCobra(VALID_COBRA_MODEL).length, 0);

  const symbols = getCobraDocumentSymbols(VALID_COBRA_MODEL);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.ok(root.children && root.children.length >= 10);
  assert.ok(root.children.some((c) => c.name === "HEX1"));
  assert.ok(root.children.some((c) => c.name === "glc__D_c"));

  const lines = VALID_COBRA_MODEL.split("\n");
  const hexLine = lines.findIndex((l) => l.includes('"HEX1"'));
  assert.ok(hexLine >= 0);
  const hoverRxn = getCobraHover(VALID_COBRA_MODEL, { line: hexLine, character: 6 });
  assert.ok(hoverRxn);
  assert.ok(hoverRxn.contents.value.includes("COBRA Reaction: **HEX1**"));
  assert.ok(hoverRxn.contents.value.includes("b2388"));

  const actionRes = (await executeCobraAction("cobra_to_dae", VALID_COBRA_MODEL)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
