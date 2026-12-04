// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { MarkGithubIcon } from "@primer/octicons-react";
import { Text } from "@primer/react";
import React from "react";
import { useNavigate } from "react-router-dom";
import { useFeatureFlag } from "../../../FeatureFlagContext";
import { useInstanceBranding } from "../../../InstanceBrandingContext";
import { Card, CardHeader, CardTitle, ProviderButton } from "../styles";

export const AuthPromptCard: React.FC = () => {
  const navigate = useNavigate();
  const hasSignup = useFeatureFlag("user_signup");
  const branding = useInstanceBranding();
  const brandName =
    !branding.instanceName || branding.instanceName === "ModelScript" || branding.instanceName === "ModelScript Network"
      ? "ModelScript Network"
      : branding.instanceName;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Join {brandName}</CardTitle>
      </CardHeader>
      <Text
        as="p"
        color="var(--color-text-muted)"
        style={{ fontSize: "12.5px", margin: "0 0 12px 0", lineHeight: 1.4 }}
      >
        Simulate physical systems, export FMUs, and collaborate with engineers worldwide.
      </Text>
      <Box display="flex" flexDirection="column" gap={2}>
        <ProviderButton onClick={() => (window.location.href = "/api/v1/auth/login/github")}>
          <MarkGithubIcon size={16} />
          Continue with GitHub
        </ProviderButton>
        {hasSignup && (
          <button
            onClick={() => navigate("/signup")}
            style={{
              height: 36,
              background: "var(--gradient-cta)",
              color: "white",
              border: "none",
              borderRadius: 9999,
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
              width: "100%",
              boxShadow: "var(--ms-brand-shadow)",
            }}
          >
            Create Free Account
          </button>
        )}
      </Box>
      <Box
        mt={3}
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          gap: "6px",
          fontSize: "12px",
        }}
      >
        <span style={{ color: "var(--color-text-muted)" }}>Already have an account?</span>
        <button
          onClick={() => navigate("/login")}
          style={{
            background: "none",
            border: "none",
            color: "var(--color-accent-cyan)",
            fontSize: "12px",
            fontWeight: 600,
            cursor: "pointer",
            padding: 0,
            display: "inline-flex",
            alignItems: "center",
            gap: "2px",
          }}
        >
          Sign in →
        </button>
      </Box>
    </Card>
  );
};
