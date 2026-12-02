// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Differential GFortran Parity Test Suite.
 *
 * Compiles Fortran snippets with real `gfortran -fsyntax-only -Wall -Wextra`
 * (using temporary files under `languages/fortran/tests/.tmp-gfortran/`, cleaned up in `after()`)
 * and verifies `@modelscript/fortran` matches GFortran diagnostics without false positives.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeFortranMemoryAndContracts } from "../src/formal/verifier.js";
import { extractFortranModuleSymbols, lintFortranSource, lintFortranWorkspace } from "../src/lints/index.js";
import { normalizeFortranSource } from "../src/lints/normalize.js";
import { validateFortran } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP_DIR = path.join(__dirname, ".tmp-gfortran");

let fileCounter = 0;

function runGfortran(
  source: string,
  ext: ".f90" | ".f" = ".f90",
  extraArgs: string[] = [],
): { ok: boolean; output: string } {
  const filePath = path.join(TMP_DIR, `parity_${++fileCounter}${ext}`);
  fs.writeFileSync(filePath, source, "utf8");
  const res = spawnSync("gfortran", ["-fsyntax-only", "-Wall", "-Wextra", ...extraArgs, "-J", TMP_DIR, filePath], {
    encoding: "utf8",
  });
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  return {
    ok: res.status === 0,
    output: `${stdout}\n${stderr}`.trim(),
  };
}

function runGfortranMulti(files: Array<{ name: string; source: string }>): { ok: boolean; output: string } {
  const subDir = path.join(TMP_DIR, `multi_${++fileCounter}`);
  fs.mkdirSync(subDir, { recursive: true });
  const outputs: string[] = [];
  let allOk = true;
  for (const f of files) {
    const fp = path.join(subDir, f.name);
    fs.writeFileSync(fp, f.source, "utf8");
    const res = spawnSync("gfortran", ["-fsyntax-only", "-Wall", "-Wextra", "-I", subDir, "-J", subDir, fp], {
      encoding: "utf8",
    });
    if (res.status !== 0) allOk = false;
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
    if (out) outputs.push(out);
  }
  return { ok: allOk, output: outputs.join("\n") };
}

describe("@modelscript/fortran Differential GFortran Parity Suite", () => {
  before(() => {
    fs.mkdirSync(TMP_DIR, { recursive: true });
  });

  after(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  test("1. Undeclared variable under IMPLICIT NONE (M4070 vs gfortran)", () => {
    const src = `subroutine s(x)
  implicit none
  real, intent(in) :: x
  if (x > 0.0) then
    y = x + 1.0
  end if
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject undeclared 'y'");
    assert.ok(gf.output.includes("no IMPLICIT type"), `Unexpected gfortran output: ${gf.output}`);

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4070 && d.message.includes("'y'")),
      "ModelScript should emit M4070 for 'y'",
    );
  });

  test("2. Type mismatch in assignment and binary expression (M4086 vs gfortran)", () => {
    const src = `subroutine s()
  implicit none
  integer :: i
  logical :: flag
  character(len=8) :: msg
  msg = 'hello'
  i = msg
  flag = i
  if (flag) then
    i = 1
  end if
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject CHARACTER/LOGICAL to INTEGER assignment");
    assert.ok(gf.output.includes("Cannot convert"), `Unexpected gfortran output: ${gf.output}`);

    const diags = lintFortranSource(src);
    const m4086 = diags.filter((d) => d.code === 4086);
    assert.ok(m4086.length >= 2, `Expected >= 2 M4086 type mismatch diagnostics, got ${JSON.stringify(diags)}`);
  });

  test("3. Unused local variable warning (M4087 vs gfortran -Wall)", () => {
    const src = `subroutine s(x, y)
  implicit none
  real, intent(in) :: x
  real, intent(out) :: y
  real :: unused_tmp
  y = x * 2.0
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, true, "Unused variable is a warning, not a compilation error");
    assert.ok(gf.output.includes("Unused variable") && gf.output.includes("unused_tmp"));

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4087 && d.severity === "warning" && d.message.includes("'unused_tmp'")),
      `Expected M4087 warning for unused_tmp, got ${JSON.stringify(diags)}`,
    );
  });

  test("4. Duplicate variable declaration in same unit scope (M4088 vs gfortran)", () => {
    const src = `subroutine s()
  implicit none
  integer :: a
  real :: a
  a = 1
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject duplicate declaration of 'a'");

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4088 && d.message.includes("'a'")),
      `Expected M4088 for duplicate 'a', got ${JSON.stringify(diags)}`,
    );
  });

  test("5. INTENT(IN) dummy argument mutation (M4081 vs gfortran)", () => {
    const src = `subroutine s(k)
  implicit none
  integer, intent(in) :: k
  k = 5
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject modifying INTENT(IN) 'k'");
    assert.ok(gf.output.includes("INTENT(IN)"));

    const diags = lintFortranSource(src);
    assert.ok(diags.some((d) => d.code === 4081 && d.message.includes("'k'")));
  });

  test("6. Nested DO-loop index mutation (M4075 vs gfortran)", () => {
    const src = `subroutine s(n)
  implicit none
  integer, intent(in) :: n
  integer :: i, j, acc
  acc = 0
  do i = 1, n
    do j = 1, n
      i = i + 1
      acc = acc + j
    end do
  end do
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject mutating outer DO variable 'i' inside nested loop");

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4075 && d.message.includes("'i'")),
      `Expected M4075 for mutating outer DO var 'i', got ${JSON.stringify(diags)}`,
    );
  });

  test("7. PURE procedure I/O and INTENT violation (M4089 vs gfortran)", () => {
    const src = `pure function bad_pure(x) result(r)
  implicit none
  real, intent(inout) :: x
  real :: r
  print *, x
  r = x * 2.0
end function bad_pure
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject PRINT and non-INTENT(IN) in PURE function");

    const diags = lintFortranSource(src);
    const m4089 = diags.filter((d) => d.code === 4089);
    assert.ok(m4089.length >= 2, `Expected >= 2 M4089 violations, got ${JSON.stringify(diags)}`);
  });

  test("8. CALL argument count mismatch against same-file subroutine (M4090 vs gfortran)", () => {
    const src = `module m
  implicit none
contains
  subroutine callee(a, b, c)
    real, intent(in) :: a, b
    real, intent(out) :: c
    c = a + b
  end subroutine callee

  subroutine caller(x)
    real, intent(in) :: x
    call callee(x)
  end subroutine caller
end module m
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject missing arguments in CALL callee(x)");

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4090 && d.message.includes("'callee'")),
      `Expected M4090 for CALL callee(x), got ${JSON.stringify(diags)}`,
    );
  });

  test("9. END SUBROUTINE identifier mismatch (M4080 vs gfortran)", () => {
    const src = `subroutine alpha(x)
  implicit none
  real, intent(inout) :: x
  x = x + 1.0
end subroutine beta
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject mismatched END SUBROUTINE name");

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4080 && d.message.includes("'alpha'") && d.message.includes("'beta'")),
      `Expected M4080 for alpha vs beta, got ${JSON.stringify(diags)}`,
    );
  });

  test("10. Unclosed block structure (M4083 vs gfortran)", () => {
    const src = `subroutine s(x)
  implicit none
  real, intent(inout) :: x
  if (x > 0.0) then
    x = 1.0
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject unclosed IF block");

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4083),
      `Expected M4083 for unclosed IF, got ${JSON.stringify(diags)}`,
    );
    const lspDiags = validateFortran(src);
    assert.ok(
      lspDiags.some((d) => d.code === "M4083"),
      "validateFortran should surface M4083",
    );
  });

  test("11. Syntax error in statement (M4082 vs gfortran)", () => {
    const src = `subroutine s()
  implicit none
  integer :: x
  x = 1 + * 2
end subroutine s
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, false, "gfortran should reject '1 + * 2'");

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4082),
      `Expected M4082 for syntax error, got ${JSON.stringify(diags)}`,
    );
    const lspDiags = validateFortran(src);
    assert.ok(
      lspDiags.some((d) => d.code === "M4082"),
      "validateFortran should surface M4082",
    );
  });

  test("12. Unassigned INTENT(OUT) per-unit scoped (M4091 vs gfortran -Wunused-dummy-argument)", () => {
    const src = `module m
  implicit none
contains
  subroutine set_a(a)
    real, intent(out) :: a
    a = 1.0
  end subroutine set_a

  subroutine miss_b(b)
    real, intent(out) :: b
  end subroutine miss_b
end module m
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, true);
    assert.ok(gf.output.includes("Dummy argument") || gf.output.includes("'b'"));

    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4091 && d.message.includes("'b'")),
      `Expected M4091 for unassigned 'b', got ${JSON.stringify(diags)}`,
    );
    assert.equal(diags.filter((d) => d.code === 4091).length, 1, "Should only flag 'b' in miss_b, not 'a' in set_a");
  });

  test("13. Valid modern Fortran with &, 0:10 / -5:5 bounds, TYPE, SELECT CASE, PRINT, IF(ALLOCATED), RETURN in IF -> zero false positives", () => {
    const src = `module geom_mod
  implicit none (type, external)
  type :: point2d
    real(8) :: x, y
  end type point2d
contains
  pure function norm2_sq(p) result(res)
    type(point2d), intent(in) :: p
    real(8) :: res
    res = p%x**2 + p%y**2
  end function norm2_sq

  subroutine compute(n, a_in, b_in, &
      res_out)
    integer, intent(in) :: n
    real(8), intent(in) :: a_in, b_in
    real(8), intent(out) :: res_out
    real(8) :: zero_based(0:10), neg_bounds(-5:5)
    real(8), allocatable :: work(:)
    type(point2d) :: pt
    integer :: idx

    zero_based = 0.0d0
    neg_bounds = 1.0_8
    if (n <= 0) then
      res_out = 0.0d0
      return
    end if

    if (.not. allocated(work)) then
      allocate(work(n))
    end if
    do idx = 1, n
      work(idx) = a_in + b_in
    end do

    pt%x = zero_based(0) + neg_bounds(-5)
    pt%y = norm2_sq(pt)
    select case (n)
    case (1)
      res_out = pt%y
    case (2:10)
      res_out = work(1) + pt%y
    case default
      print *, 'n =', n
      res_out = pt%x
    end select

    if (allocated(work)) deallocate(work)
  end subroutine compute
end module geom_mod
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, true, `gfortran rejected valid modern Fortran:\n${gf.output}`);
    assert.equal(gf.output.trim(), "", `Expected zero gfortran warnings, got:\n${gf.output}`);

    const lintDiags = lintFortranSource(src);
    assert.deepEqual(lintDiags, [], `Expected 0 lint diagnostics, got: ${JSON.stringify(lintDiags)}`);

    const memChecks = analyzeFortranMemoryAndContracts(src).filter(
      (c) => c.verdict === "definite_bug" || c.verdict === "potential_bug",
    );
    assert.deepEqual(memChecks, [], `Expected 0 memory/contract false positives, got: ${JSON.stringify(memChecks)}`);

    const lspDiags = validateFortran(src).filter((d) => d.severity === 1);
    assert.deepEqual(lspDiags, [], `Expected 0 LSP errors, got: ${JSON.stringify(lspDiags)}`);
  });

  test("14. Fixed-form column-1 comments, USE ONLY/rename, and INTENT(IN) non-aliasing -> zero false positives", () => {
    const src = `module math_helpers
  implicit none
contains
  subroutine add_pair(x, y, z)
    real(8), intent(in) :: x, y
    real(8), intent(out) :: z
    z = x + y
  end subroutine add_pair
end module math_helpers

program main_prog
  use math_helpers, only: sum_pair => add_pair
  implicit none
  real(8), parameter :: val = 3.5d0
  real(8) :: out_z
  call sum_pair(val, val, out_z)
  print *, out_z
end program main_prog
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, true, `gfortran rejected valid USE ONLY + INTENT(IN) non-aliasing:\n${gf.output}`);
    assert.equal(gf.output.trim(), "", `Expected zero gfortran warnings, got:\n${gf.output}`);

    const lintDiags = lintFortranSource(src);
    assert.deepEqual(lintDiags, [], `Expected 0 lint diagnostics, got: ${JSON.stringify(lintDiags)}`);

    const memChecks = analyzeFortranMemoryAndContracts(src).filter(
      (c) => c.verdict === "definite_bug" || c.verdict === "potential_bug",
    );
    assert.deepEqual(
      memChecks,
      [],
      `Expected 0 alias false positives on INTENT(IN), got: ${JSON.stringify(memChecks)}`,
    );
  });

  test("15. Fixed-form C/*/c comments & #STORAGE directive parsed with zero regex", () => {
    const src = `C Fixed-form banner comment
* Another comment line
#STORAGE REAL:2 INTEGER:1
      SUBROUTINE FOO(X)
        REAL, INTENT(IN) :: X
        STORF(3) = X
      END SUBROUTINE FOO
`;
    const diags = lintFortranSource(src);
    assert.ok(
      diags.some((d) => d.code === 4073 && d.message.includes("STORF(3)")),
      `Expected M4073 from #STORAGE REAL:2, got ${JSON.stringify(diags)}`,
    );
    assert.equal(
      diags.filter((d) => d.code === 4082 || d.code === 4083).length,
      0,
      "Fixed-form C/* comments and #STORAGE directives should not cause syntax errors",
    );
  });

  test("16. M4093: CALL and FUNCTION argument type and rank mismatch vs gfortran", () => {
    const badSrc = `module sig_mod
  implicit none
contains
  subroutine takes_real_vec(v, n)
    real, intent(in) :: v(:)
    integer, intent(in) :: n
    if (n > 0 .and. v(1) > 0.0) then
      print *, v(1)
    end if
  end subroutine takes_real_vec

  function add_ints(a, b) result(res)
    integer, intent(in) :: a, b
    integer :: res
    res = a + b
  end function add_ints

  subroutine bad_caller()
    integer :: iv(3), k
    real :: scalar_r, mat(2, 2)
    character(len=4) :: s
    iv = 1
    scalar_r = 2.0
    mat = 1.0
    s = 'abcd'
    call takes_real_vec(iv, 3)
    call takes_real_vec(scalar_r, 1)
    call takes_real_vec(mat, 4)
    k = add_ints(s, 2)
    print *, k
  end subroutine bad_caller
end module sig_mod
`;
    const gf = runGfortran(badSrc);
    assert.equal(gf.ok, false, "gfortran should reject type and rank mismatches in CALL/FUNCTION");
    assert.ok(
      gf.output.includes("Type mismatch") || gf.output.includes("Rank mismatch"),
      `Unexpected gfortran output: ${gf.output}`,
    );

    const diags = lintFortranSource(badSrc);
    const m4093 = diags.filter((d) => d.code === 4093);
    assert.ok(m4093.length >= 4, `Expected >= 4 M4093 diagnostics, got ${JSON.stringify(diags)}`);

    const goodSrc = `module sig_ok_mod
  implicit none
contains
  subroutine takes_real_vec(v, n)
    real, intent(in) :: v(:)
    integer, intent(in) :: n
    if (n > 0 .and. v(1) > 0.0) then
      print *, v(1)
    end if
  end subroutine takes_real_vec

  function add_ints(a, b) result(res)
    integer, intent(in) :: a, b
    integer :: res
    res = a + b
  end function add_ints

  subroutine ok_caller()
    real :: mat(2, 2)
    integer :: k
    mat = 1.0
    call takes_real_vec(mat(:, 1), 2)
    k = add_ints(1, 2)
    print *, k
  end subroutine ok_caller
end module sig_ok_mod
`;
    const gfOk = runGfortran(goodSrc);
    assert.equal(gfOk.ok, true, `gfortran rejected valid calls:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");
    assert.deepEqual(lintFortranSource(goodSrc), []);
  });

  test("17. M4094: whole-array shape conformance on assignments and binary ops vs gfortran", () => {
    const badSrc = `subroutine shape_bugs()
  implicit none
  real :: a(3), b(4), c(3), m(2, 3), v(6)
  a = 1.0
  b = 2.0
  v = 3.0
  a = b
  c = a + b
  a(1:2) = b(1:3)
  m = v
  print *, c(1), m(1, 1)
end subroutine shape_bugs
`;
    const gf = runGfortran(badSrc);
    assert.equal(gf.ok, false, "gfortran should reject incompatible array shapes/ranks");
    assert.ok(
      gf.output.includes("Incompatible") || gf.output.includes("Different shape"),
      `Unexpected gfortran output: ${gf.output}`,
    );

    const diags = lintFortranSource(badSrc);
    const m4094 = diags.filter((d) => d.code === 4094);
    assert.ok(m4094.length >= 4, `Expected >= 4 M4094 diagnostics, got ${JSON.stringify(diags)}`);

    const goodSrc = `subroutine shape_ok()
  implicit none
  real :: a(0:10), b(-5:5), c(11)
  a = 1.0
  b = 2.0
  c = a + b
  c(1:3) = a(0:2) + 5.0
  print *, c(1)
end subroutine shape_ok
`;
    const gfOk = runGfortran(goodSrc);
    assert.equal(gfOk.ok, true, `gfortran rejected valid array conformance:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");
    assert.deepEqual(lintFortranSource(goodSrc), []);
  });

  test("18. M4095: derived-type component validation, EXTENDS, and type propagation vs gfortran", () => {
    const badSrc = `module dt_mod
  implicit none
  type :: point2d
    real :: x, y
    character(len=16) :: label
  end type point2d

  type, extends(point2d) :: point3d
    real :: z
  end type point3d
contains
  subroutine use_types()
    type(point2d) :: p2
    type(point3d) :: p3
    real :: r
    p2%x = 1.0
    p2%y = 2.0
    p2%label = 'origin'
    p2%missing_w = 3.0
    r = p2%unknown_f
    p3%x = 1.0
    p3%z = 4.0
    p3%bad_comp = 5.0
    p2%x = p2%label
    print *, r, p3%x, p3%z
  end subroutine use_types
end module dt_mod
`;
    const gf = runGfortran(badSrc);
    assert.equal(gf.ok, false, "gfortran should reject unknown derived-type components and type mismatch");
    assert.ok(gf.output.includes("not a member of"), `Unexpected gfortran output: ${gf.output}`);

    const diags = lintFortranSource(badSrc);
    const m4095 = diags.filter((d) => d.code === 4095);
    assert.equal(m4095.length, 3, `Expected 3 M4095 diagnostics, got ${JSON.stringify(diags)}`);
    assert.ok(m4095.some((d) => d.message.includes("'missing_w'")));
    assert.ok(m4095.some((d) => d.message.includes("'unknown_f'")));
    assert.ok(m4095.some((d) => d.message.includes("'bad_comp'")));
    assert.ok(
      diags.some((d) => d.code === 4086),
      `Expected M4086 from component type propagation (p2%x = p2%label), got ${JSON.stringify(diags)}`,
    );
  });

  test("19. M4096: explicit and generic INTERFACE signature validation vs gfortran", () => {
    const badSrc = `program iface_test
  implicit none
  interface
    subroutine ext_sub(x, k)
      real, intent(in) :: x
      integer, intent(out) :: k
    end subroutine ext_sub
  end interface

  interface scale_it
    subroutine scale_real(x)
      real, intent(inout) :: x
    end subroutine scale_real
    subroutine scale_int(k)
      integer, intent(inout) :: k
    end subroutine scale_int
  end interface scale_it

  real :: rx
  integer :: ik
  character(len=4) :: ch
  rx = 1.5
  ik = 2
  ch = 'test'
  call ext_sub(rx, ik)
  call scale_it(rx)
  call scale_it(ik)
  call ext_sub(ik, ik)
  call ext_sub(rx)
  call scale_it(ch)
  print *, ik, rx
end program iface_test
`;
    const gf = runGfortran(badSrc);
    assert.equal(gf.ok, false, "gfortran should reject INTERFACE signature mismatches");

    const diags = lintFortranSource(badSrc);
    const m4096 = diags.filter((d) => d.code === 4096);
    const m4100 = diags.filter((d) => d.code === 4100);
    assert.equal(m4096.length, 2, `Expected 2 M4096 diagnostics, got ${JSON.stringify(diags)}`);
    assert.equal(m4100.length, 1, `Expected 1 M4100 diagnostic for generic scale_it(ch), got ${JSON.stringify(diags)}`);
  });

  test("20. M4097: REAL/DOUBLE PRECISION DO-loop variable warning vs gfortran -Wall", () => {
    const src = `subroutine real_do()
  implicit none
  real :: x, acc
  double precision :: d
  acc = 0.0
  do x = 1.0, 5.0
    acc = acc + x
  end do
  do d = 1.0d0, 3.0d0
    acc = acc + real(d)
  end do
  print *, acc
end subroutine real_do
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, true, "REAL DO loop variable is a warning in gfortran");
    assert.ok(gf.output.includes("Deleted feature: Loop variable"), `Unexpected gfortran output: ${gf.output}`);

    const diags = lintFortranSource(src);
    const m4097 = diags.filter((d) => d.code === 4097 && d.severity === "warning");
    assert.equal(m4097.length, 2, `Expected 2 M4097 warnings for 'x' and 'd', got ${JSON.stringify(diags)}`);
  });

  test("21. M4098: missing FUNCTION return assignment warning vs gfortran -Wall", () => {
    const src = `module fn_res_mod
  implicit none
contains
  function fn_unset_name(x)
    real, intent(in) :: x
    real :: fn_unset_name
    real :: tmp
    tmp = x + 1.0
    print *, tmp
  end function fn_unset_name

  function fn_unset_res(x) result(r)
    real, intent(in) :: x
    real :: r
    if (x > 0.0) print *, x
  end function fn_unset_res

  function fn_ok(x) result(r)
    real, intent(in) :: x
    real :: r
    r = x * 2.0
  end function fn_ok
end module fn_res_mod
`;
    const gf = runGfortran(src);
    assert.equal(gf.ok, true, "Unset function return value is a warning (-Wreturn-type)");
    assert.ok(gf.output.includes("not set"), `Unexpected gfortran output: ${gf.output}`);

    const diags = lintFortranSource(src);
    const m4098 = diags.filter((d) => d.code === 4098 && d.severity === "warning");
    assert.equal(m4098.length, 2, `Expected 2 M4098 warnings, got ${JSON.stringify(diags)}`);
    assert.ok(m4098.some((d) => d.message.includes("'fn_unset_name'")));
    assert.ok(m4098.some((d) => d.message.includes("'fn_unset_res'") && d.message.includes("'r'")));
  });

  test("22. Fixed-form F77 col-6 continuations, col 73+ truncation, and 1:1 origMap vs gfortran -ffixed-form", () => {
    const validFixed = [
      "C     Fixed-form F77 subroutine with col-6 continuations and seq nums",
      "      SUBROUTINE COMPUTE_FIXED(A_IN, B_IN,                                00010000",
      "C     Comment line inside continuation",
      "     +                         C_OUT)                                   00020000",
      "      IMPLICIT NONE                                                     00030000",
      "      REAL, INTENT(IN) :: A_IN, B_IN                                    00040000",
      "      REAL, INTENT(OUT) :: C_OUT                                        00050000",
      "      C_OUT = A_IN +                                                    00060000",
      "     1        B_IN * 2.0                                                00070000",
      "      RETURN                                                            00080000",
      "      END SUBROUTINE COMPUTE_FIXED                                      00090000",
      "",
    ].join("\n");

    const gfOk = runGfortran(validFixed, ".f", ["-ffixed-form", "-Wno-line-truncation"]);
    assert.equal(gfOk.ok, true, `gfortran -ffixed-form rejected valid fixed-form:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");

    const norm = normalizeFortranSource(validFixed);
    assert.equal(norm.isFixedForm, true);
    assert.ok(!norm.code.includes("00010000"), "Col 73+ sequence field must be truncated");
    assert.deepEqual(lintFortranSource(validFixed), []);

    // Verify exact 1:1 origMap location when a bug occurs on a col-6 continuation line
    const buggyFixed = [
      "      SUBROUTINE BAD_FIXED(X_IN, Y_OUT)                                 00010000",
      "      IMPLICIT NONE                                                     00020000",
      "      REAL, INTENT(IN) :: X_IN                                          00030000",
      "      REAL, INTENT(OUT) :: Y_OUT                                        00040000",
      "      Y_OUT = X_IN +                                                    00050000",
      "     &        UNDECL_VAR                                                00060000",
      "      END SUBROUTINE BAD_FIXED                                          00070000",
      "",
    ].join("\n");

    const gfBad = runGfortran(buggyFixed, ".f", ["-ffixed-form"]);
    assert.equal(gfBad.ok, false);
    const diags = lintFortranSource(buggyFixed, { fixedForm: true });
    const m4070 = diags.find((d) => d.code === 4070 && d.message.includes("'UNDECL_VAR'"));
    assert.ok(m4070, `Expected M4070 for UNDECL_VAR on col-6 continuation, got ${JSON.stringify(diags)}`);
    assert.equal(m4070.line, 6, "Diagnostic line must map back to original line 6");
    assert.equal(m4070.column, 15, "Diagnostic column must map back to original col 15");
    assert.equal(buggyFixed.slice(m4070.startOffset, m4070.endOffset), "UNDECL_VAR");
  });

  test("23. Cross-file MODULE/USE resolution in lintFortranWorkspace vs gfortran", () => {
    const typesMod = `module types_mod
  implicit none
  type :: vec2_t
    real :: x, y
  end type vec2_t
  real :: shared_buf(4)
end module types_mod
`;
    const opsMod = `module ops_mod
  use types_mod
  implicit none
contains
  subroutine scale_vec(v, factor, out_len)
    type(vec2_t), intent(in) :: v
    real, intent(in) :: factor
    real, intent(out) :: out_len
    out_len = factor * (v%x + v%y)
  end subroutine scale_vec

  function dot_vec(a, b) result(res)
    type(vec2_t), intent(in) :: a, b
    real :: res
    res = a%x * b%x + a%y * b%y
  end function dot_vec
end module ops_mod
`;
    const validMain = `program valid_main
  use types_mod
  use ops_mod
  implicit none
  type(vec2_t) :: p1, p2
  real :: len_out, dp
  p1%x = 1.0
  p1%y = 2.0
  p2%x = 3.0
  p2%y = 4.0
  shared_buf = 0.0
  call scale_vec(p1, 2.0, len_out)
  dp = dot_vec(p1, p2) + shared_buf(1)
  print *, len_out, dp
end program valid_main
`;

    const gfValid = runGfortranMulti([
      { name: "types_mod.f90", source: typesMod },
      { name: "ops_mod.f90", source: opsMod },
      { name: "valid_main.f90", source: validMain },
    ]);
    assert.equal(gfValid.ok, true, `gfortran rejected valid multi-file workspace:\n${gfValid.output}`);
    assert.equal(gfValid.output.trim(), "");

    const extracted = extractFortranModuleSymbols(opsMod);
    assert.ok(extracted.has("OPS_MOD"));
    assert.ok(extracted.get("OPS_MOD")!.procs.has("SCALE_VEC"));
    assert.equal(extracted.get("OPS_MOD")!.procs.get("SCALE_VEC")!.intents.get("OUT_LEN"), "out");

    const validWorkspaceDiags = lintFortranWorkspace({
      "types_mod.f90": typesMod,
      "ops_mod.f90": opsMod,
      "valid_main.f90": validMain,
    });
    assert.deepEqual(
      validWorkspaceDiags,
      [],
      `Expected 0 workspace diagnostics, got ${JSON.stringify(validWorkspaceDiags)}`,
    );

    const buggyMain = `subroutine buggy_main(locked_val)
  use types_mod
  use ops_mod
  implicit none
  type(vec2_t) :: p1
  real, intent(in) :: locked_val
  real :: bad_buf(3), res
  p1%x = 1.0
  p1%y = 2.0
  p1%z = 3.0
  bad_buf = shared_buf
  call scale_vec(p1, 2, locked_val)
  res = dot_vec(p1, 5.0)
  print *, bad_buf(1), res
end subroutine buggy_main
`;
    const gfBuggy = runGfortranMulti([
      { name: "types_mod.f90", source: typesMod },
      { name: "ops_mod.f90", source: opsMod },
      { name: "buggy_main.f90", source: buggyMain },
    ]);
    assert.equal(gfBuggy.ok, false, "gfortran should catch cross-file component, shape, type, and INTENT errors");

    const wsDiags = lintFortranWorkspace({
      "types_mod.f90": typesMod,
      "ops_mod.f90": opsMod,
      "buggy_main.f90": buggyMain,
    });
    const mainCodes = new Set(wsDiags.filter((d) => d.uri === "buggy_main.f90").map((d) => d.code));
    assert.ok(mainCodes.has("M4095"), `Expected cross-file M4095 for p1%z, got ${JSON.stringify(wsDiags)}`);
    assert.ok(
      mainCodes.has("M4094"),
      `Expected cross-file M4094 for bad_buf = shared_buf, got ${JSON.stringify(wsDiags)}`,
    );
    assert.ok(
      mainCodes.has("M4093"),
      `Expected cross-file M4093 for arg type mismatch, got ${JSON.stringify(wsDiags)}`,
    );
    assert.ok(
      mainCodes.has("M4081"),
      `Expected cross-file M4081 for INTENT(IN) locked_val, got ${JSON.stringify(wsDiags)}`,
    );
  });

  test("24. M4099: keyword arguments and OPTIONAL dummy arguments vs gfortran", () => {
    const goodSrc = `module kw_ok_mod
  implicit none
contains
  subroutine configure(a, b, opt_scale)
    real, intent(in) :: a, b
    real, intent(in), optional :: opt_scale
    real :: s
    s = a + b
    if (present(opt_scale)) s = s * opt_scale
    print *, s
  end subroutine configure

  subroutine run_ok()
    call configure(b=2.0, a=1.0)
    call configure(1.0, opt_scale=3.0, b=2.0)
    call configure(1.0, 2.0)
  end subroutine run_ok
end module kw_ok_mod
`;
    const gfOk = runGfortran(goodSrc);
    assert.equal(gfOk.ok, true, `gfortran rejected valid keyword/optional calls:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");
    assert.deepEqual(lintFortranSource(goodSrc), []);

    const badSrc = `module kw_bad_mod
  implicit none
contains
  subroutine configure(a, b, opt_scale)
    real, intent(in) :: a, b
    real, intent(in), optional :: opt_scale
    real :: s
    s = a + b
    if (present(opt_scale)) s = s * opt_scale
    print *, s
  end subroutine configure

  subroutine run_bad()
    call configure(a=1.0, unknown_kw=2.0)
    call configure(a=1.0, a=2.0, b=3.0)
    call configure(a=1.0, 2.0)
    call configure(a=1.0, opt_scale=2.0)
  end subroutine run_bad
end module kw_bad_mod
`;
    const gfBad = runGfortran(badSrc);
    assert.equal(
      gfBad.ok,
      false,
      "gfortran should reject unknown/duplicate/positional-after-keyword/missing required args",
    );
    const diags = lintFortranSource(badSrc);
    const m4099 = diags.filter((d) => d.code === 4099);
    assert.equal(m4099.length, 4, `Expected 4 M4099 diagnostics, got ${JSON.stringify(diags)}`);
  });

  test("25. M4100: generic INTERFACE MODULE PROCEDURE and OPERATOR(+) overload resolution vs gfortran", () => {
    const goodSrc = `module vec_ops_mod
  implicit none
  type :: vec2
    real :: x, y
  end type vec2

  interface scale_any
    module procedure scale_i, scale_r
  end interface scale_any

  interface operator(+)
    module procedure add_vec2
  end interface operator(+)
contains
  subroutine scale_i(k)
    integer, intent(inout) :: k
    k = k * 2
  end subroutine scale_i

  subroutine scale_r(x)
    real, intent(inout) :: x
    x = x * 2.0
  end subroutine scale_r

  function add_vec2(a, b) result(res)
    type(vec2), intent(in) :: a, b
    type(vec2) :: res
    res%x = a%x + b%x
    res%y = a%y + b%y
  end function add_vec2

  subroutine ok_user()
    type(vec2) :: v1, v2, v3
    integer :: n
    real :: r
    n = 3
    r = 1.5
    v1%x = 1.0; v1%y = 2.0
    v2%x = 3.0; v2%y = 4.0
    call scale_any(n)
    call scale_any(r)
    v3 = v1 + v2
    print *, n, r, v3%x, v3%y
  end subroutine ok_user
end module vec_ops_mod
`;
    const gfOk = runGfortran(goodSrc);
    assert.equal(gfOk.ok, true, `gfortran rejected valid generic/operator overloads:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");
    assert.deepEqual(lintFortranSource(goodSrc), []);

    const badSrc = `module vec_ops_bad_mod
  implicit none
  type :: vec2
    real :: x, y
  end type vec2

  interface scale_any
    module procedure scale_i, scale_r
  end interface scale_any

  interface operator(+)
    module procedure add_vec2
  end interface operator(+)
contains
  subroutine scale_i(k)
    integer, intent(inout) :: k
    k = k * 2
  end subroutine scale_i

  subroutine scale_r(x)
    real, intent(inout) :: x
    x = x * 2.0
  end subroutine scale_r

  function add_vec2(a, b) result(res)
    type(vec2), intent(in) :: a, b
    type(vec2) :: res
    res%x = a%x + b%x
    res%y = a%y + b%y
  end function add_vec2

  subroutine bad_user()
    type(vec2) :: v1, v3
    character(len=4) :: msg
    msg = 'nope'
    v1%x = 1.0; v1%y = 2.0
    call scale_any(msg)
    v3 = v1 + 5
    print *, v3%x
  end subroutine bad_user
end module vec_ops_bad_mod
`;
    const gfBad = runGfortran(badSrc);
    assert.equal(gfBad.ok, false, "gfortran should reject unmatched generic/operator calls");
    const diags = lintFortranSource(badSrc);
    const m4100 = diags.filter((d) => d.code === 4100);
    assert.equal(m4100.length, 2, `Expected 2 M4100 diagnostics, got ${JSON.stringify(diags)}`);
  });

  test("26. M4101: type-bound PROCEDURE calls, EXTENDS inheritance, and ABSTRACT instantiation vs gfortran", () => {
    const badSrc = `module shapes_bad_mod
  implicit none
  type, abstract :: shape_t
    real :: area_val
  contains
    procedure(calc_iface), deferred :: area
  end type shape_t

  abstract interface
    function calc_iface(this) result(a)
      import :: shape_t
      class(shape_t), intent(in) :: this
      real :: a
    end function calc_iface
  end interface

  type, extends(shape_t) :: rect_t
    real :: w, h
  contains
    procedure :: area => rect_area
    procedure :: scale => rect_scale
  end type rect_t
contains
  function rect_area(this) result(a)
    class(rect_t), intent(in) :: this
    real :: a
    a = this%w * this%h
  end function rect_area

  subroutine rect_scale(this, factor)
    class(rect_t), intent(inout) :: this
    real, intent(in) :: factor
    this%w = this%w * factor
    this%h = this%h * factor
  end subroutine rect_scale

  subroutine test_bad()
    type(shape_t) :: bad_abs
    type(rect_t) :: r
    real :: a
    r%w = 2.0
    r%h = 3.0
    r%area_val = 6.0
    a = r%area()
    call r%missing_method()
    call r%scale(2, 3)
    bad_abs%area_val = a
    print *, bad_abs%area_val
  end subroutine test_bad
end module shapes_bad_mod
`;
    const gfBad = runGfortran(badSrc);
    assert.equal(gfBad.ok, false, "gfortran should reject ABSTRACT instantiation and invalid type-bound calls");
    const diags = lintFortranSource(badSrc);
    const m4101 = diags.filter((d) => d.code === 4101);
    assert.ok(m4101.length >= 3, `Expected >= 3 M4101 diagnostics, got ${JSON.stringify(diags)}`);
  });

  test("27. M4102: BIND(C) procedure interoperability warnings vs gfortran -Wc-binding-type", () => {
    const badSrc = `module c_interop_mod
  use iso_c_binding
  implicit none
contains
  subroutine ok_c(x, n) bind(c, name="ok_c_fn")
    real(c_double), intent(in), value :: x
    integer(c_int), intent(out) :: n
    if (x > 0.0_c_double) then
      n = 1_c_int
    else
      n = 0_c_int
    end if
  end subroutine ok_c

  subroutine bad_c(arr, ptr, str) bind(c)
    integer(c_int), allocatable, intent(inout) :: arr(:)
    integer(c_int), pointer, intent(in) :: ptr
    character(len=*), intent(in) :: str
    if (allocated(arr) .and. associated(ptr)) then
      arr(1) = ptr + len(str)
    end if
  end subroutine bad_c
end module c_interop_mod
`;
    const gf = runGfortran(badSrc);
    assert.equal(gf.ok, true, `BIND(C) interoperability issues are warnings in gfortran:\n${gf.output}`);
    assert.ok(
      gf.output.includes("may not be C interoperable"),
      `Expected -Wc-binding-type warning, got:\n${gf.output}`,
    );

    const diags = lintFortranSource(badSrc);
    const m4102 = diags.filter((d) => d.code === 4102 && d.severity === "warning");
    assert.equal(m4102.length, 3, `Expected 3 M4102 warnings (arr, ptr, str), got ${JSON.stringify(diags)}`);
  });

  test("28. M4103: DO CONCURRENT purity and side-effect check vs gfortran", () => {
    const goodSrc = `module dc_ok_mod
  implicit none
contains
  pure function sq(x) result(y)
    real, intent(in) :: x
    real :: y
    y = x * x
  end function sq

  subroutine dc_ok(a, n)
    integer, intent(in) :: n
    real, intent(inout) :: a(n)
    integer :: i
    do concurrent (i = 1:n, a(i) > 0.0)
      a(i) = sq(a(i))
    end do
  end subroutine dc_ok
end module dc_ok_mod
`;
    const gfOk = runGfortran(goodSrc);
    assert.equal(gfOk.ok, true, `gfortran rejected valid DO CONCURRENT:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");
    assert.deepEqual(lintFortranSource(goodSrc), []);

    const badSrc = `module dc_bad_mod
  implicit none
contains
  subroutine impure_helper(x)
    real, intent(inout) :: x
    print *, x
  end subroutine impure_helper

  subroutine dc_bad(a, n)
    integer, intent(in) :: n
    real, intent(inout) :: a(n)
    integer :: i
    do concurrent (i = 1:n)
      call impure_helper(a(i))
      print *, i
      if (i < 0) return
      if (i < -1) stop
    end do
  end subroutine dc_bad
end module dc_bad_mod
`;
    const gfBad = runGfortran(badSrc);
    assert.equal(gfBad.ok, false, "gfortran should reject RETURN/STOP/impure CALL in DO CONCURRENT");
    const diags = lintFortranSource(badSrc);
    const m4103 = diags.filter((d) => d.code === 4103);
    assert.equal(
      m4103.length,
      4,
      `Expected 4 M4103 diagnostics (impure_helper, print, return, stop), got ${JSON.stringify(diags)}`,
    );
  });

  test("29. M4104: COMMON block byte-size layout mismatch warning vs gfortran -Wall", () => {
    const okSrc = `subroutine c_ok1()
  implicit none
  real :: a, b
  common /shared_ok/ a, b
  a = 1.0
  b = 2.0
end subroutine c_ok1

subroutine c_ok2()
  implicit none
  real(8) :: d
  common /shared_ok/ d
  d = 3.0d0
end subroutine c_ok2
`;
    const gfOk = runGfortran(okSrc);
    assert.equal(gfOk.ok, true, `gfortran rejected same-byte-size COMMON:\n${gfOk.output}`);
    assert.equal(gfOk.output.trim(), "");
    assert.deepEqual(lintFortranSource(okSrc), []);

    const badSrc = `subroutine c_bad1()
  implicit none
  integer :: i, j, k
  common /shared_bad/ i, j, k
  i = 1; j = 2; k = 3
end subroutine c_bad1

subroutine c_bad2()
  implicit none
  real :: x, y
  common /shared_bad/ x, y
  x = 1.0; y = 2.0
end subroutine c_bad2
`;
    const gfBad = runGfortran(badSrc);
    assert.equal(gfBad.ok, true, "COMMON size mismatch is a warning in gfortran");
    assert.ok(gfBad.output.includes("shall be of the same size"), `Unexpected gfortran output:\n${gfBad.output}`);
    const diags = lintFortranSource(badSrc);
    const m4104 = diags.filter((d) => d.code === 4104 && d.severity === "warning");
    assert.equal(m4104.length, 1, `Expected 1 M4104 warning, got ${JSON.stringify(diags)}`);
  });

  test("30. Clean F2003/2008/2018 OOP: CLASS(*), EXTENDS, GENERIC, SELECT TYPE, SUBMODULE, DO CONCURRENT, BIND(C), SYNC/CODIMENSION -> zero false positives", () => {
    const oopSrc = `module poly_shapes_mod
  use iso_c_binding
  implicit none

  type, abstract :: base_shape
    real :: tag
  contains
    procedure(get_val_iface), deferred :: get_val
  end type base_shape

  abstract interface
    pure function get_val_iface(self) result(v)
      import :: base_shape
      class(base_shape), intent(in) :: self
      real :: v
    end function get_val_iface
  end interface

  type, extends(base_shape) :: box_shape
    real :: side
  contains
    procedure :: get_val => box_get_val
    procedure :: set_side_r
    procedure :: set_side_i
    generic :: set_side => set_side_r, set_side_i
  end type box_shape

  interface
    module subroutine external_step(k)
      integer, intent(inout) :: k
    end subroutine external_step
  end interface
contains
  pure function box_get_val(self) result(v)
    class(box_shape), intent(in) :: self
    real :: v
    v = self%side + self%tag
  end function box_get_val

  subroutine set_side_r(self, s)
    class(box_shape), intent(inout) :: self
    real, intent(in) :: s
    self%side = s
  end subroutine set_side_r

  subroutine set_side_i(self, s)
    class(box_shape), intent(inout) :: self
    integer, intent(in) :: s
    self%side = real(s)
  end subroutine set_side_i

  subroutine inspect_any(item)
    class(*), intent(in) :: item
    select type (item)
    type is (integer)
      print *, item + 1
    class is (box_shape)
      print *, item%side, item%get_val()
    class default
      print *, 'other'
    end select
  end subroutine inspect_any

  function c_identity(val) result(res) bind(c, name="c_identity")
    real(c_double), intent(in), value :: val
    real(c_double) :: res
    res = val
  end function c_identity
end module poly_shapes_mod

submodule (poly_shapes_mod) poly_shapes_impl
contains
  module procedure external_step
    k = k + 1
  end procedure external_step
end submodule poly_shapes_impl

program oop_driver
  use poly_shapes_mod
  implicit none
  type(box_shape) :: b
  class(base_shape), allocatable :: poly
  real :: arr(4)
  integer, codimension[*] :: co_val
  integer :: i, step_k

  b%tag = 1.0
  call b%set_side(2)
  call b%set_side(3.5)
  allocate(poly, source=b)
  call inspect_any(b)
  call inspect_any(42)
  step_k = 0
  call external_step(step_k)
  do concurrent (i = 1:4)
    arr(i) = real(i) * b%get_val()
  end do
  co_val = step_k
  sync all
  sync images(*)
  print *, arr(1), poly%get_val(), c_identity(1.0_c_double), co_val
  deallocate(poly)
end program oop_driver
`;
    const gf = runGfortran(oopSrc, ".f90", ["-fcoarray=single"]);
    assert.equal(gf.ok, true, `gfortran rejected valid F2003/2008/2018 OOP:\n${gf.output}`);
    assert.equal(gf.output.trim(), "", `Expected zero gfortran warnings, got:\n${gf.output}`);

    const diags = lintFortranSource(oopSrc);
    assert.deepEqual(
      diags,
      [],
      `Expected 0 ModelScript diagnostics on valid F2003/2008/2018 OOP, got: ${JSON.stringify(diags)}`,
    );
  });
});
