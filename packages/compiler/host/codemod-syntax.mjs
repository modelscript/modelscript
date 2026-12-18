#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// CST-driven syntax codemod for the ModelScript surface-syntax migration (see syntax_migration_plan.md).
// Edits are computed from byte ranges of the real GLR parse tree (host/cst.mjs), so strings, comments and
// generics are never touched. Every rewrite is idempotent.
//
//   node host/codemod-syntax.mjs [--fn] [--semi] [--if-expr] [--all] (--check | --write | --diff) <file|dir>...
//
//   --fn       `function` -> `fn`
//   --semi     add the missing `;` after `import ...` declarations
//   --if-expr  `c ? a : b` -> `if (c) a else b`   (parenthesized where required)
//   --annot-args  `@ui(a=1, b=2)` -> `@ui(a: 1, b: 2)`
//   --match-to-switch  `match (x) {..}` -> `switch (x) {..}` (arms unchanged)
//   --switch   strip the trailing `break;` of each C-style `case` (no-fallthrough semantics); warns about other `break`s
//   --stats    only print counts of constructs relevant to the migration (qname paths, `?:`, `match`, ...)
//   --no-verify skip re-parsing the output (needed until Phase 1 teaches the grammar `if` expressions)
// Exit code 1 in --check mode if any file would change.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildCstDump, parseCst, walk } from "./cst.mjs";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const inputs = args.filter((a) => !a.startsWith("--"));
const all = flags.has("--all");
const want = (f) => all || flags.has(f);
const mode = flags.has("--write") ? "write" : flags.has("--diff") ? "diff" : "check";

function listFiles(p) {
  const st = fs.statSync(p);
  if (st.isFile())
    return p.endsWith(".ms") && !p.endsWith(".codemod-tmp.ms") && !p.endsWith(".codemod-tmp.ms") ? [p] : [];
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

/** Render a node's source text with nested rewrites applied; `custom(node)` may return replacement text or null. */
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

const isTernary = (n) => n.name === "ternary_expr" && n.children.some((c) => isLeaf(c) && leafText(c) === "?");

/** Rewrite one ternary_expr node (children: cond, '?', then-expr, ':', else-ternary) into `if (c) a else b`. */
function renderTernary(ctx, n, custom) {
  const kids = n.children;
  const q = kids.findIndex((c) => isLeaf(c) && leafText(c) === "?");
  const colon = kids.findIndex((c, i) => i > q && isLeaf(c) && leafText(c) === ":");
  const cond = kids.slice(0, q);
  const thenK = kids.slice(q + 1, colon);
  const elseK = kids.slice(colon + 1);
  const span = (ks) => (ks.length ? ctx.src.subarray(ks[0].start, ks[ks.length - 1].end) : null);
  const part = (ks) => {
    // Render a group of sibling nodes as one unit, preserving the gaps between them.
    let out = "";
    let pos = ks[0].start;
    for (const k of ks) {
      out += ctx.src.subarray(pos, k.start).toString("utf8") + render(ctx, k, custom);
      pos = k.end;
    }
    return out;
  };
  void span;
  const c = part(cond).trim();
  let t = part(thenK).trim();
  const e = part(elseK).trim();
  if (t.startsWith("if (") || t.startsWith("if(")) t = `(${t})`; // avoid dangling-else capture
  return `if (${c}) ${t} else ${e}`;
}

function computeEdits(file, ctx) {
  const edits = []; // { start, end, text }
  const roots = ctx.roots;
  for (const root of roots) {
    for (const n of walk(root)) {
      if (want("--fn") && isLeaf(n) && leafText(n) === "function" && n.parent >= 0) {
        const p = ctx.byId.get(n.parent);
        if (p && (p.name === "fn_decl" || p.name === "macro_fn_decl"))
          edits.push({ start: n.start, end: n.end, text: "fn" });
      }
      if (want("--match-to-switch") && isLeaf(n) && leafText(n) === "match" && n.parent >= 0) {
        const p = ctx.byId.get(n.parent);
        if (p && (p.name === "match_stmt" || p.name === "match_expr"))
          edits.push({ start: n.start, end: n.end, text: "switch" });
      }
      if (want("--annot-args") && n.name === "annotation") {
        const al = n.children.find((c) => c.name === "arg_list");
        for (const arg of al?.children ?? []) {
          if (arg.name !== "expr") continue;
          let cur = arg;
          while (cur && cur.children.length === 1) cur = cur.children[0];
          // assign_expr: <ternary_expr> '=' <assign_expr>
          const asg = cur && cur.name === "assign_expr" ? cur : null;
          const eq = asg?.children.find((c) => isLeaf(c) && leafText(c) === "=");
          const lhs = asg?.children[0];
          if (eq && lhs && /^[A-Za-z_]\w*$/.test(lhs.text()))
            edits.push({ start: lhs.end, end: asg.children[asg.children.indexOf(eq) + 1].start, text: ": " });
        }
      }
      if (want("--switch") && n.name === "switch_stmt") {
        const arms = n.children.filter((c) => c.name === "case_arm" || c.name === "default_arm");
        const stripped = new Set();
        for (const arm of arms) {
          const stmts = arm.children.filter((c) => c.name === "stmt");
          const last = stmts[stmts.length - 1];
          const brk = last?.children.find((c) => c.name === "break_stmt");
          if (!brk) continue;
          stripped.add(brk.id);
          if (stmts.length === 1)
            edits.push({ start: brk.start, end: brk.end, text: "{}" }); // keep an empty body
          else {
            const prev = stmts[stmts.length - 2];
            edits.push({ start: prev.end, end: brk.end, text: "" });
          }
        }
        // Any other `break` that targets this switch (not a nested loop) changes meaning under the new semantics.
        const scan = (m) => {
          for (const c of m.children) {
            if (c.name === "while_stmt" || c.name === "for_stmt" || c.name === "switch_stmt") continue;
            if (c.name === "break_stmt" && !stripped.has(c.id))
              console.error(`MANUAL: ${file}:${c.start}: 'break' inside switch (now exits the enclosing loop)`);
            scan(c);
          }
        };
        for (const arm of arms) scan(arm);
      }
      if (want("--paths") && n.name === "qname") {
        const sep = n.children.find((c) => isLeaf(c) && leafText(c) === ":");
        if (sep) edits.push({ start: sep.start, end: sep.end, text: "::" });
      }
      if (want("--literal-suffix") && n.name === "postfix_expr" && n.children.length === 3) {
        const [lhs, asTok, ty] = n.children;
        if (isLeaf(asTok) && leafText(asTok) === "as" && ty.name === "type_ref") {
          const litText = lhs.text().trim();
          const tyText = ty.text().trim();
          const SUFFIXES = new Set([
            "i8",
            "i16",
            "i32",
            "i64",
            "u8",
            "u16",
            "u32",
            "u64",
            "f32",
            "f64",
            "usize",
            "isize",
          ]);
          if (/^\d+(\.\d+)?$/.test(litText) && SUFFIXES.has(tyText)) {
            edits.push({ start: n.start, end: n.end, text: `${litText}${tyText}` });
          }
        }
      }
      if (want("--semi") && n.name === "import_decl") {
        const last = n.children[n.children.length - 1];
        if (!(isLeaf(last) && leafText(last) === ";")) edits.push({ start: n.end, end: n.end, text: ";" });
      }
    }
  }
  if (want("--if-expr")) {
    const custom = (node) => (isTernary(node) ? renderTernary(ctx, node, custom) : null);
    const outer = new Set();
    for (const root of roots) {
      const visit = (n) => {
        if (isTernary(n)) {
          outer.add(n);
          return; // nested ternaries are rendered recursively
        }
        n.children.forEach(visit);
      };
      visit(root);
    }
    for (const n of outer) {
      let text = renderTernary(ctx, n, custom);
      // The ternary node span equals its enclosing expression when it is the whole expression; if that
      // expression is an expression *statement*, `if (...)` would parse as a statement, so parenthesize.
      let up = ctx.byId.get(n.parent);
      while (up && ["assign_expr", "expr"].includes(up.name) && up.start === n.start && up.end === n.end) {
        const next = ctx.byId.get(up.parent);
        if (!next) break;
        up = next;
      }
      const parentName = up?.name;
      if (parentName === "stmt" || parentName === "top_decl") text = `(${text})`;
      edits.push({ start: n.start, end: n.end, text });
    }
  }
  return edits;
}

function apply(src, edits) {
  // Drop edits nested inside another edit (ternary renders its own nested rewrites; `function` leaves are disjoint).
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  let end = -1;
  for (const e of sorted) {
    if (e.start < end) continue;
    kept.push(e);
    end = Math.max(end, e.end, e.start + 1);
  }
  let out = Buffer.alloc(0);
  let pos = 0;
  for (const e of kept) {
    out = Buffer.concat([out, src.subarray(pos, e.start), Buffer.from(e.text)]);
    pos = e.end;
  }
  return Buffer.concat([out, src.subarray(pos)]);
}

const ANY = [
  "--fn",
  "--semi",
  "--if-expr",
  "--annot-args",
  "--match-to-switch",
  "--switch",
  "--paths",
  "--literal-suffix",
];
if (inputs.length === 0 || !(flags.has("--stats") || ANY.some(want))) {
  console.error(
    "usage: codemod-syntax.mjs [--fn] [--semi] [--if-expr] [--annot-args] [--match-to-switch] [--switch] [--stats] [--all] (--check|--write|--diff) <file|dir>...",
  );
  process.exit(2);
}
buildCstDump();
const stats = {};
const bump = (k, f) => ((stats[k] ??= { files: new Set(), n: 0 }), stats[k].files.add(f), stats[k].n++);
let changed = 0;
let failed = 0;
for (const input of inputs) {
  for (const file of listFiles(input)) {
    let ctx;
    try {
      ctx = parseCst(file);
    } catch (e) {
      console.error(`skip (parse error): ${file}`);
      failed++;
      continue;
    }
    if (flags.has("--stats")) {
      for (const root of ctx.roots)
        for (const n of walk(root)) {
          if (n.name === "qname") bump("qname (a:b path/type prefix)", file);
          if (isTernary(n)) bump("ternary ?:", file);
          if (n.name === "match_stmt" || n.name === "match_expr") bump("match", file);
          if (n.name === "switch_stmt") bump("switch", file);
          if (n.name === "class_decl") bump("class", file);
          if (n.name === "for_stmt") bump("for", file);
          if (n.name === "annotation" && n.children.some((c) => c.name === "arg_list" && c.text().includes("=")))
            bump("annotation with '=' args (approx)", file);
        }
      continue;
    }
    const edits = computeEdits(file, ctx);
    if (edits.length === 0) continue;
    const next = apply(ctx.src, edits);
    if (next.equals(ctx.src)) continue;
    // Safety: the rewritten file must still parse cleanly (skip with --no-verify before the grammar learns the new form).
    const tmp = `${file}.codemod-tmp.ms`;
    fs.writeFileSync(tmp, next);
    try {
      if (!flags.has("--no-verify")) parseCst(tmp);
    } catch {
      console.error(`REJECTED (result does not parse): ${file}`);
      failed++;
      fs.rmSync(tmp, { force: true });
      continue;
    }
    fs.rmSync(tmp, { force: true });
    changed++;
    if (mode === "write") fs.writeFileSync(file, next);
    else if (mode === "diff") {
      const t = `${file}.codemod-new`;
      fs.writeFileSync(t, next);
      try {
        execFileSync("diff", ["-u", file, t], { stdio: "inherit" });
      } catch {}
      fs.rmSync(t);
    } else console.log(`would change: ${file} (${edits.length} edits)`);
  }
}
if (flags.has("--stats")) {
  for (const [k, v] of Object.entries(stats)) console.log(`${k}: ${v.n} in ${v.files.size} files`);
  process.exit(0);
}
console.log(
  `${mode}: ${changed} file(s) ${mode === "write" ? "rewritten" : "need changes"}${failed ? `, ${failed} problem(s)` : ""}`,
);
process.exit(mode === "check" && (changed > 0 || failed > 0) ? 1 : failed > 0 ? 1 : 0);
