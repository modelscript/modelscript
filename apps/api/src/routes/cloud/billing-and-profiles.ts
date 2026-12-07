// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { resolveComputeActor } from "../../services/compute-job-lifecycle.js";
import { listComputeProfiles } from "../../services/hpc/compute-profiles.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";

const COMPUTE_PROFILE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    name: { type: "string", required: true },
    description: { type: "string", required: true },
    partition: { type: "string", required: true },
    cpus: { type: "number", required: true },
    memoryMb: { type: "number", required: true },
    gpus: { type: "number" },
    gpuType: { type: "string", enum: ["a100", "v100", "t4", "h100"] as const },
    tasksPerNode: { type: "number" },
    nodes: { type: "number" },
    costCreditsPerHour: { type: "number", required: true },
    maxWallClockMinutes: { type: "number" },
  },
} as const;

/**
 * Cloud compute profile listing and user credit balance/quota routes.
 */
export function createBillingAndProfilesRouter(database?: LibraryDatabase): Router {
  const router = express.Router();

  // ── 1. GET /api/v1/hpc/profiles (and /cloud/profiles) ──
  // List all available compute profiles with hardware specs & credit rates
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/hpc/profiles", "/cloud/profiles"],
      summary: "List available cloud compute profiles",
      tags: ["cloud", "hpc"],
      responses: {
        200: {
          description: "Available compute profiles",
          schema: {
            type: "object",
            properties: {
              profiles: { type: "array", required: true, items: COMPUTE_PROFILE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      send(200, {
        profiles: listComputeProfiles(),
      });
    },
  );

  // ── 2. GET /api/v1/hpc/balance (and /cloud/balance) ──
  // Fetch current user wallet balance and quota status
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/hpc/balance", "/cloud/balance"],
      summary: "Get current user cloud credit balance and quota summary",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      responses: {
        200: {
          description: "User compute credit balance and usage summary",
          schema: {
            type: "object",
            properties: {
              userId: { type: "number" },
              creditBalance: { type: "number", required: true },
              tier: { type: "string" },
              totalSpent: { type: "number" },
              totalJobs: { type: "number" },
              totalCpuSeconds: { type: "number" },
              totalGpuSeconds: { type: "number" },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        if (!database) {
          send(200, { creditBalance: 1000, tier: "unlimited" });
          return;
        }
        const { userId } = resolveComputeActor(req, database);
        if (!userId) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }
        const creditBalance = database.getUserBalance(userId);
        const summary = database.getUserBillingSummary(userId);
        send(200, {
          userId,
          creditBalance,
          totalSpent: summary.totalSpent,
          totalJobs: summary.totalJobs,
          totalCpuSeconds: summary.totalCpuSeconds,
          totalGpuSeconds: summary.totalGpuSeconds,
        });
      } catch (err: unknown) {
        logger.error("[CloudRouter] GET /cloud/quota error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to load compute quota") });
      }
    },
  );

  return router;
}
