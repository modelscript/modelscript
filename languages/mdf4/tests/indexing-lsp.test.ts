// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexMdf4, getAllMdf4Models, getMdf4Model, indexMdf4Buffer } from "../src/indexing.js";
import { mdf4Language } from "../src/language.js";
import { getMdf4Diagnostics, getMdf4DocumentSymbols } from "../src/lsp.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";
import { createMdf4TggTransformer, mdf4TggPlan } from "../src/tgg/index.js";

describe("MDF4 Indexing, LSP Services, Language Plugin, and TGG", () => {
  const mf4Buf = writeMdf4([
    {
      name: "FlightTest",
      times: [0.0, 0.01, 0.02],
      channels: [
        { name: "Airspeed", unit: "m/s", values: [45.0, 45.2, 45.4] },
        { name: "Altitude", unit: "m", values: [1200, 1201, 1202] },
      ],
    },
  ]);

  it("should declare Alpha-tier language metadata and TGG plan", () => {
    assert.equal(mdf4Language.name, "mdf4");
    assert.ok(mdf4Language.fileExtensions?.includes(".mf4"));
    assert.ok(mdf4Language.fileExtensions?.includes(".mdf"));
    assert.ok(mdf4TggPlan);
    assert.ok(createMdf4TggTransformer());
  });

  it("should index MDF4 files via UnifiedWorkspace and indexMdf4Buffer", () => {
    assert.equal(canIndexMdf4("flight.mf4"), true);
    assert.equal(canIndexMdf4("notes.txt"), false);

    const model = indexMdf4Buffer("flight.mf4", mf4Buf);
    assert.equal(model.versionNumber, 410);
    assert.equal(model.channelGroupCount, 1);
    assert.equal(model.channelCount, 3);

    // Also test UnifiedWorkspace latin1-safe indexing
    const latin1 = Array.from(mf4Buf, (b) => String.fromCharCode(b)).join("");
    const ws = new UnifiedWorkspace(mdf4Language);
    ws.setDocument("flight.mf4", latin1);
    const wsModel = getMdf4Model(ws, "flight.mf4");
    assert.ok(wsModel);
    assert.equal(getAllMdf4Models(ws).length, 1);
    assert.ok(ws.findSymbolsByName("Airspeed").length >= 1);
  });

  it("should provide LSP outline symbols, diagnostics, and execute language actions", async () => {
    const symbols = getMdf4DocumentSymbols(mf4Buf, "flight.mf4");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.children?.[0]?.name, "FlightTest");
    assert.equal(symbols[0]?.children?.[0]?.children?.length, 3);

    const diags = getMdf4Diagnostics(mf4Buf);
    assert.equal(diags.length, 0);

    const lintAction = mdf4Language.actions?.find((a) => a.id === "lint_mdf4_recording");
    const daeAction = mdf4Language.actions?.find((a) => a.id === "lower_mdf4_dae");
    const trajAction = mdf4Language.actions?.find((a) => a.id === "extract_mdf4_trajectory");
    assert.ok(lintAction?.execute && daeAction?.execute && trajAction?.execute);

    const ctx = { languageId: "mdf4" };
    const lintRes = (await lintAction.execute(ctx, { buffer: mf4Buf })) as unknown[];
    assert.equal(lintRes.length, 0);

    const daeRes = (await daeAction.execute(ctx, { buffer: mf4Buf })) as {
      variableCount: number;
      equationCount: number;
    };
    assert.equal(daeRes.variableCount, 3);
    assert.equal(daeRes.equationCount, 2);

    const trajRes = (await trajAction.execute(ctx, { buffer: mf4Buf })) as {
      sampleCount: number;
      signalNames: string[];
    };
    assert.equal(trajRes.sampleCount, 3);
    assert.deepEqual(trajRes.signalNames, ["Airspeed", "Altitude"]);
  });
});
