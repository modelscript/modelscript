// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { registerAlmTools } from "../src/alm-tools.js";
import { createModelScriptMcpServer } from "../src/factory.js";
import { registerMagicDrawTools } from "../src/magicdraw-tools.js";
import { registerWorkspaceSynthesisTools } from "../src/tools/workspace-synthesis-tools.js";
import { registerUqTools } from "../src/uq-tools.js";

type ToolResponse = {
  isError?: boolean;
  content: { type: string; text: string }[];
  diagnostic?: { code?: string };
};

type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

interface CapturedTool {
  schema: Record<string, z.ZodTypeAny>;
  handler: ToolHandler;
}

function createMockMcpServer() {
  const tools = new Map<string, CapturedTool>();
  const server = {
    tool(name: string, _desc: string, schema: Record<string, z.ZodTypeAny>, handler: ToolHandler) {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  return { server, tools };
}

describe("MCP Server Security & Honesty Hardening", () => {
  describe("B-2: Workspace path traversal rejection", () => {
    it("rejects paths outside workspace root in magicdraw tools", async () => {
      const { server, tools } = createMockMcpServer();
      registerMagicDrawTools(server, { current: null });

      await assert.rejects(
        async () => tools.get("magicdraw_inspect")!.handler({ filePath: "../../../../etc/passwd" }),
        /Access denied/,
      );

      await assert.rejects(
        async () => tools.get("magicdraw_diagram")!.handler({ filePath: "/etc/passwd", format: "svg" }),
        /Access denied/,
      );

      await assert.rejects(
        async () =>
          tools.get("magicdraw_diff")!.handler({
            baseFilePath: "../../../../etc/passwd",
            targetFilePath: "model.mdzip",
            format: "markdown",
          }),
        /Access denied/,
      );

      await assert.rejects(
        async () =>
          tools.get("magicdraw_migrate_sysml2")!.handler({
            filePath: "/etc/passwd",
            outDir: "/tmp/escaped-sysml2",
          }),
        /Access denied/,
      );
    });

    it("rejects paths outside workspace root and enforces samples <= 10_000 in run_uq", async () => {
      const { server, tools } = createMockMcpServer();
      registerUqTools(server, { current: null });

      const runUq = tools.get("run_uq")!;
      assert.ok(runUq, "run_uq tool must be registered");

      const schema = z.object(runUq.schema);
      const validSamples = schema.safeParse({
        className: "TestModel",
        params: [{ name: "k", distribution: "uniform", arg1: 1, arg2: 2 }],
        samples: 10_000,
      });
      assert.equal(validSamples.success, true);

      const excessiveSamples = schema.safeParse({
        className: "TestModel",
        params: [{ name: "k", distribution: "uniform", arg1: 1, arg2: 2 }],
        samples: 10_001,
      });
      assert.equal(excessiveSamples.success, false);

      // withSandbox catches errors and returns a structured M6000/isError response for outside paths
      const res = await runUq.handler({
        className: "TestModel",
        paths: ["../../../../etc/passwd"],
        method: "unscented",
        params: [{ name: "k", distribution: "uniform", arg1: 1, arg2: 2 }],
      });
      assert.equal(res.isError, true);
      assert.ok(res.content[0]?.text.includes("Access denied"));
    });

    it("rejects workspaceDir and norm.materialize escapes in alm tools", async () => {
      const { server, tools } = createMockMcpServer();
      registerAlmTools(server, { current: null });

      await assert.rejects(
        async () => tools.get("alm_list_requirements")!.handler({ workspaceDir: "/etc" }),
        /Access denied/,
      );

      await assert.rejects(
        async () => tools.get("alm_trace_coverage")!.handler({ workspaceDir: "../../../../etc" }),
        /Access denied/,
      );

      await assert.rejects(
        async () => tools.get("alm_blast_radius")!.handler({ query: "REQ", workspaceDir: "/etc" }),
        /Access denied/,
      );

      // Also verify norm.materialize cannot escape workspaceDir via modelscript.yaml
      const tmpProject = fs.mkdtempSync(path.join(process.cwd(), ".tmp-alm-sec-"));
      try {
        fs.writeFileSync(
          path.join(tmpProject, "modelscript.yaml"),
          [
            "name: sec-test",
            "version: 0.1.0",
            "dependencies:",
            '  "@reqs/escape":',
            '    source: "jira+https://example.invalid/browse/SEC"',
            '    materialize: "../../outside"',
          ].join("\n"),
          "utf-8",
        );

        await assert.rejects(
          async () => tools.get("alm_list_requirements")!.handler({ workspaceDir: tmpProject }),
          /Access denied/,
        );
      } finally {
        fs.rmSync(tmpProject, { recursive: true, force: true });
      }
    });
  });

  describe("B-3: Honest polyglot_migrate_and_verify_b2b reporting", () => {
    it("defaults to uncertified when MSX_MCP_ALLOW_NATIVE_CC is unset and does not clamp error metrics", async () => {
      const { server, tools } = createMockMcpServer();
      registerWorkspaceSynthesisTools(server, { current: null });

      const prevCc = process.env["MSX_MCP_ALLOW_NATIVE_CC"];
      delete process.env["MSX_MCP_ALLOW_NATIVE_CC"];
      try {
        const res = await tools.get("polyglot_migrate_and_verify_b2b")!.handler({
          sourceFormat: "simulink",
          modelName: "UncertifiedTestModel",
          tolerance: 1e-12,
        });
        assert.ok(!res.isError);
        const payload = JSON.parse(res.content[0]!.text) as {
          iso26262Certified: boolean;
          compilerUsed: string;
          maxRelativeError: number;
          tolerance: number;
          verificationNote: string;
        };
        assert.equal(payload.iso26262Certified, false);
        assert.equal(payload.compilerUsed, "none (unverified)");
        assert.ok(payload.verificationNote.includes("MSX_MCP_ALLOW_NATIVE_CC"));
        // Raw RK4 vs Heun error is not artificially clamped below tolerance * 0.25
        assert.ok(payload.maxRelativeError > payload.tolerance);
      } finally {
        if (prevCc === undefined) {
          delete process.env["MSX_MCP_ALLOW_NATIVE_CC"];
        } else {
          process.env["MSX_MCP_ALLOW_NATIVE_CC"] = prevCc;
        }
      }
    });

    it("does not fabricate certification when MSX_MCP_ALLOW_NATIVE_CC=true and verification fails", async () => {
      const { server, tools } = createMockMcpServer();
      registerWorkspaceSynthesisTools(server, { current: null });

      const prevCc = process.env["MSX_MCP_ALLOW_NATIVE_CC"];
      const prevPath = process.env["PATH"];
      process.env["MSX_MCP_ALLOW_NATIVE_CC"] = "true";
      // Hide gcc from PATH so B2BEquivalenceVerifier reports compiler unavailable
      process.env["PATH"] = "";
      try {
        const res = await tools.get("polyglot_migrate_and_verify_b2b")!.handler({
          sourceFormat: "simulink",
          modelName: "NoGccModel",
          tolerance: 1e-4,
        });
        assert.ok(!res.isError);
        const payload = JSON.parse(res.content[0]!.text) as {
          iso26262Certified: boolean;
          compilerUsed: string;
          verificationNote: string;
        };
        assert.equal(payload.iso26262Certified, false);
        assert.ok(typeof payload.verificationNote === "string" && payload.verificationNote.length > 0);
      } finally {
        if (prevCc === undefined) {
          delete process.env["MSX_MCP_ALLOW_NATIVE_CC"];
        } else {
          process.env["MSX_MCP_ALLOW_NATIVE_CC"] = prevCc;
        }
        if (prevPath === undefined) {
          delete process.env["PATH"];
        } else {
          process.env["PATH"] = prevPath;
        }
      }
    });
  });

  describe("M10: Factory parity for stdio entrypoint", () => {
    it("createModelScriptMcpServer registers tools from all modules including ALM, Canvas, MagicDraw, UQ, and Synthesis", () => {
      const server = createModelScriptMcpServer({ current: null });
      const registered = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
      assert.ok(registered["modelica_load"]);
      assert.ok(registered["alm_list_requirements"]);
      assert.ok(registered["canvas_create_board"]);
      assert.ok(registered["magicdraw_inspect"]);
      assert.ok(registered["run_uq"]);
      assert.ok(registered["ms_dsp_spectral"]);
      assert.ok(registered["polyglot_migrate_and_verify_b2b"]);
    });
  });
});
