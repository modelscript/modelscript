// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arenaToEpanetNetwork,
  createEpanetDiagramBackend,
  designNetworkPipes,
  EpanetLinkProperty,
  EpanetNodeProperty,
  EpanetProject,
  parseInpToArena,
  solveExtendedPeriod,
  solveHydraulics,
  solveNetworkWaterHammerMoc,
} from "../src/index.js";

describe("EPANET 2.3, Darwin Designer, Surge Devices & Bidirectional Diagram Suite", () => {
  it("models EPANET 2.3 FAVAD pipe [LEAKAGE] and tank overflow", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[TANKS]
T1 50.0 9.5 1.0 10.0 5.0 0.0 * YES
[JUNCTIONS]
J1 20.0 10.0
[PIPES]
P1 R1 J1 500 250 130 0 OPEN
P2 J1 T1 300 200 130 0 OPEN
[LEAKAGE]
P1 0.5 0.5
[TIMES]
DURATION 3:00
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    assert.strictEqual(net.tanks[0]?.overflow, true);
    assert.strictEqual(net.leakage?.length, 1);

    const hyd = solveHydraulics(net);
    assert.strictEqual(hyd.converged, true);
    assert((hyd.linkFlows.get("P1") ?? 0) > 10.0);

    const eps = solveExtendedPeriod(net);
    assert.strictEqual(eps.steps.length, 3);
  });

  it("supports C-style EpanetProject toolkit API (epanet-js compatibility)", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
`;
    const proj = EpanetProject.openFromInp(deck);
    const jIdx = proj.getNodeIndex("J1");
    const pIdx = proj.getLinkIndex("P1");

    proj.initH(3600, 7200);
    proj.runH();
    assert(Math.abs(proj.getLinkValue(pIdx, EpanetLinkProperty.Flow) - 10.0) < 0.1);

    proj.setNodeValue(jIdx, EpanetNodeProperty.BaseDemand, 25.0);
    proj.nextH();
    proj.runH();
    assert(Math.abs(proj.getLinkValue(pIdx, EpanetLinkProperty.Flow) - 25.0) < 0.1);
    assert(proj.getNodeValue(jIdx, EpanetNodeProperty.Pressure) > 50.0);
    proj.close();
  });

  it("optimizes pipe diameters via Darwin Designer GA (designNetworkPipes)", () => {
    const deck = `[RESERVOIRS]
R1 90.0
[JUNCTIONS]
J1 20.0 20.0
J2 20.0 20.0
[PIPES]
P1 R1 J1 500 500 130 0 OPEN
P2 J1 J2 500 500 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const res = designNetworkPipes(net, {
      minPressureM: 20.0,
      maxVelocityMps: 3.0,
      populationSize: 12,
      generations: 15,
    });
    assert.strictEqual(res.feasible, true);
    assert(res.optimizedCost < res.baselineCost);
  });

  it("supports SURGE_TANK and RUPTURE_DISK in multi-pipe network MOC", () => {
    const deck = `[RESERVOIRS]
R1 80.0
[JUNCTIONS]
J1 10.0 10.0
J2 10.0 15.0
[PIPES]
P1 R1 J1 300 250 130 0 OPEN
P2 J1 J2 300 200 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const res = solveNetworkWaterHammerMoc(net, {
      simulationDurationSeconds: 1.0,
      closureDurationSeconds: 0.05,
      targetLinkId: "P2",
      surgeProtection: {
        J1: { type: "SURGE_TANK", areaM2: 4.0 },
        J2: { type: "RUPTURE_DISK", burstPressureHeadM: 95.0 },
      },
    });
    assert(res.peakSystemHeadM > 0 && res.timeSeconds.length > 5);
  });

  it("performs bidirectional diagram palette add, connect, move, property update, and delete", () => {
    const base = `[RESERVOIRS]
R1 100.0

[JUNCTIONS]
J1 20.0 10.0

[PIPES]
P1 R1 J1 400 250 130 0 OPEN

[COORDINATES]
R1 0.00 0.00
J1 400.00 0.00
`;
    const backend = createEpanetDiagramBackend();
    assert(backend.getPalette().some((c) => c.id === "epanet.PRV"));

    let src = backend.applyEdit(base, { type: "add", componentId: "epanet.Junction", id: "J2", x: 800, y: 50 });
    src = backend.applyEdit(src, { type: "connect", componentId: "epanet.Pipe", id: "P2", node1: "J1", node2: "J2" });
    src = backend.applyEdit(src, { type: "move", nodeId: "J2", x: 850, y: 120 });
    src = backend.applyEdit(src, {
      type: "updateProperty",
      section: "JUNCTIONS",
      rowIndex: 1,
      column: "demand",
      value: "18.5",
    });

    const data = backend.getData(src);
    assert.strictEqual(data.nodes.length, 3);
    assert.strictEqual(data.edges.length, 2);
    const j2 = data.nodes.find((n) => n.id === "J2")!;
    assert.strictEqual((j2.data as { x: number }).x, 850);
    assert.strictEqual(typeof j2.x, "number");
    assert.strictEqual((j2.data as { demand: number }).demand, 18.5);

    const afterDelete = backend.applyEdit(src, { type: "delete", id: "J2" });
    const dataAfter = backend.getData(afterDelete);
    assert.strictEqual(dataAfter.nodes.length, 2);
    assert.strictEqual(dataAfter.edges.length, 1);
  });
});
