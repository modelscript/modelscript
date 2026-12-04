// SPDX-License-Identifier: AGPL-3.0-or-later

import { createContext } from "react";

export interface PreviousSimulationResultContextValue {
  previousSimulationResult: Record<string, number | string>[] | null;
  comparePrevious?: boolean | undefined;
  onToggleComparePrevious?: ((next: boolean) => void) | undefined;
}

export const PreviousSimulationResultContext = createContext<PreviousSimulationResultContextValue | null>(null);
