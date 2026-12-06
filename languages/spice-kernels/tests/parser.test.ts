// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSpiceKernels } from "../src/parser/index.js";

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

describe("@modelscript/spice-kernels — Cleanroom Parser", () => {
  it("parses Earth PCK kernel constants and vector values", () => {
    const program = parseSpiceKernels(EARTH_PCK, "earth.tpc");
    assert.equal(program.header, "KPL/PCK");
    assert.equal(program.kernelKind, "PCK");
    assert.equal(program.title, "Earth Planetary Constants Kernel");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.dataBlocks.length, 1);
    assert.equal(program.dataBlocks[0]?.closed, true);

    const gm = program.variables.get("BODY399_GM");
    assert.ok(gm);
    assert.equal(gm.dataType, "number");
    assert.equal(gm.values[0]?.value, 398600.435436);

    const radii = program.variables.get("BODY399_RADII");
    assert.ok(radii);
    assert.equal(radii.isVector, true);
    assert.equal(radii.values.length, 3);
    assert.equal(radii.values[2]?.value, 6356.7519);

    const j2 = program.variables.get("BODY399_J2");
    assert.ok(j2);
    assert.ok(Math.abs(Number(j2.values[0]?.value) - 1.0826269e-3) < 1e-12);
  });

  it("parses Spacecraft Frame Kernel scalar integers and single-quoted strings", () => {
    const program = parseSpiceKernels(BUS_FK, "bus.tf");
    assert.equal(program.header, "KPL/FK");
    assert.equal(program.kernelKind, "FK");
    assert.equal(program.parseDiagnostics.length, 0);

    assert.equal(program.variables.get("FRAME_SC_BUS")?.values[0]?.value, -100001);
    assert.equal(program.variables.get("FRAME_-100001_NAME")?.values[0]?.value, "SC_BUS");
    assert.equal(program.variables.get("FRAME_-100001_CLASS")?.values[0]?.value, 3);
    assert.equal(program.variables.get("FRAME_-100001_CENTER")?.values[0]?.value, -100);
  });

  it("supports += appends, Fortran D exponents, slash keys, and @ epochs", () => {
    const lsk = `KPL/LSK
Leapseconds Kernel
\\begindata
DELTET/DELTA_T_A = 32.184D0
DELTET/DELTA_AT = ( 10, @1972-JAN-1 )
DELTET/DELTA_AT += ( 11, @1972-JUL-1 )
\\begintext
`;
    const program = parseSpiceKernels(lsk, "naif.tls");
    assert.equal(program.kernelKind, "LSK");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.variables.get("DELTET/DELTA_T_A")?.values[0]?.value, 32.184);

    const deltaAt = program.variables.get("DELTET/DELTA_AT");
    assert.ok(deltaAt);
    assert.equal(deltaAt.values.length, 4);
    assert.equal(deltaAt.values[1]?.kind, "epoch");
    assert.equal(deltaAt.values[1]?.value, "1972-JAN-1");
    assert.equal(deltaAt.values[3]?.value, "1972-JUL-1");
  });
});
