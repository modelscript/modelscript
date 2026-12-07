// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";

export interface InspectorTabItem<T extends string = string> {
  id: T;
  label: string;
}

export interface InspectorTabsProps<T extends string = string> {
  tabs: readonly InspectorTabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  ariaLabel?: string;
}

/**
 * Shared compact --ms-* underline tab bar sub-view switcher for Editor domain inspectors and visualizers.
 */
export function InspectorTabs<T extends string = string>({
  tabs,
  value,
  onChange,
  ariaLabel = "Inspector sub-views",
}: InspectorTabsProps<T>): React.ReactElement {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 2,
        padding: "0 4px",
        borderBottom: "1px solid var(--ms-border, var(--color-border-default, rgba(15,23,42,0.12)))",
        overflowX: "auto",
        scrollbarWidth: "thin",
        maxWidth: "100%",
        flexShrink: 0,
      }}
    >
      {tabs.map((t) => {
        const isSelected = value === t.id;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={isSelected}
            onClick={() => onChange(t.id)}
            style={{
              appearance: "none",
              background: "transparent",
              border: "none",
              borderBottom: isSelected
                ? "2px solid var(--ms-brand, var(--color-accent-fg, #0891b2))"
                : "2px solid transparent",
              color: isSelected
                ? "var(--ms-text-heading, var(--color-fg-default, inherit))"
                : "var(--ms-text-2, var(--color-fg-muted, #64748b))",
              fontWeight: isSelected ? 600 : 500,
              fontSize: "12.5px",
              padding: "7px 10px",
              cursor: "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
              transition: "color 120ms ease",
            }}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}
