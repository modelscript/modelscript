// SPDX-License-Identifier: AGPL-3.0-or-later

import { encodeCdrFloat64, writeMcap } from "@modelscript/mcap";
import { writeMdf4 } from "@modelscript/mdf4";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerMultibodyRoboticsPlugins } from "../src/registry/clusters/multibody-robotics-plugins.js";
import { globalLanguageRegistry } from "../src/registry/LanguageRegistry.js";
import { detectPolyglotLanguage } from "../src/utils/polyglot-detector.js";

function bufferToLatin1String(buf: Uint8Array): string {
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    out += String.fromCharCode(buf[i]!);
  }
  return out;
}

describe("Automotive & Robotics Plugins (can-dbc, mdf4, mcap, asam-osi)", () => {
  registerMultibodyRoboticsPlugins();

  it("detects all 4 formats by file extension and content sniffing", () => {
    const dbcSample = [
      'VERSION ""',
      "BU_: VCU Radar",
      "BO_ 256 VehicleSpeed: 8 VCU",
      ' SG_ SpeedKph : 0|16@1+ (0.01,0) [0|300] "km/h" Radar',
    ].join("\n");

    const byExtDbc = detectPolyglotLanguage("", "vehicle_bus.dbc");
    assert.equal(byExtDbc?.slug, "can-dbc");
    const byContentDbc = detectPolyglotLanguage(dbcSample);
    assert.equal(byContentDbc?.slug, "can-dbc");

    const byExtMf4 = detectPolyglotLanguage("", "drive_cycle.mf4");
    assert.equal(byExtMf4?.slug, "mdf4");
    const byExtMdf = detectPolyglotLanguage("", "drive_cycle.mdf");
    assert.equal(byExtMdf?.slug, "mdf4");
    const byContentMdf4 = detectPolyglotLanguage("MDF     4.10");
    assert.equal(byContentMdf4?.slug, "mdf4");

    const byExtMcap = detectPolyglotLanguage("", "rosbag_run.mcap");
    assert.equal(byExtMcap?.slug, "mcap");
    const byContentMcap = detectPolyglotLanguage("\x89MCAP0\r\n");
    assert.equal(byContentMcap?.slug, "mcap");

    const osiJson = JSON.stringify({
      frames: [
        {
          timestamp: { seconds: 1, nanos: 0 },
          hostVehicleId: 1,
          movingObjects: [
            {
              id: 1,
              type: "CAR",
              base: {
                dimension: { length: 4.5, width: 1.9, height: 1.5 },
                position: { x: 10, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
              },
            },
          ],
          stationaryObjects: [],
          lanes: [{ id: 1, isHostVehicleLane: true }],
        },
      ],
    });

    const byExtOsi = detectPolyglotLanguage("", "ground_truth.osi");
    assert.equal(byExtOsi?.slug, "asam-osi");
    const byExtOsiJson = detectPolyglotLanguage("", "ground_truth.osi.json");
    assert.equal(byExtOsiJson?.slug, "asam-osi");
    const byContentOsi = detectPolyglotLanguage(osiJson);
    assert.equal(byContentOsi?.slug, "asam-osi");
  });

  it("registers all 4 plugins in globalLanguageRegistry with URI resolution", () => {
    for (const id of ["can-dbc", "mdf4", "mcap", "asam-osi"]) {
      const plugin = globalLanguageRegistry.getPluginById(id);
      assert.ok(plugin, `Expected plugin '${id}' to be registered`);
      assert.ok(plugin.languageDef, `Expected languageDef on '${id}'`);
      assert.ok(plugin.customHandlers?.symbols, `Expected symbols handler on '${id}'`);
      assert.ok(plugin.customHandlers?.validate, `Expected validate handler on '${id}'`);
    }

    assert.equal(globalLanguageRegistry.getPluginForUri("file:///car/bus.dbc")?.id, "can-dbc");
    assert.equal(globalLanguageRegistry.getPluginForUri("file:///car/log.mf4")?.id, "mdf4");
    assert.equal(globalLanguageRegistry.getPluginForUri("file:///car/log.mdf")?.id, "mdf4");
    assert.equal(globalLanguageRegistry.getPluginForUri("file:///car/bag.mcap")?.id, "mcap");
    assert.equal(globalLanguageRegistry.getPluginForUri("file:///car/sim.osi")?.id, "asam-osi");
    assert.equal(globalLanguageRegistry.getPluginForUri("file:///car/sim.osi.json")?.id, "asam-osi");
  });

  it("extracts symbols and validates can-dbc documents via registered handlers", async () => {
    const plugin = globalLanguageRegistry.getPluginById("can-dbc")!;
    const validDbc = [
      'VERSION ""',
      "BU_: VCU BrakeCtrl",
      "BO_ 512 WheelSpeeds: 8 VCU",
      ' SG_ FrontLeft : 0|16@1+ (0.1,0) [0|300] "km/h" BrakeCtrl',
    ].join("\n");

    const symbols = plugin.customHandlers!.symbols!({ text: validDbc }, validDbc);
    assert.ok(Array.isArray(symbols) && symbols.length >= 2);
    assert.ok(symbols.some((s) => typeof s.name === "string" && s.name.includes("WheelSpeeds")));

    const validDiags = await plugin.customHandlers!.validate!(validDbc);
    assert.ok(Array.isArray(validDiags));

    const badDbc = [
      "BU_: VCU",
      "BO_ 512 OverlapMsg: 8 UnknownECU",
      ' SG_ SigA : 0|16@1+ (1,0) [0|100] "" VCU',
      ' SG_ SigB : 8|16@1+ (1,0) [0|100] "" VCU',
    ].join("\n");
    const badDiags = await plugin.customHandlers!.validate!(badDbc);
    assert.ok(Array.isArray(badDiags) && badDiags.length > 0, "Expected overlap/ECU diagnostics for invalid DBC");
  });

  it("extracts symbols and validates mdf4 documents via registered handlers", async () => {
    const plugin = globalLanguageRegistry.getPluginById("mdf4")!;
    const buf = writeMdf4([
      {
        name: "Chassis",
        times: [0, 0.01, 0.02],
        channels: [{ name: "ego_speed", unit: "m/s", values: [15.0, 15.5, 16.0] }],
      },
    ]);
    const text = bufferToLatin1String(buf);

    const symbols = plugin.customHandlers!.symbols!({ text }, text);
    assert.ok(Array.isArray(symbols) && symbols.length === 1);
    assert.ok(symbols[0]?.children && symbols[0].children.length >= 1);

    const validDiags = await plugin.customHandlers!.validate!(text);
    assert.ok(Array.isArray(validDiags));
    assert.equal(validDiags.length, 0);

    const invalidDiags = await plugin.customHandlers!.validate!("NOT_MDF4");
    assert.ok(Array.isArray(invalidDiags) && invalidDiags.length > 0, "Expected error diagnostic for invalid MDF4");
  });

  it("extracts symbols and validates mcap documents via registered handlers", async () => {
    const plugin = globalLanguageRegistry.getPluginById("mcap")!;
    const buf = writeMcap({
      header: { profile: "ros2", library: "modelscript-test" },
      schemas: [{ id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg", data: "float64 data\n" }],
      channels: [{ id: 1, schemaId: 1, topic: "/ego/speed", messageEncoding: "cdr" }],
      messages: [
        { channelId: 1, sequence: 0, logTime: 1_000_000_000n, data: encodeCdrFloat64(20.0) },
        { channelId: 1, sequence: 1, logTime: 1_100_000_000n, data: encodeCdrFloat64(21.0) },
      ],
    });
    const text = bufferToLatin1String(buf);

    const symbols = plugin.customHandlers!.symbols!({ text }, text);
    assert.ok(Array.isArray(symbols) && symbols.length === 1);
    assert.ok(symbols[0]?.children?.some((c) => (c as { name?: string }).name === "/ego/speed"));

    const validDiags = await plugin.customHandlers!.validate!(text);
    assert.ok(Array.isArray(validDiags));
    assert.equal(validDiags.length, 0);

    const invalidDiags = await plugin.customHandlers!.validate!("BAD_MCAP_DATA");
    assert.ok(Array.isArray(invalidDiags) && invalidDiags.length > 0, "Expected error diagnostic for invalid MCAP");
  });

  it("extracts symbols and validates asam-osi documents via registered handlers", async () => {
    const plugin = globalLanguageRegistry.getPluginById("asam-osi")!;
    const validOsi = JSON.stringify({
      frames: [
        {
          version: { versionMajor: 3, versionMinor: 5, versionPatch: 0 },
          timestamp: { seconds: 0, nanos: 0 },
          hostVehicleId: 1,
          movingObjects: [
            {
              id: 1,
              type: "CAR",
              assignedLaneIds: [10],
              base: {
                dimension: { length: 4.5, width: 1.9, height: 1.5 },
                position: { x: 0, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
                velocity: { x: 20, y: 0, z: 0 },
              },
            },
          ],
          stationaryObjects: [],
          lanes: [{ id: 10, isHostVehicleLane: true }],
        },
      ],
    });

    const symbols = plugin.customHandlers!.symbols!({ text: validOsi }, validOsi);
    assert.ok(Array.isArray(symbols) && symbols.length === 1);
    assert.ok(symbols[0]?.children && symbols[0].children.length === 1);

    const validDiags = await plugin.customHandlers!.validate!(validOsi);
    assert.ok(Array.isArray(validDiags));
    assert.equal(validDiags.length, 0);

    const invalidOsi = JSON.stringify({
      frames: [
        {
          timestamp: { seconds: 0, nanos: 0 },
          hostVehicleId: 99,
          movingObjects: [],
          stationaryObjects: [],
          lanes: [],
        },
      ],
    });
    const invalidDiags = await plugin.customHandlers!.validate!(invalidOsi);
    assert.ok(Array.isArray(invalidDiags) && invalidDiags.length > 0, "Expected missing host vehicle diagnostic");
  });
});
