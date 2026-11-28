// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LibraryDatabase } from "../database.js";
import { FEATURE_FLAGS, type FeatureFlagDefinition } from "../feature-flags.js";

interface CachedFlag {
  key: string;
  isEnabled: boolean;
  rolloutPercentage: number;
  allowedRoles: string[];
}

const FLAG_ALIAS_GROUPS: Record<string, string[]> = {
  repositories: ["git_repositories"],
  git_repositories: ["repositories"],
  spaces: ["spaces_hub"],
  spaces_hub: ["spaces"],
  billing: ["billing_stripe_live"],
  billing_stripe_live: ["billing"],
  ai_bots: ["bots", "bot_accounts"],
  bots: ["ai_bots", "bot_accounts"],
  bot_accounts: ["ai_bots", "bots"],
  vr_rotunda: ["vr", "webxr_vr"],
  vr: ["vr_rotunda", "webxr_vr"],
  webxr_vr: ["vr_rotunda", "vr"],
  ml_arena: ["ai_studio", "rlhf_arena"],
  ai_studio: ["ml_arena", "rlhf_arena"],
  rlhf_arena: ["ml_arena", "ai_studio"],
  composer_ai_polish: ["ai_polish"],
  ai_polish: ["composer_ai_polish"],
};

export class FeatureFlagService {
  readonly #db: LibraryDatabase;
  #cache: Map<string, CachedFlag> | null = null;
  #lastCacheTime = 0;
  static readonly CACHE_TTL_MS = 30_000; // 30 seconds

  constructor(db: LibraryDatabase) {
    this.#db = db;
  }

  #loadCache(): Map<string, CachedFlag> {
    const now = Date.now();
    if (this.#cache && now - this.#lastCacheTime < FeatureFlagService.CACHE_TTL_MS) {
      return this.#cache;
    }

    const map = new Map<string, CachedFlag>();
    try {
      const rows = this.#db.getFeatureFlags();
      for (const row of rows) {
        map.set(row.flag_key, {
          key: row.flag_key,
          isEnabled: row.is_enabled === 1,
          rolloutPercentage: row.rollout_percentage ?? 100,
          allowedRoles: row.allowed_roles
            ? row.allowed_roles
                .split(",")
                .map((r) => r.trim())
                .filter(Boolean)
            : [],
        });
      }
      this.#cache = map;
      this.#lastCacheTime = now;
      return map;
    } catch (err) {
      console.error("[FeatureFlagService] Failed to load feature flags from DB, using cached/default values:", err);
      return this.#cache ?? map;
    }
  }

  public invalidateCache(): void {
    this.#cache = null;
    this.#lastCacheTime = 0;
  }

  /**
   * Check if a feature flag is enabled for the given user context.
   */
  public isEnabled(
    flagKey: string,
    user?: {
      role?: string | undefined;
      accountType?: string | undefined;
      account_type?: string | undefined;
      id?: number | undefined;
    } | null,
  ): boolean {
    const def: FeatureFlagDefinition | undefined = FEATURE_FLAGS[flagKey];
    const candidateKeys = [flagKey, ...(FLAG_ALIAS_GROUPS[flagKey] ?? [])];

    // 1. Explicit environment variable override takes top priority (checking key & aliases)
    for (const key of candidateKeys) {
      const envVal = process.env[`FEATURE_FLAG_${key.toUpperCase()}`];
      if (envVal !== undefined) {
        const normalized = envVal.toLowerCase().trim();
        if (normalized === "true" || normalized === "1") return true;
        if (normalized === "false" || normalized === "0") return false;
      }
    }

    // 1b. Global dev enable-all override (e.g., FEATURE_FLAGS_ENABLE_ALL=true in `npm run dev`)
    const enableAllEnv = process.env["FEATURE_FLAGS_ENABLE_ALL"]?.toLowerCase().trim();
    if (enableAllEnv === "true" || enableAllEnv === "1") {
      return true;
    }

    // In test environment, bypass flag gating for legacy tests unless strict evaluation is requested
    if (process.env["NODE_ENV"] === "test" && process.env["FEATURE_FLAG_TEST_STRICT"] !== "true") {
      return true;
    }

    const cache = this.#loadCache();
    let dbFlag = cache.get(flagKey);
    if (!dbFlag) {
      for (const alias of FLAG_ALIAS_GROUPS[flagKey] ?? []) {
        const aliasFlag = cache.get(alias);
        if (aliasFlag) {
          dbFlag = aliasFlag;
          break;
        }
      }
    }

    const isEnabledInDb = dbFlag ? dbFlag.isEnabled : (def?.defaultValue ?? false);
    const allowedRoles = dbFlag?.allowedRoles?.length ? dbFlag.allowedRoles : (def?.allowedRoles ?? []);

    const userRole = user?.role || user?.accountType || user?.account_type || (user?.id ? "user" : "guest");
    const isAdmin = userRole === "admin";

    // If flag is globally disabled in DB (or by default), it is disabled for everyone
    if (!isEnabledInDb) {
      return false;
    }

    // Flag is enabled in DB; check role restriction if any
    if (allowedRoles.length > 0) {
      if (!(allowedRoles as readonly string[]).includes(userRole)) {
        // Admin exception: admin can always access role-gated features
        if (!isAdmin) {
          return false;
        }
      }
    }

    // Check percentage rollout for standard users
    if (dbFlag && dbFlag.rolloutPercentage < 100 && !isAdmin) {
      if (!user?.id) {
        return false;
      }
      const hash = Math.abs((user.id * 2654435761) ^ flagKey.split("").reduce((a, c) => a + c.charCodeAt(0), 0)) % 100;
      if (hash >= dbFlag.rolloutPercentage) {
        return false;
      }
    }

    return true;
  }

  /**
   * Evaluates all flags for the current user and returns a key-boolean dictionary.
   */
  public getAllFlagsForUser(
    user?: {
      role?: string | undefined;
      accountType?: string | undefined;
      account_type?: string | undefined;
      id?: number | undefined;
    } | null,
  ): Record<string, boolean> {
    const result: Record<string, boolean> = {};
    for (const key of Object.keys(FEATURE_FLAGS)) {
      result[key] = this.isEnabled(key, user);
    }
    return result;
  }

  /**
   * List all feature flag definitions along with their current DB/env status for Admin UI.
   */
  public listAllForAdmin(): (FeatureFlagDefinition & {
    currentEnabled: boolean;
    rolloutPercentage: number;
    dbAllowedRoles: string[];
  })[] {
    const cache = this.#loadCache();
    return Object.values(FEATURE_FLAGS).map((def) => {
      const dbFlag = cache.get(def.key);
      const currentEnabled = dbFlag ? dbFlag.isEnabled : def.defaultValue;
      const rolloutPercentage = dbFlag?.rolloutPercentage ?? 100;
      const dbAllowedRoles = dbFlag?.allowedRoles ?? def.allowedRoles ?? [];
      return {
        ...def,
        currentEnabled,
        rolloutPercentage,
        dbAllowedRoles,
      };
    });
  }

  /**
   * Update a feature flag state.
   */
  public setFlag(key: string, isEnabled: boolean, allowedRoles?: string, rolloutPercentage = 100): void {
    this.#db.setFeatureFlag(key, isEnabled, allowedRoles, rolloutPercentage);
    this.invalidateCache();
  }
}
