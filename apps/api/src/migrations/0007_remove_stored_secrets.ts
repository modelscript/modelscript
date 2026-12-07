// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Removes stored repo/space secret tables across all editions to align
 * ModelScript with an open, auditable engineering and simulation commons
 * where cryptography is used strictly for integrity and authentication.
 */
export const removeStoredSecretsMigration: Migration = {
  id: "0007_remove_stored_secrets",
  name: "0007_remove_stored_secrets",
  up(ctx: MigrationContext) {
    ctx.execute(`
      DROP TABLE IF EXISTS webhook_deliveries;
      DROP TABLE IF EXISTS repo_webhooks;
      DROP TABLE IF EXISTS space_secrets;
    `);
  },
  down(_ctx: MigrationContext) {
    // Irreversible security policy removal; stored secret tables are not recreated.
  },
};
