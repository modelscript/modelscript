// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core Language Grammar Definition & Modular DSL Architecture.
 */

import type { LanguageAction } from "./action-types.js";
import type { FormatDefinition } from "./codec-types.js";
import type { ConnectorDefinition } from "./codegraph.js";
import type { Rule, RuleBuilder, RuleLike, TransformCombinator } from "./combinators.js";
import type { ContainerDeclaration } from "./container-types.js";
import type { DiagramConfig, PropertyInspectorConfig } from "./diagram-types.js";
import type { LanguageProtocolHandler } from "./lsp-types.js";
import type { McpDeclarationConfig } from "./mcp-types.js";
import { SOURCE_PATH_SYMBOL, SOURCE_TEXT_SYMBOL, type u32 } from "./primitives.js";
import type { ASTQueryFunction, CompilationPipeline, CompilerLint, ModelProperty } from "./query-types.js";
import type { ExternalScannerFunction, RuntimeFileInput, ScannerPrimitives } from "./scanner-types.js";
import type { SectionSchema } from "./section-schema.js";
import type { TabularConfig } from "./tabular-types.js";
import type { PolyglotConfig } from "./tgg-types.js";
import type { LanguageUiConfig } from "./ui-types.js";
import type { WritebackConfig, WritebackHandler } from "./writeback-types.js";

/**
 * Declaration & Stub metadata configuration for Tier 1 Workspace Indexing.
 */
export interface SymbolConfig<FieldName extends string = string> {
  /** Field name containing the identifier token */
  name: FieldName;
  /** Symbol kind (e.g. 'Class', 'Package', 'Function', 'Variable') or field name containing kind */
  kind?: string | FieldName | undefined;
  /** Whether this symbol introduces a new nested lexical scope (default: true) */
  scope?: boolean | undefined;
  /** Field name containing the declared type (if typed declaration) */
  type?: FieldName | undefined;
  /** Field name containing the base / super class for inheritance */
  extends?: FieldName | undefined;
  /** Field name containing the visibility modifier (e.g. 'public' / 'protected') */
  visibility?: FieldName | undefined;
  /** VS Code Theme Codicon string (e.g. 'symbol-class', 'shield', 'plug') or SVG identifier */
  icon?: string | undefined;
  /** Whether this symbol should appear in the library/project sidebar tree (default: true for definitions) */
  treeVisible?: boolean | undefined;
  /** Category or grouping for tree display (e.g. 'Definitions', 'Requirements', 'Ports') */
  group?: string | undefined;
}

/**
 * Common metadata fields attached to indexed symbols, with an open extension index.
 */
export interface DslSymbolMetadata {
  classPrefixes?: string[] | undefined;
  classKind?: string | undefined;
  iconSvg?: string | undefined;
  iconAnnotation?: unknown;
  placementAnnotation?: unknown;
  typeSpecifier?: string | undefined;
  variability?: string | undefined;
  causality?: string | undefined;
  defaultValue?: unknown;
  unit?: string | undefined;
  description?: string | undefined;
  [key: string]: unknown;
}

/**
 * Symbol descriptor emitted by declarative `language({ indexing })` hooks into `UnifiedWorkspace`.
 */
export interface DslSymbolInput {
  /** Local identifier of the symbol (e.g. 'GENROU', 'Pm_in', 'H', 'Bus_101'). */
  name: string;
  /** Canonical symbol kind ('Class', 'Package', 'Component', 'Function', 'Variable', etc.). */
  kind: string;
  /** Optional grammar rule or sub-kind tag (defaults to `kind`). */
  ruleName?: string | undefined;
  /** Optional qualified or canonical symbol path (defaults to `name`). */
  namePath?: string | undefined;
  /** Optional parent symbol ID (returned by `ctx.emitSymbol` / `ctx.addSymbol`) when emitting flat parent-child hierarchies. */
  parentId?: number | null | undefined;
  /** Optional nested child symbols (convenient for hierarchical declarations). */
  children?: DslSymbolInput[] | undefined;
  /** Start byte offset in source document (default: 0). */
  startOffset?: number | undefined;
  /** End byte offset in source document (default: 0). */
  endOffset?: number | undefined;
  /** Start line (0-indexed, default: 0). */
  startLine?: number | undefined;
  /** Start column (0-indexed, default: 0). */
  startColumn?: number | undefined;
  /** End line (0-indexed, default: 0). */
  endLine?: number | undefined;
  /** End column (0-indexed, default: 0). */
  endColumn?: number | undefined;
  /** Name token start offset (defaults to `startOffset`). */
  nameStartOffset?: number | undefined;
  /** Name token end offset (defaults to `endOffset`). */
  nameEndOffset?: number | undefined;
  /** Optional fine-grained sub-field byte ranges (e.g. `{ name: { startOffset, endOffset } }`). */
  fieldRanges?: Record<string, { startOffset: number; endOffset: number }> | undefined;
  /** Optional resource URI override (e.g. `'library-bundle:/PSSE-Standard-Dynamics@1.0.0'`). */
  resourceId?: string | undefined;
  /** Optional supertype / inheritance paths. */
  inherits?: string[] | undefined;
  /** Optional exported member names. */
  exports?: string[] | undefined;
  /** Optional additional lookup names registered in `SymbolIndex.byName` (e.g. plain bus number `'101'` for `'Bus_101'`). */
  aliases?: string[] | undefined;
  /** Arbitrary language/domain metadata (classPrefixes, classKind, iconSvg, iconAnnotation, placementAnnotation, typeSpecifier, variability, causality, defaultValue, unit, description, etc.). */
  metadata?: DslSymbolMetadata | undefined;
}

/**
 * Optional extra attributes passed to `DslIndexFileContext.addSymbol`.
 */
export interface DslAddSymbolOptions {
  ruleName?: string | undefined;
  namePath?: string | undefined;
  aliases?: string[] | undefined;
  inherits?: string[] | undefined;
  exports?: string[] | undefined;
  resourceId?: string | undefined;
  nameStartOffset?: number | undefined;
  nameEndOffset?: number | undefined;
  fieldRanges?: Record<string, { startOffset: number; endOffset: number }> | undefined;
}

/**
 * Built-in library or standard-model symbol descriptor registered once per language in `UnifiedWorkspace`.
 */
export interface DslBuiltinSymbol extends DslSymbolInput {
  /** Optional nested child symbols (packages, models, ports, parameters). */
  children?: DslBuiltinSymbol[] | undefined;
}

/**
 * Context passed to `LanguageIndexingConfig.indexFile` during `UnifiedWorkspace` document indexing.
 */
export interface DslIndexFileContext {
  /** Document URI being indexed. */
  readonly uri: string;
  /** Raw source text of the document. */
  readonly text: string;
  /** Lowercase file extension including leading dot (e.g. '.raw', '.dyr'), or '' if none. */
  readonly extension: string;
  /** Language identifier (e.g. 'psse'). */
  readonly language: string;
  /** Optional parsed CST tree if a WASM parser is registered for this extension. */
  readonly tree?: unknown;
  /** Emit a symbol (and any nested `children`) into the file's `SymbolIndex`, returning its allocated `SymbolId`. */
  emitSymbol(symbol: DslSymbolInput): number;
  /** Imperative helper to emit a single symbol with an optional `parentId`, returning its allocated `SymbolId`. */
  addSymbol(
    name: string,
    kind: string,
    parentId?: number | null,
    startOffset?: number,
    endOffset?: number,
    metadata?: Record<string, unknown>,
    options?: DslAddSymbolOptions,
  ): number;
  /** Returns the mutable per-file `SymbolIndex` currently being populated for `uri`. */
  getFileIndex(): unknown;
  /** Store an arbitrary parsed domain model (e.g. `PsseCase`, `PsseDyrCase`) keyed by URI (and optional slot key) on `UnifiedWorkspace`. */
  setParsedModel<T = unknown>(model: T, key?: string): void;
  /** Retrieve a previously stored parsed domain model for any URI in the workspace. */
  getParsedModel<T = unknown>(uri: string, key?: string): T | undefined;
  /** Read raw source text of another document currently open/indexed in `UnifiedWorkspace`. */
  getDocumentText(uri: string): string | undefined;
  /** List all document URIs currently tracked in `UnifiedWorkspace` (optionally filtered by extension). */
  listDocumentUris(extension?: string): string[];
  /** Find a companion URI in the same directory or matching stem with one of the target extensions (e.g. `['.raw', '.dyr']`). */
  findCompanionUri(extensions: string[]): string | undefined;
}

/**
 * Declarative & custom workspace indexing configuration for `UnifiedWorkspace`.
 * Eliminates standalone per-language `*WorkspaceIndex` classes and manual `toUnified*()` adapters.
 */
export interface LanguageIndexingConfig {
  /**
   * Built-in packages, connector interfaces, and standard library models materialized into `UnifiedWorkspace`.
   */
  builtins?: DslBuiltinSymbol[] | (() => DslBuiltinSymbol[]) | undefined;
  /**
   * Custom per-document indexing hook invoked automatically by `UnifiedWorkspace` on `setDocument` / `indexDocumentText`.
   */
  indexFile?: ((ctx: DslIndexFileContext) => void) | undefined;
  /**
   * Optional CST indexer hooks (`IndexerHook[]`) used when indexing WASM GLR parse trees.
   */
  indexerHooks?: unknown[] | (() => unknown[]) | undefined;
  /**
   * Whether directory paths imply nested package scopes (e.g. Modelica `package.mo`).
   */
  packageHierarchy?: boolean | undefined;
  /**
   * Optional content predicate used by `UnifiedWorkspace` to disambiguate shared extensions (e.g. `.inp`, `.dat`, `.xml`).
   */
  canIndex?: ((uri: string, text: string) => boolean) | undefined;
  /**
   * Language-specific conventions for the generic multi-file workspace indexer.
   */
  workspaceHooks?: WorkspaceIndexingHooks | undefined;
}

/**
 * A symbol the workspace indexer should register on behalf of a language hook, without the hook
 * needing to know about `SymbolId` allocation, stable-id reuse, or Salsa change tracking.
 */
export interface SyntheticSymbolSpec {
  kind: string;
  name: string;
  ruleName: string;
  namePath?: string | undefined;
  startOffset: number;
  endOffset: number;
  metadata?: Record<string, unknown> | undefined;
  /** Force the symbol to be reported as changed even when its span is unchanged (content-derived symbols). */
  dirty?: boolean | undefined;
  /** Symbols nested directly under this one. */
  children?: SyntheticSymbolSpec[] | undefined;
}

/**
 * Hooks that let a language customise the generic `LanguageWorkspaceIndex` without the runtime
 * hard-coding any language's file layout or CST rule names.
 */
export interface WorkspaceIndexingHooks {
  /** True if `basename` (extension stripped) is a directory-package entry file (e.g. Modelica `package`). */
  isPackageEntryFile?: ((basename: string) => boolean) | undefined;
  /**
   * Reads the enclosing scope FQN declared inside a file (e.g. Modelica `within A.B;`).
   * Returns `""` for an explicit root scope, or `null` when the file declares none.
   */
  extractDeclaredScope?: { bivarianceHack(rootNode: unknown): string | null }["bivarianceHack"] | undefined;
  /** True when a file whose declared scope is the root should keep its directory-derived parent (e.g. `package.mo`). */
  keepsDirectoryScopeAtRoot?: ((uri: string) => boolean) | undefined;
  /** Resolves a pending lazily-registered file for an FQN that has no direct file mapping. */
  fallbackUriForFQN?: ((fqn: string, pendingUris: Iterable<string>) => string | undefined) | undefined;
  /** True if a pending file with `entryParentFQN` should be indexed when children of `parentFQN` are requested. */
  adoptsPendingChild?: ((parentFQN: string, entryParentFQN: string, uri: string) => boolean) | undefined;
  /** CST node types whose subtrees can never contain declarations and are skipped by the walker. */
  skipNodeTypes?: ReadonlySet<string> | undefined;
  /** Indexes a whole non-grammar resource (e.g. a tabular data file). Return `undefined` when not handled. */
  indexResource?:
    | {
        bivarianceHack(uri: string, rootNode: unknown, parentFQN: string | undefined): SyntheticSymbolSpec | undefined;
      }["bivarianceHack"]
    | undefined;
  /** Extra symbols implied by a CST node beyond the registered `indexerHooks` (e.g. `class extends X`). */
  synthesizeSymbols?:
    | {
        bivarianceHack(node: unknown, hasEnclosingSymbol: boolean): SyntheticSymbolSpec[] | undefined;
      }["bivarianceHack"]
    | undefined;
  /** True if a hydrated stub symbol is an un-named placeholder that must be discarded. */
  isCorruptedStub?: ((entry: { kind?: string; name: string }) => boolean) | undefined;
}

/**
 * Maturity classification for a ModelScript language package.
 * - "stable": Production-grade native WASM GLR parser, Salsa queries, and verification/simulation pipeline.
 * - "beta": Domain-complete parser, lowering, and IDE editor/diagram integration.
 * - "experimental": Early-stage domain parser, DAE/Modelica projection, or experimental support.
 */
export type LanguageMaturity = "stable" | "beta" | "experimental";

/** Standard LSP FoldingRangeKind values. */
export type FoldingKind = "comment" | "imports" | "region";

/** Declarative folding configuration for a grammar rule. */
export interface FoldingRuleConfig<RuleName extends string = string> {
  /** Grammar rule or terminal name to fold. */
  rule: RuleName;
  /** Optional LSP FoldingRangeKind ("comment" | "imports" | "region"). */
  kind?: FoldingKind | undefined;
  /** When true, editors should collapse this range by default on first open. */
  defaultCollapsed?: boolean | undefined;
  /** Optional placeholder text shown when folded (LSP 3.17 collapsedText). */
  collapsedText?: string | undefined;
}

/**
 * Configuration options passed to the `language(...)` function.
 * Modeled after Tree-sitter's Grammar API.
 */
/**
 * Standard BFO 2020 / IOF Core / Physical Domain IRI constants for declarative
 * `defineLanguage({ ontology: ... })` blocks without requiring an `@modelscript/ontology` dependency.
 */
export const BFO_IRIS = {
  Entity: "bfo:Entity",
  Continuant: "bfo:Continuant",
  Occurrent: "bfo:Occurrent",
  MaterialEntity: "bfo:MaterialEntity",
  Site: "bfo:Site",
  Quality: "bfo:Quality",
  Function: "bfo:Function",
  Process: "bfo:Process",
  ProcessBoundary: "bfo:ProcessBoundary",
  TemporalRegion: "bfo:TemporalRegion",
  GenericallyDependentContinuant: "bfo:GenericallyDependentContinuant",
} as const;

export const IOF_IRIS = {
  MaterialArtifact: "iof:MaterialArtifact",
  EngineeredSystem: "iof:EngineeredSystem",
  Component: "iof:Component",
  Assembly: "iof:Assembly",
  SystemInterface: "iof:SystemInterface",
  Port: "iof:Port",
  Pin: "iof:Pin",
  Flange: "iof:Flange",
  Terminal: "iof:Terminal",
  DesignSpecification: "iof:DesignSpecification",
  RequirementSpecification: "iof:RequirementSpecification",
} as const;

export const PHYSICAL_DOMAIN_IRIS = {
  ElectricalPort: "iof:ElectricalPort",
  ThermalPort: "iof:ThermalPort",
  MechanicalRotationalPort: "iof:MechanicalRotationalPort",
  MechanicalTranslationalPort: "iof:MechanicalTranslationalPort",
  HydraulicPort: "iof:HydraulicPort",
  PneumaticPort: "iof:PneumaticPort",
  SignalPort: "iof:SignalPort",
} as const;

/**
 * Declarative BFO/IOF ontology mapping block for `defineLanguage({ ontology: ... })`.
 */
export interface DeclarativeOntologyMapping {
  readonly classes?: Record<string, string> | undefined;
  readonly ports?:
    | Record<string, { readonly portClass?: string | undefined; readonly physicalDomain?: string | undefined }>
    | undefined;
  readonly processes?: readonly string[] | undefined;
  readonly requirements?: readonly string[] | undefined;
  readonly qualities?: readonly string[] | undefined;
  readonly continuants?: readonly string[] | undefined;
  readonly individuals?: readonly string[] | undefined;
}

/**
 * Configuration options passed to `defineLanguage(...)`.
 */
export interface LanguageOptions<
  RuleName extends string = string,
  FieldName extends string = string,
  QueryName extends string = string,
  ModelAttrs extends Record<string, Record<string, unknown>> = Record<string, Record<string, unknown>>,
> {
  /** The name of the language (e.g., 'modelica', 'javascript'). */
  name: string;

  /** Maturity level of this language integration ('stable' | 'beta' | 'experimental'). */
  maturity?: LanguageMaturity | undefined;

  /** Optional file path of the language source file for Direct Source AST extraction. */
  sourcePath?: string | undefined;

  /** Optional file URL (e.g. `import.meta.url`) for Direct Source AST extraction without stack-trace inspection. */
  sourceUrl?: string | URL | undefined;

  /** Optional source code text of the language file for in-memory AST extraction. */
  sourceText?: string | undefined;

  /** Internal symbol property for source path */
  [SOURCE_PATH_SYMBOL]?: string | undefined;
  /** Internal symbol property for source text */
  [SOURCE_TEXT_SYMBOL]?: string | undefined;

  /**
   * Declarative Compilation & Lowering Pipelines (e.g. DAE Flattening, BLT Decomposition)
   */
  pipelines?: Record<string, CompilationPipeline<RuleName, FieldName, QueryName, ModelAttrs>> | undefined;

  /**
   * Declarative Physical Connector Port Definitions
   */
  connectors?: Record<string, ConnectorDefinition> | undefined;

  /**
   * Domain-Specific Abstract Interpretation & Solver Domains (DAE, Simulation, Reasoner, Octagon)
   */
  domains?: Record<string, Record<string, unknown>> | undefined;

  /**
   * Declarative BFO 2020 / IOF Core / QUDT Semantic Ontology Projection Mappings
   */
  ontology?: DeclarativeOntologyMapping | undefined;

  /**
   * Declarative Dataflow & Control Flow Analysis Configuration
   */
  dataflow?: unknown;

  /**
   * A rule name or token representing the language's typical keyword structure.
   * Tree-sitter uses this for keyword extraction optimization.
   */
  word?: string | RuleBuilder<RuleName, FieldName> | undefined;

  /**
   * A dictionary of grammar rules defining the language's syntax.
   * Keys are rule names, values are functions that compose rules.
   */
  rules?: Record<RuleName, RuleBuilder<RuleName, FieldName>> | undefined;

  /**
   * Host Queries allow WASM to call out to the host environment (Node.js/V8)
   * for complex semantic resolutions (e.g. multi-file workspace lookups) via FFI.
   */
  hostQueries?:
    | Record<string, { bivarianceHack(facade: unknown, arg1: u32, arg2: u32, arg3: u32): u32 }["bivarianceHack"]>
    | undefined;

  /**
   * Tokens to skip automatically (e.g., whitespace, comments) everywhere in the grammar.
   */
  extras?: (($: Record<string, Rule<string>> & Record<RuleName, Rule<string>>) => RuleLike<string>[]) | undefined;

  /** Composable Scanner Primitives (Phase 1) */
  primitives?: ScannerPrimitives | undefined;

  /** External Scanner (Context-Sensitive Lexing) */
  externals?: (($: Record<string, Rule<string>> & Record<RuleName, Rule<string>>) => Rule<string>[]) | undefined;

  /** External scanner logic compiled down to zero-overhead AssemblyScript / WASM. */
  scanner?:
    | ExternalScannerFunction
    | { scan: ExternalScannerFunction; runAfterExtras?: boolean | undefined }
    | ((currentPos: number, scannerState: number) => number)
    | undefined;

  /**
   * Tree-sitter Parity: Rules that serve as supertypes (interfaces/abstract classes)
   * in the generated AST. Useful for aliases and unifying node queries.
   */
  supertypes?:
    | (($: Record<string, Rule<string>> & Record<RuleName, Rule<string>>) => (string | Rule<string>)[])
    | (string | Rule<string>)[]
    | undefined;

  /** Rules that should be inlined directly into their parents during codegen to reduce AST depth. */
  inline?: NoInfer<RuleName>[] | undefined;

  /** Expected GLR conflicts. Specifies arrays of rule names that can legitimately conflict. */
  conflicts?:
    | (($: Record<string, Rule<string>> & Record<RuleName, Rule<string>>) => RuleLike<string>[][])
    | NoInfer<RuleName>[][]
    | undefined;

  /** When true, any unwhitelisted grammar conflicts will throw a compilation error instead of logging a warning. */
  strictConflicts?: boolean | undefined;

  /** When true, fatal static grammar diagnostics (`undefined-rule`, `nullable-repeat`, `unproductive-rule`) throw a compilation error. */
  strictGrammar?: boolean | undefined;

  /** Default precedence/associativity matrices for conflict resolution. */
  precedences?:
    | (($: Record<string, Rule<string>> & Record<RuleName, Rule<string>>) => (string | RuleLike<string>)[][])
    | (string | RuleLike<string>)[][]
    | undefined;

  /**
   * Declarative bracket pairs for delimiter tracking, indentation, and AST balance hash.
   * Defaults to `[["{", "}"], ["[", "]"], ["(", ")"]]` if not specified.
   */
  brackets?: [string, string][] | undefined;

  /** Reserved keywords to omit from generic identifier matching. */
  reserved?:
    Record<string, ($: Record<string, Rule<string>> & Record<RuleName, Rule<string>>) => Rule<string>[]> | undefined;

  model?:
    | Partial<
        Record<
          NoInfer<RuleName>,
          Record<string, ModelProperty | ASTQueryFunction<RuleName, FieldName, QueryName, ModelAttrs>>
        >
      >
    | undefined;

  /** Queries (imperative AssemblyScript methods) */
  queries?: Record<QueryName, ASTQueryFunction<RuleName, FieldName, QueryName, ModelAttrs>> | undefined;

  /** Diagnostic Rules (imperative AssemblyScript methods) */
  lints?: Record<string, CompilerLint<RuleName, FieldName, QueryName, ModelAttrs>> | undefined;

  /** Canonical Diagnostic / Error Codes Dictionary */
  errorCodes?: Record<string, unknown> | undefined;

  /**
   * First-Class AssemblyScript / TypeScript Custom Classes
   * Injected as zero-GC `@unmanaged export class` definitions into WebAssembly linear memory.
   */
  classes?:
    | ((new (...args: never[]) => unknown) | ((...args: never[]) => unknown))[]
    | Record<string, (new (...args: never[]) => unknown) | ((...args: never[]) => unknown)>
    | undefined;

  /**
   * First-Class AssemblyScript / TypeScript Custom Helper Functions
   * Injected as exported functions into WebAssembly linear memory.
   */
  functions?: ((...args: never[]) => unknown)[] | Record<string, (...args: never[]) => unknown> | undefined;

  /**
   * Supplemental language-specific AssemblyScript runtime files
   * (e.g. Modelica-specific flattener, connection managers, or custom solvers).
   * Can be file objects with content, file objects with path, or direct file paths.
   */
  runtimeFiles?: RuntimeFileInput[] | undefined;

  /**
   * Optional directory containing supplemental AssemblyScript (.ts) runtime files
   * to automatically bundle into the WASM module.
   */
  runtimeDir?: string | undefined;

  /** Optional human-friendly display name (e.g. 'SysML v2'). Defaults to capitalized name. */
  displayName?: string | undefined;

  /** File extensions associated with this language (e.g. ['.sysml', '.sysml2']). */
  fileExtensions?: string[] | undefined;

  /**
   * Multi-format / dialect registry for languages spanning multiple text and/or binary file formats
   * (e.g. PSS/E `.raw`, `.dyr`, `.seq`, `.con`, `.idv`, `.sav`, `.out`).
   */
  formats?: Record<string, FormatDefinition<NoInfer<RuleName>>> | undefined;

  /** Dedicated Declaration & Stub Symbol Schema for Tier 1 Workspace Indexing and fast F12 */
  symbols?: Partial<Record<RuleName, SymbolConfig<FieldName>>> | undefined;

  /** Unified Workspace Indexing configuration (built-in standard libraries, custom document indexers, package hierarchy) */
  indexing?: LanguageIndexingConfig | undefined;

  /** Built-in Language Server Protocol features */
  lsp?:
    | {
        /** The file extension associated with this language (e.g. '.mo'). Defaults to '.<name>' */
        fileExtension?: string | undefined;
        /** File extensions associated with this language (e.g. ['.sysml', '.sysml2']). */
        fileExtensions?: string[] | undefined;
        /** Relative paths to light and dark mode file icons */
        icons?:
          | {
              light: string;
              dark: string;
            }
          | undefined;
        /** List of node types that can be folded, optionally with LSP kind and default-collapsed metadata */
        folding?: (NoInfer<RuleName> | FoldingRuleConfig<NoInfer<RuleName>>)[] | undefined;
        /** List of node types that define a new variable scope */
        outline?: NoInfer<RuleName>[] | undefined;
        /** Declarative GraalVM-style `SemanticCstTag` bitmask overrides per grammar rule name */
        semanticTags?: Partial<Record<NoInfer<RuleName>, number>> | undefined;
        /** AssemblyScript callback or function name for goto definition */
        definition?: string | ASTQueryFunction<RuleName, FieldName, QueryName, ModelAttrs> | undefined;
        /**
         * Language-specific custom LSP protocol handlers.
         * Handlers receive a `LanguageRequestContext` and request parameters,
         * allowing language packages to implement custom JSON-RPC endpoints
         * (e.g. CAD component extraction, geometry export, multi-body generation).
         */
        handlers?: Record<string, LanguageProtocolHandler> | undefined;
      }
    | undefined;

  /** Zero-GC Code Formatter & Unparser Configuration */
  formatting?:
    | {
        indentSize?: number | undefined;
        newlineBeforeBrace?: boolean | undefined;
        rules?: Record<string, { bivarianceHack(node: unknown, out: unknown): void }["bivarianceHack"]> | undefined;
      }
    | undefined;

  /** Declarative 2D Diagram & Visual Modeling Configuration */
  diagram?: DiagramConfig<RuleName, FieldName, QueryName, ModelAttrs> | undefined;

  /** Declarative & Programmatic Bidirectional Tabular View / Spreadsheet Editor Configuration */
  tabular?: TabularConfig<RuleName, FieldName, QueryName, ModelAttrs> | undefined;

  /** Declarative Section Schemas for `.inp`-like / INI-sectioned Engineering Decks */
  sections?: Record<string, SectionSchema> | undefined;

  /** Declarative Property Inspector Configuration */
  properties?: PropertyInspectorConfig<RuleName, FieldName, QueryName, ModelAttrs> | undefined;

  /** Declarative Control Flow Graph Nodes Configuration */
  cfgNodes?:
    | Record<
        string,
        {
          condition?: string | undefined;
          trueBranch?: string | undefined;
          falseBranch?: string | undefined;
          branchList?: string | undefined;
          isLoop?: boolean | undefined;
          isBreak?: boolean | undefined;
          isContinue?: boolean | undefined;
          isReturn?: boolean | undefined;
          tryBody?: string | undefined;
          catchBody?: string | undefined;
          finallyBody?: string | undefined;
        }
      >
    | undefined;

  /** Declarative Lattice-Based Data Flow Analysis Engine Configuration */
  analysis?:
    | Record<
        string,
        {
          lattice?: string[] | undefined;
          direction?: "forward" | "backward" | undefined;
          join?: ((...args: never[]) => unknown) | undefined;
          transfer?: ((...args: never[]) => unknown) | undefined;
        }
      >
    | undefined;

  /** Equality Saturation and E-Graph Algebraic Simplifications */
  simplification?:
    | {
        rules: (
          | {
              name: string;
              lhs: TransformCombinator | string | ((...args: never[]) => unknown);
              rhs: TransformCombinator | string | ((...args: never[]) => unknown);
            }
          | Record<string, (...args: never[]) => unknown>
          | Record<string, unknown>
        )[];
      }
    | undefined;

  /** Zero-GC Hindley-Milner Type System Engine Configuration */
  typeSystem?:
    | {
        constraints?: ASTQueryFunction<RuleName, FieldName, QueryName, ModelAttrs> | undefined;
        subtypingPredicates?:
          | (string | { bivarianceHack(db: unknown, sourceId: number, targetId: number): boolean }["bivarianceHack"])[]
          | undefined;
        customCode?: string | undefined;
      }
    | undefined;

  /** DL-Lite / Datalog Semantic Reasoning Engine Configuration */
  semantics?:
    | {
        rules?: (string | ((...args: never[]) => unknown) | object)[] | undefined;
        axioms?: (string | ((...args: never[]) => unknown) | object)[] | undefined;
        vocabularies?: string[] | undefined;
        extensions?: Record<string, string[]> | undefined;
        maxArity?: number | undefined;
        extraction?: Record<string, string> | undefined;
        typeExtraction?: Record<string, string> | undefined;
        pathResolution?:
          | {
              ownership: string;
              naming: string;
              subsetting?: string | undefined;
            }
          | boolean
          | undefined;
        reasoner?:
          | {
              maxFacts?: number | undefined;
            }
          | undefined;
      }
    | undefined;

  /** Target Hardware & Backend Code Generation Options */
  targets?:
    | {
        /** WebGPU Compute Shader Options */
        webgpu?:
          | {
              tileSize?: number | undefined;
              workgroupSize?: [number, number] | undefined;
            }
          | undefined;
        /** WebAssembly Text (WAT) Emitter Options */
        wat?:
          | {
              exportName?: string | undefined;
              simd?: boolean | undefined;
            }
          | undefined;
        /** WASM Interface Types (WIT) Generator Options */
        wit?:
          | {
              package?: string | undefined;
              world?: string | undefined;
            }
          | undefined;
        /** CUDA GPU Kernel Emitter Options */
        cuda?:
          | {
              blockSize?: number | undefined;
              gridSize?: number | undefined;
              arch?: string | undefined;
            }
          | undefined;
        /** LLVM IR Backend Options */
        llvm?:
          | {
              targetTriple?: string | undefined;
              optLevel?: number | undefined;
            }
          | undefined;
      }
    | undefined;

  /** Module System Configuration */
  moduleSystem?:
    | {
        resolve_module?: boolean | undefined;
      }
    | undefined;

  /** Error Recovery Configuration */
  recovery?:
    | {
        /** Sync tokens for error recovery anchors */
        sync?: string[] | undefined;
        /** Token names or strings treated as scope delimiters for insertion penalties */
        delimiters?: string[] | undefined;
        /** Operator strings penalized during insertion */
        operators?: string[] | undefined;
        /** Rule names classified as structural scope boundaries for unwind penalties */
        structuralRules?: NoInfer<RuleName>[] | undefined;
      }
    | undefined;

  /**
   * Polyglot Cross-Language Transformation Configuration.
   * Declares Triple Graph Grammar (TGG) rules for bidirectional model projection.
   */
  polyglot?: PolyglotConfig<RuleName, FieldName, QueryName, ModelAttrs> | undefined;

  /**
   * Declarative Model Context Protocol (MCP) Configuration.
   * Defines AI/LLM tools, resources, and prompt templates compiled to zero-copy in-WASM handlers.
   */
  mcp?: McpDeclarationConfig<RuleName, FieldName, QueryName, ModelAttrs> | undefined;

  /**
   * First-Class Language Actions & Tools.
   * Defines commands, UI manifestations (toolbar buttons, menus, hotkeys),
   * VS Code Language Model tools, and domain execution logic.
   */
  actions?: LanguageAction[] | undefined;

  /**
   * Declarative Container & Archive Configuration (.ssp, .fmu, .molib, .jar, etc.).
   * Defines custom extractor lambdas, manifest routing, and polyglot target projections.
   */
  container?: ContainerDeclaration<RuleName> | undefined;

  /**
   * Starter / scaffolding project templates contributed by this language.
   */
  templates?:
    | {
        id: string;
        title: string;
        description: string;
        category?: string | undefined;
        files: Record<string, string>;
      }[]
    | undefined;

  /**
   * Requirements & traceability configuration for spreadsheet/matrix editors.
   */
  requirements?:
    | {
        requirementRules?: string[] | undefined;
        matrixRules?: string[] | undefined;
      }
    | undefined;

  /**
   * Declarative or functional Bi-Directional Writeback configuration.
   * Defines how values edited in markdown previews, spreadsheets, property inspectors,
   * or digital thread twins are patched back into source code for this language.
   */
  writeback?: WritebackConfig | WritebackHandler | undefined;

  /**
   * Declarative Cross-Host UI Panels, Stencils, Simulation Cards, and Tree Views.
   * Consumed at build time by the ModelScript Studio (VS Code) extension generator and ModelScript Editor Vite plugin.
   */
  ui?: LanguageUiConfig | undefined;
}

/**
 * Converts a `file://` URL (such as `import.meta.url`) or `URL` instance into a local file path
 * in a browser-safe way without requiring `node:url`.
 */
export function resolveSourceUrl(url: string | URL): string {
  const raw = typeof url === "string" ? url : url.href;
  if (!raw.startsWith("file://")) return raw;
  let pathname = decodeURIComponent(raw.slice("file://".length));
  // Strip leading slash on Windows drive paths like /C:/...
  if (/^\/[A-Za-z]:\//.test(pathname)) {
    pathname = pathname.slice(1);
  }
  return pathname;
}

/**
 * Helper for passing `import.meta.url` cleanly into `language({ ...fromMeta(import.meta), ... })`
 * without relying on stack-trace inspection.
 */
export function fromMeta(meta: { url: string }): { sourceUrl: string } {
  return { sourceUrl: meta.url };
}

/**
 * Main entry point for defining a new language grammar.
 *
 * @param options The language configuration object
 * @returns The unaltered configuration object (preserves types for downstream compilation)
 */
export function language<
  RuleName extends string,
  FieldName extends string = string,
  QueryName extends string = string,
  ModelAttrs extends Record<string, Record<string, unknown>> = Record<string, Record<string, unknown>>,
>(
  options: LanguageOptions<RuleName, FieldName, QueryName, ModelAttrs>,
): LanguageOptions<RuleName, FieldName, QueryName, ModelAttrs> {
  const mutableOptions = options as LanguageOptions<RuleName, FieldName, QueryName, ModelAttrs> & {
    [SOURCE_PATH_SYMBOL]?: string | undefined;
    [SOURCE_TEXT_SYMBOL]?: string | undefined;
  };
  if (options.sourcePath) {
    mutableOptions[SOURCE_PATH_SYMBOL] = options.sourcePath;
  } else if (options.sourceUrl) {
    mutableOptions[SOURCE_PATH_SYMBOL] = resolveSourceUrl(options.sourceUrl);
  }
  if (options.sourceText) {
    mutableOptions[SOURCE_TEXT_SYMBOL] = options.sourceText;
  }

  // Auto-detect caller source file path via stack trace if not explicitly provided
  if (!mutableOptions[SOURCE_PATH_SYMBOL] && !mutableOptions[SOURCE_TEXT_SYMBOL]) {
    try {
      const err = new Error();
      if (err.stack) {
        const lines = err.stack.split("\n");
        for (let i = 1; i < lines.length; i++) {
          const line = lines[i]!;
          if (
            line.includes("/dsl.") ||
            line.includes("\\dsl.") ||
            line.includes("/dsl/") ||
            line.includes("\\dsl\\") ||
            line.includes("/packages/dsl/") ||
            line.includes("\\packages\\dsl\\") ||
            line.includes("/packages/runtime/") ||
            line.includes("\\packages\\runtime\\") ||
            line.includes("/packages/language/") ||
            line.includes("\\packages\\language\\") ||
            line.includes("node_modules") ||
            line.includes("internal/")
          ) {
            continue;
          }
          const match = line.match(/(?:file:\/\/)?(\/[^:\s)]+):(?:\d+):(?:\d+)/);
          if (match && match[1]) {
            mutableOptions[SOURCE_PATH_SYMBOL] = match[1];
            break;
          }
        }
      }
    } catch {
      // Ignore stack inspection failures in restricted runtimes
    }
  }

  return options;
}

/** Alias for `language` grammar definition */
export const grammar = language;

// ---------------------------------------------------------------------------
// Re-exports from focused sub-modules (100% backward compatibility)
// ---------------------------------------------------------------------------

export * from "./action-types.js";
export * from "./codegraph.js";
export * from "./combinators.js";
export * from "./compose.js";
export * from "./config-types.js";
export * from "./container-types.js";
export * from "./dae-types.js";
export * from "./diagram-types.js";
export * from "./lsp-types.js";
export * from "./mcp-types.js";
export * from "./primitives.js";
export * from "./query-types.js";
export * from "./scanner-types.js";
export * from "./tabular-types.js";
export * from "./tgg-types.js";
export * from "./ui-types.js";

export {
  AffineArithmeticMixin,
  CSGMixin,
  McCormickMixin,
  SparsityMixin,
  StandardAdjointMixin,
  StandardHessianMixin,
  StandardIntervalMixin,
  StandardTangentMixin,
} from "../codegen/transform_mixins.js";
