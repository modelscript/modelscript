// SPDX-License-Identifier: AGPL-3.0-or-later

import { SegmentedControl } from "@primer/react";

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
 * Shared Primer SegmentedControl sub-view switcher for Editor domain inspectors and visualizers.
 */
export function InspectorTabs<T extends string = string>({
  tabs,
  value,
  onChange,
  ariaLabel = "Inspector sub-views",
}: InspectorTabsProps<T>) {
  return (
    <div style={{ overflowX: "auto", maxWidth: "100%", scrollbarWidth: "none", display: "flex" }}>
      <SegmentedControl
        aria-label={ariaLabel}
        size="medium"
        onChange={(idx) => {
          const item = tabs[idx];
          if (item) onChange(item.id);
        }}
      >
        {tabs.map((t) => (
          <SegmentedControl.Button key={t.id} selected={value === t.id}>
            {t.label}
          </SegmentedControl.Button>
        ))}
      </SegmentedControl>
    </div>
  );
}
