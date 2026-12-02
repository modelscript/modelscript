// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BlenderBridge,
  BridgeRpcError,
  CliJsonRpcTransport,
  FreeCadBridge,
  HttpJsonRpcTransport,
  KiCadIpcBridge,
  MatlabBridge,
  type BridgeRpcTransport,
} from "../src/bridges/index.js";

function createRecordingTransport(handler: (method: string, params: Record<string, unknown>) => unknown): {
  transport: BridgeRpcTransport;
  calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs: number | undefined }>;
  isClosed: () => boolean;
} {
  let closed = false;
  const calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs: number | undefined }> = [];

  const transport: BridgeRpcTransport = {
    async request<TResult>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<TResult> {
      calls.push({ method, params, timeoutMs });
      return handler(method, params) as TResult;
    },
    close() {
      closed = true;
    },
  };

  return { transport, calls, isClosed: () => closed };
}

describe("Open-Tool DCC / CAD / ECAD / MATLAB Bridges", () => {
  it("FreeCadBridge invokes createDocument, addFeature, setParameter, exportStep, and evalPython", async () => {
    const rec = createRecordingTransport((method, params) => {
      if (method === "freecad.createDocument") {
        return { document: params["name"], label: params["label"], created: true };
      }
      if (method === "freecad.addFeature") {
        return { document: params["document"], name: params["name"], type: params["type"], recomputed: true };
      }
      if (method === "freecad.setParameter") {
        return {
          document: params["document"],
          object: params["object"],
          parameter: params["parameter"],
          value: params["value"],
          recomputed: true,
        };
      }
      if (method === "freecad.exportStep") {
        return { document: params["document"], outputPath: params["outputPath"], format: "STEP", objectCount: 1 };
      }
      if (method === "freecad.evalPython") {
        return { stdout: "42\n", returnValue: 42 };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const bridge = new FreeCadBridge({ transport: rec.transport, timeoutMs: 5000 });
    const doc = await bridge.createDocument("Bracket", { label: "MainBracket" });
    assert.strictEqual(doc.created, true);
    assert.strictEqual(doc.document, "Bracket");

    const feat = await bridge.addFeature("Bracket", {
      type: "Part::Box",
      name: "BasePlate",
      properties: { Length: 50, Width: 30, Height: 4 },
    });
    assert.strictEqual(feat.recomputed, true);

    const param = await bridge.setParameter("Bracket", "BasePlate", "Height", 6);
    assert.strictEqual(param.value, 6);

    const step = await bridge.exportStep("Bracket", "out/bracket.step", { objects: ["BasePlate"] });
    assert.strictEqual(step.format, "STEP");

    const py = await bridge.evalPython("print(42)", { docName: "Bracket" });
    assert.strictEqual(py.returnValue, 42);

    assert.strictEqual(rec.calls.length, 5);
    await bridge.close();
    assert.strictEqual(rec.isClosed(), true);
    await assert.rejects(() => bridge.createDocument("AfterClose"), BridgeRpcError);
  });

  it("BlenderBridge invokes getSceneInfo, createMeshObject, assignMaterial, renderViewport, and evalPython", async () => {
    const rec = createRecordingTransport((method, params) => {
      switch (method) {
        case "blender.getSceneInfo":
          return {
            sceneName: "Scene",
            objectCount: 1,
            objects: [{ name: "Cube", type: "MESH" }],
            renderEngine: "CYCLES",
          };
        case "blender.createMeshObject":
          return {
            name: params["name"],
            vertexCount: (params["vertices"] as unknown[]).length,
            faceCount: (params["faces"] as unknown[]).length,
            created: true,
          };
        case "blender.assignMaterial":
          return {
            objectName: params["objectName"],
            materialName: (params["material"] as { name: string }).name,
            assigned: true,
          };
        case "blender.renderViewport":
          return {
            outputPath: params["outputPath"],
            engine: params["engine"] ?? "CYCLES",
            width: params["width"] ?? 1920,
            height: params["height"] ?? 1080,
          };
        case "blender.evalPython":
          return { stdout: "ok", returnValue: true };
        default:
          throw new Error(`Unexpected method ${method}`);
      }
    });

    const bridge = new BlenderBridge(rec.transport);
    const info = await bridge.getSceneInfo();
    assert.strictEqual(info.renderEngine, "CYCLES");

    const mesh = await bridge.createMeshObject({
      name: "Enclosure",
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 0],
        [0, 1, 0],
      ],
      faces: [[0, 1, 2, 3]],
      location: [0, 0, 1],
    });
    assert.strictEqual(mesh.vertexCount, 4);
    assert.strictEqual(mesh.faceCount, 1);

    const mat = await bridge.assignMaterial("Enclosure", {
      name: "AnodizedAlu",
      baseColor: [0.8, 0.82, 0.85, 1.0],
      metallic: 0.9,
      roughness: 0.25,
    });
    assert.strictEqual(mat.assigned, true);

    const render = await bridge.renderViewport({
      outputPath: "renders/enclosure.png",
      engine: "BLENDER_EEVEE_NEXT",
      samples: 32,
      width: 1280,
      height: 720,
    });
    assert.strictEqual(render.engine, "BLENDER_EEVEE_NEXT");
    assert.strictEqual(render.width, 1280);

    const py = await bridge.evalPython("import bpy; print('ok')");
    assert.strictEqual(py.stdout, "ok");

    await bridge.close();
  });

  it("KiCadIpcBridge invokes getBoardState, syncFootprints, runDrc, and exportGerbers", async () => {
    const rec = createRecordingTransport((method, params) => {
      switch (method) {
        case "kicad.getBoardState":
          return {
            boardPath: "pcb/controller.kicad_pcb",
            footprintCount: 12,
            netCount: 8,
            trackCount: 34,
            viaCount: 6,
          };
        case "kicad.syncFootprints":
          return { updated: (params["footprints"] as unknown[]).length, added: 0, removed: 0 };
        case "kicad.runDrc":
          return {
            passed: true,
            errorCount: 0,
            warningCount: 1,
            violations: [{ severity: "warning", type: "silk_overlap", description: "Silk near pad" }],
          };
        case "kicad.exportGerbers":
          return { outputDir: params["outputDir"], files: ["F_Cu.gtl", "B_Cu.gbl"], drillFiles: ["board.drl"] };
        default:
          throw new Error(`Unexpected method ${method}`);
      }
    });

    const bridge = new KiCadIpcBridge(rec.transport);
    const state = await bridge.getBoardState({ includeNets: true });
    assert.strictEqual(state.footprintCount, 12);

    const sync = await bridge.syncFootprints([
      { refDes: "R1", footprint: "Resistor_SMD:R_0603_1608Metric", xMm: 10, yMm: 20, rotationDeg: 90, layer: "F.Cu" },
    ]);
    assert.strictEqual(sync.updated, 1);

    const drc = await bridge.runDrc({ refillZones: true });
    assert.strictEqual(drc.passed, true);
    assert.strictEqual(drc.warningCount, 1);

    const gerbers = await bridge.exportGerbers("mfg/gerbers", { includeDrill: true });
    assert.strictEqual(gerbers.files.length, 2);
    await bridge.close();
  });

  it("MatlabBridge invokes evalScript, runTests, getWorkspaceVar, and checkCode", async () => {
    const rec = createRecordingTransport((method, params) => {
      switch (method) {
        case "matlab.evalScript":
          return { stdout: "ans = 4", variables: { x: 4 }, elapsedMs: 12 };
        case "matlab.runTests":
          return { passed: 5, failed: 0, incomplete: 0, total: 5 };
        case "matlab.getWorkspaceVar":
          return { name: params["name"], exists: true, matlabClass: "double", size: [1, 3], value: [1, 2, 3] };
        case "matlab.checkCode":
          return { issueCount: 1, issues: [{ line: 3, severity: "warning", id: "NASGU", message: "Unused variable" }] };
        default:
          throw new Error(`Unexpected method ${method}`);
      }
    });

    const bridge = new MatlabBridge(rec.transport);
    const evalRes = await bridge.evalScript("x = 2 + 2;");
    assert.strictEqual(evalRes.variables?.["x"], 4);

    const testRes = await bridge.runTests({ suite: "ControlLoopTests" });
    assert.strictEqual(testRes.passed, 5);
    assert.strictEqual(testRes.failed, 0);

    const varRes = await bridge.getWorkspaceVar("gains");
    assert.deepStrictEqual(varRes.value, [1, 2, 3]);

    const lintRes = await bridge.checkCode("a = 1;\nb = 2;\nc = 3;");
    assert.strictEqual(lintRes.issueCount, 1);
    await bridge.close();
  });

  it("HttpJsonRpcTransport handles JSON-RPC responses, RPC errors, and HTTP errors", async () => {
    const transport = new HttpJsonRpcTransport("http://127.0.0.1:9999/rpc", {
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { id: number; method: string };
        if (body.method === "ok.ping") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { pong: true } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.method === "err.rpc") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Internal Server Error", { status: 500 });
      },
    });

    const ok = await transport.request<{ pong: boolean }>("ok.ping");
    assert.strictEqual(ok.pong, true);

    await assert.rejects(
      () => transport.request("err.rpc"),
      (err: unknown) => err instanceof BridgeRpcError && err.code === -32601,
    );

    await assert.rejects(
      () => transport.request("err.http"),
      (err: unknown) => err instanceof BridgeRpcError && err.code === 500,
    );

    transport.close();
  });

  it("CliJsonRpcTransport communicates over stdio JSON-RPC with a child process", async () => {
    const cli = new CliJsonRpcTransport({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i).trim();b=b.slice(i+1);if(!l)continue;const m=JSON.parse(l);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{echoMethod:m.method,echoParams:m.params}})+'\\n');}});",
      ],
      defaultTimeoutMs: 5000,
    });

    try {
      const bridge = new FreeCadBridge({ transport: cli });
      const res = await bridge.evalPython("1 + 1");
      assert.deepStrictEqual(res, {
        echoMethod: "freecad.evalPython",
        echoParams: { code: "1 + 1" },
      });
    } finally {
      cli.close();
    }
  });
});
