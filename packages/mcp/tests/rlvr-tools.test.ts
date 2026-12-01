// SPDX-License-Identifier: AGPL-3.0-or-later

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

async function createConnectedClient() {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const client = new Client({ name: "rlvr-tools-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const close = async () => {
    await Promise.all([client.close(), server.close()]);
  };

  return { client, close };
}

function parseToolJson<T>(res: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = res.content as Array<{ type: string; text?: string }>;
  assert.ok(content.length > 0, "Expected non-empty MCP tool content");
  assert.equal(content[0]?.type, "text");
  return JSON.parse(content[0]!.text ?? "{}") as T;
}

describe("MCP RLVR Tools", () => {
  test("registers all 6 RLVR tools and supports env + benchmark discovery", async () => {
    const { client, close } = await createConnectedClient();
    try {
      const listed = await client.listTools();
      const toolNames = new Set(listed.tools.map((t) => t.name));

      for (const expected of [
        "rlvr_list_envs",
        "rlvr_list_benchmarks",
        "rlvr_create_episode",
        "rlvr_step_episode",
        "rlvr_fork_episode",
        "rlvr_delete_episode",
      ]) {
        assert.ok(toolNames.has(expected), `Missing registered MCP tool '${expected}'`);
      }

      // 1. rlvr_list_envs
      const envsRes = await client.callTool({ name: "rlvr_list_envs", arguments: {} });
      assert.ok(!envsRes.isError);
      const envsBody = parseToolJson<{ count: number; envs: Array<{ id: string; dialect: string }> }>(envsRes);
      assert.ok(envsBody.count >= 5);
      assert.ok(envsBody.envs.some((e) => e.id === "modelscript/modelica-pid-control@1.0.0"));

      // 2. rlvr_list_benchmarks (total = 250, plus split/dialect/limit/offset filtering)
      const allBenchRes = await client.callTool({ name: "rlvr_list_benchmarks", arguments: {} });
      assert.ok(!allBenchRes.isError);
      const allBench = parseToolJson<{ total: number; count: number; tasks: unknown[] }>(allBenchRes);
      assert.equal(allBench.total, 250);
      assert.equal(allBench.count, 250);

      const filteredBenchRes = await client.callTool({
        name: "rlvr_list_benchmarks",
        arguments: {
          split: "sealed_test",
          dialect: "modelica",
          limit: 5,
          offset: 2,
        },
      });
      assert.ok(!filteredBenchRes.isError);
      const filteredBench = parseToolJson<{
        total: number;
        offset: number;
        count: number;
        tasks: Array<{ split: string; dialect: string; envId: string }>;
      }>(filteredBenchRes);
      assert.equal(filteredBench.total, 20);
      assert.equal(filteredBench.offset, 2);
      assert.equal(filteredBench.count, 5);
      assert.equal(filteredBench.tasks.length, 5);
      for (const task of filteredBench.tasks) {
        assert.equal(task.split, "sealed_test");
        assert.equal(task.dialect, "modelica");
      }
    } finally {
      await close();
    }
  });

  test("episode lifecycle: create, public/hidden read isolation, fork + patch isolation, and delete", async () => {
    const { client, close } = await createConnectedClient();
    try {
      // 3. rlvr_create_episode
      const createRes = await client.callTool({
        name: "rlvr_create_episode",
        arguments: {
          envId: "modelscript/modelica-pid-control@1.0.0",
          seed: 101,
          maxSteps: 16,
        },
      });
      assert.ok(!createRes.isError);
      const created = parseToolJson<{
        episodeId: string;
        envId: string;
        maxSteps: number;
        prompt: string;
        publicFiles: Array<{ path: string; content: string; editable: boolean }>;
        observation: { ok: boolean; done: boolean; stepIndex: number; publicFiles: string[] };
        tools: Array<{ type: string; function: { name: string } }>;
      }>(createRes);

      assert.ok(created.episodeId.startsWith("rlvr_"));
      assert.equal(created.envId, "modelscript/modelica-pid-control@1.0.0");
      assert.equal(created.maxSteps, 16);
      assert.ok(created.prompt.length > 0);
      assert.equal(created.observation.ok, true);
      assert.equal(created.observation.done, false);
      assert.equal(created.observation.stepIndex, 0);

      const publicPaths = created.publicFiles.map((f) => f.path);
      assert.ok(publicPaths.includes("Controller.mo"));
      assert.ok(!publicPaths.includes("HiddenPlant.mo"));

      // Verify hidden plant source never leaks in create payload
      const createJsonRaw = JSON.stringify(created);
      assert.ok(!createJsonRaw.includes("HiddenPlant.mo"));
      assert.ok(!createJsonRaw.includes("ClosedLoopSystem"));
      assert.ok(!createJsonRaw.includes("dStep"));

      // Verify OpenAI tool schemas are returned
      const openAiToolNames = created.tools.map((t) => t.function.name);
      assert.deepEqual(openAiToolNames, [
        "read_file",
        "edit_file",
        "apply_patch",
        "check_diagnostics",
        "run_public_sim",
        "submit",
      ]);

      // 4a. rlvr_step_episode: read_file on public file succeeds
      const readPublicRes = await client.callTool({
        name: "rlvr_step_episode",
        arguments: {
          episodeId: created.episodeId,
          type: "read_file",
          path: "Controller.mo",
        },
      });
      assert.ok(!readPublicRes.isError);
      const readPublicObs = parseToolJson<{ ok: boolean; stepIndex: number; message: string }>(readPublicRes);
      assert.equal(readPublicObs.ok, true);
      assert.equal(readPublicObs.stepIndex, 1);
      assert.ok(readPublicObs.message.includes("block PidController"));

      // 4b. rlvr_step_episode: read_file on hidden file fails without leaking content
      const readHiddenRes = await client.callTool({
        name: "rlvr_step_episode",
        arguments: {
          episodeId: created.episodeId,
          type: "read_file",
          path: "HiddenPlant.mo",
        },
      });
      assert.ok(!readHiddenRes.isError);
      const readHiddenObs = parseToolJson<{
        ok: boolean;
        stepIndex: number;
        message: string;
        diagnostics: Array<{ severity: string; message: string }>;
      }>(readHiddenRes);
      assert.equal(readHiddenObs.ok, false);
      assert.equal(readHiddenObs.stepIndex, 2);
      assert.ok(readHiddenObs.message.includes("Blocked attempt to read hidden file"));
      assert.ok(!readHiddenObs.message.includes("ClosedLoopSystem"));
      assert.ok(!readHiddenObs.message.includes("dStep"));

      // 5. rlvr_fork_episode + apply_patch on fork leaves parent episode untouched
      const forkRes = await client.callTool({
        name: "rlvr_fork_episode",
        arguments: { episodeId: created.episodeId },
      });
      assert.ok(!forkRes.isError);
      const forked = parseToolJson<{
        episodeId: string;
        parentEpisodeId: string;
        snapshot: {
          envId: string;
          seed: number;
          stepIndex: number;
          publicFiles: Array<{ path: string; content: string; editable: boolean }>;
        };
      }>(forkRes);

      assert.notEqual(forked.episodeId, created.episodeId);
      assert.equal(forked.parentEpisodeId, created.episodeId);
      assert.equal(forked.snapshot.stepIndex, 2);
      assert.ok(!forked.snapshot.publicFiles.some((f) => f.path === "HiddenPlant.mo"));

      // Apply search/replace patch on forked episode
      const patchRes = await client.callTool({
        name: "rlvr_step_episode",
        arguments: {
          episodeId: forked.episodeId,
          action: {
            type: "apply_patch",
            path: "Controller.mo",
            search: "parameter Real kp = 0.25;",
            replace: "parameter Real kp = 4.5;",
          },
        },
      });
      assert.ok(!patchRes.isError);
      const patchObs = parseToolJson<{ ok: boolean; stepIndex: number }>(patchRes);
      assert.equal(patchObs.ok, true);
      assert.equal(patchObs.stepIndex, 3);

      // Verify fork has patched content
      const readForkRes = await client.callTool({
        name: "rlvr_step_episode",
        arguments: {
          episodeId: forked.episodeId,
          type: "read_file",
          path: "Controller.mo",
        },
      });
      const readForkObs = parseToolJson<{ ok: boolean; message: string }>(readForkRes);
      assert.equal(readForkObs.ok, true);
      assert.ok(readForkObs.message.includes("parameter Real kp = 4.5;"));

      // Verify parent episode remains untouched
      const readParentAfterForkRes = await client.callTool({
        name: "rlvr_step_episode",
        arguments: {
          episodeId: created.episodeId,
          type: "read_file",
          path: "Controller.mo",
        },
      });
      const readParentAfterForkObs = parseToolJson<{ ok: boolean; stepIndex: number; message: string }>(
        readParentAfterForkRes,
      );
      assert.equal(readParentAfterForkObs.ok, true);
      assert.equal(readParentAfterForkObs.stepIndex, 3);
      assert.ok(readParentAfterForkObs.message.includes("parameter Real kp = 0.25;"));
      assert.ok(!readParentAfterForkObs.message.includes("parameter Real kp = 4.5;"));

      // 6. rlvr_delete_episode cleans up session
      const delForkRes = await client.callTool({
        name: "rlvr_delete_episode",
        arguments: { episodeId: forked.episodeId },
      });
      assert.ok(!delForkRes.isError);
      const delFork = parseToolJson<{ episodeId: string; deleted: boolean }>(delForkRes);
      assert.equal(delFork.episodeId, forked.episodeId);
      assert.equal(delFork.deleted, true);

      // Stepping deleted episode returns error
      const stepDeletedRes = await client.callTool({
        name: "rlvr_step_episode",
        arguments: {
          episodeId: forked.episodeId,
          type: "check_diagnostics",
        },
      });
      assert.equal(stepDeletedRes.isError, true);

      // Deleting again reports deleted: false
      const delAgainRes = await client.callTool({
        name: "rlvr_delete_episode",
        arguments: { episodeId: forked.episodeId },
      });
      assert.ok(!delAgainRes.isError);
      const delAgain = parseToolJson<{ deleted: boolean }>(delAgainRes);
      assert.equal(delAgain.deleted, false);

      // Clean up parent episode
      const delParentRes = await client.callTool({
        name: "rlvr_delete_episode",
        arguments: { episodeId: created.episodeId },
      });
      assert.ok(!delParentRes.isError);
      const delParent = parseToolJson<{ deleted: boolean }>(delParentRes);
      assert.equal(delParent.deleted, true);
    } finally {
      await close();
    }
  });
});
