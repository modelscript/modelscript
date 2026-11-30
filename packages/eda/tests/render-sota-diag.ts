// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runRtlToGdsiiTapeout } from "../src/pnr/index.js";

const fixturesDir = resolve(process.cwd(), "apps/docs/scripts/fixtures/verilog-6502");
const cpuSrc = readFileSync(resolve(fixturesDir, "cpu.v"), "utf8");
const aluSrc = readFileSync(resolve(fixturesDir, "ALU.v"), "utf8");

const tapeout = runRtlToGdsiiTapeout(cpuSrc, {
  language: "verilog",
  topModule: "cpu",
  extraSources: [aluSrc],
  verifyLec: false,
  renderPng: false,
});

const p = tapeout.placement;
console.log("placer:", {
  cells: p.cells.length,
  fillers: p.fillers.length,
  numRows: p.numRows,
  util: p.utilization,
  hpwlUm: p.hpwlUm,
  dieW: p.dieWidthDb,
  dieH: p.dieHeightDb,
  coreX0: p.coreX0Db,
  coreW: p.coreWidthDb,
});

// Histogram cell X coordinates in 10 bins across coreWidth
const bins = new Array(10).fill(0);
const rowCellCounts: number[] = [];
for (const c of p.cells) {
  const b = Math.min(9, Math.max(0, Math.floor(((c.xDb - p.coreX0Db) / p.coreWidthDb) * 10)));
  bins[b]++;
}
console.log("Cell count X-bins (0=left .. 9=right):", bins);

const fillerBins = new Array(10).fill(0);
for (const f of p.fillers) {
  const b = Math.min(9, Math.max(0, Math.floor(((f.xDb - p.coreX0Db) / p.coreWidthDb) * 10)));
  fillerBins[b]++;
}
console.log("Filler count X-bins:", fillerBins);

// Check wire counts by layer AND net
const wiresByNet = new Map<string, number>();
for (const w of tapeout.routing.wires) {
  wiresByNet.set(w.net, (wiresByNet.get(w.net) || 0) + 1);
}
const topNets = [...wiresByNet.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
console.log("Top 15 nets by wire segment count:", topNets);

// Check cell areas vs core area
let totalCellW = 0;
for (const c of p.cells) totalCellW += c.macro.widthDb;
console.log(
  "Avg cell width um:",
  (totalCellW / p.cells.length / 1000).toFixed(2),
  "Total cell area utilization:",
  (totalCellW / (p.numRows * p.coreWidthDb)).toFixed(3),
);
