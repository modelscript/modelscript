// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type Request, type Response, type Router } from "express";
import { requireAdminOrAuditor, requireEnterpriseFeature } from "../license/middleware.js";
import {
  ALL_CI_SCOPES,
  mintCiServiceToken,
  verifyCiServiceToken,
  type CiScope,
  type CiServiceTokenClaims,
} from "./ci-workload-auth.js";

const VALID_CI_SCOPES = new Set<string>(ALL_CI_SCOPES);

export interface CiTokenRouterOptions {
  getSecret?: (() => string) | undefined;
}

function defaultGetSecret(): string {
  return process.env["MSX_CI_TOKEN_SECRET"] || process.env["JWT_SECRET"] || "";
}

/**
 * Express router for minting and verifying scoped CI workload service tokens:
 * - `POST /ee/ci-tokens/mint`
 * - `POST /ee/ci-tokens/verify`
 */
export function createCiTokenRouter(options?: CiTokenRouterOptions): Router {
  const router = express.Router();
  const resolveSecret = options?.getSecret ?? defaultGetSecret;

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

      const rawScopes = body["scopes"];
      if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
        res.status(400).json({
          error: "Validation Error",
          message: "Field 'scopes' must be a non-empty array of valid CI scopes.",
        });
        return;
      }

      const scopes: CiScope[] = [];
      for (const scope of rawScopes) {
        if (typeof scope !== "string" || !VALID_CI_SCOPES.has(scope)) {
          res.status(400).json({
            error: "Validation Error",
            message: `Unsupported CI scope '${String(scope)}'. Allowed scopes: ${ALL_CI_SCOPES.join(", ")}.`,
          });
          return;
        }
        scopes.push(scope as CiScope);
      }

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

      const rawTtlSeconds = body["ttlSeconds"];
      let ttlSeconds: number | undefined;
      if (rawTtlSeconds !== undefined) {
        if (typeof rawTtlSeconds !== "number" || !Number.isFinite(rawTtlSeconds) || rawTtlSeconds <= 0) {
          res.status(400).json({
            error: "Validation Error",
            message: "Field 'ttlSeconds', when provided, must be a positive finite number.",
          });
          return;
        }
        ttlSeconds = rawTtlSeconds;
      }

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
