// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { ArrowLeftIcon, CodeIcon, HomeIcon, PackageIcon, TelescopeIcon } from "@primer/octicons-react";
import { Button, Heading, Text } from "@primer/react";
import { useNavigate } from "react-router-dom";
import styled from "styled-components";
import { useFeatureFlag } from "../FeatureFlagContext";
import { usePageTitle } from "../util/title";

const Container = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
  padding: 48px 24px;
  text-align: center;
`;

const NotFoundCard = styled.div`
  max-width: 520px;
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
`;

const GlitchNumber = styled.div`
  font-size: 72px;
  font-weight: var(--ms-fw-bold, 700);
  letter-spacing: var(--ms-tracking-tight, -0.025em);
  background: linear-gradient(135deg, #a485ff, #00d2ff);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  line-height: 1;
`;

export default function NotFoundPage() {
  usePageTitle("Page Not Found");
  const navigate = useNavigate();
  const hasExplore = useFeatureFlag("explore_page");
  const hasEditor = useFeatureFlag("modelscript_editor");
  const hasPackages = useFeatureFlag("package_browser");

  return (
    <Container>
      <NotFoundCard>
        <GlitchNumber>404</GlitchNumber>
        <Heading as="h1" sx={{ fontSize: 24, m: 0 }}>
          Page not found
        </Heading>
        <Text sx={{ color: "fg.muted", fontSize: 15, maxWidth: 400 }}>
          The page or resource you are looking for doesn't exist, has been removed, or is temporarily unavailable.
        </Text>
        <Box display="flex" gap={3} mt={3} flexWrap="wrap" justifyContent="center">
          <Button leadingVisual={ArrowLeftIcon} onClick={() => navigate(-1)}>
            Go Back
          </Button>
          <Button variant="primary" leadingVisual={HomeIcon} onClick={() => navigate("/")}>
            Return Home
          </Button>
          {hasPackages && (
            <Button leadingVisual={PackageIcon} onClick={() => navigate("/packages")}>
              Browse Packages
            </Button>
          )}
          {hasExplore && (
            <Button leadingVisual={TelescopeIcon} onClick={() => navigate("/explore")}>
              Explore
            </Button>
          )}
          {hasEditor && (
            <Button leadingVisual={CodeIcon} onClick={() => navigate("/editor")}>
              ModelScript Editor
            </Button>
          )}
        </Box>
      </NotFoundCard>
    </Container>
  );
}
