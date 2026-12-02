// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes and severity catalog for MCAP / ROS 2 bag recordings (.mcap).
 */

export const McapErrorCode = {
  INVALID_MAGIC: {
    code: "M9701",
    rule: "invalid-mcap-magic",
    severity: "error" as const,
    message: (detail: string) => `Invalid MCAP magic header or footer: ${detail}.`,
  },
  TRUNCATED_RECORD: {
    code: "M9702",
    rule: "truncated-mcap-record",
    severity: "error" as const,
    message: (detail: string) => `Truncated MCAP record or invalid record length: ${detail}.`,
  },
  UNSUPPORTED_COMPRESSION: {
    code: "M9703",
    rule: "unsupported-chunk-compression",
    severity: "error" as const,
    message: (compression: string) => `Unsupported compression algorithm '${compression}' in MCAP Chunk record.`,
  },
  UNKNOWN_CHANNEL: {
    code: "M9704",
    rule: "unknown-channel-id",
    severity: "error" as const,
    message: (channelId: number, msgIdx: number) =>
      `Message at index ${msgIdx} references unknown channel ID ${channelId}.`,
  },
  UNKNOWN_SCHEMA: {
    code: "M9705",
    rule: "unknown-schema-id",
    severity: "error" as const,
    message: (channelId: number, topic: string, schemaId: number) =>
      `Channel ${channelId} ('${topic}') references unknown schema ID ${schemaId}.`,
  },
  NON_MONOTONIC_LOG_TIME: {
    code: "M9706",
    rule: "non-monotonic-log-time",
    severity: "error" as const,
    message: (topic: string, msgIdx: number, logTime: bigint, prevLogTime: bigint) =>
      `Non-monotonic logTime on channel '${topic}' at message ${msgIdx}: ${logTime}ns < ${prevLogTime}ns.`,
  },
  EXCESSIVE_CLOCK_SKEW: {
    code: "M9707",
    rule: "excessive-clock-skew",
    severity: "warning" as const,
    message: (topic: string, msgIdx: number, skewNs: bigint, thresholdNs: bigint) =>
      `Excessive clock skew on channel '${topic}' at message ${msgIdx}: |logTime - publishTime| = ${skewNs}ns > ${thresholdNs}ns.`,
  },
  SEQUENCE_DROPOUT_GAP: {
    code: "M9708",
    rule: "sequence-dropout-gap",
    severity: "warning" as const,
    message: (topic: string, msgIdx: number, detail: string) =>
      `Message sequence/sampling dropout gap on channel '${topic}' at message ${msgIdx}: ${detail}.`,
  },
  NON_FINITE_FIELD: {
    code: "M9709",
    rule: "non-finite-payload-field",
    severity: "error" as const,
    message: (topic: string, msgIdx: number, fieldPath: string, value: number) =>
      `Non-finite numeric field '${fieldPath}' (${value}) in decoded payload on '${topic}' at message ${msgIdx}.`,
  },
  EMPTY_RECORDING: {
    code: "M9710",
    rule: "empty-mcap-recording",
    severity: "warning" as const,
    message: () => `MCAP recording contains 0 messages.`,
  },
} as const;

export type McapErrorCodeKey = keyof typeof McapErrorCode;
