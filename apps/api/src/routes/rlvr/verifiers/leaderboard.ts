// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR leaderboard validation, JSONL persistence, and deterministic ranking helpers.
 */

import fs from "node:fs";
import path from "node:path";
import type { RlvrLeaderboardEntry } from "../../../services/rlvr-store.js";
import { isRecord } from "../rlvr-certificates.js";

export function isValidLeaderboardEntry(val: unknown): val is RlvrLeaderboardEntry {
  if (!isRecord(val)) return false;
  if (typeof val["envId"] !== "string" || val["envId"].trim().length === 0) return false;
  if (typeof val["modelId"] !== "string" || val["modelId"].trim().length === 0) return false;
  if (typeof val["seed"] !== "number" || !Number.isFinite(val["seed"])) return false;
  if (typeof val["turns"] !== "number" || !Number.isFinite(val["turns"])) return false;
  if (typeof val["reward"] !== "number" || !Number.isFinite(val["reward"])) return false;
  if (typeof val["hardPass"] !== "boolean") return false;
  if (typeof val["certified"] !== "boolean") return false;
  if (typeof val["timestampMs"] !== "number" || !Number.isFinite(val["timestampMs"])) return false;
  const cert = val["certificate"];
  if (!isRecord(cert)) return false;
  if (typeof cert["certificateId"] !== "string" || cert["certificateId"].trim().length === 0) return false;
  if (typeof cert["verdictSha256"] !== "string") return false;
  if (typeof cert["manifestSha256"] !== "string") return false;
  if (typeof cert["timestampMs"] !== "number" || !Number.isFinite(cert["timestampMs"])) return false;
  return true;
}

export function loadLeaderboardJsonl(filePath: string): RlvrLeaderboardEntry[] {
  if (!fs.existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }
  const entries: RlvrLeaderboardEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidLeaderboardEntry(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Safely skip malformed NDJSON lines
    }
  }
  return entries;
}

export function appendLeaderboardJsonl(filePath: string, entry: RlvrLeaderboardEntry): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf-8");
  } catch {
    // Do not fail HTTP response on append-log write error
  }
}

export function sortLeaderboardEntries(entries: RlvrLeaderboardEntry[]): RlvrLeaderboardEntry[] {
  return [...entries].sort((a, b) => {
    if (a.hardPass !== b.hardPass) return a.hardPass ? -1 : 1;
    if (b.reward !== a.reward) return b.reward - a.reward;
    if (a.turns !== b.turns) return a.turns - b.turns;
    return a.timestampMs - b.timestampMs;
  });
}
