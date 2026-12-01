// SPDX-License-Identifier: AGPL-3.0-or-later

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export type FormatBytesDecimalsMode = number | "adaptive" | "compact";

export interface FormatBytesOptions {
  /** Decimal formatting mode for >= 1 KB: fixed digits (default `2`), `"adaptive"` (`2` < 10 KB, `1` < 1 MB, `2` >= 1 MB), or `"compact"` (`0` >= 100, `1` < 100). */
  decimals?: FormatBytesDecimalsMode | undefined;
}

/**
 * Formats a byte count into a human-readable IEC unit string (`B`, `KB`, `MB`, `GB`, `TB`).
 */
export function formatBytes(bytes: number, options?: FormatBytesOptions): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;

  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }

  const mode = options?.decimals ?? 2;
  let digits: number;
  if (typeof mode === "number") {
    digits = mode;
  } else if (mode === "compact") {
    digits = value >= 100 ? 0 : 1;
  } else {
    digits = unitIdx === 1 ? (value >= 10 ? 1 : 2) : 2;
  }
  return `${value.toFixed(digits)} ${BYTE_UNITS[unitIdx]}`;
}
