// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const VIEWER_PATH = path.resolve(import.meta.dirname, "../src/components/artifacts/CadStepViewer.tsx");

describe("CadStepViewer eliminates regex STEP B-Rep fallback", () => {
  const source = fs.readFileSync(VIEWER_PATH, "utf-8");

  it("does not contain tessellateStepBRepClient or client-side B-Rep regex variables", () => {
    assert.equal(source.includes("tessellateStepBRepClient"), false);
    for (const regexVar of [
      "cpRegex",
      "dirRegex",
      "axRegex",
      "circRegex",
      "bsRegex",
      "vpRegex",
      "ecRegex",
      "oeRegex",
    ]) {
      assert.equal(source.includes(regexVar), false, `Unexpected legacy regex helper ${regexVar}`);
    }
  });

  it("does not contain STEP entity regexes for CARTESIAN_POINT, AXIS2_PLACEMENT_3D, EDGE_CURVE, or ORIENTED_EDGE", () => {
    assert.equal(source.includes("EDGE_CURVE"), false);
    assert.equal(source.includes("ORIENTED_EDGE"), false);
    for (const entity of ["CARTESIAN_POINT", "AXIS2_PLACEMENT_3D", "EDGE_CURVE", "ORIENTED_EDGE"]) {
      const entityRegexLiteral = new RegExp(`/[^\\n]*${entity}[^\\n]*/[gimsuy]*`);
      assert.equal(entityRegexLiteral.test(source), false, `Unexpected STEP entity regex literal matching ${entity}`);
    }
  });

  it("uses @modelscript/step tessellateStepWithOcct, StudioSsaoPass, and CadMeasureOverlay", () => {
    assert.ok(source.includes("tessellateStepWithOcct"), "Expected tessellateStepWithOcct reference");
    assert.ok(source.includes("@modelscript/step"), "Expected @modelscript/step import");
    assert.ok(source.includes("StudioSsaoPass"), "Expected StudioSsaoPass reference");
    assert.ok(source.includes("CadMeasureOverlay"), "Expected CadMeasureOverlay reference");
  });
});
