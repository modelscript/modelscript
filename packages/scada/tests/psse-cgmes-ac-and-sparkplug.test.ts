// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import {
  compileElectricScada,
  ElectricSafetyShield,
  ElectricTagEngine,
  LiveSparkplugMqttTransport,
  type SupervisoryCommand,
} from "../src/index.js";

const SAMPLE_PSSE_3BUS_RAW = `0, 100.0, 34, 0, 1, 60.0
IEEE 3-BUS TEST CASE
SUBSTATION ALPHA
 1, 'SLACK_138   ', 138.0, 3, 1, 1, 1, 1.0100,  0.0000, 1.05, 0.95, 1.05, 0.95
 2, 'NORTH_138   ', 138.0, 2, 1, 1, 1, 1.0000, -1.0000, 1.05, 0.95, 1.05, 0.95
 3, 'SOUTH_138   ', 138.0, 1, 1, 1, 1, 0.9900, -1.5000, 1.05, 0.95, 1.05, 0.95
0 / END OF BUS DATA, BEGIN LOAD DATA
 2, '1 ', 1, 1, 1,  30.0,   5.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
 3, '1 ', 1, 1, 1,  25.0,   4.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
 1, '1 ',  40.0,  5.0,  50.0, -50.0, 1.01, 0, 100.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1, 100.0, 150.0,   0.0
 2, '1 ',  15.0,  2.0,  30.0, -30.0, 1.00, 0, 100.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1, 100.0,  40.0, -10.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
 1, 2, '1 ', 0.0100, 0.0500, 0.0000,  90.0,  90.0,  90.0, 0, 0, 0, 0, 1, 1, 1.0
 2, 3, '1 ', 0.0100, 0.0500, 0.0000,  90.0,  90.0,  90.0, 0, 0, 0, 0, 1, 1, 1.0
 1, 3, '1 ', 0.0100, 0.0500, 0.0000,  90.0,  90.0,  90.0, 0, 0, 0, 0, 1, 1, 1.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA
Q`;

const SAMPLE_CGMES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#">
  <cim:BaseVoltage rdf:ID="BV_138">
    <cim:BaseVoltage.nominalVoltage>138</cim:BaseVoltage.nominalVoltage>
  </cim:BaseVoltage>
  <cim:Substation rdf:ID="Sub_CGMES">
    <cim:IdentifiedObject.name>SubCGMES</cim:IdentifiedObject.name>
  </cim:Substation>
  <cim:TopologicalNode rdf:ID="TN1">
    <cim:IdentifiedObject.name>CGMES_Bus1</cim:IdentifiedObject.name>
    <cim:TopologicalNode.BaseVoltage rdf:resource="#BV_138" />
  </cim:TopologicalNode>
  <cim:TopologicalNode rdf:ID="TN2">
    <cim:IdentifiedObject.name>CGMES_Bus2</cim:IdentifiedObject.name>
    <cim:TopologicalNode.BaseVoltage rdf:resource="#BV_138" />
  </cim:TopologicalNode>
  <cim:ACLineSegment rdf:ID="ACL1">
    <cim:IdentifiedObject.name>CGMES_Line_1_2</cim:IdentifiedObject.name>
    <cim:ConductingEquipment.BaseVoltage rdf:resource="#BV_138" />
    <cim:ACLineSegment.r>0.5</cim:ACLineSegment.r>
    <cim:ACLineSegment.x>2.5</cim:ACLineSegment.x>
  </cim:ACLineSegment>
  <cim:Terminal rdf:ID="T1">
    <cim:Terminal.ConductingEquipment rdf:resource="#ACL1" />
    <cim:Terminal.TopologicalNode rdf:resource="#TN1" />
  </cim:Terminal>
  <cim:Terminal rdf:ID="T2">
    <cim:Terminal.ConductingEquipment rdf:resource="#ACL1" />
    <cim:Terminal.TopologicalNode rdf:resource="#TN2" />
  </cim:Terminal>
</rdf:RDF>`;

describe("PSS/E + CGMES Auto-SCADA Compilation, Full AC Power Flow & Live Sparkplug B MQTT", () => {
  it("compiles PSS/E .raw and CGMES RDF/XML directly into Electric UNS + SLD and runs full AC Newton-Raphson Safety Shield", () => {
    const psseCompiled = compileElectricScada({
      balancingAuthority: "ERCOT",
      substationName: "AlphaPSSE",
      psseRaw: SAMPLE_PSSE_3BUS_RAW,
    });

    assert.equal(psseCompiled.topology.buses.length, 3);
    assert.equal(psseCompiled.topology.branches.length, 3);
    assert.equal(psseCompiled.topology.generators.length, 2);
    assert.ok(psseCompiled.sld.svg.includes("ISA-101 SLD: AlphaPSSE"));

    const shield = new ElectricSafetyShield({ useFullAcPowerFlow: true });
    const cmd: SupervisoryCommand = {
      commandId: "AC-CMD-1",
      kind: "SETPOINT_P_MW",
      targetDeviceId: "G_2_1",
      value: 20,
      operatorId: "op1",
      requestedAtMs: 1000,
      source: "HMI",
    };

    const verdict = shield.verifyCommand(cmd, psseCompiled.topology);
    assert.equal(verdict.allowed, true);
    assert.ok(verdict.token);

    // CGMES compilation path
    const cgmesCompiled = compileElectricScada({
      balancingAuthority: "ENTSO-E",
      substationName: "SubCGMES",
      cgmesXml: SAMPLE_CGMES_XML,
    });
    assert.equal(cgmesCompiled.topology.buses.length, 2);
    assert.equal(cgmesCompiled.topology.branches.length, 1);
  });

  it("streams live Sparkplug B DBIRTH/DDATA and enforces Ed25519 DCMD over live MQTT broker", async () => {
    const { Aedes } = (await import("../../exchange/node_modules/aedes/aedes.js")) as {
      Aedes: { createBroker: () => Promise<{ handle: (socket: net.Socket) => void; close: (cb: () => void) => void }> };
    };
    const broker = await Aedes.createBroker();
    const tcpServer = net.createServer(broker.handle);
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = tcpServer.address();
    assert.ok(addr && typeof addr !== "string");
    const port = addr.port;

    const compiled = compileElectricScada({
      balancingAuthority: "ERCOT",
      substationName: "AlphaPSSE",
      psseRaw: SAMPLE_PSSE_3BUS_RAW,
    });
    const tagEngine = new ElectricTagEngine();
    tagEngine.registerTags(compiled.tags);

    const edge = new LiveSparkplugMqttTransport({
      brokerUrl: `mqtt://127.0.0.1:${port}`,
      groupId: "ERCOT",
      edgeNodeId: "AlphaPSSE",
      deviceId: "RTU1",
    });
    const scadaSide = new LiveSparkplugMqttTransport({
      brokerUrl: `mqtt://127.0.0.1:${port}`,
      groupId: "ERCOT",
      edgeNodeId: "AlphaPSSE",
      deviceId: "RTU1",
    });

    try {
      await Promise.all([edge.connect(), scadaSide.connect()]);

      const shield = new ElectricSafetyShield({ useFullAcPowerFlow: true });
      const executed: Array<{ id: string; accepted: boolean }> = [];
      let receivedBirthCount = 0;

      await scadaSide.subscribeTelemetry(
        (tagId, vqt) => {
          tagEngine.updateTag(tagId, vqt.value, {
            quality: vqt.quality,
            timestampMs: vqt.timestampMs,
            bypassDeadband: true,
          });
        },
        (birth) => {
          receivedBirthCount = birth.metrics.length;
        },
      );

      await edge.registerVerifiedCommandExecutor(shield.publicKeyPem, (cmd, ack) => {
        executed.push({ id: cmd.commandId, accepted: ack.accepted });
      });

      await edge.publishBirth(compiled.tags);
      const busTag = compiled.tags.find((t) => t.tagId.includes("Bus2.VM_PU"))!;
      await edge.publishData(busTag.tagId, { value: 0.996, quality: "GOOD", timestampMs: Date.now() });

      // Valid signed DCMD
      const validCmd: SupervisoryCommand = {
        commandId: "SPB-CMD-OK",
        kind: "SETPOINT_P_MW",
        targetDeviceId: "G_2_1",
        value: 18,
        operatorId: "op1",
        requestedAtMs: Date.now(),
        source: "HMI",
      };
      const verdict = shield.verifyCommand(validCmd, compiled.topology);
      assert.equal(verdict.allowed, true);
      await scadaSide.sendVerifiedDcmd(validCmd, verdict.token!);

      // Tampered DCMD (forged value)
      await scadaSide.sendVerifiedDcmd({ ...validCmd, commandId: "SPB-CMD-TAMPERED", value: 999 }, verdict.token!);

      // Wait briefly for async MQTT loop delivery
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(receivedBirthCount, compiled.tags.length);
      assert.equal(tagEngine.readTag(busTag.tagId)?.value, 0.996);
      assert.equal(executed.find((e) => e.id === "SPB-CMD-OK")?.accepted, true);
      assert.equal(executed.find((e) => e.id === "SPB-CMD-TAMPERED")?.accepted, false);
      assert.equal(edge.executedCmdCount, 1);
      assert.equal(edge.blockedUnauthorizedCmdCount, 1);
    } finally {
      await Promise.all([edge.disconnect(), scadaSide.disconnect()]);
      await new Promise<void>((resolve) => broker.close(() => tcpServer.close(() => resolve())));
    }
  });
});
