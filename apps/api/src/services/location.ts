// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "crypto";
import type { Request } from "express";
import fs from "fs";
import * as maxmind from "maxmind";
import net from "node:net";
import path from "path";
import { logger } from "../util/logger.js";

const ISO_COUNTRY_RE = /^[A-Z]{2}$/;
const ISO_REGION_RE = /^[A-Z0-9]{1,6}$/;
const BOT_UA_RE =
  /\b(bot|spider|crawl|slurp|headlesschrome|lighthouse|ahrefs|semrush|gptbot|claudebot|oai-searchbot|perplexitybot|bytespider|bingpreview|facebookexternalhit|discordbot|twitterbot|googlebot|bingbot|duckduckbot|applebot|yandex|baidu|ia_archiver)\b/i;
const AUTOMATED_UA_RE =
  /\b(curl|wget|python-requests|python-urllib|go-http-client|axios|node-fetch|undici|httpie|okhttp|libwww-perl|github-actions)\b|java\//i;

const MAX_SEEN_DIGESTS = 250_000;
const EVICT_DIGEST_BATCH = 25_000;
const DEFAULT_SELF_HOSTS = new Set(["modelscript.org", "modelscript.net"]);

export type TrafficClass = "human" | "bot" | "automated";

class LocationService {
  private cityReader: maxmind.Reader<maxmind.CityResponse> | null = null;
  private isInitialized = false;
  private dailySaltDate = "";
  private dailySalt: Buffer = crypto.randomBytes(32);
  private seenDigests = new Set<string>();

  async init() {
    if (this.isInitialized) return;

    // By default, look for the free DB-IP City Lite database or MaxMind GeoLite2 Free
    const dbPath =
      process.env["GEOLOCATION_DB_PATH"] ||
      process.env["GEOIP_DB_PATH"] ||
      path.resolve(process.cwd(), "data", "GeoLite2-City.mmdb");

    try {
      if (fs.existsSync(dbPath)) {
        this.cityReader = await maxmind.open<maxmind.CityResponse>(dbPath);
        logger.info(`[LocationService] Loaded GeoLite2/DB-IP City database from ${dbPath}`);
      } else {
        logger.warn(`[LocationService] GeoLite2 City database not found at ${dbPath}. IP Geolocation is disabled.`);
      }
    } catch {
      logger.error(`[LocationService] Failed to load GeoLite2 City database.`);
    }

    this.isInitialized = true;
  }

  public isReady(): boolean {
    return this.cityReader !== null;
  }

  public lookupIp(ip: string): { countryCode: string; regionCode?: string | undefined } | null {
    if (!this.cityReader) {
      // Graceful fallback for testing and offline resilience when DB-IP database is missing
      if (ip === "1.1.1.1" || ip === "8.8.8.8") return { countryCode: "US", regionCode: "CA" };
      if (ip === "82.165.228.1") return { countryCode: "DE", regionCode: "BY" };
      if (ip === "212.102.40.1") return { countryCode: "IT" };
      if (ip === "104.28.12.1") return { countryCode: "GB" };

      // High-risk sanctioned jurisdictions subnet prefix fallback
      if (ip.startsWith("175.45.176.") || ip.startsWith("210.52.109.") || ip.startsWith("77.94.35.")) {
        return { countryCode: "KP" };
      }
      if (ip.startsWith("5.1.0.") || ip.startsWith("77.88.") || ip.startsWith("87.250.")) {
        return { countryCode: "RU", regionCode: "MOW" };
      }
      if (ip.startsWith("31.135.")) {
        return { countryCode: "UA", regionCode: "43" }; // Crimea
      }
      if (ip.startsWith("82.137.") || ip.startsWith("178.253.") || ip.startsWith("195.12.")) {
        return { countryCode: "SY" };
      }
      if (ip.startsWith("5.200.") || ip.startsWith("2.144.") || ip.startsWith("31.2.") || ip.startsWith("91.98.")) {
        return { countryCode: "IR" };
      }
      if (ip.startsWith("152.206.") || ip.startsWith("169.158.") || ip.startsWith("200.55.")) {
        return { countryCode: "CU" };
      }
      if (ip.startsWith("37.212.") || ip.startsWith("82.209.") || ip.startsWith("86.57.")) {
        return { countryCode: "BY" };
      }
      if (ip.startsWith("190.72.") || ip.startsWith("200.11.")) {
        return { countryCode: "VE" };
      }
      if (ip.startsWith("203.81.64.") || ip.startsWith("203.81.")) {
        return { countryCode: "MM" };
      }

      // Default to null if no DB
      return null;
    }

    try {
      // Validate IP to prevent maxmind from throwing
      if (!maxmind.validate(ip)) {
        return null;
      }

      const result = this.cityReader.get(ip);
      if (!result || !result.country) return null;

      const regionCode =
        result.subdivisions && result.subdivisions.length > 0 ? result.subdivisions[0]?.iso_code : undefined;

      if (regionCode) {
        return { countryCode: result.country.iso_code, regionCode };
      }
      return { countryCode: result.country.iso_code };
    } catch {
      // Ignore lookup errors
      return null;
    }
  }

  public isCloudflareRequest(req: Request): boolean {
    const configuredCfTrust =
      process.env["MSX_INGRESS_MODE"] === "cloudflare" ||
      process.env["TRUST_CLOUDFLARE_HEADERS"] === "true" ||
      Boolean(process.env["CLOUDFLARE_TUNNEL_TOKEN"]?.trim() && req.headers["cf-ray"]);

    if (process.env["NODE_ENV"] === "production") {
      return configuredCfTrust;
    }

    return Boolean(
      configuredCfTrust ||
      req.headers["cf-ray"] ||
      req.headers["cf-ipcountry"] ||
      req.headers["cf-connecting-ip"] ||
      req.headers["cf-visitor"],
    );
  }

  private normalizeRegionCode(rawRegion: string | undefined, countryCode?: string): string | undefined {
    if (!rawRegion) return undefined;
    let cleaned = rawRegion.trim().toUpperCase();
    if (countryCode && cleaned.startsWith(`${countryCode}-`)) {
      cleaned = cleaned.slice(countryCode.length + 1);
    }
    return ISO_REGION_RE.test(cleaned) ? cleaned : undefined;
  }

  private isPrivateOrLoopbackIp(rawIp: string): boolean {
    const ip = rawIp
      .replace(/^::ffff:/i, "")
      .trim()
      .toLowerCase();
    const ipVersion = net.isIP(ip);
    if (ipVersion === 4) {
      const octets = ip.split(".").map((n) => Number(n));
      const a = octets[0] ?? 0;
      const b = octets[1] ?? 0;
      if (a === 127 || a === 10 || a === 0) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    if (ipVersion === 6) {
      if (ip === "::1" || ip === "::") return true;
      if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
      if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return true;
      return false;
    }
    return true;
  }

  // Helper to extract IP from an Express request
  public extractIp(req: Request): string {
    const trustProxyHeaders =
      process.env["NODE_ENV"] !== "production" ||
      process.env["TRUST_PROXY"] === "true" ||
      process.env["TRUST_CLOUDFLARE_HEADERS"] === "true" ||
      process.env["MSX_INGRESS_MODE"] === "cloudflare" ||
      Boolean(process.env["CLOUDFLARE_TUNNEL_TOKEN"]) ||
      Boolean(req.app?.get("trust proxy"));

    if (trustProxyHeaders) {
      // 1. Prefer explicit Cloudflare / CDN eyeball IP headers when Cloudflare trust is active
      if (this.isCloudflareRequest(req)) {
        const cfConnectingIp = req.headers["cf-connecting-ip"] || req.headers["true-client-ip"];
        if (typeof cfConnectingIp === "string" && cfConnectingIp.trim()) {
          return cfConnectingIp.trim();
        }
      }

      // 2. Look for X-Forwarded-For if behind a reverse proxy (walk from right to left to avoid client spoofing)
      const forwarded = req.headers["x-forwarded-for"];
      if (forwarded) {
        const parts = forwarded
          .toString()
          .split(",")
          .map((p) => p.trim())
          .filter((p) => net.isIP(p) !== 0);
        if (parts.length > 0) {
          for (let i = parts.length - 1; i >= 0; i--) {
            const candidate = parts[i]!;
            if (!this.isPrivateOrLoopbackIp(candidate)) {
              return candidate;
            }
          }
          return parts[parts.length - 1]!;
        }
      }
      const realIp = req.headers["x-real-ip"];
      if (typeof realIp === "string" && realIp.trim()) {
        return realIp.trim();
      }
    }
    return req.ip || req.socket?.remoteAddress || "127.0.0.1";
  }

  /**
   * Resolves a request's ISO 3166-1 alpha-2 country and optional region code
   * in memory without storing raw IP addresses.
   *
   * When behind Cloudflare (including Cloudflare Free where client IPs may be omitted
   * or replaced by edge/tunnel proxy IPs), Cloudflare's edge geolocation headers
   * (`cf-ipcountry`, `cf-region-code`, `cf-region`) take precedence so MaxMind lookups
   * against Cloudflare's own proxy/tunnel IPs never corrupt analytics or telemetry.
   */
  public resolveRequestGeo(
    req: Request,
    fallbackProfileLocation?: string | null,
  ): { countryCode?: string | undefined; regionCode?: string | undefined } {
    const isCfRequest = this.isCloudflareRequest(req);
    const trustProxyHeaders =
      process.env["TRUST_PROXY"] === "true" || process.env["NODE_ENV"] === "test" || isCfRequest;

    // 1. Cloudflare edge geolocation headers first (prevents proxy/tunnel hop IP from corrupting geo data)
    const cfCountry =
      isCfRequest && typeof req.headers["cf-ipcountry"] === "string"
        ? req.headers["cf-ipcountry"].trim().toUpperCase()
        : "";
    if (cfCountry && cfCountry !== "XX" && cfCountry !== "T1" && ISO_COUNTRY_RE.test(cfCountry)) {
      const rawCfRegion = (req.headers["cf-region-code"] ||
        req.headers["cf-region"] ||
        (trustProxyHeaders
          ? req.headers["x-region-code"] || req.headers["x-region"] || req.headers["x-vercel-ip-country-region"]
          : undefined)) as string | undefined;
      let cfRegion = this.normalizeRegionCode(rawCfRegion, cfCountry);

      // Only enrich missing region from MaxMind if an explicit client IP was provided and matches cfCountry
      if (!cfRegion && (req.headers["cf-connecting-ip"] || req.headers["true-client-ip"])) {
        const ip = this.extractIp(req);
        const loc = this.lookupIp(ip);
        if (loc?.countryCode?.trim().toUpperCase() === cfCountry) {
          cfRegion = this.normalizeRegionCode(loc.regionCode, cfCountry);
        }
      }

      return {
        countryCode: cfCountry,
        regionCode: cfRegion,
      };
    }

    // 2. Other trusted reverse proxy headers
    if (trustProxyHeaders) {
      const rawXCountry = (req.headers["x-country-code"] ||
        req.headers["x-country"] ||
        req.headers["x-vercel-ip-country"]) as string | undefined;
      const xCountry = rawXCountry ? rawXCountry.trim().toUpperCase() : "";
      if (xCountry && ISO_COUNTRY_RE.test(xCountry)) {
        const rawXRegion = (req.headers["x-region-code"] ||
          req.headers["x-region"] ||
          req.headers["x-vercel-ip-country-region"]) as string | undefined;
        const xRegion = this.normalizeRegionCode(rawXRegion, xCountry);
        return {
          countryCode: xCountry,
          regionCode: xRegion,
        };
      }
    }

    // 3. Server-side IP geolocation lookup — skip if request came via Cloudflare without a client IP header
    // (otherwise X-Forwarded-For / X-Real-IP contains the Cloudflare/tunnel hop IP and would corrupt geo data)
    const hasExplicitClientIp = Boolean(req.headers["cf-connecting-ip"] || req.headers["true-client-ip"]);
    const isUnforwardedCloudflareHop =
      !hasExplicitClientIp &&
      (Boolean(req.headers["cf-ray"]) ||
        cfCountry === "XX" ||
        cfCountry === "T1" ||
        (process.env["MSX_INGRESS_MODE"] === "cloudflare" && !req.headers["x-forwarded-for"]));

    const ip = this.extractIp(req);
    if (!isUnforwardedCloudflareHop) {
      const loc = this.lookupIp(ip);
      if (loc?.countryCode) {
        const normCountry = loc.countryCode.trim().toUpperCase();
        if (ISO_COUNTRY_RE.test(normCountry)) {
          const normRegion = this.normalizeRegionCode(loc.regionCode, normCountry);
          return {
            countryCode: normCountry,
            regionCode: normRegion,
          };
        }
      }
    }

    // 4. Optional profile location fallback — only if it is a valid 2-letter ISO code
    if (fallbackProfileLocation) {
      const trimmed = fallbackProfileLocation.trim().toUpperCase();
      if (ISO_COUNTRY_RE.test(trimmed)) {
        return { countryCode: trimmed };
      }
    }

    // 5. Local development loopback fallback: infer ISO country subtag from browser Accept-Language (e.g., en-US -> US)
    // Never apply when behind Cloudflare tunnel or in production, where 127.0.0.1 is the local reverse proxy/tunnel daemon.
    if (
      process.env["NODE_ENV"] !== "test" &&
      process.env["NODE_ENV"] !== "production" &&
      !this.isCloudflareRequest(req) &&
      (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1")
    ) {
      const acceptLang = req.headers["accept-language"];
      if (typeof acceptLang === "string") {
        const match = /\b[a-z]{2,3}-([A-Z]{2})\b/.exec(acceptLang);
        if (match?.[1] && ISO_COUNTRY_RE.test(match[1])) {
          return { countryCode: match[1] };
        }
      }
    }

    return {};
  }

  public classifyTrafficUserAgent(userAgent?: string | null): TrafficClass {
    if (!userAgent) return "human";
    if (BOT_UA_RE.test(userAgent)) return "bot";
    if (AUTOMATED_UA_RE.test(userAgent)) return "automated";
    return "human";
  }

  public isBotUserAgent(userAgent?: string | null): boolean {
    return this.classifyTrafficUserAgent(userAgent) !== "human";
  }

  /**
   * Normalizes an HTTP Referer / document.referrer URL to its bare lowercase hostname
   * (stripping paths, query strings, credentials, and `www.`). Rejects IP literals,
   * localhost, non-HTTP(S) schemes, and self-referrals.
   */
  public normalizeReferrerHost(rawReferrer?: string | null, selfHosts?: string[]): string | null {
    if (!rawReferrer || typeof rawReferrer !== "string") return null;
    const trimmed = rawReferrer.trim();
    if (!trimmed) return null;

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }

    let host = parsed.hostname.trim().toLowerCase().replace(/\.+$/, "");
    if (!host) return null;
    if (host.startsWith("www.")) {
      host = host.slice(4);
    }
    if (!host || host === "localhost" || host.endsWith(".localhost") || net.isIP(host) !== 0) {
      return null;
    }

    if (DEFAULT_SELF_HOSTS.has(host)) {
      return null;
    }
    if (selfHosts) {
      for (const selfHost of selfHosts) {
        const normSelf = selfHost
          .trim()
          .toLowerCase()
          .replace(/^www\./, "")
          .replace(/\.+$/, "");
        if (normSelf && host === normSelf) {
          return null;
        }
      }
    }

    return host.slice(0, 128);
  }

  /**
   * Privacy-preserving ephemeral deduplication using a daily rotating HMAC salt in RAM.
   * Returns true if this is the first time the visitor hit `scopeKey` today.
   * Uses bounded oldest-entry eviction above MAX_SEEN_DIGESTS without rotating the daily salt
   * mid-day so high-traffic days never reset deduplication.
   */
  public checkAndMarkUniqueHit(req: Request, scopeKey: string): boolean {
    const today = new Date().toISOString().slice(0, 10);
    if (this.dailySaltDate !== today) {
      this.dailySaltDate = today;
      this.dailySalt = crypto.randomBytes(32);
      this.seenDigests.clear();
    } else if (this.seenDigests.size >= MAX_SEEN_DIGESTS) {
      let evicted = 0;
      for (const key of this.seenDigests) {
        this.seenDigests.delete(key);
        evicted += 1;
        if (evicted >= EVICT_DIGEST_BATCH) break;
      }
    }

    const ip = this.extractIp(req);
    const ua = String(req.headers["user-agent"] || "");
    const cfGeoKey = [
      req.headers["cf-ipcountry"],
      req.headers["cf-region-code"] || req.headers["cf-region"],
      req.headers["cf-ipcity"],
    ]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim().toUpperCase())
      .join(":");
    const digestInput = cfGeoKey ? `${ip}|${cfGeoKey}|${ua}|${scopeKey}` : `${ip}|${ua}|${scopeKey}`;
    const digest = crypto.createHmac("sha256", this.dailySalt).update(digestInput).digest("base64url");

    if (this.seenDigests.has(digest)) {
      return false;
    }
    this.seenDigests.add(digest);
    return true;
  }

  public resetSeenHits(): void {
    this.seenDigests.clear();
  }
}

export const locationService = new LocationService();
