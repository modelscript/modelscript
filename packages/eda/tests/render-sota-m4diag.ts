// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runRtlToGdsiiTapeout } from "../src/pnr/index.js";

const fixturesDir = resolve(process.cwd(), "apps/docs/scripts/fixtures/verilog-6502");
const tapeout = runRtlToGdsiiTapeout(readFileSync(resolve(fixturesDir, "cpu.v"), "utf8"), {
  language: "verilog",
  topModule: "cpu",
  extraSources: [readFileSync(resolve(fixturesDir, "ALU.v"), "utf8")],
  verifyLec: false,
  renderPng: false,
});
const p = tapeout.placement;
// Check Y distribution across 57 rows!
const rowBins = new Array(10).fill(0);
for (const c of p.cells) {
  const b = Math.min(9, Math.max(0, Math.floor((c.rowIndex / p.numRows) * 10)));
  rowBins[b]++;
}
console.log("Cell count Y-bins (rows 0..56):", rowBins);

// Check HPWL distribution of nets
const netPts = new Map<string, Array<{ x: number; y: number }>>();
for (const c of p.cells) {
  for (const net of [...Object.values(c.inputs), ...Object.values(c.outputs)]) {
    let arr = netPts.get(net);
    if (!arr) {
      arr = [];
      netPts.set(net, arr);
    }
    arr.push({ x: c.xDb, y: c.rowIndex * 2800 });
  }
}
const hpwls: number[] = [];
for (const pts of netPts.values()) {
  if (pts.length < 2) continue;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  hpwls.push((maxX - minX + maxY - minY) / 1000);
}
hpwls.sort((a, b) => a - b);
console.log(
  "Net count:",
  hpwls.length,
  "p10/p50/p90/max HPWL (um):",
  hpwls[Math.floor(hpwls.length * 0.1)]?.toFixed(1),
  hpwls[Math.floor(hpwls.length * 0.5)]?.toFixed(1),
  hpwls[Math.floor(hpwls.length * 0.9)]?.toFixed(1),
  hpwls[hpwls.length - 1]?.toFixed(1),
);

// Check vertical span vs horizontal span of nets!
let sumDx = 0,
  sumDy = 0;
for (const pts of netPts.values()) {
  if (pts.length < 2) continue;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  sumDx += maxX - minX;
  sumDy += maxY - minY;
}
console.log("Total dx mm:", (sumDx / 1e6).toFixed(2), "Total dy mm:", (sumDy / 1e6).toFixed(2));
