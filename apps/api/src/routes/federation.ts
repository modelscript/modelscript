// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import { Router } from "express";
import type { LibraryDatabase } from "../database.js";
import type { FederationWorker } from "../services/federation-worker.js";
import { createDiscoveryAndActorsRouter } from "./federation/discovery-and-actors.js";
import { isNodeFederationDisabled } from "./federation/federation-helpers.js";
import { createInboxRouter } from "./federation/inbox.js";
import { createProxyResolveAndPackagesRouter } from "./federation/proxy-resolve-and-packages.js";

export {
  buildAddressingForVisibility,
  inferVisibilityFromAddressing,
  isNodeFederationDisabled,
  MODELSCRIPT_CONTROL_PLANE_NS,
  parseInboundMlControlPlaneActivity,
  resolveActorHandle,
  serializeArtifactAttachment,
  serializeMlReleaseActivity,
  serializeVerificationAttestationActivity,
  type ArtifactAttachmentInput,
  type ParseInboundMlControlPlaneResult,
} from "./federation/federation-helpers.js";

export function federationRouter(db: LibraryDatabase, _worker?: FederationWorker): Router {
  const router = Router();
  const publicUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";

  // Check FEDERATION_MODE (env override or dynamic instance_settings)
  router.use((req: Request, res: Response, next) => {
    if (isNodeFederationDisabled(db)) {
      if (req.path.includes("/inbox")) {
        res.status(403).json({ error: "Federation is disabled on this node." });
        return;
      }
    }
    next();
  });

  router.use(createDiscoveryAndActorsRouter(db, publicUrl));
  router.use(createProxyResolveAndPackagesRouter(db));
  router.use(createInboxRouter(db, publicUrl));

  return router;
}
