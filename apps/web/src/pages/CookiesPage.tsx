// SPDX-License-Identifier: AGPL-3.0-or-later

import { CheckCircleIcon, ShieldLockIcon, SyncIcon, TrashIcon } from "@primer/octicons-react";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import styledImport from "styled-components";
import { useCapabilities } from "../CapabilitiesContext";
import { useInstanceBranding } from "../InstanceBrandingContext";
import { usePageTitle } from "../util/title";
import { InlineCode, LegalLayout, LegalSection, LegalTable, PillBadge, type TocItem } from "./legal/LegalLayout";

const styled: typeof styledImport = (styledImport as { default?: typeof styledImport }).default ?? styledImport;

const InspectorBox = styled.div`
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 18px 20px;
  margin-top: 16px;
`;

const InspectorHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 14px;
`;

const ActionBtn = styled.button<{ $danger?: boolean | undefined }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 13px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid ${(p) => (p.$danger ? "rgba(239, 68, 68, 0.45)" : "var(--color-border)")};
  background: ${(p) => (p.$danger ? "rgba(239, 68, 68, 0.1)" : "var(--color-bg-card)")};
  color: ${(p) => (p.$danger ? "#ef4444" : "var(--color-text-heading)")};
  transition: all 0.15s ease;

  &:hover {
    opacity: 0.9;
  }
`;

interface StorageEntrySnapshot {
  area: "localStorage" | "sessionStorage";
  key: string;
  bytes: number;
  essential: boolean;
  purpose: string;
}

const COOKIES_TOC: TocItem[] = [
  { id: "cookies-policy", label: "Cookie Policy" },
  { id: "storage-inspector", label: "Live Storage Inspector" },
];

function classifyStorageKey(key: string): { essential: boolean; purpose: string } {
  if (key === "modelscript-auth-user" || key === "user") {
    return { essential: true, purpose: "Non-secret cached account profile metadata for UI hydration" };
  }
  if (key === "ms-theme" || key === "vitepress-theme-appearance") {
    return { essential: false, purpose: "UI dark/light appearance theme preference" };
  }
  if (key === "modelscript.modeling_preferences") {
    return { essential: false, purpose: "Solver tolerances, unit system & workbench layout preferences" };
  }
  if (key === "modelscript.ai_engine") {
    return { essential: false, purpose: "Composer AI assistant engine preference" };
  }
  if (key === "modelscript.dismissed_trends") {
    return { essential: false, purpose: "Dismissed trending topics in the right sidebar" };
  }
  if (key === "modelscript.viewed_posts") {
    return { essential: false, purpose: "Tab-scoped post dwell-time view deduplication" };
  }
  if (key.startsWith("modelscript.sim_baseline")) {
    return { essential: false, purpose: "ModelScript simulation trajectory comparison baseline" };
  }
  if (key === "modelscript.artifact_scratch" || key.startsWith("modelscript.pkg.")) {
    return { essential: false, purpose: "Local unsaved model/package scratchpad draft" };
  }
  if (key === "modelscript.followed_repos" || key.startsWith("modelscript.repo.")) {
    return { essential: false, purpose: "Workspace repository star/watch/fork UI cache" };
  }
  if (key.startsWith("ff_")) {
    return { essential: false, purpose: "Local feature-flag override" };
  }
  return { essential: false, purpose: "Workspace UI state cache" };
}

export default function CookiesPage() {
  usePageTitle("Cookie & Browser Storage Policy");
  const branding = useInstanceBranding();
  const { edition } = useCapabilities();
  const brandName = branding.instanceName || "ModelScript Network";
  const contactEmail =
    branding.contactEmail || (edition === "fe" ? "contact@modelscript.org" : "admin@modelscript.net");
  const isCloudflare = branding.ingressMode === "cloudflare" || Boolean(branding.cloudflareTunnelConfigured);

  const [snapshots, setSnapshots] = useState<StorageEntrySnapshot[]>([]);
  const [clearedMessage, setClearedMessage] = useState<string | null>(null);

  const scanBrowserStorage = useCallback(() => {
    if (typeof window === "undefined") return;
    const entries: StorageEntrySnapshot[] = [];

    try {
      if (window.localStorage) {
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (!k) continue;
          const val = window.localStorage.getItem(k) || "";
          const meta = classifyStorageKey(k);
          entries.push({
            area: "localStorage",
            key: k,
            bytes: k.length + val.length,
            essential: meta.essential,
            purpose: meta.purpose,
          });
        }
      }
    } catch {
      // Ignore storage access errors
    }

    try {
      if (window.sessionStorage) {
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const k = window.sessionStorage.key(i);
          if (!k) continue;
          const val = window.sessionStorage.getItem(k) || "";
          const meta = classifyStorageKey(k);
          entries.push({
            area: "sessionStorage",
            key: k,
            bytes: k.length + val.length,
            essential: meta.essential,
            purpose: meta.purpose,
          });
        }
      }
    } catch {
      // Ignore storage access errors
    }

    setSnapshots(entries);
  }, []);

  useEffect(() => {
    scanBrowserStorage();
  }, [scanBrowserStorage]);

  const handleClearNonEssentialCaches = () => {
    if (typeof window === "undefined") return;
    let removedCount = 0;

    try {
      if (window.localStorage) {
        const toRemove: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k && !classifyStorageKey(k).essential && k !== "ms-theme") {
            toRemove.push(k);
          }
        }
        toRemove.forEach((k) => {
          window.localStorage.removeItem(k);
          removedCount++;
        });
      }
    } catch {
      // Ignore
    }

    try {
      if (window.sessionStorage) {
        const toRemove: string[] = [];
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const k = window.sessionStorage.key(i);
          if (k && !classifyStorageKey(k).essential) {
            toRemove.push(k);
          }
        }
        toRemove.forEach((k) => {
          window.sessionStorage.removeItem(k);
          removedCount++;
        });
      }
    } catch {
      // Ignore
    }

    scanBrowserStorage();
    setClearedMessage(
      `Cleared ${removedCount} non-essential local/session cache key(s). Your active login session and theme were preserved.`,
    );
  };

  return (
    <LegalLayout
      activeDoc="cookies"
      title="Cookie & Browser Storage Policy"
      subtitle={`Cookie, browser storage, and live cache inspector for ${brandName}.`}
      icon={<ShieldLockIcon size={32} />}
      toc={COOKIES_TOC}
      customMarkdown={branding.customCookiesMarkdown}
    >
      <LegalSection id="cookies-policy">
        <h2>
          Cookie Policy{" "}
          <PillBadge $tone={isCloudflare ? "amber" : "neutral"} data-testid="cookies-cloudflare-status-badge">
            Cloudflare: {isCloudflare ? "Active on this Instance" : "Inactive (Direct Mode)"}
          </PillBadge>
        </h2>
        <p>
          <strong>{brandName}</strong> uses cookies and browser storage (<InlineCode>localStorage</InlineCode>,{" "}
          <InlineCode>sessionStorage</InlineCode>, and <InlineCode>IndexedDB</InlineCode>) to operate authentication,
          security, and workspace preferences, including first-party session and CSRF cookies (
          <InlineCode>modelscript_token</InlineCode>, <InlineCode>ms_csrf_token</InlineCode>,{" "}
          <InlineCode>oauth_state</InlineCode>, <InlineCode>oidc_state</InlineCode>, <InlineCode>oidc_nonce</InlineCode>
          )
          {isCloudflare ? (
            <>
              {" "}
              and Cloudflare edge security cookies (<InlineCode>__cf_bm</InlineCode>,{" "}
              <InlineCode>cf_clearance</InlineCode>) while proxied through Cloudflare.
            </>
          ) : (
            <>
              ; Cloudflare edge security cookies (<InlineCode>__cf_bm</InlineCode>,{" "}
              <InlineCode>cf_clearance</InlineCode>) are not set in direct origin ingress mode (only used when proxied
              through Cloudflare).
            </>
          )}
        </p>
        <p>
          {edition === "fe" ? (
            <>
              As stated in our <Link to="/privacy">Privacy Policy</Link>, there is{" "}
              <strong>no expectation of privacy</strong> on this public flagship instance.
            </>
          ) : edition === "ee" ? (
            <>
              Cookies and browser storage are used strictly for operational authentication, security, and local
              workspace preferences under this organization&rsquo;s <Link to="/privacy">Privacy Policy</Link>.
            </>
          ) : (
            <>
              Cookies and browser storage are used for authentication, security, and workspace preferences; see this
              instance&rsquo;s <Link to="/privacy">Privacy Policy</Link> for data-handling and federation disclosures.
            </>
          )}{" "}
          You can manage or clear cookies and browser storage at any time through your browser settings or via the live
          storage inspector below. First-party page view analytics are strictly cookieless (no analytics cookies or
          persistent device identifiers are set). Contact: <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
        </p>
      </LegalSection>

      {/* Live Interactive Browser Storage Inspector */}
      <LegalSection id="storage-inspector">
        <h2>Live Browser Storage Inspector &amp; Cache Cleaner</h2>
        <p>
          Inspect the exact <InlineCode>localStorage</InlineCode> and <InlineCode>sessionStorage</InlineCode> keys
          currently stored in your browser for this origin in real time, or clear non-essential caches with one click:
        </p>

        <InspectorBox data-testid="live-storage-inspector">
          <InspectorHeader>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: 700, fontSize: "14px" }}>
              <CheckCircleIcon size={16} />
              <span>Active Browser Storage Entries ({snapshots.length})</span>
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <ActionBtn type="button" onClick={scanBrowserStorage}>
                <SyncIcon size={13} /> Refresh Scan
              </ActionBtn>
              <ActionBtn
                type="button"
                $danger
                onClick={handleClearNonEssentialCaches}
                data-testid="clear-non-essential-storage-btn"
              >
                <TrashIcon size={13} /> Clear Non-Essential Local Caches
              </ActionBtn>
            </div>
          </InspectorHeader>

          {clearedMessage && (
            <div
              style={{
                padding: "10px 12px",
                marginBottom: "12px",
                borderRadius: "8px",
                background: "rgba(16, 185, 129, 0.12)",
                border: "1px solid rgba(16, 185, 129, 0.35)",
                fontSize: "13px",
                color: "var(--color-text-heading)",
              }}
              data-testid="storage-cleared-feedback"
            >
              {clearedMessage}
            </div>
          )}

          {snapshots.length === 0 ? (
            <div style={{ fontSize: "13px", color: "var(--color-text-muted)", padding: "8px 0" }}>
              No localStorage or sessionStorage keys are currently set in your browser for this origin.
            </div>
          ) : (
            <LegalTable style={{ margin: 0 }}>
              <thead>
                <tr>
                  <th>Storage Area</th>
                  <th>Key</th>
                  <th>Classification</th>
                  <th>Size</th>
                  <th>Purpose</th>
                </tr>
              </thead>
              <tbody>
                {snapshots.map((item) => (
                  <tr key={`${item.area}:${item.key}`}>
                    <td>
                      <InlineCode>{item.area}</InlineCode>
                    </td>
                    <td>
                      <InlineCode>{item.key}</InlineCode>
                    </td>
                    <td>
                      <PillBadge $tone={item.essential ? "cyan" : "neutral"}>
                        {item.essential ? "Essential Auth" : "Preference / Cache"}
                      </PillBadge>
                    </td>
                    <td>{item.bytes} B</td>
                    <td>{item.purpose}</td>
                  </tr>
                ))}
              </tbody>
            </LegalTable>
          )}
        </InspectorBox>
      </LegalSection>
    </LegalLayout>
  );
}
