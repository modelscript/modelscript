// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — EPANET 2.2 Binary Output (.out) & Text Report (.rpt) Codec.
 *
 * Uses `@modelscript/dsl` `defineBinaryCodec` for the EPANET 2.2 prolog/epilog layout.
 */

import { codec, defineBinaryCodec, staticByteSize } from "@modelscript/dsl";
import type { EpanetNetwork } from "../types.js";
import type { EpanetEpsResult } from "./extended-period-solver.js";

export const EPANET_OUT_MAGIC = 516114521;
export const EPANET_OUT_VERSION = 20012;

export const EPANET_OUT_PROLOG_CODEC = defineBinaryCodec({
  name: "epanet_out_prolog",
  endian: "le",
  root: codec.struct({
    magic: codec.i32("le"),
    version: codec.i32("le"),
    numNodes: codec.i32("le"),
    numResAndTanks: codec.i32("le"),
    numLinks: codec.i32("le"),
    numPumps: codec.i32("le"),
    numValves: codec.i32("le"),
    qualFlag: codec.i32("le"),
    traceNodeIdx: codec.i32("le"),
    unitsFlag: codec.i32("le"),
    pressFlag: codec.i32("le"),
    reportStartSec: codec.i32("le"),
    reportStepSec: codec.i32("le"),
    durationSec: codec.i32("le"),
    numPeriods: codec.i32("le"),
  }),
});

export interface EpanetOutReadResult {
  magic: number;
  version: number;
  numNodes: number;
  numLinks: number;
  numPeriods: number;
  nodeDemands: Float32Array[];
  nodeHeads: Float32Array[];
  nodePressures: Float32Array[];
  linkFlows: Float32Array[];
  linkVelocities: Float32Array[];
}

export function writeEpanetOutBinary(net: EpanetNetwork, eps: EpanetEpsResult): Uint8Array {
  const prologSize = staticByteSize(EPANET_OUT_PROLOG_CODEC.root) ?? 60;
  const allNodes = [
    ...net.junctions.map((j) => j.id),
    ...net.reservoirs.map((r) => r.id),
    ...net.tanks.map((t) => t.id),
  ];
  const allLinks = [...net.pipes.map((p) => p.id), ...net.pumps.map((pu) => pu.id), ...net.valves.map((v) => v.id)];

  const nNodes = allNodes.length;
  const nLinks = allLinks.length;
  const nPeriods = eps.steps.length;
  const periodFloats = nNodes * 3 + nLinks * 2;
  const totalBytes = prologSize + nPeriods * periodFloats * 4 + 16;

  const buf = new ArrayBuffer(totalBytes);
  const dv = new DataView(buf);

  dv.setInt32(0, EPANET_OUT_MAGIC, true);
  dv.setInt32(4, EPANET_OUT_VERSION, true);
  dv.setInt32(8, nNodes, true);
  dv.setInt32(12, net.reservoirs.length + net.tanks.length, true);
  dv.setInt32(16, nLinks, true);
  dv.setInt32(20, net.pumps.length, true);
  dv.setInt32(24, net.valves.length, true);
  dv.setInt32(28, 0, true);
  dv.setInt32(32, 0, true);
  dv.setInt32(36, 0, true);
  dv.setInt32(40, 0, true);
  dv.setInt32(44, 0, true);
  dv.setInt32(48, Math.round((net.options.reportStepHours ?? net.options.hydraulicStepHours ?? 1) * 3600), true);
  dv.setInt32(52, Math.round((net.options.durationHours ?? 24) * 3600), true);
  dv.setInt32(56, nPeriods, true);

  let off = prologSize;
  for (const step of eps.steps) {
    for (const nid of allNodes) {
      dv.setFloat32(off, step.nodeDemands.get(nid) ?? step.nodeDemands.get(nid.toLowerCase()) ?? 0, true);
      off += 4;
    }
    for (const nid of allNodes) {
      dv.setFloat32(off, step.nodeHeads.get(nid) ?? 0, true);
      off += 4;
    }
    for (const nid of allNodes) {
      dv.setFloat32(off, step.nodePressures.get(nid) ?? 0, true);
      off += 4;
    }
    for (const lid of allLinks) {
      dv.setFloat32(off, step.linkFlows.get(lid) ?? 0, true);
      off += 4;
    }
    for (const lid of allLinks) {
      dv.setFloat32(off, step.linkVelocities.get(lid) ?? 0, true);
      off += 4;
    }
  }

  // Epilog: numPeriods + magic
  dv.setInt32(off, nPeriods, true);
  dv.setInt32(off + 4, 0, true);
  dv.setInt32(off + 8, EPANET_OUT_MAGIC, true);
  return new Uint8Array(buf);
}

export function readEpanetOutBinary(bytes: Uint8Array): EpanetOutReadResult {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getInt32(0, true);
  if (magic !== EPANET_OUT_MAGIC) {
    throw new Error(`Invalid EPANET .out magic number: ${magic}`);
  }
  const version = dv.getInt32(4, true);
  const numNodes = dv.getInt32(8, true);
  const numLinks = dv.getInt32(16, true);
  const numPeriods = dv.getInt32(56, true);
  const prologSize = staticByteSize(EPANET_OUT_PROLOG_CODEC.root) ?? 60;

  const nodeDemands: Float32Array[] = [];
  const nodeHeads: Float32Array[] = [];
  const nodePressures: Float32Array[] = [];
  const linkFlows: Float32Array[] = [];
  const linkVelocities: Float32Array[] = [];

  let off = prologSize;
  for (let p = 0; p < numPeriods; p++) {
    const d = new Float32Array(numNodes);
    const h = new Float32Array(numNodes);
    const pr = new Float32Array(numNodes);
    const q = new Float32Array(numLinks);
    const v = new Float32Array(numLinks);

    for (let i = 0; i < numNodes; i++) {
      d[i] = dv.getFloat32(off, true);
      off += 4;
    }
    for (let i = 0; i < numNodes; i++) {
      h[i] = dv.getFloat32(off, true);
      off += 4;
    }
    for (let i = 0; i < numNodes; i++) {
      pr[i] = dv.getFloat32(off, true);
      off += 4;
    }
    for (let i = 0; i < numLinks; i++) {
      q[i] = dv.getFloat32(off, true);
      off += 4;
    }
    for (let i = 0; i < numLinks; i++) {
      v[i] = dv.getFloat32(off, true);
      off += 4;
    }

    nodeDemands.push(d);
    nodeHeads.push(h);
    nodePressures.push(pr);
    linkFlows.push(q);
    linkVelocities.push(v);
  }

  return {
    magic,
    version,
    numNodes,
    numLinks,
    numPeriods,
    nodeDemands,
    nodeHeads,
    nodePressures,
    linkFlows,
    linkVelocities,
  };
}

function formatHms(timeSeconds: number): string {
  const totalSec = Math.max(0, Math.round(timeSeconds));
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return `${String(hh).padStart(4, " ")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

export function formatEpanetRpt(net: EpanetNetwork, eps: EpanetEpsResult): string {
  const nowStr = new Date().toUTCString().replace(" GMT", "");
  const lines: string[] = [];
  lines.push(`Page 1                                    ${nowStr}`);
  lines.push("******************************************************************");
  lines.push("*                           E P A N E T                          *");
  lines.push("*                   Hydraulic and Water Quality                  *");
  lines.push("*                   Analysis for Pipe Networks                   *");
  lines.push("*                  ModelScript EPANET 2.3-Compat                 *");
  lines.push("******************************************************************");
  lines.push(`Analysis begun ${nowStr}`);
  lines.push(" ");
  lines.push("Hydraulic Status:");
  lines.push("-----------------------------------------------------------------------");

  for (const step of eps.steps) {
    const hms = formatHms(step.timeSeconds);
    for (const ev of step.statusEvents ?? []) {
      lines.push(`${hms}: ${ev}`);
    }
    lines.push(`${hms}: Balancing the network:`);
    const trace = step.trialTrace ?? [];
    if (trace.length > 0) {
      for (const tr of trace) {
        lines.push(
          `            Trial ${String(tr.trial).padStart(2, " ")}: relative flow change = ${tr.relFlowChange.toFixed(6)}`,
        );
      }
      const lastTr = trace[trace.length - 1]!;
      lines.push(
        `                      maximum  flow change = ${lastTr.maxFlowChange.toFixed(4)} for Link ${lastTr.maxFlowLinkId}`,
      );
      lines.push(
        `                      maximum  head error  = ${lastTr.maxHeadError.toFixed(4)} for Link ${lastTr.maxHeadLinkId}`,
      );
      lines.push(`${hms}: Balanced after ${trace.length} trials`);
    } else {
      lines.push(`${hms}: Balanced after ${step.iterations} trials`);
    }
    for (const t of net.tanks) {
      const lvl = step.tankLevels.get(t.id);
      if (lvl !== undefined) {
        lines.push(`${hms}: Tank ${t.id} at ${lvl.toFixed(2)} m`);
      }
    }
    lines.push(" ");
  }

  // Hydraulic Flow Balance (L/s) on last step
  const lastStep = eps.steps[eps.steps.length - 1];
  let consumerDemand = 0.0;
  let requestedDemand = 0.0;
  let totalInflow = 0.0;
  if (lastStep) {
    for (const j of net.junctions) {
      requestedDemand += j.demand;
      consumerDemand += lastStep.nodeDemands.get(j.id) ?? j.demand;
    }
    for (const r of net.reservoirs) {
      for (const p of net.pipes) {
        const q = lastStep.linkFlows.get(p.id) ?? 0;
        if (p.node1.toLowerCase() === r.id.toLowerCase()) totalInflow += q;
        else if (p.node2.toLowerCase() === r.id.toLowerCase()) totalInflow -= q;
      }
      for (const pu of net.pumps) {
        const q = lastStep.linkFlows.get(pu.id) ?? 0;
        if (pu.node1.toLowerCase() === r.id.toLowerCase()) totalInflow += q;
        else if (pu.node2.toLowerCase() === r.id.toLowerCase()) totalInflow -= q;
      }
    }
  }
  const deficit = Math.max(0.0, requestedDemand - consumerDemand);
  const storageFlow = consumerDemand - totalInflow;
  const flowRatio = consumerDemand > 1e-9 ? totalInflow / consumerDemand : 1.0;

  lines.push("Hydraulic Flow Balance (L/s)");
  lines.push("================================");
  lines.push(`Total Inflow:            ${totalInflow.toFixed(3).padStart(7, " ")}`);
  lines.push(`Consumer Demand:         ${consumerDemand.toFixed(3).padStart(7, " ")}`);
  lines.push(`Demand Deficit:          ${deficit.toFixed(3).padStart(7, " ")}`);
  lines.push(`Emitter Flow:              0.000`);
  lines.push(`Leakage Flow:              0.000`);
  lines.push(`Total Outflow:           ${consumerDemand.toFixed(3).padStart(7, " ")}`);
  lines.push(`Storage Flow:            ${storageFlow.toFixed(3).padStart(7, " ")}`);
  lines.push(`Flow Ratio:              ${flowRatio.toFixed(3).padStart(7, " ")}`);
  lines.push("================================");
  lines.push(`Analysis ended ${nowStr}`);
  return lines.join("\n");
}
