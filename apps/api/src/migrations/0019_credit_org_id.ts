// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Migration 0019: Add `org_id` columns, metadata backfill, and indexes to
 * `credit_transactions` and `credit_escrow_holds`.
 */
export const migration0019CreditOrgId: Migration = {
  id: "0019_credit_org_id",
  name: "0019_credit_org_id",
  up(ctx: MigrationContext) {
    if (ctx.dialect === "sqlite") {
      const txCols = (ctx.query<{ name: string }>("PRAGMA table_info(credit_transactions)") as { name: string }[]).map(
        (c) => c.name,
      );
      if (txCols.length > 0) {
        if (!txCols.includes("org_id")) {
          ctx.execute(
            `ALTER TABLE credit_transactions ADD COLUMN org_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL;`,
          );
          ctx.execute(`
            UPDATE credit_transactions
            SET org_id = CAST(json_extract(metadata, '$.orgId') AS INTEGER)
            WHERE org_id IS NULL
              AND json_valid(metadata)
              AND json_extract(metadata, '$.orgId') IS NOT NULL;
          `);
        }
        ctx.execute(`
          CREATE INDEX IF NOT EXISTS idx_credit_transactions_org_id ON credit_transactions(org_id, id DESC);
          CREATE INDEX IF NOT EXISTS idx_credit_transactions_user_personal ON credit_transactions(user_id, org_id, id DESC);
        `);
      }

      const holdCols = (
        ctx.query<{ name: string }>("PRAGMA table_info(credit_escrow_holds)") as { name: string }[]
      ).map((c) => c.name);
      if (holdCols.length > 0) {
        if (!holdCols.includes("org_id")) {
          ctx.execute(
            `ALTER TABLE credit_escrow_holds ADD COLUMN org_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL;`,
          );
          ctx.execute(`
            UPDATE credit_escrow_holds
            SET org_id = CAST(json_extract(metadata, '$.orgId') AS INTEGER)
            WHERE org_id IS NULL
              AND json_valid(metadata)
              AND json_extract(metadata, '$.orgId') IS NOT NULL;
          `);
        }
        ctx.execute(`
          CREATE INDEX IF NOT EXISTS idx_credit_escrow_holds_org_status ON credit_escrow_holds(org_id, job_id, status);
        `);
        try {
          ctx.execute(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_escrow_holds_active_unique
            ON credit_escrow_holds(job_id, COALESCE(org_id, 0), user_id)
            WHERE status = 'held' AND job_id IS NOT NULL;
          `);
        } catch {
          // Skip unique active-hold index if legacy duplicate held rows exist
        }
      }
    } else {
      ctx.addColumnIfNotExists(
        "credit_transactions",
        "org_id",
        "INTEGER REFERENCES organizations(id) ON DELETE SET NULL",
      );
      ctx.execute(`
        CREATE INDEX IF NOT EXISTS idx_credit_transactions_org_id ON credit_transactions(org_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_credit_transactions_user_personal ON credit_transactions(user_id, org_id, id DESC);
      `);
      ctx.addColumnIfNotExists(
        "credit_escrow_holds",
        "org_id",
        "INTEGER REFERENCES organizations(id) ON DELETE SET NULL",
      );
      ctx.execute(`
        CREATE INDEX IF NOT EXISTS idx_credit_escrow_holds_org_status ON credit_escrow_holds(org_id, job_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_escrow_holds_active_unique
          ON credit_escrow_holds(job_id, COALESCE(org_id, 0), user_id)
          WHERE status = 'held' AND job_id IS NOT NULL;
      `);
    }
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP INDEX IF EXISTS idx_credit_escrow_holds_active_unique;
      DROP INDEX IF EXISTS idx_credit_escrow_holds_org_status;
      DROP INDEX IF EXISTS idx_credit_transactions_user_personal;
      DROP INDEX IF EXISTS idx_credit_transactions_org_id;
    `);
    ctx.dropColumnIfExists("credit_escrow_holds", "org_id");
    ctx.dropColumnIfExists("credit_transactions", "org_id");
  },
};
