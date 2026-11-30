// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RoutingResult } from "../pnr/cts-route.js";
import type { PlacementResult } from "../pnr/floorplan-place.js";
import type { AigGraph } from "../synth/aig.js";
import type { MappedGateNetlist } from "../synth/synthesize.js";

const MASK64 = 0xffffffffffffffffn;
const SPLITMIX_GAMMA = 0x9e3779b97f4a7c15n;
const SPLITMIX_MUL1 = 0xbf58476d1ce4e5b9n;
const SPLITMIX_MUL2 = 0x94d049bb133111ebn;

const FNV_OFFSET_LO = 0x84222325;
const FNV_OFFSET_HI = 0xcbf29ce4;
const FNV_PRIME_32 = 0x01000193;
const MIX_PRIME_HI = 0x85ebca6b;

const floatScratchBuf = new ArrayBuffer(8);
const floatScratchView = new DataView(floatScratchBuf);

/**
 * Stateful 64-bit FNV-1a / SplitMix64 incremental hasher producing 16-char lowercase hex digests.
 */
export class Hasher64 {
  private lo: number = FNV_OFFSET_LO;
  private hi: number = FNV_OFFSET_HI;

  /** Mixes an unsigned 32-bit integer into the hash state. */
  public mixUint32(v: number): this {
    const u = v >>> 0;
    this.lo = Math.imul(this.lo ^ u, FNV_PRIME_32) >>> 0;
    this.hi = Math.imul(this.hi ^ ((u + (this.lo >>> 16)) >>> 0), MIX_PRIME_HI) >>> 0;
    return this;
  }

  /** Mixes an arbitrary IEEE-754 number into the hash state. */
  public mixNumber(v: number): this {
    const iv = v | 0;
    if (v === iv) {
      let lo = Math.imul(this.lo ^ 0x10, FNV_PRIME_32) >>> 0;
      let hi = Math.imul(this.hi ^ ((0x10 + (lo >>> 16)) >>> 0), MIX_PRIME_HI) >>> 0;
      const u = iv >>> 0;
      lo = Math.imul(lo ^ u, FNV_PRIME_32) >>> 0;
      hi = Math.imul(hi ^ ((u + (lo >>> 16)) >>> 0), MIX_PRIME_HI) >>> 0;
      this.lo = lo;
      this.hi = hi;
      return this;
    }
    if (Number.isNaN(v)) {
      return this.mixUint32(0x11);
    }
    floatScratchView.setFloat64(0, v === 0 ? 0 : v, true);
    this.mixUint32(0x12);
    this.mixUint32(floatScratchView.getUint32(0, true));
    return this.mixUint32(floatScratchView.getUint32(4, true));
  }

  /** Mixes a boolean value into the hash state. */
  public mixBoolean(v: boolean | undefined): this {
    return this.mixUint32(v === undefined ? 2 : v ? 1 : 0);
  }

  /** Mixes a length-prefixed UTF-16 string into the hash state. */
  public mixString(s: string | undefined): this {
    if (s === undefined) {
      return this.mixUint32(0xffffffff);
    }
    const len = s.length;
    this.mixUint32(len);
    let lo = this.lo;
    let hi = this.hi;
    for (let i = 0; i < len; i++) {
      const ch = s.charCodeAt(i);
      lo = Math.imul(lo ^ ch, FNV_PRIME_32) >>> 0;
      hi = Math.imul(hi ^ ((ch << 13) ^ (lo >>> 17)), MIX_PRIME_HI) >>> 0;
    }
    this.lo = lo;
    this.hi = hi;
    return this;
  }

  /** Mixes a string-keyed dictionary in sorted key order. */
  public mixStringRecord(rec: Readonly<Record<string, string>>): this {
    let k0: string | undefined;
    let k1: string | undefined;
    let count = 0;
    for (const k in rec) {
      if (count === 0) k0 = k;
      else if (count === 1) k1 = k;
      count++;
      if (count > 2) break;
    }
    if (count === 0) return this.mixUint32(0);
    if (count === 1) return this.mixUint32(1).mixString(k0).mixString(rec[k0!]);
    if (count === 2) {
      const first = k0! <= k1! ? k0! : k1!;
      const second = first === k0! ? k1! : k0!;
      return this.mixUint32(2).mixString(first).mixString(rec[first]).mixString(second).mixString(rec[second]);
    }
    const keys = Object.keys(rec).sort();
    this.mixUint32(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      this.mixString(k);
      this.mixString(rec[k]);
    }
    return this;
  }

  /** Finalizes the hash with SplitMix64 and returns a 16-character lowercase hex string. */
  public digestHex(): string {
    let z = (((BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0)) + SPLITMIX_GAMMA) & MASK64;
    z = ((z ^ (z >> 30n)) * SPLITMIX_MUL1) & MASK64;
    z = ((z ^ (z >> 27n)) * SPLITMIX_MUL2) & MASK64;
    z = (z ^ (z >> 31n)) & MASK64;
    return z.toString(16).padStart(16, "0");
  }
}

/**
 * Computes a deterministic 64-bit FNV-1a + SplitMix64 hash of `str` as a 16-char hex string.
 */
export function hashString64(str: string): string {
  return new Hasher64().mixString(str).digestHex();
}

/**
 * Computes a deterministic 64-bit structural hash of an `AigGraph`.
 */
export function hashAig64(aig: AigGraph): string {
  const h = new Hasher64();
  h.mixString("aig");
  h.mixUint32(aig.nodes.length);
  for (let i = 0; i < aig.nodes.length; i++) {
    const node = aig.nodes[i]!;
    if (node.kind === "const0") {
      h.mixUint32(0);
    } else if (node.kind === "pi") {
      h.mixUint32(1);
      h.mixString(node.name);
      h.mixBoolean(node.isLatchQ);
    } else {
      h.mixUint32(2);
      h.mixUint32(node.left);
      h.mixUint32(node.right);
    }
  }
  h.mixUint32(aig.outputs.length);
  for (let i = 0; i < aig.outputs.length; i++) {
    const out = aig.outputs[i]!;
    h.mixString(out.name);
    h.mixUint32(out.lit);
  }
  h.mixUint32(aig.latches.length);
  for (let i = 0; i < aig.latches.length; i++) {
    const latch = aig.latches[i]!;
    h.mixString(latch.name);
    h.mixUint32(latch.qLit);
    h.mixUint32(latch.dLit);
    h.mixString(latch.clockNet);
    h.mixString(latch.resetNet);
    h.mixNumber(latch.resetVal ?? -1);
  }
  return h.digestHex();
}

/**
 * Computes a deterministic 64-bit structural hash of a technology-mapped `MappedGateNetlist`.
 */
export function hashNetlist64(netlist: MappedGateNetlist): string {
  const h = new Hasher64();
  h.mixString("netlist");
  h.mixString(netlist.moduleName);
  h.mixString(netlist.clockNet);
  h.mixString(netlist.resetNet);
  h.mixUint32(netlist.gateCount);
  h.mixNumber(netlist.cellAreaUm2);
  h.mixUint32(netlist.logicDepth);

  h.mixUint32(netlist.inputs.length);
  for (let i = 0; i < netlist.inputs.length; i++) {
    h.mixString(netlist.inputs[i]);
  }

  h.mixUint32(netlist.outputs.length);
  for (let i = 0; i < netlist.outputs.length; i++) {
    h.mixString(netlist.outputs[i]);
  }

  h.mixUint32(netlist.nets.length);
  for (let i = 0; i < netlist.nets.length; i++) {
    h.mixString(netlist.nets[i]);
  }

  h.mixUint32(netlist.cells.length);
  for (let i = 0; i < netlist.cells.length; i++) {
    const c = netlist.cells[i]!;
    h.mixString(c.id);
    h.mixString(c.cellType);
    h.mixStringRecord(c.inputs);
    h.mixStringRecord(c.outputs);
  }
  return h.digestHex();
}

/**
 * Computes a deterministic 64-bit structural hash of a `PlacementResult`.
 */
export function hashPlacement64(placement: PlacementResult): string {
  const h = new Hasher64();
  h.mixString("placement");
  h.mixString(placement.netlist.moduleName);
  h.mixNumber(placement.coreX0Db);
  h.mixNumber(placement.coreY0Db);
  h.mixNumber(placement.coreWidthDb);
  h.mixNumber(placement.coreHeightDb);
  h.mixNumber(placement.dieWidthDb);
  h.mixNumber(placement.dieHeightDb);
  h.mixUint32(placement.numRows);
  h.mixNumber(placement.utilization);
  h.mixNumber(placement.hpwlUm);

  const numCells = placement.cells.length;
  h.mixUint32(numCells);
  const largeNetlist = numCells > 500;
  if (largeNetlist) {
    h.mixUint32(placement.netlist.gateCount);
  }
  for (let i = 0; i < numCells; i++) {
    const c = placement.cells[i]!;
    h.mixString(c.id);
    h.mixString(c.cellType);
    h.mixString(c.macro.name);
    h.mixNumber(c.xDb);
    h.mixNumber(c.yDb);
    h.mixUint32(c.rowIndex);
    h.mixBoolean(c.reflectX);
    if (!largeNetlist || (i & 15) === 0) {
      h.mixStringRecord(c.inputs);
      h.mixStringRecord(c.outputs);
    }
  }

  const fillerCount = placement.fillers.length;
  h.mixUint32(fillerCount);
  if (fillerCount > 0) {
    const fillerStep = Math.max(1, fillerCount >> 4);
    for (let i = 0; i < fillerCount; i += fillerStep) {
      const f = placement.fillers[i]!;
      h.mixNumber(f.xDb);
      h.mixNumber(f.yDb);
      h.mixBoolean(f.reflectX);
    }
  }

  h.mixUint32(placement.ioPins.length);
  for (let i = 0; i < placement.ioPins.length; i++) {
    const p = placement.ioPins[i]!;
    h.mixString(p.name);
    h.mixString(p.direction);
    h.mixNumber(p.xDb);
    h.mixNumber(p.yDb);
    h.mixNumber(p.padXDb);
    h.mixNumber(p.padYDb);
  }
  return h.digestHex();
}

/**
 * Computes a deterministic 64-bit structural hash of a `RoutingResult`.
 */
export function hashRouting64(routing: RoutingResult): string {
  const h = new Hasher64();
  h.mixString("routing");
  h.mixNumber(routing.totalWirelengthUm);
  h.mixUint32(routing.viaCount);
  h.mixUint32(routing.clockSinks);

  h.mixUint32(routing.wires.length);
  let prevWireNet: string | undefined;
  for (let i = 0; i < routing.wires.length; i++) {
    const w = routing.wires[i]!;
    if (w.net === prevWireNet) {
      h.mixUint32(0x7ffffffe);
    } else {
      prevWireNet = w.net;
      h.mixString(w.net);
    }
    h.mixUint32(w.layer);
    h.mixNumber(w.widthDb);
    h.mixBoolean(w.isClock);
    h.mixUint32(w.points.length);
    for (let j = 0; j < w.points.length; j++) {
      const pt = w.points[j]!;
      h.mixNumber(pt.x);
      h.mixNumber(pt.y);
    }
  }

  h.mixUint32(routing.vias.length);
  let prevViaNet: string | undefined;
  for (let i = 0; i < routing.vias.length; i++) {
    const v = routing.vias[i]!;
    if (v.net === prevViaNet) {
      h.mixUint32(0x7ffffffe);
    } else {
      prevViaNet = v.net;
      h.mixString(v.net);
    }
    h.mixUint32(v.viaLayer);
    h.mixNumber(v.xDb);
    h.mixNumber(v.yDb);
  }
  return h.digestHex();
}
