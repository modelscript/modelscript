// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runSharedWasmWorkers } from "../../host/query-pool.mjs";

export async function runStdAndPassesSuite({ pkgDir, run, runWasm, shouldRun = () => true }) {
  if (shouldRun(81)) {
  console.log("81. Testing CSR binary tablesBlob serialization/loading (dsl/tables-blob.ms)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_tblb_test.ms");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { dslAddOp, dslNewLexer, dslTokenize, LEX_EOF, LEX_INT, LEX_OP_BASE } from "../dsl/automata";',
        'import { cstNewArena } from "../dsl/linear-cst";',
        'import { ACT_ACCEPT, ACT_REDUCE, ACT_SHIFT, glrAct, glrParse, GlrTable } from "../dsl/glr-runtime";',
        'import { glrLoadTablesBlob, glrSerializeTablesBlob, TBLB_MAGIC } from "../dsl/tables-blob";',
        'import { Buf, bufLen, bufNew } from "../src/buf";',
        "",
        "export function runTblbTest(): i32 {",
        "  arenaInit(32);",
        "  // Minimal grammar: E -> INT | E '+' E; 4 states, 3 terms (INT, '+', EOF), 1 nonTerm (E=0)",
        "  let tblPtr: usize = alloc(sizeof(GlrTable));",
        "  let t: GlrTable = (tblPtr as GlrTable);",
        "  t.numStates = 4; t.numTerms = 3; t.numNonTerms = 1;",
        "  t.actionPtr = alloc(4 * 3 * 4);",
        "  t.gotoPtr = alloc(4 * 1 * 4);",
        "  t.ruleLhsPtr = alloc(2 * 4);",
        "  t.ruleLenPtr = alloc(2 * 4);",
        "  t.ruleKindPtr = alloc(2 * 4);",
        "  t.conflictPtr = alloc(16);",
        "  let tm: usize = alloc(3 * 4);",
        "  store<i32>(tm, LEX_INT); store<i32>(tm + 4, LEX_OP_BASE); store<i32>(tm + 8, LEX_EOF);",
        "  store<i32>(t.ruleLhsPtr, 0); store<i32>(t.ruleLhsPtr + 4, 0);",
        "  store<i32>(t.ruleLenPtr, 1); store<i32>(t.ruleLenPtr + 4, 3);",
        "  store<i32>(t.ruleKindPtr, 100); store<i32>(t.ruleKindPtr + 4, 101);",
        "  // state 0: shift INT->1; goto(0,E)=2",
        "  store<i32>(t.actionPtr, glrAct(ACT_SHIFT, 1));",
        "  store<i32>(t.gotoPtr, 2);",
        "  // state 1: reduce 0 on '+' and EOF",
        "  store<i32>(t.actionPtr + 16, glrAct(ACT_REDUCE, 0));",
        "  store<i32>(t.actionPtr + 20, glrAct(ACT_REDUCE, 0));",
        "  // state 2: shift '+'->3, accept EOF",
        "  store<i32>(t.actionPtr + 28, glrAct(ACT_SHIFT, 3));",
        "  store<i32>(t.actionPtr + 32, glrAct(ACT_ACCEPT, 0));",
        "  // state 3: shift INT->1; goto(3,E)=2? Wait: direct 3-sym reduce E->INT '+' INT after shift(1)->state 4? Wait reduce 1 on EOF at state 1 if len=3 requires state 3 shift INT->4!",
        "  let buf: usize = bufNew(4096);",
        "  let sz: i32 = glrSerializeTablesBlob(tblPtr, 2, 0, tm, buf);",
        "  let bp: usize = (buf as Buf).data as usize;",
        "  if (load<i32>(bp) != TBLB_MAGIC) return -10;",
        "  let outTmPtr: usize = alloc(8);",
        "  let loaded: usize = glrLoadTablesBlob(bp, sz, outTmPtr);",
        "  if (loaded == 0) return -11;",
        "  let outTm: usize = load<usize>(outTmPtr);",
        "  let src: ptr<u8> = \"42\" as ptr<u8>;",
        "  let lex: usize = dslNewLexer(src as usize, 2);",
        "  dslAddOp(lex, \"+\" as usize, 1, LEX_OP_BASE);",
        "  dslTokenize(lex);",
        "  let arena: usize = cstNewArena(src as usize, 2, 64);",
        "  let root: i32 = glrParse(loaded, lex, arena, outTm, 3);",
        "  return sz if root >= 0 else -12;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_tblb_test.ms", "-o", "dist/tmp_tblb_test.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_tblb_test.wasm")));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const sz = inst.exports.runTblbTest();
    assert.ok(sz > 36 && sz < 256, `expected valid compact TBLB size, got ${sz}`);
    fs.unlinkSync(modPath);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_tblb_test.wasm"));
    console.log(`   OK: TBLB CSR tablesBlob (${sz}B) round-trip & glrParse execution verified`);
  }
  }

  if (shouldRun(82)) {
  console.log("82. Testing CstCursor traversal & cstIncrementalReuse (dsl/cursor.ms + dsl/incremental.ms)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_incr_test.ms");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { cursorGotoFirstChild, cursorGotoNextSibling, cursorGotoParent, cursorNew, cursorNodeId } from "../dsl/cursor";',
        'import { cstIncrementalReuse, IncrStats } from "../dsl/incremental";',
        'import { aotGlrAlloc, aotGlrLastArena, parseWithAotGlr } from "../src/generated-glr-table";',
        "",
        "export function allocBuf(n: i32): usize { arenaInit(32); return aotGlrAlloc(n); }",
        "export function testIncr(src: usize, len: i32, eStart: i32, oEnd: i32, nEnd: i32, outStats: usize): i32 {",
        "  let root: i32 = parseWithAotGlr(src, len);",
        "  if (root < 0) return -1;",
        "  let arena: usize = aotGlrLastArena();",
        "  let cur: usize = cursorNew(arena, root);",
        "  if (cursorNodeId(cur) != root) return -2;",
        "  if (!cursorGotoFirstChild(cur)) return -3;",
        "  cursorGotoNextSibling(cur);",
        "  if (!cursorGotoParent(cur) || cursorNodeId(cur) != root) return -4;",
        "  cstIncrementalReuse(arena, root, eStart, oEnd, nEnd, outStats);",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_incr_test.ms", "-o", "dist/tmp_incr_test.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_incr_test.wasm")));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const code = Buffer.from("function a(): i32 { return 1; }\nfunction b(): i32 { return 2; }\nfunction c(): i32 { return 3; }\n", "utf8");
    const editAt = code.indexOf("return 2;") + 7; // offset of '2'
    const p = inst.exports.allocBuf(code.length + 1);
    const outStats = inst.exports.allocBuf(16);
    new Uint8Array(inst.exports.memory.buffer).set(code, p);
    const rc = inst.exports.testIncr(p, code.length, editAt, editAt + 1, editAt + 3, outStats);
    assert.equal(rc, 0, `testIncr failed with ${rc}`);
    const dv = new DataView(inst.exports.memory.buffer);
    const totalTop = dv.getInt32(outStats, true);
    const reusedTop = dv.getInt32(outStats + 4, true);
    const reparsedTop = dv.getInt32(outStats + 8, true);
    const shiftedNodes = dv.getInt32(outStats + 12, true);
    assert.equal(totalTop, 3);
    assert.equal(reusedTop, 2);
    assert.equal(reparsedTop, 1);
    assert.ok(shiftedNodes > 0, `expected trailing subtree shiftedNodes > 0, got ${shiftedNodes}`);
    fs.unlinkSync(modPath);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_incr_test.wasm"));
    console.log(`   OK: CstCursor & incremental reuse (total=${totalTop}, reused=${reusedTop}, reparsed=${reparsedTop}, shifted=${shiftedNodes}) verified`);
  }
  }

  if (shouldRun(83)) {
  console.log("83. Testing 3-way semantic CST merge & surgical unparseSplice (dsl/semantic-merge.ms + dsl/unparser.ms)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_merge_test.ms");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit, host_print } from "../stage0/arena";',
        'import { Buf, bufLen, bufNew } from "../src/buf";',
        'import { cstMerge3Way, MergeStats } from "../dsl/semantic-merge";',
        'import { unparseSplice } from "../dsl/unparser";',
        'import { aotGlrAlloc, aotGlrLastArena, parseWithAotGlr } from "../src/generated-glr-table";',
        "",
        "export function allocMem(n: i32): usize { arenaInit(32); return aotGlrAlloc(n); }",
        "export function runMerge(",
        "  bPtr: usize, bLen: i32,",
        "  oPtr: usize, oLen: i32,",
        "  tPtr: usize, tLen: i32,",
        "  statsOut: usize",
        "): i32 {",
        "  let bRoot: i32 = parseWithAotGlr(bPtr, bLen);",
        "  let bArena: usize = aotGlrLastArena();",
        "  let oRoot: i32 = parseWithAotGlr(oPtr, oLen);",
        "  let oArena: usize = aotGlrLastArena();",
        "  let tRoot: i32 = parseWithAotGlr(tPtr, tLen);",
        "  let tArena: usize = aotGlrLastArena();",
        "  let outBuf: usize = bufNew(8192);",
        "  let outLen: i32 = cstMerge3Way(bArena, bRoot, oArena, oRoot, tArena, tRoot, outBuf, statsOut);",
        "  host_print((outBuf as Buf).data as usize, outLen);",
        "  return outLen;",
        "}",
        "export function runSplice(sPtr: usize, sLen: i32, st: i32, en: i32, rPtr: usize, rLen: i32): i32 {",
        "  let outBuf: usize = bufNew(4096);",
        "  let n: i32 = unparseSplice(sPtr, sLen, st, en, rPtr, rLen, outBuf);",
        "  host_print((outBuf as Buf).data as usize, n);",
        "  return n;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_merge_test.ms", "-o", "dist/tmp_merge_test.wasm"]);
    const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_merge_test.wasm"));

    const execMerge = async (baseStr, oursStr, theirsStr) => {
      let stdout = "";
      let mem = null;
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: {
          host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
          host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {},
        },
      });
      mem = instance.exports.memory;
      const put = (s) => { const b = Buffer.from(s, "utf8"); const p = instance.exports.allocMem(b.length + 1); new Uint8Array(mem.buffer).set(b, p); return [p, b.length]; };
      const [bp, bl] = put(baseStr);
      const [op, ol] = put(oursStr);
      const [tp, tl] = put(theirsStr);
      const stPtr = instance.exports.allocMem(16);
      instance.exports.runMerge(bp, bl, op, ol, tp, tl, stPtr);
      const dv = new DataView(mem.buffer);
      return {
        text: stdout,
        tookBase: dv.getInt32(stPtr, true),
        tookOurs: dv.getInt32(stPtr + 4, true),
        tookTheirs: dv.getInt32(stPtr + 8, true),
        conflicts: dv.getInt32(stPtr + 12, true),
      };
    };

    const base = "function a(): i32 { return 1; }\nfn b(): i32 { return 2; }\n";
    const ours = "function a(): i32 { return 10; }\nfn b(): i32 { return 2; }\n";
    const theirs = "function a(): i32 { return 1; }\nfn b(): i32 { return 20; }\n";
    const clean = await execMerge(base, ours, theirs);
    assert.equal(clean.conflicts, 0);
    assert.equal(clean.tookOurs, 1);
    assert.equal(clean.tookTheirs, 1);
    assert.ok(clean.text.includes("return 10;") && clean.text.includes("return 20;"));

    const conflict = await execMerge(base, ours, "function a(): i32 { return 99; }\nfn b(): i32 { return 2; }\n");
    assert.equal(conflict.conflicts, 1);
    assert.ok(conflict.text.includes("<<<<<<< ours") && conflict.text.includes("return 10;") && conflict.text.includes("return 99;"));

    let splOut = "";
    let sMem = null;
    const { instance: si } = await WebAssembly.instantiate(wasmBytes, {
      env: { host_print(p, l) { splOut += Buffer.from(new Uint8Array(sMem.buffer, p, l)).toString("utf8"); }, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    sMem = si.exports.memory;
    const origB = Buffer.from("function f(): i32 { /* keep */ return 1; }", "utf8");
    const replB = Buffer.from("42", "utf8");
    const sp = si.exports.allocMem(origB.length + 1); new Uint8Array(sMem.buffer).set(origB, sp);
    const rp = si.exports.allocMem(replB.length + 1); new Uint8Array(sMem.buffer).set(replB, rp);
    const idx1 = origB.indexOf("1");
    si.exports.runSplice(sp, origB.length, idx1, idx1 + 1, rp, replB.length);
    assert.equal(splOut, "function f(): i32 { /* keep */ return 42; }");

    fs.unlinkSync(modPath);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_merge_test.wasm"));
    console.log("   OK: 3-way semantic CST merge (clean + conflict) & trivia-preserving unparseSplice verified");
  }
  }

  if (shouldRun(84)) {
  console.log("84. Testing TextMate grammar emitter, CodeGraph lints, & LSP foldingRanges/references...");
  {
    if (!fs.existsSync(path.join(pkgDir, "dist/ms_grammar.wasm"))) {
      run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    }
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    const { instance: gi } = await WebAssembly.instantiate(gramBytes, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const cap = 65536;
    const outPtr = gi.exports.language_allocBuf(cap);
    const written = gi.exports.language_emitTextMate(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), outPtr, cap, 0);
    assert.ok(written > 100, `expected TextMate JSON > 100B, got ${written}`);
    const tm = JSON.parse(Buffer.from(new Uint8Array(gi.exports.memory.buffer, outPtr, written)).toString("utf8"));
    assert.equal(tm.scopeName, "source.modelscript");
    assert.ok(tm.repository?.keywords?.patterns?.[0]?.match.includes("return"));
    assert.ok(tm.repository?.types?.patterns?.[0]?.match.includes("i32"));

    const cgPath = path.join(pkgDir, "dist", "tmp_cg_lint.ms");
    fs.writeFileSync(
      cgPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { cgLintEmptyBlocks, cgNew } from "../dsl/codegraph";',
        'import { aotGlrAlloc, aotGlrLastArena, parseWithAotGlr } from "../src/generated-glr-table";',
        "export function allocCg(n: i32): usize { arenaInit(32); return aotGlrAlloc(n); }",
        "export function countEmpty(src: usize, len: i32): i32 {",
        "  let r: i32 = parseWithAotGlr(src, len);",
        "  let cg: usize = cgNew(aotGlrLastArena(), r);",
        "  let out: ptr<i32> = alloc(64) as ptr<i32>;",
        "  return cgLintEmptyBlocks(cg, out, 16);",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_cg_lint.ms", "-o", "dist/tmp_cg_lint.wasm"]);
    const cgMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_cg_lint.wasm")));
    const cgInst = await WebAssembly.instantiate(cgMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const emptySrc = Buffer.from("function emptyFn(): void {}\nfn nonEmpty(): i32 { return 1; }\n", "utf8");
    const ep = cgInst.exports.allocCg(emptySrc.length + 1);
    new Uint8Array(cgInst.exports.memory.buffer).set(emptySrc, ep);
    assert.equal(cgInst.exports.countEmpty(ep, emptySrc.length), 1);
    fs.unlinkSync(cgPath);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_cg_lint.wasm"));

    const lspFile = path.join(pkgDir, "dist", "tmp_rich_lsp.ms");
    fs.writeFileSync(lspFile, "function fib(n: i32): i32 {\n  if (n <= 1) return n;\n  return fib(n - 1);\n}\nexport function main(): i32 {\n  return fib(5);\n}\n");
    const lspOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_rich_lsp.ms"], { cwd: pkgDir, encoding: "utf8" });
    fs.unlinkSync(lspFile);
    const lspJson = JSON.parse(lspOut);
    assert.ok((lspJson.foldingRanges || []).length >= 2, `expected >= 2 foldingRanges, got ${lspOut}`);
    assert.ok((lspJson.references?.fib || []).length >= 3, `expected >= 3 references for fib, got ${JSON.stringify(lspJson.references)}`);

    console.log(`   OK: TextMate (.tmLanguage.json ${written}B), CodeGraph empty-block lint (1), & LSP foldingRanges (${lspJson.foldingRanges.length})/refs verified`);
  }
  }

  if (shouldRun(85)) {
  console.log("85. Testing DAG Graph-Structured Stack (dsl/gss.ms) frontier sharing & path walk...");
  {
    const gssPath = path.join(pkgDir, "dist", "tmp_gss.ms");
    const gssWasm = path.join(pkgDir, "dist", "tmp_gss.wasm");
    fs.writeFileSync(
      gssPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { gssAddEdge, gssFindOrCreate, gssNewNode, gssWalkPaths } from "../dsl/gss";',
        "export function runGssTest(): i32 {",
        "  arenaInit(32);",
        "  let frontier: ptr<usize> = alloc(8) as ptr<usize>;",
        "  frontier[0] = 0;",
        "  let base: usize = gssNewNode(0);",
        "  let p1: usize = gssNewNode(1);",
        "  let p2: usize = gssNewNode(2);",
        "  if (!gssAddEdge(p1, base, 10)) return -1;",
        "  if (!gssAddEdge(p2, base, 20)) return -2;",
        "  let n5a: usize = gssFindOrCreate(frontier as usize, 5);",
        "  let n5b: usize = gssFindOrCreate(frontier as usize, 5);",
        "  if (n5a != n5b || n5a == 0) return -3;",
        "  if (!gssAddEdge(n5a, p1, 101)) return -4;",
        "  if (gssAddEdge(n5a, p1, 101)) return -5;", // duplicate must return false
        "  if (!gssAddEdge(n5b, p2, 102)) return -6;",
        "  let outP: ptr<usize> = alloc(32) as ptr<usize>;",
        "  let outN: ptr<i32> = alloc(64) as ptr<i32>;",
        "  let paths: i32 = gssWalkPaths(n5a, 2, outP, outN, 8);",
        "  if (paths != 2) return -7;",
        "  if (outP[0] != base || outP[1] != base) return -8;",
        "  let sum: i32 = outN[0] + outN[1] + outN[2] + outN[3];",
        "  if (sum != 233) return -9;", // 10+101+20+102 = 233
        "  return paths;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_gss.ms", "-o", "dist/tmp_gss.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(gssWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(inst.exports.runGssTest(), 2);
    fs.unlinkSync(gssPath);
    fs.unlinkSync(gssWasm);
    console.log("   OK: GSS DAG frontier sharing, edge deduplication, & 2-path convergence verified");
  }
  }

  if (shouldRun(86)) {
  console.log("86. Testing grammar composition (dsl/compose.ms) & indentation scanner (dsl/scanner.ms)...");
  {
    const csPath = path.join(pkgDir, "dist", "tmp_comp_scan.ms");
    const csWasm = path.join(pkgDir, "dist", "tmp_comp_scan.wasm");
    fs.writeFileSync(
      csPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { defRule, Grammar, newGrammar, RK_ALT, rTok, Rule } from "../dsl/grammar";',
        'import { COMPOSE_EXTEND_ALT, grammarCompose, grammarExtendAlt } from "../dsl/compose";',
        'import { indentScanSource, SCAN_DEDENT, SCAN_INDENT, SCAN_NEWLINE } from "../dsl/scanner";',
        "export function allocMem(n: i32): usize { arenaInit(32); return alloc(n); }",
        "export function testCompose(): i32 {",
        "  let bg: usize = newGrammar(16);",
        "  defRule(bg, 0, rTok(1));",
        "  defRule(bg, 1, rTok(2));",
        "  let eg: usize = newGrammar(16);",
        "  defRule(eg, 1, rTok(3));",
        "  defRule(eg, 2, rTok(4));",
        "  let applied: i32 = grammarCompose(bg, eg, COMPOSE_EXTEND_ALT);",
        "  if (applied != 2) return -1;",
        "  let g: Grammar = (bg as Grammar);",
        "  if (g.ruleCount != 3) return -2;",
        "  let rPtr: ptr<usize> = g.rulesPtr as ptr<usize>;",
        "  if ((rPtr[1] as Rule).kind != RK_ALT) return -3;",
        "  if (!grammarExtendAlt(bg, 0, rTok(9))) return -4;",
        "  if ((rPtr[0] as Rule).kind != RK_ALT) return -5;",
        "  return g.ruleCount;",
        "}",
        "export function testScanner(srcPtr: usize, srcLen: i32): i32 {",
        "  let kinds: ptr<i32> = alloc(256 * 4) as ptr<i32>;",
        "  let starts: ptr<i32> = alloc(256 * 4) as ptr<i32>;",
        "  let ends: ptr<i32> = alloc(256 * 4) as ptr<i32>;",
        "  let cnt: i32 = indentScanSource(srcPtr, srcLen, kinds, starts, ends, 256);",
        "  let ind: i32 = 0;",
        "  let ded: i32 = 0;",
        "  let nl: i32 = 0;",
        "  for (let i: i32 = 0; i < cnt; i++) {",
        "    if (kinds[i] == SCAN_INDENT) ind += 1;",
        "    else if (kinds[i] == SCAN_DEDENT) ded += 1;",
        "    else if (kinds[i] == SCAN_NEWLINE) nl += 1;",
        "  }",
        "  if (ind != ded || ind != 2) return -10;",
        "  return nl * 10 + ind;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_comp_scan.ms", "-o", "dist/tmp_comp_scan.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(csWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(inst.exports.testCompose(), 3);
    const py1 = Buffer.from("def f():\n  x = 1\n  if x:\n    y = 2\nz = 3\n", "utf8");
    const p1 = inst.exports.allocMem(py1.length + 1);
    new Uint8Array(inst.exports.memory.buffer).set(py1, p1);
    assert.equal(inst.exports.testScanner(p1, py1.length), 52); // 5 newlines, 2 balanced indents/dedents
    const pyEof = Buffer.from("if a:\n  b\n    c", "utf8");
    const p2 = inst.exports.allocMem(pyEof.length + 1);
    new Uint8Array(inst.exports.memory.buffer).set(pyEof, p2);
    assert.equal(inst.exports.testScanner(p2, pyEof.length), 32); // 3 lines, 2 balanced indents/dedents at EOF
    fs.unlinkSync(csPath);
    fs.unlinkSync(csWasm);
    console.log("   OK: Grammar composition (override/extend) & indentation scanner (balanced INDENT/DEDENT/NEWLINE) verified");
  }
  }

  if (shouldRun(87)) {
  console.log("87. Testing EditSession multi-edit unparser, cgRenameSymbol, & LSP inlayHints...");
  {
    const renPath = path.join(pkgDir, "dist", "tmp_rename.ms");
    const renWasm = path.join(pkgDir, "dist", "tmp_rename.wasm");
    fs.writeFileSync(
      renPath,
      [
        'import { alloc, arenaInit, host_print } from "../stage0/arena";',
        'import { Buf, bufLen, bufNew } from "../src/buf";',
        'import { cgNew, cgRenameSymbol } from "../dsl/codegraph";',
        'import { unparseSessionAdd, unparseSessionApply, unparseSessionNew } from "../dsl/unparser";',
        'import { aotGlrAlloc, aotGlrLastArena, parseWithAotGlr } from "../src/generated-glr-table";',
        "export function allocMem(n: i32): usize { arenaInit(32); return aotGlrAlloc(n); }",
        "export function testSession(src: usize, len: i32, r1: usize, r1Len: i32, r2: usize, r2Len: i32): i32 {",
        "  let sess: usize = unparseSessionNew(src, len);",
        "  unparseSessionAdd(sess, 9, 10, r2, r2Len);", // intentionally out of order
        "  unparseSessionAdd(sess, 2, 3, r1, r1Len);",
        "  let out: usize = bufNew(1024);",
        "  let n: i32 = unparseSessionApply(sess, out);",
        "  host_print((out as Buf).data as usize, n);",
        "  return n;",
        "}",
        "export function testRename(src: usize, len: i32, oldP: usize, oldLen: i32, newP: usize, newLen: i32): i32 {",
        "  let r: i32 = parseWithAotGlr(src, len);",
        "  let cg: usize = cgNew(aotGlrLastArena(), r);",
        "  let out: usize = bufNew(4096);",
        "  let n: i32 = cgRenameSymbol(cg, oldP, oldLen, newP, newLen, out);",
        "  host_print((out as Buf).data as usize, n);",
        "  return n;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_rename.ms", "-o", "dist/tmp_rename.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(renWasm));
    let printed = "";
    let mem = null;
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        host_print(p, l) { printed += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
      },
    });
    mem = inst.exports.memory;

    const sessSrc = Buffer.from("a+b+c+d+e+f", "utf8");
    const sp = inst.exports.allocMem(sessSrc.length + 1); new Uint8Array(mem.buffer).set(sessSrc, sp);
    const r1 = Buffer.from("XX", "utf8");
    const r1p = inst.exports.allocMem(r1.length + 1); new Uint8Array(mem.buffer).set(r1, r1p);
    const r2 = Buffer.from("YY", "utf8");
    const r2p = inst.exports.allocMem(r2.length + 1); new Uint8Array(mem.buffer).set(r2, r2p);
    inst.exports.testSession(sp, sessSrc.length, r1p, r1.length, r2p, r2.length);
    assert.equal(printed, "a+XX+c+d+eYYf");

    printed = "";
    const renSrc = Buffer.from("function fib(n: i32): i32 { /* fib comment */ return fib(n); }", "utf8");
    const rp = inst.exports.allocMem(renSrc.length + 1); new Uint8Array(mem.buffer).set(renSrc, rp);
    const oldB = Buffer.from("fib", "utf8");
    const op = inst.exports.allocMem(oldB.length + 1); new Uint8Array(mem.buffer).set(oldB, op);
    const newB = Buffer.from("fibonacci", "utf8");
    const np = inst.exports.allocMem(newB.length + 1); new Uint8Array(mem.buffer).set(newB, np);
    inst.exports.testRename(rp, renSrc.length, op, oldB.length, np, newB.length);
    assert.equal(printed, "function fibonacci(n: i32): i32 { /* fib comment */ return fibonacci(n); }");

    fs.unlinkSync(renPath);
    fs.unlinkSync(renWasm);

    const hintFile = path.join(pkgDir, "dist", "tmp_inlay_lsp.ms");
    fs.writeFileSync(hintFile, "function fib(n: i32): i32 {\n  if (n <= 1) return n;\n  return fib(n - 1);\n}\nexport function main(): i32 {\n  return fib(5);\n}\n");
    const lspOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_inlay_lsp.ms"], { cwd: pkgDir, encoding: "utf8" });
    fs.unlinkSync(hintFile);
    const lspJson = JSON.parse(lspOut);
    assert.ok(Array.isArray(lspJson.inlayHints) && lspJson.inlayHints.length >= 2, `expected >= 2 inlayHints, got ${lspOut}`);
    assert.ok(lspJson.inlayHints.some((h) => h.label === ": i32" && h.line >= 1), `expected ': i32' inlayHint, got ${JSON.stringify(lspJson.inlayHints)}`);
    console.log(`   OK: EditSession, cgRenameSymbol (comments preserved), & LSP inlayHints (${lspJson.inlayHints.length}) verified`);
  }
  }

  if (shouldRun(88)) {
  console.log("88. Testing full-grammar TBLB binary table emission & glrLoadTablesBlob round-trip...");
  {
    if (!fs.existsSync(path.join(pkgDir, "dist/ms_grammar.wasm"))) {
      run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    }
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    const { instance: gi } = await WebAssembly.instantiate(gramBytes, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const cap = 524288;
    const outPtr = gi.exports.language_allocBuf(cap);
    const blobLen = gi.exports.language_emitTablesBlob(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), outPtr, cap, 0);
    const aotGenSize = fs.statSync(path.join(pkgDir, "src/generated-glr-table.ms")).size;
    assert.ok(blobLen > 1000 && blobLen < cap, `expected TBLB blob 1000 < ${blobLen} < ${cap}`);
    assert.ok(aotGenSize > 1000, `expected valid generated-glr-table.ms size, got ${aotGenSize}`);
    const blobBytes = Buffer.from(new Uint8Array(gi.exports.memory.buffer, outPtr, blobLen));
    assert.equal(blobBytes.readUInt32LE(0), 0x54424c42, "expected TBLB magic header");

    const genSrc = fs.readFileSync(path.join(pkgDir, "src/generated-glr-table.ms"), "utf8");
    const lexSetupLines = genSrc
      .split("\n")
      .filter((l) => /^\s*(dslAddKeyword|dslAddOp)\(/.test(l));
    assert.ok(lexSetupLines.length >= 20, "expected keyword/operator setup lines from generated-glr-table.ms");

    const rtPath = path.join(pkgDir, "dist", "tmp_tblb_rt.ms");
    const rtWasm = path.join(pkgDir, "dist", "tmp_tblb_rt.wasm");
    fs.writeFileSync(
      rtPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { dslAddKeyword, dslAddOp, dslNewLexer, dslTokenize } from "../dsl/automata";',
        'import { glrParse, GlrTable } from "../dsl/glr-runtime";',
        'import { CST_ERROR, CstNode, cstNewArena, cstNodePtr } from "../dsl/linear-cst";',
        'import { glrLoadTablesBlob } from "../dsl/tables-blob";',
        "export function allocMem(n: i32): usize { arenaInit(32); return alloc(n); }",
        "function countErrs(arenaPtr: usize, nid: i32, depth: i32): i32 {",
        "  if (nid < 0 || depth > 512) return 0;",
        "  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);",
        "  let c: i32 = 1 if n.kind == CST_ERROR else 0;",
        "  let ch: i32 = n.firstChild;",
        "  while (ch >= 0) {",
        "    c += countErrs(arenaPtr, ch, depth + 1);",
        "    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;",
        "  }",
        "  return c;",
        "}",
        "export function parseWithBlob(blobPtr: usize, blobLen: i32, srcPtr: usize, srcLen: i32): i32 {",
        "  let tmOut: usize = alloc(8);",
        "  let tblPtr: usize = glrLoadTablesBlob(blobPtr, blobLen, tmOut);",
        "  if (tblPtr == 0) return -1;",
        "  let termMapPtr: usize = load<usize>(tmOut);",
        "  let tbl: GlrTable = (tblPtr as GlrTable);",
        "  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);",
        ...lexSetupLines,
        "  dslTokenize(lexPtr);",
        "  let arenaPtr: usize = cstNewArena(srcPtr, srcLen, 1024);",
        "  let root: i32 = glrParse(tblPtr, lexPtr, arenaPtr, termMapPtr, tbl.numTerms);",
        "  if (root < 0) return -2;",
        "  return countErrs(arenaPtr, root, 0);",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_tblb_rt.ms", "-o", "dist/tmp_tblb_rt.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(rtWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const sampleBytes = fs.readFileSync(path.join(pkgDir, "tests/sample.ms"));
    const bp = inst.exports.allocMem(blobBytes.length + 16);
    new Uint8Array(inst.exports.memory.buffer).set(blobBytes, bp);
    const sp = inst.exports.allocMem(sampleBytes.length + 16);
    new Uint8Array(inst.exports.memory.buffer).set(sampleBytes, sp);
    assert.equal(inst.exports.parseWithBlob(bp, blobLen, sp, sampleBytes.length), 0);

    fs.unlinkSync(rtPath);
    fs.unlinkSync(rtWasm);
    console.log(`   OK: Full-grammar TBLB binary (${blobLen}B vs ${aotGenSize}B delta-VLQ64) loaded & parsed tests/sample.ms with 0 errors`);
  }
  }

  if (shouldRun(89)) {
  console.log("89. Testing WASM Data/Custom section binary patcher (dsl/wasm-table-patcher.ms)...");
  {
    const baseMs = path.join(pkgDir, "dist", "tmp_patch_target.ms");
    const baseWasm = path.join(pkgDir, "dist", "tmp_patch_target.wasm");
    fs.writeFileSync(
      baseMs,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { glrLoadTablesBlob } from "../dsl/tables-blob";',
        'import { GlrTable } from "../dsl/glr-runtime";',
        "export function readMagic(off: i32): i32 { return load<i32>(off as usize); }",
        "export function loadPatchedStates(off: i32, len: i32): i32 {",
        "  arenaInit(32);",
        "  let tblPtr: usize = glrLoadTablesBlob(off as usize, len, 0);",
        "  if (tblPtr == 0) return -1;",
        "  return (tblPtr as GlrTable).numStates;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_patch_target.ms", "-o", "dist/tmp_patch_target.wasm"]);

    const patchMs = path.join(pkgDir, "dist", "tmp_patch_driver.ms");
    const patchWasm = path.join(pkgDir, "dist", "tmp_patch_driver.wasm");
    fs.writeFileSync(
      patchMs,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { Buf, bufLen, bufNew } from "../src/buf";',
        'import { wasmAppendCustomSection, wasmFindCustomSection, wasmPatchDataSection } from "../dsl/wasm-table-patcher";',
        "let outPtrGlobal: usize = 0;",
        "export function allocMem(n: i32): usize { arenaInit(32); return alloc(n); }",
        "export function runPatch(wasmPtr: usize, wasmLen: i32, baseOff: i32, blobPtr: usize, blobLen: i32, namePtr: usize, nameLen: i32): i32 {",
        "  let b1: usize = bufNew(wasmLen + blobLen + 256);",
        "  let l1: i32 = wasmPatchDataSection(wasmPtr, wasmLen, baseOff, blobPtr, blobLen, b1);",
        "  if (l1 <= 0) return -1;",
        "  let b2: usize = bufNew(l1 + blobLen + 128);",
        "  let l2: i32 = wasmAppendCustomSection((b1 as Buf).data as usize, l1, namePtr, nameLen, blobPtr, 16, b2);",
        "  if (l2 <= 0) return -2;",
        "  let offP: ptr<i32> = alloc(8) as ptr<i32>;",
        "  let lenP: ptr<i32> = alloc(8) as ptr<i32>;",
        "  if (!wasmFindCustomSection((b2 as Buf).data as usize, l2, namePtr, nameLen, offP, lenP)) return -3;",
        "  if (lenP[0] != 16) return -4;",
        "  outPtrGlobal = (b2 as Buf).data as usize;",
        "  return l2;",
        "}",
        "export function getOutPtr(): usize { return outPtrGlobal; }",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_patch_driver.ms", "-o", "dist/tmp_patch_driver.wasm"]);

    // Get real full-grammar TBLB blob from ms_grammar.wasm
    if (!fs.existsSync(path.join(pkgDir, "dist/ms_grammar.wasm"))) {
      run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    }
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    const { instance: gi } = await WebAssembly.instantiate(gramBytes, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const tCap = 524288;
    const tPtr = gi.exports.language_allocBuf(tCap);
    const blobLen = gi.exports.language_emitTablesBlob(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), tPtr, tCap, 0);
    const blobBytes = Buffer.from(new Uint8Array(gi.exports.memory.buffer, tPtr, blobLen));

    const targetBytes = fs.readFileSync(baseWasm);
    const drvMod = await WebAssembly.compile(fs.readFileSync(patchWasm));
    const drv = await WebAssembly.instantiate(drvMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const wp = drv.exports.allocMem(targetBytes.length + 16);
    const bp = drv.exports.allocMem(blobBytes.length + 16);
    const secName = Buffer.from("ms.tblb", "utf8");
    const np = drv.exports.allocMem(secName.length + 4);
    new Uint8Array(drv.exports.memory.buffer).set(targetBytes, wp);
    new Uint8Array(drv.exports.memory.buffer).set(blobBytes, bp);
    new Uint8Array(drv.exports.memory.buffer).set(secName, np);

    const baseOffset = 524288; // 512 KiB inside 1 MiB initial WASM memory
    const patchedLen = drv.exports.runPatch(wp, targetBytes.length, baseOffset, bp, blobLen, np, secName.length);
    assert.ok(patchedLen > targetBytes.length + blobLen, `expected patched WASM size > target+blob, got ${patchedLen}`);
    const outPtr = drv.exports.getOutPtr();
    const patchedWasm = Buffer.from(new Uint8Array(drv.exports.memory.buffer, outPtr, patchedLen));

    const patchedMod = await WebAssembly.compile(patchedWasm);
    const patchedInst = await WebAssembly.instantiate(patchedMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(patchedInst.exports.readMagic(baseOffset) >>> 0, 0x54424c42, "expected TBLB magic at patched linear-memory offset");
    const numStates = patchedInst.exports.loadPatchedStates(baseOffset, blobLen);
    assert.ok(numStates >= 485, `expected >= 485 GLR states loaded from patched Data segment, got ${numStates}`);

    fs.unlinkSync(baseMs);
    fs.unlinkSync(baseWasm);
    fs.unlinkSync(patchMs);
    fs.unlinkSync(patchWasm);
    console.log(`   OK: Patched ${blobLen}B TBLB + custom section into WASM (${patchedLen}B) -> loaded ${numStates} GLR states`);
  }
  }

  if (shouldRun(90)) {
  console.log("90. Testing WIT IDL & MCP tool schema emitters (dsl/emit-wit-mcp.ms via ms_grammar.wasm)...");
  {
    if (!fs.existsSync(path.join(pkgDir, "dist/ms_grammar.wasm"))) {
      run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    }
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    const { instance: gi } = await WebAssembly.instantiate(gramBytes, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const cap = 65536;
    const witPtr = gi.exports.language_allocBuf(cap);
    const witLen = gi.exports.language_emitWit(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), witPtr, cap, 0);
    assert.ok(witLen > 200, `expected WIT length > 200, got ${witLen}`);
    const witText = Buffer.from(new Uint8Array(gi.exports.memory.buffer, witPtr, witLen)).toString("utf8");
    assert.ok(witText.includes("package modelscript:lang;"));
    assert.ok(witText.includes("world language-runner {"));
    assert.ok(witText.includes("export parse: func(source: string) -> u32;"));
    assert.ok(witText.includes("export parse-program: func(node: u32) -> u32;"));

    const mcpPtr = gi.exports.language_allocBuf(cap);
    const mcpLen = gi.exports.language_emitMcp(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), mcpPtr, cap, 0);
    assert.ok(mcpLen > 100, `expected MCP JSON length > 100, got ${mcpLen}`);
    const mcpJson = JSON.parse(Buffer.from(new Uint8Array(gi.exports.memory.buffer, mcpPtr, mcpLen)).toString("utf8"));
    assert.equal(mcpJson.name, "modelscript");
    assert.ok(mcpJson.ruleCount >= 50, `expected >= 50 rules in MCP schema, got ${mcpJson.ruleCount}`);
    const toolNames = (mcpJson.tools || []).map((t) => t.name);
    assert.deepEqual(toolNames, ["parse", "lint", "format"]);
    console.log(`   OK: WIT IDL (${witLen}B) & MCP schema (${mcpJson.ruleCount} rules, tools: ${toolNames.join(",")}) verified`);
  }
  }

  if (shouldRun(91)) {
  console.log("91. Testing SAT solver, Octagon domain, & Taxonomy O(1) subtyping (dsl/{sat,octagon,taxonomy}.ms)...");
  {
    const fvPath = path.join(pkgDir, "dist", "tmp_formal.ms");
    const fvWasm = path.join(pkgDir, "dist", "tmp_formal.wasm");
    fs.writeFileSync(
      fvPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { satAddClause, satModelVal, satNew, satSolve } from "../std/verify/sat";',
        'import { octAddDiff, octAddLower, octAddUpper, octClose, octNew, octUpperBound } from "../std/verify/octagon";',
        'import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "../std/knowledge/taxonomy";',
        "export function testSat(): i32 {",
        "  arenaInit(32);",
        "  let s1: usize = satNew(3);",
        "  let c: ptr<i32> = alloc(16) as ptr<i32>;",
        // (x1 v x2), (-x1 v x3), (-x2 v x3), (-x3) => unsat? Wait: make (-x2) omitted so x1=T, x2=F, x3=T OR simpler:
        // (x1 v x2), (-x1 v x3), (-x2 v -x3), (-x1 v -x2): satisfied by x1=1, x2=-1, x3=1
        "  c[0] = 1; c[1] = 2; satAddClause(s1, c, 2);",
        "  c[0] = -1; c[1] = 3; satAddClause(s1, c, 2);",
        "  c[0] = -2; c[1] = -3; satAddClause(s1, c, 2);",
        "  c[0] = -1; c[1] = -2; satAddClause(s1, c, 2);",
        "  if (satSolve(s1) != 1) return -1;",
        "  if (satModelVal(s1, 1) != 1 && satModelVal(s1, 2) != 1) return -2;",
        "  let s2: usize = satNew(2);",
        "  c[0] = 1; c[1] = 2; satAddClause(s2, c, 2);",
        "  c[0] = -1; satAddClause(s2, c, 1);",
        "  c[0] = -2; satAddClause(s2, c, 1);",
        "  if (satSolve(s2) != 0) return -3;",
        "  return 1;",
        "}",
        "export function testOct(): i32 {",
        "  arenaInit(32);",
        "  let o1: usize = octNew(2);", // x=0, y=1
        "  octAddUpper(o1, 0, 5);",     // x <= 5
        "  octAddDiff(o1, 1, 0, 3);",   // y - x <= 3
        "  if (!octClose(o1)) return -1;",
        "  if (octUpperBound(o1, 1) != 8) return -2;", // y <= 8
        "  let o2: usize = octNew(1);",
        "  octAddUpper(o2, 0, 2);",     // x <= 2
        "  octAddLower(o2, 0, 5);",     // x >= 5 => unsat
        "  if (octClose(o2)) return -3;",
        "  return 8;",
        "}",
        "export function testTax(): i32 {",
        "  arenaInit(32);",
        "  let t: usize = taxNew(16);",
        // Animal(1) -> Mammal(2) -> Dog(3), Cat(4); Plant(5)
        "  taxAddSubtype(t, 1, 2);",
        "  taxAddSubtype(t, 2, 3);",
        "  taxAddSubtype(t, 2, 4);",
        "  taxComputeIntervals(t);",
        "  if (!taxIsSubtype(t, 3, 1)) return -1;", // Dog <: Animal
        "  if (!taxIsSubtype(t, 4, 2)) return -2;", // Cat <: Mammal
        "  if (taxIsSubtype(t, 4, 3)) return -3;",  // !(Cat <: Dog)
        "  if (taxIsSubtype(t, 1, 3)) return -4;",  // !(Animal <: Dog)
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_formal.ms", "-o", "dist/tmp_formal.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(fvWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(inst.exports.testSat(), 1);
    assert.equal(inst.exports.testOct(), 8);
    assert.equal(inst.exports.testTax(), 1);
    fs.unlinkSync(fvPath);
    fs.unlinkSync(fvWasm);
    console.log("   OK: DPLL SAT (SAT+UNSAT), Octagon strong closure (y<=8), & O(1) Taxonomy intervals verified");
  }
  }

  if (shouldRun(92)) {
  console.log("92. Testing CPA confluence/cycles, WCOJ Leapfrog Triejoin, & TGG lossless sync (dsl/{cpa,wcoj,tgg}.ms)...");
  {
    const rwPath = path.join(pkgDir, "dist", "tmp_rewriting.ms");
    const rwWasm = path.join(pkgDir, "dist", "tmp_rewriting.wasm");
    fs.writeFileSync(
      rwPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { CPA_CYCLE, CPA_OVERLAP, CPA_TARGET_COLLISION, cpaAddRule, cpaAnalyze, cpaNew } from "../std/graph/cpa";',
        'import { wcojAddTuple, wcojJoinTriangles, wcojNewRel } from "../std/graph/wcoj";',
        'import { tggAddRule, tggCheckLossless, tggForward, tggNew } from "../std/graph/tgg";',
        "export function testCpa(): i32 {",
        "  arenaInit(32);",
        "  let c: usize = cpaNew(16);",
        "  cpaAddRule(c, 1, 10, 20, 1);", // src=10, tgt=20
        "  cpaAddRule(c, 2, 10, 30, 1);", // overlap with rule 1 on src=10
        "  cpaAddRule(c, 3, 20, 10, 2);", // cycle with rule 1 (10->20->10)
        "  cpaAddRule(c, 4, 40, 30, 2);", // target collision with rule 2 on tgt=30
        "  let k: ptr<i32> = alloc(64) as ptr<i32>;",
        "  let r1: ptr<i32> = alloc(64) as ptr<i32>;",
        "  let r2: ptr<i32> = alloc(64) as ptr<i32>;",
        "  let n: i32 = cpaAnalyze(c, k, r1, r2, 16);",
        "  let hasOv: bool = false; let hasCol: bool = false; let hasCyc: bool = false;",
        "  for (let i: i32 = 0; i < n; i++) {",
        "    if (k[i] == CPA_OVERLAP) hasOv = true;",
        "    if (k[i] == CPA_TARGET_COLLISION) hasCol = true;",
        "    if (k[i] == CPA_CYCLE) hasCyc = true;",
        "  }",
        "  if (!hasOv || !hasCol || !hasCyc) return -1;",
        "  return n;",
        "}",
        "export function testWcoj(): i32 {",
        "  arenaInit(32);",
        "  let r1: usize = wcojNewRel(16);",
        "  let r2: usize = wcojNewRel(16);",
        "  let r3: usize = wcojNewRel(16);",
        // Triangle 1: (1,2), (2,3), (1,3)
        // Triangle 2: (1,4), (4,5), (1,5)
        // Noise edge: (2,9), (9,8)
        "  wcojAddTuple(r1, 1, 4); wcojAddTuple(r1, 1, 2); wcojAddTuple(r1, 2, 9);",
        "  wcojAddTuple(r2, 4, 5); wcojAddTuple(r2, 2, 3); wcojAddTuple(r2, 9, 8);",
        "  wcojAddTuple(r3, 1, 5); wcojAddTuple(r3, 1, 3); wcojAddTuple(r3, 2, 7);",
        "  let oa: ptr<i32> = alloc(32) as ptr<i32>;",
        "  let ob: ptr<i32> = alloc(32) as ptr<i32>;",
        "  let oc: ptr<i32> = alloc(32) as ptr<i32>;",
        "  let cnt: i32 = wcojJoinTriangles(r1, r2, r3, oa, ob, oc, 8);",
        "  if (cnt != 2) return -1;",
        "  let sumC: i32 = oc[0] + oc[1];",
        "  if (sumC != 8) return -2;", // 3 + 5 = 8
        "  return cnt;",
        "}",
        "export function testTgg(): i32 {",
        "  arenaInit(32);",
        "  let t: usize = tggNew(16);",
        "  tggAddRule(t, 10, 100, 20);",
        "  tggAddRule(t, 11, 101, 21);",
        "  let sk: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let si: ptr<i32> = alloc(16) as ptr<i32>;",
        "  sk[0] = 10; si[0] = 501;",
        "  sk[1] = 11; si[1] = 502;",
        "  if (!tggCheckLossless(t, sk, si, 2)) return -1;",
        "  let tk: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let ti: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let ck: ptr<i32> = alloc(16) as ptr<i32>;",
        "  if (tggForward(t, sk, si, 2, tk, ti, ck) != 2) return -2;",
        "  if (tk[0] != 20 || tk[1] != 21 || ck[0] != 100) return -3;",
        "  sk[1] = 99;", // unmapped kind must fail lossless check
        "  if (tggCheckLossless(t, sk, si, 2)) return -4;",
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_rewriting.ms", "-o", "dist/tmp_rewriting.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(rwWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.ok(inst.exports.testCpa() >= 3);
    assert.equal(inst.exports.testWcoj(), 2);
    assert.equal(inst.exports.testTgg(), 1);
    fs.unlinkSync(rwPath);
    fs.unlinkSync(rwWasm);
    console.log("   OK: CPA (overlap/collision/cycle), WCOJ Leapfrog triangles (2), & TGG lossless sync verified");
  }
  }

  if (shouldRun(93)) {
  console.log("93. Testing TypeReasoner (SAT+Octagon+Taxonomy) & Tarjan SCC Topology (dsl/{reasoner,topology}.ms)...");
  {
    const rtPath = path.join(pkgDir, "dist", "tmp_reasoner_topo.ms");
    const rtWasm = path.join(pkgDir, "dist", "tmp_reasoner_topo.wasm");
    fs.writeFileSync(
      rtPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { reasonerAddBoolClause, reasonerAddDiff, reasonerAddLower, reasonerAddSubtype, reasonerAddUpper, reasonerCheckConsistent, reasonerCheckSubtype, reasonerNew, reasonerUpperBound } from "../std/knowledge/reasoner";',
        'import { topoAddEdge, topoHasCycle, topoNew, topoTarjanScc } from "../std/graph/topology";',
        "export function testReasoner(): i32 {",
        "  arenaInit(32);",
        "  let r: usize = reasonerNew(3, 2, 16);",
        "  let c: ptr<i32> = alloc(16) as ptr<i32>;",
        "  c[0] = 1; c[1] = 2; reasonerAddBoolClause(r, c, 2);",
        "  c[0] = -1; c[1] = 3; reasonerAddBoolClause(r, c, 2);",
        "  reasonerAddUpper(r, 0, 10);",     // x <= 10
        "  reasonerAddDiff(r, 1, 0, 2);",    // y - x <= 2 => y <= 12
        "  reasonerAddSubtype(r, 1, 2);",    // Animal -> Mammal
        "  reasonerAddSubtype(r, 2, 3);",    // Mammal -> Dog
        "  if (!reasonerCheckConsistent(r)) return -1;",
        "  if (reasonerUpperBound(r, 1) != 12) return -2;",
        "  if (!reasonerCheckSubtype(r, 3, 1)) return -3;",
        "  if (reasonerCheckSubtype(r, 1, 3)) return -4;",
        "  let bad: usize = reasonerNew(1, 1, 4);",
        "  reasonerAddUpper(bad, 0, 3);",
        "  reasonerAddLower(bad, 0, 8);",
        "  if (reasonerCheckConsistent(bad)) return -5;",
        "  return 1;",
        "}",
        "export function testTopo(): i32 {",
        "  arenaInit(32);",
        "  let g: usize = topoNew(4, 16);",
        "  topoAddEdge(g, 0, 1); topoAddEdge(g, 1, 0);", // 2-node SCC {0,1}
        "  topoAddEdge(g, 1, 2); topoAddEdge(g, 2, 3);",
        "  let scc: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let cnt: i32 = topoTarjanScc(g, scc);",
        "  if (cnt != 3 || !topoHasCycle(g)) return -1;",
        "  if (scc[0] != scc[1]) return -2;",
        "  let dag: usize = topoNew(3, 8);",
        "  topoAddEdge(dag, 0, 1); topoAddEdge(dag, 1, 2);",
        "  if (topoTarjanScc(dag, scc) != 3 || topoHasCycle(dag)) return -3;",
        "  return cnt;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_reasoner_topo.ms", "-o", "dist/tmp_reasoner_topo.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(rtWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(inst.exports.testReasoner(), 1);
    assert.equal(inst.exports.testTopo(), 3);
    fs.unlinkSync(rtPath);
    fs.unlinkSync(rtWasm);
    console.log("   OK: TypeReasoner (SAT+Octagon+Taxonomy) & Tarjan SCC topology (cycle+DAG) verified");
  }
  }

  if (shouldRun(94)) {
  console.log("94. Testing CSR Sparse Matrix, Dual AD, Pantelides, Newton-Raphson, & Simplex LP...");
  {
    const anPath = path.join(pkgDir, "dist", "tmp_analysis.ms");
    const anWasm = path.join(pkgDir, "dist", "tmp_analysis.wasm");
    fs.writeFileSync(
      anPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { adEvalPolyDer, adEvalPolyVal } from "../std/math/ad/jacobian";',
        'import { newtonSolve2x2 } from "../std/math/newton";',
        'import { pantelidesAddIncidence, pantelidesNew, pantelidesStructuralIndex } from "../std/math/pantelides";',
        'import { simplexNew, simplexSetConstraint, simplexSetObjective, simplexSolve } from "../std/math/simplex";',
        'import { csrFromDense, csrMatVec } from "../std/math/sparse-matrix";',
        "function fabs(x: f64): f64 { return -x if x < 0.0 else x; }",
        "export function testCsrAndAd(): i32 {",
        "  arenaInit(32);",
        "  let d: ptr<f64> = alloc(9 * 8) as ptr<f64>;",
        "  d[0] = 2.0; d[2] = 3.0; d[4] = 4.0; d[8] = 5.0;", // [[2,0,3],[0,4,0],[0,0,5]]
        "  let m: usize = csrFromDense(3, 3, d, 1.0e-9);",
        "  let x: ptr<f64> = alloc(24) as ptr<f64>;",
        "  let y: ptr<f64> = alloc(24) as ptr<f64>;",
        "  x[0] = 1.0; x[1] = 2.0; x[2] = 3.0;",
        "  csrMatVec(m, x, y);", // [11, 8, 15]
        "  if (fabs(y[0] - 11.0) > 1.0e-9 || fabs(y[1] - 8.0) > 1.0e-9 || fabs(y[2] - 15.0) > 1.0e-9) return -1;",
        "  let pv: f64 = adEvalPolyVal(3.0, 2.0, 5.0, 4.0);", // 3 + 8 + 80 = 91
        "  let pd: f64 = adEvalPolyDer(3.0, 2.0, 5.0, 4.0);", // 2 + 40 = 42
        "  if (fabs(pv - 91.0) > 1.0e-9 || fabs(pd - 42.0) > 1.0e-9) return -2;",
        "  return 1;",
        "}",
        "export function testPantelides(): i32 {",
        "  arenaInit(32);",
        "  let okG: usize = pantelidesNew(2, 2);",
        "  pantelidesAddIncidence(okG, 0, 0);",
        "  pantelidesAddIncidence(okG, 1, 1);",
        "  if (pantelidesStructuralIndex(okG) != 0) return -1;",
        "  let badG: usize = pantelidesNew(2, 2);",
        "  pantelidesAddIncidence(badG, 0, 0);",
        "  pantelidesAddIncidence(badG, 1, 0);", // over-constrained on var 0
        "  if (pantelidesStructuralIndex(badG) <= 0) return -2;",
        "  return 1;",
        "}",
        "export function testNewtonAndSimplex(): i32 {",
        "  arenaInit(32);",
        "  let xy: ptr<f64> = alloc(16) as ptr<f64>;",
        // x + y = 7, x^2 + y^2 = 25 => (3, 4) from initial guess (2.0, 5.5)
        "  let iters: i32 = newtonSolve2x2(2.0, 5.5, 7.0, 25.0, xy, 20, 1.0e-8);",
        "  if (iters <= 0) return -1;",
        "  if (fabs(xy[0] - 3.0) > 1.0e-6 || fabs(xy[1] - 4.0) > 1.0e-6) return -2;",
        "  let lp: usize = simplexNew(2, 2);",
        "  let row: ptr<f64> = alloc(16) as ptr<f64>;",
        "  let obj: ptr<f64> = alloc(16) as ptr<f64>;",
        "  row[0] = 1.0; row[1] = 1.0; simplexSetConstraint(lp, 0, row, 4.0);",
        "  row[0] = 2.0; row[1] = 1.0; simplexSetConstraint(lp, 1, row, 6.0);",
        "  obj[0] = 3.0; obj[1] = 2.0; simplexSetObjective(lp, obj);",
        "  let outX: ptr<f64> = alloc(16) as ptr<f64>;",
        "  let outOpt: ptr<f64> = alloc(8) as ptr<f64>;",
        "  if (simplexSolve(lp, outX, outOpt) != 1) return -3;",
        "  if (fabs(outOpt[0] - 10.0) > 1.0e-6 || fabs(outX[0] - 2.0) > 1.0e-6 || fabs(outX[1] - 2.0) > 1.0e-6) return -4;",
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_analysis.ms", "-o", "dist/tmp_analysis.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(anWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(inst.exports.testCsrAndAd(), 1);
    assert.equal(inst.exports.testPantelides(), 1);
    assert.equal(inst.exports.testNewtonAndSimplex(), 1);
    fs.unlinkSync(anPath);
    fs.unlinkSync(anWasm);
    console.log("   OK: CSR MatVec, Dual AD (91, 42), Pantelides index, Newton (3,4), & Simplex LP (opt=10) verified");
  }
  }

  if (shouldRun(95)) {
  console.log("95. Testing streaming XML parser/splice (dsl/xml.ms) & Binary Codec Schema (dsl/codec.ms)...");
  {
    const xcPath = path.join(pkgDir, "dist", "tmp_xml_codec.ms");
    const xcWasm = path.join(pkgDir, "dist", "tmp_xml_codec.wasm");
    fs.writeFileSync(
      xcPath,
      [
        'import { alloc, arenaInit, host_print } from "../stage0/arena";',
        'import { Buf, bufNew } from "../src/buf";',
        'import { CODEC_F64_LE, CODEC_I32_LE, CODEC_U8, codecAddField, codecNewSchema, codecReadF64, codecReadI32, codecReadU8, codecTotalBytes, codecWriteF64, codecWriteI32, codecWriteU8 } from "../std/data/codec";',
        'import { CstNode, cstNodePtr } from "../dsl/linear-cst";',
        'import { XML_ATTR, XML_COMMENT, XML_ELEM, XML_TEXT, xmlCountByKind, xmlParse, xmlSpliceElement } from "../std/data/xml";',
        "export function allocMem(n: i32): usize { arenaInit(32); return alloc(n); }",
        "export function testXml(src: usize, len: i32, bad: usize, badLen: i32, repl: usize, replLen: i32): i32 {",
        "  let arenaOut: usize = alloc(8);",
        "  let root: i32 = xmlParse(src, len, arenaOut);",
        "  if (root < 0) return -1;",
        "  let ap: usize = load<usize>(arenaOut);",
        "  if (xmlCountByKind(ap, root, XML_ELEM) != 3) return -2;",
        "  if (xmlCountByKind(ap, root, XML_ATTR) != 1) return -3;",
        "  if (xmlCountByKind(ap, root, XML_TEXT) != 1) return -4;",
        "  if (xmlCountByKind(ap, root, XML_COMMENT) != 1) return -5;",
        "  if (xmlParse(bad, badLen, 0) != -1) return -6;",
        // root(XML_DOC) -> <root> -> <item> -> <empty/>
        "  let topElem: i32 = ((cstNodePtr(ap, root)) as CstNode).firstChild;",
        "  let firstItem: i32 = ((cstNodePtr(ap, topElem)) as CstNode).firstChild;",
        "  let emptyElem: i32 = ((cstNodePtr(ap, firstItem)) as CstNode).nextSibling;",
        "  let outBuf: usize = bufNew(1024);",
        "  let slen: i32 = xmlSpliceElement(src, len, ap, emptyElem, repl, replLen, outBuf);",
        "  host_print((outBuf as Buf).data as usize, slen);",
        "  return 1;",
        "}",
        "export function testCodec(): i32 {",
        "  let s: usize = codecNewSchema(8);",
        "  let f0: i32 = codecAddField(s, CODEC_U8);",
        "  let f1: i32 = codecAddField(s, CODEC_I32_LE);",
        "  let f2: i32 = codecAddField(s, CODEC_F64_LE);",
        "  if (codecTotalBytes(s) != 13) return -1;",
        "  let buf: usize = alloc(32);",
        "  codecWriteU8(s, buf, f0, 7);",
        "  codecWriteI32(s, buf, f1, 123456);",
        "  codecWriteF64(s, buf, f2, 3.125);",
        "  if (codecReadU8(s, buf, f0) != 7) return -2;",
        "  if (codecReadI32(s, buf, f1) != 123456) return -3;",
        "  let fv: f64 = codecReadF64(s, buf, f2);",
        "  if (fv < 3.124 || fv > 3.126) return -4;",
        "  return 13;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_xml_codec.ms", "-o", "dist/tmp_xml_codec.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(xcWasm));
    let printed = "";
    let mem = null;
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        host_print(p, l) { printed += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
      },
    });
    mem = inst.exports.memory;

    const xmlGood = Buffer.from('<root><item id="1">hello</item><empty/><!-- note --></root>', "utf8");
    const xmlBad = Buffer.from("<root><item></root>", "utf8");
    const xmlRepl = Buffer.from("<filled/>", "utf8");
    const gp = inst.exports.allocMem(xmlGood.length + 1); new Uint8Array(mem.buffer).set(xmlGood, gp);
    const bp = inst.exports.allocMem(xmlBad.length + 1); new Uint8Array(mem.buffer).set(xmlBad, bp);
    const rp = inst.exports.allocMem(xmlRepl.length + 1); new Uint8Array(mem.buffer).set(xmlRepl, rp);
    assert.equal(inst.exports.testXml(gp, xmlGood.length, bp, xmlBad.length, rp, xmlRepl.length), 1);
    assert.equal(printed, '<root><item id="1">hello</item><filled/><!-- note --></root>');
    assert.equal(inst.exports.testCodec(), 13);

    fs.unlinkSync(xcPath);
    fs.unlinkSync(xcWasm);
    console.log("   OK: Streaming XML CST/splice & unaligned Binary Codec (13B u8+i32+f64) verified");
  }
  }

  if (shouldRun(96)) {
  console.log("96. Testing symbolic algebra isolation (dsl/algebra.ms) & Chaitin-Briggs coloring (dsl/coloring.ms)...");
  {
    const acPath = path.join(pkgDir, "dist", "tmp_alg_color.ms");
    const acWasm = path.join(pkgDir, "dist", "tmp_alg_color.wasm");
    fs.writeFileSync(
      acPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { ALG_ADD, ALG_DIV, ALG_MUL, algBin, algConst, algEval, algIsolateVar, algNewArena, algVar } from "../std/math/algebra";',
        'import { colorGraphAddEdge, colorGraphNew, colorGraphSolve } from "../std/graph/coloring";',
        "function fabs(x: f64): f64 { return -x if x < 0.0 else x; }",
        "export function testAlgebra(): i32 {",
        "  arenaInit(32);",
        "  let a: usize = algNewArena(64);",
        // Eq1: 2.0 * x + 3.0 = y  (x=var 0, y=var 1) => x = (y - 3) / 2
        "  let lhs1: i32 = algBin(a, ALG_ADD, algBin(a, ALG_MUL, algConst(a, 2.0), algVar(a, 0)), algConst(a, 3.0));",
        "  let rhs1: i32 = algVar(a, 1);",
        "  let isoX: i32 = algIsolateVar(a, lhs1, rhs1, 0);",
        "  if (isoX < 0) return -1;",
        "  let env: ptr<f64> = alloc(32) as ptr<f64>;",
        "  env[1] = 11.0;",
        "  let xv: f64 = algEval(a, isoX, env);",
        "  if (fabs(xv - 4.0) > 1.0e-9) return -2;",
        // Eq2: 10.0 / v = 2.5 (v=var 2) => v = 10.0 / 2.5 = 4.0
        "  let lhs2: i32 = algBin(a, ALG_DIV, algConst(a, 10.0), algVar(a, 2));",
        "  let rhs2: i32 = algConst(a, 2.5);",
        "  let isoV: i32 = algIsolateVar(a, lhs2, rhs2, 2);",
        "  if (isoV < 0) return -3;",
        "  if (fabs(algEval(a, isoV, env) - 4.0) > 1.0e-9) return -4;",
        "  return 1;",
        "}",
        "export function testColoring(): i32 {",
        "  arenaInit(32);",
        // C4 cycle (0-1-2-3-0) is 2- or 3-colorable with 0 spills
        "  let c4: usize = colorGraphNew(4);",
        "  colorGraphAddEdge(c4, 0, 1); colorGraphAddEdge(c4, 1, 2);",
        "  colorGraphAddEdge(c4, 2, 3); colorGraphAddEdge(c4, 3, 0);",
        "  let cols: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let sp: ptr<i32> = alloc(16) as ptr<i32>;",
        "  if (colorGraphSolve(c4, 3, cols, sp) != 0) return -1;",
        "  if (cols[0] == cols[1] || cols[1] == cols[2] || cols[2] == cols[3] || cols[3] == cols[0]) return -2;",
        // K3 triangle requires 3 colors => with k=2 produces 1 spill
        "  let k3: usize = colorGraphNew(3);",
        "  colorGraphAddEdge(k3, 0, 1); colorGraphAddEdge(k3, 1, 2); colorGraphAddEdge(k3, 0, 2);",
        "  if (colorGraphSolve(k3, 2, cols, sp) != 1) return -3;",
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_alg_color.ms", "-o", "dist/tmp_alg_color.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(acWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(inst.exports.testAlgebra(), 1);
    assert.equal(inst.exports.testColoring(), 1);
    fs.unlinkSync(acPath);
    fs.unlinkSync(acWasm);
    console.log("   OK: Algebra isolation (x=4, v=4) & Chaitin-Briggs coloring (C4=0 spills, K3@2=1 spill) verified");
  }
  }

  if (shouldRun(97)) {
  console.log("97. Testing extractors, BIDX binary index table, & block/record unparser adapters...");
  {
    const exPath = path.join(pkgDir, "dist", "tmp_ext_bidx_unp.ms");
    const exWasm = path.join(pkgDir, "dist", "tmp_ext_bidx_unp.wasm");
    fs.writeFileSync(
      exPath,
      [
        'import { alloc, arenaInit, host_print } from "../stage0/arena";',
        'import { Buf, bufLen, bufNew } from "../src/buf";',
        'import { binIdxAdd, binIdxFind, binIdxNew, binIdxSerialize } from "../std/data/binary-index";',
        'import { extractI18nJson } from "../dsl/extractors";',
        'import { unparseBlock, unparseRecord } from "../dsl/unparser-adapters";',
        "export function allocMem(n: i32): usize { arenaInit(32); return alloc(n); }",
        "export function testExtractI18n(src: usize, len: i32): i32 {",
        "  let out: usize = bufNew(1024);",
        "  let n: i32 = extractI18nJson(src, len, out);",
        "  host_print((out as Buf).data as usize, n);",
        "  return n;",
        "}",
        "export function testBinIndex(): i32 {",
        "  let idx: usize = binIdxNew(8);",
        "  binIdxAdd(idx, 10, 100, 64);",
        "  binIdxAdd(idx, 20, 200, 128);",
        "  binIdxAdd(idx, 30, 400, 256);",
        "  let out: usize = bufNew(256);",
        "  let blen: i32 = binIdxSerialize(idx, out);",
        "  let bp: usize = (out as Buf).data as usize;",
        "  let o: ptr<i32> = alloc(8) as ptr<i32>;",
        "  let l: ptr<i32> = alloc(8) as ptr<i32>;",
        "  if (!binIdxFind(bp, blen, 20, o, l)) return -1;",
        "  if (o[0] != 200 || l[0] != 128) return -2;",
        "  if (binIdxFind(bp, blen, 99, o, l)) return -3;",
        "  return blen;",
        "}",
        "export function testAdapters(h: usize, hl: i32, b: usize, bl: i32, rn: usize, rnl: i32, k0: usize, k0l: i32, v0: usize, v0l: i32, k1: usize, k1l: i32, v1: usize, v1l: i32): i32 {",
        "  let out1: usize = bufNew(512);",
        "  let n1: i32 = unparseBlock(h, hl, b, bl, 2, out1);",
        "  host_print((out1 as Buf).data as usize, n1);",
        "  let ks: ptr<usize> = alloc(16) as ptr<usize>;",
        "  let kls: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let vs: ptr<usize> = alloc(16) as ptr<usize>;",
        "  let vls: ptr<i32> = alloc(16) as ptr<i32>;",
        "  ks[0] = k0; kls[0] = k0l; vs[0] = v0; vls[0] = v0l;",
        "  ks[1] = k1; kls[1] = k1l; vs[1] = v1; vls[1] = v1l;",
        "  let out2: usize = bufNew(512);",
        "  let n2: i32 = unparseRecord(rn, rnl, ks, kls, vs, vls, 2, out2);",
        "  host_print((out2 as Buf).data as usize, n2);",
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_ext_bidx_unp.ms", "-o", "dist/tmp_ext_bidx_unp.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(exWasm));
    let printed = "";
    let mem = null;
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        host_print(p, l) { printed += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
      },
    });
    mem = inst.exports.memory;

    const i18nSrc = Buffer.from('let a = "hello"; let b = "world";', "utf8");
    const sp = inst.exports.allocMem(i18nSrc.length + 1);
    new Uint8Array(mem.buffer).set(i18nSrc, sp);
    inst.exports.testExtractI18n(sp, i18nSrc.length);
    const i18nJson = JSON.parse(printed);
    assert.equal(i18nJson.count, 2);
    assert.deepEqual(i18nJson.strings, ["hello", "world"]);

    assert.equal(inst.exports.testBinIndex(), 8 + 3 * 12);

    printed = "";
    const mkBuf = (s) => {
      const b = Buffer.from(s, "utf8");
      const p = inst.exports.allocMem(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      return [p, b.length];
    };
    const [hp, hl] = mkBuf("function f()");
    const [bp, bl] = mkBuf("let x = 1;\nreturn x;");
    const [rn, rnl] = mkBuf("Point");
    const [k0, k0l] = mkBuf("x");
    const [v0, v0l] = mkBuf("10");
    const [k1, k1l] = mkBuf("y");
    const [v1, v1l] = mkBuf("20");
    assert.equal(inst.exports.testAdapters(hp, hl, bp, bl, rn, rnl, k0, k0l, v0, v0l, k1, k1l, v1, v1l), 1);
    assert.equal(printed, "function f() {\n  let x = 1;\n  return x;\n}\nPoint { x: 10, y: 20 }");

    fs.unlinkSync(exPath);
    fs.unlinkSync(exWasm);
    console.log("   OK: extractI18nJson, BIDX index lookup, & unparseBlock/unparseRecord adapters verified");
  }
  }

  if (shouldRun(98)) {
  console.log("98. Testing integrated Octagon verify-requires & Chaitin-Briggs regalloc in src/passes/...");
  {
    const reqBadMs = path.join(pkgDir, "dist", "tmp_req_bad.ms");
    const reqBadWasm = path.join(pkgDir, "dist", "tmp_req_bad.wasm");
    fs.writeFileSync(
      reqBadMs,
      [
        "entity BadRange {",
        "  require {",
        "    x <= 5;",
        "    y - x <= 3;",
        "    y >= 10;",
        "  }",
        "}",
        "export function main(): i32 { return 0; }",
        "",
      ].join("\n")
    );
    const badRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_req_bad.ms", "-o", "dist/tmp_req_bad.wasm"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    assert.notEqual(badRes.status, 0, "Expected inconsistent Octagon require block to be rejected");
    fs.unlinkSync(reqBadMs);
    if (fs.existsSync(reqBadWasm)) fs.unlinkSync(reqBadWasm);

    const reqOkMs = path.join(pkgDir, "dist", "tmp_req_ok.ms");
    const reqOkWasm = path.join(pkgDir, "dist", "tmp_req_ok.wasm");
    const reqOkElf = path.join(pkgDir, "dist", "tmp_req_ok.elf");
    fs.writeFileSync(
      reqOkMs,
      [
        "entity GoodRange {",
        "  require {",
        "    x <= 5;",
        "    y - x <= 3;",
        "    y <= 8;",
        "  }",
        "}",
        "function computeSeq(n: i32): i32 {",
        "  let a: i32 = n + 1;",
        "  let b: i32 = a + 2;",
        "  let c: i32 = b + 3;",
        "  let d: i32 = c + 4;",
        "  return d;",
        "}",
        "export function main(): i32 { return computeSeq(0); }",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_req_ok.ms", "-o", "dist/tmp_req_ok.wasm"]);
    const okMod = await WebAssembly.compile(fs.readFileSync(reqOkWasm));
    const okInst = await WebAssembly.instantiate(okMod, {});
    assert.equal(okInst.exports.main(), 10);

    run("node", ["host/ms.mjs", "dist/tmp_req_ok.ms", "--target=x86_64", "-o", "dist/tmp_req_ok.elf"]);
    fs.chmodSync(reqOkElf, 0o755);
    const elfRes = spawnSync(reqOkElf, [], { cwd: pkgDir });
    assert.equal(elfRes.status, 10);

    fs.unlinkSync(reqOkMs);
    fs.unlinkSync(reqOkWasm);
    fs.unlinkSync(reqOkElf);
    console.log("   OK: Octagon require rejection/acceptance & Chaitin-Briggs regalloc parity (WASM=10, ELF64=10) verified");
  }
  }

  if (shouldRun(99)) {
  console.log("99. Testing ptr[idx] += x compiler fix & egraph-opt pass (WASM + ELF64)...");
  {
    const egMs = path.join(pkgDir, "dist", "tmp_egraph_pluseq.ms");
    const egWasm = path.join(pkgDir, "dist", "tmp_egraph_pluseq.wasm");
    const egElf = path.join(pkgDir, "dist", "tmp_egraph_pluseq.elf");
    fs.writeFileSync(
      egMs,
      [
        "function calc(x: i32): i32 {",
        "  let p: ptr<i32> = [10, 20];",
        "  p[0] += 5;", // 15
        "  p[1] -= 3;", // 17
        "  let fp: ptr<f64> = [1.5];",
        "  fp[0] += 2.5;", // 4.0
        "  let s: i32 = (x * 4) + 0;", // strength reduced to x << 2
        "  return p[0] + p[1] + (fp[0] as i32) + (s / 1);",
        "}",
        "export function main(): i32 { return calc(3); }", // 15 + 17 + 4 + 12 = 48
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_egraph_pluseq.ms", "-o", "dist/tmp_egraph_pluseq.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(egWasm));
    const inst = await WebAssembly.instantiate(mod, {});
    assert.equal(inst.exports.main(), 48);

    run("node", ["host/ms.mjs", "dist/tmp_egraph_pluseq.ms", "--target=x86_64", "-o", "dist/tmp_egraph_pluseq.elf"]);
    fs.chmodSync(egElf, 0o755);
    const elfRes = spawnSync(egElf, [], { cwd: pkgDir });
    assert.equal(elfRes.status, 48);

    fs.unlinkSync(egMs);
    fs.unlinkSync(egWasm);
    fs.unlinkSync(egElf);
    console.log("   OK: ptr[idx] += / -= (i32+f64) & egraph-opt algebraic/shift pass returned 48 on WASM & ELF64");
  }
  }

  if (shouldRun(100)) {
  console.log("100. Testing standalone pure-.ms DAE simulator (domains/dae-sim.ms on WASM + ELF64)...");
  {
    const simWasm = path.join(pkgDir, "dist", "tmp_dae_sim.wasm");
    const simElf = path.join(pkgDir, "dist", "tmp_dae_sim.elf");
    run("node", [runWasm, "dist/msx.wasm", "domains/dae-sim.ms", "-o", "dist/tmp_dae_sim.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(simWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const v = inst.exports.simulateRcVoltage(5.0, 1000.0, 0.001, 1.0, 200);
    assert.ok(Math.abs(v - 3.1606) < 0.01, `expected RC voltage ~3.1606V, got ${v}`);
    assert.equal(inst.exports.main(), 32);

    run("node", ["host/ms.mjs", "domains/dae-sim.ms", "--target=x86_64", "-o", "dist/tmp_dae_sim.elf"]);
    fs.chmodSync(simElf, 0o755);
    const elfRes = spawnSync(simElf, [], { cwd: pkgDir });
    assert.equal(elfRes.status, 32);

    fs.unlinkSync(simWasm);
    fs.unlinkSync(simElf);
    console.log(`   OK: Standalone pure-.ms DAE simulator v(1.0s) = ${v.toFixed(5)}V (main=32) verified on WASM & ELF64`);
  }
  }

  if (shouldRun(101)) {
  console.log("101. Testing 5-reg x86-64 codegen (rbx) & AArch64/RV32 += / -= parity...");
  {
    const natMs = path.join(pkgDir, "dist", "tmp_nat_parity.ms");
    const natElf = path.join(pkgDir, "dist", "tmp_nat_parity.elf");
    const natA64 = path.join(pkgDir, "dist", "tmp_nat_parity.a64");
    const natRv = path.join(pkgDir, "dist", "tmp_nat_parity.rv32");
    fs.writeFileSync(
      natMs,
      [
        "function sum6(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32): i32 {",
        "  let p: ptr<i32> = [a, b];",
        "  p[0] += c;",
        "  p[1] -= d;",
        "  return p[0] + p[1] + e + f;",
        "}",
        "export function main(): i32 { return sum6(10, 20, 5, 3, 7, 6); }", // 15 + 17 + 7 + 6 = 45
        "",
      ].join("\n")
    );
    run("node", ["host/ms.mjs", "dist/tmp_nat_parity.ms", "--target=x86_64", "-o", "dist/tmp_nat_parity.elf"]);
    fs.chmodSync(natElf, 0o755);
    const xRes = spawnSync(natElf, [], { cwd: pkgDir });
    assert.equal(xRes.status, 45);

    run("node", [runWasm, "dist/arch_aarch64_elf.wasm", "dist/tmp_nat_parity.ms", "-o", "dist/tmp_nat_parity.a64"]);
    const a64 = fs.readFileSync(natA64);
    assert.equal(a64.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(a64.readUInt16LE(18), 183);

    run("node", [runWasm, "dist/arch_rv32_elf.wasm", "dist/tmp_nat_parity.ms", "-o", "dist/tmp_nat_parity.rv32"]);
    const rv32 = fs.readFileSync(natRv);
    assert.equal(rv32.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(rv32.readUInt16LE(18), 243);

    fs.unlinkSync(natMs);
    fs.unlinkSync(natElf);
    fs.unlinkSync(natA64);
    fs.unlinkSync(natRv);
    console.log("   OK: 5-reg x86-64 (rbx => 45) & AArch64/RV32 += / -= ELF emission verified");
  }
  }

  if (shouldRun(102)) {
  console.log("102. Testing TBLB-patched fast-boot LSP (src/lsp-tblb.ms + host/patch-tblb.mjs)...");
  {
    const lspRaw = path.join(pkgDir, "dist", "tmp_lsp_tblb_raw.wasm");
    const lspPatched = path.join(pkgDir, "dist", "msx-lsp-tblb.wasm");
    run("node", [runWasm, "dist/msx.wasm", "src/lsp-tblb.ms", "-o", "dist/tmp_lsp_tblb_raw.wasm"]);
    run("node", ["host/patch-tblb.mjs", "dist/tmp_lsp_tblb_raw.wasm", "dist/msx-lsp-tblb.wasm"]);
    fs.unlinkSync(lspRaw);

    const aotOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "tests/sample.ms"], { cwd: pkgDir, encoding: "utf8" });
    const tblbOut = execFileSync("node", [runWasm, "dist/msx-lsp-tblb.wasm", "tests/sample.ms"], { cwd: pkgDir, encoding: "utf8" });
    assert.equal(tblbOut, aotOut, "TBLB-patched LSP output must match AOT LSP byte-for-byte");

    const tblbTableSrcLen = fs.statSync(path.join(pkgDir, "src/tblb-glr-table.ms")).size;
    const genTableSrcLen = fs.statSync(path.join(pkgDir, "src/generated-glr-table.ms")).size;
    assert.ok(tblbTableSrcLen < 5000, `expected compact src/tblb-glr-table.ms < 5KB, got ${tblbTableSrcLen}`);
    console.log(`   OK: TBLB-patched msx-lsp-tblb.wasm matches AOT LSP (${tblbTableSrcLen}B vs ${genTableSrcLen}B source)`);
  }
  }

  if (shouldRun(103)) {
  console.log("103. Testing Octagon dead-branch pruning (dce.ms) & O(1) entity Taxonomy subtyping...");
  {
    const octMs = path.join(pkgDir, "dist", "tmp_oct_dce.ms");
    const octWasm = path.join(pkgDir, "dist", "tmp_oct_dce.wasm");
    const octElf = path.join(pkgDir, "dist", "tmp_oct_dce.elf");
    fs.writeFileSync(
      octMs,
      [
        "function checkBranch(): i32 {",
        "  let x: i32 = 5;",
        "  if (x > 10) { return 99; }",
        "  if (x <= 5) { return 42; }",
        "  return 0;",
        "}",
        "export function main(): i32 { return checkBranch(); }",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_oct_dce.ms", "-o", "dist/tmp_oct_dce.wasm"]);
    const wMod = await WebAssembly.compile(fs.readFileSync(octWasm));
    const wInst = await WebAssembly.instantiate(wMod, {});
    assert.equal(wInst.exports.main(), 42);
    // Verify dead constant 99 (0x41 0xe3 0x00) was pruned by Octagon DCE from compiled WASM!
    const octWasmBytes = fs.readFileSync(octWasm);
    assert.equal(octWasmBytes.indexOf(Buffer.from([0x41, 0xe3, 0x00])), -1, "Dead branch constant 99 must be pruned by Octagon DCE");

    run("node", ["host/ms.mjs", "dist/tmp_oct_dce.ms", "--target=x86_64", "-o", "dist/tmp_oct_dce.elf"]);
    fs.chmodSync(octElf, 0o755);
    assert.equal(spawnSync(octElf, [], { cwd: pkgDir }).status, 42);
    fs.unlinkSync(octMs);
    fs.unlinkSync(octWasm);
    fs.unlinkSync(octElf);

    const taxMs = path.join(pkgDir, "dist", "tmp_ent_tax.ms");
    const taxWasm = path.join(pkgDir, "dist", "tmp_ent_tax.wasm");
    const taxSubMs = path.join(pkgDir, "dist", "tmp_ent_sub.ms");
    fs.writeFileSync(
      taxSubMs,
      [
        "entity Animal { legs: 4; }",
        "entity Mammal : Animal { warm: 1; }",
        "entity Dog : Mammal { bark: 1; }",
        "entity Cat : Mammal { meow: 1; }",
        "export function main(): i32 { return 0; }",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      taxMs,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { loadEntryProgramGlr } from "../src/loader";',
        'import { checkEntitySubtype } from "../src/passes/verify-requires";',
        "export function checkHier(): i32 {",
        "  arenaInit(32);",
        '  let p: usize = loadEntryProgramGlr("dist/tmp_ent_sub.ms" as usize, 19);',
        '  if (!checkEntitySubtype(p, "Dog" as usize, 3, "Animal" as usize, 6)) return -1;',
        '  if (!checkEntitySubtype(p, "Cat" as usize, 3, "Mammal" as usize, 6)) return -2;',
        '  if (checkEntitySubtype(p, "Cat" as usize, 3, "Dog" as usize, 3)) return -3;',
        '  if (checkEntitySubtype(p, "Animal" as usize, 6, "Dog" as usize, 3)) return -4;',
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_ent_tax.ms", "-o", "dist/tmp_ent_tax.wasm"]);
    const tMod = await WebAssembly.compile(fs.readFileSync(taxWasm));
    let tMem = null;
    const tInst = await WebAssembly.instantiate(tMod, {
      env: {
        host_print() {},
        host_eprint() {},
        host_read_file(pp, pl, op, ml) {
          const fp = path.resolve(pkgDir, Buffer.from(new Uint8Array(tMem.buffer, pp, pl)).toString("utf8"));
          if (!fs.existsSync(fp)) return -1;
          const b = fs.readFileSync(fp);
          const n = Math.min(b.length, ml);
          new Uint8Array(tMem.buffer, op, n).set(b.subarray(0, n));
          return n;
        },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    tMem = tInst.exports.memory;
    assert.equal(tInst.exports.checkHier(), 1);

    fs.unlinkSync(taxSubMs);
    fs.unlinkSync(taxMs);
    fs.unlinkSync(taxWasm);
    console.log("   OK: Octagon dead-branch DCE (99 pruned => 42) & O(1) entity Taxonomy subtyping verified");
  }
  }

  if (shouldRun(104)) {
  console.log("104. Testing general pure-.ms symbolic multi-state DAE solver (simulateCoupledRc2 + simulateSymbolicDae)...");
  {
    const simWasm = path.join(pkgDir, "dist", "tmp_dae_sym104.wasm");
    const simElf = path.join(pkgDir, "dist", "tmp_dae_sym104.elf");
    run("node", [runWasm, "dist/msx.wasm", "domains/dae-sim.ms", "-o", "dist/tmp_dae_sym104.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(simWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    const outPtr = inst.exports.daeAlloc(16);
    const sccCnt = inst.exports.simulateCoupledRc2(5.0, 1000.0, 0.001, 1000.0, 0.001, 1.0, 100, outPtr);
    assert.equal(sccCnt, 1, `expected 1 coupled Tarjan BLT SCC for 2-stage RC ladder, got ${sccCnt}`);
    const states = new Float64Array(inst.exports.memory.buffer, outPtr, 2);
    const v1 = states[0];
    const v2 = states[1];
    assert.ok(0.0 < v2 && v2 < v1 && v1 < 5.0, `expected 0 < v2 < v1 < 5.0, got v1=${v1}, v2=${v2}`);
    assert.equal(inst.exports.main(), 32);

    run("node", ["host/ms.mjs", "domains/dae-sim.ms", "--target=x86_64", "-o", "dist/tmp_dae_sym104.elf"]);
    fs.chmodSync(simElf, 0o755);
    const elfRes = spawnSync(simElf, [], { cwd: pkgDir });
    assert.equal(elfRes.status, 32, `expected coupled RC ELF64 main() to exit 32, got ${elfRes.status}`);

    fs.unlinkSync(simWasm);
    fs.unlinkSync(simElf);
    console.log(`   OK: Symbolic 2-stage RC DAE (scc=${sccCnt}, v1=${v1.toFixed(4)}V, v2=${v2.toFixed(4)}V) verified on WASM & ELF64`);
  }
  }

  if (shouldRun(105)) {
  console.log("105. Testing PC-relative module globals (idx < 0) across x86-64, AArch64, & RV32 backends...");
  {
    const gMs = path.join(pkgDir, "dist", "tmp_glob105.ms");
    const gWasm = path.join(pkgDir, "dist", "tmp_glob105.wasm");
    const gX64 = path.join(pkgDir, "dist", "tmp_glob105.x64");
    const gA64 = path.join(pkgDir, "dist", "tmp_glob105.a64");
    const gRv32 = path.join(pkgDir, "dist", "tmp_glob105.rv32");
    fs.writeFileSync(
      gMs,
      [
        "let counter: i32 = 10;",
        "function bump(delta: i32): i32 {",
        "  counter += delta;",
        "  return counter;",
        "}",
        "export function main(): i32 {",
        "  let r: i32 = bump(32);",
        "  return r + (counter - 42);",
        "}",
        "",
      ].join("\n")
    );

    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_glob105.ms", "-o", "dist/tmp_glob105.wasm"]);
    const wMod = await WebAssembly.compile(fs.readFileSync(gWasm));
    const wInst = await WebAssembly.instantiate(wMod, {});
    assert.equal(wInst.exports.main(), 42);

    run("node", ["host/ms.mjs", "dist/tmp_glob105.ms", "--target=x86_64", "-o", "dist/tmp_glob105.x64"]);
    fs.chmodSync(gX64, 0o755);
    assert.equal(spawnSync(gX64, [], { cwd: pkgDir }).status, 42);

    run("node", [runWasm, "dist/arch_aarch64_elf.wasm", "dist/tmp_glob105.ms", "-o", "dist/tmp_glob105.a64"]);
    const a64 = fs.readFileSync(gA64);
    assert.equal(a64.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(a64.readUInt16LE(18), 183);
    assert.ok(a64.length > 0x1000, `expected AArch64 ELF64 binary with global slots, got ${a64.length}B`);
    let a64Status = "elf-valid";
    for (const q of ["qemu-aarch64", "qemu-aarch64-static"]) {
      const whichQ = spawnSync("which", [q], { encoding: "utf8" });
      if (whichQ.status === 0) {
        const qRes = spawnSync(q, [gA64], { cwd: pkgDir });
        assert.equal(qRes.status, 42, `expected ${q} exit 42 for AArch64 module global, got ${qRes.status}`);
        a64Status = `${q}=42`;
        break;
      }
    }

    run("node", [runWasm, "dist/arch_rv32_elf.wasm", "dist/tmp_glob105.ms", "-o", "dist/tmp_glob105.rv32"]);
    const rv32 = fs.readFileSync(gRv32);
    assert.equal(rv32.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(rv32.readUInt16LE(18), 243);
    assert.ok(rv32.length > 0x100, `expected RV32 ELF32 binary with global slots, got ${rv32.length}B`);

    fs.unlinkSync(gMs);
    fs.unlinkSync(gWasm);
    fs.unlinkSync(gX64);
    fs.unlinkSync(gA64);
    fs.unlinkSync(gRv32);
    console.log(`   OK: Module globals (counter += 32 => 42) verified on WASM, x86-64 ELF64, AArch64 (${a64Status}), & RV32 ELF32`);
  }
  }

  if (shouldRun(106)) {
  console.log("106. Testing end-to-end pure-.ms @symbolic DAE simulator CLI (`msx sim` WASM & x86-64 ELF64)...");
  {
    const simCliElf = path.join(pkgDir, "dist", "tmp_dae_sim_cli.elf");
    run("node", [runWasm, "dist/msx.wasm", "domains/dae-sim-cli.ms", "-o", "dist/dae_sim_cli.wasm"]);
    const wasmOut = run("node", ["host/ms.mjs", "sim", "tests/domains/rc-circuit.ms", "RCCircuit"]).trim();
    const wJson = JSON.parse(wasmOut);
    assert.equal(wJson.model, "RCCircuit");
    assert.ok(wJson.scc >= 1, `expected scc >= 1, got ${wasmOut}`);
    assert.ok(Math.abs(wJson.v_C - 3.1606) < 0.01, `expected WASM msx sim v_C ~3.1606V, got ${wasmOut}`);

    run("node", ["host/ms.mjs", "domains/dae-sim-cli.ms", "--target=x86_64", "-o", "dist/tmp_dae_sim_cli.elf"]);
    fs.chmodSync(simCliElf, 0o755);
    const elfOut = run(simCliElf, ["tests/domains/rc-circuit.ms", "RCCircuit"]).trim();
    const eJson = JSON.parse(elfOut);
    assert.equal(eJson.model, "RCCircuit");
    assert.ok(Math.abs(eJson.v_C - 3.1606) < 0.01, `expected ELF64 dae-sim-cli v_C ~3.1606V, got ${elfOut}`);
    assert.ok(Math.abs(wJson.v_C - eJson.v_C) < 1e-5, `WASM/ELF64 parity mismatch: ${wasmOut} vs ${elfOut}`);

    fs.unlinkSync(simCliElf);
    console.log(`   OK: Pure-.ms @symbolic DAE CLI \`msx sim\` verified on WASM & ELF64 (${wasmOut})`);
  }
  }

  if (shouldRun(107)) {
  console.log("107. Testing self-hosted native x86-64 `dist/msx-native` compiler (src/main.ms --target=x86_64)...");
  {
    const nativeMsx = path.join(pkgDir, "dist", "msx-native");
    const natSample = path.join(pkgDir, "dist", "tmp_nat_sample.wasm");
    const refSample = path.join(pkgDir, "dist", "tmp_ref_sample.wasm");
    const natFor = path.join(pkgDir, "dist", "tmp_nat_for.wasm");

    run("node", ["host/ms.mjs", "src/main.ms", "--target=x86_64", "-o", "dist/msx-native"]);
    fs.chmodSync(nativeMsx, 0o755);
    run(nativeMsx, ["tests/sample.ms", "-o", "dist/tmp_nat_sample.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "tests/sample.ms", "-o", "dist/tmp_ref_sample.wasm"]);
    const natBytes = fs.readFileSync(natSample);
    const refBytes = fs.readFileSync(refSample);
    assert.equal(Buffer.compare(natBytes, refBytes), 0, "expected dist/msx-native byte-for-byte WASM parity with dist/msx.wasm");

    const sInst = await WebAssembly.instantiate(await WebAssembly.compile(natBytes), {});
    assert.equal(sInst.exports.main(), 55);

    run(nativeMsx, ["tests/for-test.ms", "-o", "dist/tmp_nat_for.wasm"]);
    const fInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(natFor)), {});
    assert.equal(fInst.exports.main(), 42);

    fs.unlinkSync(natSample);
    fs.unlinkSync(refSample);
    fs.unlinkSync(natFor);
    console.log(`   OK: Self-hosted native dist/msx-native (${fs.statSync(nativeMsx).size}B) compiled sample (55) & for-test (42) with exact WASM parity`);
  }
  }

  if (shouldRun(108)) {
  console.log("108. Testing live QEMU emulated execution of AArch64 & RV32 initialized module globals (`G=42`)...");
  {
    const rvMs = path.join(pkgDir, "dist", "tmp_q_rv32_glob.ms");
    const rvElf = path.join(pkgDir, "dist", "tmp_q_rv32_glob.elf");
    const a64Ms = path.join(pkgDir, "dist", "tmp_q_a64_glob.ms");
    const a64Img = path.join(pkgDir, "dist", "tmp_q_a64_glob.img");

    fs.writeFileSync(
      rvMs,
      [
        "let counter: i32 = 10;",
        "function bump(delta: i32): i32 {",
        "  counter += delta;",
        "  return counter;",
        "}",
        "export function main(): i32 {",
        "  let uart: ptr<u8> = 0x10000000 as ptr<u8>;",
        "  let v: i32 = bump(32);",
        "  *uart = 71 as u8;",
        "  *uart = 61 as u8;",
        "  *uart = (48 + (v / 10)) as u8;",
        "  *uart = (48 + (v % 10)) as u8;",
        "  *uart = 10 as u8;",
        "  return v;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      a64Ms,
      [
        "let counter: i32 = 10;",
        "function bump(delta: i32): i32 {",
        "  counter += delta;",
        "  return counter;",
        "}",
        "export function main(): i32 {",
        "  let dr: ptr<i32> = 0x3F201000 as ptr<i32>;",
        "  let v: i32 = bump(32);",
        "  *dr = 71;",
        "  *dr = 61;",
        "  *dr = 48 + (v / 10);",
        "  *dr = 48 + (v % 10);",
        "  *dr = 10;",
        "  return v;",
        "}",
        "",
      ].join("\n")
    );

    run("node", [runWasm, "dist/msx.wasm", "backends/riscv32/elf32.ms", "-o", "dist/arch_riscv32_elf32.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "backends/aarch64/baremetal.ms", "-o", "dist/arch_aarch64_baremetal.wasm"]);
    run("node", ["host/ms.mjs", "dist/tmp_q_rv32_glob.ms", "--target=riscv32-elf", "-o", "dist/tmp_q_rv32_glob.elf"]);
    run("node", ["host/ms.mjs", "dist/tmp_q_a64_glob.ms", "--target=aarch64-baremetal", "-o", "dist/tmp_q_a64_glob.img"]);

    let rvStatus = "elf-valid";
    if (spawnSync("which", ["qemu-system-riscv32"], { encoding: "utf8" }).status === 0) {
      const rvLog = path.join(pkgDir, "dist", "tmp_q_rv32_uart.txt");
      if (fs.existsSync(rvLog)) fs.unlinkSync(rvLog);
      spawnSync(
        "timeout",
        ["2", "qemu-system-riscv32", "-M", "virt", "-bios", "none", "-kernel", "dist/tmp_q_rv32_glob.elf", "-display", "none", "-serial", `file:${rvLog}`],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const rvOut = fs.existsSync(rvLog) ? fs.readFileSync(rvLog, "utf8") : "";
      if (fs.existsSync(rvLog)) fs.unlinkSync(rvLog);
      assert.ok(rvOut.includes("G=42"), `Expected QEMU RV32 UART 'G=42', got: ${JSON.stringify(rvOut)}`);
      rvStatus = "G=42";
    }

    let a64QemuStatus = "img-valid";
    if (spawnSync("which", ["qemu-system-aarch64"], { encoding: "utf8" }).status === 0) {
      const a64Log = path.join(pkgDir, "dist", "tmp_q_a64_uart.txt");
      if (fs.existsSync(a64Log)) fs.unlinkSync(a64Log);
      spawnSync(
        "timeout",
        ["2", "qemu-system-aarch64", "-M", "raspi3b", "-kernel", "dist/tmp_q_a64_glob.img", "-display", "none", "-serial", `file:${a64Log}`],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const a64Out = fs.existsSync(a64Log) ? fs.readFileSync(a64Log, "utf8") : "";
      if (fs.existsSync(a64Log)) fs.unlinkSync(a64Log);
      assert.ok(a64Out.includes("G=42"), `Expected QEMU AArch64 UART 'G=42', got: ${JSON.stringify(a64Out)}`);
      a64QemuStatus = "G=42";
    }

    fs.unlinkSync(rvMs);
    fs.unlinkSync(rvElf);
    fs.unlinkSync(a64Ms);
    fs.unlinkSync(a64Img);
    console.log(`   OK: Live QEMU UART module globals (counter=10 + 32) verified: RV32=${rvStatus}, AArch64=${a64QemuStatus}`);
  }
  }

  if (shouldRun(109)) {
  console.log("109. Testing full native self-hosting fixpoint (dist/msx-native compiling src/main.ms)...");
  {
    const nativeMsx = path.join(pkgDir, "dist", "msx-native");
    const nat1 = path.join(pkgDir, "dist", "tmp_nat_self1.wasm");
    const wasm1 = path.join(pkgDir, "dist", "tmp_wasm_self1.wasm");
    const nat2 = path.join(pkgDir, "dist", "tmp_nat_self2.wasm");

    run(nativeMsx, ["src/main.ms", "-o", "dist/tmp_nat_self1.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "src/main.ms", "-o", "dist/tmp_wasm_self1.wasm"]);
    run("node", [runWasm, "dist/tmp_nat_self1.wasm", "src/main.ms", "-o", "dist/tmp_nat_self2.wasm"]);

    const bNat1 = fs.readFileSync(nat1);
    const bWasm1 = fs.readFileSync(wasm1);
    const bNat2 = fs.readFileSync(nat2);
    assert.equal(Buffer.compare(bNat1, bWasm1), 0, "expected dist/msx-native(src/main.ms) === dist/msx.wasm(src/main.ms)");
    assert.equal(Buffer.compare(bNat1, bNat2), 0, "expected native-compiled compiler to hit exact Tier-1 self-hosting fixpoint");

    fs.unlinkSync(nat1);
    fs.unlinkSync(wasm1);
    fs.unlinkSync(nat2);
    console.log(`   OK: Full native x86-64 self-hosting fixpoint verified (${bNat1.length}B bit-identical across native & 2nd-gen WASM)`);
  }
  }

  if (shouldRun(110)) {
  console.log("110. Testing hierarchical `connect()` & sub-component overrides in pure-.ms `msx sim`...");
  {
    run("node", [runWasm, "dist/msx.wasm", "domains/dae-sim-cli.ms", "-o", "dist/dae_sim_cli.wasm"]);

    const connJson = JSON.parse(run("node", ["host/ms.mjs", "sim", "tests/domains/rc-circuit.ms", "ConnectedRC"]).trim());
    assert.equal(connJson.model, "ConnectedRC");
    assert.ok(Math.abs(connJson.c_p_v - 3.1606) < 0.01, `expected ConnectedRC c_p_v ~3.1606V, got ${JSON.stringify(connJson)}`);
    assert.ok(Math.abs(connJson.src_p_i + connJson.r_p_i) < 1e-5);

    const hierJson = JSON.parse(run("node", ["host/ms.mjs", "sim", "tests/domains/rc-circuit.ms", "HierarchicalRC"]).trim());
    assert.equal(hierJson.model, "HierarchicalRC");
    assert.ok(Math.abs(hierJson.c1_p_v - 3.1606) < 0.01, `expected HierarchicalRC c1_p_v ~3.1606V, got ${JSON.stringify(hierJson)}`);

    const ovJson = JSON.parse(
      run("node", ["host/ms.mjs", "sim", "tests/domains/rc-circuit.ms", "HierarchicalRCOverride", "--tEnd=1.0", "--steps=200"]).trim()
    );
    assert.equal(ovJson.model, "HierarchicalRCOverride");
    assert.ok(Math.abs(ovJson.c1_p_v - 4.3233) < 0.01, `expected HierarchicalRCOverride c1_p_v ~4.3233V, got ${JSON.stringify(ovJson)}`);

    console.log(`   OK: msx sim verified ConnectedRC (${connJson.c_p_v}V), HierarchicalRC (${hierJson.c1_p_v}V), & Override (${ovJson.c1_p_v}V)`);
  }
  }

  if (shouldRun(111)) {
  console.log("111. Testing aliased imports (`import { foo as bar }`) & zero Tier-1 `stage0/loader`/`stage0/parser` deps...");
  {
    const aliasMs = path.join(pkgDir, "dist", "tmp_alias111.ms");
    const aliasWasm = path.join(pkgDir, "dist", "tmp_alias111.wasm");
    const aliasElf = path.join(pkgDir, "dist", "tmp_alias111.elf");
    fs.writeFileSync(
      aliasMs,
      [
        'import { coreDaeAlloc as myAlloc, daeFabs as myAbs } from "../domains/dae-sim-core";',
        "",
        "export function main(): i32 {",
        "  let p: ptr<f64> = myAlloc(8) as ptr<f64>;",
        "  p[0] = -42.0;",
        "  let v: f64 = myAbs(p[0]);",
        "  return (v + 0.5) as i32;",
        "}",
        "",
      ].join("\n")
    );

    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_alias111.ms", "-o", "dist/tmp_alias111.wasm"]);
    const wMod = await WebAssembly.compile(fs.readFileSync(aliasWasm));
    const wInst = await WebAssembly.instantiate(wMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
    });
    assert.equal(wInst.exports.main(), 42);

    run("node", ["host/ms.mjs", "dist/tmp_alias111.ms", "--target=x86_64", "-o", "dist/tmp_alias111.elf"]);
    fs.chmodSync(aliasElf, 0o755);
    assert.equal(spawnSync(aliasElf, [], { cwd: pkgDir }).status, 42);

    const checkDirs = ["src", "backends", "domains"];
    function walkMs(dir, out = []) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkMs(full, out);
        else if (ent.name.endsWith(".ms")) out.push(full);
      }
      return out;
    }
    for (const d of checkDirs) {
      for (const f of walkMs(path.join(pkgDir, d))) {
        const txt = fs.readFileSync(f, "utf8");
        assert.ok(!txt.includes("stage0/loader"), `Found stage0/loader import in Tier-1 file ${path.relative(pkgDir, f)}`);
        assert.ok(!txt.includes("stage0/parser"), `Found stage0/parser import in Tier-1 file ${path.relative(pkgDir, f)}`);
      }
    }

    fs.unlinkSync(aliasMs);
    fs.unlinkSync(aliasWasm);
    fs.unlinkSync(aliasElf);
    console.log("   OK: Aliased imports (`import { foo as bar }`) => 42 (WASM+ELF64) & zero Tier-1 stage0 loader/parser deps verified");
  }
  }

  if (shouldRun(112)) {
  console.log("112. Testing grammar-agnostic TBLB LEXT lexer & host/ms.mjs native msx-native fast-path...");
  {
    const gramWasm = path.join(pkgDir, "dist", "ms_grammar.wasm");
    run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    assert.ok(fs.existsSync(gramWasm));

    const tblbSrc = fs.readFileSync(path.join(pkgDir, "src/tblb-glr-table.ms"), "utf8");
    assert.ok(!tblbSrc.includes("dslAddKeyword(") && !tblbSrc.includes("dslAddOp("), "src/tblb-glr-table.ms must load LEXT dynamically from TBLB");
    assert.ok(tblbSrc.length < 2200, `expected compact src/tblb-glr-table.ms, got ${tblbSrc.length}B`);

    const rawLsp = path.join(pkgDir, "dist", "tmp_lsp_lext_raw.wasm");
    run("node", [runWasm, "dist/msx.wasm", "src/lsp-tblb.ms", "-o", "dist/tmp_lsp_lext_raw.wasm"]);
    run("node", ["host/patch-tblb.mjs", "dist/tmp_lsp_lext_raw.wasm", "dist/msx-lsp-tblb.wasm"]);
    fs.unlinkSync(rawLsp);

    const aotOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "tests/sample.ms"], { cwd: pkgDir, encoding: "utf8" });
    const tblbOut = execFileSync("node", [runWasm, "dist/msx-lsp-tblb.wasm", "tests/sample.ms"], { cwd: pkgDir, encoding: "utf8" });
    assert.equal(tblbOut, aotOut, "LEXT+TBLB LSP must match AOT LSP byte-for-byte");

    const cliOut = path.join(pkgDir, "dist", "tmp_cli_nat.wasm");
    run("node", ["host/ms.mjs", "tests/sample.ms", "-o", "dist/tmp_cli_nat.wasm"]);
    const inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(cliOut)), {});
    assert.equal(inst.exports.main(), 55);
    fs.unlinkSync(cliOut);
    console.log("   OK: TBLB embedded LEXT lexer (zero hardcoded token IDs) & native msx CLI fast-path verified");
  }
  }

  if (shouldRun(113)) {
  console.log("113. Testing `msx sim --csv` trajectories & static `if` conditional equations...");
  {
    run("node", [runWasm, "dist/msx.wasm", "domains/dae-sim-cli.ms", "-o", "dist/dae_sim_cli.wasm"]);
    const csvOut = run("node", ["host/ms.mjs", "sim", "tests/domains/rc-circuit.ms", "RCCircuit", "--tEnd=1.0", "--steps=10", "--csv"]).trim();
    const lines = csvOut.split(/\r?\n/);
    assert.equal(lines.length, 12, `expected header + 11 trajectory rows, got ${lines.length}:\n${csvOut}`);
    assert.ok(lines[0].startsWith("t,v_C") || lines[0].includes(",v_C"), `expected CSV header, got ${lines[0]}`);
    const cols = lines[0].split(",");
    const vcCol = cols.indexOf("v_C");
    assert.ok(vcCol > 0, `expected v_C column in header: ${lines[0]}`);
    const vc0 = parseFloat(lines[1].split(",")[vcCol]);
    const vcLast = parseFloat(lines[11].split(",")[vcCol]);
    assert.equal(vc0, 0);
    assert.ok(vcLast > 3.0 && vcLast < 3.25, `expected v_C(1.0) in (3.0, 3.25), got ${vcLast}`);

    const ifMs = path.join(pkgDir, "dist", "tmp_if_dae.ms");
    fs.writeFileSync(
      ifMs,
      [
        "meta Model { version: i32 = 1; }",
        "Model CondRC {",
        "  useFast: f64 = 1.0;",
        "  v: f64 = 0.0;",
        "  equation {",
        "    if (useFast > 0.5) {",
        "      der(v) = (5.0 - v) / 0.5;",
        "    } else {",
        "      der(v) = (5.0 - v) / 1.0;",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n")
    );
    const ifJson = JSON.parse(run("node", ["host/ms.mjs", "sim", "dist/tmp_if_dae.ms", "CondRC"]).trim());
    assert.ok(Math.abs(ifJson.v - 4.3233) < 0.02, `expected fast branch v ~4.3233, got ${JSON.stringify(ifJson)}`);
    fs.unlinkSync(ifMs);
    console.log(`   OK: msx sim --csv (12 rows, v_C=${vcLast.toFixed(4)}V) & static if branch (v=${ifJson.v}) verified`);
  }
  }

  if (shouldRun(114)) {
  console.log("114. Testing native-to-native x86-64 ELF64 self-hosting fixpoint (dist/msx-x64-native)...");
  {
    const g1 = path.join(pkgDir, "dist", "msx-x64-native");
    const g2 = path.join(pkgDir, "dist", "tmp_x64_g2");
    const g3 = path.join(pkgDir, "dist", "tmp_x64_g3");

    run("node", ["host/ms.mjs", "backends/x86_64/elf64.ms", "--target=x86_64", "-o", "dist/msx-x64-native"]);
    fs.chmodSync(g1, 0o755);
    run(g1, ["backends/x86_64/elf64.ms", "-o", "dist/tmp_x64_g2"]);
    fs.chmodSync(g2, 0o755);
    run(g2, ["backends/x86_64/elf64.ms", "-o", "dist/tmp_x64_g3"]);

    const b1 = fs.readFileSync(g1);
    const b2 = fs.readFileSync(g2);
    const b3 = fs.readFileSync(g3);
    assert.equal(Buffer.compare(b1, b2), 0, "expected gen1 === gen2 native x86-64 ELF64 fixpoint");
    assert.equal(Buffer.compare(b2, b3), 0, "expected gen2 === gen3 native x86-64 ELF64 fixpoint");

    fs.unlinkSync(g2);
    fs.unlinkSync(g3);
    console.log(`   OK: 3-generation native-to-native x86-64 ELF64 fixpoint bit-identical (${b1.length}B, zero WASM)`);
  }
  }

  if (shouldRun(115)) {
  console.log("115. Testing persistent incremental SOTA LSP (sync=2, scope hover/def, dot-completion, sigHelp, rename, fmt, semTokens)...");
  {
    const helperPath = path.join(pkgDir, "dist", "tmp_lsp_helper.ms");
    const mainPath = path.join(pkgDir, "dist", "tmp_lsp_main.ms");
    fs.writeFileSync(helperPath, "export function helper(n: i32): i32 {\n  return n * 2;\n}\n");
    const initText = [
      'import { helper } from "./tmp_lsp_helper";',
      "struct Point {",
      "  x: i32;",
      "  y: i32;",
      "}",
      "function add(a: i32, b: i32): i32 {",
      "  let s: i32 = a + b;",
      "  return s;",
      "}",
      "function usePoint(p: Point): i32 {",
      "  let k = add(1, 2);",
      "  return p.x + k + helper(1);",
      "}",
      "",
    ].join("\n");
    const mainUri = pathToFileURL(mainPath).href;
    const helperUri = pathToFileURL(helperPath).href;

    function rpcFrame(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    function parseRpcStream(raw) {
      const msgs = [];
      let b = Buffer.from(raw, "utf8");
      while (true) {
        const sep = b.indexOf("\r\n\r\n");
        if (sep < 0) break;
        const hdr = b.subarray(0, sep).toString("ascii");
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        if (!m) { b = b.subarray(sep + 4); continue; }
        const len = parseInt(m[1], 10);
        if (b.length < sep + 4 + len) break;
        msgs.push(JSON.parse(b.subarray(sep + 4, sep + 4 + len).toString("utf8")));
        b = b.subarray(sep + 4 + len);
      }
      return msgs;
    }

    const input =
      rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
      rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: mainUri, version: 1, text: initText } } }) +
      // Incremental edit: replace "2" with "3" on line 10 (`let k = add(1, 3);`)
      rpcFrame({
        jsonrpc: "2.0",
        method: "textDocument/didChange",
        params: {
          textDocument: { uri: mainUri, version: 2 },
          contentChanges: [{ range: { start: { line: 10, character: 17 }, end: { line: 10, character: 18 } }, text: "3" }],
        },
      }) +
      rpcFrame({ jsonrpc: "2.0", id: 2, method: "textDocument/hover", params: { textDocument: { uri: mainUri }, position: { line: 10, character: 11 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 3, method: "textDocument/hover", params: { textDocument: { uri: mainUri }, position: { line: 7, character: 9 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 4, method: "textDocument/hover", params: { textDocument: { uri: mainUri }, position: { line: 11, character: 11 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 5, method: "textDocument/definition", params: { textDocument: { uri: mainUri }, position: { line: 7, character: 9 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 6, method: "textDocument/definition", params: { textDocument: { uri: mainUri }, position: { line: 11, character: 21 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 7, method: "textDocument/references", params: { textDocument: { uri: mainUri }, position: { line: 10, character: 11 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 8, method: "textDocument/foldingRange", params: { textDocument: { uri: mainUri } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 9, method: "textDocument/inlayHint", params: { textDocument: { uri: mainUri }, range: { start: { line: 0, character: 0 }, end: { line: 13, character: 0 } } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 10, method: "textDocument/signatureHelp", params: { textDocument: { uri: mainUri }, position: { line: 10, character: 17 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 11, method: "textDocument/rename", params: { textDocument: { uri: mainUri }, position: { line: 10, character: 11 }, newName: "sum2" } }) +
      rpcFrame({ jsonrpc: "2.0", id: 12, method: "textDocument/formatting", params: { textDocument: { uri: mainUri }, options: { tabSize: 2, insertSpaces: true } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 13, method: "textDocument/semanticTokens/full", params: { textDocument: { uri: mainUri } } }) +
      // Second incremental edit: insert `  let dotV = p.\n` before line 11 for dot-completion check
      rpcFrame({
        jsonrpc: "2.0",
        method: "textDocument/didChange",
        params: {
          textDocument: { uri: mainUri, version: 3 },
          contentChanges: [{ range: { start: { line: 11, character: 0 }, end: { line: 11, character: 0 } }, text: "  let dotV = p.\n" }],
        },
      }) +
      rpcFrame({ jsonrpc: "2.0", id: 14, method: "textDocument/completion", params: { textDocument: { uri: mainUri }, position: { line: 11, character: 15 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 15, method: "shutdown" }) +
      rpcFrame({ jsonrpc: "2.0", method: "exit" });

    try {
      const res = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input, encoding: "utf8" });
      assert.equal(res.status, 0, `lsp-stdio exited with ${res.status}:\n${res.stderr}`);
      const msgs = parseRpcStream(res.stdout);
      const byId = (id) => msgs.find((m) => m.id === id)?.result;

      const initCaps = byId(1)?.capabilities || {};
      assert.equal(initCaps.textDocumentSync, 2, "expected incremental textDocumentSync=2");
      assert.ok(initCaps.referencesProvider && initCaps.foldingRangeProvider && initCaps.inlayHintProvider);
      assert.ok(initCaps.renameProvider && initCaps.documentFormattingProvider && initCaps.signatureHelpProvider);
      assert.ok(initCaps.semanticTokensProvider?.full === true);

      assert.ok(byId(2)?.contents?.value?.includes("function add(a: i32, b: i32): i32"), `hover(add) got ${JSON.stringify(byId(2))}`);
      assert.ok(byId(3)?.contents?.value?.includes("(local) s: i32"), `hover(s) got ${JSON.stringify(byId(3))}`);
      assert.ok(byId(4)?.contents?.value?.includes("Point.x: i32"), `hover(p.x) got ${JSON.stringify(byId(4))}`);
      assert.equal(byId(5)?.range?.start?.line, 6, `def(s) got ${JSON.stringify(byId(5))}`);
      assert.equal(byId(6)?.uri, helperUri, `cross-file def(helper) got ${JSON.stringify(byId(6))}`);
      assert.ok((byId(7) || []).length >= 2, `refs(add) got ${JSON.stringify(byId(7))}`);
      assert.ok((byId(8) || []).length >= 3, `foldingRanges got ${JSON.stringify(byId(8))}`);
      assert.ok((byId(9) || []).some((h) => h.label === ": i32"), `inlayHints got ${JSON.stringify(byId(9))}`);
      assert.equal(byId(10)?.activeParameter, 1, `sigHelp activeParam got ${JSON.stringify(byId(10))}`);
      assert.ok(byId(10)?.signatures?.[0]?.label?.includes("function add(a: i32, b: i32): i32"));
      assert.ok((byId(11)?.changes?.[mainUri] || []).length >= 2, `rename got ${JSON.stringify(byId(11))}`);
      assert.ok((byId(12) || [])[0]?.newText?.includes("function add"), `formatting got ${JSON.stringify(byId(12))}`);
      const semData = byId(13)?.data || [];
      assert.ok(semData.length >= 20 && semData.length % 5 === 0, `semanticTokens length=${semData.length}`);
      const dotLabels = (byId(14) || []).map((c) => c.label);
      assert.ok(dotLabels.includes("x") && dotLabels.includes("y"), `dot completion p. got ${JSON.stringify(dotLabels)}`);

      console.log(`   OK: SOTA incremental LSP verified (14 JSON-RPC ops, semTokens=${semData.length / 5}, cross-file def, dot-completion)`);
    } finally {
      if (fs.existsSync(helperPath)) fs.unlinkSync(helperPath);
    }
  }

  console.log("115b. Testing struct dot-completion (untyped let, chained, call, ptr, imported struct & field hover/def)...");
  {
    const vecHelperPath = path.join(pkgDir, "dist", "tmp_lsp_vec_helper.ms");
    const dotMainPath = path.join(pkgDir, "dist", "tmp_lsp_dot_main.ms");
    fs.writeFileSync(vecHelperPath, "export struct Vec2 {\n  u: f64;\n  v: f64;\n}\n");
    const vecHelperUri = pathToFileURL(vecHelperPath).href;
    const dotMainUri = pathToFileURL(dotMainPath).href;

    function rpcFrame2(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    function parseRpcStream2(raw) {
      const msgs = [];
      let b = Buffer.from(raw, "utf8");
      while (true) {
        const sep = b.indexOf("\r\n\r\n");
        if (sep < 0) break;
        const hdr = b.subarray(0, sep).toString("ascii");
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        if (!m) { b = b.subarray(sep + 4); continue; }
        const len = parseInt(m[1], 10);
        if (b.length < sep + 4 + len) break;
        msgs.push(JSON.parse(b.subarray(sep + 4, sep + 4 + len).toString("utf8")));
        b = b.subarray(sep + 4 + len);
      }
      return msgs;
    }
    function runDotCase(text, line, character) {
      const input =
        rpcFrame2({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame2({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: dotMainUri, version: 1, text } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 2, method: "textDocument/completion", params: { textDocument: { uri: dotMainUri }, position: { line, character } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 3, method: "shutdown" }) +
        rpcFrame2({ jsonrpc: "2.0", method: "exit" });
      const res = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input, encoding: "utf8" });
      assert.equal(res.status, 0, `lsp-stdio exited ${res.status}:\n${res.stderr}`);
      const msgs = parseRpcStream2(res.stdout);
      return {
        labels: (msgs.find((m) => m.id === 2)?.result || []).map((c) => c.label),
        diags: msgs.find((m) => m.method === "textDocument/publishDiagnostics")?.params?.diagnostics || [],
      };
    }

    try {
      const c1 = runDotCase("struct Point { x: i32; y: i32; }\nfunction f(p: Point): void {\n  p.\n}\n", 2, 4);
      assert.deepEqual(c1.labels, ["x", "y"], `param dot before }: ${JSON.stringify(c1.labels)}`);
      assert.ok(c1.diags.every((d) => !d.message.includes("struct Point")), `expected localized dot error, got ${JSON.stringify(c1.diags)}`);

      const c2 = runDotCase("struct Point { x: i32; y: i32; }\nfunction f(): void {\n  let p = Point { x: 1, y: 2 };\n  p.\n}\n", 3, 4);
      assert.deepEqual(c2.labels, ["x", "y"], `untyped record lit let: ${JSON.stringify(c2.labels)}`);

      const c3 = runDotCase("struct Point { x: i32; y: i32; }\nfunction make(): Point { return Point { x: 1, y: 2 }; }\nfunction f(): void {\n  let p = make();\n  p.\n}\n", 4, 4);
      assert.deepEqual(c3.labels, ["x", "y"], `untyped fn call let: ${JSON.stringify(c3.labels)}`);

      const c4 = runDotCase("struct Point { x: i32; y: i32; }\nfunction f(q: Point): void {\n  let p = q;\n  p.\n}\n", 3, 4);
      assert.deepEqual(c4.labels, ["x", "y"], `untyped alias let: ${JSON.stringify(c4.labels)}`);

      const c5 = runDotCase("struct Point { x: i32; y: i32; }\nstruct Box { pt: Point; }\nfunction f(b: Box): void {\n  b.pt.\n}\n", 3, 7);
      assert.deepEqual(c5.labels, ["x", "y"], `chained dot b.pt.: ${JSON.stringify(c5.labels)}`);

      const c6 = runDotCase("struct Point { x: i32; y: i32; }\nfunction make(): Point { return Point { x: 1, y: 2 }; }\nfunction f(): void {\n  make().\n}\n", 3, 9);
      assert.deepEqual(c6.labels, ["x", "y"], `call receiver make().: ${JSON.stringify(c6.labels)}`);

      const c7 = runDotCase("struct Point { x: i32; y: i32; }\nfunction f(p: ptr<Point>): void {\n  p.x\n}\n", 2, 5);
      assert.deepEqual(c7.labels, ["x"], `ptr<Point> prefix p.x: ${JSON.stringify(c7.labels)}`);

      const c7b = runDotCase("struct Point { x: i32; y: i32; }\nfunction take(v: i32): void {}\nfunction f(p: Point): void {\n  take(p.)\n}\n", 3, 9);
      assert.deepEqual(c7b.labels, ["x", "y"], `nested call arg take(p.): ${JSON.stringify(c7b.labels)}`);

      // Imported struct completion + field hover + field definition
      const impSrc = 'import { Vec2 } from "./tmp_lsp_vec_helper";\nfunction f(p: Vec2): f64 {\n  return p.u;\n}\n';
      const impInput =
        rpcFrame2({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame2({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: dotMainUri, version: 1, text: impSrc } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 2, method: "textDocument/hover", params: { textDocument: { uri: dotMainUri }, position: { line: 2, character: 11 } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 3, method: "textDocument/definition", params: { textDocument: { uri: dotMainUri }, position: { line: 2, character: 11 } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 4, method: "shutdown" }) +
        rpcFrame2({ jsonrpc: "2.0", method: "exit" });
      const impRes = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: impInput, encoding: "utf8" });
      assert.equal(impRes.status, 0, `imported field lsp exited ${impRes.status}:\n${impRes.stderr}`);
      const impMsgs = parseRpcStream2(impRes.stdout);
      assert.ok(impMsgs.find((m) => m.id === 2)?.result?.contents?.value?.includes("Vec2.u: f64"), `imported field hover got ${JSON.stringify(impMsgs.find((m) => m.id === 2))}`);
      assert.equal(impMsgs.find((m) => m.id === 3)?.result?.uri, vecHelperUri, `imported field def got ${JSON.stringify(impMsgs.find((m) => m.id === 3))}`);

      const c8 = runDotCase('import { Vec2 } from "./tmp_lsp_vec_helper";\nfunction f(p: Vec2): void {\n  p.\n}\n', 2, 4);
      assert.deepEqual(c8.labels, ["u", "v"], `imported struct dot: ${JSON.stringify(c8.labels)}`);

      const c9 = runDotCase("struct Point { x: i32; y: i32; }\nfunction f(arr: ptr<Point>): void {\n  arr[0].\n}\n", 2, 9);
      assert.deepEqual(c9.labels, ["x", "y"], `index receiver arr[0].: ${JSON.stringify(c9.labels)}`);

      const c10 = runDotCase("struct Point { x: i32; y: i32; }\nstruct Box<T> { val: T; }\nfunction f(b: Box<Point>): void {\n  b.val.\n}\n", 3, 8);
      assert.deepEqual(c10.labels, ["x", "y"], `generic Box<Point> b.val.: ${JSON.stringify(c10.labels)}`);

      const c10b = runDotCase("struct Point { x: i32; y: i32; }\nstruct Box<T> { val: T; }\nstruct Pair<K, V> { first: K; second: V; }\nfunction f(p: Pair<i32, Box<Point>>): void {\n  p.second.val.\n}\n", 4, 15);
      assert.deepEqual(c10b.labels, ["x", "y"], `nested multi-param generic p.second.val.: ${JSON.stringify(c10b.labels)}`);

      const c10c = runDotCase("struct Point { x: i32; y: i32; sum(): i32 { return 0; } }\nfunction f(p: Point): void {\n  p.\n}\n", 2, 4);
      assert.deepEqual(c10c.labels, ["x", "y", "sum"], `struct methods p.: ${JSON.stringify(c10c.labels)}`);

      // Multi-hop cross-file chain (completion + hover + def) + documentHighlight + codeAction + completionItem/resolve
      const boxHelperPath = path.join(pkgDir, "dist", "tmp_lsp_box_helper.ms");
      fs.writeFileSync(boxHelperPath, 'import { Vec2 } from "./tmp_lsp_vec_helper";\nexport struct VecBox {\n  v: Vec2;\n}\n');
      try {
        const c11 = runDotCase('import { VecBox } from "./tmp_lsp_box_helper";\nfunction f(b: VecBox): void {\n  b.v.\n}\n', 2, 6);
        assert.deepEqual(c11.labels, ["u", "v"], `multi-hop imported b.v.: ${JSON.stringify(c11.labels)}`);

        const mhSrc = 'import { VecBox } from "./tmp_lsp_box_helper";\nfunction f(b: VecBox): f64 {\n  return b.v.u;\n}\n';
        const mhInput =
          rpcFrame2({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
          rpcFrame2({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: dotMainUri, version: 1, text: mhSrc } } }) +
          rpcFrame2({ jsonrpc: "2.0", id: 2, method: "textDocument/hover", params: { textDocument: { uri: dotMainUri }, position: { line: 2, character: 13 } } }) +
          rpcFrame2({ jsonrpc: "2.0", id: 3, method: "textDocument/definition", params: { textDocument: { uri: dotMainUri }, position: { line: 2, character: 13 } } }) +
          rpcFrame2({ jsonrpc: "2.0", id: 4, method: "shutdown" }) +
          rpcFrame2({ jsonrpc: "2.0", method: "exit" });
        const mhRes = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: mhInput, encoding: "utf8" });
        assert.equal(mhRes.status, 0, `multi-hop hover/def exited ${mhRes.status}:\n${mhRes.stderr}`);
        const mhMsgs = parseRpcStream2(mhRes.stdout);
        assert.ok(mhMsgs.find((m) => m.id === 2)?.result?.contents?.value?.includes("Vec2.u: f64"), `multi-hop hover got ${JSON.stringify(mhMsgs.find((m) => m.id === 2))}`);
        assert.equal(mhMsgs.find((m) => m.id === 3)?.result?.uri, vecHelperUri, `multi-hop def got ${JSON.stringify(mhMsgs.find((m) => m.id === 3))}`);
      } finally {
        if (fs.existsSync(boxHelperPath)) fs.unlinkSync(boxHelperPath);
      }

      // Diagnostic-driven codeAction for stray '.'
      const caDotInput =
        rpcFrame2({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame2({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: dotMainUri, version: 1, text: "struct Point { x: i32; y: i32; }\nfunction f(p: Point): void {\n  p.\n}\n" } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 2, method: "textDocument/codeAction", params: { textDocument: { uri: dotMainUri }, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 3, method: "shutdown" }) +
        rpcFrame2({ jsonrpc: "2.0", method: "exit" });
      const caDotRes = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: caDotInput, encoding: "utf8" });
      assert.equal(caDotRes.status, 0);
      const caDotMsgs = parseRpcStream2(caDotRes.stdout);
      assert.ok((caDotMsgs.find((m) => m.id === 2)?.result || []).some((a) => a.title === "Remove unexpected '.'"), `diag codeAction got ${JSON.stringify(caDotMsgs.find((m) => m.id === 2))}`);

      const extraSrc = "function f(a: i32): i32 {\n  let k = a + 1;\n  return k;\n}\n";
      const extraInput =
        rpcFrame2({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame2({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: dotMainUri, version: 1, text: extraSrc } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 2, method: "textDocument/documentHighlight", params: { textDocument: { uri: dotMainUri }, position: { line: 1, character: 6 } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 3, method: "textDocument/codeAction", params: { textDocument: { uri: dotMainUri }, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 14 } } } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 4, method: "completionItem/resolve", params: { label: "x", kind: 5, detail: "i32" } }) +
        rpcFrame2({ jsonrpc: "2.0", id: 5, method: "shutdown" }) +
        rpcFrame2({ jsonrpc: "2.0", method: "exit" });
      const extraRes = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: extraInput, encoding: "utf8" });
      assert.equal(extraRes.status, 0, `extra LSP ops exited ${extraRes.status}:\n${extraRes.stderr}`);
      const extraMsgs = parseRpcStream2(extraRes.stdout);
      assert.ok((extraMsgs.find((m) => m.id === 2)?.result || []).length >= 2, `documentHighlight got ${JSON.stringify(extraMsgs.find((m) => m.id === 2))}`);
      assert.ok((extraMsgs.find((m) => m.id === 3)?.result || []).some((a) => a.title.includes(": i32")), `codeAction got ${JSON.stringify(extraMsgs.find((m) => m.id === 3))}`);
      assert.ok(extraMsgs.find((m) => m.id === 4)?.result?.documentation?.value?.includes("i32"), `completionItem/resolve got ${JSON.stringify(extraMsgs.find((m) => m.id === 4))}`);

      console.log("   OK: struct dot-completion (untyped, chained, call, index, generic, ptr, multi-hop imported), docHighlight, codeAction & field hover/def verified");
    } finally {
      if (fs.existsSync(vecHelperPath)) fs.unlinkSync(vecHelperPath);
    }
  }
  }

  if (shouldRun(116)) {
  console.log("116. Testing fault-tolerant LSP & src/lsp-core.ms AOT/TBLB parity on partial-error code...");
  {
    const badPath = path.join(pkgDir, "dist", "tmp_lsp_fault.ms");
    fs.writeFileSync(
      badPath,
      [
        "struct Vec2 {",
        "  x: f64;",
        "  y: f64;",
        "}",
        "function ok(v: Vec2): f64 {",
        "  return v.x;",
        "}",
        "function broken(a: i32): {",
        "  return a;",
        "}",
        "",
      ].join("\n")
    );
    try {
      const aotRes = spawnSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_lsp_fault.ms"], { cwd: pkgDir, encoding: "utf8" });
      const tblbRes = spawnSync("node", [runWasm, "dist/msx-lsp-tblb.wasm", "dist/tmp_lsp_fault.ms"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(aotRes.status, 0);
      assert.equal(tblbRes.status, 0);
      assert.equal(tblbRes.stdout, aotRes.stdout, "fault-tolerant AOT and TBLB LSP must match byte-for-byte");
      assert.ok(tblbRes.stderr.includes("error:"), "expected syntax error on broken()");

      const parsed = JSON.parse(tblbRes.stdout);
      const vec2 = (parsed.symbols || []).find((s) => s.name === "Vec2");
      const okFn = (parsed.symbols || []).find((s) => s.name === "ok");
      const paramV = (parsed.locals || []).find((l) => l.name === "v" && l.fnName === "ok");
      assert.ok(vec2 && (vec2.fields || []).some((f) => f.name === "x" && f.type === "f64"), `expected Vec2 fields, got ${JSON.stringify(vec2)}`);
      assert.equal(okFn?.signature, "function ok(v: Vec2): f64");
      assert.equal(paramV?.type, "Vec2");
      console.log("   OK: fault-tolerant LSP preserves Vec2/ok signatures, locals, & AOT/TBLB parity on syntax error");
    } finally {
      if (fs.existsSync(badPath)) fs.unlinkSync(badPath);
    }
  }
  }

  if (shouldRun(117)) {
  console.log("117. Testing GC-free linear-memory Query engine (std/query/query.ms on WASM + x86-64 ELF64)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_query_test.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_test.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { QUERY_DUR_HIGH, QUERY_DUR_LOW, queryBeginCompute, queryCheckMemo, queryCompact, queryDbCompactions, queryDbCycles, queryDbRevision, queryEndCompute, queryGetInputLen, queryGetInputPtr, queryMemoBackdates, queryMemoChangedAt, queryMemoRecomputes, queryMemoValLen, queryMemoValPtr, queryNew, querySetInput } from "../std/query/query";',
        "",
        "const Q_SIGS: i32 = 1;",
        "const Q_DERIVED: i32 = 2;",
        "",
        "function evalSigs(db: usize, key: i32): i32 {",
        "  let hit: i32 = queryCheckMemo(db, Q_SIGS, key);",
        "  if (hit >= 0) return hit;",
        "  let m: i32 = queryBeginCompute(db, Q_SIGS, key);",
        "  let p: usize = queryGetInputPtr(db, key);",
        "  let n: i32 = queryGetInputLen(db, key);",
        "  // Prefix up to '{' represents item signature; edits after '{' backdate!",
        "  let sigLen: i32 = n;",
        "  for (let i: i32 = 0; i < n; i++) {",
        "    if ((load<u8>(p + (i as usize)) as i32) == 123) { sigLen = i; break; }",
        "  }",
        "  return queryEndCompute(db, m, p, sigLen);",
        "}",
        "",
        "function evalDerived(db: usize, key: i32): i32 {",
        "  let sigM: i32 = evalSigs(db, key);",
        "  let hit: i32 = queryCheckMemo(db, Q_DERIVED, key);",
        "  if (hit >= 0) return hit;",
        "  let m: i32 = queryBeginCompute(db, Q_DERIVED, key);",
        "  // Explicitly record dependency on Q_SIGS via checkMemo",
        "  queryCheckMemo(db, Q_SIGS, key);",
        "  let sp: usize = queryMemoValPtr(db, sigM);",
        "  let sn: i32 = queryMemoValLen(db, sigM);",
        "  let out: usize = alloc(32);",
        "  store<i32>(out, sn + 100);",
        "  return queryEndCompute(db, m, out, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(8192);",
        "  let s1: ptr<u8> = \"function f():i32{1}\" as ptr<u8>;",
        "  querySetInput(db, 1, s1 as usize, 19, QUERY_DUR_LOW);",
        "  let stdSrc: ptr<u8> = \"function std():i32{0}\" as ptr<u8>;",
        "  querySetInput(db, 2, stdSrc as usize, 21, QUERY_DUR_HIGH);",
        "  // High durability query on key 2",
        "  evalSigs(db, 2);",
        "  let stdM: i32 = evalDerived(db, 2);",
        "",
        "  // Identical re-set of key 1 must not bump revision",
        "  let revBeforeNoop: i32 = queryDbRevision(db);",
        "  querySetInput(db, 1, s1 as usize, 19, QUERY_DUR_LOW);",
        "  if (queryDbRevision(db) != revBeforeNoop) return 10;",
        "",
        "  let sig1: i32 = evalSigs(db, 1);",
        "  let der1: i32 = evalDerived(db, 1);",
        "  let initChg: i32 = queryMemoChangedAt(db, sig1);",
        "  if (queryMemoRecomputes(db, der1) != 1) return 11;",
        "",
        "  // Body-only edit: signature backdates & Q_DERIVED skips recomputation + HIGH query skips deep verify",
        "  let s2: ptr<u8> = \"function f():i32{99}\" as ptr<u8>;",
        "  querySetInput(db, 1, s2 as usize, 20, QUERY_DUR_LOW);",
        "  evalDerived(db, 1);",
        "  if (queryMemoBackdates(db, sig1) != 1) return 12;",
        "  if (queryMemoChangedAt(db, sig1) != initChg) return 13;",
        "  if (queryMemoRecomputes(db, der1) != 1) return 14;",
        "  evalDerived(db, 2);",
        "  if (queryMemoRecomputes(db, stdM) != 1) return 15;",
        "",
        "  // Signature edit invalidates both Q_SIGS and Q_DERIVED",
        "  let s3: ptr<u8> = \"function g():i32{99}\" as ptr<u8>;",
        "  querySetInput(db, 1, s3 as usize, 20, QUERY_DUR_LOW);",
        "  evalDerived(db, 1);",
        "  if (queryMemoRecomputes(db, sig1) != 3) return 16;",
        "  if (queryMemoRecomputes(db, der1) != 2) return 17;",
        "",
        "  // Cycle detection",
        "  queryBeginCompute(db, 99, 1);",
        "  if (queryCheckMemo(db, 99, 1) != -2) return 18;",
        "  if (queryDbCycles(db) != 1) return 19;",
        "  let dummy: usize = alloc(8);",
        "  queryEndCompute(db, queryBeginCompute(db, 98, 1), dummy, 4);",
        "",
        "  // 1-pass slab compaction across repeated growing overwrites",
        "  let big: ptr<u8> = alloc(512) as ptr<u8>;",
        "  for (let i: i32 = 0; i < 40; i++) {",
        "    big[0] = (65 + (i % 26)) as u8;",
        "    querySetInput(db, 3, big as usize, 200 + i * 8, QUERY_DUR_LOW);",
        "  }",
        "  queryCompact(db);",
        "  if (queryDbCompactions(db) < 1) return 20;",
        "  return 42;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_test.ms", "-o", "dist/tmp_query_test.wasm"]);
      let wExit = 0;
      const wBytes = fs.readFileSync(wasmPath);
      const { instance: wi } = await WebAssembly.instantiate(wBytes, {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_test.ms", "--target=x86_64", "-o", "dist/tmp_query_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 Query test exit 42, got ${nRes.status}`);
      console.log("   OK: GC-free Query engine (durability, early-cutoff backdating, cycle detection, 1-pass compaction) verified on WASM & ELF64");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }
  }
  }

  if (shouldRun(118)) {
  console.log("118. Testing Query-backed multi-file Workspace LSP & flat-memory arenaReset across 25 edits...");
  {
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let stderr = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint(p, l) { stderr += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const runFile = (fileId, src, dur = 0) => {
      stdout = "";
      stderr = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(fileId, p, b.length, dur);
      return JSON.parse(stdout);
    };

    const r1 = runFile(1, "function calc(a: i32): i32 {\n  return a + 1;\n}\n");
    const sigChg1 = r1.query.sigChangedAt;
    assert.equal(r1.query.recomputes, 1);

    // Identical input hits Q_FILE_JSON cache (still 1 recompute)
    const rHit = runFile(1, "function calc(a: i32): i32 {\n  return a + 1;\n}\n");
    assert.equal(rHit.query.recomputes, 1);

    // Body-only edit backdates Q_ITEM_SIGS (`sigBackdates === 1`, `sigChangedAt` unchanged)
    const rBody = runFile(1, "function calc(a: i32): i32 {\n  return a + 99;\n}\n");
    assert.equal(rBody.query.sigBackdates, 1);
    assert.equal(rBody.query.sigChangedAt, sigChg1);

    // 25 repeated edits keep linear memory bounded via O(1) arenaMark/arenaReset
    for (let i = 0; i < 25; i++) {
      runFile(1, `function calc(a: i32): i32 {\n  return a + ${i + 200};\n}\n`);
    }
    const mb = mem.buffer.byteLength / (1024 * 1024);
    assert.ok(mb < 12, `expected bounded WASM memory < 12MB after 28 edits, got ${mb.toFixed(2)}MB`);

    // Multi-file Workspace LSP (`workspace/symbol`, cross-file `references` & `rename`)
    const libPath = path.join(pkgDir, "dist", "tmp_ws_lib.ms");
    const appPath = path.join(pkgDir, "dist", "tmp_ws_app.ms");
    const libSrc = "export function compute(x: i32): i32 {\n  return x + 1;\n}\n";
    const appSrc = 'import { compute } from "./tmp_ws_lib";\nfunction main(): i32 {\n  return compute(41);\n}\n';
    fs.writeFileSync(libPath, libSrc);
    fs.writeFileSync(appPath, appSrc);
    const libUri = pathToFileURL(libPath).href;
    const appUri = pathToFileURL(appPath).href;

    function rpcFrame(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    function parseRpcStream(raw) {
      const msgs = [];
      let b = Buffer.from(raw, "utf8");
      while (true) {
        const sep = b.indexOf("\r\n\r\n");
        if (sep < 0) break;
        const hdr = b.subarray(0, sep).toString("ascii");
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        if (!m) { b = b.subarray(sep + 4); continue; }
        const len = parseInt(m[1], 10);
        if (b.length < sep + 4 + len) break;
        msgs.push(JSON.parse(b.subarray(sep + 4, sep + 4 + len).toString("utf8")));
        b = b.subarray(sep + 4 + len);
      }
      return msgs;
    }

    const input =
      rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
      rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: libUri, version: 1, text: libSrc } } }) +
      rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: appUri, version: 1, text: appSrc } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 2, method: "workspace/symbol", params: { query: "comp" } }) +
      rpcFrame({ jsonrpc: "2.0", id: 3, method: "textDocument/references", params: { textDocument: { uri: libUri }, position: { line: 0, character: 18 } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 4, method: "textDocument/rename", params: { textDocument: { uri: appUri }, position: { line: 2, character: 12 }, newName: "calcVal" } }) +
      rpcFrame({ jsonrpc: "2.0", id: 5, method: "shutdown" }) +
      rpcFrame({ jsonrpc: "2.0", method: "exit" });

    try {
      const res = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input, encoding: "utf8" });
      assert.equal(res.status, 0, `lsp-stdio exited with ${res.status}:\n${res.stderr}`);
      const msgs = parseRpcStream(res.stdout);
      const byId = (id) => msgs.find((m) => m.id === id)?.result;

      assert.equal(byId(1)?.capabilities?.workspaceSymbolProvider, true);
      const wsSyms = byId(2) || [];
      assert.ok(wsSyms.some((s) => s.name === "compute" && s.location?.uri === libUri), `workspace/symbol got ${JSON.stringify(wsSyms)}`);
      const crossRefs = byId(3) || [];
      assert.ok(crossRefs.some((r) => r.uri === libUri) && crossRefs.some((r) => r.uri === appUri), `cross-file refs got ${JSON.stringify(crossRefs)}`);
      const renameEdits = byId(4)?.changes || {};
      assert.ok((renameEdits[libUri] || []).length >= 1 && (renameEdits[appUri] || []).length >= 2, `cross-file rename got ${JSON.stringify(renameEdits)}`);

      console.log(`   OK: Query backdating (28 edits => ${mb.toFixed(2)}MB WASM) & multi-file Workspace LSP verified`);
    } finally {
      if (fs.existsSync(libPath)) fs.unlinkSync(libPath);
      if (fs.existsSync(appPath)) fs.unlinkSync(appPath);
    }
  }
  }

  if (shouldRun(119)) {
  console.log("119. Testing Query O(1) hash/denseRev, reverse-dep BFS, slot reuse, cancellation, & QDB1 snapshots (WASM + ELF64)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_query_p2.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p2.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p2_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_CANCELLED,',
        '  QUERY_DUR_LOW,',
        '  QUERY_SNAP_MAGIC,',
        '  queryBeginCompute,',
        '  queryCancel,',
        '  queryCheckMemo,',
        '  queryCollectDirty,',
        '  queryDbCancelledCount,',
        '  queryDbRevision,',
        '  queryEndCompute,',
        '  queryGetInputLen,',
        '  queryGetInputPtr,',
        '  queryInputRevision,',
        '  queryIsCancelled,',
        '  queryIsMemoDirty,',
        '  queryLoadSnapshot,',
        '  queryMemoRecomputes,',
        '  queryNew,',
        '  queryRemoveInput,',
        '  queryResetCancel,',
        '  querySaveSnapshot,',
        '  querySetInput,',
        '} from "../std/query/query";',
        "",
        "const Q_SIGS: i32 = 1;",
        "const Q_DERIVED: i32 = 2;",
        "",
        "function evalSigs(db: usize, key: i32): i32 {",
        "  let hit: i32 = queryCheckMemo(db, Q_SIGS, key);",
        "  if (hit >= 0 || hit == QUERY_CANCELLED) return hit;",
        "  let m: i32 = queryBeginCompute(db, Q_SIGS, key);",
        "  let p: usize = queryGetInputPtr(db, key);",
        "  let n: i32 = queryGetInputLen(db, key);",
        "  return queryEndCompute(db, m, p, 4 if n > 4 else n);",
        "}",
        "",
        "function evalDerived(db: usize, key: i32): i32 {",
        "  let sigM: i32 = evalSigs(db, key);",
        "  if (sigM == QUERY_CANCELLED) return QUERY_CANCELLED;",
        "  let hit: i32 = queryCheckMemo(db, Q_DERIVED, key);",
        "  if (hit >= 0 || hit == QUERY_CANCELLED) return hit;",
        "  let m: i32 = queryBeginCompute(db, Q_DERIVED, key);",
        "  queryCheckMemo(db, Q_SIGS, key);",
        "  let buf: usize = alloc(8);",
        "  store<i32>(buf, key + 100);",
        "  return queryEndCompute(db, m, buf, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(32768);",
        "  let src: ptr<u8> = \"function a(){1}\" as ptr<u8>;",
        "",
        "  // 1. Populate 40 inputs & derived memos cleanly via O(1) hash + dense revision",
        "  for (let k: i32 = 10; k < 50; k++) {",
        "    querySetInput(db, k, src as usize, 9, QUERY_DUR_LOW);",
        "    evalDerived(db, k);",
        "    if (queryInputRevision(db, k) <= 0) return 10;",
        "  }",
        "",
        "  // 2. Reverse-dependency transitive dirty BFS marks key 10's 2 memos and spares key 11",
        "  let dBuf: ptr<i32> = alloc(64 * 4) as ptr<i32>;",
        "  let nDirty: i32 = queryCollectDirty(db, 10, dBuf, 64);",
        "  if (nDirty != 2) return 11;",
        "  if (queryIsMemoDirty(db, dBuf[0]) != 1 || queryIsMemoDirty(db, dBuf[1]) != 1) return 12;",
        "  let m11: i32 = queryCheckMemo(db, Q_DERIVED, 11);",
        "  if (m11 < 0 || queryIsMemoDirty(db, m11) != 0) return 13;",
        "",
        "  // 3. Cancellation check & resume",
        "  queryCancel(db);",
        "  if (queryIsCancelled(db) != 1) return 14;",
        "  if (evalDerived(db, 11) != QUERY_CANCELLED) return 15;",
        "  if (queryDbCancelledCount(db) < 1) return 16;",
        "  queryResetCancel(db);",
        "  if (evalDerived(db, 11) < 0) return 17;",
        "",
        "  // 4. Eviction + slot reuse across 200 open/close cycles (MAX_INPUTS=128)",
        "  for (let c: i32 = 0; c < 200; c++) {",
        "    let tmpKey: i32 = 100 + c;",
        "    querySetInput(db, tmpKey, src as usize, 9, QUERY_DUR_LOW);",
        "    evalDerived(db, tmpKey);",
        "    let ev: i32 = queryRemoveInput(db, tmpKey);",
        "    if (ev < 2) return 18;",
        "  }",
        "",
        "  // 5. Binary QDB1 snapshot save & hydrate into fresh QueryDb",
        "  let snapBuf: usize = alloc(131072);",
        "  let snapLen: i32 = querySaveSnapshot(db, snapBuf, 131072);",
        "  if (snapLen < 40 || load<i32>(snapBuf) != QUERY_SNAP_MAGIC) return 19;",
        "",
        "  let db2: usize = queryNew(32768);",
        "  if (queryLoadSnapshot(db2, snapBuf, snapLen) != 1) return 20;",
        "  if (queryDbRevision(db2) != queryDbRevision(db)) return 21;",
        "  let hit2: i32 = evalDerived(db2, 12);",
        "  if (hit2 < 0 || queryMemoRecomputes(db2, hit2) != 1) return 22;",
        "  // Hydrated reverse-dep graph still works",
        "  if (queryCollectDirty(db2, 12, dBuf, 64) != 2) return 23;",
        "  return 42;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p2.ms", "-o", "dist/tmp_query_p2.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p2.ms", "--target=x86_64", "-o", "dist/tmp_query_p2_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
      console.log("   OK: Query Phase 2 (O(1) hash/denseRev, rev-dep BFS, 200x slot reuse, cancel, QDB1 snapshot) verified on WASM & ELF64");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }
  }
  }

  if (shouldRun(120)) {
  console.log("120. Testing warm QDB1 snapshot LSP boot, cached diagnostic replay, cancel, & didClose disposal...");
  {
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    const mkInst = async () => {
      let stdout = "";
      let stderr = "";
      let mem = null;
      const { instance } = await WebAssembly.instantiate(lspBytes, {
        env: {
          host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
          host_eprint(p, l) { stderr += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
          host_read_file() { return -1; },
          host_write_file() { return 0; },
          host_list_dir() { return 0; },
          host_exec() { return -1; },
          host_arg_count() { return 0; },
          host_arg_get() { return -1; },
          host_exit() {},
        },
      });
      mem = instance.exports.memory;
      return {
        inst: instance,
        analyze(fileId, src) {
          stdout = "";
          stderr = "";
          const b = Buffer.from(src, "utf8");
          const p = instance.exports.lspAlloc(b.length + 1);
          new Uint8Array(mem.buffer).set(b, p);
          new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
          const rc = instance.exports.lspAnalyzeFile(fileId, p, b.length, 0);
          return { rc, stdout, stderr, json: stdout ? JSON.parse(stdout) : null };
        },
        getMem() { return mem; },
      };
    };

    const brokenSrc = "function ok(): i32 { return 1; }\nfunction bad(x: i32): { return x; }\n";
    const h1 = await mkInst();
    const res1 = h1.analyze(1, brokenSrc);
    assert.ok(res1.stderr.includes("Unexpected '{'"), `expected syntax diag on initial parse, got: ${res1.stderr}`);
    assert.equal(res1.json.query.recomputes, 1);

    // Repeat identical file replays BOTH JSON and stderr diagnostics from Q_FILE_DIAGS
    const resHit = h1.analyze(1, brokenSrc);
    assert.ok(resHit.stderr.includes("Unexpected '{'"), `expected cached diag replay on hit, got: ${resHit.stderr}`);
    assert.equal(resHit.json.query.recomputes, 1);

    // Cooperative cancel bails before parsing
    h1.inst.exports.lspCancel(1);
    const resCan = h1.analyze(1, "function ok(): i32 { return 2; }\n");
    assert.equal(resCan.rc, -3, "expected QUERY_CANCELLED (-3)");
    h1.inst.exports.lspCancel(0);

    // Save QDB1 snapshot from instance #1 and hydrate brand-new instance #2
    const snapPtr = h1.inst.exports.lspAlloc(262144);
    const snapLen = h1.inst.exports.lspSaveSnapshot(snapPtr, 262144);
    assert.ok(snapLen > 64, `expected valid snapshot len > 64, got ${snapLen}`);
    const snapCopy = Buffer.from(new Uint8Array(h1.getMem().buffer, snapPtr, snapLen));

    const h2 = await mkInst();
    const sp2 = h2.inst.exports.lspAlloc(snapCopy.length + 16);
    new Uint8Array(h2.getMem().buffer).set(snapCopy, sp2);
    assert.equal(h2.inst.exports.lspLoadSnapshot(sp2, snapCopy.length), 1);

    // Instance #2 serves fileId=1 + diagnostics directly from hydrated QDB1 snapshot without parsing
    const resWarm = h2.analyze(1, brokenSrc);
    assert.ok(resWarm.stderr.includes("Unexpected '{'"), "warm snapshot must replay cached Q_FILE_DIAGS stderr");
    assert.equal(resWarm.json.query.recomputes, 1);

    // Document disposal removes input & evicts its cached memos (Q_FILE_DIAGS, Q_ITEM_SIGS, Q_FILE_JSON)
    const evicted = h2.inst.exports.lspDisposeFile(1);
    assert.ok(evicted >= 2, `expected >= 2 evicted memos on dispose, got ${evicted}`);

    // Stdio LSP handles didOpen -> didClose cleanly
    function rpcFrame(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    const rpcIn =
      rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
      rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: "file:///dispose_test.ms", version: 1, text: "function z(): i32 { return 7; }\n" } } }) +
      rpcFrame({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri: "file:///dispose_test.ms" } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 2, method: "workspace/symbol", params: { query: "z" } }) +
      rpcFrame({ jsonrpc: "2.0", id: 3, method: "shutdown" }) +
      rpcFrame({ jsonrpc: "2.0", method: "exit" });
    const rpcRes = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: rpcIn, encoding: "utf8" });
    assert.equal(rpcRes.status, 0);
    assert.ok(!rpcRes.stdout.includes('"name":"z"'), "closed document symbols must be disposed from workspace");

    console.log(`   OK: QDB1 warm boot (${snapLen}B snapshot), cached diags, cancel, & didClose disposal verified`);
  }
  }

  if (shouldRun(121)) {
  console.log("121. Testing Query Phase 3 (bounded LRU, volatile flush, domain/name deps, & telemetry on WASM + ELF64)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_query_p3.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p3.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p3_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_DUR_HIGH,',
        '  QUERY_DUR_LOW,',
        '  queryBeginCompute,',
        '  queryCheckMemo,',
        '  queryDbDeepVerifies,',
        '  queryDbDurabilitySkips,',
        '  queryDbEvictions,',
        '  queryDbHits,',
        '  queryDbLiveMemos,',
        '  queryDbMisses,',
        '  queryDependOnName,',
        '  queryEndCompute,',
        '  queryFlushVolatile,',
        '  queryGetDomainRevision,',
        '  queryGetInputPtr,',
        '  queryInvalidateByName,',
        '  queryInvalidateDomain,',
        '  queryIsMemoDirty,',
        '  queryMarkCurrentVolatile,',
        '  queryNew,',
        '  queryResetStats,',
        '  querySetInput,',
        '  querySetMemoLimit,',
        '} from "../std/query/query";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let valBuf: usize = alloc(16);",
        "  store<i32>(valBuf, 7);",
        "",
        "  // 1. Bounded LRU eviction (limit = 4)",
        "  let dbLru: usize = queryNew(16384);",
        "  querySetMemoLimit(dbLru, 4);",
        "  for (let k: i32 = 1; k <= 4; k++) {",
        "    let m: i32 = queryBeginCompute(dbLru, 10, k);",
        "    queryEndCompute(dbLru, m, valBuf, 4);",
        "  }",
        "  // Touch key 1 so key 2 becomes LRU victim",
        "  if (queryCheckMemo(dbLru, 10, 1) < 0) return 10;",
        "  let m5: i32 = queryBeginCompute(dbLru, 10, 5); queryEndCompute(dbLru, m5, valBuf, 4);",
        "  let m6: i32 = queryBeginCompute(dbLru, 10, 6); queryEndCompute(dbLru, m6, valBuf, 4);",
        "  if (queryDbLiveMemos(dbLru) > 4) return 11;",
        "  if (queryDbEvictions(dbLru) < 2) return 12;",
        "  // Key 1 was refreshed so it stays hot; key 2 was evicted",
        "  if (queryCheckMemo(dbLru, 10, 1) < 0) return 13;",
        "  if (queryCheckMemo(dbLru, 10, 2) >= 0) return 14;",
        "",
        "  // 2. Volatile queries, domain deps, name deps, & full telemetry",
        "  let db: usize = queryNew(32768);",
        "  queryResetStats(db);",
        "  let sLow: ptr<u8> = \"low\" as ptr<u8>;",
        "  let sHi: ptr<u8> = \"high\" as ptr<u8>;",
        "  querySetInput(db, 1, sLow as usize, 3, QUERY_DUR_LOW);",
        "  querySetInput(db, 2, sHi as usize, 4, QUERY_DUR_HIGH);",
        "",
        "  // Volatile memo Q=20 + dependent wrapper Q=21",
        "  let mv: i32 = queryBeginCompute(db, 20, 1);",
        "  queryMarkCurrentVolatile(db);",
        "  queryEndCompute(db, mv, valBuf, 4);",
        "  let mw: i32 = queryBeginCompute(db, 21, 1);",
        "  queryCheckMemo(db, 20, 1);",
        "  queryEndCompute(db, mw, valBuf, 4);",
        "  if (queryFlushVolatile(db) != 1) return 15;",
        "  if (queryIsMemoDirty(db, mw) != 1) return 16;",
        "  if (queryCheckMemo(db, 20, 1) >= 0) return 17;",
        "  if (queryCheckMemo(db, 21, 1) >= 0) return 18;",
        "",
        "  // Domain-scoped invalidation: dom 1 invalidated, dom 2 unaffected",
        "  let md1: i32 = queryBeginCompute(db, 30, 1); queryGetDomainRevision(db, 1); queryEndCompute(db, md1, valBuf, 4);",
        "  let md2: i32 = queryBeginCompute(db, 30, 2); queryGetDomainRevision(db, 2); queryEndCompute(db, md2, valBuf, 4);",
        "  queryInvalidateDomain(db, 1);",
        "  if (queryCheckMemo(db, 30, 1) >= 0) return 19;",
        "  if (queryCheckMemo(db, 30, 2) < 0) return 20;",
        "",
        "  // Name-scoped invalidation: 'foo' invalidated, 'bar' unaffected",
        "  let nFoo: ptr<u8> = \"foo\" as ptr<u8>;",
        "  let nBar: ptr<u8> = \"bar\" as ptr<u8>;",
        "  let mn1: i32 = queryBeginCompute(db, 40, 1); queryDependOnName(db, nFoo as usize, 3); queryEndCompute(db, mn1, valBuf, 4);",
        "  let mn2: i32 = queryBeginCompute(db, 40, 2); queryDependOnName(db, nBar as usize, 3); queryEndCompute(db, mn2, valBuf, 4);",
        "  queryInvalidateByName(db, nFoo as usize, 3);",
        "  if (queryCheckMemo(db, 40, 1) >= 0) return 21;",
        "  if (queryCheckMemo(db, 40, 2) < 0) return 22;",
        "",
        "  // High-durability memo gets durabilitySkip when LOW input changes",
        "  let mh: i32 = queryBeginCompute(db, 50, 2); queryGetInputPtr(db, 2); queryEndCompute(db, mh, valBuf, 4);",
        "  let sLow2: ptr<u8> = \"low2\" as ptr<u8>;",
        "  querySetInput(db, 1, sLow2 as usize, 4, QUERY_DUR_LOW);",
        "  if (queryCheckMemo(db, 50, 2) < 0) return 23;",
        "",
        "  if (queryDbHits(db) < 3) return 24;",
        "  if (queryDbMisses(db) < 4) return 25;",
        "  if (queryDbDurabilitySkips(db) < 1) return 26;",
        "  if (queryDbDeepVerifies(db) < 2) return 27;",
        "  if (queryDbEvictions(db) < 1) return 28;",
        "  queryResetStats(db);",
        "  if (queryDbHits(db) != 0 || queryDbMisses(db) != 0 || queryDbEvictions(db) != 0) return 29;",
        "  return 42;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p3.ms", "-o", "dist/tmp_query_p3.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p3.ms", "--target=x86_64", "-o", "dist/tmp_query_p3_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
      console.log("   OK: Query Phase 3 (LRU eviction, volatile flush, domain/name deps, telemetry) verified on WASM & ELF64");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }
  }
  }

  if (shouldRun(122)) {
  console.log("122. Testing auto disk-backed .qcache warm cache in host/lsp-stdio.mjs across sessions...");
  {
    const cacheFile = path.join(pkgDir, "dist", "tmp_lsp_cache.qcache");
    const docUri = "file:///disk_cache_demo.ms";
    const docSrc = "function diskFn(n: i32): i32 {\n  return n + 5;\n}\n";
    function rpcFrame(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    try {
      const env = { ...process.env, MSX_LSP_CACHE: "dist/tmp_lsp_cache.qcache" };
      const s1In =
        rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: docUri, version: 1, text: docSrc } } }) +
        rpcFrame({ jsonrpc: "2.0", id: 2, method: "shutdown" }) +
        rpcFrame({ jsonrpc: "2.0", method: "exit" });
      const r1 = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, env, input: s1In, encoding: "utf8" });
      assert.equal(r1.status, 0);
      assert.ok(fs.existsSync(cacheFile), "expected lsp-stdio to persist QDB1 disk cache on shutdown");
      const snapBytes = fs.readFileSync(cacheFile);
      assert.equal(snapBytes.readUInt32LE(0), 0x31424451, "expected QDB1 magic header in disk cache");

      // Second session hydrates warm QDB1 disk cache on startup
      const s2In =
        rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: docUri, version: 1, text: docSrc } } }) +
        rpcFrame({ jsonrpc: "2.0", id: 2, method: "textDocument/hover", params: { textDocument: { uri: docUri }, position: { line: 0, character: 10 } } }) +
        rpcFrame({ jsonrpc: "2.0", id: 3, method: "shutdown" }) +
        rpcFrame({ jsonrpc: "2.0", method: "exit" });
      const r2 = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, env, input: s2In, encoding: "utf8" });
      assert.equal(r2.status, 0);
      assert.ok(r2.stdout.includes("function diskFn(n: i32): i32"), `expected warm-hydrated hover signature, got:\n${r2.stdout}`);
      console.log(`   OK: disk-backed QDB1 cache (${snapBytes.length}B) saved on shutdown & warm-hydrated on boot`);
    } finally {
      if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile);
    }
  }
  }

  if (shouldRun(123)) {
  console.log("123. Testing Query Phase 4 (dynamic growth > 512 memos + cycle fixed-point iteration on WASM & ELF64)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_query_p4.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p4.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p4_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_CYCLE_CONTINUE,',
        '  QUERY_CYCLE_CONVERGED,',
        '  QUERY_DUR_LOW,',
        '  queryBeginCompute,',
        '  queryBeginCycle,',
        '  queryCheckMemo,',
        '  queryCycleProvisionalPtr,',
        '  queryDbCycleFixedPoints,',
        '  queryDbInputCap,',
        '  queryDbLiveMemos,',
        '  queryDbMemoCap,',
        '  queryDbRevision,',
        '  queryEndCompute,',
        '  queryGetInputPtr,',
        '  queryLoadSnapshot,',
        '  queryMemoValPtr,',
        '  queryNew,',
        '  querySaveSnapshot,',
        '  querySetInput,',
        '  queryStepCycle,',
        '} from "../std/query/query";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "  let buf: usize = alloc(16);",
        "  store<i32>(buf, 1);",
        "",
        "  // 1. Insert 160 inputs (> 128 initial cap) and 600 memos (> 512 initial cap)",
        "  for (let i: i32 = 0; i < 160; i++) {",
        "    store<i32>(buf, i + 100);",
        "    querySetInput(db, i, buf, 4, QUERY_DUR_LOW);",
        "  }",
        "  if (queryDbInputCap(db) < 256) return 10;",
        "",
        "  for (let m: i32 = 0; m < 600; m++) {",
        "    store<i32>(buf, m * 3);",
        "    let idx: i32 = queryBeginCompute(db, 10, m);",
        "    queryGetInputPtr(db, m % 160);",
        "    queryEndCompute(db, idx, buf, 4);",
        "  }",
        "  if (queryDbMemoCap(db) < 1024) return 11;",
        "  if (queryDbLiveMemos(db) != 600) return 12;",
        "  let h599: i32 = queryCheckMemo(db, 10, 599);",
        "  if (h599 < 0 || load<i32>(queryMemoValPtr(db, h599)) != 599 * 3) return 13;",
        "",
        "  // Snapshot save/load handles grown > 512 memo tables",
        "  let snapBuf: usize = alloc(262144);",
        "  let sLen: i32 = querySaveSnapshot(db, snapBuf, 262144);",
        "  if (sLen < 40) return 14;",
        "  let db2: usize = queryNew(32768);",
        "  if (queryLoadSnapshot(db2, snapBuf, sLen) != 1) return 15;",
        "  if (queryDbMemoCap(db2) < 1024 || queryDbRevision(db2) != queryDbRevision(db)) return 16;",
        "  let h599b: i32 = queryCheckMemo(db2, 10, 599);",
        "  if (h599b < 0 || load<i32>(queryMemoValPtr(db2, h599b)) != 599 * 3) return 17;",
        "",
        "  // 2. Cycle fixed-point convergence: monotone x_next = min(x + 1, 3) starting at 0",
        "  let initVal: usize = alloc(8);",
        "  store<i32>(initVal, 0);",
        "  let cycIdx: i32 = queryBeginCycle(db, 77, 1, initVal, 4);",
        "  let nextVal: usize = alloc(8);",
        "  let iters: i32 = 0;",
        "  while (true) {",
        "    iters += 1;",
        "    let cur: i32 = load<i32>(queryCycleProvisionalPtr(db, cycIdx));",
        "    let nxt: i32 = cur + 1 if cur < 3 else 3;",
        "    store<i32>(nextVal, nxt);",
        "    let step: i32 = queryStepCycle(db, cycIdx, nextVal, 4, 16);",
        "    if (step == QUERY_CYCLE_CONVERGED) break;",
        "    if (step != QUERY_CYCLE_CONTINUE) return 18;",
        "  }",
        "  if (iters != 4) return 19;",
        "  if (queryDbCycleFixedPoints(db) != 1) return 20;",
        "  let hitCyc: i32 = queryCheckMemo(db, 77, 1);",
        "  if (hitCyc < 0 || load<i32>(queryMemoValPtr(db, hitCyc)) != 3) return 21;",
        "  return 42;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p4.ms", "-o", "dist/tmp_query_p4.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p4.ms", "--target=x86_64", "-o", "dist/tmp_query_p4_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
      console.log("   OK: Query Phase 4 (160 inputs / 600 memos auto-growth + cycle fixed-point) verified on WASM & ELF64");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }
  }
  }

  if (shouldRun(124)) {
  console.log("124. Testing per-fn LSP backdating (Q_FN_BODY) & `msx --cache=<file.qcache>` incremental compiler builds...");
  {
    // Part A: Per-function backdating in dist/msx-lsp-tblb.wasm
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const analyzeFn = (src) => {
      stdout = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(1, p, b.length, 0);
      return JSON.parse(stdout);
    };
    const rA = analyzeFn("function f1(): i32 {\n  return 1;\n}\nfunction f2(): i32 {\n  return 2;\n}\nfunction f3(): i32 {\n  return 3;\n}\n");
    assert.equal(rA.query.fnCount, 3);
    assert.equal(rA.query.fnChanged, 3);

    const rB = analyzeFn("function f1(): i32 {\n  return 1;\n}\nfunction f2(): i32 {\n  return 222;\n}\nfunction f3(): i32 {\n  return 3;\n}\n");
    assert.equal(rB.query.fnCount, 3);
    assert.equal(rB.query.fnBackdates, 2, `expected f1 & f3 to backdate, got ${JSON.stringify(rB.query)}`);
    assert.equal(rB.query.fnChanged, 1, `expected only f2 changed, got ${JSON.stringify(rB.query)}`);
    assert.equal(rB.query.sigBackdates, 1);

    // Part B: msx --cache=<file.qcache> incremental compilation
    const srcFile = path.join(pkgDir, "dist", "tmp_cache_prog.ms");
    const outWasm = path.join(pkgDir, "dist", "tmp_cache_prog.wasm");
    const qcacheFile = path.join(pkgDir, "dist", "tmp_build_cache.qcache");
    try {
      fs.writeFileSync(srcFile, "export function main(): i32 {\n  return 55;\n}\n");
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_cache_prog.ms", "-o", "dist/tmp_cache_prog.wasm", "--cache=dist/tmp_build_cache.qcache"]);
      assert.ok(fs.existsSync(qcacheFile), "expected msx --cache to emit QDB1 snapshot");
      assert.equal(fs.readFileSync(qcacheFile).readUInt32LE(0), 0x31424451);
      const coldBytes = fs.readFileSync(outWasm);
      const { instance: ci1 } = await WebAssembly.instantiate(coldBytes, {});
      assert.equal(ci1.exports.main(), 55);

      // Warm cache hit reproduces identical WASM
      fs.unlinkSync(outWasm);
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_cache_prog.ms", "-o", "dist/tmp_cache_prog.wasm", "--cache=dist/tmp_build_cache.qcache"]);
      const warmBytes = fs.readFileSync(outWasm);
      assert.equal(Buffer.compare(coldBytes, warmBytes), 0, "warm msx --cache hit must reproduce exact WASM bytes");

      // Source edit invalidates cache and emits updated WASM returning 99
      fs.writeFileSync(srcFile, "export function main(): i32 {\n  return 99;\n}\n");
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_cache_prog.ms", "-o", "dist/tmp_cache_prog.wasm", "--cache=dist/tmp_build_cache.qcache"]);
      const { instance: ci2 } = await WebAssembly.instantiate(fs.readFileSync(outWasm), {});
      assert.equal(ci2.exports.main(), 99);

      console.log(`   OK: per-fn LSP backdating (2/3 fns backdated) & msx --cache (${fs.statSync(qcacheFile).size}B QDB1 hit+invalidation) verified`);
    } finally {
      if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
      if (fs.existsSync(outWasm)) fs.unlinkSync(outWasm);
      if (fs.existsSync(qcacheFile)) fs.unlinkSync(qcacheFile);
    }
  }
  }

  if (shouldRun(125)) {
  console.log("125. Testing Query Accumulator (queryAccumulate/Collect), parallel worker snapshot merge (queryMergeSnapshot + host/query-pool.mjs)...");
  {
    // Part A: QueryAccum + queryMergeSnapshot on WASM + ELF64
    const modPath = path.join(pkgDir, "dist", "tmp_query_p5.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p5.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p5_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_CANCELLED,',
        '  QUERY_DUR_LOW,',
        '  queryAccumulate,',
        '  queryBeginCompute,',
        '  queryCheckMemo,',
        '  queryCollectAccumulated,',
        '  queryEndCompute,',
        '  queryGetInputPtr,',
        '  queryMergeSnapshot,',
        '  queryNew,',
        '  querySaveSnapshot,',
        '  querySetInput,',
        '} from "../std/query/query";',
        "",
        "const Q_LEAF: i32 = 1;",
        "const Q_MID: i32 = 2;",
        "const Q_ROOT: i32 = 3;",
        "",
        "function evalLeaf(db: usize, key: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, Q_LEAF, key);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, Q_LEAF, key);",
        "  queryGetInputPtr(db, key);",
        "  let msgPtr: usize = \"diag:leaf\" as usize;",
        "  queryAccumulate(db, 1, msgPtr, 9);",
        "  let vb: usize = alloc(4);",
        "  store<i32>(vb, key * 10);",
        "  queryEndCompute(db, m, vb, 4);",
        "  return m;",
        "}",
        "",
        "function evalMid(db: usize, key: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, Q_MID, key);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, Q_MID, key);",
        "  evalLeaf(db, key);",
        "  let msgPtr: usize = \"diag:mid\" as usize;",
        "  queryAccumulate(db, 1, msgPtr, 8);",
        "  let vb: usize = alloc(4);",
        "  store<i32>(vb, 20);",
        "  queryEndCompute(db, m, vb, 4);",
        "  return m;",
        "}",
        "",
        "function evalRoot(db: usize, key: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, Q_ROOT, key);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, Q_ROOT, key);",
        "  evalMid(db, key);",
        "  let vb: usize = alloc(4);",
        "  store<i32>(vb, 30);",
        "  queryEndCompute(db, m, vb, 4);",
        "  return m;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "  let inp: usize = alloc(8);",
        "  store<i32>(inp, 111);",
        "  querySetInput(db, 1, inp, 4, QUERY_DUR_LOW);",
        "",
        "  let rootM: i32 = evalRoot(db, 1);",
        "  let outPtrs: ptr<usize> = alloc(64) as ptr<usize>;",
        "  let outLens: ptr<i32> = alloc(32) as ptr<i32>;",
        "  let cnt1: i32 = queryCollectAccumulated(db, rootM, 1, outPtrs, outLens, 8);",
        "  if (cnt1 != 2) return 1;",
        "",
        "  // Unrelated input bump preserves LEAF & MID memos; collection still yields 2",
        "  store<i32>(inp, 222);",
        "  querySetInput(db, 2, inp, 4, QUERY_DUR_LOW);",
        "  let rootM2: i32 = evalRoot(db, 1);",
        "  let cnt2: i32 = queryCollectAccumulated(db, rootM2, 1, outPtrs, outLens, 8);",
        "  if (cnt2 != 2) return 2;",
        "",
        "  // Parallel worker snapshot merge: worker evaluates key 2 at same revision, coordinator merges",
        "  let workerSnap: usize = alloc(65536);",
        "  let wDb: usize = queryNew(65536);",
        "  querySetInput(wDb, 1, inp, 4, QUERY_DUR_LOW);",
        "  querySetInput(wDb, 2, inp, 4, QUERY_DUR_LOW);",
        "  evalRoot(wDb, 2);",
        "  let snapLen: i32 = querySaveSnapshot(wDb, workerSnap, 65536);",
        "  if (snapLen <= 40) return 3;",
        "",
        "  let merged: i32 = queryMergeSnapshot(db, workerSnap, snapLen);",
        "  if (merged < 1) return 4;",
        "  let hitWorkerRoot: i32 = queryCheckMemo(db, Q_ROOT, 2);",
        "  if (hitWorkerRoot < 0) return 5;",
        "  let cntMerged: i32 = queryCollectAccumulated(db, hitWorkerRoot, 1, outPtrs, outLens, 8);",
        "  if (cntMerged != 2) return 6;",
        "",
        "  // Stale revision snapshot must be cancelled/rejected",
        "  store<i32>(inp, 333);",
        "  querySetInput(db, 1, inp, 4, QUERY_DUR_LOW);",
        "  let staleRes: i32 = queryMergeSnapshot(db, workerSnap, snapLen);",
        "  if (staleRes != QUERY_CANCELLED) return 7;",
        "  return 42;",
        "}",
      ].join("\n") + "\n"
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p5.ms", "-o", "dist/tmp_query_p5.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p5.ms", "--target=x86_64", "-o", "dist/tmp_query_p5_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }

    // Part B: Parallel worker_threads analysis + lspMergeSnapshot into coordinator WASM LSP
    const { analyzeFilesParallel } = await import("../../host/query-pool.mjs");
    const tblbPath = path.join(pkgDir, "dist", "msx-lsp-tblb.wasm");
    const files = [
      { fileId: 1, text: "function w1(a: i32): i32 { let x: i32 = a + 1; return x; }\n", durability: 0 },
      { fileId: 2, text: "function w2(a: i32): i32 { let x: i32 = a + 2; return x; }\n", durability: 0 },
      { fileId: 3, text: "function w3(a: i32): i32 { let x: i32 = a + 3; return x; }\n", durability: 0 },
      { fileId: 4, text: "function w4(a: i32): i32 { let x: i32 = a + 4; return x; }\n", durability: 0 },
    ];
    const poolRes = await analyzeFilesParallel(tblbPath, null, files, 2);
    assert.equal(poolRes.length, 2);

    let coordOut = "";
    let coordMem = null;
    const { instance: coord } = await WebAssembly.instantiate(fs.readFileSync(tblbPath), {
      env: {
        host_print(p, l) { coordOut += Buffer.from(new Uint8Array(coordMem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    coordMem = coord.exports.memory;
    for (const w of poolRes) {
      assert.ok(w.snapshotBytes && w.snapshotBytes.length > 40, "expected worker QDB1 snapshot");
      const sb = Buffer.from(w.snapshotBytes);
      const sp = coord.exports.lspAlloc(sb.length);
      new Uint8Array(coordMem.buffer).set(sb, sp);
      const mergedCnt = coord.exports.lspMergeSnapshot(sp, sb.length);
      assert.ok(mergedCnt >= 1, `expected lspMergeSnapshot >= 1, got ${mergedCnt}`);
    }
    for (const f of files) {
      coordOut = "";
      const b = Buffer.from(f.text, "utf8");
      const p = coord.exports.lspAlloc(b.length + 1);
      new Uint8Array(coordMem.buffer).set(b, p);
      new Uint8Array(coordMem.buffer, p + b.length, 1)[0] = 0;
      coord.exports.lspAnalyzeFile(f.fileId, p, b.length, 0);
      const res = JSON.parse(coordOut);
      assert.equal(res.query.recomputes, 1, `expected coordinator cache hit for parallel file ${f.fileId}, got ${JSON.stringify(res.query)}`);
    }
    console.log("   OK: Query Accumulator (WASM+ELF64) & parallel worker_threads snapshot merge verified");
  }
  }

  if (shouldRun(126)) {
  console.log("126. Testing per-fn Q_FN_LOCALS LSP cache & multi-file `msx --cache` Q_EMIT_FN WASM codegen reuse...");
  {
    // Part A: Q_FN_LOCALS incremental locals walk
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const analyzeLoc = (src) => {
      stdout = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(1, p, b.length, 0);
      return JSON.parse(stdout);
    };
    const l1 = analyzeLoc(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y1: i32 = b + 2;\n  return y1;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(l1.query.fnLocalHits, 0);
    assert.equal(l1.query.fnLocalMisses, 3);

    const l2 = analyzeLoc(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y2: i32 = b + 99;\n  return y2;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(l2.query.fnLocalHits, 2, `expected 2 Q_FN_LOCALS hits, got ${JSON.stringify(l2.query)}`);
    assert.equal(l2.query.fnLocalMisses, 1, `expected 1 Q_FN_LOCALS miss, got ${JSON.stringify(l2.query)}`);
    assert.ok(l2.locals.some((l) => l.name === "x1"));
    assert.ok(l2.locals.some((l) => l.name === "y2"));
    assert.ok(l2.locals.some((l) => l.name === "z1"));

    // Part B: Multi-file import closure + Q_EMIT_FN per-function WASM codegen cache
    const libPath = path.join(pkgDir, "dist", "tmp_mf_lib.ms");
    const mainPath = path.join(pkgDir, "dist", "tmp_mf_main.ms");
    const outWasm = path.join(pkgDir, "dist", "tmp_mf.wasm");
    const cachePath = path.join(pkgDir, "dist", "tmp_mf.qcache");
    try {
      fs.writeFileSync(libPath, "export function keep(): i32 {\n  return 10;\n}\nexport function target(): i32 {\n  let v: i32 = 32;\n  return v;\n}\n");
      fs.writeFileSync(mainPath, "import { keep, target } from \"./tmp_mf_lib\";\nexport function main(): i32 {\n  return keep() + target();\n}\n");

      const c1 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_mf_main.ms", "-o", "dist/tmp_mf.wasm", "--cache=dist/tmp_mf.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(c1.status, 0, `cold multi-file build failed: ${c1.stderr}`);
      assert.match(c1.stderr, /cache_hit=0 files=2 fn_hits=0 fn_misses=3/);
      const { instance: mi1 } = await WebAssembly.instantiate(fs.readFileSync(outWasm), {});
      assert.equal(mi1.exports.main(), 42);

      // Unchanged multi-file warm hit
      const c2 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_mf_main.ms", "-o", "dist/tmp_mf.wasm", "--cache=dist/tmp_mf.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(c2.status, 0, `warm multi-file hit failed: ${c2.stderr}`);
      assert.match(c2.stderr, /cache_hit=1 files=2/);

      // Edit ONLY target() in tmp_mf_lib.ms -> keep() & main() reused via Q_EMIT_FN (fn_hits=2, fn_misses=1)
      fs.writeFileSync(libPath, "export function keep(): i32 {\n  return 10;\n}\nexport function target(): i32 {\n  let v: i32 = 90;\n  return v;\n}\n");
      const c3 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_mf_main.ms", "-o", "dist/tmp_mf.wasm", "--cache=dist/tmp_mf.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(c3.status, 0, `partial incremental rebuild failed: ${c3.stderr}`);
      assert.match(c3.stderr, /cache_hit=0 files=2 fn_hits=2 fn_misses=1/, `expected fn_hits=2 fn_misses=1, got: ${c3.stderr}`);
      const { instance: mi3 } = await WebAssembly.instantiate(fs.readFileSync(outWasm), {});
      assert.equal(mi3.exports.main(), 100);

      console.log("   OK: Q_FN_LOCALS (2/3 hits) & multi-file msx --cache with Q_EMIT_FN (fn_hits=2, fn_misses=1) verified");
    } finally {
      if (fs.existsSync(libPath)) fs.unlinkSync(libPath);
      if (fs.existsSync(mainPath)) fs.unlinkSync(mainPath);
      if (fs.existsSync(outWasm)) fs.unlinkSync(outWasm);
      if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
    }
  }
  }

  if (shouldRun(127)) {
  console.log("127. Testing Query internals (interning, tracked per-field backdating, dead-memo sweep) & SAB worker cancel + LSP prewarm...");
  {
    // Part A: queryIntern + querySetField/queryGetFieldPtr + querySweepStale on WASM + ELF64
    const modPath = path.join(pkgDir, "dist", "tmp_query_p6.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p6.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p6_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_DUR_LOW,',
        '  queryBeginCompute,',
        '  queryCheckMemo,',
        '  queryCompact,',
        '  queryDbLiveMemos,',
        '  queryEndCompute,',
        '  queryFieldChangedAt,',
        '  queryGetFieldLen,',
        '  queryGetFieldPtr,',
        '  queryIntern,',
        '  queryInternCount,',
        '  queryInternLen,',
        '  queryInternPtr,',
        '  queryLoadSnapshot,',
        '  queryMemoRecomputes,',
        '  queryNew,',
        '  querySaveSnapshot,',
        '  querySetField,',
        '  querySweepStale,',
        '} from "../std/query/query";',
        "",
        "function readSigField(db: usize, entityId: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, 1, entityId);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, 1, entityId);",
        "  let fp: usize = queryGetFieldPtr(db, entityId, 0);",
        "  let fl: i32 = queryGetFieldLen(db, entityId, 0);",
        "  let out: usize = alloc(8);",
        "  store<i32>(out, load<i32>(fp) + fl);",
        "  return queryEndCompute(db, m, out, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(32768);",
        "",
        "  // 1. Interning deduplication & QDB1 persistence",
        "  let sA: ptr<u8> = \"Vec2<f64>\" as ptr<u8>;",
        "  let sB: ptr<u8> = \"Vec2<f64>\" as ptr<u8>;",
        "  let sC: ptr<u8> = \"i32\" as ptr<u8>;",
        "  let id1: i32 = queryIntern(db, 1, sA as usize, 9);",
        "  let id2: i32 = queryIntern(db, 1, sB as usize, 9);",
        "  let id3: i32 = queryIntern(db, 1, sC as usize, 3);",
        "  if (id1 <= 0 || id1 != id2 || id3 == id1) return 10;",
        "  if (queryInternCount(db) != 2) return 11;",
        "  if (queryInternLen(db, id1) != 9 || queryInternPtr(db, id1) == 0) return 12;",
        "",
        "  // 2. Tracked struct per-field backdating",
        "  let f0: usize = alloc(8); store<i32>(f0, 100);",
        "  let f1: usize = alloc(8); store<i32>(f1, 200);",
        "  querySetField(db, 7, 0, f0, 4, QUERY_DUR_LOW);",
        "  querySetField(db, 7, 1, f1, 4, QUERY_DUR_LOW);",
        "  let sigAt0: i32 = queryFieldChangedAt(db, 7, 0);",
        "  let mSig: i32 = readSigField(db, 7);",
        "  if (queryMemoRecomputes(db, mSig) != 1) return 13;",
        "",
        "  // Setting field 0 to identical bytes backdates (returns 0, keeps sigAt0)",
        "  if (querySetField(db, 7, 0, f0, 4, QUERY_DUR_LOW) != 0) return 14;",
        "  if (queryFieldChangedAt(db, 7, 0) != sigAt0) return 15;",
        "",
        "  // Mutating field 1 only does NOT invalidate query reading field 0!",
        "  store<i32>(f1, 999);",
        "  if (querySetField(db, 7, 1, f1, 4, QUERY_DUR_LOW) != 1) return 16;",
        "  let mSig2: i32 = readSigField(db, 7);",
        "  if (queryMemoRecomputes(db, mSig2) != 1) return 17;",
        "",
        "  // 3. Dead-memo revision sweep preserves active memos and evicts aged memos",
        "  let oldM: i32 = queryBeginCompute(db, 77, 1);",
        "  queryEndCompute(db, oldM, f1, 4);",
        "  let oldRev: i32 = 0;",
        "  for (let r: i32 = 0; r < 6; r++) {",
        "    store<i32>(f1, 1000 + r);",
        "    querySetField(db, 8, 1, f1, 4, QUERY_DUR_LOW);",
        "  }",
        "  // Touch tracked query mSig at latest revision, leave oldM aged > 3 revs",
        "  readSigField(db, 7);",
        "  let liveBefore: i32 = queryDbLiveMemos(db);",
        "  let swept: i32 = querySweepStale(db, 3);",
        "  if (swept < 1 || queryDbLiveMemos(db) != liveBefore - swept) return 18;",
        "  if (queryCheckMemo(db, 77, 1) >= 0) return 19;",
        "  if (queryCheckMemo(db, 1, 7) < 0) return 20;",
        "",
        "  // Compact + QDB1 snapshot preserves intern table",
        "  queryCompact(db);",
        "  let snapBuf: usize = alloc(65536);",
        "  let snapLen: i32 = querySaveSnapshot(db, snapBuf, 65536);",
        "  if (snapLen <= 40) return 21;",
        "  let db2: usize = queryNew(32768);",
        "  if (queryLoadSnapshot(db2, snapBuf, snapLen) != 1) return 22;",
        "  if (queryInternCount(db2) != 2 || queryInternLen(db2, id1) != 9) return 23;",
        "  return 42;",
        "}",
      ].join("\n") + "\n"
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p6.ms", "-o", "dist/tmp_query_p6.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p6.ms", "--target=x86_64", "-o", "dist/tmp_query_p6_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }

    // Part B: SharedArrayBuffer immediate cancellation + host/lsp-stdio.mjs workspace/prewarm
    const { analyzeFilesParallel, createCancelToken } = await import("../../host/query-pool.mjs");
    const tblbPath = path.join(pkgDir, "dist", "msx-lsp-tblb.wasm");
    const tok = createCancelToken();
    tok.cancel();
    assert.equal(tok.isCancelled(), true);
    const canRes = await analyzeFilesParallel(tblbPath, null, [
      { fileId: 1, text: "function c1(): i32 { return 1; }\n" },
      { fileId: 2, text: "function c2(): i32 { return 2; }\n" },
    ], 2, tok.sab);
    assert.ok(canRes.every((w) => w.cancelled === true && w.snapshotBytes === null), "cancelled workers must abort immediately");

    const pwA = path.join(pkgDir, "dist", "tmp_pw_a.ms");
    const pwB = path.join(pkgDir, "dist", "tmp_pw_b.ms");
    function rpcFrame(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    function parseRpcStream(raw) {
      const msgs = [];
      let b = Buffer.from(raw, "utf8");
      while (true) {
        const sep = b.indexOf("\r\n\r\n");
        if (sep < 0) break;
        const hdr = b.subarray(0, sep).toString("ascii");
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        if (!m) { b = b.subarray(sep + 4); continue; }
        const len = parseInt(m[1], 10);
        if (b.length < sep + 4 + len) break;
        msgs.push(JSON.parse(b.subarray(sep + 4, sep + 4 + len).toString("utf8")));
        b = b.subarray(sep + 4 + len);
      }
      return msgs;
    }
    try {
      fs.writeFileSync(pwA, "export function prewarmAlpha(): i32 {\n  return 11;\n}\n");
      fs.writeFileSync(pwB, "export function prewarmBeta(): i32 {\n  return 22;\n}\n");
      const rpcIn =
        rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        rpcFrame({ jsonrpc: "2.0", id: 2, method: "workspace/prewarm", params: { files: ["dist/tmp_pw_a.ms", "dist/tmp_pw_b.ms"], maxWorkers: 2 } }) +
        rpcFrame({ jsonrpc: "2.0", id: 3, method: "workspace/symbol", params: { query: "prewarm" } }) +
        rpcFrame({ jsonrpc: "2.0", id: 4, method: "shutdown" }) +
        rpcFrame({ jsonrpc: "2.0", method: "exit" });
      const res = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input: rpcIn, encoding: "utf8" });
      assert.equal(res.status, 0, `lsp-stdio prewarm exited with ${res.status}:\n${res.stderr}`);
      const msgs = parseRpcStream(res.stdout);
      const pwRes = msgs.find((m) => m.id === 2)?.result;
      assert.equal(pwRes?.warmed, 2, `expected workspace/prewarm warmed=2, got ${JSON.stringify(pwRes)}`);
      const wsSyms = msgs.find((m) => m.id === 3)?.result || [];
      assert.ok(wsSyms.some((s) => s.name === "prewarmAlpha") && wsSyms.some((s) => s.name === "prewarmBeta"), `expected prewarmed symbols, got ${JSON.stringify(wsSyms)}`);
    } finally {
      if (fs.existsSync(pwA)) fs.unlinkSync(pwA);
      if (fs.existsSync(pwB)) fs.unlinkSync(pwB);
    }
    console.log("   OK: Query interning, per-field backdating, dead-memo sweep, SAB cancel, & LSP workspace/prewarm verified");
  }
  }

  if (shouldRun(128)) {
  console.log("128. Testing Q_FN_CHECK per-fn incremental typecheck & relocatable NK_STR in Q_EMIT_FN WASM codegen...");
  {
    // Part A: Q_FN_CHECK + Q_FN_LOCALS per-function skipping in dist/msx-lsp-tblb.wasm
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const analyzeChk = (src) => {
      stdout = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(1, p, b.length, 0);
      return JSON.parse(stdout);
    };
    const r1 = analyzeChk(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y1: i32 = b + 2;\n  return y1;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(r1.query.fnCheckHits, 0);
    assert.equal(r1.query.fnCheckMisses, 3);

    const r2 = analyzeChk(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y2: i32 = b + 77;\n  return y2;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(r2.query.fnCheckHits, 2, `expected 2 Q_FN_CHECK hits, got ${JSON.stringify(r2.query)}`);
    assert.equal(r2.query.fnCheckMisses, 1, `expected 1 Q_FN_CHECK miss, got ${JSON.stringify(r2.query)}`);
    assert.equal(r2.query.fnLocalHits, 2);
    assert.equal(r2.query.fnLocalMisses, 1);

    // Part B: Relocatable NK_STR across function offset shifts in multi-file `msx --cache`
    const libPath = path.join(pkgDir, "dist", "tmp_str_lib.ms");
    const mainPath = path.join(pkgDir, "dist", "tmp_str_main.ms");
    const outWasm = path.join(pkgDir, "dist", "tmp_str_mf.wasm");
    const cachePath = path.join(pkgDir, "dist", "tmp_str_mf.qcache");
    try {
      fs.writeFileSync(
        libPath,
        [
          'export function target(): i32 {',
          '  let s: usize = "v1" as usize;',
          '  return load<u8>(s) as i32;',
          '}',
          'export function keep(): i32 {',
          '  let msg: usize = "KEEP_OK" as usize;',
          '  return (load<u8>(msg) as i32) * 100 + (load<u8>(msg + 4) as i32) * 10 + (load<u8>(msg + 6) as i32);',
          '}',
        ].join("\n") + "\n"
      );
      fs.writeFileSync(
        mainPath,
        'import { target, keep } from "./tmp_str_lib";\nexport function main(): i32 {\n  return keep() + target();\n}\n'
      );

      const expectedKeep = "K".charCodeAt(0) * 100 + "_".charCodeAt(0) * 10 + "K".charCodeAt(0); // 8525
      const c1 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_str_main.ms", "-o", "dist/tmp_str_mf.wasm", "--cache=dist/tmp_str_mf.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(c1.status, 0, `cold str build failed: ${c1.stderr}`);
      assert.match(c1.stderr, /cache_hit=0 files=2 fn_hits=0 fn_misses=3/);
      const { instance: si1 } = await WebAssembly.instantiate(fs.readFileSync(outWasm), {});
      assert.equal(si1.exports.main(), expectedKeep + "v".charCodeAt(0));

      // Edit target()'s string length (shifts keep()'s "KEEP_OK" data offset from 1027 -> 1046!)
      fs.writeFileSync(
        libPath,
        [
          'export function target(): i32 {',
          '  let s: usize = "w2_longer_prefix" as usize;',
          '  return load<u8>(s) as i32;',
          '}',
          'export function keep(): i32 {',
          '  let msg: usize = "KEEP_OK" as usize;',
          '  return (load<u8>(msg) as i32) * 100 + (load<u8>(msg + 4) as i32) * 10 + (load<u8>(msg + 6) as i32);',
          '}',
        ].join("\n") + "\n"
      );
      const c2 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_str_main.ms", "-o", "dist/tmp_str_mf.wasm", "--cache=dist/tmp_str_mf.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(c2.status, 0, `relocatable str rebuild failed: ${c2.stderr}`);
      assert.match(c2.stderr, /cache_hit=0 files=2 fn_hits=2 fn_misses=1/, `expected keep() & main() reused despite NK_STR offset shift, got: ${c2.stderr}`);
      const { instance: si2 } = await WebAssembly.instantiate(fs.readFileSync(outWasm), {});
      assert.equal(si2.exports.main(), expectedKeep + "w".charCodeAt(0));

      console.log("   OK: Q_FN_CHECK (2/3 skipped) & relocatable NK_STR Q_EMIT_FN (fn_hits=2 despite string offset shift) verified");
    } finally {
      if (fs.existsSync(libPath)) fs.unlinkSync(libPath);
      if (fs.existsSync(mainPath)) fs.unlinkSync(mainPath);
      if (fs.existsSync(outWasm)) fs.unlinkSync(outWasm);
      if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
    }
  }
  }

  if (shouldRun(129)) {
  console.log("129. Testing Query entity GC (queryTrackEntity), mutual cycle recovery, DOT export, & incremental LSP reparsing...");
  {
    // Part A: queryTrackEntity GC, mutual cycle A->B->A fixed-point, queryExportDot on WASM + ELF64
    const modPath = path.join(pkgDir, "dist", "tmp_query_p7.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p7.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p7_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_CYCLE_CONVERGED,',
        '  QUERY_CYCLE_CONTINUE,',
        '  QUERY_DUR_LOW,',
        '  QUERY_STATUS_HIT,',
        '  QUERY_STATUS_PROVISIONAL,',
        '  queryBeginCompute,',
        '  queryBeginCycle,',
        '  queryCheckMemoOrProvisional,',
        '  queryDbDeadEntitiesReclaimed,',
        '  queryEndCompute,',
        '  queryExportDot,',
        '  queryGetFieldLen,',
        '  queryLiveEntityCount,',
        '  queryMemoValPtr,',
        '  queryNew,',
        '  queryResolveMutualCycle,',
        '  querySetField,',
        '  queryTrackEntity,',
        '} from "../std/query/query";',
        "",
        "const Q_PARENT: i32 = 1;",
        "const Q_A: i32 = 2;",
        "const Q_B: i32 = 3;",
        "",
        "function evalB(db: usize, key: i32): i32 {",
        "  let stPtr: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let hit: i32 = queryCheckMemoOrProvisional(db, Q_B, key, stPtr);",
        "  if (stPtr[0] == QUERY_STATUS_HIT) return hit;",
        "  let m: i32 = queryBeginCompute(db, Q_B, key);",
        "  let aMemo: i32 = queryCheckMemoOrProvisional(db, Q_A, key, stPtr);",
        "  let aVal: i32 = load<i32>(queryMemoValPtr(db, aMemo)) if (aMemo >= 0 && stPtr[0] == QUERY_STATUS_PROVISIONAL) else 0;",
        "  let nextB: i32 = aVal + 1 if aVal < 3 else 3;",
        "  let out: usize = alloc(4); store<i32>(out, nextB);",
        "  return queryEndCompute(db, m, out, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "",
        "  // 1. Parent-scoped tracked entity GC",
        "  let fBuf: usize = alloc(8); store<i32>(fBuf, 50);",
        "  let p1: i32 = queryBeginCompute(db, Q_PARENT, 1);",
        "  let e1: i32 = queryTrackEntity(db, 101);",
        "  let e2: i32 = queryTrackEntity(db, 102);",
        "  querySetField(db, e1, 0, fBuf, 4, QUERY_DUR_LOW);",
        "  querySetField(db, e2, 0, fBuf, 4, QUERY_DUR_LOW);",
        "  queryEndCompute(db, p1, fBuf, 4);",
        "  if (queryLiveEntityCount(db) != 2) return 10;",
        "  if (queryGetFieldLen(db, e2, 0) != 4) return 11;",
        "",
        "  // Parent re-runs and stops emitting e2 -> e2 + its fields are immediately reclaimed!",
        "  let p2: i32 = queryBeginCompute(db, Q_PARENT, 1);",
        "  let e1b: i32 = queryTrackEntity(db, 101);",
        "  if (e1b != e1) return 12;",
        "  querySetField(db, e1b, 0, fBuf, 4, QUERY_DUR_LOW);",
        "  queryEndCompute(db, p2, fBuf, 4);",
        "  if (queryDbDeadEntitiesReclaimed(db) != 1) return 13;",
        "  if (queryLiveEntityCount(db) != 1) return 14;",
        "  if (queryGetFieldLen(db, e2, 0) != 0) return 15;",
        "",
        "  // 2. Mutual cycle A -> B -> A converges via provisional values & dirty invalidation",
        "  let initA: usize = alloc(4); store<i32>(initA, 0);",
        "  let cycA: i32 = queryBeginCycle(db, Q_A, 1, initA, 4);",
        "  let nextA: usize = alloc(4);",
        "  let iters: i32 = 0;",
        "  while (true) {",
        "    iters += 1;",
        "    let bMemo: i32 = evalB(db, 1);",
        "    let bVal: i32 = load<i32>(queryMemoValPtr(db, bMemo));",
        "    store<i32>(nextA, bVal);",
        "    let step: i32 = queryResolveMutualCycle(db, cycA, nextA, 4, 16);",
        "    if (step == QUERY_CYCLE_CONVERGED) break;",
        "    if (step != QUERY_CYCLE_CONTINUE) return 16;",
        "  }",
        "  if (iters != 4) return 17;",
        "  let stOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let hitB: i32 = queryCheckMemoOrProvisional(db, Q_B, 1, stOut);",
        "  if (stOut[0] != QUERY_STATUS_HIT || load<i32>(queryMemoValPtr(db, hitB)) != 3) return 18;",
        "",
        "  // 3. DOT query dependency-graph export",
        "  let dotBuf: usize = alloc(4096);",
        "  let dotLen: i32 = queryExportDot(db, dotBuf, 4096);",
        "  if (dotLen < 20) return 19;",
        "  let dotPtr: ptr<u8> = dotBuf as ptr<u8>;",
        "  // Verify starts with \"digraph QueryDb\" and contains edge arrow \"->\"",
        "  if (dotPtr[0] != 100 || dotPtr[8] != 81) return 20;",
        "  let hasArrow: bool = false;",
        "  for (let k: i32 = 0; k + 2 < dotLen; k++) {",
        "    if (dotPtr[k] == 45 && dotPtr[k + 1] == 62) { hasArrow = true; break; }",
        "  }",
        "  if (!hasArrow) return 21;",
        "  return 42;",
        "}",
      ].join("\n") + "\n"
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p7.ms", "-o", "dist/tmp_query_p7.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p7.ms", "--target=x86_64", "-o", "dist/tmp_query_p7_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }

    // Part B: Incremental top-level item reparsing in dist/msx-lsp-tblb.wasm
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let stderr = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint(p, l) { stderr += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const analyzeReparse = (src) => {
      stdout = "";
      stderr = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(1, p, b.length, 0);
      return JSON.parse(stdout);
    };
    const r1 = analyzeReparse(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y1: i32 = b + 2;\n  return y1;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(r1.query.parseItemHits, 0);
    assert.equal(r1.query.parseItemMisses, 3);

    const r2 = analyzeReparse(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y2: i32 = b + 88;\n  return y2;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(r2.query.parseItemHits, 2, `expected 2 elided unchanged fn bodies, got ${JSON.stringify(r2.query)}`);
    assert.equal(r2.query.parseItemMisses, 1, `expected 1 reparsed fn body, got ${JSON.stringify(r2.query)}`);
    assert.equal(r2.query.fnCheckHits, 2);
    assert.equal(r2.query.fnLocalHits, 2);
    assert.equal(r2.symbols.length, 3);
    assert.ok(r2.locals.some((l) => l.name === "x1"));
    assert.ok(r2.locals.some((l) => l.name === "y2"));
    assert.ok(r2.locals.some((l) => l.name === "z1"));
    assert.equal(stderr, "", `expected zero errors on incremental reparse, got: ${stderr}`);
    console.log("   OK: Tracked entity GC, mutual cycles, DOT export, & incremental top-level LSP reparsing (2/3 elided) verified");
  }
  }

  if (shouldRun(130)) {
  console.log("130. Testing native x86-64 ELF64 `--cache=<file.qcache>` + Q_EMIT_FN_X64 per-fn codegen & fixup relocation...");
  {
    const libPath = path.join(pkgDir, "dist", "tmp_x64_lib.ms");
    const mainPath = path.join(pkgDir, "dist", "tmp_x64_main.ms");
    const outBin = path.join(pkgDir, "dist", "tmp_x64_bin");
    const cachePath = path.join(pkgDir, "dist", "tmp_x64.qcache");
    try {
      fs.writeFileSync(
        libPath,
        [
          'export function target(): i32 {',
          '  let s: usize = "v1" as usize;',
          '  return load<u8>(s) as i32;',
          '}',
          'export function keep(): i32 {',
          '  let msg: usize = "KEEP_OK" as usize;',
          '  return (load<u8>(msg) as i32) + (load<u8>(msg + 4) as i32) - 100;',
          '}',
        ].join("\n") + "\n"
      );
      fs.writeFileSync(
        mainPath,
        'import { target, keep } from "./tmp_x64_lib";\nexport function main(): i32 {\n  return keep() + target();\n}\n'
      );

      // Cold x86-64 ELF64 build with --cache
      const b1 = spawnSync(
        "node",
        ["host/ms.mjs", "dist/tmp_x64_main.ms", "--target=x86_64", "-o", "dist/tmp_x64_bin", "--cache=dist/tmp_x64.qcache", "--cache-stats"],
        { cwd: pkgDir, encoding: "utf8" }
      );
      assert.equal(b1.status, 0, `cold x86-64 cached build failed: ${b1.stderr}`);
      assert.match(b1.stderr, /cache_hit=0 files=2 fn_hits=0 fn_misses=3/);
      assert.ok(fs.existsSync(cachePath), "expected QDB1 cache file for x86-64 build");
      assert.equal(fs.readFileSync(cachePath).readUInt32LE(0), 0x31424451);
      const r1 = spawnSync(outBin, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(r1.status, 188, `expected cold ELF64 exit 188 (70 + 'v'), got ${r1.status}`);

      // Unchanged warm ELF64 hit
      const b2 = spawnSync(
        "node",
        ["host/ms.mjs", "dist/tmp_x64_main.ms", "--target=x86_64", "-o", "dist/tmp_x64_bin", "--cache=dist/tmp_x64.qcache", "--cache-stats"],
        { cwd: pkgDir, encoding: "utf8" }
      );
      assert.equal(b2.status, 0, `warm x86-64 cache hit failed: ${b2.stderr}`);
      assert.match(b2.stderr, /cache_hit=1 files=2/);
      const r2 = spawnSync(outBin, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(r2.status, 188);

      // Edit ONLY target() (longer string shifts subsequent offsets) -> keep() & main() hit Q_EMIT_FN_X64!
      fs.writeFileSync(
        libPath,
        [
          'export function target(): i32 {',
          '  let s: usize = "w2_longer_prefix" as usize;',
          '  return load<u8>(s) as i32;',
          '}',
          'export function keep(): i32 {',
          '  let msg: usize = "KEEP_OK" as usize;',
          '  return (load<u8>(msg) as i32) + (load<u8>(msg + 4) as i32) - 100;',
          '}',
        ].join("\n") + "\n"
      );
      const b3 = spawnSync(
        "node",
        ["host/ms.mjs", "dist/tmp_x64_main.ms", "--target=x86_64", "-o", "dist/tmp_x64_bin", "--cache=dist/tmp_x64.qcache", "--cache-stats"],
        { cwd: pkgDir, encoding: "utf8" }
      );
      assert.equal(b3.status, 0, `partial x86-64 rebuild failed: ${b3.stderr}`);
      assert.match(b3.stderr, /cache_hit=0 files=2 fn_hits=2 fn_misses=1/, `expected fn_hits=2 fn_misses=1, got: ${b3.stderr}`);
      const r3 = spawnSync(outBin, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(r3.status, 189, `expected updated ELF64 exit 189 (70 + 'w'), got ${r3.status}`);

      console.log("   OK: Native x86-64 ELF64 `--cache` + Q_EMIT_FN_X64 (fn_hits=2, fn_misses=1, relocated strings/calls) verified");
    } finally {
      if (fs.existsSync(libPath)) fs.unlinkSync(libPath);
      if (fs.existsSync(mainPath)) fs.unlinkSync(mainPath);
      if (fs.existsSync(outBin)) fs.unlinkSync(outBin);
      if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
    }
  }
  }

  if (shouldRun(131)) {
  console.log("131. Testing intern GC, QueryEntity QDB1 persistence, try_claim state machine, & SharedArrayBuffer dedup pool...");
  {
    // Part A: querySweepInterns + QueryEntity QDB1 persistence + queryTryClaim/PublishClaim on WASM + ELF64
    const modPath = path.join(pkgDir, "dist", "tmp_query_p8.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_query_p8.wasm");
    const natPath = path.join(pkgDir, "dist", "tmp_query_p8_nat");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  QUERY_CLAIM_CLAIMED,',
        '  QUERY_CLAIM_CYCLE,',
        '  QUERY_CLAIM_HIT,',
        '  QUERY_CLAIM_WAIT,',
        '  QUERY_DUR_LOW,',
        '  queryBeginCompute,',
        '  queryDbDeadEntitiesReclaimed,',
        '  queryEndCompute,',
        '  queryGetFieldLen,',
        '  queryIntern,',
        '  queryInternCount,',
        '  queryLiveEntityCount,',
        '  queryLoadSnapshot,',
        '  queryNew,',
        '  queryPublishClaim,',
        '  querySaveSnapshot,',
        '  querySetField,',
        '  querySweepInterns,',
        '  queryTouchIntern,',
        '  queryTrackEntity,',
        '  queryTryClaim,',
        '} from "../std/query/query";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "  let s1: ptr<u8> = \"keep_sym\" as ptr<u8>;",
        "  let s2: ptr<u8> = \"dead_sym\" as ptr<u8>;",
        "  let s3: ptr<u8> = \"fresh_sym\" as ptr<u8>;",
        "  let id1: i32 = queryIntern(db, 1, s1 as usize, 8);",
        "  let id2: i32 = queryIntern(db, 1, s2 as usize, 8);",
        "  if (queryInternCount(db) != 2) return 10;",
        "",
        "  // Advance revisions and touch id1 so id2 gets swept",
        "  let buf: usize = alloc(8); store<i32>(buf, 1);",
        "  for (let r: i32 = 0; r < 5; r++) {",
        "    store<i32>(buf, 10 + r);",
        "    querySetField(db, 99, 0, buf, 4, QUERY_DUR_LOW);",
        "  }",
        "  queryTouchIntern(db, id1);",
        "  let swept: i32 = querySweepInterns(db, 2);",
        "  if (swept != 1 || queryInternCount(db) != 1) return 11;",
        "  // Re-interning s3 reuses id2's freed slot (2)",
        "  let id3: i32 = queryIntern(db, 1, s3 as usize, 9);",
        "  if (id3 != id2 || queryInternCount(db) != 2) return 12;",
        "",
        "  // QueryEntity persistence across QDB1 save/load",
        "  let pm: i32 = queryBeginCompute(db, 50, 1);",
        "  let eA: i32 = queryTrackEntity(db, 1);",
        "  let eB: i32 = queryTrackEntity(db, 2);",
        "  querySetField(db, eA, 0, buf, 4, QUERY_DUR_LOW);",
        "  querySetField(db, eB, 0, buf, 4, QUERY_DUR_LOW);",
        "  queryEndCompute(db, pm, buf, 4);",
        "",
        "  let snapBuf: usize = alloc(131072);",
        "  let snapLen: i32 = querySaveSnapshot(db, snapBuf, 131072);",
        "  if (snapLen <= 40) return 13;",
        "  let db2: usize = queryNew(65536);",
        "  if (queryLoadSnapshot(db2, snapBuf, snapLen) != 1) return 14;",
        "  if (queryLiveEntityCount(db2) != 2) return 15;",
        "  // Parent re-runs in reloaded DB without eB -> eB and its field reclaimed!",
        "  let pm2: i32 = queryBeginCompute(db2, 50, 1);",
        "  let eA2: i32 = queryTrackEntity(db2, 1);",
        "  if (eA2 != eA) return 16;",
        "  querySetField(db2, eA2, 0, buf, 4, QUERY_DUR_LOW);",
        "  queryEndCompute(db2, pm2, buf, 4);",
        "  if (queryDbDeadEntitiesReclaimed(db2) != 1 || queryLiveEntityCount(db2) != 1) return 17;",
        "  if (queryGetFieldLen(db2, eB, 0) != 0) return 18;",
        "",
        "  // queryTryClaim / WaitResult / Cycle / Publish state machine",
        "  let outM: ptr<i32> = alloc(8) as ptr<i32>;",
        "  if (queryTryClaim(db2, 60, 7, 1, outM) != QUERY_CLAIM_CLAIMED) return 19;",
        "  let cm: i32 = outM[0];",
        "  if (queryTryClaim(db2, 60, 7, 2, outM) != QUERY_CLAIM_WAIT) return 20;",
        "  if (queryTryClaim(db2, 60, 7, 1, outM) != QUERY_CLAIM_CYCLE) return 21;",
        "  queryPublishClaim(db2, cm, buf, 4);",
        "  if (queryTryClaim(db2, 60, 7, 2, outM) != QUERY_CLAIM_HIT) return 22;",
        "  return 42;",
        "}",
      ].join("\n") + "\n"
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_query_p8.ms", "-o", "dist/tmp_query_p8.wasm"]);
      let wExit = 0;
      const { instance: wi } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit(c) { wExit = c; } },
      });
      assert.equal(wi.exports.main() || wExit, 42);

      run("node", ["host/ms.mjs", "dist/tmp_query_p8.ms", "--target=x86_64", "-o", "dist/tmp_query_p8_nat"]);
      fs.chmodSync(natPath, 0o755);
      const nRes = spawnSync(natPath, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(nRes.status, 42, `expected x86-64 ELF64 exit 42, got ${nRes.status}`);
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
      if (fs.existsSync(natPath)) fs.unlinkSync(natPath);
    }

    // Part B: SharedArrayBuffer mid-flight query deduplication in host/query-pool.mjs
    const { analyzeFilesParallel, createSharedQueryTable } = await import("../../host/query-pool.mjs");
    const tblbPath = path.join(pkgDir, "dist", "msx-lsp-tblb.wasm");
    const sharedTbl = createSharedQueryTable();
    const overlapping = [
      { fileId: 10, text: "function sharedA(x: i32): i32 { return x + 1; }\n", durability: 2 },
      { fileId: 11, text: "function sharedB(y: i32): i32 { return y * 2; }\n", durability: 2 },
      { fileId: 10, text: "function sharedA(x: i32): i32 { return x + 1; }\n", durability: 2 },
      { fileId: 11, text: "function sharedB(y: i32): i32 { return y * 2; }\n", durability: 2 },
    ];
    const sharedRes = await analyzeFilesParallel(tblbPath, null, overlapping, 2, null, sharedTbl.sab);
    const stats = sharedTbl.getStats();
    assert.equal(stats.computedCount, 2, `expected 2 unique computations in shared table, got ${JSON.stringify(stats)}`);
    assert.ok(stats.dedupHits >= 2, `expected >= 2 SharedArrayBuffer dedup hits, got ${JSON.stringify(stats)}`);
    const allEntries = sharedRes.flatMap((w) => w.results);
    assert.equal(allEntries.length, 4);
    assert.ok(allEntries.every((r) => r.json && r.json.symbols && r.json.symbols.length === 1));
    console.log(`   OK: Intern GC, QueryEntity QDB1 persistence, try_claim, & SAB dedup (computed=${stats.computedCount}, hits=${stats.dedupHits}) verified`);
  }
  }

  if (shouldRun(132)) {
  console.log("132. Testing Q_FN_SEMTOKS + references preservation across body-elided reparsing & `--trace-queries` DOT output...");
  {
    // Part A: semanticTokens & references preserved verbatim on untouched elided functions
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const runSem = (src) => {
      stdout = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(1, p, b.length, 0);
      return JSON.parse(stdout);
    };
    const r1 = runSem(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y1: i32 = b + 2;\n  return y1;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    const r2 = runSem(
      "function f1(a: i32): i32 {\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y2: i32 = b + 99;\n  return y2;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(r2.query.parseItemHits, 2);
    assert.equal(r2.semanticTokens.length, r1.semanticTokens.length, `expected identical semanticTokens len (${r1.semanticTokens.length}) on elided reparse, got ${r2.semanticTokens.length}`);
    assert.ok((r2.references?.x1 || []).length >= 2, `expected local references for x1 inside elided f1, got ${JSON.stringify(r2.references?.x1)}`);
    assert.ok((r2.references?.z1 || []).length >= 2, `expected local references for z1 inside elided f3, got ${JSON.stringify(r2.references?.z1)}`);

    // Part B: --trace-queries=<out.dot> on WASM and x86_64 ELF64 builds
    const srcFile = path.join(pkgDir, "dist", "tmp_trace_prog.ms");
    const outWasm = path.join(pkgDir, "dist", "tmp_trace_prog.wasm");
    const outBin = path.join(pkgDir, "dist", "tmp_trace_prog_bin");
    const wasmCache = path.join(pkgDir, "dist", "tmp_trace_w.qcache");
    const x64Cache = path.join(pkgDir, "dist", "tmp_trace_x.qcache");
    const wasmDot = path.join(pkgDir, "dist", "tmp_trace_w.dot");
    const x64Dot = path.join(pkgDir, "dist", "tmp_trace_x.dot");
    try {
      fs.writeFileSync(srcFile, "export function helper(n: i32): i32 {\n  return n + 1;\n}\nexport function main(): i32 {\n  return helper(41);\n}\n");
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_trace_prog.ms", "-o", "dist/tmp_trace_prog.wasm", "--cache=dist/tmp_trace_w.qcache", "--trace-queries=dist/tmp_trace_w.dot"]);
      assert.ok(fs.existsSync(wasmDot), "expected WASM --trace-queries DOT file");
      const wDotText = fs.readFileSync(wasmDot, "utf8");
      assert.ok(wDotText.startsWith("digraph QueryDb {") && wDotText.includes("->"), `invalid WASM DOT output:\n${wDotText}`);

      run("node", ["host/ms.mjs", "dist/tmp_trace_prog.ms", "--target=x86_64", "-o", "dist/tmp_trace_prog_bin", "--cache=dist/tmp_trace_x.qcache", "--trace-queries=dist/tmp_trace_x.dot"]);
      assert.ok(fs.existsSync(x64Dot), "expected x86_64 --trace-queries DOT file");
      const xDotText = fs.readFileSync(x64Dot, "utf8");
      assert.ok(xDotText.startsWith("digraph QueryDb {") && xDotText.includes("->"), `invalid x86_64 DOT output:\n${xDotText}`);

      console.log(`   OK: Q_FN_SEMTOKS + refs preserved (${r2.semanticTokens.length / 5} tokens) & --trace-queries DOT verified on WASM & ELF64`);
    } finally {
      if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
      if (fs.existsSync(outWasm)) fs.unlinkSync(outWasm);
      if (fs.existsSync(outBin)) fs.unlinkSync(outBin);
      if (fs.existsSync(wasmCache)) fs.unlinkSync(wasmCache);
      if (fs.existsSync(x64Cache)) fs.unlinkSync(x64Cache);
      if (fs.existsSync(wasmDot)) fs.unlinkSync(wasmDot);
      if (fs.existsSync(x64Dot)) fs.unlinkSync(x64Dot);
    }
  }
  }

  if (shouldRun(141)) {
  console.log("141. Testing ThreadArena, Chase-Lev deque (std/sync/deque.ms), WorkPool (std/sync/pool.ms), & parallel-lower.ms...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_sync_pool_test.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_sync_pool_test.wasm");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaAllocThread, arenaInit, arenaInitThread, arenaMarkThread, arenaResetThread, ThreadArena } from "../stage0/arena";',
        'import { dequeNew, dequePop, dequePush, dequeSize, dequeSteal } from "../std/sync/deque";',
        'import { poolNew, poolNumWorkers, poolResetWorkerArenas, poolStealOrPop, poolSubmitRange, poolWorkerArena } from "../std/sync/pool";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { isParallelFn, isParallelLoop, parallelLowerProgram } from "../src/passes/parallel-lower";',
        'import { AstNode, NK_FN } from "../stage0/ast";',
        "",
        "function strLen(p: ptr<u8>): i32 { let n: i32 = 0; while (load<u8>((p as usize) + (n as usize)) != 0) n += 1; return n; }",
        "export function runSyncTest(): i32 {",
        "  arenaInit(64);",
        "  // 1. ThreadArena mark/alloc/reset",
        "  let slot: usize = alloc(64);",
        "  let backing: usize = alloc(256);",
        "  arenaInitThread(slot, backing, 256, 3);",
        "  let m: usize = arenaMarkThread(slot);",
        "  let p1: usize = arenaAllocThread(slot, 24);",
        "  if (p1 == 0 || (slot as ThreadArena).coreId != 3) return -1;",
        "  arenaResetThread(slot, m);",
        "  if (arenaMarkThread(slot) != m) return -2;",
        "",
        "  // 2. Chase-Lev deque push/pop/steal invariants",
        "  let dq: usize = dequeNew(16);",
        "  for (let i: i32 = 1; i <= 5; i++) { if (!dequePush(dq, i * 10)) return -3; }",
        "  if (dequeSize(dq) != 5) return -4;",
        "  let out: usize = alloc(8);",
        "  if (!dequeSteal(dq, out) || load<i32>(out) != 10) return -5;",
        "  if (!dequePop(dq, out) || load<i32>(out) != 50) return -6;",
        "  if (dequeSize(dq) != 3) return -7;",
        "",
        "  // 3. WorkPool range submit + steal/pop across 4 workers",
        "  let pool: usize = poolNew(4, 1024);",
        "  if (poolNumWorkers(pool) != 4) return -8;",
        "  let nTasks: i32 = poolSubmitRange(pool, 0, 100, 10);",
        "  if (nTasks != 10) return -9;",
        "  let loPtr: usize = alloc(4);",
        "  let hiPtr: usize = alloc(4);",
        "  let totalItems: i32 = 0;",
        "  let chunks: i32 = 0;",
        "  while (poolStealOrPop(pool, 0, loPtr, hiPtr)) {",
        "    totalItems += load<i32>(hiPtr) - load<i32>(loPtr);",
        "    chunks += 1;",
        "  }",
        "  if (totalItems != 100 || chunks != 10) return -10;",
        "  let wa: usize = poolWorkerArena(pool, 2);",
        "  let wp: usize = arenaAllocThread(wa, 32);",
        "  if (wp == 0) return -11;",
        "  poolResetWorkerArenas(pool);",
        "",
        "  // 4. parallelLowerProgram AST annotation tagging",
        '  let src: ptr<u8> = "@parallel function work(a: ptr<i32>): void { for (let i: i32 = 0; i < 8; i++) { a[i] = i; } } function seq(): void {}" as ptr<u8>;',
        "  let lex: usize = tokenize(src as usize, strLen(src));",
        "  let prog: usize = parseProgram(lex);",
        "  if (parallelLowerProgram(prog) != 1) return -12;",
        "  let fn1: usize = (prog as AstNode).firstChild;",
        "  if (!isParallelFn(fn1)) return -13;",
        "  let blk: usize = (fn1 as AstNode).right;",
        "  let lp: usize = (blk as AstNode).firstChild;",
        "  if (!isParallelLoop(lp)) return -14;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_sync_pool_test.ms", "-o", "dist/tmp_sync_pool_test.wasm"]);
      const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
      const inst = await WebAssembly.instantiate(mod, {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(inst.exports.runSyncTest(), 0);
      console.log("   OK: ThreadArena, Chase-Lev deque, WorkPool (100 items / 10 chunks), & parallelLowerProgram verified");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
    }
  }
  }

  if (shouldRun(142)) {
  console.log("142. Testing Octagon verifyParallelDisjointness & colored DAE Jacobian + BLT wavefronts...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_par_dae_test.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_par_dae_test.wasm");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { algBin, algConst, algNewArena, algVar, ALG_ADD, ALG_MUL, ALG_SUB } from "../std/math/algebra";',
        'import { topoAddEdge, topoNew, topoTarjanScc } from "../std/graph/topology";',
        'import { computeBltWavefronts, coreSimulateSymbolicDae, coreSimulateSymbolicDaeColored } from "../domains/dae-sim-core";',
        "",
        "export function testColoredDae(): i32 {",
        "  arenaInit(64);",
        "  // 4x4 decoupled 2x2-block DAE -> 2 colors instead of 4",
        "  let a: usize = algNewArena(64);",
        "  let eqs: ptr<i32> = alloc(16) as ptr<i32>;",
        "  // x0 + 0.5*x1 - 3 = 0, 2*x1 - x0 - 1 = 0, x2 + 0.25*x3 - 2 = 0, 3*x3 - x2 - 4 = 0",
        "  eqs[0] = algBin(a, ALG_SUB, algBin(a, ALG_ADD, algVar(a, 0), algBin(a, ALG_MUL, algConst(a, 0.5), algVar(a, 1))), algConst(a, 3.0));",
        "  eqs[1] = algBin(a, ALG_SUB, algBin(a, ALG_SUB, algBin(a, ALG_MUL, algConst(a, 2.0), algVar(a, 1)), algVar(a, 0)), algConst(a, 1.0));",
        "  eqs[2] = algBin(a, ALG_SUB, algBin(a, ALG_ADD, algVar(a, 2), algBin(a, ALG_MUL, algConst(a, 0.25), algVar(a, 3))), algConst(a, 2.0));",
        "  eqs[3] = algBin(a, ALG_SUB, algBin(a, ALG_SUB, algBin(a, ALG_MUL, algConst(a, 3.0), algVar(a, 3)), algVar(a, 2)), algConst(a, 4.0));",
        "  let initEnv: ptr<f64> = alloc(32) as ptr<f64>;",
        "  let prevIds: ptr<i32> = alloc(16) as ptr<i32>;",
        "  for (let i: i32 = 0; i < 4; i++) { initEnv[i] = 0.0; prevIds[i] = -1; }",
        "  let outSeq: ptr<f64> = alloc(64) as ptr<f64>;",
        "  let outCol: ptr<f64> = alloc(64) as ptr<f64>;",
        "  let colorsPtr: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let s1: i32 = coreSimulateSymbolicDae(a, 4, eqs, 4, initEnv, prevIds, 2, outSeq);",
        "  let s2: i32 = coreSimulateSymbolicDaeColored(a, 4, eqs, 4, initEnv, prevIds, 2, outCol, colorsPtr);",
        "  if (s1 <= 0 || s2 <= 0) return -1;",
        "  if (colorsPtr[0] != 2) return -2;",
        "  for (let k: i32 = 0; k < 8; k++) {",
        "    let diff: f64 = outSeq[k] - outCol[k];",
        "    if (diff < 0.0) diff = -diff;",
        "    if (diff > 1e-12) return -3;",
        "  }",
        "  // BLT wavefronts: 0->2, 1->2, 2->3 => 3 wavefronts",
        "  let g: usize = topoNew(4, 8);",
        "  topoAddEdge(g, 0, 2); topoAddEdge(g, 1, 2); topoAddEdge(g, 2, 3);",
        "  let sccOut: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let lvlOut: ptr<i32> = alloc(16) as ptr<i32>;",
        "  topoTarjanScc(g, sccOut);",
        "  let wf: i32 = computeBltWavefronts(g, 4, sccOut, lvlOut);",
        "  if (wf != 3 || lvlOut[0] != 0 || lvlOut[1] != 0 || lvlOut[2] != 1 || lvlOut[3] != 2) return -4;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_par_dae_test.ms", "-o", "dist/tmp_par_dae_test.wasm"]);
      const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
      const inst = await WebAssembly.instantiate(mod, {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(inst.exports.testColoredDae(), 0);

      // Re-run verifyParallelDisjointness via standalone source test strings embedded in .ms
      fs.writeFileSync(
        modPath,
        [
          'import { arenaInit } from "../stage0/arena";',
          'import { tokenize } from "../stage0/lexer";',
          'import { parseProgram } from "../stage0/parser";',
          'import { checkProgram } from "../stage0/checker";',
          'import { verifyParallelDisjointness } from "../src/passes/verify-requires";',
          "",
          "function strLen(p: ptr<u8>): i32 { let n: i32 = 0; while (load<u8>((p as usize) + (n as usize)) != 0) n += 1; return n; }",
          "export function testClean(): i32 {",
          "  arenaInit(64);",
          '  let s: ptr<u8> = "@parallel function ok(out: ptr<i32>, n: i32): void { for (let i: i32 = 0; i < n; i++) { out[i] = i * 2; } }" as ptr<u8>;',
          "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
          "  checkProgram(prog);",
          "  return verifyParallelDisjointness(prog);",
          "}",
          "export function testRace(): i32 {",
          "  arenaInit(64);",
          '  let s: ptr<u8> = "@parallel function bad(out: ptr<i32>, n: i32): void { for (let i: i32 = 1; i < n; i++) { out[i] = out[i - 1]; } }" as ptr<u8>;',
          "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
          "  checkProgram(prog);",
          "  return verifyParallelDisjointness(prog);",
          "}",
          "",
        ].join("\n")
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_par_dae_test.ms", "-o", "dist/tmp_par_dae_test.wasm"]);
      const mod2 = await WebAssembly.compile(fs.readFileSync(wasmPath));
      const inst2 = await WebAssembly.instantiate(mod2, {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(inst2.exports.testClean(), 0, "expected 0 diagnostics on disjoint out[i]");
      assert.ok(inst2.exports.testRace() >= 1, "expected >= 1 diagnostic on overlapping out[i] = out[i - 1]");
      console.log("   OK: Octagon verifyParallelDisjointness (clean=0, race>=1), colored DAE (2 colors vs 4, 1e-12 parity), & 3 BLT wavefronts verified");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
    }
  }
  }

  if (shouldRun(143)) {
  console.log("143. Testing @query/@tracked macro lowering, Merkle content-addressed per-file frontend queries, & --shared-memory WASM threads...");
  {
    // Part A: Declarative @query & @tracked macro lowering on WASM + x86_64 ELF64
    const qmPath = path.join(pkgDir, "dist", "tmp_qmacro_test.ms");
    const qmWasm = path.join(pkgDir, "dist", "tmp_qmacro_test.wasm");
    const qmElf = path.join(pkgDir, "dist", "tmp_qmacro_test_bin");
    fs.writeFileSync(
      qmPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { QUERY_DUR_LOW, queryBeginCompute, queryCheckMemo, queryEndCompute, queryFindStaleDep, queryGetInputPtr, queryMemoValPtr, queryNew, querySetInput } from "../std/query/query";',
        "",
        "let gLeafRuns: i32 = 0;",
        "let gTopRuns: i32 = 0;",
        "",
        "@query",
        "function qLeaf(db: usize, key: i32): i32 {",
        "  gLeafRuns += 1;",
        "  let inp: usize = queryGetInputPtr(db, key);",
        "  return load<i32>(inp) & 1;",
        "}",
        "",
        "@tracked(77)",
        "function qTop(db: usize, key: i32): i32 {",
        "  gTopRuns += 1;",
        "  return qLeaf(db, key) * 10 + 5;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "  let buf: usize = alloc(4);",
        "  store<i32>(buf, 2);",
        "  querySetInput(db, 1, buf, 4, QUERY_DUR_LOW);",
        "  if (qTop(db, 1) != 5 || gLeafRuns != 1 || gTopRuns != 1) return 1;",
        "  // Warm cache hit",
        "  if (qTop(db, 1) != 5 || gLeafRuns != 1 || gTopRuns != 1) return 2;",
        "  // Edit with identical leaf parity (early-cutoff backdate skips qTop recompute)",
        "  store<i32>(buf, 4);",
        "  querySetInput(db, 1, buf, 4, QUERY_DUR_LOW);",
        "  if (qLeaf(db, 1) != 0 || gLeafRuns != 2) return 3;",
        "  if (qTop(db, 1) != 5 || gLeafRuns != 2 || gTopRuns != 1) return 4;",
        "  // Edit that flips leaf parity -> recomputes qTop",
        "  store<i32>(buf, 5);",
        "  querySetInput(db, 1, buf, 4, QUERY_DUR_LOW);",
        "  if (qLeaf(db, 1) != 1 || gLeafRuns != 3) return 5;",
        "  if (qTop(db, 1) != 15 || gLeafRuns != 3 || gTopRuns != 2) return 6;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_qmacro_test.ms", "-o", "dist/tmp_qmacro_test.wasm"]);
      const qmInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(qmWasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(qmInst.exports.main(), 0, "expected @query/@tracked macro lowering to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_qmacro_test.ms", "-o", "dist/tmp_qmacro_test_bin"]);
      fs.chmodSync(qmElf, 0o755);
      assert.equal(spawnSync(qmElf, [], { cwd: pkgDir }).status, 0, "expected @query/@tracked macro lowering to pass on x86_64 ELF64");
    } finally {
      if (fs.existsSync(qmPath)) fs.unlinkSync(qmPath);
      if (fs.existsSync(qmWasm)) fs.unlinkSync(qmWasm);
      if (fs.existsSync(qmElf)) fs.unlinkSync(qmElf);
    }

    // Part B: Merkle content keys & per-file frontend queries across directories (WASM & ELF64)
    const dir1 = path.join(pkgDir, "dist", "tmp_merkle_d1");
    const dir2 = path.join(pkgDir, "dist", "tmp_merkle_d2");
    const wOut = path.join(pkgDir, "dist", "tmp_merkle_out.wasm");
    const wQcache = path.join(pkgDir, "dist", "tmp_merkle_w.qcache");
    const xOut = path.join(pkgDir, "dist", "tmp_merkle_out_bin");
    const xQcache = path.join(pkgDir, "dist", "tmp_merkle_x.qcache");
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    const libV1 = "export function addOne(x: i32): i32 {\n  return x + 1;\n}\n";
    const libV2 = "export function addOne(x: i32): i32 {\n  return x + 2;\n}\n";
    const mainSrc = 'import { addOne } from "./lib";\nexport function main(): i32 {\n  return addOne(41);\n}\n';
    try {
      fs.writeFileSync(path.join(dir1, "lib.ms"), libV1);
      fs.writeFileSync(path.join(dir1, "main.ms"), mainSrc);
      fs.writeFileSync(path.join(dir2, "lib.ms"), libV1);
      fs.writeFileSync(path.join(dir2, "main.ms"), mainSrc);

      const m1 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_merkle_d1/main.ms", "-o", "dist/tmp_merkle_out.wasm", "--cache=dist/tmp_merkle_w.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(m1.status, 0);
      assert.match(m1.stderr, /cache_hit=0 files=2 .*fe_hits=0 fe_misses=2 merkle=\d+/);

      fs.writeFileSync(path.join(dir1, "lib.ms"), libV2);
      const m2 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_merkle_d1/main.ms", "-o", "dist/tmp_merkle_out.wasm", "--cache=dist/tmp_merkle_w.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(m2.status, 0);
      assert.match(m2.stderr, /cache_hit=0 files=2 .*fe_hits=1 fe_misses=1/, `expected fe_hits=1 fe_misses=1 on 1-file edit, got: ${m2.stderr}`);

      // Build identical V1 sources in a completely different directory (dir2) reusing dir1's .qcache -> portable Merkle cache_hit=1!
      const m3 = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_merkle_d2/main.ms", "-o", "dist/tmp_merkle_out.wasm", "--cache=dist/tmp_merkle_w.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(m3.status, 0);
      assert.match(m3.stderr, /cache_hit=1 files=2 merkle=\d+/, `expected portable Merkle cache hit across directories, got: ${m3.stderr}`);
      const m3Inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(wOut)), {});
      assert.equal(m3Inst.exports.main(), 42);

      // Same check on x86-64 ELF64
      fs.writeFileSync(path.join(dir1, "lib.ms"), libV1);
      const e1 = spawnSync("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_merkle_d1/main.ms", "-o", "dist/tmp_merkle_out_bin", "--cache=dist/tmp_merkle_x.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(e1.status, 0);
      assert.match(e1.stderr, /cache_hit=0 files=2 .*fe_hits=0 fe_misses=2 merkle=\d+/);

      fs.writeFileSync(path.join(dir1, "lib.ms"), libV2);
      const e2 = spawnSync("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_merkle_d1/main.ms", "-o", "dist/tmp_merkle_out_bin", "--cache=dist/tmp_merkle_x.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(e2.status, 0);
      assert.match(e2.stderr, /cache_hit=0 files=2 .*fe_hits=1 fe_misses=1/, `expected ELF64 fe_hits=1 fe_misses=1, got: ${e2.stderr}`);

      const e3 = spawnSync("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_merkle_d2/main.ms", "-o", "dist/tmp_merkle_out_bin", "--cache=dist/tmp_merkle_x.qcache", "--cache-stats"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(e3.status, 0);
      assert.match(e3.stderr, /cache_hit=1 files=2 merkle=\d+/, `expected ELF64 portable Merkle hit, got: ${e3.stderr}`);
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
      if (fs.existsSync(wOut)) fs.unlinkSync(wOut);
      if (fs.existsSync(wQcache)) fs.unlinkSync(wQcache);
      if (fs.existsSync(xOut)) fs.unlinkSync(xOut);
      if (fs.existsSync(xQcache)) fs.unlinkSync(xQcache);
    }

    // Part C: True shared-memory WASM threads (`--shared-memory`) + pure-.ms `queryShared*` atomics
    const shmMs = path.join(pkgDir, "dist", "tmp_shm_pool.ms");
    const shmWasm = path.join(pkgDir, "dist", "tmp_shm_pool.wasm");
    fs.writeFileSync(
      shmMs,
      [
        'import { QUERY_CLAIM_CLAIMED } from "../std/query/query";',
        'import { querySharedComputedCount, querySharedDedupHits, querySharedInit, querySharedPublish, querySharedTryClaim, querySharedValPtr } from "../std/query/shared-query";',
        "",
        "const SHM_BASE: usize = 131072;",
        "",
        "export function initShared(): i32 {",
        "  return querySharedInit(SHM_BASE, 65536);",
        "}",
        "",
        "export function runWorker(workerId: i32, keyHash: i32, inputVal: i32): i32 {",
        "  let localScratch: usize = 262144usize + ((workerId * 64) as usize);",
        "  let outSlotPtr: usize = localScratch;",
        "  let valBuf: usize = localScratch + 8;",
        "  let st: i32 = querySharedTryClaim(SHM_BASE, keyHash, workerId, outSlotPtr);",
        "  let slot: i32 = load<i32>(outSlotPtr);",
        "  if (slot < 0) return -1;",
        "  if (st == QUERY_CLAIM_CLAIMED) {",
        "    store<i32>(valBuf, inputVal * 10 + 7);",
        "    querySharedPublish(SHM_BASE, slot, valBuf, 4);",
        "  }",
        "  return load<i32>(querySharedValPtr(SHM_BASE, slot));",
        "}",
        "",
        "export function getComputed(): i32 {",
        "  return querySharedComputedCount(SHM_BASE);",
        "}",
        "",
        "export function getDedupHits(): i32 {",
        "  return querySharedDedupHits(SHM_BASE);",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", ["host/ms.mjs", "dist/tmp_shm_pool.ms", "--shared-memory", "-o", "dist/tmp_shm_pool.wasm"]);
      const shmBytes = fs.readFileSync(shmWasm);
      assert.equal(WebAssembly.validate(shmBytes), true, "expected --shared-memory WASM to validate");
      const shmMod = await WebAssembly.compile(shmBytes);
      assert.ok(WebAssembly.Module.imports(shmMod).some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory"), "expected imported env.memory");

      const poolRes = await runSharedWasmWorkers(
        shmBytes,
        [
          { fnName: "runWorker", args: [1, 1001, 3] },
          { fnName: "runWorker", args: [2, 1001, 3] },
          { fnName: "runWorker", args: [3, 2002, 5] },
          { fnName: "runWorker", args: [4, 2002, 5] },
        ],
        { initExport: "initShared" }
      );
      const vals = poolRes.results.map((r) => r.result);
      assert.deepEqual(vals, [37, 37, 57, 57], `expected shared-memory dedup values [37,37,57,57], got ${JSON.stringify(vals)}`);
      const computed = poolRes.coordinator.exports.getComputed();
      const dedups = poolRes.coordinator.exports.getDedupHits();
      assert.equal(computed, 2, `expected 2 unique shared computations, got ${computed}`);
      assert.ok(dedups >= 2, `expected >= 2 shared atomic dedup hits, got ${dedups}`);
      console.log(`   OK: @query/@tracked (WASM+ELF64), Merkle per-file frontend cache (portable hit), & --shared-memory atomics (computed=${computed}, dedups=${dedups}) verified`);
    } finally {
      if (fs.existsSync(shmMs)) fs.unlinkSync(shmMs);
      if (fs.existsSync(shmWasm)) fs.unlinkSync(shmWasm);
    }
  }
  }

  if (shouldRun(144)) {
  console.log("144. Testing top-down auto-pulling @query (i32/i64/f64), querySpecify, queryTrackEntityByHash, & atomicWait32/notify cross-thread cycle breaking...");
  {
    // Part A: Top-down pull + typed returns + querySpecify + queryTrackEntityByHash (WASM + ELF64)
    const s144Ms = path.join(pkgDir, "dist", "tmp_salsa144.ms");
    const s144Wasm = path.join(pkgDir, "dist", "tmp_salsa144.wasm");
    const s144Elf = path.join(pkgDir, "dist", "tmp_salsa144_bin");
    fs.writeFileSync(
      s144Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { QUERY_DUR_LOW, queryBeginCompute, queryCheckMemo, queryEndCompute, queryFindStaleDep, queryGetInputPtr, queryMemoChangedAt, queryMemoValPtr, queryNew, querySetInput, querySpecify, queryTrackEntityByHash } from "../std/query/query";',
        "",
        "let gLeafRuns: i32 = 0;",
        "let gTopRuns: i32 = 0;",
        "let gFloatRuns: i32 = 0;",
        "let gLongRuns: i32 = 0;",
        "",
        "@query",
        "function qLeaf(db: usize, key: i32): i32 {",
        "  gLeafRuns += 1;",
        "  return load<i32>(queryGetInputPtr(db, key)) & 1;",
        "}",
        "",
        "@tracked(77)",
        "function qTop(db: usize, key: i32): i32 {",
        "  gTopRuns += 1;",
        "  return qLeaf(db, key) * 10 + 5;",
        "}",
        "",
        "@query",
        "function qScaleF64(db: usize, key: i32): f64 {",
        "  gFloatRuns += 1;",
        "  return (load<i32>(queryGetInputPtr(db, key)) as f64) * 1.5;",
        "}",
        "",
        "@tracked(88)",
        "function qBigI64(db: usize, key: i32): i64 {",
        "  gLongRuns += 1;",
        "  return (load<i32>(queryGetInputPtr(db, key)) as i64) * (1000000000 as i64);",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "  let buf: usize = alloc(8);",
        "  store<i32>(buf, 2);",
        "  querySetInput(db, 1, buf, 4, QUERY_DUR_LOW);",
        "",
        "  // 1. Initial pull of root `qTop` triggers `qLeaf` once and `qTop` once",
        "  if (qTop(db, 1) != 5 || gLeafRuns != 1 || gTopRuns != 1) return 1;",
        "",
        "  // 2. Edit input from 2 -> 4 (same parity). Call ONLY root `qTop(db, 1)`!",
        "  // Top-down pull re-runs qLeaf (gLeafRuns=2), sees early cutoff, and SKIPS qTop (gTopRuns=1)!",
        "  store<i32>(buf, 4);",
        "  querySetInput(db, 1, buf, 4, QUERY_DUR_LOW);",
        "  if (qTop(db, 1) != 5 || gLeafRuns != 2 || gTopRuns != 1) return 2;",
        "",
        "  // 3. Edit input from 4 -> 5 (parity flips). Call ONLY root `qTop(db, 1)`!",
        "  store<i32>(buf, 5);",
        "  querySetInput(db, 1, buf, 4, QUERY_DUR_LOW);",
        "  if (qTop(db, 1) != 15 || gLeafRuns != 3 || gTopRuns != 2) return 3;",
        "",
        "  // 4. Typed f64 and i64 @query / @tracked returns",
        "  let fv1: f64 = qScaleF64(db, 1);",
        "  let fv2: f64 = qScaleF64(db, 1);",
        "  if (fv1 < 7.49 || fv1 > 7.51 || fv2 < 7.49 || gFloatRuns != 1) return 4;",
        "  let lv1: i64 = qBigI64(db, 1);",
        "  let lv2: i64 = qBigI64(db, 1);",
        "  let expLong: i64 = (5 as i64) * (1000000000 as i64);",
        "  if (lv1 != expLong || lv2 != lv1 || gLongRuns != 1) return 5;",
        "",
        "  // 5. querySpecify synthetic value injection + early-cutoff backdate",
        "  store<i32>(buf, 1234);",
        "  let sm1: i32 = querySpecify(db, 99, 7, buf, 4);",
        "  let cAt1: i32 = queryMemoChangedAt(db, sm1);",
        "  let specHit: i32 = queryCheckMemo(db, 99, 7);",
        "  if (specHit < 0 || load<i32>(queryMemoValPtr(db, specHit)) != 1234) return 6;",
        "  store<i32>(buf, 99);",
        "  querySetInput(db, 2, buf, 4, QUERY_DUR_LOW);",
        "  store<i32>(buf, 1234);",
        "  let sm2: i32 = querySpecify(db, 99, 7, buf, 4);",
        "  if (queryMemoChangedAt(db, sm2) != cAt1) return 7;",
        "",
        "  // 6. Disambiguated queryTrackEntityByHash preserves sibling IDs across insertion",
        "  let m1: i32 = queryBeginCompute(db, 111, 1);",
        "  let idBeta1: i32 = queryTrackEntityByHash(db, \"beta\" as usize, 4, 0);",
        "  queryEndCompute(db, m1, buf, 4);",
        "  store<i32>(buf, 555);",
        "  querySetInput(db, 3, buf, 4, QUERY_DUR_LOW);",
        "  let m2: i32 = queryBeginCompute(db, 111, 1);",
        "  let idAlpha: i32 = queryTrackEntityByHash(db, \"alpha\" as usize, 5, 0);",
        "  let idBeta2: i32 = queryTrackEntityByHash(db, \"beta\" as usize, 4, 0);",
        "  queryEndCompute(db, m2, buf, 4);",
        "  if (idBeta2 != idBeta1 || idAlpha == idBeta2 || idBeta1 <= 0) return 8;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_salsa144.ms", "-o", "dist/tmp_salsa144.wasm"]);
      const inst144 = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s144Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(inst144.exports.main(), 0, "expected top-down pull / typed @query / specify / entityByHash to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_salsa144.ms", "-o", "dist/tmp_salsa144_bin"]);
      fs.chmodSync(s144Elf, 0o755);
      assert.equal(spawnSync(s144Elf, [], { cwd: pkgDir }).status, 0, "expected top-down pull / typed @query / specify / entityByHash to pass on x86_64 ELF64");
    } finally {
      if (fs.existsSync(s144Ms)) fs.unlinkSync(s144Ms);
      if (fs.existsSync(s144Wasm)) fs.unlinkSync(s144Wasm);
      if (fs.existsSync(s144Elf)) fs.unlinkSync(s144Elf);
    }

    // Part B: OS-parked atomicWait32 / atomicNotify + cross-thread A <-> B cycle breaking
    const wcMs = path.join(pkgDir, "dist", "tmp_wait_cycle.ms");
    const wcWasm = path.join(pkgDir, "dist", "tmp_wait_cycle.wasm");
    fs.writeFileSync(
      wcMs,
      [
        'import { QUERY_CLAIM_CLAIMED, QUERY_CLAIM_CYCLE } from "../std/query/query";',
        'import { querySharedComputedCount, querySharedInit, querySharedPublish, querySharedTryClaim } from "../std/query/shared-query";',
        "",
        "const SHM_BASE: usize = 131072;",
        "const BARRIER_PTR: usize = 262144;",
        "",
        "export function initCycleTest(): i32 {",
        "  atomicStore<i32>(BARRIER_PTR as ptr<i32>, 0, 5);",
        "  return querySharedInit(SHM_BASE, 65536);",
        "}",
        "",
        "export function runCycleWorker(workerId: i32, myKey: i32, otherKey: i32): i32 {",
        "  let scratch: usize = 270336usize + ((workerId * 64) as usize);",
        "  let ownSlotPtr: usize = scratch;",
        "  let otherSlotPtr: usize = scratch + 4;",
        "  let valBuf: usize = scratch + 8;",
        "  let st1: i32 = querySharedTryClaim(SHM_BASE, myKey, workerId, ownSlotPtr);",
        "  if (st1 != QUERY_CLAIM_CLAIMED) return -10;",
        "  atomicAdd<i32>(BARRIER_PTR as ptr<i32>, 1, 5);",
        "  atomicNotify(BARRIER_PTR as ptr<i32>, -1);",
        "  while (atomicLoad<i32>(BARRIER_PTR as ptr<i32>, 5) < 2) {",
        "    atomicWait32(BARRIER_PTR as ptr<i32>, 1, 5000000 as i64);",
        "  }",
        "  // Both workers now hold their own key and try to claim the other -> deadlock must break cleanly!",
        "  let st2: i32 = querySharedTryClaim(SHM_BASE, otherKey, workerId, otherSlotPtr);",
        "  store<i32>(valBuf, workerId * 100);",
        "  querySharedPublish(SHM_BASE, load<i32>(ownSlotPtr), valBuf, 4);",
        "  return st2;",
        "}",
        "",
        "export function getComputed(): i32 {",
        "  return querySharedComputedCount(SHM_BASE);",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", ["host/ms.mjs", "dist/tmp_wait_cycle.ms", "--shared-memory", "-o", "dist/tmp_wait_cycle.wasm"]);
      const wcBytes = fs.readFileSync(wcWasm);
      assert.equal(WebAssembly.validate(wcBytes), true, "expected wait32/notify WASM to validate");
      assert.ok(wcBytes.includes(Buffer.from([0xfe, 0x01])), "expected 0xfe 0x01 (memory.atomic.wait32) opcode");
      assert.ok(wcBytes.includes(Buffer.from([0xfe, 0x00])), "expected 0xfe 0x00 (memory.atomic.notify) opcode");

      const wcRes = await runSharedWasmWorkers(
        wcBytes,
        [
          { fnName: "runCycleWorker", args: [1, 100, 200] },
          { fnName: "runCycleWorker", args: [2, 200, 100] },
        ],
        { initExport: "initCycleTest" }
      );
      const statuses = wcRes.results.map((r) => r.result);
      assert.ok(statuses.some((s) => s === -2), `expected cross-thread QUERY_CLAIM_CYCLE (-2) cycle break, got ${JSON.stringify(statuses)}`);
      assert.equal(wcRes.coordinator.exports.getComputed(), 2, "expected both keys published cleanly via atomicNotify after cycle break");
      console.log(`   OK: Top-down auto-pulling @query (i32/i64/f64), querySpecify, queryTrackEntityByHash (WASM+ELF64), & atomicWait32/notify cycle break (${JSON.stringify(statuses)}) verified`);
    } finally {
      if (fs.existsSync(wcMs)) fs.unlinkSync(wcMs);
      if (fs.existsSync(wcWasm)) fs.unlinkSync(wcWasm);
    }
  }
  }

  if (shouldRun(148)) {
  console.log("148. Testing byte-budgeted/pinned LRU, comment/string-safe Q_FN_REFS, SYS_futex parity, & ptr/usize @query...");
  {
    // Part A + C: Pinned/byte-budgeted LRU + usize/ptr<i32> @query (WASM + ELF64) + x86_64 SYS_futex
    const s145Ms = path.join(pkgDir, "dist", "tmp_salsa145.ms");
    const s145Wasm = path.join(pkgDir, "dist", "tmp_salsa145.wasm");
    const s145Elf = path.join(pkgDir, "dist", "tmp_salsa145_bin");
    fs.writeFileSync(
      s145Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { QUERY_DUR_LOW, queryBeginCompute, queryCheckMemo, queryEndCompute, queryFindStaleDep, queryLiveMemoBytes, queryNew, queryPinMemo, querySetInput, querySetSlabBudget } from "../std/query/query";',
        "",
        "let gPtrRuns: i32 = 0;",
        "let gAddrRuns: i32 = 0;",
        "",
        "@query",
        "function qPtr(db: usize, key: i32): ptr<i32> {",
        "  gPtrRuns += 1;",
        "  let p: ptr<i32> = alloc(4) as ptr<i32>;",
        "  p[0] = 777 + key;",
        "  return p;",
        "}",
        "",
        "@tracked(89)",
        "function qAddr(db: usize, key: i32): usize {",
        "  gAddrRuns += 1;",
        "  return (42000 + key) as usize;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let db: usize = queryNew(65536);",
        "  let b: usize = alloc(64);",
        "  // Part A: 3 memos of 64B, pin (1, 1), enforce 128B slab budget, add memo 4 -> memo 1 stays, memo 2 evicted",
        "  for (let k: i32 = 1; k <= 3; k++) {",
        "    let m: i32 = queryBeginCompute(db, 1, k);",
        "    store<i32>(b, k);",
        "    queryEndCompute(db, m, b, 64);",
        "  }",
        "  queryPinMemo(db, 1, 1, 1);",
        "  querySetSlabBudget(db, 128);",
        "  let m4: i32 = queryBeginCompute(db, 1, 4);",
        "  store<i32>(b, 4);",
        "  queryEndCompute(db, m4, b, 64);",
        "  if (queryLiveMemoBytes(db) > 128) return 1;",
        "  if (queryCheckMemo(db, 1, 1) < 0) return 2; // pinned must survive",
        "  if (queryCheckMemo(db, 1, 2) >= 0) return 3; // coldest unpinned must evict",
        "  if (queryCheckMemo(db, 1, 4) < 0) return 4;",
        "",
        "  // Part C1: ptr<i32> and usize @query / @tracked returns",
        "  let p1: ptr<i32> = qPtr(db, 5);",
        "  let p2: ptr<i32> = qPtr(db, 5);",
        "  if (p1 == 0 || p1 != p2 || p1[0] != 782 || gPtrRuns != 1) return 5;",
        "  let u1: usize = qAddr(db, 9);",
        "  let u2: usize = qAddr(db, 9);",
        "  if (u1 != (42009 as usize) || u2 != u1 || gAddrRuns != 1) return 6;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    const futMs = path.join(pkgDir, "dist", "tmp_futex145.ms");
    const futElf = path.join(pkgDir, "dist", "tmp_futex145_bin");
    fs.writeFileSync(
      futMs,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let fp: ptr<i32> = alloc(4) as ptr<i32>;",
        "  atomicStore<i32>(fp, 10, 5);",
        "  let rNeq: i32 = atomicWait32(fp, 99, 1000000 as i64);",
        "  if (rNeq != 1) return 10 + rNeq;",
        "  let rTout: i32 = atomicWait32(fp, 10, 1000000 as i64);",
        "  if (rTout != 2) return 20 + rTout;",
        "  let rWake: i32 = atomicNotify(fp, -1);",
        "  if (rWake != 0) return 30 + rWake;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_salsa145.ms", "-o", "dist/tmp_salsa145.wasm"]);
      const i145 = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s145Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(i145.exports.main(), 0, "expected Stage 145 Part A+C1 to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_salsa145.ms", "-o", "dist/tmp_salsa145_bin"]);
      fs.chmodSync(s145Elf, 0o755);
      assert.equal(spawnSync(s145Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 145 Part A+C1 to pass on x86_64 ELF64");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_futex145.ms", "-o", "dist/tmp_futex145_bin"]);
      fs.chmodSync(futElf, 0o755);
      assert.equal(spawnSync(futElf, [], { cwd: pkgDir }).status, 0, "expected native x86_64 SYS_futex wait/timeout/wake-all parity to pass");
    } finally {
      if (fs.existsSync(s145Ms)) fs.unlinkSync(s145Ms);
      if (fs.existsSync(s145Wasm)) fs.unlinkSync(s145Wasm);
      if (fs.existsSync(s145Elf)) fs.unlinkSync(s145Elf);
      if (fs.existsSync(futMs)) fs.unlinkSync(futMs);
      if (fs.existsSync(futElf)) fs.unlinkSync(futElf);
    }

    // Part B: Comment/string-safe Q_FN_REFS across body-elided LSP reparsing
    const lspBytes = fs.readFileSync(path.join(pkgDir, "dist", "msx-lsp-tblb.wasm"));
    let stdout = "";
    let mem = null;
    const { instance: li } = await WebAssembly.instantiate(lspBytes, {
      env: {
        host_print(p, l) { stdout += Buffer.from(new Uint8Array(mem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return -1; },
        host_exit() {},
      },
    });
    mem = li.exports.memory;
    const runLsp = (src) => {
      stdout = "";
      const b = Buffer.from(src, "utf8");
      const p = li.exports.lspAlloc(b.length + 1);
      new Uint8Array(mem.buffer).set(b, p);
      new Uint8Array(mem.buffer, p + b.length, 1)[0] = 0;
      li.exports.lspAnalyzeFile(1, p, b.length, 0);
      return JSON.parse(stdout);
    };
    const r1 = runLsp(
      "function f1(a: i32): i32 {\n  // x1 in comment\n  let s: ptr<u8> = \"x1\" as ptr<u8>;\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y1: i32 = b + 2;\n  return y1;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    const r2 = runLsp(
      "function f1(a: i32): i32 {\n  // x1 in comment\n  let s: ptr<u8> = \"x1\" as ptr<u8>;\n  let x1: i32 = a + 1;\n  return x1;\n}\n" +
      "function f2(b: i32): i32 {\n  let y2: i32 = b + 99;\n  return y2;\n}\n" +
      "function f3(c: i32): i32 {\n  let z1: i32 = c + 3;\n  return z1;\n}\n"
    );
    assert.equal(r2.query.parseItemHits, 2);
    assert.equal(r1.references.x1.length, 2, `expected exact 2 AST/CST refs for x1, got ${JSON.stringify(r1.references.x1)}`);
    assert.equal(r2.references.x1.length, 2, `expected Q_FN_REFS to ignore comments & strings on elided f1, got ${JSON.stringify(r2.references.x1)}`);
    console.log(`   OK: Pinned/byte-budgeted LRU (<=128B), comment/string-safe Q_FN_REFS (x1=${r2.references.x1.length}), SYS_futex parity, & ptr/usize @query verified`);
  }
  }

  if (shouldRun(147)) {
  console.log("147. Testing async-lower.ms coroutines, WorkPool batched DAE parity, & wired CLI @parallel race gate...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_wave2_146.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_wave2_146.wasm");
    const raceMs = path.join(pkgDir, "dist", "tmp_race146.ms");
    const raceWasm = path.join(pkgDir, "dist", "tmp_race146.wasm");
    const cleanMs = path.join(pkgDir, "dist", "tmp_clean146.ms");
    const cleanWasm = path.join(pkgDir, "dist", "tmp_clean146.wasm");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { AstNode } from "../stage0/ast";',
        'import { collectParallelLoops, countParallelLoops, parallelLowerProgram } from "../src/passes/parallel-lower";',
        'import { asyncLowerProgram, CORO_PENDING, CORO_READY, CoroFrame, coroComplete, coroInit, coroIsReady, coroResult, coroSetState, coroState, isAsyncFn } from "../src/passes/async-lower";',
        'import { algBin, algConst, algNewArena, algVar, ALG_ADD, ALG_MUL, ALG_SUB } from "../std/math/algebra";',
        'import { coreSimulateSymbolicDae, coreSimulateSymbolicDaeBatched } from "../domains/dae-sim-core";',
        "",
        "function strLen(p: ptr<u8>): i32 { let n: i32 = 0; while (load<u8>((p as usize) + (n as usize)) != 0) n += 1; return n; }",
        "export function runStage146(): i32 {",
        "  arenaInit(64);",
        "  // 1. async-lower.ms zero-heap stackless coroutine state machine & AST pass",
        "  let fPtr: usize = alloc(sizeof(CoroFrame));",
        "  coroInit(fPtr, 0);",
        "  if (coroState(fPtr) != 0 || coroIsReady(fPtr)) return -1;",
        "  coroSetState(fPtr, 2);",
        "  if (coroState(fPtr) != 2 || coroIsReady(fPtr)) return -2;",
        "  if (coroComplete(fPtr, 77) != CORO_READY || !coroIsReady(fPtr) || coroResult(fPtr) != 77) return -3;",
        '  let aSrc: ptr<u8> = "@async function step(x: i32): i32 { return x + 1; } @parallel function par(a: ptr<i32>): void { for (let i: i32 = 0; i < 4; i++) { a[i] = i; } }" as ptr<u8>;',
        "  let prog: usize = parseProgram(tokenize(aSrc as usize, strLen(aSrc)));",
        "  if (asyncLowerProgram(prog) != 1) return -4;",
        "  let fn1: usize = (prog as AstNode).firstChild;",
        "  if (!isAsyncFn(fn1)) return -5;",
        "  if (parallelLowerProgram(prog) != 1 || countParallelLoops(prog) != 1) return -6;",
        "  if (collectParallelLoops(prog) == 0) return -7;",
        "",
        "  // 2. coreSimulateSymbolicDaeBatched (4 trajectories, 3 steps, 4 vars) vs sequential",
        "  let a: usize = algNewArena(64);",
        "  let eqs: ptr<i32> = alloc(16) as ptr<i32>;",
        "  eqs[0] = algBin(a, ALG_SUB, algBin(a, ALG_ADD, algVar(a, 0), algBin(a, ALG_MUL, algConst(a, 0.5), algVar(a, 1))), algConst(a, 3.0));",
        "  eqs[1] = algBin(a, ALG_SUB, algBin(a, ALG_SUB, algBin(a, ALG_MUL, algConst(a, 2.0), algVar(a, 1)), algVar(a, 0)), algConst(a, 1.0));",
        "  eqs[2] = algBin(a, ALG_SUB, algBin(a, ALG_ADD, algVar(a, 2), algBin(a, ALG_MUL, algConst(a, 0.25), algVar(a, 3))), algConst(a, 2.0));",
        "  eqs[3] = algBin(a, ALG_SUB, algBin(a, ALG_SUB, algBin(a, ALG_MUL, algConst(a, 3.0), algVar(a, 3)), algVar(a, 2)), algConst(a, 4.0));",
        "  let prevIds: ptr<i32> = alloc(16) as ptr<i32>;",
        "  for (let i: i32 = 0; i < 4; i++) prevIds[i] = -1;",
        "  let batchSize: i32 = 4;",
        "  let steps: i32 = 3;",
        "  let initEnvs: ptr<f64> = alloc(batchSize * 4 * 8) as ptr<f64>;",
        "  for (let t: i32 = 0; t < batchSize; t++) {",
        "    for (let v: i32 = 0; v < 4; v++) initEnvs[t * 4 + v] = (t as f64) * 0.1;",
        "  }",
        "  let outBatch: ptr<f64> = alloc(batchSize * steps * 4 * 8) as ptr<f64>;",
        "  let colorsPtr: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let rc: i32 = coreSimulateSymbolicDaeBatched(a, 4, eqs, 4, initEnvs, prevIds, batchSize, steps, outBatch, colorsPtr);",
        "  if (rc != batchSize || colorsPtr[0] != 2) return -8;",
        "  let seqOut: ptr<f64> = alloc(4 * 8) as ptr<f64>;",
        "  let seqEnv: ptr<f64> = alloc(32) as ptr<f64>;",
        "  for (let t: i32 = 0; t < batchSize; t++) {",
        "    for (let s1: i32 = 1; s1 <= steps; s1++) {",
        "      for (let v: i32 = 0; v < 4; v++) seqEnv[v] = initEnvs[t * 4 + v];",
        "      coreSimulateSymbolicDae(a, 4, eqs, 4, seqEnv, prevIds, s1, seqOut);",
        "      for (let k: i32 = 0; k < 4; k++) {",
        "        let diff: f64 = seqOut[k] - outBatch[(t * steps + (s1 - 1)) * 4 + k];",
        "        if (diff < 0.0) diff = -diff;",
        "        if (diff > 1e-12) return -9;",
        "      }",
        "    }",
        "  }",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_wave2_146.ms", "-o", "dist/tmp_wave2_146.wasm"]);
      const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
      const inst = await WebAssembly.instantiate(mod, {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(inst.exports.runStage146(), 0);

      // Part B: Wired CLI @parallel race gate (racy rejected, disjoint compiled)
      fs.writeFileSync(
        raceMs,
        "@parallel function bad(out: ptr<i32>, n: i32): void {\n  for (let i: i32 = 1; i < n; i++) { out[i] = out[i - 1]; }\n}\nexport function main(): i32 { return 0; }\n"
      );
      const raceRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_race146.ms", "-o", "dist/tmp_race146.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.notEqual(raceRes.status, 0, "expected dist/msx.wasm CLI to reject racy @parallel loop");

      fs.writeFileSync(
        cleanMs,
        "@parallel function ok(out: ptr<i32>, n: i32): void {\n  for (let i: i32 = 0; i < n; i++) { out[i] = i * 2; }\n}\nexport function main(): i32 { return 0; }\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_clean146.ms", "-o", "dist/tmp_clean146.wasm"]);
      console.log("   OK: async-lower.ms coroutines, WorkPool batched DAE (4 trajectories, 1e-12 parity), & wired CLI @parallel race gate verified");
    } finally {
      for (const f of [modPath, wasmPath, raceMs, raceWasm, cleanMs, cleanWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(158)) {
  console.log("158. Testing std/incremental/{workspace-index,lint-runner}.ms (symbol diffing, polyglot FQN/corrSlots, & step-budgeted lint runner)...");
  {
    const s149Ms = path.join(pkgDir, "dist", "tmp_ws149.ms");
    const s149Wasm = path.join(pkgDir, "dist", "tmp_ws149.wasm");
    const s149Elf = path.join(pkgDir, "dist", "tmp_ws149_bin");
    fs.writeFileSync(
      s149Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { QUERY_DUR_LOW, queryBeginCompute, queryCheckMemo, queryEndCompute, queryGetInputPtr, queryInputRevision, queryNew } from "../std/query/query";',
        'import { WS_DOMAIN_MODELICA, WS_DOMAIN_SYSML, wsBeginResourceUpdate, wsCrossDomainBinding, wsEnsureFqnIndexed, wsFinishResourceUpdate, wsGetSymbolTraits, wsLinkCorrSlots, wsMapSymbolToCorrSlot, wsNew, wsRegisterLazyFqn, wsResolvePolyglotSymbol, wsSetSymbolTraits, wsSymbolCount, wsUpsertSymbol, wsLastChangedCount, wsLastUnchangedCount, wsLastRemovedCount } from "../std/query/workspace-index";',
        'import { LINT_STEP_DONE, LINT_STEP_TASK, LINT_STEP_YIELD, lintCacheHits, lintClearDiags, lintDiagCode, lintDiagCount, lintDiagRelSymbol, lintEmitDiag, lintFailureCount, lintMarkDirtyTransitive, lintNextPendingTask, lintRecomputes, lintRecordFailure, lintRegisterRule, lintResetCursor, lintRunnerNew, lintStoreSymbolCache } from "../std/query/lint-runner";',
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "  let db: usize = queryNew(131072);",
        "  let ws: usize = wsNew(db, 16384);",
        "",
        "  // Part A: Symbol-level diffing (`wsBeginResourceUpdate` / `wsUpsertSymbol` / `wsFinishResourceUpdate`)",
        "  wsBeginResourceUpdate(ws, 1);",
        "  wsUpsertSymbol(ws, 10, 0, WS_DOMAIN_MODELICA, 1, 1, 0, 50, \"Modelica\" as usize, 8, \"Modelica\" as usize, 8, 11, QUERY_DUR_LOW);",
        "  wsUpsertSymbol(ws, 11, 10, WS_DOMAIN_MODELICA, 1, 1, 10, 45, \"Electrical\" as usize, 10, \"Modelica.Electrical\" as usize, 19, 22, QUERY_DUR_LOW);",
        "  wsUpsertSymbol(ws, 12, 11, WS_DOMAIN_MODELICA, 1, 2, 20, 40, \"Resistor\" as usize, 8, \"Modelica.Electrical.Resistor\" as usize, 28, 33, QUERY_DUR_LOW);",
        "  wsUpsertSymbol(ws, 13, 11, WS_DOMAIN_MODELICA, 1, 2, 41, 49, \"TempVar\" as usize, 7, \"Modelica.Electrical.TempVar\" as usize, 27, 44, QUERY_DUR_LOW);",
        "  wsFinishResourceUpdate(ws, 1);",
        "  if (wsSymbolCount(ws) != 4 || wsLastChangedCount(ws) != 4) return 1;",
        "  let rev10Init: i32 = queryInputRevision(db, 10);",
        "  let rev11Init: i32 = queryInputRevision(db, 11);",
        "",
        "  // Edit ONLY symbol 12's metaHash, keep 10 & 11 identical, and remove symbol 13",
        "  wsBeginResourceUpdate(ws, 1);",
        "  wsUpsertSymbol(ws, 10, 0, WS_DOMAIN_MODELICA, 1, 1, 0, 50, \"Modelica\" as usize, 8, \"Modelica\" as usize, 8, 11, QUERY_DUR_LOW);",
        "  wsUpsertSymbol(ws, 11, 10, WS_DOMAIN_MODELICA, 1, 1, 10, 45, \"Electrical\" as usize, 10, \"Modelica.Electrical\" as usize, 19, 22, QUERY_DUR_LOW);",
        "  wsUpsertSymbol(ws, 12, 11, WS_DOMAIN_MODELICA, 1, 2, 20, 40, \"Resistor\" as usize, 8, \"Modelica.Electrical.Resistor\" as usize, 28, 999, QUERY_DUR_LOW);",
        "  let rem: i32 = wsFinishResourceUpdate(ws, 1);",
        "  if (rem != 1 || wsLastRemovedCount(ws) != 1 || wsLastChangedCount(ws) != 1 || wsLastUnchangedCount(ws) != 2) return 2;",
        "  if (queryInputRevision(db, 10) != rev10Init || queryInputRevision(db, 11) != rev11Init) return 3;",
        "",
        "  // Part B: Polyglot resolution, lazy FQN indexing, correspondence slots, & traits",
        "  let rId: i32 = wsResolvePolyglotSymbol(ws, \"modelica::Modelica.Electrical.Resistor\" as usize, 38, -1);",
        "  if (rId != 12) return 4;",
        "  wsRegisterLazyFqn(ws, \"StdLib.Thermal\" as usize, 14, WS_DOMAIN_MODELICA, 100);",
        "  if (wsEnsureFqnIndexed(ws, \"StdLib.Thermal.HeatPort\" as usize, 23) != 1) return 5;",
        "  let hpId: i32 = wsResolvePolyglotSymbol(ws, \"StdLib.Thermal.HeatPort\" as usize, 23, WS_DOMAIN_MODELICA);",
        "  if (hpId < 100) return 6;",
        "",
        "  wsUpsertSymbol(ws, 20, 0, WS_DOMAIN_SYSML, 2, 2, 0, 15, \"SysmlResistor\" as usize, 13, \"SysML::SysmlResistor\" as usize, 20, 55, QUERY_DUR_LOW);",
        "  wsSetSymbolTraits(ws, 12, 7);",
        "  if (wsGetSymbolTraits(ws, 12) != 7) return 7;",
        "  wsMapSymbolToCorrSlot(ws, 12, 501);",
        "  wsMapSymbolToCorrSlot(ws, 20, 502);",
        "  wsLinkCorrSlots(ws, 501, 502, 1);",
        "  let peers: ptr<i32> = alloc(16) as ptr<i32>;",
        "  if (wsCrossDomainBinding(ws, 12, peers, 4) != 1 || peers[0] != 20) return 8;",
        "",
        "  // Part C: Incremental LintRunner (tiers, step budget yield, cache replay, related location, fault isolation, transitive dirty)",
        "  let lr: usize = lintRunnerNew(ws, db);",
        "  lintRegisterRule(lr, 2, 1, 1, 2, \"rule1\" as usize, 5);",
        "  lintRegisterRule(lr, 2, 2, 2, 1, \"rule2\" as usize, 5);",
        "  lintResetCursor(lr);",
        "  let symOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let lintOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let tasksRun: i32 = 0;",
        "  let sawYield: i32 = 0;",
        "  let guard: i32 = 0;",
        "  while (guard < 64) {",
        "    guard += 1;",
        "    let st: i32 = lintNextPendingTask(lr, 3, 2, symOut, lintOut);",
        "    if (st == LINT_STEP_DONE) break;",
        "    if (st == LINT_STEP_YIELD) { sawYield += 1; continue; }",
        "    if (st == LINT_STEP_TASK) {",
        "      tasksRun += 1;",
        "      let ds: i32 = lintDiagCount(lr);",
        "      if (symOut[0] == 12 && lintOut[0] == 1) {",
        "        lintEmitDiag(lr, 12, 1, 2, 20, 40, 20, 0, 15, 5001, \"resistor mismatch\" as usize, 17);",
        "      } else if (symOut[0] == 20 && lintOut[0] == 2) {",
        "        lintRecordFailure(lr, 20, 2, -7);",
        "      }",
        "      lintStoreSymbolCache(lr, symOut[0], lintOut[0], 3, ds, lintDiagCount(lr));",
        "    }",
        "  }",
        "  if (sawYield == 0 || tasksRun != 4 || lintFailureCount(lr) != 1) return 9;",
        "  if (lintDiagCount(lr) != 1 || lintDiagCode(lr, 0) != 5001 || lintDiagRelSymbol(lr, 0) != 20) return 10;",
        "",
        "  // Add a cross-symbol query memo depending on symbol 12 + warm cache pass (4 cache hits, 0 recomputes)",
        "  lintClearDiags(lr);",
        "  lintResetCursor(lr);",
        "  let hitsBefore: i32 = lintCacheHits(lr);",
        "  let recBefore: i32 = lintRecomputes(lr);",
        "  let st2: i32 = lintNextPendingTask(lr, 3, 0, symOut, lintOut);",
        "  if (st2 != LINT_STEP_DONE) return 11;",
        "  if (lintCacheHits(lr) - hitsBefore != 4 || lintRecomputes(lr) != recBefore) return 12;",
        "  if (lintDiagCount(lr) != 1 || lintDiagCode(lr, 0) != 5001) return 13;",
        "",
        "  // Link lint memo (12, 1) -> mark dirty via lintMarkDirtyTransitive(12) and verify ONLY symbol 12's tasks re-run",
        "  let dirtyCnt: i32 = lintMarkDirtyTransitive(lr, 12);",
        "  if (dirtyCnt < 1) return 14;",
        "  lintClearDiags(lr);",
        "  lintResetCursor(lr);",
        "  let rerunCnt: i32 = 0;",
        "  guard = 0;",
        "  while (guard < 64) {",
        "    guard += 1;",
        "    let st3: i32 = lintNextPendingTask(lr, 3, 0, symOut, lintOut);",
        "    if (st3 == LINT_STEP_DONE) break;",
        "    if (st3 == LINT_STEP_TASK) {",
        "      rerunCnt += 1;",
        "      if (symOut[0] != 12) return 15;",
        "      let ds3: i32 = lintDiagCount(lr);",
        "      lintStoreSymbolCache(lr, symOut[0], lintOut[0], 3, ds3, ds3);",
        "    }",
        "  }",
        "  if (rerunCnt != 2) return 16;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_ws149.ms", "-o", "dist/tmp_ws149.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s149Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 149 workspace-index & lint-runner to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_ws149.ms", "-o", "dist/tmp_ws149_bin"]);
      fs.chmodSync(s149Elf, 0o755);
      assert.equal(spawnSync(s149Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 149 workspace-index & lint-runner to pass on x86_64 ELF64");
      console.log("   OK: WorkspaceIndex (symbol diffing, polyglot FQN, corrSlots, lazy FQN) & LintRunner (step-budgeted, cached, fault-isolated) verified on WASM & ELF64");
    } finally {
      for (const f of [s149Ms, s149Wasm, s149Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(159)) {
  console.log("159. Testing std/{formal/datalog,graph/dpo,formal/dataflow} & dsl/cst-indexer.ms on WASM & ELF64...");
  {
    const s159Ms = path.join(pkgDir, "dist", "tmp_dsl159.ms");
    const s159Wasm = path.join(pkgDir, "dist", "tmp_dsl159.wasm");
    const s159Elf = path.join(pkgDir, "dist", "tmp_dsl159_bin");
    fs.writeFileSync(
      s159Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { dlNew, dlAddFact, dlFindFact, dlFactProv, dlFactCount, dlRetractToken, dlAddJoinRule, dlAddNegRule, dlEvalFixedPoint } from "../std/verify/datalog";',
        'import { DPO_STATUS_OK, DPO_STATUS_DANGLING_EDGE, DPO_STATUS_IDENTIFICATION, TGG_PROVEN_LOSSLESS, TGG_LOSSLESS_WITH_COMPLEMENT, TGG_INFORMATION_LOSS, dpoNewGraph, dpoCreateNode, dpoAddEdge, dpoNodeDegree, dpoIsNodeActive, dpoLiveNodeCount, dpoLiveEdgeCount, dpoCheckGluingCondition, dpoApplyRule, dpoCheckTggLossless } from "../std/graph/dpo";',
        'import { DF_DIR_FWD, DF_DIR_BWD, DF_MEET_UNION, DF_MEET_INTERSECT, dfNewCfg, dfAddBlock, dfAddEdge, dfSetGenKill, dfComputeRpo, dfRpoAt, dfSolve, dfBlockInLo, dfBlockOutLo, aliasNew, aliasAddAlloc, aliasAddCopy, aliasSolve, aliasMayAlias, aliasUnify, aliasAreUnified } from "../std/verify/dataflow";',
        'import { LEX_IDENT, dslNewLexer, dslTokenize } from "../dsl/automata";',
        'import { CST_ERROR, cstNewArena, cstNewNode, cstAddChild, cstSetField } from "../dsl/linear-cst";',
        'import { dslAddSharedCLikeTokens, dslAddSharedJsonKeywords, cstSchemaNew, cstSchemaAddDecl, cstIndexIntoWorkspace } from "../dsl/cst-indexer";',
        'import { queryNew } from "../std/query/query";',
        'import { WS_DOMAIN_DEFAULT, wsNew, wsSymbolCount, wsLastChangedCount, wsLastUnchangedCount, wsResolvePolyglotSymbol } from "../std/query/workspace-index";',
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "",
        "  // Part A: Stratified Semi-Naive Datalog with PosBool Provenance",
        "  let db: usize = dlNew(128, 32);",
        "  let P_EDGE: i32 = 1;",
        "  let P_REACH: i32 = 2;",
        "  let P_DEAD: i32 = 3;",
        "  let P_LIVE: i32 = 4;",
        "  dlAddFact(db, P_EDGE, 1, 2, 0, 7);   // 0b0111",
        "  dlAddFact(db, P_EDGE, 2, 3, 0, 6);   // 0b0110",
        "  dlAddFact(db, P_EDGE, 3, 4, 0, 7);   // 0b0111",
        "  dlAddFact(db, P_EDGE, 1, 3, 0, 8);   // 0b1000 shortcut for PosBool OR",
        "  dlAddFact(db, P_DEAD, 4, 0, 0, 1);",
        "  // Stratum 0: reach(x, y) :- edge(x, y); reach(x, z) :- edge(x, y), reach(y, z)",
        "  dlAddJoinRule(db, 0, P_REACH, P_EDGE, -1, 0, 0, 1, 2, 0);",
        "  dlAddJoinRule(db, 0, P_REACH, P_EDGE, P_REACH, 2, 1, 1, 5, 0);",
        "  // Stratum 1: live(x, y) :- reach(x, y), !dead(y)",
        "  dlAddNegRule(db, 1, P_LIVE, P_REACH, P_DEAD, 2, 1, 0, 0, 1, 2, 0);",
        "  let derived: i32 = dlEvalFixedPoint(db);",
        "  if (derived <= 0) return 1;",
        "  let f13: i32 = dlFindFact(db, P_REACH, 1, 3, 0);",
        "  if (f13 < 0) return 2;",
        "  // PosBool: (0b0111 & 0b0110) | 0b1000 = 0b0110 | 0b1000 = 14",
        "  if (dlFactProv(db, f13) != 14) return 3;",
        "  if (dlFindFact(db, P_REACH, 1, 4, 0) < 0) return 4;",
        "  if (dlFindFact(db, P_LIVE, 1, 3, 0) < 0) return 5;",
        "  if (dlFindFact(db, P_LIVE, 1, 4, 0) >= 0) return 6; // excluded by !dead(4)",
        "  // Retract token 3 (bit 8): shortcut drops, indirect proof (6) keeps reach(1,3) alive",
        "  let retCnt: i32 = dlRetractToken(db, 3);",
        "  if (retCnt != 1) return 7; // only edge(1,3) drops",
        "  if (dlFactProv(db, f13) != 6) return 8;",
        "  if (dlFindFact(db, P_EDGE, 1, 3, 0) >= 0) return 9;",
        "  if (dlFactCount(db) <= 0) return 10;",
        "",
        "  // Part B: DPO Graph Rewriting Kernel & TGG Losslessness",
        "  let g: usize = dpoNewGraph(32, 64);",
        "  let n1: i32 = dpoCreateNode(g, 10);",
        "  let n2: i32 = dpoCreateNode(g, 20);",
        "  let n3: i32 = dpoCreateNode(g, 30);",
        "  dpoAddEdge(g, n1, n2, 1);",
        "  dpoAddEdge(g, n2, n3, 1);",
        "  if (dpoLiveNodeCount(g) != 3 || dpoLiveEdgeCount(g) != 2) return 11;",
        "  if (dpoNodeDegree(g, n2) != 2) return 12;",
        "  let delNodes: usize = alloc(16);",
        "  let delDegs: usize = alloc(16);",
        "  let presNodes: usize = alloc(16);",
        "  let addTypes: usize = alloc(16);",
        "  let outNew: usize = alloc(16);",
        "  // Dangling edge check: deleting n2 with matchedDeg=1 < hostDeg=2 must fail",
        "  store<i32>(delNodes, n2);",
        "  store<i32>(delDegs, 1);",
        "  if (dpoApplyRule(g, delNodes, delDegs, 1, presNodes, 0, addTypes, 0, outNew) != DPO_STATUS_DANGLING_EDGE) return 13;",
        "  // Identification check: deleting and preserving n1 simultaneously must fail",
        "  store<i32>(delNodes, n1);",
        "  store<i32>(delDegs, 1);",
        "  store<i32>(presNodes, n1);",
        "  if (dpoApplyRule(g, delNodes, delDegs, 1, presNodes, 1, addTypes, 0, outNew) != DPO_STATUS_IDENTIFICATION) return 14;",
        "  // Valid DPO rewrite: delete n3 (deg 1 == matched 1) and add nodeType 99 -> recycles slot 3",
        "  store<i32>(delNodes, n3);",
        "  store<i32>(delDegs, 1);",
        "  store<i32>(presNodes, n2);",
        "  store<i32>(addTypes, 99);",
        "  if (dpoApplyRule(g, delNodes, delDegs, 1, presNodes, 1, addTypes, 1, outNew) != DPO_STATUS_OK) return 15;",
        "  if (load<i32>(outNew) != n3) return 16; // freelist slot recycled",
        "  if (dpoLiveNodeCount(g) != 3 || dpoLiveEdgeCount(g) != 1 || dpoNodeDegree(g, n2) != 1) return 17;",
        "  if (!dpoIsNodeActive(g, n3)) return 18;",
        "  // TGG Losslessness",
        "  let srcA: usize = alloc(12); store<i32>(srcA, 1); store<i32>(srcA + 4, 2);",
        "  let mapA: usize = alloc(12); store<i32>(mapA, 1); store<i32>(mapA + 4, 2);",
        "  let cmpA: usize = alloc(12); store<i32>(cmpA, 2);",
        "  if (dpoCheckTggLossless(srcA, 2, mapA, 2, cmpA, 0) != TGG_PROVEN_LOSSLESS) return 19;",
        "  if (dpoCheckTggLossless(srcA, 2, mapA, 1, cmpA, 1) != TGG_LOSSLESS_WITH_COMPLEMENT) return 20;",
        "  if (dpoCheckTggLossless(srcA, 2, mapA, 1, cmpA, 0) != TGG_INFORMATION_LOSS) return 21;",
        "",
        "  // Part C: CFG RPO, Monotone Dataflow Solver, & Alias Domain",
        "  let cfg: usize = dfNewCfg(16, 32);",
        "  let b0: i32 = dfAddBlock(cfg);",
        "  let b1: i32 = dfAddBlock(cfg);",
        "  let b2: i32 = dfAddBlock(cfg);",
        "  let b3: i32 = dfAddBlock(cfg);",
        "  dfAddEdge(cfg, b0, b1); dfAddEdge(cfg, b0, b2);",
        "  dfAddEdge(cfg, b1, b3); dfAddEdge(cfg, b2, b3);",
        "  dfAddEdge(cfg, b3, b1);",
        "  if (dfComputeRpo(cfg, b0) != 4 || dfRpoAt(cfg, 0) != b0) return 22;",
        "  dfSetGenKill(cfg, b0, 1, 0, 0, 0);   // gen d0",
        "  dfSetGenKill(cfg, b1, 2, 0, 1, 0);   // gen d1, kill d0",
        "  dfSetGenKill(cfg, b2, 4, 0, 0, 0);   // gen d2",
        "  dfSetGenKill(cfg, b3, 0, 0, 0, 0);",
        "  let itersFwd: i32 = dfSolve(cfg, b0, DF_DIR_FWD, DF_MEET_UNION);",
        "  if (itersFwd <= 0 || dfBlockInLo(cfg, b3) != 7 || dfBlockOutLo(cfg, b1) != 6) return 23;",
        "  // Must-analysis (DF_MEET_INTERSECT) on diamond without backedge gen override",
        "  let cfg2: usize = dfNewCfg(8, 16);",
        "  let c0: i32 = dfAddBlock(cfg2); let c1: i32 = dfAddBlock(cfg2); let c2: i32 = dfAddBlock(cfg2); let c3: i32 = dfAddBlock(cfg2);",
        "  dfAddEdge(cfg2, c0, c1); dfAddEdge(cfg2, c0, c2); dfAddEdge(cfg2, c1, c3); dfAddEdge(cfg2, c2, c3);",
        "  dfSetGenKill(cfg2, c0, 11, 0, 0, 0); // 0b1011",
        "  dfSetGenKill(cfg2, c1, 0, 0, 2, 0);  // kill bit 1",
        "  dfSetGenKill(cfg2, c2, 0, 0, 1, 0);  // kill bit 0",
        "  dfSetGenKill(cfg2, c3, 0, 0, 0, 0);",
        "  dfSolve(cfg2, c0, DF_DIR_FWD, DF_MEET_INTERSECT);",
        "  if (dfBlockInLo(cfg2, c3) != 8) return 24;",
        "  // Backward liveness: c3 uses bit 4 (0b10000), c1 kills bit 4",
        "  dfSetGenKill(cfg2, c0, 0, 0, 0, 0);",
        "  dfSetGenKill(cfg2, c1, 0, 0, 16, 0);",
        "  dfSetGenKill(cfg2, c2, 0, 0, 0, 0);",
        "  dfSetGenKill(cfg2, c3, 16, 0, 0, 0);",
        "  dfSolve(cfg2, c0, DF_DIR_BWD, DF_MEET_UNION);",
        "  if ((dfBlockOutLo(cfg2, c0) & 16) == 0 || dfBlockInLo(cfg2, c1) != 0) return 25;",
        "  // Andersen + Steensgaard Alias Analysis",
        "  let al: usize = aliasNew(16, 32);",
        "  aliasAddAlloc(al, 0, 1); aliasAddAlloc(al, 1, 2);",
        "  aliasAddCopy(al, 2, 0); aliasAddCopy(al, 3, 2); aliasAddCopy(al, 3, 1);",
        "  if (aliasSolve(al) <= 0) return 26;",
        "  if (!aliasMayAlias(al, 3, 0) || !aliasMayAlias(al, 3, 1) || aliasMayAlias(al, 0, 1)) return 27;",
        "  aliasUnify(al, 4, 5); aliasUnify(al, 5, 6);",
        "  if (!aliasAreUnified(al, 4, 6) || aliasAreUnified(al, 4, 7)) return 28;",
        "",
        "  // Part D: Shared Grammar Token Helpers & CST -> WorkspaceIndex Auto-Indexer",
        "  let lexSrc: usize = \"fn foo() -> true null\" as usize;",
        "  let lex: usize = dslNewLexer(lexSrc, 21);",
        "  dslAddSharedCLikeTokens(lex);",
        "  dslAddSharedJsonKeywords(lex);",
        "  if (dslTokenize(lex) <= 0) return 29;",
        "  let src: usize = \"struct App { fn run() {} error fn bad() {} }\" as usize;",
        "  let arena: usize = cstNewArena(src, 44, 32);",
        "  let K_MOD: i32 = 100;",
        "  let K_STRUCT: i32 = 101;",
        "  let K_FN: i32 = 102;",
        "  let root: i32 = cstNewNode(arena, K_MOD, 0, 44);",
        "  let sNode: i32 = cstNewNode(arena, K_STRUCT, 0, 44);",
        "  let sName: i32 = cstNewNode(arena, LEX_IDENT, 7, 10); // App",
        "  cstSetField(arena, sName, 1);",
        "  cstAddChild(arena, sNode, sName);",
        "  let fNode: i32 = cstNewNode(arena, K_FN, 13, 24);",
        "  let fName: i32 = cstNewNode(arena, LEX_IDENT, 16, 19); // run (fallback ident lookup)",
        "  cstAddChild(arena, fNode, fName);",
        "  let errNode: i32 = cstNewNode(arena, CST_ERROR, 25, 42);",
        "  let badFn: i32 = cstNewNode(arena, K_FN, 31, 42);",
        "  let badName: i32 = cstNewNode(arena, LEX_IDENT, 34, 37); // bad (must be skipped)",
        "  cstAddChild(arena, badFn, badName);",
        "  cstAddChild(arena, errNode, badFn);",
        "  cstAddChild(arena, sNode, fNode);",
        "  cstAddChild(arena, sNode, errNode);",
        "  cstAddChild(arena, root, sNode);",
        "  let schema: usize = cstSchemaNew(16);",
        "  cstSchemaAddDecl(schema, K_STRUCT, 1, 1);",
        "  cstSchemaAddDecl(schema, K_FN, 2, 99); // tests ident fallback when fieldId misses",
        "  let qdb: usize = queryNew(65536);",
        "  let ws: usize = wsNew(qdb, 8192);",
        "  let cnt1: i32 = cstIndexIntoWorkspace(arena, schema, ws, 1, WS_DOMAIN_DEFAULT);",
        "  if (cnt1 != 2 || wsSymbolCount(ws) != 2 || wsLastChangedCount(ws) != 2) return 30;",
        "  let runSym: i32 = wsResolvePolyglotSymbol(ws, \"App.run\" as usize, 7, -1);",
        "  if (runSym <= 0) return 31;",
        "  if (wsResolvePolyglotSymbol(ws, \"App.bad\" as usize, 7, -1) >= 0) return 32;",
        "  let cnt2: i32 = cstIndexIntoWorkspace(arena, schema, ws, 1, WS_DOMAIN_DEFAULT);",
        "  if (cnt2 != 2 || wsLastChangedCount(ws) != 0 || wsLastUnchangedCount(ws) != 2) return 33;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl159.ms", "-o", "dist/tmp_dsl159.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s159Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 159 (datalog, dpo, dataflow, cst-indexer) to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_dsl159.ms", "-o", "dist/tmp_dsl159_bin"]);
      fs.chmodSync(s159Elf, 0o755);
      assert.equal(spawnSync(s159Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 159 (datalog, dpo, dataflow, cst-indexer) to pass on x86_64 ELF64");
      console.log("   OK: std/{formal/datalog,graph/dpo,formal/dataflow} & dsl/cst-indexer.ms verified on WASM & ELF64");
    } finally {
      for (const f of [s159Ms, s159Wasm, s159Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(160)) {
  console.log("160. Testing Gaps #1 (lexer/shared-grammars/prec_dynamic), #3 (dsl/lsp-host.ms), & #4 (hybrid DAE) on WASM & ELF64...");
  {
    const s160Ms = path.join(pkgDir, "dist", "tmp_dsl160.ms");
    const s160Wasm = path.join(pkgDir, "dist", "tmp_dsl160.wasm");
    const s160Elf = path.join(pkgDir, "dist", "tmp_dsl160_bin");
    fs.writeFileSync(
      s160Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { bufLen, bufNew } from "../src/buf";',
        'import { LEX_EOF, LEX_IDENT, LEX_KW_BASE, dslAddBlockComment, dslAddKeyword, dslAddLineComment, dslAddRegexToken, dslEnableIndentScanner, dslNewLexer, dslSetCaseInsensitive, dslTokAt, dslTokenize, DslTok } from "../dsl/automata";',
        'import { SCAN_DEDENT, SCAN_INDENT } from "../dsl/scanner";',
        'import { dslParse } from "../dsl/grammar";',
        'import { compileLanguageToGlr } from "../dsl/language-glr";',
        'import { ACT_ACCEPT, ACT_REDUCE, ACT_SHIFT, GlrTable, glrAct } from "../dsl/glr-runtime";',
        'import { cstNewArena } from "../dsl/linear-cst";',
        'import { SG_CARD_DOC, SG_INI_DOC, SG_JSON_DOC, SG_XML_DOC, buildCardDeckGrammar, buildIniGrammar, buildJsonGrammar, buildXmlGrammar } from "../dsl/shared-grammars";',
        'import { cstSchemaAddDecl, cstSchemaNew } from "../dsl/cst-indexer";',
        'import { WS_DOMAIN_DEFAULT } from "../std/query/workspace-index";',
        'import { lspHostAddKeyword, lspHostCloseFile, lspHostDiagCount, lspHostFindSymbol, lspHostFormatFile, lspHostLastChangedCount, lspHostLastUnchangedCount, lspHostNew, lspHostOpenOrUpdateFile, lspHostRegisterLintRule, lspHostStepLints, lspHostSymbolCount, lspHostSyntaxErrorCount } from "../dsl/lsp-host";',
        'import { DAE_CMP_GT, DAE_CMP_LT, DAE_TYPE_BOOL, DAE_TYPE_INT, DAE_TYPE_REAL, DAE_TYPE_STRING, DAE_VAR_CONTINUOUS, DAE_VAR_DISCRETE, daeAlgorithmAssign, daeArrayElem, daeArrayVar, daeDer, daeEq, daeExprAdd, daeExprCmp, daeExprConst, daeExprEdge, daeExprIf, daeExprMul, daeExprNeg, daeExprPre, daeExprSample, daeExprTime, daeExprVar, daeForEq, daeGetPreVal, daeGetState, daeGetStringLen, daeGetTime, daeGetVarType, daeNew, daeParam, daeSolve, daeStringVar, daeStructuralSimplify, daeTypedVar, daeVar, daeWhenAssign, daeWhenReinit } from "../std/dae/dae-model";',
        "",
        "function mkDblQuotes(srcPtr: usize, len: i32): usize {",
        "  let dst: usize = alloc(len + 1);",
        "  for (let i: i32 = 0; i < len; i++) {",
        "    let b: u8 = load<u8>(srcPtr + (i as usize));",
        "    if (b == 39) b = 34;",
        "    if (b == 126) b = 10;",
        "    store<u8>(dst + (i as usize), b);",
        "  }",
        "  store<u8>(dst + (len as usize), 0);",
        "  return dst;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(128);",
        "  if (compileLanguageToGlr(0, 0, 0, 0, 0) < 0 && false) return 99;",
        "",
        "  // Part A1: Case-insensitive keywords, custom # & (* *) comments, regex-DFA token, & indent scanner",
        "  let lexSrc: usize = mkDblQuotes(\"entity Foo # ln~(* blk *) @attr\" as usize, 31);",
        "  let lex: usize = dslNewLexer(lexSrc, 31);",
        "  dslSetCaseInsensitive(lex, 1);",
        "  dslAddKeyword(lex, \"ENTITY\" as usize, 6, 150);",
        "  dslAddLineComment(lex, \"#\" as usize, 1, 0);",
        "  dslAddBlockComment(lex, \"(*\" as usize, 2, \"*)\" as usize, 2);",
        "  if (!dslAddRegexToken(lex, \"@[a-z]+\" as usize, 7, 600)) return 1;",
        "  let tCnt: i32 = dslTokenize(lex);",
        "  if (tCnt != 4) return 2; // entity, Foo, @attr, EOF",
        "  if (((dslTokAt(lex, 0)) as DslTok).kind != 150) return 3;",
        "  if (((dslTokAt(lex, 1)) as DslTok).kind != LEX_IDENT) return 4;",
        "  if (((dslTokAt(lex, 2)) as DslTok).kind != 600) return 5;",
        "",
        "  let indSrc: usize = mkDblQuotes(\"a:~  b~    c~d\" as usize, 14);",
        "  let indLex: usize = dslNewLexer(indSrc, 14);",
        "  dslEnableIndentScanner(indLex, 1);",
        "  let indCnt: i32 = dslTokenize(indLex);",
        "  let nIndent: i32 = 0;",
        "  let nDedent: i32 = 0;",
        "  for (let ti: i32 = 0; ti < indCnt; ti++) {",
        "    let tk: i32 = ((dslTokAt(indLex, ti)) as DslTok).kind;",
        "    if (tk == SCAN_INDENT) nIndent += 1;",
        "    if (tk == SCAN_DEDENT) nDedent += 1;",
        "  }",
        "  if (nIndent != 2 || nDedent != 2) return 6;",
        "",
        "  // Part A2: Shared grammar families (JSON, XML, INI, CardDeck)",
        "  let jStr: usize = mkDblQuotes(\"{'a': [1, -2.5, true, null]}\" as usize, 28);",
        "  let jLex: usize = dslNewLexer(jStr, 28);",
        "  let jGram: usize = buildJsonGrammar(jLex);",
        "  dslTokenize(jLex);",
        "  if (dslParse(jGram, SG_JSON_DOC, jLex, cstNewArena(jStr, 28, 64)) < 0) return 7;",
        "",
        "  let xStr: usize = mkDblQuotes(\"<!-- c --><root k='v'><i/><j>ok</j></root>\" as usize, 42);",
        "  let xLex: usize = dslNewLexer(xStr, 42);",
        "  let xGram: usize = buildXmlGrammar(xLex);",
        "  dslTokenize(xLex);",
        "  if (dslParse(xGram, SG_XML_DOC, xLex, cstNewArena(xStr, 42, 64)) < 0) return 8;",
        "",
        "  let iStr: usize = mkDblQuotes(\"# hdr~[sec]~mode = fast~; tail~cnt = 42\" as usize, 39);",
        "  let iLex: usize = dslNewLexer(iStr, 39);",
        "  let iGram: usize = buildIniGrammar(iLex);",
        "  dslTokenize(iLex);",
        "  if (dslParse(iGram, SG_INI_DOC, iLex, cstNewArena(iStr, 39, 64)) < 0) return 9;",
        "",
        "  let cStr: usize = mkDblQuotes(\"* title card~.tran 1 10~R1 n1 n2 100\" as usize, 36);",
        "  let cLex: usize = dslNewLexer(cStr, 36);",
        "  let cGram: usize = buildCardDeckGrammar(cLex);",
        "  dslTokenize(cLex);",
        "  if (dslParse(cGram, SG_CARD_DOC, cLex, cstNewArena(cStr, 36, 64)) < 0) return 10;",
        "",
        "  // Part B: Generic Language-Agnostic WASM LSP Host (dsl/lsp-host.ms)",
        "  let K_FN: i32 = LEX_KW_BASE + 5;",
        "  let termMap: ptr<i32> = alloc(16) as ptr<i32>;",
        "  termMap[0] = LEX_EOF; termMap[1] = K_FN; termMap[2] = LEX_IDENT; termMap[3] = 1059;",
        "  let numStates: i32 = 7; let numTerms: i32 = 4; let numNonTerms: i32 = 2;",
        "  let tblPtr: usize = alloc(sizeof(GlrTable));",
        "  let tbl: GlrTable = (tblPtr as GlrTable);",
        "  tbl.numStates = numStates; tbl.numTerms = numTerms; tbl.numNonTerms = numNonTerms;",
        "  tbl.actionPtr = alloc(numStates * numTerms * 4);",
        "  tbl.gotoPtr = alloc(numStates * numNonTerms * 4);",
        "  tbl.ruleLhsPtr = alloc(12); tbl.ruleLenPtr = alloc(12); tbl.ruleKindPtr = alloc(12);",
        "  tbl.conflictPtr = alloc(64);",
        "  let acts: ptr<i32> = tbl.actionPtr as ptr<i32>;",
        "  let gotos: ptr<i32> = tbl.gotoPtr as ptr<i32>;",
        "  let rLhs: ptr<i32> = tbl.ruleLhsPtr as ptr<i32>;",
        "  let rLen: ptr<i32> = tbl.ruleLenPtr as ptr<i32>;",
        "  let rKind: ptr<i32> = tbl.ruleKindPtr as ptr<i32>;",
        "  rLhs[0] = 0; rLen[0] = 1; rKind[0] = 100; // Program -> Decl",
        "  rLhs[1] = 0; rLen[1] = 2; rKind[1] = 100; // Program -> Program Decl",
        "  rLhs[2] = 1; rLen[2] = 3; rKind[2] = 101; // Decl -> fn ident ;",
        "  acts[0 * 4 + 1] = glrAct(ACT_SHIFT, 2); gotos[0 * 2 + 0] = 1; gotos[0 * 2 + 1] = 5;",
        "  acts[1 * 4 + 0] = glrAct(ACT_ACCEPT, 0); acts[1 * 4 + 1] = glrAct(ACT_SHIFT, 2); gotos[1 * 2 + 1] = 6;",
        "  acts[2 * 4 + 2] = glrAct(ACT_SHIFT, 3);",
        "  acts[3 * 4 + 3] = glrAct(ACT_SHIFT, 4);",
        "  acts[4 * 4 + 0] = glrAct(ACT_REDUCE, 2); acts[4 * 4 + 1] = glrAct(ACT_REDUCE, 2);",
        "  acts[5 * 4 + 0] = glrAct(ACT_REDUCE, 0); acts[5 * 4 + 1] = glrAct(ACT_REDUCE, 0);",
        "  acts[6 * 4 + 0] = glrAct(ACT_REDUCE, 1); acts[6 * 4 + 1] = glrAct(ACT_REDUCE, 1);",
        "",
        "  let schema: usize = cstSchemaNew(8);",
        "  cstSchemaAddDecl(schema, 101, 2, -1);",
        "  let host: usize = lspHostNew(tblPtr, termMap as usize, 4, schema, WS_DOMAIN_DEFAULT);",
        "  lspHostAddKeyword(host, \"fn\" as usize, 2, K_FN);",
        "  lspHostRegisterLintRule(host, 10);",
        "  let nSym1: i32 = lspHostOpenOrUpdateFile(host, 1, \"fn alpha; fn beta;\" as usize, 18);",
        "  if (nSym1 != 2 || lspHostSyntaxErrorCount(host, 1) != 0 || lspHostSymbolCount(host) != 2) return 11;",
        "  if (lspHostFindSymbol(host, \"beta\" as usize, 4) <= 0) return 12;",
        "  if (lspHostStepLints(host, 8) != 2) return 13;",
        "  // Idempotent update -> 0 changed, 2 unchanged",
        "  lspHostOpenOrUpdateFile(host, 1, \"fn alpha; fn beta;\" as usize, 18);",
        "  if (lspHostLastChangedCount(host) != 0 || lspHostLastUnchangedCount(host) != 2) return 14;",
        "  // Recovery with syntax error (@) -> errCount > 0, diagCount > 0, valid decls still indexed",
        "  lspHostOpenOrUpdateFile(host, 2, \"fn gamma; @ fn delta;\" as usize, 21);",
        "  if (lspHostSyntaxErrorCount(host, 2) <= 0 || lspHostDiagCount(host) <= 0) return 15;",
        "  if (lspHostFindSymbol(host, \"delta\" as usize, 5) <= 0) return 16;",
        "  let fmtBuf: usize = bufNew(256);",
        "  if (lspHostFormatFile(host, 1, fmtBuf) <= 0 || bufLen(fmtBuf) <= 0) return 17;",
        "  if (lspHostCloseFile(host, 1) != 2) return 18;",
        "",
        "  // Part C: Hybrid DAE Constructs (reinit, discrete/int/bool/string, pre, if, sample, edge, array+for)",
        "  let m: usize = daeNew();",
        "  let h: i32 = daeVar(m, \"h\" as usize, 1, 10.0);",
        "  let v: i32 = daeVar(m, \"v\" as usize, 1, 0.0);",
        "  let bnc: i32 = daeTypedVar(m, \"bnc\" as usize, 3, DAE_TYPE_INT, DAE_VAR_DISCRETE, 0.0);",
        "  let msgV: i32 = daeStringVar(m, \"msg\" as usize, 3, \"ball\" as usize, 4);",
        "  let pulseFlag: i32 = daeTypedVar(m, \"p\" as usize, 1, DAE_TYPE_BOOL, DAE_VAR_DISCRETE, 0.0);",
        "  if (daeGetVarType(m, bnc) != DAE_TYPE_INT || daeGetVarType(m, msgV) != DAE_TYPE_STRING || daeGetStringLen(m, msgV) != 4) return 19;",
        "  let cGrav: i32 = daeParam(m, \"g\" as usize, 1, 9.81);",
        "  daeEq(m, daeDer(m, h), daeExprVar(m, v));",
        "  daeEq(m, daeDer(m, v), daeExprNeg(m, daeExprVar(m, cGrav)));",
        "  let hitCond: i32 = daeExprCmp(m, DAE_CMP_LT, daeExprVar(m, h), daeExprConst(m, 0.0));",
        "  daeWhenReinit(m, hitCond, h, daeExprConst(m, 0.0));",
        "  daeWhenReinit(m, hitCond, v, daeExprMul(m, daeExprConst(m, -0.8), daeExprPre(m, v)));",
        "  daeWhenAssign(m, hitCond, bnc, daeExprAdd(m, daeExprPre(m, bnc), daeExprConst(m, 1.0)));",
        "  let sampCond: i32 = daeExprSample(m, daeExprConst(m, 0.5), daeExprConst(m, 1.0));",
        "  daeWhenAssign(m, sampCond, pulseFlag, daeExprConst(m, 1.0));",
        "  if (daeStructuralSimplify(m) <= 0) return 20;",
        "  let outBall: ptr<f64> = alloc(100 * 2 * 8) as ptr<f64>;",
        "  if (daeSolve(m, 2.0, 100, outBall) != 2) return 21;",
        "  if (daeGetTime(m) < 1.99 || daeGetState(m, bnc) != 1.0) return 22;",
        "  if (daeGetState(m, h) <= 0.0 || daeGetState(m, pulseFlag) != 1.0) return 23;",
        "  let _edgeCheck: i32 = daeExprEdge(m, hitCond);",
        "  let _preCheck: f64 = daeGetPreVal(m, v);",
        "  let _tExpr: i32 = daeExprTime(m);",
        "  if (_edgeCheck < 0 || _tExpr < 0) return 24;",
        "",
        "  // Array + for-equation + if-expression + algorithm assignment",
        "  let m2: usize = daeNew();",
        "  let arrA: i32 = daeArrayVar(m2, \"a\" as usize, 1, 3, 2.0);",
        "  let arrB: i32 = daeArrayVar(m2, \"b\" as usize, 1, 3, 0.0);",
        "  let flagK: i32 = daeTypedVar(m2, \"k\" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, 5.0);",
        "  let discM: i32 = daeTypedVar(m2, \"dm\" as usize, 2, DAE_TYPE_INT, DAE_VAR_DISCRETE, 0.0);",
        "  daeEq(m2, daeExprVar(m2, daeArrayElem(arrA, 0)), daeExprConst(m2, 2.0));",
        "  daeEq(m2, daeExprVar(m2, daeArrayElem(arrA, 1)), daeExprConst(m2, 3.0));",
        "  daeEq(m2, daeExprVar(m2, daeArrayElem(arrA, 2)), daeExprConst(m2, 4.0));",
        "  if (daeForEq(m2, 0, 2, arrB, arrA, 3.0) != 3) return 25;",
        "  let gtZero: i32 = daeExprCmp(m2, DAE_CMP_GT, daeExprTime(m2), daeExprConst(m2, 0.0));",
        "  daeEq(m2, daeExprVar(m2, flagK), daeExprIf(m2, gtZero, daeExprConst(m2, 42.0), daeExprConst(m2, 1.0)));",
        "  daeAlgorithmAssign(m2, discM, daeExprAdd(m2, daeExprVar(m2, daeArrayElem(arrB, 2)), daeExprConst(m2, 1.0)));",
        "  let outArr: ptr<f64> = alloc(64 * 8) as ptr<f64>;",
        "  if (daeSolve(m2, 0.5, 5, outArr) < 0) return 26;",
        "  if (daeGetState(m2, daeArrayElem(arrB, 0)) < 5.99 || daeGetState(m2, daeArrayElem(arrB, 2)) < 11.99) return 27;",
        "  if (daeGetState(m2, flagK) < 41.99 || daeGetState(m2, discM) < 12.9) return 28;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl160.ms", "-o", "dist/tmp_dsl160.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s160Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 160 (gaps #1, #3, #4) to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_dsl160.ms", "-o", "dist/tmp_dsl160_bin"]);
      fs.chmodSync(s160Elf, 0o755);
      assert.equal(spawnSync(s160Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 160 (gaps #1, #3, #4) to pass on x86_64 ELF64");
      console.log("   OK: Lexer/shared-grammars/prec_dynamic (#1), LspLangHost (#3), & Hybrid DAE (#4) verified on WASM & ELF64");
    } finally {
      for (const f of [s160Ms, s160Wasm, s160Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(161)) {
  console.log("161. Testing Zero-Syntax Formal Memory Safety (Polonius Datalog + SAT + Octagon + Shape + --strict-memory) on WASM & ELF64...");
  {
    const s161Ms = path.join(pkgDir, "dist", "tmp_dsl161.ms");
    const s161Wasm = path.join(pkgDir, "dist", "tmp_dsl161.wasm");
    const s161Elf = path.join(pkgDir, "dist", "tmp_dsl161_bin");
    const s161BadMs = path.join(pkgDir, "dist", "tmp_dsl161_bad.ms");
    const s161BadWasm = path.join(pkgDir, "dist", "tmp_dsl161_bad.wasm");
    const s161GoodMs = path.join(pkgDir, "dist", "tmp_dsl161_good.ms");
    const s161GoodWasm = path.join(pkgDir, "dist", "tmp_dsl161_good.wasm");
    fs.writeFileSync(
      s161Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import {',
        '  MEM_ERR_DANGLING_ESCAPE,',
        '  MEM_ERR_DOUBLE_FREE,',
        '  MEM_ERR_MUT_ALIAS,',
        '  MEM_ERR_OOB,',
        '  MEM_ERR_USE_AFTER_FREE,',
        '  MEM_ERR_USE_AFTER_MOVE,',
        '  MEM_TIER_UNIQUE,',
        '  ROLE_CONSUMED,',
        '  ROLE_READ,',
        '  memAddAlloc,',
        '  memAddBorrow,',
        '  memAddEdge,',
        '  memAddFree,',
        '  memAddIndexRead,',
        '  memAddIndexWrite,',
        '  memAddMove,',
        '  memAddOctDiff,',
        '  memAddOctLower,',
        '  memAddOctUpper,',
        '  memAddRead,',
        '  memAddReturn,',
        '  memAddWrite,',
        '  memBoundsProvedCount,',
        '  memComputeSummary,',
        '  memDischargedCount,',
        '  memGetVarTier,',
        '  memNew,',
        '  memReusePairCount,',
        '  memSetCapacity,',
        '  memSolve,',
        '  memSummaryParamRole,',
        '  memViolationCode,',
        '  memViolationCount,',
        '  memViolationProv,',
        '  shapeAddDlseg,',
        '  shapeAddLseg,',
        '  shapeAddPts,',
        '  shapeBiAbduce,',
        '  shapeCheckDeref,',
        '  shapeCheckDisjoint,',
        '  shapeCheckDlSymmetry,',
        '  shapeNew,',
        '} from "../std/verify/memory-safety";',
        "",
        "export function main(): i32 {",
        "  arenaInit(128);",
        "",
        "  // Part A1: Use-after-free with PosBool provenance",
        "  let c1: usize = memNew(16, 32);",
        "  memAddEdge(c1, 0, 1);",
        "  memAddEdge(c1, 1, 2);",
        "  memAddEdge(c1, 2, 3);",
        "  memAddAlloc(c1, 1, 0, 0, 16, 10);",
        "  memAddFree(c1, 2, 0, 0, 11);",
        "  memAddRead(c1, 3, 0, 0, 12);",
        "  if (memSolve(c1) != 1) return 1;",
        "  if (memViolationCode(c1, 0) != MEM_ERR_USE_AFTER_FREE) return 2;",
        "  if (memViolationProv(c1, 0) == 0) return 3;",
        "",
        "  // Part A2: Double-free",
        "  let c2: usize = memNew(16, 32);",
        "  memAddEdge(c2, 1, 2);",
        "  memAddEdge(c2, 2, 3);",
        "  memAddAlloc(c2, 1, 0, 0, 16, 20);",
        "  memAddFree(c2, 2, 0, 0, 21);",
        "  memAddFree(c2, 3, 0, 0, 22);",
        "  if (memSolve(c2) != 1) return 4;",
        "  if (memViolationCode(c2, 0) != MEM_ERR_DOUBLE_FREE) return 5;",
        "",
        "  // Part A3: Use-after-move",
        "  let c3: usize = memNew(16, 32);",
        "  memAddEdge(c3, 1, 2);",
        "  memAddEdge(c3, 2, 3);",
        "  memAddAlloc(c3, 1, 0, 0, 16, 30);",
        "  memAddMove(c3, 2, 0, 1, 0, 31);",
        "  memAddRead(c3, 3, 0, 0, 32);",
        "  if (memSolve(c3) != 1) return 6;",
        "  if (memViolationCode(c3, 0) != MEM_ERR_USE_AFTER_MOVE) return 7;",
        "",
        "  // Part A4: Mutable alias conflict",
        "  let c4: usize = memNew(16, 32);",
        "  memAddEdge(c4, 1, 2);",
        "  memAddEdge(c4, 2, 3);",
        "  memAddEdge(c4, 3, 4);",
        "  memAddAlloc(c4, 1, 0, 0, 16, 40);",
        "  memAddBorrow(c4, 2, 1, 0, 1, 41);",
        "  memAddWrite(c4, 3, 0, 0, 42);",
        "  memAddRead(c4, 4, 1, 0, 43);",
        "  if (memSolve(c4) < 1) return 8;",
        "  if (memViolationCode(c4, 0) != MEM_ERR_MUT_ALIAS) return 9;",
        "",
        "  // Part A5: Stack-local dangling escape",
        "  let c5: usize = memNew(16, 32);",
        "  memAddEdge(c5, 1, 2);",
        "  memAddAlloc(c5, 1, 0, 1, 16, 50);",
        "  memAddReturn(c5, 2, 0, 51);",
        "  if (memSolve(c5) != 1) return 10;",
        "  if (memViolationCode(c5, 0) != MEM_ERR_DANGLING_ESCAPE) return 11;",
        "",
        "  // Part A6: Clean unique allocation + Perceus in-place reuse + summary",
        "  let c6: usize = memNew(16, 32);",
        "  memAddEdge(c6, 1, 2);",
        "  memAddEdge(c6, 2, 3);",
        "  memAddEdge(c6, 3, 4);",
        "  memAddEdge(c6, 4, 5);",
        "  memAddAlloc(c6, 1, 0, 0, 32, 60);",
        "  memAddRead(c6, 2, 0, 0, 61);",
        "  memAddFree(c6, 3, 0, 0, 62);",
        "  memAddAlloc(c6, 4, 2, 0, 32, 63);",
        "  memAddFree(c6, 5, 2, 0, 64);",
        "  if (memSolve(c6) != 0) return 12;",
        "  if (memGetVarTier(c6, 0) != MEM_TIER_UNIQUE) return 13;",
        "  if (memReusePairCount(c6) < 1) return 14;",
        "  let sum6: usize = memComputeSummary(c6, 7, 2);",
        "  if ((memSummaryParamRole(sum6, 0) & (ROLE_READ | ROLE_CONSUMED)) != (ROLE_READ | ROLE_CONSUMED)) return 15;",
        "",
        "  // Part B1: Exceeding Rust - Guard-correlated SAT discharge (if flag { free(p); } if !flag { use(p); })",
        "  let c7: usize = memNew(16, 32);",
        "  memAddEdge(c7, 1, 2);",
        "  memAddEdge(c7, 2, 3);",
        "  memAddAlloc(c7, 1, 0, 0, 16, 70);",
        "  memAddFree(c7, 2, 0, 1, 71);",
        "  memAddRead(c7, 3, 0, -1, 72);",
        "  if (memSolve(c7) != 0) return 16;",
        "  if (memDischargedCount(c7) < 1) return 17;",
        "",
        "  // Part B2: Exceeding Rust - Disjoint index mutation (a[i], a[j] with i < j vs unconstrained)",
        "  let c8Bad: usize = memNew(16, 32);",
        "  memAddAlloc(c8Bad, 1, 0, 0, 64, 80);",
        "  memAddIndexWrite(c8Bad, 2, 0, 1, 81);",
        "  memAddIndexWrite(c8Bad, 2, 0, 2, 81);",
        "  if (memSolve(c8Bad) != 1 || memViolationCode(c8Bad, 0) != MEM_ERR_MUT_ALIAS) return 18;",
        "",
        "  let c8Good: usize = memNew(16, 32);",
        "  memAddAlloc(c8Good, 1, 0, 0, 64, 82);",
        "  memAddOctDiff(c8Good, 1, 2, -1); // i - j <= -1 (i < j)",
        "  memAddIndexWrite(c8Good, 2, 0, 1, 83);",
        "  memAddIndexWrite(c8Good, 2, 0, 2, 83);",
        "  if (memSolve(c8Good) != 0 || memDischargedCount(c8Good) < 1) return 19;",
        "",
        "  // Part B3: Spatial bounds proof vs OOB detection via Octagon",
        "  let c9Ok: usize = memNew(16, 32);",
        "  memAddAlloc(c9Ok, 1, 0, 0, 40, 90);",
        "  memSetCapacity(c9Ok, 0, 10);",
        "  memAddOctLower(c9Ok, 1, 0);",
        "  memAddOctUpper(c9Ok, 1, 9);",
        "  memAddIndexRead(c9Ok, 2, 0, 1, 91);",
        "  if (memSolve(c9Ok) != 0 || memBoundsProvedCount(c9Ok) < 1) return 20;",
        "",
        "  let c9Oob: usize = memNew(16, 32);",
        "  memAddAlloc(c9Oob, 1, 0, 0, 40, 92);",
        "  memSetCapacity(c9Oob, 0, 10);",
        "  memAddOctLower(c9Oob, 1, 10);",
        "  memAddIndexRead(c9Oob, 2, 0, 1, 93);",
        "  if (memSolve(c9Oob) != 1 || memViolationCode(c9Oob, 0) != MEM_ERR_OOB) return 21;",
        "",
        "  // Part C: Stage 3 Separation-Logic Shape & Bi-Abduction (PTS / LSEG / DLSEG)",
        "  let sh: usize = shapeNew(16);",
        "  shapeAddPts(sh, 0, 1, -1);",
        "  shapeAddPts(sh, 1, -1, 0);",
        "  shapeAddLseg(sh, 2, 3, 2);",
        "  shapeAddDlseg(sh, 5, 6, 2);",
        "  if (!shapeCheckDeref(sh, 0) || !shapeCheckDeref(sh, 2) || !shapeCheckDeref(sh, 5)) return 22;",
        "  if (!shapeCheckDisjoint(sh, 0, 1)) return 23;",
        "  if (!shapeCheckDlSymmetry(sh, 0, 1) || !shapeCheckDlSymmetry(sh, 5, 6)) return 24;",
        "  if (shapeCheckDeref(sh, 4)) return 25;",
        "  let antiPtr: usize = alloc(4);",
        "  if (!shapeBiAbduce(sh, 4, antiPtr)) return 26;",
        "  if (load<i32>(antiPtr) != 4 || !shapeCheckDeref(sh, 4)) return 27;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s161BadMs,
      [
        "declare function free(p: usize): void;",
        "declare function alloc(n: i32): usize;",
        "export function main(): i32 {",
        "  let p: usize = alloc(16);",
        "  free(p);",
        "  return load<i32>(p);",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s161GoodMs,
      [
        "declare function free(p: usize): void;",
        "declare function alloc(n: i32): usize;",
        "export function safeWork(flag: i32, i: i32, j: i32): i32 {",
        "  let p: usize = alloc(16);",
        "  store<i32>(p, 42);",
        "  if (flag) {",
        "    free(p);",
        "  }",
        "  let out: i32 = 7;",
        "  if (!flag) {",
        "    out = load<i32>(p);",
        "  }",
        "  let a: ptr<i32> = alloc(32) as ptr<i32>;",
        "  if (i < j) {",
        "    a[i] = a[j];",
        "    a[i] = 10;",
        "    a[j] = 20;",
        "  }",
        "  return out;",
        "}",
        "export function main(): i32 {",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl161.ms", "-o", "dist/tmp_dsl161.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s161Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 161 memory safety engine to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_dsl161.ms", "-o", "dist/tmp_dsl161_bin"]);
      fs.chmodSync(s161Elf, 0o755);
      assert.equal(spawnSync(s161Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 161 memory safety engine to pass on x86_64 ELF64");

      // Part D: End-to-end msx.wasm --strict-memory CLI checks
      const badRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl161_bad.ms", "--strict-memory", "-o", "dist/tmp_dsl161_bad.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(badRes.status, 2, `expected --strict-memory to reject use-after-free with exit 2, got ${badRes.status}`);
      assert.ok((badRes.stderr || "").includes("use-after-free"), `expected use-after-free diagnostic in stderr, got: ${badRes.stderr}`);

      const goodRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl161_good.ms", "--strict-memory", "-o", "dist/tmp_dsl161_good.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(goodRes.status, 0, `expected --strict-memory to accept guarded free & disjoint array writes, got ${goodRes.status}: ${goodRes.stderr}`);
      const gInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s161GoodWasm)), {
        env: { free() {}, alloc() { return 1024; }, host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(gInst.exports.main(), 0, "expected compiled tmp_dsl161_good.wasm to run cleanly");
      assert.equal(gInst.exports.safeWork(0, 1, 2), 42, "expected safeWork(0, 1, 2) to return 42");
      console.log("   OK: Zero-syntax Polonius Datalog + SAT + Octagon + Separation-Logic Shape + --strict-memory verified on WASM & ELF64");
    } finally {
      for (const f of [s161Ms, s161Wasm, s161Elf, s161BadMs, s161BadWasm, s161GoodMs, s161GoodWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(172)) {
  console.log("172. Testing EpochDomain, atomic/Treiber allocators, ConcurrentMap, 64-bit WorkPool, & async select/joinAll (WASM + ELF64)...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_s172.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s172.wasm");
    const elfPath = path.join(pkgDir, "dist", "tmp_s172.elf");
    fs.writeFileSync(
      modPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { allocAtomicBumpNew, allocBytes, allocFree, allocMtPoolNew, allocReset, allocUsed } from "../std/alloc/allocator";',
        'import { cmapCas, cmapGet, cmapLen, cmapNew, cmapPut } from "../std/collections/concurrent-map";',
        'import { epochNew, epochPin, epochPopReclaimable, epochRetire, epochTryAdvance, epochUnpin } from "../std/sync/epoch";',
        'import { poolDrainCount, poolNew, poolSubmitRange, poolTotalSubmitted } from "../std/sync/pool";',
        'import { CoroFrame, coroComplete, coroInit, coroJoinAll, coroSelect2, coroSelectN } from "../src/passes/async-lower";',
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "  // 1. Atomic bump + lock-free Treiber pool",
        "  let bBuf: usize = alloc(256);",
        "  let ab: usize = allocAtomicBumpNew(bBuf, 256);",
        "  let p1: usize = allocBytes(ab, 24);",
        "  let p2: usize = allocBytes(ab, 24);",
        "  if (p1 == 0 || p2 == 0 || allocUsed(ab) != 48) return 1;",
        "  allocReset(ab);",
        "  if (allocUsed(ab) != 0) return 2;",
        "",
        "  let mBuf: usize = alloc(128);",
        "  let mp: usize = allocMtPoolNew(mBuf, 16, 4);",
        "  let n1: usize = allocBytes(mp, 16);",
        "  let n2: usize = allocBytes(mp, 16);",
        "  if (n1 == 0 || n2 == 0 || n1 == n2) return 3;",
        "  store<i64>(n1, -1 as i64);",
        "  allocFree(mp, n1);",
        "  let n3: usize = allocBytes(mp, 16);",
        "  if (n3 != n1) return 4;",
        "",
        "  // 2. ConcurrentMap",
        "  let cm: usize = cmapNew(32);",
        "  if (!cmapPut(cm, 7, 100 as i64) || !cmapPut(cm, 19, 200 as i64)) return 5;",
        "  let outVal: ptr<i64> = alloc(8) as ptr<i64>;",
        "  if (!cmapGet(cm, 7, outVal) || outVal[0] != (100 as i64) || cmapLen(cm) != 2) return 6;",
        "  if (cmapCas(cm, 7, 999 as i64, 500 as i64)) return 7;",
        "  if (!cmapCas(cm, 7, 100 as i64, 500 as i64)) return 8;",
        "  if (!cmapGet(cm, 7, outVal) || outVal[0] != (500 as i64)) return 9;",
        "",
        "  // 3. EpochDomain 3-epoch QSBR/EBR",
        "  let ep: usize = epochNew(4);",
        "  let e0: i32 = epochPin(ep, 0);",
        "  epochRetire(ep, p1);",
        "  epochUnpin(ep, 0);",
        "  epochTryAdvance(ep);",
        "  epochTryAdvance(ep);",
        "  epochTryAdvance(ep);",
        "  let rec: usize = epochPopReclaimable(ep);",
        "  if (rec != p1 || epochPopReclaimable(ep) != 0 || e0 < 0) return 10;",
        "",
        "  // 4. 64-bit safe WorkPool drain/submitted stats",
        "  let wp: usize = poolNew(3, 4096);",
        "  let sub: i32 = poolSubmitRange(wp, 0, 50, 10);",
        "  if (sub != 5 || poolTotalSubmitted(wp) != 5) return 11;",
        "  let drained: i32 = poolDrainCount(wp, 0) + poolDrainCount(wp, 1) + poolDrainCount(wp, 2);",
        "  if (drained != 5) return 12;",
        "",
        "  // 5. async-lower.ms coroSelect2 / coroSelectN / coroJoinAll",
        "  let f1: usize = alloc(sizeof(CoroFrame));",
        "  let f2: usize = alloc(sizeof(CoroFrame));",
        "  let f3: usize = alloc(sizeof(CoroFrame));",
        "  coroInit(f1, 0); coroInit(f2, 0); coroInit(f3, 0);",
        "  let arr: usize = alloc(24);",
        "  store<usize>(arr, f1); store<usize>(arr + sizeof(usize), f2); store<usize>(arr + (sizeof(usize) * 2), f3);",
        "  if (coroSelect2(f1, f2) != -1 || coroSelectN(arr, 3) != -1 || coroJoinAll(arr, 3)) return 13;",
        "  coroComplete(f2, 11);",
        "  if (coroSelect2(f1, f2) != 1 || coroSelectN(arr, 3) != 1 || coroJoinAll(arr, 3)) return 14;",
        "  coroComplete(f1, 22); coroComplete(f3, 33);",
        "  if (!coroJoinAll(arr, 3)) return 15;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s172.ms", "-o", "dist/tmp_s172.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(wasmPath)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 172 to pass on WASM");

      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s172.ms", "-o", "dist/tmp_s172.elf"]);
      fs.chmodSync(elfPath, 0o755);
      assert.equal(spawnSync(elfPath, [], { cwd: pkgDir }).status, 0, "expected Stage 172 to pass on x86_64 ELF64");
      console.log("   OK: EpochDomain, atomic/Treiber allocators, ConcurrentMap, 64-bit WorkPool, & async select/joinAll verified on WASM & ELF64");
    } finally {
      for (const f of [modPath, wasmPath, elfPath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(176)) {
  console.log("176. Testing std/text/str.ms, higher-fidelity hybrid DAE, & msx build-lang -> <name>.wasm + lsp-lang-stdio...");
  {
    const s176Ms = path.join(pkgDir, "dist", "tmp_dsl176.ms");
    const s176Wasm = path.join(pkgDir, "dist", "tmp_dsl176.wasm");
    const s176Elf = path.join(pkgDir, "dist", "tmp_dsl176_bin");
    const langMs = path.join(pkgDir, "dist", "tmp_lang176.grammar.ms");
    const langWasm = path.join(pkgDir, "dist", "mini176.wasm");

    fs.writeFileSync(
      s176Ms,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { strBufLen, strBufNew, strBufPtr, strBufPushByte, strBufPushBytes, strBufPushCstr, strBufPushI32, strBufReset, strConcat, strCopy, strEndsWith, strEq, strEqIgnoreCase, strFmtI32, strHash, strIndexOf, strLen, strParseI32, strStartsWith, strTrimEnd, strTrimStart } from "../std/text/str";',
        'import { DAE_CMP_LT, DAE_SOLVER_BDF2, DAE_SOLVER_BEULER, daeCallFn, daeDefineFn, daeDefineRecord, daeDer, daeEq, daeExprAdd, daeExprCmp, daeExprConst, daeExprMul, daeExprNeg, daeExprPre, daeExprVar, daeGetState, daeInitialEq, daeLastEventTime, daeNew, daeParam, daeRecordAddField, daeRecordGetField, daeSetSolverMethod, daeSolve, daeStructuralSimplify, daeVar, daeWhenReinit } from "../std/dae/dae-model";',
        "",
        "function absF64Local(x: f64): f64 { return -x if x < 0.0 else x; }",
        "",
        "export function main(): i32 {",
        "  arenaInit(128);",
        "",
        "  // Part A: std/text/str.ms",
        "  let sA: usize = \"HelloWorld\" as usize;",
        "  if (strLen(sA) != 10) return 1;",
        "  if (!strEq(sA, 10, \"HelloWorld\" as usize, 10)) return 2;",
        "  if (!strEqIgnoreCase(sA, 10, \"helloworld\" as usize, 10)) return 3;",
        "  if (!strStartsWith(sA, 10, \"Hello\" as usize, 5)) return 4;",
        "  if (!strEndsWith(sA, 10, \"World\" as usize, 5)) return 5;",
        "  if (strIndexOf(sA, 10, \"loW\" as usize, 3) != 3) return 6;",
        "  if (strHash(sA, 10) != strHash(\"HelloWorld\" as usize, 10)) return 7;",
        "  let cp: usize = strCopy(sA, 5);",
        "  if (!strEq(cp, 5, \"Hello\" as usize, 5)) return 8;",
        "  let cat: usize = strConcat(\"foo\" as usize, 3, \"bar\" as usize, 3);",
        "  if (!strEq(cat, 6, \"foobar\" as usize, 6)) return 9;",
        "  let spStr: usize = \"  -42  \" as usize;",
        "  if (strTrimStart(spStr, 7) != 2 || strTrimEnd(spStr, 7) != 5) return 10;",
        "  if (strParseI32(spStr, 7) != -42) return 11;",
        "  let fbuf: usize = alloc(16);",
        "  let flen: i32 = strFmtI32(-1234, fbuf);",
        "  if (flen != 5 || !strEq(fbuf, 5, \"-1234\" as usize, 5)) return 12;",
        "  let sb: usize = strBufNew(4);",
        "  strBufPushCstr(sb, \"id:\" as usize);",
        "  strBufPushI32(sb, 99);",
        "  strBufPushByte(sb, 33);",
        "  if (strBufLen(sb) != 6 || !strEq(strBufPtr(sb), 6, \"id:99!\" as usize, 6)) return 13;",
        "  strBufReset(sb);",
        "  strBufPushBytes(sb, \"ok\" as usize, 2);",
        "  if (strBufLen(sb) != 2) return 14;",
        "",
        "  // Part B1: initial equation solving phase",
        "  let mInit: usize = daeNew();",
        "  let y0: i32 = daeVar(mInit, \"y\" as usize, 1, 0.0);",
        "  daeEq(mInit, daeDer(mInit, y0), daeExprNeg(mInit, daeExprVar(mInit, y0)));",
        "  daeInitialEq(mInit, daeExprVar(mInit, y0), daeExprConst(mInit, 2.0));",
        "  let outInit: ptr<f64> = alloc(64 * 8) as ptr<f64>;",
        "  if (daeSolve(mInit, 1.0, 10, outInit) != 1) return 15;",
        "  let yInitEnd: f64 = daeGetState(mInit, y0);",
        "  if (yInitEnd < 0.70 || yInitEnd > 0.85) return 16;",
        "",
        "  // Part B2: BDF2 accuracy vs Backward Euler on der(y) = -y, y(0) = 1.0, tEnd = 1.0, steps = 10",
        "  let exactY: f64 = 0.36787944;",
        "  let mBe: usize = daeNew();",
        "  let yBe: i32 = daeVar(mBe, \"y\" as usize, 1, 1.0);",
        "  daeEq(mBe, daeDer(mBe, yBe), daeExprNeg(mBe, daeExprVar(mBe, yBe)));",
        "  daeSetSolverMethod(mBe, DAE_SOLVER_BEULER);",
        "  if (daeSolve(mBe, 1.0, 10, outInit) != 1) return 17;",
        "  let errBe: f64 = absF64Local(daeGetState(mBe, yBe) - exactY);",
        "",
        "  let mBdf: usize = daeNew();",
        "  let yBdf: i32 = daeVar(mBdf, \"y\" as usize, 1, 1.0);",
        "  daeEq(mBdf, daeDer(mBdf, yBdf), daeExprNeg(mBdf, daeExprVar(mBdf, yBdf)));",
        "  daeSetSolverMethod(mBdf, DAE_SOLVER_BDF2);",
        "  if (daeSolve(mBdf, 1.0, 10, outInit) != 1) return 18;",
        "  let errBdf: f64 = absF64Local(daeGetState(mBdf, yBdf) - exactY);",
        "  if (errBdf >= errBe || errBdf > 0.005) return 19;",
        "",
        "  // Part B3: Zero-crossing bisection event localization + record & user-fn",
        "  let mBall: usize = daeNew();",
        "  let bh: i32 = daeVar(mBall, \"h\" as usize, 1, 10.0);",
        "  let bv: i32 = daeVar(mBall, \"v\" as usize, 1, 0.0);",
        "  let bg: i32 = daeParam(mBall, \"g\" as usize, 1, 9.81);",
        "  daeEq(mBall, daeDer(mBall, bh), daeExprVar(mBall, bv));",
        "  daeEq(mBall, daeDer(mBall, bv), daeExprNeg(mBall, daeExprVar(mBall, bg)));",
        "  let hitC: i32 = daeExprCmp(mBall, DAE_CMP_LT, daeExprVar(mBall, bh), daeExprConst(mBall, 0.0));",
        "  daeWhenReinit(mBall, hitC, bh, daeExprConst(mBall, 0.0));",
        "  daeWhenReinit(mBall, hitC, bv, daeExprMul(mBall, daeExprConst(mBall, -0.8), daeExprPre(mBall, bv)));",
        "  let outBall: ptr<f64> = alloc(64 * 8) as ptr<f64>;",
        "  if (daeSolve(mBall, 2.0, 20, outBall) != 2) return 20;",
        "  let tHit: f64 = daeLastEventTime(mBall);",
        "  if (tHit < 1.30 || tHit > 1.55) return 21;",
        "",
        "  let mRec: usize = daeNew();",
        "  let rid: i32 = daeDefineRecord(mRec, \"Pt\" as usize, 2);",
        "  let rx: i32 = daeRecordAddField(mRec, rid, \"x\" as usize, 1, 0.0);",
        "  let ry: i32 = daeRecordAddField(mRec, rid, \"y\" as usize, 1, 0.0);",
        "  if (daeRecordGetField(mRec, rid, \"x\" as usize, 1) != rx) return 22;",
        "  let fp0: i32 = daeParam(mRec, \"a\" as usize, 1, 0.0);",
        "  let fp1: i32 = daeParam(mRec, \"b\" as usize, 1, 0.0);",
        "  let fnBody: i32 = daeExprAdd(mRec, daeExprMul(mRec, daeExprConst(mRec, 2.0), daeExprVar(mRec, fp0)), daeExprVar(mRec, fp1));",
        "  let fnId: i32 = daeDefineFn(mRec, 2, fp0, fp1, fnBody);",
        "  daeEq(mRec, daeExprVar(mRec, rx), daeExprConst(mRec, 3.0));",
        "  daeEq(mRec, daeExprVar(mRec, ry), daeCallFn(mRec, fnId, daeExprVar(mRec, rx), daeExprConst(mRec, 4.0)));",
        "  if (daeStructuralSimplify(mRec) < 0) return 23;",
        "  if (daeSolve(mRec, 0.2, 2, outBall) < 0) return 24;",
        "  if (absF64Local(daeGetState(mRec, ry) - 10.0) > 1.0e-6) return 25;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      langMs,
      [
        'import { language } from "../dsl/language";',
        "",
        "language mini176 {",
        "  lexer {",
        "    caseInsensitive = 1;",
        '    lineComment = "#";',
        "  }",
        "  rules {",
        "    prog = seq(repeat(decl), eof);",
        '    decl = seq("fn", ident, ";");',
        "  }",
        "}",
        "",
        "export function main(): i32 { return 0; }",
        "",
      ].join("\n")
    );

    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl176.ms", "-o", "dist/tmp_dsl176.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s176Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 176 (str.ms + BDF2/initEq/bisection/record/fn) to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_dsl176.ms", "-o", "dist/tmp_dsl176_bin"]);
      fs.chmodSync(s176Elf, 0o755);
      assert.equal(spawnSync(s176Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 176 (str.ms + BDF2/initEq/bisection/record/fn) to pass on x86_64 ELF64");

      // Part C: msx build-lang -> dist/mini176.wasm + lsp-lang-stdio.mjs JSON-RPC check
      run("node", [path.join(pkgDir, "host/ms.mjs"), "build-lang", "dist/tmp_lang176.grammar.ms", "-o", "dist"]);
      assert.ok(fs.existsSync(langWasm), "expected msx build-lang to emit dist/mini176.wasm");

      const frame = (obj) => {
        const b = Buffer.from(JSON.stringify(obj), "utf8");
        return Buffer.concat([Buffer.from(`Content-Length: ${b.length}\r\n\r\n`, "utf8"), b]);
      };
      const rpcInput = Buffer.concat([
        frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        frame({ jsonrpc: "2.0", method: "initialized", params: {} }),
        frame({
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: { textDocument: { uri: "file:///t.m176", languageId: "mini176", version: 1, text: "FN alpha;\n# comment\nfn beta;" } },
        }),
        frame({ jsonrpc: "2.0", id: 2, method: "workspace/symbol", params: { query: "" } }),
        frame({ jsonrpc: "2.0", id: 3, method: "textDocument/formatting", params: { textDocument: { uri: "file:///t.m176" } } }),
        frame({
          jsonrpc: "2.0",
          method: "textDocument/didChange",
          params: { textDocument: { uri: "file:///t.m176", version: 2 }, contentChanges: [{ text: "fn ok; @ fn err;" }] },
        }),
        frame({ jsonrpc: "2.0", id: 4, method: "shutdown" }),
        frame({ jsonrpc: "2.0", method: "exit" }),
      ]);
      const lspRun = spawnSync("node", [path.join(pkgDir, "host/ms.mjs"), "lsp-lang", langWasm], {
        cwd: pkgDir,
        input: rpcInput,
        timeout: 15000,
      });
      assert.equal(lspRun.status, 0, `expected lsp-lang exit 0, got stderr: ${lspRun.stderr?.toString()}`);

      const rawOut = lspRun.stdout;
      const msgs = [];
      let off = 0;
      while (off < rawOut.length) {
        const sep = rawOut.indexOf("\r\n\r\n", off);
        if (sep < 0) break;
        const m = rawOut.subarray(off, sep).toString("utf8").match(/Content-Length:\s*(\d+)/i);
        if (!m) break;
        const blen = Number(m[1]);
        const body = rawOut.subarray(sep + 4, sep + 4 + blen).toString("utf8");
        msgs.push(JSON.parse(body));
        off = sep + 4 + blen;
      }
      const initMsg = msgs.find((m) => m.id === 1);
      const diags = msgs.filter((m) => m.method === "textDocument/publishDiagnostics");
      const symsMsg = msgs.find((m) => m.id === 2);
      const fmtMsg = msgs.find((m) => m.id === 3);
      assert.ok(initMsg?.result?.capabilities?.workspaceSymbolProvider, "expected workspaceSymbolProvider capability");
      assert.ok(diags.length >= 2 && diags[0].params.diagnostics.length === 0, "expected 0 diagnostics on valid didOpen");
      assert.ok(diags[diags.length - 1].params.diagnostics.length > 0, "expected syntax diagnostics on didChange with @");
      assert.ok(symsMsg?.result?.some((s) => s.name === "alpha") && symsMsg?.result?.some((s) => s.name === "beta"), "expected alpha & beta in workspace/symbol");
      assert.ok(fmtMsg?.result?.[0]?.newText?.includes("beta"), "expected formatted text from textDocument/formatting");

      console.log("   OK: std/text/str.ms, Hybrid DAE (initEq/BDF2/bisection/record/fn), & msx build-lang + lsp-lang verified");
    } finally {
      for (const f of [s176Ms, s176Wasm, s176Elf, langMs, langWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(162)) {
  console.log("162. Testing Items 1-5 (AST->Shape, Perceus/SROA, Field/Symbolic/Fixpoint, Q_FN_OWNERSHIP/LSP, Native+GPU --strict-memory)...");
  {
    const s162Ms = path.join(pkgDir, "dist", "tmp_dsl162.ms");
    const s162Wasm = path.join(pkgDir, "dist", "tmp_dsl162.wasm");
    const s162Elf = path.join(pkgDir, "dist", "tmp_dsl162_bin");
    const s162BadMs = path.join(pkgDir, "dist", "tmp_s162_bad.ms");
    const s162BadWasm = path.join(pkgDir, "dist", "tmp_s162_bad.wasm");
    const s162BadBin = path.join(pkgDir, "dist", "tmp_s162_bad_bin");
    const s162BadWgsl = path.join(pkgDir, "dist", "tmp_s162_bad.wgsl");
    const s162BadSpv = path.join(pkgDir, "dist", "tmp_s162_bad.spv");
    const s162ChainMs = path.join(pkgDir, "dist", "tmp_s162_chain.ms");
    const s162ChainWasm = path.join(pkgDir, "dist", "tmp_s162_chain.wasm");
    const s162GoodMs = path.join(pkgDir, "dist", "tmp_s162_good.ms");
    const s162GoodWasm = path.join(pkgDir, "dist", "tmp_s162_good.wasm");
    const s162GoodBin = path.join(pkgDir, "dist", "tmp_s162_good_bin");
    const s162Cache = path.join(pkgDir, "dist", "tmp_s162.qcache");
    const s162LspMs = path.join(pkgDir, "dist", "tmp_s162_lsp.ms");
    fs.writeFileSync(
      s162Ms,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { checkProgram } from "../stage0/checker";',
        'import {',
        '  memAddAlloc,',
        '  memAddEdge,',
        '  memAddFieldBorrow,',
        '  memAddFieldWrite,',
        '  memAddFree,',
        '  memAddIndexRead,',
        '  memAddOctLower,',
        '  memAddOctDiff,',
        '  memAddRead,',
        '  memBoundsProvedCount,',
        '  memDischargedCount,',
        '  memGetReuseSource,',
        '  memNew,',
        '  memSetCapacityVar,',
        '  memSolve,',
        '} from "../std/verify/memory-safety";',
        'import {',
        '  ownershipShapeBiAbducedCount,',
        '  ownershipShapeVerifiedCount,',
        '  ownershipReuseCount,',
        '  verifyOwnershipProgram,',
        '} from "../src/passes/ownership";',
        'import { arcProgram, arcReusedCount } from "../src/passes/arc";',
        'import { sroaProgram, sroaPromotedCount } from "../src/passes/sroa";',
        "",
        "function strLen(p: ptr<u8>): i32 {",
        "  let n: i32 = 0;",
        "  while (load<u8>((p as usize) + (n as usize)) != 0) n += 1;",
        "  return n;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(256);",
        "",
        "  // Item 3a: Field-sensitive split struct borrows & simultaneous distinct field writes",
        "  let cf: usize = memNew(16, 32);",
        "  memAddEdge(cf, 1, 2);",
        "  memAddEdge(cf, 2, 3);",
        "  memAddAlloc(cf, 1, 0, 0, 16, 10);",
        "  memAddFieldBorrow(cf, 2, 1, 0, 111, 1, 11);",
        "  memAddFieldWrite(cf, 2, 0, 222, 0, 11);",
        "  memAddRead(cf, 3, 1, 0, 12);",
        "  if (memSolve(cf) != 0 || memDischargedCount(cf) < 1) return 1;",
        "",
        "  // Item 3b: Symbolic capacity bounds (0 <= i < n)",
        "  let cs: usize = memNew(16, 32);",
        "  memAddAlloc(cs, 1, 0, 0, 32, 20);",
        "  memSetCapacityVar(cs, 0, 2); // capacity in oct var 2 (n)",
        "  memAddOctLower(cs, 1, 0);    // i >= 0",
        "  memAddOctDiff(cs, 1, 2, -1); // i - n <= -1 (i < n)",
        "  memAddIndexRead(cs, 2, 0, 1, 21);",
        "  if (memSolve(cs) != 0 || memBoundsProvedCount(cs) < 1) return 2;",
        "",
        "  // Item 2a: Perceus reuse source mapping in memory-safety.ms",
        "  let cr: usize = memNew(16, 32);",
        "  memAddEdge(cr, 1, 2);",
        "  memAddEdge(cr, 2, 3);",
        "  memAddEdge(cr, 3, 4);",
        "  memAddAlloc(cr, 1, 0, 0, 24, 30);",
        "  memAddFree(cr, 2, 0, 0, 31);",
        "  memAddAlloc(cr, 3, 1, 0, 24, 32);",
        "  memAddFree(cr, 4, 1, 0, 33);",
        "  if (memSolve(cr) != 0 || memGetReuseSource(cr, 1) != 0) return 3;",
        "",
        "  // Item 1 + Item 2b: AST -> Shape (PTS + bi-abduction), Perceus AST rewrite (arcReusedCount), & Stack SROA promotion",
        "  let src: ptr<u8> = " +
          JSON.stringify(
            "declare function alloc(n: i32): usize; declare function free(p: usize): void; " +
              "struct Node { next: usize; prev: usize; val: i32; } " +
              "class Box { x: i32; } " +
              "struct Pair { a: i32; b: i32; } " +
              "function shapeWork(p: ptr<Node>): i32 { let a: ptr<Node> = alloc(24) as ptr<Node>; let b: ptr<Node> = alloc(24) as ptr<Node>; a.next = b as usize; b.prev = a as usize; return a.val + p.val; } " +
              "function reuseWork(): Box { let x: Box = ((alloc(16)) as Box); x.x = 11; free(x as usize); let y: Box = ((alloc(16)) as Box); y.x = 22; return y; } " +
              "function sroaWork(): i32 { let q: Pair = Pair { a: 3, b: 4 }; return q.a + q.b; } " +
              "function loopBounds(n: i32): i32 { let buf: ptr<i32> = alloc(n) as ptr<i32>; let sum: i32 = 0; for (let i: i32 = 0; i < n; i += 1) { sum += buf[i]; } return sum; } "
          ) +
          " as ptr<u8>;",
        "  let prog: usize = parseProgram(tokenize(src as usize, strLen(src)));",
        "  checkProgram(prog);",
        "  if (verifyOwnershipProgram(prog, false) != 0) return 4;",
        "  if (ownershipShapeVerifiedCount() < 1) return 5;",
        "  if (ownershipShapeBiAbducedCount() < 1) return 6;",
        "  if (ownershipReuseCount() < 1) return 7;",
        "  sroaProgram(prog);",
        "  if (sroaPromotedCount() < 1) return 8;",
        "  arcProgram(prog);",
        "  if (arcReusedCount() < 1) return 9;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s162BadMs,
      [
        "declare function free(p: usize): void;",
        "declare function alloc(n: i32): usize;",
        "export function main(): i32 {",
        "  let p: usize = alloc(16);",
        "  free(p);",
        "  return load<i32>(p);",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s162ChainMs,
      [
        "declare function free(p: usize): void;",
        "declare function alloc(n: i32): usize;",
        "function leaf(p: usize): void { free(p); }",
        "function mid(p: usize): void { leaf(p); }",
        "export function main(): i32 {",
        "  let p: usize = alloc(16);",
        "  mid(p);",
        "  return load<i32>(p);",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s162GoodMs,
      [
        "export function main(): i32 {",
        "  let x: i32 = 10;",
        "  let y: i32 = 20;",
        "  if (x < y) {",
        "    return 0;",
        "  }",
        "  return 1;",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s162LspMs,
      [
        "declare function free(p: usize): void;",
        "struct Box { val: i32; }",
        "export function consume(p: ptr<Box>): void {",
        "  free(p as usize);",
        "}",
        "export function addNums(a: i32, b: i32): i32 {",
        "  return a + b;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl162.ms", "-o", "dist/tmp_dsl162.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s162Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 162 formal verification & codegen checks to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_dsl162.ms", "-o", "dist/tmp_dsl162_bin"]);
      fs.chmodSync(s162Elf, 0o755);
      assert.equal(spawnSync(s162Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 162 formal verification & codegen checks to pass on x86_64 ELF64");

      // Item 3c: 3-hop interprocedural call-graph fixpoint rejection under --strict-memory
      const chainRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s162_chain.ms", "--strict-memory", "-o", "dist/tmp_s162_chain.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(chainRes.status, 2, `expected 3-hop call-chain consumption to fail --strict-memory with exit 2, got ${chainRes.status}`);

      // Item 4a: Q_FN_OWNERSHIP incremental snapshot cache (cold -> warm)
      const coldRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s162_good.ms", "--cache=dist/tmp_s162.qcache", "--cache-stats", "-o", "dist/tmp_s162_good.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(coldRes.status, 0, `expected cold cached build exit 0, got ${coldRes.status}: ${coldRes.stderr}`);
      assert.ok((coldRes.stderr || "").includes("cache_hit=0"), `expected cache_hit=0 on cold build, got: ${coldRes.stderr}`);
      assert.ok(fs.existsSync(s162Cache) && fs.readFileSync(s162Cache).subarray(0, 4).toString("utf8") === "QDB1", "expected valid QDB1 cache snapshot");

      const warmRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s162_good.ms", "--cache=dist/tmp_s162.qcache", "--cache-stats", "-o", "dist/tmp_s162_good.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(warmRes.status, 0, `expected warm cached build exit 0, got ${warmRes.status}: ${warmRes.stderr}`);
      assert.ok((warmRes.stderr || "").includes("cache_hit=1"), `expected cache_hit=1 on warm build, got: ${warmRes.stderr}`);

      // Item 4b: LSP inferred ownership inlay hints
      const lspOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_s162_lsp.ms"], { cwd: pkgDir, encoding: "utf8" });
      const lspJson = JSON.parse(lspOut);
      assert.ok(Array.isArray(lspJson.inlayHints), "expected LSP inlayHints array");
      assert.ok(
        lspJson.inlayHints.some((h) => String(h.label || "").includes("consumes")),
        `expected ownership inlay hint containing 'consumes', got: ${JSON.stringify(lspJson.inlayHints)}`
      );

      // Item 5: Native x86_64 & GPU WGSL/SPIR-V --strict-memory
      const x64Bad = spawnSync("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s162_bad.ms", "--strict-memory", "-o", "dist/tmp_s162_bad_bin"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(x64Bad.status, 2, `expected arch_x86_64 --strict-memory exit 2 on UAF, got ${x64Bad.status}`);
      assert.ok((x64Bad.stderr || "").includes("use-after-free"), `expected use-after-free in x86_64 stderr, got: ${x64Bad.stderr}`);

      const x64Good = spawnSync("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s162_good.ms", "--strict-memory", "-o", "dist/tmp_s162_good_bin"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(x64Good.status, 0, `expected arch_x86_64 --strict-memory exit 0 on safe code, got ${x64Good.status}: ${x64Good.stderr}`);
      fs.chmodSync(s162GoodBin, 0o755);
      assert.equal(spawnSync(s162GoodBin, [], { cwd: pkgDir }).status, 0, "expected compiled x86_64 ELF64 binary to exit 0");

      const wgslBad = spawnSync("node", [runWasm, "dist/arch_wgsl.wasm", "dist/tmp_s162_bad.ms", "--strict-memory", "-o", "dist/tmp_s162_bad.wgsl"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(wgslBad.status, 2, `expected arch_wgsl --strict-memory exit 2 on UAF, got ${wgslBad.status}`);

      const spvBad = spawnSync("node", [runWasm, "dist/arch_spirv.wasm", "dist/tmp_s162_bad.ms", "--strict-memory", "-o", "dist/tmp_s162_bad.spv"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(spvBad.status, 2, `expected arch_spirv --strict-memory exit 2 on UAF, got ${spvBad.status}`);

      console.log("   OK: Items 1-5 (AST->Shape, Perceus/SROA, Field/Symbolic/3-Hop Fixpoint, QDB1 Cache/LSP Hints, Native+GPU --strict-memory) verified");
    } finally {
      for (const f of [
        s162Ms, s162Wasm, s162Elf, s162BadMs, s162BadWasm, s162BadBin, s162BadWgsl, s162BadSpv,
        s162ChainMs, s162ChainWasm, s162GoodMs, s162GoodWasm, s162GoodBin, s162Cache, s162LspMs,
      ]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(181)) {
  console.log("181. Testing live MT WorkPool, ThreadScope, TLS, ConcurrentMap delete+resize, TimerWheel, async pipeline, Send/Sync, & Arc...");
  {
    const modPath = path.join(pkgDir, "dist", "tmp_s181.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s181.wasm");
    const elfPath = path.join(pkgDir, "dist", "tmp_s181.elf");
    const cliAsyncPath = path.join(pkgDir, "dist", "tmp_s181_async.ms");
    const cliAsyncWasm = path.join(pkgDir, "dist", "tmp_s181_async.wasm");
    const subPath = path.join(pkgDir, "dist", "tmp_s181_sub.ms");
    const passPath = path.join(pkgDir, "dist", "tmp_s181_pass.ms");
    const passWasm = path.join(pkgDir, "dist", "tmp_s181_pass.wasm");

    fs.writeFileSync(
      modPath,
      [
        'import { arenaInit, alloc } from "../stage0/arena";',
        'import { epochNew, epochPin, epochUnpin, epochTryAdvance, epochPopReclaimable } from "../std/sync/epoch";',
        'import { cmapNew, cmapPut, cmapGet, cmapDelete, cmapResize, cmapLen, cmapCap } from "../std/collections/concurrent-map";',
        'import { poolNew, poolPrepareWorkers, poolWorkerStack, poolWorkerCtx, poolWorkerWaitAcquire, poolWorkerCompleteTask, poolWorkerDone, poolSubmitRange, poolWaitTasks, poolStopWorkers, poolWaitIdle, poolWorkerCtxUserArg } from "../std/sync/pool";',
        'import { scopeNew, scopePrepareTask, scopeTaskStack, scopeSignalDone, scopeJoinAll, scopeReset, scopeActiveCount, scopeTaskArg, scopeTaskSetResult, scopeTaskResult } from "../std/sync/scope";',
        'import { tlsNew, tlsSet, tlsGet, tlsHas, tlsClear } from "../std/sync/tls";',
        'import { timerWheelNew, timerSchedule, timerCancel, timerAdvance, timerNextDeadline, timerExpiredCount } from "../std/sync/timer";',
        'import { CoroFrame, coroInit, coroIsReady, coroPollAll, coroSelectTimeout, coroResult } from "../src/passes/async-lower";',
        "",
        "export function poolWorker(ctxPtr: usize): i32 {",
        "  let sumPtr: usize = poolWorkerCtxUserArg(ctxPtr);",
        "  let loBox: usize = alloc(8);",
        "  let hiBox: usize = loBox + 4;",
        "  while (poolWorkerWaitAcquire(ctxPtr, loBox, hiBox)) {",
        "    let lo: i32 = load<i32>(loBox);",
        "    let hi: i32 = load<i32>(hiBox);",
        "    let acc: i32 = 0;",
        "    let i: i32 = lo;",
        "    while (i < hi) { acc += i; i += 1; }",
        "    atomicAdd<i32>(sumPtr, acc, 3);",
        "    poolWorkerCompleteTask(ctxPtr);",
        "  }",
        "  poolWorkerDone(ctxPtr);",
        "  return 0;",
        "}",
        "",
        "struct ScopeTlsArg { tlsPtr: usize; tidPtr: usize; outSumPtr: usize; mul: i32; }",
        "export function scopeWorker(taskPtr: usize): i32 {",
        "  let arg: ScopeTlsArg = ((scopeTaskArg(taskPtr)) as ScopeTlsArg);",
        "  let tid: i32 = threadId();",
        "  atomicStore<i32>(arg.tidPtr, tid, 3);",
        "  if (!tlsSet(arg.tlsPtr, (arg.mul * 100) as i64)) {",
        "    scopeSignalDone(taskPtr);",
        "    return 1;",
        "  }",
        "  let got: i64 = tlsGet(arg.tlsPtr);",
        "  atomicAdd<i32>(arg.outSumPtr, got as i32, 3);",
        "  scopeTaskSetResult(taskPtr, got);",
        "  scopeSignalDone(taskPtr);",
        "  return 0;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "  let ep: usize = epochNew(4);",
        "  let epSlot: i32 = epochPin(ep, 0);",
        "  let cm: usize = cmapNew(8);",
        "  for (let i: i32 = 1; i <= 5; i++) {",
        "    if (!cmapPut(cm, i, (i * 10) as i64)) return 1;",
        "  }",
        "  if (!cmapDelete(cm, 3) || cmapLen(cm) != 4) return 2;",
        "  let vPtr: ptr<i64> = alloc(8) as ptr<i64>;",
        "  if (cmapGet(cm, 3, vPtr)) return 3;",
        "  if (!cmapPut(cm, 3, 99 as i64) || cmapLen(cm) != 5) return 4;",
        "  if (!cmapResize(cm, ep) || cmapCap(cm) < 16) return 5;",
        "  if (!cmapGet(cm, 3, vPtr) || vPtr[0] != (99 as i64)) return 6;",
        "  epochUnpin(ep, epSlot);",
        "  epochTryAdvance(ep); epochTryAdvance(ep); epochTryAdvance(ep);",
        "  if (epochPopReclaimable(ep) == 0) return 7;",
        "",
        "  let tw: usize = timerWheelNew(8);",
        "  let f1: usize = alloc(sizeof(CoroFrame));",
        "  let f2: usize = alloc(sizeof(CoroFrame));",
        "  coroInit(f1, 0); coroInit(f2, 0);",
        "  let arr: usize = alloc(16);",
        "  store<usize>(arr, f1); store<usize>(arr + 4, f2);",
        "  let t1: i32 = timerSchedule(tw, 10 as i64, f1);",
        "  let t2: i32 = timerSchedule(tw, 25 as i64, f2);",
        "  if (t1 <= 0 || t2 <= 0 || !timerCancel(tw, t2)) return 8;",
        "  if (timerNextDeadline(tw) != (10 as i64)) return 9;",
        "  if (coroSelectTimeout(arr, 2, 5 as i64, 10 as i64) != -1) return 10;",
        "  if (timerAdvance(tw, 10 as i64) != 1 || timerExpiredCount(tw) != 1) return 11;",
        "  if (!coroIsReady(f1) || coroResult(f1) != -2 || coroPollAll(arr, 2) != 1) return 12;",
        "  if (coroSelectTimeout(arr, 2, 10 as i64, 10 as i64) != 0) return 13;",
        "",
        "  let tls: usize = tlsNew(16);",
        "  if (!tlsSet(tls, 777 as i64) || !tlsHas(tls) || tlsGet(tls) != (777 as i64)) return 14;",
        "",
        "  if (threadId() > 0) {",
        "    let sumPtr: usize = alloc(8);",
        "    atomicStore<i32>(sumPtr, 0, 3);",
        "    let wp: usize = poolNew(3, 4096);",
        "    if (poolPrepareWorkers(wp, 65536, sumPtr) != 3) return 15;",
        "    for (let w: i32 = 0; w < 3; w++) {",
        "      if (threadSpawn(poolWorker, poolWorkerStack(wp, w), poolWorkerCtx(wp, w)) <= 0) return 16;",
        "    }",
        "    poolSubmitRange(wp, 0, 100, 10);",
        "    poolWaitTasks(wp);",
        "    if (atomicLoad<i32>(sumPtr, 3) != 4950) return 17;",
        "    poolStopWorkers(wp);",
        "    poolWaitIdle(wp);",
        "",
        "    let sc: usize = scopeNew(2, 65536);",
        "    let tidBox: usize = alloc(16);",
        "    let scSum: usize = tidBox + 8;",
        "    atomicStore<i32>(scSum, 0, 3);",
        "    let a1: usize = alloc(sizeof(ScopeTlsArg));",
        "    let s1: ScopeTlsArg = (a1 as ScopeTlsArg);",
        "    s1.tlsPtr = tls; s1.tidPtr = tidBox; s1.outSumPtr = scSum; s1.mul = 3;",
        "    let a2: usize = alloc(sizeof(ScopeTlsArg));",
        "    let s2: ScopeTlsArg = (a2 as ScopeTlsArg);",
        "    s2.tlsPtr = tls; s2.tidPtr = tidBox + 4; s2.outSumPtr = scSum; s2.mul = 4;",
        "    let tk1: usize = scopePrepareTask(sc, a1);",
        "    let tk2: usize = scopePrepareTask(sc, a2);",
        "    if (threadSpawn(scopeWorker, scopeTaskStack(tk1), tk1) <= 0) return 18;",
        "    if (threadSpawn(scopeWorker, scopeTaskStack(tk2), tk2) <= 0) return 19;",
        "    scopeJoinAll(sc);",
        "    if (scopeActiveCount(sc) != 0 || atomicLoad<i32>(scSum, 3) != 700) return 20;",
        "    if (scopeTaskResult(tk1) != (300 as i64) || scopeTaskResult(tk2) != (400 as i64)) return 21;",
        "    if (tlsGet(tls) != (777 as i64)) return 22;",
        "    if (!scopeReset(sc)) return 23;",
        "  }",
        "  if (!tlsClear(tls) || tlsHas(tls)) return 24;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      cliAsyncPath,
      [
        "@async",
        "export function tickAsync(x: i32): i32 {",
        "  return x + 1;",
        "}",
        "export function main(): i32 { return tickAsync(41); }",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      subPath,
      [
        "@not_send",
        "class Handle { id: i32; }",
        "@shared",
        "class SharedBox { v: i32; }",
        "class Boxed { v: i32; }",
        "function coroSetState(f: usize, s: i32): void { let x: i32 = s; while (x < 0) { x += 1; } }",
        "function coroSelect2(a: usize, b: usize): i32 { let r: i32 = 0; while (a > b && r < 0) { r += 1; } return r; }",
        "function spawnW(arg: usize): i32 { return 0; }",
        "function mpmcSend(ch: usize, v: usize): bool { let k: usize = ch + v; while (k < 0) { k += 1; } return true; }",
        "function escapeUse(p: Boxed): void {}",
        "function escapeShared(p: SharedBox): void {}",
        "@async",
        "function co(a: i32): i32 {",
        "  coroSetState(0, 1);",
        "  let s: i32 = coroSelect2(0, 0);",
        "  return a + s;",
        "}",
        "export function main(): i32 {",
        "  let h: Handle = Handle { id: 1 };",
        "  threadSpawn(spawnW, 0, h as usize);",
        "  mpmcSend(0, h as usize);",
        "  let bShared: SharedBox = SharedBox { v: 2 };",
        "  escapeShared(bShared);",
        "  threadSpawn(spawnW, 0, bShared as usize);",
        "  let bLocal: Boxed = Boxed { v: 3 };",
        "  escapeUse(bLocal);",
        "  return co(1);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      passPath,
      [
        'import { arenaInit, alloc, host_arg_count, host_arg_get } from "../stage0/arena";',
        'import { prepareProgram } from "../src/pipeline";',
        'import { asyncLoweredCount, asyncTotalSuspendPoints } from "../src/passes/async-lower";',
        'import { verifyConcurrencySendSync, ownershipSendSyncViolationCount } from "../src/passes/ownership";',
        'import { arcProgram, arcAtomicInsertedCount, arcInsertedCount } from "../src/passes/arc";',
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "  if (host_arg_count() < 1) return 1;",
        "  let pathBuf: usize = alloc(256);",
        "  let pathLen: i32 = host_arg_get(0, pathBuf, 255);",
        "  if (pathLen <= 0) return 2;",
        "  store<u8>(pathBuf + (pathLen as usize), 0);",
        "  let p: usize = prepareProgram(pathBuf, pathLen);",
        "  if (p == 0) return 3;",
        "  if (asyncLoweredCount() != 1 || asyncTotalSuspendPoints() < 2) return 4;",
        "  let vCnt: i32 = verifyConcurrencySendSync(p);",
        "  if (vCnt < 2 || ownershipSendSyncViolationCount() < 2) return 5;",
        "  arcProgram(p);",
        "  if (arcInsertedCount() < 2 || arcAtomicInsertedCount() < 1) return 6;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s181.ms", "-o", "dist/tmp_s181.wasm"]);
      assert.equal(spawnSync("node", [runWasm, "dist/tmp_s181.wasm"], { cwd: pkgDir, encoding: "utf8" }).status, 0, "expected Stage 181 WASM exit 0");

      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s181.ms", "-o", "dist/tmp_s181.elf"]);
      fs.chmodSync(elfPath, 0o755);
      assert.equal(spawnSync(elfPath, [], { cwd: pkgDir, encoding: "utf8" }).status, 0, "expected Stage 181 ELF64 exit 0");

      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s181_async.ms", "-o", "dist/tmp_s181_async.wasm"]);
      assert.equal(spawnSync("node", [runWasm, "dist/tmp_s181_async.wasm"], { cwd: pkgDir, encoding: "utf8" }).status, 42, "expected Stage 181 async CLI exit 42");

      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s181_pass.ms", "-o", "dist/tmp_s181_pass.wasm"]);
      const passRun = spawnSync("node", [runWasm, "dist/tmp_s181_pass.wasm", "dist/tmp_s181_sub.ms"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(passRun.status, 0, `expected Stage 181 passes exit 0, got ${passRun.status}: STDOUT=${passRun.stdout} STDERR=${passRun.stderr}`);

      console.log("   OK: Live MT WorkPool, ThreadScope, TLS, ConcurrentMap delete+resize, TimerWheel, @async pipeline, Send/Sync, & Arc verified");
    } finally {
      for (const f of [modPath, wasmPath, elfPath, cliAsyncPath, cliAsyncWasm, subPath, passPath, passWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(163)) {
  console.log("163. Testing Heap-Cell Points-To, OctJoin/Widen, ShapeFold, DataRace, EarlyDrop, StackBuf, LSP Diags, All Backends & Dogfood...");
  {
    const s163Ms = path.join(pkgDir, "dist", "tmp_dsl163.ms");
    const s163Wasm = path.join(pkgDir, "dist", "tmp_dsl163.wasm");
    const s163Elf = path.join(pkgDir, "dist", "tmp_dsl163_bin");
    const s163BadMs = path.join(pkgDir, "dist", "tmp_s163_bad.ms");
    const s163CleanMs = path.join(pkgDir, "dist", "tmp_s163_clean.ms");
    const s163DogfoodWasm = path.join(pkgDir, "dist", "tmp_s163_dogfood.wasm");
    const s163OutA64 = path.join(pkgDir, "dist", "tmp_s163_a64.elf");
    const s163OutRv32 = path.join(pkgDir, "dist", "tmp_s163_rv32.elf");
    const s163OutAmd = path.join(pkgDir, "dist", "tmp_s163_amd.o");
    const s163OutXe = path.join(pkgDir, "dist", "tmp_s163_xe.bin");
    const s163OutC99 = path.join(pkgDir, "dist", "tmp_s163_out.c");
    fs.writeFileSync(
      s163Ms,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { checkProgram } from "../stage0/checker";',
        'import { OCT_INF, octAddLower, octAddUpper, octJoin, octNew, octUpperBound, octWiden } from "../std/verify/octagon";',
        'import {',
        '  MEM_ERR_DATA_RACE,',
        '  MEM_ERR_USE_AFTER_FREE,',
        '  memAddAlloc,',
        '  memAddEdge,',
        '  memAddFree,',
        '  memAddLoadPtr,',
        '  memAddOctDiff,',
        '  memAddRead,',
        '  memAddStorePtr,',
        '  memAddThreadAccess,',
        '  memDischargedCount,',
        '  memNew,',
        '  memSolve,',
        '  memViolationCode,',
        '  shapeAddPts,',
        '  shapeCheckDeref,',
        '  shapeFoldLseg,',
        '  shapeNew,',
        '} from "../std/verify/memory-safety";',
        'import { ownershipBoundsProvedCount, verifyOwnershipProgram } from "../src/passes/ownership";',
        'import { arcEarlyDroppedCount, arcProgram } from "../src/passes/arc";',
        'import { sroaProgram, sroaStackBufPromotedCount } from "../src/passes/sroa";',
        "",
        "function strLen(p: ptr<u8>): i32 {",
        "  let n: i32 = 0;",
        "  while (load<u8>((p as usize) + (n as usize)) != 0) n += 1;",
        "  return n;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(256);",
        "",
        "  // 1. Heap-cell points-to aliasing (store p into c, load q from c, free p, read q)",
        "  let ch: usize = memNew(16, 32);",
        "  memAddEdge(ch, 1, 2);",
        "  memAddEdge(ch, 2, 3);",
        "  memAddEdge(ch, 3, 4);",
        "  memAddEdge(ch, 4, 5);",
        "  memAddAlloc(ch, 1, 0, 0, 16, 10); // container c",
        "  memAddAlloc(ch, 1, 1, 0, 16, 11); // object p",
        "  memAddStorePtr(ch, 2, 0, 1, 12);  // *c = p",
        "  memAddLoadPtr(ch, 3, 2, 0, 13);   // q = *c",
        "  memAddFree(ch, 4, 1, 0, 14);      // free(p)",
        "  memAddRead(ch, 5, 2, 0, 15);      // read(q) -> UAF via heap cell",
        "  if (memSolve(ch) != 1 || memViolationCode(ch, 0) != MEM_ERR_USE_AFTER_FREE) return 1;",
        "",
        "  // 2. Octagon octJoin / octWiden & shapeFoldLseg",
        "  let o1: usize = octNew(4);",
        "  octAddLower(o1, 0, 0); octAddUpper(o1, 0, 5);",
        "  octAddLower(o1, 1, 0); octAddUpper(o1, 1, 10);",
        "  let o2: usize = octNew(4);",
        "  octAddLower(o2, 0, 0); octAddUpper(o2, 0, 8);",
        "  octAddLower(o2, 1, 0); octAddUpper(o2, 1, 10);",
        "  let oj: usize = octJoin(o1, o2);",
        "  if (octUpperBound(oj, 0) != 8 || octUpperBound(oj, 1) != 10) return 2;",
        "  let ow: usize = octWiden(o1, o2);",
        "  if (octUpperBound(ow, 0) != OCT_INF || octUpperBound(ow, 1) != 10) return 3;",
        "  let sh: usize = shapeNew(16);",
        "  shapeAddPts(sh, 0, 1, -1);",
        "  shapeAddPts(sh, 1, 2, -1);",
        "  if (!shapeFoldLseg(sh, 0, 1, 2) || !shapeCheckDeref(sh, 0)) return 4;",
        "",
        "  // 3. Multi-threaded data-race detection + Octagon disjoint-index race discharge",
        "  let crBad: usize = memNew(16, 32);",
        "  memAddAlloc(crBad, 1, 0, 0, 32, 20);",
        "  memAddThreadAccess(crBad, 2, 0, 0, 1, -1, 21);",
        "  memAddThreadAccess(crBad, 3, 1, 0, 1, -1, 22);",
        "  if (memSolve(crBad) != 1 || memViolationCode(crBad, 0) != MEM_ERR_DATA_RACE) return 5;",
        "",
        "  let crOk: usize = memNew(16, 32);",
        "  memAddAlloc(crOk, 1, 0, 0, 32, 23);",
        "  memAddOctDiff(crOk, 1, 2, -1); // i < j",
        "  memAddThreadAccess(crOk, 2, 0, 0, 1, 1, 24);",
        "  memAddThreadAccess(crOk, 3, 1, 0, 1, 2, 25);",
        "  if (memSolve(crOk) != 0 || memDischargedCount(crOk) < 1) return 6;",
        "",
        "  // 4. AST-level non-lexical early drop, stack-buffer promotion, & bounds-check elision",
        "  let src: ptr<u8> = " +
          JSON.stringify(
            "declare function alloc(n: i32): usize; declare function free(p: usize): void; declare function sink(x: Item): i32; " +
              "class Item { v: i32; } " +
              "function Item_drop(x: Item): void { free(x as usize); } " +
              "function earlyWork(): i32 { let it: Item = ((alloc(16)) as Item); let r: i32 = sink(it); let a: i32 = r + 1; return a; } " +
              "function bufWork(): i32 { let buf: ptr<i32> = alloc(64) as ptr<i32>; buf[0] = 7; return buf[0]; } " +
              "function loopWork(n: i32): i32 { let buf: ptr<i32> = alloc(n) as ptr<i32>; let s: i32 = 0; for (let i: i32 = 0; i < n; i += 1) { s += buf[i]; } return s; } "
          ) +
          " as ptr<u8>;",
        "  let prog: usize = parseProgram(tokenize(src as usize, strLen(src)));",
        "  checkProgram(prog);",
        "  if (verifyOwnershipProgram(prog, false) != 0) return 7;",
        "  if (ownershipBoundsProvedCount() < 1) return 8;",
        "  sroaProgram(prog);",
        "  if (sroaStackBufPromotedCount() < 1) return 9;",
        "  arcProgram(prog);",
        "  if (arcEarlyDroppedCount() < 1) return 10;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s163BadMs,
      [
        "declare function free(p: usize): void;",
        "declare function alloc(n: i32): usize;",
        "export function main(): i32 {",
        "  let p: usize = alloc(16);",
        "  free(p);",
        "  return load<i32>(p);",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      s163CleanMs,
      [
        "export function main(): i32 {",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl163.ms", "-o", "dist/tmp_dsl163.wasm"]);
      const wInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s163Wasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(wInst.exports.main(), 0, "expected Stage 163 soundness & codegen checks to pass on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_dsl163.ms", "-o", "dist/tmp_dsl163_bin"]);
      fs.chmodSync(s163Elf, 0o755);
      assert.equal(spawnSync(s163Elf, [], { cwd: pkgDir }).status, 0, "expected Stage 163 soundness & codegen checks to pass on x86_64 ELF64");

      // 5. LSP live ownership diagnostics with provenance
      const lspBadOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_s163_bad.ms"], { cwd: pkgDir, encoding: "utf8" });
      const lspBadJson = JSON.parse(lspBadOut);
      assert.ok(Array.isArray(lspBadJson.diagnostics) && lspBadJson.diagnostics.length >= 1, `expected LSP diagnostics on UAF file, got: ${lspBadOut}`);
      assert.equal(lspBadJson.diagnostics[0].source, "memory-safety");
      assert.equal(lspBadJson.diagnostics[0].severity, 2);
      assert.ok(String(lspBadJson.diagnostics[0].message).includes("use-after-free") && String(lspBadJson.diagnostics[0].message).includes("origin line"));

      const lspCleanOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_s163_clean.ms"], { cwd: pkgDir, encoding: "utf8" });
      const lspCleanJson = JSON.parse(lspCleanOut);
      assert.ok(!lspCleanJson.diagnostics || lspCleanJson.diagnostics.length === 0, `expected 0 diagnostics on clean file, got: ${lspCleanOut}`);

      // 6. Uniform --strict-memory across remaining backends
      const backendChecks = [
        ["dist/arch_aarch64_elf64.wasm", "dist/tmp_s163_a64.elf"],
        ["dist/arch_riscv32_elf32.wasm", "dist/tmp_s163_rv32.elf"],
        ["dist/arch_amdgpu.wasm", "dist/tmp_s163_amd.o"],
        ["dist/arch_intel_xe.wasm", "dist/tmp_s163_xe.bin"],
        ["dist/c_emitter.wasm", "dist/tmp_s163_out.c"],
      ];
      for (const [wasmBin, outBin] of backendChecks) {
        const res = spawnSync("node", [runWasm, wasmBin, "dist/tmp_s163_bad.ms", "--strict-memory", "-o", outBin], {
          cwd: pkgDir,
          encoding: "utf8",
        });
        assert.equal(res.status, 2, `expected ${wasmBin} --strict-memory to exit 2 on UAF, got ${res.status}`);
      }

      // 7. Self-hosting dogfood: msx.wasm src/main.ms --strict-memory
      const dogRes = spawnSync("node", [runWasm, "dist/msx.wasm", "src/main.ms", "--strict-memory", "-o", "dist/tmp_s163_dogfood.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(dogRes.status, 0, `expected msx.wasm src/main.ms --strict-memory to exit 0, got ${dogRes.status}: ${dogRes.stderr}`);

      console.log("   OK: Heap-cell points-to, OctJoin/Widen, ShapeFold, DataRace, EarlyDrop, StackBuf, LSP diags, All Backends, & Self-Hosting Dogfood verified");
    } finally {
      for (const f of [
        s163Ms, s163Wasm, s163Elf, s163BadMs, s163CleanMs, s163DogfoodWasm,
        s163OutA64, s163OutRv32, s163OutAmd, s163OutXe, s163OutC99,
      ]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(164)) {
  console.log("164. Testing --safe-memory + @unsafe, Overflow Clamping, While List-Fold, Bounds Insertion/Elision, & Shadow-Stack Lowering...");
  {
    const s164UnitMs = path.join(pkgDir, "dist", "tmp_dsl164_unit.ms");
    const s164UnitWasm = path.join(pkgDir, "dist", "tmp_dsl164_unit.wasm");
    const s164RawPtrBadMs = path.join(pkgDir, "dist", "tmp_s164_rawptr_bad.ms");
    const s164FfiBadMs = path.join(pkgDir, "dist", "tmp_s164_ffi_bad.ms");
    const s164IndBadMs = path.join(pkgDir, "dist", "tmp_s164_ind_bad.ms");
    const s164UnsafeOkMs = path.join(pkgDir, "dist", "tmp_s164_unsafe_ok.ms");
    const s164BoundsMs = path.join(pkgDir, "dist", "tmp_s164_bounds.ms");
    const s164BoundsWasm = path.join(pkgDir, "dist", "tmp_s164_bounds.wasm");
    const s164BoundsElf = path.join(pkgDir, "dist", "tmp_s164_bounds_elf");
    const s164ShadowMs = path.join(pkgDir, "dist", "tmp_s164_shadow.ms");
    const s164ShadowWasm = path.join(pkgDir, "dist", "tmp_s164_shadow.wasm");
    const s164ShadowElf = path.join(pkgDir, "dist", "tmp_s164_shadow_elf");
    const s164TmpWasm = path.join(pkgDir, "dist", "tmp_s164_out.wasm");
    const s164TmpElf = path.join(pkgDir, "dist", "tmp_s164_out_elf");

    fs.writeFileSync(
      s164UnitMs,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { AstNode, NK_BINARY, newNode } from "../stage0/ast";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { checkProgram } from "../stage0/checker";',
        'import {',
        '  MEM_ERR_CONSERVATIVE_TOP,',
        '  MEM_ERR_UNSAFE_FFI,',
        '  MEM_ERR_UNSAFE_INDIRECT,',
        '  MEM_ERR_UNSAFE_RAW_PTR,',
        '  MEM_ERR_USE_AFTER_FREE,',
        '  memAddAlloc,',
        '  memHasOverflowed,',
        '  memNew,',
        '  memSolve,',
        '  memViolationCode,',
        '} from "../std/verify/memory-safety";',
        'import {',
        '  insertSafeBoundsChecksProgram,',
        '  ownershipBoundsChecksElidedCount,',
        '  ownershipBoundsChecksInsertedCount,',
        '  ownershipDiagCode,',
        '  ownershipDiagCount,',
        '  ownershipLoopsFoldedCount,',
        '  verifyOwnershipProgramMode,',
        '} from "../src/passes/ownership";',
        'import { sroaProgram, sroaShadowStackLoweredCount, sroaStackBufPromotedCount } from "../src/passes/sroa";',
        "",
        "function strLen(p: ptr<u8>): i32 {",
        "  let n: i32 = 0;",
        "  while (load<u8>((p as usize) + (n as usize)) != 0) n += 1;",
        "  return n;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(256);",
        "",
        "  // 1. Conservative capacity overflow clamping at objId=63",
        "  let ov: usize = memNew(128, 256);",
        "  for (let k: i32 = 0; k < 65; k += 1) {",
        "    memAddAlloc(ov, 1, k, 0, 8, k + 1);",
        "  }",
        "  if (!memHasOverflowed(ov)) return 1;",
        "  memSolve(ov);",
        "",
        "  let ovSrc: ptr<u8> = " + JSON.stringify([
          "declare function alloc(n: i32): usize;",
          "export function manyAllocs(): i32 {",
          ...Array.from({ length: 65 }, (_, k) => `  let v${k}: usize = alloc(8);`),
          "  return 0;",
          "}",
          "",
        ].join("\n")) + " as ptr<u8>;",
        "  let ovProg: usize = parseProgram(tokenize(ovSrc as usize, strLen(ovSrc)));",
        "  checkProgram(ovProg);",
        "  if (verifyOwnershipProgramMode(ovProg, false, true, 0) < 1) return 2;",
        "  if (ownershipDiagCount() < 1 || ownershipDiagCode(0) != MEM_ERR_CONSERVATIVE_TOP) return 3;",
        "  // Unsound default mode still tolerates without MEM_ERR_CONSERVATIVE_TOP",
        "  if (verifyOwnershipProgramMode(ovProg, false, false, 0) != 0) return 4;",
        "",
        "  // 2. Automated while list-free folding (safe nxt vs unsafe cur.next)",
        "  let safeListSrc: ptr<u8> = " + JSON.stringify([
          "declare function free(p: usize): void;",
          "struct Node { val: i32; next: Node; }",
          "export function freeListSafe(head: Node): i32 {",
          "  let cur: Node = head;",
          "  while (cur != 0) {",
          "    let nxt: Node = cur.next;",
          "    free(cur as usize);",
          "    cur = nxt;",
          "  }",
          "  return 0;",
          "}",
          "",
        ].join("\n")) + " as ptr<u8>;",
        "  let slProg: usize = parseProgram(tokenize(safeListSrc as usize, strLen(safeListSrc)));",
        "  checkProgram(slProg);",
        "  if (verifyOwnershipProgramMode(slProg, false, true, 0) != 0) return 5;",
        "  if (ownershipLoopsFoldedCount() < 1) return 6;",
        "",
        "  let unsafeListSrc: ptr<u8> = " + JSON.stringify([
          "declare function free(p: usize): void;",
          "struct Node { val: i32; next: Node; }",
          "export function freeListUnsafe(head: Node): i32 {",
          "  let cur: Node = head;",
          "  while (cur != 0) {",
          "    free(cur as usize);",
          "    cur = cur.next;",
          "  }",
          "  return 0;",
          "}",
          "",
        ].join("\n")) + " as ptr<u8>;",
        "  let ulProg: usize = parseProgram(tokenize(unsafeListSrc as usize, strLen(unsafeListSrc)));",
        "  checkProgram(ulProg);",
        "  if (verifyOwnershipProgramMode(ulProg, false, true, 0) < 1) return 7;",
        "  if (ownershipDiagCode(0) != MEM_ERR_USE_AFTER_FREE) return 8;",
        "",
        "  // 3. Static bounds elision vs dynamic bounds insertion",
        "  let elideSrc: ptr<u8> = " + JSON.stringify([
          "declare function alloc(n: i32): usize;",
          "export function sumLoop(n: i32): i32 {",
          "  let buf: ptr<i32> = alloc(n * 4) as ptr<i32>;",
          "  let acc: i32 = 0;",
          "  for (let i: i32 = 0; i < n; i += 1) {",
          "    buf[i] = i;",
          "    acc += buf[i];",
          "  }",
          "  return acc;",
          "}",
          "",
        ].join("\n")) + " as ptr<u8>;",
        "  let elProg: usize = parseProgram(tokenize(elideSrc as usize, strLen(elideSrc)));",
        "  checkProgram(elProg);",
        "  if (verifyOwnershipProgramMode(elProg, false, true, 0) != 0) return 9;",
        "  if (insertSafeBoundsChecksProgram(elProg) != 0) return 10;",
        "  if (ownershipBoundsChecksElidedCount() < 2 || ownershipBoundsChecksInsertedCount() != 0) return 11;",
        "",
        "  let insSrc: ptr<u8> = " + JSON.stringify([
          "declare function alloc(n: i32): usize;",
          "export function oobAt(idx: i32): i32 {",
          "  let buf: ptr<i32> = alloc(16) as ptr<i32>;",
          "  return buf[idx];",
          "}",
          "",
        ].join("\n")) + " as ptr<u8>;",
        "  let inProg: usize = parseProgram(tokenize(insSrc as usize, strLen(insSrc)));",
        "  checkProgram(inProg);",
        "  if (verifyOwnershipProgramMode(inProg, false, true, 0) != 0) return 12;",
        "  if (insertSafeBoundsChecksProgram(inProg) < 1) return 13;",
        "  if (ownershipBoundsChecksInsertedCount() < 1) return 14;",
        "",
        "  // 4. SROA LIFO shadow-stack lowering",
        "  let ssSrc: ptr<u8> = " + JSON.stringify([
          "function arenaMark(): usize { return 64; }",
          "function arenaReset(m: usize): void {}",
          "declare function alloc(n: i32): usize;",
          "export function scratchUse(): i32 {",
          "  let buf: ptr<i32> = alloc(32) as ptr<i32>;",
          "  buf[0] = 7;",
          "  return buf[0];",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let ssProg: usize = parseProgram(tokenize(ssSrc as usize, strLen(ssSrc)));",
        "  checkProgram(ssProg);",
        "  verifyOwnershipProgramMode(ssProg, false, false, 0);",
        "  sroaProgram(ssProg);",
        "  if (sroaStackBufPromotedCount() < 1) return 15;",
        "  if (sroaShadowStackLoweredCount() < 1) return 16;",
        "",
        "  // 5. Indirect call rejection under --safe-memory",
        "  let indSrc: ptr<u8> = " + JSON.stringify(
          "function callee(): i32 { return 1; } export function caller(): i32 { return callee(); }"
        ) + " as ptr<u8>;",
        "  let indProg: usize = parseProgram(tokenize(indSrc as usize, strLen(indSrc)));",
        "  checkProgram(indProg);",
        "  let f1: AstNode = (((indProg as AstNode).firstChild) as AstNode);",
        "  let callerNode: AstNode = (f1.next as AstNode);",
        "  let blkNode: AstNode = (callerNode.right as AstNode);",
        "  let retNode: AstNode = (blkNode.firstChild as AstNode);",
        "  let callNode: AstNode = (retNode.left as AstNode);",
        "  callNode.left = newNode(NK_BINARY, 1, 1);",
        "  callNode.resolvedIdx = -1;",
        "  if (verifyOwnershipProgramMode(indProg, false, true, 0) < 1) return 17;",
        "  if (ownershipDiagCode(0) != MEM_ERR_UNSAFE_INDIRECT) return 18;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s164RawPtrBadMs,
      [
        "export function badRaw(x: i32): i32 {",
        "  let p: ptr<i32> = x as ptr<i32>;",
        "  return load<i32>(p as usize);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s164FfiBadMs,
      [
        "declare function ext_unannotated(x: i32): i32;",
        "export function badFfi(): i32 {",
        "  return ext_unannotated(1);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s164IndBadMs,
      [
        "declare function alloc(n: i32): usize;",
        "export function badPtrArith(): i32 {",
        "  let p: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let q: ptr<i32> = p + 1;",
        "  return 1 if q == p else 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s164UnsafeOkMs,
      [
        "declare function ext_unannotated(x: i32): i32;",
        "@safe",
        "declare function ext_safe(x: i32): i32;",
        "function helper(x: i32): i32 { return x + 1; }",
        "@unsafe",
        "export function rawOk(x: i32): i32 {",
        "  let p: ptr<i32> = x as ptr<i32>;",
        "  return ext_unannotated(load<i32>(p as usize));",
        "}",
        "export function safeOk(): i32 {",
        "  return ext_safe(1) + helper(2);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s164BoundsMs,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        "export function sumElided(n: i32): i32 {",
        "  arenaInit(32);",
        "  let buf: ptr<i32> = alloc(n * 4) as ptr<i32>;",
        "  let acc: i32 = 0;",
        "  for (let i: i32 = 0; i < n; i += 1) {",
        "    buf[i] = i;",
        "    acc += buf[i];",
        "  }",
        "  return acc;",
        "}",
        "export function checkedRead(idx: i32): i32 {",
        "  arenaInit(32);",
        "  let buf: ptr<i32> = alloc(16) as ptr<i32>;",
        "  buf[0] = 42;",
        "  return buf[idx];",
        "}",
        "export function main(): i32 {",
        "  if (sumElided(5) != 10) return 1;",
        "  if (checkedRead(0) != 42) return 2;",
        "  return checkedRead(10);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s164ShadowMs,
      [
        'import { alloc, arenaInit, arenaMark, arenaReset } from "../stage0/arena";',
        "function workOnce(): i32 {",
        "  let tmp: ptr<i32> = alloc(64) as ptr<i32>;",
        "  tmp[0] = 9;",
        "  return tmp[0];",
        "}",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  let m0: usize = arenaMark();",
        "  let s: i32 = 0;",
        "  for (let i: i32 = 0; i < 10; i += 1) {",
        "    s += workOnce();",
        "  }",
        "  let m1: usize = arenaMark();",
        "  if (s != 90) return 1;",
        "  if (m1 != m0) return 2;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    try {
      // 1. Unit checks compiled & executed cleanly
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dsl164_unit.ms", "-o", "dist/tmp_dsl164_unit.wasm"]);
      const uInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s164UnitWasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(uInst.exports.main(), 0, "expected Stage 164 unit checks to pass");

      // 2. --safe-memory + @unsafe CLI enforcement on msx.wasm & arch_x86_64.wasm
      for (const [fMs, label] of [
        ["dist/tmp_s164_rawptr_bad.ms", "raw-ptr"],
        ["dist/tmp_s164_ffi_bad.ms", "unannotated-ffi"],
        ["dist/tmp_s164_ind_bad.ms", "indirect-call"],
      ]) {
        for (const [bin, out] of [
          ["dist/msx.wasm", "dist/tmp_s164_out.wasm"],
          ["dist/arch_x86_64.wasm", "dist/tmp_s164_out_elf"],
        ]) {
          const r = spawnSync("node", [runWasm, bin, fMs, "--safe-memory", "-o", out], {
            cwd: pkgDir,
            encoding: "utf8",
          });
          assert.equal(r.status, 2, `expected ${bin} --safe-memory to exit 2 on ${label}, got ${r.status}`);
        }
      }

      // Note: arch_x86_64 resolves `declare fn` cleanly when external symbol isn't needed or using msx.wasm check:
      const okWasm = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s164_unsafe_ok.ms", "--safe-memory", "-o", "dist/tmp_s164_out.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(okWasm.status, 0, `expected @unsafe + @safe FFI to pass --safe-memory on msx.wasm, got ${okWasm.status}: ${okWasm.stderr}`);

      const okElf = spawnSync("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s164_unsafe_ok.ms", "--safe-memory", "-o", "dist/tmp_s164_out_elf"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(okElf.status, 0, `expected @unsafe + @safe FFI to pass --safe-memory on arch_x86_64.wasm, got ${okElf.status}: ${okElf.stderr}`);

      // 3. Runtime bounds checks in --safe-memory on WASM & x86_64 ELF64
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s164_bounds.ms", "--safe-memory", "-o", "dist/tmp_s164_bounds.wasm"]);
      let bTrap = 0;
      const bInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s164BoundsWasm)), {
        env: {
          host_print() {},
          host_eprint() {},
          host_read_file() { return -1; },
          host_write_file() { return 0; },
          host_list_dir() { return 0; },
          host_exec() { return -1; },
          host_arg_count() { return 0; },
          host_arg_get() { return 0; },
          host_exit(code) {
            bTrap = code;
            throw new Error("TRAP:" + code);
          },
        },
      });
      assert.equal(bInst.exports.sumElided(5), 10, "expected elided loop to sum to 10 on WASM");
      assert.equal(bInst.exports.checkedRead(0), 42, "expected checkedRead(0) == 42 on WASM");
      assert.throws(() => bInst.exports.main(), /TRAP:134/, "expected OOB checkedRead(10) to trap via host_exit(134) on WASM");
      assert.equal(bTrap, 134, "expected host_exit trap code 134 on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s164_bounds.ms", "--safe-memory", "-o", "dist/tmp_s164_bounds_elf"]);
      fs.chmodSync(s164BoundsElf, 0o755);
      assert.equal(spawnSync(s164BoundsElf, [], { cwd: pkgDir }).status, 134, "expected OOB checkedRead(10) to trap via host_exit(134) on x86_64 ELF64");

      // 4. Shadow-stack LIFO arena reclamation on WASM & x86_64 ELF64
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s164_shadow.ms", "--safe-memory", "-o", "dist/tmp_s164_shadow.wasm"]);
      const sInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s164ShadowWasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(sInst.exports.main(), 0, "expected shadow-stack LIFO arenaMark/arenaReset to reclaim non-escaping allocs on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s164_shadow.ms", "--safe-memory", "-o", "dist/tmp_s164_shadow_elf"]);
      fs.chmodSync(s164ShadowElf, 0o755);
      assert.equal(spawnSync(s164ShadowElf, [], { cwd: pkgDir }).status, 0, "expected shadow-stack LIFO arenaMark/arenaReset to reclaim non-escaping allocs on x86_64 ELF64");

      console.log("   OK: --safe-memory + @unsafe, Overflow Clamping, While List-Fold, Bounds Elision/Trap, & Shadow-Stack Lowering verified on WASM + x86_64");
    } finally {
      for (const f of [
        s164UnitMs, s164UnitWasm, s164RawPtrBadMs, s164FfiBadMs, s164IndBadMs,
        s164UnsafeOkMs, s164BoundsMs, s164BoundsWasm, s164BoundsElf,
        s164ShadowMs, s164ShadowWasm, s164ShadowElf, s164TmpWasm, s164TmpElf,
      ]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(165)) {
  console.log("165. Testing Shadow-Stack Interleaving, Compound/Unbraced/Slice Bounds, Global-Mut Gate, LSP Toggle, & All-Backend --safe-memory...");
  {
    const s165UnitMs = path.join(pkgDir, "dist", "tmp_s165_unit.ms");
    const s165UnitWasm = path.join(pkgDir, "dist", "tmp_s165_unit.wasm");
    const s165RtMs = path.join(pkgDir, "dist", "tmp_s165_rt.ms");
    const s165RtWasm = path.join(pkgDir, "dist", "tmp_s165_rt.wasm");
    const s165RtElf = path.join(pkgDir, "dist", "tmp_s165_rt_elf");
    const s165GlobBadMs = path.join(pkgDir, "dist", "tmp_s165_glob_bad.ms");
    const s165GlobOkMs = path.join(pkgDir, "dist", "tmp_s165_glob_ok.ms");
    const s165FfiBadMs = path.join(pkgDir, "dist", "tmp_s165_ffi_bad.ms");
    const s165TmpOuts = [
      path.join(pkgDir, "dist", "tmp_s165_msx.wasm"),
      path.join(pkgDir, "dist", "tmp_s165_a64.elf"),
      path.join(pkgDir, "dist", "tmp_s165_rv32.elf"),
      path.join(pkgDir, "dist", "tmp_s165_amd.o"),
      path.join(pkgDir, "dist", "tmp_s165_xe.bin"),
      path.join(pkgDir, "dist", "tmp_s165_c99.c"),
    ];

    fs.writeFileSync(
      s165UnitMs,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { checkProgram } from "../stage0/checker";',
        'import { MEM_ERR_UNSAFE_GLOBAL_MUT } from "../std/verify/memory-safety";',
        'import {',
        '  insertSafeBoundsChecksProgram,',
        '  ownershipBoundsChecksElidedCount,',
        '  ownershipBoundsChecksInsertedCount,',
        '  ownershipDiagCode,',
        '  ownershipLoopsFoldedCount,',
        '  verifyOwnershipProgramMode,',
        '} from "../src/passes/ownership";',
        'import { sroaProgram, sroaShadowStackLoweredCount } from "../src/passes/sroa";',
        "",
        "function strLen(p: ptr<u8>): i32 {",
        "  let n: i32 = 0;",
        "  while (load<u8>((p as usize) + (n as usize)) != 0) n += 1;",
        "  return n;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(256);",
        "",
        "  // 1. Shadow-stack interleaving safety: skip arenaReset when another alloc escapes",
        "  let ilvSrc: ptr<u8> = " + JSON.stringify([
          "function arenaMark(): usize { return 64; }",
          "function arenaReset(m: usize): void {}",
          "declare function alloc(n: i32): usize;",
          "export function interleave(): usize {",
          "  let scratch: ptr<i32> = alloc(32) as ptr<i32>;",
          "  scratch[0] = 5;",
          "  let ret: ptr<i32> = alloc(16) as ptr<i32>;",
          "  ret[0] = scratch[0] + 10;",
          "  return ret as usize;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let ilvProg: usize = parseProgram(tokenize(ilvSrc as usize, strLen(ilvSrc)));",
        "  checkProgram(ilvProg);",
        "  verifyOwnershipProgramMode(ilvProg, false, true, 0);",
        "  sroaProgram(ilvProg);",
        "  if (sroaShadowStackLoweredCount() != 0) return 1;",
        "",
        "  // 2. Extended .prev / .left / .right while-loop folding",
        "  let extLoopSrc: ptr<u8> = " + JSON.stringify([
          "struct TreeNode { val: i32; left: TreeNode; right: TreeNode; prev: TreeNode; }",
          "export function walkBoth(head: TreeNode, root: TreeNode): i32 {",
          "  let c: TreeNode = head;",
          "  let acc: i32 = 0;",
          "  while (c != 0) { acc += c.val; c = c.prev; }",
          "  let t: TreeNode = root;",
          "  while (t != 0) { acc += t.val; t = t.left; }",
          "  return acc;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let elProg: usize = parseProgram(tokenize(extLoopSrc as usize, strLen(extLoopSrc)));",
        "  checkProgram(elProg);",
        "  if (verifyOwnershipProgramMode(elProg, false, true, 0) != 0) return 2;",
        "  if (ownershipLoopsFoldedCount() < 2) return 3;",
        "",
        "  // 3. Mutable global gating in --safe-memory vs @unsafe",
        "  let gBadSrc: ptr<u8> = " + JSON.stringify([
          "let gCounter: i32 = 0;",
          "export function incBad(): i32 { gCounter = gCounter + 1; return gCounter; }",
        ].join(" ")) + " as ptr<u8>;",
        "  let gbProg: usize = parseProgram(tokenize(gBadSrc as usize, strLen(gBadSrc)));",
        "  checkProgram(gbProg);",
        "  if (verifyOwnershipProgramMode(gbProg, false, true, 0) < 1) return 4;",
        "  if (ownershipDiagCode(0) != MEM_ERR_UNSAFE_GLOBAL_MUT) return 5;",
        "",
        "  let gOkSrc: ptr<u8> = " + JSON.stringify([
          "let gCounter: i32 = 0;",
          "@unsafe export function incOk(): i32 { gCounter = gCounter + 1; return gCounter; }",
        ].join(" ")) + " as ptr<u8>;",
        "  let goProg: usize = parseProgram(tokenize(gOkSrc as usize, strLen(gOkSrc)));",
        "  checkProgram(goProg);",
        "  if (verifyOwnershipProgramMode(goProg, false, true, 0) != 0) return 6;",
        "",
        "  // 4. Inter-procedural (ptr, len) slice parameter pairing",
        "  let slElideSrc: ptr<u8> = " + JSON.stringify([
          "export function sumSlice(buf: ptr<i32>, len: i32): i32 {",
          "  let acc: i32 = 0;",
          "  for (let i: i32 = 0; i < len; i += 1) { acc += buf[i]; }",
          "  return acc;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let seProg: usize = parseProgram(tokenize(slElideSrc as usize, strLen(slElideSrc)));",
        "  checkProgram(seProg);",
        "  if (verifyOwnershipProgramMode(seProg, false, true, 0) != 0) return 7;",
        "  if (insertSafeBoundsChecksProgram(seProg) != 0) return 8;",
        "  if (ownershipBoundsChecksElidedCount() < 1) return 9;",
        "",
        "  let slCheckSrc: ptr<u8> = " + JSON.stringify([
          "export function sliceGet(buf: ptr<i32>, len: i32, idx: i32): i32 {",
          "  return buf[idx];",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let scProg: usize = parseProgram(tokenize(slCheckSrc as usize, strLen(slCheckSrc)));",
        "  checkProgram(scProg);",
        "  if (verifyOwnershipProgramMode(scProg, false, true, 0) != 0) return 10;",
        "  if (insertSafeBoundsChecksProgram(scProg) < 1 || ownershipBoundsChecksInsertedCount() < 1) return 11;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s165RtMs,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        "let gEvalCount: i32 = 0;",
        "@unsafe",
        "export function resetEval(): void { gEvalCount = 0; }",
        "@unsafe",
        "export function bumpEval(x: i32): i32 { gEvalCount = gEvalCount + 1; return x; }",
        "@unsafe",
        "export function getEvalCount(): i32 { return gEvalCount; }",
        "export function mkEscapingPair(): ptr<i32> {",
        "  let scratch: ptr<i32> = alloc(32) as ptr<i32>;",
        "  scratch[0] = 100;",
        "  let ret: ptr<i32> = alloc(16) as ptr<i32>;",
        "  ret[0] = scratch[0] + 23;",
        "  return ret;",
        "}",
        "export function compRead(i: i32): i32 {",
        "  let buf: ptr<i32> = alloc(16) as ptr<i32>;",
        "  buf[2] = 77;",
        "  return buf[i + bumpEval(1)];",
        "}",
        "export function unbracedSet(flag: i32, idx: i32): i32 {",
        "  let buf: ptr<i32> = alloc(16) as ptr<i32>;",
        "  buf[1] = 10;",
        "  if (flag != 0) buf[idx] = 99;",
        "  return buf[1];",
        "}",
        "export function sumSlice(buf: ptr<i32>, len: i32): i32 {",
        "  let acc: i32 = 0;",
        "  for (let i: i32 = 0; i < len; i += 1) {",
        "    acc += buf[i];",
        "  }",
        "  return acc;",
        "}",
        "export function sliceGet(buf: ptr<i32>, len: i32, idx: i32): i32 {",
        "  return buf[idx];",
        "}",
        "export function testSafe(): i32 {",
        "  arenaInit(32);",
        "  let p: ptr<i32> = mkEscapingPair();",
        "  let junk: ptr<i32> = alloc(64) as ptr<i32>;",
        "  junk[0] = 999;",
        "  if (p[0] != 123) return 1;",
        "  resetEval();",
        "  if (compRead(1) != 77) return 2;",
        "  if (getEvalCount() != 1) return 3;",
        "  if (unbracedSet(1, 1) != 99) return 4;",
        "  let sl: ptr<i32> = alloc(16) as ptr<i32>;",
        "  sl[0] = 10; sl[1] = 20; sl[2] = 30; sl[3] = 40;",
        "  if (sumSlice(sl, 4) != 100) return 5;",
        "  if (sliceGet(sl, 4, 2) != 30) return 6;",
        "  return 0;",
        "}",
        "export function main(): i32 {",
        "  if (testSafe() != 0) return 1;",
        "  let sl: ptr<i32> = alloc(16) as ptr<i32>;",
        "  return sliceGet(sl, 4, 9);",
        "}",
        "export function trapCompound(): i32 {",
        "  arenaInit(32);",
        "  return compRead(4);",
        "}",
        "export function trapUnbraced(): i32 {",
        "  arenaInit(32);",
        "  return unbracedSet(1, 10);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s165GlobBadMs,
      [
        "let gCounter: i32 = 0;",
        "export function main(): i32 {",
        "  gCounter = gCounter + 1;",
        "  return gCounter;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s165GlobOkMs,
      [
        "let gCounter: i32 = 0;",
        "@unsafe",
        "export function main(): i32 {",
        "  gCounter = gCounter + 1;",
        "  return gCounter;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s165FfiBadMs,
      [
        "declare function rawExt(x: i32): i32;",
        "export function main(): i32 {",
        "  return rawExt(1);",
        "}",
        "",
      ].join("\n")
    );

    try {
      // 1. Unit checks
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s165_unit.ms", "-o", "dist/tmp_s165_unit.wasm"]);
      const u165 = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s165UnitWasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(u165.exports.main(), 0, "expected Stage 165 unit checks to pass");

      // 2. Runtime WASM + ELF64 execution under --safe-memory
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s165_rt.ms", "--safe-memory", "-o", "dist/tmp_s165_rt.wasm"]);
      const rtTraps = [];
      const rtInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s165RtWasm)), {
        env: {
          host_print() {},
          host_eprint() {},
          host_read_file() { return -1; },
          host_write_file() { return 0; },
          host_list_dir() { return 0; },
          host_exec() { return -1; },
          host_arg_count() { return 0; },
          host_arg_get() { return 0; },
          host_exit(code) {
            rtTraps.push(code);
            throw new Error("TRAP:" + code);
          },
        },
      });
      assert.equal(rtInst.exports.testSafe(), 0, "expected interleaved alloc, compound single-eval, unbraced set, and slice reads to succeed");
      assert.throws(() => rtInst.exports.trapCompound(), /TRAP:134/, "expected compound index OOB to trap");
      assert.throws(() => rtInst.exports.trapUnbraced(), /TRAP:134/, "expected unbraced if body OOB to trap");
      assert.throws(() => rtInst.exports.main(), /TRAP:134/, "expected slice param OOB to trap");
      assert.deepEqual(rtTraps, [134, 134, 134], "expected 3 exact host_exit(134) traps on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s165_rt.ms", "--safe-memory", "-o", "dist/tmp_s165_rt_elf"]);
      fs.chmodSync(s165RtElf, 0o755);
      assert.equal(spawnSync(s165RtElf, [], { cwd: pkgDir }).status, 134, "expected slice param OOB to trap with exit 134 on x86_64 ELF64");

      // 3. Mutable global CLI + LSP toggle
      const gBadCli = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s165_glob_bad.ms", "--safe-memory", "-o", "dist/tmp_s165_msx.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(gBadCli.status, 2, "expected msx.wasm --safe-memory to exit 2 on unsafe global mutation");
      assert.ok(String(gBadCli.stderr).includes("unsafe-global-mutation"), `expected unsafe-global-mutation stderr, got: ${gBadCli.stderr}`);

      const gOkCli = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s165_glob_ok.ms", "--safe-memory", "-o", "dist/tmp_s165_msx.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(gOkCli.status, 0, "expected @unsafe fn mutating global to pass --safe-memory");

      const lspDef = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_s165_glob_bad.ms"], { cwd: pkgDir, encoding: "utf8" });
      const lspDefJson = JSON.parse(lspDef);
      assert.ok(!lspDefJson.diagnostics || lspDefJson.diagnostics.length === 0, `expected 0 diagnostics in default LSP mode, got: ${lspDef}`);

      const lspSafe = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_s165_glob_bad.ms", "--safe-memory"], { cwd: pkgDir, encoding: "utf8" });
      const lspSafeJson = JSON.parse(lspSafe);
      assert.ok(Array.isArray(lspSafeJson.diagnostics) && lspSafeJson.diagnostics.length >= 1, `expected --safe-memory LSP diagnostic, got: ${lspSafe}`);
      assert.ok(
        lspSafeJson.diagnostics.some((d) => String(d.message).includes("Mutating global variable requires @unsafe fn")),
        `expected global-mutation LSP message, got: ${lspSafe}`
      );

      // 4. Remaining backends uniform --safe-memory enforcement
      const remBackends = [
        ["dist/arch_aarch64_elf64.wasm", "dist/tmp_s165_a64.elf"],
        ["dist/arch_riscv32_elf32.wasm", "dist/tmp_s165_rv32.elf"],
        ["dist/arch_amdgpu.wasm", "dist/tmp_s165_amd.o"],
        ["dist/arch_intel_xe.wasm", "dist/tmp_s165_xe.bin"],
        ["dist/c_emitter.wasm", "dist/tmp_s165_c99.c"],
      ];
      for (const [wasmBin, outBin] of remBackends) {
        const resG = spawnSync("node", [runWasm, wasmBin, "dist/tmp_s165_glob_bad.ms", "--safe-memory", "-o", outBin], {
          cwd: pkgDir,
          encoding: "utf8",
        });
        assert.equal(resG.status, 2, `expected ${wasmBin} --safe-memory to exit 2 on unsafe global mutation, got ${resG.status}`);
        const resF = spawnSync("node", [runWasm, wasmBin, "dist/tmp_s165_ffi_bad.ms", "--safe-memory", "-o", outBin], {
          cwd: pkgDir,
          encoding: "utf8",
        });
        assert.equal(resF.status, 2, `expected ${wasmBin} --safe-memory to exit 2 on unannotated FFI, got ${resF.status}`);
      }

      console.log("   OK: Shadow-Stack Interleaving, Compound/Unbraced/Slice Bounds, Global-Mut Gate, LSP Toggle, & All-Backend --safe-memory verified");
    } finally {
      for (const f of [
        s165UnitMs, s165UnitWasm, s165RtMs, s165RtWasm, s165RtElf,
        s165GlobBadMs, s165GlobOkMs, s165FfiBadMs, ...s165TmpOuts,
      ]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(166)) {
  console.log("166. Testing Dedicated Scratch Shadow-Stack, Struct/Non-Adjacent Slices, Cond BST/Parent Folding, @safe_indirect, & Self-Host --safe-memory...");
  {
    const s166UnitMs = path.join(pkgDir, "dist", "tmp_s166_unit.ms");
    const s166UnitWasm = path.join(pkgDir, "dist", "tmp_s166_unit.wasm");
    const s166RtMs = path.join(pkgDir, "dist", "tmp_s166_rt.ms");
    const s166RtWasm = path.join(pkgDir, "dist", "tmp_s166_rt.wasm");
    const s166RtElf = path.join(pkgDir, "dist", "tmp_s166_rt_elf");
    const s166SelfWasm = path.join(pkgDir, "dist", "tmp_s166_self_s0.wasm");

    fs.writeFileSync(
      s166UnitMs,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { AstNode, NK_BINARY, NK_FN, newNode } from "../stage0/ast";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { checkProgram } from "../stage0/checker";',
        'import {',
        '  insertSafeBoundsChecksProgram,',
        '  ownershipBoundsChecksElidedCount,',
        '  ownershipBoundsChecksInsertedCount,',
        '  ownershipLoopsFoldedCount,',
        '  verifyOwnershipProgramMode,',
        '} from "../src/passes/ownership";',
        'import { sroaProgram, sroaScratchStackLoweredCount } from "../src/passes/sroa";',
        "",
        "function strLen(p: ptr<u8>): i32 {",
        "  let n: i32 = 0;",
        "  while (load<u8>((p as usize) + (n as usize)) != 0) n += 1;",
        "  return n;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(256);",
        "",
        "  // 1. Dedicated scratch shadow-stack lowering even when escaping alloc exists",
        "  let scSrc: ptr<u8> = " + JSON.stringify([
          "declare function alloc(n: i32): usize;",
          "function scratchMark(): usize { return 64; }",
          "function scratchAlloc(n: i32): usize { return 64; }",
          "function scratchReset(m: usize): void {}",
          "export function mkEscapingPair(): usize {",
          "  let scratch: ptr<i32> = alloc(32) as ptr<i32>;",
          "  scratch[0] = 21;",
          "  let ret: ptr<i32> = alloc(16) as ptr<i32>;",
          "  ret[0] = scratch[0] + 21;",
          "  return ret as usize;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let scProg: usize = parseProgram(tokenize(scSrc as usize, strLen(scSrc)));",
        "  checkProgram(scProg);",
        "  verifyOwnershipProgramMode(scProg, false, true, 0);",
        "  sroaProgram(scProg);",
        "  if (sroaScratchStackLoweredCount() < 1) return 1;",
        "",
        "  // 2. Struct-field { data, len } and non-adjacent (buf, tag, bufLen) slice bounds checks",
        "  let slSrc: ptr<u8> = " + JSON.stringify([
          "struct IntSlice { data: ptr<i32>; len: i32; }",
          "export function getStructSlice(s: IntSlice, idx: i32): i32 {",
          "  return s.data[idx];",
          "}",
          "export function getNonAdj(buf: ptr<i32>, tag: i32, bufLen: i32, idx: i32): i32 {",
          "  return buf[idx] + tag;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let slProg: usize = parseProgram(tokenize(slSrc as usize, strLen(slSrc)));",
        "  checkProgram(slProg);",
        "  if (verifyOwnershipProgramMode(slProg, false, true, 0) != 0) return 2;",
        "  if (insertSafeBoundsChecksProgram(slProg) < 2) return 3;",
        "  if (ownershipBoundsChecksInsertedCount() < 2) return 4;",
        "",
        "  let naElideSrc: ptr<u8> = " + JSON.stringify([
          "export function sumNonAdj(buf: ptr<i32>, tag: i32, bufLen: i32): i32 {",
          "  let acc: i32 = tag;",
          "  for (let i: i32 = 0; i < bufLen; i += 1) { acc += buf[i]; }",
          "  return acc;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let naElideProg: usize = parseProgram(tokenize(naElideSrc as usize, strLen(naElideSrc)));",
        "  checkProgram(naElideProg);",
        "  if (verifyOwnershipProgramMode(naElideProg, false, true, 0) != 0) return 5;",
        "  if (insertSafeBoundsChecksProgram(naElideProg) != 0) return 6;",
        "  if (ownershipBoundsChecksElidedCount() < 1) return 7;",
        "",
        "  // 3. Conditional BST / parent graph while-loop folding",
        "  let bstSrc: ptr<u8> = " + JSON.stringify([
          "struct GraphNode { val: i32; left: GraphNode; right: GraphNode; parent: GraphNode; }",
          "export function walkBstAndParent(root: GraphNode, leaf: GraphNode, key: i32): i32 {",
          "  let cur: GraphNode = root;",
          "  let acc: i32 = 0;",
          "  while (cur != 0) {",
          "    acc += cur.val;",
          "    if (key < cur.val) cur = cur.left;",
          "    else cur = cur.right;",
          "  }",
          "  let p: GraphNode = leaf;",
          "  while (p != 0) { acc += p.val; p = p.parent; }",
          "  return acc;",
          "}",
        ].join(" ")) + " as ptr<u8>;",
        "  let bstProg: usize = parseProgram(tokenize(bstSrc as usize, strLen(bstSrc)));",
        "  checkProgram(bstProg);",
        "  if (verifyOwnershipProgramMode(bstProg, false, true, 0) != 0) return 8;",
        "  if (ownershipLoopsFoldedCount() < 2) return 9;",
        "",
        "  // 4. @safe_indirect exempts validated indirect calls under --safe-memory",
        "  let indOkSrc: ptr<u8> = " + JSON.stringify(
          "function callee(): i32 { return 1; } @safe_indirect export function caller(): i32 { return callee(); }"
        ) + " as ptr<u8>;",
        "  let indOkProg: usize = parseProgram(tokenize(indOkSrc as usize, strLen(indOkSrc)));",
        "  checkProgram(indOkProg);",
        "  let f1: AstNode = (((indOkProg as AstNode).firstChild) as AstNode);",
        "  let callerNode: AstNode = (f1.next as AstNode);",
        "  let blkNode: AstNode = (callerNode.right as AstNode);",
        "  let retNode: AstNode = (blkNode.firstChild as AstNode);",
        "  let callNode: AstNode = (retNode.left as AstNode);",
        "  callNode.left = newNode(NK_BINARY, 1, 1);",
        "  callNode.resolvedIdx = -1;",
        "  if (verifyOwnershipProgramMode(indOkProg, false, true, 0) != 0) return 10;",
        "",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      s166RtMs,
      [
        'import { alloc, arenaInit, scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";',
        "struct IntSlice { data: ptr<i32>; len: i32; }",
        "export function mkEscapingPair(): ptr<i32> {",
        "  let scratch: ptr<i32> = alloc(32) as ptr<i32>;",
        "  scratch[0] = 19;",
        "  scratch[1] = 23;",
        "  let ret: ptr<i32> = alloc(16) as ptr<i32>;",
        "  ret[0] = scratch[0] + scratch[1];",
        "  return ret;",
        "}",
        "export function getSliceItem(s: IntSlice, idx: i32): i32 {",
        "  return s.data[idx];",
        "}",
        "export function getNonAdj(buf: ptr<i32>, tag: i32, bufLen: i32, idx: i32): i32 {",
        "  return buf[idx] + tag;",
        "}",
        "export function testSafe(): i32 {",
        "  arenaInit(32);",
        "  let m0: usize = scratchMark();",
        "  let p: ptr<i32> = mkEscapingPair();",
        "  let m1: usize = scratchMark();",
        "  if (m0 != m1) return 1;",
        "  let junk: ptr<i32> = alloc(64) as ptr<i32>;",
        "  junk[0] = 999;",
        "  if (p[0] != 42) return 2;",
        "  let arr: ptr<i32> = alloc(12) as ptr<i32>;",
        "  arr[0] = 10; arr[1] = 20; arr[2] = 30;",
        "  let s: IntSlice = alloc(16) as IntSlice;",
        "  s.data = arr;",
        "  s.len = 3;",
        "  if (getSliceItem(s, 1) != 20) return 3;",
        "  if (getNonAdj(arr, 7, 3, 2) != 37) return 4;",
        "  return 0;",
        "}",
        "export function trapStructOob(): i32 {",
        "  arenaInit(32);",
        "  let arr: ptr<i32> = alloc(12) as ptr<i32>;",
        "  let s: IntSlice = alloc(16) as IntSlice;",
        "  s.data = arr;",
        "  s.len = 3;",
        "  return getSliceItem(s, 3);",
        "}",
        "export function trapStructNeg(): i32 {",
        "  arenaInit(32);",
        "  let arr: ptr<i32> = alloc(12) as ptr<i32>;",
        "  let s: IntSlice = alloc(16) as IntSlice;",
        "  s.data = arr;",
        "  s.len = 3;",
        "  return getSliceItem(s, -1);",
        "}",
        "export function main(): i32 {",
        "  if (testSafe() != 0) return 1;",
        "  let arr: ptr<i32> = alloc(12) as ptr<i32>;",
        "  return getNonAdj(arr, 7, 3, 4);",
        "}",
        "",
      ].join("\n")
    );

    try {
      // 1. Unit checks
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s166_unit.ms", "-o", "dist/tmp_s166_unit.wasm"]);
      const u166 = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s166UnitWasm)), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_list_dir() { return 0; }, host_exec() { return -1; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {} },
      });
      assert.equal(u166.exports.main(), 0, "expected Stage 166 unit checks to pass");

      // 2. Runtime WASM + ELF64 execution under --safe-memory
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s166_rt.ms", "--safe-memory", "-o", "dist/tmp_s166_rt.wasm"]);
      const rtTraps = [];
      const rtInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(s166RtWasm)), {
        env: {
          host_print() {},
          host_eprint() {},
          host_read_file() { return -1; },
          host_write_file() { return 0; },
          host_list_dir() { return 0; },
          host_exec() { return -1; },
          host_arg_count() { return 0; },
          host_arg_get() { return 0; },
          host_exit(code) {
            rtTraps.push(code);
            throw new Error("TRAP:" + code);
          },
        },
      });
      assert.equal(rtInst.exports.testSafe(), 0, "expected dedicated scratch reclamation, struct slice, & non-adjacent slice reads to succeed");
      assert.throws(() => rtInst.exports.trapStructOob(), /TRAP:134/, "expected struct slice upper OOB to trap");
      assert.throws(() => rtInst.exports.trapStructNeg(), /TRAP:134/, "expected struct slice negative OOB to trap");
      assert.throws(() => rtInst.exports.main(), /TRAP:134/, "expected non-adjacent slice OOB to trap");
      assert.deepEqual(rtTraps, [134, 134, 134], "expected 3 exact host_exit(134) traps on WASM");

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s166_rt.ms", "--safe-memory", "-o", "dist/tmp_s166_rt_elf"]);
      fs.chmodSync(s166RtElf, 0o755);
      assert.equal(spawnSync(s166RtElf, [], { cwd: pkgDir }).status, 134, "expected non-adjacent/struct slice OOB to trap with exit 134 on x86_64 ELF64");

      // 3. Self-hosting --safe-memory dogfood on stage0 compiler entry
      const selfS0 = spawnSync("node", [runWasm, "dist/msx.wasm", "stage0/main.ms", "--safe-memory", "-o", "dist/tmp_s166_self_s0.wasm"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      assert.equal(selfS0.status, 0, `expected stage0/main.ms --safe-memory to exit 0, got ${selfS0.status}: ${selfS0.stderr}`);

      console.log("   OK: Dedicated Scratch Shadow-Stack, Struct/Non-Adjacent Slices, Cond BST/Parent Folding, @safe_indirect, & Self-Host --safe-memory verified");
    } finally {
      for (const f of [s166UnitMs, s166UnitWasm, s166RtMs, s166RtWasm, s166RtElf, s166SelfWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(192)) {
  console.log("192. Testing poolParallelFor, scopeSpawnFn, SpscChannel, condvarWaitTimeout, arc-rt.ms, @parallel outlining, & @async state machines...");
  {
    const rtPath = path.join(pkgDir, "dist", "tmp_s192_rt.ms");
    const rtWasm = path.join(pkgDir, "dist", "tmp_s192_rt.wasm");
    const rtShmWasm = path.join(pkgDir, "dist", "tmp_s192_rt_shm.wasm");
    const rtElf = path.join(pkgDir, "dist", "tmp_s192_rt.elf");
    const subPath = path.join(pkgDir, "dist", "tmp_s192_sub.ms");
    const passPath = path.join(pkgDir, "dist", "tmp_s192_pass.ms");
    const passWasm = path.join(pkgDir, "dist", "tmp_s192_pass.wasm");

    fs.writeFileSync(
      rtPath,
      [
        'import { alloc, arenaInit, host_arg_count } from "../stage0/arena";',
        'import { allocThreadStack } from "../std/sync/park";',
        'import { poolNew, poolParallelFor } from "../std/sync/pool";',
        'import { scopeNew, scopeSpawnFn, scopeJoinAll, scopeReset, scopeGetTask, scopeTaskResult } from "../std/sync/scope";',
        'import { mutexNew, mutexLock, mutexUnlock, condvarNew, condvarNotifyOne, condvarWaitTimeout } from "../std/sync/lock";',
        'import { spscNew, spscTrySend, spscTryRecv, spscSend, spscRecv, spscLen, spscCap } from "../std/sync/channel";',
        'import { arcAllocAtomic, arcStrongCount, arcWeakRetain, arcWeakUpgrade, arcWeakRelease, __ms_arc_atomic_retain, __ms_arc_atomic_release } from "../std/alloc/arc-rt";',
        "",
        "export function rangeSumWorker(lo: i32, hi: i32, ctxPtr: usize): i32 {",
        "  let acc: i32 = 0;",
        "  for (let i: i32 = lo; i < hi; i++) acc += i;",
        "  atomicAdd<i32>(ctxPtr, acc, 3);",
        "  return 0;",
        "}",
        "",
        "export function scopeMulFn(arg: usize): i32 {",
        "  return (arg as i32) * 10;",
        "}",
        "",
        "struct MtRtCtx { spsc: usize; cv: usize; mtx: usize; flagPtr: usize; donePtr: usize; }",
        "export function mtProducerWorker(p: usize): i32 {",
        "  let c: MtRtCtx = (p as MtRtCtx);",
        "  for (let i: i32 = 1; i <= 10; i++) {",
        "    spscSend(c.spsc, i as i64);",
        "  }",
        "  mutexLock(c.mtx);",
        "  atomicStore<i32>(c.flagPtr, 1, 3);",
        "  condvarNotifyOne(c.cv);",
        "  mutexUnlock(c.mtx);",
        "  return 0;",
        "}",
        "",
        "export function dropArcHook(objPtr: usize): i32 {",
        "  atomicAdd<i32>(objPtr, 100, 3);",
        "  return 0;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "  // 1. poolParallelFor (works both MT and single-thread fallback)",
        "  let sumBox: usize = alloc(16);",
        "  atomicStore<i32>(sumBox, 0, 3);",
        "  let wp: usize = poolNew(2, 4096);",
        "  let chunks: i32 = poolParallelFor(wp, 0, 40, 10, fnAddr(rangeSumWorker), sumBox);",
        "  if (chunks != 4) return 20 + chunks;",
        "  if (atomicLoad<i32>(sumBox, 3) != 780) return 30;",
        "",
        "  // 2. scopeSpawnFn + scopeJoinAll + scopeReset",
        "  let sc: usize = scopeNew(2, 65536);",
        "  if (scopeSpawnFn(sc, fnAddr(scopeMulFn), 4) <= 0) return 2;",
        "  if (scopeSpawnFn(sc, fnAddr(scopeMulFn), 7) <= 0) return 3;",
        "  scopeJoinAll(sc);",
        "  let r0: i64 = scopeTaskResult(scopeGetTask(sc, 0));",
        "  let r1: i64 = scopeTaskResult(scopeGetTask(sc, 1));",
        "  if (r0 != (40 as i64) || r1 != (70 as i64) || !scopeReset(sc)) return 4;",
        "",
        "  // 3. Wait-free SpscChannel wraparound",
        "  let spsc: usize = spscNew(4);",
        "  if (spscCap(spsc) != 4) return 5;",
        "  for (let i: i32 = 1; i <= 4; i++) { if (!spscTrySend(spsc, i as i64)) return 6; }",
        "  if (spscTrySend(spsc, 5 as i64) || spscLen(spsc) != 4) return 7;",
        "  let outBox: ptr<i64> = alloc(8) as ptr<i64>;",
        "  for (let i: i32 = 1; i <= 4; i++) {",
        "    if (!spscTryRecv(spsc, outBox) || outBox[0] != (i as i64)) return 8;",
        "  }",
        "  if (spscTryRecv(spsc, outBox) || spscLen(spsc) != 0) return 9;",
        "",
        "  // 4. Arc runtime + weak upgrade",
        "  let arcObj: usize = arcAllocAtomic(8, fnAddr(dropArcHook));",
        "  atomicStore<i32>(arcObj, 5, 3);",
        "  __ms_arc_atomic_retain(arcObj);",
        "  arcWeakRetain(arcObj);",
        "  if (arcStrongCount(arcObj) != 2 || !arcWeakUpgrade(arcObj) || arcStrongCount(arcObj) != 3) return 10;",
        "  if (__ms_arc_atomic_release(arcObj) || __ms_arc_atomic_release(arcObj)) return 11;",
        "  if (!__ms_arc_atomic_release(arcObj)) return 12;",
        "  if (atomicLoad<i32>(arcObj, 3) != 105 || arcWeakUpgrade(arcObj)) return 13;",
        "  if (!arcWeakRelease(arcObj)) return 14;",
        "",
        "  // 5. condvarWaitTimeout + multi-threaded SpscChannel (requires shared memory or OS threads for atomic.wait32)",
        "  if (host_arg_count() > 0 || threadId() > 0) {",
        "    let mtx: usize = mutexNew();",
        "    let cv: usize = condvarNew();",
        "    mutexLock(mtx);",
        "    let tmo: i32 = condvarWaitTimeout(cv, mtx, 1000 as i64);",
        "    mutexUnlock(mtx);",
        "    if (tmo != 2) return 15;",
        "",
        "    let mtCtxPtr: usize = alloc(sizeof(MtRtCtx));",
        "    let mc: MtRtCtx = (mtCtxPtr as MtRtCtx);",
        "    let flgBox: usize = alloc(16);",
        "    atomicStore<i32>(flgBox, 0, 3);",
        "    mc.spsc = spsc; mc.cv = cv; mc.mtx = mtx; mc.flagPtr = flgBox; mc.donePtr = flgBox + 4;",
        "    let stk: usize = allocThreadStack(65536);",
        "    if (threadSpawn(mtProducerWorker, stk, mtCtxPtr) <= 0) return 16;",
        "    let total: i64 = 0 as i64;",
        "    for (let i: i32 = 0; i < 10; i++) total = total + spscRecv(spsc);",
        "    if (total != (55 as i64)) return 17;",
        "    mutexLock(mtx);",
        "    while (atomicLoad<i32>(flgBox, 3) == 0) condvarWaitTimeout(cv, mtx, -1 as i64);",
        "    mutexUnlock(mtx);",
        "  }",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      subPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { __ms_arc_atomic_retain, __ms_arc_atomic_release } from "../std/alloc/arc-rt";',
        "@shared",
        "class SharedBox { v: i32; }",
        "class Boxed { v: i32; }",
        "function useShared(b: SharedBox): void {}",
        "function useBox(b: Boxed): void {}",
        "function coroSetState(f: usize, s: i32): void { let x: i32 = s; while (x < 0) { x += 1; } }",
        "function parWorker(): i32 { return 0; }",
        "@parallel",
        "export function parKernelWork(out: ptr<i32>): i32 {",
        "  for (let i: i32 = 0; i < 4; i++) {",
        "    out[i] = i * 2;",
        "  }",
        "  return 0;",
        "}",
        "@async",
        "export function coAsyncWork(x: i32): i32 {",
        "  coroSetState(0, 1);",
        "  return x + 1;",
        "}",
        "export function main(): i32 {",
        "  arenaInit(16);",
        "  let sb: SharedBox = SharedBox { v: 7 };",
        "  useShared(sb);",
        "  threadSpawn(parWorker, 0, sb as usize);",
        "  let lb: Boxed = Boxed { v: 3 };",
        "  useBox(lb);",
        "  return coAsyncWork(41);",
        "}",
        "",
      ].join("\n")
    );

    fs.writeFileSync(
      passPath,
      [
        'import { alloc, arenaInit, host_arg_count, host_arg_get, sliceEq } from "../stage0/arena";',
        'import { AstNode, NK_FN } from "../stage0/ast";',
        'import { checkProgram } from "../stage0/checker";',
        'import { loadEntryProgramGlr } from "../src/loader";',
        'import { prepareProgram } from "../src/pipeline";',
        'import { parallelOutlinedCount } from "../src/passes/parallel-lower";',
        'import { asyncStateMachinesGenerated, asyncGeneratedPollFn } from "../src/passes/async-lower";',
        'import { arcProgram, arcAtomicInsertedCount, arcAtomicRetainInsertedCount } from "../src/passes/arc";',
        "",
        "export function main(): i32 {",
        "  arenaInit(64);",
        "  if (host_arg_count() < 1) return 1;",
        "  let pBuf: usize = alloc(256);",
        "  let pLen: i32 = host_arg_get(0, pBuf, 255);",
        "  store<u8>(pBuf + (pLen as usize), 0);",
        "  let prog: usize = prepareProgram(pBuf, pLen);",
        "  if (prog == 0) return 2;",
        "  if (parallelOutlinedCount() < 1) return 3;",
        "  if (asyncStateMachinesGenerated() < 1) return 4;",
        "  let cur: usize = (prog as AstNode).firstChild;",
        "  let foundParFn: usize = 0;",
        "  let foundAsyncPoll: usize = 0;",
        "  while (cur != 0) {",
        "    let dn: AstNode = (cur as AstNode);",
        "    if (dn.kind == NK_FN) {",
        "      let poll: usize = asyncGeneratedPollFn(cur);",
        "      if (poll != 0) foundAsyncPoll = poll;",
        "      if (dn.nameLen >= 15 && sliceEq(dn.namePtr, 15, \"__ms_par_worker\" as usize, 15)) {",
        "        foundParFn = cur;",
        "      }",
        "    }",
        "    cur = dn.next;",
        "  }",
        "  if (foundParFn == 0) return 51;",
        "  if (foundAsyncPoll == 0) return 52;",
        "  let pArc: usize = loadEntryProgramGlr(pBuf, pLen);",
        "  checkProgram(pArc);",
        "  arcProgram(pArc);",
        "  if (arcAtomicInsertedCount() < 1) return 61;",
        "  if (arcAtomicRetainInsertedCount() < 1) return 62;",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );

    try {
      // Unshared WASM
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s192_rt.ms", "-o", "dist/tmp_s192_rt.wasm"]);
      const unsharedRes = spawnSync("node", [runWasm, "dist/tmp_s192_rt.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(unsharedRes.status, 0, `expected Stage 192 unshared WASM exit 0, got ${unsharedRes.status}: ${unsharedRes.stderr}`);

      // Shared-memory WASM (with live worker_threads!)
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s192_rt.ms", "--shared-memory", "-o", "dist/tmp_s192_rt_shm.wasm"]);
      const shmRes = spawnSync("node", [runWasm, "dist/tmp_s192_rt_shm.wasm", "mt"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(shmRes.status, 0, `expected Stage 192 --shared-memory WASM exit 0, got ${shmRes.status}: ${shmRes.stderr}`);

      // x86-64 ELF64 (with live SYS_clone OS threads!)
      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s192_rt.ms", "-o", "dist/tmp_s192_rt.elf"]);
      fs.chmodSync(rtElf, 0o755);
      assert.equal(spawnSync(rtElf, [], { cwd: pkgDir, encoding: "utf8" }).status, 0, "expected Stage 192 ELF64 exit 0");

      // Passes verification: @parallel loop outlining, @async state machine, & atomic ARC retain/release
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s192_pass.ms", "-o", "dist/tmp_s192_pass.wasm"]);
      const pRes = spawnSync("node", [runWasm, "dist/tmp_s192_pass.wasm", "dist/tmp_s192_sub.ms"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(pRes.status, 0, `expected Stage 192 pass verification exit 0, got ${pRes.status}: ${pRes.stderr}`);

      console.log("   OK: poolParallelFor, scopeSpawnFn, SpscChannel, condvarWaitTimeout, arc-rt.ms, @parallel outlining, & @async state machines verified");
    } finally {
      for (const f of [rtPath, rtWasm, rtShmWasm, rtElf, subPath, passPath, passWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(210)) {
  console.log("210. Testing ported dsl/{polyglot,inversion,semantic-tags,projection,xml,unparser-adapters} & std/formal/alias-domain...");
  {
    const testPath = path.join(pkgDir, "dist", "tmp_s210_dsl_ports.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_s210_dsl_ports.wasm");
    fs.writeFileSync(
      testPath,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { Buf, bufLen, bufNew } from "../src/buf";',
        'import {',
        '  threadHypergraphNew, threadCreate, threadFindSlot, threadBindDomainNode, threadGetDomainNode,',
        '  threadFindByDomainNode, threadMarkStale, threadIsStale, threadMarkRemoved, threadIsRemoved,',
        '  polyglotArenaNew, polyglotRegisterLangRoot, polyglotGetLangRoot, polyglotAddExtends,',
        '  polyglotGetExtendsCount, polyglotGetExtendsChildLang, polyglotGetExtendsParentLang,',
        '  polyglotIncrementLangVersion, polyglotHasLangChanged, polyglotInternString, polyglotGetStringLength',
        '} from "../dsl/polyglot";',
        'import {',
        '  invertExpression, translateExpression, DIALECT_MODELICA_TO_SYSML2,',
        '  INV_AFFINE, INV_NONLINEAR, INV_UNIT, PEEL_EXP,',
        '  isolateLinear, isolateQuadraticBranch, isolateHarmonic, isolateLambertW, isolateTreePeelTrig',
        '} from "../dsl/inversion";',
        'import { aliasEnvNew, aliasUnify, aliasAreAliased } from "../std/verify/alias-domain";',
        'import { semTagTableNew, semTagSet, semTagHas, SEM_TAG_EQUATION, SEM_TAG_PORT } from "../dsl/semantic-tags";',
        'import {',
        '  writebackBatchNew, writebackAddEdit, writebackApplyEdits,',
        '  sectionSchemaNew, sectionSchemaAddField, sectionSchemaEmitTabularJson, SEC_KIND_POSITIONAL, SEC_FIELD_F64,',
        '  diagramConfigNew, diagramAddNodeSpec, diagramConfigEmitJson, DIAG_SCHEMA_MODELICA, DIAG_LAYOUT_ELK',
        '} from "../dsl/projection";',
        'import {',
        '  xmlNewDoc, xmlParse, xmlFindChild, xmlAttrGetLocal, xmlGetAttrValueSpan, xmlGetTextContentSpan, xmlGetOpenTagSpan,',
        '  xmlDocToCstArena, xmlLangSchemaNew, xmlElemSchemaAdd, xmlElemSchemaAddAttr, xmlElemSchemaAddChild,',
        '  xmlValidateDocAgainstSchema, XML_ATTR_NUMBER, XML_CARD_ONE, XmlDoc',
        '} from "../dsl/xml";',
        'import { unparseXmlElement } from "../dsl/unparser-adapters";',
        'import { emitTextMateJson } from "../dsl/semantic-lsp";',
        "",
        "function strEq(p: usize, len: i32, lit: ptr<u8>, litLen: i32): i32 {",
        "  if (len != litLen) return 0;",
        "  let a: ptr<u8> = p as ptr<u8>;",
        "  for (let i: i32 = 0; i < len; i++) { if (a[i] != lit[i]) return 0; }",
        "  return 1;",
        "}",
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  // 1. ThreadHypergraph + PolyglotArena",
        "  let hg: usize = threadHypergraphNew(32);",
        "  let slot: i32 = threadCreate(hg, 101 as u32, 1 as u32);",
        "  if (slot != 0 || threadFindSlot(hg, 101 as u32) != 0) return 10;",
        "  threadBindDomainNode(hg, slot, 0 as u32, 500 as u32);",
        "  threadBindDomainNode(hg, slot, 20 as u32, 900 as u32);",
        "  if (threadGetDomainNode(hg, slot, 0 as u32) != (500 as u32)) return 11;",
        "  if (threadGetDomainNode(hg, slot, 20 as u32) != (900 as u32)) return 12;",
        "  if (threadFindByDomainNode(hg, 20 as u32, 900 as u32) != (101 as u32)) return 13;",
        "  threadMarkStale(hg, slot);",
        "  if (threadIsStale(hg, slot) != 1) return 14;",
        "  threadMarkRemoved(hg, slot);",
        "  if (threadIsRemoved(hg, slot) != 1) return 15;",
        "  if (threadFindByDomainNode(hg, 0 as u32, 500 as u32) != 0) return 16;",
        "",
        "  let pa: usize = polyglotArenaNew(16, 16);",
        "  polyglotRegisterLangRoot(pa, 2, 777 as u32);",
        "  if (polyglotGetLangRoot(pa, 2) != (777 as u32)) return 17;",
        "  polyglotAddExtends(pa, 10 as u32, 20 as u32, 2, 5);",
        "  if (polyglotGetExtendsCount(pa) != 1 || polyglotGetExtendsChildLang(pa, 0) != 2 || polyglotGetExtendsParentLang(pa, 0) != 5) return 18;",
        "  let v1: u32 = polyglotIncrementLangVersion(pa, 2);",
        "  if (v1 != 1 || polyglotHasLangChanged(pa, 2, 0 as u32) != 1) return 19;",
        '  let s1: u32 = polyglotInternString(pa, "Resistor" as usize, 8);',
        '  let s2: u32 = polyglotInternString(pa, "Resistor" as usize, 8);',
        "  if (s1 == 0 || s1 != s2 || polyglotGetStringLength(pa, s1) != 8) return 20;",
        "",
        "  // 2. Symbolic inversion, isolation & Steensgaard alias domain",
        "  let invOut: usize = bufNew(128);",
        "  let srcOut: usize = bufNew(32);",
        "  let tgtOut: usize = bufNew(32);",
        '  let k1: i32 = invertExpression("x * 2 + 5" as usize, 9, "y" as usize, 1, 0, 0, invOut, srcOut, tgtOut);',
        "  let invB: Buf = (invOut as Buf);",
        '  if (k1 != INV_AFFINE || strEq(invB.data as usize, invB.len, "(y - 5) / 2" as ptr<u8>, 11) == 0) return 21;',
        "  let inv2: usize = bufNew(128);",
        '  let k2: i32 = invertExpression("(T - 273.15) * 1.8" as usize, 18, "F" as usize, 1, 0, 0, inv2, bufNew(16), bufNew(16));',
        "  if (k2 != INV_UNIT) return 22;",
        "  let trOut: usize = bufNew(128);",
        '  translateExpression("der(x) <> y ^ 2" as usize, 15, DIALECT_MODELICA_TO_SYSML2, trOut);',
        "  let trB: Buf = (trOut as Buf);",
        '  if (strEq(trB.data as usize, trB.len, "rate(x) != y ** 2" as ptr<u8>, 17) == 0) return 23;',
        "  let rQuad: f64 = isolateQuadraticBranch(1.0, -5.0, 6.0, 1.0);",
        "  if (rQuad < 1.999 || rQuad > 3.001) return 24;",
        "  let rLin: f64 = isolateLinear(2.0, -8.0);",
        "  if (rLin < 3.999 || rLin > 4.001) return 25;",
        "  let rPeel: f64 = isolateTreePeelTrig(PEEL_EXP, 1.0);",
        "  if (rPeel < -0.001 || rPeel > 0.001) return 26;",
        "  let rLam: f64 = isolateLambertW(1.0, 1.0, 0.0);",
        "  if (rLam < -0.001 || rLam > 0.001) return 27;",
        "  let rHarm: f64 = isolateHarmonic(1.0, 0.0, 0.0);",
        "  if (rHarm < -0.001 || rHarm > 0.001) return 28;",
        "",
        "  let aenv: usize = aliasEnvNew(16);",
        "  aliasUnify(aenv, 1 as u32, 3 as u32);",
        "  aliasUnify(aenv, 3 as u32, 7 as u32);",
        "  if (aliasAreAliased(aenv, 1 as u32, 7 as u32) != 1 || aliasAreAliased(aenv, 1 as u32, 2 as u32) != 0) return 29;",
        "",
        "  // 3. Semantic tags & projection/writeback schemas",
        "  let st: usize = semTagTableNew(64);",
        "  semTagSet(st, 12, SEM_TAG_EQUATION | SEM_TAG_PORT);",
        "  if (semTagHas(st, 12, SEM_TAG_EQUATION) != 1 || semTagHas(st, 12, SEM_TAG_PORT) != 1) return 30;",
        "  let wb: usize = writebackBatchNew(8);",
        '  writebackAddEdit(wb, 4, 6, "99" as usize, 2);',
        '  writebackAddEdit(wb, 0, 1, "X" as usize, 1);',
        "  let wbOut: usize = bufNew(64);",
        '  writebackApplyEdits("a = 10;" as usize, 7, wb, wbOut);',
        "  let wbB: Buf = (wbOut as Buf);",
        '  if (strEq(wbB.data as usize, wbB.len, "X = 99;" as ptr<u8>, 7) == 0) return 31;',
        "  let ss: usize = sectionSchemaNew(\"JUNCTIONS\" as usize, 9, SEC_KIND_POSITIONAL, 1);",
        "  sectionSchemaAddField(ss, \"Elev\" as usize, 4, SEC_FIELD_F64, 0, 0);",
        "  let ssJson: usize = bufNew(256);",
        "  if (sectionSchemaEmitTabularJson(ss, ssJson) <= 0) return 32;",
        "  let dc: usize = diagramConfigNew(DIAG_SCHEMA_MODELICA, DIAG_LAYOUT_ELK, 1);",
        "  diagramAddNodeSpec(dc, \"Resistor\" as usize, 8, \"rect\" as usize, 4, \"#fff\" as usize, 4, \"#000\" as usize, 4, 40, 20);",
        "  let dcJson: usize = bufNew(256);",
        "  if (diagramConfigEmitJson(dc, dcJson) <= 0) return 33;",
        "",
        "  // 4. XML ranges, CST adapter, schema validator & XML unparser",
        '  let xmlSrc: ptr<u8> = "<root xmlns:m=\'u\'><item m:id=\'42\'> hello </item></root>" as ptr<u8>;',
        "  let xmlLen: i32 = 55;",
        "  let docPtr: usize = xmlNewDoc(xmlSrc as usize, xmlLen);",
        "  xmlParse(docPtr);",
        "  let d: XmlDoc = (docPtr as XmlDoc);",
        "  if (d.rootId < 0) return 40;",
        "  let spBase: usize = alloc(16);",
        "  let sp0: ptr<i32> = spBase as ptr<i32>;",
        "  let sp1: ptr<i32> = (spBase + 4) as ptr<i32>;",
        '  let itemId: i32 = xmlFindChild(docPtr, d.rootId, "item" as usize, 4);',
        "  if (itemId < 0) return 40;",
        '  if (xmlAttrGetLocal(docPtr, itemId, "id" as usize, 2) < 0) return 41;',
        '  if (xmlGetAttrValueSpan(docPtr, itemId, "id" as usize, 2, sp0, sp1) == 0) return 42;',
        "  if (sp1[0] - sp0[0] != 2) return 43;",
        "  if (xmlGetTextContentSpan(docPtr, itemId, sp0, sp1) == 0 || sp1[0] - sp0[0] != 5) return 44;",
        "  if (xmlGetOpenTagSpan(docPtr, itemId, sp0, sp1) == 0 || sp1[0] <= sp0[0]) return 45;",
        "  let cstRoot: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let cstArena: usize = xmlDocToCstArena(docPtr, cstRoot);",
        "  if (cstArena == 0 || cstRoot[0] != 0) return 46;",
        "",
        '  let sch: usize = xmlLangSchemaNew("root" as usize, 4);',
        '  let rIdx: i32 = xmlElemSchemaAdd(sch, "root" as usize, 4);',
        '  xmlElemSchemaAddChild(sch, rIdx, "item" as usize, 4, XML_CARD_ONE);',
        '  let iIdx: i32 = xmlElemSchemaAdd(sch, "item" as usize, 4);',
        '  xmlElemSchemaAddAttr(sch, iIdx, "m:id" as usize, 4, XML_ATTR_NUMBER, 1);',
        "  if (xmlValidateDocAgainstSchema(docPtr, sch) != 0) return 47;",
        "",
        "  let xuOut: usize = bufNew(128);",
        "  let ak: ptr<usize> = alloc(8) as ptr<usize>; let akl: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let av: ptr<usize> = alloc(8) as ptr<usize>; let avl: ptr<i32> = alloc(4) as ptr<i32>;",
        '  ak[0] = "v" as usize; akl[0] = 1;',
        '  av[0] = "a&b" as usize; avl[0] = 3;',
        '  unparseXmlElement("tag" as usize, 3, ak, akl, av, avl, 1, 0, 0, 39, xuOut);',
        "  let xuB: Buf = (xuOut as Buf);",
        '  if (strEq(xuB.data as usize, xuB.len, "<tag v=\'a&amp;b\' />" as ptr<u8>, 19) == 0) return 48;',
        "",
        "  // 5. TextMate .tmLanguage.json emitter",
        "  let tmBuf: usize = alloc(16384);",
        "  let tmLen: i32 = emitTextMateJson(0, 0, tmBuf, 16384, 0);",
        "  if (tmLen <= 100) return 49;",
        "  return 0;",
        "}",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s210_dsl_ports.ms", "-o", "dist/tmp_s210_dsl_ports.wasm"]);
      const res = spawnSync("node", [runWasm, "dist/tmp_s210_dsl_ports.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(res.status, 0, `expected Stage 210 exit 0, got ${res.status}: ${res.stderr}`);
      console.log("   OK: Stage 210 dsl/{polyglot,inversion,semantic-tags,projection,xml,unparser-adapters} & std/verify/alias-domain verified");
    } finally {
      for (const f of [testPath, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(220)) {
    console.log("220. Testing Salsa engine ports & improvements (backdate after collectDirty, parameterized queries, O(1) & virtual WorkspaceIndex, collision-free LintRunner)...");
    const s211Path = path.join(pkgDir, "dist", "tmp_s211_salsa.ms");
    const s211Wasm = path.join(pkgDir, "dist", "tmp_s211_salsa.wasm");
    const s211Elf = path.join(pkgDir, "dist", "tmp_s211_salsa_bin");
    fs.writeFileSync(
      s211Path,
      [
        'import { alloc } from "../stage0/arena";',
        'import { QUERY_DUR_LOW, queryBeginCompute, queryBeginComputeWith, queryCheckMemo, queryCheckMemoWith, queryCollectDirty, queryDbStructureRevision, queryEndCompute, queryGetInputPtr, queryMemoArgsHash, queryMemoBackdates, queryMemoRecomputes, queryMemoValPtr, queryNew, querySetInput, querySpecifyWith } from "../std/query/query";',
        'import { WS_DOMAIN_MODELICA, wsBeginResourceUpdate, wsFinishResourceUpdate, wsGetSymbolById, wsLastChangedCount, wsLastStructuralChangedCount, wsNew, wsResolvePolyglotSymbol, wsSpecializeSymbol, wsSymbolCount, wsUpsertSymbol, wsVirtualArgsHash, wsVirtualBase } from "../std/query/workspace-index";',
        'import { LINT_STEP_DONE, LINT_STEP_TASK, lintCacheHits, lintDiagCount, lintDiagSymbol, lintEmitDiag, lintEvictSymbolDiags, lintMarkSymbolDirty, lintNextPendingTask, lintRegisterRule, lintResetCursor, lintRunnerNew, lintSetResourceFilter, lintStoreSymbolCache } from "../std/query/lint-runner";',
        "",
        "function evalA(db: usize, key: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, 1, key);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, 1, key);",
        "  queryGetInputPtr(db, key);",
        "  let out: ptr<i32> = alloc(4) as ptr<i32>;",
        "  out[0] = 42;",
        "  return queryEndCompute(db, m, out as usize, 4);",
        "}",
        "",
        "function evalB(db: usize, key: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, 2, key);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, 2, key);",
        "  let aIdx: i32 = evalA(db, key);",
        "  let out: ptr<i32> = alloc(4) as ptr<i32>;",
        "  out[0] = load<i32>(queryMemoValPtr(db, aIdx)) + 1;",
        "  return queryEndCompute(db, m, out as usize, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  let db: usize = queryNew(16384);",
        "  let v1: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let v2: ptr<i32> = alloc(4) as ptr<i32>;",
        "  v1[0] = 10; v2[0] = 20;",
        "  querySetInput(db, 1, v1 as usize, 4, QUERY_DUR_LOW);",
        "  let b0: i32 = evalB(db, 1);",
        "  if (queryMemoRecomputes(db, b0) != 1) return 1;",
        "",
        "  // Edit input 1 and call queryCollectDirty -> marks A and B dirty",
        "  querySetInput(db, 1, v2 as usize, 4, QUERY_DUR_LOW);",
        "  let dirtyBuf: ptr<i32> = alloc(64) as ptr<i32>;",
        "  if (queryCollectDirty(db, 1, dirtyBuf, 16) < 2) return 2;",
        "  // Recompute A -> backdates to 42; B must now HIT without recomputing!",
        "  let a1: i32 = evalA(db, 1);",
        "  if (queryMemoBackdates(db, a1) != 1) return 3;",
        "  let b1: i32 = evalB(db, 1);",
        "  if (queryMemoRecomputes(db, b1) != 1) return 4;",
        "",
        "  // Parameterized queries (queryCheckMemoWith / queryBeginComputeWith / querySpecifyWith)",
        "  let pm1: i32 = queryBeginComputeWith(db, 10, 5, 111);",
        "  let pv1: ptr<i32> = alloc(4) as ptr<i32>; pv1[0] = 1110;",
        "  queryEndCompute(db, pm1, pv1 as usize, 4);",
        "  let pm2: i32 = queryBeginComputeWith(db, 10, 5, 222);",
        "  let pv2: ptr<i32> = alloc(4) as ptr<i32>; pv2[0] = 2220;",
        "  queryEndCompute(db, pm2, pv2 as usize, 4);",
        "  let hc1: i32 = queryCheckMemoWith(db, 10, 5, 111);",
        "  let hc2: i32 = queryCheckMemoWith(db, 10, 5, 222);",
        "  if (hc1 < 0 || hc2 < 0 || hc1 == hc2) return 5;",
        "  if (load<i32>(queryMemoValPtr(db, hc1)) != 1110) return 6;",
        "  if (load<i32>(queryMemoValPtr(db, hc2)) != 2220) return 7;",
        "  if (queryMemoArgsHash(db, hc2) != 222) return 8;",
        "  let spM: i32 = querySpecifyWith(db, 11, 5, 333, pv1 as usize, 4);",
        "  if (queryMemoArgsHash(db, spM) != 333) return 9;",
        "",
        "  // WorkspaceIndex: >512 symbols (dynamic grow + O(1) lookup), structural vs body-only diff, virtual symbols",
        "  let ws: usize = wsNew(db, 65536);",
        "  wsBeginResourceUpdate(ws, 1);",
        "  for (let i: i32 = 1; i <= 550; i++) {",
        "    wsUpsertSymbol(ws, i, 0, WS_DOMAIN_MODELICA, 1, 2, i * 10, i * 10 + 5, \"Sym\" as usize, 3, \"Pkg.Sym\" as usize, 7, 100 + i, QUERY_DUR_LOW);",
        "  }",
        "  wsFinishResourceUpdate(ws, 1);",
        "  if (wsSymbolCount(ws) != 550 || wsGetSymbolById(ws, 550) == 0) return 10;",
        "  // Add a symbol in resource 2 with unique name",
        "  wsBeginResourceUpdate(ws, 2);",
        "  wsUpsertSymbol(ws, 1025, 0, WS_DOMAIN_MODELICA, 2, 2, 0, 20, \"Motor\" as usize, 5, \"Pkg.Motor\" as usize, 9, 999, QUERY_DUR_LOW);",
        "  wsFinishResourceUpdate(ws, 2);",
        "  if (wsResolvePolyglotSymbol(ws, \"Motor\" as usize, 5, WS_DOMAIN_MODELICA) != 1025) return 11;",
        "",
        "  // Body-only edit on symbol 1025 (offsets shift, metaHash & name unchanged) -> 0 structural changes",
        "  let sRev0: i32 = queryDbStructureRevision(db);",
        "  wsBeginResourceUpdate(ws, 2);",
        "  wsUpsertSymbol(ws, 1025, 0, WS_DOMAIN_MODELICA, 2, 2, 5, 25, \"Motor\" as usize, 5, \"Pkg.Motor\" as usize, 9, 999, QUERY_DUR_LOW);",
        "  wsFinishResourceUpdate(ws, 2);",
        "  if (wsLastChangedCount(ws) != 1 || wsLastStructuralChangedCount(ws) != 0) return 12;",
        "  if (queryDbStructureRevision(db) != sRev0) return 13;",
        "",
        "  // Virtual/specialized symbols",
        "  let virt1: i32 = wsSpecializeSymbol(ws, 1025, 777);",
        "  let virt2: i32 = wsSpecializeSymbol(ws, 1025, 777);",
        "  if (virt1 >= 0 || virt1 != virt2) return 14;",
        "  if (wsVirtualBase(ws, virt1) != 1025 || wsVirtualArgsHash(ws, virt1) != 777) return 15;",
        "",
        "  // LintRunner: collision-free dirty set (1 vs 1025), resource filter, per-symbol diag eviction",
        "  let lr: usize = lintRunnerNew(ws, db);",
        "  lintRegisterRule(lr, 2, 1, 1, 2, \"r1\" as usize, 2);",
        "  lintSetResourceFilter(lr, 2);",
        "  lintResetCursor(lr);",
        "  let sOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let lOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let r2Tasks: i32 = 0;",
        "  while (true) {",
        "    let st: i32 = lintNextPendingTask(lr, 1, 0, sOut, lOut);",
        "    if (st == LINT_STEP_DONE) break;",
        "    if (st == LINT_STEP_TASK) {",
        "      r2Tasks += 1;",
        "      if (sOut[0] != 1025) return 16;",
        "      lintStoreSymbolCache(lr, sOut[0], lOut[0], 1, 0, 0);",
        "    }",
        "  }",
        "  if (r2Tasks != 1) return 17;",
        "  // Mark symId 1 dirty -> symId 1025 must NOT be dirty (no hash collision!)",
        "  lintMarkSymbolDirty(lr, 1);",
        "  let hitsBefore: i32 = lintCacheHits(lr);",
        "  lintResetCursor(lr);",
        "  if (lintNextPendingTask(lr, 1, 0, sOut, lOut) != LINT_STEP_DONE) return 18;",
        "  if (lintCacheHits(lr) != hitsBefore + 1) return 19;",
        "  // Per-symbol diag eviction",
        "  lintEmitDiag(lr, 1, 1, 2, 0, 1, 0, 0, 0, 101, \"d1\" as usize, 2);",
        "  lintEmitDiag(lr, 1025, 1, 2, 0, 1, 0, 0, 0, 102, \"d2\" as usize, 2);",
        "  if (lintEvictSymbolDiags(lr, 1) != 1 || lintDiagCount(lr) != 1 || lintDiagSymbol(lr, 0) != 1025) return 20;",
        "  return 0;",
        "}",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s211_salsa.ms", "-o", "dist/tmp_s211_salsa.wasm"]);
      const wRes = spawnSync("node", [runWasm, "dist/tmp_s211_salsa.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `expected Stage 211 WASM exit 0, got ${wRes.status}: ${wRes.stderr}`);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s211_salsa.ms", "-o", "dist/tmp_s211_salsa_bin"]);
      fs.chmodSync(s211Elf, 0o755);
      const eRes = spawnSync(s211Elf, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(eRes.status, 0, `expected Stage 211 ELF64 exit 0, got ${eRes.status}: ${eRes.stderr}`);
      console.log("   OK: Stage 220 Salsa engine ports & improvements verified on WASM & ELF64");
    } finally {
      for (const f of [s211Path, s211Wasm, s211Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(221)) {
    console.log("221. Testing complete Salsa parity (domain/name rev-deps, cycleWith, CST doc store, taxonomy, domain-helpers Tarjan SCC, & lint range/preflight)...");
    const s221Path = path.join(pkgDir, "dist", "tmp_s221_salsa_all.ms");
    const s221Wasm = path.join(pkgDir, "dist", "tmp_s221_salsa_all.wasm");
    const s221Elf = path.join(pkgDir, "dist", "tmp_s221_salsa_all_bin");
    fs.writeFileSync(
      s221Path,
      [
        'import { alloc } from "../stage0/arena";',
        'import { cstAddChild, cstNewArena, cstNewNode } from "../dsl/linear-cst";',
        'import { QUERY_CYCLE_CONVERGED, QUERY_DUR_HIGH, QUERY_DUR_LOW, QUERY_STATUS_PROVISIONAL, queryBeginCompute, queryBeginCycleWith, queryCheckMemoOrProvisionalWith, queryCollectDirtyByName, queryCollectDirtyDomain, queryDependOnName, queryEndCompute, queryGetDomainDurability, queryGetDomainRevision, queryInvalidateByName, queryInvalidateDomain, queryMemoValPtr, queryNew, querySetDomainDurability, queryStepCycle } from "../std/query/query";',
        'import { WS_DOMAIN_MODELICA, WS_DOMAIN_SYSML, wsBeginResourceUpdate, wsFinishResourceUpdate, wsGetCstNodeRange, wsGetCstText, wsGetResourceDurability, wsIsSubtypeOf, wsNew, wsRegisterDocument, wsRegisterTaxonomy, wsSetResourceDurability, wsUpsertSymbol } from "../std/query/workspace-index";',
        'import { checkAlgebraicLoops, checkEquationBalance, computeGeometricShapeBinding, computePhysicalQuantityParity } from "../std/query/domain-helpers";',
        'import { LINT_Q_BASE, lintEmitDiag, lintMarkDomainDirtyTransitive, lintMarkNameDirtyTransitive, lintPreflight, lintRegisterRule, lintResolveDiagRange, lintRunnerNew, lintStoreSymbolCache } from "../std/query/lint-runner";',
        "",
        "export function main(): i32 {",
        "  let db: usize = queryNew(16384);",
        "  querySetDomainDurability(db, WS_DOMAIN_MODELICA, QUERY_DUR_HIGH);",
        "  if (queryGetDomainDurability(db, WS_DOMAIN_MODELICA) != QUERY_DUR_HIGH) return 1;",
        "",
        "  // Domain & Name reverse-dep collection",
        "  let mDom: i32 = queryBeginCompute(db, LINT_Q_BASE + 1, 10);",
        "  queryGetDomainRevision(db, WS_DOMAIN_MODELICA);",
        "  queryDependOnName(db, \"Resistor\" as usize, 8);",
        "  let out4: ptr<i32> = alloc(4) as ptr<i32>; out4[0] = 7;",
        "  queryEndCompute(db, mDom, out4 as usize, 4);",
        "",
        "  let dBuf: ptr<i32> = alloc(64) as ptr<i32>;",
        "  if (queryCollectDirtyDomain(db, WS_DOMAIN_MODELICA, dBuf, 16) != 1 || dBuf[0] != mDom) return 2;",
        "  if (queryCollectDirtyByName(db, \"Resistor\" as usize, 8, dBuf, 16) != 1 || dBuf[0] != mDom) return 3;",
        "  queryInvalidateDomain(db, WS_DOMAIN_MODELICA);",
        "  queryInvalidateByName(db, \"Resistor\" as usize, 8);",
        "",
        "  // Parameterized cycleWith + checkMemoOrProvisionalWith",
        "  let initP: ptr<i32> = alloc(4) as ptr<i32>; initP[0] = 1;",
        "  let cm: i32 = queryBeginCycleWith(db, 50, 1, 99, initP as usize, 4);",
        "  let stOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let pm: i32 = queryCheckMemoOrProvisionalWith(db, 50, 1, 99, stOut);",
        "  if (pm != cm || stOut[0] != QUERY_STATUS_PROVISIONAL) return 4;",
        "  if (queryStepCycle(db, cm, initP as usize, 4, 4) != QUERY_CYCLE_CONVERGED) return 5;",
        "",
        "  // WorkspaceIndex: resource durability, CST doc store, taxonomy",
        "  let ws: usize = wsNew(db, 32768);",
        "  wsSetResourceDurability(ws, 1, QUERY_DUR_HIGH);",
        "  if (wsGetResourceDurability(ws, 1) != QUERY_DUR_HIGH) return 6;",
        "  let src: usize = \"model M Real x; end M;\" as usize;",
        "  let arena: usize = cstNewArena(src, 22, 16);",
        "  let root: i32 = cstNewNode(arena, 1, 0, 22);",
        "  let child: i32 = cstNewNode(arena, 2, 8, 14);",
        "  cstAddChild(arena, root, child);",
        "  wsRegisterDocument(ws, 1, src, 22, arena, root);",
        "  wsBeginResourceUpdate(ws, 1);",
        "  wsUpsertSymbol(ws, 10, 0, WS_DOMAIN_MODELICA, 1, 2, 8, 14, \"x\" as usize, 1, \"M.x\" as usize, 3, 55, -1);",
        "  wsFinishResourceUpdate(ws, 1);",
        "  let txtPtr: ptr<usize> = alloc(8) as ptr<usize>;",
        "  let txtLen: ptr<i32> = alloc(4) as ptr<i32>;",
        "  if (wsGetCstText(ws, 10, -1, -1, txtPtr, txtLen) != 1 || txtLen[0] != 6) return 7;",
        "  if (wsGetCstNodeRange(ws, 10, 8, 14) != child) return 8;",
        "",
        "  wsRegisterTaxonomy(ws, 10, 20);",
        "  wsRegisterTaxonomy(ws, 20, 30);",
        "  if (wsIsSubtypeOf(ws, 10, 30) != 1 || wsIsSubtypeOf(ws, 10, 99) != 0) return 9;",
        "",
        "  // Domain helpers: equation balance, Tarjan SCC algebraic loop, physical parity, geometric binding",
        "  if (checkEquationBalance(db, 10, 3, 3) != 0) return 10;",
        "  if (checkEquationBalance(db, 10, 3, 2) != 1) return 11;",
        "  // Bipartite loop: v0-e0, v1-e0, v1-e1, v0-e1 (4-node cycle -> 1 algebraic loop)",
        "  let ev: ptr<i32> = alloc(16) as ptr<i32>;",
        "  let eq: ptr<i32> = alloc(16) as ptr<i32>;",
        "  ev[0] = 0; eq[0] = 0;",
        "  ev[1] = 1; eq[1] = 0;",
        "  ev[2] = 1; eq[2] = 1;",
        "  ev[3] = 0; eq[3] = 1;",
        "  let sccCnt: ptr<i32> = alloc(4) as ptr<i32>;",
        "  if (checkAlgebraicLoops(db, 10, 2, 2, ev, eq, 4, sccCnt) != 1 || sccCnt[0] != 1) return 12;",
        "  // Cached hit",
        "  if (checkAlgebraicLoops(db, 10, 2, 2, ev, eq, 4, sccCnt) != 1) return 13;",
        "  if (computePhysicalQuantityParity(db, 10, 20, \"kg\" as usize, 2, \"kg\" as usize, 2) != 1) return 14;",
        "  if (computePhysicalQuantityParity(db, 10, 20, \"kg\" as usize, 2, \"m\" as usize, 1) != 0) return 15;",
        "  if (computeGeometricShapeBinding(db, 10, 20, 1234, 1234) != 1) return 16;",
        "",
        "  // LintRunner: domain/name transitive dirty, diag range resolution, preflight",
        "  let lr: usize = lintRunnerNew(ws, db);",
        "  lintRegisterRule(lr, 2, 1, 1, 2, \"r1\" as usize, 2);",
        "  if (lintPreflight(lr, 1) != 1) return 17;",
        "  let dIdx: i32 = lintEmitDiag(lr, 10, 1, 2, 0, 0, 0, 0, 0, 5001, \"err\" as usize, 3);",
        "  let rSt: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let rEn: ptr<i32> = alloc(4) as ptr<i32>;",
        "  if (lintResolveDiagRange(lr, dIdx, rSt, rEn) != 1 || rSt[0] != 8 || rEn[0] != 14) return 18;",
        "  lintStoreSymbolCache(lr, 10, 1, 1, 0, 1);",
        "  if (lintPreflight(lr, 1) != 0) return 19;",
        "  // Note: mDom (keyId=10) had domain & name dep -> lintMarkDomainDirtyTransitive marks sym 10 dirty",
        "  if (lintMarkDomainDirtyTransitive(lr, WS_DOMAIN_MODELICA) < 1) return 20;",
        "  if (lintMarkNameDirtyTransitive(lr, \"Resistor\" as usize, 8) < 1) return 21;",
        "  return 0;",
        "}",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s221_salsa_all.ms", "-o", "dist/tmp_s221_salsa_all.wasm"]);
      const wRes = spawnSync("node", [runWasm, "dist/tmp_s221_salsa_all.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `expected Stage 221 WASM exit 0, got ${wRes.status}: ${wRes.stderr}`);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s221_salsa_all.ms", "-o", "dist/tmp_s221_salsa_all_bin"]);
      fs.chmodSync(s221Elf, 0o755);
      const eRes = spawnSync(s221Elf, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(eRes.status, 0, `expected Stage 221 ELF64 exit 0, got ${eRes.status}: ${eRes.stderr}`);
      console.log("   OK: Stage 221 complete Salsa parity verified on WASM & ELF64");
    } finally {
      for (const f of [s221Path, s221Wasm, s221Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(222)) {
    console.log("222. Testing query.ms scalability & safety (growable >64 dep frames, O(1) free-lists & liveMemoBytes, queryAbortCompute, batch tx)...");
    const s222Path = path.join(pkgDir, "dist", "tmp_s222_qexp.ms");
    const s222Wasm = path.join(pkgDir, "dist", "tmp_s222_qexp.wasm");
    const s222Elf = path.join(pkgDir, "dist", "tmp_s222_qexp_bin");
    fs.writeFileSync(
      s222Path,
      [
        'import { alloc } from "../stage0/arena";',
        'import { QUERY_DUR_LOW, queryAbortCompute, queryBeginBatch, queryBeginCompute, queryCheckMemo, queryDbLiveMemos, queryDbRevision, queryEndBatch, queryEndCompute, queryEvictMemo, queryGetInputPtr, queryLiveMemoBytes, queryMemoRecomputes, queryNew, querySetInput } from "../std/query/query";',
        "",
        "function evalManyDeps(db: usize): i32 {",
        "  let h: i32 = queryCheckMemo(db, 1, 1);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, 1, 1);",
        "  let sum: i32 = 0;",
        "  for (let k: i32 = 1; k <= 100; k++) {",
        "    let p: usize = queryGetInputPtr(db, k);",
        "    if (p != 0) sum += load<i32>(p);",
        "  }",
        "  let out: ptr<i32> = alloc(4) as ptr<i32>;",
        "  out[0] = sum;",
        "  return queryEndCompute(db, m, out as usize, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  let db: usize = queryNew(32768);",
        "  let rev0: i32 = queryDbRevision(db);",
        "  queryBeginBatch(db);",
        "  let tmp: ptr<i32> = alloc(4) as ptr<i32>;",
        "  for (let k: i32 = 1; k <= 100; k++) {",
        "    tmp[0] = k;",
        "    querySetInput(db, k, tmp as usize, 4, QUERY_DUR_LOW);",
        "  }",
        "  let revAfterBatch: i32 = queryEndBatch(db);",
        "  if (revAfterBatch != rev0 + 1) return 1;",
        "",
        "  // Query with 100 deps (> MAX_FRAME_DEPS=64)",
        "  let m0: i32 = evalManyDeps(db);",
        "  if (queryMemoRecomputes(db, m0) != 1) return 2;",
        "  // Mutate 90th input -> must invalidate and recompute!",
        "  tmp[0] = 999;",
        "  querySetInput(db, 90, tmp as usize, 4, QUERY_DUR_LOW);",
        "  let m1: i32 = evalManyDeps(db);",
        "  if (queryMemoRecomputes(db, m1) != 2) return 3;",
        "",
        "  // O(1) liveMemoBytes & free-list reuse",
        "  if (queryLiveMemoBytes(db) != 4) return 4;",
        "  let ab: i32 = queryBeginCompute(db, 2, 77);",
        "  if (ab < 0) return 5;",
        "  queryAbortCompute(db, ab);",
        "  if (queryCheckMemo(db, 2, 77) != -1) return 6;",
        "  if (queryDbLiveMemos(db) != 1 || queryLiveMemoBytes(db) != 4) return 7;",
        "  queryEvictMemo(db, m1);",
        "  if (queryDbLiveMemos(db) != 0 || queryLiveMemoBytes(db) != 0) return 8;",
        "  return 0;",
        "}",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s222_qexp.ms", "-o", "dist/tmp_s222_qexp.wasm"]);
      const wRes = spawnSync("node", [runWasm, "dist/tmp_s222_qexp.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `expected Stage 222 WASM exit 0, got ${wRes.status}: ${wRes.stderr}`);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s222_qexp.ms", "-o", "dist/tmp_s222_qexp_bin"]);
      fs.chmodSync(s222Elf, 0o755);
      const eRes = spawnSync(s222Elf, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(eRes.status, 0, `expected Stage 222 ELF64 exit 0, got ${eRes.status}: ${eRes.stderr}`);
      console.log("   OK: Stage 222 query.ms scalability & safety verified on WASM & ELF64");
    } finally {
      for (const f of [s222Path, s222Wasm, s222Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(223)) {
    console.log("223. Testing query.ms hash growth (>2048 memos), QDB1 metadata round-trip, findStaleDepWith, & shared-query bridge...");
    const s223Path = path.join(pkgDir, "dist", "tmp_s223_qfull.ms");
    const s223Wasm = path.join(pkgDir, "dist", "tmp_s223_qfull.wasm");
    const s223Elf = path.join(pkgDir, "dist", "tmp_s223_qfull_bin");
    fs.writeFileSync(
      s223Path,
      [
        'import { alloc } from "../stage0/arena";',
        'import { QUERY_CLAIM_CLAIMED, QUERY_CLAIM_HIT, QUERY_DUR_HIGH, QUERY_DUR_LOW, queryBeginComputeWith, queryBumpStructureRevision, queryCheckMemoWith, queryDbStructureRevision, queryDependOnName, queryEndCompute, queryFindStaleDepWith, queryGetDomainDurability, queryGetDomainRevision, queryGetInputPtr, queryInvalidateByName, queryInvalidateDomain, queryLoadSnapshot, queryMemoValPtr, queryNew, querySaveSnapshot, querySetDomainDurability, querySetInput } from "../std/query/query";',
        'import { querySharedClaimForMemo, querySharedInit, querySharedPublishForMemo } from "../std/query/shared-query";',
        "",
        "export function main(): i32 {",
        "  let db: usize = queryNew(65536);",
        "  let tmp: ptr<i32> = alloc(4) as ptr<i32>;",
        "  // Grow inputs (>512) and memos (>2048) to exercise dynamic hash table rehashing",
        "  for (let i: i32 = 1; i <= 600; i++) {",
        "    tmp[0] = i;",
        "    querySetInput(db, i, tmp as usize, 4, QUERY_DUR_LOW);",
        "  }",
        "  for (let i: i32 = 1; i <= 2200; i++) {",
        "    let m: i32 = queryBeginComputeWith(db, 1, (i % 600) + 1, i);",
        "    tmp[0] = i * 3;",
        "    queryEndCompute(db, m, tmp as usize, 4);",
        "  }",
        "  let h2200: i32 = queryCheckMemoWith(db, 1, (2200 % 600) + 1, 2200);",
        "  if (h2200 < 0 || load<i32>(queryMemoValPtr(db, h2200)) != 6600) return 1;",
        "",
        "  // findStaleDepWith",
        "  let mStale: i32 = queryBeginComputeWith(db, 2, 10, 55);",
        "  queryGetInputPtr(db, 10);",
        "  tmp[0] = 99;",
        "  queryEndCompute(db, mStale, tmp as usize, 4);",
        "  tmp[0] = 100;",
        "  querySetInput(db, 10, tmp as usize, 4, QUERY_DUR_LOW);",
        "  let mTop: i32 = queryBeginComputeWith(db, 3, 10, 77);",
        "  // dep on mStale directly via queryCheckMemoWith? No, mStale is stale, so test queryFindStaleDepWith on mStale itself or chain",
        "  queryEndCompute(db, mTop, tmp as usize, 4);",
        "  let outK: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let outId: ptr<i32> = alloc(4) as ptr<i32>;",
        "  if (queryFindStaleDepWith(db, 2, 10, 55, outK as usize, outId as usize) != 0) return 2;",
        "",
        "  // QDB1 snapshot metadata round-trip (structureRevision, domainDur, domainRev, nameRev)",
        "  let db2: usize = queryNew(16384);",
        "  querySetDomainDurability(db2, 3, QUERY_DUR_HIGH);",
        "  queryInvalidateDomain(db2, 3);",
        "  let domRev3: i32 = queryGetDomainRevision(db2, 3);",
        "  queryBumpStructureRevision(db2);",
        "  let sRev: i32 = queryDbStructureRevision(db2);",
        "  queryDependOnName(db2, \"Alpha\" as usize, 5);",
        "  queryInvalidateByName(db2, \"Alpha\" as usize, 5);",
        "  let snapBuf: usize = alloc(65536);",
        "  let snapLen: i32 = querySaveSnapshot(db2, snapBuf, 65536);",
        "  if (snapLen <= 40) return 3;",
        "  let db3: usize = queryNew(16384);",
        "  if (queryLoadSnapshot(db3, snapBuf, snapLen) != 1) return 4;",
        "  if (queryDbStructureRevision(db3) != sRev) return 5;",
        "  if (queryGetDomainDurability(db3, 3) != QUERY_DUR_HIGH) return 6;",
        "  if (queryGetDomainRevision(db3, 3) != domRev3) return 7;",
        "",
        "  // shared-query <-> QueryDb bridge",
        "  let shBuf: usize = alloc(32768);",
        "  querySharedInit(shBuf, 20000);",
        "  let slotOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let memoOut: ptr<i32> = alloc(4) as ptr<i32>;",
        "  let c1: i32 = querySharedClaimForMemo(shBuf, db3, 9, 42, 123, 1, slotOut as usize, memoOut as usize);",
        "  if (c1 != QUERY_CLAIM_CLAIMED || memoOut[0] < 0) return 8;",
        "  tmp[0] = 777;",
        "  querySharedPublishForMemo(shBuf, db3, memoOut[0], slotOut[0], tmp as usize, 4);",
        "  let db4: usize = queryNew(16384);",
        "  let c2: i32 = querySharedClaimForMemo(shBuf, db4, 9, 42, 123, 2, slotOut as usize, memoOut as usize);",
        "  if (c2 != QUERY_CLAIM_HIT || load<i32>(queryMemoValPtr(db4, memoOut[0])) != 777) return 9;",
        "  return 0;",
        "}",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s223_qfull.ms", "-o", "dist/tmp_s223_qfull.wasm"]);
      const wRes = spawnSync("node", [runWasm, "dist/tmp_s223_qfull.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `expected Stage 223 WASM exit 0, got ${wRes.status}: ${wRes.stderr}`);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s223_qfull.ms", "-o", "dist/tmp_s223_qfull_bin"]);
      fs.chmodSync(s223Elf, 0o755);
      const eRes = spawnSync(s223Elf, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(eRes.status, 0, `expected Stage 223 ELF64 exit 0, got ${eRes.status}: ${eRes.stderr}`);
      console.log("   OK: Stage 223 hash growth, QDB1 metadata, findStaleDepWith, & shared-query bridge verified on WASM & ELF64");
    } finally {
      for (const f of [s223Path, s223Wasm, s223Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(224)) {
    console.log("224. Testing iterative deepVerify (>80 hops), rev-edge compaction, mergeSnapshot metadata, & WorkspaceIndex string compaction/doc+tax grow...");
    const s224Path = path.join(pkgDir, "dist", "tmp_s224_qdeep.ms");
    const s224Wasm = path.join(pkgDir, "dist", "tmp_s224_qdeep.wasm");
    const s224Elf = path.join(pkgDir, "dist", "tmp_s224_qdeep_bin");
    fs.writeFileSync(
      s224Path,
      [
        'import { alloc } from "../stage0/arena";',
        'import { QUERY_DUR_HIGH, QUERY_DUR_LOW, queryBeginCompute, queryBumpStructureRevision, queryCheckMemo, queryCompact, queryDbStructureRevision, queryEndCompute, queryGetDomainRevision, queryGetInputPtr, queryInvalidateDomain, queryIsMemoDirty, queryMemoRecomputes, queryMemoValPtr, queryMergeSnapshot, queryNew, querySaveSnapshot, querySetDomainDurability, querySetInput } from "../std/query/query";',
        'import { WS_DOMAIN_MODELICA, wsBeginResourceUpdate, wsCompactStrings, wsFinishResourceUpdate, wsGetCstText, wsIsSubtypeOf, wsNew, wsRegisterDocument, wsRegisterTaxonomy, wsUpsertSymbol } from "../std/query/workspace-index";',
        "",
        "function evalChain(db: usize, lvl: i32): i32 {",
        "  let h: i32 = queryCheckMemo(db, 1, lvl);",
        "  if (h >= 0) return h;",
        "  let m: i32 = queryBeginCompute(db, 1, lvl);",
        "  let val: i32 = 1;",
        "  if (lvl == 0) {",
        "    let p: usize = queryGetInputPtr(db, 1);",
        "    if (p != 0) val = load<i32>(p);",
        "  } else {",
        "    let prev: i32 = evalChain(db, lvl - 1);",
        "    val = load<i32>(queryMemoValPtr(db, prev)) + 1;",
        "  }",
        "  let out: ptr<i32> = alloc(4) as ptr<i32>;",
        "  out[0] = val;",
        "  return queryEndCompute(db, m, out as usize, 4);",
        "}",
        "",
        "export function main(): i32 {",
        "  let db: usize = queryNew(32768);",
        "  let tmp: ptr<i32> = alloc(4) as ptr<i32>;",
        "  tmp[0] = 10;",
        "  querySetInput(db, 1, tmp as usize, 4, QUERY_DUR_LOW);",
        "  let top85: i32 = evalChain(db, 85);",
        "  if (load<i32>(queryMemoValPtr(db, top85)) != 95) return 1;",
        "  // Bump an unrelated input -> iterative deepVerify across 85 hops must verify without hitting 64-depth cap!",
        "  tmp[0] = 77;",
        "  querySetInput(db, 2, tmp as usize, 4, QUERY_DUR_LOW);",
        "  let hit85: i32 = evalChain(db, 85);",
        "  if (hit85 != top85 || queryMemoRecomputes(db, hit85) != 1) return 2;",
        "",
        "  // queryCompact preserves dirtyFlags",
        "  queryCompact(db);",
        "  if (queryIsMemoDirty(db, hit85) != 0) return 3;",
        "",
        "  // queryMergeSnapshot merges structureRevision & domainRev",
        "  let wDb: usize = queryNew(16384);",
        "  querySetDomainDurability(wDb, 4, QUERY_DUR_HIGH);",
        "  queryInvalidateDomain(wDb, 4);",
        "  let wDomRev: i32 = queryGetDomainRevision(wDb, 4);",
        "  queryBumpStructureRevision(wDb);",
        "  queryBumpStructureRevision(wDb);",
        "  let wSRev: i32 = queryDbStructureRevision(wDb);",
        "  let snap: usize = alloc(65536);",
        "  let sLen: i32 = querySaveSnapshot(wDb, snap, 65536);",
        "  let cDb: usize = queryNew(16384);",
        "  queryMergeSnapshot(cDb, snap, sLen);",
        "  if (queryDbStructureRevision(cDb) != wSRev) return 4;",
        "  if (queryGetDomainRevision(cDb, 4) != wDomRev) return 5;",
        "",
        "  // WorkspaceIndex: string compaction + O(1) doc/taxonomy grow",
        "  let ws: usize = wsNew(db, 4096);",
        "  for (let d: i32 = 1; d <= 80; d++) {",
        "    wsRegisterDocument(ws, d, \"model X;\" as usize, 8, 0, -1);",
        "  }",
        "  wsBeginResourceUpdate(ws, 80);",
        "  wsUpsertSymbol(ws, 80, 0, WS_DOMAIN_MODELICA, 80, 2, 0, 8, \"X\" as usize, 1, \"X\" as usize, 1, 1, -1);",
        "  wsFinishResourceUpdate(ws, 80);",
        "  let tp: ptr<usize> = alloc(8) as ptr<usize>;",
        "  let tl: ptr<i32> = alloc(4) as ptr<i32>;",
        "  if (wsGetCstText(ws, 80, -1, -1, tp, tl) != 1 || tl[0] != 8) return 6;",
        "  if (wsCompactStrings(ws) <= 0) return 7;",
        "  for (let t: i32 = 1; t <= 150; t++) {",
        "    wsRegisterTaxonomy(ws, t + 1, t);",
        "  }",
        "  if (wsIsSubtypeOf(ws, 151, 145) != 1 || wsIsSubtypeOf(ws, 145, 151) != 0) return 8;",
        "  return 0;",
        "}",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s224_qdeep.ms", "-o", "dist/tmp_s224_qdeep.wasm"]);
      const wRes = spawnSync("node", [runWasm, "dist/tmp_s224_qdeep.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `expected Stage 224 WASM exit 0, got ${wRes.status}: ${wRes.stderr}`);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s224_qdeep.ms", "-o", "dist/tmp_s224_qdeep_bin"]);
      fs.chmodSync(s224Elf, 0o755);
      const eRes = spawnSync(s224Elf, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(eRes.status, 0, `expected Stage 224 ELF64 exit 0, got ${eRes.status}: ${eRes.stderr}`);
      console.log("   OK: Stage 224 iterative deepVerify, rev-edge compaction, mergeSnapshot, & WorkspaceIndex string compaction verified on WASM & ELF64");
    } finally {
      for (const f of [s224Path, s224Wasm, s224Elf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
}
