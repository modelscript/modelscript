// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInLsDynaLibrarySync } from "./catalog/library-package-adapter.js";
import { LsDynaErrorCode } from "./errors.js";
import { lsdynaIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for LS-DYNA / DYNA3D
 * explicit dynamics keyword decks (`.k`, `.key`, `.dyn`).
 */
export const lsdynaLanguage = language({
  name: "lsdyna",
  fileExtensions: [".k", ".key", ".dyn"],
  maturity: "beta",
  indexing: lsdynaIndexing,
  lsp: {
    fileExtensions: [".k", ".key", ".dyn"],
  },
  errorCodes: LsDynaErrorCode,

  extras: () => [/\s+/],

  rules: {
    Deck: ($) =>
      repeat(
        choice(
          $["KeywordSection"]!,
          $["TitleSection"]!,
          $["NodeSection"]!,
          $["ElementSolidSection"]!,
          $["ElementShellSection"]!,
          $["ElementBeamSection"]!,
          $["PartSection"]!,
          $["SectionSolidCard"]!,
          $["SectionShellCard"]!,
          $["SectionBeamCard"]!,
          $["MatElasticCard"]!,
          $["MatPlasticKinematicCard"]!,
          $["MatRigidCard"]!,
          $["BoundarySpcNodeCard"]!,
          $["BoundarySpcSetCard"]!,
          $["InitialVelocityCard"]!,
          $["LoadNodePointCard"]!,
          $["DefineCurveCard"]!,
          $["SetNodeListCard"]!,
          $["ControlTerminationCard"]!,
          $["ControlTimestepCard"]!,
          $["DatabaseGlstatCard"]!,
          $["EndSection"]!,
          $["Comment"]!,
        ),
      ),

    KeywordSection: () => semanticToken("keyword", "*KEYWORD"),
    EndSection: () => semanticToken("keyword", "*END"),

    TitleSection: ($) =>
      seq(semanticToken("keyword", "*TITLE"), optional(semanticToken("string", field("title", $["Identifier"]!)))),

    NodeSection: ($) => seq(semanticToken("keyword", "*NODE"), repeat($["DataRow"]!)),

    ElementSolidSection: ($) => seq(semanticToken("keyword", "*ELEMENT_SOLID"), repeat($["DataRow"]!)),
    ElementShellSection: ($) => seq(semanticToken("keyword", "*ELEMENT_SHELL"), repeat($["DataRow"]!)),
    ElementBeamSection: ($) => seq(semanticToken("keyword", "*ELEMENT_BEAM"), repeat($["DataRow"]!)),

    PartSection: ($) => seq(semanticToken("keyword", "*PART"), repeat(choice($["PartHeader"]!, $["DataRow"]!))),
    PartHeader: ($) => semanticToken("class", field("name", $["Identifier"]!), ["declaration"]),

    SectionSolidCard: ($) => seq(semanticToken("keyword", "*SECTION_SOLID"), repeat($["DataRow"]!)),
    SectionShellCard: ($) => seq(semanticToken("keyword", "*SECTION_SHELL"), repeat($["DataRow"]!)),
    SectionBeamCard: ($) => seq(semanticToken("keyword", "*SECTION_BEAM"), repeat($["DataRow"]!)),

    MatElasticCard: ($) => seq(semanticToken("keyword", choice("*MAT_ELASTIC", "*MAT_001")), repeat($["DataRow"]!)),
    MatPlasticKinematicCard: ($) =>
      seq(semanticToken("keyword", choice("*MAT_PLASTIC_KINEMATIC", "*MAT_003")), repeat($["DataRow"]!)),
    MatRigidCard: ($) => seq(semanticToken("keyword", choice("*MAT_RIGID", "*MAT_020")), repeat($["DataRow"]!)),

    BoundarySpcNodeCard: ($) => seq(semanticToken("keyword", "*BOUNDARY_SPC_NODE"), repeat($["DataRow"]!)),
    BoundarySpcSetCard: ($) => seq(semanticToken("keyword", "*BOUNDARY_SPC_SET"), repeat($["DataRow"]!)),

    InitialVelocityCard: ($) => seq(semanticToken("keyword", "*INITIAL_VELOCITY"), repeat($["DataRow"]!)),
    LoadNodePointCard: ($) => seq(semanticToken("keyword", "*LOAD_NODE_POINT"), repeat($["DataRow"]!)),
    DefineCurveCard: ($) => seq(semanticToken("keyword", "*DEFINE_CURVE"), repeat($["DataRow"]!)),
    SetNodeListCard: ($) => seq(semanticToken("keyword", "*SET_NODE_LIST"), repeat($["DataRow"]!)),

    ControlTerminationCard: ($) => seq(semanticToken("keyword", "*CONTROL_TERMINATION"), repeat($["DataRow"]!)),
    ControlTimestepCard: ($) => seq(semanticToken("keyword", "*CONTROL_TIMESTEP"), repeat($["DataRow"]!)),
    DatabaseGlstatCard: ($) => seq(semanticToken("keyword", "*DATABASE_GLSTAT"), repeat($["DataRow"]!)),

    DataRow: ($) => seq($["NumberLiteral"]!, optional(",")),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /\$.*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInLsDynaLibrarySync();
