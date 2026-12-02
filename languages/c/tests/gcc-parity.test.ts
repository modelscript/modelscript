// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { extractCHeaderSymbols, lintCSource } from "../src/lints/rules.js";
import { lintCWorkspace } from "../src/lints/workspace.js";
import { validateC } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP_GCC_DIR = path.join(__dirname, ".tmp-gcc");

interface GccResult {
  exitCode: number;
  output: string;
  hasError: boolean;
  hasWarning: boolean;
}

function runGcc(
  filename: string,
  source: string,
  extraFlags: string[] = [],
  mode: "syntax-only" | "compile-cfg" = "syntax-only",
): GccResult {
  const filePath = path.join(TMP_GCC_DIR, filename);
  fs.writeFileSync(filePath, source, "utf8");
  const modeArgs = mode === "compile-cfg" ? ["-c", "-o", path.join(TMP_GCC_DIR, `${filename}.o`)] : ["-fsyntax-only"];
  const args = ["-std=c11", ...modeArgs, "-Wall", "-Wextra", "-Werror", ...extraFlags, filePath];
  try {
    const stdoutOut = execFileSync("gcc", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const output = (stdoutOut ?? "").trim();
    return {
      exitCode: 0,
      output,
      hasError: output.includes("error:"),
      hasWarning: output.includes("warning:") || output.includes("[-Werror"),
    };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    const stdout = typeof e.stdout === "string" ? e.stdout : (e.stdout?.toString("utf8") ?? "");
    const stderr = typeof e.stderr === "string" ? e.stderr : (e.stderr?.toString("utf8") ?? "");
    const output = `${stdout}\n${stderr}`.trim();
    const exitCode = e.status ?? 1;
    const outputLines = output.split("\n");
    const hasRealError = outputLines.some((l) => l.includes("error:") && !l.includes("[-Werror"));
    const hasPromotedWarning = outputLines.some((l) => l.includes("warning:") || l.includes("[-Werror"));
    return {
      exitCode,
      output,
      hasError: hasRealError || (exitCode !== 0 && !hasPromotedWarning),
      hasWarning: hasPromotedWarning,
    };
  }
}

describe("@modelscript/c Differential GCC Parity Suite", () => {
  before(() => {
    fs.mkdirSync(TMP_GCC_DIR, { recursive: true });
    // Ensure gcc binary is present
    execFileSync("gcc", ["--version"], { stdio: "ignore" });
  });

  after(() => {
    fs.rmSync(TMP_GCC_DIR, { recursive: true, force: true });
  });

  test("1. Syntax error (M8400) matches GCC syntax error", () => {
    const src = `
int broken(int a) {
  int x = ;
  return a;
}
`;
    const gcc = runGcc("syntax_err.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC error:\n${gcc.output}`);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8400),
      `Expected M8400, got ${JSON.stringify(ms)}`,
    );

    // Verify validateC does not duplicate M8400
    const lsp = validateC(src);
    const m8400s = lsp.filter((d) => d.code === "M8400");
    assert.equal(m8400s.length, ms.filter((d) => d.code === 8400).length);
  });

  test("2. Undeclared identifier (M8411) matches GCC error", () => {
    const src = `
int compute(int a) {
  return a + missing_var;
}
`;
    const gcc = runGcc("undeclared.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC error:\n${gcc.output}`);
    assert.ok(gcc.output.includes("undeclared"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8411 && d.message.includes("'missing_var'")),
      JSON.stringify(ms),
    );
  });

  test("3. Division by constant zero (M8402) matches GCC -Wdiv-by-zero", () => {
    const src = `
int bad_div(int a) {
  int b = a / (1 - 1);
  int c = a % 0x0;
  return b + c;
}
`;
    const gcc = runGcc("div_zero.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC div-by-zero warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("division by zero"), gcc.output);
    const ms = lintCSource(src);
    assert.equal(ms.filter((d) => d.code === 8402).length, 2, JSON.stringify(ms));
  });

  test("4. Uninitialized local variable read (M8401) matches GCC -Wuninitialized", () => {
    const src = `
int use_uninit(int flag) {
  int val;
  return val + flag;
}
`;
    const gcc = runGcc("uninit.c", src, [], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC uninitialized warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("uninitialized"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8401 && d.message.includes("'val'")),
      JSON.stringify(ms),
    );
  });

  test("5. Unused local variable (M8413) matches GCC -Wunused-variable", () => {
    const src = `
int fn_unused(int x) {
  int dead = 42;
  return x + 1;
}
`;
    const gcc = runGcc("unused.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC unused-variable warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("unused variable"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8413 && d.message.includes("'dead'")),
      JSON.stringify(ms),
    );
  });

  test("6. Variable shadowing (M8414) matches GCC -Wshadow", () => {
    const src = `
int shadow_test(int x) {
  int y = x + 1;
  {
    int y = 10;
    return y;
  }
}
`;
    const gcc = runGcc("shadow.c", src, ["-Wshadow"]);
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wshadow warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("shadows"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8414 && d.message.includes("'y'")),
      JSON.stringify(ms),
    );
  });

  test("7. Format string mismatch (M8415) matches GCC -Wformat", () => {
    const src = `
#include <stdio.h>
void log_values(int a, double d) {
  printf("%d %s\\n", d, a);
}
`;
    const gcc = runGcc("format.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wformat warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("format"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(ms.filter((d) => d.code === 8415).length >= 2, JSON.stringify(ms));
  });

  test("8. Path-sensitive missing return value (M8409) matches GCC -Wreturn-type", () => {
    const src = `
int partial_return(int cond) {
  if (cond > 0) {
    return 1;
  } else {
    int y = cond + 1;
    (void)y;
  }
}
`;
    const gcc = runGcc("missing_ret.c", src, [], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC return-type warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("control reaches end of non-void function"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8409 && d.message.includes("'partial_return'")),
      JSON.stringify(ms),
    );
  });

  test("9. Assignment in conditional expression (M8405) matches GCC -Wparentheses", () => {
    const src = `
int assign_cond(int x) {
  if (x = 5) {
    return x;
  }
  return 0;
}
`;
    const gcc = runGcc("assign_cond.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wparentheses warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("suggest parentheses around assignment"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8405),
      JSON.stringify(ms),
    );
  });

  test("10. Prototype vs definition mismatch (M8408) matches GCC conflicting types", () => {
    const src = `
int scale(void);
int scale(int x) {
  return x * 2;
}
`;
    const gcc = runGcc("proto_mismatch.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC conflicting types error:\n${gcc.output}`);
    assert.ok(gcc.output.includes("conflicting types"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8408 && d.message.includes("'scale'")),
      JSON.stringify(ms),
    );
  });

  test("11. Const qualifier mutation (M8419) matches GCC read-only assignment error", () => {
    const src = `
int mutate_const(const int *p) {
  const int limit = 10;
  limit = 20;
  *p = 5;
  return limit;
}
`;
    const gcc = runGcc("const_violation.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC read-only assignment error:\n${gcc.output}`);
    assert.ok(gcc.output.includes("read-only"), gcc.output);
    const ms = lintCSource(src);
    assert.equal(ms.filter((d) => d.code === 8419).length, 2, JSON.stringify(ms));
  });

  test("12. Implicit switch fallthrough (M8416) matches GCC -Wimplicit-fallthrough", () => {
    const src = `
int switch_fall(int k) {
  int acc = 0;
  switch (k) {
    case 1:
      acc += 10;
    case 2:
      acc += 20;
      break;
    default:
      acc = -1;
      break;
  }
  return acc;
}
`;
    const gcc = runGcc("fallthrough.c", src, [], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC fallthrough warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("fall through"), gcc.output);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8416),
      JSON.stringify(ms),
    );
  });

  test("13. Duplicate declaration (M8412), sign compare (M8418), and incompatible return (M8420) match GCC", () => {
    const src = `
int *bad_ops(unsigned int u, int s) {
  int dup = 1;
  int dup = 2;
  if (u < s) {
    return dup;
  }
  return 0;
}
`;
    const gcc = runGcc("multi_err.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC error:\n${gcc.output}`);
    assert.equal(gcc.hasWarning, true, `Expected GCC warning:\n${gcc.output}`);
    const ms = lintCSource(src);
    assert.ok(
      ms.some((d) => d.code === 8412),
      `Expected M8412: ${JSON.stringify(ms)}`,
    );
    assert.ok(
      ms.some((d) => d.code === 8418),
      `Expected M8418: ${JSON.stringify(ms)}`,
    );
    assert.ok(
      ms.some((d) => d.code === 8420),
      `Expected M8420: ${JSON.stringify(ms)}`,
    );
  });

  test("14. Clean C99/C11 program produces ZERO errors/warnings in both GCC and ModelScript", () => {
    const src = `
#include <stdio.h>
#include <stdint.h>

#define SCALE_FACTOR 2

typedef struct {
  double x;
  double y;
} Vec2;

static inline int clamp_i(int v, int lo, int hi) {
  return (v < lo) ? lo : ((v > hi) ? hi : v);
}

int eval_vec(const Vec2 * restrict v, int mode) {
  int out = 0;
  switch (mode) {
    case 0:
    case 1:
      out = clamp_i((int)v->x * SCALE_FACTOR, 0, 100);
      break;
    default:
      out = 1;
      break;
  }
  for (uint32_t i = 0; i < 4; i++) {
    out += (int)i;
  }
  printf("out=%d\\n", out);
  return out;
}

int main(void) {
  Vec2 pt = { .x = 3.0, .y = 4.0 };
  int res = eval_vec(&pt, 1);
  return res > 0 ? 0 : 1;
}
`;
    const gcc = runGcc("clean_c11.c", src, ["-Wshadow"]);
    assert.equal(gcc.exitCode, 0, `GCC failed on clean code:\n${gcc.output}`);
    assert.equal(gcc.hasError, false, gcc.output);
    assert.equal(gcc.hasWarning, false, gcc.output);

    const ms = lintCSource(src);
    assert.deepEqual(ms, [], `Expected 0 lint diagnostics on clean C11 code, got: ${JSON.stringify(ms)}`);

    const lsp = validateC(src);
    const lspErrors = lsp.filter((d) => d.severity === 1);
    assert.deepEqual(lspErrors, [], `Expected 0 LSP errors on clean C11 code, got: ${JSON.stringify(lspErrors)}`);
  });

  test("15. validateC wires MISRA_10_* (when misra: true) and C_VERIFY_MATH_DOMAIN without duplicating M8402/M8403", () => {
    const src = `
#include <math.h>
#include <stdint.h>

double check_domain(int *p) {
  uint32_t u = 10U;
  int32_t s = u + 1;
  (void)s;
  (void)p;
  double r = sqrt(-4.0);
  int arr[2] = {1, 2};
  int bad_idx = arr[5];
  (void)bad_idx;
  return r;
}
`;
    const lspDefault = validateC(src);
    assert.ok(
      lspDefault.some((d) => d.code === "C_VERIFY_MATH_DOMAIN" && d.source === "c-verifier"),
      `Expected C_VERIFY_MATH_DOMAIN, got: ${JSON.stringify(lspDefault)}`,
    );
    // M8403 catches arr[5], so C_VERIFY_ARRAY_OUT_OF_BOUNDS on the same line should be deduplicated
    assert.ok(
      lspDefault.some((d) => d.code === "M8403"),
      JSON.stringify(lspDefault),
    );
    assert.equal(
      lspDefault.filter((d) => d.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS").length,
      0,
      "Should deduplicate C_VERIFY_ARRAY_OUT_OF_BOUNDS against M8403 on the same line",
    );

    const lspMisra = validateC(src, { misra: true });
    assert.ok(
      lspMisra.some((d) => String(d.code).startsWith("MISRA_10_") && d.source === "c-misra"),
      `Expected MISRA_10_* diagnostic under c-misra, got: ${JSON.stringify(lspMisra)}`,
    );
  });

  test("16. Unknown struct member (M8421) and field type propagation match GCC", () => {
    const src = `
#include <stdio.h>
typedef struct {
  double gain;
  int id;
} Config;

typedef struct {
  Config cfg;
  int count;
} Controller;

void inspect_ctrl(Controller *ctrl) {
  ctrl->cfg.gain = 2.5;
  int bad = ctrl->cfg.missing_field;
  (void)bad;
  Controller local = { .cfg = { .gain = 1.0, .id = 7 }, .count = 1 };
  local.unknown_member = 3;
  printf("%d\\n", ctrl->cfg.gain);
}
`;
    const gcc = runGcc("struct_member.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC error:\n${gcc.output}`);
    assert.ok(gcc.output.includes("no member named"), gcc.output);

    const ms = lintCSource(src);
    const m8421s = ms.filter((d) => d.code === 8421);
    assert.equal(m8421s.length, 2, `Expected 2 M8421 diagnostics, got: ${JSON.stringify(ms)}`);
    assert.ok(m8421s.some((d) => d.message.includes("'missing_field'")));
    assert.ok(m8421s.some((d) => d.message.includes("'unknown_member'")));
    // Field type propagation: ctrl->cfg.gain is double, so printf("%d", ctrl->cfg.gain) emits M8415
    assert.ok(
      ms.some((d) => d.code === 8415),
      `Expected M8415 from propagated double field: ${JSON.stringify(ms)}`,
    );
  });

  test("17. Incompatible pointer types, indirection depth, and const discard (M8422) match GCC", () => {
    const src = `
void take_mut_ptr(int *p) {
  *p = 1;
}

void bad_ptrs(const int *cp) {
  double d = 3.14;
  int x = 10;
  int *p1 = &d;
  int **pp = &x;
  int *p2 = cp;
  const int c = 5;
  int *p3 = &c;
  take_mut_ptr(cp);
  (void)p1;
  (void)pp;
  (void)p2;
  (void)p3;
}
`;
    const gcc = runGcc("ptr_compat.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC pointer warnings:\n${gcc.output}`);
    assert.ok(
      gcc.output.includes("incompatible pointer type") || gcc.output.includes("discards 'const' qualifier"),
      gcc.output,
    );

    const ms = lintCSource(src);
    const m8422s = ms.filter((d) => d.code === 8422);
    assert.equal(m8422s.length, 5, `Expected 5 M8422 diagnostics, got: ${JSON.stringify(ms)}`);
  });

  test("18. Incomplete enum switch without default (M8423) matches GCC -Wswitch", () => {
    const src = `
typedef enum {
  MODE_IDLE = 0,
  MODE_RUN = 1,
  MODE_FAULT = 2
} Mode;

int handle_incomplete(Mode m) {
  switch (m) {
    case MODE_IDLE:
      return 1;
    case MODE_RUN:
      return 2;
  }
  return 0;
}

int handle_complete(Mode m) {
  switch (m) {
    case MODE_IDLE:
      return 1;
    case MODE_RUN:
      return 2;
    case MODE_FAULT:
      return 3;
  }
}

int handle_default(Mode m) {
  switch (m) {
    case MODE_IDLE:
      return 1;
    default:
      return 0;
  }
}
`;
    const gcc = runGcc("enum_switch.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wswitch warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("MODE_FAULT") && gcc.output.includes("not handled in switch"), gcc.output);

    const ms = lintCSource(src);
    const m8423s = ms.filter((d) => d.code === 8423);
    assert.equal(m8423s.length, 1, `Expected exactly 1 M8423 diagnostic, got: ${JSON.stringify(ms)}`);
    assert.ok(m8423s[0]!.message.includes("'MODE_FAULT'"), m8423s[0]!.message);
  });

  test("19. sizeof on array function parameter (M8424) matches GCC -Wsizeof-array-argument", () => {
    const src = `
#include <stddef.h>
size_t bad_sizeof(int arr[10]) {
  return sizeof(arr);
}

size_t ok_sizeof(int arr[10]) {
  int local[10] = {0};
  return sizeof(local) + sizeof(arr[0]);
}
`;
    const gcc = runGcc("sizeof_param.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wsizeof-array-argument warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("sizeof-array-argument"), gcc.output);

    const ms = lintCSource(src);
    const m8424s = ms.filter((d) => d.code === 8424);
    assert.equal(m8424s.length, 1, `Expected 1 M8424 diagnostic, got: ${JSON.stringify(ms)}`);
    assert.ok(m8424s[0]!.message.includes("'arr'"), m8424s[0]!.message);
  });

  test("20. Local heap allocation leak (M8425) catches unfreed malloc/calloc while allowing clean escape/free", () => {
    const src = `
#include <stdlib.h>

void leak_on_exit(void) {
  int *buf = (int *)malloc(16);
  if (!buf) {
    return;
  }
  *buf = 42;
}

int leak_on_early_return(int err) {
  int *p = (int *)calloc(4, sizeof(int));
  if (!p) return -1;
  if (err) {
    return -2;
  }
  free(p);
  return 0;
}

int *clean_return(void) {
  int *ok = (int *)malloc(8);
  if (!ok) return NULL;
  *ok = 1;
  return ok;
}

void clean_out_param(int **out) {
  int *item = (int *)malloc(4);
  if (!item) return;
  *item = 99;
  *out = item;
}
`;
    const gcc = runGcc("mem_leak.c", src, [], "compile-cfg");
    assert.equal(gcc.exitCode, 0, `Expected valid C compilation in GCC:\n${gcc.output}`);

    const ms = lintCSource(src);
    const leaks = ms.filter((d) => d.code === 8425);
    assert.equal(leaks.length, 2, `Expected 2 M8425 leak diagnostics, got: ${JSON.stringify(ms)}`);
    assert.ok(leaks.some((d) => d.message.includes("'buf'")));
    assert.ok(leaks.some((d) => d.message.includes("'p'")));
  });

  test("21. Unsafe buffer copy overflow (M8426) matches GCC -Wstringop-overflow / -Wformat-overflow", () => {
    const src = `
#include <stdio.h>
#include <string.h>

int copy_tests(const char *src, char *sink) {
  char buf[8];
  char ok[8];
  strcpy(buf, "too_long_str");
  memcpy(buf, src, 12);
  sprintf(buf, "val=%d", 12345);
  strcpy(ok, "ok");
  memcpy(ok, src, 4);
  sprintf(ok, "x=%d", 1);
  return buf[0] + ok[0] + sink[0];
}
`;
    const gcc = runGcc("buf_overflow.c", src, ["-O2"], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC buffer overflow warnings:\n${gcc.output}`);

    const ms = lintCSource(src);
    const m8426s = ms.filter((d) => d.code === 8426);
    assert.equal(m8426s.length, 3, `Expected 3 M8426 diagnostics, got: ${JSON.stringify(ms)}`);
    assert.ok(m8426s.some((d) => d.message.includes("'strcpy'")));
    assert.ok(m8426s.some((d) => d.message.includes("'memcpy'")));
    assert.ok(m8426s.some((d) => d.message.includes("'sprintf'")));
  });

  test("22. Preprocessor #if 0, #ifdef/#ifndef/#else, and #define numeric constant substitution match GCC", () => {
    const src = `
#define ARR_LEN 4
#define ZERO_DIV (1 - 1)
#define ENABLE_CHECK 1

#if 0
this is invalid C syntax that must be blanked!
int dead = 1 / 0;
#endif

#ifdef ENABLE_CHECK
int check_val(void) {
  double a[ARR_LEN] = {1.0, 2.0, 3.0, 4.0};
  double bad = a[ARR_LEN];
  int div = 10 / ZERO_DIV;
  return (int)bad + div;
}
#else
int check_val(void) {
  return 0;
}
#endif

#ifndef UNDEFINED_FLAG
int ok_line = 1;
#endif
`;
    const gcc = runGcc("pp_macros.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC div-by-zero warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("division by zero"), gcc.output);

    const ms = lintCSource(src);
    const m8403 = ms.find((d) => d.code === 8403);
    const m8402 = ms.find((d) => d.code === 8402);
    assert.ok(m8403, `Expected M8403 via #define ARR_LEN 4, got: ${JSON.stringify(ms)}`);
    assert.ok(m8402, `Expected M8402 via #define ZERO_DIV (1 - 1), got: ${JSON.stringify(ms)}`);
    assert.equal(
      ms.filter((d) => d.code === 8400).length,
      0,
      `Inactive #if 0 should not produce M8400: ${JSON.stringify(ms)}`,
    );
    assert.equal(m8403.line, 14, `Line offset must be preserved across #if 0: ${JSON.stringify(m8403)}`);
    assert.equal(m8402.line, 15, `Line offset must be preserved across #if 0: ${JSON.stringify(m8402)}`);
  });

  test("23. Cross-file .h + .c lintCWorkspace & extractCHeaderSymbols match GCC", () => {
    const limitsH = `
#ifndef LIMITS_H
#define LIMITS_H

#define MAX_SAMPLES 4
#define FEATURE_ACTIVE 1

typedef enum {
  STATE_INIT = 0,
  STATE_ACTIVE = 1,
  STATE_ERROR = 2
} SysState;

#endif
`;
    const sensorH = `
#ifndef SENSOR_H
#define SENSOR_H
#include "limits.h"

typedef struct {
  double value;
  int status;
} Sample;

extern int g_sample_count;
int process_sample(const Sample *s, int *out);

#endif
`;
    const mainC = `
#include "sensor.h"

int g_sample_count = 0;

int run_sensor(const Sample *s) {
#ifdef FEATURE_ACTIVE
  int buf[MAX_SAMPLES] = {0, 1, 2, 3};
  int bad_idx = buf[MAX_SAMPLES];
  double v = s->missing_field;
  int out_val = 0;
  const int *cp = &out_val;
  int r = process_sample(s, cp);
  SysState st = STATE_INIT;
  switch (st) {
    case STATE_INIT:
      return bad_idx + (int)v + r + g_sample_count;
  }
#endif
  return 0;
}
`;

    // Write multi-file workspace to TMP_GCC_DIR and verify with GCC
    fs.writeFileSync(path.join(TMP_GCC_DIR, "limits.h"), limitsH, "utf8");
    fs.writeFileSync(path.join(TMP_GCC_DIR, "sensor.h"), sensorH, "utf8");
    const gcc = runGcc("main_ws.c", mainC, [`-I${TMP_GCC_DIR}`]);
    assert.equal(gcc.hasError, true, `Expected GCC error on unknown struct member:\n${gcc.output}`);
    assert.equal(gcc.hasWarning, true, `Expected GCC warnings:\n${gcc.output}`);

    // Verify extractCHeaderSymbols directly
    const extracted = extractCHeaderSymbols(sensorH);
    assert.ok(extracted.externalTypes.typedefs.has("Sample"));
    assert.ok(extracted.externalFunctions.has("process_sample"));
    assert.ok(extracted.externalGlobals.has("g_sample_count"));
    assert.ok(extracted.externalMacros.has("SENSOR_H"));

    // Verify lintCWorkspace imports symbols across limits.h -> sensor.h -> main.c
    const wsDiags = lintCWorkspace({
      "limits.h": limitsH,
      "sensor.h": sensorH,
      "main.c": mainC,
    });
    const mainDiags = wsDiags.filter((d) => d.uri === "main.c");
    assert.ok(
      mainDiags.some((d) => d.code === "8403"),
      `Expected M8403 from header MAX_SAMPLES: ${JSON.stringify(mainDiags)}`,
    );
    assert.ok(
      mainDiags.some((d) => d.code === "8421"),
      `Expected M8421 from header Sample struct: ${JSON.stringify(mainDiags)}`,
    );
    assert.ok(
      mainDiags.some((d) => d.code === "8422"),
      `Expected M8422 from header prototype process_sample: ${JSON.stringify(mainDiags)}`,
    );
    assert.ok(
      mainDiags.some((d) => d.code === "8423"),
      `Expected M8423 from header SysState enum: ${JSON.stringify(mainDiags)}`,
    );
    assert.equal(
      mainDiags.some((d) => d.code === "8411"),
      false,
      `Imported symbols g_sample_count/process_sample/STATE_INIT must not be M8411: ${JSON.stringify(mainDiags)}`,
    );
  });

  test("24. validateC opt-in options { acsl: true, controlLoop: true } surface ACSL_* and CONTROL_LOOP_*", () => {
    const acslSrc = `
/*@ requires x >= 0;
    ensures \\result >= 100;
*/
int bad_contract(int x) {
  return x + 1;
}
`;
    const acslDiags = validateC(acslSrc, { acsl: true });
    assert.ok(
      acslDiags.some((d) => d.code === "ACSL_ENSURES_VIOLATION" && d.source === "c-acsl"),
      `Expected ACSL_ENSURES_VIOLATION when acsl: true, got: ${JSON.stringify(acslDiags)}`,
    );
    assert.equal(
      acslDiags.filter((d) => d.code === "ACSL_ENSURES_VIOLATION").length,
      1,
      `Should not duplicate ACSL_ENSURES_VIOLATION: ${JSON.stringify(acslDiags)}`,
    );

    const unstableLoopSrc = `
double step(double u) {
  static double y = 0.0;
  y = 1.5 * y + u;
  return y;
}
`;
    const defaultDiags = validateC(unstableLoopSrc);
    assert.equal(
      defaultDiags.some((d) => String(d.code).startsWith("CONTROL_LOOP_")),
      false,
      "controlLoop diagnostics must be opt-in",
    );

    const clDiags = validateC(unstableLoopSrc, { controlLoop: true });
    assert.ok(
      clDiags.some((d) => d.code === "CONTROL_LOOP_DIVERGENCE" && d.source === "c-control-loop"),
      `Expected CONTROL_LOOP_DIVERGENCE when controlLoop: true, got: ${JSON.stringify(clDiags)}`,
    );
  });

  test("25. Function-like macros (#define F(x), #x stringification, a ## b token pasting) preserve line numbers and match GCC", () => {
    const src = `
#include <stdio.h>
#include <string.h>

#define SQR(x) ((x) * (x))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define STR(x) #x
#define XSTR(x) STR(x)
#define CAT(a, b) a ## b
#define MAKE_VAR(name, val) int CAT(var_, name) = (val)
#define VERSION 42

int macro_test(int k) {
  MAKE_VAR(alpha, SQR(3 + 1));
  int m = MAX(
    var_alpha,
    k
  );
  const char *s1 = STR(hello   world);
  const char *s2 = XSTR(VERSION);
  if (strcmp(s1, "hello world") == 0 && strcmp(s2, "42") == 0) {
    printf("%d\\n", m);
  }
  int err = 10 / SQR(1 - 1);
  return err + m;
}
`;
    const gcc = runGcc("func_macros.c", src);
    assert.equal(gcc.hasWarning, true, `Expected GCC div-by-zero warning from expanded SQR(1 - 1):\n${gcc.output}`);
    assert.ok(gcc.output.includes("division by zero"), gcc.output);

    const ms = lintCSource(src);
    const m8402 = ms.filter((d) => d.code === 8402);
    assert.equal(m8402.length, 1, `Expected exactly 1 M8402 from SQR(1 - 1), got: ${JSON.stringify(ms)}`);
    assert.equal(
      m8402[0]!.line,
      24,
      `Line number must be preserved across multi-line MAX(...): ${JSON.stringify(m8402[0])}`,
    );
    assert.equal(
      ms.filter((d) => d.code !== 8402).length,
      0,
      `Expected no false undeclared/syntax diagnostics after macro expansion, got: ${JSON.stringify(ms)}`,
    );
  });

  test("26. Built-in C11 stdlib headers (<stdio.h>, <stdlib.h>, <string.h>, <math.h>, <stdint.h>, <stdbool.h>, <stddef.h>) match GCC with zero false undeclared errors", () => {
    const src = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

int run_stdlib(const char *input) {
  bool ok = true;
  if (!ok || input == NULL) {
    return 0;
  }
  uint8_t u8 = 10U;
  int64_t i64 = -5;
  size_t len = strlen(input);
  char *buf = (char *)malloc(len + 32);
  if (buf == NULL) {
    return -1;
  }
  char tmp[64];
  strcpy(tmp, "ok");
  strncpy(tmp, "hi", 2);
  memcpy(buf, tmp, 3);
  memmove(buf + 3, tmp, 3);
  int cmp = strcmp(buf, "ok");
  double val = sqrt(fabs(cos(0.0) + sin(0.0) + log(1.0)));
  sprintf(buf, "%d %.1f", cmp, val);
  snprintf(tmp, sizeof(tmp), "%zu", len);
  fprintf(stdout, "%s %s %u %lld\\n", buf, tmp, (unsigned int)u8, (long long)i64);
  int *arr = (int *)calloc(4, sizeof(int));
  if (arr != NULL) {
    arr = (int *)realloc(arr, 8 * sizeof(int));
    free(arr);
  }
  free(buf);
  FILE *fp = stderr;
  if (fp != stdin && fp != stdout) {
    return 1;
  }
  return 0;
}

int main(void) {
  return run_stdlib("hello");
}
`;
    const gcc = runGcc("stdlib_headers.c", src, ["-Wshadow"]);
    assert.equal(gcc.exitCode, 0, `GCC failed on stdlib C11 code:\n${gcc.output}`);
    assert.equal(gcc.hasError, false, gcc.output);
    assert.equal(gcc.hasWarning, false, gcc.output);

    const ms = lintCSource(src);
    assert.deepEqual(ms, [], `Expected 0 diagnostics on clean C11 stdlib program, got: ${JSON.stringify(ms)}`);
  });

  test("27. Format security (M8427) matches GCC -Wformat-security", () => {
    const src = `
#include <stdio.h>

void log_untrusted(FILE *fp, const char *msg) {
  char buf[64];
  printf(msg);
  fprintf(fp, msg);
  sprintf(buf, msg);
  printf("%s", msg);
  printf(msg, 42);
  (void)buf;
}
`;
    const gcc = runGcc("format_sec.c", src, ["-Wformat-security"]);
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wformat-security warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("format-security"), gcc.output);

    const ms = lintCSource(src);
    const m8427s = ms.filter((d) => d.code === 8427);
    assert.equal(m8427s.length, 3, `Expected 3 M8427 diagnostics (printf/fprintf/sprintf), got: ${JSON.stringify(ms)}`);
  });

  test("28. Strict aliasing pointer cast (M8428) matches GCC -Wstrict-aliasing", () => {
    const src = `
int pun_float(float f, int i) {
  int bits = *(int *)&f;
  float *fp = (float *)&i;
  unsigned char *bytes = (unsigned char *)&f;
  void *vp = (void *)&i;
  unsigned int *up = (unsigned int *)&i;
  (void)bytes;
  (void)vp;
  (void)up;
  return bits + (int)*fp;
}
`;
    const gcc = runGcc("strict_alias.c", src, ["-O2", "-Wstrict-aliasing=3"], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wstrict-aliasing warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("strict-aliasing"), gcc.output);

    const ms = lintCSource(src);
    const m8428s = ms.filter((d) => d.code === 8428);
    assert.equal(
      m8428s.length,
      2,
      `Expected 2 M8428 diagnostics (*(int *)&f and (float *)&i), got: ${JSON.stringify(ms)}`,
    );
  });

  test("29. Implicit function declaration (M8429) matches GCC -Wimplicit-function-declaration", () => {
    const src = `
int declared_fn(int x);

int caller(int a) {
  int ok = declared_fn(a);
  int bad = undeclared_helper(a, 2);
  return ok + bad;
}
`;
    const gcc = runGcc("implicit_fn.c", src);
    assert.equal(gcc.hasError || gcc.hasWarning, true, `Expected GCC implicit declaration diagnostic:\n${gcc.output}`);
    assert.ok(gcc.output.includes("implicit declaration of function"), gcc.output);

    const ms = lintCSource(src);
    const m8429s = ms.filter((d) => d.code === 8429);
    assert.equal(m8429s.length, 1, `Expected 1 M8429 diagnostic, got: ${JSON.stringify(ms)}`);
    assert.ok(m8429s[0]!.message.includes("'undeclared_helper'"), m8429s[0]!.message);
    assert.equal(ms.filter((d) => d.code === 8411).length, 0, "Should emit M8429 rather than M8411 for function call");
  });

  test("30. Returning address of local stack variable or local array (M8430) matches GCC -Wreturn-local-addr", () => {
    const src = `
#include <stdlib.h>

int *ret_local_addr(void) {
  int x = 10;
  return &x;
}

char *ret_local_arr(void) {
  char buf[16] = "abc";
  return buf;
}

int *ret_local_ptr_alias(void) {
  int y = 20;
  int *p = &y;
  return p;
}

int *ok_static_and_heap(int param_arr[4]) {
  static int s = 5;
  if (param_arr[0] > 0) {
    return &s;
  }
  int *h = (int *)malloc(sizeof(int));
  if (h != NULL) {
    *h = 1;
    return h;
  }
  return param_arr;
}
`;
    const gcc = runGcc("ret_local.c", src, [], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wreturn-local-addr warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("return-local-addr"), gcc.output);

    const ms = lintCSource(src);
    const m8430s = ms.filter((d) => d.code === 8430);
    assert.equal(m8430s.length, 3, `Expected 3 M8430 diagnostics (&x, buf, p->&y), got: ${JSON.stringify(ms)}`);
  });

  test("31. Duplicate case value and duplicate default label (M8431) match GCC", () => {
    const src = `
int bad_switch(int k) {
  switch (k) {
    case 1:
      return 10;
    case 2:
      return 20;
    case 1 + 1:
      return 30;
    default:
      return -1;
    default:
      return -2;
  }
}
`;
    const gcc = runGcc("dup_case.c", src);
    assert.equal(gcc.hasError, true, `Expected GCC duplicate case/default error:\n${gcc.output}`);
    assert.ok(gcc.output.includes("duplicate case value"), gcc.output);
    assert.ok(gcc.output.includes("multiple default labels"), gcc.output);

    const ms = lintCSource(src);
    const m8431s = ms.filter((d) => d.code === 8431);
    assert.equal(
      m8431s.length,
      2,
      `Expected 2 M8431 diagnostics (duplicate case 2 and duplicate default), got: ${JSON.stringify(ms)}`,
    );
  });

  test("32. Unused static function (M8432) matches GCC -Wunused-function", () => {
    const src = `
static int used_helper(int x) {
  return x + 1;
}

static int used_via_callback(int x) {
  return x * 2;
}

static int unused_helper(int x) {
  return x - 1;
}

static int unused_self_rec(int n) {
  return n <= 0 ? 0 : unused_self_rec(n - 1);
}

static inline int ok_unused_inline(int x) {
  return x + 3;
}

typedef int (*cb_t)(int);

cb_t get_cb(void) {
  return used_via_callback;
}

int entry(int a) {
  return used_helper(a);
}
`;
    const gcc = runGcc("unused_static_fn.c", src, [], "compile-cfg");
    assert.equal(gcc.hasWarning, true, `Expected GCC -Wunused-function warning:\n${gcc.output}`);
    assert.ok(gcc.output.includes("unused_helper") && gcc.output.includes("unused_self_rec"), gcc.output);

    const ms = lintCSource(src);
    const m8432s = ms.filter((d) => d.code === 8432);
    assert.equal(
      m8432s.length,
      2,
      `Expected 2 M8432 diagnostics (unused_helper and unused_self_rec), got: ${JSON.stringify(ms)}`,
    );
    assert.ok(m8432s.some((d) => d.message.includes("'unused_helper'")));
    assert.ok(m8432s.some((d) => d.message.includes("'unused_self_rec'")));
  });
});
