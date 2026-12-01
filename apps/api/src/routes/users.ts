// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../database.js";
import { ArchiveQueue, defaultArchiveQueue } from "../services/archive-queue.js";
import type { FederationWorker } from "../services/federation-worker.js";
import { createMeAccountAndDataRouter } from "./users/me-account-and-data.js";
import { createMeBotsRouter } from "./users/me-bots.js";
import { createOnboardingAndInvitesRouter } from "./users/onboarding-and-invites.js";
import { createPublicProfilesRouter } from "./users/public-profiles.js";
import { createRelationshipsRouter } from "./users/relationships.js";

export {
  getRequestBaseUrl,
  hasMatchingOrcidResearcherUrl,
  hasMatchingRelMeTag,
  isSafeProfileUrl,
  isValidOrcidChecksum,
  resolveUserActorUrl,
} from "./users/user-helpers.js";

/**
 * Coordinates all `/api/v1/users` domain sub-routers:
 * - Suggestions, topic preferences, onboarding, and golden ticket invites
 * - Current user profile, privacy, verification, account migration, social graph, warnings, push subscriptions, GDPR export/erasure, and moderation appeals
 * - Bot account management and token rotation
 * - Follow requests, following, blocking, muting, and reporting relationships
 * - Public user profiles, about metadata, followers/following, repos, and solutions (mounted last so `/:username` never shadows `/me/*`, `/suggestions`, `/onboarding`, or `/invites`)
 */
export function usersRouter(
  database: LibraryDatabase,
  worker?: FederationWorker,
  archiveQueue: ArchiveQueue = defaultArchiveQueue,
): Router {
  const router = createRouter();

  router.use(createOnboardingAndInvitesRouter(database));
  router.use(createMeAccountAndDataRouter(database, worker, archiveQueue));
  router.use(createMeBotsRouter(database));
  router.use(createRelationshipsRouter(database, worker));
  router.use(createPublicProfilesRouter(database));

  return router;
}
