// SPDX-License-Identifier: AGPL-3.0-or-later
/* global document, window */

/**
 * Scenario: ModelScript Flagship Launch Video (3-Example Dark-Theme Showcase)
 *   1. Modelica Robotic Arm (RoboticArmMultiBody.mo):
 *      - Start at top of dark landing page -> smooth scroll to workbench -> close README bubble
 *      - Show clean schematic -> Inject fault & watch compiler catch it -> Reset Clean (4-Gate Pass)
 *      - Run Simulation -> 3D Animation -> Return to Simulation, run Parameter Sweep, select tcpY + Bands (verification tubes)
 *      - Return to 3D and orbit translucent Path Tubes
 *   2. Polyglot Digital Thread — Synthetic Syrian 400/230 kV Grid (PSS/E + SysML v2 + Live Markdown Report):
 *      - Switch to SyriaBadiaSolarIbr / SyriaGrid400kV.raw (synthetic grid) -> show diagram & power flow
 *      - Switch to SyriaReconstructionStudy.sysml (SysML v2 formal requirements)
 *      - Switch to ReconstructionReport.md (live interpolated Markdown study report)
 *   3. KiCad PCB & 3D PCBA View (Retro64_Mainboard.kicad_pcb):
 *      - Switch to KiCad -> inspect 2D PCB layout -> switch to 3D view & orbit board
 */

/**
 * Switches the sandbox language via the toolbar language dropdown.
 *
 * @param {import("playwright").Page} page
 * @param {import("playwright").Locator} sandboxCard
 * @param {import("../../lib/actions.mjs").Choreographer} actor
 * @param {string} query
 * @param {RegExp} optionPattern
 */
async function switchSandboxLanguage(page, sandboxCard, actor, query, optionPattern) {
  await page
    .evaluate(() => {
      document.querySelectorAll(".editor-landing-cta, .editor-landing-cta *").forEach((el) => {
        if (el && "style" in el) {
          /** @type {{ style: { pointerEvents: string } }} */ (el).style.pointerEvents = "none";
        }
      });
    })
    .catch(() => {});

  const langTrigger = sandboxCard.locator('button[aria-label="Select engineering language"]').first();
  await langTrigger.waitFor({ state: "visible", timeout: 20_000 });
  await actor.clickLocator(langTrigger, { hoverPauseMs: 160, afterPauseMs: 350 });

  const filterInput = sandboxCard.locator('input[aria-label="Filter languages"]').first();
  const openedFirstTry = await filterInput
    .waitFor({ state: "visible", timeout: 2000 })
    .then(() => true)
    .catch(() => false);
  if (!openedFirstTry) {
    await langTrigger.click({ force: true }).catch(() => {});
  }
  await filterInput.waitFor({ state: "visible", timeout: 10_000 });
  await filterInput.fill(query);
  await actor.pause(350);

  const option = sandboxCard
    .locator('[role="listbox"][aria-label="Engineering languages"] [role="option"]')
    .filter({ hasText: optionPattern })
    .first();
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await actor.clickLocator(option, { hoverPauseMs: 160, afterPauseMs: 500 });

  // Wait for language switch loading modal to clear
  await page
    .waitForFunction(() => !document.querySelector(".sandbox-card--hero .sb-lang-switch-modal"), { timeout: 30_000 })
    .catch(() => {});
  await actor.pause(700);

  const readmeClose = sandboxCard.locator('[data-testid="readme-bubble-close"]').first();
  if (await readmeClose.isVisible().catch(() => false)) {
    await actor.clickLocator(readmeClose, { hoverPauseMs: 120, afterPauseMs: 300 });
  }
}

/** @type {import("../../lib/registry.mjs").AutomationScenario} */
export default {
  id: "launch-video",
  name: "ModelScript Launch Video — 3-Example Digital Thread, Formal Verification & 3D",
  description:
    "Coordinated launch video showing Modelica Robotic Arm (fault injection, tcpY verification tubes, 3D path tubes), Synthetic Syrian 400kV Grid (PSS/E + SysML v2 + Markdown report), and KiCad 3D PCB.",
  defaultUrl: "http://localhost:4180/",
  defaultTheme: "dark",

  async run({ page, actor, url, log }) {
    actor.scene("hero", {
      label: "Hero Landing Page",
      narration:
        "How do we trust a model an AI wrote? You compile, lint, formally verify, and simulate it on every change.",
    });

    log("Loading ModelScript landing page in dark mode...");
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page
      .evaluate(() => {
        document.documentElement.classList.add("dark");
        try {
          window.localStorage.setItem("vitepress-theme-appearance", "dark");
        } catch {
          // Ignore storage errors.
        }
        window.scrollTo(0, 0);
      })
      .catch(() => {});

    await actor.primeCursor(960, 240);
    await actor.pause(1500);

    const sandboxCard = page.locator(".sandbox-card--hero").first();
    await sandboxCard.waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForSelector(".sb-toolbar", { timeout: 60_000 });

    actor.scene("frame-editor", {
      label: "Embedded Verification Workbench",
      narration: "All 174 engineering languages run client-side in WebAssembly—right in a browser tab.",
    });
    await actor.smoothScrollToLocator(sandboxCard, { topOffset: 72, durationMs: 1200 });
    await actor.pause(400);

    // Close README bubble immediately so the schematic is unobstructed
    actor.scene("close-readme-diagram", {
      label: "Robotic Arm Schematic",
      narration: "Open our 3-DOF robotic packing cell to inspect the MultiBody schematic and PID loops.",
    });
    const readmeBubbleClose = sandboxCard.locator('[data-testid="readme-bubble-close"]').first();
    await readmeBubbleClose.waitFor({ state: "visible", timeout: 4000 }).catch(() => {});
    if (await readmeBubbleClose.isVisible().catch(() => false)) {
      log("Closing README bubble immediately to reveal diagram...");
      await actor.clickLocator(readmeBubbleClose, { hoverPauseMs: 140, afterPauseMs: 300 });
    }

    const viewTablist = sandboxCard.locator('[role="tablist"][aria-label="Workbench view"]');
    const diagramTab = viewTablist.getByRole("tab", { name: /^Diagram$/i });
    const codeTab = viewTablist.getByRole("tab", { name: /^Code$/i });
    const simulationTab = viewTablist.getByRole("tab", { name: /^Simulation$/i });
    const threeDTab = viewTablist.getByRole("tab", { name: /^3D$/i });

    await simulationTab.waitFor({ state: "visible", timeout: 60_000 });
    await threeDTab.waitFor({ state: "visible", timeout: 60_000 });

    // Wait for MSL 4.1.0 + WASM verifier to settle, then ensure README bubble is dismissed
    await actor.waitSpan("msl-init", async () => {
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            const pill = card.querySelector('[data-testid="sandbox-verifier-toggle"]');
            const txt = pill?.textContent ?? "";
            return txt.includes("Live") && !txt.includes("41 issue") && !txt.includes("Verifying");
          },
          { timeout: 30_000 },
        )
        .catch(() => {});
    });

    if (await readmeBubbleClose.isVisible().catch(() => false)) {
      await actor.clickLocator(readmeBubbleClose, { hoverPauseMs: 120, afterPauseMs: 250 });
    }

    if (
      (await diagramTab.isVisible().catch(() => false)) &&
      (await diagramTab.getAttribute("aria-selected")) !== "true"
    ) {
      await actor.clickLocator(diagramTab, { hoverPauseMs: 120, afterPauseMs: 350 });
    }

    const cardBox = await sandboxCard.boundingBox();
    if (cardBox) {
      await actor.moveTo(cardBox.x + cardBox.width * 0.56, cardBox.y + cardBox.height * 0.52, { durationMs: 800 });
      await actor.pause(700);
    }

    // Switch to Code & demonstrate live Fault Injection + Formal Verification Pass
    actor.scene("fault-inject", {
      label: "Live Fault Injection & Formal Proofs",
      narration:
        "Inject a structural fault into the Modelica code—the compiler catches it instantly, and clearing it restores all four formal gates.",
    });
    await actor.clickLocator(codeTab, { hoverPauseMs: 160, afterPauseMs: 500 });

    const faultTrigger = sandboxCard.locator("button.sb-fault-trigger").first();
    if (await faultTrigger.isVisible({ timeout: 5000 }).catch(() => false)) {
      log("Opening Inject fault menu...");
      await actor.clickLocator(faultTrigger, { hoverPauseMs: 160, afterPauseMs: 400 });

      const firstFaultOption = sandboxCard
        .locator('[role="menu"][aria-label="Inject stackable faults"] button[role="menuitemcheckbox"].sb-fault-option')
        .first();
      if (await firstFaultOption.isVisible().catch(() => false)) {
        log("Injecting fault into RoboticArmMultiBody.mo...");
        await actor.clickLocator(firstFaultOption, { hoverPauseMs: 180, afterPauseMs: 450 });
        // Close fault menu so the injected code diagnostic & Verifier failure are unobstructed
        if (
          await sandboxCard
            .locator('[role="menu"][aria-label="Inject stackable faults"]')
            .isVisible()
            .catch(() => false)
        ) {
          await actor.clickLocator(faultTrigger, { hoverPauseMs: 120, afterPauseMs: 250 });
        }
        await actor.pause(1800);

        // Reset clean so all 4 formal gates pass again
        await actor.clickLocator(faultTrigger, { hoverPauseMs: 150, afterPauseMs: 350 });
        const resetBtn = sandboxCard.locator("button.sb-fault-reset-btn").first();
        if (
          await resetBtn
            .waitFor({ state: "visible", timeout: 4000 })
            .then(() => true)
            .catch(() => false)
        ) {
          log("Resetting fault clean to restore 4-Gate Formal Pass...");
          await actor.clickLocator(resetBtn, { hoverPauseMs: 160, afterPauseMs: 500 });
        }
        // Close fault popover if still open
        if (
          await sandboxCard
            .locator('[role="menu"][aria-label="Inject stackable faults"]')
            .isVisible()
            .catch(() => false)
        ) {
          await actor.clickLocator(faultTrigger, { hoverPauseMs: 120, afterPauseMs: 300 });
        }
      }
    }

    // Wait briefly for clean verification, then collapse verifier drawer
    await actor.pause(1100);
    const collapseVerifierBtn = sandboxCard.locator('[aria-label="Collapse Verifier drawer"]').first();
    if (await collapseVerifierBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await actor.clickLocator(collapseVerifierBtn, { hoverPauseMs: 140, afterPauseMs: 300 });
    }

    // Run Simulation & inspect single trajectory
    actor.scene("simulate", {
      label: "DAE Simulation",
      narration: "Switch to Simulation to solve the continuous DAE system directly in WebAssembly.",
    });
    await actor.clickLocator(simulationTab, { hoverPauseMs: 180, afterPauseMs: 500 });

    const runSimButton = sandboxCard.getByRole("button", { name: /^Run Simulation$/i }).first();
    if (await runSimButton.isVisible({ timeout: 1800 }).catch(() => false)) {
      await actor.clickLocator(runSimButton, { hoverPauseMs: 160, afterPauseMs: 400 });
    }

    await actor.waitSpan("sim-plot-render", async () => {
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            const charts = card.querySelectorAll(".recharts-surface, svg.recharts-surface, canvas");
            for (const el of charts) {
              const rect = el.getBoundingClientRect();
              if (rect.width >= 260 && rect.height >= 160) return true;
            }
            return false;
          },
          { timeout: 60_000 },
        )
        .catch(() => {});
    });
    await actor.pause(1100);

    // Show 3D animation
    actor.scene("view-3d", {
      label: "3D Multi-Body Animation",
      narration: "Visualize the live actuated robotic packing cell in hardware WebGL.",
    });
    await actor.clickLocator(threeDTab, { hoverPauseMs: 180, afterPauseMs: 500 });
    const canvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();
    await canvas3d.waitFor({ state: "visible", timeout: 45_000 });
    await actor.pause(1200);

    const canvasBox = await canvas3d.boundingBox();
    if (canvasBox) {
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 95, cy, cx + 115, cy - 28, { durationMs: 1000 });
      await actor.pause(900);
    }

    // Return to Simulation -> Parameter Sweep + Select tcpY + Bands to display verification tubes in 2D plot!
    actor.scene("verification-tubes", {
      label: "2D Verification Tubes (tcpY)",
      narration: "Run a multi-parameter sweep, switch to Bands, and select tcpY to reveal shaded verification tubes.",
    });
    await actor.clickLocator(simulationTab, { hoverPauseMs: 180, afterPauseMs: 600 });

    const toggleSweepBtn = sandboxCard.locator('button[aria-label="Toggle Sweep"]').first();
    const sweepVisible = await toggleSweepBtn
      .waitFor({ state: "visible", timeout: 25_000 })
      .then(() => true)
      .catch(() => false);
    if (sweepVisible) {
      log("Adding H_base to parameter sweep...");
      await actor.clickLocator(toggleSweepBtn, { hoverPauseMs: 180, afterPauseMs: 550 });

      const runSweepBtn = sandboxCard
        .getByRole("button", { name: /^Run (Sweep|Ensemble|Monte Carlo|Simulation)/i })
        .first();
      const runSweepVisible = await runSweepBtn
        .waitFor({ state: "visible", timeout: 8000 })
        .then(() => true)
        .catch(() => false);
      if (runSweepVisible) {
        await actor.waitSpan("sweep-run", async () => {
          log("Running 5-case parameter sweep...");
          await actor.clickLocator(runSweepBtn, { hoverPauseMs: 180, afterPauseMs: 450 });
          await page
            .waitForFunction(
              () => {
                const card = document.querySelector(".sandbox-card--hero");
                if (!card) return true;
                const btns = Array.from(card.querySelectorAll("button"));
                return !btns.some((b) => /Sweeping|Simulating|Sampling|Verifying/i.test(b.textContent ?? ""));
              },
              { timeout: 45_000 },
            )
            .catch(() => {});
        });
      }
    }

    // Switch plot display to Bands for shaded verification tubes once ensemble controls render
    const ensembleControls = sandboxCard.locator('[data-testid="ensemble-toolbar-controls"]').first();
    const ensembleReady = await ensembleControls
      .waitFor({ state: "visible", timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (ensembleReady) {
      const bandsBtn = ensembleControls.getByRole("button", { name: /^Bands$/i }).first();
      if (await bandsBtn.isVisible().catch(() => false)) {
        log("Switching chart mode to Bands...");
        await actor.clickLocator(bandsBtn, { hoverPauseMs: 150, afterPauseMs: 450 });
      }
    }

    // Select tcpY in Plot variables and hide other wide-range signals so the tcpY tube fills the chart cleanly
    const varTree = sandboxCard.locator('[aria-label="Plot variables"]').first();
    const varTreeVisible = await varTree
      .waitFor({ state: "visible", timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    if (varTreeVisible) {
      const tcpYRow = varTree
        .locator('[role="treeitem"]')
        .filter({ hasText: /^tcpY$/ })
        .first();
      const tcpYVisible = await tcpYRow
        .waitFor({ state: "visible", timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      if (tcpYVisible) {
        const tcpYCheckbox = tcpYRow.locator('input[type="checkbox"]').first();
        if (!(await tcpYCheckbox.isChecked().catch(() => false))) {
          log("Selecting tcpY in Plot variables to show verification tube...");
          await actor.clickLocator(tcpYCheckbox, { hoverPauseMs: 150, afterPauseMs: 450 });
        }
      }
      // Hide other active signals (e.g. yawJoint.w) so tcpY [0.8m..1.4m] band scales cleanly
      const hideBoxes = varTree.locator('input[type="checkbox"][aria-label="Hide variable"]');
      const checkedCount = await hideBoxes.count().catch(() => 0);
      for (let i = 0; i < Math.min(checkedCount, 5); i++) {
        const countNow = await hideBoxes.count().catch(() => 0);
        let clicked = false;
        for (let j = 0; j < countNow; j++) {
          const cb = hideBoxes.nth(j);
          const itemText = await cb
            .locator("xpath=ancestor::*[@role='treeitem'][1]")
            .textContent()
            .catch(() => "");
          if (itemText && itemText.trim() !== "tcpY") {
            await actor.clickLocator(cb, { hoverPauseMs: 100, afterPauseMs: 250 });
            clicked = true;
            break;
          }
        }
        if (!clicked) break;
      }
    }
    await actor.pause(2400);

    // Return to 3D and orbit Path Tubes
    actor.scene("tubes-3d", {
      label: "3D Swept Path Tubes",
      narration: "Back in 3D, inspect the swept reachability tubes enclosing every robot trajectory.",
    });
    await actor.clickLocator(threeDTab, { hoverPauseMs: 180, afterPauseMs: 600 });
    await canvas3d.waitFor({ state: "visible", timeout: 45_000 });
    await actor.pause(800);

    const pathTubesBtn = sandboxCard.getByRole("button", { name: /Path Tubes/i }).first();
    const pathTubesVisible = await pathTubesBtn
      .waitFor({ state: "visible", timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (pathTubesVisible) {
      const isPressed = (await pathTubesBtn.getAttribute("aria-pressed")) === "true";
      if (!isPressed) {
        log("Enabling 3D Path Tubes overlay...");
        await actor.clickLocator(pathTubesBtn, { hoverPauseMs: 180, afterPauseMs: 500 });
      }
    }
    if (canvasBox) {
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 110, cy + 10, cx + 130, cy - 32, { durationMs: 1100 });
      await actor.pause(1200);
    }

    // Example 2: Polyglot Digital Thread — Synthetic Syrian 400/230 kV Grid (PSS/E + SysML v2 + Live Markdown Report)
    actor.scene("syria-grid-psse", {
      label: "Synthetic Syrian 400 kV Grid (PSS/E)",
      narration:
        "Next, a synthetic reconstruction model of Syria's 400 kilovolt grid, pairing PSS/E power flow with 50 hertz dynamics.",
    });
    await switchSandboxLanguage(page, sandboxCard, actor, "PSCAD", /PSCAD/i);

    const psseTab = sandboxCard.locator(".sb-tab", { hasText: "SyriaGrid400kV.raw" }).first();
    if (await psseTab.isVisible({ timeout: 8000 }).catch(() => false)) {
      log("Opening SyriaGrid400kV.raw...");
      await actor.clickLocator(psseTab, { hoverPauseMs: 160, afterPauseMs: 1400 });
    }
    // Dismiss delayed README bubble if it appeared after switching to PSCAD
    if (await readmeBubbleClose.isVisible().catch(() => false)) {
      await actor.clickLocator(readmeBubbleClose, { hoverPauseMs: 120, afterPauseMs: 250 });
    }
    // Collapse verifier drawer if it opened on language switch
    if (await collapseVerifierBtn.isVisible().catch(() => false)) {
      await actor.clickLocator(collapseVerifierBtn, { hoverPauseMs: 120, afterPauseMs: 300 });
    }
    if (await simulationTab.isVisible().catch(() => false)) {
      await actor.clickLocator(simulationTab, { hoverPauseMs: 160, afterPauseMs: 1400 });
    }
    await actor.pause(1200);

    actor.scene("syria-grid-sysml", {
      label: "SysML v2 Grid Requirements",
      narration:
        "Linked SysML v2 contracts specify voltage, short-circuit ratio, and harmonic limits in the same workspace.",
    });
    const sysmlTab = sandboxCard.locator(".sb-tab", { hasText: "SyriaReconstructionStudy.sysml" }).first();
    if (await sysmlTab.isVisible({ timeout: 8000 }).catch(() => false)) {
      log("Opening SyriaReconstructionStudy.sysml...");
      await actor.clickLocator(sysmlTab, { hoverPauseMs: 160, afterPauseMs: 1800 });
    }

    actor.scene("syria-grid-report", {
      label: "Live Markdown Study Report",
      narration:
        "A live Markdown report binds directly to both the SysML spec and the converged PSS/E power-flow solver.",
    });
    const reportTab = sandboxCard.locator(".sb-tab", { hasText: "ReconstructionReport.md" }).first();
    if (await reportTab.isVisible({ timeout: 8000 }).catch(() => false)) {
      log("Opening ReconstructionReport.md...");
      await actor.clickLocator(reportTab, { hoverPauseMs: 160, afterPauseMs: 900 });
      const previewTab = viewTablist.getByRole("tab", { name: /^Preview$/i }).first();
      if (
        (await previewTab.isVisible().catch(() => false)) &&
        (await previewTab.getAttribute("aria-selected")) !== "true"
      ) {
        await actor.clickLocator(previewTab, { hoverPauseMs: 140, afterPauseMs: 700 });
      }
      // Wait for live solver interpolation ({{psse.*}} placeholders resolved) before scrolling
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return true;
            return !card.textContent?.includes("{{psse.converged}}");
          },
          { timeout: 10_000 },
        )
        .catch(() => {});
      await actor.pause(1100);
      // Scroll gently inside the rendered markdown report container without moving the outer window
      await page
        .evaluate(() => {
          const card = document.querySelector(".sandbox-card--hero");
          if (!card) return;
          const candidates = Array.from(card.querySelectorAll("div, section, article"));
          const scrollable = candidates.find((el) => el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 220);
          if (scrollable) {
            scrollable.scrollBy({ top: 340, behavior: "smooth" });
          }
        })
        .catch(() => {});
      await actor.pause(1500);
    }

    // Example 3: KiCad PCB & 3D Board View
    actor.scene("kicad-pcb", {
      label: "KiCad PCB Layout & Checks",
      narration:
        "Finally, switch to KiCad PCB to inspect copper traces and hardware design rules directly in WebAssembly.",
    });
    await switchSandboxLanguage(page, sandboxCard, actor, "KiCad", /KiCad/i);
    if (await collapseVerifierBtn.isVisible({ timeout: 800 }).catch(() => false)) {
      await actor.clickLocator(collapseVerifierBtn, { hoverPauseMs: 120, afterPauseMs: 250 });
    }
    const kicadCodeTab = viewTablist.getByRole("tab", { name: /^Code$/i }).first();
    if (await kicadCodeTab.isVisible({ timeout: 2000 }).catch(() => false)) {
      await actor.clickLocator(kicadCodeTab, { hoverPauseMs: 150, afterPauseMs: 600 });
    }
    // Wait for KiCad parse/3D preparation to settle
    await page
      .waitForFunction(
        () => {
          const card = document.querySelector(".sandbox-card--hero");
          if (!card) return true;
          const pill = card.querySelector('[data-testid="sandbox-verifier-toggle"]');
          const txt = pill?.textContent ?? "";
          return txt.includes("Live") && !txt.includes("Checking") && !txt.includes("Verifying");
        },
        { timeout: 30_000 },
      )
      .catch(() => {});
    await actor.pause(1200);

    actor.scene("kicad-3d", {
      label: "KiCad 3D Board Assembly",
      narration: "Switch to 3D mode to orbit the full printed circuit board assembly in WebGL.",
    });
    const kicad3dTab = viewTablist.getByRole("tab", { name: /^3D/i }).first();
    await kicad3dTab.waitFor({ state: "visible", timeout: 20_000 });
    await actor.clickLocator(kicad3dTab, { hoverPauseMs: 180, afterPauseMs: 800 });
    const pcbCanvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();
    await pcbCanvas3d.waitFor({ state: "visible", timeout: 60_000 });
    await actor.pause(1300);

    const pcbBox = await pcbCanvas3d.boundingBox();
    if (pcbBox) {
      log("Orbiting KiCad 3D PCB assembly...");
      const px = pcbBox.x + pcbBox.width * 0.52;
      const py = pcbBox.y + pcbBox.height * 0.52;
      await actor.drag(px - 110, py + 15, px + 135, py - 40, { durationMs: 1150 });
      await actor.pause(1200);
      await actor.drag(px + 115, py - 30, px - 80, py + 35, { durationMs: 1150 });
      await actor.pause(1800);
    }

    log("Recording complete.");
  },
};
