// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared Reusable `@modelscript/dsl` Grammar Families.
 *
 * Provides conflict-free, composable grammar rule suites for the four most
 * common engineering file families (INI/Sectioned Decks, JSON/GeoJSON, XML,
 * and Key-Value Configuration Blocks), eliminating boilerplate and GLR
 * shift/reduce conflicts across polyglot language packages.
 */

import type { RuleBuilder, RuleLike } from "./combinators.js";
import { choice, field, optional, repeat, semanticToken, seq, token } from "./combinators.js";
import { language, type LanguageOptions } from "./language.js";

export type SharedRuleMap<K extends string = string> = Record<K, RuleBuilder<K, string>>;

export type SharedLanguageOverrides<K extends string = string> = Partial<
  Omit<LanguageOptions<K, string, string, Record<string, Record<string, unknown>>>, "name" | "rules">
> & {
  rules?: Record<string, RuleBuilder<K, string>> | undefined;
};

type JsonKey =
  | "Document"
  | "JsonValue"
  | "JsonObject"
  | "JsonPair"
  | "JsonArray"
  | "JsonString"
  | "JsonNumber"
  | "JsonBoolean"
  | "JsonNull";

/**
 * Shared RFC 8259 JSON / GeoJSON grammar rules.
 */
export const jsonRules = {
  Document: ($): RuleLike<string> => $.JsonValue,
  JsonValue: ($): RuleLike<string> =>
    choice($.JsonObject, $.JsonArray, $.JsonString, $.JsonNumber, $.JsonBoolean, $.JsonNull),
  JsonObject: ($): RuleLike<string> => seq("{", optional(seq($.JsonPair, repeat(seq(",", $.JsonPair)))), "}"),
  JsonPair: ($): RuleLike<string> =>
    seq(semanticToken("property", field("key", $.JsonString)), ":", field("value", $.JsonValue)),
  JsonArray: ($): RuleLike<string> => seq("[", optional(seq($.JsonValue, repeat(seq(",", $.JsonValue)))), "]"),
  JsonString: (): RuleLike<string> => semanticToken("string", /"([^"\\]|\\.)*"/),
  JsonNumber: (): RuleLike<string> => semanticToken("number", /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/),
  JsonBoolean: (): RuleLike<string> => semanticToken("keyword", choice("true", "false")),
  JsonNull: (): RuleLike<string> => semanticToken("keyword", "null"),
} satisfies Record<JsonKey, RuleBuilder<JsonKey, string>>;

/**
 * Creates a complete `@modelscript/dsl` LanguageDefinition for JSON/GeoJSON-based formats.
 */
export function createJsonLanguage(name: string, overrides?: SharedLanguageOverrides<keyof typeof jsonRules>) {
  return language({
    name,
    extras: () => [/[ \t\r\n]+/],
    lsp: {
      folding: ["JsonObject", "JsonArray"],
      outline: ["JsonPair"],
    },
    ...overrides,
    rules: {
      ...jsonRules,
      ...overrides?.rules,
    },
  });
}

type XmlKey =
  | "Document"
  | "Element"
  | "TagHead"
  | "EmptyTag"
  | "StartTag"
  | "CloseTag"
  | "Attribute"
  | "XmlName"
  | "AttrValue"
  | "TextChunk"
  | "Text"
  | "CData"
  | "COMMENT"
  | "PROCESSING_INSTRUCTION";

/**
 * Shared conflict-free XML engineering document grammar rules (ReqIF, URDF, SBML, CellML, SSP, SCL, PSCAD, etc.).
 *
 * Uses factored `TagHead` (`<`, `XmlName`, `repeat(Attribute)`) and non-overlapping `Text` atoms so
 * `StartTag`, `EmptyTag`, `Attribute`, and `Text` are 100% LR(1) conflict-free with zero maximal-munch
 * interference from `Text`, promoting every XML attribute name and value to a first-class CST node for
 * surgical `CstUnparser` edits and localized error recovery.
 */
export const xmlRules = {
  Document: ($): RuleLike<string> => repeat($.Element),
  Element: ($): RuleLike<string> =>
    choice(
      field("open", $.EmptyTag),
      seq(
        field("open", $.StartTag),
        repeat(field("children", choice($.Element, $.CData, $.Text))),
        field("endName", $.CloseTag),
      ),
    ),
  TagHead: ($): RuleLike<string> =>
    seq("<", semanticToken("keyword", field("name", $.XmlName)), repeat(field("attr", $.Attribute))),
  EmptyTag: ($): RuleLike<string> => seq($.TagHead, "/>"),
  StartTag: ($): RuleLike<string> => seq($.TagHead, ">"),
  CloseTag: ($): RuleLike<string> => seq("</", semanticToken("keyword", field("name", $.XmlName)), ">"),
  Attribute: ($): RuleLike<string> =>
    seq(semanticToken("parameter", field("name", $.XmlName)), "=", field("value", $.AttrValue)),
  XmlName: (): RuleLike<string> => /[A-Za-z_:][A-Za-z0-9_.:-]*/,
  AttrValue: (): RuleLike<string> => semanticToken("string", /"[^"<]*"|'[^'<]*'/),
  TextChunk: (): RuleLike<string> => /[^<>"'=/\s]+/,
  Text: ($): RuleLike<string> => choice($.TextChunk, $.XmlName, $.AttrValue, "=", ">", "/>", "/", '"', "'"),
  CData: (): RuleLike<string> => semanticToken("string", /<!\[CDATA\[([^\]]|\][^\]]|\]\][^>])*\]\]>/),
  COMMENT: (): RuleLike<string> => semanticToken("comment", /<!--([^-]|-[^-])*-->/),
  PROCESSING_INSTRUCTION: (): RuleLike<string> =>
    semanticToken("macro", /<\?([a-zA-Z_:][a-zA-Z0-9_.:-]*|\s)([^?]|\?[^>])*\?>/),
} satisfies Record<XmlKey, RuleBuilder<XmlKey, string>>;

/**
 * Creates a complete `@modelscript/dsl` LanguageDefinition for XML-based engineering formats.
 */
export function createXmlLanguage(name: string, overrides?: SharedLanguageOverrides<keyof typeof xmlRules>) {
  return language({
    name,
    extras: ($) => [/\s/, $.COMMENT, $.PROCESSING_INSTRUCTION],
    lsp: {
      folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
      outline: ["Element"],
    },
    ...overrides,
    rules: {
      ...xmlRules,
      ...overrides?.rules,
    },
  });
}

type IniKey =
  | "Document"
  | "IniSectionHeader"
  | "IniKeyValue"
  | "IniRecord"
  | "IniScalar"
  | "IniIdentifier"
  | "IniNumber"
  | "IniString"
  | "IniSymbol"
  | "IniComment";

/**
 * Shared INI / Sectioned Engineering Deck grammar rules (EPANET, SWMM, MODFLOW, etc.).
 */
export const iniSectionRules = {
  Document: ($): RuleLike<string> => repeat(choice($.IniSectionHeader, $.IniKeyValue, $.IniRecord, $.IniComment)),
  IniSectionHeader: ($): RuleLike<string> =>
    seq("[", semanticToken("namespace", field("sectionName", $.IniIdentifier), ["declaration"]), "]"),
  IniKeyValue: ($): RuleLike<string> =>
    seq(semanticToken("property", field("key", $.IniIdentifier)), "=", field("value", $.IniScalar)),
  IniRecord: ($): RuleLike<string> => field("head", $.IniScalar),
  IniScalar: ($): RuleLike<string> => choice($.IniNumber, $.IniString, $.IniIdentifier, $.IniSymbol),
  IniIdentifier: (): RuleLike<string> => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_./:-]*/),
  IniNumber: (): RuleLike<string> => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
  IniString: (): RuleLike<string> => semanticToken("string", choice(/"[^"\r\n]*"/, /'[^'\r\n]*'/)),
  IniSymbol: (): RuleLike<string> => token(/[^\s[\]=;#]+/),
  IniComment: (): RuleLike<string> => semanticToken("comment", token(/[;#][^\r\n]*/)),
} satisfies Record<IniKey, RuleBuilder<IniKey, string>>;

/**
 * Creates a complete `@modelscript/dsl` LanguageDefinition for INI/Sectioned-Deck formats.
 */
export function createIniDeckLanguage(name: string, overrides?: SharedLanguageOverrides<keyof typeof iniSectionRules>) {
  return language({
    name,
    extras: ($) => [/[ \t\r\n]+/, $.IniComment],
    lsp: {
      folding: ["IniSectionHeader"],
      outline: ["IniSectionHeader"],
    },
    ...overrides,
    rules: {
      ...iniSectionRules,
      ...overrides?.rules,
    },
  });
}

type KvKey = "Document" | "KvBlock" | "KvEntry" | "KvIdentifier" | "KvNumber" | "KvString" | "KvComment";

/**
 * Shared Key-Value & Brace-Block configuration grammar rules (OpenFOAM dictionaries, CFD/FEA configs).
 */
export const keyValueBlockRules = {
  Document: ($): RuleLike<string> => repeat(choice($.KvBlock, $.KvEntry)),
  KvBlock: ($): RuleLike<string> =>
    seq(
      semanticToken("class", field("name", $.KvIdentifier), ["declaration"]),
      "{",
      repeat(choice($.KvBlock, $.KvEntry)),
      "}",
    ),
  KvEntry: ($): RuleLike<string> =>
    seq(
      semanticToken("property", field("key", $.KvIdentifier)),
      repeat(choice($.KvNumber, $.KvString, $.KvIdentifier)),
      ";",
    ),
  KvIdentifier: (): RuleLike<string> => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.:/-]*/),
  KvNumber: (): RuleLike<string> => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?[0-9]+)?/),
  KvString: (): RuleLike<string> => semanticToken("string", /"([^"\\]|\\.)*"/),
  KvComment: (): RuleLike<string> =>
    semanticToken("comment", token(choice(/\/\/[^\r\n]*/, /\/\*([^*]|\*+[^*/])*\*+\//, /#[^\r\n]*/))),
} satisfies Record<KvKey, RuleBuilder<KvKey, string>>;

/**
 * Creates a complete `@modelscript/dsl` LanguageDefinition for brace-block / dictionary formats.
 */
export function createKeyValueBlockLanguage(
  name: string,
  overrides?: SharedLanguageOverrides<keyof typeof keyValueBlockRules>,
) {
  return language({
    name,
    extras: ($) => [/[ \t\r\n]+/, $.KvComment],
    lsp: {
      folding: ["KvBlock"],
      outline: ["KvBlock"],
    },
    ...overrides,
    rules: {
      ...keyValueBlockRules,
      ...overrides?.rules,
    },
  });
}

type CardDeckKey = "Document" | "DeckToken" | "DeckNumber" | "DeckString" | "DeckIdentifier" | "DeckPunct";

/**
 * Shared free-form engineering card-deck / token-stream grammar rules
 * (PSS/E, PSLF, MATPOWER, MODFLOW, ECLIPSE, ATP, SWMM, PHREEQC, etc.).
 */
export const cardDeckRules = {
  Document: ($): RuleLike<string> => repeat($.DeckToken),
  DeckToken: ($): RuleLike<string> => choice($.DeckNumber, $.DeckString, $.DeckIdentifier, $.DeckPunct),
  DeckNumber: (): RuleLike<string> => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
  DeckString: (): RuleLike<string> => semanticToken("string", /'[^']*'|"[^"]*"/),
  DeckIdentifier: (): RuleLike<string> => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
  DeckPunct: (): RuleLike<string> => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]+/),
} satisfies Record<CardDeckKey, RuleBuilder<CardDeckKey, string>>;

/**
 * Creates a complete `@modelscript/dsl` LanguageDefinition for card-deck / token-record formats.
 */
export function createCardDeckLanguage(name: string, overrides?: SharedLanguageOverrides<keyof typeof cardDeckRules>) {
  return language({
    name,
    extras: () => [/[ \t\r\n]+/],
    ...overrides,
    rules: {
      ...cardDeckRules,
      ...overrides?.rules,
    },
  });
}

/**
 * Shared conflict-free hybrid JSON + Card-Deck grammar rules for languages supporting
 * both JSON payloads and line/token-based engineering text decks.
 */
export function createJsonCardDeckRules(): Record<string, RuleBuilder<string, string>> {
  const { Document: _jsonDoc, ...jsonSub } = jsonRules;
  const { Document: _deckDoc, ...deckSub } = cardDeckRules;
  return {
    Document: ($): RuleLike<string> =>
      optional(choice($["JsonObject"]!, seq($["DeckFirstToken"]!, repeat($["DeckToken"]!)))),
    ...jsonSub,
    ...deckSub,
    DeckFirstToken: ($): RuleLike<string> =>
      choice(
        $["JsonString"]!,
        $["JsonNumber"]!,
        $["JsonBoolean"]!,
        $["JsonNull"]!,
        $["DeckSingleString"]!,
        $["DeckNumber"]!,
        $["DeckIdentifier"]!,
        $["DeckPunct"]!,
        "}",
        "[",
        "]",
        ":",
        ",",
      ),
    DeckToken: ($): RuleLike<string> => choice($["DeckFirstToken"]!, "{"),
    DeckSingleString: (): RuleLike<string> => semanticToken("string", /'[^']*'/),
    DeckNumber: (): RuleLike<string> =>
      semanticToken(
        "number",
        /(?:\+[0-9]*\.?[0-9]+(?:[eEdD][+-]?[0-9]+)?|-?0[0-9]+(?:\.[0-9]+)?(?:[eEdD][+-]?[0-9]+)?|-?\.[0-9]+(?:[eEdD][+-]?[0-9]+)?|-?[0-9]+(?:\.[0-9]+)?[dD][+-]?[0-9]+)/,
      ),
    DeckIdentifier: (): RuleLike<string> => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
    DeckPunct: (): RuleLike<string> => semanticToken("operator", /[;()=+*<>~#%&$^|\\/?-]+/),
  };
}
