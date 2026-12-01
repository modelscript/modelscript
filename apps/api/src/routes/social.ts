// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../database.js";
import type { FeatureFlagService } from "../services/feature-flag-service.js";
import type { FederationWorker } from "../services/federation-worker.js";
import { createArtifactViewsRouter } from "./social/artifact-views.js";
import { createFeedsAiAndFiltersRouter } from "./social/feeds-ai-and-filters.js";
import { createPostsCrudRouter } from "./social/posts-crud.js";
import { createTimelinesAndEngagementRouter } from "./social/timelines-and-engagement.js";

export {
  ARTIFACT_DIRECTIVE_RE,
  BOT_USER_AGENT_RE,
  canAttachArtifactView,
  canViewPost,
  clampLimit,
  clampOffset,
  createFeedsGuard,
  enrichInlineArtifactConfig,
  escapeHtml,
  indexPublicPostIntoDiskAnnBestEffort,
  isBlockedBetween,
  isMentionedInContent,
  isPostLanguageAllowed,
  MENTION_EXTRACT_RE,
  parseNotebookPayload,
  parseNotificationBatchIds,
  requireSocialWriteScope,
  requireTokenScope,
  resolveThumbnailsDir,
  type NormalizedNotebookCell,
  type NotebookMeta,
  type RawNotebookCell,
  type RawNotebookInput,
} from "./social/social-helpers.js";

/**
 * Coordinates all `/api/v1/social` domain sub-routers:
 * - Post creation, updates, revision history, deletion, social card HTML, views, analytics, replies, and parents
 * - Home/following/federated/explore/user timelines, reactions, reports, quotes, reposts, polls, bookmarks, notifications, and trending/topics
 * - Artifact views CRUD, HPC job conversion (`/artifact-views/from-hpc-job` registered before `/artifact-views/:id`), and thumbnails
 * - RSS feed subscriptions, AI composer draft/polish endpoints, and personal keyword content filters
 */
export function socialRouter(
  database: LibraryDatabase,
  worker?: FederationWorker,
  featureFlagService?: FeatureFlagService,
): Router {
  const router = createRouter();

  router.use(createPostsCrudRouter(database, worker, featureFlagService));
  router.use(createTimelinesAndEngagementRouter(database, featureFlagService));
  router.use(createArtifactViewsRouter(database, featureFlagService));
  router.use(createFeedsAiAndFiltersRouter(database, featureFlagService));

  return router;
}
