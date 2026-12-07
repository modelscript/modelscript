// SPDX-License-Identifier: AGPL-3.0-or-later

import { Context } from "@modelscript/modelica/context";
import { createWasmParser } from "@modelscript/modelica/parser";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { createModelScriptMcpServer, inferToolAnnotations, TOOL_CREDIT_COSTS } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

const require = createRequire(import.meta.url);
const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
const { parser } = await createWasmParser(modelicaWasmPath);
Context.registerParser(".mo", parser as Parameters<typeof Context.registerParser>[1]);

interface ToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

interface RegisteredToolEntry {
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
  handler: (args: Record<string, unknown>) => Promise<ToolCallResult>;
}

function getRegisteredTools(server: unknown): Record<string, RegisteredToolEntry> {
  return (server as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;
}

describe("Metered MCP Hosted Tools", () => {
  test("modelica_simulate enforces pre-flight compute quota checks", async () => {
    let quotaChecked = false;

    const ctx: ServerContext = {
      current: null,
      userId: 42,
      checkQuota: async ({ toolName }) => {
        quotaChecked = true;
        assert.equal(toolName, "modelica_simulate");
        return {
          allowed: false,
          reason: "User wallet has 0.00 credits",
          creditBalance: 0.0,
          required: 0.5,
          profileId: "standard",
        };
      },
    };

    const server = createModelScriptMcpServer(ctx);
    const tools = getRegisteredTools(server);
    const simTool = tools["modelica_simulate"];
    assert.ok(simTool, "modelica_simulate tool should be registered");

    ctx.current = {
      queryEngine: {
        toQueryDB: () => ({}),
        index: { byName: new Map() },
      },
    } as unknown as ServerContext["current"];

    const res = await simTool.handler({ name: "SimpleModel" });
    assert.equal(quotaChecked, true);
    assert.equal(res.isError, true);
    assert.ok(
      res.content[0]?.text.includes("Payment Required (402) - Insufficient Compute Credits"),
      `Expected 402 text, got: ${res.content[0]?.text}`,
    );
  });

  test("modelica_simulate debits credits on successful simulation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-metered-sim-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "Decay.mo"),
        "model Decay\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend Decay;\n",
        "utf8",
      );

      const debits: Array<{ toolName: string; costCredits: number }> = [];
      const ctx: ServerContext = {
        current: null,
        userId: 42,
        workspaceRoot: tmpDir,
        checkQuota: async () => ({
          allowed: true,
          creditBalance: 10.0,
          required: 0.1,
          profileId: "standard",
        }),
        deductCredits: async ({ costCredits, toolName }) => {
          debits.push({ toolName, costCredits });
        },
      };

      const server = createModelScriptMcpServer(ctx);
      const tools = getRegisteredTools(server);
      const loadRes = await tools["modelica_load"]!.handler({ paths: ["Decay.mo"] });
      assert.ok(!loadRes.isError, loadRes.content[0]?.text);
      // modelica_load is not a metered compute tool
      assert.equal(debits.length, 0);

      const simRes = await tools["modelica_simulate"]!.handler({
        name: "Decay",
        startTime: 0,
        stopTime: 1,
        interval: 0.25,
      });
      assert.ok(!simRes.isError, simRes.content[0]?.text);
      assert.deepEqual(debits, [
        { toolName: "modelica_simulate", costCredits: TOOL_CREDIT_COSTS["modelica_simulate"]! },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("centralized metering enforces quota and deducts credits on run_uq and hybrid_simulate", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-metered-central-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "SimpleDecay.mo"),
        "model SimpleDecay\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend SimpleDecay;\n",
        "utf8",
      );

      // 1. Pre-flight quota denial on run_uq and hybrid_simulate
      const checkedTools: string[] = [];
      const deniedDebits: string[] = [];
      const deniedCtx: ServerContext = {
        current: null,
        userId: 7,
        workspaceRoot: tmpDir,
        checkQuota: async ({ toolName }) => {
          checkedTools.push(toolName);
          return {
            allowed: false,
            reason: "Insufficient credits",
            creditBalance: 0.05,
            required: TOOL_CREDIT_COSTS[toolName],
            profileId: "standard",
          };
        },
        deductCredits: async ({ toolName }) => {
          deniedDebits.push(toolName);
        },
      };

      const deniedServer = createModelScriptMcpServer(deniedCtx);
      const deniedTools = getRegisteredTools(deniedServer);

      const uqDenied = await deniedTools["run_uq"]!.handler({
        className: "SimpleDecay",
        method: "fosm",
        params: [{ name: "k", distribution: "gaussian", arg1: 1, arg2: 0.1 }],
      });
      assert.equal(uqDenied.isError, true);
      assert.ok(uqDenied.content[0]?.text.includes("Payment Required (402) - Insufficient Compute Credits"));

      const hybridDenied = await deniedTools["hybrid_simulate"]!.handler({
        name: "SimpleDecay",
        paths: ["SimpleDecay.mo"],
      });
      assert.equal(hybridDenied.isError, true);
      assert.ok(hybridDenied.content[0]?.text.includes("Payment Required (402) - Insufficient Compute Credits"));
      assert.deepEqual(checkedTools, ["run_uq", "hybrid_simulate"]);
      assert.equal(deniedDebits.length, 0);

      // 2. Credit deduction on successful run_uq & hybrid_simulate, and no deduction on error
      const debits: Array<{ toolName: string; costCredits: number }> = [];
      const allowedCtx: ServerContext = {
        current: null,
        userId: 7,
        workspaceRoot: tmpDir,
        checkQuota: async () => ({
          allowed: true,
          creditBalance: 25.0,
          required: 0.2,
          profileId: "standard",
        }),
        deductCredits: async ({ toolName, costCredits }) => {
          debits.push({ toolName, costCredits });
        },
      };

      const allowedServer = createModelScriptMcpServer(allowedCtx);
      const allowedTools = getRegisteredTools(allowedServer);

      const uqOk = await allowedTools["run_uq"]!.handler({
        className: "SimpleDecay",
        paths: ["SimpleDecay.mo"],
        method: "fosm",
        params: [{ name: "x", distribution: "gaussian", arg1: 1.0, arg2: 0.1 }],
        startTime: 0,
        stopTime: 1,
        step: 0.25,
      });
      assert.ok(!uqOk.isError, uqOk.content[0]?.text);
      assert.doesNotThrow(() => JSON.parse(uqOk.content[0]!.text));

      const hybridMissing = await allowedTools["hybrid_simulate"]!.handler({
        name: "MissingClass",
        paths: [],
      });
      assert.equal(hybridMissing.isError, true);

      const hybridOk = await allowedTools["hybrid_simulate"]!.handler({
        name: "SimpleDecay",
        paths: ["SimpleDecay.mo"],
        startTime: 0,
        stopTime: 1,
      });
      assert.ok(!hybridOk.isError, hybridOk.content[0]?.text);
      assert.doesNotThrow(() => JSON.parse(hybridOk.content[0]!.text));

      assert.deepEqual(debits, [
        { toolName: "run_uq", costCredits: TOOL_CREDIT_COSTS["run_uq"]! },
        { toolName: "hybrid_simulate", costCredits: TOOL_CREDIT_COSTS["hybrid_simulate"]! },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("registered tools populate ToolAnnotations via registerTool and inferToolAnnotations", () => {
    assert.deepEqual(inferToolAnnotations("modelica_lint"), {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(inferToolAnnotations("cad_scad_evaluate"), {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(inferToolAnnotations("canvas_create_board"), {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(inferToolAnnotations("modelica_simulate"), {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const server = createModelScriptMcpServer({ current: null });
    const tools = getRegisteredTools(server);

    assert.equal(tools["modelica_lint"]?.annotations?.readOnlyHint, true);
    assert.equal(tools["modelica_lint"]?.annotations?.destructiveHint, false);

    assert.equal(tools["ecad_kicad_analyze"]?.annotations?.readOnlyHint, true);
    assert.equal(tools["ecad_kicad_analyze"]?.annotations?.destructiveHint, false);

    assert.equal(tools["cad_scad_evaluate"]?.annotations?.readOnlyHint, true);
    assert.equal(tools["cad_scad_evaluate"]?.annotations?.destructiveHint, false);

    assert.equal(tools["canvas_create_board"]?.annotations?.readOnlyHint, false);
    assert.equal(tools["canvas_create_board"]?.annotations?.destructiveHint, true);

    assert.equal(tools["ecad_cancel_job"]?.annotations?.readOnlyHint, false);
    assert.equal(tools["ecad_cancel_job"]?.annotations?.destructiveHint, true);

    assert.equal(tools["modelica_simulate"]?.annotations?.readOnlyHint, false);
    assert.equal(tools["modelica_simulate"]?.annotations?.destructiveHint, false);
    assert.equal(tools["modelica_simulate"]?.annotations?.idempotentHint, true);

    // Direct registerTool call preserves inferred defaults and explicit overrides
    server.registerTool(
      "custom_inspect_probe",
      {
        description: "Custom inspection tool",
        annotations: { title: "Custom Probe" },
      },
      async () => ({ content: [{ type: "text", text: "ok" }] }),
    );
    assert.equal(tools["custom_inspect_probe"]?.annotations?.readOnlyHint, true);
    assert.equal(tools["custom_inspect_probe"]?.annotations?.destructiveHint, false);
    assert.equal(tools["custom_inspect_probe"]?.annotations?.title, "Custom Probe");
  });
});
