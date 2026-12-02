// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/plcopen — Language Definition.
 *
 * Registers IEC 61131-3 PLCopen (.xml, .plcopen, .st) file extensions, pre-flight linting,
 * DAE lowering, Virtual PLC scan execution, and Modelica/SysML projections.
 */

import {
  choice,
  language,
  optional,
  repeat,
  repeat1,
  semanticToken,
  seq,
  xmlRules,
  type RuleLike,
} from "@modelscript/dsl";
import { lowerPlcopenToDae } from "./dae/plcopen-to-dae.js";
import { indexPlcopenFile } from "./indexing.js";
import { lintPlcProject } from "./lints/rules.js";
import { parsePlcopen } from "./parser/index.js";
import { plcopenToModelica } from "./projections/plcopen-to-modelica.js";
import { plcopenToSysML } from "./projections/plcopen-to-sysml.js";
import { VirtualPlc } from "./solver/virtual-plc.js";
import { plcopenPolyglotConfig } from "./tgg/index.js";

function rule($: Record<string, RuleLike<string>>, name: string): RuleLike<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

export const plcopenLanguage = language({
  polyglot: plcopenPolyglotConfig,
  name: "plcopen",
  fileExtensions: [".xml", ".plcopen", ".plcopen.xml", ".st"],
  maturity: "experimental",
  indexing: {
    indexFile: indexPlcopenFile,
    canIndex: (uri, text) => {
      const lower = uri.toLowerCase();
      if (lower.endsWith(".plcopen") || lower.endsWith(".plcopen.xml") || lower.endsWith(".st")) {
        return true;
      }
      return Boolean(
        text &&
        (text.includes("plcopen") ||
          text.includes("<pous") ||
          text.includes("PROGRAM ") ||
          text.includes("FUNCTION_BLOCK ")),
      );
    },
  },
  lsp: {
    fileExtensions: [".xml", ".plcopen", ".plcopen.xml", ".st"],
  },
  ui: {
    panels: [
      {
        id: "plcopenEditor",
        viewType: "modelscript.plcopenEditor",
        title: "IEC 61131-3 PLCopen Studio",
        shortTitle: "PLCopen",
        selector: ["*.plcopen", "*.plcopen.xml", "*.st"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/PlcopenPanel.tsx",
        artifactViewTypes: ["plcopen", "iec61131"],
      },
    ],
    stencils: [
      { label: "Contact / Coil", snippet: "IF Start_Cmd AND NOT Fault_Bit THEN\n  Drive_Enable := TRUE;\nEND_IF;\n" },
      { label: "TON Timer", snippet: "TON_Delay(IN := Start_Cmd, PT := T#500ms, Q => Delay_Done);\n" },
      { label: "CTU Counter", snippet: "CTU_Parts(CU := Part_Sensor, R := Reset_Cmd, PV := 25, Q => Batch_Full);\n" },
    ],
    toolbarButtons: [
      {
        id: "autoLayout",
        label: "Auto-Layout Diagram",
        shortLabel: "Layout",
        tooltip: "Re-run automatic schematic layout on the current diagram",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        command: "editor:autoLayout",
      },
      {
        id: "plcopenRunScan",
        label: "Run Virtual PLC Scan Cycle",
        shortLabel: "Run Virtual",
        tooltip: "Run Virtual PLC Scan Cycle",
        icon: "play",
        views: ["diagram", "simulation"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "plcopen_run_scan",
      },
      {
        id: "plcopenToDae",
        label: "Lower PLCopen to DAE Arena",
        shortLabel: "Lower PLCopen",
        tooltip: "Lower PLCopen to DAE Arena",
        icon: "stack",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "plcopen_to_dae",
      },
      {
        id: "plcopenToModelica",
        label: "Export to Modelica 3.x",
        shortLabel: "Export to",
        tooltip: "Export to Modelica 3.x",
        icon: "export",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "plcopen_to_modelica",
      },
      {
        id: "plcopenToSysml",
        label: "Export to SysML v2",
        shortLabel: "Export to",
        tooltip: "Export to SysML v2",
        icon: "export",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "plcopen_to_sysml",
      },
      {
        id: "plcopenLint",
        label: "Lint PLCopen Project",
        shortLabel: "Lint PLCopen",
        tooltip: "Lint PLCopen Project",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 60,
        actionId: "plcopen_lint",
      },
    ],
  },
  extras: ($) => {
    const comment = $["COMMENT"];
    const pi = $["PROCESSING_INSTRUCTION"];
    const base = [
      /[ \t\r\n]+/,
      semanticToken("comment", /\(\*([^*]|\*+[^*)])*\*+\)/),
      semanticToken("comment", /\/\/[^\r\n]*/),
    ];
    return comment && pi ? [...base, semanticToken("comment", comment), semanticToken("macro", pi)] : base;
  },
  rules: {
    ...xmlRules,
    Document: ($) => optional(choice(repeat1(rule($, "Element")), rule($, "StUnit"))),
    StUnit: ($) => seq(choice(rule($, "StKeyword"), rule($, "StIdentifier")), repeat(rule($, "StToken"))),
    StToken: ($) =>
      choice(
        rule($, "StKeyword"),
        rule($, "StType"),
        rule($, "StTimeLiteral"),
        rule($, "StAddress"),
        rule($, "StNumber"),
        rule($, "StString"),
        rule($, "StIdentifier"),
        rule($, "StOperator"),
      ),
    StKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          "PROGRAM",
          "END_PROGRAM",
          "FUNCTION_BLOCK",
          "END_FUNCTION_BLOCK",
          "FUNCTION",
          "END_FUNCTION",
          "CONFIGURATION",
          "END_CONFIGURATION",
          "RESOURCE",
          "END_RESOURCE",
          "TASK",
          "WITH",
          "ON",
          "VAR",
          "VAR_INPUT",
          "VAR_OUTPUT",
          "VAR_IN_OUT",
          "VAR_TEMP",
          "VAR_GLOBAL",
          "VAR_EXTERNAL",
          "END_VAR",
          "CONSTANT",
          "RETAIN",
          "AT",
          "TYPE",
          "END_TYPE",
          "STRUCT",
          "END_STRUCT",
          "ARRAY",
          "OF",
          "IF",
          "THEN",
          "ELSIF",
          "ELSE",
          "END_IF",
          "CASE",
          "END_CASE",
          "FOR",
          "TO",
          "BY",
          "DO",
          "END_FOR",
          "WHILE",
          "END_WHILE",
          "REPEAT",
          "UNTIL",
          "END_REPEAT",
          "RETURN",
          "EXIT",
          "AND",
          "OR",
          "XOR",
          "NOT",
          "MOD",
          "TRUE",
          "FALSE",
        ),
      ),
    StType: () =>
      semanticToken(
        "type",
        choice(
          "BOOL",
          "BYTE",
          "WORD",
          "DWORD",
          "LWORD",
          "SINT",
          "USINT",
          "INT",
          "UINT",
          "DINT",
          "UDINT",
          "LINT",
          "ULINT",
          "REAL",
          "LREAL",
          "STRING",
          "WSTRING",
          "TIME",
          "DATE",
          "TOD",
          "DT",
          "TON",
          "TOF",
          "TP",
          "CTU",
          "CTD",
          "CTUD",
          "R_TRIG",
          "F_TRIG",
          "SR",
          "RS",
        ),
      ),
    StTimeLiteral: () => semanticToken("number", /(?:T|TIME|D|DATE|TOD|DT)#[0-9A-Za-z_.:-]+/),
    StAddress: () => semanticToken("macro", /%[IQM][XWDLB]?\d+(?:\.\d+)*/),
    StNumber: () =>
      semanticToken(
        "number",
        /(?:16#[0-9A-Fa-f_]+|8#[0-7_]+|2#[01_]+|[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+)?)/,
      ),
    StString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    StIdentifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    StOperator: () => semanticToken("operator", /:=|=>|<=|>=|<>|\*\*|\.\.|[+\-*/=<>:;,.()[\]]/),
  },

  actions: [
    {
      id: "plcopen_lint",
      title: "Lint PLCopen Project",
      description: "Runs pre-flight IEC 61131-3 static semantics and safety checks.",
      category: "verify",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const project = parsePlcopen(text);
        return lintPlcProject(project);
      },
    },
    {
      id: "plcopen_run_scan",
      title: "Run Virtual PLC Scan Cycle",
      description: "Executes discrete scan cycles using the deterministic VirtualPlc engine.",
      category: "simulate",
      execute: async (
        context: { documentText?: string | undefined },
        params?: { cycles?: number | undefined; dtMs?: number | undefined },
      ) => {
        const text = context.documentText || "";
        const project = parsePlcopen(text);
        const plc = new VirtualPlc(project);
        const cycles = params?.cycles ?? 10;
        const dtMs = params?.dtMs ?? 10;
        const history = plc.runCycles(cycles, dtMs);
        return { cycles, dtMs, finalVariables: plc.getAllVariables(), history };
      },
    },
    {
      id: "plcopen_to_dae",
      title: "Lower PLCopen to DAE Arena",
      description: "Lowers discrete/continuous variables and equations into ModelScript's DAEBuilder arena.",
      category: "transform",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const project = parsePlcopen(text);
        const arena = lowerPlcopenToDae(project);
        return {
          variableCount: arena.getVarCount(),
          equationCount: arena.getEqCount(),
        };
      },
    },
    {
      id: "plcopen_to_modelica",
      title: "Export to Modelica 3.x",
      description: "Translates PLCopen POUs to Modelica 3.x blocks.",
      category: "export",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const project = parsePlcopen(text);
        return plcopenToModelica(project);
      },
    },
    {
      id: "plcopen_to_sysml",
      title: "Export to SysML v2",
      description: "Translates PLCopen POUs to SysML v2 Action and State definitions.",
      category: "export",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const project = parsePlcopen(text);
        return plcopenToSysML(project);
      },
    },
  ],
});
