// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  LanguageAction,
  LanguageIndexingConfig,
  LanguageOptions,
  WritebackConfig,
  WritebackHandler,
} from "@modelscript/dsl";
import type { Tree } from "@modelscript/dsl/utils";
import type { LanguageDefinitionLike, QueryEngine } from "@modelscript/runtime";
import type {
  CodeAction,
  CodeLens,
  CompletionItem,
  Diagnostic,
  Disposable,
  DocumentSymbol,
  Hover,
  InlayHint,
  Location,
  Position,
  Range,
  SignatureHelp,
  TextEdit,
  WorkspaceEdit,
} from "vscode-languageserver";
import type { CstTreeLike } from "../utils/ast-utils.js";

/** Helper for bivariant function callbacks under strictFunctionTypes. */
type BivariantCallback<Args extends unknown[], Return> = {
  bivarianceHack(...args: Args): Return;
}["bivarianceHack"];

/** Minimal document shape accepted by plugin custom handlers (compatible with TextDocument and raw strings). */
export type PluginDocumentLike =
  | string
  | {
      uri?: string;
      languageId?: string;
      lineCount?: number;
      getText?: () => string;
      positionAt?: (offset: number) => Position;
      offsetAt?: (position: Position) => number;
    };

/** Structural symbol shape returned by custom language symbol handlers. */
export interface PluginDocumentSymbolLike {
  name?: string | undefined;
  detail?: unknown;
  kind?: unknown;
  range?: Range | undefined;
  selectionRange?: Range | undefined;
  children?: PluginDocumentSymbolLike[] | unknown[] | undefined;
}

/** Folding range shape returned by custom language plugins or WASM facades. */
export interface PluginFoldingRangeLike {
  startLine: number;
  endLine: number;
  startCharacter?: number | undefined;
  endCharacter?: number | undefined;
  kind?: "comment" | "imports" | "region" | undefined;
  defaultCollapsed?: boolean | undefined;
  collapsedText?: string | undefined;
}

/** CodeLens result returned by a plugin custom codeLens handler. */
export type PluginCodeLensResult = CodeLens[] | { lenses: CodeLens[]; appendUniversal?: boolean | undefined };

/** Minimal formatting options shape (compatible with LSP FormattingOptions). */
export interface PluginFormattingOptions {
  tabSize?: number | undefined;
  insertSpaces?: boolean | undefined;
  [key: string]: unknown;
}

/** Structural interface for a custom JSON-RPC protocol handler. */
export type PluginProtocolHandler = BivariantCallback<[context: unknown, params: unknown], Promise<unknown> | unknown>;

/** Structural interface for a domain action execution handler. */
export type PluginActionHandler = BivariantCallback<[context: unknown, inputs: unknown], Promise<unknown> | unknown>;

/** Structural interface for a WASM GLR parser instance attached to a language plugin. */
export interface WasmParserInstance {
  parse(
    input: string,
    oldTree?: unknown,
    startIndex?: number,
    oldEndIndex?: number,
    newEndIndex?: number,
    uri?: string,
  ): CstTreeLike | Tree | null;
  setLanguage?(language: unknown): void;
  getLanguage?(): unknown;
}

/** Structural interface for a WASM LspFacade instance attached to a language plugin. */
export interface WasmFacadeInstance {
  exports?: { lsp_clearDocuments?: () => void; [key: string]: unknown } | undefined;
  syntaxNames?: string[] | undefined;
  fieldNames?: Record<string, number> | undefined;
  lastAstRoot?: number;
  getDocumentRoot?(uriOrFileId?: string | number | undefined): number;
  loadSource?(source: string): void;
  getHover?(rootPtr: number, offset: number): string | null | undefined;
  getCompletions?(offset: number, text: string): CompletionItem[] | null | undefined;
  getDefinition?(
    rootPtr: number,
    offset: number,
  ):
    | {
        fileId?: number;
        start?: number;
        end?: number;
        startOffset?: number;
        startIndex?: number;
        endOffset?: number;
        endIndex?: number;
      }
    | null
    | undefined;
  getDocumentSymbols?(rootPtr: number): unknown[] | null | undefined;
  getSemanticTokens?(rootPtr: number, sourceCode?: string): Uint32Array | null | undefined;
  getSemanticTokensRange?(
    rootPtr: number,
    rangeStart: number,
    rangeEnd: number,
    sourceCode?: string,
  ): Uint32Array | null | undefined;
  getFoldingRanges?(rootPtr: number):
    | Array<{
        startLine?: number;
        endLine?: number;
        start?: { line: number; character?: number };
        end?: { line: number; character?: number };
        kind?: "comment" | "imports" | "region";
        defaultCollapsed?: boolean;
        collapsedText?: string;
      }>
    | null
    | undefined;
  formatDocument?(rootPtr: number, arg?: boolean | number): string | TextEdit[] | null | undefined;
  getDiagnostics?(rootPtr: number, rangeStart?: number, rangeEnd?: number, sourceCode?: string): unknown[];
}

/** Structural interface for a symbol index returned by a workspace index. */
export interface SymbolIndexLike {
  symbols: Map<number, unknown>;
  byName?: Map<string, number[]>;
  childrenOf?: Map<number | null, number[]>;
}

/** Structural interface for a multi-file workspace symbol index attached to a language plugin. */
export interface WorkspaceIndexLike {
  readonly fileCount?: number | undefined;
  register?(uri: string, rootOrGetter: unknown): unknown;
  unregister?(uri: string): void;
  has?(uri: string): boolean;
  markDirty?(uri: string): void;
  reindexDocument?(uri: string, rootOrGetter?: unknown, editRanges?: unknown, totalDelta?: number): unknown;
  takeGlobalChangedIds?(): Set<number>;
  takeGlobalChangedNames?(): Set<string>;
  getFileIndex?(uri: string): SymbolIndexLike | undefined;
  getIndex?(options?: { eager?: boolean }): SymbolIndexLike;
  getIndexAsync?(): Promise<SymbolIndexLike>;
  symbols?: Map<number, unknown>;
}

/** Structural interface for Monaco Monarch tokenizer definitions. */
export interface MonarchLanguageDef {
  keywords?: string[] | undefined;
  typeKeywords?: string[] | undefined;
  operators?: string[] | undefined;
  tokenizer?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

/** Structural symbol metadata entry inside a language definition. */
export interface PluginSymbolConfigLike {
  kind?: string | undefined;
  name?: string | undefined;
  exports?: string | string[] | undefined;
  inherits?: string | string[] | undefined;
  attributes?: Record<string, string> | undefined;
  icon?: string | undefined;
  group?: string | undefined;
  treeVisible?: boolean | undefined;
}

/** Structural error code descriptor inside a language definition. */
export interface PluginErrorCodeEntryLike {
  code?: number | undefined;
  rule?: string | undefined;
  severity?: string | undefined;
  message?: unknown;
}

/** Structural language definition accepted by LanguagePlugin (compatible with LanguageOptions and lightweight descriptors). */
export interface LanguageDefLike {
  name?: string | undefined;
  maturity?: "stable" | "beta" | "experimental" | string | undefined;
  rules?: Record<string, BivariantCallback<[d: Record<string, unknown>], unknown> | undefined> | undefined;
  keywords?: string[] | undefined;
  symbols?: Record<string, PluginSymbolConfigLike | undefined> | undefined;
  graphics?: Record<string, unknown> | undefined;
  visual?:
    | {
        entities?: Record<string, unknown> | undefined;
        connections?: Record<string, unknown> | undefined;
      }
    | undefined;
  actions?: LanguageAction[] | undefined;
  actionHandlers?: Record<string, PluginActionHandler> | undefined;
  lints?: Record<string, unknown> | undefined;
  errorCodes?: Record<string | number, PluginErrorCodeEntryLike | undefined> | Record<string, unknown> | undefined;
  writeback?: WritebackConfig | WritebackHandler | undefined;
  diagram?: unknown;
  polyglot?: LanguageDefinitionLike["polyglot"];
  grammar?: { xmlRules?: unknown } | undefined;
  indexing?: LanguageIndexingConfig | undefined;
  lsp?:
    | {
        fileExtension?: string | undefined;
        fileExtensions?: string[] | undefined;
        folding?:
          | Array<
              | string
              | {
                  rule?: string | undefined;
                  kind?: "comment" | "imports" | "region" | undefined;
                  defaultCollapsed?: boolean | undefined;
                  collapsedText?: string | undefined;
                }
            >
          | undefined;
        outline?: string[] | undefined;
        semanticTags?: Record<string, number | undefined> | undefined;
        handlers?: Record<string, PluginProtocolHandler> | undefined;
      }
    | undefined;
}

export interface PluginCodeLensContext {
  uri: string;
  text: string;
  headerRange?: Range;
  flags?: Record<string, unknown>;
  workspaceManager?: unknown;
  documentManager?: unknown;
  validationService?: unknown;
  cadMetricsService?: unknown;
  connection?: unknown;
}

export interface PluginFormatContext {
  getDocumentTree?: (uri: string) => unknown;
  isParserReady?: () => boolean;
}

export interface PluginCustomHandlers {
  validate?:
    | BivariantCallback<
        [doc: PluginDocumentLike, cstTree?: unknown],
        Promise<Diagnostic[] | readonly unknown[]> | Diagnostic[] | readonly unknown[]
      >
    | undefined;
  postValidate?:
    | BivariantCallback<[doc: PluginDocumentLike, context: unknown, diagnostics: Diagnostic[]], Promise<void> | void>
    | undefined;
  complete?: BivariantCallback<[offset: number, text: string, uri?: string], CompletionItem[]> | undefined;
  hover?: BivariantCallback<[offset: number, text: string, uri?: string], Hover | null | undefined> | undefined;
  definition?:
    | BivariantCallback<[offset: number, text: string, uri?: string], Location | Location[] | null | undefined>
    | undefined;
  typeDefinition?:
    | BivariantCallback<[offset: number, text: string, uri?: string], Location | Location[] | null | undefined>
    | undefined;
  references?: BivariantCallback<[offset: number, text: string, uri?: string], Location[]> | undefined;
  symbols?:
    | BivariantCallback<[tree: unknown, text?: string, uri?: string], DocumentSymbol[] | PluginDocumentSymbolLike[]>
    | undefined;
  folding?: BivariantCallback<[tree: unknown, text?: string, uri?: string], PluginFoldingRangeLike[]> | undefined;
  codeActions?:
    | BivariantCallback<
        [doc: PluginDocumentLike, range: Range, diagnostics: Diagnostic[]],
        Promise<CodeAction[]> | CodeAction[]
      >
    | undefined;
  inlayHints?:
    BivariantCallback<[doc: PluginDocumentLike, range?: Range], Promise<InlayHint[]> | InlayHint[]> | undefined;
  codeLens?:
    | BivariantCallback<
        [doc: PluginDocumentLike, context?: PluginCodeLensContext],
        Promise<PluginCodeLensResult> | PluginCodeLensResult
      >
    | undefined;
  rename?:
    | BivariantCallback<
        [doc: PluginDocumentLike, position: Position, newName: string],
        Promise<WorkspaceEdit | null | undefined> | WorkspaceEdit | null | undefined
      >
    | undefined;
  semanticTokens?:
    BivariantCallback<[doc: PluginDocumentLike, tree?: unknown], Promise<number[]> | number[]> | undefined;
  format?:
    | BivariantCallback<
        [doc: PluginDocumentLike, options?: unknown, context?: PluginFormatContext],
        Promise<TextEdit[]> | TextEdit[]
      >
    | undefined;
  rangeFormat?:
    | BivariantCallback<
        [doc: PluginDocumentLike, range: Range, options?: unknown, context?: PluginFormatContext],
        Promise<TextEdit[]> | TextEdit[]
      >
    | undefined;
  buildDiagram?: BivariantCallback<[text: string, params: unknown], Promise<unknown> | unknown> | undefined;
  signatureHelp?:
    | BivariantCallback<
        [doc: PluginDocumentLike, position: Position],
        Promise<SignatureHelp | null | undefined> | SignatureHelp | null | undefined
      >
    | undefined;
  analyzeBlt?: BivariantCallback<[doc: PluginDocumentLike], Promise<unknown> | unknown> | undefined;
  getDiagramData?:
    BivariantCallback<[doc: PluginDocumentLike, params?: unknown], Promise<unknown> | unknown> | undefined;
  applyDiagramEdits?:
    BivariantCallback<[doc: PluginDocumentLike, params?: unknown], Promise<unknown> | unknown> | undefined;
  getComponentProperties?:
    BivariantCallback<[doc: PluginDocumentLike, params?: unknown], Promise<unknown> | unknown> | undefined;
}

/**
 * Descriptor and runtime handle for a registered language in ModelScript LSP.
 */
export interface LanguagePlugin {
  /** Unique language identifier (e.g. "modelica", "sysml2", "minirobot") */
  id: string;
  /** Human-readable language display name */
  name: string;
  /** Recognized file extensions including dot (e.g. [".mo", ".mos"]) */
  extensions: string[];
  /** Native WASM GLR parser instance */
  parser?: WasmParserInstance | null | undefined;
  /** WASM LspFacade providing instant symbols, completions, folding, and AST queries */
  facade?: WasmFacadeInstance | null | undefined;
  /** Per-language semantic token legend exported by @modelscript/dsl bindings */
  semanticLegend?: { tokenTypes: string[]; tokenModifiers: string[] } | undefined;
  /** Monaco Monarch token definition rules for client-side syntax highlighting */
  monarch?: MonarchLanguageDef | undefined;
  /** TextMate grammar JSON structure */
  textmate?: Record<string, unknown> | undefined;
  /** Workspace index instance for multi-file cross-referencing */
  workspaceIndex?: WorkspaceIndexLike | undefined;
  /** Salsa QueryEngine for memoized semantic queries */
  queryEngine?: QueryEngine | undefined;
  /** Dynamic LSP capability registrations (client/registerCapability disposables) */
  disposables?: Disposable[] | undefined;
  /** Compiled WebAssembly bytecode buffer */
  wasmBytes?: Uint8Array | undefined;
  /** WebAssembly linear memory reference */
  memory?: WebAssembly.Memory | undefined;
  /** Custom language-specific handler overrides */
  customHandlers?: PluginCustomHandlers | undefined;
  /** Full language definition options from @modelscript/dsl */
  languageDef?: (LanguageOptions & LanguageDefLike) | LanguageDefLike | undefined;
  /** First-class declarative language actions (commands, toolbar buttons, LLM tools) */
  actions?: LanguageAction[] | undefined;
  /** Custom JSON-RPC request and notification handlers */
  handlers?: Record<string, PluginProtocolHandler> | undefined;
  /** Domain action execution handlers (decoupled from AST grammar) */
  actionHandlers?: Record<string, PluginActionHandler> | undefined;
  /** Optional source text preprocessor hook (e.g. keyword aliases) */
  preprocessText?: ((text: string) => string) | undefined;
  /** Factory for creating a Salsa QueryEngine for this language */
  createQueryEngine?: BivariantCallback<[unifiedIndex: unknown, cstTreeWrapper?: unknown], QueryEngine> | undefined;
  /** Optional typed Nelson-Oppen theory constraint extractor for digital thread verification */
  extractTheoryConstraints?:
    BivariantCallback<[text: string, uri?: string, symbolIndex?: unknown], Promise<unknown> | unknown> | undefined;
  /** Optional declarative BFO/IOF semantic projection adapter for cross-language ontology reasoning */
  semanticProjection?:
    | {
        readonly langId: string;
        readonly classifySymbol?:
          | ((entry: {
              id: number;
              kind: string;
              name: string;
              ruleName: string;
              namePath: string;
              startOffset: number;
              endOffset: number;
              parentId: number | null;
              exports: string[];
              inherits: string[];
              metadata: Record<string, unknown>;
              fieldName: string | null;
            }) =>
              | {
                  readonly superClassIri?: string | undefined;
                  readonly isIndividual?: boolean | undefined;
                  readonly physicalDomainPortIri?: string | undefined;
                  readonly extraAxioms?: readonly unknown[] | undefined;
                }
              | undefined)
          | undefined;
      }
    | undefined;
  /** Diagram backend instance */
  diagramBackend?: unknown;
  /** Annotation evaluator class or constructor */
  annotationEvaluator?: unknown;
  /** Bi-directional parameter writeback handler or configuration */
  writeback?: WritebackConfig | WritebackHandler | undefined;
  /** Language maturity tier */
  maturity?: "stable" | "beta" | "experimental" | undefined;
}

export type PackageMaturityTier = "beta" | "alpha" | "pre-alpha";
export type RegistryLanguageMaturity = "stable" | "beta" | "experimental";

/**
 * Maps a workspace `package.json#modelscript.tier` (`"beta" | "alpha" | "pre-alpha"`)
 * to the registry's canonical `LanguageMaturity` rank (`"stable" | "beta" | "experimental"`).
 */
export function mapPackageTierToMaturity(tier: unknown): RegistryLanguageMaturity {
  if (tier === "stable" || tier === "beta") return "stable";
  if (tier === "alpha") return "beta";
  return "experimental";
}

function normalizePluginMaturity(raw: unknown): RegistryLanguageMaturity | undefined {
  if (raw === "stable" || raw === "beta" || raw === "experimental") return raw;
  if (raw === "alpha") return "beta";
  if (raw === "pre-alpha") return "experimental";
  return undefined;
}

/**
 * Package maturity tiers aligned with `languages/*\/package.json#modelscript.tier`
 * (`"beta" | "alpha" | "pre-alpha"`), plus canonical aliases and external formats.
 */
const PACKAGE_LANGUAGE_TIERS: Record<string, PackageMaturityTier> = {
  // Alpha (121 workspace languages — hardened 6 pillars + >= 8 test files)
  acsl: "pre-alpha",
  adams: "pre-alpha",
  ampl: "alpha",
  apdl: "pre-alpha",
  apt: "pre-alpha",
  arinc429: "pre-alpha",
  "asam-osi": "pre-alpha",
  asm: "pre-alpha",
  asn1: "pre-alpha",
  atopile: "pre-alpha",
  zener: "pre-alpha",
  atp: "pre-alpha",
  bufr: "pre-alpha",
  c: "alpha",
  "can-dbc": "pre-alpha",
  cantera: "pre-alpha",
  ccsds: "pre-alpha",
  cea: "pre-alpha",
  cgmes: "pre-alpha",
  chemkin: "pre-alpha",
  cif: "pre-alpha",
  comtrade: "pre-alpha",
  "cplex-lp": "pre-alpha",
  csmp: "pre-alpha",
  csv: "pre-alpha",
  datcom: "pre-alpha",
  doe2: "pre-alpha",
  dxf: "pre-alpha",
  dynamo: "pre-alpha",
  easy5: "pre-alpha",
  edif: "pre-alpha",
  endf6: "pre-alpha",
  energyplus: "pre-alpha",
  epanet: "alpha",
  esl: "pre-alpha",
  esterel: "pre-alpha",
  fiber: "pre-alpha",
  fits: "pre-alpha",
  gams: "pre-alpha",
  gaussian: "pre-alpha",
  gcode: "pre-alpha",
  gdsii: "alpha",
  gensys: "pre-alpha",
  gerber: "pre-alpha",
  gpss: "pre-alpha",
  grib: "pre-alpha",
  gtsuite: "pre-alpha",
  hdf4: "pre-alpha",
  "hec-hms": "pre-alpha",
  hec1: "pre-alpha",
  hec2: "pre-alpha",
  ibis: "pre-alpha",
  "ieee-cdf": "pre-alpha",
  ifc: "alpha",
  iges: "pre-alpha",
  ihex: "pre-alpha",
  irig106: "pre-alpha",
  "iucr-cif": "pre-alpha",
  "jcamp-dx": "pre-alpha",
  jedec: "pre-alpha",
  jsbsim: "pre-alpha",
  kicad: "alpha",
  lps: "pre-alpha",
  lsdyna: "pre-alpha",
  lustre: "pre-alpha",
  magicdraw: "pre-alpha",
  mcap: "pre-alpha",
  mcnp: "pre-alpha",
  mdf4: "pre-alpha",
  melcor: "pre-alpha",
  mlxtran: "pre-alpha",
  modelica: "alpha",
  modelscript: "pre-alpha",
  molfile: "pre-alpha",
  mps: "pre-alpha",
  "nasa-cdf": "pre-alpha",
  nec2: "pre-alpha",
  netcdf: "pre-alpha",
  nmea0183: "pre-alpha",
  nmodl: "pre-alpha",
  nmtran: "pre-alpha",
  obj: "pre-alpha",
  olga: "alpha",
  oneliner: "pre-alpha",
  opendrive: "pre-alpha",
  openscenario: "pre-alpha",
  owl2: "alpha",
  plot3d: "pre-alpha",
  powerfactory: "pre-alpha",
  pscad: "alpha",
  pslf: "pre-alpha",
  psse: "alpha",
  qif: "alpha",
  relap5: "pre-alpha",
  reqif: "alpha",
  rinex: "pre-alpha",
  rocets: "pre-alpha",
  scad: "alpha",
  scale: "pre-alpha",
  scl: "pre-alpha",
  sdl: "pre-alpha",
  segy: "pre-alpha",
  sel: "pre-alpha",
  simpack: "pre-alpha",
  simscript: "pre-alpha",
  simulink: "pre-alpha",
  sinda: "pre-alpha",
  slam: "pre-alpha",
  smiles: "pre-alpha",
  spice: "alpha",
  srec: "pre-alpha",
  ssp: "pre-alpha",
  step: "alpha",
  stl: "pre-alpha",
  swmm: "pre-alpha",
  sysml2: "alpha",
  touchstone: "pre-alpha",
  tough: "pre-alpha",
  trasys: "pre-alpha",
  trnsys: "pre-alpha",
  twentysim: "pre-alpha",
  urdf: "alpha",
  usd: "alpha",
  "usgs-dem": "pre-alpha",
  verilog: "alpha",
  vhdl: "pre-alpha",
  waterml: "pre-alpha",

  // Pre-Alpha (49 workspace languages)
  antimony: "pre-alpha",
  aspen: "pre-alpha",
  automationml: "pre-alpha",
  autosar: "pre-alpha",
  bngl: "pre-alpha",
  c37118: "pre-alpha",
  cellml: "pre-alpha",
  cfd: "pre-alpha",
  cyme: "pre-alpha",
  "dicom-rt": "pre-alpha",
  dnp3: "pre-alpha",
  eclipse: "pre-alpha",
  fea: "pre-alpha",
  febio: "pre-alpha",
  fortran: "alpha",
  genbank: "pre-alpha",
  gproms: "pre-alpha",
  gridlabd: "pre-alpha",
  gtfs: "pre-alpha",
  "hec-ras": "pre-alpha",
  iec104: "pre-alpha",
  igtl: "pre-alpha",
  landgem: "pre-alpha",
  las: "pre-alpha",
  matpower: "pre-alpha",
  modflow: "pre-alpha",
  nifti: "pre-alpha",
  ocpp: "pre-alpha",
  openadr: "pre-alpha",
  opendss: "pre-alpha",
  opensim: "pre-alpha",
  optical: "pre-alpha",
  oscal: "pre-alpha",
  pdb: "pre-alpha",
  phreeqc: "pre-alpha",
  plcopen: "pre-alpha",
  plscadd: "pre-alpha",
  powerworld: "pre-alpha",
  pypsa: "pre-alpha",
  ran: "pre-alpha",
  rtds: "pre-alpha",
  sbml: "pre-alpha",
  sbol: "pre-alpha",
  sedml: "pre-alpha",
  sima: "pre-alpha",
  sparql: "pre-alpha",
  "three-mf": "pre-alpha",
  topas: "pre-alpha",
  "verilog-a": "pre-alpha",
  allotrope: "pre-alpha",
  autoprotocol: "pre-alpha",
  batchml: "pre-alpha",
  cobra: "pre-alpha",
  dexpi: "pre-alpha",
  gromacs: "pre-alpha",
  inchi: "pre-alpha",
  kappa: "pre-alpha",
  lammps: "pre-alpha",
  mmcif: "pre-alpha",
  pharmml: "pre-alpha",
  physicell: "pre-alpha",
  thermoml: "pre-alpha",

  // Digital Humanities & Cultural Heritage
  abc: "pre-alpha",
  annisql: "pre-alpha",
  bibtex: "pre-alpha",
  "cidoc-crm": "alpha",
  citygml: "pre-alpha",
  cldf: "pre-alpha",
  conllu: "alpha",
  cqp: "pre-alpha",
  cts: "pre-alpha",
  "eac-cpf": "pre-alpha",
  ead3: "pre-alpha",
  edtf: "pre-alpha",
  elan: "pre-alpha",
  fountain: "pre-alpha",
  gedcom: "pre-alpha",
  "harris-matrix": "pre-alpha",
  humdrum: "pre-alpha",
  iiif: "pre-alpha",
  lilypond: "pre-alpha",
  lmnl: "pre-alpha",
  lpf: "pre-alpha",
  mei: "alpha",
  mods: "pre-alpha",
  musicxml: "pre-alpha",
  ontolex: "pre-alpha",
  ris: "pre-alpha",
  tagml: "pre-alpha",
  tei: "alpha",
  textgrid: "pre-alpha",

  // Aliases & domain variants
  sysml: "alpha",
  openscad: "alpha",
  owl: "alpha",
  openfoam: "pre-alpha",
  aml: "pre-alpha",
  caex: "pre-alpha",
  vhdlams: "pre-alpha",
  verilogams: "pre-alpha",
  bondgraph: "pre-alpha",
  smv: "pre-alpha",

  // External / research formats
  aacl: "pre-alpha",
  canary: "pre-alpha",
  capella: "pre-alpha",
  comsol: "pre-alpha",
  dsd: "pre-alpha",
  dymola: "pre-alpha",
  dwsim: "pre-alpha",
  fluent: "pre-alpha",
  htri: "pre-alpha",
  if97: "pre-alpha",
  kratos: "pre-alpha",
  maap: "pre-alpha",
  nastran: "pre-alpha",
  omnetpp: "pre-alpha",
  pandapower: "pre-alpha",
  patran: "pre-alpha",
  Petrel: "pre-alpha",
  petrel: "pre-alpha",
  plantuml: "pre-alpha",
  plaxis: "pre-alpha",
  process: "pre-alpha",
  prometheus: "pre-alpha",
  ptolemy: "pre-alpha",
  ros2: "pre-alpha",
  scade: "pre-alpha",
  simscape: "pre-alpha",
  structural: "pre-alpha",
  thermoflow: "pre-alpha",
  trace32: "pre-alpha",
  urbansim: "pre-alpha",
  yys: "pre-alpha",

  // Retro 1940s–1990s Engineering, Scientific & Programming Languages
  simula67: "pre-alpha",
  mimic: "pre-alpha",
  ascend: "pre-alpha",
  omola: "pre-alpha",
  gasp4: "pre-alpha",
  matlab: "pre-alpha",
  ada: "pre-alpha",
  algol60: "pre-alpha",
  apl: "pre-alpha",
  forth: "pre-alpha",
  idl: "pre-alpha",
  plankalkul: "pre-alpha",
  lisp: "pre-alpha",
  tle: "pre-alpha",
  "spice-kernels": "pre-alpha",
  avl: "pre-alpha",
  origen: "pre-alpha",
  pds3: "pre-alpha",
  palasm: "pre-alpha",
  blif: "pre-alpha",
  sdf: "pre-alpha",
  "lef-def": "pre-alpha",
  excellon: "pre-alpha",
  hpgl: "pre-alpha",
  scpi: "pre-alpha",
  strudl: "pre-alpha",
  sap: "pre-alpha",
  vtk: "pre-alpha",
  csound: "pre-alpha",
  zemax: "pre-alpha",
  gamess: "pre-alpha",
  fasta: "pre-alpha",
  a2l: "pre-alpha",
  kbl: "pre-alpha",
  "lin-ldf": "pre-alpha",
  vec: "pre-alpha",
  wireviz: "pre-alpha",
};

export const DEFAULT_LANGUAGE_MATURITY: Record<string, "stable" | "beta" | "experimental"> = Object.fromEntries(
  Object.entries(PACKAGE_LANGUAGE_TIERS).map(([id, tier]) => [id, mapPackageTierToMaturity(tier)]),
);

const MATURITY_RANK: Record<"stable" | "beta" | "experimental", number> = {
  stable: 3,
  beta: 2,
  experimental: 1,
};

/**
 * High-performance, thread-safe Language Registry for the ModelScript Polyglot LSP.
 * Enables zero-restart hot-loading, reloading, and unloading of language DSLs at runtime.
 */
export class LanguageRegistry {
  private plugins = new Map<string, LanguagePlugin>();
  private extMap = new Map<string, LanguagePlugin>();
  private extCandidates = new Map<string, LanguagePlugin[]>();
  private maturityTier: "stable" | "beta" | "experimental" = "experimental";
  private enabledOverrides = new Map<string, boolean>();
  private documentsStore?: { get(uri: string): { getText(): string } | undefined };

  /** Sets the documents store for content sniffing on ambiguous file extensions. */
  setDocumentsStore(store: { get(uri: string): { getText(): string } | undefined }): void {
    this.documentsStore = store;
  }

  /**
   * Configures active language maturity tier and per-language enable/disable overrides.
   */
  setLanguageConfig(config: {
    maturityTier?:
      "all" | "betaAndStable" | "stableOnly" | "stable" | "beta" | "experimental" | "alpha" | "pre-alpha" | undefined;
    enabledOverrides?: Record<string, boolean> | undefined;
  }): void {
    if (config.maturityTier) {
      if (config.maturityTier === "stableOnly" || config.maturityTier === "stable") {
        this.maturityTier = "stable";
      } else if (
        config.maturityTier === "betaAndStable" ||
        config.maturityTier === "beta" ||
        config.maturityTier === "alpha"
      ) {
        this.maturityTier = "beta";
      } else {
        this.maturityTier = "experimental";
      }
    }
    if (config.enabledOverrides) {
      this.enabledOverrides.clear();
      for (const [k, v] of Object.entries(config.enabledOverrides)) {
        this.enabledOverrides.set(k.toLowerCase(), Boolean(v));
      }
    }
    this.rebuildExtensionRoutes();
  }

  /**
   * Checks whether a given language ID is currently enabled according to user settings.
   */
  isLanguageEnabled(id: string): boolean {
    const norm = id.toLowerCase();
    if (this.enabledOverrides.has(norm)) {
      return this.enabledOverrides.get(norm)!;
    }
    const plugin = this.plugins.get(norm);
    const maturity = plugin?.maturity ?? DEFAULT_LANGUAGE_MATURITY[norm] ?? "experimental";
    return MATURITY_RANK[maturity] >= MATURITY_RANK[this.maturityTier];
  }

  private pickBestCandidate(candidates: LanguagePlugin[]): LanguagePlugin | undefined {
    if (candidates.length === 0) return undefined;
    const enabled = candidates.filter((p) => this.isLanguageEnabled(p.id));
    const pool = enabled.length > 0 ? enabled : candidates;
    let best = pool[0]!;
    let bestRank = MATURITY_RANK[best.maturity ?? DEFAULT_LANGUAGE_MATURITY[best.id.toLowerCase()] ?? "experimental"];
    for (let i = 1; i < pool.length; i++) {
      const candidate = pool[i]!;
      const rank =
        MATURITY_RANK[candidate.maturity ?? DEFAULT_LANGUAGE_MATURITY[candidate.id.toLowerCase()] ?? "experimental"];
      if (rank > bestRank) {
        best = candidate;
        bestRank = rank;
      }
    }
    return best;
  }

  private rebuildExtensionRoutes(): void {
    this.extMap.clear();
    for (const [ext, candidates] of this.extCandidates.entries()) {
      const best = this.pickBestCandidate(candidates);
      if (best) {
        this.extMap.set(ext, best);
      }
    }
  }

  /**
   * Registers a new language plugin or updates an existing one in-place.
   */
  register(plugin: LanguagePlugin): void {
    const id = plugin.id.toLowerCase();
    if (!plugin.maturity) {
      plugin.maturity =
        normalizePluginMaturity(plugin.languageDef?.maturity) ?? DEFAULT_LANGUAGE_MATURITY[id] ?? "experimental";
    }
    const existing = this.plugins.get(id);
    if (existing) {
      if (!plugin.disposables) {
        plugin.disposables = existing.disposables;
      }
      if (!plugin.parser && existing.parser) {
        const desc = Object.getOwnPropertyDescriptor(plugin, "parser");
        if (!desc || desc.writable || typeof desc.set === "function") {
          try {
            plugin.parser = existing.parser;
          } catch {
            // Plugin object may be frozen or define a read-only getter for parser.
          }
        }
      }
      if (!plugin.facade && existing.facade) {
        const desc = Object.getOwnPropertyDescriptor(plugin, "facade");
        if (!desc || desc.writable || typeof desc.set === "function") {
          try {
            plugin.facade = existing.facade;
          } catch {
            // Plugin object may be frozen or define a read-only getter for facade.
          }
        }
      }
      if (!plugin.workspaceIndex && existing.workspaceIndex) {
        plugin.workspaceIndex = existing.workspaceIndex;
      }
      if (!plugin.queryEngine && existing.queryEngine) {
        plugin.queryEngine = existing.queryEngine;
      }
      if (!plugin.createQueryEngine && existing.createQueryEngine) {
        plugin.createQueryEngine = existing.createQueryEngine;
      }
      if (!plugin.customHandlers && existing.customHandlers) {
        plugin.customHandlers = existing.customHandlers;
      }
      if (!plugin.actionHandlers && existing.actionHandlers) {
        plugin.actionHandlers = existing.actionHandlers;
      }
      if (!plugin.languageDef && existing.languageDef) {
        plugin.languageDef = existing.languageDef;
      }
    }
    this.plugins.set(id, plugin);

    for (const ext of plugin.extensions) {
      const normalizedExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
      // Never allow domain plugins to hijack TypeScript (.ts)
      if (normalizedExt === ".ts") continue;
      const list = this.extCandidates.get(normalizedExt) ?? [];
      const existingIdx = list.findIndex((p) => p.id.toLowerCase() === id);
      if (existingIdx >= 0) {
        list[existingIdx] = plugin;
      } else {
        list.push(plugin);
      }
      this.extCandidates.set(normalizedExt, list);
      const best = this.pickBestCandidate(list);
      if (best) {
        this.extMap.set(normalizedExt, best);
      }
    }

    if (!plugin.writeback && plugin.languageDef?.writeback) {
      plugin.writeback = plugin.languageDef.writeback;
    }
  }

  /**
   * Unregisters a language plugin, disposes its dynamic capabilities, and clears its extension routes.
   */
  async unregister(id: string): Promise<LanguagePlugin | undefined> {
    const normId = id.toLowerCase();
    const plugin = this.plugins.get(normId);
    if (!plugin) return undefined;

    // 1. Dispose dynamic LSP capabilities (sends client/unregisterCapability)
    if (plugin.disposables && plugin.disposables.length > 0) {
      for (const d of plugin.disposables) {
        try {
          d.dispose();
        } catch {
          // Best-effort capability disposal during plugin unregistration.
        }
      }
      plugin.disposables = [];
    }

    // 2. Remove extension mappings
    for (const ext of plugin.extensions) {
      const normalizedExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
      const list = this.extCandidates.get(normalizedExt);
      if (list) {
        const filtered = list.filter((p) => p.id.toLowerCase() !== normId);
        if (filtered.length === 0) {
          this.extCandidates.delete(normalizedExt);
          this.extMap.delete(normalizedExt);
        } else {
          this.extCandidates.set(normalizedExt, filtered);
          const best = this.pickBestCandidate(filtered);
          if (best) this.extMap.set(normalizedExt, best);
        }
      } else if (this.extMap.get(normalizedExt) === plugin) {
        this.extMap.delete(normalizedExt);
      }
    }

    // 3. Clear linear memory documents if facade supports it
    if (plugin.facade?.exports?.lsp_clearDocuments) {
      try {
        plugin.facade.exports.lsp_clearDocuments();
      } catch {
        // Best-effort linear memory cleanup on unregistration.
      }
    }

    this.plugins.delete(normId);
    return plugin;
  }

  /**
   * Looks up a registered language plugin by its identifier.
   */
  getPluginById(id: string): LanguagePlugin | undefined {
    const norm = id.toLowerCase();
    const plugin = this.plugins.get(norm);
    if (plugin) return plugin;
    if (norm === "sysml") return this.plugins.get("sysml2");
    if (norm === "sysml2") return this.plugins.get("sysml");
    if (norm === "mjcf") return this.plugins.get("urdf");
    return undefined;
  }

  /**
   * Alias for getPluginById.
   */
  get(id: string): LanguagePlugin | undefined {
    return this.getPluginById(id);
  }

  /**
   * Alias for getPluginById.
   */
  getPluginByLanguageId(id: string): LanguagePlugin | undefined {
    return this.getPluginById(id);
  }

  /**
   * Resolves a language plugin by either languageId or file URI extension.
   */
  getPluginForLanguageIdOrUri(languageId?: string, uri?: string, text?: string): LanguagePlugin | undefined {
    if (languageId) {
      const byId = this.getPluginById(languageId);
      if (byId) return byId;
      if (!uri && (languageId.includes("/") || languageId.includes("."))) {
        return this.getPluginForUri(languageId, text);
      }
    }
    if (uri) {
      return this.getPluginForUri(uri, text);
    }
    return undefined;
  }

  /**
   * Resolves a language plugin by file URI extension (with optional content disambiguation for shared extensions).
   */
  getPluginForUri(uri: string, text?: string): LanguagePlugin | undefined {
    let cleanUri = uri;
    const qIdx = cleanUri.indexOf("?");
    if (qIdx !== -1) cleanUri = cleanUri.slice(0, qIdx);
    const hashIdx = cleanUri.indexOf("#");
    if (hashIdx !== -1) cleanUri = cleanUri.slice(0, hashIdx);
    const lowerUri = cleanUri.toLowerCase();

    // Check compound extensions first (e.g., .swmm.inp, .epanet.inp, .jsbsim.xml, .plcopen.xml)
    if (lowerUri.endsWith(".swmm.inp")) return this.getPluginById("swmm");
    if (lowerUri.endsWith(".epanet.inp")) return this.getPluginById("epanet");
    if (lowerUri.endsWith(".sima.inp")) return this.getPluginById("sima");
    if (lowerUri.endsWith(".relap5.inp")) return this.getPluginById("relap5");
    if (lowerUri.endsWith(".aspen.inp")) return this.getPluginById("aspen");
    if (lowerUri.endsWith(".jsbsim.xml")) return this.getPluginById("jsbsim");
    if (lowerUri.endsWith(".plcopen.xml")) return this.getPluginById("plcopen");
    if (lowerUri.endsWith(".sbml.xml")) return this.getPluginById("sbml");
    if (lowerUri.endsWith(".plus.xml")) return this.getPluginById("igtl");
    if (
      lowerUri.endsWith(".oscal.json") ||
      lowerUri.endsWith(".oscal.yaml") ||
      lowerUri.endsWith(".oscal.yml") ||
      lowerUri.endsWith(".oscal.xml")
    ) {
      return this.getPluginById("oscal");
    }
    if (lowerUri.endsWith(".dcm.json") || lowerUri.endsWith(".dcm.xml")) return this.getPluginById("dicom-rt");
    if (lowerUri.endsWith(".nii.json")) return this.getPluginById("nifti");
    if (lowerUri.endsWith(".igtl.json")) return this.getPluginById("igtl");
    if (lowerUri.endsWith(".osi.json")) return this.getPluginById("asam-osi");

    for (const [candidateExt, plugin] of this.extMap.entries()) {
      if (candidateExt.indexOf(".", 1) !== -1 && lowerUri.endsWith(candidateExt)) {
        return plugin;
      }
    }

    const dotIdx = cleanUri.lastIndexOf(".");
    if (dotIdx === -1) return undefined;
    const ext = cleanUri.slice(dotIdx).toLowerCase();

    // Multi-port S-parameter files (.s1p, .s2p, .s3p, etc.) belong to Touchstone
    if (/^\.s\d+p$/i.test(ext)) {
      return this.getPluginById("touchstone");
    }

    const sniffExtensions = new Set([
      ".inp",
      ".xml",
      ".net",
      ".in",
      ".i",
      ".data",
      ".inc",
      ".st",
      ".raw",
      ".cmd",
      ".sim",
      ".ts",
      ".cfg",
    ]);

    if (!text && sniffExtensions.has(ext)) {
      const globalDocs = (
        globalThis as { documents?: { get?: (targetUri: string) => { getText?: () => string } | undefined } }
      ).documents;
      const openDoc = this.documentsStore?.get?.(uri) ?? globalDocs?.get?.(uri);
      if (openDoc && typeof openDoc.getText === "function") {
        text = openDoc.getText();
      }
    }

    if (text && sniffExtensions.has(ext)) {
      const header = text.slice(0, 4096);
      if (ext === ".inp" || ext === ".net") {
        if (/^\s*\[(?:SUBCATCHMENTS|RAINGAGES|INFILTRATION|CONDUITS|OUTFALLS)\]/im.test(header)) {
          return this.getPluginById("swmm") ?? this.extMap.get(ext);
        }
        if (/^\s*\[(?:JUNCTIONS|PIPES|RESERVOIRS|TANKS)\]/im.test(header)) {
          return this.getPluginById("epanet") ?? this.extMap.get(ext);
        }
        if (/^\s*\*(?:HEADING|NODE|ELEMENT|MATERIAL|STEP|SOLID SECTION)/im.test(header)) {
          return this.getPluginById("fea") ?? this.extMap.get(ext);
        }
        if (/^\s*(?:TITLE|IN-UNITS|RUN-CONTROL|FLOWSHEET|BLOCK|DEF-STREAMS)\b/im.test(header)) {
          return this.getPluginById("aspen") ?? this.extMap.get(ext);
        }
        if (/^\s*(?:TIME-SERIES|SIMA|TASK|CONDITION)\b/im.test(header)) {
          return this.getPluginById("sima") ?? this.extMap.get(ext);
        }
        if (/^\s*(?:=|\*|\d{3,9})\s+/m.test(header) || /relap5/i.test(header)) {
          return this.getPluginById("relap5") ?? this.extMap.get(ext);
        }
      } else if (ext === ".xml") {
        if (/<mujoco\b/i.test(header)) return this.getPluginById("urdf") ?? this.extMap.get(ext);
        if (/<REQ-IF\b/i.test(header)) return this.getPluginById("reqif") ?? this.extMap.get(ext);
        if (/<AUTOSAR\b/i.test(header)) return this.getPluginById("autosar") ?? this.extMap.get(ext);
        if (/<OpenDRIVE\b/i.test(header)) return this.getPluginById("opendrive") ?? this.extMap.get(ext);
        if (/<OpenSCENARIO\b/i.test(header)) return this.getPluginById("openscenario") ?? this.extMap.get(ext);
        if (/<sbml\b/i.test(header)) return this.getPluginById("sbml") ?? this.extMap.get(ext);
        if (/<fdm_config\b/i.test(header)) return this.getPluginById("jsbsim") ?? this.extMap.get(ext);
        if (/<project\b[^>]*plcopen/i.test(header)) return this.getPluginById("plcopen") ?? this.extMap.get(ext);
        if (/<QIFDocument\b/i.test(header)) return this.getPluginById("qif") ?? this.extMap.get(ext);
        if (/<CAEXFile\b/i.test(header)) return this.getPluginById("automationml") ?? this.extMap.get(ext);
        if (/<OpenSimDocument\b/i.test(header)) return this.getPluginById("opensim") ?? this.extMap.get(ext);
        if (/<DicomRtPlan\b/i.test(header)) return this.getPluginById("dicom-rt") ?? this.extMap.get(ext);
        if (/<febio_spec\b/i.test(header)) return this.getPluginById("febio") ?? this.extMap.get(ext);
        if (/<PlusConfiguration\b/i.test(header)) return this.getPluginById("igtl") ?? this.extMap.get(ext);
        if (/<xmi:XMI\b/i.test(header) || /xmlns:xmi=/i.test(header)) {
          return this.getPluginById("magicdraw") ?? this.extMap.get(ext);
        }
      } else if (ext === ".in") {
        if (/^\s*(?:TITLE|IN-UNITS|RUN-CONTROL|FLOWSHEET|BLOCK|PROPERTIES|DEF-STREAMS)\b/im.test(header)) {
          return this.getPluginById("aspen") ?? this.extMap.get(ext);
        }
      } else if (ext === ".i") {
        if (/^\s*(?:=|\*|\d{3,9})\s+/m.test(header) || /relap5/i.test(header)) {
          return this.getPluginById("relap5") ?? this.extMap.get(ext);
        }
      } else if (ext === ".data" || ext === ".inc") {
        if (/^\s*(?:RUNSPEC|GRID|PROPS|REGIONS|SOLUTION|SUMMARY|SCHEDULE|DIMENS|OIL|WATER|GAS)\b/im.test(header)) {
          return this.getPluginById("eclipse") ?? this.extMap.get(ext);
        }
      } else if (ext === ".st") {
        if (/^\s*(?:FUNCTION_BLOCK|PROGRAM|CONFIGURATION|TYPE|VAR|VAR_INPUT)\b/im.test(header)) {
          return this.getPluginById("plcopen") ?? this.extMap.get(ext);
        }
      } else if (ext === ".raw") {
        if (/^\s*\d+\s*,\s*[^,]+\s*,\s*[\d.]+/m.test(header) || /^\s*0\s*,\s*[\d.]+/m.test(header)) {
          return this.getPluginById("psse") ?? this.extMap.get(ext);
        }
      } else if (ext === ".cmd") {
        if (/^\s*!(?:ADAMS|MDI)|\b(?:part|marker|model)\s+create\b/im.test(header)) {
          return this.getPluginById("adams") ?? this.extMap.get(ext);
        }
      } else if (ext === ".sim") {
        if (/^\s*!\s*SIMPACK|\$(?:MODEL|SUBSTRUCTURE)\b/im.test(header)) {
          return this.getPluginById("simpack") ?? this.extMap.get(ext);
        }
      } else if (ext === ".ts") {
        // Touchstone network analyzer header: # [freq unit] [parameter] [format] [R n]
        if (/^#[ \t]*(?:GHZ|MHZ|KHZ|HZ)\b/im.test(header)) {
          return this.getPluginById("touchstone");
        }
        // Do not match TypeScript as Touchstone!
        return undefined;
      } else if (ext === ".cfg") {
        if (
          /^\s*(?:SOLVER|MESH_FILENAME|REF_AREA|REF_LENGTH|MARKER_INLET|MACH_NUMBER|REYNOLDS_NUMBER)\s*=/im.test(header)
        ) {
          return this.getPluginById("cfd") ?? this.extMap.get(ext);
        }
      }
    }

    return this.extMap.get(ext);
  }

  /**
   * Resolves a language plugin by extension string (e.g. ".mo" or "mo").
   */
  getPluginForExtension(ext: string): LanguagePlugin | undefined {
    const normalized = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return this.extMap.get(normalized);
  }

  /**
   * Retrieves a custom protocol handler for a given URI and method name.
   */
  getHandlerForUri(uri: string, method: string): PluginProtocolHandler | undefined {
    const plugin = this.getPluginForUri(uri);
    return plugin?.handlers?.[method] ?? plugin?.languageDef?.lsp?.handlers?.[method];
  }

  /**
   * Resolves the WASM parser instance for a given file URI.
   */
  getParserForUri(uri: string): WasmParserInstance | null | undefined {
    return this.getPluginForUri(uri)?.parser;
  }

  /**
   * Resolves the WASM LspFacade instance for a given file URI.
   */
  getFacadeForUri(uri: string): WasmFacadeInstance | null | undefined {
    return this.getPluginForUri(uri)?.facade;
  }

  /**
   * Resolves the WorkspaceIndex for a given file URI.
   */
  getWorkspaceIndexForUri(uri: string): WorkspaceIndexLike | undefined {
    return this.getPluginForUri(uri)?.workspaceIndex;
  }

  /**
   * Resolves the QueryEngine for a given file URI.
   */
  getQueryEngineForUri(uri: string): QueryEngine | undefined {
    return this.getPluginForUri(uri)?.queryEngine;
  }

  /**
   * Returns all currently active language plugins.
   */
  getAllPlugins(): LanguagePlugin[] {
    return Array.from(this.plugins.values());
  }

  /**
   * Returns all currently registered file extensions.
   */
  getAllExtensions(): string[] {
    return Array.from(this.extMap.keys());
  }

  /**
   * Returns all currently registered language identifiers.
   */
  getAllLanguageIds(): string[] {
    return Array.from(this.plugins.keys());
  }
}

/** Global singleton registry for the LSP server process. */
export const globalLanguageRegistry = new LanguageRegistry();
