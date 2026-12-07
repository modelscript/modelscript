// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Privilege-separated `msx-broker` IPC daemon.
 *
 * Runs in an isolated Docker container (or separate OS user) holding sensitive
 * runtime secrets (`MSX_MASTER_KEY`, `JWT_SECRET`, OAuth client secrets, webhook
 * HMAC secrets, mailer credentials) and exposing ONLY narrow integrity,
 * authentication, and outbound proxy operations over a Unix domain socket.
 *
 * Policy constraints:
 *   - Zero npm dependencies (Node.js built-ins only).
 *   - Zero confidentiality ciphers (no symmetric encryption or key-encapsulation).
 *   - Never returns raw secret material over IPC.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { logger } from "../util/logger.js";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const HKDF_SALT = Buffer.from("modelscript-public-db-ed25519-v1", "utf8");
const DEV_FALLBACK_MASTER_SEED = "modelscript-dev-public-db-master-key";
const MAX_IPC_LINE_BYTES = 1024 * 1024; // 1 MiB
const SESSION_JWT_ISSUER = "modelscript-api";
const SESSION_JWT_AUDIENCE = "modelscript-app";
const SESSION_JWT_PURPOSE = "session";

export interface BrokerRequest {
  id: string;
  op: string;
  params?: Record<string, unknown> | undefined;
}

export interface BrokerResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

function getMasterKeyBytes(): Buffer {
  const envKey = process.env["MSX_MASTER_KEY"]?.trim();
  if (envKey && envKey.length >= 32) {
    return crypto.createHash("sha256").update(envKey, "utf8").digest();
  }
  const nodeEnv = process.env["NODE_ENV"];
  if (nodeEnv !== "development" && nodeEnv !== "test") {
    throw new Error("MSX_MASTER_KEY (>= 32 chars) must be configured in msx-broker outside development/test.");
  }
  return crypto.createHash("sha256").update(DEV_FALLBACK_MASTER_SEED, "utf8").digest();
}

function deriveInstanceEd25519Keypair(): { publicKey: string; privateKey: string } {
  const masterKey = getMasterKeyBytes();
  const seed = Buffer.from(
    crypto.hkdfSync("sha256", masterKey, HKDF_SALT, Buffer.from("instance:ed25519", "utf8"), 32),
  );
  const pkcs8Der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  const privKeyObj = crypto.createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
  const pubKeyObj = crypto.createPublicKey(privKeyObj);
  return {
    privateKey: privKeyObj.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pubKeyObj.export({ type: "spki", format: "pem" }).toString(),
  };
}

function getInstanceEd25519Jwk(publicKeyPem: string) {
  const exported = crypto.createPublicKey(publicKeyPem).export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
  };
  if (exported.kty !== "OKP" || exported.crv !== "Ed25519" || typeof exported.x !== "string") {
    throw new Error("Invalid Ed25519 public key");
  }
  const canonical = JSON.stringify({ crv: "Ed25519", kty: "OKP", x: exported.x });
  const kid = crypto.createHash("sha256").update(canonical, "utf8").digest("base64url");
  return {
    kty: "OKP" as const,
    crv: "Ed25519" as const,
    use: "sig" as const,
    alg: "EdDSA" as const,
    kid,
    x: exported.x,
  };
}

function getJwtSecret(): string {
  const secret = process.env["JWT_SECRET"]?.trim();
  const nodeEnv = process.env["NODE_ENV"];
  if (!secret || secret.length < 32) {
    if (nodeEnv !== "development" && nodeEnv !== "test") {
      throw new Error("JWT_SECRET (>= 32 chars) must be configured in msx-broker outside development/test.");
    }
    return secret || "modelscript-dev-secret";
  }
  return secret;
}

function parseExpiresInSeconds(expiresIn: unknown): number {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Math.floor(expiresIn);
  }
  if (typeof expiresIn === "string") {
    const m = /^(\d+)([smhd])$/i.exec(expiresIn.trim());
    if (m) {
      const val = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      if (unit === "s") return val;
      if (unit === "m") return val * 60;
      if (unit === "h") return val * 3600;
      if (unit === "d") return val * 86400;
    }
  }
  return 7 * 86400;
}

function getAllowedHmacAlgs(): Array<"HS256" | "HS384" | "HS512"> {
  if (process.env["MSX_CNSA_2_MODE"] === "true") {
    return ["HS384", "HS512"];
  }
  return ["HS256", "HS384", "HS512"];
}

function getSigningHmacAlg(): "HS256" | "HS384" | "HS512" {
  const cnsa2 = process.env["MSX_CNSA_2_MODE"] === "true";
  const cfg = process.env["MSX_JWT_ALGORITHM"]?.trim().toUpperCase();
  if (cnsa2) return cfg === "HS512" ? "HS512" : "HS384";
  if (cfg === "HS384" || cfg === "HS512" || cfg === "HS256") return cfg;
  return "HS256";
}

function hmacAlgToNodeHash(alg: "HS256" | "HS384" | "HS512"): string {
  return alg === "HS512" ? "sha512" : alg === "HS384" ? "sha384" : "sha256";
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signSessionJwtOp(params: Record<string, unknown>): { token: string } {
  const payloadInput = params["payload"];
  if (!payloadInput || typeof payloadInput !== "object" || Array.isArray(payloadInput)) {
    throw new Error("payload object is required");
  }
  const src = payloadInput as Record<string, unknown>;
  if (typeof src["id"] !== "number" || !Number.isFinite(src["id"])) {
    throw new Error("payload.id must be a finite number");
  }
  const alg = getSigningHmacAlg();
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = parseExpiresInSeconds(params["expiresIn"]);
  const header = { alg, typ: "JWT" };
  const claims: Record<string, unknown> = {
    id: src["id"],
    username: String(src["username"] ?? ""),
    email: String(src["email"] ?? ""),
    ...(typeof src["tokenVersion"] === "number" ? { tokenVersion: src["tokenVersion"] } : {}),
    ...(typeof src["accountType"] === "string" ? { accountType: src["accountType"] } : {}),
    ...(typeof src["role"] === "string" ? { role: src["role"] } : {}),
    purpose: SESSION_JWT_PURPOSE,
    iss: SESSION_JWT_ISSUER,
    aud: SESSION_JWT_AUDIENCE,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const h = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const p = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signingInput = `${h}.${p}`;
  const sig = crypto.createHmac(hmacAlgToNodeHash(alg), getJwtSecret()).update(signingInput).digest("base64url");
  return { token: `${signingInput}.${sig}` };
}

function verifySessionJwtOp(params: Record<string, unknown>): { valid: boolean; payload?: Record<string, unknown> } {
  const token = typeof params["token"] === "string" ? params["token"] : "";
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };
  const [h, p, s] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { alg?: string };
    const allowed = getAllowedHmacAlgs();
    if (!header.alg || !allowed.includes(header.alg as "HS256" | "HS384" | "HS512")) {
      return { valid: false };
    }
    const alg = header.alg as "HS256" | "HS384" | "HS512";
    const expectedSig = crypto
      .createHmac(hmacAlgToNodeHash(alg), getJwtSecret())
      .update(`${h}.${p}`)
      .digest("base64url");
    if (!timingSafeEqualStrings(s, expectedSig)) {
      return { valid: false };
    }
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof claims["exp"] === "number" && claims["exp"] <= nowSec) {
      return { valid: false };
    }
    if (claims["purpose"] !== undefined && claims["purpose"] !== SESSION_JWT_PURPOSE) {
      return { valid: false };
    }
    if (claims["iss"] !== undefined && claims["iss"] !== SESSION_JWT_ISSUER) {
      return { valid: false };
    }
    if (claims["aud"] !== undefined) {
      const aud = claims["aud"];
      const okAud = Array.isArray(aud) ? aud.includes(SESSION_JWT_AUDIENCE) : aud === SESSION_JWT_AUDIENCE;
      if (!okAud) return { valid: false };
    }
    if (typeof claims["id"] !== "number" || !Number.isFinite(claims["id"])) {
      return { valid: false };
    }
    return { valid: true, payload: claims };
  } catch {
    return { valid: false };
  }
}

function signSnapshotManifestOp(params: Record<string, unknown>) {
  const fileName = typeof params["fileName"] === "string" ? params["fileName"].trim() : "";
  const sha256 = typeof params["sha256"] === "string" ? params["sha256"].trim().toLowerCase() : "";
  const createdAt = typeof params["createdAt"] === "string" ? params["createdAt"].trim() : "";
  if (!/^modelscript-public-[a-zA-Z0-9_-]+\.db\.gz$/.test(fileName)) {
    throw new Error("Invalid snapshot fileName");
  }
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("Invalid snapshot sha256");
  }
  if (!createdAt) {
    throw new Error("createdAt is required");
  }
  const { publicKey, privateKey } = deriveInstanceEd25519Keypair();
  const jwk = getInstanceEd25519Jwk(publicKey);
  const payload = Buffer.from(`modelscript-snapshot-v1\n${fileName}\n${sha256}\n${createdAt}\n`, "utf8");
  const signature = crypto.sign(null, payload, privateKey).toString("base64");
  return {
    version: 1 as const,
    alg: "EdDSA" as const,
    kid: jwk.kid,
    fileName,
    sha256,
    createdAt,
    signature,
  };
}

function signOutboundWebhookOp(params: Record<string, unknown>) {
  const rawBody = typeof params["rawBody"] === "string" ? params["rawBody"] : "";
  const tsRaw = params["timestampSec"];
  const ts = typeof tsRaw === "number" && Number.isFinite(tsRaw) ? Math.floor(tsRaw) : Math.floor(Date.now() / 1000);
  const { publicKey, privateKey } = deriveInstanceEd25519Keypair();
  const jwk = getInstanceEd25519Jwk(publicKey);
  const signature = crypto.sign(null, Buffer.from(`${ts}.${rawBody}`, "utf8"), privateKey).toString("base64");
  return {
    "X-ModelScript-Signature-Ed25519": signature,
    "X-ModelScript-Signature-Timestamp": String(ts),
    "X-ModelScript-Key-Id": jwk.kid,
  };
}

function mintWorkflowOidcTokenOp(params: Record<string, unknown>): { token: string } {
  const issuer = typeof params["issuer"] === "string" ? params["issuer"].trim() : "";
  const audience = typeof params["audience"] === "string" ? params["audience"].trim() : "";
  const subject = typeof params["subject"] === "string" ? params["subject"].trim() : "";
  const ref = typeof params["ref"] === "string" ? params["ref"].trim() : "";
  if (!issuer || !audience || !subject || !ref) {
    throw new Error("issuer, audience, subject, and ref are required");
  }
  const rawTtl =
    typeof params["ttlSeconds"] === "number" && Number.isFinite(params["ttlSeconds"]) ? params["ttlSeconds"] : 300;
  if (rawTtl > 900) {
    throw new Error("OIDC token TTL exceeds maximum allowed 900 seconds");
  }
  const ttlSeconds = Math.max(30, Math.floor(rawTtl));
  const { publicKey, privateKey } = deriveInstanceEd25519Keypair();
  const jwk = getInstanceEd25519Jwk(publicKey);
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "EdDSA", typ: "JWT", kid: jwk.kid };
  const payload = {
    iss: issuer,
    aud: audience,
    sub: subject,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + ttlSeconds,
    jti: crypto.randomUUID(),
    ref,
    ...(typeof params["repo"] === "string" && params["repo"] ? { repo: params["repo"] } : {}),
    ...(typeof params["space"] === "string" && params["space"] ? { space: params["space"] } : {}),
    ...(typeof params["commitSha"] === "string" && params["commitSha"] ? { commitSha: params["commitSha"] } : {}),
    ...(typeof params["workflow"] === "string" && params["workflow"] ? { workflow: params["workflow"] } : {}),
    ...(typeof params["runId"] === "string" && params["runId"] ? { runId: params["runId"] } : {}),
  };
  const h = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const p = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${h}.${p}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, "utf8"), privateKey).toString("base64url");
  return { token: `${signingInput}.${sig}` };
}

function verifyWebhookHmacOp(params: Record<string, unknown>): { valid: boolean } {
  const provider = typeof params["provider"] === "string" ? params["provider"].trim().toLowerCase() : "";
  const rawBody = typeof params["rawBody"] === "string" ? params["rawBody"] : "";
  const signature = typeof params["signature"] === "string" ? params["signature"] : "";
  const token = typeof params["token"] === "string" ? params["token"] : "";

  if (provider === "github_sponsors") {
    const secret = process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"]?.trim();
    if (!secret || !signature.startsWith("sha256=")) return { valid: false };
    const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
    return { valid: timingSafeEqualStrings(signature, expected) };
  }
  if (provider === "github") {
    const secret = process.env["SPACE_WEBHOOK_SECRET"]?.trim() || process.env["GITHUB_WEBHOOK_SECRET"]?.trim();
    if (!secret || !signature.startsWith("sha256=")) return { valid: false };
    const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
    return { valid: timingSafeEqualStrings(signature, expected) };
  }
  if (provider === "gitlab") {
    const secret = process.env["SPACE_WEBHOOK_SECRET"]?.trim() || process.env["GITLAB_WEBHOOK_SECRET"]?.trim();
    if (!secret || !token) return { valid: false };
    return { valid: timingSafeEqualStrings(token, secret) };
  }
  if (provider === "space") {
    const secret = process.env["SPACE_WEBHOOK_SECRET"]?.trim();
    if (!secret || !token) return { valid: false };
    return { valid: timingSafeEqualStrings(token, secret) };
  }
  if (provider === "jira") {
    const secret = process.env["JIRA_WEBHOOK_SECRET"]?.trim();
    if (!secret || !token) return { valid: false };
    return { valid: timingSafeEqualStrings(token, secret) };
  }
  return { valid: false };
}

async function exchangeOAuthCodeOp(params: Record<string, unknown>): Promise<{
  accessToken: string;
  refreshToken: string | null;
  tokenType?: string;
  scope?: string;
}> {
  const provider = typeof params["provider"] === "string" ? params["provider"].trim().toLowerCase() : "";
  const code = typeof params["code"] === "string" ? params["code"].trim() : "";
  const codeVerifier = typeof params["codeVerifier"] === "string" ? params["codeVerifier"].trim() : undefined;
  const redirectUri = typeof params["redirectUri"] === "string" ? params["redirectUri"].trim() : undefined;

  if (!code) {
    throw new Error("Authorization code is required");
  }

  if (provider === "github") {
    const clientId = (process.env["GITHUB_CLIENT_ID"] || process.env["OAUTH_GITHUB_CLIENT_ID"] || "").trim();
    const clientSecret = (
      process.env["GITHUB_CLIENT_SECRET"] ||
      process.env["OAUTH_GITHUB_CLIENT_SECRET"] ||
      ""
    ).trim();
    if (!clientId || !clientSecret) {
      throw new Error("GitHub OAuth client credentials are not configured in msx-broker");
    }
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }),
    });
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || `GitHub OAuth token exchange failed (${res.status})`);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      ...(data.token_type ? { tokenType: data.token_type } : {}),
      ...(data.scope ? { scope: data.scope } : {}),
    };
  }

  if (provider === "gitlab") {
    const clientId = (process.env["GITLAB_CLIENT_ID"] || process.env["OAUTH_GITLAB_CLIENT_ID"] || "").trim();
    const clientSecret = (
      process.env["GITLAB_CLIENT_SECRET"] ||
      process.env["OAUTH_GITLAB_CLIENT_SECRET"] ||
      ""
    ).trim();
    const configuredBase = (process.env["GITLAB_URL"] || "https://gitlab.com").trim().replace(/\/+$/, "");
    const requestedBase =
      typeof params["gitlabBaseUrl"] === "string" && params["gitlabBaseUrl"].trim()
        ? params["gitlabBaseUrl"].trim().replace(/\/+$/, "")
        : configuredBase;
    const parsedUrl = new URL(requestedBase);
    if (parsedUrl.protocol !== "https:" && process.env["NODE_ENV"] !== "test") {
      throw new Error("GitLab OAuth base URL must use https://");
    }
    if (!clientId || !clientSecret) {
      throw new Error("GitLab OAuth client credentials are not configured in msx-broker");
    }
    const res = await fetch(`${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: "authorization_code",
        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }),
    });
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || `GitLab OAuth token exchange failed (${res.status})`);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      ...(data.token_type ? { tokenType: data.token_type } : {}),
      ...(data.scope ? { scope: data.scope } : {}),
    };
  }

  throw new Error(`Unsupported OAuth provider '${provider}'`);
}

function parseMailboxAddress(raw: string): { email: string; name?: string } {
  const match = /^(?:"?([^"]*)"?\s)?<?([^<>\s]+@[^<>\s]+)>?$/.exec(raw.trim());
  if (!match) return { email: raw.trim() };
  const name = match[1]?.trim();
  const email = match[2]!.trim();
  return name ? { email, name } : { email };
}

async function deliverSmtpRaw(opts: {
  host: string;
  port: number;
  user?: string | undefined;
  pass?: string | undefined;
  tlsMode: "starttls" | "implicit" | "none";
  rejectUnauthorized: boolean;
  from: string;
  to: string;
  replyTo?: string | undefined;
  subject: string;
  text: string;
  html?: string | undefined;
}): Promise<void> {
  const sanitizeHeader = (v: string) => v.replace(/[\r\n]+/g, " ").trim();
  const fromAddr = parseMailboxAddress(opts.from).email;
  const toAddr = parseMailboxAddress(opts.to).email;
  const boundary = `----msx_${crypto.randomBytes(8).toString("hex")}`;
  const headers = [
    `From: ${sanitizeHeader(opts.from)}`,
    `To: ${sanitizeHeader(opts.to)}`,
    ...(opts.replyTo ? [`Reply-To: ${sanitizeHeader(opts.replyTo)}`] : []),
    `Subject: ${sanitizeHeader(opts.subject)}`,
    `MIME-Version: 1.0`,
    opts.html
      ? `Content-Type: multipart/alternative; boundary="${boundary}"`
      : `Content-Type: text/plain; charset=utf-8`,
  ];
  const body = opts.html
    ? [
        `--${boundary}`,
        `Content-Type: text/plain; charset=utf-8`,
        ``,
        opts.text,
        `--${boundary}`,
        `Content-Type: text/html; charset=utf-8`,
        ``,
        opts.html,
        `--${boundary}--`,
      ].join("\r\n")
    : opts.text;
  const rfc2822 = `${headers.join("\r\n")}\r\n\r\n${body}`.replace(/^\./gm, "..");

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        reject(err);
      }
    };

    const tlsOpts: tls.ConnectionOptions = {
      servername: opts.host,
      rejectUnauthorized: opts.rejectUnauthorized,
    };

    let sock: net.Socket | tls.TLSSocket =
      opts.tlsMode === "implicit"
        ? tls.connect({ host: opts.host, port: opts.port, ...tlsOpts })
        : net.createConnection({ host: opts.host, port: opts.port });

    sock.setTimeout(15_000, () => fail(new Error("SMTP timeout")));

    const readReply = (): Promise<{ code: number; lines: string[] }> =>
      new Promise((resReply, rejReply) => {
        let buf = "";
        const lines: string[] = [];
        const onData = (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, "");
            buf = buf.slice(idx + 1);
            lines.push(line);
            if (/^\d{3} /.test(line)) {
              cleanup();
              resReply({ code: Number(line.slice(0, 3)), lines });
              return;
            }
          }
        };
        const onErr = (err: Error) => {
          cleanup();
          rejReply(err);
        };
        const cleanup = () => {
          sock.off("data", onData);
          sock.off("error", onErr);
        };
        sock.on("data", onData);
        sock.on("error", onErr);
      });

    const cmd = async (line: string, expectedCodes: number[]) => {
      const p = readReply();
      sock.write(`${line}\r\n`);
      const reply = await p;
      if (!expectedCodes.includes(reply.code)) {
        throw new Error(`SMTP error on '${line.split(" ")[0]}': ${reply.lines.join(" | ")}`);
      }
      return reply;
    };

    (async () => {
      const greet = await readReply();
      if (greet.code !== 220) throw new Error(`Unexpected SMTP greeting: ${greet.code}`);
      await cmd("EHLO modelscript.local", [250]);
      if (opts.tlsMode === "starttls") {
        await cmd("STARTTLS", [220]);
        sock = await new Promise<tls.TLSSocket>((resTls, rejTls) => {
          const upgraded = tls.connect({ socket: sock, ...tlsOpts }, () => resTls(upgraded));
          upgraded.once("error", rejTls);
        });
        await cmd("EHLO modelscript.local", [250]);
      }
      if (opts.user && opts.pass) {
        const authBlob = Buffer.from(`\0${opts.user}\0${opts.pass}`, "utf8").toString("base64");
        await cmd(`AUTH PLAIN ${authBlob}`, [235]);
      }
      await cmd(`MAIL FROM:<${fromAddr}>`, [250]);
      await cmd(`RCPT TO:<${toAddr}>`, [250, 251]);
      await cmd("DATA", [354]);
      await cmd(`${rfc2822}\r\n.`, [250]);
      try {
        await cmd("QUIT", [221]);
      } catch {
        // ignore QUIT errors
      }
      settled = true;
      sock.end();
      resolve();
    })().catch((err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

async function sendMailOp(params: Record<string, unknown>): Promise<{
  success: boolean;
  driver: string;
  error?: string;
}> {
  const to = typeof params["to"] === "string" ? params["to"].trim() : "";
  const subject = typeof params["subject"] === "string" ? params["subject"] : "";
  const text = typeof params["text"] === "string" ? params["text"] : "";
  const html = typeof params["html"] === "string" ? params["html"] : undefined;
  const from =
    typeof params["from"] === "string" && params["from"].trim()
      ? params["from"].trim()
      : process.env["EMAIL_FROM"]?.trim() || "noreply@modelscript.net";
  const replyTo =
    typeof params["replyTo"] === "string" && params["replyTo"].trim()
      ? params["replyTo"].trim()
      : process.env["EMAIL_REPLY_TO"]?.trim() || undefined;

  if (!to || !subject) {
    throw new Error("to and subject are required");
  }

  const pref = (
    typeof params["driver"] === "string" && params["driver"] !== "auto"
      ? params["driver"]
      : process.env["EMAIL_DRIVER"] || "auto"
  )
    .trim()
    .toLowerCase();

  let driver = pref;
  if (driver === "auto") {
    if (process.env["SENDGRID_API_KEY"]?.trim()) driver = "sendgrid";
    else if (process.env["RESEND_API_KEY"]?.trim()) driver = "resend";
    else if (process.env["SMTP_HOST"]?.trim()) driver = "smtp";
    else driver = "console";
  }

  if (driver === "console") {
    return { success: true, driver: "console" };
  }

  if (driver === "resend") {
    const apiKey = process.env["RESEND_API_KEY"]?.trim();
    if (!apiKey) return { success: false, driver, error: "RESEND_API_KEY is not configured in msx-broker" };
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [to],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject,
        text,
        ...(html ? { html } : {}),
      }),
    });
    if (!res.ok) {
      return { success: false, driver, error: `Resend API error (${res.status}): ${await res.text()}` };
    }
    return { success: true, driver };
  }

  if (driver === "sendgrid") {
    const apiKey = process.env["SENDGRID_API_KEY"]?.trim();
    if (!apiKey) return { success: false, driver, error: "SENDGRID_API_KEY is not configured in msx-broker" };
    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [parseMailboxAddress(to)] }],
        from: parseMailboxAddress(from),
        ...(replyTo ? { reply_to: parseMailboxAddress(replyTo) } : {}),
        subject,
        content: [{ type: "text/plain", value: text }, ...(html ? [{ type: "text/html", value: html }] : [])],
      }),
    });
    if (!res.ok) {
      return { success: false, driver, error: `SendGrid API error (${res.status}): ${await res.text()}` };
    }
    return { success: true, driver };
  }

  if (driver === "smtp") {
    const host =
      (typeof params["smtpHost"] === "string" && params["smtpHost"].trim()) || process.env["SMTP_HOST"]?.trim();
    const port = Number(params["smtpPort"] ?? process.env["SMTP_PORT"] ?? 587) || 587;
    if (!host) return { success: false, driver, error: "SMTP_HOST is not configured in msx-broker" };
    const user =
      (typeof params["smtpUser"] === "string" && params["smtpUser"].trim()) || process.env["SMTP_USER"]?.trim();
    const pass = process.env["SMTP_PASS"]?.trim();
    const tlsMode: "starttls" | "implicit" | "none" =
      process.env["SMTP_SECURE"] === "true"
        ? "implicit"
        : process.env["SMTP_IGNORE_STARTTLS"] === "true"
          ? "none"
          : "starttls";
    await deliverSmtpRaw({
      host,
      port,
      user,
      pass,
      tlsMode,
      rejectUnauthorized: process.env["SMTP_TLS_REJECT_UNAUTHORIZED"] !== "false",
      from,
      to,
      replyTo,
      subject,
      text,
      html,
    });
    return { success: true, driver };
  }

  throw new Error(`Unsupported mail driver '${driver}'`);
}

async function handleBrokerOp(op: string, params: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case "health": {
      return {
        ok: true,
        pid: process.pid,
        cryptoPolicy: "integrity-and-authentication-only",
        capabilities: [
          "health",
          "getInstancePublicKey",
          "signSnapshotManifest",
          "signOutboundWebhook",
          "mintWorkflowOidcToken",
          "signSessionJwt",
          "verifySessionJwt",
          "verifyWebhookHmac",
          "exchangeOAuthCode",
          "sendMail",
        ],
        mailConfigured: {
          resend: Boolean(process.env["RESEND_API_KEY"]?.trim()),
          sendgrid: Boolean(process.env["SENDGRID_API_KEY"]?.trim()),
          smtp: Boolean(process.env["SMTP_HOST"]?.trim()),
        },
        oauthConfigured: {
          github: Boolean(
            (process.env["GITHUB_CLIENT_ID"] || process.env["OAUTH_GITHUB_CLIENT_ID"]) &&
            (process.env["GITHUB_CLIENT_SECRET"] || process.env["OAUTH_GITHUB_CLIENT_SECRET"]),
          ),
          gitlab: Boolean(
            (process.env["GITLAB_CLIENT_ID"] || process.env["OAUTH_GITLAB_CLIENT_ID"]) &&
            (process.env["GITLAB_CLIENT_SECRET"] || process.env["OAUTH_GITLAB_CLIENT_SECRET"]),
          ),
        },
      };
    }
    case "getInstancePublicKey": {
      const { publicKey } = deriveInstanceEd25519Keypair();
      return { publicKeyPem: publicKey, jwk: getInstanceEd25519Jwk(publicKey) };
    }
    case "signSnapshotManifest":
      return signSnapshotManifestOp(params);
    case "signOutboundWebhook":
      return signOutboundWebhookOp(params);
    case "mintWorkflowOidcToken":
      return mintWorkflowOidcTokenOp(params);
    case "signSessionJwt":
      return signSessionJwtOp(params);
    case "verifySessionJwt":
      return verifySessionJwtOp(params);
    case "verifyWebhookHmac":
      return verifyWebhookHmacOp(params);
    case "exchangeOAuthCode":
      return exchangeOAuthCodeOp(params);
    case "sendMail":
      return sendMailOp(params);
    default:
      throw new Error(`Unknown broker operation '${op}'`);
  }
}

export function startBrokerServer(socketPath?: string): Promise<{
  socketPath: string;
  close: () => Promise<void>;
}> {
  const resolvedSocket = (socketPath || process.env["MSX_BROKER_SOCKET"] || "/run/msx-broker/broker.sock").trim();
  const dir = path.dirname(resolvedSocket);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  }
  if (fs.existsSync(resolvedSocket)) {
    fs.unlinkSync(resolvedSocket);
  }

  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_IPC_LINE_BYTES) {
        socket.destroy();
        return;
      }
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line) continue;

        let reqId = "";
        Promise.resolve()
          .then(async () => {
            const req = JSON.parse(line) as BrokerRequest;
            reqId = typeof req.id === "string" ? req.id : "";
            const result = await handleBrokerOp(String(req.op ?? ""), req.params ?? {});
            const resp: BrokerResponse = { id: reqId, ok: true, result };
            socket.write(`${JSON.stringify(resp)}\n`);
          })
          .catch((err: unknown) => {
            const resp: BrokerResponse = {
              id: reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            try {
              socket.write(`${JSON.stringify(resp)}\n`);
            } catch {
              // ignore write error on closed socket
            }
          });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(resolvedSocket, () => {
      try {
        fs.chmodSync(resolvedSocket, 0o660);
      } catch {
        // ignore chmod errors on platforms/filesystems without POSIX permissions
      }
      resolve({
        socketPath: resolvedSocket,
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => {
              try {
                if (fs.existsSync(resolvedSocket)) {
                  fs.unlinkSync(resolvedSocket);
                }
              } catch {
                // ignore
              }
              resClose();
            });
          }),
      });
    });
  });
}

const isEntrypoint = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntrypoint) {
  startBrokerServer()
    .then(({ socketPath, close }) => {
      logger.info(`[msx-broker] Listening on ${socketPath} (integrity & authentication crypto only)`);
      const shutdown = () => {
        void close().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      logger.error("[msx-broker] Failed to start:", err);
      process.exit(1);
    });
}
