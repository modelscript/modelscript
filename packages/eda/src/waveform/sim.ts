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
  for (const c of netlist.cells) {
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
      if (c.outputs["Q"]) regState.set(c.outputs["Q"], "0");
    }
  }

  const clockNet = netlist.clockNet;
  const resetNet = netlist.resetNet;
  const stimInputs = netlist.inputs.filter((n) => n !== clockNet && n !== resetNet);
  const totalSteps = cycles * 2;

  for (let step = 0; step < totalSteps; step++) {
    const cycleIdx = Math.floor(step / 2);
    const clkHigh = step % 2 === 1;
    const isReset = cycleIdx < resetCycles;
    const tNs = Number((step * halfPeriodNs).toFixed(3));
    times.push(tNs);

    const netVal = new Map<string, Bit4>();
    if (clockNet) netVal.set(clockNet, clkHigh ? "1" : "0");
    if (resetNet) netVal.set(resetNet, isReset ? "1" : "0");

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

    for (const [q, v] of regState) {
      netVal.set(q, v);
    }

    const readNet = (n?: string): Bit4 => (n ? (netVal.get(n) ?? "X") : "X");

    // Settle combinational network in topological order (up to 3 relaxation passes)
    for (let pass = 0; pass < 3; pass++) {
      for (const c of netlist.cells) {
        if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") continue;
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
            out = readNet(c.inputs["A"]);
            break;
          case "INV_X1":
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
          case "XOR2_X1":
            out = xorBit(readNet(c.inputs["A"]), readNet(c.inputs["B"]));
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

    // Latch next flip-flop state on rising clock edge
    if (clkHigh) {
      const nextReg = new Map<string, Bit4>();
      for (const c of netlist.cells) {
        if (c.cellType !== "DFF_X1" && c.cellType !== "DFFR_X1") continue;
        const q = c.outputs["Q"];
        if (!q) continue;
        const rstActive = c.cellType === "DFFR_X1" && readNet(c.inputs["R"]) === "1";
        nextReg.set(q, rstActive ? "0" : readNet(c.inputs["D"]));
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
