#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// CST-driven Phase 3 codemod:
//   - `if (c) a else b` (expression position) -> `a if c else b`
//   - `{ stmts; val }` in if_arm -> `do { stmts; val }`
//
// Usage: node host/codemod-phase3.mjs (--check | --write | --diff) <file|dir>...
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

function unwrapSingle(n) {
  let cur = n;
  while (cur && cur.children.length === 1 && cur.name !== "if_expr" && cur.name !== "expr_block") {
    cur = cur.children[0];
  }
  return cur;
}

function isLowPrecExpr(n) {
  const u = unwrapSingle(n);
  if (!u) return false;
  if (u.name === "if_expr" || u.name === "lambda_expr" || u.name === "from_query_expr") return true;
  if (u.name === "cond_expr" && u.children.length > 1) return true;
  if (u.name === "assign_expr" && u.children.length > 1) return true;
  return false;
}

function render(ctx, node, custom) {
  const c = custom(node);
  if (c != null) return c;
  if (isLeaf(node)) return ctx.src.subarray(node.start, node.end).toString("utf8");
  let out = "";
  let pos = node.start;
  for (const ch of node.children) {
    out += ctx.src.subarray(pos, ch.start).toString("utf8");
    out += render(ctx, ch, custom);
    pos = ch.end;
  }
  out += ctx.src.subarray(pos, node.end).toString("utf8");
  return out;
}

function needsOuterParens(ctx, n) {
  // Walk up past single-child wrappers
  let cur = n;
  while (cur.parent >= 0) {
    const p = ctx.byId.get(cur.parent);
    if (!p) break;
    if (p.name === "expr" && p.children.length === 1) {
      cur = p;
      continue;
    }
    if (p.name === "assign_expr" && p.children.length === 1) {
      cur = p;
      continue;
    }
    if (p.name === "primary_expr") return false; // already inside (...)
    if (
      p.name === "assign_expr" ||
      p.name === "stmt_expr" ||
      p.name === "let_stmt" ||
      p.name === "global_let" ||
      p.name === "field_decl" ||
      p.name === "prop_decl" ||
      p.name === "annotated_prop_decl" ||
      p.name === "return_stmt" ||
      p.name === "arg" ||
      p.name === "array_elem" ||
      p.name === "record_item" ||
      p.name === "match_arm" ||
      p.name === "param" ||
      p.name === "expr_block"
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function renderArm(ctx, armNode, isElseArm) {
  const inner = armNode.name === "if_arm" ? armNode.children[0] : armNode;
  if (inner.name === "expr_block") {
    return "do " + render(ctx, inner, customRender(ctx));
  }
  const u = unwrapSingle(inner);
  if (isElseArm && u && u.name === "if_expr") {
    return renderIfExpr(ctx, u, false);
  }
  const txt = render(ctx, inner, customRender(ctx)).trim();
  if (isLowPrecExpr(inner)) {
    return `(${txt})`;
  }
  return txt;
}

function renderIfExpr(ctx, n, checkOuterParens) {
  // if_expr: 'if' '(' cond:expr ')' then:if_arm 'else' else:if_arm
  const condNode = n.children.find((c) => c.name === "expr");
  const arms = n.children.filter((c) => c.name === "if_arm");
  if (!condNode || arms.length < 2) return null;

  let condTxt = render(ctx, condNode, customRender(ctx)).trim();
  if (isLowPrecExpr(condNode)) condTxt = `(${condTxt})`;
  const thenTxt = renderArm(ctx, arms[0], false);
  const elseTxt = renderArm(ctx, arms[1], true);
  const res = `${thenTxt} if ${condTxt} else ${elseTxt}`;
  if (checkOuterParens && needsOuterParens(ctx, n)) {
    return `(${res})`;
  }
  return res;
}

function customRender(ctx) {
  return (node) => {
    if (node.name === "if_expr") {
      return renderIfExpr(ctx, node, true);
    }
    return null;
  };
}

function computeEdits(ctx) {
  const edits = [];
  for (const root of ctx.roots) {
    for (const n of walk(root)) {
      if (n.name === "if_expr") {
        // Only rewrite top-level if_exprs (nested ones are handled recursively by renderIfExpr)
        let isNested = false;
        let pId = n.parent;
        while (pId >= 0) {
          const p = ctx.byId.get(pId);
          if (!p) break;
          if (p.name === "if_expr") {
            isNested = true;
            break;
          }
          pId = p.parent;
        }
        if (isNested) continue;
        const txt = renderIfExpr(ctx, n, true);
        if (txt != null) edits.push({ start: n.start, end: n.end, text: txt });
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
