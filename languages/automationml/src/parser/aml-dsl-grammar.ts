// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Option-A WebAssembly GLR grammar for AutomationML concise DSL decks (`aml "..." { ... }`).
 *
 * Kept separate from `automationMLLanguage` (`xmlRules`) so XML's greedy `Text` token
 * never collides with AML DSL keywords, keeping large CAEX XML on Option B (`parseXml`)
 * and compact `.aml` DSL decks on a typed WASM GLR CST.
 */

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

export const automationMLDslGrammar = language({
  name: "automationml_dsl",
  word: ($) => $["Identifier"]!,
  fileExtensions: [".aml"],
  maturity: "experimental",
  lsp: {
    folding: [
      "RoleClassLibDecl",
      "RoleClassDecl",
      "InterfaceClassLibDecl",
      "InterfaceClassDecl",
      "SystemUnitClassLibDecl",
      "SystemUnitClassDecl",
      "AttributeTypeLibDecl",
      "InstanceHierarchyDecl",
      "ElementDecl",
    ],
    outline: [
      "RoleClassLibDecl",
      "RoleClassDecl",
      "InterfaceClassLibDecl",
      "InterfaceClassDecl",
      "SystemUnitClassLibDecl",
      "SystemUnitClassDecl",
      "AttributeTypeLibDecl",
      "InstanceHierarchyDecl",
      "ElementDecl",
    ],
  },
  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],
  rules: {
    Document: ($) =>
      seq(
        optional($["AmlHeader"]!),
        repeat(
          choice(
            $["RoleClassLibDecl"]!,
            $["InterfaceClassLibDecl"]!,
            $["SystemUnitClassLibDecl"]!,
            $["AttributeTypeLibDecl"]!,
            $["InstanceHierarchyDecl"]!,
          ),
        ),
      ),

    AmlHeader: ($) =>
      seq(
        semanticToken("keyword", "aml"),
        field("fileName", choice($["StringLiteral"]!, $["Identifier"]!)),
        optional(
          seq(
            semanticToken("keyword", "version"),
            field("version", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        optional(";"),
      ),

    RoleClassLibDecl: ($) =>
      seq(
        semanticToken("keyword", "roleClassLib"),
        semanticToken("namespace", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            semanticToken("keyword", "version"),
            field("version", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        "{",
        repeat($["RoleClassDecl"]!),
        "}",
      ),

    RoleClassDecl: ($) =>
      seq(
        semanticToken("keyword", "roleClass"),
        semanticToken("class", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            choice(semanticToken("keyword", "extends"), ":"),
            semanticToken("type", field("base", choice($["StringLiteral"]!, $["Identifier"]!))),
          ),
        ),
        optional($["ClassBody"]!),
      ),

    InterfaceClassLibDecl: ($) =>
      seq(
        semanticToken("keyword", "interfaceClassLib"),
        semanticToken("namespace", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            semanticToken("keyword", "version"),
            field("version", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        "{",
        repeat($["InterfaceClassDecl"]!),
        "}",
      ),

    InterfaceClassDecl: ($) =>
      seq(
        semanticToken("keyword", "interfaceClass"),
        semanticToken("class", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            choice(semanticToken("keyword", "extends"), ":"),
            semanticToken("type", field("base", choice($["StringLiteral"]!, $["Identifier"]!))),
          ),
        ),
        optional($["ClassBody"]!),
      ),

    SystemUnitClassLibDecl: ($) =>
      seq(
        semanticToken("keyword", "systemUnitClassLib"),
        semanticToken("namespace", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            semanticToken("keyword", "version"),
            field("version", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        "{",
        repeat($["SystemUnitClassDecl"]!),
        "}",
      ),

    SystemUnitClassDecl: ($) =>
      seq(
        semanticToken("keyword", "systemUnitClass"),
        semanticToken("class", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            choice(semanticToken("keyword", "extends"), ":"),
            semanticToken("type", field("base", choice($["StringLiteral"]!, $["Identifier"]!))),
          ),
        ),
        optional($["ClassBody"]!),
      ),

    AttributeTypeLibDecl: ($) =>
      seq(
        semanticToken("keyword", "attributeTypeLib"),
        semanticToken("namespace", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            semanticToken("keyword", "version"),
            field("version", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        "{",
        repeat($["AttributeStmt"]!),
        "}",
      ),

    ClassBody: ($) =>
      seq(
        "{",
        repeat(
          choice(
            $["RoleClassDecl"]!,
            $["InterfaceClassDecl"]!,
            $["SystemUnitClassDecl"]!,
            $["SupportedRoleStmt"]!,
            $["ElementDecl"]!,
            $["LinkStmt"]!,
            $["AttributeStmt"]!,
            $["InterfaceStmt"]!,
            $["CategoryStmt"]!,
            $["DirectionStmt"]!,
          ),
        ),
        "}",
      ),

    InstanceHierarchyDecl: ($) =>
      seq(
        semanticToken("keyword", "instanceHierarchy"),
        semanticToken("namespace", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            semanticToken("keyword", "version"),
            field("version", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        "{",
        repeat(choice($["ElementDecl"]!, $["LinkStmt"]!)),
        "}",
      ),

    ElementDecl: ($) =>
      seq(
        choice(semanticToken("keyword", "internalElement"), semanticToken("keyword", "element")),
        semanticToken("class", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            choice(":", semanticToken("keyword", "extends")),
            semanticToken("type", field("sysUnit", choice($["StringLiteral"]!, $["Identifier"]!))),
          ),
        ),
        optional($["ElementMeta"]!),
        optional(
          seq(
            "{",
            repeat(
              choice(
                $["ElementDecl"]!,
                $["RoleReqStmt"]!,
                $["SupportedRoleStmt"]!,
                $["FrameStmt"]!,
                $["AttributeStmt"]!,
                $["InterfaceStmt"]!,
                $["LinkStmt"]!,
              ),
            ),
            "}",
          ),
        ),
      ),

    ElementMeta: ($) => seq("[", optional(seq($["MetaEntry"]!, repeat(seq(",", $["MetaEntry"]!)), optional(","))), "]"),

    MetaEntry: ($) =>
      seq(
        semanticToken("property", field("key", $["Identifier"]!)),
        choice(semanticToken("operator", "="), ":"),
        field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
      ),

    RoleReqStmt: ($) =>
      seq(
        choice(semanticToken("keyword", "roleRequirement"), semanticToken("keyword", "roleRequirements")),
        semanticToken("type", field("rolePath", choice($["StringLiteral"]!, $["Identifier"]!))),
        repeat(choice($["RequiresInterfacesClause"]!, $["RequiresAttributesClause"]!)),
        optional(";"),
      ),

    SupportedRoleStmt: ($) =>
      seq(
        semanticToken("keyword", "supportedRole"),
        semanticToken("type", field("rolePath", choice($["StringLiteral"]!, $["Identifier"]!))),
        repeat(choice($["RequiresInterfacesClause"]!, $["RequiresAttributesClause"]!)),
        optional(";"),
      ),

    RequiresInterfacesClause: ($) =>
      seq(semanticToken("keyword", "requiresInterfaces"), semanticToken("operator", "="), $["IdentList"]!),

    RequiresAttributesClause: ($) =>
      seq(semanticToken("keyword", "requiresAttributes"), semanticToken("operator", "="), $["IdentList"]!),

    IdentList: ($) => seq("[", repeat(choice($["StringLiteral"]!, $["Identifier"]!, ",")), "]"),

    FrameStmt: ($) =>
      seq(semanticToken("keyword", "frame"), "(", repeat(seq($["FrameField"]!, optional(","))), ")", optional(";")),

    FrameField: ($) =>
      seq(
        semanticToken("property", field("axis", $["Identifier"]!)),
        choice(semanticToken("operator", "="), ":"),
        field("value", $["NumberLiteral"]!),
      ),

    AttributeStmt: ($) =>
      seq(
        semanticToken("keyword", "attribute"),
        semanticToken("property", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(seq(":", semanticToken("type", field("dataType", choice($["StringLiteral"]!, $["Identifier"]!))))),
        optional(
          seq(
            semanticToken("operator", "="),
            field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
          ),
        ),
        optional($["UnitSpec"]!),
        optional(";"),
      ),

    UnitSpec: ($) =>
      seq(
        "[",
        repeat1(
          choice(
            semanticToken("type", $["Identifier"]!),
            $["NumberLiteral"]!,
            semanticToken("operator", choice("/", "*", "^", "-", "%")),
            ".",
          ),
        ),
        "]",
      ),

    InterfaceStmt: ($) =>
      seq(
        choice(
          semanticToken("keyword", "externalInterface"),
          semanticToken("keyword", "interface"),
          semanticToken("keyword", "port"),
        ),
        semanticToken("property", field("name", choice($["StringLiteral"]!, $["Identifier"]!)), ["declaration"]),
        optional(
          seq(
            ":",
            repeat1(
              choice(
                $["StringLiteral"]!,
                semanticToken("keyword", "In"),
                semanticToken("keyword", "Out"),
                semanticToken("keyword", "InOut"),
                semanticToken("keyword", "in"),
                semanticToken("keyword", "out"),
                semanticToken("keyword", "inout"),
                semanticToken("type", $["Identifier"]!),
              ),
            ),
          ),
        ),
        repeat(choice($["ExtendsClause"]!, $["InterfaceAttrClause"]!)),
        optional(";"),
      ),

    ExtendsClause: ($) =>
      seq(
        semanticToken("keyword", "extends"),
        semanticToken("type", field("base", choice($["StringLiteral"]!, $["Identifier"]!))),
      ),

    InterfaceAttrClause: ($) =>
      seq(
        semanticToken("property", field("key", $["Identifier"]!)),
        semanticToken("operator", "="),
        field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
      ),

    CategoryStmt: ($) =>
      seq(
        semanticToken("keyword", "category"),
        optional(choice(":", semanticToken("operator", "="))),
        field("value", choice($["StringLiteral"]!, $["Identifier"]!)),
        optional(";"),
      ),

    DirectionStmt: ($) =>
      seq(
        semanticToken("keyword", "direction"),
        optional(choice(":", semanticToken("operator", "="))),
        field("value", choice($["StringLiteral"]!, $["Identifier"]!)),
        optional(";"),
      ),

    LinkStmt: ($) =>
      seq(
        choice(semanticToken("keyword", "internalLink"), semanticToken("keyword", "link")),
        optional(field("name", choice($["StringLiteral"]!))),
        field("sideA", $["EndpointRef"]!),
        semanticToken("operator", field("connector", choice("->", "<->", "--"))),
        field("sideB", $["EndpointRef"]!),
        optional(";"),
      ),

    EndpointRef: ($) =>
      seq(field("element", $["EndpointAtom"]!), optional(seq(":", field("port", $["EndpointAtom"]!)))),

    EndpointAtom: ($) => choice($["StringLiteral"]!, $["Identifier"]!, $["NumberLiteral"]!),

    StringLiteral: () => semanticToken("string", /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/),
    NumberLiteral: () => semanticToken("number", /[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    Comment: () => semanticToken("comment", /(?:\/\/|#)[^\r\n]*/),
  },
});
