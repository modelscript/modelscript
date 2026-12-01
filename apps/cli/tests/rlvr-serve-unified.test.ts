// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startRlvrHttpServer } from "../src/commands/rlvr-serve.js";

describe("Unified CLI RLVR Serve Endpoints", () => {
  let baseUrl = "";
  let shutdown: (() => Promise<void>) | undefined;

  before(async () => {
    const started = await startRlvrHttpServer({
      host: "127.0.0.1",
      port: 0,
      workers: 1,
    });
    baseUrl = started.url;
    shutdown = started.shutdown;
  });

  after(async () => {
    if (shutdown) {
      await shutdown();
    }
  });

  it("exposes GET /v1/envs/:id/tools with OpenAI function schemas and 404s unknown envs", async () => {
    const envId = encodeURIComponent("modelscript/modelica-pid-control@1.0.0");
    const res = await fetch(`${baseUrl}/v1/envs/${envId}/tools`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      env_id: string;
      tools: Array<{ type: string; function: { name: string } }>;
    };
    assert.equal(body.env_id, "modelscript/modelica-pid-control@1.0.0");
    const toolNames = body.tools.map((t) => t.function.name);
    for (const expected of ["read_file", "edit_file", "apply_patch", "check_diagnostics", "run_public_sim", "submit"]) {
      assert.ok(toolNames.includes(expected), `Missing tool schema '${expected}'`);
    }

    const missing = await fetch(`${baseUrl}/v1/envs/${encodeURIComponent("modelscript/does-not-exist@1.0.0")}/tools`);
    assert.equal(missing.status, 404);
  });

  it("exposes GET /v1/benchmarks with 250 tasks and split/dialect/limit filtering", async () => {
    const allRes = await fetch(`${baseUrl}/v1/benchmarks`);
    assert.equal(allRes.status, 200);
    const allBody = (await allRes.json()) as {
      total: number;
      tasks: Array<{ split: string; dialect: string; family: string }>;
    };
    assert.equal(allBody.total, 250);
    assert.equal(allBody.tasks.length, 250);

    const filteredRes = await fetch(`${baseUrl}/v1/benchmarks?split=sealed_test&dialect=spice&limit=5&offset=2`);
    assert.equal(filteredRes.status, 200);
    const filteredBody = (await filteredRes.json()) as {
      total: number;
      offset: number;
      limit: number;
      tasks: Array<{ split: string; dialect: string }>;
    };
    assert.ok(filteredBody.total >= 5);
    assert.equal(filteredBody.offset, 2);
    assert.equal(filteredBody.limit, 5);
    assert.equal(filteredBody.tasks.length, 5);
    assert.ok(filteredBody.tasks.every((t) => t.split === "sealed_test" && t.dialect === "spice"));
  });

  it("supports read_file, apply_patch, and isolated POST /v1/episodes/:id/fork", async () => {
    const createRes = await fetch(`${baseUrl}/v1/episodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ env_id: "modelscript/modelica-pid-control@1.0.0", seed: 7 }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { episode_id: string };
    const parentId = created.episode_id;

    // 1. read_file on public Controller.mo
    const readRes = await fetch(`${baseUrl}/v1/episodes/${parentId}/step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: { type: "read_file", path: "Controller.mo" } }),
    });
    assert.equal(readRes.status, 200);
    const readBody = (await readRes.json()) as { observation: { ok: boolean; message: string } };
    assert.equal(readBody.observation.ok, true);
    assert.ok(readBody.observation.message.includes("parameter Real kp = 0.25;"));

    // 2. read_file on hidden file must fail without leaking
    const hiddenRes = await fetch(`${baseUrl}/v1/episodes/${parentId}/step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: { type: "read_file", path: "HiddenPlant.mo" } }),
    });
    assert.equal(hiddenRes.status, 200);
    const hiddenBody = (await hiddenRes.json()) as { observation: { ok: boolean } };
    assert.equal(hiddenBody.observation.ok, false);

    // 3. Fork episode before patching
    const forkRes = await fetch(`${baseUrl}/v1/episodes/${parentId}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(forkRes.status, 201);
    const forked = (await forkRes.json()) as {
      episode_id: string;
      parent_episode_id: string;
      observation: { ok: boolean; files: Record<string, string> };
    };
    assert.equal(forked.parent_episode_id, parentId);
    assert.notEqual(forked.episode_id, parentId);
    assert.equal(forked.observation.ok, true);

    // 4. apply_patch ONLY on the forked episode
    const patchRes = await fetch(`${baseUrl}/v1/episodes/${forked.episode_id}/step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: {
          type: "apply_patch",
          path: "Controller.mo",
          search: "parameter Real kp = 0.25;",
          replace: "parameter Real kp = 3.5;",
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = (await patchRes.json()) as {
      observation: { ok: boolean; files: Record<string, string> };
    };
    assert.equal(patchBody.observation.ok, true);
    assert.ok(patchBody.observation.files["Controller.mo"]!.includes("parameter Real kp = 3.5;"));

    // 5. Verify parent episode still has kp = 0.25
    const parentCheckRes = await fetch(`${baseUrl}/v1/episodes/${parentId}/step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: { type: "read_file", path: "Controller.mo" } }),
    });
    const parentCheckBody = (await parentCheckRes.json()) as { observation: { ok: boolean; message: string } };
    assert.equal(parentCheckBody.observation.ok, true);
    assert.ok(parentCheckBody.observation.message.includes("parameter Real kp = 0.25;"));

    await fetch(`${baseUrl}/v1/episodes/${parentId}`, { method: "DELETE" });
    await fetch(`${baseUrl}/v1/episodes/${forked.episode_id}`, { method: "DELETE" });
  });
});
