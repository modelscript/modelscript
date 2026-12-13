// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  CstUnparser,
  def,
  field,
  language,
  optional,
  ref,
  repeat,
  repeat1,
  semanticToken,
  seq,
  type SyntaxNode,
} from "@modelscript/dsl";
import { indexIfcDocument, indexIfcFileSync } from "./indexing.js";
import { allIfcCstLints, detectIfcClashes, lintIfcContent } from "./lints/index.js";
import { compileIfcDocument, sliceAllDocumentFloorplans } from "./tessellator.js";
import { ifcPolyglotConfig } from "./tgg/index.js";
import { verifyIfcBuildingCodes } from "./verification/index.js";

interface IfcActionContext {
  uri?: string | undefined;
  documentText?: string | undefined;
  documents?:
    | {
        get?: (uri: string) => { getText(): string } | undefined;
      }
    | undefined;
}

function resolveActionSource(
  ctx: IfcActionContext,
  params?: { documentText?: string | undefined; uri?: string | undefined },
): string {
  if (typeof params?.documentText === "string" && params.documentText.length > 0) {
    return params.documentText;
  }
  if (typeof ctx.documentText === "string" && ctx.documentText.length > 0) {
    return ctx.documentText;
  }
  const uri = params?.uri ?? ctx.uri;
  if (uri && ctx.documents?.get) {
    const doc = ctx.documents.get(uri);
    if (doc) return doc.getText();
  }
  return "";
}

/**
 * Language definition for Industry Foundation Classes (IFC — ISO 16739 / ISO 10303-21 SPF)
 * (`.ifc`, `.ifcspf`), providing a native WASM GLR parser, spatial/BIM indexer,
 * 3D CAD & 2D floorplan compilation, IDS & clash lints, Z3 building-code verification,
 * polyglot TGG synchronization, and direct thermal DAE lowering.
 */
export const ifcLanguage = language({
  name: "ifc",
  maturity: "beta",
  fileExtensions: [".ifc", ".ifcspf"],
  indexing: {
    indexFile: indexIfcFileSync,
  },
  ui: {
    panels: [
      {
        id: "ifcPanel",
        viewType: "modelscript.ifc.ifcPanel",
        title: "IFC BIM & Spatial Inspector",
        shortTitle: "IFC",
        selector: ["*.ifc", "*.ifcspf"],
        entry: "./src/ui/IfcPanel.tsx",
        exportName: "IfcPanel",
        targets: ["vscode", "editor", "artifact"],
        artifactViewTypes: ["ifc", "ifc-bim"],
      },
    ],
    toolbarButtons: [
      {
        id: "openIfcViewer",
        label: "Open 3D BIM Viewer",
        shortLabel: "Open 3D",
        tooltip: "Open 3D BIM Viewer & Floorplan Slicer",
        icon: "open-preview",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "open_ifc_viewer",
      },
      {
        id: "verifyBuildingCodes",
        label: "Verify Building Codes (Z3 / SMT)",
        shortLabel: "Verify Codes",
        tooltip: "Run formal egress, fire, envelope & clearance verification",
        icon: "shield",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "verify_building_codes",
      },
      {
        id: "detectClashes",
        label: "Detect 3D Clashes",
        shortLabel: "Clashes",
        tooltip: "Detect MEP/structural clashes and clearance violations",
        icon: "warning",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "detect_clashes",
      },
    ],
  },

  writeback: (ctx) => {
    const { entry, fullText, newValue, rootCst } = ctx;
    const startOffset = entry?.startOffset;
    const endOffset = entry?.endOffset;
    const cleanVal = newValue.replace(/^'|'$/g, "").replace(/'/g, "''");
    const cstRoot = ((rootCst as { rootNode?: SyntaxNode } | undefined)?.rootNode ?? rootCst) as SyntaxNode | undefined;

    if (cstRoot && startOffset != null && endOffset != null && endOffset > startOffset) {
      const cstPatch = CstUnparser.patchWritebackValue(fullText, cstRoot, entry, `'${cleanVal}'`, {
        valueFields: ["value", "name", "label"],
      });
      if (cstPatch) {
        return { startOffset: cstPatch.startIndex, endOffset: cstPatch.endIndex, newText: cstPatch.text };
      }
    }

    if (startOffset != null && endOffset != null && endOffset > startOffset) {
      const declText = fullText.substring(startOffset, endOffset);
      const firstQuote = declText.indexOf("'");
      if (firstQuote !== -1) {
        let endQuote = firstQuote + 1;
        while (endQuote < declText.length) {
          if (declText[endQuote] === "'") {
            if (declText[endQuote + 1] === "'") {
              endQuote += 2;
              continue;
            }
            return {
              startOffset: startOffset + firstQuote + 1,
              endOffset: startOffset + endQuote,
              newText: cleanVal,
            };
          }
          endQuote++;
        }
      }
    }
    return null;
  },

  actions: [
    {
      id: "open_ifc_viewer",
      title: "Open 3D BIM Viewer",
      description: "Compiles IFC building geometry into 3D meshes and 2D storey floorplan slices.",
      category: "query",
      execute: async (rawCtx, params: { documentText?: string | undefined; uri?: string | undefined }) => {
        const ctx = rawCtx as IfcActionContext;
        const text = resolveActionSource(ctx, params);
        const index = indexIfcDocument(text);
        const meshes = compileIfcDocument(index, { applyVoids: true });
        const floorplans = sliceAllDocumentFloorplans(index, meshes);
        return {
          success: true,
          uri: params?.uri ?? ctx.uri,
          meshCount: meshes.length,
          floorplanCount: floorplans.length,
          meshes,
          floorplans,
        };
      },
      ui: {
        editorTitle: { icon: "$(package)", group: "navigation@0" },
        languageModelTool: {
          name: "ifc_open_bim_viewer",
          displayName: "Open 3D IFC BIM Viewer",
          modelDescription: "Compiles an IFC file into 3D building meshes and 2D storey floorplans.",
        },
      },
    },
    {
      id: "verify_building_codes",
      title: "Verify Building Codes (Z3 / SMT)",
      description: "Formally checks egress, fire-compartment rating, thermal envelope, and headroom clearances.",
      category: "verify",
      execute: async (rawCtx, params: { documentText?: string | undefined; uri?: string | undefined }) => {
        const ctx = rawCtx as IfcActionContext;
        const text = resolveActionSource(ctx, params);
        const index = indexIfcDocument(text);
        const witnesses = await verifyIfcBuildingCodes(index);
        const diagnostics = lintIfcContent(text, index);
        return {
          success: true,
          passed: witnesses.every((w) => w.passed),
          witnesses,
          diagnosticCount: diagnostics.length,
        };
      },
      ui: {
        languageModelTool: {
          name: "ifc_verify_building_codes",
          displayName: "Verify IFC Building Codes",
          modelDescription:
            "Runs formal Z3/SMT verification of egress, fire, envelope, and clearance rules on an IFC model.",
        },
      },
    },
    {
      id: "detect_clashes",
      title: "Detect 3D Clashes & Clearances",
      description:
        "Runs BVH broad-phase + narrow-phase triangle intersection to detect hard clashes and clearance issues.",
      category: "verify",
      execute: async (rawCtx, params: { documentText?: string | undefined; uri?: string | undefined }) => {
        const ctx = rawCtx as IfcActionContext;
        const text = resolveActionSource(ctx, params);
        const index = indexIfcDocument(text);
        const meshes = compileIfcDocument(index, { applyVoids: true });
        const clashes = detectIfcClashes(meshes);
        return {
          success: true,
          clashCount: clashes.length,
          clashes,
        };
      },
      ui: {
        languageModelTool: {
          name: "ifc_detect_clashes",
          displayName: "Detect IFC 3D Clashes",
          modelDescription: "Detects 3D geometric hard clashes and soft clearance violations in an IFC building model.",
        },
      },
    },
  ],

  polyglot: ifcPolyglotConfig,

  lints: allIfcCstLints,

  lsp: {
    fileExtensions: [".ifc", ".ifcspf"],
  },

  extras: ($) => [/\s/, semanticToken("comment", $["BLOCK_COMMENT"]!)],

  rules: {
    // Top-level structure (ISO 10303-21 Ed. 2 & Ed. 3)
    IfcFile: ($) =>
      seq(
        field("header", $["HeaderSection"]!),
        repeat(choice($["AnchorSection"]!, $["ReferenceSection"]!, $["DataSection"]!, $["SignatureSection"]!)),
        field("trailer", $["Trailer"]!),
      ),

    Trailer: () => semanticToken("keyword", "END-ISO-10303-21;"),

    // Header Section
    HeaderSection: ($) =>
      seq(
        field("isoTag", semanticToken("keyword", "ISO-10303-21;")),
        field("headerKeyword", semanticToken("keyword", "HEADER;")),
        repeat(field("headerEntity", $["HeaderEntity"]!)),
        semanticToken("keyword", "ENDSEC;"),
      ),

    HeaderEntity: ($) =>
      def({
        syntax: seq(
          field("keyword", semanticToken("function", $["KEYWORD"]!)),
          "(",
          optional(field("parameters", $["ParameterList"]!)),
          ")",
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "HeaderEntity",
          name: self["keyword"] ?? "",
        }),
      }),

    // ISO 10303-21 Ed. 3 Anchor Section
    AnchorSection: ($) =>
      seq(
        semanticToken("keyword", "ANCHOR"),
        ";",
        repeat(field("anchor", $["AnchorItem"]!)),
        semanticToken("keyword", "ENDSEC;"),
      ),

    AnchorItem: ($) =>
      seq(
        field("anchorName", semanticToken("namespace", $["URI_REFERENCE"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("item", choice($["_Parameter"]!, $["URI_REFERENCE"]!)),
        repeat(seq("{", $["AnchorTag"]!, "}")),
        ";",
      ),

    AnchorTag: ($) =>
      seq($["URI_REFERENCE"]!, semanticToken("operator", ":"), choice($["_Parameter"]!, $["URI_REFERENCE"]!)),

    // ISO 10303-21 Ed. 3 Reference Section
    ReferenceSection: ($) =>
      seq(
        semanticToken("keyword", "REFERENCE"),
        ";",
        repeat(field("reference", $["ReferenceItem"]!)),
        semanticToken("keyword", "ENDSEC;"),
      ),

    ReferenceItem: ($) =>
      def({
        syntax: seq(
          field(
            "id",
            semanticToken("variable", choice($["ENTITY_INSTANCE_NAME"]!, $["VALUE_INSTANCE_NAME"]!), ["declaration"]),
          ),
          semanticToken("operator", "="),
          field("resource", $["URI_REFERENCE"]!),
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Entity",
          name: self["id"] ?? "",
          exports: [self["id"] ?? ""],
          attributes: {
            entityType: "EXTERNAL_REFERENCE",
          },
        }),
      }),

    // ISO 10303-21 Ed. 3 Signature Section
    SignatureSection: ($) => {
      const sigItem = choice(
        $["STRING"]!,
        $["BINARY"]!,
        $["KEYWORD"]!,
        $["INTEGER"]!,
        $["SIGNATURE_BASE64"]!,
        $["EntityInstance"]!,
      );
      return seq(
        semanticToken("keyword", "SIGNATURE"),
        choice(seq(";", repeat(seq(sigItem, optional(";")))), repeat1(seq(sigItem, optional(";")))),
        semanticToken("keyword", "ENDSEC;"),
      );
    },

    // Data Section
    DataSection: ($) =>
      def({
        syntax: seq(
          semanticToken("keyword", "DATA"),
          optional(seq("(", field("scopeName", $["STRING"]!), ")")),
          ";",
          repeat(field("entity", $["EntityInstance"]!)),
          semanticToken("keyword", "ENDSEC;"),
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "DataSection",
          name: self["scopeName"] || "DATA",
          exports: [self["scopeName"] ?? ""],
        }),
      }),

    // Entity Instance
    EntityInstance: ($) =>
      def({
        syntax: seq(
          field("id", semanticToken("variable", $["ENTITY_INSTANCE_NAME"]!, ["declaration"])),
          semanticToken("operator", "="),
          field("record", $["_Record"]!),
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Entity",
          name: self["id"] ?? "",
          exports: [self["id"] ?? ""],
          attributes: {
            entityType: self["record"] ?? "",
          },
        }),
      }),

    _Record: ($) => choice($["SimpleRecord"]!, $["ComplexRecord"]!),

    SimpleRecord: ($) =>
      seq(
        field("keyword", semanticToken("class", $["KEYWORD"]!)),
        "(",
        optional(field("parameters", $["ParameterList"]!)),
        ")",
      ),

    ComplexRecord: ($) => seq("(", repeat1($["SimpleRecord"]!), ")"),

    ParameterList: ($) => seq($["_Parameter"]!, repeat(seq(",", $["_Parameter"]!))),

    _Parameter: ($) =>
      choice(
        $["TypedParameter"]!,
        $["EntityReference"]!,
        $["REAL"]!,
        $["INTEGER"]!,
        $["STRING"]!,
        $["BINARY"]!,
        $["ENUMERATION"]!,
        $["ListValue"]!,
        $["OMITTED_PARAMETER"]!,
        $["DERIVED_PARAMETER"]!,
      ),

    EntityReference: ($) =>
      ref({
        syntax: field("target", semanticToken("variable", $["ENTITY_INSTANCE_NAME"]!)),
        name: (self: Record<string, string>) => self["target"] ?? "",
        targetKinds: ["Entity"],
        resolve: "lexical",
      }),

    TypedParameter: ($) =>
      seq(
        field("keyword", semanticToken("type", $["KEYWORD"]!)),
        "(",
        optional(field("parameters", $["ParameterList"]!)),
        ")",
      ),

    ListValue: ($) => seq("(", optional($["ParameterList"]!), ")"),

    OMITTED_PARAMETER: () => semanticToken("keyword", "$"),

    DERIVED_PARAMETER: () => semanticToken("operator", "*"),

    // Terminals
    ENTITY_INSTANCE_NAME: () => semanticToken("variable", /#[0-9]+/),

    VALUE_INSTANCE_NAME: () => semanticToken("variable", /@[0-9]+/),

    URI_REFERENCE: () => semanticToken("namespace", /<[^>\r\n]*>/),

    KEYWORD: () => semanticToken("type", /[A-Z][A-Z0-9_]*/),

    INTEGER: () => semanticToken("number", /[+-]?[0-9]+/),

    REAL: () => semanticToken("number", /[+-]?[0-9]+\.[0-9]*([eE][+-]?[0-9]+)?/),

    STRING: () => semanticToken("string", /'([^']|'')*'/),

    BINARY: () => semanticToken("number", /"[0-9A-Fa-f]*"/),

    SIGNATURE_BASE64: () => semanticToken("string", /[A-Za-z0-9+][A-Za-z0-9+/=]*[a-z=][A-Za-z0-9+/=]*/),

    ENUMERATION: () => semanticToken("enumMember", /\.[A-Za-z_][A-Za-z0-9_]*\./),

    BLOCK_COMMENT: () => semanticToken("comment", /\/\*[^*]*\*+([^/*][^*]*\*+)*\//),
  },
});

export default ifcLanguage;
