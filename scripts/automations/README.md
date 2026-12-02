# `scripts/automations` — Playwright Video Recording Automations

Extensible Node.js + Playwright harness for recording 1920×1080 product demo videos of the ModelScript landing page, embedded verification editor, and future workflows.

## Architecture

```text
scripts/automations/
├── run.mjs                        # CLI runner (auto-discovers scenarios, manages 1920x1080 video & static preview fallback)
├── lib/
│   ├── browser.mjs                # Hardware-GPU WebGL Chromium launcher (with SwiftShader fallback), 1920x1080 context, static docs server
│   ├── recorder.mjs               # Smooth 60fps CDP Page.startScreencast -> ffmpeg 1920x1080 recorder
│   ├── cursor-overlay.mjs         # addInitScript injecting a 32px SVG cursor with drop shadow, rAF cubic-bezier smoothing, and click radial glow pulse
│   ├── actions.mjs                # Choreographer helper (moveTo, clickLocator, drag, smoothScrollTo) with paced 30-step cubic-bezier trajectories
│   └── registry.mjs               # Auto-discovery loader for scenarios/*.mjs
└── scenarios/
    └── landing-robotic-arm.mjs    # Landing page -> embedded verification editor -> simulate -> plot -> 3D robotic arm
```

## Usage

```bash
# List all registered automation scenarios
pnpm run automate -- --list

# Record the default landing page robotic arm demo (1920x1080 WebM)
# Automatically serves apps/docs/docs/.vitepress/dist if localhost:4180 is not running
pnpm run automate -- landing-robotic-arm

# Record against a live URL, in dark mode, and also transcode to MP4
node scripts/automations/run.mjs landing-robotic-arm \
  --url=https://modelscript.org/ \
  --theme=dark \
  --mp4

# Watch the browser live while recording
node scripts/automations/run.mjs landing-robotic-arm --headed
```

Recordings are written to `reports/automations/` (gitignored) as `<scenario-id>-<timestamp>.webm` (and `.mp4` when `--mp4` is passed).

### CLI Options

| Flag                  | Default                       | Description                                                    |
| --------------------- | ----------------------------- | -------------------------------------------------------------- |
| `--list`, `-l`        | —                             | List all auto-discovered scenarios in `scenarios/`             |
| `--url=<url>`         | Scenario default / auto-serve | Target URL to record                                           |
| `--theme=light\|dark` | `light`                       | Sets browser `colorScheme` and VitePress appearance            |
| `--out-dir=<path>`    | `reports/automations`         | Directory for saved video recordings                           |
| `--steps=<n>`         | `30`                          | Default Playwright mouse movement `steps`                      |
| `--headed`            | `false`                       | Show the Chromium window during recording                      |
| `--mp4`               | `false`                       | Transcode `.webm` to H.264 `.mp4` via `ffmpeg`                 |
| `--no-auto-serve`     | `false`                       | Disable automatic local static server fallback for `apps/docs` |

## Adding a New Automation

Drop a new `.mjs` file into `scripts/automations/scenarios/` exporting a default scenario object. The registry discovers it automatically — no wiring required.

```js
// SPDX-License-Identifier: AGPL-3.0-or-later

/** @type {import("../lib/registry.mjs").AutomationScenario} */
export default {
  id: "my-new-demo",
  name: "My New Demo",
  description: "Walks through a specific ModelScript workflow.",
  defaultUrl: "http://localhost:4180/",
  defaultTheme: "light",
  // Optional per-scenario cursor styling overrides:
  // cursor: { size: 32, glowColor: "56, 189, 248" },

  async run({ page, actor, url, log }) {
    log("Opening page...");
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await actor.primeCursor(960, 220);

    const button = page.getByRole("button", { name: "Example" });
    await actor.clickLocator(button); // uses steps: 30 + radial glow pulse
    await actor.pause(1500);
  },
};
```

Then run:

```bash
pnpm run automate -- my-new-demo
```
