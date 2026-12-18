// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host", "run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
const tmpDir = path.join(pkgDir, "tests", "tmp-eco");

fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(path.join(tmpDir, ".modelscript", "store", "abc123"), { recursive: true });

try {
  // 1. Test .modelscript/lock.json + package.json bare import + JSX syntax + SSR rendering
  const depDir = path.join(tmpDir, ".modelscript", "store", "abc123");
  fs.writeFileSync(
    path.join(depDir, "package.json"),
    JSON.stringify({
      name: "@test/ui-helper",
      version: "0.1.0",
      exports: { ".": { wasm: "./index.ms", default: "./index.ms" } },
    }),
  );
  fs.writeFileSync(
    path.join(depDir, "index.ms"),
    `export fn badgeLabel(): usize {\n  return "[ModelScript]" as usize;\n}\n`,
  );

  // Copy std/platform/sys/web/msx.ms into a local store package @modelscript/web to test bare package import
  const webDepDir = path.join(tmpDir, ".modelscript", "store", "web456");
  fs.mkdirSync(webDepDir, { recursive: true });
  fs.writeFileSync(
    path.join(webDepDir, "package.json"),
    JSON.stringify({
      name: "@modelscript/web",
      version: "0.1.0",
      exports: { "./msx": "./msx.ms" },
    }),
  );
  fs.copyFileSync(path.join(pkgDir, "std", "sys", "web", "msx.ms"), path.join(webDepDir, "msx.ms"));

  fs.writeFileSync(
    path.join(tmpDir, "package.json"),
    JSON.stringify({
      name: "eco-app",
      version: "0.1.0",
      targets: ["wasm"],
      dependencies: {
        "@test/ui-helper": "0.1.0",
        "@modelscript/web": "0.1.0",
      },
    }),
  );
  fs.writeFileSync(
    path.join(tmpDir, ".modelscript", "lock.json"),
    JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/ui-helper": { version: "0.1.0", path: depDir },
        "@modelscript/web": { version: "0.1.0", path: webDepDir },
      },
    }),
  );

  const appMs = path.join(tmpDir, "app.ms");
  const appWasm = path.join(tmpDir, "app.wasm");
  fs.writeFileSync(
    appMs,
    `import { badgeLabel } from "@test/ui-helper";
import { msxProp, msxChild, msx, msxFragment, msxText, renderToStdout } from "@modelscript/web/msx";

export fn add(a: i32, b: i32): i32 {
  return a + b;
}

fn Badge(props: usize, children: usize): usize {
  let label: usize = badgeLabel();
  return <span>{msxText(label)}</span>;
}

export fn main(): i32 {
  let view: usize = (
    <div class="card" id="main">
      <Badge />
      <>
        <br />
        <p>"Ready"</p>
      </>
    </div>
  );
  renderToStdout(view);
  return 0;
}
`,
  );

  execFileSync("node", [runWasm, msxWasm, appMs, "-o", appWasm], { stdio: "inherit" });
  const runOut = execFileSync("node", [runWasm, appWasm], { encoding: "utf8" });
  assert.equal(
    runOut.trim(),
    `<div class="card" id="main"><span>[ModelScript]</span><br /><p>Ready</p></div>`,
  );
  console.log("1. OK: package.json + .modelscript/lock.json + MSX syntax + SSR verified:", runOut.trim());

  // 2. Test Node.js ESM loader (`--import @modelscript/compiler/register`)
  const nodeEntry = path.join(tmpDir, "use-ms.mjs");
  fs.writeFileSync(
    nodeEntry,
    `import { add } from "./app.ms";
if (add(20, 22) !== 42) throw new Error("Expected 42");
console.log("NODE_ESM_OK:" + add(20, 22));
`,
  );
  const loaderPath = path.join(pkgDir, "host", "node-loader.mjs");
  const nodeOut = execFileSync("node", ["--import", pathToFileURL(loaderPath).href, nodeEntry], {
    encoding: "utf8",
    env: { ...process.env, MODELSCRIPT_HOME: path.join(tmpDir, ".modelscript-home") },
  });
  assert.ok(nodeOut.includes("NODE_ESM_OK:42"), `Unexpected Node ESM output: ${nodeOut}`);
  console.log("2. OK: Node.js ESM loader (`node --import .../node-loader.mjs`) verified:", nodeOut.trim());

  // 3. Verify msx-browser.mjs parses and exports expected functions
  const browserMod = await import(pathToFileURL(path.join(pkgDir, "host", "msx-browser.mjs")).href);
  assert.equal(typeof browserMod.runModelScriptElement, "function");
  assert.equal(typeof browserMod.runAllModelScripts, "function");
  console.log("3. OK: host/msx-browser.mjs module exports verified");

  // 4. End-to-end registry publish -> install -> .modelscript/store -> compile & run
  const regStore = new Map();
  const tarballs = new Map();
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "PUT") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        regStore.set(body.name, body);
        for (const [k, att] of Object.entries(body._attachments || {})) {
          tarballs.set(k, Buffer.from(att.data, "base64"));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === "GET" && urlPath.includes("/-/")) {
      const tgzName = urlPath.split("/-/")[1];
      const buf = tarballs.get(tgzName);
      if (!buf) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(buf);
      return;
    }
    if (req.method === "GET") {
      const decoded = decodeURIComponent(urlPath.slice(1));
      const meta = regStore.get(decoded);
      if (!meta) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(meta));
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const regUrl = `http://127.0.0.1:${port}`;
    const msHome = path.join(tmpDir, ".modelscript-reg-home");
    const msxCli = path.join(pkgDir, "host", "ms.mjs");
    const pubDir = path.join(tmpDir, "pub-pkg");
    const consDir = path.join(tmpDir, "cons-pkg");
    fs.mkdirSync(pubDir, { recursive: true });
    fs.mkdirSync(consDir, { recursive: true });

    fs.writeFileSync(
      path.join(pubDir, "package.json"),
      JSON.stringify({
        name: "@demo/greeter",
        version: "1.0.0",
        targets: ["wasm"],
        exports: { ".": { wasm: "./greet.ms", default: "./greet.ms" } },
        registry: regUrl,
      }),
    );
    fs.writeFileSync(
      path.join(pubDir, "greet.ms"),
      `export fn magicNumber(): i32 { return 77; }\n`,
    );

    const cliEnv = { ...process.env, MODELSCRIPT_HOME: msHome };
    await execFileAsync("node", [msxCli, "login", "--token=ms_pat_test123", `--registry=${regUrl}`], { env: cliEnv });
    await execFileAsync("node", [msxCli, "publish"], { cwd: pubDir, env: cliEnv });

    fs.writeFileSync(
      path.join(consDir, "package.json"),
      JSON.stringify({
        name: "consumer-app",
        version: "1.0.0",
        registry: regUrl,
      }),
    );
    await execFileAsync("node", [msxCli, "add", "@demo/greeter@1.0.0"], { cwd: consDir, env: cliEnv });
    assert.ok(!fs.existsSync(path.join(consDir, "node_modules")), "Must not create node_modules");
    assert.ok(fs.existsSync(path.join(consDir, ".modelscript", "lock.json")), "Must create .modelscript/lock.json");

    const consMain = path.join(consDir, "main.ms");
    const consWasm = path.join(consDir, "main.wasm");
    fs.writeFileSync(
      consMain,
      `import { magicNumber } from "@demo/greeter";\nexport fn main(): i32 { return magicNumber() == 77 ? 0 : 1; }\n`,
    );
    execFileSync("node", [runWasm, msxWasm, consMain, "-o", consWasm], { stdio: "inherit" });
    execFileSync("node", [runWasm, consWasm], { stdio: "inherit" });
    console.log("4. OK: Registry login -> publish (.tgz) -> add/install (.modelscript/store, zero node_modules) -> compile & run verified");

    // 5. AOT HTML bundler (`msx build msx-demo.html -o ...`)
    const htmlOutDir = path.join(tmpDir, "dist-html");
    const demoHtml = path.join(pkgDir, "host", "dev-ui", "msx-demo.html");
    await execFileAsync("node", [msxCli, "build", demoHtml, "-o", htmlOutDir]);
    const builtHtml = fs.readFileSync(path.join(htmlOutDir, "msx-demo.html"), "utf8");
    assert.ok(!builtHtml.includes('<script type="text/modelscript">'), "AOT HTML must replace <script type=text/modelscript>");
    assert.ok(!builtHtml.includes("msx-browser.mjs"), "AOT HTML must strip msx-browser.mjs");
    assert.ok(builtHtml.includes('src="./assets/msx-'), "AOT HTML must reference ./assets/msx-*.mjs");
    console.log("5. OK: AOT HTML bundler (`msx build msx-demo.html`) verified");

    // 6. --emit-js-glue (.mjs + .d.ts emission directly from dist/ms & msx.wasm)
    const glueOutWasm = path.join(tmpDir, "glue-mod.wasm");
    const glueSrc = path.join(tmpDir, "glue-mod.ms");
    fs.writeFileSync(glueSrc, `export fn mul(a: i32, b: i32): i32 { return a * b; }\n`);
    await execFileAsync("node", [runWasm, msxWasm, glueSrc, "-o", glueOutWasm, "--emit-js-glue"]);
    const glueMjs = path.join(tmpDir, "glue-mod.mjs");
    const glueDts = path.join(tmpDir, "glue-mod.d.ts");
    assert.ok(fs.existsSync(glueMjs), "Expected --emit-js-glue to write .mjs");
    assert.ok(fs.existsSync(glueDts), "Expected --emit-js-glue to write .d.ts");
    const glueMod = await import(pathToFileURL(glueMjs).href);
    assert.equal(glueMod.mul(6, 7), 42);
    console.log("6. OK: --emit-js-glue (.mjs + .d.ts) verified: mul(6, 7) =", glueMod.mul(6, 7));
  } finally {
    server.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
