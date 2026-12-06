// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerSpiceKernelsToDae } from "../src/dae/index.js";

const EARTH_PCK = `KPL/PCK
Earth Planetary Constants Kernel
\\begindata
BODY399_GM = ( 398600.435436 )
BODY399_RADII = ( 6378.1366 6378.1366 6356.7519 )
BODY399_J2 = ( 1.0826269e-3 )
\\begintext
`;

const BUS_FK = `KPL/FK
Spacecraft Frame Definition
\\begindata
FRAME_SC_BUS = -100001
FRAME_-100001_NAME = 'SC_BUS'
FRAME_-100001_CLASS = 3
FRAME_-100001_CENTER = -100
\\begintext
`;

describe("@modelscript/spice-kernels — DAE Lowering", () => {
  it("lowers Earth PCK constants and orbital dynamics into DAEBuilder", () => {
    const builder = new DAEBuilder();
    const res = lowerSpiceKernelsToDae(EARTH_PCK, builder);

    assert.equal(res.dae, builder);
    assert.ok(builder.getVarCount() > 0);
    assert.ok(res.parameterIndices.length >= 5);
    assert.ok(res.stateVarIndices.length >= 3);
    assert.ok(res.equationCount >= 9);

    assert.ok(res.variableMap.has("BODY399_GM"));
    assert.ok(res.variableMap.has("BODY399_RADII_1"));
    assert.ok(res.variableMap.has("BODY399_RADII_2"));
    assert.ok(res.variableMap.has("BODY399_RADII_3"));
    assert.ok(res.variableMap.has("BODY399_J2"));
    assert.ok(res.variableMap.has("body399_r"));
    assert.ok(res.variableMap.has("body399_mean_radius"));
  });

  it("lowers Frame Kernel definitions into a fresh DAEBuilder by default", () => {
    const res = lowerSpiceKernelsToDae(BUS_FK);

    assert.ok(res.dae.getVarCount() >= 6);
    assert.ok(res.equationCount >= 5);
    assert.ok(res.variableMap.has("FRAME_SC_BUS"));
    assert.ok(res.variableMap.has("FRAME_-100001_NAME"));
    assert.ok(res.variableMap.has("FRAME_-100001_CLASS"));
    assert.ok(res.variableMap.has("FRAME_-100001_CENTER"));
  });
});
