// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural linter (`M9601`–`M9610`) for Vector CAN / CAN-FD DBC documents.
 */

import { CanDbcErrorCode } from "../errors.js";
import { getSignalBitPositions } from "../parser/dbc-parser.js";
import type { DbcDocument, DbcMessage } from "../types.js";

export interface DbcDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line?: number | undefined;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  messageId?: number | undefined;
  signalName?: string | undefined;
}

interface DbcSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findDbcSpan(
  lines: string[] | null,
  line1Based: number | undefined,
  ...patterns: Array<RegExp | string>
): DbcSpan {
  const safeLine = Math.max(1, line1Based ?? 1);
  if (!lines || safeLine > lines.length) {
    const firstStr = patterns.find((p): p is string => typeof p === "string" && p.length > 0);
    return {
      line: safeLine,
      column: 1,
      endLine: safeLine,
      endColumn: firstStr ? 1 + firstStr.length : 2,
    };
  }
  const raw = lines[safeLine - 1] ?? "";
  for (const pat of patterns) {
    if (!pat) continue;
    const re =
      typeof pat === "string"
        ? new RegExp(
            `(?<!\\S)${pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\S)|${pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
          )
        : pat;
    const m = re.exec(raw);
    if (m && m.index !== undefined && m[0].length > 0) {
      const col = m.index + 1;
      return {
        line: safeLine,
        column: col,
        endLine: safeLine,
        endColumn: col + m[0].length,
      };
    }
  }
  const trimmed = raw.trim();
  const lead = raw.search(/\S/);
  if (lead >= 0 && trimmed.length > 0) {
    const col = lead + 1;
    return {
      line: safeLine,
      column: col,
      endLine: safeLine,
      endColumn: col + trimmed.length,
    };
  }
  return {
    line: safeLine,
    column: 1,
    endLine: safeLine,
    endColumn: Math.max(2, raw.trimEnd().length + 1),
  };
}

function findFirstNonEmptyDbcLine(lines: string[] | null, preferredPrefix?: RegExp): number {
  if (!lines) return 1;
  if (preferredPrefix) {
    for (let i = 0; i < lines.length; i++) {
      if (preferredPrefix.test((lines[i] ?? "").trim())) return i + 1;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim().length > 0) return i + 1;
  }
  return 1;
}

export interface DbcLintOptions {
  baudrate?: number | undefined;
  defaultCycleTimeMs?: number | undefined;
  maxBusUtilizationPct?: number | undefined;
}

export interface CanBusUtilizationResult {
  baudrate: number;
  totalBitsPerSec: number;
  utilizationPct: number;
}

function getMessageCycleTimeMs(doc: DbcDocument, msg: DbcMessage, defaultCycleTimeMs: number): number {
  const attr = doc.attributes.find(
    (a) =>
      a.objectType === "BO_" &&
      a.messageId === msg.id &&
      (a.isExtended === undefined || a.isExtended === msg.isExtended) &&
      (a.name === "GenMsgCycleTime" || a.name === "GenMsgCycleTimeFast"),
  );
  if (attr && typeof attr.value === "number" && attr.value > 0) {
    return attr.value;
  }
  const attrDef = doc.attributeDefs.find(
    (d) => d.objectType === "BO_" && (d.name === "GenMsgCycleTime" || d.name === "GenMsgCycleTimeFast"),
  );
  if (attrDef && typeof attrDef.defaultValue === "number" && attrDef.defaultValue > 0) {
    return attrDef.defaultValue;
  }
  return defaultCycleTimeMs;
}

/**
 * Estimates aggregate CAN / CAN-FD bus utilization percentage across all messages in `doc`.
 */
export function computeCanBusUtilization(doc: DbcDocument, options?: DbcLintOptions): CanBusUtilizationResult {
  const baudrate =
    options?.baudrate && options.baudrate > 0 ? options.baudrate : doc.baudrate > 0 ? doc.baudrate : 500_000;
  const defaultCycleTimeMs = options?.defaultCycleTimeMs ?? 10;

  let totalBitsPerSec = 0;
  for (const msg of doc.messages) {
    const dlc = Math.max(0, Math.min(64, msg.dlc));
    const cycleMs = getMessageCycleTimeMs(doc, msg, defaultCycleTimeMs);
    if (cycleMs <= 0) continue;
    // Standard CAN 2.0 frame overhead = 47 bits (11-bit) or 67 bits (29-bit), plus ~20% worst-case bit stuffing
    const baseHeaderBits = msg.isExtended ? 67 : 47;
    const rawBits = baseHeaderBits + dlc * 8;
    const stuffedBits = Math.ceil(rawBits * 1.15);
    const freqHz = 1000 / cycleMs;
    totalBitsPerSec += stuffedBits * freqHz;
  }

  const utilizationPct = baudrate > 0 ? (totalBitsPerSec / baudrate) * 100 : 0;
  return { baudrate, totalBitsPerSec, utilizationPct };
}

/**
 * Runs all CAN-DBC diagnostic checks (`M9601`–`M9612`) on a parsed `DbcDocument`.
 */
export function lintDbc(doc: DbcDocument, options?: DbcLintOptions): DbcDiagnostic[] {
  const diagnostics: DbcDiagnostic[] = [];
  const lines = doc.rawText !== undefined ? doc.rawText.split(/\r?\n/) : null;

  const declaredNodes = new Set(doc.nodes.map((n) => n.name));
  const seenMessageIds = new Set<string>();

  for (const msg of doc.messages) {
    const idKey = `${msg.isExtended ? "ext" : "std"}:${msg.id}`;
    const idHex = `0x${msg.id.toString(16).toUpperCase()}`;

    // M9601: duplicate message ID
    if (seenMessageIds.has(idKey)) {
      const def = CanDbcErrorCode.DUPLICATE_MESSAGE_ID;
      diagnostics.push({
        code: def.code,
        rule: def.rule,
        severity: def.severity,
        message: def.message(idHex, msg.name),
        ...findDbcSpan(lines, msg.line, String(msg.rawId ?? msg.id), msg.name),
        messageId: msg.id,
      });
    } else {
      seenMessageIds.add(idKey);
    }

    // M9604: invalid DLC value (< 0 or > 64)
    if (!Number.isInteger(msg.dlc) || msg.dlc < 0 || msg.dlc > 64) {
      const def = CanDbcErrorCode.INVALID_DLC;
      diagnostics.push({
        code: def.code,
        rule: def.rule,
        severity: def.severity,
        message: def.message(msg.name, msg.dlc),
        ...findDbcSpan(lines, msg.line, new RegExp(`:\\s*(${msg.dlc})\\b`), String(msg.dlc)),
        messageId: msg.id,
      });
    }

    // M9605: unknown transmitter ECU node
    if (msg.transmitter && msg.transmitter !== "Vector__XXX" && !declaredNodes.has(msg.transmitter)) {
      const def = CanDbcErrorCode.UNKNOWN_ECU_NODE;
      diagnostics.push({
        code: def.code,
        rule: def.rule,
        severity: def.severity,
        message: def.message(msg.transmitter, "transmitter", msg.name),
        ...findDbcSpan(lines, msg.line, msg.transmitter),
        messageId: msg.id,
      });
    }

    const hasMuxSwitch = msg.signals.some((s) => s.muxIndicator === "M");
    const seenSignalNames = new Set<string>();
    const maxBits = msg.dlc >= 0 ? msg.dlc * 8 : 0;

    // Bit occupancy maps for overlap detection (M9602):
    // - commonBits: bits occupied by unmultiplexed signals and mux switch ("M")
    // - muxBranchBits: bits occupied by each mux branch m<N>
    const commonBits = new Map<number, string>();
    const muxBranchBits = new Map<number, Map<number, string>>();

    for (const sig of msg.signals) {
      const sigLine = sig.line ?? msg.line;
      // M9608: duplicate signal name in same message
      if (seenSignalNames.has(sig.name)) {
        const def = CanDbcErrorCode.DUPLICATE_SIGNAL_NAME;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(sig.name, msg.name),
          ...findDbcSpan(lines, sigLine, sig.name),
          messageId: msg.id,
          signalName: sig.name,
        });
      } else {
        seenSignalNames.add(sig.name);
      }

      // M9607: invalid scaling factor or bit length
      if (!Number.isFinite(sig.factor) || sig.factor === 0) {
        const def = CanDbcErrorCode.INVALID_SCALING_OR_BIT_LENGTH;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(sig.name, msg.name, `factor=${sig.factor} must be finite and non-zero`),
          ...findDbcSpan(lines, sigLine, /\([^)]+\)/, sig.name),
          messageId: msg.id,
          signalName: sig.name,
        });
      }
      if (!Number.isInteger(sig.bitLength) || sig.bitLength <= 0 || sig.bitLength > 64) {
        const def = CanDbcErrorCode.INVALID_SCALING_OR_BIT_LENGTH;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(sig.name, msg.name, `bitLength=${sig.bitLength} must be in 1..64`),
          ...findDbcSpan(lines, sigLine, `${sig.startBit}|${sig.bitLength}`, sig.name),
          messageId: msg.id,
          signalName: sig.name,
        });
      }

      // M9606: invalid physical range (min > max)
      if (Number.isFinite(sig.min) && Number.isFinite(sig.max) && sig.min > sig.max) {
        const def = CanDbcErrorCode.INVALID_PHYSICAL_RANGE;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(sig.name, msg.name, sig.min, sig.max),
          ...findDbcSpan(lines, sigLine, /\[[^\]]+\]/, sig.name),
          messageId: msg.id,
          signalName: sig.name,
        });
      } else if (
        Number.isInteger(sig.bitLength) &&
        sig.bitLength > 0 &&
        sig.bitLength <= 64 &&
        Number.isFinite(sig.factor) &&
        sig.factor > 0 &&
        Number.isFinite(sig.offset) &&
        Number.isFinite(sig.min) &&
        Number.isFinite(sig.max) &&
        !(sig.min === 0 && sig.max === 0)
      ) {
        // M9611: signal physical range exceeds representable bit-width
        const bitMin = sig.isSigned ? -(2 ** (sig.bitLength - 1)) : 0;
        const bitMax = sig.isSigned ? 2 ** (sig.bitLength - 1) - 1 : 2 ** sig.bitLength - 1;
        const rawMin = (sig.min - sig.offset) / sig.factor;
        const rawMax = (sig.max - sig.offset) / sig.factor;
        if (rawMin < bitMin - 1e-6 || rawMax > bitMax + 1e-6) {
          const def = CanDbcErrorCode.SIGNAL_BIT_WIDTH_OVERFLOW;
          diagnostics.push({
            code: def.code,
            rule: def.rule,
            severity: def.severity,
            message: def.message(
              sig.name,
              msg.name,
              sig.min,
              sig.max,
              sig.bitLength,
              sig.isSigned ? "signed" : "unsigned",
              rawMin.toFixed(1),
              rawMax.toFixed(1),
              bitMin,
              bitMax,
            ),
            ...findDbcSpan(lines, sigLine, `${sig.startBit}|${sig.bitLength}`, sig.name),
            messageId: msg.id,
            signalName: sig.name,
          });
        }
      }

      // M9605: unknown receiver ECU nodes
      for (const rx of sig.receivers) {
        if (rx && rx !== "Vector__XXX" && !declaredNodes.has(rx)) {
          const def = CanDbcErrorCode.UNKNOWN_ECU_NODE;
          diagnostics.push({
            code: def.code,
            rule: def.rule,
            severity: def.severity,
            message: def.message(rx, "receiver", `${msg.name}.${sig.name}`),
            ...findDbcSpan(lines, sigLine, rx, sig.name),
            messageId: msg.id,
            signalName: sig.name,
          });
        }
      }

      // M9609: multiplexed signal without multiplexer switch ('M')
      if (typeof sig.muxIndicator === "number" && !hasMuxSwitch) {
        const def = CanDbcErrorCode.MISSING_MUX_SWITCH;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(sig.name, msg.name),
          ...findDbcSpan(lines, sigLine, `m${sig.muxIndicator}`, sig.name),
          messageId: msg.id,
          signalName: sig.name,
        });
      }

      // Compute occupied bits if bitLength is valid
      if (sig.bitLength > 0 && sig.bitLength <= 64) {
        const positions = getSignalBitPositions(sig.startBit, sig.bitLength, sig.byteOrder);
        const bitSpan = findDbcSpan(lines, sigLine, `${sig.startBit}|${sig.bitLength}`, sig.name);

        // M9603: signal exceeds frame DLC
        if (msg.dlc >= 0 && msg.dlc <= 64) {
          const outOfBoundsBit = positions.find((p) => p < 0 || p >= maxBits);
          if (outOfBoundsBit !== undefined) {
            const def = CanDbcErrorCode.SIGNAL_EXCEEDS_DLC;
            diagnostics.push({
              code: def.code,
              rule: def.rule,
              severity: def.severity,
              message: def.message(sig.name, msg.name, outOfBoundsBit, maxBits),
              ...bitSpan,
              messageId: msg.id,
              signalName: sig.name,
            });
          }
        }

        // M9602: overlapping signal bit range
        let collisionReported = false;
        if (typeof sig.muxIndicator === "number") {
          let branchMap = muxBranchBits.get(sig.muxIndicator);
          if (!branchMap) {
            branchMap = new Map<number, string>();
            muxBranchBits.set(sig.muxIndicator, branchMap);
          }
          for (const bitPos of positions) {
            const collider = commonBits.get(bitPos) ?? branchMap.get(bitPos);
            if (collider !== undefined && !collisionReported) {
              const def = CanDbcErrorCode.OVERLAPPING_SIGNAL_BITS;
              diagnostics.push({
                code: def.code,
                rule: def.rule,
                severity: def.severity,
                message: def.message(collider, sig.name, msg.name, bitPos),
                ...bitSpan,
                messageId: msg.id,
                signalName: sig.name,
              });
              collisionReported = true;
            }
            if (!branchMap.has(bitPos)) branchMap.set(bitPos, sig.name);
          }
        } else {
          for (const bitPos of positions) {
            let collider = commonBits.get(bitPos);
            if (collider === undefined) {
              for (const branchMap of muxBranchBits.values()) {
                const branchHit = branchMap.get(bitPos);
                if (branchHit !== undefined) {
                  collider = branchHit;
                  break;
                }
              }
            }
            if (collider !== undefined && !collisionReported) {
              const def = CanDbcErrorCode.OVERLAPPING_SIGNAL_BITS;
              diagnostics.push({
                code: def.code,
                rule: def.rule,
                severity: def.severity,
                message: def.message(collider, sig.name, msg.name, bitPos),
                ...bitSpan,
                messageId: msg.id,
                signalName: sig.name,
              });
              collisionReported = true;
            }
            if (!commonBits.has(bitPos)) commonBits.set(bitPos, sig.name);
          }
        }
      }
    }

    // M9612: missing E2E protection (CRC/checksum + alive counter) on safety-critical messages
    const safetyAttrs = doc.attributes.filter(
      (a) =>
        a.objectType === "BO_" &&
        a.messageId === msg.id &&
        (a.isExtended === undefined || a.isExtended === msg.isExtended) &&
        (a.name === "E2EProfile" || a.name === "ASIL"),
    );
    const activeSafetyAttr = safetyAttrs.find((a) => {
      const val = String(a.value ?? "").trim();
      return val.length > 0 && !/^(?:none|qm|0)$/i.test(val);
    });
    if (activeSafetyAttr) {
      const hasCrc = msg.signals.some((s) => /crc|checksum|e2e/i.test(s.name));
      const hasAlive = msg.signals.some((s) => /alive|counter|cnt|rolling/i.test(s.name));
      const missing: string[] = [];
      if (!hasCrc) missing.push("CRC/checksum");
      if (!hasAlive) missing.push("alive/rolling counter");
      if (missing.length > 0) {
        const def = CanDbcErrorCode.MISSING_E2E_PROTECTION;
        diagnostics.push({
          code: def.code,
          rule: def.rule,
          severity: def.severity,
          message: def.message(
            msg.name,
            `${activeSafetyAttr.name}=${String(activeSafetyAttr.value)}`,
            missing.join(" and "),
          ),
          ...findDbcSpan(lines, msg.line, msg.name, String(msg.rawId ?? msg.id)),
          messageId: msg.id,
        });
      }
    }
  }

  // M9610: bus utilization warning (> 80% estimated bus load)
  const threshold = options?.maxBusUtilizationPct ?? 80;
  const { utilizationPct, baudrate } = computeCanBusUtilization(doc, options);
  if (utilizationPct > threshold) {
    const def = CanDbcErrorCode.BUS_UTILIZATION_WARNING;
    const busLine = findFirstNonEmptyDbcLine(lines, /^(?:BA_\s+"Baudrate"|BS_:|BO_\s+)/);
    diagnostics.push({
      code: def.code,
      rule: def.rule,
      severity: def.severity,
      message: def.message(utilizationPct, baudrate),
      ...findDbcSpan(lines, busLine),
    });
  }

  return diagnostics;
}
