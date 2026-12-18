// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D Phase 1 Verification:
// 1. Software backend (std/platform/gfx/backend_soft.ms): GFX_CMD_SET_TEXTURE_SLOT, GFX_CMD_SET_VIEWPORT, GFX_CMD_SET_SHADER, gfxSoftReadPickId
// 2. WebGPU bridge (host/wgpu-bridge.mjs): CMD_SET_VIEWPORT, CMD_SET_SHADER + SHD1 decoding, Canvas2D viewport & wgpu_read_pick_id
// 3. Vulkan runner (host/vk-gfx.ms): --dynamic compile + GFX1+TEX1+SHD1 command buffer execution

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createWebGpuImports, decodeGfxCmdBuf } from "../host/wgpu-bridge.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

function buildGfxCmdBuf({ width, height, buffers, pipelines, commands, textures = [], shaders = [] }) {
  let size = 16;
  for (const b of buffers) size += 12 + b.data.byteLength;
  size += 4 + pipelines.length * 20;
  size += 4 + commands.length * 24;
  if (textures.length > 0) {
    size += 8;
    for (const t of textures) size += 20 + t.data.byteLength;
  }
  if (shaders.length > 0) {
    size += 8;
    for (const s of shaders) size += 12 + s.vert.byteLength + s.frag.byteLength;
  }
  const u8 = new Uint8Array(size);
  const dv = new DataView(u8.buffer);
  dv.setUint32(0, 0x31584647, true); // GFX1
  dv.setUint32(4, width, true);
  dv.setUint32(8, height, true);
  dv.setUint32(12, buffers.length, true);
  let off = 16;
  for (const b of buffers) {
    dv.setUint32(off, b.id, true);
    dv.setUint32(off + 4, b.usage, true);
    dv.setUint32(off + 8, b.data.byteLength, true);
    off += 12;
    u8.set(b.data, off);
    off += b.data.byteLength;
  }
  dv.setUint32(off, pipelines.length, true);
  off += 4;
  for (const p of pipelines) {
    dv.setUint32(off, p.id, true);
    dv.setUint32(off + 4, p.topology, true);
    dv.setUint32(off + 8, p.blend, true);
    dv.setUint32(off + 12, p.cull, true);
    dv.setUint32(off + 16, p.depthTest, true);
    off += 20;
  }
  dv.setUint32(off, commands.length, true);
  off += 4;
  for (const c of commands) {
    dv.setUint32(off, c.op, true);
    dv.setUint32(off + 4, c.arg0 >>> 0, true);
    dv.setUint32(off + 8, c.arg1 >>> 0, true);
    dv.setUint32(off + 12, c.arg2 >>> 0, true);
    dv.setUint32(off + 16, c.arg3 >>> 0, true);
    dv.setUint32(off + 20, c.arg4 >>> 0, true);
    off += 24;
  }
  if (textures.length > 0) {
    dv.setUint32(off, 0x31584554, true); // TEX1
    dv.setUint32(off + 4, textures.length, true);
    off += 8;
    for (const t of textures) {
      dv.setUint32(off, t.id, true);
      dv.setUint32(off + 4, t.width, true);
      dv.setUint32(off + 8, t.height, true);
      dv.setUint32(off + 12, t.format, true);
      dv.setUint32(off + 16, t.data.byteLength, true);
      off += 20;
      u8.set(t.data, off);
      off += t.data.byteLength;
    }
  }
  if (shaders.length > 0) {
    dv.setUint32(off, 0x31444853, true); // SHD1
    dv.setUint32(off + 4, shaders.length, true);
    off += 8;
    for (const s of shaders) {
      dv.setUint32(off, s.id, true);
      dv.setUint32(off + 4, s.vert.byteLength, true);
      dv.setUint32(off + 8, s.frag.byteLength, true);
      off += 12;
      u8.set(s.vert, off);
      off += s.vert.byteLength;
      u8.set(s.frag, off);
      off += s.frag.byteLength;
    }
  }
  return u8;
}

const tmpFiles = [
  "dist/tmp_backends_phase1.wasm",
  "dist/tmp_phase1_backends.gfxcmd",
  "dist/tmp_vk_gfx_phase1",
  "dist/tmp_phase1_vert.spv",
  "dist/tmp_phase1_frag.spv",
  "dist/tmp_phase1_vk.ppm",
];

try {
  console.log("1. Compiling & running std/platform/gfx/backend_soft.ms Phase 1 test in WASM...");
  run("node", [runWasm, "dist/msx.wasm", "tests/gfx-backends-phase1.ms", "-o", "dist/tmp_backends_phase1.wasm"]);
  const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_backends_phase1.wasm"));
  let mem = null;
  const mod = await WebAssembly.compile(wasmBytes);
  const inst = await WebAssembly.instantiate(mod, {
    env: {
      host_print() {},
      host_eprint() {},
      host_read_file() { return -1; },
      host_write_file(pPtr, pLen, dPtr, dLen) {
        const filePath = new TextDecoder().decode(new Uint8Array(mem.buffer, pPtr >>> 0, pLen >>> 0));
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
  const rc = inst.exports.runBackendsPhase1Test();
  assert.equal(rc, 0, `runBackendsPhase1Test failed with code ${rc}`);
  console.log("   OK: backend_soft.ms GFX_CMD_SET_TEXTURE_SLOT, GFX_CMD_SET_VIEWPORT, GFX_CMD_SET_SHADER, & gfxSoftReadPickId passed (rc=0)");

  console.log("2. Verifying wgpu-bridge.mjs SHD1 decoding, Canvas2D viewport rendering, & wgpu_read_pick_id...");
  run("node", ["--check", "host/wgpu-bridge.mjs"]);
  const cmdBufBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_phase1_backends.gfxcmd"));
  const decoded = decodeGfxCmdBuf(cmdBufBytes);
  assert.equal(decoded.width, 128);
  assert.equal(decoded.height, 128);
  assert.equal(decoded.textures.length, 1);
  assert.equal(decoded.shaders.length, 1);
  const shVertTxt = Buffer.from(decoded.shaders[0].vert).toString("utf8");
  const shFragTxt = Buffer.from(decoded.shaders[0].frag).toString("utf8");
  assert.ok(shVertTxt.includes("@vertex"), `expected @vertex in SHD1 vert: ${shVertTxt}`);
  assert.ok(shFragTxt.includes("@fragment"), `expected @fragment in SHD1 frag: ${shFragTxt}`);
  assert.ok(decoded.commands.some((c) => c.op === 13 && c.arg0 === 0 && c.arg1 === 1));
  assert.ok(decoded.commands.some((c) => c.op === 14 && c.arg0 === 64 && c.arg1 === 32 && c.arg2 === 48 && c.arg3 === 48));
  assert.ok(decoded.commands.some((c) => c.op === 15 && c.arg0 === 1));

  const rgbaStore = new Uint8ClampedArray(128 * 128 * 4);
  const mockCanvas2d = {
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
  const scratchMem = new WebAssembly.Memory({ initial: 4 });
  new Uint8Array(scratchMem.buffer).set(cmdBufBytes, 1024);
  const wgpuEnv = createWebGpuImports(() => scratchMem, mockCanvas2d, { forceCanvas2d: true });
  assert.equal(wgpuEnv.wgpu_init(128, 128), 0);
  assert.equal(wgpuEnv.wgpu_submit_cmdbuf(1024, cmdBufBytes.length, 0, 0, 0, 0), 0);
  assert.equal(wgpuEnv.wgpu_present(), 0);

  assert.equal(wgpuEnv.wgpu_read_pick_id(88, 56), 0x123456);
  assert.equal(wgpuEnv.wgpu_read_pick_id(64, 32), 0x123456);
  assert.equal(wgpuEnv.wgpu_read_pick_id(111, 79), 0x123456);
  assert.equal(wgpuEnv.wgpu_read_pick_id(16, 16), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(63, 56), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(112, 56), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(88, 31), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(88, 80), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(-1, 0), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(128, 0), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(0, -1), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(0, 128), 0);

  // Also test CMD_BEGIN_PASS viewport reset in Canvas2D
  const resetBuf = buildGfxCmdBuf({
    width: 128,
    height: 128,
    buffers: decoded.buffers,
    pipelines: decoded.pipelines,
    commands: [
      { op: 1, arg0: 0, arg1: 0x3f800000, arg2: 0, arg3: 0, arg4: 0 },
      { op: 2, arg0: 1, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
      { op: 3, arg0: 2, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
      { op: 5, arg0: 1, arg1: 0, arg2: 256, arg3: 0, arg4: 0 },
      { op: 14, arg0: 64, arg1: 32, arg2: 48, arg3: 48, arg4: 0 },
      { op: 1, arg0: 0, arg1: 0x3f800000, arg2: 0, arg3: 0, arg4: 0 }, // resets viewport to [0,0,128,128]
      { op: 6, arg0: 6, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
      { op: 8, arg0: 0, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
    ],
  });
  new Uint8Array(scratchMem.buffer).set(resetBuf, 1024);
  assert.equal(wgpuEnv.wgpu_submit_cmdbuf(1024, resetBuf.length, 0, 0, 0, 0), 0);
  assert.equal(wgpuEnv.wgpu_read_pick_id(16, 16), 0x123456);
  console.log("   OK: wgpu-bridge.mjs Canvas2D viewport clipping, reset, & wgpu_read_pick_id passed");

  // Track P3-B: 256-byte PBR UBO shading, X-ray tint, & 64-byte legacy unlit reset in Canvas2D
  {
    const mkQuadVbuf = (nx, ny, nz, r, g, b) => {
      const vb = new Uint8Array(6 * 48);
      const dv = new DataView(vb.buffer);
      const pts = [
        [-1, -1, 0, 0, 1], [1, -1, 0, 1, 1], [1, 1, 0, 1, 0],
        [-1, -1, 0, 0, 1], [1, 1, 0, 1, 0], [-1, 1, 0, 0, 0],
      ];
      for (let i = 0; i < 6; i++) {
        const o = i * 48;
        dv.setFloat32(o + 0, pts[i][0], true);
        dv.setFloat32(o + 4, pts[i][1], true);
        dv.setFloat32(o + 8, pts[i][2], true);
        dv.setFloat32(o + 12, nx, true);
        dv.setFloat32(o + 16, ny, true);
        dv.setFloat32(o + 20, nz, true);
        dv.setFloat32(o + 24, r, true);
        dv.setFloat32(o + 28, g, true);
        dv.setFloat32(o + 32, b, true);
        dv.setFloat32(o + 36, 1.0, true);
        dv.setFloat32(o + 40, pts[i][3], true);
        dv.setFloat32(o + 44, pts[i][4], true);
      }
      return vb;
    };
    const mkPbrUbo = ({ lx, ly, lz, ambient, metallic, roughness, xray }) => {
      const ub = new Uint8Array(256);
      const dv = new DataView(ub.buffer);
      for (const base of [0, 64]) {
        dv.setFloat32(base + 0, 1, true);
        dv.setFloat32(base + 20, 1, true);
        dv.setFloat32(base + 40, 1, true);
        dv.setFloat32(base + 60, 1, true);
      }
      dv.setFloat32(48 * 4, 0, true);
      dv.setFloat32(49 * 4, 0, true);
      dv.setFloat32(50 * 4, 1, true);
      dv.setFloat32(52 * 4, lx, true);
      dv.setFloat32(53 * 4, ly, true);
      dv.setFloat32(54 * 4, lz, true);
      dv.setFloat32(55 * 4, ambient, true);
      dv.setFloat32(56 * 4, metallic, true);
      dv.setFloat32(57 * 4, roughness, true);
      dv.setFloat32(58 * 4, xray, true);
      return ub;
    };
    const legacyUbo = new Uint8Array(64);
    const ldv = new DataView(legacyUbo.buffer);
    ldv.setFloat32(0, 1, true);
    ldv.setFloat32(20, 1, true);
    ldv.setFloat32(40, 1, true);
    ldv.setFloat32(60, 1, true);

    const pbrBuf = buildGfxCmdBuf({
      width: 128,
      height: 128,
      buffers: [
        { id: 1, usage: 1, data: mkQuadVbuf(0, 0, 1, 0.8, 0.4, 0.2) },
        { id: 2, usage: 1, data: mkQuadVbuf(1, 0, 0, 0.8, 0.4, 0.2) },
        { id: 3, usage: 4, data: mkPbrUbo({ lx: 0, ly: 0, lz: 1, ambient: 0.2, metallic: 0.8, roughness: 0.2, xray: 0.0 }) },
        { id: 4, usage: 4, data: mkPbrUbo({ lx: 0, ly: 0, lz: 1, ambient: 0.2, metallic: 0.0, roughness: 0.5, xray: 1.0 }) },
        { id: 5, usage: 4, data: legacyUbo },
      ],
      pipelines: [{ id: 1, topology: 0, blend: 0, cull: 0, depthTest: 0 }],
      commands: [
        { op: 1, arg0: 0, arg1: 0x3f800000, arg2: 0, arg3: 0, arg4: 0 },
        { op: 2, arg0: 1, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        // Left-top: lit facing quad
        { op: 14, arg0: 0, arg1: 0, arg2: 32, arg3: 32, arg4: 0 },
        { op: 3, arg0: 1, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        { op: 5, arg0: 3, arg1: 0, arg2: 256, arg3: 0, arg4: 0 },
        { op: 6, arg0: 6, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        // Right-top: grazing normal (N·L = 0)
        { op: 14, arg0: 32, arg1: 0, arg2: 32, arg3: 32, arg4: 0 },
        { op: 3, arg0: 2, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        { op: 6, arg0: 6, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        // Left-bottom: xrayFactor = 1.0
        { op: 14, arg0: 0, arg1: 32, arg2: 32, arg3: 32, arg4: 0 },
        { op: 3, arg0: 1, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        { op: 5, arg0: 4, arg1: 0, arg2: 256, arg3: 0, arg4: 0 },
        { op: 6, arg0: 6, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        // Right-bottom: legacy 64B UBO resets PBR to unlit
        { op: 14, arg0: 32, arg1: 32, arg2: 32, arg3: 32, arg4: 0 },
        { op: 5, arg0: 5, arg1: 0, arg2: 64, arg3: 0, arg4: 0 },
        { op: 6, arg0: 6, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        { op: 8, arg0: 0, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
      ],
    });
    new Uint8Array(scratchMem.buffer).set(pbrBuf, 1024);
    assert.equal(wgpuEnv.wgpu_submit_cmdbuf(1024, pbrBuf.length, 0, 0, 0, 0), 0);
    const px = (x, y) => {
      const o = (y * 128 + x) * 4;
      return [rgbaStore[o], rgbaStore[o + 1], rgbaStore[o + 2]];
    };
    const [litR] = px(16, 16);
    const [grazR] = px(48, 16);
    assert.ok(litR > grazR, `expected lit PBR quad (${litR}) > grazing quad (${grazR})`);
    const [xrR, xrG, xrB] = px(16, 48);
    assert.ok(xrB >= xrG && xrG > xrR, `expected cyan xray tint, got rgb(${xrR},${xrG},${xrB})`);
    const [legR, legG, legB] = px(48, 48);
    assert.equal(legR, 204);
    assert.equal(legG, 102);
    assert.equal(legB, 51);
    console.log("   OK: wgpu-bridge.mjs Canvas2D 256-byte PBR UBO shading, X-ray tint, & 64B unlit reset passed");
  }

  console.log("3. Verifying wgpu-bridge.mjs WebGPU renderWebGpu CMD_SET_VIEWPORT & CMD_SET_SHADER...");
  const recordedViewports = [];
  const recordedShaders = [];
  const recordedPipelines = [];
  let pipeCounter = 0;
  const prevNav = globalThis.navigator;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  const prevShaderStage = globalThis.GPUShaderStage;
  try {
    globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 8, RENDER_ATTACHMENT: 16 };
    globalThis.GPUBufferUsage = { COPY_DST: 8, VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128 };
    globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
    const mockDevice = {
      createBuffer: () => ({ destroy() {} }),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createBindGroup: () => ({}),
      createShaderModule: ({ code }) => {
        recordedShaders.push(code);
        return { code };
      },
      createRenderPipeline: (desc) => {
        const id = ++pipeCounter;
        return { id, vertCode: desc.vertex.module.code, fragCode: desc.fragment.module.code };
      },
      createCommandEncoder: () => ({
        beginRenderPass: () => ({
          setBindGroup() {},
          setPipeline(p) { recordedPipelines.push(p); },
          setVertexBuffer() {},
          setIndexBuffer() {},
          setViewport(x, y, w, h, minD, maxD) { recordedViewports.push([x, y, w, h, minD, maxD]); },
          draw() {},
          drawIndexed() {},
          end() {},
        }),
        finish: () => ({}),
      }),
      queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => mockDevice }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
    });
    const mockGpuCanvas = {
      width: 128,
      height: 128,
      getContext(kind) {
        assert.equal(kind, "webgpu");
        return {
          configure() {},
          getCurrentTexture: () => ({ createView: () => ({}) }),
        };
      },
    };
    const fallbackVert = "struct Uniforms { mvp: mat4x4<f32>, }; @group(0) @binding(0) var<uniform> ubo: Uniforms; @vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }";
    const fallbackFrag = "@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }";
    const encUtf8 = new TextEncoder();
    const shdTestBuf = buildGfxCmdBuf({
      width: 128,
      height: 128,
      buffers: decoded.buffers,
      pipelines: decoded.pipelines,
      commands: [
        { op: 1, arg0: 0, arg1: 0x3f800000, arg2: 0, arg3: 0, arg4: 0 },
        { op: 2, arg0: 1, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        { op: 14, arg0: 64, arg1: 32, arg2: 48, arg3: 48, arg4: 0 },
        { op: 15, arg0: 1, arg1: 0, arg2: 0, arg3: 0, arg4: 0 }, // switch to shader 1 from SHD1
        { op: 15, arg0: 2, arg1: 0, arg2: 0, arg3: 0, arg4: 0 }, // shader 2 has empty bytes -> fallback to passed WGSL
        { op: 14, arg0: -10, arg1: -5, arg2: 300, arg3: 300, arg4: 0 }, // clamped to [0, 0, 128, 128]
        { op: 6, arg0: 6, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
        { op: 8, arg0: 0, arg1: 0, arg2: 0, arg3: 0, arg4: 0 },
      ],
      textures: decoded.textures,
      shaders: [
        { id: 1, vert: decoded.shaders[0].vert, frag: decoded.shaders[0].frag },
        { id: 2, vert: new Uint8Array(0), frag: new Uint8Array(0) },
      ],
    });
    const gpuMem = new WebAssembly.Memory({ initial: 4 });
    const gpuMemU8 = new Uint8Array(gpuMem.buffer);
    gpuMemU8.set(shdTestBuf, 1024);
    const vOff = 1024 + shdTestBuf.length + 64;
    const vBytes = encUtf8.encode(fallbackVert);
    gpuMemU8.set(vBytes, vOff);
    const fOff = vOff + vBytes.length + 16;
    const fBytes = encUtf8.encode(fallbackFrag);
    gpuMemU8.set(fBytes, fOff);

    const webgpuEnv = createWebGpuImports(() => gpuMem, mockGpuCanvas);
    assert.equal(webgpuEnv.wgpu_init(128, 128), 0);
    // Allow async startInit() microtasks to finish
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      webgpuEnv.wgpu_submit_cmdbuf(1024, shdTestBuf.length, vOff, vBytes.length, fOff, fBytes.length),
      0
    );
    assert.deepEqual(recordedViewports, [
      [64, 32, 48, 48, 0, 1],
      [0, 0, 128, 128, 0, 1],
    ]);
    assert.ok(recordedShaders.includes(shVertTxt), "expected SHD1 vert WGSL passed to createShaderModule");
    assert.ok(recordedShaders.includes(shFragTxt), "expected SHD1 frag WGSL passed to createShaderModule");
    assert.ok(recordedPipelines.length >= 4, `expected pipeline binds on BEGIN_PASS, SET_SHADER(1), SET_SHADER(2), got ${recordedPipelines.length}`);
    assert.equal(recordedPipelines[2].vertCode, shVertTxt);
    assert.equal(recordedPipelines[2].fragCode, shFragTxt);
    assert.equal(recordedPipelines[3].vertCode, fallbackVert);
    assert.equal(recordedPipelines[3].fragCode, fallbackFrag);
    console.log("   OK: wgpu-bridge.mjs renderWebGpu pass.setViewport & CMD_SET_SHADER pipeline switching verified");
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: prevNav });
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
    globalThis.GPUShaderStage = prevShaderStage;
  }

  console.log("4. Compiling host/vk-gfx.ms (--dynamic) & executing on GFX1+TEX1+SHD1 command buffer...");
  run("node", [runWasm, "dist/arch_x86_64.wasm", "host/vk-gfx.ms", "--dynamic", "-o", "dist/tmp_vk_gfx_phase1"]);
  fs.chmodSync(path.join(pkgDir, "dist/tmp_vk_gfx_phase1"), 0o755);

  run("node", ["host/ms.mjs", "tests/gfx-shader-vert.ms", "--target=spirv", "-o", "dist/tmp_phase1_vert.spv"]);
  run("node", ["host/ms.mjs", "tests/gfx-shader-frag.ms", "--target=spirv", "-o", "dist/tmp_phase1_frag.spv"]);

  const vkOut = run("./dist/tmp_vk_gfx_phase1", [
    "dist/tmp_phase1_vert.spv",
    "dist/tmp_phase1_frag.spv",
    "--cmdbuf",
    "dist/tmp_phase1_backends.gfxcmd",
    "--out",
    "dist/tmp_phase1_vk.ppm",
  ]);
  const vkJson = JSON.parse(vkOut);
  if (vkJson.skipped) {
    console.log(`   OK: vk-gfx compiled & ran cleanly (Vulkan skipped on host: ${vkJson.reason})`);
  } else {
    assert.equal(vkJson.width, 128);
    assert.equal(vkJson.height, 128);
    assert.ok(vkJson.nonBlackPixels > 1000, `expected >1000 non-black pixels in Vulkan output, got ${vkJson.nonBlackPixels}`);
    const ppm = fs.readFileSync(path.join(pkgDir, "dist/tmp_phase1_vk.ppm"));
    const hdr = "P6\n128 128\n255\n";
    assert.ok(ppm.subarray(0, hdr.length).toString("ascii") === hdr);
    const pxOff = (y, x) => hdr.length + (y * 128 + x) * 3;
    const inOff = pxOff(56, 88);
    assert.equal(ppm[inOff], 86);
    assert.equal(ppm[inOff + 1], 52);
    assert.equal(ppm[inOff + 2], 18);
    const outOff = pxOff(16, 16);
    assert.equal(ppm[outOff], 0);
    assert.equal(ppm[outOff + 1], 0);
    assert.equal(ppm[outOff + 2], 0);
    console.log(`   OK: vk-gfx (${vkJson.device}) executed GFX1+TEX1+SHD1 cmdbuf with SET_VIEWPORT & SET_TEXTURE_SLOT (${vkJson.nonBlackPixels} px)`);
  }

  console.log("Track D Phase 1 backend tests passed!");
} finally {
  for (const rel of tmpFiles) {
    const p = path.join(pkgDir, rel);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
}
