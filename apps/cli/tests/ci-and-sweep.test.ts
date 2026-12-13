// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  buildCiDossier,
  checkPolyglotFile,
  Ci,
  CI_DOMAIN_PRESETS,
  createAirgapBundle,
  createStdlibCoreAirgapBundle,
  discoverPolyglotFiles,
  evaluateCiGateExitCode,
  mergeCiPresetConfig,
  runCrossFileChecks,
  runPresetExecutionStages,
  SUPPORTED_POLYGLOT_EXTENSIONS,
  toJunitXml,
  toSarifReport,
  verifyDossierFile,
  verifyWorkspaceLockfile,
  type CiDomainPresetId,
  type CiFileResult,
} from "../src/commands/ci.js";
import {
  computeShardPlan,
  createCompressedWorkspaceBundle,
  estimateSweepLocal,
  packagePolyglotWorkspace,
  resolveSweepTemplate,
  submitPolyglotSweepRemote,
  Sweep,
  SWEEP_TEMPLATES,
  type SweepCostEstimate,
} from "../src/commands/sweep.js";
import { loadCliEnterpriseModule } from "../src/ee-loader.js";
import { writeLockfile } from "../src/util/lockfile.js";

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe("Headless Polyglot CI/CD & Batch Sweep CLI (msx ci, msx sweep)", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "msx-ci-sweep-test-"));
  let origLog: typeof console.log;
  let origError: typeof console.error;

  before(() => {
    origLog = console.log;
    origError = console.error;
    console.log = () => {};
    console.error = () => {};
  });

  after(() => {
    console.log = origLog;
    console.error = origError;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("toSarifReport produces valid SARIF 2.1.0 schema and maps diagnostics accurately", () => {
    const sampleResults: CiFileResult[] = [
      {
        file: path.join(tempRoot, "models", "Plant.mo"),
        language: "modelica",
        sha256: "abc123",
        bytes: 42,
        status: "fail",
        durationMs: 12.5,
        diagnostics: [
          {
            file: path.join(tempRoot, "models", "Plant.mo"),
            language: "modelica",
            line: 4,
            column: 7,
            severity: "error",
            code: "M2002",
            rule: "variable-not-found",
            message: "Variable 'foo' not found in scope.",
          },
          {
            file: path.join(tempRoot, "models", "Arch.sysml"),
            language: "sysml2",
            line: 9,
            column: 3,
            severity: "warning",
            code: "S3001",
            rule: "unused-part",
            message: "Part 'spare' is never connected.",
          },
        ],
      },
    ];

    const sarif = toSarifReport(sampleResults, tempRoot);
    assert.strictEqual(sarif.version, "2.1.0");
    assert.ok(sarif.$schema.includes("sarif-schema-2.1.0.json"));
    assert.strictEqual(sarif.runs.length, 1);

    const run = sarif.runs[0]!;
    assert.strictEqual(run.tool.driver.name, "ModelScript");
    assert.strictEqual(run.tool.driver.rules.length, 2);
    assert.strictEqual(run.results.length, 2);

    const errRes = run.results[0]!;
    assert.strictEqual(errRes.ruleId, "M2002");
    assert.strictEqual(errRes.level, "error");
    assert.strictEqual(errRes.message.text, "Variable 'foo' not found in scope.");
    assert.strictEqual(errRes.locations[0]?.physicalLocation.artifactLocation.uri, "models/Plant.mo");
    assert.strictEqual(errRes.locations[0]?.physicalLocation.region?.startLine, 4);
    assert.strictEqual(errRes.locations[0]?.physicalLocation.region?.startColumn, 7);

    const warnRes = run.results[1]!;
    assert.strictEqual(warnRes.ruleId, "S3001");
    assert.strictEqual(warnRes.level, "warning");
    assert.strictEqual(warnRes.locations[0]?.physicalLocation.artifactLocation.uri, "models/Arch.sysml");
  });

  test("toJunitXml properly escapes XML special characters and reports failure counts", () => {
    const results: CiFileResult[] = [
      {
        file: "dir/ok.mo",
        language: "modelica",
        sha256: "111",
        bytes: 10,
        status: "pass",
        durationMs: 5,
        diagnostics: [],
      },
      {
        file: "dir/bad<1>&\"2\"'3'.raw",
        language: "psse",
        sha256: "222",
        bytes: 20,
        status: "fail",
        durationMs: 15,
        diagnostics: [
          {
            file: "dir/bad<1>&\"2\"'3'.raw",
            language: "psse",
            line: 2,
            column: 1,
            severity: "error",
            code: "P&<1>",
            rule: "bad<'rule'>",
            message: `Value x < 0 & y > 1 in "bus" 'A'`,
          },
        ],
      },
    ];

    const xml = toJunitXml(results, `suite<"&'>`);
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(xml.includes('<testsuites name="suite&lt;&quot;&amp;&apos;&gt;" tests="2" failures="1" errors="0"'));
    assert.ok(xml.includes('<testsuite name="suite&lt;&quot;&amp;&apos;&gt;" tests="2" failures="1" errors="0"'));
    assert.ok(xml.includes('name="dir/bad&lt;1&gt;&amp;&quot;2&quot;&apos;3&apos;.raw"'));
    assert.ok(xml.includes('type="bad&lt;&apos;rule&apos;&gt;"'));
    assert.ok(xml.includes("Value x &lt; 0 &amp; y &gt; 1 in &quot;bus&quot; &apos;A&apos;"));
    assert.ok(!xml.includes("Value x < 0 & y > 1"));
  });

  test("createAirgapBundle walks source directory, copies files, and writes verifiable bundle-manifest.json", () => {
    const srcDir = path.join(tempRoot, "airgap-src");
    const outDir = path.join(tempRoot, "airgap-out");
    fs.mkdirSync(path.join(srcDir, "nested", "sub"), { recursive: true });

    const contentA = "model Alpha\n  Real x;\nend Alpha;\n";
    const contentB = "package Beta {}\n";
    fs.writeFileSync(path.join(srcDir, "alpha.mo"), contentA, "utf-8");
    fs.writeFileSync(path.join(srcDir, "nested", "sub", "beta.sysml"), contentB, "utf-8");

    const manifest = createAirgapBundle(srcDir, outDir);
    assert.strictEqual(manifest.version, "1.0");
    assert.strictEqual(manifest.fileCount, 2);
    assert.strictEqual(manifest.totalBytes, Buffer.byteLength(contentA) + Buffer.byteLength(contentB));
    assert.ok(!Number.isNaN(Date.parse(manifest.generatedAt)));

    const manifestPath = path.join(outDir, "bundle-manifest.json");
    assert.ok(fs.existsSync(manifestPath));
    const diskManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as typeof manifest;
    assert.deepStrictEqual(diskManifest.files, manifest.files);

    assert.strictEqual(manifest.files[0]?.path, "alpha.mo");
    assert.strictEqual(manifest.files[0]?.sha256, sha256(contentA));
    assert.strictEqual(manifest.files[1]?.path, "nested/sub/beta.sysml");
    assert.strictEqual(manifest.files[1]?.sha256, sha256(contentB));

    for (const entry of manifest.files) {
      const copiedBuf = fs.readFileSync(path.join(outDir, entry.path));
      assert.strictEqual(sha256(copiedBuf), entry.sha256);
      assert.strictEqual(copiedBuf.byteLength, entry.size);
    }
  });

  test("discoverPolyglotFiles recognizes all 26 supported polyglot extensions", () => {
    const extDir = path.join(tempRoot, "all-exts");
    fs.mkdirSync(extDir, { recursive: true });
    for (const ext of SUPPORTED_POLYGLOT_EXTENSIONS) {
      fs.writeFileSync(path.join(extDir, `sample${ext}`), `// ${ext}\n`, "utf-8");
    }
    fs.writeFileSync(path.join(extDir, "ignore.txt"), "not a model", "utf-8");

    const { files, missingPaths } = discoverPolyglotFiles([extDir]);
    assert.strictEqual(missingPaths.length, 0);
    assert.strictEqual(files.length, SUPPORTED_POLYGLOT_EXTENSIONS.length);
    assert.ok(!files.some((f) => f.endsWith("ignore.txt")));
  });

  test("packagePolyglotWorkspace collects mixed .mo, .sysml, .raw, .kicad_sch files deterministically", () => {
    const wsDir = path.join(tempRoot, "polyglot-ws");
    fs.mkdirSync(path.join(wsDir, "grid"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "ecad"), { recursive: true });

    const moText = "model M Real x; equation der(x) = -x; end M;\n";
    const sysmlText = "package SystemArch { part def Controller; }\n";
    const rawText =
      "0,   100.00, 33, 0, 1, 60.00\nTEST CASE\nLINE 3\n1,'BUS1',138.0,1,1,1,1,1.0,0.0\n0 / END OF BUS DATA\nQ\n";
    const schText = "(kicad_sch (version 20230121) (generator eeschema))\n";

    fs.writeFileSync(path.join(wsDir, "plant.mo"), moText, "utf-8");
    fs.writeFileSync(path.join(wsDir, "arch.sysml"), sysmlText, "utf-8");
    fs.writeFileSync(path.join(wsDir, "grid", "case.raw"), rawText, "utf-8");
    fs.writeFileSync(path.join(wsDir, "ecad", "board.kicad_sch"), schText, "utf-8");
    fs.writeFileSync(path.join(wsDir, "README.md"), "# ignore me\n", "utf-8");

    const pkg1 = packagePolyglotWorkspace([wsDir]);
    const pkg2 = packagePolyglotWorkspace([wsDir]);

    assert.strictEqual(pkg1.workspaceHash, pkg2.workspaceHash);
    assert.strictEqual(pkg1.fileCount, 4);
    assert.deepStrictEqual(
      pkg1.files.map((f) => ({ path: f.path, language: f.language })),
      [
        { path: "arch.sysml", language: "sysml2" },
        { path: "ecad/board.kicad_sch", language: "kicad" },
        { path: "grid/case.raw", language: "psse" },
        { path: "plant.mo", language: "modelica" },
      ],
    );
    assert.strictEqual(pkg1.files[3]?.sha256, sha256(moText));
    assert.strictEqual(pkg1.files[3]?.bytes, Buffer.byteLength(moText));
  });

  test("computeShardPlan and msx sweep run --target local emit sweep-manifest.json and shards", async () => {
    const plan = computeShardPlan({
      templateId: "multiphysics-coupled",
      workspaceHash: "deadbeef".repeat(8),
      samples: 10,
      shardSize: 3,
      maxParallel: 2,
    });

    assert.strictEqual(plan.totalSamples, 10);
    assert.strictEqual(plan.shardSize, 3);
    assert.strictEqual(plan.totalShards, 4);
    assert.strictEqual(plan.concurrencyWaves, 2);
    assert.deepStrictEqual(
      plan.shards.map((s) => ({
        idx: s.shardIndex,
        count: s.sampleCount,
        start: s.startSample,
        end: s.endSample,
        file: s.manifestFile,
      })),
      [
        { idx: 0, count: 3, start: 0, end: 2, file: "shards/shard-0.json" },
        { idx: 1, count: 3, start: 3, end: 5, file: "shards/shard-1.json" },
        { idx: 2, count: 3, start: 6, end: 8, file: "shards/shard-2.json" },
        { idx: 3, count: 1, start: 9, end: 9, file: "shards/shard-3.json" },
      ],
    );

    const wsDir = path.join(tempRoot, "polyglot-ws");
    const outDir = path.join(tempRoot, "sweep-local-out");
    const origExit = process.exitCode;
    process.exitCode = 0;

    try {
      await Sweep.handler({
        _: ["sweep", "run"],
        $0: "msx",
        action: "run",
        paths: [wsDir],
        template: "multiphysics-coupled",
        samples: 10,
        shardSize: 3,
        maxParallel: 2,
        target: "local",
        out: outDir,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
    } finally {
      process.exitCode = origExit;
    }

    const sweepManifestPath = path.join(outDir, "sweep-manifest.json");
    assert.ok(fs.existsSync(sweepManifestPath));
    const manifest = JSON.parse(fs.readFileSync(sweepManifestPath, "utf-8")) as {
      shardPlan: typeof plan;
      workspace: { fileCount: number };
    };
    assert.strictEqual(manifest.workspace.fileCount, 4);
    assert.strictEqual(manifest.shardPlan.totalShards, 4);

    for (let i = 0; i < 4; i++) {
      const shardFile = path.join(outDir, "shards", `shard-${i}.json`);
      assert.ok(fs.existsSync(shardFile), `Expected shard file ${shardFile}`);
      const shard = JSON.parse(fs.readFileSync(shardFile, "utf-8")) as { shardIndex: number; sampleCount: number };
      assert.strictEqual(shard.shardIndex, i);
      assert.strictEqual(shard.sampleCount, i < 3 ? 3 : 1);
    }
  });

  test("msx sweep templates, 17 server IDs, legacy aliases, and remote bundle + report-html dispatch", async () => {
    const expectedIds = [
      "psse-n1",
      "pscad-scr-lvrt",
      "opendss-hosting",
      "modelica-uq",
      "ssp-cosim-uq",
      "ampl-scenario-opt",
      "spice-pvt",
      "kicad-tolerance",
      "telecom-rf-siting",
      "olga-flow-assurance",
      "lps-surge",
      "adas-openscenario",
      "gensys-homologation",
      "cad-cae-parametric",
      "nuclear-bepu-wilks",
      "pharma-poppk",
      "water-climate-ensemble",
    ];
    assert.strictEqual(SWEEP_TEMPLATES.length, 17);
    assert.deepStrictEqual(
      SWEEP_TEMPLATES.map((t) => t.id),
      expectedIds,
    );

    for (const id of expectedIds) {
      assert.strictEqual(resolveSweepTemplate(id).id, id);
    }
    assert.strictEqual(resolveSweepTemplate("modelica-doe").id, "modelica-uq");
    assert.strictEqual(resolveSweepTemplate("sysml2-trade-study").id, "modelica-uq");
    assert.strictEqual(resolveSweepTemplate("grid-n1-contingency").id, "psse-n1");
    assert.strictEqual(resolveSweepTemplate("ecad-monte-carlo").id, "spice-pvt");
    assert.strictEqual(resolveSweepTemplate("multiphysics-coupled").id, "ssp-cosim-uq");
    assert.strictEqual(resolveSweepTemplate("process-flow-uq").id, "olga-flow-assurance");
    assert.strictEqual(resolveSweepTemplate("autonomy-scenario-matrix").id, "adas-openscenario");
    assert.throws(() => resolveSweepTemplate("does-not-exist"), /Unknown sweep template/);

    const logs: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await Sweep.handler({
        _: ["sweep", "templates"],
        $0: "msx",
        action: "templates",
        json: true,
      });
    } finally {
      console.log = orig;
    }

    const parsedTemplates = JSON.parse(logs.join("\n")) as { templates: typeof SWEEP_TEMPLATES };
    assert.strictEqual(parsedTemplates.templates.length, 17);

    // Remote HPC mock test: /bundles -> /polyglot -> /report.html
    const requests: Array<{ method: string; url: string; contentType: string; auth: string }> = [];
    let uploadedBundleFiles: Array<{ path: string; content: string }> = [];
    let polyglotPayload: Record<string, unknown> = {};
    const mockHtml = "<html><body><h1>Remote HPC Report</h1></body></html>";

    const server = http.createServer((req, res) => {
      const url = req.url || "";
      const method = req.method || "GET";
      const contentType = String(req.headers["content-type"] || "");
      const auth = String(req.headers["authorization"] || "");
      requests.push({ method, url, contentType, auth });

      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBuf = Buffer.concat(chunks);
        if (method === "POST" && url === "/api/v1/cae/sweeps/bundles") {
          const parsedBundle = JSON.parse(gunzipSync(rawBuf).toString("utf-8")) as {
            files: Array<{ path: string; content: string }>;
          };
          uploadedBundleFiles = parsedBundle.files;
          const expectedHash = createCompressedWorkspaceBundle([path.join(tempRoot, "polyglot-ws")]).bundleHash;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ bundleHash: expectedHash, workspaceBundleHash: expectedHash }));
          return;
        }
        if (method === "POST" && url === "/api/v1/cae/sweeps/polyglot") {
          polyglotPayload = JSON.parse(rawBuf.toString("utf-8")) as Record<string, unknown>;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sweepId: polyglotPayload["sweepId"], status: "queued" }));
          return;
        }
        if (method === "GET" && /^\/api\/v1\/cae\/sweeps\/polyglot\/[^/]+\/report\.html$/.test(url)) {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(mockHtml);
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const apiUrl = `http://127.0.0.1:${addr.port}`;
    const origCiToken = process.env["MODELSCRIPT_CI_TOKEN"];
    const origExit = process.exitCode;
    process.env["MODELSCRIPT_CI_TOKEN"] = "ci-secret-token-xyz";
    process.exitCode = 0;

    const remoteReportOut = path.join(tempRoot, "reports", "remote-sweep.html");
    try {
      await Sweep.handler({
        _: ["sweep", "run"],
        $0: "msx",
        action: "run",
        paths: [path.join(tempRoot, "polyglot-ws")],
        template: "modelica-doe",
        samples: 6,
        shardSize: 2,
        maxParallel: 2,
        target: "hpc",
        apiUrl,
        reportHtml: remoteReportOut,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
      assert.strictEqual(requests.length, 3);
      assert.strictEqual(requests[0]?.method, "POST");
      assert.strictEqual(requests[0]?.url, "/api/v1/cae/sweeps/bundles");
      assert.strictEqual(requests[0]?.contentType, "application/gzip");
      assert.strictEqual(requests[0]?.auth, "Bearer ci-secret-token-xyz");
      assert.strictEqual(uploadedBundleFiles.length, 4);

      assert.strictEqual(requests[1]?.method, "POST");
      assert.strictEqual(requests[1]?.url, "/api/v1/cae/sweeps/polyglot");
      assert.strictEqual(polyglotPayload["target"], "hpc");
      assert.strictEqual(polyglotPayload["templateId"], "modelica-uq");
      assert.strictEqual(polyglotPayload["samples"], 6);
      assert.match(String(polyglotPayload["workspaceBundleHash"]), /^[0-9a-f]{64}$/);
      assert.strictEqual(polyglotPayload["files"], undefined);

      assert.strictEqual(requests[2]?.method, "GET");
      assert.match(requests[2]?.url ?? "", /^\/api\/v1\/cae\/sweeps\/polyglot\/.+\/report\.html$/);
      assert.strictEqual(fs.readFileSync(remoteReportOut, "utf-8"), mockHtml);
    } finally {
      if (origCiToken !== undefined) process.env["MODELSCRIPT_CI_TOKEN"] = origCiToken;
      else delete process.env["MODELSCRIPT_CI_TOKEN"];
      process.exitCode = origExit;
      server.close();
    }
  });

  test("CI gate exit codes, dossier SHA-256 integrity, and artifact generation", async () => {
    const cleanDir = path.join(tempRoot, "ci-clean");
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(
      path.join(cleanDir, "Valid.mo"),
      "model Valid\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend Valid;\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(cleanDir, "Valid.kicad_sch"),
      "(kicad_sch (version 20230121) (generator eeschema))\n",
      "utf-8",
    );

    const sarifOut = path.join(tempRoot, "reports", "gate.sarif");
    const junitOut = path.join(tempRoot, "reports", "gate.junit.xml");
    const dossierOut = path.join(tempRoot, "reports", "gate.dossier.json");

    const origExit = process.exitCode;
    process.exitCode = 0;

    try {
      await Ci.handler({
        _: ["ci", "gate"],
        $0: "msx",
        action: "gate",
        paths: [cleanDir],
        sarif: sarifOut,
        junit: junitOut,
        dossier: dossierOut,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
    } finally {
      process.exitCode = origExit;
    }

    assert.ok(fs.existsSync(sarifOut));
    assert.ok(fs.existsSync(junitOut));
    assert.ok(fs.existsSync(dossierOut));

    const dossier = JSON.parse(fs.readFileSync(dossierOut, "utf-8")) as ReturnType<typeof buildCiDossier>;
    assert.strictEqual(dossier.status, "pass");
    assert.strictEqual(dossier.summary.fileCount, 2);
    assert.match(dossier.sha256, /^[0-9a-f]{64}$/);
    assert.strictEqual(dossier.sha256, dossier.integrity.digest);

    // Deterministic exit codes: 1 for lint fail, 2 for safety gate fail, 3 for missing config/path
    const lintFailExit = evaluateCiGateExitCode([
      {
        file: "bad.mo",
        language: "modelica",
        sha256: "000",
        bytes: 5,
        status: "fail",
        durationMs: 1,
        diagnostics: [
          {
            file: "bad.mo",
            language: "modelica",
            line: 1,
            column: 1,
            severity: "error",
            code: "M1001",
            rule: "parse-error",
            message: "Syntax error.",
          },
        ],
      },
    ]);
    assert.strictEqual(lintFailExit, 1);

    const safetyFailExit = evaluateCiGateExitCode(
      [
        {
          file: "unsafe.mo",
          language: "modelica",
          sha256: "000",
          bytes: 5,
          status: "fail",
          durationMs: 1,
          diagnostics: [
            {
              file: "unsafe.mo",
              language: "modelica",
              line: 1,
              column: 1,
              severity: "error",
              code: "M7001",
              rule: "formal-proof-defect",
              message: "Safety invariant violated.",
            },
          ],
        },
      ],
      {},
    );
    assert.strictEqual(safetyFailExit, 2);

    const policyGateFail = evaluateCiGateExitCode([], {
      config: { safetyGate: { disallowEmptyWorkspace: true } },
    });
    assert.strictEqual(policyGateFail, 2);

    // Exit code 3 for missing input path
    process.exitCode = 0;
    try {
      await Ci.handler({
        _: ["ci", "gate"],
        $0: "msx",
        action: "gate",
        paths: [path.join(tempRoot, "does-not-exist")],
      });
      assert.strictEqual(process.exitCode, 3);
    } finally {
      process.exitCode = origExit;
    }
  });

  test("CI_DOMAIN_PRESETS and msx ci gate --preset power-grid embed preset metadata and standards", async () => {
    const presetIds: CiDomainPresetId[] = ["power-grid", "mbse", "pcb", "pipeline", "aerospace", "medical"];
    for (const id of presetIds) {
      assert.ok(CI_DOMAIN_PRESETS[id], `Expected preset ${id}`);
      assert.strictEqual(CI_DOMAIN_PRESETS[id].id, id);
      assert.ok(CI_DOMAIN_PRESETS[id].complianceStandards.length >= 2);
    }
    assert.deepStrictEqual(CI_DOMAIN_PRESETS["power-grid"].complianceStandards, [
      "NERC-MOD-032",
      "NERC-PRC-024",
      "IEEE-2800-2022",
      "FERC-CEII",
    ]);

    const merged = mergeCiPresetConfig(CI_DOMAIN_PRESETS["power-grid"], { strict: false });
    assert.strictEqual(merged?.strict, false);

    const gridDir = path.join(tempRoot, "ci-power-grid");
    fs.mkdirSync(gridDir, { recursive: true });
    fs.writeFileSync(
      path.join(gridDir, "Substation.raw"),
      [
        "0,   100.00, 33, 0, 1, 60.00",
        "TEST CASE",
        "LINE 3",
        "1,'BUS1',138.0,3,1,1,1,1.0,0.0",
        "2,'BUS2',138.0,1,1,1,1,1.0,0.0",
        "0 / END OF BUS DATA, BEGIN LOAD DATA",
        "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
        "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
        "1,'1 ',50.0,0.0,25.0,-25.0,1.0,0,100.0,0.0,1.0,0.0,0.0,1.0,1,100.0,100.0,0.0,1,1.0",
        "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
        "1,2,'1 ',0.01,0.1,0.0,150.0,150.0,150.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0",
        "1,2,'2 ',0.01,0.1,0.0,150.0,150.0,150.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0",
        "0 / END OF BRANCH DATA",
        "Q",
      ].join("\n") + "\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(gridDir, "Feeder.dss"),
      "New Circuit.Feeder1 basekv=12.47 pu=1.0 phases=3 bus1=SourceBus\n",
      "utf-8",
    );

    const dossierOut = path.join(tempRoot, "reports", "power-grid.dossier.json");
    const origExit = process.exitCode;
    process.exitCode = 0;

    try {
      await Ci.handler({
        _: ["ci", "gate"],
        $0: "msx",
        action: "gate",
        paths: [gridDir],
        preset: "power-grid",
        dossier: dossierOut,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
    } finally {
      process.exitCode = origExit;
    }

    const dossier = JSON.parse(fs.readFileSync(dossierOut, "utf-8")) as ReturnType<typeof buildCiDossier>;
    assert.strictEqual(dossier.status, "pass");
    assert.strictEqual(dossier.summary.fileCount, 2);
    assert.deepStrictEqual(dossier.preset, {
      id: "power-grid",
      name: CI_DOMAIN_PRESETS["power-grid"].name,
      complianceStandards: ["NERC-MOD-032", "NERC-PRC-024", "IEEE-2800-2022", "FERC-CEII"],
    });

    // Exit code 3 for invalid preset
    process.exitCode = 0;
    try {
      await Ci.handler({
        _: ["ci", "gate"],
        $0: "msx",
        action: "gate",
        paths: [gridDir],
        preset: "nonexistent-preset",
      });
      assert.strictEqual(process.exitCode, 3);
    } finally {
      process.exitCode = origExit;
    }
  });

  test("msx ci airgap-bundle --preset stdlib-core discovers stdlib/PDK assets and errors cleanly when absent", async () => {
    const mockRepo = path.join(tempRoot, "mock-stdlib-repo");
    fs.mkdirSync(path.join(mockRepo, "packages", "pdk", "assets"), { recursive: true });
    fs.mkdirSync(path.join(mockRepo, "languages", "sysml2", "stdlib"), { recursive: true });
    fs.mkdirSync(path.join(mockRepo, "languages", "modelica", "testsuite"), { recursive: true });

    const pdkContent = "SKY130_ASSET_DATA";
    const sysmlContent = "standard library package SysML {}";
    const moContent = "package Predefined end Predefined;";
    fs.writeFileSync(path.join(mockRepo, "packages", "pdk", "assets", "sky130.mspdk"), pdkContent, "utf-8");
    fs.writeFileSync(path.join(mockRepo, "languages", "sysml2", "stdlib", "SysML.sysml"), sysmlContent, "utf-8");
    fs.writeFileSync(path.join(mockRepo, "languages", "modelica", "__predefined__.mo"), moContent, "utf-8");
    // Ensure excluded test directories are not swept into the core airgap bundle
    fs.writeFileSync(
      path.join(mockRepo, "languages", "modelica", "testsuite", "SkipMe.mo"),
      "model SkipMe end SkipMe;",
    );

    const bundleOut = path.join(tempRoot, "stdlib-bundle-out");
    const manifest = createStdlibCoreAirgapBundle(bundleOut, { rootDir: mockRepo });
    assert.strictEqual(manifest.preset, "stdlib-core");
    assert.strictEqual(manifest.fileCount, 3);
    assert.deepStrictEqual(
      manifest.files.map((f) => f.path),
      [
        "languages/modelica/__predefined__.mo",
        "languages/sysml2/stdlib/SysML.sysml",
        "packages/pdk/assets/sky130.mspdk",
      ],
    );
    for (const entry of manifest.files) {
      const copied = fs.readFileSync(path.join(bundleOut, entry.path));
      assert.strictEqual(sha256(copied), entry.sha256);
    }

    const emptyRoot = path.join(tempRoot, "empty-stdlib-root");
    fs.mkdirSync(emptyRoot, { recursive: true });
    assert.throws(
      () => createStdlibCoreAirgapBundle(path.join(tempRoot, "unused-out"), { rootDir: emptyRoot }),
      /No stdlib-core asset directories found/,
    );

    // Test CLI handler with chdir into mockRepo
    const origCwd = process.cwd();
    const origExit = process.exitCode;
    const cliOut = path.join(tempRoot, "stdlib-cli-out");
    process.chdir(mockRepo);
    process.exitCode = 0;
    try {
      await Ci.handler({
        _: ["ci", "airgap-bundle"],
        $0: "msx",
        action: "airgap-bundle",
        preset: "stdlib-core",
        out: cliOut,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
      assert.ok(fs.existsSync(path.join(cliOut, "bundle-manifest.json")));
    } finally {
      process.chdir(origCwd);
      process.exitCode = origExit;
    }
  });

  test("createCompressedWorkspaceBundle computes deterministic SHA-256 + gzip round-trip and supports local report-html & 404 fallback", async () => {
    const wsDir = path.join(tempRoot, "polyglot-ws");
    const bundle1 = createCompressedWorkspaceBundle([wsDir]);
    const bundle2 = createCompressedWorkspaceBundle([wsDir]);

    assert.strictEqual(bundle1.bundleHash, bundle2.bundleHash);
    assert.match(bundle1.bundleHash, /^[0-9a-f]{64}$/);
    assert.strictEqual(bundle1.fileCount, 4);
    assert.ok(bundle1.compressedBytes > 0);
    assert.ok(bundle1.uncompressedBytes > 0);

    const decompressed = JSON.parse(gunzipSync(bundle1.gzipBuffer).toString("utf-8")) as {
      files: Array<{ path: string; content: string }>;
    };
    assert.deepStrictEqual(decompressed.files, bundle1.files);

    // Verify exact hash agreement with WorkspaceBundleStore formula
    const hasher = createHash("sha256");
    for (const f of bundle1.files) {
      hasher.update(f.path, "utf-8");
      hasher.update("\0", "utf-8");
      hasher.update(String(Buffer.byteLength(f.content, "utf-8")), "utf-8");
      hasher.update("\0", "utf-8");
      hasher.update(f.content, "utf-8");
      hasher.update("\0", "utf-8");
    }
    assert.strictEqual(bundle1.bundleHash, hasher.digest("hex"));

    // Local --report-html test
    const localOut = path.join(tempRoot, "sweep-html-local");
    const localReportHtml = path.join(tempRoot, "reports", "local-sweep.html");
    const origExit = process.exitCode;
    process.exitCode = 0;
    try {
      await Sweep.handler({
        _: ["sweep", "run"],
        $0: "msx",
        action: "run",
        paths: [wsDir],
        template: "psse-n1",
        samples: 4,
        shardSize: 2,
        target: "local",
        out: localOut,
        reportHtml: localReportHtml,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
    } finally {
      process.exitCode = origExit;
    }
    assert.ok(fs.existsSync(localReportHtml));
    const htmlContent = fs.readFileSync(localReportHtml, "utf-8");
    assert.ok(htmlContent.includes("<!DOCTYPE html>"));
    assert.ok(htmlContent.includes("psse-n1"));
    assert.ok(htmlContent.includes("plant.mo"));

    // 404 fallback test for submitPolyglotSweepRemote
    let fallbackPayload: Record<string, unknown> = {};
    const fallbackServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/api/v1/cae/sweeps/bundles") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }
        if (req.url === "/api/v1/cae/sweeps/polyglot") {
          fallbackPayload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sweepId: "sweep-fallback-1", status: "queued" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => fallbackServer.listen(0, "127.0.0.1", resolve));
    const fallbackAddr = fallbackServer.address() as { port: number };
    try {
      const result = await submitPolyglotSweepRemote({
        apiUrl: `http://127.0.0.1:${fallbackAddr.port}`,
        target: "appliance",
        token: "test-token",
        bundle: bundle1,
        payload: { templateId: "ssp-cosim-uq", samples: 4 },
      });
      assert.strictEqual(result["sweepId"], "sweep-fallback-1");
      assert.strictEqual(fallbackPayload["workspaceBundleHash"], bundle1.bundleHash);
      assert.deepStrictEqual(fallbackPayload["files"], bundle1.files);
    } finally {
      fallbackServer.close();
    }
  });

  test("msx sweep estimate --template psse-n1 --samples 10000 --json and estimateSweepLocal compute matching estimates", async () => {
    const localEstimate = estimateSweepLocal({
      templateId: "psse-n1",
      sampleCount: 10_000,
    });

    assert.strictEqual(localEstimate.templateId, "psse-n1");
    assert.strictEqual(localEstimate.totalSamples, 10_000);
    assert.strictEqual(localEstimate.shardSize, 250);
    assert.strictEqual(localEstimate.totalShards, 40);
    assert.strictEqual(localEstimate.profileId, "high-memory");
    assert.ok(Number.isFinite(localEstimate.estimatedSpeedupFactor) && localEstimate.estimatedSpeedupFactor > 1);
    assert.ok(Number.isFinite(localEstimate.estimatedCredits) && localEstimate.estimatedCredits > 0);
    assert.ok(Number.isFinite(localEstimate.estimatedWallClockSeconds) && localEstimate.estimatedWallClockSeconds > 0);
    assert.match(localEstimate.arrayDirective, /^#SBATCH --array=0-39%\d+$/);

    const customEstimate = estimateSweepLocal({
      templateId: "grid-n1-contingency",
      sampleCount: 10_000,
      shardSize: 500,
      maxParallel: 10,
      profile: "standard",
    });
    assert.strictEqual(customEstimate.templateId, "psse-n1");
    assert.strictEqual(customEstimate.totalShards, 20);
    assert.strictEqual(customEstimate.arrayDirective, "#SBATCH --array=0-19%10");

    const logs: string[] = [];
    const orig = console.log;
    const origExit = process.exitCode;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    process.exitCode = 0;

    try {
      await Sweep.handler({
        _: ["sweep", "estimate"],
        $0: "msx",
        action: "estimate",
        template: "psse-n1",
        samples: 10_000,
        json: true,
      });
      assert.strictEqual(process.exitCode, 0);
    } finally {
      console.log = orig;
      process.exitCode = origExit;
    }

    const cliEstimate = JSON.parse(logs.join("\n")) as SweepCostEstimate;
    assert.deepStrictEqual(cliEstimate, localEstimate);

    // Also verify yargs CLI argument parsing for `msx sweep estimate --template psse-n1 --samples 10000 --json`
    const { default: yargs } = await import("yargs");
    const yargsLogs: string[] = [];
    console.log = (...args: unknown[]) => yargsLogs.push(args.map(String).join(" "));
    process.exitCode = 0;
    try {
      await yargs(["sweep", "estimate", "--template", "psse-n1", "--samples", "10000", "--json"])
        .command(Sweep)
        .exitProcess(false)
        .parseAsync();
      assert.strictEqual(process.exitCode, 0);
    } finally {
      console.log = orig;
      process.exitCode = origExit;
    }
    const yargsEstimate = JSON.parse(yargsLogs.join("\n")) as SweepCostEstimate;
    assert.deepStrictEqual(yargsEstimate, localEstimate);
  });

  test("msx ci verify-dossier validates CiDossier and CompiledRegulatoryDossier offline and rejects tampered dossiers", async () => {
    const verifyDir = path.join(tempRoot, "verify-dossier");
    fs.mkdirSync(verifyDir, { recursive: true });

    // 1. CiDossier verification (valid + tampered)
    const ciDossier = buildCiDossier([
      {
        file: "Plant.mo",
        language: "modelica",
        sha256: sha256("model Plant end Plant;"),
        bytes: 22,
        status: "pass",
        durationMs: 3.2,
        diagnostics: [],
      },
    ]);
    const ciDossierPath = path.join(verifyDir, "ci-valid.dossier.json");
    fs.writeFileSync(ciDossierPath, JSON.stringify(ciDossier, null, 2), "utf-8");

    const ciHtmlOut = path.join(verifyDir, "ci-dossier.html");
    const ciRes = await verifyDossierFile(ciDossierPath, { printHtml: ciHtmlOut });
    assert.strictEqual(ciRes.kind, "ci-dossier");
    assert.strictEqual(ciRes.valid, true);
    assert.strictEqual(ciRes.exitCode, 0);
    assert.strictEqual(ciRes.digestValid, true);
    assert.ok(fs.existsSync(ciHtmlOut));

    // Tamper CiDossier results
    const tamperedCiDossier = {
      ...ciDossier,
      results: ciDossier.results.map((r) => ({ ...r, status: "fail" as const })),
    };
    const tamperedCiPath = path.join(verifyDir, "ci-tampered.dossier.json");
    fs.writeFileSync(tamperedCiPath, JSON.stringify(tamperedCiDossier, null, 2), "utf-8");
    const tamperedCiRes = await verifyDossierFile(tamperedCiPath);
    assert.strictEqual(tamperedCiRes.valid, false);
    assert.strictEqual(tamperedCiRes.exitCode, 2);

    // 2. CompiledRegulatoryDossier verification with Ed25519 keypair + --print-html via yargs CLI
    const eeMod = await loadCliEnterpriseModule();
    if (eeMod?.buildRegulatoryDossier) {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
      const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
      const pubPemPath = path.join(verifyDir, "attestation.pub.pem");
      fs.writeFileSync(pubPemPath, pubPem, "utf-8");

      const regDossier = eeMod.buildRegulatoryDossier(
        {
          organizationName: "Grid Utility West",
          plantName: "SUBSTATION_ALPHA",
          overallStatus: "COMPLIANT",
          findings: [
            {
              standard: "MOD-025-2",
              element: "Gen1",
              rule: "active-power-limit",
              severity: "pass",
              description: "Verified nominal output.",
            },
          ],
          simulationArtifactHashes: {
            "Substation.raw": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          },
          isCeiiRestricted: true,
        },
        privPem,
      ) as Record<string, unknown>;

      const regPath = path.join(verifyDir, "reg-valid.dossier.json");
      fs.writeFileSync(regPath, JSON.stringify(regDossier, null, 2), "utf-8");
      const regHtmlOut = path.join(verifyDir, "reg-printable.html");

      const { default: yargs } = await import("yargs");
      const orig = console.log;
      const origExit = process.exitCode;
      const logs: string[] = [];
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      process.exitCode = 0;

      try {
        await yargs(["ci", "verify-dossier", regPath, "--public-key", pubPemPath, "--print-html", regHtmlOut, "--json"])
          .command(Ci)
          .exitProcess(false)
          .parseAsync();
        assert.strictEqual(process.exitCode, 0);
      } finally {
        console.log = orig;
        process.exitCode = origExit;
      }

      const cliOut = JSON.parse(logs.join("\n")) as {
        kind: string;
        valid: boolean;
        digestValid: boolean;
        signatureValid: boolean;
        exitCode: number;
      };
      assert.strictEqual(cliOut.kind, "regulatory-dossier");
      assert.strictEqual(cliOut.valid, true);
      assert.strictEqual(cliOut.digestValid, true);
      assert.strictEqual(cliOut.signatureValid, true);
      assert.strictEqual(cliOut.exitCode, 0);
      assert.ok(fs.existsSync(regHtmlOut));
      const regHtml = fs.readFileSync(regHtmlOut, "utf-8");
      assert.ok(regHtml.includes("@media print"));
      assert.ok(!/https?:\/\//i.test(regHtml));

      // Tampered regulatory dossier exits 2
      const tamperedRegPath = path.join(verifyDir, "reg-tampered.dossier.json");
      fs.writeFileSync(
        tamperedRegPath,
        JSON.stringify({ ...regDossier, manifestDigestSha256: "f".repeat(64) }, null, 2),
        "utf-8",
      );
      const tamperedRegRes = await verifyDossierFile(tamperedRegPath, { publicKey: pubPemPath });
      assert.strictEqual(tamperedRegRes.valid, false);
      assert.strictEqual(tamperedRegRes.exitCode, 2);
    }
  });

  test("verifyWorkspaceLockfile validates modelscript.lock and flags missing packages under --frozen", () => {
    const ws = path.join(tempRoot, "lock-ws");
    fs.mkdirSync(path.join(ws, "requirements", "doors"), { recursive: true });
    fs.writeFileSync(path.join(ws, "requirements", "doors", "reqs.sysml"), "package Reqs {}\n", "utf-8");

    // Missing lockfile under --frozen
    const missingStatus = verifyWorkspaceLockfile(ws, { frozen: true });
    assert.strictEqual(missingStatus.lockfilePresent, false);
    assert.strictEqual(missingStatus.frozen, true);

    writeLockfile(ws, {
      lockfileVersion: 2,
      packages: {
        "@reqs/doors": {
          version: "1.0.0",
          resolved: "oslc+https://elm.corp.com/rm/MOD-1",
          integrity: "sha256:remote",
          remote: {
            connector: "oslc",
            materializePath: "requirements/doors",
            syncedAt: "2026-12-12T00:00:00.000Z",
            itemRevisions: {},
          },
        },
        "@ms/uninstalled": {
          version: "2.0.0",
          resolved: "https://registry.modelscript.net/@ms/uninstalled-2.0.0.tgz",
          integrity: "sha256:abc",
        },
      },
    });

    const frozenStatus = verifyWorkspaceLockfile(ws, { frozen: true });
    assert.strictEqual(frozenStatus.lockfilePresent, true);
    assert.strictEqual(frozenStatus.packageCount, 2);
    assert.strictEqual(frozenStatus.verifiedCount, 1);
    assert.strictEqual(frozenStatus.missingCount, 1);
    assert.strictEqual(frozenStatus.packages.find((p) => p.name === "@reqs/doors")?.status, "verified");
    assert.strictEqual(frozenStatus.packages.find((p) => p.name === "@ms/uninstalled")?.status, "missing");
  });

  test("runCrossFileChecks detects PSS/E .dyr bus mismatches and SysML v2/Modelica @satisfies drift", async () => {
    const xfDir = path.join(tempRoot, "cross-file");
    fs.mkdirSync(xfDir, { recursive: true });

    const rawPath = path.join(xfDir, "grid.raw");
    const dyrPath = path.join(xfDir, "grid.dyr");
    fs.writeFileSync(
      rawPath,
      [
        "0,   100.00, 33, 0, 1, 60.00",
        "TEST CASE",
        "LINE 3",
        "1,'BUS1',138.0,3,1,1,1,1.0,0.0",
        "0 / END OF BUS DATA, BEGIN LOAD DATA",
        "0 / END OF LOAD DATA",
        "Q",
      ].join("\n"),
      "utf-8",
    );
    fs.writeFileSync(dyrPath, "99 'GENROU' 1 6.0 0.03 /\n", "utf-8");

    const sysmlPath = path.join(xfDir, "reqs.sysml");
    const moPath = path.join(xfDir, "plant.mo");
    fs.writeFileSync(sysmlPath, "package Reqs { requirement def VoltageReq; }\n", "utf-8");
    fs.writeFileSync(
      moPath,
      [
        "// @satisfies(VoltageReq)",
        "// @satisfies(NonExistentReq)",
        "model Plant",
        "  Real v = 1.0;",
        "end Plant;",
      ].join("\n"),
      "utf-8",
    );

    const results = [
      await checkPolyglotFile(rawPath),
      await checkPolyglotFile(dyrPath),
      await checkPolyglotFile(sysmlPath),
      await checkPolyglotFile(moPath),
    ];

    const added = await runCrossFileChecks(results);
    assert.strictEqual(added, 2);

    const dyrRes = results.find((r) => r.file === path.resolve(dyrPath))!;
    assert.ok(dyrRes.diagnostics.some((d) => d.code === "PSSE-DYR-BUS"));

    const moRes = results.find((r) => r.file === path.resolve(moPath))!;
    assert.ok(moRes.diagnostics.some((d) => d.code === "MBSE-LINK-001" && d.message.includes("NonExistentReq")));
    assert.ok(!moRes.diagnostics.some((d) => d.message.includes("'VoltageReq'")));
  });

  test("runPresetExecutionStages runs simulate stage on .raw and experimental preset gate blocks medical without flag", async () => {
    const stageDir = path.join(tempRoot, "stage-grid");
    fs.mkdirSync(stageDir, { recursive: true });
    const rawPath = path.join(stageDir, "case.raw");
    fs.writeFileSync(
      rawPath,
      [
        "0,   100.00, 33, 0, 1, 60.00",
        "TEST CASE",
        "LINE 3",
        "1,'BUS1',138.0,3,1,1,1,1.0,0.0",
        "2,'BUS2',138.0,1,1,1,1,1.0,0.0",
        "0 / END OF BUS DATA, BEGIN LOAD DATA",
        "2,'1 ',1,1,1,10.0,2.0,0.0,0.0,0.0,0.0,1",
        "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
        "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
        "1,'1 ',50.0,0.0,25.0,-25.0,1.0,0,100.0,0.0,1.0,0.0,0.0,1.0,1,100.0,100.0,0.0,1,1.0",
        "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
        "1,2,'1 ',0.01,0.1,0.0,150.0,150.0,150.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0",
        "0 / END OF BRANCH DATA",
        "Q",
      ].join("\n"),
      "utf-8",
    );

    const results = [await checkPolyglotFile(rawPath)];
    const stageResults = await runPresetExecutionStages(results, ["lint", "simulate"]);
    assert.strictEqual(stageResults.length, 1);
    assert.strictEqual(stageResults[0]!.stage, "simulate");
    assert.strictEqual(stageResults[0]!.status, "pass");

    // Experimental preset gate
    const origExit = process.exitCode;
    process.exitCode = 0;
    try {
      await Ci.handler({
        _: ["ci", "gate"],
        $0: "msx",
        action: "gate",
        paths: [stageDir],
        preset: "medical",
      });
      assert.strictEqual(process.exitCode, 3);
    } finally {
      process.exitCode = origExit;
    }
  });

  test("checkPolyglotFile lints verilog/ifc/step and runPresetExecutionStages executes sysml2 verify + spice simulate", async () => {
    const alphaDir = path.join(tempRoot, "alpha-linters");
    fs.mkdirSync(alphaDir, { recursive: true });

    const vPath = path.join(alphaDir, "adder.v");
    const ifcPath = path.join(alphaDir, "wall.ifc");
    const stepPath = path.join(alphaDir, "part.step");
    const sysmlPath = path.join(alphaDir, "arch.sysml");
    const cirPath = path.join(alphaDir, "divider.cir");

    fs.writeFileSync(
      vPath,
      "module adder(input wire a, input wire b, output wire y); assign y = a & b; endmodule\n",
      "utf-8",
    );
    fs.writeFileSync(
      ifcPath,
      "ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n",
      "utf-8",
    );
    fs.writeFileSync(
      stepPath,
      "ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('AP214'));\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n",
      "utf-8",
    );
    fs.writeFileSync(sysmlPath, "package Arch { part def Sensor { attribute mass : Real; } }\n", "utf-8");
    fs.writeFileSync(cirPath, "* Voltage Divider\nV1 in 0 DC 5\nR1 in out 1k\nR2 out 0 1k\n.end\n", "utf-8");

    const results = [
      await checkPolyglotFile(vPath),
      await checkPolyglotFile(ifcPath),
      await checkPolyglotFile(stepPath),
      await checkPolyglotFile(sysmlPath),
      await checkPolyglotFile(cirPath),
    ];

    assert.strictEqual(results[0]!.language, "verilog");
    assert.strictEqual(results[1]!.language, "ifc");
    assert.strictEqual(results[2]!.language, "step");

    const stages = await runPresetExecutionStages(results, ["verify", "simulate"]);
    const verifyStage = stages.find((s) => s.stage === "verify");
    const simStage = stages.find((s) => s.stage === "simulate");
    assert.ok(verifyStage && verifyStage.status !== "skipped");
    assert.ok(simStage && simStage.status === "pass");
  });

  test("msx ci gate --publish-index posts lockfile payload with bearer token", async () => {
    const pubDir = path.join(tempRoot, "publish-index-ws");
    fs.mkdirSync(pubDir, { recursive: true });
    fs.writeFileSync(
      path.join(pubDir, "Plant.mo"),
      "model Plant\n  Real x;\nequation\n  der(x) = -x;\nend Plant;\n",
      "utf-8",
    );
    writeLockfile(pubDir, {
      lockfileVersion: 2,
      packages: {
        "@ms/modelica-stdlib": {
          version: "4.0.0",
          resolved: "https://registry.modelscript.net/@ms/modelica-stdlib-4.0.0.tgz",
          integrity: "sha256:deadbeef",
        },
      },
    });

    let capturedAuth: string | undefined;
    let capturedBody: Record<string, unknown> = {};
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/api/v1/alm/deps-index" && req.method === "POST") {
          capturedAuth = req.headers["authorization"];
          capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };
    const origCwd = process.cwd();
    const origTok = process.env["MODELSCRIPT_TOKEN"];
    const origExit = process.exitCode;
    process.chdir(pubDir);
    process.env["MODELSCRIPT_TOKEN"] = "tok-test-123";
    process.exitCode = 0;

    try {
      await Ci.handler({
        _: ["ci", "gate"],
        $0: "msx",
        action: "gate",
        paths: ["."],
        publishIndex: `http://127.0.0.1:${addr.port}`,
        json: true,
      });
      assert.strictEqual(capturedAuth, "Bearer tok-test-123");
      assert.strictEqual(capturedBody["repo"], "publish-index-ws");
      assert.ok(typeof capturedBody["dossierSha256"] === "string");
    } finally {
      process.chdir(origCwd);
      if (origTok === undefined) delete process.env["MODELSCRIPT_TOKEN"];
      else process.env["MODELSCRIPT_TOKEN"] = origTok;
      process.exitCode = origExit;
      srv.close();
    }
  });

  test("runCrossFileChecks resolves .reqif IDs and detects SysML v2/Modelica parameter drift via PolyglotDriftChecker", async () => {
    const driftDir = path.join(tempRoot, "mbse-drift");
    fs.mkdirSync(driftDir, { recursive: true });

    const reqifPath = path.join(driftDir, "reqs.reqif");
    const sysmlPath = path.join(driftDir, "System.sysml");
    const moPath = path.join(driftDir, "System.mo");

    fs.writeFileSync(
      reqifPath,
      `<?xml version="1.0" encoding="UTF-8"?>\n<REQ-IF><CORE-CONTENT><REQ-IF-CONTENT><SPEC-OBJECTS><SPEC-OBJECT IDENTIFIER="REQ-THERMAL-1" LONG-NAME="MaxTemp"/></SPEC-OBJECTS></REQ-IF-CONTENT></CORE-CONTENT></REQ-IF>\n`,
      "utf-8",
    );
    fs.writeFileSync(
      sysmlPath,
      "package Sys {\n  // @satisfies(REQ-THERMAL-1)\n  part def Thermal { attribute maxTemp : Real = 100.0; }\n}\n",
      "utf-8",
    );
    fs.writeFileSync(
      moPath,
      "// @satisfies(MaxTemp)\nmodel System\n  parameter Real maxTemp = 150.0;\nequation\nend System;\n",
      "utf-8",
    );

    const results = [
      await checkPolyglotFile(reqifPath),
      await checkPolyglotFile(sysmlPath),
      await checkPolyglotFile(moPath),
    ];

    const added = await runCrossFileChecks(results);
    assert.ok(added >= 1);

    const moRes = results.find((r) => r.file === path.resolve(moPath))!;
    assert.ok(!moRes.diagnostics.some((d) => d.code === "MBSE-LINK-001"));
    assert.ok(moRes.diagnostics.some((d) => d.code === "M5104" && d.message.includes("maxTemp")));
  });
});
