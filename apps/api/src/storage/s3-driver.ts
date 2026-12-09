// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import fsPromises from "node:fs/promises";
import type { StorageDriver, StorageObjectMetadata } from "./driver.js";

interface ResolvedS3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  expiresAtMs?: number | undefined;
}

export interface S3ClientConfig {
  endpoint?: string | undefined;
  region?: string | undefined;
  bucket: string;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
  sessionToken?: string | undefined;
  forcePathStyle?: boolean | undefined;
  prefix?: string | undefined;
}

/**
 * Storage driver compatible with AWS S3, Cloudflare R2, MinIO, and Google Cloud Storage.
 * Uses native standard HTTP / fetch with AWS Signature Version 4 (SigV4) for zero extra dependencies.
 */
export class S3StorageDriver implements StorageDriver {
  readonly driverName = "s3" as const;
  readonly #config: S3ClientConfig;
  readonly #endpoint: string;
  readonly #bucket: string;
  readonly #region: string;
  readonly #keyPrefix: string;
  #cachedCredentials: ResolvedS3Credentials | null = null;
  #pendingCredentialResolution: Promise<ResolvedS3Credentials | null> | null = null;

  constructor(config: S3ClientConfig) {
    this.#config = config;
    this.#bucket = config.bucket;
    this.#region = config.region || "us-east-1";
    this.#endpoint = (config.endpoint || `https://s3.${this.#region}.amazonaws.com`).replace(/\/+$/, "");
    this.#keyPrefix = config.prefix ? config.prefix.replace(/^\/+|\/+$/g, "") + "/" : "";
  }

  get config(): S3ClientConfig {
    return this.#config;
  }

  async exists(key: string): Promise<boolean> {
    const meta = await this.getMetadata(key);
    return meta !== null;
  }

  async read(key: string): Promise<Buffer | null> {
    const url = this.#buildUrl(key);
    const headers = await this.#signAsync("GET", url, Buffer.alloc(0));

    try {
      const res = await fetch(url, { method: "GET", headers });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`S3 GET ${key} failed: ${res.status} ${res.statusText}`);
      }
      const arrayBuf = await res.arrayBuffer();
      return Buffer.from(arrayBuf);
    } catch (err: unknown) {
      if ((err as { status?: number | undefined })?.status === 404) return null;
      throw err;
    }
  }

  async write(
    key: string,
    buffer: Buffer,
    metadata?: { contentType?: string | undefined; ifNoneMatch?: string | undefined },
  ): Promise<void> {
    const url = this.#buildUrl(key);
    const contentType = metadata?.contentType || "application/octet-stream";
    const extraHeaders: Record<string, string> = { "content-type": contentType };
    if (metadata?.ifNoneMatch) {
      extraHeaders["if-none-match"] = metadata.ifNoneMatch;
    }
    const headers = await this.#signAsync("PUT", url, buffer, extraHeaders);

    const res = await fetch(url, {
      method: "PUT",
      headers,
      body: new Uint8Array(buffer),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`S3 PUT ${key} failed: ${res.status} ${res.statusText} ${text}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
  }

  async delete(key: string): Promise<boolean> {
    const url = this.#buildUrl(key);
    const headers = await this.#signAsync("DELETE", url, Buffer.alloc(0));

    const res = await fetch(url, { method: "DELETE", headers });
    if (res.status === 404 || res.status === 204 || res.ok) {
      return true;
    }
    return false;
  }

  async list(prefix = ""): Promise<string[]> {
    const fullPrefix = this.#fullKey(prefix);
    const baseUrl = this.#isPathStyle()
      ? `${this.#endpoint}/${this.#bucket}`
      : (() => {
          const urlObj = new URL(this.#endpoint);
          return `${urlObj.protocol}//${this.#bucket}.${urlObj.host}/`;
        })();

    const keys: string[] = [];
    let continuationToken: string | undefined;
    const xmlEntities: Record<string, string> = {
      "&amp;": "&",
      "&lt;": "<",
      "&gt;": ">",
      "&quot;": '"',
      "&apos;": "'",
    };
    const decodeXml = (s: string) => s.replace(/&(?:amp|lt|gt|quot|apos);/g, (m) => xmlEntities[m] ?? m);

    for (let page = 0; page < 1000; page++) {
      const params: Record<string, string> = { "list-type": "2", prefix: fullPrefix };
      if (continuationToken) {
        params["continuation-token"] = continuationToken;
      }
      const query = new URLSearchParams(params);
      query.sort();

      const url = `${baseUrl}?${query.toString()}`;
      const headers = await this.#signAsync("GET", url, Buffer.alloc(0));

      const res = await fetch(url, { method: "GET", headers });
      if (!res.ok) break;

      const xml = await res.text();
      const keyMatches = xml.matchAll(/<Key>(.*?)<\/Key>/g);
      for (const match of keyMatches) {
        let key = decodeXml(match[1]!);
        if (this.#keyPrefix && key.startsWith(this.#keyPrefix)) {
          key = key.slice(this.#keyPrefix.length);
        }
        keys.push(key);
      }

      const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const nextTokenMatch = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/);
      if (!isTruncated || !nextTokenMatch?.[1]) {
        break;
      }
      continuationToken = decodeXml(nextTokenMatch[1]);
    }

    return keys.sort();
  }

  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.list(prefix);
    if (keys.length === 0) return 0;

    let deleted = 0;
    for (const k of keys) {
      if (await this.delete(k)) {
        deleted++;
      }
    }
    return deleted;
  }

  async getMetadata(key: string): Promise<StorageObjectMetadata | null> {
    const url = this.#buildUrl(key);
    const headers = await this.#signAsync("HEAD", url, Buffer.alloc(0));

    try {
      const res = await fetch(url, { method: "HEAD", headers });
      if (res.status === 404) return null;
      if (!res.ok) return null;

      const size = parseInt(res.headers.get("content-length") || "0", 10);
      const sha256Meta = res.headers.get("x-amz-meta-sha256")?.trim();
      const etag = res.headers.get("etag")?.replace(/['"]/g, "") || "";
      const contentType = res.headers.get("content-type") || undefined;
      const lastModifiedStr = res.headers.get("last-modified");
      const lastModified = lastModifiedStr ? new Date(lastModifiedStr) : undefined;

      const contentHash = sha256Meta
        ? sha256Meta.startsWith("sha256:")
          ? sha256Meta
          : `sha256:${sha256Meta}`
        : etag.startsWith("sha256:")
          ? etag
          : etag
            ? `etag:${etag}`
            : "";

      return {
        size,
        contentHash,
        contentType,
        lastModified,
      };
    } catch {
      return null;
    }
  }

  #fullKey(key: string): string {
    const clean = key.replace(/\\/g, "/").replace(/^\/+/, "");
    return `${this.#keyPrefix}${clean}`;
  }

  #isPathStyle(): boolean {
    return Boolean(
      this.#config.forcePathStyle || this.#endpoint.includes("localhost") || this.#endpoint.includes("127.0.0.1"),
    );
  }

  #buildUrl(key: string): string {
    const full = this.#fullKey(key);
    if (this.#isPathStyle()) {
      return `${this.#endpoint}/${this.#bucket}/${encodeURIComponent(full).replace(/%2F/g, "/")}`;
    }
    // Virtual hosted style: https://bucket.s3.region.amazonaws.com/key
    const urlObj = new URL(this.#endpoint);
    return `${urlObj.protocol}//${this.#bucket}.${urlObj.host}/${encodeURIComponent(full).replace(/%2F/g, "/")}`;
  }

  async #resolveCredentials(): Promise<ResolvedS3Credentials | null> {
    const accessKey =
      this.#config.accessKeyId || process.env["S3_ACCESS_KEY_ID"] || process.env["AWS_ACCESS_KEY_ID"] || "";
    const secretKey =
      this.#config.secretAccessKey || process.env["S3_SECRET_ACCESS_KEY"] || process.env["AWS_SECRET_ACCESS_KEY"] || "";
    const sessionToken =
      this.#config.sessionToken || process.env["S3_SESSION_TOKEN"] || process.env["AWS_SESSION_TOKEN"] || "";

    if (accessKey && secretKey) {
      return {
        accessKeyId: accessKey,
        secretAccessKey: secretKey,
        sessionToken: sessionToken || undefined,
      };
    }

    if (
      this.#cachedCredentials &&
      (!this.#cachedCredentials.expiresAtMs || Date.now() < this.#cachedCredentials.expiresAtMs - 60_000)
    ) {
      return this.#cachedCredentials;
    }

    if (!this.#pendingCredentialResolution) {
      this.#pendingCredentialResolution = this.#fetchDynamicCredentials().finally(() => {
        this.#pendingCredentialResolution = null;
      });
    }

    return this.#pendingCredentialResolution;
  }

  async #fetchDynamicCredentials(): Promise<ResolvedS3Credentials | null> {
    const ecsCreds = await this.#fetchEcsCredentials();
    if (ecsCreds) {
      this.#cachedCredentials = ecsCreds;
      return ecsCreds;
    }

    const irsaCreds = await this.#fetchIrsaCredentials();
    if (irsaCreds) {
      this.#cachedCredentials = irsaCreds;
      return irsaCreds;
    }

    const imdsCreds = await this.#fetchImdsV2Credentials();
    if (imdsCreds) {
      this.#cachedCredentials = imdsCreds;
      return imdsCreds;
    }

    return null;
  }

  #parseExpiration(expiration?: string): number | undefined {
    if (!expiration) return undefined;
    const ms = Date.parse(expiration);
    return Number.isFinite(ms) ? ms : undefined;
  }

  async #fetchEcsCredentials(): Promise<ResolvedS3Credentials | null> {
    const relUri = process.env["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"];
    const fullUri = process.env["AWS_CONTAINER_CREDENTIALS_FULL_URI"];
    if (!relUri && !fullUri) return null;

    const url = fullUri || `http://169.254.170.2${relUri!.startsWith("/") ? "" : "/"}${relUri}`;
    try {
      const headers: Record<string, string> = {};
      let authToken = process.env["AWS_CONTAINER_AUTHORIZATION_TOKEN"];
      if (!authToken && process.env["AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"]) {
        authToken = (await fsPromises.readFile(process.env["AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"], "utf-8")).trim();
      }
      if (authToken) {
        headers["Authorization"] = authToken;
      }

      const res = await fetch(url, { headers, signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        AccessKeyId?: string;
        SecretAccessKey?: string;
        Token?: string;
        Expiration?: string;
      };
      if (!body.AccessKeyId || !body.SecretAccessKey) return null;
      return {
        accessKeyId: body.AccessKeyId,
        secretAccessKey: body.SecretAccessKey,
        sessionToken: body.Token || undefined,
        expiresAtMs: this.#parseExpiration(body.Expiration),
      };
    } catch {
      return null;
    }
  }

  async #fetchIrsaCredentials(): Promise<ResolvedS3Credentials | null> {
    const tokenFile = process.env["AWS_WEB_IDENTITY_TOKEN_FILE"];
    const roleArn = process.env["AWS_ROLE_ARN"];
    if (!tokenFile || !roleArn) return null;

    try {
      const webIdentityToken = (await fsPromises.readFile(tokenFile, "utf-8")).trim();
      if (!webIdentityToken) return null;

      const stsBase = (process.env["AWS_STS_ENDPOINT"] || `https://sts.${this.#region}.amazonaws.com`).replace(
        /\/+$/,
        "",
      );
      const roleSessionName = process.env["AWS_ROLE_SESSION_NAME"] || "modelscript-s3-session";
      const formBody = new URLSearchParams({
        Action: "AssumeRoleWithWebIdentity",
        Version: "2011-06-15",
        RoleArn: roleArn,
        RoleSessionName: roleSessionName,
        WebIdentityToken: webIdentityToken,
      }).toString();

      const res = await fetch(`${stsBase}/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: formBody,
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;

      const text = await res.text();
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("json") || text.trimStart().startsWith("{")) {
        const parsed = JSON.parse(text) as {
          AssumeRoleWithWebIdentityResponse?: {
            AssumeRoleWithWebIdentityResult?: {
              Credentials?: {
                AccessKeyId?: string;
                SecretAccessKey?: string;
                SessionToken?: string;
                Expiration?: string | number;
              };
            };
          };
          Credentials?: {
            AccessKeyId?: string;
            SecretAccessKey?: string;
            SessionToken?: string;
            Expiration?: string | number;
          };
        };
        const creds =
          parsed.AssumeRoleWithWebIdentityResponse?.AssumeRoleWithWebIdentityResult?.Credentials ?? parsed.Credentials;
        if (creds?.AccessKeyId && creds?.SecretAccessKey) {
          const expMs =
            typeof creds.Expiration === "number" ? creds.Expiration * 1000 : this.#parseExpiration(creds.Expiration);
          return {
            accessKeyId: creds.AccessKeyId,
            secretAccessKey: creds.SecretAccessKey,
            sessionToken: creds.SessionToken || undefined,
            expiresAtMs: expMs,
          };
        }
      }

      // Standard AWS STS XML response parsing
      const accessKeyId = text.match(/<AccessKeyId>([^<]+)<\/AccessKeyId>/)?.[1]?.trim();
      const secretAccessKey = text.match(/<SecretAccessKey>([^<]+)<\/SecretAccessKey>/)?.[1]?.trim();
      const sessionToken = text.match(/<SessionToken>([^<]+)<\/SessionToken>/)?.[1]?.trim();
      const expiration = text.match(/<Expiration>([^<]+)<\/Expiration>/)?.[1]?.trim();
      if (!accessKeyId || !secretAccessKey) return null;
      return {
        accessKeyId,
        secretAccessKey,
        sessionToken: sessionToken || undefined,
        expiresAtMs: this.#parseExpiration(expiration),
      };
    } catch {
      return null;
    }
  }

  async #fetchImdsV2Credentials(): Promise<ResolvedS3Credentials | null> {
    if (process.env["AWS_EC2_METADATA_DISABLED"] === "true") {
      return null;
    }

    const imdsBase = (process.env["AWS_EC2_METADATA_SERVICE_ENDPOINT"] || "http://169.254.169.254").replace(/\/+$/, "");
    try {
      const tokenRes = await fetch(`${imdsBase}/latest/api/token`, {
        method: "PUT",
        headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
        signal: AbortSignal.timeout(1000),
      });
      if (!tokenRes.ok) return null;
      const imdsToken = (await tokenRes.text()).trim();
      if (!imdsToken) return null;

      const roleListRes = await fetch(`${imdsBase}/latest/meta-data/iam/security-credentials/`, {
        method: "GET",
        headers: { "X-aws-ec2-metadata-token": imdsToken },
        signal: AbortSignal.timeout(1000),
      });
      if (!roleListRes.ok) return null;
      const roleName = (await roleListRes.text())
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (!roleName) return null;

      const credsRes = await fetch(
        `${imdsBase}/latest/meta-data/iam/security-credentials/${encodeURIComponent(roleName)}`,
        {
          method: "GET",
          headers: { "X-aws-ec2-metadata-token": imdsToken },
          signal: AbortSignal.timeout(1000),
        },
      );
      if (!credsRes.ok) return null;
      const body = (await credsRes.json()) as {
        AccessKeyId?: string;
        SecretAccessKey?: string;
        Token?: string;
        Expiration?: string;
      };
      if (!body.AccessKeyId || !body.SecretAccessKey) return null;
      return {
        accessKeyId: body.AccessKeyId,
        secretAccessKey: body.SecretAccessKey,
        sessionToken: body.Token || undefined,
        expiresAtMs: this.#parseExpiration(body.Expiration),
      };
    } catch {
      return null;
    }
  }

  async #signAsync(
    method: string,
    urlStr: string,
    payload: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const creds = await this.#resolveCredentials();

    if (!creds) {
      if (process.env["NODE_ENV"] === "production") {
        throw new Error(
          "S3StorageDriver: Missing S3 credentials (S3_ACCESS_KEY_ID / AWS_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY / AWS_SECRET_ACCESS_KEY, or ECS/IRSA/IMDSv2) in production environment",
        );
      }
      // Unauthenticated / public access fallback in non-production
      return { ...extraHeaders };
    }

    const { accessKeyId: accessKey, secretAccessKey: secretKey, sessionToken } = creds;

    const url = new URL(urlStr);
    url.searchParams.sort();
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);

    const payloadHash = crypto.createHash("sha256").update(payload).digest("hex");

    const headersToSign: Record<string, string> = {
      host: url.host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      ...(sessionToken ? { "x-amz-security-token": sessionToken } : {}),
      ...extraHeaders,
    };

    const sortedHeaderKeys = Object.keys(headersToSign).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k.toLowerCase()}:${headersToSign[k]!.trim()}\n`).join("");
    const signedHeaders = sortedHeaderKeys.map((k) => k.toLowerCase()).join(";");

    const canonicalRequest = [
      method,
      url.pathname,
      url.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.#region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");

    const kDate = crypto.createHmac("sha256", `AWS4${secretKey}`).update(dateStamp).digest();
    const kRegion = crypto.createHmac("sha256", kDate).update(this.#region).digest();
    const kService = crypto.createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = crypto.createHmac("sha256", kService).update("aws4_request").digest();
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return {
      ...headersToSign,
      Authorization: authorization,
    };
  }
}
