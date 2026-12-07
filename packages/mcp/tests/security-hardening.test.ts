// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { registerAlmTools } from "../src/alm-tools.js";
import { createModelScriptMcpServer } from "../src/factory.js";
import { NodeFileSystem } from "../src/filesystem.js";
import { registerMagicDrawTools } from "../src/magicdraw-tools.js";
import { SANDBOXED_TOOL_SYMBOL, withSandbox } from "../src/sandbox.js";
import {
  findAllowedWorkspaceRoot,
  resolveSourceOrWorkspaceFile,
  resolveWorkspacePath,
  runWithWorkspaceRoot,
} from "../src/tools/shared.js";
import { registerWorkspaceSynthesisTools } from "../src/tools/workspace-synthesis-tools.js";
import type { ServerContext } from "../src/types.js";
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

  describe("C-1: Per-tenant workspaceRoot isolation", () => {
    it("resolves relative paths against active tenant workspaceRoot rather than process.cwd() and blocks cross-tenant/monorepo reads", async () => {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tenant-iso-"));
      const tenantA = path.join(tmpBase, "tenant-a");
      const tenantB = path.join(tmpBase, "tenant-b");
      fs.mkdirSync(tenantA, { recursive: true });
      fs.mkdirSync(tenantB, { recursive: true });
      fs.writeFileSync(path.join(tenantA, "own.mo"), "model OwnModel end OwnModel;", "utf-8");
      fs.writeFileSync(path.join(tenantB, "secret.mo"), "model SecretModel end SecretModel;", "utf-8");

      try {
        // 1. Direct shared helper isolation
        runWithWorkspaceRoot(tenantA, () => {
          assert.equal(findAllowedWorkspaceRoot(), path.resolve(tenantA));
          const resolvedOwn = resolveWorkspacePath("own.mo");
          assert.equal(resolvedOwn, fs.realpathSync(path.join(tenantA, "own.mo")));

          // Relative path that exists in process.cwd() / monorepo root must NOT resolve outside tenantA
          const relPkg = resolveWorkspacePath("package.json");
          assert.equal(relPkg, path.join(path.resolve(tenantA), "package.json"));
          assert.equal(resolveSourceOrWorkspaceFile("package.json"), "package.json");

          // Own relative file reads from tenantA
          assert.equal(resolveSourceOrWorkspaceFile("own.mo"), "model OwnModel end OwnModel;");

          // Cross-tenant and monorepo absolute/traversal paths are rejected
          assert.throws(() => resolveWorkspacePath(path.join(tenantB, "secret.mo")), /Access denied/);
          assert.throws(() => resolveWorkspacePath(path.join(process.cwd(), "package.json")), /Access denied/);
          assert.throws(() => resolveWorkspacePath("../tenant-b/secret.mo"), /Access denied/);
          assert.throws(() => resolveSourceOrWorkspaceFile(path.join(tenantB, "secret.mo")), /Access denied/);
          assert.throws(() => resolveSourceOrWorkspaceFile("../tenant-b/secret.mo"), /Access denied/);
        });

        // 2. Concurrent async tenant isolation
        const [resA, resB] = await Promise.all([
          runWithWorkspaceRoot(tenantA, async () => {
            await new Promise((r) => setTimeout(r, 15));
            return {
              root: findAllowedWorkspaceRoot(),
              content: resolveSourceOrWorkspaceFile("own.mo"),
            };
          }),
          runWithWorkspaceRoot(tenantB, async () => {
            await new Promise((r) => setTimeout(r, 5));
            return {
              root: findAllowedWorkspaceRoot(),
              content: resolveSourceOrWorkspaceFile("secret.mo"),
            };
          }),
        ]);
        assert.equal(resA.root, path.resolve(tenantA));
        assert.equal(resA.content, "model OwnModel end OwnModel;");
        assert.equal(resB.root, path.resolve(tenantB));
        assert.equal(resB.content, "model SecretModel end SecretModel;");

        // 3. End-to-end tool execution via createModelScriptMcpServer with ctx.workspaceRoot
        const ctxA: ServerContext = { current: null, workspaceRoot: tenantA };
        const serverA = createModelScriptMcpServer(ctxA);
        const toolsA = (
          serverA as unknown as {
            _registeredTools: Record<string, { handler: ToolHandler }>;
          }
        )._registeredTools;

        // Relative canvas board creation lands inside tenantA, not process.cwd()
        const createRes = await toolsA["canvas_create_board"]!.handler({
          filePath: "tenant-board.mscanvas",
          name: "Tenant A Board",
          template: "empty",
        });
        assert.ok(!createRes.isError);
        assert.equal(fs.existsSync(path.join(tenantA, "tenant-board.mscanvas")), true);
        assert.equal(fs.existsSync(path.join(process.cwd(), "tenant-board.mscanvas")), false);

        // Tenant A cannot inspect Tenant B's directory or monorepo root
        const crossRes = await toolsA["magicdraw_inspect"]!.handler({
          filePath: path.join(tenantB, "secret.mo"),
        });
        assert.equal(crossRes.isError, true);
        assert.ok(crossRes.content[0]?.text.includes("Access denied"));

        const monorepoRes = await toolsA["magicdraw_inspect"]!.handler({
          filePath: path.join(process.cwd(), "package.json"),
        });
        assert.equal(monorepoRes.isError, true);
        assert.ok(monorepoRes.content[0]?.text.includes("Access denied"));

        // Relative "package.json" via canvas_blast_radius / alm_list_requirements looks inside tenantA (does not read monorepo root)
        const relAlmRes = await toolsA["alm_list_requirements"]!.handler({
          workspaceDir: ".",
        });
        assert.equal(relAlmRes.isError, true);
        assert.ok(!relAlmRes.content[0]?.text.includes("Access denied"));

        // Relative "package.json" via modelica_load resolves inside tenantA, not process.cwd()
        const relLoadRes = await toolsA["modelica_load"]!.handler({
          paths: ["package.json"],
        });
        assert.ok(!relLoadRes.content[0]?.text.includes(process.cwd()));
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });
  });

  describe("C-2: Global sandbox enforcement on createModelScriptMcpServer tools", () => {
    it("enforces timeout, memory limits, and structured error wrapping on previously unwrapped tools", async () => {
      const ctx: ServerContext = {
        current: null,
        sandboxLimits: { timeoutMs: 50 },
      };
      const server = createModelScriptMcpServer(ctx);

      // Register a previously unwrapped slow tool and a zero-arg tool on the factory server
      server.tool(
        "test_unwrapped_slow",
        "Unwrapped slow tool for sandbox test",
        { delayMs: z.number() },
        async ({ delayMs }) => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return { content: [{ type: "text" as const, text: "completed" }] };
        },
      );
      server.tool("test_unwrapped_zero_arg", "Zero-arg unwrapped tool", async () => {
        return { content: [{ type: "text" as const, text: "zero-arg-ok" }] };
      });

      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (args?: Record<string, unknown>) => Promise<ToolResponse> }>;
        }
      )._registeredTools;

      // 1. Timeout enforcement (M6017) on unwrapped tool
      const slowRes = await tools["test_unwrapped_slow"]!.handler({ delayMs: 300 });
      assert.equal(slowRes.isError, true);
      assert.equal(slowRes.diagnostic?.code, "M6017");
      assert.ok(slowRes.content[0]?.text.includes("M6017"));

      // 2. Zero-arg tool executes cleanly without crashing on missing args
      const zeroRes = await tools["test_unwrapped_zero_arg"]!.handler();
      assert.ok(!zeroRes.isError);
      assert.equal(zeroRes.content[0]?.text, "zero-arg-ok");

      // 3. Built-in previously unwrapped tool (magicdraw_inspect) gets caught & classified by global sandbox
      const errRes = await tools["magicdraw_inspect"]!.handler({ filePath: "/etc/passwd" });
      assert.equal(errRes.isError, true);
      assert.equal(errRes.diagnostic?.code, "M6000");
      assert.ok(errRes.content[0]?.text.includes("Access denied"));

      // 4. Built-in previously unwrapped tool honors maxMemoryBytes limit (M7014)
      ctx.sandboxLimits = { maxMemoryBytes: 1 };
      const memRes = await tools["modelica_parse"]!.handler({ code: "model M end M;" });
      assert.equal(memRes.isError, true);
      assert.equal(memRes.diagnostic?.code, "M7014");
    });

    it("does not double-wrap tools marked with SANDBOXED_TOOL_SYMBOL and threads outer AbortSignal", async () => {
      // 1. Single-wrapping verification: outer ctx.sandboxLimits has 100ms timeout,
      // while the pre-sandboxed tool explicitly allows 500ms and takes 160ms.
      // Double-wrapping would prematurely abort at 100ms.
      const ctx: ServerContext = {
        current: null,
        sandboxLimits: { timeoutMs: 100 },
      };
      const server = createModelScriptMcpServer(ctx);

      const preSandboxed = withSandbox(
        "test_already_sandboxed",
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 160));
          return { content: [{ type: "text" as const, text: "single-wrap-ok" }] };
        },
        () => ({ timeoutMs: 500 }),
      );
      assert.equal(preSandboxed[SANDBOXED_TOOL_SYMBOL], true);
      server.tool("test_already_sandboxed", "Already sandboxed tool", {}, preSandboxed);

      // 2. Outer AbortSignal propagation into unwrapped factory tool handler
      let handlerObservedAbort = false;
      server.tool(
        "test_signal_propagation",
        "Checks extra.signal propagation",
        { delayMs: z.number() },
        async ({ delayMs }: { delayMs: number }, extra: unknown) => {
          const sig = (extra as { signal?: AbortSignal } | undefined)?.signal;
          assert.ok(sig instanceof AbortSignal, "Factory must thread AbortSignal into extra.signal");
          sig.addEventListener("abort", () => {
            handlerObservedAbort = true;
          });
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return { content: [{ type: "text" as const, text: "finished" }] };
        },
      );

      const tools = (
        server as unknown as {
          _registeredTools: Record<
            string,
            { handler: (args?: Record<string, unknown>, extra?: unknown) => Promise<ToolResponse> }
          >;
        }
      )._registeredTools;

      const singleRes = await tools["test_already_sandboxed"]!.handler({});
      assert.ok(!singleRes.isError, `Expected single-wrapped tool to succeed, got: ${singleRes.content[0]?.text}`);
      assert.equal(singleRes.content[0]?.text, "single-wrap-ok");

      // Trigger outer AbortSignal cancellation
      const outerController = new AbortController();
      ctx.sandboxLimits = { timeoutMs: 5000 };
      setTimeout(() => outerController.abort(), 20);
      const abortRes = await tools["test_signal_propagation"]!.handler(
        { delayMs: 500 },
        { signal: outerController.signal },
      );
      assert.equal(abortRes.isError, true);
      assert.equal(abortRes.diagnostic?.code, "M6017");
      assert.equal(handlerObservedAbort, true);
    });
  });

  describe("M2 Hardening: NodeFileSystem confinement & temp-dir flatten cleanup", () => {
    it("confines NodeFileSystem reads, stats, and readdir when workspaceRoot is configured", () => {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-nodefs-confine-"));
      const tenantA = path.join(tmpBase, "tenant-a");
      const tenantB = path.join(tmpBase, "tenant-b");
      fs.mkdirSync(tenantA, { recursive: true });
      fs.mkdirSync(tenantB, { recursive: true });
      fs.writeFileSync(path.join(tenantA, "own.mo"), "model Own end Own;", "utf-8");
      fs.writeFileSync(path.join(tenantB, "secret.mo"), "model Secret end Secret;", "utf-8");
      const symlinkPath = path.join(tenantA, "escape.mo");
      fs.symlinkSync(path.join(tenantB, "secret.mo"), symlinkPath);

      try {
        const scopedFs = new NodeFileSystem({ workspaceRoot: tenantA });
        assert.equal(scopedFs.read("own.mo"), "model Own end Own;");
        assert.ok(scopedFs.readBinary("own.mo").byteLength > 0);
        assert.ok(scopedFs.stat("own.mo")?.isFile());
        assert.ok(scopedFs.readdir(".").some((e) => e.name === "own.mo"));

        assert.throws(() => scopedFs.read("../tenant-b/secret.mo"), /Access denied/);
        assert.throws(() => scopedFs.readBinary(path.join(tenantB, "secret.mo")), /Access denied/);
        assert.throws(() => scopedFs.readdir(tenantB), /Access denied/);
        assert.throws(() => scopedFs.stat("/etc/passwd"), /Access denied/);
        assert.throws(() => scopedFs.read("escape.mo"), /Access denied/);

        // Also enforces confinement via active runWithWorkspaceRoot when constructed with no args
        const ambientFs = new NodeFileSystem();
        runWithWorkspaceRoot(tenantA, () => {
          assert.equal(ambientFs.read("own.mo"), "model Own end Own;");
          assert.throws(() => ambientFs.read(path.join(tenantB, "secret.mo")), /Access denied/);
        });
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("confines NodeFileSystem to process.cwd() by default unless allowUnconfined or MSX_MCP_ALLOW_UNCONFINED_FS=1 is set", () => {
      const prevWsRoot = process.env["MSX_MCP_WORKSPACE_ROOT"];
      const prevUnconfined = process.env["MSX_MCP_ALLOW_UNCONFINED_FS"];
      delete process.env["MSX_MCP_WORKSPACE_ROOT"];
      delete process.env["MSX_MCP_ALLOW_UNCONFINED_FS"];

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-default-confine-"));
      const outsideFile = path.join(tmpDir, "outside.mo");
      fs.writeFileSync(outsideFile, "model Outside end Outside;", "utf-8");

      try {
        const defaultFs = new NodeFileSystem();
        // Relative ../ traversal and absolute paths outside process.cwd() are blocked by default
        assert.throws(() => defaultFs.read("../escape.mo"), /Access denied/);
        assert.throws(() => defaultFs.readBinary("../escape.mo"), /Access denied/);
        assert.throws(() => defaultFs.readdir(".."), /Access denied/);
        assert.throws(() => defaultFs.stat("../escape.mo"), /Access denied/);
        assert.throws(() => defaultFs.read(outsideFile), /Access denied/);

        // Explicit allowUnconfined: true opts out when no workspace root is configured
        const unconfinedFs = new NodeFileSystem({ allowUnconfined: true });
        assert.equal(unconfinedFs.read(outsideFile), "model Outside end Outside;");

        // MSX_MCP_ALLOW_UNCONFINED_FS=1 also opts out when no workspace root is configured
        process.env["MSX_MCP_ALLOW_UNCONFINED_FS"] = "1";
        assert.equal(defaultFs.read(outsideFile), "model Outside end Outside;");

        // Explicit workspaceRoot still confines even if allowUnconfined / env opt-out is set
        const explicitRoot = fs.mkdtempSync(path.join(tmpDir, "scoped-"));
        const confinedEvenWithOptOut = new NodeFileSystem({ workspaceRoot: explicitRoot, allowUnconfined: true });
        assert.throws(() => confinedEvenWithOptOut.read(outsideFile), /Access denied/);
      } finally {
        if (prevWsRoot === undefined) delete process.env["MSX_MCP_WORKSPACE_ROOT"];
        else process.env["MSX_MCP_WORKSPACE_ROOT"] = prevWsRoot;
        if (prevUnconfined === undefined) delete process.env["MSX_MCP_ALLOW_UNCONFINED_FS"];
        else process.env["MSX_MCP_ALLOW_UNCONFINED_FS"] = prevUnconfined;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("modelica_flatten uses os.tmpdir() with cleanup and writes nothing to process.cwd()/.cache/flatten", async () => {
      const cacheFlattenDir = path.resolve(".cache/flatten");
      const existedBefore = fs.existsSync(cacheFlattenDir);
      const beforeEntries = existedBefore ? fs.readdirSync(cacheFlattenDir) : [];
      const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("msx-mcp-flatten-")));

      const tenantRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-flatten-tenant-"));
      try {
        const server = createModelScriptMcpServer({ current: null, workspaceRoot: tenantRoot });
        const tools = (
          server as unknown as {
            _registeredTools: Record<string, { handler: ToolHandler }>;
          }
        )._registeredTools;

        const res = await tools["modelica_flatten"]!.handler({
          name: "TempFlattenCheck",
          code: "model TempFlattenCheck\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend TempFlattenCheck;",
        });
        assert.ok(!res.isError, res.content[0]?.text);

        if (!existedBefore) {
          assert.equal(fs.existsSync(cacheFlattenDir), false, "Must not create .cache/flatten in process.cwd()");
        } else {
          assert.deepEqual(fs.readdirSync(cacheFlattenDir), beforeEntries);
        }

        const afterTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("msx-mcp-flatten-"));
        const leaked = afterTmp.filter((n) => !beforeTmp.has(n));
        assert.deepEqual(leaked, [], `Expected temp flatten dirs to be cleaned up, found: ${leaked.join(", ")}`);
      } finally {
        fs.rmSync(tenantRoot, { recursive: true, force: true });
      }
    });
  });
});
