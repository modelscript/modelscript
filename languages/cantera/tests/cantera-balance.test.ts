// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CanteraErrorCode, lintCanteraMechanismBalance, parseCantera } from "../src/index.js";

const BALANCED_MECHANISM_YAML = `
phases:
- name: gas
  thermo: ideal-gas
  elements: [H, O, N, E]
  species: [H2, O2, H2O, H3O+, OH-, N2, N2+, E]

species:
- name: H2
  composition: {H: 2}
- name: O2
  composition: {O: 2}
- name: H2O
  composition: {H: 2, O: 1}
- name: H3O+
  composition: {H: 3, O: 1}
  charge: 1
- name: OH-
  composition: {H: 1, O: 1}
  charge: -1
- name: N2
  composition: {N: 2}
- name: N2+
  composition: {N: 2, E: -1}
- name: E
  composition: {E: 1}

reactions:
- equation: 2 H2 + O2 <=> 2 H2O
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
- equation: 2 H2O <=> H3O+ + OH-
  rate-constant: {A: 1.0e+04, b: 0.0, Ea: 5000.0}
- equation: N2+ + E <=> N2
  rate-constant: {A: 1.0e+08, b: -0.5, Ea: 0.0}
`;

const IMBALANCED_MECHANISM_YAML = `
phases:
- name: gas
  thermo: ideal-gas
  elements: [H, O, N, E]
  species: [H2, O2, H2O, H3O+, OH-, N2, N2+, E]

species:
- name: H2
  composition: {H: 2}
- name: O2
  composition: {O: 2}
- name: H2O
  composition: {H: 2, O: 1}
- name: H3O+
  composition: {H: 3, O: 1}
  charge: 1
- name: OH-
  composition: {H: 1, O: 1}
  charge: -1
- name: N2
  composition: {N: 2}
- name: N2+
  composition: {N: 2, E: -1}
- name: E
  composition: {E: 1}

reactions:
- equation: H2 + O2 <=> H2O
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
- equation: N2+ <=> N2
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
- equation: H2 + UnknownSp <=> H2O
  rate-constant: {A: 1.0e+05, b: 0.0, Ea: 1000.0}
`;

describe("@modelscript/cantera Mechanism Elemental & Charge Balance Linter", () => {
  test("passes balanced neutral, ionic, and plasma-electron reactions with zero diagnostics", () => {
    const doc = parseCantera(BALANCED_MECHANISM_YAML);
    const diagsDoc = lintCanteraMechanismBalance(doc);
    const diagsMech = lintCanteraMechanismBalance(doc.mechanism);

    assert.equal(diagsDoc.length, 0);
    assert.equal(diagsMech.length, 0);
  });

  test("reports structured M9201 element, M9202 charge, and M9203 undeclared-species diagnostics", () => {
    const doc = parseCantera(IMBALANCED_MECHANISM_YAML);
    const diags = lintCanteraMechanismBalance(doc);

    const elemDiag = diags.find((d) => d.code === CanteraErrorCode.ELEMENT_BALANCE_VIOLATION.code);
    assert.ok(elemDiag, "Expected M9201 element balance diagnostic");
    assert.equal(elemDiag.kind, "element");
    assert.equal(elemDiag.element, "O");
    assert.equal(elemDiag.reactantTotal, 2);
    assert.equal(elemDiag.productTotal, 1);
    assert.equal(elemDiag.imbalance, 1);
    assert.equal(elemDiag.severity, "error");

    const chargeDiag = diags.find((d) => d.code === CanteraErrorCode.CHARGE_BALANCE_VIOLATION.code);
    assert.ok(chargeDiag, "Expected M9202 charge balance diagnostic");
    assert.equal(chargeDiag.kind, "charge");
    assert.equal(chargeDiag.reactantTotal, 1);
    assert.equal(chargeDiag.productTotal, 0);
    assert.equal(chargeDiag.imbalance, 1);

    const undeclDiag = diags.find((d) => d.code === CanteraErrorCode.UNDECLARED_PHASE_SPECIES.code);
    assert.ok(undeclDiag, "Expected M9203 undeclared species diagnostic");
    assert.equal(undeclDiag.kind, "undeclared-species");
    assert.equal(undeclDiag.species, "UnknownSp");

    const withoutUndecl = lintCanteraMechanismBalance(doc, { checkUndeclaredSpecies: false });
    assert.equal(
      withoutUndecl.some((d) => d.code === CanteraErrorCode.UNDECLARED_PHASE_SPECIES.code),
      false,
    );
  });
});
