// SPDX-License-Identifier: AGPL-3.0-or-later

import { globalLibraryRegistry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  C_STD_LIB_HEADERS,
  C_STD_LIB_NAME,
  C_STD_LIB_PROFILES,
  C_STD_LIB_URI_PREFIX,
  C_STD_LIB_VERSION,
  compileCStep,
  ensureBuiltInCLibraryRegistered,
  getCCompletions,
  getCDefinition,
  getCHover,
  getCParser,
  getStdCHeaderDeclarations,
  getStdCHeaderSource,
  getStdCHeaderSymbols,
  lintCSource,
  lintCWorkspace,
  listStdCHeaders,
  runWasmWithCLibc,
  simulateCRoutine,
} from "../src/index.js";
import { preprocessCSource } from "../src/lints/index.js";

describe("@modelscript/c Cleanroom Standard Library (libc)", () => {
  test("1. All 49 cleanroom C11/POSIX headers parse cleanly with the WASM GLR parser (zero syntax errors)", async () => {
    const parser = await getCParser();
    const headers = listStdCHeaders();
    assert.ok(headers.length >= 49, `Expected >= 49 headers, got ${headers.length}`);

    for (const headerName of headers) {
      const src = C_STD_LIB_HEADERS[headerName];
      assert.ok(src && src.length > 0, `Header <${headerName}> should not be empty`);

      const { blanked } = preprocessCSource(src, new Map([["__MODELSCRIPT__", "1"]]));
      const tree = parser.parse(blanked);
      assert.ok(tree?.rootNode, `Header <${headerName}> should produce a CST`);
      assert.equal(tree.rootNode.hasError, false, `Header <${headerName}> produced WASM GLR syntax errors:\n${src}`);

      const syms = getStdCHeaderSymbols(headerName);
      assert.ok(syms, `getStdCHeaderSymbols should extract symbols for <${headerName}>`);
    }
  });

  test("2. Built-in libc registers in globalLibraryRegistry with zero I/O and supports freestanding filtering", () => {
    const pkg = ensureBuiltInCLibraryRegistered();
    assert.equal(pkg.packageName, C_STD_LIB_NAME);
    assert.equal(pkg.version, C_STD_LIB_VERSION);

    const pkgs = globalLibraryRegistry.getPackagesForLanguage("c");
    assert.ok(pkgs.some((p) => p.packageName === "libc" && p.version === "11.0.0"));
    assert.ok(pkg.symbols.length >= 200);

    const freestandingHeaders = listStdCHeaders({ freestanding: true });
    assert.ok(freestandingHeaders.includes("stdint.h"));
    assert.ok(freestandingHeaders.includes("stddef.h"));
    assert.ok(freestandingHeaders.includes("limits.h"));
    assert.ok(!freestandingHeaders.includes("stdio.h"));
    assert.ok(!freestandingHeaders.includes("unistd.h"));

    assert.ok(getStdCHeaderSource("stdint.h", { freestanding: true }));
    assert.equal(getStdCHeaderSource("stdio.h", { freestanding: true }), undefined);
    assert.equal(C_STD_LIB_PROFILES["pthread.h"], "posix");
  });

  test("3. Linter enforces #include scoping and freestanding mode", () => {
    const withoutHeader = `
int check_char(int ch) {
  return isalpha(ch);
}
`;
    const diagsWithout = lintCSource(withoutHeader);
    assert.ok(
      diagsWithout.some((d) => d.code === 8429 && d.message.includes("'isalpha'")),
      `Expected M8429 implicit declaration for isalpha without <ctype.h>, got ${JSON.stringify(diagsWithout)}`,
    );

    const withHeaders = `
#include <ctype.h>
#include <limits.h>
#include <errno.h>
#include <unistd.h>
#include <pthread.h>

int check_all(int ch) {
  pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;
  pthread_mutex_init(&m, 0);
  if (isalpha(ch) && ch < INT_MAX && errno != EDOM) {
    usleep(10);
  }
  pthread_mutex_destroy(&m);
  return toupper(ch);
}
`;
    const diagsWith = lintCSource(withHeaders);
    const errors = diagsWith.filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 errors with stdlib headers, got ${JSON.stringify(diagsWith)}`);

    const freestandingErrors = lintCSource(`#include <stdio.h>\nint f(void) { return 0; }\n`, {
      freestanding: true,
    });
    assert.ok(
      freestandingErrors.some((d) => d.code === 8433 && d.message.includes("stdio.h")),
      `Expected M8433 for hosted <stdio.h> in freestanding mode, got ${JSON.stringify(freestandingErrors)}`,
    );

    const freestandingOk = lintCSource(
      `#include <stdint.h>\n#include <limits.h>\nuint32_t g(void) { return INT_MAX; }\n`,
      {
        freestanding: true,
      },
    );
    assert.equal(
      freestandingOk.filter((d) => d.severity === "error").length,
      0,
      `Freestanding headers should pass in freestanding mode: ${JSON.stringify(freestandingOk)}`,
    );
  });

  test("4. Multi-file lintCWorkspace resolves #include <...> against libc and honors local -isystem overrides", () => {
    const diags = lintCWorkspace(
      [
        {
          uri: "file:///project/main.c",
          content: `
#include <ctype.h>
#include <math.h>
#include <stm32f4xx.h>

double compute(int c, double x) {
  if (isdigit(c)) {
    return hypot(x, M_PI);
  }
  return 0.0;
}
`,
        },
      ],
      "file:///project/main.c",
    );
    const errors = diags.filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Unexpected workspace errors: ${JSON.stringify(diags)}`);

    // Override <custom_math.h> or override <ctype.h> in workspace takes precedence
    const overrideDiags = lintCWorkspace(
      [
        {
          uri: "file:///project/include/ctype.h",
          content: `int custom_ctype_helper(int c);`,
        },
        {
          uri: "file:///project/app.c",
          content: `
#include <ctype.h>
int run(int c) {
  return custom_ctype_helper(c);
}
`,
        },
      ],
      "file:///project/app.c",
    );
    assert.equal(
      overrideDiags.filter((d) => d.severity === "error").length,
      0,
      `Workspace header override should resolve cleanly: ${JSON.stringify(overrideDiags)}`,
    );
  });

  test("5. C LSP provides stdlib hover, #include <...> & symbol completions, and go-to-definition", () => {
    const code = `#include <stdio.h>
#include <math.h>

int main(void) {
  double r = hypot(3.0, 4.0);
  printf("r=%f\\n", r);
  return 0;
}
`;
    const includeHover = getCHover(code, { line: 0, character: 12 });
    assert.ok(includeHover && includeHover.contents.value.includes("<stdio.h>"));

    const fnHover = getCHover(code, { line: 4, character: 14 });
    assert.ok(
      fnHover && fnHover.contents.value.includes("hypot"),
      `Expected hypot hover, got ${JSON.stringify(fnHover)}`,
    );
    assert.ok(fnHover.contents.value.includes("<math.h>"));

    const incCompletions = getCCompletions("#include <std", { line: 0, character: 13 });
    assert.ok(incCompletions.some((c) => c.label === "stdio.h"));
    assert.ok(incCompletions.some((c) => c.label === "stdint.h"));
    assert.ok(incCompletions.some((c) => c.label === "stdlib.h"));

    const codeCompletions = getCCompletions(code, { line: 5, character: 2 });
    assert.ok(codeCompletions.some((c) => c.label === "hypot"));
    assert.ok(codeCompletions.some((c) => c.label === "snprintf"));

    const incDef = getCDefinition(code, { line: 0, character: 12 });
    assert.ok(incDef);
    assert.equal(C_STD_LIB_URI_PREFIX, "file:///packages/libc/include/");
    assert.equal(incDef.uri, `${C_STD_LIB_URI_PREFIX}stdio.h`);

    const symDef = getCDefinition(code, { line: 4, character: 14 });
    assert.ok(symDef);
    assert.equal(symDef.uri, `${C_STD_LIB_URI_PREFIX}math.h`);
    const mathDecls = getStdCHeaderDeclarations("math.h");
    const hypotDecl = mathDecls.find((d) => d.name === "hypot");
    assert.ok(hypotDecl);
    assert.equal(symDef.range.start.line, hypotDecl.line - 1);
  });

  test("6. C simulator executes <math.h>, <stdlib.h>, <string.h>, <ctype.h>, <stdio.h>, <time.h>, <unistd.h>, <assert.h>, <pthread.h>", async () => {
    const mathRes = await simulateCRoutine(
      `
#include <math.h>
double step(double u) {
  double a = hypot(u, 4.0);
  double b = copysign(round(2.6), -1.0);
  double c = sin(M_PI / 2.0) + fabsf(-1.5f);
  return a + b + c;
}
`,
      { startTime: 0, stopTime: 0.02, dt: 0.01, inputs: { u: 3.0 } },
    );
    const stepIdx = mathRes.states.indexOf("step");
    // hypot(3, 4) = 5, copysign(3, -1) = -3, sin(pi/2) + 1.5 = 2.5 => 4.5
    assert.ok(Math.abs((mathRes.y[0]![stepIdx] ?? 0) - 4.5) < 1e-6, `Expected 4.5, got ${mathRes.y[0]![stepIdx]}`);

    const stdlibSrc = `
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <stdio.h>
#include <time.h>
#include <unistd.h>
#include <assert.h>
#include <pthread.h>

double step(double u) {
  pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;
  pthread_mutex_init(&m, NULL);
  pthread_mutex_lock(&m);
  srand(42);
  int r1 = rand();
  int r2 = abs(-7) + atoi("13") + (isdigit('5') ? 1 : 0) + (toupper('a') == 'A' ? 1 : 0);
  double *buf = malloc(4 * sizeof(double));
  buf[0] = u;
  buf[1] = 2.0 * u;
  double sum = buf[0] + buf[1];
  free(buf);
  usleep(10);
  clock_t clk = clock();
  assert(sum > 0.0);
  if (FIRST_STEP) {
    printf("step u=%.1f sum=%.1f clk=%d\\n", u, sum, (int)clk);
  }
  pthread_mutex_unlock(&m);
  return sum + r2 + (r1 >= 0 ? 0.0 : 1.0);
}
`;
    const compiled = compileCStep(stdlibSrc);
    const outMap = new Map<string, number>();
    compiled.step({
      time: 0.5,
      dt: 0.01,
      firstStep: true,
      inputs: () => 5.0,
      setOutput: (p, v) => outMap.set(p, v),
      statesReal: new Float64Array(2),
      statesInt: new Int32Array(2),
    });
    // sum = 5 + 10 = 15, r2 = 7 + 13 + 1 + 1 = 22 => 37
    assert.equal(outMap.get("step"), 37);

    const simRes = await simulateCRoutine(stdlibSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { u: 5.0 },
    });
    assert.ok(simRes.stdout && simRes.stdout.length === 1);
    assert.ok(simRes.stdout[0]!.includes("step u=5.0 sum=15.0"));
    assert.equal(simRes.assertions, undefined);
  });

  test("7. C simulator executes FILE* streams, sscanf, clock_gettime/gettimeofday structs, qsort/bsearch, and string tokens", async () => {
    const src = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/time.h>
#include <errno.h>

int cmp_asc(const void *a, const void *b) {
  double va = *(const double *)a;
  double vb = *(const double *)b;
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

double step(void) {
  FILE *fp = fopen("sensor.log", "w");
  fwrite("42,3.5", 1, 6, fp);
  rewind(fp);
  char line[32];
  fgets(line, 32, fp);
  fclose(fp);

  int iv = 0;
  double dv = 0.0;
  int scanned = sscanf(line, "%d,%lf", &iv, &dv);

  double arr[4] = {9.0, 2.0, 7.0, 4.0};
  qsort(arr, 4, sizeof(double), cmp_asc);
  double found = bsearch(7.0, arr, 4, sizeof(double), cmp_asc);

  struct timespec tp;
  clock_gettime(CLOCK_MONOTONIC, &tp);
  struct timeval tv;
  gettimeofday(&tv, NULL);

  int spn = strspn("aaab", "a");
  char *tok1 = strtok("x:y:z", ":");
  char *tok2 = strtok(NULL, ":");
  int tokOk = (strcmp(tok1, "x") == 0 && strcmp(tok2, "y") == 0) ? 1 : 0;

  return scanned + iv + dv + arr[0] + found + tp.tv_sec + tv.tv_usec + spn + tokOk;
}
`;
    const compiled = compileCStep(src);
    const outMap = new Map<string, number>();
    compiled.step({
      time: 2.0005,
      dt: 0.01,
      firstStep: true,
      inputs: () => 0,
      setOutput: (p, v) => outMap.set(p, v),
      statesReal: new Float64Array(2),
      statesInt: new Int32Array(2),
    });
    // scanned(2) + iv(42) + dv(3.5) + arr[0](2) + found(7) + tv_sec(2) + tv_usec(500) + spn(3) + tokOk(1) = 562.5
    assert.ok(Math.abs((outMap.get("step") ?? 0) - 562.5) < 1e-4, `Expected 562.5, got ${outMap.get("step")}`);
  });

  test("8. C simulator supports fprintf/fputs to FILE*, stderr, pre-seeded stdin, and pre-seeded virtual files", async () => {
    const src = `
#include <stdio.h>

double step(void) {
  int inVal = 0;
  int n = 0;
  if (FIRST_STEP) {
    n = scanf("%d", &inVal);
    FILE *inFp = fopen("config.txt", "r");
    int cfg = 0;
    if (inFp != NULL) {
      fscanf(inFp, "%d", &cfg);
      fclose(inFp);
    }
    FILE *outFp = fopen("out.log", "w");
    fprintf(outFp, "val=%d,", inVal + cfg);
    fputs("ok", outFp);
    fclose(outFp);
    fprintf(stderr, "warn:%d", inVal);
    return (double)(n + inVal + cfg);
  }
  return 0.0;
}
`;
    const res = await simulateCRoutine(src, {
      startTime: 0,
      stopTime: 0.01,
      dt: 0.01,
      stdin: "15",
      files: { "config.txt": "27" },
    });

    const stepIdx = res.states.indexOf("step");
    // n(1) + inVal(15) + cfg(27) = 43
    assert.equal(res.y[0]![stepIdx], 43);
    assert.deepEqual(res.stderr, ["warn:15"]);
    assert.equal(res.files?.["out.log"], "val=42,ok");
    assert.equal(res.files?.["config.txt"], "27");
  });

  test("9. C simulator executes <fenv.h>, <semaphore.h>, <threads.h>, <netinet/in.h>, and <unistd.h> FS helpers", async () => {
    const res = await simulateCRoutine(
      `
#include <fenv.h>
#include <semaphore.h>
#include <threads.h>
#include <netinet/in.h>
#include <unistd.h>
#include <string.h>

double step(void) {
  fesetround(FE_DOWNWARD);
  int rmode = fegetround();
  feraiseexcept(FE_INEXACT);
  int ex = fetestexcept(FE_ALL_EXCEPT);
  feclearexcept(FE_ALL_EXCEPT);

  sem_t s;
  sem_init(&s, 0, 2);
  sem_wait(&s);
  int sval = 0;
  sem_getvalue(&s, &sval);
  sem_post(&s);
  sem_destroy(&s);

  mtx_t m;
  mtx_init(&m, mtx_plain);
  mtx_lock(&m);
  mtx_unlock(&m);
  mtx_destroy(&m);

  uint16_t net16 = htons(0x1234);
  uint16_t host16 = ntohs(net16);

  chdir("/sim");
  char cwd[32];
  getcwd(cwd, 32);
  int hasFile = access("data.bin", F_OK);
  unlink("data.bin");
  int afterUnlink = access("data.bin", F_OK);

  return (rmode == FE_DOWNWARD ? 1 : 0) + ex + sval + (net16 == 0x3412 && host16 == 0x1234 ? 1 : 0)
       + (strcmp(cwd, "/sim") == 0 ? 1 : 0) + (hasFile == 0 && afterUnlink == -1 ? 1 : 0);
}
`,
      {
        startTime: 0,
        stopTime: 0.01,
        dt: 0.01,
        files: { "data.bin": "abc" },
      },
    );
    const stepIdx = res.states.indexOf("step");
    // 1 + FE_INEXACT(32) + sval(1) + 1 + 1 + 1 = 37
    assert.equal(res.y[0]![stepIdx], 37);
    assert.equal(res.files?.["data.bin"], undefined);
  });

  test("10. WebAssembly / WASI bridge (runWasmWithCLibc) executes fd_write, clock_time_get, random_get, env.hypot, and proc_exit", async () => {
    const enc = new TextEncoder();
    const uleb = (n: number): number[] => {
      const out: number[] = [];
      do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n !== 0) b |= 0x80;
        out.push(b);
      } while (n !== 0);
      return out;
    };
    const strBytes = (s: string): number[] => {
      const b = Array.from(enc.encode(s));
      return [...uleb(b.length), ...b];
    };
    const sec = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];
    const f64Bytes = (v: number): number[] => {
      const buf = new ArrayBuffer(8);
      new DataView(buf).setFloat64(0, v, true);
      return Array.from(new Uint8Array(buf));
    };

    // Types:
    // 0: (i32, i32, i32, i32) -> i32   [fd_write]
    // 1: (i32, i64, i32) -> i32        [clock_time_get]
    // 2: (i32, i32) -> i32             [random_get]
    // 3: (i32) -> ()                   [proc_exit]
    // 4: (f64, f64) -> f64             [hypot]
    // 5: () -> f64                     [_start]
    const typeSec = sec(
      1,
      [
        6, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7e, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f,
        0x60, 1, 0x7f, 0, 0x60, 2, 0x7c, 0x7c, 1, 0x7c, 0x60, 0, 1, 0x7c,
      ],
    );

    // Imports (indices 0..4):
    const importSec = sec(2, [
      5,
      ...strBytes("wasi_snapshot_preview1"),
      ...strBytes("fd_write"),
      0x00,
      0,
      ...strBytes("wasi_snapshot_preview1"),
      ...strBytes("clock_time_get"),
      0x00,
      1,
      ...strBytes("wasi_snapshot_preview1"),
      ...strBytes("random_get"),
      0x00,
      2,
      ...strBytes("wasi_snapshot_preview1"),
      ...strBytes("proc_exit"),
      0x00,
      3,
      ...strBytes("env"),
      ...strBytes("hypot"),
      0x00,
      4,
    ]);

    const funcSec = sec(3, [1, 5]); // func 5 -> type 5
    const memSec = sec(5, [1, 0x00, 1]); // 1 page
    const exportSec = sec(7, [2, ...strBytes("memory"), 0x02, 0, ...strBytes("run"), 0x00, 5]);

    // Data segment at offset 0:
    // 0..7: iovec { ptr=16, len=5 }, 8..15: nwritten/scratch, 16..20: "hello"
    const dataPayload = [16, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...Array.from(enc.encode("hello"))];
    const dataSec = sec(11, [1, 0, 0x41, 0, 0x0b, ...uleb(dataPayload.length), ...dataPayload]);

    // Code for func 5 ("run"):
    // fd_write(1, 0, 1, 8); drop
    // clock_time_get(0, 0i64, 32); drop
    // random_get(40, 4); drop
    // return hypot(3.0, 4.0)
    const runBody = [
      0, // 0 locals
      0x41,
      1,
      0x41,
      0,
      0x41,
      1,
      0x41,
      8,
      0x10,
      0,
      0x1a,
      0x41,
      0,
      0x42,
      0,
      0x41,
      32,
      0x10,
      1,
      0x1a,
      0x41,
      40,
      0x41,
      4,
      0x10,
      2,
      0x1a,
      0x44,
      ...f64Bytes(3.0),
      0x44,
      ...f64Bytes(4.0),
      0x10,
      4,
      0x0b,
    ];
    const codeSec = sec(10, [1, ...uleb(runBody.length), ...runBody]);

    const wasmBytes = new Uint8Array([
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      ...typeSec,
      ...importSec,
      ...funcSec,
      ...memSec,
      ...exportSec,
      ...codeSec,
      ...dataSec,
    ]);

    assert.equal(WebAssembly.validate(wasmBytes), true, "Generated test WASM binary must be valid");
    const res = await runWasmWithCLibc(wasmBytes, {
      entry: "run",
      time: 2.5,
    });
    assert.deepEqual(res.stdout, ["hello"]);
    const mem = res.exports["memory"] as WebAssembly.Memory;
    const view = new DataView(mem.buffer);
    assert.equal(view.getBigUint64(32, true), 2_500_000_000n);
    const randSum = view.getUint8(40) + view.getUint8(41) + view.getUint8(42) + view.getUint8(43);
    assert.ok(randSum > 0, "random_get should populate buffer deterministically");
    // Re-run hypot via export on a second run or check direct return via exports.run()
    const val = (res.exports["run"] as () => number)();
    assert.equal(val, 5.0);
  });
});
