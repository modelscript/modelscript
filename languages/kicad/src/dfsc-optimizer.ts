// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — DFSC (Design for Supply Chain) Basic-Part & Alternate BOM Optimizer.
 *
 * Analyzes a KiCad PCB or `KiCadBoard` AST across quantity breaks, identifies
 * JLCPCB Extended feeder-fee lines and lifecycle/stock/unmatched risks, queries
 * configured distributor providers plus a built-in parametric JLCPCB Basic
 * fallback catalog, recommends strictly better active in-stock alternates, and
 * computes quantity-break cost curves and an overall DFSC readiness score (0..100).
 */

import {
  BUILTIN_DISTRIBUTOR_CATALOG,
  OfflineCatalogProvider,
  enrichBoardBomWithSupplyChain,
  type DistributorOffer,
  type DistributorPartRecord,
  type DistributorProvider,
  type SupplyChainBomLine,
  type SupplyChainBomReport,
  type SupplyChainRiskCode,
  type SupplyChainRiskFlag,
} from "./supply-chain.js";
import type { KiCadBoard } from "./types.js";

export interface DfscOptimizeOptions {
  boardQuantity?: number | undefined;
  quantityBreaks?: number[] | undefined;
  providers?: DistributorProvider[] | undefined;
  extendedFeederFeeUsd?: number | undefined;
  preferJlcpcbBasic?: boolean | undefined;
}

export interface DfscAlternateRecommendation {
  lineNumber: number;
  refDesList: string[];
  currentMpn: string;
  value: string;
  footprint: string;
  recommendedMpn: string;
  recommendedManufacturer: string;
  recommendedSku: string;
  recommendedPartClass: "basic" | "extended" | "unknown";
  currentUnitPriceUsd: number;
  recommendedUnitPriceUsd: number;
  feederFeeSavedUsd: number;
  savingsPerBuildUsd: number;
  risksEliminated: SupplyChainRiskCode[];
  reason: string;
}

export interface DfscQuantityCostSummary {
  quantity: number;
  baselineTotalCostUsd: number;
  optimizedTotalCostUsd: number;
  baselineFeederFeesUsd: number;
  optimizedFeederFeesUsd: number;
  savingsUsd: number;
}

export interface DfscOptimizationReport {
  boardQuantity: number;
  dfscScore: number;
  baselineReport: SupplyChainBomReport;
  recommendations: DfscAlternateRecommendation[];
  mpnPatchMap: Record<string, string>;
  baselineCostByQty: DfscQuantityCostSummary[];
  optimizedCostByQty: DfscQuantityCostSummary[];
  totalSavingsPrimaryQtyUsd: number;
  unresolvedRisks: SupplyChainRiskFlag[];
}

const DEFAULT_BOARD_QUANTITY = 5;
const DEFAULT_QUANTITY_BREAKS = [5, 50, 500] as const;
const DEFAULT_EXTENDED_FEEDER_FEE_USD = 3.0;

/**
 * Supplemental JLCPCB Basic parametric entries and active lifecycle alternates
 * complementing `BUILTIN_DISTRIBUTOR_CATALOG` for common 0402/0603/0805 passives
 * so offline DFSC optimization works out of the box across standard packages.
 */
const SUPPLEMENTAL_BASIC_CATALOG: ReadonlyArray<DistributorPartRecord> = [
  {
    mpn: "RC0402FR-071KL",
    manufacturer: "YAGEO",
    value: "1k",
    packageName: "0402",
    description: "RES 1K OHM 1% 1/16W 0402",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C11702",
        stock: 2400000,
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
        sku: "311-1.00KJRCT-ND",
        stock: 410000,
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
    mpn: "RC0805FR-071KL",
    manufacturer: "YAGEO",
    value: "1k",
    packageName: "0805",
    description: "RES 1K OHM 1% 1/8W 0805",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C17513",
        stock: 1350000,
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
        sku: "311-1.00KCRCT-ND",
        stock: 320000,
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
    mpn: "RC0402FR-074K7L",
    manufacturer: "YAGEO",
    value: "4.7k",
    packageName: "0402",
    description: "RES 4.7K OHM 1% 1/16W 0402",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C25900",
        stock: 1950000,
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
        sku: "311-4.70KJRCT-ND",
        stock: 360000,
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
    mpn: "RC0805FR-074K7L",
    manufacturer: "YAGEO",
    value: "4.7k",
    packageName: "0805",
    description: "RES 4.7K OHM 1% 1/8W 0805",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C17673",
        stock: 1200000,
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
        sku: "311-4.70KCRCT-ND",
        stock: 280000,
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
    mpn: "CL21B104KBCNNNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "100nF",
    packageName: "0805",
    description: "CAP CER 0.1UF 50V X7R 0805",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C49678",
        stock: 2800000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.014 },
          { minQty: 10, unitPriceUsd: 0.009 },
          { minQty: 100, unitPriceUsd: 0.0052 },
          { minQty: 1000, unitPriceUsd: 0.0031 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1002-1-ND",
        stock: 520000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.11 },
          { minQty: 10, unitPriceUsd: 0.05 },
          { minQty: 100, unitPriceUsd: 0.022 },
          { minQty: 1000, unitPriceUsd: 0.009 },
        ],
      },
    ],
  },
  {
    mpn: "CL21B105KBFNNNE",
    manufacturer: "Samsung Electro-Mechanics",
    value: "1uF",
    packageName: "0805",
    description: "CAP CER 1UF 50V X7R 0805",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C28323",
        stock: 1650000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.024 },
          { minQty: 10, unitPriceUsd: 0.016 },
          { minQty: 100, unitPriceUsd: 0.01 },
          { minQty: 1000, unitPriceUsd: 0.0064 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1051-1-ND",
        stock: 310000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.14 },
          { minQty: 10, unitPriceUsd: 0.08 },
          { minQty: 100, unitPriceUsd: 0.036 },
          { minQty: 1000, unitPriceUsd: 0.015 },
        ],
      },
    ],
  },
  {
    mpn: "CL05A106MP5NUNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "10uF",
    packageName: "0402",
    description: "CAP CER 10UF 10V X5R 0402",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C15525",
        stock: 1420000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.029 },
          { minQty: 10, unitPriceUsd: 0.02 },
          { minQty: 100, unitPriceUsd: 0.013 },
          { minQty: 1000, unitPriceUsd: 0.0085 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-6726-1-ND",
        stock: 220000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.16 },
          { minQty: 10, unitPriceUsd: 0.095 },
          { minQty: 100, unitPriceUsd: 0.044 },
          { minQty: 1000, unitPriceUsd: 0.02 },
        ],
      },
    ],
  },
  {
    mpn: "CL10A106KP8NNNC",
    manufacturer: "Samsung Electro-Mechanics",
    value: "10uF",
    packageName: "0603",
    description: "CAP CER 10UF 10V X5R 0603",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C19702",
        stock: 2350000,
        moq: 1,
        jlcpcbPartClass: "basic",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.031 },
          { minQty: 10, unitPriceUsd: 0.022 },
          { minQty: 100, unitPriceUsd: 0.014 },
          { minQty: 1000, unitPriceUsd: 0.0092 },
        ],
      },
      {
        distributor: "digikey",
        sku: "1276-1097-1-ND",
        stock: 340000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.17 },
          { minQty: 10, unitPriceUsd: 0.1 },
          { minQty: 100, unitPriceUsd: 0.048 },
          { minQty: 1000, unitPriceUsd: 0.021 },
        ],
      },
    ],
  },
  {
    mpn: "MAX3232CDR",
    manufacturer: "Texas Instruments",
    value: "MAX3232",
    packageName: "SOIC-16",
    description: "IC TRANSCEIVER FULL 2/2 16SOIC",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C264552",
        stock: 92000,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.34 },
          { minQty: 10, unitPriceUsd: 0.27 },
          { minQty: 100, unitPriceUsd: 0.21 },
          { minQty: 1000, unitPriceUsd: 0.16 },
        ],
      },
      {
        distributor: "digikey",
        sku: "296-1404-1-ND",
        stock: 64000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.85 },
          { minQty: 10, unitPriceUsd: 0.65 },
          { minQty: 100, unitPriceUsd: 0.45 },
          { minQty: 1000, unitPriceUsd: 0.3 },
        ],
      },
    ],
  },
  {
    mpn: "AP63205WU-7",
    manufacturer: "Diodes Incorporated",
    value: "AP63205",
    packageName: "TSOT-23-6",
    description: "IC REG BUCK 5V 2A SYNC TSOT23-6",
    lifecycle: "active",
    offers: [
      {
        distributor: "lcsc",
        sku: "C2071525",
        stock: 48000,
        moq: 1,
        jlcpcbPartClass: "extended",
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.36 },
          { minQty: 10, unitPriceUsd: 0.28 },
          { minQty: 100, unitPriceUsd: 0.21 },
          { minQty: 1000, unitPriceUsd: 0.15 },
        ],
      },
      {
        distributor: "digikey",
        sku: "AP63205WU-7DICT-ND",
        stock: 52000,
        moq: 1,
        rohs: true,
        priceBreaks: [
          { minQty: 1, unitPriceUsd: 0.68 },
          { minQty: 10, unitPriceUsd: 0.52 },
          { minQty: 100, unitPriceUsd: 0.35 },
          { minQty: 1000, unitPriceUsd: 0.23 },
        ],
      },
    ],
  },
];

const FULL_OFFLINE_CATALOG: ReadonlyArray<DistributorPartRecord> = [
  ...BUILTIN_DISTRIBUTOR_CATALOG,
  ...SUPPLEMENTAL_BASIC_CATALOG,
];

const SMD_PASSIVE_PACKAGES = ["0201", "0402", "0603", "0805", "1206", "1210", "2512"] as const;

const KNOWN_PACKAGES = [
  "TSOT-23-6",
  "SOT-23-5",
  "SOT-23-6",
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

const RISK_TRIGGER_CODES: ReadonlySet<SupplyChainRiskCode> = new Set<SupplyChainRiskCode>([
  "extended_reel_fee",
  "out_of_stock",
  "insufficient_stock",
  "obsolete_part",
  "nrnd_part",
  "single_source",
  "unmatched_part",
]);

function roundUsd(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

function normalizeMpn(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizePackageToken(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function extractPackageFromFootprint(footprint: string): string | undefined {
  if (!footprint) return undefined;
  const upper = footprint.toUpperCase();
  for (const pkg of KNOWN_PACKAGES) {
    if (upper.includes(pkg.toUpperCase())) {
      return pkg;
    }
  }
  return undefined;
}

function isSmdPassivePackage(pkg: string | undefined): boolean {
  if (!pkg) return false;
  return (SMD_PASSIVE_PACKAGES as readonly string[]).includes(pkg);
}

function normalizePassiveValue(raw: string): string | undefined {
  let s = raw
    .trim()
    .toLowerCase()
    .replace(/ω|ohms?|ohm/g, "")
    .replace(/µ|μ/g, "u")
    .replace(/\s+/g, "");
  if (!s) return undefined;

  if (/^\d+r$/.test(s)) {
    s = s.slice(0, -1);
  } else if (/^\d+k\d+$/.test(s)) {
    const [whole, frac] = s.split("k");
    s = `${whole}.${frac}k`;
  }

  const aliases: Record<string, string> = {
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
  };
  const canonical = aliases[s] ?? s;

  if (/^\d+(?:\.\d+)?(?:k|m|r)?$/.test(canonical) || /^\d+(?:\.\d+)?(?:pf|nf|uf|mf|nh|uh|mh)$/.test(canonical)) {
    return canonical;
  }
  return undefined;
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

function mergeRecordsByMpn(records: readonly DistributorPartRecord[]): DistributorPartRecord[] {
  const byMpn = new Map<string, DistributorPartRecord>();
  const seenOffers = new Map<string, Set<string>>();

  for (const rec of records) {
    const key = normalizeMpn(rec.mpn);
    if (!key) continue;

    let existing = byMpn.get(key);
    if (!existing) {
      const offerKeys = new Set<string>();
      const dedupedOffers: DistributorOffer[] = [];
      for (const offer of rec.offers) {
        const oKey = `${offer.distributor}:${offer.sku}`;
        if (!offerKeys.has(oKey)) {
          offerKeys.add(oKey);
          dedupedOffers.push(offer);
        }
      }
      const cloned: DistributorPartRecord = {
        mpn: rec.mpn,
        manufacturer: rec.manufacturer,
        description: rec.description,
        lifecycle: rec.lifecycle,
        offers: dedupedOffers,
      };
      if (rec.value !== undefined) cloned.value = rec.value;
      if (rec.packageName !== undefined) cloned.packageName = rec.packageName;
      if (rec.alternates !== undefined && rec.alternates.length > 0) {
        cloned.alternates = [...rec.alternates];
      }
      byMpn.set(key, cloned);
      seenOffers.set(key, offerKeys);
      continue;
    }

    const offerKeys = seenOffers.get(key)!;
    for (const offer of rec.offers) {
      const oKey = `${offer.distributor}:${offer.sku}`;
      if (!offerKeys.has(oKey)) {
        offerKeys.add(oKey);
        existing.offers.push(offer);
      }
    }
    if (rec.alternates && rec.alternates.length > 0) {
      const altSet = new Set<string>([...(existing.alternates ?? []), ...rec.alternates]);
      existing.alternates = [...altSet];
    }
    if (existing.lifecycle === "unknown" && rec.lifecycle !== "unknown") {
      existing.lifecycle = rec.lifecycle;
    }
  }

  return [...byMpn.values()];
}

function getLineRiskFlags(line: SupplyChainBomLine, risks: readonly SupplyChainRiskFlag[]): SupplyChainRiskFlag[] {
  const refSet = new Set(line.refDesList);
  return risks.filter((r) => r.refDesList.some((ref) => refSet.has(ref)));
}

function lineNeedsOptimization(line: SupplyChainBomLine, lineRisks: readonly SupplyChainRiskFlag[]): boolean {
  if (line.status === "unmatched") return true;
  if (line.extendedFeeUsd > 0 || line.selectedOffer?.jlcpcbPartClass === "extended") return true;
  return lineRisks.some((r) => RISK_TRIGGER_CODES.has(r.code));
}

function isCandidateCompatible(
  candidate: DistributorPartRecord,
  line: SupplyChainBomLine,
  fromExplicitAlternate: boolean,
): boolean {
  const linePkg = extractPackageFromFootprint(line.footprint);
  const candPkg = candidate.packageName;

  if (linePkg && candPkg) {
    const normLine = normalizePackageToken(linePkg);
    const normCand = normalizePackageToken(candPkg);
    if (normLine !== normCand) {
      if (isSmdPassivePackage(linePkg)) {
        return false;
      }
      if (!fromExplicitAlternate && !normCand.includes(normLine) && !normLine.includes(normCand)) {
        return false;
      }
    }
  }

  if (!fromExplicitAlternate && candidate.value && line.value) {
    const normLineVal = normalizePassiveValue(line.value);
    const normCandVal = normalizePassiveValue(candidate.value);
    if (normLineVal && normCandVal && normLineVal !== normCandVal) {
      return false;
    }
  }

  return true;
}

function computeCandidateResidualRiskCodes(
  candidate: DistributorPartRecord,
  offer: DistributorOffer,
  totalRequiredQty: number,
  extendedFeederFeeUsd: number,
): SupplyChainRiskCode[] {
  const codes: SupplyChainRiskCode[] = [];
  if (candidate.lifecycle === "obsolete") codes.push("obsolete_part");
  else if (candidate.lifecycle === "nrnd") codes.push("nrnd_part");

  if (offer.stock <= 0) codes.push("out_of_stock");
  else if (offer.stock < totalRequiredQty) codes.push("insufficient_stock");

  const distinctDistributors = new Set(candidate.offers.map((o) => o.distributor));
  if (distinctDistributors.size === 1) codes.push("single_source");
  if (!offer.rohs) codes.push("non_rohs");
  if (offer.jlcpcbPartClass === "extended" && extendedFeederFeeUsd > 0) {
    codes.push("extended_reel_fee");
  }
  return codes;
}

function riskSeverityWeight(code: SupplyChainRiskCode): number {
  switch (code) {
    case "unmatched_part":
    case "obsolete_part":
    case "out_of_stock":
      return 20;
    case "insufficient_stock":
    case "nrnd_part":
    case "non_rohs":
    case "single_source":
      return 8;
    case "extended_reel_fee":
      return 3;
  }
}

interface CandidateChoice {
  record: DistributorPartRecord;
  offer: DistributorOffer;
  unitPriceUsd: number;
  buildCostUsd: number;
  feederFeeUsd: number;
  feederFeeSavedUsd: number;
  savingsPerBuildUsd: number;
  risksEliminated: SupplyChainRiskCode[];
  residualRiskCodes: SupplyChainRiskCode[];
  criticalRisksEliminatedWeight: number;
  distinctDistributors: number;
}

async function queryProvidersForLine(
  line: SupplyChainBomLine,
  providers: readonly DistributorProvider[],
): Promise<{ parametric: DistributorPartRecord[]; alternates: DistributorPartRecord[] }> {
  const parametricLists = await Promise.all(
    providers.map((p) =>
      Promise.resolve(
        p.lookupPart({
          value: line.value,
          footprint: line.footprint,
        }),
      ),
    ),
  );

  const altMpns = line.matchedRecord?.alternates ?? [];
  const altLists: (readonly DistributorPartRecord[])[] = [];
  if (altMpns.length > 0) {
    const altQueries = altMpns.flatMap((altMpn) =>
      providers.map((p) =>
        Promise.resolve(
          p.lookupPart({
            mpn: altMpn,
            value: line.value,
            footprint: line.footprint,
          }),
        ),
      ),
    );
    altLists.push(...(await Promise.all(altQueries)));
  }

  return {
    parametric: mergeRecordsByMpn(parametricLists.flat()),
    alternates: mergeRecordsByMpn(altLists.flat()),
  };
}

function evaluateCandidatesForLine(
  line: SupplyChainBomLine,
  lineRisks: readonly SupplyChainRiskFlag[],
  candidatesWithOrigin: readonly { record: DistributorPartRecord; fromExplicitAlternate: boolean }[],
  extendedFeederFeeUsd: number,
  preferJlcpcbBasic: boolean,
): CandidateChoice | undefined {
  const currentMpnUpper = normalizeMpn(line.mpn || line.matchedRecord?.mpn || "");
  const baselineBuildCost = roundUsd(line.totalLineCostUsd + line.extendedFeeUsd);
  const baselineRiskCodes = lineRisks.map((r) => r.code);
  const baselineIsExtended = line.selectedOffer?.jlcpcbPartClass === "extended" || line.extendedFeeUsd > 0;
  const baselineHasCriticalRisk = baselineRiskCodes.some(
    (c) =>
      c === "unmatched_part" ||
      c === "obsolete_part" ||
      c === "out_of_stock" ||
      c === "insufficient_stock" ||
      c === "nrnd_part" ||
      c === "non_rohs",
  );

  const eligibleChoices: CandidateChoice[] = [];

  for (const { record, fromExplicitAlternate } of candidatesWithOrigin) {
    if (normalizeMpn(record.mpn) === currentMpnUpper) continue;
    if (record.lifecycle !== "active") continue;
    if (!isCandidateCompatible(record, line, fromExplicitAlternate)) continue;

    const distinctDistributors = new Set(record.offers.map((o) => o.distributor)).size;

    for (const offer of record.offers) {
      if (offer.stock <= 0 || offer.stock < line.totalRequiredQty) continue;
      if (!offer.rohs) continue;

      const unitPriceUsd = computeUnitPriceAtQuantity(offer, line.totalRequiredQty);
      const billableQty = Math.max(line.totalRequiredQty, offer.moq, 1);
      const feederFeeUsd = offer.jlcpcbPartClass === "extended" ? extendedFeederFeeUsd : 0;
      const buildCostUsd = roundUsd(billableQty * unitPriceUsd + feederFeeUsd);

      const residualRiskCodes = computeCandidateResidualRiskCodes(
        record,
        offer,
        line.totalRequiredQty,
        extendedFeederFeeUsd,
      );
      const residualSet = new Set<SupplyChainRiskCode>(residualRiskCodes);
      const risksEliminated = baselineRiskCodes.filter((code) => {
        if (code === "extended_reel_fee") {
          return offer.jlcpcbPartClass !== "extended";
        }
        return !residualSet.has(code);
      });

      const feederFeeSavedUsd = roundUsd(Math.max(0, line.extendedFeeUsd - feederFeeUsd));
      const savingsPerBuildUsd = roundUsd(baselineBuildCost - buildCostUsd);

      const eliminatesCriticalRisk = risksEliminated.some(
        (c) =>
          c === "unmatched_part" ||
          c === "obsolete_part" ||
          c === "out_of_stock" ||
          c === "insufficient_stock" ||
          c === "nrnd_part" ||
          c === "non_rohs",
      );
      const upgradesExtendedToBasic = baselineIsExtended && offer.jlcpcbPartClass === "basic";
      const eliminatesSingleSourceCleanly =
        risksEliminated.includes("single_source") &&
        buildCostUsd <= baselineBuildCost + 1e-9 &&
        (!baselineIsExtended || offer.jlcpcbPartClass === "basic");

      const strictlyBetter =
        eliminatesCriticalRisk ||
        (upgradesExtendedToBasic &&
          (!preferJlcpcbBasic || buildCostUsd <= baselineBuildCost || line.extendedFeeUsd === 0)) ||
        (!baselineHasCriticalRisk &&
          savingsPerBuildUsd > 1e-6 &&
          (!preferJlcpcbBasic || offer.jlcpcbPartClass === "basic" || !baselineIsExtended)) ||
        eliminatesSingleSourceCleanly;

      if (!strictlyBetter) continue;

      const criticalRisksEliminatedWeight = risksEliminated.reduce((sum, c) => sum + riskSeverityWeight(c), 0);

      eligibleChoices.push({
        record,
        offer,
        unitPriceUsd,
        buildCostUsd,
        feederFeeUsd,
        feederFeeSavedUsd,
        savingsPerBuildUsd,
        risksEliminated,
        residualRiskCodes,
        criticalRisksEliminatedWeight,
        distinctDistributors,
      });
    }
  }

  if (eligibleChoices.length === 0) return undefined;

  eligibleChoices.sort((a, b) => {
    const weightDiff = b.criticalRisksEliminatedWeight - a.criticalRisksEliminatedWeight;
    if (weightDiff !== 0) return weightDiff;

    if (preferJlcpcbBasic) {
      const aBasic = a.offer.jlcpcbPartClass === "basic" ? 0 : 1;
      const bBasic = b.offer.jlcpcbPartClass === "basic" ? 0 : 1;
      if (aBasic !== bBasic) return aBasic - bBasic;
    }

    const costDiff = a.buildCostUsd - b.buildCostUsd;
    if (Math.abs(costDiff) > 1e-12) return costDiff;

    const distDiff = b.distinctDistributors - a.distinctDistributors;
    if (distDiff !== 0) return distDiff;

    return b.offer.stock - a.offer.stock;
  });

  return eligibleChoices[0];
}

function formatRecommendationReason(line: SupplyChainBomLine, choice: CandidateChoice): string {
  const currentLabel = line.mpn || line.matchedRecord?.mpn || line.value;
  const partClassLabel = choice.offer.jlcpcbPartClass
    ? `JLCPCB ${choice.offer.jlcpcbPartClass} active part`
    : "active part";
  const parts: string[] = [];

  if (choice.risksEliminated.includes("obsolete_part")) {
    parts.push("replaces obsolete part");
  } else if (choice.risksEliminated.includes("unmatched_part")) {
    parts.push("resolves unmatched BOM part");
  } else if (choice.risksEliminated.includes("out_of_stock") || choice.risksEliminated.includes("insufficient_stock")) {
    parts.push("restores sufficient active stock");
  } else if (choice.risksEliminated.includes("nrnd_part")) {
    parts.push("replaces NRND part");
  }

  if (choice.feederFeeSavedUsd > 0) {
    parts.push(`eliminates $${choice.feederFeeSavedUsd.toFixed(2)} JLCPCB extended feeder fee`);
  } else if (line.selectedOffer?.jlcpcbPartClass === "extended" && choice.offer.jlcpcbPartClass === "basic") {
    parts.push("upgrades JLCPCB extended part to basic");
  }

  if (choice.savingsPerBuildUsd > 0) {
    parts.push(`saves $${choice.savingsPerBuildUsd.toFixed(2)} per build`);
  }

  const summary = parts.length > 0 ? parts.join(", ") : "improves manufacturability";
  return `Replaced '${currentLabel}' with ${partClassLabel} '${choice.record.mpn}' (${choice.offer.sku}): ${summary}.`;
}

function buildResidualFlagsForChoice(line: SupplyChainBomLine, choice: CandidateChoice): SupplyChainRiskFlag[] {
  const flags: SupplyChainRiskFlag[] = [];
  for (const code of choice.residualRiskCodes) {
    if (code === "single_source") {
      const dist = choice.record.offers[0]?.distributor ?? "unknown";
      flags.push({
        code: "single_source",
        severity: "warning",
        refDesList: [...line.refDesList],
        mpn: choice.record.mpn,
        message: `Recommended alternate '${choice.record.mpn}' (${line.refDesList.join(", ")}) is single-sourced (${dist}).`,
      });
    } else if (code === "extended_reel_fee") {
      flags.push({
        code: "extended_reel_fee",
        severity: "info",
        refDesList: [...line.refDesList],
        mpn: choice.record.mpn,
        message: `Recommended alternate '${choice.record.mpn}' (${line.refDesList.join(", ")}) uses JLCPCB Extended SKU '${choice.offer.sku}' ($${choice.feederFeeUsd.toFixed(2)} feeder fee).`,
      });
    }
  }
  return flags;
}

/**
 * Optimizes a KiCad board BOM for Design for Supply Chain (DFSC) by upgrading
 * JLCPCB Extended parts to Basic parts and replacing obsolete, NRND,
 * out-of-stock, and unmatched parts with active, in-stock drop-in alternates.
 */
export async function optimizeBomForManufacturing(
  input: string | KiCadBoard,
  options?: DfscOptimizeOptions,
): Promise<DfscOptimizationReport> {
  const rawBoardQty = options?.boardQuantity ?? DEFAULT_BOARD_QUANTITY;
  if (!Number.isFinite(rawBoardQty) || rawBoardQty < 1) {
    throw new RangeError(`Board quantity must be a positive integer, got ${String(rawBoardQty)}.`);
  }
  const boardQuantity = Math.floor(rawBoardQty);
  const extendedFeederFeeUsd = options?.extendedFeederFeeUsd ?? DEFAULT_EXTENDED_FEEDER_FEE_USD;
  const preferJlcpcbBasic = options?.preferJlcpcbBasic ?? true;

  const rawBreaks =
    options?.quantityBreaks && options.quantityBreaks.length > 0
      ? options.quantityBreaks
      : [...DEFAULT_QUANTITY_BREAKS];
  const qtySet = new Set<number>([boardQuantity]);
  for (const q of rawBreaks) {
    if (!Number.isFinite(q) || q < 1) {
      throw new RangeError(`Quantity break must be a positive integer, got ${String(q)}.`);
    }
    qtySet.add(Math.floor(q));
  }
  const allQuantities = [...qtySet].sort((a, b) => a - b);

  const hasCustomProviders = Boolean(options?.providers && options.providers.length > 0);
  const offlineFallbackProvider = new OfflineCatalogProvider(FULL_OFFLINE_CATALOG);
  const activeProviders: readonly DistributorProvider[] = hasCustomProviders
    ? options!.providers!
    : [offlineFallbackProvider];

  // Evaluate baseline supply-chain reports across all quantity breaks
  const baselineReports = await Promise.all(
    allQuantities.map((qty) =>
      enrichBoardBomWithSupplyChain(input, {
        quantity: qty,
        providers: [...activeProviders],
        extendedFeederFeeUsd,
      }),
    ),
  );

  const baselineByQtyMap = new Map<number, SupplyChainBomReport>();
  for (let i = 0; i < allQuantities.length; i++) {
    baselineByQtyMap.set(allQuantities[i]!, baselineReports[i]!);
  }
  const baselineReport = baselineByQtyMap.get(boardQuantity)!;

  // Find optimal alternates for risky or extended lines at primary boardQuantity
  const recommendations: DfscAlternateRecommendation[] = [];
  const chosenByLineNumber = new Map<number, CandidateChoice>();
  const mpnPatchMap: Record<string, string> = {};

  for (const line of baselineReport.lines) {
    const lineRisks = getLineRiskFlags(line, baselineReport.risks);
    if (!lineNeedsOptimization(line, lineRisks)) continue;

    const primaryResults = await queryProvidersForLine(line, activeProviders);
    const taggedPrimary: { record: DistributorPartRecord; fromExplicitAlternate: boolean }[] = [
      ...primaryResults.alternates.map((record) => ({ record, fromExplicitAlternate: true })),
      ...primaryResults.parametric.map((record) => ({ record, fromExplicitAlternate: false })),
    ];

    let bestChoice = evaluateCandidatesForLine(line, lineRisks, taggedPrimary, extendedFeederFeeUsd, preferJlcpcbBasic);

    // Fall back to built-in parametric JLCPCB Basic catalog if custom providers had no eligible alternate
    if (!bestChoice && hasCustomProviders) {
      const fallbackResults = await queryProvidersForLine(line, [offlineFallbackProvider]);
      const taggedFallback: { record: DistributorPartRecord; fromExplicitAlternate: boolean }[] = [
        ...fallbackResults.alternates.map((record) => ({ record, fromExplicitAlternate: true })),
        ...fallbackResults.parametric.map((record) => ({ record, fromExplicitAlternate: false })),
      ];
      bestChoice = evaluateCandidatesForLine(line, lineRisks, taggedFallback, extendedFeederFeeUsd, preferJlcpcbBasic);
    }

    if (!bestChoice) continue;

    chosenByLineNumber.set(line.lineNumber, bestChoice);
    for (const refDes of line.refDesList) {
      mpnPatchMap[refDes] = bestChoice.record.mpn;
    }

    recommendations.push({
      lineNumber: line.lineNumber,
      refDesList: [...line.refDesList],
      currentMpn: line.mpn || line.matchedRecord?.mpn || "",
      value: line.value,
      footprint: line.footprint,
      recommendedMpn: bestChoice.record.mpn,
      recommendedManufacturer: bestChoice.record.manufacturer,
      recommendedSku: bestChoice.offer.sku,
      recommendedPartClass: bestChoice.offer.jlcpcbPartClass ?? "unknown",
      currentUnitPriceUsd: line.unitPriceUsd,
      recommendedUnitPriceUsd: bestChoice.unitPriceUsd,
      feederFeeSavedUsd: bestChoice.feederFeeSavedUsd,
      savingsPerBuildUsd: bestChoice.savingsPerBuildUsd,
      risksEliminated: bestChoice.risksEliminated,
      reason: formatRecommendationReason(line, bestChoice),
    });
  }

  // Compute baseline vs optimized cost summaries across all quantity breaks
  const costSummaries: DfscQuantityCostSummary[] = [];

  for (const qty of allQuantities) {
    const baseAtQty = baselineByQtyMap.get(qty)!;
    let optimizedComponentCost = 0;
    let optimizedFeederFeesUsd = 0;
    const seenExtendedSkus = new Set<string>();

    for (const baseLine of baseAtQty.lines) {
      const choice = chosenByLineNumber.get(baseLine.lineNumber);
      if (choice) {
        const totalRequiredQty = baseLine.quantityPerBoard * qty;
        const unitPrice = computeUnitPriceAtQuantity(choice.offer, totalRequiredQty);
        const billableQty = Math.max(totalRequiredQty, choice.offer.moq, 1);
        optimizedComponentCost = roundUsd(optimizedComponentCost + billableQty * unitPrice);

        if (choice.offer.jlcpcbPartClass === "extended" && !seenExtendedSkus.has(choice.offer.sku)) {
          seenExtendedSkus.add(choice.offer.sku);
          optimizedFeederFeesUsd = roundUsd(optimizedFeederFeesUsd + extendedFeederFeeUsd);
        }
      } else {
        optimizedComponentCost = roundUsd(optimizedComponentCost + baseLine.totalLineCostUsd);
        if (
          baseLine.selectedOffer?.jlcpcbPartClass === "extended" &&
          !seenExtendedSkus.has(baseLine.selectedOffer.sku)
        ) {
          seenExtendedSkus.add(baseLine.selectedOffer.sku);
          optimizedFeederFeesUsd = roundUsd(optimizedFeederFeesUsd + extendedFeederFeeUsd);
        }
      }
    }

    const optimizedTotalCostUsd = roundUsd(optimizedComponentCost + optimizedFeederFeesUsd);
    const baselineTotalCostUsd = baseAtQty.totalBuildCostUsd;
    const baselineFeederFeesUsd = baseAtQty.extendedFeederFeesUsd;
    const savingsUsd = roundUsd(baselineTotalCostUsd - optimizedTotalCostUsd);

    costSummaries.push({
      quantity: qty,
      baselineTotalCostUsd,
      optimizedTotalCostUsd,
      baselineFeederFeesUsd,
      optimizedFeederFeesUsd,
      savingsUsd,
    });
  }

  const baselineCostByQty = costSummaries.map((s) => ({ ...s }));
  const optimizedCostByQty = costSummaries.map((s) => ({ ...s }));
  const primarySummary = costSummaries.find((s) => s.quantity === boardQuantity)!;
  const totalSavingsPrimaryQtyUsd = primarySummary.savingsUsd;

  // Compute unresolved risks & post-optimization metrics for dfscScore
  const unresolvedRisks: SupplyChainRiskFlag[] = [];
  let optimizedBasicCount = 0;
  let remainingExtendedCount = 0;
  let remainingUnmatchedCount = 0;

  for (const line of baselineReport.lines) {
    const choice = chosenByLineNumber.get(line.lineNumber);
    if (choice) {
      if (choice.offer.jlcpcbPartClass === "basic") optimizedBasicCount += 1;
      else if (choice.offer.jlcpcbPartClass === "extended") remainingExtendedCount += 1;
      unresolvedRisks.push(...buildResidualFlagsForChoice(line, choice));
    } else {
      if (line.status === "unmatched") remainingUnmatchedCount += 1;
      if (line.selectedOffer?.jlcpcbPartClass === "basic") optimizedBasicCount += 1;
      else if (line.selectedOffer?.jlcpcbPartClass === "extended") remainingExtendedCount += 1;

      const lineRisks = getLineRiskFlags(line, baselineReport.risks);
      for (const risk of lineRisks) {
        unresolvedRisks.push({
          ...risk,
          refDesList: [...risk.refDesList],
        });
      }
    }
  }

  const totalLines = baselineReport.lines.length;
  const basicRatio = totalLines > 0 ? optimizedBasicCount / totalLines : 1;
  const resolvedRisksCount = recommendations.reduce((sum, r) => sum + r.risksEliminated.length, 0);
  const unresolvedErrorCount = unresolvedRisks.filter((r) => r.severity === "error").length;
  const unresolvedWarningCount = unresolvedRisks.filter((r) => r.severity === "warning").length;

  const baseScore = Math.min(100, 75 + basicRatio * 25 + Math.min(5, resolvedRisksCount));
  const rawScore =
    baseScore -
    unresolvedErrorCount * 20 -
    unresolvedWarningCount * 8 -
    remainingUnmatchedCount * 10 -
    remainingExtendedCount * 3;
  const dfscScore = Math.max(0, Math.min(100, Math.round(rawScore)));

  return {
    boardQuantity,
    dfscScore,
    baselineReport,
    recommendations,
    mpnPatchMap,
    baselineCostByQty,
    optimizedCostByQty,
    totalSavingsPrimaryQtyUsd,
    unresolvedRisks,
  };
}
