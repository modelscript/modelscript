// SPDX-License-Identifier: AGPL-3.0-or-later

import "@fontsource/inter/400-italic.css";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500-italic.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600-italic.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700-italic.css";
import "@fontsource/inter/700.css";
import "@fontsource/inter/800.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import "@modelscript/design-tokens/components.css";
import "@modelscript/design-tokens/tokens.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { getCsrfHeaders } from "./api/client";
import App from "./App.tsx";
import { scrubTelemetryText, scrubTelemetryUrl } from "./components/ErrorBoundary";
import "./index.css";

declare const __APP_RELEASE__: string | undefined;

if (typeof performance !== "undefined") {
  performance?.mark?.("editor:shell");
}

// Suppress upstream THREE.Clock deprecation warning from @react-three/fiber without eagerly importing three.js
if (typeof window !== "undefined" && !window.__threeClockWarningFilterInstalled__) {
  window.__threeClockWarningFilterInstalled__ = true;
  const originalWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    if (
      typeof args[0] === "string" &&
      (args[0].includes("THREE.Clock: This module has been deprecated") ||
        args[0].includes("Clock: This module has been deprecated"))
    ) {
      return;
    }
    originalWarn(...args);
  };
}

function isBenignMonacoCancellation(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") {
    return typeof reason === "string" && reason.includes("Canceled");
  }
  const errLike = reason as { name?: unknown; message?: unknown };
  return (
    errLike.name === "Canceled" ||
    errLike.message === "Canceled" ||
    errLike.name === "CancellationError" ||
    (typeof errLike.message === "string" && errLike.message.includes("Canceled"))
  );
}

// Suppress benign Monaco internal cancellation errors (e.g. WordHighlighter / Delayer cancellation on model swap)
if (typeof window !== "undefined" && !window.__monacoCancellationFilterInstalled__) {
  window.__monacoCancellationFilterInstalled__ = true;
  window.addEventListener("unhandledrejection", (event) => {
    if (isBenignMonacoCancellation(event.reason)) {
      event.preventDefault();
    }
  });
}

// Global crash & LSP-worker telemetry (max 10/session, deduplicated; skipped in DEV unless opted in)
if (typeof window !== "undefined") {
  const telemetryFlag = "__clientErrorTelemetryInstalled__";
  const winRecord = window as unknown as Record<string, unknown>;
  let devOptIn = false;
  try {
    devOptIn =
      window.localStorage?.getItem("MODELSCRIPT_CLIENT_ERROR_TELEMETRY") === "true" ||
      import.meta.env.VITE_ENABLE_CLIENT_ERROR_TELEMETRY === "true";
  } catch {
    devOptIn = false;
  }

  if (!winRecord[telemetryFlag] && (!import.meta.env.DEV || devOptIn)) {
    winRecord[telemetryFlag] = true;
    const MAX_ERRORS_PER_SESSION = 10;
    const seenErrors = new Set<string>();
    let sentErrors = 0;
    const release = typeof __APP_RELEASE__ !== "undefined" && __APP_RELEASE__ ? __APP_RELEASE__ : "dev";

    const reportClientError = (source: string, rawMessage: unknown, rawStack?: unknown) => {
      if (sentErrors >= MAX_ERRORS_PER_SESSION) return;
      const message = scrubTelemetryText(String(rawMessage || "Unknown client error")).slice(0, 500);
      const stack = scrubTelemetryText(String(rawStack || "")).slice(0, 1500);
      const dedupeKey = `${source}|${message}|${stack.slice(0, 200)}`;
      if (seenErrors.has(dedupeKey)) return;
      seenErrors.add(dedupeKey);
      sentErrors++;

      try {
        if (!(window as { __MS_ANALYTICS_ENABLED__?: boolean }).__MS_ANALYTICS_ENABLED__) return;
        const payload = JSON.stringify({
          name: source.slice(0, 128),
          message,
          stack,
          source: source.slice(0, 128),
          release,
          path: window.location.pathname.slice(0, 256),
        });
        if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
          navigator.sendBeacon("/api/v1/analytics/client-error", new Blob([payload], { type: "application/json" }));
        } else {
          void fetch("/api/v1/analytics/client-error", {
            method: "POST",
            credentials: "include",
            headers: getCsrfHeaders({ "Content-Type": "application/json" }),
            body: payload,
            keepalive: true,
          }).catch(() => {});
        }
      } catch {
        // Never let client-error telemetry throw
      }
    };

    window.addEventListener("error", (event) => {
      if (!event.error && !event.message) return;
      const err = event.error instanceof Error ? event.error : null;
      const scrubbedFilename = event.filename ? scrubTelemetryUrl(event.filename) : "";
      const fallbackLoc = scrubbedFilename ? `${scrubbedFilename}:${event.lineno}:${event.colno}` : "";
      reportClientError("window.onerror", err?.message || event.message, err?.stack || fallbackLoc);
    });

    window.addEventListener("unhandledrejection", (event) => {
      if (event.defaultPrevented || isBenignMonacoCancellation(event.reason)) return;
      const reason = event.reason;
      if (reason instanceof Error) {
        reportClientError("unhandledrejection", reason.message || reason.name, reason.stack);
      } else if (typeof reason === "string") {
        reportClientError("unhandledrejection", reason);
      } else {
        const obj = reason && typeof reason === "object" ? (reason as { message?: unknown; stack?: unknown }) : null;
        reportClientError(
          "unhandledrejection",
          obj?.message ?? (reason != null ? String(reason) : "Unhandled promise rejection"),
          obj?.stack,
        );
      }
    });

    window.addEventListener("modelscript:client-error", (event) => {
      const detail = (event as CustomEvent<{ source?: string; message?: string; stack?: string } | null>).detail;
      if (!detail) return;
      reportClientError(detail.source || "client-error", detail.message, detail.stack);
    });
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if (typeof window !== "undefined" && "serviceWorker" in navigator) {
  if (import.meta.env.DEV) {
    navigator.serviceWorker
      .getRegistrations()
      .then((registrations) => Promise.all(registrations.map((reg) => reg.unregister())))
      .catch(() => {
        // ignore
      });
  } else {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch((err) => {
        console.warn("[PWA] Service worker registration failed:", err);
      });
    });
  }
}
