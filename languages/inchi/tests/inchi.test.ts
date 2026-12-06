// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import {
  InchiErrorCode,
  executeInchiAction,
  getInchiDocumentSymbols,
  getInchiHover,
  getInchiWasmParser,
  getInchiWasmPath,
  inchiLanguage,
  lintInchi,
  lowerInchiToDae,
  parseInchi,
  validateInchi,
} from "../src/index.js";

const VALID_INCHI_DOC = `// Ethanol, Ammonium, and Phenol SMARTS + Esterification SMIRKS
InChI=1S/C2H6O/c1-2-3/h3H,2H2,1H3 Ethanol
InChIKey=LFQSCWFLJHTTHZ-UHFFFAOYSA-N
InChI=1S/H3N/h1H3/p+1 Ammonium
[#6]1:[#6]:[#6]:[#6]:[#6]:[#6]:1 BenzeneSMARTS
[C:1](=[O:2])[OH:3].[NH2:4]>>[C:1](=[O:2])[NH:4].[OH2:3] AmideCoupling
`;

test("InChI Language & WASM Parser: exports grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(inchiLanguage.name, "inchi");
  assert.ok(inchiLanguage.fileExtensions?.includes(".inchi"));
  assert.ok(inchiLanguage.fileExtensions?.includes(".smarts"));
  assert.ok(inchiLanguage.fileExtensions?.includes(".smirks"));

  const ruleNames = Object.keys(inchiLanguage.rules ?? {});
  for (const required of ["Document", "Entry", "InchiEntry", "InchiKeyEntry", "SmartsOrSmirks", "SmartsExpr"]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getInchiWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getInchiWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");

  const tree = parser.parse("InChI=1S/C2H6O/c1-2-3/h3H,2H2,1H3\n[CX3](=O)[OX2H1]\n[C:1]=[O:2]>>[C:1][O:2]\n");
  assert.ok(tree, "Expected valid CST parse tree from WASM GLR parser");
  if (typeof (tree as { delete?: () => void }).delete === "function") {
    (tree as { delete: () => void }).delete();
  }
});

test("InChI Parser: parses IUPAC InChI layers, protonation/charge, SMARTS, and Reaction SMIRKS", () => {
  const doc = parseInchi(VALID_INCHI_DOC, "chem_suite.inchi");

  assert.equal(doc.inchis.length, 2);
  assert.equal(doc.smarts.length, 1);
  assert.equal(doc.smirks.length, 1);
  assert.deepEqual(doc.inchiKeys, ["LFQSCWFLJHTTHZ-UHFFFAOYSA-N"]);

  const ethanol = doc.inchis[0]!;
  assert.equal(ethanol.prefix, "InChI=1S");
  assert.equal(ethanol.version, "1S");
  assert.equal(ethanol.isStandard, true);
  assert.equal(ethanol.formula, "C2H6O");
  assert.deepEqual(ethanol.atomCounts, { C: 2, H: 6, O: 1 });
  assert.equal(ethanol.formalCharge, 0);
  assert.equal(ethanol.name, "Ethanol");
  assert.equal(ethanol.inchiKey, "LFQSCWFLJHTTHZ-UHFFFAOYSA-N");
  assert.equal(ethanol.layers.length, 2);

  const ammonium = doc.inchis[1]!;
  assert.deepEqual(ammonium.atomCounts, { H: 4, N: 1 });
  assert.equal(ammonium.protonBalance, 1);
  assert.equal(ammonium.formalCharge, 1);

  const benzene = doc.smarts[0]!;
  assert.equal(benzene.unbalancedBrackets, false);
  assert.equal(benzene.unbalancedParens, false);
  assert.deepEqual(benzene.unclosedRings, []);
  assert.deepEqual(benzene.atomCounts, { C: 6 });

  const amide = doc.smirks[0]!;
  assert.deepEqual(amide.atomMapIds, [1, 2, 3, 4]);
  assert.deepEqual(amide.reactants.atomCounts, { C: 1, O: 2, H: 3, N: 1 });
  assert.deepEqual(amide.products.atomCounts, { C: 1, O: 2, H: 3, N: 1 });
});

test("InChI Linter: valid entries produce zero diagnostics", () => {
  const doc = parseInchi(VALID_INCHI_DOC);
  const diags = lintInchi(doc);
  assert.equal(diags.length, 0);
});

test("InChI Linter: detects invalid prefix/version, missing formula layer, unbalanced brackets/rings, and SMIRKS errors", () => {
  const flawed = `InChI=2S/CH4
InChI=1S
InChI=1S/Xz99
[CX3(=O)[OX2H1]
c1ccccc
C=O>>
[C:1](=[O:2])[OH:3]>>[C:1](=[O:2])[N:4]
`;

  const doc = parseInchi(flawed);
  const diags = lintInchi(doc);

  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.INVALID_INCHI_PREFIX.code),
    "Expected INVALID_INCHI_PREFIX for InChI=2S/CH4",
  );
  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.MISSING_FORMULA_LAYER.code),
    "Expected MISSING_FORMULA_LAYER for InChI=1S",
  );
  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.INVALID_FORMULA_LAYER.code),
    "Expected INVALID_FORMULA_LAYER for InChI=1S/Xz99",
  );
  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.UNBALANCED_BRACKETS.code),
    "Expected UNBALANCED_BRACKETS for [CX3(=O)[OX2H1]",
  );
  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.UNCLOSED_RING.code),
    "Expected UNCLOSED_RING for c1ccccc",
  );
  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.INVALID_SMIRKS_SYNTAX.code),
    "Expected INVALID_SMIRKS_SYNTAX for C=O>>",
  );
  assert.ok(
    diags.some((d) => d.code === InchiErrorCode.UNBALANCED_REACTION_ATOMS.code),
    "Expected UNBALANCED_REACTION_ATOMS for mismatched reaction SMIRKS",
  );
});

test("InChI DAE Lowering: lowers elemental atom counts & formal charge into structurally square DAEBuilder", () => {
  const doc = parseInchi(
    `InChI=1S/C2H4O2/c1-2(3)4/h1H3,(H,3,4)/p-1 Acetate
InChI=1S/H3N/h1H3/p+1 Ammonium
`,
  );
  const dae = lowerInchiToDae(doc, { modelName: "AcetateAmmonium" });

  assert.ok(dae.variables().length >= 14);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");

  assert.notEqual(dae.lookupVariable("n_C_Acetate"), -1);
  assert.notEqual(dae.lookupVariable("n_H_Acetate"), -1);
  assert.notEqual(dae.lookupVariable("n_O_Acetate"), -1);
  assert.notEqual(dae.lookupVariable("q_Acetate"), -1);
  assert.notEqual(dae.lookupVariable("MW_Acetate"), -1);
  assert.notEqual(dae.lookupVariable("DBE_Acetate"), -1);
  assert.notEqual(dae.lookupVariable("N_total_H"), -1);
  assert.notEqual(dae.lookupVariable("Q_total"), -1);

  const printed = printArenaDAE(dae);
  assert.ok(printed.includes("der(moles_Acetate) = 0.0;"), `Expected der(moles_Acetate) in:\n${printed}`);
  assert.ok(printed.includes("Q_total = "), `Expected Q_total equation in:\n${printed}`);
});

test("InChI LSP: validateInchi, getInchiDocumentSymbols, getInchiHover, and executeInchiAction", async () => {
  assert.equal(validateInchi(VALID_INCHI_DOC).length, 0);

  const symbols = getInchiDocumentSymbols(VALID_INCHI_DOC);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.children?.length, 4);
  assert.ok(root.children.some((c) => c.name === "Ethanol"));
  assert.ok(root.children.some((c) => c.name === "AmideCoupling"));

  const hoverInchi = getInchiHover(VALID_INCHI_DOC, { line: 1, character: 4 });
  assert.ok(hoverInchi);
  assert.ok(hoverInchi.contents.value.includes("C2H6O"));
  assert.ok(hoverInchi.contents.value.includes("LFQSCWFLJHTTHZ-UHFFFAOYSA-N"));

  const hoverSmirks = getInchiHover(VALID_INCHI_DOC, { line: 5, character: 4 });
  assert.ok(hoverSmirks);
  assert.ok(hoverSmirks.contents.value.includes("Reaction SMIRKS"));

  const actionRes = (await executeInchiAction("inchi_to_dae", VALID_INCHI_DOC)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
