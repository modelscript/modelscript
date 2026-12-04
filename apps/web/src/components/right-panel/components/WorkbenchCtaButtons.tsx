// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { Link } from "react-router-dom";
import styled, { keyframes } from "styled-components";
import { Card, CardHeader, CardTitle, PanelList } from "../styles";

const pipPulse = keyframes`
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.5;
    transform: scale(0.85);
  }
`;

const HeaderBadge = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--color-text-muted);
  background: color-mix(in srgb, var(--color-text-primary) 4%, transparent);
  border: 1px solid var(--color-border-glass);
`;

const ZeroInstallPip = styled.span`
  display: inline-block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background-color: #10b981;
  box-shadow: 0 0 6px rgba(16, 185, 129, 0.7);
  animation: ${pipPulse} 2.2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
  flex-shrink: 0;

  [data-theme="dark"] & {
    background-color: #34d399;
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.85);
  }
`;

const RowArrowIcon = styled.svg`
  color: var(--ms-brand, #0e7490);
  opacity: 0.75;
  flex-shrink: 0;
  transition:
    transform 0.18s ease,
    opacity 0.18s ease;
`;

const WorkbenchRow = styled(Link)`
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  margin: 0 -8px;
  border-radius: 10px;
  border: 1px solid transparent;
  background: transparent;
  text-decoration: none;
  color: inherit;
  transition: background-color 0.15s ease;

  &:hover {
    background-color: var(--surface-row-hover);
    text-decoration: none;
  }

  &:hover ${RowArrowIcon} {
    opacity: 1;
    transform: translate(1.5px, -1.5px);
  }

  &:focus-visible {
    outline: none;
    box-shadow: var(--ms-focus-ring, 0 0 0 3px rgba(161, 161, 170, 0.26));
  }
`;

const IconTile = styled.span`
  width: 34px;
  height: 34px;
  border-radius: 8px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border-subtle);
`;

const EditorIconTile = styled(IconTile)`
  color: var(--ms-brand, #0e7490);
`;

const StudioIconTile = styled(IconTile)`
  color: var(--color-text-muted);
`;

const RowContent = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
`;

const RowTitle = styled.span`
  font-weight: 600;
  font-size: 13px;
  line-height: 18px;
  color: var(--color-text-heading);
`;

const RowSubtitle = styled.span`
  font-size: 12px;
  line-height: 16px;
  color: var(--color-text-muted);
`;

function EditorIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="16 18 22 12 16 6" />
      <polyline points="8 6 2 12 8 18" />
    </svg>
  );
}

function StudioIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  );
}

function ArrowUpRightIcon() {
  return (
    <RowArrowIcon
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 17L17 7" />
      <path d="M7 7h10v10" />
    </RowArrowIcon>
  );
}

export const WorkbenchCtaButtons: React.FC = () => {
  return (
    <Card data-testid="right-panel-workbench-ctas">
      <CardHeader>
        <CardTitle>Workbenches</CardTitle>
        <HeaderBadge>
          <ZeroInstallPip aria-hidden="true" />
          <span>Zero-install</span>
        </HeaderBadge>
      </CardHeader>
      <PanelList>
        <WorkbenchRow to="/editor" data-testid="right-panel-editor-button" aria-label="ModelScript Editor">
          <EditorIconTile>
            <EditorIcon />
          </EditorIconTile>
          <RowContent>
            <RowTitle>Editor</RowTitle>
            <RowSubtitle>Instant WASM sandbox</RowSubtitle>
          </RowContent>
          <ArrowUpRightIcon />
        </WorkbenchRow>
        <WorkbenchRow to="/studio" data-testid="right-panel-studio-button" aria-label="ModelScript Studio">
          <StudioIconTile>
            <StudioIcon />
          </StudioIconTile>
          <RowContent>
            <RowTitle>Studio</RowTitle>
            <RowSubtitle>Full VS Code workspace</RowSubtitle>
          </RowContent>
          <ArrowUpRightIcon />
        </WorkbenchRow>
      </PanelList>
    </Card>
  );
};
