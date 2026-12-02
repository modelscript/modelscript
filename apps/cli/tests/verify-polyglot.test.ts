// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { Verify } from "../src/commands/verify.js";

describe("CLI msx verify standalone polyglot formal verification", () => {
  test("verifies .c, .f90, .v, .st, and .vhd files and emits JSON report diagnostics", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-polyglot");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const cFile = path.join(tmpDir, "list.c");
      const f90File = path.join(tmpDir, "alloc.f90");
      const vFile = path.join(tmpDir, "latch.v");
      const stFile = path.join(tmpDir, "loop.st");
      const vhdFile = path.join(tmpDir, "latch.vhd");
      const reportPath = path.join(tmpDir, "verify-report.json");

      fs.writeFileSync(
        cFile,
        `void remove_node(struct list *l, struct node *target) {
  struct node **p = &l->head;
  while (*p != target)
    p = &(*p)->next;
  *p = target->next;
}
`,
      );
      fs.writeFileSync(
        f90File,
        `SUBROUTINE BAD_ALLOC(N)
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:)
  A(1) = 1.0
END SUBROUTINE BAD_ALLOC
`,
      );
      fs.writeFileSync(
        vFile,
        `module latch_test(input logic en, input logic d, output logic q);
  always_comb begin
    if (en) q = d;
  end
endmodule
`,
      );
      fs.writeFileSync(
        stFile,
        `PROGRAM WatchdogTest
VAR
  running : BOOL := TRUE;
  x : INT := 0;
END_VAR
WHILE running DO
  x := x + 1;
END_WHILE;
END_PROGRAM
`,
      );
      fs.writeFileSync(
        vhdFile,
        `library ieee;
use ieee.std_logic_1164.all;
entity vhd_latch is
  port (en : in std_logic; d : in std_logic; q : out std_logic);
end entity vhd_latch;
architecture rtl of vhd_latch is
begin
  process(en, d)
  begin
    if en = '1' then
      q <= d;
    end if;
  end process;
end architecture rtl;
`,
      );

      await Verify.handler({
        target: undefined,
        paths: [cFile, f90File, vFile, stFile, vhdFile],
        format: "json",
        report: reportPath,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8")) as {
        verified: boolean;
        totalDiagnostics: number;
        files: Array<{ language: string; diagnostics: Array<{ code: string }> }>;
      };

      assert.equal(report.verified, false);
      assert.ok(report.totalDiagnostics >= 5);
      const allCodes = report.files.flatMap((r) => r.diagnostics.map((d) => d.code));
      assert.ok(allCodes.includes("C_VERIFY_NULL_DEREF"), `Missing C_VERIFY_NULL_DEREF in ${JSON.stringify(allCodes)}`);
      assert.ok(
        allCodes.includes("F_VERIFY_USE_AFTER_FREE"),
        `Missing F_VERIFY_USE_AFTER_FREE in ${JSON.stringify(allCodes)}`,
      );
      assert.ok(allCodes.includes("HDL_INFERRED_LATCH"), `Missing HDL_INFERRED_LATCH in ${JSON.stringify(allCodes)}`);
      assert.ok(allCodes.includes("PLC_UNBOUNDED_LOOP"), `Missing PLC_UNBOUNDED_LOOP in ${JSON.stringify(allCodes)}`);
      assert.ok(allCodes.includes("VHDL_INFERRED_LATCH"), `Missing VHDL_INFERRED_LATCH in ${JSON.stringify(allCodes)}`);
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("groups multiple .c files through verifyCWorkspace to catch cross-file division by zero", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-multi-c");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const helperC = path.join(tmpDir, "helper.c");
      const mainC = path.join(tmpDir, "main.c");
      const reportPath = path.join(tmpDir, "multi-c-report.json");

      fs.writeFileSync(
        helperC,
        `int get_zero() {
  return 0;
}
`,
      );
      fs.writeFileSync(
        mainC,
        `void run() {
  int d = get_zero();
  int x = 10 / d;
}
`,
      );

      await Verify.handler({
        target: undefined,
        paths: [helperC, mainC],
        format: "json",
        report: reportPath,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8")) as {
        verified: boolean;
        files: Array<{ file: string; language: string; diagnostics: Array<{ code: string }> }>;
      };

      assert.equal(report.verified, false);
      const mainEntry = report.files.find((f) => f.file.endsWith("main.c"));
      assert.ok(mainEntry, "Expected main.c entry in CLI report");
      assert.ok(
        mainEntry.diagnostics.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO"),
        `Expected C_VERIFY_DIV_BY_ZERO on main.c via cross-file summary, got: ${JSON.stringify(mainEntry.diagnostics)}`,
      );
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("verifies C + Fortran files together through universal verifyPolyglotWorkspace", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-c-fortran");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const fFile = path.join(tmpDir, "fort_zero.f90");
      const cFile = path.join(tmpDir, "c_caller.c");
      const reportPath = path.join(tmpDir, "c-fortran-report.json");

      fs.writeFileSync(
        fFile,
        `real(8) function fort_zero() bind(c, name="fort_zero")
  implicit none
  fort_zero = 0.0
end function fort_zero
`,
      );
      fs.writeFileSync(
        cFile,
        `void caller() {
  double z = fort_zero();
  double y = 5.0 / z;
}
`,
      );

      await Verify.handler({
        target: undefined,
        paths: [fFile, cFile],
        format: "json",
        report: reportPath,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8")) as {
        verified: boolean;
        files: Array<{ file: string; language: string; diagnostics: Array<{ code: string }> }>;
      };

      assert.equal(report.verified, false);
      const cEntry = report.files.find((f) => f.file.endsWith("c_caller.c"));
      assert.ok(cEntry, "Expected c_caller.c entry in CLI report");
      assert.ok(
        cEntry.diagnostics.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO"),
        `Expected C_VERIFY_DIV_BY_ZERO from Fortran fort_zero(), got: ${JSON.stringify(cEntry.diagnostics)}`,
      );
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runs --misra compliance matrix and --compile-commands ingestion via msx verify", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-misra-cc");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const cFile = path.join(tmpDir, "misra_sample.c");
      const ccFile = path.join(tmpDir, "compile_commands.json");
      const reportPath = path.join(tmpDir, "misra-report.json");

      fs.writeFileSync(
        cFile,
        `#define BAD_MACRO(x) x + 1
int fact(int n) {
  if (n <= 1) return 1;
  return n * fact(n - 1);
}
`,
      );
      fs.writeFileSync(
        ccFile,
        JSON.stringify([
          {
            directory: tmpDir,
            file: "misra_sample.c",
            command: "gcc -std=c11 -DFOO=1 -c misra_sample.c",
          },
        ]),
      );

      await Verify.handler({
        target: undefined,
        paths: [],
        compileCommands: ccFile,
        misra: true,
        format: "json",
        report: reportPath,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8")) as {
        verified: boolean;
        files: Array<{
          file: string;
          diagnostics: Array<{ code: string }>;
          misraReport?: {
            tallies: { red: number; orange: number };
            certificateDigest: string;
            proofManifest: { compositeRootHash: string };
          };
        }>;
      };

      assert.equal(report.verified, false);
      const cEntry = report.files[0];
      assert.ok(cEntry?.misraReport, "Expected misraReport on C file");
      assert.ok(cEntry.misraReport.certificateDigest.length > 0);
      assert.ok(cEntry.misraReport.proofManifest.compositeRootHash.length > 0);
      const codes = cEntry.diagnostics.map((d) => d.code);
      assert.ok(codes.includes("MISRA_17_2_RECURSION"), `Expected MISRA_17_2_RECURSION in ${JSON.stringify(codes)}`);
      assert.ok(codes.includes("MISRA_DIR_4_9"), `Expected MISRA_DIR_4_9 in ${JSON.stringify(codes)}`);
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runs Verification Ladder --level 3 --cegar --acsl --proof-manifest across C and Fortran", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-ladder-3");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const cFile = path.join(tmpDir, "ladder.c");
      const fFile = path.join(tmpDir, "helper.f90");
      const reportPath = path.join(tmpDir, "ladder-report.json");
      const manifestPath = path.join(tmpDir, "ladder-manifest.json");

      fs.writeFileSync(
        cFile,
        `/*@ requires x >= 0;
    ensures \\result >= 100;
*/
int bad_contract(int x) {
  int d = 3;
  int r = 0;
  while (d >= 0) {
    r = 100 / d;
    d -= 1;
  }
  return x;
}
`,
      );
      fs.writeFileSync(
        fFile,
        `!@ requires n >= 1
!@ ensures n >= 1
SUBROUTINE OK_SUB(N)
  INTEGER, INTENT(IN) :: N
END SUBROUTINE OK_SUB
`,
      );

      await Verify.handler({
        target: undefined,
        paths: [cFile, fFile],
        level: 3,
        cegar: true,
        acsl: true,
        proofManifest: manifestPath,
        format: "json",
        report: reportPath,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8")) as {
        verified: boolean;
        level: number;
        cegarReport?: { redCount: number };
        acslResults?: unknown[];
        proofManifest?: { compositeRootHash: string; signatureToken: string };
        files: Array<{ file: string; diagnostics: Array<{ code: string }> }>;
      };

      assert.equal(report.verified, false);
      assert.equal(report.level, 3);
      assert.ok(report.cegarReport && report.cegarReport.redCount >= 1);
      assert.ok(report.acslResults && report.acslResults.length >= 1);
      assert.ok(report.proofManifest && report.proofManifest.compositeRootHash.length > 0);
      assert.ok(fs.existsSync(manifestPath), "Expected --proof-manifest output file on disk");
      const diskManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
        compositeRootHash: string;
        signatureToken: string;
      };
      assert.equal(diskManifest.compositeRootHash, report.proofManifest.compositeRootHash);
      const cEntry = report.files.find((f) => f.file.endsWith("ladder.c"));
      assert.ok(cEntry, "Expected ladder.c entry in CLI report");
      const codes = cEntry.diagnostics.map((d) => d.code);
      assert.ok(codes.includes("ACSL_ENSURES_VIOLATION"), `Missing ACSL_ENSURES_VIOLATION in ${JSON.stringify(codes)}`);
      assert.ok(codes.includes("C_VERIFY_DIV_BY_ZERO"), `Missing C_VERIFY_DIV_BY_ZERO in ${JSON.stringify(codes)}`);
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runs --equiv relational equivalence across Fortran and C kernels", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-equiv");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const fRef = path.join(tmpDir, "ref.f90");
      const cGood = path.join(tmpDir, "opt_good.c");
      const cBad = path.join(tmpDir, "opt_bad.c");
      const goodReport = path.join(tmpDir, "equiv-good.json");
      const badReport = path.join(tmpDir, "equiv-bad.json");

      fs.writeFileSync(
        fRef,
        `!@ requires x >= 0
!@ requires x <= 10
REAL FUNCTION f_ref(x)
  REAL, INTENT(IN) :: x
  f_ref = 2 * x + 1
END FUNCTION f_ref
`,
      );
      fs.writeFileSync(
        cGood,
        `/*@ requires x >= 0 && x <= 10; */
double c_opt(double x) {
  return 2.00001 * x + 1.0;
}
`,
      );
      fs.writeFileSync(
        cBad,
        `/*@ requires x >= 0 && x <= 10; */
double c_drift(double x) {
  return 2.25 * x + 1.0;
}
`,
      );

      await Verify.handler({
        target: undefined,
        paths: [fRef, cGood],
        equiv: true,
        eps: 1e-3,
        format: "json",
        report: goodReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const resGood = JSON.parse(fs.readFileSync(goodReport, "utf-8")) as {
        verified: boolean;
        status: string;
      };
      assert.equal(resGood.verified, true);
      assert.equal(resGood.status, "VERIFIED");

      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [fRef, cBad],
        equiv: true,
        eps: 0.5,
        format: "json",
        report: badReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const resBad = JSON.parse(fs.readFileSync(badReport, "utf-8")) as {
        verified: boolean;
        status: string;
        code?: string;
        counterexample?: Record<string, number>;
      };
      assert.equal(resBad.verified, false);
      assert.equal(resBad.status, "RELATIONAL_DRIFT");
      assert.equal(resBad.code, "RELATIONAL_DRIFT");
      assert.ok(resBad.counterexample !== undefined);
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runs --closed-loop safety verification on Modelica plant + C controller and emits ProofManifest", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-closed-loop");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const plantMo = path.join(tmpDir, "plant.mo");
      const safeCtrl = path.join(tmpDir, "safe_ctrl.c");
      const badCtrl = path.join(tmpDir, "bad_ctrl.c");
      const safeReport = path.join(tmpDir, "cl-safe.json");
      const safeManifest = path.join(tmpDir, "cl-manifest.json");
      const badReport = path.join(tmpDir, "cl-bad.json");

      fs.writeFileSync(
        plantMo,
        `model ThermalPlant
  input Real u;
  Real x(start = 0, min = -3, max = 3);
equation
  x_prime = 0.8 * x + 0.2 * u;
end ThermalPlant;
`,
      );
      fs.writeFileSync(
        safeCtrl,
        `/*@ ensures u >= -2 && u <= 2; */
double step(double x) {
  return u;
}
`,
      );
      fs.writeFileSync(
        badCtrl,
        `double step(double x) {
  double u = 50;
  return u;
}
`,
      );

      await Verify.handler({
        target: undefined,
        paths: [plantMo, safeCtrl],
        closedLoop: true,
        proofManifest: safeManifest,
        format: "json",
        report: safeReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const safeRes = JSON.parse(fs.readFileSync(safeReport, "utf-8")) as {
        verified: boolean;
        status: string;
        digest: string;
      };
      assert.equal(safeRes.verified, true);
      assert.equal(safeRes.status, "SAFE");
      assert.ok(safeRes.digest.length > 0);
      assert.ok(fs.existsSync(safeManifest));

      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [plantMo, badCtrl],
        closedLoop: true,
        format: "json",
        report: badReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);

      const badRes = JSON.parse(fs.readFileSync(badReport, "utf-8")) as {
        verified: boolean;
        status: string;
      };
      assert.equal(badRes.verified, false);
      assert.equal(badRes.status, "UNSAFE");
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("supports standalone .lus & .dbc, --equiv spec.lus impl.c, and --closed-loop plant.mo ctrl.lus", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-lustre-dbc");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const lusSpec = path.join(tmpDir, "spec.lus");
      const cImpl = path.join(tmpDir, "impl.c");
      const dbcFile = path.join(tmpDir, "frame.dbc");
      const badLus = path.join(tmpDir, "bad.lus");
      const plantMo = path.join(tmpDir, "plant.mo");
      const ctrlLus = path.join(tmpDir, "ctrl.lus");
      const equivReport = path.join(tmpDir, "lus-equiv.json");
      const clReport = path.join(tmpDir, "lus-cl.json");
      const clManifest = path.join(tmpDir, "lus-cl-manifest.json");
      const standaloneReport = path.join(tmpDir, "lus-dbc-standalone.json");

      fs.writeFileSync(
        lusSpec,
        `-- requires x >= 0
node SpecKernel(x : real) returns (y : real);
let
  y = 2.0 * x + 1.0;
tel
`,
      );
      fs.writeFileSync(
        cImpl,
        `/*@ requires x >= -5 && x <= 5; */
double impl(double x) {
  return 2.0001 * x + 1.0;
}
`,
      );
      fs.writeFileSync(
        dbcFile,
        `BO_ 100 MSG: 4 ECU
 SG_ sig_a : 0|16@1+ (1,0) [0|100] "m" ECU
 SG_ sig_b : 8|16@1+ (1,0) [0|100] "s" ECU
`,
      );
      fs.writeFileSync(
        badLus,
        `node Bad(x : int) returns (c : int);
var ok : bool;
let
  c = 0 -> pre(c) + 1;
  ok = c <= 2;
  --%PROPERTY ok;
tel
`,
      );
      fs.writeFileSync(
        plantMo,
        `model ServoPlant
  input Real u;
  Real x(start = 0, min = -3, max = 3);
equation
  x_prime = 0.8 * x + 0.2 * u;
end ServoPlant;
`,
      );
      fs.writeFileSync(
        ctrlLus,
        `node BoundedCtrl(x : real) returns (u : real);
let
  assert u >= -2.0 and u <= 2.0;
  u = -0.5 * x;
tel
`,
      );

      // 1. Standalone .dbc + .lus
      await Verify.handler({
        target: undefined,
        paths: [dbcFile, badLus],
        format: "json",
        report: standaloneReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const stRep = JSON.parse(fs.readFileSync(standaloneReport, "utf-8")) as {
        verified: boolean;
        files: Array<{ file: string; diagnostics: Array<{ code: string }> }>;
      };
      assert.equal(stRep.verified, false);
      const stCodes = stRep.files.flatMap((f) => f.diagnostics.map((d) => d.code));
      assert.ok(stCodes.includes("DBC_SIGNAL_OVERLAP"), `Missing DBC_SIGNAL_OVERLAP in ${JSON.stringify(stCodes)}`);
      assert.ok(
        stCodes.includes("LUSTRE_PROPERTY_VIOLATION"),
        `Missing LUSTRE_PROPERTY_VIOLATION in ${JSON.stringify(stCodes)}`,
      );

      // 2. --equiv spec.lus impl.c
      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [lusSpec, cImpl],
        equiv: true,
        eps: 1e-2,
        format: "json",
        report: equivReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const eqRep = JSON.parse(fs.readFileSync(equivReport, "utf-8")) as {
        verified: boolean;
        status: string;
      };
      assert.equal(eqRep.verified, true);
      assert.equal(eqRep.status, "VERIFIED");

      // 3. --closed-loop plant.mo ctrl.lus
      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [plantMo, ctrlLus],
        closedLoop: true,
        proofManifest: clManifest,
        format: "json",
        report: clReport,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const clRep = JSON.parse(fs.readFileSync(clReport, "utf-8")) as {
        verified: boolean;
        status: string;
        digest: string;
      };
      assert.equal(clRep.verified, true);
      assert.equal(clRep.status, "SAFE");
      assert.ok(clRep.digest.length > 0);
      assert.ok(fs.existsSync(clManifest));
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("supports standalone .s/.gcode/.a429/.mdl, --equiv kernel.c kernel.s, --equiv model.mdl impl.c, and --closed-loop plant.mdl ctrl.c", async () => {
    const tmpDir = path.resolve(process.cwd(), "apps/cli/tests/.tmp-verify-extended-langs");
    fs.mkdirSync(tmpDir, { recursive: true });

    const origLog = console.log;
    const origError = console.error;
    console.log = () => {};
    console.error = () => {};

    try {
      const cKernel = path.join(tmpDir, "kernel.c");
      const asmKernel = path.join(tmpDir, "kernel.s");
      const simKernelMdl = path.join(tmpDir, "kernel.mdl");
      const plantMdl = path.join(tmpDir, "plant.mdl");
      const ctrlC = path.join(tmpDir, "ctrl.c");
      const gcodeFile = path.join(tmpDir, "mill.gcode");
      const arincFile = path.join(tmpDir, "bus.a429");
      const asmEqRep = path.join(tmpDir, "asm-equiv.json");
      const simEqRep = path.join(tmpDir, "sim-equiv.json");
      const simClRep = path.join(tmpDir, "sim-cl.json");
      const simManifest = path.join(tmpDir, "sim-manifest.json");
      const stAloneRep = path.join(tmpDir, "ext-standalone.json");

      fs.writeFileSync(
        cKernel,
        `/*@ requires x >= -10 && x <= 10; */
int ref_fn(int x) {
  return 2 * x + 1;
}
`,
      );
      fs.writeFileSync(
        asmKernel,
        `ref_fn:
  lea rax, [rdi + rdi + 1]
  ret
`,
      );
      fs.writeFileSync(
        simKernelMdl,
        `Model {
  Name "KernelGainBias"
  System {
    Name "KernelGainBias"
    Block { BlockType Inport Name "x" Port 1 }
    Block { BlockType Gain Name "G" Gain 2 }
    Block { BlockType Constant Name "One" Value 1 }
    Block { BlockType Sum Name "Add1" Inputs "++" }
    Block { BlockType Outport Name "y" Port 1 }
    Line { SrcBlock "x" SrcPort 1 DstBlock "G" DstPort 1 }
    Line { SrcBlock "G" SrcPort 1 DstBlock "Add1" DstPort 1 }
    Line { SrcBlock "One" SrcPort 1 DstBlock "Add1" DstPort 2 }
    Line { SrcBlock "Add1" SrcPort 1 DstBlock "y" DstPort 1 }
  }
}`,
      );
      fs.writeFileSync(
        plantMdl,
        `Model {
  Name "SimPlant"
  System {
    Name "SimPlant"
    Block { BlockType Inport Name "u" Port 1 }
    Block { BlockType UnitDelay Name "x" InitialCondition 0.0 LowerSaturationLimit -3.0 UpperSaturationLimit 3.0 }
    Block { BlockType Gain Name "A" Gain 0.8 }
    Block { BlockType Gain Name "B" Gain 0.2 }
    Block { BlockType Sum Name "S" Inputs "++" }
    Block { BlockType Outport Name "y" Port 1 }
    Line { SrcBlock "x" SrcPort 1 DstBlock "A" DstPort 1 }
    Line { SrcBlock "u" SrcPort 1 DstBlock "B" DstPort 1 }
    Line { SrcBlock "A" SrcPort 1 DstBlock "S" DstPort 1 }
    Line { SrcBlock "B" SrcPort 1 DstBlock "S" DstPort 2 }
    Line { SrcBlock "S" SrcPort 1 DstBlock "x" DstPort 1 }
    Line { SrcBlock "x" SrcPort 1 DstBlock "y" DstPort 1 }
  }
}`,
      );
      fs.writeFileSync(
        ctrlC,
        `/*@ ensures u >= -2 && u <= 2; */
double ctrl(double x) {
  return u;
}
`,
      );
      fs.writeFileSync(
        gcodeFile,
        `G21
G01 X5 Y5 F100
M30
`,
      );
      fs.writeFileSync(
        arincFile,
        `BUS AV
RATE HIGH
LABEL 888 BAD ENCODING BNR
`,
      );

      // 1. --equiv kernel.c kernel.s
      await Verify.handler({
        target: undefined,
        paths: [cKernel, asmKernel],
        equiv: true,
        eps: 1e-6,
        format: "json",
        report: asmEqRep,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const asmRes = JSON.parse(fs.readFileSync(asmEqRep, "utf-8")) as { verified: boolean; status: string };
      assert.equal(asmRes.verified, true);
      assert.equal(asmRes.status, "VERIFIED");

      // 2. --equiv kernel.mdl kernel.c
      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [simKernelMdl, cKernel],
        equiv: true,
        eps: 1e-6,
        format: "json",
        report: simEqRep,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const simRes = JSON.parse(fs.readFileSync(simEqRep, "utf-8")) as { verified: boolean; status: string };
      assert.equal(simRes.verified, true);
      assert.equal(simRes.status, "VERIFIED");

      // 3. --closed-loop plant.mdl ctrl.c
      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [plantMdl, ctrlC],
        closedLoop: true,
        proofManifest: simManifest,
        format: "json",
        report: simClRep,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const clRes = JSON.parse(fs.readFileSync(simClRep, "utf-8")) as {
        verified: boolean;
        status: string;
        digest: string;
      };
      assert.equal(clRes.verified, true);
      assert.equal(clRes.status, "SAFE");
      assert.ok(clRes.digest.length > 0);
      assert.ok(fs.existsSync(simManifest));

      // 4. Standalone .gcode + .a429
      process.exitCode = 0;
      await Verify.handler({
        target: undefined,
        paths: [gcodeFile, arincFile],
        format: "json",
        report: stAloneRep,
        engine: "auto",
      } as Parameters<typeof Verify.handler>[0]);
      const saRes = JSON.parse(fs.readFileSync(stAloneRep, "utf-8")) as {
        verified: boolean;
        files: Array<{ diagnostics: Array<{ code: string }> }>;
      };
      assert.equal(saRes.verified, false);
      const codes = saRes.files.flatMap((f) => f.diagnostics.map((d) => d.code));
      assert.ok(codes.includes("GCODE_SPINDLE_OFF_CUT"), `Missing GCODE_SPINDLE_OFF_CUT in ${JSON.stringify(codes)}`);
      assert.ok(codes.includes("ARINC429_LABEL_INVALID"), `Missing ARINC429_LABEL_INVALID in ${JSON.stringify(codes)}`);
    } finally {
      process.exitCode = 0;
      console.log = origLog;
      console.error = origError;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
