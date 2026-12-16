// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Coupled Subsurface + Surface Network Modelica 3.x Projection.
 */

import { computeConnectionBaseResistance, computeWellProductivityIndex } from "../solvers/coupled-network-solver.js";
import type { NexusDeck } from "../types.js";

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function nexusToModelica(deck: NexusDeck, modelName = "NexusCoupledField"): string {
  const safeModelName = sanitizeId(modelName);
  const lines: string[] = [];

  const isEnglish = deck.units === "ENGLISH";
  const pUnit = isEnglish ? "psi" : "bar";
  const rateUnit = isEnglish ? "stb/d" : "sm3/d";
  const bblPerFt3 = 1.0 / 5.614583;
  const g = deck.grid;
  const totalCells = Math.max(1, g.nx) * Math.max(1, g.ny) * Math.max(1, g.nz);
  const vBulkTotal = Math.max(1e-3, g.dx) * Math.max(1e-3, g.dy) * Math.max(1e-3, g.dz) * totalCells;
  const vPoreRaw = vBulkTotal * Math.max(1e-4, g.poro);
  const vPore = isEnglish ? vPoreRaw * bblPerFt3 : vPoreRaw;

  const boi = 1.25;
  const muO = 1.2;
  const ct = isEnglish ? 1.2e-5 : 1.7e-4;
  const defaultSinkP = isEnglish ? 250.0 : 20.0;
  const rTubing = isEnglish ? 0.04 : 0.008;

  lines.push(`model ${safeModelName}`);
  lines.push(`  "Nexus Coupled Subsurface Reservoir and Surface Gathering Network Simulation"`);
  lines.push(``);
  lines.push(`  // --- Reservoir Parameters ---`);
  lines.push(`  parameter Integer nx = ${g.nx};`);
  lines.push(`  parameter Integer ny = ${g.ny};`);
  lines.push(`  parameter Integer nz = ${g.nz};`);
  lines.push(`  parameter Real dx = ${g.dx.toFixed(2)};`);
  lines.push(`  parameter Real dy = ${g.dy.toFixed(2)};`);
  lines.push(`  parameter Real dz = ${g.dz.toFixed(2)};`);
  lines.push(`  parameter Real poro = ${g.poro.toFixed(4)};`);
  lines.push(`  parameter Real permX = ${g.permX.toFixed(2)};`);
  lines.push(`  parameter Real Bo = ${boi.toFixed(4)};`);
  lines.push(`  parameter Real V_pore = ${vPore.toFixed(2)};`);
  lines.push(`  parameter Real ct = ${ct.toExponential(4)};`);
  lines.push(`  parameter Real R_tubing = ${rTubing.toFixed(4)};`);
  lines.push(``);

  lines.push(`  // --- Reservoir State Variables ---`);
  lines.push(`  Real P_avg(start = ${deck.initialPressure.toFixed(2)}) "Average reservoir pressure [${pUnit}]";`);
  lines.push(`  Real S_w(start = ${deck.initialSwat.toFixed(4)}) "Average water saturation";`);
  lines.push(`  Real Np(start = 0.0) "Cumulative oil production";`);
  lines.push(`  Real Q_oil_total "Total field oil rate [${rateUnit}]";`);
  lines.push(``);

  lines.push(`  // --- Wells (Peaceman IPR + Tubing Coupling) ---`);
  for (const well of deck.wells.values()) {
    const wName = sanitizeId(well.name);
    const wi = computeWellProductivityIndex(deck, well);
    const pi = wi / Math.max(0.1, muO * boi);
    lines.push(`  parameter Real PI_${wName} = ${pi.toFixed(4)} "Well productivity index";`);
    lines.push(`  Real P_wf_${wName}(start = ${(0.7 * deck.initialPressure).toFixed(2)}) "BHP [${pUnit}]";`);
    lines.push(`  Real q_oil_${wName}(start = 0.0) "Well oil rate [${rateUnit}]";`);
  }
  lines.push(``);

  lines.push(`  // --- Surface Gathering Network Nodes & Connections ---`);
  for (const node of deck.network.nodes.values()) {
    const nName = sanitizeId(node.name);
    const pStart = node.fixedPressure ?? Math.max(defaultSinkP, 0.45 * deck.initialPressure);
    lines.push(`  Real P_node_${nName}(start = ${pStart.toFixed(2)}) "Node ${node.name} (${node.type}) [${pUnit}]";`);
  }
  for (const conn of deck.network.connections) {
    const cName = sanitizeId(conn.name);
    const rPipe = computeConnectionBaseResistance(deck, conn);
    lines.push(`  parameter Real R_conn_${cName} = ${rPipe.toExponential(4)} "Hydraulic resistance";`);
    lines.push(`  Real q_conn_${cName}(start = 0.0) "Flow rate in ${conn.name} [${rateUnit}]";`);
  }
  lines.push(``);

  lines.push(`equation`);

  const oilRates: string[] = [];
  const nodeIncoming = new Map<string, string[]>();
  const nodeOutgoing = new Map<string, string[]>();
  for (const nodeName of deck.network.nodes.keys()) {
    nodeIncoming.set(nodeName, []);
    nodeOutgoing.set(nodeName, []);
  }

  for (const well of deck.wells.values()) {
    const wName = sanitizeId(well.name);
    oilRates.push(`q_oil_${wName}`);
    lines.push(`  q_oil_${wName} = PI_${wName} * (P_avg - P_wf_${wName});`);

    const whNode = deck.network.wellheads.get(well.name);
    if (whNode && deck.network.nodes.has(whNode)) {
      const safeWh = sanitizeId(whNode);
      lines.push(`  P_wf_${wName} = P_node_${safeWh} + R_tubing * q_oil_${wName};`);
      nodeIncoming.get(whNode)?.push(`q_oil_${wName}`);
    } else {
      lines.push(`  P_wf_${wName} = ${(isEnglish ? 2000.0 : 140.0).toFixed(2)};`);
    }
  }

  for (const conn of deck.network.connections) {
    const cName = sanitizeId(conn.name);
    if (deck.network.nodes.has(conn.fromNode) && deck.network.nodes.has(conn.toNode)) {
      const fromSafe = sanitizeId(conn.fromNode);
      const toSafe = sanitizeId(conn.toNode);
      lines.push(`  P_node_${fromSafe} - P_node_${toSafe} = R_conn_${cName} * q_conn_${cName};`);
      nodeOutgoing.get(conn.fromNode)?.push(`q_conn_${cName}`);
      nodeIncoming.get(conn.toNode)?.push(`q_conn_${cName}`);
    }
  }

  for (const node of deck.network.nodes.values()) {
    const nName = sanitizeId(node.name);
    if ((node.type === "SEPARATOR" || node.type === "SINK") && node.fixedPressure !== undefined) {
      lines.push(`  P_node_${nName} = ${node.fixedPressure.toFixed(2)};`);
    } else {
      const inc = nodeIncoming.get(node.name) ?? [];
      const out = nodeOutgoing.get(node.name) ?? [];
      if (inc.length > 0 || out.length > 0) {
        const lhs = inc.length > 0 ? inc.join(" + ") : "0.0";
        const rhs = out.length > 0 ? out.join(" + ") : "0.0";
        lines.push(`  ${lhs} = ${rhs};`);
      }
    }
  }

  lines.push(`  Q_oil_total = ${oilRates.length > 0 ? oilRates.join(" + ") : "0.0"};`);
  lines.push(`  der(Np) = Q_oil_total;`);
  lines.push(`  der(P_avg) = -(Q_oil_total * Bo) / (V_pore * ct);`);
  lines.push(`  der(S_w) = (0.1 * Bo * Q_oil_total) / V_pore;`);
  lines.push(`end ${safeModelName};`);

  return lines.join("\n");
}
