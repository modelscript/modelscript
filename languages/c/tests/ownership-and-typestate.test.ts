// SPDX-License-Identifier: AGPL-3.0-or-later

import { FixpointSolver, ReducedProductState } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { parseCScript } from "../src/ast.js";
import {
  analyzeCOwnershipAndBorrows,
  createCCfgTransferFunctions,
  CtoCFGLowerer,
} from "../src/formal/c-cfg-lowerer.js";
import {
  lowerCCstToCfgSync,
  verifyCCstWithFixpoint,
  verifyCCstWithFixpointSync,
} from "../src/formal/cst-to-cfg-lowerer.js";
import { needsWasmC11Cst, verifyCRoutine } from "../src/formal/verifier.js";
import { validateC } from "../src/lsp.js";

describe("@modelscript/c KnownBitsDomain, TypestateDomain & OwnershipBorrowAnalyzer", () => {
  test("tracks KnownBitsDomain (&, |, ^, ~, <<, >>, alignment) and eliminates impossible bitmask branches", async () => {
    // 1. Statement-level C AST CFG (`createCCfgTransferFunctions`)
    const astSrc = `
void bitwise_ast(unsigned int x, unsigned int addr) {
  int arr[8];
  unsigned int idx = x & 7;
  arr[idx] = 1;
  unsigned int scaled = x << 2;
  unsigned int aligned = addr & ~3;
  unsigned int or_low = (addr & ~3) | 1;
  unsigned int xor_val = 6 ^ 3;
  unsigned int shifted_r = 16 >> 2;
}
`;
    const stmts = parseCScript(astSrc);
    const cfg = new CtoCFGLowerer().lower(stmts);
    const { instructionTransfer, edgeTransfer } = createCCfgTransferFunctions();
    const solver = new FixpointSolver(cfg, instructionTransfer, undefined, 20, edgeTransfer);
    const summary = solver.solve(ReducedProductState.top(32));

    // arr[x & 7] is proven within [0, 7], so zero array OOB diagnostics
    const oob = summary.checks.filter((c) => c.category === "array_out_of_bounds");
    assert.equal(oob.length, 0, `Expected no array OOB for arr[x & 7], got: ${JSON.stringify(oob)}`);

    const exitBlock = Array.from(cfg.blocks.values()).find((b) => b.label.startsWith("func_exit_"));
    assert.ok(exitBlock);
    const exitState = summary.blockExitStates.get(exitBlock.id);
    assert.ok(exitState);

    assert.equal(exitState.knownBits.get("scaled").isAlignedTo(4), true);
    assert.equal(exitState.knownBits.get("aligned").isAlignedTo(4), true);
    assert.equal(exitState.knownBits.get("or_low").knownOne & 1n, 1n);
    assert.equal(exitState.knownBits.get("xor_val").constantValue(), 5n);
    assert.equal(exitState.knownBits.get("shifted_r").constantValue(), 4n);

    // 2. WASM C11 CST CFG (`verifyCCstWithFixpoint`) with hex bitmask guard `(flags & 0x04) == 0x02`
    const cstSrc = `
int check_bits(unsigned int flags, unsigned int raw_addr) {
  unsigned int aligned = (raw_addr & ~3U) + 4U;
  unsigned int shifted = flags << 3;
  if ((flags & 0x04) == 0x02) {
    return 99;
  }
  return (int)(aligned & 7U);
}
`;
    const cstRes = await verifyCCstWithFixpoint(cstSrc);
    assert.ok(
      cstRes.summary.deadCodeBlockCount >= 1,
      `Expected impossible (flags & 0x04) == 0x02 branch to be dead code`,
    );

    const cstExit = Array.from(cstRes.cfgResult.cfg.blocks.values()).find((b) => b.label.startsWith("func_exit_"));
    assert.ok(cstExit);
    const cstExitState = cstRes.summary.blockExitStates.get(cstExit.id);
    assert.ok(cstExitState);
    assert.equal(cstExitState.knownBits.get("aligned").isAlignedTo(4), true);
    assert.equal(cstExitState.knownBits.get("shifted").isAlignedTo(8), true);
  });

  test("enforces TypestateDomain FILE_PROTOCOL (fopen/fread/fwrite/fclose) and MUTEX_PROTOCOL (pthread_mutex_lock/unlock)", async () => {
    // 1. Clean fopen -> null check -> fread -> fclose
    const cleanFileC = `
void read_clean(void) {
  FILE *fp = fopen("data.txt", "r");
  if (fp != NULL) {
    char buf[16];
    fread(buf, 1, 16, fp);
    fclose(fp);
  }
}
`;
    const cleanFileRes = await verifyCCstWithFixpoint(cleanFileC);
    assert.equal(cleanFileRes.summary.definiteBugCount, 0);
    assert.equal(cleanFileRes.summary.potentialBugCount, 0);

    // 2. Write-only stream read + double fclose + leaked FILE *
    const badFileC = `
void bad_file(int flag) {
  FILE *fp = fopen("out.txt", "w");
  if (fp != NULL) {
    char buf[8];
    fread(buf, 1, 8, fp);
    fclose(fp);
    fclose(fp);
  }
  FILE *leaked = fopen("leak.txt", "r");
}
`;
    const badFileRes = await verifyCCstWithFixpoint(badFileC);
    assert.ok(
      badFileRes.summary.checks.some((c) => c.description.includes("write-only")),
      `Expected MISRA-C-22.5 write-only read check, got: ${JSON.stringify(badFileRes.summary.checks)}`,
    );
    assert.ok(
      badFileRes.summary.checks.some((c) => c.category === "double_free" && c.description.includes("Double fclose")),
      `Expected double fclose diagnostic`,
    );
    assert.ok(
      badFileRes.summary.checks.some(
        (c) => c.description.includes("Leaked FILE *") && c.description.includes("leaked"),
      ),
      `Expected leaked FILE * diagnostic`,
    );

    // 3. Mutex double-lock and exit-while-locked
    const badMutexC = `
void bad_mutex(void) {
  pthread_mutex_t m;
  pthread_mutex_lock(&m);
  pthread_mutex_lock(&m);
}
`;
    const badMutexRes = await verifyCCstWithFixpoint(badMutexC);
    assert.ok(
      badMutexRes.summary.checks.some((c) => c.description.includes("Double-lock")),
      `Expected double-lock diagnostic, got: ${JSON.stringify(badMutexRes.summary.checks)}`,
    );
    assert.ok(
      badMutexRes.summary.checks.some((c) => c.description.includes("remain locked")),
      `Expected exit-while-locked diagnostic`,
    );

    // 4. Statement-level AST CFG (`createCCfgTransferFunctions`) with pthread_mutex_lock/unlock
    const astMutexSrc = `
void lock_once(int x) {
  int mtx = 0;
  pthread_mutex_lock(&mtx);
  pthread_mutex_unlock(&mtx);
}
`;
    const astCfg = new CtoCFGLowerer().lower(parseCScript(astMutexSrc));
    const { instructionTransfer, edgeTransfer } = createCCfgTransferFunctions();
    const astSummary = new FixpointSolver(astCfg, instructionTransfer, undefined, 20, edgeTransfer).solve(
      ReducedProductState.top(32),
    );
    assert.equal(astSummary.definiteBugCount, 0);
    assert.equal(astSummary.potentialBugCount, 0);
  });

  test("analyzeCOwnershipAndBorrows catches UAF, double-free, mut-alias, stack escape, and malloc leaks", () => {
    // 1. Use-after-free & double-free -> OWNERSHIP_USE_AFTER_MOVE
    const uafSrc = `
void bad_uaf() {
  int *p = malloc(4);
  free(p);
  *p = 10;
  free(p);
}
`;
    const uafRes = analyzeCOwnershipAndBorrows(parseCScript(uafSrc));
    const uafViolations = uafRes.violations.filter((v) => v.code === "OWNERSHIP_USE_AFTER_MOVE");
    assert.ok(
      uafViolations.length >= 2,
      `Expected UAF + double-free as OWNERSHIP_USE_AFTER_MOVE, got: ${JSON.stringify(uafRes.violations)}`,
    );

    // 2. Mutable pointer aliasing (overlapping &x mut borrows + aliased call arguments) -> OWNERSHIP_MUT_ALIAS
    const aliasSrc = `
void bad_alias(int *a, int *b) {
  int x = 1;
  int *p = &x;
  int *q = &x;
  *p = 2;
  copy_buf(a, a);
}
`;
    const aliasRes = analyzeCOwnershipAndBorrows(parseCScript(aliasSrc));
    const aliasViolations = aliasRes.violations.filter((v) => v.code === "OWNERSHIP_MUT_ALIAS");
    assert.ok(
      aliasViolations.length >= 2,
      `Expected OWNERSHIP_MUT_ALIAS for overlapping &x borrows and aliased call, got: ${JSON.stringify(aliasRes.violations)}`,
    );

    // 3. Returning address of stack local -> OWNERSHIP_DANGLING_BORROW
    const danglingSrc = `
int *bad_ret() {
  int local = 42;
  int *ptr = &local;
  return ptr;
}
`;
    const danglingRes = analyzeCOwnershipAndBorrows(parseCScript(danglingSrc));
    assert.ok(
      danglingRes.violations.some((v) => v.code === "OWNERSHIP_DANGLING_BORROW"),
      `Expected OWNERSHIP_DANGLING_BORROW, got: ${JSON.stringify(danglingRes.violations)}`,
    );

    // 4. Leaked malloc -> OWNERSHIP_LEAK
    const leakSrc = `
void bad_leak() {
  int *buf = malloc(16);
  *buf = 1;
}
`;
    const leakRes = analyzeCOwnershipAndBorrows(parseCScript(leakSrc));
    assert.ok(
      leakRes.violations.some((v) => v.code === "OWNERSHIP_LEAK" && v.variable === "buf"),
      `Expected OWNERSHIP_LEAK for 'buf', got: ${JSON.stringify(leakRes.violations)}`,
    );

    // 5. Clean heap allocation: freed or returned (escaped) with early-return guard
    const cleanSrc = `
int *make_buf(int err, int *out_mut) {
  int *tmp = malloc(4);
  if (err) {
    free(tmp);
    return NULL;
  }
  *out_mut = 7;
  int *ret = malloc(8);
  free(tmp);
  return ret;
}
`;
    const cleanRes = analyzeCOwnershipAndBorrows(parseCScript(cleanSrc));
    assert.equal(
      cleanRes.violations.length,
      0,
      `Expected zero ownership violations on clean C routine, got: ${JSON.stringify(cleanRes.violations)}`,
    );
    assert.equal(cleanRes.summary.returnRole, "owned");
    assert.equal(cleanRes.summary.paramRoles.get("out_mut"), "mut_borrow");
  });

  test("validateC surfaces OWNERSHIP_USE_AFTER_MOVE and ACSL_ENSURES_VIOLATION during live single-file validation", () => {
    const src = `
/*@ requires x >= 0;
    ensures \\result >= 100;
*/
int bad_contract_and_uaf(int x) {
  int *p = malloc(4);
  if (p != NULL) {
    free(p);
    *p = x;
  }
  return x + 1;
}
`;
    const diags = validateC(src);
    const ownershipDiag = diags.find((d) => d.code === "OWNERSHIP_USE_AFTER_MOVE" && d.source === "c-ownership");
    assert.ok(
      ownershipDiag,
      `Expected OWNERSHIP_USE_AFTER_MOVE under source 'c-ownership', got: ${JSON.stringify(diags)}`,
    );

    const acslDiag = diags.find((d) => d.code === "ACSL_ENSURES_VIOLATION" && d.source === "c-acsl");
    assert.ok(acslDiag, `Expected ACSL_ENSURES_VIOLATION under source 'c-acsl', got: ${JSON.stringify(diags)}`);

    const noOwnership = validateC(src, { ownership: false, acsl: false });
    assert.equal(
      noOwnership.some((d) => d.source === "c-ownership"),
      false,
      "Expected ownership: false to suppress c-ownership diagnostics",
    );
    assert.equal(
      noOwnership.some((d) => d.source === "c-acsl"),
      false,
      "Expected acsl: false to suppress c-acsl diagnostics",
    );
  });

  test("verifyCRoutine automatically routes C11 goto + fopen leak, union/bitfield, and fnptr code through verifyCCstWithFixpointSync", () => {
    const gotoLeakSrc = `
void process_file(int err) {
  FILE *fp = fopen("sensor.dat", "r");
  if (fp == NULL) {
    return;
  }
  if (err) {
    goto cleanup;
  }
  fclose(fp);
cleanup:
  return;
}
`;
    assert.equal(needsWasmC11Cst(gotoLeakSrc), true);
    const syncCfg = lowerCCstToCfgSync(gotoLeakSrc);
    assert.ok(syncCfg.gotoLabels.some((g) => g.kind === "goto" && g.name === "cleanup" && g.resolved));

    const syncRes = verifyCCstWithFixpointSync(gotoLeakSrc);
    assert.ok(
      syncRes.summary.checks.some((c) => c.description.includes("Leaked FILE *") && c.description.includes("fp")),
      `Expected verifyCCstWithFixpointSync to report FILE * leak, got: ${JSON.stringify(syncRes.summary.checks)}`,
    );

    const routineRes = verifyCRoutine(gotoLeakSrc);
    assert.equal(routineRes.verified, false, "Expected goto + fopen leak to fail verification");
    assert.ok(
      routineRes.diagnostics.some((d) => d.code === "C_VERIFY_USE_AFTER_FREE" && d.message.includes("Leaked FILE *")),
      `Expected verifyCRoutine to merge C_VERIFY_USE_AFTER_FREE FILE * leak, got: ${JSON.stringify(routineRes.diagnostics)}`,
    );

    // Union + bitfield + double free deduplicated cleanly between AST and CST verifiers
    const unionBitfieldSrc = `
union RegVal {
  unsigned int raw;
  float f;
};
struct Flags {
  unsigned int ready : 1;
};
void reset_buf(void) {
  int *buf = malloc(8);
  if (buf != NULL) {
    free(buf);
    free(buf);
  }
}
`;
    assert.equal(needsWasmC11Cst(unionBitfieldSrc), true);
    const unionRes = verifyCRoutine(unionBitfieldSrc);
    assert.equal(unionRes.verified, false);
    const doubleFrees = unionRes.diagnostics.filter((d) => d.code === "C_VERIFY_DOUBLE_FREE");
    assert.equal(
      doubleFrees.length,
      1,
      `Expected deduplicated C_VERIFY_DOUBLE_FREE diagnostic, got: ${JSON.stringify(doubleFrees)}`,
    );
  });
});
