// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for EAC-CPF XML (`@modelscript/eac-cpf`). */
export const EacCpfErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "EAC1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `EAC-CPF XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: 1002,
    id: "EAC1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openName: string, closeName: string) =>
      `Mismatched closing tag '</${closeName}>' for opening tag '<${openName}>'.`,
  },
  MISSING_CONTROL: {
    code: 3001,
    id: "EAC3001",
    rule: "missing-control",
    severity: "error" as const,
    message: () => "Missing required <control> element inside <eac-cpf>.",
  },
  MISSING_CPF_DESCRIPTION: {
    code: 3002,
    id: "EAC3002",
    rule: "missing-cpf-description",
    severity: "error" as const,
    message: () => "Missing required <cpfDescription> element inside <eac-cpf>.",
  },
  MISSING_IDENTITY: {
    code: 3003,
    id: "EAC3003",
    rule: "missing-identity",
    severity: "error" as const,
    message: () => "Missing required <identity> element inside <cpfDescription>.",
  },
  INVALID_ENTITY_TYPE: {
    code: 4001,
    id: "EAC4001",
    rule: "invalid-entity-type",
    severity: "error" as const,
    message: (value: string, allowed: readonly string[]) =>
      `Invalid <entityType> value '${value}'; expected one of ${allowed.join(", ")}.`,
  },
  INVERTED_EXIST_DATES: {
    code: 4002,
    id: "EAC4002",
    rule: "inverted-exist-dates",
    severity: "error" as const,
    message: (fromDate: string, toDate: string) =>
      `Inverted <existDates> range: <fromDate> '${fromDate}' is later than <toDate> '${toDate}'.`,
  },
} as const;

export type EacCpfErrorKey = keyof typeof EacCpfErrorCode;
