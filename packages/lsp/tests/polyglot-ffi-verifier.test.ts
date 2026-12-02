// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { WorkspacePolyglotFfiVerifier } from "../src/index.js";

describe("WorkspacePolyglotFfiVerifier", () => {
  test("catches cross-file Modelica -> C interval violation and 1-based index hazard", () => {
    const verifier = new WorkspacePolyglotFfiVerifier();

    const cSource = `
/*@ requires T >= 200.0 && T <= 1000.0; */
double c_fluid_props(double T, int idx) {
  return T * 0.5 + idx;
}
`;

    const moSource = `
function fluidProps
  input Real T(min = -50.0, max = 500.0);
  input Integer idx(min = 1, max = 10);
  output Real p;
  external "C" p = c_fluid_props(T, idx);
end fluidProps;
`;

    const diagnostics = verifier.verifyWorkspace([
      { uri: "file:///ws/fluid.c", source: cSource, language: "c" },
      { uri: "file:///ws/FluidProps.mo", source: moSource, language: "modelica" },
    ]);

    const cSummary = verifier.getRegistry().get("c_fluid_props");
    assert.ok(cSummary, "expected c_fluid_props summary to be registered");
    assert.equal(cSummary.language, "c");
    assert.equal(cSummary.indexBase, 0);

    assert.equal(diagnostics.length, 2);
    const intervalDiag = diagnostics.find((d) => d.ffiCode === "FFI_INTERVAL_VIOLATION");
    assert.ok(intervalDiag, "expected FFI_INTERVAL_VIOLATION diagnostic");
    assert.equal(intervalDiag.uri, "file:///ws/FluidProps.mo");
    assert.equal(intervalDiag.line, 6);
    assert.equal(intervalDiag.code, "MO_FFI_CONTRACT_VIOLATION");
    assert.equal(intervalDiag.severity, "error");
    assert.equal(intervalDiag.source, "polyglot-ffi");
    assert.match(intervalDiag.message, /c_fluid_props/);

    const indexDiag = diagnostics.find((d) => d.ffiCode === "FFI_INDEX_BASE_HAZARD");
    assert.ok(indexDiag, "expected FFI_INDEX_BASE_HAZARD warning");
    assert.equal(indexDiag.uri, "file:///ws/FluidProps.mo");
    assert.equal(indexDiag.severity, "warning");
    assert.equal(indexDiag.source, "polyglot-ffi");
  });

  test("passes valid cross-file Modelica -> C contract", () => {
    const verifier = new WorkspacePolyglotFfiVerifier();

    const cSource = `
/*@ requires T >= 200.0 && T <= 1000.0; */
double c_thermo(double T, double coeffs[4]) {
  return sqrt(T) + coeffs[0];
}
`;

    const moSource = `
function thermoEval
  input Real T(min = 250.0, max = 900.0);
  input Real coeffs[4];
  output Real h;
  external "C" h = c_thermo(T, coeffs);
end thermoEval;
`;

    const diagnostics = verifier.verifyWorkspace([
      { uri: "file:///ws/thermo.c", source: cSource, language: "c" },
      { uri: "file:///ws/ThermoEval.mo", source: moSource, language: "modelica" },
    ]);

    assert.deepEqual(diagnostics, []);
  });

  test("catches cross-file Modelica -> Fortran array size and interval violations", () => {
    const verifier = new WorkspacePolyglotFfiVerifier();

    const fortranSource = `
! requires x >= 0.0 .and. x <= 100.0
SUBROUTINE F_INTERP(tbl, x, y)
  REAL, DIMENSION(10), INTENT(IN) :: tbl
  REAL, INTENT(IN) :: x
  REAL, INTENT(OUT) :: y
  y = sqrt(x) + tbl(1)
END SUBROUTINE F_INTERP
`;

    const moSource = `
function interpTable
  input Real tbl[4];
  input Real x(min = -5.0, max = 50.0);
  output Real y;
  external "Fortran 77" f_interp(tbl, x, y);
end interpTable;
`;

    const diagnostics = verifier.verifyWorkspace([
      { uri: "file:///ws/interp.f90", source: fortranSource, language: "fortran" },
      { uri: "file:///ws/InterpTable.mo", source: moSource, language: "modelica" },
    ]);

    const fSummary = verifier.getRegistry().get("F_INTERP");
    assert.ok(fSummary, "expected F_INTERP Fortran summary to be registered");
    assert.equal(fSummary.language, "fortran");
    assert.equal(fSummary.indexBase, 1);

    assert.equal(diagnostics.length, 2);
    const arrDiag = diagnostics.find((d) => d.ffiCode === "FFI_ARRAY_SIZE_VIOLATION");
    assert.ok(arrDiag, "expected FFI_ARRAY_SIZE_VIOLATION diagnostic");
    assert.equal(arrDiag.uri, "file:///ws/InterpTable.mo");
    assert.equal(arrDiag.line, 6);
    assert.equal(arrDiag.severity, "error");
    assert.equal(arrDiag.source, "polyglot-ffi");

    const ivDiag = diagnostics.find((d) => d.ffiCode === "FFI_INTERVAL_VIOLATION");
    assert.ok(ivDiag, "expected FFI_INTERVAL_VIOLATION diagnostic");
    assert.equal(ivDiag.uri, "file:///ws/InterpTable.mo");
    assert.equal(ivDiag.severity, "error");
    assert.equal(ivDiag.source, "polyglot-ffi");
  });

  test("passes valid cross-file Modelica -> Fortran contract including 1-based indexing", () => {
    const verifier = new WorkspacePolyglotFfiVerifier();

    const fortranSource = `
! requires x >= 0.0 .and. x <= 100.0
subroutine f_lookup(tbl, idx, x, y)
  double precision, intent(in) :: tbl(10)
  integer, intent(in) :: idx
  double precision, intent(in) :: x
  double precision, intent(out) :: y
  y = sqrt(x) + tbl(idx)
end subroutine f_lookup
`;

    const moSource = `
function lookupTable
  input Real tbl[10];
  input Integer idx(min = 1, max = 10);
  input Real x(min = 1.0, max = 80.0);
  output Real y;
  external "Fortran" f_lookup(tbl, idx, x, y);
end lookupTable;
`;

    const diagnostics = verifier.verifyWorkspace([
      { uri: "file:///ws/lookup.f90", source: fortranSource, language: "fortran" },
      { uri: "file:///ws/LookupTable.mo", source: moSource, language: "modelica" },
    ]);

    assert.deepEqual(diagnostics, []);
  });

  test("supports URI-keyed workspace maps and ignores non-external Modelica files", () => {
    const verifier = new WorkspacePolyglotFfiVerifier();

    const workspaceMap = new Map<string, string>([
      [
        "file:///ws/math_kernel.c",
        `
double c_sqrt_kernel(double x) {
  return sqrt(x);
}
`,
      ],
      [
        "file:///ws/PureModel.mo",
        `
model PureModel
  Real x(min = -5.0, max = 5.0);
  Real y;
equation
  y = sqrt(x);
end PureModel;
`,
      ],
      [
        "file:///ws/ExtWrapper.mo",
        `
function extSqrt
  input Real x(min = -2.0, max = 10.0);
  output Real y;
  external "C" y = c_sqrt_kernel(x);
end extSqrt;
`,
      ],
    ]);

    const diagnostics = verifier.verifyWorkspace(workspaceMap);

    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.uri, "file:///ws/ExtWrapper.mo");
    assert.equal(diagnostics[0]?.code, "MO_FFI_CONTRACT_VIOLATION");
    assert.equal(diagnostics[0]?.ffiCode, "FFI_INTERVAL_VIOLATION");
    assert.equal(diagnostics[0]?.source, "polyglot-ffi");
  });
});
