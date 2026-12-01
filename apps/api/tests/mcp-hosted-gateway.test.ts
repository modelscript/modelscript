// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";

test("Hosted MCP Gateway & Metered Tool Execution", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-gateway-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const testUser = db.createUser("mcp_agent_user", "agent@modelscript.test", "hashed_pwd", "MCP User");
  const otherUser = db.createUser("mcp_other_user", "other@modelscript.test", "hashed_pwd", "Other User");
  const token = jwt.sign({ id: testUser.id, username: testUser.username }, JWT_SECRET);

  const userTenantDir = path.join(os.tmpdir(), "modelscript-mcp-tenants", `user-${testUser.id}`);
  const otherTenantDir = path.join(os.tmpdir(), "modelscript-mcp-tenants", `user-${otherUser.id}`);
  fs.mkdirSync(userTenantDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(otherTenantDir, { recursive: true, mode: 0o700 });
  const ownBoardPath = path.join(userTenantDir, "tenant-board.mscanvas");
  const otherBoardPath = path.join(otherTenantDir, "other-secret.mscanvas");
  fs.writeFileSync(otherBoardPath, JSON.stringify({ name: "OtherSecret", tiles: [], wires: [] }), "utf-8");

  t.after(() => {
    try {
      fs.rmSync(ownBoardPath, { force: true });
      fs.rmSync(otherBoardPath, { force: true });
    } catch {
      // ignore
    }
  });

  await t.test("rejects SSE connection with invalid token", async () => {
    const res = await request(app).get("/api/v1/mcp/sse").set("Authorization", "Bearer invalid-token");

    assert.strictEqual(res.status, 401);
    assert.ok(res.body.error);
  });

  await t.test("rejects POST message with invalid session ID", async () => {
    const res = await request(app)
      .post("/api/v1/mcp/messages?sessionId=non-existent-session-id")
      .send({ jsonrpc: "2.0", method: "test", id: 1 });

    assert.strictEqual(res.status, 404);
  });

  await t.test("establishes SSE connection with valid JWT token and emits endpoint event", async () => {
    const http = await import("node:http");
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    const controller = new AbortController();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/mcp/sse?token=${token}`, {
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });

      assert.strictEqual(response.status, 200);
      assert.ok(response.headers.get("content-type")?.includes("text/event-stream"));

      const reader = response.body?.getReader();
      assert.ok(reader);

      const { value } = await reader.read();
      const text = new TextDecoder().decode(value);
      assert.ok(
        text.includes("event: endpoint") || text.includes("/api/v1/mcp/messages?sessionId="),
        `Expected endpoint event in SSE stream, got: ${text}`,
      );
      controller.abort();
    } catch (err: any) {
      if (err.name !== "AbortError") throw err;
    } finally {
      server.close();
    }
  });

  await t.test("isolates Streamable HTTP MCP tools per authenticated user workspaceRoot", async () => {
    const parseMcpResponse = (bodyText: string): { result?: { isError?: boolean; content?: { text?: string }[] } } => {
      const trimmed = bodyText.trim();
      if (trimmed.startsWith("{")) {
        return JSON.parse(trimmed) as { result?: { isError?: boolean; content?: { text?: string }[] } };
      }
      const dataLine = trimmed
        .split("\n")
        .reverse()
        .find((line) => line.startsWith("data: "));
      assert.ok(dataLine, `Expected JSON or SSE data line in MCP response, got: ${bodyText}`);
      return JSON.parse(dataLine.slice("data: ".length)) as {
        result?: { isError?: boolean; content?: { text?: string }[] };
      };
    };

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await request(app)
        .post("/api/v1/mcp")
        .set("Authorization", `Bearer ${token}`)
        .set("Accept", "application/json, text/event-stream")
        .send({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
      assert.strictEqual(res.status, 200);
      return parseMcpResponse(res.text);
    };

    // 1. Relative write & read resolve inside user-${testUser.id} tenant directory, never process.cwd()
    const createRes = await callTool("canvas_create_board", {
      filePath: "tenant-board.mscanvas",
      name: "Tenant Gateway Board",
      template: "demo",
    });
    assert.ok(!createRes.result?.isError, `Expected createRes success, got: ${JSON.stringify(createRes)}`);
    assert.strictEqual(fs.existsSync(ownBoardPath), true);
    assert.strictEqual(fs.existsSync(path.resolve("tenant-board.mscanvas")), false);

    const blastRes = await callTool("canvas_blast_radius", {
      boardPath: "tenant-board.mscanvas",
      rootTileId: "tile_step",
    });
    assert.ok(!blastRes.result?.isError, `Expected blastRes success, got: ${JSON.stringify(blastRes)}`);

    // 2. Cross-tenant absolute path to another user's directory is denied
    const crossRes = await callTool("canvas_blast_radius", {
      boardPath: otherBoardPath,
      rootTileId: "tile_step",
    });
    assert.strictEqual(crossRes.result?.isError, true);
    assert.ok(crossRes.result?.content?.[0]?.text?.includes("Access denied"));

    // 3. Absolute path to host monorepo/API package is denied
    const repoRes = await callTool("magicdraw_inspect", { filePath: path.resolve("package.json") });
    assert.strictEqual(repoRes.result?.isError, true);
    assert.ok(repoRes.result?.content?.[0]?.text?.includes("Access denied"));

    // 4. Relative "package.json" does NOT resolve to process.cwd()/package.json
    const relRepoRes = await callTool("canvas_blast_radius", {
      boardPath: "package.json",
      rootTileId: "tile_step",
    });
    assert.strictEqual(relRepoRes.result?.isError, true);
    assert.ok(!relRepoRes.result?.content?.[0]?.text?.includes("Access denied"));
  });
});
