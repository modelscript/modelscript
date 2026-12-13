// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

const SCRIPT = `// Parametric bracket for MCP test
param width = 20;
param holeR = 1.5;

feature plate = box(width, 10, 4);
feature hole = cylinder(holeR, 8);
feature part = subtract(plate, hole);
`;

describe("CAD Kernel Command Bus MCP Integration (cad_kernel_exec)", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;

  it("loads, drags in 3D, optimizes, exports STEP & STL, and undoes via cad_kernel_exec", async () => {
    const exec = tools["cad_kernel_exec"];
    assert.ok(exec, "cad_kernel_exec tool must be registered");

    const sessionId = "mcp-test-session";

    const loadRes = await exec.handler({
      sessionId,
      command: "cad.load_source",
      payload: { source: SCRIPT },
    });
    assert.ok(!loadRes.isError, loadRes.content[0]?.text);
    const loadData = JSON.parse(loadRes.content[0]!.text);
    assert.equal(loadData.params.width, 20);

    const dragRes = await exec.handler({
      sessionId,
      command: "cad.drag_surface",
      payload: { pickPoint: [10, 0, 0], targetPoint: [13, 0, 0] },
    });
    assert.ok(!dragRes.isError, dragRes.content[0]?.text);
    const dragData = JSON.parse(dragRes.content[0]!.text);
    assert.equal(dragData.result.applied, true);
    assert.ok(Math.abs(dragData.result.updatedParams.width - 26) < 1e-5);

    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".mcp-cad-test-"));
    try {
      const relStep = path.relative(process.cwd(), path.join(tmpDir, "part.step"));
      const stepRes = await exec.handler({
        sessionId,
        command: "cad.export_step",
        payload: { productName: "mcp_bracket" },
        outputFile: relStep,
      });
      assert.ok(!stepRes.isError, stepRes.content[0]?.text);
      const stepData = JSON.parse(stepRes.content[0]!.text);
      assert.equal(stepData.ok, true);
      assert.equal(stepData.track, "analytic_brep");
      assert.ok(stepData.entityCount > 10);
      assert.ok(fs.readFileSync(path.join(tmpDir, "part.step"), "utf8").includes("ISO-10303-21;"));

      const relStl = path.relative(process.cwd(), path.join(tmpDir, "part.stl"));
      const stlRes = await exec.handler({
        sessionId,
        command: "cad.export_stl",
        payload: { min: [-16, -8, -4], max: [16, 8, 4], depth: 4, name: "mcp_bracket" },
        outputFile: relStl,
      });
      assert.ok(!stlRes.isError, stlRes.content[0]?.text);
      const stlData = JSON.parse(stlRes.content[0]!.text);
      assert.ok(stlData.stats.triangleCount > 0);
      assert.ok(fs.readFileSync(path.join(tmpDir, "part.stl"), "utf8").startsWith("solid mcp_bracket"));

      const undoRes = await exec.handler({ sessionId, command: "cad.undo" });
      assert.ok(!undoRes.isError);
      const undoData = JSON.parse(undoRes.content[0]!.text);
      assert.equal(undoData.applied, true);
      assert.ok(undoData.source.includes("param width = 20;"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
