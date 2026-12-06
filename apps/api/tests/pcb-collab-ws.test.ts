// SPDX-License-Identifier: AGPL-3.0-or-later

import { PcbCollabSession, type PCBLayout } from "@modelscript/eda/ecad";
import express from "express";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { describe } from "node:test";
import WebSocket from "ws";
import {
  PcbCollabRoomHub,
  attachPcbCollabWebSocket,
  registerPcbCollabRoutes,
  type PcbCollabServerMessage,
} from "../src/routes/pcb-collab-ws.js";

function makeBaseLayout(): PCBLayout {
  return {
    traces: [
      {
        start: [2, 0],
        end: [10, 0],
        width: 0.25,
        layer: "TopCopper",
        net: "NET_A",
      },
    ],
    pads: [
      {
        center: [-1, 0],
        shape: "rect",
        width: 1.0,
        height: 1.2,
        drill: 0,
        layer: "TopCopper",
        net: "NET_A",
        component: "R1",
      },
      {
        center: [1, 0],
        shape: "rect",
        width: 1.0,
        height: 1.2,
        drill: 0,
        layer: "TopCopper",
        net: "NET_B",
        component: "R1",
      },
      {
        center: [10, 0],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0.8,
        layer: "TopCopper",
        net: "NET_A",
        component: "R2",
      },
      {
        center: [12, 0],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0.8,
        layer: "TopCopper",
        net: "GND",
        component: "R2",
      },
    ],
    vias: [
      {
        center: [5, 5],
        drill: 0.3,
        annularRing: 0.2,
        layers: ["TopCopper", "BottomCopper"],
        net: "GND",
      },
    ],
    outline: {
      vertices: [
        [-10, -10],
        [40, -10],
        [40, 30],
        [-10, 30],
      ],
    },
    netlist: {
      nets: [
        {
          id: "NET_A",
          pins: [
            { name: "R1.1", component: "R1", localName: "1" },
            { name: "R2.1", component: "R2", localName: "1" },
          ],
        },
        {
          id: "NET_B",
          pins: [{ name: "R1.2", component: "R1", localName: "2" }],
        },
        {
          id: "GND",
          pins: [{ name: "R2.2", component: "R2", localName: "2" }],
        },
      ],
      components: [
        {
          name: "R1",
          pins: ["R1.1", "R1.2"],
          placement: { footprint: "R_0603", layer: "TopCopper", x: 0, y: 0, angle: 0 },
        },
        {
          name: "R2",
          pins: ["R2.1", "R2.2"],
          placement: { footprint: "R_0603", layer: "TopCopper", x: 11, y: 0, angle: 0 },
        },
      ],
      totalPins: 4,
      totalConnections: 2,
    },
  };
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: PcbCollabServerMessage) => boolean,
): Promise<PcbCollabServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for PCB collab WS message")), 4000);
    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString("utf8")) as PcbCollabServerMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(parsed);
      }
    };
    ws.on("message", onMessage);
  });
}

describe("PcbCollabRoomHub & PCB Collaboration Relay", () => {
  test("joins 2 peers, broadcasts concurrent moveComponent + addComment ops, and converges bit-for-bit", () => {
    const hub = new PcbCollabRoomHub();
    const base = makeBaseLayout();
    const boardId = "board-alpha";

    const aliceInbox: PcbCollabServerMessage[] = [];
    const bobInbox: PcbCollabServerMessage[] = [];

    const joinAlice = hub.joinRoom(boardId, "alice", base, (m) => aliceInbox.push(m));
    const joinBob = hub.joinRoom(boardId, "bob", base, (m) => bobInbox.push(m));

    assert.equal(joinAlice.initialSync.type, "sync_state");
    assert.equal(joinBob.initialSync.type, "sync_state");
    assert.equal(aliceInbox.length, 1);
    assert.equal(bobInbox.length, 1);
    assert.equal(aliceInbox[0]?.type, "sync_state");
    assert.equal(bobInbox[0]?.type, "sync_state");
    assert.ok(hub.getRoomSession(boardId));

    const peerA = new PcbCollabSession(base, "alice");
    const peerB = new PcbCollabSession(base, "bob");

    // Concurrent local edits on Alice & Bob (both modify R1 at lamport 1 -> "bob" > "alice" on tie-break;
    // Alice also adds a pinned comment, Bob also moves R2).
    peerA.moveComponent("R1", 10, 20, 90);
    peerA.addComment({
      id: "cmt-alice-1",
      author: "Alice",
      xMm: 10,
      yMm: 20,
      layer: "TopCopper",
      refDes: "R1",
      text: "Check R1 rotation clearance",
      timestampMs: 1000,
    });

    peerB.moveComponent("R1", 15, 25, 180);
    peerB.moveComponent("R2", 28, 12, 90);

    const opsA = peerA.exportOpsSince(0);
    const opsB = peerB.exportOpsSince(0);

    const resA = hub.handleMessage(boardId, "alice", { type: "ops", ops: opsA });
    assert.equal(resA.type, "ops_broadcast");

    // Bob received Alice's ops broadcast; Alice did not receive her own ops back
    const bobOpsFromAlice = bobInbox.find((m) => m.type === "ops_broadcast");
    assert.ok(bobOpsFromAlice && bobOpsFromAlice.type === "ops_broadcast");
    assert.equal(bobOpsFromAlice.fromPeerId, "alice");
    assert.equal(bobOpsFromAlice.ops.length, 2);
    assert.equal(aliceInbox.filter((m) => m.type === "ops_broadcast").length, 0);

    const resB = hub.handleMessage(boardId, "bob", { type: "ops", ops: opsB });
    assert.equal(resB.type, "ops_broadcast");

    // Alice received Bob's ops broadcast
    const aliceOpsFromBob = aliceInbox.find((m) => m.type === "ops_broadcast");
    assert.ok(aliceOpsFromBob && aliceOpsFromBob.type === "ops_broadcast");
    assert.equal(aliceOpsFromBob.fromPeerId, "bob");
    assert.equal(aliceOpsFromBob.ops.length, 2);

    // Peers merge the relayed ops
    peerA.mergeRemoteOps(aliceOpsFromBob.ops);
    peerB.mergeRemoteOps(bobOpsFromAlice.ops);

    const hubSession = hub.getRoomSession(boardId)!;
    assert.deepEqual(peerA.getLayout(), hubSession.getLayout());
    assert.deepEqual(peerB.getLayout(), hubSession.getLayout());
    assert.deepEqual(peerA.getComments(), hubSession.getComments());
    assert.deepEqual(peerB.getComments(), hubSession.getComments());

    // Verify LWW winner for R1 ("bob" > "alice") and presence of Alice's comment
    const r1 = hubSession.getLayout().netlist.components.find((c) => c.name === "R1");
    assert.deepEqual(r1?.placement, {
      footprint: "R_0603",
      layer: "TopCopper",
      x: 15,
      y: 25,
      angle: 180,
    });
    assert.equal(hubSession.getComments().length, 1);
    assert.equal(hubSession.getComments()[0]?.id, "cmt-alice-1");

    // Incremental sync_request
    const syncRes = hub.handleMessage(boardId, "alice", { type: "sync_request", sinceLamport: 1 });
    assert.equal(syncRes.type, "sync_state");
    if (syncRes.type === "sync_state") {
      assert.ok(syncRes.ops.every((op) => op.lamport > 1));
    }
  });

  test("broadcasts peer presence updates and removes peer presence on leaveRoom", () => {
    const hub = new PcbCollabRoomHub();
    const base = makeBaseLayout();
    const boardId = "board-presence";

    const aliceInbox: PcbCollabServerMessage[] = [];
    const bobInbox: PcbCollabServerMessage[] = [];

    hub.joinRoom(boardId, "alice", base, (m) => aliceInbox.push(m));
    hub.joinRoom(boardId, "bob", base, (m) => bobInbox.push(m));

    const pRes = hub.handleMessage(boardId, "alice", {
      type: "presence",
      presence: {
        displayName: "Alice",
        color: "#38bdf8",
        cursorMm: [14.5, 8.2],
        activeLayer: "TopCopper",
        selectedRefDes: "R1",
        updatedAtMs: 5000,
      },
    });
    assert.equal(pRes.type, "presence_broadcast");

    // Bob received Alice's presence broadcast; Alice did not get echoed her own presence
    const bobPresence = bobInbox.filter((m) => m.type === "presence_broadcast");
    assert.equal(bobPresence.length, 1);
    assert.equal(aliceInbox.filter((m) => m.type === "presence_broadcast").length, 0);
    if (bobPresence[0]?.type === "presence_broadcast") {
      assert.equal(bobPresence[0].peers.length, 1);
      assert.equal(bobPresence[0].peers[0]?.peerId, "alice");
      assert.deepEqual(bobPresence[0].peers[0]?.cursorMm, [14.5, 8.2]);
    }

    hub.handleMessage(boardId, "bob", {
      type: "presence",
      presence: {
        displayName: "Bob",
        color: "#f472b6",
        cursorMm: [22.0, 3.0],
        activeLayer: "BottomCopper",
        updatedAtMs: 6000,
      },
    });
    assert.equal(hub.getRoomSession(boardId)?.getActivePeers().length, 2);

    // Alice leaves room -> Bob receives presence_broadcast with only Bob remaining
    hub.leaveRoom(boardId, "alice");
    const lastBobMsg = bobInbox[bobInbox.length - 1];
    assert.ok(lastBobMsg && lastBobMsg.type === "presence_broadcast");
    assert.equal(lastBobMsg.peers.length, 1);
    assert.equal(lastBobMsg.peers[0]?.peerId, "bob");

    // Default keepEmptyRooms=true retains session state after last peer leaves
    hub.leaveRoom(boardId, "bob");
    assert.ok(hub.getRoomSession(boardId));

    // Configurable keepEmptyRooms=false cleans up empty rooms
    const ephemeralHub = new PcbCollabRoomHub({ keepEmptyRooms: false });
    ephemeralHub.joinRoom("tmp-board", "alice", base, () => {
      // no-op
    });
    assert.ok(ephemeralHub.getRoomSession("tmp-board"));
    ephemeralHub.leaveRoom("tmp-board", "alice");
    assert.equal(ephemeralHub.getRoomSession("tmp-board"), undefined);
  });

  test("handles snapshot_create, snapshot_diff, and snapshot_rollback across peers", () => {
    const hub = new PcbCollabRoomHub();
    const base = makeBaseLayout();
    const boardId = "board-timemachine";

    const aliceInbox: PcbCollabServerMessage[] = [];
    const bobInbox: PcbCollabServerMessage[] = [];

    hub.joinRoom(boardId, "alice", base, (m) => aliceInbox.push(m));
    hub.joinRoom(boardId, "bob", base, (m) => bobInbox.push(m));

    const peerA = new PcbCollabSession(base, "alice");
    const peerB = new PcbCollabSession(base, "bob");

    // 1. Create baseline snapshot
    const snap1Res = hub.handleMessage(boardId, "alice", {
      type: "snapshot_create",
      label: "Baseline",
    });
    assert.equal(snap1Res.type, "snapshot_created");
    if (snap1Res.type !== "snapshot_created") return;
    const snap1 = snap1Res.snapshot;

    // Bob receives snapshot_created broadcast
    assert.ok(bobInbox.some((m) => m.type === "snapshot_created" && m.snapshot.id === snap1.id));

    // 2. Peer A mutates layout (moves R1, adds track) and broadcasts via hub
    peerA.moveComponent("R1", 20, 15, 90);
    peerA.addTrack("trk-1", {
      start: [20, 14],
      end: [10, 0],
      width: 0.25,
      layer: "TopCopper",
      net: "NET_A",
    });
    const mutateOps = peerA.exportOpsSince(0);
    hub.handleMessage(boardId, "alice", { type: "ops", ops: mutateOps });
    peerB.mergeRemoteOps(mutateOps);

    // 3. Create post-edit snapshot
    const snap2Res = hub.handleMessage(boardId, "bob", {
      type: "snapshot_create",
      label: "After route",
    });
    assert.equal(snap2Res.type, "snapshot_created");
    if (snap2Res.type !== "snapshot_created") return;
    const snap2 = snap2Res.snapshot;

    // 4. Diff snapshots
    const diffRes = hub.handleMessage(boardId, "alice", {
      type: "snapshot_diff",
      fromId: snap1.id,
      toId: snap2.id,
    });
    assert.equal(diffRes.type, "snapshot_diff");
    if (diffRes.type === "snapshot_diff") {
      assert.equal(diffRes.diff.fromId, snap1.id);
      assert.equal(diffRes.diff.toId, snap2.id);
      assert.deepEqual(diffRes.diff.movedComponents, [{ refDes: "R1", from: [0, 0, 0], to: [20, 15, 90] }]);
      assert.equal(diffRes.diff.addedTraces, 1);
    }

    // 5. Rollback to snap1 -> compensating ops must be broadcast to ALL peers (Alice & Bob)
    const aliceOpsBeforeRollback = aliceInbox.filter((m) => m.type === "ops_broadcast").length;
    const bobOpsBeforeRollback = bobInbox.filter((m) => m.type === "ops_broadcast").length;

    const rollbackRes = hub.handleMessage(boardId, "alice", {
      type: "snapshot_rollback",
      snapshotId: snap1.id,
    });
    assert.equal(rollbackRes.type, "snapshot_created");
    if (rollbackRes.type === "snapshot_created") {
      assert.deepEqual(rollbackRes.snapshot.layout, snap1.layout);
    }

    const aliceRollbackBroadcasts = aliceInbox
      .filter((m): m is Extract<PcbCollabServerMessage, { type: "ops_broadcast" }> => m.type === "ops_broadcast")
      .slice(aliceOpsBeforeRollback);
    const bobRollbackBroadcasts = bobInbox
      .filter((m): m is Extract<PcbCollabServerMessage, { type: "ops_broadcast" }> => m.type === "ops_broadcast")
      .slice(bobOpsBeforeRollback);

    assert.equal(aliceRollbackBroadcasts.length, 1);
    assert.equal(bobRollbackBroadcasts.length, 1);
    assert.ok(aliceRollbackBroadcasts[0]!.ops.length >= 2);
    assert.deepEqual(aliceRollbackBroadcasts[0]!.ops, bobRollbackBroadcasts[0]!.ops);

    peerA.mergeRemoteOps(aliceRollbackBroadcasts[0]!.ops);
    peerB.mergeRemoteOps(bobRollbackBroadcasts[0]!.ops);

    assert.deepEqual(peerA.getLayout(), snap1.layout);
    assert.deepEqual(peerB.getLayout(), snap1.layout);
    assert.deepEqual(hub.getRoomSession(boardId)!.getLayout(), snap1.layout);
  });

  test("serves REST endpoints and relays live CRDT WebSocket sessions end-to-end", async () => {
    const hub = new PcbCollabRoomHub();
    const base = makeBaseLayout();
    const boardId = "board-ws-e2e";

    const app = express();
    registerPcbCollabRoutes(app, hub);

    const server = http.createServer(app);
    const wss = attachPcbCollabWebSocket(server, hub);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/api/v1/pcb-collab/stream`;

    try {
      // Room doesn't exist yet -> 404
      const missingRes = await fetch(`${baseUrl}/api/v1/pcb-collab/${boardId}/state`);
      assert.equal(missingRes.status, 404);

      const wsAlice = new WebSocket(wsUrl);
      const wsBob = new WebSocket(wsUrl);

      await Promise.all([
        new Promise<void>((resolve) => wsAlice.once("open", () => resolve())),
        new Promise<void>((resolve) => wsBob.once("open", () => resolve())),
      ]);

      const aliceSyncPromise = waitForWsMessage(wsAlice, (m) => m.type === "sync_state");
      const bobSyncPromise = waitForWsMessage(wsBob, (m) => m.type === "sync_state");

      wsAlice.send(JSON.stringify({ type: "join", boardId, peerId: "alice", initialLayout: base }));
      wsBob.send(JSON.stringify({ type: "join", boardId, peerId: "bob", initialLayout: base }));

      const [aliceSync, bobSync] = await Promise.all([aliceSyncPromise, bobSyncPromise]);
      assert.equal(aliceSync.type, "sync_state");
      assert.equal(bobSync.type, "sync_state");

      // Alice sends moveComponent op via WS -> Bob receives ops_broadcast
      const peerA = new PcbCollabSession(base, "alice");
      const peerB = new PcbCollabSession(base, "bob");
      peerA.moveComponent("R1", 12, 18, 45);
      const opsA = peerA.exportOpsSince(0);

      const bobOpsPromise = waitForWsMessage(wsBob, (m) => m.type === "ops_broadcast");
      wsAlice.send(JSON.stringify({ type: "ops", ops: opsA }));
      const bobReceived = await bobOpsPromise;
      assert.equal(bobReceived.type, "ops_broadcast");
      if (bobReceived.type === "ops_broadcast") {
        peerB.mergeRemoteOps(bobReceived.ops);
      }

      // HTTP POST /ops also applies and broadcasts to connected peers
      const peerHttp = new PcbCollabSession(base, "http-client");
      peerHttp.addComment({
        id: "cmt-http",
        author: "Reviewer",
        xMm: 12,
        yMm: 18,
        layer: "TopCopper",
        text: "Looks clean",
      });
      const httpOps = peerHttp.exportOpsSince(0);

      const aliceHttpBroadcastPromise = waitForWsMessage(
        wsAlice,
        (m) => m.type === "ops_broadcast" && m.fromPeerId === "http-client",
      );
      const postOpsRes = await fetch(`${baseUrl}/api/v1/pcb-collab/${boardId}/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peerId: "http-client", ops: httpOps }),
      });
      assert.equal(postOpsRes.status, 200);
      const aliceHttpBroadcast = await aliceHttpBroadcastPromise;
      assert.equal(aliceHttpBroadcast.type, "ops_broadcast");

      // HTTP POST & GET /snapshots + GET /state
      const snapPostRes = await fetch(`${baseUrl}/api/v1/pcb-collab/${boardId}/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: "HTTP Milestone" }),
      });
      assert.equal(snapPostRes.status, 201);

      const snapListRes = await fetch(`${baseUrl}/api/v1/pcb-collab/${boardId}/snapshots`);
      assert.equal(snapListRes.status, 200);
      const snapListBody = (await snapListRes.json()) as { snapshots: { label: string }[] };
      assert.equal(snapListBody.snapshots.length, 1);
      assert.equal(snapListBody.snapshots[0]?.label, "HTTP Milestone");

      const stateRes = await fetch(`${baseUrl}/api/v1/pcb-collab/${boardId}/state`);
      assert.equal(stateRes.status, 200);
      const stateBody = (await stateRes.json()) as {
        boardId: string;
        comments: { id: string }[];
        layout: PCBLayout;
      };
      assert.equal(stateBody.boardId, boardId);
      assert.equal(stateBody.comments.length, 1);
      assert.equal(stateBody.comments[0]?.id, "cmt-http");
      assert.equal(stateBody.layout.netlist.components.find((c) => c.name === "R1")?.placement?.x, 12);

      wsAlice.close();
      wsBob.close();
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
