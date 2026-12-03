// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInEdifLibrarySync } from "./catalog/library-package-adapter.js";
import { EdifErrorCode } from "./errors.js";
import { edifIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for EDIF 2.0.0
 * (Electronic Design Interchange Format, EIA-548 / IEC 61690-1).
 */
export const edifLanguage = language({
  name: "edif",
  fileExtensions: [".edf", ".edif", ".edn"],
  maturity: "beta",
  indexing: edifIndexing,
  lsp: {
    fileExtensions: [".edf", ".edif", ".edn"],
  },
  errorCodes: EdifErrorCode,

  extras: () => [/\s+/, semanticToken("comment", /;[^\r\n]*/)],

  rules: {
    EdifFile: ($) =>
      seq(
        "(",
        semanticToken("keyword", "edif"),
        field("name", semanticToken("namespace", $["NameDef"]!, ["declaration"])),
        repeat(
          choice(
            $["EdifVersion"]!,
            $["EdifLevel"]!,
            $["KeywordMap"]!,
            $["Status"]!,
            $["External"]!,
            $["Library"]!,
            $["Design"]!,
            $["Property"]!,
            $["GenericForm"]!,
          ),
        ),
        ")",
      ),

    EdifVersion: ($) =>
      seq(
        "(",
        semanticToken("keyword", "edifVersion"),
        field("major", $["NumberLiteral"]!),
        field("minor", $["NumberLiteral"]!),
        field("patch", $["NumberLiteral"]!),
        ")",
      ),

    EdifLevel: ($) => seq("(", semanticToken("keyword", "edifLevel"), field("level", $["NumberLiteral"]!), ")"),

    KeywordMap: ($) => seq("(", semanticToken("keyword", "keywordMap"), repeat($["GenericForm"]!), ")"),

    Status: ($) => seq("(", semanticToken("keyword", "status"), repeat($["GenericForm"]!), ")"),

    External: ($) =>
      seq(
        "(",
        semanticToken("keyword", "external"),
        field("name", semanticToken("namespace", $["NameDef"]!, ["declaration"])),
        repeat(choice($["EdifLevel"]!, $["Technology"]!, $["Cell"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Library: ($) =>
      seq(
        "(",
        semanticToken("keyword", "library"),
        field("name", semanticToken("namespace", $["NameDef"]!, ["declaration"])),
        repeat(choice($["EdifLevel"]!, $["Technology"]!, $["Cell"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Technology: ($) => seq("(", semanticToken("keyword", "technology"), repeat($["GenericForm"]!), ")"),

    Cell: ($) =>
      seq(
        "(",
        semanticToken("keyword", "cell"),
        field("name", semanticToken("class", $["NameDef"]!, ["declaration"])),
        repeat(choice($["CellType"]!, $["View"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    CellType: ($) =>
      seq("(", semanticToken("keyword", "cellType"), field("type", semanticToken("enumMember", $["Identifier"]!)), ")"),

    View: ($) =>
      seq(
        "(",
        semanticToken("keyword", "view"),
        field("name", semanticToken("class", $["NameDef"]!, ["declaration"])),
        repeat(choice($["ViewType"]!, $["Interface"]!, $["Contents"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    ViewType: ($) =>
      seq("(", semanticToken("keyword", "viewType"), field("type", semanticToken("enumMember", $["Identifier"]!)), ")"),

    Interface: ($) =>
      seq(
        "(",
        semanticToken("keyword", "interface"),
        repeat(choice($["Port"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Port: ($) =>
      seq(
        "(",
        semanticToken("keyword", "port"),
        field("name", semanticToken("parameter", $["NameDef"]!, ["declaration"])),
        repeat(choice($["Direction"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Direction: ($) =>
      seq("(", semanticToken("keyword", "direction"), field("dir", semanticToken("enumMember", $["Identifier"]!)), ")"),

    Contents: ($) =>
      seq(
        "(",
        semanticToken("keyword", "contents"),
        repeat(choice($["Instance"]!, $["Net"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Instance: ($) =>
      seq(
        "(",
        semanticToken("keyword", "instance"),
        field("name", semanticToken("variable", $["NameDef"]!, ["declaration"])),
        repeat(choice($["ViewRef"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    ViewRef: ($) =>
      seq(
        "(",
        semanticToken("keyword", "viewRef"),
        field("view", semanticToken("class", $["NameDef"]!)),
        optional($["CellRef"]!),
        ")",
      ),

    CellRef: ($) =>
      seq(
        "(",
        semanticToken("keyword", "cellRef"),
        field("cell", semanticToken("class", $["NameDef"]!)),
        optional($["LibraryRef"]!),
        ")",
      ),

    LibraryRef: ($) =>
      seq(
        "(",
        semanticToken("keyword", "libraryRef"),
        field("library", semanticToken("namespace", $["NameDef"]!)),
        ")",
      ),

    Net: ($) =>
      seq(
        "(",
        semanticToken("keyword", "net"),
        field("name", semanticToken("variable", $["NameDef"]!, ["declaration"])),
        repeat(choice($["Joined"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Joined: ($) => seq("(", semanticToken("keyword", "joined"), repeat($["PortRef"]!), ")"),

    PortRef: ($) =>
      seq(
        "(",
        semanticToken("keyword", "portRef"),
        field("port", semanticToken("parameter", $["NameDef"]!)),
        optional($["InstanceRef"]!),
        ")",
      ),

    InstanceRef: ($) =>
      seq(
        "(",
        semanticToken("keyword", "instanceRef"),
        field("instance", semanticToken("variable", $["NameDef"]!)),
        ")",
      ),

    Property: ($) =>
      seq(
        "(",
        semanticToken("keyword", "property"),
        field("name", semanticToken("property", $["NameDef"]!, ["declaration"])),
        repeat(choice($["Atom"]!, $["GenericForm"]!)),
        ")",
      ),

    Design: ($) =>
      seq(
        "(",
        semanticToken("keyword", "design"),
        field("name", semanticToken("namespace", $["NameDef"]!, ["declaration"])),
        repeat(choice($["CellRef"]!, $["ViewRef"]!, $["Property"]!, $["GenericForm"]!)),
        ")",
      ),

    Rename: ($) =>
      seq(
        "(",
        semanticToken("keyword", "rename"),
        field("id", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("original", $["StringLiteral"]!),
        ")",
      ),

    NameDef: ($) => choice($["Identifier"]!, $["Rename"]!),

    GenericForm: ($) =>
      seq(
        "(",
        field("head", semanticToken("keyword", $["Identifier"]!)),
        repeat(choice($["Atom"]!, $["GenericForm"]!)),
        ")",
      ),

    Atom: ($) => choice($["Identifier"]!, $["NumberLiteral"]!, $["StringLiteral"]!),

    Identifier: () => semanticToken("variable", /[A-Za-z_&][A-Za-z0-9_$-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInEdifLibrarySync();
