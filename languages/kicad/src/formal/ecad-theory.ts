// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Nelson-Oppen ECAD Theory Oracle & 8-Corner Formal Board Verifier.
 *
 * Bridges KiCad PCB geometry, dielectric stackups, RLGC parasitics, adjacent-trace
 * crosstalk, IPC-2221 ampacity, and differential-pair skew into the
 * `SemanticTheoryCoordinator` Nelson-Oppen bus (`KiCadEcadTheoryOracle`), evaluates
 * 8-corner manufacturing tolerances, synthesizes concrete parameter repairs, and
 * emits a tamper-evident `DigitalThreadProofManifest`.
 */

import {
  type ConflictClause,
  type CoordinatorSatResult,
  type DigitalThreadProofManifest,
  ProofManifestGenerator,
  type ProofManifestItem,
  SemanticTheoryCoordinator,
  type SharedEquality,
  type TheoryDomain,
  type TheoryLiteral,
  type TheoryOracle,
  UndoTrail,
} from "@modelscript/runtime";
import { checkKiCadDiffPairSkew } from "../lints/index.js";
import {
  computeDiffPairImpedance,
  computeIpc2221Ampacity,
  computeTraceImpedance,
  extractAdjacentTraceCoupling,
  extractBoardParasitics,
  isGroundNet,
} from "../parasitics.js";
import type { KiCadBoard } from "../types.js";

export interface KiCadFormalSpec {
  targetZ0Ohm?: number;
  z0TolOhm?: number;
  diffZ0TargetOhm?: number;
  maxSkewMm?: number;
  maxCrosstalkNext?: number;
  netCurrentsA?: Record<string, number>;
  defaultSignalCurrentA?: number;
  tempRiseC?: number;
  erTolFrac?: number;
  widthTolMm?: number;
  heightTolFrac?: number;
  targetNets?: string[];
}

export interface KiCadCornerCertificate {
  net: string;
  layer: string;
  nominalZ0Ohm: number;
  z0MinOhm: number;
  z0MaxOhm: number;
  maxCurrentMinA: number;
  nominalCurrentA: number;
  ampacitySatisfied: boolean;
  z0Satisfied: boolean;
  crosstalkMaxNext: number;
  crosstalkSatisfied: boolean;
  certified: boolean;
}

export interface KiCadParameterRepair {
  target: string;
  kind: "trace_width" | "trace_spacing" | "diff_pair_length" | "ampacity_width";
  currentValue: number;
  suggestedValue: number;
  unit: "mm";
  rationale: string;
}

export interface KiCadFormalVerificationReport {
  sat: boolean;
  coordinatorResult: CoordinatorSatResult;
  certificates: KiCadCornerCertificate[];
  repairs: KiCadParameterRepair[];
  skewDiagnosticsCount: number;
  proofManifest: DigitalThreadProofManifest;
  summary: string;
}

export interface EcadZ0Constraint {
  litId: number;
  net: string;
  layer?: string;
  varName: string;
  z0MinOhm?: number;
  z0MaxOhm?: number;
  targetZ0Ohm: number;
  z0TolOhm: number;
  minAllowedOhm: number;
  maxAllowedOhm: number;
  isNegated: boolean;
  originSymbolId?: number;
}

export interface EcadAmpacityConstraint {
  litId: number;
  net: string;
  layer?: string;
  varName: string;
  maxCurrentMinA: number;
  requiredCurrentA: number;
  isNegated: boolean;
  originSymbolId?: number;
}

export interface EcadSkewConstraint {
  litId: number;
  pairName: string;
  varName: string;
  skewMm: number;
  maxSkewMm: number;
  isNegated: boolean;
  originSymbolId?: number;
}

export interface EcadCrosstalkConstraint {
  litId: number;
  net: string;
  aggressorNet?: string;
  layer?: string;
  varName: string;
  nextCoeff: number;
  maxCrosstalkNext: number;
  isNegated: boolean;
  originSymbolId?: number;
}

interface ParsedLayerStackup {
  copperMm: number;
  dielectricMm: number;
  dielectricMm2?: number;
  er: number;
  isExternal: boolean;
}

function isDielectricLayer(layer: { type: string }): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
}

function resolveLayerStackup(board: KiCadBoard, layer: string): ParsedLayerStackup {
  const isExternal = layer === "F.Cu" || layer === "B.Cu" || layer === "TopCopper" || layer === "BottomCopper";
  let copperMm = 0.035;
  let dielectricMm = 1.53;
  let dielectricMm2: number | undefined;
  let er = 4.3;

  if (board.stackup.length > 0) {
    const cuIdx = board.stackup.findIndex((s) => s.name === layer);
    const cuLayer = cuIdx >= 0 ? board.stackup[cuIdx] : undefined;
    if (cuLayer?.thicknessMm && cuLayer.thicknessMm > 0) {
      copperMm = cuLayer.thicknessMm;
    }

    let dielectric = undefined;
    if (cuIdx >= 0) {
      let belowDiel = undefined;
      for (let i = cuIdx + 1; i < board.stackup.length; i++) {
        const candidate = board.stackup[i];
        if (candidate && isDielectricLayer(candidate)) {
          belowDiel = candidate;
          break;
        }
      }
      let aboveDiel = undefined;
      for (let i = cuIdx - 1; i >= 0; i--) {
        const candidate = board.stackup[i];
        if (candidate && isDielectricLayer(candidate)) {
          aboveDiel = candidate;
          break;
        }
      }
      if (aboveDiel && belowDiel) {
        const hAbove = aboveDiel.thicknessMm ?? Infinity;
        const hBelow = belowDiel.thicknessMm ?? Infinity;
        if (hAbove <= hBelow) {
          dielectric = aboveDiel;
          if (!isExternal && belowDiel.thicknessMm && belowDiel.thicknessMm > 0) {
            dielectricMm2 = belowDiel.thicknessMm;
          }
        } else {
          dielectric = belowDiel;
          if (!isExternal && aboveDiel.thicknessMm && aboveDiel.thicknessMm > 0) {
            dielectricMm2 = aboveDiel.thicknessMm;
          }
        }
      } else {
        dielectric = belowDiel ?? aboveDiel;
      }
    } else {
      dielectric = board.stackup.find(isDielectricLayer);
    }

    if (dielectric) {
      if (dielectric.thicknessMm && dielectric.thicknessMm > 0) {
        dielectricMm = dielectric.thicknessMm;
      }
      if (dielectric.dielectricConstant && dielectric.dielectricConstant > 1) {
        er = dielectric.dielectricConstant;
      }
    }
  }

  return {
    copperMm,
    dielectricMm,
    ...(dielectricMm2 !== undefined ? { dielectricMm2 } : {}),
    er,
    isExternal,
  };
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function asFiniteNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

/**
 * Nelson-Oppen Theory Oracle for KiCad ECAD constraints (`ecad_z0`, `ecad_ampacity`,
 * `ecad_skew`, `ecad_crosstalk`), participating in equality sharing and interval bound
 * propagation with `SemanticTheoryCoordinator`.
 */
export class KiCadEcadTheoryOracle implements TheoryOracle {
  public readonly name = "KiCadEcadTheoryOracle";
  public readonly domain: TheoryDomain = "custom";

  private z0Constraints = new Map<number, EcadZ0Constraint>();
  private ampacityConstraints = new Map<number, EcadAmpacityConstraint>();
  private skewConstraints = new Map<number, EcadSkewConstraint>();
  private crosstalkConstraints = new Map<number, EcadCrosstalkConstraint>();

  private assertedLiterals = new Map<number, TheoryLiteral>();
  private aliases = new Map<string, string>();
  private sharedBounds = new Map<string, [number, number]>();
  private sharedJustifications = new Map<string, Set<number>>();
  private propagatedVars = new Set<string>();
  private sharedEqualities: SharedEquality[] = [];
  private trail = new UndoTrail();

  constructor() {
    this.reset();
  }

  public hasActiveState(): boolean {
    return this.assertedLiterals.size > 0 || this.sharedEqualities.length > 0;
  }

  public reset(): void {
    this.z0Constraints.clear();
    this.ampacityConstraints.clear();
    this.skewConstraints.clear();
    this.crosstalkConstraints.clear();
    this.assertedLiterals.clear();
    this.aliases.clear();
    this.sharedBounds.clear();
    this.sharedJustifications.clear();
    this.propagatedVars.clear();
    this.sharedEqualities = [];
    this.trail.reset();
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
    const path: string[] = [];
    while (true) {
      const parent = this.aliases.get(curr);
      if (!parent || parent === curr || visited.has(curr)) break;
      visited.add(curr);
      path.push(curr);
      curr = parent;
    }
    for (const node of path) {
      if (this.aliases.get(node) !== curr) {
        this.trail.mapSet(this.aliases, node, curr);
      }
    }
    return curr;
  }

  private intersectBounds(a: [number, number] | undefined, b: [number, number]): [number, number] {
    if (!a) return [b[0], b[1]];
    return [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
  }

  private addJustifications(canonVar: string, ids: readonly number[]): void {
    if (ids.length === 0) return;
    let set = this.sharedJustifications.get(canonVar);
    if (!set) {
      set = new Set();
      this.trail.mapSet(this.sharedJustifications, canonVar, set);
    }
    for (const id of ids) {
      this.trail.setAdd(set, id);
    }
  }

  private unionVars(varA: string, varB: string, justIds: readonly number[]): void {
    const rootA = this.getCanonicalVar(varA);
    const rootB = this.getCanonicalVar(varB);
    if (rootA === rootB) {
      this.addJustifications(rootA, justIds);
      return;
    }
    this.trail.mapSet(this.aliases, rootA, rootB);
    const bA = this.sharedBounds.get(rootA);
    const bB = this.sharedBounds.get(rootB);
    if (bA && bB) {
      this.trail.mapSet(this.sharedBounds, rootB, this.intersectBounds(bB, bA));
    } else if (bA) {
      this.trail.mapSet(this.sharedBounds, rootB, [bA[0], bA[1]]);
    }
    const jA = this.sharedJustifications.get(rootA);
    if (jA) {
      this.addJustifications(rootB, Array.from(jA));
    }
    this.addJustifications(rootB, justIds);
  }

  public assertLiteral(lit: TheoryLiteral): boolean {
    this.trail.mapSet(this.assertedLiterals, lit.id, lit);
    const { predicate, args } = lit;
    const isNegated = Boolean(lit.isNegated);

    if (predicate === "ecad_z0") {
      const parsed = this.parseZ0Literal(lit.id, args, isNegated, lit.originSymbolId);
      if (parsed) {
        this.trail.mapSet(this.z0Constraints, lit.id, parsed);
        return true;
      }
      return false;
    }

    if (predicate === "ecad_ampacity") {
      const parsed = this.parseAmpacityLiteral(lit.id, args, isNegated, lit.originSymbolId);
      if (parsed) {
        this.trail.mapSet(this.ampacityConstraints, lit.id, parsed);
        return true;
      }
      return false;
    }

    if (predicate === "ecad_skew") {
      const parsed = this.parseSkewLiteral(lit.id, args, isNegated, lit.originSymbolId);
      if (parsed) {
        this.trail.mapSet(this.skewConstraints, lit.id, parsed);
        return true;
      }
      return false;
    }

    if (predicate === "ecad_crosstalk") {
      const parsed = this.parseCrosstalkLiteral(lit.id, args, isNegated, lit.originSymbolId);
      if (parsed) {
        this.trail.mapSet(this.crosstalkConstraints, lit.id, parsed);
        return true;
      }
      return false;
    }

    if (predicate === "equal" && typeof args[0] === "string" && typeof args[1] === "string") {
      this.unionVars(args[0], args[1], [lit.id]);
      return true;
    }

    if (predicate === "interval" && typeof args[0] === "string") {
      const lo = asFiniteNumber(args[1]);
      const hi = asFiniteNumber(args[2]);
      if (lo !== undefined && hi !== undefined) {
        const canon = this.getCanonicalVar(args[0]);
        this.trail.mapSet(this.sharedBounds, canon, this.intersectBounds(this.sharedBounds.get(canon), [lo, hi]));
        this.addJustifications(canon, [lit.id]);
        return true;
      }
    }

    if (predicate === "bound" && typeof args[0] === "string" && typeof args[1] === "string") {
      const val = asFiniteNumber(args[2]);
      if (val !== undefined) {
        let interval: [number, number] | undefined;
        if (args[1] === "<=" || args[1] === "<") interval = [-Infinity, val];
        else if (args[1] === ">=" || args[1] === ">") interval = [val, Infinity];
        else if (args[1] === "==") interval = [val, val];
        if (interval) {
          const canon = this.getCanonicalVar(args[0]);
          this.trail.mapSet(this.sharedBounds, canon, this.intersectBounds(this.sharedBounds.get(canon), interval));
          this.addJustifications(canon, [lit.id]);
          return true;
        }
      }
    }

    return true;
  }

  private parseZ0Literal(
    litId: number,
    args: unknown[],
    isNegated: boolean,
    originSymbolId?: number,
  ): EcadZ0Constraint | undefined {
    const obj = asRecord(args[0]);
    if (obj) {
      const net = typeof obj["net"] === "string" ? obj["net"] : undefined;
      if (!net) return undefined;
      const layer = typeof obj["layer"] === "string" ? obj["layer"] : undefined;
      const varName =
        typeof obj["varName"] === "string" ? obj["varName"] : typeof args[1] === "string" ? args[1] : `ecad.z0.${net}`;
      const z0Single = asFiniteNumber(obj["z0Ohm"]);
      const z0MinOhm = asFiniteNumber(obj["z0MinOhm"]) ?? z0Single;
      const z0MaxOhm = asFiniteNumber(obj["z0MaxOhm"]) ?? z0Single;
      const targetZ0Ohm = asFiniteNumber(obj["targetZ0Ohm"]) ?? 50;
      const z0TolOhm = asFiniteNumber(obj["z0TolOhm"]) ?? Math.max(1, targetZ0Ohm * 0.1);
      const minAllowedOhm = asFiniteNumber(obj["minAllowedOhm"]) ?? targetZ0Ohm - z0TolOhm;
      const maxAllowedOhm = asFiniteNumber(obj["maxAllowedOhm"]) ?? targetZ0Ohm + z0TolOhm;

      return {
        litId,
        net,
        ...(layer !== undefined ? { layer } : {}),
        varName,
        ...(z0MinOhm !== undefined ? { z0MinOhm } : {}),
        ...(z0MaxOhm !== undefined ? { z0MaxOhm } : {}),
        targetZ0Ohm,
        z0TolOhm,
        minAllowedOhm,
        maxAllowedOhm,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }

    if (typeof args[0] !== "string") return undefined;
    const net = args[0];
    const n1 = asFiniteNumber(args[1]);
    const n2 = asFiniteNumber(args[2]);
    const n3 = asFiniteNumber(args[3]);
    const n4 = asFiniteNumber(args[4]);

    if (n1 !== undefined && n2 !== undefined && n3 !== undefined && n4 !== undefined) {
      // [net, z0Min, z0Max, targetZ0, tolZ0]
      return {
        litId,
        net,
        varName: `ecad.z0.${net}`,
        z0MinOhm: n1,
        z0MaxOhm: n2,
        targetZ0Ohm: n3,
        z0TolOhm: n4,
        minAllowedOhm: n3 - n4,
        maxAllowedOhm: n3 + n4,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }
    if (n1 !== undefined && n2 !== undefined && n3 !== undefined) {
      // [net, z0Actual, targetZ0, tolZ0]
      return {
        litId,
        net,
        varName: `ecad.z0.${net}`,
        z0MinOhm: n1,
        z0MaxOhm: n1,
        targetZ0Ohm: n2,
        z0TolOhm: n3,
        minAllowedOhm: n2 - n3,
        maxAllowedOhm: n2 + n3,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }
    if (n1 !== undefined && n2 !== undefined) {
      // [net, z0Actual, targetZ0]
      const tol = Math.max(1, n2 * 0.1);
      return {
        litId,
        net,
        varName: `ecad.z0.${net}`,
        z0MinOhm: n1,
        z0MaxOhm: n1,
        targetZ0Ohm: n2,
        z0TolOhm: tol,
        minAllowedOhm: n2 - tol,
        maxAllowedOhm: n2 + tol,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }
    return undefined;
  }

  private parseAmpacityLiteral(
    litId: number,
    args: unknown[],
    isNegated: boolean,
    originSymbolId?: number,
  ): EcadAmpacityConstraint | undefined {
    const obj = asRecord(args[0]);
    if (obj) {
      const net = typeof obj["net"] === "string" ? obj["net"] : undefined;
      const maxCurrentMinA = asFiniteNumber(obj["maxCurrentMinA"]);
      const requiredCurrentA = asFiniteNumber(obj["requiredCurrentA"]);
      if (!net || maxCurrentMinA === undefined || requiredCurrentA === undefined) return undefined;
      const layer = typeof obj["layer"] === "string" ? obj["layer"] : undefined;
      const varName =
        typeof obj["varName"] === "string"
          ? obj["varName"]
          : typeof args[1] === "string"
            ? args[1]
            : `ecad.imax.${net}`;
      return {
        litId,
        net,
        ...(layer !== undefined ? { layer } : {}),
        varName,
        maxCurrentMinA,
        requiredCurrentA,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }

    if (typeof args[0] !== "string") return undefined;
    const maxCurrentMinA = asFiniteNumber(args[1]);
    const requiredCurrentA = asFiniteNumber(args[2]);
    if (maxCurrentMinA === undefined || requiredCurrentA === undefined) return undefined;
    return {
      litId,
      net: args[0],
      varName: `ecad.imax.${args[0]}`,
      maxCurrentMinA,
      requiredCurrentA,
      isNegated,
      ...(originSymbolId !== undefined ? { originSymbolId } : {}),
    };
  }

  private parseSkewLiteral(
    litId: number,
    args: unknown[],
    isNegated: boolean,
    originSymbolId?: number,
  ): EcadSkewConstraint | undefined {
    const obj = asRecord(args[0]);
    if (obj) {
      const pairName = typeof obj["pairName"] === "string" ? obj["pairName"] : undefined;
      const skewMm = asFiniteNumber(obj["skewMm"]);
      const maxSkewMm = asFiniteNumber(obj["maxSkewMm"]);
      if (!pairName || skewMm === undefined || maxSkewMm === undefined) return undefined;
      const varName =
        typeof obj["varName"] === "string"
          ? obj["varName"]
          : typeof args[1] === "string"
            ? args[1]
            : `ecad.skew.${pairName}`;
      return {
        litId,
        pairName,
        varName,
        skewMm,
        maxSkewMm,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }

    if (typeof args[0] !== "string") return undefined;
    const skewMm = asFiniteNumber(args[1]);
    const maxSkewMm = asFiniteNumber(args[2]);
    if (skewMm === undefined || maxSkewMm === undefined) return undefined;
    return {
      litId,
      pairName: args[0],
      varName: `ecad.skew.${args[0]}`,
      skewMm,
      maxSkewMm,
      isNegated,
      ...(originSymbolId !== undefined ? { originSymbolId } : {}),
    };
  }

  private parseCrosstalkLiteral(
    litId: number,
    args: unknown[],
    isNegated: boolean,
    originSymbolId?: number,
  ): EcadCrosstalkConstraint | undefined {
    const obj = asRecord(args[0]);
    if (obj) {
      const net = typeof obj["net"] === "string" ? obj["net"] : undefined;
      const nextCoeff = asFiniteNumber(obj["nextCoeff"]);
      const maxCrosstalkNext = asFiniteNumber(obj["maxCrosstalkNext"]);
      if (!net || nextCoeff === undefined || maxCrosstalkNext === undefined) return undefined;
      const aggressorNet = typeof obj["aggressorNet"] === "string" ? obj["aggressorNet"] : undefined;
      const layer = typeof obj["layer"] === "string" ? obj["layer"] : undefined;
      const varName =
        typeof obj["varName"] === "string"
          ? obj["varName"]
          : typeof args[1] === "string"
            ? args[1]
            : `ecad.next.${net}`;
      return {
        litId,
        net,
        ...(aggressorNet !== undefined ? { aggressorNet } : {}),
        ...(layer !== undefined ? { layer } : {}),
        varName,
        nextCoeff,
        maxCrosstalkNext,
        isNegated,
        ...(originSymbolId !== undefined ? { originSymbolId } : {}),
      };
    }

    if (typeof args[0] !== "string") return undefined;
    const nextCoeff = asFiniteNumber(args[1]);
    const maxCrosstalkNext = asFiniteNumber(args[2]);
    if (nextCoeff === undefined || maxCrosstalkNext === undefined) return undefined;
    return {
      litId,
      net: args[0],
      varName: `ecad.next.${args[0]}`,
      nextCoeff,
      maxCrosstalkNext,
      isNegated,
      ...(originSymbolId !== undefined ? { originSymbolId } : {}),
    };
  }

  public retractLiteral(litId: number): void {
    const hasShared = this.sharedEqualities.some((eq) => (eq.justifications ?? eq.justification ?? []).includes(litId));
    if (!this.assertedLiterals.has(litId) && !hasShared) return;

    this.assertedLiterals.delete(litId);
    const remaining = Array.from(this.assertedLiterals.values());
    const remainingShared = this.sharedEqualities.filter(
      (eq) => !(eq.justifications ?? eq.justification ?? []).includes(litId),
    );
    const savedTrail = this.trail;
    this.trail = new UndoTrail();
    this.reset();
    for (const lit of remaining) {
      this.assertLiteral(lit);
    }
    for (const eq of remainingShared) {
      this.onSharedEquality(eq);
    }
    this.trail = savedTrail;
  }

  private collectConflictLiterals(primaryId: number, varName: string): TheoryLiteral[] {
    const lits: TheoryLiteral[] = [];
    const seen = new Set<number>();
    const pushId = (id: number) => {
      if (seen.has(id)) return;
      seen.add(id);
      const lit = this.assertedLiterals.get(id);
      if (lit) lits.push(lit);
    };
    pushId(primaryId);
    const canon = this.getCanonicalVar(varName);
    const justs = this.sharedJustifications.get(canon);
    if (justs) {
      for (const jId of justs) pushId(jId);
    }
    return lits;
  }

  private makeConflict(
    primaryLitId: number,
    varName: string,
    explanation: string,
    culpritEntities: string[],
    originSymbolId?: number,
  ): { isSat: false; conflict: ConflictClause } {
    return {
      isSat: false,
      conflict: {
        literals: this.collectConflictLiterals(primaryLitId, varName),
        explanation,
        culpritEntities: Array.from(new Set(culpritEntities)),
        theoryName: this.name,
        ...(originSymbolId !== undefined ? { culpritSymbolIds: [originSymbolId] } : {}),
      },
    };
  }

  public checkSat(): { isSat: boolean; conflict?: ConflictClause | undefined } {
    const eps = 1e-9;

    // 0. Check shared bound consistency across equated parameters
    for (const [canon, [lo, hi]] of this.sharedBounds.entries()) {
      if (lo > hi + eps) {
        const justs = this.sharedJustifications.get(canon);
        const literals: TheoryLiteral[] = [];
        if (justs) {
          for (const id of justs) {
            const lit = this.assertedLiterals.get(id);
            if (lit) literals.push(lit);
          }
        }
        return {
          isSat: false,
          conflict: {
            literals,
            explanation: `ECAD Shared Parameter Conflict on '${canon}': lower bound ${lo.toFixed(4)} exceeds upper bound ${hi.toFixed(4)}.`,
            culpritEntities: [canon],
            theoryName: this.name,
          },
        };
      }
    }

    // 1. Check ecad_z0 constraints
    for (const c of this.z0Constraints.values()) {
      const canon = this.getCanonicalVar(c.varName);
      const ext = this.sharedBounds.get(canon);
      let effMin = c.z0MinOhm;
      let effMax = c.z0MaxOhm;
      if (ext) {
        effMin = effMin !== undefined ? Math.max(effMin, ext[0]) : ext[0];
        effMax = effMax !== undefined ? Math.min(effMax, ext[1]) : ext[1];
      }

      if (effMin !== undefined && effMax !== undefined && effMin > effMax + eps) {
        return this.makeConflict(
          c.litId,
          c.varName,
          `ECAD Impedance Interval Conflict on '${c.net}': corner Z0 [${c.z0MinOhm?.toFixed(2) ?? "-inf"}, ${c.z0MaxOhm?.toFixed(2) ?? "inf"}] ohm is incompatible with shared bound [${ext?.[0].toFixed(2)}, ${ext?.[1].toFixed(2)}] ohm.`,
          [c.net, c.varName],
          c.originSymbolId,
        );
      }

      const rawSatisfied =
        (c.z0MinOhm === undefined || c.z0MinOhm >= c.minAllowedOhm - eps) &&
        (c.z0MaxOhm === undefined || c.z0MaxOhm <= c.maxAllowedOhm + eps) &&
        (!ext || (ext[0] <= c.maxAllowedOhm + eps && ext[1] >= c.minAllowedOhm - eps));

      const satisfied = c.isNegated ? !rawSatisfied : rawSatisfied;
      if (!satisfied) {
        const loStr = (c.z0MinOhm ?? ext?.[0] ?? NaN).toFixed(2);
        const hiStr = (c.z0MaxOhm ?? ext?.[1] ?? NaN).toFixed(2);
        return this.makeConflict(
          c.litId,
          c.varName,
          `ECAD Impedance Violation on '${c.net}'${c.layer ? ` (${c.layer})` : ""}: corner Z0 [${loStr}, ${hiStr}] ohm violates target ${c.targetZ0Ohm.toFixed(2)} +/- ${c.z0TolOhm.toFixed(2)} ohm ([${c.minAllowedOhm.toFixed(2)}, ${c.maxAllowedOhm.toFixed(2)}] ohm).`,
          [c.net, c.varName],
          c.originSymbolId,
        );
      }
    }

    // 2. Check ecad_ampacity constraints
    for (const c of this.ampacityConstraints.values()) {
      const canon = this.getCanonicalVar(c.varName);
      const ext = this.sharedBounds.get(canon);
      const worstImax = ext ? Math.min(c.maxCurrentMinA, ext[1]) : c.maxCurrentMinA;
      const rawSatisfied = worstImax >= c.requiredCurrentA - eps;
      const satisfied = c.isNegated ? !rawSatisfied : rawSatisfied;
      if (!satisfied) {
        return this.makeConflict(
          c.litId,
          c.varName,
          `ECAD IPC-2221 Ampacity Violation on '${c.net}'${c.layer ? ` (${c.layer})` : ""}: worst-case corner capacity ${worstImax.toFixed(3)} A is below required current ${c.requiredCurrentA.toFixed(3)} A.`,
          [c.net, c.varName],
          c.originSymbolId,
        );
      }
    }

    // 3. Check ecad_skew constraints
    for (const c of this.skewConstraints.values()) {
      const canon = this.getCanonicalVar(c.varName);
      const ext = this.sharedBounds.get(canon);
      const worstSkew = ext ? Math.max(c.skewMm, ext[0]) : c.skewMm;
      const rawSatisfied = worstSkew <= c.maxSkewMm + eps;
      const satisfied = c.isNegated ? !rawSatisfied : rawSatisfied;
      if (!satisfied) {
        return this.makeConflict(
          c.litId,
          c.varName,
          `ECAD Differential-Pair Skew Violation on '${c.pairName}': skew ${worstSkew.toFixed(3)} mm exceeds limit ${c.maxSkewMm.toFixed(3)} mm.`,
          [c.pairName, c.varName],
          c.originSymbolId,
        );
      }
    }

    // 4. Check ecad_crosstalk constraints
    for (const c of this.crosstalkConstraints.values()) {
      const canon = this.getCanonicalVar(c.varName);
      const ext = this.sharedBounds.get(canon);
      const worstNext = ext ? Math.max(c.nextCoeff, ext[0]) : c.nextCoeff;
      const rawSatisfied = worstNext <= c.maxCrosstalkNext + eps;
      const satisfied = c.isNegated ? !rawSatisfied : rawSatisfied;
      if (!satisfied) {
        const pairDesc = c.aggressorNet ? `${c.net}<->${c.aggressorNet}` : c.net;
        return this.makeConflict(
          c.litId,
          c.varName,
          `ECAD Crosstalk Violation on '${pairDesc}'${c.layer ? ` (${c.layer})` : ""}: worst-case NEXT ${worstNext.toFixed(4)} exceeds limit ${c.maxCrosstalkNext.toFixed(4)}.`,
          [c.net, ...(c.aggressorNet ? [c.aggressorNet] : []), c.varName],
          c.originSymbolId,
        );
      }
    }

    return { isSat: true };
  }

  public propagateEqualities(): SharedEquality[] {
    const out: SharedEquality[] = [];

    for (const c of this.z0Constraints.values()) {
      if (c.isNegated || c.z0MinOhm === undefined || c.z0MaxOhm === undefined) continue;
      if (this.propagatedVars.has(c.varName)) continue;
      this.trail.setAdd(this.propagatedVars, c.varName);
      out.push({
        varA: c.varName,
        varB: c.varName,
        domain: "interval",
        bounds: [c.z0MinOhm, c.z0MaxOhm],
        explanation: `ECAD 8-corner Z0 interval for '${c.net}': [${c.z0MinOhm.toFixed(2)}, ${c.z0MaxOhm.toFixed(2)}] ohm`,
        sourceOracle: this.name,
        justifications: [c.litId],
      });
    }

    for (const c of this.ampacityConstraints.values()) {
      if (c.isNegated) continue;
      if (this.propagatedVars.has(c.varName)) continue;
      this.trail.setAdd(this.propagatedVars, c.varName);
      out.push({
        varA: c.varName,
        varB: c.varName,
        domain: "interval",
        bounds: [c.maxCurrentMinA, Infinity],
        explanation: `ECAD corner ampacity lower bound for '${c.net}': >= ${c.maxCurrentMinA.toFixed(3)} A`,
        sourceOracle: this.name,
        justifications: [c.litId],
      });
    }

    for (const c of this.skewConstraints.values()) {
      if (c.isNegated) continue;
      if (this.propagatedVars.has(c.varName)) continue;
      this.trail.setAdd(this.propagatedVars, c.varName);
      out.push({
        varA: c.varName,
        varB: c.varName,
        domain: "interval",
        bounds: [c.skewMm, c.skewMm],
        explanation: `ECAD differential skew for '${c.pairName}': ${c.skewMm.toFixed(3)} mm`,
        sourceOracle: this.name,
        justifications: [c.litId],
      });
    }

    for (const c of this.crosstalkConstraints.values()) {
      if (c.isNegated) continue;
      if (this.propagatedVars.has(c.varName)) continue;
      this.trail.setAdd(this.propagatedVars, c.varName);
      out.push({
        varA: c.varName,
        varB: c.varName,
        domain: "interval",
        bounds: [c.nextCoeff, c.nextCoeff],
        explanation: `ECAD worst-case NEXT coupling for '${c.net}': ${c.nextCoeff.toFixed(4)}`,
        sourceOracle: this.name,
        justifications: [c.litId],
      });
    }

    return out;
  }

  public onSharedEquality(eq: SharedEquality): void {
    this.trail.arrayPush(this.sharedEqualities, eq);
    const justs = eq.justifications ?? eq.justification ?? [];
    if (eq.varA !== eq.varB) {
      this.unionVars(eq.varA, eq.varB, justs);
    }
    if (eq.bounds) {
      const canon = this.getCanonicalVar(eq.varA);
      const merged = this.intersectBounds(this.sharedBounds.get(canon), eq.bounds);
      this.trail.mapSet(this.sharedBounds, canon, merged);
      this.addJustifications(canon, justs);
    }
  }

  public getModel(): Record<string, unknown> {
    const z0: Record<string, unknown> = {};
    for (const c of this.z0Constraints.values()) {
      z0[c.net] = {
        varName: c.varName,
        z0MinOhm: c.z0MinOhm,
        z0MaxOhm: c.z0MaxOhm,
        targetZ0Ohm: c.targetZ0Ohm,
        z0TolOhm: c.z0TolOhm,
      };
    }
    const ampacity: Record<string, unknown> = {};
    for (const c of this.ampacityConstraints.values()) {
      ampacity[c.net] = {
        varName: c.varName,
        maxCurrentMinA: c.maxCurrentMinA,
        requiredCurrentA: c.requiredCurrentA,
      };
    }
    const skew: Record<string, unknown> = {};
    for (const c of this.skewConstraints.values()) {
      skew[c.pairName] = {
        varName: c.varName,
        skewMm: c.skewMm,
        maxSkewMm: c.maxSkewMm,
      };
    }
    const crosstalk: Record<string, unknown> = {};
    for (const c of this.crosstalkConstraints.values()) {
      crosstalk[c.net] = {
        varName: c.varName,
        nextCoeff: c.nextCoeff,
        maxCrosstalkNext: c.maxCrosstalkNext,
      };
    }
    return { z0, ampacity, skew, crosstalk };
  }
}

function solveTraceWidthForTargetZ0(
  targetZ0Ohm: number,
  stackup: ParsedLayerStackup,
  erTolFrac: number,
  widthTolMm: number,
  heightTolFrac: number,
): number {
  const evalMidZ0 = (w: number): number => {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const erSign of [-1, 1] as const) {
      const erC = stackup.er * (1 + erSign * erTolFrac);
      for (const wSign of [-1, 1] as const) {
        const wC = Math.max(1e-4, w + wSign * widthTolMm);
        for (const hSign of [-1, 1] as const) {
          const hC = Math.max(1e-4, stackup.dielectricMm * (1 + hSign * heightTolFrac));
          const h2C =
            stackup.dielectricMm2 !== undefined
              ? Math.max(1e-4, stackup.dielectricMm2 * (1 + hSign * heightTolFrac))
              : undefined;
          const { z0Ohm } = computeTraceImpedance(wC, hC, stackup.copperMm, erC, stackup.isExternal, h2C);
          if (z0Ohm < minZ) minZ = z0Ohm;
          if (z0Ohm > maxZ) maxZ = z0Ohm;
        }
      }
    }
    return 0.5 * (minZ + maxZ);
  };

  let lo = 0.02;
  let hi = 20.0;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    const zMid = evalMidZ0(mid);
    if (zMid > targetZ0Ohm) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return Number((0.5 * (lo + hi)).toFixed(4));
}

function solveTraceWidthForAmpacity(
  requiredCurrentA: number,
  copperMm: number,
  isExternal: boolean,
  tempRiseC: number,
  widthTolMm: number,
): number {
  let lo = 0.02;
  let hi = 50.0;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    const wCornerMin = Math.max(1e-4, mid - widthTolMm);
    const iMax = computeIpc2221Ampacity(wCornerMin, copperMm, isExternal, tempRiseC);
    if (iMax < requiredCurrentA) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return Number(hi.toFixed(4));
}

function computeCornerNextCoeff(
  spacingMm: number,
  widthAMm: number,
  widthBMm: number,
  stackup: ParsedLayerStackup,
  erTolFrac: number,
  widthTolMm: number,
  heightTolFrac: number,
): number {
  let worstNext = 0;
  for (const erSign of [-1, 1] as const) {
    const erC = Math.max(1.01, stackup.er * (1 + erSign * erTolFrac));
    for (const wSign of [-1, 1] as const) {
      const dw = wSign * widthTolMm;
      const wAC = Math.max(1e-4, widthAMm + dw);
      const wBC = Math.max(1e-4, widthBMm + dw);
      const sC = Math.max(0.01, spacingMm - 2 * dw);
      for (const hSign of [-1, 1] as const) {
        const hC = Math.max(1e-4, stackup.dielectricMm * (1 + hSign * heightTolFrac));
        const h2C =
          stackup.dielectricMm2 !== undefined
            ? Math.max(1e-4, stackup.dielectricMm2 * (1 + hSign * heightTolFrac))
            : undefined;
        const kL = Math.min(0.9499, 1 / (1 + (sC / hC) ** 2));
        const impA = computeTraceImpedance(wAC, hC, stackup.copperMm, erC, stackup.isExternal, h2C);
        const impB = computeTraceImpedance(wBC, hC, stackup.copperMm, erC, stackup.isExternal, h2C);
        const erEffAvg = 0.5 * (impA.erEff + impB.erEff);
        const kC = stackup.isExternal ? kL * ((erEffAvg + 1) / (2 * Math.max(1, erEffAvg))) : kL;
        const next = 0.25 * (kL + kC);
        if (next > worstNext) worstNext = next;
      }
    }
  }
  return worstNext;
}

function solveSpacingForCrosstalk(
  currentSpacingMm: number,
  maxCrosstalkNext: number,
  widthAMm: number,
  widthBMm: number,
  stackup: ParsedLayerStackup,
  erTolFrac: number,
  widthTolMm: number,
  heightTolFrac: number,
): number {
  let lo = Math.max(0.01, currentSpacingMm);
  let hi = 20.0;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    const next = computeCornerNextCoeff(mid, widthAMm, widthBMm, stackup, erTolFrac, widthTolMm, heightTolFrac);
    if (next > maxCrosstalkNext) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return Number(hi.toFixed(4));
}

interface DiffPairSummary {
  pairName: string;
  posNet: string;
  negNet: string;
  posLenMm: number;
  negLenMm: number;
  skewMm: number;
}

function collectDiffPairs(nets: Record<string, { totalLengthMm: number }>): DiffPairSummary[] {
  const netByUpper = new Map<string, { name: string; lengthMm: number }>();
  for (const [netName, sum] of Object.entries(nets)) {
    if (netName && netName !== "__UNASSIGNED__") {
      netByUpper.set(netName.toUpperCase(), { name: netName, lengthMm: sum.totalLengthMm });
    }
  }

  const pairs: DiffPairSummary[] = [];
  const seen = new Set<string>();
  const suffixes: ReadonlyArray<[string, string]> = [
    ["_P", "_N"],
    ["_DP", "_DN"],
    ["+", "-"],
  ];

  for (const [upperP, entryP] of netByUpper) {
    for (const [posSuf, negSuf] of suffixes) {
      if (!upperP.endsWith(posSuf)) continue;
      const baseUpper = upperP.slice(0, upperP.length - posSuf.length);
      if (!baseUpper || seen.has(baseUpper)) continue;
      const entryN = netByUpper.get(`${baseUpper}${negSuf}`);
      if (!entryN) continue;
      seen.add(baseUpper);
      pairs.push({
        pairName: entryP.name.slice(0, entryP.name.length - posSuf.length),
        posNet: entryP.name,
        negNet: entryN.name,
        posLenMm: entryP.lengthMm,
        negLenMm: entryN.lengthMm,
        skewMm: Math.abs(entryP.lengthMm - entryN.lengthMm),
      });
    }
  }

  return pairs;
}

/**
 * Formally verifies a `KiCadBoard` over 8 manufacturing corners using `SemanticTheoryCoordinator`
 * with `KiCadEcadTheoryOracle`, synthesizes concrete parameter repairs for any violated
 * constraints, and produces a tamper-evident `DigitalThreadProofManifest`.
 */
export function verifyKiCadBoardFormal(board: KiCadBoard, spec?: KiCadFormalSpec): KiCadFormalVerificationReport {
  const targetZ0Ohm = spec?.targetZ0Ohm ?? 50;
  const z0TolOhm = spec?.z0TolOhm ?? Math.max(1, targetZ0Ohm * 0.1);
  const diffZ0TargetOhm = spec?.diffZ0TargetOhm;
  const maxSkewMm = spec?.maxSkewMm ?? 0.5;
  const maxCrosstalkNext = spec?.maxCrosstalkNext ?? 0.05;
  const netCurrentsA = spec?.netCurrentsA ?? {};
  const defaultSignalCurrentA = spec?.defaultSignalCurrentA ?? 0.1;
  const tempRiseC = spec?.tempRiseC ?? 10;
  const erTolFrac = spec?.erTolFrac ?? 0.05;
  const widthTolMm = spec?.widthTolMm ?? 0.02;
  const heightTolFrac = spec?.heightTolFrac ?? 0.1;

  const parasitics = extractBoardParasitics(board, { tempRiseC });
  const couplingEntries = extractAdjacentTraceCoupling(board, { maxSpacingMm: 2.5, minParallelLengthMm: 0.25 });
  const skewDiagnostics = checkKiCadDiffPairSkew(board, maxSkewMm);

  const selectedNetsSet = spec?.targetNets
    ? new Set(spec.targetNets)
    : new Set(Object.keys(parasitics.nets).filter((net) => net !== "__UNASSIGNED__" && !isGroundNet(net)));

  // Build representative geometry per net across all segments & arcs
  interface NetTraceGeom {
    layer: string;
    widthMm: number;
    lengthMm: number;
    stackup: ParsedLayerStackup;
  }

  const netTraces = new Map<string, NetTraceGeom[]>();
  const recordTrace = (net: string, layer: string, widthMm: number, lengthMm: number) => {
    if (!selectedNetsSet.has(net)) return;
    let list = netTraces.get(net);
    if (!list) {
      list = [];
      netTraces.set(net, list);
    }
    list.push({
      layer,
      widthMm,
      lengthMm,
      stackup: resolveLayerStackup(board, layer),
    });
  };

  for (const seg of board.segments) {
    const len = Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
    recordTrace(seg.netName, seg.layer, seg.width, len);
  }
  for (const arc of board.arcs) {
    const len =
      Math.hypot(arc.mid[0] - arc.start[0], arc.mid[1] - arc.start[1]) +
      Math.hypot(arc.end[0] - arc.mid[0], arc.end[1] - arc.mid[1]);
    recordTrace(arc.netName, arc.layer, arc.width, len);
  }

  // Compute worst-case corner crosstalk per net
  interface CouplingEvaluation {
    entry: (typeof couplingEntries)[number];
    worstNext: number;
    widthAMm: number;
    widthBMm: number;
    stackup: ParsedLayerStackup;
  }
  const couplingEvals: CouplingEvaluation[] = [];
  const worstNextByNet = new Map<string, number>();

  for (const entry of couplingEntries) {
    if (!selectedNetsSet.has(entry.netA) && !selectedNetsSet.has(entry.netB)) continue;
    const stackup = resolveLayerStackup(board, entry.layer);
    const tracesA = netTraces.get(entry.netA);
    const tracesB = netTraces.get(entry.netB);
    const widthAMm = tracesA?.find((t) => t.layer === entry.layer)?.widthMm ?? tracesA?.[0]?.widthMm ?? 0.2;
    const widthBMm = tracesB?.find((t) => t.layer === entry.layer)?.widthMm ?? tracesB?.[0]?.widthMm ?? 0.2;
    const worstNext = Math.max(
      entry.nextCoeff,
      computeCornerNextCoeff(entry.spacingMm, widthAMm, widthBMm, stackup, erTolFrac, widthTolMm, heightTolFrac),
    );
    couplingEvals.push({ entry, worstNext, widthAMm, widthBMm, stackup });

    const prevA = worstNextByNet.get(entry.netA) ?? 0;
    if (worstNext > prevA) worstNextByNet.set(entry.netA, worstNext);
    const prevB = worstNextByNet.get(entry.netB) ?? 0;
    if (worstNext > prevB) worstNextByNet.set(entry.netB, worstNext);
  }

  const coordinator = new SemanticTheoryCoordinator();
  const oracle = new KiCadEcadTheoryOracle();
  coordinator.registerOracle(oracle);

  const certificates: KiCadCornerCertificate[] = [];
  const repairs: KiCadParameterRepair[] = [];
  const proofItems: ProofManifestItem[] = [];
  const timestamp = new Date().toISOString();

  const boardDigest = ProofManifestGenerator.hashContent(
    JSON.stringify({
      version: board.version,
      generator: board.generator,
      stackup: board.stackup,
      nets: board.nets.map((n) => n.name),
      segmentCount: board.segments.length,
      arcCount: board.arcs.length,
      viaCount: board.vias.length,
    }),
  );
  proofItems.push({
    domain: "cad",
    identifier: "kicad://board/geometry",
    sha256: boardDigest,
    verificationStatus: "CERTIFIED_SAFE",
    engine: "kicad_parasitics_extractor",
    rigor: "float-sound",
    timestamp,
  });

  const sortedNets = Array.from(selectedNetsSet).sort();

  for (const net of sortedNets) {
    const geoms = netTraces.get(net);
    if (!geoms || geoms.length === 0) continue;

    // Pick primary layer (longest copper run)
    const lengthByLayer = new Map<string, number>();
    for (const g of geoms) {
      lengthByLayer.set(g.layer, (lengthByLayer.get(g.layer) ?? 0) + g.lengthMm);
    }
    let primaryLayer = geoms[0]!.layer;
    let maxLayerLen = -1;
    for (const [layer, len] of lengthByLayer) {
      if (len > maxLayerLen) {
        maxLayerLen = len;
        primaryLayer = layer;
      }
    }

    let z0MinOhm = Infinity;
    let z0MaxOhm = -Infinity;
    let z0NomWeighted = 0;
    let totalLen = 0;
    let maxCurrentMinA = Infinity;
    let worstZ0Geom = geoms[0]!;
    let worstZ0Dist = -1;
    let worstAmpGeom = geoms[0]!;
    let worstAmpVal = Infinity;

    for (const g of geoms) {
      const nom = computeTraceImpedance(
        g.widthMm,
        g.stackup.dielectricMm,
        g.stackup.copperMm,
        g.stackup.er,
        g.stackup.isExternal,
        g.stackup.dielectricMm2,
      );
      const weight = Math.max(g.lengthMm, 1e-3);
      z0NomWeighted += nom.z0Ohm * weight;
      totalLen += weight;

      for (const erSign of [-1, 1] as const) {
        const erC = Math.max(1.01, g.stackup.er * (1 + erSign * erTolFrac));
        for (const wSign of [-1, 1] as const) {
          const wC = Math.max(1e-4, g.widthMm + wSign * widthTolMm);
          for (const hSign of [-1, 1] as const) {
            const hC = Math.max(1e-4, g.stackup.dielectricMm * (1 + hSign * heightTolFrac));
            const h2C =
              g.stackup.dielectricMm2 !== undefined
                ? Math.max(1e-4, g.stackup.dielectricMm2 * (1 + hSign * heightTolFrac))
                : undefined;

            const { z0Ohm } = computeTraceImpedance(wC, hC, g.stackup.copperMm, erC, g.stackup.isExternal, h2C);
            if (z0Ohm < z0MinOhm) z0MinOhm = z0Ohm;
            if (z0Ohm > z0MaxOhm) z0MaxOhm = z0Ohm;
            const dist = Math.abs(z0Ohm - targetZ0Ohm);
            if (dist > worstZ0Dist) {
              worstZ0Dist = dist;
              worstZ0Geom = g;
            }

            const amp = computeIpc2221Ampacity(wC, g.stackup.copperMm, g.stackup.isExternal, tempRiseC);
            if (amp < maxCurrentMinA) maxCurrentMinA = amp;
            if (amp < worstAmpVal) {
              worstAmpVal = amp;
              worstAmpGeom = g;
            }
          }
        }
      }
    }

    const nominalZ0Ohm = totalLen > 0 ? z0NomWeighted / totalLen : 0;
    const nominalCurrentA = netCurrentsA[net] ?? defaultSignalCurrentA;
    const crosstalkMaxNext = worstNextByNet.get(net) ?? 0;

    const z0Satisfied = z0MinOhm >= targetZ0Ohm - z0TolOhm && z0MaxOhm <= targetZ0Ohm + z0TolOhm;
    const ampacitySatisfied = maxCurrentMinA >= nominalCurrentA;
    const crosstalkSatisfied = crosstalkMaxNext <= maxCrosstalkNext;
    const certified = z0Satisfied && ampacitySatisfied && crosstalkSatisfied;

    certificates.push({
      net,
      layer: primaryLayer,
      nominalZ0Ohm,
      z0MinOhm,
      z0MaxOhm,
      maxCurrentMinA,
      nominalCurrentA,
      ampacitySatisfied,
      z0Satisfied,
      crosstalkMaxNext,
      crosstalkSatisfied,
      certified,
    });

    const z0Var = `ecad.z0.${net}`;
    coordinator.assertLiteral({
      predicate: "ecad_z0",
      args: [
        {
          net,
          layer: primaryLayer,
          varName: z0Var,
          z0MinOhm,
          z0MaxOhm,
          targetZ0Ohm,
          z0TolOhm,
        },
        z0Var,
      ],
      domain: "custom",
    });

    const imaxVar = `ecad.imax.${net}`;
    coordinator.assertLiteral({
      predicate: "ecad_ampacity",
      args: [
        {
          net,
          layer: primaryLayer,
          varName: imaxVar,
          maxCurrentMinA,
          requiredCurrentA: nominalCurrentA,
        },
        imaxVar,
      ],
      domain: "custom",
    });

    const nextVar = `ecad.next.${net}`;
    coordinator.assertLiteral({
      predicate: "ecad_crosstalk",
      args: [
        {
          net,
          layer: primaryLayer,
          varName: nextVar,
          nextCoeff: crosstalkMaxNext,
          maxCrosstalkNext,
        },
        nextVar,
      ],
      domain: "custom",
    });

    if (!z0Satisfied) {
      const suggestedWidth = solveTraceWidthForTargetZ0(
        targetZ0Ohm,
        worstZ0Geom.stackup,
        erTolFrac,
        widthTolMm,
        heightTolFrac,
      );
      repairs.push({
        target: net,
        kind: "trace_width",
        currentValue: worstZ0Geom.widthMm,
        suggestedValue: suggestedWidth,
        unit: "mm",
        rationale: `Corner Z0 [${z0MinOhm.toFixed(2)}, ${z0MaxOhm.toFixed(2)}] ohm on '${worstZ0Geom.layer}' is outside ${targetZ0Ohm.toFixed(1)} +/- ${z0TolOhm.toFixed(1)} ohm; adjust trace width from ${worstZ0Geom.widthMm.toFixed(4)} mm to ${suggestedWidth.toFixed(4)} mm.`,
      });
    }

    if (!ampacitySatisfied) {
      const suggestedWidth = solveTraceWidthForAmpacity(
        nominalCurrentA,
        worstAmpGeom.stackup.copperMm,
        worstAmpGeom.stackup.isExternal,
        tempRiseC,
        widthTolMm,
      );
      repairs.push({
        target: net,
        kind: "ampacity_width",
        currentValue: worstAmpGeom.widthMm,
        suggestedValue: suggestedWidth,
        unit: "mm",
        rationale: `Worst-case corner IPC-2221 ampacity ${maxCurrentMinA.toFixed(3)} A on '${worstAmpGeom.layer}' is below ${nominalCurrentA.toFixed(3)} A; widen trace from ${worstAmpGeom.widthMm.toFixed(4)} mm to ${suggestedWidth.toFixed(4)} mm.`,
      });
    }

    const netSha = ProofManifestGenerator.hashContent(
      JSON.stringify({
        net,
        primaryLayer,
        nominalZ0Ohm,
        z0MinOhm,
        z0MaxOhm,
        maxCurrentMinA,
        nominalCurrentA,
        crosstalkMaxNext,
        certified,
      }),
    );
    proofItems.push({
      domain: "formal_proof",
      identifier: `kicad://net/${net}`,
      sha256: netSha,
      verificationStatus: certified ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "nelson_oppen_ecad_8corner",
      rigor: "float-sound",
      timestamp,
    });
  }

  // Assert pair-level crosstalk constraints and synthesize trace_spacing repairs
  for (const ce of couplingEvals) {
    const pairId = `${ce.entry.netA}<->${ce.entry.netB}@${ce.entry.layer}`;
    const varName = `ecad.next.pair.${pairId}`;
    coordinator.assertLiteral({
      predicate: "ecad_crosstalk",
      args: [
        {
          net: ce.entry.netA,
          aggressorNet: ce.entry.netB,
          layer: ce.entry.layer,
          varName,
          nextCoeff: ce.worstNext,
          maxCrosstalkNext,
        },
        varName,
      ],
      domain: "custom",
    });

    if (ce.worstNext > maxCrosstalkNext) {
      const suggestedSpacing = solveSpacingForCrosstalk(
        ce.entry.spacingMm,
        maxCrosstalkNext,
        ce.widthAMm,
        ce.widthBMm,
        ce.stackup,
        erTolFrac,
        widthTolMm,
        heightTolFrac,
      );
      repairs.push({
        target: `${ce.entry.netA}<->${ce.entry.netB}`,
        kind: "trace_spacing",
        currentValue: Number(ce.entry.spacingMm.toFixed(4)),
        suggestedValue: suggestedSpacing,
        unit: "mm",
        rationale: `Parallel coupling on '${ce.entry.layer}' yields worst-case NEXT ${ce.worstNext.toFixed(4)} > ${maxCrosstalkNext.toFixed(4)}; increase edge spacing from ${ce.entry.spacingMm.toFixed(4)} mm to ${suggestedSpacing.toFixed(4)} mm.`,
      });
    }
  }

  // Differential pair skew & optional differential impedance verification
  const diffPairs = collectDiffPairs(parasitics.nets);
  for (const dp of diffPairs) {
    const skewVar = `ecad.skew.${dp.pairName}`;
    coordinator.assertLiteral({
      predicate: "ecad_skew",
      args: [
        {
          pairName: dp.pairName,
          varName: skewVar,
          skewMm: dp.skewMm,
          maxSkewMm,
        },
        skewVar,
      ],
      domain: "custom",
    });

    const skewPassed = dp.skewMm <= maxSkewMm;
    if (!skewPassed) {
      const shorterNet = dp.posLenMm <= dp.negLenMm ? dp.posNet : dp.negNet;
      const shorterLen = Math.min(dp.posLenMm, dp.negLenMm);
      const longerLen = Math.max(dp.posLenMm, dp.negLenMm);
      repairs.push({
        target: shorterNet,
        kind: "diff_pair_length",
        currentValue: Number(shorterLen.toFixed(4)),
        suggestedValue: Number(longerLen.toFixed(4)),
        unit: "mm",
        rationale: `Differential pair '${dp.pairName}' length skew ${dp.skewMm.toFixed(3)} mm exceeds ${maxSkewMm.toFixed(3)} mm; match '${shorterNet}' length from ${shorterLen.toFixed(3)} mm to ${longerLen.toFixed(3)} mm.`,
      });
    }

    if (diffZ0TargetOhm !== undefined) {
      const posGeoms = netTraces.get(dp.posNet);
      const repGeom = posGeoms?.[0];
      if (repGeom) {
        const pairCoupling = couplingEntries.find(
          (c) => (c.netA === dp.posNet && c.netB === dp.negNet) || (c.netA === dp.negNet && c.netB === dp.posNet),
        );
        const nominalSpacing = pairCoupling?.spacingMm ?? repGeom.widthMm;
        let diffZ0Min = Infinity;
        let diffZ0Max = -Infinity;
        for (const erSign of [-1, 1] as const) {
          const erC = Math.max(1.01, repGeom.stackup.er * (1 + erSign * erTolFrac));
          for (const wSign of [-1, 1] as const) {
            const dw = wSign * widthTolMm;
            const wC = Math.max(1e-4, repGeom.widthMm + dw);
            const sC = Math.max(0.01, nominalSpacing - 2 * dw);
            for (const hSign of [-1, 1] as const) {
              const hC = Math.max(1e-4, repGeom.stackup.dielectricMm * (1 + hSign * heightTolFrac));
              const { zDiffOhm } = computeDiffPairImpedance(
                wC,
                sC,
                hC,
                repGeom.stackup.copperMm,
                erC,
                repGeom.stackup.isExternal,
              );
              if (zDiffOhm < diffZ0Min) diffZ0Min = zDiffOhm;
              if (zDiffOhm > diffZ0Max) diffZ0Max = zDiffOhm;
            }
          }
        }
        const diffTol = Math.max(2, diffZ0TargetOhm * 0.1);
        const diffVar = `ecad.zdiff.${dp.pairName}`;
        coordinator.assertLiteral({
          predicate: "ecad_z0",
          args: [
            {
              net: `${dp.pairName}_DIFF`,
              layer: repGeom.layer,
              varName: diffVar,
              z0MinOhm: diffZ0Min,
              z0MaxOhm: diffZ0Max,
              targetZ0Ohm: diffZ0TargetOhm,
              z0TolOhm: diffTol,
            },
            diffVar,
          ],
          domain: "custom",
        });

        if (diffZ0Min < diffZ0TargetOhm - diffTol || diffZ0Max > diffZ0TargetOhm + diffTol) {
          let loW = 0.02;
          let hiW = 10.0;
          for (let i = 0; i < 50; i++) {
            const midW = 0.5 * (loW + hiW);
            const { zDiffOhm } = computeDiffPairImpedance(
              midW,
              nominalSpacing,
              repGeom.stackup.dielectricMm,
              repGeom.stackup.copperMm,
              repGeom.stackup.er,
              repGeom.stackup.isExternal,
            );
            if (zDiffOhm > diffZ0TargetOhm) {
              loW = midW;
            } else {
              hiW = midW;
            }
          }
          const suggestedW = Number((0.5 * (loW + hiW)).toFixed(4));
          repairs.push({
            target: `${dp.pairName}_DIFF`,
            kind: "trace_width",
            currentValue: repGeom.widthMm,
            suggestedValue: suggestedW,
            unit: "mm",
            rationale: `Differential pair '${dp.pairName}' corner Zdiff [${diffZ0Min.toFixed(2)}, ${diffZ0Max.toFixed(2)}] ohm is outside ${diffZ0TargetOhm.toFixed(1)} +/- ${diffTol.toFixed(1)} ohm; adjust trace width from ${repGeom.widthMm.toFixed(4)} mm to ${suggestedW.toFixed(4)} mm.`,
          });
        }
      }
    }

    proofItems.push({
      domain: "formal_proof",
      identifier: `kicad://diffpair/${dp.pairName}`,
      sha256: ProofManifestGenerator.hashContent(JSON.stringify(dp)),
      verificationStatus: skewPassed ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "kicad_diff_pair_skew",
      rigor: "float-sound",
      timestamp,
    });
  }

  const coordinatorResult = coordinator.checkSat();
  const sat = coordinatorResult.isSat && skewDiagnostics.length === 0 && repairs.length === 0;

  proofItems.push({
    domain: "formal_proof",
    identifier: "kicad://nelson-oppen/coordinator",
    sha256: ProofManifestGenerator.hashContent(
      JSON.stringify({
        status: coordinatorResult.status,
        isSat: coordinatorResult.isSat,
        iterations: coordinatorResult.iterations,
        sharedEqualitiesCount: coordinatorResult.sharedEqualities.length,
        conflictExplanation: coordinatorResult.conflict?.explanation ?? null,
      }),
    ),
    verificationStatus: sat ? "CERTIFIED_SAFE" : "FALSIFIED",
    engine: "nelson_oppen_coordinator",
    rigor: "float-sound",
    timestamp,
  });

  const proofManifest = ProofManifestGenerator.generateManifest(proofItems);

  const certifiedCount = certificates.filter((c) => c.certified).length;
  const summary = sat
    ? `SAT: ${certifiedCount}/${certificates.length} net(s) certified across 8 manufacturing corners; ${skewDiagnostics.length} skew violation(s); 0 repair(s).`
    : `UNSAT: ${certifiedCount}/${certificates.length} net(s) certified; ${skewDiagnostics.length} skew violation(s); ${repairs.length} repair(s) synthesized.`;

  return {
    sat,
    coordinatorResult,
    certificates,
    repairs,
    skewDiagnosticsCount: skewDiagnostics.length,
    proofManifest,
    summary,
  };
}
