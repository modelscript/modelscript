// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import api from "./api/client";
import { isModelScriptOrgHost } from "./util/host-mode";

export interface InstanceCapabilities {
  userInvites: boolean;
  waitlist: boolean;
  onboardingWizard: boolean;
  academicFastTrack: boolean;
  activityPubFederation: boolean;
  cloudSolvers: boolean;
  offlineSandbox: boolean;
  airgapEnforced: boolean;
  billing: boolean;
  caeCompute: boolean;
  cosimMqtt: boolean;
  timescaleHistorian: boolean;
  botAccounts: boolean;
  [key: string]: boolean;
}

export interface CapabilitiesResponse {
  tier: "local" | "federated" | "enterprise" | "flagship";
  edition: "ce" | "ee" | "fe";
  airgapEnforced: boolean;
  capabilities: InstanceCapabilities;
}

export interface CapabilitiesContextValue {
  tier: "local" | "federated" | "enterprise" | "flagship";
  edition: "ce" | "ee" | "fe";
  airgapEnforced: boolean;
  capabilities: InstanceCapabilities;
  hasCapability: (key: keyof InstanceCapabilities | string) => boolean;
  loading: boolean;
  refreshCapabilities: () => Promise<void>;
}

export const DEFAULT_CAPABILITIES: InstanceCapabilities = {
  userInvites: true,
  waitlist: false,
  onboardingWizard: true,
  academicFastTrack: true,
  activityPubFederation: true,
  cloudSolvers: false,
  offlineSandbox: true,
  airgapEnforced: false,
  billing: false,
  caeCompute: false,
  cosimMqtt: false,
  timescaleHistorian: false,
  botAccounts: true,
};

const CapabilitiesContext = createContext<CapabilitiesContextValue>({
  tier: "federated",
  edition: "ce",
  airgapEnforced: false,
  capabilities: DEFAULT_CAPABILITIES,
  hasCapability: (key: keyof InstanceCapabilities | string) => Boolean(DEFAULT_CAPABILITIES[String(key)]),
  loading: false,
  refreshCapabilities: async () => {},
});

let inFlightCapabilitiesPromise: Promise<CapabilitiesResponse> | null = null;

export interface CapabilitiesProviderProps {
  children: React.ReactNode;
  initialValue?:
    | (Partial<Pick<CapabilitiesResponse, "tier" | "edition" | "airgapEnforced">> & {
        capabilities?: Partial<InstanceCapabilities> | undefined;
      })
    | undefined;
}

export const CapabilitiesProvider: React.FC<CapabilitiesProviderProps> = ({ children, initialValue }) => {
  const [tier, setTier] = useState<CapabilitiesResponse["tier"]>(initialValue?.tier ?? "federated");
  const [edition, setEdition] = useState<"ce" | "ee" | "fe">(initialValue?.edition ?? "ce");
  const [airgapEnforced, setAirgapEnforced] = useState(Boolean(initialValue?.airgapEnforced));
  const [capabilities, setCapabilities] = useState<InstanceCapabilities>(() => {
    const merged: InstanceCapabilities = { ...DEFAULT_CAPABILITIES };
    if (initialValue?.capabilities) {
      for (const [k, v] of Object.entries(initialValue.capabilities)) {
        if (typeof v === "boolean") {
          merged[k] = v;
        }
      }
    }
    return merged;
  });
  const [loading, setLoading] = useState(() => !initialValue && !isModelScriptOrgHost());

  const refreshCapabilities = useCallback(async () => {
    if (isModelScriptOrgHost()) {
      setLoading(false);
      return;
    }
    try {
      if (!inFlightCapabilitiesPromise) {
        inFlightCapabilitiesPromise = api
          .get<CapabilitiesResponse>("/instance/capabilities")
          .then((r) => r.data)
          .finally(() => {
            inFlightCapabilitiesPromise = null;
          });
      }
      const data = await inFlightCapabilitiesPromise;
      if (data) {
        if (data.tier) setTier(data.tier);
        if (data.edition) setEdition(data.edition);
        if (typeof data.airgapEnforced === "boolean") setAirgapEnforced(data.airgapEnforced);
        if (data.capabilities) setCapabilities((prev) => ({ ...prev, ...data.capabilities }));
      }
    } catch {
      // Fallback silently to defaults if endpoint unreachable
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialValue) return;
    refreshCapabilities();
  }, [initialValue, refreshCapabilities]);

  const hasCapability = useCallback(
    (key: keyof InstanceCapabilities | string): boolean => {
      return Boolean(capabilities[key]);
    },
    [capabilities],
  );

  const value = useMemo<CapabilitiesContextValue>(
    () => ({
      tier,
      edition,
      airgapEnforced,
      capabilities,
      hasCapability,
      loading,
      refreshCapabilities,
    }),
    [tier, edition, airgapEnforced, capabilities, hasCapability, loading, refreshCapabilities],
  );

  return <CapabilitiesContext.Provider value={value}>{children}</CapabilitiesContext.Provider>;
};

export const useCapabilities = (): CapabilitiesContextValue => {
  return useContext(CapabilitiesContext);
};
