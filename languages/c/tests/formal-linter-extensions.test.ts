// SPDX-License-Identifier: AGPL-3.0-or-later

import { getSharedVerificationProofCache, verifyBindCBoundary } from "@modelscript/formal";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  extractBindCCPrototypes,
  lintC,
  lintCWorkspace,
  validateC,
  verifyCCfgExtended,
  verifyCRoutineUnified,
  verifyCShape,
  verifyCTaintAndBuffers,
} from "../src/index.js";

describe("@modelscript/c Formal Verification, AI Suppression & LSP Extensions", () => {
  test("FloatErrorDomain in validateC: surfaces C_VERIFY_FLOAT_PRECISION and C_VERIFY_NAN_INF", () => {
    const cancelCode = `
float cancel_err(void) {
  float a = 1e8f;
  float b = 1.0f;
  float c = (a + b) - a;
  return c;
}
`;
    const cancelDiags = validateC(cancelCode, {
      floatPrecision: "float32",
      floatErrorTolerance: 1e-4,
      checkFloatPrecision: true,
    });
    assert.ok(
      cancelDiags.some((d) => d.code === "C_VERIFY_FLOAT_PRECISION"),
      `Expected C_VERIFY_FLOAT_PRECISION in validateC, got: ${JSON.stringify(cancelDiags)}`,
    );

    const nanCode = `
double nan_fn(void) {
  double x = 0.0 / 0.0;
  return x;
}
`;
    const nanDiags = validateC(nanCode, {
      floatPrecision: "float64",
      checkFloatNanInf: true,
    });
    assert.ok(
      nanDiags.some((d) => d.code === "C_VERIFY_NAN_INF"),
      `Expected C_VERIFY_NAN_INF in validateC, got: ${JSON.stringify(nanDiags)}`,
    );
  });

  test("TypestateDomain: FILE_PROTOCOL, MUTEX_PROTOCOL lock-order cycles, HEAP_LEAK, IRQ_PROTOCOL, and DMA_PROTOCOL", () => {
    // 1. FILE_PROTOCOL + MUTEX_PROTOCOL cross-function lock-order inversion
    const fileAndMutexSrc = `
void bad_file_ops(void) {
  FILE *fp = fopen("out.txt", "w");
  if (fp != NULL) {
    char buf[8];
    fread(buf, 1, 8, fp);
    fclose(fp);
  }
  FILE *leaked = fopen("leak.txt", "r");
}

void thread_a(void) {
  pthread_mutex_t m1;
  pthread_mutex_t m2;
  pthread_mutex_lock(&m1);
  pthread_mutex_lock(&m2);
  pthread_mutex_unlock(&m2);
  pthread_mutex_unlock(&m1);
}

void thread_b(void) {
  pthread_mutex_t m1;
  pthread_mutex_t m2;
  pthread_mutex_lock(&m2);
  pthread_mutex_lock(&m1);
  pthread_mutex_unlock(&m1);
  pthread_mutex_unlock(&m2);
}
`;
    const cfgRes = verifyCCfgExtended(fileAndMutexSrc);
    assert.ok(
      cfgRes.typestateViolations.some((v) => v.protocol === "FILE_PROTOCOL" && v.message.includes("write-only")),
      `Expected FILE_PROTOCOL write-only violation, got: ${JSON.stringify(cfgRes.typestateViolations)}`,
    );
    assert.ok(
      cfgRes.typestateViolations.some((v) => v.protocol === "FILE_PROTOCOL" && v.message.includes("leaked")),
      `Expected FILE_PROTOCOL leak violation, got: ${JSON.stringify(cfgRes.typestateViolations)}`,
    );
    assert.ok(
      cfgRes.typestateViolations.some((v) => v.protocol === "MUTEX_PROTOCOL" && v.message.includes("cycle")),
      `Expected MUTEX_PROTOCOL lock-order cycle violation, got: ${JSON.stringify(cfgRes.typestateViolations)}`,
    );

    const lspFileMutex = validateC(fileAndMutexSrc, { shape: false, taint: false });
    assert.ok(
      lspFileMutex.some((d) => d.source === "c-typestate" && d.message.includes("cycle")),
      `Expected lock-order cycle in validateC, got: ${JSON.stringify(lspFileMutex)}`,
    );

    // 2. IRQ_PROTOCOL: unbalanced / double / left disabled vs balanced
    const badIrqSrc = `
void irq_bad(void) {
  __disable_irq();
  __disable_irq();
}
void irq_unbalanced(void) {
  __enable_irq();
}
`;
    const irqRes = verifyCCfgExtended(badIrqSrc);
    assert.ok(
      irqRes.typestateViolations.some((v) => v.rule === "IRQ_DOUBLE_DISABLE"),
      `Expected IRQ_DOUBLE_DISABLE, got: ${JSON.stringify(irqRes.typestateViolations)}`,
    );
    assert.ok(
      irqRes.typestateViolations.some((v) => v.rule === "IRQ_LEFT_DISABLED"),
      `Expected IRQ_LEFT_DISABLED, got: ${JSON.stringify(irqRes.typestateViolations)}`,
    );
    assert.ok(
      irqRes.typestateViolations.some((v) => v.rule === "IRQ_UNBALANCED_ENABLE"),
      `Expected IRQ_UNBALANCED_ENABLE, got: ${JSON.stringify(irqRes.typestateViolations)}`,
    );

    const cleanIrqSrc = `
void irq_ok(void) {
  disable_irq();
  enable_irq();
}
`;
    const cleanIrqRes = verifyCCfgExtended(cleanIrqSrc);
    assert.equal(cleanIrqRes.typestateViolations.length, 0);

    // 3. DMA_PROTOCOL: CPU write while active & exit while active vs dma_wait
    const badDmaSrc = `
void dma_race(void) {
  unsigned char tx_buf[32];
  dma_start(tx_buf, 32);
  tx_buf[0] = 0xAA;
}
`;
    const dmaRes = verifyCCfgExtended(badDmaSrc);
    assert.ok(
      dmaRes.typestateViolations.some((v) => v.rule === "DMA_CPU_WRITE_RACE"),
      `Expected DMA_CPU_WRITE_RACE, got: ${JSON.stringify(dmaRes.typestateViolations)}`,
    );
    assert.ok(
      dmaRes.typestateViolations.some((v) => v.rule === "DMA_ACTIVE_ON_EXIT"),
      `Expected DMA_ACTIVE_ON_EXIT, got: ${JSON.stringify(dmaRes.typestateViolations)}`,
    );

    const cleanDmaSrc = `
void dma_ok(void) {
  unsigned char tx_buf[32];
  dma_start(tx_buf, 32);
  dma_wait(tx_buf);
  tx_buf[0] = 0xAA;
}
`;
    const cleanDmaRes = verifyCCfgExtended(cleanDmaSrc);
    assert.equal(cleanDmaRes.typestateViolations.length, 0);

    // 4. HEAP_LEAK_PROTOCOL
    const heapLeakSrc = `
void leak_mem(void) {
  int *p = malloc(16);
}
`;
    const heapLeakRes = verifyCCfgExtended(heapLeakSrc);
    assert.ok(
      heapLeakRes.typestateViolations.some((v) => v.protocol === "HEAP_LEAK_PROTOCOL"),
      `Expected HEAP_LEAK_PROTOCOL leak violation, got: ${JSON.stringify(heapLeakRes.typestateViolations)}`,
    );
  });

  test("ShapeDomain (verifyCShape & validateC): detects null deref, cycle, leak, and broken dlseg symmetry", () => {
    const nullDerefSrc = `
typedef struct Node {
  int val;
  struct Node *next;
} Node;

void bad_traverse(Node *p) {
  p->val = 1;
}

void post_loop_deref(Node *head) {
  Node *cur = head;
  while (cur != NULL) {
    cur = cur->next;
  }
  cur->val = 2;
}
`;
    const nullRes = verifyCShape(nullDerefSrc);
    assert.ok(
      nullRes.diagnostics.filter((d) => d.code === "C_VERIFY_SHAPE_NULL_DEREF").length >= 2,
      `Expected C_VERIFY_SHAPE_NULL_DEREF diagnostics, got: ${JSON.stringify(nullRes.diagnostics)}`,
    );

    const safeTraverseSrc = `
typedef struct Node {
  int val;
  struct Node *next;
} Node;

void safe_traverse(Node *head) {
  Node *cur = head;
  while (cur != NULL) {
    cur->val = 0;
    cur = cur->next;
  }
}
`;
    const safeTraverseRes = verifyCShape(safeTraverseSrc);
    assert.equal(
      safeTraverseRes.diagnostics.length,
      0,
      `Expected clean traversal, got: ${JSON.stringify(safeTraverseRes.diagnostics)}`,
    );

    const cycleSrc = `
typedef struct Node {
  int val;
  struct Node *next;
} Node;

void make_cycle(void) {
  Node *a = malloc(sizeof(Node));
  a->next = a;
}
`;
    const cycleRes = verifyCShape(cycleSrc);
    assert.ok(
      cycleRes.diagnostics.some((d) => d.code === "C_VERIFY_SHAPE_CYCLE"),
      `Expected C_VERIFY_SHAPE_CYCLE, got: ${JSON.stringify(cycleRes.diagnostics)}`,
    );

    const leakSrc = `
typedef struct Node {
  int val;
  struct Node *next;
} Node;

void leak_list(void) {
  Node *a = malloc(sizeof(Node));
  a = NULL;
}
`;
    const leakRes = verifyCShape(leakSrc);
    assert.ok(
      leakRes.diagnostics.some((d) => d.code === "C_VERIFY_SHAPE_LEAK"),
      `Expected C_VERIFY_SHAPE_LEAK, got: ${JSON.stringify(leakRes.diagnostics)}`,
    );

    const brokenDlsegSrc = `
typedef struct DNode {
  int val;
  struct DNode *next;
  struct DNode *prev;
} DNode;

DNode *broken_link(void) {
  DNode *a = malloc(sizeof(DNode));
  DNode *b = malloc(sizeof(DNode));
  a->next = b;
  return a;
}

DNode *good_link(void) {
  DNode *a = malloc(sizeof(DNode));
  DNode *b = malloc(sizeof(DNode));
  a->next = b;
  b->prev = a;
  return a;
}
`;
    const dlRes = verifyCShape(brokenDlsegSrc);
    const brokenOnly = dlRes.diagnostics.filter(
      (d) => d.code === "C_VERIFY_DLSEG_SYMMETRY" && d.functionName === "broken_link",
    );
    const goodOnly = dlRes.diagnostics.filter((d) => d.functionName === "good_link");
    assert.ok(brokenOnly.length >= 1, `Expected C_VERIFY_DLSEG_SYMMETRY in broken_link, got: ${JSON.stringify(dlRes)}`);
    assert.equal(goodOnly.length, 0, `Expected good_link to be clean, got: ${JSON.stringify(goodOnly)}`);

    const lspShape = validateC(cycleSrc);
    assert.ok(lspShape.some((d) => d.code === "C_VERIFY_SHAPE_CYCLE" && d.source === "c-shape"));
  });

  test("TaintDomain & symbolic buffers (verifyCTaintAndBuffers & validateC): format, size, overflow, NUL termination, memcpy overlap", () => {
    const taintedSrc = `
void handle_input(int argc, char **argv) {
  char *fmt = getenv("USER_FMT");
  printf(fmt);
  int sz = atoi(argv[1]);
  char *buf = malloc(sz);
  int safe_sz = atoi(argv[2]);
  if (safe_sz > 0 && safe_sz <= 64) {
    char *ok = malloc(safe_sz);
  }
}
`;
    const taintRes = verifyCTaintAndBuffers(taintedSrc);
    assert.ok(
      taintRes.diagnostics.some((d) => d.code === "C_VERIFY_TAINT_FORMAT"),
      `Expected C_VERIFY_TAINT_FORMAT, got: ${JSON.stringify(taintRes.diagnostics)}`,
    );
    const sizeDiags = taintRes.diagnostics.filter((d) => d.code === "C_VERIFY_TAINT_SIZE");
    assert.equal(sizeDiags.length, 1, `Expected only unvalidated sz to fail, got: ${JSON.stringify(sizeDiags)}`);

    const bufferIssuesSrc = `
void buffer_bugs(char *src) {
  char dst[8];
  memcpy(dst, src, 16);
  char small[8];
  strncpy(small, src, 8);
  char safe_str[8];
  strncpy(safe_str, src, 8);
  safe_str[7] = '\\0';
  unsigned char ov[16];
  memcpy(ov + 4, ov, 8);
  unsigned char disj[16];
  memcpy(disj + 8, disj, 8);
}
`;
    const bufRes = verifyCTaintAndBuffers(bufferIssuesSrc);
    assert.ok(
      bufRes.diagnostics.some((d) => d.code === "C_VERIFY_BUFFER_OVERFLOW"),
      `Expected C_VERIFY_BUFFER_OVERFLOW, got: ${JSON.stringify(bufRes.diagnostics)}`,
    );
    const nulDiags = bufRes.diagnostics.filter((d) => d.code === "C_VERIFY_NUL_TERMINATION");
    assert.equal(
      nulDiags.length,
      1,
      `Expected 1 C_VERIFY_NUL_TERMINATION for 'small', got: ${JSON.stringify(nulDiags)}`,
    );
    assert.ok(nulDiags[0]!.message.includes("small"));

    const overlapDiags = bufRes.diagnostics.filter((d) => d.code === "C_VERIFY_MEMCPY_OVERLAP");
    assert.equal(
      overlapDiags.length,
      1,
      `Expected 1 C_VERIFY_MEMCPY_OVERLAP for 'ov', got: ${JSON.stringify(overlapDiags)}`,
    );
    assert.ok(overlapDiags[0]!.message.includes("ov"));

    const lspTaint = validateC(taintedSrc);
    assert.ok(lspTaint.some((d) => d.code === "C_VERIFY_TAINT_FORMAT" && d.source === "c-taint"));
  });

  test("KnownBitsDomain (verifyCCfgExtended & validateC): tautological bitmask and misaligned cast", () => {
    const kbSrc = `
int check_kb(unsigned int flags) {
  if ((flags & 0x04) == 0x02) {
    return 1;
  }
  uint8_t *raw = (uint8_t *)malloc(16);
  uint32_t *bad_ptr = (uint32_t *)(raw + 1);
  uint32_t *ok_ptr = (uint32_t *)(raw + 4);
  return 0;
}
`;
    const res = verifyCCfgExtended(kbSrc);
    assert.ok(
      res.knownBitsDiagnostics.some((d) => d.code === "C_VERIFY_TAUTOLOGICAL_BITMASK"),
      `Expected C_VERIFY_TAUTOLOGICAL_BITMASK, got: ${JSON.stringify(res.knownBitsDiagnostics)}`,
    );
    const misalign = res.knownBitsDiagnostics.filter((d) => d.code === "C_VERIFY_MISALIGNED_CAST");
    assert.equal(
      misalign.length,
      1,
      `Expected 1 C_VERIFY_MISALIGNED_CAST on (raw + 1), got: ${JSON.stringify(misalign)}`,
    );

    const lspKb = validateC(kbSrc);
    assert.ok(lspKb.some((d) => d.code === "C_VERIFY_TAUTOLOGICAL_BITMASK" && d.source === "c-known-bits"));
    assert.ok(lspKb.some((d) => d.code === "C_VERIFY_MISALIGNED_CAST" && d.source === "c-known-bits"));
  });

  test("AI-guided false-positive suppression (M8418, M8410, M8423) and semantic M8404", () => {
    // 1. M8418 sign-compare suppressed when both operands are proven in [0, 2147483647]
    const signCmpSrc = `
int cmp_safe(void) {
  int s = 5;
  unsigned int u = 10U;
  if (s < u) {
    return 1;
  }
  return 0;
}
`;
    const rawSignDiags = lintC(signCmpSrc);
    assert.ok(
      rawSignDiags.some((d) => d.code === 8418),
      "Raw linter without formalFacts should flag M8418",
    );
    const lspSignDiags = validateC(signCmpSrc, { shape: false, taint: false });
    assert.equal(
      lspSignDiags.some((d) => d.code === "M8418"),
      false,
      `Expected M8418 suppressed by formalFacts in validateC, got: ${JSON.stringify(lspSignDiags)}`,
    );

    // 2. M8410 implicit lossy conversion suppressed for exact singleton integer float
    const lossySrc = `
int conv_test(void) {
  double exact_val = 42.0;
  int ok = exact_val;
  double frac_val = 42.5;
  int lossy = frac_val;
  return ok + lossy;
}
`;
    const rawLossy = lintC(lossySrc).filter((d) => d.code === 8410);
    assert.equal(rawLossy.length, 2, "Raw linter without formalFacts should flag both M8410");
    const lspLossy = validateC(lossySrc, { shape: false, taint: false }).filter((d) => d.code === "M8410");
    assert.equal(lspLossy.length, 1, `Expected exact_val M8410 suppressed, got: ${JSON.stringify(lspLossy)}`);
    assert.equal(lspLossy[0]!.range.start.line, 5);

    // 3. M8423 incomplete-enum-switch suppressed when omitted values are outside proven interval
    const enumSwitchSrc = `
enum Mode {
  MODE_IDLE = 0,
  MODE_RUN = 1,
  MODE_FAULT = 2
};
int handle_mode(void) {
  enum Mode m = MODE_IDLE;
  if (m >= 0 && m <= 1) {
    switch (m) {
      case MODE_IDLE:
        return 10;
      case MODE_RUN:
        return 20;
    }
  }
  return 0;
}
`;
    const rawEnum = lintC(enumSwitchSrc);
    assert.ok(
      rawEnum.some((d) => d.code === 8423),
      "Raw linter should report M8423",
    );
    const suppressedEnum = lintC(enumSwitchSrc, {
      formalFacts: {
        intervals: new Map([["m", { min: 0, max: 1 }]]),
      },
    });
    assert.equal(
      suppressedEnum.some((d) => d.code === 8423),
      false,
      `Expected M8423 suppressed when MODE_FAULT (2) is outside [0, 1], got: ${JSON.stringify(suppressedEnum)}`,
    );

    // 4. Semantic M8404 unreachable-code emitted for infeasible branch
    const deadBranchSrc = `
int dead_branch(void) {
  int x = 10;
  if (x < 5) {
    int y = 99;
    return y;
  }
  return 1;
}
`;
    const rawDead = lintC(deadBranchSrc).filter((d) => d.code === 8404);
    assert.equal(rawDead.length, 0, "Raw syntactic linter does not see semantic branch infeasibility");
    const lspDead = validateC(deadBranchSrc, { shape: false, taint: false }).filter((d) => d.code === "M8404");
    assert.ok(lspDead.length >= 1, `Expected semantic M8404 in validateC, got: ${JSON.stringify(lspDead)}`);
  });

  test("AI-CEGAR counterexample attached as LSP relatedInformation in validateC", () => {
    const offByOne = `
int fill_oob(void) {
  int arr[5];
  int i = 0;
  while (i <= 5) {
    arr[i] = i;
    i = i + 1;
  }
  return 0;
}
`;
    const diags = validateC(offByOne, {
      aiCegar: true,
      shape: false,
      taint: false,
    });
    const withCex = diags.find(
      (d) =>
        (d.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS" || d.code === "C_VERIFY_PTR_OOB") &&
        d.relatedInformation &&
        d.relatedInformation.length > 0,
    );
    assert.ok(
      withCex,
      `Expected AI-CEGAR diagnostic with counterexample in relatedInformation, got: ${JSON.stringify(diags)}`,
    );
  });

  test("lintCWorkspace(..., { formalVerification: true }) surfaces cross-file formal diagnostics", () => {
    const helperC = `
int get_zero(void) {
  return 0;
}
`;
    const mainC = `
int divide_it(int x) {
  int d = get_zero();
  return x / d;
}
`;
    const ws = {
      "main.c": mainC,
      "helper.c": helperC,
    };

    const lintOnly = lintCWorkspace(ws, "main.c");
    assert.equal(
      lintOnly.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO"),
      false,
      "Without formalVerification, lintCWorkspace should not emit cross-file C_VERIFY_DIV_BY_ZERO",
    );

    const withFormal = lintCWorkspace(ws, "main.c", { formalVerification: true });
    assert.ok(
      withFormal.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO" && d.uri === "main.c"),
      `Expected cross-file C_VERIFY_DIV_BY_ZERO with formalVerification: true, got: ${JSON.stringify(withFormal)}`,
    );

    const withOptionsAsSecondArg = lintCWorkspace(ws, { formalVerification: true });
    assert.ok(
      withOptionsAsSecondArg.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO" && d.uri === "main.c"),
      `Expected 2-arg lintCWorkspace(ws, { formalVerification: true }) to work`,
    );
  });

  test("Stage B.1: Interprocedural taint propagation across helpers (getenv return + param-to-sink)", () => {
    const src = `
char *read_env_fmt(void) {
  char *val = getenv("APP_FMT");
  return val;
}

void log_message(char *msg) {
  printf(msg);
}

void alloc_buffer(int sz) {
  char *p = malloc(sz);
}

void safe_alloc_buffer(int sz) {
  if (sz > 0 && sz <= 128) {
    char *ok = malloc(sz);
  }
}

void entry(int argc, char **argv) {
  char *fmt = read_env_fmt();
  log_message(fmt);
  int bad_sz = atoi(argv[1]);
  alloc_buffer(bad_sz);
  safe_alloc_buffer(bad_sz);
}
`;
    const res = verifyCTaintAndBuffers(src);
    assert.equal(res.verified, false);
    assert.ok(res.summaries?.get("read_env_fmt")?.returnsTainted);
    assert.ok(res.summaries?.get("log_message")?.paramToFormatSink.has(0));
    assert.ok(res.summaries?.get("alloc_buffer")?.paramToSizeSink.has(0));
    assert.equal(res.summaries?.get("safe_alloc_buffer")?.paramToSizeSink.has(0), false);

    const fmtDiags = res.diagnostics.filter((d) => d.code === "C_VERIFY_TAINT_FORMAT");
    assert.equal(
      fmtDiags.length,
      1,
      `Expected 1 C_VERIFY_TAINT_FORMAT at log_message(fmt), got: ${JSON.stringify(fmtDiags)}`,
    );

    const sizeDiags = res.diagnostics.filter((d) => d.code === "C_VERIFY_TAINT_SIZE");
    assert.equal(
      sizeDiags.length,
      1,
      `Expected 1 C_VERIFY_TAINT_SIZE at alloc_buffer(bad_sz), got: ${JSON.stringify(sizeDiags)}`,
    );
  });

  test("Stage B.2: Interprocedural shape summary (make_node propagates non-null pts & leak tracking)", () => {
    const src = `
typedef struct Node {
  int val;
  struct Node *next;
} Node;

Node *make_node(int v) {
  Node *n = malloc(sizeof(Node));
  n->val = v;
  n->next = NULL;
  return n;
}

void use_clean(void) {
  Node *a = make_node(42);
  a->val = 100;
  free(a);
}

void leak_from_helper(void) {
  Node *b = make_node(7);
  b->val = 8;
  b = NULL;
}
`;
    const res = verifyCShape(src);
    assert.equal(res.summaries?.get("make_node")?.returnsNonNull, true);
    assert.equal(res.summaries?.get("make_node")?.returnsFreshAlloc, true);

    const useCleanDiags = res.diagnostics.filter((d) => d.functionName === "use_clean");
    assert.equal(
      useCleanDiags.length,
      0,
      `Expected use_clean to have 0 diagnostics via make_node summary, got: ${JSON.stringify(useCleanDiags)}`,
    );

    const leakDiags = res.diagnostics.filter(
      (d) => d.functionName === "leak_from_helper" && d.code === "C_VERIFY_SHAPE_LEAK",
    );
    assert.ok(
      leakDiags.length >= 1,
      `Expected C_VERIFY_SHAPE_LEAK when b from make_node is overwritten with NULL, got: ${JSON.stringify(res.diagnostics)}`,
    );
    const falseNullInLeak = res.diagnostics.filter(
      (d) => d.functionName === "leak_from_helper" && d.code === "C_VERIFY_SHAPE_NULL_DEREF",
    );
    assert.equal(falseNullInLeak.length, 0, "Should not emit false-positive NULL deref on make_node() result");
  });

  test("Stage B.3: C_VERIFY_UNBOUNDED_CRITICAL_SECTION on unbounded loops inside mutex & IRQ critical sections", () => {
    const unboundedSrc = `
void bad_mutex_loop(void) {
  pthread_mutex_t m;
  pthread_mutex_lock(&m);
  while (1) {
    int x = 1;
  }
  pthread_mutex_unlock(&m);
}

void bad_irq_flag_loop(int flag) {
  disable_irq();
  while (flag) {
    int y = 2;
  }
  enable_irq();
}

void bounded_ok(void) {
  pthread_mutex_t m;
  int buf[4];
  pthread_mutex_lock(&m);
  for (int i = 0; i < 4; i++) {
    buf[i] = i;
  }
  pthread_mutex_unlock(&m);
}
`;
    const cfgRes = verifyCCfgExtended(unboundedSrc);
    const critDiags = cfgRes.typestateViolations.filter((v) => v.code === "C_VERIFY_UNBOUNDED_CRITICAL_SECTION");
    assert.equal(
      critDiags.length,
      2,
      `Expected 2 C_VERIFY_UNBOUNDED_CRITICAL_SECTION (mutex + irq), got: ${JSON.stringify(critDiags)}`,
    );
    assert.ok(critDiags.some((d) => d.protocol === "MUTEX_PROTOCOL"));
    assert.ok(critDiags.some((d) => d.protocol === "IRQ_PROTOCOL"));

    const lspDiags = validateC(unboundedSrc, { shape: false, taint: false });
    const lspCrit = lspDiags.filter((d) => d.code === "C_VERIFY_UNBOUNDED_CRITICAL_SECTION");
    assert.equal(lspCrit.length, 2, `Expected validateC to surface 2 C_VERIFY_UNBOUNDED_CRITICAL_SECTION diagnostics`);
  });

  test("Stage B.4: extractBindCCPrototypes parses C headers into CPrototypeSpec[]", () => {
    const header = `
#include <stddef.h>
double compute_step(double x, const int *flags, double **matrix, void *ctx);
void reset_state(void);
`;
    const protos = extractBindCCPrototypes(header, "file:///include/sim.h");
    assert.equal(protos.length, 2);

    const step = protos.find((p) => p.name === "compute_step");
    assert.ok(step);
    assert.equal(step.returnType, "double");
    assert.equal(step.uri, "file:///include/sim.h");
    assert.equal(step.params.length, 4);

    assert.deepEqual(step.params[0], {
      name: "x",
      cType: "double",
      isPointer: false,
      pointerDepth: 0,
      isConst: false,
    });
    assert.equal(step.params[1]!.name, "flags");
    assert.equal(step.params[1]!.isPointer, true);
    assert.equal(step.params[1]!.pointerDepth, 1);
    assert.equal(step.params[1]!.isConst, true);
    assert.ok(step.params[1]!.cType.includes("const") && step.params[1]!.cType.includes("*"));

    assert.equal(step.params[2]!.name, "matrix");
    assert.equal(step.params[2]!.isPointer, true);
    assert.equal(step.params[2]!.pointerDepth, 2);

    assert.equal(step.params[3]!.name, "ctx");
    assert.equal(step.params[3]!.isPointer, true);
    assert.equal(step.params[3]!.pointerDepth, 1);
    assert.equal(step.params[3]!.cType, "void *");

    // Cross-check compatibility with @modelscript/formal verifyBindCBoundary
    const bindDiags = verifyBindCBoundary(
      [
        {
          fortranName: "f_step",
          bindCName: "compute_step",
          isFunction: true,
          returnType: "REAL(C_DOUBLE)",
          params: [
            { name: "x", fortranType: "REAL(C_DOUBLE)", isValue: true },
            { name: "flags", fortranType: "INTEGER(C_INT)", isValue: false },
            { name: "matrix", fortranType: "TYPE(C_PTR)", isValue: true },
            { name: "ctx", fortranType: "TYPE(C_PTR)", isValue: true },
          ],
        },
      ],
      protos,
    );
    assert.equal(bindDiags.length, 0, `Expected clean BIND(C) match, got: ${JSON.stringify(bindDiags)}`);
  });

  test("Stage B.5: lintCWorkspace(..., { tier: 'formal' }) & verifyCRoutineUnified + ProofCache hits", () => {
    const helperC = `
int get_zero(void) {
  return 0;
}
`;
    const mainC = `
int divide_it(int x) {
  int d = get_zero();
  return x / d;
}
`;
    const formalTierDiags = lintCWorkspace({ "main.c": mainC, "helper.c": helperC }, "main.c", { tier: "formal" });
    assert.ok(
      formalTierDiags.some((d) => d.code === "C_VERIFY_DIV_BY_ZERO" && d.uri === "main.c"),
      `Expected tier: "formal" to enable verifyCWorkspace, got: ${JSON.stringify(formalTierDiags)}`,
    );

    const unifiedSrc = `
int unified_check(int x, int y) {
  if (x > y) {
    int diff = x - y;
    int ok = 100 / diff;
    return ok;
  }
  int bad = 10 / 0;
  return bad;
}
`;
    const cache = getSharedVerificationProofCache();
    const hitsBefore = cache.stats().hits;

    const first = verifyCRoutineUnified(unifiedSrc);
    assert.equal(first.cacheHit, false);
    assert.ok(first.fingerprint && first.fingerprint.length === 64);
    // Relational Octagon/TVPI proves diff = x - y > 0 when x > y -> no false-positive on ok = 100 / diff;
    // only line with 10 / 0 triggers C_VERIFY_DIV_BY_ZERO
    const divDiags = first.diagnostics.filter((d) => d.code === "C_VERIFY_DIV_BY_ZERO");
    assert.equal(
      divDiags.length,
      1,
      `Expected only 10/0 to emit C_VERIFY_DIV_BY_ZERO, got: ${JSON.stringify(divDiags)}`,
    );

    const second = verifyCRoutineUnified(unifiedSrc);
    assert.equal(second.cacheHit, true);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(second.diagnostics.length, first.diagnostics.length);
    assert.ok(
      cache.stats().hits >= hitsBefore + 1,
      "Expected VerificationProofCache hits to increment on unified cache hit",
    );

    // Verify validateC proof caching increments cache hits on repeated validation
    const hitsBeforeLsp = cache.stats().hits;
    const lsp1 = validateC(unifiedSrc);
    const lsp2 = validateC(unifiedSrc);
    assert.deepEqual(lsp2, lsp1);
    assert.ok(cache.stats().hits >= hitsBeforeLsp + 1, "Expected validateC to record VerificationProofCache hit");
  });
});
