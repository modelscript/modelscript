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
import App from "./App.tsx";
import "./index.css";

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

// Suppress benign Monaco internal cancellation errors (e.g. WordHighlighter / Delayer cancellation on model swap)
if (typeof window !== "undefined" && !window.__monacoCancellationFilterInstalled__) {
  window.__monacoCancellationFilterInstalled__ = true;
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    if (
      reason &&
      (reason.name === "Canceled" ||
        reason.message === "Canceled" ||
        reason.name === "CancellationError" ||
        (typeof reason.message === "string" && reason.message.includes("Canceled")))
    ) {
      event.preventDefault();
    }
  });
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
