// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DigitalWaveform, DigitalWaveformSignal } from "../ir/types.js";
import type { MappedGateNetlist } from "../synth/synthesize.js";

export interface GateSimOptions {
  /** Number of clock half-cycles or combinational evaluation steps (default: 16). */
  cycles?: number | undefined;
  /** Clock period in nanoseconds (default: 10). */
  clockPeriodNs?: number | undefined;
  /** Number of initial cycles to assert detected reset net (default: 2). */
  resetCycles?: number | undefined;
  /** Optional per-signal bit pattern stimulus (e.g. `{ a: "01011010", b: "00110011" }`). */
  stimulus?: Record<string, string> | undefined;
}

type Bit4 = "0" | "1" | "X";

function invBit(a: Bit4): Bit4 {
  return a === "0" ? "1" : a === "1" ? "0" : "X";
}

function andBit(a: Bit4, b: Bit4): Bit4 {
  if (a === "0" || b === "0") return "0";
  if (a === "1" && b === "1") return "1";
  return "X";
}

function orBit(a: Bit4, b: Bit4): Bit4 {
  if (a === "1" || b === "1") return "1";
  if (a === "0" && b === "0") return "0";
  return "X";
}

function xorBit(a: Bit4, b: Bit4): Bit4 {
  if (a === "X" || b === "X") return "X";
  return a !== b ? "1" : "0";
}

/**
 * Performs cycle-accurate 4-state digital gate simulation on a synthesized `MappedGateNetlist`
 * to produce a `DigitalWaveform` ready for `DigitalWaveformViewer`, VCD export, and STL checks.
 */
export function simulateGateNetlistWaveform(netlist: MappedGateNetlist, options?: GateSimOptions): DigitalWaveform {
  const cycles = Math.max(4, Math.min(64, options?.cycles ?? 12));
  const halfPeriodNs = Math.max(0.5, (options?.clockPeriodNs ?? 10) * 0.5);
  const resetCycles = Math.max(0, options?.resetCycles ?? 2);

  const traceSignals: string[] = [...netlist.inputs, ...netlist.outputs];
  const seen = new Set<string>(traceSignals);
  for (const c of netlist.cells) {
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
      const q = c.outputs["Q"];
      if (q && !seen.has(q)) {
        seen.add(q);
        traceSignals.push(q);
      }
    }
  }

  const valuesMap = new Map<string, Bit4[]>();
  for (const s of traceSignals) valuesMap.set(s, []);

  const times: number[] = [];
  const regState = new Map<string, Bit4>();
  const sramArrays = new Map<string, { dataWidth: number; addrBits: number; mem: Map<number, Bit4[]> }>();
  for (const c of netlist.cells) {
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
      if (c.outputs["Q"]) regState.set(c.outputs["Q"], "0");
    } else if (c.cellType === "SRAM_1RW") {
      const rdataKeys = Object.keys(c.outputs).filter((k) => k === "RDATA" || k.startsWith("RDATA["));
      const waddrKeys = Object.keys(c.inputs).filter((k) => k === "WADDR" || k.startsWith("WADDR["));
      const dataWidth = Math.max(1, rdataKeys.length);
      const addrBits = Math.max(1, waddrKeys.length);
      sramArrays.set(c.id, { dataWidth, addrBits, mem: new Map() });
      for (const qNet of Object.values(c.outputs)) {
        if (qNet) regState.set(qNet, "0");
      }
    } else if (c.cellType === "PLA_ROM") {
      for (const qNet of Object.values(c.outputs)) {
        if (qNet) regState.set(qNet, "0");
      }
    }
  }

  const clockNet = netlist.clockNet;
  const resetNet = netlist.resetNet;
  const stimInputs = netlist.inputs.filter((n) => n !== clockNet && n !== resetNet);
  const totalSteps = cycles * 2;

  // Topologically sort combinational gates once so deep cones settle in 1 exact pass
  const combCellsRaw = netlist.cells.filter(
    (c) => c.cellType !== "DFF_X1" && c.cellType !== "DFFR_X1" && c.cellType !== "SRAM_1RW" && c.cellType !== "PLA_ROM",
  );
  const combDriverByNet = new Map<string, number>();
  for (let i = 0; i < combCellsRaw.length; i++) {
    const yNet = combCellsRaw[i]!.outputs["Y"];
    if (yNet) combDriverByNet.set(yNet, i);
  }
  const adjOut: number[][] = Array.from({ length: combCellsRaw.length }, () => []);
  const inDeg = new Int32Array(combCellsRaw.length);
  for (let i = 0; i < combCellsRaw.length; i++) {
    const c = combCellsRaw[i]!;
    for (const inNet of Object.values(c.inputs)) {
      const drvIdx = combDriverByNet.get(inNet);
      if (drvIdx !== undefined && drvIdx !== i) {
        adjOut[drvIdx]!.push(i);
        inDeg[i] = (inDeg[i] ?? 0) + 1;
      }
    }
  }
  const queue: number[] = [];
  for (let i = 0; i < combCellsRaw.length; i++) {
    if (inDeg[i] === 0) queue.push(i);
  }
  const topoCombCells: typeof combCellsRaw = [];
  const emittedComb = new Uint8Array(combCellsRaw.length);
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi]!;
    emittedComb[u] = 1;
    topoCombCells.push(combCellsRaw[u]!);
    for (const v of adjOut[u]!) {
      const rem = (inDeg[v] ?? 0) - 1;
      inDeg[v] = rem;
      if (rem === 0) queue.push(v);
    }
  }
  const hasCombCycle = topoCombCells.length < combCellsRaw.length;
  if (hasCombCycle) {
    for (let i = 0; i < combCellsRaw.length; i++) {
      if (!emittedComb[i]) topoCombCells.push(combCellsRaw[i]!);
    }
  }
  const settlePasses = hasCombCycle ? 2 : 1;

  for (let step = 0; step < totalSteps; step++) {
    const cycleIdx = Math.floor(step / 2);
    const clkHigh = step % 2 === 1;
    const isReset = cycleIdx < resetCycles;
    const tNs = Number((step * halfPeriodNs).toFixed(3));
    times.push(tNs);

    const netVal = new Map<string, Bit4>();
    if (clockNet) netVal.set(clockNet, clkHigh ? "1" : "0");
    if (resetNet) {
      const rstPat = options?.stimulus?.[resetNet]?.replace(/\s+/g, "");
      if (rstPat && rstPat.length > 0) {
        const ch = rstPat[cycleIdx % rstPat.length]!.toUpperCase();
        netVal.set(resetNet, ch === "1" ? "1" : ch === "0" ? "0" : "X");
      } else {
        netVal.set(resetNet, isReset ? "1" : "0");
      }
    }

    // Use explicit bit-pattern stimulus when supplied, else deterministic LFSR stimulus
    stimInputs.forEach((name, idx) => {
      const pattern = options?.stimulus?.[name]?.replace(/\s+/g, "");
      let bit: Bit4;
      if (pattern && pattern.length > 0) {
        const ch = pattern[cycleIdx % pattern.length]!.toUpperCase();
        bit = ch === "1" ? "1" : ch === "0" ? "0" : "X";
      } else {
        bit = (((cycleIdx >> (idx % 4)) ^ (idx + cycleIdx)) & 1) === 1 ? "1" : "0";
      }
      netVal.set(name, isReset ? "0" : bit);
    });

    // Apply asynchronous reset on DFFR_X1 immediately when RST === "1"
    for (const c of netlist.cells) {
      if (c.cellType !== "DFFR_X1") continue;
      const q = c.outputs["Q"];
      const rstNet = c.inputs["RST"] ?? c.inputs["R"];
      if (q && rstNet && netVal.get(rstNet) === "1") {
        regState.set(q, "0");
      }
    }

    for (const [q, v] of regState) {
      netVal.set(q, v);
    }

    const readNet = (n?: string): Bit4 => (n ? (netVal.get(n) ?? "X") : "X");

    // Settle combinational network in topological order (1 exact pass when acyclic)
    const runCombSettle = () => {
      for (let pass = 0; pass < settlePasses; pass++) {
        for (const c of topoCombCells) {
          const yNet = c.outputs["Y"];
          if (!yNet) continue;
          let out: Bit4 = "X";
          switch (c.cellType) {
            case "TIELO":
              out = "0";
              break;
            case "TIEHI":
              out = "1";
              break;
            case "BUF_X1":
            case "BUF_X2":
            case "BUF_X4":
              out = readNet(c.inputs["A"]);
              break;
            case "INV_X1":
            case "INV_X2":
              out = invBit(readNet(c.inputs["A"]));
              break;
            case "AND2_X1":
              out = andBit(readNet(c.inputs["A"]), readNet(c.inputs["B"]));
              break;
            case "NAND2_X1":
              out = invBit(andBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])));
              break;
            case "OR2_X1":
              out = orBit(readNet(c.inputs["A"]), readNet(c.inputs["B"]));
              break;
            case "NOR2_X1":
              out = invBit(orBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])));
              break;
            case "AND3_X1":
              out = andBit(andBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])), readNet(c.inputs["C"]));
              break;
            case "NAND3_X1":
              out = invBit(andBit(andBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])), readNet(c.inputs["C"])));
              break;
            case "OR3_X1":
              out = orBit(orBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])), readNet(c.inputs["C"]));
              break;
            case "NOR3_X1":
              out = invBit(orBit(orBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])), readNet(c.inputs["C"])));
              break;
            case "XOR2_X1":
              out = xorBit(readNet(c.inputs["A"]), readNet(c.inputs["B"]));
              break;
            case "XNOR2_X1":
              out = invBit(xorBit(readNet(c.inputs["A"]), readNet(c.inputs["B"])));
              break;
            case "AOI21_X1":
              out = invBit(orBit(andBit(readNet(c.inputs["A1"]), readNet(c.inputs["A2"])), readNet(c.inputs["B"])));
              break;
            case "OAI21_X1":
              out = invBit(andBit(orBit(readNet(c.inputs["A1"]), readNet(c.inputs["A2"])), readNet(c.inputs["B"])));
              break;
            case "MUX2_X1": {
              const s = readNet(c.inputs["S"]);
              const a = readNet(c.inputs["A"]);
              const b = readNet(c.inputs["B"]);
              out = s === "0" ? a : s === "1" ? b : a === b ? a : "X";
              break;
            }
          }
          netVal.set(yNet, out);
        }
      }
    };
    runCombSettle();

    // Also handle combinational-derived async resets (e.g. rst_int = ext_rst | sw_rst)
    let asyncRstTriggered = false;
    for (const c of netlist.cells) {
      if (c.cellType !== "DFFR_X1") continue;
      const q = c.outputs["Q"];
      const rstNet = c.inputs["RST"] ?? c.inputs["R"];
      if (q && rstNet && netVal.get(rstNet) === "1" && regState.get(q) !== "0") {
        regState.set(q, "0");
        netVal.set(q, "0");
        asyncRstTriggered = true;
      }
    }
    if (asyncRstTriggered) {
      runCombSettle();
    }

    // Latch next flip-flop & SRAM state on rising clock edge
    if (clkHigh) {
      const nextReg = new Map<string, Bit4>();
      for (const c of netlist.cells) {
        if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
          const q = c.outputs["Q"];
          if (!q) continue;
          const rstActive = c.cellType === "DFFR_X1" && readNet(c.inputs["RST"] ?? c.inputs["R"]) === "1";
          nextReg.set(q, rstActive ? "0" : readNet(c.inputs["D"]));
        } else if (c.cellType === "SRAM_1RW") {
          const st = sramArrays.get(c.id);
          if (!st) continue;
          const decodeAddr = (prefix: string): number => {
            let addr = 0;
            for (let b = 0; b < st.addrBits; b++) {
              const key = st.addrBits === 1 && c.inputs[prefix] ? prefix : `${prefix}[${b}]`;
              if (readNet(c.inputs[key]) === "1") addr |= 1 << b;
            }
            return addr;
          };
          const weBit = readNet(c.inputs["WE"]);
          const wAddr = decodeAddr("WADDR");
          const rAddr = decodeAddr("RADDR");
          if (weBit === "1") {
            const wWord: Bit4[] = new Array(st.dataWidth);
            for (let b = 0; b < st.dataWidth; b++) {
              const key = st.dataWidth === 1 && c.inputs["WDATA"] ? "WDATA" : `WDATA[${b}]`;
              wWord[b] = readNet(c.inputs[key]);
            }
            st.mem.set(wAddr, wWord);
          }
          const rWord = st.mem.get(rAddr);
          for (let b = 0; b < st.dataWidth; b++) {
            const outKey = st.dataWidth === 1 && c.outputs["RDATA"] ? "RDATA" : `RDATA[${b}]`;
            const outNet = c.outputs[outKey];
            if (outNet) nextReg.set(outNet, rWord?.[b] ?? "0");
          }
        } else if (c.cellType === "PLA_ROM") {
          const table = c.macroName ? netlist.customMacros?.[c.macroName]?.plaTable : undefined;
          if (!table) continue;
          const enCount = Math.max(1, table.enableCount ?? 1);
          const enActive = new Uint8Array(enCount);
          for (let e = 0; e < enCount; e++) {
            const enKey = enCount === 1 && c.inputs["EN"] ? "EN" : `EN[${e}]`;
            const enNet = c.inputs[enKey];
            enActive[e] = !enNet || readNet(enNet) === "1" ? 1 : 0;
          }
          let inVal = 0;
          for (let b = 0; b < table.inputWidth; b++) {
            const key = table.inputWidth === 1 && c.inputs["IN"] ? "IN" : `IN[${b}]`;
            if (readNet(c.inputs[key]) === "1") inVal |= 1 << b;
          }
          const outBits: Array<0 | 1> = [...table.defaultBits];
          const assigned = new Uint8Array(table.outputCount);
          for (const term of table.terms) {
            if ((inVal & term.mask) === (term.value & term.mask)) {
              for (const assign of term.outputs) {
                if (!assigned[assign.outIdx]) {
                  assigned[assign.outIdx] = 1;
                  outBits[assign.outIdx] = assign.bitVal;
                }
              }
            }
          }
          for (let o = 0; o < table.outputCount; o++) {
            const enIdx = table.outEnableIdx?.[o] ?? 0;
            if (!enActive[enIdx]) continue;
            const outKey = table.outputCount === 1 && c.outputs["OUT"] ? "OUT" : `OUT[${o}]`;
            const outNet = c.outputs[outKey];
            if (outNet) nextReg.set(outNet, outBits[o] === 1 ? "1" : "0");
          }
        }
      }
      for (const [q, v] of nextReg) {
        regState.set(q, v);
      }
    }

    for (const s of traceSignals) {
      valuesMap.get(s)!.push(netVal.get(s) ?? "X");
    }
  }

  const signals: DigitalWaveformSignal[] = traceSignals.slice(0, 32).map((name) => ({
    name,
    width: 1,
    values: valuesMap.get(name)!,
  }));

  return {
    timescale: "1ns",
    times,
    signals,
  };
}
