// SPDX-License-Identifier: AGPL-3.0-or-later

// Linear-memory bump arena allocator with non-colliding persistent page allocator.
// Zero GC / managed objects: all bookkeeping uses static linear memory or module globals.

const MAX_CHUNKS: i32 = 64;
const CHUNK_START_PTR: usize = memory.data(64 * 4); // u32[64]
const CHUNK_END_PTR: usize = memory.data(64 * 4);   // u32[64]

let g_initialized: bool = false;
let g_arenaBase: usize = 0;
let g_arenaCursor: usize = 0;
let g_arenaUsedBytes: usize = 0;
let g_initialMemEnd: usize = 0;
let g_numChunks: i32 = 0;
let g_currentChunk: i32 = 0;

@inline
function alignUp(ptr: usize, align: usize): usize {
  if (align <= 1) return ptr;
  if ((align & (align - 1)) == 0) {
    return (ptr + align - 1) & ~(align - 1);
  }
  return ((ptr + align - 1) / align) * align;
}

@inline
function captureInitialMemEnd(): void {
  if (g_initialMemEnd == 0) {
    g_initialMemEnd = (memory.size() as usize) << 16;
  }
}

/**
 * Allocates persistent memory directly via memory.grow() outside the resettable arena.
 * Used for long-lived model weights and BPE vocab tables so arena_reset() never wipes them.
 */
export function persistentAlloc(bytes: usize, align: usize): usize {
  captureInitialMemEnd();
  const a: usize = align <= 8 ? 8 : align;
  const totalBytes: usize = bytes + a;
  const pages: i32 = ((totalBytes + 65535) >> 16) as i32;
  const prevPages: i32 = memory.grow(pages);
  if (prevPages < 0) return 0;
  const raw: usize = (prevPages as usize) << 16;
  return alignUp(raw, a);
}

export function arena_init(baseOffset: usize): void {
  captureInitialMemEnd();
  const rawBase: usize = baseOffset == 0 ? __heap_base : baseOffset;
  g_arenaBase = alignUp(rawBase, 64);
  g_numChunks = 0;
  g_currentChunk = 0;
  g_arenaUsedBytes = 0;

  if (g_arenaBase < g_initialMemEnd) {
    store<usize>(CHUNK_START_PTR, g_arenaBase);
    store<usize>(CHUNK_END_PTR, g_initialMemEnd);
    g_numChunks = 1;
    g_arenaCursor = g_arenaBase;
  } else {
    // baseOffset is past initial memory; grow an initial chunk
    const pages: i32 = 16;
    const prevPages: i32 = memory.grow(pages);
    if (prevPages >= 0) {
      const start: usize = (prevPages as usize) << 16;
      const end: usize = start + ((pages as usize) << 16);
      g_arenaBase = start;
      store<usize>(CHUNK_START_PTR, start);
      store<usize>(CHUNK_END_PTR, end);
      g_numChunks = 1;
      g_arenaCursor = start;
    } else {
      g_arenaCursor = g_arenaBase;
    }
  }
  g_initialized = true;
}

export function arena_alloc(bytes: usize, align: usize): usize {
  if (!g_initialized) {
    arena_init(0);
  }

  const effAlign: usize = align == 0 ? 8 : align;
  if (g_numChunks == 0) return 0;

  let curEnd: usize = load<usize>(CHUNK_END_PTR + ((g_currentChunk as usize) << 2));
  let ptr: usize = alignUp(g_arenaCursor, effAlign);

  if (ptr + bytes <= curEnd) {
    g_arenaUsedBytes += (ptr + bytes) - g_arenaCursor;
    g_arenaCursor = ptr + bytes;
    return ptr;
  }

  // Try advancing to an already-allocated subsequent chunk
  while (g_currentChunk + 1 < g_numChunks) {
    g_currentChunk++;
    const nextStart: usize = load<usize>(CHUNK_START_PTR + ((g_currentChunk as usize) << 2));
    const nextEnd: usize = load<usize>(CHUNK_END_PTR + ((g_currentChunk as usize) << 2));
    ptr = alignUp(nextStart, effAlign);
    if (ptr + bytes <= nextEnd) {
      g_arenaUsedBytes += (ptr + bytes) - nextStart;
      g_arenaCursor = ptr + bytes;
      return ptr;
    }
  }

  // Need to grow WebAssembly memory for a new chunk
  if (g_numChunks >= MAX_CHUNKS) return 0;
  const needed: usize = bytes + effAlign;
  let pages: i32 = ((needed + 65535) >> 16) as i32;
  if (pages < 16) pages = 16;

  const prevPages: i32 = memory.grow(pages);
  if (prevPages < 0) return 0;

  const chunkStart: usize = (prevPages as usize) << 16;
  const chunkEnd: usize = chunkStart + ((pages as usize) << 16);
  const idx: i32 = g_numChunks;
  store<usize>(CHUNK_START_PTR + ((idx as usize) << 2), chunkStart);
  store<usize>(CHUNK_END_PTR + ((idx as usize) << 2), chunkEnd);
  g_numChunks++;
  g_currentChunk = idx;

  ptr = alignUp(chunkStart, effAlign);
  g_arenaUsedBytes += (ptr + bytes) - chunkStart;
  g_arenaCursor = ptr + bytes;
  return ptr;
}

export function arena_reset(): void {
  if (!g_initialized) {
    arena_init(0);
    return;
  }
  g_currentChunk = 0;
  g_arenaCursor = g_arenaBase;
  g_arenaUsedBytes = 0;
}

export function arena_used(): usize {
  if (!g_initialized) return 0;
  return g_arenaUsedBytes;
}

export function arena_base(): usize {
  if (!g_initialized) {
    arena_init(0);
  }
  return g_arenaBase;
}

// Internal scratch checkpointing so WASM kernels can allocate temporary arrays
// without altering the caller's arena_used() or leaking memory.
let g_savedChunk: i32 = 0;
let g_savedCursor: usize = 0;
let g_savedUsed: usize = 0;

export function scratchPush(): void {
  if (!g_initialized) arena_init(0);
  g_savedChunk = g_currentChunk;
  g_savedCursor = g_arenaCursor;
  g_savedUsed = g_arenaUsedBytes;
}

export function scratchPop(): void {
  g_currentChunk = g_savedChunk;
  g_arenaCursor = g_savedCursor;
  g_arenaUsedBytes = g_savedUsed;
}
