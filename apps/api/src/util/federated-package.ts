// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ActivityPub-style federated package specifier utilities.
 *
 * Supported forms:
 *   - Bare / stdlib:     `Modelica`, `SysML`
 *   - Local scoped:      `@alice/propulsion`
 *   - Federated scoped:  `@alice@modelscript.net/propulsion`, `@aero@network.mit.edu/nozzle`
 */

const FEDERATED_PACKAGE_NAME_RE = /^(?:@([a-zA-Z0-9._-]+)(?:@([a-zA-Z0-9.-]+(?::\d{1,5})?))?\/)?([a-zA-Z0-9._-]+)$/;

export interface ParsedFederatedPackage {
  /** Normalized full specifier, e.g. "@alice@modelscript.net/propulsion", "@alice/propulsion", or "Modelica". */
  raw: string;
  /** Local package name without federated node suffix, e.g. "@alice/propulsion" or "Modelica". */
  localName: string;
  /** Scope without leading '@', e.g. "alice", or null for unscoped packages. */
  scope: string | null;
  /** Lowercase federated node host (with optional port), e.g. "modelscript.net", or null if unspecified. */
  node: string | null;
  /** Base package name without scope, e.g. "propulsion". */
  packageName: string;
  /** True when an explicit `@node` segment was provided. */
  isFederated: boolean;
}

export interface ResolvedFederatedPackageTarget {
  parsed: ParsedFederatedPackage;
  /** Name to query against the local DB / storage (e.g. "@alice/propulsion" for local node, or raw for remote cache). */
  lookupName: string;
  /** Remote origin node host when the package belongs to another federated ModelScript instance, otherwise null. */
  remoteNode: string | null;
  /** Package name to request from the remote node (always without `@node`, e.g. "@aero/nozzle"). */
  remotePackageName: string;
}

function isValidNodeSyntax(node: string): boolean {
  if (
    !node ||
    node.includes("..") ||
    node.startsWith(".") ||
    node.endsWith(".") ||
    node.startsWith("-") ||
    node.endsWith("-")
  ) {
    return false;
  }
  const hostPart = node.split(":")[0] ?? "";
  if (
    !hostPart ||
    hostPart.startsWith("-") ||
    hostPart.endsWith("-") ||
    hostPart.startsWith(".") ||
    hostPart.endsWith(".")
  ) {
    return false;
  }
  // Must have at least one dot (FQDN) or be localhost
  if (hostPart !== "localhost" && !hostPart.includes(".")) {
    return false;
  }
  return true;
}

/**
 * Parses a bare, scoped, or ActivityPub-federated package name (`@scope@node/pkg`).
 * Returns `null` if the string is invalid or contains path traversal sequences.
 */
export function parseFederatedPackageName(name: string): ParsedFederatedPackage | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return null;

  const match = FEDERATED_PACKAGE_NAME_RE.exec(trimmed);
  if (!match) return null;

  const scope = match[1] ?? null;
  const rawNode = match[2] ?? null;
  const packageName = match[3]!;

  if (rawNode !== null) {
    const normalizedNode = rawNode.toLowerCase();
    if (!isValidNodeSyntax(normalizedNode)) return null;
    const localName = `@${scope}/${packageName}`;
    return {
      raw: `@${scope}@${normalizedNode}/${packageName}`,
      localName,
      scope,
      node: normalizedNode,
      packageName,
      isFederated: true,
    };
  }

  if (scope !== null) {
    const localName = `@${scope}/${packageName}`;
    return {
      raw: localName,
      localName,
      scope,
      node: null,
      packageName,
      isFederated: false,
    };
  }

  return {
    raw: packageName,
    localName: packageName,
    scope: null,
    node: null,
    packageName,
    isFederated: false,
  };
}

/**
 * Validates bare (`Modelica`), scoped (`@alice/propulsion`), and federated (`@alice@modelscript.net/propulsion`) names.
 */
export function isValidFederatedPackageName(name: string): boolean {
  return parseFederatedPackageName(name) !== null;
}

/**
 * Returns the canonical local node host from `PUBLIC_URL` (defaulting to `modelscript.net`).
 */
export function getLocalNodeHost(publicUrl?: string): string {
  const raw = (publicUrl || process.env["PUBLIC_URL"] || "https://modelscript.net").trim();
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return "modelscript.net";
  }
}

/**
 * Checks whether a federated node host refers to this local deployment (including flagship shadows).
 */
export function isLocalFederatedNode(node: string | null, publicUrl?: string): boolean {
  if (!node) return true;
  const normalized = node.toLowerCase();
  const localHost = getLocalNodeHost(publicUrl);
  if (normalized === localHost) return true;
  // Shadow subdomains on modelscript.org resolve directly against the local flagship deployment
  if (
    normalized === "registry.modelscript.org" ||
    normalized === "modelscript.org" ||
    normalized === "modelscript.net"
  ) {
    return (
      localHost === "modelscript.net" ||
      localHost.endsWith(".modelscript.org") ||
      localHost === "modelscript.org" ||
      localHost.startsWith("localhost")
    );
  }
  return false;
}

/**
 * Resolves whether a package specifier maps to the local database/storage or to a remote federated ModelScript node.
 */
export function resolveFederatedPackageTarget(name: string, publicUrl?: string): ResolvedFederatedPackageTarget | null {
  const parsed = parseFederatedPackageName(name);
  if (!parsed) return null;

  if (!parsed.node || isLocalFederatedNode(parsed.node, publicUrl)) {
    return {
      parsed,
      lookupName: parsed.localName,
      remoteNode: null,
      remotePackageName: parsed.localName,
    };
  }

  return {
    parsed,
    lookupName: parsed.raw,
    remoteNode: parsed.node,
    remotePackageName: parsed.localName,
  };
}

/**
 * Formats a local package name with its federated node handle (e.g. `@alice/propulsion` -> `@alice@modelscript.net/propulsion`).
 * Unscoped packages (such as `Modelica`) are returned unchanged.
 */
export function formatFederatedPackageName(name: string, node?: string | null): string {
  const parsed = parseFederatedPackageName(name);
  if (!parsed) return name;
  if (!parsed.scope) return parsed.packageName;
  const effectiveNode = (node || parsed.node || getLocalNodeHost()).toLowerCase();
  return `@${parsed.scope}@${effectiveNode}/${parsed.packageName}`;
}

/**
 * SSRF guard for remote federated node hostnames before outbound read-through requests.
 * Rejects IPv4/IPv6 literals, localhost, loopback, link-local, and internal domains.
 */
export function isSafeFederatedNodeHost(node: string): boolean {
  const host = (node.split(":")[0] ?? "").toLowerCase();
  if (!host || !isValidNodeSyntax(node)) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa")
  ) {
    return false;
  }
  // Reject IPv4 literals (e.g. 127.0.0.1, 169.254.169.254, 10.0.0.1)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return false;
  }
  // Reject IPv6 literals
  if (host.includes(":") || host.startsWith("[")) {
    return false;
  }
  return true;
}

/**
 * Returns true if the incoming HTTP Host / X-Forwarded-Host header targets the read-only
 * `registry.modelscript.org` shadow (or `registry.localhost` in local development).
 */
export function isReadOnlyRegistryHost(hostHeader: string | undefined): boolean {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const firstHost = hostHeader.split(",")[0]?.trim().toLowerCase() ?? "";
  const hostname = firstHost.replace(/:\d+$/, "");
  return hostname === "registry.modelscript.org" || hostname === "registry.localhost";
}
