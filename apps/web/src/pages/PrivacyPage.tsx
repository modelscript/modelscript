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
  const { edition, airgapEnforced } = useCapabilities();
  const hasOpenData = useFeatureFlag("public_open_data");
  const isFlagshipEdition = edition === "fe";
  const isEnterpriseEdition = edition === "ee";
  const isAirgapped = airgapEnforced || branding.federationMode === "disabled";
  const brandName = branding.instanceName || "ModelScript Network";
  const contactEmail =
    branding.contactEmail || (edition === "fe" ? "contact@modelscript.org" : "admin@modelscript.net");
  const isCloudflare = branding.ingressMode === "cloudflare" || Boolean(branding.cloudflareTunnelConfigured);

  const subtitle = isFlagshipEdition
    ? `Public-database notice, no-expectation-of-privacy disclosure, and data handling for ${brandName}.`
    : isEnterpriseEdition
      ? `Enterprise data governance, ingress posture, and privacy disclosure for ${brandName}.`
      : `Data handling, federation visibility, and ingress disclosure for ${brandName}.`;

  return (
    <LegalLayout
      activeDoc="privacy"
      title="Privacy Policy"
      subtitle={subtitle}
      icon={<ShieldCheckIcon size={32} />}
      toc={PRIVACY_TOC}
      customMarkdown={branding.customPrivacyMarkdown}
    >
      {isFlagshipEdition ? (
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
      ) : isEnterpriseEdition ? (
        <TldrBox>
          <p style={{ margin: 0 }}>
            <strong>Enterprise / Corporate Deployment Active:</strong> Data, models, and simulation artifacts stay
            within operator-controlled infrastructure{isAirgapped ? " (air-gapped / zero-egress mode)" : ""}, with no
            outbound telemetry or external AI/surrogate model training by ModelScript.
          </p>
        </TldrBox>
      ) : (
        <TldrBox>
          <p style={{ margin: 0 }}>
            <strong>Independent Federated Instance:</strong> <strong>{brandName}</strong> is operated independently by
            its local administration (not by <InlineCode>modelscript.net</InlineCode>). Federation is currently set to{" "}
            <InlineCode>{branding.federationMode}</InlineCode>, and ModelScript upstream does not receive or train on
            this instance&rsquo;s data.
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
        {isFlagshipEdition ? (
          <p>
            There is <strong>no expectation of privacy</strong> on <strong>{brandName}</strong> to the fullest extent
            permitted by applicable law. Anything you submit, publish, or run on this instance should be treated as
            public and may be stored, indexed (including in <InlineCode>llms.txt</InlineCode>), federated, shared, and
            used to operate and improve ModelScript, including training AI or surrogate models. Do not submit
            confidential or sensitive information.
          </p>
        ) : isEnterpriseEdition ? (
          <p>
            Personal data, models, and simulation artifacts on <strong>{brandName}</strong> are processed solely by the
            instance operator under its internal privacy, retention, and regulatory compliance policies (and any
            applicable enterprise agreement or DPA), and are not indexed publicly or used by ModelScript for external AI
            or surrogate model training.
          </p>
        ) : (
          <p>
            Public posts, packages, and models submitted on <strong>{brandName}</strong> should be treated as public and
            may be stored, indexed, and federated with remote peers according to the instance&rsquo;s federation
            settings (<InlineCode>{branding.federationMode}</InlineCode>). Private account data and retention are
            controlled by the instance operator; do not submit confidential or regulated information unless authorized
            by the operator.
          </p>
        )}
        <p>
          {isEnterpriseEdition && isAirgapped
            ? "This instance operates in zero-egress direct origin ingress mode inside an isolated network enclave; authentication cookies, browser storage, and server logs remain confined to operator-controlled infrastructure."
            : isCloudflare
              ? "This instance operates behind Cloudflare edge proxy/tunnel and may use cookies, browser storage, server logs, and third-party service providers (such as Cloudflare, Stripe, OAuth providers, and upstream AI APIs) that process connection IP addresses, account details, form submissions, and usage data."
              : "This instance operates in direct origin ingress mode and may use cookies, browser storage, server logs, and configured service providers (such as payment processors, OAuth providers, and upstream AI APIs) that process connection IP addresses, account details, form submissions, and usage data."}{" "}
          See our <Link to="/cookies">Cookie Policy</Link>, manage exports or erasure in{" "}
          <Link to="/settings/dataArchive">Data Archive</Link> and <Link to="/settings/privacy">Privacy Settings</Link>,
          or contact <a href={`mailto:${contactEmail}`}>{contactEmail}</a> for privacy inquiries or deletion requests.
        </p>
        <p>
          <strong>First-Party Cookieless Analytics:</strong> When enabled, ModelScript collects first-party aggregate
          page view, referrer-hostname, and client-error metrics without analytics cookies or raw IP persistence. Daily
          unique counts use an ephemeral RAM-only rotating HMAC salt, and geographic breakdowns apply small-cell
          k-anonymity suppression (rolling up regions below 5 views and countries below 3 views). Because these metrics
          are strictly cookieless and non-identifying, <InlineCode>Sec-GPC</InlineCode> and <InlineCode>DNT</InlineCode>{" "}
          signals are counted as anonymous aggregates.
          {hasOpenData && (
            <>
              {" "}
              Aggregate statistics and CSV/JSON exports are published publicly under CC0-1.0 at{" "}
              <Link to="/stats">/stats</Link> and <Link to="/open-data">/open-data</Link>.
            </>
          )}
        </p>
      </LegalSection>
    </LegalLayout>
  );
}
