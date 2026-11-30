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
const m4ByNet = new Map<string, { count: number; totalLen: number }>();
for (const w of tapeout.routing.wires) {
  if (w.layer !== 11) continue;
  let len = 0;
  for (let i = 1; i < w.points.length; i++)
    len += Math.abs(w.points[i]!.x - w.points[i - 1]!.x) + Math.abs(w.points[i]!.y - w.points[i - 1]!.y);
  const cur = m4ByNet.get(w.net) ?? { count: 0, totalLen: 0 };
  cur.count++;
  cur.totalLen += len;
  m4ByNet.set(w.net, cur);
}
console.log("Distinct nets using L11 (METAL4):", m4ByNet.size);
console.log(
  "Top 15 M4 nets:",
  [...m4ByNet.entries()]
    .sort((a, b) => b[1].totalLen - a[1].totalLen)
    .slice(0, 15)
    .map(([k, v]) => [k, v.count, (v.totalLen / 1000).toFixed(1) + "um"]),
);
