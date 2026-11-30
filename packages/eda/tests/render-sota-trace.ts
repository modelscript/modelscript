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

// Histogram L11 segment lengths
const l11Lens: number[] = [];
let l11Clock = 0;
for (const w of tapeout.routing.wires) {
  if (w.layer !== 11) continue;
  if (w.isClock) l11Clock++;
  let len = 0;
  for (let i = 1; i < w.points.length; i++)
    len += Math.abs(w.points[i]!.x - w.points[i - 1]!.x) + Math.abs(w.points[i]!.y - w.points[i - 1]!.y);
  l11Lens.push(len / 1000);
}
l11Lens.sort((a, b) => a - b);
console.log(
  "L11 wires:",
  l11Lens.length,
  "isClock:",
  l11Clock,
  "min/p10/p50/p90/max (um):",
  l11Lens[0]?.toFixed(1),
  l11Lens[Math.floor(l11Lens.length * 0.1)]?.toFixed(1),
  l11Lens[Math.floor(l11Lens.length * 0.5)]?.toFixed(1),
  l11Lens[Math.floor(l11Lens.length * 0.9)]?.toFixed(1),
  l11Lens[l11Lens.length - 1]?.toFixed(1),
);
const shortM4 = l11Lens.filter((x) => x < 15).length;
const longM4 = l11Lens.filter((x) => x >= 40).length;
console.log("L11 <15um:", shortM4, ">=40um:", longM4);

// Also check MST edge lengths across all nets!
const netPts = new Map<string, Array<{ x: number; y: number }>>();
for (const c of tapeout.placement.cells) {
  for (const net of [...Object.values(c.inputs), ...Object.values(c.outputs)]) {
    let arr = netPts.get(net);
    if (!arr) {
      arr = [];
      netPts.set(net, arr);
    }
    arr.push({ x: c.xDb / 1000, y: (c.rowIndex * 2800) / 1000 });
  }
}
const mstEdges: number[] = [];
for (const pts of netPts.values()) {
  if (pts.length < 2) continue;
  const inT = new Uint8Array(pts.length);
  inT[0] = 1;
  for (let s = 1; s < pts.length; s++) {
    let bestD = Infinity,
      bestJ = -1;
    for (let j = 1; j < pts.length; j++) {
      if (inT[j]) continue;
      for (let i = 0; i < pts.length; i++) {
        if (!inT[i]) continue;
        const d = Math.abs(pts[i]!.x - pts[j]!.x) + Math.abs(pts[i]!.y - pts[j]!.y);
        if (d < bestD) {
          bestD = d;
          bestJ = j;
        }
      }
    }
    inT[bestJ] = 1;
    mstEdges.push(bestD);
  }
}
mstEdges.sort((a, b) => a - b);
console.log(
  "MST edges:",
  mstEdges.length,
  "p10/p50/p90/max (um):",
  mstEdges[Math.floor(mstEdges.length * 0.1)]?.toFixed(1),
  mstEdges[Math.floor(mstEdges.length * 0.5)]?.toFixed(1),
  mstEdges[Math.floor(mstEdges.length * 0.9)]?.toFixed(1),
  mstEdges[mstEdges.length - 1]?.toFixed(1),
);
console.log("MST edges >= 25.6um (manhattan>64):", mstEdges.filter((x) => x >= 25.6).length);
