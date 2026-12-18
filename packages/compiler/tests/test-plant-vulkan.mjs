#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Track P2-A End-to-End Verification: Code-First Water Plant Model, Native GFX1 App, & Live Vulkan Render.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { applyProjectionEdits, buildProjection, posToOffset } from "../host/lsp-projection.mjs";
import { decodeGfxCmdBuf } from "../host/wgpu-bridge.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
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

const tmpFiles = [
  "dist/tmp_plant_pbr.gfxcmd",
  "dist/tmp_plant_xray.gfxcmd",
  "dist/tmp_plant_vert.spv",
  "dist/tmp_plant_pbr_frag.spv",
  "dist/tmp_plant_xray_frag.spv",
  "dist/tmp_plant_water_frag.spv",
  "dist/tmp_plant_particles_frag.spv",
  "dist/tmp_plant_pbr.ppm",
  "dist/tmp_plant_xray.ppm",
];

try {
  // 1. Verify examples/water-plant/plant.ms projection & surgical @view writeback
  console.log("1. Verifying examples/water-plant/plant.ms via buildProjection + applyProjectionEdits...");
  const plantPath = path.join(pkgDir, "examples/water-plant/plant.ms");
  const plantUri = `file://${plantPath}`;
  const plantSrc = fs.readFileSync(plantPath, "utf8");

  const proj = buildProjection({ uri: plantUri, text: plantSrc });
  assert.equal(proj.languageId, "modelscript");
  assert.equal(proj.sheets.length, 2, `expected 2 sheets, got ${proj.sheets.length}`);
  assert.equal(proj.sheets[0].id, "P-201");
  assert.equal(proj.sheets[0].title, "Intake & Pre-Aeration");
  assert.equal(proj.sheets[1].id, "P-204");
  assert.equal(proj.sheets[1].title, "Permeate Recovery");

  assert.equal(proj.tours.length, 1, `expected 1 tour, got ${proj.tours.length}`);
  assert.equal(proj.tours[0].id, "overview");
  assert.equal(proj.tours[0].duration, 30.0);
  assert.deepEqual(proj.tours[0].stops, ["PMP-080101", "PMP-160101", "VLV-160102", "TNK-160100", "TNK-050100"]);

  assert.equal(proj.entities.length, 5, `expected 5 entities, got ${proj.entities.length}`);
  const valveEnt = proj.entities.find((e) => e.id === "ControlValve");
  assert.ok(valveEnt, "expected ControlValve entity");
  assert.equal(valveEnt.facets.tag, "VLV-160102");
  assert.equal(valveEnt.facets.d2.sheet, "P-204");
  assert.equal(valveEnt.facets.d2.jump3d, true);
  assert.equal(valveEnt.facets.vr.grab, "VrGrab.HingeY");
  assert.deepEqual(valveEnt.facets.vr.limits, [0.0, 1.0]);
  assert.equal(valveEnt.facets.vr.bind, "self.opening");

  assert.equal(proj.connections.length, 4, `expected 4 pipe connections, got ${proj.connections.length}`);

  const editRes = applyProjectionEdits({
    uri: plantUri,
    text: plantSrc,
    seq: 1,
    ops: [
      { op: "setPlacement2D", id: "ControlValve", x: 460, y: 360 },
      { op: "setTransform3D", id: "ControlValve", pos: [6.2, 1.0, 1.5] },
      { op: "setRoute2D", edgeId: "PermeatePump.out->ControlValve.in", points: [[244, 372], [350, 390], [460, 360]] },
      { op: "setParam", path: "ControlValve.opening", value: 0.65 },
    ],
  });
  assert.equal(editRes.rejected.length, 0, `unexpected rejected edits: ${JSON.stringify(editRes.rejected)}`);
  const editedSrc = applyTextEdits(plantSrc, editRes.changes[plantUri]);
  assert.ok(editedSrc.includes("pos: [460, 360]"), "expected surgical d2.pos writeback");
  assert.ok(editedSrc.includes("pos: [6.2, 1, 1.5]"), "expected surgical d3.pos writeback");
  assert.ok(editedSrc.includes("points: [[244, 372], [350, 390], [460, 360]]"), "expected surgical d2.points writeback");
  assert.ok(editedSrc.includes("param opening: f64 = 0.65;"), "expected param opening writeback");
  assert.ok(!editedSrc.includes("@diagram(") && !editedSrc.includes("@pose3d(") && !editedSrc.includes("@route("), "expected surgical @view preservation");
  console.log("   OK: plant.ms sheets (2), tour (5 stops), entities (5), connections (4), & surgical @view writeback verified");

  // 2. Compile examples/water-plant/plant_app.ms -> dist/plant_app.wasm
  console.log("2. Compiling examples/water-plant/plant_app.ms -> dist/plant_app.wasm...");
  run("node", [runWasm, "dist/msx.wasm", "examples/water-plant/plant_app.ms", "-o", "dist/plant_app.wasm"]);
  const appWasmBytes = fs.readFileSync(path.join(pkgDir, "dist/plant_app.wasm"));
  assert.ok(appWasmBytes.length > 4096, `expected non-trivial plant_app.wasm, got ${appWasmBytes.length}B`);

  // 3. Instantiate dist/plant_app.wasm and exercise API
  console.log("3. Instantiating dist/plant_app.wasm & exercising plant API...");
  let mem = null;
  const appMod = await WebAssembly.compile(appWasmBytes);
  const appInst = await WebAssembly.instantiate(appMod, {
    env: {
      host_print(pPtr, pLen) {
        if (!mem) return;
        process.stdout.write(Buffer.from(new Uint8Array(mem.buffer, pPtr >>> 0, pLen >>> 0)).toString("utf8"));
      },
      host_eprint(pPtr, pLen) {
        if (!mem) return;
        process.stderr.write(Buffer.from(new Uint8Array(mem.buffer, pPtr >>> 0, pLen >>> 0)).toString("utf8"));
      },
      host_read_file() { return -1; },
      host_write_file(pPtr, pLen, dPtr, dLen) {
        const dec = new TextDecoder();
        const filePath = dec.decode(new Uint8Array(mem.buffer, pPtr >>> 0, pLen >>> 0));
        const resolved = path.resolve(pkgDir, filePath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, new Uint8Array(mem.buffer, dPtr >>> 0, dLen >>> 0));
        return 0;
      },
      host_list_dir() { return -1; },
      host_exec() { return -1; },
      host_arg_count() { return 0; },
      host_arg_get() { return -1; },
      host_exit() {},
      host_thread_id() { return 0; },
      host_thread_spawn() { return -1; },
      host_http_post() { return -1; },
    },
  });
  mem = appInst.exports.memory;
  const ex = appInst.exports;

  function writeFrameViaWasm(relPath) {
    const ptr = ex.plantGetCmdBufPtr();
    const len = ex.plantGetCmdBufLen();
    assert.ok(ptr !== 0 && len > 64, `expected valid GFX1 cmdbuf, got ptr=${ptr}, len=${len}`);
    const pathBytes = Buffer.from(relPath, "utf8");
    // Write path bytes right at the end of memory-safe scratch? Better: write via host_write_file or copy after cmdbuf?
    // Even safer: use a temporary scratch offset or test plantWriteFrame using a small region at offset 16? No, 0..1024 might have globals.
    // Wait: let's check if we can pass a path via Memory or write via plantGetCmdBufPtr; let's also test plantWriteFrame directly!
    // Allocate a temporary buffer in memory by growing 1 page!
    const prevPages = mem.grow(1);
    const scratchPtr = prevPages * 65536;
    new Uint8Array(mem.buffer, scratchPtr, pathBytes.length).set(pathBytes);
    const wrc = ex.plantWriteFrame(scratchPtr, pathBytes.length);
    assert.equal(wrc, 0, `plantWriteFrame(${relPath}) failed with ${wrc}`);
    return new Uint8Array(mem.buffer.slice(ptr >>> 0, (ptr >>> 0) + len));
  }

  assert.equal(ex.plantInit(320, 240), 0, "plantInit(320, 240) failed");
  assert.equal(ex.plantGetXray(), 0);
  assert.equal(ex.plantGetVr(), 0);
  assert.equal(ex.plantGetMode(), 0);
  assert.equal(ex.plantGetActiveSheet(), 204);

  // Step 1: Solid PBR frame
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const pbrBytes = writeFrameViaWasm("dist/tmp_plant_pbr.gfxcmd");
  const pbrDecoded = decodeGfxCmdBuf(pbrBytes);
  assert.equal(pbrDecoded.width, 320);
  assert.equal(pbrDecoded.height, 240);
  assert.ok(pbrDecoded.textures.length >= 1, "expected sky TEX1 texture");

  // Step 2: X-Ray frame
  assert.equal(ex.plantToggleXray(), 1);
  assert.equal(ex.plantGetXray(), 1);
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const xrayBytes = writeFrameViaWasm("dist/tmp_plant_xray.gfxcmd");
  const xrayDecoded = decodeGfxCmdBuf(xrayBytes);
  assert.equal(xrayDecoded.width, 320);
  assert.equal(xrayDecoded.height, 240);
  assert.equal(ex.plantToggleXray(), 0);

  // Step 3: VR Stereo frame
  assert.equal(ex.plantToggleVr(), 1);
  assert.equal(ex.plantGetVr(), 1);
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const vrPtr = ex.plantGetCmdBufPtr();
  const vrLen = ex.plantGetCmdBufLen();
  const vrDecoded = decodeGfxCmdBuf(new Uint8Array(mem.buffer.slice(vrPtr >>> 0, (vrPtr >>> 0) + vrLen)));
  const vpCmds = vrDecoded.commands.filter((c) => c.op === 14);
  assert.ok(
    vpCmds.some((c) => c.arg0 === 0 && c.arg2 === 160 && c.arg3 === 240) &&
    vpCmds.some((c) => c.arg0 === 160 && c.arg2 === 160 && c.arg3 === 240),
    `expected left/right VR viewports in commands, got ${JSON.stringify(vpCmds)}`
  );
  assert.equal(ex.plantToggleVr(), 0);

  // Step 4: Mode & PID PiP toggles
  assert.equal(ex.plantToggleMode(), 1);
  assert.equal(ex.plantGetMode(), 1);
  assert.equal(ex.plantToggleMode(), 0);
  assert.equal(ex.plantTogglePid(), 1);
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  assert.equal(ex.plantTogglePid(), 0);

  // Step 5: Valve closure drops hydraulic flow speed
  const flowOpen = ex.plantGetFlowSpeed();
  assert.ok(flowOpen > 0.5, `expected positive open flow speed, got ${flowOpen}`);
  ex.plantSetValve(0.0);
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const flowClosed = ex.plantGetFlowSpeed();
  assert.ok(
    flowClosed > 0.0 && flowClosed < flowOpen * 0.5,
    `expected valve closure to drop flowSpeed from ${flowOpen} significantly, got ${flowClosed}`
  );
  ex.plantSetValve(0.85);
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const flowReopened = ex.plantGetFlowSpeed();
  assert.ok(flowReopened > flowOpen * 0.9, `expected flowSpeed recovery after reopening, got ${flowReopened}`);

  // Step 6: plantClick2d & plantSelectEntity camera flight
  const camX0 = ex.plantGetCamX();
  const camZ0 = ex.plantGetCamZ();
  const hitValve = ex.plantClick2d(468.0, 372.0);
  assert.equal(hitValve, 4, `expected hit on ControlValve (id=4), got ${hitValve}`);
  assert.equal(ex.plantGetSelectedEntity(), 4);
  assert.equal(ex.plantGetActiveSheet(), 204);

  for (let i = 0; i < 4; i += 1) {
    assert.equal(ex.plantTick(0.2, 0, 0.0, 0.0), 0);
  }
  const camX1 = ex.plantGetCamX();
  const camZ1 = ex.plantGetCamZ();
  // ControlValve camera stop is at (6.8, 2.1, 4.6), starting from (1.0, 3.0, 13.5)
  assert.ok(camX1 > camX0 + 1.0 && camZ1 < camZ0 - 2.0, `expected camera flight toward ControlValve stop, got (${camX1}, ${camZ1}) from (${camX0}, ${camZ0})`);

  const selPump = ex.plantSelectEntity(1);
  assert.equal(selPump, 1);
  assert.equal(ex.plantGetSelectedEntity(), 1);
  assert.equal(ex.plantGetActiveSheet(), 201);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(ex.plantTick(0.2, 0, 0.0, 0.0), 0);
  }
  assert.ok(ex.plantGetCamX() < camX1 - 3.0, `expected camera flight toward IntakePump (-10, 2.2, 6.2), got x=${ex.plantGetCamX()}`);

  assert.equal(ex.plantClick2d(-1.0, 5.0), 5);
  assert.equal(ex.plantGetSelectedEntity(), 5);
  assert.equal(ex.plantGetActiveSheet(), 204);

  ex.plantStartTour();
  assert.equal(ex.plantTick(0.5, 0, 0.0, 0.0), 0);
  console.log(`   OK: plantInit/Tick/VR/Mode/PID/Valve (${flowOpen.toFixed(3)} -> ${flowClosed.toFixed(3)} m/s)/Click2D/Flight verified`);

  // 4. Compile shaders to SPIR-V and render PBR & X-Ray frames with live ./dist/vk-gfx-ms
  console.log("4. Compiling PBR & X-Ray SPIR-V shaders and rendering on live Vulkan (./dist/vk-gfx-ms)...");
  run("node", ["host/ms.mjs", "std/platform/gfx/shaders/common_vert.ms", "--target=spirv", "-o", "dist/tmp_plant_vert.spv"]);
  run("node", ["host/ms.mjs", "std/platform/gfx/shaders/pbr_frag.ms", "--target=spirv", "-o", "dist/tmp_plant_pbr_frag.spv"]);
  run("node", ["host/ms.mjs", "std/platform/gfx/shaders/xray_frag.ms", "--target=spirv", "-o", "dist/tmp_plant_xray_frag.spv"]);

  if (spawnSync("which", ["spirv-val"], { encoding: "utf8" }).status === 0) {
    run("spirv-val", ["dist/tmp_plant_vert.spv"]);
    run("spirv-val", ["dist/tmp_plant_pbr_frag.spv"]);
    run("spirv-val", ["dist/tmp_plant_xray_frag.spv"]);
  }

  const vkBinPath = path.join(pkgDir, "dist/vk-gfx-ms");
  if (!fs.existsSync(vkBinPath)) {
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "host/vk-gfx.ms", "--dynamic", "-o", "dist/vk-gfx-ms"]);
    fs.chmodSync(vkBinPath, 0o755);
  }

  const pbrVulkan = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_plant_vert.spv",
      "dist/tmp_plant_pbr_frag.spv",
      "--cmdbuf",
      "dist/tmp_plant_pbr.gfxcmd",
      "--out",
      "dist/tmp_plant_pbr.ppm",
    ])
  );
  assert.equal(pbrVulkan.width, 320);
  assert.equal(pbrVulkan.height, 240);
  assert.ok(pbrVulkan.nonBlackPixels > 3000, `expected >3000 nonBlackPixels for PBR, got ${pbrVulkan.nonBlackPixels}`);

  const xrayVulkan = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_plant_vert.spv",
      "dist/tmp_plant_xray_frag.spv",
      "--cmdbuf",
      "dist/tmp_plant_xray.gfxcmd",
      "--out",
      "dist/tmp_plant_xray.ppm",
    ])
  );
  assert.equal(xrayVulkan.width, 320);
  assert.equal(xrayVulkan.height, 240);
  assert.ok(xrayVulkan.nonBlackPixels > 3000, `expected >3000 nonBlackPixels for X-Ray, got ${xrayVulkan.nonBlackPixels}`);
  assert.notEqual(pbrVulkan.checksum, xrayVulkan.checksum, "expected distinct Vulkan checksums between PBR and X-Ray");

  const pbrPpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_pbr.ppm"));
  const xrayPpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_xray.ppm"));
  const hdr = "P6\n320 240\n255\n";
  assert.ok(pbrPpm.subarray(0, hdr.length).toString("ascii") === hdr, "expected valid P6 320x240 PBR PPM header");
  assert.ok(xrayPpm.subarray(0, hdr.length).toString("ascii") === hdr, "expected valid P6 320x240 X-Ray PPM header");
  assert.notEqual(Buffer.compare(pbrPpm, xrayPpm), 0, "expected distinct PPM pixel buffers between PBR and X-Ray");

  let pbrGeomPx = 0;
  let xrayGeomPx = 0;
  for (let i = hdr.length; i + 2 < pbrPpm.length; i += 3) {
    if (pbrPpm[i] !== 24 || pbrPpm[i + 1] !== 38 || pbrPpm[i + 2] !== 62) pbrGeomPx++;
    if (xrayPpm[i] !== 8 || xrayPpm[i + 1] !== 17 || xrayPpm[i + 2] !== 30) xrayGeomPx++;
  }
  assert.ok(pbrGeomPx > 3000, `expected >3000 PBR geometry pixels over background, got ${pbrGeomPx}`);
  assert.ok(xrayGeomPx > 3000, `expected >3000 X-Ray geometry pixels over background, got ${xrayGeomPx}`);

  console.log(
    `   OK: Vulkan (${pbrVulkan.device}) rendered PBR (${pbrVulkan.nonBlackPixels} nonBlack, ${pbrGeomPx} geomPx, checksum=${pbrVulkan.checksum}) & X-Ray (${xrayVulkan.nonBlackPixels} nonBlack, ${xrayGeomPx} geomPx, checksum=${xrayVulkan.checksum})`
  );

  // 5. Track P3-A: Dynamic LSP-Hydrated SceneIr & Multi-Shader Registration
  console.log("5. Verifying Track P3-A dynamic SceneIr hydration & multi-shader registration...");
  run("node", ["host/ms.mjs", "std/platform/gfx/shaders/water_frag.ms", "--target=spirv", "-o", "dist/tmp_plant_water_frag.spv"]);
  run("node", ["host/ms.mjs", "std/platform/gfx/shaders/particles_frag.ms", "--target=spirv", "-o", "dist/tmp_plant_particles_frag.spv"]);

  const vertSpv = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_vert.spv"));
  const pbrSpv = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_pbr_frag.spv"));
  const waterSpv = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_water_frag.spv"));
  const xraySpv = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_xray_frag.spv"));
  const partSpv = fs.readFileSync(path.join(pkgDir, "dist/tmp_plant_particles_frag.spv"));

  function allocWasmBytes(bytes) {
    const pages = Math.ceil(bytes.length / 65536) || 1;
    const prevPages = mem.grow(pages);
    const ptr = prevPages * 65536;
    new Uint8Array(mem.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  function registerSpv(kind, fragBytes) {
    const vPtr = allocWasmBytes(vertSpv);
    const fPtr = allocWasmBytes(fragBytes);
    return ex.plantRegisterShader(kind, vPtr, vertSpv.length, fPtr, fragBytes.length);
  }

  const shPbr = registerSpv(0, pbrSpv);
  const shWater = registerSpv(1, waterSpv);
  const shXray = registerSpv(2, xraySpv);
  const shParticles = registerSpv(3, partSpv);
  assert.ok(shPbr >= 1 && shWater >= 1 && shXray >= 1 && shParticles >= 1, `expected valid shader IDs, got ${(shPbr, shWater, shXray, shParticles)}`);

  ex.plantClearScene();
  const tag1 = Buffer.from("PMP-DYN-1", "utf8");
  const tag2 = Buffer.from("TNK-DYN-2", "utf8");
  const tag3 = Buffer.from("TNK-DYN-3", "utf8");
  const tag1Ptr = allocWasmBytes(tag1);
  const tag2Ptr = allocWasmBytes(tag2);
  const tag3Ptr = allocWasmBytes(tag3);

  const e1Id = ex.plantAddEntity(tag1Ptr, tag1.length, 201, 120.0, 300.0, 64.0, 64.0, 4, 1, -7.0, 0.0, 2.0, 0.0, 0.0, 0.0, 1.1, 1.1, 1.1, 6, 0xffeb8033 | 0, 0.75, 0.32, 0, 0, 0.0, 1.0);
  const e2Id = ex.plantAddEntity(tag2Ptr, tag2.length, 201, 400.0, 280.0, 140.0, 110.0, 4, 4, -1.5, 0.0, 2.0, 0.0, 0.0, 0.0, 1.0, 0.9, 1.0, 5, 0xffa39485 | 0, 0.15, 0.65, 0, 0, 0.0, 1.0);
  const e3Id = ex.plantAddEntity(tag3Ptr, tag3.length, 201, 700.0, 290.0, 120.0, 130.0, 4, 5, 5.5, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 4, 0xffdbccbd | 0, 0.82, 0.30, 0, 0, 0.0, 1.0);
  assert.equal(e1Id, 1);
  assert.equal(e2Id, 2);
  assert.equal(e3Id, 3);

  const r1Id = ex.plantAddRoute(e1Id, e2Id, 201, 1, 0, 0.30, 2.2);
  const r2Id = ex.plantAddRoute(e2Id, e3Id, 201, 1, 0, 0.28, 1.8);
  assert.equal(r1Id, 1);
  assert.equal(r2Id, 2);
  assert.ok(Math.abs(ex.plantGetFlowSpeed() - 2.2) < 0.01, `expected dynamic route flowSpeed=2.2, got ${ex.plantGetFlowSpeed()}`);

  ex.plantSetEntityPose3d(e1Id, -6.0, 0.0, 2.5, 0.0, 0.25, 0.0);
  ex.plantSetEntityPose2d(e1Id, 160.0, 310.0);
  assert.equal(ex.plantClick2d(160.0, 310.0), e1Id, "expected plantClick2d to hit updated 2D pose");

  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const dynPtr = ex.plantGetCmdBufPtr();
  const dynLen = ex.plantGetCmdBufLen();
  assert.ok(dynPtr !== 0 && dynLen > 64, "expected valid dynamic GFX1 cmdbuf");
  const dynDecoded = decodeGfxCmdBuf(new Uint8Array(mem.buffer.slice(dynPtr >>> 0, (dynPtr >>> 0) + dynLen)));
  const setShaderCmds = dynDecoded.commands.filter((c) => c.op === 15);
  assert.ok(setShaderCmds.some((c) => c.arg0 === shPbr), "expected PBR shader bind in dynamic frame");
  assert.ok(setShaderCmds.some((c) => c.arg0 === shWater), "expected Water shader bind in dynamic frame");
  assert.ok(setShaderCmds.some((c) => c.arg0 === shParticles), "expected Particles shader bind in dynamic frame");

  assert.equal(ex.plantToggleXray(), 1);
  assert.equal(ex.plantTick(0.016, 0, 0.0, 0.0), 0);
  const dynXrayPtr = ex.plantGetCmdBufPtr();
  const dynXrayLen = ex.plantGetCmdBufLen();
  const dynXrayDecoded = decodeGfxCmdBuf(new Uint8Array(mem.buffer.slice(dynXrayPtr >>> 0, (dynXrayPtr >>> 0) + dynXrayLen)));
  const xrayShaderCmds = dynXrayDecoded.commands.filter((c) => c.op === 15);
  assert.ok(xrayShaderCmds.some((c) => c.arg0 === shXray), "expected X-Ray shader bind in X-Ray mode");
  assert.equal(ex.plantToggleXray(), 0);
  console.log(`   OK: Dynamic SceneIr (3 entities, 2 routes), Pose2D/3D, & 4 SPIR-V shaders (${setShaderCmds.length} shader binds) verified`);

  console.log("ALL TRACK P2-A & P3-A WATER PLANT & VULKAN TESTS PASSED!");
} finally {
  for (const rel of tmpFiles) {
    const abs = path.join(pkgDir, rel);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  }
}
