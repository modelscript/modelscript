#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * std-layers.mjs — Verify downward-only dependency layering in packages/compiler/std.
 *
 * Usage:
 *   node scripts/lint/std-layers.mjs [--strict] [--json]
 *
 * Layers (lower number = lower/more foundational layer; imports may only go to <= layer):
 *   0: core
 *   1: alloc, collections, sync, rand, io, units, test
 *   2: text, data, math, linalg, graph, solve
 *   3: numeric (sci non-domain), dae, tensor, nn, ml, gpu, control
 *   4: verify (formal solvers), knowledge (formal ontology/shacl/sparql/dl/reasoner),
 *      domain (robotics, sci/power-*), interop, query (incremental)
 *   5: platform (gfx, media, present, fs, net, os, runtime, sys)
 */
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const stdRoot = path.join(repoRoot, "packages/compiler/std");

const LAYER_MAP = {
  // Layer 0
  core: 0,
  // Layer 1
  alloc: 1,
  collections: 1,
  sync: 1,
  io: 1,
  // Layer 2
  text: 2,
  data: 2,
  math: 2,
  linalg: 2,
  graph: 2,
  rand: 2,
  test: 2,
  units: 2,
  // Layer 3
  numeric: 3,
  sci: 3,
  dae: 3,
  tensor: 3,
  nn: 3,
  ml: 3,
  gpu: 3,
  control: 3,
  // Layer 4
  solve: 4,
  verify: 4,
  formal: 4,
  knowledge: 4,
  domain: 4,
  robotics: 4,
  interop: 4,
  query: 4,
  incremental: 4,
  cad: 4,
  diagram: 4,
  exchange: 4,
  // Layer 5
  platform: 5,
  gfx: 5,
  media: 5,
  present: 5,
  fs: 5,
  net: 5,
  os: 5,
  runtime: 5,
  sys: 5,
};

// Subpath overrides for current pre-Phase-3 split namespaces
function getLayerAndNs(relFromStd) {
  const norm = relFromStd.replace(/\\/g, "/");
  const parts = norm.split("/");
  const top = parts[0];

  if (
    top === "sci" &&
    parts[1] &&
    (parts[1].startsWith("power-") ||
      parts[1] === "twin.ms" ||
      parts[1] === "uq.ms" ||
      parts[1] === "uq-twin.ms" ||
      parts[1] === "fluids-biochem-em.ms")
  ) {
    return { ns: "domain(sci)", layer: 4 };
  }
  if (top === "formal" && parts[1]) {
    const knowledgeFiles = new Set([
      "ontology.ms",
      "ontology-ext.ms",
      "shacl.ms",
      "sparql-bgp.ms",
      "dl.ms",
      "reasoner.ms",
      "taxonomy.ms",
      "catalog.ms",
    ]);
    if (knowledgeFiles.has(parts[1])) {
      return { ns: "knowledge(formal)", layer: 4 };
    }
  }
  const layer = LAYER_MAP[top];
  return { ns: top, layer: layer !== undefined ? layer : -1 };
}

function walkMs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMs(full, out);
    else if (ent.isFile() && ent.name.endsWith(".ms")) out.push(full);
  }
  return out;
}

const IMPORT_RE = /^\s*import\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']/gm;

const files = walkMs(stdRoot).sort();
const violations = [];
const unknown = [];
let totalImports = 0;

for (const file of files) {
  const rel = path.relative(stdRoot, file).replace(/\\/g, "/");
  const srcInfo = getLayerAndNs(rel);
  if (srcInfo.layer < 0) {
    unknown.push({ file: rel, ns: srcInfo.ns });
    continue;
  }

  const text = fs.readFileSync(file, "utf8");
  IMPORT_RE.lastIndex = 0;
  let m;
  while ((m = IMPORT_RE.exec(text)) !== null) {
    const spec = m[1];
    if (!spec.startsWith(".")) continue;
    totalImports++;
    const resolvedBase = path.resolve(path.dirname(file), spec);
    const resolved = fs.existsSync(resolvedBase + ".ms") ? resolvedBase + ".ms" : resolvedBase;
    const targetRel = path.relative(stdRoot, resolved).replace(/\\/g, "/");
    if (targetRel.startsWith("..")) {
      // Import outside std/
      violations.push({
        from: rel,
        fromLayer: srcInfo.layer,
        to: targetRel,
        toLayer: 99,
        spec,
        reason: "outside-std",
      });
      continue;
    }
    const dstInfo = getLayerAndNs(targetRel);
    if (dstInfo.layer < 0) continue;
    if (dstInfo.layer > srcInfo.layer) {
      violations.push({
        from: rel,
        fromLayer: srcInfo.layer,
        fromNs: srcInfo.ns,
        to: targetRel,
        toLayer: dstInfo.layer,
        toNs: dstInfo.ns,
        spec,
        reason: "upward-import",
      });
    }
  }
}

const ALLOWLIST = new Set([
  "alloc/arena.ms -> ../stage0/arena.ms",
  "alloc/slab.ms -> platform/sys/core/types.ms",
  "alloc/slab.ms -> platform/sys/rtos/sync_smp.ms",
  "dae/dae-flat-emit.ms -> ../stage0/ast.ms",
  "dae/dae-flat-emit.ms -> ../stage0/lexer.ms",
  "dae/dae-model.ms -> ../stage0/ast.ms",
  "dae/dae-model.ms -> ../stage0/lexer.ms",
  "dae/dae-model.ms -> ../dsl/sym.ms",
  "dae/ms-dsl.ms -> ../dsl/automata.ms",
  "dae/ms-dsl.ms -> ../languages/modelica/flattener/flattener.ms",
  "dae/ms-dsl.ms -> ../languages/modelica/flattener/state.ms",
  "dae/ms-model.ms -> ../languages/modelica/flattener/flattener.ms",
  "dae/ms-model.ms -> ../languages/modelica/flattener/state.ms",
  "dae/ms-model.ms -> interop/lang-import.ms",
  "dae/ms-model.ms -> interop/polyglot-types.ms",
  "data/binary-index.ms -> ../src/buf.ms",
  "data/flwor.ms -> dae/dae-model.ms",
  "data/xml.ms -> ../dsl/linear-cst.ms",
  "data/xml.ms -> ../dsl/unparser.ms",
  "graph/query-graph.ms -> knowledge/taxonomy.ms",
  "graph/rewrite.ms -> ../src/buf.ms",
  "interop/lang-import.ms -> ../languages/modelica/import-adapter.ms",
  "interop/lang-import.ms -> ../languages/sysml2/import-adapter.ms",
  "interop/lang-import.ms -> ../languages/psse/import-adapter.ms",
  "interop/lang-import.ms -> ../languages/pscad/import-adapter.ms",
  "io/streams.ms -> platform/os/os.ms",
  "io/streams.ms -> platform/sys/bsp/nes_ppu.ms",
  "knowledge/ontology.ms -> ../stage0/ast.ms",
  "knowledge/ontology.ms -> ../dsl/sym.ms",
  "math/ad/advanced.ms -> dae/dae-builder.ms",
  "math/ad/advanced.ms -> dae/facets.ms",
  "platform/runtime/di.ms -> ../dsl/sym.ms",
  "platform/sys/io/reactor.ms -> ../src/passes/async-lower.ms",
  "platform/sys/rtos/sched.ms -> ../stage0/arena.ms",
  "sync/pool.ms -> ../stage0/arena.ms",
  "sync/timer.ms -> ../src/passes/async-lower.ms",
]);

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict");
const noAllowlist = args.has("--no-allowlist");
const asJson = args.has("--json");

const unallowlisted = violations.filter((v) => !ALLOWLIST.has(`${v.from} -> ${v.to}`));

if (asJson) {
  console.log(JSON.stringify({ files: files.length, totalImports, violations, unallowlisted, unknown }, null, 2));
} else {
  console.log(`std-layers: scanned ${files.length} files, ${totalImports} relative imports`);
  if (unknown.length > 0) {
    console.log(`Unknown namespaces (${unknown.length}):`, [...new Set(unknown.map((u) => u.ns))].join(", "));
  }
  console.log(`Layer violations: ${violations.length} total (${unallowlisted.length} new/unallowlisted)`);
  for (const v of noAllowlist ? violations : unallowlisted) {
    console.log(`  [L${v.fromLayer} -> L${v.toLayer}] ${v.from} -> ${v.to} (${v.reason})`);
  }
}

if (strict && (noAllowlist ? violations.length > 0 : unallowlisted.length > 0)) {
  process.exit(1);
}
