// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — ISO 80000 Dimensional Theory Oracle.
 *
 * Enforces dimensional homogeneity across physical quantities using 7-element
 * rational exponent vectors: [L, M, T, I, Θ, N, J]
 *   L: Length (m)
 *   M: Mass (kg)
 *   T: Time (s)
 *   I: Electric Current (A)
 *   Θ: Thermodynamic Temperature (K)
 *   N: Amount of Substance (mol)
 *   J: Luminous Intensity (cd)
 */

import type { ConflictClause, SharedEquality, TheoryLiteral, TheoryOracle } from "../theory_coordinator.js";
import { hasSharedEqualityWithLiteral, retainSharedEqualitiesWithoutLiteral } from "./retraction_utils.js";
import { UndoTrail } from "./undo_trail.js";

export type DimensionVector = [number, number, number, number, number, number, number];

export const DIMENSION_DIMENSIONLESS: DimensionVector = [0, 0, 0, 0, 0, 0, 0];
export const DIMENSION_LENGTH: DimensionVector = [1, 0, 0, 0, 0, 0, 0];
export const DIMENSION_MASS: DimensionVector = [0, 1, 0, 0, 0, 0, 0];
export const DIMENSION_TIME: DimensionVector = [0, 0, 1, 0, 0, 0, 0];
export const DIMENSION_CURRENT: DimensionVector = [0, 0, 0, 1, 0, 0, 0];
export const DIMENSION_TEMPERATURE: DimensionVector = [0, 0, 0, 0, 1, 0, 0];
export const DIMENSION_AMOUNT: DimensionVector = [0, 0, 0, 0, 0, 1, 0];
export const DIMENSION_LUMINOUS: DimensionVector = [0, 0, 0, 0, 0, 0, 1];

// Derived SI dimensions
export const DIMENSION_FORCE: DimensionVector = [1, 1, -2, 0, 0, 0, 0]; // N = kg*m/s^2
export const DIMENSION_PRESSURE: DimensionVector = [-1, 1, -2, 0, 0, 0, 0]; // Pa = N/m^2
export const DIMENSION_ENERGY: DimensionVector = [2, 1, -2, 0, 0, 0, 0]; // J = N*m
export const DIMENSION_POWER: DimensionVector = [2, 1, -3, 0, 0, 0, 0]; // W = J/s
export const DIMENSION_VOLTAGE: DimensionVector = [2, 1, -3, -1, 0, 0, 0]; // V = W/A
export const DIMENSION_VELOCITY: DimensionVector = [1, 0, -1, 0, 0, 0, 0]; // m/s
export const DIMENSION_ACCELERATION: DimensionVector = [1, 0, -2, 0, 0, 0, 0]; // m/s^2

export const STANDARD_UNITS: Record<string, DimensionVector> = {
  m: DIMENSION_LENGTH,
  meter: DIMENSION_LENGTH,
  kg: DIMENSION_MASS,
  kilogram: DIMENSION_MASS,
  s: DIMENSION_TIME,
  second: DIMENSION_TIME,
  A: DIMENSION_CURRENT,
  ampere: DIMENSION_CURRENT,
  K: DIMENSION_TEMPERATURE,
  kelvin: DIMENSION_TEMPERATURE,
  mol: DIMENSION_AMOUNT,
  mole: DIMENSION_AMOUNT,
  cd: DIMENSION_LUMINOUS,
  candela: DIMENSION_LUMINOUS,
  N: DIMENSION_FORCE,
  newton: DIMENSION_FORCE,
  Pa: DIMENSION_PRESSURE,
  pascal: DIMENSION_PRESSURE,
  J: DIMENSION_ENERGY,
  joule: DIMENSION_ENERGY,
  W: DIMENSION_POWER,
  watt: DIMENSION_POWER,
  V: DIMENSION_VOLTAGE,
  volt: DIMENSION_VOLTAGE,
  "m/s": DIMENSION_VELOCITY,
  "m/s2": DIMENSION_ACCELERATION,
  "m/s^2": DIMENSION_ACCELERATION,
  rad: DIMENSION_DIMENSIONLESS,
  deg: DIMENSION_DIMENSIONLESS,
  unitless: DIMENSION_DIMENSIONLESS,
};

export function areDimensionsEqual(a: DimensionVector, b: DimensionVector): boolean {
  for (let i = 0; i < 7; i++) {
    if (Math.abs(a[i]! - b[i]!) > 1e-6) return false;
  }
  return true;
}

export function formatDimension(d: DimensionVector): string {
  const symbols = ["L", "M", "T", "I", "Θ", "N", "J"];
  const parts: string[] = [];
  for (let i = 0; i < 7; i++) {
    const p = d[i]!;
    if (p !== 0) {
      parts.push(p === 1 ? symbols[i]! : `${symbols[i]}^${p}`);
    }
  }
  return parts.length === 0 ? "1 (Dimensionless)" : `[${parts.join(" · ")}]`;
}

export class DimensionalTheoryOracle implements TheoryOracle {
  public readonly name = "DimensionalTheoryOracle";
  public readonly domain = "constraint" as const;

  private varDimensions = new Map<string, DimensionVector>();
  private assertedLiterals = new Map<number, TheoryLiteral>();
  private aliases = new Map<string, string>();
  private aliasJustifications = new Map<string, Set<number>>();
  private pendingOps: { kind: "mult" | "div"; res: string; a: string; b: string; litId: number }[] = [];
  private sharedEqualities: SharedEquality[] = [];
  private trail = new UndoTrail();

  constructor() {
    this.reset();
  }

  public reset(): void {
    this.varDimensions.clear();
    this.assertedLiterals.clear();
    this.aliases.clear();
    this.aliasJustifications.clear();
    this.pendingOps = [];
    this.sharedEqualities = [];
    this.trail.reset();
  }

  public hasActiveState(): boolean {
    return this.varDimensions.size > 0 || this.pendingOps.length > 0;
  }

  public pushLevel(): void {
    this.trail.pushLevel();
  }

  public popLevel(): void {
    this.trail.popLevel();
  }

  private getCanonicalVar(v: string): string {
    let curr = v;
    const visited = new Set<string>();
    while (true) {
      const parent = this.aliases.get(curr);
      if (!parent || parent === curr || visited.has(curr)) {
        break;
      }
      visited.add(curr);
      curr = parent;
    }
    const root = curr;
    if (this.aliases.get(root) !== root) {
      this.trail.mapSet(this.aliases, root, root);
    }
    let node = v;
    const compressVisited = new Set<string>();
    while (node !== root && !compressVisited.has(node)) {
      compressVisited.add(node);
      const next = this.aliases.get(node);
      if (next !== root) {
        this.trail.mapSet(this.aliases, node, root);
      }
      if (!next || next === node) break;
      node = next;
    }
    return root;
  }

  private resolveDimension(spec: DimensionVector | string): DimensionVector | null {
    if (Array.isArray(spec) && spec.length === 7) {
      return spec as DimensionVector;
    }
    if (typeof spec === "string" && STANDARD_UNITS[spec]) {
      return STANDARD_UNITS[spec]!;
    }
    return null;
  }

  public getDimension(varName: string): DimensionVector | undefined {
    const root = this.getCanonicalVar(varName);
    return this.varDimensions.get(root);
  }

  private drainPendingOps(): void {
    let progress = true;
    let passes = 0;
    const maxPasses = Math.max(10, this.pendingOps.length * 2);
    while (progress && passes++ < maxPasses) {
      progress = false;
      const remaining: typeof this.pendingOps = [];
      for (const op of this.pendingOps) {
        const dimA = this.getDimension(op.a);
        const dimB = this.getDimension(op.b);
        if (op.kind === "mult") {
          if (dimA && dimB) {
            const resDim: DimensionVector = [
              dimA[0] + dimB[0],
              dimA[1] + dimB[1],
              dimA[2] + dimB[2],
              dimA[3] + dimB[3],
              dimA[4] + dimB[4],
              dimA[5] + dimB[5],
              dimA[6] + dimB[6],
            ];
            this.trail.mapSet(this.varDimensions, this.getCanonicalVar(op.res), resDim);
            progress = true;
          } else {
            remaining.push(op);
          }
        } else if (op.kind === "div") {
          if (dimA && dimB) {
            const resDim: DimensionVector = [
              dimA[0] - dimB[0],
              dimA[1] - dimB[1],
              dimA[2] - dimB[2],
              dimA[3] - dimB[3],
              dimA[4] - dimB[4],
              dimA[5] - dimB[5],
              dimA[6] - dimB[6],
            ];
            this.trail.mapSet(this.varDimensions, this.getCanonicalVar(op.res), resDim);
            progress = true;
          } else {
            remaining.push(op);
          }
        }
      }
      if (progress) {
        const prevOps = this.pendingOps;
        this.trail.record(() => {
          this.pendingOps = prevOps;
        });
        this.pendingOps = remaining;
      }
    }
  }

  public assertLiteral(lit: TheoryLiteral): boolean {
    this.trail.mapSet(this.assertedLiterals, lit.id, lit);
    const { predicate, args } = lit;

    switch (predicate) {
      case "dimension": {
        const [varName, dimSpec] = args as [string, DimensionVector | string];
        const dim = this.resolveDimension(dimSpec);
        if (dim) {
          const canon = this.getCanonicalVar(varName);
          this.trail.mapSet(this.varDimensions, canon, dim);
          this.drainPendingOps();
        }
        break;
      }
      case "dimensionMult": {
        // varRes = varA * varB => dim(varRes) = dim(varA) + dim(varB)
        const [varRes, varA, varB] = args as [string, string, string];
        const dimA = this.getDimension(varA);
        const dimB = this.getDimension(varB);
        if (dimA && dimB) {
          const resDim: DimensionVector = [
            dimA[0] + dimB[0],
            dimA[1] + dimB[1],
            dimA[2] + dimB[2],
            dimA[3] + dimB[3],
            dimA[4] + dimB[4],
            dimA[5] + dimB[5],
            dimA[6] + dimB[6],
          ];
          this.trail.mapSet(this.varDimensions, this.getCanonicalVar(varRes), resDim);
        } else {
          this.trail.arrayPush(this.pendingOps, { kind: "mult", res: varRes, a: varA, b: varB, litId: lit.id });
        }
        this.drainPendingOps();
        break;
      }
      case "dimensionDiv": {
        // varRes = varA / varB => dim(varRes) = dim(varA) - dim(varB)
        const [varRes, varA, varB] = args as [string, string, string];
        const dimA = this.getDimension(varA);
        const dimB = this.getDimension(varB);
        if (dimA && dimB) {
          const resDim: DimensionVector = [
            dimA[0] - dimB[0],
            dimA[1] - dimB[1],
            dimA[2] - dimB[2],
            dimA[3] - dimB[3],
            dimA[4] - dimB[4],
            dimA[5] - dimB[5],
            dimA[6] - dimB[6],
          ];
          this.trail.mapSet(this.varDimensions, this.getCanonicalVar(varRes), resDim);
        } else {
          this.trail.arrayPush(this.pendingOps, { kind: "div", res: varRes, a: varA, b: varB, litId: lit.id });
        }
        this.drainPendingOps();
        break;
      }
      case "equal": {
        const [rawA, rawB] = args as [string, string];
        const varA = rawA.startsWith("-") ? rawA.slice(1) : rawA;
        const varB = rawB.startsWith("-") ? rawB.slice(1) : rawB;
        const rootA = this.getCanonicalVar(varA);
        const rootB = this.getCanonicalVar(varB);
        if (rootA !== rootB) {
          this.trail.mapSet(this.aliases, rootA, rootB);
          const finalRoot = this.getCanonicalVar(rootB);
          let targetSet = this.aliasJustifications.get(finalRoot);
          if (!targetSet) {
            targetSet = new Set();
            this.trail.mapSet(this.aliasJustifications, finalRoot, targetSet);
          }
          this.trail.setAdd(targetSet, lit.id);
          const jA = this.aliasJustifications.get(rootA);
          if (jA && jA !== targetSet) {
            for (const j of jA) this.trail.setAdd(targetSet, j);
          }
          const jB = this.aliasJustifications.get(rootB);
          if (jB && jB !== targetSet) {
            for (const j of jB) this.trail.setAdd(targetSet, j);
          }
        }
        this.drainPendingOps();
        break;
      }
    }

    return true;
  }

  public retractLiteral(litId: number): void {
    const hasShared = hasSharedEqualityWithLiteral(this.sharedEqualities, litId);
    if (!this.assertedLiterals.has(litId) && !hasShared) return;
    this.assertedLiterals.delete(litId);
    const savedDepth = this.trail.depth;
    const remaining = Array.from(this.assertedLiterals.values());
    const savedShared = retainSharedEqualitiesWithoutLiteral(this.sharedEqualities, litId);
    this.reset();
    for (const lit of remaining) {
      this.assertLiteral(lit);
    }
    for (const eq of savedShared) {
      this.onSharedEquality(eq);
    }
    for (let i = 0; i < savedDepth; i++) {
      this.trail.pushLevel();
    }
  }

  public checkSat(): { isSat: boolean; conflict?: ConflictClause | undefined } {
    // Check that all aliased variables share the identical dimension (O(V) using root map)
    const rootDims = new Map<string, { varName: string; dim: DimensionVector }>();
    for (const [varA, dimA] of this.varDimensions.entries()) {
      const rootA = this.getCanonicalVar(varA);
      const existing = rootDims.get(rootA);
      if (!existing) {
        rootDims.set(rootA, { varName: varA, dim: dimA });
      } else if (!areDimensionsEqual(dimA, existing.dim)) {
        const varB = existing.varName;
        const culprits = Array.from(this.assertedLiterals.values()).filter(
          (l) => l.args.includes(varA) || l.args.includes(varB),
        );
        const culpritIds = new Set(culprits.map((c) => c.id));

        // Collect all literal IDs contributing to the unification of varA and varB
        const rootJusts = new Set<number>();
        const jRoot = this.aliasJustifications.get(rootA);
        if (jRoot) {
          for (const id of jRoot) rootJusts.add(id);
        }
        for (const [v, r] of this.aliases) {
          if (this.getCanonicalVar(r) === rootA) {
            const jV = this.aliasJustifications.get(v);
            if (jV) {
              for (const id of jV) rootJusts.add(id);
            }
          }
        }

        for (const jId of rootJusts) {
          if (!culpritIds.has(jId)) {
            const lit = this.assertedLiterals.get(jId);
            if (lit) {
              culprits.push(lit);
              culpritIds.add(jId);
            } else {
              culprits.push({
                id: jId,
                predicate: "crossTheoryAntecedent",
                args: [varA, varB],
                isNegated: false,
              });
              culpritIds.add(jId);
            }
          }
        }

        return {
          isSat: false,
          conflict: {
            literals: culprits,
            explanation: `Dimensional Inconsistency (ISO 80000): Variable '${varA}' has dimension ${formatDimension(dimA)}, but is unified with '${varB}' of incompatible dimension ${formatDimension(existing.dim)}.`,
            culpritEntities: [varA, varB],
            theoryName: this.name,
          },
        };
      }
    }

    return { isSat: true };
  }

  public propagateEqualities(): SharedEquality[] {
    return [];
  }

  public onSharedEquality(eq: SharedEquality): void {
    this.trail.arrayPush(this.sharedEqualities, eq);
    const cleanA = eq.varA.startsWith("-") ? eq.varA.slice(1) : eq.varA;
    const cleanB = eq.varB.startsWith("-") ? eq.varB.slice(1) : eq.varB;
    const rootA = this.getCanonicalVar(cleanA);
    const rootB = this.getCanonicalVar(cleanB);
    const justs = eq.justifications ?? eq.justification ?? [];
    if (rootA !== rootB) {
      this.trail.mapSet(this.aliases, rootA, rootB);
    }
    const finalRoot = this.getCanonicalVar(rootB);
    let targetSet = this.aliasJustifications.get(finalRoot);
    if (!targetSet) {
      targetSet = new Set();
      this.trail.mapSet(this.aliasJustifications, finalRoot, targetSet);
    }
    for (const j of justs) {
      this.trail.setAdd(targetSet, j);
    }
    const jA = this.aliasJustifications.get(rootA);
    if (jA && jA !== targetSet) {
      for (const j of jA) this.trail.setAdd(targetSet, j);
    }
    const jB = this.aliasJustifications.get(rootB);
    if (jB && jB !== targetSet) {
      for (const j of jB) this.trail.setAdd(targetSet, j);
    }
    this.drainPendingOps();
  }
}
