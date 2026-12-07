// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { Router as createRouter, type Request, type Response, type Router } from "express";
import type { LibraryDatabase } from "../../database.js";
import { requireAuth } from "../../middleware/auth-middleware.js";

const TOTP_REMOVED_MSG =
  "TOTP two-factor authentication has been removed across all editions. Use OAuth/OIDC or public-key authentication.";

export function createTwoFactorRouter(_database: LibraryDatabase): Router {
  const router = createRouter();

  const sendGone = (_req: Request, res: Response): void => {
    res.status(410).json({ error: TOTP_REMOVED_MSG });
  };

  router.post("/2fa/challenge", express.json(), sendGone);
  router.post("/2fa/setup", requireAuth, sendGone);
  router.post("/2fa/verify", requireAuth, express.json(), sendGone);
  router.post("/2fa/disable", requireAuth, express.json(), sendGone);
  router.post("/2fa/backup-codes/regenerate", requireAuth, express.json(), sendGone);

  return router;
}
