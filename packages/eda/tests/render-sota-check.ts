// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { extractTapeout3dSceneWithOverlays, runRtlToGdsiiTapeout } from "../src/pnr/index.js";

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

const outDir = "/home/omar/.gemini/antigravity/brain/499bd47b-462e-4db9-ad0e-30687088d033/scratch";
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, "cpu6502.gds"), tapeout.gdsBytes);

console.log(
  `die: ${tapeout.placement.dieWidthDb} x ${tapeout.placement.dieHeightDb} db (${(tapeout.placement.dieWidthDb / 1000).toFixed(1)} x ${(tapeout.placement.dieHeightDb / 1000).toFixed(1)} um)`,
);
console.log(
  `cells: ${tapeout.placement.cells.length}, fillers: ${tapeout.placement.fillers.length}, total wires: ${tapeout.routing.wires.length}, vias: ${tapeout.routing.vias.length}`,
);

// Analyze routing wires by layer
const wireStats = new Map<
  number,
  { count: number; totalLen: number; horiz: number; vert: number; bendy: number; maxLen: number }
>();
for (const w of tapeout.routing.wires) {
  let st = wireStats.get(w.layer);
  if (!st) {
    st = { count: 0, totalLen: 0, horiz: 0, vert: 0, bendy: 0, maxLen: 0 };
    wireStats.set(w.layer, st);
  }
  st.count++;
  let len = 0;
  let hasH = false;
  let hasV = false;
  for (let i = 1; i < w.points.length; i++) {
    const dx = Math.abs(w.points[i]!.x - w.points[i - 1]!.x);
    const dy = Math.abs(w.points[i]!.y - w.points[i - 1]!.y);
    len += dx + dy;
    if (dx > 0) hasH = true;
    if (dy > 0) hasV = true;
  }
  st.totalLen += len;
  if (len > st.maxLen) st.maxLen = len;
  if (hasH && hasV) st.bendy++;
  else if (hasH) st.horiz++;
  else if (hasV) st.vert++;
}
console.log("Routing wires by layer:");
for (const [layer, st] of [...wireStats.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(
    `  L${layer}: count=${st.count} avgLen=${(st.totalLen / st.count / 1000).toFixed(2)}um maxLen=${(st.maxLen / 1000).toFixed(2)}um H=${st.horiz} V=${st.vert} HV=${st.bendy}`,
  );
}

const { components } = extractTapeout3dSceneWithOverlays(tapeout);
console.log("3D Scene components:");
for (const c of components) {
  const pm = c.proceduralMesh;
  const tris = pm ? pm.indices.length / 3 : 0;
  console.log(`  ${c.name}: tris=${tris}`);
}
