// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript Vulkan 1.1 Graphics Runner (zero C, zero libc headers).
// Compiles directly to a dynamic x86-64 ELF64 executable (`--dynamic`) that
// loads libvulkan.so.1 via ld-linux dlopen/dlsym, executes GFX1+TEX1 command
// buffers on live Vulkan GPUs, writes optional PPM P6, and outputs JSON.

import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_print,
  host_read_file,
  host_write_file,
} from "../stage0/arena";

const GOT_DLOPEN_ADDR: usize = 0x400400 as usize;
const GOT_DLSYM_ADDR: usize = 0x400408 as usize;

fn zeroMem(p: usize, bytes: i32): void {
  let i: i32 = 0;
  while (i + 8 <= bytes) {
    store<i64>(p + (i as usize), 0 as i64);
    i += 8;
  }
  while (i < bytes) {
    store<u8>(p + (i as usize), 0 as u8);
    i += 1;
  }
}

fn allocZero(bytes: i32): usize {
  let p: usize = alloc(bytes);
  zeroMem(p, bytes);
  return p;
}

fn copyMem(dst: usize, src: usize, bytes: i32): void {
  let i: i32 = 0;
  while (i + 8 <= bytes) {
    store<i64>(dst + (i as usize), load<i64>(src + (i as usize)));
    i += 8;
  }
  while (i < bytes) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    i += 1;
  }
}

fn copyToHost64(dst64: i64, src: usize, bytes: i32): void {
  let i: i32 = 0;
  while (i + 8 <= bytes) {
    let off: i64 = i as i64;
    store<i64>((dst64 + off) as usize, load<i64>(src + (i as usize)));
    i += 8;
  }
  while (i < bytes) {
    let off: i64 = i as i64;
    store<u8>((dst64 + off) as usize, load<u8>(src + (i as usize)));
    i += 1;
  }
}

fn cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != 0) n += 1;
  return n;
}

fn cstrEq(a: usize, b: usize): bool {
  let i: i32 = 0;
  while (true) {
    let ca: u8 = load<u8>(a + (i as usize));
    let cb: u8 = load<u8>(b + (i as usize));
    if (ca != cb) return false;
    if (ca == 0) return true;
    i += 1;
  }
  return true;
}

fn parsePositiveInt(p: usize): i32 {
  let v: i32 = 0;
  let i: i32 = 0;
  let any: bool = false;
  while (true) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch < 48 || ch > 57) break;
    v = v * 10 + (ch - 48);
    any = true;
    i += 1;
  }
  return any ? v : 0;
}

fn alignUp(v: i32, a: i32): i32 {
  return (v + a - 1) & ~(a - 1);
}

// --- Lightweight String/Output Buffer ---

struct StrOut {
  buf: usize;
  len: i32;
  cap: i32;
}

fn strOutNew(cap: i32): usize {
  let sPtr: usize = alloc(sizeof(StrOut));
  let s: StrOut = changetype<StrOut>(sPtr);
  s.buf = alloc(cap);
  s.len = 0;
  s.cap = cap;
  return sPtr;
}

fn outByte(sPtr: usize, ch: i32): void {
  let s: StrOut = changetype<StrOut>(sPtr);
  if (s.len < s.cap) {
    store<u8>(s.buf + (s.len as usize), ch as u8);
    s.len += 1;
  }
}

fn outStr(sPtr: usize, litPtr: usize): void {
  let n: i32 = cstrLen(litPtr);
  for (let i: i32 = 0; i < n; i += 1) {
    outByte(sPtr, load<u8>(litPtr + (i as usize)) as i32);
  }
}

fn outU32(sPtr: usize, val: i32): void {
  let hi: i64 = (((val >> 16) & 0xFFFF) as i64) << 16;
  let lo: i64 = (val & 0xFFFF) as i64;
  let u: i64 = hi | lo;
  if (u == (0 as i64)) {
    outByte(sPtr, 48);
    return;
  }
  let tmp: usize = alloc(16);
  let k: i32 = 0;
  while (u > (0 as i64)) {
    let d: i32 = (u % (10 as i64)) as i32;
    store<u8>(tmp + (k as usize), (48 + d) as u8);
    k += 1;
    u = u / (10 as i64);
  }
  while (k > 0) {
    k -= 1;
    outByte(sPtr, load<u8>(tmp + (k as usize)) as i32);
  }
}

fn printSkip(reason: usize): void {
  let s: usize = strOutNew(512);
  outStr(s, "{\"skipped\":true,\"reason\":\"" as usize);
  outStr(s, reason);
  outStr(s, "\"}\n" as usize);
  let so: StrOut = changetype<StrOut>(s);
  host_print(so.buf, so.len);
}

fn printWinErr(): void {
  let msg: usize = "{\"error\":\"no X11/XCB display available\"}\n" as usize;
  host_eprint(msg, cstrLen(msg));
}

fn printDispErr(): void {
  let msg: usize = "{\"error\":\"no VK_KHR_display available\"}\n" as usize;
  host_eprint(msg, cstrLen(msg));
}

// --- GFX1 + TEX1 Parser ---

struct GfxBuf {
  id: i32;
  usage: i32;
  byteLen: i32;
  cpuData: usize;
  vkBuf: i64;
  vkMem: i64;
}

struct GfxPipe {
  id: i32;
  topology: i32;
  blend: i32;
  cull: i32;
  depthTest: i32;
  vkPipe: i64;
  vkRtPipe: i64;
}

struct GfxCmd {
  op: i32;
  arg0: i32;
  arg1: i32;
  arg2: i32;
  arg3: i32;
  arg4: i32;
}

struct GfxTex {
  id: i32;
  width: i32;
  height: i32;
  format: i32;
  byteLen: i32;
  cpuData: usize;
  vkImg: i64;
  vkMem: i64;
  vkView: i64;
  stgBuf: i64;
  stgMem: i64;
  vkDset: i64;
  rtRenderPass: i64;
  rtDepthImg: i64;
  rtDepthMem: i64;
  rtDepthView: i64;
  rtFb: i64;
}

struct GfxScene {
  width: i32;
  height: i32;
  bufferCount: i32;
  buffers: usize;
  pipelineCount: i32;
  pipelines: usize;
  cmdCount: i32;
  cmds: usize;
  texCount: i32;
  textures: usize;
}

fn parseGfx1(data: usize, len: i32, outPtr: usize): i32 {
  zeroMem(outPtr, sizeof(GfxScene) as i32);
  if (len < 16) return -1;
  if (load<i32>(data) != 0x31584647) return -1; // "GFX1"
  let s: GfxScene = changetype<GfxScene>(outPtr);
  s.width = load<i32>(data + 4);
  s.height = load<i32>(data + 8);
  s.bufferCount = load<i32>(data + 12);
  let off: i32 = 16;

  if (s.bufferCount > 0) {
    let bStride: i32 = sizeof(GfxBuf) as i32;
    s.buffers = allocZero(s.bufferCount * bStride);
    for (let i: i32 = 0; i < s.bufferCount; i += 1) {
      if (off + 12 > len) return -1;
      let gb: GfxBuf = changetype<GfxBuf>(s.buffers + ((i * bStride) as usize));
      gb.id = load<i32>(data + (off as usize));
      gb.usage = load<i32>(data + ((off + 4) as usize));
      gb.byteLen = load<i32>(data + ((off + 8) as usize));
      off += 12;
      if (gb.byteLen < 0 || off + gb.byteLen > len) return -1;
      if (gb.byteLen > 0) {
        gb.cpuData = alloc(gb.byteLen);
        copyMem(gb.cpuData, data + (off as usize), gb.byteLen);
      }
      off += gb.byteLen;
    }
  }

  if (off + 4 > len) return -1;
  s.pipelineCount = load<i32>(data + (off as usize));
  off += 4;
  if (s.pipelineCount > 0) {
    if (off + s.pipelineCount * 20 > len) return -1;
    let pStride: i32 = sizeof(GfxPipe) as i32;
    s.pipelines = allocZero(s.pipelineCount * pStride);
    for (let i: i32 = 0; i < s.pipelineCount; i += 1) {
      let gp: GfxPipe = changetype<GfxPipe>(s.pipelines + ((i * pStride) as usize));
      gp.id = load<i32>(data + (off as usize));
      gp.topology = load<i32>(data + ((off + 4) as usize));
      gp.blend = load<i32>(data + ((off + 8) as usize));
      gp.cull = load<i32>(data + ((off + 12) as usize));
      gp.depthTest = load<i32>(data + ((off + 16) as usize));
      off += 20;
    }
  }

  if (off + 4 > len) return -1;
  s.cmdCount = load<i32>(data + (off as usize));
  off += 4;
  if (s.cmdCount > 0) {
    if (off + s.cmdCount * 24 > len) return -1;
    let cStride: i32 = sizeof(GfxCmd) as i32;
    s.cmds = allocZero(s.cmdCount * cStride);
    for (let i: i32 = 0; i < s.cmdCount; i += 1) {
      let gc: GfxCmd = changetype<GfxCmd>(s.cmds + ((i * cStride) as usize));
      gc.op = load<i32>(data + (off as usize));
      gc.arg0 = load<i32>(data + ((off + 4) as usize));
      gc.arg1 = load<i32>(data + ((off + 8) as usize));
      gc.arg2 = load<i32>(data + ((off + 12) as usize));
      gc.arg3 = load<i32>(data + ((off + 16) as usize));
      gc.arg4 = load<i32>(data + ((off + 20) as usize));
      off += 24;
    }
  }

  while (off + 8 <= len) {
    let chunkMagic: i32 = load<i32>(data + (off as usize));
    if (chunkMagic == 0x31584554) { // "TEX1"
      let tc: i32 = load<i32>(data + ((off + 4) as usize));
      off += 8;
      if (tc < 0) return -1;
      s.texCount = tc;
      if (tc > 0) {
        let tStride: i32 = sizeof(GfxTex) as i32;
        s.textures = allocZero(tc * tStride);
        for (let i: i32 = 0; i < tc; i += 1) {
          if (off + 20 > len) return -1;
          let gt: GfxTex = changetype<GfxTex>(s.textures + ((i * tStride) as usize));
          gt.id = load<i32>(data + (off as usize));
          gt.width = load<i32>(data + ((off + 4) as usize));
          gt.height = load<i32>(data + ((off + 8) as usize));
          gt.format = load<i32>(data + ((off + 12) as usize));
          gt.byteLen = load<i32>(data + ((off + 16) as usize));
          off += 20;
          if (gt.byteLen < 0 || gt.byteLen > len - off) return -1;
          if (gt.byteLen > 0) {
            gt.cpuData = alloc(gt.byteLen);
            copyMem(gt.cpuData, data + (off as usize), gt.byteLen);
          }
          off += gt.byteLen;
        }
      }
    } else if (chunkMagic == 0x31444853) { // "SHD1"
      let sc: i32 = load<i32>(data + ((off + 4) as usize));
      off += 8;
      if (sc < 0) return -1;
      for (let i: i32 = 0; i < sc; i += 1) {
        if (off + 12 > len) return -1;
        let vLen: i32 = load<i32>(data + ((off + 4) as usize));
        let fLen: i32 = load<i32>(data + ((off + 8) as usize));
        off += 12;
        if (vLen < 0 || fLen < 0 || vLen > len - off || fLen > len - off - vLen) return -1;
        off += vLen + fLen;
      }
    } else {
      break;
    }
  }
  return 0;
}

fn findGfxBuf(scenePtr: usize, id: i32): usize {
  let s: GfxScene = changetype<GfxScene>(scenePtr);
  let stride: i32 = sizeof(GfxBuf) as i32;
  for (let i: i32 = 0; i < s.bufferCount; i += 1) {
    let p: usize = s.buffers + ((i * stride) as usize);
    if (changetype<GfxBuf>(p).id == id) return p;
  }
  return 0;
}

fn findGfxPipe(scenePtr: usize, id: i32): usize {
  let s: GfxScene = changetype<GfxScene>(scenePtr);
  let stride: i32 = sizeof(GfxPipe) as i32;
  for (let i: i32 = 0; i < s.pipelineCount; i += 1) {
    let p: usize = s.pipelines + ((i * stride) as usize);
    if (changetype<GfxPipe>(p).id == id) return p;
  }
  return 0;
}

fn findGfxTex(scenePtr: usize, texId: i32): usize {
  if (texId <= 0) return 0;
  let s: GfxScene = changetype<GfxScene>(scenePtr);
  if (s.textures == 0) return 0;
  let stride: i32 = sizeof(GfxTex) as i32;
  for (let i: i32 = 0; i < s.texCount; i += 1) {
    let p: usize = s.textures + ((i * stride) as usize);
    if (changetype<GfxTex>(p).id == texId) return p;
  }
  return 0;
}

fn findTexDset(scenePtr: usize, texId: i32, defaultDset: i64): i64 {
  if (texId == 0) return defaultDset;
  let s: GfxScene = changetype<GfxScene>(scenePtr);
  if (s.textures == 0) return defaultDset;
  let stride: i32 = sizeof(GfxTex) as i32;
  for (let i: i32 = 0; i < s.texCount; i += 1) {
    let t: GfxTex = changetype<GfxTex>(s.textures + ((i * stride) as usize));
    if (t.id == texId && t.vkDset != (0 as i64)) return t.vkDset;
  }
  return defaultDset;
}

fn convertTexToRgba8(texPtr: usize, outW: usize, outH: usize): usize {
  let t: GfxTex = changetype<GfxTex>(texPtr);
  let w: i32 = t.width > 0 ? t.width : 1;
  let h: i32 = t.height > 0 ? t.height : 1;
  let pxCount: i32 = w * h;
  let rgba: usize = allocZero(pxCount * 4);
  let fmt: i32 = t.format & 15;
  if (t.cpuData != 0 && t.byteLen > 0) {
    if (fmt == 2) {
      for (let i: i32 = 0; i < pxCount && i * 4 + 3 < t.byteLen; i += 1) {
        let sOff: usize = (i * 4) as usize;
        let dOff: usize = (i * 4) as usize;
        store<u8>(rgba + dOff + 0, load<u8>(t.cpuData + sOff + 2));
        store<u8>(rgba + dOff + 1, load<u8>(t.cpuData + sOff + 1));
        store<u8>(rgba + dOff + 2, load<u8>(t.cpuData + sOff + 0));
        store<u8>(rgba + dOff + 3, load<u8>(t.cpuData + sOff + 3));
      }
    } else if (fmt == 3) {
      for (let i: i32 = 0; i < pxCount && i < t.byteLen; i += 1) {
        let dOff: usize = (i * 4) as usize;
        store<u8>(rgba + dOff + 0, 255 as u8);
        store<u8>(rgba + dOff + 1, 255 as u8);
        store<u8>(rgba + dOff + 2, 255 as u8);
        store<u8>(rgba + dOff + 3, load<u8>(t.cpuData + (i as usize)));
      }
    } else {
      let copyLen: i32 = pxCount * 4;
      if (copyLen > t.byteLen) copyLen = t.byteLen;
      copyMem(rgba, t.cpuData, copyLen);
    }
  }
  store<i32>(outW, w);
  store<i32>(outH, h);
  return rgba;
}

fn findMemType(memPropsPtr: usize, typeBits: i32, reqFlags: i32, fallbackFlags: i32): i32 {
  let count: i32 = load<i32>(memPropsPtr);
  for (let i: i32 = 0; i < count; i += 1) {
    let flags: i32 = load<i32>(memPropsPtr + ((4 + i * 8) as usize));
    if (((typeBits >> i) & 1) != 0 && (flags & reqFlags) == reqFlags) return i;
  }
  for (let i: i32 = 0; i < count; i += 1) {
    let flags: i32 = load<i32>(memPropsPtr + ((4 + i * 8) as usize));
    if (((typeBits >> i) & 1) != 0 && (flags & fallbackFlags) == fallbackFlags) return i;
  }
  return -1;
}

// --- Vulkan Probe WSI ---

fn probeWsi(dlopenFn: i64, dlsymFn: i64): i32 {
  let hasSurface: bool = false;
  let hasXcb: bool = false;
  let hasWayland: bool = false;
  let hasDisplayExt: bool = false;

  let xcbLib: i64 = callPtr(dlopenFn, "libxcb.so.1" as usize, 1);
  let hasLibxcb: bool = xcbLib != (0 as i64);

  let getenvFn: i64 = 0 as i64;
  let libc: i64 = callPtr(dlopenFn, "libc.so.6" as usize, 1);
  if (libc != (0 as i64)) {
    getenvFn = callPtr(dlsymFn, libc, "getenv" as usize);
  }
  let disp: i64 = getenvFn != (0 as i64) ? callPtr(getenvFn, "DISPLAY" as usize) : (0 as i64);
  let hasDisplay: bool = disp != (0 as i64) && load<u8>(disp as usize) != 0;

  let vkLib: i64 = callPtr(dlopenFn, "libvulkan.so.1" as usize, 2);
  if (vkLib != (0 as i64)) {
    let getInstProc: i64 = callPtr(dlsymFn, vkLib, "vkGetInstanceProcAddr" as usize);
    if (getInstProc != (0 as i64)) {
      let enumExt: i64 = callPtr(getInstProc, 0 as i64, "vkEnumerateInstanceExtensionProperties" as usize);
      if (enumExt != (0 as i64)) {
        let cntPtr: usize = allocZero(4);
        if ((callPtr(enumExt, 0 as i64, cntPtr, 0 as i64) as i32) == 0) {
          let cnt: i32 = load<i32>(cntPtr);
          if (cnt > 0) {
            let props: usize = allocZero(cnt * 260);
            if ((callPtr(enumExt, 0 as i64, cntPtr, props) as i32) == 0) {
              for (let i: i32 = 0; i < cnt; i += 1) {
                let namePtr: usize = props + ((i * 260) as usize);
                if (cstrEq(namePtr, "VK_KHR_surface" as usize)) hasSurface = true;
                else if (cstrEq(namePtr, "VK_KHR_xcb_surface" as usize)) hasXcb = true;
                else if (cstrEq(namePtr, "VK_KHR_wayland_surface" as usize)) hasWayland = true;
                else if (cstrEq(namePtr, "VK_KHR_display" as usize)) hasDisplayExt = true;
              }
            }
          }
        }
      }
    }
  }

  let s: usize = strOutNew(256);
  outStr(s, "{\"surface\":" as usize);
  outStr(s, (hasSurface ? "true" : "false") as usize);
  outStr(s, ",\"xcb\":" as usize);
  outStr(s, (hasXcb ? "true" : "false") as usize);
  outStr(s, ",\"wayland\":" as usize);
  outStr(s, (hasWayland ? "true" : "false") as usize);
  outStr(s, ",\"display\":" as usize);
  outStr(s, (hasDisplayExt ? "true" : "false") as usize);
  outStr(s, ",\"hasDisplay\":" as usize);
  outStr(s, (hasDisplay ? "true" : "false") as usize);
  outStr(s, ",\"libxcb\":" as usize);
  outStr(s, (hasLibxcb ? "true" : "false") as usize);
  outStr(s, "}\n" as usize);
  let so: StrOut = changetype<StrOut>(s);
  host_print(so.buf, so.len);
  return 0;
}

// --- Vulkan Helpers ---

fn vkAllocBindImage(
  device: i64,
  memPropsPtr: usize,
  vkGetImageMemReq: i64,
  vkAllocateMemory: i64,
  vkBindImageMemory: i64,
  img: i64,
  reqFlags: i32
): i64 {
  let req: usize = allocZero(24);
  callPtr(vkGetImageMemReq, device, img, req);
  let sz: i64 = load<i64>(req);
  let bits: i32 = load<i32>(req + 16);
  let memIdx: i32 = findMemType(memPropsPtr, bits, reqFlags, 0);
  let ai: usize = allocZero(32);
  store<i32>(ai, 5);
  store<i64>(ai + 16, sz);
  store<i32>(ai + 24, memIdx);
  let outMem: usize = allocZero(8);
  callPtr(vkAllocateMemory, device, ai, 0 as i64, outMem);
  let mem: i64 = load<i64>(outMem);
  callPtr(vkBindImageMemory, device, img, mem, 0 as i64);
  return mem;
}

fn vkCreateBufWithMem(
  device: i64,
  memPropsPtr: usize,
  vkCreateBuffer: i64,
  vkGetBufferMemReq: i64,
  vkAllocateMemory: i64,
  vkBindBufferMemory: i64,
  sizeBytes: i64,
  usage: i32,
  memFlags: i32,
  outMemPtr: usize
): i64 {
  let bi: usize = allocZero(56);
  store<i32>(bi, 12);
  store<i64>(bi + 24, sizeBytes);
  store<i32>(bi + 32, usage);
  let outBuf: usize = allocZero(8);
  callPtr(vkCreateBuffer, device, bi, 0 as i64, outBuf);
  let buf: i64 = load<i64>(outBuf);

  let req: usize = allocZero(24);
  callPtr(vkGetBufferMemReq, device, buf, req);
  let allocSz: i64 = load<i64>(req);
  let bits: i32 = load<i32>(req + 16);
  let mIdx: i32 = findMemType(memPropsPtr, bits, memFlags, 2);

  let ai: usize = allocZero(32);
  store<i32>(ai, 5);
  store<i64>(ai + 16, allocSz);
  store<i32>(ai + 24, mIdx);
  let outMem: usize = allocZero(8);
  callPtr(vkAllocateMemory, device, ai, 0 as i64, outMem);
  let mem: i64 = load<i64>(outMem);
  callPtr(vkBindBufferMemory, device, buf, mem, 0 as i64);
  store<i64>(outMemPtr, mem);
  return buf;
}

fn vkCreateTexImage2DMips(device: i64, vkCreateImage: i64, w: i32, h: i32, format: i32, usage: i32, mipLevels: i32): i64 {
  let ti: usize = allocZero(88);
  store<i32>(ti, 14);
  store<i32>(ti + 20, 1); // 2D
  store<i32>(ti + 24, format);
  store<i32>(ti + 28, w);
  store<i32>(ti + 32, h);
  store<i32>(ti + 36, 1);
  store<i32>(ti + 40, mipLevels);
  store<i32>(ti + 44, 1);
  store<i32>(ti + 48, 1);
  store<i32>(ti + 56, usage);
  let outImg: usize = allocZero(8);
  if ((callPtr(vkCreateImage, device, ti, 0 as i64, outImg) as i32) != 0) return 0 as i64;
  return load<i64>(outImg);
}

fn vkCreateTexImage2D(device: i64, vkCreateImage: i64, w: i32, h: i32, format: i32, usage: i32): i64 {
  return vkCreateTexImage2DMips(device, vkCreateImage, w, h, format, usage, 1);
}

fn vkCreateImgView2DMips(device: i64, vkCreateImageView: i64, img: i64, format: i32, aspect: i32, levelCount: i32): i64 {
  let vi: usize = allocZero(80);
  store<i32>(vi, 15);
  store<i64>(vi + 24, img);
  store<i32>(vi + 32, 1); // 2D
  store<i32>(vi + 36, format);
  store<i32>(vi + 56, aspect);
  store<i32>(vi + 64, levelCount);
  store<i32>(vi + 72, 1);
  let outView: usize = allocZero(8);
  callPtr(vkCreateImageView, device, vi, 0 as i64, outView);
  return load<i64>(outView);
}

fn vkCreateImgView2D(device: i64, vkCreateImageView: i64, img: i64, format: i32, aspect: i32): i64 {
  return vkCreateImgView2DMips(device, vkCreateImageView, img, format, aspect, 1);
}

fn vkEmitImageBarrierLevels(
  cmd: i64,
  vkCmdPipelineBarrier: i64,
  img: i64,
  srcStage: i32,
  dstStage: i32,
  srcAccess: i32,
  dstAccess: i32,
  oldLayout: i32,
  newLayout: i32,
  levelCount: i32
): void {
  let b: usize = allocZero(72);
  store<i32>(b, 45);
  store<i32>(b + 16, srcAccess);
  store<i32>(b + 20, dstAccess);
  store<i32>(b + 24, oldLayout);
  store<i32>(b + 28, newLayout);
  store<i32>(b + 32, -1);
  store<i32>(b + 36, -1);
  store<i64>(b + 40, img);
  store<i32>(b + 48, 1);
  store<i32>(b + 56, levelCount);
  store<i32>(b + 64, 1);
  callPtr(vkCmdPipelineBarrier, cmd, srcStage, dstStage, 0, 0, 0 as i64, 0, 0 as i64, 1, b);
}

fn vkEmitImageBarrier(
  cmd: i64,
  vkCmdPipelineBarrier: i64,
  img: i64,
  srcStage: i32,
  dstStage: i32,
  srcAccess: i32,
  dstAccess: i32,
  oldLayout: i32,
  newLayout: i32
): void {
  vkEmitImageBarrierLevels(cmd, vkCmdPipelineBarrier, img, srcStage, dstStage, srcAccess, dstAccess, oldLayout, newLayout, 1);
}

fn vkCreateOffscreenRtRenderPass(device: i64, vkCreateRenderPass: i64): i64 {
  let atts: usize = allocZero(72);
  // Attachment 0: RGBA8_UNORM (37), finalLayout = SHADER_READ_ONLY_OPTIMAL (5)
  store<i32>(atts + 4, 37);
  store<i32>(atts + 8, 1);
  store<i32>(atts + 12, 1); // CLEAR
  store<i32>(atts + 16, 0); // STORE
  store<i32>(atts + 20, 2);
  store<i32>(atts + 24, 2);
  store<i32>(atts + 28, 0); // UNDEFINED
  store<i32>(atts + 32, 5); // SHADER_READ_ONLY_OPTIMAL

  // Attachment 1: D32_SFLOAT (126)
  store<i32>(atts + 40, 126);
  store<i32>(atts + 44, 1);
  store<i32>(atts + 48, 1); // CLEAR
  store<i32>(atts + 52, 1); // DONT_CARE
  store<i32>(atts + 56, 2);
  store<i32>(atts + 60, 2);
  store<i32>(atts + 64, 0); // UNDEFINED
  store<i32>(atts + 68, 3); // DEPTH_STENCIL_ATTACHMENT_OPTIMAL

  let colorRef: usize = allocZero(8);
  store<i32>(colorRef, 0); store<i32>(colorRef + 4, 2);
  let depthRef: usize = allocZero(8);
  store<i32>(depthRef, 1); store<i32>(depthRef + 4, 3);

  let subpass: usize = allocZero(72);
  store<i32>(subpass + 24, 1);
  store<i64>(subpass + 32, colorRef as i64);
  store<i64>(subpass + 48, depthRef as i64);

  let deps: usize = allocZero(56);
  // Dependency 0: external -> subpass 0
  store<i32>(deps + 0, -1);
  store<i32>(deps + 4, 0);
  store<i32>(deps + 8, 0x0580);
  store<i32>(deps + 12, 0x0500);
  store<i32>(deps + 16, 0x0020);
  store<i32>(deps + 20, 0x0300);
  store<i32>(deps + 24, 1);
  // Dependency 1: subpass 0 -> external (COLOR_ATTACHMENT_OUTPUT -> FRAGMENT_SHADER)
  store<i32>(deps + 28 + 0, 0);
  store<i32>(deps + 28 + 4, -1);
  store<i32>(deps + 28 + 8, 0x0400);
  store<i32>(deps + 28 + 12, 0x0080);
  store<i32>(deps + 28 + 16, 0x0100);
  store<i32>(deps + 28 + 20, 0x0020);
  store<i32>(deps + 28 + 24, 1);

  let rpInfo: usize = allocZero(64);
  store<i32>(rpInfo, 38);
  store<i32>(rpInfo + 20, 2);
  store<i64>(rpInfo + 24, atts as i64);
  store<i32>(rpInfo + 32, 1);
  store<i64>(rpInfo + 40, subpass as i64);
  store<i32>(rpInfo + 48, 2);
  store<i64>(rpInfo + 56, deps as i64);
  let outRp: usize = allocZero(8);
  callPtr(vkCreateRenderPass, device, rpInfo, 0 as i64, outRp);
  return load<i64>(outRp);
}

struct RecordCtx {
  cmd: i64;
  renderPass: i64;
  width: i32;
  height: i32;
  hasCmdbuf: bool;
  scenePtr: usize;
  pl: i64;
  defaultDset: i64;
  defaultPipe: i64;
  defaultRtPipe: i64;
  builtinVbuf: i64;
  dynUboMapped: i64;
  totalUboBytes: i32;
  vkBeginCommandBuffer: i64;
  vkCmdBeginRenderPass: i64;
  vkCmdEndRenderPass: i64;
  vkCmdBindPipeline: i64;
  vkCmdBindDescriptorSets: i64;
  vkCmdBindVertexBuffers: i64;
  vkCmdBindIndexBuffer: i64;
  vkCmdDraw: i64;
  vkCmdDrawIndexed: i64;
  vkCmdSetViewport: i64;
  vkCmdSetScissor: i64;
  beginInfo: usize;
  rpBegin: usize;
  cvs: usize;
  dsPtrBox: usize;
  dynOffBox: usize;
  vbufBox: usize;
  voffBox: usize;
  vp: usize;
  scissor: usize;
}

fn recordSceneToFb(ctxPtr: usize, targetFb: i64): void {
  let ctx: RecordCtx = changetype<RecordCtx>(ctxPtr);
  let cmd: i64 = ctx.cmd;
  let beginInfo: usize = ctx.beginInfo;
  zeroMem(beginInfo, 32);
  store<i32>(beginInfo, 42);
  store<i32>(beginInfo + 16, 1); // ONE_TIME_SUBMIT_BIT
  callPtr(ctx.vkBeginCommandBuffer, cmd, beginInfo);

  let dsPtrBox: usize = ctx.dsPtrBox;
  let dynOffBox: usize = ctx.dynOffBox;
  let vbufBox: usize = ctx.vbufBox;
  let voffBox: usize = ctx.voffBox;
  let cvs: usize = ctx.cvs;
  let rpBegin: usize = ctx.rpBegin;

  if (ctx.hasCmdbuf) {
    let scene: GfxScene = changetype<GfxScene>(ctx.scenePtr);
    let cStride: i32 = sizeof(GfxCmd) as i32;
    let inPass: bool = false;
    let hasBoundPipe: bool = false;
    let curDynOff: i32 = 0;
    let uboCursor: i32 = 256;
    let curTexId: i32 = 0;
    let curShaderId: i32 = 0;
    let activeRtTexId: i32 = 0;
    let curRp: i64 = ctx.renderPass;
    let curFb: i64 = targetFb;
    let curW: i32 = ctx.width;
    let curH: i32 = ctx.height;
    let curPipePtr: usize = 0;

    for (let i: i32 = 0; i < scene.cmdCount; i += 1) {
      let gc: GfxCmd = changetype<GfxCmd>(scene.cmds + ((i * cStride) as usize));
      if (gc.op == 1) { // BEGIN_PASS
        if (inPass) callPtr(ctx.vkCmdEndRenderPass, cmd);
        zeroMem(cvs, 32);
        store<f32>(cvs + 0, ((gc.arg0 & 0xFF) as f32) / (255.0 as f32));
        store<f32>(cvs + 4, (((gc.arg0 >> 8) & 0xFF) as f32) / (255.0 as f32));
        store<f32>(cvs + 8, (((gc.arg0 >> 16) & 0xFF) as f32) / (255.0 as f32));
        store<f32>(cvs + 12, (((gc.arg0 >> 24) & 0xFF) as f32) / (255.0 as f32));
        store<i32>(cvs + 16, gc.arg1); // f32 bits of clearDepth

        zeroMem(rpBegin, 64);
        store<i32>(rpBegin, 43);
        store<i64>(rpBegin + 16, curRp);
        store<i64>(rpBegin + 24, curFb);
        store<i32>(rpBegin + 40, curW);
        store<i32>(rpBegin + 44, curH);
        store<i32>(rpBegin + 48, 2);
        store<i64>(rpBegin + 56, cvs as i64);
        callPtr(ctx.vkCmdBeginRenderPass, cmd, rpBegin, 0);
        inPass = true;

        store<f32>(ctx.vp + 0, 0.0 as f32);
        store<f32>(ctx.vp + 4, curH as f32);
        store<f32>(ctx.vp + 8, curW as f32);
        store<f32>(ctx.vp + 12, -(curH as f32));
        store<f32>(ctx.vp + 16, 0.0 as f32);
        store<f32>(ctx.vp + 20, 1.0 as f32);
        store<i32>(ctx.scissor + 0, 0);
        store<i32>(ctx.scissor + 4, 0);
        store<i32>(ctx.scissor + 8, curW);
        store<i32>(ctx.scissor + 12, curH);
        callPtr(ctx.vkCmdSetViewport, cmd, 0, 1, ctx.vp);
        callPtr(ctx.vkCmdSetScissor, cmd, 0, 1, ctx.scissor);

        store<i64>(dsPtrBox, findTexDset(ctx.scenePtr, curTexId, ctx.defaultDset));
        store<i32>(dynOffBox, curDynOff);
        callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
        if (curPipePtr != 0) {
          let gp: GfxPipe = changetype<GfxPipe>(curPipePtr);
          let vkP: i64 = (activeRtTexId > 0 && gp.vkRtPipe != (0 as i64)) ? gp.vkRtPipe : gp.vkPipe;
          callPtr(ctx.vkCmdBindPipeline, cmd, 0, vkP);
          hasBoundPipe = true;
        } else if (!hasBoundPipe || activeRtTexId > 0 || ctx.defaultRtPipe != ctx.defaultPipe) {
          let defP: i64 = (activeRtTexId > 0 && ctx.defaultRtPipe != (0 as i64)) ? ctx.defaultRtPipe : ctx.defaultPipe;
          callPtr(ctx.vkCmdBindPipeline, cmd, 0, defP);
          hasBoundPipe = true;
        }
      } else if (gc.op == 2) { // SET_PIPELINE
        let gpPtr: usize = findGfxPipe(ctx.scenePtr, gc.arg0);
        curPipePtr = gpPtr;
        let vkP: i64 = (activeRtTexId > 0 && ctx.defaultRtPipe != (0 as i64)) ? ctx.defaultRtPipe : ctx.defaultPipe;
        if (gpPtr != 0) {
          let gp: GfxPipe = changetype<GfxPipe>(gpPtr);
          vkP = (activeRtTexId > 0 && gp.vkRtPipe != (0 as i64)) ? gp.vkRtPipe : gp.vkPipe;
        }
        callPtr(ctx.vkCmdBindPipeline, cmd, 0, vkP);
        hasBoundPipe = true;
      } else if (gc.op == 3) { // SET_VBUF
        let gbPtr: usize = findGfxBuf(ctx.scenePtr, gc.arg0);
        if (gbPtr != 0) {
          let gb: GfxBuf = changetype<GfxBuf>(gbPtr);
          if (gb.vkBuf != (0 as i64)) {
            store<i64>(vbufBox, gb.vkBuf);
            store<i64>(voffBox, gc.arg1 as i64);
            callPtr(ctx.vkCmdBindVertexBuffers, cmd, 0, 1, vbufBox, voffBox);
          }
        }
      } else if (gc.op == 4) { // SET_IBUF
        let gbPtr: usize = findGfxBuf(ctx.scenePtr, gc.arg0);
        if (gbPtr != 0) {
          let gb: GfxBuf = changetype<GfxBuf>(gbPtr);
          if (gb.vkBuf != (0 as i64)) {
            callPtr(ctx.vkCmdBindIndexBuffer, cmd, gb.vkBuf, gc.arg1 as i64, 1);
          }
        }
      } else if (gc.op == 5) { // SET_UNIFORM
        let gbPtr: usize = findGfxBuf(ctx.scenePtr, gc.arg0);
        if (gbPtr != 0) {
          let gb: GfxBuf = changetype<GfxBuf>(gbPtr);
          if (gb.cpuData != 0 && gc.arg1 >= 0 && gc.arg1 < gb.byteLen) {
            let avail: i32 = gb.byteLen - gc.arg1;
            let copyLen: i32 = gc.arg2 < avail ? gc.arg2 : avail;
            if (uboCursor + copyLen <= ctx.totalUboBytes) {
              copyToHost64(ctx.dynUboMapped + (uboCursor as i64), gb.cpuData + (gc.arg1 as usize), copyLen);
              curDynOff = uboCursor;
              uboCursor += alignUp(copyLen > 0 ? copyLen : 4, 256);
              store<i64>(dsPtrBox, findTexDset(ctx.scenePtr, curTexId, ctx.defaultDset));
              store<i32>(dynOffBox, curDynOff);
              callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
            }
          }
        }
      } else if (gc.op == 6) { // DRAW
        if (inPass) {
          store<i64>(dsPtrBox, findTexDset(ctx.scenePtr, curTexId, ctx.defaultDset));
          store<i32>(dynOffBox, curDynOff);
          callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
          callPtr(ctx.vkCmdDraw, cmd, gc.arg0, 1, gc.arg1, 0);
        }
      } else if (gc.op == 7) { // DRAW_INDEXED
        if (inPass) {
          store<i64>(dsPtrBox, findTexDset(ctx.scenePtr, curTexId, ctx.defaultDset));
          store<i32>(dynOffBox, curDynOff);
          callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
          callPtr(ctx.vkCmdDrawIndexed, cmd, gc.arg0, 1, gc.arg1, gc.arg2, 0);
        }
      } else if (gc.op == 8) { // END_PASS
        if (inPass) {
          callPtr(ctx.vkCmdEndRenderPass, cmd);
          inPass = false;
        }
      } else if (gc.op == 9) { // SET_TEXTURE
        curTexId = gc.arg0;
      } else if (gc.op == 10) { // DRAW_INSTANCED
        if (inPass) {
          store<i64>(dsPtrBox, findTexDset(ctx.scenePtr, curTexId, ctx.defaultDset));
          store<i32>(dynOffBox, curDynOff);
          callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
          callPtr(ctx.vkCmdDraw, cmd, gc.arg0, gc.arg1 > 0 ? gc.arg1 : 1, gc.arg2, gc.arg3);
        }
      } else if (gc.op == 11) { // DRAW_INDEXED_INSTANCED
        if (inPass) {
          store<i64>(dsPtrBox, findTexDset(ctx.scenePtr, curTexId, ctx.defaultDset));
          store<i32>(dynOffBox, curDynOff);
          callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
          callPtr(ctx.vkCmdDrawIndexed, cmd, gc.arg0, gc.arg1 > 0 ? gc.arg1 : 1, gc.arg2, 0, gc.arg3);
        }
      } else if (gc.op == 12) { // SET_RENDER_TARGET
        if (inPass) {
          callPtr(ctx.vkCmdEndRenderPass, cmd);
          inPass = false;
        }
        if (gc.arg0 > 0) {
          let rtPtr: usize = findGfxTex(ctx.scenePtr, gc.arg0);
          if (rtPtr != 0) {
            let rt: GfxTex = changetype<GfxTex>(rtPtr);
            if (rt.rtFb != (0 as i64) && rt.rtRenderPass != (0 as i64)) {
              activeRtTexId = gc.arg0;
              curRp = rt.rtRenderPass;
              curFb = rt.rtFb;
              curW = rt.width > 0 ? rt.width : ctx.width;
              curH = rt.height > 0 ? rt.height : ctx.height;
            } else {
              activeRtTexId = 0;
              curRp = ctx.renderPass;
              curFb = targetFb;
              curW = ctx.width;
              curH = ctx.height;
            }
          } else {
            activeRtTexId = 0;
            curRp = ctx.renderPass;
            curFb = targetFb;
            curW = ctx.width;
            curH = ctx.height;
          }
        } else {
          activeRtTexId = 0;
          curRp = ctx.renderPass;
          curFb = targetFb;
          curW = ctx.width;
          curH = ctx.height;
        }
      } else if (gc.op == 13) { // SET_TEXTURE_SLOT
        if (gc.arg0 == 0) {
          curTexId = gc.arg1;
        }
      } else if (gc.op == 14) { // SET_VIEWPORT
        let vx: i32 = gc.arg0 < 0 ? 0 : (gc.arg0 > curW ? curW : gc.arg0);
        let vy: i32 = gc.arg1 < 0 ? 0 : (gc.arg1 > curH ? curH : gc.arg1);
        let vw: i32 = gc.arg2 < 0 ? 0 : gc.arg2;
        let vh: i32 = gc.arg3 < 0 ? 0 : gc.arg3;
        if (vx + vw > curW) vw = curW - vx;
        if (vy + vh > curH) vh = curH - vy;
        if (inPass) {
          if (vw > 0 && vh > 0) {
            store<f32>(ctx.vp + 0, vx as f32);
            store<f32>(ctx.vp + 4, (vy + vh) as f32);
            store<f32>(ctx.vp + 8, vw as f32);
            store<f32>(ctx.vp + 12, -(vh as f32));
            store<f32>(ctx.vp + 16, 0.0 as f32);
            store<f32>(ctx.vp + 20, 1.0 as f32);
            callPtr(ctx.vkCmdSetViewport, cmd, 0, 1, ctx.vp);
          }
          store<i32>(ctx.scissor + 0, vx);
          store<i32>(ctx.scissor + 4, vy);
          store<i32>(ctx.scissor + 8, vw);
          store<i32>(ctx.scissor + 12, vh);
          callPtr(ctx.vkCmdSetScissor, cmd, 0, 1, ctx.scissor);
        }
      } else if (gc.op == 15) { // SET_SHADER
        curShaderId = gc.arg0;
      }
    }
    if (inPass) callPtr(ctx.vkCmdEndRenderPass, cmd);
  } else {
    zeroMem(cvs, 32);
    store<f32>(cvs + 12, 1.0 as f32);
    store<f32>(cvs + 16, 1.0 as f32);
    zeroMem(rpBegin, 64);
    store<i32>(rpBegin, 43);
    store<i64>(rpBegin + 16, ctx.renderPass);
    store<i64>(rpBegin + 24, targetFb);
    store<i32>(rpBegin + 40, ctx.width);
    store<i32>(rpBegin + 44, ctx.height);
    store<i32>(rpBegin + 48, 2);
    store<i64>(rpBegin + 56, cvs as i64);
    callPtr(ctx.vkCmdBeginRenderPass, cmd, rpBegin, 0);
    store<f32>(ctx.vp + 0, 0.0 as f32);
    store<f32>(ctx.vp + 4, ctx.height as f32);
    store<f32>(ctx.vp + 8, ctx.width as f32);
    store<f32>(ctx.vp + 12, -(ctx.height as f32));
    store<f32>(ctx.vp + 16, 0.0 as f32);
    store<f32>(ctx.vp + 20, 1.0 as f32);
    store<i32>(ctx.scissor + 8, ctx.width);
    store<i32>(ctx.scissor + 12, ctx.height);
    callPtr(ctx.vkCmdSetViewport, cmd, 0, 1, ctx.vp);
    callPtr(ctx.vkCmdSetScissor, cmd, 0, 1, ctx.scissor);
    callPtr(ctx.vkCmdBindPipeline, cmd, 0, ctx.defaultPipe);
    store<i64>(dsPtrBox, ctx.defaultDset);
    store<i32>(dynOffBox, 0);
    callPtr(ctx.vkCmdBindDescriptorSets, cmd, 0, ctx.pl, 0, 1, dsPtrBox, 1, dynOffBox);
    store<i64>(vbufBox, ctx.builtinVbuf);
    store<i64>(voffBox, 0 as i64);
    callPtr(ctx.vkCmdBindVertexBuffers, cmd, 0, 1, vbufBox, voffBox);
    callPtr(ctx.vkCmdDraw, cmd, 3, 1, 0, 0);
    callPtr(ctx.vkCmdEndRenderPass, cmd);
  }
}

struct SwapState {
  device: i64;
  chosen: i64;
  surface: i64;
  renderPass: i64;
  memPropsPtr: usize;
  surfCaps: usize;
  chosenFmt: i32;
  chosenCS: i32;
  chosenPM: i32;
  minImgs: i32;
  compAlpha: i32;
  width: i32;
  height: i32;
  swapchain: i64;
  swapImgCount: i32;
  swapImgs: usize;
  swapViews: usize;
  swapFbs: usize;
  depthImg: i64;
  depthMem: i64;
  depthView: i64;
  imageAvailSem: i64;
  renderFinSem: i64;
  vkDeviceWaitIdle: i64;
  vkGetPhysicalDeviceSurfaceCapabilitiesKHR: i64;
  vkCreateSwapchainKHR: i64;
  vkDestroySwapchainKHR: i64;
  vkGetSwapchainImagesKHR: i64;
  vkCreateImageView: i64;
  vkDestroyImageView: i64;
  vkCreateImage: i64;
  vkDestroyImage: i64;
  vkGetImageMemReq: i64;
  vkAllocateMemory: i64;
  vkFreeMemory: i64;
  vkBindImageMemory: i64;
  vkCreateFramebuffer: i64;
  vkDestroyFramebuffer: i64;
  vkCreateSemaphore: i64;
  vkDestroySemaphore: i64;
}

fn recreateSwapchain(ssPtr: usize): bool {
  let ss: SwapState = changetype<SwapState>(ssPtr);
  if (ss.vkDeviceWaitIdle != (0 as i64)) callPtr(ss.vkDeviceWaitIdle, ss.device);
  if ((callPtr(ss.vkGetPhysicalDeviceSurfaceCapabilitiesKHR, ss.chosen, ss.surface, ss.surfCaps) as i32) != 0) {
    return false;
  }
  let curW: i32 = load<i32>(ss.surfCaps + 8);
  let curH: i32 = load<i32>(ss.surfCaps + 12);
  if (curW == 0 || curH == 0) return false;
  if (curW != -1 && curW > 0 && curH > 0) {
    ss.width = curW;
    ss.height = curH;
  } else {
    let minW: i32 = load<i32>(ss.surfCaps + 16);
    let minH: i32 = load<i32>(ss.surfCaps + 20);
    let maxW: i32 = load<i32>(ss.surfCaps + 24);
    let maxH: i32 = load<i32>(ss.surfCaps + 28);
    if (ss.width < minW) ss.width = minW;
    if (maxW > 0 && ss.width > maxW) ss.width = maxW;
    if (ss.height < minH) ss.height = minH;
    if (maxH > 0 && ss.height > maxH) ss.height = maxH;
  }
  if (ss.width <= 0 || ss.height <= 0) return false;

  for (let i: i32 = 0; i < ss.swapImgCount; i += 1) {
    let fb: i64 = load<i64>(ss.swapFbs + ((i * 8) as usize));
    let vw: i64 = load<i64>(ss.swapViews + ((i * 8) as usize));
    if (fb != (0 as i64)) {
      callPtr(ss.vkDestroyFramebuffer, ss.device, fb, 0 as i64);
      store<i64>(ss.swapFbs + ((i * 8) as usize), 0 as i64);
    }
    if (vw != (0 as i64)) {
      callPtr(ss.vkDestroyImageView, ss.device, vw, 0 as i64);
      store<i64>(ss.swapViews + ((i * 8) as usize), 0 as i64);
    }
  }
  ss.swapImgCount = 0;

  if (ss.depthView != (0 as i64)) { callPtr(ss.vkDestroyImageView, ss.device, ss.depthView, 0 as i64); ss.depthView = 0 as i64; }
  if (ss.depthImg != (0 as i64)) { callPtr(ss.vkDestroyImage, ss.device, ss.depthImg, 0 as i64); ss.depthImg = 0 as i64; }
  if (ss.depthMem != (0 as i64)) { callPtr(ss.vkFreeMemory, ss.device, ss.depthMem, 0 as i64); ss.depthMem = 0 as i64; }

  let curTrans: i32 = load<i32>(ss.surfCaps + 40);
  let oldSc: i64 = ss.swapchain;
  let scInfo: usize = allocZero(104);
  store<i32>(scInfo + 0, 1000001000);
  store<i64>(scInfo + 24, ss.surface);
  store<i32>(scInfo + 32, ss.minImgs);
  store<i32>(scInfo + 36, ss.chosenFmt);
  store<i32>(scInfo + 40, ss.chosenCS);
  store<i32>(scInfo + 44, ss.width);
  store<i32>(scInfo + 48, ss.height);
  store<i32>(scInfo + 52, 1);
  store<i32>(scInfo + 56, 0x10);
  store<i32>(scInfo + 60, 0);
  store<i32>(scInfo + 80, curTrans != 0 ? curTrans : 0x01);
  store<i32>(scInfo + 84, ss.compAlpha);
  store<i32>(scInfo + 88, ss.chosenPM);
  store<i32>(scInfo + 92, 1);
  store<i64>(scInfo + 96, oldSc);

  let outSc: usize = allocZero(8);
  if ((callPtr(ss.vkCreateSwapchainKHR, ss.device, scInfo, 0 as i64, outSc) as i32) != 0 || load<i64>(outSc) == (0 as i64)) {
    return false;
  }
  let newSc: i64 = load<i64>(outSc);
  if (oldSc != (0 as i64)) {
    callPtr(ss.vkDestroySwapchainKHR, ss.device, oldSc, 0 as i64);
  }
  ss.swapchain = newSc;

  let scCntPtr: usize = allocZero(4);
  callPtr(ss.vkGetSwapchainImagesKHR, ss.device, ss.swapchain, scCntPtr, 0 as i64);
  let cnt: i32 = load<i32>(scCntPtr);
  if (cnt > 16) cnt = 16;
  ss.swapImgCount = cnt;
  store<i32>(scCntPtr, cnt);
  callPtr(ss.vkGetSwapchainImagesKHR, ss.device, ss.swapchain, scCntPtr, ss.swapImgs);

  for (let i: i32 = 0; i < cnt; i += 1) {
    let sImg: i64 = load<i64>(ss.swapImgs + ((i * 8) as usize));
    store<i64>(ss.swapViews + ((i * 8) as usize), vkCreateImgView2D(ss.device, ss.vkCreateImageView, sImg, ss.chosenFmt, 1));
  }

  ss.depthImg = vkCreateTexImage2D(ss.device, ss.vkCreateImage, ss.width, ss.height, 126, 0x20);
  ss.depthMem = vkAllocBindImage(ss.device, ss.memPropsPtr, ss.vkGetImageMemReq, ss.vkAllocateMemory, ss.vkBindImageMemory, ss.depthImg, 1);
  ss.depthView = vkCreateImgView2D(ss.device, ss.vkCreateImageView, ss.depthImg, 126, 2);

  for (let i: i32 = 0; i < cnt; i += 1) {
    let fbViews: usize = allocZero(16);
    store<i64>(fbViews, load<i64>(ss.swapViews + ((i * 8) as usize)));
    store<i64>(fbViews + 8, ss.depthView);
    let fbInfo: usize = allocZero(64);
    store<i32>(fbInfo, 37);
    store<i64>(fbInfo + 24, ss.renderPass);
    store<i32>(fbInfo + 32, 2);
    store<i64>(fbInfo + 40, fbViews as i64);
    store<i32>(fbInfo + 48, ss.width);
    store<i32>(fbInfo + 52, ss.height);
    store<i32>(fbInfo + 56, 1);
    let outFb: usize = allocZero(8);
    callPtr(ss.vkCreateFramebuffer, ss.device, fbInfo, 0 as i64, outFb);
    store<i64>(ss.swapFbs + ((i * 8) as usize), load<i64>(outFb));
  }

  if (ss.imageAvailSem != (0 as i64)) callPtr(ss.vkDestroySemaphore, ss.device, ss.imageAvailSem, 0 as i64);
  if (ss.renderFinSem != (0 as i64)) callPtr(ss.vkDestroySemaphore, ss.device, ss.renderFinSem, 0 as i64);
  let semInfo: usize = allocZero(24);
  store<i32>(semInfo + 0, 9);
  let outSem: usize = allocZero(8);
  callPtr(ss.vkCreateSemaphore, ss.device, semInfo, 0 as i64, outSem);
  ss.imageAvailSem = load<i64>(outSem);
  store<i64>(outSem, 0 as i64);
  callPtr(ss.vkCreateSemaphore, ss.device, semInfo, 0 as i64, outSem);
  ss.renderFinSem = load<i64>(outSem);

  return true;
}

// --- Entry Point ---

export fn main(): i32 {
  arenaInit(256);

  let dlopenFn: i64 = load<i64>(GOT_DLOPEN_ADDR);
  let dlsymFn: i64 = load<i64>(GOT_DLSYM_ADDR);
  if (dlopenFn == (0 as i64) || dlsymFn == (0 as i64)) {
    printSkip("dynamic linker GOT not initialized" as usize);
    return 0;
  }

  let argc: i32 = host_arg_count();
  let vertPath: usize = 0;
  let fragPath: usize = 0;
  let cmdbufPath: usize = 0;
  let outPpmPath: usize = 0;
  let width: i32 = 256;
  let height: i32 = 256;
  let hasWidth: bool = false;
  let hasHeight: bool = false;
  let doProbeWsi: bool = false;
  let windowMode: bool = false;
  let displayMode: bool = false;
  let frames: i32 = 1;

  let ai: i32 = 0;
  while (ai < argc) {
    let arg: usize = allocZero(512);
    let al: i32 = host_arg_get(ai, arg, 511);
    store<u8>(arg + (al as usize), 0 as u8);
    if (cstrEq(arg, "--probe-wsi" as usize)) {
      doProbeWsi = true;
    } else if (cstrEq(arg, "--window" as usize)) {
      windowMode = true;
    } else if (cstrEq(arg, "--display" as usize)) {
      displayMode = true;
    } else if (cstrEq(arg, "--frames" as usize) && ai + 1 < argc) {
      ai += 1;
      let fb: usize = allocZero(64);
      host_arg_get(ai, fb, 63);
      let fv: i32 = parsePositiveInt(fb);
      if (fv > 0) frames = fv;
    } else if (cstrEq(arg, "--cmdbuf" as usize) && ai + 1 < argc) {
      ai += 1;
      cmdbufPath = allocZero(512);
      let cl: i32 = host_arg_get(ai, cmdbufPath, 511);
      store<u8>(cmdbufPath + (cl as usize), 0 as u8);
    } else if (cstrEq(arg, "--width" as usize) && ai + 1 < argc) {
      ai += 1;
      let wb: usize = allocZero(64);
      host_arg_get(ai, wb, 63);
      let wv: i32 = parsePositiveInt(wb);
      if (wv > 0) { width = wv; hasWidth = true; }
    } else if (cstrEq(arg, "--height" as usize) && ai + 1 < argc) {
      ai += 1;
      let hb: usize = allocZero(64);
      host_arg_get(ai, hb, 63);
      let hv: i32 = parsePositiveInt(hb);
      if (hv > 0) { height = hv; hasHeight = true; }
    } else if (cstrEq(arg, "--out" as usize) && ai + 1 < argc) {
      ai += 1;
      outPpmPath = allocZero(512);
      let ol: i32 = host_arg_get(ai, outPpmPath, 511);
      store<u8>(outPpmPath + (ol as usize), 0 as u8);
    } else if (load<u8>(arg) != 45) {
      if (vertPath == 0) vertPath = arg;
      else if (fragPath == 0) fragPath = arg;
    }
    ai += 1;
  }

  if (doProbeWsi) {
    return probeWsi(dlopenFn, dlsymFn);
  }

  if (windowMode && displayMode) displayMode = false;
  let presentMode: bool = windowMode || displayMode;

  if (vertPath == 0 || fragPath == 0) {
    printSkip("usage: vk-gfx-ms <vert.spv> <frag.spv> [--cmdbuf <file.gfxcmd>] [--width W] [--height H] [--out <out.ppm>] [--window] [--display] [--frames N] | --probe-wsi" as usize);
    return 0;
  }

  let vertBuf: usize = alloc(4194304);
  let vertSize: i32 = host_read_file(vertPath, cstrLen(vertPath), vertBuf, 4194304);
  let fragBuf: usize = alloc(4194304);
  let fragSize: i32 = host_read_file(fragPath, cstrLen(fragPath), fragBuf, 4194304);
  if (vertSize <= 0 || (vertSize & 3) != 0) {
    printSkip("invalid or unreadable vert.spv" as usize);
    return 0;
  }
  if (fragSize <= 0 || (fragSize & 3) != 0) {
    printSkip("invalid or unreadable frag.spv" as usize);
    return 0;
  }

  let scenePtr: usize = allocZero(sizeof(GfxScene) as i32);
  let scene: GfxScene = changetype<GfxScene>(scenePtr);
  let hasCmdbuf: bool = false;
  if (cmdbufPath != 0) {
    let cbBuf: usize = alloc(16777216);
    let cbSize: i32 = host_read_file(cmdbufPath, cstrLen(cmdbufPath), cbBuf, 16777216);
    if (cbSize <= 0 || parseGfx1(cbBuf, cbSize, scenePtr) != 0) {
      printSkip("invalid GFX1 command buffer" as usize);
      return 0;
    }
    hasCmdbuf = true;
    if (!hasWidth && scene.width > 0) width = scene.width;
    if (!hasHeight && scene.height > 0) height = scene.height;
  }

  // XCB window setup if --window is requested
  let xcbConn: i64 = 0 as i64;
  let xcbWin: i32 = 0;
  let wmDeleteAtom: i32 = 0;
  let xcb_poll_for_event: i64 = 0 as i64;
  let xcb_disconnect: i64 = 0 as i64;
  let freeFn: i64 = 0 as i64;

  if (windowMode) {
    let libc: i64 = callPtr(dlopenFn, "libc.so.6" as usize, 1);
    let getenvFn: i64 = 0 as i64;
    if (libc != (0 as i64)) {
      getenvFn = callPtr(dlsymFn, libc, "getenv" as usize);
      freeFn = callPtr(dlsymFn, libc, "free" as usize);
    }
    let disp: i64 = getenvFn != (0 as i64) ? callPtr(getenvFn, "DISPLAY" as usize) : (0 as i64);
    if (disp == (0 as i64) || load<u8>(disp as usize) == 0) {
      printWinErr();
      return 1;
    }
    let xcbLib: i64 = callPtr(dlopenFn, "libxcb.so.1" as usize, 1);
    if (xcbLib == (0 as i64)) {
      printWinErr();
      return 1;
    }
    let xcb_connect: i64 = callPtr(dlsymFn, xcbLib, "xcb_connect" as usize);
    let xcb_connection_has_error: i64 = callPtr(dlsymFn, xcbLib, "xcb_connection_has_error" as usize);
    let xcb_get_setup: i64 = callPtr(dlsymFn, xcbLib, "xcb_get_setup" as usize);
    let xcb_setup_roots_iterator: i64 = callPtr(dlsymFn, xcbLib, "xcb_setup_roots_iterator" as usize);
    let xcb_generate_id: i64 = callPtr(dlsymFn, xcbLib, "xcb_generate_id" as usize);
    let xcb_create_window: i64 = callPtr(dlsymFn, xcbLib, "xcb_create_window" as usize);
    let xcb_map_window: i64 = callPtr(dlsymFn, xcbLib, "xcb_map_window" as usize);
    let xcb_flush: i64 = callPtr(dlsymFn, xcbLib, "xcb_flush" as usize);
    xcb_poll_for_event = callPtr(dlsymFn, xcbLib, "xcb_poll_for_event" as usize);
    xcb_disconnect = callPtr(dlsymFn, xcbLib, "xcb_disconnect" as usize);
    let xcb_intern_atom: i64 = callPtr(dlsymFn, xcbLib, "xcb_intern_atom" as usize);
    let xcb_intern_atom_reply: i64 = callPtr(dlsymFn, xcbLib, "xcb_intern_atom_reply" as usize);
    let xcb_change_property: i64 = callPtr(dlsymFn, xcbLib, "xcb_change_property" as usize);

    if (xcb_connect == (0 as i64) || xcb_connection_has_error == (0 as i64) ||
        xcb_get_setup == (0 as i64) || xcb_setup_roots_iterator == (0 as i64) ||
        xcb_generate_id == (0 as i64) || xcb_create_window == (0 as i64) ||
        xcb_map_window == (0 as i64) || xcb_flush == (0 as i64) ||
        xcb_poll_for_event == (0 as i64) || xcb_disconnect == (0 as i64)) {
      printWinErr();
      return 1;
    }

    xcbConn = callPtr(xcb_connect, disp, 0 as i64);
    if (xcbConn == (0 as i64) || (callPtr(xcb_connection_has_error, xcbConn) as i32) != 0) {
      if (xcbConn != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
      printWinErr();
      return 1;
    }

    let setup: i64 = callPtr(xcb_get_setup, xcbConn);
    let scr: i64 = setup != (0 as i64) ? callPtr(xcb_setup_roots_iterator, setup) : (0 as i64);
    if (scr == (0 as i64)) {
      callPtr(xcb_disconnect, xcbConn);
      printWinErr();
      return 1;
    }

    xcbWin = callPtr(xcb_generate_id, xcbConn) as i32;
    let cwMask: i32 = 2 | 2048; // XCB_CW_BACK_PIXEL | XCB_CW_EVENT_MASK
    let cwVals: usize = allocZero(8);
    store<i32>(cwVals + 0, load<i32>((scr + (12 as i64)) as usize)); // black_pixel
    store<i32>(cwVals + 4, 0x00000001 | 0x00000002 | 0x00008000 | 0x00020000);
    let rootWin: i32 = load<i32>(scr as usize);
    let rootVisual: i32 = load<i32>((scr + (32 as i64)) as usize);
    callPtr(xcb_create_window, xcbConn, 0, xcbWin, rootWin, 0, 0,
            width, height, 0, 1, rootVisual, cwMask, cwVals);

    if (xcb_intern_atom != (0 as i64) && xcb_intern_atom_reply != (0 as i64) && xcb_change_property != (0 as i64)) {
      let cProt: i64 = callPtr(xcb_intern_atom, xcbConn, 1, 12, "WM_PROTOCOLS" as usize);
      let cDel: i64 = callPtr(xcb_intern_atom, xcbConn, 0, 16, "WM_DELETE_WINDOW" as usize);
      let rProt: i64 = callPtr(xcb_intern_atom_reply, xcbConn, cProt, 0 as i64);
      let rDel: i64 = callPtr(xcb_intern_atom_reply, xcbConn, cDel, 0 as i64);
      if (rProt != (0 as i64) && rDel != (0 as i64)) {
        wmDeleteAtom = load<i32>((rDel + (8 as i64)) as usize);
        let protAtom: i32 = load<i32>((rProt + (8 as i64)) as usize);
        let atomBox: usize = allocZero(4);
        store<i32>(atomBox, wmDeleteAtom);
        callPtr(xcb_change_property, xcbConn, 0, xcbWin, protAtom, 4, 32, 1, atomBox);
      }
      if (freeFn != (0 as i64)) {
        if (rProt != (0 as i64)) callPtr(freeFn, rProt);
        if (rDel != (0 as i64)) callPtr(freeFn, rDel);
      }
    }

    callPtr(xcb_map_window, xcbConn, xcbWin);
    callPtr(xcb_flush, xcbConn);
  }

  let lib: i64 = callPtr(dlopenFn, "libvulkan.so.1" as usize, 2);
  if (lib == (0 as i64)) {
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    printSkip("libvulkan.so.1 not available" as usize);
    return 0;
  }
  let vkGetInstanceProcAddr: i64 = callPtr(dlsymFn, lib, "vkGetInstanceProcAddr" as usize);
  if (vkGetInstanceProcAddr == (0 as i64)) {
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    printSkip("vkGetInstanceProcAddr not found" as usize);
    return 0;
  }
  let vkCreateInstance: i64 = callPtr(vkGetInstanceProcAddr, 0 as i64, "vkCreateInstance" as usize);
  if (vkCreateInstance == (0 as i64)) {
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    printSkip("vkCreateInstance not found" as usize);
    return 0;
  }

  let appInfo: usize = allocZero(48);
  store<i32>(appInfo, 0);
  store<i64>(appInfo + 16, ("msx-vk-gfx-ms" as usize) as i64);
  store<i32>(appInfo + 44, (1 << 22) | (1 << 12)); // Vulkan 1.1

  let instInfo: usize = allocZero(64);
  store<i32>(instInfo, 1);
  store<i64>(instInfo + 24, appInfo as i64);
  if (presentMode) {
    let wsiInstExts: usize = allocZero(16);
    store<i64>(wsiInstExts + 0, ("VK_KHR_surface" as usize) as i64);
    if (windowMode) {
      store<i64>(wsiInstExts + 8, ("VK_KHR_xcb_surface" as usize) as i64);
    } else {
      store<i64>(wsiInstExts + 8, ("VK_KHR_display" as usize) as i64);
    }
    store<i32>(instInfo + 48, 2);
    store<i64>(instInfo + 56, wsiInstExts as i64);
  }

  let outInst: usize = allocZero(8);
  if ((callPtr(vkCreateInstance, instInfo, 0 as i64, outInst) as i32) != 0) {
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    if (displayMode) {
      printDispErr();
      return 1;
    }
    printSkip("vkCreateInstance failed" as usize);
    return 0;
  }
  let instance: i64 = load<i64>(outInst);
  if (instance == (0 as i64)) {
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    if (displayMode) {
      printDispErr();
      return 1;
    }
    printSkip("vkCreateInstance returned null" as usize);
    return 0;
  }

  let vkDestroyInstance: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkDestroyInstance" as usize);
  let vkEnumeratePhysicalDevices: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkEnumeratePhysicalDevices" as usize);
  let vkGetPhysicalDeviceProperties: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceProperties" as usize);
  let vkGetPhysicalDeviceQueueFamilyProperties: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceQueueFamilyProperties" as usize);
  let vkGetPhysicalDeviceMemoryProperties: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceMemoryProperties" as usize);
  let vkCreateDevice: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkCreateDevice" as usize);
  let vkGetDeviceProcAddr: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetDeviceProcAddr" as usize);
  let vkCreateXcbSurfaceKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkCreateXcbSurfaceKHR" as usize);
  let vkDestroySurfaceKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkDestroySurfaceKHR" as usize);
  let vkGetPhysicalDeviceSurfaceSupportKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceSurfaceSupportKHR" as usize);
  let vkGetPhysicalDeviceSurfaceCapabilitiesKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceSurfaceCapabilitiesKHR" as usize);
  let vkGetPhysicalDeviceSurfaceFormatsKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceSurfaceFormatsKHR" as usize);
  let vkGetPhysicalDeviceSurfacePresentModesKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceSurfacePresentModesKHR" as usize);
  let vkGetPhysicalDeviceDisplayPropertiesKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceDisplayPropertiesKHR" as usize);
  let vkGetPhysicalDeviceDisplayPlanePropertiesKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetPhysicalDeviceDisplayPlanePropertiesKHR" as usize);
  let vkGetDisplayModePropertiesKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkGetDisplayModePropertiesKHR" as usize);
  let vkCreateDisplayPlaneSurfaceKHR: i64 = callPtr(vkGetInstanceProcAddr, instance, "vkCreateDisplayPlaneSurfaceKHR" as usize);

  let surface: i64 = 0 as i64;
  if (windowMode) {
    if (vkCreateXcbSurfaceKHR == (0 as i64) || vkDestroySurfaceKHR == (0 as i64) ||
        vkGetPhysicalDeviceSurfaceSupportKHR == (0 as i64) || vkGetPhysicalDeviceSurfaceCapabilitiesKHR == (0 as i64) ||
        vkGetPhysicalDeviceSurfaceFormatsKHR == (0 as i64) || vkGetPhysicalDeviceSurfacePresentModesKHR == (0 as i64)) {
      callPtr(vkDestroyInstance, instance, 0 as i64);
      if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
      printSkip("VK_KHR_xcb_surface functions missing" as usize);
      return 0;
    }
    let sInfo: usize = allocZero(40);
    store<i32>(sInfo + 0, 1000005000);
    store<i64>(sInfo + 24, xcbConn);
    store<i32>(sInfo + 32, xcbWin);
    let outSurf: usize = allocZero(8);
    if ((callPtr(vkCreateXcbSurfaceKHR, instance, sInfo, 0 as i64, outSurf) as i32) != 0 || load<i64>(outSurf) == (0 as i64)) {
      callPtr(vkDestroyInstance, instance, 0 as i64);
      if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
      printSkip("vkCreateXcbSurfaceKHR failed" as usize);
      return 0;
    }
    surface = load<i64>(outSurf);
  } else if (displayMode) {
    if (vkGetPhysicalDeviceDisplayPropertiesKHR == (0 as i64) ||
        vkGetPhysicalDeviceDisplayPlanePropertiesKHR == (0 as i64) ||
        vkGetDisplayModePropertiesKHR == (0 as i64) ||
        vkCreateDisplayPlaneSurfaceKHR == (0 as i64) ||
        vkDestroySurfaceKHR == (0 as i64) ||
        vkGetPhysicalDeviceSurfaceSupportKHR == (0 as i64) ||
        vkGetPhysicalDeviceSurfaceCapabilitiesKHR == (0 as i64) ||
        vkGetPhysicalDeviceSurfaceFormatsKHR == (0 as i64) ||
        vkGetPhysicalDeviceSurfacePresentModesKHR == (0 as i64)) {
      callPtr(vkDestroyInstance, instance, 0 as i64);
      printDispErr();
      return 1;
    }
  }

  let devCountPtr: usize = allocZero(4);
  callPtr(vkEnumeratePhysicalDevices, instance, devCountPtr, 0 as i64);
  let devCount: i32 = load<i32>(devCountPtr);
  if (devCount <= 0) {
    if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
    callPtr(vkDestroyInstance, instance, 0 as i64);
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    if (displayMode) {
      printDispErr();
      return 1;
    }
    printSkip("no Vulkan physical devices" as usize);
    return 0;
  }
  if (devCount > 16) devCount = 16;
  store<i32>(devCountPtr, devCount);
  let devs: usize = allocZero(16 * 8);
  callPtr(vkEnumeratePhysicalDevices, instance, devCountPtr, devs);

  let chosen: i64 = 0 as i64;
  let chosenProps: usize = allocZero(2560);
  let chosenQF: i32 = 0;
  let bestScore: i32 = -1;
  let tmpProps: usize = allocZero(2560);
  let qfs: usize = allocZero(32 * 24);
  let qfCountPtr: usize = allocZero(4);
  let surfSuppPtr: usize = allocZero(4);
  let dispCntPtr: usize = allocZero(4);
  let planeCntPtr: usize = allocZero(4);
  let modeCntPtr: usize = allocZero(4);
  let chosenDispMode: i64 = 0 as i64;
  let chosenModeW: i32 = 0;
  let chosenModeH: i32 = 0;

  for (let i: i32 = 0; i < devCount; i += 1) {
    let pd: i64 = load<i64>(devs + ((i * 8) as usize));
    zeroMem(tmpProps, 2560);
    callPtr(vkGetPhysicalDeviceProperties, pd, tmpProps);
    store<i32>(qfCountPtr, 0);
    callPtr(vkGetPhysicalDeviceQueueFamilyProperties, pd, qfCountPtr, 0 as i64);
    let qfCount: i32 = load<i32>(qfCountPtr);
    if (qfCount <= 0 || qfCount > 32) continue;
    callPtr(vkGetPhysicalDeviceQueueFamilyProperties, pd, qfCountPtr, qfs);

    let gfxIdx: i32 = -1;
    for (let q: i32 = 0; q < qfCount; q += 1) {
      let qFlags: i32 = load<i32>(qfs + ((q * 24) as usize));
      if ((qFlags & 1) != 0) {
        if (windowMode) {
          store<i32>(surfSuppPtr, 0);
          if ((callPtr(vkGetPhysicalDeviceSurfaceSupportKHR, pd, q, surface, surfSuppPtr) as i32) != 0 || load<i32>(surfSuppPtr) == 0) {
            continue;
          }
        }
        gfxIdx = q;
        break;
      }
    }
    if (gfxIdx < 0) continue;

    let candDispMode: i64 = 0 as i64;
    let candModeW: i32 = 0;
    let candModeH: i32 = 0;
    if (displayMode) {
      store<i32>(dispCntPtr, 0);
      if ((callPtr(vkGetPhysicalDeviceDisplayPropertiesKHR, pd, dispCntPtr, 0 as i64) as i32) != 0) continue;
      let dCnt: i32 = load<i32>(dispCntPtr);
      if (dCnt <= 0) continue;
      if (dCnt > 16) dCnt = 16;
      store<i32>(dispCntPtr, dCnt);
      let dProps: usize = allocZero(16 * 48);
      let dRc: i32 = callPtr(vkGetPhysicalDeviceDisplayPropertiesKHR, pd, dispCntPtr, dProps) as i32;
      if (dRc < 0) continue;
      dCnt = load<i32>(dispCntPtr);
      if (dCnt <= 0) continue;

      store<i32>(planeCntPtr, 0);
      if ((callPtr(vkGetPhysicalDeviceDisplayPlanePropertiesKHR, pd, planeCntPtr, 0 as i64) as i32) != 0) continue;
      if (load<i32>(planeCntPtr) <= 0) continue;

      for (let d: i32 = 0; d < dCnt; d += 1) {
        let dispHandle: i64 = load<i64>(dProps + ((d * 48) as usize));
        if (dispHandle == (0 as i64)) continue;
        store<i32>(modeCntPtr, 0);
        if ((callPtr(vkGetDisplayModePropertiesKHR, pd, dispHandle, modeCntPtr, 0 as i64) as i32) != 0) continue;
        let mCnt: i32 = load<i32>(modeCntPtr);
        if (mCnt <= 0) continue;
        if (mCnt > 64) mCnt = 64;
        store<i32>(modeCntPtr, mCnt);
        let mProps: usize = allocZero(64 * 24);
        let mRc: i32 = callPtr(vkGetDisplayModePropertiesKHR, pd, dispHandle, modeCntPtr, mProps) as i32;
        if (mRc < 0 || load<i32>(modeCntPtr) <= 0) continue;
        let dm: i64 = load<i64>(mProps + 0);
        let mw: i32 = load<i32>(mProps + 8);
        let mh: i32 = load<i32>(mProps + 12);
        if (dm != (0 as i64) && mw > 0 && mh > 0) {
          candDispMode = dm;
          candModeW = mw;
          candModeH = mh;
          break;
        }
      }
      if (candDispMode == (0 as i64)) continue;
    }

    let dType: i32 = load<i32>(tmpProps + 16);
    let score: i32 = 10;
    if (dType == 2) score = 100;
    else if (dType == 1) score = 80;
    else if (dType == 3) score = 40;
    else if (dType == 4) score = 20;

    if (score > bestScore) {
      bestScore = score;
      chosen = pd;
      copyMem(chosenProps, tmpProps, 2560);
      chosenQF = gfxIdx;
      chosenDispMode = candDispMode;
      chosenModeW = candModeW;
      chosenModeH = candModeH;
    }
  }

  if (chosen == (0 as i64)) {
    if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
    callPtr(vkDestroyInstance, instance, 0 as i64);
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    if (displayMode) {
      printDispErr();
      return 1;
    }
    printSkip("no Vulkan graphics queue family" as usize);
    return 0;
  }

  if (displayMode) {
    let dInfo: usize = allocZero(64);
    store<i32>(dInfo + 0, 1000002001); // VK_STRUCTURE_TYPE_DISPLAY_SURFACE_CREATE_INFO_KHR
    store<i64>(dInfo + 24, chosenDispMode);
    store<i32>(dInfo + 32, 0); // planeIndex
    store<i32>(dInfo + 36, 0); // planeStackIndex
    store<i32>(dInfo + 40, 1); // VK_SURFACE_TRANSFORM_IDENTITY_BIT_KHR
    store<f32>(dInfo + 44, 1.0 as f32); // globalAlpha
    store<i32>(dInfo + 48, 1); // VK_DISPLAY_PLANE_ALPHA_OPAQUE_BIT_KHR
    store<i32>(dInfo + 52, chosenModeW);
    store<i32>(dInfo + 56, chosenModeH);
    let outSurf: usize = allocZero(8);
    if ((callPtr(vkCreateDisplayPlaneSurfaceKHR, instance, dInfo, 0 as i64, outSurf) as i32) != 0 || load<i64>(outSurf) == (0 as i64)) {
      callPtr(vkDestroyInstance, instance, 0 as i64);
      printDispErr();
      return 1;
    }
    surface = load<i64>(outSurf);

    store<i32>(qfCountPtr, 0);
    callPtr(vkGetPhysicalDeviceQueueFamilyProperties, chosen, qfCountPtr, 0 as i64);
    let cQfCount: i32 = load<i32>(qfCountPtr);
    if (cQfCount > 32) cQfCount = 32;
    callPtr(vkGetPhysicalDeviceQueueFamilyProperties, chosen, qfCountPtr, qfs);
    let suppQF: i32 = -1;
    for (let q: i32 = 0; q < cQfCount; q += 1) {
      let qFlags: i32 = load<i32>(qfs + ((q * 24) as usize));
      if ((qFlags & 1) != 0) {
        store<i32>(surfSuppPtr, 0);
        if ((callPtr(vkGetPhysicalDeviceSurfaceSupportKHR, chosen, q, surface, surfSuppPtr) as i32) == 0 && load<i32>(surfSuppPtr) != 0) {
          suppQF = q;
          break;
        }
      }
    }
    if (suppQF < 0) {
      if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
      callPtr(vkDestroyInstance, instance, 0 as i64);
      printDispErr();
      return 1;
    }
    chosenQF = suppQF;
    if (!hasWidth) width = chosenModeW;
    if (!hasHeight) height = chosenModeH;
  }

  let qPrio: usize = allocZero(4);
  store<f32>(qPrio, 1.0 as f32);
  let qInfo: usize = allocZero(40);
  store<i32>(qInfo, 2);
  store<i32>(qInfo + 20, chosenQF);
  store<i32>(qInfo + 24, 1);
  store<i64>(qInfo + 32, qPrio as i64);

  let devInfo: usize = allocZero(72);
  store<i32>(devInfo, 3);
  store<i32>(devInfo + 20, 1);
  store<i64>(devInfo + 24, qInfo as i64);
  if (presentMode) {
    let wsiDevExts: usize = allocZero(8);
    store<i64>(wsiDevExts, ("VK_KHR_swapchain" as usize) as i64);
    store<i32>(devInfo + 48, 1);
    store<i64>(devInfo + 56, wsiDevExts as i64);
  }

  let outDev: usize = allocZero(8);
  if ((callPtr(vkCreateDevice, chosen, devInfo, 0 as i64, outDev) as i32) != 0) {
    if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
    callPtr(vkDestroyInstance, instance, 0 as i64);
    if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
    printSkip("vkCreateDevice failed" as usize);
    return 0;
  }
  let device: i64 = load<i64>(outDev);

  let vkDestroyDevice: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyDevice" as usize);
  let vkGetDeviceQueue: i64 = callPtr(vkGetDeviceProcAddr, device, "vkGetDeviceQueue" as usize);
  let vkCreateBuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateBuffer" as usize);
  let vkDestroyBuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyBuffer" as usize);
  let vkGetBufferMemReq: i64 = callPtr(vkGetDeviceProcAddr, device, "vkGetBufferMemoryRequirements" as usize);
  let vkCreateImage: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateImage" as usize);
  let vkDestroyImage: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyImage" as usize);
  let vkGetImageMemReq: i64 = callPtr(vkGetDeviceProcAddr, device, "vkGetImageMemoryRequirements" as usize);
  let vkAllocateMemory: i64 = callPtr(vkGetDeviceProcAddr, device, "vkAllocateMemory" as usize);
  let vkFreeMemory: i64 = callPtr(vkGetDeviceProcAddr, device, "vkFreeMemory" as usize);
  let vkBindBufferMemory: i64 = callPtr(vkGetDeviceProcAddr, device, "vkBindBufferMemory" as usize);
  let vkBindImageMemory: i64 = callPtr(vkGetDeviceProcAddr, device, "vkBindImageMemory" as usize);
  let vkMapMemory: i64 = callPtr(vkGetDeviceProcAddr, device, "vkMapMemory" as usize);
  let vkUnmapMemory: i64 = callPtr(vkGetDeviceProcAddr, device, "vkUnmapMemory" as usize);
  let vkCreateImageView: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateImageView" as usize);
  let vkDestroyImageView: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyImageView" as usize);
  let vkCreateSampler: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateSampler" as usize);
  let vkDestroySampler: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroySampler" as usize);
  let vkCreateShaderModule: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateShaderModule" as usize);
  let vkDestroyShaderModule: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyShaderModule" as usize);
  let vkCreateRenderPass: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateRenderPass" as usize);
  let vkDestroyRenderPass: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyRenderPass" as usize);
  let vkCreateFramebuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateFramebuffer" as usize);
  let vkDestroyFramebuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyFramebuffer" as usize);
  let vkCreateDescriptorSetLayout: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateDescriptorSetLayout" as usize);
  let vkDestroyDescriptorSetLayout: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyDescriptorSetLayout" as usize);
  let vkCreatePipelineLayout: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreatePipelineLayout" as usize);
  let vkDestroyPipelineLayout: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyPipelineLayout" as usize);
  let vkCreateGraphicsPipelines: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateGraphicsPipelines" as usize);
  let vkDestroyPipeline: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyPipeline" as usize);
  let vkCreateDescriptorPool: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateDescriptorPool" as usize);
  let vkDestroyDescriptorPool: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyDescriptorPool" as usize);
  let vkAllocateDescriptorSets: i64 = callPtr(vkGetDeviceProcAddr, device, "vkAllocateDescriptorSets" as usize);
  let vkUpdateDescriptorSets: i64 = callPtr(vkGetDeviceProcAddr, device, "vkUpdateDescriptorSets" as usize);
  let vkCreateCommandPool: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateCommandPool" as usize);
  let vkDestroyCommandPool: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroyCommandPool" as usize);
  let vkAllocateCommandBuffers: i64 = callPtr(vkGetDeviceProcAddr, device, "vkAllocateCommandBuffers" as usize);
  let vkBeginCommandBuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkBeginCommandBuffer" as usize);
  let vkEndCommandBuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkEndCommandBuffer" as usize);
  let vkCmdBeginRenderPass: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdBeginRenderPass" as usize);
  let vkCmdEndRenderPass: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdEndRenderPass" as usize);
  let vkCmdBindPipeline: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdBindPipeline" as usize);
  let vkCmdBindDescriptorSets: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdBindDescriptorSets" as usize);
  let vkCmdBindVertexBuffers: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdBindVertexBuffers" as usize);
  let vkCmdBindIndexBuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdBindIndexBuffer" as usize);
  let vkCmdDraw: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdDraw" as usize);
  let vkCmdDrawIndexed: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdDrawIndexed" as usize);
  let vkCmdSetViewport: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdSetViewport" as usize);
  let vkCmdSetScissor: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdSetScissor" as usize);
  let vkCmdPipelineBarrier: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdPipelineBarrier" as usize);
  let vkCmdCopyBufferToImage: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdCopyBufferToImage" as usize);
  let vkCmdCopyImageToBuffer: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCmdCopyImageToBuffer" as usize);
  let vkQueueSubmit: i64 = callPtr(vkGetDeviceProcAddr, device, "vkQueueSubmit" as usize);
  let vkQueueWaitIdle: i64 = callPtr(vkGetDeviceProcAddr, device, "vkQueueWaitIdle" as usize);
  let vkDeviceWaitIdle: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDeviceWaitIdle" as usize);
  let vkCreateSemaphore: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateSemaphore" as usize);
  let vkDestroySemaphore: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroySemaphore" as usize);
  let vkCreateSwapchainKHR: i64 = callPtr(vkGetDeviceProcAddr, device, "vkCreateSwapchainKHR" as usize);
  let vkDestroySwapchainKHR: i64 = callPtr(vkGetDeviceProcAddr, device, "vkDestroySwapchainKHR" as usize);
  let vkGetSwapchainImagesKHR: i64 = callPtr(vkGetDeviceProcAddr, device, "vkGetSwapchainImagesKHR" as usize);
  let vkAcquireNextImageKHR: i64 = callPtr(vkGetDeviceProcAddr, device, "vkAcquireNextImageKHR" as usize);
  let vkQueuePresentKHR: i64 = callPtr(vkGetDeviceProcAddr, device, "vkQueuePresentKHR" as usize);

  let outQ: usize = allocZero(8);
  callPtr(vkGetDeviceQueue, device, chosenQF, 0, outQ);
  let queue: i64 = load<i64>(outQ);

  let memPropsPtr: usize = allocZero(520);
  callPtr(vkGetPhysicalDeviceMemoryProperties, chosen, memPropsPtr);

  // Swapchain (presentMode) or offscreen color image (R8G8B8A8_UNORM = 37)
  let colorFormat: i32 = 37;
  let colorImg: i64 = 0 as i64;
  let colorMem: i64 = 0 as i64;
  let colorView: i64 = 0 as i64;
  let swapchain: i64 = 0 as i64;
  let swapImgCount: i32 = 0;
  let swapImgs: usize = allocZero(16 * 8);
  let swapViews: usize = allocZero(16 * 8);
  let swapFbs: usize = allocZero(16 * 8);
  let imageAvailSem: i64 = 0 as i64;
  let renderFinSem: i64 = 0 as i64;
  let surfCaps: usize = allocZero(56);
  let chosenFmt: i32 = 44; // B8G8R8A8_UNORM
  let chosenCS: i32 = 0;
  let chosenPM: i32 = 2; // FIFO_KHR
  let minImgs: i32 = 2;
  let compAlpha: i32 = 0x01;

  if (presentMode) {
    if ((callPtr(vkGetPhysicalDeviceSurfaceCapabilitiesKHR, chosen, surface, surfCaps) as i32) != 0) {
      callPtr(vkDestroyDevice, device, 0 as i64);
      if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
      callPtr(vkDestroyInstance, instance, 0 as i64);
      if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
      printSkip("vkGetPhysicalDeviceSurfaceCapabilitiesKHR failed" as usize);
      return 0;
    }
    let curW: i32 = load<i32>(surfCaps + 8);
    let curH: i32 = load<i32>(surfCaps + 12);
    if (curW != -1 && curW > 0 && curH > 0) {
      width = curW;
      height = curH;
    } else {
      let minW: i32 = load<i32>(surfCaps + 16);
      let minH: i32 = load<i32>(surfCaps + 20);
      let maxW: i32 = load<i32>(surfCaps + 24);
      let maxH: i32 = load<i32>(surfCaps + 28);
      if (width < minW) width = minW;
      if (maxW > 0 && width > maxW) width = maxW;
      if (height < minH) height = minH;
      if (maxH > 0 && height > maxH) height = maxH;
    }

    let fmtCountPtr: usize = allocZero(4);
    callPtr(vkGetPhysicalDeviceSurfaceFormatsKHR, chosen, surface, fmtCountPtr, 0 as i64);
    let fmtCount: i32 = load<i32>(fmtCountPtr);
    if (fmtCount > 32) fmtCount = 32;
    store<i32>(fmtCountPtr, fmtCount);
    let fmts: usize = allocZero(32 * 8);
    if (fmtCount > 0) {
      callPtr(vkGetPhysicalDeviceSurfaceFormatsKHR, chosen, surface, fmtCountPtr, fmts);
    }
    if (fmtCount > 0) {
      chosenFmt = load<i32>(fmts + 0);
      chosenCS = load<i32>(fmts + 4);
      for (let i: i32 = 0; i < fmtCount; i += 1) {
        let f: i32 = load<i32>(fmts + ((i * 8) as usize));
        let cs: i32 = load<i32>(fmts + ((i * 8 + 4) as usize));
        if (f == 44 || f == 50 || f == 37) {
          chosenFmt = f;
          chosenCS = cs;
          if (f == 44 || f == 37) break;
        }
      }
    }
    colorFormat = chosenFmt;

    let pmCountPtr: usize = allocZero(4);
    callPtr(vkGetPhysicalDeviceSurfacePresentModesKHR, chosen, surface, pmCountPtr, 0 as i64);
    let pmCount: i32 = load<i32>(pmCountPtr);
    if (pmCount > 16) pmCount = 16;
    store<i32>(pmCountPtr, pmCount);
    let pms: usize = allocZero(16 * 4);
    if (pmCount > 0) {
      callPtr(vkGetPhysicalDeviceSurfacePresentModesKHR, chosen, surface, pmCountPtr, pms);
    }
    let hasFifo: bool = false;
    for (let i: i32 = 0; i < pmCount; i += 1) {
      if (load<i32>(pms + ((i * 4) as usize)) == 2) { hasFifo = true; break; }
    }
    if (!hasFifo && pmCount > 0) chosenPM = load<i32>(pms);

    minImgs = load<i32>(surfCaps + 0) + 1;
    let maxImgCap: i32 = load<i32>(surfCaps + 4);
    if (maxImgCap > 0 && minImgs > maxImgCap) minImgs = maxImgCap;
    if (minImgs > 16) minImgs = 16;

    let suppAlpha: i32 = load<i32>(surfCaps + 44);
    compAlpha = 0x01;
    if ((suppAlpha & 0x01) != 0) compAlpha = 0x01;
    else if ((suppAlpha & 0x02) != 0) compAlpha = 0x02;
    else if ((suppAlpha & 0x04) != 0) compAlpha = 0x04;
    else if ((suppAlpha & 0x08) != 0) compAlpha = 0x08;

    let curTrans: i32 = load<i32>(surfCaps + 40);
    let scInfo: usize = allocZero(104);
    store<i32>(scInfo + 0, 1000001000);
    store<i64>(scInfo + 24, surface);
    store<i32>(scInfo + 32, minImgs);
    store<i32>(scInfo + 36, chosenFmt);
    store<i32>(scInfo + 40, chosenCS);
    store<i32>(scInfo + 44, width);
    store<i32>(scInfo + 48, height);
    store<i32>(scInfo + 52, 1);
    store<i32>(scInfo + 56, 0x10); // COLOR_ATTACHMENT_BIT
    store<i32>(scInfo + 60, 0);
    store<i32>(scInfo + 80, curTrans != 0 ? curTrans : 0x01);
    store<i32>(scInfo + 84, compAlpha);
    store<i32>(scInfo + 88, chosenPM);
    store<i32>(scInfo + 92, 1);

    let outSc: usize = allocZero(8);
    if ((callPtr(vkCreateSwapchainKHR, device, scInfo, 0 as i64, outSc) as i32) != 0 || load<i64>(outSc) == (0 as i64)) {
      callPtr(vkDestroyDevice, device, 0 as i64);
      if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
      callPtr(vkDestroyInstance, instance, 0 as i64);
      if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
      printSkip("vkCreateSwapchainKHR failed" as usize);
      return 0;
    }
    swapchain = load<i64>(outSc);

    let scCntPtr: usize = allocZero(4);
    callPtr(vkGetSwapchainImagesKHR, device, swapchain, scCntPtr, 0 as i64);
    swapImgCount = load<i32>(scCntPtr);
    if (swapImgCount > 16) swapImgCount = 16;
    store<i32>(scCntPtr, swapImgCount);
    callPtr(vkGetSwapchainImagesKHR, device, swapchain, scCntPtr, swapImgs);

    for (let i: i32 = 0; i < swapImgCount; i += 1) {
      let sImg: i64 = load<i64>(swapImgs + ((i * 8) as usize));
      store<i64>(swapViews + ((i * 8) as usize), vkCreateImgView2D(device, vkCreateImageView, sImg, colorFormat, 1));
    }

    let semInfo: usize = allocZero(24);
    store<i32>(semInfo + 0, 9);
    let outSem: usize = allocZero(8);
    callPtr(vkCreateSemaphore, device, semInfo, 0 as i64, outSem);
    imageAvailSem = load<i64>(outSem);
    store<i64>(outSem, 0 as i64);
    callPtr(vkCreateSemaphore, device, semInfo, 0 as i64, outSem);
    renderFinSem = load<i64>(outSem);
  } else {
    colorImg = vkCreateTexImage2D(device, vkCreateImage, width, height, colorFormat, 0x10 | 0x01);
    colorMem = vkAllocBindImage(device, memPropsPtr, vkGetImageMemReq, vkAllocateMemory, vkBindImageMemory, colorImg, 1);
    colorView = vkCreateImgView2D(device, vkCreateImageView, colorImg, colorFormat, 1);
  }

  let depthImg: i64 = vkCreateTexImage2D(device, vkCreateImage, width, height, 126, 0x20);
  let depthMem: i64 = vkAllocBindImage(device, memPropsPtr, vkGetImageMemReq, vkAllocateMemory, vkBindImageMemory, depthImg, 1);
  let depthView: i64 = vkCreateImgView2D(device, vkCreateImageView, depthImg, 126, 2);

  // RenderPass
  let atts: usize = allocZero(72);
  store<i32>(atts + 4, colorFormat);
  store<i32>(atts + 8, 1);
  store<i32>(atts + 12, 1); // CLEAR
  store<i32>(atts + 16, 0); // STORE
  store<i32>(atts + 20, 2);
  store<i32>(atts + 24, 2);
  store<i32>(atts + 28, 0);
  store<i32>(atts + 32, presentMode ? 1000001002 : 2); // PRESENT_SRC_KHR : COLOR_ATTACHMENT_OPTIMAL

  store<i32>(atts + 40, 126);
  store<i32>(atts + 44, 1);
  store<i32>(atts + 48, 1); // CLEAR
  store<i32>(atts + 52, 1); // DONT_CARE
  store<i32>(atts + 56, 2);
  store<i32>(atts + 60, 2);
  store<i32>(atts + 64, 0);
  store<i32>(atts + 68, 3); // DEPTH_STENCIL_ATTACHMENT_OPTIMAL

  let colorRef: usize = allocZero(8);
  store<i32>(colorRef, 0); store<i32>(colorRef + 4, 2);
  let depthRef: usize = allocZero(8);
  store<i32>(depthRef, 1); store<i32>(depthRef + 4, 3);

  let subpass: usize = allocZero(72);
  store<i32>(subpass + 24, 1);
  store<i64>(subpass + 32, colorRef as i64);
  store<i64>(subpass + 48, depthRef as i64);

  let dep: usize = allocZero(28);
  store<i32>(dep, -1);
  store<i32>(dep + 4, 0);
  store<i32>(dep + 8, 0x0500);
  store<i32>(dep + 12, 0x0500);
  store<i32>(dep + 20, 0x0500);

  let rpInfo: usize = allocZero(64);
  store<i32>(rpInfo, 38);
  store<i32>(rpInfo + 20, 2);
  store<i64>(rpInfo + 24, atts as i64);
  store<i32>(rpInfo + 32, 1);
  store<i64>(rpInfo + 40, subpass as i64);
  store<i32>(rpInfo + 48, 1);
  store<i64>(rpInfo + 56, dep as i64);
  let outRp: usize = allocZero(8);
  callPtr(vkCreateRenderPass, device, rpInfo, 0 as i64, outRp);
  let renderPass: i64 = load<i64>(outRp);

  let framebuffer: i64 = 0 as i64;
  if (presentMode) {
    for (let i: i32 = 0; i < swapImgCount; i += 1) {
      let fbViews: usize = allocZero(16);
      store<i64>(fbViews, load<i64>(swapViews + ((i * 8) as usize)));
      store<i64>(fbViews + 8, depthView);
      let fbInfo: usize = allocZero(64);
      store<i32>(fbInfo, 37);
      store<i64>(fbInfo + 24, renderPass);
      store<i32>(fbInfo + 32, 2);
      store<i64>(fbInfo + 40, fbViews as i64);
      store<i32>(fbInfo + 48, width);
      store<i32>(fbInfo + 52, height);
      store<i32>(fbInfo + 56, 1);
      let outFb: usize = allocZero(8);
      callPtr(vkCreateFramebuffer, device, fbInfo, 0 as i64, outFb);
      store<i64>(swapFbs + ((i * 8) as usize), load<i64>(outFb));
    }
  } else {
    let fbViews: usize = allocZero(16);
    store<i64>(fbViews, colorView);
    store<i64>(fbViews + 8, depthView);
    let fbInfo: usize = allocZero(64);
    store<i32>(fbInfo, 37);
    store<i64>(fbInfo + 24, renderPass);
    store<i32>(fbInfo + 32, 2);
    store<i64>(fbInfo + 40, fbViews as i64);
    store<i32>(fbInfo + 48, width);
    store<i32>(fbInfo + 52, height);
    store<i32>(fbInfo + 56, 1);
    let outFb: usize = allocZero(8);
    callPtr(vkCreateFramebuffer, device, fbInfo, 0 as i64, outFb);
    framebuffer = load<i64>(outFb);
  }

  // Shader Modules
  let vsmInfo: usize = allocZero(40);
  store<i32>(vsmInfo, 16);
  store<i64>(vsmInfo + 24, vertSize as i64);
  store<i64>(vsmInfo + 32, vertBuf as i64);
  let outVsm: usize = allocZero(8);
  if ((callPtr(vkCreateShaderModule, device, vsmInfo, 0 as i64, outVsm) as i32) != 0) {
    printSkip("vkCreateShaderModule(vert) failed" as usize);
    return 0;
  }
  let vertMod: i64 = load<i64>(outVsm);

  let fsmInfo: usize = allocZero(40);
  store<i32>(fsmInfo, 16);
  store<i64>(fsmInfo + 24, fragSize as i64);
  store<i64>(fsmInfo + 32, fragBuf as i64);
  let outFsm: usize = allocZero(8);
  if ((callPtr(vkCreateShaderModule, device, fsmInfo, 0 as i64, outFsm) as i32) != 0) {
    printSkip("vkCreateShaderModule(frag) failed" as usize);
    return 0;
  }
  let fragMod: i64 = load<i64>(outFsm);

  // DescriptorSetLayout (binding 0 = UNIFORM_BUFFER_DYNAMIC(8), binding 1 = COMBINED_IMAGE_SAMPLER(1))
  let dslBinds: usize = allocZero(48);
  store<i32>(dslBinds + 0, 0);
  store<i32>(dslBinds + 4, 8);
  store<i32>(dslBinds + 8, 1);
  store<i32>(dslBinds + 12, 0x11); // VERTEX | FRAGMENT
  store<i32>(dslBinds + 24, 1);
  store<i32>(dslBinds + 28, 1);
  store<i32>(dslBinds + 32, 1);
  store<i32>(dslBinds + 36, 0x10); // FRAGMENT

  let dslInfo: usize = allocZero(32);
  store<i32>(dslInfo, 32);
  store<i32>(dslInfo + 20, 2);
  store<i64>(dslInfo + 24, dslBinds as i64);
  let outDsl: usize = allocZero(8);
  callPtr(vkCreateDescriptorSetLayout, device, dslInfo, 0 as i64, outDsl);
  let dsl: i64 = load<i64>(outDsl);

  let dslPtrBuf: usize = allocZero(8);
  store<i64>(dslPtrBuf, dsl);
  let plInfo: usize = allocZero(48);
  store<i32>(plInfo, 30);
  store<i32>(plInfo + 20, 1);
  store<i64>(plInfo + 24, dslPtrBuf as i64);
  let outPl: usize = allocZero(8);
  callPtr(vkCreatePipelineLayout, device, plInfo, 0 as i64, outPl);
  let pl: i64 = load<i64>(outPl);

  // Pipelines
  let stages: usize = allocZero(96);
  store<i32>(stages + 0, 18);
  store<i32>(stages + 20, 1);
  store<i64>(stages + 24, vertMod);
  store<i64>(stages + 32, ("main" as usize) as i64);
  store<i32>(stages + 48, 18);
  store<i32>(stages + 68, 0x10);
  store<i64>(stages + 72, fragMod);
  store<i64>(stages + 80, ("main" as usize) as i64);

  let vBind: usize = allocZero(12);
  store<i32>(vBind + 4, 48);

  let vAttrs: usize = allocZero(64);
  store<i32>(vAttrs + 0, 0); store<i32>(vAttrs + 8, 106); store<i32>(vAttrs + 12, 0);
  store<i32>(vAttrs + 16, 1); store<i32>(vAttrs + 24, 109); store<i32>(vAttrs + 28, 24);
  store<i32>(vAttrs + 32, 2); store<i32>(vAttrs + 40, 106); store<i32>(vAttrs + 44, 12);
  store<i32>(vAttrs + 48, 3); store<i32>(vAttrs + 56, 103); store<i32>(vAttrs + 60, 40);

  let viState: usize = allocZero(48);
  store<i32>(viState, 19);
  store<i32>(viState + 20, 1);
  store<i64>(viState + 24, vBind as i64);
  store<i32>(viState + 32, 4);
  store<i64>(viState + 40, vAttrs as i64);

  let vp: usize = allocZero(24);
  store<f32>(vp + 0, 0.0 as f32);
  store<f32>(vp + 4, height as f32);
  store<f32>(vp + 8, width as f32);
  store<f32>(vp + 12, -(height as f32));
  store<f32>(vp + 16, 0.0 as f32);
  store<f32>(vp + 20, 1.0 as f32);

  let scissor: usize = allocZero(16);
  store<i32>(scissor + 8, width);
  store<i32>(scissor + 12, height);

  let vpState: usize = allocZero(48);
  store<i32>(vpState, 22);
  store<i32>(vpState + 20, 1);
  store<i64>(vpState + 24, vp as i64);
  store<i32>(vpState + 32, 1);
  store<i64>(vpState + 40, scissor as i64);

  let msState: usize = allocZero(48);
  store<i32>(msState, 24);
  store<i32>(msState + 20, 1);

  let dynStates: usize = allocZero(8);
  store<i32>(dynStates + 0, 0); // VK_DYNAMIC_STATE_VIEWPORT
  store<i32>(dynStates + 4, 1); // VK_DYNAMIC_STATE_SCISSOR
  let dynState: usize = allocZero(32);
  store<i32>(dynState + 0, 27); // VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO
  store<i32>(dynState + 20, 2);
  store<i64>(dynState + 24, dynStates as i64);

  let numPipes: i32 = (hasCmdbuf && scene.pipelineCount > 0) ? scene.pipelineCount : 1;
  let defaultPipe: i64 = 0 as i64;
  let defaultRtPipe: i64 = 0 as i64;
  let pStride: i32 = sizeof(GfxPipe) as i32;

  let hasRtTex: bool = false;
  if (hasCmdbuf && scene.texCount > 0) {
    let tStrideCheck: i32 = sizeof(GfxTex) as i32;
    for (let i: i32 = 0; i < scene.texCount; i += 1) {
      let gtCheck: GfxTex = changetype<GfxTex>(scene.textures + ((i * tStrideCheck) as usize));
      if ((gtCheck.format & 64) != 0) {
        hasRtTex = true;
        break;
      }
    }
  }
  let rtPipeRp: i64 = (hasRtTex && colorFormat != 37) ? vkCreateOffscreenRtRenderPass(device, vkCreateRenderPass) : (0 as i64);

  for (let i: i32 = 0; i < numPipes; i += 1) {
    let topo: i32 = 0;
    let blend: i32 = 0;
    let cull: i32 = 0;
    let depthTest: i32 = 1;
    if (hasCmdbuf && scene.pipelineCount > 0) {
      let gp: GfxPipe = changetype<GfxPipe>(scene.pipelines + ((i * pStride) as usize));
      topo = gp.topology;
      blend = gp.blend;
      cull = gp.cull;
      depthTest = gp.depthTest;
    }

    let iaState: usize = allocZero(32);
    store<i32>(iaState, 20);
    store<i32>(iaState + 20, topo == 1 ? 1 : 3);

    let rsState: usize = allocZero(64);
    store<i32>(rsState, 23);
    store<i32>(rsState + 32, cull == 1 ? 2 : 0);
    store<f32>(rsState + 56, 1.0 as f32);

    let depthEn: i32 = (depthTest & 1) != 0 ? 1 : 0;
    let dsState: usize = allocZero(104);
    store<i32>(dsState, 25);
    store<i32>(dsState + 20, depthEn);
    store<i32>(dsState + 24, depthEn);
    store<i32>(dsState + 28, depthEn != 0 ? 3 : 7);

    let cbAtt: usize = allocZero(32);
    store<i32>(cbAtt + 0, blend != 0 ? 1 : 0);
    store<i32>(cbAtt + 4, 6);
    store<i32>(cbAtt + 8, 7);
    store<i32>(cbAtt + 12, 0);
    store<i32>(cbAtt + 16, 1);
    store<i32>(cbAtt + 20, 7);
    store<i32>(cbAtt + 24, 0);
    store<i32>(cbAtt + 28, 15);

    let cbState: usize = allocZero(56);
    store<i32>(cbState, 26);
    store<i32>(cbState + 28, 1);
    store<i64>(cbState + 32, cbAtt as i64);

    let gpInfo: usize = allocZero(144);
    store<i32>(gpInfo, 28);
    store<i32>(gpInfo + 20, 2);
    store<i64>(gpInfo + 24, stages as i64);
    store<i64>(gpInfo + 32, viState as i64);
    store<i64>(gpInfo + 40, iaState as i64);
    store<i64>(gpInfo + 56, vpState as i64);
    store<i64>(gpInfo + 64, rsState as i64);
    store<i64>(gpInfo + 72, msState as i64);
    store<i64>(gpInfo + 80, dsState as i64);
    store<i64>(gpInfo + 88, cbState as i64);
    store<i64>(gpInfo + 96, dynState as i64);
    store<i64>(gpInfo + 104, pl);
    store<i64>(gpInfo + 112, renderPass);

    let outPipe: usize = allocZero(8);
    if ((callPtr(vkCreateGraphicsPipelines, device, 0 as i64, 1, gpInfo, 0 as i64, outPipe) as i32) != 0) {
      printSkip("vkCreateGraphicsPipelines failed" as usize);
      return 0;
    }
    let pipe: i64 = load<i64>(outPipe);
    let rtPipe: i64 = pipe;
    if (rtPipeRp != (0 as i64)) {
      store<i64>(gpInfo + 112, rtPipeRp);
      let outRtPipe: usize = allocZero(8);
      if ((callPtr(vkCreateGraphicsPipelines, device, 0 as i64, 1, gpInfo, 0 as i64, outRtPipe) as i32) == 0) {
        rtPipe = load<i64>(outRtPipe);
      }
    }
    if (hasCmdbuf && scene.pipelineCount > 0) {
      let gpOut: GfxPipe = changetype<GfxPipe>(scene.pipelines + ((i * pStride) as usize));
      gpOut.vkPipe = pipe;
      gpOut.vkRtPipe = rtPipe;
    }
    if (i == 0) {
      defaultPipe = pipe;
      defaultRtPipe = rtPipe;
    }
  }
  if (rtPipeRp != (0 as i64)) callPtr(vkDestroyRenderPass, device, rtPipeRp, 0 as i64);

  // Dynamic UBO
  let maxUboSlice: i32 = 256;
  let totalUboBytes: i32 = 256;
  let cStride: i32 = sizeof(GfxCmd) as i32;
  if (hasCmdbuf) {
    for (let i: i32 = 0; i < scene.cmdCount; i += 1) {
      let gc: GfxCmd = changetype<GfxCmd>(scene.cmds + ((i * cStride) as usize));
      if (gc.op == 5) {
        let bl: i32 = gc.arg2 > 0 ? gc.arg2 : 4;
        let aligned: i32 = alignUp(bl, 256);
        if (aligned > maxUboSlice) maxUboSlice = aligned;
        totalUboBytes += aligned;
      }
    }
  }
  totalUboBytes += maxUboSlice;

  let hostFlags: i32 = 6; // HOST_VISIBLE | HOST_COHERENT
  let dynUboMemBox: usize = allocZero(8);
  let dynUboBuf: i64 = vkCreateBufWithMem(
    device, memPropsPtr, vkCreateBuffer, vkGetBufferMemReq, vkAllocateMemory, vkBindBufferMemory,
    totalUboBytes as i64, 0x10, hostFlags, dynUboMemBox
  );
  let dynUboMem: i64 = load<i64>(dynUboMemBox);

  let ppMapped: usize = allocZero(8);
  callPtr(vkMapMemory, device, dynUboMem, 0 as i64, totalUboBytes as i64, 0, ppMapped);
  let dynUboMapped: i64 = load<i64>(ppMapped);
  let ident: usize = allocZero(64);
  store<f32>(ident + 0, 1.0 as f32);
  store<f32>(ident + 20, 1.0 as f32);
  store<f32>(ident + 40, 1.0 as f32);
  store<f32>(ident + 60, 1.0 as f32);
  copyToHost64(dynUboMapped, ident, 64);

  // Upload GFX1 buffers or built-in triangle
  let builtinVbuf: i64 = 0 as i64;
  let builtinVmem: i64 = 0 as i64;
  let bStride: i32 = sizeof(GfxBuf) as i32;
  if (hasCmdbuf) {
    for (let i: i32 = 0; i < scene.bufferCount; i += 1) {
      let gb: GfxBuf = changetype<GfxBuf>(scene.buffers + ((i * bStride) as usize));
      let bl: i32 = gb.byteLen > 0 ? gb.byteLen : 16;
      let mBox: usize = allocZero(8);
      gb.vkBuf = vkCreateBufWithMem(
        device, memPropsPtr, vkCreateBuffer, vkGetBufferMemReq, vkAllocateMemory, vkBindBufferMemory,
        bl as i64, 0xF0, hostFlags, mBox
      );
      gb.vkMem = load<i64>(mBox);
      if (gb.byteLen > 0 && gb.cpuData != 0) {
        let pm: usize = allocZero(8);
        callPtr(vkMapMemory, device, gb.vkMem, 0 as i64, gb.byteLen as i64, 0, pm);
        copyToHost64(load<i64>(pm), gb.cpuData, gb.byteLen);
        callPtr(vkUnmapMemory, device, gb.vkMem);
      }
    }
  } else {
    let triVerts: usize = allocZero(3 * 48);
    // v0
    store<f32>(triVerts + 0, 0.0 as f32); store<f32>(triVerts + 4, -0.6 as f32); store<f32>(triVerts + 8, 0.0 as f32);
    store<f32>(triVerts + 20, 1.0 as f32);
    store<f32>(triVerts + 24, 1.0 as f32); store<f32>(triVerts + 28, 0.2 as f32); store<f32>(triVerts + 32, 0.2 as f32); store<f32>(triVerts + 36, 1.0 as f32);
    store<f32>(triVerts + 40, 0.5 as f32); store<f32>(triVerts + 44, 0.0 as f32);
    // v1
    store<f32>(triVerts + 48, 0.6 as f32); store<f32>(triVerts + 52, 0.6 as f32); store<f32>(triVerts + 56, 0.0 as f32);
    store<f32>(triVerts + 68, 1.0 as f32);
    store<f32>(triVerts + 72, 0.2 as f32); store<f32>(triVerts + 76, 1.0 as f32); store<f32>(triVerts + 80, 0.3 as f32); store<f32>(triVerts + 84, 1.0 as f32);
    store<f32>(triVerts + 88, 1.0 as f32); store<f32>(triVerts + 92, 1.0 as f32);
    // v2
    store<f32>(triVerts + 96, -0.6 as f32); store<f32>(triVerts + 100, 0.6 as f32); store<f32>(triVerts + 104, 0.0 as f32);
    store<f32>(triVerts + 116, 1.0 as f32);
    store<f32>(triVerts + 120, 0.2 as f32); store<f32>(triVerts + 124, 0.5 as f32); store<f32>(triVerts + 128, 1.0 as f32); store<f32>(triVerts + 132, 1.0 as f32);
    store<f32>(triVerts + 136, 0.0 as f32); store<f32>(triVerts + 140, 1.0 as f32);

    let bvMemBox: usize = allocZero(8);
    builtinVbuf = vkCreateBufWithMem(
      device, memPropsPtr, vkCreateBuffer, vkGetBufferMemReq, vkAllocateMemory, vkBindBufferMemory,
      (3 * 48) as i64, 0x80, hostFlags, bvMemBox
    );
    builtinVmem = load<i64>(bvMemBox);
    let pm: usize = allocZero(8);
    callPtr(vkMapMemory, device, builtinVmem, 0 as i64, (3 * 48) as i64, 0, pm);
    copyToHost64(load<i64>(pm), triVerts, 3 * 48);
    callPtr(vkUnmapMemory, device, builtinVmem);
  }

  // Staging buffer for RGBA8 readback
  let imgBytes: i64 = (width as i64) * (height as i64) * (4 as i64);
  let stgMemBox: usize = allocZero(8);
  let stagingBuf: i64 = vkCreateBufWithMem(
    device, memPropsPtr, vkCreateBuffer, vkGetBufferMemReq, vkAllocateMemory, vkBindBufferMemory,
    imgBytes, 0x02, hostFlags, stgMemBox
  );
  let stagingMem: i64 = load<i64>(stgMemBox);

  // Command Pool & 2 Command Buffers
  let cpInfo: usize = allocZero(24);
  store<i32>(cpInfo, 39);
  store<i32>(cpInfo + 16, 2);
  store<i32>(cpInfo + 20, chosenQF);
  let outCp: usize = allocZero(8);
  callPtr(vkCreateCommandPool, device, cpInfo, 0 as i64, outCp);
  let cmdPool: i64 = load<i64>(outCp);

  let cbAlloc: usize = allocZero(32);
  store<i32>(cbAlloc, 40);
  store<i64>(cbAlloc + 16, cmdPool);
  store<i32>(cbAlloc + 28, 2);
  let cmdPair: usize = allocZero(16);
  callPtr(vkAllocateCommandBuffers, device, cbAlloc, cmdPair);
  let cmd: i64 = load<i64>(cmdPair);
  let uploadCmd: i64 = load<i64>(cmdPair + 8);

  // Nearest Sampler
  let sampInfo: usize = allocZero(80);
  store<i32>(sampInfo, 31);
  store<i32>(sampInfo + 32, 2);
  store<i32>(sampInfo + 36, 2);
  store<i32>(sampInfo + 40, 2);
  store<f32>(sampInfo + 52, 1.0 as f32);
  store<i32>(sampInfo + 72, 3);
  let outSamp: usize = allocZero(8);
  callPtr(vkCreateSampler, device, sampInfo, 0 as i64, outSamp);
  let sampler: i64 = load<i64>(outSamp);

  // Linear Sampler (VK_FILTER_LINEAR = 1)
  let linSampInfo: usize = allocZero(80);
  store<i32>(linSampInfo, 31);
  store<i32>(linSampInfo + 20, 1); // magFilter = VK_FILTER_LINEAR
  store<i32>(linSampInfo + 24, 1); // minFilter = VK_FILTER_LINEAR
  store<i32>(linSampInfo + 28, 1); // mipmapMode = VK_SAMPLER_MIPMAP_MODE_LINEAR
  store<i32>(linSampInfo + 32, 2);
  store<i32>(linSampInfo + 36, 2);
  store<i32>(linSampInfo + 40, 2);
  store<f32>(linSampInfo + 52, 4.0 as f32);
  store<f32>(linSampInfo + 68, 4.0 as f32); // maxLod = 4.0
  store<i32>(linSampInfo + 72, 3);
  let outLinSamp: usize = allocZero(8);
  callPtr(vkCreateSampler, device, linSampInfo, 0 as i64, outLinSamp);
  let linearSampler: i64 = load<i64>(outLinSamp);

  // Upload default 1x1 white texture + TEX1 textures
  let uploadBegin: usize = allocZero(32);
  store<i32>(uploadBegin, 42);
  store<i32>(uploadBegin + 16, 1);
  callPtr(vkBeginCommandBuffer, uploadCmd, uploadBegin);

  let defaultTexImg: i64 = vkCreateTexImage2D(device, vkCreateImage, 1, 1, 37, 0x06);
  let defaultTexMem: i64 = vkAllocBindImage(device, memPropsPtr, vkGetImageMemReq, vkAllocateMemory, vkBindImageMemory, defaultTexImg, 1);
  let defaultTexView: i64 = vkCreateImgView2D(device, vkCreateImageView, defaultTexImg, 37, 1);
  let defStgMemBox: usize = allocZero(8);
  let defaultTexStgBuf: i64 = vkCreateBufWithMem(
    device, memPropsPtr, vkCreateBuffer, vkGetBufferMemReq, vkAllocateMemory, vkBindBufferMemory,
    4 as i64, 0x01, hostFlags, defStgMemBox
  );
  let defaultTexStgMem: i64 = load<i64>(defStgMemBox);
  {
    let pm: usize = allocZero(8);
    callPtr(vkMapMemory, device, defaultTexStgMem, 0 as i64, 4 as i64, 0, pm);
    store<i32>((load<i64>(pm)) as usize, -1);
    callPtr(vkUnmapMemory, device, defaultTexStgMem);
  }
  vkEmitImageBarrier(uploadCmd, vkCmdPipelineBarrier, defaultTexImg, 0x0001, 0x1000, 0, 0x1000, 0, 7);
  {
    let cp: usize = allocZero(56);
    store<i32>(cp + 16, 1); store<i32>(cp + 28, 1);
    store<i32>(cp + 44, 1); store<i32>(cp + 48, 1); store<i32>(cp + 52, 1);
    callPtr(vkCmdCopyBufferToImage, uploadCmd, defaultTexStgBuf, defaultTexImg, 7, 1, cp);
  }
  vkEmitImageBarrier(uploadCmd, vkCmdPipelineBarrier, defaultTexImg, 0x1000, 0x0080, 0x1000, 0x0020, 7, 5);

  let tStride: i32 = sizeof(GfxTex) as i32;
  if (hasCmdbuf && scene.texCount > 0) {
    let twPtr: usize = allocZero(4);
    let thPtr: usize = allocZero(4);
    for (let i: i32 = 0; i < scene.texCount; i += 1) {
      let gtPtr: usize = scene.textures + ((i * tStride) as usize);
      let gt: GfxTex = changetype<GfxTex>(gtPtr);
      let isRt: bool = (gt.format & 64) != 0;
      let tw: i32 = gt.width > 0 ? gt.width : 1;
      let th: i32 = gt.height > 0 ? gt.height : 1;
      let hasMips: bool = !isRt && (gt.format & 128) != 0 && tw >= 2 && th >= 2;
      let mipLevels: i32 = hasMips ? 2 : 1;
      let imgUsage: i32 = isRt ? (4 | 2 | 16) : (4 | 2);

      gt.vkImg = vkCreateTexImage2DMips(device, vkCreateImage, tw, th, 37, imgUsage, mipLevels);
      gt.vkMem = vkAllocBindImage(device, memPropsPtr, vkGetImageMemReq, vkAllocateMemory, vkBindImageMemory, gt.vkImg, 1);
      gt.vkView = vkCreateImgView2DMips(device, vkCreateImageView, gt.vkImg, 37, 1, mipLevels);

      if (isRt && gt.byteLen == 0) {
        vkEmitImageBarrierLevels(uploadCmd, vkCmdPipelineBarrier, gt.vkImg, 0x0001, 0x0080, 0, 0x0020, 0, 5, mipLevels);
      } else {
        let rgba: usize = convertTexToRgba8(gtPtr, twPtr, thPtr);
        tw = load<i32>(twPtr);
        th = load<i32>(thPtr);
        let mip0Bytes: i32 = tw * th * 4;
        let totalBytes: i32 = mip0Bytes;
        let mip1: usize = 0;
        let mip1W: i32 = 0;
        let mip1H: i32 = 0;
        if (hasMips) {
          mip1W = tw >> 1;
          mip1H = th >> 1;
          let mip1Bytes: i32 = mip1W * mip1H * 4;
          mip1 = allocZero(mip1Bytes);
          for (let my: i32 = 0; my < mip1H; my += 1) {
            for (let mx: i32 = 0; mx < mip1W; mx += 1) {
              let sx: i32 = mx * 2;
              let sy: i32 = my * 2;
              let p00: usize = rgba + (((sy * tw + sx) * 4) as usize);
              let p10: usize = rgba + (((sy * tw + sx + 1) * 4) as usize);
              let p01: usize = rgba + ((((sy + 1) * tw + sx) * 4) as usize);
              let p11: usize = rgba + ((((sy + 1) * tw + sx + 1) * 4) as usize);
              let dst: usize = mip1 + (((my * mip1W + mx) * 4) as usize);
              for (let ch: i32 = 0; ch < 4; ch += 1) {
                let cOff: usize = ch as usize;
                let sum: i32 = (load<u8>(p00 + cOff) as i32) +
                               (load<u8>(p10 + cOff) as i32) +
                               (load<u8>(p01 + cOff) as i32) +
                               (load<u8>(p11 + cOff) as i32);
                store<u8>(dst + cOff, ((sum + 2) >> 2) as u8);
              }
            }
          }
          totalBytes = mip0Bytes + mip1Bytes;
        }

        let stgMBox: usize = allocZero(8);
        gt.stgBuf = vkCreateBufWithMem(
          device, memPropsPtr, vkCreateBuffer, vkGetBufferMemReq, vkAllocateMemory, vkBindBufferMemory,
          totalBytes as i64, 0x01, hostFlags, stgMBox
        );
        gt.stgMem = load<i64>(stgMBox);
        let pm: usize = allocZero(8);
        callPtr(vkMapMemory, device, gt.stgMem, 0 as i64, totalBytes as i64, 0, pm);
        let mapped: i64 = load<i64>(pm);
        copyToHost64(mapped, rgba, mip0Bytes);
        if (hasMips && mip1 != 0) {
          copyToHost64(mapped + (mip0Bytes as i64), mip1, mip1W * mip1H * 4);
        }
        callPtr(vkUnmapMemory, device, gt.stgMem);

        vkEmitImageBarrierLevels(uploadCmd, vkCmdPipelineBarrier, gt.vkImg, 0x0001, 0x1000, 0, 0x1000, 0, 7, mipLevels);
        let regionCount: i32 = hasMips ? 2 : 1;
        let cp: usize = allocZero(56 * regionCount);
        store<i32>(cp + 16, 1); store<i32>(cp + 28, 1);
        store<i32>(cp + 44, tw); store<i32>(cp + 48, th); store<i32>(cp + 52, 1);
        if (hasMips) {
          store<i64>(cp + 56 + 0, mip0Bytes as i64);
          store<i32>(cp + 56 + 16, 1); store<i32>(cp + 56 + 20, 1); store<i32>(cp + 56 + 28, 1);
          store<i32>(cp + 56 + 44, mip1W); store<i32>(cp + 56 + 48, mip1H); store<i32>(cp + 56 + 52, 1);
        }
        callPtr(vkCmdCopyBufferToImage, uploadCmd, gt.stgBuf, gt.vkImg, 7, regionCount, cp);
        vkEmitImageBarrierLevels(uploadCmd, vkCmdPipelineBarrier, gt.vkImg, 0x1000, 0x0080, 0x1000, 0x0020, 7, 5, mipLevels);
      }

      if (isRt) {
        gt.rtRenderPass = vkCreateOffscreenRtRenderPass(device, vkCreateRenderPass);
        gt.rtDepthImg = vkCreateTexImage2D(device, vkCreateImage, tw, th, 126, 0x20);
        gt.rtDepthMem = vkAllocBindImage(device, memPropsPtr, vkGetImageMemReq, vkAllocateMemory, vkBindImageMemory, gt.rtDepthImg, 1);
        gt.rtDepthView = vkCreateImgView2D(device, vkCreateImageView, gt.rtDepthImg, 126, 2);

        let rtFbViews: usize = allocZero(16);
        store<i64>(rtFbViews, gt.vkView);
        store<i64>(rtFbViews + 8, gt.rtDepthView);
        let rtFbInfo: usize = allocZero(64);
        store<i32>(rtFbInfo, 37);
        store<i64>(rtFbInfo + 24, gt.rtRenderPass);
        store<i32>(rtFbInfo + 32, 2);
        store<i64>(rtFbInfo + 40, rtFbViews as i64);
        store<i32>(rtFbInfo + 48, tw);
        store<i32>(rtFbInfo + 52, th);
        store<i32>(rtFbInfo + 56, 1);
        let outRtFb: usize = allocZero(8);
        callPtr(vkCreateFramebuffer, device, rtFbInfo, 0 as i64, outRtFb);
        gt.rtFb = load<i64>(outRtFb);
      }
    }
  }

  callPtr(vkEndCommandBuffer, uploadCmd);
  {
    let ucmdPtr: usize = allocZero(8);
    store<i64>(ucmdPtr, uploadCmd);
    let usub: usize = allocZero(72);
    store<i32>(usub, 4);
    store<i32>(usub + 40, 1);
    store<i64>(usub + 48, ucmdPtr as i64);
    callPtr(vkQueueSubmit, queue, 1, usub, 0 as i64);
    callPtr(vkQueueWaitIdle, queue);
  }

  callPtr(vkFreeMemory, device, defaultTexStgMem, 0 as i64);
  callPtr(vkDestroyBuffer, device, defaultTexStgBuf, 0 as i64);
  if (hasCmdbuf && scene.texCount > 0) {
    for (let i: i32 = 0; i < scene.texCount; i += 1) {
      let gt: GfxTex = changetype<GfxTex>(scene.textures + ((i * tStride) as usize));
      if (gt.stgMem != (0 as i64)) callPtr(vkFreeMemory, device, gt.stgMem, 0 as i64);
      if (gt.stgBuf != (0 as i64)) callPtr(vkDestroyBuffer, device, gt.stgBuf, 0 as i64);
    }
  }

  // DescriptorPool & Sets
  let totalTexSets: i32 = 1 + (hasCmdbuf ? scene.texCount : 0);
  let dpSizes: usize = allocZero(16);
  store<i32>(dpSizes + 0, 8); store<i32>(dpSizes + 4, totalTexSets);
  store<i32>(dpSizes + 8, 1); store<i32>(dpSizes + 12, totalTexSets);
  let dpInfo: usize = allocZero(40);
  store<i32>(dpInfo, 33);
  store<i32>(dpInfo + 20, totalTexSets);
  store<i32>(dpInfo + 24, 2);
  store<i64>(dpInfo + 32, dpSizes as i64);
  let outDp: usize = allocZero(8);
  callPtr(vkCreateDescriptorPool, device, dpInfo, 0 as i64, outDp);
  let dpool: i64 = load<i64>(outDp);

  let allocLayouts: usize = allocZero(totalTexSets * 8);
  let allocSets: usize = allocZero(totalTexSets * 8);
  for (let i: i32 = 0; i < totalTexSets; i += 1) {
    store<i64>(allocLayouts + ((i * 8) as usize), dsl);
  }
  let dsAlloc: usize = allocZero(40);
  store<i32>(dsAlloc, 34);
  store<i64>(dsAlloc + 16, dpool);
  store<i32>(dsAlloc + 24, totalTexSets);
  store<i64>(dsAlloc + 32, allocLayouts as i64);
  callPtr(vkAllocateDescriptorSets, device, dsAlloc, allocSets);
  let defaultDset: i64 = load<i64>(allocSets);

  let dbInfo: usize = allocZero(24);
  store<i64>(dbInfo + 0, dynUboBuf);
  store<i64>(dbInfo + 8, 0 as i64);
  store<i64>(dbInfo + 16, maxUboSlice as i64);

  {
    let diInfo: usize = allocZero(24);
    store<i64>(diInfo + 0, sampler);
    store<i64>(diInfo + 8, defaultTexView);
    store<i32>(diInfo + 16, 5);
    let writes: usize = allocZero(128);
    store<i32>(writes + 0, 35); store<i64>(writes + 16, defaultDset); store<i32>(writes + 24, 0);
    store<i32>(writes + 32, 1); store<i32>(writes + 36, 8); store<i64>(writes + 48, dbInfo as i64);
    store<i32>(writes + 64, 35); store<i64>(writes + 80, defaultDset); store<i32>(writes + 88, 1);
    store<i32>(writes + 96, 1); store<i32>(writes + 100, 1); store<i64>(writes + 104, diInfo as i64);
    callPtr(vkUpdateDescriptorSets, device, 2, writes, 0, 0 as i64);
  }
  if (hasCmdbuf && scene.texCount > 0) {
    for (let i: i32 = 0; i < scene.texCount; i += 1) {
      let gt: GfxTex = changetype<GfxTex>(scene.textures + ((i * tStride) as usize));
      gt.vkDset = load<i64>(allocSets + (((1 + i) * 8) as usize));
      let tv: i64 = gt.vkView != (0 as i64) ? gt.vkView : defaultTexView;
      let texSampler: i64 = ((gt.format & 32) != 0 && linearSampler != (0 as i64)) ? linearSampler : sampler;
      let diInfo: usize = allocZero(24);
      store<i64>(diInfo + 0, texSampler);
      store<i64>(diInfo + 8, tv);
      store<i32>(diInfo + 16, 5);
      let writes: usize = allocZero(128);
      store<i32>(writes + 0, 35); store<i64>(writes + 16, gt.vkDset); store<i32>(writes + 24, 0);
      store<i32>(writes + 32, 1); store<i32>(writes + 36, 8); store<i64>(writes + 48, dbInfo as i64);
      store<i32>(writes + 64, 35); store<i64>(writes + 80, gt.vkDset); store<i32>(writes + 88, 1);
      store<i32>(writes + 96, 1); store<i32>(writes + 100, 1); store<i64>(writes + 104, diInfo as i64);
      callPtr(vkUpdateDescriptorSets, device, 2, writes, 0, 0 as i64);
    }
  }

  // Prepare shared scene recorder context
  let recCtxPtr: usize = allocZero(sizeof(RecordCtx) as i32);
  let recCtx: RecordCtx = changetype<RecordCtx>(recCtxPtr);
  recCtx.cmd = cmd;
  recCtx.renderPass = renderPass;
  recCtx.width = width;
  recCtx.height = height;
  recCtx.hasCmdbuf = hasCmdbuf;
  recCtx.scenePtr = scenePtr;
  recCtx.pl = pl;
  recCtx.defaultDset = defaultDset;
  recCtx.defaultPipe = defaultPipe;
  recCtx.defaultRtPipe = defaultRtPipe;
  recCtx.builtinVbuf = builtinVbuf;
  recCtx.dynUboMapped = dynUboMapped;
  recCtx.totalUboBytes = totalUboBytes;
  recCtx.vkBeginCommandBuffer = vkBeginCommandBuffer;
  recCtx.vkCmdBeginRenderPass = vkCmdBeginRenderPass;
  recCtx.vkCmdEndRenderPass = vkCmdEndRenderPass;
  recCtx.vkCmdBindPipeline = vkCmdBindPipeline;
  recCtx.vkCmdBindDescriptorSets = vkCmdBindDescriptorSets;
  recCtx.vkCmdBindVertexBuffers = vkCmdBindVertexBuffers;
  recCtx.vkCmdBindIndexBuffer = vkCmdBindIndexBuffer;
  recCtx.vkCmdDraw = vkCmdDraw;
  recCtx.vkCmdDrawIndexed = vkCmdDrawIndexed;
  recCtx.vkCmdSetViewport = vkCmdSetViewport;
  recCtx.vkCmdSetScissor = vkCmdSetScissor;
  recCtx.beginInfo = allocZero(32);
  recCtx.rpBegin = allocZero(64);
  recCtx.cvs = allocZero(32);
  recCtx.dsPtrBox = allocZero(8);
  recCtx.dynOffBox = allocZero(4);
  recCtx.vbufBox = allocZero(8);
  recCtx.voffBox = allocZero(8);
  recCtx.vp = vp;
  recCtx.scissor = scissor;

  if (presentMode) {
    let renderedFrames: i32 = 0;
    let imgIdxPtr: usize = allocZero(4);
    let waitStagePtr: usize = allocZero(4);
    store<i32>(waitStagePtr, 0x00000400); // COLOR_ATTACHMENT_OUTPUT_BIT
    let imageAvailPtr: usize = allocZero(8);
    store<i64>(imageAvailPtr, imageAvailSem);
    let renderFinPtr: usize = allocZero(8);
    store<i64>(renderFinPtr, renderFinSem);
    let cmdPtrBox: usize = allocZero(8);
    store<i64>(cmdPtrBox, cmd);
    let swapPtr: usize = allocZero(8);
    store<i64>(swapPtr, swapchain);

    let sub: usize = allocZero(72);
    store<i32>(sub + 0, 4);
    store<i32>(sub + 16, 1);
    store<i64>(sub + 24, imageAvailPtr as i64);
    store<i64>(sub + 32, waitStagePtr as i64);
    store<i32>(sub + 40, 1);
    store<i64>(sub + 48, cmdPtrBox as i64);
    store<i32>(sub + 56, 1);
    store<i64>(sub + 64, renderFinPtr as i64);

    let pInfo: usize = allocZero(64);
    store<i32>(pInfo + 0, 1000001001); // VK_STRUCTURE_TYPE_PRESENT_INFO_KHR
    store<i32>(pInfo + 16, 1);
    store<i64>(pInfo + 24, renderFinPtr as i64);
    store<i32>(pInfo + 32, 1);
    store<i64>(pInfo + 40, swapPtr as i64);
    store<i64>(pInfo + 48, imgIdxPtr as i64);

    let ssPtr: usize = allocZero(sizeof(SwapState) as i32);
    let ss: SwapState = changetype<SwapState>(ssPtr);
    ss.device = device;
    ss.chosen = chosen;
    ss.surface = surface;
    ss.renderPass = renderPass;
    ss.memPropsPtr = memPropsPtr;
    ss.surfCaps = surfCaps;
    ss.chosenFmt = chosenFmt;
    ss.chosenCS = chosenCS;
    ss.chosenPM = chosenPM;
    ss.minImgs = minImgs;
    ss.compAlpha = compAlpha;
    ss.width = width;
    ss.height = height;
    ss.swapchain = swapchain;
    ss.swapImgCount = swapImgCount;
    ss.swapImgs = swapImgs;
    ss.swapViews = swapViews;
    ss.swapFbs = swapFbs;
    ss.depthImg = depthImg;
    ss.depthMem = depthMem;
    ss.depthView = depthView;
    ss.imageAvailSem = imageAvailSem;
    ss.renderFinSem = renderFinSem;
    ss.vkDeviceWaitIdle = vkDeviceWaitIdle;
    ss.vkGetPhysicalDeviceSurfaceCapabilitiesKHR = vkGetPhysicalDeviceSurfaceCapabilitiesKHR;
    ss.vkCreateSwapchainKHR = vkCreateSwapchainKHR;
    ss.vkDestroySwapchainKHR = vkDestroySwapchainKHR;
    ss.vkGetSwapchainImagesKHR = vkGetSwapchainImagesKHR;
    ss.vkCreateImageView = vkCreateImageView;
    ss.vkDestroyImageView = vkDestroyImageView;
    ss.vkCreateImage = vkCreateImage;
    ss.vkDestroyImage = vkDestroyImage;
    ss.vkGetImageMemReq = vkGetImageMemReq;
    ss.vkAllocateMemory = vkAllocateMemory;
    ss.vkFreeMemory = vkFreeMemory;
    ss.vkBindImageMemory = vkBindImageMemory;
    ss.vkCreateFramebuffer = vkCreateFramebuffer;
    ss.vkDestroyFramebuffer = vkDestroyFramebuffer;
    ss.vkCreateSemaphore = vkCreateSemaphore;
    ss.vkDestroySemaphore = vkDestroySemaphore;

    for (let f: i32 = 0; f < frames; f += 1) {
      let shouldClose: bool = false;
      let needResize: bool = false;
      if (windowMode && xcbConn != (0 as i64) && xcb_poll_for_event != (0 as i64)) {
        let ev: i64 = callPtr(xcb_poll_for_event, xcbConn);
        while (ev != (0 as i64)) {
          let rtype: i32 = (load<u8>(ev as usize) as i32) & 0x7f;
          if (rtype == 2) { // XCB_KEY_PRESS
            let keycode: i32 = load<u8>((ev + (1 as i64)) as usize) as i32;
            if (keycode == 9) { // Escape
              shouldClose = true;
            }
          } else if (rtype == 22) { // XCB_CONFIGURE_NOTIFY
            let newW: i32 = load<u16>((ev + (20 as i64)) as usize) as i32;
            let newH: i32 = load<u16>((ev + (22 as i64)) as usize) as i32;
            if (newW > 0 && newH > 0 && (newW != width || newH != height)) {
              width = newW;
              height = newH;
              needResize = true;
            }
          } else if (rtype == 33) { // XCB_CLIENT_MESSAGE
            let d0: i32 = load<i32>((ev + (12 as i64)) as usize);
            if (wmDeleteAtom == 0 || d0 == wmDeleteAtom) {
              shouldClose = true;
            }
          }
          if (freeFn != (0 as i64)) callPtr(freeFn, ev);
          ev = callPtr(xcb_poll_for_event, xcbConn);
        }
      }
      if (shouldClose) break;

      if (needResize) {
        ss.width = width;
        ss.height = height;
        let okResize: bool = recreateSwapchain(ssPtr);
        width = ss.width;
        height = ss.height;
        recCtx.width = width;
        recCtx.height = height;
        swapchain = ss.swapchain;
        swapImgCount = ss.swapImgCount;
        depthImg = ss.depthImg;
        depthMem = ss.depthMem;
        depthView = ss.depthView;
        imageAvailSem = ss.imageAvailSem;
        renderFinSem = ss.renderFinSem;
        store<i64>(swapPtr, swapchain);
        store<i64>(imageAvailPtr, imageAvailSem);
        store<i64>(renderFinPtr, renderFinSem);
        if (!okResize) break;
        needResize = false;
      }

      store<i32>(imgIdxPtr, 0);
      let acqRc: i32 = callPtr(vkAcquireNextImageKHR, device, swapchain, (-1 as i64), imageAvailSem, 0 as i64, imgIdxPtr) as i32;
      if (acqRc == -1000001004) { // VK_ERROR_OUT_OF_DATE_KHR
        ss.width = width;
        ss.height = height;
        let okResize: bool = recreateSwapchain(ssPtr);
        width = ss.width;
        height = ss.height;
        recCtx.width = width;
        recCtx.height = height;
        swapchain = ss.swapchain;
        swapImgCount = ss.swapImgCount;
        depthImg = ss.depthImg;
        depthMem = ss.depthMem;
        depthView = ss.depthView;
        imageAvailSem = ss.imageAvailSem;
        renderFinSem = ss.renderFinSem;
        store<i64>(swapPtr, swapchain);
        store<i64>(imageAvailPtr, imageAvailSem);
        store<i64>(renderFinPtr, renderFinSem);
        if (!okResize) break;
        store<i32>(imgIdxPtr, 0);
        acqRc = callPtr(vkAcquireNextImageKHR, device, swapchain, (-1 as i64), imageAvailSem, 0 as i64, imgIdxPtr) as i32;
      }
      let imgIdx: i32 = load<i32>(imgIdxPtr);
      if ((acqRc < 0 && acqRc != -1000001003) || imgIdx < 0 || imgIdx >= swapImgCount) break;

      recordSceneToFb(recCtxPtr, load<i64>(swapFbs + ((imgIdx * 8) as usize)));
      callPtr(vkEndCommandBuffer, cmd);

      callPtr(vkQueueSubmit, queue, 1, sub, 0 as i64);
      let presRc: i32 = callPtr(vkQueuePresentKHR, queue, pInfo) as i32;
      callPtr(vkQueueWaitIdle, queue);
      renderedFrames += 1;

      if (acqRc == -1000001003 || acqRc == 1000001003 ||
          presRc == -1000001004 || presRc == -1000001003 || presRc == 1000001003) {
        ss.width = width;
        ss.height = height;
        let okResize: bool = recreateSwapchain(ssPtr);
        width = ss.width;
        height = ss.height;
        recCtx.width = width;
        recCtx.height = height;
        swapchain = ss.swapchain;
        swapImgCount = ss.swapImgCount;
        depthImg = ss.depthImg;
        depthMem = ss.depthMem;
        depthView = ss.depthView;
        imageAvailSem = ss.imageAvailSem;
        renderFinSem = ss.renderFinSem;
        store<i64>(swapPtr, swapchain);
        store<i64>(imageAvailPtr, imageAvailSem);
        store<i64>(renderFinPtr, renderFinSem);
        if (!okResize) break;
      }
    }

    callPtr(vkUnmapMemory, device, dynUboMem);

    let js: usize = strOutNew(512);
    outStr(js, "{\"device\":\"" as usize);
    outStr(js, chosenProps + 20);
    if (windowMode) {
      outStr(js, "\",\"mode\":\"window\",\"width\":" as usize);
    } else {
      outStr(js, "\",\"mode\":\"display\",\"width\":" as usize);
    }
    outU32(js, width);
    outStr(js, ",\"height\":" as usize);
    outU32(js, height);
    outStr(js, ",\"frames\":" as usize);
    outU32(js, renderedFrames);
    outStr(js, "}\n" as usize);
    let jso: StrOut = changetype<StrOut>(js);
    host_print(jso.buf, jso.len);
  } else {
    recordSceneToFb(recCtxPtr, framebuffer);
    callPtr(vkUnmapMemory, device, dynUboMem);

    vkEmitImageBarrier(cmd, vkCmdPipelineBarrier, colorImg, 0x0400, 0x1000, 0x0100, 0x0800, 2, 6);
    {
      let region: usize = allocZero(56);
      store<i32>(region + 16, 1); store<i32>(region + 28, 1);
      store<i32>(region + 44, width); store<i32>(region + 48, height); store<i32>(region + 52, 1);
      callPtr(vkCmdCopyImageToBuffer, cmd, colorImg, 6, stagingBuf, 1, region);
    }
    callPtr(vkEndCommandBuffer, cmd);

    {
      let cmdPtrBox: usize = allocZero(8);
      store<i64>(cmdPtrBox, cmd);
      let sub: usize = allocZero(72);
      store<i32>(sub, 4);
      store<i32>(sub + 40, 1);
      store<i64>(sub + 48, cmdPtrBox as i64);
      callPtr(vkQueueSubmit, queue, 1, sub, 0 as i64);
      callPtr(vkQueueWaitIdle, queue);
    }

    let ppPix: usize = allocZero(8);
    callPtr(vkMapMemory, device, stagingMem, 0 as i64, imgBytes, 0, ppPix);
    let pix64: i64 = load<i64>(ppPix);

    let nonBlack: i32 = 0;
    let mask32: i64 = ((1 as i64) << 32) - (1 as i64);
    let checksum64: i64 = 2166136261 as i64;
    let totalPx: i32 = width * height;
    for (let i: i32 = 0; i < totalPx; i += 1) {
      let pOff: i64 = (i * 4) as i64;
      let r: i32 = load<u8>((pix64 + pOff) as usize) as i32;
      let g: i32 = load<u8>((pix64 + pOff + (1 as i64)) as usize) as i32;
      let b: i32 = load<u8>((pix64 + pOff + (2 as i64)) as usize) as i32;
      let a: i32 = load<u8>((pix64 + pOff + (3 as i64)) as usize) as i32;
      if (r != 0 || g != 0 || b != 0) nonBlack += 1;
      checksum64 = ((checksum64 ^ (r as i64)) * (16777619 as i64)) & mask32;
      checksum64 = ((checksum64 ^ (g as i64)) * (16777619 as i64)) & mask32;
      checksum64 = ((checksum64 ^ (b as i64)) * (16777619 as i64)) & mask32;
      checksum64 = ((checksum64 ^ (a as i64)) * (16777619 as i64)) & mask32;
    }
    let checksum: i32 = checksum64 as i32;

    let cOff: i64 = (((height / 2) * width + (width / 2)) * 4) as i64;
    let cr: i32 = load<u8>((pix64 + cOff) as usize) as i32;
    let cg: i32 = load<u8>((pix64 + cOff + (1 as i64)) as usize) as i32;
    let cb: i32 = load<u8>((pix64 + cOff + (2 as i64)) as usize) as i32;
    let ca: i32 = load<u8>((pix64 + cOff + (3 as i64)) as usize) as i32;

    if (outPpmPath != 0) {
      let hdr: usize = strOutNew(64);
      outStr(hdr, "P6\n" as usize);
      outU32(hdr, width);
      outByte(hdr, 32);
      outU32(hdr, height);
      outStr(hdr, "\n255\n" as usize);
      let ho: StrOut = changetype<StrOut>(hdr);
      let ppmBuf: usize = alloc(ho.len + totalPx * 3);
      copyMem(ppmBuf, ho.buf, ho.len);
      let dstOff: i32 = ho.len;
      for (let i: i32 = 0; i < totalPx; i += 1) {
        let sOff: i64 = (i * 4) as i64;
        store<u8>(ppmBuf + (dstOff as usize), load<u8>((pix64 + sOff) as usize));
        store<u8>(ppmBuf + ((dstOff + 1) as usize), load<u8>((pix64 + sOff + (1 as i64)) as usize));
        store<u8>(ppmBuf + ((dstOff + 2) as usize), load<u8>((pix64 + sOff + (2 as i64)) as usize));
        dstOff += 3;
      }
      host_write_file(outPpmPath, cstrLen(outPpmPath), ppmBuf, dstOff);
    }

    callPtr(vkUnmapMemory, device, stagingMem);

    let js: usize = strOutNew(512);
    outStr(js, "{\"device\":\"" as usize);
    outStr(js, chosenProps + 20);
    outStr(js, "\",\"width\":" as usize);
    outU32(js, width);
    outStr(js, ",\"height\":" as usize);
    outU32(js, height);
    outStr(js, ",\"nonBlackPixels\":" as usize);
    outU32(js, nonBlack);
    outStr(js, ",\"checksum\":" as usize);
    outU32(js, checksum);
    outStr(js, ",\"centerRgba\":[" as usize);
    outU32(js, cr); outByte(js, 44);
    outU32(js, cg); outByte(js, 44);
    outU32(js, cb); outByte(js, 44);
    outU32(js, ca);
    outStr(js, "]}\n" as usize);
    let jso: StrOut = changetype<StrOut>(js);
    host_print(jso.buf, jso.len);
  }

  // Cleanup
  callPtr(vkDestroyCommandPool, device, cmdPool, 0 as i64);
  callPtr(vkDestroyDescriptorPool, device, dpool, 0 as i64);
  callPtr(vkDestroySampler, device, sampler, 0 as i64);
  if (linearSampler != (0 as i64)) callPtr(vkDestroySampler, device, linearSampler, 0 as i64);
  callPtr(vkDestroyImageView, device, defaultTexView, 0 as i64);
  callPtr(vkDestroyImage, device, defaultTexImg, 0 as i64);
  callPtr(vkFreeMemory, device, defaultTexMem, 0 as i64);
  if (hasCmdbuf) {
    for (let i: i32 = 0; i < scene.texCount; i += 1) {
      let gt: GfxTex = changetype<GfxTex>(scene.textures + ((i * tStride) as usize));
      if (gt.rtFb != (0 as i64)) callPtr(vkDestroyFramebuffer, device, gt.rtFb, 0 as i64);
      if (gt.rtRenderPass != (0 as i64)) callPtr(vkDestroyRenderPass, device, gt.rtRenderPass, 0 as i64);
      if (gt.rtDepthView != (0 as i64)) callPtr(vkDestroyImageView, device, gt.rtDepthView, 0 as i64);
      if (gt.rtDepthImg != (0 as i64)) callPtr(vkDestroyImage, device, gt.rtDepthImg, 0 as i64);
      if (gt.rtDepthMem != (0 as i64)) callPtr(vkFreeMemory, device, gt.rtDepthMem, 0 as i64);
      if (gt.vkView != (0 as i64)) callPtr(vkDestroyImageView, device, gt.vkView, 0 as i64);
      if (gt.vkImg != (0 as i64)) callPtr(vkDestroyImage, device, gt.vkImg, 0 as i64);
      if (gt.vkMem != (0 as i64)) callPtr(vkFreeMemory, device, gt.vkMem, 0 as i64);
    }
    for (let i: i32 = 0; i < scene.bufferCount; i += 1) {
      let gb: GfxBuf = changetype<GfxBuf>(scene.buffers + ((i * bStride) as usize));
      if (gb.vkMem != (0 as i64)) callPtr(vkFreeMemory, device, gb.vkMem, 0 as i64);
      if (gb.vkBuf != (0 as i64)) callPtr(vkDestroyBuffer, device, gb.vkBuf, 0 as i64);
    }
    for (let i: i32 = 0; i < scene.pipelineCount; i += 1) {
      let gp: GfxPipe = changetype<GfxPipe>(scene.pipelines + ((i * pStride) as usize));
      if (gp.vkRtPipe != (0 as i64) && gp.vkRtPipe != gp.vkPipe) callPtr(vkDestroyPipeline, device, gp.vkRtPipe, 0 as i64);
      if (gp.vkPipe != (0 as i64)) callPtr(vkDestroyPipeline, device, gp.vkPipe, 0 as i64);
    }
    if (scene.pipelineCount == 0) {
      if (defaultRtPipe != (0 as i64) && defaultRtPipe != defaultPipe) callPtr(vkDestroyPipeline, device, defaultRtPipe, 0 as i64);
      if (defaultPipe != (0 as i64)) callPtr(vkDestroyPipeline, device, defaultPipe, 0 as i64);
    }
  } else {
    if (builtinVmem != (0 as i64)) callPtr(vkFreeMemory, device, builtinVmem, 0 as i64);
    if (builtinVbuf != (0 as i64)) callPtr(vkDestroyBuffer, device, builtinVbuf, 0 as i64);
    if (defaultRtPipe != (0 as i64) && defaultRtPipe != defaultPipe) callPtr(vkDestroyPipeline, device, defaultRtPipe, 0 as i64);
    if (defaultPipe != (0 as i64)) callPtr(vkDestroyPipeline, device, defaultPipe, 0 as i64);
  }
  callPtr(vkFreeMemory, device, stagingMem, 0 as i64);
  callPtr(vkDestroyBuffer, device, stagingBuf, 0 as i64);
  callPtr(vkFreeMemory, device, dynUboMem, 0 as i64);
  callPtr(vkDestroyBuffer, device, dynUboBuf, 0 as i64);
  callPtr(vkDestroyPipelineLayout, device, pl, 0 as i64);
  callPtr(vkDestroyDescriptorSetLayout, device, dsl, 0 as i64);
  callPtr(vkDestroyShaderModule, device, fragMod, 0 as i64);
  callPtr(vkDestroyShaderModule, device, vertMod, 0 as i64);
  if (presentMode) {
    if (imageAvailSem != (0 as i64)) callPtr(vkDestroySemaphore, device, imageAvailSem, 0 as i64);
    if (renderFinSem != (0 as i64)) callPtr(vkDestroySemaphore, device, renderFinSem, 0 as i64);
    for (let i: i32 = 0; i < swapImgCount; i += 1) {
      let fb: i64 = load<i64>(swapFbs + ((i * 8) as usize));
      let vw: i64 = load<i64>(swapViews + ((i * 8) as usize));
      if (fb != (0 as i64)) callPtr(vkDestroyFramebuffer, device, fb, 0 as i64);
      if (vw != (0 as i64)) callPtr(vkDestroyImageView, device, vw, 0 as i64);
    }
    if (swapchain != (0 as i64)) callPtr(vkDestroySwapchainKHR, device, swapchain, 0 as i64);
  } else {
    if (framebuffer != (0 as i64)) callPtr(vkDestroyFramebuffer, device, framebuffer, 0 as i64);
    if (colorView != (0 as i64)) callPtr(vkDestroyImageView, device, colorView, 0 as i64);
    if (colorImg != (0 as i64)) callPtr(vkDestroyImage, device, colorImg, 0 as i64);
    if (colorMem != (0 as i64)) callPtr(vkFreeMemory, device, colorMem, 0 as i64);
  }
  callPtr(vkDestroyRenderPass, device, renderPass, 0 as i64);
  if (depthView != (0 as i64)) callPtr(vkDestroyImageView, device, depthView, 0 as i64);
  if (depthImg != (0 as i64)) callPtr(vkDestroyImage, device, depthImg, 0 as i64);
  if (depthMem != (0 as i64)) callPtr(vkFreeMemory, device, depthMem, 0 as i64);
  callPtr(vkDestroyDevice, device, 0 as i64);
  if (surface != (0 as i64) && vkDestroySurfaceKHR != (0 as i64)) callPtr(vkDestroySurfaceKHR, instance, surface, 0 as i64);
  callPtr(vkDestroyInstance, instance, 0 as i64);
  if (xcbConn != (0 as i64) && xcb_disconnect != (0 as i64)) callPtr(xcb_disconnect, xcbConn);
  return 0;
}
