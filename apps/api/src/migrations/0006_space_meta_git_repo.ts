// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Adds `meta_git_repo_path` to `spaces` for isolating Space-managed Living Docs,
 * RLVR tasks/hidden harnesses, AI recipes, and PLM snapshots into a dedicated
 * sidecar bare Git repository (`<slug>.space.git`) separate from the primary code repo.
 */
export const spaceMetaGitRepoMigration: Migration = {
  id: "0006_space_meta_git_repo",
  name: "0006_space_meta_git_repo",
  up(ctx: MigrationContext) {
    ctx.addColumnIfNotExists("spaces", "meta_git_repo_path", "TEXT");
  },
  down(_ctx: MigrationContext) {
    // Additive column migration; SQLite down migration intentionally no-op.
  },
};
