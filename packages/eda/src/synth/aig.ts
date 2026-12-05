// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports, type WasmRuntimeExports } from "@modelscript/runtime";

/**
 * Structurally-Hashed And-Inverter Graph (AIG) for Logic Synthesis & Formal Verification.
 *
 * Literal encoding follows the AIGER convention: `lit = (nodeId << 1) | invBit`,
 * where `nodeId = 0` is constant FALSE (`AIG_FALSE = 0`, `AIG_TRUE = 1`).
 */

export type AigLit = number;

export const AIG_FALSE: AigLit = 0;
export const AIG_TRUE: AigLit = 1;

export function aigNot(lit: AigLit): AigLit {
  return lit ^ 1;
}

export function aigIsInverted(lit: AigLit): boolean {
  return (lit & 1) === 1;
}

export function aigNodeId(lit: AigLit): number {
  return lit >>> 1;
}

export type AigNode =
  | { kind: "const0" }
  | { kind: "pi"; name: string; isLatchQ?: boolean | undefined }
  | { kind: "and"; left: AigLit; right: AigLit };

export interface AigLatch {
  name: string;
  qLit: AigLit;
  dLit: AigLit;
  clockNet: string;
  resetNet?: string | undefined;
  resetVal?: 0 | 1 | undefined;
}

export interface AigOutput {
  name: string;
  lit: AigLit;
}

export interface AigGraphOptions {
  /** Whether to use the `@modelscript/runtime` WebAssembly AIG kernel when available (default: `true`). */
  useWasm?: boolean | undefined;
  /** Initial node capacity hint for the WASM AIG arena (default: `256`). */
  initialCapacity?: number | undefined;
}

export interface AigSweepResult {
  /** `1` if node ID `i` is reachable (excluding `const0` id 0), `0` otherwise. */
  liveMask: Uint8Array;
  /** Combinational AIG AND-depth per node ID (`const0` = 0, `pi` = 0, `and` = `1 + max(left, right)`). */
  depth: Int32Array;
  /** Reachable non-const0 node IDs in topological post-order (children before parents). */
  topoOrder: Int32Array;
  /** Total number of reachable non-const0 nodes (`topoOrder.length`). */
  liveCount: number;
}

interface EdaAigWasmExports extends WasmRuntimeExports {
  atomicChunkAlloc?: ((bytes: number) => number) | undefined;
  atomicChunkFree?: ((ptr: number) => void) | undefined;
  eda_aig_create?: ((initialCap: number) => number) | undefined;
  eda_aig_destroy?: ((handle: number) => void) | undefined;
  eda_aig_add_pi?: ((handle: number) => number) | undefined;
  eda_aig_and?: ((handle: number, a: number, b: number) => number) | undefined;
  eda_aig_node_count?: ((handle: number) => number) | undefined;
  eda_aig_get_left?: ((handle: number, id: number) => number) | undefined;
  eda_aig_get_right?: ((handle: number, id: number) => number) | undefined;
  eda_aig_get_kind?: ((handle: number, id: number) => number) | undefined;
  eda_aig_sweep_and_levelize?:
    | ((
        handle: number,
        rootsPtr: number,
        numRoots: number,
        outLiveMaskPtr: number,
        outDepthPtr: number,
        outTopoOrderPtr: number,
      ) => number)
    | undefined;
}

interface AigCleanupPayload {
  wasm: EdaAigWasmExports;
  handle: number;
}

const aigFinalizationRegistry =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<AigCleanupPayload>((held) => {
        if (held.handle > 0 && held.wasm.eda_aig_destroy) {
          try {
            held.wasm.eda_aig_destroy(held.handle);
          } catch {
            // ignore cleanup errors during GC
          }
        }
      })
    : null;

function getEdaAigWasmExports(): EdaAigWasmExports | null {
  try {
    const raw = getDefaultWasmExports() as EdaAigWasmExports | null;
    if (!raw || !(raw.memory instanceof WebAssembly.Memory)) return null;
    if (
      typeof raw.eda_aig_create !== "function" ||
      typeof raw.eda_aig_destroy !== "function" ||
      typeof raw.eda_aig_add_pi !== "function" ||
      typeof raw.eda_aig_and !== "function" ||
      typeof raw.eda_aig_sweep_and_levelize !== "function"
    ) {
      return null;
    }
    const hasChunkAlloc = typeof raw.atomicChunkAlloc === "function" && typeof raw.atomicChunkFree === "function";
    const hasHeapAlloc = typeof raw.alloc === "function" && typeof raw.free === "function";
    if (!hasChunkAlloc && !hasHeapAlloc) return null;
    return raw;
  } catch {
    return null;
  }
}

function allocWasmBuffer(wasm: EdaAigWasmExports, byteLength: number): { ptr: number; free: () => void } {
  const allocBytes = Math.max(4, byteLength);
  if (typeof wasm.atomicChunkAlloc === "function" && typeof wasm.atomicChunkFree === "function") {
    const ptr = wasm.atomicChunkAlloc(allocBytes) >>> 0;
    return {
      ptr,
      free: () => {
        if (ptr) wasm.atomicChunkFree?.(ptr);
      },
    };
  }
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    const ptr = wasm.alloc(allocBytes) >>> 0;
    return {
      ptr,
      free: () => {
        if (ptr) wasm.free?.(ptr);
      },
    };
  }
  return { ptr: 0, free: () => {} };
}

export class AigGraph {
  public readonly nodes: AigNode[] = [{ kind: "const0" }];
  public readonly primaryInputs: Map<string, AigLit> = new Map<string, AigLit>();
  public readonly outputs: AigOutput[] = [];
  public readonly latches: AigLatch[] = [];
  private readonly andHash = new Map<string, AigLit>();
  private wasm: EdaAigWasmExports | null = null;
  private wasmHandle = 0;
  private tsHashSynced: boolean;

  constructor(options?: AigGraphOptions) {
    const useWasm = options?.useWasm ?? true;
    this.tsHashSynced = !useWasm;
    if (useWasm) {
      const w = getEdaAigWasmExports();
      if (w?.eda_aig_create) {
        const cap = options?.initialCapacity ?? 256;
        const handle = w.eda_aig_create(cap);
        if (handle > 0) {
          this.wasm = w;
          this.wasmHandle = handle;
          aigFinalizationRegistry?.register(this, { wasm: w, handle }, this);
        } else {
          this.tsHashSynced = true;
        }
      } else {
        this.tsHashSynced = true;
      }
    }
  }

  /** Returns `true` when this `AigGraph` is currently backed by a live WASM AIG arena. */
  public get isWasmBacked(): boolean {
    return this.wasm !== null && this.wasmHandle > 0;
  }

  /** Releases the underlying WASM linear-memory AIG arena if active. */
  public dispose(): void {
    if (this.wasm && this.wasmHandle > 0) {
      aigFinalizationRegistry?.unregister(this);
      try {
        this.wasm.eda_aig_destroy?.(this.wasmHandle);
      } finally {
        this.wasmHandle = 0;
        this.wasm = null;
      }
    }
  }

  private ensureTsAndHashSynced(): void {
    if (this.tsHashSynced) return;
    this.tsHashSynced = true;
    for (let id = 1; id < this.nodes.length; id++) {
      const node = this.nodes[id]!;
      if (node.kind === "and") {
        const lo = node.left < node.right ? node.left : node.right;
        const hi = node.left < node.right ? node.right : node.left;
        this.andHash.set(`${lo}:${hi}`, id << 1);
      }
    }
  }

  public addPrimaryInput(name: string, isLatchQ = false): AigLit {
    const existing = this.primaryInputs.get(name);
    if (existing !== undefined) return existing;

    if (this.wasm && this.wasmHandle > 0 && this.wasm.eda_aig_add_pi) {
      const lit = this.wasm.eda_aig_add_pi(this.wasmHandle);
      if (lit > 0 && lit >>> 1 === this.nodes.length) {
        this.nodes.push({ kind: "pi", name, isLatchQ });
        this.primaryInputs.set(name, lit);
        return lit;
      }
    }

    const id = this.nodes.length;
    this.nodes.push({ kind: "pi", name, isLatchQ });
    const lit = id << 1;
    this.primaryInputs.set(name, lit);
    return lit;
  }

  public addOutput(name: string, lit: AigLit): void {
    this.outputs.push({ name, lit });
  }

  public addLatch(latch: AigLatch): void {
    const existingIdx = this.latches.findIndex((l) => l.name === latch.name);
    if (existingIdx >= 0) {
      this.latches[existingIdx] = latch;
    } else {
      this.latches.push(latch);
    }
  }

  public and(a: AigLit, b: AigLit): AigLit {
    if (
      this.wasm &&
      this.wasmHandle > 0 &&
      this.wasm.eda_aig_and &&
      this.wasm.eda_aig_node_count &&
      this.wasm.eda_aig_get_left &&
      this.wasm.eda_aig_get_right
    ) {
      const lit = this.wasm.eda_aig_and(this.wasmHandle, a, b);
      const wasmCount = this.wasm.eda_aig_node_count(this.wasmHandle);
      while (this.nodes.length < wasmCount) {
        const nextId = this.nodes.length;
        const wl = this.wasm.eda_aig_get_left(this.wasmHandle, nextId);
        const wr = this.wasm.eda_aig_get_right(this.wasmHandle, nextId);
        this.nodes.push({ kind: "and", left: wl, right: wr });
      }
      return lit;
    }

    if (a === AIG_FALSE || b === AIG_FALSE) return AIG_FALSE;
    if (a === AIG_TRUE) return b;
    if (b === AIG_TRUE) return a;
    if (a === b) return a;
    if (a === (b ^ 1)) return AIG_FALSE;

    const aId = a >>> 1;
    const aInv = a & 1;
    const bId = b >>> 1;
    const bInv = b & 1;
    const aNode = this.nodes[aId];
    const bNode = this.nodes[bId];
    const aIsAnd = aNode?.kind === "and";
    const bIsAnd = bNode?.kind === "and";
    const a0 = aIsAnd ? aNode.left : 0;
    const a1 = aIsAnd ? aNode.right : 0;
    const b0 = bIsAnd ? bNode.left : 0;
    const b1 = bIsAnd ? bNode.right : 0;

    // Brummayer-Biere 2-level AIG canonization (exact parity with WASM edaAigAndArena)
    if (aInv === 0 && aIsAnd) {
      if (b === a0 || b === a1) return a;
      if (b === (a0 ^ 1) || b === (a1 ^ 1)) return AIG_FALSE;
    }
    if (bInv === 0 && bIsAnd) {
      if (a === b0 || a === b1) return b;
      if (a === (b0 ^ 1) || a === (b1 ^ 1)) return AIG_FALSE;
    }
    if (aInv === 0 && bInv === 0 && aIsAnd && bIsAnd) {
      if (a0 === (b0 ^ 1) || a0 === (b1 ^ 1) || a1 === (b0 ^ 1) || a1 === (b1 ^ 1)) return AIG_FALSE;
      if (a0 === b0) return this.and(a0, this.and(a1, b1));
      if (a0 === b1) return this.and(a0, this.and(a1, b0));
      if (a1 === b0) return this.and(a1, this.and(a0, b1));
      if (a1 === b1) return this.and(a1, this.and(a0, b0));
    }
    if (bInv === 1 && bIsAnd) {
      if (a === b0) return this.and(a, b1 ^ 1);
      if (a === b1) return this.and(a, b0 ^ 1);
    }
    if (aInv === 1 && aIsAnd) {
      if (b === a0) return this.and(b, a1 ^ 1);
      if (b === a1) return this.and(b, a0 ^ 1);
    }
    if (aInv === 1 && bInv === 1 && aIsAnd && bIsAnd) {
      if ((a0 === b0 && a1 === (b1 ^ 1)) || (a0 === b1 && a1 === (b0 ^ 1))) return a0 ^ 1;
      if ((a1 === b0 && a0 === (b1 ^ 1)) || (a1 === b1 && a0 === (b0 ^ 1))) return a1 ^ 1;
    }

    this.ensureTsAndHashSynced();
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = `${lo}:${hi}`;
    const cached = this.andHash.get(key);
    if (cached !== undefined) return cached;

    const id = this.nodes.length;
    this.nodes.push({ kind: "and", left: lo, right: hi });
    const lit = id << 1;
    this.andHash.set(key, lit);
    return lit;
  }

  public not(a: AigLit): AigLit {
    return aigNot(a);
  }

  public or(a: AigLit, b: AigLit): AigLit {
    return aigNot(this.and(aigNot(a), aigNot(b)));
  }

  public nand(a: AigLit, b: AigLit): AigLit {
    return aigNot(this.and(a, b));
  }

  public nor(a: AigLit, b: AigLit): AigLit {
    return this.and(aigNot(a), aigNot(b));
  }

  public xor(a: AigLit, b: AigLit): AigLit {
    return this.or(this.and(a, aigNot(b)), this.and(aigNot(a), b));
  }

  public xnor(a: AigLit, b: AigLit): AigLit {
    return aigNot(this.xor(a, b));
  }

  public mux(sel: AigLit, whenTrue: AigLit, whenFalse: AigLit): AigLit {
    if (whenTrue === whenFalse) return whenTrue;
    if (sel === AIG_TRUE) return whenTrue;
    if (sel === AIG_FALSE) return whenFalse;
    if (whenTrue === AIG_TRUE && whenFalse === AIG_FALSE) return sel;
    if (whenTrue === AIG_FALSE && whenFalse === AIG_TRUE) return aigNot(sel);
    if (whenTrue === AIG_TRUE) return this.or(sel, whenFalse);
    if (whenFalse === AIG_FALSE) return this.and(sel, whenTrue);
    if (whenTrue === AIG_FALSE) return this.and(aigNot(sel), whenFalse);
    if (whenFalse === AIG_TRUE) return this.or(aigNot(sel), whenTrue);
    return this.or(this.and(sel, whenTrue), this.and(aigNot(sel), whenFalse));
  }

  /**
   * Compacts and optimizes reachable AIG logic into a fresh `AigGraph`:
   * preserves all primary inputs, latches, and outputs in deterministic order while
   * sweeping unreachable cones and applying 2-level algebraic + 4-input Shannon/XOR factoring.
   */
  public optimize(extraRoots?: AigLit[]): AigGraph {
    const sweep = this.sweepAndLevelize(extraRoots);
    const opt = new AigGraph({
      useWasm: this.isWasmBacked,
      initialCapacity: Math.max(64, sweep.liveCount + 16),
    });
    const litMap = new Int32Array(this.nodes.length);
    litMap[0] = AIG_FALSE;

    // Preserve primary input declaration order
    for (const [piName, oldLit] of this.primaryInputs) {
      const oldNode = this.nodes[oldLit >>> 1];
      const newLit = opt.addPrimaryInput(piName, oldNode?.kind === "pi" ? Boolean(oldNode.isLatchQ) : false);
      litMap[oldLit >>> 1] = newLit;
    }

    const remapLit = (oldLit: AigLit): AigLit => {
      const id = oldLit >>> 1;
      if (id === 0) return oldLit & 1;
      const mapped = litMap[id]!;
      return (oldLit & 1) !== 0 ? mapped ^ 1 : mapped;
    };

    for (let i = 0; i < sweep.topoOrder.length; i++) {
      const id = sweep.topoOrder[i]!;
      const node = this.nodes[id]!;
      if (node.kind === "and") {
        litMap[id] = opt.and(remapLit(node.left), remapLit(node.right));
      }
    }

    for (const out of this.outputs) {
      opt.addOutput(out.name, remapLit(out.lit));
    }
    for (const latch of this.latches) {
      opt.addLatch({
        name: latch.name,
        qLit: remapLit(latch.qLit),
        dLit: remapLit(latch.dLit),
        clockNet: latch.clockNet,
        resetNet: latch.resetNet,
        resetVal: latch.resetVal,
      });
    }
    if (extraRoots) {
      for (let i = 0; i < extraRoots.length; i++) {
        extraRoots[i] = remapLit(extraRoots[i]!);
      }
    }

    return opt;
  }

  /** Bitwise equality over LSB-first bit vectors. */
  public eq(aBits: readonly AigLit[], bBits: readonly AigLit[]): AigLit {
    const w = Math.max(aBits.length, bBits.length);
    let acc = AIG_TRUE;
    for (let i = 0; i < w; i++) {
      const a = aBits[i] ?? AIG_FALSE;
      const b = bBits[i] ?? AIG_FALSE;
      acc = this.and(acc, this.xnor(a, b));
    }
    return acc;
  }

  /** Ripple-carry addition over LSB-first bit vectors. */
  public add(aBits: readonly AigLit[], bBits: readonly AigLit[], cin: AigLit = AIG_FALSE): AigLit[] {
    const w = Math.max(aBits.length, bBits.length);
    const out: AigLit[] = new Array(w);
    let c = cin;
    for (let i = 0; i < w; i++) {
      const a = aBits[i] ?? AIG_FALSE;
      const b = bBits[i] ?? AIG_FALSE;
      const axb = this.xor(a, b);
      out[i] = this.xor(axb, c);
      c = this.or(this.and(a, b), this.and(c, axb));
    }
    return out;
  }

  /** Two's-complement subtraction `a - b` over LSB-first bit vectors. */
  public sub(aBits: readonly AigLit[], bBits: readonly AigLit[]): AigLit[] {
    const w = Math.max(aBits.length, bBits.length);
    const invB: AigLit[] = new Array(w);
    for (let i = 0; i < w; i++) {
      invB[i] = aigNot(bBits[i] ?? AIG_FALSE);
    }
    return this.add(aBits, invB, AIG_TRUE);
  }

  /** Two's-complement negation `-a` (`~a + 1`) over LSB-first bit vectors. */
  public neg(bits: readonly AigLit[]): AigLit[] {
    const w = bits.length;
    const out: AigLit[] = new Array(w);
    let c = AIG_TRUE;
    for (let i = 0; i < w; i++) {
      const inv = aigNot(bits[i] ?? AIG_FALSE);
      out[i] = this.xor(inv, c);
      c = this.and(inv, c);
    }
    return out;
  }

  /** Unsigned or two's-complement signed less-than comparison `a < b` over LSB-first bit vectors. */
  public lt(aBits: readonly AigLit[], bBits: readonly AigLit[], signed = false): AigLit {
    const w = Math.max(aBits.length, bBits.length, 1);
    const aSign = signed && aBits.length > 0 ? aBits[aBits.length - 1]! : AIG_FALSE;
    const bSign = signed && bBits.length > 0 ? bBits[bBits.length - 1]! : AIG_FALSE;
    let acc = AIG_FALSE;
    for (let i = 0; i < w; i++) {
      let ai = i < aBits.length ? aBits[i]! : aSign;
      let bi = i < bBits.length ? bBits[i]! : bSign;
      if (signed && i === w - 1) {
        ai = aigNot(ai);
        bi = aigNot(bi);
      }
      // lt_next = (~ai & bi) | ((~ai | bi) & acc)
      const notAi = aigNot(ai);
      const aLtB = this.and(notAi, bi);
      const aLeB = this.or(notAi, bi);
      acc = this.or(aLtB, this.and(aLeB, acc));
    }
    return acc;
  }

  /** Shared constant-fold + barrel-mux shifter used by `shl` and `shr`. */
  private shiftBits(
    bits: readonly AigLit[],
    amtBits: readonly AigLit[],
    dir: "left" | "right",
    arithSigned: boolean,
  ): AigLit[] {
    const w = Math.max(1, bits.length);
    let cur: AigLit[] = new Array(w);
    for (let i = 0; i < w; i++) cur[i] = bits[i] ?? AIG_FALSE;
    const fill = dir === "right" && arithSigned ? cur[w - 1]! : AIG_FALSE;

    let constAmt = 0;
    let isConst = true;
    for (let j = 0; j < amtBits.length; j++) {
      const b = amtBits[j]!;
      if (b !== AIG_FALSE && b !== AIG_TRUE) {
        isConst = false;
        break;
      }
      if (b === AIG_TRUE) {
        if (j < 30) constAmt += 1 << j;
        else constAmt = w;
      }
    }
    if (isConst) {
      if (constAmt >= w) return new Array<AigLit>(w).fill(fill);
      if (constAmt === 0) return cur;
      const out: AigLit[] = new Array(w);
      for (let i = 0; i < w; i++) {
        out[i] =
          dir === "left" ? (i >= constAmt ? cur[i - constAmt]! : fill) : i + constAmt < w ? cur[i + constAmt]! : fill;
      }
      return out;
    }

    let over = AIG_FALSE;
    for (let j = 0; j < amtBits.length; j++) {
      const sel = amtBits[j]!;
      if (sel === AIG_FALSE) continue;
      if (j >= 30 || 1 << j >= w) {
        over = this.or(over, sel);
        continue;
      }
      const step = 1 << j;
      const next: AigLit[] = new Array(w);
      for (let i = 0; i < w; i++) {
        const shifted = dir === "left" ? (i >= step ? cur[i - step]! : fill) : i + step < w ? cur[i + step]! : fill;
        next[i] = this.mux(sel, shifted, cur[i]!);
      }
      cur = next;
    }
    if (over !== AIG_FALSE) {
      cur = cur.map((b) => this.mux(over, fill, b));
    }
    return cur;
  }

  /** Logical left shift `bits << amtBits` (O(W) when `amtBits` is constant, O(W log W) barrel mux otherwise). */
  public shl(bits: readonly AigLit[], amtBits: readonly AigLit[]): AigLit[] {
    return this.shiftBits(bits, amtBits, "left", false);
  }

  /** Logical (`arithSigned=false`) or arithmetic (`arithSigned=true`) right shift `bits >> amtBits`. */
  public shr(bits: readonly AigLit[], amtBits: readonly AigLit[], arithSigned = false): AigLit[] {
    return this.shiftBits(bits, amtBits, "right", arithSigned);
  }

  /** Shift-and-add AIG multiplier over LSB-first bit vectors truncated to `max(aBits, bBits)` bits. */
  public mul(aBits: readonly AigLit[], bBits: readonly AigLit[]): AigLit[] {
    const w = Math.max(1, aBits.length, bBits.length);
    const acc: AigLit[] = new Array(w).fill(AIG_FALSE);
    for (let i = 0; i < w; i++) {
      const bi = bBits[i] ?? AIG_FALSE;
      if (bi === AIG_FALSE) continue;
      let c = AIG_FALSE;
      for (let k = i; k < w; k++) {
        const pp = this.and(aBits[k - i] ?? AIG_FALSE, bi);
        const a = acc[k]!;
        const axb = this.xor(a, pp);
        acc[k] = this.xor(axb, c);
        c = this.or(this.and(a, pp), this.and(c, axb));
      }
    }
    return acc;
  }

  /** Restoring combinational division and modulo `(a / b, a % b)` over LSB-first bit vectors. */
  public divMod(aBits: readonly AigLit[], bBits: readonly AigLit[], signed = false): { quot: AigLit[]; rem: AigLit[] } {
    const w = Math.max(1, aBits.length, bBits.length);
    const aNorm: AigLit[] = new Array(w);
    const bNorm: AigLit[] = new Array(w);
    const aExtBit = signed && aBits.length > 0 ? aBits[aBits.length - 1]! : AIG_FALSE;
    const bExtBit = signed && bBits.length > 0 ? bBits[bBits.length - 1]! : AIG_FALSE;
    for (let i = 0; i < w; i++) {
      aNorm[i] = i < aBits.length ? aBits[i]! : aExtBit;
      bNorm[i] = i < bBits.length ? bBits[i]! : bExtBit;
    }

    const muxVec = (sel: AigLit, tVec: readonly AigLit[], fVec: readonly AigLit[]): AigLit[] => {
      const out: AigLit[] = new Array(tVec.length);
      for (let i = 0; i < tVec.length; i++) {
        out[i] = this.mux(sel, tVec[i]!, fVec[i]!);
      }
      return out;
    };

    const aSign = signed ? aNorm[w - 1]! : AIG_FALSE;
    const bSign = signed ? bNorm[w - 1]! : AIG_FALSE;
    const absA = signed ? muxVec(aSign, this.neg(aNorm), aNorm) : aNorm;
    const absB = signed ? muxVec(bSign, this.neg(bNorm), bNorm) : bNorm;

    const dExt: AigLit[] = [...absB, AIG_FALSE];
    let r: AigLit[] = new Array(w).fill(AIG_FALSE);
    const uQuot: AigLit[] = new Array(w).fill(AIG_FALSE);

    for (let i = w - 1; i >= 0; i--) {
      const rNext: AigLit[] = [absA[i]!, ...r];
      const ge = aigNot(this.lt(rNext, dExt, false));
      const diff = this.sub(rNext, dExt);
      uQuot[i] = ge;
      const nextR: AigLit[] = new Array(w);
      for (let k = 0; k < w; k++) {
        nextR[k] = this.mux(ge, diff[k]!, rNext[k]!);
      }
      r = nextR;
    }

    let anyB = AIG_FALSE;
    for (let i = 0; i < w; i++) anyB = this.or(anyB, absB[i]!);

    const rawQuot = signed ? muxVec(this.xor(aSign, bSign), this.neg(uQuot), uQuot) : uQuot;
    const rawRem = signed ? muxVec(aSign, this.neg(r), r) : r;

    const quot = rawQuot.map((bit) => this.and(anyB, bit));
    const rem = rawRem.map((bit) => this.and(anyB, bit));
    return { quot, rem };
  }

  /**
   * Sweeps reachable combinational and latch cones from `outputs` and `latches`
   * and computes node combinational depth + topological post-order.
   */
  public sweepAndLevelize(extraRoots?: readonly AigLit[]): AigSweepResult {
    const nodeCount = this.nodes.length;
    const roots: number[] = [];
    for (let i = 0; i < this.outputs.length; i++) {
      roots.push(this.outputs[i]!.lit >>> 1);
    }
    for (let i = 0; i < this.latches.length; i++) {
      const latch = this.latches[i]!;
      roots.push(latch.dLit >>> 1);
      roots.push(latch.qLit >>> 1);
    }
    if (extraRoots) {
      for (let i = 0; i < extraRoots.length; i++) {
        roots.push(extraRoots[i]! >>> 1);
      }
    }

    if (roots.length === 0 || nodeCount <= 1) {
      return {
        liveMask: new Uint8Array(nodeCount),
        depth: new Int32Array(nodeCount),
        topoOrder: new Int32Array(0),
        liveCount: 0,
      };
    }

    const wasm = this.wasm;
    if (
      wasm &&
      this.wasmHandle > 0 &&
      wasm.eda_aig_sweep_and_levelize &&
      (typeof wasm.eda_aig_node_count !== "function" || wasm.eda_aig_node_count(this.wasmHandle) === nodeCount)
    ) {
      const numRoots = roots.length;
      const rootsAlloc = allocWasmBuffer(wasm, numRoots * 4);
      const liveMaskAlloc = allocWasmBuffer(wasm, nodeCount);
      const depthAlloc = allocWasmBuffer(wasm, nodeCount * 4);
      const topoAlloc = allocWasmBuffer(wasm, nodeCount * 4);

      try {
        if (rootsAlloc.ptr && liveMaskAlloc.ptr && depthAlloc.ptr && topoAlloc.ptr) {
          const rootsView = new Int32Array(wasm.memory.buffer, rootsAlloc.ptr, numRoots);
          for (let i = 0; i < numRoots; i++) {
            rootsView[i] = roots[i]!;
          }

          const liveCount = wasm.eda_aig_sweep_and_levelize(
            this.wasmHandle,
            rootsAlloc.ptr,
            numRoots,
            liveMaskAlloc.ptr,
            depthAlloc.ptr,
            topoAlloc.ptr,
          );

          if (liveCount >= 0) {
            const buf = wasm.memory.buffer;
            const liveMask = new Uint8Array(new Uint8Array(buf, liveMaskAlloc.ptr, nodeCount));
            const depth = new Int32Array(new Int32Array(buf, depthAlloc.ptr, nodeCount));
            const topoOrder = new Int32Array(new Int32Array(buf, topoAlloc.ptr, liveCount));
            return { liveMask, depth, topoOrder, liveCount };
          }
        }
      } finally {
        topoAlloc.free();
        depthAlloc.free();
        liveMaskAlloc.free();
        rootsAlloc.free();
      }
    }

    return this.sweepAndLevelizeTs(roots);
  }

  private sweepAndLevelizeTs(roots: readonly number[]): AigSweepResult {
    const nodeCount = this.nodes.length;
    const liveMask = new Uint8Array(nodeCount);
    const depth = new Int32Array(nodeCount);
    const topoBuf = new Int32Array(nodeCount);
    const state = new Uint8Array(nodeCount);
    const stackCap = nodeCount * 2 + 4;
    const stackId = new Int32Array(stackCap);
    const stackStage = new Uint8Array(stackCap);
    let topoCount = 0;

    for (let r = 0; r < roots.length; r++) {
      const rootId = roots[r]!;
      if (rootId <= 0 || rootId >= nodeCount) continue;
      if (state[rootId] !== 0) continue;

      stackId[0] = rootId;
      stackStage[0] = 0;
      let stackTop = 1;

      while (stackTop > 0) {
        const topIdx = stackTop - 1;
        const id = stackId[topIdx]!;
        const stage = stackStage[topIdx]!;

        if (stage === 0) {
          if (state[id] !== 0) {
            stackTop--;
            continue;
          }
          state[id] = 1;
          stackStage[topIdx] = 1;

          const node = this.nodes[id]!;
          if (node.kind === "and") {
            const leftId = node.left >>> 1;
            const rightId = node.right >>> 1;
            if (rightId > 0 && rightId < nodeCount && state[rightId] === 0) {
              stackId[stackTop] = rightId;
              stackStage[stackTop] = 0;
              stackTop++;
            }
            if (leftId > 0 && leftId < nodeCount && state[leftId] === 0) {
              stackId[stackTop] = leftId;
              stackStage[stackTop] = 0;
              stackTop++;
            }
          }
        } else {
          stackTop--;
          if (state[id] === 2) continue;
          state[id] = 2;

          let d = 0;
          const node = this.nodes[id]!;
          if (node.kind === "and") {
            const leftId = node.left >>> 1;
            const rightId = node.right >>> 1;
            const dl = leftId > 0 && leftId < nodeCount ? depth[leftId]! : 0;
            const dr = rightId > 0 && rightId < nodeCount ? depth[rightId]! : 0;
            d = (dl > dr ? dl : dr) + 1;
          }
          depth[id] = d;
          liveMask[id] = 1;
          topoBuf[topoCount++] = id;
        }
      }
    }

    return {
      liveMask,
      depth,
      topoOrder: topoBuf.slice(0, topoCount),
      liveCount: topoCount,
    };
  }
}
