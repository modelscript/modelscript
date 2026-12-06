// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SpiceKernelsErrorCode } from "../src/errors.js";
import { lintSpiceKernels } from "../src/lints/index.js";

const VALID_PCK = `KPL/PCK
Earth Planetary Constants Kernel
\\begindata
BODY399_GM = ( 398600.435436 )
BODY399_RADII = ( 6378.1366 6378.1366 6356.7519 )
BODY399_J2 = ( 1.0826269e-3 )
\\begintext
`;

const VALID_FK = `KPL/FK
Spacecraft Frame Definition
\\begindata
FRAME_SC_BUS = -100001
FRAME_-100001_NAME = 'SC_BUS'
FRAME_-100001_CLASS = 3
FRAME_-100001_CENTER = -100
\\begintext
`;

describe("@modelscript/spice-kernels — Linter", () => {
  it("reports zero diagnostics on valid PCK and FK examples", () => {
    assert.equal(lintSpiceKernels(VALID_PCK).length, 0);
    assert.equal(lintSpiceKernels(VALID_FK).length, 0);
  });

  it("flags syntax, duplicate assignment, invalid domain values, and missing header warnings", () => {
    const badKernel = `No KPL header here
\\begindata
BODY399_GM = -10.0
BODY399_GM = 398600.4
BODY399_RADII = ( 6378.1 6378.1 )
FRAME_-100001_CLASS = 99
THIS_SPICE_VARIABLE_NAME_EXCEEDS_32_CHARACTERS = 1
UNCLOSED_VEC = ( 1 2
`;
    const diags = lintSpiceKernels(badKernel);
    const codes = new Set(diags.map((d) => d.code));

    assert.ok(codes.has(SpiceKernelsErrorCode.MISSING_KPL_HEADER.id));
    assert.ok(codes.has(SpiceKernelsErrorCode.UNCLOSED_BEGINDATA.id));
    assert.ok(codes.has(SpiceKernelsErrorCode.DUPLICATE_ASSIGNMENT.id));
    assert.ok(codes.has(SpiceKernelsErrorCode.INVALID_KERNEL_VALUE.id));
    assert.ok(codes.has(SpiceKernelsErrorCode.LONG_VARIABLE_NAME.id));
    assert.ok(codes.has(SpiceKernelsErrorCode.UNCLOSED_VECTOR.id));
  });

  it("flags undefined $PATH_SYMBOL references in meta-kernels", () => {
    const mk = `KPL/MK
Test Meta-Kernel
\\begindata
PATH_VALUES = ( '/data/spice' )
PATH_SYMBOLS = ( 'KERNELS' )
KERNELS_TO_LOAD = ( '$UNKNOWN_DIR/naif0012.tls' )
\\begintext
`;
    const diags = lintSpiceKernels(mk);
    assert.ok(diags.some((d) => d.code === SpiceKernelsErrorCode.UNDEFINED_SYMBOL.id));
  });
});
