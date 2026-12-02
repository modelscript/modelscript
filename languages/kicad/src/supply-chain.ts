// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Supply-Chain BOM Pricing, Stock & Distributor Sync Engine.
 *
 * Enriches parsed KiCad boards (`.kicad_pcb`) or `KiCadBoard` ASTs with live or
 * offline distributor pricing, quantity price-break scaling, JLCPCB Basic vs.
 * Extended feeder fee analysis, supply-chain risk diagnostics, and JLCPCB /
 * DigiKey BOM CSV exports.
 */

import { parseKiCadBoard, parseKiCadSExpr } from "./parser/kicad-parser.js";
import type { KiCadBoard, KiCadFootprint } from "./types.js";

export type DistributorName = "lcsc" | "digikey" | "mouser" | "jlcpcb" | "offline";

export type PartLifecycleStatus = "active" | "nrnd" | "obsolete" | "unknown";

export interface PriceBreak {
  minQty: number;
  unitPriceUsd: number;
}

export interface DistributorOffer {
  distributor: DistributorName;
  sku: string;
  stock: number;
  moq: number;
  jlcpcbPartClass?: "basic" | "extended";
  priceBreaks: PriceBreak[];
  rohs: boolean;
  productUrl?: string;
}

export interface DistributorPartRecord {
  mpn: string;
  manufacturer: string;
  value?: string;
  packageName?: string;
  description: string;
  lifecycle: PartLifecycleStatus;
  alternates?: string[];
  offers: DistributorOffer[];
}

export interface DistributorProvider {
  readonly name: string;
  lookupPart(query: {
    mpn?: string;
    value?: string;
    footprint?: string;
  }): Promise<DistributorPartRecord[]> | DistributorPartRecord[];
}

export type SupplyChainRiskCode =
  | "unmatched_part"
  | "out_of_stock"
  | "insufficient_stock"
  | "obsolete_part"
  | "nrnd_part"
  | "single_source"
  | "extended_reel_fee"
  | "non_rohs";

export interface SupplyChainRiskFlag {
  code: SupplyChainRiskCode;
  severity: "error" | "warning" | "info";
  refDesList: string[];
  mpn?: string;
  message: string;
  suggestedAlternates?: string[];
}

export interface SupplyChainBomLine {
  lineNumber: number;
  refDesList: string[];
  quantityPerBoard: number;
  totalRequiredQty: number;
  value: string;
  footprint: string;
  mpn: string;
  matchedRecord?: DistributorPartRecord;
  selectedOffer?: DistributorOffer;
  unitPriceUsd: number;
  lineCostPerBoardUsd: number;
  totalLineCostUsd: number;
  extendedFeeUsd: number;
  status: "ok" | "risk" | "unmatched";
}

export interface SupplyChainBomReport {
  boardQuantity: number;
  currency: "USD";
  uniqueLines: number;
  totalPartsPerBoard: number;
  totalPartsBuild: number;
  matchedLines: number;
  unmatchedLines: number;
  bomCostPerBoardUsd: number;
  extendedFeederFeesUsd: number;
  totalBuildCostUsd: number;
  jlcpcbBasicCount: number;
  jlcpcbExtendedCount: number;
  lines: SupplyChainBomLine[];
  risks: SupplyChainRiskFlag[];
  jlcpcbBomCsv: string;
  digikeyBomCsv: string;
}

export interface SupplyChainOptions {
  quantity?: number;
  preferredDistributors?: DistributorName[];
  includeExtendedFeederFees?: boolean;
  extendedFeederFeeUsd?: number;
  providers?: DistributorProvider[];
}

export interface HttpDistributorProviderConfig {
  name: DistributorName;
  endpointUrl: string;
  apiKey?: string;
  fetcher?: typeof fetch;
}

const DEFAULT_EXTENDED_FEEDER_FEE_USD = 3.0;

/**
 * Curated offline distributor catalog of common passives, discretes, regulators,
 * MCUs, connectors, crystals, and lifecycle-risk test fixtures.
 */
export const BUILTIN_DISTRIBUTOR_CATALOG: ReadonlyArray<DistributorPartRecord> = [
  // ── Passives: Resistors ──
  {
    mpn: "RC0603FR-0710KL",
    manufacturer: "YAGEO",
    value: "10k",
    packageName: "0603",
    description: "RES 10K OHM 1% 1/10W 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C25804",
        stock: 2500000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.008 },
          { minQty: 10, unitPriceUsd: 0.0045 },
          { minQty: 100, unitPriceUsd: 0.0022 },
          { minQty: 1000, unitPriceUsd: 0.0012 },
        ],
        productUrl: "https://www.lcsc.com/product-detail/C25804.html",
      },
      {
        distributor: "digikey",
        sku: "311-10.0KHRCT-ND",
        stock: 480000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.036 },
          { minQty: 100, unitPriceUsd: 0.015 },
          { minQty: 1000, unitPriceUsd: 0.0052 },
        ],
      },
    ],
  },
  {
    mpn: "RC0402FR-0710KL",
    manufacturer: "YAGEO",
    value: "10k",
    packageName: "0402",
    description: "RES 10K OHM 1% 1/16W 0402",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C25744",
        stock: 3100000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.007 },
          { minQty: 10, unitPriceUsd: 0.004 },
          { minQty: 100, unitPriceUsd: 0.0019 },
          { minQty: 1000, unitPriceUsd: 0.001 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-10.0KJRCT-ND",
        stock: 610000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.034 },
          { minQty: 100, unitPriceUsd: 0.014 },
          { minQty: 1000, unitPriceUsd: 0.0048 },
        ],
      },
    ],
  },
  {
    mpn: "RC0805FR-0710KL",
    manufacturer: "YAGEO",
    value: "10k",
    packageName: "0805",
    description: "RES 10K OHM 1% 1/8W 0805",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C17414",
        stock: 1450000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.01 },
          { minQty: 10, unitPriceUsd: 0.006 },
          { minQty: 100, unitPriceUsd: 0.0031 },
          { minQty: 1000, unitPriceUsd: 0.0017 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-10.0KCRCT-ND",
        stock: 340000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.042 },
          { minQty: 100, unitPriceUsd: 0.018 },
          { minQty: 1000, unitPriceUsd: 0.0065 },
        ],
      },
    ],
  },
  {
    mpn: "RC0603FR-074K7L",
    manufacturer: "YAGEO",
    value: "4.7k",
    packageName: "0603",
    description: "RES 4.7K OHM 1% 1/10W 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C23162",
        stock: 1900000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.008 },
          { minQty: 10, unitPriceUsd: 0.0046 },
          { minQty: 100, unitPriceUsd: 0.0023 },
          { minQty: 1000, unitPriceUsd: 0.0012 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-4.70KHRCT-ND",
        stock: 290000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.036 },
          { minQty: 100, unitPriceUsd: 0.015 },
          { minQty: 1000, unitPriceUsd: 0.0052 },
        ],
      },
    ],
  },
  {
    mpn: "RC0603FR-071KL",
    manufacturer: "YAGEO",
    value: "1k",
    packageName: "0603",
    description: "RES 1K OHM 1% 1/10W 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C21190",
        stock: 2200000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.008 },
          { minQty: 10, unitPriceUsd: 0.0045 },
          { minQty: 100, unitPriceUsd: 0.0022 },
          { minQty: 1000, unitPriceUsd: 0.0011 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-1.00KHRCT-ND",
        stock: 520000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.036 },
          { minQty: 100, unitPriceUsd: 0.015 },
          { minQty: 1000, unitPriceUsd: 0.0052 },
        ],
      },
    ],
  },
  {
    mpn: "RC0603FR-07330RL",
    manufacturer: "YAGEO",
    value: "330",
    packageName: "0603",
    description: "RES 330 OHM 1% 1/10W 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C23138",
        stock: 920000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.008 },
          { minQty: 10, unitPriceUsd: 0.0046 },
          { minQty: 100, unitPriceUsd: 0.0023 },
          { minQty: 1000, unitPriceUsd: 0.0013 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-330HRCT-ND",
        stock: 245000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.036 },
          { minQty: 100, unitPriceUsd: 0.015 },
          { minQty: 1000, unitPriceUsd: 0.0052 },
        ],
      },
    ],
  },
  {
    mpn: "RC0603FR-07100RL",
    manufacturer: "YAGEO",
    value: "100",
    packageName: "0603",
    description: "RES 100 OHM 1% 1/10W 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C22775",
        stock: 1350000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.008 },
          { minQty: 10, unitPriceUsd: 0.0045 },
          { minQty: 100, unitPriceUsd: 0.0022 },
          { minQty: 1000, unitPriceUsd: 0.0012 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-100HRCT-ND",
        stock: 410000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.036 },
          { minQty: 100, unitPriceUsd: 0.015 },
          { minQty: 1000, unitPriceUsd: 0.0052 },
        ],
      },
    ],
  },
  {
    mpn: "RC0603FR-075K1L",
    manufacturer: "YAGEO",
    value: "5.1k",
    packageName: "0603",
    description: "RES 5.1K OHM 1% 1/10W 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C23186",
        stock: 1650000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.008 },
          { minQty: 10, unitPriceUsd: 0.0045 },
          { minQty: 100, unitPriceUsd: 0.0022 },
          { minQty: 1000, unitPriceUsd: 0.0012 },
        ],
      },
      {
        distributor: "digikey",
        sku: "311-5.10KHRCT-ND",
        stock: 310000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.036 },
          { minQty: 100, unitPriceUsd: 0.015 },
          { minQty: 1000, unitPriceUsd: 0.0052 },
        ],
      },
    ],
  },

  // ── Passives: MLCC Capacitors ──
  {
    mpn: "CL10B104KB8NNNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "100nF",
    packageName: "0603",
    description: "CAP CER 0.1UF 50V X7R 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C14663",
        stock: 4200000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.012 },
          { minQty: 10, unitPriceUsd: 0.0075 },
          { minQty: 100, unitPriceUsd: 0.0041 },
          { minQty: 1000, unitPriceUsd: 0.0024 },
        ],
        productUrl: "https://www.lcsc.com/product-detail/C14663.html",
      },
      {
        distributor: "digikey",
        sku: "1276-1000-1-ND",
        stock: 950000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.045 },
          { minQty: 100, unitPriceUsd: 0.018 },
          { minQty: 1000, unitPriceUsd: 0.0078 },
        ],
      },
      {
        distributor: "mouser",
        sku: "187-CL10B104KB8NNNC",
        stock: 610000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.048 },
          { minQty: 100, unitPriceUsd: 0.019 },
          { minQty: 1000, unitPriceUsd: 0.0082 },
        ],
      },
    ],
  },
  {
    mpn: "CL05B104KO5NNNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "100nF",
    packageName: "0402",
    description: "CAP CER 0.1UF 16V X7R 0402",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C1525",
        stock: 5800000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.009 },
          { minQty: 10, unitPriceUsd: 0.0055 },
          { minQty: 100, unitPriceUsd: 0.0029 },
          { minQty: 1000, unitPriceUsd: 0.0018 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1001-1-ND",
        stock: 720000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.04 },
          { minQty: 100, unitPriceUsd: 0.016 },
          { minQty: 1000, unitPriceUsd: 0.0068 },
        ],
      },
    ],
  },
  {
    mpn: "CL21A106KAYNNNE",
    manufacturer: "Samsung Electro-Mechanics",
    value: "10uF",
    packageName: "0805",
    description: "CAP CER 10UF 25V X5R 0805",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C15850",
        stock: 1950000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.035 },
          { minQty: 10, unitPriceUsd: 0.025 },
          { minQty: 100, unitPriceUsd: 0.017 },
          { minQty: 1000, unitPriceUsd: 0.011 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1096-1-ND",
        stock: 310000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.18 },
          { minQty: 10, unitPriceUsd: 0.11 },
          { minQty: 100, unitPriceUsd: 0.052 },
          { minQty: 1000, unitPriceUsd: 0.024 },
        ],
      },
    ],
  },
  {
    mpn: "CL10A105KB8NNNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "1uF",
    packageName: "0603",
    description: "CAP CER 1UF 50V X5R 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C15849",
        stock: 2800000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.018 },
          { minQty: 10, unitPriceUsd: 0.012 },
          { minQty: 100, unitPriceUsd: 0.0075 },
          { minQty: 1000, unitPriceUsd: 0.0046 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1003-1-ND",
        stock: 460000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.12 },
          { minQty: 10, unitPriceUsd: 0.065 },
          { minQty: 100, unitPriceUsd: 0.028 },
          { minQty: 1000, unitPriceUsd: 0.012 },
        ],
      },
    ],
  },
  {
    mpn: "CL05A105KA5NQNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "1uF",
    packageName: "0402",
    description: "CAP CER 1UF 25V X5R 0402",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C52923",
        stock: 2100000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.016 },
          { minQty: 10, unitPriceUsd: 0.01 },
          { minQty: 100, unitPriceUsd: 0.0062 },
          { minQty: 1000, unitPriceUsd: 0.0038 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-2886-1-ND",
        stock: 380000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.11 },
          { minQty: 10, unitPriceUsd: 0.058 },
          { minQty: 100, unitPriceUsd: 0.025 },
          { minQty: 1000, unitPriceUsd: 0.011 },
        ],
      },
    ],
  },
  {
    mpn: "CL10C220JB8NNNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "22pF",
    packageName: "0603",
    description: "CAP CER 22PF 50V C0G/NP0 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C1653",
        stock: 1600000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.01 },
          { minQty: 10, unitPriceUsd: 0.006 },
          { minQty: 100, unitPriceUsd: 0.0034 },
          { minQty: 1000, unitPriceUsd: 0.0019 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1008-1-ND",
        stock: 290000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.1 },
          { minQty: 10, unitPriceUsd: 0.04 },
          { minQty: 100, unitPriceUsd: 0.016 },
          { minQty: 1000, unitPriceUsd: 0.0065 },
        ],
      },
    ],
  },

  // ── Semiconductors & LEDs ──
  {
    mpn: "1N4148W-7-F",
    manufacturer: "Diodes Incorporated",
    value: "1N4148W",
    packageName: "SOD-123",
    description: "DIODE GEN PURP 100V 300MA SOD123",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C81598",
        stock: 1100000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.024 },
          { minQty: 10, unitPriceUsd: 0.016 },
          { minQty: 100, unitPriceUsd: 0.01 },
          { minQty: 1000, unitPriceUsd: 0.0068 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1N4148W-FDICT-ND",
        stock: 195000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.22 },
          { minQty: 10, unitPriceUsd: 0.13 },
          { minQty: 100, unitPriceUsd: 0.068 },
          { minQty: 1000, unitPriceUsd: 0.032 },
        ],
      },
    ],
  },
  {
    mpn: "BAT54S-7-F",
    manufacturer: "Diodes Incorporated",
    value: "BAT54S",
    packageName: "SOT-23",
    description: "DIODE ARRAY SCHOTTKY 30V SOT23-3",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C37704",
        stock: 850000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.035 },
          { minQty: 10, unitPriceUsd: 0.025 },
          { minQty: 100, unitPriceUsd: 0.016 },
          { minQty: 1000, unitPriceUsd: 0.011 },
        ],
      },
      {
        distributor: "digikey",
        sku: "BAT54S-FDICT-ND",
        stock: 140000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.29 },
          { minQty: 10, unitPriceUsd: 0.18 },
          { minQty: 100, unitPriceUsd: 0.095 },
          { minQty: 1000, unitPriceUsd: 0.045 },
        ],
      },
    ],
  },
  {
    mpn: "2N7002-7-F",
    manufacturer: "Diodes Incorporated",
    value: "2N7002",
    packageName: "SOT-23",
    description: "MOSFET N-CH 60V 300MA SOT23-3",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C8545",
        stock: 1320000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.028 },
          { minQty: 10, unitPriceUsd: 0.019 },
          { minQty: 100, unitPriceUsd: 0.012 },
          { minQty: 1000, unitPriceUsd: 0.008 },
        ],
      },
      {
        distributor: "digikey",
        sku: "2N7002-FDICT-ND",
        stock: 210000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.26 },
          { minQty: 10, unitPriceUsd: 0.16 },
          { minQty: 100, unitPriceUsd: 0.082 },
          { minQty: 1000, unitPriceUsd: 0.039 },
        ],
      },
    ],
  },
  {
    mpn: "19-217/GHC-YR1S2/3T",
    manufacturer: "Everlight Electronics",
    value: "GREEN",
    packageName: "0603",
    description: "LED GREEN CLEAR 0603 SMD",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C72043",
        stock: 760000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.022 },
          { minQty: 10, unitPriceUsd: 0.015 },
          { minQty: 100, unitPriceUsd: 0.01 },
          { minQty: 1000, unitPriceUsd: 0.0065 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1080-1143-1-ND",
        stock: 85000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.19 },
          { minQty: 10, unitPriceUsd: 0.13 },
          { minQty: 100, unitPriceUsd: 0.072 },
          { minQty: 1000, unitPriceUsd: 0.044 },
        ],
      },
    ],
  },
  {
    mpn: "19-217/R6C-AL1M2VY/3T",
    manufacturer: "Everlight Electronics",
    value: "RED",
    packageName: "0603",
    description: "LED RED CLEAR 0603 SMD",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C2286",
        stock: 940000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.019 },
          { minQty: 10, unitPriceUsd: 0.013 },
          { minQty: 100, unitPriceUsd: 0.0085 },
          { minQty: 1000, unitPriceUsd: 0.0055 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1080-1145-1-ND",
        stock: 92000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.18 },
          { minQty: 10, unitPriceUsd: 0.12 },
          { minQty: 100, unitPriceUsd: 0.068 },
          { minQty: 1000, unitPriceUsd: 0.041 },
        ],
      },
    ],
  },

  // ── Power & Regulators ──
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
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.48 },
          { minQty: 10, unitPriceUsd: 0.36 },
          { minQty: 100, unitPriceUsd: 0.24 },
          { minQty: 1000, unitPriceUsd: 0.15 },
        ],
      },
    ],
  },
  {
    mpn: "AP2112K-3.3TRG1",
    manufacturer: "Diodes Incorporated",
    value: "AP2112K-3.3",
    packageName: "SOT-23-5",
    description: "IC REG LINEAR 3.3V 600MA SOT23-5",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C51118",
        stock: 410000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.085 },
          { minQty: 10, unitPriceUsd: 0.062 },
          { minQty: 100, unitPriceUsd: 0.044 },
          { minQty: 1000, unitPriceUsd: 0.031 },
        ],
      },
      {
        distributor: "digikey",
        sku: "AP2112K-3.3TRG1DICT-ND",
        stock: 98000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.42 },
          { minQty: 10, unitPriceUsd: 0.29 },
          { minQty: 100, unitPriceUsd: 0.18 },
          { minQty: 1000, unitPriceUsd: 0.105 },
        ],
      },
    ],
  },
  {
    mpn: "TPS62130RGTR",
    manufacturer: "Texas Instruments",
    value: "TPS62130",
    packageName: "QFN-16",
    description: "IC REG BUCK ADJ 3A SYNC 16QFN",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C32165",
        stock: 18500,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 1.92 },
          { minQty: 10, unitPriceUsd: 1.54 },
          { minQty: 100, unitPriceUsd: 1.18 },
          { minQty: 1000, unitPriceUsd: 0.89 },
        ],
      },
      {
        distributor: "digikey",
        sku: "296-29700-1-ND",
        stock: 24000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 3.15 },
          { minQty: 10, unitPriceUsd: 2.55 },
          { minQty: 100, unitPriceUsd: 1.88 },
          { minQty: 1000, unitPriceUsd: 1.29 },
        ],
      },
      {
        distributor: "mouser",
        sku: "595-TPS62130RGTR",
        stock: 19200,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 3.18 },
          { minQty: 10, unitPriceUsd: 2.58 },
          { minQty: 100, unitPriceUsd: 1.9 },
          { minQty: 1000, unitPriceUsd: 1.31 },
        ],
      },
    ],
  },
  {
    mpn: "LM358DR",
    manufacturer: "Texas Instruments",
    value: "LM358DR",
    packageName: "SOIC-8",
    description: "IC OPAMP GP 2 CIRCUIT 8SOIC",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C7950",
        stock: 540000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.072 },
          { minQty: 10, unitPriceUsd: 0.055 },
          { minQty: 100, unitPriceUsd: 0.041 },
          { minQty: 1000, unitPriceUsd: 0.029 },
        ],
      },
      {
        distributor: "digikey",
        sku: "296-1014-1-ND",
        stock: 165000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.44 },
          { minQty: 10, unitPriceUsd: 0.31 },
          { minQty: 100, unitPriceUsd: 0.19 },
          { minQty: 1000, unitPriceUsd: 0.11 },
        ],
      },
    ],
  },

  // ── MCUs & Transceivers ──
  {
    mpn: "STM32G431CBU6",
    manufacturer: "STMicroelectronics",
    value: "STM32G431CBU6",
    packageName: "UFQFPN-48",
    description: "IC MCU 32BIT 128KB FLASH 48UFQFPN",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C432211",
        stock: 14200,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 2.65 },
          { minQty: 10, unitPriceUsd: 2.18 },
          { minQty: 100, unitPriceUsd: 1.72 },
          { minQty: 1000, unitPriceUsd: 1.38 },
        ],
      },
      {
        distributor: "digikey",
        sku: "497-19532-ND",
        stock: 18900,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 4.12 },
          { minQty: 10, unitPriceUsd: 3.45 },
          { minQty: 100, unitPriceUsd: 2.68 },
          { minQty: 1000, unitPriceUsd: 1.98 },
        ],
      },
      {
        distributor: "mouser",
        sku: "511-STM32G431CBU6",
        stock: 12400,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 4.18 },
          { minQty: 10, unitPriceUsd: 3.5 },
          { minQty: 100, unitPriceUsd: 2.72 },
          { minQty: 1000, unitPriceUsd: 2.02 },
        ],
      },
    ],
  },
  {
    mpn: "ESP32-S3-WROOM-1-N8",
    manufacturer: "Espressif Systems",
    value: "ESP32-S3-WROOM-1-N8",
    packageName: "ESP32-S3-WROOM-1",
    description: "RF TXRX MODULE WIFI/BLE 8MB FLASH",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C2913201",
        stock: 22500,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 2.95 },
          { minQty: 10, unitPriceUsd: 2.55 },
          { minQty: 100, unitPriceUsd: 2.15 },
          { minQty: 1000, unitPriceUsd: 1.82 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1965-ESP32-S3-WROOM-1-N8CT-ND",
        stock: 11200,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 3.9 },
          { minQty: 10, unitPriceUsd: 3.4 },
          { minQty: 100, unitPriceUsd: 2.85 },
          { minQty: 1000, unitPriceUsd: 2.35 },
        ],
      },
    ],
  },
  {
    mpn: "NE555DR",
    manufacturer: "Texas Instruments",
    value: "NE555DR",
    packageName: "SOIC-8",
    description: "IC OSC SINGLE TIMER 100KHZ 8SOIC",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C46749",
        stock: 720000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.062 },
          { minQty: 10, unitPriceUsd: 0.045 },
          { minQty: 100, unitPriceUsd: 0.032 },
          { minQty: 1000, unitPriceUsd: 0.022 },
        ],
      },
      {
        distributor: "digikey",
        sku: "296-6501-1-ND",
        stock: 190000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.42 },
          { minQty: 10, unitPriceUsd: 0.28 },
          { minQty: 100, unitPriceUsd: 0.16 },
          { minQty: 1000, unitPriceUsd: 0.095 },
        ],
      },
    ],
  },
  {
    mpn: "TCAN1042DR",
    manufacturer: "Texas Instruments",
    value: "TCAN1042DR",
    packageName: "SOIC-8",
    description: "IC TRANSCEIVER HALF 1/1 8SOIC",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C112141",
        stock: 31500,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.88 },
          { minQty: 10, unitPriceUsd: 0.69 },
          { minQty: 100, unitPriceUsd: 0.52 },
          { minQty: 1000, unitPriceUsd: 0.39 },
        ],
      },
      {
        distributor: "digikey",
        sku: "296-44572-1-ND",
        stock: 46000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 1.35 },
          { minQty: 10, unitPriceUsd: 1.05 },
          { minQty: 100, unitPriceUsd: 0.78 },
          { minQty: 1000, unitPriceUsd: 0.54 },
        ],
      },
    ],
  },

  // ── Connectors & Crystals ──
  {
    mpn: "TYPE-C-31-M-12",
    manufacturer: "Korean Hroparts Elec",
    value: "TYPE-C-31-M-12",
    packageName: "USB-C-SMD",
    description: "CONN RCPT USB2.0 TYPE-C 16P SMD",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C165948",
        stock: 185000,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.24 },
          { minQty: 10, unitPriceUsd: 0.18 },
          { minQty: 100, unitPriceUsd: 0.13 },
          { minQty: 1000, unitPriceUsd: 0.095 },
        ],
      },
      {
        distributor: "digikey",
        sku: "HRO-TYPE-C-31-M-12-ND",
        stock: 12000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.55 },
          { minQty: 10, unitPriceUsd: 0.42 },
          { minQty: 100, unitPriceUsd: 0.3 },
          { minQty: 1000, unitPriceUsd: 0.21 },
        ],
      },
    ],
  },
  {
    mpn: "61300211121",
    manufacturer: "Wurth Elektronik",
    value: "PinHeader_1x02",
    packageName: "PinHeader_1x02",
    description: "CONN HEADER VERT 2POS 2.54MM",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C124375",
        stock: 94000,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.085 },
          { minQty: 10, unitPriceUsd: 0.062 },
          { minQty: 100, unitPriceUsd: 0.044 },
          { minQty: 1000, unitPriceUsd: 0.031 },
        ],
      },
      {
        distributor: "digikey",
        sku: "732-5315-ND",
        stock: 54000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.24 },
          { minQty: 10, unitPriceUsd: 0.17 },
          { minQty: 100, unitPriceUsd: 0.11 },
          { minQty: 1000, unitPriceUsd: 0.072 },
        ],
      },
    ],
  },
  {
    mpn: "X32258MSB4SI",
    manufacturer: "Yangxing Tech",
    value: "8MHz",
    packageName: "3225",
    description: "CRYSTAL 8.0000MHZ 20PF SMD 3225",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C12674",
        stock: 310000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.11 },
          { minQty: 10, unitPriceUsd: 0.082 },
          { minQty: 100, unitPriceUsd: 0.058 },
          { minQty: 1000, unitPriceUsd: 0.041 },
        ],
      },
      {
        distributor: "digikey",
        sku: "X32258MSB4SI-ND",
        stock: 28000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.45 },
          { minQty: 10, unitPriceUsd: 0.34 },
          { minQty: 100, unitPriceUsd: 0.22 },
          { minQty: 1000, unitPriceUsd: 0.14 },
        ],
      },
    ],
  },

  // ── Lifecycle Risk Fixtures ──
  {
    mpn: "MAX232DR",
    manufacturer: "Texas Instruments",
    value: "MAX232",
    packageName: "SOIC-16",
    description: "IC TRANSCEIVER FULL 2/2 16SOIC (NRND)",
    lifecycle: "nrnd",
    alternates: ["MAX3232CDR", "ST3232CDR"],
    offers: [
      {
        distributor: "lcsc",
        sku: "C19115",
        stock: 4200,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.49 },
          { minQty: 10, unitPriceUsd: 0.38 },
          { minQty: 100, unitPriceUsd: 0.29 },
          { minQty: 1000, unitPriceUsd: 0.22 },
        ],
      },
      {
        distributor: "digikey",
        sku: "296-1402-1-ND",
        stock: 8500,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.95 },
          { minQty: 10, unitPriceUsd: 0.74 },
          { minQty: 100, unitPriceUsd: 0.52 },
          { minQty: 1000, unitPriceUsd: 0.36 },
        ],
      },
    ],
  },
  {
    mpn: "MC34063ADR-OBS",
    manufacturer: "ON Semiconductor",
    value: "MC34063",
    packageName: "SOIC-8",
    description: "IC REG BUCK/BOOST/INV ADJ 1.5A 8SOIC (Obsolete)",
    lifecycle: "obsolete",
    alternates: ["TPS54302DDCR", "AP63205WU-7"],
    offers: [
      {
        distributor: "lcsc",
        sku: "C12994",
        stock: 12,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.31 },
          { minQty: 10, unitPriceUsd: 0.24 },
          { minQty: 100, unitPriceUsd: 0.18 },
          { minQty: 1000, unitPriceUsd: 0.14 },
        ],
      },
    ],
  },
];

// ── Value & Package Normalization Helpers ──

const VALUE_ALIASES: Record<string, string> = {
  "0.1uf": "100nf",
  "0.1u": "100nf",
  "100n": "100nf",
  "100nf": "100nf",
  "10u": "10uf",
  "10uf": "10uf",
  "1u": "1uf",
  "1uf": "1uf",
  "22p": "22pf",
  "22pf": "22pf",
  "8m": "8mhz",
  "8.0mhz": "8mhz",
  "8mhz": "8mhz",
  "4k7": "4.7k",
  "5k1": "5.1k",
  conn_01x02: "pinheader_1x02",
  conn_01x02_pin: "pinheader_1x02",
  header_1x02: "pinheader_1x02",
  pinheader_1x02: "pinheader_1x02",
  lm358: "lm358dr",
  ne555: "ne555dr",
  tcan1042: "tcan1042dr",
  "1n4148w": "1n4148w",
  bat54s: "bat54s",
  "2n7002": "2n7002",
};

const SMD_PASSIVE_PACKAGES = ["0201", "0402", "0603", "0805", "1206", "1210", "2512"] as const;

const KNOWN_PACKAGES = [
  "SOT-23-5",
  "SOT-223",
  "SOT-23",
  "SOD-123",
  "SOIC-16",
  "SOIC-8",
  "UFQFPN-48",
  "QFN-16",
  "ESP32-S3-WROOM-1",
  "USB-C-SMD",
  "PinHeader_1x02",
  "3225",
  ...SMD_PASSIVE_PACKAGES,
] as const;

function normalizeMpn(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizeMpnCompact(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function normalizeValueToken(raw: string): string {
  let s = raw
    .trim()
    .toLowerCase()
    .replace(/ω|ohms?|ohm/g, "")
    .replace(/µ|μ/g, "u")
    .replace(/\s+/g, "");

  // Handle European R/K/M resistor shorthand like 4k7, 5k1, 330r
  if (/^\d+r$/.test(s)) {
    s = s.slice(0, -1);
  } else if (/^\d+k\d+$/.test(s)) {
    const [whole, frac] = s.split("k");
    s = `${whole}.${frac}k`;
  }

  return VALUE_ALIASES[s] ?? s;
}

function extractPackageFromFootprint(footprint: string): string | undefined {
  if (!footprint) return undefined;
  const upper = footprint.toUpperCase();
  for (const pkg of KNOWN_PACKAGES) {
    const pkgUpper = pkg.toUpperCase();
    if (upper.includes(pkgUpper)) {
      return pkg;
    }
  }
  return undefined;
}

function isSmdPassivePackage(pkg: string | undefined): boolean {
  if (!pkg) return false;
  return (SMD_PASSIVE_PACKAGES as readonly string[]).includes(pkg);
}

/**
 * Offline distributor catalog provider backed by `BUILTIN_DISTRIBUTOR_CATALOG`
 * (or a custom record list), supporting normalized MPN and value+footprint matching.
 */
export class OfflineCatalogProvider implements DistributorProvider {
  public readonly name = "offline";
  private readonly catalog: ReadonlyArray<DistributorPartRecord>;

  public constructor(catalog: ReadonlyArray<DistributorPartRecord> = BUILTIN_DISTRIBUTOR_CATALOG) {
    this.catalog = catalog;
  }

  public lookupPart(query: { mpn?: string; value?: string; footprint?: string }): DistributorPartRecord[] {
    const rawMpn = query.mpn?.trim() ?? "";
    if (rawMpn) {
      const targetUpper = normalizeMpn(rawMpn);
      const exactMatches = this.catalog.filter((rec) => normalizeMpn(rec.mpn) === targetUpper);
      if (exactMatches.length > 0) return exactMatches;

      const targetCompact = normalizeMpnCompact(rawMpn);
      const compactMatches = this.catalog.filter((rec) => normalizeMpnCompact(rec.mpn) === targetCompact);
      return compactMatches;
    }

    const rawValue = query.value?.trim() ?? "";
    const footprint = query.footprint?.trim() ?? "";
    const fpPkg = extractPackageFromFootprint(footprint);

    if (rawValue) {
      // Check if value directly names an MPN
      const valMpnUpper = normalizeMpn(rawValue);
      const mpnViaValue = this.catalog.filter((rec) => normalizeMpn(rec.mpn) === valMpnUpper);
      if (mpnViaValue.length > 0) return mpnViaValue;

      const normVal = normalizeValueToken(rawValue);
      const valueCandidates = this.catalog.filter((rec) => {
        const recVal = rec.value ? normalizeValueToken(rec.value) : "";
        const recMpn = normalizeValueToken(rec.mpn);
        return recVal === normVal || recMpn === normVal;
      });

      if (valueCandidates.length > 0) {
        if (fpPkg) {
          const pkgMatches = valueCandidates.filter((rec) => rec.packageName?.toUpperCase() === fpPkg.toUpperCase());
          if (pkgMatches.length > 0) return pkgMatches;
          // Do not cross-match mismatched SMD passive footprints (e.g. 0402 vs 0603 vs 1206)
          if (isSmdPassivePackage(fpPkg)) {
            return [];
          }
        }
        return [valueCandidates[0]!];
      }
    }

    // Special footprint-only match for explicit connector/module footprints (e.g. TYPE-C-31-M-12)
    if (footprint) {
      const fpUpper = footprint.toUpperCase();
      const fpMatch = this.catalog.find((rec) => {
        if (rec.packageName === "USB-C-SMD" && fpUpper.includes("TYPE-C-31-M-12")) return true;
        if (rec.packageName === "PinHeader_1x02" && fpUpper.includes("PINHEADER_1X02")) return true;
        return false;
      });
      if (fpMatch) return [fpMatch];
    }

    return [];
  }
}

/**
 * Creates an async REST/JSON `DistributorProvider` for live distributor APIs or
 * internal pricing proxy endpoints.
 */
export function createHttpDistributorProvider(config: HttpDistributorProviderConfig): DistributorProvider {
  const fetcher = config.fetcher ?? globalThis.fetch;

  return {
    name: config.name,
    async lookupPart(query): Promise<DistributorPartRecord[]> {
      if (typeof fetcher !== "function") {
        throw new Error(`HTTP distributor provider '${config.name}' requires fetch() support or a custom fetcher.`);
      }

      const url = new URL(config.endpointUrl);
      if (query.mpn) url.searchParams.set("mpn", query.mpn);
      if (query.value) url.searchParams.set("value", query.value);
      if (query.footprint) url.searchParams.set("footprint", query.footprint);

      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (config.apiKey) {
        headers["Authorization"] = `Bearer ${config.apiKey}`;
        headers["x-api-key"] = config.apiKey;
      }

      const response = await fetcher(url.toString(), { method: "GET", headers });
      if (response.status === 404) {
        return [];
      }
      if (!response.ok) {
        throw new Error(
          `Distributor '${config.name}' lookup failed with HTTP ${response.status} ${response.statusText}`.trim(),
        );
      }

      const payload: unknown = await response.json();
      if (Array.isArray(payload)) {
        return payload as DistributorPartRecord[];
      }
      if (payload && typeof payload === "object") {
        const obj = payload as Record<string, unknown>;
        if (Array.isArray(obj["records"])) return obj["records"] as DistributorPartRecord[];
        if (Array.isArray(obj["parts"])) return obj["parts"] as DistributorPartRecord[];
        if (Array.isArray(obj["results"])) return obj["results"] as DistributorPartRecord[];
      }
      return [];
    },
  };
}

// ── KiCad Board BOM Extraction ──

interface BomGroup {
  refDesList: string[];
  quantityPerBoard: number;
  value: string;
  footprint: string;
  mpn: string;
}

function compareNatural(a: string, b: string): number {
  const aParts = a.split(/(\d+)/);
  const bParts = b.split(/(\d+)/);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i] ?? "";
    const bp = bParts[i] ?? "";
    if (ap === bp) continue;
    const aIsNum = /^\d+$/.test(ap);
    const bIsNum = /^\d+$/.test(bp);
    if (aIsNum && bIsNum) {
      const diff = Number(ap) - Number(bp);
      if (diff !== 0) return diff;
      if (ap.length !== bp.length) return ap.length - bp.length;
    } else {
      const cmp = ap.localeCompare(bp, "en", { sensitivity: "base" });
      if (cmp !== 0) return cmp;
      return ap < bp ? -1 : 1;
    }
  }
  return 0;
}

function isTruthyFlag(val: unknown): boolean {
  if (val === true) return true;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    return lower === "yes" || lower === "true" || lower === "1" || lower === "dnp";
  }
  return false;
}

function isFalsyFlag(val: unknown): boolean {
  if (val === false) return true;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    return lower === "no" || lower === "false" || lower === "0";
  }
  return false;
}

function readExtraProperties(fp: KiCadFootprint): Record<string, string> {
  const rec = fp as unknown as Record<string, unknown>;
  const rawProps = rec["properties"];
  const out: Record<string, string> = {};
  if (rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)) {
    for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      } else if (typeof v === "number" || typeof v === "boolean") {
        out[k] = String(v);
      }
    }
  }
  return out;
}

function extractRawNoBomFootprintRefs(source: string): Set<string> {
  const excludedRefs = new Set<string>();
  const { roots } = parseKiCadSExpr(source);
  const pcb = roots.find((r) => r.head === "kicad_pcb");
  if (!pcb) return excludedRefs;

  for (const item of pcb.items) {
    if (item.kind !== "list" || item.head !== "footprint") continue;
    let refDes = "";
    let excluded = false;

    for (const child of item.items) {
      if (child.kind !== "list") continue;
      if (child.head === "attr") {
        for (const a of child.items) {
          if (a.kind === "atom") {
            const v = a.value.toLowerCase();
            if (v === "dnp" || v === "exclude_from_bom" || v === "board_only") {
              excluded = true;
            }
          }
        }
      } else if (child.head === "property" && child.items.length >= 2) {
        const k = child.items[0]?.kind === "atom" ? child.items[0].value.toLowerCase() : "";
        const v = child.items[1]?.kind === "atom" ? child.items[1].value : "";
        if (k === "reference") refDes = v.trim();
        if ((k === "dnp" || k === "excludefrombom" || k === "exclude_from_bom") && isTruthyFlag(v)) {
          excluded = true;
        }
        if ((k === "in_bom" || k === "inbom") && isFalsyFlag(v)) {
          excluded = true;
        }
      } else if (child.head === "fp_text" && child.items.length >= 2) {
        const kind = child.items[0]?.kind === "atom" ? child.items[0].value.toLowerCase() : "";
        const v = child.items[1]?.kind === "atom" ? child.items[1].value : "";
        if (kind === "reference" && !refDes) refDes = v.trim();
      }
    }

    if (excluded && refDes) {
      excludedRefs.add(refDes);
    }
  }

  return excludedRefs;
}

function isFootprintExcludedFromBom(fp: KiCadFootprint, rawExcludedRefs: ReadonlySet<string>): boolean {
  if (fp.dnp === true) return true;
  const ref = fp.refDes.trim();
  if (!ref || ref.startsWith("#PWR") || ref.startsWith("#FLG")) return true;
  if (rawExcludedRefs.has(ref)) return true;

  const rec = fp as unknown as Record<string, unknown>;
  if (rec["excludeFromBom"] === true || rec["inBom"] === false) return true;

  const props = readExtraProperties(fp);
  if (
    isTruthyFlag(props["dnp"]) ||
    isTruthyFlag(props["DNP"]) ||
    isTruthyFlag(props["excludeFromBom"]) ||
    isTruthyFlag(props["exclude_from_bom"]) ||
    isFalsyFlag(props["in_bom"]) ||
    isFalsyFlag(props["inBom"])
  ) {
    return true;
  }

  const attrs = rec["attributes"];
  if (Array.isArray(attrs)) {
    for (const attr of attrs) {
      if (typeof attr === "string") {
        const lower = attr.trim().toLowerCase();
        if (lower === "dnp" || lower === "exclude_from_bom" || lower === "board_only") {
          return true;
        }
      }
    }
  } else if (attrs && typeof attrs === "object") {
    const attrRec = attrs as Record<string, unknown>;
    if (
      isTruthyFlag(attrRec["dnp"]) ||
      isTruthyFlag(attrRec["excludeFromBom"]) ||
      isTruthyFlag(attrRec["exclude_from_bom"])
    ) {
      return true;
    }
  }

  return false;
}

function resolveFootprintMpn(fp: KiCadFootprint): string {
  if (fp.mpn?.trim()) return fp.mpn.trim();
  const props = readExtraProperties(fp);
  return (
    props["MPN"]?.trim() ||
    props["mpn"]?.trim() ||
    props["Manufacturer_Part_Number"]?.trim() ||
    props["manufacturer_part_number"]?.trim() ||
    ""
  );
}

function extractBoardBomGroups(boardOrSource: KiCadBoard | string): BomGroup[] {
  const isSource = typeof boardOrSource === "string";
  const board = isSource ? parseKiCadBoard(boardOrSource) : boardOrSource;
  const rawExcludedRefs = isSource ? extractRawNoBomFootprintRefs(boardOrSource) : new Set<string>();

  const grouped = new Map<string, BomGroup>();

  for (const fp of board.footprints) {
    if (isFootprintExcludedFromBom(fp, rawExcludedRefs)) continue;

    const refDes = fp.refDes.trim();
    const value = fp.value.trim();
    const footprint = fp.libId.trim();
    const mpn = resolveFootprintMpn(fp);
    const key = `${value}\0${footprint}\0${mpn}`;

    let group = grouped.get(key);
    if (!group) {
      group = {
        refDesList: [],
        quantityPerBoard: 0,
        value,
        footprint,
        mpn,
      };
      grouped.set(key, group);
    }
    group.refDesList.push(refDes);
    group.quantityPerBoard += 1;
  }

  const groups = [...grouped.values()];
  for (const g of groups) {
    g.refDesList.sort(compareNatural);
  }
  groups.sort((a, b) => compareNatural(a.refDesList[0] ?? "", b.refDesList[0] ?? ""));
  return groups;
}

// ── Pricing, Offer Ranking & Report Assembly ──

function roundUsd(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

function computeUnitPriceAtQuantity(offer: DistributorOffer, qty: number): number {
  if (offer.priceBreaks.length === 0) return 0;
  const sorted = [...offer.priceBreaks].sort((a, b) => a.minQty - b.minQty);
  let chosen = sorted[0]!;
  const effectiveQty = Math.max(qty, offer.moq, 1);
  for (const pb of sorted) {
    if (pb.minQty <= effectiveQty) {
      chosen = pb;
    } else {
      break;
    }
  }
  return chosen.unitPriceUsd;
}

function getDistributorPreferenceRank(
  distributor: DistributorName,
  preferredDistributors: readonly DistributorName[] | undefined,
): number {
  if (!preferredDistributors || preferredDistributors.length === 0) return 0;
  const exactIdx = preferredDistributors.indexOf(distributor);
  if (exactIdx !== -1) return exactIdx;
  if (distributor === "lcsc") {
    const jlcpcbIdx = preferredDistributors.indexOf("jlcpcb");
    if (jlcpcbIdx !== -1) return jlcpcbIdx + 0.5;
  } else if (distributor === "jlcpcb") {
    const lcscIdx = preferredDistributors.indexOf("lcsc");
    if (lcscIdx !== -1) return lcscIdx + 0.5;
  }
  return Number.POSITIVE_INFINITY;
}

function selectBestOffer(
  record: DistributorPartRecord,
  totalRequiredQty: number,
  preferredDistributors?: readonly DistributorName[],
): DistributorOffer | undefined {
  if (record.offers.length === 0) return undefined;

  const stockTier = (offer: DistributorOffer): number => {
    if (offer.stock >= totalRequiredQty && offer.stock > 0) return 0;
    if (offer.stock > 0) return 1;
    return 2;
  };

  const landedUnitCost = (offer: DistributorOffer): number => {
    const unit = computeUnitPriceAtQuantity(offer, totalRequiredQty);
    const billableQty = Math.max(totalRequiredQty, offer.moq, 1);
    return (unit * billableQty) / Math.max(totalRequiredQty, 1);
  };

  const ranked = [...record.offers].sort((a, b) => {
    const tierDiff = stockTier(a) - stockTier(b);
    if (tierDiff !== 0) return tierDiff;

    const prefA = getDistributorPreferenceRank(a.distributor, preferredDistributors);
    const prefB = getDistributorPreferenceRank(b.distributor, preferredDistributors);
    if (prefA !== prefB) return prefA - prefB;

    const priceDiff = landedUnitCost(a) - landedUnitCost(b);
    if (Math.abs(priceDiff) > 1e-12) return priceDiff;

    return b.stock - a.stock;
  });

  return ranked[0];
}

function mergeLookupRecords(
  recordsList: readonly (readonly DistributorPartRecord[])[],
): DistributorPartRecord | undefined {
  const flat: DistributorPartRecord[] = [];
  for (const records of recordsList) {
    for (const r of records) {
      flat.push(r);
    }
  }
  if (flat.length === 0) return undefined;

  const primary = flat[0]!;
  const primaryKey = normalizeMpn(primary.mpn);
  const mergedOffers: DistributorOffer[] = [];
  const seenOfferKeys = new Set<string>();
  const alternateSet = new Set<string>(primary.alternates ?? []);

  for (const rec of flat) {
    if (normalizeMpn(rec.mpn) !== primaryKey) continue;
    for (const alt of rec.alternates ?? []) alternateSet.add(alt);
    for (const offer of rec.offers) {
      const key = `${offer.distributor}:${offer.sku}`;
      if (!seenOfferKeys.has(key)) {
        seenOfferKeys.add(key);
        mergedOffers.push(offer);
      }
    }
  }

  const merged: DistributorPartRecord = {
    mpn: primary.mpn,
    manufacturer: primary.manufacturer,
    description: primary.description,
    lifecycle: primary.lifecycle,
    offers: mergedOffers,
  };
  if (primary.value !== undefined) merged.value = primary.value;
  if (primary.packageName !== undefined) merged.packageName = primary.packageName;
  if (alternateSet.size > 0) merged.alternates = [...alternateSet];
  return merged;
}

function csvQuote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function findDistributorSku(line: SupplyChainBomLine, distributors: readonly DistributorName[]): string {
  if (line.selectedOffer && distributors.includes(line.selectedOffer.distributor)) {
    return line.selectedOffer.sku;
  }
  const match = line.matchedRecord?.offers.find((o) => distributors.includes(o.distributor));
  return match?.sku ?? "";
}

/**
 * Formats supply-chain BOM lines as a JLCPCB Assembly BOM CSV
 * (`Comment,Designator,Footprint,LCSC Part #`).
 */
export function exportJlcpcbBomCsv(lines: readonly SupplyChainBomLine[]): string {
  const rows: string[] = ["Comment,Designator,Footprint,LCSC Part #"];
  for (const line of lines) {
    const comment = line.value || line.mpn;
    const designator = line.refDesList.join(",");
    const lcscSku = findDistributorSku(line, ["lcsc", "jlcpcb"]);
    rows.push(`${csvQuote(comment)},${csvQuote(designator)},${csvQuote(line.footprint)},${csvQuote(lcscSku)}`);
  }
  return rows.join("\n");
}

/**
 * Formats supply-chain BOM lines as a DigiKey BOM CSV
 * (`Quantity,Designator,Manufacturer Part Number,DigiKey Part Number,Value,Package`).
 */
export function exportDigiKeyBomCsv(lines: readonly SupplyChainBomLine[]): string {
  const rows: string[] = ["Quantity,Designator,Manufacturer Part Number,DigiKey Part Number,Value,Package"];
  for (const line of lines) {
    const designator = line.refDesList.join(",");
    const dkSku = findDistributorSku(line, ["digikey"]);
    const pkg = line.matchedRecord?.packageName ?? extractPackageFromFootprint(line.footprint) ?? line.footprint;
    rows.push(
      `${line.totalRequiredQty},${csvQuote(designator)},${csvQuote(line.mpn)},${csvQuote(dkSku)},${csvQuote(line.value)},${csvQuote(pkg)}`,
    );
  }
  return rows.join("\n");
}

function buildSupplyChainReport(
  groups: readonly BomGroup[],
  matchedRecords: readonly (DistributorPartRecord | undefined)[],
  options?: SupplyChainOptions,
): SupplyChainBomReport {
  const rawQty = options?.quantity ?? 1;
  if (!Number.isFinite(rawQty) || rawQty < 1) {
    throw new RangeError(`Board quantity must be a positive integer, got ${String(rawQty)}.`);
  }
  const boardQuantity = Math.floor(rawQty);
  const includeExtendedFeederFees = options?.includeExtendedFeederFees !== false;
  const extendedFeederFeeUsd = options?.extendedFeederFeeUsd ?? DEFAULT_EXTENDED_FEEDER_FEE_USD;
  const preferredDistributors = options?.preferredDistributors;

  const lines: SupplyChainBomLine[] = [];
  const risks: SupplyChainRiskFlag[] = [];
  const seenExtendedSkus = new Set<string>();

  let totalPartsPerBoard = 0;
  let totalPartsBuild = 0;
  let matchedLines = 0;
  let unmatchedLines = 0;
  let bomCostPerBoardUsd = 0;
  let extendedFeederFeesUsd = 0;
  let totalComponentBuildCostUsd = 0;
  let jlcpcbBasicCount = 0;
  let jlcpcbExtendedCount = 0;

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    const matchedRecord = matchedRecords[i];
    const totalRequiredQty = group.quantityPerBoard * boardQuantity;

    totalPartsPerBoard += group.quantityPerBoard;
    totalPartsBuild += totalRequiredQty;

    const lineNumber = i + 1;
    const resolvedMpn = group.mpn || matchedRecord?.mpn || "";

    if (!matchedRecord) {
      unmatchedLines += 1;
      lines.push({
        lineNumber,
        refDesList: [...group.refDesList],
        quantityPerBoard: group.quantityPerBoard,
        totalRequiredQty,
        value: group.value,
        footprint: group.footprint,
        mpn: resolvedMpn,
        unitPriceUsd: 0,
        lineCostPerBoardUsd: 0,
        totalLineCostUsd: 0,
        extendedFeeUsd: 0,
        status: "unmatched",
      });

      const risk: SupplyChainRiskFlag = {
        code: "unmatched_part",
        severity: "error",
        refDesList: [...group.refDesList],
        message: `No distributor match found for ${group.refDesList.join(", ")} (value='${group.value}', footprint='${group.footprint}'${resolvedMpn ? `, mpn='${resolvedMpn}'` : ""}).`,
      };
      if (resolvedMpn) risk.mpn = resolvedMpn;
      risks.push(risk);
      continue;
    }

    matchedLines += 1;
    const selectedOffer = selectBestOffer(matchedRecord, totalRequiredQty, preferredDistributors);

    const unitPriceUsd = selectedOffer ? computeUnitPriceAtQuantity(selectedOffer, totalRequiredQty) : 0;
    const billableQty = selectedOffer ? Math.max(totalRequiredQty, selectedOffer.moq, 1) : totalRequiredQty;
    const lineCostPerBoardUsd = roundUsd(group.quantityPerBoard * unitPriceUsd);
    const totalLineCostUsd = roundUsd(billableQty * unitPriceUsd);

    let extendedFeeUsd = 0;
    if (selectedOffer?.jlcpcbPartClass === "basic") {
      jlcpcbBasicCount += 1;
    } else if (selectedOffer?.jlcpcbPartClass === "extended") {
      jlcpcbExtendedCount += 1;
      if (includeExtendedFeederFees && !seenExtendedSkus.has(selectedOffer.sku)) {
        seenExtendedSkus.add(selectedOffer.sku);
        extendedFeeUsd = roundUsd(extendedFeederFeeUsd);
      }
    }

    bomCostPerBoardUsd = roundUsd(bomCostPerBoardUsd + lineCostPerBoardUsd);
    totalComponentBuildCostUsd = roundUsd(totalComponentBuildCostUsd + totalLineCostUsd);
    extendedFeederFeesUsd = roundUsd(extendedFeederFeesUsd + extendedFeeUsd);

    let hasWarningOrError = false;
    const pushRisk = (
      code: SupplyChainRiskCode,
      severity: "error" | "warning" | "info",
      message: string,
      includeAlternates = false,
    ) => {
      if (severity === "error" || severity === "warning") {
        hasWarningOrError = true;
      }
      const flag: SupplyChainRiskFlag = {
        code,
        severity,
        refDesList: [...group.refDesList],
        mpn: matchedRecord.mpn,
        message,
      };
      if (includeAlternates && matchedRecord.alternates && matchedRecord.alternates.length > 0) {
        flag.suggestedAlternates = [...matchedRecord.alternates];
      }
      risks.push(flag);
    };

    if (matchedRecord.lifecycle === "obsolete") {
      pushRisk(
        "obsolete_part",
        "error",
        `Part '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) is obsolete.`,
        true,
      );
    } else if (matchedRecord.lifecycle === "nrnd") {
      pushRisk(
        "nrnd_part",
        "warning",
        `Part '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) is Not Recommended for New Design (NRND).`,
        true,
      );
    }

    const anyInStock = matchedRecord.offers.some((o) => o.stock > 0);
    if (!selectedOffer || !anyInStock) {
      pushRisk(
        "out_of_stock",
        "error",
        `Part '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) is out of stock across all distributors.`,
        true,
      );
    } else if (selectedOffer.stock < totalRequiredQty) {
      pushRisk(
        "insufficient_stock",
        "warning",
        `Part '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) has insufficient stock (${selectedOffer.stock} available, ${totalRequiredQty} required).`,
        true,
      );
    }

    const distinctDistributors = new Set(matchedRecord.offers.map((o) => o.distributor));
    if (distinctDistributors.size === 1) {
      pushRisk(
        "single_source",
        "warning",
        `Part '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) is single-sourced (${[...distinctDistributors][0]}).`,
      );
    }

    if (selectedOffer && !selectedOffer.rohs) {
      pushRisk(
        "non_rohs",
        "warning",
        `Selected offer '${selectedOffer.sku}' for '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) is non-RoHS.`,
      );
    }

    if (extendedFeeUsd > 0 && selectedOffer) {
      pushRisk(
        "extended_reel_fee",
        "info",
        `Part '${matchedRecord.mpn}' (${group.refDesList.join(", ")}) uses JLCPCB Extended SKU '${selectedOffer.sku}' ($${extendedFeeUsd.toFixed(2)} feeder fee).`,
      );
    }

    const line: SupplyChainBomLine = {
      lineNumber,
      refDesList: [...group.refDesList],
      quantityPerBoard: group.quantityPerBoard,
      totalRequiredQty,
      value: group.value,
      footprint: group.footprint,
      mpn: resolvedMpn,
      matchedRecord,
      unitPriceUsd,
      lineCostPerBoardUsd,
      totalLineCostUsd,
      extendedFeeUsd,
      status: hasWarningOrError ? "risk" : "ok",
    };
    if (selectedOffer) line.selectedOffer = selectedOffer;
    lines.push(line);
  }

  const totalBuildCostUsd = roundUsd(totalComponentBuildCostUsd + extendedFeederFeesUsd);
  const jlcpcbBomCsv = exportJlcpcbBomCsv(lines);
  const digikeyBomCsv = exportDigiKeyBomCsv(lines);

  return {
    boardQuantity,
    currency: "USD",
    uniqueLines: lines.length,
    totalPartsPerBoard,
    totalPartsBuild,
    matchedLines,
    unmatchedLines,
    bomCostPerBoardUsd,
    extendedFeederFeesUsd,
    totalBuildCostUsd,
    jlcpcbBasicCount,
    jlcpcbExtendedCount,
    lines,
    risks,
    jlcpcbBomCsv,
    digikeyBomCsv,
  };
}

/**
 * Synchronously enriches a KiCad board BOM using the built-in offline distributor
 * catalog. Ideal for CLI and offline workflows that do not require HTTP lookups.
 */
export function enrichBoardBomSync(
  boardOrSource: KiCadBoard | string,
  options?: Omit<SupplyChainOptions, "providers">,
): SupplyChainBomReport {
  const groups = extractBoardBomGroups(boardOrSource);
  const offline = new OfflineCatalogProvider();
  const matchedRecords = groups.map((g) => {
    const query: { mpn?: string; value?: string; footprint?: string } = {
      value: g.value,
      footprint: g.footprint,
    };
    if (g.mpn) query.mpn = g.mpn;
    const found = offline.lookupPart(query);
    return mergeLookupRecords([found]);
  });
  return buildSupplyChainReport(groups, matchedRecords, options);
}

/**
 * Enriches a KiCad board (parsed `KiCadBoard` or raw `.kicad_pcb` S-expression
 * string) with distributor pricing, stock checks, JLCPCB feeder fees, risk flags,
 * and JLCPCB/DigiKey BOM CSV exports across configured sync/async providers.
 */
export async function enrichBoardBomWithSupplyChain(
  boardOrSource: KiCadBoard | string,
  options?: SupplyChainOptions,
): Promise<SupplyChainBomReport> {
  const groups = extractBoardBomGroups(boardOrSource);
  const providers: readonly DistributorProvider[] =
    options?.providers && options.providers.length > 0 ? options.providers : [new OfflineCatalogProvider()];

  const matchedRecords = await Promise.all(
    groups.map(async (g) => {
      const query: { mpn?: string; value?: string; footprint?: string } = {
        value: g.value,
        footprint: g.footprint,
      };
      if (g.mpn) query.mpn = g.mpn;
      const perProvider = await Promise.all(providers.map((p) => Promise.resolve(p.lookupPart(query))));
      return mergeLookupRecords(perProvider);
    }),
  );

  return buildSupplyChainReport(groups, matchedRecords, options);
}
