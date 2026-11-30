// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runElectrostaticGlobalPlacement } from "../src/pnr/electrostatic-place.js";
import { CLEANROOM_STDCELLS } from "../src/pnr/stdcells.js";
import { synthesizeVerilogToGateNetlist } from "../src/synth/synthesize.js";

const fixturesDir = resolve(process.cwd(), "apps/docs/scripts/fixtures/verilog-6502");
const { netlist } = synthesizeVerilogToGateNetlist(readFileSync(resolve(fixturesDir, "cpu.v"), "utf8"), {
  language: "verilog",
  topModule: "cpu",
  extraSources: [readFileSync(resolve(fixturesDir, "ALU.v"), "utf8")],
});
const macros = netlist.cells.map(
  (c) => CLEANROOM_STDCELLS[c.cellType as keyof typeof CLEANROOM_STDCELLS] ?? CLEANROOM_STDCELLS.NAND2_X1,
);
const ioPinPos = new Map<string, { x: number; y: number }>();
netlist.inputs.forEach((n, i) => ioPinPos.set(n, { x: 9200, y: 10000 + ((i + 0.5) / netlist.inputs.length) * 159600 }));
netlist.outputs.forEach((n, i) =>
  ioPinPos.set(n, { x: 169200, y: 10000 + ((i + 0.5) / netlist.outputs.length) * 159600 }),
);

const res = runElectrostaticGlobalPlacement(netlist, {
  macros,
  ioPinPos,
  coreX0Db: 10000,
  coreY0Db: 10000,
  coreWidthDb: 158400,
  coreHeightDb: 159600,
});
const bins = new Array(10).fill(0);
const ybins = new Array(10).fill(0);
for (let i = 0; i < res.cx.length; i++) {
  bins[Math.min(9, Math.max(0, Math.floor(((res.cx[i]! - 10000) / 158400) * 10)))]++;
  ybins[Math.min(9, Math.max(0, Math.floor(((res.cy[i]! - 10000) / 159600) * 10)))]++;
}
console.log("Continuous ePlace:", { iters: res.iterations, overflow: res.overflowRatio, Xbins: bins, Ybins: ybins });
