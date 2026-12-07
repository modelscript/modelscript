// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import net from "node:net";
import type {
  Ed25519PublicJwk,
  OutboundWebhookSignatureHeaders,
  SignedSnapshotManifest,
  WorkflowOidcClaimsInput,
} from "../util/commons-identity.js";
import type { BrokerResponse } from "./server.js";

export function isBrokerEnabled(): boolean {
  return Boolean(process.env["MSX_BROKER_SOCKET"]?.trim());
}

export function getBrokerSocketPath(): string {
  return (process.env["MSX_BROKER_SOCKET"] || "/run/msx-broker/broker.sock").trim();
}

export async function brokerCall<T = unknown>(
  op: string,
  params?: Record<string, unknown>,
  timeoutMs: number = 10_000,
): Promise<T> {
  const socketPath = getBrokerSocketPath();
  const id = crypto.randomUUID();

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`msx-broker timeout on '${op}' after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const finish = (err?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(value as T);
    };

    socket.on("error", (err) => finish(err));

    socket.on("connect", () => {
      const payload = JSON.stringify({ id, op, params: params ?? {} });
      socket.write(`${payload}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx === -1) return;
      const line = buffer.slice(0, newlineIdx).trim();
      try {
        const resp = JSON.parse(line) as BrokerResponse;
        if (resp.id !== id) {
          finish(new Error(`msx-broker response ID mismatch for '${op}'`));
          return;
        }
        if (!resp.ok) {
          finish(new Error(resp.error || `msx-broker operation '${op}' failed`));
          return;
        }
        finish(undefined, resp.result as T);
      } catch (err: unknown) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.on("end", () => {
      if (!settled) {
        finish(new Error(`msx-broker closed connection before replying to '${op}'`));
      }
    });
  });
}

export interface BrokerHealthResult {
  ok: boolean;
  pid: number;
  cryptoPolicy: string;
  capabilities: string[];
  mailConfigured: { resend: boolean; sendgrid: boolean; smtp: boolean };
  oauthConfigured: { github: boolean; gitlab: boolean };
}

export function brokerHealth(): Promise<BrokerHealthResult> {
  return brokerCall<BrokerHealthResult>("health");
}

export function brokerGetInstancePublicKey(): Promise<{ publicKeyPem: string; jwk: Ed25519PublicJwk }> {
  return brokerCall<{ publicKeyPem: string; jwk: Ed25519PublicJwk }>("getInstancePublicKey");
}

export function brokerSignSnapshotManifest(
  fileName: string,
  sha256: string,
  createdAt: string,
): Promise<SignedSnapshotManifest> {
  return brokerCall<SignedSnapshotManifest>("signSnapshotManifest", { fileName, sha256, createdAt });
}

export function brokerSignOutboundWebhook(
  rawBody: string,
  timestampSec?: number,
): Promise<OutboundWebhookSignatureHeaders> {
  return brokerCall<OutboundWebhookSignatureHeaders>("signOutboundWebhook", { rawBody, timestampSec });
}

export async function brokerMintWorkflowOidcToken(claims: WorkflowOidcClaimsInput): Promise<string> {
  const res = await brokerCall<{ token: string }>(
    "mintWorkflowOidcToken",
    claims as unknown as Record<string, unknown>,
  );
  return res.token;
}

export async function brokerSignSessionJwt(
  payload: {
    id: number;
    username: string;
    email: string;
    tokenVersion?: number | undefined;
    accountType?: string | undefined;
    role?: string | undefined;
  },
  expiresIn: string | number = "7d",
): Promise<string> {
  const res = await brokerCall<{ token: string }>("signSessionJwt", { payload, expiresIn });
  return res.token;
}

export function brokerVerifySessionJwt(token: string): Promise<{ valid: boolean; payload?: Record<string, unknown> }> {
  return brokerCall<{ valid: boolean; payload?: Record<string, unknown> }>("verifySessionJwt", { token });
}

export async function brokerVerifyWebhookHmac(params: {
  provider: "github_sponsors" | "space" | "github" | "gitlab" | "jira";
  rawBody?: string | undefined;
  signature?: string | undefined;
  token?: string | undefined;
}): Promise<boolean> {
  const res = await brokerCall<{ valid: boolean }>("verifyWebhookHmac", params as unknown as Record<string, unknown>);
  return Boolean(res.valid);
}

export function brokerExchangeOAuthCode(params: {
  provider: "github" | "gitlab";
  code: string;
  redirectUri?: string | undefined;
  gitlabBaseUrl?: string | undefined;
  codeVerifier?: string | undefined;
}): Promise<{ accessToken: string; refreshToken: string | null; tokenType?: string; scope?: string }> {
  return brokerCall("exchangeOAuthCode", params as unknown as Record<string, unknown>, 15_000);
}

export function brokerSendMail(params: {
  to: string;
  subject: string;
  text: string;
  html?: string | undefined;
  from?: string | undefined;
  replyTo?: string | undefined;
  driver?: string | undefined;
  smtpHost?: string | undefined;
  smtpPort?: number | undefined;
  smtpUser?: string | undefined;
}): Promise<{ success: boolean; driver: string; error?: string }> {
  return brokerCall("sendMail", params as unknown as Record<string, unknown>, 20_000);
}
