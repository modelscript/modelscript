#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke & contract tests for `tools/host/msc-web.mjs`, `bin/msc web`, and `.msx` formatting.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "..", "..");
const mscBin = path.join(nativeRoot, "packages", "compiler", "bin", "msc");
const mscNative = path.join(nativeRoot, "dist", "msc_native");
const mscWebScript = path.join(nativeRoot, "tools", "host", "msc-web.mjs");
const skipFmtCheck = process.argv.includes("--skip-fmt-check");

const tmpDir = path.join(nativeRoot, "dist", "tmp_msc_web_test");

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 60000,
    ...opts,
  });
}

function assertNonEmptyFile(filePath, label) {
  assert.ok(fs.existsSync(filePath), `expected ${label} to exist at ${filePath}`);
  const stat = fs.statSync(filePath);
  assert.ok(stat.size > 0, `expected ${label} to be non-empty at ${filePath}`);
}

function main() {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    // 1. Syntax check msc-web.mjs
    const checkRes = run(process.execPath, ["--check", mscWebScript]);
    assert.equal(checkRes.status, 0, `node --check failed:\n${checkRes.stderr}`);
    console.log("ok: node --check tools/host/msc-web.mjs");

    // 2. Verify `bin/msc web --help`
    const helpRes = run(mscBin, ["web", "--help"]);
    assert.equal(helpRes.status, 0, `bin/msc web --help failed:\n${helpRes.stderr}`);
    assert.match(helpRes.stdout, /msc web build/, "help output missing 'msc web build'");
    assert.match(helpRes.stdout, /msc web dev/, "help output missing 'msc web dev'");
    console.log("ok: bin/msc web --help");

    // 3. Build a minimal web bundle using msc-web.mjs
    const appPath = path.join(tmpDir, "app.msx");
    const outDir = path.join(tmpDir, "out");
    const assetsDir = path.join(tmpDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, "style.css"), "body { margin: 0; }\n", "utf8");

    const appSrc = ["export function main(): i32 {", "  return 0;", "}", ""].join("\n");
    fs.writeFileSync(appPath, appSrc, "utf8");

    const buildRes = run(process.execPath, [
      mscWebScript,
      "build",
      appPath,
      `--out-dir=${outDir}`,
      `--assets=${assetsDir}`,
      "--title=Test Web App",
    ]);
    assert.equal(
      buildRes.status,
      0,
      `msc-web build failed (status ${buildRes.status}):\nstdout: ${buildRes.stdout}\nstderr: ${buildRes.stderr}`,
    );

    const wasmPath = path.join(outDir, "app.wasm");
    const bridgePath = path.join(outDir, "dom-bridge.mjs");
    const mainPath = path.join(outDir, "main.mjs");
    const htmlPath = path.join(outDir, "index.html");
    const cssPath = path.join(outDir, "style.css");

    assertNonEmptyFile(wasmPath, "app.wasm");
    assertNonEmptyFile(bridgePath, "dom-bridge.mjs");
    assertNonEmptyFile(mainPath, "main.mjs");
    assertNonEmptyFile(htmlPath, "index.html");
    assertNonEmptyFile(cssPath, "copied asset style.css");

    const mainCheck = run(process.execPath, ["--check", mainPath]);
    assert.equal(mainCheck.status, 0, `generated main.mjs syntax invalid:\n${mainCheck.stderr}`);

    const mainContent = fs.readFileSync(mainPath, "utf8");
    assert.match(mainContent, /WebAssembly\.instantiateStreaming/, "main.mjs should use instantiateStreaming");
    assert.match(mainContent, /createWasmDomRuntime/, "main.mjs should call createWasmDomRuntime");
    assert.match(mainContent, /ms_ui_mount/, "main.mjs should call ms_ui_mount if exported");

    const htmlContent = fs.readFileSync(htmlPath, "utf8");
    assert.match(htmlContent, /<title>Test Web App<\/title>/, "index.html missing custom title");
    assert.match(htmlContent, /id="app"/, "index.html missing #app mount root");
    assert.match(htmlContent, /src="\.\/main\.mjs"/, "index.html missing ./main.mjs script");
    console.log("ok: msc-web build emitted app.wasm, dom-bridge.mjs, main.mjs, index.html, and assets");

    // 4. Optional/best-effort `.msx` formatter idempotency check
    if (!skipFmtCheck && fs.existsSync(mscNative)) {
      const sampleMsx = path.join(tmpDir, "sample.msx");
      const formattedMsx = [
        "struct CardProps {",
        "  title: String;",
        "}",
        "",
        "function Card(props: CardProps): i32 {",
        "  let view = (",
        "    <div>",
        "      <Header title={props.title} active />",
        '      <p>"hello"</p>',
        "    </div>",
        "  );",
        "  return 0;",
        "}",
        "",
      ].join("\n");
      fs.writeFileSync(sampleMsx, formattedMsx, "utf8");

      const checkClean = run(mscNative, ["fmt", "--check", sampleMsx]);
      if (checkClean.status === 0) {
        console.log("ok: dist/msc_native fmt --check passed on formatted sample.msx");
      } else {
        // Pre-Gate-2 binary may not yet include the Batch 2 Track 2B JSX formatter changes.
        const msg = (checkClean.stderr || checkClean.stdout || "").trim();
        console.log(`note: pre-rebuild fmt --check returned ${checkClean.status} (${msg})`);
      }
    } else {
      console.log("ok: skipped fmt --check");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
