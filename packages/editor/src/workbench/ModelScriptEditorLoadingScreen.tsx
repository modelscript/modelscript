// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";

export interface ModelScriptEditorLoadingScreenProps {
  colorMode: "dark" | "light";
  loadingProgress?: number;
  loadingMessage?: string;
  /** When true, constrains the loading screen to the nearest positioned container instead of covering the full viewport. */
  contained?: boolean;
}

/**
 * ModelScript Editor loading screen displayed while the editor route bundle or modeling engine
 * is initializing. Defaults to full-viewport, or contained within an embedded frame.
 */
export const ModelScriptEditorLoadingScreen: React.FC<ModelScriptEditorLoadingScreenProps> = ({
  colorMode,
  loadingProgress = 0,
  loadingMessage = "Loading…",
  contained = false,
}) => {
  const rawBaseUrl = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
  const basePrefix = rawBaseUrl === "./" || rawBaseUrl === "." ? "" : rawBaseUrl.replace(/\/+$/, "");
  const bgPrimary =
    colorMode === "dark"
      ? "var(--color-bg-primary, var(--ms-bg, #0b0f17))"
      : "var(--color-bg-primary, var(--ms-bg, #ffffff))";
  return (
    <div
      id={contained ? undefined : "editor-app-loader"}
      data-testid={contained ? "editor-contained-loader" : undefined}
      style={{
        position: contained ? "absolute" : "fixed",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: bgPrimary,
        backgroundImage: [
          "radial-gradient(ellipse 60% 40% at 50% 0%, var(--ms-glow-cyan, rgba(8, 145, 178, 0.14)) 0%, transparent 70%)",
          "radial-gradient(ellipse 40% 30% at 100% 100%, var(--ms-glow-cyan, rgba(8, 145, 178, 0.14)) 0%, transparent 70%)",
          `linear-gradient(to bottom, transparent 0%, color-mix(in srgb, ${bgPrimary} 55%, transparent) 260px, ${bgPrimary} 560px)`,
          `linear-gradient(var(--ms-grid-line, ${colorMode === "dark" ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.06)"}) 1px, transparent 1px)`,
          `linear-gradient(90deg, var(--ms-grid-line, ${colorMode === "dark" ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.06)"}) 1px, transparent 1px)`,
        ].join(", "),
        backgroundSize: "100% 100%, 100% 100%, 100% 100%, 48px 48px, 48px 48px",
        backgroundRepeat: "no-repeat, no-repeat, no-repeat, repeat, repeat",
        zIndex: contained ? 40 : 9999,
        gap: 16,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, marginBottom: 4 }}>
        <img
          src={`${basePrefix}${colorMode === "dark" ? "/ms-logo-on-dark.png" : "/ms-logo.png"}`}
          alt="ModelScript"
          height={36}
          style={{ height: "36px", width: "auto", display: "block", borderRadius: "12%" }}
          data-testid="editor-brand-icon"
        />
        <span
          style={{
            fontSize: 20,
            fontWeight: 700,
            letterSpacing: "-0.02em",
            color: colorMode === "dark" ? "var(--fgColor-default, #f8fafc)" : "var(--fgColor-default, #0f172a)",
          }}
        >
          ModelScript
        </span>
      </div>
      <div
        style={{
          width: contained ? "min(260px, 72%)" : 300,
          height: 6,
          borderRadius: 3,
          backgroundColor: "var(--borderColor-muted, var(--ms-divider))",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${loadingProgress}%`,
            height: "100%",
            borderRadius: 3,
            backgroundColor: "var(--ms-brand)",
            transition: "width 0.3s ease",
          }}
        />
      </div>
      <span style={{ fontSize: 13, color: "var(--fgColor-muted, var(--ms-text-2))" }}>{loadingMessage}</span>
    </div>
  );
};
