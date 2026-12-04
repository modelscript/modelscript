// SPDX-License-Identifier: AGPL-3.0-or-later

import styled from "styled-components";

export const StickyHeader = styled.div`
  display: flex;
  flex-direction: row;
  padding: 16px;
  border-bottom: 1px solid var(--color-border);
  position: sticky;
  top: var(--dev-header-height, 0px);
  z-index: 50;
  backdrop-filter: var(--backdrop-sticky);
  -webkit-backdrop-filter: var(--backdrop-sticky);
  align-items: center;
  background: var(--surface-sticky);
  transition: background-color 0.25s ease;
  color: var(--color-text-heading);
`;

export const CircleIconButton = styled.button<{
  $color?: string | undefined;
  $hoverColor?: string | undefined;
  $hoverBg?: string | undefined;
}>`
  background: none;
  border: none;
  color: ${(props) => props.$color || "var(--color-text-primary)"};
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  transition:
    background-color 0.2s,
    color 0.2s;
  flex-shrink: 0;

  &:hover:not(:disabled) {
    color: ${(props) => props.$hoverColor || "var(--color-text-heading)"};
    background-color: ${(props) => props.$hoverBg || "var(--surface-row-hover, rgba(125, 125, 125, 0.1))"};
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
`;

/**
 * Sticky top-of-column tab strip (Twitter-style). Theme-aware: uses the HUD
 * surface token so it renders correctly in light and dark mode.
 */
export const PageTabBar = styled.div`
  display: flex;
  border-bottom: 1px solid var(--color-border);
  position: sticky;
  top: var(--dev-header-height, 0px);
  z-index: 50;
  backdrop-filter: var(--backdrop-sticky);
  -webkit-backdrop-filter: var(--backdrop-sticky);
  background: var(--surface-sticky);
  transition: background-color 0.25s ease;
`;

export const PageTab = styled.button<{ $active?: boolean | undefined }>`
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 53px;
  padding: 0 16px;
  background: none;
  border: none;
  font: inherit;
  font-size: var(--text-base, 15.5px);
  line-height: var(--leading-base, 23px);
  color: ${(props) => (props.$active ? "var(--color-text-heading)" : "var(--color-text-muted)")};
  font-weight: ${(props) => (props.$active ? 700 : 500)};
  cursor: pointer;
  transition:
    background-color 0.2s,
    color 0.2s;
  position: relative;

  &:hover {
    background-color: var(--surface-row-hover);
    color: var(--color-text-heading);
  }

  &:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px var(--ms-focus-border);
  }

  &::after {
    content: "";
    position: absolute;
    bottom: 0;
    height: 3px;
    width: 48px;
    background: var(--ms-brand);
    border-radius: var(--radius-pill);
    display: ${(props) => (props.$active ? "block" : "none")};
  }
`;
