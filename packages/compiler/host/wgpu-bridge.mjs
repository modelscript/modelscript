// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser WebGPU Bridge for ModelScript RHI (GFX1 wire format) with Canvas2D fallback.

const GFX1_MAGIC = 0x31584647; // "GFX1" little-endian
const TEX1_MAGIC = 0x31584554; // "TEX1" little-endian
const SHD1_MAGIC = 0x31444853; // "SHD1" little-endian

const CMD_BEGIN_PASS = 1;
const CMD_SET_PIPELINE = 2;
const CMD_SET_VBUF = 3;
const CMD_SET_IBUF = 4;
const CMD_SET_UNIFORM = 5;
const CMD_DRAW = 6;
const CMD_DRAW_INDEXED = 7;
const CMD_END_PASS = 8;
const CMD_SET_TEXTURE = 9;
const CMD_DRAW_INSTANCED = 10;
const CMD_DRAW_INDEXED_INSTANCED = 11;
const CMD_SET_RENDER_TARGET = 12;
const CMD_SET_TEXTURE_SLOT = 13;
const CMD_SET_VIEWPORT = 14;
const CMD_SET_SHADER = 15;
const TEX_FILTER_LINEAR = 32;
const TEX_RENDER_TARGET = 64;
const TEX_MIPMAP = 128;
const MSAA_4X = 2;

const DEFAULT_VERT_WGSL = `
struct Uniforms {
  mvp: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> ubo: Uniforms;

struct VsIn {
  @location(0) pos: vec3<f32>,
  @location(1) color: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};

@vertex
fn main(in: VsIn) -> VsOut {
  var out: VsOut;
  out.pos = ubo.mvp * vec4<f32>(in.pos, 1.0);
  out.color = in.color;
  return out;
}
`;

const DEFAULT_FRAG_WGSL = `
@fragment
fn main(@location(0) color: vec4<f32>) -> @location(0) vec4<f32> {
  return color;
}
`;

export function decodeGfxCmdBuf(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < 16) {
    throw new Error(`GFX1 buffer too small: ${u8.byteLength} bytes`);
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GFX1_MAGIC) {
    throw new Error(`Invalid GFX1 magic: 0x${magic.toString(16)}`);
  }
  const width = dv.getUint32(4, true);
  const height = dv.getUint32(8, true);
  const bufferCount = dv.getUint32(12, true);
  let off = 16;

  const buffers = [];
  for (let i = 0; i < bufferCount; i++) {
    if (off + 12 > u8.byteLength) throw new Error("Truncated GFX1 buffer header");
    const id = dv.getUint32(off, true);
    const usage = dv.getUint32(off + 4, true);
    const byteLen = dv.getUint32(off + 8, true);
    off += 12;
    if (off + byteLen > u8.byteLength) throw new Error("Truncated GFX1 buffer payload");
    const data = u8.slice(off, off + byteLen);
    off += byteLen;
    buffers.push({ id, usage, data });
  }

  if (off + 4 > u8.byteLength) throw new Error("Truncated GFX1 pipelineCount");
  const pipelineCount = dv.getUint32(off, true);
  off += 4;
  if (off + pipelineCount * 20 > u8.byteLength) throw new Error("Truncated GFX1 pipelines");
  const pipelines = [];
  for (let i = 0; i < pipelineCount; i++) {
    pipelines.push({
      id: dv.getUint32(off, true),
      topology: dv.getUint32(off + 4, true),
      blend: dv.getUint32(off + 8, true),
      cull: dv.getUint32(off + 12, true),
      depthTest: dv.getUint32(off + 16, true),
    });
    off += 20;
  }

  if (off + 4 > u8.byteLength) throw new Error("Truncated GFX1 cmdCount");
  const cmdCount = dv.getUint32(off, true);
  off += 4;
  if (off + cmdCount * 24 > u8.byteLength) throw new Error("Truncated GFX1 commands");
  const commands = [];
  for (let i = 0; i < cmdCount; i++) {
    commands.push({
      op: dv.getUint32(off, true),
      arg0: dv.getUint32(off + 4, true),
      arg1: dv.getUint32(off + 8, true),
      arg2: dv.getUint32(off + 12, true),
      arg3: dv.getUint32(off + 16, true),
      arg4: dv.getUint32(off + 20, true),
    });
    off += 24;
  }

  const textures = [];
  const shaders = [];
  while (off + 8 <= u8.byteLength) {
    const chunkMagic = dv.getUint32(off, true);
    if (chunkMagic === TEX1_MAGIC) {
      const texCount = dv.getUint32(off + 4, true);
      off += 8;
      for (let i = 0; i < texCount; i++) {
        if (off + 20 > u8.byteLength) throw new Error("Truncated TEX1 texture header");
        const id = dv.getUint32(off, true);
        const texWidth = dv.getUint32(off + 4, true);
        const texHeight = dv.getUint32(off + 8, true);
        const format = dv.getUint32(off + 12, true);
        const byteLen = dv.getUint32(off + 16, true);
        off += 20;
        if (off + byteLen > u8.byteLength) throw new Error("Truncated TEX1 texture payload");
        const data = u8.slice(off, off + byteLen);
        off += byteLen;
        textures.push({ id, width: texWidth, height: texHeight, format, data });
      }
    } else if (chunkMagic === SHD1_MAGIC) {
      const shaderCount = dv.getUint32(off + 4, true);
      off += 8;
      for (let i = 0; i < shaderCount; i++) {
        if (off + 12 > u8.byteLength) throw new Error("Truncated SHD1 shader header");
        const id = dv.getUint32(off, true);
        const vertLen = dv.getUint32(off + 4, true);
        const fragLen = dv.getUint32(off + 8, true);
        off += 12;
        if (off + vertLen + fragLen > u8.byteLength) throw new Error("Truncated SHD1 shader payload");
        const vert = u8.slice(off, off + vertLen);
        off += vertLen;
        const frag = u8.slice(off, off + fragLen);
        off += fragLen;
        shaders.push({ id, vert, frag });
      }
    } else {
      break;
    }
  }

  return { width, height, buffers, pipelines, commands, textures, shaders };
}

function alignUp(v, a) {
  return (v + a - 1) & ~(a - 1);
}

function unpackRgba8(c) {
  return [(c & 0xff) / 255, ((c >>> 8) & 0xff) / 255, ((c >>> 16) & 0xff) / 255, ((c >>> 24) & 0xff) / 255];
}

function u32BitsToF32(u) {
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  dv.setUint32(0, u >>> 0, true);
  return dv.getFloat32(0, true);
}

function detectEntryPoint(wgsl, stageAttr) {
  const re = new RegExp(`@${stageAttr}[^]*?\\bfn\\s+([A-Za-z_][A-Za-z0-9_]*)`);
  const m = re.exec(wgsl);
  return m ? m[1] : "main";
}

function buildVertexAttributes() {
  return [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 24, format: "float32x4" },
    { shaderLocation: 2, offset: 12, format: "float32x3" },
    { shaderLocation: 3, offset: 40, format: "float32x2" },
  ];
}

export function createWebGpuImports(getMem, canvas, opts = {}) {
  const decoder = new TextDecoder();
  const onBackendChange = typeof opts.onBackendChange === "function" ? opts.onBackendChange : null;

  let backendMode = "initializing"; // "webgpu" | "canvas2d"
  let gpuDevice = null;
  let gpuContext = null;
  let presentationFormat = "bgra8unorm";
  let bindGroupLayout = null;
  let pipelineLayout = null;
  let texBindGroupLayout = null;
  let texPipelineLayout = null;
  let defaultTex = null;
  let defaultTexView = null;
  let nearestSampler = null;
  let linearSampler = null;
  let depthTexture = null;
  let depthW = 0;
  let depthH = 0;
  let ctx2d = null;
  let lastCanvasPixels = null;
  let lastCanvasW = 0;
  let lastCanvasH = 0;
  let initPromise = null;
  let pendingFrame = null;

  const shaderCache = new Map();
  const pipelineCache = new Map();

  function notifyBackend(name) {
    if (onBackendChange) onBackendChange(name);
  }

  function readUtf8(ptr, len) {
    if (!ptr || len <= 0) return "";
    const mem = getMem();
    return decoder.decode(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0));
  }

  function ensureCanvasSize(w, h) {
    if (!canvas) return;
    if (w > 0 && canvas.width !== w) canvas.width = w;
    if (h > 0 && canvas.height !== h) canvas.height = h;
  }

  function ensureDepthTexture(w, h) {
    if (!gpuDevice) return null;
    if (!depthTexture || depthW !== w || depthH !== h) {
      if (depthTexture) depthTexture.destroy();
      depthTexture = gpuDevice.createTexture({
        size: [w, h],
        format: "depth24plus",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      depthW = w;
      depthH = h;
    }
    return depthTexture;
  }

  function getShaderModule(code) {
    let mod = shaderCache.get(code);
    if (!mod) {
      mod = gpuDevice.createShaderModule({ code });
      shaderCache.set(code, mod);
    }
    return mod;
  }

  function convertTextureToRgba8(tex) {
    const wTex = Math.max(1, tex.width | 0);
    const hTex = Math.max(1, tex.height | 0);
    const pxCount = wTex * hTex;
    const rgba = new Uint8Array(pxCount * 4);
    const fmt = tex.format & 15;
    if (tex.data && tex.data.byteLength > 0) {
      if (fmt === 2) {
        // BGRA8 -> RGBA8
        for (let i = 0; i < pxCount && i * 4 + 3 < tex.data.byteLength; i++) {
          rgba[i * 4 + 0] = tex.data[i * 4 + 2];
          rgba[i * 4 + 1] = tex.data[i * 4 + 1];
          rgba[i * 4 + 2] = tex.data[i * 4 + 0];
          rgba[i * 4 + 3] = tex.data[i * 4 + 3];
        }
      } else if (fmt === 3) {
        // ALPHA8 -> (255, 255, 255, alpha)
        for (let i = 0; i < pxCount && i < tex.data.byteLength; i++) {
          rgba[i * 4 + 0] = 255;
          rgba[i * 4 + 1] = 255;
          rgba[i * 4 + 2] = 255;
          rgba[i * 4 + 3] = tex.data[i];
        }
      } else {
        rgba.set(tex.data.subarray(0, Math.min(tex.data.byteLength, rgba.byteLength)));
      }
    }
    return { wTex, hTex, rgba };
  }

  function uploadRgba8Texture(wTex, hTex, rgba, optsTex = {}) {
    const isRt = Boolean(optsTex.renderTarget);
    const hasMip = Boolean(optsTex.mipmap) && wTex >= 2 && hTex >= 2;
    let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    if (isRt) usage |= GPUTextureUsage.RENDER_ATTACHMENT;
    const mipLevelCount = hasMip ? 2 : 1;
    const gpuTex = gpuDevice.createTexture({
      size: [wTex, hTex, 1],
      format: "rgba8unorm",
      mipLevelCount,
      usage,
    });
    gpuDevice.queue.writeTexture(
      { texture: gpuTex, mipLevel: 0 },
      rgba,
      { bytesPerRow: wTex * 4, rowsPerImage: hTex },
      { width: wTex, height: hTex, depthOrArrayLayers: 1 },
    );
    if (hasMip) {
      const mw = Math.max(1, wTex >> 1);
      const mh = Math.max(1, hTex >> 1);
      const mip1 = new Uint8Array(mw * mh * 4);
      for (let y = 0; y < mh; y++) {
        for (let x = 0; x < mw; x++) {
          const sx0 = Math.min(wTex - 1, x * 2);
          const sx1 = Math.min(wTex - 1, x * 2 + 1);
          const sy0 = Math.min(hTex - 1, y * 2);
          const sy1 = Math.min(hTex - 1, y * 2 + 1);
          const i00 = (sy0 * wTex + sx0) * 4;
          const i10 = (sy0 * wTex + sx1) * 4;
          const i01 = (sy1 * wTex + sx0) * 4;
          const i11 = (sy1 * wTex + sx1) * 4;
          const dst = (y * mw + x) * 4;
          for (let c = 0; c < 4; c++) {
            mip1[dst + c] = (rgba[i00 + c] + rgba[i10 + c] + rgba[i01 + c] + rgba[i11 + c] + 2) >> 2;
          }
        }
      }
      gpuDevice.queue.writeTexture(
        { texture: gpuTex, mipLevel: 1 },
        mip1,
        { bytesPerRow: mw * 4, rowsPerImage: mh },
        { width: mw, height: mh, depthOrArrayLayers: 1 },
      );
    }
    return {
      gpuTex,
      view: gpuTex.createView(),
      rtView: isRt ? gpuTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : null,
    };
  }

  function getOrCreatePipeline(pipeDesc, vertWgsl, fragWgsl, targetFormat = presentationFormat) {
    const hasTex = fragWgsl.includes("_ms_tex");
    const depthEnabled = (pipeDesc.depthTest & 1) !== 0;
    const key = [
      vertWgsl,
      fragWgsl,
      pipeDesc.topology,
      pipeDesc.blend,
      pipeDesc.cull,
      depthEnabled ? 1 : 0,
      targetFormat,
    ].join("|");
    let cached = pipelineCache.get(key);
    if (cached) return cached;

    const vertMod = getShaderModule(vertWgsl);
    const fragMod = fragWgsl === vertWgsl ? vertMod : getShaderModule(fragWgsl);
    const vertEntry = detectEntryPoint(vertWgsl, "vertex");
    const fragEntry = detectEntryPoint(fragWgsl, "fragment");

    const target = { format: targetFormat };
    if (pipeDesc.blend === 1) {
      target.blend = {
        color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      };
    }

    const pipeline = gpuDevice.createRenderPipeline({
      layout: hasTex ? texPipelineLayout : pipelineLayout,
      vertex: {
        module: vertMod,
        entryPoint: vertEntry,
        buffers: [
          {
            arrayStride: 48,
            attributes: buildVertexAttributes(),
          },
        ],
      },
      fragment: {
        module: fragMod,
        entryPoint: fragEntry,
        targets: [target],
      },
      primitive: {
        topology: pipeDesc.topology === 1 ? "line-list" : "triangle-list",
        cullMode: pipeDesc.cull === 1 ? "back" : "none",
        frontFace: "ccw",
      },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: depthEnabled,
        depthCompare: depthEnabled ? "less-equal" : "always",
      },
    });
    pipelineCache.set(key, pipeline);
    return pipeline;
  }

  function renderWebGpu(scene, vertWgsl, fragWgsl) {
    const w = scene.width || canvas.width || 256;
    const h = scene.height || canvas.height || 256;
    ensureCanvasSize(w, h);
    const shaderMap = new Map();
    let anyTexShader = fragWgsl.includes("_ms_tex");
    if (Array.isArray(scene.shaders)) {
      for (const sh of scene.shaders) {
        const vTxt = sh.vert && sh.vert.byteLength > 0 ? decoder.decode(sh.vert) : "";
        const fTxt = sh.frag && sh.frag.byteLength > 0 ? decoder.decode(sh.frag) : "";
        if (fTxt.includes("_ms_tex")) anyTexShader = true;
        shaderMap.set(sh.id, { vert: vTxt, frag: fTxt });
      }
    }

    const bufMap = new Map();
    const transientGpuBufs = [];
    for (const b of scene.buffers) {
      let usage = GPUBufferUsage.COPY_DST;
      if (b.usage & 1) usage |= GPUBufferUsage.VERTEX;
      if (b.usage & 2) usage |= GPUBufferUsage.INDEX;
      if (b.usage & 4) usage |= GPUBufferUsage.UNIFORM;
      if (b.usage & 8) usage |= GPUBufferUsage.STORAGE;
      if (usage === GPUBufferUsage.COPY_DST) {
        usage |= GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.UNIFORM;
      }
      const alignedSize = Math.max(4, alignUp(b.data.byteLength, 4));
      const gpuBuf = gpuDevice.createBuffer({ size: alignedSize, usage });
      if (b.data.byteLength > 0) {
        if (b.data.byteLength === alignedSize) {
          gpuDevice.queue.writeBuffer(gpuBuf, 0, b.data);
        } else {
          const padded = new Uint8Array(alignedSize);
          padded.set(b.data);
          gpuDevice.queue.writeBuffer(gpuBuf, 0, padded);
        }
      }
      bufMap.set(b.id, { gpuBuf, raw: b.data });
      transientGpuBufs.push(gpuBuf);
    }

    // Upload TEX1 textures (converting BGRA8 & ALPHA8 -> RGBA8 rgba8unorm)
    const texViewMap = new Map();
    const texFormatMap = new Map();
    const rtInfoMap = new Map();
    const transientGpuTexs = [];
    if (Array.isArray(scene.textures)) {
      for (const t of scene.textures) {
        const { wTex, hTex, rgba } = convertTextureToRgba8(t);
        const fmt = t.format | 0;
        const isRt = (fmt & TEX_RENDER_TARGET) !== 0;
        const hasMip = (fmt & TEX_MIPMAP) !== 0;
        const { gpuTex, view, rtView } = uploadRgba8Texture(wTex, hTex, rgba, {
          renderTarget: isRt,
          mipmap: hasMip,
        });
        texViewMap.set(t.id, view);
        texFormatMap.set(t.id, fmt);
        if (isRt && rtView) {
          rtInfoMap.set(t.id, { width: wTex, height: hTex, rtView });
        }
        transientGpuTexs.push(gpuTex);
      }
    }

    // Build dynamic UBO containing identity matrix at offset 0 + each SET_UNIFORM slice at 256-byte alignment
    let maxSlice = 256;
    let totalUboBytes = 256;
    const uniformOffsets = new Map();
    for (let i = 0; i < scene.commands.length; i++) {
      const c = scene.commands[i];
      if (c.op === CMD_SET_UNIFORM) {
        const sliceSize = alignUp(Math.max(4, c.arg2), 256);
        if (sliceSize > maxSlice) maxSlice = sliceSize;
        uniformOffsets.set(i, totalUboBytes);
        totalUboBytes += sliceSize;
      }
    }
    const dynUboData = new Uint8Array(totalUboBytes + maxSlice);
    new Float32Array(dynUboData.buffer, 0, 16).set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    for (let i = 0; i < scene.commands.length; i++) {
      const c = scene.commands[i];
      if (c.op === CMD_SET_UNIFORM) {
        const entry = bufMap.get(c.arg0);
        const dstOff = uniformOffsets.get(i);
        if (entry && c.arg1 < entry.raw.byteLength) {
          const copyLen = Math.min(c.arg2, entry.raw.byteLength - c.arg1);
          dynUboData.set(entry.raw.subarray(c.arg1, c.arg1 + copyLen), dstOff);
        }
      }
    }

    const dynUboBuf = gpuDevice.createBuffer({
      size: dynUboData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    gpuDevice.queue.writeBuffer(dynUboBuf, 0, dynUboData);
    transientGpuBufs.push(dynUboBuf);

    const plainBindGroup = gpuDevice.createBindGroup({
      layout: bindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: { buffer: dynUboBuf, offset: 0, size: maxSlice },
        },
      ],
    });
    let texDefaultBindGroup = null;
    const texBindGroups = new Map();
    if (anyTexShader) {
      const makeTexBindGroup = (texView, sampler) =>
        gpuDevice.createBindGroup({
          layout: texBindGroupLayout,
          entries: [
            {
              binding: 0,
              resource: { buffer: dynUboBuf, offset: 0, size: maxSlice },
            },
            {
              binding: 1,
              resource: texView,
            },
            {
              binding: 2,
              resource: sampler,
            },
          ],
        });
      texDefaultBindGroup = makeTexBindGroup(defaultTexView, nearestSampler);
      texBindGroups.set(0, texDefaultBindGroup);
      for (const [texId, view] of texViewMap.entries()) {
        const fmt = texFormatMap.get(texId) || 0;
        const sampler = (fmt & TEX_FILTER_LINEAR) !== 0 ? linearSampler : nearestSampler;
        texBindGroups.set(texId, makeTexBindGroup(view, sampler));
      }
    }
    function selectBindGroup(fragCode, texId, rtTexId) {
      if (fragCode.includes("_ms_tex") && texDefaultBindGroup) {
        return texId !== rtTexId ? texBindGroups.get(texId) || texDefaultBindGroup : texDefaultBindGroup;
      }
      return plainBindGroup;
    }

    const pipeDescMap = new Map();
    let defaultPipeDesc = { id: 0, topology: 0, blend: 0, cull: 0, depthTest: 1 };
    for (const p of scene.pipelines) {
      pipeDescMap.set(p.id, p);
    }
    if (scene.pipelines.length > 0) defaultPipeDesc = scene.pipelines[0];

    const rtDepthViews = new Map();
    function getRtDepthView(rw, rh) {
      const k = `${rw}x${rh}`;
      let v = rtDepthViews.get(k);
      if (!v) {
        const dt = gpuDevice.createTexture({
          size: [rw, rh],
          format: "depth24plus",
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        transientGpuTexs.push(dt);
        v = dt.createView();
        rtDepthViews.set(k, v);
      }
      return v;
    }

    const mainColorView = gpuContext.getCurrentTexture().createView();
    const mainDepthView = ensureDepthTexture(w, h).createView();
    const encoder = gpuDevice.createCommandEncoder();

    let pass = null;
    let curDynOff = 0;
    let curTexId = 0;
    let activeRenderTargetTexId = 0;
    let activeTargetFormat = presentationFormat;
    let curTargetW = w;
    let curTargetH = h;
    let curVertWgsl = vertWgsl;
    let curFragWgsl = fragWgsl;
    let curPipeDesc = defaultPipeDesc;
    let activeBindGroup = selectBindGroup(curFragWgsl, curTexId, activeRenderTargetTexId);

    for (let i = 0; i < scene.commands.length; i++) {
      const c = scene.commands[i];
      if (c.op === CMD_SET_RENDER_TARGET) {
        activeRenderTargetTexId = c.arg0 >>> 0;
      } else if (c.op === CMD_BEGIN_PASS) {
        if (pass) pass.end();
        const [r, g, b, a] = unpackRgba8(c.arg0);
        const clearDepth = u32BitsToF32(c.arg1);
        const rt = activeRenderTargetTexId > 0 ? rtInfoMap.get(activeRenderTargetTexId) : null;
        const targetColorView = rt ? rt.rtView : mainColorView;
        const targetDepthView = rt ? getRtDepthView(rt.width, rt.height) : mainDepthView;
        curTargetW = rt ? rt.width : w;
        curTargetH = rt ? rt.height : h;
        activeTargetFormat = rt ? "rgba8unorm" : presentationFormat;
        pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: targetColorView,
              clearValue: { r, g, b, a },
              loadOp: "clear",
              storeOp: "store",
            },
          ],
          depthStencilAttachment: {
            view: targetDepthView,
            depthClearValue: Number.isFinite(clearDepth) ? clearDepth : 1.0,
            depthLoadOp: "clear",
            depthStoreOp: "discard",
          },
        });
        activeBindGroup = selectBindGroup(curFragWgsl, curTexId, activeRenderTargetTexId);
        pass.setBindGroup(0, activeBindGroup, [curDynOff]);
        pass.setPipeline(getOrCreatePipeline(curPipeDesc, curVertWgsl, curFragWgsl, activeTargetFormat));
      } else if (c.op === CMD_SET_PIPELINE) {
        curPipeDesc = pipeDescMap.get(c.arg0) || defaultPipeDesc;
        if (pass) {
          pass.setPipeline(getOrCreatePipeline(curPipeDesc, curVertWgsl, curFragWgsl, activeTargetFormat));
        }
      } else if (c.op === CMD_SET_VBUF) {
        const entry = bufMap.get(c.arg0);
        if (pass && entry) pass.setVertexBuffer(0, entry.gpuBuf, c.arg1);
      } else if (c.op === CMD_SET_IBUF) {
        const entry = bufMap.get(c.arg0);
        if (pass && entry) pass.setIndexBuffer(entry.gpuBuf, "uint32", c.arg1);
      } else if (c.op === CMD_SET_UNIFORM) {
        curDynOff = uniformOffsets.get(i) ?? 0;
        if (pass) pass.setBindGroup(0, activeBindGroup, [curDynOff]);
      } else if (c.op === CMD_DRAW) {
        if (pass) pass.draw(c.arg0, 1, c.arg1, 0);
      } else if (c.op === CMD_DRAW_INSTANCED) {
        if (pass) pass.draw(c.arg0, Math.max(1, c.arg1), c.arg2, c.arg3);
      } else if (c.op === CMD_DRAW_INDEXED) {
        if (pass) pass.drawIndexed(c.arg0, 1, c.arg1, c.arg2 | 0, 0);
      } else if (c.op === CMD_DRAW_INDEXED_INSTANCED) {
        if (pass) pass.drawIndexed(c.arg0, Math.max(1, c.arg1), c.arg2, 0, c.arg3);
      } else if (c.op === CMD_END_PASS) {
        if (pass) {
          pass.end();
          pass = null;
        }
      } else if (c.op === CMD_SET_TEXTURE) {
        curTexId = c.arg0 >>> 0;
        activeBindGroup = selectBindGroup(curFragWgsl, curTexId, activeRenderTargetTexId);
        if (pass) pass.setBindGroup(0, activeBindGroup, [curDynOff]);
      } else if (c.op === CMD_SET_TEXTURE_SLOT) {
        if (c.arg0 === 0) {
          curTexId = c.arg1 >>> 0;
          activeBindGroup = selectBindGroup(curFragWgsl, curTexId, activeRenderTargetTexId);
          if (pass) pass.setBindGroup(0, activeBindGroup, [curDynOff]);
        }
      } else if (c.op === CMD_SET_VIEWPORT) {
        if (pass) {
          const rawX = c.arg0 | 0;
          const rawY = c.arg1 | 0;
          const rawW = c.arg2 | 0;
          const rawH = c.arg3 | 0;
          const vx = Math.max(0, Math.min(curTargetW, rawX));
          const vy = Math.max(0, Math.min(curTargetH, rawY));
          const vw = Math.max(0, Math.min(curTargetW - vx, rawW));
          const vh = Math.max(0, Math.min(curTargetH - vy, rawH));
          pass.setViewport(vx, vy, vw, vh, 0, 1);
        }
      } else if (c.op === CMD_SET_SHADER) {
        const sh = shaderMap.get(c.arg0);
        if (sh) {
          curVertWgsl = sh.vert || vertWgsl;
          curFragWgsl = sh.frag || fragWgsl;
        } else {
          curVertWgsl = vertWgsl;
          curFragWgsl = fragWgsl;
        }
        activeBindGroup = selectBindGroup(curFragWgsl, curTexId, activeRenderTargetTexId);
        if (pass) {
          pass.setBindGroup(0, activeBindGroup, [curDynOff]);
          pass.setPipeline(getOrCreatePipeline(curPipeDesc, curVertWgsl, curFragWgsl, activeTargetFormat));
        }
      }
    }
    if (pass) pass.end();

    gpuDevice.queue.submit([encoder.finish()]);
    for (const b of transientGpuBufs) b.destroy();
    for (const t of transientGpuTexs) t.destroy();
  }

  function renderCanvas2d(scene) {
    if (!canvas) return;
    const w = scene.width || canvas.width || 256;
    const h = scene.height || canvas.height || 256;
    ensureCanvasSize(w, h);
    if (!ctx2d) ctx2d = canvas.getContext("2d");
    if (!ctx2d) return;

    const bufMap = new Map();
    for (const b of scene.buffers) bufMap.set(b.id, b.data);

    const pipeMap = new Map();
    let curPipe = { id: 0, topology: 0, blend: 0, cull: 0, depthTest: 1 };
    for (const p of scene.pipelines) pipeMap.set(p.id, p);
    if (scene.pipelines.length > 0) curPipe = scene.pipelines[0];

    const texMap = new Map();
    if (Array.isArray(scene.textures)) {
      for (const t of scene.textures) texMap.set(t.id, t);
    }

    let curVbuf = null;
    let curVoff = 0;
    let curIbuf = null;
    let curIoff = 0;
    let curTex = null;
    let curW = w;
    let curH = h;
    let vpX = 0;
    let vpY = 0;
    let vpW = w;
    let vpH = h;
    let activeRtId = 0;
    const rtBuffers = new Map();
    const mvp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const modelMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    let hasPbrUbo = false;
    let uboCamX = 0;
    let uboCamY = 0;
    let uboCamZ = 1;
    let uboTime = 0;
    let uboLightX = 0.57735;
    let uboLightY = 0.57735;
    let uboLightZ = 0.57735;
    let uboAmbient = 0.15;
    let uboMetallic = 0.0;
    let uboRoughness = 0.5;
    let uboXrayFactor = 0.0;
    let uboFlags = 0.0;

    let mainImgData = null;
    let pixels = null;
    let zbuf = null;

    function flushRtToTex(rtId) {
      const rtTex = texMap.get(rtId);
      const rtBuf = rtBuffers.get(rtId);
      if (!rtTex || !rtBuf) return;
      const fmt = rtTex.format & 15;
      const nPx = rtTex.width * rtTex.height;
      if (!rtTex.data || rtTex.data.byteLength < nPx * 4) {
        rtTex.data = new Uint8Array(nPx * 4);
      }
      if (fmt === 2) {
        // RGBA8 -> BGRA8
        for (let i = 0; i < nPx; i++) {
          const p = i * 4;
          rtTex.data[p + 0] = rtBuf.pixels[p + 2];
          rtTex.data[p + 1] = rtBuf.pixels[p + 1];
          rtTex.data[p + 2] = rtBuf.pixels[p + 0];
          rtTex.data[p + 3] = rtBuf.pixels[p + 3];
        }
      } else {
        rtTex.data.set(rtBuf.pixels.subarray(0, nPx * 4));
      }
    }

    function transformVertex(vDv, byteOff) {
      const px = vDv.getFloat32(byteOff + 0, true);
      const py = vDv.getFloat32(byteOff + 4, true);
      const pz = vDv.getFloat32(byteOff + 8, true);
      const vx = vDv.getFloat32(byteOff + 12, true);
      const vy = vDv.getFloat32(byteOff + 16, true);
      const vz = vDv.getFloat32(byteOff + 20, true);
      const r = vDv.getFloat32(byteOff + 24, true);
      const g = vDv.getFloat32(byteOff + 28, true);
      const b = vDv.getFloat32(byteOff + 32, true);
      const a = vDv.getFloat32(byteOff + 36, true);
      const u = vDv.getFloat32(byteOff + 40, true);
      const v = vDv.getFloat32(byteOff + 44, true);

      // Column-major mat4 * vec4(px, py, pz, 1)
      const cx = mvp[0] * px + mvp[4] * py + mvp[8] * pz + mvp[12];
      const cy = mvp[1] * px + mvp[5] * py + mvp[9] * pz + mvp[13];
      const cz = mvp[2] * px + mvp[6] * py + mvp[10] * pz + mvp[14];
      const cw = mvp[3] * px + mvp[7] * py + mvp[11] * pz + mvp[15];

      if (cw <= 1e-5) return null;
      const invW = 1.0 / cw;
      const nx = cx * invW;
      const ny = cy * invW;
      const nz = cz * invW;
      let wnx = vx;
      let wny = vy;
      let wnz = vz;
      const mLenSq = modelMat[0] * modelMat[0] + modelMat[1] * modelMat[1] + modelMat[2] * modelMat[2];
      if (hasPbrUbo && mLenSq > 1e-8) {
        wnx = modelMat[0] * vx + modelMat[4] * vy + modelMat[8] * vz;
        wny = modelMat[1] * vx + modelMat[5] * vy + modelMat[9] * vz;
        wnz = modelMat[2] * vx + modelMat[6] * vy + modelMat[10] * vz;
      }
      return {
        sx: vpX + (nx * 0.5 + 0.5) * vpW,
        sy: vpY + (0.5 - ny * 0.5) * vpH,
        sz: nz,
        nx: wnx,
        ny: wny,
        nz: wnz,
        r,
        g,
        b,
        a,
        u,
        v,
      };
    }

    function readTexel(tex, tx, ty) {
      const x = Math.max(0, Math.min(tex.width - 1, tx));
      const y = Math.max(0, Math.min(tex.height - 1, ty));
      const fmt = tex.format & 15;
      if (fmt === 3) {
        const idx = y * tex.width + x;
        if (idx >= tex.data.byteLength) return null;
        return [1, 1, 1, tex.data[idx] / 255];
      }
      const idx = (y * tex.width + x) * 4;
      if (idx + 3 >= tex.data.byteLength) return null;
      if (fmt === 2) {
        return [tex.data[idx + 2] / 255, tex.data[idx + 1] / 255, tex.data[idx + 0] / 255, tex.data[idx + 3] / 255];
      }
      return [tex.data[idx + 0] / 255, tex.data[idx + 1] / 255, tex.data[idx + 2] / 255, tex.data[idx + 3] / 255];
    }

    function sampleTexture(tex, u, v) {
      if (!tex || tex.width <= 0 || tex.height <= 0 || !tex.data) return null;
      let res;
      if ((tex.format & TEX_FILTER_LINEAR) === 0) {
        const tx = Math.floor(u * tex.width);
        const ty = Math.floor(v * tex.height);
        res = readTexel(tex, tx, ty);
      } else {
        const fx = u * tex.width - 0.5;
        const fy = v * tex.height - 0.5;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const wx = fx - x0;
        const wy = fy - y0;
        const c00 = readTexel(tex, x0, y0);
        const c10 = readTexel(tex, x0 + 1, y0);
        const c01 = readTexel(tex, x0, y0 + 1);
        const c11 = readTexel(tex, x0 + 1, y0 + 1);
        if (!c00 || !c10 || !c01 || !c11) {
          res = readTexel(tex, Math.floor(u * tex.width), Math.floor(v * tex.height));
        } else {
          const w00 = (1 - wx) * (1 - wy);
          const w10 = wx * (1 - wy);
          const w01 = (1 - wx) * wy;
          const w11 = wx * wy;
          res = [
            c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
            c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
            c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
            c00[3] * w00 + c10[3] * w10 + c01[3] * w01 + c11[3] * w11,
          ];
        }
      }
      if (res && (tex.format & TEX_MIPMAP) !== 0 && tex.width >= 2 && tex.height >= 2) {
        const mipW = tex.width >> 1;
        const mipH = tex.height >> 1;
        const mx = Math.max(0, Math.min(mipW - 1, Math.floor(u * mipW)));
        const my = Math.max(0, Math.min(mipH - 1, Math.floor(v * mipH)));
        const m00 = readTexel(tex, mx * 2, my * 2);
        const m10 = readTexel(tex, mx * 2 + 1, my * 2);
        const m01 = readTexel(tex, mx * 2, my * 2 + 1);
        const m11 = readTexel(tex, mx * 2 + 1, my * 2 + 1);
        if (m00 && m10 && m01 && m11) {
          for (let c = 0; c < 4; c++) {
            const mc = 0.25 * (m00[c] + m10[c] + m01[c] + m11[c]);
            res[c] = res[c] * 0.75 + mc * 0.25;
          }
        }
      }
      return res;
    }

    function shadeAndPlot(x, y, z, r, g, b, a, u, v, coverage = 1.0, nx = 0, ny = 0, nz = 0) {
      if (curTex) {
        const texel = sampleTexture(curTex, u, v);
        if (texel) {
          r *= texel[0];
          g *= texel[1];
          b *= texel[2];
          a *= texel[3];
        }
      }
      if (hasPbrUbo) {
        const nLen = Math.hypot(nx, ny, nz);
        const vLen = Math.hypot(uboCamX, uboCamY, uboCamZ);
        const vx = vLen > 1e-6 ? uboCamX / vLen : 0.0;
        const vy = vLen > 1e-6 ? uboCamY / vLen : 0.0;
        const vz = vLen > 1e-6 ? uboCamZ / vLen : 1.0;
        let nnx = 0.0;
        let nny = 0.0;
        let nnz = 1.0;
        if (nLen > 1e-6) {
          nnx = nx / nLen;
          nny = ny / nLen;
          nnz = nz / nLen;
          const lLen = Math.hypot(uboLightX, uboLightY, uboLightZ);
          const lx = lLen > 1e-6 ? uboLightX / lLen : 0.0;
          const ly = lLen > 1e-6 ? uboLightY / lLen : 1.0;
          const lz = lLen > 1e-6 ? uboLightZ / lLen : 0.0;
          const ndotl = Math.max(0, nnx * lx + nny * ly + nnz * lz);

          const hx0 = lx + vx;
          const hy0 = ly + vy;
          const hz0 = lz + vz;
          const hLen = Math.hypot(hx0, hy0, hz0);
          const hx = hLen > 1e-6 ? hx0 / hLen : 0.0;
          const hy = hLen > 1e-6 ? hy0 / hLen : 0.0;
          const hz = hLen > 1e-6 ? hz0 / hLen : 1.0;
          const ndoth = Math.max(0, nnx * hx + nny * hy + nnz * hz);

          const metallic = Math.max(0, Math.min(1, uboMetallic));
          const roughness = Math.max(0.08, Math.min(1, uboRoughness));
          const shininess = 4.0 + (1.0 - roughness) * (1.0 - roughness) * 124.0;
          const specStrength = (0.04 + 0.96 * metallic) * (1.0 - roughness * 0.7);
          const spec = ndotl > 0 ? Math.pow(ndoth, shininess) * specStrength : 0.0;
          const amb = Math.max(0.05, Math.min(1, uboAmbient));
          const lit = amb + (1.0 - metallic * 0.65) * ndotl;
          const specR = 1.0 - metallic + r * metallic;
          const specG = 1.0 - metallic + g * metallic;
          const specB = 1.0 - metallic + b * metallic;
          r = Math.min(1.0, r * lit + specR * spec);
          g = Math.min(1.0, g * lit + specG * spec);
          b = Math.min(1.0, b * lit + specB * spec);
        }
        if (uboXrayFactor > 0.5) {
          const gx = Math.abs(((((u * 8.0) % 1.0) + 1.0) % 1.0) - 0.5);
          const gy = Math.abs(((((v * 8.0) % 1.0) + 1.0) % 1.0) - 0.5);
          const grid = gx > 0.44 || gy > 0.44 ? 1.0 : 0.0;
          const ndotv = nLen > 1e-6 ? Math.abs(nnx * vx + nny * vy + nnz * vz) : 1.0;
          const fresnel = Math.pow(1.0 - Math.min(1.0, ndotv), 2.0);
          const edgeGlow = Math.max(grid * 0.75, fresnel * 0.9);
          const tint = 0.25 + 0.75 * edgeGlow;
          r = Math.min(1.0, r * 0.12 + 0.05 * tint);
          g = Math.min(1.0, g * 0.18 + 0.78 * tint);
          b = Math.min(1.0, b * 0.22 + 1.0 * tint);
          a = Math.max(a * 0.45, 0.3 + 0.65 * edgeGlow);
        }
      }
      plotPixel(x, y, z, r, g, b, a, coverage);
    }

    function plotPixel(x, y, z, r, g, b, a, coverage = 1.0) {
      if (x < 0 || x >= curW || y < 0 || y >= curH) return;
      if (x < vpX || x >= vpX + vpW || y < vpY || y >= vpY + vpH) return;
      const idx = y * curW + x;
      const depthEnabled = (curPipe.depthTest & 1) !== 0;
      if (depthEnabled) {
        if (z < -1.0 || z > 1.0 || z > zbuf[idx]) return;
        if (coverage >= 1.0) zbuf[idx] = z;
      }
      const pOff = idx * 4;
      const rr = Math.max(0, Math.min(255, r * 255));
      const gg = Math.max(0, Math.min(255, g * 255));
      const bb = Math.max(0, Math.min(255, b * 255));
      if (coverage < 1.0 || (curPipe.blend === 1 && a < 1.0)) {
        const baseA = curPipe.blend === 1 ? a : 1.0;
        const sa = Math.max(0, Math.min(1, baseA * coverage));
        const da = 1.0 - sa;
        pixels[pOff + 0] = rr * sa + pixels[pOff + 0] * da;
        pixels[pOff + 1] = gg * sa + pixels[pOff + 1] * da;
        pixels[pOff + 2] = bb * sa + pixels[pOff + 2] * da;
        pixels[pOff + 3] = Math.min(255, 255 * sa + pixels[pOff + 3] * da);
      } else {
        pixels[pOff + 0] = rr;
        pixels[pOff + 1] = gg;
        pixels[pOff + 2] = bb;
        pixels[pOff + 3] = Math.max(0, Math.min(255, a * 255));
      }
    }

    function rasterLine(v0, v1) {
      if (!v0 || !v1 || vpW <= 0 || vpH <= 0) return;
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(v1.sx - v0.sx), Math.abs(v1.sy - v0.sy))));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = Math.round(v0.sx + (v1.sx - v0.sx) * t);
        const y = Math.round(v0.sy + (v1.sy - v0.sy) * t);
        const z = v0.sz + (v1.sz - v0.sz) * t;
        const r = v0.r + (v1.r - v0.r) * t;
        const g = v0.g + (v1.g - v0.g) * t;
        const b = v0.b + (v1.b - v0.b) * t;
        const a = v0.a + (v1.a - v0.a) * t;
        const u = v0.u + (v1.u - v0.u) * t;
        const v = v0.v + (v1.v - v0.v) * t;
        const vnx = v0.nx + (v1.nx - v0.nx) * t;
        const vny = v0.ny + (v1.ny - v0.ny) * t;
        const vnz = v0.nz + (v1.nz - v0.nz) * t;
        shadeAndPlot(x, y, z, r, g, b, a, u, v, 1.0, vnx, vny, vnz);
      }
    }

    function rasterTriangle(v0, v1, v2) {
      if (!v0 || !v1 || !v2 || vpW <= 0 || vpH <= 0) return;
      const area = (v1.sx - v0.sx) * (v2.sy - v0.sy) - (v1.sy - v0.sy) * (v2.sx - v0.sx);
      // Y-down screen space: CCW in NDC (+Y up) has negative signed area in screen space
      if (curPipe.cull === 1 && area >= 0) return;
      if (Math.abs(area) < 1e-4) return;

      const clipMinX = Math.max(0, vpX);
      const clipMaxX = Math.min(curW - 1, vpX + vpW - 1);
      const clipMinY = Math.max(0, vpY);
      const clipMaxY = Math.min(curH - 1, vpY + vpH - 1);
      const minX = Math.max(clipMinX, Math.floor(Math.min(v0.sx, v1.sx, v2.sx)));
      const maxX = Math.min(clipMaxX, Math.ceil(Math.max(v0.sx, v1.sx, v2.sx)));
      const minY = Math.max(clipMinY, Math.floor(Math.min(v0.sy, v1.sy, v2.sy)));
      const maxY = Math.min(clipMaxY, Math.ceil(Math.max(v0.sy, v1.sy, v2.sy)));
      if (minX > maxX || minY > maxY) return;

      const invArea = 1.0 / area;
      const useMsaa = (curPipe.depthTest & MSAA_4X) !== 0;
      const subOffsets = [
        [0.25, 0.25],
        [0.75, 0.25],
        [0.25, 0.75],
        [0.75, 0.75],
      ];
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          let covCount = 0;
          let w0 = 0;
          let w1 = 0;
          let w2 = 0;
          if (useMsaa) {
            let sumW0 = 0;
            let sumW1 = 0;
            let sumW2 = 0;
            for (let s = 0; s < 4; s++) {
              const px = x + subOffsets[s][0];
              const py = y + subOffsets[s][1];
              const sw0 = ((v1.sx - px) * (v2.sy - py) - (v1.sy - py) * (v2.sx - px)) * invArea;
              const sw1 = ((v2.sx - px) * (v0.sy - py) - (v2.sy - py) * (v0.sx - px)) * invArea;
              const sw2 = 1.0 - sw0 - sw1;
              if (sw0 >= -1e-4 && sw1 >= -1e-4 && sw2 >= -1e-4) {
                covCount++;
                sumW0 += sw0;
                sumW1 += sw1;
                sumW2 += sw2;
              }
            }
            if (covCount === 0) continue;
            const invCov = 1.0 / covCount;
            w0 = sumW0 * invCov;
            w1 = sumW1 * invCov;
            w2 = sumW2 * invCov;
          } else {
            const px = x + 0.5;
            const py = y + 0.5;
            w0 = ((v1.sx - px) * (v2.sy - py) - (v1.sy - py) * (v2.sx - px)) * invArea;
            w1 = ((v2.sx - px) * (v0.sy - py) - (v2.sy - py) * (v0.sx - px)) * invArea;
            w2 = 1.0 - w0 - w1;
            if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
            covCount = 4;
          }
          const z = w0 * v0.sz + w1 * v1.sz + w2 * v2.sz;
          const r = w0 * v0.r + w1 * v1.r + w2 * v2.r;
          const g = w0 * v0.g + w1 * v1.g + w2 * v2.g;
          const b = w0 * v0.b + w1 * v1.b + w2 * v2.b;
          const a = w0 * v0.a + w1 * v1.a + w2 * v2.a;
          const u = w0 * v0.u + w1 * v1.u + w2 * v2.u;
          const v = w0 * v0.v + w1 * v1.v + w2 * v2.v;
          const vnx = w0 * v0.nx + w1 * v1.nx + w2 * v2.nx;
          const vny = w0 * v0.ny + w1 * v1.ny + w2 * v2.ny;
          const vnz = w0 * v0.nz + w1 * v1.nz + w2 * v2.nz;
          shadeAndPlot(x, y, z, r, g, b, a, u, v, covCount * 0.25, vnx, vny, vnz);
        }
      }
    }

    function emitPrimitives(verts) {
      if (curPipe.topology === 1) {
        for (let i = 0; i + 1 < verts.length; i += 2) {
          rasterLine(verts[i], verts[i + 1]);
        }
      } else {
        for (let i = 0; i + 2 < verts.length; i += 3) {
          rasterTriangle(verts[i], verts[i + 1], verts[i + 2]);
        }
      }
    }

    function drawRange(vertCount, firstVert) {
      const vDv = new DataView(curVbuf.buffer, curVbuf.byteOffset, curVbuf.byteLength);
      const verts = [];
      for (let i = 0; i < vertCount; i++) {
        const off = curVoff + (firstVert + i) * 48;
        if (off + 48 <= curVbuf.byteLength) verts.push(transformVertex(vDv, off));
      }
      emitPrimitives(verts);
    }

    function drawIndexedRange(idxCount, firstIdx, baseV) {
      const vDv = new DataView(curVbuf.buffer, curVbuf.byteOffset, curVbuf.byteLength);
      const iDv = new DataView(curIbuf.buffer, curIbuf.byteOffset, curIbuf.byteLength);
      const verts = [];
      for (let i = 0; i < idxCount; i++) {
        const idxOff = curIoff + (firstIdx + i) * 4;
        if (idxOff + 4 <= curIbuf.byteLength) {
          const vi = iDv.getUint32(idxOff, true) + baseV;
          const vOff = curVoff + vi * 48;
          if (vOff >= 0 && vOff + 48 <= curVbuf.byteLength) {
            verts.push(transformVertex(vDv, vOff));
          }
        }
      }
      emitPrimitives(verts);
    }

    for (const c of scene.commands) {
      if (c.op === CMD_SET_RENDER_TARGET) {
        activeRtId = c.arg0 >>> 0;
      } else if (c.op === CMD_BEGIN_PASS) {
        const cr = c.arg0 & 0xff;
        const cg = (c.arg0 >>> 8) & 0xff;
        const cb = (c.arg0 >>> 16) & 0xff;
        const ca = (c.arg0 >>> 24) & 0xff;
        const clearD = u32BitsToF32(c.arg1);
        const fillDepth = Number.isFinite(clearD) ? clearD : 1.0;
        const rtTex = activeRtId > 0 ? texMap.get(activeRtId) : null;
        if (rtTex && rtTex.width > 0 && rtTex.height > 0) {
          curW = rtTex.width;
          curH = rtTex.height;
          let rtBuf = rtBuffers.get(activeRtId);
          if (!rtBuf || rtBuf.width !== curW || rtBuf.height !== curH) {
            rtBuf = {
              width: curW,
              height: curH,
              pixels: new Uint8ClampedArray(curW * curH * 4),
              zbuf: new Float32Array(curW * curH),
            };
            rtBuffers.set(activeRtId, rtBuf);
          }
          pixels = rtBuf.pixels;
          zbuf = rtBuf.zbuf;
        } else {
          curW = w;
          curH = h;
          mainImgData = ctx2d.createImageData(w, h);
          pixels = mainImgData.data;
          zbuf = new Float32Array(w * h);
        }
        vpX = 0;
        vpY = 0;
        vpW = curW;
        vpH = curH;
        zbuf.fill(fillDepth);
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i + 0] = cr;
          pixels[i + 1] = cg;
          pixels[i + 2] = cb;
          pixels[i + 3] = ca;
        }
      } else if (c.op === CMD_SET_PIPELINE) {
        curPipe = pipeMap.get(c.arg0) || curPipe;
      } else if (c.op === CMD_SET_VBUF) {
        curVbuf = bufMap.get(c.arg0) || null;
        curVoff = c.arg1;
      } else if (c.op === CMD_SET_IBUF) {
        curIbuf = bufMap.get(c.arg0) || null;
        curIoff = c.arg1;
      } else if (c.op === CMD_SET_UNIFORM) {
        const u = bufMap.get(c.arg0);
        if (u && c.arg1 + 64 <= u.byteLength) {
          const udv = new DataView(u.buffer, u.byteOffset + c.arg1, 64);
          for (let k = 0; k < 16; k++) mvp[k] = udv.getFloat32(k * 4, true);
          if (c.arg2 >= 240 && c.arg1 + 240 <= u.byteLength) {
            const pdv = new DataView(u.buffer, u.byteOffset + c.arg1, Math.min(256, u.byteLength - c.arg1));
            for (let k = 0; k < 16; k++) modelMat[k] = pdv.getFloat32(64 + k * 4, true);
            uboCamX = pdv.getFloat32(48 * 4, true);
            uboCamY = pdv.getFloat32(49 * 4, true);
            uboCamZ = pdv.getFloat32(50 * 4, true);
            uboTime = pdv.getFloat32(51 * 4, true);
            uboLightX = pdv.getFloat32(52 * 4, true);
            uboLightY = pdv.getFloat32(53 * 4, true);
            uboLightZ = pdv.getFloat32(54 * 4, true);
            uboAmbient = pdv.getFloat32(55 * 4, true);
            uboMetallic = pdv.getFloat32(56 * 4, true);
            uboRoughness = pdv.getFloat32(57 * 4, true);
            uboXrayFactor = pdv.getFloat32(58 * 4, true);
            uboFlags = pdv.getFloat32(59 * 4, true);
            const lightLenSq = uboLightX * uboLightX + uboLightY * uboLightY + uboLightZ * uboLightZ;
            hasPbrUbo = lightLenSq > 1e-8 || uboAmbient > 0 || uboXrayFactor > 0 || uboFlags !== 0;
          } else {
            hasPbrUbo = false;
          }
        } else {
          hasPbrUbo = false;
        }
      } else if (c.op === CMD_DRAW && pixels && curVbuf) {
        drawRange(c.arg0, c.arg1);
      } else if (c.op === CMD_DRAW_INSTANCED && pixels && curVbuf) {
        const instances = Math.max(1, c.arg1);
        for (let inst = 0; inst < instances; inst++) {
          drawRange(c.arg0, c.arg2);
        }
      } else if (c.op === CMD_DRAW_INDEXED && pixels && curVbuf && curIbuf) {
        drawIndexedRange(c.arg0, c.arg1, c.arg2 | 0);
      } else if (c.op === CMD_DRAW_INDEXED_INSTANCED && pixels && curVbuf && curIbuf) {
        const instances = Math.max(1, c.arg1);
        for (let inst = 0; inst < instances; inst++) {
          drawIndexedRange(c.arg0, c.arg2, 0);
        }
      } else if (c.op === CMD_END_PASS) {
        if (activeRtId > 0 && texMap.has(activeRtId)) {
          flushRtToTex(activeRtId);
        } else if (mainImgData) {
          ctx2d.putImageData(mainImgData, 0, 0);
          lastCanvasPixels = mainImgData.data;
          lastCanvasW = curW;
          lastCanvasH = curH;
          mainImgData = null;
        }
        pixels = null;
      } else if (c.op === CMD_SET_TEXTURE) {
        curTex = c.arg0 ? texMap.get(c.arg0) || null : null;
      } else if (c.op === CMD_SET_TEXTURE_SLOT) {
        if (c.arg0 === 0) curTex = c.arg1 ? texMap.get(c.arg1) || null : null;
      } else if (c.op === CMD_SET_VIEWPORT) {
        const rawX = c.arg0 | 0;
        const rawY = c.arg1 | 0;
        const rawW = c.arg2 | 0;
        const rawH = c.arg3 | 0;
        vpX = Math.max(0, Math.min(curW, rawX));
        vpY = Math.max(0, Math.min(curH, rawY));
        vpW = Math.max(0, Math.min(curW - vpX, rawW));
        vpH = Math.max(0, Math.min(curH - vpY, rawH));
      } else if (c.op === CMD_SET_SHADER) {
        // Canvas2D fallback uses fixed-function shading; shader IDs are safely ignored.
      }
    }
    if (mainImgData) {
      ctx2d.putImageData(mainImgData, 0, 0);
      lastCanvasPixels = mainImgData.data;
      lastCanvasW = curW;
      lastCanvasH = curH;
    }
  }

  function startInit(w, h) {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (opts.forceCanvas2d || typeof navigator === "undefined" || !navigator.gpu || !canvas) {
        backendMode = "canvas2d";
        notifyBackend("Canvas2D fallback");
      } else {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (!adapter) throw new Error("No WebGPU adapter");
          gpuDevice = await adapter.requestDevice();
          gpuContext = canvas.getContext("webgpu");
          if (!gpuContext) throw new Error("No WebGPU canvas context");
          presentationFormat = navigator.gpu.getPreferredCanvasFormat();
          gpuContext.configure({
            device: gpuDevice,
            format: presentationFormat,
            alphaMode: "premultiplied",
          });
          bindGroupLayout = gpuDevice.createBindGroupLayout({
            entries: [
              {
                binding: 0,
                visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 64 },
              },
            ],
          });
          pipelineLayout = gpuDevice.createPipelineLayout({
            bindGroupLayouts: [bindGroupLayout],
          });
          texBindGroupLayout = gpuDevice.createBindGroupLayout({
            entries: [
              {
                binding: 0,
                visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 64 },
              },
              {
                binding: 1,
                visibility: GPUShaderStage.FRAGMENT,
                texture: { sampleType: "float" },
              },
              {
                binding: 2,
                visibility: GPUShaderStage.FRAGMENT,
                sampler: { type: "filtering" },
              },
            ],
          });
          texPipelineLayout = gpuDevice.createPipelineLayout({
            bindGroupLayouts: [texBindGroupLayout],
          });
          const uploadedWhite = uploadRgba8Texture(1, 1, new Uint8Array([255, 255, 255, 255]));
          defaultTex = uploadedWhite.gpuTex;
          defaultTexView = uploadedWhite.view;
          nearestSampler = gpuDevice.createSampler({
            magFilter: "nearest",
            minFilter: "nearest",
            mipmapFilter: "nearest",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
          });
          linearSampler = gpuDevice.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            mipmapFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
          });
          ensureDepthTexture(w || canvas.width || 256, h || canvas.height || 256);
          backendMode = "webgpu";
          notifyBackend("WebGPU");
        } catch {
          gpuDevice = null;
          gpuContext = null;
          backendMode = "canvas2d";
          notifyBackend("Canvas2D fallback");
        }
      }
      if (pendingFrame) {
        const pf = pendingFrame;
        pendingFrame = null;
        if (backendMode === "webgpu") {
          renderWebGpu(pf.scene, pf.vertWgsl, pf.fragWgsl);
        } else {
          renderCanvas2d(pf.scene);
        }
      }
    })();
    return initPromise;
  }

  return {
    wgpu_init(w, h) {
      if (!canvas) return -1;
      const width = w | 0 || 256;
      const height = h | 0 || 256;
      ensureCanvasSize(width, height);
      startInit(width, height);
      return 0;
    },

    wgpu_submit_cmdbuf(ptr, len, vertWgslPtr, vertWgslLen, fragWgslPtr, fragWgslLen) {
      try {
        const mem = getMem();
        if (!mem || !ptr || len <= 0) return -1;
        const raw = new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0);
        const scene = decodeGfxCmdBuf(raw);
        const vertWgsl = readUtf8(vertWgslPtr, vertWgslLen) || DEFAULT_VERT_WGSL;
        const fragWgsl = readUtf8(fragWgslPtr, fragWgslLen) || DEFAULT_FRAG_WGSL;

        if (backendMode === "webgpu" && gpuDevice) {
          renderWebGpu(scene, vertWgsl, fragWgsl);
        } else if (backendMode === "canvas2d") {
          renderCanvas2d(scene);
        } else {
          pendingFrame = { scene, vertWgsl, fragWgsl };
          if (!initPromise) startInit(scene.width, scene.height);
        }
        return 0;
      } catch (err) {
        console.error("wgpu_submit_cmdbuf error:", err);
        return -1;
      }
    },

    wgpu_present() {
      return 0;
    },

    wgpu_read_pick_id(px, py) {
      const x = px | 0;
      const y = py | 0;
      if (!lastCanvasPixels || x < 0 || y < 0 || x >= lastCanvasW || y >= lastCanvasH) {
        return 0;
      }
      const off = (y * lastCanvasW + x) * 4;
      const r = lastCanvasPixels[off] | 0;
      const g = lastCanvasPixels[off + 1] | 0;
      const b = lastCanvasPixels[off + 2] | 0;
      return r | (g << 8) | (b << 16);
    },
  };
}
