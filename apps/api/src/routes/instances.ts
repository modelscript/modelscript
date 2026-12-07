// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Router } from "express";
import { Router as createRouter } from "express";
import type { Pool } from "pg";
import type { LibraryDatabase } from "../database.js";
import { requireAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const INSTANCE_RECORD_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    serial_number: { type: "string", required: true },
    package_id: { type: "number", required: true },
    package_name: { type: "string", required: true },
    version: { type: "string", required: true },
    commit_sha: { type: "string", required: true, nullable: true },
    variant: { type: "string", required: true, nullable: true },
    birth_data: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
  },
} as const;

const INSTANCE_LIST_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    serial_number: { type: "string", required: true },
    package_id: { type: "number" },
    package_name: { type: "string" },
    version: { type: "string", required: true },
    commit_sha: { type: "string", required: true, nullable: true },
    variant: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
  },
} as const;

const INSTANCE_PARSED_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    serial_number: { type: "string", required: true },
    package_id: { type: "number", required: true },
    package_name: { type: "string", required: true },
    version: { type: "string", required: true },
    commit_sha: { type: "string", required: true, nullable: true },
    variant: { type: "string", required: true, nullable: true },
    birth_data: { type: "object", properties: {}, additionalProperties: true, required: true, nullable: true },
    created_at: { type: "string", required: true },
  },
} as const;

export function instancesRouter(database: LibraryDatabase, pool: Pool | null): Router {
  const router = createRouter();

  /**
   * POST /api/v1/instances
   * Register a new physical hardware instance (birth certificate).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/instances",
      path: "/",
      summary: "Register a physical hardware instance",
      description: "Register a new physical hardware instance (birth certificate).",
      tags: ["instances"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          serialNumber: { type: "string", required: true },
          packageName: { type: "string", required: true },
          version: { type: "string", required: true },
          commitSha: { type: "string", nullable: true },
          variant: { type: "string", nullable: true },
          birthData: { type: "object", properties: {}, additionalProperties: true, nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Hardware instance registered",
          schema: {
            type: "object",
            properties: {
              id: { type: "number", required: true },
              instance: INSTANCE_RECORD_SCHEMA,
            },
          } as const,
        },
      },
    },
    ({ res, body, send }) => {
      const { serialNumber, packageName, version, commitSha, variant, birthData } = body ?? {};

      if (!serialNumber || typeof serialNumber !== "string") {
        res.status(400).json({ error: "serialNumber is required" });
        return;
      }

      if (!packageName || typeof packageName !== "string") {
        res.status(400).json({ error: "packageName is required" });
        return;
      }

      if (!version || typeof version !== "string") {
        res.status(400).json({ error: "version is required" });
        return;
      }

      const pkg = database.getPackage(packageName);
      if (!pkg) {
        res.status(404).json({ error: `Package '${packageName}' not found` });
        return;
      }

      try {
        const rawBirthData: unknown = birthData;
        const birthDataStr =
          rawBirthData && typeof rawBirthData === "object"
            ? JSON.stringify(rawBirthData)
            : typeof rawBirthData === "string"
              ? rawBirthData
              : null;

        const instanceId = database.createInstance({
          serialNumber,
          packageId: pkg.id,
          version,
          commitSha: commitSha ?? null,
          variant: variant ?? null,
          birthData: birthDataStr,
        });

        const instance = database.getInstanceBySerialNumber(serialNumber);

        send(201, {
          id: instanceId,
          instance,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE constraint failed")) {
          res.status(409).json({ error: `Instance with serialNumber '${serialNumber}' already exists` });
          return;
        }
        logger.error("[InstancesRouter] POST / error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to register instance") });
      }
    },
  );

  /**
   * GET /api/v1/instances
   * List registered instances.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/instances",
      path: "/",
      summary: "List registered hardware instances",
      tags: ["instances"],
      query: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Maximum number of instances to return (up to 100)." },
          package: { type: "string", description: "Filter instances by package name." },
        },
      } as const,
      responses: {
        200: {
          description: "List of registered hardware instances",
          schema: {
            type: "object",
            properties: {
              instances: { type: "array", required: true, items: INSTANCE_LIST_ITEM_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ query, send }) => {
      const limit = Math.min(query.limit || 50, 100);
      const packageName = query.package;

      if (typeof packageName === "string") {
        const pkg = database.getPackage(packageName);
        if (!pkg) {
          send(200, { instances: [] });
          return;
        }
        const instances = database.listInstancesForPackage(pkg.id, limit);
        send(200, { instances });
        return;
      }

      const instances = database.listInstances(limit);
      send(200, { instances });
    },
  );

  /**
   * GET /api/v1/instances/:serialNumber
   * Get metadata and birth certificate for a specific hardware instance.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/instances",
      path: "/:serialNumber",
      summary: "Get hardware instance metadata",
      description: "Get metadata and birth certificate for a specific hardware instance.",
      tags: ["instances"],
      params: {
        type: "object",
        properties: {
          serialNumber: { type: "string", required: true, description: "Hardware instance serial number." },
        },
      } as const,
      responses: {
        200: {
          description: "Hardware instance metadata and birth certificate",
          schema: INSTANCE_PARSED_SCHEMA,
        },
      },
    },
    ({ params, res, send }) => {
      const serialNumber = params.serialNumber;
      if (!serialNumber || typeof serialNumber !== "string") {
        res.status(400).json({ error: "serialNumber is required" });
        return;
      }

      const instance = database.getInstanceBySerialNumber(serialNumber);
      if (!instance) {
        res.status(404).json({ error: `Instance with serialNumber '${serialNumber}' not found` });
        return;
      }

      send(200, {
        ...instance,
        birth_data: instance.birth_data ? (JSON.parse(instance.birth_data) as Record<string, unknown>) : null,
      });
    },
  );

  /**
   * GET /api/v1/instances/:serialNumber/twin
   * Get the full Digital Twin view: design specifications + birth certificate + live telemetry links.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/instances",
      path: "/:serialNumber/twin",
      summary: "Get full Digital Twin view for a hardware instance",
      description: "Get design specifications, birth certificate, and live telemetry links for a hardware instance.",
      tags: ["instances"],
      params: {
        type: "object",
        properties: {
          serialNumber: { type: "string", required: true, description: "Hardware instance serial number." },
        },
      } as const,
      responses: {
        200: {
          description: "Full Digital Twin view",
          schema: {
            type: "object",
            properties: {
              instance: { ...INSTANCE_PARSED_SCHEMA, required: true },
              design: {
                type: "object",
                required: true,
                properties: {
                  package_name: { type: "string", required: true },
                  version: { type: "string", required: true },
                  commit_sha: { type: "string", required: true, nullable: true },
                  variant: { type: "string", required: true, nullable: true },
                  manifest: {
                    type: "object",
                    properties: {},
                    additionalProperties: true,
                    required: true,
                    nullable: true,
                  },
                },
              },
              telemetry: {
                type: "object",
                required: true,
                properties: {
                  sessionCount: { type: "number", required: true },
                  recentSessions: {
                    type: "array",
                    required: true,
                    items: { type: "object", properties: {}, additionalProperties: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ params, res, send }) => {
      const serialNumber = params.serialNumber;
      if (!serialNumber || typeof serialNumber !== "string") {
        res.status(400).json({ error: "serialNumber is required" });
        return;
      }

      const instance = database.getInstanceBySerialNumber(serialNumber);
      if (!instance) {
        res.status(404).json({ error: `Instance with serialNumber '${serialNumber}' not found` });
        return;
      }

      // Retrieve package version details
      const versionRecord = database.getPackageVersion(instance.package_id, instance.version);

      // Retrieve any telemetry sessions from historian
      let telemetrySessions: Array<Record<string, unknown>> = [];
      if (pool) {
        try {
          const queryResult = await pool.query(
            `SELECT id, start_time, stop_time, state FROM sessions WHERE metadata->>'serialNumber' = $1 ORDER BY start_time DESC LIMIT 10`,
            [serialNumber],
          );
          telemetrySessions = queryResult.rows as Array<Record<string, unknown>>;
        } catch {
          // Fall back to empty if historian query fails
        }
      }

      send(200, {
        instance: {
          ...instance,
          birth_data: instance.birth_data ? (JSON.parse(instance.birth_data) as Record<string, unknown>) : null,
        },
        design: {
          package_name: instance.package_name,
          version: instance.version,
          commit_sha: instance.commit_sha,
          variant: instance.variant,
          manifest: versionRecord ? (JSON.parse(versionRecord.manifest) as Record<string, unknown>) : null,
        },
        telemetry: {
          sessionCount: telemetrySessions.length,
          recentSessions: telemetrySessions,
        },
      });
    },
  );

  return router;
}
