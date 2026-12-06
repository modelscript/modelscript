// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Live Part-Search & Fab-Quote Connectors.
 *
 * Provides async live distributor adapters for LCSC/JLCPCB, DigiKey v4, and
 * Mouser v2, a parallel composite provider with offline catalog fallback,
 * rich part search/filtering over live or offline catalogs, and PCB/PCBA
 * fabrication quote estimation across JLCPCB, PCBWay, and OSH Park.
 */

import { parseKiCadBoard } from "./parser/kicad-parser.js";
import {
  BUILTIN_DISTRIBUTOR_CATALOG,
  OfflineCatalogProvider,
  enrichBoardBomWithSupplyChain,
  type DistributorOffer,
  type DistributorPartRecord,
  type DistributorProvider,
  type PartLifecycleStatus,
  type PriceBreak,
} from "./supply-chain.js";
import type { KiCadBoard } from "./types.js";

// ── Live Distributor Configurations ──

export interface LcscProviderConfig {
  endpointUrl?: string;
  apiKey?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface DigiKeyProviderConfig {
  accessToken?: string;
  clientId?: string;
  endpointUrl?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface MouserProviderConfig {
  apiKey?: string;
  endpointUrl?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface CompositeProviderOptions {
  fallbackToOffline?: boolean;
}

// ── Part Search Interfaces ──

export interface PartSearchQuery {
  query?: string;
  mpn?: string;
  value?: string;
  packageName?: string;
  inStockOnly?: boolean;
  jlcpcbBasicOnly?: boolean;
  maxUnitPriceUsd?: number;
  limit?: number;
}

export interface PartSearchResult {
  record: DistributorPartRecord;
  bestOffer?: DistributorOffer;
  unitPriceUsd?: number;
  totalStock: number;
  hasJlcpcbBasic: boolean;
  score: number;
}

// ── Fab Quote Interfaces ──

export type FabVendor = "jlcpcb" | "pcbway" | "oshpark";

export interface FabQuoteOptions {
  quantity?: number;
  surfaceFinish?: "HASL" | "LEAD_FREE_HASL" | "ENIG";
  thicknessMm?: number;
  solderMaskColor?: string;
  assembleSmt?: boolean;
  vendors?: FabVendor[];
  provider?: DistributorProvider;
  liveEndpointUrl?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface FabQuoteResult {
  vendor: FabVendor;
  available: boolean;
  reason?: string;
  pcbCostUsd: number;
  assemblySetupFeeUsd: number;
  componentBomCostUsd: number;
  extendedFeederFeeUsd: number;
  shippingEstimateUsd: number;
  totalCostUsd: number;
  unitCostUsd: number;
  leadTimeDays: number;
  currency: "USD";
  source: "heuristic" | "live_api";
}

export interface FabQuoteComparison {
  boardWidthMm: number;
  boardHeightMm: number;
  areaCm2: number;
  layerCount: number;
  quantity: number;
  quotes: FabQuoteResult[];
  cheapestVendor: FabVendor | null;
  fastestVendor: FabVendor | null;
}

// ── Shared Normalization Helpers ──

const DEFAULT_LCSC_ENDPOINT = "https://wmsc.lcsc.com/ftps/wm/product/search/list";
const DEFAULT_DIGIKEY_ENDPOINT = "https://api.digikey.com/products/v4/search/keyword";
const DEFAULT_MOUSER_ENDPOINT = "https://api.mouser.com/api/v2/search/keyword";

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined;
}

function asString(val: unknown): string | undefined {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return undefined;
}

function parseFiniteNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : fallback;
  }
  if (typeof val === "string") {
    const cleaned = val.replace(/[^0-9.+-]/g, "");
    if (!cleaned) return fallback;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function parseStockCount(val: unknown): number {
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0;
  }
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (!lower || lower === "none" || lower === "out of stock") return 0;
    const match = /([\d,]+)/.exec(val);
    if (!match?.[1]) return 0;
    const n = Number.parseInt(match[1].replace(/,/g, ""), 10);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }
  return 0;
}

function parseMoney(val: unknown): number | undefined {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? val : undefined;
  }
  if (typeof val === "string") {
    const cleaned = val.replace(/[$,\s€£¥]/g, "").trim();
    if (!cleaned) return undefined;
    const n = Number.parseFloat(cleaned);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

function normalizeLifecycle(raw: unknown): PartLifecycleStatus {
  const s = asString(raw)?.toLowerCase() ?? "";
  if (!s) return "active";
  if (s.includes("obsolete") || s.includes("discontinued") || s.includes("eol") || s.includes("end of life")) {
    return "obsolete";
  }
  if (s.includes("nrnd") || s.includes("not recommended") || s.includes("not for new") || s.includes("last time buy")) {
    return "nrnd";
  }
  if (s.includes("active") || s.includes("normal") || s.includes("new product") || s.includes("production")) {
    return "active";
  }
  if (s.includes("unknown")) return "unknown";
  return "active";
}

function normalizeRohs(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  const s = asString(raw)?.toLowerCase() ?? "";
  if (!s) return true;
  if (s === "false" || s === "no" || s === "0" || s.includes("non-rohs") || s.includes("non-compliant")) {
    return false;
  }
  return true;
}

function normalizeMpnKey(raw: string): string {
  return raw.trim().toUpperCase();
}

function roundUsd2(amount: number): number {
  return Math.round(amount * 100) / 100;
}

function roundUsd6(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

function buildSearchKeyword(query: { mpn?: string; value?: string; footprint?: string }): string {
  const parts: string[] = [];
  if (query.mpn?.trim()) parts.push(query.mpn.trim());
  if (query.value?.trim()) parts.push(query.value.trim());
  if (query.footprint?.trim() && parts.length === 0) parts.push(query.footprint.trim());
  return parts.join(" ").trim();
}

function normalizePriceBreaks(rawList: unknown, fallbackUnitPrice?: unknown): PriceBreak[] {
  const breaks: PriceBreak[] = [];
  if (Array.isArray(rawList)) {
    for (const entry of rawList) {
      const obj = asRecord(entry);
      if (!obj) continue;
      const minQty = Math.max(
        1,
        Math.floor(
          parseFiniteNumber(
            obj["minQty"] ?? obj["BreakQuantity"] ?? obj["Quantity"] ?? obj["ladder"] ?? obj["startNumber"] ?? 1,
            1,
          ),
        ),
      );
      const unitPrice = parseMoney(
        obj["unitPriceUsd"] ??
          obj["UnitPrice"] ??
          obj["Price"] ??
          obj["usdPrice"] ??
          obj["productPrice"] ??
          obj["currencyPrice"] ??
          obj["price"],
      );
      if (unitPrice !== undefined) {
        breaks.push({ minQty, unitPriceUsd: unitPrice });
      }
    }
  }
  if (breaks.length === 0) {
    const single = parseMoney(fallbackUnitPrice);
    if (single !== undefined) {
      breaks.push({ minQty: 1, unitPriceUsd: single });
    }
  }
  breaks.sort((a, b) => a.minQty - b.minQty);
  return breaks;
}

function isNormalizedDistributorRecord(val: unknown): val is DistributorPartRecord {
  const obj = asRecord(val);
  return Boolean(obj && typeof obj["mpn"] === "string" && Array.isArray(obj["offers"]));
}

function extractOfferUnitPriceAtQty(offer: DistributorOffer, qty = 1): number | undefined {
  if (offer.priceBreaks.length === 0) return undefined;
  const sorted = [...offer.priceBreaks].sort((a, b) => a.minQty - b.minQty);
  let chosen = sorted[0]!;
  const effectiveQty = Math.max(1, qty, offer.moq);
  for (const pb of sorted) {
    if (pb.minQty <= effectiveQty) {
      chosen = pb;
    } else {
      break;
    }
  }
  return chosen.unitPriceUsd;
}

// ── 1. LCSC / JLCPCB Live Provider ──

function normalizeLcscPartClass(item: Record<string, unknown>): "basic" | "extended" {
  const rawClass = asString(
    item["jlcpcbPartClass"] ?? item["componentLibraryType"] ?? item["libraryType"] ?? item["partClass"],
  )?.toLowerCase();
  if (rawClass === "basic" || rawClass === "base") return "basic";
  if (rawClass === "extended" || rawClass === "expand") return "extended";
  if (item["isBasic"] === true || item["isPreprocess"] === true) return "basic";
  return "extended";
}

function extractLcscList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];

  const result = asRecord(root["result"]);
  if (result) {
    if (Array.isArray(result["productList"])) return result["productList"];
    if (Array.isArray(result["dataList"])) return result["dataList"];
    if (Array.isArray(result["list"])) return result["list"];
    if (Array.isArray(result["records"])) return result["records"];
  }

  const data = asRecord(root["data"]);
  if (data) {
    if (Array.isArray(data["list"])) return data["list"];
    if (Array.isArray(data["productList"])) return data["productList"];
    if (Array.isArray(data["records"])) return data["records"];
    const pageInfo = asRecord(data["componentPageInfo"]);
    if (pageInfo && Array.isArray(pageInfo["list"])) return pageInfo["list"];
  }

  for (const key of ["productList", "records", "results", "parts", "list"]) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  return [];
}

function normalizeLcscItem(raw: unknown): DistributorPartRecord | undefined {
  if (isNormalizedDistributorRecord(raw)) {
    return {
      ...raw,
      lifecycle: normalizeLifecycle(raw.lifecycle),
      offers: raw.offers.map((o) => ({
        ...o,
        jlcpcbPartClass: o.jlcpcbPartClass ?? "extended",
      })),
    };
  }
  const item = asRecord(raw);
  if (!item) return undefined;

  const sku = asString(item["productCode"] ?? item["componentCode"] ?? item["lcscPart"] ?? item["sku"]) ?? "";
  const mpn =
    asString(
      item["productModel"] ??
        item["componentModelEn"] ??
        item["mpn"] ??
        item["model"] ??
        item["manufacturerPartNumber"],
    ) ?? sku;
  if (!mpn) return undefined;

  const manufacturer =
    asString(item["brandNameEn"] ?? item["componentBrandEn"] ?? item["brandName"] ?? item["manufacturer"]) ?? "Unknown";
  const packageName = asString(
    item["encapStandard"] ?? item["componentSpecificationEn"] ?? item["packageName"] ?? item["package"],
  );
  const description =
    asString(item["productIntroEn"] ?? item["describe"] ?? item["componentName"] ?? item["description"]) ?? "";
  const value = asString(item["value"] ?? item["componentValue"]);
  const stock = parseStockCount(item["stockNumber"] ?? item["stockCount"] ?? item["stock"] ?? item["quantity"] ?? 0);
  const moq = Math.max(
    1,
    Math.floor(parseFiniteNumber(item["minBuyNumber"] ?? item["minPurchaseNum"] ?? item["moq"] ?? 1, 1)),
  );
  const priceBreaks = normalizePriceBreaks(
    item["productPriceList"] ?? item["componentPrices"] ?? item["priceBreaks"] ?? item["prices"],
    item["unitPriceUsd"] ?? item["usdPrice"] ?? item["productPrice"] ?? item["price"],
  );
  const rohs = normalizeRohs(item["isRohs"] ?? item["rohs"] ?? item["rohsStatus"]);
  const productUrl =
    asString(item["productUrl"] ?? item["url"]) ??
    (sku ? `https://www.lcsc.com/product-detail/${encodeURIComponent(sku)}.html` : undefined);
  const lifecycle = normalizeLifecycle(item["lifecycle"] ?? item["productStatus"] ?? item["status"]);

  const offer: DistributorOffer = {
    distributor: "lcsc",
    sku: sku || mpn,
    stock,
    moq,
    jlcpcbPartClass: normalizeLcscPartClass(item),
    priceBreaks,
    rohs,
  };
  if (productUrl !== undefined) offer.productUrl = productUrl;

  const record: DistributorPartRecord = {
    mpn,
    manufacturer,
    description,
    lifecycle,
    offers: [offer],
  };
  if (value !== undefined) record.value = value;
  if (packageName !== undefined) record.packageName = packageName;
  return record;
}

/**
 * Creates a live LCSC / JLCPCB JSON search `DistributorProvider`.
 */
export function createLcscProvider(config?: LcscProviderConfig): DistributorProvider {
  const endpointUrl = config?.endpointUrl ?? DEFAULT_LCSC_ENDPOINT;
  const fetcher = config?.fetcher ?? globalThis.fetch;

  return {
    name: "lcsc",
    async lookupPart(query): Promise<DistributorPartRecord[]> {
      if (typeof fetcher !== "function") {
        throw new Error("LCSC provider requires fetch() support or a custom fetcher.");
      }

      const keyword = buildSearchKeyword(query);
      if (!keyword) return [];

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (config?.apiKey) {
        headers["Authorization"] = `Bearer ${config.apiKey}`;
        headers["x-api-key"] = config.apiKey;
      }

      const bodyPayload: Record<string, unknown> = {
        keyword,
        currentPage: 1,
        pageSize: 25,
      };
      if (query.mpn) bodyPayload["mpn"] = query.mpn;
      if (query.value) bodyPayload["value"] = query.value;
      if (query.footprint) bodyPayload["footprint"] = query.footprint;

      let response = await fetcher(endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
      });

      if (response.status === 405) {
        const url = new URL(endpointUrl);
        url.searchParams.set("keyword", keyword);
        if (query.mpn) url.searchParams.set("mpn", query.mpn);
        if (query.value) url.searchParams.set("value", query.value);
        if (query.footprint) url.searchParams.set("footprint", query.footprint);
        response = await fetcher(url.toString(), {
          method: "GET",
          headers: { Accept: "application/json", ...(config?.apiKey ? { "x-api-key": config.apiKey } : {}) },
        });
      }

      if (response.status === 404) return [];
      if (!response.ok) {
        throw new Error(`LCSC lookup failed with HTTP ${response.status} ${response.statusText}`.trim());
      }

      const payload: unknown = await response.json();
      const items = extractLcscList(payload);
      const out: DistributorPartRecord[] = [];
      for (const item of items) {
        const normalized = normalizeLcscItem(item);
        if (normalized) out.push(normalized);
      }
      return out;
    },
  };
}

// ── 2. DigiKey Product Information v4 Provider ──

function extractDigiKeyPackage(item: Record<string, unknown>): string | undefined {
  const direct = asString(item["packageName"] ?? item["Package"]);
  if (direct) return direct;
  const params = item["Parameters"];
  if (!Array.isArray(params)) return undefined;
  for (const p of params) {
    const pObj = asRecord(p);
    if (!pObj) continue;
    const name = asString(pObj["ParameterText"] ?? pObj["Parameter"])?.toLowerCase() ?? "";
    if (name.includes("package") || name.includes("case")) {
      const val = asString(pObj["ValueText"] ?? pObj["Value"]);
      if (val) return val;
    }
  }
  return undefined;
}

function extractDigiKeyProducts(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];

  const combined: unknown[] = [];
  if (Array.isArray(root["ExactMatches"])) combined.push(...(root["ExactMatches"] as unknown[]));
  if (Array.isArray(root["Products"])) combined.push(...(root["Products"] as unknown[]));
  if (combined.length > 0) return combined;

  for (const key of ["products", "records", "results", "parts"]) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  return [];
}

function normalizeDigiKeyItem(raw: unknown): DistributorPartRecord | undefined {
  if (isNormalizedDistributorRecord(raw)) {
    return {
      ...raw,
      lifecycle: normalizeLifecycle(raw.lifecycle),
    };
  }
  const item = asRecord(raw);
  if (!item) return undefined;

  const mpn = asString(item["ManufacturerProductNumber"] ?? item["manufacturerPartNumber"] ?? item["mpn"]);
  if (!mpn) return undefined;

  const mfrObj = asRecord(item["Manufacturer"]);
  const manufacturer = asString(mfrObj?.["Name"] ?? item["Manufacturer"] ?? item["manufacturer"]) ?? "Unknown";

  const descObj = asRecord(item["Description"]);
  const description =
    asString(descObj?.["ProductDescription"] ?? descObj?.["DetailedDescription"] ?? item["description"]) ?? "";

  const statusObj = asRecord(item["ProductStatus"]);
  const lifecycle = normalizeLifecycle(statusObj?.["Status"] ?? item["ProductStatus"] ?? item["lifecycle"]);

  const classObj = asRecord(item["Classifications"]);
  const rohs = normalizeRohs(classObj?.["RohsStatus"] ?? item["RohsStatus"] ?? item["rohs"]);
  const productUrl = asString(item["ProductUrl"] ?? item["productUrl"]);
  const packageName = extractDigiKeyPackage(item);
  const topStock = parseStockCount(item["QuantityAvailable"] ?? item["stock"] ?? 0);

  const offers: DistributorOffer[] = [];
  const variations = item["ProductVariations"];
  if (Array.isArray(variations) && variations.length > 0) {
    const seenSkus = new Set<string>();
    for (const v of variations) {
      const vObj = asRecord(v);
      if (!vObj) continue;
      const sku = asString(vObj["DigiKeyProductNumber"] ?? vObj["sku"]) ?? mpn;
      if (seenSkus.has(sku)) continue;
      seenSkus.add(sku);
      const stock = parseStockCount(vObj["QuantityAvailableforPackageType"] ?? item["QuantityAvailable"] ?? 0);
      const moq = Math.max(1, Math.floor(parseFiniteNumber(vObj["MinimumOrderQuantity"] ?? 1, 1)));
      const priceBreaks = normalizePriceBreaks(
        vObj["StandardPricing"] ?? vObj["priceBreaks"],
        vObj["UnitPrice"] ?? item["UnitPrice"],
      );
      const offer: DistributorOffer = {
        distributor: "digikey",
        sku,
        stock,
        moq,
        priceBreaks,
        rohs,
      };
      if (productUrl !== undefined) offer.productUrl = productUrl;
      offers.push(offer);
    }
  }

  if (offers.length === 0) {
    const sku = asString(item["DigiKeyPartNumber"] ?? item["DigiKeyProductNumber"] ?? item["sku"]) ?? mpn;
    const moq = Math.max(1, Math.floor(parseFiniteNumber(item["MinimumOrderQuantity"] ?? item["moq"] ?? 1, 1)));
    const priceBreaks = normalizePriceBreaks(
      item["StandardPricing"] ?? item["priceBreaks"],
      item["UnitPrice"] ?? item["unitPriceUsd"],
    );
    const offer: DistributorOffer = {
      distributor: "digikey",
      sku,
      stock: topStock,
      moq,
      priceBreaks,
      rohs,
    };
    if (productUrl !== undefined) offer.productUrl = productUrl;
    offers.push(offer);
  }

  const record: DistributorPartRecord = {
    mpn,
    manufacturer,
    description,
    lifecycle,
    offers,
  };
  if (packageName !== undefined) record.packageName = packageName;
  const val = asString(item["value"]);
  if (val !== undefined) record.value = val;
  return record;
}

/**
 * Creates a live DigiKey Product Information v4 `DistributorProvider`.
 */
export function createDigiKeyProvider(config?: DigiKeyProviderConfig): DistributorProvider {
  const endpointUrl = config?.endpointUrl ?? DEFAULT_DIGIKEY_ENDPOINT;
  const fetcher = config?.fetcher ?? globalThis.fetch;

  return {
    name: "digikey",
    async lookupPart(query): Promise<DistributorPartRecord[]> {
      if (!config?.accessToken && !config?.endpointUrl && !config?.fetcher) {
        throw new Error("DigiKey provider requires an accessToken (and clientId) or a custom endpointUrl/fetcher.");
      }
      if (typeof fetcher !== "function") {
        throw new Error("DigiKey provider requires fetch() support or a custom fetcher.");
      }

      const keyword = buildSearchKeyword(query);
      if (!keyword) return [];

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (config?.accessToken) {
        headers["Authorization"] = `Bearer ${config.accessToken}`;
      }
      if (config?.clientId) {
        headers["X-DIGIKEY-Client-Id"] = config.clientId;
      }

      const response = await fetcher(endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          Keywords: keyword,
          Limit: 25,
          Offset: 0,
        }),
      });

      if (response.status === 404) return [];
      if (!response.ok) {
        throw new Error(`DigiKey lookup failed with HTTP ${response.status} ${response.statusText}`.trim());
      }

      const payload: unknown = await response.json();
      const items = extractDigiKeyProducts(payload);
      const out: DistributorPartRecord[] = [];
      for (const item of items) {
        const normalized = normalizeDigiKeyItem(item);
        if (normalized) out.push(normalized);
      }
      return out;
    },
  };
}

// ── 3. Mouser Search API v2 Provider ──

function extractMouserPackage(item: Record<string, unknown>): string | undefined {
  const direct = asString(item["packageName"] ?? item["Package"]);
  if (direct) return direct;
  const attrs = item["ProductAttributes"];
  if (!Array.isArray(attrs)) return undefined;
  for (const attr of attrs) {
    const aObj = asRecord(attr);
    if (!aObj) continue;
    const name = asString(aObj["AttributeName"])?.toLowerCase() ?? "";
    if (name.includes("package") || name.includes("case")) {
      const val = asString(aObj["AttributeValue"]);
      if (val) return val;
    }
  }
  return undefined;
}

function extractMouserParts(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];

  const searchResults = asRecord(root["SearchResults"]);
  if (searchResults && Array.isArray(searchResults["Parts"])) {
    return searchResults["Parts"] as unknown[];
  }

  for (const key of ["Parts", "parts", "records", "results"]) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  return [];
}

function normalizeMouserItem(raw: unknown): DistributorPartRecord | undefined {
  if (isNormalizedDistributorRecord(raw)) {
    return {
      ...raw,
      lifecycle: normalizeLifecycle(raw.lifecycle),
    };
  }
  const item = asRecord(raw);
  if (!item) return undefined;

  const mpn = asString(item["ManufacturerPartNumber"] ?? item["manufacturerPartNumber"] ?? item["mpn"]);
  if (!mpn) return undefined;

  const manufacturer = asString(item["Manufacturer"] ?? item["manufacturer"]) ?? "Unknown";
  const description = asString(item["Description"] ?? item["description"]) ?? "";
  const sku = asString(item["MouserPartNumber"] ?? item["mouserPartNumber"] ?? item["sku"]) ?? mpn;
  const stock = parseStockCount(item["AvailabilityInStock"] ?? item["Availability"] ?? item["stock"] ?? 0);
  const moq = Math.max(1, Math.floor(parseFiniteNumber(item["Min"] ?? item["moq"] ?? 1, 1)));
  const priceBreaks = normalizePriceBreaks(
    item["PriceBreaks"] ?? item["priceBreaks"],
    item["UnitPrice"] ?? item["unitPriceUsd"],
  );
  const rohs = normalizeRohs(item["ROHSStatus"] ?? item["RohsStatus"] ?? item["rohs"]);
  const productUrl = asString(item["ProductDetailUrl"] ?? item["productUrl"]);
  const lifecycle = normalizeLifecycle(item["LifecycleStatus"] ?? item["lifecycle"]);
  const packageName = extractMouserPackage(item);

  const offer: DistributorOffer = {
    distributor: "mouser",
    sku,
    stock,
    moq,
    priceBreaks,
    rohs,
  };
  if (productUrl !== undefined) offer.productUrl = productUrl;

  const record: DistributorPartRecord = {
    mpn,
    manufacturer,
    description,
    lifecycle,
    offers: [offer],
  };
  if (packageName !== undefined) record.packageName = packageName;
  const val = asString(item["value"]);
  if (val !== undefined) record.value = val;
  return record;
}

/**
 * Creates a live Mouser Search API v2 `DistributorProvider`.
 */
export function createMouserProvider(config?: MouserProviderConfig): DistributorProvider {
  const baseEndpoint = config?.endpointUrl ?? DEFAULT_MOUSER_ENDPOINT;
  const fetcher = config?.fetcher ?? globalThis.fetch;

  return {
    name: "mouser",
    async lookupPart(query): Promise<DistributorPartRecord[]> {
      if (!config?.apiKey && !config?.endpointUrl && !config?.fetcher) {
        throw new Error("Mouser provider requires an apiKey or a custom endpointUrl/fetcher.");
      }
      if (typeof fetcher !== "function") {
        throw new Error("Mouser provider requires fetch() support or a custom fetcher.");
      }

      const keyword = buildSearchKeyword(query);
      if (!keyword) return [];

      const url = new URL(baseEndpoint);
      if (config?.apiKey && !url.searchParams.has("apiKey")) {
        url.searchParams.set("apiKey", config.apiKey);
      }

      const isPartSearch = url.pathname.toLowerCase().includes("partnumber") && Boolean(query.mpn);
      const bodyPayload = isPartSearch
        ? { SearchByPartRequest: { mouserPartNumber: query.mpn } }
        : {
            SearchByKeywordRequest: {
              keyword,
              records: 25,
              startingRecord: 0,
              searchOptions: "None",
            },
          };

      const response = await fetcher(url.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(bodyPayload),
      });

      if (response.status === 404) return [];
      if (!response.ok) {
        throw new Error(`Mouser lookup failed with HTTP ${response.status} ${response.statusText}`.trim());
      }

      const payload: unknown = await response.json();
      const items = extractMouserParts(payload);
      const out: DistributorPartRecord[] = [];
      for (const item of items) {
        const normalized = normalizeMouserItem(item);
        if (normalized) out.push(normalized);
      }
      return out;
    },
  };
}

// ── 4. Composite Distributor Provider ──

function lifecycleRank(status: PartLifecycleStatus): number {
  switch (status) {
    case "active":
      return 0;
    case "nrnd":
      return 1;
    case "unknown":
      return 2;
    case "obsolete":
      return 3;
  }
}

function mergeRecordsByMpn(records: readonly DistributorPartRecord[], targetMpn?: string): DistributorPartRecord[] {
  const byMpn = new Map<string, DistributorPartRecord>();
  const seenOfferKeysByMpn = new Map<string, Set<string>>();

  for (const rec of records) {
    const key = normalizeMpnKey(rec.mpn);
    if (!key) continue;

    let existing = byMpn.get(key);
    if (!existing) {
      const seenOffers = new Set<string>();
      const offers: DistributorOffer[] = [];
      for (const offer of rec.offers) {
        const oKey = `${offer.distributor}:${offer.sku}`;
        if (!seenOffers.has(oKey)) {
          seenOffers.add(oKey);
          offers.push(offer);
        }
      }
      const cloned: DistributorPartRecord = {
        mpn: rec.mpn,
        manufacturer: rec.manufacturer,
        description: rec.description,
        lifecycle: rec.lifecycle,
        offers,
      };
      if (rec.value !== undefined) cloned.value = rec.value;
      if (rec.packageName !== undefined) cloned.packageName = rec.packageName;
      if (rec.alternates && rec.alternates.length > 0) cloned.alternates = [...rec.alternates];
      byMpn.set(key, cloned);
      seenOfferKeysByMpn.set(key, seenOffers);
    } else {
      const seenOffers = seenOfferKeysByMpn.get(key)!;
      for (const offer of rec.offers) {
        const oKey = `${offer.distributor}:${offer.sku}`;
        if (!seenOffers.has(oKey)) {
          seenOffers.add(oKey);
          existing.offers.push(offer);
        }
      }
      if (!existing.value && rec.value) existing.value = rec.value;
      if (!existing.packageName && rec.packageName) existing.packageName = rec.packageName;
      if (!existing.description && rec.description) existing.description = rec.description;
      if ((existing.manufacturer === "Unknown" || !existing.manufacturer) && rec.manufacturer !== "Unknown") {
        existing.manufacturer = rec.manufacturer;
      }
      if (lifecycleRank(rec.lifecycle) < lifecycleRank(existing.lifecycle)) {
        existing.lifecycle = rec.lifecycle;
      }
      if (rec.alternates && rec.alternates.length > 0) {
        const altSet = new Set([...(existing.alternates ?? []), ...rec.alternates]);
        existing.alternates = [...altSet];
      }
    }
  }

  const targetKey = targetMpn ? normalizeMpnKey(targetMpn) : "";
  const merged = [...byMpn.values()];

  merged.sort((a, b) => {
    if (targetKey) {
      const aExact = normalizeMpnKey(a.mpn) === targetKey ? 0 : 1;
      const bExact = normalizeMpnKey(b.mpn) === targetKey ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
    }

    const lcDiff = lifecycleRank(a.lifecycle) - lifecycleRank(b.lifecycle);
    if (lcDiff !== 0) return lcDiff;

    const aStock = a.offers.reduce((s, o) => s + Math.max(0, o.stock), 0);
    const bStock = b.offers.reduce((s, o) => s + Math.max(0, o.stock), 0);
    const aHasStock = aStock > 0 ? 0 : 1;
    const bHasStock = bStock > 0 ? 0 : 1;
    if (aHasStock !== bHasStock) return aHasStock - bHasStock;

    if (b.offers.length !== a.offers.length) return b.offers.length - a.offers.length;

    const aMinPrice = Math.min(
      ...a.offers.map((o) => extractOfferUnitPriceAtQty(o, 1) ?? Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
    );
    const bMinPrice = Math.min(
      ...b.offers.map((o) => extractOfferUnitPriceAtQty(o, 1) ?? Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
    );
    if (Math.abs(aMinPrice - bMinPrice) > 1e-9) return aMinPrice - bMinPrice;

    return bStock - aStock;
  });

  return merged;
}

/**
 * Combines multiple `DistributorProvider` instances in parallel via
 * `Promise.allSettled`, merges offers by normalized MPN, gracefully ignores
 * failing providers, and optionally falls back to `OfflineCatalogProvider`.
 */
export function createCompositeDistributorProvider(
  providers: readonly DistributorProvider[],
  options?: CompositeProviderOptions,
): DistributorProvider {
  const fallbackToOffline = options?.fallbackToOffline !== false;
  const offlineProvider = new OfflineCatalogProvider();

  return {
    name: "composite",
    async lookupPart(query): Promise<DistributorPartRecord[]> {
      const settled = await Promise.allSettled(providers.map((p) => Promise.resolve(p.lookupPart(query))));
      const collected: DistributorPartRecord[] = [];
      for (const outcome of settled) {
        if (outcome.status === "fulfilled" && Array.isArray(outcome.value)) {
          collected.push(...outcome.value);
        }
      }

      if (collected.length === 0 && fallbackToOffline) {
        const offlineMatches = offlineProvider.lookupPart(query);
        collected.push(...offlineMatches);
      }

      return mergeRecordsByMpn(collected, query.mpn);
    },
  };
}

// ── 5. Part Search Engine (Offline + Live) ──

const SEARCH_SYNONYMS: Record<string, readonly string[]> = {
  ldo: ["ldo", "reg linear", "linear", "ams1117", "ap2112"],
  regulator: ["regulator", "reg", "buck", "boost", "ldo", "linear"],
  buck: ["buck", "step-down", "tps62130"],
  resistor: ["resistor", "res", "ohm"],
  res: ["res", "resistor", "ohm"],
  capacitor: ["capacitor", "cap", "cer", "mlcc"],
  cap: ["cap", "capacitor", "cer", "mlcc"],
  "usb-c": ["usb-c", "type-c", "usbc"],
  usbc: ["usb-c", "type-c", "usbc"],
  "type-c": ["type-c", "usb-c", "usbc"],
  crystal: ["crystal", "xtal", "mhz"],
  xtal: ["crystal", "xtal", "mhz"],
  opamp: ["opamp", "lm358"],
  mosfet: ["mosfet", "2n7002"],
  fet: ["mosfet", "2n7002"],
  mcu: ["mcu", "stm32", "esp32"],
  wifi: ["wifi", "esp32"],
  ble: ["ble", "esp32"],
  can: ["can", "tcan", "transceiver"],
};

function normalizeSearchValueToken(token: string): string {
  let s = token
    .trim()
    .toLowerCase()
    .replace(/ω|ohms?|ohm/g, "")
    .replace(/µ|μ/g, "u")
    .replace(/\s+/g, "");
  if (/^\d+r$/.test(s)) s = s.slice(0, -1);
  if (/^\d+k\d+$/.test(s)) {
    const [w, f] = s.split("k");
    s = `${w}.${f}k`;
  }
  const valueAliases: Record<string, string> = {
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
    "4k7": "4.7k",
    "5k1": "5.1k",
  };
  return valueAliases[s] ?? s;
}

function buildRecordSearchCorpus(rec: DistributorPartRecord): string {
  const fields: string[] = [
    rec.mpn,
    rec.manufacturer,
    rec.value ?? "",
    rec.value ? normalizeSearchValueToken(rec.value) : "",
    rec.packageName ?? "",
    rec.description,
    ...rec.offers.map((o) => o.sku),
    ...rec.offers.map((o) => o.distributor),
    ...rec.offers.map((o) => o.jlcpcbPartClass ?? ""),
  ];
  return fields.join(" ").toLowerCase();
}

function tokenMatchesCorpus(token: string, corpus: string, rec: DistributorPartRecord): boolean {
  const lower = token.toLowerCase();
  if (corpus.includes(lower)) return true;

  const normToken = normalizeSearchValueToken(lower);
  if (normToken && corpus.includes(normToken)) return true;

  if (rec.value && normalizeSearchValueToken(rec.value) === normToken) return true;

  const syns = SEARCH_SYNONYMS[lower];
  if (syns) {
    for (const syn of syns) {
      if (corpus.includes(syn)) return true;
    }
  }
  return false;
}

function matchesPackageFilter(rec: DistributorPartRecord, targetPkg: string): boolean {
  const normTarget = targetPkg.trim().toUpperCase();
  const compactTarget = normTarget.replace(/[^A-Z0-9]/g, "");
  if (!normTarget) return true;

  if (rec.packageName) {
    const normRec = rec.packageName.trim().toUpperCase();
    const compactRec = normRec.replace(/[^A-Z0-9]/g, "");
    if (normRec === normTarget || compactRec === compactTarget) return true;
    // Allow matching e.g. "Resistor_SMD:R_0603_1608Metric" against "0603"
    const escapedRec = normRec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^A-Z0-9])${escapedRec}([^A-Z0-9]|$)`).test(normTarget)) return true;
    return false;
  }

  const descUpper = rec.description.toUpperCase();
  const escapedTarget = normTarget.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Z0-9])${escapedTarget}([^A-Z0-9]|$)`).test(descUpper);
}

function selectSearchBestOffer(record: DistributorPartRecord, jlcpcbBasicOnly: boolean): DistributorOffer | undefined {
  const candidates = jlcpcbBasicOnly ? record.offers.filter((o) => o.jlcpcbPartClass === "basic") : [...record.offers];
  if (candidates.length === 0) return undefined;

  const sorted = [...candidates].sort((a, b) => {
    const aStocked = a.stock > 0 ? 0 : 1;
    const bStocked = b.stock > 0 ? 0 : 1;
    if (aStocked !== bStocked) return aStocked - bStocked;

    const aPrice = extractOfferUnitPriceAtQty(a, 1) ?? Number.POSITIVE_INFINITY;
    const bPrice = extractOfferUnitPriceAtQty(b, 1) ?? Number.POSITIVE_INFINITY;
    if (Math.abs(aPrice - bPrice) > 1e-9) return aPrice - bPrice;

    return b.stock - a.stock;
  });

  return sorted[0];
}

function computeSearchScore(
  record: DistributorPartRecord,
  query: PartSearchQuery,
  tokens: readonly string[],
  bestOffer: DistributorOffer | undefined,
  unitPriceUsd: number | undefined,
  totalStock: number,
  hasJlcpcbBasic: boolean,
): number {
  let score = 0;

  if (query.mpn) {
    const qMpn = normalizeMpnKey(query.mpn);
    const rMpn = normalizeMpnKey(record.mpn);
    if (rMpn === qMpn) score += 100;
    else if (rMpn.includes(qMpn)) score += 60;
  }

  if (query.value && record.value) {
    const qVal = normalizeSearchValueToken(query.value);
    const rVal = normalizeSearchValueToken(record.value);
    if (rVal === qVal) score += 50;
  }

  if (query.packageName && record.packageName) {
    if (record.packageName.trim().toUpperCase() === query.packageName.trim().toUpperCase()) {
      score += 35;
    }
  }

  for (const t of tokens) {
    const tl = t.toLowerCase();
    if (record.mpn.toLowerCase() === tl) score += 60;
    else if (record.mpn.toLowerCase().includes(tl)) score += 25;
    if (record.value && normalizeSearchValueToken(record.value) === normalizeSearchValueToken(tl)) score += 25;
    if (record.packageName && record.packageName.toLowerCase() === tl) score += 20;
    if (record.description.toLowerCase().includes(tl)) score += 10;
  }

  if (record.lifecycle === "active") score += 20;
  else if (record.lifecycle === "nrnd") score += 5;
  else if (record.lifecycle === "obsolete") score -= 30;

  if (totalStock > 0) score += Math.min(20, Math.log10(totalStock + 1) * 3);
  else score -= 25;

  if (hasJlcpcbBasic) score += 10;
  if (bestOffer && unitPriceUsd !== undefined) {
    score += Math.max(0, 10 - Math.min(10, unitPriceUsd));
  }

  return Math.round(score * 100) / 100;
}

/**
 * Searches parts across either the built-in offline catalog (supporting free-text
 * multi-token queries such as `"10k 0603"`, `"esp32"`, `"usb-c"`, `"ldo 3.3v"`)
 * or any live/composite `DistributorProvider`, with stock, JLCPCB Basic, package,
 * and unit-price filtering.
 */
export async function searchParts(query: PartSearchQuery, provider?: DistributorProvider): Promise<PartSearchResult[]> {
  const activeProvider = provider ?? new OfflineCatalogProvider();
  const isOffline = activeProvider instanceof OfflineCatalogProvider;

  let candidates: DistributorPartRecord[];
  if (isOffline) {
    const internalCatalog = (activeProvider as unknown as { catalog?: ReadonlyArray<DistributorPartRecord> }).catalog;
    candidates = [...(internalCatalog ?? BUILTIN_DISTRIBUTOR_CATALOG)];
  } else {
    const lookupQuery: { mpn?: string; value?: string; footprint?: string } = {};
    if (query.mpn?.trim()) lookupQuery.mpn = query.mpn.trim();
    if (query.value?.trim()) lookupQuery.value = query.value.trim();
    else if (query.query?.trim() && !query.mpn?.trim()) lookupQuery.value = query.query.trim();
    if (query.packageName?.trim()) lookupQuery.footprint = query.packageName.trim();

    if (!lookupQuery.mpn && !lookupQuery.value && !lookupQuery.footprint) {
      candidates = [...BUILTIN_DISTRIBUTOR_CATALOG];
    } else {
      candidates = await Promise.resolve(activeProvider.lookupPart(lookupQuery));
    }
  }

  const tokens = (query.query ?? "")
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const results: PartSearchResult[] = [];
  for (const record of candidates) {
    if (query.mpn?.trim()) {
      const target = normalizeMpnKey(query.mpn);
      const recMpn = normalizeMpnKey(record.mpn);
      if (recMpn !== target && !recMpn.includes(target)) continue;
    }

    if (query.value?.trim()) {
      const targetVal = normalizeSearchValueToken(query.value);
      const recVal = record.value ? normalizeSearchValueToken(record.value) : "";
      const recMpnVal = normalizeSearchValueToken(record.mpn);
      if (recVal !== targetVal && recMpnVal !== targetVal && !record.description.toLowerCase().includes(targetVal)) {
        continue;
      }
    }

    if (query.packageName?.trim() && !matchesPackageFilter(record, query.packageName)) {
      continue;
    }

    if (tokens.length > 0) {
      const corpus = buildRecordSearchCorpus(record);
      let allMatched = true;
      for (const token of tokens) {
        if (!tokenMatchesCorpus(token, corpus, record)) {
          allMatched = false;
          break;
        }
      }
      if (!allMatched) continue;
    }

    const hasJlcpcbBasic = record.offers.some((o) => o.jlcpcbPartClass === "basic");
    if (query.jlcpcbBasicOnly && !hasJlcpcbBasic) continue;

    const relevantOffers = query.jlcpcbBasicOnly
      ? record.offers.filter((o) => o.jlcpcbPartClass === "basic")
      : record.offers;
    const totalStock = relevantOffers.reduce((sum, o) => sum + Math.max(0, o.stock), 0);

    if (query.inStockOnly && totalStock <= 0) continue;

    const bestOffer = selectSearchBestOffer(record, Boolean(query.jlcpcbBasicOnly));
    const unitPriceUsd = bestOffer ? extractOfferUnitPriceAtQty(bestOffer, 1) : undefined;

    if (query.maxUnitPriceUsd !== undefined) {
      if (unitPriceUsd === undefined || unitPriceUsd > query.maxUnitPriceUsd) continue;
    }

    const score = computeSearchScore(record, query, tokens, bestOffer, unitPriceUsd, totalStock, hasJlcpcbBasic);

    const item: PartSearchResult = {
      record,
      totalStock,
      hasJlcpcbBasic,
      score,
    };
    if (bestOffer !== undefined) item.bestOffer = bestOffer;
    if (unitPriceUsd !== undefined) item.unitPriceUsd = unitPriceUsd;
    results.push(item);
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aPrice = a.unitPriceUsd ?? Number.POSITIVE_INFINITY;
    const bPrice = b.unitPriceUsd ?? Number.POSITIVE_INFINITY;
    if (Math.abs(aPrice - bPrice) > 1e-9) return aPrice - bPrice;
    return b.totalStock - a.totalStock;
  });

  const limit = query.limit !== undefined ? Math.max(0, Math.floor(query.limit)) : 50;
  return results.slice(0, limit);
}

// ── 6. PCB & PCBA Fab Quote Estimator ──

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  valid: boolean;
}

function includeBBoxPoint(bbox: BBox, x: number, y: number, margin = 0): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const m = Number.isFinite(margin) && margin > 0 ? margin : 0;
  if (x - m < bbox.minX) bbox.minX = x - m;
  if (x + m > bbox.maxX) bbox.maxX = x + m;
  if (y - m < bbox.minY) bbox.minY = y - m;
  if (y + m > bbox.maxY) bbox.maxY = y + m;
  bbox.valid = true;
}

function extractBoardDimensionsMm(board: KiCadBoard): { widthMm: number; heightMm: number } {
  const edgeBbox: BBox = {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
    valid: false,
  };

  for (const [x, y] of board.outline) {
    includeBBoxPoint(edgeBbox, x, y);
  }
  for (const gl of board.graphicLines ?? []) {
    if (gl.layer === "Edge.Cuts") {
      includeBBoxPoint(edgeBbox, gl.start[0], gl.start[1]);
      includeBBoxPoint(edgeBbox, gl.end[0], gl.end[1]);
    }
  }
  for (const gp of board.graphicPolys ?? []) {
    if (gp.layer === "Edge.Cuts") {
      for (const [x, y] of gp.vertices) includeBBoxPoint(edgeBbox, x, y);
    }
  }
  if (!edgeBbox.valid) {
    for (const hole of board.outlineHoles ?? []) {
      for (const [x, y] of hole) includeBBoxPoint(edgeBbox, x, y);
    }
  }

  if (edgeBbox.valid && edgeBbox.maxX - edgeBbox.minX > 1e-6 && edgeBbox.maxY - edgeBbox.minY > 1e-6) {
    return {
      widthMm: roundUsd2(edgeBbox.maxX - edgeBbox.minX),
      heightMm: roundUsd2(edgeBbox.maxY - edgeBbox.minY),
    };
  }

  const fpBbox: BBox = {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
    valid: false,
  };

  for (const fp of board.footprints) {
    includeBBoxPoint(fpBbox, fp.at[0], fp.at[1]);
    for (const pad of fp.pads) {
      const margin = Math.max(pad.size[0], pad.size[1]) * 0.5;
      includeBBoxPoint(fpBbox, pad.boardPos[0], pad.boardPos[1], margin);
    }
    if (fp.courtyardBbox) {
      includeBBoxPoint(fpBbox, fp.courtyardBbox[0], fp.courtyardBbox[1]);
      includeBBoxPoint(fpBbox, fp.courtyardBbox[2], fp.courtyardBbox[3]);
    }
    for (const [x, y] of fp.fabPolygon ?? []) {
      includeBBoxPoint(fpBbox, x, y);
    }
  }
  for (const seg of board.segments) {
    const hw = seg.width * 0.5;
    includeBBoxPoint(fpBbox, seg.start[0], seg.start[1], hw);
    includeBBoxPoint(fpBbox, seg.end[0], seg.end[1], hw);
  }
  for (const arc of board.arcs) {
    const hw = arc.width * 0.5;
    includeBBoxPoint(fpBbox, arc.start[0], arc.start[1], hw);
    includeBBoxPoint(fpBbox, arc.mid[0], arc.mid[1], hw);
    includeBBoxPoint(fpBbox, arc.end[0], arc.end[1], hw);
  }
  for (const via of board.vias) {
    includeBBoxPoint(fpBbox, via.at[0], via.at[1], via.size * 0.5);
  }
  for (const zone of board.zones) {
    for (const [x, y] of zone.vertices) includeBBoxPoint(fpBbox, x, y);
  }

  if (fpBbox.valid && fpBbox.maxX - fpBbox.minX > 1e-6 && fpBbox.maxY - fpBbox.minY > 1e-6) {
    return {
      widthMm: roundUsd2(fpBbox.maxX - fpBbox.minX),
      heightMm: roundUsd2(fpBbox.maxY - fpBbox.minY),
    };
  }

  return { widthMm: 50, heightMm: 50 };
}

function isCopperLayerName(name: string): boolean {
  return (
    name === "F.Cu" ||
    name === "B.Cu" ||
    /^In\d+\.Cu$/.test(name) ||
    name === "TopCopper" ||
    name === "BottomCopper" ||
    /^Inner\d+$/.test(name)
  );
}

function normalizeCopperLayerName(name: string): string {
  if (name === "TopCopper") return "F.Cu";
  if (name === "BottomCopper") return "B.Cu";
  const inner = /^Inner(\d+)$/.exec(name);
  if (inner?.[1]) return `In${inner[1]}.Cu`;
  return name;
}

function countBoardCopperLayers(board: KiCadBoard): number {
  const copperNames = new Set<string>();
  for (const sl of board.stackup) {
    const t = sl.type.toLowerCase();
    if (t === "copper" || t === "conductor" || isCopperLayerName(sl.name)) {
      copperNames.add(normalizeCopperLayerName(sl.name));
    }
  }
  for (const layer of board.layers) {
    if (isCopperLayerName(layer.name)) {
      copperNames.add(normalizeCopperLayerName(layer.name));
    }
  }
  for (const seg of board.segments) {
    if (isCopperLayerName(seg.layer)) copperNames.add(normalizeCopperLayerName(seg.layer));
  }
  for (const arc of board.arcs) {
    if (isCopperLayerName(arc.layer)) copperNames.add(normalizeCopperLayerName(arc.layer));
  }
  for (const zone of board.zones) {
    if (isCopperLayerName(zone.layer)) copperNames.add(normalizeCopperLayerName(zone.layer));
  }
  return copperNames.size >= 2 ? copperNames.size : 2;
}

function estimateHeuristicVendorQuote(
  vendor: FabVendor,
  params: {
    areaCm2: number;
    layerCount: number;
    quantity: number;
    surfaceFinish: "HASL" | "LEAD_FREE_HASL" | "ENIG";
    thicknessMm: number;
    solderMaskColor: string;
    assembleSmt: boolean;
    componentBomCostUsd: number;
    extendedFeederFeeUsd: number;
    totalPlacements: number;
  },
): FabQuoteResult {
  const {
    areaCm2,
    layerCount,
    quantity,
    surfaceFinish,
    thicknessMm,
    solderMaskColor,
    assembleSmt,
    componentBomCostUsd,
    extendedFeederFeeUsd,
    totalPlacements,
  } = params;

  const extraThicknessFee = Math.abs(thicknessMm - 1.6) > 0.25 ? 8 : 0;
  const isGreenMask = solderMaskColor.trim().toLowerCase() === "green";

  if (vendor === "oshpark") {
    const sqIn = Math.max(0.25, areaCm2 / 6.4516);
    const panelGroups = Math.ceil(quantity / 3);
    const perSqInRate = layerCount <= 2 ? 5.0 : layerCount <= 4 ? 10.0 : 18.0;
    const pcbCostUsd = roundUsd2(panelGroups * sqIn * perSqInRate);
    const shippingEstimateUsd = 0;
    const leadTimeDays = layerCount <= 2 ? 12 : layerCount <= 4 ? 14 : 18;

    if (assembleSmt) {
      return {
        vendor: "oshpark",
        available: false,
        reason: "OSH Park provides bare PCB fabrication only and does not support SMT assembly.",
        pcbCostUsd,
        assemblySetupFeeUsd: 0,
        componentBomCostUsd: 0,
        extendedFeederFeeUsd: 0,
        shippingEstimateUsd,
        totalCostUsd: 0,
        unitCostUsd: 0,
        leadTimeDays,
        currency: "USD",
        source: "heuristic",
      };
    }

    const totalCostUsd = roundUsd2(pcbCostUsd + shippingEstimateUsd);
    return {
      vendor: "oshpark",
      available: true,
      pcbCostUsd,
      assemblySetupFeeUsd: 0,
      componentBomCostUsd: 0,
      extendedFeederFeeUsd: 0,
      shippingEstimateUsd,
      totalCostUsd,
      unitCostUsd: roundUsd6(totalCostUsd / quantity),
      leadTimeDays,
      currency: "USD",
      source: "heuristic",
    };
  }

  if (vendor === "jlcpcb") {
    const finishAddon = surfaceFinish === "ENIG" ? 15.0 : surfaceFinish === "LEAD_FREE_HASL" ? 1.5 : 0;
    const colorAddon = isGreenMask ? 0 : 1.5;
    let baseBoardCost: number;
    if (layerCount <= 2) {
      baseBoardCost =
        areaCm2 <= 100 && quantity <= 5 && surfaceFinish === "HASL" && isGreenMask && extraThicknessFee === 0
          ? 2.0
          : 2.0 + areaCm2 * 0.006 * quantity;
    } else if (layerCount <= 4) {
      baseBoardCost = 7.0 + areaCm2 * 0.016 * quantity;
    } else {
      baseBoardCost = 28.0 + areaCm2 * 0.036 * quantity * (layerCount / 4);
    }

    const pcbCostUsd = roundUsd2(baseBoardCost + finishAddon + colorAddon + extraThicknessFee);
    const assemblySetupFeeUsd = assembleSmt ? roundUsd2((layerCount <= 2 ? 8.0 : 20.0) + totalPlacements * 0.0017) : 0;
    const bomCost = assembleSmt ? roundUsd2(componentBomCostUsd) : 0;
    const feederFee = assembleSmt ? roundUsd2(extendedFeederFeeUsd) : 0;
    const shippingEstimateUsd = roundUsd2(16.5 + Math.floor(quantity / 25) * 4.5);
    const totalCostUsd = roundUsd2(pcbCostUsd + assemblySetupFeeUsd + bomCost + feederFee + shippingEstimateUsd);
    const leadTimeDays =
      (layerCount <= 2 ? 4 : layerCount <= 4 ? 5 : 7) + (assembleSmt ? 3 : 0) + (surfaceFinish === "ENIG" ? 1 : 0);

    return {
      vendor: "jlcpcb",
      available: true,
      pcbCostUsd,
      assemblySetupFeeUsd,
      componentBomCostUsd: bomCost,
      extendedFeederFeeUsd: feederFee,
      shippingEstimateUsd,
      totalCostUsd,
      unitCostUsd: roundUsd6(totalCostUsd / quantity),
      leadTimeDays,
      currency: "USD",
      source: "heuristic",
    };
  }

  // pcbway
  const finishAddon = surfaceFinish === "ENIG" ? 22.0 : surfaceFinish === "LEAD_FREE_HASL" ? 4.0 : 0;
  const colorAddon = isGreenMask ? 0 : 5.0;
  let baseBoardCost: number;
  if (layerCount <= 2) {
    baseBoardCost = areaCm2 <= 100 && quantity <= 5 ? 5.0 : 5.0 + areaCm2 * 0.01 * quantity;
  } else if (layerCount <= 4) {
    baseBoardCost = 28.0 + areaCm2 * 0.022 * quantity;
  } else {
    baseBoardCost = 75.0 + areaCm2 * 0.045 * quantity * (layerCount / 4);
  }

  const pcbCostUsd = roundUsd2(baseBoardCost + finishAddon + colorAddon + extraThicknessFee);
  const assemblySetupFeeUsd = assembleSmt ? roundUsd2(30.0 + totalPlacements * 0.005) : 0;
  const bomCost = assembleSmt ? roundUsd2(componentBomCostUsd) : 0;
  const feederFee = 0;
  const shippingEstimateUsd = roundUsd2(21.0 + Math.floor(quantity / 25) * 5.0);
  const totalCostUsd = roundUsd2(pcbCostUsd + assemblySetupFeeUsd + bomCost + feederFee + shippingEstimateUsd);
  const leadTimeDays =
    (layerCount <= 2 ? 5 : layerCount <= 4 ? 7 : 10) + (assembleSmt ? 4 : 0) + (surfaceFinish === "ENIG" ? 1 : 0);

  return {
    vendor: "pcbway",
    available: true,
    pcbCostUsd,
    assemblySetupFeeUsd,
    componentBomCostUsd: bomCost,
    extendedFeederFeeUsd: feederFee,
    shippingEstimateUsd,
    totalCostUsd,
    unitCostUsd: roundUsd6(totalCostUsd / quantity),
    leadTimeDays,
    currency: "USD",
    source: "heuristic",
  };
}

function normalizeLiveQuoteEntry(raw: unknown, quantity: number): FabQuoteResult | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const vendorRaw = asString(obj["vendor"])?.toLowerCase();
  if (vendorRaw !== "jlcpcb" && vendorRaw !== "pcbway" && vendorRaw !== "oshpark") {
    return undefined;
  }

  const available = obj["available"] !== false;
  const pcbCostUsd = roundUsd2(parseFiniteNumber(obj["pcbCostUsd"], 0));
  const assemblySetupFeeUsd = roundUsd2(parseFiniteNumber(obj["assemblySetupFeeUsd"], 0));
  const componentBomCostUsd = roundUsd2(parseFiniteNumber(obj["componentBomCostUsd"], 0));
  const extendedFeederFeeUsd = roundUsd2(parseFiniteNumber(obj["extendedFeederFeeUsd"], 0));
  const shippingEstimateUsd = roundUsd2(parseFiniteNumber(obj["shippingEstimateUsd"], 0));
  const explicitTotal = obj["totalCostUsd"] !== undefined ? parseFiniteNumber(obj["totalCostUsd"], 0) : undefined;
  const totalCostUsd = roundUsd2(
    explicitTotal ??
      (available
        ? pcbCostUsd + assemblySetupFeeUsd + componentBomCostUsd + extendedFeederFeeUsd + shippingEstimateUsd
        : 0),
  );
  const unitCostUsd =
    obj["unitCostUsd"] !== undefined
      ? roundUsd6(parseFiniteNumber(obj["unitCostUsd"], 0))
      : available
        ? roundUsd6(totalCostUsd / quantity)
        : 0;
  const leadTimeDays = Math.max(1, Math.round(parseFiniteNumber(obj["leadTimeDays"], 5)));
  const reason = asString(obj["reason"]);

  const quote: FabQuoteResult = {
    vendor: vendorRaw,
    available,
    pcbCostUsd,
    assemblySetupFeeUsd,
    componentBomCostUsd,
    extendedFeederFeeUsd,
    shippingEstimateUsd,
    totalCostUsd,
    unitCostUsd,
    leadTimeDays,
    currency: "USD",
    source: "live_api",
  };
  if (reason !== undefined) quote.reason = reason;
  return quote;
}

/**
 * Estimates PCB fabrication and optional SMT assembly quotes across JLCPCB,
 * PCBWay, and OSH Park from a `.kicad_pcb` source string or `KiCadBoard` AST.
 */
export async function estimateFabQuote(
  board: string | KiCadBoard,
  options?: FabQuoteOptions,
): Promise<FabQuoteComparison> {
  const parsedBoard = typeof board === "string" ? parseKiCadBoard(board) : board;
  const { widthMm, heightMm } = extractBoardDimensionsMm(parsedBoard);
  const areaCm2 = Math.round(((widthMm * heightMm) / 100) * 10000) / 10000;
  const layerCount = countBoardCopperLayers(parsedBoard);

  const rawQty = options?.quantity ?? 5;
  if (!Number.isFinite(rawQty) || rawQty < 1) {
    throw new RangeError(`Board quantity must be a positive integer, got ${String(rawQty)}.`);
  }
  const quantity = Math.floor(rawQty);
  const surfaceFinish = options?.surfaceFinish ?? "HASL";
  const thicknessMm = options?.thicknessMm ?? 1.6;
  const solderMaskColor = options?.solderMaskColor ?? "green";
  const assembleSmt = Boolean(options?.assembleSmt);
  const vendors: FabVendor[] =
    options?.vendors && options.vendors.length > 0 ? [...options.vendors] : ["jlcpcb", "pcbway", "oshpark"];

  let componentBomCostUsd = 0;
  let extendedFeederFeeUsd = 0;
  let totalPlacements = 0;

  if (assembleSmt) {
    const bomReport = await enrichBoardBomWithSupplyChain(board, {
      quantity,
      includeExtendedFeederFees: true,
      extendedFeederFeeUsd: 3.0,
      ...(options?.provider ? { providers: [options.provider] } : {}),
    });
    extendedFeederFeeUsd = bomReport.extendedFeederFeesUsd;
    componentBomCostUsd = Math.max(0, bomReport.totalBuildCostUsd - bomReport.extendedFeederFeesUsd);
    totalPlacements = bomReport.totalPartsBuild;
  }

  const quoteByVendor = new Map<FabVendor, FabQuoteResult>();

  if (options?.liveEndpointUrl) {
    const fetcher = options.fetcher ?? globalThis.fetch;
    if (typeof fetcher !== "function") {
      throw new Error("Live fab quote endpoint requires fetch() support or a custom fetcher.");
    }

    const response = await fetcher(options.liveEndpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        boardWidthMm: widthMm,
        boardHeightMm: heightMm,
        areaCm2,
        layerCount,
        quantity,
        surfaceFinish,
        thicknessMm,
        solderMaskColor,
        assembleSmt,
        vendors,
        componentBomCostUsd,
        extendedFeederFeeUsd,
      }),
    });

    if (!response.ok) {
      throw new Error(`Live fab quote request failed with HTTP ${response.status} ${response.statusText}`.trim());
    }

    const payload: unknown = await response.json();
    let rawQuotes: unknown[] = [];
    if (Array.isArray(payload)) {
      rawQuotes = payload;
    } else {
      const obj = asRecord(payload);
      if (obj) {
        if (Array.isArray(obj["quotes"])) rawQuotes = obj["quotes"] as unknown[];
        else if (Array.isArray(obj["vendors"])) rawQuotes = obj["vendors"] as unknown[];
      }
    }

    for (const raw of rawQuotes) {
      const normalized = normalizeLiveQuoteEntry(raw, quantity);
      if (normalized && vendors.includes(normalized.vendor)) {
        quoteByVendor.set(normalized.vendor, normalized);
      }
    }
  }

  const quotes: FabQuoteResult[] = [];
  for (const vendor of vendors) {
    const live = quoteByVendor.get(vendor);
    if (live) {
      quotes.push(live);
    } else {
      quotes.push(
        estimateHeuristicVendorQuote(vendor, {
          areaCm2,
          layerCount,
          quantity,
          surfaceFinish,
          thicknessMm,
          solderMaskColor,
          assembleSmt,
          componentBomCostUsd,
          extendedFeederFeeUsd,
          totalPlacements,
        }),
      );
    }
  }

  const availableQuotes = quotes.filter((q) => q.available);
  let cheapestVendor: FabVendor | null = null;
  let fastestVendor: FabVendor | null = null;

  if (availableQuotes.length > 0) {
    const byPrice = [...availableQuotes].sort((a, b) => {
      if (Math.abs(a.totalCostUsd - b.totalCostUsd) > 1e-9) return a.totalCostUsd - b.totalCostUsd;
      return a.leadTimeDays - b.leadTimeDays;
    });
    cheapestVendor = byPrice[0]!.vendor;

    const byLead = [...availableQuotes].sort((a, b) => {
      if (a.leadTimeDays !== b.leadTimeDays) return a.leadTimeDays - b.leadTimeDays;
      return a.totalCostUsd - b.totalCostUsd;
    });
    fastestVendor = byLead[0]!.vendor;
  }

  return {
    boardWidthMm: widthMm,
    boardHeightMm: heightMm,
    areaCm2,
    layerCount,
    quantity,
    quotes,
    cheapestVendor,
    fastestVendor,
  };
}
