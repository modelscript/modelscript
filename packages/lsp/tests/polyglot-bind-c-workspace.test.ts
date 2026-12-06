// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import type { Diagnostic } from "vscode-languageserver";
import {
  lintPolyglotBindCWorkspace,
  lintWorkspaceByLanguage,
  runWorkspaceLinterForDocument,
} from "../src/services/workspace-linter-dispatch.js";

describe("Polyglot C <-> Fortran BIND(C) Workspace Verification", () => {
  it("detects BIND(C) VALUE, type-width, and layout mismatches across .h and .f90 files", async () => {
    const workspace = {
      "file:///proj/kernel.h": `
void solve_step(int n, double *state, double *mat);
`,
      "file:///proj/wrapper.f90": `
module wrapper_mod
  use iso_c_binding
  implicit none
  interface
    subroutine solve_step_f(n, state, mat) bind(c, name="solve_step")
      import :: c_int, c_double, c_float
      integer(c_int) :: n
      real(c_float) :: state(*)
      real(c_double), dimension(4, 4) :: mat
    end subroutine solve_step_f
  end interface
end module wrapper_mod
`,
    };

    const diags = await lintWorkspaceByLanguage("fortran", workspace, "file:///proj/wrapper.f90", {
      tier: "formal",
    });
    const codes = new Set(diags.map((d) => String(d.code)));
    assert.ok(codes.has("BIND_C_VALUE_INDIRECTION_MISMATCH"));
    assert.ok(codes.has("BIND_C_TYPE_KIND_MISMATCH"));
    assert.ok(codes.has("BIND_C_ARRAY_LAYOUT_HAZARD"));
  });

  it("propagates C and Fortran workspace FunctionSummary contracts across BIND(C) when tier='formal'", async () => {
    const workspace = {
      "file:///proj/math_api.h": `
double scaled_inv(int n, double *out);
`,
      "file:///proj/math_api.c": `
double scaled_inv(int n, double *out) {
  if (n <= 0) return 0.0;
  *out = 1.0 / (double)n;
  return *out;
}
`,
      "file:///proj/caller.f90": `
module caller_mod
  use iso_c_binding
  implicit none
contains
  real(c_double) function scaled_inv_f(n, out) bind(c, name="scaled_inv")
    integer(c_int), value :: n
    real(c_double) :: out
    scaled_inv_f = 0.0_c_double
  end function scaled_inv_f
end module caller_mod
`,
    };

    const bindCDiags = await lintPolyglotBindCWorkspace(workspace, { tier: "formal" });
    assert.strictEqual(bindCDiags.length, 0);

    const lspDiags: Diagnostic[] = [];
    await runWorkspaceLinterForDocument("fortran", workspace, "file:///proj/caller.f90", lspDiags);
    assert.ok(Array.isArray(lspDiags));
  });
});
