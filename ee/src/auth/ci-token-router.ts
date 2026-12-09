// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type Request, type Response, type Router } from "express";
import { createEnterpriseRateLimiter, requireAdminOrAuditor, requireEnterpriseFeature } from "../license/middleware.js";
import {
  ALL_CI_SCOPES,
  exchangeCiOidcJwtForServiceToken,
  mintCiServiceToken,
  verifyCiServiceToken,
  type CiOidcJwksDocument,
  type CiOidcPolicy,
  type CiScope,
  type CiServiceTokenClaims,
} from "./ci-workload-auth.js";

const VALID_CI_SCOPES = new Set<string>(ALL_CI_SCOPES);
const MAX_OIDC_EXCHANGE_TTL_SECONDS = 3600;

export interface CiTokenRouterOptions {
  getSecret?: (() => string) | undefined;
  getOidcJwks?: (() => CiOidcJwksDocument | null) | undefined;
  getOidcPolicy?: (() => CiOidcPolicy | null) | undefined;
}

function defaultGetSecret(): string {
  return process.env["MSX_CI_TOKEN_SECRET"] || process.env["JWT_SECRET"] || "";
}

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function defaultGetOidcJwks(): CiOidcJwksDocument | null {
  const raw = process.env["MSX_CI_OIDC_JWKS_JSON"];
  if (!raw || !raw.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const keys = (parsed as { keys?: unknown }).keys;
    if (!Array.isArray(keys) || keys.length === 0) {
      return null;
    }
    return parsed as CiOidcJwksDocument;
  } catch {
    return null;
  }
}

function defaultGetOidcPolicy(): CiOidcPolicy | null {
  const allowedIssuers = parseCsvEnv(process.env["MSX_CI_OIDC_ALLOWED_ISSUERS"]);
  const audience = process.env["MSX_CI_OIDC_AUDIENCE"]?.trim() ?? "";
  if (allowedIssuers.length === 0 || !audience) {
    return null;
  }
  const allowedRepositories = parseCsvEnv(process.env["MSX_CI_OIDC_ALLOWED_REPOSITORIES"]);
  const rawProtected = process.env["MSX_CI_OIDC_PROTECTED_ONLY"]?.trim().toLowerCase();
  const protectedBranchesOnly = rawProtected === "true" || rawProtected === "1";
  return {
    allowedIssuers,
    audience,
    ...(allowedRepositories.length > 0 ? { allowedRepositories } : {}),
    ...(rawProtected !== undefined ? { protectedBranchesOnly } : {}),
  };
}

function parseCiScopes(rawScopes: unknown): { ok: true; scopes: CiScope[] } | { ok: false; message: string } {
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    return { ok: false, message: "Field 'scopes' must be a non-empty array of valid CI scopes." };
  }
  const scopes: CiScope[] = [];
  for (const scope of rawScopes) {
    if (typeof scope !== "string" || !VALID_CI_SCOPES.has(scope)) {
      return {
        ok: false,
        message: `Unsupported CI scope '${String(scope)}'. Allowed scopes: ${ALL_CI_SCOPES.join(", ")}.`,
      };
    }
    scopes.push(scope as CiScope);
  }
  return { ok: true, scopes };
}

function parsePositiveTtlSeconds(
  rawTtlSeconds: unknown,
): { ok: true; ttlSeconds?: number | undefined } | { ok: false; message: string } {
  if (rawTtlSeconds === undefined) {
    return { ok: true };
  }
  if (typeof rawTtlSeconds !== "number" || !Number.isFinite(rawTtlSeconds) || rawTtlSeconds <= 0) {
    return { ok: false, message: "Field 'ttlSeconds', when provided, must be a positive finite number." };
  }
  return { ok: true, ttlSeconds: rawTtlSeconds };
}

/**
 * Express router for minting, exchanging, and verifying scoped CI workload service tokens:
 * - `POST /ee/ci-tokens/mint`
 * - `POST /ee/ci-tokens/exchange-oidc`
 * - `POST /ee/ci-tokens/verify`
 */
export function createCiTokenRouter(options?: CiTokenRouterOptions): Router {
  const router = express.Router();
  router.use(createEnterpriseRateLimiter());
  const resolveSecret = options?.getSecret ?? defaultGetSecret;
  const resolveOidcJwks = options?.getOidcJwks ?? defaultGetOidcJwks;
  const resolveOidcPolicy = options?.getOidcPolicy ?? defaultGetOidcPolicy;

  router.post(
    "/ee/ci-tokens/mint",
    express.json(),
    requireEnterpriseFeature("saml_oidc_sso"),
    requireAdminOrAuditor({ productionOnly: true, actionDescription: "mint CI workload service tokens" }),
    (req: Request, res: Response): void => {
      const secret = resolveSecret();
      if (!secret) {
        res.status(500).json({
          error: "Configuration Error",
          code: "CI_TOKEN_SECRET_UNCONFIGURED",
          message: "MSX_CI_TOKEN_SECRET or JWT_SECRET must be configured to mint CI workload service tokens.",
        });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawSub = body["sub"];
      if (typeof rawSub !== "string" || !rawSub.trim()) {
        res.status(400).json({
          error: "Validation Error",
          message: "Field 'sub' must be a non-empty string.",
        });
        return;
      }

      const scopesResult = parseCiScopes(body["scopes"]);
      if (!scopesResult.ok) {
        res.status(400).json({
          error: "Validation Error",
          message: scopesResult.message,
        });
        return;
      }
      const scopes = scopesResult.scopes;

      const rawOrgId = body["orgId"];
      let orgId: string | undefined;
      if (rawOrgId !== undefined) {
        if (typeof rawOrgId !== "string" || !rawOrgId.trim()) {
          res.status(400).json({
            error: "Validation Error",
            message: "Field 'orgId', when provided, must be a non-empty string.",
          });
          return;
        }
        orgId = rawOrgId.trim();
      }

      const rawRepoAllowlist = body["repoAllowlist"];
      let repoAllowlist: string[] | undefined;
      if (rawRepoAllowlist !== undefined) {
        if (
          !Array.isArray(rawRepoAllowlist) ||
          !rawRepoAllowlist.every((entry) => typeof entry === "string" && entry.trim().length > 0)
        ) {
          res.status(400).json({
            error: "Validation Error",
            message: "Field 'repoAllowlist', when provided, must be an array of non-empty strings.",
          });
          return;
        }
        repoAllowlist = rawRepoAllowlist.map((entry) => entry.trim());
      }

      const ttlResult = parsePositiveTtlSeconds(body["ttlSeconds"]);
      if (!ttlResult.ok) {
        res.status(400).json({
          error: "Validation Error",
          message: ttlResult.message,
        });
        return;
      }
      const ttlSeconds = ttlResult.ttlSeconds;

      const token = mintCiServiceToken(
        {
          sub: rawSub.trim(),
          scopes,
          ...(orgId !== undefined ? { orgId } : {}),
          ...(repoAllowlist !== undefined ? { repoAllowlist } : {}),
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
        },
        secret,
      );

      const payloadB64 = token.slice("msx_ci_".length).split(".")[0] ?? "";
      const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as CiServiceTokenClaims;

      res.status(201).json({
        token,
        claims,
      });
    },
  );

  router.post(
    "/ee/ci-tokens/exchange-oidc",
    express.json(),
    requireEnterpriseFeature("saml_oidc_sso"),
    (req: Request, res: Response): void => {
      const secret = resolveSecret();
      if (!secret) {
        res.status(500).json({
          error: "Configuration Error",
          code: "CI_TOKEN_SECRET_UNCONFIGURED",
          message: "MSX_CI_TOKEN_SECRET or JWT_SECRET must be configured to exchange CI OIDC workload tokens.",
        });
        return;
      }

      const jwks = resolveOidcJwks();
      if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
        res.status(500).json({
          error: "Configuration Error",
          code: "CI_OIDC_JWKS_UNCONFIGURED",
          message: "MSX_CI_OIDC_JWKS_JSON must be configured with at least one RSA public key.",
        });
        return;
      }

      const policy = resolveOidcPolicy();
      if (!policy || !Array.isArray(policy.allowedIssuers) || policy.allowedIssuers.length === 0 || !policy.audience) {
        res.status(500).json({
          error: "Configuration Error",
          code: "CI_OIDC_POLICY_UNCONFIGURED",
          message: "MSX_CI_OIDC_ALLOWED_ISSUERS and MSX_CI_OIDC_AUDIENCE must be configured.",
        });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawIdToken = body["idToken"];
      if (typeof rawIdToken !== "string" || !rawIdToken.trim()) {
        res.status(400).json({
          error: "Validation Error",
          message: "Field 'idToken' must be a non-empty string.",
        });
        return;
      }

      let scopes: CiScope[] = ["ci:gate"];
      if (body["scopes"] !== undefined) {
        const scopesResult = parseCiScopes(body["scopes"]);
        if (!scopesResult.ok) {
          res.status(400).json({
            error: "Validation Error",
            message: scopesResult.message,
          });
          return;
        }
        scopes = scopesResult.scopes;
      }

      const ttlResult = parsePositiveTtlSeconds(body["ttlSeconds"]);
      if (!ttlResult.ok) {
        res.status(400).json({
          error: "Validation Error",
          message: ttlResult.message,
        });
        return;
      }
      const ttlSeconds =
        ttlResult.ttlSeconds !== undefined ? Math.min(ttlResult.ttlSeconds, MAX_OIDC_EXCHANGE_TTL_SECONDS) : undefined;

      const result = exchangeCiOidcJwtForServiceToken({
        jwt: rawIdToken.trim(),
        jwks,
        policy,
        secret,
        scopes,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      });

      if (!result.valid) {
        const isForbidden = result.statusCode === 403;
        res.status(result.statusCode).json({
          error: isForbidden ? "Forbidden" : "Unauthorized",
          code: isForbidden ? "CI_OIDC_FORBIDDEN" : "CI_OIDC_INVALID",
          message: result.reason,
        });
        return;
      }

      res.status(201).json({
        token: result.token,
        claims: result.claims,
        oidcClaims: result.oidcClaims,
      });
    },
  );

  router.post(
    "/ee/ci-tokens/verify",
    express.json(),
    requireEnterpriseFeature("saml_oidc_sso"),
    (req: Request, res: Response): void => {
      const secret = resolveSecret();
      if (!secret) {
        res.status(500).json({
          valid: false,
          reason: "MSX_CI_TOKEN_SECRET or JWT_SECRET must be configured to verify CI workload service tokens.",
        });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawToken = body["token"];
      const token = typeof rawToken === "string" ? rawToken : "";

      const rawRequiredScope = body["requiredScope"];
      let requiredScope: CiScope | undefined;
      if (rawRequiredScope !== undefined) {
        if (typeof rawRequiredScope !== "string" || !VALID_CI_SCOPES.has(rawRequiredScope)) {
          res.status(400).json({
            valid: false,
            reason: `Unsupported requiredScope '${String(rawRequiredScope)}'.`,
          });
          return;
        }
        requiredScope = rawRequiredScope as CiScope;
      }

      const rawRepo = body["repo"];
      const repo = typeof rawRepo === "string" ? rawRepo : undefined;

      const result = verifyCiServiceToken(token, secret, requiredScope, repo);
      if (!result.valid) {
        const isForbidden =
          result.reason.includes("lacks required scope") ||
          result.reason.includes("repoAllowlist") ||
          result.reason.includes("Repository context is required");
        res.status(isForbidden ? 403 : 401).json({
          valid: false,
          reason: result.reason,
        });
        return;
      }

      res.status(200).json({
        valid: true,
        claims: result.claims,
      });
    },
  );

  return router;
}
