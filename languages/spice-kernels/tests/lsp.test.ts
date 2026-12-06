// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spiceKernelsIndexing } from "../src/indexing.js";
import {
  getSpiceKernelsCompletions,
  getSpiceKernelsDocumentSymbols,
  getSpiceKernelsHover,
  validateSpiceKernels,
} from "../src/lsp.js";

const SAMPLE_PCK = `KPL/PCK
Earth Planetary Constants Kernel
\\begindata
BODY399_GM = ( 398600.435436 )
BODY399_RADII = ( 6378.1366 6378.1366 6356.7519 )
BODY399_J2 = ( 1.0826269e-3 )
\\begintext
`;

describe("@modelscript/spice-kernels — LSP & Indexing", () => {
  it("validates clean SPICE kernel with zero diagnostics", () => {
    const diags = validateSpiceKernels(SAMPLE_PCK, "earth.tpc");
    assert.equal(diags.length, 0);
  });

  it("extracts hierarchical document symbols for kernel pool variables", () => {
    const syms = getSpiceKernelsDocumentSymbols(SAMPLE_PCK, "earth.tpc");
    assert.equal(syms.length, 1);
    assert.equal(syms[0]?.name, "Earth Planetary Constants Kernel");

    const children = syms[0]?.children ?? [];
    assert.ok(children.some((c) => c.name === "BODY399_GM"));
    assert.ok(children.some((c) => c.name === "BODY399_RADII"));
    assert.ok(children.some((c) => c.name === "BODY399_J2"));
  });

  it("provides hover documentation and completions for SPICE symbols", () => {
    const hover = getSpiceKernelsHover(SAMPLE_PCK, { line: 3, character: 2 }, "earth.tpc");
    assert.ok(hover !== null);
    assert.ok(hover.contents.value.includes("BODY399_GM"));

    const completions = getSpiceKernelsCompletions(SAMPLE_PCK, { line: 3, character: 4 }, "earth.tpc");
    assert.ok(completions.some((c) => c.label === "BODY399_GM"));
    assert.ok(completions.some((c) => c.label === "BODY399_RADII"));
  });

  it("matches SPICE extensions and KPL/ + \\begindata content sniffing accurately", () => {
    const canIndex = spiceKernelsIndexing.canIndex!;
    assert.equal(canIndex("frames/bus.tf", ""), true);
    assert.equal(canIndex("pck/earth.tpc", ""), true);
    assert.equal(canIndex("lsk/naif.tls", ""), true);
    assert.equal(canIndex("meta/mission.tm", ""), true);
    assert.equal(canIndex("inst/camera.ti", ""), true);
    assert.equal(canIndex("sclk/sc.tsc", ""), true);
    assert.equal(canIndex("unknown.txt", "KPL/PCK\n\\begindata\nBODY399_GM = 398600.4\n\\begintext"), true);

    assert.equal(canIndex("model.mo", "model Pendulum real x; end Pendulum;"), false);
    assert.equal(canIndex("notes.txt", "Just plain text without KPL header"), false);
    assert.equal(canIndex("partial.txt", "KPL/PCK\nNo begin data marker here"), false);
  });
});
