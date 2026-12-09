// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderProgressivePathTracedDemo } from "./path-tracer";
import { renderUpgradedRealtimeDemo } from "./scene-builder";
import type { DemoPhysicsMode, DemoRendererMode } from "./shared";

declare global {
  interface Window {
    __RENDER_DONE__?: {
      mode: DemoPhysicsMode;
      renderer: DemoRendererMode;
      elapsedMs: number;
      samples: number;
    };
    __RENDER_ERROR__?: string;
  }
}

async function boot() {
  const params = new URLSearchParams(window.location.search);
  const mode: DemoPhysicsMode = params.get("mode") === "cfd" ? "cfd" : "fea";
  const rendererMode: DemoRendererMode = params.get("renderer") === "pathtraced" ? "pathtraced" : "realtime";
  const samples = Math.max(8, Math.min(256, Number(params.get("samples") ?? "48") || 48));

  const app = document.getElementById("app");
  if (!app) throw new Error("Missing #app container");

  const width = window.innerWidth || 1024;
  const height = window.innerHeight || 1024;
  const t0 = performance.now();

  if (rendererMode === "pathtraced") {
    const res = await renderProgressivePathTracedDemo(app, width, height, mode, samples);
    window.__RENDER_DONE__ = {
      mode,
      renderer: rendererMode,
      elapsedMs: Math.round(performance.now() - t0),
      samples: res.samples,
    };
  } else {
    renderUpgradedRealtimeDemo(app, width, height, mode);
    window.__RENDER_DONE__ = {
      mode,
      renderer: rendererMode,
      elapsedMs: Math.round(performance.now() - t0),
      samples: 1,
    };
  }
}

boot().catch((err) => {
  console.error("Photoreal demo render error:", err);
  window.__RENDER_ERROR__ = err instanceof Error ? (err.stack ?? err.message) : String(err);
});
