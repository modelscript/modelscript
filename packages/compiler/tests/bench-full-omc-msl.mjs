#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Permanent 4-Way Benchmark & Parity Runner:
 *   - Full OpenModelica flattening testsuite (2,623 files across 29 subdirs): C99 vs WASM
 *   - MSL 4.0.0 Examples flattening (649 models vs .cache/omc/4.0.0/flat/*.mo): C99 vs WASM
 *   - MSL 4.0.0 Examples simulation (579 cached CSVs vs .cache/omc/4.0.0/sim/*.csv): C99 vs WASM
 *
 * Usage:
 *   node packages/compiler/tests/bench-full-omc-msl.mjs [options]
 *
 * Options:
 *   --mode=all|omc-c99|omc-wasm|msl-flat-c99|msl-flat-wasm|msl-sim-c99|msl-sim-wasm
 *   --limit=N          Limit items per mode
 *   --concurrency=N    Parallel worker count (default: min(4, cpus))
 *   --timeout=S        Per-task timeout in seconds (default: 30, or 120 for OMC subdirs)
 *   --tol=N            Simulation MaxRelErr tolerance (default: 1e-3)
 *   --verbose, -v      Print per-item details
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TESTS_DIR = import.meta.dirname;
const PKG_DIR = path.resolve(TESTS_DIR, "..");
const REPO_ROOT = path.resolve(PKG_DIR, "../..");

const CLI_C99 = path.join(PKG_DIR, "dist", "modelica_cli_c99");
const CLI_WASM = path.join(PKG_DIR, "dist", "modelica_cli.wasm");
const OMC_C99 = path.join(PKG_DIR, "dist", "modelica_omc_runner_c99");
const OMC_WASM = path.join(PKG_DIR, "dist", "modelica_omc_runner.wasm");
const RUN_WASM = path.join(PKG_DIR, "host", "run-wasm.mjs");

const MSL_DIR = path.join(REPO_ROOT, "data", "libraries", "Modelica", "4.0.0", "extracted", "Modelica");
const MSL_MODELS_JSON = path.join(REPO_ROOT, ".cache", "msl-4.0.0-models.json");
const OMC_FLAT_CACHE = path.join(REPO_ROOT, ".cache", "omc", "4.0.0", "flat");
const OMC_SIM_CACHE = path.join(REPO_ROOT, ".cache", "omc", "4.0.0", "sim");
const OMC_TEST_ROOT = path.join(REPO_ROOT, "languages", "modelica", "testsuite", "OpenModelica", "flattening", "modelica");

const MAX_CSV_BYTES = 64 * 1024 * 1024;
const VALID_MODES = new Set([
  "all",
  "omc-c99",
  "omc-wasm",
  "msl-flat-c99",
  "msl-flat-wasm",
  "msl-sim-c99",
  "msl-sim-wasm",
]);

function parseArgs(argv) {
  const opts = {
    mode: "all",
    limit: Infinity,
    concurrency: Math.max(1, Math.min(4, os.cpus().length || 4)),
    timeoutSec: null,
    tol: 1e-3,
    verbose: false,
  };
  for (const a of argv) {
    if (a.startsWith("--mode=")) {
      opts.mode = a.slice(7);
      if (!VALID_MODES.has(opts.mode)) {
        throw new Error(`Invalid --mode=${opts.mode}. Valid: ${[...VALID_MODES].join(", ")}`);
      }
    } else if (a.startsWith("--limit=")) {
      const v = Number(a.slice(8));
      if (!Number.isFinite(v) || v <= 0) throw new Error(`Invalid --limit=${a.slice(8)}`);
      opts.limit = Math.floor(v);
    } else if (a.startsWith("--concurrency=")) {
      const v = Number(a.slice(14));
      if (!Number.isFinite(v) || v <= 0) throw new Error(`Invalid --concurrency=${a.slice(14)}`);
      opts.concurrency = Math.floor(v);
    } else if (a.startsWith("--timeout=")) {
      const v = Number(a.slice(10));
      if (!Number.isFinite(v) || v <= 0) throw new Error(`Invalid --timeout=${a.slice(10)}`);
      opts.timeoutSec = v;
    } else if (a.startsWith("--tol=")) {
      const v = Number(a.slice(6));
      if (!Number.isFinite(v) || v <= 0) throw new Error(`Invalid --tol=${a.slice(6)}`);
      opts.tol = v;
    } else if (a === "--verbose" || a === "-v") {
      opts.verbose = true;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node packages/compiler/tests/bench-full-omc-msl.mjs " +
          "[--mode=all|omc-c99|omc-wasm|msl-flat-c99|msl-flat-wasm|msl-sim-c99|msl-sim-wasm] " +
          "[--limit=N] [--concurrency=N] [--timeout=S] [--tol=N] [--verbose]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

// ── C wait4 Helper (process-group SIGKILL timeout + user+sys CPU + peak RSS) ─

const WAIT4_C_SOURCE = `#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static double mono_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
  if (argc < 6) {
    fprintf(stderr, "Usage: wait4_helper <timeout_ms> <cwd> <stdout_file> <stderr_file> <cmd> [args...]\\n");
    return 2;
  }
  long timeout_ms = atol(argv[1]);
  const char *cwd = argv[2];
  const char *out_file = argv[3];
  const char *err_file = argv[4];

  double t0 = mono_ms();
  pid_t pid = fork();
  if (pid < 0) {
    perror("fork");
    return 2;
  }
  if (pid == 0) {
    setpgid(0, 0);
    if (cwd && cwd[0] != '\\0' && strcmp(cwd, "-") != 0) {
      if (chdir(cwd) != 0) { _exit(126); }
    }
    if (strcmp(out_file, "-") != 0) {
      int fd = open(out_file, O_WRONLY | O_CREAT | O_TRUNC, 0644);
      if (fd >= 0) { dup2(fd, STDOUT_FILENO); close(fd); }
    }
    if (strcmp(err_file, "-") != 0) {
      int fd = open(err_file, O_WRONLY | O_CREAT | O_TRUNC, 0644);
      if (fd >= 0) { dup2(fd, STDERR_FILENO); close(fd); }
    }
    execvp(argv[5], &argv[5]);
    _exit(127);
  }
  setpgid(pid, pid);

  int status = 0;
  struct rusage ru;
  memset(&ru, 0, sizeof(ru));
  int timed_out = 0;
  struct timespec ts = { 0, 2000000L }; // 2ms poll

  while (1) {
    pid_t w = wait4(pid, &status, WNOHANG, &ru);
    if (w == pid) break;
    if (w < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (timeout_ms > 0 && (mono_ms() - t0) >= (double)timeout_ms) {
      timed_out = 1;
      kill(-pid, SIGKILL);
      wait4(pid, &status, 0, &ru);
      break;
    }
    nanosleep(&ts, NULL);
  }

  double wall_ms = mono_ms() - t0;
  double cpu_ms = ((double)ru.ru_utime.tv_sec * 1000.0 + (double)ru.ru_utime.tv_usec / 1000.0) +
                  ((double)ru.ru_stime.tv_sec * 1000.0 + (double)ru.ru_stime.tv_usec / 1000.0);
  double rss_mb = (double)ru.ru_maxrss / 1024.0;

  int rc = -1;
  int sig = 0;
  if (WIFEXITED(status)) {
    rc = WEXITSTATUS(status);
  } else if (WIFSIGNALED(status)) {
    sig = WTERMSIG(status);
    rc = -sig;
  }

  printf("{\\"rc\\":%d,\\"sig\\":%d,\\"timedOut\\":%s,\\"wallMs\\":%.3f,\\"cpuMs\\":%.3f,\\"rssMb\\":%.3f}\\n",
         rc, sig, timed_out ? "true" : "false", wall_ms, cpu_ms, rss_mb);
  return 0;
}
`;

function compileWait4Helper(workDir) {
  const cPath = path.join(workDir, "wait4_helper.c");
  const binPath = path.join(workDir, "wait4_helper");
  fs.writeFileSync(cPath, WAIT4_C_SOURCE, "utf8");
  execFileSync("cc", ["-O2", cPath, "-o", binPath], { stdio: "inherit" });
  return binPath;
}

let seqCounter = 0;

function runWithWait4(helperBin, workDir, cmdArgs, { cwd = REPO_ROOT, timeoutMs = 30_000 } = {}) {
  const id = `${process.pid}_${++seqCounter}`;
  const outPath = path.join(workDir, `out_${id}.txt`);
  const errPath = path.join(workDir, `err_${id}.txt`);
  return new Promise((resolve) => {
    const child = spawn(helperBin, [String(timeoutMs), cwd, outPath, errPath, ...cmdArgs], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      let metrics = { rc: -1, sig: 0, timedOut: false, wallMs: 0, cpuMs: 0, rssMb: 0 };
      try {
        const line = stdout.trim().split("\n").pop();
        if (line) metrics = JSON.parse(line);
      } catch {
        metrics.rc = code ?? -1;
      }
      let childOut = "";
      let childErr = "";
      try { if (fs.existsSync(outPath)) childOut = fs.readFileSync(outPath, "utf8"); } catch {}
      try { if (fs.existsSync(errPath)) childErr = fs.readFileSync(errPath, "utf8"); } catch {}
      try { fs.rmSync(outPath, { force: true }); } catch {}
      try { fs.rmSync(errPath, { force: true }); } catch {}
      resolve({ ...metrics, stdout: childOut, stderr: childErr, helperErr: stderr });
    });
  });
}

async function runPool(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// ── Apples-to-Apples Flat Modelica Parser ────────────────────────────────────

function cleanFlatText(raw) {
  let s = raw.trim();
  s = s.replace(/^(?:(?:true|false)\r?\n)+/, "").trim();
  if (s.startsWith('"')) {
    s = s.slice(1);
    if (s.endsWith('"')) s = s.slice(0, -1);
    s = s.replace(/\\(\\|")/g, "$1");
  }
  return s;
}

function stripCommentsAndAnnotations(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    // String literal
    if (ch === '"') {
      out.push(ch);
      i++;
      while (i < n) {
        const c = text[i];
        out.push(c);
        i++;
        if (c === "\\" && i < n) {
          out.push(text[i]);
          i++;
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    // Line comment
    if (ch === "/" && i + 1 < n && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && i + 1 < n && text[i + 1] === "*") {
      i += 2;
      while (i < n - 1 && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // annotation(...)
    if (
      ch === "a" &&
      text.startsWith("annotation", i) &&
      (i === 0 || !/[A-Za-z0-9_.]/.test(text[i - 1]))
    ) {
      let j = i + 10;
      while (j < n && /\s/.test(text[j])) j++;
      if (j < n && text[j] === "(") {
        let depth = 0;
        while (j < n) {
          const c = text[j];
          if (c === '"') {
            j++;
            while (j < n) {
              if (text[j] === "\\" && j + 1 < n) j += 2;
              else if (text[j] === '"') { j++; break; }
              else j++;
            }
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) { j++; break; }
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function splitTopLevel(str, sepChar) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let brack = 0;
  let brace = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"') {
      i++;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) i += 2;
        else if (str[i] === '"') break;
        else i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) i += 2;
        else if (str[i] === "'") break;
        else i++;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") brack++;
    else if (ch === "]") brack = Math.max(0, brack - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === sepChar && paren === 0 && brack === 0 && brace === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function countDeclarators(declStmt) {
  let s = declStmt.trim();
  if (!s) return 0;
  // Strip trailing description string "..." if present
  s = s.replace(/\s*"(?:\\.|[^"\\])*"\s*$/, "").trim();
  if (!s) return 0;
  // Ignore import / extends / redeclare-only / empty
  if (/^(import|extends|replaceable|annotation)\b/.test(s) && !s.includes("=")) {
    if (/^(import|extends)\b/.test(s)) return 0;
  }
  // Multi-name declarations like `Real x, y;` or `Real x(start=0), y(start=1);`
  const items = splitTopLevel(s, ",").map((p) => p.trim()).filter(Boolean);
  return items.length;
}

function extractTargetClassBody(cleaned, targetFqn) {
  const lines = cleaned.split(/\r?\n/);
  const classRe = /^(?:partial\s+)?(?:class|model|block|record|connector|type|package|function)\s+([A-Za-z0-9_.]+)/;
  const shortName = targetFqn ? targetFqn.split(".").pop() : null;

  // Prefer exact FQN class match; fallback to first non-function class header
  let startLine = -1;
  let matchedName = "";
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const m = t.match(classRe);
    if (!m) continue;
    if (targetFqn && (m[1] === targetFqn || m[1] === shortName)) {
      startLine = i + 1;
      matchedName = m[1];
      break;
    }
    if (startLine === -1 && !/^(?:partial\s+)?function\b/.test(t)) {
      startLine = i + 1;
      matchedName = m[1];
    }
  }
  if (startLine === -1) return "";

  const bodyLines = [];
  for (let i = startLine; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith("end ") && !/^end\s+(?:when|if|for|while)\b/.test(t)) {
      const endName = t.slice(4).replace(/;$/, "").trim();
      if (!matchedName || endName === matchedName || endName === shortName || endName === targetFqn) {
        break;
      }
    }
    bodyLines.push(lines[i]);
  }
  return bodyLines.join("\n");
}

function parseFlatMo(rawText, targetFqn) {
  const cleaned = stripCommentsAndAnnotations(cleanFlatText(rawText));
  const body = extractTargetClassBody(cleaned, targetFqn);
  if (!body.trim()) return { varCount: 0, eqCount: 0 };

  let varCount = 0;
  let eqCount = 0;
  let inEqSection = false;

  // Split by section headers first on line boundaries, then statements by `;`
  const lines = body.split(/\r?\n/);
  let chunk = [];
  const flushChunk = () => {
    if (chunk.length === 0) return;
    const text = chunk.join("\n");
    chunk = [];
    const stmts = splitTopLevel(text, ";");
    for (const rawStmt of stmts) {
      const stmt = rawStmt.trim();
      if (!stmt) continue;
      if (inEqSection) {
        // Ignore pure closing markers like `end when` / `end if` / `end for` / `end while`
        if (/^end\s+(?:when|if|for|while)\b/.test(stmt)) continue;
        eqCount++;
      } else {
        varCount += countDeclarators(stmt);
      }
    }
  };

  for (const rawLine of lines) {
    const t = rawLine.trim();
    if (!t) continue;
    if (t === "public" || t === "protected") {
      flushChunk();
      continue;
    }
    if (t === "equation" || t === "initial equation" || t === "algorithm" || t === "initial algorithm") {
      flushChunk();
      inEqSection = true;
      continue;
    }
    chunk.push(rawLine);
  }
  flushChunk();

  return { varCount, eqCount };
}

// ── CSV & Simulation Comparator ──────────────────────────────────────────────

function readCsvTailTEnd(csvPath, sizeBytes) {
  const fd = fs.openSync(csvPath, "r");
  try {
    const tailLen = Math.min(4096, sizeBytes);
    const buf = Buffer.alloc(tailLen);
    fs.readSync(fd, buf, 0, tailLen, sizeBytes - tailLen);
    const lines = buf.toString("utf8").trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      const firstCol = lines[i].split(",")[0]?.trim();
      const t = Number(firstCol);
      if (Number.isFinite(t)) return t;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function parseCsvText(csvText) {
  const lines = csvText.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;
  const header = lines[0].split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
  const cols = new Map();
  for (let i = 0; i < header.length; i++) {
    if (!cols.has(header[i])) cols.set(header[i], []);
  }
  const colArrays = header.map((h) => cols.get(h));
  for (let r = 1; r < lines.length; r++) {
    const parts = lines[r].split(",");
    for (let c = 0; c < header.length; c++) {
      if (cols.get(header[c]) === colArrays[c] && colArrays[c].length < r) {
        colArrays[c].push(Number(parts[c]));
      }
    }
  }
  return { header, cols };
}

function interpolateOmc(omcTimes, omcVals, t, msVal) {
  const n = omcTimes.length;
  if (n === 0) return NaN;
  if (t <= omcTimes[0] + 1e-12) return omcVals[0];
  if (t >= omcTimes[n - 1] - 1e-12) return omcVals[n - 1];

  let lo = 0;
  let hi = n - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (omcTimes[mid] <= t && t <= omcTimes[mid + 1]) {
      const dt = omcTimes[mid + 1] - omcTimes[mid];
      if (dt === 0) {
        if (Number.isFinite(msVal)) {
          return Math.abs(msVal - omcVals[mid]) <= Math.abs(msVal - omcVals[mid + 1])
            ? omcVals[mid]
            : omcVals[mid + 1];
        }
        return omcVals[mid + 1];
      }
      const frac = (t - omcTimes[mid]) / dt;
      return omcVals[mid] + frac * (omcVals[mid + 1] - omcVals[mid]);
    }
    if (omcTimes[mid] < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return omcVals[n - 1];
}

function compareSimCsvs(msCsv, omcCsv) {
  const msTimes = msCsv.cols.get("time");
  const omcTimes = omcCsv.cols.get("time");
  if (!msTimes || !omcTimes || msTimes.length === 0 || omcTimes.length === 0) {
    return { matchedVars: 0, maxRelErr: Infinity, error: "Missing time column" };
  }

  let matchedVars = 0;
  let worstRelErr = 0;

  for (const name of msCsv.header) {
    if (name === "time" || name.startsWith("$")) continue;
    const omcVals = omcCsv.cols.get(name);
    if (!omcVals) continue;
    const msVals = msCsv.cols.get(name);
    if (!msVals || msVals.length !== msTimes.length) continue;

    matchedVars++;
    let maxAbsOmc = 0;
    for (let i = 0; i < omcVals.length; i++) {
      const v = omcVals[i];
      if (Number.isFinite(v)) {
        const av = Math.abs(v);
        if (av > maxAbsOmc) maxAbsOmc = av;
      }
    }
    const normScale = maxAbsOmc > 1e-9 ? maxAbsOmc : 1.0;

    for (let i = 0; i < msTimes.length; i++) {
      const msV = msVals[i];
      const omcV = interpolateOmc(omcTimes, omcVals, msTimes[i], msV);
      if (!Number.isFinite(msV) || !Number.isFinite(omcV)) {
        return { matchedVars, maxRelErr: Infinity, error: `Non-finite value for ${name}` };
      }
      const rel = Math.abs(msV - omcV) / normScale;
      if (rel > worstRelErr) worstRelErr = rel;
    }
  }

  return { matchedVars, maxRelErr: worstRelErr };
}

// ── Mode Runners ─────────────────────────────────────────────────────────────

function cliCmdFor(backend, subArgs) {
  if (backend === "c99") return [CLI_C99, ...subArgs];
  return ["node", RUN_WASM, CLI_WASM, ...subArgs];
}

function omcCmdFor(backend, subArgs) {
  if (backend === "c99") return [OMC_C99, ...subArgs];
  return ["node", RUN_WASM, OMC_WASM, ...subArgs];
}

function loadMslExamples() {
  const raw = JSON.parse(fs.readFileSync(MSL_MODELS_JSON, "utf8"));
  return raw.filter((m) => m.isExample === true);
}

async function runMslFlatMode(backend, opts, helperBin, workDir) {
  const modeName = `msl-flat-${backend}`;
  let models = loadMslExamples();
  if (opts.limit < models.length) models = models.slice(0, opts.limit);
  const timeoutMs = (opts.timeoutSec ?? 30) * 1000;

  console.log(`\n=== ${modeName} (${models.length} models, concurrency=${opts.concurrency}) ===`);
  const tStart = performance.now();

  const stats = {
    mode: modeName,
    total: models.length,
    exactParity: 0,
    nearParity: 0,
    mismatch: 0,
    msOkOmcErr: 0,
    empty: 0,
    crash: 0,
    timeout: 0,
    cpuMs: 0,
    peakRssMb: 0,
    wallMs: 0,
  };

  await runPool(models, opts.concurrency, async (m) => {
    const res = await runWithWait4(
      helperBin,
      workDir,
      cliCmdFor(backend, ["flatten", MSL_DIR, m.fqn]),
      { timeoutMs },
    );
    stats.cpuMs += res.cpuMs;
    if (res.rssMb > stats.peakRssMb) stats.peakRssMb = res.rssMb;

    if (res.timedOut) {
      stats.timeout++;
      if (opts.verbose) console.log(`[TO]    ${m.fqn}`);
      return;
    }

    const msParsed = parseFlatMo(res.stdout, m.fqn);
    const msNonEmpty = msParsed.varCount > 0 || msParsed.eqCount > 0;

    if (res.rc !== 0 && !msNonEmpty) {
      stats.crash++;
      if (opts.verbose) console.log(`[CRASH] ${m.fqn} rc=${res.rc}`);
      return;
    }
    if (!msNonEmpty) {
      stats.empty++;
      if (opts.verbose) console.log(`[EMPTY] ${m.fqn}`);
      return;
    }

    const omcPath = path.join(OMC_FLAT_CACHE, `${m.fqn}.mo`);
    if (!fs.existsSync(omcPath)) {
      stats.msOkOmcErr++;
      if (opts.verbose) console.log(`[MS_OK] ${m.fqn} (no OMC cache) vars=${msParsed.varCount} eqs=${msParsed.eqCount}`);
      return;
    }
    const omcRaw = fs.readFileSync(omcPath, "utf8");
    if (omcRaw.trim().startsWith("false")) {
      stats.msOkOmcErr++;
      if (opts.verbose) console.log(`[MS_OK] ${m.fqn} (OMC err) vars=${msParsed.varCount} eqs=${msParsed.eqCount}`);
      return;
    }

    const omcParsed = parseFlatMo(omcRaw, m.fqn);
    const dv = Math.abs(msParsed.varCount - omcParsed.varCount);
    const de = Math.abs(msParsed.eqCount - omcParsed.eqCount);

    if (dv === 0 && de === 0) {
      stats.exactParity++;
      if (opts.verbose) console.log(`[EXACT] ${m.fqn} vars=${msParsed.varCount} eqs=${msParsed.eqCount}`);
    } else if (
      dv <= Math.max(2, Math.ceil(omcParsed.varCount * 0.05)) &&
      de <= Math.max(2, Math.ceil(omcParsed.eqCount * 0.05))
    ) {
      stats.nearParity++;
      if (opts.verbose) {
        console.log(
          `[NEAR]  ${m.fqn} vars=${msParsed.varCount}/${omcParsed.varCount} eqs=${msParsed.eqCount}/${omcParsed.eqCount}`,
        );
      }
    } else {
      stats.mismatch++;
      if (opts.verbose) {
        console.log(
          `[DIFF]  ${m.fqn} vars=${msParsed.varCount}/${omcParsed.varCount} eqs=${msParsed.eqCount}/${omcParsed.eqCount}`,
        );
      }
    }
  });

  stats.wallMs = performance.now() - tStart;
  console.log(
    `Result ${modeName}: exact=${stats.exactParity}, near=${stats.nearParity}, diff=${stats.mismatch}, ` +
      `msOkOmcErr=${stats.msOkOmcErr}, empty=${stats.empty}, crash=${stats.crash}, timeout=${stats.timeout} | ` +
      `wall=${(stats.wallMs / 1000).toFixed(2)}s, cpu=${(stats.cpuMs / 1000).toFixed(2)}s, peakRSS=${stats.peakRssMb.toFixed(1)}MB`,
  );
  return stats;
}

async function runMslSimMode(backend, opts, helperBin, workDir) {
  const modeName = `msl-sim-${backend}`;
  let models = loadMslExamples().filter((m) => fs.existsSync(path.join(OMC_SIM_CACHE, `${m.fqn}.csv`)));
  if (opts.limit < models.length) models = models.slice(0, opts.limit);
  const timeoutMs = (opts.timeoutSec ?? 30) * 1000;

  console.log(`\n=== ${modeName} (${models.length} models, tol=${opts.tol}, concurrency=${opts.concurrency}) ===`);
  const tStart = performance.now();

  const stats = {
    mode: modeName,
    total: models.length,
    passed: 0,
    failed: 0,
    skippedLargeCsv: 0,
    noCommonVars: 0,
    crash: 0,
    timeout: 0,
    cpuMs: 0,
    peakRssMb: 0,
    wallMs: 0,
  };

  await runPool(models, opts.concurrency, async (m) => {
    const csvPath = path.join(OMC_SIM_CACHE, `${m.fqn}.csv`);
    const st = fs.statSync(csvPath);
    if (st.size > MAX_CSV_BYTES) {
      stats.skippedLargeCsv++;
      if (opts.verbose) console.log(`[SKIP]  ${m.fqn} (${(st.size / (1024 * 1024)).toFixed(1)}MB > 64MB)`);
      return;
    }

    const tEnd = readCsvTailTEnd(csvPath, st.size) ?? 1.0;
    const stopStr = Number.isFinite(tEnd) && tEnd > 0 ? String(tEnd) : "1.0";

    const res = await runWithWait4(
      helperBin,
      workDir,
      cliCmdFor(backend, ["sim", MSL_DIR, m.fqn, "--csv", `--stop=${stopStr}`, "--steps=200"]),
      { timeoutMs },
    );
    stats.cpuMs += res.cpuMs;
    if (res.rssMb > stats.peakRssMb) stats.peakRssMb = res.rssMb;

    if (res.timedOut) {
      stats.timeout++;
      if (opts.verbose) console.log(`[TO]    ${m.fqn}`);
      return;
    }
    if (res.rc !== 0) {
      stats.crash++;
      if (opts.verbose) console.log(`[CRASH] ${m.fqn} rc=${res.rc}`);
      return;
    }

    const msCsv = parseCsvText(res.stdout);
    if (!msCsv) {
      stats.crash++;
      if (opts.verbose) console.log(`[EMPTY] ${m.fqn} empty CSV`);
      return;
    }
    const omcCsv = parseCsvText(fs.readFileSync(csvPath, "utf8"));
    if (!omcCsv) {
      stats.skippedLargeCsv++;
      return;
    }

    const cmp = compareSimCsvs(msCsv, omcCsv);
    if (cmp.matchedVars === 0) {
      stats.noCommonVars++;
      if (opts.verbose) console.log(`[NOVAR] ${m.fqn}`);
      return;
    }
    if (cmp.maxRelErr <= opts.tol) {
      stats.passed++;
      if (opts.verbose) console.log(`[PASS]  ${m.fqn} vars=${cmp.matchedVars} maxRelErr=${cmp.maxRelErr.toExponential(2)}`);
    } else {
      stats.failed++;
      if (opts.verbose) {
        console.log(
          `[FAIL]  ${m.fqn} vars=${cmp.matchedVars} maxRelErr=${cmp.maxRelErr.toExponential(2)} ${cmp.error ?? ""}`,
        );
      }
    }
  });

  stats.wallMs = performance.now() - tStart;
  console.log(
    `Result ${modeName}: passed=${stats.passed}, failed=${stats.failed}, noCommonVars=${stats.noCommonVars}, ` +
      `skipped>64MB=${stats.skippedLargeCsv}, crash=${stats.crash}, timeout=${stats.timeout} | ` +
      `wall=${(stats.wallMs / 1000).toFixed(2)}s, cpu=${(stats.cpuMs / 1000).toFixed(2)}s, peakRSS=${stats.peakRssMb.toFixed(1)}MB`,
  );
  return stats;
}

function parseOmcSummary(stdout) {
  const m = stdout.match(/OMC SUMMARY:\s*passed=(\d+),\s*failed=(\d+),\s*xfail=(\d+)/);
  if (!m) return null;
  return { passed: Number(m[1]), failed: Number(m[2]), xfail: Number(m[3]) };
}

async function runOmcMode(backend, opts, helperBin, workDir) {
  const modeName = `omc-${backend}`;
  const subdirs = fs
    .readdirSync(OMC_TEST_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const subdirTimeoutMs = (opts.timeoutSec ?? 120) * 1000;
  const fileTimeoutMs = (opts.timeoutSec ?? 30) * 1000;

  console.log(`\n=== ${modeName} (${subdirs.length} subdirs, concurrency=${opts.concurrency}) ===`);
  const tStart = performance.now();

  const stats = {
    mode: modeName,
    total: 0,
    passed: 0,
    failed: 0,
    xfail: 0,
    crash: 0,
    timeout: 0,
    cpuMs: 0,
    peakRssMb: 0,
    wallMs: 0,
  };

  let remaining = opts.limit;
  const tasks = [];
  for (const dir of subdirs) {
    if (remaining <= 0) break;
    const dirPath = path.join(OMC_TEST_ROOT, dir);
    const moFiles = fs.readdirSync(dirPath).filter((f) => f.endsWith(".mo")).sort();
    const take = Math.min(moFiles.length, remaining);
    tasks.push({ dir, dirPath, moFiles: moFiles.slice(0, take), limitArg: take });
    remaining -= take;
  }

  await runPool(tasks, opts.concurrency, async (t) => {
    const res = await runWithWait4(
      helperBin,
      workDir,
      omcCmdFor(backend, ["test-omc", t.dirPath, `--limit=${t.limitArg}`, "--allow-failures"]),
      { timeoutMs: subdirTimeoutMs },
    );
    stats.cpuMs += res.cpuMs;
    if (res.rssMb > stats.peakRssMb) stats.peakRssMb = res.rssMb;

    const summary = !res.timedOut && (res.rc === 0 || res.rc === 1) ? parseOmcSummary(res.stdout) : null;
    if (summary) {
      stats.passed += summary.passed;
      stats.failed += summary.failed;
      stats.xfail += summary.xfail;
      stats.total += summary.passed + summary.failed + summary.xfail;
      if (opts.verbose) {
        console.log(`[DIR]   ${t.dir}: passed=${summary.passed} failed=${summary.failed} xfail=${summary.xfail}`);
      }
      return;
    }

    // Subdir crashed or timed out -> per-file fallback
    if (opts.verbose) {
      console.log(`[FALLBACK] ${t.dir} (rc=${res.rc}, timedOut=${res.timedOut}) -> running ${t.moFiles.length} files`);
    }
    for (const f of t.moFiles) {
      const fPath = path.join(t.dirPath, f);
      const fres = await runWithWait4(
        helperBin,
        workDir,
        omcCmdFor(backend, ["test-omc", fPath, "--limit=10000", "--allow-failures"]),
        { timeoutMs: fileTimeoutMs },
      );
      stats.cpuMs += fres.cpuMs;
      if (fres.rssMb > stats.peakRssMb) stats.peakRssMb = fres.rssMb;
      stats.total++;

      if (fres.timedOut) {
        stats.timeout++;
        continue;
      }
      const fsum = (fres.rc === 0 || fres.rc === 1) ? parseOmcSummary(fres.stdout) : null;
      if (!fsum) {
        stats.crash++;
        continue;
      }
      stats.passed += fsum.passed;
      stats.failed += fsum.failed;
      stats.xfail += fsum.xfail;
    }
  });

  stats.wallMs = performance.now() - tStart;
  console.log(
    `Result ${modeName}: total=${stats.total}, passed=${stats.passed}, failed=${stats.failed}, xfail=${stats.xfail}, ` +
      `crash=${stats.crash}, timeout=${stats.timeout} | ` +
      `wall=${(stats.wallMs / 1000).toFixed(2)}s, cpu=${(stats.cpuMs / 1000).toFixed(2)}s, peakRSS=${stats.peakRssMb.toFixed(1)}MB`,
  );
  return stats;
}

function printSummaryTable(results) {
  if (results.length === 0) return;
  console.log("\n=== 4-Way Benchmark & Parity Summary ===");
  const hdr = [
    "Mode".padEnd(15),
    "Total".padStart(7),
    "Pass/Parity".padStart(13),
    "Fail/Diff".padStart(11),
    "Skip/Empty".padStart(12),
    "Crash/TO".padStart(10),
    "Wall".padStart(9),
    "CPU(u+s)".padStart(10),
    "PeakRSS".padStart(9),
  ].join(" | ");
  console.log(hdr);
  console.log("-".repeat(hdr.length));

  for (const r of results) {
    let passStr = "";
    let failStr = "";
    let skipStr = "";
    if (r.mode.startsWith("msl-flat-")) {
      passStr = `${r.exactParity}+${r.nearParity}`;
      failStr = String(r.mismatch);
      skipStr = `${r.empty}/${r.msOkOmcErr}`;
    } else if (r.mode.startsWith("msl-sim-")) {
      passStr = String(r.passed);
      failStr = String(r.failed);
      skipStr = `${r.skippedLargeCsv}+${r.noCommonVars}`;
    } else {
      passStr = `${r.passed}(+${r.xfail}x)`;
      failStr = String(r.failed);
      skipStr = "0";
    }
    const crashTo = `${r.crash}/${r.timeout}`;
    const line = [
      r.mode.padEnd(15),
      String(r.total).padStart(7),
      passStr.padStart(13),
      failStr.padStart(11),
      skipStr.padStart(12),
      crashTo.padStart(10),
      `${(r.wallMs / 1000).toFixed(2)}s`.padStart(9),
      `${(r.cpuMs / 1000).toFixed(2)}s`.padStart(10),
      `${r.peakRssMb.toFixed(1)}MB`.padStart(9),
    ].join(" | ");
    console.log(line);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const workDir = path.join(PKG_DIR, "dist", `_bench_full_${process.pid}`);
  fs.mkdirSync(workDir, { recursive: true });

  const cleanup = () => {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  };
  const onSig = () => {
    cleanup();
    process.exit(130);
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  try {
    const helperBin = compileWait4Helper(workDir);
    const modesToRun =
      opts.mode === "all"
        ? ["omc-c99", "omc-wasm", "msl-flat-c99", "msl-flat-wasm", "msl-sim-c99", "msl-sim-wasm"]
        : [opts.mode];

    const results = [];
    for (const m of modesToRun) {
      if (m === "omc-c99") results.push(await runOmcMode("c99", opts, helperBin, workDir));
      else if (m === "omc-wasm") results.push(await runOmcMode("wasm", opts, helperBin, workDir));
      else if (m === "msl-flat-c99") results.push(await runMslFlatMode("c99", opts, helperBin, workDir));
      else if (m === "msl-flat-wasm") results.push(await runMslFlatMode("wasm", opts, helperBin, workDir));
      else if (m === "msl-sim-c99") results.push(await runMslSimMode("c99", opts, helperBin, workDir));
      else if (m === "msl-sim-wasm") results.push(await runMslSimMode("wasm", opts, helperBin, workDir));
    }

    printSummaryTable(results);
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
