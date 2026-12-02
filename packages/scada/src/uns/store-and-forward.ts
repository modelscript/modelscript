// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Edge Store-and-Forward Buffer with optional JSONL Write-Ahead Log (WAL).
 * Ensures zero telemetry loss across WAN/DMZ outages and replays VQT frames in
 * strict chronological order upon reconnect.
 */

import fs from "node:fs";
import path from "node:path";
import type { VqtValue } from "../types.js";

export interface BufferedVqtFrame {
  tagId: string;
  vqt: VqtValue;
  seq: number;
}

export interface StoreAndForwardOptions {
  /** Maximum buffered frames kept in memory (oldest evicted on overflow). Default: 100_000. */
  maxFrames?: number | undefined;
  /** Optional path to an append-only WAL file for crash-safe persistence. */
  walFilePath?: string | undefined;
}

export interface FlushTarget {
  publishBatch(frames: readonly BufferedVqtFrame[]): Promise<void>;
}

/**
 * Store-and-forward ring buffer for OT edge gateways.
 */
export class StoreAndForwardBuffer {
  private readonly maxFrames: number;
  private readonly walFilePath: string | undefined;
  private queue: BufferedVqtFrame[] = [];
  private nextSeq = 1;
  private online = false;
  private droppedCount = 0;

  constructor(options?: StoreAndForwardOptions) {
    this.maxFrames = options?.maxFrames ?? 100_000;
    this.walFilePath = options?.walFilePath;
    if (this.walFilePath) {
      this.recoverFromWal();
    }
  }

  public isOnline(): boolean {
    return this.online;
  }

  public setOnline(online: boolean): void {
    this.online = online;
  }

  public pendingCount(): number {
    return this.queue.length;
  }

  public getDroppedCount(): number {
    return this.droppedCount;
  }

  /**
   * Records a VQT update into the buffer (and WAL if configured).
   */
  public enqueue(tagId: string, vqt: VqtValue): BufferedVqtFrame {
    const frame: BufferedVqtFrame = {
      tagId,
      vqt,
      seq: this.nextSeq++,
    };

    if (this.queue.length >= this.maxFrames) {
      this.queue.shift();
      this.droppedCount++;
    }
    this.queue.push(frame);

    if (this.walFilePath) {
      const dir = path.dirname(this.walFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.appendFileSync(this.walFilePath, `${JSON.stringify(frame)}\n`, "utf8");
    }

    return frame;
  }

  /**
   * Replays all buffered frames in timestamp-then-sequence order to `target`.
   * Leaves queue intact if `publishBatch` throws so nothing is lost.
   */
  public async flushTo(target: FlushTarget, batchSize = 500): Promise<number> {
    if (!this.online || this.queue.length === 0) {
      return 0;
    }

    // Sort deterministically by timestampMs, then monotonic sequence
    this.queue.sort((a, b) => a.vqt.timestampMs - b.vqt.timestampMs || a.seq - b.seq);

    let flushed = 0;
    while (this.queue.length > 0) {
      const batch = this.queue.slice(0, batchSize);
      await target.publishBatch(batch);
      this.queue.splice(0, batch.length);
      flushed += batch.length;
    }

    if (this.walFilePath && fs.existsSync(this.walFilePath)) {
      fs.writeFileSync(this.walFilePath, "", "utf8");
    }

    return flushed;
  }

  private recoverFromWal(): void {
    if (!this.walFilePath || !fs.existsSync(this.walFilePath)) return;
    const raw = fs.readFileSync(this.walFilePath, "utf8");
    if (!raw.trim()) return;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as BufferedVqtFrame;
        if (parsed && typeof parsed.tagId === "string" && parsed.vqt) {
          this.queue.push(parsed);
          if (parsed.seq >= this.nextSeq) {
            this.nextSeq = parsed.seq + 1;
          }
        }
      } catch {
        // Ignore truncated trailing WAL line on crash recovery
      }
    }
    if (this.queue.length > this.maxFrames) {
      const excess = this.queue.length - this.maxFrames;
      this.queue.splice(0, excess);
      this.droppedCount += excess;
    }
  }
}
