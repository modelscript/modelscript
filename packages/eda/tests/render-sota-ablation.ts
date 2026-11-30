// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { placeGateNetlist } from "../src/pnr/floorplan-place.js";
import { synthesizeVerilogToGateNetlist } from "../src/synth/synthesize.js";

const fixturesDir = resolve(process.cwd(), "apps/docs/scripts/fixtures/verilog-6502");
const { netlist } = synthesizeVerilogToGateNetlist(readFileSync(resolve(fixturesDir, "cpu.v"), "utf8"), {
  language: "verilog",
  topModule: "cpu",
  extraSources: [readFileSync(resolve(fixturesDir, "ALU.v"), "utf8")],
});
for (const mode of ["force", "electrostatic"] as const) {
  const p = placeGateNetlist(netlist, { placerMode: mode });
  const bins = new Array(10).fill(0);
  for (const c of p.cells) bins[Math.min(9, Math.max(0, Math.floor(((c.xDb - p.coreX0Db) / p.coreWidthDb) * 10)))]++;
  console.log(mode, "hpwlUm=", p.hpwlUm, "X-bins=", bins);
}
