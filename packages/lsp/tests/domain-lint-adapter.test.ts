// SPDX-License-Identifier: AGPL-3.0-or-later

import { type DomainLintDiagnostic, lintMacromodelPassivity } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toLspDomainDiagnostics } from "../src/services/domain-lint-adapter.js";

function assertNonEmptyRange(range: {
  start: { line: number; character: number };
  end: { line: number; character: number };
}) {
  assert.ok(
    range.end.line > range.start.line ||
      (range.end.line === range.start.line && range.end.character > range.start.character),
    `Expected non-empty range, got ${JSON.stringify(range)}`,
  );
}

describe("LSP domain lint adapter", () => {
  it("maps runtime domain diagnostics to LSP diagnostics", () => {
    const domainDiags = lintMacromodelPassivity({
      id: "s2p_port1",
      kind: "scattering",
      frequenciesHz: [1e9],
      values: [1.08],
    });
    const lspDiags = toLspDomainDiagnostics(domainDiags);
    assert.equal(lspDiags.length, 1);
    assert.equal(lspDiags[0]!.code, "M5102");
    assert.ok(lspDiags[0]!.message.includes("s2p_port1"));
    assertNonEmptyRange(lspDiags[0]!.range);
  });

  it("resolves d.entity in sourceText when resolveRange is omitted or returns 0-width range", () => {
    const src = ["", "  // comment", "  Real s2p_port10 = 1.0;", "  Real s2p_port1 = 1.08;"].join("\n");
    const diags: DomainLintDiagnostic[] = [
      {
        code: "M5102",
        rule: "passivity",
        severity: "error",
        message: "Passivity violation on s2p_port1",
        entity: "s2p_port1",
      },
    ];

    const fromSourceOnly = toLspDomainDiagnostics(diags, undefined, src);
    assert.deepEqual(fromSourceOnly[0]!.range, {
      start: { line: 3, character: 7 },
      end: { line: 3, character: 16 },
    });

    const fromZeroWidthResolver = toLspDomainDiagnostics(
      diags,
      () => ({ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }),
      src,
    );
    assert.deepEqual(fromZeroWidthResolver[0]!.range, {
      start: { line: 3, character: 7 },
      end: { line: 3, character: 16 },
    });
  });

  it("falls back to first non-empty line when entity is not found in sourceText", () => {
    const src = ["", "   ", "  model ThermalPlant  ", "    Real T = 300;", "  end ThermalPlant;"].join("\n");
    const diags: DomainLintDiagnostic[] = [
      {
        code: "M5101",
        rule: "identifiability",
        severity: "warning",
        message: "Unidentifiable parameter",
        entity: "missingParam",
      },
    ];

    const lspDiags = toLspDomainDiagnostics(diags, undefined, src);
    assert.deepEqual(lspDiags[0]!.range, {
      start: { line: 2, character: 2 },
      end: { line: 2, character: 20 },
    });
    assertNonEmptyRange(lspDiags[0]!.range);
  });

  it("expands 0-width range when sourceText is not provided", () => {
    const diags: DomainLintDiagnostic[] = [
      {
        code: "M5103",
        rule: "conservation",
        severity: "error",
        message: "Mass imbalance",
        entity: "R1",
      },
    ];
    const lspDiags = toLspDomainDiagnostics(diags, () => ({
      start: { line: 4, character: 5 },
      end: { line: 4, character: 5 },
    }));
    assert.deepEqual(lspDiags[0]!.range, {
      start: { line: 4, character: 5 },
      end: { line: 4, character: 6 },
    });
    assertNonEmptyRange(lspDiags[0]!.range);
  });
});
