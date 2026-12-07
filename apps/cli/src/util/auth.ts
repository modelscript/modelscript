// SPDX-License-Identifier: AGPL-3.0-or-later

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)
  );
}

/**
 * Validates and normalizes a registry URL, rejecting non-loopback `http://` URLs
 * unless `MODELSCRIPT_ALLOW_INSECURE_HTTP=1` is explicitly set.
 */
export function validateRegistryUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid registry URL: '${rawUrl}'`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported registry URL protocol '${parsed.protocol}'. Use https://.`);
  }

  if (
    parsed.protocol === "http:" &&
    !isLoopbackHostname(parsed.hostname) &&
    process.env["MODELSCRIPT_ALLOW_INSECURE_HTTP"] !== "1"
  ) {
    throw new Error(
      `Insecure non-loopback HTTP registry URL '${rawUrl}' rejected. Use https:// or set MODELSCRIPT_ALLOW_INSECURE_HTTP=1.`,
    );
  }

  return trimmed.replace(/\/+$/, "");
}

interface RcConfig {
  token?: string | undefined;
  apiUrl?: string | undefined;
}

function getActiveRcPath(): string {
  return process.env["MODELSCRIPT_RC_PATH"] || path.join(homedir(), ".modelscriptrc");
}

function readRc(): RcConfig {
  try {
    const rcPath = getActiveRcPath();
    if (existsSync(rcPath)) {
      return JSON.parse(readFileSync(rcPath, "utf-8"));
    }
  } catch {
    // corrupt file
  }
  return {};
}

function writeRc(config: RcConfig): void {
  const target = getActiveRcPath();
  writeFileSync(target, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(target, 0o600);
  }
}

export function getApiUrl(): string {
  const envUrl = process.env["MODELSCRIPT_API_URL"];
  if (envUrl) return validateRegistryUrl(envUrl);
  const rcUrl = readRc().apiUrl;
  if (rcUrl) return validateRegistryUrl(rcUrl);
  return "https://modelscript.net";
}

export function saveApiUrl(url: string): void {
  const normalized = validateRegistryUrl(url);
  const config = readRc();
  config.apiUrl = normalized;
  writeRc(config);
}

export function getToken(): string | undefined {
  return (
    process.env["MODELSCRIPT_API_TOKEN"] ||
    process.env["MODELSCRIPT_AUTH_TOKEN"] ||
    process.env["MODELSCRIPT_TOKEN"] ||
    readRc().token
  );
}

export function saveToken(token: string): void {
  const config = readRc();
  config.token = token;
  writeRc(config);
}

export function clearToken(): void {
  try {
    const rcPath = getActiveRcPath();
    if (!existsSync(rcPath)) {
      return;
    }
    const config = readRc();
    delete config.token;
    if (Object.keys(config).length === 0) {
      unlinkSync(rcPath);
    } else {
      writeRc(config);
    }
  } catch {
    // ignore
  }
}

export function getAuthHeaders(): Record<string, string> {
  const token = getToken();
  if (!token) {
    return {};
  }
  return { Authorization: `Bearer ${token}` };
}

export function requireToken(): string {
  const token = getToken();
  if (!token) {
    console.error("Error: You must be logged in to perform this action.");
    console.error("Run: msx login");
    process.exit(1);
  }
  return token;
}

export interface HostCredential {
  token?: string | undefined;
  username?: string | undefined;
  password?: string | undefined;
  headers?: Record<string, string> | undefined;
}

export function getHostCredentialsPath(): string {
  return process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"] || path.join(homedir(), ".modelscript", "credentials.json");
}

function normalizeHostEnvKey(host: string): string {
  return host.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

function readHostCredentialsFile(): Record<string, HostCredential> {
  try {
    const credPath = getHostCredentialsPath();
    if (existsSync(credPath)) {
      return JSON.parse(readFileSync(credPath, "utf-8"));
    }
  } catch {
    // Corrupt credentials file; return empty
  }
  return {};
}

export function getHostAuth(host: string): HostCredential {
  const envSuffix = normalizeHostEnvKey(host);
  const envToken = process.env[`MSX_TOKEN_${envSuffix}`] || process.env[`MODELSCRIPT_TOKEN_${envSuffix}`];
  const envUser = process.env[`MSX_USER_${envSuffix}`];
  const envPass = process.env[`MSX_PASSWORD_${envSuffix}`];

  const stored = readHostCredentialsFile()[host.toLowerCase()] ?? {};
  return {
    token: envToken ?? stored.token,
    username: envUser ?? stored.username,
    password: envPass ?? stored.password,
    headers: stored.headers,
  };
}

export function saveHostAuth(host: string, creds: HostCredential): void {
  const credPath = getHostCredentialsPath();
  const dir = path.dirname(credPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const all = readHostCredentialsFile();
  all[host.toLowerCase()] = creds;
  writeFileSync(credPath, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(credPath, 0o600);
  }
}

export function clearHostAuth(host: string): boolean {
  const credPath = getHostCredentialsPath();
  const all = readHostCredentialsFile();
  const key = host.toLowerCase();
  if (!(key in all)) return false;
  const next = Object.fromEntries(Object.entries(all).filter(([k]) => k !== key));
  writeFileSync(credPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(credPath, 0o600);
  }
  return true;
}
