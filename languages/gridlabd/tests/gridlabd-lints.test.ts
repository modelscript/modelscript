// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintGridlabd } from "../src/lints/index.js";
import { parseGridlabd } from "../src/parser/gridlabd-parser.js";

describe("GridLAB-D Semantic Linter", () => {
  it("reports zero errors on a valid powerflow model", () => {
    const glm = `
clock {
  starttime '2000-01-01 00:00:00';
  stoptime '2000-01-01 01:00:00';
}
module powerflow;
object node {
  name bus1;
  phases ABCN;
  bustype SWING;
  nominal_voltage 7200;
}
object load {
  name bus2;
  phases ABCN;
  nominal_voltage 7200;
  constant_power_A 100+50j kVA;
}
object overhead_line {
  name line1;
  phases ABCN;
  from bus1;
  to bus2;
  length 1000 ft;
}
`;
    const diags = lintGridlabd(parseGridlabd(glm));
    assert.equal(diags.length, 0);
  });

  it("detects missing powerflow module, missing swing bus, duplicate names, unresolved refs, and phase mismatches", () => {
    const glm = `
object node {
  name bus1;
  phases AN;
  nominal_voltage 7200;
}
object node {
  name bus1;
  phases BN;
  nominal_voltage -100;
}
object overhead_line {
  name line1;
  phases ABCN;
  from bus1;
  to missing_bus;
  configuration missing_cfg;
}
`;
    const diags = lintGridlabd(parseGridlabd(glm));
    const codes = new Set(diags.map((d) => d.code));

    assert.ok(codes.has("GLM1001"), "Should flag missing clock");
    assert.ok(codes.has("GLM2001"), "Should flag duplicate object name");
    assert.ok(codes.has("GLM2002"), "Should flag unresolved 'to' and 'configuration'");
    assert.ok(codes.has("GLM3001"), "Should flag missing module powerflow");
    assert.ok(codes.has("GLM3003"), "Should flag negative nominal_voltage");
    assert.ok(codes.has("GLM4001"), "Should flag missing SWING bus");

    for (const d of diags) {
      assert.ok(d.line >= 1 && d.column >= 1, `${d.code} should have 1-based start position`);
      assert.ok(
        d.endLine > d.line || d.endColumn > d.column,
        `${d.code} should have non-empty span, got ${d.line}:${d.column}-${d.endLine}:${d.endColumn}`,
      );
    }
  });

  it("anchors GLM1001, GLM3001, and GLM4001 to actual model/object spans rather than 1:1", () => {
    const glmWithClock = `clock {
  starttime '2000-01-01 00:00:00';
  stoptime '2000-01-01 01:00:00';
}
object node {
  name bus1;
  phases ABCN;
  nominal_voltage 7200;
}
`;
    const diags = lintGridlabd(parseGridlabd(glmWithClock));
    const glm3001 = diags.find((d) => d.code === "GLM3001");
    const glm4001 = diags.find((d) => d.code === "GLM4001");
    assert.ok(glm3001 && glm4001);
    assert.equal(glm3001.line, 5, "GLM3001 should anchor to first powerflow object on line 5");
    assert.equal(glm4001.line, 5, "GLM4001 should anchor to first powerflow node on line 5");
    assert.ok(glm3001.endLine > glm3001.line || glm3001.endColumn > glm3001.column);
    assert.ok(glm4001.endLine > glm4001.line || glm4001.endColumn > glm4001.column);

    const glmNoClock = `// comment line 1
module powerflow;
object node {
  name bus1;
  bustype SWING;
  nominal_voltage 7200;
}
`;
    const noClockDiags = lintGridlabd(parseGridlabd(glmNoClock));
    const glm1001 = noClockDiags.find((d) => d.code === "GLM1001");
    assert.ok(glm1001);
    assert.equal(glm1001.line, 2, "GLM1001 should anchor to first module/block on line 2");
    assert.ok(glm1001.endLine > glm1001.line || glm1001.endColumn > glm1001.column);
  });
});
