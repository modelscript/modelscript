// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateNasa7Thermo,
  GAS_CONSTANT_R,
  parseCantera,
  serializeCantera,
  solveCanteraReactor,
} from "../src/index.js";

const VALID_H2O2_YAML = `description: "Hydrogen-Oxygen Combustion Submechanism"
phases:
- name: gas
  thermo: ideal-gas
  kinetics: gas
  elements: [O, H, Ar]
  species: [H2, O2, H2O, H, O, OH, HO2, H2O2, AR]
  state:
    T: 1200.0
    P: 101325.0
    X: {H2: 2.0, O2: 1.0, AR: 4.0}

species:
- name: H2
  composition: {H: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.34433112, 7.98052075e-03, -1.9478151e-05, 2.01572094e-08, -7.37611761e-12, -917.935173, 0.683010238]
    - [3.3372792, -4.94024731e-05, 4.99456778e-07, -1.79566394e-10, 2.00255376e-14, -950.158922, -3.20502331]
- name: O2
  composition: {O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.78245636, -2.99673416e-03, 9.84730201e-06, -9.68129509e-09, 3.24372837e-12, -1063.94356, 3.65767573]
    - [3.28253784, 1.48308754e-03, -7.57966669e-07, 2.09470555e-10, -2.16717794e-14, -1088.45772, 5.45323129]
- name: H2O
  composition: {H: 2, O: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.19864056, -2.0364341e-03, 6.52040211e-06, -5.48797062e-09, 1.77197817e-12, -30293.7267, -0.849032208]
    - [3.03399249, 2.17691804e-03, -1.64072518e-07, -9.7041987e-11, 1.68200992e-14, -30004.2971, 4.9667701]
- name: H
  composition: {H: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, 25473.66, -0.44668285]
    - [2.5, 0.0, 0.0, 0.0, 0.0, 25473.66, -0.44668285]
- name: O
  composition: {O: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, 29150.0, 4.92]
    - [2.5, 0.0, 0.0, 0.0, 0.0, 29150.0, 4.92]
- name: OH
  composition: {O: 1, H: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.5, 0.0, 0.0, 0.0, 0.0, 3600.0, 2.1]
    - [3.5, 0.0, 0.0, 0.0, 0.0, 3600.0, 2.1]
- name: HO2
  composition: {H: 1, O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.0, 0.0, 0.0, 0.0, 0.0, 250.0, 3.0]
    - [4.0, 0.0, 0.0, 0.0, 0.0, 250.0, 3.0]
- name: H2O2
  composition: {H: 2, O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.5, 0.0, 0.0, 0.0, 0.0, -17700.0, 3.5]
    - [4.5, 0.0, 0.0, 0.0, 0.0, -17700.0, 3.5]
- name: AR
  composition: {Ar: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, -745.375, 4.37967491]
    - [2.5, 0.0, 0.0, 0.0, 0.0, -745.375, 4.37967491]

reactions:
- equation: 2 H2 + O2 <=> 2 H2O
  type: elementary
  rate-constant: {A: 2.5e+03, b: 0.0, Ea: 45000.0}
- equation: H + O2 + M <=> HO2 + M
  type: three-body
  rate-constant: {A: 1.5e+02, b: -0.8, Ea: 0.0}
  efficiencies: {H2: 2.5, H2O: 12.0, AR: 0.7}
- equation: 2 OH (+M) <=> H2O2 (+M)
  type: falloff
  rate-constant: {A: 7.4e+04, b: -0.37, Ea: 0.0}
  low-P-rate-constant: {A: 2.3e+06, b: -0.9, Ea: -7100.0}
  Troe: {A: 0.7346, T3: 94.0, T1: 1756.0, T2: 5182.0}
  efficiencies: {H2: 2.0, H2O: 6.0}
`;

test("Cantera Batch Reactor Solver: integrates H2/O2 kinetics and conserves atomic elements", () => {
  const doc = parseCantera(VALID_H2O2_YAML);
  const res = solveCanteraReactor(doc, {
    temperature: 1200.0,
    pressure: 101325.0,
    duration: 0.01,
    timeStep: 0.0001,
    energy: "adiabatic",
  });

  assert.equal(res.mechanismName, "gas");
  assert.equal(res.stepsCount, 100);

  // H2 and O2 should react to form H2O
  assert.ok(res.finalConcentrations["H2"]! < res.initialConcentrations["H2"]!);
  assert.ok(res.finalConcentrations["O2"]! < res.initialConcentrations["O2"]!);
  assert.ok(res.finalConcentrations["H2O"]! > res.initialConcentrations["H2O"]!);

  // Exothermic H2 + O2 -> H2O increases temperature in adiabatic reactor
  assert.ok(res.finalTemperature > 1200.0);

  // Exact conservation of H, O, and Ar atomic totals
  for (const el of ["H", "O", "Ar"]) {
    const initEl = res.elementTotalsInitial[el] ?? 0;
    const finalEl = res.elementTotalsFinal[el] ?? 0;
    assert.ok(Math.abs(initEl - finalEl) < 1e-9, `Element ${el} not conserved: initial=${initEl}, final=${finalEl}`);
  }
});

test("Cantera YAML Units Conversion & Stiff Ignition: converts A and Ea to SI (m, s, mol, J/mol) and integrates stiff H2/O2 ignition", () => {
  const cgsCalYaml = `units: {length: cm, time: s, quantity: mol, activation-energy: cal/mol}

phases:
- name: ohmech
  thermo: ideal-gas
  kinetics: gas
  elements: [O, H]
  species: [H2, H, O, O2, OH, H2O, HO2, H2O2]
  state: {T: 300.0, P: 1 atm}

species:
- name: H2
  composition: {H: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.34433112, 7.98052075e-03, -1.9478151e-05, 2.01572094e-08, -7.37611761e-12, -917.935173, 0.683010238]
    - [3.3372792, -4.94024731e-05, 4.99456778e-07, -1.79566394e-10, 2.00255376e-14, -950.158922, -3.20502331]
- name: H
  composition: {H: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [2.5, 0.0, 0.0, 0.0, 0.0, 2.54736599e+04, -0.446682853]
    - [2.5, 0.0, 0.0, 0.0, 0.0, 2.54736599e+04, -0.446682914]
- name: O
  composition: {O: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.1682671, -3.27931884e-03, 6.64306396e-06, -6.12806624e-09, 2.11265971e-12, 2.91222592e+04, 2.05193346]
    - [2.56942078, -8.59741137e-05, 4.19484589e-08, -1.00177799e-11, 1.22833691e-15, 2.92175791e+04, 4.78433864]
- name: O2
  composition: {O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.78245636, -2.99673416e-03, 9.84730201e-06, -9.68129509e-09, 3.24372837e-12, -1063.94356, 3.65767573]
    - [3.28253784, 1.48308754e-03, -7.57966669e-07, 2.09470555e-10, -2.16717794e-14, -1088.45772, 5.45323129]
- name: OH
  composition: {O: 1, H: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [3.99201543, -2.40131752e-03, 4.61793841e-06, -3.88113333e-09, 1.3641147e-12, 3615.08056, -0.103925458]
    - [3.09288767, 5.48429716e-04, 1.26505228e-07, -8.79461556e-11, 1.17412376e-14, 3858.657, 4.4766961]
- name: H2O
  composition: {H: 2, O: 1}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.19864056, -2.0364341e-03, 6.52040211e-06, -5.48797062e-09, 1.77197817e-12, -3.02937267e+04, -0.849032208]
    - [3.03399249, 2.17691804e-03, -1.64072518e-07, -9.7041987e-11, 1.68200992e-14, -3.00042971e+04, 4.9667701]
- name: HO2
  composition: {H: 1, O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.30179801, -4.74912051e-03, 2.11582891e-05, -2.42763894e-08, 9.29225124e-12, 294.80804, 3.71666245]
    - [4.0172109, 2.23982013e-03, -6.3365815e-07, 1.1424637e-10, -1.07908535e-14, 111.856713, 3.78510215]
- name: H2O2
  composition: {H: 2, O: 2}
  thermo:
    model: NASA7
    temperature-ranges: [200.0, 1000.0, 3500.0]
    data:
    - [4.27611269, -5.42822417e-04, 1.67335701e-05, -2.15770813e-08, 8.62454363e-12, -1.77025821e+04, 3.43505074]
    - [4.16500285, 4.90831694e-03, -1.90139225e-06, 3.71185986e-10, -2.87908305e-14, -1.78617877e+04, 2.91615662]

reactions:
- equation: O + H2 <=> H + OH
  rate-constant: {A: 3.87e+04, b: 2.7, Ea: 6260.0}
- equation: H + O2 <=> O + OH
  rate-constant: {A: 2.65e+16, b: -0.6707, Ea: 1.7041e+04}
- equation: OH + H2 <=> H + H2O
  rate-constant: {A: 2.16e+08, b: 1.51, Ea: 3430.0}
- equation: H + O2 + M <=> HO2 + M
  type: three-body
  rate-constant: {A: 2.8e+18, b: -0.86, Ea: 0.0}
  efficiencies: {O2: 0.0, H2O: 0.0}
- equation: H + 2 O2 <=> HO2 + O2
  rate-constant: {A: 2.08e+19, b: -1.24, Ea: 0.0}
- equation: H + OH + M <=> H2O + M
  type: three-body
  rate-constant: {A: 2.2e+22, b: -2.0, Ea: 0.0}
  efficiencies: {H2: 0.73, H2O: 3.65}
- equation: H + HO2 <=> O2 + H2
  rate-constant: {A: 4.48e+13, b: 0.0, Ea: 1068.0}
- equation: H + HO2 <=> 2 OH
  rate-constant: {A: 8.4e+13, b: 0.0, Ea: 635.0}
- equation: 2 OH (+M) <=> H2O2 (+M)
  type: falloff
  low-P-rate-constant: {A: 2.3e+18, b: -0.9, Ea: -1700.0}
  high-P-rate-constant: {A: 7.4e+13, b: -0.37, Ea: 0.0}
  Troe: {A: 0.7346, T3: 94.0, T1: 1756.0, T2: 5182.0}
  efficiencies: {H2: 2.0, H2O: 6.0}
`;

  const doc = parseCantera(cgsCalYaml, "h2o2_sub.yaml");
  const rxns = doc.mechanism.reactions;

  // 2nd-order elementary: cm^3/(mol*s) -> m^3/(mol*s) (* 1e-6), cal/mol -> J/mol (* 4.184)
  assert.ok(Math.abs(rxns[0]!.rateConstant.A - 3.87e-2) < 1e-12);
  assert.ok(Math.abs(rxns[0]!.rateConstant.Ea - 6260.0 * 4.184) < 1e-6);

  // 3rd-order three-body: cm^6/(mol^2*s) -> m^6/(mol^2*s) (* 1e-12)
  assert.ok(Math.abs(rxns[3]!.rateConstant.A - 2.8e6) < 1e-6);

  // 3rd-order elementary: cm^6/(mol^2*s) -> m^6/(mol^2*s) (* 1e-12)
  assert.ok(Math.abs(rxns[4]!.rateConstant.A - 2.08e7) < 1e-6);

  // Falloff: high-P is 2nd-order (* 1e-6), low-P is 3rd-order (* 1e-12)
  assert.ok(Math.abs(rxns[8]!.rateConstant.A - 7.4e7) < 1e-6);
  assert.ok(Math.abs(rxns[8]!.lowRateConstant!.A - 2.3e6) < 1e-6);
  assert.ok(Math.abs(rxns[8]!.lowRateConstant!.Ea - -1700.0 * 4.184) < 1e-6);

  // Roundtrip serialization must not double-convert units
  const reParsed = parseCantera(serializeCantera(doc));
  assert.ok(Math.abs(reParsed.mechanism.reactions[0]!.rateConstant.A - rxns[0]!.rateConstant.A) < 1e-12);
  assert.ok(Math.abs(reParsed.mechanism.reactions[8]!.lowRateConstant!.A - rxns[8]!.lowRateConstant!.A) < 1e-6);

  // Stiff adiabatic constant-volume ignition
  const res = solveCanteraReactor(doc, {
    temperature: 1200.0,
    pressure: 101325.0,
    initialMoleFractions: { H2: 2 / 3, O2: 1 / 3 },
    duration: 1e-3,
    energy: "adiabatic",
    reactorType: "constant-volume",
  });

  assert.ok(res.finalTemperature > 3300.0, `Expected ignition T_end > 3300K, got ${res.finalTemperature}`);
  assert.ok(
    (res.finalMoleFractions["H2O"] ?? 0) > 0.45,
    `Expected X(H2O) > 0.45, got ${res.finalMoleFractions["H2O"]}`,
  );

  for (const el of ["H", "O"]) {
    const initEl = res.elementTotalsInitial[el] ?? 0;
    const finalEl = res.elementTotalsFinal[el] ?? 0;
    assert.ok(Math.abs(initEl - finalEl) / initEl < 1e-12, `Element ${el} rel err too large`);
  }

  // Constant-volume internal energy conservation check
  const calcInternalEnergy = (concs: Record<string, number>, T: number): number => {
    let u = 0;
    for (const [spName, c] of Object.entries(concs)) {
      const sp = doc.mechanism.species.get(spName);
      if (!sp?.thermo) continue;
      const th = evaluateNasa7Thermo(sp.thermo, T);
      u += c * (th.h_J_mol - GAS_CONSTANT_R * T);
    }
    return u;
  };
  const uInit = calcInternalEnergy(res.initialConcentrations, 1200.0);
  const uFinal = calcInternalEnergy(res.finalConcentrations, res.finalTemperature);
  assert.ok(Math.abs(uFinal - uInit) / Math.abs(uInit) < 1e-3, `Internal energy drift: ${uInit} -> ${uFinal}`);
});
