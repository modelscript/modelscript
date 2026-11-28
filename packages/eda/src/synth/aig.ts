// SPDX-License-Identifier: AGPL-3.0-or-later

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

export class AigGraph {
  public readonly nodes: AigNode[] = [{ kind: "const0" }];
  public readonly primaryInputs = new Map<string, AigLit>();
  public readonly outputs: AigOutput[] = [];
  public readonly latches: AigLatch[] = [];
  private readonly andHash = new Map<string, AigLit>();

  public addPrimaryInput(name: string, isLatchQ = false): AigLit {
    const existing = this.primaryInputs.get(name);
    if (existing !== undefined) return existing;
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
    if (a === AIG_FALSE || b === AIG_FALSE) return AIG_FALSE;
    if (a === AIG_TRUE) return b;
    if (b === AIG_TRUE) return a;
    if (a === b) return a;
    if (a === (b ^ 1)) return AIG_FALSE;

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
    return this.or(this.and(sel, whenTrue), this.and(aigNot(sel), whenFalse));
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
}
