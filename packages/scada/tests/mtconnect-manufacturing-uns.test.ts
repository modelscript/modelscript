// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildManufacturingUnsTopic, MtConnectDriver, type MtConnectFetchLike } from "../src/index.js";

describe("SCADA MTConnect driver & Manufacturing ISA-95 UNS", () => {
  it("ingests MTConnect XML samples, ignores UNAVAILABLE, and notifies subscribers", async () => {
    const driver = new MtConnectDriver("http://127.0.0.1:5000/current");
    await driver.connect();

    const seen: Record<string, number | boolean | string> = {};
    const unsub = driver.subscribe(["vf2.spindle_rpm", "vf2.spindle_load", "vf2.coolant_temp"], (tagId, vqt) => {
      seen[tagId] = vqt.value;
    });

    const xml = `
<MTConnectStreams>
  <Streams>
    <DeviceStream name="HaasVF2">
      <ComponentStream component="Rotary" name="Spindle">
        <Samples>
          <RotaryVelocity dataItemId="spindle_rpm" timestamp="2026-12-05T19:00:00Z">4500</RotaryVelocity>
          <Load dataItemId="spindle_load">38.5</Load>
          <Temperature dataItemId="coolant_temp">298.4</Temperature>
          <Vibration dataItemId="spindle_vib">UNAVAILABLE</Vibration>
        </Samples>
      </ComponentStream>
    </DeviceStream>
  </Streams>
</MTConnectStreams>`;

    const count = driver.ingestMtConnectXml(xml, "vf2", 1_765_000_000_000);
    unsub();

    assert.equal(count, 3);
    assert.equal(seen["vf2.spindle_rpm"], 4500);
    assert.equal(seen["vf2.spindle_load"], 38.5);
    assert.equal(seen["vf2.coolant_temp"], 298.4);
    assert.equal(driver.health().rxCount, 3);
    assert.equal(driver.health().protocol, "MTCONNECT");
    assert.equal((await driver.readTag("vf2.spindle_rpm"))?.value, 4500);
  });

  it("builds sanitized ISA-95 Manufacturing UNS topics", () => {
    const topic = buildManufacturingUnsTopic({
      enterprise: "ModelScript Aero",
      site: "Plant 1",
      area: "Additive+CNC",
      line: "Line-A",
      cell: "Cell-04",
      ump: "op-30-finish-cnc",
      metric: "power_kw",
    });
    assert.equal(topic, "ModelScript_Aero/Plant_1/Additive_CNC/Line-A/Cell-04/op-30-finish-cnc/power_kw");
  });

  it("polls live MTConnect XML over HTTP via pollOnce and clears timers on disconnect", async () => {
    const driver = new MtConnectDriver("http://127.0.0.1:5000/haas/current");
    await driver.connect();

    const requestedUrls: string[] = [];
    const okFetch: MtConnectFetchLike = async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        text: async () => `
<MTConnectStreams>
  <Streams>
    <DeviceStream name="HaasVF2">
      <ComponentStream component="Rotary" name="Spindle">
        <Samples>
          <RotaryVelocity dataItemId="spindle_rpm">6200</RotaryVelocity>
          <Load dataItemId="spindle_load">44.2</Load>
          <Temperature dataItemId="coolant_temp">UNAVAILABLE</Temperature>
        </Samples>
      </ComponentStream>
    </DeviceStream>
  </Streams>
</MTConnectStreams>`,
      };
    };

    const count = await driver.pollOnce(okFetch, "vf2");
    assert.equal(count, 2);
    assert.deepEqual(requestedUrls, ["http://127.0.0.1:5000/haas/current"]);
    assert.equal((await driver.readTag("vf2.spindle_rpm"))?.value, 6200);
    assert.equal((await driver.readTag("vf2.spindle_load"))?.value, 44.2);
    assert.equal(await driver.readTag("vf2.coolant_temp"), undefined);

    const errFetch: MtConnectFetchLike = async () => ({
      ok: false,
      status: 503,
      text: async () => "Service Unavailable",
    });
    await assert.rejects(() => driver.pollOnce(errFetch, "vf2"), /503/);

    driver.startPolling(10_000, { fetchFn: okFetch, devicePrefix: "vf2" });
    await driver.disconnect();
    assert.equal(driver.health().connected, false);
  });
});
