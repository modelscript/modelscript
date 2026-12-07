// SPDX-License-Identifier: AGPL-3.0-or-later

import type express from "express";
import type { Request } from "express";

import type { LibraryDatabase } from "../database.js";
import { optionalAuth } from "../middleware/auth-middleware.js";

/**
 * Registers multi-tiered maintenance mode enforcement (`read_only` & `lockdown`),
 * exempting core auth, admin control plane, health probes, legal, and public banner discovery.
 */
export function registerMaintenanceMiddleware(app: express.Express, database: LibraryDatabase): void {
  // Multi-Tiered Maintenance Mode Enforcement Middleware ('read_only' & 'lockdown')
  app.use((req, res, next) => {
    if (req.method === "OPTIONS" || req.method === "HEAD") {
      next();
      return;
    }
    // Always exempt core auth, admin control plane, health probes, legal, and public banner discovery
    if (
      req.path === "/health" ||
      req.path === "/health/ready" ||
      req.path === "/legal" ||
      req.path.startsWith("/.well-known/") ||
      req.path.startsWith("/nodeinfo/") ||
      req.path.startsWith("/api/v1/auth") ||
      req.path.startsWith("/api/v1/admin") ||
      req.path.startsWith("/api/v1/setup") ||
      req.path.startsWith("/api/v1/instance") ||
      req.path.startsWith("/api/v1/flags") ||
      req.path.startsWith("/api/v1/compliance") ||
      req.path.startsWith("/api/v1/dev/reset")
    ) {
      next();
      return;
    }

    let isMaintenance = false;
    let maintenanceLevel: "off" | "scheduled" | "read_only" | "lockdown" = "off";
    let maintenanceEta = "";
    let announcementBanner = "";
    try {
      const settings = database.getInstanceSettings();
      isMaintenance = settings.maintenanceMode;
      maintenanceLevel = settings.maintenanceLevel;
      maintenanceEta = settings.maintenanceEta;
      announcementBanner = settings.announcementBanner;
    } catch {
      isMaintenance = false;
    }

    if (req.path.startsWith("/api/v1/analytics/pageview") || req.path.startsWith("/api/v1/analytics/client-error")) {
      if (!isMaintenance || maintenanceLevel === "scheduled") {
        next();
        return;
      }
      res.status(202).json({ success: true, counted: false, ignored: "maintenance" });
      return;
    }

    if (!isMaintenance) {
      next();
      return;
    }

    const isReadRequest = req.method === "GET";
    const isApiOrGitOrNpm =
      req.path.startsWith("/api/") ||
      req.path.startsWith("/git/") ||
      req.path.startsWith("/-/") ||
      req.path.includes("/-/");

    // In 'read_only' mode, all GET requests pass through; in 'lockdown' mode, API GET requests are also blocked for non-admins
    if (isReadRequest && (maintenanceLevel !== "lockdown" || !isApiOrGitOrNpm)) {
      next();
      return;
    }

    optionalAuth(req as Request, res, () => {
      const authUser = (req as Request).user;
      if (authUser?.accountType === "admin" || authUser?.role === "admin") {
        res.setHeader("X-ModelScript-Admin-Bypass", "true");
        next();
        return;
      }

      let retryAfterSec = 300;
      if (maintenanceEta) {
        const etaMs = Date.parse(maintenanceEta);
        if (!Number.isNaN(etaMs) && etaMs > Date.now()) {
          retryAfterSec = Math.max(30, Math.min(86400, Math.ceil((etaMs - Date.now()) / 1000)));
        }
      }

      res.setHeader("Retry-After", String(retryAfterSec));
      res.setHeader("X-ModelScript-Maintenance", maintenanceLevel);
      if (maintenanceEta) {
        res.setHeader("X-ModelScript-Maintenance-ETA", maintenanceEta);
      }
      res.status(503).json({
        error:
          maintenanceLevel === "lockdown"
            ? "Instance is currently undergoing full-lockdown maintenance. Please try again shortly."
            : "Instance is currently in read-only maintenance mode. Please try again shortly.",
        maintenanceMode: true,
        maintenanceLevel,
        maintenanceEta: maintenanceEta || null,
        message: announcementBanner || null,
        retryAfterSeconds: retryAfterSec,
      });
    });
  });
}
