// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for PyPSA energy system networks (`@modelscript/pypsa`). */
export const PypsaErrorCode = {
  EMPTY_NETWORK: {
    code: "PYPSA1001",
    rule: "empty-network",
    severity: "warning" as const,
    message: () => "PyPSA network contains no buses.",
  },
  DUPLICATE_BUS_NAME: {
    code: "PYPSA2001",
    rule: "duplicate-bus-name",
    severity: "error" as const,
    message: (busName: string) => `Duplicate bus name '${busName}'.`,
  },
  UNRESOLVED_BUS: {
    code: "PYPSA2002",
    rule: "unresolved-bus",
    severity: "error" as const,
    message: (componentName: string, busName: string) =>
      `Component '${componentName}' references unresolved bus '${busName}'.`,
  },
  NON_POSITIVE_VOLTAGE: {
    code: "PYPSA3001",
    rule: "non-positive-voltage",
    severity: "error" as const,
    message: (busName: string, vNomKv: string) => `Bus '${busName}' has non-positive nominal voltage (${vNomKv} kV).`,
  },
  NEGATIVE_P_NOM: {
    code: "PYPSA3002",
    rule: "negative-p-nom",
    severity: "error" as const,
    message: (genName: string, pNomMw: string) => `Generator '${genName}' has negative p_nom (${pNomMw} MW).`,
  },
  ZERO_IMPEDANCE_LINE: {
    code: "PYPSA3003",
    rule: "zero-impedance-line",
    severity: "warning" as const,
    message: (lineName: string) => `Line '${lineName}' has zero impedance (r=0, x=0).`,
  },
  INVALID_STORAGE_EFFICIENCY: {
    code: "PYPSA3004",
    rule: "invalid-storage-efficiency",
    severity: "error" as const,
    message: (storageName: string) => `StorageUnit '${storageName}' efficiencies must be in (0, 1].`,
  },
};
