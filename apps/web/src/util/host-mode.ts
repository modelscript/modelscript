// SPDX-License-Identifier: AGPL-3.0-or-later

let latchedStandaloneSession = false;

/**
 * Returns true when the current page is served as part of the standalone
 * `modelscript.org` site (rather than the ModelScript social platform) or explicitly
 * opened with `?standalone=1` (e.g. from local docs dev).
 */
export function isModelScriptOrgHost(loc?: { hostname?: string; port?: string; search?: string }): boolean {
  const isDefaultWindowLoc = !loc && typeof window !== "undefined";
  const target = loc ?? (typeof window !== "undefined" ? window.location : undefined);
  if (!target) return false;
  const host = (target.hostname || "").toLowerCase();
  const port = target.port || "";
  const search = target.search || "";

  if (search) {
    try {
      const params = new URLSearchParams(search);
      const standalone = params.get("standalone")?.toLowerCase();
      if (standalone === "1" || standalone === "true") {
        if (isDefaultWindowLoc) latchedStandaloneSession = true;
        return true;
      }
      if (standalone === "0" || standalone === "false") {
        if (isDefaultWindowLoc) latchedStandaloneSession = false;
      }
    } catch {
      // ignore malformed query string
    }
  }

  if (isDefaultWindowLoc && latchedStandaloneSession) {
    return true;
  }

  return (
    host === "modelscript.org" ||
    host === "www.modelscript.org" ||
    host.endsWith(".modelscript.org") ||
    /^(?:docs|editor|studio|registry|blog)\.localhost$/.test(host) ||
    ((host === "localhost" || host === "127.0.0.1" || host === "[::1]") && (port === "5173" || port === "4173"))
  );
}
