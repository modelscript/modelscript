// SPDX-License-Identifier: AGPL-3.0-or-later

import DOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { renderPostMarkdownHtml } from "../src/components/post/PostMarkdownContent.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

describe("Track E Launch Readiness: Web UI Security & Sanitization", () => {
  it("PostMarkdownContent.renderPostMarkdownHtml fails closed (HTML-escapes) when DOMPurify.sanitize is unavailable", () => {
    const origSanitize = (DOMPurify as unknown as { sanitize?: unknown }).sanitize;
    try {
      // Simulate SSR / Node environment where DOMPurify.sanitize is not available
      (DOMPurify as unknown as { sanitize?: unknown }).sanitize = undefined;
      const payload = `Hello <script>alert("xss")</script> & <img src=x onerror='alert(1)'>`;
      const out = renderPostMarkdownHtml(payload);
      assert.ok(!out.includes("<script"), "Must fail closed and escape <script> tag");
      assert.ok(!out.includes("<img"), "Must fail closed and escape <img> tag");
      assert.ok(out.includes("&lt;script&gt;"), "Must HTML-escape angle brackets");
      assert.ok(out.includes("&amp;"), "Must HTML-escape ampersands");
      assert.ok(out.includes("&quot;") || out.includes("&#39;"), "Must HTML-escape quotes");
    } finally {
      (DOMPurify as unknown as { sanitize?: unknown }).sanitize = origSanitize;
    }
  });

  it("DOMPurify with SVG profile strips malicious payloads from SCADA SLD SVG", () => {
    const window = new JSDOM("").window;
    const purify = DOMPurify(window as unknown as Window);
    const maliciousSvg =
      '<svg viewBox="0 0 100 100"><script>alert(1)</script><circle cx="50" cy="50" r="20" onload="evil()"/><a href="javascript:alert(2)"><text>Bus1</text></a></svg>';
    const clean = purify.sanitize(maliciousSvg, { USE_PROFILES: { svg: true, svgFilters: true } });
    assert.ok(!clean.includes("<script"), "Sanitized SLD SVG must strip <script>");
    assert.ok(!clean.includes("onload"), "Sanitized SLD SVG must strip event handlers");
    assert.ok(!clean.includes("javascript:"), "Sanitized SLD SVG must strip javascript: URIs");
    assert.ok(clean.includes("<circle"), "Sanitized SLD SVG must preserve valid SVG geometry");
  });

  it("ScadaConsolePage uses shared api client instead of raw fetch POST calls and sanitizes sldSvg", () => {
    const src = fs.readFileSync(path.join(WEB_ROOT, "src/pages/ScadaConsolePage.tsx"), "utf8");
    assert.ok(!/fetch\s*\(\s*["']\/api\/v1\/scada\//.test(src), "Must not use raw fetch() for /api/v1/scada/*");
    assert.ok(src.includes('from "../api/client"'), "Must import shared api client");
    assert.ok(src.includes("api.post"), "Must use api.post for SCADA POST mutations");
    assert.ok(
      src.includes("DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } })"),
      "Must sanitize SLD SVG via DOMPurify with svg/svgFilters profile",
    );
    assert.ok(src.includes("sanitizeScadaSvg(sldSvg)"), "Must sanitize sldSvg before dangerouslySetInnerHTML");
  });

  it("AuthContext polls lightweight unread-count endpoint and uses 30s admin polling interval", () => {
    const src = fs.readFileSync(path.join(WEB_ROOT, "src/AuthContext.tsx"), "utf8");
    assert.ok(
      src.includes('"/social/notifications/unread-count"'),
      "refreshUnreadCount must call lightweight /social/notifications/unread-count",
    );
    assert.ok(!src.includes("groupNotifications("), "AuthContext should not parse full notification lists");
    assert.ok(src.includes("}, 30000);"), "refreshAdminCount polling interval must be relaxed to 30000ms");
    assert.ok(!src.includes("}, 10000);"), "10000ms admin polling interval must be removed");
  });

  it("RlhfArenaHubPage and DataLineageGraphCard use shared api.post instead of raw fetch POST for /api/v1/recipes/*", () => {
    const rlhfSrc = fs.readFileSync(path.join(WEB_ROOT, "src/pages/RlhfArenaHubPage.tsx"), "utf8");
    assert.ok(
      !/fetch\s*\(\s*["']\/api\/v1\/recipes\//.test(rlhfSrc),
      "RlhfArenaHubPage must not use raw fetch() for /api/v1/recipes/*",
    );
    assert.ok(rlhfSrc.includes('api.post<ReleasePosttrainResult>("/recipes/release-posttrain"'), "Must use api.post");

    const lineageSrc = fs.readFileSync(path.join(WEB_ROOT, "src/components/DataLineageGraphCard.tsx"), "utf8");
    assert.ok(
      !/fetch\s*\(\s*["']\/api\/v1\/recipes\/patches["']/.test(lineageSrc),
      "DataLineageGraphCard must not use raw fetch() for /api/v1/recipes/patches",
    );
    assert.ok(lineageSrc.includes('api.post<{ patch?: { id?: number } }>("/recipes/patches"'), "Must use api.post");
  });
});
