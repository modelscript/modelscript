// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive tests for Wave 12B cross-language habit detectors (TS/Rust/Python -> ModelScript).
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { CstArena } from "../src/parse/cst";
import { recDetectHabitAt } from "../src/parse/recovery";
import {
  HabitSuggestion,
  detectConsoleLogHabit,
  detectForeignFnKeywordHabitAt,
  detectMissingStdImport,
  detectNullableHabit,
  detectParserHabitAt,
  detectStrictEqualityHabitAt,
  detectTernaryHabitAt,
  detectTernaryHabitCheckerAt,
  detectUnhandledThrowsHabit,
  detectUnsafeHabit,
  habitClearRecords,
  habitFindBySpan,
  habitRecordAtSpan,
  habitRecordCount,
  lookupStdImportPath,
} from "../src/check/habit-detectors";

function checkSuggestion(
  s: HabitSuggestion?,
  expectedCode: String,
  expectedFix: String,
  expectedStartCol: i32,
  expectedEndCol: i32
): bool {
  if (s == null) return false;
  if (!s.code.equals(expectedCode)) return false;
  if (!s.replacementText.equals(expectedFix)) return false;
  if (expectedStartCol >= 0 && s.replaceStartCol != expectedStartCol) return false;
  if (expectedEndCol >= 0 && s.replaceEndCol != expectedEndCol) return false;
  if (!s.message.isValid() || s.message.len <= 0) return false;
  if (!s.help.isValid() || s.help.len <= 0) return false;
  return true;
}

export function test_ternary_habit_positive_and_zero_false_positives(): i32 {
  arenaInit(16);

  // Basic assignment: `let y = flag ? 1 : 2;`
  let s1 = "let y = flag ? 1 : 2;";
  let h1 = detectTernaryHabitAt(s1, 13);
  if (!checkSuggestion(h1, "MSP0101", "1 if flag else 2", 9, 21)) return 1;

  // Checker code variant (MSE0101) and offset pointing at ':' instead of '?'
  let h1c = detectTernaryHabitCheckerAt(s1, 17);
  if (!checkSuggestion(h1c, "MSE0101", "1 if flag else 2", 9, 21)) return 2;

  // Comparison inside condition: `return a == b ? c : d;`
  let s2 = "return a == b ? c : d;";
  let h2 = detectTernaryHabitAt(s2, 14);
  if (!checkSuggestion(h2, "MSP0101", "c if a == b else d", 8, 22)) return 3;

  // Parenthesized condition & nested call argument: `foo((a >= 0) ? x : y)`
  let s3 = "foo((a >= 0) ? x : y)";
  let h3 = detectTernaryHabitAt(s3, 13);
  if (!checkSuggestion(h3, "MSP0101", "x if (a >= 0) else y", 5, 21)) return 4;

  // Object/record literal value: `let obj = { k: cond ? a : b };`
  let s4 = "let obj = { k: cond ? a : b };";
  let h4 = detectTernaryHabitAt(s4, 20);
  if (!checkSuggestion(h4, "MSP0101", "a if cond else b", 16, 28)) return 5;

  // Condition with `!=` and `<=`
  let s5 = "let r = x != 0 && x <= 10 ? 1 : 0;";
  let h5 = detectTernaryHabitAt(s5, 26);
  if (!checkSuggestion(h5, "MSP0101", "1 if x != 0 && x <= 10 else 0", 9, 34)) return 6;

  // Zero false positives on valid ModelScript constructs
  if (detectTernaryHabitAt("let x: i32? = null;", 10) != null) return 10;
  if (detectTernaryHabitAt("function f(a: i32?, b: str?): i32 {", 17) != null) return 11;
  if (detectTernaryHabitAt("struct S { a: i32?; b: str; }", 17) != null) return 12;
  if (detectTernaryHabitAt("let v = obj?.prop ?? fallback;", 11) != null) return 13;
  if (detectTernaryHabitAt("let w = x as? Foo;", 12) != null) return 14;
  if (detectTernaryHabitAt("let s = \"cond ? a : b\";", 14) != null) return 15;
  if (detectTernaryHabitAt("// cond ? a : b", 8) != null) return 16;
  if (detectTernaryHabitAt("let z = a if cond else b;", 10) != null) return 17;
  if (detectTernaryHabitAt("let x: i32? = a == b ? c : d;", 10) == null) return 18;
  // Ensure `let x: i32? = a == b ? c : d;` matches the ternary, NOT `i32?`.
  let h19 = detectTernaryHabitAt("let x: i32? = a == b ? c : d;", 10);
  if (!checkSuggestion(h19, "MSP0101", "c if a == b else d", 15, 29)) return 19;

  return 0;
}

export function test_strict_equality_habit_positive_and_zero_false_positives(): i32 {
  arenaInit(16);

  // `a === b` pointing at start of `===`
  let s1 = "if (a === b) {}";
  let h1 = detectStrictEqualityHabitAt(s1, 6, 9);
  if (!checkSuggestion(h1, "MSP0102", "==", 7, 10)) return 1;

  // Lexer splits `===` into `==` and `=`, so recovery often points at byte 8 (the 3rd `=`)
  let h1Split = detectStrictEqualityHabitAt(s1, 8, 9);
  if (!checkSuggestion(h1Split, "MSP0102", "==", 7, 10)) return 2;

  // `a !== b` pointing at start and at trailing `=`
  let s2 = "if (a !== b) {}";
  let h2 = detectStrictEqualityHabitAt(s2, 6, 9);
  if (!checkSuggestion(h2, "MSP0102", "!=", 7, 10)) return 3;
  let h2Split = detectStrictEqualityHabitAt(s2, 8, 9);
  if (!checkSuggestion(h2Split, "MSP0102", "!=", 7, 10)) return 4;

  // No spaces: `a===b`
  let s3 = "a===b";
  let h3 = detectStrictEqualityHabitAt(s3, 3, 4);
  if (!checkSuggestion(h3, "MSP0102", "==", 2, 5)) return 5;

  // Zero false positives
  if (detectStrictEqualityHabitAt("if (a == b) {}", 6, 8) != null) return 10;
  if (detectStrictEqualityHabitAt("if (a != b) {}", 6, 8) != null) return 11;
  if (detectStrictEqualityHabitAt("let s = \"a === b\";", 11, 14) != null) return 12;
  if (detectStrictEqualityHabitAt("// a !== b", 5, 8) != null) return 13;
  if (detectStrictEqualityHabitAt("if (a ==== b) {}", 6, 10) != null) return 14;
  if (detectStrictEqualityHabitAt("a == = b", 5, 6) != null) return 15;

  return 0;
}

export function test_foreign_fn_keyword_habit_positive_and_zero_false_positives(): i32 {
  arenaInit(16);

  // Rust-style `fn foo()`
  let s1 = "fn foo(): i32 {}";
  let h1 = detectForeignFnKeywordHabitAt(s1, 0, 2);
  if (!checkSuggestion(h1, "MSP0103", "function", 1, 3)) return 1;

  // Recovery pointing at function name `foo` right after `fn`
  let h1After = detectForeignFnKeywordHabitAt(s1, 3, 6);
  if (!checkSuggestion(h1After, "MSP0103", "function", 1, 3)) return 2;

  // `export fn bar()` and `async fn run()`
  let s2 = "export fn bar() {}";
  let h2 = detectForeignFnKeywordHabitAt(s2, 7, 9);
  if (!checkSuggestion(h2, "MSP0103", "function", 8, 10)) return 3;

  let s3 = "  async fn run() {}";
  let h3 = detectForeignFnKeywordHabitAt(s3, 8, 10);
  if (!checkSuggestion(h3, "MSP0103", "function", 9, 11)) return 4;

  // Python-style `def baz(x):`
  let s4 = "def baz(x):";
  let h4 = detectForeignFnKeywordHabitAt(s4, 0, 3);
  if (!checkSuggestion(h4, "MSP0103", "function", 1, 4)) return 5;

  // Recovery pointing at `baz` right after `def`
  let h4After = detectForeignFnKeywordHabitAt(s4, 4, 7);
  if (!checkSuggestion(h4After, "MSP0103", "function", 1, 4)) return 6;

  // Zero false positives
  if (detectForeignFnKeywordHabitAt("let fn = 1;", 4, 6) != null) return 10;
  if (detectForeignFnKeywordHabitAt("let def = 2;", 4, 7) != null) return 11;
  if (detectForeignFnKeywordHabitAt("obj.def()", 4, 7) != null) return 12;
  if (detectForeignFnKeywordHabitAt("obj.fn()", 4, 6) != null) return 13;
  if (detectForeignFnKeywordHabitAt("function f(fn: i32): i32 {", 11, 13) != null) return 14;
  if (detectForeignFnKeywordHabitAt("function foo(): i32 {", 0, 8) != null) return 15;
  if (detectForeignFnKeywordHabitAt("fnName()", 0, 6) != null) return 16;
  if (detectForeignFnKeywordHabitAt("// fn foo()", 3, 5) != null) return 17;
  if (detectForeignFnKeywordHabitAt("let s = \"def bar()\";", 9, 12) != null) return 18;

  return 0;
}

export function test_console_log_habit(): i32 {
  arenaInit(16);

  let hLog = detectConsoleLogHabit("console", "log", 5);
  if (!checkSuggestion(hLog, "MSE0102", "println", 5, 16)) return 1;

  let hInfo = detectConsoleLogHabit("console", "info", 1);
  if (!checkSuggestion(hInfo, "MSE0102", "println", 1, 13)) return 2;

  let hWarn = detectConsoleLogHabit("console", "warn", 1);
  if (!checkSuggestion(hWarn, "MSE0102", "println", 1, 13)) return 3;

  let hDebug = detectConsoleLogHabit("console", "debug", 1);
  if (!checkSuggestion(hDebug, "MSE0102", "println", 1, 14)) return 4;

  let hErr = detectConsoleLogHabit("console", "error", 3);
  if (!checkSuggestion(hErr, "MSE0102", "printError", 3, 16)) return 5;

  // Zero false positives
  if (detectConsoleLogHabit("console", "custom", 1) != null) return 10;
  if (detectConsoleLogHabit("logger", "log", 1) != null) return 11;
  if (detectConsoleLogHabit("myConsole", "log", 1) != null) return 12;

  return 0;
}

export function test_missing_std_import_habit(): i32 {
  arenaInit(16);

  let hMap = detectMissingStdImport("HashMap", 10);
  if (!checkSuggestion(hMap, "MSE0103", "import { HashMap } from \"@modelscript/std/coll/hash-map\";", 1, 1)) return 1;

  let hSet = detectMissingStdImport("HashSet", 10);
  if (!checkSuggestion(hSet, "MSE0103", "import { HashSet } from \"@modelscript/std/coll/hash-set\";", 1, 1)) return 2;

  let hVec = detectMissingStdImport("Vector", 10);
  if (!checkSuggestion(hVec, "MSE0103", "import { Vector } from \"@modelscript/std/coll/vector\";", 1, 1)) return 3;

  let hDeq = detectMissingStdImport("Deque", 10);
  if (!checkSuggestion(hDeq, "MSE0103", "import { Deque } from \"@modelscript/std/coll/deque\";", 1, 1)) return 4;

  let hBuf = detectMissingStdImport("ByteBuffer", 10);
  if (!checkSuggestion(hBuf, "MSE0103", "import { ByteBuffer } from \"@modelscript/std/text/byte-buffer\";", 1, 1)) return 5;

  let hStr = detectMissingStdImport("String", 10);
  if (!checkSuggestion(hStr, "MSE0103", "import { String } from \"@modelscript/std/text/string\";", 1, 1)) return 6;

  let hPath = detectMissingStdImport("Path", 10);
  if (!checkSuggestion(hPath, "MSE0103", "import { Path } from \"@modelscript/std/fs/path\";", 1, 1)) return 7;

  let hFile = detectMissingStdImport("File", 10);
  if (!checkSuggestion(hFile, "MSE0103", "import { File } from \"@modelscript/std/fs/file\";", 1, 1)) return 8;

  let hMtx = detectMissingStdImport("Mutex", 10);
  if (!checkSuggestion(hMtx, "MSE0103", "import { Mutex } from \"@modelscript/std/sync/mutex\";", 1, 1)) return 9;

  let hAt = detectMissingStdImport("Atomic", 10);
  if (!checkSuggestion(hAt, "MSE0103", "import { Atomic } from \"@modelscript/std/sync/atomic\";", 1, 1)) return 10;

  let hJson = detectMissingStdImport("JsonValue", 10);
  if (!checkSuggestion(hJson, "MSE0103", "import { JsonValue } from \"@modelscript/std/json/value\";", 1, 1)) return 11;

  let hRe = detectMissingStdImport("Regex", 10);
  if (!checkSuggestion(hRe, "MSE0103", "import { Regex } from \"@modelscript/std/regex/nfa\";", 1, 1)) return 12;

  let hRng = detectMissingStdImport("Rng", 10);
  if (!checkSuggestion(hRng, "MSE0103", "import { Rng } from \"@modelscript/std/math/random\";", 1, 1)) return 13;

  // Extra stdlib paths sanity
  if (!lookupStdImportPath("BTreeMap").equals("@modelscript/std/coll/btree-map")) return 20;
  if (!lookupStdImportPath("Uuid").equals("@modelscript/std/crypto/uuid")) return 21;
  if (!lookupStdImportPath("Duration").equals("@modelscript/std/time/duration")) return 22;
  if (!lookupStdImportPath("DateTime").equals("@modelscript/std/time/datetime")) return 23;
  if (!lookupStdImportPath("Instant").equals("@modelscript/std/sys/time")) return 24;
  if (!lookupStdImportPath("TcpStream").equals("@modelscript/std/net/tcp")) return 25;
  if (!lookupStdImportPath("HttpClient").equals("@modelscript/std/http/client")) return 26;
  if (!lookupStdImportPath("Logger").equals("@modelscript/std/log/logger")) return 27;
  if (!lookupStdImportPath("Arena").equals("@modelscript/std/mem/arena")) return 28;
  if (!lookupStdImportPath("BigInt").equals("@modelscript/std/core/bigint")) return 29;
  if (!lookupStdImportPath("Complex").equals("@modelscript/std/math/complex")) return 30;
  if (!lookupStdImportPath("RwLock").equals("@modelscript/std/sync/rwlock")) return 31;
  if (!lookupStdImportPath("Semaphore").equals("@modelscript/std/sync/semaphore")) return 32;
  if (!lookupStdImportPath("Channel").equals("@modelscript/std/sync/channel")) return 33;
  if (!lookupStdImportPath("Condvar").equals("@modelscript/std/sync/condvar")) return 34;
  if (!lookupStdImportPath("Thread").equals("@modelscript/std/sync/pool")) return 35;

  // Zero false positives on unknown symbols
  if (detectMissingStdImport("myLocalHelper", 1) != null) return 40;
  if (detectMissingStdImport("FooBarBaz", 1) != null) return 41;

  return 0;
}

export function test_throws_nullable_unsafe_and_recovery_integration(): i32 {
  arenaInit(16);

  // Unhandled throws (MSE0104)
  let ht = detectUnhandledThrowsHabit("readFile", 3, 14);
  if (!checkSuggestion(ht, "MSE0104", "try { readFile(...) } catch (err) { /* handle error */ }", 3, 14)) return 1;
  if (!ht.message.equals("unhandled call to a 'throws' function")) return 40;
  if (!ht.help.equals("handle with 'catch', wrap in 'try { ... } catch (err) { ... }', or mark the enclosing function 'throws'")) return 41;
  let htAnon = detectUnhandledThrowsHabit("", 5, 12);
  if (!checkSuggestion(htAnon, "MSE0104", "try { ... } catch (err) { /* handle error */ }", 5, 12)) return 42;
  let htMember = detectUnhandledThrowsHabit("parse", 7, 18);
  if (!checkSuggestion(htMember, "MSE0104", "try { parse(...) } catch (err) { /* handle error */ }", 7, 18)) return 43;

  // Nullable member access, method call, and cast (MSE0105)
  let hm = detectNullableHabit("user", "name", false, false, 3, 12);
  if (!checkSuggestion(hm, "MSE0105", "user?.name", 3, 12)) return 2;

  let hmc = detectNullableHabit("user", "greet", false, true, 3, 15);
  if (!checkSuggestion(hmc, "MSE0105", "user?.greet()", 3, 15)) return 3;

  let hcast = detectNullableHabit("maybeVal", "", true, false, 3, 18);
  if (!checkSuggestion(hcast, "MSE0105", "(maybeVal ?? defaultValue)", 3, 18)) return 4;

  // Unsafe operation (MSE0106)
  let hu = detectUnsafeHabit("load", 5, 15);
  if (!checkSuggestion(hu, "MSE0106", "unsafe { load }", 5, 15)) return 5;

  let huEmpty = detectUnsafeHabit("", 1, 10);
  if (!checkSuggestion(huEmpty, "MSE0106", "unsafe { ... }", 1, 10)) return 6;

  // Span registry round-trip
  habitClearRecords();
  if (habitRecordCount() != 0) return 10;
  habitRecordAtSpan(10, 13, ht);
  if (habitRecordCount() != 1) return 11;
  let found = habitFindBySpan(10, 13);
  if (found == null || !found.code.equals("MSE0104")) return 12;
  let overlap = habitFindBySpan(11, 12);
  if (overlap == null || !overlap.code.equals("MSE0104")) return 13;
  if (habitFindBySpan(50, 55) != null) return 14;
  habitClearRecords();
  if (habitRecordCount() != 0) return 15;

  // Unified parser detector dispatch
  let pEq = detectParserHabitAt("if (a === b) {}", 8, 9);
  if (pEq == null || !pEq.code.equals("MSP0102")) return 20;
  let pFn = detectParserHabitAt("fn main() {}", 0, 2);
  if (pFn == null || !pFn.code.equals("MSP0103")) return 21;
  let pTern = detectParserHabitAt("let x = c ? 1 : 2;", 10, 11);
  if (pTern == null || !pTern.code.equals("MSP0101")) return 22;
  if (detectParserHabitAt("let x = 1 + 2;", 8, 9) != null) return 23;

  // CstArena bridge in `parse/recovery.ms`
  let src = "if (a === b) {}";
  let arena = new CstArena(src.data as usize, src.len as i32, 16);
  let recHit = recDetectHabitAt(arena, 8, 9);
  if (!checkSuggestion(recHit, "MSP0102", "==", 7, 10)) return 30;
  let srcOk = "if (a == b) {}";
  let arenaOk = new CstArena(srcOk.data as usize, srcOk.len as i32, 16);
  if (recDetectHabitAt(arenaOk, 6, 8) != null) return 31;

  return 0;
}

export function main(): i32 {
  let r1 = test_ternary_habit_positive_and_zero_false_positives();
  if (r1 != 0) return r1;
  let r2 = test_strict_equality_habit_positive_and_zero_false_positives();
  if (r2 != 0) return 100 + r2;
  let r3 = test_foreign_fn_keyword_habit_positive_and_zero_false_positives();
  if (r3 != 0) return 200 + r3;
  let r4 = test_console_log_habit();
  if (r4 != 0) return 300 + r4;
  let r5 = test_missing_std_import_habit();
  if (r5 != 0) return 400 + r5;
  let r6 = test_throws_nullable_unsafe_and_recovery_integration();
  if (r6 != 0) return 500 + r6;
  return 0;
}
