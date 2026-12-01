// SPDX-License-Identifier: AGPL-3.0-or-later

import { AIG_FALSE, AIG_TRUE, AigGraph, aigIsInverted, aigNodeId, type AigLit } from "../aig.js";
import type { ExtraRootBinding } from "../techmap.js";
import { CELL_AREA_UM2, type CustomMacroSpec, type MappedGateCell, type MappedGateNetlist } from "./types.js";

function sanitizeCellIdPart(name: string): string {
  return name.replace(/\[(\d+)\]/g, "_$1").replace(/[^A-Za-z0-9_]/g, "_");
}

export function technologyMapAig(
  moduleName: string,
  aig: AigGraph,
  clockNet?: string,
  resetNet?: string,
  extra?: {
    preEmittedCells?: readonly MappedGateCell[] | undefined;
    extraRootBindings?: readonly ExtraRootBinding[] | undefined;
    customMacros?: Record<string, CustomMacroSpec> | undefined;
  },
): MappedGateNetlist {
  const extraBindings = extra?.extraRootBindings;
  const extraRoots = extraBindings?.map((b) => b.lit);
  const sweep = aig.sweepAndLevelize(extraRoots);
  const cells: MappedGateCell[] = [];
  const allNets = new Set<string>();
  const inputs: string[] = [];
  const outputs: string[] = [];

  for (const [piName, lit] of aig.primaryInputs) {
    const id = aigNodeId(lit);
    const node = aig.nodes[id];
    allNets.add(piName);
    if (node?.kind === "pi" && !node.isLatchQ) {
      inputs.push(piName);
    }
  }

  const posNetByNode = new Map<number, string>();
  const invNetByNode = new Map<number, string>();
  const usedCellIds = new Set<string>();
  const sinkLocalCounters = new Map<string, number>();
  let activeSinkSanitized = "top";

  const allocCellId = (baseId: string): string => {
    if (!usedCellIds.has(baseId)) {
      usedCellIds.add(baseId);
      return baseId;
    }
    let suffix = 2;
    while (usedCellIds.has(`${baseId}__${suffix}`)) suffix++;
    const unique = `${baseId}__${suffix}`;
    usedCellIds.add(unique);
    return unique;
  };

  const preEmittedById = new Map<string, MappedGateCell>();
  if (extra?.preEmittedCells) {
    for (const rawCell of extra.preEmittedCells) {
      const clonedInputs: Record<string, string> = { ...rawCell.inputs };
      const clonedOutputs: Record<string, string> = { ...rawCell.outputs };
      for (const n of Object.values(clonedInputs)) allNets.add(n);
      for (const n of Object.values(clonedOutputs)) allNets.add(n);
      const emittedCell: MappedGateCell = {
        id: allocCellId(rawCell.id),
        cellType: rawCell.cellType,
        ...(rawCell.macroName ? { macroName: rawCell.macroName } : {}),
        inputs: clonedInputs,
        outputs: clonedOutputs,
      };
      preEmittedById.set(rawCell.id, emittedCell);
      cells.push(emittedCell);
    }
  }

  const nextConeCellId = (): string => {
    const idx = sinkLocalCounters.get(activeSinkSanitized) ?? 0;
    sinkLocalCounters.set(activeSinkSanitized, idx + 1);
    return allocCellId(`c__${activeSinkSanitized}__${idx}`);
  };

  let tieLoNet: string | undefined;
  let tieHiNet: string | undefined;

  const getTieLo = (): string => {
    if (!tieLoNet) {
      tieLoNet = "__const_0";
      allNets.add(tieLoNet);
      cells.push({ id: allocCellId("tie__const_0"), cellType: "TIELO", inputs: {}, outputs: { Y: tieLoNet } });
    }
    return tieLoNet;
  };

  const getTieHi = (): string => {
    if (!tieHiNet) {
      tieHiNet = "__const_1";
      allNets.add(tieHiNet);
      cells.push({ id: allocCellId("tie__const_1"), cellType: "TIEHI", inputs: {}, outputs: { Y: tieHiNet } });
    }
    return tieHiNet;
  };

  const resolveLitNet = (lit: AigLit): string => {
    if (lit === AIG_FALSE) return getTieLo();
    if (lit === AIG_TRUE) return getTieHi();
    const id = aigNodeId(lit);
    const inv = aigIsInverted(lit);
    const node = aig.nodes[id]!;
    if (node.kind === "pi") {
      if (!inv) return node.name;
      let invNet = invNetByNode.get(id);
      if (!invNet) {
        invNet = `${node.name}__n`;
        invNetByNode.set(id, invNet);
        allNets.add(invNet);
        cells.push({ id: nextConeCellId(), cellType: "INV_X1", inputs: { A: node.name }, outputs: { Y: invNet } });
      }
      return invNet;
    }

    // Ensure positive node net exists
    let posNet = posNetByNode.get(id);
    if (!posNet && node.kind === "and") {
      if (sweep.liveMask[id] !== 1) {
        throw new Error(`AIG sweep inconsistency: reachable node ${id} missing from liveMask`);
      }
      const aNet = resolveLitNet(node.left);
      const bNet = resolveLitNet(node.right);
      posNet = `__n${id}`;
      posNetByNode.set(id, posNet);
      allNets.add(posNet);
      cells.push({
        id: nextConeCellId(),
        cellType: "AND2_X1",
        inputs: { A: aNet, B: bNet },
        outputs: { Y: posNet },
      });
    }
    posNet = posNet ?? getTieLo();
    if (!inv) return posNet;

    let invNet = invNetByNode.get(id);
    if (!invNet) {
      invNet = `__n${id}_b`;
      invNetByNode.set(id, invNet);
      allNets.add(invNet);
      cells.push({ id: nextConeCellId(), cellType: "INV_X1", inputs: { A: posNet }, outputs: { Y: invNet } });
    }
    return invNet;
  };

  // Map flip-flops
  for (const latch of aig.latches) {
    activeSinkSanitized = sanitizeCellIdPart(latch.name);
    const dNet = resolveLitNet(latch.dLit);
    const dWire = dNet === latch.name ? `${latch.name}__d` : dNet;
    allNets.add(latch.name);
    allNets.add(latch.clockNet);
    const dffId = allocCellId(`dff__${activeSinkSanitized}`);
    if (latch.resetNet && latch.resetVal === 1) {
      allNets.add(latch.resetNet);
      const dBarNet = `${latch.name}__d_n`;
      const qBarNet = `${latch.name}__q_n`;
      allNets.add(dBarNet);
      allNets.add(qBarNet);
      cells.push({
        id: allocCellId(`inv_d_${activeSinkSanitized}`),
        cellType: "INV_X1",
        inputs: { A: dWire },
        outputs: { Y: dBarNet },
      });
      cells.push({
        id: dffId,
        cellType: "DFFR_X1",
        inputs: { D: dBarNet, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: qBarNet },
      });
      cells.push({
        id: allocCellId(`inv_q_${activeSinkSanitized}`),
        cellType: "INV_X1",
        inputs: { A: qBarNet },
        outputs: { Y: latch.name },
      });
    } else if (latch.resetNet) {
      allNets.add(latch.resetNet);
      cells.push({
        id: dffId,
        cellType: "DFFR_X1",
        inputs: { D: dWire, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: latch.name },
      });
    } else {
      cells.push({
        id: dffId,
        cellType: "DFF_X1",
        inputs: { D: dWire, CLK: latch.clockNet },
        outputs: { Q: latch.name },
      });
    }
  }

  // Bind extra pin cones for pre-emitted macros (e.g., inferred SRAM_1RW control/address/data inputs)
  if (extraBindings) {
    for (const b of extraBindings) {
      activeSinkSanitized = sanitizeCellIdPart(`${b.targetCellId}_${b.pin}`);
      const srcNet = resolveLitNet(b.lit);
      allNets.add(srcNet);
      const targetCell = preEmittedById.get(b.targetCellId);
      if (targetCell) {
        targetCell.inputs[b.pin] = srcNet;
      }
    }
  }

  // Map primary outputs via buffers when needed so output port names are clean drivers
  for (const out of aig.outputs) {
    activeSinkSanitized = sanitizeCellIdPart(out.name);
    outputs.push(out.name);
    allNets.add(out.name);
    const srcNet = resolveLitNet(out.lit);
    if (srcNet !== out.name) {
      cells.push({
        id: nextConeCellId(),
        cellType: "BUF_X1",
        inputs: { A: srcNet },
        outputs: { Y: out.name },
      });
    }
  }

  // Compute topological logic depth and cell area
  const netDepth = new Map<string, number>();
  for (const inp of inputs) netDepth.set(inp, 0);
  let cellAreaUm2 = 0;
  let logicDepth = 0;
  for (const c of cells) {
    cellAreaUm2 +=
      c.macroName && extra?.customMacros?.[c.macroName]
        ? extra.customMacros[c.macroName]!.areaUm2
        : CELL_AREA_UM2[c.cellType];
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" || c.cellType === "SRAM_1RW" || c.cellType === "PLA_ROM") {
      for (const qNet of Object.values(c.outputs)) netDepth.set(qNet, 0);
      continue;
    }
    let maxIn = 0;
    for (const iNet of Object.values(c.inputs)) {
      maxIn = Math.max(maxIn, netDepth.get(iNet) ?? 0);
    }
    const d = maxIn + 1;
    logicDepth = Math.max(logicDepth, d);
    for (const oNet of Object.values(c.outputs)) netDepth.set(oNet, d);
  }

  return {
    moduleName,
    inputs,
    outputs,
    clockNet,
    resetNet,
    cells,
    nets: [...allNets],
    gateCount: cells.length,
    cellAreaUm2: Number(cellAreaUm2.toFixed(3)),
    logicDepth,
    ...(extra?.customMacros ? { customMacros: extra.customMacros } : {}),
  };
}

/**
 * Classifies synthesized cells into architectural floorplan groups (`pla`, `alu`, `datapath`, `control`)
 * and datapath bit-slice indices (`0..N-1`) using hierarchical signal naming and reverse cone propagation.
 */
export function annotateCellProvenance(netlist: MappedGateNetlist): void {
  const cells = netlist.cells;
  if (cells.length === 0) return;

  // Compute bit-width of each vector signal prefix from DFF Q outputs and primary ports
  const vectorMaxBit = new Map<string, number>();
  const registerVectorName = (sig: string): void => {
    const m = /^(.+)\[(\d+)\]$/.exec(sig);
    if (!m) return;
    const base = m[1]!;
    const bit = Number(m[2]);
    const prev = vectorMaxBit.get(base);
    if (prev === undefined || bit > prev) vectorMaxBit.set(base, bit);
  };
  for (const inp of netlist.inputs) registerVectorName(inp);
  for (const out of netlist.outputs) registerVectorName(out);
  for (const c of cells) {
    for (const outNet of Object.values(c.outputs)) registerVectorName(outNet);
  }

  const classifySignal = (sig: string): { group?: string | undefined; bitSlice?: number | undefined } => {
    const m = /^(.+)\[(\d+)\]$/.exec(sig);
    const base = m ? m[1]! : sig;
    const bit = m ? Number(m[2]) : undefined;
    const maxBit = vectorMaxBit.get(base) ?? 0;

    // Generic hierarchical submodule instance prefix (e.g. `ALU.OUT[3]`, `u_exec.sum[2]`, `mac.acc[7]`)
    const dotIdx = base.indexOf(".");
    if (dotIdx > 0 && !base.startsWith("__")) {
      const instPrefix = base.slice(0, dotIdx).toLowerCase();
      return {
        group: `sub:${instPrefix}`,
        bitSlice: bit !== undefined && maxBit >= 3 ? bit : undefined,
      };
    }

    // Wide vector registers / buses (>= 4 bits) -> datapath (excluding FSM state vectors)
    if (bit !== undefined && maxBit >= 3 && !/(?:^|\.|_)(?:state|fsm|cs|ns)$/i.test(base)) {
      return { group: "datapath", bitSlice: bit };
    }

    return { group: "control" };
  };

  // Build net -> driver cell index for reverse cone propagation
  const driverOfNet = new Map<string, number>();
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]!;
    for (const outNet of Object.values(c.outputs)) {
      driverOfNet.set(outNet, i);
    }
  }

  // Seed provenance on hard macros, flip-flops, and primary-output drivers
  const queue: number[] = [];
  const visited = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]!;
    if (c.cellType === "PLA_ROM") {
      c.regionGroup = "pla";
      visited[i] = 1;
      continue;
    }
    if (c.cellType === "SRAM_1RW") {
      if (!c.regionGroup) c.regionGroup = c.macroName?.startsWith("REGFILE_") ? "datapath" : "sram";
      visited[i] = 1;
      continue;
    }
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
      const qNet = c.outputs["Q"];
      if (qNet) {
        const cls = classifySignal(qNet);
        if (cls.group) c.regionGroup = cls.group;
        if (cls.bitSlice !== undefined) c.bitSlice = cls.bitSlice;
      }
      visited[i] = 1;
      queue.push(i);
    }
  }

  const outSet = new Set(netlist.outputs);
  for (let i = 0; i < cells.length; i++) {
    if (visited[i]) continue;
    const c = cells[i]!;
    for (const outNet of Object.values(c.outputs)) {
      if (outSet.has(outNet)) {
        const cls = classifySignal(outNet);
        if (cls.group) c.regionGroup = cls.group;
        if (cls.bitSlice !== undefined) c.bitSlice = cls.bitSlice;
        visited[i] = 1;
        queue.push(i);
        break;
      }
    }
  }

  // Reverse BFS through combinational fanin cones so each gate inherits its sink's region & bit-slice
  let qHead = 0;
  while (qHead < queue.length) {
    const sinkIdx = queue[qHead++]!;
    const sink = cells[sinkIdx]!;
    for (const [pin, inNet] of Object.entries(sink.inputs)) {
      if (pin === "CLK" || pin === "RST" || pin === "R") continue;
      const drvIdx = driverOfNet.get(inNet);
      if (drvIdx === undefined || visited[drvIdx]) continue;
      const drv = cells[drvIdx]!;
      if (
        drv.cellType === "DFF_X1" ||
        drv.cellType === "DFFR_X1" ||
        drv.cellType === "SRAM_1RW" ||
        drv.cellType === "PLA_ROM"
      ) {
        continue;
      }
      drv.regionGroup = sink.regionGroup;
      drv.bitSlice = sink.bitSlice;
      visited[drvIdx] = 1;
      queue.push(drvIdx);
    }
  }
}
