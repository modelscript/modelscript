// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert";
import test from "node:test";
import { getOpticalTopology, lintOpticalTopology, opticalLanguage, parseOpenRoadmTopology } from "../src/index.js";

const SAMPLE_OPENROADM_NETWORK = {
  "network-name": "US-NorthEast-ROADM-Ring",
  nodes: [
    {
      "node-id": "ROADM-NYC",
      name: "New York Hub",
      "node-type": "rdm",
      degrees: [
        { "degree-number": 1, "max-wavelengths": 96 },
        { "degree-number": 2, "max-wavelengths": 96 },
      ],
      srgs: [{ "srg-number": 1, "max-add-drop": 96, colorless: true, directionless: true, contentionless: true }],
      latitude: 40.7128,
      longitude: -74.006,
    },
    {
      "node-id": "ROADM-BOS",
      name: "Boston Hub",
      "node-type": "rdm",
      degrees: [
        { "degree-number": 1, "max-wavelengths": 96 },
        { "degree-number": 2, "max-wavelengths": 96 },
      ],
      srgs: [{ "srg-number": 1, "max-add-drop": 96, colorless: true, directionless: true, contentionless: false }],
      latitude: 42.3601,
      longitude: -71.0589,
    },
    {
      "node-id": "ILA-HARTFORD",
      name: "Hartford In-Line Amplifier",
      "node-type": "ila",
      degrees: [{ "degree-number": 1, "max-wavelengths": 96 }],
      latitude: 41.7658,
      longitude: -72.6734,
    },
  ],
  links: [
    {
      "link-id": "SPAN-NYC-HARTFORD",
      "source-node": "ROADM-NYC",
      "dest-node": "ILA-HARTFORD",
      "length-km": 180.0,
      "fiber-type": "SSMF",
      "loss-coef": 0.21,
      dispersion: 16.7,
      pmd: 0.04,
      gamma: 1.3,
      amplifiers: [
        { id: "EDFA-NYC-BOOSTER", type: "edfa", "gain-db": 15.0, "noise-figure-db": 5.0, "max-power-dbm": 21.0 },
      ],
      srlg: ["SRLG-I95-CORRIDOR"],
    },
    {
      "link-id": "SPAN-HARTFORD-BOS",
      "source-node": "ILA-HARTFORD",
      "dest-node": "ROADM-BOS",
      "length-km": 160.0,
      "fiber-type": "SSMF",
      "loss-coef": 0.2,
      dispersion: 16.7,
      pmd: 0.04,
      gamma: 1.3,
      amplifiers: [
        { id: "EDFA-HARTFORD-PRE", type: "edfa", "gain-db": 18.0, "noise-figure-db": 5.2, "max-power-dbm": 21.0 },
      ],
      srlg: ["SRLG-MASS-PIKE"],
    },
  ],
  channels: [
    {
      "service-name": "SERVICE-100G-NYC-BOS",
      "source-node": "ROADM-NYC",
      "dest-node": "ROADM-BOS",
      "frequency-thz": 193.1,
      "baud-rate": 64,
      modulation: "PM-16QAM",
      "launch-power-dbm": 1.0,
      "required-osnr-db": 16.5,
      path: ["SPAN-NYC-HARTFORD", "SPAN-HARTFORD-BOS"],
    },
  ],
};

test("OpenROADM MSA & GNPy network parser and indexer", async (t) => {
  await t.test("parses multi-degree ROADM topology and spans", () => {
    const topo = parseOpenRoadmTopology(SAMPLE_OPENROADM_NETWORK);
    assert.equal(topo.name, "US-NorthEast-ROADM-Ring");
    assert.equal(topo.nodes.size, 3);
    assert.equal(topo.spans.size, 2);
    assert.equal(topo.channels.size, 1);

    const nycNode = topo.getNode("ROADM-NYC");
    assert.ok(nycNode);
    assert.equal(nycNode.nodeType, "rdm");
    assert.equal(nycNode.degrees.length, 2);
    assert.equal(nycNode.srgs[0].isContentionless, true);

    const span1 = topo.getSpan("SPAN-NYC-HARTFORD");
    assert.ok(span1);
    assert.equal(span1.lengthKm, 180.0);
    assert.equal(span1.attenuationDbPerKm, 0.21);
    assert.deepEqual(span1.srlgIds, ["SRLG-I95-CORRIDOR"]);

    const ch = topo.channels.get("SERVICE-100G-NYC-BOS");
    assert.ok(ch);
    assert.equal(ch.modulation, "PM-16QAM");
    assert.equal(ch.pathSpanIds.length, 2);
  });

  await t.test("indexes OpenROADM topologies in UnifiedWorkspace", () => {
    const ws = new UnifiedWorkspace(opticalLanguage);
    const uri = "file:///workspace/northeast_roadm.json";

    ws.setDocument(uri, JSON.stringify(SAMPLE_OPENROADM_NETWORK));
    assert.equal(ws.fileCount, 1);

    const topo = getOpticalTopology(ws, uri);
    assert.ok(topo);
    assert.equal(topo.name, "US-NorthEast-ROADM-Ring");

    const found = ws.findSymbolsByName("New York Hub");
    assert.ok(found.length > 0, "Should index node name as symbol");
  });

  await t.test("parses TIP GNPy JSON topology with elements and connections", () => {
    const gnpyJson = {
      network_name: "EDFA Example Network - P2P",
      elements: [
        {
          uid: "Site_A",
          type: "Transceiver",
          metadata: { location: { city: "Site A", latitude: 10.5, longitude: -20.25 } },
        },
        {
          uid: "Span1",
          type: "Fiber",
          type_variety: "SSMF",
          params: {
            length: 80,
            loss_coef: 0.2,
            length_units: "km",
            pmd_coef: 3.0e-15,
          },
        },
        {
          uid: "Edfa1",
          type: "Edfa",
          type_variety: "std_low_gain",
          operational: { gain_target: 17, tilt_target: 0.5, out_voa: 0 },
        },
        {
          uid: "Roadm1",
          type: "Roadm",
          metadata: { location: { city: "Midway Hub", latitude: 11.0, longitude: -19.0 } },
        },
        {
          uid: "Span2",
          type: "Fiber",
          type_variety: "NZDSF",
          params: {
            length: 50000,
            loss_coef: 0.22,
            length_units: "m",
          },
        },
        {
          uid: "Site_B",
          type: "Transceiver",
          metadata: { location: { city: "Site B" } },
        },
      ],
      connections: [
        { from_node: "Site_A", to_node: "Span1" },
        { from_node: "Span1", to_node: "Edfa1" },
        { from_node: "Edfa1", to_node: "Roadm1" },
        { from_node: "Roadm1", to_node: "Span2" },
        { from_node: "Span2", to_node: "Site_B" },
      ],
    };

    const topo = parseOpenRoadmTopology(gnpyJson);
    assert.equal(topo.name, "EDFA Example Network - P2P");
    assert.equal(topo.nodes.size, 4);
    assert.equal(topo.spans.size, 2);

    const siteA = topo.getNode("Site_A");
    assert.ok(siteA);
    assert.equal(siteA.nodeType, "terminal");
    assert.equal(siteA.name, "Site A");
    assert.equal(siteA.latitude, 10.5);
    assert.equal(siteA.longitude, -20.25);

    const edfa1 = topo.getNode("Edfa1");
    assert.ok(edfa1);
    assert.equal(edfa1.nodeType, "ila");

    const roadm1 = topo.getNode("Roadm1");
    assert.ok(roadm1);
    assert.equal(roadm1.nodeType, "rdm");

    const span1 = topo.getSpan("Span1");
    assert.ok(span1);
    assert.equal(span1.fromNodeId, "Site_A");
    assert.equal(span1.toNodeId, "Edfa1");
    assert.equal(span1.lengthKm, 80);
    assert.equal(span1.fiberType, "SSMF");
    assert.equal(span1.attenuationDbPerKm, 0.2);
    assert.ok(span1.pmdPsPerSqrtKm > 0.05 && span1.pmdPsPerSqrtKm < 0.2);
    assert.equal(span1.amplifiers.length, 1);
    assert.equal(span1.amplifiers[0]?.id, "Edfa1");
    assert.equal(span1.amplifiers[0]?.gainDb, 17);
    assert.equal(span1.amplifiers[0]?.tiltDb, 0.5);

    const span2 = topo.getSpan("Span2");
    assert.ok(span2);
    assert.equal(span2.lengthKm, 50);
    assert.equal(span2.fiberType, "NZDSF");
    assert.equal(span2.fromNodeId, "Roadm1");
    assert.equal(span2.toNodeId, "Site_B");

    const diags = lintOpticalTopology(topo);
    assert.equal(diags.filter((d) => d.severity === "error").length, 0);

    // Also verify UnifiedWorkspace indexes GNPy JSON
    const ws = new UnifiedWorkspace(opticalLanguage);
    const uri = "file:///workspace/gnpy_p2p.json";
    ws.setDocument(uri, JSON.stringify(gnpyJson));
    const indexed = getOpticalTopology(ws, uri);
    assert.ok(indexed);
    assert.equal(indexed.nodes.size, 4);
    assert.equal(indexed.spans.size, 2);
  });
});
