// SPDX-License-Identifier: AGPL-3.0-or-later

import monarchGrammarsJson from "../data/monarch-grammars.generated.json";
import {
  getCodeActionsDocsLsp,
  getCompletionDocsLsp,
  getDefinitionDocsLsp,
  getHoverDocsLsp,
  getSemanticTokensDocsLsp,
  getSemanticTokensRangeDocsLsp,
  onDocsLspSemanticTokensRefresh,
  type LspDiagnostic,
} from "./docs-lsp-client.js";

interface GeneratedMonarchSpec {
  keywords: string[];
  types: string[];
  lineComments: string[];
  blockComment?: string[];
}

const GENERATED_MONARCH_SPECS = monarchGrammarsJson as Record<string, GeneratedMonarchSpec>;

export interface SandboxMonacoHandle {
  switchTab(uri: string, code: string, langSlug: string, readOnly?: boolean): void;
  setReadOnly(readOnly: boolean): void;
  setValue(nextCode: string): void;
  setValueForUri(uri: string, nextCode: string, langSlug?: string): void;
  setLanguage(langSlug: string): void;
  setDiagnostics(uri: string, diagnostics: LspDiagnostic[]): void;
  removeModel(uri: string): void;
  refreshSemanticTokens(): void;
  setTheme(isDark: boolean): void;
  revealRange(startLine: number, startCharacter: number, endLine?: number, endCharacter?: number): void;
  undo(): void;
  redo(): void;
  focus(): void;
  layout(): void;
  dispose(): void;
}

export interface MountSandboxMonacoOptions {
  container: HTMLElement;
  initialUri: string;
  initialCode: string;
  langSlug: string;
  isDark: boolean;
  readOnly?: boolean;
  onChange: (nextCode: string) => void;
  onPaste?: (pastedText: string) => void;
  onQuickFixApplied?: () => void;
  onSemanticTokensLoadingChange?: (loading: boolean) => void;
}

const XML_DIALECTS = new Set([
  "urdf",
  "reqif",
  "autosar",
  "ssp",
  "sbml",
  "cellml",
  "sbol",
  "sedml",
  "opensim",
  "febio",
  "automationml",
  "opendrive",
  "openscenario",
  "pscad",
  "cgmes",
  "scl",
  "waterml",
  "three-mf",
  "jsbsim",
  "magicdraw",
  "dexpi",
  "batchml",
  "dwsim",
  "thermoml",
  "pharmml",
  "physicell",
  "citygml",
  "tei",
  "mei",
  "musicxml",
  "elan",
  "mods",
  "eac-cpf",
  "ead3",
]);

const JSON_DIALECTS = new Set(["cobra", "autoprotocol", "allotrope", "iiif", "lpf", "cldf", "optical", "fiber"]);

function mapSlugToMonacoLang(slug: string): string {
  const s = slug.toLowerCase();
  if (s === "modelica") return "msx-modelica";
  if (s === "sysml2" || s === "sysml") return "msx-sysml";
  if (s === "spice") return "msx-spice";
  if (s === "modelscript") return "msx-modelscript";
  if (s === "ampl") return "msx-ampl";
  if (s === "fortran") return "msx-fortran";
  if (s === "scad") return "msx-scad";
  if (s === "fea") return "msx-fea";
  if (s === "cfd") return "msx-cfd";
  if (s === "step") return "msx-step";
  if (s === "ifc" || s === "ifcspf") return "msx-ifc";
  if (s === "qif") return "msx-qif";
  if (s === "pypsa") return "msx-pypsa";
  if (s === "dnp3") return "msx-dnp3";
  if (s === "oneliner") return "msx-oneliner";
  if (s === "sel") return "msx-sel";
  if (s === "c37118") return "msx-c37118";
  if (s === "cyme") return "msx-cyme";
  if (XML_DIALECTS.has(s)) return "xml";
  if (JSON_DIALECTS.has(s)) return "json";
  if (s === "c" || s === "verilog-a") return "c";
  if (s === "cantera") return "yaml";
  if (s === "epanet" || s === "swmm" || s === "ibis") return "ini";
  if (s === "plcopen") return "pascal";
  if (s in GENERATED_MONARCH_SPECS) return `msx-${s}`;
  return "msx-polyglot";
}

// Must match packages/lsp/src/providers/semanticTokensProvider.ts
const LSP_SEMANTIC_TOKEN_TYPES = [
  "keyword",
  "type",
  "class",
  "variable",
  "parameter",
  "function",
  "string",
  "number",
  "operator",
  "comment",
  "namespace",
  "enumMember",
  "property",
  "macro",
];
const LSP_SEMANTIC_TOKEN_MODIFIERS = ["declaration", "readonly"];

let sandboxMonacoPromise: Promise<typeof import("monaco-editor")> | null = null;
let themesRegistered = false;
const registeredLanguages = new Set<string>();
let semanticEmitter: import("monaco-editor").Emitter<void> | null = null;
let semanticLegend: import("monaco-editor").languages.SemanticTokensLegend | null = null;

// Active diagnostics cache per URI for hover & code-action enrichment
const diagnosticsCache = new Map<string, LspDiagnostic[]>();
const semanticTokensRefreshers = new Set<() => void>();
const semanticLoadingListeners = new Set<(loading: boolean) => void>();
let inFlightSemanticTokenRequests = 0;

function beginSemanticTokenRequest(): void {
  inFlightSemanticTokenRequests++;
  if (inFlightSemanticTokenRequests === 1) {
    for (const listener of semanticLoadingListeners) {
      listener(true);
    }
  }
}

function endSemanticTokenRequest(): void {
  inFlightSemanticTokenRequests = Math.max(0, inFlightSemanticTokenRequests - 1);
  if (inFlightSemanticTokenRequests === 0) {
    for (const listener of semanticLoadingListeners) {
      listener(false);
    }
  }
}

function registerMonarchForLang(monaco: typeof import("monaco-editor"), langId: string): void {
  if (langId === "msx-modelica") {
    monaco.languages.setMonarchTokensProvider("msx-modelica", {
      keywords: [
        "model",
        "end",
        "package",
        "class",
        "record",
        "block",
        "connector",
        "function",
        "type",
        "partial",
        "replaceable",
        "redeclare",
        "extends",
        "import",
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
        "public",
        "protected",
        "annotation",
        "connect",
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
        "and",
        "or",
        "not",
        "true",
        "false",
      ],
      typeKeywords: ["Real", "Integer", "Boolean", "String", "Natural"],
      builtins: [
        "der",
        "abs",
        "sin",
        "cos",
        "tan",
        "sqrt",
        "exp",
        "log",
        "min",
        "max",
        "pre",
        "edge",
        "sample",
        "time",
      ],
      tokenizer: {
        root: [
          [/\/\/.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /[a-zA-Z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@builtins": "function",
                "@default": "identifier",
              },
            },
          ],
          [/[=+\-*/^<>!]=?|:=|\.\./, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-sysml") {
    monaco.languages.setMonarchTokensProvider("msx-sysml", {
      keywords: [
        "package",
        "part",
        "def",
        "attribute",
        "port",
        "item",
        "action",
        "state",
        "requirement",
        "constraint",
        "connection",
        "connect",
        "to",
        "from",
        "import",
        "private",
        "public",
        "in",
        "out",
        "inout",
        "ref",
        "abstract",
        "specializes",
        "redefines",
        "subsets",
        "satisfy",
        "verify",
        "bind",
        "flow",
        "doc",
        "comment",
        "about",
      ],
      typeKeywords: ["Real", "Integer", "Boolean", "String", "ScalarValues"],
      tokenizer: {
        root: [
          [/\/\/.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /[a-zA-Z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/::|:>|->|=|[=+\-*/<>!]+/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-spice") {
    monaco.languages.setMonarchTokensProvider("msx-spice", {
      ignoreCase: true,
      keywords: [
        ".param",
        ".model",
        ".subckt",
        ".ends",
        ".tran",
        ".ac",
        ".dc",
        ".op",
        ".include",
        ".lib",
        ".end",
        ".ic",
        ".nodeset",
        ".meas",
        ".measure",
        ".step",
        ".temp",
        ".options",
        ".plot",
        ".print",
      ],
      tokenizer: {
        root: [
          [/^\s*\*.*$/, "comment"],
          [/;.*$/, "comment"],
          [/@\w+/, "annotation"],
          [/\.[a-zA-Z_]\w*/, { cases: { "@keywords": "keyword", "@default": "keyword" } }],
          [/"([^"\\]|\\.)*"/, "string"],
          [/\d+(\.\d+)?([eE][+-]?\d+)?(meg|mil|k|m|u|n|p|f|g|t)?\b/i, "number"],
          [/^[VRCLMQDXJEBGHK]\w*/i, "type"],
          [/[a-zA-Z_]\w*/, "identifier"],
          [/[=+\-*/<>]/, "operator"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-modelscript") {
    monaco.languages.setMonarchTokensProvider("msx-modelscript", {
      keywords: [
        "system",
        "model",
        "component",
        "entity",
        "port",
        "signal",
        "param",
        "let",
        "var",
        "const",
        "equation",
        "constraint",
        "contract",
        "requires",
        "ensures",
        "invariant",
        "connect",
        "import",
        "export",
        "end",
        "if",
        "else",
        "for",
        "in",
        "return",
      ],
      typeKeywords: ["Real", "Int", "Bool", "String", "Vec", "Mat"],
      tokenizer: {
        root: [
          [/\/\/.*$/, "comment"],
          [/#.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /[a-zA-Z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/[=+\-*/^<>!]=?|->|<->/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-ampl") {
    monaco.languages.setMonarchTokensProvider("msx-ampl", {
      keywords: [
        "set",
        "param",
        "var",
        "minimize",
        "maximize",
        "subject",
        "to",
        "s.t.",
        "in",
        "sum",
        "prod",
        "if",
        "then",
        "else",
        "binary",
        "integer",
        "solve",
        "data",
        "model",
        "let",
        "display",
      ],
      tokenizer: {
        root: [
          [/#.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [/[a-zA-Z_]\w*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
          [/[=+\-*/^<>!]=?|:=/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-polyglot") {
    monaco.languages.setMonarchTokensProvider("msx-polyglot", {
      tokenizer: {
        root: [
          [/\/\/.*$|#.*$|%.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /\b(model|end|package|module|function|class|struct|param|parameter|var|let|const|if|else|for|while|return|import|export|connect|equation)\b/,
            "keyword",
          ],
          [/\b(Real|Integer|Boolean|String|double|float|int|bool|void)\b/, "type"],
          [/[a-zA-Z_]\w*/, "identifier"],
          [/[=+\-*/^<>!]=?/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-fortran") {
    monaco.languages.setMonarchTokensProvider("msx-fortran", {
      ignoreCase: true,
      tokenizer: {
        root: [
          [/!.*$/, "comment"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/\d+(\.\d+)?([eEdD][+-]?\d+)?/, "number"],
          [
            /\b(program|end|subroutine|function|module|use|implicit|none|intent|in|out|inout|if|then|else|elseif|endif|do|enddo|while|call|return|contains|interface|parameter|allocatable|dimension|pure|elemental)\b/,
            "keyword",
          ],
          [/\b(real|integer|double|precision|logical|character|complex)\b/, "type"],
          [/[a-zA-Z_]\w*/, "identifier"],
          [/\/\/|==|\/=|<=|>=|[=+\-*/<>]/, "operator"],
          [/[{}()[\],.:;]/, "delimiter"],
        ],
      },
    });
    return;
  }

  if (
    langId === "msx-scad" ||
    langId === "msx-fea" ||
    langId === "msx-cfd" ||
    langId === "msx-step" ||
    langId === "msx-ifc"
  ) {
    monaco.languages.setMonarchTokensProvider(langId, {
      tokenizer: {
        root: [
          [/\/\/.*$|\*\*.*$|%.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/^\*[A-Z_][A-Z0-9_]*/, "keyword"],
          [/#\d+/, "variable"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/\d+(\.\d+)?([eEdD][+-]?\d+)?/, "number"],
          [
            /\b(ISO-10303-21|HEADER|DATA|ENDSEC|END-ISO-10303-21|module|function|union|difference|intersection|translate|rotate|cube|sphere|cylinder|if|else|for|let|true|false)\b/,
            "keyword",
          ],
          [/\b[A-Z][A-Z0-9_]{2,}\b(?=\s*\()/, "type"],
          [/[a-zA-Z_]\w*/, "identifier"],
          [/[=+\-*/^<>!]=?/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-qif") {
    monaco.languages.setMonarchTokensProvider("msx-qif", {
      keywords: ["QIF", "FEATURE", "DATUM", "CHARACTERISTIC", "STEP", "ACTUAL", "RULE", "DEVICE", "DRF", "COMPOSITE"],
      typeKeywords: [
        "Plane",
        "Cylinder",
        "Circle",
        "Cone",
        "Sphere",
        "Slot",
        "Point",
        "Position",
        "Perpendicularity",
        "Parallelism",
        "Concentricity",
        "Flatness",
        "Cylindricity",
        "Circularity",
        "TotalRunout",
        "CircularRunout",
        "ProfileOfSurface",
        "ProfileOfLine",
        "MMC",
        "LMC",
        "RFS",
        "PASS",
        "FAIL",
        "MARGINAL",
        "CMM",
      ],
      tokenizer: {
        root: [
          [/\/\/.*$/, "comment"],
          [/#.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/\b[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}\b/, "string"],
          [/\b\d+(\.\d+)?([eEdD][+-]?\d+)?\b/, "number"],
          [
            /[A-Za-z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/[=+\-*/<>!]/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
    return;
  }

  const xmlQualifiedName = /(?:[\w.-]+:)?[\w.-]+/;
  const blockCommentRules: import("monaco-editor").languages.IMonarchLanguageRule[] = [
    [/[^/*]+/, "comment"],
    [/\*\//, "comment", "@pop"],
    [/[/*]/, "comment"],
  ];
  const xmlCommentRules: import("monaco-editor").languages.IMonarchLanguageRule[] = [
    [/[^<-]+/, "comment"],
    [/-->/, "comment", "@pop"],
    [/[<-]/, "comment"],
  ];
  const xmlTagRules: import("monaco-editor").languages.IMonarchLanguageRule[] = [
    [/[ \t\r\n]+/, ""],
    [/(@qualifiedName)(\s*=\s*)("[^"]*"|'[^']*')/, ["attribute.name", "", "attribute.value"]],
    [/(@qualifiedName)(\s*=\s*)("[^">?/]*|'[^'>?/]*)(?=[?/]>)/, ["attribute.name", "", "attribute.value"]],
    [/(@qualifiedName)(\s*=\s*)("[^">]*|'[^'>]*)/, ["attribute.name", "", "attribute.value"]],
    [/@qualifiedName/, "attribute.name"],
    [/\?>/, { token: "delimiter", next: "@pop" }],
    [/(\/)(>)/, [{ token: "tag" }, { token: "delimiter", next: "@pop" }]],
    [/>/, { token: "delimiter", next: "@pop" }],
  ];

  if (langId === "xml") {
    monaco.languages.setLanguageConfiguration("xml", {
      comments: { blockComment: ["<!--", "-->"] },
      brackets: [["<", ">"]],
      autoClosingPairs: [
        { open: "<", close: ">" },
        { open: "'", close: "'" },
        { open: '"', close: '"' },
      ],
    });
    monaco.languages.setMonarchTokensProvider("xml", {
      ignoreCase: true,
      qualifiedName: xmlQualifiedName,
      tokenizer: {
        root: [
          [/[^<&]+/, ""],
          [/[ \t\r\n]+/, ""],
          [/<!--/, "comment", "@xmlComment"],
          [/(<)(@qualifiedName)/, [{ token: "delimiter" }, { token: "tag", next: "@xmlTag" }]],
          [/(<\/)(@qualifiedName)(\s*)(>)/, [{ token: "delimiter" }, { token: "tag" }, "", { token: "delimiter" }]],
          [/(<\?)(@qualifiedName)/, [{ token: "delimiter" }, { token: "metatag", next: "@xmlTag" }]],
          [/(<!)(@qualifiedName)/, [{ token: "delimiter" }, { token: "metatag", next: "@xmlTag" }]],
          [/<!\[CDATA\[/, { token: "delimiter.cdata", next: "@cdata" }],
          [/&\w+;/, "string.escape"],
        ],
        cdata: [
          [/[^\]]+/, ""],
          [/\]\]>/, { token: "delimiter.cdata", next: "@pop" }],
          [/\]/, ""],
        ],
        xmlTag: xmlTagRules,
        xmlComment: xmlCommentRules,
      },
    });
    return;
  }

  if (langId === "json") {
    monaco.languages.setLanguageConfiguration("json", {
      brackets: [
        ["{", "}"],
        ["[", "]"],
      ],
      autoClosingPairs: [
        { open: "{", close: "}" },
        { open: "[", close: "]" },
        { open: '"', close: '"' },
      ],
    });
    monaco.languages.setMonarchTokensProvider("json", {
      tokenizer: {
        root: [
          [/[ \t\r\n]+/, ""],
          [/\/\/.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/"([^"\\]|\\.)*"(?=\s*:)/, "string.key.json"],
          [/"([^"\\]|\\.)*"/, "string.value.json"],
          [/\b(true|false|null)\b/, "keyword.json"],
          [/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/, "number"],
          [/[{}[\],:]/, "delimiter"],
        ],
        comment: blockCommentRules,
      },
    });
    return;
  }

  if (langId === "msx-pypsa") {
    monaco.languages.setMonarchTokensProvider("msx-pypsa", {
      keywords: [
        "network",
        "bus",
        "generator",
        "load",
        "line",
        "link",
        "storage_unit",
        "shunt_impedance",
        "transformer",
        "store",
        "carrier",
        "snapshots",
        "true",
        "false",
        "null",
      ],
      tokenizer: {
        root: [
          [/#.*$|\/\/.*$/, "comment"],
          [/"([^"\\]|\\.)*"(?=\s*:)/, "property"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/([a-zA-Z_]\w*)(\s*=)/, ["property", "operator"]],
          [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [/[a-zA-Z_]\w*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
          [/[=+\-*/<>!]/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-dnp3") {
    monaco.languages.setMonarchTokensProvider("msx-dnp3", {
      qualifiedName: xmlQualifiedName,
      keywords: [
        "OUTSTATION",
        "MASTER",
        "ADDRESS",
        "MASTER_ADDRESS",
        "POINT",
        "CLASS",
        "SCALE",
        "DEADBAND",
        "OFFSET",
        "UNITS",
        "MIN",
        "MAX",
        "NORMAL",
        "CROB",
        "TIMEOUT",
        "RETRIES",
        "POLL",
        "INTEGRITY",
        "UNSOLICITED",
        "true",
        "false",
        "null",
      ],
      typeKeywords: ["BI", "BO", "AI", "AO", "COUNTER", "FROZEN_COUNTER", "DI", "OCTET_STRING"],
      tokenizer: {
        root: [
          [/\/\/.*$|#.*$/, "comment"],
          [/\/\*/, "comment", "@comment"],
          [/<!--/, "comment", "@xmlComment"],
          [/(<\/)(@qualifiedName)(\s*)(>)/, [{ token: "delimiter" }, { token: "tag" }, "", { token: "delimiter" }]],
          [/(<\?)(@qualifiedName)/, [{ token: "delimiter" }, { token: "metatag", next: "@xmlTag" }]],
          [/(<)(@qualifiedName)/, [{ token: "delimiter" }, { token: "tag", next: "@xmlTag" }]],
          [/"([^"\\]|\\.)*"(?=\s*:)/, "property"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /[a-zA-Z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/[{}()[\],.;:=]/, "delimiter"],
        ],
        comment: blockCommentRules,
        xmlTag: xmlTagRules,
        xmlComment: xmlCommentRules,
      },
    });
    return;
  }

  if (langId === "msx-oneliner") {
    monaco.languages.setMonarchTokensProvider("msx-oneliner", {
      typeKeywords: [
        "IEEE_Very_Inverse",
        "IEEE_Moderately_Inverse",
        "IEEE_Extremely_Inverse",
        "IEC_Standard_Inverse",
        "IEC_Very_Inverse",
        "IEC_Extremely_Inverse",
        "true",
        "false",
        "null",
      ],
      tokenizer: {
        root: [
          [/\/\/.*$|#.*$|;.*$/, "comment"],
          [/\[[A-Za-z0-9_ \t/-]+\]/, "keyword"],
          [/"([^"\\]|\\.)*"(?=\s*:)/, "property"],
          [/([A-Za-z_]\w*)(\s*=)/, ["property", "operator"]],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [/[a-zA-Z_]\w*/, { cases: { "@typeKeywords": "type", "@default": "identifier" } }],
          [/[=+\-*/<>!]/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-sel") {
    monaco.languages.setMonarchTokensProvider("msx-sel", {
      keywords: ["GROUP", "OR", "AND", "NOT", "true", "false", "null"],
      typeKeywords: ["U1", "U2", "U3", "U4", "U5", "C1", "C2", "C3", "C4", "C5", "ABC", "ACB", "Y", "N", "ON", "OFF"],
      tokenizer: {
        root: [
          [/\/\/.*$|#.*$|^\s*\*.*$/, "comment"],
          [/^=>>?.*$/, "metatag"],
          [/\[?\s*GROUP\s+\d+\s*\]?/i, "keyword"],
          [/"([^"\\]|\\.)*"(?=\s*:)/, "property"],
          [/^(\s*)([A-Za-z0-9_]+)(\s*[=:])/, ["", "property", "operator"]],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /[a-zA-Z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/[=+\-*/<>!]/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-c37118") {
    monaco.languages.setMonarchTokensProvider("msx-c37118", {
      keywords: ["pmu", "phasor", "analog", "digital", "frame", "true", "false", "null"],
      typeKeywords: ["polar", "rectangular", "V", "I", "MW", "MVAR", "Hz", "pct", "kV", "deg", "rad"],
      tokenizer: {
        root: [
          [/#.*$|\/\/.*$/, "comment"],
          [/"([^"\\]|\\.)*"(?=\s*:)/, "property"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/, "string"],
          [/([a-zA-Z_]\w*)(\s*=)/, ["property", "operator"]],
          [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [
            /[a-zA-Z_]\w*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/[{}()[\],.;:=]/, "delimiter"],
        ],
      },
    });
    return;
  }

  if (langId === "msx-cyme") {
    monaco.languages.setMonarchTokensProvider("msx-cyme", {
      qualifiedName: xmlQualifiedName,
      typeKeywords: [
        "ABC",
        "AB",
        "BC",
        "CA",
        "OverheadLine",
        "UndergroundCable",
        "Transformer",
        "Switch",
        "Fuse",
        "OH_ACSR",
      ],
      tokenizer: {
        root: [
          [/\/\/.*$|;.*$|#.*$/, "comment"],
          [/<!--/, "comment", "@xmlComment"],
          [/(<\/)(@qualifiedName)(\s*)(>)/, [{ token: "delimiter" }, { token: "tag" }, "", { token: "delimiter" }]],
          [/(<\?)(@qualifiedName)/, [{ token: "delimiter" }, { token: "metatag", next: "@xmlTag" }]],
          [/(<)(@qualifiedName)/, [{ token: "delimiter" }, { token: "tag", next: "@xmlTag" }]],
          [/\[[A-Za-z0-9_ ]+\]/, "keyword"],
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, "number"],
          [/[a-zA-Z_]\w*/, { cases: { "@typeKeywords": "type", "@default": "identifier" } }],
          [/[{}()[\],.;:=]/, "delimiter"],
        ],
        xmlTag: xmlTagRules,
        xmlComment: xmlCommentRules,
      },
    });
    return;
  }

  if (langId.startsWith("msx-")) {
    const slug = langId.slice(4);
    const spec = GENERATED_MONARCH_SPECS[slug];
    if (!spec) return;
    const commentRules: import("monaco-editor").languages.IMonarchLanguageRule[] = [];
    for (const lc of spec.lineComments) {
      try {
        commentRules.push([new RegExp(lc), "comment"]);
      } catch {
        // skip invalid regex
      }
    }
    if (spec.blockComment?.[0] === "/*" && spec.blockComment?.[1] === "*/") {
      commentRules.push([/\/\*/, "comment", "@comment"]);
    }
    monaco.languages.setMonarchTokensProvider(langId, {
      keywords: spec.keywords,
      typeKeywords: spec.types,
      tokenizer: {
        root: [
          ...commentRules,
          [/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string"],
          [/\b0[xX][0-9a-fA-F]+\b|\b\d+(\.\d+)?([eEdD][+-]?\d+)?\b/, "number"],
          [
            /[a-zA-Z_][a-zA-Z0-9_.-]*/,
            {
              cases: {
                "@keywords": "keyword",
                "@typeKeywords": "type",
                "@default": "identifier",
              },
            },
          ],
          [/[=+\-*/^<>!]=?/, "operator"],
          [/[{}()[\],.;:]/, "delimiter"],
        ],
        comment: [
          [/[^/*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/[/*]/, "comment"],
        ],
      },
    });
  }
}

function registerThemes(monaco: typeof import("monaco-editor")): void {
  if (themesRegistered) return;
  themesRegistered = true;

  monaco.editor.defineTheme("msx-sandbox-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "569cd6" },
      { token: "type", foreground: "4ec9b0" },
      { token: "class", foreground: "4ec9b0" },
      { token: "struct", foreground: "4ec9b0" },
      { token: "interface", foreground: "4ec9b0" },
      { token: "namespace", foreground: "4ec9b0" },
      { token: "function", foreground: "dcdcaa" },
      { token: "method", foreground: "dcdcaa" },
      { token: "annotation", foreground: "dcdcaa" },
      { token: "parameter", foreground: "9cdcfe" },
      { token: "variable", foreground: "9cdcfe" },
      { token: "property", foreground: "9cdcfe" },
      { token: "enumMember", foreground: "4fc1ff" },
      { token: "macro", foreground: "569cd6" },
      { token: "identifier", foreground: "d4d4d4" },
      { token: "string", foreground: "ce9178" },
      { token: "number", foreground: "b5cea8" },
      { token: "comment", foreground: "6a9955" },
      { token: "operator", foreground: "d4d4d4" },
      { token: "delimiter", foreground: "d4d4d4" },
    ],
    colors: {
      "editor.background": "#1e1e1e",
      "editor.foreground": "#d4d4d4",
      "editorLineNumber.foreground": "#858585",
      "editorLineNumber.activeForeground": "#c6c6c6",
      "editor.lineHighlightBackground": "#2a2d2e",
      "editorGutter.background": "#1e1e1e",
    },
  });

  monaco.editor.defineTheme("msx-sandbox-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "0000ff" },
      { token: "type", foreground: "267f99" },
      { token: "class", foreground: "267f99" },
      { token: "struct", foreground: "267f99" },
      { token: "interface", foreground: "267f99" },
      { token: "namespace", foreground: "267f99" },
      { token: "function", foreground: "795e26" },
      { token: "method", foreground: "795e26" },
      { token: "annotation", foreground: "795e26" },
      { token: "parameter", foreground: "001080" },
      { token: "variable", foreground: "001080" },
      { token: "property", foreground: "001080" },
      { token: "enumMember", foreground: "0070c1" },
      { token: "macro", foreground: "0000ff" },
      { token: "identifier", foreground: "000000" },
      { token: "string", foreground: "a31515" },
      { token: "number", foreground: "098658" },
      { token: "comment", foreground: "008000" },
      { token: "operator", foreground: "000000" },
      { token: "delimiter", foreground: "000000" },
    ],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#000000",
      "editorLineNumber.foreground": "#237893",
      "editorLineNumber.activeForeground": "#0b216f",
      "editor.lineHighlightBackground": "#f3f3f3",
      "editorGutter.background": "#ffffff",
    },
  });

  semanticLegend = {
    tokenTypes: LSP_SEMANTIC_TOKEN_TYPES,
    tokenModifiers: LSP_SEMANTIC_TOKEN_MODIFIERS,
  };
  semanticEmitter = new monaco.Emitter<void>();
  semanticTokensRefreshers.add(() => semanticEmitter?.fire());
  onDocsLspSemanticTokensRefresh(() => semanticEmitter?.fire());
}

function ensureLanguageRegistered(monaco: typeof import("monaco-editor"), langId: string): void {
  if (registeredLanguages.has(langId)) return;
  registeredLanguages.add(langId);

  if (langId.startsWith("msx-")) {
    monaco.languages.register({ id: langId });
    registerMonarchForLang(monaco, langId);
  } else if ((langId === "xml" || langId === "json") && !monaco.languages.getLanguages().some((l) => l.id === langId)) {
    monaco.languages.register({ id: langId });
    registerMonarchForLang(monaco, langId);
  }

  if (semanticLegend && semanticEmitter) {
    const legend = semanticLegend;
    const emitter = semanticEmitter;
    const fetchTokens = async (
      load: () => Promise<{ resultId?: string; data: number[] } | null>,
    ): Promise<{ data: Uint32Array; resultId?: string } | null> => {
      beginSemanticTokenRequest();
      try {
        const res = await load();
        if (!res || !Array.isArray(res.data) || res.data.length === 0) return null;
        return {
          data: new Uint32Array(res.data),
          resultId: res.resultId,
        };
      } catch {
        return null;
      } finally {
        endSemanticTokenRequest();
      }
    };
    monaco.languages.registerDocumentSemanticTokensProvider(langId, {
      getLegend: () => legend,
      onDidChange: emitter.event,
      provideDocumentSemanticTokens(model) {
        return fetchTokens(() => getSemanticTokensDocsLsp(model.uri.toString()));
      },
      releaseDocumentSemanticTokens() {},
    });
    monaco.languages.registerDocumentRangeSemanticTokensProvider(langId, {
      getLegend: () => legend,
      provideDocumentRangeSemanticTokens(model, range) {
        return fetchTokens(() =>
          getSemanticTokensRangeDocsLsp(model.uri.toString(), {
            start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
            end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
          }),
        );
      },
    });
  }

  monaco.languages.registerHoverProvider(langId, {
    async provideHover(model, position) {
      const uri = model.uri.toString();
      const contents: import("monaco-editor").IMarkdownString[] = [];

      const markers = monaco.editor
        .getModelMarkers({ resource: model.uri })
        .filter(
          (m) =>
            position.lineNumber >= m.startLineNumber &&
            position.lineNumber <= m.endLineNumber &&
            position.column >= m.startColumn &&
            position.column <= m.endColumn,
        );
      for (const m of markers) {
        const sev =
          m.severity === monaco.MarkerSeverity.Error
            ? "Error"
            : m.severity === monaco.MarkerSeverity.Warning
              ? "Warning"
              : "Info";
        const codeStr = m.code ? ` \`${typeof m.code === "object" ? m.code.value : m.code}\`` : "";
        contents.push({ value: `**${sev}${codeStr}**: ${m.message}` });
      }

      try {
        const lspHover = await getHoverDocsLsp(uri, position.lineNumber - 1, position.column - 1);
        if (lspHover?.contents) {
          const raw = lspHover.contents;
          if (typeof raw === "string" && raw.trim()) {
            contents.push({ value: raw });
          } else if (raw?.value) {
            contents.push({ value: String(raw.value) });
          } else if (Array.isArray(raw)) {
            for (const item of raw) {
              const txt = typeof item === "string" ? item : item?.value;
              if (txt) contents.push({ value: String(txt) });
            }
          }
        }
      } catch {
        // Ignore transient hover errors
      }

      if (contents.length === 0) return null;
      return { contents };
    },
  });

  monaco.languages.registerCompletionItemProvider(langId, {
    triggerCharacters: [".", ":", "$", "@", "<", "/", " "],
    async provideCompletionItems(model, position) {
      try {
        const res = await getCompletionDocsLsp(model.uri.toString(), position.lineNumber - 1, position.column - 1);
        const rawItems = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
        if (rawItems.length === 0) return { suggestions: [] };

        const word = model.getWordUntilPosition(position);
        const defaultRange = new monaco.Range(
          position.lineNumber,
          word.startColumn,
          position.lineNumber,
          word.endColumn,
        );

        const suggestions: import("monaco-editor").languages.CompletionItem[] = rawItems.slice(0, 80).map((it) => {
          const itemAny = it as {
            label?: string;
            kind?: number;
            detail?: string;
            documentation?: string | { value?: string };
            insertText?: string;
            insertTextFormat?: number;
            sortText?: string;
            filterText?: string;
            textEdit?: {
              range?: { start: { line: number; character: number }; end: { line: number; character: number } };
              newText?: string;
            };
          };
          const editRange = itemAny.textEdit?.range
            ? new monaco.Range(
                itemAny.textEdit.range.start.line + 1,
                itemAny.textEdit.range.start.character + 1,
                itemAny.textEdit.range.end.line + 1,
                itemAny.textEdit.range.end.character + 1,
              )
            : defaultRange;
          return {
            label: String(itemAny.label ?? ""),
            kind: typeof itemAny.kind === "number" ? itemAny.kind : monaco.languages.CompletionItemKind.Text,
            detail: itemAny.detail ? String(itemAny.detail) : undefined,
            documentation:
              typeof itemAny.documentation === "string"
                ? itemAny.documentation
                : itemAny.documentation?.value
                  ? String(itemAny.documentation.value)
                  : undefined,
            insertText: String(itemAny.textEdit?.newText ?? itemAny.insertText ?? itemAny.label ?? ""),
            insertTextRules:
              itemAny.insertTextFormat === 2
                ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet
                : undefined,
            sortText: itemAny.sortText,
            filterText: itemAny.filterText,
            range: editRange,
          };
        });
        return { suggestions };
      } catch {
        return { suggestions: [] };
      }
    },
  });

  monaco.languages.registerDefinitionProvider(langId, {
    async provideDefinition(model, position) {
      try {
        const res = await getDefinitionDocsLsp(model.uri.toString(), position.lineNumber - 1, position.column - 1);
        if (!res) return null;
        const locs = Array.isArray(res) ? res : [res];
        return locs
          .filter((l) => l?.uri && l?.range)
          .map((l) => ({
            uri: monaco.Uri.parse(String(l.uri)),
            range: new monaco.Range(
              l.range.start.line + 1,
              l.range.start.character + 1,
              l.range.end.line + 1,
              l.range.end.character + 1,
            ),
          }));
      } catch {
        return null;
      }
    },
  });

  monaco.languages.registerCodeActionProvider(langId, {
    async provideCodeActions(model, range) {
      const uri = model.uri.toString();
      const diags = diagnosticsCache.get(uri) ?? [];
      const overlapping = diags.filter(
        (d) => d.range.end.line + 1 >= range.startLineNumber && d.range.start.line + 1 <= range.endLineNumber,
      );
      if (overlapping.length === 0) return { actions: [], dispose: () => {} };

      try {
        const lspActions = await getCodeActionsDocsLsp(
          uri,
          {
            start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
            end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
          },
          overlapping,
        );
        const actions: import("monaco-editor").languages.CodeAction[] = [];
        for (const a of lspActions ?? []) {
          const changes = a?.edit?.changes?.[uri];
          if (!Array.isArray(changes)) continue;
          actions.push({
            title: String(a.title || "Apply QuickFix"),
            kind: "quickfix",
            isPreferred: true,
            edit: {
              edits: changes.map((te: any) => ({
                resource: model.uri,
                versionId: model.getVersionId(),
                textEdit: {
                  range: new monaco.Range(
                    te.range.start.line + 1,
                    te.range.start.character + 1,
                    te.range.end.line + 1,
                    te.range.end.character + 1,
                  ),
                  text: String(te.newText ?? ""),
                },
              })),
            },
          });
        }
        return { actions, dispose: () => {} };
      } catch {
        return { actions: [], dispose: () => {} };
      }
    },
  });
}

async function ensureMonacoLoaded(): Promise<typeof import("monaco-editor")> {
  if (typeof window === "undefined") {
    throw new Error("Monaco Editor can only be loaded in a browser environment.");
  }
  if (!sandboxMonacoPromise) {
    sandboxMonacoPromise = (async () => {
      const [workerMod, monaco] = await Promise.all([
        import("monaco-editor/editor/editor.worker?worker").catch(() => null),
        import("monaco-editor/editor"),
      ]);
      const g = globalThis as unknown as { MonacoEnvironment?: { getWorker: () => Worker } };
      if (!g.MonacoEnvironment) {
        g.MonacoEnvironment = {
          getWorker: () => {
            if (workerMod && typeof workerMod.default === "function") {
              return new workerMod.default();
            }
            const blob = new Blob(["self.onmessage = function() {};"], { type: "text/javascript" });
            return new Worker(URL.createObjectURL(blob));
          },
        };
      }
      const win = window as unknown as { __msxMonacoCancelFilter?: boolean };
      if (!win.__msxMonacoCancelFilter) {
        win.__msxMonacoCancelFilter = true;
        window.addEventListener("unhandledrejection", (event) => {
          const reason = event.reason;
          if (
            reason &&
            (reason.name === "Canceled" || reason.message === "Canceled" || reason.name === "CancellationError")
          ) {
            event.preventDefault();
          }
        });
      }
      registerThemes(monaco);
      return monaco;
    })();
  }
  return sandboxMonacoPromise;
}

export async function mountSandboxMonaco(options: MountSandboxMonacoOptions): Promise<SandboxMonacoHandle> {
  const monaco = await ensureMonacoLoaded();
  const models = new Map<string, import("monaco-editor").editor.ITextModel>();
  const modelLangs = new Map<string, string>();
  let activeUri = options.initialUri;
  let suppressChange = false;

  const semanticLoadingHandler = options.onSemanticTokensLoadingChange;
  if (semanticLoadingHandler) {
    semanticLoadingListeners.add(semanticLoadingHandler);
  }

  function getOrCreateModel(uri: string, code: string, langSlug: string): import("monaco-editor").editor.ITextModel {
    const targetLang = mapSlugToMonacoLang(langSlug);
    ensureLanguageRegistered(monaco, targetLang);
    const parsedUri = monaco.Uri.parse(uri);
    const cachedModel = models.get(uri);
    if (cachedModel?.isDisposed()) {
      models.delete(uri);
      modelLangs.delete(uri);
    }
    const existing = models.get(uri) ?? monaco.editor.getModel(parsedUri);
    if (existing && !existing.isDisposed()) {
      models.set(uri, existing);
      if (modelLangs.get(uri) !== targetLang) {
        monaco.editor.setModelLanguage(existing, targetLang);
        modelLangs.set(uri, targetLang);
      }
      return existing;
    }
    const created = monaco.editor.createModel(code, targetLang, parsedUri);
    models.set(uri, created);
    modelLangs.set(uri, targetLang);
    return created;
  }

  const initialModel = getOrCreateModel(options.initialUri, options.initialCode, options.langSlug);

  const editor = monaco.editor.create(options.container, {
    model: initialModel,
    theme: options.isDark ? "msx-sandbox-dark" : "msx-sandbox-light",
    readOnly: Boolean(options.readOnly),
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    lineNumbers: "on",
    fontSize: 13,
    lineHeight: 20,
    fontFamily: "var(--vp-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)",
    padding: { top: 10, bottom: 10 },
    wordWrap: "off",
    automaticLayout: true,
    renderValidationDecorations: "on",
    "semanticHighlighting.enabled": true,
    lightbulb: { enabled: monaco.editor.ShowLightbulbIconMode.On },
    hover: { enabled: "on", delay: 140 },
    quickSuggestions: { other: true, comments: false, strings: false },
  });

  const subChange = editor.onDidChangeModelContent(() => {
    if (suppressChange) return;
    const m = editor.getModel();
    if (m) options.onChange(m.getValue());
  });

  const subPaste = editor.onDidPaste((ev) => {
    if (!options.onPaste) return;
    const m = editor.getModel();
    if (!m) return;
    const text = m.getValueInRange(ev.range);
    if (text) options.onPaste(text);
  });

  function applyMarkersToModel(uri: string, diagnostics: LspDiagnostic[]): void {
    diagnosticsCache.set(uri, diagnostics);
    const model = models.get(uri) ?? monaco.editor.getModel(monaco.Uri.parse(uri));
    if (!model) return;
    const markers: import("monaco-editor").editor.IMarkerData[] = diagnostics.map((d) => ({
      startLineNumber: d.range.start.line + 1,
      startColumn: d.range.start.character + 1,
      endLineNumber: d.range.end.line + 1,
      endColumn: Math.max(d.range.end.character + 1, d.range.start.character + 2),
      severity:
        d.severity === 2
          ? monaco.MarkerSeverity.Warning
          : d.severity === 3 || d.severity === 4
            ? monaco.MarkerSeverity.Info
            : monaco.MarkerSeverity.Error,
      code: d.code !== undefined ? String(d.code) : undefined,
      message: d.message,
      source: d.source ?? "modelscript-lsp",
    }));
    monaco.editor.setModelMarkers(model, "modelscript-lsp", markers);
  }

  function writeModelText(model: import("monaco-editor").editor.ITextModel, nextCode: string): void {
    if (model.getValue() === nextCode) return;
    suppressChange = true;
    try {
      model.pushEditOperations([], [{ range: model.getFullModelRange(), text: nextCode }], () => null);
    } finally {
      suppressChange = false;
    }
  }

  return {
    switchTab(uri: string, code: string, langSlug: string, readOnly = false): void {
      activeUri = uri;
      const model = getOrCreateModel(uri, code, langSlug);
      if (editor.getModel() !== model) {
        suppressChange = true;
        try {
          editor.setModel(model);
        } finally {
          suppressChange = false;
        }
      }
      writeModelText(model, code);
      editor.updateOptions({ readOnly });
      const cached = diagnosticsCache.get(uri);
      if (cached) applyMarkersToModel(uri, cached);
      editor.layout();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => editor.layout());
      }
    },
    setReadOnly(readOnly: boolean): void {
      editor.updateOptions({ readOnly });
    },
    setValue(nextCode: string): void {
      const model = editor.getModel();
      if (!model || model.isDisposed()) return;
      writeModelText(model, nextCode);
    },
    setValueForUri(uri: string, nextCode: string, langSlug?: string): void {
      const existing = models.get(uri);
      if (existing && !existing.isDisposed()) {
        writeModelText(existing, nextCode);
      } else if (langSlug) {
        getOrCreateModel(uri, nextCode, langSlug);
      }
    },
    setLanguage(langSlug: string): void {
      const model = editor.getModel();
      if (!model || model.isDisposed()) return;
      const targetLang = mapSlugToMonacoLang(langSlug);
      ensureLanguageRegistered(monaco, targetLang);
      if (modelLangs.get(activeUri) === targetLang) return;
      monaco.editor.setModelLanguage(model, targetLang);
      modelLangs.set(activeUri, targetLang);
    },
    setDiagnostics(uri: string, diagnostics: LspDiagnostic[]): void {
      applyMarkersToModel(uri, diagnostics);
    },
    removeModel(uri: string): void {
      diagnosticsCache.delete(uri);
      modelLangs.delete(uri);
      const model = models.get(uri);
      if (model) {
        models.delete(uri);
        if (editor.getModel() === model) {
          suppressChange = true;
          try {
            editor.setModel(null);
          } finally {
            suppressChange = false;
          }
        }
        if (!model.isDisposed()) {
          model.dispose();
        }
      }
    },
    refreshSemanticTokens(): void {
      for (const fn of semanticTokensRefreshers) {
        fn();
      }
    },
    setTheme(isDark: boolean): void {
      monaco.editor.setTheme(isDark ? "msx-sandbox-dark" : "msx-sandbox-light");
    },
    revealRange(startLine: number, startCharacter: number, endLine?: number, endCharacter?: number): void {
      const range = new monaco.Range(
        startLine + 1,
        startCharacter + 1,
        (endLine ?? startLine) + 1,
        Math.max((endCharacter ?? startCharacter) + 1, startCharacter + 2),
      );
      editor.focus();
      editor.revealRangeInCenter(range);
      editor.setSelection(range);
    },
    undo(): void {
      editor.trigger("diagram", "undo", null);
    },
    redo(): void {
      editor.trigger("diagram", "redo", null);
    },
    focus(): void {
      editor.focus();
    },
    layout(): void {
      editor.layout();
    },
    dispose(): void {
      if (semanticLoadingHandler) {
        semanticLoadingListeners.delete(semanticLoadingHandler);
      }
      subChange.dispose();
      subPaste.dispose();
      editor.dispose();
      for (const m of models.values()) {
        if (!m.isDisposed()) m.dispose();
      }
      models.clear();
      modelLangs.clear();
    },
  };
}
