// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, RequestHandler, Response } from "express";

export interface IdempotencyMiddlewareOptions {
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
}

interface CachedIdempotencyEntry {
  statusCode: number;
  body: unknown;
  isJson: boolean;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 2000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

/**
 * Creates an in-memory Idempotency-Key middleware that:
 * - Passes through requests without an `Idempotency-Key` header
 * - Rejects keys exceeding 256 characters with HTTP 400
 * - Rejects concurrent duplicate in-flight requests with HTTP 409
 * - Replays cached `< 500` responses within `ttlMs` with `Idempotency-Replayed: true`
 * - Evicts expired and oldest entries when exceeding `maxEntries`
 */
export function createIdempotencyMiddleware(options?: IdempotencyMiddlewareOptions): RequestHandler {
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const cache = new Map<string, CachedIdempotencyEntry>();
  const inFlight = new Set<string>();

  return (req: Request, res: Response, next) => {
    const key = req.get("idempotency-key")?.trim();
    if (!key) {
      next();
      return;
    }

    if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      res.status(400).json({ error: "Idempotency-Key must be at most 256 characters" });
      return;
    }

    const userId = (req as { user?: { id?: number | string | undefined } }).user?.id;
    const cacheKey = `${req.method}:${req.baseUrl}${req.path}:${userId ?? req.ip ?? "anon"}:${key}`;

    if (inFlight.has(cacheKey)) {
      res.status(409).json({ error: "A request with this Idempotency-Key is already in progress" });
      return;
    }

    const existing = cache.get(cacheKey);
    if (existing) {
      if (Date.now() < existing.expiresAt) {
        res.setHeader("Idempotency-Replayed", "true");
        if (existing.isJson) {
          res.status(existing.statusCode).json(existing.body);
        } else {
          res.status(existing.statusCode).send(existing.body);
        }
        return;
      }
      cache.delete(cacheKey);
    }

    inFlight.add(cacheKey);
    let settled = false;
    let captured = false;

    const cleanupInFlight = (): void => {
      if (!settled) {
        settled = true;
        inFlight.delete(cacheKey);
      }
    };

    const storeResponse = (statusCode: number, body: unknown, isJson: boolean): void => {
      if (captured) return;
      captured = true;
      cleanupInFlight();

      if (statusCode < 500 && maxEntries > 0) {
        const now = Date.now();
        if (cache.has(cacheKey)) {
          cache.delete(cacheKey);
        }
        if (cache.size >= maxEntries) {
          for (const [entryKey, entry] of cache) {
            if (now >= entry.expiresAt) {
              cache.delete(entryKey);
            }
          }
          while (cache.size >= maxEntries) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey === undefined) break;
            cache.delete(oldestKey);
          }
        }
        cache.set(cacheKey, {
          statusCode,
          body,
          isJson,
          expiresAt: now + ttlMs,
        });
      }
    };

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    res.json = ((body?: unknown): Response => {
      storeResponse(res.statusCode, body, true);
      return originalJson(body);
    }) as typeof res.json;

    res.send = ((body?: unknown): Response => {
      if (
        !captured &&
        (typeof body === "string" || (body !== null && typeof body === "object" && !Buffer.isBuffer(body)))
      ) {
        storeResponse(res.statusCode, body, false);
      } else {
        cleanupInFlight();
      }
      return originalSend(body);
    }) as typeof res.send;

    res.on("finish", cleanupInFlight);
    res.on("close", cleanupInFlight);

    next();
  };
}

/**
 * Shared Idempotency-Key middleware instance for mutating Space creation endpoints.
 */
export const spaceIdempotencyMiddleware: RequestHandler = createIdempotencyMiddleware();
