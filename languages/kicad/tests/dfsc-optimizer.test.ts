// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { optimizeBomForManufacturing } from "../src/dfsc-optimizer.js";
import type { DistributorPartRecord, DistributorProvider } from "../src/supply-chain.js";
import type { KiCadBoard } from "../src/types.js";

function makeCustomBoard(footprints: KiCadBoard["footprints"]): KiCadBoard {
  return {
    kind: "kicad_pcb",
    version: "20240108",
    generator: "modelscript-dfsc-test",
    layers: [{ id: 0, name: "F.Cu", type: "signal" }],
    stackup: [],
    nets: [],
    footprints,
    segments: [],
    arcs: [],
    vias: [],
    zones: [],
    outline: [],
    diagnostics: [],
  };
}

describe("@modelscript/kicad — DFSC Basic-Part & Alternate BOM Optimizer", () => {
  it("upgrades extended passives to JLCPCB Basic and replaces obsolete out-of-stock ICs", async () => {
    const mockCatalog: DistributorPartRecord[] = [
      {
        mpn: "RC0805FR-0710KL-EXT",
        manufacturer: "YAGEO",
        value: "10k",
        packageName: "0805",
        description: "RES 10K OHM 1% 1/8W 0805 (Extended)",
        lifecycle: "active",
        offers: [
          {
            distributor: "lcsc",
            sku: "C999001",
            stock: 50000,
            moq: 1,
            jlcpcbPartClass: "extended",
            rohs: true,
            priceBreaks: [
              { minQty: 1, unitPriceUsd: 0.02 },
              { minQty: 100, unitPriceUsd: 0.015 },
            ],
          },
        ],
      },
      {
        mpn: "0805W8F1002T5E",
        manufacturer: "UNI-ROYAL",
        value: "10k",
        packageName: "0805",
        description: "RES 10K OHM 1% 1/8W 0805 (Basic)",
        lifecycle: "active",
        offers: [
          {
            distributor: "lcsc",
            sku: "C17414-BASIC",
            stock: 1800000,
            moq: 1,
            jlcpcbPartClass: "basic",
            rohs: true,
            priceBreaks: [
              { minQty: 1, unitPriceUsd: 0.002 },
              { minQty: 100, unitPriceUsd: 0.0015 },
            ],
          },
          {
            distributor: "digikey",
            sku: "UNI-0805-10K-ND",
            stock: 100000,
            moq: 1,
            rohs: true,
            priceBreaks: [{ minQty: 1, unitPriceUsd: 0.02 }],
          },
        ],
      },
      {
        mpn: "OLD-REG-OBSOLETE",
        manufacturer: "Legacy Semi",
        value: "3.3V",
        packageName: "SOT-223",
        description: "Obsolete 3.3V LDO Regulator",
        lifecycle: "obsolete",
        alternates: ["AMS1117-3.3"],
        offers: [
          {
            distributor: "lcsc",
            sku: "C888000",
            stock: 0,
            moq: 1,
            jlcpcbPartClass: "extended",
            rohs: true,
            priceBreaks: [
              { minQty: 1, unitPriceUsd: 0.45 },
              { minQty: 100, unitPriceUsd: 0.35 },
            ],
          },
        ],
      },
      {
        mpn: "AMS1117-3.3",
        manufacturer: "Advanced Monolithic Systems",
        value: "AMS1117-3.3",
        packageName: "SOT-223",
        description: "IC REG LINEAR 3.3V 1A SOT223",
        lifecycle: "active",
        offers: [
          {
            distributor: "lcsc",
            sku: "C6186",
            stock: 680000,
            moq: 1,
            jlcpcbPartClass: "basic",
            rohs: true,
            priceBreaks: [
              { minQty: 1, unitPriceUsd: 0.068 },
              { minQty: 10, unitPriceUsd: 0.049 },
              { minQty: 100, unitPriceUsd: 0.036 },
              { minQty: 1000, unitPriceUsd: 0.026 },
            ],
          },
          {
            distributor: "digikey",
            sku: "AMS1117-3.3-ND",
            stock: 42000,
            moq: 1,
            rohs: true,
            priceBreaks: [{ minQty: 1, unitPriceUsd: 0.48 }],
          },
        ],
      },
    ];

    const mockProvider: DistributorProvider = {
      name: "mock-dfsc",
      lookupPart(query) {
        if (query.mpn) {
          return mockCatalog.filter((r) => r.mpn.toUpperCase() === query.mpn!.toUpperCase());
        }
        return mockCatalog.filter((r) => {
          const valMatch =
            !query.value || (r.value !== undefined && r.value.toLowerCase() === query.value.toLowerCase());
          const fpUpper = (query.footprint ?? "").toUpperCase();
          const pkgMatch = !r.packageName || !fpUpper || fpUpper.includes(r.packageName.toUpperCase());
          return valMatch && pkgMatch;
        });
      },
    };

    const board = makeCustomBoard([
      {
        libId: "Resistor_SMD:R_0805_2012Metric",
        refDes: "R1",
        value: "10k",
        mpn: "RC0805FR-0710KL-EXT",
        layer: "F.Cu",
        at: [10, 10],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Package_TO_SOT_SMD:SOT-223-3_TabPin2",
        refDes: "U1",
        value: "3.3V",
        mpn: "OLD-REG-OBSOLETE",
        layer: "F.Cu",
        at: [30, 10],
        rotation: 0,
        pads: [],
      },
    ]);

    const report = await optimizeBomForManufacturing(board, {
      boardQuantity: 5,
      quantityBreaks: [5, 50, 500],
      providers: [mockProvider],
    });

    assert.strictEqual(report.boardQuantity, 5);
    assert(report.recommendations.length >= 2, `Expected >= 2 recommendations, got ${report.recommendations.length}`);
    assert.strictEqual(report.mpnPatchMap["R1"], "0805W8F1002T5E");
    assert.strictEqual(report.mpnPatchMap["U1"], "AMS1117-3.3");

    const r1Rec = report.recommendations.find((r) => r.refDesList.includes("R1"));
    assert(r1Rec, "Expected recommendation for R1");
    assert.strictEqual(r1Rec.recommendedPartClass, "basic");
    assert.strictEqual(r1Rec.feederFeeSavedUsd, 3.0);
    assert(r1Rec.risksEliminated.includes("extended_reel_fee"));

    const u1Rec = report.recommendations.find((r) => r.refDesList.includes("U1"));
    assert(u1Rec, "Expected recommendation for U1");
    assert.strictEqual(u1Rec.recommendedPartClass, "basic");
    assert(u1Rec.risksEliminated.includes("obsolete_part"));
    assert(u1Rec.risksEliminated.includes("out_of_stock"));

    assert(report.totalSavingsPrimaryQtyUsd > 0, "Expected positive primary quantity savings");
    assert.strictEqual(report.baselineCostByQty.length, 3);
    assert.strictEqual(report.optimizedCostByQty.length, 3);

    for (let i = 0; i < report.optimizedCostByQty.length; i++) {
      const baseSummary = report.baselineCostByQty[i]!;
      const optSummary = report.optimizedCostByQty[i]!;
      assert.strictEqual(optSummary.optimizedFeederFeesUsd, 0);
      assert(
        optSummary.optimizedTotalCostUsd < baseSummary.baselineTotalCostUsd,
        `Expected optimized cost (${optSummary.optimizedTotalCostUsd}) < baseline (${baseSummary.baselineTotalCostUsd}) at qty ${optSummary.quantity}`,
      );
      assert(optSummary.savingsUsd > 0);
    }

    assert.strictEqual(report.unresolvedRisks.length, 0);
    assert.strictEqual(report.dfscScore, 100);
  });

  it("works offline out of the box on raw .kicad_pcb S-expressions with lifecycle & unmatched risks", async () => {
    const pcbSExpr = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
      )
      (footprint "Resistor_SMD:R_0603_1608Metric"
        (layer "F.Cu")
        (at 10 10)
        (property "Reference" "R1")
        (property "Value" "10k")
        (property "MPN" "RC0603FR-0710KL")
      )
      (footprint "Resistor_SMD:R_0805_2012Metric"
        (layer "F.Cu")
        (at 20 10)
        (property "Reference" "R2")
        (property "Value" "4.7k")
        (property "MPN" "MISSING-4K7-0805")
      )
      (footprint "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm"
        (layer "F.Cu")
        (at 35 15)
        (property "Reference" "U1")
        (property "Value" "MAX232")
        (property "MPN" "MAX232DR")
      )
      (footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"
        (layer "F.Cu")
        (at 50 15)
        (property "Reference" "U2")
        (property "Value" "MC34063")
        (property "MPN" "MC34063ADR-OBS")
      )
    )`;

    const report = await optimizeBomForManufacturing(pcbSExpr, {
      boardQuantity: 25,
      quantityBreaks: [10, 100],
    });

    // boardQuantity (25) must be merged, sorted, and deduplicated into quantity breaks
    assert.deepStrictEqual(
      report.optimizedCostByQty.map((q) => q.quantity),
      [10, 25, 100],
    );

    // R1 is already optimal active JLCPCB basic -> should NOT be patched
    assert.strictEqual(report.mpnPatchMap["R1"], undefined);

    // R2 (unmatched 4.7k 0805) should resolve via supplemental JLCPCB basic catalog
    assert.strictEqual(report.mpnPatchMap["R2"], "RC0805FR-074K7L");
    // U1 (NRND MAX232DR) should upgrade to active MAX3232CDR
    assert.strictEqual(report.mpnPatchMap["U1"], "MAX3232CDR");
    // U2 (obsolete low-stock MC34063ADR-OBS) should upgrade to active AP63205WU-7
    assert.strictEqual(report.mpnPatchMap["U2"], "AP63205WU-7");

    assert(report.dfscScore >= 70 && report.dfscScore <= 100);
    assert.strictEqual(
      report.unresolvedRisks.some(
        (r) => r.code === "obsolete_part" || r.code === "nrnd_part" || r.code === "unmatched_part",
      ),
      false,
    );
  });

  it("never cross-matches incompatible SMD passive footprints and validates quantities", async () => {
    const mismatchOnlyProvider: DistributorProvider = {
      name: "mismatch-provider",
      lookupPart(query) {
        if (query.mpn === "EXT-0805-ONLY") {
          return [
            {
              mpn: "EXT-0805-ONLY",
              manufacturer: "Acme",
              value: "2.2k",
              packageName: "0805",
              description: "2.2k 0805 extended",
              lifecycle: "active",
              offers: [
                {
                  distributor: "lcsc",
                  sku: "C777001",
                  stock: 10000,
                  moq: 1,
                  jlcpcbPartClass: "extended",
                  rohs: true,
                  priceBreaks: [{ minQty: 1, unitPriceUsd: 0.03 }],
                },
              ],
            },
          ];
        }
        return [
          {
            mpn: "WRONG-0402-BASIC",
            manufacturer: "Acme",
            value: "2.2k",
            packageName: "0402",
            description: "2.2k 0402 basic (wrong footprint!)",
            lifecycle: "active",
            offers: [
              {
                distributor: "lcsc",
                sku: "C777002",
                stock: 1000000,
                moq: 1,
                jlcpcbPartClass: "basic",
                rohs: true,
                priceBreaks: [{ minQty: 1, unitPriceUsd: 0.001 }],
              },
            ],
          },
        ];
      },
    };

    const board = makeCustomBoard([
      {
        libId: "Resistor_SMD:R_0805_2012Metric",
        refDes: "R1",
        value: "2.2k",
        mpn: "EXT-0805-ONLY",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
    ]);

    const report = await optimizeBomForManufacturing(board, {
      boardQuantity: 5,
      providers: [mismatchOnlyProvider],
    });

    // Must NOT recommend the 0402 resistor for an 0805 footprint
    assert.strictEqual(report.recommendations.length, 0);
    assert.strictEqual(report.mpnPatchMap["R1"], undefined);

    await assert.rejects(() => optimizeBomForManufacturing(board, { boardQuantity: 0 }), RangeError);
  });
});
