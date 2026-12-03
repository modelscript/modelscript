// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { CheckIcon, CodeIcon, CopyIcon, FileCodeIcon, PlayIcon, WorkflowIcon } from "@primer/octicons-react";
import { Button, Label, Text } from "@primer/react";
import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useFeatureFlag } from "../../../FeatureFlagContext";
import { CodeBlockHeader, CodeBlockPre, CodeBlockWrap, GlassCard, JavadocSection, SectionTitle } from "../styles";

const MODELICA_KEYWORDS = new Set([
  "model",
  "block",
  "connector",
  "record",
  "package",
  "function",
  "type",
  "class",
  "operator",
  "expandable",
  "extends",
  "import",
  "within",
  "public",
  "protected",
  "parameter",
  "constant",
  "discrete",
  "input",
  "output",
  "flow",
  "stream",
  "equation",
  "initial",
  "algorithm",
  "if",
  "then",
  "else",
  "elseif",
  "for",
  "loop",
  "in",
  "while",
  "when",
  "elsewhen",
  "end",
  "annotation",
  "redeclare",
  "replaceable",
  "constrainedby",
  "each",
  "final",
  "inner",
  "outer",
  "encapsulated",
  "partial",
  "pure",
  "impure",
  "return",
  "break",
  "and",
  "or",
  "not",
  "part",
  "def",
  "port",
  "attribute",
  "item",
  "action",
  "state",
  "calc",
  "requirement",
  "constraint",
  "connection",
  "interface",
  "doc",
]);

const MODELICA_TYPES = new Set([
  "Real",
  "Integer",
  "Boolean",
  "String",
  "StateSelect",
  "ExternalObject",
  "true",
  "false",
  "time",
]);

const MODELICA_BUILTINS = new Set([
  "connect",
  "der",
  "pre",
  "edge",
  "change",
  "reinit",
  "sample",
  "smooth",
  "noEvent",
  "terminal",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "sqrt",
  "exp",
  "log",
  "log10",
  "abs",
  "sign",
  "min",
  "max",
  "sum",
  "product",
  "zeros",
  "ones",
  "fill",
  "identity",
  "diagonal",
  "transpose",
  "symmetric",
  "cross",
  "skew",
  "size",
  "ndims",
  " scalar",
  "vector",
  "matrix",
  "array",
]);

const TYPESCRIPT_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "export",
  "import",
  "from",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "break",
  "continue",
  "class",
  "interface",
  "type",
  "enum",
  "new",
  "as",
  "typeof",
  "readonly",
  "static",
  "public",
  "private",
  "protected",
  "async",
  "await",
  "try",
  "catch",
  "throw",
  "null",
  "undefined",
  "true",
  "false",
  "this",
]);

const TYPESCRIPT_TYPES = new Set([
  "i8",
  "i16",
  "i32",
  "i64",
  "u8",
  "u16",
  "u32",
  "u64",
  "f32",
  "f64",
  "usize",
  "isize",
  "bool",
  "void",
  "number",
  "string",
  "boolean",
  "any",
  "unknown",
  "never",
]);

const TYPESCRIPT_BUILTINS = new Set([
  "Math",
  "load",
  "store",
  "isNaN",
  "isFinite",
  "round",
  "floor",
  "ceil",
  "sqrt",
  "abs",
  "min",
  "max",
  "sin",
  "cos",
  "tan",
  "exp",
  "log",
  "pow",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
]);

const FORTRAN_ADAMS_KEYWORDS = new Set([
  "ADAMS",
  "PART",
  "MARKER",
  "JOINT",
  "SPRINGDAMPER",
  "BUSHING",
  "FORCE",
  "MOTION",
  "VARIABLE",
  "ACCGRAV",
  "SIMULATE",
  "GROUND",
  "REVOLUTE",
  "SPHERICAL",
  "UNIVERSAL",
  "TRANSLATIONAL",
  "FUNCTION",
  "SUBROUTINE",
  "PROGRAM",
  "END",
  "IF",
  "THEN",
  "ELSE",
  "DO",
  "REAL",
  "INTEGER",
  "DOUBLE",
  "PRECISION",
]);

const SPICE_KEYWORDS = new Set([
  ".subckt",
  ".ends",
  ".model",
  ".param",
  ".tran",
  ".ac",
  ".dc",
  ".op",
  ".end",
  ".include",
  ".lib",
  ".ic",
  ".nodeset",
  ".meas",
  ".step",
]);

const HASH_KEYWORDS = new Set([
  "def",
  "class",
  "return",
  "if",
  "elif",
  "else",
  "for",
  "while",
  "import",
  "from",
  "as",
  "in",
  "and",
  "or",
  "not",
  "true",
  "false",
  "True",
  "False",
  "None",
  "set",
  "parameter",
  "variable",
  "equation",
  "solve",
  "minimize",
  "maximize",
]);

type CodeSyntaxFamily = "typescript" | "fortran-adams" | "spice" | "hash" | "xml" | "dash" | "modelica";

function detectSyntaxFamily(sourceFile?: string | null): CodeSyntaxFamily {
  if (!sourceFile) return "modelica";
  const clean = sourceFile.split("#")[0]?.trim().toLowerCase() ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return "modelica";
  const ext = clean.slice(dot);
  if ([".ts", ".tsx", ".js", ".jsx", ".as", ".c", ".h", ".cpp", ".hpp"].includes(ext)) return "typescript";
  if ([".adm", ".acf", ".cmd", ".f", ".f90", ".for"].includes(ext)) return "fortran-adams";
  if ([".sp", ".cir", ".lib", ".inc"].includes(ext)) return "spice";
  if ([".py", ".yaml", ".yml", ".mod", ".su2"].includes(ext)) return "hash";
  if ([".xml", ".pscx", ".urdf", ".sbml", ".arxml", ".reqif", ".ssd", ".sedml", ".owl"].includes(ext)) return "xml";
  if ([".vhd", ".vhdl", ".sql"].includes(ext)) return "dash";
  return "modelica";
}

function getTokenRegexForFamily(family: CodeSyntaxFamily): RegExp {
  switch (family) {
    case "fortran-adams":
      return /(!.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?(?:[eEdD][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    case "spice":
      return /(\*.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\.[A-Za-z_][A-Za-z0-9_]*|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    case "hash":
      return /(#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    case "xml":
      return /(<!--[\s\S]*?-->|<\/?[A-Za-z_:][A-Za-z0-9_.:-]*|\b[A-Za-z_:][A-Za-z0-9_.:-]*(?=\s*=)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
    case "dash":
      return /(--.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    default:
      return /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  }
}

function highlightCodeLine(line: string, family: CodeSyntaxFamily = "modelica"): React.ReactNode[] {
  if (!line) return [" "];
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const tokenRegex = getTokenRegexForFamily(family);
  tokenRegex.lastIndex = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${match.index}-${token}`;

    const isComment =
      token.startsWith("//") ||
      token.startsWith("/*") ||
      token.startsWith("<!--") ||
      (family === "fortran-adams" && token.startsWith("!")) ||
      (family === "spice" && token.startsWith("*")) ||
      (family === "hash" && token.startsWith("#")) ||
      (family === "dash" && token.startsWith("--"));

    if (isComment) {
      nodes.push(
        <span key={key} style={{ color: "var(--color-text-muted)", fontStyle: "italic" }}>
          {token}
        </span>,
      );
    } else if (token.startsWith('"') || token.startsWith("'")) {
      nodes.push(
        <span key={key} style={{ color: "var(--color-accent-emerald, #10b981)" }}>
          {token}
        </span>,
      );
    } else if (/^\d/.test(token)) {
      nodes.push(
        <span key={key} style={{ color: "var(--color-accent-amber, #f59e0b)" }}>
          {token}
        </span>,
      );
    } else if (
      (family === "typescript" && TYPESCRIPT_KEYWORDS.has(token)) ||
      (family === "fortran-adams" && FORTRAN_ADAMS_KEYWORDS.has(token.toUpperCase())) ||
      (family === "spice" && SPICE_KEYWORDS.has(token.toLowerCase())) ||
      (family === "hash" && HASH_KEYWORDS.has(token)) ||
      (family === "xml" && token.startsWith("<")) ||
      ((family === "modelica" || family === "dash") && MODELICA_KEYWORDS.has(token))
    ) {
      nodes.push(
        <span key={key} style={{ color: "var(--color-accent-purple, #8b5cf6)", fontWeight: 600 }}>
          {token}
        </span>,
      );
    } else if (
      (family === "typescript" && TYPESCRIPT_TYPES.has(token)) ||
      (family === "xml" && !token.startsWith("<")) ||
      ((family === "modelica" || family === "dash") && MODELICA_TYPES.has(token))
    ) {
      nodes.push(
        <span key={key} style={{ color: "var(--color-accent-cyan, #06b6d4)", fontWeight: 500 }}>
          {token}
        </span>,
      );
    } else if (
      (family === "typescript" && TYPESCRIPT_BUILTINS.has(token)) ||
      ((family === "modelica" || family === "dash") && MODELICA_BUILTINS.has(token))
    ) {
      nodes.push(
        <span key={key} style={{ color: "var(--color-accent-blue, #3b82f6)" }}>
          {token}
        </span>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }

  return nodes;
}

const HighlightedCodeView: React.FC<{ code: string; sourceFile?: string | null | undefined }> = ({
  code,
  sourceFile,
}) => {
  const lines = useMemo(() => code.replace(/\r\n/g, "\n").split("\n"), [code]);
  const family = useMemo(() => detectSyntaxFamily(sourceFile), [sourceFile]);

  return (
    <CodeBlockPre style={{ padding: "12px 0" }}>
      <code style={{ display: "block" }}>
        {lines.map((line, idx) => (
          <div
            key={idx}
            style={{
              display: "flex",
              alignItems: "baseline",
              padding: "0 20px 0 12px",
              minHeight: "20.5px",
            }}
          >
            <span
              style={{
                userSelect: "none",
                WebkitUserSelect: "none",
                minWidth: 34,
                paddingRight: 16,
                textAlign: "right",
                color: "var(--color-text-tertiary, var(--color-text-muted))",
                opacity: 0.55,
                fontSize: 11.5,
                flexShrink: 0,
              }}
            >
              {idx + 1}
            </span>
            <span style={{ flex: 1, whiteSpace: "pre" }}>{highlightCodeLine(line, family)}</span>
          </div>
        ))}
      </code>
    </CodeBlockPre>
  );
};

export interface ClassEquationsTabProps {
  equations: string[];
  className?: string | undefined;
  libraryName?: string | undefined;
  version?: string | undefined;
  components?:
    | {
        component_name: string;
        type_name: string;
        variability?: string | null | undefined;
        causality?: string | null | undefined;
        modifiers?: { modifier_name: string; modifier_value: string | null }[] | undefined;
      }[]
    | undefined;
  cls?:
    | {
        sourceCode?: string | null | undefined;
        components?:
          | {
              component_name: string;
              type_name: string;
              variability?: string | null | undefined;
              causality?: string | null | undefined;
              modifiers?: { modifier_name: string; modifier_value: string | null }[] | undefined;
            }[]
          | undefined;
      }
    | null
    | undefined;
}

function inferEditorLangFromSourceFile(sourceFile?: string | null): string {
  const family = detectSyntaxFamily(sourceFile);
  if (family === "typescript") {
    const clean = (sourceFile || "").split("#")[0]?.trim().toLowerCase() ?? "";
    if (clean.endsWith(".c") || clean.endsWith(".h") || clean.endsWith(".cpp") || clean.endsWith(".hpp")) {
      return "c";
    }
    return "typescript";
  }
  const clean = (sourceFile || "").split("#")[0]?.trim().toLowerCase() ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot >= 0) {
    const ext = clean.slice(dot);
    if (ext === ".adm" || ext === ".acf" || ext === ".cmd") return "adams";
    if (ext === ".f" || ext === ".f90" || ext === ".for") return "fortran";
    if (ext === ".sp" || ext === ".cir" || ext === ".lib" || ext === ".inc") return "spice";
    if (ext === ".sysml" || ext === ".kerml") return "sysml2";
    if (ext === ".spck") return "simpack";
    if (ext === ".urdf") return "urdf";
    if (ext === ".sbml") return "sbml";
    if (ext === ".pscx") return "pscad";
    if (ext === ".ssd") return "ssp";
    if (ext === ".arxml") return "autosar";
    if (ext === ".reqif") return "reqif";
    if (ext === ".owl") return "owl2";
    if (ext === ".mod") return "ampl";
    if (ext === ".su2") return "cfd";
  }
  return "modelica";
}

function buildOpenInEditorTarget(params: {
  libraryName?: string | undefined;
  version?: string | undefined;
  className: string;
  sourceFile?: string | null | undefined;
  sourceCode: string;
  defaultLang?: string | undefined;
}): {
  to: string;
  state: {
    code: string;
    title: string;
    language: string;
    fileName?: string | undefined;
    libraryName?: string | undefined;
    version?: string | undefined;
    className?: string | undefined;
  };
} {
  const cleanFile = params.sourceFile ? params.sourceFile.split("#")[0] || params.sourceFile : undefined;
  const language = params.defaultLang ?? inferEditorLangFromSourceFile(params.sourceFile);

  if (params.libraryName && params.version) {
    const search = new URLSearchParams();
    search.set("library", params.libraryName);
    search.set("version", params.version);
    search.set("class", params.className);
    if (params.sourceFile) {
      search.set("file", params.sourceFile);
    }
    search.set("lang", language);
    return {
      to: `/editor?${search.toString()}`,
      state: {
        code: params.sourceCode,
        title: params.className,
        language,
        fileName: cleanFile,
        libraryName: params.libraryName,
        version: params.version,
        className: params.className,
      },
    };
  }

  return {
    to: `/editor?source=${encodeURIComponent(params.sourceCode)}&title=${encodeURIComponent(params.className)}&lang=${encodeURIComponent(language)}`,
    state: {
      code: params.sourceCode,
      title: params.className,
      language,
      fileName: cleanFile,
    },
  };
}

export const ClassEquationsTab: React.FC<ClassEquationsTabProps> = ({
  equations,
  className,
  libraryName,
  version,
  components,
  cls,
}) => {
  const hasEditor = useFeatureFlag("modelscript_editor");
  const [copiedEquations, setCopiedEquations] = useState(false);
  const equationsText = useMemo(() => equations.join("\n"), [equations]);

  const handleCopyEquations = () => {
    if (equations.length === 0) return;
    void navigator.clipboard.writeText(equationsText);
    setCopiedEquations(true);
    setTimeout(() => setCopiedEquations(false), 2000);
  };

  const editorSnippet = useMemo(() => {
    if (cls?.sourceCode && cls.sourceCode.trim().length > 0) {
      return cls.sourceCode;
    }
    const shortName = className ? className.split(".").pop() || "Model" : "Model";
    const resolvedComponents = components ?? cls?.components ?? [];
    let declLines: string[] = [];

    if (resolvedComponents.length > 0) {
      declLines = resolvedComponents.map((comp) => {
        const prefix = [comp.variability, comp.causality, comp.type_name, comp.component_name]
          .filter(Boolean)
          .join(" ");
        return `  ${prefix};`;
      });
    } else {
      const stateVars = new Set<string>();
      const loopVars = new Set<string>();
      const inferredVars = new Set<string>();

      for (const rawEq of equations) {
        const cleaned = rawEq
          .replace(/\/\/.*$/gm, "")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/"(?:\\.|[^"\\])*"/g, "");

        const derRegex = /\bder\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g;
        let derMatch: RegExpExecArray | null;
        while ((derMatch = derRegex.exec(cleaned)) !== null) {
          if (derMatch[1]) stateVars.add(derMatch[1]);
        }

        const forRegex = /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b/g;
        let forMatch: RegExpExecArray | null;
        while ((forMatch = forRegex.exec(cleaned)) !== null) {
          if (forMatch[1]) loopVars.add(forMatch[1]);
        }

        const idRegex = /(^|[^.\w])([A-Za-z_][A-Za-z0-9_]*)(\s*[.(])?/g;
        let idMatch: RegExpExecArray | null;
        while ((idMatch = idRegex.exec(cleaned)) !== null) {
          const ident = idMatch[2];
          const suffix = idMatch[3]?.trim();
          if (!ident || suffix === "(" || suffix === ".") continue;
          if (
            MODELICA_KEYWORDS.has(ident) ||
            MODELICA_TYPES.has(ident) ||
            MODELICA_BUILTINS.has(ident) ||
            MODELICA_BUILTINS.has(` ${ident}`) ||
            loopVars.has(ident)
          ) {
            continue;
          }
          inferredVars.add(ident);
        }
      }

      if (inferredVars.size > 0) {
        declLines = Array.from(inferredVars).map((v) =>
          stateVars.has(v) ? `  Real ${v}(start = 0.0);` : `  Real ${v};`,
        );
      } else {
        declLines = ["  // Variable & component declarations"];
      }
    }

    const declBlock = declLines.join("\n");
    const body = equations.map((eq) => `  ${eq.endsWith(";") ? eq : `${eq};`}`).join("\n");
    return `model ${shortName}\n${declBlock}\nequation\n${body}\nend ${shortName};\n`;
  }, [equations, className, components, cls]);

  return (
    <JavadocSection>
      <SectionTitle as="h3">
        <WorkflowIcon size={14} /> Equations &amp; Connections ({equations.length})
      </SectionTitle>
      {equations.length > 0 ? (
        <CodeBlockWrap>
          <CodeBlockHeader>
            <Box display="flex" alignItems="center" gap="8px">
              <Text style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-muted)" }}>
                Declarative Equation &amp; Connect Clauses
              </Text>
              <Label variant="secondary" style={{ fontSize: 11 }}>
                {equations.length} {equations.length === 1 ? "equation" : "equations"}
              </Label>
            </Box>
            <Box display="flex" alignItems="center" gap="6px">
              {hasEditor &&
                (() => {
                  const target = buildOpenInEditorTarget({
                    libraryName,
                    version,
                    className: className || "Equations",
                    sourceCode: editorSnippet,
                    defaultLang: "modelica",
                  });
                  return (
                    <Button
                      as={Link}
                      to={target.to}
                      state={target.state}
                      size="small"
                      variant="invisible"
                      leadingVisual={PlayIcon}
                      style={{ textDecoration: "none" }}
                    >
                      Open in ModelScript
                    </Button>
                  );
                })()}
              <Button
                size="small"
                variant="invisible"
                leadingVisual={copiedEquations ? CheckIcon : CopyIcon}
                onClick={handleCopyEquations}
              >
                {copiedEquations ? "Copied" : "Copy"}
              </Button>
            </Box>
          </CodeBlockHeader>
          <HighlightedCodeView code={equationsText} sourceFile="equations.mo" />
        </CodeBlockWrap>
      ) : (
        <GlassCard>
          <Text style={{ color: "var(--color-text-muted)", fontStyle: "italic" }}>
            No top-level equations or connect clauses declared directly in this class.
          </Text>
        </GlassCard>
      )}
    </JavadocSection>
  );
};

export interface ClassSourceTabProps {
  sourceCode: string | null | undefined;
  sourceFile?: string | null | undefined;
  className: string;
  libraryName?: string | undefined;
  version?: string | undefined;
}

export const ClassSourceTab: React.FC<ClassSourceTabProps> = ({
  sourceCode,
  sourceFile,
  className,
  libraryName,
  version,
}) => {
  const hasEditor = useFeatureFlag("modelscript_editor");
  const [copiedSource, setCopiedSource] = useState(false);

  const handleCopySource = () => {
    if (!sourceCode) return;
    void navigator.clipboard.writeText(sourceCode);
    setCopiedSource(true);
    setTimeout(() => setCopiedSource(false), 2000);
  };

  const editorTarget = useMemo(() => {
    if (!sourceCode) return null;
    return buildOpenInEditorTarget({
      libraryName,
      version,
      className,
      sourceFile,
      sourceCode,
    });
  }, [libraryName, version, className, sourceFile, sourceCode]);

  return (
    <JavadocSection>
      <SectionTitle as="h3">
        <FileCodeIcon size={14} /> Class Definition Source
      </SectionTitle>
      {sourceCode ? (
        <CodeBlockWrap>
          <CodeBlockHeader>
            <Box display="flex" alignItems="center" gap="8px">
              <CodeIcon size={14} />
              <Text
                style={{
                  fontSize: 12,
                  fontFamily: "var(--font-mono, monospace)",
                  color: "var(--color-text-heading)",
                }}
              >
                {sourceFile || className}
              </Text>
            </Box>
            <Box display="flex" alignItems="center" gap="6px">
              {hasEditor && editorTarget && (
                <Button
                  as={Link}
                  to={editorTarget.to}
                  state={editorTarget.state}
                  size="small"
                  variant="invisible"
                  leadingVisual={PlayIcon}
                  style={{ textDecoration: "none" }}
                >
                  Open in ModelScript
                </Button>
              )}
              <Button
                size="small"
                variant="invisible"
                leadingVisual={copiedSource ? CheckIcon : CopyIcon}
                onClick={handleCopySource}
              >
                {copiedSource ? "Copied" : "Copy"}
              </Button>
            </Box>
          </CodeBlockHeader>
          <HighlightedCodeView code={sourceCode} sourceFile={sourceFile} />
        </CodeBlockWrap>
      ) : (
        <GlassCard>
          <Text style={{ color: "var(--color-text-muted)", fontStyle: "italic" }}>
            Source code is not available for this class.
          </Text>
        </GlassCard>
      )}
    </JavadocSection>
  );
};
