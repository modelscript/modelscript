// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintJedec } from "../src/lints/index.js";
import { computeJedecFuseChecksum, formatHex16 } from "../src/parser/checksum.js";
import { parseJedec } from "../src/parser/jedec-parser.js";
import {
  encodeProductTermRow,
  evaluateOutputEquation,
  extractJedecEquations,
} from "../src/solver/boolean-extractor.js";
import { decodeGal16V8Mode, getJedecDeviceProfile, PAL16L8_PROFILE } from "../src/solver/device-profiles.js";
import { simulateJedecVectors } from "../src/solver/simulator.js";

function make20PinVector(inputs: Record<number, "0" | "1">, outputs: Record<number, "H" | "L" | "Z">): string {
  const chars = new Array<string>(20).fill("X");
  chars[9] = "N"; // Pin 10 = GND
  chars[19] = "N"; // Pin 20 = VCC
  for (const [pinStr, val] of Object.entries(inputs)) {
    chars[Number(pinStr) - 1] = val;
  }
  for (const [pinStr, val] of Object.entries(outputs)) {
    chars[Number(pinStr) - 1] = val;
  }
  return chars.join("");
}

describe("@modelscript/jedec — Verification Benchmarks (Checksum Parity, PAL16L8 XOR & 2-to-1 MUX)", () => {
  it("achieves exact JESD3 16-bit fuse checksum parity (relErr === 0)", () => {
    // Independent reference implementation of JESD3 §3.3 LSB-first 8-bit byte sum mod 0x10000
    const fuses = new Uint8Array(2048);
    for (let i = 0; i < fuses.length; i++) {
      fuses[i] = (i * 7 + 3) % 5 === 0 ? 1 : 0;
    }

    let refSum = 0;
    for (let byteIdx = 0; byteIdx < fuses.length / 8; byteIdx++) {
      let b = 0;
      for (let bit = 0; bit < 8; bit++) {
        b |= (fuses[byteIdx * 8 + bit] ?? 0) << bit;
      }
      refSum = (refSum + b) & 0xffff;
    }

    const actual = computeJedecFuseChecksum(fuses);
    const relErr = refSum === 0 ? Math.abs(actual - refSum) : Math.abs(actual - refSum) / refSum;
    assert.equal(actual, refSum);
    assert.equal(relErr, 0);
  });

  it("extracts PAL16L8 2-input XOR fuse map and passes all 4 V test vectors (passRate === 1, rmse === 0)", () => {
    const oe = encodeProductTermRow(PAL16L8_PROFILE, "ALWAYS_TRUE");
    // Active-low PAL16L8: O19 = !((!I1 & !I2) | (I1 & I2)) === I1 ^ I2
    const pt1 = encodeProductTermRow(PAL16L8_PROFILE, [
      { pin: 1, negated: true },
      { pin: 2, negated: true },
    ]);
    const pt2 = encodeProductTermRow(PAL16L8_PROFILE, [
      { pin: 1, negated: false },
      { pin: 2, negated: false },
    ]);

    const vectors = [
      make20PinVector({ 1: "0", 2: "0" }, { 19: "L" }),
      make20PinVector({ 1: "0", 2: "1" }, { 19: "H" }),
      make20PinVector({ 1: "1", 2: "0" }, { 19: "H" }),
      make20PinVector({ 1: "1", 2: "1" }, { 19: "L" }),
    ];

    const body = [
      "PAL16L8 2-Input XOR Benchmark*",
      "QP20*",
      "QF2048*",
      "QV4*",
      "F0*",
      "G0*",
      "N DEVICE PAL16L8*",
      `L0000 ${oe}*`,
      `L0032 ${pt1}*`,
      `L0064 ${pt2}*`,
      ...vectors.map((v, idx) => `V000${idx + 1} ${v}*`),
    ].join("\n");

    const pre = parseJedec(body);
    const full = `${body}\nC${formatHex16(pre.computedFuseChecksum)}*\n`;
    const doc = parseJedec(full, "pal16l8_xor.jed");

    assert.equal(lintJedec(doc).length, 0, "Valid XOR JEDEC file should produce zero diagnostics");

    const extraction = extractJedecEquations(doc);
    const o19 = extraction.equations.find((e) => e.pin === 19);
    assert.ok(o19, "Expected O19 equation");
    assert.equal(o19.activeLow, true);
    assert.equal(o19.activeTerms.length, 2);
    assert.equal(extraction.utilization.totalFuses, 2048);
    assert.ok(extraction.utilization.usedProductTerms >= 3);

    const sim = simulateJedecVectors(doc);
    assert.equal(sim.totalVectors, 4);
    assert.equal(sim.passedVectors, 4);
    assert.equal(sim.failedVectors, 0);
    assert.equal(sim.passRate, 1.0);
    assert.equal(sim.rmse, 0.0);
  });

  it("extracts PAL16L8 2-to-1 MUX fuse map and passes all 8 V test vectors (passRate === 1, rmse === 0)", () => {
    const oe = encodeProductTermRow(PAL16L8_PROFILE, "ALWAYS_TRUE");
    // 2-to-1 MUX: O19 = (!I3 & I1) | (I3 & I2)
    // Active-low PAL16L8: !O19 = (!I3 & !I1) | (I3 & !I2)
    const pt1 = encodeProductTermRow(PAL16L8_PROFILE, [
      { pin: 3, negated: true },
      { pin: 1, negated: true },
    ]);
    const pt2 = encodeProductTermRow(PAL16L8_PROFILE, [
      { pin: 3, negated: false },
      { pin: 2, negated: true },
    ]);

    const vectors: string[] = [];
    for (let s = 0; s <= 1; s++) {
      for (let a = 0; a <= 1; a++) {
        for (let b = 0; b <= 1; b++) {
          const y = s === 0 ? a : b;
          vectors.push(
            make20PinVector({ 1: a ? "1" : "0", 2: b ? "1" : "0", 3: s ? "1" : "0" }, { 19: y ? "H" : "L" }),
          );
        }
      }
    }

    const body = [
      "PAL16L8 2-to-1 MUX Benchmark*",
      "QP20*",
      "QF2048*",
      "QV8*",
      "F0*",
      "G0*",
      "N DEVICE PAL16L8*",
      `L0000 ${oe}*`,
      `L0032 ${pt1}*`,
      `L0064 ${pt2}*`,
      ...vectors.map((v, idx) => `V000${idx + 1} ${v}*`),
    ].join("\n");

    const pre = parseJedec(body);
    const full = `${body}\nC${formatHex16(pre.computedFuseChecksum)}*\n`;
    const doc = parseJedec(full, "pal16l8_mux.jed");

    assert.equal(lintJedec(doc).length, 0);

    const extraction = extractJedecEquations(doc);
    const o19 = extraction.equations.find((e) => e.pin === 19);
    assert.ok(o19);
    assert.equal(o19.activeTerms.length, 2);

    const sim = simulateJedecVectors(doc);
    assert.equal(sim.totalVectors, 8);
    assert.equal(sim.passedVectors, 8);
    assert.equal(sim.failedVectors, 0);
    assert.equal(sim.passRate, 1.0);
    assert.equal(sim.rmse, 0.0);
  });

  it("decodes GAL16V8 Simple Mode (SYN=1, AC0=0) so row 0 is an active SOP term and AC1=1 pins are inputs", () => {
    // Simple Mode: SYN=1 (2192), AC0=0 (2193), AC1[5]=1 (2125 -> pin 14 as input), PTD=1 (2128..2191)
    // Pin 19 (OLMC 0, L0000): active-low when pin 1=1 & pin 2=1 & pin 3=0 (row 0 must be SOP, not OE!)
    // Pin 16 (OLMC 3, L0768): active-low when pin 1=1 & pin 14=0 (pin 14 is pair 9 in Simple Mode!)
    // Pin 15 (OLMC 4, L1024): active-low when pin 1=1 & pin 14=1
    const baseDoc = parseJedec(
      [
        "GAL16V8 Simple Mode Decoder*",
        "QP20*",
        "QF2194*",
        "F0*",
        "G0*",
        "N DEVICE GAL16V8*",
        "L2125 1*",
        `L2128 ${"1".repeat(64)}*`,
        "L2192 10*",
      ].join("\n"),
    );
    const simpleProfile = getJedecDeviceProfile(baseDoc);
    assert.equal(decodeGal16V8Mode(baseDoc), "simple");
    assert.equal(simpleProfile.operatingMode, "simple");
    assert.ok(simpleProfile.macrocells.every((mc) => !mc.hasOeRow));
    assert.equal(simpleProfile.macrocells[5]?.outputDisabled, true);
    assert.ok(simpleProfile.dedicatedInputPins.includes(14));

    const ptPin19 = encodeProductTermRow(simpleProfile, [
      { pin: 1, negated: false },
      { pin: 2, negated: false },
      { pin: 3, negated: true },
    ]);
    const ptPin16 = encodeProductTermRow(simpleProfile, [
      { pin: 1, negated: false },
      { pin: 14, negated: true },
    ]);
    const ptPin15 = encodeProductTermRow(simpleProfile, [
      { pin: 1, negated: false },
      { pin: 14, negated: false },
    ]);

    const vectors = [
      // pin 1=1, pin 2=1, pin 3=0, pin 14=0 => O19=L, O16=L, O15=H
      make20PinVector({ 1: "1", 2: "1", 3: "0", 14: "0" }, { 19: "L", 16: "L", 15: "H" }),
      // pin 1=1, pin 2=1, pin 3=0, pin 14=1 => O19=L, O16=H, O15=L
      make20PinVector({ 1: "1", 2: "1", 3: "0", 14: "1" }, { 19: "L", 16: "H", 15: "L" }),
      // pin 1=0, pin 2=1, pin 3=0, pin 14=0 => O19=H, O16=H, O15=H
      make20PinVector({ 1: "0", 2: "1", 3: "0", 14: "0" }, { 19: "H", 16: "H", 15: "H" }),
    ];

    const body = [
      "GAL16V8 Simple Mode Decoder*",
      "QP20*",
      "QF2194*",
      "QV3*",
      "F0*",
      "G0*",
      "N DEVICE GAL16V8*",
      `L0000 ${ptPin19}*`,
      `L0768 ${ptPin16}*`,
      `L1024 ${ptPin15}*`,
      "L2125 1*",
      `L2128 ${"1".repeat(64)}*`,
      "L2192 10*",
      ...vectors.map((v, idx) => `V000${idx + 1} ${v}*`),
    ].join("\n");

    const pre = parseJedec(body);
    const doc = parseJedec(`${body}\nC${formatHex16(pre.computedFuseChecksum)}*\n`, "gal16v8_simple.jed");
    assert.equal(lintJedec(doc).length, 0);

    const extraction = extractJedecEquations(doc);
    assert.equal(extraction.equations.length, 8);
    assert.equal(extraction.utilization.usedProductTerms, 3);
    assert.equal(extraction.utilization.activeOutputs, 3);

    const o19 = extraction.equations.find((e) => e.pin === 19);
    const o16 = extraction.equations.find((e) => e.pin === 16);
    const o14 = extraction.equations.find((e) => e.pin === 14);
    assert.ok(o19 && o16 && o14);
    assert.equal(o19.oeTerm, undefined);
    assert.equal(o19.activeTerms.length, 1);
    assert.equal(o19.activeTerms[0]?.rowIndex, 0);
    assert.equal(o16.activeTerms.length, 1);
    assert.equal(o14.outputDisabled, true);
    assert.equal(evaluateOutputEquation(o14, new Map()), "Z");

    const sim = simulateJedecVectors(doc);
    assert.equal(sim.totalVectors, 3);
    assert.equal(sim.passedVectors, 3);
    assert.equal(sim.passRate, 1.0);
    assert.equal(sim.rmse, 0.0);
  });

  it("preserves GAL16V8 Complex Mode (SYN=1, AC0=1) and Registered Mode (SYN=0, AC0=1) OLMC rules", () => {
    // Complex Mode: SYN=1, AC0=1 => row 0 is OE, rows 1..7 are SOP
    const complexPre = parseJedec(
      ["GAL16V8 Complex*", "QP20*", "QF2194*", "F0*", "L2120 11111111*", `L2128 ${"1".repeat(64)}*`, "L2192 11*"].join(
        "\n",
      ),
    );
    const complexProfile = getJedecDeviceProfile(complexPre);
    assert.equal(decodeGal16V8Mode(complexPre), "complex");
    assert.ok(complexProfile.macrocells.every((mc) => mc.hasOeRow));

    const oeRow = encodeProductTermRow(complexProfile, [{ pin: 1, negated: false }]);
    const ptRow = encodeProductTermRow(complexProfile, [{ pin: 2, negated: false }]);
    const complexDoc = parseJedec(
      [
        "GAL16V8 Complex*",
        "QP20*",
        "QF2194*",
        "F0*",
        `L0000 ${oeRow}*`,
        `L0032 ${ptRow}*`,
        "L2120 11111111*",
        `L2128 ${"1".repeat(64)}*`,
        "L2192 11*",
      ].join("\n"),
    );
    const complexEq = extractJedecEquations(complexDoc).equations.find((e) => e.pin === 19);
    assert.ok(complexEq);
    assert.ok(complexEq.oeTerm && !complexEq.oeTerm.alwaysFalse);
    assert.equal(complexEq.activeTerms.length, 1);
    assert.equal(
      evaluateOutputEquation(
        complexEq,
        new Map([
          [1, false],
          [2, true],
        ]),
      ),
      "Z",
    );
    assert.equal(
      evaluateOutputEquation(
        complexEq,
        new Map([
          [1, true],
          [2, true],
        ]),
      ),
      "L",
    );
    assert.equal(
      evaluateOutputEquation(
        complexEq,
        new Map([
          [1, true],
          [2, false],
        ]),
      ),
      "H",
    );

    // Registered Mode: SYN=0, AC0=1 => AC1=0 uses 8 SOP rows (hasOeRow=false), AC1=1 uses OE + 7 SOP
    const regDoc = parseJedec(
      ["GAL16V8 Registered*", "QP20*", "QF2194*", "F0*", "L2120 01010101*", "L2192 01*"].join("\n"),
    );
    const regProfile = getJedecDeviceProfile(regDoc);
    assert.equal(decodeGal16V8Mode(regDoc), "registered");
    assert.equal(regProfile.operatingMode, "registered");
    assert.equal(regProfile.macrocells[0]?.hasOeRow, false);
    assert.equal(regProfile.macrocells[1]?.hasOeRow, true);
  });
});
