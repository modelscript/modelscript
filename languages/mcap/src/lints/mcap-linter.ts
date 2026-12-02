// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural linter (`M9701`–`M9710`) for MCAP / ROS 2 bag recordings (.mcap).
 */

import { McapErrorCode } from "../errors.js";
import { collectNonFiniteFields, decodeMcapMessagePayload } from "../parser/cdr-codec.js";
import type { McapDocument, McapMessage } from "../types.js";

export interface McapDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  channelId?: number | undefined;
  topic?: string | undefined;
  messageIndex?: number | undefined;
}

export interface McapLintOptions {
  /** Maximum allowed `|logTime - publishTime|` in nanoseconds before M9707 (default: `1_000_000_000n`). */
  maxClockSkewNs?: bigint | undefined;
  /** Maximum allowed sequence step delta before M9708 (default: `1`). */
  maxSequenceGap?: number | undefined;
  /** Maximum allowed `max(dt) / median(dt)` sampling gap ratio before M9708 (default: `5.0`). */
  maxSamplingGapRatio?: number | undefined;
}

function computeMedian(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Validates an `McapDocument` against rules `M9701`–`M9710`.
 */
export function lintMcap(doc: McapDocument, options?: McapLintOptions): McapDiagnostic[] {
  const diagnostics: McapDiagnostic[] = [];
  const maxClockSkewNs = options?.maxClockSkewNs ?? 1_000_000_000n;
  const maxSequenceGap = options?.maxSequenceGap ?? 1;
  const maxSamplingGapRatio = options?.maxSamplingGapRatio ?? 5.0;

  let reportedUnsupportedChunk = false;
  for (const err of doc.parseErrors) {
    if (err.code === McapErrorCode.INVALID_MAGIC.code) {
      diagnostics.push({
        code: McapErrorCode.INVALID_MAGIC.code,
        rule: McapErrorCode.INVALID_MAGIC.rule,
        severity: McapErrorCode.INVALID_MAGIC.severity,
        message: err.message,
      });
    } else if (err.code === McapErrorCode.TRUNCATED_RECORD.code) {
      diagnostics.push({
        code: McapErrorCode.TRUNCATED_RECORD.code,
        rule: McapErrorCode.TRUNCATED_RECORD.rule,
        severity: McapErrorCode.TRUNCATED_RECORD.severity,
        message: err.message,
      });
    } else if (err.code === McapErrorCode.UNSUPPORTED_COMPRESSION.code) {
      reportedUnsupportedChunk = true;
      diagnostics.push({
        code: McapErrorCode.UNSUPPORTED_COMPRESSION.code,
        rule: McapErrorCode.UNSUPPORTED_COMPRESSION.rule,
        severity: McapErrorCode.UNSUPPORTED_COMPRESSION.severity,
        message: err.message,
      });
    }
  }

  // M9703: programmatic chunks with unsupported compression
  if (!reportedUnsupportedChunk) {
    for (const chunk of doc.chunks) {
      const norm = chunk.compression.trim().toLowerCase();
      if (norm !== "" && norm !== "zlib" && norm !== "gzip") {
        diagnostics.push({
          code: McapErrorCode.UNSUPPORTED_COMPRESSION.code,
          rule: McapErrorCode.UNSUPPORTED_COMPRESSION.rule,
          severity: McapErrorCode.UNSUPPORTED_COMPRESSION.severity,
          message: McapErrorCode.UNSUPPORTED_COMPRESSION.message(chunk.compression),
        });
      }
    }
  }

  // M9705: channel references unknown schema ID
  for (const ch of doc.channels.values()) {
    if (ch.schemaId !== 0 && !doc.schemas.has(ch.schemaId)) {
      diagnostics.push({
        code: McapErrorCode.UNKNOWN_SCHEMA.code,
        rule: McapErrorCode.UNKNOWN_SCHEMA.rule,
        severity: McapErrorCode.UNKNOWN_SCHEMA.severity,
        message: McapErrorCode.UNKNOWN_SCHEMA.message(ch.id, ch.topic, ch.schemaId),
        channelId: ch.id,
        topic: ch.topic,
      });
    }
  }

  // M9710: empty recording (0 messages)
  if (doc.messages.length === 0) {
    diagnostics.push({
      code: McapErrorCode.EMPTY_RECORDING.code,
      rule: McapErrorCode.EMPTY_RECORDING.rule,
      severity: McapErrorCode.EMPTY_RECORDING.severity,
      message: McapErrorCode.EMPTY_RECORDING.message(),
    });
    return diagnostics;
  }

  const perChannelMsgs = new Map<number, Array<{ msg: McapMessage; index: number }>>();

  for (let i = 0; i < doc.messages.length; i++) {
    const msg = doc.messages[i]!;
    const ch = doc.channels.get(msg.channelId);

    // M9704: message references unknown channel ID
    if (!ch) {
      diagnostics.push({
        code: McapErrorCode.UNKNOWN_CHANNEL.code,
        rule: McapErrorCode.UNKNOWN_CHANNEL.rule,
        severity: McapErrorCode.UNKNOWN_CHANNEL.severity,
        message: McapErrorCode.UNKNOWN_CHANNEL.message(msg.channelId, i),
        channelId: msg.channelId,
        messageIndex: i,
      });
      continue;
    }

    let list = perChannelMsgs.get(ch.id);
    if (!list) {
      list = [];
      perChannelMsgs.set(ch.id, list);
    }
    list.push({ msg, index: i });

    // M9707: excessive clock skew between logTime and publishTime
    const skew = msg.logTime >= msg.publishTime ? msg.logTime - msg.publishTime : msg.publishTime - msg.logTime;
    if (skew > maxClockSkewNs) {
      diagnostics.push({
        code: McapErrorCode.EXCESSIVE_CLOCK_SKEW.code,
        rule: McapErrorCode.EXCESSIVE_CLOCK_SKEW.rule,
        severity: McapErrorCode.EXCESSIVE_CLOCK_SKEW.severity,
        message: McapErrorCode.EXCESSIVE_CLOCK_SKEW.message(ch.topic, i, skew, maxClockSkewNs),
        channelId: ch.id,
        topic: ch.topic,
        messageIndex: i,
      });
    }

    // M9709: NaN/Inf numeric field in decoded ROS 2 CDR / JSON payload
    const schema = ch.schemaId !== 0 ? doc.schemas.get(ch.schemaId) : undefined;
    try {
      const decoded = decodeMcapMessagePayload(schema?.name ?? "", ch.messageEncoding, msg.data);
      if (decoded !== null && decoded !== undefined) {
        const badFields = collectNonFiniteFields(decoded);
        if (badFields.length > 0) {
          const first = badFields[0]!;
          diagnostics.push({
            code: McapErrorCode.NON_FINITE_FIELD.code,
            rule: McapErrorCode.NON_FINITE_FIELD.rule,
            severity: McapErrorCode.NON_FINITE_FIELD.severity,
            message: McapErrorCode.NON_FINITE_FIELD.message(ch.topic, i, first.path, first.value),
            channelId: ch.id,
            topic: ch.topic,
            messageIndex: i,
          });
        }
      }
    } catch {
      // Malformed payload is ignored for M9709 unless explicitly non-finite
    }
  }

  for (const [chId, entries] of perChannelMsgs.entries()) {
    const ch = doc.channels.get(chId)!;
    let monotonicBroken = false;
    let sequenceGapReported = false;
    const dts: Array<{ dt: number; msgIndex: number }> = [];

    for (let k = 1; k < entries.length; k++) {
      const prev = entries[k - 1]!;
      const curr = entries[k]!;

      // M9706: non-monotonic logTime within a channel
      if (curr.msg.logTime < prev.msg.logTime) {
        if (!monotonicBroken) {
          monotonicBroken = true;
          diagnostics.push({
            code: McapErrorCode.NON_MONOTONIC_LOG_TIME.code,
            rule: McapErrorCode.NON_MONOTONIC_LOG_TIME.rule,
            severity: McapErrorCode.NON_MONOTONIC_LOG_TIME.severity,
            message: McapErrorCode.NON_MONOTONIC_LOG_TIME.message(
              ch.topic,
              curr.index,
              curr.msg.logTime,
              prev.msg.logTime,
            ),
            channelId: chId,
            topic: ch.topic,
            messageIndex: curr.index,
          });
        }
      } else {
        const dt = Number(curr.msg.logTime - prev.msg.logTime);
        if (dt > 0) {
          dts.push({ dt, msgIndex: curr.index });
        }
      }

      // M9708 (part A): message sequence gap
      if (!sequenceGapReported && (curr.msg.sequence > 0 || prev.msg.sequence > 0)) {
        const seqDelta = curr.msg.sequence - prev.msg.sequence;
        if (seqDelta > maxSequenceGap) {
          sequenceGapReported = true;
          diagnostics.push({
            code: McapErrorCode.SEQUENCE_DROPOUT_GAP.code,
            rule: McapErrorCode.SEQUENCE_DROPOUT_GAP.rule,
            severity: McapErrorCode.SEQUENCE_DROPOUT_GAP.severity,
            message: McapErrorCode.SEQUENCE_DROPOUT_GAP.message(
              ch.topic,
              curr.index,
              `sequence jumped from ${prev.msg.sequence} to ${curr.msg.sequence} (delta=${seqDelta} > ${maxSequenceGap})`,
            ),
            channelId: chId,
            topic: ch.topic,
            messageIndex: curr.index,
          });
        }
      }
    }

    // M9708 (part B): sampling interval dropout ratio
    if (!sequenceGapReported && dts.length >= 2) {
      const sorted = dts.map((d) => d.dt).sort((a, b) => a - b);
      const medianDt = computeMedian(sorted);
      if (medianDt > 0) {
        let worst = dts[0]!;
        for (const item of dts) {
          if (item.dt > worst.dt) worst = item;
        }
        const ratio = worst.dt / medianDt;
        if (ratio > maxSamplingGapRatio) {
          diagnostics.push({
            code: McapErrorCode.SEQUENCE_DROPOUT_GAP.code,
            rule: McapErrorCode.SEQUENCE_DROPOUT_GAP.rule,
            severity: McapErrorCode.SEQUENCE_DROPOUT_GAP.severity,
            message: McapErrorCode.SEQUENCE_DROPOUT_GAP.message(
              ch.topic,
              worst.msgIndex,
              `sampling interval ratio ${ratio.toFixed(2)}x exceeds threshold ${maxSamplingGapRatio}x`,
            ),
            channelId: chId,
            topic: ch.topic,
            messageIndex: worst.msgIndex,
          });
        }
      }
    }
  }

  return diagnostics;
}
