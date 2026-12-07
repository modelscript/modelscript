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

    TitleRecord: () => semanticToken("keyword", /##TITLE=[^\r\n$]*/),
    VersionRecord: () => semanticToken("keyword", /##JCAMP-DX=[^\r\n$]*/),
    DataTypeRecord: () => semanticToken("keyword", /##DATA TYPE=[^\r\n$]*/),
    OriginRecord: () => semanticToken("keyword", /##ORIGIN=[^\r\n$]*/),
    OwnerRecord: () => semanticToken("keyword", /##OWNER=[^\r\n$]*/),
    XUnitsRecord: () => semanticToken("keyword", /##XUNITS=[^\r\n$]*/),
    YUnitsRecord: () => semanticToken("keyword", /##YUNITS=[^\r\n$]*/),
    FirstXRecord: () => semanticToken("keyword", /##FIRSTX=[^\r\n$]*/),
    LastXRecord: () => semanticToken("keyword", /##LASTX=[^\r\n$]*/),
    NPointsRecord: () => semanticToken("keyword", /##NPOINTS=[^\r\n$]*/),
    XFactorRecord: () => semanticToken("keyword", /##XFACTOR=[^\r\n$]*/),
    YFactorRecord: () => semanticToken("keyword", /##YFACTOR=[^\r\n$]*/),
    XyDataRecord: () => semanticToken("keyword", /##XYDATA=[^\r\n$]*/),
    PeakTableRecord: () => semanticToken("keyword", /##PEAK TABLE=[^\r\n$]*/),
    EndRecord: () => semanticToken("keyword", /##END=[^\r\n$]*/),

    GenericLdrRecord: () => semanticToken("property", /##[A-Za-z0-9 .$_\-/]+=[^\r\n$]*/),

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

    NumberToken: () => prec.right(1, semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/)),
    AsdfToken: () => semanticToken("macro", /[@%A-Za-s][0-9.]*/),
    Comment: () => semanticToken("comment", /\$\$[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInJcampDxLibrarySync();
