// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nasa-cdf — Formal DSL Language Specification & WASM GLR Grammar.
 *
 * Defines the declarative `@modelscript/dsl` grammar for NASA CDF Skeleton Tables (`.skt`),
 * compiling into native WebAssembly GLR parse tables (`dist/parser.wasm`), and registers
 * the interactive `NasaCdfPanel` React viewer/editor panel.
 */

import {
  choice,
  field,
  language,
  optional,
  repeat,
  semanticToken,
  seq,
  type ActionExecutionContext,
} from "@modelscript/dsl";
import { registerBuiltInNasaCdfLibrarySync } from "./catalog/library-package-adapter.js";
import { lowerNasaCdfToDae } from "./dae/cdf-to-dae.js";
import { renderNasaCdfStripChartSvg } from "./diagram/strip-chart.js";
import { NasaCdfErrorCode } from "./errors.js";
import { nasaCdfIndexing } from "./indexing.js";
import { lintNasaCdf } from "./lints/index.js";
import { parseCdfSkeleton } from "./parser/skt-parser.js";
import { nasaCdfToCcsds, nasaCdfToCsv, nasaCdfToFits } from "./projections/index.js";
import { analyzeNasaCdfTelemetry } from "./solver/statistics.js";

registerBuiltInNasaCdfLibrarySync();

export const nasaCdfLanguage = language({
  name: "nasa-cdf",
  fileExtensions: [".skt", ".cdf"],
  maturity: "beta",
  indexing: nasaCdfIndexing,
  lsp: {
    fileExtensions: [".skt", ".cdf"],
    outline: [
      "HeaderSection",
      "GlobalAttributesSection",
      "VariableAttributesSection",
      "VariablesSection",
      "EndSection",
    ],
  },
  ui: {
    panels: [
      {
        id: "nasaCdfEditor",
        viewType: "modelscript.nasaCdfEditor",
        title: "NASA CDF Telemetry Strip-Chart & ISTP Inspector",
        shortTitle: "NASA CDF",
        selector: ["*.skt", "*.cdf"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/NasaCdfPanel.tsx",
        artifactViewTypes: ["nasa-cdf", "cdf", "skt"],
      },
    ],
  },
  errorCodes: NasaCdfErrorCode,
  extras: () => [/[ \t\r\n]+/, semanticToken("comment", /![^\r\n]*/)],

  rules: {
    SkeletonDocument: ($) =>
      seq(
        optional($["HeaderSection"]!),
        optional($["GlobalAttributesSection"]!),
        optional($["VariableAttributesSection"]!),
        optional($["VariablesSection"]!),
        optional($["EndSection"]!),
      ),

    HeaderSection: ($) => seq(semanticToken("macro", "#header"), repeat($["HeaderEntry"]!)),

    HeaderEntry: ($) =>
      choice(
        seq(
          semanticToken("keyword", seq("CDF", "NAME")),
          ":",
          field("fileName", choice($["StringLiteral"]!, $["FilePathToken"]!)),
        ),
        seq(
          semanticToken("keyword", seq("FILE", "NAME")),
          ":",
          field("fileName", choice($["StringLiteral"]!, $["FilePathToken"]!)),
        ),
        seq(semanticToken("keyword", seq("DATA", "ENCODING")), ":", field("encoding", $["Identifier"]!)),
        seq(semanticToken("keyword", "ENCODING"), ":", field("encoding", $["Identifier"]!)),
        seq(semanticToken("keyword", "MAJORITY"), ":", field("majority", $["MajorityKeyword"]!)),
        seq(
          semanticToken("keyword", "FORMAT"),
          ":",
          field("format", semanticToken("enumMember", choice("SINGLE", "MULTI"))),
        ),
        seq(semanticToken("keyword", "VERSION"), ":", field("version", $["VersionLiteral"]!)),
        seq(semanticToken("keyword", "COMPRESSION"), ":", field("compression", $["Identifier"]!)),
        seq(semanticToken("keyword", "CHECKSUM"), ":", field("checksum", $["Identifier"]!)),
      ),

    GlobalAttributesSection: ($) => seq(semanticToken("macro", "#GLOBALattributes"), repeat($["GlobalAttributeDecl"]!)),

    GlobalAttributeDecl: ($) =>
      seq(
        field("name", semanticToken("property", $["StringLiteral"]!, ["declaration"])),
        repeat($["GlobalAttributeEntry"]!),
      ),

    GlobalAttributeEntry: ($) =>
      seq(
        field("entryNumber", $["IntegerLiteral"]!),
        ":",
        field("dataType", $["CdfDataType"]!),
        field("values", $["ValueList"]!),
      ),

    VariableAttributesSection: ($) =>
      seq(
        semanticToken("macro", "#VARIABLEattributes"),
        repeat(field("attributeName", semanticToken("property", $["StringLiteral"]!, ["declaration"]))),
      ),

    VariablesSection: ($) =>
      seq(semanticToken("macro", choice("#variables", "#zVariables")), repeat($["VariableBlock"]!)),

    VariableBlock: ($) =>
      seq($["VariableHeader"]!, repeat(choice($["VariableAttributeBinding"]!, $["RecordAssignment"]!)), "."),

    VariableHeader: ($) =>
      seq(
        field("name", semanticToken("variable", $["StringLiteral"]!, ["declaration"])),
        field("dataType", $["CdfDataType"]!),
        field("numElements", $["IntegerLiteral"]!),
        field("numDims", $["IntegerLiteral"]!),
        ":",
        "[",
        optional(seq($["IntegerLiteral"]!, repeat(seq(",", $["IntegerLiteral"]!)))),
        "]",
        field("recVariance", $["VarianceFlag"]!),
        repeat($["VarianceFlag"]!),
      ),

    VariableAttributeBinding: ($) =>
      seq(
        field("attributeName", semanticToken("property", $["StringLiteral"]!)),
        field("dataType", $["CdfDataType"]!),
        field("values", $["ValueList"]!),
      ),

    RecordAssignment: ($) =>
      seq(
        "[",
        field("recordIndex", $["IntegerLiteral"]!),
        "]",
        semanticToken("operator", "="),
        field("value", choice($["ValueList"]!, $["ScalarLiteral"]!)),
      ),

    EndSection: () => semanticToken("macro", "#end"),

    ValueList: ($) =>
      seq("{", optional(seq($["ScalarLiteral"]!, repeat(seq(optional(","), $["ScalarLiteral"]!)))), "}"),

    ScalarLiteral: ($) => choice($["StringLiteral"]!, $["NumberLiteral"]!),

    CdfDataType: () =>
      semanticToken(
        "type",
        choice(
          "CDF_INT1",
          "CDF_INT2",
          "CDF_INT4",
          "CDF_INT8",
          "CDF_UINT1",
          "CDF_UINT2",
          "CDF_UINT4",
          "CDF_REAL4",
          "CDF_REAL8",
          "CDF_FLOAT",
          "CDF_DOUBLE",
          "CDF_BYTE",
          "CDF_CHAR",
          "CDF_UCHAR",
          "CDF_EPOCH",
          "CDF_EPOCH16",
          "CDF_TIME_TT2000",
        ),
      ),

    MajorityKeyword: () => semanticToken("enumMember", choice("ROW_MAJOR", "COLUMN_MAJOR")),
    VarianceFlag: () => semanticToken("enumMember", choice("T", "F")),
    VersionLiteral: () => semanticToken("number", /[0-9]+\.[0-9]+(?:\.[0-9]+)?/),
    IntegerLiteral: () => semanticToken("number", /[0-9]+/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:[0-9]*\.[0-9]+|[0-9]+)(?:[eE][+-]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_-]*/),
    FilePathToken: () => semanticToken("string", /[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/),
  },

  actions: [
    {
      id: "nasa_cdf_lint",
      title: "Lint NASA CDF / ISTP Compliance",
      description:
        "Validates skeleton table structure, CDF data types, ISTP metadata, valid bounds, and epoch monotonicity.",
      category: "verify",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        return lintNasaCdf(doc);
      },
    },
    {
      id: "nasa_cdf_analyze",
      title: "Analyze Space-Physics Telemetry Statistics",
      description: "Computes per-channel statistics and magnetic field magnitude |B| = sqrt(Bx^2 + By^2 + Bz^2).",
      category: "verify",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        return analyzeNasaCdfTelemetry(doc);
      },
    },
    {
      id: "nasa_cdf_to_dae",
      title: "Lower NASA CDF Telemetry Balance to DAE Arena",
      description: "Lowers magnetometer and solar-wind plasma balance equations directly into DAEBuilder.",
      category: "transform",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        const arena = lowerNasaCdfToDae(doc);
        return {
          variableCount: arena.getVarCount(),
          equationCount: arena.getEqCount(),
        };
      },
    },
    {
      id: "nasa_cdf_to_csv",
      title: "Export NASA CDF Telemetry to CSV",
      description: "Projects CDF variables and ISO-8601 epoch timestamps to RFC-4180 CSV.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        return nasaCdfToCsv(doc);
      },
    },
    {
      id: "nasa_cdf_to_fits",
      title: "Export NASA CDF Dataset to FITS 4.0 Header",
      description: "Projects CDF metadata and variables to FITS 4.0 BINTABLE 80-character header cards.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        return nasaCdfToFits(doc);
      },
    },
    {
      id: "nasa_cdf_to_ccsds",
      title: "Export NASA CDF Telemetry to CCSDS KVN",
      description: "Generates interoperable CCSDS TDM KVN metadata and channel statistics.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        return nasaCdfToCcsds(doc);
      },
    },
    {
      id: "nasa_cdf_strip_chart_svg",
      title: "Render Multi-Channel Telemetry Strip Chart SVG",
      description: "Generates a deterministic SVG multi-channel time-series strip chart.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const doc = parseCdfSkeleton(context.documentText || "", context["documentUri"] as string | undefined);
        return renderNasaCdfStripChartSvg(doc);
      },
    },
  ],
});
