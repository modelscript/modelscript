// SPDX-License-Identifier: AGPL-3.0-or-later
/* global document, window */

/**
 * Scenario: ModelScript Landing Page — Robotic Arm & Formal Zonotope Verification Tubes
 *   1. Open the ModelScript landing page at 1920x1080 and smoothly frame the embedded workbench
 *   2. Showcase the default 3-DOF Modelica packing cell (`RoboticArmMultiBody.mo`) diagram & source
 *   3. Switch to Simulation to compile & solve the Modelica DAE in WebAssembly and scrub trajectories
 *   4. Switch to Formal Set-Based Verification (Zonotope) -> Verify Set -> inspect bounded `tcpY` bands
 *   5. Switch to 3D view with translucent 3D Zonotope Path Tubes & Ghosts over the animated packing cell
 *   6. Smoothly orbit in hardware-accelerated WebGL around the robotic arm and its verification tubes
 */

/**
 * Waits for a visible 3D WebGL canvas inside `sandboxCard`, clicking `Retry` if GPU context init retries.
 *
 * @param {import("playwright").Locator} sandboxCard
 * @param {import("playwright").Locator} canvasLocator
 * @param {number} [timeoutMs=45000]
 */
async function waitFor3dCanvas(sandboxCard, canvasLocator, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  const retryBtn = sandboxCard.getByRole("button", { name: /^Retry$/i }).first();
  while (Date.now() < deadline) {
    if (await canvasLocator.isVisible().catch(() => false)) {
      return;
    }
    if (await retryBtn.isVisible().catch(() => false)) {
      await retryBtn.click().catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for 3D WebGL canvas.`);
}

/**
 * Dismisses the floating README bubble if it is currently visible inside `sandboxCard`.
 *
 * @param {import("playwright").Locator} sandboxCard
 * @param {import("playwright").Page} page
 */
async function dismissReadmeBubble(sandboxCard, page) {
  const closeBtn = sandboxCard.locator('[data-testid="readme-bubble-close"]').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await page.waitForTimeout(200);
  }
}

/** @type {import("../../lib/registry.mjs").AutomationScenario} */
export default {
  id: "landing-robotic-arm",
  name: "ModelScript — Robotic Arm Simulation & 3D Zonotope Verification Tubes",
  description:
    "Landing page walkthrough of RoboticArmMultiBody.mo: Modelica schematic & code, WASM DAE simulation, Zonotope reachability bands, and 3D swept verification tubes.",
  defaultTheme: "dark",

  async run({ page, actor, url, theme, log }) {
    const sandboxCard = page.locator(".sandbox-card").first();
    const diagramTab = sandboxCard.locator('button.sb-view-btn:has-text("Diagram")').first();
    const codeTab = sandboxCard.locator('button.sb-view-btn:has-text("Code")').first();
    const simTab = sandboxCard.locator('button.sb-view-btn:has-text("Simulation")').first();
    const threeDTab = sandboxCard.locator('button.sb-view-btn:has-text("3D")').first();
    const canvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();

    // Warm up page, diagram, WASM verifier, and 3D CAD component frame bindings behind cutSpan
    // so the viewer sees zero loading spinners and Verify Set immediately generates 3D Zonotope Path Tubes.
    await actor.cutSpan("initial-page-load", async () => {
      log(`Loading ModelScript landing page (${theme} theme)...`);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await page
        .evaluate((mode) => {
          document.documentElement.classList.toggle("dark", mode === "dark");
          try {
            window.localStorage.setItem("vitepress-theme-appearance", mode);
          } catch {
            // Ignore storage errors.
          }
        }, theme)
        .catch(() => {});

      await sandboxCard.waitFor({ state: "visible", timeout: 45_000 });
      await page.waitForSelector(".sb-toolbar", { timeout: 45_000 });

      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card");
            if (!card) return false;
            const spinner = card.querySelector(".diagram-loading-spinner");
            const text = card.textContent ?? "";
            if (spinner || /Rendering diagram|Loading Modelica|Loading ModelScript/i.test(text)) {
              return false;
            }
            const pill = card.querySelector('[data-testid="sandbox-verifier-toggle"]');
            return Boolean(pill && !/Verifying|Checking/i.test(pill.textContent ?? ""));
          },
          null,
          { timeout: 60_000 },
        )
        .catch(() => {});

      await dismissReadmeBubble(sandboxCard, page);

      // Pre-mount 3D CAD component bindings so `trackedFrames3D` is populated before Zonotope Verify Set.
      log("Pre-warming 3D MultiBody component frame bindings...");
      await threeDTab.click().catch(() => {});
      await waitFor3dCanvas(sandboxCard, canvas3d, 45_000);
      await page.waitForTimeout(1600);
      await dismissReadmeBubble(sandboxCard, page);

      // Return cleanly to Diagram view and reset scroll to top of landing hero.
      await diagramTab.click().catch(() => {});
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card");
            return Boolean(card && !card.querySelector(".diagram-loading-spinner"));
          },
          null,
          { timeout: 20_000 },
        )
        .catch(() => {});
      await dismissReadmeBubble(sandboxCard, page);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(450);
    });

    // -------------------------------------------------------------------------
    // Scene 1: Landing Hero -> Embedded Live Workbench (Diagram)
    // -------------------------------------------------------------------------
    actor.scene("hero-workbench", {
      label: "Live Browser-Native Workbench",
      callout: {
        title: "ModelScript Studio",
        subtitle: "RoboticArmMultiBody.mo · WebAssembly",
        position: "bottom-left",
      },
      zoom: { scale: 1.0, focus: "center" },
    });

    await actor.primeCursor(960, 220);
    await actor.pause(700);
    await actor.smoothScrollToLocator(sandboxCard, { topOffset: 112, durationMs: 1050 });

    // Lock vertical scroll so subsequent toolbar/sidebar interactions never cause page jumps.
    await page.evaluate(() => {
      const lockedY = window.scrollY;
      window.addEventListener(
        "scroll",
        () => {
          if (Math.abs(window.scrollY - lockedY) > 1) {
            window.scrollTo(0, lockedY);
          }
        },
        { passive: true },
      );
    });
    await dismissReadmeBubble(sandboxCard, page);
    await actor.pause(450);

    const cardBox = await sandboxCard.boundingBox();
    if (cardBox) {
      await actor.moveTo(cardBox.x + cardBox.width * 0.44, cardBox.y + cardBox.height * 0.52, { durationMs: 950 });
      await actor.pause(700);
      await actor.moveTo(cardBox.x + cardBox.width * 0.64, cardBox.y + cardBox.height * 0.48, { durationMs: 950 });
    }
    await actor.pause(2400);

    // -------------------------------------------------------------------------
    // Scene 2: Modelica Source & Companion 3D Meshes
    // -------------------------------------------------------------------------
    actor.scene("modelica-source", {
      label: "3-DOF Modelica Packing Cell",
      callout: {
        title: "RoboticArmMultiBody.mo",
        subtitle: "MSL PID Servos & 12 Wavefront .obj Meshes",
        position: "bottom-left",
      },
      zoom: { scale: 1.0, focus: "center" },
    });

    await actor.clickLocator(codeTab, { hoverPauseMs: 180, afterPauseMs: 350 });
    await sandboxCard
      .locator(".monaco-editor .view-line")
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .catch(() => {});
    await dismissReadmeBubble(sandboxCard, page);

    if (cardBox) {
      await actor.moveTo(cardBox.x + cardBox.width * 0.42, cardBox.y + cardBox.height * 0.34, { durationMs: 900 });
      await actor.pause(1400);
      await actor.moveTo(cardBox.x + cardBox.width * 0.46, cardBox.y + cardBox.height * 0.62, { durationMs: 950 });
    }
    await actor.pause(3400);

    // -------------------------------------------------------------------------
    // Scene 3: Real-Time WebAssembly DAE Simulation
    // -------------------------------------------------------------------------
    actor.scene("simulate-nominal", {
      label: "WASM DAE Solver & Waveforms",
      callout: {
        title: "Real-Time DAE Simulation",
        subtitle: "Joint Trajectories Solved in WebAssembly",
        position: "bottom-left",
      },
      zoom: { scale: 1.0, focus: "center" },
    });

    await actor.clickLocator(simTab, { hoverPauseMs: 180, afterPauseMs: 350 });
    const runSimBtn = sandboxCard.getByRole("button", { name: /^Run Simulation$/i }).first();
    if (await runSimBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
      await actor.clickLocator(runSimBtn, { hoverPauseMs: 140, afterPauseMs: 300 });
    }
    await page
      .waitForFunction(
        () => {
          const card = document.querySelector(".sandbox-card");
          if (!card) return false;
          return Array.from(card.querySelectorAll(".recharts-surface, svg.recharts-surface, canvas")).some((el) => {
            const r = el.getBoundingClientRect();
            return r.width >= 260 && r.height >= 160;
          });
        },
        null,
        { timeout: 45_000 },
      )
      .catch(() => {});
    await dismissReadmeBubble(sandboxCard, page);
    await actor.pause(800);

    if (cardBox) {
      const midY = cardBox.y + cardBox.height * 0.56;
      await actor.moveTo(cardBox.x + cardBox.width * 0.34, midY, { durationMs: 750 });
      await actor.pause(450);
      await actor.moveTo(cardBox.x + cardBox.width * 0.78, midY - 10, {
        durationMs: 1600,
        arc: 10,
        bezier: [0.37, 0, 0.63, 1],
      });
    }
    await actor.pause(1800);

    // -------------------------------------------------------------------------
    // Scene 4: Formal Zonotope Reachability Verification & Bounded Bands
    // -------------------------------------------------------------------------
    actor.scene("zonotope-bands", {
      label: "Zonotope Reachability Envelopes",
      callout: {
        title: "Zonotope Set Verification",
        subtitle: "Bounded Parameter Uncertainty on tcpY",
        position: "bottom-left",
      },
      zoom: { scale: 1.0, focus: "center" },
    });

    const verifyModeBtn = sandboxCard.locator('button[title="Formal set-based reachability verification"]').first();
    await verifyModeBtn.waitFor({ state: "visible", timeout: 20_000 });
    await actor.clickLocator(verifyModeBtn, { hoverPauseMs: 180, afterPauseMs: 550 });

    const verifySetBtn = sandboxCard.getByRole("button", { name: /^Verify Set$/i }).first();
    await verifySetBtn.waitFor({ state: "visible", timeout: 10_000 });
    await actor.clickLocator(verifySetBtn, { hoverPauseMs: 180, afterPauseMs: 250 });

    await actor.waitSpan("zonotope-verify-set", async () => {
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card");
            if (!card) return false;
            const hasBadge = Boolean(card.querySelector('[data-testid="reachability-verdict-badge"]'));
            const busy = Array.from(card.querySelectorAll("button")).some((b) =>
              /Verifying|Sweeping|Simulating|Sampling/i.test(b.textContent ?? ""),
            );
            return hasBadge && !busy;
          },
          null,
          { timeout: 60_000 },
        )
        .catch(() => {});
    });

    // Ensure Bands display mode is active and isolate `tcpY` so the Zonotope envelope stands out clearly.
    const ensembleControls = sandboxCard.locator('[data-testid="ensemble-toolbar-controls"]').first();
    if (await ensembleControls.isVisible({ timeout: 5000 }).catch(() => false)) {
      const bandsBtn = ensembleControls.getByRole("button", { name: /^Bands$/i }).first();
      if ((await bandsBtn.isVisible().catch(() => false)) && (await bandsBtn.getAttribute("aria-pressed")) !== "true") {
        await actor.clickLocator(bandsBtn, { hoverPauseMs: 120, afterPauseMs: 250 });
      }
    }

    await actor.cutSpan("select-tcpy-band", async () => {
      const varTree = sandboxCard.locator('[aria-label="Plot variables"]').first();
      if (await varTree.isVisible().catch(() => false)) {
        const tcpYRow = varTree
          .locator('[role="treeitem"]')
          .filter({ hasText: /^tcpY$/ })
          .first();
        if (await tcpYRow.isVisible().catch(() => false)) {
          const cb = tcpYRow.locator('input[type="checkbox"]').first();
          if (!(await cb.isChecked().catch(() => false))) {
            await cb.click().catch(() => {});
            await page.waitForTimeout(150);
          }
        }
      }
      // Dismiss any non-tcpY legend chips directly above the plot so the tcpY Zonotope band fills the Y-axis cleanly.
      const legendHideBtns = sandboxCard.locator('button[title^="Click to hide "]');
      for (let i = 0; i < 8; i++) {
        const countNow = await legendHideBtns.count().catch(() => 0);
        let hidOne = false;
        for (let j = 0; j < countNow; j++) {
          const btn = legendHideBtns.nth(j);
          const txt = ((await btn.textContent().catch(() => "")) ?? "").trim();
          if (txt && !txt.startsWith("tcpY")) {
            await btn.click().catch(() => {});
            await page.waitForTimeout(120);
            hidOne = true;
            break;
          }
        }
        if (!hidOne) break;
      }
      await page.waitForTimeout(450);
    });

    if (cardBox) {
      const bandY = cardBox.y + cardBox.height * 0.48;
      await actor.moveTo(cardBox.x + cardBox.width * 0.36, bandY, { durationMs: 800 });
      await actor.pause(500);
      await actor.moveTo(cardBox.x + cardBox.width * 0.78, bandY + 12, {
        durationMs: 1600,
        arc: 10,
        bezier: [0.37, 0, 0.63, 1],
      });
    }
    await actor.pause(2200);

    // -------------------------------------------------------------------------
    // Scene 5: 3D Multi-Body View with Glowing 3D Zonotope Verification Tubes
    // -------------------------------------------------------------------------
    actor.scene("zonotope-3d-tubes", {
      label: "3D Zonotope Verification Tubes",
      callout: {
        title: "3D Swept Path Tubes",
        subtitle: "Translucent Zonotope Envelopes & Ghost Poses",
        position: "bottom-left",
      },
      zoom: { scale: 1.0, focus: "center" },
    });

    await actor.clickLocator(threeDTab, { hoverPauseMs: 180, afterPauseMs: 350 });
    await waitFor3dCanvas(sandboxCard, canvas3d, 45_000);
    await dismissReadmeBubble(sandboxCard, page);

    const pathTubesBtn = sandboxCard.getByRole("button", { name: /Path Tubes/i }).first();
    const hasPathTubes = await pathTubesBtn
      .waitFor({ state: "visible", timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (!hasPathTubes) {
      throw new Error("Expected 3D Zonotope 'Path Tubes' control to be visible after Verify Set.");
    }
    if ((await pathTubesBtn.getAttribute("aria-pressed")) !== "true") {
      await actor.clickLocator(pathTubesBtn, { hoverPauseMs: 160, afterPauseMs: 400 });
    } else {
      await actor.moveToLocator(pathTubesBtn, { durationMs: 750 });
      await actor.pause(450);
    }

    // Ensure 3D animation playback is active so the arm moves continuously through the Zonotope tube.
    const playBtn = sandboxCard.getByRole("button", { name: /^Play$/i }).first();
    if (await playBtn.isVisible({ timeout: 800 }).catch(() => false)) {
      await actor.clickLocator(playBtn, { hoverPauseMs: 140, afterPauseMs: 350 });
    }

    const canvasBox = await canvas3d.boundingBox();
    if (canvasBox) {
      await actor.moveTo(canvasBox.x + canvasBox.width * 0.56, canvasBox.y + canvasBox.height * 0.42, {
        durationMs: 950,
      });
    }
    await actor.pause(6200);

    // -------------------------------------------------------------------------
    // Scene 6: Smooth Hardware-WebGL Orbit Around 3D Verification Tubes
    // -------------------------------------------------------------------------
    actor.scene("orbit-3d-tubes", {
      label: "Interactive 3D Clearance Inspection",
      callout: {
        title: "WebGL 3D Clearance Orbit",
        subtitle: "Inspect Verified Swept Volume From Any Angle",
        position: "bottom-left",
      },
      zoom: { scale: 1.0, focus: "center" },
    });

    if (canvasBox) {
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 135, cy + 16, cx + 150, cy - 34, { durationMs: 1500 });
      await actor.pause(1300);
      await actor.drag(cx + 125, cy - 22, cx - 95, cy + 32, { durationMs: 1500 });
      await actor.pause(1800);
    } else {
      await actor.pause(4500);
    }

    log("Landing robotic arm Zonotope capture complete.");
  },
};
