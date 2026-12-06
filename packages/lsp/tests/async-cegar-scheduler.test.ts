// SPDX-License-Identifier: AGPL-3.0-or-later

import { VerificationProofCache } from "@modelscript/formal";
import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import { DiagnosticSeverity } from "vscode-languageserver";
import * as lspRoot from "../src/index.js";
import {
  AsyncCegarScheduler,
  getSharedAsyncCegarScheduler,
  type AsyncCegarResult,
} from "../src/services/async-cegar-scheduler.js";
import * as lspServices from "../src/services/index.js";

const C_CEGAR_BUG_SOURCE = `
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

const FORTRAN_CEGAR_BUG_SOURCE = `
SUBROUTINE LOOP_BUG(N, Y)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  INTEGER, INTENT(OUT) :: Y
  INTEGER :: I, X
  X = 5
  DO I = 1, 10
    X = X - 1
  END DO
  Y = 100 / X
END SUBROUTINE LOOP_BUG
`;

describe("AsyncCegarScheduler", () => {
  const schedulersToDispose: AsyncCegarScheduler[] = [];

  afterEach(() => {
    while (schedulersToDispose.length > 0) {
      schedulersToDispose.pop()?.dispose();
    }
  });

  it("exports scheduler symbols from src/services/index.ts and src/index.ts", () => {
    assert.strictEqual(lspServices.AsyncCegarScheduler, AsyncCegarScheduler);
    assert.strictEqual(lspServices.getSharedAsyncCegarScheduler, getSharedAsyncCegarScheduler);
    assert.strictEqual(lspRoot.AsyncCegarScheduler, AsyncCegarScheduler);
    assert.strictEqual(lspRoot.getSharedAsyncCegarScheduler, getSharedAsyncCegarScheduler);
  });

  it("cancels stale versions on rapid edits so only the latest version invokes onComplete", async () => {
    const completions: AsyncCegarResult[] = [];
    const scheduler = new AsyncCegarScheduler({
      debounceMs: 20,
      maxConcurrent: 2,
      proofCache: new VerificationProofCache(),
      onComplete: (res) => {
        completions.push(res);
      },
    });
    schedulersToDispose.push(scheduler);

    const uri = "file:///proj/rapid_edit.c";
    const p1 = scheduler.schedule({
      uri,
      version: 1,
      langId: "c",
      source: "int f(void) { int a[2]; a[5] = 1; return 0; }\n",
    });
    const p2 = scheduler.schedule({
      uri,
      version: 2,
      langId: "c",
      source: "int f(void) { int a[4]; a[6] = 1; return 0; }\n",
    });
    const p3 = scheduler.schedule({
      uri,
      version: 3,
      langId: "c",
      source: C_CEGAR_BUG_SOURCE,
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.strictEqual(r1.diagnostics.length, 0);
    assert.strictEqual(r2.diagnostics.length, 0);
    assert.strictEqual(r3.version, 3);
    assert.strictEqual(completions.length, 1);
    assert.strictEqual(completions[0]?.version, 3);
    assert.strictEqual(completions[0]?.uri, uri);
    assert.ok(completions[0]!.diagnostics.length > 0);
  });

  it("discards pending callbacks when cancel(uri) is called", async () => {
    const completions: AsyncCegarResult[] = [];
    const scheduler = new AsyncCegarScheduler({
      debounceMs: 30,
      proofCache: new VerificationProofCache(),
    });
    schedulersToDispose.push(scheduler);

    const uri = "file:///proj/cancelled.c";
    const pending = scheduler.schedule(
      {
        uri,
        version: 1,
        langId: "c",
        source: C_CEGAR_BUG_SOURCE,
      },
      (res) => completions.push(res),
    );

    scheduler.cancel(uri);
    const res = await pending;
    assert.strictEqual(res.diagnostics.length, 0);
    assert.strictEqual(completions.length, 0);
  });

  it("returns cacheHit: true on the next microtask for repeated unchanged source", async () => {
    const proofCache = new VerificationProofCache();
    const scheduler = new AsyncCegarScheduler({
      debounceMs: 10,
      proofCache,
    });
    schedulersToDispose.push(scheduler);

    const uri = "file:///proj/cached.c";
    const first = await scheduler.schedule({
      uri,
      version: 1,
      langId: "c",
      source: C_CEGAR_BUG_SOURCE,
    });
    assert.strictEqual(first.cacheHit, false);
    assert.ok(first.diagnostics.length > 0);

    const warm = await scheduler.schedule({
      uri,
      version: 2,
      langId: "c",
      source: C_CEGAR_BUG_SOURCE,
      baseDiagnostics: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: DiagnosticSeverity.Information,
          code: "BASE_INFO",
          message: "Base diagnostic preserved",
        },
      ],
    });
    assert.strictEqual(warm.cacheHit, true);
    assert.strictEqual(warm.version, 2);
    assert.ok(warm.diagnostics.some((d) => d.code === "BASE_INFO"));
    assert.ok(warm.diagnostics.some((d) => d.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS" || d.code === "C_VERIFY_PTR_OOB"));

    // Also verify proofCache stats recorded the hit
    assert.ok(proofCache.stats().hits >= 1);
  });

  it("produces C CEGAR diagnostics asynchronously", async () => {
    const scheduler = new AsyncCegarScheduler({
      debounceMs: 5,
      maxConcurrent: 2,
      proofCache: new VerificationProofCache(),
    });
    schedulersToDispose.push(scheduler);

    let callbackResult: AsyncCegarResult | undefined;
    const result = await scheduler.schedule(
      {
        uri: "file:///proj/loop_oob.c",
        version: 1,
        langId: "c",
        source: C_CEGAR_BUG_SOURCE,
      },
      (res) => {
        callbackResult = res;
      },
    );

    assert.strictEqual(result.cacheHit, false);
    assert.ok(callbackResult !== undefined);
    assert.strictEqual(callbackResult?.uri, "file:///proj/loop_oob.c");

    const cegarDiag = result.diagnostics.find(
      (d) =>
        (d.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS" || d.code === "C_VERIFY_PTR_OOB") &&
        Array.isArray(d.relatedInformation) &&
        d.relatedInformation.length > 0,
    );
    assert.ok(
      cegarDiag,
      `Expected async C CEGAR diagnostic with counterexample relatedInformation, got: ${JSON.stringify(result.diagnostics)}`,
    );
    assert.strictEqual(cegarDiag.severity, DiagnosticSeverity.Error);
  });

  it("produces Fortran CEGAR diagnostics asynchronously", async () => {
    const scheduler = new AsyncCegarScheduler({
      debounceMs: 5,
      maxConcurrent: 2,
      proofCache: new VerificationProofCache(),
    });
    schedulersToDispose.push(scheduler);

    const result = await scheduler.schedule({
      uri: "file:///proj/loop_bug.f90",
      version: 1,
      langId: "fortran",
      source: FORTRAN_CEGAR_BUG_SOURCE,
    });

    assert.strictEqual(result.cacheHit, false);
    const fortranCegarDiag = result.diagnostics.find(
      (d) => d.source === "fortran-verifier" && Array.isArray(d.relatedInformation) && d.relatedInformation.length > 0,
    );
    assert.ok(
      fortranCegarDiag,
      `Expected async Fortran CEGAR diagnostic with relatedInformation, got: ${JSON.stringify(result.diagnostics)}`,
    );
  });
});
