// SPDX-License-Identifier: AGPL-3.0-or-later

import { NumericalInterval } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { FunctionSummaryRegistry } from "../src/abstract_interpretation/witness_refiner.js";
import { verifyBindCBoundary } from "../src/bind_c_verifier.js";

describe("Cross-Language C <-> Fortran BIND(C) Integration", () => {
  it("certifies matching ISO_C_BINDING interfaces with consistent summaries", () => {
    const fSummaries = new FunctionSummaryRegistry();
    fSummaries.register({
      name: "rk4_step_f",
      language: "fortran",
      indexBase: 1,
      params: [
        { name: "dt", index: 0, requiredInterval: new NumericalInterval(1e-4, 1e-1) },
        { name: "state", index: 1, requiresNonNull: true, requiredMinArraySize: 8 },
        { name: "dim", index: 2, requiredInterval: new NumericalInterval(4, 8) },
      ],
    });
    const cSummaries = new FunctionSummaryRegistry();
    cSummaries.register({
      name: "rk4_step_c",
      language: "c",
      indexBase: 0,
      params: [
        { name: "dt", index: 0, requiredInterval: new NumericalInterval(0, 1.0) },
        { name: "state", index: 1, requiresNonNull: true, requiredMinArraySize: 4 },
        { name: "dim", index: 2, requiredInterval: new NumericalInterval(1, 16) },
      ],
    });

    const diags = verifyBindCBoundary(
      [
        {
          fortranName: "rk4_step_f",
          bindCName: "rk4_step_c",
          isFunction: true,
          returnType: "INTEGER(C_INT)",
          params: [
            { name: "dt", fortranType: "REAL(C_DOUBLE)", isValue: true },
            { name: "state", fortranType: "REAL(C_DOUBLE)", isValue: false, rank: 1 },
            { name: "dim", fortranType: "INTEGER(C_INT)", isValue: true },
          ],
          line: 12,
        },
      ],
      [
        {
          name: "rk4_step_c",
          returnType: "int",
          params: [
            { name: "dt", cType: "double", isPointer: false },
            { name: "state", cType: "double *", isPointer: true },
            { name: "dim", cType: "int", isPointer: false },
          ],
          line: 4,
        },
      ],
      { fortranSummaries: fSummaries, cSummaries },
    );

    assert.strictEqual(diags.length, 0);
  });

  it("detects return type, arity, CHARACTER NUL, and 1-based vs 0-based index hazards", () => {
    const fSummaries = new FunctionSummaryRegistry();
    fSummaries.register({
      name: "lookup_f",
      language: "fortran",
      indexBase: 1,
      params: [
        { name: "idx", index: 0, requiredInterval: new NumericalInterval(1, 10) },
        { name: "label", index: 1, requiresNonNull: true },
      ],
    });
    const cSummaries = new FunctionSummaryRegistry();
    cSummaries.register({
      name: "lookup_c",
      language: "c",
      indexBase: 0,
      params: [
        { name: "idx", index: 0, requiredInterval: new NumericalInterval(0, 9) },
        { name: "label", index: 1, requiresNonNull: true },
      ],
    });

    const diags = verifyBindCBoundary(
      [
        {
          fortranName: "lookup_f",
          bindCName: "lookup_c",
          isFunction: true,
          returnType: "REAL(C_FLOAT)",
          params: [
            { name: "idx", fortranType: "INTEGER(C_INT)", isValue: true },
            { name: "label", fortranType: "CHARACTER(KIND=C_CHAR)", isValue: false },
          ],
          line: 20,
        },
        {
          fortranName: "bad_arity_f",
          bindCName: "bad_arity_c",
          isFunction: false,
          params: [{ name: "x", fortranType: "REAL(C_DOUBLE)", isValue: true }],
          line: 30,
        },
      ],
      [
        {
          name: "lookup_c",
          returnType: "double",
          params: [
            { name: "idx", cType: "int", isPointer: false },
            { name: "label", cType: "const char *", isPointer: true },
          ],
          line: 8,
        },
        {
          name: "bad_arity_c",
          returnType: "void",
          params: [
            { name: "x", cType: "double", isPointer: false },
            { name: "y", cType: "double", isPointer: false },
          ],
          line: 12,
        },
      ],
      { fortranSummaries: fSummaries, cSummaries },
    );

    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("BIND_C_RETURN_TYPE_MISMATCH"));
    assert.ok(codes.has("BIND_C_CHAR_NUL_HAZARD"));
    assert.ok(codes.has("BIND_C_SUMMARY_INTERVAL_VIOLATION"));
    assert.ok(codes.has("BIND_C_INDEX_BASE_HAZARD"));
    assert.ok(codes.has("BIND_C_ARITY_MISMATCH"));
  });
});
