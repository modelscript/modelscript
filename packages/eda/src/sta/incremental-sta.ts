// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DEFAULT_CLEANROOM_LIBERTY,
  bilinearLookupNldm,
  type LibertyCell,
  type LibertyLibrary,
} from "../formats/liberty.js";
import type { SdcConstraints } from "../formats/sdc.js";
import { computeSpefElmoreDelayNs, type SpefDesign } from "../formats/spef.js";
import { Hasher64 } from "../incremental/hash.js";
import type { MappedGateCell, MappedGateNetlist } from "../synth/synthesize.js";
import {
  TimingAffineForm,
  type AffineStaOptions,
  type AffineStaResult,
  type EndpointSlackSummary,
} from "./affine-sta.js";

export interface IncrementalStaRunResult {
  result: AffineStaResult;
  propagatedCells: number;
  mode: "cold" | "cone-eco" | "clock-only";
}

interface CachedCellSnapshot {
  id: string;
  cellType: string;
  signature: string;
  outNet: string | undefined;
  inputNets: string[];
}

interface CachedSeqDriver {
  id: string;
  cellType: string;
  clkNet: string | undefined;
  outputPins: Array<{ pin: string; net: string; loadFf: number; wireRc: number }>;
}

interface StaSessionCache {
  netlist: MappedGateNetlist;
  netlistStructHash: string;
  liberty: LibertyLibrary;
  libertyHash: string;
  spef: SpefDesign | undefined;
  spefHash: string | null;
  pPct: number;
  vPct: number;
  tPct: number;
  ocvPct: number;
  inputDelaysHash: string;
  inputDelaysMap: Map<string, number>;
  hasCycle: boolean;
  topoCells: MappedGateCell[];
  combCellsById: Map<string, CachedCellSnapshot>;
  seqDriversById: Map<string, CachedSeqDriver>;
  capByNet: Map<string, number>;
  wireRcByNet: Map<string, number>;
  netArrival: Map<string, TimingAffineForm>;
  netSlew: Map<string, number>;
  netPredCell: Map<string, { cellId: string; inNet: string }>;
  netArrivalWindows: Record<string, [number, number]>;
}

const libertyHashCache = new WeakMap<LibertyLibrary, string>();
const spefHashCache = new WeakMap<SpefDesign, string>();

function getLibertyHash(liberty: LibertyLibrary): string {
  const cached = libertyHashCache.get(liberty);
  if (cached) return cached;
  const h = new Hasher64()
    .mixString("liberty")
    .mixString(liberty.name)
    .mixNumber(liberty.timeUnitNs)
    .mixNumber(liberty.capUnitFf)
    .mixNumber(liberty.nominalVoltageV)
    .mixNumber(liberty.nominalTempC);
  const cellNames = Object.keys(liberty.cells).sort();
  h.mixUint32(cellNames.length);
  for (const cname of cellNames) {
    h.mixString(cname);
    h.mixString(JSON.stringify(liberty.cells[cname]));
  }
  const digest = h.digestHex();
  libertyHashCache.set(liberty, digest);
  return digest;
}

function getSpefHash(spef: SpefDesign | undefined): string {
  if (!spef) return "no-spef";
  const cached = spefHashCache.get(spef);
  if (cached) return cached;
  const h = new Hasher64().mixString("spef").mixString(spef.designName);
  const netNames = Object.keys(spef.nets).sort();
  h.mixUint32(netNames.length);
  for (const netName of netNames) {
    const net = spef.nets[netName]!;
    h.mixString(netName);
    h.mixNumber(net.totalCapFf);
    h.mixNumber(computeSpefElmoreDelayNs(net));
  }
  const digest = h.digestHex();
  spefHashCache.set(spef, digest);
  return digest;
}

function hashInputDelays(
  inputs: readonly string[],
  sdc?: SdcConstraints,
): {
  hash: string;
  map: Map<string, number>;
} {
  const h = new Hasher64().mixUint32(inputs.length);
  const map = new Map<string, number>();
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i]!;
    const val = sdc?.inputDelaysNs[inp] ?? 0.12;
    h.mixString(inp);
    h.mixNumber(val);
    map.set(inp, val);
  }
  return { hash: h.digestHex(), map };
}

function hashNetlistTopology(netlist: MappedGateNetlist): string {
  const h = new Hasher64()
    .mixString("sta-netlist")
    .mixString(netlist.moduleName)
    .mixUint32(netlist.inputs.length)
    .mixUint32(netlist.outputs.length)
    .mixUint32(netlist.nets.length)
    .mixUint32(netlist.cells.length);
  for (const inp of netlist.inputs) h.mixString(inp);
  for (const out of netlist.outputs) h.mixString(out);
  for (const c of netlist.cells) {
    h.mixString(c.id);
    h.mixString(c.cellType);
    h.mixStringRecord(c.inputs);
    h.mixStringRecord(c.outputs);
  }
  return h.digestHex();
}

function isSequentialCellType(cellType: string): boolean {
  return cellType === "DFF_X1" || cellType === "DFFR_X1" || cellType === "SRAM_1RW" || cellType === "PLA_ROM";
}

function cellSignature(cell: MappedGateCell): string {
  const outY = cell.outputs["Y"];
  const inA = cell.inputs["A"];
  if (outY !== undefined && inA !== undefined && Object.keys(cell.outputs).length === 1) {
    const inCount = Object.keys(cell.inputs).length;
    if (inCount === 1) return `${cell.cellType}|A=${inA}|Y=${outY}`;
    const inB = cell.inputs["B"];
    if (inCount === 2 && inB !== undefined) return `${cell.cellType}|A=${inA},B=${inB}|Y=${outY}`;
  }
  const inKeys = Object.keys(cell.inputs).sort();
  const outKeys = Object.keys(cell.outputs).sort();
  const inStr = inKeys.map((k) => `${k}=${cell.inputs[k]}`).join(",");
  const outStr = outKeys.map((k) => `${k}=${cell.outputs[k]}`).join(",");
  return `${cell.cellType}|${inStr}|${outStr}`;
}

function getNetFanoutCapFf(
  netlist: MappedGateNetlist,
  liberty: LibertyLibrary,
  spef?: SpefDesign,
): Map<string, number> {
  const capByNet = new Map<string, number>();
  for (const net of netlist.nets) {
    const wireCap = spef?.nets[net]?.totalCapFf ?? 1.8;
    capByNet.set(net, wireCap);
  }
  for (const c of netlist.cells) {
    const libCell = liberty.cells[c.cellType];
    for (const [pin, net] of Object.entries(c.inputs)) {
      const pinCap = libCell?.pins[pin]?.capacitanceFf ?? 2.4;
      capByNet.set(net, (capByNet.get(net) ?? 1.8) + pinCap);
    }
  }
  return capByNet;
}

function getWireRcByNet(netlist: MappedGateNetlist, spef?: SpefDesign): Map<string, number> {
  const wireRcByNet = new Map<string, number>();
  if (!spef) return wireRcByNet;
  for (const net of netlist.nets) {
    const sp = spef.nets[net];
    if (sp) {
      wireRcByNet.set(net, computeSpefElmoreDelayNs(sp));
    }
  }
  for (const c of netlist.cells) {
    for (const net of Object.values(c.outputs)) {
      if (!wireRcByNet.has(net)) {
        const sp = spef.nets[net];
        if (sp) wireRcByNet.set(net, computeSpefElmoreDelayNs(sp));
      }
    }
  }
  return wireRcByNet;
}

function buildTopologicalOrder(combCells: readonly MappedGateCell[]): {
  topoCells: MappedGateCell[];
  hasCycle: boolean;
} {
  const driverIdxByOutNet = new Map<string, number>();
  for (let i = 0; i < combCells.length; i++) {
    for (const outNet of Object.values(combCells[i]!.outputs)) {
      driverIdxByOutNet.set(outNet, i);
    }
  }

  const topoCells: MappedGateCell[] = [];
  const dfsState = new Uint8Array(combCells.length);
  const dfsStack: Array<{ idx: number; stage: 0 | 1 }> = [];
  let hasCycle = false;

  for (let root = 0; root < combCells.length; root++) {
    if (dfsState[root] !== 0) continue;
    dfsStack.push({ idx: root, stage: 0 });
    while (dfsStack.length > 0) {
      const top = dfsStack.pop()!;
      const idx = top.idx;
      if (top.stage === 0) {
        if (dfsState[idx] !== 0) continue;
        dfsState[idx] = 1;
        dfsStack.push({ idx, stage: 1 });
        for (const inNet of Object.values(combCells[idx]!.inputs)) {
          const pred = driverIdxByOutNet.get(inNet);
          if (pred === undefined) continue;
          const st = dfsState[pred]!;
          if (st === 1) {
            hasCycle = true;
          } else if (st === 0) {
            dfsStack.push({ idx: pred, stage: 0 });
          }
        }
      } else if (dfsState[idx] !== 2) {
        dfsState[idx] = 2;
        topoCells.push(combCells[idx]!);
      }
    }
  }

  return { topoCells, hasCycle };
}

function getSramPinTiming(libCell: LibertyCell | undefined, pinName: string, isOutput: boolean) {
  if (!libCell) return undefined;
  const direct = libCell.pins[pinName]?.timings[0];
  if (direct) return direct;
  if (isOutput) {
    return libCell.pins["RDATA"]?.timings[0];
  }
  return libCell.pins["WE"]?.timings[0];
}

/**
 * Stateful Cone-Incremental Set-Based Affine Static Timing Analysis (STA) session.
 *
 * Supports three execution modes:
 * - `"clock-only"`: Re-evaluates only endpoint slacks, critical path, and `maxFreqMHz` (`propagatedCells = 0`)
 *   when only `clockPeriodNs`, `clockUncertaintyNs`, or output delays change.
 * - `"cone-eco"`: Propagates `TimingAffineForm` arrivals only through the dirty forward cone when `< 40%`
 *   of cells/net RC loads change on an acyclic graph.
 * - `"cold"`: Full topological / cyclic relaxation pass.
 */
export class IncrementalStaSession {
  private cache: StaSessionCache | null = null;

  /** Clears all cached net arrivals, topological orderings, and parasitic snapshots. */
  public reset(): void {
    this.cache = null;
  }

  public run(netlist: MappedGateNetlist, options?: AffineStaOptions): IncrementalStaRunResult {
    const liberty = options?.liberty ?? DEFAULT_CLEANROOM_LIBERTY;
    const clockPeriodNs = options?.sdc?.clocks[0]?.periodNs ?? options?.clockPeriodNs ?? 2.0;
    const clockUncertaintyNs = options?.sdc?.clockUncertaintyNs ?? 0.05;
    const pPct = options?.processPct ?? 0.12;
    const vPct = options?.voltagePct ?? 0.08;
    const tPct = options?.tempPct ?? 0.04;
    const ocvPct = options?.localOcvPct ?? 0.05;

    const makePvtDelay = (nomNs: number, localTag: string): TimingAffineForm =>
      TimingAffineForm.fromPvt(nomNs, {
        eps_P: nomNs * pPct,
        eps_V: nomNs * vPct,
        eps_T: nomNs * tPct,
        [`eps_ocv_${localTag}`]: nomNs * ocvPct,
      });

    const commonClkTreeNom = 0.25;
    const commonClkTree = TimingAffineForm.fromPvt(commonClkTreeNom, {
      eps_P: commonClkTreeNom * pPct,
      eps_V: commonClkTreeNom * vPct,
      eps_T: commonClkTreeNom * tPct,
      eps_clk_common: commonClkTreeNom * ocvPct,
    });
    const launchClk = commonClkTree.add(makePvtDelay(0.06, "clk_launch_leaf"));
    const captureClk = commonClkTree.add(makePvtDelay(0.06, "clk_capture_leaf"));

    const prev = this.cache;
    const samePvt =
      prev !== null && prev.pPct === pPct && prev.vPct === vPct && prev.tPct === tPct && prev.ocvPct === ocvPct;

    const sameLiberty = prev !== null && (prev.liberty === liberty || prev.libertyHash === getLibertyHash(liberty));

    const sameNetlistRef = prev !== null && prev.netlist === netlist;
    const netlistStructHash = sameNetlistRef ? prev.netlistStructHash : hashNetlistTopology(netlist);
    const sameNetlistStruct = prev !== null && (sameNetlistRef || prev.netlistStructHash === netlistStructHash);

    const { hash: inputDelaysHash, map: inputDelaysMap } = hashInputDelays(netlist.inputs, options?.sdc);

    // 1. Clock-only fast-path: netlist, liberty, spef, PVT, and inputDelays are all identical
    let computedSpefHash: string | null = null;
    if (prev !== null && samePvt && sameLiberty && sameNetlistStruct && prev.inputDelaysHash === inputDelaysHash) {
      let sameSpef = prev.spef === options?.spef;
      if (!sameSpef) {
        prev.spefHash ??= getSpefHash(prev.spef);
        computedSpefHash = getSpefHash(options?.spef);
        sameSpef = prev.spefHash === computedSpefHash;
      }
      if (sameSpef) {
        const result = this.evaluateEndpointsAndBuildResult(
          netlist,
          liberty,
          clockPeriodNs,
          clockUncertaintyNs,
          captureClk,
          prev.netArrival,
          prev.netPredCell,
          prev.netArrivalWindows,
          options?.sdc,
        );
        return { result, propagatedCells: 0, mode: "clock-only" };
      }
    }

    const libertyHash = sameLiberty ? prev.libertyHash : getLibertyHash(liberty);
    const capByNet = getNetFanoutCapFf(netlist, liberty, options?.spef);
    const wireRcByNet = getWireRcByNet(netlist, options?.spef);

    // Reuse or rebuild topological ordering
    let topoCells: MappedGateCell[];
    let hasCycle: boolean;
    if (prev !== null && sameNetlistStruct) {
      topoCells = prev.topoCells;
      hasCycle = prev.hasCycle;
    } else {
      const combCells = netlist.cells.filter((c) => !isSequentialCellType(c.cellType));
      const topo = buildTopologicalOrder(combCells);
      topoCells = topo.topoCells;
      hasCycle = topo.hasCycle;
    }

    // 2. Cone-incremental ECO fast-path check
    if (prev !== null && samePvt && sameLiberty && !hasCycle && !prev.hasCycle) {
      const dirtyNets = new Set<string>();
      const dirtyCellIds = new Set<string>();

      // Compare primary inputs & their delays
      const curInputSet = new Set(netlist.inputs);
      for (const oldInp of prev.inputDelaysMap.keys()) {
        if (!curInputSet.has(oldInp)) {
          dirtyNets.add(oldInp);
        }
      }
      for (const [inp, newDelay] of inputDelaysMap) {
        const oldDelay = prev.inputDelaysMap.get(inp);
        if (oldDelay === undefined || Math.abs(oldDelay - newDelay) > 1e-12) {
          dirtyNets.add(inp);
        }
      }

      // Count dirty net RC loads (cap or wireRc changed)
      let dirtyNetRcCount = 0;
      const allNetNames = new Set<string>([...prev.capByNet.keys(), ...capByNet.keys()]);
      const rcChangedNets = new Set<string>();
      for (const n of allNetNames) {
        const prevCap = prev.capByNet.get(n);
        const curCap = capByNet.get(n);
        const prevRc = prev.wireRcByNet.get(n) ?? 0;
        const curRc = wireRcByNet.get(n) ?? 0;
        if (
          prevCap === undefined ||
          curCap === undefined ||
          Math.abs(prevCap - curCap) > 1e-12 ||
          Math.abs(prevRc - curRc) > 1e-12
        ) {
          dirtyNetRcCount++;
          rcChangedNets.add(n);
        }
      }

      const totalNets = Math.max(1, netlist.nets.length);
      const netRcDirtyRatio = dirtyNetRcCount / totalNets;

      if (netRcDirtyRatio < 0.4) {
        // Compare sequential drivers (DFF_X1, DFFR_X1, SRAM_1RW)
        const curSeqDriversById = new Map<string, CachedSeqDriver>();
        const seqToUpdate: MappedGateCell[] = [];
        for (const cell of netlist.cells) {
          if (!isSequentialCellType(cell.cellType)) continue;
          const outPins: CachedSeqDriver["outputPins"] = [];
          for (const [pin, outNet] of Object.entries(cell.outputs)) {
            if (!outNet) continue;
            const loadFf = capByNet.get(outNet) ?? 5.0;
            const wireRc = options?.spef?.nets[outNet] ? computeSpefElmoreDelayNs(options.spef.nets[outNet]!) : 0.012;
            outPins.push({ pin, net: outNet, loadFf, wireRc });
          }
          const clkNet = cell.inputs["CLK"];
          const drv: CachedSeqDriver = { id: cell.id, cellType: cell.cellType, clkNet, outputPins: outPins };
          curSeqDriversById.set(cell.id, drv);

          const prevDrv = prev.seqDriversById.get(cell.id);
          let seqDirty =
            !prevDrv ||
            prevDrv.cellType !== drv.cellType ||
            prevDrv.clkNet !== drv.clkNet ||
            prevDrv.outputPins.length !== drv.outputPins.length;
          if (!seqDirty && prevDrv) {
            for (let k = 0; k < drv.outputPins.length; k++) {
              const a = drv.outputPins[k]!;
              const b = prevDrv.outputPins[k]!;
              if (
                a.pin !== b.pin ||
                a.net !== b.net ||
                Math.abs(a.loadFf - b.loadFf) > 1e-12 ||
                Math.abs(a.wireRc - b.wireRc) > 1e-12
              ) {
                seqDirty = true;
                break;
              }
            }
          }
          if (seqDirty) {
            seqToUpdate.push(cell);
            for (const op of outPins) dirtyNets.add(op.net);
            if (prevDrv) {
              for (const op of prevDrv.outputPins) dirtyNets.add(op.net);
            }
          }
        }
        for (const [oldId, oldDrv] of prev.seqDriversById) {
          if (!curSeqDriversById.has(oldId)) {
            for (const op of oldDrv.outputPins) dirtyNets.add(op.net);
          }
        }

        // Compare combinational cells and propagate forward through topological order
        const curCombById = new Map<string, CachedCellSnapshot>();
        const curDrivenOutNets = new Set<string>();
        for (const cell of topoCells) {
          const sig = cellSignature(cell);
          const outNet = cell.outputs["Y"];
          const inputNets = Object.values(cell.inputs);
          curCombById.set(cell.id, { id: cell.id, cellType: cell.cellType, signature: sig, outNet, inputNets });
          if (outNet) curDrivenOutNets.add(outNet);

          const prevSnap = prev.combCellsById.get(cell.id);
          let isSeedDirty = !prevSnap || prevSnap.signature !== sig;
          if (!isSeedDirty && outNet && rcChangedNets.has(outNet)) {
            isSeedDirty = true;
          }
          if (isSeedDirty) {
            dirtyCellIds.add(cell.id);
            if (outNet) dirtyNets.add(outNet);
            if (prevSnap?.outNet) dirtyNets.add(prevSnap.outNet);
          }
        }

        for (const [oldId, oldSnap] of prev.combCellsById) {
          if (!curCombById.has(oldId) && oldSnap.outNet) {
            dirtyNets.add(oldSnap.outNet);
          }
        }

        // Propagate dirty marks forward in topological order
        for (let i = 0; i < topoCells.length; i++) {
          const cell = topoCells[i]!;
          const outNet = cell.outputs["Y"];
          let dirty = dirtyCellIds.has(cell.id);
          if (!dirty) {
            for (const inNet of Object.values(cell.inputs)) {
              if (dirtyNets.has(inNet)) {
                dirty = true;
                break;
              }
            }
            if (!dirty && outNet && dirtyNets.has(outNet)) {
              dirty = true;
            }
          }
          if (dirty) {
            dirtyCellIds.add(cell.id);
            if (outNet) dirtyNets.add(outNet);
          }
        }

        const totalComb = topoCells.length;
        const cellDirtyRatio = totalComb > 0 ? dirtyCellIds.size / totalComb : 0;

        if (cellDirtyRatio < 0.4) {
          const netArrival = new Map(prev.netArrival);
          const netSlew = new Map(prev.netSlew);
          const netPredCell = new Map(prev.netPredCell);
          const netArrivalWindows: Record<string, [number, number]> = { ...prev.netArrivalWindows };

          // Remove stale entries for deleted primary inputs, deleted seq outputs, and dirty nets
          for (const oldInp of prev.inputDelaysMap.keys()) {
            if (!curInputSet.has(oldInp)) {
              netArrival.delete(oldInp);
              netSlew.delete(oldInp);
              netPredCell.delete(oldInp);
              Reflect.deleteProperty(netArrivalWindows, oldInp);
            }
          }
          for (const n of dirtyNets) {
            netArrival.delete(n);
            netSlew.delete(n);
            netPredCell.delete(n);
            Reflect.deleteProperty(netArrivalWindows, n);
          }

          // Update changed / added primary inputs
          for (const [inp, inDelay] of inputDelaysMap) {
            if (dirtyNets.has(inp) || !netArrival.has(inp)) {
              const form = makePvtDelay(inDelay, `in_${inp}`);
              netArrival.set(inp, form);
              netSlew.set(inp, 0.06);
              const [lo, hi] = form.toInterval();
              netArrivalWindows[inp] = [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
            }
          }

          // Re-seed dirty sequential Q / RDATA drivers (and any driver whose output net was cleared)
          for (const cell of netlist.cells) {
            if (!isSequentialCellType(cell.cellType)) continue;
            const needUpdate =
              seqToUpdate.includes(cell) ||
              Object.values(cell.outputs).some((n) => n && (!netArrival.has(n) || dirtyNets.has(n)));
            if (!needUpdate) continue;
            this.seedSequentialCell(
              cell,
              liberty,
              capByNet,
              options?.spef,
              launchClk,
              makePvtDelay,
              netArrival,
              netSlew,
              netPredCell,
              netArrivalWindows,
            );
          }

          // Re-evaluate ONLY dirty combinational cells in topological order
          let propagatedCells = 0;
          for (let i = 0; i < topoCells.length; i++) {
            const cell = topoCells[i]!;
            if (!dirtyCellIds.has(cell.id)) continue;
            propagatedCells++;
            this.evaluateCombCell(
              cell,
              liberty,
              capByNet,
              options?.spef,
              pPct,
              vPct,
              tPct,
              ocvPct,
              makePvtDelay,
              netArrival,
              netSlew,
              netPredCell,
              netArrivalWindows,
            );
          }

          this.cache = {
            netlist,
            netlistStructHash,
            liberty,
            libertyHash,
            spef: options?.spef,
            spefHash: computedSpefHash,
            pPct,
            vPct,
            tPct,
            ocvPct,
            inputDelaysHash,
            inputDelaysMap,
            hasCycle,
            topoCells,
            combCellsById: curCombById,
            seqDriversById: curSeqDriversById,
            capByNet,
            wireRcByNet,
            netArrival,
            netSlew,
            netPredCell,
            netArrivalWindows,
          };

          const result = this.evaluateEndpointsAndBuildResult(
            netlist,
            liberty,
            clockPeriodNs,
            clockUncertaintyNs,
            captureClk,
            netArrival,
            netPredCell,
            netArrivalWindows,
            options?.sdc,
          );
          return { result, propagatedCells, mode: "cone-eco" };
        }
      }
    }

    // 3. Cold STA evaluation
    const netArrival = new Map<string, TimingAffineForm>();
    const netSlew = new Map<string, number>();
    const netPredCell = new Map<string, { cellId: string; inNet: string }>();
    const netArrivalWindows: Record<string, [number, number]> = {};

    for (const inp of netlist.inputs) {
      const inDelay = inputDelaysMap.get(inp) ?? 0.12;
      const form = makePvtDelay(inDelay, `in_${inp}`);
      netArrival.set(inp, form);
      netSlew.set(inp, 0.06);
      const [lo, hi] = form.toInterval();
      netArrivalWindows[inp] = [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
    }

    const seqDriversById = new Map<string, CachedSeqDriver>();
    for (const cell of netlist.cells) {
      if (!isSequentialCellType(cell.cellType)) continue;
      const outPins: CachedSeqDriver["outputPins"] = [];
      for (const [pin, outNet] of Object.entries(cell.outputs)) {
        if (!outNet) continue;
        const loadFf = capByNet.get(outNet) ?? 5.0;
        const wireRc = options?.spef?.nets[outNet] ? computeSpefElmoreDelayNs(options.spef.nets[outNet]!) : 0.012;
        outPins.push({ pin, net: outNet, loadFf, wireRc });
      }
      seqDriversById.set(cell.id, {
        id: cell.id,
        cellType: cell.cellType,
        clkNet: cell.inputs["CLK"],
        outputPins: outPins,
      });

      this.seedSequentialCell(
        cell,
        liberty,
        capByNet,
        options?.spef,
        launchClk,
        makePvtDelay,
        netArrival,
        netSlew,
        netPredCell,
        netArrivalWindows,
      );
    }

    const combCellsById = new Map<string, CachedCellSnapshot>();
    for (const cell of topoCells) {
      combCellsById.set(cell.id, {
        id: cell.id,
        cellType: cell.cellType,
        signature: cellSignature(cell),
        outNet: cell.outputs["Y"],
        inputNets: Object.values(cell.inputs),
      });
    }

    const maxPasses = hasCycle ? topoCells.length + 2 : 1;
    let propagatedCells = 0;
    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      for (const cell of topoCells) {
        if (pass === 0) propagatedCells++;
        const didUpdate = this.evaluateCombCell(
          cell,
          liberty,
          capByNet,
          options?.spef,
          pPct,
          vPct,
          tPct,
          ocvPct,
          makePvtDelay,
          netArrival,
          netSlew,
          netPredCell,
          netArrivalWindows,
        );
        if (didUpdate) changed = true;
      }
      if (!changed) break;
    }

    this.cache = {
      netlist,
      netlistStructHash,
      liberty,
      libertyHash,
      spef: options?.spef,
      spefHash: computedSpefHash,
      pPct,
      vPct,
      tPct,
      ocvPct,
      inputDelaysHash,
      inputDelaysMap,
      hasCycle,
      topoCells,
      combCellsById,
      seqDriversById,
      capByNet,
      wireRcByNet,
      netArrival,
      netSlew,
      netPredCell,
      netArrivalWindows,
    };

    const result = this.evaluateEndpointsAndBuildResult(
      netlist,
      liberty,
      clockPeriodNs,
      clockUncertaintyNs,
      captureClk,
      netArrival,
      netPredCell,
      netArrivalWindows,
      options?.sdc,
    );
    return { result, propagatedCells, mode: "cold" };
  }

  private seedSequentialCell(
    cell: MappedGateCell,
    liberty: LibertyLibrary,
    capByNet: ReadonlyMap<string, number>,
    spef: SpefDesign | undefined,
    launchClk: TimingAffineForm,
    makePvtDelay: (nomNs: number, localTag: string) => TimingAffineForm,
    netArrival: Map<string, TimingAffineForm>,
    netSlew: Map<string, number>,
    netPredCell: Map<string, { cellId: string; inNet: string }>,
    netArrivalWindows: Record<string, [number, number]>,
  ): void {
    const libCell = liberty.cells[cell.cellType];
    if (cell.cellType === "SRAM_1RW" || cell.cellType === "PLA_ROM") {
      const multiOut = Object.keys(cell.outputs).length > 1;
      for (const [outPinName, qNet] of Object.entries(cell.outputs)) {
        if (!qNet) continue;
        const arc = getSramPinTiming(libCell, outPinName, true);
        const loadFf = capByNet.get(qNet) ?? 5.0;
        const clkToQ = arc?.cellRise ? bilinearLookupNldm(arc.cellRise, 0.08, loadFf) : 0.32;
        const wireRc = spef?.nets[qNet] ? computeSpefElmoreDelayNs(spef.nets[qNet]!) : 0.012;
        const tag = multiOut ? `${cell.id}_${outPinName}` : cell.id;
        const qArr = launchClk.add(makePvtDelay(clkToQ + wireRc, tag));
        netArrival.set(qNet, qArr);
        netSlew.set(qNet, 0.08);
        netPredCell.set(qNet, { cellId: cell.id, inNet: qNet });
        const [lo, hi] = qArr.toInterval();
        netArrivalWindows[qNet] = [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
      }
      return;
    }

    const qNet = cell.outputs["Q"];
    if (!qNet) return;
    const qPin = libCell?.pins["Q"];
    const arc = qPin?.timings[0];
    const loadFf = capByNet.get(qNet) ?? 5.0;
    const clkToQ = arc?.cellRise ? bilinearLookupNldm(arc.cellRise, 0.08, loadFf) : 0.2;
    const wireRc = spef?.nets[qNet] ? computeSpefElmoreDelayNs(spef.nets[qNet]!) : 0.012;
    const qArr = launchClk.add(makePvtDelay(clkToQ + wireRc, cell.id));
    netArrival.set(qNet, qArr);
    netSlew.set(qNet, 0.08);
    netPredCell.set(qNet, { cellId: cell.id, inNet: qNet });
    const [lo, hi] = qArr.toInterval();
    netArrivalWindows[qNet] = [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
  }

  private evaluateCombCell(
    cell: MappedGateCell,
    liberty: LibertyLibrary,
    capByNet: ReadonlyMap<string, number>,
    spef: SpefDesign | undefined,
    pPct: number,
    vPct: number,
    tPct: number,
    ocvPct: number,
    makePvtDelay: (nomNs: number, localTag: string) => TimingAffineForm,
    netArrival: Map<string, TimingAffineForm>,
    netSlew: Map<string, number>,
    netPredCell: Map<string, { cellId: string; inNet: string }>,
    netArrivalWindows: Record<string, [number, number]>,
  ): boolean {
    const outNet = cell.outputs["Y"];
    if (!outNet) return false;
    const libCell = liberty.cells[cell.cellType];
    const outPin = libCell?.pins["Y"];
    const loadFf = capByNet.get(outNet) ?? 4.0;
    const wireRc = spef?.nets[outNet] ? computeSpefElmoreDelayNs(spef.nets[outNet]!) : 0.01;

    if (Object.keys(cell.inputs).length === 0) {
      if (!netArrival.has(outNet)) {
        const zeroForm = TimingAffineForm.fromConstant(0);
        netArrival.set(outNet, zeroForm);
        netSlew.set(outNet, 0.04);
        netArrivalWindows[outNet] = [0, 0];
        return true;
      }
      return false;
    }

    let bestMaxVal = -Infinity;
    let bestInArr: TimingAffineForm | undefined;
    let bestNomDelay = 0;
    let bestPinName = "";
    let bestInNet = "";
    let bestOutSlew = 0.06;
    const ocvMaxScale = 1 + pPct + vPct + tPct + ocvPct;

    for (const [pinName, inNet] of Object.entries(cell.inputs)) {
      const inArr = netArrival.get(inNet);
      if (!inArr) continue;
      const inSlew = netSlew.get(inNet) ?? 0.06;
      const arc = outPin?.timings.find((t) => t.relatedPin === pinName) ?? outPin?.timings[0];
      const cellDelay = arc?.cellRise ? bilinearLookupNldm(arc.cellRise, inSlew, loadFf) : 0.09;
      const outSlew = arc?.riseTransition ? bilinearLookupNldm(arc.riseTransition, inSlew, loadFf) : 0.07;
      const nomDelay = cellDelay + wireRc;
      const estMax = inArr.maxVal() + nomDelay * ocvMaxScale;
      if (estMax > bestMaxVal) {
        bestMaxVal = estMax;
        bestInArr = inArr;
        bestNomDelay = nomDelay;
        bestPinName = pinName;
        bestInNet = inNet;
        bestOutSlew = outSlew;
      }
    }

    if (bestInArr) {
      const bestArr = bestInArr.add(makePvtDelay(bestNomDelay, `${cell.id}_${bestPinName}`));
      const actualMax = bestArr.maxVal();
      const prev = netArrival.get(outNet);
      if (!prev || actualMax > prev.maxVal() + 1e-9) {
        netArrival.set(outNet, bestArr);
        netSlew.set(outNet, bestOutSlew);
        netPredCell.set(outNet, { cellId: cell.id, inNet: bestInNet });
        const [lo, hi] = bestArr.toInterval();
        netArrivalWindows[outNet] = [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
        return true;
      }
    }
    return false;
  }

  private evaluateEndpointsAndBuildResult(
    netlist: MappedGateNetlist,
    liberty: LibertyLibrary,
    clockPeriodNs: number,
    clockUncertaintyNs: number,
    captureClk: TimingAffineForm,
    netArrival: ReadonlyMap<string, TimingAffineForm>,
    netPredCell: ReadonlyMap<string, { cellId: string; inNet: string }>,
    netArrivalWindows: Record<string, [number, number]>,
    sdc?: SdcConstraints,
  ): AffineStaResult {
    const endpointSlacks: EndpointSlackSummary[] = [];
    let wnsNs = Infinity;
    let naiveWnsNs = Infinity;
    let tnsNs = 0;
    let worstEndpointNet = "";

    const evaluateEndpoint = (
      epLabel: string,
      dataNet: string,
      setupTimeNs: number,
      holdTimeNs: number,
      isFlop: boolean,
    ): void => {
      const arr = netArrival.get(dataNet);
      if (!arr) return;

      const baseReq = isFlop
        ? TimingAffineForm.fromConstant(clockPeriodNs - clockUncertaintyNs - setupTimeNs).add(captureClk)
        : TimingAffineForm.fromConstant(
            clockPeriodNs - clockUncertaintyNs - (sdc?.outputDelaysNs[dataNet] ?? 0.15),
          ).add(captureClk);

      const setupSlackAffine = baseReq.sub(arr);
      const setupSlackMinNs = setupSlackAffine.minVal();

      const [arrMin, arrMax] = arr.toInterval();
      const [reqMin, reqMax] = baseReq.toInterval();
      const naiveSetupSlackMinNs = reqMin - arrMax;
      const cpprCreditNs = Math.max(0, setupSlackMinNs - naiveSetupSlackMinNs);

      const holdReq = TimingAffineForm.fromConstant(clockUncertaintyNs + holdTimeNs).add(captureClk);
      const holdSlackMinNs = arr.sub(holdReq).minVal();

      endpointSlacks.push({
        endpoint: epLabel,
        arrivalMinNs: Number(arrMin.toFixed(4)),
        arrivalMaxNs: Number(arrMax.toFixed(4)),
        requiredMinNs: Number(reqMin.toFixed(4)),
        requiredMaxNs: Number(reqMax.toFixed(4)),
        setupSlackMinNs: Number(setupSlackMinNs.toFixed(4)),
        naiveSetupSlackMinNs: Number(naiveSetupSlackMinNs.toFixed(4)),
        cpprCreditNs: Number(cpprCreditNs.toFixed(4)),
        holdSlackMinNs: Number(holdSlackMinNs.toFixed(4)),
      });

      if (setupSlackMinNs < wnsNs) {
        wnsNs = setupSlackMinNs;
        worstEndpointNet = dataNet;
      }
      if (naiveSetupSlackMinNs < naiveWnsNs) {
        naiveWnsNs = naiveSetupSlackMinNs;
      }
      if (setupSlackMinNs < 0) {
        tnsNs += setupSlackMinNs;
      }
    };

    for (const cell of netlist.cells) {
      if (cell.cellType === "DFF_X1" || cell.cellType === "DFFR_X1") {
        const dNet = cell.inputs["D"];
        if (!dNet) continue;
        const libCell = liberty.cells[cell.cellType];
        const dArc = libCell?.pins["D"]?.timings[0];
        const setupNs = dArc?.setupRising ? bilinearLookupNldm(dArc.setupRising, 0.08, 0) : 0.14;
        const holdNs = dArc?.holdRising ? bilinearLookupNldm(dArc.holdRising, 0.08, 0) : 0.05;
        evaluateEndpoint(`${cell.id}.D`, dNet, setupNs, holdNs, true);
      } else if (cell.cellType === "SRAM_1RW" || cell.cellType === "PLA_ROM") {
        const libCell = liberty.cells[cell.cellType];
        for (const [pinName, netName] of Object.entries(cell.inputs)) {
          if (pinName === "CLK" || !netName) continue;
          const isMacroCheckPin =
            cell.cellType === "PLA_ROM"
              ? pinName === "EN" || pinName.startsWith("EN[") || pinName === "IN" || pinName.startsWith("IN[")
              : pinName === "WE" ||
                pinName === "WADDR" ||
                pinName.startsWith("WADDR[") ||
                pinName === "WDATA" ||
                pinName.startsWith("WDATA[") ||
                pinName === "RADDR" ||
                pinName.startsWith("RADDR[");
          if (!isMacroCheckPin) continue;
          const dArc = getSramPinTiming(libCell, pinName, false);
          const setupNs = dArc?.setupRising ? bilinearLookupNldm(dArc.setupRising, 0.08, 0) : 0.18;
          const holdNs = dArc?.holdRising ? bilinearLookupNldm(dArc.holdRising, 0.08, 0) : 0.06;
          evaluateEndpoint(`${cell.id}.${pinName}`, netName, setupNs, holdNs, true);
        }
      }
    }

    for (const outNet of netlist.outputs) {
      evaluateEndpoint(outNet, outNet, 0, 0, false);
    }

    const criticalPathNets: string[] = [];
    const criticalPathCells: string[] = [];
    let cursor = worstEndpointNet;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      criticalPathNets.push(cursor);
      const pred = netPredCell.get(cursor);
      if (!pred) break;
      criticalPathCells.push(pred.cellId);
      if (pred.inNet === cursor) break;
      cursor = pred.inNet;
    }
    criticalPathNets.reverse();
    criticalPathCells.reverse();

    const resolvedWns = Number.isFinite(wnsNs) ? wnsNs : clockPeriodNs;
    const resolvedNaiveWns = Number.isFinite(naiveWnsNs) ? naiveWnsNs : clockPeriodNs;
    const minPeriodNs = Math.max(0.15, clockPeriodNs - resolvedWns);
    const maxFreqMHz = 1000 / minPeriodNs;

    return {
      clockPeriodNs,
      wnsNs: Number(resolvedWns.toFixed(4)),
      tnsNs: Number(tnsNs.toFixed(4)),
      naiveWnsNs: Number(resolvedNaiveWns.toFixed(4)),
      cpprCreditNs: Number(Math.max(0, resolvedWns - resolvedNaiveWns).toFixed(4)),
      maxFreqMHz: Number(maxFreqMHz.toFixed(2)),
      criticalPathNets,
      criticalPathCells,
      netArrivalWindows: { ...netArrivalWindows },
      endpointSlacks,
    };
  }
}
