// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { lintTouchstone, parseTouchstone } from "../src/index.js";
import { TOUCHSTONE_4PORT_DIFFERENTIAL_BENCHMARK } from "./touchstone-benchmark-runner.js";

test("Touchstone Linter: clean differential benchmark reports 0 errors", () => {
  const ts = parseTouchstone(TOUCHSTONE_4PORT_DIFFERENTIAL_BENCHMARK, "benchmark.s4p");
  const diags = lintTouchstone(ts);

  const errors = diags.filter((d) => d.severity === "error");
  assert.equal(errors.length, 0);
});

test("Touchstone Linter: flags non-passive active amplifier", () => {
  const amp = `# GHz S MA R 50
1.0 0.1 0.0  4.5 180.0  0.01 0.0  0.15 0.0
`;
  const ts = parseTouchstone(amp, "amp.s2p");
  const diags = lintTouchstone(ts);

  const passivityDiag = diags.find(
    (d) => d.message.toLowerCase().includes("passiv") || d.code.toString().includes("8"),
  );
  assert.ok(passivityDiag !== undefined, "Linter must warn on passivity violation ||S|| > 1");
  assert.ok(passivityDiag.range.endCol > passivityDiag.range.startCol);
});

test("Touchstone Linter: missing option line (M8306) and empty points (M8311) emit non-empty anchored ranges", () => {
  const noOptionDeck = parseTouchstone("! comment\n1.0 0.5 0.0 0.1 0.0 0.1 0.0 0.5 0.0\n", "noopt.s2p");
  const noOptionDiags = lintTouchstone(noOptionDeck);
  const m8306 = noOptionDiags.find((d) => d.code === 8306);
  assert.ok(m8306 !== undefined, "Expected M8306 for missing option line");
  assert.equal(m8306.range.startLine, 2);
  assert.ok(m8306.range.endCol > m8306.range.startCol);

  const noPointsDeck = parseTouchstone("! header\n# GHZ S MA R 50\n", "empty.s2p");
  const noPointsDiags = lintTouchstone(noPointsDeck);
  const m8311 = noPointsDiags.find((d) => d.code === 8311);
  assert.ok(m8311 !== undefined, "Expected M8311 for empty frequency points");
  assert.equal(m8311.range.startLine, 2);
  assert.ok(m8311.range.endCol > m8311.range.startCol);
});
