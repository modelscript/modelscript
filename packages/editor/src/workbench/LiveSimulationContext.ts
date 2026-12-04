// SPDX-License-Identifier: AGPL-3.0-or-later

import { createContext } from "react";

export interface LiveSimulationContextValue {
  liveSimulate: boolean;
  onToggleLiveSimulate: (enabled: boolean) => void;
}

export const LiveSimulationContext = createContext<LiveSimulationContextValue | null>(null);
