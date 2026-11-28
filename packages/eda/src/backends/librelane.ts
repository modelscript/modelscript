// SPDX-License-Identifier: AGPL-3.0-or-later

import { exportSdc, type SdcConstraints } from "../formats/sdc.js";

export type OpenPdkTarget = "sky130A" | "gf180mcuD" | "ihp-sg13g2";

export interface LibreLaneConfigOptions {
  designName: string;
  verilogFiles: string[];
  pdk?: OpenPdkTarget | undefined;
  clockPort?: string | undefined;
  clockPeriodNs?: number | undefined;
  targetDensity?: number | undefined;
  coreUtilizationPct?: number | undefined;
  sdc?: SdcConstraints | undefined;
}

export interface LibreLaneProjectBundle {
  pdk: OpenPdkTarget;
  configJson: string;
  sdcText: string;
  cliCommand: string;
}

/**
 * Generates a foundry-ready LibreLane / OpenROAD `config.json`, `.sdc`, and CLI command
 * for external tapeout signoff on open PDKs (`sky130A`, `gf180mcuD`, `ihp-sg13g2`).
 */
export function generateLibreLaneConfig(options: LibreLaneConfigOptions): LibreLaneProjectBundle {
  const pdk: OpenPdkTarget = options.pdk ?? "sky130A";
  const clockPort = options.sdc?.clocks[0]?.port ?? options.clockPort ?? "clk";
  const clockPeriodNs = options.sdc?.clocks[0]?.periodNs ?? options.clockPeriodNs ?? 10.0;

  const sdcText =
    options.sdc !== undefined
      ? exportSdc(options.sdc)
      : exportSdc({
          clocks: [{ name: clockPort, port: clockPort, periodNs: clockPeriodNs, waveform: [0, clockPeriodNs * 0.5] }],
          clockUncertaintyNs: 0.1,
          inputDelaysNs: {},
          outputDelaysNs: {},
          falsePaths: [],
          multicyclePaths: [],
        });

  const configObj = {
    DESIGN_NAME: options.designName,
    VERILOG_FILES: options.verilogFiles.map((f) => (f.startsWith("dir::") ? f : `dir::${f}`)),
    CLOCK_PORT: clockPort,
    CLOCK_PERIOD: clockPeriodNs,
    PNR_SDC_FILE: "dir::constraints.sdc",
    SIGNOFF_SDC_FILE: "dir::constraints.sdc",
    FP_CORE_UTIL: options.coreUtilizationPct ?? 55,
    PL_TARGET_DENSITY_PCT: Math.round((options.targetDensity ?? 0.65) * 100),
    RUN_MAGIC_DRC: true,
    RUN_KLAYOUT_DRC: true,
    RUN_LVS: true,
  };

  return {
    pdk,
    configJson: JSON.stringify(configObj, null, 2) + "\n",
    sdcText,
    cliCommand: `librelane --pdk ${pdk} config.json`,
  };
}

export interface LibreLaneRunOptions extends LibreLaneConfigOptions {
  /** Directory where `config.json`, `constraints.sdc`, and optional Verilog sources are written. */
  outputDir: string;
  /** Optional map of filename -> Verilog RTL content to write into `outputDir`. */
  verilogSources?: Record<string, string> | undefined;
  /** Whether to invoke `librelane` CLI (or Docker fallback) when available (default: true). */
  execute?: boolean | undefined;
  /** Fall back to Docker container execution when native `librelane` CLI is absent (default: true). */
  useDocker?: boolean | undefined;
  /** Docker image for LibreLane PDK execution (default: "ghcr.io/librelane/librelane:latest"). */
  dockerImage?: string | undefined;
}

export interface LibreLaneRunResult {
  status: "completed" | "failed" | "unavailable" | "config-only" | "browser-unsupported";
  executed: boolean;
  executionMode: "native" | "docker" | "none";
  success: boolean;
  bundle: LibreLaneProjectBundle;
  configPath?: string | undefined;
  sdcPath?: string | undefined;
  scriptPath?: string | undefined;
  gdsOutputPath?: string | undefined;
  stdout: string;
  stderr: string;
}

interface BuiltinFsLike {
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  writeFileSync(p: string, data: string, opts?: { mode?: number }): void;
  readdirSync(p: string, opts?: { withFileTypes?: boolean }): Array<{ name: string; isDirectory(): boolean }>;
}

interface BuiltinPathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

interface BuiltinChildProcessLike {
  spawnSync(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; encoding?: string; timeout?: number },
  ): { status: number | null; stdout?: string; stderr?: string; error?: Error };
}

function getBuiltinModule<T>(specifier: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  return proc?.getBuiltinModule?.(specifier) as T | undefined;
}

/**
 * Stages a LibreLane project directory (`config.json`, `constraints.sdc`, and RTL sources) and
 * invokes the external `librelane` PDK tapeout CLI if installed, degrading gracefully to config-only
 * when running in a browser or without a local `librelane` installation.
 */
export function runLibreLaneBackend(options: LibreLaneRunOptions): LibreLaneRunResult {
  const bundle = generateLibreLaneConfig(options);
  const fs = getBuiltinModule<BuiltinFsLike>("node:fs");
  const path = getBuiltinModule<BuiltinPathLike>("node:path");
  const cp = getBuiltinModule<BuiltinChildProcessLike>("node:child_process");

  if (!fs || !path) {
    return {
      status: "browser-unsupported",
      executed: false,
      executionMode: "none",
      success: false,
      bundle,
      stdout: "",
      stderr: "LibreLane CLI execution requires a Node.js host environment; config bundle generated only.",
    };
  }

  const outDir = path.resolve(options.outputDir);
  fs.mkdirSync(outDir, { recursive: true });
  const configPath = path.join(outDir, "config.json");
  const sdcPath = path.join(outDir, "constraints.sdc");
  const scriptPath = path.join(outDir, "run_librelane.sh");
  const dockerImage = options.dockerImage ?? "ghcr.io/librelane/librelane:latest";

  fs.writeFileSync(configPath, bundle.configJson);
  fs.writeFileSync(sdcPath, bundle.sdcText);
  const runnerScript = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    "if command -v librelane >/dev/null 2>&1; then",
    `  exec librelane --pdk ${bundle.pdk} "$SCRIPT_DIR/config.json"`,
    "elif command -v docker >/dev/null 2>&1; then",
    `  exec docker run --rm -v "$SCRIPT_DIR:/work" -w /work ${dockerImage} librelane --pdk ${bundle.pdk} config.json`,
    "else",
    '  echo "Neither librelane nor docker was found in PATH." >&2',
    "  exit 127",
    "fi",
    "",
  ].join("\n");
  fs.writeFileSync(scriptPath, runnerScript, { mode: 0o755 });

  if (options.verilogSources) {
    for (const [relName, sourceText] of Object.entries(options.verilogSources)) {
      const target = path.join(outDir, relName.replace(/^dir::/, ""));
      fs.mkdirSync(path.resolve(target, ".."), { recursive: true });
      fs.writeFileSync(target, sourceText);
    }
  }

  if (options.execute === false) {
    return {
      status: "config-only",
      executed: false,
      executionMode: "none",
      success: true,
      bundle,
      configPath,
      sdcPath,
      scriptPath,
      stdout: "",
      stderr: "",
    };
  }

  if (!cp) {
    return {
      status: "unavailable",
      executed: false,
      executionMode: "none",
      success: false,
      bundle,
      configPath,
      sdcPath,
      scriptPath,
      stdout: "",
      stderr: "node:child_process is unavailable; LibreLane config bundle written to disk.",
    };
  }

  let executionMode: "native" | "docker" = "native";
  let run: { status: number | null; stdout?: string; stderr?: string; error?: Error };
  const probe = cp.spawnSync("librelane", ["--version"], { encoding: "utf-8", timeout: 5000 });
  if (!probe.error && probe.status === 0) {
    run = cp.spawnSync("librelane", ["--pdk", bundle.pdk, configPath], {
      cwd: outDir,
      encoding: "utf-8",
      timeout: 600000,
    });
  } else {
    const dockerProbe =
      options.useDocker !== false
        ? cp.spawnSync("docker", ["--version"], { encoding: "utf-8", timeout: 5000 })
        : undefined;
    if (!dockerProbe || dockerProbe.error || dockerProbe.status !== 0) {
      return {
        status: "unavailable",
        executed: false,
        executionMode: "none",
        success: false,
        bundle,
        configPath,
        sdcPath,
        scriptPath,
        stdout: probe.stdout ?? "",
        stderr:
          probe.error?.message ||
          probe.stderr ||
          dockerProbe?.error?.message ||
          "Neither librelane nor docker executable was found in PATH.",
      };
    }
    executionMode = "docker";
    run = cp.spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "-v",
        `${outDir}:/work`,
        "-w",
        "/work",
        dockerImage,
        "librelane",
        "--pdk",
        bundle.pdk,
        "config.json",
      ],
      { cwd: outDir, encoding: "utf-8", timeout: 600000 },
    );
  }

  const success = !run.error && run.status === 0;
  let gdsOutputPath: string | undefined;
  try {
    const runsDir = path.join(outDir, "runs");
    const runEntries = fs.readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const latestRun = runEntries[runEntries.length - 1];
    if (latestRun) {
      const gdsDir = path.join(runsDir, latestRun.name, "final", "gds");
      const gdsFiles = fs.readdirSync(gdsDir, { withFileTypes: true }).filter((f) => f.name.endsWith(".gds"));
      if (gdsFiles[0]) gdsOutputPath = path.join(gdsDir, gdsFiles[0].name);
    }
  } catch {
    // No runs output directory emitted
  }

  return {
    status: success ? "completed" : "failed",
    executed: true,
    executionMode,
    success,
    bundle,
    configPath,
    sdcPath,
    scriptPath,
    gdsOutputPath,
    stdout: run.stdout ?? "",
    stderr: run.error?.message ?? run.stderr ?? "",
  };
}
