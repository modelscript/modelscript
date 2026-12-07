// SPDX-License-Identifier: AGPL-3.0-or-later

import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { CapabilitiesProvider } from "../src/CapabilitiesContext";
import { LegalModal } from "../src/components/right-panel/components/LegalModal";
import { InstanceBrandingProvider } from "../src/InstanceBrandingContext";
import { AdminSettingsTab } from "../src/pages/admin/tabs/AdminSettingsTab";
import CookiesPage from "../src/pages/CookiesPage";
import {
  getDefaultCookiesTemplate,
  getDefaultPrivacyTemplate,
  getDefaultTermsTemplate,
  interpolateLegalMarkdown,
} from "../src/pages/legal/LegalLayout";
import PrivacyPage from "../src/pages/PrivacyPage";
import TermsPage from "../src/pages/TermsPage";

async function renderModalWithDom(element: React.ReactElement): Promise<string> {
  const dom = new JSDOM("<!DOCTYPE html><html><body><div id='root'></div></body></html>", {
    url: "https://modelscript.net/",
  });
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "document",
    "window",
    "Document",
    "DocumentFragment",
    "Node",
    "NodeFilter",
    "Element",
    "HTMLElement",
    "HTMLHeadingElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLSpanElement",
    "HTMLAnchorElement",
    "HTMLInputElement",
    "SVGElement",
    "AbortController",
    "AbortSignal",
    "MutationObserver",
    "ResizeObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const prev = new Map<string, unknown>();
  for (const k of keys) prev.set(k, g[k]);

  g.document = dom.window.document;
  g.window = dom.window;
  g.Document = dom.window.Document;
  g.DocumentFragment = dom.window.DocumentFragment;
  g.Node = dom.window.Node;
  g.NodeFilter = dom.window.NodeFilter;
  g.Element = dom.window.Element;
  g.HTMLElement = dom.window.HTMLElement;
  g.HTMLHeadingElement = dom.window.HTMLHeadingElement;
  g.HTMLButtonElement = dom.window.HTMLButtonElement;
  g.HTMLDivElement = dom.window.HTMLDivElement;
  g.HTMLSpanElement = dom.window.HTMLSpanElement;
  g.HTMLAnchorElement = dom.window.HTMLAnchorElement;
  g.HTMLInputElement = dom.window.HTMLInputElement;
  g.SVGElement = dom.window.SVGElement;
  g.AbortController = dom.window.AbortController;
  g.AbortSignal = dom.window.AbortSignal;
  g.MutationObserver = dom.window.MutationObserver;
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  g.getComputedStyle = dom.window.getComputedStyle;
  g.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  g.cancelAnimationFrame = () => {};
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(element);
    });
    return dom.window.document.body.innerHTML;
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    for (const k of keys) g[k] = prev.get(k);
  }
}

describe("Mastodon-Grade Legal, Privacy & Cookies Pages + Admin Studio Suite", () => {
  it("renders TermsPage in flagship (fe) mode with custom numbered Server Rules, live posture strip, and Addendum markdown", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/terms"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "fe", tier: "flagship" } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "ModelScript Network",
                contactEmail: "admin@modelscript.net",
                registrationMode: "invite_only",
                federationMode: "allowlist",
                authorizedFetchEnabled: true,
                legalJurisdiction: "Delaware, USA",
                legalEffectiveDate: "November 2026",
                legalPolicyMode: "append",
                customTermsMarkdown:
                  "## Institutional Addendum\nAll simulation jobs on **{{instanceName}}** ({{edition}}) are governed by {{jurisdiction}} and managed by {{contactEmail}}.",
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
      ),
    );

    // Custom numbered server rules rendered
    assert.ok(html.includes("Include mesh convergence metrics on all CFD posts."));
    assert.ok(html.includes("Required for peer verification."));
    assert.ok(html.includes("No ITAR-restricted turbomachinery geometries."));
    assert.ok(html.includes("Instance Configured"));

    // Live posture & interpolated addendum rendered alongside flagship baseline sections
    assert.ok(html.includes("Invite-Only"));
    assert.ok(html.includes("Trusted Peer Allowlist"));
    assert.ok(html.includes("HTTP Signature Authorized Fetch enforced"));
    assert.ok(html.includes("Institutional Addendum"));
    assert.ok(html.includes("Flagship (Public-Database Mode)"));
    assert.ok(html.includes("Delaware, USA"));
    assert.ok(html.includes("admin@modelscript.net"));
    assert.ok(html.includes("no expectation of privacy"));
    assert.ok(html.includes("AGPL-3.0-or-later"));
    assert.ok(html.includes("WITHOUT WARRANTY OF ANY KIND"));
    assert.ok(html.includes("No Ad Trackers"));
    assert.ok(html.includes("https://modelscript.org/trademark"));
  });

  it("renders TermsPage, PrivacyPage, CookiesPage, and LegalModal in corporate/enterprise (ee) mode without public-flagship privacy waivers", async () => {
    const termsHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/terms"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ee", tier: "enterprise", airgapEnforced: true } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "Acme Aero Enclave",
                contactEmail: "infosec@acme-aero.internal",
                registrationMode: "closed",
                federationMode: "disabled",
                ingressMode: "direct",
              },
            },
            React.createElement(TermsPage),
          ),
        ),
      ),
    );

    assert.ok(termsHtml.includes("organization-controlled Enterprise deployment"));
    assert.ok(termsHtml.includes("LicenseRef-ModelScript-Enterprise"));
    assert.ok(termsHtml.includes("air-gapped / zero-egress mode"));
    assert.ok(termsHtml.includes("Enterprise SSO / Admin-Provisioned access control"));
    assert.ok(termsHtml.includes("Zero outbound federation enforced"));
    assert.ok(!termsHtml.includes("no expectation of privacy"));
    assert.ok(!termsHtml.includes("grant the instance operator a worldwide, royalty-free license"));

    const privacyHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/privacy"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ee", tier: "enterprise", airgapEnforced: true } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "Acme Aero Enclave",
                contactEmail: "infosec@acme-aero.internal",
                federationMode: "disabled",
                ingressMode: "direct",
              },
            },
            React.createElement(PrivacyPage),
          ),
        ),
      ),
    );

    assert.ok(privacyHtml.includes("Enterprise / Corporate Deployment Active"));
    assert.ok(privacyHtml.includes("zero-egress direct origin ingress mode"));
    assert.ok(!privacyHtml.includes("no expectation of privacy"));

    const cookiesHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/cookies"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ee", tier: "enterprise", airgapEnforced: true } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "Acme Aero Enclave",
                contactEmail: "infosec@acme-aero.internal",
                ingressMode: "direct",
              },
            },
            React.createElement(CookiesPage),
          ),
        ),
      ),
    );

    assert.ok(cookiesHtml.includes("strictly for operational authentication"));
    assert.ok(!cookiesHtml.includes("no expectation of privacy"));

    const modalHtml = await renderModalWithDom(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ee", tier: "enterprise", airgapEnforced: true } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "Acme Aero Enclave",
                federationMode: "disabled",
              },
            },
            React.createElement(LegalModal, { legalModal: "privacy", onClose: () => {} }),
          ),
        ),
      ),
    );

    assert.ok(modalHtml.includes("Enterprise Data Governance"));
    assert.ok(!modalHtml.includes("no expectation of privacy"));

    const termsModalHtml = await renderModalWithDom(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "fe", tier: "flagship" } },
          React.createElement(
            InstanceBrandingProvider,
            { initialBranding: { instanceName: "ModelScript Network" } },
            React.createElement(LegalModal, { legalModal: "terms", onClose: () => {} }),
          ),
        ),
      ),
    );
    assert.ok(termsModalHtml.includes("safety-critical decisions"));
  });

  it("renders TermsPage, PrivacyPage, and CookiesPage in federated/community (ce) mode as an independently operated instance", () => {
    const termsHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/terms"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ce", tier: "federated" } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "ETH AeroHub",
                contactEmail: "compliance@aero.ethz.ch",
                federationMode: "allowlist",
              },
            },
            React.createElement(TermsPage),
          ),
        ),
      ),
    );

    assert.ok(termsHtml.includes("independently operated instance"));
    assert.ok(termsHtml.includes("Mohamad Omar Nachawati and ModelScript do not operate this instance"));
    assert.ok(!termsHtml.includes("no expectation of privacy"));

    const privacyHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/privacy"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ce", tier: "federated" } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "ETH AeroHub",
                contactEmail: "compliance@aero.ethz.ch",
                federationMode: "allowlist",
              },
            },
            React.createElement(PrivacyPage),
          ),
        ),
      ),
    );

    assert.ok(privacyHtml.includes("Independent Federated Instance"));
    assert.ok(privacyHtml.includes("ModelScript upstream does not receive or train on"));
    assert.ok(!privacyHtml.includes("no expectation of privacy"));

    const cookiesHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/cookies"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ce", tier: "federated" } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "ETH AeroHub",
                contactEmail: "compliance@aero.ethz.ch",
              },
            },
            React.createElement(CookiesPage),
          ),
        ),
      ),
    );

    assert.ok(cookiesHtml.includes("for data-handling and federation disclosures"));
    assert.ok(!cookiesHtml.includes("no expectation of privacy"));
  });

  it("supports Full Override Mode on TermsPage and LegalModal when legalPolicyMode is 'override'", async () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/terms"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ee", tier: "enterprise" } },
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
      ),
    );

    assert.ok(html.includes("Exclusive Corporate Intranet Terms for CorpSim"));
    assert.ok(html.includes("legal@corpsim.internal"));
    assert.ok(html.includes("Custom Instance Policy"));
    // Baseline default copy is replaced in override mode
    assert.ok(!html.includes("WITHOUT WARRANTY OF ANY KIND"));
    assert.ok(!html.includes("no expectation of privacy"));

    const modalHtml = await renderModalWithDom(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "ee", tier: "enterprise" } },
          React.createElement(
            InstanceBrandingProvider,
            {
              initialBranding: {
                instanceName: "CorpSim",
                contactEmail: "legal@corpsim.internal",
                legalPolicyMode: "override",
                customTermsMarkdown: "# Custom Modal Override for {{instanceName}}",
              },
            },
            React.createElement(LegalModal, { legalModal: "terms", onClose: () => {} }),
          ),
        ),
      ),
    );
    assert.ok(modalHtml.includes("Custom Modal Override for CorpSim"));
    assert.ok(!modalHtml.includes("WITHOUT WARRANTY OF ANY KIND"));
  });

  it("renders PrivacyPage in flagship (fe) mode with no expectation of privacy and dynamic Cloudflare vs Direct ingress disclosure", () => {
    const directHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/privacy"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "fe", tier: "flagship" } },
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
      ),
    );

    assert.ok(directHtml.includes("Public-Database Mode Active"));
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
          CapabilitiesProvider,
          { initialValue: { edition: "fe", tier: "flagship" } },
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
      ),
    );

    assert.ok(cfHtml.includes("Cloudflare Mode Active"));
    assert.ok(cfHtml.includes("Cloudflare"));
    assert.ok(cfHtml.includes("no expectation of privacy"));
  });

  it("renders CookiesPage in flagship (fe) mode with conditional Cloudflare status, no expectation of privacy, and Live Storage Inspector", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/cookies"] },
        React.createElement(
          CapabilitiesProvider,
          { initialValue: { edition: "fe", tier: "flagship" } },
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

  it("interpolates all template variables including {{edition}} and generates edition-specific default templates", () => {
    const res = interpolateLegalMarkdown(
      "Welcome to {{instanceName}} [{{edition}}] ({{registrationMode}}, {{federationMode}}, {{ingressMode}}). Retention: {{remoteRetentionDays}}d / {{remoteMediaRetentionDays}}d. Contact: {{contactEmail}} in {{jurisdiction}} as of {{effectiveDate}}.",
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
      "ee",
    );

    assert.ok(
      res.includes(
        "Welcome to SimHub [Enterprise (Corporate)] (domain_allowlist, open, Cloudflare Edge Proxy / Zero-Trust Tunnel).",
      ),
    );
    assert.ok(res.includes("Retention: 45d / 15d."));
    assert.ok(res.includes("Contact: dpo@simhub.org in Germany as of 2026-11-02."));

    assert.ok(getDefaultTermsTemplate("fe").includes("no expectation of privacy"));
    assert.ok(!getDefaultTermsTemplate("ee").includes("no expectation of privacy"));
    assert.ok(getDefaultTermsTemplate("ee").includes("LicenseRef-ModelScript-Enterprise"));
    assert.ok(!getDefaultTermsTemplate("ce").includes("no expectation of privacy"));
    assert.ok(getDefaultTermsTemplate("ce").includes("independently operated"));

    assert.ok(getDefaultPrivacyTemplate("fe").includes("no expectation of privacy"));
    assert.ok(!getDefaultPrivacyTemplate("ee").includes("no expectation of privacy"));
    assert.ok(!getDefaultPrivacyTemplate("ce").includes("no expectation of privacy"));

    assert.ok(getDefaultCookiesTemplate("fe").includes("no expectation of privacy"));
    assert.ok(!getDefaultCookiesTemplate("ee").includes("no expectation of privacy"));
    assert.ok(!getDefaultCookiesTemplate("ce").includes("no expectation of privacy"));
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
    assert.ok(sidebarSrc.includes('to="/stats"'), "Sidebar must link directly to /stats");
    assert.ok(sidebarSrc.includes('to="/terms"'), "Sidebar must link directly to /terms");
    assert.ok(sidebarSrc.includes('to="/privacy"'), "Sidebar must link directly to /privacy");
    assert.ok(sidebarSrc.includes('to="/cookies"'), "Sidebar must link directly to /cookies");
    assert.ok(
      sidebarSrc.includes('href="https://github.com/modelscript/modelscript"'),
      "Sidebar version link must point to https://github.com/modelscript/modelscript",
    );
    assert.ok(
      sidebarSrc.includes("ModelScript {versionLabel}") ||
        sidebarSrc.includes("ModelScript v{version}") ||
        sidebarSrc.includes('{branding.instanceName || "ModelScript"} v{version}'),
      "Sidebar footer must display the ModelScript version",
    );
    assert.ok(!rightPanelSrc.includes("<PanelFooter>"), "RightPanel must no longer render PanelFooter");
  });

  it("exposes /stats public analytics dashboard, standalone CC0 exports, and cookieless GPC/DNT disclosures", () => {
    const appPath = path.resolve(import.meta.dirname, "../src/App.tsx");
    const appSrc = fs.readFileSync(appPath, "utf8");
    const nginxPath = path.resolve(import.meta.dirname, "../nginx.conf");
    const nginxSrc = fs.readFileSync(nginxPath, "utf8");
    const publicDbPagePath = path.resolve(import.meta.dirname, "../src/pages/PublicDatabasePage.tsx");
    const publicDbPageSrc = fs.readFileSync(publicDbPagePath, "utf8");
    const privacyPath = path.resolve(import.meta.dirname, "../src/pages/PrivacyPage.tsx");
    const privacySrc = fs.readFileSync(privacyPath, "utf8");
    const cookiesPath = path.resolve(import.meta.dirname, "../src/pages/CookiesPage.tsx");
    const cookiesSrc = fs.readFileSync(cookiesPath, "utf8");

    assert.ok(appSrc.includes('path="/stats"'), "App.tsx must route /stats to PublicDatabasePage");
    assert.ok(nginxSrc.includes("|open-data|stats|"), "nginx.conf must include stats in SPA fallback routes");
    assert.ok(
      publicDbPageSrc.includes("Live Public Analytics"),
      "PublicDatabasePage must expose Live Public Analytics tab",
    );
    assert.ok(
      publicDbPageSrc.includes("/api/v1/public-db/analytics/export"),
      "PublicDatabasePage must link to standalone CSV/JSON analytics exports",
    );
    assert.ok(publicDbPageSrc.includes("CC0-1.0"), "PublicDatabasePage must disclose CC0-1.0 analytics license");
    assert.ok(
      privacySrc.includes("Sec-GPC") && privacySrc.includes("k-anonymity"),
      "PrivacyPage must disclose cookieless k-anonymity and GPC handling",
    );
    assert.ok(cookiesSrc.includes("strictly cookieless"), "CookiesPage must disclose cookieless first-party analytics");
  });
});
