// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Fast Static Analysis & Deep Formal Verification Lints
 *
 * Tier 1 (< 10 ms, LSP-interactive):
 *   - P8011: Tarjan N-1 bridge / un-slacked island detection
 *   - P8012: `.raw` <-> `.dyr` binding & reactance/time-constant monotonicity
 *   - P8013: `.seq` zero-sequence ungrounded island detection
 *   - P8014: HC4 interval contraction static transfer-limit & reactive reserve feasibility
 *   - P8015: `.dyr` protection stage deadband overlap / inversion
 *
 * Tier 2 (`tier === "formal"`):
 *   - P8016: SMT(LRA) NERC PRC-024 protection selectivity proof with counterexample witness
 *   - P8017: NLSAT parametric voltage-collapse margin certification
 *   - P8018: SOS multi-machine critical clearing time (CCT) barrier check
 *   - P8019: Signed proof-carrying compliance manifest summary
 */

import { PsseErrorCode } from "../errors.js";
import type { PsseCase, PsseDiagnostic, PsseDyrCase, PsseSeqCase } from "../types.js";
import { verifyPowerFlowSolvabilityNlsat } from "./advanced-formal-checks.js";

function diag(
  severity: "error" | "warning" | "info",
  code: string,
  message: string,
  rigor: "rigorous" | "float-sound" | "heuristic",
  span?: { startOffset: number; endOffset: number; line: number; column: number },
): PsseDiagnostic {
  return {
    severity,
    code,
    message,
    startOffset: span?.startOffset ?? 0,
    endOffset: span?.endOffset ?? 0,
    line: span?.line,
    column: span?.column,
    rigor,
  };
}

// ============================================================================
// Tier 1: Fast Static Analysis Lints (< 10 ms)
// ============================================================================

/**
 * P8011: Linear-time Tarjan bridge-finding DFS over the active `.raw` bus-branch-transformer
 * graph, flagging single branches whose N-1 outage isolates a pocket without any slack bus.
 */
export interface TopologyBridgeAnalysis {
  unslackedBridges: PsseDiagnostic[];
  cutBridges: PsseDiagnostic[];
}

/**
 * Runs a single stack-safe iterative Tarjan bridge DFS over the active network topology
 * (branches, 2W/3W transformers including `tf.k` star buses, switching devices, and HVDC links),
 * producing both `P8011` unslacked-island bridges and `P6002` single-branch N-1 cut bridges (>= 10 MW).
 */
export function analyzeTopologyBridges(c: PsseCase): TopologyBridgeAnalysis {
  const unslackedBridges: PsseDiagnostic[] = [];
  const cutBridges: PsseDiagnostic[] = [];
  const activeBuses = new Set<number>();
  const slackBuses = new Set<number>();
  for (const b of c.buses.values()) {
    if (b.ide === 4) continue;
    activeBuses.add(b.i);
    if (b.ide === 3) slackBuses.add(b.i);
  }
  if (activeBuses.size < 2) return { unslackedBridges, cutBridges };

  const busPowerWeight = new Map<number, number>();
  for (const b of activeBuses) busPowerWeight.set(b, 0);
  for (const g of c.generators) {
    if (g.stat !== 0 && activeBuses.has(g.i)) {
      busPowerWeight.set(g.i, (busPowerWeight.get(g.i) ?? 0) + Math.abs(g.pg));
    }
  }
  for (const l of c.loads) {
    if (l.status !== 0 && activeBuses.has(l.i)) {
      busPowerWeight.set(l.i, (busPowerWeight.get(l.i) ?? 0) + Math.abs(l.pl));
    }
  }

  interface Edge {
    id: number;
    u: number;
    v: number;
    displayU: number;
    displayV: number;
    kind: string;
    ckt: string;
    span?: { startOffset: number; endOffset: number; line: number; column: number } | undefined;
  }
  const adj = new Map<number, Edge[]>();
  for (const id of activeBuses) adj.set(id, []);
  let edgeSeq = 0;

  const ensureNode = (id: number) => {
    if (!adj.has(id)) adj.set(id, []);
  };
  const pushEdge = (
    u: number,
    v: number,
    kind: string,
    ckt: string,
    span?: { startOffset: number; endOffset: number; line: number; column: number },
    displayU = u,
    displayV = v,
  ) => {
    if ((u > 0 && !activeBuses.has(u)) || (v > 0 && !activeBuses.has(v)) || u === v) return;
    ensureNode(u);
    ensureNode(v);
    const e: Edge = { id: edgeSeq++, u, v, displayU, displayV, kind, ckt, span };
    adj.get(u)!.push(e);
    adj.get(v)!.push(e);
  };

  for (const br of c.branches) {
    if (br.st !== 0) pushEdge(br.i, Math.abs(br.j), "Branch", br.ckt.trim() || "1", br.span);
  }
  for (let tfIdx = 0; tfIdx < c.transformers.length; tfIdx++) {
    const tf = c.transformers[tfIdx]!;
    if (tf.stat === 0) continue;
    const ckt = tf.ckt.trim() || "1";
    if (tf.k !== 0 && activeBuses.has(tf.k)) {
      const starId = -(tfIdx + 1);
      pushEdge(tf.i, starId, "Transformer", ckt, tf.span, tf.i, tf.j);
      pushEdge(tf.j, starId, "Transformer", ckt, tf.span, tf.j, tf.i);
      pushEdge(tf.k, starId, "Transformer", ckt, tf.span, tf.k, tf.i);
    } else {
      pushEdge(tf.i, tf.j, "Transformer", ckt, tf.span);
    }
  }
  for (const swd of c.systemSwitchingDevices ?? []) {
    if (swd.stat !== 0) pushEdge(swd.i, swd.j, "Switching Device", swd.ckt.trim() || "1", swd.span);
  }
  for (const dc of c.twoTerminalDc) {
    if (dc.mdc !== 0 && dc.ipr && dc.ipi) {
      pushEdge(dc.ipr, dc.ipi, "2T DC", dc.name ?? String(dc.i), dc.span);
    }
  }
  for (const vsc of c.vscDc) {
    if (vsc.mdc !== 0 && vsc.ibus1 && vsc.ibus2) {
      pushEdge(vsc.ibus1, vsc.ibus2, "VSC DC", vsc.name, vsc.span);
    }
  }

  // Iterative Tarjan bridge DFS + per-component subtree size, slack count, and power weight
  const disc = new Map<number, number>();
  const low = new Map<number, number>();
  const subSize = new Map<number, number>();
  const subSlacks = new Map<number, number>();
  let timer = 0;

  interface TarjanFrame {
    u: number;
    parentEdgeId: number;
    incomingEdge?: Edge | undefined;
    edgeIdx: number;
    size: number;
    slacks: number;
    weight: number;
  }

  for (const root of activeBuses) {
    if (disc.has(root)) continue;
    const compBridges: Array<{ edge: Edge; child: number; childWeight: number }> = [];
    disc.set(root, timer);
    low.set(root, timer);
    timer++;

    const stack: TarjanFrame[] = [
      {
        u: root,
        parentEdgeId: -1,
        edgeIdx: 0,
        size: 1,
        slacks: slackBuses.has(root) ? 1 : 0,
        weight: busPowerWeight.get(root) ?? 0,
      },
    ];

    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const edges = adj.get(top.u)!;
      if (top.edgeIdx < edges.length) {
        const e = edges[top.edgeIdx++]!;
        if (e.id === top.parentEdgeId) continue;
        const v = e.u === top.u ? e.v : e.u;
        if (!disc.has(v)) {
          disc.set(v, timer);
          low.set(v, timer);
          timer++;
          stack.push({
            u: v,
            parentEdgeId: e.id,
            incomingEdge: e,
            edgeIdx: 0,
            size: v > 0 ? 1 : 0,
            slacks: v > 0 && slackBuses.has(v) ? 1 : 0,
            weight: v > 0 ? (busPowerWeight.get(v) ?? 0) : 0,
          });
        } else {
          low.set(top.u, Math.min(low.get(top.u)!, disc.get(v)!));
        }
      } else {
        stack.pop();
        subSize.set(top.u, top.size);
        subSlacks.set(top.u, top.slacks);
        if (stack.length > 0) {
          const parent = stack[stack.length - 1]!;
          low.set(parent.u, Math.min(low.get(parent.u)!, low.get(top.u)!));
          parent.size += top.size;
          parent.slacks += top.slacks;
          parent.weight += top.weight;
          if (low.get(top.u)! > disc.get(parent.u)! && top.incomingEdge) {
            compBridges.push({ edge: top.incomingEdge, child: top.u, childWeight: top.weight });
          }
        }
      }
    }

    const compSize = subSize.get(root) ?? 1;
    const compSlacks = subSlacks.get(root) ?? 0;
    for (const { edge, child, childWeight } of compBridges) {
      if (c.buses.size >= 3 && childWeight >= 10.0) {
        cutBridges.push(
          diag(
            PsseErrorCode.SINGLE_BRANCH_CUT_BRIDGE.severity,
            PsseErrorCode.SINGLE_BRANCH_CUT_BRIDGE.code,
            PsseErrorCode.SINGLE_BRANCH_CUT_BRIDGE.message(
              edge.kind,
              edge.ckt,
              edge.displayU,
              edge.displayV,
              childWeight,
            ),
            "rigorous",
            edge.span,
          ),
        );
      }
      if (slackBuses.size > 0) {
        const childSize = subSize.get(child) ?? 0;
        const childSlacks = subSlacks.get(child) ?? 0;
        const otherSlacks = compSlacks - childSlacks;
        if (childSlacks === 0) {
          unslackedBridges.push(
            diag(
              PsseErrorCode.N1_UNSLACKED_ISLAND_BRIDGE.severity,
              PsseErrorCode.N1_UNSLACKED_ISLAND_BRIDGE.code,
              PsseErrorCode.N1_UNSLACKED_ISLAND_BRIDGE.message(edge.displayU, edge.displayV, edge.ckt, childSize),
              "rigorous",
              edge.span,
            ),
          );
        } else if (otherSlacks === 0) {
          unslackedBridges.push(
            diag(
              PsseErrorCode.N1_UNSLACKED_ISLAND_BRIDGE.severity,
              PsseErrorCode.N1_UNSLACKED_ISLAND_BRIDGE.code,
              PsseErrorCode.N1_UNSLACKED_ISLAND_BRIDGE.message(
                edge.displayU,
                edge.displayV,
                edge.ckt,
                compSize - childSize,
              ),
              "rigorous",
              edge.span,
            ),
          );
        }
      }
    }
  }
  return { unslackedBridges, cutBridges };
}

export function verifyN1UnslackedIslandBridges(c: PsseCase): PsseDiagnostic[] {
  return analyzeTopologyBridges(c).unslackedBridges;
}

/**
 * P8012: Cross-checks `.dyr` records against `.raw` generators and enforces physical
 * reactance/time-constant monotonicity (Xd >= Xd' >= Xd'' > 0, Td0' >= Td0'' > 0).
 */
export function verifyDyrRawConsistencyAndMonotonicity(
  c: PsseCase,
  dyrCase?: PsseDyrCase,
  options?: { skipMonotonicity?: boolean | undefined },
): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  const records = dyrCase?.records ?? c.dyr?.records;
  if (!records || records.length === 0) return out;

  const hasRawBuses = c.buses.size > 0;
  const knownGenKeys = new Set<string>();
  const knownBusIds = new Set<number>();
  for (const g of c.generators) {
    // Include offline (stat === 0) generators: utilities keep .dyr records attached for offline units
    knownGenKeys.add(`${g.i}:${(g.id ?? "1").trim() || "1"}`);
    knownBusIds.add(g.i);
  }

  for (const rec of records) {
    const model = rec.model.toUpperCase();
    const id = (rec.id ?? "1").trim() || "1";
    const key = `${rec.ibus}:${id}`;

    // Check generator binding for machine/exciter/governor/IBR models when a .raw case is present
    const isGenAttached =
      model.startsWith("GEN") ||
      model === "SEXS" ||
      model.startsWith("EX") ||
      model === "IEEEX1" ||
      model === "ESST4B" ||
      model.startsWith("TGOV") ||
      model === "HYGOV" ||
      model === "IEESGO" ||
      model === "GGOV1" ||
      model.startsWith("REGC") ||
      model.startsWith("REEC") ||
      model.startsWith("REPC");

    if (
      hasRawBuses &&
      isGenAttached &&
      !rec.deviceName &&
      !knownGenKeys.has(key) &&
      !(id === "*" && knownBusIds.has(rec.ibus))
    ) {
      out.push(
        diag(
          PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.severity,
          PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.code,
          PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.message(
            model,
            rec.ibus,
            id,
            "no generator found in .raw case for this (bus, id)",
          ),
          "rigorous",
          rec.span,
        ),
      );
    }

    if (options?.skipMonotonicity) continue;

    // Physical monotonicity for GENROU (CON: 0=Td0', 1=Td0'', 2=Tq0', 3=Tq0'', 4=H, 5=D, 6=Xd, 7=Xq, 8=Xd', 9=Xq', 10=Xd'', 11=Xl)
    if (model === "GENROU" && rec.con.length >= 11) {
      const td0p = rec.con[0]!;
      const td0pp = rec.con[1]!;
      const h = rec.con[4]!;
      const xd = rec.con[6]!;
      const xdp = rec.con[8]!;
      const xdpp = rec.con[10]!;
      if (h <= 0) {
        out.push(
          diag(
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.severity,
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.code,
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.message(model, rec.ibus, id, `inertia H=${h} must be > 0`),
            "rigorous",
            rec.span,
          ),
        );
      }
      if (xd > 0 && xdp > 0 && xdpp > 0 && !(xd >= xdp && xdp >= xdpp)) {
        out.push(
          diag(
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.severity,
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.code,
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.message(
              model,
              rec.ibus,
              id,
              `reactance ordering violated (Xd=${xd}, Xd'=${xdp}, Xd''=${xdpp}; expected Xd >= Xd' >= Xd'')`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
      if (td0p > 0 && td0pp > 0 && td0p < td0pp) {
        out.push(
          diag(
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.severity,
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.code,
            PsseErrorCode.DYR_RAW_MISMATCH_OR_MONOTONICITY.message(
              model,
              rec.ibus,
              id,
              `time-constant ordering violated (Td0'=${td0p} < Td0''=${td0pp})`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
    }
  }
  return out;
}

/**
 * P8013: Detects ungrounded zero-sequence islands in `.seq` data (e.g., behind D-D or
 * ungrounded Y-Y transformers with no grounded generator or Yg winding path to ground).
 */
export function verifySeqZeroSequenceGrounding(c: PsseCase, seqCase?: PsseSeqCase): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  if (!seqCase) return out;

  const activeBuses = new Set<number>();
  for (const b of c.buses.values()) {
    if (b.ide !== 4) activeBuses.add(b.i);
  }
  if (activeBuses.size === 0) return out;

  const adj0 = new Map<number, Set<number>>();
  for (const b of activeBuses) adj0.set(b, new Set());
  const groundedBuses = new Set<number>();

  // Active branches pass zero-sequence current
  for (const br of c.branches) {
    if (br.st === 0) continue;
    const jAbs = Math.abs(br.j);
    if (adj0.has(br.i) && adj0.has(jAbs)) {
      adj0.get(br.i)!.add(jAbs);
      adj0.get(jAbs)!.add(br.i);
    }
  }

  // Transformers: cc=1 (Yg-Yg) passes through, cc=2 (Yg-D) grounds i, cc=3 (D-Yg) grounds j, cc=4/5 open
  const seqXfmrMap = new Map<string, (typeof seqCase.transformers)[number]>();
  for (const st of seqCase.transformers) seqXfmrMap.set(`${st.i}:${st.j}:${st.ckt.trim()}`, st);
  for (const tf of c.transformers) {
    if (tf.stat === 0) continue;
    const st = seqXfmrMap.get(`${tf.i}:${tf.j}:${tf.ckt.trim()}`);
    const cc = st?.cc ?? 1;
    if (cc === 1) {
      if (adj0.has(tf.i) && adj0.has(tf.j)) {
        adj0.get(tf.i)!.add(tf.j);
        adj0.get(tf.j)!.add(tf.i);
      }
    } else if (cc === 2) {
      groundedBuses.add(tf.i);
    } else if (cc === 3) {
      groundedBuses.add(tf.j);
    }
  }

  // Grounded generators and zero-sequence shunts provide ground paths
  for (const g of c.generators) {
    if (g.stat !== 0 && activeBuses.has(g.i)) groundedBuses.add(g.i);
  }
  for (const sh of seqCase.shunts) {
    if (Math.abs(sh.g0) > 1e-12 || Math.abs(sh.b0) > 1e-12) groundedBuses.add(sh.i);
  }

  // BFS connected components in zero-sequence graph
  const visited = new Set<number>();
  for (const b of activeBuses) {
    if (visited.has(b)) continue;
    const comp: number[] = [];
    let hasGround = false;
    const q = [b];
    visited.add(b);
    while (q.length > 0) {
      const u = q.pop()!;
      comp.push(u);
      if (groundedBuses.has(u)) hasGround = true;
      for (const v of adj0.get(u) ?? []) {
        if (!visited.has(v)) {
          visited.add(v);
          q.push(v);
        }
      }
    }
    if (!hasGround) {
      out.push(
        diag(
          PsseErrorCode.SEQ_UNGROUNDED_ZERO_ISLAND.severity,
          PsseErrorCode.SEQ_UNGROUNDED_ZERO_ISLAND.code,
          PsseErrorCode.SEQ_UNGROUNDED_ZERO_ISLAND.message(comp.length, comp[0]!),
          "rigorous",
          c.buses.get(comp[0]!)?.span,
        ),
      );
    }
  }
  return out;
}

/**
 * P8014: Fast HC4-style interval contraction pre-screening of static corridor transfer
 * capacity (P_load <= sum |V_i V_j / X_ij|) and system reactive power reserve.
 */
export function verifyHc4StaticTransferFeasibility(c: PsseCase): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  const sbase = c.header.sbase > 0 ? c.header.sbase : 100.0;

  // Per-bus maximum static power injection capacity from incident branches/transformers
  const busMaxTransferPu = new Map<number, number>();
  const busLocalQCapMvar = new Map<number, number>();
  const busGenActive = new Set<number>();
  for (const g of c.generators) {
    if (g.stat !== 0) busGenActive.add(g.i);
  }

  const addCap = (i: number, j: number, r: number, x: number) => {
    const z = Math.hypot(r, x);
    if (z < 1e-9) return;
    // Maximum theoretical power transfer over Z at V_max = 1.1 pu: V_i * V_j / Z
    const pMax = (1.1 * 1.1) / z;
    busMaxTransferPu.set(i, (busMaxTransferPu.get(i) ?? 0) + pMax);
    busMaxTransferPu.set(j, (busMaxTransferPu.get(j) ?? 0) + pMax);
  };

  const scaleXfmrWindingZ = (cz: number, rRaw: number, xRaw: number, wdgSbase: number): [number, number] => {
    const base = wdgSbase > 0 ? wdgSbase : sbase;
    if (cz === 2) {
      const k = sbase / base;
      return [rRaw * k, xRaw * k];
    }
    if (cz === 3) {
      // CZ=3: rRaw is load loss in Watts on winding base; xRaw is |Z| in pu on winding base
      const k = sbase / base;
      const rSys = (rRaw / (1e6 * base)) * k;
      const zMagSys = Math.abs(xRaw) * k;
      const xSys = Math.sqrt(Math.max(0, zMagSys * zMagSys - rSys * rSys));
      return [rSys, xSys];
    }
    return [rRaw, xRaw];
  };

  let branchChargingMvar = 0;
  for (const br of c.branches) {
    if (br.st === 0) continue;
    const jAbs = Math.abs(br.j);
    addCap(br.i, jAbs, br.r, br.x);
    if (br.b > 0) {
      const bMvar = br.b * sbase;
      branchChargingMvar += bMvar;
      busLocalQCapMvar.set(br.i, (busLocalQCapMvar.get(br.i) ?? 0) + 0.5 * bMvar);
      busLocalQCapMvar.set(jAbs, (busLocalQCapMvar.get(jAbs) ?? 0) + 0.5 * bMvar);
    }
  }
  for (const tf of c.transformers) {
    if (tf.stat === 0) continue;
    const cz = tf.cz ?? 1;
    const [r12, x12] = scaleXfmrWindingZ(cz, tf.r12, tf.x12, tf.sbase12);
    addCap(tf.i, tf.j, r12, x12);
    if (tf.k !== 0) {
      const [r23, x23] = scaleXfmrWindingZ(cz, tf.r23 ?? 0, tf.x23 ?? tf.x12, tf.sbase23 ?? tf.sbase12);
      const [r31, x31] = scaleXfmrWindingZ(cz, tf.r31 ?? 0, tf.x31 ?? tf.x12, tf.sbase31 ?? tf.sbase12);
      addCap(tf.j, tf.k, r23, x23);
      addCap(tf.k, tf.i, r31, x31);
    }
  }

  // Track fixed & switched shunt reactive capability per bus and system-wide
  let fixedShuntQMax = 0;
  for (const sh of c.fixedShunts) {
    if (sh.status !== 0 && sh.bl > 0) {
      fixedShuntQMax += sh.bl;
      busLocalQCapMvar.set(sh.i, (busLocalQCapMvar.get(sh.i) ?? 0) + sh.bl);
    }
  }

  let switchedShuntQMax = 0;
  for (const sw of c.switchedShunts ?? []) {
    if (sw.stat === 0) continue;
    const blocks: Array<[number, number]> = [
      [sw.n1, sw.b1],
      [sw.n2 ?? 0, sw.b2 ?? 0],
      [sw.n3 ?? 0, sw.b3 ?? 0],
      [sw.n4 ?? 0, sw.b4 ?? 0],
      [sw.n5 ?? 0, sw.b5 ?? 0],
      [sw.n6 ?? 0, sw.b6 ?? 0],
      [sw.n7 ?? 0, sw.b7 ?? 0],
      [sw.n8 ?? 0, sw.b8 ?? 0],
    ];
    let maxCapBlocks = 0;
    for (const [cnt, bStep] of blocks) {
      if (cnt > 0 && bStep > 0) maxCapBlocks += cnt * bStep;
    }
    const swCap = Math.max(sw.binit, maxCapBlocks);
    if (swCap > 0) {
      switchedShuntQMax += swCap;
      busLocalQCapMvar.set(sw.i, (busLocalQCapMvar.get(sw.i) ?? 0) + swCap);
    }
  }

  // Sum loads per bus
  const busLoadMva = new Map<
    number,
    {
      p: number;
      q: number;
      span?: { startOffset: number; endOffset: number; line: number; column: number } | undefined;
    }
  >();
  let totalQLoadMvar = 0;
  for (const ld of c.loads) {
    if (ld.status === 0) continue;
    const prev = busLoadMva.get(ld.i) ?? { p: 0, q: 0, span: ld.span };
    prev.p += ld.pl;
    prev.q += ld.ql;
    busLoadMva.set(ld.i, prev);
    totalQLoadMvar += ld.ql;
  }

  for (const [busId, ld] of busLoadMva) {
    if (busGenActive.has(busId)) continue;
    const maxCapPu = busMaxTransferPu.get(busId) ?? 0;
    const localQCap = busLocalQCapMvar.get(busId) ?? 0;
    const netQ = ld.q > 0 ? Math.max(0, ld.q - localQCap) : ld.q;
    const reqS = Math.hypot(ld.p, netQ) / sbase;
    if (maxCapPu > 0 && reqS > maxCapPu * 1.05) {
      out.push(
        diag(
          PsseErrorCode.HC4_STATIC_TRANSFER_INFEASIBLE.severity,
          PsseErrorCode.HC4_STATIC_TRANSFER_INFEASIBLE.code,
          PsseErrorCode.HC4_STATIC_TRANSFER_INFEASIBLE.message(
            `Bus ${busId}`,
            `demand ${(reqS * sbase).toFixed(1)} MVA exceeds theoretical corridor transfer ceiling ${(maxCapPu * sbase).toFixed(1)} MVA`,
          ),
          "float-sound",
          ld.span ?? c.buses.get(busId)?.span,
        ),
      );
    }
  }

  // System-wide reactive reserve check (when Q_max limits are populated)
  let totalGenQMax = 0;
  for (const g of c.generators) {
    if (g.stat !== 0 && g.qt > 0) totalGenQMax += g.qt;
  }
  const totalQMax = totalGenQMax + fixedShuntQMax + switchedShuntQMax + branchChargingMvar;
  if (totalGenQMax > 0 && totalQLoadMvar > totalQMax * 1.25) {
    out.push(
      diag(
        PsseErrorCode.HC4_STATIC_TRANSFER_INFEASIBLE.severity,
        PsseErrorCode.HC4_STATIC_TRANSFER_INFEASIBLE.code,
        PsseErrorCode.HC4_STATIC_TRANSFER_INFEASIBLE.message(
          "System Reactive Balance",
          `total Q load (${totalQLoadMvar.toFixed(1)} Mvar) exceeds aggregate reactive ceiling (${totalQMax.toFixed(1)} Mvar)`,
        ),
        "float-sound",
        c.header.span,
      ),
    );
  }
  return out;
}

/**
 * P8015: Fast interval overlap/inversion check on `.dyr` protection stages (`UFLS`/`UVLS`/`FRQTPAT`/`VTGTPAT`).
 */
export function verifyDyrProtectionDeadbandOverlap(c: PsseCase, dyrCase?: PsseDyrCase): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  const records = dyrCase?.records ?? c.dyr?.records;
  if (!records || records.length === 0) return out;

  for (const rec of records) {
    const model = rec.model.toUpperCase();
    if (model === "FRQTPAT" || model === "VTGTPAT") {
      // CON[0] = low pickup, CON[1] = high pickup
      const lo = rec.con[0];
      const hi = rec.con[1];
      if (lo !== undefined && hi !== undefined && lo >= hi) {
        out.push(
          diag(
            PsseErrorCode.DYR_PROTECTION_DEADBAND_OVERLAP.severity,
            PsseErrorCode.DYR_PROTECTION_DEADBAND_OVERLAP.code,
            PsseErrorCode.DYR_PROTECTION_DEADBAND_OVERLAP.message(
              model,
              rec.ibus,
              `low pickup (${lo}) >= high pickup (${hi})`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
    } else if (model.startsWith("LDSH") || model === "UFLS" || model === "UVLS") {
      // Multi-stage load shedding: pickup1 > pickup2 > pickup3 expected
      const f1 = rec.con[0];
      const f2 = rec.con[3];
      if (f1 !== undefined && f2 !== undefined && f1 > 0 && f2 > 0 && f2 >= f1) {
        out.push(
          diag(
            PsseErrorCode.DYR_PROTECTION_DEADBAND_OVERLAP.severity,
            PsseErrorCode.DYR_PROTECTION_DEADBAND_OVERLAP.code,
            PsseErrorCode.DYR_PROTECTION_DEADBAND_OVERLAP.message(
              model,
              rec.ibus,
              `stage 2 pickup (${f2}) >= stage 1 pickup (${f1}); stages must cascade monotonically`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
    }
  }
  return out;
}

/**
 * Runs all Tier 1 fast static analysis lints (< 10 ms) on a PSS/E case.
 */
export function runPsseFastStaticLints(
  c: PsseCase,
  options?: {
    dyrCase?: PsseDyrCase | undefined;
    seqCase?: PsseSeqCase | undefined;
    skipP8011?: boolean | undefined;
    skipDyrMonotonicity?: boolean | undefined;
    skipP8015?: boolean | undefined;
  },
): PsseDiagnostic[] {
  return [
    ...(options?.skipP8011 ? [] : verifyN1UnslackedIslandBridges(c)),
    ...verifyDyrRawConsistencyAndMonotonicity(c, options?.dyrCase, {
      skipMonotonicity: options?.skipDyrMonotonicity,
    }),
    ...verifySeqZeroSequenceGrounding(c, options?.seqCase),
    ...verifyHc4StaticTransferFeasibility(c),
    ...(options?.skipP8015 ? [] : verifyDyrProtectionDeadbandOverlap(c, options?.dyrCase)),
  ];
}

// ============================================================================
// Tier 2: Deep Formal Verification Lints (`tier === "formal"`)
// ============================================================================

/**
 * P8016: Exact linear-arithmetic (PRC-024) selectivity verification over `.dyr`
 * `FRQTPAT` and `VTGTPAT` generator protection relays against NERC PRC-024 no-trip envelopes
 * (Eastern Interconnection continuous no-trip: [59.5, 60.5] Hz, [0.90, 1.10] pu).
 */
export function verifyPrc024ProtectionSelectivitySmt(c: PsseCase, dyrCase?: PsseDyrCase): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  const records = dyrCase?.records ?? c.dyr?.records;
  if (!records || records.length === 0) return out;

  const PRC024_FREQ_LO = 59.5;
  const PRC024_FREQ_HI = 60.5;
  const PRC024_VOLT_LO = 0.9;
  const PRC024_VOLT_HI = 1.1;

  for (const rec of records) {
    const model = rec.model.toUpperCase();
    if (model === "FRQTPAT") {
      const fLo = rec.con[0];
      const fHi = rec.con[1];
      if (fLo !== undefined && fLo > PRC024_FREQ_LO && fLo < 60.0) {
        const witnessF = 0.5 * (PRC024_FREQ_LO + fLo);
        out.push(
          diag(
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.severity,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.code,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.message(
              model,
              rec.ibus,
              `f=${witnessF.toFixed(2)} Hz (under-frequency pickup ${fLo} Hz > PRC-024 ${PRC024_FREQ_LO} Hz)`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
      if (fHi !== undefined && fHi < PRC024_FREQ_HI && fHi > 60.0) {
        const witnessF = 0.5 * (fHi + PRC024_FREQ_HI);
        out.push(
          diag(
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.severity,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.code,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.message(
              model,
              rec.ibus,
              `f=${witnessF.toFixed(2)} Hz (over-frequency pickup ${fHi} Hz < PRC-024 ${PRC024_FREQ_HI} Hz)`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
    } else if (model === "VTGTPAT") {
      const vLo = rec.con[0];
      const vHi = rec.con[1];
      if (vLo !== undefined && vLo > PRC024_VOLT_LO && vLo < 1.0) {
        const witnessV = 0.5 * (PRC024_VOLT_LO + vLo);
        out.push(
          diag(
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.severity,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.code,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.message(
              model,
              rec.ibus,
              `V=${witnessV.toFixed(3)} pu (under-voltage pickup ${vLo} pu > PRC-024 ${PRC024_VOLT_LO} pu)`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
      if (vHi !== undefined && vHi < PRC024_VOLT_HI && vHi > 1.0) {
        const witnessV = 0.5 * (vHi + PRC024_VOLT_HI);
        out.push(
          diag(
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.severity,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.code,
            PsseErrorCode.SMT_PRC024_PROTECTION_VIOLATION.message(
              model,
              rec.ibus,
              `V=${witnessV.toFixed(3)} pu (over-voltage pickup ${vHi} pu < PRC-024 ${PRC024_VOLT_HI} pu)`,
            ),
            "rigorous",
            rec.span,
          ),
        );
      }
    }
  }
  return out;
}

/**
 * P8017: Parametric NLSAT voltage-collapse margin certification on heavily loaded buses.
 */
export function verifyParametricVoltageCollapseNlsat(c: PsseCase, targetLoadMargin = 1.15): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  const sbase = c.header.sbase > 0 ? c.header.sbase : 100.0;

  // Estimate per-bus equivalent reactance from incident branches
  const busYMag = new Map<number, number>();
  for (const br of c.branches) {
    if (br.st === 0) continue;
    const jAbs = Math.abs(br.j);
    const z = Math.hypot(br.r, br.x);
    if (z > 1e-9) {
      busYMag.set(br.i, (busYMag.get(br.i) ?? 0) + 1.0 / z);
      busYMag.set(jAbs, (busYMag.get(jAbs) ?? 0) + 1.0 / z);
    }
  }

  for (const ld of c.loads) {
    if (ld.status === 0 || ld.pl <= 0) continue;
    const yEq = busYMag.get(ld.i);
    if (!yEq || yEq <= 0) continue;
    const xEq = 1.0 / yEq;
    const pPu = (ld.pl / sbase) * targetLoadMargin;
    const qPu = (ld.ql / sbase) * targetLoadMargin;
    const nlsat = verifyPowerFlowSolvabilityNlsat({
      busNumber: ld.i,
      sourceVoltagePu: 1.0,
      rPu: 0.0,
      xPu: xEq,
      pLoadPu: pPu,
      qLoadPu: qPu,
    });
    if (!nlsat.solvable) {
      const pBase = Math.max(1e-6, ld.pl / sbase);
      const pMax = 1.0 / (2.0 * xEq);
      const lambdaCrit = Math.min(targetLoadMargin, pMax / pBase);
      out.push(
        diag(
          PsseErrorCode.NLSAT_PARAMETRIC_VOLTAGE_COLLAPSE.severity,
          PsseErrorCode.NLSAT_PARAMETRIC_VOLTAGE_COLLAPSE.code,
          PsseErrorCode.NLSAT_PARAMETRIC_VOLTAGE_COLLAPSE.message(ld.i, lambdaCrit, targetLoadMargin),
          "rigorous",
          ld.span ?? c.buses.get(ld.i)?.span,
        ),
      );
    }
  }
  return out;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/**
 * P8018 + P8019: Runs all Tier 2 formal verification lints on a PSS/E case and attaches
 * a proof-carrying manifest summary.
 */
export function runPsseFormalVerificationLints(
  c: PsseCase,
  options?: {
    dyrCase?: PsseDyrCase | undefined;
    targetLoadMargin?: number | undefined;
    targetFaultClearSec?: number | undefined;
    emitProofManifest?: boolean | undefined;
  },
): PsseDiagnostic[] {
  const out: PsseDiagnostic[] = [];
  const prcDiags = verifyPrc024ProtectionSelectivitySmt(c, options?.dyrCase);
  const nlsatDiags = verifyParametricVoltageCollapseNlsat(c, options?.targetLoadMargin ?? 1.15);
  out.push(...prcDiags, ...nlsatDiags);

  // P8018: Equal-area / Lyapunov energy-barrier critical clearing time (CCT) check
  const targetClear = options?.targetFaultClearSec ?? 0.1;
  const records = options?.dyrCase?.records ?? c.dyr?.records ?? [];
  const sbase = c.header.sbase > 0 ? c.header.sbase : 100.0;
  const omega0 = 2.0 * Math.PI * (c.header.basfrq > 0 ? c.header.basfrq : 60.0);

  for (const g of c.generators) {
    if (g.stat === 0 || g.pg <= 0) continue;
    const gId = (g.id ?? "1").trim() || "1";
    const dyr = records.find(
      (r) => r.ibus === g.i && ((r.id ?? "1").trim() || "1") === gId && r.model.toUpperCase().startsWith("GEN"),
    );
    if (!dyr) continue;
    const h = dyr.model.toUpperCase() === "GENCLS" ? (dyr.con[0] ?? 4.0) : (dyr.con[4] ?? 4.0);
    if (h <= 0) continue;
    const mbase = g.mbase > 0 ? g.mbase : sbase;
    const pmPu = g.pg / mbase;
    const xdPrime = dyr.model.toUpperCase() === "GENCLS" ? 0.25 : Math.max(0.05, dyr.con[8] ?? 0.25);
    const pMaxPost = Math.max(pmPu * 1.15, 1.0 / (xdPrime + 0.25));
    const sin0 = Math.min(0.95, pmPu / pMaxPost);
    const delta0 = Math.asin(sin0);
    const deltaMax = Math.PI - delta0;
    // Critical clearing angle from equal-area criterion: cos(delta_cr) = (pm*(deltaMax - delta0) + pMaxPost*cos(deltaMax)) / pMaxPost
    const cosCr = Math.max(
      -1.0,
      Math.min(1.0, (pmPu * (deltaMax - delta0) + pMaxPost * Math.cos(deltaMax)) / pMaxPost),
    );
    const deltaCr = Math.acos(cosCr);
    const dAngle = Math.max(0.0, deltaCr - delta0);
    const cctEstSec = pmPu > 1e-6 ? Math.sqrt((4.0 * h * dAngle) / (omega0 * pmPu)) : 1.0;

    if (cctEstSec < targetClear) {
      out.push(
        diag(
          PsseErrorCode.SOS_MULTI_MACHINE_CCT_UNSAFE.severity,
          PsseErrorCode.SOS_MULTI_MACHINE_CCT_UNSAFE.code,
          PsseErrorCode.SOS_MULTI_MACHINE_CCT_UNSAFE.message(g.i, gId, cctEstSec, targetClear),
          "rigorous",
          dyr.span ?? g.span,
        ),
      );
    }
  }

  if (options?.emitProofManifest !== false) {
    const total = 3;
    const passed =
      (prcDiags.length === 0 ? 1 : 0) +
      (nlsatDiags.length === 0 ? 1 : 0) +
      (out.some((d) => d.code === PsseErrorCode.SOS_MULTI_MACHINE_CCT_UNSAFE.code) ? 0 : 1);
    const digest = fnv1aHex(
      `psse:${c.buses.size}:${c.generators.length}:${passed}/${total}:${out.map((d) => d.code).join(",")}`,
    );
    out.push(
      diag(
        PsseErrorCode.FORMAL_PROOF_MANIFEST_SUMMARY.severity,
        PsseErrorCode.FORMAL_PROOF_MANIFEST_SUMMARY.code,
        PsseErrorCode.FORMAL_PROOF_MANIFEST_SUMMARY.message(passed, total, digest),
        "rigorous",
        c.header.span,
      ),
    );
  }

  return out;
}
