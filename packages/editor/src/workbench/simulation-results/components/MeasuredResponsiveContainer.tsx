// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useEffect, useRef, useState } from "react";
import { ResponsiveContainer } from "recharts";

export interface MeasuredResponsiveContainerProps {
  children: React.ComponentProps<typeof ResponsiveContainer>["children"];
  initialDimension?: { width: number; height: number } | undefined;
  style?: React.CSSProperties | undefined;
  className?: string | undefined;
}

/**
 * Wraps Recharts `ResponsiveContainer` so it only mounts once its wrapper has
 * positive measured dimensions (`width > 0 && height > 0`), preventing Recharts
 * v3 `width(0) and height(0)` console warnings when rendered inside hidden tabs
 * or `display: none` ancestor containers.
 */
export const MeasuredResponsiveContainer: React.FC<MeasuredResponsiveContainerProps> = ({
  children,
  initialDimension = { width: 600, height: 220 },
  style,
  className,
}) => {
  const hasResizeObserver = typeof ResizeObserver !== "undefined";
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    hasResizeObserver ? null : initialDimension,
  );

  useEffect(() => {
    if (!hasResizeObserver) return;
    const el = containerRef.current;
    if (!el) return;

    const updateSize = (width: number, height: number) => {
      const nextW = Math.floor(width);
      const nextH = Math.floor(height);
      setSize((prev) => {
        if (nextW <= 0 || nextH <= 0) {
          return prev === null ? prev : null;
        }
        if (prev && prev.width === nextW && prev.height === nextH) {
          return prev;
        }
        return { width: nextW, height: nextH };
      });
    };

    const rect = el.getBoundingClientRect();
    updateSize(rect.width, rect.height);

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateSize(entry.contentRect.width, entry.contentRect.height);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasResizeObserver]);

  const effectiveDimension = size ?? initialDimension;

  return (
    <div
      ref={containerRef}
      className={className}
      style={{
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
        ...style,
      }}
    >
      {!hasResizeObserver || (size !== null && size.width > 0 && size.height > 0) ? (
        <ResponsiveContainer
          width="100%"
          height="100%"
          minWidth={1}
          minHeight={1}
          initialDimension={effectiveDimension}
        >
          {children}
        </ResponsiveContainer>
      ) : null}
    </div>
  );
};
