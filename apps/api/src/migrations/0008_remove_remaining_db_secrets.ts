// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Removes remaining database-persisted secrets (TOTP secrets, bot API keys,
 * and encrypted SMTP/OAuth client secret settings) across all editions.
 */
export const removeRemainingDbSecretsMigration: Migration = {
  id: "0008_remove_remaining_db_secrets",
  name: "0008_remove_remaining_db_secrets",
  up(ctx: MigrationContext) {
    ctx.execute(`
      DROP TABLE IF EXISTS pending_totp_secrets;
      UPDATE users SET totp_secret = NULL, totp_enabled = 0, backup_codes = '[]', bot_api_key = NULL;
      DELETE FROM instance_settings WHERE key IN (
        'smtpPassEncrypted',
        'sendgridApiKeyEncrypted',
        'resendApiKeyEncrypted',
        'githubClientSecretEncrypted',
        'gitlabClientSecretEncrypted'
      );
    `);
  },
  down(_ctx: MigrationContext) {
    // Irreversible security policy removal; stored secret material is not recreated.
  },
};
