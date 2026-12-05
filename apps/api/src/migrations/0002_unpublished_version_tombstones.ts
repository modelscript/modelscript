// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Creates the `unpublished_versions` tombstone ledger so permanently unpublished
 * package versions cannot be re-published under the same (package_name, version).
 */
export const unpublishedVersionTombstonesMigration: Migration = {
  id: "0002_unpublished_version_tombstones",
  name: "0002_unpublished_version_tombstones",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS unpublished_versions (
        package_name   TEXT NOT NULL,
        version        TEXT NOT NULL,
        unpublished_at TEXT NOT NULL DEFAULT (datetime('now')),
        unpublished_by INTEGER,
        PRIMARY KEY (package_name, version)
      );
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`DROP TABLE IF EXISTS unpublished_versions;`);
  },
};
