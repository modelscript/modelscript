// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  TapeoutIncrementalSession,
  type TapeoutIncrementalStats,
  type TapeoutSessionResult,
  type TapeoutSessionRunOptions,
} from "@modelscript/eda/incremental";
import type { LspContext } from "../lsp-context.js";

export interface EdaIncrementalTapeoutParams extends TapeoutSessionRunOptions {
  sessionId: string;
  includeGdsBase64?: boolean | undefined;
}

export interface EdaIncrementalTapeoutSummary {
  sessionId: string;
  moduleName: string;
  mode: TapeoutIncrementalStats["lastMode"];
  elapsedMs: number;
  changedCellRatio: number | undefined;
  gateCount: number;
  lecEquivalent: boolean | null;
  drcCount: number;
  wnsNs: number;
  tnsNs: number;
  maxFreqMHz: number;
  gdsBytesLength: number;
  diagnostics: Array<unknown>;
  stats: TapeoutIncrementalStats;
  gdsBase64?: string | undefined;
}

export interface EdaTapeoutSessionStatsResponse {
  sessionId: string;
  active: boolean;
  engineStats: ReturnType<TapeoutIncrementalSession["getEngineStats"]> | null;
  lastStats: TapeoutIncrementalStats | null;
  runCount: number;
}

interface ManagedSessionEntry {
  session: TapeoutIncrementalSession;
  lastStats: TapeoutIncrementalStats | null;
  runCount: number;
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

/**
 * Manages an LRU cache (default max 16) of stateful `TapeoutIncrementalSession`
 * instances keyed by `sessionId` for LSP and MCP incremental EDA workflows.
 */
export class EdaIncrementalWorkspaceManager {
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, ManagedSessionEntry>();

  constructor(maxSessions = 16) {
    this.maxSessions = Math.max(1, maxSessions);
  }

  public get sessionCount(): number {
    return this.sessions.size;
  }

  public run(params: EdaIncrementalTapeoutParams): TapeoutSessionResult {
    const { sessionId, includeGdsBase64: _incGds, ...runOptions } = params;
    let entry = this.sessions.get(sessionId);
    if (entry) {
      // Refresh LRU position
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, entry);
    } else {
      if (this.sessions.size >= this.maxSessions) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = this.sessions.get(oldestKey);
          this.sessions.delete(oldestKey);
          evicted?.session.dispose();
        }
      }
      entry = {
        session: new TapeoutIncrementalSession(),
        lastStats: null,
        runCount: 0,
      };
      this.sessions.set(sessionId, entry);
    }

    const result = entry.session.run(runOptions);
    entry.lastStats = result.stats;
    entry.runCount += 1;
    return result;
  }

  public getStats(sessionId: string): EdaTapeoutSessionStatsResponse {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return {
        sessionId,
        active: false,
        engineStats: null,
        lastStats: null,
        runCount: 0,
      };
    }
    return {
      sessionId,
      active: true,
      engineStats: entry.session.getEngineStats(),
      lastStats: entry.lastStats,
      runCount: entry.runCount,
    };
  }

  public reset(sessionId?: string): number {
    if (sessionId !== undefined) {
      const entry = this.sessions.get(sessionId);
      if (!entry) return 0;
      this.sessions.delete(sessionId);
      entry.session.dispose();
      return 1;
    }
    const count = this.sessions.size;
    for (const entry of this.sessions.values()) {
      entry.session.dispose();
    }
    this.sessions.clear();
    return count;
  }

  public disposeAll(): void {
    this.reset();
  }
}

export function summarizeTapeoutSessionResult(
  sessionId: string,
  res: TapeoutSessionResult,
  includeGdsBase64 = false,
): EdaIncrementalTapeoutSummary {
  const drcErrs = res.tapeout.drcDiagnostics.filter((d) => d.severity === "error").length;
  const diagnostics = [...res.tapeout.synthesisDiagnostics, ...res.tapeout.drcDiagnostics];
  const summary: EdaIncrementalTapeoutSummary = {
    sessionId,
    moduleName: res.tapeout.moduleName,
    mode: res.stats.lastMode,
    elapsedMs: res.stats.elapsedMs,
    changedCellRatio: res.stats.changedCellRatio,
    gateCount: res.tapeout.netlist.gateCount,
    lecEquivalent: res.tapeout.lec ? res.tapeout.lec.equivalent : null,
    drcCount: drcErrs,
    wnsNs: res.sta.wnsNs,
    tnsNs: res.sta.tnsNs,
    maxFreqMHz: res.sta.maxFreqMHz,
    gdsBytesLength: res.tapeout.gdsBytes.byteLength,
    diagnostics,
    stats: res.stats,
  };
  if (includeGdsBase64) {
    summary.gdsBase64 = uint8ToBase64(res.tapeout.gdsBytes);
  }
  return summary;
}

const defaultWorkspaceManager = new EdaIncrementalWorkspaceManager();

/**
 * Registers incremental RTL-to-GDSII EDA tapeout JSON-RPC endpoints on the LSP connection:
 * - `modelscript/eda/tapeoutIncremental`
 * - `modelscript/eda/tapeoutStats`
 * - `modelscript/eda/tapeoutReset`
 */
export function registerEdaTapeoutEndpoints(
  context: LspContext,
  manager: EdaIncrementalWorkspaceManager = defaultWorkspaceManager,
): void {
  context.connection.onRequest(
    "modelscript/eda/tapeoutIncremental",
    (params: EdaIncrementalTapeoutParams): EdaIncrementalTapeoutSummary => {
      const res = manager.run(params);
      return summarizeTapeoutSessionResult(params.sessionId, res, params.includeGdsBase64 === true);
    },
  );

  context.connection.onRequest(
    "modelscript/eda/tapeoutStats",
    (params: { sessionId: string }): EdaTapeoutSessionStatsResponse => manager.getStats(params.sessionId),
  );

  context.connection.onRequest(
    "modelscript/eda/tapeoutReset",
    (params?: { sessionId?: string | undefined }): { resetCount: number } => ({
      resetCount: manager.reset(params?.sessionId),
    }),
  );
}
