// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  BUILTIN_DISTRIBUTOR_CATALOG,
  OfflineCatalogProvider,
  createHttpDistributorProvider,
  enrichBoardBomSync,
  enrichBoardBomWithSupplyChain,
  exportDigiKeyBomCsv,
  exportJlcpcbBomCsv,
  type DistributorPartRecord,
  type DistributorProvider,
} from "../src/supply-chain.js";
import type { KiCadBoard } from "../src/types.js";

const SAMPLE_SUPPLY_CHAIN_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 10 10)
    (property "Reference" "R1")
    (property "Value" "10k")
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 15 10)
    (property "Reference" "R2")
    (property "Value" "10kΩ")
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 20 10)
    (property "Reference" "R10")
    (property "Value" "10K")
  )
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 25 10)
    (attr dnp)
    (property "Reference" "R_DNP")
    (property "Value" "4.7k")
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 30 10)
    (property "Reference" "C1")
    (property "Value" "100n")
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 35 10)
    (property "Reference" "C2")
    (property "Value" "0.1uF")
  )
  (footprint "Package_DFN_QFN:UFQFPN-48"
    (layer "F.Cu")
    (at 50 25)
    (property "Reference" "U1")
    (property "Value" "STM32G431CBU6")
    (property "MPN" "STM32G431CBU6")
  )
  (footprint "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12"
    (layer "F.Cu")
    (at 10 40)
    (property "Reference" "J1")
    (property "Value" "TYPE-C-31-M-12")
  )
  (footprint "Fiducial:Fiducial_1mm_Mask2mm"
    (layer "F.Cu")
    (at 5 5)
    (attr exclude_from_bom)
    (property "Reference" "FID1")
    (property "Value" "Fiducial")
  )
  (footprint "MountingHole:MountingHole_3.2mm_M3"
    (layer "F.Cu")
    (at 55 5)
    (attr board_only exclude_from_bom)
    (property "Reference" "H1")
    (property "Value" "MountingHole")
  )
)`;

function makeCustomBoard(footprints: KiCadBoard["footprints"]): KiCadBoard {
  return {
    kind: "kicad_pcb",
    version: "20240108",
    generator: "modelscript-test",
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

describe("@modelscript/kicad — Supply-Chain BOM Pricing, Stock & Distributor Sync Engine", () => {
  it("provides >= 22 curated built-in distributor catalog parts including lifecycle fixtures", () => {
    assert(BUILTIN_DISTRIBUTOR_CATALOG.length >= 22);
    const hasNrnd = BUILTIN_DISTRIBUTOR_CATALOG.some((r) => r.lifecycle === "nrnd" && (r.alternates?.length ?? 0) > 0);
    const hasObsolete = BUILTIN_DISTRIBUTOR_CATALOG.some(
      (r) => r.lifecycle === "obsolete" && (r.alternates?.length ?? 0) > 0,
    );
    assert(hasNrnd, "Catalog should contain at least one NRND fixture with alternates");
    assert(hasObsolete, "Catalog should contain at least one obsolete fixture with alternates");
  });

  it("matches parts by normalized MPN and value+package heuristics in OfflineCatalogProvider", () => {
    const provider = new OfflineCatalogProvider();

    const r0603 = provider.lookupPart({
      value: "10kΩ",
      footprint: "Resistor_SMD:R_0603_1608Metric",
    });
    assert.strictEqual(r0603.length, 1);
    assert.strictEqual(r0603[0]!.mpn, "RC0603FR-0710KL");

    const r0402 = provider.lookupPart({
      value: "10K",
      footprint: "Resistor_SMD:R_0402_1005Metric",
    });
    assert.strictEqual(r0402.length, 1);
    assert.strictEqual(r0402[0]!.mpn, "RC0402FR-0710KL");

    const r4k7 = provider.lookupPart({
      value: "4k7",
      footprint: "Resistor_SMD:R_0603_1608Metric",
    });
    assert.strictEqual(r4k7.length, 1);
    assert.strictEqual(r4k7[0]!.mpn, "RC0603FR-074K7L");

    const cap100n = provider.lookupPart({
      value: "100n",
      footprint: "Capacitor_SMD:C_0603_1608Metric",
    });
    assert.strictEqual(cap100n.length, 1);
    assert.strictEqual(cap100n[0]!.mpn, "CL10B104KB8NNNC");

    // Do not cross-match 1206 SMD footprint to 0603 resistor
    const r1206 = provider.lookupPart({
      value: "10k",
      footprint: "Resistor_SMD:R_1206_3216Metric",
    });
    assert.strictEqual(r1206.length, 0);

    // Explicit unknown MPN must not fall back to generic passive by value
    const unknownExplicitMpn = provider.lookupPart({
      mpn: "CUSTOM-NONEXISTENT-999",
      value: "10k",
      footprint: "Resistor_SMD:R_0603_1608Metric",
    });
    assert.strictEqual(unknownExplicitMpn.length, 0);
  });

  it("groups BOM lines, excludes DNP/no-BOM fiducials & mounting holes, and matches sync/async outputs", async () => {
    const asyncReport = await enrichBoardBomWithSupplyChain(SAMPLE_SUPPLY_CHAIN_PCB);
    const syncReport = enrichBoardBomSync(SAMPLE_SUPPLY_CHAIN_PCB);

    assert.deepStrictEqual(asyncReport, syncReport);
    assert.strictEqual(asyncReport.currency, "USD");
    assert.strictEqual(asyncReport.boardQuantity, 1);
    // R1/R2/R10 do NOT collapse across distinct raw value strings ("10k", "10kΩ", "10K") unless grouped by raw value,
    // wait: let's verify all 7 non-DNP footprints are accounted for and FID1/H1/R_DNP are excluded!
    assert.strictEqual(asyncReport.totalPartsPerBoard, 7);
    assert.strictEqual(asyncReport.unmatchedLines, 0);

    const allRefs = asyncReport.lines.flatMap((l) => l.refDesList);
    assert(!allRefs.includes("R_DNP"));
    assert(!allRefs.includes("FID1"));
    assert(!allRefs.includes("H1"));
    assert(allRefs.includes("R1"));
    assert(allRefs.includes("R2"));
    assert(allRefs.includes("R10"));
    assert(allRefs.includes("U1"));
    assert(allRefs.includes("J1"));

    // Explicit grouping test for identical value+footprint footprints
    const groupedBoard = makeCustomBoard([
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R10",
        value: "10k",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R2",
        value: "10k",
        layer: "F.Cu",
        at: [5, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R1",
        value: "10k",
        layer: "F.Cu",
        at: [10, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "MountingHole:MountingHole_3.2mm_M3",
        refDes: "H1",
        value: "MountingHole",
        dnp: true,
        layer: "F.Cu",
        at: [20, 0],
        rotation: 0,
        pads: [],
      },
    ]);
    const groupedReport = await enrichBoardBomWithSupplyChain(groupedBoard);
    assert.strictEqual(groupedReport.uniqueLines, 1);
    assert.deepStrictEqual(groupedReport.lines[0]!.refDesList, ["R1", "R2", "R10"]);
    assert.strictEqual(groupedReport.lines[0]!.quantityPerBoard, 3);
  });

  it("scales unit pricing across quantity price breaks (1 vs 100 boards)", async () => {
    const board = makeCustomBoard([
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R1",
        value: "10k",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Capacitor_SMD:C_0603_1608Metric",
        refDes: "C1",
        value: "100nF",
        layer: "F.Cu",
        at: [5, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Package_DFN_QFN:UFQFPN-48",
        refDes: "U1",
        value: "STM32G431CBU6",
        mpn: "STM32G431CBU6",
        layer: "F.Cu",
        at: [20, 10],
        rotation: 0,
        pads: [],
      },
    ]);

    const rep1 = await enrichBoardBomWithSupplyChain(board, { quantity: 1 });
    const rep100 = await enrichBoardBomWithSupplyChain(board, { quantity: 100 });

    assert.strictEqual(rep1.boardQuantity, 1);
    assert.strictEqual(rep100.boardQuantity, 100);
    assert.strictEqual(rep100.totalPartsBuild, 300);

    // 100-board price breaks must lower per-board unit cost
    assert(rep100.bomCostPerBoardUsd < rep1.bomCostPerBoardUsd);

    const u1Single = rep1.lines.find((l) => l.refDesList.includes("U1"))!;
    const u1Batch = rep100.lines.find((l) => l.refDesList.includes("U1"))!;
    assert.strictEqual(u1Single.unitPriceUsd, 2.65);
    assert.strictEqual(u1Batch.unitPriceUsd, 1.72);
    assert.strictEqual(u1Batch.totalLineCostUsd, 172);
  });

  it("tracks JLCPCB Basic vs Extended counts, feeder fees, and preferredDistributors", async () => {
    const board = makeCustomBoard([
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R1",
        value: "10k",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Package_DFN_QFN:UFQFPN-48",
        refDes: "U1",
        value: "STM32G431CBU6",
        mpn: "STM32G431CBU6",
        layer: "F.Cu",
        at: [10, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
        refDes: "J1",
        value: "TYPE-C-31-M-12",
        layer: "F.Cu",
        at: [20, 0],
        rotation: 0,
        pads: [],
      },
    ]);

    const defaultFees = await enrichBoardBomWithSupplyChain(board, {
      quantity: 5,
      includeExtendedFeederFees: true,
    });
    assert.strictEqual(defaultFees.jlcpcbBasicCount, 1);
    assert.strictEqual(defaultFees.jlcpcbExtendedCount, 2);
    assert.strictEqual(defaultFees.extendedFeederFeesUsd, 6.0);
    assert.strictEqual(
      defaultFees.totalBuildCostUsd,
      Math.round((defaultFees.bomCostPerBoardUsd * 5 + 6.0) * 1_000_000) / 1_000_000,
    );

    const noFees = await enrichBoardBomWithSupplyChain(board, {
      quantity: 5,
      includeExtendedFeederFees: false,
    });
    assert.strictEqual(noFees.extendedFeederFeesUsd, 0);

    const digikeyPref = await enrichBoardBomWithSupplyChain(board, {
      preferredDistributors: ["digikey", "lcsc"],
    });
    assert.strictEqual(digikeyPref.lines[0]!.selectedOffer?.distributor, "digikey");
    assert.strictEqual(digikeyPref.extendedFeederFeesUsd, 0);
  });

  it("emits structured risk flags for obsolete, nrnd, unmatched, stock, single_source, and non_rohs", async () => {
    const board = makeCustomBoard([
      {
        libId: "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
        refDes: "U1",
        value: "MC34063",
        mpn: "MC34063ADR-OBS",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm",
        refDes: "U2",
        value: "MAX232",
        mpn: "MAX232DR",
        layer: "F.Cu",
        at: [15, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Package_QFN:Custom_Unknown_ASIC",
        refDes: "U3",
        value: "MY_CUSTOM_ASIC",
        mpn: "NONEXISTENT-ASIC-42",
        layer: "F.Cu",
        at: [30, 0],
        rotation: 0,
        pads: [],
      },
    ]);

    // Quantity 20 exceeds MC34063ADR-OBS stock of 12 -> insufficient_stock + obsolete_part + single_source
    const report = await enrichBoardBomWithSupplyChain(board, { quantity: 20 });
    assert.strictEqual(report.matchedLines, 2);
    assert.strictEqual(report.unmatchedLines, 1);

    const riskCodes = new Set(report.risks.map((r) => r.code));
    assert(riskCodes.has("obsolete_part"));
    assert(riskCodes.has("nrnd_part"));
    assert(riskCodes.has("unmatched_part"));
    assert(riskCodes.has("insufficient_stock"));
    assert(riskCodes.has("single_source"));
    assert(riskCodes.has("extended_reel_fee"));

    const obsRisk = report.risks.find((r) => r.code === "obsolete_part")!;
    assert.strictEqual(obsRisk.severity, "error");
    assert(obsRisk.suggestedAlternates?.includes("TPS54302DDCR"));

    const nrndRisk = report.risks.find((r) => r.code === "nrnd_part")!;
    assert.strictEqual(nrndRisk.severity, "warning");
    assert(nrndRisk.suggestedAlternates?.includes("MAX3232CDR"));

    const u3Line = report.lines.find((l) => l.refDesList.includes("U3"))!;
    assert.strictEqual(u3Line.status, "unmatched");

    // Also test out_of_stock + non_rohs via custom provider
    const customProvider: DistributorProvider = {
      name: "mock-dist",
      async lookupPart(query) {
        if (query.mpn === "LEADED-ZERO-STOCK") {
          const rec: DistributorPartRecord = {
            mpn: "LEADED-ZERO-STOCK",
            manufacturer: "Acme",
            description: "Leaded obsolete IC",
            lifecycle: "active",
            alternates: ["ROHS-ALT-1"],
            offers: [
              {
                distributor: "mouser",
                sku: "999-LEADED-0",
                stock: 0,
                moq: 1,
                rohs: false,
                priceBreaks: [{ minQty: 1, unitPriceUsd: 1.5 }],
              },
            ],
          };
          return [rec];
        }
        return [];
      },
    };

    const customBoard = makeCustomBoard([
      {
        libId: "Package_SO:SOIC-8",
        refDes: "U9",
        value: "LEADED",
        mpn: "LEADED-ZERO-STOCK",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
    ]);
    const customRep = await enrichBoardBomWithSupplyChain(customBoard, {
      providers: [customProvider],
    });
    const customCodes = new Set(customRep.risks.map((r) => r.code));
    assert(customCodes.has("out_of_stock"));
    assert(customCodes.has("non_rohs"));
    assert(customCodes.has("single_source"));
  });

  it("supports HTTP distributor provider adapter and exports JLCPCB & DigiKey CSVs", async () => {
    const requestedUrls: string[] = [];
    const requestedAuth: string[] = [];

    const mockFetcher: typeof fetch = async (input, init) => {
      const reqUrl = typeof input === "string" ? input : input.toString();
      requestedUrls.push(reqUrl);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requestedAuth.push(headers["Authorization"] ?? "");
      if (!reqUrl.includes("CUSTOM-HTTP-IC")) {
        return new Response("Not Found", { status: 404, statusText: "Not Found" });
      }
      const record: DistributorPartRecord = {
        mpn: "CUSTOM-HTTP-IC",
        manufacturer: "HTTP Semi",
        value: "HTTP-IC",
        packageName: "QFN-24",
        description: "Live HTTP-fetched IC",
        lifecycle: "active",
        offers: [
          {
            distributor: "digikey",
            sku: "DK-HTTP-123",
            stock: 500,
            moq: 1,
            rohs: true,
            priceBreaks: [{ minQty: 1, unitPriceUsd: 3.25 }],
          },
          {
            distributor: "lcsc",
            sku: "C999999",
            stock: 1000,
            moq: 1,
            jlcpcbPartClass: "extended",
            rohs: true,
            priceBreaks: [{ minQty: 1, unitPriceUsd: 2.1 }],
          },
        ],
      };
      return new Response(JSON.stringify({ records: [record] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const httpProvider = createHttpDistributorProvider({
      name: "digikey",
      endpointUrl: "https://api.example.test/v1/parts",
      apiKey: "secret-token",
      fetcher: mockFetcher,
    });

    const notFound = await httpProvider.lookupPart({ mpn: "MISSING-PART" });
    assert.strictEqual(notFound.length, 0);

    const board = makeCustomBoard([
      {
        libId: "Package_DFN_QFN:QFN-24",
        refDes: "U1",
        value: "HTTP-IC",
        mpn: "CUSTOM-HTTP-IC",
        layer: "F.Cu",
        at: [0, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R1",
        value: "10k",
        layer: "F.Cu",
        at: [10, 0],
        rotation: 0,
        pads: [],
      },
      {
        libId: "Resistor_SMD:R_0603_1608Metric",
        refDes: "R2",
        value: "10k",
        layer: "F.Cu",
        at: [15, 0],
        rotation: 0,
        pads: [],
      },
    ]);

    // Combine HTTP provider with offline catalog for standard passives
    const report = await enrichBoardBomWithSupplyChain(board, {
      quantity: 10,
      providers: [httpProvider, new OfflineCatalogProvider()],
    });

    assert(requestedUrls.some((u) => u.includes("mpn=CUSTOM-HTTP-IC")));
    assert(requestedAuth.every((a) => a === "Bearer secret-token"));
    assert.strictEqual(report.matchedLines, 2);

    const jlcCsv = exportJlcpcbBomCsv(report.lines);
    const dkCsv = exportDigiKeyBomCsv(report.lines);
    assert.strictEqual(report.jlcpcbBomCsv, jlcCsv);
    assert.strictEqual(report.digikeyBomCsv, dkCsv);

    const jlcLines = jlcCsv.split("\n");
    assert.strictEqual(jlcLines[0], "Comment,Designator,Footprint,LCSC Part #");
    assert(jlcCsv.includes('"R1,R2"'));
    assert(jlcCsv.includes('"C25804"'));
    assert(jlcCsv.includes('"C999999"'));

    const dkLines = dkCsv.split("\n");
    assert.strictEqual(dkLines[0], "Quantity,Designator,Manufacturer Part Number,DigiKey Part Number,Value,Package");
    assert(dkCsv.includes('20,"R1,R2","RC0603FR-0710KL","311-10.0KHRCT-ND","10k","0603"'));
    assert(dkCsv.includes('10,"U1","CUSTOM-HTTP-IC","DK-HTTP-123","HTTP-IC","QFN-24"'));
  });
});
