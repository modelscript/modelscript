// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../database.js";
import { createSpaceSysml2Router } from "./spaces-sysml2.js";
import { createCoreAndMembershipRouter } from "./spaces/core-and-membership.js";
import { createDocsAndChatRouter } from "./spaces/docs-and-chat.js";
import { createEcosAndWorkflowsRouter } from "./spaces/ecos-and-workflows.js";
import { createIssuesAndJiraRouter } from "./spaces/issues-and-jira.js";
import { createPhysicalAiAnchorRouter } from "./spaces/physical-ai-anchor.js";
import { createVaultAndFilesRouter } from "./spaces/vault-and-files.js";

/**
 * Coordinates all `/api/v1/spaces` domain sub-routers:
 * - Core Space CRUD, presets, namespace resolution, ownership transfer, follows, and membership
 *   (mounted first so `/presets`, `/my`, and `/resolve-namespace/:slug` match before `/:namespace/:slug`)
 * - Living Docs (Git-backed CMS) and real-time Slack/Discord channels & messages
 * - Engineering issues (ECR) and Jira configuration/synchronization
 * - PLM Engineering Change Orders (ECOs), CI/CD workflows, blast-radius, BOM, merges, and webhooks
 * - Semantic autocomplete, native Git vault tree/files/commits/branches, template init, and PLM packages
 * - Space-scoped OMG SysML v2 API bridge (`/:namespace/:slug/sysml2`)
 */
export function spacesRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  router.use(createCoreAndMembershipRouter(database));
  router.use(createDocsAndChatRouter(database));
  router.use(createIssuesAndJiraRouter(database));
  router.use(createEcosAndWorkflowsRouter(database));
  router.use(createVaultAndFilesRouter(database));
  router.use(createPhysicalAiAnchorRouter(database));

  // Space-Scoped OMG SysML v2 API Bridge
  router.use("/:namespace/:slug/sysml2", createSpaceSysml2Router(database));

  return router;
}
