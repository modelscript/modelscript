// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import { getOwl2Imports, getOwl2OntologyIri, owl2Language, resolveOwl2Entity } from "../src/index.js";

const foundationOntology = `
Prefix(: = <http://example.org/foundation#>)
Prefix(owl: = <http://www.w3.org/2002/07/owl#>)

Ontology(<http://example.org/foundation>
  Declaration(Class(:Entity))
  Declaration(Class(:System))
  Declaration(ObjectProperty(:hasComponent))
  Declaration(DataProperty(:identifier))
)
`;

const droneOntology = `
Prefix(: = <http://example.org/drone#>)
Prefix(f: = <http://example.org/foundation#>)

Ontology(<http://example.org/drone>
  Import(<http://example.org/foundation>)

  Declaration(Class(:Quadcopter))
  Declaration(Class(:Rotor))
  Declaration(ObjectProperty(:hasRotor))
  Declaration(DataProperty(:maxThrust))
  Declaration(NamedIndividual(:drone_alpha))

  SubClassOf(:Quadcopter f:System)
  SubClassOf(:Rotor f:Entity)
)
`;

test("OWL2 UnifiedWorkspace: Indexes ontologies, classes, properties, individuals, and imports", () => {
  const ws = new UnifiedWorkspace(owl2Language);
  assert.equal(ws.fileCount, 0);

  // 1. Index foundation ontology
  ws.setDocument("file:///workspace/foundation.ofn", foundationOntology);
  const foundIdx = ws.getFileIndex("file:///workspace/foundation.ofn")!;
  assert.equal(ws.fileCount, 1);
  assert.equal(getOwl2OntologyIri(ws, "file:///workspace/foundation.ofn"), "http://example.org/foundation");
  assert.ok(foundIdx.byName.has("Entity"));
  assert.ok(foundIdx.byName.has("System"));
  assert.ok(foundIdx.byName.has("hasComponent"));
  assert.ok(foundIdx.byName.has("identifier"));

  // 2. Index drone ontology
  ws.setDocument("file:///workspace/drone.ofn", droneOntology);
  const droneIdx = ws.getFileIndex("file:///workspace/drone.ofn")!;
  assert.equal(ws.fileCount, 2);
  assert.equal(getOwl2OntologyIri(ws, "file:///workspace/drone.ofn"), "http://example.org/drone");
  assert.ok(droneIdx.byName.has("Quadcopter"));
  assert.ok(droneIdx.byName.has("drone_alpha"));

  // Verify imports
  const imports = getOwl2Imports(ws, "file:///workspace/drone.ofn");
  assert.equal(imports.length, 1);
  assert.equal(imports[0], "http://example.org/foundation");

  // 3. Resolve local entities
  const droneClass = resolveOwl2Entity(ws, "Quadcopter", "file:///workspace/drone.ofn");
  assert.ok(droneClass);
  assert.equal(droneClass.name, "Quadcopter");
  assert.equal(droneClass.kind, "Class");

  const indiv = resolveOwl2Entity(ws, "drone_alpha", "file:///workspace/drone.ofn");
  assert.ok(indiv);
  assert.equal(indiv.name, "drone_alpha");
  assert.equal(indiv.kind, "Individual");

  // 4. Resolve imported entities across ontologies
  const importedSystem = resolveOwl2Entity(ws, "System", "file:///workspace/drone.ofn");
  assert.ok(importedSystem);
  assert.equal(importedSystem.name, "System");
  assert.equal(importedSystem.namePath, "http://example.org/foundation#System");

  const importedProp = resolveOwl2Entity(ws, "hasComponent", "file:///workspace/drone.ofn");
  assert.ok(importedProp);
  assert.equal(importedProp.kind, "ObjectProperty");

  // 5. Verify unified symbol index
  const unified = ws.getIndex();
  assert.ok(unified.byName.has("Entity"));
  assert.ok(unified.byName.has("Quadcopter"));
  assert.ok(unified.symbols.size >= 8);
});

test("OWL2 UnifiedWorkspace: CST-first indexing emits exact spans and fieldRanges from WASM CST", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { createWasmParser } = await import("../src-gen/bindings.js");

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const tablesPath = path.join(__dirname, "../dist/parser.tables.bin");
  const wasmPath = fs.existsSync(tablesPath) ? tablesPath : path.join(__dirname, "../dist/parser.wasm");
  const wasmBytes = fs.readFileSync(wasmPath);
  const { parser } = await createWasmParser(wasmBytes);

  const tree = parser.parse(droneOntology);
  assert.ok(tree?.rootNode);
  assert.equal(tree.rootNode.hasError, false);

  const ws = new UnifiedWorkspace(owl2Language);
  ws.indexDocumentText("file:///workspace/drone.ofn", droneOntology, "owl2", tree);
  const droneIdx = ws.getFileIndex("file:///workspace/drone.ofn")!;
  assert.equal(getOwl2OntologyIri(ws, "file:///workspace/drone.ofn"), "http://example.org/drone");
  assert.deepEqual(getOwl2Imports(ws, "file:///workspace/drone.ofn"), ["http://example.org/foundation"]);

  const quadSym = Array.from(droneIdx.symbols.values()).find((s) => s.name === "Quadcopter");
  assert.ok(quadSym, "Expected Class symbol Quadcopter");
  assert.equal(
    droneOntology.slice(quadSym.fieldRanges!.name!.startOffset, quadSym.fieldRanges!.name!.endOffset),
    ":Quadcopter",
  );
  assert.ok(droneOntology.slice(quadSym.startOffset, quadSym.endOffset).startsWith("Declaration("));

  const propSym = Array.from(droneIdx.symbols.values()).find((s) => s.name === "hasRotor");
  assert.ok(propSym, "Expected ObjectProperty symbol hasRotor");
  assert.equal(
    droneOntology.slice(propSym.fieldRanges!.name!.startOffset, propSym.fieldRanges!.name!.endOffset),
    ":hasRotor",
  );

  // Error CST should gracefully fall back to scanner
  const errorTree = { rootNode: { type: "OntologyDocument", hasError: true, children: [] } };
  ws.indexDocumentText("file:///workspace/foundation.ofn", foundationOntology, "owl2", errorTree);
  const foundIdx = ws.getFileIndex("file:///workspace/foundation.ofn")!;
  assert.ok(foundIdx.byName.has("Entity"));
  assert.ok(foundIdx.byName.has("System"));
});
