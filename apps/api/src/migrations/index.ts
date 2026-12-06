// SPDX-License-Identifier: AGPL-3.0-or-later

import { baselineMigration } from "./0001_baseline.js";
import { unpublishedVersionTombstonesMigration } from "./0002_unpublished_version_tombstones.js";
import { manufacturingCapabilitiesMigration } from "./0003_manufacturing_capabilities.js";
import type { Migration } from "./types.js";

export * from "./runner.js";
export * from "./types.js";

export const allMigrations: Migration[] = [
  baselineMigration,
  unpublishedVersionTombstonesMigration,
  manufacturingCapabilitiesMigration,
];
