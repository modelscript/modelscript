// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { SearchIcon } from "@primer/octicons-react";
import { Text } from "@primer/react";
import React, { useMemo, useState } from "react";
import styled from "styled-components";
import { useVisibleModelScriptEditorLanguages } from "../../modelscript-editor/constants";
import {
  formatMaturityLabel,
  getLanguageMaturityTier,
  getLanguageTileIconUrl,
  launchLanguageInVsCode,
  sortStudioLanguages,
  type LanguageMaturityTier,
} from "../languageTiles";

const SectionWrapper = styled.section`
  border-top: 1px solid var(--color-border);
  padding: 16px 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
`;

const SearchRow = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  padding: 6px 10px;

  &:focus-within {
    border-color: var(--ms-focus-border, #a1a1aa);
    box-shadow: var(--ms-focus-ring);
  }

  input {
    flex: 1;
    border: none;
    background: transparent;
    color: var(--color-text-primary);
    font-size: 13px;
    outline: none;
  }
`;

const LanguageTilesGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;

  @media (max-width: 720px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  @media (max-width: 440px) {
    grid-template-columns: 1fr;
  }
`;

const TileCardBox = styled.div`
  position: relative;
  width: 100%;
  height: 92px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-canvas-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease,
    background-color 0.15s ease;
`;

const LanguageTileButton = styled.button`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  text-align: center;
  color: inherit;
  min-width: 0;

  &:hover ${TileCardBox} {
    border-color: var(--color-accent-cyan, #38bdf8);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.14);
  }

  &:focus-visible {
    outline: none;
  }

  &:focus-visible ${TileCardBox} {
    outline: 2px solid var(--ms-focus-border, #52525b);
    outline-offset: 2px;
  }
`;

const MATURITY_BADGE_COLORS: Record<LanguageMaturityTier, { text: string; bg: string; border: string }> = {
  beta: {
    text: "#10b981",
    bg: "rgba(16, 185, 129, 0.14)",
    border: "rgba(16, 185, 129, 0.35)",
  },
  alpha: {
    text: "#38bdf8",
    bg: "rgba(56, 189, 248, 0.14)",
    border: "rgba(56, 189, 248, 0.35)",
  },
  "pre-alpha": {
    text: "#f59e0b",
    bg: "rgba(245, 158, 11, 0.14)",
    border: "rgba(245, 158, 11, 0.35)",
  },
};

const MaturityPill = styled.span<{ $tier: LanguageMaturityTier }>`
  position: absolute;
  top: 8px;
  right: 8px;
  font-size: 10px;
  font-weight: 700;
  font-family: var(--font-mono, monospace);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  line-height: 1.2;
  padding: 2px 7px;
  border-radius: 999px;
  color: ${({ $tier }) => MATURITY_BADGE_COLORS[$tier].text};
  background: ${({ $tier }) => MATURITY_BADGE_COLORS[$tier].bg};
  border: 1px solid ${({ $tier }) => MATURITY_BADGE_COLORS[$tier].border};
`;

const TileLabelGroup = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  width: 100%;
  min-width: 0;
  padding: 0 4px;
`;

const LanguageTitle = styled.span`
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--color-text-primary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
`;

const LanguageExt = styled.span`
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  color: var(--color-text-muted);
`;

export const StudioLanguageTiles: React.FC = () => {
  const visibleLanguages = useVisibleModelScriptEditorLanguages();
  const [searchQuery, setSearchQuery] = useState("");

  const sortedLanguages = useMemo(() => sortStudioLanguages(visibleLanguages), [visibleLanguages]);

  const filteredLanguages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sortedLanguages;
    return sortedLanguages.filter((lang) => {
      const tier = getLanguageMaturityTier(lang.id);
      const tierLabel = formatMaturityLabel(tier).toLowerCase();
      return (
        lang.label.toLowerCase().includes(q) ||
        lang.id.toLowerCase().includes(q) ||
        lang.ext.toLowerCase().includes(q) ||
        tier.includes(q) ||
        tierLabel.includes(q)
      );
    });
  }, [searchQuery, sortedLanguages]);

  return (
    <SectionWrapper data-testid="studio-language-tiles-section">
      <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
        <Text
          style={{
            fontSize: "12px",
            fontWeight: 700,
            textTransform: "uppercase",
            letterSpacing: "0.06em",
            color: "var(--color-text-muted)",
          }}
        >
          Supported Languages ({filteredLanguages.length})
        </Text>
      </Box>

      <SearchRow>
        <SearchIcon size={14} fill="var(--color-text-muted)" />
        <input
          type="text"
          placeholder="Filter languages by name, extension, or maturity (e.g. Modelica, .sysml, Alpha, Pre-Alpha)..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          aria-label="Filter supported languages"
        />
      </SearchRow>

      {filteredLanguages.length === 0 ? (
        <Box p={3} color="var(--color-text-muted)" style={{ fontSize: "13px" }}>
          No languages match "{searchQuery}". Try clearing the search filter.
        </Box>
      ) : (
        <LanguageTilesGrid data-testid="studio-language-tiles-grid">
          {filteredLanguages.map((lang) => {
            const tier = getLanguageMaturityTier(lang.id);
            const maturityLabel = formatMaturityLabel(tier);
            const iconUrl = getLanguageTileIconUrl(lang);
            return (
              <LanguageTileButton
                key={lang.id}
                type="button"
                data-testid={`studio-lang-tile-${lang.id}`}
                onClick={() => launchLanguageInVsCode(lang)}
                title={`Open ${lang.label} (${maturityLabel}) starter workspace in VS Code Studio`}
                aria-label={`Open ${lang.label} (${maturityLabel}) workspace in Studio`}
              >
                <TileCardBox>
                  <img src={iconUrl} alt="" width={40} height={40} loading="lazy" />
                  <MaturityPill $tier={tier}>{maturityLabel}</MaturityPill>
                </TileCardBox>
                <TileLabelGroup>
                  <LanguageTitle>{lang.label}</LanguageTitle>
                  <LanguageExt>{lang.ext}</LanguageExt>
                </TileLabelGroup>
              </LanguageTileButton>
            );
          })}
        </LanguageTilesGrid>
      )}
    </SectionWrapper>
  );
};
