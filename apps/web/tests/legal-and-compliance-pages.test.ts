// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { InstanceBrandingProvider } from "../src/InstanceBrandingContext";
import { AdminSettingsTab } from "../src/pages/admin/tabs/AdminSettingsTab";
import CookiesPage from "../src/pages/CookiesPage";
import { interpolateLegalMarkdown } from "../src/pages/legal/LegalLayout";
import PrivacyPage from "../src/pages/PrivacyPage";
import TermsPage from "../src/pages/TermsPage";

describe("Mastodon-Grade Legal, Privacy & Cookies Pages + Admin Studio Suite", () => {
  it("renders TermsPage with custom numbered Server Rules, live posture strip, and Addendum markdown", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/terms"] },
        React.createElement(
          InstanceBrandingProvider,
          {
            initialBranding: {
              instanceName: "ETH AeroHub",
              contactEmail: "compliance@aero.ethz.ch",
              registrationMode: "invite_only",
              federationMode: "allowlist",
              authorizedFetchEnabled: true,
              legalJurisdiction: "Zurich, Switzerland",
              legalEffectiveDate: "November 2026",
              legalPolicyMode: "append",
              customTermsMarkdown:
                "## Institutional Addendum\nAll simulation jobs on **{{instanceName}}** are governed by {{jurisdiction}} and managed by {{contactEmail}}.",
              rules: [
                {
                  id: 1,
                  text: "Include mesh convergence metrics on all CFD posts.",
                  hint: "Required for peer verification.",
                  priority: 1,
                  created_at: "2026-11-01T00:00:00Z",
                  updated_at: "2026-11-01T00:00:00Z",
                },
                {
                  id: 2,
                  text: "No ITAR-restricted turbomachinery geometries.",
                  hint: "Export compliance rule.",
                  priority: 2,
                  created_at: "2026-11-01T00:00:00Z",
                  updated_at: "2026-11-01T00:00:00Z",
                },
              ],
            },
          },
          React.createElement(TermsPage),
        ),
      ),
    );

    // Custom numbered server rules rendered
    assert.ok(html.includes("Include mesh convergence metrics on all CFD posts."));
    assert.ok(html.includes("Required for peer verification."));
    assert.ok(html.includes("No ITAR-restricted turbomachinery geometries."));
    assert.ok(html.includes("Instance Configured"));

    // Live posture & interpolated addendum rendered alongside baseline sections
    assert.ok(html.includes("Invite-Only"));
    assert.ok(html.includes("Trusted Peer Allowlist"));
    assert.ok(html.includes("HTTP Signature Authorized Fetch enforced"));
    assert.ok(html.includes("Institutional Addendum"));
    assert.ok(html.includes("Zurich, Switzerland"));
    assert.ok(html.includes("compliance@aero.ethz.ch"));
    assert.ok(html.includes("no expectation of privacy"));
    assert.ok(html.includes("AGPL-3.0-or-later"));
    assert.ok(html.includes("WITHOUT WARRANTY OF ANY KIND"));
  });

  it("supports Full Override Mode on TermsPage when legalPolicyMode is 'override'", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/terms"] },
        React.createElement(
          InstanceBrandingProvider,
          {
            initialBranding: {
              instanceName: "CorpSim",
              contactEmail: "legal@corpsim.internal",
              legalPolicyMode: "override",
              customTermsMarkdown:
                "# Exclusive Corporate Intranet Terms for {{instanceName}}\nContact {{contactEmail}}.",
            },
          },
          React.createElement(TermsPage),
        ),
      ),
    );

    assert.ok(html.includes("Exclusive Corporate Intranet Terms for CorpSim"));
    assert.ok(html.includes("legal@corpsim.internal"));
    assert.ok(html.includes("Custom Instance Policy"));
    // Baseline default copy is replaced in override mode
    assert.ok(!html.includes("WITHOUT WARRANTY OF ANY KIND"));
    assert.ok(!html.includes("no expectation of privacy"));
  });

  it("renders PrivacyPage aligned with canonical .org notice, asserting no expectation of privacy and dynamic Cloudflare vs Direct ingress disclosure", () => {
    const directHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/privacy"] },
        React.createElement(
          InstanceBrandingProvider,
          {
            initialBranding: {
              instanceName: "ModelScript",
              contactEmail: "contact@modelscript.org",
              ingressMode: "direct",
              cloudflareTunnelConfigured: false,
            },
          },
          React.createElement(PrivacyPage),
        ),
      ),
    );

    assert.ok(directHtml.includes("Direct Ingress Active"));
    assert.ok(directHtml.includes("no expectation of privacy"));
    assert.ok(directHtml.includes("training AI or surrogate models"));
    assert.ok(directHtml.includes("direct origin ingress mode"));
    assert.ok(directHtml.includes("contact@modelscript.org"));

    const cfHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/privacy"] },
        React.createElement(
          InstanceBrandingProvider,
          {
            initialBranding: {
              instanceName: "ModelScript",
              ingressMode: "cloudflare",
              cloudflareTunnelConfigured: true,
            },
          },
          React.createElement(PrivacyPage),
        ),
      ),
    );

    assert.ok(cfHtml.includes("Cloudflare Mode Active"));
    assert.ok(cfHtml.includes("Cloudflare"));
    assert.ok(cfHtml.includes("no expectation of privacy"));
  });

  it("renders CookiesPage aligned with canonical .org notice, conditional Cloudflare status, no expectation of privacy, and Live Storage Inspector", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/cookies"] },
        React.createElement(
          InstanceBrandingProvider,
          {
            initialBranding: {
              instanceName: "ModelScript",
              ingressMode: "cloudflare",
              cloudflareTunnelConfigured: true,
            },
          },
          React.createElement(CookiesPage),
        ),
      ),
    );

    assert.ok(html.includes("modelscript_token"));
    assert.ok(html.includes("ms_csrf_token"));
    assert.ok(html.includes("oauth_state"));
    assert.ok(html.includes("oidc_state"));
    assert.ok(html.includes("oidc_nonce"));
    assert.ok(html.includes("__cf_bm"));
    assert.ok(html.includes("cf_clearance"));
    assert.ok(html.includes("Active on this Instance"));
    assert.ok(html.includes("no expectation of privacy"));
    assert.ok(html.includes("live-storage-inspector"));
    assert.ok(html.includes("Clear Non-Essential Local Caches"));
  });

  it("interpolates all template variables in interpolateLegalMarkdown", () => {
    const res = interpolateLegalMarkdown(
      "Welcome to {{instanceName}} ({{registrationMode}}, {{federationMode}}, {{ingressMode}}). Retention: {{remoteRetentionDays}}d / {{remoteMediaRetentionDays}}d. Contact: {{contactEmail}} in {{jurisdiction}} as of {{effectiveDate}}.",
      {
        instanceName: "SimHub",
        contactEmail: "dpo@simhub.org",
        legalJurisdiction: "Germany",
        legalEffectiveDate: "2026-11-02",
        registrationMode: "domain_allowlist",
        federationMode: "open",
        ingressMode: "cloudflare",
        cloudflareTunnelConfigured: true,
        remoteContentRetentionDays: 45,
        remoteMediaCacheRetentionDays: 15,
      },
    );

    assert.ok(res.includes("Welcome to SimHub (domain_allowlist, open, Cloudflare Edge Proxy / Zero-Trust Tunnel)."));
    assert.ok(res.includes("Retention: 45d / 15d."));
    assert.ok(res.includes("Contact: dpo@simhub.org in Germany as of 2026-11-02."));
  });

  it("renders AdminSettingsTab with Numbered Instance Server Rules Manager and 3-Document Legal Studio", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AdminSettingsTab, {
          settings: {
            instanceName: "ModelScript",
            instanceDescription: "Engineering network",
            contactEmail: "admin@modelscript.net",
            registrationMode: "open",
            allowedEmailDomains: [],
            federationMode: "open",
            maintenanceMode: false,
            announcementBanner: "",
            announcementLevel: "info",
            autoQuarantineReportThreshold: 5,
            backupRetentionCount: 14,
            customTermsMarkdown: "# Custom Terms",
            customPrivacyMarkdown: "# Custom Privacy",
            customCookiesMarkdown: "# Custom Cookies",
            legalPolicyMode: "append",
            legalJurisdiction: "Delaware, USA",
            legalEffectiveDate: "November 2026",
            lockedByEnv: [],
          },
          invites: [],
          onSaveSettings: async () => {},
          onCreateInvite: async () => {},
          onRevokeInvite: async () => {},
          loading: false,
        }),
      ),
    );

    assert.ok(html.includes("Numbered Instance Server Rules (Mastodon Governance Parity)"));
    assert.ok(html.includes("Seed Default Engineering &amp; Community Rules"));
    assert.ok(html.includes("Custom Instance Legal &amp; Compliance Policies (Terms, Privacy &amp; Cookies Studio)"));
    assert.ok(html.includes("Custom Cookie &amp; Local Storage Policy (Markdown)"));
    assert.ok(html.includes("Delaware, USA"));
    assert.ok(html.includes("November 2026"));
  });

  it("wires Sidebar footer links directly to /open-data, /terms, /privacy, and /cookies and displays the ModelScript version", () => {
    const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
    const sidebarSrc = fs.readFileSync(sidebarPath, "utf8");
    const rightPanelPath = path.resolve(import.meta.dirname, "../src/components/RightPanel.tsx");
    const rightPanelSrc = fs.readFileSync(rightPanelPath, "utf8");

    assert.ok(sidebarSrc.includes('to="/open-data"'), "Sidebar must link directly to /open-data");
    assert.ok(sidebarSrc.includes('to="/terms"'), "Sidebar must link directly to /terms");
    assert.ok(sidebarSrc.includes('to="/privacy"'), "Sidebar must link directly to /privacy");
    assert.ok(sidebarSrc.includes('to="/cookies"'), "Sidebar must link directly to /cookies");
    assert.ok(
      sidebarSrc.includes('href="https://github.com/modelscript/modelscript"'),
      "Sidebar version link must point to https://github.com/modelscript/modelscript",
    );
    assert.ok(
      sidebarSrc.includes("ModelScript v{version}") ||
        sidebarSrc.includes('{branding.instanceName || "ModelScript"} v{version}'),
      "Sidebar footer must display the ModelScript version",
    );
    assert.ok(!rightPanelSrc.includes("<PanelFooter>"), "RightPanel must no longer render PanelFooter");
  });
});
