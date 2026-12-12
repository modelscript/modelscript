// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CountType,
  DemandModel,
  FlowUnits,
  LinkProperty,
  LinkType,
  NodeProperty,
  NodeType,
  Option,
  Project,
  PumpType,
  QualType,
  TimeParameter,
  Workspace,
} from "../src/index.js";

describe("Complete epanet-js 1-Based API Surface Parity", () => {
  it("builds, mutates, solves, and exports a full network programmatically via Project.init()", async () => {
    const ws = new Workspace();
    await ws.loadModule();
    const model = new Project(ws);

    model.init("out.rpt", "out.bin", FlowUnits.LPS, "H-W");
    model.setTitle("Programmatic Demo", "Sub-line");
    assert.strictEqual(model.getFlowUnits(), FlowUnits.LPS);
    assert.strictEqual(model.getVersion(), 20305);
    assert(model.getTitle().line1.includes("Programmatic Demo"));

    const rIdx = model.addNode("R1", NodeType.Reservoir);
    const j1Idx = model.addNode("J1", NodeType.Junction);
    const j2Idx = model.addNode("J2", NodeType.Junction);
    const tIdx = model.addNode("T1", NodeType.Tank);

    model.setNodeValue(rIdx, NodeProperty.Head, 100.0);
    model.setJunctionData(j1Idx, 20.0, 10.0);
    model.setJunctionData(j2Idx, 25.0, 15.0);
    model.setTankData(tIdx, 50.0, 5.0, 1.0, 10.0, 12.0, 0.0);

    model.setCoord(j1Idx, 400, 100);
    assert.deepStrictEqual(model.getCoord(j1Idx), { x: 400, y: 100 });

    const patIdx = model.addPattern("PAT1");
    model.setPattern(patIdx, [0.8, 1.2, 1.0, 0.9]);
    assert.strictEqual(model.getPatternLength(patIdx), 4);
    assert.strictEqual(model.getPatternValue(patIdx, 2), 1.2);
    model.setPatternValue(patIdx, 2, 1.3);
    assert.strictEqual(model.getPatternValue(patIdx, 2), 1.3);

    const cIdx = model.addCurve("C1");
    model.setCurve(cIdx, [0, 20, 40], [60, 50, 30]);
    assert.strictEqual(model.getCurveLength(cIdx), 3);
    assert.strictEqual(model.getCurveValue(cIdx, 2).y, 50);

    const puIdx = model.addLink("PU1", LinkType.Pump, "R1", "J1");
    const p2Idx = model.addLink("P2", LinkType.Pipe, "J1", "J2");
    const p3Idx = model.addLink("P3", LinkType.Pipe, "J2", "T1");
    model.setPipeData(p2Idx, 400, 200, 130, 0);
    model.setPipeData(p3Idx, 300, 200, 130, 0);

    assert.strictEqual(model.getNodeType(j1Idx), NodeType.Junction);
    assert.strictEqual(model.getLinkType(p2Idx), LinkType.Pipe);
    assert.strictEqual(model.getPumpType(puIdx), PumpType.NoCurve);

    model.setDemandModel(DemandModel.PDD, 0, 20, 0.5);
    assert.strictEqual(model.getDemandModel().type, DemandModel.PDD);
    model.setTimeParam(TimeParameter.Duration, 4 * 3600);
    assert.strictEqual(model.getTimeParam(TimeParameter.Duration), 4 * 3600);
    model.setOption(Option.DemandMult, 1.1);
    assert.strictEqual(model.getOption(Option.DemandMult), 1.1);
    model.setQualType(QualType.Chem, "Chlorine", "mg/L");
    assert.strictEqual(model.getQualType().qualType, QualType.Chem);

    model.setTag("NODE", j1Idx, "ZONE_A");
    assert.strictEqual(model.getTag("NODE", j1Idx), "ZONE_A");
    model.setComment("LINK", p2Idx, "Main trunk");
    assert.strictEqual(model.getComment("LINK", p2Idx), "Main trunk");

    const ctrlIdx = model.addControl(puIdx, "CLOSED", tIdx, 8.0);
    assert.strictEqual(model.getCount(CountType.ControlCount), 1);
    model.deleteControl(ctrlIdx);
    assert.strictEqual(model.getCount(CountType.ControlCount), 0);

    model.solveH();
    model.solveQ();
    assert(model.getNodeValue(j1Idx, NodeProperty.Pressure) > 20.0);
    assert(model.getLinkValue(p2Idx, LinkProperty.Flow) > 0);
    assert(model.getStatistic().iterations >= 1);

    model.saveInpFile("saved.inp");
    assert(String(ws.readFile("saved.inp")).includes("[JUNCTIONS]"));

    // Delete link cleanly
    model.deleteLink(puIdx);
    assert.strictEqual(model.getCount(CountType.LinkCount), 2);
    model.close();
  });
});
