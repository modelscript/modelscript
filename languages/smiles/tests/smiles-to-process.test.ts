// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  estimateThermophysicalProperties,
  exportSmilesToAspenDeck,
  exportSmilesToCanteraYaml,
  parseSmiles,
} from "../src/index.js";

test("SMILES to Aspen Deck: generates valid COMPONENTS + PROP-DATA block with Joback properties", () => {
  const deck = exportSmilesToAspenDeck("CCO", "ETHANOL");

  assert.match(deck, /\bCOMPONENTS\b/);
  assert.match(deck, /\bETHANOL\s+C2H6O\b/);
  assert.match(deck, /\bPROP-DATA\b/);
  assert.match(deck, /\bPROP-LIST\s+MW\s*\/\s*TC\s*\/\s*PC\s*\/\s*OMEGA\s*\/\s*TB\b/);

  const props = estimateThermophysicalProperties(parseSmiles("CCO", "ETHANOL"));
  const pvalLine = deck.split(/\r?\n/).find((line) => line.trim().startsWith("PVAL "));
  assert.ok(pvalLine, "Expected PVAL line in PROP-DATA block");

  const tokens = pvalLine.trim().split(/\s+/);
  assert.equal(tokens[0], "PVAL");
  assert.equal(tokens[1], "ETHANOL");
  assert.equal(Number(tokens[2]), props.molecularWeight);
  assert.equal(Number(tokens[3]), props.Tc);
  assert.equal(Number(tokens[4]), props.Pc);
  assert.equal(Number(tokens[5]), props.acentricFactor);
  assert.equal(Number(tokens[6]), props.Tb);
});

test("SMILES to Aspen Deck: handles aromatic molecules (Benzene)", () => {
  const deck = exportSmilesToAspenDeck("c1ccccc1", "BENZENE");
  assert.match(deck, /\bBENZENE\s+C6H6\b/);
  assert.match(deck, /\bPROP-DATA\b/);
  assert.match(deck, /\bPVAL\s+BENZENE\b/);
});

test("SMILES to Cantera YAML: generates species entry with elemental composition and continuous NASA7 polynomials", () => {
  const yaml = exportSmilesToCanteraYaml("CCO", "Ethanol");

  assert.match(yaml, /^species:/m);
  assert.match(yaml, /- name: Ethanol/);
  assert.match(yaml, /composition: \{C: 2, H: 6, O: 1\}/);
  assert.match(yaml, /model: NASA7/);
  assert.match(yaml, /temperature-ranges: \[200\.0, 1000\.0, 3500\.0\]/);

  // Extract both 7-coefficient NASA7 arrays
  const dataMatches = Array.from(yaml.matchAll(/^\s*- \[([^\]]+)\]\s*$/gm));
  assert.equal(dataMatches.length, 2, "Expected low-T and high-T NASA7 coefficient arrays");

  const lowCoeffs = dataMatches[0]![1]!.split(",").map((s) => Number(s.trim()));
  const highCoeffs = dataMatches[1]![1]!.split(",").map((s) => Number(s.trim()));
  assert.equal(lowCoeffs.length, 7);
  assert.equal(highCoeffs.length, 7);
  assert.ok(lowCoeffs.every((v) => Number.isFinite(v)));
  assert.ok(highCoeffs.every((v) => Number.isFinite(v)));

  // Verify NASA7 thermodynamics at 298.15 K and continuity at Tmid = 1000.0 K
  const R = 8.31446261815324;
  const evalNasa7 = (c: number[], T: number) => {
    const cpOverR = c[0]! + c[1]! * T + c[2]! * T ** 2 + c[3]! * T ** 3 + c[4]! * T ** 4;
    const hOverRT =
      c[0]! + (c[1]! / 2) * T + (c[2]! / 3) * T ** 2 + (c[3]! / 4) * T ** 3 + (c[4]! / 5) * T ** 4 + c[5]! / T;
    const sOverR =
      c[0]! * Math.log(T) + c[1]! * T + (c[2]! / 2) * T ** 2 + (c[3]! / 3) * T ** 3 + (c[4]! / 4) * T ** 4 + c[6]!;
    return { cp: cpOverR * R, h: hOverRT * R * T, s: sOverR * R };
  };

  const props = estimateThermophysicalProperties(parseSmiles("CCO", "Ethanol"));
  const at298 = evalNasa7(lowCoeffs, 298.15);
  assert.ok(
    Math.abs(at298.cp - props.idealGasCp298K) < 0.05,
    `Expected Cp(298.15) ~ ${props.idealGasCp298K}, got ${at298.cp}`,
  );
  assert.ok(
    Math.abs(at298.h / 1000 - props.enthalpyOfFormation298K) < 0.05,
    `Expected H(298.15) ~ ${props.enthalpyOfFormation298K} kJ/mol, got ${at298.h / 1000}`,
  );
  assert.ok(at298.s > 0, "Expected positive absolute entropy at 298.15 K");

  // Verify continuity at Tmid = 1000 K
  const lowAt1000 = evalNasa7(lowCoeffs, 1000.0);
  const highAt1000 = evalNasa7(highCoeffs, 1000.0);
  assert.ok(Math.abs(lowAt1000.cp - highAt1000.cp) < 1e-2);
  assert.ok(Math.abs(lowAt1000.h - highAt1000.h) < 10.0);
  assert.ok(Math.abs(lowAt1000.s - highAt1000.s) < 1e-2);
});

test("SMILES to Cantera YAML: preserves formal charge and multi-heteroatom composition (Caffeine & Ammonium)", () => {
  const cafYaml = exportSmilesToCanteraYaml("Cn1cnc2c1c(=O)n(C)c(=O)n2C", "Caffeine");
  assert.match(cafYaml, /composition: \{C: 8, H: 10, N: 4, O: 2\}/);

  const nh4Yaml = exportSmilesToCanteraYaml("[NH4+]", "NH4_plus");
  assert.match(nh4Yaml, /composition: \{H: 4, N: 1\}/);
  assert.match(nh4Yaml, /charge: 1/);
});

test("SMILES exporters: reject empty SMILES inputs", () => {
  assert.throws(() => exportSmilesToAspenDeck("", "EMPTY"));
  assert.throws(() => exportSmilesToCanteraYaml("   ", "EMPTY"));
});
