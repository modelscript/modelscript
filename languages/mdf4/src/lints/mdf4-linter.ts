// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural linter (`M9651`–`M9660`) for ASAM MDF4 (.mf4, .mdf) documents.
 */

import { Mdf4ErrorCode } from "../errors.js";
import type { Mdf4Document } from "../types.js";

export interface Mdf4Diagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  groupIndex?: number | undefined;
  channelName?: string | undefined;
}

export interface Mdf4LintOptions {
  /** Maximum allowed ratio `max(dt) / median(dt)` before emitting M9659 (default: 3.0). */
  maxJitterRatio?: number | undefined;
}

function computeMedian(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Validates an `Mdf4Document` against rules `M9651`–`M9660`.
 */
export function lintMdf4(doc: Mdf4Document, options?: Mdf4LintOptions): Mdf4Diagnostic[] {
  const diagnostics: Mdf4Diagnostic[] = [];
  const maxJitterRatio = options?.maxJitterRatio ?? 3.0;

  // Report header & structural parse errors (M9651, M9652, M9657)
  let hasHeaderError = false;
  for (const err of doc.parseErrors) {
    if (err.code === "M9651") {
      hasHeaderError = true;
      const def = Mdf4ErrorCode.INVALID_HEADER;
      diagnostics.push({
        code: def.code,
        rule: def.rule,
        severity: def.severity,
        message: err.message,
      });
    } else if (err.code === "M9652") {
      const def = Mdf4ErrorCode.TRUNCATED_OR_INVALID_LINK;
      diagnostics.push({
        code: def.code,
        rule: def.rule,
        severity: def.severity,
        message: err.message,
      });
    } else if (err.code === "M9657") {
      const def = Mdf4ErrorCode.INVALID_CONVERSION_BLOCK;
      diagnostics.push({
        code: def.code,
        rule: def.rule,
        severity: def.severity,
        message: err.message,
      });
    }
  }

  // Also check in-memory header fields if constructed programmatically without parseErrors
  if (!hasHeaderError && (doc.header.idFile !== "MDF     " || doc.header.versionNumber < 400)) {
    const def = Mdf4ErrorCode.INVALID_HEADER;
    diagnostics.push({
      code: def.code,
      rule: def.rule,
      severity: def.severity,
      message: def.message(`idFile='${doc.header.idFile}', version=${doc.header.versionNumber}`),
    });
  }

  let cgGlobalIdx = 0;
  for (const dg of doc.dataGroups) {
    for (const cg of dg.channelGroups) {
      const groupLabel = cg.name ?? `CG_${cgGlobalIdx}`;
      cgGlobalIdx++;

      // M9660: empty channel group (0 samples)
      if (cg.cycleCount === 0) {
        const def = Mdf4ErrorCode.EMPTY_CHANNEL_GROUP;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(groupLabel),
          groupIndex: cgGlobalIdx - 1,
        });
      }

      // M9653: missing master time channel
      const masterCh = cg.channels.find((c) => c.channelType === "master" || c.channelType === "virtual_master");
      if (cg.channels.length > 0 && !masterCh) {
        const def = Mdf4ErrorCode.MISSING_MASTER_CHANNEL;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(groupLabel),
          groupIndex: cgGlobalIdx - 1,
        });
      }

      const seenNames = new Set<string>();
      const recordBits = cg.dataBytes * 8;

      for (const ch of cg.channels) {
        // M9655: duplicate channel name within same channel group
        if (seenNames.has(ch.name)) {
          const def = Mdf4ErrorCode.DUPLICATE_CHANNEL_NAME;
          diagnostics.push({
            code: def.code,
            rule: def.rule,
            severity: def.severity,
            message: def.message(ch.name, groupLabel),
            groupIndex: cgGlobalIdx - 1,
            channelName: ch.name,
          });
        } else {
          seenNames.add(ch.name);
        }

        // M9656: invalid bit count or bit offset exceeding record byte size
        if (ch.channelType !== "virtual_master") {
          const endBit = (ch.byteOffset ?? 0) * 8 + ch.bitOffset + ch.bitCount;
          if (ch.bitCount <= 0 || ch.bitOffset < 0 || ch.bitOffset > 7 || (recordBits > 0 && endBit > recordBits)) {
            const def = Mdf4ErrorCode.INVALID_BIT_LAYOUT;
            diagnostics.push({
              code: def.code,
              rule: def.rule,
              severity: def.severity,
              message: def.message(
                ch.name,
                `byteOffset=${ch.byteOffset ?? 0}, bitOffset=${ch.bitOffset}, bitCount=${ch.bitCount}, recordBits=${recordBits}`,
              ),
              groupIndex: cgGlobalIdx - 1,
              channelName: ch.name,
            });
          }
        }

        // M9657: invalid conversion block
        if (ch.conversionInvalid) {
          const def = Mdf4ErrorCode.INVALID_CONVERSION_BLOCK;
          diagnostics.push({
            code: def.code,
            rule: def.rule,
            severity: def.severity,
            message: def.message(ch.name, ch.conversionErrorDetail ?? "malformed conversion block"),
            groupIndex: cgGlobalIdx - 1,
            channelName: ch.name,
          });
        } else if (ch.conversion.kind === "linear" && ch.conversion.coefficients.length < 2) {
          const def = Mdf4ErrorCode.INVALID_CONVERSION_BLOCK;
          diagnostics.push({
            code: def.code,
            rule: def.rule,
            severity: def.severity,
            message: def.message(ch.name, "linear conversion requires 2 coefficients [P1, P2]"),
            groupIndex: cgGlobalIdx - 1,
            channelName: ch.name,
          });
        } else if (ch.conversion.kind === "rational" && ch.conversion.coefficients.length < 6) {
          const def = Mdf4ErrorCode.INVALID_CONVERSION_BLOCK;
          diagnostics.push({
            code: def.code,
            rule: def.rule,
            severity: def.severity,
            message: def.message(ch.name, "rational conversion requires 6 coefficients [P1..P6]"),
            groupIndex: cgGlobalIdx - 1,
            channelName: ch.name,
          });
        }

        // M9658: NaN/Inf sample detected in channel data
        const values = ch.data?.values;
        if (values) {
          for (let i = 0; i < values.length; i++) {
            const v = values[i]!;
            if (!Number.isFinite(v)) {
              const def = Mdf4ErrorCode.NON_FINITE_SAMPLE;
              diagnostics.push({
                code: def.code,
                rule: def.rule,
                severity: def.severity,
                message: def.message(ch.name, i, v),
                groupIndex: cgGlobalIdx - 1,
                channelName: ch.name,
              });
              break;
            }
          }
        }
      }

      // M9654 & M9659: master time channel monotonicity and sampling jitter
      const times = masterCh?.data?.values;
      if (times && times.length >= 2) {
        let monotonicBroken = false;
        const dts: number[] = [];
        for (let i = 1; i < times.length; i++) {
          const tPrev = times[i - 1]!;
          const tCurr = times[i]!;
          if (!Number.isFinite(tCurr) || !Number.isFinite(tPrev)) continue;
          const dt = tCurr - tPrev;
          if (dt < 0 && !monotonicBroken) {
            monotonicBroken = true;
            const def = Mdf4ErrorCode.NON_MONOTONIC_TIME;
            diagnostics.push({
              code: def.code,
              rule: def.rule,
              severity: def.severity,
              message: def.message(masterCh.name, i, tCurr, tPrev),
              groupIndex: cgGlobalIdx - 1,
              channelName: masterCh.name,
            });
          } else if (dt > 0) {
            dts.push(dt);
          }
        }

        if (dts.length >= 2) {
          const sorted = [...dts].sort((a, b) => a - b);
          const medianDt = computeMedian(sorted);
          const maxDt = sorted[sorted.length - 1]!;
          if (medianDt > 0) {
            const ratio = maxDt / medianDt;
            if (ratio > maxJitterRatio) {
              const def = Mdf4ErrorCode.EXCESSIVE_SAMPLING_JITTER;
              diagnostics.push({
                code: def.code,
                rule: def.rule,
                severity: def.severity,
                message: def.message(masterCh.name, ratio, maxJitterRatio),
                groupIndex: cgGlobalIdx - 1,
                channelName: masterCh.name,
              });
            }
          }
        }
      }
    }
  }

  return diagnostics;
}
