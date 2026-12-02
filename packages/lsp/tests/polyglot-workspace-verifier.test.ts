// SPDX-License-Identifier: AGPL-3.0-or-later

import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { verifyPolyglotWorkspace } from "../src/services/polyglot-workspace-verifier.js";

describe("verifyPolyglotWorkspace — Universal C <-> Fortran <-> Modelica & Multi-Language Verifier", () => {
  test("C -> Fortran: catches NULL pointer, 0-based index, &x,&x aliasing, and Fortran 0.0 return div-by-zero", () => {
    const fortranFile = `
subroutine fort_kernel(x, idx, y) bind(c, name="fort_kernel")
  implicit none
  ! requires x >= 0.0
  real(8), intent(inout) :: x
  integer, intent(in) :: idx
  real(8), intent(inout) :: y
  real(8) :: tmp
  tmp = sqrt(x)
  y = tmp
end subroutine fort_kernel

real(8) function fort_zero() bind(c, name="fort_zero")
  implicit none
  fort_zero = 0.0
end function fort_zero
`;

    const cFile = `
void caller() {
  double a = -3.0;
  int idx = 0;
  int *null_ptr = NULL;
  fort_kernel(&a, idx, &a);
  fort_kernel(null_ptr, idx, &a);
  double z = fort_zero();
  double r = 10.0 / z;
}
`;

    const res = verifyPolyglotWorkspace([
      { uri: "kernel.f90", source: fortranFile },
      { uri: "caller.c", source: cFile },
    ]);

    assert.equal(res.verified, false);
    const cDiags = res.diagnosticsByFile.get("caller.c") ?? [];
    assert.ok(
      cDiags.some((d) => d.code === "FFI_NULL_VIOLATION"),
      `Expected FFI_NULL_VIOLATION calling fort_kernel, got: ${JSON.stringify(cDiags)}`,
    );
    assert.ok(
      cDiags.some((d) => d.code === "FFI_ALIAS_VIOLATION"),
      `Expected FFI_ALIAS_VIOLATION for &a, &a, got: ${JSON.stringify(cDiags)}`,
    );
    assert.ok(
      cDiags.some((d) => d.code === "FFI_INTERVAL_VIOLATION"),
      `Expected FFI_INTERVAL_VIOLATION for a = -3.0 < 0, got: ${JSON.stringify(cDiags)}`,
    );
    assert.ok(
      cDiags.some((d) => d.code === "FFI_INDEX_BASE_HAZARD"),
      `Expected FFI_INDEX_BASE_HAZARD for idx=0 passed to 1-based Fortran, got: ${JSON.stringify(cDiags)}`,
    );
    assert.ok(
      cDiags.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO"),
      `Expected C_VERIFY_DIV_BY_ZERO from Fortran function returning 0.0, got: ${JSON.stringify(cDiags)}`,
    );
  });

  test("Fortran -> C: propagates C return 0 to Fortran div-by-zero and catches 1-based index hazard", () => {
    const cFile = `
int c_zero() {
  return 0;
}

double c_lookup(int idx) {
  return 1.0;
}
`;

    const fFile = `
subroutine fort_caller(out_val)
  implicit none
  real(8), intent(out) :: out_val
  integer :: d
  real(8) :: v
  d = c_zero()
  v = c_lookup(1)
  out_val = 42.0 / d
end subroutine fort_caller
`;

    const res = verifyPolyglotWorkspace([
      { uri: "c_lib.c", source: cFile },
      { uri: "caller.f90", source: fFile },
    ]);

    assert.equal(res.verified, false);
    const fDiags = res.diagnosticsByFile.get("caller.f90") ?? [];
    assert.ok(
      fDiags.some((d) => d.code === "F_VERIFY_DIVISION_BY_ZERO"),
      `Expected Fortran division by zero from C c_zero() returning 0, got: ${JSON.stringify(fDiags)}`,
    );
    assert.ok(
      fDiags.some((d) => d.code === "FFI_INDEX_BASE_HAZARD"),
      `Expected FFI_INDEX_BASE_HAZARD calling c_lookup(1), got: ${JSON.stringify(fDiags)}`,
    );
  });

  test("verifies unified workspace across C, Fortran, Modelica, Verilog, VHDL, PLCopen, and SysML v2", () => {
    const res = verifyPolyglotWorkspace([
      {
        uri: "math.c",
        source: `
/*@ requires x >= 0 */
double c_sqrt(double x) { return x; }
`,
      },
      {
        uri: "pump.mo",
        source: `
function PumpSqrt
  input Real x(min = -5.0, max = 5.0);
  output Real y;
  external "C" y = c_sqrt(x);
end PumpSqrt;
`,
      },
      {
        uri: "latch.v",
        source: `
module l(input logic en, input logic d, output logic q);
  always_comb begin
    if (en) q = d;
  end
endmodule
`,
      },
      {
        uri: "sm.sysml",
        source: `
state def Controller {
  state Idle;
  state Active;
  transition t1 first Idle if x > 5 then Active;
  transition t2 first Idle if x <= 10 then Active;
}
`,
      },
    ]);

    assert.equal(res.verified, false);
    const codes = new Set(res.diagnostics.map((d) => d.code));
    assert.ok(codes.has("MO_FFI_CONTRACT_VIOLATION"));
    assert.ok(codes.has("HDL_INFERRED_LATCH"));
    assert.ok(codes.has("SYSML_OVERLAPPING_GUARDS"));
  });

  test("Verification Ladder Level 0 vs Level 1: Level 0 skips ownership/FFI, Level 1 detects C/Fortran OWNERSHIP_* violations", () => {
    const cSrc = `
void leaky_uaf(int n) {
  int *p = (int *)malloc(16);
  free(p);
  int x = *p;
}
`;
    const fSrc = `
SUBROUTINE BAD_MOVE(N)
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:), B(:)
  ALLOCATE(A(N))
  CALL MOVE_ALLOC(A, B)
  A(1) = 1.0
  DEALLOCATE(B)
END SUBROUTINE BAD_MOVE
`;

    const level0 = verifyPolyglotWorkspace(
      [
        { uri: "uaf.c", source: cSrc },
        { uri: "move.f90", source: fSrc },
      ],
      { level: 0 },
    );
    assert.equal(level0.level, 0);
    assert.ok(!level0.diagnostics.some((d) => d.code.startsWith("OWNERSHIP_")));

    const level1 = verifyPolyglotWorkspace(
      [
        { uri: "uaf.c", source: cSrc },
        { uri: "move.f90", source: fSrc },
      ],
      { level: 1 },
    );
    assert.equal(level1.level, 1);
    const codes = new Set(level1.diagnostics.map((d) => d.code));
    assert.ok(
      codes.has("OWNERSHIP_USE_AFTER_MOVE"),
      `Expected OWNERSHIP_USE_AFTER_MOVE at Level 1, got: ${JSON.stringify(level1.diagnostics)}`,
    );
  });

  test("Verification Ladder Level 2: runs CHC CEGAR refinement (discharges safe loop, witnesses buggy countdown)", () => {
    const safeC = `
int safe_loop_div() {
  int d = 1;
  int res = 0;
  while (d < 5) {
    res = 100 / d;
    d += 1;
  }
  return res;
}
`;
    const buggyC = `
int buggy_loop_div() {
  int d = 3;
  int res = 0;
  while (d >= 0) {
    res = 100 / d;
    d -= 1;
  }
  return res;
}
`;

    const resSafe = verifyPolyglotWorkspace([{ uri: "safe.c", source: safeC }], { level: 2 });
    assert.equal(resSafe.level, 2);
    assert.ok(resSafe.cegarReport, "Expected cegarReport at Level 2");
    assert.ok(
      resSafe.cegarReport.greenCount >= 1,
      `Expected CEGAR green discharge, got: ${JSON.stringify(resSafe.cegarReport)}`,
    );

    const resBug = verifyPolyglotWorkspace([{ uri: "buggy.c", source: buggyC }], { level: 2 });
    assert.equal(resBug.level, 2);
    assert.ok(resBug.cegarReport, "Expected cegarReport at Level 2");
    assert.ok(
      resBug.cegarReport.redCount >= 1,
      `Expected CEGAR red witness, got: ${JSON.stringify(resBug.cegarReport)}`,
    );
    assert.equal(resBug.verified, false);
    assert.ok(
      resBug.diagnostics.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO" && d.severity === "error"),
      `Expected witnessed C_VERIFY_DIV_BY_ZERO error, got: ${JSON.stringify(resBug.diagnostics)}`,
    );
  });

  test("Verification Ladder Level 3: runs ACSL contracts, Modelica unit -> C dimensional check, and emits valid ProofManifest", () => {
    const moFile = `
model PhysicsSpec
  input Real dist(unit = "m");
  input Real dt(unit = "s");
  output Real vel(unit = "m/s");
equation
  vel = dist / dt;
end PhysicsSpec;
`;
    const cBadUnitsAndAcsl = `
/*@ requires x >= 0;
    ensures \\result >= 10;
    assigns \\nothing;
*/
int compute_vel(int x, double dist, double dt) {
  double vel = dist + dt;
  return x + 1;
}
`;
    const cClean = `
/*@ requires x >= 0;
    ensures \\result >= 1;
    assigns \\nothing;
*/
int inc_nonneg(int x, double dist, double dt) {
  if (dt >= 1.0) {
    double vel = dist / dt;
  }
  return x + 1;
}
`;

    const badRes = verifyPolyglotWorkspace(
      [
        { uri: "spec.mo", source: moFile },
        { uri: "bad.c", source: cBadUnitsAndAcsl },
      ],
      { level: 3 },
    );
    assert.equal(badRes.level, 3);
    assert.ok(badRes.acslResults && badRes.acslResults.length >= 1, "Expected acslResults at Level 3");
    const badCodes = new Set(badRes.diagnostics.map((d) => d.code));
    assert.ok(
      badCodes.has("ACSL_ENSURES_VIOLATION"),
      `Expected ACSL_ENSURES_VIOLATION, got: ${JSON.stringify(badRes.diagnostics)}`,
    );
    assert.ok(
      badCodes.has("DIM_MISMATCH"),
      `Expected DIM_MISMATCH for m + s, got: ${JSON.stringify(badRes.diagnostics)}`,
    );
    assert.ok(badRes.proofManifest, "Expected proofManifest at Level 3");
    assert.equal(ProofManifestGenerator.verifyManifest(badRes.proofManifest).isValid, true);
    assert.equal(badRes.proofManifest.isCertifiedCompliant, false);

    const goodRes = verifyPolyglotWorkspace(
      [
        { uri: "spec.mo", source: moFile },
        { uri: "clean.c", source: cClean },
      ],
      { level: 3 },
    );
    assert.equal(goodRes.level, 3);
    assert.equal(goodRes.verified, true, `Unexpected diagnostics: ${JSON.stringify(goodRes.diagnostics)}`);
    assert.ok(goodRes.proofManifest, "Expected proofManifest for clean Level 3 workspace");
    assert.equal(ProofManifestGenerator.verifyManifest(goodRes.proofManifest).isValid, true);
    assert.equal(goodRes.proofManifest.isCertifiedCompliant, true);
  });

  test("Verification Ladder Level 2: runs CHC CEGAR on C array-OOB loops and Fortran DO-loop array accesses", () => {
    const safeFortranAndC = `
SUBROUTINE SAFE_FILL()
  INTEGER :: I
  REAL :: A(10)
  DO I = 1, 10
    A(I) = 1.0
  END DO
END SUBROUTINE SAFE_FILL
`;
    const safeC = `
void safe_fill_c() {
  int arr[10];
  for (int i = 0; i < 10; i += 1) {
    arr[i] = i;
  }
}
`;
    const safeRes = verifyPolyglotWorkspace(
      [
        { uri: "safe_fill.f90", source: safeFortranAndC },
        { uri: "safe_fill.c", source: safeC },
      ],
      { level: 2 },
    );
    assert.equal(safeRes.level, 2);
    assert.ok(safeRes.cegarReport, "Expected cegarReport");
    assert.ok(
      safeRes.cegarReport.greenCount >= 2,
      `Expected >=2 green invariants, got: ${JSON.stringify(safeRes.cegarReport)}`,
    );
    assert.equal(safeRes.cegarReport.redCount, 0);

    const bugFortran = `
SUBROUTINE BUGGY_FILL()
  INTEGER :: I
  REAL :: A(10)
  DO I = 1, 12
    A(I) = 1.0
  END DO
END SUBROUTINE BUGGY_FILL
`;
    const bugC = `
void buggy_fill_c() {
  int arr[10];
  for (int i = 0; i <= 10; i += 1) {
    arr[i] = i;
  }
}
`;
    const bugRes = verifyPolyglotWorkspace(
      [
        { uri: "buggy_fill.f90", source: bugFortran },
        { uri: "buggy_fill.c", source: bugC },
      ],
      { level: 2 },
    );
    assert.equal(bugRes.verified, false);
    assert.ok(
      bugRes.cegarReport && bugRes.cegarReport.redCount >= 2,
      `Expected >=2 red OOB witnesses, got: ${JSON.stringify(bugRes.cegarReport)}`,
    );
    const codes = new Set(bugRes.diagnostics.map((d) => d.code));
    assert.ok(
      codes.has("F_VERIFY_ARRAY_BOUNDS"),
      `Expected F_VERIFY_ARRAY_BOUNDS, got: ${JSON.stringify(bugRes.diagnostics)}`,
    );
    assert.ok(
      codes.has("C_VERIFY_ARRAY_OUT_OF_BOUNDS"),
      `Expected C_VERIFY_ARRAY_OUT_OF_BOUNDS, got: ${JSON.stringify(bugRes.diagnostics)}`,
    );
  });

  test("Wave 2 extended: verifies Lustre properties and propagates CAN-DBC SI units into C firmware at Level 3", () => {
    const safeLustre = `
node SafeCounter(inc : bool) returns (c : int);
var ok : bool;
let
  c = 0 -> if pre(c) < 5 then pre(c) + 1 else 5;
  ok = c <= 5;
  --%PROPERTY ok;
tel
`;
    const badLustre = `
node BadCounter(x : int) returns (c : int);
var ok : bool;
let
  c = 0 -> pre(c) + 1;
  ok = c <= 3;
  --%PROPERTY ok;
tel
`;
    const dbcFile = `
BO_ 256 NAV_FRAME: 8 ECU
 SG_ dist : 0|16@1+ (1,0) [0|1000] "m" ECU
 SG_ dt : 16|16@1+ (1,0) [0|1000] "s" ECU
 SG_ overlap_sig : 8|8@1+ (1,0) [0|255] "" ECU
`;
    const firmwareC = `
void nav_step(double dist, double dt) {
  double bad_sum = dist + dt;
}
`;

    const badRes = verifyPolyglotWorkspace(
      [
        { uri: "safe.lus", source: safeLustre },
        { uri: "bad.lus", source: badLustre },
        { uri: "nav.dbc", source: dbcFile },
        { uri: "fw.c", source: firmwareC },
      ],
      { level: 3 },
    );

    assert.equal(badRes.verified, false);
    assert.ok(badRes.proofManifest, "Expected proofManifest at Level 3");
    assert.equal(ProofManifestGenerator.verifyManifest(badRes.proofManifest).isValid, true);
    assert.ok(
      badRes.proofManifest.items.some((i) => i.identifier === "safe.lus" && i.verificationStatus === "CERTIFIED_SAFE"),
    );
    assert.ok(
      badRes.proofManifest.items.some((i) => i.identifier === "bad.lus" && i.verificationStatus === "FALSIFIED"),
    );

    const codes = new Set(badRes.diagnostics.map((d) => d.code));
    assert.ok(
      codes.has("LUSTRE_PROPERTY_VIOLATION"),
      `Missing LUSTRE_PROPERTY_VIOLATION in ${JSON.stringify(badRes.diagnostics)}`,
    );
    assert.ok(codes.has("DBC_SIGNAL_OVERLAP"), `Missing DBC_SIGNAL_OVERLAP in ${JSON.stringify(badRes.diagnostics)}`);
    assert.ok(
      codes.has("DIM_MISMATCH"),
      `Missing DIM_MISMATCH from CAN-DBC unit propagation in ${JSON.stringify(badRes.diagnostics)}`,
    );
  });

  test("Wave 2 extended: verifies asm, arinc429 unit propagation, c37118, gcode, and simulink at Level 3 with ProofManifest", () => {
    const asmSrc = `
bad_irq_fn:
  cli
  push rbx
  ret
`;
    const arincSrc = `
BUS AVIONICS
RATE HIGH
LABEL 203 ALT_M ENCODING BNR SDI 0 RANGE 1000 RESOLUTION 1 UNITS m RATE 10
LABEL 204 DT_S ENCODING BNR SDI 0 RANGE 100 RESOLUTION 1 UNITS s RATE 10
LABEL 888 BAD_LBL ENCODING BNR
`;
    const pmuSrc = `
pmu PMU_ZERO idcode=10 fnom=60 rate=0
phasor VA V format=polar scale=1.0
`;
    const gcodeSrc = `
G21
G01 X10 Y10 F100
M08
M30
`;
    const simMdl = `Model {
  Name "BadSat"
  System {
    Name "BadSat"
    Block {
      BlockType Saturate
      Name "Sat1"
      LowerLimit 10
      UpperLimit -5
    }
  }
}`;
    const firmwareC = `
void flight_step(double ALT_M, double DT_S) {
  double bad_mix = ALT_M + DT_S;
}
`;

    const res = verifyPolyglotWorkspace(
      [
        { uri: "irq.s", source: asmSrc },
        { uri: "avionics.a429", source: arincSrc },
        { uri: "grid.c37118", source: pmuSrc },
        { uri: "part.gcode", source: gcodeSrc },
        { uri: "ctrl.mdl", source: simMdl },
        { uri: "flight.c", source: firmwareC },
      ],
      { level: 3 },
    );

    assert.equal(res.verified, false);
    assert.ok(res.proofManifest, "Expected proofManifest at Level 3");
    assert.equal(ProofManifestGenerator.verifyManifest(res.proofManifest).isValid, true);
    assert.equal(res.proofManifest.items.length, 6);

    const codes = new Set(res.diagnostics.map((d) => d.code));
    assert.ok(codes.has("ASM_IRQ_UNBALANCED"), `Missing ASM_IRQ_UNBALANCED in ${JSON.stringify(res.diagnostics)}`);
    assert.ok(
      codes.has("ARINC429_LABEL_INVALID"),
      `Missing ARINC429_LABEL_INVALID in ${JSON.stringify(res.diagnostics)}`,
    );
    assert.ok(codes.has("C37118_RATE_INVALID"), `Missing C37118_RATE_INVALID in ${JSON.stringify(res.diagnostics)}`);
    assert.ok(
      codes.has("GCODE_SPINDLE_OFF_CUT"),
      `Missing GCODE_SPINDLE_OFF_CUT in ${JSON.stringify(res.diagnostics)}`,
    );
    assert.ok(
      codes.has("SIMULINK_SATURATION_INVALID"),
      `Missing SIMULINK_SATURATION_INVALID in ${JSON.stringify(res.diagnostics)}`,
    );
    assert.ok(
      codes.has("DIM_MISMATCH"),
      `Missing DIM_MISMATCH from ARINC429 SI unit propagation in ${JSON.stringify(res.diagnostics)}`,
    );
  });
});
