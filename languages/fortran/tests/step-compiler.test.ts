// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { compileFortranStep, simulateFortranRoutine } from "../src/codegen/step-compiler.js";
import { verifyFortranSource } from "../src/formal/verifier.js";
import { getFortranMonarchDefinition, getFortranTextMateGrammar } from "../src/ide/index.js";

describe("@modelscript/fortran Simulation Step Compiler & Formal Verifier Suite", () => {
  test("compiles and steps direct algebraic calculations", () => {
    const src = `
#LOCAL REAL InA, InB, OutC
$OutC = $InA * 2.5 + $InB
`;
    const compiled = compileFortranStep(src);
    const inMap = new Map<string, number>([
      ["InA", 4.0],
      ["InB", 3.0],
    ]);
    const outMap = new Map<string, number>();
    const storF = new Float64Array(1);
    const storI = new Int32Array(1);

    compiled.step({
      dt: 0.001,
      time: 0.0,
      firstStep: true,
      inputs: (port: string) => inMap.get(port) ?? 0,
      setOutput: (port: string, val: number) => outMap.set(port, val),
      storf: storF,
      stori: storI,
    });

    // 4.0 * 2.5 + 3.0 = 13.0
    assert.equal(outMap.get("OutC"), 13.0);
  });

  test("integrates low-pass filter over multiple simulation steps using STORF", () => {
    // 1st order lag filter: y = y_prev + DELT * (u - y_prev) / Tau
    const src = `
#STORAGE REAL:1 INTEGER:0
#LOCAL REAL Tau, y
Tau = 0.01
IF (FIRSTSTEP) THEN
  STORF(0) = 0.0
ENDIF
y = STORF(0) + DELT * ($In - STORF(0)) / Tau
STORF(0) = y
$Out = y
`;
    const compiled = compileFortranStep(src);
    assert.equal(compiled.metadata.numRealStates, 1);
    assert.equal(compiled.metadata.numIntStates, 0);

    const storF = new Float64Array(compiled.numRealStates);
    const storI = new Int32Array(compiled.numIntStates);
    const inMap = new Map<string, number>([["In", 10.0]]);
    const outMap = new Map<string, number>();

    const dt = 0.001; // 1 ms
    let time = 0.0;

    // First step
    compiled.step({
      dt,
      time,
      firstStep: true,
      inputs: (port: string) => inMap.get(port) ?? 0,
      setOutput: (port: string, val: number) => outMap.set(port, val),
      storf: storF,
      stori: storI,
    });
    // After 1 step: y ≈ 0 + 0.001 * (10 - 0) / 0.01 = 1.0
    assert.ok(Math.abs((outMap.get("Out") ?? 0) - 1.0) < 1e-4);

    // Step 50 times (50 ms, 5 time constants, expect ~9.93)
    for (let i = 1; i < 50; i++) {
      time += dt;
      compiled.step({
        dt,
        time,
        firstStep: false,
        inputs: (port: string) => inMap.get(port) ?? 0,
        setOutput: (port: string, val: number) => outMap.set(port, val),
        storf: storF,
        stori: storI,
      });
    }

    const finalVal = outMap.get("Out") ?? 0;
    // Theoretical 1 - exp(-0.05 / 0.01) = 1 - exp(-5) ≈ 0.99326 -> 9.9326
    assert.ok(finalVal > 9.9 && finalVal < 10.0, `Expected ~9.93, got ${finalVal}`);
  });

  test("executes EMTDC built-in library subroutines (HARDLIMIT, REALPOLE)", () => {
    const src = `
#STORAGE REAL:2 INTEGER:0
#LOCAL REAL u, y_lim
u = $In
CALL HARDLIMIT(u, -5.0, 5.0, y_lim)
$OutLim = y_lim
`;
    const compiled = compileFortranStep(src);
    const inMap = new Map<string, number>([["In", 12.0]]);
    const outMap = new Map<string, number>();
    const storF = new Float64Array(compiled.numRealStates);
    const storI = new Int32Array(compiled.numIntStates);

    compiled.step({
      dt: 0.001,
      time: 0.0,
      firstStep: true,
      inputs: (port: string) => inMap.get(port) ?? 0,
      setOutput: (port: string, val: number) => outMap.set(port, val),
      storf: storF,
      stori: storI,
    });
    assert.equal(outMap.get("OutLim"), 5.0, "Should clamp at upper limit 5.0");

    inMap.set("In", -15.0);
    compiled.step({
      dt: 0.001,
      time: 0.001,
      firstStep: false,
      inputs: (port: string) => inMap.get(port) ?? 0,
      setOutput: (port: string, val: number) => outMap.set(port, val),
      storf: storF,
      stori: storI,
    });
    assert.equal(outMap.get("OutLim"), -5.0, "Should clamp at lower limit -5.0");
  });

  test("simulateFortranRoutine: simulates Fortran 90 subroutine and triggers statement debugger hooks", async () => {
    const src = `subroutine nozzle_thrust(p_c, a_t, c_f, f_thrust)
  implicit none
  real(8), intent(in)  :: p_c, a_t, c_f
  real(8), intent(out) :: f_thrust
  real(8) :: g0 = 9.80665, r_gas = 287.05
  real(8) :: i_sp

  f_thrust = p_c * a_t * c_f
  i_sp = c_f * sqrt(r_gas * 3500.0) / g0
end subroutine nozzle_thrust
`;
    const visitedLines: number[] = [];
    const res = await simulateFortranRoutine(src, {
      startTime: 0,
      stopTime: 0.2,
      dt: 0.1,
      onStatement: (line) => {
        visitedLines.push(line);
      },
    });

    assert.equal(res.routineName, "nozzle_thrust");
    assert.ok(res.t.length >= 3);
    assert.ok(res.states.includes("f_thrust"));
    assert.ok(res.states.includes("i_sp"));
    assert.ok((res.finalLocals["f_thrust"] ?? 0) > 1000);
    assert.ok((res.finalLocals["i_sp"] ?? 0) > 100);
    assert.ok(visitedLines.includes(8) && visitedLines.includes(9));
  });

  test("verifyFortranSource: certifies nozzle_thrust safe and catches division-by-zero / domain bugs", () => {
    const safeSrc = `subroutine nozzle_thrust(p_c, a_t, c_f, f_thrust)
  implicit none
  real(8), intent(in)  :: p_c, a_t, c_f
  real(8), intent(out) :: f_thrust
  real(8) :: g0 = 9.80665, r_gas = 287.05
  real(8) :: i_sp

  f_thrust = p_c * a_t * c_f
  i_sp = c_f * sqrt(r_gas * 3500.0) / g0
end subroutine nozzle_thrust
`;
    const report = verifyFortranSource(safeSrc);
    assert.equal(report.isCertifiedSafe, true);
    assert.equal(report.definiteBugCount, 0);
    assert.ok(report.provenSafeCount >= 2);
    assert.ok(report.variableIntervals["f_thrust"]!.low > 0);

    const buggySrc = `subroutine bad_kernel(x, y)
  implicit none
  real(8), intent(in) :: x
  real(8), intent(out) :: y
  real(8) :: denom = 0.0
  y = sqrt(-5.0) + x / denom
end subroutine bad_kernel
`;
    const badReport = verifyFortranSource(buggySrc);
    assert.equal(badReport.isCertifiedSafe, false);
    assert.ok(badReport.definiteBugCount >= 2);
  });

  test("IDE helpers generate non-empty TextMate and Monarch definitions with '!' comments", () => {
    const tm = getFortranTextMateGrammar();
    const monarch = getFortranMonarchDefinition();
    assert.equal(tm.scopeName, "source.fortran");
    assert.ok(Array.isArray((monarch as any).keywords) && (monarch as any).keywords.includes("subroutine"));
    assert.ok(Array.isArray((monarch as any).typeKeywords) && (monarch as any).typeKeywords.includes("real"));
  });

  test("Workstream 1: executes MODULE with CONTAINS subroutines and user FUNCTION with RESULT", async () => {
    const src = `module propulsion_mod
  implicit none
  real(8), parameter :: g0 = 9.80665
contains
  subroutine compute_step(p_c, a_t, c_f, f_thrust, m_dot)
    implicit none
    real(8), intent(in) :: p_c, a_t, c_f
    real(8), intent(out) :: f_thrust, m_dot
    real(8) :: isp_val
    call calc_thrust_helper(p_c, a_t, c_f, f_thrust)
    isp_val = calc_isp(c_f)
    m_dot = f_thrust / (isp_val * g0)
  end subroutine compute_step

  subroutine calc_thrust_helper(p, a, cf, f_out)
    implicit none
    real(8), intent(in) :: p, a, cf
    real(8), intent(out) :: f_out
    f_out = p * a * cf
  end subroutine calc_thrust_helper

  function calc_isp(cf_in) result(isp_res)
    implicit none
    real(8), intent(in) :: cf_in
    real(8) :: isp_res
    isp_res = cf_in * 100.0 / g0
  end function calc_isp
end module propulsion_mod
`;
    const res = await simulateFortranRoutine(src, {
      startTime: 0,
      stopTime: 0.1,
      dt: 0.05,
      inputs: {
        p_c: 2.0e6,
        a_t: 0.05,
        c_f: 1.5,
      },
    });

    assert.equal(res.routineName, "compute_step");
    // f_thrust = 2.0e6 * 0.05 * 1.5 = 150000
    assert.ok(Math.abs((res.finalLocals["f_thrust"] ?? 0) - 150000) < 1e-3);
    // isp_val = 1.5 * 100 / g0 => m_dot = 150000 / 150 = 1000
    assert.ok(Math.abs((res.finalLocals["m_dot"] ?? 0) - 1000) < 1e-3);

    // Inter-procedural formal verification should certify compute_step + callees safe
    const report = verifyFortranSource(src);
    assert.equal(report.isCertifiedSafe, true);
    assert.equal(report.definiteBugCount, 0);
    assert.ok((report.variableIntervals["f_thrust"]?.low ?? 0) > 0);
  });

  test("Workstream 2: executes 1D/2D arrays, slices, ALLOCATABLE matrices, and array intrinsics", async () => {
    const src = `subroutine matrix_kernel(scale_in, total_out, dot_out)
  implicit none
  real(8), intent(in) :: scale_in
  real(8), intent(out) :: total_out, dot_out
  real(8) :: v1(4), v2(4)
  real(8), allocatable :: mat(:, :)
  integer :: i

  v1 = [1.0, 2.0, 3.0, 4.0]
  v2 = 0.0
  v2(1:3) = v1(2:4) * scale_in
  v2(4) = 10.0

  allocate(mat(2, 2))
  mat(1, 1) = v1(1)
  mat(2, 1) = v1(2)
  mat(1, 2) = v1(3)
  mat(2, 2) = v1(4)

  total_out = sum(v2) + maxval(mat)
  dot_out = dot_product(v1, v2)
  deallocate(mat)
end subroutine matrix_kernel
`;
    const res = await simulateFortranRoutine(src, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { scale_in: 2.0 },
    });

    // v1 = [1, 2, 3, 4]
    // v2(1:3) = [2, 3, 4] * 2 = [4, 6, 8], v2(4) = 10 => sum(v2) = 28
    // maxval(mat) = 4 => total_out = 32
    assert.equal(res.finalLocals["total_out"], 32.0);
    // dot_product([1,2,3,4], [4,6,8,10]) = 4 + 12 + 24 + 40 = 80
    assert.equal(res.finalLocals["dot_out"], 80.0);

    // Formal verification: safe array bounds & allocation
    const safeReport = verifyFortranSource(src);
    assert.equal(safeReport.definiteBugCount, 0);

    // Formal verification: catches unallocated ALLOCATABLE access and out-of-bounds index
    const unallocSrc = `subroutine bad_array(y)
  implicit none
  real(8), intent(out) :: y
  real(8), allocatable :: a(:)
  real(8) :: fixed_arr(3)
  y = a(1) + fixed_arr(5)
end subroutine bad_array
`;
    const badReport = verifyFortranSource(unallocSrc);
    assert.equal(badReport.isCertifiedSafe, false);
    assert.ok(badReport.definiteBugCount >= 2);
  });

  test("Workstream 3: lowers Fortran to causality-aware DAE and exports standalone FMI 2.0/3.0 FMU", async () => {
    const { exportFortranFmu, lowerFortranToDae } = await import("../src/index.js");
    const { DAEBuilder } = await import("@modelscript/runtime");

    const src = `subroutine rocket_stage(p_c, a_t, c_f, f_thrust)
  implicit none
  real(8), intent(in)  :: p_c, a_t, c_f
  real(8), intent(out) :: f_thrust
  real(8), parameter   :: eta = 0.98
  real(8) :: stage_loads(3)
  integer :: k

  do k = 1, 3
    stage_loads(k) = p_c * a_t * k
  end do
  SD(1) = -0.01 * S(1) + f_thrust
  f_thrust = p_c * a_t * c_f * eta
end subroutine rocket_stage
`;
    const builder = new DAEBuilder();
    const daeRes = lowerFortranToDae(builder, src.split("\n"), "rocket_stage");
    assert.equal(daeRes.inputVarIndices.length, 3);
    assert.equal(daeRes.outputVarIndices.length, 1);
    assert.equal(daeRes.parameterVarIndices.length, 1);
    assert.equal(daeRes.stateVarIndices.length, 1);
    // 3 unrolled DO-loop array equations + 1 SD(1) state eq + 1 f_thrust eq = 5 equations
    assert.equal(daeRes.equationCount, 5);

    const fmu = exportFortranFmu(src, { fmiVersion: "both" });
    assert.equal(fmu.modelIdentifier, "rocket_stage");
    // Check ZIP magic bytes 'PK\x03\x04'
    assert.equal(fmu.archive[0], 0x50);
    assert.equal(fmu.archive[1], 0x4b);
    assert.equal(fmu.archive[2], 0x03);
    assert.equal(fmu.archive[3], 0x04);
    assert.ok(fmu.files.includes("modelDescription.xml"));
    assert.ok(fmu.files.includes("fmi3ModelDescription.xml"));
    assert.ok(fmu.files.includes("sources/rocket_stage_model.c"));
    assert.ok(fmu.files.includes("sources/rocket_stage_wasm.c"));
    assert.ok(fmu.modelDescription2Xml.includes('causality="input"'));
    assert.ok(fmu.modelDescription2Xml.includes('causality="output"'));
    assert.ok(fmu.modelDescription2Xml.includes('causality="parameter"'));
    assert.ok(fmu.cSources.modelC.includes("rocket_stage_step"));
    assert.ok(fmu.cSources.wasmModelC.includes("wasm_step"));
  });

  test("parseFortranAst & compileUserComponentStep: executes DO WHILE, SELECT CASE, EXIT, CYCLE, RETURN, 2D arrays, and inline SUBROUTINE", async () => {
    const { parseFortranAst, compileUserComponentStep } = await import("../src/index.js");

    const src = `
SUBROUTINE SCALE_AND_ACCUM(VAL, MULT, RES)
  IMPLICIT NONE
  REAL VAL, MULT, RES
  IF (VAL < 0.0) THEN
    RES = 0.0
    RETURN
  END IF
  RES = VAL * MULT
END SUBROUTINE

INTEGER I, J, MODE
REAL ACC, STEP_VAL, M(5, 3)

ACC = 0.0
DO I = 1, 10, 1
  IF (I == 2) CYCLE
  IF (I > 5) EXIT
  DO J = 1, 2
    M(I, J) = I * 10.0 + J
    ACC = ACC + M(I, J)
  END DO
END DO

I = 0
DO WHILE (I < 4)
  I = I + 1
  IF (I == 3) CYCLE
  ACC = ACC + 1.0
END DO

MODE = $ModeIn
SELECT CASE (MODE)
  CASE (1)
    CALL SCALE_AND_ACCUM(ACC, 2.0, STEP_VAL)
  CASE (2, 3)
    CALL SCALE_AND_ACCUM(ACC, 0.5, STEP_VAL)
  CASE (4:6)
    CALL SCALE_AND_ACCUM(-5.0, 10.0, STEP_VAL)
  CASE DEFAULT
    STEP_VAL = -1.0
END SELECT

$OutAcc = ACC
$OutStep = STEP_VAL
`;

    const ast = parseFortranAst(src);
    assert.ok(ast.some((s) => s.kind === "subroutine" && s.name === "SCALE_AND_ACCUM"));
    assert.ok(ast.some((s) => s.kind === "do"));
    assert.ok(ast.some((s) => s.kind === "doWhile"));
    assert.ok(ast.some((s) => s.kind === "selectCase"));

    const compiled = compileUserComponentStep(src);
    const outMap = new Map<string, number>();

    // Mode 1: scales ACC by 2.0
    // DO I = 1..10: I=1 -> M(1,1)=11, M(1,2)=12 (sum=23)
    // I=2 -> CYCLE
    // I=3 -> 31+32 = 63 (sum=86)
    // I=4 -> 41+42 = 83 (sum=169)
    // I=5 -> 51+52 = 103 (sum=272)
    // I=6 -> EXIT
    // DO WHILE (I < 4): I=1 (+1), I=2 (+1), I=3 (CYCLE), I=4 (+1) => +3 => ACC = 275
    compiled({
      inputs: { ModeIn: 1 },
      outputs: outMap,
    });
    assert.equal(outMap.get("OutAcc"), 275.0);
    assert.equal(outMap.get("OutStep"), 550.0);

    // Mode 5 (matches CASE (4:6), calls SCALE_AND_ACCUM(-5.0, 10.0, STEP_VAL) which hits early RETURN with RES = 0.0)
    compiled.step({
      inputs: { ModeIn: 5 },
      outputs: outMap,
    });
    assert.equal(outMap.get("OutStep"), 0.0);

    // Mode 99 (matches CASE DEFAULT -> -1.0)
    compiled.step({
      inputs: { ModeIn: 99 },
      outputs: outMap,
    });
    assert.equal(outMap.get("OutStep"), -1.0);
  });

  test("simulateFortranRoutine: rejects invalid Fortran syntax instead of silently ignoring it", async () => {
    const validDroop = `subroutine bess_droop_ctrl(p_meas, q_meas, p_ref, q_ref, mp, nq, f_nom, v_nom, f_cmd, v_cmd)
  implicit none
  double precision, intent(in)  :: p_meas, q_meas, p_ref, q_ref
  double precision, intent(in)  :: mp, nq, f_nom, v_nom
  double precision, intent(out) :: f_cmd, v_cmd

  f_cmd = f_nom - mp * (p_meas - p_ref) * f_nom
  v_cmd = v_nom - nq * (q_meas - q_ref) * v_nom
end subroutine bess_droop_ctrl
`;
    const okRes = await simulateFortranRoutine(validDroop, {
      startTime: 0,
      stopTime: 0.1,
      dt: 0.05,
      inputs: { p_meas: 1.0, p_ref: 0.5, q_meas: 0.2, q_ref: 0.0, mp: 0.04, nq: 0.05, f_nom: 60.0, v_nom: 13.8 },
    });
    assert.equal(okRes.routineName, "bess_droop_ctrl");
    assert.ok(Math.abs((okRes.finalLocals["f_cmd"] ?? 0) - 58.8) < 1e-6);

    const invalidDroop = `subroutine bess_droop_ctrl(p_meas, q_meas, p_ref, q_ref, mp, nq, f_nom, v_nom, f_cmd, v_cmd)
  implicit none
  double precision, intent(in)  :: p_meas, q_meas, p_ref, q_ref
  double precision, intent(in)  :: mp, nq, f_nom, v_nom
  double precision, intent(out) :: f_cmd, v_cmd

  f_cmd = f_nom - mp * (p_meas - p_ref) * f_nom
  v_cmd = v_nom - nq * (q_meas - q_ref) * v_nom
  1
end subroutine bess_droop_ctrl
`;
    await assert.rejects(
      () => simulateFortranRoutine(invalidDroop, { startTime: 0, stopTime: 0.1, dt: 0.05 }),
      /Fortran compilation failed \(line 9\): Syntax error in Fortran statement: unrecognized Fortran statement '1'\./,
    );
  });

  test("parseFortranModule & verifyFortranSource handle fixed-form col-6 continuations and F2003 constructs via WASM GLR CST", async () => {
    const { parseFortranModule } = await import("../src/ast.js");

    const fixedContSrc = [
      "      SUBROUTINE FIXED_CONT_KERNEL(P_C, A_T,",
      "     &   C_F, F_OUT)",
      "      IMPLICIT NONE",
      "      REAL(8), INTENT(IN) :: P_C, A_T,",
      "     +   C_F",
      "      REAL(8), INTENT(OUT) ::",
      "     *   F_OUT",
      "C     Fixed-form comment line followed by continued arithmetic expression",
      "      F_OUT = SQRT(P_C * A_T) +",
      "     1   10.0D0 / C_F",
      "      END SUBROUTINE FIXED_CONT_KERNEL",
    ].join("\n");

    const fixedMod = parseFortranModule(fixedContSrc);
    assert.equal(fixedMod.entryUnit.name, "FIXED_CONT_KERNEL");
    assert.equal(fixedMod.entryUnit.kind, "subroutine");
    assert.deepEqual(fixedMod.entryUnit.signature.args, ["P_C", "A_T", "C_F", "F_OUT"]);
    assert.deepEqual(fixedMod.entryUnit.signature.inputs, ["P_C", "A_T", "C_F"]);
    assert.deepEqual(fixedMod.entryUnit.signature.outputs, ["F_OUT"]);
    assert.equal(fixedMod.entryUnit.stmts.length, 1);
    assert.equal(fixedMod.entryUnit.stmts[0]!.kind, "assign");

    const fixedSafeReport = verifyFortranSource(fixedContSrc, {
      inputBounds: { P_C: [4.0, 16.0], A_T: [1.0, 4.0], C_F: [2.0, 5.0] },
    });
    assert.equal(fixedSafeReport.isCertifiedSafe, true);
    assert.equal(fixedSafeReport.definiteBugCount, 0);
    assert.ok(fixedSafeReport.provenSafeCount >= 2);
    assert.ok((fixedSafeReport.variableIntervals["F_OUT"]?.low ?? 0) >= 4.0);

    const fixedBuggySrc = [
      "      SUBROUTINE FIXED_CONT_BUG(X,",
      "     &   Y)",
      "      IMPLICIT NONE",
      "      REAL(8), INTENT(IN) :: X",
      "      REAL(8), INTENT(OUT) :: Y",
      "      Y = X /",
      "     &   0.0D0",
      "      END SUBROUTINE FIXED_CONT_BUG",
    ].join("\n");
    const fixedBugReport = verifyFortranSource(fixedBuggySrc);
    assert.equal(fixedBugReport.isCertifiedSafe, false);
    assert.ok(fixedBugReport.definiteBugCount >= 1);

    const f2003Src = `module f2003_unified_mod
  implicit none
  real(8), parameter :: scale_k = 2.0d0

  type, abstract :: base_model_t
    real(8) :: gain
  contains
    procedure(eval_iface), deferred :: eval
  end type base_model_t

  abstract interface
    function eval_iface(this, x) result(y)
      import :: base_model_t
      class(base_model_t), intent(in) :: this
      real(8), intent(in) :: x
      real(8) :: y
    end function eval_iface
  end interface

  type, extends(base_model_t) :: linear_model_t
    real(8) :: offset
  contains
    procedure :: eval => linear_eval
  end type linear_model_t
contains
  subroutine run_f2003(u_in, y_out)
    real(8), intent(in) :: u_in
    real(8), intent(out) :: y_out
    type(linear_model_t) :: mdl
    mdl%gain = scale_k
    mdl%offset = 1.0d0
    y_out = sqrt(u_in) + mdl%gain / scale_k
  end subroutine run_f2003

  function linear_eval(this, x) result(y)
    class(linear_model_t), intent(in) :: this
    real(8), intent(in) :: x
    real(8) :: y
    y = this%gain * x + this%offset
  end function linear_eval

  subroutine inspect_poly(item, flag_out)
    class(*), intent(in) :: item
    integer, intent(out) :: flag_out
    select type (item)
    type is (integer)
      flag_out = item
    class is (linear_model_t)
      flag_out = 1
    class default
      flag_out = 0
    end select
  end subroutine inspect_poly
end module f2003_unified_mod
`;

    const f2003Mod = parseFortranModule(f2003Src);
    assert.equal(f2003Mod.moduleConstants["scale_k"], 2.0);
    assert.ok(f2003Mod.units.has("RUN_F2003"));
    assert.ok(f2003Mod.units.has("LINEAR_EVAL"));
    assert.ok(f2003Mod.units.has("INSPECT_POLY"));
    assert.equal(
      f2003Mod.units.has("EVAL_IFACE"),
      false,
      "Interface prototype must not be registered as executable unit",
    );
    const linearUnit = f2003Mod.units.get("LINEAR_EVAL")!;
    assert.equal(linearUnit.kind, "function");
    assert.equal(linearUnit.returnVar, "y");
    assert.deepEqual(linearUnit.signature.inputs, ["this", "x"]);
    assert.deepEqual(linearUnit.signature.outputs, ["y"]);

    const runUnit = f2003Mod.units.get("RUN_F2003")!;
    assert.ok(!runUnit.signature.locals.includes("gain"), "Derived type fields must not leak into unit locals");

    const f2003Report = verifyFortranSource(f2003Src, {
      inputBounds: { u_in: [4.0, 16.0] },
    });
    assert.equal(f2003Report.routineName, "run_f2003");
    assert.equal(f2003Report.isCertifiedSafe, true);
    assert.equal(f2003Report.definiteBugCount, 0);
  });

  test("simulateFortranRoutine WASM vs TS parity for subroutines, DO loops, arrays, STORF, and EMTDC intrinsics", async () => {
    const f90Src = `subroutine array_loop_kernel(u_in, y_out)
  implicit none
  real(8), intent(in) :: u_in
  real(8), intent(out) :: y_out
  real(8) :: vec(3), mat(2, 2)
  integer :: k
  real(8) :: acc

  acc = 0.0
  do k = 1, 3
    vec(k) = u_in * k
    acc = acc + vec(k)
  end do
  mat(1, 2) = acc * 0.5
  y_out = mat(1, 2)
end subroutine array_loop_kernel
`;
    const f90Wasm = await simulateFortranRoutine(f90Src, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.01,
      inputs: { u_in: (t) => 1.0 + 2.0 * t },
      backend: "wasm",
    });
    const f90Ts = await simulateFortranRoutine(f90Src, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.01,
      inputs: { u_in: (t) => 1.0 + 2.0 * t },
      backend: "ts",
    });
    assert.deepEqual(f90Wasm.states, f90Ts.states);
    for (let i = 0; i < f90Ts.t.length; i++) {
      for (let k = 0; k < f90Ts.states.length; k++) {
        assert.ok(Math.abs(f90Wasm.y[i]![k]! - f90Ts.y[i]![k]!) < 1e-10);
      }
    }
    assert.ok(Math.abs((f90Wasm.finalArrays?.["mat"]?.[2] ?? 0) - (f90Ts.finalArrays?.["mat"]?.[2] ?? 0)) < 1e-10);

    const emtSrc = `
#STORAGE REAL:4 INTEGER:0
#LOCAL REAL u, y_storf, y_pole, y_lim
u = $In
IF (TIME <= 0.0) THEN
  STORF(0) = 0.0
ENDIF
y_storf = STORF(0) + DELT * (u - STORF(0)) / 0.02
STORF(0) = y_storf
CALL REALPOLE(1.0, 0.02, u, y_pole)
CALL LIMITER(y_pole, -5.0, 5.0, y_lim)
$OutStorf = y_storf
$OutPole = y_pole
$OutLim = y_lim
`;
    const emtWasm = await simulateFortranRoutine(emtSrc, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputs: { In: 8.0 },
      backend: "wasm",
    });
    const emtTs = await simulateFortranRoutine(emtSrc, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputs: { In: 8.0 },
      backend: "ts",
    });
    assert.deepEqual(emtWasm.states, emtTs.states);
    for (let i = 0; i < emtTs.t.length; i++) {
      for (let k = 0; k < emtTs.states.length; k++) {
        assert.ok(
          Math.abs(emtWasm.y[i]![k]! - emtTs.y[i]![k]!) < 1e-10,
          `EMT mismatch at step ${i}, col ${k}: wasm=${emtWasm.y[i]![k]} vs ts=${emtTs.y[i]![k]}`,
        );
      }
    }

    const extraEmtSrc = `
#STORAGE REAL:8 INTEGER:0
#LOCAL REAL u, y_del, y_ll, y_dif
u = $In
CALL DELAY1(u, y_del)
CALL LEADLAG(2.0, 0.05, 0.01, u, y_ll)
CALL DIFF(1.5, 0.02, u, y_dif)
$OutDel = y_del
$OutLL = y_ll
$OutDif = y_dif
`;
    const exWasm = await simulateFortranRoutine(extraEmtSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.001,
      inputs: { In: (t) => 1.0 + Math.sin(t * 50.0) },
      backend: "wasm",
    });
    const exTs = await simulateFortranRoutine(extraEmtSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.001,
      inputs: { In: (t) => 1.0 + Math.sin(t * 50.0) },
      backend: "ts",
    });
    assert.deepEqual(exWasm.states, exTs.states);
    for (let i = 0; i < exTs.t.length; i++) {
      for (let k = 0; k < exTs.states.length; k++) {
        assert.ok(Math.abs(exWasm.y[i]![k]! - exTs.y[i]![k]!) < 1e-10);
      }
    }

    const redSrc = `subroutine array_reductions(u_in, s_out, mx_out, mn_out, sz_out, dp_out)
  implicit none
  real(8), intent(in) :: u_in
  real(8), intent(out) :: s_out, mx_out, mn_out, sz_out, dp_out
  real(8) :: a(3), b(3)
  integer :: i

  do i = 1, 3
    a(i) = u_in * i
    b(i) = 4.0 - i
  end do
  s_out = sum(a)
  mx_out = maxval(a)
  mn_out = minval(a)
  sz_out = size(a)
  dp_out = dot_product(a, b)
end subroutine array_reductions
`;
    const redWasm = await simulateFortranRoutine(redSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { u_in: 2.0 },
      backend: "wasm",
    });
    const redTs = await simulateFortranRoutine(redSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { u_in: 2.0 },
      backend: "ts",
    });
    assert.deepEqual(redWasm.states, redTs.states);
    for (let i = 0; i < redTs.t.length; i++) {
      for (let k = 0; k < redTs.states.length; k++) {
        assert.ok(Math.abs(redWasm.y[i]![k]! - redTs.y[i]![k]!) < 1e-10);
      }
    }
  });

  test("simulateFortranRoutine WASM vs TS parity for MODULE/inline SUBROUTINE calls with INTENT(IN/OUT/INOUT) copyback", async () => {
    const modSubSrc = `module sub_parity_mod
  implicit none
  real(8), parameter :: mod_bias = 1.5
contains
  subroutine compute_pipeline(x_in, acc_inout, y_out)
    implicit none
    real(8), intent(in) :: x_in
    real(8), intent(inout) :: acc_inout
    real(8), intent(out) :: y_out
    real(8) :: scaled
    scaled = 0.0
    call adjust_and_clamp(x_in, scaled, acc_inout)
    y_out = scaled + mod_bias
  end subroutine compute_pipeline

  subroutine adjust_and_clamp(v_in, res_out, state_inout)
    implicit none
    real(8), intent(in) :: v_in
    real(8), intent(out) :: res_out
    real(8), intent(inout) :: state_inout
    real(8), parameter :: local_gain = 2.0
    if (v_in < 0.0) then
      res_out = 0.0
      return
    end if
    state_inout = state_inout + v_in
    res_out = v_in * local_gain + state_inout
  end subroutine adjust_and_clamp
end module sub_parity_mod
`;
    const modWasm = await simulateFortranRoutine(modSubSrc, {
      startTime: 0,
      stopTime: 0.04,
      dt: 0.01,
      inputs: { x_in: (t) => (t < 0.015 ? -1.0 : 2.0 + t * 10.0), acc_inout: 1.0 },
      backend: "wasm",
    });
    const modTs = await simulateFortranRoutine(modSubSrc, {
      startTime: 0,
      stopTime: 0.04,
      dt: 0.01,
      inputs: { x_in: (t) => (t < 0.015 ? -1.0 : 2.0 + t * 10.0), acc_inout: 1.0 },
      backend: "ts",
    });
    assert.deepEqual(modWasm.states, modTs.states);
    for (let i = 0; i < modTs.t.length; i++) {
      for (let k = 0; k < modTs.states.length; k++) {
        assert.ok(
          Math.abs(modWasm.y[i]![k]! - modTs.y[i]![k]!) < 1e-10,
          `MODULE subroutine mismatch at step ${i}, col ${k}: wasm=${modWasm.y[i]![k]} vs ts=${modTs.y[i]![k]}`,
        );
      }
    }

    const inlineSubSrc = `
SUBROUTINE SCALE_STEP(VAL, GAIN, RES)
  IMPLICIT NONE
  REAL VAL, GAIN, RES
  IF (VAL < 0.0) THEN
    RES = 0.0
    RETURN
  END IF
  RES = VAL * GAIN + 1.0
END SUBROUTINE

REAL u_val, res_val
u_val = $InVal
CALL SCALE_STEP(u_val, 3.0, res_val)
$OutRes = res_val
`;
    const inlWasm = await simulateFortranRoutine(inlineSubSrc, {
      startTime: 0,
      stopTime: 0.04,
      dt: 0.01,
      inputs: { InVal: (t) => (t < 0.015 ? -2.0 : 4.0 * t + 1.0) },
      backend: "wasm",
    });
    const inlTs = await simulateFortranRoutine(inlineSubSrc, {
      startTime: 0,
      stopTime: 0.04,
      dt: 0.01,
      inputs: { InVal: (t) => (t < 0.015 ? -2.0 : 4.0 * t + 1.0) },
      backend: "ts",
    });
    assert.deepEqual(inlWasm.states, inlTs.states);
    for (let i = 0; i < inlTs.t.length; i++) {
      for (let k = 0; k < inlTs.states.length; k++) {
        assert.ok(
          Math.abs(inlWasm.y[i]![k]! - inlTs.y[i]![k]!) < 1e-10,
          `Inline subroutine mismatch at step ${i}, col ${k}: wasm=${inlWasm.y[i]![k]} vs ts=${inlTs.y[i]![k]}`,
        );
      }
    }
  });

  test("simulateFortranRoutine WASM vs TS parity for whole-array scalar fill, copy, and 2x2 MATMUL", async () => {
    const arrOpsSrc = `subroutine array_whole_and_matmul(u_in, sum_b, c11, c21, c12, c22)
  implicit none
  real(8), intent(in) :: u_in
  real(8), intent(out) :: sum_b, c11, c21, c12, c22
  real(8) :: a(4), b(4), m1(2, 2), m2(2, 2), m3(2, 2)

  a = 2.5
  b = a
  b(2) = b(2) + u_in
  sum_b = sum(b)

  m1(1, 1) = 1.0
  m1(2, 1) = 3.0
  m1(1, 2) = 2.0
  m1(2, 2) = 4.0

  m2(1, 1) = u_in
  m2(2, 1) = 1.0
  m2(1, 2) = 0.5
  m2(2, 2) = 2.0

  m3 = matmul(m1, m2)
  c11 = m3(1, 1)
  c21 = m3(2, 1)
  c12 = m3(1, 2)
  c22 = m3(2, 2)
end subroutine array_whole_and_matmul
`;
    const arrWasm = await simulateFortranRoutine(arrOpsSrc, {
      startTime: 0,
      stopTime: 0.03,
      dt: 0.01,
      inputs: { u_in: (t) => 1.5 + t * 10.0 },
      backend: "wasm",
    });
    const arrTs = await simulateFortranRoutine(arrOpsSrc, {
      startTime: 0,
      stopTime: 0.03,
      dt: 0.01,
      inputs: { u_in: (t) => 1.5 + t * 10.0 },
      backend: "ts",
    });
    assert.deepEqual(arrWasm.states, arrTs.states);
    for (let i = 0; i < arrTs.t.length; i++) {
      for (let k = 0; k < arrTs.states.length; k++) {
        assert.ok(
          Math.abs(arrWasm.y[i]![k]! - arrTs.y[i]![k]!) < 1e-10,
          `Array op mismatch at step ${i}, col ${k}: wasm=${arrWasm.y[i]![k]} vs ts=${arrTs.y[i]![k]}`,
        );
      }
    }
    for (const arrName of ["a", "b", "m3"] as const) {
      const wArr = arrWasm.finalArrays?.[arrName];
      const tArr = arrTs.finalArrays?.[arrName];
      assert.ok(wArr && tArr && wArr.length === tArr.length, `Missing final array ${arrName}`);
      for (let i = 0; i < tArr.length; i++) {
        assert.ok(
          Math.abs(wArr[i]! - tArr[i]!) < 1e-10,
          `Final array ${arrName}[${i}] mismatch: wasm=${wArr[i]} vs ts=${tArr[i]}`,
        );
      }
    }
    // Check expected values at final step (t = 0.03, u_in = 1.8):
    // a = [2.5, 2.5, 2.5, 2.5], b = [2.5, 4.3, 2.5, 2.5] => sum_b = 11.8
    // m1 = [[1, 2], [3, 4]], m2 = [[1.8, 0.5], [1, 2]]
    // m3(1,1) = 1*1.8 + 2*1 = 3.8, m3(2,1) = 3*1.8 + 4*1 = 9.4
    // m3(1,2) = 1*0.5 + 2*2 = 4.5, m3(2,2) = 3*0.5 + 4*2 = 9.5
    assert.ok(Math.abs((arrWasm.finalLocals["sum_b"] ?? 0) - 11.8) < 1e-10);
    assert.ok(Math.abs((arrWasm.finalLocals["c11"] ?? 0) - 3.8) < 1e-10);
    assert.ok(Math.abs((arrWasm.finalLocals["c21"] ?? 0) - 9.4) < 1e-10);
    assert.ok(Math.abs((arrWasm.finalLocals["c12"] ?? 0) - 4.5) < 1e-10);
    assert.ok(Math.abs((arrWasm.finalLocals["c22"] ?? 0) - 9.5) < 1e-10);
  });
});
