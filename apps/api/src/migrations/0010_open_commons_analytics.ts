// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Adds strictly-aggregated, zero-PII open-commons analytics tables:
 * - site_traffic_daily: surface-level & cross-surface daily traffic by traffic_class (human, bot, automated)
 * - page_referrers_daily: normalized external referrer hostnames (no paths/queries)
 * - client_errors_daily: coarse client/WASM error counts by error name & route path
 * - commons_activity_daily: domain-specific open-commons activity counters
 */
export const openCommonsAnalyticsMigration: Migration = {
  id: "0010_open_commons_analytics",
  name: "0010_open_commons_analytics",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS site_traffic_daily (
        view_date       TEXT NOT NULL,
        surface         TEXT NOT NULL DEFAULT 'web',
        traffic_class   TEXT NOT NULL DEFAULT 'human',
        views_count     INTEGER NOT NULL DEFAULT 0,
        unique_visitors INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (view_date, surface, traffic_class)
      );
      CREATE INDEX IF NOT EXISTS idx_site_traffic_daily_date ON site_traffic_daily(view_date, surface);

      CREATE TABLE IF NOT EXISTS page_referrers_daily (
        view_date     TEXT NOT NULL,
        surface       TEXT NOT NULL DEFAULT 'web',
        referrer_host TEXT NOT NULL,
        views_count   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (view_date, surface, referrer_host)
      );
      CREATE INDEX IF NOT EXISTS idx_page_referrers_daily_date ON page_referrers_daily(view_date, surface);

      CREATE TABLE IF NOT EXISTS client_errors_daily (
        error_date  TEXT NOT NULL,
        error_name  TEXT NOT NULL,
        path        TEXT NOT NULL,
        occurrences INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (error_date, error_name, path)
      );
      CREATE INDEX IF NOT EXISTS idx_client_errors_daily_date ON client_errors_daily(error_date);

      CREATE TABLE IF NOT EXISTS commons_activity_daily (
        activity_date TEXT NOT NULL,
        metric_key    TEXT NOT NULL,
        dimension     TEXT NOT NULL DEFAULT '',
        count         INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (activity_date, metric_key, dimension)
      );
      CREATE INDEX IF NOT EXISTS idx_commons_activity_daily_date ON commons_activity_daily(activity_date, metric_key);
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP TABLE IF EXISTS commons_activity_daily;
      DROP TABLE IF EXISTS client_errors_daily;
      DROP TABLE IF EXISTS page_referrers_daily;
      DROP TABLE IF EXISTS site_traffic_daily;
    `);
  },
};
