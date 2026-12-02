// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ParsedPackageSpec {
  name: string;
  version?: string | undefined;
}

/**
 * Parses a package specifier like `@scope/name@1.2.3`, `@scope/name`, `name@1.2.3`, or `name`.
 */
export function parsePackageSpec(raw: string): ParsedPackageSpec {
  const trimmed = raw.trim();
  if (trimmed.startsWith("@")) {
    const lastAt = trimmed.lastIndexOf("@");
    if (lastAt > 0) {
      return {
        name: trimmed.slice(0, lastAt),
        version: trimmed.slice(lastAt + 1) || undefined,
      };
    }
    return { name: trimmed };
  }
  const atIdx = trimmed.indexOf("@");
  if (atIdx > 0) {
    return {
      name: trimmed.slice(0, atIdx),
      version: trimmed.slice(atIdx + 1) || undefined,
    };
  }
  return { name: trimmed };
}

/**
 * Splits a canonical package name into optional `@scope` and base package name.
 */
export function splitPackageName(pkgName: string): { scope?: string | undefined; name: string } {
  if (pkgName.startsWith("@")) {
    const slashIdx = pkgName.indexOf("/");
    if (slashIdx > 0 && slashIdx < pkgName.length - 1) {
      return {
        scope: pkgName.slice(0, slashIdx),
        name: pkgName.slice(slashIdx + 1),
      };
    }
  }
  return { name: pkgName };
}
