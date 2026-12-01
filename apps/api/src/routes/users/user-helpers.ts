// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request } from "express";

import { requireTokenScope } from "../../middleware/auth-middleware.js";

export const requireAccountWriteScope = requireTokenScope("account:write");

export const USERNAME_PARAM_SCHEMA = {
  type: "object",
  properties: {
    username: { type: "string", required: true, description: "Target user's username or handle." },
  },
} as const;

export const USER_ROW_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    account_type: { type: "string" },
    avatar_url: { type: "string", nullable: true },
    banner_url: { type: "string", nullable: true },
    display_name: { type: "string", nullable: true },
    bio: { type: "string", nullable: true },
    location: { type: "string", nullable: true },
    website: { type: "string", nullable: true },
    actor_url: { type: "string", nullable: true },
    inbox_url: { type: "string", nullable: true },
    outbox_url: { type: "string", nullable: true },
    remote_domain: { type: "string", nullable: true },
    owner_id: { type: "number", nullable: true },
    owner_username: { type: "string", nullable: true },
    follower_count: { type: "number" },
    following_count: { type: "number" },
    post_count: { type: "number" },
    is_following: { type: "boolean" as "boolean" | "number" },
    follow_request_pending: { type: "boolean" as "boolean" | "number" },
    created_at: { type: "string" },
    discoverable: { type: "boolean" as "boolean" | "number" },
    indexable: { type: "boolean" as "boolean" | "number" },
    locked: { type: "boolean" as "boolean" | "number" },
    also_known_as: { type: "string", nullable: true },
    moved_to_actor_url: { type: "string", nullable: true },
    profile_fields: { type: "string", nullable: true },
    default_post_visibility: { type: "string" },
    signing_verified: { type: "boolean" as "boolean" | "number" },
    signing_policy_strict: { type: "boolean" as "boolean" | "number" },
  },
} as const;

export function isScopedApiToken(req: Request): boolean {
  return Boolean(req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin"));
}

function stripTrailingSlashes(str: string): string {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return str.slice(0, end);
}

function isHubModelscriptUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === "modelscript.net";
  } catch {
    return false;
  }
}

export function isSafeProfileUrl(u: unknown): boolean {
  if (u === undefined || u === null || u === "") return true;
  if (typeof u !== "string" || u.length > 2048) return false;
  const trimmed = u.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function getRequestBaseUrl(req: Request): string {
  if (process.env["PUBLIC_URL"]) {
    return stripTrailingSlashes(process.env["PUBLIC_URL"]);
  }
  const originHeader = req.headers.origin;
  if (typeof originHeader === "string" && /^https?:\/\//i.test(originHeader)) {
    return stripTrailingSlashes(originHeader);
  }
  const forwardedProto =
    typeof req.headers["x-forwarded-proto"] === "string"
      ? req.headers["x-forwarded-proto"].split(",")[0]!.trim()
      : req.protocol || "http";
  const forwardedHost =
    typeof req.headers["x-forwarded-host"] === "string"
      ? req.headers["x-forwarded-host"].split(",")[0]!.trim()
      : req.get("host") || "localhost:3000";
  return stripTrailingSlashes(`${forwardedProto}://${forwardedHost}`);
}

export function resolveUserActorUrl(
  req: Request,
  username: string,
  storedActorUrl?: string | null,
  remoteDomain?: string | null,
): string {
  if (remoteDomain) {
    return storedActorUrl || "";
  }
  const baseUrl = getRequestBaseUrl(req);
  if (!storedActorUrl || isHubModelscriptUrl(storedActorUrl)) {
    return `${baseUrl}/users/${username}`;
  }
  return storedActorUrl;
}

function normalizeComparableUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const pathname = stripTrailingSlashes(parsed.pathname) || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/**
 * Validates a 16-character ORCID identifier (e.g., "0000-0002-1825-0097")
 * using the ISO/IEC 7064:2003 (MOD 11-2) checksum algorithm.
 */
export function isValidOrcidChecksum(orcid: string): boolean {
  const digits = orcid.replace(/-/g, "").toUpperCase();
  if (!/^\d{15}[\dX]$/.test(digits)) return false;
  let total = 0;
  for (let i = 0; i < 15; i++) {
    const digit = digits.charCodeAt(i) - 48;
    total = (total + digit) * 2;
  }
  const remainder = total % 11;
  const result = (12 - remainder) % 11;
  const expectedCheck = result === 10 ? "X" : String(result);
  return digits[15] === expectedCheck;
}

const REL_ME_ATTR_RE = /\brel\s*=\s*(?:"[^"]*\bme\b[^"]*"|'[^']*\bme\b[^']*'|me(?:\s|>|\/|$))/i;
const HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * Verifies that HTML contains a single <a> or <link> element with BOTH
 * a `rel` attribute containing the token `me` AND an `href` attribute
 * matching one of the target profile/actor URLs.
 */
export function hasMatchingRelMeTag(html: string, targetUrls: string[]): boolean {
  const normalizedTargets = new Set(
    targetUrls.map((u) => normalizeComparableUrl(u)).filter((u): u is string => Boolean(u)),
  );
  if (normalizedTargets.size === 0) return false;

  const tagRegex = /<(?:a|link)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[0];
    if (!REL_ME_ATTR_RE.test(tag)) continue;
    const hrefMatch = HREF_ATTR_RE.exec(tag);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    if (!rawHref) continue;
    const decodedHref = rawHref.replace(/&amp;/gi, "&").trim();
    const normalizedHref = normalizeComparableUrl(decodedHref);
    if (normalizedHref && normalizedTargets.has(normalizedHref)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether an ORCID public API `/researcher-urls` JSON payload contains
 * a researcher URL pointing back to one of the user's profile/actor URLs.
 */
export function hasMatchingOrcidResearcherUrl(payload: unknown, targetUrls: string[]): boolean {
  const normalizedTargets = new Set(
    targetUrls.map((u) => normalizeComparableUrl(u)).filter((u): u is string => Boolean(u)),
  );
  if (normalizedTargets.size === 0 || !payload || typeof payload !== "object") return false;

  const list = (payload as { "researcher-url"?: unknown })["researcher-url"];
  if (!Array.isArray(list)) return false;

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const urlObj = (item as { url?: unknown }).url;
    const rawUrl =
      typeof urlObj === "string"
        ? urlObj
        : urlObj && typeof urlObj === "object" && typeof (urlObj as { value?: unknown }).value === "string"
          ? (urlObj as { value: string }).value
          : "";
    if (!rawUrl) continue;
    const normalized = normalizeComparableUrl(rawUrl);
    if (normalized && normalizedTargets.has(normalized)) {
      return true;
    }
  }
  return false;
}
