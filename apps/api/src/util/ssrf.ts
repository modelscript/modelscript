// SPDX-License-Identifier: AGPL-3.0-or-later

import dns from "node:dns/promises";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

const INITIAL_GLOBAL_FETCH = globalThis.fetch;

function buildPrivateIpv6BlockList(): net.BlockList {
  const bl = new net.BlockList();
  bl.addSubnet("::", 128, "ipv6"); // Unspecified
  bl.addSubnet("::1", 128, "ipv6"); // Loopback
  bl.addSubnet("::", 96, "ipv6"); // IPv4-compatible IPv6
  bl.addSubnet("::ffff:0:0", 96, "ipv6"); // IPv4-mapped IPv6
  bl.addSubnet("0:0:0:0:ffff:0:0:0", 96, "ipv6"); // IPv4-translated IPv6 (SIIT)
  bl.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64 well-known
  bl.addSubnet("64:ff9b:1::", 48, "ipv6"); // NAT64 local-use
  bl.addSubnet("100::", 64, "ipv6"); // Discard-only prefix
  bl.addSubnet("2001::", 32, "ipv6"); // Teredo tunneling
  bl.addSubnet("2001:2::", 48, "ipv6"); // Benchmarking
  bl.addSubnet("2001:10::", 28, "ipv6"); // ORCHID
  bl.addSubnet("2001:20::", 28, "ipv6"); // ORCHIDv2
  bl.addSubnet("2001:db8::", 32, "ipv6"); // Documentation
  bl.addSubnet("2002::", 16, "ipv6"); // 6to4
  bl.addSubnet("fc00::", 7, "ipv6"); // Unique local addresses (ULA)
  bl.addSubnet("fe80::", 10, "ipv6"); // Link-local
  bl.addSubnet("fec0::", 10, "ipv6"); // Deprecated site-local
  bl.addSubnet("ff00::", 8, "ipv6"); // Multicast
  return bl;
}

function buildLoopbackOrMetadataIpv6BlockList(): net.BlockList {
  const bl = new net.BlockList();
  bl.addSubnet("::", 128, "ipv6"); // Unspecified
  bl.addSubnet("::1", 128, "ipv6"); // Loopback
  bl.addSubnet("fe80::", 10, "ipv6"); // Link-local
  return bl;
}

const PRIVATE_IPV6_BLOCKLIST = buildPrivateIpv6BlockList();
const LOOPBACK_OR_METADATA_IPV6_BLOCKLIST = buildLoopbackOrMetadataIpv6BlockList();

/**
 * Parses an IPv6 address literal (compressed, full, leading-zero, or mixed IPv4 dotted-quad)
 * into a canonical 128-bit unsigned bigint. Returns null on invalid syntax or zone IDs.
 */
export function parseIpv6ToBigInt(rawIp: string): bigint | null {
  const ip = rawIp.trim();
  if (!ip || ip.includes("%") || !net.isIPv6(ip)) {
    return null;
  }

  const dblColonParts = ip.split("::");
  if (dblColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const octets = tok.split(".").map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
          return null;
        }
        words.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        words.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        words.push(Number.parseInt(tok, 16));
      }
    }
    return words;
  };

  let allWords: number[];
  if (dblColonParts.length === 2) {
    const left = parseSide(dblColonParts[0]!);
    const right = parseSide(dblColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    allWords = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const words = parseSide(dblColonParts[0]!);
    if (!words || words.length !== 8) return null;
    allWords = words;
  }

  let acc = 0n;
  for (const w of allWords) {
    acc = (acc << 16n) | BigInt(w);
  }
  return acc;
}

function extractEmbeddedIpv4FromIpv6(v6: bigint): [number, number, number, number] | null {
  const top96 = v6 >> 32n;
  const isIpv4Compat = top96 === 0n && v6 > 1n;
  const isIpv4Mapped = top96 === 0xffffn;
  const isIpv4Translated = top96 === 0xffff0000n;
  const isNat64WellKnown = top96 === 0x0064ff9b0000000000000000n;

  if (isIpv4Compat || isIpv4Mapped || isIpv4Translated || isNat64WellKnown) {
    const low32 = Number(v6 & 0xffffffffn);
    return [(low32 >>> 24) & 0xff, (low32 >>> 16) & 0xff, (low32 >>> 8) & 0xff, low32 & 0xff];
  }
  return null;
}

function bigIntToCanonicalIpv4(v4: [number, number, number, number]): string {
  return `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;
}

export function isPrivateIpv4(b0: number, b1?: number, b2?: number, _b3?: number): boolean {
  return (
    b0 === 0 || // 0.0.0.0/8 current network
    b0 === 10 || // 10.0.0.0/8 private
    b0 === 127 || // 127.0.0.0/8 loopback
    (b0 === 100 && b1 !== undefined && b1 >= 64 && b1 <= 127) || // 100.64.0.0/10 carrier-grade NAT
    (b0 === 169 && b1 === 254) || // 169.254.0.0/16 link-local & AWS metadata
    (b0 === 172 && b1 !== undefined && b1 >= 16 && b1 <= 31) || // 172.16.0.0/12 private
    (b0 === 192 && b1 === 0 && b2 === 0) || // 192.0.0.0/24 IETF
    (b0 === 192 && b1 === 0 && b2 === 2) || // 192.0.2.0/24 TEST-NET-1
    (b0 === 192 && b1 === 88 && b2 === 99) || // 192.88.99.0/24 6to4 relay
    (b0 === 192 && b1 === 168) || // 192.168.0.0/16 private
    (b0 === 198 && b1 !== undefined && (b1 === 18 || b1 === 19)) || // 198.18.0.0/15 benchmarking
    (b0 === 198 && b1 === 51 && b2 === 100) || // 198.51.100.0/24 TEST-NET-2
    (b0 === 203 && b1 === 0 && b2 === 113) || // 203.0.113.0/24 TEST-NET-3
    b0 >= 224 // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved & 255.255.255.255 broadcast
  );
}

export function isPrivateIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed || trimmed.includes("%")) {
    return true;
  }
  if (net.isIPv4(trimmed)) {
    const parts = trimmed.split(".").map(Number);
    return isPrivateIpv4(parts[0]!, parts[1], parts[2], parts[3]);
  }
  if (net.isIPv6(trimmed)) {
    const v6 = parseIpv6ToBigInt(trimmed);
    if (v6 === null) {
      return true;
    }
    if (PRIVATE_IPV6_BLOCKLIST.check(trimmed, "ipv6")) {
      return true;
    }
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6);
    if (embeddedV4) {
      return isPrivateIpv4(embeddedV4[0], embeddedV4[1], embeddedV4[2], embeddedV4[3]);
    }
    return false;
  }
  return false;
}

/**
 * Returns true if the IP address is loopback (127.0.0.0/8, ::1, 0.0.0.0/8, ::)
 * or link-local / cloud instance metadata (169.254.0.0/16, fe80::/10).
 * These addresses must NEVER be reachable via hostname allowlists (e.g., ALLOWED_INTRANET_HOSTS=.corp).
 */
export function isLoopbackOrMetadataIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed || trimmed.includes("%")) {
    return true;
  }
  if (net.isIPv4(trimmed)) {
    const parts = trimmed.split(".").map(Number);
    const b0 = parts[0]!;
    const b1 = parts[1];
    return b0 === 0 || b0 === 127 || (b0 === 169 && b1 === 254);
  }
  if (net.isIPv6(trimmed)) {
    const v6 = parseIpv6ToBigInt(trimmed);
    if (v6 === null) {
      return true;
    }
    if (LOOPBACK_OR_METADATA_IPV6_BLOCKLIST.check(trimmed, "ipv6")) {
      return true;
    }
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6);
    if (embeddedV4) {
      const [b0, b1] = embeddedV4;
      return b0 === 0 || b0 === 127 || (b0 === 169 && b1 === 254);
    }
    return false;
  }
  return false;
}

/**
 * Checks whether a hostname is explicitly allowlisted for airgapped intranet deployments
 * via `ALLOWED_INTRANET_HOSTS` (comma-separated exact hostnames or domain suffixes like `.corp,.internal`).
 */
export function isAllowedIntranetHost(hostname: string): boolean {
  const raw = process.env["ALLOWED_INTRANET_HOSTS"];
  if (!raw) return false;
  const clean = (hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname)
    .trim()
    .toLowerCase();
  if (
    !clean ||
    clean === "localhost" ||
    clean === "0.0.0.0" ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean === "::" ||
    clean === "169.254.169.254" ||
    (net.isIP(clean) && isLoopbackOrMetadataIp(clean))
  ) {
    return false;
  }
  const entries = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const entry of entries) {
    if (entry === "*") continue; // Never allow wildcard all-hosts bypass
    if (entry === clean) return true;
    if (entry.startsWith("*.") && clean.endsWith(entry.slice(1)) && clean.length > entry.length - 1) return true;
    if (entry.startsWith(".") && clean.endsWith(entry) && clean.length > entry.length) return true;
  }
  return false;
}

/**
 * Checks whether an IP address is explicitly allowlisted for airgapped intranet deployments
 * via `ALLOWED_INTRANET_CIDRS` (comma-separated IPs or CIDR blocks like `10.10.0.0/16,192.168.50.10`).
 */
export function isAllowedIntranetIp(ip: string): boolean {
  const raw = process.env["ALLOWED_INTRANET_CIDRS"];
  if (!raw || !ip) return false;
  const trimmedIp = ip.trim().toLowerCase();
  if (!trimmedIp || trimmedIp.includes("%")) return false;
  // Never allow cloud metadata or loopback IPs even if a broad CIDR is misconfigured
  if (isLoopbackOrMetadataIp(trimmedIp)) {
    return false;
  }
  let normalizedIp = trimmedIp;
  if (net.isIPv6(trimmedIp)) {
    const v6 = parseIpv6ToBigInt(trimmedIp);
    if (v6 === null) return false;
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6);
    if (embeddedV4) {
      normalizedIp = bigIntToCanonicalIpv4(embeddedV4);
    }
  }
  if (normalizedIp === "169.254.169.254" || isLoopbackOrMetadataIp(normalizedIp)) {
    return false;
  }
  const family = net.isIPv6(normalizedIp) ? "ipv6" : net.isIPv4(normalizedIp) ? "ipv4" : null;
  if (!family) return false;

  const blockList = new net.BlockList();
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of entries) {
    if (entry.includes("/")) {
      const [subnetIp, prefixStr] = entry.split("/");
      const cleanSubnet = (subnetIp || "").replace(/^::ffff:/i, "").trim();
      const prefix = Number(prefixStr);
      const subFamily = net.isIPv6(cleanSubnet) ? "ipv6" : net.isIPv4(cleanSubnet) ? "ipv4" : null;
      if (subFamily && Number.isInteger(prefix) && prefix >= 0 && prefix <= (subFamily === "ipv6" ? 128 : 32)) {
        try {
          blockList.addSubnet(cleanSubnet, prefix, subFamily);
        } catch {
          // Ignore malformed CIDR
        }
      }
    } else {
      const cleanAddr = entry.replace(/^::ffff:/i, "").trim();
      const addrFamily = net.isIPv6(cleanAddr) ? "ipv6" : net.isIPv4(cleanAddr) ? "ipv4" : null;
      if (addrFamily) {
        try {
          blockList.addAddress(cleanAddr, addrFamily);
        } catch {
          // Ignore malformed IP
        }
      }
    }
  }
  return blockList.check(normalizedIp, family);
}

/**
 * Resolves a hostname via DNS and asserts that none of the resolved IP addresses
 * point to loopback, private, carrier-grade NAT, or cloud metadata ranges
 * (unless explicitly allowlisted via ALLOWED_INTRANET_HOSTS or ALLOWED_INTRANET_CIDRS,
 * which still never permits loopback or link-local metadata IPs).
 * Protects against DNS rebinding (TOCTOU) attacks.
 */
export async function resolveAndValidatePublicHost(
  hostname: string,
  resolver?: (host: string) => Promise<{ address: string; family: number }[]>,
): Promise<string[]> {
  const rawClean = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const cleanHost = rawClean.toLowerCase().replace(/\.+$/, "");
  if (!cleanHost || cleanHost.includes("%")) {
    throw new Error(`SSRF Blocked: invalid host '${hostname}'`);
  }
  const hostAllowlisted = isAllowedIntranetHost(cleanHost);
  const airgapEnforced = process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";

  // If already a literal IP address, validate directly without network lookup
  if (net.isIP(cleanHost)) {
    if (isLoopbackOrMetadataIp(cleanHost)) {
      throw new Error(`SSRF Blocked: ${hostname} is a private IP address (${cleanHost})`);
    }
    if (isPrivateIp(cleanHost) && !hostAllowlisted && !isAllowedIntranetIp(cleanHost)) {
      throw new Error(`SSRF Blocked: ${hostname} is a private IP address (${cleanHost})`);
    }
    if (airgapEnforced && !isAllowedIntranetIp(cleanHost)) {
      throw new Error(
        `Air-Gap Egress Blocked: Outbound connection to IP '${cleanHost}' is forbidden in air-gapped mode`,
      );
    }
    return [cleanHost];
  }

  if (airgapEnforced && !hostAllowlisted) {
    throw new Error(
      `Air-Gap Egress Blocked: Outbound connection to external host '${hostname}' is forbidden in air-gapped mode`,
    );
  }

  let addresses: { address: string; family: number }[];
  try {
    if (resolver) {
      addresses = await resolver(cleanHost);
    } else {
      addresses = await dns.lookup(cleanHost, { all: true });
    }
  } catch (err: unknown) {
    throw new Error(`DNS resolution failed for host '${hostname}': ${(err as Error).message}`, { cause: err });
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`SSRF Blocked: ${hostname} resolved to 0 IP addresses`);
  }

  for (const entry of addresses) {
    if (!entry.address || entry.address.includes("%") || net.isIP(entry.address) === 0) {
      throw new Error(`SSRF Blocked: ${hostname} resolved to invalid IP ${entry.address}`);
    }
    if (isLoopbackOrMetadataIp(entry.address)) {
      throw new Error(`SSRF Blocked: ${hostname} resolves to private IP ${entry.address}`);
    }
    if (isPrivateIp(entry.address) && !hostAllowlisted && !isAllowedIntranetIp(entry.address)) {
      throw new Error(`SSRF Blocked: ${hostname} resolves to private IP ${entry.address}`);
    }
  }

  return addresses.map((a) => a.address);
}

/**
 * Validates and asserts that a URL string is safe for server-side outbound requests (synchronous string checks).
 * Checks for valid HTTP/HTTPS protocol and rejects local, private, and metadata network targets
 * (unless explicitly allowlisted via ALLOWED_INTRANET_HOSTS or ALLOWED_INTRANET_CIDRS).
 * Returns the parsed and validated URL object.
 */
export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Forbidden protocol: ${parsed.protocol}`);
  }

  const rawHostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  // Strip IPv6 brackets if present for IP checking
  const hostname = rawHostname.startsWith("[") && rawHostname.endsWith("]") ? rawHostname.slice(1, -1) : rawHostname;
  if (!hostname || hostname.includes("%")) {
    throw new Error(`Forbidden host: ${rawHostname}`);
  }

  const intranetAllowed = isAllowedIntranetHost(hostname) || (net.isIP(hostname) && isAllowedIntranetIp(hostname));
  if (intranetAllowed) {
    return parsed;
  }

  const airgapEnforced = process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";

  // Reject local and internal hostnames
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "::" ||
    hostname === "0.0.0.0" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".home") ||
    hostname.endsWith(".corp") ||
    hostname.endsWith(".intranet")
  ) {
    throw new Error(`Forbidden host: ${rawHostname}`);
  }

  // Reject numeric IP encodings (e.g. hex, octal, single-integer decimal IP)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(hostname)) {
    throw new Error(`Forbidden numeric host: ${rawHostname}`);
  }

  // Check IPv4 / IPv6 addresses
  if (net.isIP(hostname)) {
    if (net.isIPv4(hostname)) {
      const parts = hostname.split(".").map(Number);
      const [b0, b1, b2, b3] = parts;
      if (isPrivateIpv4(b0!, b1, b2, b3)) {
        throw new Error(`Forbidden private IPv4: ${rawHostname}`);
      }
    } else if (net.isIPv6(hostname)) {
      if (isPrivateIp(hostname)) {
        throw new Error(`Forbidden private IPv6: ${rawHostname}`);
      }
    }
  }

  if (airgapEnforced) {
    throw new Error(
      `Air-Gap Egress Blocked: Outbound connection to external host '${rawHostname}' is forbidden in air-gapped mode`,
    );
  }

  return parsed;
}

/**
 * Validate that a URL is safe for server-side outbound requests.
 * Checks for valid HTTP/HTTPS protocol and rejects local, private, and metadata network targets.
 */
export function isSafePublicUrl(rawUrl: string): boolean {
  try {
    assertSafePublicUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asynchronously validates URL syntax, protocol, and executes pre-flight DNS resolution
 * to ensure no target domain resolves to a private or internal IP address (anti-DNS rebinding).
 */
export async function assertSafePublicUrlAsync(
  rawUrl: string,
  resolver?: (host: string) => Promise<{ address: string; family: number }[]>,
): Promise<URL> {
  const parsed = assertSafePublicUrl(rawUrl);
  await resolveAndValidatePublicHost(parsed.hostname, resolver);
  return parsed;
}

/**
 * Asynchronously checks if a URL is safe including DNS pre-flight verification.
 */
export async function isSafePublicUrlAsync(
  rawUrl: string,
  resolver?: (host: string) => Promise<{ address: string; family: number }[]>,
): Promise<boolean> {
  try {
    await assertSafePublicUrlAsync(rawUrl, resolver);
    return true;
  } catch {
    return false;
  }
}

function createPinnedUndiciAgent(expectedHostname: string, resolvedIps: string[]): Agent {
  const cleanExpected = (
    expectedHostname.startsWith("[") && expectedHostname.endsWith("]")
      ? expectedHostname.slice(1, -1)
      : expectedHostname
  )
    .toLowerCase()
    .replace(/\.+$/, "");

  const pinnedEntries = resolvedIps.map((address) => ({
    address,
    family: net.isIPv6(address) ? 6 : 4,
  }));

  return new Agent({
    connect: {
      lookup: (hostname, opts, cb) => {
        const cleanReqHost = hostname.toLowerCase().replace(/\.+$/, "");
        if (cleanReqHost !== cleanExpected) {
          cb(new Error(`SSRF Blocked: DNS pinning mismatch for '${hostname}'`), "", 4);
          return;
        }
        const wantsAll = Boolean(opts && typeof opts === "object" && (opts as { all?: boolean }).all);
        if (wantsAll) {
          (cb as unknown as (err: null, addresses: { address: string; family: number }[]) => void)(null, pinnedEntries);
        } else {
          const first = pinnedEntries[0]!;
          cb(null, first.address, first.family);
        }
      },
    },
  });
}

/**
 * Safely fetches a URL after validating that it is a safe public endpoint,
 * pinning resolved DNS IPs at the TCP/TLS socket layer to prevent DNS rebinding (TOCTOU).
 */
export async function safePublicFetch(
  targetUrl: string | URL,
  init?: RequestInit,
  resolver?: (host: string) => Promise<{ address: string; family: number }[]>,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  let currentUrl = typeof targetUrl === "string" ? targetUrl : targetUrl.href;
  const maxRedirects = 5;
  let currentInit: RequestInit = {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(15_000),
  };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const urlObj = assertSafePublicUrl(currentUrl);
    const resolvedIps = await resolveAndValidatePublicHost(urlObj.hostname, resolver);

    const activeFetch = fetchImpl ?? (globalThis.fetch !== INITIAL_GLOBAL_FETCH ? globalThis.fetch : undefined);
    let response: Response;
    let pinnedAgent: Agent | null = null;

    if (activeFetch) {
      response = await activeFetch(urlObj.href, {
        ...currentInit,
        redirect: "manual",
      });
    } else {
      pinnedAgent = createPinnedUndiciAgent(urlObj.hostname, resolvedIps);
      try {
        response = (await undiciFetch(urlObj.href, {
          ...(currentInit as unknown as Parameters<typeof undiciFetch>[1]),
          dispatcher: pinnedAgent,
          redirect: "manual",
        })) as unknown as Response;
      } catch (err) {
        await pinnedAgent.close().catch(() => {});
        throw err;
      }
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        if (pinnedAgent) {
          void pinnedAgent.close().catch(() => {});
        }
        return response;
      }
      if (hop === maxRedirects) {
        await response.body?.cancel().catch(() => {});
        if (pinnedAgent) {
          await pinnedAgent.close().catch(() => {});
        }
        throw new Error("Too many redirects in safePublicFetch");
      }
      await response.body?.cancel().catch(() => {});
      if (pinnedAgent) {
        await pinnedAgent.close().catch(() => {});
      }
      const nextUrlObj = new URL(location, urlObj.href);
      if (nextUrlObj.origin !== urlObj.origin) {
        // Strip sensitive credentials/signatures on cross-origin redirects
        if (currentInit.headers) {
          const strippedHeaders = new Headers(currentInit.headers);
          strippedHeaders.delete("authorization");
          strippedHeaders.delete("signature");
          strippedHeaders.delete("signature-input");
          strippedHeaders.delete("cookie");
          strippedHeaders.delete("x-api-key");
          currentInit = { ...currentInit, headers: strippedHeaders };
        }
      }
      currentUrl = nextUrlObj.href;
      continue;
    }

    if (pinnedAgent) {
      void pinnedAgent.close().catch(() => {});
    }
    return response;
  }

  throw new Error("Too many redirects in safePublicFetch");
}
