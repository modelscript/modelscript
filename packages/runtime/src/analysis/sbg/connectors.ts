// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Set-Based Connector Expansion (`expandSetBasedConnectionsArena`).
 */

import { BinOp, type DAEBuilder, EqKind, ExprKind, type ForEquationMeta } from "../../dae/wasm_dae.js";
import { connectedComponents, SBGraph } from "./graph.js";
import { MultiInterval, SBGInterval } from "./intervals.js";
import { LMap, PWLMap, type PWLMapPiece } from "./maps.js";
import { SBGSet } from "./set.js";
import { buildVectorUsageExpr } from "./vector_causalize.js";
import {
  cloneArenaExpression,
  extractRangeInterval,
  getSubscriptArgs,
  parseAffineSubscriptExpr,
} from "./vector_usage.js";

/**
 * Expands `EqKind.For` loops containing `EqKind.Connect` equations (e.g.
 * `for i in 1:N-1 loop connect(c[i].n, c[i+1].p); end for;`) using an `SBGraph`
 * and `connectedComponents(sbg)` to emit compact `EqKind.For` potential equalities
 * and Kirchhoff flow equations without unrolling the loop (faithful to
 * `Connectors::solve` in `SBGraphs_connectors.cpp`).
 */
export function expandSetBasedConnectionsArena(arena: DAEBuilder): {
  sbg: SBGraph;
  componentsMap: PWLMap;
  generatedForEquations: number[];
} {
  // Collect connector variables (flow vs potential) grouped by connector array prefix
  interface ConnectorPortGroup {
    prefix: string;
    size: number;
    potentialFields: string[];
    flowFields: string[];
    offsetStart: number;
  }

  const portGroups = new Map<string, ConnectorPortGroup>();
  for (let vIdx = 0; vIdx < arena.varCount; vIdx++) {
    if (arena.isVarRemoved(vIdx)) continue;
    const name = arena.getVarName(vIdx);
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx <= 0) continue;
    const prefix = name.slice(0, dotIdx);
    const field = name.slice(dotIdx + 1);
    const shape = arena.getVarShape(vIdx);
    const size = shape.length > 0 ? shape[0]! : 1;

    let grp = portGroups.get(prefix);
    if (!grp) {
      grp = {
        prefix,
        size,
        potentialFields: [],
        flowFields: [],
        offsetStart: 1,
      };
      portGroups.set(prefix, grp);
    } else if (size > grp.size) {
      grp.size = size;
    }

    if (arena.isVarFlow(vIdx)) {
      if (!grp.flowFields.includes(field)) grp.flowFields.push(field);
    } else if (!arena.isVarStream(vIdx)) {
      if (!grp.potentialFields.includes(field)) grp.potentialFields.push(field);
    }
  }

  // Assign contiguous 1D SBGraph vertex intervals to each connector port group
  let nextVertexOffset = 1;
  const vAtoms: MultiInterval[] = [];
  for (const grp of portGroups.values()) {
    grp.offsetStart = nextVertexOffset;
    vAtoms.push(new MultiInterval([new SBGInterval(grp.offsetStart, 1, grp.offsetStart + grp.size - 1)]));
    nextVertexOffset += grp.size + 1;
  }
  const V = new SBGSet(vAtoms);

  // Inspect `For` equations containing `EqKind.Connect`
  const eAtoms: MultiInterval[] = [];
  const map1Pieces: PWLMapPiece[] = [];
  const map2Pieces: PWLMapPiece[] = [];
  let nextEdgeOffset = 1;
  const generatedForEquations: number[] = [];

  const parseConnectEndpoint = (
    exprId: number,
    iterName: string | null,
  ): { prefix: string; isLoopIndexed: boolean; coeff: number; offset: number } | null => {
    if (exprId < 0) return null;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Subscript) {
      const { baseExprId, subIds } = getSubscriptArgs(arena, exprId);
      if (subIds.length === 1 && baseExprId >= 0 && arena.getExprKind(baseExprId) === ExprKind.Name) {
        const prefix = arena.interner.resolve(arena.getExprData1(baseExprId)) ?? "";
        const aff = parseAffineSubscriptExpr(arena, subIds[0]!, iterName);
        if (aff) {
          return { prefix, ...aff };
        }
      }
    } else if (k === ExprKind.Name) {
      const prefix = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      return { prefix, isLoopIndexed: false, coeff: 0, offset: 1 };
    }
    return null;
  };

  interface ParsedEndpoint {
    prefix: string;
    isLoopIndexed: boolean;
    coeff: number;
    offset: number;
  }

  interface LoopConnectRecord {
    eqIdx: number;
    meta: ForEquationMeta;
    iterName: string;
    rangeIv: SBGInterval;
    pairs: {
      ep1: ParsedEndpoint;
      ep2: ParsedEndpoint;
      grp1: ConnectorPortGroup;
      grp2: ConnectorPortGroup;
    }[];
  }

  const loopRecords: LoopConnectRecord[] = [];

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.For) continue;
    const meta = arena.getForEquationMeta(eqIdx);
    if (!meta) continue;
    const connectBodies = meta.bodyEquations.filter((b) => b.kind === EqKind.Connect);
    if (connectBodies.length === 0) continue;

    const rangeIv = extractRangeInterval(arena, meta.rangeExprId);
    if (!rangeIv || rangeIv.isEmpty()) continue;
    const iterName = arena.interner.resolve(meta.indexNameId) ?? "i";
    const pairs: LoopConnectRecord["pairs"] = [];

    for (const cBody of connectBodies) {
      const ep1 = parseConnectEndpoint(cBody.lhsExprId, iterName);
      const ep2 = parseConnectEndpoint(cBody.rhsExprId, iterName);
      if (!ep1 || !ep2) continue;

      const grp1 = portGroups.get(ep1.prefix);
      const grp2 = portGroups.get(ep2.prefix);
      if (!grp1 || !grp2) continue;

      // Add SBGraph edge interval and endpoint maps
      const edgeIv = new SBGInterval(nextEdgeOffset, 1, nextEdgeOffset + rangeIv.size() - 1);
      const edgeDom = new SBGSet([new MultiInterval([edgeIv])]);
      eAtoms.push(new MultiInterval([edgeIv]));

      // Map edge index e in [nextEdgeOffset ..] -> loop i = rangeIv.lo + (e - nextEdgeOffset) * rangeIv.step
      // -> vertex = grp.offsetStart - 1 + (coeff * i + offset)
      const g1 = ep1.isLoopIndexed ? ep1.coeff * rangeIv.step : 0;
      const o1 =
        grp1.offsetStart -
        1 +
        ep1.offset +
        (ep1.isLoopIndexed ? ep1.coeff * (rangeIv.lo - nextEdgeOffset * rangeIv.step) : 0);
      const g2 = ep2.isLoopIndexed ? ep2.coeff * rangeIv.step : 0;
      const o2 =
        grp2.offsetStart -
        1 +
        ep2.offset +
        (ep2.isLoopIndexed ? ep2.coeff * (rangeIv.lo - nextEdgeOffset * rangeIv.step) : 0);

      map1Pieces.push({ dom: edgeDom, map: new LMap([g1], [o1]) });
      map2Pieces.push({ dom: edgeDom, map: new LMap([g2], [o2]) });
      nextEdgeOffset += rangeIv.size() + 1;

      pairs.push({ ep1, ep2, grp1, grp2 });
    }

    if (pairs.length > 0) {
      loopRecords.push({ eqIdx, meta, iterName, rangeIv, pairs });
    }

    // Remove the `Connect` equations from the original `For` equation
    meta.bodyEquations = meta.bodyEquations.filter((b) => b.kind !== EqKind.Connect);
    if (meta.bodyEquations.length === 0) {
      arena.markEqRemoved(eqIdx);
    }
  }

  const E = new SBGSet(eAtoms);
  const sbg = new SBGraph(V, E, new PWLMap(map1Pieces), new PWLMap(map2Pieces));
  const componentsMap = connectedComponents(sbg);

  const endpointKey = (ep: ParsedEndpoint): string =>
    `${ep.prefix}:${ep.isLoopIndexed ? 1 : 0}:${ep.coeff}:${ep.offset}`;

  const vertexAtIter = (ep: ParsedEndpoint, grp: ConnectorPortGroup, iterVal: number): number =>
    grp.offsetStart - 1 + (ep.isLoopIndexed ? ep.coeff * iterVal + ep.offset : ep.offset);

  for (const rec of loopRecords) {
    const { meta, iterName, rangeIv, pairs } = rec;

    const buildFieldRef = (ep: ParsedEndpoint, field: string): number => {
      const fullVarName = `${ep.prefix}.${field}`;
      const baseId = arena.addNameExpr(fullVarName);
      if (!ep.isLoopIndexed && ep.offset === 1 && (portGroups.get(ep.prefix)?.size ?? 1) === 1) {
        return baseId;
      }
      return buildVectorUsageExpr(
        arena,
        {
          varIdx: -1,
          varName: fullVarName,
          isDerivative: false,
          isLoopIndexed: [ep.isLoopIndexed],
          coeff: [ep.coeff],
          offset: [ep.offset],
          exprId: -1,
        },
        iterName,
      );
    };

    // Group connected endpoints within the loop using both direct connect pairs and SBGraph connectedComponents
    const epByKey = new Map<string, { ep: ParsedEndpoint; grp: ConnectorPortGroup }>();
    const parent = new Map<string, string>();
    const find = (k: string): string => {
      let curr = k;
      while (parent.get(curr) !== undefined && parent.get(curr) !== curr) {
        curr = parent.get(curr)!;
      }
      return curr;
    };
    const union = (a: string, b: string): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };

    const repToFirstKey = new Map<number, string>();
    const registerEndpoint = (ep: ParsedEndpoint, grp: ConnectorPortGroup): string => {
      const k = endpointKey(ep);
      if (!epByKey.has(k)) {
        epByKey.set(k, { ep, grp });
        parent.set(k, k);
        const v0 = vertexAtIter(ep, grp, rangeIv.lo);
        const compRep = componentsMap.apply([v0])?.[0];
        if (compRep !== undefined) {
          const existingKey = repToFirstKey.get(compRep);
          if (existingKey !== undefined) {
            union(existingKey, k);
          } else {
            repToFirstKey.set(compRep, k);
          }
        }
      }
      return k;
    };

    for (const { ep1, ep2, grp1, grp2 } of pairs) {
      const k1 = registerEndpoint(ep1, grp1);
      const k2 = registerEndpoint(ep2, grp2);
      union(k1, k2);
    }

    const componentGroups = new Map<string, { ep: ParsedEndpoint; grp: ConnectorPortGroup }[]>();
    for (const [k, item] of epByKey.entries()) {
      const root = find(k);
      let list = componentGroups.get(root);
      if (!list) {
        list = [];
        componentGroups.set(root, list);
      }
      list.push(item);
    }

    for (const compEndpoints of componentGroups.values()) {
      if (compEndpoints.length < 2) continue;
      const first = compEndpoints[0]!;
      const newForIdx = arena.addForEquation(meta.indexNameId, cloneArenaExpression(arena, meta.rangeExprId));

      // Emit (k - 1) potential equalities against the component representative endpoint
      for (const potField of first.grp.potentialFields) {
        for (let m = 1; m < compEndpoints.length; m++) {
          const other = compEndpoints[m]!;
          if (!other.grp.potentialFields.includes(potField)) continue;
          const lhsPot = buildFieldRef(first.ep, potField);
          const rhsPot = buildFieldRef(other.ep, potField);
          arena.addForBodyEquation(newForIdx, EqKind.Simple, lhsPot, rhsPot);
        }
      }

      // Emit one Kirchhoff zero-sum equation per flow field across all k endpoints in the component
      for (const flowField of first.grp.flowFields) {
        const flowTerms: number[] = [];
        for (const item of compEndpoints) {
          if (item.grp.flowFields.includes(flowField)) {
            flowTerms.push(buildFieldRef(item.ep, flowField));
          }
        }
        if (flowTerms.length >= 2) {
          let sumExpr = flowTerms[0]!;
          for (let m = 1; m < flowTerms.length; m++) {
            sumExpr = arena.addBinaryExpr(BinOp.Add, sumExpr, flowTerms[m]!);
          }
          arena.addForBodyEquation(newForIdx, EqKind.Simple, sumExpr, arena.addRealLiteral(0));
        }
      }

      generatedForEquations.push(newForIdx);
    }
  }

  return {
    sbg,
    componentsMap,
    generatedForEquations,
  };
}
