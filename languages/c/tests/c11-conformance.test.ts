// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  compileCStep,
  compileCWorkspace,
  preprocessCSegment,
  simulateCRoutine,
  simulateCWorkspace,
} from "../src/index.js";

function runOneStep(src: string): { result: number; stdout: string[] } {
  const comp = compileCStep(src);
  const locals: Record<string, number | boolean | string> = {};
  const stdout: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  // Capture stdout emitted via CStdlibRuntime when needed via simulateCRoutine; here inspect return via ctx.setOutput
  const outputs: Record<string, number> = {};
  void origWrite;
  comp.step({
    time: 0,
    dt: 0.01,
    firstStep: true,
    setOutput: (k, v) => {
      outputs[k] = v;
    },
    statesReal: new Float64Array(8),
    statesInt: new Int32Array(8),
    locals,
  });
  const key = comp.entryFunctionName ?? "step";
  return { result: outputs[key] ?? (locals[key] as number), stdout };
}

describe("@modelscript/c ISO C11/C17 Conformance Suite", () => {
  test("1. Multi-dimensional arrays (2D/3D globals, locals, nested and flat initializers)", async () => {
    const src = `
int g_mat[2][3] = {1, 2, 3, 4, 5, 6};

int sum_row(int row[][3], int r) {
  return row[r][0] + row[r][1] + row[r][2];
}

int main(void) {
  int m[2][3] = {{10, 20}, {30, 40, 50}};
  int cube[2][2][2] = {{{1, 2}, {3, 4}}, {{5, 6}, {7, 8}}};
  return g_mat[1][2] + sum_row(m, 0) + m[1][2] + cube[1][1][1];
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // g_mat[1][2]=6, sum_row(m,0)=10+20+0=30, m[1][2]=50, cube[1][1][1]=8 => 94
    assert.equal(res.finalLocals.main, 94);
  });

  test("2. Designated initializers (.field, [index]) & C99/C11 compound literals", async () => {
    const src = `
typedef struct {
  int x;
  int y;
  int z;
} Vec3;

typedef struct {
  Vec3 origin;
  int weights[4];
} Config;

int dot2(Vec3 a, Vec3 b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

int main(void) {
  Vec3 v = {.z = 9, .x = 2};
  int arr[6] = {[4] = 100, [1] = 25};
  Config c = {.weights = {[2] = 7}, .origin = {.y = 5, .x = 3}};
  int lit_dot = dot2((Vec3){.x = 2, .y = 3, .z = 4}, (Vec3){5, 6, 7});
  int arr_lit_sum = ((int[]){11, 22, 33})[2];
  return v.x + v.y + v.z + arr[4] + arr[1] + arr[0] + c.origin.x + c.origin.y + c.weights[2] + lit_dot + arr_lit_sum;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // v=(2+0+9=11) + arr=(100+25+0=125) + c=(3+5+7=15) + lit_dot=(10+18+28=56) + arr_lit=33 => 240
    assert.equal(res.finalLocals.main, 240);
  });

  test("3. Struct bitfields (signed sign-extension, unsigned masking, packing, compound update)", async () => {
    const src = `
struct Flags {
  unsigned int a : 3;
  int b : 4;
  unsigned int : 1;
  unsigned int c : 5;
};

int main(void) {
  struct Flags f = {.a = 5, .b = -3, .c = 17};
  f.a += 2;
  f.b -= 2;
  int sz = (int)sizeof(struct Flags);
  return (int)f.a + f.b + (int)f.c + sz * 100;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // a=7, b=-5, c=17, sz=4 => 7 - 5 + 17 + 400 = 419
    assert.equal(res.finalLocals.main, 419);
  });

  test("4. Embedded assignment expressions (while ((c = *p++) != 0), chained a = b = 5)", async () => {
    const src = `
int step(void) {
  const char *s = "ABCD";
  int sum = 0;
  int c;
  while ((c = *s++) != 0) {
    sum += c;
  }
  int a = 0;
  int b = 0;
  a = b = 15;
  int d = 20;
  d ^= 6;
  return sum + a + b + d;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 65+66+67+68=266, a=15, b=15, 20^6=18 => 314
    assert.equal(res.finalLocals.step, 314);
  });

  test("5. Struct and union return-by-value (sret ABI + chained member access)", async () => {
    const src = `
typedef struct {
  int x;
  int y;
  double mag;
} Point;

Point make_point(int x, int y) {
  Point p = {.x = x, .y = y, .mag = (double)(x * x + y * y)};
  return p;
}

Point add_points(Point a, Point b) {
  Point r;
  r.x = a.x + b.x;
  r.y = a.y + b.y;
  r.mag = a.mag + b.mag;
  return r;
}

double step(void) {
  Point s = add_points(make_point(3, 4), make_point(1, 2));
  int mx = make_point(9, 10).x;
  return (double)(s.x + s.y + mx) + s.mag;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // s=(4,6,25+5=30), mx=9 => 4+6+9+30 = 49
    assert.equal(res.finalLocals.step, 49);
  });

  test("6. User variadic functions (va_list, va_start, va_arg, va_end across ints & doubles)", () => {
    const src = `
#include <stdarg.h>

double mix_sum(int count, ...) {
  va_list ap;
  va_start(ap, count);
  double total = 0.0;
  for (int i = 0; i < count; i++) {
    if (i % 2 == 0) {
      total += (double)va_arg(ap, int);
    } else {
      total += va_arg(ap, double);
    }
  }
  va_end(ap);
  return total;
}

double step(void) {
  return mix_sum(4, 10, 2.5, 20, 7.5);
}
`;
    const { result } = runOneStep(src);
    assert.equal(result, 40);
  });

  test("7. Variable-Length Arrays (VLAs) with OP_ALLOCA & runtime sizeof(vla)", async () => {
    const src = `
int compute_vla(int n) {
  int a[n];
  int sum = 0;
  for (int i = 0; i < n; i++) {
    a[i] = (i + 1) * 3;
  }
  for (int i = 0; i < n; i++) {
    sum += a[i];
  }
  return sum + (int)sizeof(a);
}

int main(void) {
  return compute_vla(5);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 3+6+9+12+15 = 45; sizeof(int[5]) = 20 => 65
    assert.equal(res.finalLocals.main, 65);
  });

  test("8. Non-local jumps setjmp/longjmp (including val == 0 -> 1 normalization)", () => {
    const src = `
#include <setjmp.h>

jmp_buf env;
int trace = 0;

void deeper(int v) {
  trace += 10;
  longjmp(env, v);
  trace += 1000;
}

int step(void) {
  trace = 1;
  int r1 = setjmp(env);
  if (r1 == 0) {
    deeper(42);
  }
  int zero_norm = 0;
  int r2 = setjmp(env);
  if (r2 == 0) {
    deeper(0);
  } else {
    zero_norm = r2;
  }
  return trace + r1 * 100 + zero_norm * 1000;
}
`;
    const { result } = runOneStep(src);
    // trace = 1 + 10 + 10 = 21; r1 = 42 -> 4200; r2 = 1 -> 1000 => 5221
    assert.equal(result, 5221);
  });

  test("9. Dynamic WASM heap memory.grow (> 1.5 MB allocation beyond initial 896 KB heap)", async () => {
    const src = `
#include <stdlib.h>

int main(void) {
  int *big = (int *)malloc(400000 * (int)sizeof(int));
  if (!big) return -1;
  big[0] = 123;
  big[399999] = 456;
  int ans = big[0] + big[399999];
  free(big);
  return ans;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.finalLocals.main, 579);
  });

  test("10. C11 gmtime/mktime/strftime, signal/raise, atexit, and _Atomic CAS/fetch ops", async () => {
    const src = `
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <signal.h>
#include <stdatomic.h>

int sig_caught = 0;
int atomic_counter = 10;

void on_sig(int s) {
  sig_caught = s;
}

void on_exit_cb(void) {
  printf("EXIT_CB");
}

int main(void) {
  atexit(on_exit_cb);
  signal(15, on_sig);
  raise(15);

  long long t = 1704067200;
  struct tm *utc = gmtime(&t);
  char buf[32];
  strftime(buf, 32, "%Y-%m-%d", utc);

  int old = atomic_fetch_add(&atomic_counter, 5);
  int expected = 15;
  int ok = atomic_compare_exchange_strong(&atomic_counter, &expected, 99);
  printf("%s sig=%d old=%d ok=%d val=%d", buf, sig_caught, old, ok, atomic_load(&atomic_counter));
  return atomic_load(&atomic_counter);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    const mainIdx = res.states.indexOf("main");
    assert.equal(res.y[0]![mainIdx], 99);
    const out = (res.stdout ?? []).join("|");
    assert.ok(out.includes("2024-01-01 sig=15 old=10 ok=1 val=99"), `Unexpected stdout: ${out}`);
    assert.ok(out.includes("EXIT_CB"), `Expected atexit callback in stdout: ${out}`);
  });

  test("11. C11 Preprocessor: # stringification, ## token pasting, and __VA_ARGS__ variadic macros", () => {
    const src = `
#include <stdio.h>

#define STR(x) #x
#define MK_VAR(prefix, idx) prefix ## idx
#define LOG_PAIR(fmt, ...) printf(fmt, __VA_ARGS__)

int main(void) {
  int MK_VAR(item_, 1) = 40;
  int MK_VAR(item_, 2) = 2;
  const char *label = STR(alpha_beta);
  LOG_PAIR("%s=%d", label, item_1 + item_2);
  return item_1 + item_2;
}
`;
    const prep = preprocessCSegment(src);
    const joined = prep.lines.join("\n");
    assert.ok(joined.includes("item_1"), `Expected pasted identifier item_1 in:\n${joined}`);
    assert.ok(joined.includes('"alpha_beta"'), `Expected stringified literal in:\n${joined}`);
    assert.ok(
      joined.includes('printf("%s=%d", label, item_1 + item_2)'),
      `Expected __VA_ARGS__ expansion in:\n${joined}`,
    );

    const { result } = runOneStep(src);
    assert.equal(result, 42);
  });

  test("12. Multi-file C workspace linking (compileCWorkspace & simulateCWorkspace)", async () => {
    const files = {
      "math_ops.h": `
#ifndef MATH_OPS_H
#define MATH_OPS_H
typedef struct {
  int a;
  int b;
} Pair;
extern int shared_bias;
int pair_score(Pair p);
#endif
`,
      "math_ops.c": `
#include "math_ops.h"
int shared_bias = 10;
int pair_score(Pair p) {
  return p.a * p.b + shared_bias;
}
`,
      "main.c": `
#include "math_ops.h"
int main(void) {
  Pair p = {.a = 6, .b = 7};
  return pair_score(p);
}
`,
    };
    const comp = compileCWorkspace(files, { entryFunction: "main" });
    assert.equal(comp.entryFunctionName, "main");
    const sim = await simulateCWorkspace(files, { entryFunction: "main", startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 6 * 7 + 10 = 52
    assert.equal(sim.finalLocals.main, 52);
  });

  test("13. Array-pointer parameter int (*row)[3] and array of function pointers int (*ops[3])(int)", () => {
    const src = `
int sum_row_ptr(int (*row)[3], int r) {
  return row[r][0] + row[r][1] + row[r][2];
}

int add1(int x) { return x + 1; }
int mul2(int x) { return x * 2; }
int sqr(int x) { return x * x; }

int step(void) {
  int mat[2][3] = {{1, 2, 3}, {10, 20, 30}};
  int (*ops[3])(int) = {add1, mul2, sqr};
  int a = sum_row_ptr(mat, 1);
  int b = ops[0](4) + ops[1](5) + ops[2](3);
  return a + b;
}
`;
    const { result } = runOneStep(src);
    // a = 10+20+30 = 60; b = 5 + 10 + 9 = 24 => 84
    assert.equal(result, 84);
  });

  test("14. Anonymous nested structs/unions & flexible array members (uint8_t data[])", () => {
    const src = `
#include <stdint.h>
#include <stdlib.h>

struct Variant {
  int tag;
  union {
    int i_val;
    double d_val;
  };
  struct {
    int low;
    int high;
  };
};

struct Packet {
  int len;
  uint8_t data[];
};

int step(void) {
  struct Variant v = {0};
  v.tag = 1;
  v.i_val = 42;
  v.low = 7;
  v.high = 8;

  struct Packet *pkt = (struct Packet *)malloc((int)sizeof(struct Packet) + 4);
  pkt->len = 4;
  pkt->data[0] = 10;
  pkt->data[3] = 25;
  int ans = v.i_val + v.low + v.high + (int)sizeof(struct Packet) + (int)pkt->data[0] + (int)pkt->data[3];
  free(pkt);
  return ans;
}
`;
    const { result } = runOneStep(src);
    // 42 + 7 + 8 + 4 + 10 + 25 = 96
    assert.equal(result, 96);
  });

  test("15. Comma operator in for step & parenthesized comma expressions", async () => {
    const src = `
int main(void) {
  int i, j;
  int acc = 0;
  for (i = 0, j = 10; i < 4; i++, j -= 2) {
    acc += i * 10 + j;
  }
  int k = (acc += 1, acc + 5);
  return k;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // iter: (0+10)=10, (10+8)=18, (20+6)=26, (30+4)=34 -> acc=88; (acc+=1 -> 89, 89+5 = 94)
    assert.equal(res.finalLocals.main, 94);
  });

  test("16. C11 _Alignof / alignof & _Generic type-generic selection", () => {
    const src = `
#include <stdalign.h>

#define KIND(x) _Generic((x), int: 10, double: 20, default: 30)

int step(void) {
  int iv = 5;
  double dv = 3.14;
  char *sp = "hi";
  int g = KIND(iv) + KIND(dv) + KIND(sp);
  int al = (int)_Alignof(double) + (int)alignof(int);
  return g + al;
}
`;
    const { result } = runOneStep(src);
    // KIND: 10 + 20 + 30 = 60; alignof: 8 + 4 = 12 => 72
    assert.equal(result, 72);
  });

  test("17. Preprocessor #if defined(X), __LINE__, __STDC_VERSION__, and ISO C blue-paint macro guard", () => {
    const src = `
#define HAS_ALPHA 1
#define STEP_VAL (STEP_VAL + 10)

int step(void) {
  int STEP_VAL = 5;
  int v = STEP_VAL;
  int flag = 0;
#if defined(HAS_ALPHA) && !defined(MISSING_FLAG) && __STDC_VERSION__ >= 201112L
  flag = 100;
#endif
  int ln = __LINE__;
  return v + flag + (ln > 0 ? 1 : 0);
}
`;
    const prep = preprocessCSegment(src);
    const joined = prep.lines.join("\n");
    assert.ok(joined.includes("(STEP_VAL + 10)"), `Expected blue-paint non-recursive expansion in:\n${joined}`);

    const { result } = runOneStep(src);
    // (5 + 10) + 100 + 1 = 116
    assert.equal(result, 116);
  });

  test("18. Multi-file TU-isolated static functions and static variables in compileCWorkspace", async () => {
    const files = {
      "tu1.c": `
static int state_acc = 10;
static int helper(int x) {
  state_acc += x;
  return state_acc;
}
int tu1_run(int v) {
  return helper(v);
}
`,
      "tu2.c": `
static int state_acc = 100;
static int helper(int x) {
  state_acc += x * 2;
  return state_acc;
}
int tu2_run(int v) {
  return helper(v);
}
`,
      "main.c": `
int tu1_run(int v);
int tu2_run(int v);
int main(void) {
  return tu1_run(5) + tu2_run(5);
}
`,
    };
    const sim = await simulateCWorkspace(files, { entryFunction: "main", startTime: 0, stopTime: 0.01, dt: 0.01 });
    const mainIdx = sim.states.indexOf("main");
    // step 0: tu1=15, tu2=110 => 125
    assert.equal(sim.y[0]![mainIdx], 125);
    // step 1 (persistent per-TU statics): tu1=20, tu2=120 => 140
    assert.equal(sim.y[1]![mainIdx], 140);
  });

  test("19. Linear-memory vprintf & vsnprintf reading va_list arguments", async () => {
    const src = `
#include <stdio.h>
#include <stdarg.h>

int fmt_into(char *buf, int cap, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(buf, cap, fmt, ap);
  va_end(ap);
  return n;
}

int main(void) {
  char out[64];
  int len = fmt_into(out, 64, "k=%d s=%s f=%.1f", 7, "ok", 2.5);
  printf("%s", out);
  return len;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.ok((res.stdout ?? []).includes("k=7 s=ok f=2.5"), `Unexpected stdout: ${JSON.stringify(res.stdout)}`);
    assert.equal(res.y[0]![res.states.indexOf("main")], 14);
  });

  test("20. POSIX file descriptor operations: open, write, lseek, read, stat, close", async () => {
    const src = `
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>

int main(void) {
  int fd = open("/tmp/posix_test.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return -1;
  write(fd, "HelloPOSIX", 10);
  lseek(fd, 5, SEEK_SET);
  char buf[16];
  int nr = (int)read(fd, buf, 5);
  buf[nr] = 0;
  close(fd);

  struct stat st;
  if (stat("/tmp/posix_test.txt", &st) != 0) return -2;
  return nr * 100 + (int)st.st_size + (buf[0] == 'P' ? 1 : 0);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // nr=5 -> 500, st_size=10 -> +10, buf[0]=='P' -> +1 => 511
    assert.equal(res.y[0]![res.states.indexOf("main")], 511);
    assert.equal(res.files?.["/tmp/posix_test.txt"], "HelloPOSIX");
  });

  test("21. Wide-character <wchar.h> (mbstowcs, wcslen, wcscpy, wcscmp) & <locale.h> setlocale", async () => {
    const src = `
#include <locale.h>
#include <wchar.h>

int main(void) {
  const char *loc = setlocale(0, "");
  wchar_t wbuf[16];
  wchar_t wcopy[16];
  mbstowcs(wbuf, "hello", 16);
  wcscpy(wcopy, wbuf);
  int len = (int)wcslen(wcopy);
  int eq = wcscmp(wbuf, wcopy);
  return len * 10 + (eq == 0 ? 1 : 0) + (loc[0] == 'C' ? 100 : 0);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // len=5 -> 50 + eq==0 -> 1 + loc=='C' -> 100 => 151
    assert.equal(res.y[0]![res.states.indexOf("main")], 151);
  });

  test("22. _Complex / <complex.h> arithmetic (+, -, *, /, ==, !=, conj, cabs, carg, I)", async () => {
    const src = `
#include <complex.h>
#include <math.h>

static double complex add_scale(double complex a, double s) {
  return (a + s) * (1.0 - 1.0 * I);
}

int main(void) {
  double complex z = 3.0 + 4.0 * I;
  double complex w = 1.0 - 2.0 * I;
  double complex sum = z + w;   // 4 + 2i
  double complex diff = z - w;  // 2 + 6i
  double complex prod = z * w;  // (3+8) + (-6+4)i = 11 - 2i
  double complex quot = (10.0 + 0.0 * I) / (3.0 + 4.0 * I); // (30/25) + (-40/25)i = 1.2 - 1.6i
  double complex c = conj(z);   // 3 - 4i
  double r = cabs(z);           // 5.0
  double ph = carg(0.0 + 1.0 * I); // pi/2
  double complex promoted = 5.0;
  promoted += 2.0 * I;
  double complex s = add_scale(2.0 + 1.0 * I, 1.0); // (3 + i)(1 - i) = 4 - 2i

  int eq1 = (c == (3.0 - 4.0 * I)) ? 1 : 0;
  int ne1 = (z != w) ? 1 : 0;
  int ok =
    (int)creal(sum) * 1000 +
    (int)cimag(diff) * 100 +
    (int)creal(prod) * 10 +
    (int)r +
    (fabs(creal(quot) - 1.2) < 1e-9 && fabs(cimag(quot) + 1.6) < 1e-9 ? 1 : 0) +
    (fabs(ph - acos(0.0)) < 1e-6 ? 1 : 0) +
    (creal(promoted) == 5.0 && cimag(promoted) == 2.0 ? 1 : 0) +
    (creal(s) == 4.0 && cimag(s) == -2.0 ? 1 : 0) +
    eq1 + ne1;
  return ok;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 4*1000 + 6*100 + 11*10 + 5 + 1+1+1+1+1+1 = 4721
    assert.equal(res.y[0]![res.states.indexOf("main")], 4721);
  });

  test("23. _Static_assert, _Alignas, and __func__ predefined identifier", async () => {
    const src = `
#include <stdint.h>
#include <string.h>

_Static_assert(sizeof(long long) == 8, "long long must be 8 bytes");
_Static_assert((1 << 4) == 16 && 2 + 2 == 4, "constant integer arithmetic");

_Alignas(16) int g_aligned = 42;

int check_fn(void) {
  _Static_assert(sizeof(int) == 4, "int must be 4 bytes inside block");
  _Alignas(16) int local_buf[4] = {1, 2, 3, 4};
  uintptr_t ga = (uintptr_t)&g_aligned;
  uintptr_t la = (uintptr_t)&local_buf[0];
  int align_ok = ((ga % 16) == 0 && (la % 16) == 0) ? 1 : 0;
  int name_ok = (strcmp(__func__, "check_fn") == 0) ? 1 : 0;
  int sz = (int)sizeof(__func__); // 9 ("check_fn\\0")
  return align_ok * 100 + name_ok * 10 + sz + local_buf[0];
}

int main(void) {
  return check_fn();
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 1*100 + 1*10 + 9 + 1 = 120
    assert.equal(res.y[0]![res.states.indexOf("main")], 120);

    assert.throws(
      () =>
        compileCStep(`
_Static_assert(1 == 2, "expected compile-time failure");
int main(void) { return 0; }
`),
      /static_assert failed: expected compile-time failure/,
    );
  });

  test("24. 64-bit struct bitfields (uint64_t : 40, : 24, and signed int64_t : 36)", async () => {
    const src = `
#include <stdint.h>

struct Packed64 {
  uint64_t high40 : 40;
  uint64_t low24  : 24;
  int64_t  sig36  : 36;
};

int main(void) {
  struct Packed64 p = { 0x123456789aULL, 0xabcdefULL, -123456789LL };
  p.high40 += 1;
  uint64_t h = p.high40;
  uint64_t l = p.low24;
  int64_t s = p.sig36;
  int ok1 = (h == 0x123456789bULL) ? 1 : 0;
  int ok2 = (l == 0xabcdefULL) ? 1 : 0;
  int ok3 = (s == -123456789LL) ? 1 : 0;
  int sz_ok = (sizeof(struct Packed64) == 16) ? 1 : 0;
  return ok1 * 1000 + ok2 * 100 + ok3 * 10 + sz_ok;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.y[0]![res.states.indexOf("main")], 1111);
  });

  test("25. Functions returning function pointers int (*get_op(int))(int)", async () => {
    const src = `
static int add_ten(int x) { return x + 10; }
static int mul_three(int x) { return x * 3; }

int (*get_op(int kind))(int) {
  if (kind == 0) return add_ten;
  return mul_three;
}

int main(void) {
  int (*op0)(int) = get_op(0);
  int a = op0(5);           // 15
  int b = get_op(1)(7);     // 21
  int c = (*get_op(0))(2);  // 12
  return a * 100 + b * 10 + c;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 15*100 + 21*10 + 12 = 1722
    assert.equal(res.y[0]![res.states.indexOf("main")], 1722);
  });

  test("26. Linear-memory vsscanf over va_list", async () => {
    const src = `
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

static int parse_fmt(const char *input, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int n = vsscanf(input, fmt, ap);
  va_end(ap);
  return n;
}

int main(void) {
  int a = 0;
  double b = 0.0;
  char tag[16];
  int cnt = parse_fmt("42 3.5 ok", "%d %lf %s", &a, &b, tag);
  return cnt * 1000 + a * 10 + (b == 3.5 ? 1 : 0) + (strcmp(tag, "ok") == 0 ? 1 : 0);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 3*1000 + 42*10 + 1 + 1 = 3422
    assert.equal(res.y[0]![res.states.indexOf("main")], 3422);
  });

  test("27. Virtual POSIX <dirent.h> (opendir, readdir, rewinddir, closedir)", async () => {
    const src = `
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <string.h>

int main(void) {
  int fd1 = open("/vdir/alpha.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
  write(fd1, "a", 1);
  close(fd1);
  int fd2 = open("/vdir/sub/beta.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
  write(fd2, "b", 1);
  close(fd2);

  DIR *d = opendir("/vdir");
  if (!d) return -1;
  struct dirent *ent;
  int count = 0;
  int seen_alpha = 0;
  int seen_sub_dir = 0;
  while ((ent = readdir(d)) != NULL) {
    count++;
    if (strcmp(ent->d_name, "alpha.txt") == 0 && ent->d_type == DT_REG) seen_alpha = 1;
    if (strcmp(ent->d_name, "sub") == 0 && ent->d_type == DT_DIR) seen_sub_dir = 1;
  }
  rewinddir(d);
  int count2 = 0;
  while ((ent = readdir(d)) != NULL) count2++;
  closedir(d);

  return count * 100 + count2 * 10 + seen_alpha + seen_sub_dir * 2;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // count=2 -> 200, count2=2 -> 20, seen_alpha=1, seen_sub_dir*2=2 => 223
    assert.equal(res.y[0]![res.states.indexOf("main")], 223);
  });

  test("28. POSIX <regex.h> (regcomp, regexec with regmatch_t offsets, regfree)", async () => {
    const src = `
#include <regex.h>

int main(void) {
  regex_t rx;
  if (regcomp(&rx, "([a-z]+)=([0-9]+)", REG_EXTENDED | REG_ICASE) != 0) {
    return -1;
  }
  regmatch_t m[3];
  int rc1 = regexec(&rx, "key val=1234 end", 3, m, 0);
  int no_match = regexec(&rx, "no_digits_here", 3, m, 0);
  regfree(&rx);
  if (rc1 != 0 || no_match != REG_NOMATCH) return -2;
  // m[0] = "val=1234" [4..12], m[1] = "val" [4..7], m[2] = "1234" [8..12]
  return m[0].rm_so * 1000 + m[0].rm_eo * 100 + m[2].rm_so * 10 + m[2].rm_eo;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 4*1000 + 12*100 + 8*10 + 12 = 5292
    assert.equal(res.y[0]![res.states.indexOf("main")], 5292);
  });

  test("29. <wctype.h> classification and case conversion", async () => {
    const src = `
#include <wctype.h>

int main(void) {
  int score = 0;
  if (iswalpha('A') && !iswalpha('5')) score += 1;
  if (iswdigit('7') && iswalnum('Z')) score += 2;
  if (iswspace(' ') && iswxdigit('f')) score += 4;
  if (iswpunct('!') && iswprint('~') && !iswprint('\\n')) score += 8;
  if (iswupper('M') && !iswupper('m') && iswlower('m')) score += 16;
  if (towlower('G') == 'g' && towupper('q') == 'Q') score += 32;
  return score;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.y[0]![res.states.indexOf("main")], 63);
  });

  test("30. C11 torture test: Duff's device, deep recursion, unsigned wraparound, and heap churn", async () => {
    const src = `
#include <stdlib.h>
#include <stdint.h>

static void duff_copy(int *to, const int *from, int count) {
  int n = (count + 3) / 4;
  switch (count % 4) {
    case 0: do { *to++ = *from++;
    case 3:      *to++ = *from++;
    case 2:      *to++ = *from++;
    case 1:      *to++ = *from++;
            } while (--n > 0);
  }
}

static int deep_sum(int n) {
  if (n <= 0) return 0;
  return n + deep_sum(n - 1);
}

int main(void) {
  int src[10] = {1,2,3,4,5,6,7,8,9,10};
  int dst[10] = {0};
  duff_copy(dst, src, 10);
  int duff_ok = (dst[0] == 1 && dst[9] == 10) ? 1 : 0;

  int dsum = deep_sum(200); // 20100

  uint32_t wrap = 0xffffffffu;
  wrap += 5u; // 4

  int heap_sum = 0;
  for (int i = 0; i < 64; i++) {
    int *p = (int *)malloc(16 * sizeof(int));
    p[0] = i + 1;
    p[15] = i;
    heap_sum += p[0] - p[15]; // +1 each
    free(p);
  }

  return dsum + duff_ok * 100 + (int)wrap + heap_sum;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 20100 + 100 + 4 + 64 = 20268
    assert.equal(res.y[0]![res.states.indexOf("main")], 20268);
  });

  test("31. <complex.h> transcendentals (cexp, clog, csin, ccos, ctan, csqrt, cpow)", async () => {
    const src = `
#include <complex.h>
#include <math.h>

int main(void) {
  double complex z = 0.0 + acos(-1.0) * I; // i * pi
  double complex e_ipi = cexp(z);          // -1 + 0i
  double complex sq = csqrt(-4.0 + 0.0 * I); // 0 + 2i
  double complex lg = clog(cexp(1.5 + 0.5 * I)); // 1.5 + 0.5i
  double complex s = csin(1.0 + 0.5 * I);
  double complex c = ccos(1.0 + 0.5 * I);
  double complex t = ctan(1.0 + 0.5 * I);
  double complex ident = s * s + c * c;    // 1 + 0i
  double complex ratio_diff = t - (s / c); // 0 + 0i
  double complex p = cpow(1.0 + 1.0 * I, 2.0 + 0.0 * I); // (1+i)^2 = 0 + 2i

  int ok = 0;
  if (fabs(creal(e_ipi) + 1.0) < 1e-9 && fabs(cimag(e_ipi)) < 1e-9) ok += 1;
  if (fabs(creal(sq)) < 1e-9 && fabs(cimag(sq) - 2.0) < 1e-9) ok += 2;
  if (fabs(creal(lg) - 1.5) < 1e-9 && fabs(cimag(lg) - 0.5) < 1e-9) ok += 4;
  if (fabs(creal(ident) - 1.0) < 1e-9 && fabs(cimag(ident)) < 1e-9) ok += 8;
  if (cabs(ratio_diff) < 1e-9) ok += 16;
  if (fabs(creal(p)) < 1e-9 && fabs(cimag(p) - 2.0) < 1e-9) ok += 32;
  return ok;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.y[0]![res.states.indexOf("main")], 63);
  });

  test("32. sscanf scansets (%[a-z], %[^,]), field width (%3s), and %n offset", async () => {
    const src = `
#include <stdio.h>
#include <string.h>

int main(void) {
  char word[16] = {0};
  char until_comma[16] = {0};
  char short3[8] = {0};
  int val = 0;
  int pos1 = -1;
  int pos2 = -1;

  int n1 = sscanf("abc123rest", "%[a-z]%d%n%3s", word, &val, &pos1, short3);
  int n2 = sscanf("hello world,tail", "%[^,]%n", until_comma, &pos2);

  int ok = 0;
  if (n1 == 3 && strcmp(word, "abc") == 0 && val == 123) ok += 1;
  if (pos1 == 6 && strcmp(short3, "res") == 0) ok += 2;
  if (n2 == 1 && strcmp(until_comma, "hello world") == 0 && pos2 == 11) ok += 4;
  return ok;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.y[0]![res.states.indexOf("main")], 7);
  });

  test("33. Preprocessor #if char literals ('A' == 65), computed #include MACRO, and _Pragma", async () => {
    const src = `
#define LIM_HDR <limits.h>
#include LIM_HDR
_Pragma("GCC diagnostic ignored \\"-Wunused\\"")

#if 'A' == 65 && '\\n' == 10 && defined(INT_MAX)
static int char_cond = 10;
#else
static int char_cond = 0;
#endif

int main(void) {
  return char_cond + (INT_MAX > 0 ? 32 : 0);
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.y[0]![res.states.indexOf("main")], 42);
  });

  test("34. POSIX <regex.h> Basic Regular Expressions (BRE without REG_EXTENDED)", async () => {
    const src = `
#include <regex.h>

int main(void) {
  regex_t rx;
  // In C string literal inside JS template literal: \\\\( passes \\( to regcomp
  if (regcomp(&rx, "\\\\([a-z]\\\\+\\\\):\\\\([0-9]\\\\+\\\\)", 0) != 0) {
    return -1;
  }
  regmatch_t m[3];
  int rc = regexec(&rx, "id=foo:987!", 3, m, 0);
  regfree(&rx);
  if (rc != 0) return -2;
  // m[0] = "foo:987" [3..10], m[1] = "foo" [3..6], m[2] = "987" [7..10]
  return m[0].rm_so * 1000 + m[0].rm_eo * 100 + m[1].rm_so * 10 + m[2].rm_so;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    // 3*1000 + 10*100 + 3*10 + 7 = 4037
    assert.equal(res.y[0]![res.states.indexOf("main")], 4037);
  });

  test("35. Wide formatted swprintf and <uchar.h> mbrtoc16 / c16rtomb", async () => {
    const src = `
#include <wchar.h>
#include <uchar.h>
#include <string.h>

int main(void) {
  wchar_t wfmt[32];
  wchar_t wout[32];
  mbstowcs(wfmt, "num=%d tag=%s", 32);
  int nw = swprintf(wout, 32, wfmt, 42, "ok");

  char back[32];
  wcstombs(back, wout, 32);

  mbstate_t st = {0, 0};
  const char utf8_e_acute[4] = {(char)0xc3, (char)0xa9, 0, 0}; // U+00E9
  char16_t c16 = 0;
  size_t r1 = mbrtoc16(&c16, utf8_e_acute, 4, &st);

  char mb_out[8] = {0};
  size_t r2 = c16rtomb(mb_out, c16, &st);

  int ok = 0;
  if (nw == 13 && strcmp(back, "num=42 tag=ok") == 0) ok += 1;
  if (r1 == 2 && c16 == 0x00e9) ok += 2;
  if (r2 == 2 && (unsigned char)mb_out[0] == 0xc3 && (unsigned char)mb_out[1] == 0xa9) ok += 4;
  return ok;
}
`;
    const res = await simulateCRoutine(src, { startTime: 0, stopTime: 0.01, dt: 0.01 });
    assert.equal(res.y[0]![res.states.indexOf("main")], 7);
  });
});
