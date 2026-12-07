// SPDX-License-Identifier: AGPL-3.0-or-later

import { baselineMigration } from "./0001_baseline.js";
import { unpublishedVersionTombstonesMigration } from "./0002_unpublished_version_tombstones.js";
import { manufacturingCapabilitiesMigration } from "./0003_manufacturing_capabilities.js";
import { encyclopediaQaClusteringMigration } from "./0004_encyclopedia_qa_clustering.js";
import { spacesProductionAndAiMigration } from "./0005_spaces_production_and_ai.js";
import { spaceMetaGitRepoMigration } from "./0006_space_meta_git_repo.js";
import { removeStoredSecretsMigration } from "./0007_remove_stored_secrets.js";
import { removeRemainingDbSecretsMigration } from "./0008_remove_remaining_db_secrets.js";
import { openCommonsNoPrivateContentMigration } from "./0009_open_commons_no_private_content.js";
import { openCommonsAnalyticsMigration } from "./0010_open_commons_analytics.js";
import type { Migration } from "./types.js";

export * from "./runner.js";
export * from "./types.js";

export const allMigrations: Migration[] = [
  baselineMigration,
  unpublishedVersionTombstonesMigration,
  manufacturingCapabilitiesMigration,
  encyclopediaQaClusteringMigration,
  spacesProductionAndAiMigration,
  spaceMetaGitRepoMigration,
  removeStoredSecretsMigration,
  removeRemainingDbSecretsMigration,
  openCommonsNoPrivateContentMigration,
  openCommonsAnalyticsMigration,
];
