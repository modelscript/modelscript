// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array } from "../core/array";
import { atomicChunkAlloc } from "../arena";
import { AXIOM_STRIDE } from "./ontology_constants";

const AXIOM_ACCESSOR_SLOTS: u32 = 16;
const AXIOM_ACCESSOR_MASK: u32 = AXIOM_ACCESSOR_SLOTS - 1;
let g_axiomAccessorIdx: u32 = 0;
let g_axiomAccessorBuf: usize = 0;

/**
 * Lightweight, zero-overhead accessor over a single 24-byte axiom record in `axiomTable`.
 * Eliminates repetitive baseIdx arithmetic with @inline typed getters/setters.
 */
@unmanaged
export class AxiomAccessor {
  private _data: ChunkedUint32Array;
  private _offset: u32;

  /** Returns a ring-buffered accessor pointing at the given `axiomId` inside `data`. */
  @inline static at(data: ChunkedUint32Array, axiomId: u32): AxiomAccessor {
    if (g_axiomAccessorBuf == 0) {
      g_axiomAccessorBuf = atomicChunkAlloc(AXIOM_ACCESSOR_SLOTS * (sizeof<usize>() * 2));
    }
    let slot = (g_axiomAccessorIdx++) & AXIOM_ACCESSOR_MASK;
    let a = changetype<AxiomAccessor>(g_axiomAccessorBuf + slot * (sizeof<usize>() * 2));
    a._data = data;
    a._offset = axiomId * AXIOM_STRIDE;
    return a;
  }

  /** Gets the packed `(sourceLangId << 16) | axiomType` word. */
  @inline get typeAndLang(): u32 { return this._data.get(this._offset + 0); }
  /** Sets the packed `(sourceLangId << 16) | axiomType` word. */
  @inline set typeAndLang(v: u32) { this._data.set(this._offset + 0, v); }

  /** Gets the 16-bit axiom type code. */
  @inline get axiomType(): u16 { return (this._data.get(this._offset + 0) & 0xffff) as u16; }
  /** Gets the 16-bit source language identifier. */
  @inline get sourceLangId(): u16 { return ((this._data.get(this._offset + 0) >> 16) & 0xffff) as u16; }

  /** Packs and stores both the axiom type and source language ID into word 0. */
  @inline setTypeAndLang(type: u32, lang: u32): void {
    this._data.set(this._offset + 0, (type & 0xffff) | ((lang & 0xffff) << 16));
  }

  /** Gets the subject entity ID/hash (word 1). */
  @inline get subject(): u32 { return this._data.get(this._offset + 1); }
  /** Sets the subject entity ID/hash (word 1). */
  @inline set subject(v: u32) { this._data.set(this._offset + 1, v); }

  /** Gets the predicate entity ID/hash (word 2). */
  @inline get predicate(): u32 { return this._data.get(this._offset + 2); }
  /** Sets the predicate entity ID/hash (word 2). */
  @inline set predicate(v: u32) { this._data.set(this._offset + 2, v); }

  /** Gets the object entity ID/hash (word 3). */
  @inline get object(): u32 { return this._data.get(this._offset + 3); }
  /** Sets the object entity ID/hash (word 3). */
  @inline set object(v: u32) { this._data.set(this._offset + 3, v); }

  /** Gets the axiom flags word (word 4, e.g. `1` for inferred axioms). */
  @inline get flags(): u32 { return this._data.get(this._offset + 4); }
  /** Sets the axiom flags word (word 4). */
  @inline set flags(v: u32) { this._data.set(this._offset + 4, v); }

  /** Gets the auxiliary payload word (word 5). */
  @inline get extra(): u32 { return this._data.get(this._offset + 5); }
  /** Sets the auxiliary payload word (word 5). */
  @inline set extra(v: u32) { this._data.set(this._offset + 5, v); }

  /** Appends all 6 words of this axiom record to `outBuffer`. */
  @inline writeTo(outBuffer: ChunkedUint32Array): void {
    for (let w: u32 = 0; w < AXIOM_STRIDE; w++) {
      outBuffer.push(this._data.get(this._offset + w));
    }
  }

  /** Copies all 6 words from `other` into this axiom record slot. */
  @inline copyFrom(other: AxiomAccessor): void {
    for (let w: u32 = 0; w < AXIOM_STRIDE; w++) {
      this._data.set(this._offset + w, other._data.get(other._offset + w));
    }
  }
}
