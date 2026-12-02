// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractAsmKernelExpr, getAsmDiagnostics, verifyAsmFormal } from "../src/index.js";

describe("Assembly Formal Abstract Verifier (@modelscript/asm)", () => {
  it("verifies clean compliant x86-64 System V and ARM/AArch64 procedures", () => {
    const cleanX86 = `
      .globl compute_ok
    compute_ok:
      push rbp
      mov rbp, rsp
      push rbx
      sub rsp, 24
      mov rbx, rdi
      and rbx, 0x0f
      mov [rbp - 16], rbx
      call helper_fn
      mov rax, [rbp - 16]
      add rsp, 24
      pop rbx
      pop rbp
      ret
    `;
    const resX86 = verifyAsmFormal(cleanX86);
    assert.equal(resX86.verified, true);
    assert.equal(resX86.diagnostics.length, 0);
    assert.ok(resX86.instructionsChecked >= 12);

    const cleanArm64 = `
    arm64_ok:
      stp x29, x30, [sp, #-16]!
      mov x29, sp
      stp x19, x20, [sp, #-16]!
      mov x19, x0
      add x0, x19, #1
      bl helper_arm
      ldp x19, x20, [sp], #16
      ldp x29, x30, [sp], #16
      ret
    `;
    const resArm64 = verifyAsmFormal(cleanArm64);
    assert.equal(resArm64.verified, true);
    assert.equal(resArm64.diagnostics.length, 0);
  });

  it("detects ASM_STACK_IMBALANCE on unbalanced push/pop and sub/add rsp frames", () => {
    const imbalanced = `
    leaky_frame:
      push rbp
      mov rbp, rsp
      sub rsp, 16
      mov rax, rdi
      pop rbp
      ret
    `;
    const res = verifyAsmFormal(imbalanced);
    assert.equal(res.verified, false);
    const diag = res.diagnostics.find((d) => d.code === "ASM_STACK_IMBALANCE");
    assert.ok(diag, "Expected ASM_STACK_IMBALANCE diagnostic");
    assert.equal(diag.procName, "leaky_frame");

    const armUnderflow = `
    arm_underflow:
      push {r4, lr}
      pop {r4}
      bx lr
    `;
    const resArm = verifyAsmFormal(armUnderflow);
    assert.equal(resArm.verified, false);
    assert.ok(resArm.diagnostics.some((d) => d.code === "ASM_STACK_IMBALANCE"));
  });

  it("detects ASM_IRQ_UNBALANCED when cli/cpsid is not balanced by sti/cpsie before return", () => {
    const cliLeak = `
    critical_bad:
      cli
      mov rax, 1
      ret
    `;
    const resBad = verifyAsmFormal(cliLeak);
    assert.equal(resBad.verified, false);
    const irqDiag = resBad.diagnostics.find((d) => d.code === "ASM_IRQ_UNBALANCED");
    assert.ok(irqDiag, "Expected ASM_IRQ_UNBALANCED for cli without sti");
    assert.equal(irqDiag.procName, "critical_bad");

    const armIrqLeak = `
    arm_irq_bad:
      cpsid i
      mov r0, #1
      bx lr
    `;
    const resArmBad = verifyAsmFormal(armIrqLeak);
    assert.equal(resArmBad.verified, false);
    assert.ok(resArmBad.diagnostics.some((d) => d.code === "ASM_IRQ_UNBALANCED"));

    const cliBalanced = `
    critical_ok:
      cli
      mov rax, 1
      sti
      ret
    `;
    const resOk = verifyAsmFormal(cliBalanced);
    assert.equal(resOk.verified, true);
    assert.equal(resOk.diagnostics.length, 0);
  });

  it("enforces 16-byte RSP/SP alignment via KnownBitsDomain at call/bl sites (ASM_STACK_ALIGNMENT)", () => {
    // At x86-64 entry, (rsp & 15) == 8. Calling directly without sub rsp, 8 or push is misaligned.
    const misalignedDirect = `
    call_unaligned_entry:
      call target_fn
      ret
    `;
    const res1 = verifyAsmFormal(misalignedDirect);
    assert.equal(res1.verified, false);
    assert.ok(res1.diagnostics.some((d) => d.code === "ASM_STACK_ALIGNMENT"));

    // push rbp aligns to 16 bytes; sub rsp, 8 breaks 16-byte alignment before call.
    const misalignedAfterPush = `
    call_misaligned_push:
      push rbp
      sub rsp, 8
      call target_fn
      add rsp, 8
      pop rbp
      ret
    `;
    const res2 = verifyAsmFormal(misalignedAfterPush);
    assert.equal(res2.verified, false);
    assert.ok(res2.diagnostics.some((d) => d.code === "ASM_STACK_ALIGNMENT"));

    // sub rsp, 8 aligns entry rsp (8 - 8 == 0 mod 16); dynamic masking via `and rsp, -16` also proves alignment.
    const alignedMasked = `
    call_aligned_masked:
      push rbp
      mov rbp, rsp
      and rsp, -16
      call target_fn
      mov rsp, rbp
      pop rbp
      ret
    `;
    const res3 = verifyAsmFormal(alignedMasked);
    assert.equal(res3.verified, true);
    assert.equal(res3.diagnostics.length, 0);

    // AArch64 entry sp is 16-byte aligned; sub sp, sp, #8 misaligns before bl.
    const armMisaligned = `
    arm64_bad_align:
      sub sp, sp, #8
      bl target_arm
      add sp, sp, #8
      ret
    `;
    const res4 = verifyAsmFormal(armMisaligned);
    assert.equal(res4.verified, false);
    assert.ok(res4.diagnostics.some((d) => d.code === "ASM_STACK_ALIGNMENT"));
  });

  it("detects ASM_CALLEE_SAVED_CLOBBER on unsaved or un-restored System V / AAPCS registers", () => {
    const unsavedClobber = `
    clobber_rbx:
      mov rbx, rdi
      mov rax, rbx
      ret
    `;
    const res1 = verifyAsmFormal(unsavedClobber);
    assert.equal(res1.verified, false);
    assert.ok(res1.diagnostics.some((d) => d.code === "ASM_CALLEE_SAVED_CLOBBER"));

    const unRestored = `
    forget_pop_r12:
      push r12
      mov r12, rdi
      mov rax, r12
      ret
    `;
    const res2 = verifyAsmFormal(unRestored);
    assert.equal(res2.verified, false);
    assert.ok(res2.diagnostics.some((d) => d.code === "ASM_CALLEE_SAVED_CLOBBER"));
    assert.ok(res2.diagnostics.some((d) => d.code === "ASM_STACK_IMBALANCE"));

    const armClobber = `
    arm_clobber_x19:
      mov x19, x0
      mov x0, x19
      ret
    `;
    const res3 = verifyAsmFormal(armClobber);
    assert.equal(res3.verified, false);
    assert.ok(res3.diagnostics.some((d) => d.code === "ASM_CALLEE_SAVED_CLOBBER"));
  });

  it("detects ASM_STACK_OOB for out-of-frame [rbp - offset] and red-zone-exceeding [rsp - offset]", () => {
    const oobRbp = `
    frame_oob:
      push rbp
      mov rbp, rsp
      sub rsp, 16
      mov qword ptr [rbp - 8], rdi
      mov rax, [rbp - 32]
      add rsp, 16
      pop rbp
      ret
    `;
    const res1 = verifyAsmFormal(oobRbp);
    assert.equal(res1.verified, false);
    const oob1 = res1.diagnostics.filter((d) => d.code === "ASM_STACK_OOB");
    assert.equal(oob1.length, 1);
    assert.equal(oob1[0]?.line, 7);

    const oobRedZone = `
    redzone_oob:
      sub rsp, 16
      mov rax, [rsp - 8]
      mov rcx, [rsp - 200]
      add rsp, 16
      ret
    `;
    const res2 = verifyAsmFormal(oobRedZone);
    assert.equal(res2.verified, false);
    const oob2 = res2.diagnostics.filter((d) => d.code === "ASM_STACK_OOB");
    assert.equal(oob2.length, 1);
    assert.equal(oob2[0]?.line, 5);

    // KnownBits constant propagation into stack offset `[rbp - rax]`
    const oobKnownBits = `
    knownbits_oob:
      push rbp
      mov rbp, rsp
      sub rsp, 16
      mov rax, 32
      mov rcx, [rbp - rax]
      add rsp, 16
      pop rbp
      ret
    `;
    const res3 = verifyAsmFormal(oobKnownBits);
    assert.equal(res3.verified, false);
    assert.ok(res3.diagnostics.some((d) => d.code === "ASM_STACK_OOB"));
  });

  it("extracts symbolic linear arithmetic kernel expressions via extractAsmKernelExpr", () => {
    const viaLea = `
    kernel_lea:
      lea eax, [rdi + rdi + 1]
      ret
    `;
    assert.deepEqual(extractAsmKernelExpr(viaLea), {
      outputExpr: "2 * x + 1",
      inputs: ["x"],
    });

    const viaShlAdd = `
    kernel_shl:
      mov eax, edi
      shl eax, 1
      add eax, 1
      ret
    `;
    assert.deepEqual(extractAsmKernelExpr(viaShlAdd), {
      outputExpr: "2 * x + 1",
      inputs: ["x"],
    });

    const viaImulAdd = `
    kernel_imul:
      mov eax, edi
      imul eax, eax, 2
      add eax, 1
      ret
    `;
    assert.deepEqual(extractAsmKernelExpr(viaImulAdd), {
      outputExpr: "2 * x + 1",
      inputs: ["x"],
    });

    const multiVar = `
    kernel_3arg:
      lea eax, [rdi + rdi]
      imul esi, esi, 3
      add eax, esi
      sub eax, edx
      ret
    `;
    assert.deepEqual(extractAsmKernelExpr(multiVar), {
      outputExpr: "2 * x + 3 * y - z",
      inputs: ["x", "y", "z"],
    });

    const arm64Kernel = `
    kernel_arm64:
      lsl w0, w0, #1
      add w0, w0, #1
      ret
    `;
    assert.deepEqual(extractAsmKernelExpr(arm64Kernel), {
      outputExpr: "2 * x + 1",
      inputs: ["x"],
    });
  });

  it("surfaces formal assembly diagnostics live through getAsmDiagnostics LSP without breaking IWA ASM tests", () => {
    const buggyAsm = `
    isr_bad:
      cli
      mov rbx, rdi
      call helper
      ret
    `;
    const lspDiags = getAsmDiagnostics(buggyAsm);
    const codes = new Set(lspDiags.map((d) => d.code));
    assert.ok(codes.has("ASM_IRQ_UNBALANCED"));
    assert.ok(codes.has("ASM_CALLEE_SAVED_CLOBBER"));
    assert.ok(codes.has("ASM_STACK_ALIGNMENT"));
    assert.ok(lspDiags.every((d) => d.source === "asm-formal"));

    const cleanAsm = `
    clean_fn:
      push rbp
      mov rbp, rsp
      mov rax, rdi
      pop rbp
      ret
    `;
    assert.deepEqual(getAsmDiagnostics(cleanAsm), []);

    // Baseline invalid non-ASM text still returns ASM1001
    const corrupt = getAsmDiagnostics("corrupted text");
    assert.ok(corrupt.some((d) => d.code === "ASM1001"));
  });
});
