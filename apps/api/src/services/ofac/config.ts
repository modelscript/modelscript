// SPDX-License-Identifier: AGPL-3.0-or-later

import os from "node:os";
import path from "node:path";

export interface OfacConfig {
  sdnUrl: string;
  consUrl: string;
  pollEnabled: boolean;
  pollIntervalMs: number;
  httpTimeoutMs: number;
  httpRetries: number;
  lockFilePath: string;
  cacheDir: string;
  embargoedCountries: Set<string>;
  embargoedRegions: Set<string>;
  /** Score >= matchThreshold => "match"; >= reviewThreshold => "review"; else "clear". */
  matchThreshold: number;
  reviewThreshold: number;
}

/**
 * Default U.S. OFAC comprehensive jurisdiction & region embargoes.
 * Configurable via `OFAC_EMBARGOED_COUNTRIES` and `OFAC_EMBARGOED_REGIONS` env vars
 * so policy lives in config rather than hardcoded inside matcher logic.
 */
const DEFAULT_EMBARGOED_COUNTRIES = [
  "CU", // Cuba
  "IR", // Iran
  "KP", // North Korea
  "SY", // Syria
];

const DEFAULT_EMBARGOED_REGIONS = [
  "UA-43", // Crimea
  "UA-14", // Donetsk
  "UA-09", // Luhansk
  "UA-23", // Zaporizhzhia
  "UA-65", // Kherson
  "CRIMEA",
  "DONETSK",
  "LUHANSK",
  "ZAPORIZHZHIA",
  "KHERSON",
];

function parseCsvSet(raw: string | undefined, fallback: string[]): Set<string> {
  if (!raw || !raw.trim()) {
    return new Set(fallback.map((s) => s.toUpperCase()));
  }
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  );
}

export function resolveOfacConfig(env: NodeJS.ProcessEnv = process.env): OfacConfig {
  const pollHours = Number(env["OFAC_POLL_INTERVAL_HOURS"] ?? "6");
  const validHours = Number.isFinite(pollHours) && pollHours > 0 ? pollHours : 6;

  const dataDir =
    env["DATA_DIR"] ||
    env["DB_DIR"] ||
    (env["DB_PATH"] ? path.dirname(env["DB_PATH"]) : undefined) ||
    path.join(process.cwd(), "data");

  const cacheDir = env["OFAC_CACHE_DIR"] || path.join(dataDir, "ofac");
  const lockFilePath = env["OFAC_LOCK_FILE"] || path.join(os.tmpdir(), "modelscript-ofac-sync.lock");

  const pollEnabledRaw = env["OFAC_POLL_ENABLED"];
  const pollEnabled =
    pollEnabledRaw !== undefined
      ? pollEnabledRaw.toLowerCase() === "true" || pollEnabledRaw === "1"
      : env["NODE_ENV"] !== "test";

  const timeoutMs = Number(env["OFAC_HTTP_TIMEOUT_MS"] ?? "45000");
  const retries = Number(env["OFAC_HTTP_RETRIES"] ?? "3");

  return {
    sdnUrl:
      env["OFAC_SDN_URL"] ||
      "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN_ENHANCED.ZIP",
    consUrl:
      env["OFAC_CONS_URL"] ||
      "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ENHANCED.ZIP",
    pollEnabled,
    pollIntervalMs: Math.round(validHours * 60 * 60 * 1000),
    httpTimeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45000,
    httpRetries: Number.isFinite(retries) && retries >= 0 ? Math.floor(retries) : 3,
    lockFilePath,
    cacheDir,
    embargoedCountries: parseCsvSet(env["OFAC_EMBARGOED_COUNTRIES"], DEFAULT_EMBARGOED_COUNTRIES),
    embargoedRegions: parseCsvSet(env["OFAC_EMBARGOED_REGIONS"], DEFAULT_EMBARGOED_REGIONS),
    matchThreshold: Number(env["OFAC_MATCH_THRESHOLD"] ?? "0.92"),
    reviewThreshold: Number(env["OFAC_REVIEW_THRESHOLD"] ?? "0.80"),
  };
}
