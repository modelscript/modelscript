// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerSimulationEndpoints } from "../src/handlers/simulationEndpoints.js";
import { DocumentManager } from "../src/services/document-manager.js";
import { ParserService } from "../src/services/parser-service.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";
import type { ShardResult } from "./helpers/fault-shard-worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const LANGUAGES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/languages.generated.json");
const EXAMPLES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");

interface CompanionFileEntry {
  filename: string;
  langSlug: string;
  code: string;
}

interface GeneratedExample {
  slug: string;
  name: string;
  ext: string;
  filename: string;
  title: string;
  description: string;
  code: string;
  svgDark: string;
  svgLight: string;
  companionFiles?: CompanionFileEntry[];
}

interface GeneratedLang {
  slug: string;
  name: string;
  ext: string;
}

function assertValidRenderedSvg(svg: string, label: string): void {
  assert.ok(typeof svg === "string" && svg.trim().length > 0, `${label}: SVG must be non-empty`);
  assert.match(svg, /<svg\b[\s\S]*<\/svg>\s*$/i, `${label}: must be a complete <svg>...</svg> element`);
  assert.doesNotMatch(
    svg,
    /\b(?:x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|width|height|d|points)="[^"]*(?:NaN|undefined)[^"]*"/i,
    `${label}: SVG must not contain NaN or undefined coordinates`,
  );
  assert.match(
    svg,
    /<(?:path|rect|circle|ellipse|line|polyline|polygon|text)\b/i,
    `${label}: SVG must contain at least one rendered primitive`,
  );
}

function getAvailableRamGiB(): number {
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
    if (match) {
      return Number(match[1]) / (1024 * 1024);
    }
  } catch {
    // Non-Linux fallback below
  }
  return os.freemem() / (1024 * 1024 * 1024);
}

function computeSafeWorkerCount(): { workers: number; cpus: number; availGiB: number } {
  const cpus = os.cpus().length;
  const availGiB = getAvailableRamGiB();
  // Reserve 3 GiB system headroom; budget ~2.5 GiB per Node/WASM worker (2048 MB V8 heap + WASM linear memory).
  const usableGiB = Math.max(0, availGiB - 3);
  const byRam = Math.max(1, Math.floor(usableGiB / 2.5));
  const byCpu = Math.max(1, Math.min(cpus - 1, 4));
  return { workers: Math.max(1, Math.min(byRam, byCpu)), cpus, availGiB };
}

function runShardWorker(shardIdx: number, shardCount: number): Promise<ShardResult> {
  const workerPath = path.join(__dirname, "helpers/fault-shard-worker.ts");
  const lspPkgDir = path.resolve(__dirname, "..");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=2048", "--import", "tsx", workerPath, String(shardIdx), String(shardCount)],
      { cwd: lspPkgDir, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const marker = "__SHARD_RESULT__";
      const idx = stdout.lastIndexOf(marker);
      if (code !== 0 || idx === -1) {
        reject(new Error(`Shard ${shardIdx}/${shardCount} failed (exit=${code}): ${stderr || stdout}`));
        return;
      }
      const line = stdout
        .slice(idx + marker.length)
        .trim()
        .split("\n")[0]!;
      resolve(JSON.parse(line) as ShardResult);
    });
  });
}

/** Core flagship languages that must always validate cleanly with 0 error diagnostics. */
const STRICT_CLEAN_SLUGS = new Set<string>([
  "modelica",
  "sysml2",
  "pscad",
  "psse",
  "spice",
  "urdf",
  "step",
  "qif",
  "scad",
  "can-dbc",
  "reqif",
  "ssp",
  "owl2",
  "sparql",
  "cellml",
  "sbml",
  "opendss",
]);

/** Flagship/core languages where EVERY catalog fault must trigger >= 1 diagnostic. */
const STRICT_FAULT_SLUGS = new Set<string>([...STRICT_CLEAN_SLUGS, "asam-osi"]);

/**
 * Clean example files whose parser/validator reports errors (must remain empty).
 */
const KNOWN_CLEAN_ERROR_FILES = new Set<string>([]);

/**
 * Pre-existing faults that currently produce 0 diagnostics in standalone
 * `validateTextDocument` runs. Ratcheted strictly so regressions fail CI immediately.
 */
const KNOWN_ZERO_DIAG_FAULTS = new Set<string>([
  // E-graph/Pantelides formal-verification fault already covered by fault-span-regression.test.ts (`verifyAll`)
  "modelica:overconstrained-dae",
  "gerber:negative-aperture-dim",
  "atopile:duplicate-instance",
  "atopile:assert-constraint-violation",
  "kicad:duplicate-refdes",
  "kicad:missing-footprint",
  "kicad:unresolved-lib-symbol",
  "sbol:dangling-instance-of",
  // Pre-alpha E/E & harness indexing-only languages (no LSP lints registered yet)
  "a2l:missing-ecu-address",
  "a2l:undefined-compu-method",
  "a2l:inverted-phys-limits",
  "kbl:dangling-cavity-ref",
  "kbl:negative-wire-length",
  "kbl:unclosed-kbl-tag",
  "lin-ldf:invalid-baudrate",
  "lin-ldf:undefined-slave-node",
  "lin-ldf:ldf-syntax-error",
  "vec:dangling-vec-ref",
  "vec:negative-cross-section",
  "vec:unclosed-vec-tag",
  "wireviz:unknown-connector-ref",
  "wireviz:negative-gauge",
  "wireviz:wireviz-yaml-syntax",
]);

function createLightweightSimHarness() {
  const handlers = new Map<string, (...args: any[]) => Promise<any> | any>();
  const docMap = new Map<string, TextDocument>();
  const connection = {
    onRequest: (method: string, fn: (...args: any[]) => Promise<any> | any) => handlers.set(method, fn),
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: () => {},
    console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as any;
  const documents = {
    get: (uri: string) => docMap.get(uri),
    all: () => Array.from(docMap.values()),
    keys: () => Array.from(docMap.keys()),
  } as any;

  let parserService!: ParserService;
  const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
  const workspaceManager = new WorkspaceManager(documentManager);
  parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  parserService.disableRemoteLookups = true;

  registerSimulationEndpoints({
    connection,
    documents,
    documentManager,
    workspaceManager,
    parserService,
    validationService: {
      flushValidation: async () => {},
      validateTextDocument: async () => {},
    },
    state: { activeValidationPromises: new Map() },
  } as any);

  return { docMap, handlers };
}

describe("All Landing Page & Docs Examples E2E (Parse, Lint, SVG Render, Simulate, Fault Verification)", () => {
  const allLanguages = JSON.parse(fs.readFileSync(LANGUAGES_JSON, "utf8")) as GeneratedLang[];
  const allExamples = JSON.parse(fs.readFileSync(EXAMPLES_JSON, "utf8")) as GeneratedExample[];

  let shardResults: ShardResult[] = [];
  let shardsPromise: Promise<ShardResult[]> | null = null;

  function ensureShardsRun(): Promise<ShardResult[]> {
    if (!shardsPromise) {
      const { workers, cpus, availGiB } = computeSafeWorkerCount();
      // Keep per-shard WASM parser heap well under 2 GiB while avoiding a trailing partial wave when workers >= 3.
      const shardCount = workers >= 3 ? workers : 4;
      console.log(
        `[landing-examples-e2e] Hardware budget: cpus=${cpus}, availMem=${availGiB.toFixed(1)}GiB -> running ${shardCount} shards with concurrency ${workers}`,
      );
      shardsPromise = (async () => {
        const results: ShardResult[] = new Array(shardCount);
        let nextShard = 0;
        await Promise.all(
          Array.from({ length: Math.min(workers, shardCount) }, async () => {
            while (true) {
              const idx = nextShard++;
              if (idx >= shardCount) break;
              results[idx] = await runShardWorker(idx, shardCount);
            }
          }),
        );
        shardResults = results;
        return results;
      })();
    }
    return shardsPromise;
  }

  before(async () => {
    await ensureShardsRun();
  });

  it("1. renders valid dark/light SVGs without NaN geometry across all 173 examples and includes expected companion bundles", () => {
    assert.equal(allExamples.length, allLanguages.length);
    for (const ex of allExamples) {
      assert.ok(ex.code.trim().length > 0, `${ex.slug}: code must be non-empty`);
      assertValidRenderedSvg(ex.svgDark, `${ex.slug}:svgDark`);
      assertValidRenderedSvg(ex.svgLight, `${ex.slug}:svgLight`);
      if (ex.companionFiles) {
        for (const cf of ex.companionFiles) {
          assert.ok(cf.filename.trim().length > 0, `${ex.slug}: companion filename empty`);
          assert.ok(cf.langSlug.trim().length > 0, `${ex.slug}: companion langSlug empty`);
          assert.ok(cf.code.trim().length > 0, `${ex.slug}: companion ${cf.filename} code empty`);
        }
      }
    }

    const requiredCompanions = [
      "SyriaGrid400kV.dyr",
      "SyriaReconstructionStudy.sysml",
      "palmyra_gfm_vsg.f90",
      "SyriaPalmyraPlant.mo",
      "PalmyraFaultRecord.cff",
      "ReconstructionReport.md",
    ];
    const pscadEx = allExamples.find((e) => e.slug === "pscad");
    assert.ok(pscadEx, "Missing pscad example");
    const pscadCompanions = (pscadEx.companionFiles ?? []).map((c) => c.filename);
    for (const reqFile of ["SyriaGrid400kV.raw", ...requiredCompanions]) {
      assert.ok(
        pscadCompanions.includes(reqFile),
        `PSCAD example must bundle companion file '${reqFile}' (found: ${pscadCompanions.join(", ")})`,
      );
    }

    const psseEx = allExamples.find((e) => e.slug === "psse");
    assert.ok(psseEx, "Missing psse example");
    const psseCompanions = (psseEx.companionFiles ?? []).map((c) => c.filename);
    for (const reqFile of ["SyriaBadiaSolarIbr.pscx", ...requiredCompanions]) {
      assert.ok(
        psseCompanions.includes(reqFile),
        `PSSE example must bundle companion file '${reqFile}' (found: ${psseCompanions.join(", ")})`,
      );
    }
  });

  it("2. parses and validates all clean examples and non-markdown companion files without error diagnostics", () => {
    const failures = shardResults.flatMap((s) => s.cleanFailures);
    const unexpectedFailures = failures.filter((f) => !KNOWN_CLEAN_ERROR_FILES.has(`${f.slug}/${f.filename}`));
    for (const f of failures) {
      assert.ok(
        !STRICT_CLEAN_SLUGS.has(f.slug),
        `Strict flagship language ${f.slug}/${f.filename} failed clean validation: ${f.errors.join("; ")}`,
      );
    }
    assert.equal(
      unexpectedFailures.length,
      0,
      `Unexpected clean validation failures (${unexpectedFailures.length}):\n${unexpectedFailures.map((f) => `${f.slug}/${f.filename}: ${f.errors.join("; ")}`).join("\n")}`,
    );
  });

  it("3. fault injection mutates each example and produces valid diagnostics and expected lints across all languages", () => {
    const totalFaults = shardResults.reduce((acc, s) => acc + s.totalFaults, 0);
    const rangeErrors = shardResults.flatMap((s) => s.rangeErrors);
    const workerErrors = shardResults.flatMap((s) => s.errors);
    const zeroDiagFaults = shardResults.flatMap((s) => s.zeroDiagFaults);
    const codeMismatches = shardResults.flatMap((s) => s.codeMismatches);

    console.log(
      `[landing-examples-e2e] Total faults evaluated=${totalFaults}, rangeErrors=${rangeErrors.length}, errors=${workerErrors.length}, zeroDiag=${zeroDiagFaults.length}, codeMismatch=${codeMismatches.length}`,
    );

    assert.deepEqual(rangeErrors, [], `Invalid diagnostic ranges:\n${rangeErrors.join("\n")}`);
    assert.deepEqual(
      workerErrors,
      [],
      `Fault validation worker errors:\n${workerErrors.map((e) => `${e.slug}:${e.faultId}: ${e.error}`).join("\n")}`,
    );

    const strictZeroDiag = zeroDiagFaults.filter(
      (z) => STRICT_FAULT_SLUGS.has(z.slug) && !KNOWN_ZERO_DIAG_FAULTS.has(`${z.slug}:${z.faultId}`),
    );
    assert.equal(
      strictZeroDiag.length,
      0,
      `Flagship/core faults producing 0 diagnostics: ${strictZeroDiag.map((z) => `${z.slug}:${z.faultId}(${z.code ?? ""})`).join(", ")}`,
    );

    const unexpectedZeroDiag = zeroDiagFaults.filter((z) => !KNOWN_ZERO_DIAG_FAULTS.has(`${z.slug}:${z.faultId}`));
    assert.equal(
      unexpectedZeroDiag.length,
      0,
      `Unexpected faults producing 0 diagnostics (${unexpectedZeroDiag.length}/${totalFaults}): ${unexpectedZeroDiag.map((z) => `${z.slug}:${z.faultId}(${z.code ?? ""})`).join(", ")}`,
    );
  });

  it("4. simulates flagship power-system and multi-domain landing examples cleanly", async () => {
    const { docMap, handlers } = createLightweightSimHarness();
    const simHandler = handlers.get("modelscript/simulate");
    assert.ok(simHandler, "modelscript/simulate handler must be registered");

    const targets = ["pscad", "psse", "spice"];
    for (const slug of targets) {
      const ex = allExamples.find((e) => e.slug === slug);
      assert.ok(ex, `Missing example '${slug}'`);
      const uri = `file:///sandbox/${ex.filename}`;
      docMap.clear();
      docMap.set(uri, TextDocument.create(uri, slug, 1, ex.code));
      const res = await simHandler({ uri, startTime: 0, stopTime: 0.4, numIntervals: 200 });
      assert.equal(res?.error, undefined, `${slug} simulate returned error: ${res?.error}`);
      assert.ok(Array.isArray(res?.t) && res.t.length > 0, `${slug}: expected non-empty t array`);
      assert.ok(Array.isArray(res?.states) && res.states.length > 0, `${slug}: expected non-empty states array`);
      for (const st of res.states) {
        const vals = Array.isArray(st?.values) ? st.values : Array.isArray(st) ? st : [];
        for (const val of vals) {
          if (typeof val === "number") {
            assert.ok(Number.isFinite(val), `${slug}.${st?.name ?? "state"}: non-finite value ${val}`);
          }
        }
      }
    }

    // Strict Syria 50 Hz grid compliance & N-1 robustness verification
    const pscadEx = allExamples.find((e) => e.slug === "pscad")!;
    const { parsePscx, lintPscx, runEmtSimulationFromXmlAsync, evaluateHarmonicDistortion, verifyIeee2800Compliance } =
      await import("@modelscript/pscad");
    const pscadProj = parsePscx(pscadEx.code);
    assert.equal(lintPscx(pscadProj, { tier: "fast" }).length, 0, "SyriaBadiaSolarIbr.pscx must pass fast lints");
    assert.equal(lintPscx(pscadProj, { tier: "full" }).length, 0, "SyriaBadiaSolarIbr.pscx must pass full lints");
    const { netlist, result: emtRes } = await runEmtSimulationFromXmlAsync(pscadEx.code, {
      timeStepSec: 40e-6,
      durationSec: 0.4,
    });
    const vPoi = emtRes.busVoltages.get("B_PALMYRA");
    assert.ok(vPoi && vPoi.length > 0, "Expected B_PALMYRA voltage trajectory");
    const brId = netlist.buses.get("B_PALMYRA")?.connectedBranchIds.find((id) => emtRes.branchCurrents.has(id));
    const iIbr = brId ? emtRes.branchCurrents.get(brId) : undefined;
    assert.ok(iIbr && iIbr.length > 0, "Expected B_PALMYRA branch current trajectory");
    const harm = evaluateHarmonicDistortion(emtRes.time, vPoi, 50);
    assert.ok(harm.thdPercent <= 1.5, `Expected IEEE 519 THD <= 1.5% at 400 kV, got ${harm.thdPercent.toFixed(2)}%`);
    const ieee2800 = verifyIeee2800Compliance(
      "SyriaBadiaSolarIbr",
      netlist,
      { time: emtRes.time, vPoi, iIbr },
      { faultStartSec: 0.12, faultDurationSec: 0.12, vPreFaultKv: 400, vFaultKv: 200 },
    );
    assert.equal(
      ieee2800.overallStatus,
      "PASS",
      `Expected IEEE 2800 PASS on SyriaBadiaSolarIbr.pscx:\n${ieee2800.summary}`,
    );

    const psseEx = allExamples.find((e) => e.slug === "psse")!;
    const { parseRaw, parseDyr, lintPsse, solvePowerFlow, analyzeN1Contingencies } = await import("@modelscript/psse");
    const rawCase = parseRaw(psseEx.code);
    const dyrText = psseEx.companionFiles?.find((c) => c.filename.endsWith(".dyr"))?.code ?? "";
    const psseLints = lintPsse(rawCase, parseDyr(dyrText));
    assert.equal(
      psseLints.filter((d) => d.severity === "error").length,
      0,
      "SyriaGrid400kV.raw/.dyr must have 0 error lints",
    );
    const pf = solvePowerFlow(rawCase, { algorithm: "newton_raphson", adjustTaps: true, adjustSwitchedShunts: true });
    assert.equal(pf.converged, true, "SyriaGrid400kV power flow must converge");
    const n1 = analyzeN1Contingencies(rawCase, { vMinPu: 0.9, vMaxPu: 1.1 });
    assert.equal(n1.collapseCount, 0, "SyriaGrid400kV must have 0 N-1 voltage collapses");
  });
});
