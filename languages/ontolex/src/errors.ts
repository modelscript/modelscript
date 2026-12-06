// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for OntoLex-Lemon / TEI Lex-0 DSL (`@modelscript/ontolex`). */
export const OntolexErrorCode = {
  PARSE_ERROR: {
    code: "ONT1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `OntoLex syntax error near '${snippet}'.`,
  },
  MISSING_CANONICAL_FORM: {
    code: "ONT2001",
    rule: "missing-canonical-form",
    severity: "error" as const,
    message: (entryId: string) => `Lexical entry '${entryId}' is missing a required 'canonical' form.`,
  },
  DUPLICATE_ID: {
    code: "ONT2002",
    rule: "duplicate-id",
    severity: "error" as const,
    message: (kind: string, id: string) => `Duplicate ${kind} identifier '${id}'.`,
  },
  UNDEFINED_LEXICON_REF: {
    code: "ONT2003",
    rule: "undefined-lexicon-ref",
    severity: "error" as const,
    message: (lexiconId: string) => `Undefined lexicon reference '${lexiconId}'.`,
  },
  UNDEFINED_SENSE_REF: {
    code: "ONT2004",
    rule: "undefined-sense-ref",
    severity: "error" as const,
    message: (senseId: string) => `Undefined sense reference '${senseId}'.`,
  },
  INVALID_BCP47_TAG: {
    code: "ONT3001",
    rule: "invalid-bcp47-tag",
    severity: "error" as const,
    message: (tag: string) => `Invalid BCP-47 language tag '${tag}'.`,
  },
} as const;
