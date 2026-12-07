// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getLanguageFlagKey,
  isDevFeatureFlagOverrideMode,
  isLanguageEnabledInFlags as isEditorLanguageEnabledInFlags,
  isEnableAllFlagsEnvActive,
  POLYGLOT_LANGUAGE_IDS,
  PRE_ALPHA_LANGUAGE_IDS,
  readBrowserFlagOverride,
} from "@modelscript/editor/host";
import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api } from "./api/client";
import { useAuth } from "./AuthContext";
import { isModelScriptOrgHost } from "./util/host-mode";

export { getLanguageFlagKey, POLYGLOT_LANGUAGE_IDS };

export type FeatureFlags = Record<string, boolean>;

export interface FeatureFlagContextType {
  flags: FeatureFlags;
  overrides: Record<string, boolean>;
  isLoading: boolean;
  refreshFlags: () => Promise<void>;
  isEnabled: (key: string) => boolean;
  setFlagOverride: (key: string, enabled: boolean | null) => void;
  resetAllOverrides: () => void;
}

export const FeatureFlagContext = createContext<FeatureFlagContextType | null>(null);

export const DEFAULT_LANGUAGE_FLAGS: FeatureFlags = Object.fromEntries(
  POLYGLOT_LANGUAGE_IDS.map((id) => {
    const enabledByDefault = id !== "modelscript" && !PRE_ALPHA_LANGUAGE_IDS.has(id);
    return [getLanguageFlagKey(id), enabledByDefault] as const;
  }),
);

export const DEFAULT_FRONTEND_FLAGS: FeatureFlags = {
  modelica_simulation: false,
  modelscript_editor: true,
  package_browser: true,
  user_signup: false,
  git_repositories: false,
  references: false,
  community_social: false,
  cad_step_viewer: false,
  cae_cloud_solver: false,
  billing_stripe_live: false,
  organizations: false,
  invites: false,
  digital_twins: false,
  cosim_mqtt: false,
  timescaledb_historian: false,
  activitypub_federation: false,
  sysml2_omg_api: false,
  digital_thread_explorer: false,
  heavy_vscode_ide: true,
  experimental_viewers: false,
  package_artifacts_tab: true,
  package_version_compare: true,
  package_advanced_exports: false,
  package_quality_scorecard: false,
  bot_accounts: false,
  sparql_rdf_endpoints: false,
  mcp_gateway_sse: false,
  composer_ai_polish: false,
  modelscript_ai: false,
  ml_arena: false,
  vr_rotunda: false,
  editor_labs: false,
  inspector_calibration: false,
  inspector_rtm_contracts: false,
  inspector_opt_uq: false,
  inspector_repl: false,
  inspector_modelica_diagram: false,
  cad_variable_bindings: false,
  cad_direct_editing: false,
  live_sim: false,
  feeds_page: false,
  explore_page: false,
  encyclopedia: false,
  qa_portal: false,
  right_panel_join: false,
  right_panel_topics: false,
  right_panel_who_to_follow: false,
  spaces_hub: false,
  space_chat: false,
  topic_dismissal: false,
  public_open_data: false,
  analytics_api: false,
  ...DEFAULT_LANGUAGE_FLAGS,
};

const FLAGS_CACHE_KEY = "modelscript:cached-feature-flags-v5";

function getEffectiveDefaultFlags(): FeatureFlags {
  if (!isEnableAllFlagsEnvActive()) return DEFAULT_FRONTEND_FLAGS;
  return Object.fromEntries(Object.keys(DEFAULT_FRONTEND_FLAGS).map((k) => [k, true]));
}

function readCachedFlags(): FeatureFlags {
  const defaults = getEffectiveDefaultFlags();
  if (typeof window === "undefined" || !window.localStorage) return defaults;
  if (isEnableAllFlagsEnvActive()) return defaults;
  try {
    localStorage.removeItem("modelscript:cached-feature-flags");
    localStorage.removeItem("modelscript:cached-feature-flags-v2");
    localStorage.removeItem("modelscript:cached-feature-flags-v3");
    localStorage.removeItem("modelscript:cached-feature-flags-v4");
    const raw = localStorage.getItem(FLAGS_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return { ...defaults, ...parsed };
      }
    }
  } catch {
    // Ignore storage parse error
  }
  return defaults;
}

function readStorageOverrides(): Record<string, boolean> {
  const overrides: Record<string, boolean> = {};
  if (!isDevFeatureFlagOverrideMode()) return overrides;
  if (typeof window === "undefined" || !window.localStorage) return overrides;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith("ff_")) {
        const flagName = key.slice(3);
        const val = localStorage.getItem(key);
        if (val !== null) {
          overrides[flagName] = val === "1" || val.toLowerCase() === "true";
        }
      }
    }
  } catch {
    // Ignore storage quota or access errors
  }
  return overrides;
}

let inFlightFlagsPromise: Promise<FeatureFlags> | null = null;

export function FeatureFlagProvider({ children }: { children: React.ReactNode }) {
  const { token } = useAuth();
  const [flags, setFlags] = useState<FeatureFlags>(readCachedFlags);
  const [overrides, setOverrides] = useState<Record<string, boolean>>(readStorageOverrides);
  const [isLoading, setIsLoading] = useState(false);

  const refreshFlags = useCallback(async () => {
    if (isModelScriptOrgHost()) {
      setIsLoading(false);
      return;
    }
    try {
      if (!inFlightFlagsPromise) {
        inFlightFlagsPromise = api
          .get<FeatureFlags>("/flags")
          .then((r) => r.data)
          .finally(() => {
            inFlightFlagsPromise = null;
          });
      }
      const data = await inFlightFlagsPromise;
      if (data && typeof data === "object") {
        setFlags((prev) => ({ ...prev, ...data }));
        try {
          if (typeof localStorage !== "undefined") {
            localStorage.setItem(FLAGS_CACHE_KEY, JSON.stringify(data));
          }
        } catch {
          // Ignore storage quota error
        }
      }
    } catch {
      // In case of network error, fallback to defaults
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshFlags();
  }, [token, refreshFlags]);

  const setFlagOverride = useCallback((key: string, enabled: boolean | null) => {
    if (!isDevFeatureFlagOverrideMode()) return;
    if (typeof window !== "undefined") {
      try {
        if (enabled === null) {
          localStorage.removeItem(`ff_${key}`);
        } else {
          localStorage.setItem(`ff_${key}`, enabled ? "1" : "0");
        }
      } catch {
        // Ignore localStorage error
      }
    }
    setOverrides((prev) => {
      if (enabled === null) {
        const { [key]: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: enabled };
    });
  }, []);

  const resetAllOverrides = useCallback(() => {
    if (typeof window !== "undefined") {
      try {
        const keysToRemove: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith("ff_")) {
            keysToRemove.push(k);
          }
        }
        for (const k of keysToRemove) {
          localStorage.removeItem(k);
        }
      } catch {
        // Ignore localStorage error
      }
    }
    setOverrides({});
  }, []);

  const isEnabled = useCallback(
    (key: string): boolean => {
      if (isDevFeatureFlagOverrideMode()) {
        // 1. Check URL search param override (e.g., ?ff_cae_cloud_solver=1 or ?ff_cae_cloud_solver=true)
        if (typeof window !== "undefined") {
          const params = new URLSearchParams(window.location.search);
          const urlOverride = params.get(`ff_${key}`);
          if (urlOverride !== null) {
            return urlOverride === "1" || urlOverride.toLowerCase() === "true";
          }
        }

        // 2. Check local storage / in-memory developer override (e.g., ff_cae_cloud_solver)
        if (overrides[key] !== undefined) {
          return overrides[key];
        }
        const browserOverride = readBrowserFlagOverride(key);
        if (browserOverride !== undefined) {
          return browserOverride;
        }
      }

      // 3. Fall back to evaluated flags or default
      if (flags[key] !== undefined) {
        return flags[key];
      }
      if (isEnableAllFlagsEnvActive() && flags[key] === undefined) {
        return true;
      }
      return DEFAULT_FRONTEND_FLAGS[key] ?? false;
    },
    [flags, overrides],
  );

  useEffect(() => {
    if (typeof window !== "undefined") {
      const enabled = overrides.analytics_api ?? flags.analytics_api ?? isEnableAllFlagsEnvActive();
      (window as { __MS_ANALYTICS_ENABLED__?: boolean }).__MS_ANALYTICS_ENABLED__ = Boolean(enabled);
    }
  }, [flags, overrides]);

  return (
    <FeatureFlagContext.Provider
      value={{
        flags,
        overrides,
        isLoading,
        refreshFlags,
        isEnabled,
        setFlagOverride,
        resetAllOverrides,
      }}
    >
      {children}
    </FeatureFlagContext.Provider>
  );
}

export function useFeatureFlag(key: string | readonly string[]): boolean {
  const ctx = useContext(FeatureFlagContext);
  if (Array.isArray(key)) {
    if (!ctx) {
      return key.some((k) => DEFAULT_FRONTEND_FLAGS[k] ?? false);
    }
    return key.some((k) => ctx.isEnabled(k));
  }
  if (!ctx) {
    return DEFAULT_FRONTEND_FLAGS[key as string] ?? false;
  }
  return ctx.isEnabled(key as string);
}

export function useFeatureFlags(): FeatureFlagContextType {
  const ctx = useContext(FeatureFlagContext);
  if (!ctx) {
    return {
      flags: DEFAULT_FRONTEND_FLAGS,
      overrides: {},
      isLoading: false,
      refreshFlags: async () => {},
      isEnabled: (key: string) => DEFAULT_FRONTEND_FLAGS[key] ?? false,
      setFlagOverride: () => {},
      resetAllOverrides: () => {},
    };
  }
  return ctx;
}

export function isLanguageEnabledInFlags(langId: string, isEnabledFn?: (key: string) => boolean): boolean {
  const normalizedId = langId.trim().toLowerCase();
  const effectiveChecker =
    isEnabledFn ??
    ((k: string) =>
      DEFAULT_FRONTEND_FLAGS[k] ??
      (k !== "lang_modelscript" && k !== "editor_labs" && !PRE_ALPHA_LANGUAGE_IDS.has(normalizedId)));
  if (PRE_ALPHA_LANGUAGE_IDS.has(normalizedId)) {
    return (
      effectiveChecker(getLanguageFlagKey(normalizedId)) ||
      effectiveChecker("editor_labs") ||
      isEnableAllFlagsEnvActive()
    );
  }
  return isEditorLanguageEnabledInFlags(normalizedId, effectiveChecker);
}

export function useLanguageEnabled(langId: string): boolean {
  const { isEnabled } = useFeatureFlags();
  return isLanguageEnabledInFlags(langId, isEnabled);
}

export function FeatureGate({
  flag,
  fallback = null,
  children,
}: {
  flag: string;
  fallback?: React.ReactNode | undefined;
  children: React.ReactNode;
}) {
  const enabled = useFeatureFlag(flag);
  return enabled ? <>{children}</> : <>{fallback}</>;
}
