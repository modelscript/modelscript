// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Creates the `manufacturing_capabilities` table indexing UMP, material, tool,
 * and process-plan metadata from `modelscript.yaml` for capability queries and RDF projection.
 */
export const manufacturingCapabilitiesMigration: Migration = {
  id: "0003_manufacturing_capabilities",
  name: "0003_manufacturing_capabilities",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS manufacturing_capabilities (
        package_name       TEXT NOT NULL,
        version            TEXT NOT NULL,
        kind               TEXT NOT NULL,
        taxonomy_json      TEXT,
        provides_json      TEXT,
        requires_json      TEXT,
        envelope_json      TEXT,
        fidelities_json    TEXT,
        targets_json       TEXT,
        qualification_json TEXT,
        tolerance_min_mm   REAL,
        roughness_min_um   REAL,
        max_power_kw       REAL,
        max_temp_k         REAL,
        max_spindle_rpm    REAL,
        certified          INTEGER NOT NULL DEFAULT 0,
        updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (package_name, version)
      );
      CREATE INDEX IF NOT EXISTS idx_mfg_cap_kind ON manufacturing_capabilities (kind);
      CREATE INDEX IF NOT EXISTS idx_mfg_cap_certified ON manufacturing_capabilities (certified);
      CREATE INDEX IF NOT EXISTS idx_mfg_cap_tol ON manufacturing_capabilities (tolerance_min_mm);
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP INDEX IF EXISTS idx_mfg_cap_tol;
      DROP INDEX IF EXISTS idx_mfg_cap_certified;
      DROP INDEX IF EXISTS idx_mfg_cap_kind;
      DROP TABLE IF EXISTS manufacturing_capabilities;
    `);
  },
};
