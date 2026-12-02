// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintPowerWorldAux } from "../src/lints/index.js";
import { parsePowerWorldAux } from "../src/parser/powerworld-parser.js";

describe("PowerWorld AUX Semantic Linter", () => {
  it("reports zero diagnostics on a valid case", () => {
    const aux = `
DATA (Bus, [BusNum, BusName, BusNomVolt, BusSlack])
{
  1 "Bus1" 138.0 YES
  2 "Bus2" 138.0 NO
}
DATA (Branch, [BusNumFrom, BusNumTo, LineCircuit, LineR, LineX, LineAMVA])
{
  1 2 "1" 0.01 0.05 150.0
}
`;
    const diags = lintPowerWorldAux(parsePowerWorldAux(aux));
    assert.equal(diags.length, 0);
  });

  it("flags duplicate buses, unresolved refs, bad ratings, gen limits, and missing slack", () => {
    const aux = `
DATA (Bus, [BusNum, BusName, BusNomVolt, BusSlack])
{
  1 "Bus1" 138.0 NO
  1 "Bus1Dup" -10.0 NO
}
DATA (Gen, [BusNum, GenID, GenStatus, GenMW, GenMWMax, GenMWMin])
{
  99 "1" Closed 50.0 20.0 30.0
}
DATA (Branch, [BusNumFrom, BusNumTo, LineCircuit, LineR, LineX, LineAMVA])
{
  1 88 "1" 0.0 0.0 0.0
}
`;
    const diags = lintPowerWorldAux(parsePowerWorldAux(aux));
    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("PW2001"));
    assert.ok(codes.has("PW2002"));
    assert.ok(codes.has("PW3001"));
    assert.ok(codes.has("PW3002"));
    assert.ok(codes.has("PW4001"));
    assert.ok(codes.has("PW4002"));

    for (const d of diags) {
      assert.ok(d.line >= 1 && d.column >= 1, `${d.code} should have 1-based start position`);
      assert.ok(
        d.endLine > d.line || d.endColumn > d.column,
        `${d.code} should have non-empty span, got ${d.line}:${d.column}-${d.endLine}:${d.endColumn}`,
      );
    }
  });

  it("anchors PW4001 to Bus section and PW1001 to non-empty span", () => {
    const aux = `// header comment
DATA (Area, [AreaNum, AreaName])
{
  1 "North"
}
DATA (Bus, [BusNum, BusName, BusNomVolt, BusSlack])
{
  1 "Bus1" 138.0 NO
}
`;
    const diags = lintPowerWorldAux(parsePowerWorldAux(aux));
    const pw4001 = diags.find((d) => d.code === "PW4001");
    assert.ok(pw4001, "Expected PW4001");
    assert.equal(pw4001.line, 6, "PW4001 should anchor to DATA (Bus, ...) section on line 6");
    assert.ok(pw4001.endLine > pw4001.line || pw4001.endColumn > pw4001.column);

    const emptyDiags = lintPowerWorldAux(parsePowerWorldAux(""));
    const pw1001 = emptyDiags.find((d) => d.code === "PW1001");
    assert.ok(pw1001, "Expected PW1001 on empty file");
    assert.equal(pw1001.line, 1);
    assert.equal(pw1001.column, 1);
    assert.ok(pw1001.endColumn > pw1001.column, "PW1001 must have non-empty endColumn > startColumn");
  });
});
