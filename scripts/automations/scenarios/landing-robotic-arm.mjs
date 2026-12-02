// SPDX-License-Identifier: AGPL-3.0-or-later
/* global document */

/**
 * Scenario: ModelScript Landing Page -> Embedded Verification Editor
 *   1. Open landing page at 1920x1080 and smoothly frame the embedded workbench
 *   2. Wait for the default Modelica model (`RoboticArmMultiBody.mo`) to verify
 *   3. Click the Simulation tab to run the simulation and visualize the plot
 *   4. Sweep across the rendered waveform plot to highlight interactive inspection
 *   5. Click the 3D tab to visualize the 3D robotic arm and smoothly orbit the scene
 */

/** @type {import("../lib/registry.mjs").AutomationScenario} */
export default {
  id: "landing-robotic-arm",
  name: "Landing Page — Robotic Arm Simulation, Plot & 3D Visualization",
  description:
    "Records the ModelScript landing page embedded verification editor simulating the default Modelica robotic arm model, inspecting the plot, and exploring the 3D visualization.",
  defaultUrl: "http://localhost:4180/",
  defaultTheme: "light",

  async run({ page, actor, url, log }) {
    log("Loading ModelScript landing page...");
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });

    // Place the custom 32px cursor in the upper hero area so it enters naturally.
    await actor.primeCursor(960, 220);
    await actor.pause(900);

    // Wait for the hero embedded verification editor to mount on wide viewports.
    const sandboxCard = page.locator(".sandbox-card--hero").first();
    await sandboxCard.waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForSelector(".sb-toolbar", { timeout: 60_000 });

    log("Framing the embedded verification editor...");
    await actor.smoothScrollToLocator(sandboxCard, { topOffset: 76, durationMs: 1100 });
    await actor.pause(700);

    // Wait for initial Modelica verification / diagram rendering to settle.
    log("Waiting for default Modelica model (RoboticArmMultiBody.mo) to initialize...");
    const viewTablist = sandboxCard.locator('[role="tablist"][aria-label="Workbench view"]');
    const simulationTab = viewTablist.getByRole("tab", { name: /^Simulation$/i });
    const threeDTab = viewTablist.getByRole("tab", { name: /^3D$/i });

    await simulationTab.waitFor({ state: "visible", timeout: 60_000 });
    await threeDTab.waitFor({ state: "visible", timeout: 60_000 });

    // Give the WASM verifier and diagram layout a moment to finish initial render.
    const verifierPill = sandboxCard.locator('[data-testid="sandbox-verifier-toggle"]');
    await verifierPill.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {});
    await page
      .waitForFunction(
        () => {
          const pill = document.querySelector('[data-testid="sandbox-verifier-toggle"]');
          return pill && !pill.textContent?.includes("Verifying");
        },
        { timeout: 30_000 },
      )
      .catch(() => {});
    await actor.pause(1400);

    // Gently glide over the diagram canvas before switching to Simulation.
    const cardBox = await sandboxCard.boundingBox();
    if (cardBox) {
      await actor.moveTo(cardBox.x + cardBox.width * 0.52, cardBox.y + cardBox.height * 0.52);
      await actor.pause(550);
    }

    // 1. Switch to Simulation view (auto-triggers simulation on first open).
    log("Clicking Simulation tab to run simulation...");
    await actor.clickLocator(simulationTab, { hoverPauseMs: 220, afterPauseMs: 600 });

    // If a "Run Simulation" button is shown (e.g., if auto-trigger didn't fire), click it.
    const runSimButton = sandboxCard.getByRole("button", { name: /Run Simulation/i }).first();
    if (await runSimButton.isVisible({ timeout: 1800 }).catch(() => false)) {
      log("Clicking Run Simulation button...");
      await actor.clickLocator(runSimButton, { hoverPauseMs: 200, afterPauseMs: 500 });
    }

    // 2. Wait for the simulation plot to render.
    log("Waiting for simulation plot visualization...");
    await page
      .waitForFunction(
        () => {
          const card = document.querySelector(".sandbox-card--hero");
          if (!card) return false;
          // Look for rendered chart SVGs (Recharts / SVG plots) or chart canvases with non-trivial bounds.
          const charts = card.querySelectorAll(".recharts-surface, svg.recharts-surface, canvas");
          for (const el of charts) {
            const rect = el.getBoundingClientRect();
            if (rect.width >= 260 && rect.height >= 160) return true;
          }
          return false;
        },
        { timeout: 60_000 },
      )
      .catch(() => {
        log("Plot container readiness timed out; continuing with current view.");
      });

    await actor.pause(1200);

    // Toggle an extra variable in the Plot variables tree if available, then sweep across the plot.
    const varTree = sandboxCard.locator('[aria-label="Plot variables"]');
    if (await varTree.isVisible({ timeout: 2000 }).catch(() => false)) {
      const hiddenVarToggle = varTree.locator('[aria-label="Show variable"]').first();
      if (await hiddenVarToggle.isVisible({ timeout: 1500 }).catch(() => false)) {
        log("Selecting an additional plot variable...");
        await actor.clickLocator(hiddenVarToggle, { hoverPauseMs: 180, afterPauseMs: 650 });
      }
    }

    // Sweep smoothly across the simulation plot to showcase interactive inspection.
    const plotSurface = sandboxCard.locator(".recharts-surface, .recharts-wrapper svg").first();
    const plotBox = (await plotSurface.isVisible().catch(() => false))
      ? await plotSurface.boundingBox()
      : cardBox
        ? {
            x: cardBox.x + cardBox.width * 0.34,
            y: cardBox.y + cardBox.height * 0.25,
            width: cardBox.width * 0.58,
            height: cardBox.height * 0.55,
          }
        : null;

    if (plotBox) {
      log("Inspecting simulation plot trajectories...");
      const midY = plotBox.y + plotBox.height * 0.48;
      await actor.moveTo(plotBox.x + plotBox.width * 0.18, midY, { durationMs: 700 });
      await actor.pause(250);
      await actor.moveTo(plotBox.x + plotBox.width * 0.82, midY - 12, {
        durationMs: 1350,
        arc: 12,
        bezier: [0.37, 0, 0.63, 1],
      });
      await actor.pause(850);
    }

    // 3. Switch to the 3D tab to visualize the 3D robotic arm.
    log("Clicking 3D tab to visualize the 3D robotic arm...");
    await actor.clickLocator(threeDTab, { hoverPauseMs: 240, afterPauseMs: 600 });

    // Wait for the Three.js WebGL canvas to mount and paint (skip hidden 2D diagram layers).
    log("Waiting for 3D robotic arm WebGL scene...");
    const canvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();
    await canvas3d.waitFor({ state: "visible", timeout: 45_000 });
    await actor.pause(2000);

    // If a Play or Animate button is visible inside the 3D pane, click it to start motion.
    const playBtn = sandboxCard.getByRole("button", { name: /^(Play|Animate)$/i }).first();
    if (await playBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      log("Starting 3D robotic arm animation...");
      await actor.clickLocator(playBtn, { hoverPauseMs: 180, afterPauseMs: 800 });
    }

    // Perform a gentle, natural 3D camera orbit drag across the robotic arm viewport.
    const canvasBox = await canvas3d.boundingBox();
    if (canvasBox) {
      log("Orbiting 3D robotic arm viewport...");
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 110, cy, cx + 140, cy - 35);
      await actor.pause(1400);
      await actor.drag(cx + 120, cy - 20, cx - 70, cy + 30);
      await actor.pause(1800);
    } else {
      await actor.pause(2500);
    }

    log("Recording complete.");
  },
};
