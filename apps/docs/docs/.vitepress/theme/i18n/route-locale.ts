// SPDX-License-Identifier: AGPL-3.0-or-later

export function isArabicRoutePath(routePath?: string): boolean {
  const path = routePath ?? (typeof window !== "undefined" ? window.location.pathname : "");
  return /(?:^|\/)blog\/ar(?:\/|$|\.html$)/.test(path);
}
