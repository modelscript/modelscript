// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildElectricUnsTopic,
  compileElectricScada,
  ElectricTagEngine,
  exportIgnitionUdtJson,
  exportOpcUaNodeSet2Xml,
  exportSparkplugBBirthPayload,
  StoreAndForwardBuffer,
  type ElectricTagDef,
  type ElectricTopologyModel,
} from "../src/index.js";

function makeSampleTag(tagId: string, deadbandAbs = 0.05): ElectricTagDef {
  const address = {
    balancingAuthority: "ERCOT",
    substation: "SubWest_138",
    voltageKv: 138,
    bay: "Bay1",
    ied: "IED_Bay1",
    lnClass: "MMXU",
    doName: "PhV",
  };
  return {
    tagId,
    topic: buildElectricUnsTopic(address),
    address,
    dataType: "REAL",
    unit: "pu",
    minValue: 0.9,
    maxValue: 1.1,
    deadbandAbs,
    controllable: false,
  };
}

describe("Persistent Electric UNS, Store-and-Forward & Sidecar Exporters", () => {
  it("builds ISA-95 UNS topics and enforces VQT deadbanding + forcing + comm failure", () => {
    const engine = new ElectricTagEngine();
    const tag = makeSampleTag("SubWest.Bus1.VM", 0.05);
    engine.registerTag(tag);

    assert.equal(tag.topic, "modelscript/ba/ERCOT/substation/SubWest_138/voltage/138kV/bay/Bay1/ied/IED_Bay1/MMXU/PhV");

    const events: number[] = [];
    engine.subscribeTag(tag.tagId, (_id, vqt) => {
      events.push(Number(vqt.value));
    });

    assert.equal(engine.updateTag(tag.tagId, 1.0, { timestampMs: 1000 }), true);
    // Within deadband (< 0.05) -> suppressed
    assert.equal(engine.updateTag(tag.tagId, 1.02, { timestampMs: 1100 }), false);
    // Exceeds deadband (>= 0.05) -> published
    assert.equal(engine.updateTag(tag.tagId, 1.06, { timestampMs: 1200 }), true);
    assert.deepEqual(events, [1.0, 1.06]);

    // Tag forcing
    engine.forceTag(tag.tagId, 0.99, "op_alice");
    assert.equal(engine.readTag(tag.tagId)?.quality, "FORCED");
    assert.equal(engine.readTag(tag.tagId)?.value, 0.99);
    engine.releaseForce(tag.tagId);
    assert.equal(engine.readTag(tag.tagId)?.quality, "GOOD");
    assert.equal(engine.readTag(tag.tagId)?.value, 1.06);

    // Comm failure watchdog
    const affected = engine.markIedCommFailure("IED_Bay1", 2000);
    assert.equal(affected, 1);
    assert.equal(engine.readTag(tag.tagId)?.quality, "BAD_COMM_FAILURE");
  });

  it("buffers telemetry offline with WAL persistence and replays in chronological order", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-saf-"));
    const walPath = path.join(tmpDir, "edge.wal.jsonl");

    try {
      const saf1 = new StoreAndForwardBuffer({ maxFrames: 100, walFilePath: walPath });
      saf1.setOnline(false);
      saf1.enqueue("TAG_A", { value: 10, quality: "GOOD", timestampMs: 3000 });
      saf1.enqueue("TAG_A", { value: 12, quality: "GOOD", timestampMs: 1000 });
      saf1.enqueue("TAG_A", { value: 11, quality: "GOOD", timestampMs: 2000 });
      assert.equal(saf1.pendingCount(), 3);

      // Simulate restart recovering from WAL
      const saf2 = new StoreAndForwardBuffer({ maxFrames: 100, walFilePath: walPath });
      assert.equal(saf2.pendingCount(), 3);
      saf2.setOnline(true);

      const replayed: number[] = [];
      const count = await saf2.flushTo({
        async publishBatch(frames) {
          for (const f of frames) replayed.push(Number(f.vqt.value));
        },
      });

      assert.equal(count, 3);
      assert.deepEqual(replayed, [12, 11, 10]);
      assert.equal(saf2.pendingCount(), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exports valid OPC UA NodeSet2 XML, Ignition UDT JSON, and Sparkplug B DBIRTH", () => {
    const tags = [
      makeSampleTag("Sub1.Bus1.VM"),
      { ...makeSampleTag("Sub1.CB1.POS"), dataType: "BOOL" as const, controllable: true },
    ];
    const xml = exportOpcUaNodeSet2Xml(tags);
    assert.ok(xml.includes("<UANodeSet"));
    assert.ok(xml.includes("Sub1.Bus1.VM"));
    assert.ok(xml.includes('AccessLevel="3"'));

    const udt = exportIgnitionUdtJson(tags, "ElectricRoot");
    assert.equal(udt.name, "ElectricRoot");
    assert.equal(udt.tags.length, 1);

    const birth = exportSparkplugBBirthPayload("ERCOT", "Sub1", "GW1", tags, 12345);
    assert.equal(birth.topic, "spBv1.0/ERCOT/DBIRTH/Sub1/GW1");
    assert.equal(birth.metrics.length, 2);
  });
});

describe("Feature 1: Zero-Touch Electric Auto-SCADA Compiler", () => {
  it("compiles IEC 61850 SCL + DNP3 + grid topology into UNS, ISA-101 SLD SVG, and DAE bindings", () => {
    const sclXml = `<?xml version="1.0" encoding="UTF-8"?>
<SCL xmlns="http://www.iec.ch/61850/2003/SCL">
  <Header id="SubAlpha_SCD" version="1.0" />
  <Substation name="SubAlpha">
    <VoltageLevel name="VL_138" nomFreq="60">
      <Voltage unit="V" multiplier="k">138</Voltage>
      <Bay name="Bay_Line1">
        <ConnectivityNode name="Bus1" pathName="SubAlpha/VL_138/Bay_Line1/Bus1" />
        <ConductingEquipment name="CB_101" type="CBR">
          <Terminal connectivityNode="SubAlpha/VL_138/Bay_Line1/Bus1" />
          <Terminal connectivityNode="SubAlpha/VL_138/Bay_Line1/Line1" />
        </ConductingEquipment>
      </Bay>
    </VoltageLevel>
  </Substation>
  <IED name="IED_PROT_1">
    <AccessPoint name="AP1">
      <Server>
        <LDevice inst="LD0">
          <LN0 lnClass="LLN0" inst="" lnType="LLN0_T">
            <DataSet name="DS_GOOSE">
              <FCDA ldInst="LD0" lnClass="XCBR" lnInst="1" doName="Pos" daName="stVal" fc="ST" />
            </DataSet>
            <GSEControl name="GCB_TRIP" appID="0001" datSet="DS_GOOSE" confRev="1" minTime="2" maxTime="4" />
          </LN0>
        </LDevice>
      </Server>
    </AccessPoint>
  </IED>
</SCL>`;

    const dnp3Json = JSON.stringify({
      id: "RTU_ALPHA",
      deviceName: "SubAlpha_RTU",
      outstationAddress: 10,
      masterAddress: 1,
      binaryInputs: [{ index: 0, name: "CB_101", eventClass: 1 }],
      binaryOutputs: [{ index: 0, name: "CB_101", controlType: "SBO" }],
      analogInputs: [{ index: 0, name: "Bus1_kV", unit: "kV", deadband: 0.1 }],
      analogOutputs: [{ index: 0, name: "BESS_P_Ref", unit: "MW", minVal: -20, maxVal: 20 }],
    });

    const gridModel: ElectricTopologyModel = {
      modelId: "SubAlpha_Grid",
      substationName: "SubAlpha",
      baseMva: 100,
      frequencyHz: 60,
      buses: [
        {
          busId: "Bus1",
          name: "Main Bus 138kV",
          baseKv: 138,
          vmPu: 1.01,
          vaDeg: 0,
          minVmPu: 0.95,
          maxVmPu: 1.05,
          pLoadMw: 0,
          qLoadMvar: 0,
          isSlack: true,
        },
        {
          busId: "Bus2",
          name: "Feeder Bus 138kV",
          baseKv: 138,
          vmPu: 0.99,
          vaDeg: -2.1,
          minVmPu: 0.95,
          maxVmPu: 1.05,
          pLoadMw: 25,
          qLoadMvar: 5,
        },
      ],
      branches: [
        {
          branchId: "Line1",
          name: "Line 1-2",
          fromBusId: "Bus1",
          toBusId: "Bus2",
          kind: "LINE",
          rPu: 0.01,
          xPu: 0.05,
          rateMva: 80,
          pFlowMw: 25,
          qFlowMvar: 5,
          inService: true,
        },
      ],
      breakers: [
        {
          deviceId: "CB_101",
          name: "CB_101",
          kind: "CBR",
          fromBusId: "Bus1",
          toBusId: "Bus2",
          bay: "Bay_Line1",
          closed: true,
          loadBreakCapable: true,
        },
      ],
      generators: [
        {
          genId: "BESS_1",
          name: "BESS 1",
          busId: "Bus2",
          kind: "BESS",
          pMw: 5,
          qMvar: 0,
          pMinMw: -20,
          pMaxMw: 20,
          qMinMvar: -10,
          qMaxMvar: 10,
          inService: true,
        },
      ],
    };

    const compiled = compileElectricScada({
      balancingAuthority: "ERCOT",
      substationName: "SubAlpha",
      sclXml,
      dnp3Source: dnp3Json,
      gridModel,
    });

    assert.ok(compiled.tags.length >= 6);
    assert.equal(compiled.daeBindings.length, compiled.tags.length);
    const cbTag = compiled.tags.find((t) => t.tagId.includes("CB_101"));
    assert.ok(cbTag);
    assert.equal(cbTag.dnp3PointIndex, 0);
    assert.equal(cbTag.dnp3PointType, "BO");
    assert.equal(compiled.sld.theme, "isa101-grayscale");
    assert.ok(compiled.sld.svg.includes("ISA-101 SLD: SubAlpha"));
    assert.ok(compiled.sidecarExports.opcUaNodeSet2Xml.includes("<UANodeSet"));
    assert.ok(compiled.sidecarExports.sparkplugBBirth.metrics.length === compiled.tags.length);
  });
});
