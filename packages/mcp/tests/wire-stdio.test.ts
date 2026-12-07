// SPDX-License-Identifier: AGPL-3.0-or-later

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import { McpJobManager } from "../src/jobs.js";
import { CORE_MCP_TOOLS, InvalidMcpProfileError, parseMcpProfiles, resolveMcpProfile } from "../src/profiles.js";
import { registerResources } from "../src/resources.js";
import { createServerContext, disposeServerContext } from "../src/types.js";

async function connectInMemoryClient(server: McpServer): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "wire-test-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("MCP Core Profile, Wire JSON-RPC, Resources & Job Eviction", () => {
  describe("parseMcpProfiles & CORE_MCP_TOOLS", () => {
    it("defaults to 'all' when undefined and rejects empty or unknown profiles", () => {
      assert.deepEqual(Array.from(parseMcpProfiles(undefined)), ["all"]);
      assert.deepEqual(Array.from(parseMcpProfiles("core")), ["core"]);
      assert.deepEqual(Array.from(parseMcpProfiles("ecad, cad")), ["ecad", "cad"]);

      assert.throws(() => parseMcpProfiles("ecadd"), InvalidMcpProfileError);
      assert.throws(() => parseMcpProfiles("ecad,ecadd"), InvalidMcpProfileError);
      assert.throws(() => parseMcpProfiles(""), InvalidMcpProfileError);
      assert.throws(() => parseMcpProfiles("   "), InvalidMcpProfileError);
      assert.throws(() => parseMcpProfiles([]), InvalidMcpProfileError);

      assert.ok(CORE_MCP_TOOLS.size <= 20, `Expected <= 20 core tools, got ${CORE_MCP_TOOLS.size}`);
      assert.ok(CORE_MCP_TOOLS.has("modelica_parse"));
      assert.ok(CORE_MCP_TOOLS.has("cad_scad_evaluate"));
      assert.ok(CORE_MCP_TOOLS.has("ecad_kicad_analyze"));
      assert.ok(CORE_MCP_TOOLS.has("sysml2_verify"));
      assert.ok(CORE_MCP_TOOLS.has("modelscript_search_tools"));
      assert.ok(CORE_MCP_TOOLS.has("modelscript_activate_profile"));

      assert.deepEqual(Array.from(resolveMcpProfile("kicad")), ["ecad"]);
      assert.deepEqual(Array.from(resolveMcpProfile("ecad, sysml2")), ["ecad", "formal"]);
      assert.throws(() => resolveMcpProfile(""), InvalidMcpProfileError);
      assert.throws(() => resolveMcpProfile("unknown_profile"), InvalidMcpProfileError);
    });
  });

  describe("InMemoryTransport JSON-RPC wire tests", () => {
    it("tools/list under core profile returns <= 20 tools including key domain and discovery tools", async () => {
      const ctx = createServerContext();
      const server = createModelScriptMcpServer(ctx, { name: "wire-core-test", version: "0.1.0", profile: "core" });
      const { client, close } = await connectInMemoryClient(server);
      try {
        const { tools } = await client.listTools();
        const names = new Set(tools.map((t) => t.name));

        assert.ok(tools.length > 0, "Expected at least one tool under core profile");
        assert.ok(tools.length <= 20, `Expected <= 20 tools under core profile, got ${tools.length}`);
        assert.ok(names.has("modelica_parse"), "Missing modelica_parse in core profile");
        assert.ok(names.has("cad_scad_evaluate"), "Missing cad_scad_evaluate in core profile");
        assert.ok(names.has("ecad_kicad_analyze"), "Missing ecad_kicad_analyze in core profile");
        assert.ok(names.has("sysml2_verify"), "Missing sysml2_verify in core profile");
        assert.ok(names.has("modelscript_search_tools"), "Missing modelscript_search_tools in core profile");
        assert.ok(names.has("modelscript_activate_profile"), "Missing modelscript_activate_profile in core profile");
      } finally {
        await close();
        await disposeServerContext(ctx);
      }
    });

    it("modelscript_search_tools searches profiles, modules, and tools without loading schemas", async () => {
      const ctx = createServerContext();
      const server = createModelScriptMcpServer(ctx, { name: "wire-search-test", version: "0.1.0", profile: "core" });
      const { client, close } = await connectInMemoryClient(server);
      try {
        const byQuery = await client.callTool({
          name: "modelscript_search_tools",
          arguments: { query: "ecad" },
        });
        assert.notEqual(byQuery.isError, true);
        const queryStructured = byQuery.structuredContent as {
          profiles: Array<{ profile: string; modules: string[] }>;
          modules: Array<{ id: string }>;
          tools: Array<{ name: string; moduleId: string }>;
        };
        assert.ok(queryStructured, "Expected structuredContent from modelscript_search_tools");
        assert.ok(queryStructured.profiles.some((p) => p.profile === "ecad"));
        assert.ok(queryStructured.modules.some((m) => m.id === "ecad"));
        assert.ok(queryStructured.modules.some((m) => m.id === "ecad-dfm"));
        assert.ok(queryStructured.tools.some((t) => t.name === "ecad_dfm_audit"));

        const firstQueryText = byQuery.content[0];
        assert.equal(firstQueryText?.type, "text");
        if (firstQueryText && firstQueryText.type === "text") {
          const parsedText = JSON.parse(firstQueryText.text) as { modules: Array<{ id: string }> };
          assert.ok(parsedText.modules.some((m) => m.id === "ecad"));
        }

        const byProfile = await client.callTool({
          name: "modelscript_search_tools",
          arguments: { profile: "ecad" },
        });
        assert.notEqual(byProfile.isError, true);
        const profileStructured = byProfile.structuredContent as {
          profiles: Array<{ profile: string }>;
          modules: Array<{ id: string }>;
        };
        assert.deepEqual(
          profileStructured.profiles.map((p) => p.profile),
          ["ecad"],
        );
        assert.deepEqual(
          profileStructured.modules.map((m) => m.id),
          ["ecad", "ecad-dfm", "embedded-fpga"],
        );
      } finally {
        await close();
        await disposeServerContext(ctx);
      }
    });

    it("modelscript_activate_profile dynamically expands tools from core without duplicate errors", async () => {
      const ctx = createServerContext();
      const server = createModelScriptMcpServer(ctx, { name: "wire-activate-test", version: "0.1.0", profile: "core" });
      const { client, close } = await connectInMemoryClient(server);
      let listChangedNotifications = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        listChangedNotifications += 1;
      });
      try {
        const initialList = await client.listTools();
        const initialNames = new Set(initialList.tools.map((t) => t.name));
        assert.ok(initialList.tools.length <= 20);
        assert.equal(initialNames.has("ecad_dfm_audit"), false);
        assert.equal(initialNames.has("modelica_linearize"), false);

        // 1. Activate 'ecad' (ecad_kicad_analyze is already registered under 'core' and must be skipped cleanly)
        const ecadRes = await client.callTool({
          name: "modelscript_activate_profile",
          arguments: { profile: "ecad" },
        });
        assert.notEqual(ecadRes.isError, true);
        const ecadStructured = ecadRes.structuredContent as {
          activatedProfile: string;
          newlyEnabledModules: string[];
          totalRegisteredTools: number;
        };
        assert.equal(ecadStructured.activatedProfile, "ecad");
        assert.deepEqual(ecadStructured.newlyEnabledModules, ["ecad", "ecad-dfm", "embedded-fpga"]);
        assert.ok(ecadStructured.totalRegisteredTools > initialList.tools.length);
        const ecadFirst = ecadRes.content[0];
        assert.equal(ecadFirst?.type, "text");
        if (ecadFirst && ecadFirst.type === "text") {
          const parsed = JSON.parse(ecadFirst.text) as { activatedProfile: string };
          assert.equal(parsed.activatedProfile, "ecad");
        }

        const afterEcadList = await client.listTools();
        const afterEcadNames = new Set(afterEcadList.tools.map((t) => t.name));
        assert.ok(afterEcadList.tools.length > initialList.tools.length);
        assert.ok(afterEcadNames.has("ecad_dfm_audit"));
        assert.ok(afterEcadNames.has("ecad_kicad_analyze"));
        assert.ok(listChangedNotifications > 0, "Expected tools/list_changed notification after activating ecad");

        // 2. Activate 'modelica' (modelica_parse, modelica_lint, modelscript_read_file etc. already registered under 'core')
        const modelicaRes = await client.callTool({
          name: "modelscript_activate_profile",
          arguments: { profile: "modelica" },
        });
        assert.notEqual(modelicaRes.isError, true);
        const modelicaStructured = modelicaRes.structuredContent as {
          activatedProfile: string;
          newlyEnabledModules: string[];
          totalRegisteredTools: number;
        };
        assert.equal(modelicaStructured.activatedProfile, "modelica");
        assert.deepEqual(modelicaStructured.newlyEnabledModules, [
          "modelica",
          "workspace-synthesis",
          "open-bridges",
          "memory-hypergraph",
        ]);
        assert.ok(modelicaStructured.totalRegisteredTools > afterEcadList.tools.length);

        const afterModelicaList = await client.listTools();
        const afterModelicaNames = new Set(afterModelicaList.tools.map((t) => t.name));
        assert.ok(afterModelicaList.tools.length > afterEcadList.tools.length);
        assert.ok(afterModelicaNames.has("modelica_linearize"));
        assert.ok(afterModelicaNames.has("modelica_parse"));

        // 3. Idempotent re-activation of 'ecad' adds no duplicate modules or tools
        const repeatRes = await client.callTool({
          name: "modelscript_activate_profile",
          arguments: { profile: "ecad" },
        });
        assert.notEqual(repeatRes.isError, true);
        const repeatStructured = repeatRes.structuredContent as {
          newlyEnabledModules: string[];
          totalRegisteredTools: number;
        };
        assert.deepEqual(repeatStructured.newlyEnabledModules, []);
        assert.equal(repeatStructured.totalRegisteredTools, afterModelicaList.tools.length);

        // 4. Unknown or empty profile returns isError: true cleanly
        const invalidRes = await client.callTool({
          name: "modelscript_activate_profile",
          arguments: { profile: "nonexistent_profile" },
        });
        assert.equal(invalidRes.isError, true);
      } finally {
        await close();
        await disposeServerContext(ctx);
      }
    });

    it("tools/call executes end-to-end over JSON-RPC InMemoryTransport", async () => {
      const ctx = createServerContext();
      const server = createModelScriptMcpServer(ctx, { name: "wire-call-test", version: "0.1.0", profile: "core" });
      const { client, close } = await connectInMemoryClient(server);
      try {
        const res = await client.callTool({
          name: "cad_scad_evaluate",
          arguments: { source: "cube([10, 20, 30]);" },
        });
        assert.notEqual(res.isError, true);
        assert.ok(Array.isArray(res.content) && res.content.length > 0);
        const first = res.content[0];
        assert.equal(first?.type, "text");
        if (first && first.type === "text") {
          const parsed = JSON.parse(first.text) as {
            hasGeometry?: boolean;
            metrics?: { triangleCount?: number };
          };
          assert.equal(parsed.hasGeometry, true);
          assert.ok((parsed.metrics?.triangleCount ?? 0) > 0);
        }
      } finally {
        await close();
        await disposeServerContext(ctx);
      }
    });

    it("gates modelica://* and ecad://* resources by active profile", async () => {
      // 1. core profile exposes both modelica://* and ecad://*
      const coreServer = new McpServer({ name: "res-core", version: "1.0.0" });
      registerResources(coreServer, createServerContext(), parseMcpProfiles("core"));
      const coreConn = await connectInMemoryClient(coreServer);
      try {
        const { resources } = await coreConn.client.listResources();
        const uris = new Set(resources.map((r) => r.uri));
        assert.ok(uris.has("modelica://libraries"));
        assert.ok(uris.has("modelica://classes"));
        assert.ok(uris.has("modelica://classes/{name}"));
        assert.ok(uris.has("ecad://boards"));
        assert.ok(uris.has("ecad://boards/{id}/netlist"));
      } finally {
        await coreConn.close();
      }

      // 2. ecad profile exposes ecad://* only
      const ecadServer = new McpServer({ name: "res-ecad", version: "1.0.0" });
      registerResources(ecadServer, createServerContext(), parseMcpProfiles("ecad"));
      const ecadConn = await connectInMemoryClient(ecadServer);
      try {
        const { resources } = await ecadConn.client.listResources();
        const uris = new Set(resources.map((r) => r.uri));
        assert.ok(uris.has("ecad://boards"));
        assert.equal(uris.has("modelica://libraries"), false);
        assert.equal(uris.has("modelica://classes"), false);
      } finally {
        await ecadConn.close();
      }

      // 3. cad profile exposes neither modelica://* nor ecad://*
      const cadServer = new McpServer({ name: "res-cad", version: "1.0.0" });
      registerResources(cadServer, createServerContext(), parseMcpProfiles("cad"));
      const cadConn = await connectInMemoryClient(cadServer);
      try {
        assert.equal(cadConn.client.getServerCapabilities()?.resources, undefined);
      } finally {
        await cadConn.close();
      }
    });
  });

  describe("McpJobManager lifecycle & bounded eviction", () => {
    it("cancelAll() aborts active, queued, and needs_input jobs cleanly", async () => {
      const manager = new McpJobManager();

      let runningAborted = false;
      let inputRejected = false;
      let runningStartedResolve: (() => void) | undefined;
      const runningStarted = new Promise<void>((resolve) => {
        runningStartedResolve = resolve;
      });
      let waitingInputResolve: (() => void) | undefined;
      const waitingInput = new Promise<void>((resolve) => {
        waitingInputResolve = resolve;
      });

      const runningJob = manager.startJob("sim", async (jobCtx) => {
        runningStartedResolve?.();
        await new Promise<void>((resolve) => {
          jobCtx.signal.addEventListener("abort", () => {
            runningAborted = true;
            resolve();
          });
        });
        return { done: false };
      });

      const inputJob = manager.startJob("interactive", async (jobCtx) => {
        try {
          const promise = jobCtx.requestInput([{ id: "q1", prompt: "Proceed?", required: true }]);
          waitingInputResolve?.();
          await promise;
        } catch {
          inputRejected = true;
        }
        return null;
      });

      const initialInputJob = manager.startJob("deferred", async () => ({ ok: true }), {
        initialQuestions: [{ id: "q0", prompt: "Name?", required: true }],
      });

      await Promise.all([runningStarted, waitingInput]);

      manager.cancelAll();
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(runningAborted, true);
      assert.equal(inputRejected, true);
      assert.equal(manager.getJob(runningJob.jobId)?.status, "cancelled");
      assert.equal(manager.getJob(inputJob.jobId)?.status, "cancelled");
      assert.equal(manager.getJob(initialInputJob.jobId)?.status, "cancelled");
    });

    it("bounds completed jobs by maxCompletedJobs and completedTtlMs", async () => {
      const manager = new McpJobManager({ maxCompletedJobs: 3, completedTtlMs: 60_000 });

      const completedIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        const job = manager.startJob(`task-${i}`, async () => ({ index: i }));
        completedIds.push(job.jobId);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const remaining = manager.listJobs();
      assert.ok(remaining.length <= 3, `Expected <= 3 retained jobs, got ${remaining.length}`);
      assert.equal(manager.getJob(completedIds[0]!), undefined);
      assert.equal(manager.getJob(completedIds[5]!)?.status, "completed");

      const ttlManager = new McpJobManager({ maxCompletedJobs: 100, completedTtlMs: 20 });
      const oldJob = ttlManager.startJob("ephemeral", async () => "ok");
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Trigger eviction on new job creation
      const freshJob = ttlManager.startJob("fresh", async () => "ok");
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(ttlManager.getJob(oldJob.jobId), undefined);
      assert.equal(ttlManager.getJob(freshJob.jobId)?.status, "completed");
    });
  });
});
