// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc init <template> [dir]` — scaffolds modern ModelScript projects
// (`app`, `lib`, `sim`, `dsl`) with `src/main.ms`, `tests/main.test.ms`,
// `package.json`, and `AGENTS.md`.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ensureDirRecursive } from "../module/query-driver";

function joinInitPath(dir: String, rel: String): String {
  if (dir.len <= 0 || dir.equals(".")) return rel;
  let b = new ByteBuffer(dir.len + rel.len + 2);
  b.writeView(dir);
  let last = 0;
  unsafe { last = dir.data[dir.len - 1] as i32; }
  if (last != 47) b.writeByte(47);
  b.writeView(rel);
  return b.toView();
}

function projectBaseName(targetDir: String): String {
  if (targetDir.len <= 0 || targetDir.equals(".")) return "my-modelscript-project";
  let end = targetDir.len;
  while (end > 1) {
    let ch = 0;
    unsafe { ch = targetDir.data[end - 1] as i32; }
    if (ch == 47) end -= 1;
    else break;
  }
  let start: isize = 0;
  let i: isize = 0;
  while (i < end) {
    let ch = 0;
    unsafe { ch = targetDir.data[i] as i32; }
    if (ch == 47) start = i + 1;
    i += 1;
  }
  if (start >= end) return "my-modelscript-project";
  return targetDir.slice(start, end);
}

function writeScaffoldFile(path: String, content: String): bool {
  let wr = writeFile(path.data as usize, path.len, content.data as usize, content.len);
  if (wr < 0) {
    let eb = new ByteBuffer(256);
    eb.writeString("error: failed to write '" as u8*);
    eb.writeView(path);
    eb.writeString("'\n" as u8*);
    printError(eb.data as usize, eb.len as usize);
    return false;
  }
  return true;
}

function templateMainSource(templateName: String): String {
  let b = new ByteBuffer(1024);
  if (templateName.equals("app")) {
    b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
    b.writeString("/// Application entry point.\n" as u8*);
    b.writeString("import { printLine } from \"@modelscript/std/sys/bootstrap/io\";\n\n" as u8*);
    b.writeString("/// Returns the greeting message for the application.\n" as u8*);
    b.writeString("export function greet(): String {\n" as u8*);
    b.writeString("  return \"Hello from ModelScript!\";\n" as u8*);
    b.writeString("}\n\n" as u8*);
    b.writeString("/// Program entry point.\n" as u8*);
    b.writeString("export function main(): i32 {\n" as u8*);
    b.writeString("  printLine(greet());\n" as u8*);
    b.writeString("  return 0;\n" as u8*);
    b.writeString("}\n" as u8*);
    return b.toView();
  }
  if (templateName.equals("lib")) {
    b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
    b.writeString("/// Verified library module example.\n\n" as u8*);
    b.writeString("/// Clamps `value` into the closed interval `[lo, hi]`.\n" as u8*);
    b.writeString("export function clamp(value: i32, lo: i32, hi: i32): i32 {\n" as u8*);
    b.writeString("  require lo <= hi;\n" as u8*);
    b.writeString("  ensure {\n" as u8*);
    b.writeString("    result >= lo;\n" as u8*);
    b.writeString("    result <= hi;\n" as u8*);
    b.writeString("  }\n" as u8*);
    b.writeString("  if (value < lo) return lo;\n" as u8*);
    b.writeString("  if (value > hi) return hi;\n" as u8*);
    b.writeString("  return value;\n" as u8*);
    b.writeString("}\n\n" as u8*);
    b.writeString("/// Adds two integers.\n" as u8*);
    b.writeString("export function add(a: i32, b: i32): i32 {\n" as u8*);
    b.writeString("  return a + b;\n" as u8*);
    b.writeString("}\n" as u8*);
    return b.toView();
  }
  if (templateName.equals("sim")) {
    b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
    b.writeString("/// Simulation starter with physical unit annotations.\n\n" as u8*);
    b.writeString("/// Position in meters.\n" as u8*);
    b.writeString("@unit(\"m\")\n" as u8*);
    b.writeString("export newtype Meters = f64;\n\n" as u8*);
    b.writeString("/// Velocity in meters per second.\n" as u8*);
    b.writeString("@unit(\"m/s\")\n" as u8*);
    b.writeString("export newtype MetersPerSec = f64;\n\n" as u8*);
    b.writeString("/// Time step in seconds.\n" as u8*);
    b.writeString("@unit(\"s\")\n" as u8*);
    b.writeString("export newtype Seconds = f64;\n\n" as u8*);
    b.writeString("/// Advances a 1D particle by one explicit Euler step.\n" as u8*);
    b.writeString("export function stepEuler(pos: f64, vel: f64, dt: f64): f64 {\n" as u8*);
    b.writeString("  require dt >= 0.0;\n" as u8*);
    b.writeString("  return pos + vel * dt;\n" as u8*);
    b.writeString("}\n\n" as u8*);
    b.writeString("export function main(): i32 {\n" as u8*);
    b.writeString("  let x = 0.0;\n" as u8*);
    b.writeString("  let v = 2.0;\n" as u8*);
    b.writeString("  let dt = 0.1;\n" as u8*);
    b.writeString("  for (let i = 0; i < 10; i += 1) {\n" as u8*);
    b.writeString("    x = stepEuler(x, v, dt);\n" as u8*);
    b.writeString("  }\n" as u8*);
    b.writeString("  return 0;\n" as u8*);
    b.writeString("}\n" as u8*);
    return b.toView();
  }
  // dsl
  b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
  b.writeString("/// Minimal DSL starter with an AST enum and evaluator.\n\n" as u8*);
  b.writeString("/// Supported expression opcodes.\n" as u8*);
  b.writeString("export enum Op {\n" as u8*);
  b.writeString("  Add,\n" as u8*);
  b.writeString("  Sub,\n" as u8*);
  b.writeString("  Mul,\n" as u8*);
  b.writeString("}\n\n" as u8*);
  b.writeString("/// Evaluates a binary expression node.\n" as u8*);
  b.writeString("export function evalOp(op: i32, lhs: i32, rhs: i32): i32 {\n" as u8*);
  b.writeString("  if (op == 0) return lhs + rhs;\n" as u8*);
  b.writeString("  if (op == 1) return lhs - rhs;\n" as u8*);
  b.writeString("  if (op == 2) return lhs * rhs;\n" as u8*);
  b.writeString("  return 0;\n" as u8*);
  b.writeString("}\n\n" as u8*);
  b.writeString("export function main(): i32 {\n" as u8*);
  b.writeString("  let res = evalOp(0, 20, 22);\n" as u8*);
  b.writeString("  return 0 if res == 42 else 1;\n" as u8*);
  b.writeString("}\n" as u8*);
  return b.toView();
}

function templateTestSource(templateName: String): String {
  let b = new ByteBuffer(512);
  if (templateName.equals("lib")) {
    b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
    b.writeString("import { add, clamp } from \"../src/main\";\n\n" as u8*);
    b.writeString("export function main(): i32 {\n" as u8*);
    b.writeString("  if (add(2, 3) != 5) return 1;\n" as u8*);
    b.writeString("  if (clamp(-5, 0, 10) != 0) return 2;\n" as u8*);
    b.writeString("  if (clamp(5, 0, 10) != 5) return 3;\n" as u8*);
    b.writeString("  if (clamp(42, 0, 10) != 10) return 4;\n" as u8*);
    b.writeString("  return 0;\n" as u8*);
    b.writeString("}\n" as u8*);
    return b.toView();
  }
  if (templateName.equals("sim")) {
    b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
    b.writeString("import { stepEuler } from \"../src/main\";\n\n" as u8*);
    b.writeString("export function main(): i32 {\n" as u8*);
    b.writeString("  let x = stepEuler(1.0, 2.0, 0.5);\n" as u8*);
    b.writeString("  if (x < 1.99 || x > 2.01) return 1;\n" as u8*);
    b.writeString("  return 0;\n" as u8*);
    b.writeString("}\n" as u8*);
    return b.toView();
  }
  if (templateName.equals("dsl")) {
    b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
    b.writeString("import { evalOp } from \"../src/main\";\n\n" as u8*);
    b.writeString("export function main(): i32 {\n" as u8*);
    b.writeString("  if (evalOp(0, 20, 22) != 42) return 1;\n" as u8*);
    b.writeString("  if (evalOp(1, 50, 8) != 42) return 2;\n" as u8*);
    b.writeString("  if (evalOp(2, 6, 7) != 42) return 3;\n" as u8*);
    b.writeString("  return 0;\n" as u8*);
    b.writeString("}\n" as u8*);
    return b.toView();
  }
  b.writeString("// SPDX-License-Identifier: MIT\n" as u8*);
  b.writeString("import { main as appMain } from \"../src/main\";\n\n" as u8*);
  b.writeString("export function main(): i32 {\n" as u8*);
  b.writeString("  return appMain();\n" as u8*);
  b.writeString("}\n" as u8*);
  return b.toView();
}

function buildPackageJson(name: String, templateName: String): String {
  let b = new ByteBuffer(512);
  b.writeString("{\n" as u8*);
  b.writeString("  \"name\": \"" as u8*);
  b.writeView(name);
  b.writeString("\",\n" as u8*);
  b.writeString("  \"version\": \"0.1.0\",\n" as u8*);
  b.writeString("  \"private\": true,\n" as u8*);
  b.writeString("  \"modelscript\": {\n" as u8*);
  b.writeString("    \"template\": \"" as u8*);
  b.writeView(templateName);
  b.writeString("\",\n" as u8*);
  b.writeString("    \"entry\": \"src/main.ms\"\n" as u8*);
  b.writeString("  },\n" as u8*);
  b.writeString("  \"scripts\": {\n" as u8*);
  b.writeString("    \"build\": \"msc src/main.ms -o dist/out.wasm\",\n" as u8*);
  b.writeString("    \"check\": \"msc check src/main.ms\",\n" as u8*);
  b.writeString("    \"run\": \"msc run src/main.ms\",\n" as u8*);
  b.writeString("    \"test\": \"msc test tests\",\n" as u8*);
  b.writeString("    \"fmt\": \"msc fmt src/main.ms tests/main.test.ms\",\n" as u8*);
  b.writeString("    \"doc\": \"msc doc src/main.ms -o API.md\"\n" as u8*);
  b.writeString("  }\n" as u8*);
  b.writeString("}\n" as u8*);
  return b.toView();
}

function buildAgentsMd(name: String, templateName: String): String {
  let b = new ByteBuffer(768);
  b.writeString("# " as u8*);
  b.writeView(name);
  b.writeString("\n\nModelScript `" as u8*);
  b.writeView(templateName);
  b.writeString("` project.\n\n" as u8*);
  b.writeString("## Commands\n\n" as u8*);
  b.writeString("- `msc check src/main.ms` — parse, elaborate, and typecheck\n" as u8*);
  b.writeString("- `msc run src/main.ms` — compile and execute natively\n" as u8*);
  b.writeString("- `msc test tests` — run test suite\n" as u8*);
  b.writeString("- `msc fmt --check src/main.ms tests/main.test.ms` — verify formatting\n" as u8*);
  b.writeString("- `msc doc src/main.ms -o API.md` — generate Markdown API docs\n" as u8*);
  b.writeString("- `msc lint --fix src/main.ms` — run linter and apply safe fixes\n\n" as u8*);
  b.writeString("## Layout\n\n" as u8*);
  b.writeString("- `src/main.ms` — primary module\n" as u8*);
  b.writeString("- `tests/main.test.ms` — runnable tests\n" as u8*);
  return b.toView();
}

export function runCliInit(templateName: String, targetDir: String): i32 {
  let valid =
    templateName.equals("app") ||
    templateName.equals("lib") ||
    templateName.equals("sim") ||
    templateName.equals("dsl");
  if (!valid) {
    let eb = new ByteBuffer(256);
    eb.writeString("error: unknown template '" as u8*);
    eb.writeView(templateName);
    eb.writeString("' (expected app, lib, sim, or dsl)\n" as u8*);
    printError(eb.data as usize, eb.len as usize);
    return 1;
  }

  let dir: String = targetDir if (targetDir.isValid() && targetDir.len > 0) else ".";
  let srcDir = joinInitPath(dir, "src");
  let testsDir = joinInitPath(dir, "tests");
  if (!ensureDirRecursive(dir) || !ensureDirRecursive(srcDir) || !ensureDirRecursive(testsDir)) {
    printError("error: failed to create project directories\n" as usize, 43);
    return 1;
  }

  let projName = projectBaseName(dir);
  let mainPath = joinInitPath(dir, "src/main.ms");
  let testPath = joinInitPath(dir, "tests/main.test.ms");
  let pkgPath = joinInitPath(dir, "package.json");
  let agentsPath = joinInitPath(dir, "AGENTS.md");

  if (!writeScaffoldFile(mainPath, templateMainSource(templateName))) return 2;
  if (!writeScaffoldFile(testPath, templateTestSource(templateName))) return 2;
  if (!writeScaffoldFile(pkgPath, buildPackageJson(projName, templateName))) return 2;
  if (!writeScaffoldFile(agentsPath, buildAgentsMd(projName, templateName))) return 2;

  let mb = new ByteBuffer(256);
  mb.writeString("initialized " as u8*);
  mb.writeView(templateName);
  mb.writeString(" project in " as u8*);
  mb.writeView(dir);
  mb.writeByte(10);
  print(mb.data as usize, mb.len as usize);
  return 0;
}
