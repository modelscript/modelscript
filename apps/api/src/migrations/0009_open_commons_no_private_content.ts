// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Normalizes Spaces, Space chat channels, social posts, and default post visibility
 * to open-read ("public" / "unlisted") across all editions and deployment modes,
 * aligning the platform with the public data dump while preserving write/approval RBAC.
 */
export const openCommonsNoPrivateContentMigration: Migration = {
  id: "0009_open_commons_no_private_content",
  name: "0009_open_commons_no_private_content",
  up(ctx: MigrationContext) {
    ctx.execute(`
      UPDATE spaces SET visibility = 'public' WHERE visibility IN ('private', 'internal');
      UPDATE space_channels SET is_private = 0 WHERE is_private != 0;
      UPDATE posts SET visibility = 'public' WHERE visibility IN ('direct', 'followers', 'private');
    `);

    const userCols = ctx.getTableColumns("users") as string[];
    if (Array.isArray(userCols) && userCols.includes("default_post_visibility")) {
      ctx.execute(
        `UPDATE users SET default_post_visibility = 'public' WHERE default_post_visibility IN ('direct', 'followers', 'private');`,
      );
    }
  },
  down(_ctx: MigrationContext) {
    // Irreversible open-commons visibility normalization.
  },
};
