// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BomEntry, NetlistGraph } from "@modelscript/eda/ecad";

export interface ZenerSpan {
  startOffset: number;
  endOffset: number;
  line: number;
}

export interface ZenerDiagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  span?: ZenerSpan | undefined;
}

export interface ZenerPhysicalValue {
  raw: string;
  nominal: number;
  unit: string;
  tolerancePct?: number | undefined;
  min?: number | undefined;
  max?: number | undefined;
}

export interface ZenerNet {
  id: string;
  name: string;
  kind: "net" | "power" | "ground" | "interface";
  voltageV?: number | undefined;
  pins: string[];
  properties: Record<string, string | number | boolean>;
}

export interface ZenerComponent {
  refDes: string;
  name: string;
  kind: string;
  footprint: string;
  value?: string | undefined;
  physicalValue?: ZenerPhysicalValue | undefined;
  mpn?: string | undefined;
  pins: string[];
  connections: Record<string, string>;
  properties: Record<string, string | number | boolean>;
  modulePath: string[];
}

export interface ZenerIoDecl {
  name: string;
  type: string;
  direction?: string | undefined;
  netName?: string | undefined;
}

export interface ZenerConfigDecl {
  name: string;
  type: string;
  defaultValue: unknown;
  resolvedValue: unknown;
}

export interface ZenerCheckRecord {
  passed: boolean;
  message: string;
  line: number;
}

export interface ZenerLoadRecord {
  path: string;
  symbols: string[];
  line: number;
}

export interface ZenerFunctionDecl {
  name: string;
  params: string[];
  line: number;
}

export interface ZenerElaborationResult {
  moduleName: string;
  netlist: NetlistGraph;
  components: ZenerComponent[];
  nets: ZenerNet[];
  pinNetMap: Map<string, string>;
  bom: Record<string, BomEntry>;
  ios: ZenerIoDecl[];
  configs: ZenerConfigDecl[];
  checks: ZenerCheckRecord[];
  loads: ZenerLoadRecord[];
  functions: ZenerFunctionDecl[];
  diagnostics: ZenerDiagnostic[];
  stepsExecuted: number;
  exports: Record<string, unknown>;
}

// ── Starlark AST Types ──

export type ZenerExpr =
  | { kind: "number"; value: number; line: number }
  | { kind: "string"; value: string; line: number }
  | { kind: "boolean"; value: boolean; line: number }
  | { kind: "none"; line: number }
  | { kind: "ident"; name: string; line: number }
  | { kind: "list"; elements: ZenerExpr[]; line: number }
  | { kind: "tuple"; elements: ZenerExpr[]; line: number }
  | { kind: "dict"; entries: Array<{ key: ZenerExpr; value: ZenerExpr }>; line: number }
  | {
      kind: "listcomp";
      expr: ZenerExpr;
      varName: string;
      iter: ZenerExpr;
      cond?: ZenerExpr | undefined;
      line: number;
    }
  | { kind: "unary"; op: "-" | "+" | "not"; operand: ZenerExpr; line: number }
  | { kind: "binary"; op: string; left: ZenerExpr; right: ZenerExpr; line: number }
  | { kind: "ifexpr"; body: ZenerExpr; cond: ZenerExpr; elseBody: ZenerExpr; line: number }
  | { kind: "attr"; object: ZenerExpr; attr: string; line: number }
  | { kind: "index"; object: ZenerExpr; index: ZenerExpr; line: number }
  | {
      kind: "call";
      callee: ZenerExpr;
      args: Array<{ name?: string | undefined; value: ZenerExpr }>;
      line: number;
    };

export interface ZenerParamDef {
  name: string;
  defaultValue?: ZenerExpr | undefined;
}

export type ZenerStmt =
  | { kind: "pass"; line: number }
  | { kind: "load"; path: string; bindings: Array<{ exported: string; local: string }>; line: number }
  | { kind: "return"; value?: ZenerExpr | undefined; line: number }
  | { kind: "assign"; target: ZenerExpr; op: "=" | "+=" | "-=" | "*="; value: ZenerExpr; line: number }
  | { kind: "expr"; expr: ZenerExpr; line: number }
  | { kind: "def"; name: string; params: ZenerParamDef[]; body: ZenerStmt[]; line: number }
  | { kind: "for"; targets: string[]; iter: ZenerExpr; body: ZenerStmt[]; line: number }
  | {
      kind: "if";
      branches: Array<{ cond?: ZenerExpr | undefined; body: ZenerStmt[]; line: number }>;
      line: number;
    };

export interface ZenerFileAst {
  statements: ZenerStmt[];
  diagnostics: ZenerDiagnostic[];
  lineCount: number;
}
