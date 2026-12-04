// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildParser,
  choice,
  createWasmParser,
  field,
  language,
  optional,
  repeat,
  semanticToken,
  seq,
} from "@modelscript/dsl";
import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LanguageWorkspaceIndex, type IndexerHook, type SymbolEntry } from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const linearTestLanguage = language({
  name: "LinearIndexerTestLang",
  rules: {
    Program: ($: any) => repeat($.PackageMember),
    PackageMember: ($: any) => choice($.PackageDecl, $.BlockDef, $.AliasDecl),
    PackageDecl: ($: any) =>
      seq(semanticToken("keyword", "package"), field("name", $.Identifier), "{", repeat($.PackageMember), "}"),
    BlockDef: ($: any) =>
      seq(
        optional("abstract"),
        semanticToken("keyword", "block"),
        field("name", $.Identifier),
        optional($.SuperClause),
        field("body", $.BlockBody),
      ),
    SuperClause: ($: any) => seq(":>", field("supertype", $.QualifiedName)),
    BlockBody: ($: any) => seq("{", repeat($.BodyMember), "}"),
    BodyMember: ($: any) => choice($.PartUsage, $.MarkerRef, $.SelfRef, $.AliasDecl),
    PartUsage: ($: any) =>
      seq(
        optional(field("direction", choice("in", "out"))),
        optional("derived"),
        semanticToken("keyword", "part"),
        optional(field("name", $.Identifier)),
        optional($.TypeClause),
        optional(field("bounds", $.MultiplicitySpec)),
        ";",
      ),
    TypeClause: ($: any) => seq(":", field("target", $.QualifiedName)),
    MultiplicitySpec: ($: any) => seq("[", field("lower", $.NumberLit), "..", field("upper", $.NumberLit), "]"),
    MarkerRef: ($: any) => seq("marker", ";"),
    SelfRef: ($: any) => seq("tag", $.Identifier, ";"),
    AliasDecl: ($: any) => seq("alias", field("name", $.Identifier), "for", field("target", $.QualifiedName), ";"),
    QualifiedName: ($: any) => seq($.Identifier, repeat(seq("::", $.Identifier))),
    Identifier: ($: any) => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    NumberLit: ($: any) => semanticToken("number", /[0-9]+/),
  },
  symbols: {
    PackageDecl: { name: "name", kind: "Package", scope: true },
    BlockDef: { name: "name", kind: "Definition", scope: true },
    PartUsage: { name: "name", kind: "Usage", scope: false },
  },
  extras: ($: any) => [/\s+/],
});

const testHooks: (IndexerHook & { canExtractLinearFast?: boolean })[] = [
  {
    ruleName: "PackageDecl",
    kind: "Package",
    namePath: "name",
    exportPaths: [""],
    inheritPaths: [],
    metadataFieldPaths: {},
  },
  {
    ruleName: "BlockDef",
    kind: "Definition",
    namePath: "name",
    exportPaths: ["$self"],
    inheritPaths: [],
    metadataFieldPaths: {
      defKind: "",
      isAbstract: "isAbstract",
    },
  },
  {
    ruleName: "SuperClause",
    kind: "Reference",
    namePath: "supertype",
    exportPaths: [],
    inheritPaths: [],
    metadataFieldPaths: {},
  },
  {
    ruleName: "PartUsage",
    kind: "Usage",
    namePath: "name",
    exportPaths: [],
    inheritPaths: [],
    metadataFieldPaths: {
      usageKind: "",
      direction: "direction",
      isDerived: "isDerived",
      lowerBound: "bounds.lower",
      upperBound: "bounds.upper",
    },
  },
  {
    ruleName: "TypeClause",
    kind: "Reference",
    namePath: "target",
    exportPaths: [],
    inheritPaths: [],
    metadataFieldPaths: {},
  },
  {
    ruleName: "MarkerRef",
    kind: "Reference",
    namePath: "",
    exportPaths: [],
    inheritPaths: [],
    metadataFieldPaths: {},
  },
  {
    ruleName: "SelfRef",
    kind: "Reference",
    namePath: "$self",
    exportPaths: [],
    inheritPaths: [],
    metadataFieldPaths: {},
  },
  {
    ruleName: "AliasDecl",
    kind: "Alias",
    namePath: "name",
    exportPaths: [],
    inheritPaths: ["target"],
    metadataFieldPaths: {
      target: "target",
    },
  },
];

function assertSymbolIndexesEqual(linear: LanguageWorkspaceIndex, slow: LanguageWorkspaceIndex, label: string): void {
  const idxL = linear.getIndex({ eager: true });
  const idxS = slow.getIndex({ eager: true });
  assert.equal(idxL.symbols.size, idxS.symbols.size, `${label}: symbol count must match`);

  for (const [id, symL] of idxL.symbols.entries()) {
    const symS = idxS.symbols.get(id);
    assert.ok(symS, `${label}: missing symbol id=${id}`);
    const fields: (keyof SymbolEntry)[] = [
      "id",
      "kind",
      "name",
      "ruleName",
      "namePath",
      "fieldName",
      "parentId",
      "resourceId",
      "startOffset",
      "endOffset",
      "fieldRanges",
      "exports",
      "inherits",
      "metadata",
      "merkleLow",
      "merkleHigh",
    ];
    for (const key of fields) {
      assert.deepEqual(
        symL[key],
        symS[key],
        `${label}: mismatch on '${key}' for symbol id=${id} (${symL.ruleName} '${symL.name}')`,
      );
    }
    assert.deepEqual(symL, symS, `${label}: full entry mismatch for symbol id=${id}`);
  }

  assert.deepEqual(idxL.byName, idxS.byName, `${label}: byName map mismatch`);
  assert.deepEqual(idxL.childrenOf, idxS.childrenOf, `${label}: childrenOf map mismatch`);
}

describe("LanguageWorkspaceIndex — Linear-Memory Extraction & Parity", () => {
  const tmpDir = path.join(__dirname, "scratch_build_linear_indexer");
  let parser: Awaited<ReturnType<typeof createWasmParser>>["parser"];

  before(async () => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    fs.mkdirSync(tmpDir, { recursive: true });

    const result = buildParser(linearTestLanguage as any);
    for (const file of result.assemblyScriptFiles) {
      const destPath = path.join(tmpDir, file.filename);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, file.content);
    }
    fs.writeFileSync(path.join(tmpDir, "bindings.js"), result.javascriptWrapper.js);

    const ascPath = path.resolve(__dirname, "../../../node_modules/.bin/asc");
    const parserTs = path.join(tmpDir, "parser.ts");
    const outWasm = path.join(tmpDir, "parser.wasm");
    const [ascBin, ...ascPrefixArgs] = ascPath.startsWith("npx") ? ["npx", "asc"] : [ascPath];
    childProcess.execFileSync(
      ascBin,
      [
        ...ascPrefixArgs,
        parserTs,
        "-o",
        outWasm,
        "--exportRuntime",
        "--enable",
        "threads",
        "--enable",
        "simd",
        "--runtime",
        "stub",
        "--optimize",
        "--noAssert",
      ],
      { cwd: tmpDir, stdio: "pipe" },
    );

    const loaded = await createWasmParser(outWasm);
    parser = loaded.parser;
  });

  after(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("precomputes canExtractLinearFast flag on simple/Reference hooks vs full hooks", () => {
    new LanguageWorkspaceIndex(testHooks);
    const byRule = new Map(testHooks.map((h) => [h.ruleName, h]));
    assert.equal(byRule.get("SuperClause")?.canExtractLinearFast, true);
    assert.equal(byRule.get("TypeClause")?.canExtractLinearFast, true);
    assert.equal(byRule.get("MarkerRef")?.canExtractLinearFast, true);
    assert.equal(byRule.get("SelfRef")?.canExtractLinearFast, true);

    assert.equal(byRule.get("PackageDecl")?.canExtractLinearFast, false);
    assert.equal(byRule.get("BlockDef")?.canExtractLinearFast, false);
    assert.equal(byRule.get("PartUsage")?.canExtractLinearFast, false);
    assert.equal(byRule.get("AliasDecl")?.canExtractLinearFast, false);
  });

  it("produces bit-for-bit identical SymbolEntry fields between linear-memory walk and SyntaxNode.children walk", () => {
    const source = [
      "package VehicleSystem {",
      "  abstract block Vehicle :> Base::Thing {",
      "    in part mass : ScalarValues::Real [1..1];",
      "    out derived part wheel : Wheel [4..4];",
      "    part : AnonymousType;",
      "    marker;",
      "    tag powerTrain;",
      "    alias MassAlias for mass;",
      "  }",
      "  block Wheel {",
      "    part radius : ScalarValues::Real;",
      "  }",
      "  alias VehAlias for VehicleSystem::Vehicle;",
      "}",
    ].join("\n");

    const tree = parser.parse(source);
    assert.ok(tree?.rootNode, "Expected parsed rootNode");

    const wsLinear = new LanguageWorkspaceIndex(testHooks, {
      skipNodeTypes: new Set(["NumberLit"]),
    });
    const wsSlow = new LanguageWorkspaceIndex(testHooks, {
      skipNodeTypes: new Set(["NumberLit"]),
      synthesizeSymbols: () => undefined,
    });

    const uri = "file:///vehicle.test";
    wsLinear.register(uri, () => tree.rootNode as any);
    wsLinear.ensureIndexed(uri);

    wsSlow.register(uri, () => tree.rootNode as any);
    wsSlow.ensureIndexed(uri);

    assertSymbolIndexesEqual(wsLinear, wsSlow, "LinearTestLang");

    // Sanity check specific extracted values
    const idx = wsLinear.getIndex({ eager: true });
    const masses = (idx.byName.get("mass") ?? []).map((id) => idx.symbols.get(id)!);
    assert.equal(masses.length, 1);
    assert.equal(masses[0]!.metadata["direction"], "in");
    assert.equal(masses[0]!.metadata["lowerBound"], "1");
    assert.equal(masses[0]!.metadata["upperBound"], "1");

    const markerIds = idx.byName.get("MarkerRef") ?? [];
    assert.equal(markerIds.length, 1);
    assert.equal(idx.symbols.get(markerIds[0]!)?.fieldRanges, undefined);

    const selfTagIds = idx.byName.get("tag powerTrain;") ?? [];
    assert.equal(selfTagIds.length, 1);
    assert.ok(idx.symbols.get(selfTagIds[0]!)?.fieldRanges?.["$self"]);
  });

  it("preserves SymbolIds, Merkle/dirty-range invalidation, and parity across reindexDocument", () => {
    const srcV1 = [
      "package Model {",
      "  block Alpha {",
      "    in part a : Real [0..1];",
      "    part b : Integer;",
      "  }",
      "  block Beta {",
      "    part c : Boolean;",
      "  }",
      "}",
    ].join("\n");

    const srcV2 = [
      "package Model {",
      "  block Alpha {",
      "    in part a : Real [0..1];",
      "    part b : String;",
      "  }",
      "  block Beta {",
      "    part c : Boolean;",
      "  }",
      "}",
    ].join("\n");

    const wsLinear = new LanguageWorkspaceIndex(testHooks);
    const wsSlow = new LanguageWorkspaceIndex(testHooks, { synthesizeSymbols: () => undefined });
    const uri = "file:///incremental.test";

    const tree1 = parser.parse(srcV1)!;
    wsLinear.register(uri, () => tree1.rootNode as any);
    wsLinear.ensureIndexed(uri);
    wsSlow.register(uri, () => tree1.rootNode as any);
    wsSlow.ensureIndexed(uri);
    wsLinear.takeGlobalChangedIds();
    wsSlow.takeGlobalChangedIds();
    wsLinear.takeLazyChangedIds();
    wsSlow.takeLazyChangedIds();

    const idxBefore = wsLinear.getIndex({ eager: true });
    const betaIdBefore = idxBefore.byName.get("Beta")![0]!;
    const aIdBefore = idxBefore.byName.get("a")![0]!;

    const editStart = srcV1.indexOf("Integer");
    const editEnd = editStart + "String".length;
    const tree2 = parser.parse(srcV2)!;
    const dirtyRanges = [{ startOffset: editStart, endOffset: editEnd }];

    wsLinear.reindexDocument(uri, () => tree2.rootNode as any, dirtyRanges, srcV2.length - srcV1.length);
    wsSlow.reindexDocument(uri, () => tree2.rootNode as any, dirtyRanges, srcV2.length - srcV1.length);

    assertSymbolIndexesEqual(wsLinear, wsSlow, "IncrementalReindex");

    const idxAfter = wsLinear.getIndex({ eager: true });
    assert.equal(idxAfter.byName.get("Beta")![0], betaIdBefore, "Unchanged sibling block must keep SymbolId");
    assert.equal(idxAfter.byName.get("a")![0], aIdBefore, "Unchanged sibling part must keep SymbolId");

    // Deleted type reference "Integer" must be removed from byName and replaced by "String"
    assert.equal(idxAfter.byName.get("Integer")?.length ?? 0, 0);
    assert.equal(idxAfter.byName.get("String")?.length ?? 0, 1);

    const changedL = wsLinear.takeGlobalChangedIds()!;
    const changedS = wsSlow.takeGlobalChangedIds()!;
    assert.deepEqual(changedL.changedIds, changedS.changedIds, "Changed IDs after dirty-range reindex must match");
    assert.deepEqual(
      changedL.structuralChangedIds,
      changedS.structuralChangedIds,
      "Structural changed IDs after dirty-range reindex must match",
    );
    assert.equal(changedL.changedIds.has(betaIdBefore), false, "Unchanged Beta outside dirty range must stay clean");
  });

  it("matches SysML2 WASM GLR parser SymbolEntries when sysml2 parser.wasm is built", async () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const sysmlWasm = path.join(repoRoot, "languages", "sysml2", "dist", "parser.tables.bin");
    if (!fs.existsSync(sysmlWasm)) return;

    const sysmlFactorySpec = ["..", "..", "..", "languages", "sysml2", "src", "factory.js"].join("/");
    const mod = (await import(sysmlFactorySpec)) as {
      createSysML2WorkspaceIndex: () => LanguageWorkspaceIndex;
    };
    const { parser: sysmlParser } = await createWasmParser(sysmlWasm);

    const sampleSysml = `
      standard library package SampleLib {
        private import ScalarValues::*;
        abstract part def Vehicle {
          attribute mass : Real[1];
          part engine : Engine;
          ref part driver : Person subsets passengers;
        }
        part def Engine {
          attribute power : Real default := 150;
          port shaft : TorquePort;
        }
        port def TorquePort {
          in item torque : Real;
        }
        part def Car :> Vehicle {
          part :>> engine : TurboEngine;
        }
        alias Auto for Car;
      }
    `;

    const tree = sysmlParser.parse(sampleSysml);
    assert.ok(tree?.rootNode);

    const wsLinear = mod.createSysML2WorkspaceIndex();
    const hooks = Array.from((wsLinear as unknown as { hookMap: Map<string, IndexerHook> }).hookMap.values());
    const skipNodeTypes = (wsLinear as unknown as { wsHooks: { skipNodeTypes?: ReadonlySet<string> } }).wsHooks
      .skipNodeTypes;
    const wsSlow = new LanguageWorkspaceIndex(hooks, {
      skipNodeTypes,
      synthesizeSymbols: () => undefined,
    });

    const uri = "file:///sample.sysml";
    wsLinear.register(uri, () => tree.rootNode as any);
    wsLinear.ensureIndexed(uri);
    wsSlow.register(uri, () => tree.rootNode as any);
    wsSlow.ensureIndexed(uri);

    assertSymbolIndexesEqual(wsLinear, wsSlow, "SysML2Sample");
  });
});
