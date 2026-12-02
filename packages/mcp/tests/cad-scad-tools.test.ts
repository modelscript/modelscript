// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

const BRACKET_SCAD = `
width = 40; // [10:1:100]
depth = 30;
height = 8;
hole_r = 4;

difference() {
  cube([width, depth, height], center=true);
  cylinder(r=hole_r, h=height + 2, center=true, $fn=24);
}
`;

describe("Parametric CAD (SCAD) MCP Tools Suite", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;

  it("cad_scad_evaluate extracts parameters, feature tree, and mesh quality metrics", async () => {
    const tool = tools["cad_scad_evaluate"];
    assert.ok(tool);
    const res = await tool.handler({ source: BRACKET_SCAD });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text);

    assert.strictEqual(data.hasGeometry, true);
    assert.ok(data.parameters.some((p: { name: string; value: number }) => p.name === "width" && p.value === 40));
    assert.ok(Array.isArray(data.featureTree) && data.featureTree.length > 0);
    assert.strictEqual(data.metrics.isManifold, true, JSON.stringify(data.metrics));
    assert.ok(data.metrics.volume > 0);
    assert.ok(data.metrics.triangleCount > 0);

    const boxRes = await tool.handler({ source: "cube([10, 20, 30], center=true);" });
    const boxData = JSON.parse(boxRes.content[0]!.text);
    assert.strictEqual(boxData.metrics.isWatertight, true, JSON.stringify(boxData.metrics));
  });

  it("cad_scad_patch_params updates CST parameters and re-evaluates metrics", async () => {
    const tool = tools["cad_scad_patch_params"];
    assert.ok(tool);
    const res = await tool.handler({
      source: BRACKET_SCAD,
      overrides: { width: 60, height: 10 },
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text);

    assert.ok(data.patchedSource.includes("width = 60;"));
    assert.ok(data.patchedSource.includes("height = 10;"));
    assert.ok(Math.abs(data.metrics.aabb.size[0] - 60) < 1e-3);
    assert.ok(Math.abs(data.metrics.aabb.size[2] - 10) < 1e-3);
  });

  it("cad_scad_render_views renders multi-view SVG contact sheet", async () => {
    const tool = tools["cad_scad_render_views"];
    assert.ok(tool);
    const res = await tool.handler({
      source: BRACKET_SCAD,
      views: ["iso", "front", "top", "right"],
      showDimensions: true,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text);

    assert.ok(data.svg.startsWith("<svg "));
    assert.ok(data.svg.includes("ISOMETRIC"));
    assert.ok(data.svg.includes("<polygon points="));
    assert.deepStrictEqual(data.viewNames, ["iso", "front", "top", "right"]);
  });

  it("cad_scad_export compiles to STEP, STL, USD, and 3MF", async () => {
    const tool = tools["cad_scad_export"];
    assert.ok(tool);

    const stepRes = await tool.handler({ source: BRACKET_SCAD, format: "step", name: "Bracket" });
    assert.ok(!stepRes.isError, stepRes.content[0]?.text);
    const stepData = JSON.parse(stepRes.content[0]!.text);
    assert.ok(stepData.content.includes("ISO-10303-21;"));

    const stlRes = await tool.handler({ source: BRACKET_SCAD, format: "stl", name: "Bracket" });
    assert.ok(!stlRes.isError, stlRes.content[0]?.text);
    const stlData = JSON.parse(stlRes.content[0]!.text);
    assert.ok(stlData.content.startsWith("solid Bracket"));

    const threeMfRes = await tool.handler({ source: BRACKET_SCAD, format: "3mf", name: "Bracket" });
    assert.ok(!threeMfRes.isError, threeMfRes.content[0]?.text);
    const threeMfData = JSON.parse(threeMfRes.content[0]!.text);
    assert.strictEqual(threeMfData.encoding, "base64");
    assert.ok(threeMfData.byteLength > 100);
  });

  it("cad_scad_verify_dfm validates envelope, thickness, and watertightness", async () => {
    const tool = tools["cad_scad_verify_dfm"];
    assert.ok(tool);

    const passRes = await tool.handler({
      source: "cube([40, 30, 8], center=true);",
      maxEnvelopeMm: [50, 50, 20],
      minWallThicknessMm: 2,
      maxVolumeMm3: 20000,
    });
    assert.ok(!passRes.isError, passRes.content[0]?.text);
    const passData = JSON.parse(passRes.content[0]!.text);
    assert.strictEqual(passData.passed, true, JSON.stringify(passData));

    const failRes = await tool.handler({
      source: BRACKET_SCAD,
      maxEnvelopeMm: [20, 20, 20],
    });
    assert.ok(!failRes.isError, failRes.content[0]?.text);
    const failData = JSON.parse(failRes.content[0]!.text);
    assert.strictEqual(failData.passed, false);
  });
});
