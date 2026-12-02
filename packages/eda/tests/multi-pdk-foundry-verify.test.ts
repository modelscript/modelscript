// SPDX-License-Identifier: AGPL-3.0-or-later

import { decodeGdsiiBinary, encodeGdsiiBinary, type GdsiiLibrary } from "@modelscript/gdsii";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runRtlToGdsiiTapeoutWithPdk, type MemoryPdkProvider, type StdCellKind } from "../src/pdk/index.js";
import type { PlacementResult } from "../src/pnr/index.js";
import { parseKLayoutDrcXml } from "../src/signoff/calibration.js";
import { verifyGdsiiLvs } from "../src/signoff/lvs-drc.js";
import type { MappedGateNetlist } from "../src/synth/synthesize.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");

const COUNTER8_VERILOG = `
module counter8(
  input clk,
  input rst,
  input en,
  input load,
  input [7:0] d,
  output reg [7:0] q
);
  always @(posedge clk) begin
    if (rst) q <= 8'h00;
    else if (load) q <= d;
    else if (en) q <= q + 8'h01;
  end
endmodule
`;

const ALU16_VERILOG = `
module alu16(
  input clk,
  input [1:0] op,
  input [15:0] a,
  input [15:0] b,
  output reg [15:0] y
);
  always @(posedge clk) begin
    case (op)
      2'b00: y <= a + b;
      2'b01: y <= a - b;
      2'b10: y <= a ^ b;
      default: y <= ~(a | b);
    endcase
  end
endmodule
`;

const GF180_NATIVE_GDS_MAP: Record<number, { layer: number; datatype: number }> = {
  1: { layer: 21, datatype: 0 }, // nwell
  2: { layer: 22, datatype: 0 }, // comp
  3: { layer: 30, datatype: 0 }, // poly2
  4: { layer: 33, datatype: 0 }, // contact
  5: { layer: 34, datatype: 0 }, // metal1
  6: { layer: 35, datatype: 0 }, // via1
  7: { layer: 36, datatype: 0 }, // metal2
  8: { layer: 38, datatype: 0 }, // via2
  9: { layer: 42, datatype: 0 }, // metal3
  10: { layer: 40, datatype: 0 }, // via3
  11: { layer: 46, datatype: 0 }, // metal4
  12: { layer: 81, datatype: 0 }, // metal5 / pad
  13: { layer: 81, datatype: 0 }, // metal5
  14: { layer: 41, datatype: 0 }, // via4
};

const IHP_NATIVE_GDS_MAP: Record<number, { layer: number; datatype: number }> = {
  1: { layer: 31, datatype: 0 }, // nwell_drw
  2: { layer: 1, datatype: 0 }, // activ_drw
  3: { layer: 5, datatype: 0 }, // gatpoly_drw
  4: { layer: 6, datatype: 0 }, // cont_drw
  5: { layer: 8, datatype: 0 }, // metal1_drw
  6: { layer: 19, datatype: 0 }, // via1_drw
  7: { layer: 10, datatype: 0 }, // metal2_drw
  8: { layer: 29, datatype: 0 }, // via2_drw
  9: { layer: 30, datatype: 0 }, // metal3_drw
  10: { layer: 49, datatype: 0 }, // via3_drw
  11: { layer: 50, datatype: 0 }, // metal4_drw
  12: { layer: 67, datatype: 0 }, // metal5_drw / pad
  13: { layer: 67, datatype: 0 }, // metal5_drw
  14: { layer: 66, datatype: 0 }, // via4_drw
};

function remapGdsLibraryLayers(
  lib: GdsiiLibrary,
  layerMap: Record<number, { layer: number; datatype: number }>,
): GdsiiLibrary {
  return {
    ...lib,
    structures: lib.structures.map((st) => ({
      ...st,
      elements: st.elements.map((el) => {
        if (el.kind === "boundary" || el.kind === "path") {
          const mapped = layerMap[el.layer];
          if (mapped) return { ...el, layer: mapped.layer, datatype: mapped.datatype };
        } else if (el.kind === "text") {
          const mapped = layerMap[el.layer];
          if (mapped) return { ...el, layer: mapped.layer };
        }
        return el;
      }),
    })),
  };
}

function assertNoRowOverlaps(placement: PlacementResult): void {
  const byRow = new Map<number, typeof placement.cells>();
  for (const c of placement.cells) {
    const arr = byRow.get(c.rowIndex) ?? [];
    arr.push(c);
    byRow.set(c.rowIndex, arr);
  }
  for (const rowCells of byRow.values()) {
    rowCells.sort((a, b) => a.xDb - b.xDb);
    for (let i = 1; i < rowCells.length; i++) {
      const prev = rowCells[i - 1]!;
      const curr = rowCells[i]!;
      assert.ok(
        prev.xDb + prev.macro.widthDb <= curr.xDb,
        `Stdcell overlap in row ${curr.rowIndex}: ${prev.id} ends at ${prev.xDb + prev.macro.widthDb} > ${curr.xDb}`,
      );
    }
  }
}

function remapNetlistToFoundry(
  netlist: MappedGateNetlist,
  stdCellMap: Partial<Record<StdCellKind | "FILL_X1" | "IO_PAD", { foundryCell: string }>>,
): MappedGateNetlist {
  return {
    ...netlist,
    cells: netlist.cells.map((c) => ({
      ...c,
      cellType: (stdCellMap[c.cellType]?.foundryCell ?? c.cellType) as MappedGateNetlist["cells"][number]["cellType"],
    })),
  };
}

async function createBundledGf180McuPdkProvider(): Promise<MemoryPdkProvider> {
  const entry = resolve(HERE, "../../pdk-gf180mcu/dist/src/index.js");
  const mod = (await import(pathToFileURL(entry).href)) as {
    createBundledGf180McuPdkProvider: () => MemoryPdkProvider;
  };
  return mod.createBundledGf180McuPdkProvider();
}

async function createBundledIhpSg13g2PdkProvider(): Promise<MemoryPdkProvider> {
  const entry = resolve(HERE, "../../pdk-ihp-sg13g2/dist/src/index.js");
  const mod = (await import(pathToFileURL(entry).href)) as {
    createBundledIhpSg13g2PdkProvider: () => MemoryPdkProvider;
  };
  return mod.createBundledIhpSg13g2PdkProvider();
}

describe("Multi-PDK Foundry Verification (GF180MCU D & IHP SG13G2)", () => {
  const pdkConfigs = [
    {
      pdkId: "gf180mcuD",
      label: "gf180",
      loadProvider: createBundledGf180McuPdkProvider,
      nativeLayerMap: GF180_NATIVE_GDS_MAP,
      expectedM1Layer: 34,
      expectedM2Layer: 36,
      designs: [
        // Legalized zero-short bounds at utilization=0.35
        { name: "counter8", src: COUNTER8_VERILOG, maxShorts: 0, maxInternalDrc: 36 },
        { name: "alu16", src: ALU16_VERILOG, maxShorts: 0, maxInternalDrc: 192 },
      ],
    },
    {
      pdkId: "ihp-sg13g2",
      label: "ihp",
      loadProvider: createBundledIhpSg13g2PdkProvider,
      nativeLayerMap: IHP_NATIVE_GDS_MAP,
      expectedM1Layer: 8,
      expectedM2Layer: 10,
      designs: [
        // Legalized zero-short bounds at utilization=0.35
        { name: "counter8", src: COUNTER8_VERILOG, maxShorts: 0, maxInternalDrc: 8 },
        { name: "alu16", src: ALU16_VERILOG, maxShorts: 0, maxInternalDrc: 56 },
      ],
    },
  ] as const;

  for (const cfg of pdkConfigs) {
    for (const d of cfg.designs) {
      it(`runs end-to-end ${d.name} tapeout on ${cfg.pdkId} with 0 fallback nets, clean LEC/LVS, and native GDS remapping`, async () => {
        const provider = await cfg.loadProvider();
        const manifest = await provider.getManifest();
        const track = manifest.tracks[0]!;

        const res = await runRtlToGdsiiTapeoutWithPdk(d.src, provider, {
          topModule: d.name,
          padlessMacro: true,
          verifyLec: true,
          utilization: 0.35,
        });

        const { tapeout } = res;
        console.log(
          `[${cfg.pdkId}:${d.name}] cells=${tapeout.netlist.cells.length} wires=${tapeout.routing.wires.length} vias=${tapeout.routing.vias.length} fallback=${tapeout.routing.fallbackNetCount} shorts=${tapeout.routing.shortCount} internalDrc=${tapeout.drcDiagnostics.length}`,
        );

        assert.equal(res.pdkId, cfg.pdkId);
        assert.equal(tapeout.lec?.equivalent, true, `${cfg.pdkId}:${d.name} SAT LEC failed`);
        assert.equal(tapeout.routing.fallbackNetCount, 0, `${cfg.pdkId}:${d.name} expected 0 fallback nets`);
        assert.ok(
          tapeout.routing.shortCount <= d.maxShorts,
          `${cfg.pdkId}:${d.name} shortCount=${tapeout.routing.shortCount} exceeded baseline ${d.maxShorts}`,
        );
        assert.ok(
          tapeout.drcDiagnostics.length <= d.maxInternalDrc,
          `${cfg.pdkId}:${d.name} internalDrc=${tapeout.drcDiagnostics.length} exceeded baseline ${d.maxInternalDrc}`,
        );

        assertNoRowOverlaps(tapeout.placement);
        const foundryNetlist = remapNetlistToFoundry(tapeout.netlist, track.stdCellMap);
        const lvs = verifyGdsiiLvs(foundryNetlist, tapeout.placement);
        assert.equal(lvs.equivalent, true, `${cfg.pdkId}:${d.name} topological LVS failed: ${lvs.summary}`);

        const decoded = decodeGdsiiBinary(tapeout.gdsBytes);
        const remapped = remapGdsLibraryLayers(decoded, cfg.nativeLayerMap);
        const reencoded = encodeGdsiiBinary(remapped);
        const roundtrip = decodeGdsiiBinary(reencoded);
        const top = roundtrip.structures.find((s) => s.name === d.name);
        assert.ok(top, `${cfg.pdkId}:${d.name} top structure missing after GDS layer remap`);

        const hasNativeM1 = top.elements.some(
          (el) => (el.kind === "path" || el.kind === "boundary") && el.layer === cfg.expectedM1Layer,
        );
        const hasNativeM2 = top.elements.some(
          (el) => (el.kind === "path" || el.kind === "boundary") && el.layer === cfg.expectedM2Layer,
        );
        assert.ok(hasNativeM1 && hasNativeM2, `${cfg.pdkId}:${d.name} missing remapped native M1/M2 layers`);
      });
    }
  }

  it("parses GF180MCU D KLayout XML DRC reports in .cache/gf180-verify when present", () => {
    const cacheDir = resolve(ROOT, ".cache/gf180-verify");
    const c8Path = resolve(cacheDir, "gf180_counter8_klayout.xml");
    const a16Path = resolve(cacheDir, "gf180_alu16_klayout.xml");
    if (!existsSync(c8Path) || !existsSync(a16Path)) {
      return;
    }

    const c8 = parseKLayoutDrcXml(readFileSync(c8Path, "utf8"));
    assert.equal(c8.topCell, "counter8");
    assert.equal(c8.itemCount, 784);
    assert.equal(c8.totalViolations, 784);
    assert.equal(c8.countsByCategory["V1.1"], undefined);
    assert.equal(c8.countsByCategory["V2.1"], undefined);
    assert.equal(c8.countsByCategory["V3.1"], undefined);
    assert.equal(c8.countsByCategory["V4.1"], undefined);
    assert.equal(c8.countsByCategory["V1.3c"], undefined);
    assert.equal(c8.countsByCategory["M2.2a"], 38);
    assert.equal(c8.countsByCategory["M1.2a"], 101);
    assert.equal(c8.countsByCategory["M1.3"], 151);
    assert.equal(c8.countsByCategory["M1.1"], 2);
    assert.equal(c8.countsByCategory["M4.2a"], undefined);

    const a16 = parseKLayoutDrcXml(readFileSync(a16Path, "utf8"));
    assert.equal(a16.topCell, "alu16");
    assert.equal(a16.itemCount, 2870);
    assert.equal(a16.totalViolations, 2870);
    assert.equal(a16.countsByCategory["V1.1"], undefined);
    assert.equal(a16.countsByCategory["V2.1"], undefined);
    assert.equal(a16.countsByCategory["V3.1"], undefined);
    assert.equal(a16.countsByCategory["V4.1"], undefined);
    assert.equal(a16.countsByCategory["V1.3c"], undefined);
    assert.equal(a16.countsByCategory["M2.2a"], 228);
    assert.equal(a16.countsByCategory["M1.2a"], 662);
    assert.equal(a16.countsByCategory["M1.3"], 1029);
    assert.equal(a16.countsByCategory["M4.2a"], 22);
  });

  it("parses IHP SG13G2 KLayout XML DRC reports in .cache/ihp-verify when present", () => {
    const cacheDir = resolve(ROOT, ".cache/ihp-verify");
    const c8Path = resolve(cacheDir, "ihp_counter8_klayout.xml");
    const a16Path = resolve(cacheDir, "ihp_alu16_klayout.xml");
    if (!existsSync(c8Path) || !existsSync(a16Path)) {
      return;
    }

    const c8 = parseKLayoutDrcXml(readFileSync(c8Path, "utf8"));
    assert.equal(c8.topCell, "counter8");
    assert.equal(c8.itemCount, 353);
    assert.equal(c8.totalViolations, 353);
    assert.equal(c8.countsByCategory["V1.a"], undefined);
    assert.equal(c8.countsByCategory["V2.a"], undefined);
    assert.equal(c8.countsByCategory["V2.c"], undefined);
    assert.equal(c8.countsByCategory["V3.a"], undefined);
    assert.equal(c8.countsByCategory["V3.c"], undefined);
    assert.equal(c8.countsByCategory["M1.b"], 142);
    assert.equal(c8.countsByCategory["M2.b"], undefined);
    assert.equal(c8.countsByCategory["M3.b"], undefined);
    assert.equal(c8.countsByCategory["M4.b"], undefined);

    const a16 = parseKLayoutDrcXml(readFileSync(a16Path, "utf8"));
    assert.equal(a16.topCell, "alu16");
    assert.equal(a16.itemCount, 965);
    assert.equal(a16.totalViolations, 965);
    assert.equal(a16.countsByCategory["V1.a"], undefined);
    assert.equal(a16.countsByCategory["V2.a"], undefined);
    assert.equal(a16.countsByCategory["V2.c"], undefined);
    assert.equal(a16.countsByCategory["V3.a"], undefined);
    assert.equal(a16.countsByCategory["V3.c"], undefined);
    assert.equal(a16.countsByCategory["M1.b"], 688);
    assert.equal(a16.countsByCategory["M2.b"], undefined);
    assert.equal(a16.countsByCategory["M3.b"], undefined);
    assert.equal(a16.countsByCategory["M4.b"], undefined);
    assert.equal(a16.countsByCategory["M1.e"], 4);
    assert.equal(a16.countsByCategory["M4.e"], undefined);
  });
});
