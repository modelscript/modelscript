// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";

/**
 * Computes `'sha256-...'` CSP hash tokens for all inline `<script>` blocks in an HTML string.
 */
export function computeInlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const content = match[2] ?? "";
    if (/\bsrc\s*=/i.test(attrs) || !content) continue;
    const hash = createHash("sha256").update(content, "utf8").digest("base64");
    hashes.push(`'sha256-${hash}'`);
  }
  return hashes;
}

/**
 * Patches VS Code Web's `webview/browser/pre/index.html` to allow same-origin webview
 * hosting (`location.origin === parentOrigin`) and recomputes exact inline script SHA-256
 * CSP hashes instead of weakening to `'unsafe-inline'`.
 */
export function patchWebviewPreHtml(
  html: string,
  options?: { stripCloudflareConnectSrc?: boolean | undefined; allowLocalhost?: boolean | undefined },
): string {
  const allowLocalhost = options?.allowLocalhost ?? process.env["NODE_ENV"] !== "production";
  const localhostCondition = allowLocalhost ? 'hostname === "localhost" || hostname === "127.0.0.1" || ' : "";
  let out = html.replace(
    /if \((?:hostname === "localhost" \|\| hostname === "127\.0\.0\.1" \|\| )?(?:location\.origin === parentOrigin \|\| )?hostname === parentOriginHash/g,
    `if (${localhostCondition}location.origin === parentOrigin || hostname === parentOriginHash`,
  );

  const hashes = computeInlineScriptHashes(out);
  if (hashes.length > 0) {
    const pattern = options?.stripCloudflareConnectSrc
      ? /script-src (?:'sha256-[A-Za-z0-9+/=]+'|'unsafe-inline') 'self'(?: https:\/\/static\.cloudflareinsights\.com; connect-src 'self' https:\/\/cloudflareinsights\.com https:\/\/\*\.cloudflareinsights\.com)?/g
      : /script-src (?:'sha256-[A-Za-z0-9+/=]+'|'unsafe-inline') 'self'(?: https:\/\/static\.cloudflareinsights\.com)?/g;
    out = out.replace(pattern, `script-src ${hashes.join(" ")} 'self'`);
  }
  return out;
}

/**
 * Patches VS Code Web's `webWorkerExtensionHostIframe.html` CSP, pinning exact inline
 * script SHA-256 hashes and only allowing localhost/127.0.0.1 script sources in non-production builds.
 */
export function patchWorkerIframeHtml(html: string, options?: { allowLocalhost?: boolean | undefined }): string {
  const allowLocalhost = options?.allowLocalhost ?? process.env["NODE_ENV"] !== "production";
  const hashes = computeInlineScriptHashes(html);
  const inlineAllow = hashes.length > 0 ? ` ${hashes.join(" ")}` : "";
  const localhostAllow = allowLocalhost ? " http://localhost:* http://127.0.0.1:*" : "";
  return html.replace(
    /script-src 'self' 'unsafe-eval'(?: (?:'unsafe-inline'|'sha256-[A-Za-z0-9+/=]+'))* https:(?: http:\/\/localhost:\*)?(?: http:\/\/127\.0\.0\.1:\*)? blob:;/g,
    `script-src 'self' 'unsafe-eval'${inlineAllow} https:${localhostAllow} blob:;`,
  );
}
