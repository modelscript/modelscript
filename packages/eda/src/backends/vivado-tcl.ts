// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/eda — Persistent Vivado/Quartus Tcl Controller & Report Parsers.
 *
 * Manages an interactive `vivado -mode tcl` (or `quartus_sh -s`) session over an
 * injectable {@link TclSessionTransport} and provides pure-TS parsers for Vivado
 * timing summary and utilization reports.
 */

import { spawn } from "node:child_process";

export type TclToolKind = "vivado" | "quartus";

export interface TclSessionTransport {
  readonly isOpen: boolean;
  write(data: string): void;
  close(): void;
  onStdout(cb: (chunk: string) => void): void;
  onStderr(cb: (chunk: string) => void): void;
  onExit(cb: (code: number | null, signal?: string | null) => void): void;
  onError(cb: (err: unknown) => void): void;
}

export interface VivadoTclSessionOptions {
  readonly tool?: TclToolKind | undefined;
  readonly executable?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly transportFactory?: TclSessionTransportFactory | undefined;
}

export type TclSessionTransportFactory = (options: VivadoTclSessionOptions) => TclSessionTransport;

export interface TclEvalResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly command: string;
  readonly durationMs: number;
}

export interface VivadoClockSummary {
  readonly name: string;
  readonly waveformNs?: string | undefined;
  readonly periodNs?: number | undefined;
  readonly frequencyMhz?: number | undefined;
  readonly wnsNs?: number | undefined;
  readonly tnsNs?: number | undefined;
  readonly whsNs?: number | undefined;
  readonly thsNs?: number | undefined;
}

export interface VivadoTimingReport {
  readonly wnsNs: number | null;
  readonly tnsNs: number | null;
  readonly whsNs: number | null;
  readonly thsNs: number | null;
  readonly wpwsNs?: number | null | undefined;
  readonly tpwsNs?: number | null | undefined;
  readonly failingEndpoints: number;
  readonly tnsFailingEndpoints: number;
  readonly thsFailingEndpoints: number;
  readonly tpwsFailingEndpoints: number;
  readonly totalEndpoints: number | null;
  readonly timingMet: boolean;
  readonly clocks: readonly VivadoClockSummary[];
}

export interface VivadoResourceUsage {
  readonly used: number;
  readonly available: number;
  readonly pct: number;
}

export interface VivadoUtilizationRow {
  readonly siteType: string;
  readonly used: number;
  readonly available: number;
  readonly pct: number;
}

export interface VivadoUtilizationReport {
  readonly lut: VivadoResourceUsage;
  readonly ff: VivadoResourceUsage;
  readonly bram: VivadoResourceUsage;
  readonly dsp: VivadoResourceUsage;
  readonly io: VivadoResourceUsage;
  readonly rows: readonly VivadoUtilizationRow[];
}

function escapeTclString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
  return `"${escaped}"`;
}

/**
 * Creates a `node:child_process` transport spawning `vivado -mode tcl` (or `quartus_sh -s`).
 */
export function createVivadoChildProcessTransport(options: VivadoTclSessionOptions = {}): TclSessionTransport {
  const tool: TclToolKind = options.tool ?? "vivado";
  const executable = options.executable ?? (tool === "quartus" ? "quartus_sh" : "vivado");
  const args = options.args
    ? [...options.args]
    : tool === "quartus"
      ? ["-s"]
      : ["-mode", "tcl", "-nolog", "-nojournal"];

  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let open = true;
  const stdoutCbs: Array<(chunk: string) => void> = [];
  const stderrCbs: Array<(chunk: string) => void> = [];
  const exitCbs: Array<(code: number | null, signal?: string | null) => void> = [];
  const errorCbs: Array<(err: unknown) => void> = [];

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");

  child.stdout?.on("data", (chunk: string) => {
    for (const cb of stdoutCbs) cb(chunk);
  });
  child.stderr?.on("data", (chunk: string) => {
    for (const cb of stderrCbs) cb(chunk);
  });
  child.on("exit", (code, signal) => {
    open = false;
    for (const cb of exitCbs) cb(code, signal);
  });
  child.on("error", (err) => {
    open = false;
    for (const cb of errorCbs) cb(err);
  });

  return {
    get isOpen(): boolean {
      return open && !child.killed;
    },
    write(data: string): void {
      if (!open || !child.stdin || child.stdin.destroyed) {
        throw new Error(`${tool} Tcl transport stdin is closed.`);
      }
      child.stdin.write(data, "utf8");
    },
    close(): void {
      if (!open) return;
      open = false;
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write("exit\n", "utf8");
          child.stdin.end();
        }
      } catch {
        // Ignore stdin errors during shutdown
      }
      if (!child.killed) {
        child.kill();
      }
    },
    onStdout(cb: (chunk: string) => void): void {
      stdoutCbs.push(cb);
    },
    onStderr(cb: (chunk: string) => void): void {
      stderrCbs.push(cb);
    },
    onExit(cb: (code: number | null, signal?: string | null) => void): void {
      exitCbs.push(cb);
    },
    onError(cb: (err: unknown) => void): void {
      errorCbs.push(cb);
    },
  };
}

interface PendingTclEval {
  readonly token: number;
  readonly command: string;
  readonly startMs: number;
  stdoutBuffer: string;
  stderrBuffer: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (res: TclEvalResult) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Persistent Vivado / Quartus Tcl session controller with serialized command execution.
 */
export class VivadoTclSession {
  private readonly options: VivadoTclSessionOptions;
  private readonly tool: TclToolKind;
  private readonly transportFactory: TclSessionTransportFactory;
  private readonly defaultTimeoutMs: number;
  private transport: TclSessionTransport | null = null;
  private closed = false;
  private projectPath: string | null = null;
  private nextToken = 1;
  private activeEval: PendingTclEval | null = null;
  private commandQueue: Promise<unknown> = Promise.resolve();

  constructor(options: VivadoTclSessionOptions = {}) {
    this.options = options;
    this.tool = options.tool ?? "vivado";
    this.transportFactory = options.transportFactory ?? createVivadoChildProcessTransport;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  }

  public isOpen(): boolean {
    return !this.closed && this.transport !== null && this.transport.isOpen;
  }

  public getProjectPath(): string | null {
    return this.projectPath;
  }

  public getTool(): TclToolKind {
    return this.tool;
  }

  public async openProject(xprPath: string, timeoutMs?: number): Promise<TclEvalResult> {
    if (!xprPath || xprPath.trim() === "") {
      throw new Error("Project path must be a non-empty string.");
    }
    const quoted = escapeTclString(xprPath);
    const script = this.tool === "quartus" ? `project_open ${quoted}` : `open_project ${quoted}`;
    const res = await this.evalTcl(script, timeoutMs);
    this.projectPath = xprPath;
    return res;
  }

  public async runSynthesis(jobs?: number, timeoutMs?: number): Promise<TclEvalResult> {
    const jobCount = normalizeJobs(jobs);
    const script =
      this.tool === "quartus"
        ? "execute_module -tool syn"
        : ["reset_run synth_1", `launch_runs synth_1 -jobs ${jobCount}`, "wait_on_run synth_1"].join("\n");
    return this.evalTcl(script, timeoutMs);
  }

  public async runImplementation(jobs?: number, timeoutMs?: number): Promise<TclEvalResult> {
    const jobCount = normalizeJobs(jobs);
    const script =
      this.tool === "quartus"
        ? "execute_module -tool fit"
        : [`launch_runs impl_1 -jobs ${jobCount}`, "wait_on_run impl_1"].join("\n");
    return this.evalTcl(script, timeoutMs);
  }

  public async writeBitstream(outPath: string, timeoutMs?: number): Promise<TclEvalResult> {
    if (!outPath || outPath.trim() === "") {
      throw new Error("Bitstream output path must be a non-empty string.");
    }
    const quoted = escapeTclString(outPath);
    const script =
      this.tool === "quartus"
        ? `execute_module -tool asm`
        : ['if {[current_design -quiet] eq ""} { open_run impl_1 }', `write_bitstream -force ${quoted}`].join("\n");
    return this.evalTcl(script, timeoutMs);
  }

  public async evalTcl(script: string, timeoutMs = this.defaultTimeoutMs): Promise<TclEvalResult> {
    if (this.closed) {
      throw new Error("VivadoTclSession has been closed.");
    }
    const trimmed = script.trim();
    if (!trimmed) {
      throw new Error("Tcl script must not be empty.");
    }

    const next = this.commandQueue.then(
      () => this.executeEval(trimmed, timeoutMs),
      () => this.executeEval(trimmed, timeoutMs),
    );
    this.commandQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectActive(new Error("VivadoTclSession closed."));
    const t = this.transport;
    this.transport = null;
    if (t) {
      try {
        t.close();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private ensureTransport(): TclSessionTransport {
    if (this.closed) {
      throw new Error("VivadoTclSession is closed.");
    }
    if (this.transport && this.transport.isOpen) {
      return this.transport;
    }

    const t = this.transportFactory(this.options);
    this.transport = t;
    t.onStdout((chunk) => this.handleStdout(chunk));
    t.onStderr((chunk) => this.handleStderr(chunk));
    t.onExit((code, signal) => {
      if (this.transport === t) {
        this.transport = null;
      }
      this.rejectActive(
        new Error(`${this.tool} Tcl process exited (code=${String(code)}, signal=${String(signal ?? "none")}).`),
      );
    });
    t.onError((err) => {
      if (this.transport === t) {
        this.transport = null;
      }
      this.rejectActive(err instanceof Error ? err : new Error(String(err)));
    });
    return t;
  }

  private executeEval(script: string, timeoutMs: number): Promise<TclEvalResult> {
    const transport = this.ensureTransport();
    const token = this.nextToken++;
    const startMs = Date.now();

    const wrapped = [
      "if {[catch {",
      script,
      `} __msx_tcl_err_${token}]} {`,
      `  puts "__MSX_TCL_ERR_${token}__:$__msx_tcl_err_${token}"`,
      "} else {",
      `  puts "__MSX_TCL_OK_${token}__"`,
      "}",
      "flush stdout",
      "",
    ].join("\n");

    return new Promise<TclEvalResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.activeEval?.token === token) {
          this.activeEval = null;
        }
        reject(new Error(`${this.tool} Tcl command timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.activeEval = {
        token,
        command: script,
        startMs,
        stdoutBuffer: "",
        stderrBuffer: "",
        timer,
        resolve,
        reject,
      };

      try {
        transport.write(wrapped);
      } catch (err) {
        clearTimeout(timer);
        this.activeEval = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdout(chunk: string): void {
    const pending = this.activeEval;
    if (!pending) return;

    pending.stdoutBuffer += chunk;
    const markerRe = new RegExp(
      `(?:^|\\r?\\n)(?:(?:Vivado|quartus_sh)%\\s*)?__MSX_TCL_(OK|ERR)_${pending.token}__(?::([^\\r\\n]*))?(?:\\r?\\n|$)`,
    );
    const match = markerRe.exec(pending.stdoutBuffer);
    if (!match) return;

    clearTimeout(pending.timer);
    this.activeEval = null;

    const status = match[1]!;
    const errMsg = (match[2] ?? "").trim();
    const rawStdout = pending.stdoutBuffer
      .slice(0, match.index)
      .replace(/^(?:Vivado|quartus_sh)%\s*/gm, "")
      .trim();
    const stderr = pending.stderrBuffer.trim();
    const durationMs = Date.now() - pending.startMs;

    if (status === "ERR") {
      pending.reject(new Error(`Tcl evaluation failed: ${errMsg || rawStdout || "unknown Tcl error"}`));
      return;
    }

    pending.resolve({
      ok: true,
      stdout: rawStdout,
      stderr,
      command: pending.command,
      durationMs,
    });
  }

  private handleStderr(chunk: string): void {
    if (this.activeEval) {
      this.activeEval.stderrBuffer += chunk;
    }
  }

  private rejectActive(err: Error): void {
    const pending = this.activeEval;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.activeEval = null;
    pending.reject(err);
  }
}

function normalizeJobs(jobs?: number): number {
  if (jobs === undefined) return 4;
  if (!Number.isFinite(jobs) || jobs < 1) {
    throw new Error(`Invalid job count '${jobs}'; must be >= 1.`);
  }
  return Math.min(128, Math.floor(jobs));
}

function parseMaybeNumber(token: string | undefined): number | null {
  if (!token) return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed.toUpperCase() === "NA" || trimmed === "-") return null;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseMaybeInt(token: string | undefined): number | null {
  const num = parseMaybeNumber(token);
  return num === null ? null : Math.trunc(num);
}

/**
 * Pure-TS parser for Vivado `report_timing_summary` text output.
 * Extracts `wnsNs`, `tnsNs`, `whsNs`, `thsNs`, `failingEndpoints`, `timingMet`, and `clocks`.
 */
export function parseVivadoTimingReport(text: string): VivadoTimingReport {
  const lines = text.split(/\r?\n/);

  let wnsNs: number | null = null;
  let tnsNs: number | null = null;
  let whsNs: number | null = null;
  let thsNs: number | null = null;
  let wpwsNs: number | null = null;
  let tpwsNs: number | null = null;
  let tnsFailingEndpoints = 0;
  let thsFailingEndpoints = 0;
  let tpwsFailingEndpoints = 0;
  let totalEndpoints: number | null = null;

  const clockMap = new Map<string, VivadoClockSummary>();

  const upsertClock = (name: string, patch: Partial<VivadoClockSummary>): void => {
    const existing = clockMap.get(name) ?? { name };
    clockMap.set(name, { ...existing, ...patch, name });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    // 1. Design Timing Summary header row
    if (trimmed.includes("WNS(ns)") && trimmed.includes("TNS(ns)") && !trimmed.startsWith("Clock")) {
      // Skip dashed separator line(s)
      let dataIdx = i + 1;
      while (dataIdx < lines.length && /^[-\s]+$/.test(lines[dataIdx]!)) {
        dataIdx++;
      }
      const dataLine = lines[dataIdx]?.trim();
      if (dataLine) {
        const cols = dataLine.split(/\s+/);
        if (cols.length >= 4) {
          wnsNs = parseMaybeNumber(cols[0]);
          tnsNs = parseMaybeNumber(cols[1]);
          tnsFailingEndpoints = parseMaybeInt(cols[2]) ?? 0;
          totalEndpoints = parseMaybeInt(cols[3]);
        }
        if (cols.length >= 8) {
          whsNs = parseMaybeNumber(cols[4]);
          thsNs = parseMaybeNumber(cols[5]);
          thsFailingEndpoints = parseMaybeInt(cols[6]) ?? 0;
          if (totalEndpoints === null) {
            totalEndpoints = parseMaybeInt(cols[7]);
          }
        }
        if (cols.length >= 12) {
          wpwsNs = parseMaybeNumber(cols[8]);
          tpwsNs = parseMaybeNumber(cols[9]);
          tpwsFailingEndpoints = parseMaybeInt(cols[10]) ?? 0;
        }
        i = dataIdx;
      }
      continue;
    }

    // 2. Clock Summary table
    if (/^Clock\s+Waveform\(ns\)\s+Period\(ns\)\s+Frequency\(MHz\)/.test(trimmed)) {
      let rowIdx = i + 1;
      while (rowIdx < lines.length && /^[-\s]+$/.test(lines[rowIdx]!)) {
        rowIdx++;
      }
      while (rowIdx < lines.length) {
        const row = lines[rowIdx]!.trim();
        if (!row || row.startsWith("---")) break;
        const m = /^(\S+)\s+(\{[^}]*\})\s+(\S+)\s+(\S+)/.exec(row);
        if (m) {
          const name = m[1]!;
          const waveformNs = m[2]!;
          const periodNs = parseMaybeNumber(m[3]) ?? undefined;
          const frequencyMhz = parseMaybeNumber(m[4]) ?? undefined;
          upsertClock(name, { waveformNs, periodNs, frequencyMhz });
        }
        rowIdx++;
      }
      i = rowIdx;
      continue;
    }

    // 3. Intra Clock Table
    if (/^Clock\s+WNS\(ns\)\s+TNS\(ns\)/.test(trimmed)) {
      let rowIdx = i + 1;
      while (rowIdx < lines.length && /^[-\s]+$/.test(lines[rowIdx]!)) {
        rowIdx++;
      }
      while (rowIdx < lines.length) {
        const row = lines[rowIdx]!.trim();
        if (!row || row.startsWith("---")) break;
        const cols = row.split(/\s+/);
        if (cols.length >= 5) {
          const name = cols[0]!;
          upsertClock(name, {
            wnsNs: parseMaybeNumber(cols[1]) ?? undefined,
            tnsNs: parseMaybeNumber(cols[2]) ?? undefined,
            ...(cols.length >= 9
              ? {
                  whsNs: parseMaybeNumber(cols[5]) ?? undefined,
                  thsNs: parseMaybeNumber(cols[6]) ?? undefined,
                }
              : {}),
          });
        }
        rowIdx++;
      }
      i = rowIdx;
    }
  }

  const failingEndpoints = tnsFailingEndpoints + thsFailingEndpoints + tpwsFailingEndpoints;
  const hasNumericSummary = wnsNs !== null || whsNs !== null || wpwsNs !== null;
  const explicitMet = /All user specified timing constraints are met/i.test(text);
  const explicitNotMet = /Timing constraints are not met/i.test(text);

  let timingMet: boolean;
  if (hasNumericSummary) {
    timingMet =
      !explicitNotMet &&
      (wnsNs === null || wnsNs >= 0) &&
      (whsNs === null || whsNs >= 0) &&
      (wpwsNs === null || wpwsNs >= 0) &&
      failingEndpoints === 0;
  } else {
    timingMet = explicitMet && !explicitNotMet;
  }

  return {
    wnsNs,
    tnsNs,
    whsNs,
    thsNs,
    wpwsNs,
    tpwsNs,
    failingEndpoints,
    tnsFailingEndpoints,
    thsFailingEndpoints,
    tpwsFailingEndpoints,
    totalEndpoints,
    timingMet,
    clocks: Array.from(clockMap.values()),
  };
}

/**
 * Pure-TS parser for Vivado `report_utilization` text output.
 * Extracts `lut`, `ff`, `bram`, `dsp`, and `io` `{ used, available, pct }`.
 */
export function parseVivadoUtilizationReport(text: string): VivadoUtilizationReport {
  const lines = text.split(/\r?\n/);
  const rows: VivadoUtilizationRow[] = [];

  let usedIdx = 1;
  let availIdx = -1;
  let pctIdx = -1;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;

    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((c) => c.trim());
    if (cells.length < 3) continue;

    const firstLower = cells[0]!.toLowerCase();
    if (firstLower === "site type" || firstLower === "ref name" || firstLower === "resource") {
      usedIdx = cells.findIndex((c) => /^used$/i.test(c));
      availIdx = cells.findIndex((c) => /^available$/i.test(c));
      pctIdx = cells.findIndex((c) => /^util%?$/i.test(c) || /^util\s*%$/i.test(c));
      if (usedIdx < 1) usedIdx = 1;
      continue;
    }

    const resolvedAvailIdx = availIdx >= 0 ? availIdx : cells.length - 2;
    const resolvedPctIdx = pctIdx >= 0 ? pctIdx : cells.length - 1;
    if (usedIdx >= cells.length || resolvedAvailIdx >= cells.length || resolvedPctIdx >= cells.length) {
      continue;
    }

    const usedRaw = cells[usedIdx]!;
    const availRaw = cells[resolvedAvailIdx]!;
    const pctRaw = cells[resolvedPctIdx]!;

    if (!/^\d+(?:\.\d+)?$/.test(usedRaw)) continue;
    const used = Number.parseFloat(usedRaw);
    const available = /^\d+(?:\.\d+)?$/.test(availRaw) ? Number.parseFloat(availRaw) : 0;

    let pct: number;
    if (/^<\s*0\.01$/.test(pctRaw)) {
      const computed = available > 0 ? Number(((used / available) * 100).toFixed(4)) : 0;
      pct = used > 0 ? (computed > 0 && computed < 0.01 ? computed : 0.005) : 0;
    } else if (/^\d+(?:\.\d+)?$/.test(pctRaw)) {
      pct = Number.parseFloat(pctRaw);
    } else {
      pct = available > 0 ? Number(((used / available) * 100).toFixed(2)) : 0;
    }

    const siteType = cells[0]!.replace(/\*+$/, "").trim();
    rows.push({ siteType, used, available, pct });
  }

  const pickFirst = (patterns: RegExp[]): VivadoResourceUsage => {
    for (const pat of patterns) {
      const found = rows.find((r) => pat.test(r.siteType));
      if (found) {
        return { used: found.used, available: found.available, pct: found.pct };
      }
    }
    return { used: 0, available: 0, pct: 0 };
  };

  return {
    lut: pickFirst([/^(?:CLB|Slice)\s+LUTs?$/i, /^LUT as Logic$/i, /^LUTs?$/i]),
    ff: pickFirst([/^(?:CLB|Slice)\s+Registers$/i, /^Register as Flip Flop$/i, /^FFs?$/i, /^Flip Flops$/i]),
    bram: pickFirst([/^Block RAM Tile$/i, /^RAMB36\/FIFO$/i, /^BRAMs?$/i]),
    dsp: pickFirst([/^DSPs?$/i, /^DSP48(?:E\d*)?s?$/i, /^DSP Blocks$/i]),
    io: pickFirst([/^Bonded IOBs?$/i, /^(?:User )?I\/?Os?$/i]),
    rows,
  };
}
