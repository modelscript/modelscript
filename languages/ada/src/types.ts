// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for Ada 83 / Ada 95 compilation units.
 */

export interface AdaSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type AdaBinaryOp =
  "+" | "-" | "*" | "/" | "**" | "mod" | "rem" | "&" | "=" | "/=" | "<" | "<=" | ">" | ">=" | "and" | "or" | "xor";

export type AdaUnaryOp = "+" | "-" | "not" | "abs";

export type AdaExpr =
  | { kind: "number"; value: number; isReal: boolean; raw: string; span: AdaSpan }
  | { kind: "boolean"; value: boolean; span: AdaSpan }
  | { kind: "string"; value: string; span: AdaSpan }
  | { kind: "ident"; name: string; span: AdaSpan }
  | { kind: "attribute"; prefix: string; attribute: string; span: AdaSpan }
  | { kind: "unary"; op: AdaUnaryOp; operand: AdaExpr; span: AdaSpan }
  | { kind: "binary"; op: AdaBinaryOp; left: AdaExpr; right: AdaExpr; span: AdaSpan }
  | { kind: "call"; callee: string; args: AdaExpr[]; span: AdaSpan };

export interface AdaTypeDecl {
  kind: "type" | "subtype";
  name: string;
  baseType?: string | undefined;
  digits?: number | undefined;
  delta?: number | undefined;
  rangeLow?: number | undefined;
  rangeHigh?: number | undefined;
  enumLiterals?: string[] | undefined;
  span: AdaSpan;
}

export type AdaParamMode = "in" | "out" | "in out";

export interface AdaParamDecl {
  name: string;
  mode: AdaParamMode;
  typeName: string;
  defaultExpr?: AdaExpr | undefined;
  span: AdaSpan;
}

export interface AdaVarDecl {
  name: string;
  typeName: string;
  isConstant: boolean;
  initialExpr?: AdaExpr | undefined;
  initialValue?: number | boolean | undefined;
  span: AdaSpan;
}

export interface AdaAssignmentStmt {
  kind: "assignment";
  target: string;
  expr: AdaExpr;
  span: AdaSpan;
}

export interface AdaCallStmt {
  kind: "call";
  callee: string;
  args: AdaExpr[];
  span: AdaSpan;
}

export interface AdaReturnStmt {
  kind: "return";
  expr?: AdaExpr | undefined;
  span: AdaSpan;
}

export interface AdaNullStmt {
  kind: "null";
  span: AdaSpan;
}

export interface AdaElsifBranch {
  condition: AdaExpr;
  body: AdaStatement[];
}

export interface AdaIfStmt {
  kind: "if";
  condition: AdaExpr;
  thenBranch: AdaStatement[];
  elsifBranches: AdaElsifBranch[];
  elseBranch: AdaStatement[];
  span: AdaSpan;
}

export interface AdaLoopStmt {
  kind: "loop";
  loopVar?: string | undefined;
  rangeLow?: AdaExpr | undefined;
  rangeHigh?: AdaExpr | undefined;
  condition?: AdaExpr | undefined;
  body: AdaStatement[];
  span: AdaSpan;
}

export type AdaStatement = AdaAssignmentStmt | AdaCallStmt | AdaReturnStmt | AdaNullStmt | AdaIfStmt | AdaLoopStmt;

export interface AdaSubprogram {
  kind: "procedure" | "function";
  name: string;
  params: AdaParamDecl[];
  returnType?: string | undefined;
  isSpecOnly: boolean;
  typeDecls: AdaTypeDecl[];
  declarations: AdaVarDecl[];
  statements: AdaStatement[];
  endLabel?: string | undefined;
  span: AdaSpan;
}

export interface AdaTaskOrProtected {
  kind: "task" | "protected";
  isBody: boolean;
  name: string;
  typeDecls: AdaTypeDecl[];
  declarations: AdaVarDecl[];
  subprograms: AdaSubprogram[];
  statements: AdaStatement[];
  endLabel?: string | undefined;
  span: AdaSpan;
}

export interface AdaContextClause {
  kind: "with" | "use";
  units: string[];
  span: AdaSpan;
}

export interface AdaPackageUnit {
  name: string;
  isBody: boolean;
  typeDecls: AdaTypeDecl[];
  declarations: AdaVarDecl[];
  subprograms: AdaSubprogram[];
  tasks: AdaTaskOrProtected[];
  statements: AdaStatement[];
  endLabel?: string | undefined;
  span: AdaSpan;
}

export interface AdaComment {
  text: string;
  span: AdaSpan;
}

export interface AdaParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: AdaSpan;
}

export interface AdaProgram {
  uri: string;
  unitName: string;
  unitKind: "package_spec" | "package_body" | "procedure" | "function" | "script";
  contextClauses: AdaContextClause[];
  packages: AdaPackageUnit[];
  subprograms: AdaSubprogram[];
  tasks: AdaTaskOrProtected[];
  typeDecls: AdaTypeDecl[];
  declarations: AdaVarDecl[];
  statements: AdaStatement[];
  comments: AdaComment[];
  parseDiagnostics: AdaParseDiagnostic[];
}
