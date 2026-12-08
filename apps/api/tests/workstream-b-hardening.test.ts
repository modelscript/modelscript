// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";

import { CanvasCrdtStore, createEmptyCanvasDocument, serializeCanvasDocument } from "@modelscript/canvas";
import { attachCosimWebSocket } from "@modelscript/exchange/cosim";
import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import request from "supertest";
import WebSocket from "ws";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import {
  checkCollabSessionEntitlement,
  checkPrivateVisibilityEntitlement,
  createOptionalEnterpriseHeadersMiddleware,
} from "../src/ee-loader.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { canvasRouter } from "../src/routes/canvas.js";
import { attachCollabWebSocket, broadcastSpaceChatEvent } from "../src/routes/collab-ws.js";
import { attachCanvasWebSocket, CanvasRoomManager, MAX_PEERS_PER_ROOM } from "../src/services/canvas-collab-service.js";

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(msg);
      }
    };
    ws.on("message", onMsg);
  });
}

function openWs(url: string, timeoutMs = 3000): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out connecting WebSocket to ${url}`));
    }, timeoutMs);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      res.resume();
      reject(new Error(`Unexpected WebSocket upgrade HTTP ${res.statusCode} for ${url}`));
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function expectWsUpgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", (err) => {
      reject(err);
    });
  });
}

describe("Workstream B: Core App Bootstrap, Middleware Ordering, EE Loader & WebSockets", () => {
  test("1. trust proxy respects TRUST_PROXY=false and does not force trust proxy in production", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wsb-trust-proxy-"));
    const db = new LibraryDatabase(tmpDir);
    const prevEnv = {
      NODE_ENV: process.env["NODE_ENV"],
      TRUST_PROXY: process.env["TRUST_PROXY"],
      TRUST_PROXY_HOPS: process.env["TRUST_PROXY_HOPS"],
      TRUSTED_PROXY_IPS: process.env["TRUSTED_PROXY_IPS"],
      JWT_SECRET: process.env["JWT_SECRET"],
    };

    try {
      process.env["JWT_SECRET"] = "test-jwt-secret-key-at-least-32-chars-long";

      // Case A: TRUST_PROXY=false overrides TRUST_PROXY_HOPS and NODE_ENV=production
      process.env["NODE_ENV"] = "production";
      process.env["TRUST_PROXY"] = "false";
      process.env["TRUST_PROXY_HOPS"] = "2";
      const appFalse = createApp({ database: db, enableWorkers: false, seedStdlibOnBoot: false });
      assert.equal(appFalse.get("trust proxy"), false);

      // Case B: NODE_ENV=production without explicit trust proxy env vars leaves trust proxy false
      delete process.env["TRUST_PROXY"];
      delete process.env["TRUST_PROXY_HOPS"];
      delete process.env["TRUSTED_PROXY_IPS"];
      const appProdDefault = createApp({ database: db, enableWorkers: false, seedStdlibOnBoot: false });
      assert.equal(appProdDefault.get("trust proxy"), false);

      // Case C: TRUST_PROXY=true sets trust proxy to 1
      process.env["NODE_ENV"] = "test";
      process.env["TRUST_PROXY"] = "true";
      const appTrue = createApp({ database: db, enableWorkers: false, seedStdlibOnBoot: false });
      assert.equal(appTrue.get("trust proxy"), 1);

      // Case D: /metrics unwraps trusted proxy X-Forwarded-For and rejects external client IP
      delete process.env["METRICS_TOKEN"];
      const metricsSpoof = await request(appTrue).get("/metrics").set("X-Forwarded-For", "203.0.113.50");
      assert.equal(metricsSpoof.status, 403);

      // Case E: /metrics ignores spoofed X-Forwarded-For: 127.0.0.1 from an untrusted remote socket
      process.env["NODE_ENV"] = "production";
      process.env["TRUST_PROXY"] = "true";
      const appProdTrust = createApp({ database: db, enableWorkers: false, seedStdlibOnBoot: false });
      const fakeServer = http.createServer((req, res) => {
        Object.defineProperty(req.socket, "remoteAddress", { value: "203.0.113.50", configurable: true });
        appProdTrust(req, res);
      });
      await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", resolve));
      try {
        const port = (fakeServer.address() as AddressInfo).port;
        const spoofRes = await fetch(`http://127.0.0.1:${port}/metrics`, {
          headers: { "X-Forwarded-For": "127.0.0.1" },
        });
        assert.equal(spoofRes.status, 403);
      } finally {
        fakeServer.closeAllConnections?.();
        await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
      }
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("2. Middleware ordering: OPTIONS preflight has CORS headers and largeJsonParser (>2MB) is gated on auth", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wsb-mw-order-"));
    const db = new LibraryDatabase(tmpDir);
    const user = db.createUser("large_user", "large@example.com", "pw_hash", {
      emailVerified: true,
      accountType: "user",
    });
    const token = jwt.sign(
      { id: user.id, username: user.username, email: user.email, accountType: "user", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" },
    );

    try {
      const app = createApp({ database: db, enableWorkers: false, seedStdlibOnBoot: false });

      // OPTIONS preflight returns 204 with CORS headers
      const optRes = await request(app).options("/api/v1/packages").set("Origin", "https://app.example.com");
      assert.equal(optRes.status, 204);
      assert.ok(optRes.headers["access-control-allow-methods"]?.includes("OPTIONS"));
      assert.ok(optRes.headers["access-control-allow-origin"]);

      // Unauthenticated request > 2MB to large-payload route is rejected with 413
      const bigBody = JSON.stringify({ data: "x".repeat(2_200_000) });
      const unauthLarge = await request(app)
        .post("/api/v1/packages")
        .set("Content-Type", "application/json")
        .send(bigBody);
      assert.equal(unauthLarge.status, 413);

      // Authenticated request > 2MB to large-payload route passes body parser (reaches route handler, not 413)
      const authLarge = await request(app)
        .post("/api/v1/packages")
        .set("Authorization", `Bearer ${token}`)
        .set("Content-Type", "application/json")
        .send(bigBody);
      assert.notEqual(authLarge.status, 413);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("3. EE Loader applies air-gap security headers when AIRGAP_ENFORCED=true regardless of MSX_EDITION", async () => {
    const prevEdition = process.env["MSX_EDITION"];
    const prevAirgap = process.env["AIRGAP_ENFORCED"];
    try {
      process.env["MSX_EDITION"] = "ce";
      process.env["AIRGAP_ENFORCED"] = "true";

      assert.equal(checkCollabSessionEntitlement().allowed, false);
      assert.equal(checkPrivateVisibilityEntitlement().allowed, false);

      const app = express();
      app.use(createOptionalEnterpriseHeadersMiddleware());
      app.get("/probe", (_req, res) => {
        res.json({ ok: true });
      });

      const res = await request(app).get("/probe");
      assert.equal(res.status, 200);
      assert.ok(res.headers["content-security-policy"]?.includes("default-src 'self'"));
      assert.ok(!res.headers["content-security-policy"]?.includes("https:"));
      assert.equal(res.headers["cross-origin-opener-policy"], "same-origin");
      assert.equal(res.headers["cross-origin-resource-policy"], "same-origin");
      assert.equal(res.headers["x-permitted-cross-domain-policies"], "none");
    } finally {
      if (prevEdition === undefined) delete process.env["MSX_EDITION"];
      else process.env["MSX_EDITION"] = prevEdition;
      if (prevAirgap === undefined) delete process.env["AIRGAP_ENFORCED"];
      else process.env["AIRGAP_ENFORCED"] = prevAirgap;
    }
  });

  test("4. Collab WS isolates unsubscribed sockets, enforces Space RBAC on subscribe/typing/join, and derives username", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wsb-collab-ws-"));
    const db = new LibraryDatabase(tmpDir);
    const prevEdition = process.env["MSX_EDITION"];
    const prevLicenseEnforce = process.env["MSX_LICENSE_ENFORCE"];

    const owner = db.createUser("space_owner", "owner@example.com", "pw", { emailVerified: true });
    const outsider = db.createUser("outsider", "outsider@example.com", "pw", { emailVerified: true });
    const space = db.createSpace({
      slug: "secret-grid",
      name: "Secret Grid",
      ownerType: "user",
      userId: owner.id,
      visibility: "private",
    });
    const channels = db.getSpaceChannels(space.id, owner.id);
    const generalChannel = channels[0]!;

    const ownerToken = jwt.sign(
      { id: owner.id, username: owner.username, email: owner.email, accountType: "user", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" },
    );
    const outsiderToken = jwt.sign(
      { id: outsider.id, username: outsider.username, email: outsider.email, accountType: "user", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" },
    );

    process.env["MSX_EDITION"] = "ee";
    process.env["MSX_LICENSE_ENFORCE"] = "false";
    setAuthDatabase(db);

    const server = http.createServer((_req, res) => res.end("ok"));
    const collabWss = attachCollabWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/api/v1/collab/stream`;

    try {
      const [wsUnsubscribed, wsOutsider, wsOwner] = await Promise.all([
        openWs(wsUrl),
        openWs(`${wsUrl}?token=${encodeURIComponent(outsiderToken)}`),
        openWs(`${wsUrl}?token=${encodeURIComponent(ownerToken)}`),
      ]);

      const unsubscribedReceived: Record<string, unknown>[] = [];
      wsUnsubscribed.on("message", (raw) => {
        unsubscribedReceived.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
      });

      // Open Commons: Space channels and documents are open-read for subscribe/join, while writes enforce RBAC
      const outsiderSubOk = waitForWsMessage(wsOutsider, (m) => m["type"] === "chat:subscribed");
      wsOutsider.send(JSON.stringify({ type: "chat:subscribe", channelIds: [generalChannel.id] }));
      await outsiderSubOk;

      // Outsider cannot emit chat:typing in a Space without write access
      const outsiderTypingErr = waitForWsMessage(wsOutsider, (m) => m["type"] === "error");
      wsOutsider.send(JSON.stringify({ type: "chat:typing", channelId: generalChannel.id }));
      const errTyping = await outsiderTypingErr;
      assert.match(String(errTyping["message"]), /Forbidden/i);

      // Outsider can join to view sync_state, but cannot send text_operation without write access
      const outsiderSync = waitForWsMessage(wsOutsider, (m) => m["type"] === "sync_state");
      wsOutsider.send(JSON.stringify({ type: "join", documentUri: `space://${space.id}/model.mo`, peerId: "out" }));
      await outsiderSync;

      const outsiderEditErr = waitForWsMessage(wsOutsider, (m) => m["type"] === "error");
      wsOutsider.send(
        JSON.stringify({ type: "text_operation", baseVersion: 0, startOffset: 0, endOffset: 0, insertText: "x" }),
      );
      const errEdit = await outsiderEditErr;
      assert.match(String(errEdit["message"]), /Forbidden/i);

      // Owner can subscribe
      const ownerSubOk = waitForWsMessage(wsOwner, (m) => m["type"] === "chat:subscribed");
      wsOwner.send(JSON.stringify({ type: "chat:subscribe", channelIds: [generalChannel.id] }));
      await ownerSubOk;

      // Broadcast chat event: owner receives, unsubscribed socket does NOT
      const ownerChatPromise = waitForWsMessage(wsOwner, (m) => m["type"] === "chat:message");
      broadcastSpaceChatEvent({
        type: "chat:message",
        channelId: generalChannel.id,
        spaceId: space.id,
        message: { id: "m1", content: "classified" },
      });
      await ownerChatPromise;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(unsubscribedReceived.length, 0);

      // chat:typing derives username from authenticated user, ignoring spoofed username
      const typingPromise = waitForWsMessage(wsOwner, (m) => m["type"] === "chat:typing");
      wsOwner.send(
        JSON.stringify({
          type: "chat:typing",
          channelId: generalChannel.id,
          username: "spoofed_admin",
          displayName: "Spoofed Admin",
        }),
      );
      const typingEv = await typingPromise;
      assert.equal(typingEv["username"], "space_owner");

      wsUnsubscribed.close();
      wsOutsider.close();
      wsOwner.close();
    } finally {
      if (prevEdition === undefined) delete process.env["MSX_EDITION"];
      else process.env["MSX_EDITION"] = prevEdition;
      if (prevLicenseEnforce === undefined) delete process.env["MSX_LICENSE_ENFORCE"];
      else process.env["MSX_LICENSE_ENFORCE"] = prevLicenseEnforce;
      for (const client of collabWss.clients) {
        client.terminate();
      }
      collabWss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000);
        t.unref();
        server.close(() => {
          clearTimeout(t);
          resolve();
        });
      });
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("5. Co-Sim WS validates Origin/auth and does NOT destroy Canvas/Collab WS upgrades on the same HTTP server", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    const manager = new CanvasRoomManager();
    const cosimWss = attachCosimWebSocket(server, null, {
      allowedOrigins: ["https://allowed.example.com"],
      verifyUpgradeAuth: (req) => req.headers.authorization === "Bearer valid-cosim-token",
    });
    const canvasWss = attachCanvasWebSocket(server, manager);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      // Disallowed origin on cosim is rejected with 403
      const badOriginStatus = await expectWsUpgradeStatus(`ws://127.0.0.1:${port}/api/v1/cosim/stream`, {
        Origin: "https://evil.example.com",
        Authorization: "Bearer valid-cosim-token",
      });
      assert.equal(badOriginStatus, 403);

      // Missing/bad auth on cosim is rejected with 401
      const badAuthStatus = await expectWsUpgradeStatus(`ws://127.0.0.1:${port}/api/v1/cosim/stream`, {
        Origin: "https://allowed.example.com",
      });
      assert.equal(badAuthStatus, 401);

      // Valid origin + auth on cosim succeeds
      const okCosimStatus = await expectWsUpgradeStatus(`ws://127.0.0.1:${port}/api/v1/cosim/stream`, {
        Origin: "https://allowed.example.com",
        Authorization: "Bearer valid-cosim-token",
      });
      assert.equal(okCosimStatus, 101);

      // Canvas WS mounted on the SAME HTTP server is NOT destroyed by cosim's upgrade listener
      const okCanvasStatus = await expectWsUpgradeStatus(`ws://127.0.0.1:${port}/api/v1/canvas/stream`);
      assert.equal(okCanvasStatus, 101);
    } finally {
      cosimWss.close();
      canvasWss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("6. Canvas WS & REST require join before delta, persist ownerId, fail closed on unowned boards, and cap room peers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wsb-canvas-auth-"));
    const db = new LibraryDatabase(path.join(tmpDir, "db"));
    const storageDir = path.join(tmpDir, "boards");
    fs.mkdirSync(storageDir, { recursive: true });

    const owner = db.createUser("canvas_owner", "co@example.com", "pw", { emailVerified: true });
    const other = db.createUser("canvas_other", "other@example.com", "pw", { emailVerified: true });
    const admin = db.createUser("canvas_admin", "admin@example.com", "pw", {
      emailVerified: true,
      accountType: "admin",
    });

    const ownerToken = jwt.sign(
      { id: owner.id, username: owner.username, email: owner.email, accountType: "user", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" },
    );
    const otherToken = jwt.sign(
      { id: other.id, username: other.username, email: other.email, accountType: "user", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" },
    );
    const adminToken = jwt.sign(
      { id: admin.id, username: admin.username, email: admin.email, accountType: "admin", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" },
    );

    setAuthDatabase(db);

    // Pre-write a legacy persisted board WITHOUT ownerId
    const legacyDoc = createEmptyCanvasDocument("legacy-unowned", "Legacy Unowned");
    fs.writeFileSync(path.join(storageDir, "legacy-unowned.mscanvas"), serializeCanvasDocument(legacyDoc), "utf8");

    const m1 = new CanvasRoomManager({ storageDir });
    m1.createBoard({ id: "owned-board", name: "Owned Board", ownerId: owner.id });
    m1.close();

    // Reopen manager and verify ownerId survived restart
    const manager = new CanvasRoomManager({ storageDir });
    assert.equal(manager.getBoardOwner("owned-board"), owner.id);
    assert.equal(manager.getBoardOwner("legacy-unowned"), undefined);

    const app = express();
    app.use(express.json());
    app.use("/api/v1/canvas", canvasRouter(manager));
    const server = http.createServer(app);
    const wss = attachCanvasWebSocket(server, manager);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/api/v1/canvas/stream`;

    try {
      // PUT on legacy unowned board fails closed for non-admin, succeeds for admin
      const nonAdminPut = await request(app)
        .put("/api/v1/canvas/legacy-unowned")
        .set("Authorization", `Bearer ${otherToken}`)
        .send(createEmptyCanvasDocument("legacy-unowned", "Hijacked"));
      assert.equal(nonAdminPut.status, 403);

      const adminPut = await request(app)
        .put("/api/v1/canvas/legacy-unowned")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(createEmptyCanvasDocument("legacy-unowned", "Admin Updated"));
      assert.equal(adminPut.status, 200);

      // PUT on owned board fails for non-owner, succeeds for owner and collaborator
      const otherPut = await request(app)
        .put("/api/v1/canvas/owned-board")
        .set("Authorization", `Bearer ${otherToken}`)
        .send(createEmptyCanvasDocument("owned-board", "Tampered"));
      assert.equal(otherPut.status, 403);

      const ownerPut = await request(app)
        .put("/api/v1/canvas/owned-board")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(createEmptyCanvasDocument("owned-board", "Owner Updated"));
      assert.equal(ownerPut.status, 200);

      // WS: delta before join is rejected
      const [wsOwner, wsOther] = await Promise.all([
        openWs(`${wsUrl}?token=${encodeURIComponent(ownerToken)}`),
        openWs(`${wsUrl}?token=${encodeURIComponent(otherToken)}`),
      ]);

      const store = new CanvasCrdtStore("p1");
      const deltaErrPromise = waitForWsMessage(wsOwner, (m) => m["type"] === "error");
      wsOwner.send(
        JSON.stringify({
          type: "delta",
          boardId: "owned-board",
          delta: store.exportFullDelta(),
        }),
      );
      const deltaErr = await deltaErrPromise;
      assert.match(String(deltaErr["message"]), /Must join/i);

      // WS: non-owner cannot join owned board
      const joinDenyPromise = waitForWsMessage(wsOther, (m) => m["type"] === "error");
      wsOther.send(
        JSON.stringify({
          type: "join",
          boardId: "owned-board",
          peerId: "intruder",
          userName: "Intruder",
        }),
      );
      const joinDeny = await joinDenyPromise;
      assert.match(String(joinDeny["message"]), /Forbidden/i);

      // WS: owner joins successfully
      const syncPromise = waitForWsMessage(wsOwner, (m) => m["type"] === "full_sync");
      wsOwner.send(
        JSON.stringify({
          type: "join",
          boardId: "owned-board",
          peerId: "owner-peer",
          userName: "Owner",
        }),
      );
      await syncPromise;

      // Per-room peer limit check
      const extraSockets: WebSocket[] = [];
      try {
        for (let i = 1; i < MAX_PEERS_PER_ROOM; i++) {
          const s = await openWs(`${wsUrl}?token=${encodeURIComponent(ownerToken)}`);
          extraSockets.push(s);
          const p = waitForWsMessage(s, (m) => m["type"] === "full_sync");
          s.send(JSON.stringify({ type: "join", boardId: "owned-board", peerId: `peer-${i}`, userName: "Owner" }));
          await p;
        }
        const overflowWs = await openWs(`${wsUrl}?token=${encodeURIComponent(ownerToken)}`);
        extraSockets.push(overflowWs);
        const overflowErr = waitForWsMessage(overflowWs, (m) => m["type"] === "error");
        overflowWs.send(
          JSON.stringify({ type: "join", boardId: "owned-board", peerId: "overflow", userName: "Owner" }),
        );
        const err = await overflowErr;
        assert.match(String(err["message"]), /Maximum peers per room/i);
      } finally {
        for (const s of extraSockets) s.close();
      }

      wsOwner.close();
      wsOther.close();
    } finally {
      manager.close();
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000);
        t.unref();
        server.close(() => {
          clearTimeout(t);
          resolve();
        });
      });
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
