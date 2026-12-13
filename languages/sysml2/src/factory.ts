// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bridge module connecting polyglot-generated SysML2 artifacts to
// the LSP pipeline. Mirrors packages/core/src/compiler/modelica/metascript-bridge.ts.

import { buildPolyglotDiagram, type PolyglotDiagramData } from "@modelscript/diagram/builder";
import { extractGraphicsConfig, extractIndexerHooks, extractQueryHooksMap, extractRefHooks } from "@modelscript/dsl";
import { LanguageWorkspaceIndex, QueryEngine, type VerificationResult } from "@modelscript/runtime";
import { sysml2Language } from "./language.js";
import {
  sysml2DefinitionKinds,
  sysml2RedefinitionRules,
  sysml2StandaloneChildKinds,
  sysml2StructuralKinds,
  sysml2SubclassificationRules,
  sysml2SubsettingRules,
  sysml2TypingRules,
  sysml2UsageKinds,
  sysml2Views,
} from "./views.js";

interface GlobalSysml2Fallbacks {
  __sysml2IndexerHooksFallback?: ReturnType<typeof extractIndexerHooks>;
  __sysml2QueryHooksFallback?: ReturnType<typeof extractQueryHooksMap>;
  __sysml2RefHooksFallback?: ReturnType<typeof extractRefHooks>;
}
const globalFallbacks = globalThis as unknown as GlobalSysml2Fallbacks;

interface Sysml2FactoryMetadata {
  allIndexerHooks: ReturnType<typeof extractIndexerHooks>;
  queryHooks: ReturnType<typeof extractQueryHooksMap>;
  gfxConfig: ReturnType<typeof extractGraphicsConfig>;
}

let cachedMetadata: Sysml2FactoryMetadata | null = null;

function getSysml2Metadata(): Sysml2FactoryMetadata {
  if (cachedMetadata) return cachedMetadata;
  const rawIndexerHooks = extractIndexerHooks(sysml2Language) ?? globalFallbacks.__sysml2IndexerHooksFallback ?? [];
  // Preserve primary declaration/alias hooks (e.g. AliasMember's `kind: "Alias"` on `memberName`) when
  // an inner `ref(...)` inside the same rule also emits a secondary `kind: "Reference"` hook.
  const indexerHooks = rawIndexerHooks
    .filter((h) => !(h.ruleName === "AliasMember" && h.kind === "Reference"))
    .map((h) =>
      h.ruleName === "AliasMember"
        ? {
            ...h,
            inheritPaths: h.inheritPaths?.length ? h.inheritPaths : ["memberElement"],
            metadataFieldPaths: {
              ...h.metadataFieldPaths,
              memberElement: "memberElement",
            },
          }
        : h,
    );
  const resolvedQueryHooks =
    extractQueryHooksMap(sysml2Language) ?? globalFallbacks.__sysml2QueryHooksFallback ?? new Map();
  const refHooks = extractRefHooks(sysml2Language) ?? globalFallbacks.__sysml2RefHooksFallback ?? [];
  const resolvedGfxConfig = extractGraphicsConfig(sysml2Language) ?? {};

  // Convert refHooks into indexerHooks so reference nodes get indexed too.
  // The resolver needs reference entries in the index to detect unresolved refs.
  const defRuleNames = new Set(indexerHooks.map((h) => h.ruleName));
  const refAsIndexerHooks = (refHooks ?? [])
    .filter((rh) => !defRuleNames.has(rh.ruleName))
    .map((rh) => ({
      ruleName: rh.ruleName,
      kind: "Reference",
      namePath: rh.namePath,
      exportPaths: [],
      inheritPaths: [],
      metadataFieldPaths: {},
    }));
  cachedMetadata = {
    allIndexerHooks: [...indexerHooks, ...refAsIndexerHooks],
    queryHooks: resolvedQueryHooks,
    gfxConfig: resolvedGfxConfig,
  };
  return cachedMetadata;
}

export const queryHooks: ReturnType<typeof extractQueryHooksMap> = new Proxy(new Map(), {
  get(_target, prop) {
    const target = getSysml2Metadata().queryHooks;
    const val = Reflect.get(target, prop, target);
    return typeof val === "function" ? val.bind(target) : val;
  },
});

export const gfxConfig: ReturnType<typeof extractGraphicsConfig> = new Proxy(
  {} as ReturnType<typeof extractGraphicsConfig>,
  {
    get(_target, prop) {
      return Reflect.get(getSysml2Metadata().gfxConfig, prop);
    },
    has(_target, prop) {
      return Reflect.has(getSysml2Metadata().gfxConfig, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(getSysml2Metadata().gfxConfig);
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getSysml2Metadata().gfxConfig, prop);
    },
  },
);

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KERML_STDLIB_URI, kermlStdlibEntries } from "../src-gen/kerml-snapshot.js";
export { KERML_STDLIB_URI, kermlStdlibEntries };

/**
 * Creates a configured LanguageWorkspaceIndex for SysML2.
 */
export function createSysML2WorkspaceIndex(): LanguageWorkspaceIndex {
  return new LanguageWorkspaceIndex(getSysml2Metadata().allIndexerHooks, {
    skipNodeTypes: new Set([
      "Documentation",
      "TextualRepresentation",
      "LiteralInteger",
      "LiteralRational",
      "LiteralString",
      "LiteralBoolean",
      "LiteralInfinity",
    ]),
  });
}

/**
 * Loads and registers the embedded KerML standard library stubs (ScalarValues, ISQ)
 * into a SysML2 LanguageWorkspaceIndex.
 *
 * Uses the pre-compiled snapshot for instant 0ms startup without CST parsing,
 * falling back to parser.parse() if the snapshot is unavailable.
 */
export function loadEmbeddedKerMLStdlib(
  workspaceIndex: LanguageWorkspaceIndex,
  parser?: {
    parse(
      text: string,
    ): { rootNode?: ReturnType<NonNullable<Parameters<LanguageWorkspaceIndex["register"]>[1]>> } | null | undefined;
  },
): string | null {
  // Fast path: Ingest pre-compiled snapshot without parsing (0ms cold start, browser-safe)
  if (Array.isArray(kermlStdlibEntries) && kermlStdlibEntries.length > 0) {
    workspaceIndex.registerPrecompiledEntries(KERML_STDLIB_URI, kermlStdlibEntries);
    return KERML_STDLIB_URI;
  }

  // Fallback: Read and parse KerML.sysml dynamically if parser is provided
  if (parser) {
    try {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const kermlPath = path.resolve(currentDir, "../stdlib/KerML.sysml");
      if (fs.existsSync(kermlPath)) {
        const text = fs.readFileSync(kermlPath, "utf-8");
        const uri = "sysml2://stdlib/KerML.sysml";
        workspaceIndex.register(uri, () => {
          const tree = parser.parse(text);
          return tree?.rootNode ?? null;
        });
        return uri;
      }
    } catch {
      /* ignore in non-filesystem environments */
    }
  }
  return null;
}

/**
 * Creates a shared SysML2 LanguageWorkspaceIndex pre-hydrated once with the embedded
 * KerML/OMG standard library so batch runners and MCP callers can `register(uri, ...)`
 * -> query -> `clear(uri)` without re-hydrating stdlib symbols on every file.
 */
export function createSharedSysML2StdlibWorkspace(
  parser?: Parameters<typeof loadEmbeddedKerMLStdlib>[1],
): LanguageWorkspaceIndex {
  const ws = createSysML2WorkspaceIndex();
  const stdlibUri = loadEmbeddedKerMLStdlib(ws, parser);
  if (stdlibUri) {
    ws.ensureIndexed(stdlibUri);
  }
  return ws;
}

/**
 * Creates a configured QueryEngine for a given SysML2 SymbolIndex.
 */
export function createSysML2QueryEngine(
  index: ConstructorParameters<typeof QueryEngine>[0],
  tree?: NonNullable<ConstructorParameters<typeof QueryEngine>[2]>["tree"],
  cacheStore?: NonNullable<ConstructorParameters<typeof QueryEngine>[2]>["cacheStore"],
  maxMemos?: number,
): QueryEngine {
  return new QueryEngine(index, queryHooks as ConstructorParameters<typeof QueryEngine>[1], {
    tree,
    cacheStore,
    ...(maxMemos !== undefined && { maxMemos }),
  });
}

/**
 * Builds X6-compatible diagram data for a SysML2 document.
 * Uses the generic polyglot diagram builder with SysML2's graphics config.
 *
 * @param index        The unified symbol index.
 * @param documentUri  The document URI to limit scope to.
 * @param resolver     Optional ScopeResolver for edge source/target resolution.
 */
export function buildSysML2DiagramData(
  index: Parameters<typeof buildPolyglotDiagram>[0],
  documentUri: string,
  resolver?: Parameters<typeof buildPolyglotDiagram>[3],
  diagramType:
    | "All"
    | "BDD"
    | "IBD"
    | "StateMachine"
    | "Activity"
    | "UseCase"
    | "Requirement"
    | "Parametric"
    | "Sequence"
    | "Package"
    | string = "All",
): PolyglotDiagramData {
  return buildPolyglotDiagram(
    index,
    gfxConfig as Parameters<typeof buildPolyglotDiagram>[1],
    documentUri,
    resolver,
    diagramType,
    {
      customProjections: sysml2Views,
      structuralKinds: sysml2StructuralKinds,
      standaloneKinds: sysml2StandaloneChildKinds,
      usageKinds: sysml2UsageKinds,
      definitionKinds: sysml2DefinitionKinds,
      typingRules: sysml2TypingRules,
      subclassificationRules: sysml2SubclassificationRules,
      subsettingRules: sysml2SubsettingRules,
      redefinitionRules: sysml2RedefinitionRules,
      inModelDiscovery: {
        rule: "ViewDefinition",
        nameField: "name",
      },
    },
  );
}

export interface VerificationDiagnostic {
  severity: number;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  message: string;
  source: string;
}

/**
 * Transforms VerificationRunner results into LSP Diagnostic objects.
 * Maps solver constraint violations and dynamic requirement failures back
 * to their SysML source locations.
 */
export function emitVerificationDiagnostics(
  results: VerificationResult[],
  db: {
    symbols: {
      get(
        id: NonNullable<VerificationResult["constraintId"]>,
      ): { startOffset?: number | undefined; endOffset?: number | undefined } | undefined;
    };
  },
  _documentUri: string,
  positions: {
    charOffsetToPosition?(offset: number): { line: number; character: number };
    offsetToPosition?(offset: number): { line: number; character: number };
  },
): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];

  for (const vr of results) {
    if (!vr.constraintId) continue;

    let start = { line: 0, character: 0 };
    let end = { line: 0, character: 10 };

    const targetId = vr.constraintId;
    const targetNode = db.symbols.get(targetId);

    if (targetNode) {
      const startOff = targetNode.startOffset;
      const endOff = targetNode.endOffset;
      if (typeof startOff === "number" && typeof endOff === "number") {
        const toPos = (off: number) =>
          positions.charOffsetToPosition ? positions.charOffsetToPosition(off) : positions.offsetToPosition!(off);
        const s = toPos(startOff);
        const e = toPos(endOff);
        if (!isNaN(s.line) && !isNaN(e.line)) {
          start = s;
          end = e;
        }
      }
    }

    if (!vr.isSatisfied) {
      let diagMsg: string;
      if (vr.requirementName && vr.message) {
        diagMsg = `Requirement '${vr.requirementName}' violated: ${vr.message.replace(/^Requirement violated: /, "")}`;
      } else if (vr.message) {
        diagMsg = vr.message;
      } else {
        diagMsg = `Requirement constraint violated over the simulation trajectory.`;
      }

      diagnostics.push({
        severity: 1, // DiagnosticSeverity.Error
        range: { start, end },
        message: diagMsg,
        source: "sysml2-verifier",
      });
    }
  }

  return diagnostics;
}

export { getSysmlParser } from "./sysml2-dae-lowerer.js";
