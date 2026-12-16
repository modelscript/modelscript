// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Direct Linear-Memory DAE Arena Lowering for Coupled Reservoir-Network Systems.
 *
 * Emits into `DAEBuilder`:
 *   1. Reservoir states: `P_avg`, `S_w`, `Np`, `Q_oil_total`
 *   2. Well variables & IPR + tubing coupling: `P_wf_<well>`, `q_oil_<well>`
 *   3. Surface node pressures `P_node_<name>` & pipe flows `q_conn_<conn>`
 *   4. Pipe pressure-drop algebraic equations & nodal conservation laws
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import { computeConnectionBaseResistance, computeWellProductivityIndex } from "../solvers/coupled-network-solver.js";
import type { NexusDeck } from "../types.js";

export interface NexusDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function lowerNexusToDae(deck: NexusDeck, options?: NexusDaeOptions): DAEBuilder {
  const modelName = sanitizeId(options?.modelName ?? (deck.title || "NexusCoupledModel"));
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const isEnglish = deck.units === "ENGLISH";
  const bblPerFt3 = 1.0 / 5.614583;
  const g = deck.grid;
  const totalCells = Math.max(1, g.nx) * Math.max(1, g.ny) * Math.max(1, g.nz);
  const vBulkTotal = Math.max(1e-3, g.dx) * Math.max(1e-3, g.dy) * Math.max(1e-3, g.dz) * totalCells;
  const vPoreRaw = vBulkTotal * Math.max(1e-4, g.poro);
  const vPore = isEnglish ? vPoreRaw * bblPerFt3 : vPoreRaw;

  const boi = 1.25;
  const muO = 1.2;
  const ct = isEnglish ? 1.2e-5 : 1.7e-4;
  const initP = deck.initialPressure;
  const initSw = deck.initialSwat;
  const defaultSinkP = isEnglish ? 250.0 : 20.0;
  const rTubing = isEnglish ? 0.04 : 0.008;

  // 1. Reservoir state variables
  const pAvgVar = dae.addVariable("P_avg", VarType.Real, Variability.Continuous, Causality.Local, initP);
  const swVar = dae.addVariable("S_w", VarType.Real, Variability.Continuous, Causality.Local, initSw);
  const npVar = dae.addVariable("Np", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const qOilTotVar = dae.addVariable("Q_oil_total", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

  // 2. Surface network node pressures
  const nodePressureVars = new Map<string, number>();
  for (const node of deck.network.nodes.values()) {
    const safeNode = sanitizeId(node.name);
    const pInit = node.fixedPressure ?? Math.max(defaultSinkP, 0.45 * initP);
    const pVar = dae.addVariable(`P_node_${safeNode}`, VarType.Real, Variability.Continuous, Causality.Local, pInit);
    nodePressureVars.set(node.name, pVar);

    if ((node.type === "SEPARATOR" || node.type === "SINK") && node.fixedPressure !== undefined) {
      dae.addEquation(EqKind.Simple, dae.addName(pVar), dae.addRealLiteral(node.fixedPressure));
    }
  }

  // 3. Well variables & subsurface-to-surface coupling
  let sumOilRateExpr: number | null = null;
  const nodeIncomingExprs = new Map<string, number[]>();
  const nodeOutgoingExprs = new Map<string, number[]>();
  for (const nodeName of deck.network.nodes.keys()) {
    nodeIncomingExprs.set(nodeName, []);
    nodeOutgoingExprs.set(nodeName, []);
  }

  for (const well of deck.wells.values()) {
    const safeWell = sanitizeId(well.name);
    const pWfVar = dae.addVariable(
      `P_wf_${safeWell}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0.7 * initP,
    );
    const qOilVar = dae.addVariable(`q_oil_${safeWell}`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);

    const wi = computeWellProductivityIndex(deck, well);
    const pi = wi / Math.max(0.1, muO * boi);

    // Peaceman IPR: q_oil = PI * (P_avg - P_wf)
    const dPExpr = dae.addBinaryExpr(BinOp.Sub, dae.addName(pAvgVar), dae.addName(pWfVar));
    const iprRhs = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(pi), dPExpr);
    dae.addEquation(EqKind.Simple, dae.addName(qOilVar), iprRhs);

    const qRef = dae.addName(qOilVar);
    sumOilRateExpr = sumOilRateExpr === null ? qRef : dae.addBinaryExpr(BinOp.Add, sumOilRateExpr, qRef);

    // Coupling to surface wellhead node if present
    const whNodeName = deck.network.wellheads.get(well.name);
    const whNodeVar = whNodeName ? nodePressureVars.get(whNodeName) : undefined;
    if (whNodeName && whNodeVar !== undefined) {
      // P_wf = P_node_<wh> + R_tubing * q_oil
      const tubLoss = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(rTubing), dae.addName(qOilVar));
      const rhs = dae.addBinaryExpr(BinOp.Add, dae.addName(whNodeVar), tubLoss);
      dae.addEquation(EqKind.Simple, dae.addName(pWfVar), rhs);
      nodeIncomingExprs.get(whNodeName)?.push(dae.addName(qOilVar));
    } else {
      dae.addEquation(EqKind.Simple, dae.addName(pWfVar), dae.addRealLiteral(isEnglish ? 2000.0 : 140.0));
    }
  }

  // 4. Surface connection pipe pressure-drop algebraic equations
  for (const conn of deck.network.connections) {
    const safeConn = sanitizeId(conn.name);
    const qConnVar = dae.addVariable(`q_conn_${safeConn}`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const fromVar = nodePressureVars.get(conn.fromNode);
    const toVar = nodePressureVars.get(conn.toNode);

    if (fromVar !== undefined && toVar !== undefined) {
      const rPipe = computeConnectionBaseResistance(deck, conn);
      // P_node_<from> - P_node_<to> = R_pipe * q_conn_<conn>
      const lhs = dae.addBinaryExpr(BinOp.Sub, dae.addName(fromVar), dae.addName(toVar));
      const rhs = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(rPipe), dae.addName(qConnVar));
      dae.addEquation(EqKind.Simple, lhs, rhs);

      nodeOutgoingExprs.get(conn.fromNode)?.push(dae.addName(qConnVar));
      nodeIncomingExprs.get(conn.toNode)?.push(dae.addName(qConnVar));
    }
  }

  // 5. Surface nodal mass balance equations for non-sink nodes
  for (const node of deck.network.nodes.values()) {
    if ((node.type === "SEPARATOR" || node.type === "SINK") && node.fixedPressure !== undefined) {
      continue;
    }
    const inc = nodeIncomingExprs.get(node.name) ?? [];
    const out = nodeOutgoingExprs.get(node.name) ?? [];
    if (inc.length === 0 && out.length === 0) continue;

    const sumList = (exprs: number[]): number => {
      if (exprs.length === 0) return dae.addRealLiteral(0.0);
      let acc = exprs[0]!;
      for (let i = 1; i < exprs.length; i++) {
        acc = dae.addBinaryExpr(BinOp.Add, acc, exprs[i]!);
      }
      return acc;
    };

    dae.addEquation(EqKind.Simple, sumList(inc), sumList(out));
  }

  // 6. Total field rate and material balance ODEs
  dae.addEquation(EqKind.Simple, dae.addName(qOilTotVar), sumOilRateExpr ?? dae.addRealLiteral(0.0));
  dae.addEquation(EqKind.Simple, dae.addDer(npVar), dae.addName(qOilTotVar));

  const scaleP = -boi / Math.max(1e-6, vPore * ct);
  dae.addEquation(
    EqKind.Simple,
    dae.addDer(pAvgVar),
    dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(scaleP), dae.addName(qOilTotVar)),
  );

  const scaleSw = (0.1 * boi) / Math.max(1e-6, vPore);
  dae.addEquation(
    EqKind.Simple,
    dae.addDer(swVar),
    dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(scaleSw), dae.addName(qOilTotVar)),
  );

  return dae;
}
