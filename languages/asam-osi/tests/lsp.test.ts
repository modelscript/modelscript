// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asamOsiLanguage } from "../src/language.js";
import { getOsiDiagnostics, getOsiDocumentSymbols } from "../src/lsp.js";
import { encodeOsiTrace } from "../src/parser/osi-protobuf.js";

describe("ASAM OSI LSP Services and Actions", () => {
  const buf = encodeOsiTrace([
    {
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 0, nanos: 0 },
      hostVehicleId: 1,
      lanes: [{ id: 1, isHostVehicleLane: true }],
      stationaryObjects: [],
      movingObjects: [
        {
          id: 1,
          type: "CAR",
          assignedLaneIds: [1],
          base: {
            dimension: { length: 4.5, width: 2.0, height: 1.5 },
            position: { x: 10, y: 0, z: 0 },
            orientation: { roll: 0, pitch: 0, yaw: 0 },
          },
        },
      ],
    },
  ]);

  it("should provide document symbols, diagnostics, and execute language actions", async () => {
    const symbols = getOsiDocumentSymbols(buf, "highway.osi");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.children?.[0]?.name, "Frame_0");
    assert.equal(symbols[0]?.children?.[0]?.children?.[0]?.name, "Host_1");

    const diags = getOsiDiagnostics(buf);
    assert.equal(diags.length, 0);

    const lintAction = asamOsiLanguage.actions?.find((a) => a.id === "lint_asam_osi_trace");
    const daeAction = asamOsiLanguage.actions?.find((a) => a.id === "lower_asam_osi_dae");
    const xoscAction = asamOsiLanguage.actions?.find((a) => a.id === "project_asam_osi_openscenario");
    assert.ok(lintAction?.execute && daeAction?.execute && xoscAction?.execute);

    const ctx = { languageId: "asam-osi" };
    assert.equal(((await lintAction.execute(ctx, { buffer: buf })) as unknown[]).length, 0);
    const daeRes = (await daeAction.execute(ctx, { buffer: buf })) as { variableCount: number };
    assert.equal(daeRes.variableCount, 6);
    const xoscRes = (await xoscAction.execute(ctx, { buffer: buf })) as { xosc: string };
    assert.ok(xoscRes.xosc.includes("<OpenSCENARIO>"));
  });
});
