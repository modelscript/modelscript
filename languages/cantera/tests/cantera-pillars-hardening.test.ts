// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, UnifiedWorkspace, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  CanteraErrorCode,
  GAS_CONSTANT_R,
  canIndexCantera,
  canteraLanguage,
  evaluateArrheniusRate,
  evaluateNasa7Thermo,
  executeCanteraAction,
  extractCanteraTheoryConstraints,
  getCanteraDocument,
  getCanteraDocumentSymbols,
  getCanteraHover,
  lintCantera,
  lintCanteraMechanismBalance,
  lowerCanteraToDae,
  parseCantera,
  provideCanteraCompletions,
  solveCanteraReactor,
  validateCantera,
} from "../src/index.js";
import { canteraBenchmarkAdapter } from "./cantera-benchmark-runner.js";

const CLEAN_FIRST_ORDER_YAML = `description: "Analytical Isothermal Decay SpA -> SpB"
phases:
- name: gas
  thermo: ideal-gas
  kinetics: gas
  elements: [H]
  species: [SpA, SpB]
  state:
    T: 1000.0
    P: 101325.0
    X: {SpA: 1.0, SpB: 0.0}

species:
- name: SpA
  composition: {H: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.34433112, 7.98052075e-03, -1.9478151e-05, 2.01572094e-08, -7.37611761e-12, -917.935173, 0.683010238]
    - [3.3372792, -4.94024731e-05, 4.99456778e-07, -1.79566394e-10, 2.00255376e-14, -950.158922, -3.20502331]
- name: SpB
  composition: {H: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.34433112, 7.98052075e-03, -1.9478151e-05, 2.01572094e-08, -7.37611761e-12, -917.935173, 0.683010238]
    - [3.3372792, -4.94024731e-05, 4.99456778e-07, -1.79566394e-10, 2.00255376e-14, -950.158922, -3.20502331]

reactions:
- equation: SpA => SpB
  rate-constant: {A: 5.0e+02, b: 0.0, Ea: 0.0}
`;

const FLAWED_MECHANISM_YAML = `phases:
- name: gas
  thermo: ideal-gas
  elements: [H, O, Ar]
  species: [H2, O2, H2O, H3O+, OH-, BadBounds, DiscontH, DiscontS, NoThermo, GhostPhaseSp]

species:
- name: H2
  composition: {H: 2}
  transport:
    model: gas
    geometry: linear
    diameter: -1.5
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
- name: O2
  composition: {O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
- name: H2O
  composition: {H: 2, O: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [4.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
- name: H3O+
  composition: {H: 3, O: 1}
  charge: 1
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [4.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
- name: OH-
  composition: {H: 1, O: 1}
  charge: -1
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
- name: BadBounds
  composition: {H: 1}
  thermo:
    model: NASA7
    temperature-ranges: [1500.0, 1000.0, 800.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [2.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
- name: DiscontH
  composition: {O: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [2.5, 0.0, 0.0, 0.0, 0.0, 5000.0, 0.0]
- name: DiscontS
  composition: {H: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [2.5, 0.0, 0.0, 0.0, 0.0, 0.0, 3.0]
- name: NoThermo
  composition: {H: 1}

reactions:
- equation: H2 + O2 <=> H2O
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
- equation: 2 H2O <=> H3O+ + OH-
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: -100000.0}
- equation: H3O+ + OH- <=> H2O + H3O+
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
- equation: H2 + GhostSp <=> H2O
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
- equation: 2 H2 + O2 <=> 2 H2O
  rate-constant: {A: -10.0, b: 0.0, Ea: 1000.0}
- equation: 2 H2 + O2 <=> 2 H2O
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 2000.0}
- equation: H2 + O2 (+M) <=> H2O2 (+M)
  type: falloff
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
  efficiencies: {H2: -0.5}
`;

describe("@modelscript/cantera Pillar Hardening", () => {
  test("Negative error-code coverage: triggers all declared codes M9200 through M9213", () => {
    // M9200: Syntax error via validateCantera
    const syntaxDiags = validateCantera("phases:\n  - name: [unclosed\n");
    assert.ok(
      syntaxDiags.some((d) => d.code === "M9200" && d.severity === 1),
      "Expected M9200",
    );

    // M9201..M9213 via lintCantera and validateCantera
    const doc = parseCantera(FLAWED_MECHANISM_YAML);
    const diags = lintCantera(doc);
    const codes = new Set(diags.map((d) => d.code));

    const expectedCodes = [
      CanteraErrorCode.ELEMENT_BALANCE_VIOLATION.code, // M9201
      CanteraErrorCode.CHARGE_BALANCE_VIOLATION.code, // M9202
      CanteraErrorCode.UNDECLARED_PHASE_SPECIES.code, // M9203
      CanteraErrorCode.NASA7_TEMPERATURE_DISCONTINUITY.code, // M9204
      CanteraErrorCode.INVALID_NASA7_TEMPERATURE_BOUNDS.code, // M9205
      CanteraErrorCode.NEGATIVE_PRE_EXPONENTIAL_FACTOR.code, // M9206
      CanteraErrorCode.MISSING_FALLOFF_LOW_PRESSURE_LIMIT.code, // M9207
      CanteraErrorCode.DUPLICATE_REACTION_DECLARATION.code, // M9208
      CanteraErrorCode.NEGATIVE_THIRD_BODY_EFFICIENCY.code, // M9209
      CanteraErrorCode.MISSING_SPECIES_THERMO.code, // M9210
      CanteraErrorCode.ACTIVATION_ENERGY_OUT_OF_BOUNDS.code, // M9211
      CanteraErrorCode.TRANSPORT_COLLISION_DIAMETER_NEGATIVE.code, // M9212
      CanteraErrorCode.UNREFERENCED_ELEMENT_DECLARATION.code, // M9213
    ];
    for (const c of expectedCodes) {
      assert.ok(codes.has(c), `Expected Cantera diagnostic M${c}`);
    }

    // Verify LSP validateCantera maps all M9201..M9213 codes with "M" prefix
    const lspDiags = validateCantera(FLAWED_MECHANISM_YAML);
    const lspCodes = new Set(lspDiags.map((d) => String(d.code)));
    for (const c of expectedCodes) {
      assert.ok(lspCodes.has(`M${c}`), `Expected LSP code M${c}`);
    }

    // Verify balance helper agrees on M9201/M9202/M9203
    const balDiags = lintCanteraMechanismBalance(doc);
    assert.ok(balDiags.some((d) => d.code === 9201));
    assert.ok(balDiags.some((d) => d.code === 9202));
    assert.ok(balDiags.some((d) => d.code === 9203));

    // Verify duplicate: true suppresses M9208
    const validDupYaml = `phases:
- name: gas
  elements: [H]
  species: [H2]
species:
- name: H2
  composition: {H: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    - [3.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
reactions:
- equation: H2 <=> H2
  duplicate: true
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 0.0}
- equation: H2 <=> H2
  duplicate: true
  rate-constant: {A: 2.0e+05, b: 0.0, Ea: 1000.0}
`;
    assert.equal(lintCantera(parseCantera(validDupYaml)).length, 0);
  });

  test("LSP services: completions, hover, documentSymbols, theoryConstraints, actions, and UnifiedWorkspace", async () => {
    assert.equal(validateCantera(CLEAN_FIRST_ORDER_YAML).length, 0);

    // Completions: static keywords + dynamic species + malformed YAML resilience
    const completions = provideCanteraCompletions(CLEAN_FIRST_ORDER_YAML);
    for (const label of ["phases", "species", "reactions", "NASA7", "rate-constant", "low-P-rate-constant", "Troe"]) {
      assert.ok(
        completions.some((c) => c.label === label),
        `Expected completion '${label}'`,
      );
    }
    assert.ok(completions.some((c) => c.label === "SpA"));
    assert.ok(completions.some((c) => c.label === "SpB"));
    assert.ok(provideCanteraCompletions("invalid: [::").some((c) => c.label === "NASA7"));

    // Document symbols
    const symbols = getCanteraDocumentSymbols(CLEAN_FIRST_ORDER_YAML);
    assert.equal(symbols.length, 1);
    const children = symbols[0]?.children ?? [];
    assert.ok(children.some((c) => c.name === "gas"));
    assert.ok(children.some((c) => c.name === "SpA"));
    assert.ok(children.some((c) => c.name === "SpB"));
    assert.ok(children.some((c) => c.name === "R1"));

    // Hover on species & reaction & non-matching line
    const lines = CLEAN_FIRST_ORDER_YAML.split("\n");
    const spLine = lines.findIndex((l) => l.includes("- name: SpA"));
    const rxnLine = lines.findIndex((l) => l.includes("equation: SpA => SpB"));
    assert.ok(spLine >= 0 && rxnLine >= 0);

    const spHover = getCanteraHover(CLEAN_FIRST_ORDER_YAML, { line: spLine, character: 4 });
    assert.ok(spHover?.contents.value.includes("Cantera Species: **SpA**"));
    assert.ok(spHover?.contents.value.includes("NASA-7 Temperature Range"));

    const rxnHover = getCanteraHover(CLEAN_FIRST_ORDER_YAML, { line: rxnLine + 1, character: 4 });
    assert.ok(rxnHover?.contents.value.includes("Cantera Reaction: **R1**"));

    assert.equal(getCanteraHover(CLEAN_FIRST_ORDER_YAML, { line: 1, character: 0 }), null);

    // Theory constraints & actions & UnifiedWorkspace
    const constraints = await extractCanteraTheoryConstraints(CLEAN_FIRST_ORDER_YAML);
    assert.equal(constraints.parameters.find((p) => p.name === "speciesCount")?.value, 2);
    assert.equal(constraints.parameters.find((p) => p.name === "reactionCount")?.value, 1);

    const daeRes = await executeCanteraAction("cantera_to_dae", CLEAN_FIRST_ORDER_YAML);
    assert.equal(daeRes.variableCount, daeRes.equationCount);

    assert.equal(canIndexCantera("file:///chem/decay.yaml", CLEAN_FIRST_ORDER_YAML), true);
    const ws = new UnifiedWorkspace(canteraLanguage);
    ws.setDocument("file:///chem/decay.yaml", CLEAN_FIRST_ORDER_YAML);
    assert.ok(getCanteraDocument(ws, "file:///chem/decay.yaml"));
    assert.ok(ws.findSymbolsByName("SpA").length >= 1);
  });

  test("DAE arena lowering: verifies DAEBuilder squareness, custom builder, and three-body terms", () => {
    const threeBodyYaml = `phases:
- name: gas
  thermo: ideal-gas
  elements: [H, Ar]
  species: [H, H2, AR]
  state: {T: 1500.0, P: 101325.0, X: {H: 0.2, H2: 0.3, AR: 0.5}}
species:
- name: H
  composition: {H: 1}
- name: H2
  composition: {H: 2}
- name: AR
  composition: {Ar: 1}
reactions:
- equation: 2 H + M <=> H2 + M
  type: three-body
  rate-constant: {A: 1.0e+06, b: -1.0, Ea: 0.0}
  efficiencies: {H2: 2.5, AR: 0.7}
`;
    const doc = parseCantera(threeBodyYaml);
    const customBuilder = new DAEBuilder(undefined, "CustomThreeBodyDae");
    const dae = lowerCanteraToDae(doc, { builder: customBuilder });

    const vars = dae.variables();
    const eqs = dae.equations();
    assert.equal(vars.length, 8, "R_gas, T, P, 3 species, kf_R1, q_R1 = 8 variables");
    assert.equal(vars.length, eqs.length, "Cantera DAE must be structurally square");

    const rGasVar = dae.variable("R_gas");
    assert.ok(rGasVar);
    assert.equal(rGasVar.variability, Variability.Parameter);
    assert.ok(Math.abs(rGasVar.start - GAS_CONSTANT_R) < 1e-12);

    const tVar = dae.variable("T");
    assert.ok(tVar);
    assert.equal(tVar.start, 1500.0);

    assert.notEqual(dae.lookupVariable("C_H"), -1);
    assert.notEqual(dae.lookupVariable("C_H2"), -1);
    assert.notEqual(dae.lookupVariable("C_AR"), -1);
    assert.notEqual(dae.lookupVariable("kf_R1"), -1);
    assert.notEqual(dae.lookupVariable("q_R1"), -1);
  });

  test("Numerical benchmarks: verifies NASA-7 identities, Arrhenius analytical decay RMSE, and benchmark adapter", async () => {
    const doc = parseCantera(CLEAN_FIRST_ORDER_YAML);
    const spA = doc.mechanism.species.get("SpA")!;
    assert.ok(spA.thermo);

    // 1. NASA-7 thermodynamic identity G = H - T*S and midpoint continuity at Tmid = 1000 K
    const T = 1000.0;
    const thLow = evaluateNasa7Thermo(spA.thermo, T);
    const thHigh = evaluateNasa7Thermo(spA.thermo, T + 1e-6);
    assert.ok(Math.abs(thLow.g_J_mol - (thLow.h_J_mol - T * thLow.s_J_molK)) <= 1e-6);
    assert.ok(Math.abs(thLow.cpOverR - thHigh.cpOverR) <= 1e-4, "NASA-7 Cp/R continuity at Tmid");
    assert.ok(Math.abs(thLow.hOverRT - thHigh.hOverRT) <= 1e-4, "NASA-7 H/RT continuity at Tmid");

    // 2. Analytical isothermal first-order decay SpA -> SpB
    const k = evaluateArrheniusRate(doc.mechanism.reactions[0]!.rateConstant, 1000.0);
    assert.ok(Math.abs(k - 500.0) <= 1e-9);

    const res = solveCanteraReactor(doc, {
      temperature: 1000.0,
      pressure: 101325.0,
      duration: 0.005,
      timeStep: 0.0001,
      energy: "isothermal",
      useEquilibriumReverse: false,
    });

    const c0 = res.initialConcentrations["SpA"]!;
    const trajA = res.trajectories["SpA"]!;
    const trajB = res.trajectories["SpB"]!;
    let sumSq = 0;
    let maxMassErr = 0;
    for (let i = 0; i < res.timePoints.length; i++) {
      const t = res.timePoints[i]!;
      const exactA = c0 * Math.exp(-k * t);
      sumSq += (trajA[i]! - exactA) ** 2;
      maxMassErr = Math.max(maxMassErr, Math.abs(trajA[i]! + trajB[i]! - c0));
    }
    const rmse = Math.sqrt(sumSq / res.timePoints.length);
    const relRmse = rmse / c0;
    assert.ok(relRmse <= 1e-3, `Isothermal decay relative RMSE ${relRmse} exceeded 1e-3`);
    assert.ok(maxMassErr <= 1e-9, `Mass conservation drift ${maxMassErr} exceeded 1e-9`);

    // 3. Benchmark adapter verification
    const benchResults = await canteraBenchmarkAdapter.runCases();
    assert.ok(benchResults.length >= 1);
    for (const r of benchResults) {
      assert.equal(r.passed, true, `Benchmark ${r.id} failed: error=${r.measuredError}`);
      assert.ok((r.measuredError ?? Infinity) <= r.threshold);
    }
  });
});
