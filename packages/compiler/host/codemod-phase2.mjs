#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// CST-driven Phase 2 codemod:
//   - Inside method_decl: drop `fn`/`function`, drop `self: ...` first param, rename `self` -> `this` in body
//   - In fn_decl / macro_fn_decl: `fn` -> `function`
//
// Usage: node host/codemod-phase2.mjs (--check | --write | --diff) <file|dir>...
import fs from "node:fs";
import path from "node:path";
import { parseCst, walk } from "./cst.mjs";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const inputs = args.filter((a) => !a.startsWith("--"));
const mode = flags.has("--write") ? "write" : flags.has("--diff") ? "diff" : "check";

function listFiles(p) {
  const st = fs.statSync(p);
  if (st.isFile()) return p.endsWith(".ms") && !p.endsWith(".codemod-tmp.ms") ? [p] : [];
  return fs
    .readdirSync(p, { withFileTypes: true })
    .filter(
      (e) =>
        !["node_modules", "dist"].includes(e.name) &&
        !e.name.startsWith("generated-") &&
        e.name !== "tblb-glr-table.ms",
    )
    .flatMap((e) => listFiles(path.join(p, e.name)));
}

const isLeaf = (n) => n.children.length === 0;
const leafText = (n) => n.text();

function computeEdits(ctx) {
  const edits = [];
  const seen = new Set();
  const addEdit = (start, end, text) => {
    const key = `${start}:${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    edits.push({ start, end, text });
  };

  for (const root of ctx.roots) {
    for (const n of walk(root)) {
      // 1. fn_decl / macro_fn_decl: `fn` -> `function`
      if (isLeaf(n) && leafText(n) === "fn" && n.parent >= 0) {
        const p = ctx.byId.get(n.parent);
        if (p && (p.name === "fn_decl" || p.name === "macro_fn_decl")) {
          addEdit(n.start, n.end, "function");
        }
      }

      // 2. method_decl: drop `fn`/`function`, drop `self: ...` first param, rename `self` -> `this` in block
      if (n.name === "method_decl") {
        // 2a. Drop `fn` or `function` keyword child + single trailing horizontal space
        for (const ch of n.children) {
          if (isLeaf(ch) && (leafText(ch) === "fn" || leafText(ch) === "function")) {
            let end = ch.end;
            while (end < ctx.src.length && (ctx.src[end] === 32 || ctx.src[end] === 9)) end++;
            addEdit(ch.start, end, "");
            break;
          }
        }

        // 2b. Drop `self: <type>` if it is the first param in param_list
        const plist = n.children.find((c) => c.name === "param_list");
        let hadSelfParam = false;
        if (plist) {
          const params = plist.children.filter((c) => c.name === "param");
          if (params.length > 0) {
            const p0 = params[0];
            const firstLeaf = p0.children.find((c) => isLeaf(c));
            if (firstLeaf && leafText(firstLeaf) === "self") {
              hadSelfParam = true;
              if (params.length === 1) {
                // Remove entire param_list (and any trailing comma/ws inside parens)
                addEdit(plist.start, plist.end, "");
              } else {
                // Remove from p0.start up to params[1].start
                addEdit(p0.start, params[1].start, "");
              }
            }
          }
        }

        // 2c. Rename `self` -> `this` inside method body (only when `self` was the receiver param)
        if (hadSelfParam) {
          const blk = n.children.find((c) => c.name === "block");
          if (blk) {
            for (const sub of walk(blk)) {
              if (isLeaf(sub) && leafText(sub) === "self" && sub.parent >= 0) {
                const sp = ctx.byId.get(sub.parent);
                // Only rename identifier expressions in primary_expr (not `.self`, not param `self`)
                if (sp && sp.name === "primary_expr") {
                  addEdit(sub.start, sub.end, "this");
                }
              }
            }
          }
        }
      }
    }
  }

  return edits;
}

function applyEdits(src, edits) {
  if (edits.length === 0) return src;
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  let pos = 0;
  for (const e of sorted) {
    if (e.start < pos) continue;
    parts.push(src.subarray(pos, e.start));
    parts.push(Buffer.from(e.text, "utf8"));
    pos = e.end;
  }
  parts.push(src.subarray(pos));
  return Buffer.concat(parts);
}

const files = inputs.flatMap(listFiles);
let changed = 0;
for (const file of files) {
  let ctx;
  try {
    ctx = parseCst(file);
  } catch (err) {
    console.error(`PARSE_ERR ${file}: ${err.message}`);
    process.exitCode = 2;
    continue;
  }
  const edits = computeEdits(ctx);
  if (edits.length === 0) continue;
  const out = applyEdits(ctx.src, edits);
  if (out.equals(ctx.src)) continue;
  changed++;
  if (mode === "write") {
    fs.writeFileSync(file, out);
    console.log(`WRITE ${file} (${edits.length} edits)`);
  } else if (mode === "diff") {
    console.log(`=== ${file} (${edits.length} edits) ===`);
    console.log(out.toString("utf8").slice(0, 1200));
  } else {
    console.log(`WOULD_CHANGE ${file} (${edits.length} edits)`);
  }
}

if (mode === "check" && changed > 0) {
  console.error(`${changed} file(s) would change.`);
  process.exit(1);
}
console.log(`Done: ${changed} file(s) ${mode === "write" ? "updated" : "checked"}.`);
