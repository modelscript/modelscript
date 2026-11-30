// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_CLEANROOM_LIBERTY, bilinearLookupNldm, type LibertyLibrary } from "../formats/liberty.js";
import type { SdcConstraints } from "../formats/sdc.js";
import { computeSpefElmoreDelayNs, type SpefDesign } from "../formats/spef.js";
import type { MappedGateNetlist } from "../synth/synthesize.js";

/**
 * Affine form `x = center + sum_i term_i * eps_i` with `eps_i in [-1, 1]`.
 * Shared noise symbols (`eps_P`, `eps_V`, `eps_T`, `eps_clk_common`) cancel
 * algebraically upon subtraction, yielding exact Common Path Pessimism Removal (CPPR).
 */
export class TimingAffineForm {
  public readonly center: number;
  public readonly terms: Map<string, number>;

  constructor(center: number, terms?: ReadonlyMap<string, number>) {
    this.center = center;
    this.terms = new Map(terms);
  }

  public static fromConstant(val: number): TimingAffineForm {
    return new TimingAffineForm(val);
  }

  public static fromPvt(nominal: number, sensitivities: Record<string, number>): TimingAffineForm {
    const terms = new Map<string, number>();
    for (const [sym, mag] of Object.entries(sensitivities)) {
      if (Math.abs(mag) > 1e-12) terms.set(sym, mag);
    }
    return new TimingAffineForm(nominal, terms);
  }

  public add(other: TimingAffineForm): TimingAffineForm {
    const terms = new Map(this.terms);
    for (const [sym, mag] of other.terms) {
      const next = (terms.get(sym) ?? 0) + mag;
      if (Math.abs(next) > 1e-12) terms.set(sym, next);
      else terms.delete(sym);
    }
    return new TimingAffineForm(this.center + other.center, terms);
  }

  public sub(other: TimingAffineForm): TimingAffineForm {
    const terms = new Map(this.terms);
    for (const [sym, mag] of other.terms) {
      const next = (terms.get(sym) ?? 0) - mag;
      if (Math.abs(next) > 1e-12) terms.set(sym, next);
      else terms.delete(sym);
    }
    return new TimingAffineForm(this.center - other.center, terms);
  }

  public radius(): number {
    let r = 0;
    for (const v of this.terms.values()) r += Math.abs(v);
    return r;
  }

  public toInterval(): [number, number] {
    const r = this.radius();
    return [this.center - r, this.center + r];
  }

  public minVal(): number {
    return this.center - this.radius();
  }

  public maxVal(): number {
    return this.center + this.radius();
  }
}

export interface AffineStaOptions {
  liberty?: LibertyLibrary | undefined;
  sdc?: SdcConstraints | undefined;
  spef?: SpefDesign | undefined;
  /** Target clock period in ns (used if no SDC create_clock is supplied, default: 2.0 ns = 500 MHz). */
  clockPeriodNs?: number | undefined;
  /** Global process variation sensitivity fraction (default: 0.12 = +-12%). */
  processPct?: number | undefined;
  /** Global voltage variation sensitivity fraction (default: 0.08 = +-8%). */
  voltagePct?: number | undefined;
  /** Global temperature variation sensitivity fraction (default: 0.04 = +-4%). */
  tempPct?: number | undefined;
  /** Uncorrelated local OCV variation fraction per cell (default: 0.05 = +-5%). */
  localOcvPct?: number | undefined;
}

export interface EndpointSlackSummary {
  endpoint: string;
  arrivalMinNs: number;
  arrivalMaxNs: number;
  requiredMinNs: number;
  requiredMaxNs: number;
  setupSlackMinNs: number;
  naiveSetupSlackMinNs: number;
  cpprCreditNs: number;
  holdSlackMinNs: number;
}

export interface AffineStaResult {
  clockPeriodNs: number;
  wnsNs: number;
  tnsNs: number;
  naiveWnsNs: number;
  cpprCreditNs: number;
  maxFreqMHz: number;
  criticalPathNets: string[];
  criticalPathCells: string[];
  netArrivalWindows: Record<string, [number, number]>;
  endpointSlacks: EndpointSlackSummary[];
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

/**
 * Runs Affine/Zonotope Set-Based Static Timing Analysis over continuous PVT & OCV uncertainty,
 * computing algebraic CPPR (Common Path Pessimism Removal) setup/hold slack and critical paths.
 */
export function runAffineSetBasedSta(netlist: MappedGateNetlist, options?: AffineStaOptions): AffineStaResult {
  const liberty = options?.liberty ?? DEFAULT_CLEANROOM_LIBERTY;
  const clockPeriodNs = options?.sdc?.clocks[0]?.periodNs ?? options?.clockPeriodNs ?? 2.0;
  const clockUncertaintyNs = options?.sdc?.clockUncertaintyNs ?? 0.05;
  const pPct = options?.processPct ?? 0.12;
  const vPct = options?.voltagePct ?? 0.08;
  const tPct = options?.tempPct ?? 0.04;
  const ocvPct = options?.localOcvPct ?? 0.05;

  const capByNet = getNetFanoutCapFf(netlist, liberty, options?.spef);

  const makePvtDelay = (nomNs: number, localTag: string): TimingAffineForm => {
    // Process/Temp/Voltage variations affect all cells coherently; local OCV is independent
    return TimingAffineForm.fromPvt(nomNs, {
      eps_P: nomNs * pPct,
      eps_V: nomNs * vPct,
      eps_T: nomNs * tPct,
      [`eps_ocv_${localTag}`]: nomNs * ocvPct,
    });
  };

  // Shared upstream clock-tree launch & capture path (creates natural CPPR cancellation!)
  const commonClkTreeNom = 0.25;
  const commonClkTree = TimingAffineForm.fromPvt(commonClkTreeNom, {
    eps_P: commonClkTreeNom * pPct,
    eps_V: commonClkTreeNom * vPct,
    eps_T: commonClkTreeNom * tPct,
    eps_clk_common: commonClkTreeNom * ocvPct,
  });

  const launchClk = commonClkTree.add(makePvtDelay(0.06, "clk_launch_leaf"));
  const captureClk = commonClkTree.add(makePvtDelay(0.06, "clk_capture_leaf"));

  const netArrival = new Map<string, TimingAffineForm>();
  const netSlew = new Map<string, number>();
  const netPredCell = new Map<string, { cellId: string; inNet: string }>();

  for (const inp of netlist.inputs) {
    const inDelay = options?.sdc?.inputDelaysNs[inp] ?? 0.12;
    netArrival.set(inp, makePvtDelay(inDelay, `in_${inp}`));
    netSlew.set(inp, 0.06);
  }

  // Seed DFF Q outputs with launch clock + clk-to-Q delay
  for (const cell of netlist.cells) {
    if (cell.cellType !== "DFF_X1" && cell.cellType !== "DFFR_X1") continue;
    const qNet = cell.outputs["Q"];
    if (!qNet) continue;
    const libCell = liberty.cells[cell.cellType];
    const qPin = libCell?.pins["Q"];
    const arc = qPin?.timings[0];
    const loadFf = capByNet.get(qNet) ?? 5.0;
    const clkToQ = arc?.cellRise ? bilinearLookupNldm(arc.cellRise, 0.08, loadFf) : 0.2;
    const wireRc = options?.spef?.nets[qNet] ? computeSpefElmoreDelayNs(options.spef.nets[qNet]!) : 0.012;
    const qArr = launchClk.add(makePvtDelay(clkToQ + wireRc, cell.id));
    netArrival.set(qNet, qArr);
    netSlew.set(qNet, 0.08);
    netPredCell.set(qNet, { cellId: cell.id, inNet: qNet });
  }

  // Topological ordering over combinational cells for single-pass DAG relaxation
  const combCells = netlist.cells.filter((c) => c.cellType !== "DFF_X1" && c.cellType !== "DFFR_X1");
  const driverIdxByOutNet = new Map<string, number>();
  for (let i = 0; i < combCells.length; i++) {
    for (const outNet of Object.values(combCells[i]!.outputs)) {
      driverIdxByOutNet.set(outNet, i);
    }
  }

  const topoCells: typeof combCells = [];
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

  const maxPasses = hasCycle ? topoCells.length + 2 : 1;

  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;
    for (const cell of topoCells) {
      const outNet = cell.outputs["Y"];
      if (!outNet) continue;
      const libCell = liberty.cells[cell.cellType];
      const outPin = libCell?.pins["Y"];
      const loadFf = capByNet.get(outNet) ?? 4.0;
      const wireRc = options?.spef?.nets[outNet] ? computeSpefElmoreDelayNs(options.spef.nets[outNet]!) : 0.01;

      if (Object.keys(cell.inputs).length === 0) {
        if (!netArrival.has(outNet)) {
          netArrival.set(outNet, TimingAffineForm.fromConstant(0));
          netSlew.set(outNet, 0.04);
          changed = true;
        }
        continue;
      }

      let bestMaxVal = -Infinity;
      let bestArr: TimingAffineForm | undefined;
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
          bestArr = undefined;
        }
      }

      if (bestInArr) {
        bestArr = bestInArr.add(makePvtDelay(bestNomDelay, `${cell.id}_${bestPinName}`));
        const actualMax = bestArr.maxVal();
        const prev = netArrival.get(outNet);
        if (!prev || actualMax > prev.maxVal() + 1e-9) {
          netArrival.set(outNet, bestArr);
          netSlew.set(outNet, bestOutSlew);
          netPredCell.set(outNet, { cellId: cell.id, inNet: bestInNet });
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Evaluate endpoint setup & hold slacks with algebraic CPPR vs naive interval bounds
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
          clockPeriodNs - clockUncertaintyNs - (options?.sdc?.outputDelaysNs[dataNet] ?? 0.15),
        ).add(captureClk);

    // Affine subtraction cancels shared PVT & common clock-tree symbols!
    const setupSlackAffine = baseReq.sub(arr);
    const setupSlackMinNs = setupSlackAffine.minVal();

    // Naive interval subtraction without symbol cancellation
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
    if (cell.cellType !== "DFF_X1" && cell.cellType !== "DFFR_X1") continue;
    const dNet = cell.inputs["D"];
    if (!dNet) continue;
    const libCell = liberty.cells[cell.cellType];
    const dArc = libCell?.pins["D"]?.timings[0];
    const setupNs = dArc?.setupRising ? bilinearLookupNldm(dArc.setupRising, 0.08, 0) : 0.14;
    const holdNs = dArc?.holdRising ? bilinearLookupNldm(dArc.holdRising, 0.08, 0) : 0.05;
    evaluateEndpoint(`${cell.id}.D`, dNet, setupNs, holdNs, true);
  }

  for (const outNet of netlist.outputs) {
    evaluateEndpoint(outNet, outNet, 0, 0, false);
  }

  // Trace worst critical path backwards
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

  const netArrivalWindows: Record<string, [number, number]> = {};
  for (const [net, form] of netArrival) {
    const [lo, hi] = form.toInterval();
    netArrivalWindows[net] = [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
  }

  return {
    clockPeriodNs,
    wnsNs: Number(resolvedWns.toFixed(4)),
    tnsNs: Number(tnsNs.toFixed(4)),
    naiveWnsNs: Number(resolvedNaiveWns.toFixed(4)),
    cpprCreditNs: Number(Math.max(0, resolvedWns - resolvedNaiveWns).toFixed(4)),
    maxFreqMHz: Number(maxFreqMHz.toFixed(2)),
    criticalPathNets,
    criticalPathCells,
    netArrivalWindows,
    endpointSlacks,
  };
}
