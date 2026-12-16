#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { applyProjectionEdits, buildProjection, handleRuntimeCommand, posToOffset } from "../host/lsp-projection.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");

function rpcFrame(obj) {
  const body = JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function parseRpcFrames(stdout) {
  const msgs = [];
  let buf = Buffer.from(stdout, "utf8");
  while (buf.length > 0) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const hdr = buf.subarray(0, sep).toString("ascii");
    const m = hdr.match(/Content-Length:\s*(\d+)/i);
    if (!m) break;
    const len = parseInt(m[1], 10);
    const bodyStart = sep + 4;
    if (buf.length < bodyStart + len) break;
    msgs.push(JSON.parse(buf.subarray(bodyStart, bodyStart + len).toString("utf8")));
    buf = buf.subarray(bodyStart + len);
  }
  return msgs;
}

function applyTextEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => posToOffset(text, b.range.start) - posToOffset(text, a.range.start));
  let out = text;
  for (const ed of sorted) {
    const s = posToOffset(out, ed.range.start);
    const e = posToOffset(out, ed.range.end);
    out = out.slice(0, s) + ed.newText + out.slice(e);
  }
  return out;
}

// 1. Live stdio LSP round-trip (modelscript/ prefix, projection, inverse edits, runtimeCommand)
{
  const uri = "file:///proj_test.ms";
  const src = [
    '@diagram(x=10, y=20)',
    '@icon(ref="resistor.svg")',
    '@pose3d(pos=[1, 0, 0], rot=[0, 0, 0])',
    '@vr(grab="plane-xz", snap=0.05)',
    '@ui_app(entry="panel.ms", bind={ r: "R1.resistance" })',
    '@stream(bufferId="sim_0", stride=4, layout=["t", "v", "i", "p"], targets=["R1"])',
    'entity R1 {',
    '  @ui(widget="slider", min=1, max=1000, unit="Ohm")',
    '  param resistance: f64 = 100;',
    '  param base: f64 = 5;',
    '  param derived: f64 = 2 * base;',
    '  param body: any = box(10, 20, 30);',
    '  param boss: any = extrude(2 * base);',
    '}',
    '@pose3d(pos=[0, 0, 0])',
    'entity Wall1 {',
    '  param length: f64 = 4;',
    '}',
    'connect(R1.n, R1.p);',
    '',
  ].join("\n");

  const rpcIn =
    rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, version: 1, text: src } } }) +
    rpcFrame({ jsonrpc: "2.0", id: 2, method: "modelscript/getProjection", params: { uri, views: ["2d-floorplan"] } }) +
    rpcFrame({
      jsonrpc: "2.0",
      id: 3,
      method: "modelscript/applyProjectionEdits",
      params: {
        uri,
        seq: 7,
        ops: [
          { op: "setParam", path: "R1.resistance", value: 220 },
          { op: "setParam", path: "R1.derived", value: 99 },
          { op: "setPlacement2D", id: "R1", x: 150, y: 240 },
          { op: "setTransform3D", id: "R1", pos: [2, 1, 0] },
          { op: "setRoute2D", edgeId: "R1.n->R1.p", points: [[0, 0], [50, 0]] },
          { op: "pushPullFace", provenanceId: "R1.body.box#0", delta: 5 },
          { op: "pushPullFace", provenanceId: "R1.boss.extrude#0", delta: 3 },
          { op: "moveWall2D", id: "Wall1", deltaX: 1.5, deltaY: -0.5 },
          { op: "invokeUiAction", appId: "R1.app", action: "set", payload: { path: "R1.base", value: 8 } },
        ],
      },
    }) +
    rpcFrame({
      jsonrpc: "2.0",
      id: 4,
      method: "modelscript/runtimeCommand",
      params: { uri, command: "applyExternalForce", payload: { entityId: "R1", force: [0, 12, 0] } },
    }) +
    rpcFrame({ jsonrpc: "2.0", id: 5, method: "shutdown" }) +
    rpcFrame({ jsonrpc: "2.0", method: "exit" });

  const res = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: rpcIn, encoding: "utf8" });
  assert.equal(res.status, 0, `lsp-stdio exited ${res.status}: ${res.stderr}`);
  const msgs = parseRpcFrames(res.stdout);

  const initMsg = msgs.find((m) => m.id === 1);
  assert.equal(initMsg.result.serverInfo.name, "modelscript-lsp");
  assert.equal(initMsg.result.capabilities.experimental.modelscriptProjectionProvider, true);

  const projMsg = msgs.find((m) => m.id === 2);
  const proj = projMsg.result;
  assert.equal(proj.entities.length, 2);
  assert.equal(proj.entities[0].facets.d2.icon.ref, "resistor.svg");
  assert.equal(proj.entities[0].facets.vr.grab, "plane-xz");
  assert.equal(proj.params.find((p) => p.path === "R1.derived").editable, false);
  assert.equal(proj.primitives.length, 3);
  assert.equal(proj.streamBindings.length, 1);
  assert.equal(proj.uiApps.length, 1);
  assert.equal(proj.layers.length, 1);
  assert.equal(proj.layers[0].kind, "2d-floorplan");
  const fpSeg = proj.primitives.find((p) => p.kind === "floorplan-segment");
  assert.equal(fpSeg.entityId, "Wall1");
  assert.equal(fpSeg.x1, -2);
  assert.equal(fpSeg.x2, 2);

  const editMsg = msgs.find((m) => m.id === 3);
  assert.equal(editMsg.result.seq, 7);
  assert.equal(editMsg.result.rejected.length, 1);
  assert.equal(editMsg.result.rejected[0].code, "READ_ONLY_EXPR");

  const updated = applyTextEdits(src, editMsg.result.changes[uri]);
  assert.ok(updated.includes("param resistance: f64 = 220;"));
  assert.ok(updated.includes("param base: f64 = 8;"));
  assert.ok(updated.includes("@diagram(x=150, y=240)"));
  assert.ok(updated.includes("@pose3d(pos=[2, 1, 0], rot=[0, 0, 0])"));
  assert.ok(updated.includes("@route(points=[[0, 0], [50, 0]])"));
  assert.ok(updated.includes("box(10, 20, 35)"));
  assert.ok(updated.includes('extrude(2 * base).offsetFace(face("R1.boss.extrude#0"), 3)'));
  assert.ok(updated.includes("@pose3d(pos=[1.5, -0.5, 0])"));

  const rtMsg = msgs.find((m) => m.id === 4);
  assert.equal(rtMsg.result.ok, true);
  assert.equal(rtMsg.result.state.externalForces.length, 1);

  console.log("1. OK: modelscript-lsp projection, inverse edits, B-Rep TNP, and runtimeCommand verified");
}

// 2. Foreign language adapters (.mo, .urdf, .kicad_pcb, .sysml sidecar) + cross-language provenance
{
  // Modelica
  const moSrc = "model RC\n  Modelica.Electrical.Analog.Basic.Resistor R1(R=100);\nequation\nend RC;\n";
  const moProj = buildProjection({ uri: "file:///RC.mo", text: moSrc });
  assert.equal(moProj.languageId, "modelica");
  assert.equal(moProj.entities[0].id, "R1");
  const moEd = applyProjectionEdits({
    uri: "file:///RC.mo",
    text: moSrc,
    ops: [{ op: "setPlacement2D", id: "R1", x: 40, y: 60 }, { op: "connect", from: "R1.p", to: "R1.n" }],
  });
  const moNext = applyTextEdits(moSrc, moEd.changes["file:///RC.mo"]);
  assert.ok(moNext.includes("annotation(Placement(transformation(origin={40, 60})))"));
  assert.ok(moNext.includes("connect(R1.p, R1.n);"));

  // URDF
  const urdfSrc = '<robot name="bot"><link name="base_link"><origin xyz="0 0 0" rpy="0 0 0"/></link></robot>';
  const urdfEd = applyProjectionEdits({
    uri: "file:///bot.urdf",
    text: urdfSrc,
    ops: [{ op: "setTransform3D", id: "base_link", pos: [1, 2, 3] }],
  });
  assert.ok(applyTextEdits(urdfSrc, urdfEd.changes["file:///bot.urdf"]).includes('xyz="1 2 3"'));

  // KiCad
  const pcbSrc = '(kicad_pcb (footprint "R_0603" (at 10 20 90)))';
  const pcbEd = applyProjectionEdits({
    uri: "file:///board.kicad_pcb",
    text: pcbSrc,
    ops: [{ op: "setPlacement2D", id: "R_0603#0", x: 15, y: 25, rot: 180 }],
  });
  assert.ok(applyTextEdits(pcbSrc, pcbEd.changes["file:///board.kicad_pcb"]).includes("(at 15 25 180)"));

  // SysML sidecar fallback
  const sysmlSrc = "part def Motor {\n}\n";
  const sysEd = applyProjectionEdits({
    uri: "file:///motor.sysml",
    text: sysmlSrc,
    ops: [{ op: "setPlacement2D", id: "Motor", x: 100, y: 200 }],
  });
  assert.equal(sysEd.sidecar.uri, "file:///motor.sysml.mslayout.json");
  assert.ok(sysEd.sidecar.content.includes('"x": 100'));

  console.log("2. OK: Foreign language adapters (Modelica, URDF, KiCad, SysML sidecar) verified");
}

// 3. Cross-file @provenance(originUri) WorkspaceEdit & visual-only backdating notification
{
  const moUri = "file:///OriginRC.mo";
  const msUri = "file:///LoweredRC.ms";
  const moSrc = "model OriginRC\n  Modelica.Electrical.Analog.Basic.Resistor R1(R=100);\nequation\nend OriginRC;\n";
  const msSrc = [
    '@provenance(originUri="file:///OriginRC.mo", originLine=1)',
    '@diagram(x=10, y=20)',
    'entity R1 {',
    '  param R: f64 = 100;',
    '}',
    '',
  ].join("\n");
  const msEdited = msSrc.replace("@diagram(x=10, y=20)", "@diagram(x=99, y=42)");

  const rpcIn =
    rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: moUri, version: 1, text: moSrc } } }) +
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: msUri, version: 1, text: msSrc } } }) +
    rpcFrame({
      jsonrpc: "2.0",
      id: 2,
      method: "modelscript/applyProjectionEdits",
      params: { uri: msUri, targetMode: "origin", ops: [{ op: "setPlacement2D", id: "R1", x: 77, y: 88 }] },
    }) +
    rpcFrame({
      jsonrpc: "2.0",
      method: "textDocument/didChange",
      params: { textDocument: { uri: msUri, version: 2 }, contentChanges: [{ text: msEdited }] },
    }) +
    rpcFrame({ jsonrpc: "2.0", id: 3, method: "shutdown" }) +
    rpcFrame({ jsonrpc: "2.0", method: "exit" });

  const res = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: rpcIn, encoding: "utf8" });
  assert.equal(res.status, 0, `lsp-stdio exited ${res.status}: ${res.stderr}`);
  const msgs = parseRpcFrames(res.stdout);

  const originEditMsg = msgs.find((m) => m.id === 2);
  assert.ok(Array.isArray(originEditMsg.result.changes[moUri]), "expected WorkspaceEdit targeting originUri (.mo)");
  const updatedMo = applyTextEdits(moSrc, originEditMsg.result.changes[moUri]);
  assert.ok(updatedMo.includes("origin={77, 88}"));

  const invNotif = msgs.find((m) => m.method === "modelscript/projectionInvalidated" && m.params?.uri === msUri);
  assert.equal(invNotif.params.backdatedSemantic, true);

  console.log("3. OK: Cross-file @provenance WorkspaceEdit & backdatedSemantic projectionInvalidated verified");
}

// 4. Composite @view({ ... }) projection & surgical writeback
{
  const uri = "file:///view_valve.ms";
  const src = [
    "@view({",
    '  tag: "VLV-160102",',
    "  d2: { sheet: P204, pos: [520, 410], size: [48, 48], icon: Icon.GateValve, jump3d: true },",
    "  d3: { pos: [14.8, 0.9, 4.2], mat: { albedo: 0x16a34a, metallic: 0.7, roughness: 0.35 } },",
    "  vr: { grab: VrGrab.HingeY, limits: [0, 1], bind: self.opening },",
    "})",
    "entity GateValve {",
    "  param opening: f64 = 0.75;",
    "}",
    "",
  ].join("\n");

  const proj = buildProjection({ uri, text: src });
  assert.equal(proj.entities.length, 1);
  const ent = proj.entities[0];
  assert.equal(ent.id, "GateValve");
  assert.equal(ent.facets.tag, "VLV-160102");
  assert.equal(ent.facets.d2.sheet, "P204");
  assert.equal(ent.facets.d2.x, 520);
  assert.equal(ent.facets.d2.y, 410);
  assert.equal(ent.facets.d2.w, 48);
  assert.equal(ent.facets.d2.h, 48);
  assert.equal(ent.facets.d2.icon, "Icon.GateValve");
  assert.equal(ent.facets.d2.jump3d, true);
  assert.deepEqual(ent.facets.d3.pos, [14.8, 0.9, 4.2]);
  assert.equal(ent.facets.d3.mat.albedo, 0x16a34a);
  assert.equal(ent.facets.d3.mat.metallic, 0.7);
  assert.equal(ent.facets.d3.mat.roughness, 0.35);
  assert.equal(ent.facets.vr.grab, "VrGrab.HingeY");
  assert.deepEqual(ent.facets.vr.limits, [0, 1]);
  assert.equal(ent.facets.vr.bind, "self.opening");

  const ed = applyProjectionEdits({
    uri,
    text: src,
    seq: 1,
    ops: [
      { op: "setPlacement2D", id: "GateValve", x: 600, y: 450 },
      { op: "setTransform3D", id: "GateValve", pos: [15.5, 1.2, 4.2] },
    ],
  });
  assert.equal(ed.rejected.length, 0);
  const updated = applyTextEdits(src, ed.changes[uri]);
  assert.ok(updated.includes("pos: [600, 450]"), `expected updated d2.pos in:\n${updated}`);
  assert.ok(updated.includes("pos: [15.5, 1.2, 4.2]"), `expected updated d3.pos in:\n${updated}`);
  assert.ok(updated.includes("icon: Icon.GateValve"), "expected typed Icon.GateValve preserved");
  assert.ok(updated.includes("vr: { grab: VrGrab.HingeY, limits: [0, 1], bind: self.opening }"), "expected vr preserved");
  assert.ok(updated.includes("albedo: 0x16a34a"), "expected hex albedo preserved");
  assert.ok(!updated.includes("@diagram(") && !updated.includes("@pose3d("), "expected no separate flat annotations inserted");

  console.log("4. OK: Composite @view({ ... }) projection & surgical writeback verified");
}

// 5. @sheet, @tour, @view connect() setRoute2D surgical writeback, and handleRuntimeCommand (setParam, selectTag)
{
  const uri = "file:///view_sheet_tour.ms";
  const src = [
    '@sheet({ id: "P204", title: "Main Flowsheet", layout: LayoutKind.Orthogonal, coordSys: CoordSys.YDown })',
    '@tour(id="plant-tour", title="Valve Walkthrough", stops=[{ tag: "VLV-160102", eye: [16, 2, 6], target: [14, 1, 4], fov: 60 }])',
    "param globalGain: f64 = 1.5;",
    "@sheet(id=\"P205\", title=\"Sub Sheet\")",
    "@view({ tag: \"VLV-160102\", d2: { sheet: P204, pos: [100, 200] } })",
    "entity ValveA {",
    "  param opening: f64 = 0.5;",
    "}",
    "entity PumpB {",
    "}",
    "@view({",
    "  d2: { sheet: P204, points: [[100, 200], [180, 200]] },",
    "  d3: { pipe: 0.25, flowSpeed: 1.8 },",
    "})",
    "connect(ValveA.out, PumpB.in);",
    "@view({ d2: { sheet: P204, route: [[10, 20], [30, 40]] }, d3: { pipe: 0.1 } })",
    "connect(PumpB.out, ValveA.in);",
    "",
  ].join("\n");

  const proj = buildProjection({ uri, text: src });
  assert.equal(proj.sheets.length, 2);
  assert.equal(proj.sheets[0].id, "P204");
  assert.equal(proj.sheets[0].title, "Main Flowsheet");
  assert.equal(proj.sheets[0].layout, "LayoutKind.Orthogonal");
  assert.equal(proj.sheets[1].id, "P205");
  assert.equal(proj.sheets[1].entityId, "ValveA");

  assert.equal(proj.tours.length, 1);
  assert.equal(proj.tours[0].id, "plant-tour");
  assert.equal(proj.tours[0].title, "Valve Walkthrough");
  assert.equal(proj.tours[0].stops.length, 1);
  assert.equal(proj.tours[0].stops[0].tag, "VLV-160102");

  // Ensure foreign adapters default sheets and tours to []
  const moProj = buildProjection({ uri: "file:///empty.mo", text: "model M\nend M;\n" });
  assert.deepEqual(moProj.sheets, []);
  assert.deepEqual(moProj.tours, []);

  // Surgical setRoute2D writeback on @view({ d2: { points: ... } }) and @view({ d2: { route: ... } })
  const ed = applyProjectionEdits({
    uri,
    text: src,
    seq: 2,
    ops: [
      { op: "setRoute2D", edgeId: "ValveA.out->PumpB.in", points: [[100, 200], [140, 260], [180, 200]] },
      { op: "setRoute2D", edgeId: "PumpB.out->ValveA.in", points: [[10, 20], [20, 35], [30, 40]] },
    ],
  });
  assert.equal(ed.rejected.length, 0);
  const updated = applyTextEdits(src, ed.changes[uri]);
  assert.ok(updated.includes("points: [[100, 200], [140, 260], [180, 200]]"), `expected patched d2.points in:\n${updated}`);
  assert.ok(updated.includes("route: [[10, 20], [20, 35], [30, 40]]"), `expected patched d2.route in:\n${updated}`);
  assert.ok(updated.includes("d3: { pipe: 0.25, flowSpeed: 1.8 }"), "expected d3 pipe metadata preserved");
  assert.ok(!updated.includes("@route("), "expected no separate @route(...) annotation inserted");

  // handleRuntimeCommand: setParam & selectTag
  const r1 = handleRuntimeCommand({ uri, command: "setParam", payload: { path: "ValveA.opening", value: 0.85 } });
  assert.equal(r1.ok, true);
  assert.equal(r1.state.paramOverrides["ValveA.opening"], 0.85);
  const r2 = handleRuntimeCommand({ uri, command: "selectTag", payload: { tag: "VLV-160102" } });
  assert.equal(r2.ok, true);
  assert.equal(r2.state.selectedTag, "VLV-160102");
  assert.equal(r2.state.paramOverrides["ValveA.opening"], 0.85);
  const r3 = handleRuntimeCommand({ uri, command: "selectTag", payload: {} });
  assert.equal(r3.state.selectedTag, null);

  console.log("5. OK: @sheet, @tour, @view connect setRoute2D writeback, and runtimeCommand setParam/selectTag verified");
}
