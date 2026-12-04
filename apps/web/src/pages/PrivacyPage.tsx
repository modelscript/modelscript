// SPDX-License-Identifier: AGPL-3.0-or-later

import { ShieldCheckIcon } from "@primer/octicons-react";
import { Link } from "react-router-dom";
import { useCapabilities } from "../CapabilitiesContext";
import { useFeatureFlag } from "../FeatureFlagContext";
import { useInstanceBranding } from "../InstanceBrandingContext";
import { usePageTitle } from "../util/title";
import { InlineCode, LegalLayout, LegalSection, PillBadge, TldrBox, type TocItem } from "./legal/LegalLayout";

const PRIVACY_TOC: TocItem[] = [];

export default function PrivacyPage() {
  usePageTitle("Privacy Policy");
  const branding = useInstanceBranding();
  const { edition } = useCapabilities();
  const hasOpenData = useFeatureFlag("public_open_data");
  const isFlagshipEdition = edition === "fe";
  const brandName = branding.instanceName || "ModelScript Network";
  const contactEmail = branding.contactEmail || "admin@modelscript.net";
  const isCloudflare = branding.ingressMode === "cloudflare" || Boolean(branding.cloudflareTunnelConfigured);

  return (
    <LegalLayout
      activeDoc="privacy"
      title="Privacy Policy"
      subtitle={`No-expectation-of-privacy notice and data handling disclosure for ${brandName}.`}
      icon={<ShieldCheckIcon size={32} />}
      toc={PRIVACY_TOC}
      customMarkdown={branding.customPrivacyMarkdown}
    >
      {isFlagshipEdition && (
        <TldrBox>
          <p style={{ margin: 0 }}>
            <strong>Public-Database Mode Active:</strong> This flagship instance stores <strong>zero</strong> email
            addresses, password hashes, TOTP secrets, OAuth tokens, registration IPs, or private workspaces in SQLite.
            Authentication is stateless via OAuth2 and signing keys are derived in memory via HKDF
            {hasOpenData ? (
              <>
                , and full daily database snapshots are published at <Link to="/open-data">/open-data</Link>.
              </>
            ) : (
              "."
            )}
          </p>
        </TldrBox>
      )}

      <LegalSection id="privacy">
        <h2>
          Privacy Policy{" "}
          <PillBadge $tone={isCloudflare ? "amber" : "green"} data-testid="privacy-ingress-mode-badge">
            {isCloudflare ? "Cloudflare Mode Active" : "Direct Ingress Active"}
          </PillBadge>
        </h2>
        <p>
          There is <strong>no expectation of privacy</strong> on <strong>{brandName}</strong> to the fullest extent
          permitted by applicable law. Anything you submit, publish, or run on this instance should be treated as public
          and may be stored, indexed (including in <InlineCode>llms.txt</InlineCode>), federated, shared, and used to
          operate and improve ModelScript, including training AI or surrogate models. Do not submit confidential or
          sensitive information.
        </p>
        <p>
          {isCloudflare
            ? "This instance operates behind Cloudflare edge proxy/tunnel and may use cookies, browser storage, server logs, and third-party service providers (such as Cloudflare, Stripe, OAuth providers, and upstream AI APIs) that process connection IP addresses, account details, form submissions, and usage data."
            : "This instance operates in direct origin ingress mode and may use cookies, browser storage, server logs, and third-party service providers (such as payment processors, OAuth providers, and upstream AI APIs) that process connection IP addresses, account details, form submissions, and usage data."}{" "}
          See our <Link to="/cookies">Cookie Policy</Link>, manage exports or erasure in{" "}
          <Link to="/settings/dataArchive">Data Archive</Link> and <Link to="/settings/privacy">Privacy Settings</Link>,
          or contact <a href={`mailto:${contactEmail}`}>{contactEmail}</a> for privacy inquiries or deletion requests.
        </p>
      </LegalSection>
    </LegalLayout>
  );
}
