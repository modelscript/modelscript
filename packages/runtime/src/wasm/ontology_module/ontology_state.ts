// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import { atomicChunkAlloc } from "../arena";
import { OntologyStore } from "./ontology_store";

/** Singleton in-WASM `OntologyStore` instance. */
export let t_ontologyStore: OntologyStore = changetype<OntologyStore>(0);
/** Chunked scratch buffer used by query functions before copying to a flat linear buffer. */
export let t_ontologyQueryBuffer: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
/** Linear memory pointer to the contiguous query output buffer shared with the host. */
export let t_ontologyQueryFlatPtr: usize = 0;
/** Capacity (in 32-bit words) of the contiguous query output buffer at `t_ontologyQueryFlatPtr`. */
export let t_ontologyQueryFlatCapacity: u32 = 0;

/** Lazily allocates and initializes the global `t_ontologyStore` and query output buffer. */
export function ensureOntologyStore(): void {
  if (changetype<usize>(t_ontologyStore) == 0) {
    let storeSize = offsetof<OntologyStore>();
    let ptr = atomicChunkAlloc(storeSize > 128 ? storeSize : 128);
    t_ontologyStore = changetype<OntologyStore>(ptr);
    t_ontologyStore.init();

    t_ontologyQueryBuffer = createChunkedUint32Array(1024);
    t_ontologyQueryFlatCapacity = 1024;
    t_ontologyQueryFlatPtr = atomicChunkAlloc(t_ontologyQueryFlatCapacity * sizeof<u32>());
  }
}

/** Ensures the contiguous flat query buffer can hold at least `totalWords` `u32`s and copies `t_ontologyQueryBuffer` into it. */
export function flushQueryBufferToFlat(totalWords: u32): void {
  if (totalWords > t_ontologyQueryFlatCapacity) {
    t_ontologyQueryFlatCapacity = totalWords + 256;
    t_ontologyQueryFlatPtr = atomicChunkAlloc(t_ontologyQueryFlatCapacity * sizeof<u32>());
  }
  if (totalWords > 0) {
    t_ontologyQueryBuffer.copyToFlat(t_ontologyQueryFlatPtr);
  }
}
