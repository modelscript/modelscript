// SPDX-License-Identifier: AGPL-3.0-or-later

import { ActionList, ActionMenu } from "@primer/react";
import React from "react";

export interface PrimerSelectOption {
  value: string;
  label: string;
  description?: string | undefined;
  disabled?: boolean | undefined;
}

export interface PrimerSelectMenuProps {
  value: string;
  options: readonly PrimerSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  size?: "small" | "medium" | undefined;
  block?: boolean | undefined;
  ariaLabel?: string | undefined;
  title?: string | undefined;
  className?: string | undefined;
  style?: React.CSSProperties | undefined;
}

/**
 * Single-select dropdown menu backed by Primer React's `ActionMenu` and `ActionList`
 * so workbench controls render cleanly instead of native browser `<select>` popups.
 */
export const PrimerSelectMenu: React.FC<PrimerSelectMenuProps> = ({
  value,
  options,
  onChange,
  placeholder = "Select…",
  disabled = false,
  size = "small",
  block = false,
  ariaLabel,
  title,
  className,
  style,
}) => {
  const selected = options.find((opt) => opt.value === value);
  const label = selected?.label ?? placeholder;

  return (
    <ActionMenu>
      <ActionMenu.Button
        size={size}
        block={block}
        disabled={disabled}
        aria-label={ariaLabel}
        title={title ?? label}
        className={className}
        style={{
          justifyContent: "space-between",
          minWidth: 0,
          ...style,
        }}
      >
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontWeight: 500,
          }}
        >
          {label}
        </span>
      </ActionMenu.Button>
      <ActionMenu.Overlay maxHeight="medium">
        <ActionList selectionVariant="single">
          {options.map((opt) => (
            <ActionList.Item
              key={opt.value}
              selected={opt.value === value}
              disabled={opt.disabled}
              onSelect={() => onChange(opt.value)}
            >
              {opt.label}
              {opt.description ? <ActionList.Description>{opt.description}</ActionList.Description> : null}
            </ActionList.Item>
          ))}
        </ActionList>
      </ActionMenu.Overlay>
    </ActionMenu>
  );
};
