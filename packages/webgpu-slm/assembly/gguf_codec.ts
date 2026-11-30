// SPDX-License-Identifier: AGPL-3.0-or-later

// GGUF v3 binary serializer and header reader in linear memory.

const GGUF_MAGIC: u32 = 0x46554747; // "GGUF" little-endian
const GGUF_VERSION: u32 = 3;

const GGUF_TYPE_UINT32: u32 = 4;
const GGUF_TYPE_FLOAT32: u32 = 6;
const GGUF_TYPE_STRING: u32 = 8;
const GGUF_TYPE_ARRAY: u32 = 9;

let g_outPtr: usize = 0;
let g_maxBytes: i32 = 0;
let g_pos: i32 = 0;
let g_dataSectionStart: i32 = 0;
let g_alignment: i32 = 32;
let g_overflow: bool = false;

@inline
function ensureSpace(bytes: i32): bool {
  if (g_overflow || g_outPtr == 0 || bytes < 0 || g_pos + bytes > g_maxBytes) {
    g_overflow = true;
    return false;
  }
  return true;
}

@inline
function writeU32(val: u32): void {
  if (!ensureSpace(4)) return;
  store<u32>(g_outPtr + (g_pos as usize), val);
  g_pos += 4;
}

@inline
function writeF32(val: f32): void {
  if (!ensureSpace(4)) return;
  store<f32>(g_outPtr + (g_pos as usize), val);
  g_pos += 4;
}

@inline
function writeU64(val: u64): void {
  if (!ensureSpace(8)) return;
  store<u64>(g_outPtr + (g_pos as usize), val);
  g_pos += 8;
}

function writeString(ptr: usize, len: i32): void {
  const safeLen: i32 = len > 0 ? len : 0;
  writeU64(safeLen as u64);
  if (safeLen > 0) {
    if (!ensureSpace(safeLen)) return;
    memory.copy(g_outPtr + (g_pos as usize), ptr, safeLen as usize);
    g_pos += safeLen;
  }
}

export function gguf_begin(outPtr: usize, maxBytes: i32, tensorCount: i32, kvCount: i32): i32 {
  g_outPtr = outPtr;
  g_maxBytes = maxBytes;
  g_pos = 0;
  g_dataSectionStart = 0;
  g_alignment = 32;
  g_overflow = false;

  if (outPtr == 0 || maxBytes < 24 || tensorCount < 0 || kvCount < 0) {
    g_overflow = true;
    return -1;
  }

  writeU32(GGUF_MAGIC);
  writeU32(GGUF_VERSION);
  writeU64(tensorCount as u64);
  writeU64(kvCount as u64);
  return g_overflow ? -1 : 0;
}

export function gguf_write_kv_string(
  keyPtr: usize,
  keyLen: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  writeString(keyPtr, keyLen);
  writeU32(GGUF_TYPE_STRING);
  writeString(valPtr, valLen);
  return g_overflow ? -1 : 0;
}

export function gguf_write_kv_u32(keyPtr: usize, keyLen: i32, val: u32): i32 {
  writeString(keyPtr, keyLen);
  writeU32(GGUF_TYPE_UINT32);
  writeU32(val);
  return g_overflow ? -1 : 0;
}

export function gguf_write_kv_f32(keyPtr: usize, keyLen: i32, val: f32): i32 {
  writeString(keyPtr, keyLen);
  writeU32(GGUF_TYPE_FLOAT32);
  writeF32(val);
  return g_overflow ? -1 : 0;
}

export function gguf_write_kv_string_array_begin(
  keyPtr: usize,
  keyLen: i32,
  count: i32
): i32 {
  writeString(keyPtr, keyLen);
  writeU32(GGUF_TYPE_ARRAY);
  writeU32(GGUF_TYPE_STRING);
  writeU64((count > 0 ? count : 0) as u64);
  return g_overflow ? -1 : 0;
}

export function gguf_write_kv_string_array_item(valPtr: usize, valLen: i32): i32 {
  writeString(valPtr, valLen);
  return g_overflow ? -1 : 0;
}

export function gguf_write_tensor_info(
  namePtr: usize,
  nameLen: i32,
  nDims: i32,
  dimsPtr: usize,
  ggmlType: i32,
  dataOffset: u32
): i32 {
  writeString(namePtr, nameLen);
  const nd: i32 = nDims > 0 ? nDims : 0;
  writeU32(nd as u32);
  for (let i: i32 = 0; i < nd; i++) {
    const dim: u32 = load<u32>(dimsPtr + ((i as usize) << 2));
    writeU64(dim as u64);
  }
  writeU32(ggmlType as u32);
  writeU64(dataOffset as u64);
  return g_overflow ? -1 : 0;
}

export function gguf_align_data_section(alignment: i32): i32 {
  const align: i32 = alignment > 0 ? alignment : 32;
  g_alignment = align;
  const rem: i32 = g_pos % align;
  const pad: i32 = rem == 0 ? 0 : align - rem;
  if (pad > 0) {
    if (!ensureSpace(pad)) return -1;
    memory.fill(g_outPtr + (g_pos as usize), 0, pad as usize);
    g_pos += pad;
  }
  g_dataSectionStart = g_pos;
  return g_dataSectionStart;
}

export function gguf_write_tensor_bytes(srcPtr: usize, byteLen: i32): i32 {
  if (g_overflow || byteLen < 0) return -1;
  const relOffset: i32 = g_pos - g_dataSectionStart;
  if (byteLen > 0) {
    if (!ensureSpace(byteLen)) return -1;
    memory.copy(g_outPtr + (g_pos as usize), srcPtr, byteLen as usize);
    g_pos += byteLen;
  }

  const align: i32 = g_alignment > 0 ? g_alignment : 32;
  const rem: i32 = g_pos % align;
  const pad: i32 = rem == 0 ? 0 : align - rem;
  if (pad > 0) {
    if (!ensureSpace(pad)) return -1;
    memory.fill(g_outPtr + (g_pos as usize), 0, pad as usize);
    g_pos += pad;
  }
  return relOffset;
}

export function gguf_finish(): i32 {
  return g_overflow ? -1 : g_pos;
}

export function gguf_read_header(bufPtr: usize, bufLen: i32, outMetaPtr: usize): i32 {
  if (bufPtr == 0 || bufLen < 24 || outMetaPtr == 0) return -1;
  const magic: u32 = load<u32>(bufPtr);
  if (magic != GGUF_MAGIC) return -2;

  const version: u32 = load<u32>(bufPtr + 4);
  if (version != GGUF_VERSION) return -3;

  const tensorCount: u64 = load<u64>(bufPtr + 8);
  const kvCount: u64 = load<u64>(bufPtr + 16);

  store<u32>(outMetaPtr, version);
  store<u32>(outMetaPtr + 4, tensorCount as u32);
  store<u32>(outMetaPtr + 8, kvCount as u32);
  return 0;
}
