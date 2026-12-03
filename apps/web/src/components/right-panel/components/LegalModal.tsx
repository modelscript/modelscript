// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { Button, Dialog, Heading, Text } from "@primer/react";
import React from "react";
import { Link } from "react-router-dom";
import { useInstanceBranding } from "../../../InstanceBrandingContext";

export interface LegalModalProps {
  legalModal: "terms" | "privacy" | "cookies" | null;
  onClose: () => void;
}

export const LegalModal: React.FC<LegalModalProps> = ({ legalModal, onClose }) => {
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript Network";

  if (!legalModal) return null;

  const fullPath = legalModal === "terms" ? "/terms" : legalModal === "privacy" ? "/privacy" : "/cookies";

  return (
    <Dialog
      title={
        legalModal === "terms" ? "Terms of Service" : legalModal === "privacy" ? "Privacy Policy" : "Cookie Policy"
      }
      onClose={onClose}
    >
      <Box p={3}>
        {legalModal === "terms" && (
          <Box display="flex" flexDirection="column" gap={2}>
            <Heading as="h4" style={{ fontSize: "15px" }}>
              Terms of Service &amp; Licensing
            </Heading>
            <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
              By using {brandName}, you acknowledge there is <strong>no expectation of privacy</strong> for anything you
              submit, publish, or run, and grant the operator a worldwide, royalty-free license to host, process,
              display, federate, index, and use your submissions (including training AI or surrogate models). Open-core
              rights under <code>AGPL-3.0-or-later</code> remain unrestricted.
            </Text>
            <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
              All services, compilers, and simulations are provided &ldquo;AS IS&rdquo; without warranty of any kind.
            </Text>
          </Box>
        )}
        {legalModal === "privacy" && (
          <Box display="flex" flexDirection="column" gap={2}>
            <Heading as="h4" style={{ fontSize: "15px" }}>
              No Expectation of Privacy
            </Heading>
            <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
              There is <strong>no expectation of privacy</strong> on {brandName} to the fullest extent permitted by
              applicable law. Anything you submit, publish, or run should be treated as public and may be stored,
              indexed, shared, and used to operate and improve ModelScript, including training AI or surrogate models.
              Do not submit confidential or sensitive information.
            </Text>
          </Box>
        )}
        {legalModal === "cookies" && (
          <Box display="flex" flexDirection="column" gap={2}>
            <Heading as="h4" style={{ fontSize: "15px" }}>
              Cookie &amp; Browser Storage Policy
            </Heading>
            <Text as="p" color="var(--color-fg-muted)" style={{ fontSize: "13px", lineHeight: 1.5 }}>
              {brandName} uses cookies and browser storage (<code>localStorage</code>, <code>sessionStorage</code>, and{" "}
              <code>IndexedDB</code>) for authentication, security, and workspace preferences (including{" "}
              <code>modelscript_token</code>, <code>ms_csrf_token</code>, <code>oauth_state</code>,{" "}
              <code>oidc_state</code>, <code>oidc_nonce</code>, and Cloudflare edge cookies when proxied). There is{" "}
              <strong>no expectation of privacy</strong> on hosted instances.
            </Text>
          </Box>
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
