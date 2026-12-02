// SPDX-License-Identifier: AGPL-3.0-or-later

import { StlMonitor, UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerMcapToDae } from "../src/dae/mcap-to-dae.js";
import { canIndexMcap, getAllMcapModels, getMcapModel, indexMcapBuffer } from "../src/indexing.js";
import { mcapLanguage } from "../src/language.js";
import { lintMcap } from "../src/lints/mcap-linter.js";
import { getMcapDiagnostics, getMcapDocumentSymbols } from "../src/lsp.js";
import { encodeCdrFloat64, encodeCdrOdometry, yawToQuaternion } from "../src/parser/cdr-codec.js";
import { extractTrajectoryTrace, parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";
import { createMcapTggTransformer, mcapTggPlan } from "../src/tgg/index.js";

describe("MCAP Indexing, LSP, Language Plugin, TGG, and Benchmark", () => {
  const n = 200;
  const refSpeeds = Array.from({ length: n }, (_, i) => 15.0 + 3.0 * Math.sin(i * 0.05));
  const messages = refSpeeds.flatMap((v, i) => {
    const tNs = BigInt(i) * 10_000_000n;
    return [
      { channelId: 1, sequence: i + 1, logTime: tNs, data: encodeCdrFloat64(v) },
      {
        channelId: 2,
        sequence: i + 1,
        logTime: tNs,
        data: encodeCdrOdometry({
          header: { frameId: "map" },
          childFrameId: "ego",
          pose: { position: { x: i * 0.15, y: 0, z: 0 }, orientation: yawToQuaternion(0) },
          twist: { linear: { x: v, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
        }),
      },
    ];
  });

  const mcapBuf = writeMcap(
    {
      header: { profile: "ros2", library: "benchmark" },
      schemas: [
        { id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg" },
        { id: 2, name: "nav_msgs/msg/Odometry", encoding: "ros2msg" },
      ],
      channels: [
        { id: 1, schemaId: 1, topic: "/ego/speed", messageEncoding: "cdr" },
        { id: 2, schemaId: 2, topic: "/ego/odom", messageEncoding: "cdr" },
      ],
      messages,
    },
    { chunked: true, compression: "zlib" },
  );

  it("should declare Alpha-tier language metadata and TGG plan", () => {
    assert.equal(mcapLanguage.name, "mcap");
    assert.ok(mcapLanguage.fileExtensions?.includes(".mcap"));
    assert.ok(mcapTggPlan);
    assert.ok(createMcapTggTransformer());
  });

  it("should index MCAP recordings via UnifiedWorkspace and indexMcapBuffer", () => {
    assert.equal(canIndexMcap("drive.mcap"), true);
    assert.equal(canIndexMcap("notes.txt"), false);

    const model = indexMcapBuffer("drive.mcap", mcapBuf);
    assert.equal(model.profile, "ros2");
    assert.equal(model.schemaCount, 2);
    assert.equal(model.channelCount, 2);
    assert.equal(model.messageCount, n * 2);

    const latin1 = Array.from(mcapBuf, (b) => String.fromCharCode(b)).join("");
    const ws = new UnifiedWorkspace(mcapLanguage);
    ws.setDocument("drive.mcap", latin1);
    const wsModel = getMcapModel(ws, "drive.mcap");
    assert.ok(wsModel);
    assert.equal(getAllMcapModels(ws).length, 1);
    assert.ok(ws.findSymbolsByName("/ego/speed").length >= 1);
  });

  it("should provide LSP symbols/diagnostics, execute actions, and match numerical benchmark tolerances", async () => {
    const symbols = getMcapDocumentSymbols(mcapBuf, "drive.mcap");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.children?.length, 2);

    const lspDiags = getMcapDiagnostics(mcapBuf);
    assert.equal(lspDiags.length, 0);

    const doc = parseMcap(mcapBuf);
    assert.equal(lintMcap(doc).length, 0);

    const trace = extractTrajectoryTrace(doc, { "/ego/speed": "speed" });
    let maxErr = 0;
    for (let i = 0; i < n; i++) {
      maxErr = Math.max(maxErr, Math.abs(trace.signals["speed"]![i]! - refSpeeds[i]!));
    }
    assert.ok(maxErr <= 1e-9);

    const stl = StlMonitor.evaluate(
      StlMonitor.always([0, (n - 1) * 0.01], StlMonitor.predicate("speed", ">=", 11.9)),
      trace,
    );
    assert.equal(stl.isSatisfied, true);

    const dae = lowerMcapToDae(doc);
    assert.ok(dae.lookupVariable("ego_speed") >= 0);

    const lintAction = mcapLanguage.actions?.find((a) => a.id === "lint_mcap_recording");
    assert.ok(lintAction?.execute);
    const actionRes = (await lintAction.execute({ languageId: "mcap" }, { buffer: mcapBuf })) as unknown[];
    assert.equal(actionRes.length, 0);
  });
});
