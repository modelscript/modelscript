// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Affine Maps (`LMap`) and Piecewise Linear Maps (`PWLMap`) over `SBGSet` domains.
 */

import { MultiInterval, SBGInterval } from "./intervals.js";
import { SBGSet } from "./set.js";

/**
 * $d$-dimensional component-wise affine map $f(\vec{x}) = \vec{g} \odot \vec{x} + \vec{o}$
 * (`LMapImp1` in `SBGraphs_graph_definition.h`).
 * When `gain[i] === 0`, the $i$-th coordinate is mapped to the constant `offset[i]`.
 */
export class LMap {
  public readonly gain: readonly number[];
  public readonly offset: readonly number[];

  constructor(gain: readonly number[], offset: readonly number[]) {
    this.gain = gain;
    this.offset = offset;
  }

  static identity(dims = 1): LMap {
    return new LMap(new Array(dims).fill(1), new Array(dims).fill(0));
  }

  static constant(pt: readonly number[]): LMap {
    return new LMap(new Array(pt.length).fill(0), [...pt]);
  }

  arity(): number {
    return this.gain.length;
  }

  apply(pt: readonly number[]): number[] {
    return pt.map((v, i) => (this.gain[i] ?? 1) * v + (this.offset[i] ?? 0));
  }

  equals(other: LMap): boolean {
    if (this.gain.length !== other.gain.length) return false;
    for (let i = 0; i < this.gain.length; i++) {
      if (this.gain[i] !== other.gain[i] || this.offset[i] !== other.offset[i]) return false;
    }
    return true;
  }

  /** Forward image of a `MultiInterval` under this affine map. */
  imageMDI(mdi: MultiInterval): MultiInterval {
    if (mdi.isEmpty()) return mdi;
    const out: SBGInterval[] = [];
    for (let d = 0; d < mdi.intervals.length; d++) {
      const g = this.gain[d] ?? 1;
      const o = this.offset[d] ?? 0;
      const iv = mdi.intervals[d]!;
      if (g === 0) {
        out.push(new SBGInterval(o, 1, o));
      } else {
        out.push(iv.scale(g).offset(o));
      }
    }
    return new MultiInterval(out);
  }

  /**
   * Pre-image of a target `MultiInterval` $Y$ restricted to a domain `MultiInterval` $D$:
   * $\{ \vec{x} \in D \mid f(\vec{x}) \in Y \}$.
   */
  preImageMDI(domainMdi: MultiInterval, targetMdi: MultiInterval): MultiInterval {
    if (domainMdi.isEmpty() || targetMdi.isEmpty()) {
      return new MultiInterval(domainMdi.intervals.map(() => SBGInterval.empty()));
    }
    const out: SBGInterval[] = [];
    for (let d = 0; d < domainMdi.intervals.length; d++) {
      const g = this.gain[d] ?? 1;
      const o = this.offset[d] ?? 0;
      const domIv = domainMdi.intervals[d]!;
      const tgtIv = targetMdi.intervals[d]!;
      if (g === 0) {
        if (!tgtIv.isIn(o)) {
          return new MultiInterval(domainMdi.intervals.map(() => SBGInterval.empty()));
        }
        out.push(domIv);
      } else {
        // We need x in domIv such that g * x + o in tgtIv.
        // Map domIv forward, intersect with tgtIv, then map back via (y - o) / g
        const fwdDom = domIv.scale(g).offset(o);
        const common = fwdDom.cap(tgtIv);
        if (common.isEmpty()) {
          return new MultiInterval(domainMdi.intervals.map(() => SBGInterval.empty()));
        }
        const yLo = g > 0 ? common.lo : common.hi;
        const yHi = g > 0 ? common.hi : common.lo;
        const xLo = Math.trunc((yLo - o) / g);
        const xHi = Math.trunc((yHi - o) / g);
        const xStep = Math.max(1, Math.trunc(common.step / Math.abs(g)));
        out.push(new SBGInterval(Math.min(xLo, xHi), xStep, Math.max(xLo, xHi)).cap(domIv));
      }
    }
    return new MultiInterval(out);
  }

  /** Composition $(this \circ other)(\vec{x}) = this(other(\vec{x}))$. */
  compose(other: LMap): LMap {
    const g: number[] = [];
    const o: number[] = [];
    for (let d = 0; d < this.gain.length; d++) {
      const g1 = this.gain[d] ?? 1;
      const o1 = this.offset[d] ?? 0;
      const g2 = other.gain[d] ?? 1;
      const o2 = other.offset[d] ?? 0;
      g.push(g1 * g2);
      o.push(g1 * o2 + o1);
    }
    return new LMap(g, o);
  }
}

export interface PWLMapPiece {
  readonly dom: SBGSet;
  readonly map: LMap;
}

/**
 * Piecewise Linear Map (`PWLMapImp1` in `SBGraphs_graph_definition.h`), mapping
 * mutually disjoint `SBGSet` domains via `LMap` affine transformations.
 */
export class PWLMap {
  public readonly pieces: readonly PWLMapPiece[];

  constructor(pieces: readonly PWLMapPiece[] = []) {
    const normalized: PWLMapPiece[] = [];
    let covered = SBGSet.empty();
    for (const p of pieces) {
      const rem = p.dom.diff(covered);
      if (rem.isEmpty()) continue;
      covered = covered.cup(rem);
      // Merge with existing piece if they share the exact same LMap, or if one is a singleton
      // whose image agrees with an existing constant LMap
      const existingIdx = normalized.findIndex((e) => {
        if (e.map.equals(p.map)) return true;
        if (rem.size() === 1 && e.map.gain.every((g) => g === 0)) {
          const pt = rem.minElem()!;
          const v1 = p.map.apply(pt);
          const v2 = e.map.apply(pt);
          return v1.every((val, idx) => val === v2[idx]);
        }
        if (e.dom.size() === 1 && p.map.gain.every((g) => g === 0)) {
          const pt = e.dom.minElem()!;
          const v1 = e.map.apply(pt);
          const v2 = p.map.apply(pt);
          return v1.every((val, idx) => val === v2[idx]);
        }
        return false;
      });
      if (existingIdx >= 0) {
        const chosenMap = normalized[existingIdx]!.map.gain.every((g) => g === 0)
          ? normalized[existingIdx]!.map
          : p.map;
        normalized[existingIdx] = {
          dom: normalized[existingIdx]!.dom.cup(rem),
          map: chosenMap,
        };
      } else {
        normalized.push({ dom: rem, map: p.map });
      }
    }
    this.pieces = normalized;
  }

  static empty(): PWLMap {
    return new PWLMap([]);
  }

  static identity(dom: SBGSet): PWLMap {
    if (dom.isEmpty()) return PWLMap.empty();
    return new PWLMap([{ dom, map: LMap.identity(dom.arity()) }]);
  }

  isEmpty(): boolean {
    return this.pieces.length === 0;
  }

  /** Full domain $\bigcup_i D_i$ of this piecewise map. */
  dom(): SBGSet {
    let d = SBGSet.empty();
    for (const p of this.pieces) d = d.cup(p.dom);
    return d;
  }

  /** Evaluates the map on a single lattice point `pt`, or returns `null` if outside `dom()`. */
  apply(pt: readonly number[]): number[] | null {
    for (const p of this.pieces) {
      if (p.dom.isIn(pt)) return p.map.apply(pt);
    }
    return null;
  }

  /** Restriction $f|_{subDom}$. */
  restrictMap(subDom: SBGSet): PWLMap {
    if (subDom.isEmpty() || this.isEmpty()) return PWLMap.empty();
    const out: PWLMapPiece[] = [];
    for (const p of this.pieces) {
      const d = p.dom.cap(subDom);
      if (!d.isEmpty()) out.push({ dom: d, map: p.map });
    }
    return new PWLMap(out);
  }

  /** Forward image $f(subDom)$ (or $f(\text{dom}(f))$ when `subDom` is omitted). */
  image(subDom?: SBGSet): SBGSet {
    const target = subDom ? this.restrictMap(subDom) : this;
    const outAtoms: MultiInterval[] = [];
    for (const p of target.pieces) {
      for (const atom of p.dom.atoms) {
        const img = p.map.imageMDI(atom);
        if (!img.isEmpty()) outAtoms.push(img);
      }
    }
    return new SBGSet(outAtoms);
  }

  /** Pre-image $f^{-1}(targetSet) = \{ x \in \text{dom}(f) \mid f(x) \in targetSet \}$. */
  preImage(targetSet: SBGSet): SBGSet {
    if (targetSet.isEmpty() || this.isEmpty()) return SBGSet.empty();
    const outAtoms: MultiInterval[] = [];
    for (const p of this.pieces) {
      for (const domAtom of p.dom.atoms) {
        for (const tgtAtom of targetSet.atoms) {
          const pre = p.map.preImageMDI(domAtom, tgtAtom);
          if (!pre.isEmpty()) outAtoms.push(pre);
        }
      }
    }
    return new SBGSet(outAtoms);
  }

  /** Override combination $f_1 \sqcup f_2$: applies `this` on `this.dom()` and `other` on `other.dom() \setminus this.dom()`. */
  combine(other: PWLMap): PWLMap {
    if (this.isEmpty()) return other;
    if (other.isEmpty()) return this;
    return new PWLMap([...this.pieces, ...other.pieces]);
  }

  /** Composition $(this \circ other)(x) = this(other(x))$. */
  compPW(other: PWLMap): PWLMap {
    if (this.isEmpty() || other.isEmpty()) return PWLMap.empty();
    const out: PWLMapPiece[] = [];
    for (const p2 of other.pieces) {
      for (const atom2 of p2.dom.atoms) {
        const img2 = p2.map.imageMDI(atom2);
        const imgSet = new SBGSet([img2]);
        for (const p1 of this.pieces) {
          const overlap = p1.dom.cap(imgSet);
          if (overlap.isEmpty()) continue;
          for (const ovAtom of overlap.atoms) {
            const subDom = p2.map.preImageMDI(atom2, ovAtom);
            if (!subDom.isEmpty()) {
              out.push({
                dom: new SBGSet([subDom]),
                map: p1.map.compose(p2.map),
              });
            }
          }
        }
      }
    }
    return new PWLMap(out);
  }

  /**
   * Pseudo-inverse `minInv(subDom)`: for each atom in `image(subDom)`, maps its image points
   * back to their minimum pre-image elements (`PWLMapImp1::minInv`).
   */
  minInv(subDom?: SBGSet): PWLMap {
    const restricted = subDom ? this.restrictMap(subDom) : this;
    const out: PWLMapPiece[] = [];
    let coveredImg = SBGSet.empty();

    for (const p of restricted.pieces) {
      for (const domAtom of p.dom.atoms) {
        const imgAtom = p.map.imageMDI(domAtom);
        const newImg = new SBGSet([imgAtom]).diff(coveredImg);
        if (newImg.isEmpty()) continue;
        coveredImg = coveredImg.cup(newImg);

        // Check if map is invertible on all coordinates (gain[d] === ±1)
        const isBijective = p.map.gain.every((g) => Math.abs(g) === 1);
        if (isBijective) {
          // Exact inverse: x = g * (y - o) = g*y - g*o since g = ±1
          const invGain = p.map.gain.map((g) => g);
          const invOffset = p.map.gain.map((g, idx) => -g * (p.map.offset[idx] ?? 0));
          out.push({ dom: newImg, map: new LMap(invGain, invOffset) });
        } else {
          const minPt = domAtom.minElem();
          if (minPt) {
            out.push({ dom: newImg, map: LMap.constant(minPt) });
          }
        }
      }
    }
    return new PWLMap(out);
  }

  /** Subset of domain where `this(x) === other(x)` (`PWLMapImp1::equalImage`). */
  equalImage(other: PWLMap): SBGSet {
    const commonDom = this.dom().cap(other.dom());
    if (commonDom.isEmpty()) return SBGSet.empty();
    const outAtoms: MultiInterval[] = [];
    for (const p1 of this.pieces) {
      for (const p2 of other.pieces) {
        const shared = p1.dom.cap(p2.dom);
        if (shared.isEmpty()) continue;
        if (p1.map.equals(p2.map)) {
          outAtoms.push(...shared.atoms);
        } else {
          // Check point-by-point on small atoms or solve g1*x + o1 = g2*x + o2
          for (const atom of shared.atoms) {
            const fixedIntervals: SBGInterval[] = [];
            let empty = false;
            for (let d = 0; d < atom.intervals.length; d++) {
              const g1 = p1.map.gain[d] ?? 1;
              const o1 = p1.map.offset[d] ?? 0;
              const g2 = p2.map.gain[d] ?? 1;
              const o2 = p2.map.offset[d] ?? 0;
              const iv = atom.intervals[d]!;
              if (g1 === g2) {
                if (o1 !== o2) {
                  empty = true;
                  break;
                }
                fixedIntervals.push(iv);
              } else {
                const dg = g1 - g2;
                const doff = o2 - o1;
                if (doff % dg !== 0) {
                  empty = true;
                  break;
                }
                const xSol = Math.trunc(doff / dg);
                if (!iv.isIn(xSol)) {
                  empty = true;
                  break;
                }
                fixedIntervals.push(new SBGInterval(xSol, 1, xSol));
              }
            }
            if (!empty) {
              outAtoms.push(new MultiInterval(fixedIntervals));
            }
          }
        }
      }
    }
    return new SBGSet(outAtoms);
  }

  /**
   * Maps every atom in `this.dom()` to the constant minimum representative of its image
   * under `other` (`PWLMapImp1::offsetDom`).
   */
  offsetDom(other: PWLMap): PWLMap {
    const out: PWLMapPiece[] = [];
    for (const p of this.pieces) {
      for (const atom of p.dom.atoms) {
        const atomSet = new SBGSet([atom]);
        const img = other.image(atomSet);
        const minPt = img.minElem();
        if (minPt) {
          out.push({ dom: atomSet, map: LMap.constant(minPt) });
        }
      }
    }
    return new PWLMap(out);
  }

  /**
   * Computes the transitive closure fixed point $\lim_{k \to \infty} f^k$ (`PWLMapImp1::mapInf`).
   * For step maps $x \mapsto x \pm s$ within a finite domain, projects directly to the terminal
   * boundary element of each atom in $O(1)$ iterations, and iterates composition up to `maxIters`.
   */
  mapInf(maxIters = 32): PWLMap {
    let curr = new PWLMap(
      this.pieces.flatMap((p) => {
        // Accelerate translation pieces (gain === 1, offset !== 0) that stay inside the same atom
        const isTranslation = p.map.gain.every((g) => g === 1) && p.map.offset.some((o) => o !== 0);
        if (!isTranslation) return [p];
        const accelerated: PWLMapPiece[] = [];
        for (const atom of p.dom.atoms) {
          // If 1D translation x -> x - s on [lo, s, hi] where lo-s is mapped to itself or outside
          if (atom.arity() === 1) {
            const iv = atom.intervals[0]!;
            const off = p.map.offset[0] ?? 0;
            if (off < 0 && Math.abs(off) === iv.step) {
              const target = iv.lo + off;
              const finalVal = this.dom().isIn([target]) ? target : iv.lo;
              accelerated.push({
                dom: new SBGSet([atom]),
                map: LMap.constant([finalVal]),
              });
              continue;
            }
          }
          accelerated.push({ dom: new SBGSet([atom]), map: p.map });
        }
        return accelerated;
      }),
    );

    for (let iter = 0; iter < maxIters; iter++) {
      const next = curr.compPW(curr).combine(curr);
      if (next.equalImage(curr).equals(curr.dom())) {
        return next;
      }
      curr = next;
    }
    return curr;
  }

  equals(other: PWLMap): boolean {
    return this.dom().equals(other.dom()) && this.equalImage(other).equals(this.dom());
  }
}
