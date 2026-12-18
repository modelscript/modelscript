// SPDX-License-Identifier: AGPL-3.0-or-later
// Node-side access to the GLR CST via dist/cst_dump.wasm (built from dsl/cst-dump.ms).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const dumpWasm = path.join(pkgDir, "dist/cst_dump.wasm");

/** Kind id -> rule name, e.g. 119 -> "fn_decl", from src/generated-cst-kinds.ms. */
export function loadKindNames() {
  const text = fs.readFileSync(path.join(pkgDir, "src/generated-cst-kinds.ms"), "utf8");
  const names = new Map();
  for (const m of text.matchAll(/export const CST_R_([A-Z0-9_]+): i32 = (\d+);/g))
    names.set(Number(m[2]), m[1].toLowerCase());
  return names;
}

export function buildCstDump() {
  execFileSync(
    "node",
    [runWasm, path.join(pkgDir, "dist/msx.wasm"), path.join(pkgDir, "dsl/cst-dump.ms"), "-o", dumpWasm],
    { stdio: "pipe" },
  );
}

/**
 * Parse `file` and return { src: Buffer, nodes: Node[], roots: Node[] }.
 * Node = { id, kind, name, start, end, parent, field, children: Node[], text() } with byte offsets.
 */
export function parseCst(file) {
  const abs = path.resolve(file);
  const out = execFileSync("node", [runWasm, dumpWasm, abs], { encoding: "utf8", maxBuffer: 1 << 30 });
  const src = fs.readFileSync(abs);
  const names = parseCst.names ?? (parseCst.names = loadKindNames());
  const byId = new Map();
  const nodes = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [id, kind, start, end, parent, field] = line.split("\t").map(Number);
    const n = { id, kind, name: null, start, end, parent, field, children: [] };
    n.text = () => src.subarray(n.start, n.end).toString("utf8");
    byId.set(id, n);
    nodes.push(n);
  }
  const roots = [];
  for (const n of nodes) {
    if (n.parent >= 0) byId.get(n.parent)?.children.push(n);
    else roots.push(n);
  }
  // Rule and token kind ids overlap numerically; only interior nodes are rules.
  for (const n of nodes) if (n.children.length > 0) n.name = names.get(n.kind) ?? null;
  return { src, nodes, roots, byId };
}

export function* walk(node) {
  yield node;
  for (const c of node.children) yield* walk(c);
}
