// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { Button, Dialog, Heading, Text } from "@primer/react";
import React from "react";
import { Link } from "react-router-dom";
import { useCapabilities } from "../../../CapabilitiesContext";
import { useInstanceBranding } from "../../../InstanceBrandingContext";
import { interpolateLegalMarkdown, LegalMarkdownRenderer } from "../../../pages/legal/LegalLayout";

export interface LegalModalProps {
  legalModal: "terms" | "privacy" | "cookies" | null;
  onClose: () => void;
}

export const LegalModal: React.FC<LegalModalProps> = ({ legalModal, onClose }) => {
  const branding = useInstanceBranding();
  const { edition, airgapEnforced } = useCapabilities();
  const brandName = branding.instanceName || "ModelScript Network";
  const isAirgapped = airgapEnforced || branding.federationMode === "disabled";

  if (!legalModal) return null;

  const fullPath = legalModal === "terms" ? "/terms" : legalModal === "privacy" ? "/privacy" : "/cookies";
  const rawCustomMarkdown =
    legalModal === "terms"
      ? branding.customTermsMarkdown
      : legalModal === "privacy"
        ? branding.customPrivacyMarkdown
        : branding.customCookiesMarkdown;
  const isOverrideMode = branding.legalPolicyMode === "override" && Boolean(rawCustomMarkdown?.trim());
  const interpolatedOverride = isOverrideMode
    ? interpolateLegalMarkdown(rawCustomMarkdown.trim(), branding, edition)
    : "";

  return (
    <Dialog
      title={
        legalModal === "terms" ? "Terms of Service" : legalModal === "privacy" ? "Privacy Policy" : "Cookie Policy"
      }
      onClose={onClose}
    >
      <Box p={3}>
        {isOverrideMode ? (
          <Box data-testid="legal-modal-override-content">
            <LegalMarkdownRenderer markdown={interpolatedOverride} />
          </Box>
        ) : (
          <>
            {legalModal === "terms" && (
              <Box display="flex" flexDirection="column" gap={2}>
                <Heading as="h4" style={{ fontSize: "15px" }}>
                  Terms of Service &amp; Licensing
                </Heading>
                <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
                  {edition === "fe" ? (
                    <>
                      By using {brandName}, you acknowledge there is <strong>no expectation of privacy</strong> for
                      anything you submit, publish, or run on this public flagship instance, and grant the operator a
                      worldwide, royalty-free license to host, process, display, federate, index, and use your
                      submissions (including training AI or surrogate models). Open-core rights under{" "}
                      <code>AGPL-3.0-or-later</code> remain unrestricted.
                    </>
                  ) : edition === "ee" ? (
                    <>
                      {brandName} is an organization-controlled Enterprise deployment governed by{" "}
                      <code>LicenseRef-ModelScript-Enterprise</code> and your organization&rsquo;s internal policies or
                      commercial agreement. Submissions remain within operator-controlled infrastructure
                      {isAirgapped ? " (air-gapped / zero-egress mode)" : ""} and are not shared with ModelScript
                      upstream or used for external AI or surrogate model training.
                    </>
                  ) : (
                    <>
                      {brandName} is an independently operated instance running ModelScript open-core software (
                      <code>AGPL-3.0-or-later</code>). Public content may be hosted, indexed, and federated (
                      <code>{branding.federationMode}</code>) per the instance operator&rsquo;s rules; ModelScript
                      upstream does not operate this instance or claim rights over your submissions.
                    </>
                  )}
                </Text>
                <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
                  All services, compilers, and simulations are provided &ldquo;AS IS&rdquo; without warranty of any kind
                  {edition === "ee" ? " (except as otherwise provided in an applicable enterprise agreement)" : ""}.
                  Numerical simulations and verification outputs are approximations and must not be relied upon as the
                  sole basis for safety-critical decisions.
                </Text>
              </Box>
            )}
            {legalModal === "privacy" && (
              <Box display="flex" flexDirection="column" gap={2}>
                <Heading as="h4" style={{ fontSize: "15px" }}>
                  {edition === "fe"
                    ? "No Expectation of Privacy"
                    : edition === "ee"
                      ? "Enterprise Data Governance & Privacy"
                      : "Instance Privacy & Federation Visibility"}
                </Heading>
                <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
                  {edition === "fe" ? (
                    <>
                      There is <strong>no expectation of privacy</strong> on {brandName} to the fullest extent permitted
                      by applicable law. Anything you submit, publish, or run should be treated as public and may be
                      stored, indexed, shared, and used to operate and improve ModelScript, including training AI or
                      surrogate models. Do not submit confidential or sensitive information.
                    </>
                  ) : edition === "ee" ? (
                    <>
                      Personal data, models, and simulation artifacts on {brandName} are processed solely within
                      operator-controlled infrastructure{isAirgapped ? " (zero-egress mode)" : ""} under your
                      organization&rsquo;s internal privacy and compliance policies, and are not indexed publicly or
                      used by ModelScript for external AI or surrogate model training.
                    </>
                  ) : (
                    <>
                      {brandName} is an independently operated federated instance (
                      <code>{branding.federationMode}</code>). Public content may be indexed and federated with peer
                      instances, while private account data and retention are governed by the instance operator.
                      ModelScript upstream does not receive or train on this instance&rsquo;s data.
                    </>
                  )}
                </Text>
              </Box>
            )}
            {legalModal === "cookies" && (
              <Box display="flex" flexDirection="column" gap={2}>
                <Heading as="h4" style={{ fontSize: "15px" }}>
                  Cookie &amp; Browser Storage Policy
                </Heading>
                <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
                  {brandName} uses cookies and browser storage (<code>localStorage</code>, <code>sessionStorage</code>,
                  and <code>IndexedDB</code>) for authentication, security, and workspace preferences (including{" "}
                  <code>modelscript_token</code>, <code>ms_csrf_token</code>, <code>oauth_state</code>,{" "}
                  <code>oidc_state</code>, <code>oidc_nonce</code>
                  {branding.ingressMode === "cloudflare" || branding.cloudflareTunnelConfigured
                    ? ", and Cloudflare edge cookies"
                    : ""}
                  ).{" "}
                  {edition === "fe" ? (
                    <>
                      There is <strong>no expectation of privacy</strong> on this public flagship instance.
                    </>
                  ) : edition === "ee" ? (
                    <>
                      Cookies and storage are used strictly for operational authentication and local preferences under
                      your organization&rsquo;s Privacy Policy.
                    </>
                  ) : (
                    <>See this instance&rsquo;s Privacy Policy for data-handling and federation disclosures.</>
                  )}
                </Text>
              </Box>
            )}
          </>
        )}
        <Box display="flex" justifyContent="space-between" alignItems="center" mt={4}>
          <Link
            to={fullPath}
            onClick={onClose}
            style={{ color: "var(--color-accent-cyan, #06b6d4)", fontSize: "13px", fontWeight: 600 }}
          >
            View Full Policy Page &rarr;
          </Link>
          <Button onClick={onClose}>Close</Button>
        </Box>
      </Box>
    </Dialog>
  );
};
