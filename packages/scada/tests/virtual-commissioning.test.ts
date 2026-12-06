// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BaseElectricScadaDriver,
  EtherNetIpDriver,
  ModbusTcpDriver,
  PlcScanCycleEmulator,
  SiemensS7Driver,
  type PlcIoBinding,
} from "../src/index.js";

describe("SCADA Fieldbus Drivers & Virtual Commissioning PLC Emulator", () => {
  it("supports ModbusTcpDriver, SiemensS7Driver, and EtherNetIpDriver with connection-gated writes", async () => {
    const cases = [
      {
        driver: new ModbusTcpDriver(),
        protocol: "MODBUS_TCP" as const,
        endpoint: "modbus://127.0.0.1:502",
        address: "COIL_0001",
        value: true,
      },
      {
        driver: new SiemensS7Driver(),
        protocol: "SIEMENS_S7" as const,
        endpoint: "s7://127.0.0.1:102",
        address: "DB1.DBW0",
        value: 1450,
      },
      {
        driver: new EtherNetIpDriver(),
        protocol: "ETHERNET_IP" as const,
        endpoint: "eip://127.0.0.1:44818",
        address: "Program:Main.ConveyorCmd",
        value: "RUN",
      },
    ];

    for (const c of cases) {
      assert.ok(c.driver instanceof BaseElectricScadaDriver);
      assert.equal(c.driver.protocol, c.protocol);
      assert.equal(c.driver.endpoint, c.endpoint);
      assert.equal(c.driver.health().connected, false);

      // Disconnected write must be rejected fail-closed
      const blocked = c.driver.writeOutputCoilOrRegister(c.address, c.value, 1_000);
      assert.equal(blocked.accepted, false);
      assert.equal(blocked.protocol, c.protocol);
      assert.equal(await c.driver.readTag(c.address), undefined);

      // Connected write succeeds and updates driver tag cache + subscribers
      await c.driver.connect();
      const observed: Array<number | boolean | string> = [];
      const unsub = c.driver.subscribe([c.address], (tagId, vqt) => {
        if (tagId === c.address) observed.push(vqt.value);
      });

      const ack = c.driver.writeOutputCoilOrRegister(c.address, c.value, 2_000);
      unsub();

      assert.equal(ack.accepted, true);
      assert.equal(ack.writtenAtMs, 2_000);
      assert.equal((await c.driver.readTag(c.address))?.value, c.value);
      assert.deepEqual(observed, [c.value]);
      assert.equal(c.driver.outputWrites.length, 1);

      await c.driver.disconnect();
      const afterDisconnect = c.driver.writeOutputCoilOrRegister(c.address, c.value, 3_000);
      assert.equal(afterDisconnect.accepted, false);
    }
  });

  it("runs closed-loop PlcScanCycleEmulator with rising-edge latch and E-Stop override", async () => {
    const driver = new ModbusTcpDriver();
    await driver.connect();

    const bindings: PlcIoBinding[] = [
      { tagId: "DI.PhotoEye", direction: "input", initialValue: false },
      { tagId: "DI.EStop", direction: "input", initialValue: false },
      { tagId: "DO.CycleStarted", direction: "output", initialValue: false },
      { tagId: "DO.ConveyorRun", direction: "output", initialValue: false },
    ];

    const emulator = new PlcScanCycleEmulator(driver, { scanIntervalMs: 20, bindings }, (inputs, state) => {
      const photoEye = inputs["DI.PhotoEye"] === true;
      const eStop = inputs["DI.EStop"] === true;
      const prevPhotoEye = state["prevPhotoEye"] === true;
      const risingEdge = photoEye && !prevPhotoEye;
      state["prevPhotoEye"] = photoEye;

      if (eStop) {
        state["latched"] = false;
        return {
          "DO.CycleStarted": false,
          "DO.ConveyorRun": false,
        };
      }

      if (risingEdge) {
        state["latched"] = true;
      }
      const active = state["latched"] === true;
      return {
        "DO.CycleStarted": active,
        "DO.ConveyorRun": active,
      };
    });

    const publishedLog: Array<{ tag: string; val: number | boolean | string; t: number }> = [];
    const unsub = driver.subscribe(["DO.CycleStarted", "DO.ConveyorRun"], (tagId, vqt) => {
      if (tagId === "DO.ConveyorRun") {
        publishedLog.push({ tag: tagId, val: vqt.value, t: vqt.timestampMs });
      }
    });

    // Tick 1: idle (no photo-eye trigger)
    const t1 = emulator.stepScanCycle();
    assert.equal(t1.tickIndex, 1);
    assert.equal(t1.simTimeMs, 20);
    assert.equal(t1.outputs["DO.CycleStarted"], false);
    assert.equal(t1.outputs["DO.ConveyorRun"], false);

    // Tick 2: photo-eye rising edge -> cycle starts and conveyor latches ON
    emulator.setInput("DI.PhotoEye", true);
    const t2 = emulator.stepScanCycle();
    assert.equal(t2.tickIndex, 2);
    assert.equal(t2.simTimeMs, 40);
    assert.equal(t2.outputs["DO.CycleStarted"], true);
    assert.equal(t2.outputs["DO.ConveyorRun"], true);
    assert.equal((await driver.readTag("DO.ConveyorRun"))?.value, true);

    // Ticks 3-5: photo-eye clears, latch holds conveyor running
    emulator.setInput("DI.PhotoEye", false);
    const holdTicks = emulator.runCycles(3);
    assert.equal(holdTicks.length, 3);
    assert.equal(holdTicks[2]!.tickIndex, 5);
    assert.equal(holdTicks[2]!.simTimeMs, 100);
    assert.equal(emulator.getOutputs()["DO.CycleStarted"], true);
    assert.equal(emulator.getOutputs()["DO.ConveyorRun"], true);

    // Tick 6: E-Stop engaged -> all outputs forced false immediately
    emulator.setInput("DI.EStop", true);
    const t6 = emulator.stepScanCycle();
    assert.equal(t6.tickIndex, 6);
    assert.equal(t6.simTimeMs, 120);
    assert.equal(t6.outputs["DO.CycleStarted"], false);
    assert.equal(t6.outputs["DO.ConveyorRun"], false);
    assert.equal((await driver.readTag("DO.ConveyorRun"))?.value, false);

    // Tick 7: E-Stop released without a new rising edge -> outputs remain false
    emulator.setInput("DI.EStop", false);
    const t7 = emulator.stepScanCycle();
    assert.equal(t7.outputs["DO.CycleStarted"], false);
    assert.equal(t7.outputs["DO.ConveyorRun"], false);

    unsub();
    assert.equal(emulator.getHistory().length, 7);
    assert.deepEqual(
      publishedLog.map((e) => [e.t, e.val]),
      [
        [20, false],
        [40, true],
        [60, true],
        [80, true],
        [100, true],
        [120, false],
        [140, false],
      ],
    );
  });
});
