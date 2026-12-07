// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { attachCollabWebSocket, broadcastSpaceChatEvent } from "../src/routes/collab-ws.js";
import {
  InMemoryPubSubTransport,
  RealtimePubSubBus,
  type RealtimePubSubTransport,
  RedisPubSubTransport,
  realtimePubSubBus,
} from "../src/services/realtime-pubsub.js";
import {
  SYSML2_EVENTS_CHANNEL,
  SysML2EventBus,
  type SysML2EventEnvelope,
  sysml2EventBus,
} from "../src/services/sysml2-event-bus.js";

/**
 * Shared mock broker transport simulating a Redis Pub/Sub cluster connecting multiple API nodes.
 */
class MockBrokerTransport implements RealtimePubSubTransport {
  private readonly emitter = new EventEmitter();
  public readonly publishedMessages: Array<{ channel: string; message: string }> = [];

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  public publish(channel: string, message: string): void {
    this.publishedMessages.push({ channel, message });
    queueMicrotask(() => {
      this.emitter.emit(channel, message);
    });
  }

  public subscribe(channel: string, listener: (message: string) => void): () => void {
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  public close(): void {
    this.emitter.removeAllListeners();
  }
}

test("RealtimePubSubBus: multi-node fan-out with ignoreSelf isolation", async () => {
  const broker = new MockBrokerTransport();
  const nodeA = new RealtimePubSubBus(broker);
  const nodeB = new RealtimePubSubBus(broker);

  assert.notEqual(nodeA.originNodeId, nodeB.originNodeId);

  const receivedA: Array<{ payload: unknown; originNodeId: string }> = [];
  const receivedASelfAllowed: Array<{ payload: unknown; originNodeId: string }> = [];
  const receivedB: Array<{ payload: unknown; originNodeId: string }> = [];

  const unsubA = nodeA.subscribe(
    "test:channel",
    (payload, env) => receivedA.push({ payload, originNodeId: env.originNodeId }),
    { ignoreSelf: true },
  );
  const unsubASelf = nodeA.subscribe(
    "test:channel",
    (payload, env) => receivedASelfAllowed.push({ payload, originNodeId: env.originNodeId }),
    { ignoreSelf: false },
  );
  const unsubB = nodeB.subscribe(
    "test:channel",
    (payload, env) => receivedB.push({ payload, originNodeId: env.originNodeId }),
    { ignoreSelf: true },
  );

  await nodeA.publish("test:channel", { msg: "from-a" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(receivedA.length, 0, "Node A ignoreSelf subscriber must not receive Node A's own publish");
  assert.equal(receivedASelfAllowed.length, 1, "Node A ignoreSelf:false subscriber should receive Node A publish");
  assert.equal(receivedB.length, 1, "Node B ignoreSelf subscriber must receive Node A's publish");
  assert.deepEqual(receivedB[0]?.payload, { msg: "from-a" });
  assert.equal(receivedB[0]?.originNodeId, nodeA.originNodeId);

  // Publishing from Node B delivers to Node A only
  await nodeB.publish("test:channel", { msg: "from-b" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(receivedA.length, 1);
  assert.deepEqual(receivedA[0]?.payload, { msg: "from-b" });
  assert.equal(receivedB.length, 1, "Node B ignoreSelf subscriber must not receive Node B's own publish");

  unsubA();
  unsubASelf();
  unsubB();
  broker.close();
});

test("SysML2EventBus: local emitEvent is synchronous & cross-node fan-out avoids double-emit", async () => {
  const broker = new MockBrokerTransport();
  const busA = new RealtimePubSubBus(broker);
  const busB = new RealtimePubSubBus(broker);

  const sysmlA = new SysML2EventBus(busA);
  const sysmlB = new SysML2EventBus(busB);

  const eventsA: SysML2EventEnvelope[] = [];
  const projectEventsA: SysML2EventEnvelope[] = [];
  const eventsB: SysML2EventEnvelope[] = [];
  const projectEventsB: SysML2EventEnvelope[] = [];

  sysmlA.on("event", (ev: SysML2EventEnvelope) => eventsA.push(ev));
  const unsubProjA = sysmlA.onProjectEvent("proj-1", (ev) => projectEventsA.push(ev));
  sysmlB.on("event", (ev: SysML2EventEnvelope) => eventsB.push(ev));
  const unsubProjB = sysmlB.onProjectEvent("proj-1", (ev) => projectEventsB.push(ev));

  const sampleEvent: SysML2EventEnvelope = {
    type: "commit.created",
    projectId: "proj-1",
    timestamp: new Date().toISOString(),
    data: { commitId: "c-101" },
  };

  // Synchronous local delivery on Node A
  sysmlA.emitEvent(sampleEvent);
  assert.equal(eventsA.length, 1);
  assert.equal(projectEventsA.length, 1);

  // Wait for async broker fan-out to Node B
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(eventsA.length, 1, "Node A must not double-emit its own published event");
  assert.equal(projectEventsA.length, 1, "Node A project listener must not double-emit");
  assert.equal(eventsB.length, 1, "Node B must receive remote SysML2 event on 'event'");
  assert.equal(projectEventsB.length, 1, "Node B must receive remote SysML2 event on project listener");
  assert.deepEqual(projectEventsB[0], sampleEvent);

  // Also verify singleton sysml2EventBus re-binds cleanly when realtimePubSubBus.setTransport() is called
  const singletonEvents: SysML2EventEnvelope[] = [];
  const unsubSingleton = sysml2EventBus.onProjectEvent("proj-singleton", (ev) => singletonEvents.push(ev));
  realtimePubSubBus.setTransport(broker);
  try {
    const remoteReplica = new RealtimePubSubBus(broker);
    await remoteReplica.publish(SYSML2_EVENTS_CHANNEL, {
      type: "branch.updated",
      projectId: "proj-singleton",
      timestamp: new Date().toISOString(),
      data: { branchId: "main" },
    } satisfies SysML2EventEnvelope);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(singletonEvents.length, 1, "Singleton sysml2EventBus should receive remote events after setTransport");
    assert.equal(singletonEvents[0]?.type, "branch.updated");
  } finally {
    unsubSingleton();
    realtimePubSubBus.setTransport(new InMemoryPubSubTransport());
    unsubProjA();
    unsubProjB();
    sysmlA.dispose();
    sysmlB.dispose();
    broker.close();
  }
});

test("collab-ws: broadcastSpaceChatEvent routes through realtimePubSubBus for open-read channels with cross-node fan-out", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-pubsub-ws-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const broker = new MockBrokerTransport();
  realtimePubSubBus.setTransport(broker);

  const owner = db.createUser("pubsub_owner", "pubsub_owner@modelscript.org", "hash", { emailVerified: true });
  const member = db.createUser("pubsub_member", "pubsub_member@modelscript.org", "hash", { emailVerified: true });
  const outsider = db.createUser("pubsub_outsider", "pubsub_outsider@modelscript.org", "hash", { emailVerified: true });

  const sign = (u: { id: number; username: string; email: string }) =>
    jwt.sign({ id: u.id, username: u.username, email: u.email, account_type: "user" }, JWT_SECRET);

  const space = db.createSpace({
    slug: "pubsub-space",
    name: "PubSub Space",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });
  db.upsertSpaceMember(space.id, member.id, "contributor");
  const privChannel = db.createSpaceChannel({
    spaceId: space.id,
    slug: "priv-fanout",
    name: "Private Fanout",
    isPrivate: true,
  });

  const app = express();
  const wsServer = http.createServer(app);
  attachCollabWebSocket(wsServer);
  await new Promise<void>((resolve) => wsServer.listen(0, resolve));
  const { port } = wsServer.address() as { port: number };

  const memberWs = new WebSocket(`ws://127.0.0.1:${port}/api/v1/collab/stream`, {
    headers: { Authorization: `Bearer ${sign(member)}` },
  });
  const outsiderWs = new WebSocket(`ws://127.0.0.1:${port}/api/v1/collab/stream`, {
    headers: { Authorization: `Bearer ${sign(outsider)}` },
  });

  t.after(() => {
    realtimePubSubBus.setTransport(new InMemoryPubSubTransport());
    broker.close();
    try {
      memberWs.close();
      outsiderWs.close();
      wsServer.closeAllConnections?.();
      wsServer.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  const memberMsgs: Array<Record<string, unknown>> = [];
  const outsiderMsgs: Array<Record<string, unknown>> = [];

  const subscribeWs = (ws: WebSocket, bucket: Array<Record<string, unknown>>) =>
    new Promise<void>((resolve, reject) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "chat:subscribe", channelIds: [space.id] }));
      });
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        bucket.push(parsed);
        if (parsed["type"] === "chat:subscribed") resolve();
      });
      ws.on("error", reject);
    });

  await Promise.all([subscribeWs(memberWs, memberMsgs), subscribeWs(outsiderWs, outsiderMsgs)]);

  // 1. Local broadcastSpaceChatEvent delivers locally ONCE and publishes to spaces:chat
  broadcastSpaceChatEvent({
    type: "chat:message",
    channelId: privChannel.id,
    spaceId: space.id,
    isPrivate: true,
    message: { content: "LOCAL_FANOUT_MSG" },
  });

  await new Promise((resolve) => setTimeout(resolve, 40));

  const localMemberChatMsgs = memberMsgs.filter((m) => m["type"] === "chat:message");
  const localOutsiderChatMsgs = outsiderMsgs.filter((m) => m["type"] === "chat:message");
  assert.equal(localMemberChatMsgs.length, 1, "Local member socket should receive exactly 1 message (no self-loop)");
  assert.equal(localOutsiderChatMsgs.length, 1, "Subscribed outsider socket receives open-read local channel message");
  assert.ok(
    broker.publishedMessages.some((m) => m.channel === "spaces:chat"),
    "broadcastSpaceChatEvent must publish envelope to spaces:chat",
  );

  // 2. Simulated remote API replica publishes event to spaces:chat
  const remoteNode = new RealtimePubSubBus(broker);
  await remoteNode.publish("spaces:chat", {
    type: "chat:message",
    channelId: privChannel.id,
    spaceId: space.id,
    isPrivate: false,
    message: { content: "REMOTE_FANOUT_MSG" },
  });

  await new Promise((resolve) => setTimeout(resolve, 40));

  const allMemberChatMsgs = memberMsgs.filter((m) => m["type"] === "chat:message");
  const allOutsiderChatMsgs = outsiderMsgs.filter((m) => m["type"] === "chat:message");
  assert.equal(allMemberChatMsgs.length, 2, "Member socket must receive remote fan-out message");
  assert.equal((allMemberChatMsgs[1]?.["message"] as { content?: string } | undefined)?.content, "REMOTE_FANOUT_MSG");
  assert.equal(
    allOutsiderChatMsgs.length,
    2,
    "Subscribed outsider socket must receive open-read remote fan-out message",
  );
  assert.equal((allOutsiderChatMsgs[1]?.["message"] as { content?: string } | undefined)?.content, "REMOTE_FANOUT_MSG");
});

test("RedisPubSubTransport: transparent fallback when Redis unavailable & RESP2 fan-out against mock server", async () => {
  // 1. Unreachable Redis falls back transparently to in-memory without throwing or hanging
  const unreachableTransport = new RedisPubSubTransport("redis://127.0.0.1:19998");
  const fallbackReceived: string[] = [];
  const unsubFallback = unreachableTransport.subscribe("fallback:chan", (msg) => fallbackReceived.push(msg));
  await unreachableTransport.publish("fallback:chan", JSON.stringify({ hello: "world" }));
  assert.equal(fallbackReceived.length, 1);
  unsubFallback();
  await unreachableTransport.close();

  // 2. Minimal mock RESP2 TCP pub/sub server verifying dedicated pub/sub sockets & AUTH
  const subscribers = new Map<string, Set<net.Socket>>();
  const mockRedis = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer | string) => {
      const piece = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      buf = Buffer.concat([buf, piece]);
      while (buf.length > 0) {
        const str = buf.toString("utf8");
        const match = /^\*(\d+)\r\n/.exec(str);
        if (!match) break;
        const argc = Number.parseInt(match[1]!, 10);
        let pos = match[0].length;
        const args: string[] = [];
        let incomplete = false;
        for (let i = 0; i < argc; i++) {
          const rest = buf.subarray(pos);
          const crlf = rest.indexOf("\r\n");
          if (crlf === -1) {
            incomplete = true;
            break;
          }
          const len = Number.parseInt(rest.subarray(1, crlf).toString("utf8"), 10);
          const dataStart = crlf + 2;
          const dataEnd = dataStart + len;
          if (rest.length < dataEnd + 2) {
            incomplete = true;
            break;
          }
          args.push(rest.subarray(dataStart, dataEnd).toString("utf8"));
          pos += dataEnd + 2;
        }
        if (incomplete) break;
        buf = buf.subarray(pos);

        const cmd = (args[0] ?? "").toUpperCase();
        if (cmd === "AUTH") {
          socket.write("+OK\r\n");
        } else if (cmd === "SUBSCRIBE" && args[1]) {
          const ch = args[1];
          let set = subscribers.get(ch);
          if (!set) {
            set = new Set();
            subscribers.set(ch, set);
          }
          set.add(socket);
          socket.write(`*3\r\n$9\r\nsubscribe\r\n$${Buffer.byteLength(ch)}\r\n${ch}\r\n:${set.size}\r\n`);
        } else if (cmd === "UNSUBSCRIBE" && args[1]) {
          const ch = args[1];
          subscribers.get(ch)?.delete(socket);
          socket.write(`*3\r\n$11\r\nunsubscribe\r\n$${Buffer.byteLength(ch)}\r\n${ch}\r\n:0\r\n`);
        } else if (cmd === "PUBLISH" && args[1] !== undefined && args[2] !== undefined) {
          const ch = args[1];
          const msg = args[2];
          const targets = subscribers.get(ch) ?? new Set<net.Socket>();
          const frame = `*3\r\n$7\r\nmessage\r\n$${Buffer.byteLength(ch)}\r\n${ch}\r\n$${Buffer.byteLength(msg)}\r\n${msg}\r\n`;
          for (const target of targets) {
            target.write(frame);
          }
          socket.write(`:${targets.size}\r\n`);
        }
      }
    });
    socket.on("close", () => {
      for (const set of subscribers.values()) {
        set.delete(socket);
      }
    });
  });

  await new Promise<void>((resolve) => mockRedis.listen(0, "127.0.0.1", resolve));
  const { port } = mockRedis.address() as { port: number };
  const redisUrl = `redis://:test-secret@127.0.0.1:${port}`;

  const tA = new RedisPubSubTransport(redisUrl);
  const tB = new RedisPubSubTransport(redisUrl);
  const busA = new RealtimePubSubBus(tA);
  const busB = new RealtimePubSubBus(tB);

  const gotA: unknown[] = [];
  const gotB: unknown[] = [];
  busA.subscribe("resp:topic", (p) => gotA.push(p), { ignoreSelf: true });
  busB.subscribe("resp:topic", (p) => gotB.push(p), { ignoreSelf: true });

  // Allow subscriber sockets to finish AUTH + SUBSCRIBE handshake
  await new Promise((resolve) => setTimeout(resolve, 40));

  await busA.publish("resp:topic", { seq: 1, ok: true });
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(gotA.length, 0);
  assert.equal(gotB.length, 1);
  assert.deepEqual(gotB[0], { seq: 1, ok: true });

  await busA.close();
  await busB.close();
  await new Promise<void>((resolve) => mockRedis.close(() => resolve()));
});
