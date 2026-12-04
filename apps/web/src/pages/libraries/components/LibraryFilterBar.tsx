// SPDX-License-Identifier: AGPL-3.0-or-later

import { GlobeIcon, PlusIcon, SearchIcon, SortAscIcon, XCircleFillIcon } from "@primer/octicons-react";
import { ActionList, ActionMenu, Button, CounterLabel, SegmentedControl, TextInput } from "@primer/react";
import React, { useEffect, useRef } from "react";
import { scrollToTop } from "../../../components/ScrollToTop";
import type { SortOption } from "../../../util/package-helpers";
import { DOMAIN_OPTIONS } from "../constants";
import {
  HeaderActionsGroup,
  HeaderControlsRow,
  HeaderTitle,
  HeaderTitleGroup,
  HeaderTopRow,
  PackagesHeader,
  SearchKbdHint,
} from "../styles";

export interface LibraryFilterBarProps {
  displayedCount: number;
  loading: boolean;
  onOpenPublishModal: () => void;
  searchInput: string;
  setSearchInput: (value: string) => void;
  onClearSearch: () => void;
  sortBy: SortOption;
  onSortChange: (sort: SortOption) => void;
  domainFilter: string;
  onDomainFilterChange: (domain: string) => void;
  activeTab?: "all" | "my" | undefined;
  onTabChange?: ((tab: "all" | "my") => void) | undefined;
  showScopeTabs?: boolean | undefined;
  pendingTransfersCount?: number | undefined;
}

export const LibraryFilterBar: React.FC<LibraryFilterBarProps> = ({
  displayedCount,
  loading,
  onOpenPublishModal,
  searchInput,
  setSearchInput,
  onClearSearch,
  sortBy,
  onSortChange,
  domainFilter,
  onDomainFilterChange,
  activeTab = "all",
  onTabChange,
  showScopeTabs = false,
  pendingTransfersCount = 0,
}) => {
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const active = document.activeElement;
        const tag = active?.tagName.toLowerCase();
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          (active as HTMLElement | null)?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const activeDomainObj = DOMAIN_OPTIONS.find((d) => d.id === domainFilter) ?? DOMAIN_OPTIONS[0];
  const ActiveDomainIcon = activeDomainObj?.icon ?? GlobeIcon;

  const sortOptions: { value: SortOption; label: string }[] = [
    { value: "recommended", label: "Recommended" },
    { value: "downloads", label: "Most Downloaded" },
    { value: "dependents", label: "Most Dependents" },
    { value: "recent", label: "Recently Updated" },
    { value: "name", label: "Alphabetical (A–Z)" },
  ];
  const activeSortLabel = sortOptions.find((o) => o.value === sortBy)?.label ?? "Recommended";

  return (
    <PackagesHeader>
      <HeaderTopRow>
        <HeaderTitleGroup>
          <HeaderTitle>Packages</HeaderTitle>
          {!loading && (
            <CounterLabel title={`${displayedCount} package${displayedCount !== 1 ? "s" : ""}`}>
              {displayedCount}
            </CounterLabel>
          )}
        </HeaderTitleGroup>

        <HeaderActionsGroup>
          {showScopeTabs && onTabChange && (
            <SegmentedControl
              size="small"
              aria-label="Package scope"
              onChange={(idx) => {
                const target = idx === 0 ? "all" : "my";
                if (target === activeTab) {
                  scrollToTop({ smooth: true });
                } else {
                  onTabChange(target);
                  scrollToTop({ smooth: false });
                }
              }}
            >
              <SegmentedControl.Button
                selected={activeTab === "all"}
                onClick={() => {
                  if (activeTab === "all") scrollToTop({ smooth: true });
                }}
              >
                All
              </SegmentedControl.Button>
              <SegmentedControl.Button
                selected={activeTab === "my"}
                count={pendingTransfersCount > 0 ? pendingTransfersCount : undefined}
                onClick={() => {
                  if (activeTab === "my") scrollToTop({ smooth: true });
                }}
              >
                My Packages
              </SegmentedControl.Button>
            </SegmentedControl>
          )}

          <Button size="small" variant="primary" leadingVisual={PlusIcon} onClick={onOpenPublishModal}>
            Publish Package
          </Button>
        </HeaderActionsGroup>
      </HeaderTopRow>

      <HeaderControlsRow>
        <div style={{ flex: "1 1 240px", minWidth: 0 }}>
          <TextInput
            ref={searchInputRef}
            leadingVisual={SearchIcon}
            block
            placeholder="Search packages by name, scope, or keyword..."
            aria-label="Search packages"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (searchInput) {
                  onClearSearch();
                } else {
                  searchInputRef.current?.blur();
                }
              }
            }}
            trailingVisual={
              !searchInput
                ? () => (
                    <SearchKbdHint className="search-kbd-hint" aria-hidden="true">
                      /
                    </SearchKbdHint>
                  )
                : undefined
            }
            trailingAction={
              searchInput ? (
                <TextInput.Action onClick={onClearSearch} icon={XCircleFillIcon} aria-label="Clear search" />
              ) : undefined
            }
          />
        </div>

        <ActionMenu>
          <ActionMenu.Button
            size="small"
            leadingVisual={ActiveDomainIcon}
            aria-label="Filter packages by domain"
            variant={domainFilter !== "all" ? "primary" : "default"}
          >
            {activeDomainObj?.label ?? "All Domains"}
          </ActionMenu.Button>
          <ActionMenu.Overlay align="end">
            <ActionList selectionVariant="single">
              {DOMAIN_OPTIONS.map((d) => {
                const IconComp = d.icon;
                return (
                  <ActionList.Item
                    key={d.id}
                    selected={domainFilter === d.id}
                    onSelect={() => onDomainFilterChange(d.id)}
                  >
                    <ActionList.LeadingVisual>
                      <IconComp size={14} />
                    </ActionList.LeadingVisual>
                    {d.label}
                  </ActionList.Item>
                );
              })}
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>

        <ActionMenu>
          <ActionMenu.Button
            size="small"
            leadingVisual={SortAscIcon}
            aria-label="Sort packages"
            variant={sortBy !== "recommended" ? "primary" : "default"}
          >
            {activeSortLabel}
          </ActionMenu.Button>
          <ActionMenu.Overlay align="end">
            <ActionList selectionVariant="single">
              {sortOptions.map((opt) => (
                <ActionList.Item
                  key={opt.value}
                  selected={sortBy === opt.value}
                  onSelect={() => onSortChange(opt.value)}
                >
                  {opt.label}
                </ActionList.Item>
              ))}
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>
      </HeaderControlsRow>
    </PackagesHeader>
  );
};
