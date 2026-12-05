// SPDX-License-Identifier: AGPL-3.0-or-later

import rateLimit from "express-rate-limit";
import { RedisRateLimitStore, resolveRateLimitStore } from "./redis-store.js";

export { MinimalRedisClient, RedisRateLimitStore, resolveRateLimitStore } from "./redis-store.js";

const trackedStores: RedisRateLimitStore[] = [];

function trackRateLimitStore(prefix: string): ReturnType<typeof resolveRateLimitStore> {
  const store = resolveRateLimitStore(prefix);
  if (store instanceof RedisRateLimitStore) {
    trackedStores.push(store);
  }
  return store;
}

/**
 * Shuts down all tracked rate-limiter stores (clearing cleanup timers and disconnecting Redis clients).
 */
export function shutdownRateLimiters(): void {
  for (const store of trackedStores) {
    store.shutdown();
  }
}

/**
 * Standard API rate limiter middleware to protect routes against brute-force and DoS attacks.
 * Configured with test-bypass support, distributed Redis store support, and generous allowance
 * suitable for SPA + API polling.
 */
export const defaultApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 10000),
  store: trackRateLimitStore("rl:api:"),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    (process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true") ||
    req.path === "/health" ||
    req.path === "/health/ready" ||
    req.path === "/metrics" ||
    req.path.startsWith("/thumbnails") ||
    req.path.startsWith("/api/thumbnails") ||
    req.path.startsWith("/uploads") ||
    req.path.startsWith("/vscode-static") ||
    req.path.startsWith("/static"),
  message: { error: "Too many requests, please try again later." },
});

/**
 * Strict authentication rate limiter (e.g. login, token issuance, registration)
 * to defend against credential stuffing and brute-force password cracking.
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["AUTH_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 60),
  store: trackRateLimitStore("rl:auth:"),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Too many authentication attempts, please try again later." },
});

function userOrIpKeyGenerator(req: {
  user?: { userId?: number | string | undefined; id?: number | string | undefined } | undefined;
  ip?: string | undefined;
  socket?: { remoteAddress?: string | undefined } | undefined;
}): string {
  const uid = req.user?.userId ?? req.user?.id;
  if (uid !== undefined && uid !== null && String(uid).length > 0) {
    return `user:${String(uid)}`;
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

/**
 * Compute-intensive simulation rate limiter to prevent cluster queue flooding.
 */
export const simulateRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: Number(process.env["SIM_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 30),
  store: trackRateLimitStore("rl:sim:"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Simulation dispatch rate limit exceeded. Please wait before submitting more jobs." },
});

/**
 * Package publish rate limiter to protect disk/storage and indexing workers from upload floods.
 */
export const publishRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["PUBLISH_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 30),
  store: trackRateLimitStore("rl:publish:"),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Package publish rate limit exceeded. Please wait before publishing more versions." },
});

/**
 * AI chat rate limiter to protect hosted LLM endpoints and SSE connections from abuse.
 */
export const aiChatRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["AI_CHAT_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 60),
  store: trackRateLimitStore("rl:ai:"),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "AI chat rate limit exceeded. Please wait before sending more requests." },
});

/**
 * Billing rate limiter to protect payment intent, checkout, top-up, and invoice endpoints.
 */
export const billingRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  store: trackRateLimitStore("rl:billing:"),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env["NODE_ENV"] === "test",
  message: { error: "Too many billing requests. Please try again later." },
});

/**
 * Public waitlist and inquiry rate limiter backed by the shared Redis-capable rate-limit store.
 */
export const waitlistRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["WAITLIST_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 10),
  store: trackRateLimitStore("rl:waitlist:"),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Too many requests. Please try again in a few minutes." },
});

/**
 * Social write rate limiter for post creation, edits, deletions, follows, and abuse reports.
 */
export const socialWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["SOCIAL_WRITE_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 60),
  store: trackRateLimitStore("rl:social-write:"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Social write rate limit exceeded. Please try again later." },
});

/**
 * Social engagement rate limiter for likes, bookmarks, reposts, poll votes, and relationship toggles.
 */
export const socialEngageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env["SOCIAL_ENGAGE_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 200),
  store: trackRateLimitStore("rl:social-engage:"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Social engagement rate limit exceeded. Please try again later." },
});

/**
 * Rate limiter for expensive read/query/render endpoints (GraphQL, SPARQL, OG image generation).
 */
export const expensiveReadLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: Number(process.env["EXPENSIVE_READ_RATE_LIMIT_MAX"]) || (process.env["NODE_ENV"] === "test" ? 100000 : 120),
  store: trackRateLimitStore("rl:expensive-read:"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true",
  message: { error: "Rate limit exceeded. Please try again shortly." },
});
