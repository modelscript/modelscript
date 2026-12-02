// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes and severity catalog for ASAM MDF4 (.mf4, .mdf) files.
 */

export const Mdf4ErrorCode = {
  INVALID_HEADER: {
    code: "M9651",
    rule: "invalid-mdf4-header",
    severity: "error" as const,
    message: (detail: string) => `Invalid MDF4 file header: ${detail}.`,
  },
  TRUNCATED_OR_INVALID_LINK: {
    code: "M9652",
    rule: "truncated-or-invalid-link",
    severity: "error" as const,
    message: (detail: string) => `Truncated MDF4 block or out-of-bounds link: ${detail}.`,
  },
  MISSING_MASTER_CHANNEL: {
    code: "M9653",
    rule: "missing-master-channel",
    severity: "error" as const,
    message: (groupLabel: string) =>
      `Channel group '${groupLabel}' is missing a master or virtual_master time channel.`,
  },
  NON_MONOTONIC_TIME: {
    code: "M9654",
    rule: "non-monotonic-time",
    severity: "error" as const,
    message: (channelName: string, sampleIdx: number, tCurr: number, tPrev: number) =>
      `Non-monotonic master time channel '${channelName}' at sample ${sampleIdx}: t=${tCurr} < tPrev=${tPrev}.`,
  },
  DUPLICATE_CHANNEL_NAME: {
    code: "M9655",
    rule: "duplicate-channel-name",
    severity: "error" as const,
    message: (channelName: string, groupLabel: string) =>
      `Duplicate channel name '${channelName}' in channel group '${groupLabel}'.`,
  },
  INVALID_BIT_LAYOUT: {
    code: "M9656",
    rule: "invalid-bit-layout",
    severity: "error" as const,
    message: (channelName: string, detail: string) =>
      `Invalid bit count or bit offset on channel '${channelName}': ${detail}.`,
  },
  INVALID_CONVERSION_BLOCK: {
    code: "M9657",
    rule: "invalid-conversion-block",
    severity: "error" as const,
    message: (channelName: string, detail: string) =>
      `Unsupported or malformed channel conversion (##CC) block on channel '${channelName}': ${detail}.`,
  },
  NON_FINITE_SAMPLE: {
    code: "M9658",
    rule: "non-finite-sample",
    severity: "error" as const,
    message: (channelName: string, sampleIdx: number, value: number) =>
      `Non-finite sample (${value}) detected in channel '${channelName}' at index ${sampleIdx}.`,
  },
  EXCESSIVE_SAMPLING_JITTER: {
    code: "M9659",
    rule: "excessive-sampling-jitter",
    severity: "warning" as const,
    message: (channelName: string, jitterRatio: number, threshold: number) =>
      `Sampling jitter / dropout ratio (${jitterRatio.toFixed(2)}x) on master channel '${channelName}' exceeds threshold (${threshold}x).`,
  },
  EMPTY_CHANNEL_GROUP: {
    code: "M9660",
    rule: "empty-channel-group",
    severity: "warning" as const,
    message: (groupLabel: string) => `Channel group '${groupLabel}' contains 0 samples.`,
  },
} as const;

export type Mdf4ErrorCodeKey = keyof typeof Mdf4ErrorCode;
