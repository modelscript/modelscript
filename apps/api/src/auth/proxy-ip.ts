// SPDX-License-Identifier: AGPL-3.0-or-later

import type { IncomingMessage } from "node:http";
import net from "node:net";

/**
 * Minimal request shape required for proxy IP inspection across both
 * Express requests and raw Node HTTP upgrade `IncomingMessage` requests.
 */
export interface ProxyAwareRequest {
  headers: IncomingMessage["headers"];
  socket?: { remoteAddress?: string | undefined } | null | undefined;
}

/**
 * Checks whether an IP address is configured as a trusted reverse proxy
 * via `TRUSTED_PROXY_IPS` (or loopback/private container ranges in test/dev).
 */
export function isIpTrustedProxy(ip: string): boolean {
  if (!ip) return false;
  const normalizedIp = ip
    .replace(/^::ffff:/i, "")
    .trim()
    .toLowerCase();
  const trustedList = process.env["TRUSTED_PROXY_IPS"];
  if (trustedList) {
    if (trustedList === "*" && process.env["NODE_ENV"] === "test") return true;
    const entries = trustedList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const blockList = new net.BlockList();
    for (const entry of entries) {
      const lowerEntry = entry.toLowerCase();
      if (lowerEntry === normalizedIp || lowerEntry === ip.toLowerCase()) {
        return true;
      }
      if (entry.includes("/")) {
        const [subnetIp, prefixStr] = entry.split("/");
        const cleanSubnet = (subnetIp || "").replace(/^::ffff:/i, "").trim();
        const prefix = Number(prefixStr);
        const family = net.isIPv6(cleanSubnet) ? "ipv6" : net.isIPv4(cleanSubnet) ? "ipv4" : null;
        if (family && Number.isInteger(prefix) && prefix >= 0 && prefix <= (family === "ipv6" ? 128 : 32)) {
          try {
            blockList.addSubnet(cleanSubnet, prefix, family);
          } catch {
            // Ignore malformed CIDR entry
          }
        }
      } else {
        const cleanAddr = entry.replace(/^::ffff:/i, "").trim();
        const family = net.isIPv6(cleanAddr) ? "ipv6" : net.isIPv4(cleanAddr) ? "ipv4" : null;
        if (family) {
          try {
            blockList.addAddress(cleanAddr, family);
          } catch {
            // Ignore malformed address entry
          }
        }
      }
    }

    const ipFamily = net.isIPv6(normalizedIp) ? "ipv6" : net.isIPv4(normalizedIp) ? "ipv4" : null;
    if (ipFamily && blockList.check(normalizedIp, ipFamily)) {
      return true;
    }
    return false;
  }

  if (process.env["NODE_ENV"] !== "test" && process.env["NODE_ENV"] !== "development") {
    return false;
  }

  // If not explicitly configured, trust loopback and private container subnets in trust-proxy mode or tests
  return (
    normalizedIp === "127.0.0.1" ||
    normalizedIp === "::1" ||
    normalizedIp.startsWith("10.") ||
    normalizedIp.startsWith("172.16.") ||
    normalizedIp.startsWith("172.17.") ||
    normalizedIp.startsWith("172.18.") ||
    normalizedIp.startsWith("172.19.") ||
    normalizedIp.startsWith("172.20.") ||
    normalizedIp.startsWith("172.21.") ||
    normalizedIp.startsWith("172.22.") ||
    normalizedIp.startsWith("172.23.") ||
    normalizedIp.startsWith("172.24.") ||
    normalizedIp.startsWith("172.25.") ||
    normalizedIp.startsWith("172.26.") ||
    normalizedIp.startsWith("172.27.") ||
    normalizedIp.startsWith("172.28.") ||
    normalizedIp.startsWith("172.29.") ||
    normalizedIp.startsWith("172.30.") ||
    normalizedIp.startsWith("172.31.") ||
    normalizedIp.startsWith("192.168.")
  );
}

export const isTrustedProxyIp = isIpTrustedProxy;

/**
 * Extracts the client IP from a request, consulting `x-forwarded-for` right-to-left
 * only when the immediate peer socket is a trusted reverse proxy.
 */
export function extractTrustedClientIp(req: ProxyAwareRequest): string {
  const explicitDisable = process.env["TRUST_PROXY"] === "false";
  const remoteAddr = req.socket?.remoteAddress?.trim() || "";
  const isTest = process.env["NODE_ENV"] === "test";
  const peerIsTrustedProxy = !explicitDisable && (isTest || (Boolean(remoteAddr) && isIpTrustedProxy(remoteAddr)));
  if (peerIsTrustedProxy && typeof req.headers["x-forwarded-for"] === "string") {
    const parts = req.headers["x-forwarded-for"]
      .split(",")
      .map((s) => s.trim())
      .filter((s) => net.isIP(s) !== 0);
    if (parts.length > 0) {
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!isIpTrustedProxy(parts[i]!)) {
          return parts[i]!;
        }
      }
      return parts[0]!;
    }
  }
  return (remoteAddr && net.isIP(remoteAddr) !== 0 ? remoteAddr : "") || "127.0.0.1";
}

/**
 * Resolves the reverse-proxy peer IP address for enterprise header authentication.
 * In production, only `req.socket.remoteAddress` is consulted to prevent header spoofing.
 */
export function resolveProxySourceIp(
  req: ProxyAwareRequest,
  options?: { requireTrustProxyEnvInTest?: boolean | undefined },
): string {
  const remoteAddr = req.socket?.remoteAddress || "";
  const rawXff = req.headers["x-forwarded-for"];
  const xffStr = Array.isArray(rawXff) ? rawXff[0] : rawXff;
  const forwardedFor = typeof xffStr === "string" ? xffStr.split(",")[0]?.trim() : undefined;
  const isTest = process.env["NODE_ENV"] === "test";
  const allowForwarded = isTest && (!options?.requireTrustProxyEnvInTest || process.env["TRUST_PROXY"] === "true");
  return (allowForwarded ? forwardedFor : undefined) || remoteAddr || "";
}
