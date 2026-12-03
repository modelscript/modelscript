// SPDX-License-Identifier: AGPL-3.0-or-later

import { LawIcon } from "@primer/octicons-react";
import { Link } from "react-router-dom";
import styledImport from "styled-components";
import { useInstanceBranding } from "../InstanceBrandingContext";
import { usePageTitle } from "../util/title";
import {
  DEFAULT_INSTANCE_RULES,
  InlineCode,
  LegalLayout,
  LegalSection,
  PillBadge,
  type TocItem,
} from "./legal/LegalLayout";

const styled: typeof styledImport = (styledImport as { default?: typeof styledImport }).default ?? styledImport;

const RulesGrid = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 16px 0 24px;
`;

const RuleCard = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 14px;
  padding: 14px 16px;
  border-radius: 12px;
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border);
`;

const RuleNumber = styled.span`
  width: 28px;
  height: 28px;
  border-radius: 9999px;
  background: rgba(6, 182, 212, 0.14);
  border: 1px solid rgba(6, 182, 212, 0.4);
  color: var(--color-accent-cyan, #06b6d4);
  font-size: 13px;
  font-weight: 800;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
`;

const TERMS_TOC: TocItem[] = [
  { id: "terms", label: "Terms of Service" },
  { id: "rules", label: "Server Rules" },
];

export default function TermsPage() {
  usePageTitle("Terms of Service & Server Rules");
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript Network";
  const contactEmail = branding.contactEmail || "admin@modelscript.net";

  const activeRules =
    branding.rules && branding.rules.length > 0
      ? branding.rules.map((r) => ({ id: r.id, text: r.text, hint: r.hint }))
      : DEFAULT_INSTANCE_RULES.map((r, idx) => ({ id: idx + 1, text: r.text, hint: r.hint }));

  const isCustomRules = Boolean(branding.rules && branding.rules.length > 0);

  return (
    <LegalLayout
      activeDoc="terms"
      title="Terms of Service & Server Rules"
      subtitle={`Terms of Service, licensing, no-privacy notice, and server rules for ${brandName}.`}
      icon={<LawIcon size={32} />}
      toc={TERMS_TOC}
      customMarkdown={branding.customTermsMarkdown}
    >
      <LegalSection id="terms">
        <h2>Terms of Service</h2>
        <p>
          ModelScript is maintained by Mohamad Omar Nachawati. Open-core packages (<InlineCode>packages/*</InlineCode>,{" "}
          <InlineCode>languages/*</InlineCode>, and open-core apps) are licensed under{" "}
          <InlineCode>AGPL-3.0-or-later</InlineCode> (with optional Open CASCADE CAD binaries under{" "}
          <InlineCode>LGPL-2.1</InlineCode>), while Enterprise Edition modules (<InlineCode>ee/</InlineCode>) are
          governed by <InlineCode>LicenseRef-ModelScript-Enterprise</InlineCode>; nothing here restricts rights granted
          under applicable open-source licenses. By using <strong>{brandName}</strong>, you acknowledge there is{" "}
          <strong>no expectation of privacy</strong> for anything you submit, publish, or run on this instance (see our{" "}
          <Link to="/privacy">Privacy Policy</Link>), and grant the instance operator a worldwide, royalty-free license
          to host, process, display, federate, index, and use your submissions to operate and improve ModelScript,
          including training AI or surrogate models.
        </p>
        <p>
          <strong>
            ALL SERVICES, COMPILERS, AND SIMULATIONS ON {brandName.toUpperCase()} ARE PROVIDED &ldquo;AS IS&rdquo;
            WITHOUT WARRANTY OF ANY KIND.
          </strong>{" "}
          Numerical simulations and verification outputs are approximations and must not be relied upon as the sole
          basis for safety-critical decisions. To the fullest extent permitted by law, the instance operator, Mohamad
          Omar Nachawati, and ModelScript contributors are not liable for any indirect, incidental, consequential, or
          punitive damages. Contact: <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
        </p>
      </LegalSection>

      <LegalSection id="rules">
        <h2>
          Server Rules{" "}
          <PillBadge $tone={isCustomRules ? "cyan" : "neutral"}>
            {isCustomRules ? "Instance Configured" : "Standard Ruleset"}
          </PillBadge>
        </h2>

        <RulesGrid data-testid="terms-instance-rules-list">
          {activeRules.map((rule, idx) => (
            <RuleCard key={rule.id ?? idx}>
              <RuleNumber>{idx + 1}</RuleNumber>
              <div>
                <div style={{ fontWeight: 700, fontSize: "15px", color: "var(--color-text-heading)" }}>{rule.text}</div>
                {rule.hint && (
                  <div
                    style={{ fontSize: "13.5px", color: "var(--color-text-muted)", marginTop: "4px", lineHeight: 1.5 }}
                  >
                    {rule.hint}
                  </div>
                )}
              </div>
            </RuleCard>
          ))}
        </RulesGrid>
      </LegalSection>
    </LegalLayout>
  );
}
