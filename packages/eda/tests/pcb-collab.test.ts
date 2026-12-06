// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PcbCollabSession, type CollabPeerPresence, type PcbCollabOp } from "../src/ecad/engine/pcb-collab.js";
import type { PCBLayout as GerberPCBLayout } from "../src/ecad/gerber.js";

function makeBaseLayout(): GerberPCBLayout {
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
    bom: {
      R1: {
        refDes: "R1",
        value: "10k",
        fabPolygon: [
          [-2, -1],
          [2, -1],
          [2, 1],
          [-2, 1],
        ],
      },
    },
  };
}

describe("PcbCollabSession", () => {
  it("converges bit-for-bit across two peers with concurrent edits merged in opposite orders", () => {
    const base = makeBaseLayout();
    const peerA = new PcbCollabSession(base, "peer-alpha");
    const peerB = new PcbCollabSession(base, "peer-beta");

    // Concurrent edits on Peer A (lamport 1..4)
    peerA.moveComponent("R1", 10, 20, 90);
    peerA.addTrack("trk-a1", {
      start: [10, 19],
      end: [10, 5],
      width: 0.3,
      layer: "TopCopper",
      net: "NET_A",
    });
    peerA.addTrack("trk-shared", {
      start: [0, 0],
      end: [5, 5],
      width: 0.2,
      layer: "BottomCopper",
      net: "GND",
    });
    peerA.addVia("via-a1", {
      center: [10, 5],
      drill: 0.3,
      annularRing: 0.25,
      layers: ["TopCopper", "BottomCopper"],
      net: "NET_A",
    });

    // Concurrent edits on Peer B (lamport 1..4, peer-beta > peer-alpha on tie-breaks)
    peerB.moveComponent("R1", 15, 25, 180);
    peerB.moveComponent("R2", 30, 12, 90);
    peerB.addTrack("trk-b1", {
      start: [30, 11],
      end: [20, 11],
      width: 0.25,
      layer: "TopCopper",
      net: "NET_A",
    });
    peerB.removeTrack("trk-shared"); // Concurrent tombstone at lamport 4 > Peer A add at lamport 3

    // Also test Peer A rotating & moving R1 before sync, verify pad transform locally first
    const localA = peerA.getLayout();
    const r1PadsA = localA.pads.filter((p) => p.component === "R1");
    assert.deepEqual(r1PadsA[0]?.center, [10, 19]);
    assert.deepEqual(r1PadsA[1]?.center, [10, 21]);
    assert.equal(r1PadsA[0]?.rotation, 90);

    // Export ops from both peers
    const opsFromA = peerA.exportOpsSince(0);
    const opsFromB = peerB.exportOpsSince(0);

    // Merge in opposite orders (and even reversed delivery order on a third observer)
    const resA = peerA.mergeRemoteOps(opsFromB);
    const resB = peerB.mergeRemoteOps(opsFromA);

    assert.equal(resA.applied, 4);
    assert.equal(resA.ignored, 0);
    // On Peer B: R1 move from peer-alpha (lamport 1, peer-alpha) loses to peer-beta (lamport 1, peer-beta),
    // and trk-shared add (lamport 3) loses to Peer B's remove (lamport 4).
    assert.equal(resB.applied, 2);
    assert.equal(resB.ignored, 2);

    // Re-merging duplicates is a complete no-op
    const dupA = peerA.mergeRemoteOps(opsFromB);
    assert.deepEqual(dupA, { applied: 0, ignored: 4 });

    const layoutA = peerA.getLayout();
    const layoutB = peerB.getLayout();
    assert.deepEqual(layoutA, layoutB);

    // Verify LWW winner for R1 is peer-beta's (15, 25, 180) and pads transformed consistently
    const r1Comp = layoutA.netlist.components.find((c) => c.name === "R1");
    assert.deepEqual(r1Comp?.placement, {
      footprint: "R_0603",
      layer: "TopCopper",
      x: 15,
      y: 25,
      angle: 180,
    });
    const r1Pads = layoutA.pads.filter((p) => p.component === "R1");
    assert.deepEqual(r1Pads[0]?.center, [16, 25]);
    assert.deepEqual(r1Pads[1]?.center, [14, 25]);
    assert.equal(r1Pads[0]?.rotation, 180);

    // Verify R2 moved to (30, 12, 90) and its pads at (10,0), (12,0) relative to (11,0) rotated 90 deg -> (30,11), (30,13)
    const r2Pads = layoutA.pads.filter((p) => p.component === "R2");
    assert.deepEqual(r2Pads[0]?.center, [30, 11]);
    assert.deepEqual(r2Pads[1]?.center, [30, 13]);

    // Verify trk-shared tombstone suppressed trk-shared, while trk-a1, trk-b1, initial trace, via-a1, initial via remain
    assert.equal(layoutA.traces.length, 3);
    assert.equal(layoutA.vias.length, 2);

    // Third peer receiving all ops in shuffled/reversed order converges identically
    const peerC = new PcbCollabSession(base, "peer-gamma");
    const combinedReversed: PcbCollabOp[] = [...opsFromB, ...opsFromA].reverse();
    peerC.mergeRemoteOps(combinedReversed);
    assert.deepEqual(peerC.getLayout(), layoutA);
  });

  it("supports incremental exportOpsSince and via removal convergence", () => {
    const base = makeBaseLayout();
    const peerA = new PcbCollabSession(base, "peer-a");
    const peerB = new PcbCollabSession(base, "peer-b");

    peerA.addVia("v1", { center: [1, 2], drill: 0.3, annularRing: 0.2, net: "NET_A" });
    peerA.addVia("v2", { center: [3, 4], drill: 0.3, annularRing: 0.2, net: "NET_B" });

    const batch1 = peerA.exportOpsSince(0);
    assert.equal(batch1.length, 2);
    peerB.mergeRemoteOps(batch1);

    peerA.removeVia("v1");
    const batch2 = peerA.exportOpsSince(2);
    assert.equal(batch2.length, 1);
    assert.equal(batch2[0]?.type, "remove_via");

    peerB.mergeRemoteOps(batch2);
    assert.deepEqual(peerB.getLayout(), peerA.getLayout());
    assert.equal(peerA.getLayout().vias.length, 2); // initial via + v2
  });

  it("tracks, filters, and removes peer presence", () => {
    const session = new PcbCollabSession(makeBaseLayout(), "local");

    const p1: CollabPeerPresence = {
      peerId: "alice",
      displayName: "Alice",
      color: "#3b82f6",
      cursorMm: [12.5, 4.0],
      activeLayer: "TopCopper",
      selectedRefDes: "R1",
      updatedAtMs: 10_000,
    };
    const p2: CollabPeerPresence = {
      peerId: "bob",
      displayName: "Bob",
      color: "#ef4444",
      cursorMm: [25.0, 18.0],
      activeLayer: "BottomCopper",
      updatedAtMs: 5_000,
    };

    session.updatePeerPresence(p1);
    session.updatePeerPresence(p2);

    // Stale presence update with older timestamp should not overwrite newer presence
    session.updatePeerPresence({
      ...p1,
      cursorMm: [0, 0],
      updatedAtMs: 9_000,
    });

    const allPeers = session.getActivePeers();
    assert.equal(allPeers.length, 2);
    assert.deepEqual(allPeers[0]?.cursorMm, [12.5, 4.0]);

    // Filter out peers older than 3000ms at nowMs=11000 (bob at 5000 is stale)
    const freshPeers = session.getActivePeers(3_000, 11_000);
    assert.equal(freshPeers.length, 1);
    assert.equal(freshPeers[0]?.peerId, "alice");

    // Removing a peer
    assert.equal(session.removePeer("bob"), true);
    assert.equal(session.removePeer("bob"), false);
    assert.equal(session.getActivePeers().length, 1);
  });

  it("converges pinned comments, threaded replies, and resolution state even out-of-order", () => {
    const base = makeBaseLayout();
    const peerA = new PcbCollabSession(base, "alice");
    const peerB = new PcbCollabSession(base, "bob");

    const c1 = peerA.addComment({
      id: "cmt-1",
      author: "Alice",
      xMm: 10.5,
      yMm: 2.0,
      layer: "TopCopper",
      refDes: "R2",
      text: "Check clearance to board edge",
      timestampMs: 1000,
    });
    assert.equal(c1.resolved, false);

    // Peer B adds a different comment concurrently
    peerB.addComment({
      id: "cmt-2",
      author: "Bob",
      xMm: 0,
      yMm: 0,
      layer: "BottomCopper",
      text: "Add decoupling cap nearby",
      timestampMs: 1100,
    });

    // Sync cmt-1 to Bob, then both peers reply and resolve concurrently
    peerB.mergeRemoteOps(peerA.exportOpsSince(0));
    peerA.mergeRemoteOps(peerB.exportOpsSince(0));

    peerA.replyComment({
      id: "rpl-a",
      commentId: "cmt-1",
      author: "Alice",
      text: "Moved 2mm inward",
      timestampMs: 1200,
    });
    peerB.replyComment("cmt-1", "Looks good now!", "Bob");
    peerB.resolveComment("cmt-1", true);

    const opsA = peerA.exportOpsSince(0);
    const opsB = peerB.exportOpsSince(0);

    peerA.mergeRemoteOps(opsB);
    peerB.mergeRemoteOps(opsA);

    assert.deepEqual(peerA.getComments(), peerB.getComments());
    const comments = peerA.getComments();
    assert.equal(comments.length, 2);
    const convergedC1 = comments.find((c) => c.id === "cmt-1");
    assert.ok(convergedC1);
    assert.equal(convergedC1.resolved, true);
    assert.equal(convergedC1.replies.length, 2);

    // Out-of-order peer receives reply & resolve BEFORE add_comment
    const peerLate = new PcbCollabSession(base, "carol");
    const allOpsReversed = [...opsA, ...opsB].reverse();
    peerLate.mergeRemoteOps(allOpsReversed);
    assert.deepEqual(peerLate.getComments(), comments);
  });

  it("supports Time Machine snapshots, diffSnapshots, and CRDT-safe rollbackToSnapshot", () => {
    const base = makeBaseLayout();
    const peerA = new PcbCollabSession(base, "alice");
    const peerB = new PcbCollabSession(base, "bob");

    const snap1 = peerA.createSnapshot("Initial placement");

    // Mutate layout & comments
    peerA.moveComponent("R1", 5, 10, 90);
    peerA.addTrack("trk-1", { start: [5, 9], end: [10, 0], width: 0.25, layer: "TopCopper", net: "NET_A" });
    peerA.addVia("via-1", { center: [8, 8], drill: 0.3, annularRing: 0.2, net: "NET_A" });
    const cmt = peerA.addComment({
      id: "cmt-tm",
      xMm: 5,
      yMm: 10,
      layer: "TopCopper",
      refDes: "R1",
      text: "Verify rotated pads",
    });

    const snap2 = peerA.createSnapshot("After routing & review");

    // Further edits after snap2
    peerA.removeTrack("trk-1");
    peerA.resolveComment(cmt.id, true);
    const snap3 = peerA.createSnapshot("Post-review cleanup");

    assert.equal(peerA.listSnapshots().length, 3);

    // Diff snap1 -> snap2
    const diff12 = peerA.diffSnapshots(snap1.id, snap2.id);
    assert.equal(diff12.fromId, snap1.id);
    assert.equal(diff12.toId, snap2.id);
    assert.deepEqual(diff12.movedComponents, [{ refDes: "R1", from: [0, 0, 0], to: [5, 10, 90] }]);
    assert.equal(diff12.addedTraces, 1);
    assert.equal(diff12.removedTraces, 0);
    assert.equal(diff12.addedVias, 1);
    assert.equal(diff12.removedVias, 0);
    assert.equal(diff12.addedComments, 1);

    // Diff snap2 -> snap3
    const diff23 = peerA.diffSnapshots(snap2.id, snap3.id);
    assert.equal(diff23.movedComponents.length, 0);
    assert.equal(diff23.addedTraces, 0);
    assert.equal(diff23.removedTraces, 1);

    // Rollback to snap1: layout matches snap1 bit-for-bit
    const rolledBack1 = peerA.rollbackToSnapshot(snap1.id);
    assert.deepEqual(peerA.getLayout(), snap1.layout);
    assert.deepEqual(rolledBack1.layout, snap1.layout);

    // Rollback to snap2: restores R1, trk-1, via-1, and unresolves cmt-tm
    const rolledBack2 = peerA.rollbackToSnapshot(snap2.id);
    assert.deepEqual(peerA.getLayout(), snap2.layout);
    assert.deepEqual(rolledBack2.layout, snap2.layout);
    const restoredCmt = peerA.getComments().find((c) => c.id === cmt.id);
    assert.equal(restoredCmt?.resolved, false);

    // Propagating all ops including rollbacks to Peer B converges bit-for-bit
    peerB.mergeRemoteOps(peerA.exportOpsSince(0));
    assert.deepEqual(peerB.getLayout(), peerA.getLayout());
    assert.deepEqual(peerB.getComments(), peerA.getComments());
  });
});
