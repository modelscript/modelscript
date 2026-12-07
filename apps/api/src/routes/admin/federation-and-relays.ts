// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Request, type Response, type Router } from "express";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { isFederationDisabled } from "../../util/tier-presets.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, moderatorAuth, type AdminRouteContext } from "./admin-helpers.js";

const FEDERATION_DOMAIN_SCHEMA = {
  type: "object",
  properties: {
    domain: { type: "string", required: true },
    tier: { type: "string", required: true },
    reason: { type: "string" },
    reject_media: { type: "number", required: true },
    reject_reports: { type: "number", required: true },
    obfuscate: { type: "number", required: true },
    public_comment: { type: "string", required: true, nullable: true },
    private_comment: { type: "string", required: true, nullable: true },
    unavailable_since: { type: "string", required: true, nullable: true },
    consecutive_failures: { type: "number", required: true },
    last_seen_at: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

const FEDERATION_RELAY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    inbox_url: { type: "string", required: true },
    actor_url: { type: "string", required: true },
    domain: { type: "string" },
    state: { type: "string", enum: ["pending", "accepted", "rejected", "paused"] as const, required: true },
    follow_activity_id: { type: "string", nullable: true },
    last_received_at: { type: "string", nullable: true },
    last_error: { type: "string", nullable: true },
    forwarded_count: { type: "number", required: true },
    received_count: { type: "number", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

export function createFederationAndRelaysRouter({ database }: AdminRouteContext): Router {
  const router = express.Router();

  // ── Federation Domain Tiering & Delivery Queue ──

  /**
   * GET /api/v1/admin/federation/domains
   * Lists all federation domain rules and tiers
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/federation/domains",
      summary: "List federation domain rules and tiers",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Federation domain rules",
          schema: {
            type: "object",
            properties: {
              domains: { type: "array", required: true, items: FEDERATION_DOMAIN_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const domains = database.listFederationDomains();
        send(200, { domains, count: domains.length });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/federation/domains error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list federation domains") });
      }
    },
  );

  /**
   * GET /api/v1/admin/federation/domains/export
   * Exports federation domain allow/silence/suspend rules in CSV (Mastodon/IFTAS compatible) or JSON format
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/federation/domains/export",
      summary: "Export federation domain rules as CSV or JSON",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      query: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["csv", "json"] as const },
          download: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Exported federation domain rules",
          schema: {
            type: "object",
            properties: {
              format: { type: "string", enum: ["csv", "json"] as const, required: true },
              count: { type: "number", required: true },
              content: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const format: "csv" | "json" = query.format === "csv" ? "csv" : "json";
        const content = database.exportFederationDomains(format);
        const domains = database.listFederationDomains();
        if (query.download === "true") {
          res.setHeader(
            "Content-Type",
            format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
          );
          res.setHeader("Content-Disposition", `attachment; filename="modelscript-federation-domains.${format}"`);
          res.send(content);
          return;
        }
        send(200, { format, count: domains.length, content });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/federation/domains/export error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export federation domains") });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/domains/import
   * Bulk imports federation domain rules from CSV or JSON in merge or replace mode
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/domains/import",
      summary: "Bulk import federation domain rules",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["merge", "replace"] as const },
          format: { type: "string", enum: ["csv", "json"] as const },
          content: { type: "string" },
          csv: { type: "string" },
          domains: {
            type: "array",
            items: {
              type: "object",
              properties: {
                domain: { type: "string", required: true },
                tier: { type: "string", enum: ["allow", "silence", "suspend"] as const },
                reason: { type: "string", nullable: true },
              },
            },
          },
        },
      } as const,
      responses: {
        200: {
          description: "Federation domain import summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              importedCount: { type: "number", required: true },
              imported: { type: "number", required: true },
              skipped: { type: "number", required: true },
              mode: { type: "string", enum: ["merge", "replace"] as const, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const mode: "merge" | "replace" = body?.mode === "replace" ? "replace" : "merge";
        const entries: { domain: string; tier: "allow" | "silence" | "suspend"; reason?: string | undefined }[] = [];

        const rawTextContent =
          typeof body?.content === "string" ? body.content : typeof body?.csv === "string" ? body.csv : null;

        if (Array.isArray(body?.domains)) {
          for (const item of body.domains) {
            if (item && typeof item.domain === "string") {
              entries.push({
                domain: item.domain,
                tier: item.tier === "allow" || item.tier === "silence" ? item.tier : "suspend",
                reason: typeof item.reason === "string" ? item.reason : undefined,
              });
            }
          }
        } else if (rawTextContent !== null) {
          const raw = rawTextContent.trim();
          if (raw.startsWith("[") || body?.format === "json") {
            const parsed: unknown = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              for (const rawItem of parsed) {
                const item = rawItem as Record<string, unknown>;
                if (item && typeof item["domain"] === "string") {
                  const tierVal = item["tier"];
                  const sevVal = item["severity"];
                  const reasonVal = item["reason"] ?? item["public_comment"];
                  entries.push({
                    domain: item["domain"],
                    tier:
                      tierVal === "allow" || sevVal === "allow"
                        ? "allow"
                        : tierVal === "silence" || sevVal === "silence"
                          ? "silence"
                          : "suspend",
                    reason: typeof reasonVal === "string" ? reasonVal : undefined,
                  });
                }
              }
            }
          } else {
            const lines = raw.split(/\r?\n/);
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith("#")) continue;
              const parts = trimmed.split(",");
              const domain = (parts[0] || "").replace(/^"|"$/g, "").trim();
              const rawSeverity = (parts[1] || "suspend").replace(/^"|"$/g, "").trim().toLowerCase();
              const comment = parts.slice(2).join(",").replace(/^"|"$/g, "").replace(/""/g, '"').trim();
              if (!domain || domain === "domain") continue;
              const tier: "allow" | "silence" | "suspend" =
                rawSeverity === "allow"
                  ? "allow"
                  : rawSeverity === "silence" || rawSeverity === "limit"
                    ? "silence"
                    : "suspend";
              entries.push({ domain, tier, reason: comment || undefined });
            }
          }
        }

        if (entries.length === 0) {
          res.status(400).json({ error: "No valid federation domain entries found to import" });
          return;
        }

        const result = database.importFederationDomains(entries, mode);
        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_domains_imported",
          resourceType: "domain",
          resourceId: `bulk(${result.importedCount})`,
          ipAddress: getClientIp(req),
          details: { importedCount: result.importedCount, mode },
        });

        send(200, {
          success: true,
          importedCount: result.importedCount,
          imported: result.importedCount,
          skipped: 0,
          mode,
        });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to import federation domains" });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/test-domain
   * Runs a diagnostic readiness check for federating with a remote domain
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/test-domain",
      summary: "Test federation readiness for a remote domain",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          domain: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Remote domain federation readiness diagnostics",
          schema: {
            type: "object",
            properties: {
              domain: { type: "string", required: true },
              validSyntax: { type: "boolean", required: true },
              currentTier: { type: "string", required: true },
              effectiveTier: { type: "string", required: true },
              reason: { type: "string", required: true, nullable: true },
              federationMode: { type: "string", required: true },
              exportControlStatus: { type: "string", required: true },
              allowedByPolicy: { type: "boolean", required: true },
              nodeInfoUrl: { type: "string", required: true },
              actorInboxUrl: { type: "string", required: true },
              ready: { type: "boolean", required: true },
              probeResult: { type: "string", required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    ({ body, res, send }) => {
      try {
        const rawDomain = typeof body?.domain === "string" ? body.domain.trim().toLowerCase() : "";
        const cleanDomain = rawDomain.replace(/^https?:\/\//, "").split("/")[0] || "";
        const validSyntax = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleanDomain);
        if (!cleanDomain || !validSyntax) {
          res.status(400).json({ error: "Valid domain hostname is required (e.g., peer.example.org)" });
          return;
        }

        const sanctionedTlds = [".cu", ".ir", ".kp", ".sy", ".ru", ".by"];
        const isSanctionedTld = sanctionedTlds.some((tld) => cleanDomain.endsWith(tld));
        const tierInfo = database.getDomainTier(cleanDomain);
        const settings = database.getInstanceSettings();
        const allowedByPolicy = !isSanctionedTld && database.isDomainAllowedForFederation(cleanDomain);

        send(200, {
          domain: cleanDomain,
          validSyntax,
          currentTier: tierInfo.tier,
          effectiveTier: tierInfo.tier,
          reason: tierInfo.reason ?? null,
          federationMode: settings.federationMode,
          exportControlStatus: isSanctionedTld ? "blocked_ofac_tld" : "cleared",
          allowedByPolicy,
          nodeInfoUrl: `https://${cleanDomain}/.well-known/nodeinfo`,
          actorInboxUrl: `https://${cleanDomain}/inbox`,
          ready: validSyntax && allowedByPolicy,
          probeResult: null,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/federation/test-domain error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to test remote domain") });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/verify-ingress
   * Probes public reachability of the instance's public domain/URL, detecting Cloudflare Tunnels
   * and verifying that ActivityPub (.well-known/webfinger and /inbox) are accessible externally.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/verify-ingress",
      summary: "Verify public ActivityPub federation ingress reachability",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [
        (req: Request, res: Response, next: express.NextFunction) => {
          if (!database.isInstanceInitialized() && !req.headers.authorization) {
            next();
            return;
          }
          adminAuth(req, res, next);
        },
        express.json(),
      ],
      body: {
        type: "object",
        properties: {
          targetUrl: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Federation ingress verification result",
          schema: {
            type: "object",
            properties: {
              domain: { type: "string", required: true },
              targetUrl: { type: "string", required: true },
              webfingerUrl: { type: "string", required: true },
              inboxUrl: { type: "string", required: true },
              reachable: { type: "boolean", required: true },
              latencyMs: { type: "number", required: true },
              tunnelDetected: { type: "boolean", required: true },
              cfRay: { type: "string", required: true, nullable: true },
              federationMode: { type: "string", required: true },
              details: { type: "string", required: true },
              verifiedAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const settings = database.getInstanceSettings();
        if (isFederationDisabled(settings)) {
          res.status(403).json({
            error: "Federation ingress verification is disabled on air-gapped or non-federated nodes.",
          });
          return;
        }

        const rawTarget =
          typeof body?.targetUrl === "string" && body.targetUrl.trim()
            ? body.targetUrl.trim()
            : process.env["PUBLIC_URL"] || "https://modelscript.net";

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawTarget);
          if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
            throw new Error("Invalid protocol");
          }
        } catch {
          res.status(400).json({ error: `Invalid target URL: '${rawTarget}'` });
          return;
        }

        const domain = parsedUrl.hostname;
        const webfingerUrl = `${parsedUrl.origin}/.well-known/webfinger?resource=acct:instance@${domain}`;
        const inboxUrl = `${parsedUrl.origin}/inbox`;

        // Check current request headers to see if caller came through Cloudflare
        const isCfConnecting = Boolean(req.headers["cf-ray"] || req.headers["cf-connecting-ip"]);
        const cfRay = req.headers["cf-ray"] as string | undefined;

        // In test mode or when requested, perform simulated or live verification
        let probeReachable = true;
        let latencyMs = 15;
        let tunnelDetected = isCfConnecting;
        let statusDetails = "Ingress verified successfully.";

        if (process.env["NODE_ENV"] !== "test") {
          const startTime = Date.now();
          try {
            const probeRes = await safePublicFetch(webfingerUrl, {
              method: "GET",
              headers: {
                "User-Agent": "ModelScript-Ingress-Probe/1.0",
                Accept: "application/jrd+json, application/json",
              },
              signal: AbortSignal.timeout(6000),
            });

            latencyMs = Date.now() - startTime;
            probeReachable = probeRes.ok;
            const serverHdr = probeRes.headers.get("server") || "";
            const probeCfRay = probeRes.headers.get("cf-ray");
            if (probeCfRay || serverHdr.toLowerCase().includes("cloudflare")) {
              tunnelDetected = true;
            }
            if (!probeRes.ok) {
              statusDetails = `Public probe received HTTP ${probeRes.status} from ${webfingerUrl}`;
            }
          } catch (probeErr: unknown) {
            probeReachable = false;
            latencyMs = Date.now() - startTime;
            statusDetails = probeErr instanceof Error ? probeErr.message : "Failed to connect to public endpoint";
          }
        }

        send(200, {
          domain,
          targetUrl: parsedUrl.origin,
          webfingerUrl,
          inboxUrl,
          reachable: probeReachable,
          latencyMs,
          tunnelDetected,
          cfRay: cfRay ?? null,
          federationMode: settings.federationMode,
          details: statusDetails,
          verifiedAt: new Date().toISOString(),
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/federation/verify-ingress error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to verify ingress reachability") });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/domains
   * Set domain tier (allow, silence, suspend) and granular policy flags
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/domains",
      summary: "Set federation domain tier and policy flags",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          domain: { type: "string", required: true },
          tier: { type: "string", enum: ["allow", "silence", "suspend"] as const, required: true },
          reason: { type: "string" },
          rejectMedia: { type: "boolean" },
          reject_media: { type: "boolean" },
          rejectReports: { type: "boolean" },
          reject_reports: { type: "boolean" },
          obfuscate: { type: "boolean" },
          publicComment: { type: "string" },
          public_comment: { type: "string" },
          privateComment: { type: "string" },
          private_comment: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Federation domain policy updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              domain: { type: "string", required: true },
              tier: { type: "string", enum: ["allow", "silence", "suspend"] as const, required: true },
              reason: { type: "string" },
              rejectMedia: { type: "boolean" },
              rejectReports: { type: "boolean" },
              obfuscate: { type: "boolean" },
              publicComment: { type: "string" },
              privateComment: { type: "string" },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const {
        domain,
        tier,
        reason,
        rejectMedia,
        reject_media,
        rejectReports,
        reject_reports,
        obfuscate,
        publicComment,
        public_comment,
        privateComment,
        private_comment,
      } = body ?? {};

      if (!domain || typeof domain !== "string") {
        res.status(400).json({ error: "Valid domain is required" });
        return;
      }

      if (!["allow", "silence", "suspend"].includes(tier)) {
        res.status(400).json({ error: "Tier must be 'allow', 'silence', or 'suspend'" });
        return;
      }

      try {
        const options = {
          rejectMedia:
            rejectMedia !== undefined
              ? Boolean(rejectMedia)
              : reject_media !== undefined
                ? Boolean(reject_media)
                : undefined,
          rejectReports:
            rejectReports !== undefined
              ? Boolean(rejectReports)
              : reject_reports !== undefined
                ? Boolean(reject_reports)
                : undefined,
          obfuscate: obfuscate !== undefined ? Boolean(obfuscate) : undefined,
          publicComment:
            typeof publicComment === "string"
              ? publicComment
              : typeof public_comment === "string"
                ? public_comment
                : undefined,
          privateComment:
            typeof privateComment === "string"
              ? privateComment
              : typeof private_comment === "string"
                ? private_comment
                : undefined,
        };
        database.setDomainTier(domain, tier, reason, options);

        database.logAudit({
          actorId: req.user?.id || null,
          action: `federation_tier_${tier}`,
          resourceType: "domain",
          resourceId: domain.toLowerCase(),
          ipAddress: getClientIp(req),
          details: { domain, tier, reason, ...options },
        });

        send(201, {
          success: true,
          domain: domain.toLowerCase(),
          tier,
          reason,
          ...options,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Set domain tier error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to set domain tier") });
      }
    },
  );

  /**
   * DELETE /api/v1/admin/federation/domains/:domain
   * Remove domain override rule (defaults back to allow)
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/federation/domains/:domain",
      summary: "Delete a federation domain override rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      params: {
        type: "object",
        properties: {
          domain: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Domain rule deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              domain: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const domain = params.domain;
      try {
        database.deleteDomainTier(domain);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_tier_removed",
          resourceType: "domain",
          resourceId: domain.toLowerCase(),
          ipAddress: getClientIp(req),
        });

        send(200, { success: true, domain: domain.toLowerCase() });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Delete domain tier error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete domain tier") });
      }
    },
  );

  /**
   * GET /api/v1/admin/federation/queue
   * Inspects S2S ActivityPub delivery queue and dead-letter failures
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/federation/queue",
      summary: "Inspect ActivityPub federation delivery queue",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
          domain: { type: "string" },
          limit: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Federation delivery queue statistics and items",
          schema: {
            type: "object",
            properties: {
              stats: {
                type: "object",
                required: true,
                properties: {
                  pending: { type: "number", required: true },
                  processing: { type: "number", required: true },
                  completed: { type: "number", required: true },
                  failed: { type: "number", required: true },
                  total: { type: "number", required: true },
                },
              },
              deliveries: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    activity_type: { type: "string", required: true },
                    activity_id: { type: "string", required: true },
                    payload: { type: "string", required: true },
                    target_inbox_url: { type: "string", required: true },
                    target_domain: { type: "string", required: true },
                    attempts: { type: "number", required: true },
                    max_attempts: { type: "number", required: true },
                    next_retry_at: { type: "string", required: true },
                    last_error: { type: "string", required: true, nullable: true },
                    status: { type: "string", required: true },
                    created_at: { type: "string", required: true },
                    updated_at: { type: "string", required: true },
                  },
                },
              },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const status = typeof query.status === "string" ? query.status : undefined;
        const domain = typeof query.domain === "string" ? query.domain : undefined;
        const limit = Math.min(100, Math.max(1, parseInt(query.limit ?? "", 10) || 50));

        const stats = database.getFederationQueueStats();
        const deliveries = database.listFederationDeliveries(status, domain, limit);
        send(200, { stats, deliveries, count: deliveries.length });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/federation/queue error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch federation delivery queue") });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/queue/retry
   * Resets failed S2S deliveries back to pending for immediate retry
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/queue/retry",
      summary: "Retry failed federation deliveries",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          domain: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Federation deliveries queued for retry",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              retriedCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const domain = typeof body?.domain === "string" ? body.domain : undefined;
        const result = database.retryFailedFederationDeliveries(domain);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_queue_retried",
          resourceType: "federation_queue",
          resourceId: domain || "all",
          ipAddress: getClientIp(req),
          details: { domain, ...result },
        });

        send(200, { success: true, ...result });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/federation/queue/retry error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to retry federation deliveries") });
      }
    },
  );

  /**
   * DELETE /api/v1/admin/federation/queue
   * Purges matching entries from the S2S delivery queue
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/federation/queue",
      summary: "Purge entries from the federation delivery queue",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
          domain: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Federation queue entries purged",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              deletedCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const status = (typeof query.status === "string" ? query.status : undefined) || "failed";
        const domain = typeof query.domain === "string" ? query.domain : undefined;
        const result = database.purgeFederationDeliveries(status, domain);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_queue_purged",
          resourceType: "federation_queue",
          resourceId: `${status}:${domain || "all"}`,
          ipAddress: getClientIp(req),
          details: { status, domain, ...result },
        });

        send(200, { success: true, ...result });
      } catch (err: unknown) {
        logger.error("[AdminRouter] DELETE /admin/federation/queue error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to purge federation delivery queue") });
      }
    },
  );

  /**
   * GET /api/v1/admin/federation/health
   * Returns per-domain ActivityPub delivery health and dead-peer diagnostics
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/federation/health",
      summary: "Get per-domain ActivityPub delivery health diagnostics",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      responses: {
        200: {
          description: "Per-domain federation health and queue stats",
          schema: {
            type: "object",
            properties: {
              domains: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    domain: { type: "string", required: true },
                    tier: { type: "string", enum: ["allow", "silence", "suspend"] as const, required: true },
                    pending: { type: "number", required: true },
                    processing: { type: "number", required: true },
                    completed: { type: "number", required: true },
                    failed: { type: "number", required: true },
                    total: { type: "number", required: true },
                    maxAttempts: { type: "number", required: true },
                    lastError: { type: "string", required: true, nullable: true },
                    lastUpdatedAt: { type: "string", required: true, nullable: true },
                    unavailableSince: { type: "string", required: true, nullable: true },
                    consecutiveFailures: { type: "number", required: true },
                    lastSeenAt: { type: "string", required: true, nullable: true },
                  },
                },
              },
              queueStats: {
                type: "object",
                required: true,
                properties: {
                  pending: { type: "number", required: true },
                  processing: { type: "number", required: true },
                  completed: { type: "number", required: true },
                  failed: { type: "number", required: true },
                  total: { type: "number", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const domains = database.getFederationDomainHealth();
        const queueStats = database.getFederationQueueStats();
        send(200, { domains, queueStats });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/federation/health error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch federation domain health") });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/circuit-break
   * Trips the circuit breaker for a dead/failing peer domain (sets domain tier to suspend/silence and purges queued deliveries)
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/circuit-break",
      summary: "Trip circuit breaker for a peer federation domain",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth, express.json()],
      body: {
        type: "object",
        properties: {
          domain: { type: "string", required: true },
          tier: { type: "string", enum: ["silence", "suspend"] as const },
          reason: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Circuit breaker tripped",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              domain: { type: "string", required: true },
              tier: { type: "string", enum: ["silence", "suspend"] as const, required: true },
              purgedDeliveries: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const domain = typeof body?.domain === "string" ? body.domain.trim() : "";
        if (!domain) {
          res.status(400).json({ error: "domain is required" });
          return;
        }
        const tier: "silence" | "suspend" = body?.tier === "silence" ? "silence" : "suspend";
        const reason = typeof body?.reason === "string" ? body.reason.trim() : undefined;

        const result = database.circuitBreakFederationDomain(domain, tier, reason);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_domain_circuit_broken",
          resourceType: "federation_domain",
          resourceId: result.domain,
          ipAddress: getClientIp(req),
          details: result,
        });

        send(200, {
          success: true,
          ...result,
        });
      } catch (err: unknown) {
        res
          .status(400)
          .json({ error: err instanceof Error ? err.message : "Failed to trip federation circuit breaker" });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/move
   * Broadcasts a W3C ActivityPub Move activity (alsoKnownAs) to federated peer inboxes for account/instance domain migration
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/move",
      summary: "Broadcast an ActivityPub Move activity for domain migration",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          sourceActorUri: { type: "string", required: true },
          targetActorUri: { type: "string", required: true },
          alsoKnownAs: { type: "array", items: { type: "string" } },
        },
      } as const,
      responses: {
        200: {
          description: "ActivityPub Move broadcast queued",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              activityId: { type: "string", required: true },
              type: { type: "string", enum: ["Move"] as const, required: true },
              actor: { type: "string", required: true },
              object: { type: "string", required: true },
              target: { type: "string", required: true },
              alsoKnownAs: { type: "array", required: true, items: { type: "string" } },
              queuedDeliveries: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const sourceActorUri = typeof body?.sourceActorUri === "string" ? body.sourceActorUri.trim() : "";
      const targetActorUri = typeof body?.targetActorUri === "string" ? body.targetActorUri.trim() : "";
      const alsoKnownAs = Array.isArray(body?.alsoKnownAs)
        ? body.alsoKnownAs.map((s) => String(s).trim()).filter(Boolean)
        : undefined;

      if (!sourceActorUri || !targetActorUri) {
        res.status(400).json({ error: "sourceActorUri and targetActorUri are required" });
        return;
      }

      try {
        const migration = database.recordActivityPubMigration({
          sourceActorUri,
          targetActorUri,
          alsoKnownAs,
          actorId: req.user?.id || null,
        });

        database.logAudit({
          actorId: req.user?.id || null,
          action: "activitypub_move_broadcast",
          resourceType: "federation_domain",
          resourceId: targetActorUri,
          ipAddress: getClientIp(req),
          details: migration,
        });

        send(200, {
          success: true,
          ...migration,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/federation/move error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to broadcast ActivityPub Move") });
      }
    },
  );

  // ── ActivityPub Relays (FEP-ae97) ──

  /**
   * GET /api/v1/admin/federation/relays
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/federation/relays",
      summary: "List configured ActivityPub relays",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Configured ActivityPub relays",
          schema: {
            type: "object",
            properties: {
              relays: { type: "array", required: true, items: FEDERATION_RELAY_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        send(200, { relays: database.listFederationRelays() });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/federation/relays error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list federation relays") });
      }
    },
  );

  /**
   * POST /api/v1/admin/federation/relays
   * Subscribes the instance to an ActivityPub Relay inbox
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/relays",
      summary: "Subscribe to an ActivityPub relay inbox",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          inboxUrl: { type: "string" },
          inbox_url: { type: "string" },
          actorUrl: { type: "string" },
          state: { type: "string", enum: ["pending", "accepted", "paused"] as const },
        },
      } as const,
      responses: {
        201: {
          description: "Relay subscription created",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              relay: { ...FEDERATION_RELAY_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const inboxUrl = String(body?.inboxUrl || body?.inbox_url || "").trim();
      const actorUrl =
        typeof body?.actorUrl === "string" && body.actorUrl.trim()
          ? body.actorUrl.trim()
          : inboxUrl.replace(/\/inbox\/?$/, "/actor");
      const initialState = body?.state === "accepted" || body?.state === "paused" ? body.state : "pending";

      if (!inboxUrl) {
        res.status(400).json({ error: "inboxUrl is required" });
        return;
      }

      try {
        const parsedInbox = assertSafePublicUrl(inboxUrl);
        const baseUrl = process.env["PUBLIC_URL"] || `${req.protocol}://${req.get("host") || "modelscript.net"}`;
        const followActivityId = `${baseUrl}/relays/follow-${Date.now()}`;
        const relay = database.addFederationRelay(inboxUrl, actorUrl, followActivityId, initialState);

        if (!isFederationDisabled(database.getInstanceSettings())) {
          const followActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: followActivityId,
            type: "Follow",
            actor: `${baseUrl}/actor`,
            object: "https://www.w3.org/ns/activitystreams#Public",
          };
          database.enqueueFederationDelivery(
            "Follow",
            followActivityId,
            followActivity,
            inboxUrl,
            parsedInbox.hostname,
          );
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_relay_added",
          resourceType: "federation_relay",
          resourceId: String(relay.id),
          ipAddress: getClientIp(req),
          details: { inboxUrl, actorUrl, state: relay.state },
        });

        send(201, { success: true, relay });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to add federation relay" });
      }
    },
  );

  /**
   * PATCH /api/v1/admin/federation/relays/:id
   * Updates relay state (accepted, paused, pending, rejected)
   */
  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1",
      path: "/admin/federation/relays/:id",
      summary: "Update ActivityPub relay subscription state",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["pending", "accepted", "rejected", "paused"] as const, required: true },
          lastError: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        200: {
          description: "Relay subscription updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              relay: FEDERATION_RELAY_SCHEMA,
            },
          } as const,
        },
      },
    },
    ({ params, body, res, send }) => {
      const relayId = Number(params.id);
      const state = body?.state;
      if (!state || !["pending", "accepted", "rejected", "paused"].includes(state)) {
        res.status(400).json({ error: "state must be 'pending', 'accepted', 'rejected', or 'paused'" });
        return;
      }

      const updated = database.updateFederationRelayState(relayId, state, body?.lastError);
      if (!updated) {
        res.status(404).json({ error: "Relay not found" });
        return;
      }
      const relay = database.getFederationRelayById(relayId);
      send(200, { success: true, relay });
    },
  );

  /**
   * DELETE /api/v1/admin/federation/relays/:id
   * Unsubscribes from a relay and sends Undo(Follow)
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/federation/relays/:id",
      summary: "Unsubscribe from an ActivityPub relay",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Relay unsubscribed",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const relayId = Number(params.id);
      const relay = database.getFederationRelayById(relayId);
      if (!relay) {
        res.status(404).json({ error: "Relay not found" });
        return;
      }

      database.deleteFederationRelay(relayId);

      try {
        if (!isFederationDisabled(database.getInstanceSettings())) {
          const parsedInbox = new URL(relay.inbox_url);
          const baseUrl = process.env["PUBLIC_URL"] || `${req.protocol}://${req.get("host") || "modelscript.net"}`;
          const undoId = `${baseUrl}/relays/undo-follow-${Date.now()}`;
          const undoActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: undoId,
            type: "Undo",
            actor: `${baseUrl}/actor`,
            object: {
              id: relay.follow_activity_id || `${baseUrl}/relays/follow-${relay.id}`,
              type: "Follow",
              actor: `${baseUrl}/actor`,
              object: "https://www.w3.org/ns/activitystreams#Public",
            },
          };
          database.enqueueFederationDelivery("Undo", undoId, undoActivity, relay.inbox_url, parsedInbox.hostname);
        }
      } catch {
        // Non-fatal: relay is already removed locally; ignore malformed inbox URLs when enqueueing Undo
      }

      database.logAudit({
        actorId: req.user?.id || null,
        action: "federation_relay_removed",
        resourceType: "federation_relay",
        resourceId: String(relayId),
        ipAddress: getClientIp(req),
        details: { inboxUrl: relay.inbox_url },
      });

      send(200, { success: true });
    },
  );

  /**
   * POST /api/v1/admin/federation/prune
   * Prunes unengaged remote posts, expired remote media cache items, and orphaned remote accounts
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/federation/prune",
      summary: "Prune cached remote federation content, media, and accounts",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          remoteContentDays: { type: "number" },
          mediaCacheDays: { type: "number" },
          remoteAccountDays: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Federation prune summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              deletedPosts: { type: "number", required: true },
              deletedFiles: { type: "number", required: true },
              freedBytes: { type: "number", required: true },
              deletedAccounts: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const settings = database.getInstanceSettings();
        const contentDays =
          body?.remoteContentDays !== undefined ? Number(body.remoteContentDays) : settings.remoteContentRetentionDays;
        const mediaDays =
          body?.mediaCacheDays !== undefined ? Number(body.mediaCacheDays) : settings.remoteMediaCacheRetentionDays;
        const accountDays = body?.remoteAccountDays !== undefined ? Number(body.remoteAccountDays) : 90;

        const contentResult = database.pruneRemoteContent(contentDays);
        const mediaResult = database.pruneRemoteMediaCache(mediaDays);
        const accountsResult = database.pruneRemoteAccounts(accountDays);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "federation_remote_pruned",
          resourceType: "federation",
          resourceId: "prune",
          ipAddress: getClientIp(req),
          details: {
            contentDays,
            mediaDays,
            accountDays,
            ...contentResult,
            ...mediaResult,
            ...accountsResult,
          },
        });

        send(200, {
          success: true,
          ...contentResult,
          ...mediaResult,
          ...accountsResult,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/federation/prune error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to prune remote federation cache") });
      }
    },
  );

  return router;
}
