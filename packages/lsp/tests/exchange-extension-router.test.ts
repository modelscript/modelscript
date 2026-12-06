// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveExchangeFormat, runExchangeDiagnostics } from "../src/registry/index.js";

describe("LSP Exchange Extension Router", () => {
  it("resolves extensions and XML signatures across civil, mechanical, chemical, and EDA formats", () => {
    assert.equal(resolveExchangeFormat("file:///a/frame.tcl", "model BasicBuilder -ndm 2 -ndf 3"), "opensees");
    assert.equal(resolveExchangeFormat("file:///a/site.landxml"), "landxml");
    assert.equal(resolveExchangeFormat("file:///a/mesh.msh"), "gmsh-msh");
    assert.equal(resolveExchangeFormat("file:///a/core.sv"), "systemverilog");
    assert.equal(resolveExchangeFormat("file:///a/power.upf"), "upf");
    assert.equal(resolveExchangeFormat("file:///a/serdes.ami"), "ibis-ami");
    assert.equal(resolveExchangeFormat("file:///a/plant.nodeset2.xml"), "opcua-nodeset");
    assert.equal(resolveExchangeFormat("file:///a/ant.xml", "<openEMS></openEMS>"), "openems");
  });

  it("produces LSP diagnostics for SystemVerilog blocking-in-ff and OpenSees missing node errors", () => {
    const svRes = runExchangeDiagnostics(
      "file:///rtl/reg.sv",
      "module reg_ff(input logic clk, output logic q); always_ff @(posedge clk) q = 1'b0; endmodule",
    );
    assert.equal(svRes.format, "systemverilog");
    assert.ok(svRes.diagnostics.some((d) => d.code === "SV_BLOCKING_IN_FF"));

    const osRes = runExchangeDiagnostics(
      "file:///civil/bad.tcl",
      "model BasicBuilder -ndm 2 -ndf 2\nnode 1 0 0\nelement truss 1 1 99 0.01 1",
    );
    assert.equal(osRes.format, "opensees");
    assert.ok(osRes.diagnostics.some((d) => d.code === "OPENSEES_ELEM_NODE"));
  });
});
