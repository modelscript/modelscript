// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  KappaErrorCode,
  executeKappaAction,
  getKappaDocumentSymbols,
  getKappaHover,
  getKappaWasmParser,
  getKappaWasmPath,
  kappaLanguage,
  lintKappa,
  lowerKappaToDae,
  parseKappa,
  validateKappa,
} from "../src/index.js";

const VALID_KAPPA_MODEL = `// Reversible ligand-receptor binding and phosphorylation
%agent: L(r)
%agent: R(l, Y{u p})

%var: 'k_on' 0.01
%var: 'k_off' 0.1
%var: 'k_phos' 0.5

%init: 100 L(r[.])
%init: 50 R(l[.], Y{u})

%obs: 'BoundComplex' |L(r[1]), R(l[1])|
%obs: 'PhosphoR' |R(Y{p})|

'bind' L(r[.]), R(l[.]) <-> L(r[1]), R(l[1]) @ k_on, k_off
'phosphorylate' L(r[1]), R(l[1], Y{u}) -> L(r[1]), R(l[1], Y{p}) @ k_phos
`;

test("Kappa Language & WASM Parser: exports grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(kappaLanguage.name, "kappa");
  assert.ok(kappaLanguage.fileExtensions?.includes(".ka"));

  const ruleNames = Object.keys(kappaLanguage.rules ?? {});
  for (const required of ["AgentDirective", "InitDirective", "VarDirective", "ObsDirective", "RuleStatement"]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getKappaWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getKappaWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");

  const tree = parser.parse(VALID_KAPPA_MODEL);
  assert.ok(tree, "Expected non-null CST from Kappa WASM GLR parser");
  if (typeof (tree as { delete?: () => void }).delete === "function") {
    (tree as { delete: () => void }).delete();
  }
});

test("Kappa Parser: parses %agent:, %var:, %init:, %obs:, and reaction rules", () => {
  const doc = parseKappa(VALID_KAPPA_MODEL, "signaling.ka");

  assert.equal(doc.agents.size, 2);
  assert.deepEqual(
    doc.agents.get("R")?.sites.map((s) => s.name),
    ["l", "Y"],
  );
  assert.deepEqual(doc.agents.get("R")?.sites[1]?.states, ["u", "p"]);

  assert.equal(doc.vars.get("k_on")?.numericValue, 0.01);
  assert.equal(doc.vars.get("k_off")?.numericValue, 0.1);
  assert.equal(doc.vars.get("k_phos")?.numericValue, 0.5);

  assert.equal(doc.inits.length, 2);
  assert.equal(doc.inits[0]?.count, 100);
  assert.equal(doc.inits[1]?.count, 50);

  assert.equal(doc.observables.length, 2);
  assert.equal(doc.observables[0]?.name, "BoundComplex");
  assert.equal(doc.observables[1]?.name, "PhosphoR");

  assert.equal(doc.rules.length, 2);
  assert.equal(doc.rules[0]?.name, "bind");
  assert.equal(doc.rules[0]?.reversible, true);
  assert.equal(doc.rules[0]?.forwardRate, 0.01);
  assert.equal(doc.rules[0]?.reverseRate, 0.1);
  assert.equal(doc.rules[1]?.name, "phosphorylate");
  assert.equal(doc.rules[1]?.reversible, false);
  assert.equal(doc.rules[1]?.forwardRate, 0.5);
});

test("Kappa Linter: valid Kappa model produces zero diagnostics", () => {
  const doc = parseKappa(VALID_KAPPA_MODEL);
  const diags = lintKappa(doc);
  assert.equal(diags.length, 0);
});

test("Kappa Linter: detects undeclared agents, undeclared sites, negative rate constants, and dangling bond indices", () => {
  const flawedModel = `%agent: A(x)

%init: 10 A(x[.])
%init: 5 Ghost(y[.])

'bad_site' A(z[.]) -> A(z[.]) @ 0.1
'neg_rate' A(x[.]) -> A(x[.]) @ -2.5
'dangling' A(x[1]) -> A(x[.]) @ 1.0
`;

  const doc = parseKappa(flawedModel);
  const diags = lintKappa(doc);

  assert.ok(
    diags.some((d) => d.code === KappaErrorCode.UNDECLARED_AGENT.code && d.message.includes("Ghost")),
    "Expected UNDECLARED_AGENT for Ghost",
  );
  assert.ok(
    diags.some((d) => d.code === KappaErrorCode.UNDECLARED_SITE.code && d.message.includes("z")),
    "Expected UNDECLARED_SITE for site z on agent A",
  );
  assert.ok(
    diags.some((d) => d.code === KappaErrorCode.NEGATIVE_RATE_CONSTANT.code && d.message.includes("-2.5")),
    "Expected NEGATIVE_RATE_CONSTANT for negative rate -2.5",
  );
  assert.ok(
    diags.some((d) => d.code === KappaErrorCode.DANGLING_BOND_INDEX.code && d.message.includes("[1]")),
    "Expected DANGLING_BOND_INDEX for unpaired bond [1]",
  );
});

test("Kappa DAE Lowering: lowers site-graph species, fluxes, and observables into structurally square DAEBuilder", () => {
  const doc = parseKappa(VALID_KAPPA_MODEL);
  const dae = lowerKappaToDae(doc, { modelName: "LigandReceptorKappa" });

  const vars = dae.variables();
  const eqs = dae.equations();

  assert.ok(vars.length >= 10, `Expected >= 10 variables, got ${vars.length}`);
  assert.equal(vars.length, eqs.length, "Expected structurally square DAE");

  assert.notEqual(dae.lookupVariable("var_k_on"), -1);
  assert.notEqual(dae.lookupVariable("obs_BoundComplex"), -1);
  assert.notEqual(dae.lookupVariable("obs_PhosphoR"), -1);
});

test("Kappa LSP: validateKappa, getKappaDocumentSymbols, getKappaHover, and executeKappaAction", async () => {
  assert.equal(validateKappa(VALID_KAPPA_MODEL).length, 0);

  const symbols = getKappaDocumentSymbols(VALID_KAPPA_MODEL);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.ok(root.children && root.children.length >= 9);
  assert.ok(root.children.some((c) => c.name === "%agent: R"));
  assert.ok(root.children.some((c) => c.name === "BoundComplex"));
  assert.ok(root.children.some((c) => c.name === "bind"));

  const lines = VALID_KAPPA_MODEL.split("\n");
  const agentLine = lines.findIndex((l) => l.startsWith("%agent: R"));
  assert.ok(agentLine >= 0);
  const hoverAgent = getKappaHover(VALID_KAPPA_MODEL, { line: agentLine, character: 2 });
  assert.ok(hoverAgent);
  assert.ok(hoverAgent.contents.value.includes("Kappa Agent: **R**"));

  const ruleLine = lines.findIndex((l) => l.startsWith("'bind'"));
  assert.ok(ruleLine >= 0);
  const hoverRule = getKappaHover(VALID_KAPPA_MODEL, { line: ruleLine, character: 2 });
  assert.ok(hoverRule);
  assert.ok(hoverRule.contents.value.includes("Kappa Rule: **bind**"));

  const actionRes = (await executeKappaAction("kappa_to_dae", VALID_KAPPA_MODEL)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
