// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInJcampDxLibrarySync } from "./catalog/library-package-adapter.js";
import { JcampDxErrorCode } from "./errors.js";
import { jcampDxIndexing } from "./indexing.js";

/**
 * DSL language specification for IUPAC JCAMP-DX Analytical Spectroscopy Exchange Format
 * (`.jdx`, `.dx`, `.jcamp`).
 */
export const jcampDxLanguage = language({
  name: "jcamp-dx",
  fileExtensions: [".jdx", ".dx", ".jcamp"],
  maturity: "beta",
  indexing: jcampDxIndexing,
  lsp: {
    fileExtensions: [".jdx", ".dx", ".jcamp"],
  },
  ui: {
    panels: [
      {
        id: "jcampDxViewer",
        viewType: "modelscript.jcampDxViewer",
        title: "JCAMP-DX Analytical Spectrum Viewer & Editor",
        shortTitle: "JCAMP-DX",
        selector: ["*.jdx", "*.dx", "*.jcamp"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/JcampDxPanel.tsx",
        artifactViewTypes: ["jcamp-dx", "jdx", "jcamp"],
      },
    ],
  },

  errorCodes: JcampDxErrorCode,

  extras: () => [/\s+/],

  rules: {
    Document: ($) =>
      repeat(
        choice(
          $["TitleRecord"]!,
          $["VersionRecord"]!,
          $["DataTypeRecord"]!,
          $["OriginRecord"]!,
          $["OwnerRecord"]!,
          $["XUnitsRecord"]!,
          $["YUnitsRecord"]!,
          $["FirstXRecord"]!,
          $["LastXRecord"]!,
          $["NPointsRecord"]!,
          $["XFactorRecord"]!,
          $["YFactorRecord"]!,
          $["XyDataRecord"]!,
          $["PeakTableRecord"]!,
          $["EndRecord"]!,
          $["GenericLdrRecord"]!,
          $["DataLine"]!,
          $["Comment"]!,
        ),
      ),

    TitleRecord: ($) => seq(semanticToken("keyword", "##TITLE="), field("value", $["LdrText"]!)),
    VersionRecord: ($) => seq(semanticToken("keyword", "##JCAMP-DX="), field("value", $["LdrText"]!)),
    DataTypeRecord: ($) => seq(semanticToken("keyword", "##DATA TYPE="), field("value", $["LdrText"]!)),
    OriginRecord: ($) => seq(semanticToken("keyword", "##ORIGIN="), field("value", $["LdrText"]!)),
    OwnerRecord: ($) => seq(semanticToken("keyword", "##OWNER="), field("value", $["LdrText"]!)),
    XUnitsRecord: ($) => seq(semanticToken("keyword", "##XUNITS="), field("value", $["LdrText"]!)),
    YUnitsRecord: ($) => seq(semanticToken("keyword", "##YUNITS="), field("value", $["LdrText"]!)),
    FirstXRecord: ($) => seq(semanticToken("keyword", "##FIRSTX="), field("value", $["NumberToken"]!)),
    LastXRecord: ($) => seq(semanticToken("keyword", "##LASTX="), field("value", $["NumberToken"]!)),
    NPointsRecord: ($) => seq(semanticToken("keyword", "##NPOINTS="), field("value", $["NumberToken"]!)),
    XFactorRecord: ($) => seq(semanticToken("keyword", "##XFACTOR="), field("value", $["NumberToken"]!)),
    YFactorRecord: ($) => seq(semanticToken("keyword", "##YFACTOR="), field("value", $["NumberToken"]!)),
    XyDataRecord: ($) => seq(semanticToken("keyword", "##XYDATA="), field("format", $["LdrText"]!)),
    PeakTableRecord: ($) => seq(semanticToken("keyword", "##PEAK TABLE="), field("format", $["LdrText"]!)),
    EndRecord: () => semanticToken("keyword", "##END="),

    GenericLdrRecord: ($) => seq(field("label", $["LdrHeader"]!), field("value", $["LdrText"]!)),

    DataLine: ($) =>
      prec.right(
        1,
        seq(
          field("x", $["NumberToken"]!),
          repeat(
            choice($["AsdfToken"]!, $["NumberToken"]!, semanticToken("operator", ","), semanticToken("operator", ";")),
          ),
        ),
      ),

    LdrHeader: () => semanticToken("property", /##[A-Za-z0-9 .$_\-/]+=/),
    NumberToken: () => prec.right(1, semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/)),
    AsdfToken: () => semanticToken("macro", /[@%A-Za-s][0-9.]*/),
    LdrText: () => semanticToken("string", /[^\r\n$]+/),
    Comment: () => semanticToken("comment", /\$\$[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInJcampDxLibrarySync();
