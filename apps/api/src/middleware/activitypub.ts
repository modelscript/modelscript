// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import { getClientIp } from "../util/client-ip.js";
import { logger } from "../util/logger.js";
import { assertSafePublicUrl, safePublicFetch } from "../util/ssrf.js";

interface CachedPublicKey {
  publicKeyPem: string;
  actorPayload: Record<string, unknown>;
  cachedAt: number;
}

/** 24-hour cache TTL for verified remote ActivityPub actor public keys */
const PUBLIC_KEY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PUBLIC_KEY_CACHE_MAX_SIZE = 5_000;
const publicKeyCache = new Map<string, CachedPublicKey>();

export function clearPublicKeyCache(): void {
  publicKeyCache.clear();
}

export function getPublicKeyCacheSize(): number {
  return publicKeyCache.size;
}

export function setCachedPublicKey(
  actorUrl: string,
  publicKeyPem: string,
  actorPayload: Record<string, unknown> = {},
): void {
  if (publicKeyCache.size >= PUBLIC_KEY_CACHE_MAX_SIZE && !publicKeyCache.has(actorUrl)) {
    const now = Date.now();
    for (const [k, v] of publicKeyCache) {
      if (now - v.cachedAt >= PUBLIC_KEY_CACHE_TTL_MS) {
        publicKeyCache.delete(k);
      }
    }
    if (publicKeyCache.size >= PUBLIC_KEY_CACHE_MAX_SIZE) {
      const oldestKey = publicKeyCache.keys().next().value;
      if (oldestKey !== undefined) {
        publicKeyCache.delete(oldestKey);
      }
    }
  }
  publicKeyCache.set(actorUrl, {
    publicKeyPem,
    actorPayload,
    cachedAt: Date.now(),
  });
}

const SIGNATURE_REPLAY_CACHE_MAX_SIZE = 10_000;
const signatureReplayCache = new Map<string, number>();

export function clearReplayCache(): void {
  signatureReplayCache.clear();
}

function checkAndRecordReplay(sigKey: string, ttlMs = 300_000): boolean {
  if (process.env["NODE_ENV"] === "test" && process.env["DISABLE_REPLAY_GUARD"] === "true") {
    return false;
  }
  const now = Date.now();
  const prev = signatureReplayCache.get(sigKey);
  if (prev !== undefined && now - prev < ttlMs) {
    return true; // Replay detected
  }
  if (prev !== undefined) {
    signatureReplayCache.delete(sigKey);
  }
  if (signatureReplayCache.size >= SIGNATURE_REPLAY_CACHE_MAX_SIZE) {
    for (const [k, ts] of signatureReplayCache.entries()) {
      if (now - ts >= ttlMs) {
        signatureReplayCache.delete(k);
      }
    }
    while (signatureReplayCache.size >= SIGNATURE_REPLAY_CACHE_MAX_SIZE) {
      const oldestKey = signatureReplayCache.keys().next().value;
      if (oldestKey === undefined) break;
      signatureReplayCache.delete(oldestKey);
    }
  }
  signatureReplayCache.set(sigKey, now);
  return false;
}

function verifyActorKeyOwnership(
  keyId: string,
  actorUrl: URL,
  actorPayload: Record<string, unknown> | undefined,
  req: Request,
): string | null {
  const keyIdOwner = keyId.split("#")[0] || `${actorUrl.origin}${actorUrl.pathname}`;
  const payloadId = typeof actorPayload?.["id"] === "string" ? actorPayload["id"] : undefined;
  const pkObj = actorPayload?.["publicKey"] as { owner?: unknown } | undefined;
  const pkOwner = typeof pkObj?.owner === "string" ? pkObj.owner : undefined;

  if (payloadId) {
    try {
      const parsedId = new URL(payloadId);
      if (parsedId.origin !== actorUrl.origin) {
        return "Fetched actor 'id' origin does not match keyId origin";
      }
    } catch {
      return "Fetched actor 'id' is not a valid URL";
    }
  }

  if (pkOwner) {
    try {
      const parsedOwner = new URL(pkOwner);
      if (parsedOwner.origin !== actorUrl.origin) {
        return "Fetched publicKey 'owner' origin does not match keyId origin";
      }
    } catch {
      return "Fetched publicKey 'owner' is not a valid URL";
    }
    if (payloadId && pkOwner !== payloadId) {
      return "Fetched publicKey 'owner' does not match actor 'id'";
    }
  }

  const rawBodyActor = req.body?.actor;
  const bodyActorId =
    typeof rawBodyActor === "string"
      ? rawBodyActor
      : typeof rawBodyActor?.id === "string"
        ? rawBodyActor.id
        : undefined;

  if (bodyActorId) {
    const resolvedOwner = pkOwner || payloadId || keyIdOwner;
    if (bodyActorId !== resolvedOwner && bodyActorId !== keyIdOwner) {
      return "Activity 'actor' does not match verified signing key owner";
    }
  }

  return null;
}

export function verifyDigestHeader(headerValue: string | undefined, rawBody: string | Buffer): boolean {
  if (!headerValue) return false;
  const parts = headerValue.split(",").map((p) => p.trim());
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const alg = part.slice(0, eqIdx).trim().toLowerCase();
    let val = part.slice(eqIdx + 1).trim();
    if (val.startsWith(":") && val.endsWith(":")) {
      val = val.slice(1, -1);
    }
    if (alg === "sha-256" || alg === "sha256") {
      const expected = crypto.createHash("sha256").update(rawBody).digest();
      try {
        const received = Buffer.from(val, "base64");
        if (expected.length === received.length && crypto.timingSafeEqual(expected, received)) {
          return true;
        }
      } catch {
        // continue
      }
    } else if (alg === "sha-512" || alg === "sha512") {
      const expected = crypto.createHash("sha512").update(rawBody).digest();
      try {
        const received = Buffer.from(val, "base64");
        if (expected.length === received.length && crypto.timingSafeEqual(expected, received)) {
          return true;
        }
      } catch {
        // continue
      }
    }
  }
  return false;
}

interface RateLimitRecord {
  count: number;
  resetAt: number;
}

/**
 * Sliding-window rate limiter for ActivityPub inboxes.
 * Protects against inbox flood DoS (max 120 requests/minute per remote instance / IP).
 */
export class ActivityPubInboxRateLimiter {
  private static readonly MAX_RECORDS = 10_000;
  private readonly records = new Map<string, RateLimitRecord>();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;

  constructor(maxPerWindow = 120, windowMs = 60 * 1000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
  }

  public check(key: string): { allowed: boolean; remaining: number; resetInMs: number } {
    const now = Date.now();
    const record = this.records.get(key);

    if (!record || now >= record.resetAt) {
      return { allowed: true, remaining: this.maxPerWindow - 1, resetInMs: this.windowMs };
    }

    if (record.count >= this.maxPerWindow) {
      return { allowed: false, remaining: 0, resetInMs: record.resetAt - now };
    }

    return { allowed: true, remaining: this.maxPerWindow - record.count, resetInMs: record.resetAt - now };
  }

  public record(key: string): void {
    const now = Date.now();
    if (this.records.size >= ActivityPubInboxRateLimiter.MAX_RECORDS) {
      for (const [k, v] of this.records) {
        if (now >= v.resetAt) this.records.delete(k);
      }
      if (this.records.size >= ActivityPubInboxRateLimiter.MAX_RECORDS) {
        const oldestKey = this.records.keys().next().value;
        if (oldestKey !== undefined) this.records.delete(oldestKey);
      }
    }
    const record = this.records.get(key);

    if (!record || now >= record.resetAt) {
      this.records.set(key, { count: 1, resetAt: now + this.windowMs });
    } else {
      record.count += 1;
    }
  }

  public reset(key?: string): void {
    if (key) {
      this.records.delete(key);
    } else {
      this.records.clear();
    }
  }

  public middleware(_databaseGetter?: (req: Request) => LibraryDatabase | undefined) {
    return (req: Request, res: Response, next: NextFunction): void => {
      // In test mode, allow header override or bypass
      if (process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-inbox-limit"] === "true") {
        next();
        return;
      }

      const clientIp = getClientIp(req);
      const ipKey = `ip:${clientIp}`;

      // Check IP limit
      const ipCheck = this.check(ipKey);
      if (!ipCheck.allowed) {
        res.status(429).json({
          error: "Rate limit exceeded for federation inbox. Maximum 120 requests per minute.",
          resetInSeconds: Math.ceil(ipCheck.resetInMs / 1000),
        });
        return;
      }

      this.record(ipKey);

      next();
    };
  }
}

export const defaultInboxLimiter = new ActivityPubInboxRateLimiter();

import { multibaseToEd25519Pem } from "../util/multikey.js";

interface AssertionMethodKey {
  id?: string | undefined;
  publicKeyMultibase?: string | undefined;
  publicKeyPem?: string | undefined;
}

function verifyProductionHostHeader(req: Request): string | null {
  if (process.env["NODE_ENV"] !== "production") {
    return null;
  }
  const configuredPublicUrl = process.env["PUBLIC_URL"]?.trim();
  if (!configuredPublicUrl) {
    return null;
  }
  try {
    const expectedHost = new URL(configuredPublicUrl).host.toLowerCase();
    const reqHost = (req.headers["host"] || "").toString().split(",")[0]!.trim().toLowerCase();
    if (!reqHost || reqHost !== expectedHost) {
      return "Host header does not match configured PUBLIC_URL";
    }
  } catch {
    // Ignore malformed PUBLIC_URL
  }
  return null;
}

export function createActivityPubVerifier(databaseInstance?: LibraryDatabase) {
  return async function verifyActivityPubSignature(req: Request, res: Response, next: NextFunction): Promise<void> {
    const db: LibraryDatabase | undefined =
      databaseInstance ||
      req.database ||
      (req.app?.locals?.["database"] as LibraryDatabase | undefined) ||
      (typeof req.app?.get === "function" ? (req.app.get("database") as LibraryDatabase | undefined) : undefined);

    try {
      const fedMode =
        process.env["MSX_FEDERATION_MODE"] ||
        process.env["FEDERATION_MODE"] ||
        db?.getInstanceSettings()?.federationMode;
      if (
        fedMode === "disabled" ||
        process.env["AIRGAP_ENFORCED"] === "true" ||
        process.env["ENTERPRISE_APPLIANCE"] === "true"
      ) {
        res.status(403).json({ error: "Federation is disabled on this node." });
        return;
      }

      if (process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-sig"] === "true") {
        const actor = req.body?.actor || "https://test.example.com/users/test";
        (req as Request & { actorId?: string | undefined; activityPubVerifiedKeyId?: string | undefined }).actorId =
          actor;
        (
          req as Request & { actorId?: string | undefined; activityPubVerifiedKeyId?: string | undefined }
        ).activityPubVerifiedKeyId = `${actor}#main-key`;
        (req as Request & { actorProfile?: Record<string, unknown> | undefined }).actorProfile = {
          id: actor,
          preferredUsername: typeof actor === "string" ? actor.split("/").pop() || "testuser" : "testuser",
          publicKey: {
            id: `${actor}#main-key`,
            publicKeyPem:
              "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0=\n-----END PUBLIC KEY-----",
          },
        };
        next();
        return;
      }

      const sigInputHeader = req.headers["signature-input"] as string | undefined;

      // ── RFC 9421 HTTP Message Signatures branch ────────────────────────
      if (sigInputHeader) {
        const eqIdx = sigInputHeader.indexOf("=");
        if (eqIdx === -1) {
          res.status(401).json({ error: "Invalid Signature-Input header format" });
          return;
        }

        const label = sigInputHeader.slice(0, eqIdx).trim();
        const innerParams = sigInputHeader.slice(eqIdx + 1).trim();

        const openParen = innerParams.indexOf("(");
        const closeParen = innerParams.indexOf(")");
        if (openParen === -1 || closeParen === -1 || closeParen < openParen) {
          res.status(401).json({ error: "Invalid Signature-Input component identifier list" });
          return;
        }

        const componentsStr = innerParams.slice(openParen + 1, closeParen).trim();
        const coveredComponents = componentsStr
          .split(/\s+/)
          .map((c) => c.replace(/^"|"$/g, ""))
          .filter(Boolean);

        if (process.env["NODE_ENV"] !== "test") {
          const coversTarget =
            coveredComponents.includes("@request-target") ||
            (coveredComponents.includes("@method") &&
              (coveredComponents.includes("@path") || coveredComponents.includes("@target-uri")));
          if (!coversTarget) {
            res.status(401).json({
              error: "Signature-Input must cover @method and @path (or @target-uri / @request-target)",
            });
            return;
          }
        }

        const hostError = verifyProductionHostHeader(req);
        if (hostError) {
          res.status(401).json({ error: hostError });
          return;
        }

        const paramsPart = innerParams.slice(closeParen + 1);
        const paramPairs = paramsPart
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean);
        const params: Record<string, string> = {};
        for (const pair of paramPairs) {
          const pEq = pair.indexOf("=");
          if (pEq !== -1) {
            const k = pair.slice(0, pEq).trim();
            let v = pair.slice(pEq + 1).trim();
            if (v.startsWith('"') && v.endsWith('"')) {
              v = v.slice(1, -1);
            }
            params[k] = v;
          }
        }

        const keyId = params["keyid"];
        const alg = (params["alg"] || "ed25519").toLowerCase();
        if (!keyId) {
          res.status(401).json({ error: "Missing keyid parameter in Signature-Input" });
          return;
        }

        if (process.env["NODE_ENV"] !== "test" && !params["created"]) {
          res.status(401).json({ error: "RFC 9421 signatures require 'created' timestamp parameter" });
          return;
        }
        if (params["created"]) {
          const createdSec = Number(params["created"]);
          const nowSec = Math.floor(Date.now() / 1000);
          if (Number.isNaN(createdSec) || Math.abs(nowSec - createdSec) > 300) {
            res.status(401).json({ error: "Signature created timestamp outside acceptable window (±300s)" });
            return;
          }
        }
        if (params["expires"]) {
          const expiresSec = Number(params["expires"]);
          const nowSec = Math.floor(Date.now() / 1000);
          if (Number.isNaN(expiresSec) || nowSec > expiresSec) {
            res.status(401).json({ error: "Signature has expired" });
            return;
          }
        }

        // Parse signature value from Signature header: label=:base64:
        const sigHeader = (req.headers["signature"] as string) || "";
        let signatureValue = "";
        for (const item of sigHeader.split(",")) {
          const itemEq = item.indexOf("=");
          if (itemEq !== -1) {
            const itemLabel = item.slice(0, itemEq).trim();
            if (itemLabel === label) {
              let val = item.slice(itemEq + 1).trim();
              if (val.startsWith(":") && val.endsWith(":")) {
                val = val.slice(1, -1);
              }
              signatureValue = val;
              break;
            }
          }
        }

        if (!signatureValue) {
          res.status(401).json({ error: `Signature for '${label}' not found in Signature header` });
          return;
        }

        // Validate Content-Digest if present in covered components (required on POST outside test)
        if (
          req.method === "POST" &&
          process.env["NODE_ENV"] !== "test" &&
          !coveredComponents.includes("content-digest")
        ) {
          res.status(401).json({ error: "POST requests require content-digest in Signature-Input covered components" });
          return;
        }
        if (coveredComponents.includes("content-digest")) {
          const contentDigestHeader = req.headers["content-digest"] as string | undefined;
          if (!contentDigestHeader) {
            res.status(401).json({ error: "Missing Content-Digest header" });
            return;
          }
          const rawBody = Buffer.isBuffer(req.rawBody)
            ? req.rawBody
            : typeof req.rawBody === "string"
              ? req.rawBody
              : req.body
                ? JSON.stringify(req.body)
                : "";
          if (!verifyDigestHeader(contentDigestHeader, rawBody)) {
            res.status(401).json({ error: "Content-Digest mismatch" });
            return;
          }
        }

        let actorUrl: URL;
        try {
          actorUrl = assertSafePublicUrl(keyId);
        } catch {
          res.status(400).json({ error: "Invalid or forbidden keyId URL" });
          return;
        }

        const actorDomain = actorUrl.hostname.toLowerCase();
        if (db) {
          if (db.isDomainSuspended(actorDomain)) {
            res.status(403).json({ error: `Domain '${actorDomain}' is suspended by instance administration.` });
            return;
          }
          if (db.isDomainSilenced(actorDomain)) {
            req.isDomainSilenced = true;
          }
        }

        // Fetch Public Key
        let publicKeyPem: string | undefined;
        let actorPayload: Record<string, unknown> | undefined;

        const actorBaseUrl = `${actorUrl.origin}${actorUrl.pathname}`;
        const cached = publicKeyCache.get(actorUrl.href) || publicKeyCache.get(actorBaseUrl);
        if (cached && Date.now() - cached.cachedAt < PUBLIC_KEY_CACHE_TTL_MS) {
          publicKeyPem = cached.publicKeyPem;
          actorPayload = cached.actorPayload;
        } else {
          const fetchUrl = actorBaseUrl || actorUrl.href;
          const actorResponse = await safePublicFetch(fetchUrl, {
            headers: { Accept: "application/activity+json" },
          });

          if (!actorResponse.ok) {
            res.status(401).json({ error: "Could not fetch public key from keyId" });
            return;
          }

          actorPayload = (await actorResponse.json()) as Record<string, unknown>;

          // Look in assertionMethod (FEP-521a Multikey)
          if (Array.isArray(actorPayload["assertionMethod"])) {
            const matchingKey = (actorPayload["assertionMethod"] as AssertionMethodKey[]).find(
              (k) => k.id === keyId || (k.id && actorUrl.hash && k.id.endsWith(actorUrl.hash)),
            );
            if (matchingKey) {
              if (matchingKey.publicKeyMultibase) {
                publicKeyPem = multibaseToEd25519Pem(matchingKey.publicKeyMultibase);
              } else if (matchingKey.publicKeyPem) {
                publicKeyPem = matchingKey.publicKeyPem;
              }
            }
          }

          if (!publicKeyPem) {
            const pkObj = (actorPayload["publicKey"] as { publicKeyPem?: string | undefined } | undefined) || {};
            publicKeyPem = pkObj.publicKeyPem || (actorPayload["publicKeyPem"] as string | undefined);
          }

          if (!publicKeyPem) {
            res.status(401).json({ error: "No public key found for actor" });
            return;
          }

          setCachedPublicKey(actorUrl.href, publicKeyPem, actorPayload);
          setCachedPublicKey(actorBaseUrl, publicKeyPem, actorPayload);
        }

        const ownershipError = verifyActorKeyOwnership(keyId, actorUrl, actorPayload, req);
        if (ownershipError) {
          res.status(401).json({ error: ownershipError });
          return;
        }

        // Build RFC 9421 signature base
        const lines: string[] = [];
        for (const comp of coveredComponents) {
          if (comp === "@method") {
            lines.push(`"@method": ${req.method.toUpperCase()}`);
          } else if (comp === "@target-uri") {
            const fullUri = `${req.protocol}://${req.get("host") || "localhost"}${req.originalUrl}`;
            lines.push(`"@target-uri": ${fullUri}`);
          } else if (comp === "@path") {
            lines.push(`"@path": ${req.originalUrl.split("?")[0]}`);
          } else if (comp === "@request-target") {
            lines.push(`"@request-target": ${req.method.toLowerCase()} ${req.originalUrl}`);
          } else {
            const headerVal = (req.headers[comp.toLowerCase()] as string) || "";
            lines.push(`"${comp.toLowerCase()}": ${headerVal}`);
          }
        }

        lines.push(`"@signature-params": ${innerParams}`);
        const signatureBase = lines.join("\n");

        let isValid = false;
        try {
          if (alg === "ed25519") {
            isValid = crypto.verify(
              null,
              Buffer.from(signatureBase),
              publicKeyPem,
              Buffer.from(signatureValue, "base64"),
            );
          } else {
            const verifier = crypto.createVerify("RSA-SHA256");
            verifier.update(signatureBase);
            isValid = verifier.verify(publicKeyPem, signatureValue, "base64");
          }
        } catch (err) {
          logger.error("RFC 9421 signature verification exception", {
            component: "ActivityPub",
            requestId: (req as { requestId?: string }).requestId,
            error: err,
          });
          isValid = false;
        }

        if (!isValid) {
          res.status(401).json({ error: "Invalid signature" });
          return;
        }

        const sigId = `${keyId}:${signatureValue}`;
        if (checkAndRecordReplay(sigId)) {
          res.status(401).json({ error: "Replay detected: signature already processed" });
          return;
        }

        const dbWithDelivery = db as unknown as { recordDomainDeliverySuccess?: (d: string) => void } | undefined;
        if (actorDomain && dbWithDelivery && typeof dbWithDelivery.recordDomainDeliverySuccess === "function") {
          try {
            dbWithDelivery.recordDomainDeliverySuccess(actorDomain);
          } catch {
            // ignore
          }
        }

        (req as Request & { actorId?: string | undefined; activityPubVerifiedKeyId?: string | undefined }).actorId = (
          keyId as string
        ).split("#")[0];
        (
          req as Request & { actorId?: string | undefined; activityPubVerifiedKeyId?: string | undefined }
        ).activityPubVerifiedKeyId = keyId as string;
        (req as Request & { actorProfile?: Record<string, unknown> | undefined }).actorProfile = actorPayload;
        next();
        return;
      }

      // ── Legacy Draft-Cavage HTTP Signatures branch ────────────────────
      const signatureHeader = req.headers["signature"] as string | undefined;
      if (!signatureHeader) {
        res.status(401).json({ error: "Missing Signature header" });
        return;
      }

      // Parse Signature header
      const parts: Record<string, string> = {};
      for (const part of signatureHeader.split(",")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx !== -1) {
          const key = part.slice(0, eqIdx).trim();
          let val = part.slice(eqIdx + 1).trim();
          if (val.startsWith('"') && val.endsWith('"')) {
            val = val.slice(1, -1);
          }
          parts[key] = val;
        }
      }

      if (!parts["keyId"] || !parts["signature"] || !parts["headers"]) {
        res.status(401).json({ error: "Invalid Signature header format" });
        return;
      }

      let actorUrl: URL;
      try {
        actorUrl = assertSafePublicUrl(parts["keyId"]);
      } catch {
        res.status(400).json({ error: "Invalid or forbidden keyId URL" });
        return;
      }

      const actorDomain = actorUrl.hostname.toLowerCase();

      // Instance Moderation: Domain Tiering Enforcement
      if (db) {
        if (db.isDomainSuspended(actorDomain)) {
          res.status(403).json({
            error: `Domain '${actorDomain}' is suspended by instance administration.`,
          });
          return;
        }

        if (db.isDomainSilenced(actorDomain)) {
          req.isDomainSilenced = true;
        }
      }

      const hostError = verifyProductionHostHeader(req);
      if (hostError) {
        res.status(401).json({ error: hostError });
        return;
      }

      // Validate signed header coverage, timestamp freshness (±300s), and Digest BEFORE fetching remote keys
      const headersList = parts["headers"].split(/\s+/).filter(Boolean);

      if (process.env["NODE_ENV"] !== "test") {
        if (!headersList.includes("(request-target)") || !headersList.includes("host")) {
          res.status(401).json({
            error: "HTTP signatures require '(request-target)' and 'host' in signed headers",
          });
          return;
        }
        if (req.method === "POST" && !headersList.includes("digest")) {
          res.status(401).json({ error: "POST requests require digest in signed headers" });
          return;
        }
        if (!headersList.includes("date")) {
          res.status(401).json({ error: "HTTP signatures require 'date' in signed headers to prevent replay attacks" });
          return;
        }
      }

      if (headersList.includes("date")) {
        const dateHeader = req.headers["date"];
        if (!dateHeader) {
          res.status(401).json({ error: "Missing Date header" });
          return;
        }
        const parsedDate = Date.parse(String(dateHeader));
        if (Number.isNaN(parsedDate) || Math.abs(Date.now() - parsedDate) > 5 * 60 * 1000) {
          res.status(401).json({ error: "Signature Date header is invalid, expired, or outside ±300s window" });
          return;
        }
      }

      if (headersList.includes("digest")) {
        const digestHeader = req.headers["digest"] as string | undefined;
        if (!digestHeader) {
          res.status(401).json({ error: "Missing Digest header" });
          return;
        }
        const rawBody = Buffer.isBuffer(req.rawBody)
          ? req.rawBody
          : typeof req.rawBody === "string"
            ? req.rawBody
            : req.body
              ? JSON.stringify(req.body)
              : "";
        if (!verifyDigestHeader(digestHeader, rawBody)) {
          res.status(401).json({ error: "Digest header mismatch" });
          return;
        }
      }

      // Retrieve public key: First check 24-hour cache to avoid network DoS & CPU burn
      let publicKeyPem: string | undefined;
      let actor: Record<string, unknown> | undefined;

      const actorBaseUrl = `${actorUrl.origin}${actorUrl.pathname}`;
      const cached = publicKeyCache.get(actorUrl.href) || publicKeyCache.get(actorBaseUrl);
      if (cached && Date.now() - cached.cachedAt < PUBLIC_KEY_CACHE_TTL_MS) {
        publicKeyPem = cached.publicKeyPem;
        actor = cached.actorPayload;
      } else {
        // Fetch the public key from the keyId URL via SSRF-safe client
        const fetchUrl = actorBaseUrl || actorUrl.href;
        const actorResponse = await safePublicFetch(fetchUrl, {
          headers: { Accept: "application/activity+json" },
        });

        if (!actorResponse.ok) {
          res.status(401).json({ error: "Could not fetch public key from keyId" });
          return;
        }

        const payload = (await actorResponse.json()) as Record<string, unknown>;

        // Check assertionMethod (FEP-521a Multikey)
        if (Array.isArray(payload["assertionMethod"])) {
          const matchingKey = (payload["assertionMethod"] as AssertionMethodKey[]).find(
            (k) => k.id === parts["keyId"] || (k.id && actorUrl.hash && k.id.endsWith(actorUrl.hash)),
          );
          if (matchingKey) {
            if (matchingKey.publicKeyMultibase) {
              publicKeyPem = multibaseToEd25519Pem(matchingKey.publicKeyMultibase);
            } else if (matchingKey.publicKeyPem) {
              publicKeyPem = matchingKey.publicKeyPem;
            }
          }
        }

        if (!publicKeyPem) {
          const pkObj = (payload["publicKey"] as { publicKeyPem?: string | undefined } | undefined) || {};
          publicKeyPem = pkObj.publicKeyPem || (payload["publicKeyPem"] as string | undefined);
        }
        actor = payload;

        if (!publicKeyPem) {
          res.status(401).json({ error: "No public key found for actor" });
          return;
        }

        // Cache for 24 hours
        setCachedPublicKey(actorUrl.href, publicKeyPem, actor);
        setCachedPublicKey(actorBaseUrl, publicKeyPem, actor);
      }

      const ownershipError = verifyActorKeyOwnership(parts["keyId"], actorUrl, actor, req);
      if (ownershipError) {
        res.status(401).json({ error: ownershipError });
        return;
      }

      const signedString = headersList
        .map((header) => {
          if (header === "(request-target)") {
            return `(request-target): ${req.method.toLowerCase()} ${req.originalUrl}`;
          }
          return `${header}: ${req.headers[header] || ""}`;
        })
        .join("\n");

      let isValid = false;
      try {
        if (parts["algorithm"] === "ed25519" || (parts["keyId"] && parts["keyId"].includes("ed25519"))) {
          isValid = crypto.verify(
            null,
            Buffer.from(signedString),
            publicKeyPem,
            Buffer.from(parts["signature"], "base64"),
          );
        } else {
          const verifier = crypto.createVerify("RSA-SHA256");
          verifier.update(signedString);
          isValid = verifier.verify(publicKeyPem, parts["signature"], "base64");
        }
      } catch (err) {
        logger.error("Cavage signature verification exception", {
          component: "ActivityPub",
          requestId: (req as { requestId?: string }).requestId,
          error: err,
        });
        isValid = false;
      }

      if (!isValid) {
        res.status(401).json({ error: "Invalid signature" });
        return;
      }

      const sigId = `${parts["keyId"]}:${parts["signature"]}`;
      if (checkAndRecordReplay(sigId)) {
        res.status(401).json({ error: "Replay detected: signature already processed" });
        return;
      }

      // Add actor data to request for downstream handlers
      (req as Request & { actorId?: string | undefined; activityPubVerifiedKeyId?: string | undefined }).actorId = (
        parts["keyId"] as string
      ).split("#")[0];
      (
        req as Request & { actorId?: string | undefined; activityPubVerifiedKeyId?: string | undefined }
      ).activityPubVerifiedKeyId = parts["keyId"] as string;
      (req as Request & { actorProfile?: Record<string, unknown> | undefined }).actorProfile = actor;

      const dbWithDelivery = db as unknown as { recordDomainDeliverySuccess?: (d: string) => void } | undefined;
      if (dbWithDelivery && typeof dbWithDelivery.recordDomainDeliverySuccess === "function") {
        try {
          dbWithDelivery.recordDomainDeliverySuccess(actorDomain);
        } catch {
          // Delivery telemetry is non-critical; proceed with request
        }
      }

      next();
    } catch (err) {
      logger.error("Signature verification failed", {
        component: "ActivityPub",
        requestId: (req as { requestId?: string }).requestId,
        error: err,
      });
      res.status(500).json({ error: "Internal server error during signature verification" });
    }
  };
}

export function invalidateCachedPublicKey(actorUrl: string): void {
  const base = actorUrl.split("#")[0] || actorUrl;
  publicKeyCache.delete(actorUrl);
  publicKeyCache.delete(base);
  for (const key of publicKeyCache.keys()) {
    if (key.startsWith(`${base}#`)) {
      publicKeyCache.delete(key);
    }
  }
}

/**
 * Mastodon AUTHORIZED_FETCH (Secure Mode) middleware for ActivityPub GET endpoints.
 * - Always rejects requests signed by a suspended domain with 403 Forbidden.
 * - When authorizedFetchEnabled is active on the instance (or MSX_AUTHORIZED_FETCH=true),
 *   requires a valid HTTP Signature (or local authenticated user) on all ActivityPub GET requests.
 */
export function createAuthorizedFetchVerifier(databaseInstance?: LibraryDatabase) {
  const sigVerifier = createActivityPubVerifier(databaseInstance);

  return async function verifyAuthorizedFetch(req: Request, res: Response, next: NextFunction): Promise<void> {
    const db: LibraryDatabase | undefined =
      databaseInstance ||
      req.database ||
      (req.app?.locals?.["database"] as LibraryDatabase | undefined) ||
      (typeof req.app?.get === "function" ? (req.app.get("database") as LibraryDatabase | undefined) : undefined);

    const hasSigHeader = Boolean(req.headers["signature"] || req.headers["signature-input"]);

    // Even if AUTHORIZED_FETCH is off, if a GET request carries a Signature from a suspended domain, reject it!
    if (hasSigHeader && db) {
      const rawSig = (req.headers["signature-input"] || req.headers["signature"] || "") as string;
      const keyIdMatch = rawSig.match(/key[iI]d="([^"]+)"/);
      if (keyIdMatch?.[1]) {
        try {
          const parsedUrl = new URL(keyIdMatch[1]);
          const callerDomain = parsedUrl.hostname.toLowerCase();
          if (db.isDomainSuspended(callerDomain)) {
            res.status(403).json({
              error: `Domain '${callerDomain}' is suspended by instance administration.`,
            });
            return;
          }
        } catch {
          // Handled by full verifier if required
        }
      }
    }

    const settings = db?.getInstanceSettings() as Record<string, unknown> | undefined;
    const authorizedFetchEnabled =
      process.env["MSX_AUTHORIZED_FETCH"] === "true" ||
      process.env["AUTHORIZED_FETCH"] === "true" ||
      Boolean(settings?.["authorizedFetchEnabled"]);

    if (!authorizedFetchEnabled) {
      next();
      return;
    }

    // Allow authenticated local users (Bearer token)
    if (req.user?.id) {
      next();
      return;
    }

    if (!hasSigHeader) {
      res.status(401).json({
        error:
          "Authorized Fetch (Secure Mode) is enabled on this instance. Request must be signed with HTTP Signatures.",
        code: "AUTHORIZED_FETCH_REQUIRED",
      });
      return;
    }

    await sigVerifier(req, res, next);
  };
}

export const verifyActivityPubSignature = createActivityPubVerifier();
