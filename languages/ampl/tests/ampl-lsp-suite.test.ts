// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  evalFlatExprGrad,
  formatAmplDocument,
  getAmplCodeActions,
  getAmplCompletions,
  getAmplDefinition,
  getAmplDiagnostics,
  getAmplHover,
  getAmplInlayHints,
  getAmplReferences,
  getAmplRenameEdits,
  instantiateAmpl,
  parseAmplData,
  parseAmplModel,
  solveAmpl,
  type AmplLspTextEdit,
  type FlatExpression,
  type InstantiatedVar,
} from "../src/index.js";

function posOf(text: string, needle: string, occurrence = 0): { line: number; character: number; offset: number } {
  let idx = -1;
  let searchFrom = 0;
  for (let k = 0; k <= occurrence; k++) {
    idx = text.indexOf(needle, searchFrom);
    assert.ok(idx >= 0, `Could not find occurrence #${occurrence} of "${needle}"`);
    searchFrom = idx + needle.length;
  }
  const before = text.slice(0, idx);
  const lines = before.split("\n");
  return {
    line: lines.length - 1,
    character: lines[lines.length - 1]!.length,
    offset: idx,
  };
}

function applyTextEdits(text: string, edits: AmplLspTextEdit[]): string {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") lineStarts.push(i + 1);
  }
  const toOffset = (pos: { line: number; character: number }) => (lineStarts[pos.line] ?? text.length) + pos.character;

  const sorted = [...edits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start));
  let out = text;
  for (const e of sorted) {
    const start = toOffset(e.range.start);
    const end = toOffset(e.range.end);
    out = out.slice(0, start) + e.newText + out.slice(end);
  }
  return out;
}

const SAMPLE_MOD = `# Available product lines
set PRODUCTS;

# Unit profit per product ($/unit)
param Profit {PRODUCTS} >= 0, <= 1000;
param MaxHours >= 0, default 40;

/* Production quantities for each product */
var Make {p in PRODUCTS} >= 0, <= 500;

# Maximize total gross margin
maximize TotalProfit:
  sum {p in PRODUCTS} Profit[p] * Make[p];

# Machine hours capacity limit
subject to Capacity:
  sum {p in PRODUCTS} Make[p] <= MaxHours;
`;

test("AMPL LSP Hover — resolves symbol usages with type, indexing, bounds, and doc comments", () => {
  // Hover on USAGE of `PRODUCTS` inside `var Make {p in PRODUCTS}`
  const prodUsage = posOf(SAMPLE_MOD, "PRODUCTS", 2);
  const prodHover = getAmplHover(SAMPLE_MOD, prodUsage);
  assert.ok(prodHover, "Expected hover on set usage PRODUCTS");
  assert.ok(prodHover.contents.value.includes("AMPL Set"));
  assert.ok(prodHover.contents.value.includes("dimen 1"));
  assert.ok(prodHover.contents.value.includes("Available product lines"));

  // Hover on USAGE of `Profit` inside objective `Profit[p]`
  const profitUsage = posOf(SAMPLE_MOD, "Profit[p]");
  const profitHover = getAmplHover(SAMPLE_MOD, profitUsage);
  assert.ok(profitHover, "Expected hover on param usage Profit");
  assert.ok(profitHover.contents.value.includes("AMPL Parameter"));
  assert.ok(profitHover.contents.value.includes("{PRODUCTS}"));
  assert.ok(profitHover.contents.value.includes(">= 0"));
  assert.ok(profitHover.contents.value.includes("<= 1000"));
  assert.ok(profitHover.contents.value.includes("Unit profit per product"));

  // Hover on USAGE of `Make` inside constraint `Make[p] <= MaxHours`
  const makeUsage = posOf(SAMPLE_MOD, "Make", 2);
  const makeHover = getAmplHover(SAMPLE_MOD, makeUsage);
  assert.ok(makeHover, "Expected hover on var usage Make");
  assert.ok(makeHover.contents.value.includes("AMPL Decision Variable"));
  assert.ok(makeHover.contents.value.includes("continuous"));
  assert.ok(makeHover.contents.value.includes("{p in PRODUCTS}"));
  assert.ok(makeHover.contents.value.includes("<= 500"));
  assert.ok(makeHover.contents.value.includes("Production quantities for each product"));

  // Hover on objective & constraint names
  const objPos = posOf(SAMPLE_MOD, "TotalProfit");
  const objHover = getAmplHover(SAMPLE_MOD, objPos);
  assert.ok(objHover?.contents.value.includes("AMPL Objective (maximize)"));
  assert.ok(objHover?.contents.value.includes("Maximize total gross margin"));

  const conPos = posOf(SAMPLE_MOD, "Capacity");
  const conHover = getAmplHover(SAMPLE_MOD, conPos);
  assert.ok(conHover?.contents.value.includes("AMPL Constraint"));
  assert.ok(conHover?.contents.value.includes("Machine hours capacity limit"));

  // Hover on built-in reduction `sum`
  const sumPos = posOf(SAMPLE_MOD, "sum");
  const sumHover = getAmplHover(SAMPLE_MOD, sumPos);
  assert.ok(sumHover?.contents.value.includes("AMPL Reduction Operator"));
});

test("AMPL LSP Completions — returns keywords, built-in math/reduction functions, and declared symbols", () => {
  const all = getAmplCompletions(SAMPLE_MOD, SAMPLE_MOD.length);
  const labels = new Set(all.map((c) => c.label));

  // AMPL keywords
  for (const kw of ["set", "param", "var", "minimize", "maximize", "subject to"]) {
    assert.ok(labels.has(kw), `Missing keyword completion '${kw}'`);
  }
  // Built-in math & reduction functions
  for (const fn of ["sum", "prod", "min", "max", "sin", "cos", "exp", "log", "sqrt", "abs"]) {
    assert.ok(labels.has(fn), `Missing built-in function completion '${fn}'`);
  }
  // Declared symbols in the document
  for (const sym of ["PRODUCTS", "Profit", "MaxHours", "Make", "TotalProfit", "Capacity"]) {
    assert.ok(labels.has(sym), `Missing declared symbol completion '${sym}'`);
  }

  // Prefix filtering
  const partialSrc = `${SAMPLE_MOD}\ndisplay Pr`;
  const prefixed = getAmplCompletions(partialSrc, partialSrc.length);
  assert.ok(prefixed.some((c) => c.label === "Profit"));
  assert.ok(prefixed.some((c) => c.label === "PRODUCTS"));
  assert.ok(prefixed.every((c) => c.label.toLowerCase().startsWith("pr")));

  // Suffix completions after dot
  const suffixSrc = `${SAMPLE_MOD}\ndisplay Make.`;
  const suffixes = getAmplCompletions(suffixSrc, suffixSrc.length);
  assert.ok(suffixes.some((c) => c.label === "val"));
  assert.ok(suffixes.some((c) => c.label === "rc"));
  assert.ok(suffixes.some((c) => c.label === "dual"));
});

test("AMPL LSP Definition — jumps from usages to declaration ranges", () => {
  const uri = "file:///models/prod.mod";

  // Jump from `PRODUCTS` usage in `sum {p in PRODUCTS}` -> `set PRODUCTS;`
  const prodDecl = posOf(SAMPLE_MOD, "PRODUCTS", 0);
  const prodUsage = posOf(SAMPLE_MOD, "PRODUCTS", 3);
  const defProd = getAmplDefinition(SAMPLE_MOD, prodUsage.offset, uri);
  assert.ok(defProd);
  assert.strictEqual(defProd.uri, uri);
  assert.strictEqual(defProd.range.start.line, prodDecl.line);
  assert.strictEqual(defProd.range.start.character, prodDecl.character);

  // Jump from `Make` usage in constraint -> `var Make`
  const makeDecl = posOf(SAMPLE_MOD, "Make", 0);
  const makeUsage = posOf(SAMPLE_MOD, "Make", 2);
  const defMake = getAmplDefinition(SAMPLE_MOD, makeUsage.offset, uri);
  assert.ok(defMake);
  assert.strictEqual(defMake.range.start.line, makeDecl.line);
  assert.strictEqual(defMake.range.start.character, makeDecl.character);

  // Jump from `MaxHours` usage -> `param MaxHours`
  const maxDecl = posOf(SAMPLE_MOD, "MaxHours", 0);
  const maxUsage = posOf(SAMPLE_MOD, "MaxHours", 1);
  const defMax = getAmplDefinition(SAMPLE_MOD, maxUsage.offset, uri);
  assert.ok(defMax);
  assert.strictEqual(defMax.range.start.line, maxDecl.line);

  // Jump on objective and constraint names
  const objDef = getAmplDefinition(SAMPLE_MOD, posOf(SAMPLE_MOD, "TotalProfit").offset, uri);
  assert.ok(objDef);
  assert.strictEqual(objDef.range.start.line, posOf(SAMPLE_MOD, "TotalProfit").line);

  const conDef = getAmplDefinition(SAMPLE_MOD, posOf(SAMPLE_MOD, "Capacity").offset, uri);
  assert.ok(conDef);
  assert.strictEqual(conDef.range.start.line, posOf(SAMPLE_MOD, "Capacity").line);
});

test("AMPL LSP References & Safe Rename — skips comments, strings, substrings, and suffixes", () => {
  const src = `# Make comment should not be renamed
var Make >= 0;
var MakeExtra >= 0;
minimize Obj: Make + MakeExtra;
display "Make", Make.val;
`;
  const uri = "file:///models/rename.mod";
  const makeDecl = posOf(src, "Make", 1); // `var Make` (occurrence 0 is in # comment)

  const refs = getAmplReferences(src, makeDecl.offset, uri);
  // Expect 3 exact hits: `var Make`, `Obj: Make`, `Make.val` (NOT comment, NOT MakeExtra, NOT "Make")
  assert.strictEqual(refs.length, 3, `Expected 3 references to Make, got ${refs.length}`);

  const edit = getAmplRenameEdits(src, makeDecl.offset, "Produce", uri);
  assert.ok(edit);
  const docEdits = edit.changes[uri];
  assert.ok(docEdits && docEdits.length === 3);

  const renamed = applyTextEdits(src, docEdits);
  assert.ok(renamed.includes("# Make comment should not be renamed"), "Must not alter comments");
  assert.ok(renamed.includes('display "Make", Produce.val;'), "Must preserve strings and suffixes");
  assert.ok(renamed.includes("var Produce >= 0;"));
  assert.ok(renamed.includes("var MakeExtra >= 0;"), "Must not alter MakeExtra substring");
  assert.ok(renamed.includes("minimize Obj: Produce + MakeExtra;"));

  // Reject invalid newName or AMPL keyword
  assert.strictEqual(getAmplRenameEdits(src, makeDecl.offset, "123bad", uri), null);
  assert.strictEqual(getAmplRenameEdits(src, makeDecl.offset, "minimize", uri), null);
});

test("AMPL LSP Code Actions — provides 1-click quickfixes for M9502, M9503, and M9504", () => {
  const uri = "file:///models/missing.mod";
  const brokenSrc = `var x {ITEMS} >= 0;
minimize Obj: sum {i in ITEMS} x[i] + y;
`;
  const diags = getAmplDiagnostics(brokenSrc);
  // Add an explicit M9503 diagnostic too to verify all three codes M9502–M9504
  const allDiags = [
    ...diags,
    {
      code: "M9503",
      severity: 1 as const,
      source: "ampl",
      message: "Reference to undeclared parameter 'Cost'.",
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
    },
  ];

  const actions = getAmplCodeActions(brokenSrc, allDiags, uri);
  const setAction = actions.find((a) => a.title === "Declare set 'ITEMS'");
  const paramAction = actions.find((a) => a.title === "Declare param 'Cost'");
  const varAction = actions.find((a) => a.title === "Declare var 'y'");

  assert.ok(setAction, "Expected quickfix for M9502 undeclared set");
  assert.ok(paramAction, "Expected quickfix for M9503 undeclared param");
  assert.ok(varAction, "Expected quickfix for M9504 undeclared var");

  assert.strictEqual(setAction.edit.changes[uri]?.[0]?.newText, "set ITEMS;\n");
  assert.strictEqual(paramAction.edit.changes[uri]?.[0]?.newText, "param Cost;\n");
  assert.strictEqual(varAction.edit.changes[uri]?.[0]?.newText, "var y >= 0;\n");

  // Applying M9502 + M9504 quickfixes makes the model clean of undeclared diagnostics
  const fixed = applyTextEdits(brokenSrc, [...setAction.edit.changes[uri]!, ...varAction.edit.changes[uri]!]);
  const remaining = getAmplDiagnostics(fixed);
  assert.strictEqual(remaining.length, 0, `Expected 0 diagnostics after quickfixes, got: ${JSON.stringify(remaining)}`);
});

test("AMPL LSP Formatter — canonically formats .mod and .dat without breaking expressions or comments", () => {
  const messyMod = `# Production model
set   PRODUCTS ;
param   Profit {  PRODUCTS  }  >=  0 ;
var  Make{ p  in  PRODUCTS }  >=  -5 , <=  100 , :=  -1.5 ;


minimize   TotalCost :
sum{p in PRODUCTS} ( 1 / Profit[ p ] )*Make[ p ] + 1e-4*Make[p]^2 ;   # inline comment

/* Multi-line
   block comment */
subject   to   Cap { p in PRODUCTS } :
   Make[p] >= -2 ;
`;

  const formattedMod = formatAmplDocument(messyMod);
  assert.ok(formattedMod.includes("set PRODUCTS;"));
  assert.ok(formattedMod.includes("param Profit {PRODUCTS} >= 0;"));
  assert.ok(formattedMod.includes("var Make {p in PRODUCTS} >= -5, <= 100, := -1.5;"));
  assert.ok(
    formattedMod.includes("  sum {p in PRODUCTS} (1 / Profit[p]) * Make[p] + 1e-4 * Make[p]^2; # inline comment"),
  );
  assert.ok(formattedMod.includes("/* Multi-line\n   block comment */"));
  assert.ok(formattedMod.includes("subject to Cap {p in PRODUCTS}:\n  Make[p] >= -2;"));

  // Idempotent and remains valid AMPL
  assert.strictEqual(formatAmplDocument(formattedMod), formattedMod, ".mod formatting must be idempotent");
  const parsed = parseAmplModel(formattedMod);
  assert.ok(parsed.sets.has("PRODUCTS"));
  assert.ok(parsed.vars.has("Make"));
  assert.ok(parsed.objectives.has("TotalCost"));
  assert.ok(parsed.constraints.has("Cap"));

  // .dat formatting preserves tabular data and hyphenated members
  const messyDat = `set PRODUCTS := bands-1 coils-2 ;

param Profit :=
bands-1   25
coils-2   30 ;
`;
  const formattedDat = formatAmplDocument(messyDat);
  assert.ok(formattedDat.includes("set PRODUCTS := bands-1 coils-2;"));
  assert.ok(formattedDat.includes("  bands-1   25\n  coils-2   30;"));
  assert.strictEqual(formatAmplDocument(formattedDat), formattedDat, ".dat formatting must be idempotent");
  const parsedDat = parseAmplData(formattedDat);
  assert.deepStrictEqual(parsedDat.sets.get("PRODUCTS"), ["bands-1", "coils-2"]);
  assert.strictEqual(parsedDat.params.get("Profit")?.get("bands-1"), 25);
});

test("AMPL NLP Analytical Gradients — exact derivatives for linear, quadratic, and elementary nonlinear terms with FD fallback", async () => {
  const vars: InstantiatedVar[] = [
    { id: 0, name: "x", baseName: "x", indices: [], type: "continuous", lb: -10, ub: 10, initVal: 0 },
    { id: 1, name: "y", baseName: "y", indices: [], type: "continuous", lb: -10, ub: 10, initVal: 0 },
  ];

  // 1. Pure quadratic (constant + linear + quadraticTerms, no nonlinearTree):
  // f(x, y) = 5 + 2x - 3y + 4x^2 + 6xy + 7y^2
  // df/dx = 2 + 8x + 6y, df/dy = -3 + 6x + 14y
  const quadExpr: FlatExpression = {
    constant: 5,
    linearTerms: [
      { varId: 0, coeff: 2 },
      { varId: 1, coeff: -3 },
    ],
    quadraticTerms: [
      { var1Id: 0, var2Id: 0, coeff: 4 },
      { var1Id: 0, var2Id: 1, coeff: 6 },
      { var1Id: 1, var2Id: 1, coeff: 7 },
    ],
  };
  const qRes = evalFlatExprGrad(quadExpr, [2, -1], vars);
  assert.strictEqual(qRes.analytical, true);
  assert.strictEqual(qRes.value, 5 + 4 + 3 + 16 - 12 + 7);
  assert.ok(Math.abs(qRes.grad[0]! - (2 + 16 - 6)) < 1e-12);
  assert.ok(Math.abs(qRes.grad[1]! - (-3 + 12 - 14)) < 1e-12);

  // 2. Elementary nonlinear expression via model instantiation:
  // f(x, y) = exp(x) + sin(y) + log(x + 2) + (x - 3)^2 * y
  const nlModel = parseAmplModel(`
    var x := 1.5, >= 0, <= 10;
    var y := 0.7, >= -5, <= 5;
    minimize Obj: exp(x) + sin(y) + log(x + 2) + (x - 3)^2 * y;
  `);
  const nlProb = instantiateAmpl(nlModel);
  const x = 1.5;
  const y = 0.7;
  const nlRes = evalFlatExprGrad(nlProb.objective.expr, [x, y], nlProb.variables);
  assert.strictEqual(nlRes.analytical, true);
  const expectedDfDx = Math.exp(x) + 1 / (x + 2) + 2 * (x - 3) * y;
  const expectedDfDy = Math.cos(y) + (x - 3) ** 2;
  assert.ok(Math.abs(nlRes.grad[0]! - expectedDfDx) < 1e-12, `df/dx mismatch: ${nlRes.grad[0]} vs ${expectedDfDx}`);
  assert.ok(Math.abs(nlRes.grad[1]! - expectedDfDy) < 1e-12, `df/dy mismatch: ${nlRes.grad[1]} vs ${expectedDfDy}`);

  // 3. Opaque special function falls back to central finite differences (`gamma(x)`)
  const opaqueModel = parseAmplModel(`
    var x := 2.5, >= 1, <= 5;
    minimize Obj: gamma(x);
  `);
  const opaqueProb = instantiateAmpl(opaqueModel);
  const opaqueRes = evalFlatExprGrad(opaqueProb.objective.expr, [2.5], opaqueProb.variables);
  assert.strictEqual(opaqueRes.analytical, false);
  assert.ok(Number.isFinite(opaqueRes.grad[0]!) && opaqueRes.grad[0]! > 0.9 && opaqueRes.grad[0]! < 1.0);

  // 4. End-to-end constrained NLP solve with analytical gradients:
  // min (x - 2)^2 + exp(y - 1) - (y - 1) s.t. x + y = 3 -> optimum at x = 2, y = 1 (obj = 1)
  const constrainedProb = instantiateAmpl(
    parseAmplModel(`
      var x := 0, >= -5, <= 5;
      var y := 0, >= -5, <= 5;
      minimize Obj: (x - 2)^2 + exp(y - 1) - (y - 1);
      subject to SumEq: x + y = 3;
    `),
  );
  const sol = await solveAmpl(constrainedProb, { solver: "lbfgsb" });
  assert.strictEqual(sol.status, "OPTIMAL");
  assert.ok(Math.abs(sol.variables["x"]! - 2) < 1e-3, `Expected x ≈ 2, got ${sol.variables["x"]}`);
  assert.ok(Math.abs(sol.variables["y"]! - 1) < 1e-3, `Expected y ≈ 1, got ${sol.variables["y"]}`);
  assert.ok(Math.abs(sol.objectiveValue - 1) < 1e-3, `Expected obj ≈ 1, got ${sol.objectiveValue}`);
});

test("AMPL LSP Inlay Hints — emits param numeric values, var [lb, ub] bounds, and respects range", () => {
  const modSrc = [
    "set PRODUCTS;",
    "param Cost {PRODUCTS} >= 0;",
    "param MaxHours >= 0, default 40;",
    "param Cap := 2 * 25;",
    "param HalfCap := Cap / 2;",
    'param Label symbolic := "widget";',
    "var Make {p in PRODUCTS} >= 0, <= MaxHours;",
    "var Backlog >= 5;",
    "var Excess <= 20;",
    "var Select binary;",
    "var Free;",
  ].join("\n");

  const allHints = getAmplInlayHints(modSrc);
  const byLine = new Map(allHints.map((h) => [h.position.line, h]));

  // Line 1: `param Cost {PRODUCTS} >= 0;` has no default/assigned value -> no hint
  assert.strictEqual(byLine.get(1), undefined);
  // Line 2: `param MaxHours >= 0, default 40;` -> `= 40`
  assert.strictEqual(byLine.get(2)?.label, "= 40");
  assert.strictEqual(byLine.get(2)?.kind, 1);
  // Line 3: `param Cap := 2 * 25;` -> `= 50`
  assert.strictEqual(byLine.get(3)?.label, "= 50");
  // Line 4: `param HalfCap := Cap / 2;` -> `= 25`
  assert.strictEqual(byLine.get(4)?.label, "= 25");
  // Line 5: symbolic string param -> no numeric hint
  assert.strictEqual(byLine.get(5), undefined);
  // Line 6: `var Make {p in PRODUCTS} >= 0, <= MaxHours;` resolves MaxHours=40 -> `[0, 40]`
  assert.strictEqual(byLine.get(6)?.label, "[0, 40]");
  // Line 7: `var Backlog >= 5;` -> `[5, +∞]`
  assert.strictEqual(byLine.get(7)?.label, "[5, +∞]");
  // Line 8: `var Excess <= 20;` -> `[-∞, 20]`
  assert.strictEqual(byLine.get(8)?.label, "[-∞, 20]");
  // Line 9: `var Select binary;` -> `[0, 1]`
  assert.strictEqual(byLine.get(9)?.label, "[0, 1]");
  // Line 10: `var Free;` -> `[-∞, +∞]`
  assert.strictEqual(byLine.get(10)?.label, "[-∞, +∞]");

  // Verify range filtering restricts hints to lines [6, 9]
  const ranged = getAmplInlayHints(modSrc, { start: { line: 6 }, end: { line: 9 } });
  assert.deepStrictEqual(
    ranged.map((h) => h.position.line),
    [6, 7, 8, 9],
  );

  // Empty input returns empty array cleanly
  assert.deepStrictEqual(getAmplInlayHints(""), []);
});

test("AMPL LSP Diagnostics — validates .dat multi-param tables without M9501 errors and reports malformed .dat", () => {
  const validDat = `# Generator & Load Profile Data for SecurityConstrainedOPF.mod
param:   p_min  p_max  ramp_lim  fuel_cost  co2_rate :=
  G_NUC    40     95      15        14.0      0.01
  G_CCGT   20    110      55        38.5      0.38
  G_PEAK    0     70      70        74.0      0.62 ;

param:  demand  wind_avail :=
  1      125       32
  2      148       28 ;`;

  // Both with explicit .dat URI and via content sniffing
  assert.deepStrictEqual(getAmplDiagnostics(validDat, "file:///SecurityConstrainedOPF.dat"), []);
  assert.deepStrictEqual(getAmplDiagnostics(validDat), []);

  const malformedDat = `param: p_min p_max
  G_NUC 40 95 ;`;
  const errs = getAmplDiagnostics(malformedDat, "file:///broken.dat");
  assert.strictEqual(errs.length, 1);
  assert.strictEqual(errs[0]?.code, "M9501");
  assert.ok(errs[0]!.range.start.line >= 1, "Expected error line >= 1");
});

test("AMPL Showcase OPF — solves SecurityConstrainedOPF with accurate Power_Balance bounds", async () => {
  const modSrc = `
set GEN := {"G_NUC", "G_CCGT", "G_PEAK"};
set PERIODS := 1..6;

param p_min {GEN} >= 0 default 10;
param p_max {GEN} >= 0 default 120;
param ramp_lim {GEN} >= 0 default 45;
param fuel_cost {GEN} >= 0 default 35;
param co2_rate {GEN} >= 0 default 0.35;
param demand {PERIODS} >= 0 default 140;
param wind_avail {PERIODS} >= 0 default 25;

param bess_pmax := 40.0;
param bess_emax := 120.0;
param bess_eta := 0.92;
param bess_e0 := 60.0;
param carbon_price := 45.0;
param line_limit := 185.0;

var p_gen {g in GEN, t in PERIODS} >= p_min[g], <= p_max[g];
var p_chg {t in PERIODS} >= 0, <= bess_pmax;
var p_dis {t in PERIODS} >= 0, <= bess_pmax;
var soc {t in PERIODS} >= 12.0, <= bess_emax;
var p_curt {t in PERIODS} >= 0, <= wind_avail[t];

minimize Total_Operating_Cost:
  sum {g in GEN, t in PERIODS} (fuel_cost[g] + carbon_price * co2_rate[g]) * p_gen[g, t]
  + sum {t in PERIODS} (4.5 * p_dis[t] + 18.0 * p_curt[t]);

subject to Power_Balance {t in PERIODS}:
  sum {g in GEN} p_gen[g, t] + (wind_avail[t] - p_curt[t]) + p_dis[t] - p_chg[t] = demand[t];

subject to Ramp_Up {g in GEN, t in PERIODS: t > 1}:
  p_gen[g, t] - p_gen[g, t - 1] <= ramp_lim[g];

subject to Ramp_Down {g in GEN, t in PERIODS: t > 1}:
  p_gen[g, t - 1] - p_gen[g, t] <= ramp_lim[g];

subject to Battery_SOC_Init:
  soc[1] = bess_e0 + bess_eta * p_chg[1] - p_dis[1] / bess_eta;

subject to Battery_SOC_Dyn {t in PERIODS: t > 1}:
  soc[t] = soc[t - 1] + bess_eta * p_chg[t] - p_dis[t] / bess_eta;

subject to Corridor_Thermal_Limit {t in PERIODS}:
  sum {g in GEN} p_gen[g, t] <= line_limit;

subject to Reserve_Margin {t in PERIODS}:
  sum {g in GEN} (p_max[g] - p_gen[g, t]) + (bess_pmax - p_dis[t]) >= 0.12 * demand[t];
`;

  const datSrc = `
param:   p_min  p_max  ramp_lim  fuel_cost  co2_rate :=
  G_NUC    40     95      15        14.0      0.01
  G_CCGT   20    110      55        38.5      0.38
  G_PEAK    0     70      70        74.0      0.62 ;

param:  demand  wind_avail :=
  1      125       32
  2      148       28
  3      176       18
  4      192       14
  5      184       22
  6      152       30 ;
`;

  const model = parseAmplModel(modSrc);
  const data = parseAmplData(datSrc);
  const problem = instantiateAmpl(model, data);
  const result = await solveAmpl(problem);

  assert.strictEqual(result.status, "OPTIMAL");
  const pb1 = result.constraintSuffixes?.["Power_Balance[1]"];
  assert.ok(pb1, "Expected Power_Balance[1] constraint suffixes");
  assert.ok(Math.abs(Number(pb1.lb) - 93) < 1e-6, `Expected Power_Balance[1] lb = 93, got ${pb1.lb}`);
  assert.ok(Math.abs(Number(pb1.ub) - 93) < 1e-6, `Expected Power_Balance[1] ub = 93, got ${pb1.ub}`);
  assert.ok(Math.abs(Number(pb1.body) - 93) < 1e-6, `Expected Power_Balance[1] body = 93, got ${pb1.body}`);
});
