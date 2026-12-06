// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerStrudlToDae, parseStrudl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/strudl — Direct DAE Arena Lowering", () => {
  it("lowers 01-portal-frame/portal.strudl into DAEBuilder with E, joint coordinates, member counts, and equations", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-portal-frame", "portal.strudl"), "utf-8");
    const program = parseStrudl(source, "portal.strudl");
    const builder = new DAEBuilder();
    const res = lowerStrudlToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() > 0, "Expected non-zero DAE variable count");
    assert.ok(res.equationCount >= 14, `Expected >= 14 structural DAE equations, got ${res.equationCount}`);
    assert.equal(res.stateVarIndices.length, 4, "Expected 4 free DOF state variables (2 free joints x 2 axes)");
    assert.ok(res.parameterIndices.length >= 20, "Expected material, count, coordinate, and load parameters");

    for (const key of [
      "E",
      "jointCount",
      "memberCount",
      "supportCount",
      "joint_1_x",
      "joint_2_y",
      "joint_3_x",
      "member_1_L",
      "member_2_k",
      "u_2_x",
    ]) {
      assert.ok(res.variableMap.has(key), `Expected variableMap to contain '${key}'`);
    }
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-warren-truss/truss.gti", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-warren-truss", "truss.gti"), "utf-8");
    const res = lowerStrudlToDae(source);

    assert.ok(res.dae.getVarCount() >= 20);
    assert.equal(res.stateVarIndices.length, 2, "Expected 2 free DOF state variables for apex joint 2");
    assert.ok(res.equationCount >= 12);
    assert.ok(res.variableMap.has("E"));
    assert.ok(res.variableMap.has("jointCount"));
    assert.ok(res.variableMap.has("memberCount"));
    assert.ok(res.variableMap.has("member_1_L"));
  });
});
