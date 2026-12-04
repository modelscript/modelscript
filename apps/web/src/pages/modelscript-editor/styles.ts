// SPDX-License-Identifier: AGPL-3.0-or-later

import styled from "styled-components";

export const ModelScriptEditorContainer = styled.div`
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  max-height: 100dvh;
  background-color: var(--color-canvas-default);
  overflow: hidden;
  position: relative;
`;

/*
 * Topbar control metrics. Every interactive control in the bar shares one
 * height and one radius family so the bar reads as a single, calm surface.
 */
const CONTROL_H = "28px";
const RADIUS_OUTER = "8px";
const RADIUS_INNER = "6px";

/**
 * Floating workbench topbar.
 *
 * Three-column grid: [document] [search + views] [actions]. The left column
 * absorbs remaining space (truncating the title when narrow), while the search
 * bar, view switcher, and actions align cleanly to the right without clipping.
 */
export const ModelScriptEditorNavbar = styled.header`
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  height: 48px;
  min-height: 48px;
  background-color: var(--ms-surface-glass, rgba(255, 255, 255, 0.94));
  backdrop-filter: blur(14px) saturate(1.2);
  -webkit-backdrop-filter: blur(14px) saturate(1.2);
  border: 1px solid var(--ms-border, rgba(15, 23, 42, 0.12));
  border-radius: 12px;
  box-shadow:
    0 1px 0 rgba(255, 255, 255, 0.04) inset,
    0 4px 12px -4px rgba(15, 23, 42, 0.18),
    0 1px 2px rgba(15, 23, 42, 0.08);
  display: grid;
  grid-template-columns: minmax(140px, 1fr) auto max-content;
  align-items: center;
  padding: 0 10px;
  column-gap: 10px;
  z-index: 40;
  container-type: inline-size;
  overflow: hidden;

  @media (max-width: 768px) {
    position: relative;
    top: auto;
    left: auto;
    right: auto;
    margin: 8px 8px 0;
    width: calc(100% - 16px);
    height: auto;
    min-height: 44px;
    box-sizing: border-box;
    flex-shrink: 0;
    padding: 6px 8px;
    row-gap: 6px;
    column-gap: 6px;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "left right"
      "center center";

    .nav-hide-mobile-run {
      display: none !important;
    }
  }

  .nav-sidebar-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: ${CONTROL_H};
    width: ${CONTROL_H};
    padding: 0;
    border-radius: ${RADIUS_INNER};
    border: 1px solid transparent;
    background: transparent;
    color: var(--ms-text-2, var(--fgColor-muted));
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color 0.15s ease,
      border-color 0.15s ease,
      color 0.15s ease;
  }

  .nav-sidebar-toggle:hover {
    background: var(--ms-surface-hover, rgba(125, 125, 125, 0.08));
    color: var(--ms-text-1, var(--fgColor-default));
  }

  .nav-sidebar-toggle-label {
    display: none;
  }

  @media (max-width: 768px) {
    .nav-sidebar-toggle {
      width: auto;
      padding: 0 9px;
      gap: 5px;
      border-radius: ${RADIUS_OUTER};
      border: 1px solid color-mix(in srgb, var(--ms-brand, #0891b2) 35%, var(--ms-border, rgba(15, 23, 42, 0.14)));
      background: var(--ms-brand-soft, rgba(8, 145, 178, 0.12));
      color: var(--ms-text-1, var(--fgColor-default));
    }
    .nav-sidebar-toggle-label {
      display: inline;
    }
  }

  @container (max-width: 1420px) {
    .nav-hide-xl {
      display: none !important;
    }
    /* Collapse labelled buttons to icon-only. Target only the text node so the
       leading icon (also wrapped in a span by Primer) stays visible. */
    .nav-icon-only-xl [data-component="text"] {
      display: none !important;
    }
  }

  @container (max-width: 1240px) {
    .nav-hide-lg {
      display: none !important;
    }
  }

  @container (max-width: 960px) {
    .nav-hide-md {
      display: none !important;
    }
  }

  @container (max-width: 768px) {
    .nav-hide-sm {
      display: none !important;
    }
    .nav-icon-only-sm [data-component="text"] {
      display: none !important;
    }
  }

  @container (max-width: 520px) {
    .nav-hide-xs {
      display: none !important;
    }
    .nav-show-xs {
      display: inline !important;
    }
  }

  @media (max-width: 640px) {
    .nav-hide-xs {
      display: none !important;
    }
    .nav-show-xs {
      display: inline !important;
    }
  }
`;

export const NavLeft = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  justify-self: start;
  width: 100%;

  @media (max-width: 768px) {
    grid-area: left;
    gap: 4px;
  }
`;

/** Right-aligned search trigger + workbench view switcher. */
export const NavCenter = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  justify-self: end;
  min-width: 0;
  gap: 4px;

  @media (max-width: 768px) {
    grid-area: center;
    width: 100%;
    justify-self: stretch;
    justify-content: flex-start;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;

    &::-webkit-scrollbar {
      display: none;
    }
  }

  ul[data-size="small"] {
    background: var(--ms-bg, var(--color-canvas-default, var(--bgColor-default)));
    border: 1px solid var(--ms-border, var(--borderColor-default));
    border-radius: ${RADIUS_OUTER};
    padding: 2px;
    gap: 2px;
    height: ${CONTROL_H};
    box-sizing: border-box;
    flex-shrink: 0;
  }

  /* Hide Primer v38's anchor-positioned ::before knob so it doesn't draw an inner border */
  ul[data-size="small"]::before {
    display: none !important;
  }

  li {
    margin: 0 !important;
  }

  li::after {
    display: none !important; /* Remove harsh 1px tick separators */
  }

  ul[data-size="small"] button {
    border: none !important;
    outline: none;
    border-radius: ${RADIUS_INNER} !important;
    font-size: 12px !important;
    font-weight: 500 !important;
    color: var(--ms-text-2, var(--fgColor-muted)) !important;
    background: transparent !important;
    transition:
      background-color 0.15s ease,
      color 0.15s ease !important;
    height: 100% !important;
    min-width: 26px !important;
    padding: 0 7px !important;
    white-space: nowrap !important;
    box-sizing: border-box !important;
  }

  @container (max-width: 1360px) {
    ul[data-size="small"] button {
      padding: 0 6px !important;
    }
  }

  ul[data-size="small"] button:focus-visible {
    outline: 2px solid var(--ms-focus-border, #52525b) !important;
    outline-offset: 1px;
  }

  ul[data-size="small"] button span,
  ul[data-size="small"] button [class*="Content"],
  ul[data-size="small"] button [class*="Content"] * {
    border: none !important;
    outline: none !important;
    box-shadow: none !important;
    background: transparent !important;
  }

  ul[data-size="small"] button [class*="Content"] {
    padding: 0 !important;
    gap: 5px !important;
  }

  /* Prevent Primer's hidden bold-width pseudo-element from causing jitter */
  [class*="Text"]::after,
  .segmentedControl-text::after {
    display: none !important;
  }

  ul[data-size="small"] button:not([aria-pressed="true"]):hover {
    background-color: transparent !important;
    color: var(--ms-text-1, var(--fgColor-default)) !important;
  }

  /*
   * Active segment: soft brand-tinted pill matching the landing page verifier
   * (HomePolyglotSandbox.vue .sb-view-btn.active).
   * Primer marks the selected segment with aria-pressed.
   */
  ul[data-size="small"] button[aria-pressed="true"] {
    background: var(--ms-brand-soft, rgba(8, 145, 178, 0.14)) !important;
    border-color: transparent !important;
    box-shadow: none !important;
    color: var(--ms-brand, #0891b2) !important;
    font-weight: 600 !important;
  }

  ul[data-size="small"] button[aria-pressed="true"] svg {
    color: var(--ms-brand, #0891b2) !important;
    fill: var(--ms-brand, #0891b2) !important;
  }
`;

export const SplitToggleButton = styled.button<{ $active?: boolean }>`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: ${CONTROL_H};
  width: ${CONTROL_H};
  padding: 0;
  border-radius: ${RADIUS_OUTER};
  font-family: inherit;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease;
  box-sizing: border-box;
  user-select: none;
  flex-shrink: 0;
  background: ${(props) => (props.$active ? "var(--ms-bg-elv, #ffffff)" : "transparent")};
  border: 1px solid ${(props) => (props.$active ? "var(--ms-border, rgba(15, 23, 42, 0.12))" : "transparent")};
  box-shadow: ${(props) => (props.$active ? "0 1px 2px rgba(15, 23, 42, 0.1)" : "none")};
  color: ${(props) => (props.$active ? "var(--ms-brand, #0891b2)" : "var(--ms-text-2, var(--fgColor-muted))")};

  svg {
    fill: currentColor;
    flex-shrink: 0;
  }

  &:hover:not(:disabled) {
    background: ${(props) => (props.$active ? "var(--ms-bg-elv, #ffffff)" : "var(--ms-surface-hover)")};
    color: ${(props) => (props.$active ? "var(--ms-brand, #0891b2)" : "var(--ms-text-1, var(--fgColor-default))")};
  }

  &:focus-visible {
    outline: 2px solid var(--ms-focus-border, #52525b);
    outline-offset: 1px;
  }

  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
`;

export const VrToggleButton = styled.button<{ $active?: boolean }>`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: ${CONTROL_H};
  padding: 0 9px;
  border-radius: ${RADIUS_OUTER};
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease,
    box-shadow 0.15s ease;
  box-sizing: border-box;
  user-select: none;
  flex-shrink: 0;
  background: ${(props) =>
    props.$active ? "linear-gradient(135deg, #6366f1 0%, #0891b2 100%)" : "var(--ms-bg-inset, rgba(15, 23, 42, 0.04))"};
  border: 1px solid
    ${(props) => (props.$active ? "rgba(129, 140, 248, 0.75)" : "var(--ms-border, rgba(15, 23, 42, 0.12))")};
  box-shadow: ${(props) => (props.$active ? "0 2px 10px rgba(99, 102, 241, 0.32)" : "none")};
  color: ${(props) => (props.$active ? "#ffffff" : "var(--ms-text-2, var(--fgColor-muted))")};

  svg {
    flex-shrink: 0;
  }

  &:hover:not(:disabled) {
    background: ${(props) =>
      props.$active
        ? "linear-gradient(135deg, #4f46e5 0%, #0e7490 100%)"
        : "var(--ms-surface-hover, rgba(125, 125, 125, 0.08))"};
    color: ${(props) => (props.$active ? "#ffffff" : "var(--ms-text-1, var(--fgColor-default))")};
  }

  &:focus-visible {
    outline: 2px solid var(--ms-focus-border, #52525b);
    outline-offset: 1px;
  }

  @container (max-width: 1360px) {
    padding: 0 7px;
    .vr-label {
      display: none;
    }
  }

  @container (max-width: 640px) {
    display: none;
  }
`;

export const NavRight = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  justify-self: end;
  gap: 4px;
  white-space: nowrap;

  /* Normalise every Primer button in the action cluster to the shared metrics */
  button[data-size="small"] {
    height: ${CONTROL_H};
    border-radius: ${RADIUS_OUTER};
  }

  @media (max-width: 768px) {
    grid-area: right;
    gap: 2px;
  }
`;

export const BrandLink = styled.a`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  min-width: 22px;
  text-decoration: none;
  color: var(--color-fg-default);
  border-radius: ${RADIUS_INNER};
  cursor: pointer;
  transition: opacity 0.15s ease;

  &:hover {
    text-decoration: none;
    opacity: 0.8;
  }

  &:focus-visible {
    outline: 2px solid var(--ms-focus-border, #52525b);
    outline-offset: 2px;
  }
`;

/** Neutral tier badge — kept quiet so it doesn't compete with the Run CTA. */
export const BrandTierBadge = styled.span`
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  padding: 1px 4px;
  border-radius: 4px;
  background: transparent;
  border: 1px solid var(--ms-border, rgba(15, 23, 42, 0.12));
  color: var(--ms-text-3, var(--fgColor-muted));
  line-height: 12px;
  flex-shrink: 0;
`;

export const Badge = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--ms-brand-soft);
  color: var(--ms-link);
  border: 1px solid color-mix(in srgb, var(--ms-brand) 30%, transparent);
  font-weight: 600;

  @media (max-width: 600px) {
    display: none;
  }
`;

export const NavText = styled.span`
  @media (max-width: 640px) {
    display: none;
  }
`;

/** Document identity block: editable title + muted language metadata. */
export const DocIdentity = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
`;

export const DocTitleInput = styled.input`
  min-width: 140px;
  max-width: 100%;
  flex: 0 1 auto;
  height: ${CONTROL_H};
  padding: 0 6px;
  margin: 0 0 0 -6px;
  border: 1px solid transparent;
  border-radius: ${RADIUS_INNER};
  background: transparent;
  color: var(--ms-text-1, var(--fgColor-default));
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.005em;
  text-overflow: ellipsis;
  field-sizing: content;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;

  @media (max-width: 1520px) {
    min-width: 80px;
  }

  @media (max-width: 640px) {
    min-width: 3ch;
  }

  &:hover {
    background: var(--ms-surface-hover);
  }

  &:focus {
    outline: none;
    background: var(--ms-bg-elv, #ffffff);
    border-color: var(--ms-focus-border, #52525b);
    box-shadow: var(--ms-focus-ring, 0 0 0 3px rgba(82, 82, 91, 0.2));
  }
`;

export const DocMeta = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 500;
  color: var(--ms-text-3, var(--fgColor-muted));
  user-select: none;

  @container (max-width: 1180px) {
    display: none;
  }
`;

export const EditorArea = styled.main`
  flex: 1 1 0%;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-height: 0;
  position: relative;
  overflow: hidden;
`;

export const NavDivider = styled.span`
  width: 1px;
  height: 16px;
  background: var(--ms-border, rgba(0, 0, 0, 0.12));
  flex-shrink: 0;
  margin: 0 4px;
  @container (max-width: 900px) {
    display: none;
  }
`;

/** ⌘K command-palette trigger styled as a compact search field. */
export const SearchTrigger = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: ${CONTROL_H};
  min-width: 136px;
  padding: 0 5px 0 8px;
  border-radius: ${RADIUS_OUTER};
  border: 1px solid var(--ms-border, rgba(0, 0, 0, 0.12));
  background: var(--ms-bg-inset, rgba(0, 0, 0, 0.03));
  color: var(--ms-text-3, var(--color-fg-muted));
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease,
    border-color 0.15s ease;
  user-select: none;
  box-sizing: border-box;

  .search-label {
    flex: 1;
    text-align: left;
  }

  &:hover {
    color: var(--ms-text-1, var(--color-fg-default));
    background: var(--ms-bg-elv, transparent);
  }

  &:focus-visible {
    outline: 2px solid var(--ms-focus-border, #52525b);
    outline-offset: 1px;
  }

  kbd {
    font-size: 10px;
    font-family: inherit;
    font-weight: 500;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--ms-bg-elv, #ffffff);
    border: 1px solid var(--ms-border, rgba(0, 0, 0, 0.08));
    color: var(--ms-text-3, var(--color-fg-muted));
    letter-spacing: 0;
    line-height: 14px;
  }

  /* Collapse to an icon-only button on narrower bars */
  @container (max-width: 1420px) {
    min-width: 0;
    width: ${CONTROL_H};
    padding: 0;
    justify-content: center;
    border-color: transparent;
    background: transparent;
    .search-label,
    kbd {
      display: none !important;
    }
    &:hover {
      background: var(--ms-surface-hover);
    }
  }
`;
