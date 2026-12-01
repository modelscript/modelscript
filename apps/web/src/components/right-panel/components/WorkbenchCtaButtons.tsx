// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { Link } from "react-router-dom";
import styled, { keyframes } from "styled-components";
import { Card } from "../styles";

const pipPulse = keyframes`
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
    box-shadow: 0 0 8px #34d399;
  }
  50% {
    opacity: 0.55;
    transform: scale(0.85);
    box-shadow: 0 0 3px #34d399;
  }
`;

const WorkbenchesCard = styled(Card)`
  padding: 14px 16px;
`;

const CardHeaderRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
`;

const HeaderTitle = styled.h3`
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--color-text-primary);
  letter-spacing: -0.01em;
`;

const HeaderBadge = styled.span`
  font-size: 11px;
  font-weight: 500;
  color: var(--color-text-muted);
`;

const CtaStack = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
`;

const HeroBtnIcon = styled.svg`
  flex-shrink: 0;
  transition: transform 0.18s ease;
`;

const HeroEditorPip = styled.span`
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background-color: #34d399;
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.85);
  animation: ${pipPulse} 2.2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
  flex-shrink: 0;
`;

const ButtonContent = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
`;

const ButtonTitleRow = styled.div`
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.2;
`;

const PrimarySubtitle = styled.span`
  font-size: 11.5px;
  font-weight: 400;
  color: rgba(255, 255, 255, 0.82);
  line-height: 1.2;
`;

const StudioSubtitle = styled.span`
  font-size: 11.5px;
  font-weight: 400;
  color: var(--color-text-muted);
  line-height: 1.2;
`;

const BaseHeroButton = styled(Link)`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  border-radius: 10px;
  text-decoration: none;
  box-sizing: border-box;
  transition:
    transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
    box-shadow 0.2s ease,
    border-color 0.2s ease,
    background-color 0.2s ease;

  &:focus-visible {
    outline: none;
    box-shadow: var(--ms-focus-ring, 0 0 0 3px rgba(56, 189, 248, 0.35));
  }

  &:hover {
    text-decoration: none;
  }

  &:hover ${HeroBtnIcon} {
    transform: translate(1px, -1px);
  }
`;

const PrimaryHeroButton = styled(BaseHeroButton)`
  color: #ffffff;
  background: linear-gradient(135deg, var(--ms-brand, #0e7490) 0%, #0284c7 52%, #4f46e5 100%);
  border: 1px solid rgba(255, 255, 255, 0.18);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.24),
    0 4px 12px -4px rgba(14, 116, 144, 0.35);

  [data-theme="dark"] & {
    background: linear-gradient(135deg, #0891b2 0%, #0284c7 52%, #6366f1 100%);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.22),
      0 4px 14px -4px rgba(34, 211, 238, 0.28),
      0 2px 8px -2px rgba(99, 102, 241, 0.28);
  }

  &:hover {
    color: #ffffff;
    transform: translateY(-1px);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.32),
      0 6px 16px -4px rgba(34, 211, 238, 0.42),
      0 4px 12px -2px rgba(99, 102, 241, 0.35);
  }
`;

const StudioHeroButton = styled(BaseHeroButton)`
  color: #0f172a;
  background:
    radial-gradient(circle at 20% 20%, rgba(99, 102, 241, 0.12), transparent 70%),
    radial-gradient(circle at 80% 80%, rgba(6, 182, 212, 0.12), transparent 70%), #ffffff;
  border: 1px solid color-mix(in srgb, var(--ms-brand, #0e7490) 35%, #818cf8 45%);
  box-shadow:
    0 1px 2px rgba(15, 23, 42, 0.04),
    0 2px 8px -2px rgba(99, 102, 241, 0.1);

  &:hover {
    transform: translateY(-1px);
    color: #020617;
    border-color: color-mix(in srgb, var(--ms-brand, #0e7490) 55%, #6366f1 65%);
    box-shadow:
      0 2px 5px rgba(15, 23, 42, 0.06),
      0 4px 12px -2px rgba(99, 102, 241, 0.18);
  }

  [data-theme="dark"] & {
    color: #f8fafc;
    background:
      radial-gradient(circle at 20% 20%, rgba(129, 140, 248, 0.28), transparent 70%),
      radial-gradient(circle at 80% 80%, rgba(34, 211, 238, 0.2), transparent 70%), rgba(15, 23, 42, 0.72);
    border-color: color-mix(in srgb, #22d3ee 42%, #818cf8 52%);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.14),
      0 2px 10px -2px rgba(129, 140, 248, 0.28);
  }

  [data-theme="dark"] &:hover {
    color: #ffffff;
    border-color: #22d3ee;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.24),
      0 4px 14px -2px rgba(129, 140, 248, 0.45),
      0 0 12px rgba(34, 211, 238, 0.35);
  }
`;

function ArrowUpRightIcon() {
  return (
    <HeroBtnIcon
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 17L17 7" />
      <path d="M7 7h10v10" />
    </HeroBtnIcon>
  );
}

export const WorkbenchCtaButtons: React.FC = () => {
  return (
    <WorkbenchesCard data-testid="right-panel-workbench-ctas">
      <CardHeaderRow>
        <HeaderTitle>Workbenches</HeaderTitle>
        <HeaderBadge>Zero-install</HeaderBadge>
      </CardHeaderRow>
      <CtaStack>
        <PrimaryHeroButton to="/editor" data-testid="right-panel-editor-button" aria-label="ModelScript Editor">
          <ButtonContent>
            <ButtonTitleRow>
              <HeroEditorPip aria-hidden="true" />
              <span>ModelScript Editor</span>
            </ButtonTitleRow>
            <PrimarySubtitle>Instant WASM sandbox</PrimarySubtitle>
          </ButtonContent>
          <ArrowUpRightIcon />
        </PrimaryHeroButton>
        <StudioHeroButton to="/studio" data-testid="right-panel-studio-button" aria-label="ModelScript Studio">
          <ButtonContent>
            <ButtonTitleRow>
              <span>ModelScript Studio</span>
            </ButtonTitleRow>
            <StudioSubtitle>Full VS Code workspace</StudioSubtitle>
          </ButtonContent>
          <ArrowUpRightIcon />
        </StudioHeroButton>
      </CtaStack>
    </WorkbenchesCard>
  );
};
