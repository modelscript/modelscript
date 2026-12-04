// SPDX-License-Identifier: AGPL-3.0-or-later

export type PolyglotFfiLanguage = "c" | "fortran" | "modelica";

export function inferPolyglotFfiLanguage(uri: string): PolyglotFfiLanguage | undefined {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (
    lower.endsWith(".f90") ||
    lower.endsWith(".f95") ||
    lower.endsWith(".f03") ||
    lower.endsWith(".f08") ||
    lower.endsWith(".f") ||
    lower.endsWith(".for") ||
    lower.endsWith(".f77")
  ) {
    return "fortran";
  }
  if (lower.endsWith(".mo")) return "modelica";
  return undefined;
}
