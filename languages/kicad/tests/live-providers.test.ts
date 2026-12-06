// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createCompositeDistributorProvider,
  createDigiKeyProvider,
  createLcscProvider,
  createMouserProvider,
  estimateFabQuote,
  searchParts,
} from "../src/live-providers.js";
import { OfflineCatalogProvider, type DistributorPartRecord, type DistributorProvider } from "../src/supply-chain.js";
import type { KiCadBoard } from "../src/types.js";

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

const SAMPLE_2LAYER_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (gr_rect (start 0 0) (end 80 50) (layer "Edge.Cuts") (width 0.1))
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 10 10)
    (property "Reference" "R1")
    (property "Value" "10k")
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 20 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
  )
  (footprint "Package_DFN_QFN:UFQFPN-48"
    (layer "F.Cu")
    (at 40 25)
    (property "Reference" "U1")
    (property "Value" "STM32G431CBU6")
    (property "MPN" "STM32G431CBU6")
  )
  (footprint "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12"
    (layer "F.Cu")
    (at 70 25)
    (property "Reference" "J1")
    (property "Value" "TYPE-C-31-M-12")
  )
)`;

const SAMPLE_4LAYER_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" power)
    (2 "In2.Cu" power)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (gr_rect (start 0 0) (end 80 50) (layer "Edge.Cuts") (width 0.1))
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 10 10)
    (property "Reference" "R1")
    (property "Value" "10k")
  )
)`;

describe("@modelscript/kicad — Live Part-Search & Fab-Quote Connectors", () => {
  it("supports offline free-text searchParts queries and attribute filters", async () => {
    const res10k = await searchParts({ query: "10k 0603" });
    assert.ok(res10k.length >= 1);
    assert.equal(res10k[0]!.record.mpn, "RC0603FR-0710KL");
    assert.equal(res10k[0]!.hasJlcpcbBasic, true);

    const esp = await searchParts({ query: "esp32" });
    assert.equal(esp.length, 1);
    assert.equal(esp[0]!.record.mpn, "ESP32-S3-WROOM-1-N8");

    const usbc = await searchParts({ query: "usb-c" });
    assert.ok(usbc.some((r) => r.record.mpn === "TYPE-C-31-M-12"));

    const ldos = await searchParts({ query: "ldo 3.3v" });
    const ldoMpns = new Set(ldos.map((r) => r.record.mpn));
    assert.ok(ldoMpns.has("AMS1117-3.3"));
    assert.ok(ldoMpns.has("AP2112K-3.3TRG1"));

    const basicOnly = await searchParts({ jlcpcbBasicOnly: true });
    assert.ok(basicOnly.length >= 10);
    for (const item of basicOnly) {
      assert.equal(item.hasJlcpcbBasic, true);
      assert.equal(item.bestOffer?.jlcpcbPartClass, "basic");
    }
    assert.equal(
      basicOnly.some((r) => r.record.mpn === "ESP32-S3-WROOM-1-N8"),
      false,
    );

    const pkg0603 = await searchParts({ packageName: "0603" });
    assert.ok(pkg0603.length >= 5);
    for (const item of pkg0603) {
      assert.equal(item.record.packageName, "0603");
    }

    const cheap = await searchParts({ maxUnitPriceUsd: 0.02, inStockOnly: true });
    assert.ok(cheap.length >= 5);
    for (const item of cheap) {
      assert.ok(item.unitPriceUsd !== undefined && item.unitPriceUsd <= 0.02);
      assert.ok(item.totalStock > 0);
    }

    const customCatalog: DistributorPartRecord[] = [
      {
        mpn: "ZERO-STOCK-10K",
        manufacturer: "TestCo",
        value: "10k",
        packageName: "0603",
        description: "RES 10K 0603",
        lifecycle: "active",
        offers: [
          {
            distributor: "lcsc",
            sku: "C999999",
            stock: 0,
            moq: 1,
            jlcpcbPartClass: "basic",
            rohs: true,
            priceBreaks: [{ minQty: 1, unitPriceUsd: 0.005 }],
          },
        ],
      },
      {
        mpn: "IN-STOCK-10K",
        manufacturer: "TestCo",
        value: "10k",
        packageName: "0603",
        description: "RES 10K 0603",
        lifecycle: "active",
        offers: [
          {
            distributor: "lcsc",
            sku: "C888888",
            stock: 500,
            moq: 1,
            jlcpcbPartClass: "basic",
            rohs: true,
            priceBreaks: [{ minQty: 1, unitPriceUsd: 0.006 }],
          },
        ],
      },
    ];
    const inStockResults = await searchParts(
      { query: "10k", inStockOnly: true, limit: 1 },
      new OfflineCatalogProvider(customCatalog),
    );
    assert.equal(inStockResults.length, 1);
    assert.equal(inStockResults[0]!.record.mpn, "IN-STOCK-10K");
  });

  it("normalizes mocked HTTP responses from createLcscProvider", async () => {
    let seenUrl = "";
    let seenMethod = "";
    const lcsc = createLcscProvider({
      apiKey: "lcsc-key",
      fetcher: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "GET";
        return jsonResponse({
          result: {
            productList: [
              {
                productCode: "C25804",
                productModel: "RC0603FR-0710KL",
                brandNameEn: "YAGEO",
                encapStandard: "0603",
                productIntroEn: "RES 10K OHM 1% 1/10W 0603",
                stockNumber: 120000,
                minBuyNumber: 10,
                componentLibraryType: "base",
                isRohs: true,
                productStatus: "Active",
                productPriceList: [
                  { ladder: 10, usdPrice: 0.0045 },
                  { ladder: 100, usdPrice: 0.0022 },
                ],
              },
              {
                productCode: "C432211",
                productModel: "STM32G431CBU6",
                brandNameEn: "STMicroelectronics",
                encapStandard: "UFQFPN-48",
                productIntroEn: "IC MCU 32BIT 128KB FLASH",
                stockNumber: 1500,
                minBuyNumber: 1,
                componentLibraryType: "expand",
                isRohs: true,
                productPriceList: [{ ladder: 1, productPrice: 2.65 }],
              },
            ],
          },
        });
      },
    });

    const parts = await lcsc.lookupPart({ value: "10k", footprint: "0603" });
    assert.equal(seenUrl, "https://wmsc.lcsc.com/ftps/wm/product/search/list");
    assert.equal(seenMethod, "POST");
    assert.equal(parts.length, 2);

    assert.equal(parts[0]!.mpn, "RC0603FR-0710KL");
    assert.equal(parts[0]!.manufacturer, "YAGEO");
    assert.equal(parts[0]!.packageName, "0603");
    assert.equal(parts[0]!.lifecycle, "active");
    assert.equal(parts[0]!.offers[0]!.distributor, "lcsc");
    assert.equal(parts[0]!.offers[0]!.sku, "C25804");
    assert.equal(parts[0]!.offers[0]!.jlcpcbPartClass, "basic");
    assert.equal(parts[0]!.offers[0]!.stock, 120000);
    assert.equal(parts[0]!.offers[0]!.moq, 10);
    assert.equal(parts[0]!.offers[0]!.rohs, true);
    assert.equal(parts[0]!.offers[0]!.priceBreaks[0]!.unitPriceUsd, 0.0045);
    assert.match(parts[0]!.offers[0]!.productUrl ?? "", /C25804/);

    assert.equal(parts[1]!.offers[0]!.jlcpcbPartClass, "extended");

    // Also verify data.list + 405 GET fallback
    let fallbackMethod = "";
    const lcscProxy = createLcscProvider({
      endpointUrl: "https://proxy.example.test/lcsc",
      fetcher: async (_input, init) => {
        if (init?.method === "POST") return jsonResponse({}, 405, "Method Not Allowed");
        fallbackMethod = init?.method ?? "";
        return jsonResponse({
          data: {
            list: [
              {
                componentCode: "C14663",
                componentModelEn: "CL10B104KB8NNNC",
                componentBrandEn: "Samsung",
                componentSpecificationEn: "0603",
                describe: "CAP CER 100NF 50V 0603",
                stockCount: 50000,
                isBasic: true,
                componentPrices: [{ startNumber: 1, productPrice: 0.012 }],
              },
            ],
          },
        });
      },
    });
    const proxyParts = await lcscProxy.lookupPart({ mpn: "CL10B104KB8NNNC" });
    assert.equal(fallbackMethod, "GET");
    assert.equal(proxyParts.length, 1);
    assert.equal(proxyParts[0]!.offers[0]!.jlcpcbPartClass, "basic");
  });

  it("validates credentials and normalizes DigiKey v4 and Mouser v2 responses", async () => {
    const unconfiguredDk = createDigiKeyProvider();
    await assert.rejects(() => Promise.resolve(unconfiguredDk.lookupPart({ mpn: "RC0603FR-0710KL" })), /accessToken/);

    let dkHeaders: Record<string, string> = {};
    const dk = createDigiKeyProvider({
      accessToken: "dk-token-123",
      clientId: "dk-client-456",
      fetcher: async (_input, init) => {
        dkHeaders = (init?.headers ?? {}) as Record<string, string>;
        return jsonResponse({
          Products: [
            {
              ManufacturerProductNumber: "RC0603FR-0710KL",
              Manufacturer: { Name: "YAGEO" },
              Description: { ProductDescription: "RES 10K OHM 1% 1/10W 0603" },
              ProductUrl: "https://www.digikey.com/en/products/detail/yageo/RC0603FR-0710KL/726706",
              QuantityAvailable: 480000,
              ProductStatus: { Status: "Active" },
              Classifications: { RohsStatus: "ROHS3 Compliant" },
              Parameters: [{ ParameterText: "Package / Case", ValueText: "0603" }],
              ProductVariations: [
                {
                  DigiKeyProductNumber: "311-10.0KHRCT-ND",
                  MinimumOrderQuantity: 1,
                  QuantityAvailableforPackageType: 480000,
                  StandardPricing: [
                    { BreakQuantity: 1, UnitPrice: 0.1 },
                    { BreakQuantity: 100, UnitPrice: 0.015 },
                  ],
                },
              ],
            },
          ],
        });
      },
    });

    const dkParts = await dk.lookupPart({ mpn: "RC0603FR-0710KL" });
    assert.equal(dkHeaders["Authorization"], "Bearer dk-token-123");
    assert.equal(dkHeaders["X-DIGIKEY-Client-Id"], "dk-client-456");
    assert.equal(dkParts.length, 1);
    assert.equal(dkParts[0]!.packageName, "0603");
    assert.equal(dkParts[0]!.offers[0]!.distributor, "digikey");
    assert.equal(dkParts[0]!.offers[0]!.sku, "311-10.0KHRCT-ND");
    assert.equal(dkParts[0]!.offers[0]!.priceBreaks[1]!.unitPriceUsd, 0.015);

    const unconfiguredMouser = createMouserProvider();
    await assert.rejects(() => Promise.resolve(unconfiguredMouser.lookupPart({ mpn: "RC0603FR-0710KL" })), /apiKey/);

    let mouserUrl = "";
    const mouser = createMouserProvider({
      apiKey: "mouser-key-789",
      fetcher: async (input) => {
        mouserUrl = String(input);
        return jsonResponse({
          SearchResults: {
            Parts: [
              {
                ManufacturerPartNumber: "RC0603FR-0710KL",
                Manufacturer: "YAGEO",
                Description: "Thick Film Resistors - SMD 10K OHM 1% 0603",
                MouserPartNumber: "603-RC0603FR-0710KL",
                Availability: "35,000 In Stock",
                Min: "1",
                ROHSStatus: "RoHS Compliant",
                LifecycleStatus: "Active",
                ProductDetailUrl: "https://www.mouser.com/ProductDetail/603-RC0603FR-0710KL",
                PriceBreaks: [
                  { Quantity: 1, Price: "$0.10", Currency: "USD" },
                  { Quantity: 100, Price: "$0.018", Currency: "USD" },
                ],
                ProductAttributes: [{ AttributeName: "Package / Case", AttributeValue: "0603" }],
              },
            ],
          },
        });
      },
    });

    const mouserParts = await mouser.lookupPart({ mpn: "RC0603FR-0710KL" });
    assert.match(mouserUrl, /apiKey=mouser-key-789/);
    assert.equal(mouserParts.length, 1);
    assert.equal(mouserParts[0]!.packageName, "0603");
    assert.equal(mouserParts[0]!.offers[0]!.distributor, "mouser");
    assert.equal(mouserParts[0]!.offers[0]!.stock, 35000);
    assert.equal(mouserParts[0]!.offers[0]!.priceBreaks[0]!.unitPriceUsd, 0.1);
  });

  it("merges parallel providers and gracefully falls back on HTTP 500 errors", async () => {
    const lcsc = createLcscProvider({
      fetcher: async () =>
        jsonResponse({
          result: {
            productList: [
              {
                productCode: "C25804",
                productModel: "RC0603FR-0710KL",
                brandNameEn: "YAGEO",
                encapStandard: "0603",
                productIntroEn: "RES 10K 0603",
                stockNumber: 250000,
                componentLibraryType: "base",
                productPriceList: [{ ladder: 1, usdPrice: 0.008 }],
              },
            ],
          },
        }),
    });

    const dk = createDigiKeyProvider({
      accessToken: "tok",
      fetcher: async () =>
        jsonResponse({
          Products: [
            {
              ManufacturerProductNumber: "rc0603fr-0710kl",
              Manufacturer: { Name: "YAGEO" },
              Description: { ProductDescription: "RES 10K 0603" },
              QuantityAvailable: 40000,
              ProductVariations: [
                {
                  DigiKeyProductNumber: "311-10.0KHRCT-ND",
                  MinimumOrderQuantity: 1,
                  QuantityAvailableforPackageType: 40000,
                  StandardPricing: [{ BreakQuantity: 1, UnitPrice: 0.1 }],
                },
              ],
            },
          ],
        }),
    });

    const failingMouser: DistributorProvider = createMouserProvider({
      apiKey: "bad",
      fetcher: async () => jsonResponse({ error: "internal error" }, 500, "Internal Server Error"),
    });

    const composite = createCompositeDistributorProvider([lcsc, dk, failingMouser]);
    const merged = await composite.lookupPart({ mpn: "RC0603FR-0710KL" });
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.offers.length, 2);
    const distNames = new Set(merged[0]!.offers.map((o) => o.distributor));
    assert.ok(distNames.has("lcsc"));
    assert.ok(distNames.has("digikey"));

    // All live providers fail with HTTP 500 -> falls back to OfflineCatalogProvider
    const failingLcsc = createLcscProvider({
      fetcher: async () => jsonResponse({}, 500, "Internal Server Error"),
    });
    const fallbackComposite = createCompositeDistributorProvider([failingLcsc, failingMouser]);
    const offlineFallback = await fallbackComposite.lookupPart({ mpn: "RC0603FR-0710KL" });
    assert.equal(offlineFallback.length, 1);
    assert.equal(offlineFallback[0]!.mpn, "RC0603FR-0710KL");

    // Disabled fallback -> returns empty array when all providers fail
    const noFallbackComposite = createCompositeDistributorProvider([failingLcsc, failingMouser], {
      fallbackToOffline: false,
    });
    const noFallback = await noFallbackComposite.lookupPart({ mpn: "RC0603FR-0710KL" });
    assert.equal(noFallback.length, 0);

    // Works with searchParts against live/composite provider
    const searchRes = await searchParts({ mpn: "RC0603FR-0710KL", jlcpcbBasicOnly: true }, composite);
    assert.equal(searchRes.length, 1);
    assert.equal(searchRes[0]!.bestOffer?.distributor, "lcsc");
  });

  it("estimates fab quotes for 2-layer vs 4-layer boards, SMT assembly, and live endpoint", async () => {
    const bare2L = await estimateFabQuote(SAMPLE_2LAYER_PCB, { quantity: 5 });
    assert.equal(bare2L.boardWidthMm, 80);
    assert.equal(bare2L.boardHeightMm, 50);
    assert.equal(bare2L.areaCm2, 40);
    assert.equal(bare2L.layerCount, 2);
    assert.equal(bare2L.quantity, 5);
    assert.equal(bare2L.quotes.length, 3);
    assert.ok(bare2L.cheapestVendor !== null);
    assert.ok(bare2L.fastestVendor !== null);

    const bare4L = await estimateFabQuote(SAMPLE_4LAYER_PCB, { quantity: 5 });
    assert.equal(bare4L.layerCount, 4);
    for (const vendor of ["jlcpcb", "pcbway", "oshpark"] as const) {
      const q2 = bare2L.quotes.find((q) => q.vendor === vendor)!;
      const q4 = bare4L.quotes.find((q) => q.vendor === vendor)!;
      assert.ok(q4.pcbCostUsd > q2.pcbCostUsd, `${vendor} 4-layer PCB should cost more than 2-layer`);
      assert.equal(q2.source, "heuristic");
    }

    // SMT assembly on 2-layer board with 2 basic (R1, C1) and 2 extended (U1, J1) parts
    const smtQuote = await estimateFabQuote(SAMPLE_2LAYER_PCB, {
      quantity: 5,
      assembleSmt: true,
    });
    const jlcSmt = smtQuote.quotes.find((q) => q.vendor === "jlcpcb")!;
    assert.equal(jlcSmt.available, true);
    assert.ok(jlcSmt.assemblySetupFeeUsd > 0);
    assert.ok(jlcSmt.componentBomCostUsd > 0);
    assert.equal(jlcSmt.extendedFeederFeeUsd, 6);
    assert.ok(jlcSmt.totalCostUsd > bare2L.quotes.find((q) => q.vendor === "jlcpcb")!.totalCostUsd);

    const oshSmt = smtQuote.quotes.find((q) => q.vendor === "oshpark")!;
    assert.equal(oshSmt.available, false);
    assert.ok((oshSmt.reason ?? "").length > 0);
    assert.notEqual(smtQuote.cheapestVendor, "oshpark");
    assert.notEqual(smtQuote.fastestVendor, "oshpark");

    // Footprint bounding box fallback when Edge.Cuts is absent
    const noEdgeBoard: KiCadBoard = {
      kind: "kicad_pcb",
      version: "20240108",
      generator: "test",
      layers: [
        { id: 0, name: "F.Cu", type: "signal" },
        { id: 31, name: "B.Cu", type: "signal" },
      ],
      stackup: [],
      nets: [],
      footprints: [
        {
          libId: "Resistor_SMD:R_0603_1608Metric",
          refDes: "R1",
          value: "10k",
          layer: "F.Cu",
          at: [10, 10],
          rotation: 0,
          pads: [],
        },
        {
          libId: "Capacitor_SMD:C_0603_1608Metric",
          refDes: "C1",
          value: "100nF",
          layer: "F.Cu",
          at: [50, 40],
          rotation: 0,
          pads: [],
        },
      ],
      segments: [],
      arcs: [],
      vias: [],
      zones: [],
      outline: [],
      diagnostics: [],
    };
    const fpFallback = await estimateFabQuote(noEdgeBoard, { quantity: 5 });
    assert.equal(fpFallback.boardWidthMm, 40);
    assert.equal(fpFallback.boardHeightMm, 30);

    // Mocked live fab quote endpoint
    let postedBody: Record<string, unknown> | undefined;
    const liveComparison = await estimateFabQuote(SAMPLE_2LAYER_PCB, {
      quantity: 10,
      surfaceFinish: "ENIG",
      assembleSmt: true,
      liveEndpointUrl: "https://fab.example.test/quote",
      fetcher: async (_input, init) => {
        postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          quotes: [
            {
              vendor: "jlcpcb",
              available: true,
              pcbCostUsd: 19.5,
              assemblySetupFeeUsd: 8.0,
              componentBomCostUsd: 29.0,
              extendedFeederFeeUsd: 6.0,
              shippingEstimateUsd: 14.5,
              leadTimeDays: 6,
            },
            {
              vendor: "pcbway",
              available: true,
              pcbCostUsd: 35.0,
              assemblySetupFeeUsd: 25.0,
              componentBomCostUsd: 31.0,
              extendedFeederFeeUsd: 0,
              shippingEstimateUsd: 18.0,
              leadTimeDays: 4,
            },
          ],
        });
      },
    });
    assert.equal(postedBody?.["boardWidthMm"], 80);
    assert.equal(postedBody?.["layerCount"], 2);
    assert.equal(postedBody?.["surfaceFinish"], "ENIG");
    const liveJlc = liveComparison.quotes.find((q) => q.vendor === "jlcpcb")!;
    assert.equal(liveJlc.source, "live_api");
    assert.equal(liveJlc.totalCostUsd, 77);
    assert.equal(liveComparison.cheapestVendor, "jlcpcb");
    assert.equal(liveComparison.fastestVendor, "pcbway");
  });
});
