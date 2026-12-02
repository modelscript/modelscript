// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";

export type CiScope = "ci:gate" | "hpc:sweep:submit" | "dossier:read" | "airgap:verify";

export const ALL_CI_SCOPES: readonly CiScope[] = [
  "ci:gate",
  "hpc:sweep:submit",
  "dossier:read",
  "airgap:verify",
] as const;

const VALID_CI_SCOPES = new Set<string>(ALL_CI_SCOPES);
const CI_TOKEN_PREFIX = "msx_ci_";
const DEFAULT_CI_TOKEN_TTL_SECONDS = 3600;
const MAX_OIDC_EXCHANGE_TTL_SECONDS = 3600;

export interface MintCiServiceTokenPayload {
  sub: string;
  orgId?: string | undefined;
  scopes: CiScope[];
  repoAllowlist?: string[] | undefined;
  ttlSeconds?: number | undefined;
}

export interface CiServiceTokenClaims {
  v: 1;
  jti: string;
  sub: string;
  orgId?: string | undefined;
  scopes: CiScope[];
  repoAllowlist?: string[] | undefined;
  iat: number;
  exp: number;
}

export type VerifyCiServiceTokenResult =
  { valid: true; claims: CiServiceTokenClaims } | { valid: false; reason: string };

export interface CiOidcPolicy {
  allowedIssuers: string[];
  audience: string;
  allowedRepositories?: string[] | undefined;
  protectedBranchesOnly?: boolean | undefined;
  nowSeconds?: number | undefined;
}

export interface NormalizedCiOidcClaims {
  iss: string;
  aud: string | string[];
  sub?: string | undefined;
  repository?: string | undefined;
  ref?: string | undefined;
  refProtected: boolean;
  exp: number;
  nbf?: number | undefined;
}

export type CiOidcValidationResult = { valid: true; claims: NormalizedCiOidcClaims } | { valid: false; reason: string };

export interface JwkRsaPublicKey {
  kty: "RSA";
  kid?: string | undefined;
  n: string;
  e: string;
  alg?: string | undefined;
  use?: string | undefined;
}

export interface CiOidcJwksDocument {
  keys: JwkRsaPublicKey[];
}

export type VerifyCiOidcJwtResult =
  { valid: true; claims: Record<string, unknown>; kid?: string | undefined } | { valid: false; reason: string };

export interface ExchangeCiOidcJwtOptions {
  jwt: string;
  jwks: CiOidcJwksDocument;
  policy: CiOidcPolicy;
  secret: string;
  scopes: CiScope[];
  ttlSeconds?: number | undefined;
}

export type CiOidcExchangeResult =
  | {
      valid: true;
      token: string;
      claims: CiServiceTokenClaims;
      oidcClaims: NormalizedCiOidcClaims;
    }
  | {
      valid: false;
      reason: string;
      statusCode: 401 | 403;
    };

export interface CiWorkloadAuthMiddlewareOptions {
  getSecret: () => string;
  requiredScope?: CiScope | undefined;
  getRepo?: ((req: Request) => string | undefined) | undefined;
}

function matchesRepoPattern(repo: string, allowlist: readonly string[]): boolean {
  const normalizedRepo = repo.trim().toLowerCase();
  if (!normalizedRepo) {
    return false;
  }
  return allowlist.some((pattern) => {
    const normalizedPattern = pattern.trim().toLowerCase();
    if (!normalizedPattern) {
      return false;
    }
    if (normalizedPattern === "*" || normalizedPattern === normalizedRepo) {
      return true;
    }
    if (normalizedPattern.endsWith("/*")) {
      const prefix = normalizedPattern.slice(0, -1); // keep trailing '/'
      return normalizedRepo.startsWith(prefix);
    }
    return false;
  });
}

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

function isProtectedRefName(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) {
    return false;
  }
  return (
    trimmed === "main" ||
    trimmed === "master" ||
    trimmed === "refs/heads/main" ||
    trimmed === "refs/heads/master" ||
    trimmed.startsWith("release/") ||
    trimmed.startsWith("refs/heads/release/") ||
    trimmed.startsWith("refs/tags/")
  );
}

/**
 * Mints a scoped, HMAC-SHA256 signed non-interactive CI service token (`msx_ci_<payload>.<sig>`)
 * for air-gapped CI runners and automated verification gates.
 */
export function mintCiServiceToken(payload: MintCiServiceTokenPayload, secret: string): string {
  if (!secret || typeof secret !== "string") {
    throw new Error("A non-empty HMAC signing secret is required to mint a CI service token.");
  }
  if (!payload.sub || typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new Error("CI service token payload requires a non-empty 'sub'.");
  }
  if (!Array.isArray(payload.scopes) || payload.scopes.length === 0) {
    throw new Error("CI service token payload requires at least one scope.");
  }
  for (const scope of payload.scopes) {
    if (!VALID_CI_SCOPES.has(scope)) {
      throw new Error(`Unsupported CI service token scope '${String(scope)}'.`);
    }
  }
  if (payload.ttlSeconds !== undefined && !Number.isFinite(payload.ttlSeconds)) {
    throw new Error("CI service token 'ttlSeconds' must be a finite number.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = payload.ttlSeconds ?? DEFAULT_CI_TOKEN_TTL_SECONDS;
  const claims: CiServiceTokenClaims = {
    v: 1,
    jti: `ci_${crypto.randomBytes(8).toString("hex")}`,
    sub: payload.sub.trim(),
    ...(payload.orgId !== undefined ? { orgId: payload.orgId } : {}),
    scopes: [...new Set(payload.scopes)],
    ...(payload.repoAllowlist !== undefined ? { repoAllowlist: [...payload.repoAllowlist] } : {}),
    iat: nowSec,
    exp: nowSec + ttl,
  };

  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf-8").toString("base64url");
  const sigB64 = crypto.createHmac("sha256", secret).update(payloadB64, "utf-8").digest("base64url");
  return `${CI_TOKEN_PREFIX}${payloadB64}.${sigB64}`;
}

/**
 * Verifies an HMAC-SHA256 CI service token offline, checking signature, expiration,
 * optional required scope, and optional repository allowlist.
 */
export function verifyCiServiceToken(
  token: string,
  secret: string,
  requiredScope?: CiScope,
  repo?: string,
): VerifyCiServiceTokenResult {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "Missing CI service token." };
  }
  if (!secret || typeof secret !== "string") {
    return { valid: false, reason: "Missing HMAC verification secret." };
  }

  const trimmed = token.trim();
  if (!trimmed.startsWith(CI_TOKEN_PREFIX)) {
    return { valid: false, reason: "CI service token must start with 'msx_ci_'." };
  }

  const body = trimmed.slice(CI_TOKEN_PREFIX.length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0 || dotIdx === body.length - 1 || body.indexOf(".", dotIdx + 1) !== -1) {
    return { valid: false, reason: "Malformed CI service token structure." };
  }

  const payloadB64 = body.slice(0, dotIdx);
  const sigB64 = body.slice(dotIdx + 1);

  try {
    const expectedSig = crypto.createHmac("sha256", secret).update(payloadB64, "utf-8").digest();
    const actualSig = Buffer.from(sigB64, "base64url");
    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
      return { valid: false, reason: "CI service token HMAC-SHA256 signature verification failed." };
    }

    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as Partial<CiServiceTokenClaims>;
    if (
      parsed.v !== 1 ||
      typeof parsed.jti !== "string" ||
      typeof parsed.sub !== "string" ||
      !Array.isArray(parsed.scopes) ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number"
    ) {
      return { valid: false, reason: "CI service token payload is missing required claims." };
    }

    if (!parsed.scopes.every((s): s is CiScope => typeof s === "string" && VALID_CI_SCOPES.has(s))) {
      return { valid: false, reason: "CI service token contains invalid scope claims." };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.exp <= nowSec) {
      return { valid: false, reason: `CI service token expired at ${new Date(parsed.exp * 1000).toISOString()}.` };
    }

    const claims: CiServiceTokenClaims = {
      v: 1,
      jti: parsed.jti,
      sub: parsed.sub,
      ...(typeof parsed.orgId === "string" ? { orgId: parsed.orgId } : {}),
      scopes: parsed.scopes,
      ...(Array.isArray(parsed.repoAllowlist)
        ? { repoAllowlist: parsed.repoAllowlist.filter((r): r is string => typeof r === "string") }
        : {}),
      iat: parsed.iat,
      exp: parsed.exp,
    };

    if (requiredScope && !claims.scopes.includes(requiredScope)) {
      return { valid: false, reason: `CI service token lacks required scope '${requiredScope}'.` };
    }

    if (claims.repoAllowlist && claims.repoAllowlist.length > 0) {
      if (!repo || !repo.trim()) {
        return { valid: false, reason: "Repository context is required for repo-restricted CI service token." };
      }
      if (!matchesRepoPattern(repo, claims.repoAllowlist)) {
        return { valid: false, reason: `Repository '${repo}' is not authorized by token repoAllowlist.` };
      }
    }

    return { valid: true, claims };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Failed to parse CI service token.",
    };
  }
}

/**
 * Validates OIDC Workload Identity claims from air-gapped GitLab CI or GitHub Actions runners
 * against issuer, audience, lifetime, repository allowlist, and protected-branch rules.
 */
export function validateCiOidcClaims(claims: Record<string, unknown>, policy: CiOidcPolicy): CiOidcValidationResult {
  const rawIss = claims["iss"];
  if (typeof rawIss !== "string" || !rawIss.trim()) {
    return { valid: false, reason: "OIDC claims missing valid 'iss' (issuer)." };
  }
  const normalizedIss = normalizeIssuer(rawIss);
  const allowedIssuers = policy.allowedIssuers.map(normalizeIssuer).filter(Boolean);
  if (allowedIssuers.length === 0 || !allowedIssuers.includes(normalizedIss)) {
    return { valid: false, reason: `Untrusted OIDC issuer '${rawIss}'.` };
  }

  const rawAud = claims["aud"];
  const audMatches =
    typeof rawAud === "string"
      ? rawAud === policy.audience
      : Array.isArray(rawAud) && rawAud.some((a) => typeof a === "string" && a === policy.audience);
  if (!audMatches) {
    return { valid: false, reason: `OIDC audience mismatch: expected '${policy.audience}'.` };
  }

  const nowSec = policy.nowSeconds ?? Math.floor(Date.now() / 1000);
  const rawExp = claims["exp"];
  if (typeof rawExp !== "number" || !Number.isFinite(rawExp)) {
    return { valid: false, reason: "OIDC claims missing valid numeric 'exp'." };
  }
  if (rawExp <= nowSec) {
    return { valid: false, reason: `OIDC workload token expired at ${new Date(rawExp * 1000).toISOString()}.` };
  }

  const rawNbf = claims["nbf"];
  if (rawNbf !== undefined) {
    if (typeof rawNbf !== "number" || !Number.isFinite(rawNbf)) {
      return { valid: false, reason: "OIDC 'nbf' claim must be a finite number." };
    }
    if (rawNbf > nowSec) {
      return { valid: false, reason: "OIDC workload token is not yet valid (nbf is in the future)." };
    }
  }

  const repository =
    typeof claims["repository"] === "string" && claims["repository"].trim()
      ? claims["repository"].trim()
      : typeof claims["project_path"] === "string" && claims["project_path"].trim()
        ? claims["project_path"].trim()
        : undefined;

  if (policy.allowedRepositories && policy.allowedRepositories.length > 0) {
    if (!repository) {
      return { valid: false, reason: "OIDC claims missing 'repository' or 'project_path'." };
    }
    if (!matchesRepoPattern(repository, policy.allowedRepositories)) {
      return { valid: false, reason: `Repository '${repository}' is not in allowedRepositories.` };
    }
  }

  const ref = typeof claims["ref"] === "string" && claims["ref"].trim() ? claims["ref"].trim() : undefined;
  const rawRefProtected = claims["ref_protected"];
  const hasExplicitRefProtected = rawRefProtected !== undefined;
  const explicitRefProtected = rawRefProtected === true || rawRefProtected === "true";
  const refProtected = hasExplicitRefProtected ? explicitRefProtected : Boolean(ref && isProtectedRefName(ref));

  if (policy.protectedBranchesOnly) {
    if (!ref && !hasExplicitRefProtected) {
      return { valid: false, reason: "OIDC claims missing 'ref' for protected branch enforcement." };
    }
    if (hasExplicitRefProtected && !explicitRefProtected) {
      return { valid: false, reason: `Ref '${ref ?? "<unknown>"}' is not protected (ref_protected=false).` };
    }
    if (!refProtected) {
      return { valid: false, reason: `Ref '${ref ?? "<unknown>"}' is not a protected branch or tag.` };
    }
  }

  const sub = typeof claims["sub"] === "string" ? claims["sub"] : undefined;

  return {
    valid: true,
    claims: {
      iss: normalizedIss,
      aud: rawAud as string | string[],
      ...(sub !== undefined ? { sub } : {}),
      ...(repository !== undefined ? { repository } : {}),
      ...(ref !== undefined ? { ref } : {}),
      refProtected,
      exp: rawExp,
      ...(typeof rawNbf === "number" ? { nbf: rawNbf } : {}),
    },
  };
}

function decodeBase64UrlJsonObject(segment: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf-8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function selectJwksRsaKey(
  jwks: CiOidcJwksDocument,
  rawKid: unknown,
): { ok: true; key: JwkRsaPublicKey; kid?: string | undefined } | { ok: false; reason: string } {
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    return { ok: false, reason: "OIDC JWKS document contains no keys." };
  }

  let matched: JwkRsaPublicKey | undefined;
  if (rawKid !== undefined) {
    if (typeof rawKid !== "string" || !rawKid.trim()) {
      return { ok: false, reason: "OIDC JWT header 'kid' must be a non-empty string." };
    }
    matched = jwks.keys.find((entry) => entry && entry.kid === rawKid);
    if (!matched) {
      return { ok: false, reason: `No matching JWK found for kid '${rawKid}'.` };
    }
  } else if (jwks.keys.length === 1) {
    matched = jwks.keys[0];
  } else {
    return { ok: false, reason: "OIDC JWT header is missing 'kid' and JWKS contains multiple keys." };
  }

  if (
    !matched ||
    matched.kty !== "RSA" ||
    typeof matched.n !== "string" ||
    !matched.n ||
    typeof matched.e !== "string" ||
    !matched.e
  ) {
    return { ok: false, reason: "Selected JWK is not a valid RSA public key." };
  }
  if (matched.alg !== undefined && matched.alg !== "RS256") {
    return { ok: false, reason: `Selected JWK algorithm '${matched.alg}' is not RS256.` };
  }
  if (matched.use !== undefined && matched.use !== "sig") {
    return { ok: false, reason: `Selected JWK use '${matched.use}' is not 'sig'.` };
  }

  const resolvedKid = typeof matched.kid === "string" ? matched.kid : typeof rawKid === "string" ? rawKid : undefined;
  return { ok: true, key: matched, ...(resolvedKid !== undefined ? { kid: resolvedKid } : {}) };
}

/**
 * Verifies an RS256-signed OIDC workload JWT against a local JWKS public key set
 * using Node's built-in `node:crypto` RSA-SHA256 verification.
 */
export function verifyCiOidcJwtSignature(jwtToken: string, jwks: CiOidcJwksDocument): VerifyCiOidcJwtResult {
  if (!jwtToken || typeof jwtToken !== "string") {
    return { valid: false, reason: "Missing OIDC JWT." };
  }

  const parts = jwtToken.trim().split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { valid: false, reason: "Malformed OIDC JWT structure." };
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  const header = decodeBase64UrlJsonObject(headerB64);
  if (!header) {
    return { valid: false, reason: "Failed to parse OIDC JWT header." };
  }

  if (header["alg"] !== "RS256") {
    return {
      valid: false,
      reason: `Unsupported OIDC JWT algorithm '${String(header["alg"] ?? "")}'; only RS256 is permitted.`,
    };
  }

  const keySelection = selectJwksRsaKey(jwks, header["kid"]);
  if (!keySelection.ok) {
    return { valid: false, reason: keySelection.reason };
  }

  try {
    const publicKey = crypto.createPublicKey({
      key: {
        kty: keySelection.key.kty,
        n: keySelection.key.n,
        e: keySelection.key.e,
      },
      format: "jwk",
    });
    const signingInput = `${headerB64}.${payloadB64}`;
    const signatureBytes = Buffer.from(sigB64, "base64url");
    if (signatureBytes.length === 0) {
      return { valid: false, reason: "OIDC JWT signature is empty." };
    }
    const verified = crypto.verify("RSA-SHA256", Buffer.from(signingInput, "utf-8"), publicKey, signatureBytes);
    if (!verified) {
      return { valid: false, reason: "OIDC JWT RS256 signature verification failed." };
    }
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Failed to verify OIDC JWT signature.",
    };
  }

  const claims = decodeBase64UrlJsonObject(payloadB64);
  if (!claims) {
    return { valid: false, reason: "Failed to parse OIDC JWT payload." };
  }

  return {
    valid: true,
    claims,
    ...(keySelection.kid !== undefined ? { kid: keySelection.kid } : {}),
  };
}

function isOidcPolicyForbiddenReason(reason: string): boolean {
  return (
    reason.includes("Untrusted OIDC issuer") ||
    reason.includes("allowedRepositories") ||
    reason.includes("missing 'repository'") ||
    reason.includes("not protected") ||
    reason.includes("not a protected branch") ||
    reason.includes("protected branch enforcement")
  );
}

/**
 * Verifies an RS256 OIDC workload JWT against JWKS and policy, then exchanges it for
 * a short-lived scoped `msx_ci_...` service token bound to the workload repository.
 */
export function exchangeCiOidcJwtForServiceToken(options: ExchangeCiOidcJwtOptions): CiOidcExchangeResult {
  const sigResult = verifyCiOidcJwtSignature(options.jwt, options.jwks);
  if (!sigResult.valid) {
    return { valid: false, reason: sigResult.reason, statusCode: 401 };
  }

  const claimsResult = validateCiOidcClaims(sigResult.claims, options.policy);
  if (!claimsResult.valid) {
    return {
      valid: false,
      reason: claimsResult.reason,
      statusCode: isOidcPolicyForbiddenReason(claimsResult.reason) ? 403 : 401,
    };
  }

  const oidcClaims = claimsResult.claims;
  const sub =
    oidcClaims.sub?.trim() || (oidcClaims.repository ? `oidc:${oidcClaims.repository}` : `oidc:${oidcClaims.iss}`);
  const requestedTtl = options.ttlSeconds ?? DEFAULT_CI_TOKEN_TTL_SECONDS;
  const boundedTtl = Math.min(requestedTtl, MAX_OIDC_EXCHANGE_TTL_SECONDS);

  const token = mintCiServiceToken(
    {
      sub,
      scopes: options.scopes,
      ...(oidcClaims.repository ? { repoAllowlist: [oidcClaims.repository] } : {}),
      ttlSeconds: boundedTtl,
    },
    options.secret,
  );

  const payloadB64 = token.slice(CI_TOKEN_PREFIX.length).split(".")[0] ?? "";
  const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as CiServiceTokenClaims;

  return {
    valid: true,
    token,
    claims,
    oidcClaims,
  };
}

function extractCiTokenFromRequest(req: Request): string | null {
  const authHeader = req.headers["authorization"];
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  const customHeader = req.headers["x-msx-ci-token"];
  if (typeof customHeader === "string" && customHeader.trim()) {
    return customHeader.trim();
  }

  return null;
}

/**
 * Express middleware authenticating non-interactive CI workload requests via
 * `Authorization: Bearer <token>` or `X-MSX-CI-Token` headers.
 */
export function createCiWorkloadAuthMiddleware(options: CiWorkloadAuthMiddlewareOptions) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = extractCiTokenFromRequest(req);
    if (!token) {
      res.status(401).json({
        error: "CI Authentication Required",
        code: "CI_TOKEN_MISSING",
        message: "Provide a CI service token via 'Authorization: Bearer <token>' or 'X-MSX-CI-Token'.",
      });
      return;
    }

    const repoHeader = req.headers["x-msx-ci-repo"];
    const repo = options.getRepo?.(req) ?? (typeof repoHeader === "string" ? repoHeader.trim() : undefined);
    const result = verifyCiServiceToken(token, options.getSecret(), options.requiredScope, repo);

    if (!result.valid) {
      const isForbidden =
        result.reason.includes("lacks required scope") ||
        result.reason.includes("repoAllowlist") ||
        result.reason.includes("Repository context is required");
      res.status(isForbidden ? 403 : 401).json({
        error: isForbidden ? "Forbidden" : "Unauthorized",
        code: isForbidden ? "CI_TOKEN_FORBIDDEN" : "CI_TOKEN_INVALID",
        message: result.reason,
      });
      return;
    }

    (req as Request & { ciWorkload?: CiServiceTokenClaims }).ciWorkload = result.claims;
    next();
  };
}
