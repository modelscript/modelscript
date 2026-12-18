// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end verification of the Vulkan / WebGPU / Bare-Metal 2D & 3D graphics library (std/gfx).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createWebGpuImports, decodeGfxCmdBuf } from "../host/wgpu-bridge.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const distDir = path.join(pkgDir, "dist");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

const tmpFiles = [
  "dist/tmp_gfx_vert.spv",
  "dist/tmp_gfx_frag.spv",
  "dist/tmp_gfx_lit_vert.spv",
  "dist/tmp_gfx_lit_frag.spv",
  "dist/tmp_gfx_tex_frag.spv",
  "dist/tmp_gfx_pbr_vert.spv",
  "dist/tmp_gfx_pbr_frag.spv",
  "dist/tmp_gfx_vert.wgsl",
  "dist/tmp_gfx_frag.wgsl",
  "dist/tmp_gfx_lit_vert.wgsl",
  "dist/tmp_gfx_lit_frag.wgsl",
  "dist/tmp_gfx_tex_frag.wgsl",
  "dist/tmp_gfx_pbr_vert.wgsl",
  "dist/tmp_gfx_pbr_frag.wgsl",
  "dist/tmp_gfx_2d3d.wasm",
  "dist/tmp_gfx_atlas.wasm",
  "dist/tmp_gfx_comp.wasm",
  "dist/tmp_gfx.gfxcmd",
  "dist/tmp_gfx_2d.gfxcmd",
  "dist/tmp_gfx_rt.gfxcmd",
  "dist/tmp_gfx_tri.ppm",
  "dist/tmp_gfx_scene.ppm",
  "dist/tmp_gfx_lit_scene.ppm",
  "dist/tmp_gfx_tex_scene.ppm",
  "dist/tmp_gfx_pbr_scene.ppm",
  "dist/tmp_gfx_rt_scene.ppm",
  "dist/tmp_gfx_bm.bin",
  "dist/tmp_gfx_bm.efi",
  "dist/tmp_gfx_venus.wasm",
  "dist/tmp_gfx_qemu.elf",
  "dist/tmp_gfx_qemu_serial.log",
  "dist/tmp_gfx_qemu_gl_serial.log",
];

try {
  console.log("1. Rebuilding SPIR-V and WGSL compiler backends...");
  run("node", [runWasm, "dist/msx.wasm", "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"]);
  run("node", [runWasm, "dist/msx.wasm", "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"]);

  console.log("2. Compiling & validating SPIR-V vertex/fragment shaders (unlit + lit/UV + textured + PBR/shadow)...");
  run("node", ["host/ms.mjs", "tests/gfx-shader-vert.ms", "--target=spirv", "-o", "dist/tmp_gfx_vert.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-frag.ms", "--target=spirv", "-o", "dist/tmp_gfx_frag.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-lit-vert.ms", "--target=spirv", "-o", "dist/tmp_gfx_lit_vert.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-lit-frag.ms", "--target=spirv", "-o", "dist/tmp_gfx_lit_frag.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-tex-frag.ms", "--target=spirv", "-o", "dist/tmp_gfx_tex_frag.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-pbr-vert.ms", "--target=spirv", "-o", "dist/tmp_gfx_pbr_vert.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-pbr-frag.ms", "--target=spirv", "-o", "dist/tmp_gfx_pbr_frag.spv"]);
  run("spirv-val", ["dist/tmp_gfx_vert.spv"]);
  run("spirv-val", ["dist/tmp_gfx_frag.spv"]);
  run("spirv-val", ["dist/tmp_gfx_lit_vert.spv"]);
  run("spirv-val", ["dist/tmp_gfx_lit_frag.spv"]);
  run("spirv-val", ["dist/tmp_gfx_tex_frag.spv"]);
  run("spirv-val", ["dist/tmp_gfx_pbr_vert.spv"]);
  run("spirv-val", ["dist/tmp_gfx_pbr_frag.spv"]);
  console.log("   OK: unlit, lit+UV, textured, & PBR/shadow SPIR-V binaries passed spirv-val");

  console.log("3. Compiling WGSL vertex/fragment shaders (unlit + lit/UV + textured + PBR/shadow)...");
  run("node", ["host/ms.mjs", "tests/gfx-shader-vert.ms", "--target=wgsl", "-o", "dist/tmp_gfx_vert.wgsl"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-frag.ms", "--target=wgsl", "-o", "dist/tmp_gfx_frag.wgsl"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-lit-vert.ms", "--target=wgsl", "-o", "dist/tmp_gfx_lit_vert.wgsl"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-lit-frag.ms", "--target=wgsl", "-o", "dist/tmp_gfx_lit_frag.wgsl"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-tex-frag.ms", "--target=wgsl", "-o", "dist/tmp_gfx_tex_frag.wgsl"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-pbr-vert.ms", "--target=wgsl", "-o", "dist/tmp_gfx_pbr_vert.wgsl"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-pbr-frag.ms", "--target=wgsl", "-o", "dist/tmp_gfx_pbr_frag.wgsl"]);
  const vertWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_vert.wgsl"), "utf8");
  const fragWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_frag.wgsl"), "utf8");
  const litVertWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_lit_vert.wgsl"), "utf8");
  const litFragWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_lit_frag.wgsl"), "utf8");
  const texFragWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_tex_frag.wgsl"), "utf8");
  const pbrVertWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_pbr_vert.wgsl"), "utf8");
  const pbrFragWgsl = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_pbr_frag.wgsl"), "utf8");
  assert.ok(vertWgsl.includes("@vertex"), "expected @vertex in vert WGSL");
  assert.ok(vertWgsl.includes("_ms_ubo"), "expected _ms_ubo uniform buffer in vert WGSL");
  assert.ok(fragWgsl.includes("@fragment"), "expected @fragment in frag WGSL");
  assert.ok(litVertWgsl.includes("@location(2) normal: vec3<f32>"), "expected normal attr in lit vert WGSL");
  assert.ok(litVertWgsl.includes("@location(3) uv: vec2<f32>"), "expected uv attr in lit vert WGSL");
  assert.ok(litFragWgsl.includes("_in_normal"), "expected _in_normal in lit frag WGSL");
  assert.ok(litFragWgsl.includes("_in_uv"), "expected _in_uv in lit frag WGSL");
  assert.ok(texFragWgsl.includes("_ms_tex") && texFragWgsl.includes("_ms_samp"), "expected texture_2d + sampler in tex frag WGSL");
  assert.ok(texFragWgsl.includes("textureSample("), "expected textureSample in tex frag WGSL");
  assert.ok(pbrVertWgsl.includes("@vertex") && pbrVertWgsl.includes("_ms_ubo"), "expected @vertex + _ms_ubo in PBR vert WGSL");
  assert.ok(pbrFragWgsl.includes("@fragment") && pbrFragWgsl.includes("textureSample("), "expected @fragment + textureSample in PBR frag WGSL");
  console.log("   OK: WGSL @vertex/@fragment (unlit, lit+UV, textured, & PBR/shadow) shaders verified");

  console.log("4. Compiling & running 2D + 3D RHI / software rasterizer test in WASM...");
  run("node", [runWasm, "dist/msx.wasm", "tests/gfx-2d-3d-test.ms", "-o", "dist/tmp_gfx_2d3d.wasm"]);
  const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_2d3d.wasm"));
  let mem = null;
  const mod = await WebAssembly.compile(wasmBytes);
  const inst = await WebAssembly.instantiate(mod, {
    env: {
      host_print() {},
      host_eprint() {},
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
  mem = inst.exports.memory;
  const rc = inst.exports.runGfx2d3dTest();
  assert.equal(rc, 0, `runGfx2d3dTest failed with code ${rc}`);
  assert.ok(fs.existsSync(path.join(pkgDir, "dist/tmp_gfx.gfxcmd")), "expected dist/tmp_gfx.gfxcmd");
  assert.ok(fs.existsSync(path.join(pkgDir, "dist/tmp_gfx_2d.gfxcmd")), "expected dist/tmp_gfx_2d.gfxcmd");
  assert.ok(fs.existsSync(path.join(pkgDir, "dist/tmp_gfx_rt.gfxcmd")), "expected dist/tmp_gfx_rt.gfxcmd");

  run("node", [runWasm, "dist/msx.wasm", "std/platform/gfx/text_atlas.ms", "-o", "dist/tmp_gfx_atlas.wasm"]);
  const atlasMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_atlas.wasm")));
  const atlasExp = WebAssembly.Module.exports(atlasMod).map((e) => e.name);
  assert.ok(atlasExp.includes("gfxTextAtlasCreate") && atlasExp.includes("gfxTextAtlasDrawString"));

  run("node", [runWasm, "dist/msx.wasm", "std/platform/gfx/compositor_gpu.ms", "-o", "dist/tmp_gfx_comp.wasm"]);
  const compMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_comp.wasm")));
  const compExp = WebAssembly.Module.exports(compMod).map((e) => e.name);
  assert.ok(compExp.includes("gfxPresentBridgeCreate") && compExp.includes("gfxPresentBridgeCompose"));

  run("node", [runWasm, "dist/msx.wasm", "tests/gfx-phase0-ir.ms", "-o", "dist/tmp_gfx_phase0.wasm"]);
  const phase0WasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_phase0.wasm"));
  let phase0Mem = null;
  const phase0Mod = await WebAssembly.compile(phase0WasmBytes);
  const phase0Inst = await WebAssembly.instantiate(phase0Mod, {
    env: {
      host_print() {},
      host_eprint() {},
      host_read_file() { return -1; },
      host_write_file(pPtr, pLen, dPtr, dLen) {
        const dec = new TextDecoder();
        const filePath = dec.decode(new Uint8Array(phase0Mem.buffer, pPtr >>> 0, pLen >>> 0));
        const resolved = path.resolve(pkgDir, filePath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, new Uint8Array(phase0Mem.buffer, dPtr >>> 0, dLen >>> 0));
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
  phase0Mem = phase0Inst.exports.memory;
  const phase0Rc = phase0Inst.exports.runPhase0Test();
  assert.equal(phase0Rc, 0, `runPhase0Test failed with code ${phase0Rc}`);
  const phase0CmdBuf = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_phase0.gfxcmd"));
  const decodedPhase0 = decodeGfxCmdBuf(phase0CmdBuf);
  assert.equal(decodedPhase0.textures.length, 3);
  assert.equal(decodedPhase0.shaders.length, 1);
  assert.equal(Buffer.from(decodedPhase0.shaders[0].vert).toString("ascii"), "VERT0");
  assert.equal(Buffer.from(decodedPhase0.shaders[0].frag).toString("ascii"), "FRAG0");
  assert.ok(decodedPhase0.commands.some((c) => c.op === 13 && c.arg0 === 0 && c.arg1 === 1));
  assert.ok(decodedPhase0.commands.some((c) => c.op === 14 && c.arg2 === 128 && c.arg3 === 128));
  assert.ok(decodedPhase0.commands.some((c) => c.op === 15 && c.arg0 === 1));
  console.log("   OK: 2D shapes+textures+text, 3D scene, text_atlas, compositor_gpu, Phase 0 SceneIr, & GFX1+TEX1+SHD1 passed (rc=0)");

  console.log("5. Compiling & running pure-ModelScript dynamic ELF64 Vulkan runner (host/vk-gfx.ms -> dist/vk-gfx-ms)...");
  run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
  run("node", [runWasm, "dist/arch_x86_64.wasm", "host/vk-gfx.ms", "--dynamic", "-o", "dist/vk-gfx-ms"]);
  fs.chmodSync(path.join(pkgDir, "dist/vk-gfx-ms"), 0o755);

  const triJson = JSON.parse(
    run("./dist/vk-gfx-ms", ["dist/tmp_gfx_vert.spv", "dist/tmp_gfx_frag.spv", "--out", "dist/tmp_gfx_tri.ppm"])
  );
  assert.ok(triJson.nonBlackPixels > 1000, `expected >1000 non-black triangle pixels, got ${triJson.nonBlackPixels}`);
  assert.ok(
    triJson.centerRgba[0] > 0 || triJson.centerRgba[1] > 0 || triJson.centerRgba[2] > 0,
    `expected lit triangle at center, got ${JSON.stringify(triJson.centerRgba)}`
  );
  const triPpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_tri.ppm"));
  assert.ok(triPpm.subarray(0, 15).toString("ascii").startsWith("P6\n256 256\n255\n"));

  const sceneJson = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_gfx_vert.spv",
      "dist/tmp_gfx_frag.spv",
      "--cmdbuf",
      "dist/tmp_gfx.gfxcmd",
      "--out",
      "dist/tmp_gfx_scene.ppm",
    ])
  );
  assert.equal(sceneJson.width, 128);
  assert.equal(sceneJson.height, 128);
  assert.ok(sceneJson.nonBlackPixels > 1000, `expected >1000 non-black scene pixels, got ${sceneJson.nonBlackPixels}`);
  const scenePpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_scene.ppm"));
  const sceneHdr = "P6\n128 128\n255\n";
  assert.ok(scenePpm.subarray(0, sceneHdr.length).toString("ascii") === sceneHdr);
  let nonBgVulkanPx = 0;
  for (let i = sceneHdr.length; i + 2 < scenePpm.length; i += 3) {
    if (scenePpm[i] !== 15 || scenePpm[i + 1] !== 23 || scenePpm[i + 2] !== 42) nonBgVulkanPx++;
  }
  assert.ok(nonBgVulkanPx > 1000, `expected >1000 geometry pixels over bg in Vulkan PPM, got ${nonBgVulkanPx}`);

  const litSceneJson = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_gfx_lit_vert.spv",
      "dist/tmp_gfx_lit_frag.spv",
      "--cmdbuf",
      "dist/tmp_gfx.gfxcmd",
      "--out",
      "dist/tmp_gfx_lit_scene.ppm",
    ])
  );
  assert.equal(litSceneJson.width, 128);
  assert.equal(litSceneJson.height, 128);
  assert.notEqual(litSceneJson.checksum, sceneJson.checksum, "expected lit shader shading to produce distinct checksum from unlit");
  const litPpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_lit_scene.ppm"));
  let nonBgLitPx = 0;
  for (let i = sceneHdr.length; i + 2 < litPpm.length; i += 3) {
    if (litPpm[i] !== 15 || litPpm[i + 1] !== 23 || litPpm[i + 2] !== 42) nonBgLitPx++;
  }
  assert.ok(nonBgLitPx > 1000, `expected >1000 lit geometry pixels in Vulkan PPM, got ${nonBgLitPx}`);

  const texSceneJson = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_gfx_lit_vert.spv",
      "dist/tmp_gfx_tex_frag.spv",
      "--cmdbuf",
      "dist/tmp_gfx_2d.gfxcmd",
      "--out",
      "dist/tmp_gfx_tex_scene.ppm",
    ])
  );
  assert.equal(texSceneJson.width, 128);
  assert.equal(texSceneJson.height, 128);
  const texPpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_tex_scene.ppm"));
  let nonBgTexPx = 0;
  for (let i = sceneHdr.length; i + 2 < texPpm.length; i += 3) {
    if (texPpm[i] !== 15 || texPpm[i + 1] !== 23 || texPpm[i + 2] !== 42) nonBgTexPx++;
  }
  assert.ok(nonBgTexPx > 2000, `expected >2000 textured 2D+text pixels in Vulkan PPM, got ${nonBgTexPx}`);

  const pbrSceneJson = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_gfx_pbr_vert.spv",
      "dist/tmp_gfx_pbr_frag.spv",
      "--cmdbuf",
      "dist/tmp_gfx_2d.gfxcmd",
      "--out",
      "dist/tmp_gfx_pbr_scene.ppm",
    ])
  );
  assert.equal(pbrSceneJson.width, 128);
  assert.equal(pbrSceneJson.height, 128);
  assert.notEqual(pbrSceneJson.checksum, texSceneJson.checksum, "expected PBR shader shading to produce distinct checksum from flat textured");

  const rtSceneJson = JSON.parse(
    run("./dist/vk-gfx-ms", [
      "dist/tmp_gfx_lit_vert.spv",
      "dist/tmp_gfx_tex_frag.spv",
      "--cmdbuf",
      "dist/tmp_gfx_rt.gfxcmd",
      "--out",
      "dist/tmp_gfx_rt_scene.ppm",
    ])
  );
  assert.equal(rtSceneJson.width, 64);
  assert.equal(rtSceneJson.height, 64);
  const rtPpm = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_rt_scene.ppm"));
  const rtHdr = "P6\n64 64\n255\n";
  let nonBgRtPx = 0;
  for (let i = rtHdr.length; i + 2 < rtPpm.length; i += 3) {
    if (rtPpm[i] !== 15 || rtPpm[i + 1] !== 23 || rtPpm[i + 2] !== 42) nonBgRtPx++;
  }
  assert.ok(nonBgRtPx > 1000, `expected >1000 render-to-texture pixels in Vulkan PPM, got ${nonBgRtPx}`);

  const wsiProbe = JSON.parse(run("./dist/vk-gfx-ms", ["--probe-wsi"]));
  assert.equal(typeof wsiProbe.surface, "boolean");
  assert.equal(typeof wsiProbe.xcb, "boolean");
  assert.equal(typeof wsiProbe.display, "boolean");
  assert.equal(typeof wsiProbe.libxcb, "boolean");

  const noDisp = spawnSync("./dist/vk-gfx-ms", ["dist/tmp_gfx_vert.spv", "dist/tmp_gfx_frag.spv", "--window", "--frames", "1"], {
    cwd: pkgDir,
    env: { ...process.env, DISPLAY: "" },
    encoding: "utf8",
  });
  assert.equal(noDisp.status, 1, "expected exit 1 when DISPLAY is empty in --window mode");
  if (wsiProbe.hasDisplay && wsiProbe.xcb && wsiProbe.libxcb) {
    const winJson = JSON.parse(
      run("./dist/vk-gfx-ms", ["dist/tmp_gfx_vert.spv", "dist/tmp_gfx_frag.spv", "--window", "--frames", "1"])
    );
    assert.equal(winJson.mode, "window");
    assert.equal(winJson.frames, 1);
  }
  const kmsRes = spawnSync(
    "./dist/vk-gfx-ms",
    ["dist/tmp_gfx_vert.spv", "dist/tmp_gfx_frag.spv", "--display", "--frames", "1"],
    { cwd: pkgDir, encoding: "utf8" }
  );
  if (kmsRes.status === 0) {
    const kmsJson = JSON.parse(kmsRes.stdout);
    assert.equal(kmsJson.mode, "display");
    assert.equal(kmsJson.frames, 1);
  } else {
    assert.equal(
      kmsRes.status,
      1,
      `expected exit 0 or 1 in --display mode, got ${kmsRes.status}: ${kmsRes.stderr}`
    );
    assert.ok(
      kmsRes.stderr.includes("no VK_KHR_display available"),
      `expected 'no VK_KHR_display available' in stderr, got: ${kmsRes.stderr}`
    );
  }
  console.log(`   OK: pure-ModelScript dist/vk-gfx-ms (${sceneJson.device}) rendered unlit (${nonBgVulkanPx} px), lit (${nonBgLitPx} px), textured 2D (${nonBgTexPx} px), & WSI=${JSON.stringify(wsiProbe)}`);

  console.log("6. Verifying WebGPU bridge (host/wgpu-bridge.mjs) GFX1+TEX1 decoding, fallback, & msx-browser.mjs...");
  run("node", ["--check", "host/wgpu-bridge.mjs"]);
  run("node", ["--check", "host/msx-browser.mjs"]);
  const gfxcmd = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx.gfxcmd"));
  const decoded = decodeGfxCmdBuf(gfxcmd);
  assert.equal(decoded.width, 128);
  assert.equal(decoded.height, 128);
  assert.ok(decoded.buffers.length >= 7, `expected >=7 buffers, got ${decoded.buffers.length}`);
  assert.ok(decoded.pipelines.length >= 1);
  assert.ok(decoded.commands.length >= 10);

  const gfxcmd2d = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_2d.gfxcmd"));
  const decoded2d = decodeGfxCmdBuf(gfxcmd2d);
  assert.equal(decoded2d.textures.length, 2, `expected 2 TEX1 textures in 2D cmdbuf, got ${decoded2d.textures.length}`);

  const gfxcmdRt = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_rt.gfxcmd"));
  const decodedRt = decodeGfxCmdBuf(gfxcmdRt);
  assert.ok(decodedRt.textures.length >= 1 && (decodedRt.textures[0].format & 64) !== 0, "expected TEX_RENDER_TARGET in RT cmdbuf");

  // Exercise createWebGpuImports with a mock 2D canvas on 3D, textured 2D+text, & RT+mipmap+MSAA scenes
  const rgbaStore = new Uint8ClampedArray(128 * 128 * 4);
  const mockCanvas = {
    width: 128,
    height: 128,
    getContext() {
      return {
        createImageData(w, h) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        },
        putImageData(img) {
          rgbaStore.set(img.data.subarray(0, Math.min(img.data.length, rgbaStore.length)));
        },
      };
    },
  };
  const needPages = Math.max(4, Math.ceil((1024 + Math.max(gfxcmd.length, gfxcmd2d.length, gfxcmdRt.length)) / 65536) + 1);
  const scratchMem = new WebAssembly.Memory({ initial: needPages });
  new Uint8Array(scratchMem.buffer).set(gfxcmd, 1024);
  const wgpuEnv = createWebGpuImports(() => scratchMem, mockCanvas, { forceCanvas2d: true });
  assert.equal(wgpuEnv.wgpu_init(128, 128), 0);
  assert.equal(wgpuEnv.wgpu_submit_cmdbuf(1024, gfxcmd.length, 0, 0, 0, 0), 0);
  assert.equal(wgpuEnv.wgpu_present(), 0);
  let nonBgCanvasPx = 0;
  for (let i = 0; i < rgbaStore.length; i += 4) {
    if (rgbaStore[i] !== 15 || rgbaStore[i + 1] !== 23 || rgbaStore[i + 2] !== 42) nonBgCanvasPx++;
  }
  assert.ok(nonBgCanvasPx > 1000, `expected >1000 geometry pixels from wgpu-bridge fallback, got ${nonBgCanvasPx}`);

  new Uint8Array(scratchMem.buffer).set(gfxcmd2d, 1024);
  assert.equal(wgpuEnv.wgpu_submit_cmdbuf(1024, gfxcmd2d.length, 0, 0, 0, 0), 0);
  assert.equal(wgpuEnv.wgpu_present(), 0);
  let nonBg2dCanvasPx = 0;
  for (let i = 0; i < rgbaStore.length; i += 4) {
    if (rgbaStore[i] !== 15 || rgbaStore[i + 1] !== 23 || rgbaStore[i + 2] !== 42) nonBg2dCanvasPx++;
  }
  assert.ok(nonBg2dCanvasPx > 2000, `expected >2000 2D+textured+text pixels from wgpu-bridge fallback, got ${nonBg2dCanvasPx}`);

  new Uint8Array(scratchMem.buffer).set(gfxcmdRt, 1024);
  assert.equal(wgpuEnv.wgpu_submit_cmdbuf(1024, gfxcmdRt.length, 0, 0, 0, 0), 0);
  assert.equal(wgpuEnv.wgpu_present(), 0);
  let nonBgRtCanvasPx = 0;
  for (let i = 0; i < 64 * 64 * 4; i += 4) {
    if (rgbaStore[i] !== 15 || rgbaStore[i + 1] !== 23 || rgbaStore[i + 2] !== 42) nonBgRtCanvasPx++;
  }
  assert.ok(nonBgRtCanvasPx > 1000, `expected >1000 RT+mipmap+MSAA pixels from wgpu-bridge fallback, got ${nonBgRtCanvasPx}`);
  console.log(`   OK: wgpu-bridge decoded GFX1+TEX1 (${decoded2d.textures.length} textures) & rendered ${nonBgCanvasPx} 3D / ${nonBg2dCanvasPx} 2D / ${nonBgRtCanvasPx} RT px`);

  console.log("7. Compiling bare-metal x86_64, UEFI graphics, & VirtIO-GPU Venus tests...");
  run("node", [runWasm, "dist/msx.wasm", "std/platform/sys/drv/virtio_gpu_venus.ms", "-o", "dist/tmp_gfx_venus.wasm"]);
  const venusMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_venus.wasm")));
  const venusExp = WebAssembly.Module.exports(venusMod).map((e) => e.name);
  assert.ok(
    venusExp.includes("vnEncoderCreate") &&
      venusExp.includes("vnEncodeCreateInstance") &&
      venusExp.includes("vnSubmitEncoder") &&
      venusExp.includes("vnRingInit") &&
      venusExp.includes("vnRingWrite") &&
      venusExp.includes("vnRingSubmitAndNotify"),
    "expected VirtIO-GPU Venus exports in virtio_gpu_venus.wasm"
  );

  run("node", ["host/ms.mjs", "tests/gfx-baremetal-test.ms", "--target=x86_64-baremetal", "-o", "dist/tmp_gfx_bm.bin"]);
  const bm = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_bm.bin"));
  assert.ok(bm.length > 1024, `expected non-trivial bare-metal binary, got ${bm.length}B`);
  assert.equal(bm[0], 0x48, "expected x86-64 REX.W prologue");
  assert.equal(bm[1], 0x8d, "expected x86-64 LEA prologue");

  run("node", ["host/ms.mjs", "tests/gfx-baremetal-test.ms", "--target=x86_64-uefi", "-o", "dist/tmp_gfx_bm.efi"]);
  const efi = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_bm.efi"));
  assert.equal(efi.subarray(0, 2).toString("ascii"), "MZ", "expected UEFI MZ header");
  assert.equal(efi.subarray(0x40, 0x44).toString("ascii"), "PE\0\0", "expected UEFI PE header");
  console.log(`   OK: virtio_gpu_venus.wasm, x86_64-baremetal (${bm.length}B flat bin), & x86_64-uefi (${efi.length}B PE32+) compiled`);

  console.log("8. Booting bare-metal x86-64 graphics kernel with VirtIO-GPU in live QEMU...");
  run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/gfx-qemu-kernel.ms", "-o", "dist/tmp_gfx_qemu.elf"]);
  const qemuElf = fs.readFileSync(path.join(pkgDir, "dist/tmp_gfx_qemu.elf"));
  assert.equal(qemuElf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF64 multiboot kernel");
  if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
    const serialLog = path.join(pkgDir, "dist/tmp_gfx_qemu_serial.log");
    if (fs.existsSync(serialLog)) fs.unlinkSync(serialLog);
    spawnSync(
      "timeout",
      [
        "5",
        "qemu-system-x86_64",
        "-kernel",
        "dist/tmp_gfx_qemu.elf",
        "-device",
        "virtio-gpu-pci",
        "-display",
        "none",
        "-no-reboot",
        "-serial",
        `file:${serialLog}`,
      ],
      { cwd: pkgDir, encoding: "utf8" }
    );
    const serialTxt = fs.existsSync(serialLog) ? fs.readFileSync(serialLog, "utf8") : "";
    for (const marker of ["GFX-QEMU-2D OK", "GFX-QEMU-3D OK", "GFX-QEMU-LFB OK", "GFX-QEMU-VIRTIO-GPU OK", "GFX-QEMU-VENUS OK", "GFX-QEMU-ALL OK"]) {
      assert.ok(serialTxt.includes(marker), `Missing QEMU marker '${marker}' in serial output:\n${serialTxt}`);
    }
    const glSerialLog = path.join(pkgDir, "dist/tmp_gfx_qemu_gl_serial.log");
    if (fs.existsSync(glSerialLog)) fs.unlinkSync(glSerialLog);
    const glRun = spawnSync(
      "timeout",
      [
        "10",
        "qemu-system-x86_64",
        "-kernel",
        "dist/tmp_gfx_qemu.elf",
        "-device",
        "virtio-gpu-gl-pci,venus=on,blob=on,hostmem=256M",
        "-display",
        "egl-headless",
        "-object",
        "memory-backend-memfd,id=mem,size=256M,share=on",
        "-machine",
        "memory-backend=mem",
        "-no-reboot",
        "-serial",
        `file:${glSerialLog}`,
      ],
      { cwd: pkgDir, encoding: "utf8" }
    );
    const glSerialTxt = fs.existsSync(glSerialLog) ? fs.readFileSync(glSerialLog, "utf8") : "";
    const hasVenusCtx = glSerialTxt.includes("GFX-QEMU-VIRGL-CTX OK");
    const hasVenusRing = glSerialTxt.includes("GFX-QEMU-VENUS-RING OK");
    if (glSerialTxt.includes("GFX-QEMU-VIRTIO-GPU OK")) {
      assert.ok(glSerialTxt.includes("GFX-QEMU-ALL OK"), `Expected GFX-QEMU-ALL OK in Venus GL QEMU output:\n${glSerialTxt}`);
    }
    console.log(
      `   OK: live QEMU x86_64 (-device virtio-gpu-pci) passed all 6 markers` +
        (hasVenusCtx ? ` + virtio-gpu-gl venus=on created 3D context (GFX-QEMU-VIRGL-CTX OK` : ` (venus gl rc=${glRun.status}`) +
        (hasVenusRing ? `, GFX-QEMU-VENUS-RING OK)` : `)`)
    );
  } else {
    console.log("   SKIP: qemu-system-x86_64 not installed (compiled ELF64 verified)");
  }

  console.log("9. Running live Chromium Playwright browser graphics & MSX tests (tests/test-browser-gfx.mjs)...");
  run("node", ["tests/test-browser-gfx.mjs"]);
  console.log("   OK: headless Chromium verified gfx-demo.html and gfx-msx-demo.html");

  console.log("All @modelscript/compiler graphics library tests passed!");
} finally {
  for (const rel of tmpFiles) {
    const p = path.join(pkgDir, rel);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
}
