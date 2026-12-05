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
 * Waits for a 3D WebGL canvas inside `sandboxCard`, clicking `Retry` if GPU context init transiently fails.
 *
 * @param {import("playwright").Locator} sandboxCard
 * @param {import("playwright").Locator} canvasLocator
 * @param {number} [timeoutMs=60000]
 */
async function waitFor3dCanvas(sandboxCard, canvasLocator, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  const retryBtn = sandboxCard.getByRole("button", { name: /^Retry$/i }).first();
  while (Date.now() < deadline) {
    if (await canvasLocator.isVisible().catch(() => false)) {
      return;
    }
    if (await retryBtn.isVisible().catch(() => false)) {
      await retryBtn.click().catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for 3D WebGL canvas`);
}

/**
 * Shows or hides the injected automation cursor layer so idle holds look clean.
 *
 * @param {import("playwright").Page} page
 * @param {boolean} visible
 */
async function setCursorVisible(page, visible) {
  await page
    .evaluate((show) => {
      const layer = document.getElementById("ms-automation-cursor-layer");
      if (layer) {
        layer.style.transition = "opacity 160ms ease";
        layer.style.opacity = show ? "1" : "0";
      }
    }, visible)
    .catch(() => {});
}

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

    const sandboxCard = page.locator(".sandbox-card--hero").first();
    const readmeBubbleClose = sandboxCard.locator('[data-testid="readme-bubble-close"]').first();

    // Warm up embedded WASM playground & diagram behind a cutSpan so Hero/Editor open with zero loading bars or README overlap
    await actor.cutSpan("page-warmup", async () => {
      await sandboxCard.waitFor({ state: "visible", timeout: 60_000 });
      await page.waitForSelector(".sb-toolbar", { timeout: 60_000 });
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            const text = card.textContent ?? "";
            if (/Loading Modelica|Loading ModelScript|Rendering diagram/i.test(text)) return false;
            const pill = card.querySelector('[data-testid="sandbox-verifier-toggle"]');
            const pillTxt = pill?.textContent ?? "";
            return pillTxt.includes("Live") && !pillTxt.includes("41 issue") && !pillTxt.includes("Verifying");
          },
          { timeout: 35_000 },
        )
        .catch(() => {});
      await actor.pause(400);
      if (await readmeBubbleClose.isVisible().catch(() => false)) {
        await readmeBubbleClose.click().catch(() => {});
      }
      await actor.pause(300);
      if (await readmeBubbleClose.isVisible().catch(() => false)) {
        await readmeBubbleClose.click().catch(() => {});
      }
      // Inject clean report table & metric badge typography polish + hide decorative hero arrow callouts
      await page
        .evaluate(() => {
          if (!document.getElementById("ms-studio-report-polish")) {
            const style = document.createElement("style");
            style.id = "ms-studio-report-polish";
            style.textContent = `
              [data-testid="markdown-report-panel"] table {
                width: 100%;
                border-collapse: collapse;
                margin: 14px 0 20px;
                border: 1px solid rgba(148, 163, 184, 0.22);
                border-radius: 10px;
                overflow: hidden;
                background: rgba(15, 23, 42, 0.45);
              }
              [data-testid="markdown-report-panel"] th {
                background: rgba(30, 41, 59, 0.78);
                color: #e2e8f0;
                font-weight: 700;
                text-align: left;
                padding: 10px 14px;
                border-bottom: 1px solid rgba(148, 163, 184, 0.24);
              }
              [data-testid="markdown-report-panel"] td {
                padding: 9px 14px;
                border-bottom: 1px solid rgba(148, 163, 184, 0.12);
              }
              [data-testid="markdown-report-panel"] tr:nth-child(even) td {
                background: rgba(30, 41, 59, 0.24);
              }
            `;
            document.head.appendChild(style);
          }
          const nodes = Array.from(document.querySelectorAll("div, span, p, svg"));
          for (const node of nodes) {
            const txt = (node.textContent ?? "").trim();
            if (/^(Try me live\s*right here!|Zero-install\s*Editor & Studio!)$/i.test(txt)) {
              const target =
                node.parentElement && (node.parentElement.textContent ?? "").trim().length < 80
                  ? node.parentElement
                  : node;
              if (target && "style" in target) {
                target.style.display = "none";
              }
            }
          }
          window.scrollTo(0, 0);
        })
        .catch(() => {});
      await setCursorVisible(page, false);
      await actor.pause(450);
    });

    actor.scene("hero", {
      label: "Hero Landing Page",
      narration:
        "How do we trust a model an AI wrote? You compile, lint, formally verify, and simulate it on every change.",
    });
    await setCursorVisible(page, false);
    await actor.pause(5200);

    actor.scene("frame-editor", {
      label: "Embedded Verification Workbench",
      narration: "Every engineering language runs client-side in WebAssembly—right inside a browser tab.",
    });
    await setCursorVisible(page, true);
    await actor.primeCursor(960, 240);
    await actor.smoothScrollToLocator(sandboxCard, { topOffset: 108, durationMs: 1100 });
    await actor.pause(1800);

    // Early showcase: Package Registry + Add Component search & catalog browsing
    actor.scene("package-registry", {
      label: "Content-Addressable Package Registry",
      narration:
        "Pull verified Modelica libraries, SPICE parts, and grid components straight from the Ed25519 package registry inside the editor.",
    });
    const addCompBtn = sandboxCard.getByRole("button", { name: /Add Component/i }).first();
    const addCompReady = await addCompBtn
      .waitFor({ state: "visible", timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    if (addCompReady) {
      log("Opening Add Component registry modal...");
      await actor.clickLocator(addCompBtn, { hoverPauseMs: 120, afterPauseMs: 400 });
      const modalSearch = page.locator('[role="dialog"] input[type="text"]').first();
      if (
        await modalSearch
          .waitFor({ state: "visible", timeout: 8000 })
          .then(() => true)
          .catch(() => false)
      ) {
        await modalSearch.fill("Motor");
        await actor.pause(750);
        await modalSearch.fill("");
        await actor.pause(400);
        // Smoothly scroll the catalog grid to show many registry components
        await page
          .evaluate(() => {
            const dlg = document.querySelector('[role="dialog"]');
            if (!dlg) return;
            const scrollers = Array.from(dlg.querySelectorAll("div")).filter(
              (el) => el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 160,
            );
            scrollers[0]?.scrollBy({ top: 360, behavior: "smooth" });
          })
          .catch(() => {});
        await actor.pause(900);
        await page
          .evaluate(() => {
            const dlg = document.querySelector('[role="dialog"]');
            if (!dlg) return;
            const scrollers = Array.from(dlg.querySelectorAll("div")).filter(
              (el) => el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 160,
            );
            scrollers[0]?.scrollBy({ top: 440, behavior: "smooth" });
          })
          .catch(() => {});
        await actor.pause(1200);
      }
      const closeCompBtn = page.locator('button[aria-label="Close Add Component"]').first();
      if (await closeCompBtn.isVisible().catch(() => false)) {
        await actor.clickLocator(closeCompBtn, { hoverPauseMs: 100, afterPauseMs: 250 });
      } else {
        await page.keyboard.press("Escape").catch(() => {});
      }
    } else {
      await actor.pause(3200);
    }

    // Ensure README is closed and reveal clean MultiBody schematic
    actor.scene("close-readme-diagram", {
      label: "Robotic Arm Schematic",
      narration: "Open our 3-DOF robotic packing cell to inspect the MultiBody schematic and PID loops.",
    });
    const viewTablist = sandboxCard.locator('[role="tablist"][aria-label="Workbench view"]');
    const diagramTab = viewTablist.getByRole("tab", { name: /^Diagram$/i });
    const codeTab = viewTablist.getByRole("tab", { name: /^Code$/i });
    const simulationTab = viewTablist.getByRole("tab", { name: /^Simulation$/i });
    const threeDTab = viewTablist.getByRole("tab", { name: /^3D$/i });

    await actor.cutSpan("diagram-ready", async () => {
      if (await readmeBubbleClose.isVisible().catch(() => false)) {
        log("Closing README bubble immediately to reveal diagram...");
        await readmeBubbleClose.click().catch(() => {});
        await actor.pause(200);
      }
      await simulationTab.waitFor({ state: "visible", timeout: 60_000 });
      await threeDTab.waitFor({ state: "visible", timeout: 60_000 });
      if (
        (await diagramTab.isVisible().catch(() => false)) &&
        (await diagramTab.getAttribute("aria-selected")) !== "true"
      ) {
        await diagramTab.click().catch(() => {});
      }
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            return !/Loading Modelica|Rendering diagram/i.test(card.textContent ?? "");
          },
          { timeout: 20_000 },
        )
        .catch(() => {});
      await actor.pause(300);
    });

    const cardBox = await sandboxCard.boundingBox();
    if (cardBox) {
      await actor.moveTo(cardBox.x + cardBox.width * 0.56, cardBox.y + cardBox.height * 0.52, { durationMs: 1100 });
      await actor.pause(3400);
    } else {
      await actor.pause(3800);
    }

    // Switch to Code & demonstrate live Fault Injection -> click diagnostic to scroll to fault line -> Fix with Agent
    actor.scene("fault-inject", {
      label: "Live Fault Injection & Quick Fix",
      narration:
        "Inject a structural fault—click the diagnostic to jump straight to the offending equation, then repair all four formal gates automatically.",
    });
    await setCursorVisible(page, true);
    await actor.clickLocator(codeTab, { hoverPauseMs: 120, afterPauseMs: 350 });

    const faultTrigger = sandboxCard.locator("button.sb-fault-trigger").first();
    const faultMenu = sandboxCard.locator('[role="menu"][aria-label="Inject stackable faults"]').first();
    if (await faultTrigger.isVisible({ timeout: 5000 }).catch(() => false)) {
      log("Opening Inject fault menu...");
      await actor.clickLocator(faultTrigger, { hoverPauseMs: 120, afterPauseMs: 280 });

      const firstFaultOption = faultMenu.locator('button[role="menuitemcheckbox"].sb-fault-option').first();
      if (await firstFaultOption.isVisible().catch(() => false)) {
        log("Injecting fault into RoboticArmMultiBody.mo...");
        await actor.clickLocator(firstFaultOption, { hoverPauseMs: 140, afterPauseMs: 220 });
        await page.keyboard.press("Escape").catch(() => {});
        await actor.pause(150);
        if (await faultMenu.isVisible().catch(() => false)) {
          await actor.clickLocator(faultTrigger, { hoverPauseMs: 80, afterPauseMs: 180 });
        }

        // Click the M7101/M7803 diagnostic item so Monaco scrolls right to the injected equation line
        const diagItem = sandboxCard.locator(".sb-diag-item").first();
        if (
          await diagItem
            .waitFor({ state: "visible", timeout: 6000 })
            .then(() => true)
            .catch(() => false)
        ) {
          log("Clicking diagnostic to scroll editor directly to fault line...");
          await actor.clickLocator(diagItem, { hoverPauseMs: 140, afterPauseMs: 300 });
        }
        await actor.pause(1600);

        // Repair genuinely via closed-loop Fix with Agent (skipping inline disable-lint suppression)
        const agentFixBtn = sandboxCard.locator("button.sb-agent-fix-btn").first();
        if (
          await agentFixBtn
            .waitFor({ state: "visible", timeout: 5000 })
            .then(() => true)
            .catch(() => false)
        ) {
          log("Clicking Fix with Agent to patch injected fault from CST span...");
          await actor.clickLocator(agentFixBtn, { hoverPauseMs: 160, afterPauseMs: 400 });
        }
        await sandboxCard
          .locator('[data-testid="verifier-clean-gates"]')
          .first()
          .waitFor({ state: "visible", timeout: 12_000 })
          .catch(() => {});
      }
    }

    // Hold briefly showing all 4 gates green (PASS) after agent repair, then collapse verifier drawer
    await actor.pause(1400);
    const collapseVerifierBtn = sandboxCard.locator('[aria-label="Collapse Verifier drawer"]').first();
    if (await collapseVerifierBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await actor.clickLocator(collapseVerifierBtn, { hoverPauseMs: 100, afterPauseMs: 220 });
    }

    // Transition to Simulation inside cutSpan so `simulate` opens directly on the solved DAE plot
    await actor.cutSpan("sim-plot-render", async () => {
      await simulationTab.click().catch(() => {});
      await actor.pause(250);
      const runSimButton = sandboxCard.getByRole("button", { name: /^Run Simulation$/i }).first();
      if (await runSimButton.isVisible({ timeout: 1800 }).catch(() => false)) {
        await runSimButton.click().catch(() => {});
      }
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
      await setCursorVisible(page, false);
      await actor.pause(550);
    });

    // Run Simulation & inspect single trajectory (cursor hidden cleanly)
    actor.scene("simulate", {
      label: "DAE Simulation",
      narration: "Solve the continuous DAE system directly in WebAssembly.",
    });
    await actor.pause(3200);

    // Transition to 3D inside cutSpan with full Three.js mesh warmup so Frame 1 shows the robot
    const canvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();
    await actor.cutSpan("3d-init", async () => {
      await threeDTab.click().catch(() => {});
      await waitFor3dCanvas(sandboxCard, canvas3d, 45_000);
      await setCursorVisible(page, true);
      await actor.pause(1550);
    });

    // Show 3D animation
    actor.scene("view-3d", {
      label: "3D Multi-Body Animation",
      narration: "Visualize the live actuated robotic packing cell in hardware WebGL.",
    });
    await actor.pause(1000);

    const canvasBox = await canvas3d.boundingBox();
    if (canvasBox) {
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 95, cy, cx + 115, cy - 28, { durationMs: 1000 });
      await actor.pause(1400);
    } else {
      await actor.pause(1800);
    }

    // Return to Simulation -> Verify Mode (Zonotope Formal Reachability) + Bands + tcpY!
    actor.scene("verification-tubes", {
      label: "Formal Verification Tubes (tcpY)",
      narration: "Switch to Verify mode for formal zonotope reachability, enable Bands, and isolate tcpY.",
    });
    const verifyModeBtn = sandboxCard.locator('button[title="Formal set-based reachability verification"]').first();
    const verifyVisible = await actor.cutSpan("sim-return-init", async () => {
      await simulationTab.click().catch(() => {});
      const ok = await verifyModeBtn
        .waitFor({ state: "visible", timeout: 25_000 })
        .then(() => true)
        .catch(() => false);
      if (ok) await actor.pause(250);
      return ok;
    });
    if (verifyVisible) {
      log("Switching simulation mode to Verify (Formal Zonotope Reachability)...");
      await actor.clickLocator(verifyModeBtn, { hoverPauseMs: 90, afterPauseMs: 220 });

      const verifySetBtn = sandboxCard.getByRole("button", { name: /^Verify Set$/i }).first();
      const verifySetReady = await verifySetBtn
        .waitFor({ state: "visible", timeout: 8000 })
        .then(() => true)
        .catch(() => false);
      if (verifySetReady) {
        log("Running Formal Zonotope Verification (Verify Set)...");
        await actor.clickLocator(verifySetBtn, { hoverPauseMs: 90, afterPauseMs: 160 });
        await actor.cutSpan("verify-run", async () => {
          await page
            .waitForFunction(
              () => {
                const card = document.querySelector(".sandbox-card--hero");
                if (!card) return true;
                const btns = Array.from(card.querySelectorAll("button"));
                return !btns.some((b) => /Verifying|Sweeping|Simulating|Sampling/i.test(b.textContent ?? ""));
              },
              { timeout: 45_000 },
            )
            .catch(() => {});
          await sandboxCard
            .locator('[data-testid="ensemble-toolbar-controls"]')
            .first()
            .waitFor({ state: "visible", timeout: 15_000 })
            .catch(() => {});
          await actor.pause(350);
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
        await actor.clickLocator(bandsBtn, { hoverPauseMs: 80, afterPauseMs: 180 });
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
          await actor.clickLocator(tcpYCheckbox, { hoverPauseMs: 80, afterPauseMs: 180 });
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
            await actor.clickLocator(cb, { hoverPauseMs: 70, afterPauseMs: 140 });
            clicked = true;
            break;
          }
        }
        if (!clicked) break;
      }
    }
    await actor.pause(1500);

    // Transition to 3D Path Tubes inside cutSpan with full Three.js warmup so Frame 1 shows Path Tubes + Ghosts
    await actor.cutSpan("3d-tubes-init", async () => {
      await threeDTab.click().catch(() => {});
      await waitFor3dCanvas(sandboxCard, canvas3d, 45_000);
      const pathTubesBtn = sandboxCard.getByRole("button", { name: /Path Tubes/i }).first();
      const pathTubesVisible = await pathTubesBtn
        .waitFor({ state: "visible", timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      if (pathTubesVisible) {
        const isPressed = (await pathTubesBtn.getAttribute("aria-pressed")) === "true";
        if (!isPressed) {
          log("Enabling 3D Path Tubes overlay...");
          await pathTubesBtn.click().catch(() => {});
        }
      }
      await actor.pause(1750);
    });

    // Orbit 3D Path Tubes
    actor.scene("tubes-3d", {
      label: "3D Swept Path Tubes",
      narration: "Back in 3D, inspect the swept reachability tubes enclosing every robot trajectory.",
    });
    await actor.pause(1400);
    if (canvasBox) {
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 110, cy + 10, cx + 130, cy - 32, { durationMs: 1200 });
      await actor.pause(2200);
    } else {
      await actor.pause(2400);
    }

    // Example 2: Polyglot Digital Thread — Synthetic Syrian 400/230 kV Grid (PSS/E + SysML v2 + Live Markdown Report)
    actor.scene("syria-grid-psse", {
      label: "Synthetic Syrian 400 kV Grid (PSS/E)",
      narration:
        "Next, a synthetic reconstruction model of Syria's 400 kilovolt grid, pairing PSS/E power flow with 50 hertz dynamics.",
    });
    await actor.cutSpan("psse-init", async () => {
      await switchSandboxLanguage(page, sandboxCard, actor, "PSCAD", /PSCAD/i);
      const psseTab = sandboxCard.locator(".sb-tab", { hasText: "SyriaGrid400kV.raw" }).first();
      if (await psseTab.isVisible({ timeout: 8000 }).catch(() => false)) {
        log("Opening SyriaGrid400kV.raw...");
        await psseTab.click().catch(() => {});
        await actor.pause(400);
      }
      if (await readmeBubbleClose.isVisible().catch(() => false)) {
        await readmeBubbleClose.click().catch(() => {});
        await actor.pause(200);
      }
      if (await collapseVerifierBtn.isVisible().catch(() => false)) {
        await collapseVerifierBtn.click().catch(() => {});
        await actor.pause(200);
      }
      if (await simulationTab.isVisible().catch(() => false)) {
        await simulationTab.click().catch(() => {});
      }
      // Wait for PSS/E solver & chart surface to settle cleanly before cutting back in
      const simChartReady = await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            if ((card.textContent ?? "").includes("Preparing simulation")) return false;
            const charts = card.querySelectorAll(".recharts-surface, svg.recharts-surface, canvas");
            for (const el of charts) {
              const rect = el.getBoundingClientRect();
              if (rect.width >= 260 && rect.height >= 160) return true;
            }
            return false;
          },
          { timeout: 15_000 },
        )
        .then(() => true)
        .catch(() => false);
      if (!simChartReady && (await diagramTab.isVisible().catch(() => false))) {
        await diagramTab.click().catch(() => {});
      }
      await setCursorVisible(page, false);
      await actor.pause(550);
    });
    await actor.pause(5600);

    actor.scene("syria-grid-sysml", {
      label: "SysML v2 Spec, Diagram & Inspector",
      narration:
        "Linked SysML v2 contracts unify source requirements, architecture diagrams, and inspector matrices in one workspace.",
    });
    const sysmlTab = sandboxCard.locator(".sb-tab", { hasText: "SyriaReconstructionStudy.sysml" }).first();
    const inspectorTab = viewTablist.getByRole("tab", { name: /^Inspector$/i }).first();
    if (await sysmlTab.isVisible({ timeout: 8000 }).catch(() => false)) {
      log("Opening SyriaReconstructionStudy.sysml (Code -> Diagram -> Inspector)...");
      await actor.cutSpan("sysml-open", async () => {
        await sysmlTab.click().catch(() => {});
        await actor.pause(350);
        if (await readmeBubbleClose.isVisible().catch(() => false)) {
          await readmeBubbleClose.click().catch(() => {});
          await actor.pause(150);
        }
        if (await codeTab.isVisible().catch(() => false)) {
          await codeTab.click().catch(() => {});
        }
        await sandboxCard
          .locator(".monaco-editor .view-line")
          .first()
          .waitFor({ state: "visible", timeout: 8000 })
          .catch(() => {});
        await setCursorVisible(page, true);
        await actor.pause(450);
      });
      await actor.pause(1850);
      if (await diagramTab.isVisible().catch(() => false)) {
        await actor.clickLocator(diagramTab, { hoverPauseMs: 100, afterPauseMs: 300 });
        await actor.pause(1900);
      }
      if (await inspectorTab.isVisible().catch(() => false)) {
        await actor.clickLocator(inspectorTab, { hoverPauseMs: 100, afterPauseMs: 300 });
        await actor.pause(1900);
      }
    }

    actor.scene("syria-grid-report", {
      label: "Live Markdown Study Report",
      narration:
        "A live Markdown report binds directly to both the SysML spec, the embedded schematic diagram, and converged PSS/E telemetry.",
    });
    const reportTab = sandboxCard.locator(".sb-tab", { hasText: "ReconstructionReport.md" }).first();
    if (await reportTab.isVisible({ timeout: 8000 }).catch(() => false)) {
      log("Opening ReconstructionReport.md...");
      await actor.cutSpan("report-resolve", async () => {
        // Leave Inspector mode first so switching to Markdown doesn't trigger the Inspector error boundary
        if (await codeTab.isVisible().catch(() => false)) {
          await codeTab.click().catch(() => {});
          await actor.pause(150);
        }
        await reportTab.click().catch(() => {});
        await actor.pause(200);
        const previewTab = viewTablist.getByRole("tab", { name: /^Preview$/i }).first();
        if (
          (await previewTab.isVisible().catch(() => false)) &&
          (await previewTab.getAttribute("aria-selected")) !== "true"
        ) {
          await previewTab.click().catch(() => {});
        }
        const retryViewBtn = sandboxCard.getByRole("button", { name: /^Retry$/i }).first();
        if (await retryViewBtn.isVisible().catch(() => false)) {
          await retryViewBtn.click().catch(() => {});
        }
        await sandboxCard
          .locator('[data-testid="markdown-report-panel"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 })
          .catch(() => {});
        await page
          .waitForFunction(
            () => {
              const card = document.querySelector(".sandbox-card--hero");
              if (!card) return true;
              return !card.textContent?.includes("{{psse.converged}}");
            },
            { timeout: 12_000 },
          )
          .catch(() => {});
        await setCursorVisible(page, false);
        await actor.pause(450);
      });
      await actor.pause(1200);
      // Scroll smoothly inside MarkdownReportPanel down to show the embedded SyriaGrid400kV diagram & Requirements Matrix
      await page
        .evaluate(() => {
          const panel = document.querySelector('[data-testid="markdown-report-panel"]');
          panel?.scrollBy({ top: 580, behavior: "smooth" });
        })
        .catch(() => {});
      await actor.pause(2200);
      await page
        .evaluate(() => {
          const panel = document.querySelector('[data-testid="markdown-report-panel"]');
          panel?.scrollBy({ top: 560, behavior: "smooth" });
        })
        .catch(() => {});
      await actor.pause(1600);
    }

    // Example 2b: Polyglot Semantic Coordinator (Surgical Robot Harmonic Drive — TGG -> Merkle -> Nelson-Oppen)
    actor.scene("semantic-coordinator", {
      label: "Polyglot Nelson-Oppen Verification",
      narration:
        "In the multi-language coordinator, widening a STEP tolerance updates Merkle hashes and TGG links to flag an instant Nelson-Oppen conflict across all four domains.",
    });
    const coordTab = page.locator("#coord-tab-robotics-gdt-tolerance").first();
    if (await coordTab.isVisible().catch(() => false)) {
      await actor.cutSpan("coordinator-init", async () => {
        await coordTab.scrollIntoViewIfNeeded().catch(() => {});
        await coordTab.click().catch(() => {});
        await setCursorVisible(page, true);
        await actor.pause(600);
      });
      await actor.pause(1800);
      const looseBtn = page.locator("button.preset-btn", { hasText: /Loosen STEP Bore Tolerance/i }).first();
      if (await looseBtn.isVisible().catch(() => false)) {
        await looseBtn.click().catch(() => {});
        await actor.pause(2200);
      }
      const nomBtn = page.locator("button.preset-btn", { hasText: /Nominal H7\/g6/i }).first();
      if (await nomBtn.isVisible().catch(() => false)) {
        await nomBtn.click().catch(() => {});
        await actor.pause(1200);
      }
      await sandboxCard.scrollIntoViewIfNeeded().catch(() => {});
      await actor.pause(400);
    }

    // Example 3: KiCad PCB & 3D Board View
    actor.scene("kicad-pcb", {
      label: "KiCad PCB Layout & Checks",
      narration:
        "Finally, switch to KiCad PCB to inspect copper traces and hardware design rules directly in WebAssembly.",
    });
    await actor.cutSpan("kicad-init", async () => {
      await switchSandboxLanguage(page, sandboxCard, actor, "KiCad", /KiCad/i);
      const kicadCodeTab = viewTablist.getByRole("tab", { name: /^Code$/i }).first();
      if (await kicadCodeTab.isVisible().catch(() => false)) {
        await kicadCodeTab.click().catch(() => {});
      }
      // Keep the DRC / Verifier drawer open so copper design rule gates are visible beside the KiCad layout
      if (!(await collapseVerifierBtn.isVisible().catch(() => false))) {
        const verifierToggle = sandboxCard.locator('[data-testid="sandbox-verifier-toggle"]').first();
        if (await verifierToggle.isVisible().catch(() => false)) {
          await verifierToggle.click().catch(() => {});
        }
      }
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
      await setCursorVisible(page, false);
      await actor.pause(450);
    });
    await actor.pause(4800);

    actor.scene("kicad-3d", {
      label: "KiCad 3D Board Assembly",
      narration: "Switch to 3D mode to orbit the full printed circuit board assembly in WebGL.",
    });
    const kicad3dTab = viewTablist.getByRole("tab", { name: /^3D/i }).first();
    const pcbCanvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();
    await actor.cutSpan("kicad-3d-init", async () => {
      // Ensure Verifier drawer is collapsed so KiCad 3D PCB fills the entire widescreen viewport
      const verifierToggleBtn = sandboxCard.locator('[data-testid="sandbox-verifier-toggle"]').first();
      if (await collapseVerifierBtn.isVisible().catch(() => false)) {
        await collapseVerifierBtn.click().catch(() => {});
      } else if ((await verifierToggleBtn.getAttribute("aria-pressed").catch(() => "false")) === "true") {
        await verifierToggleBtn.click().catch(() => {});
      }
      await actor.pause(200);
      await kicad3dTab.waitFor({ state: "visible", timeout: 20_000 });
      await kicad3dTab.click().catch(() => {});
      await waitFor3dCanvas(sandboxCard, pcbCanvas3d, 60_000);
      await setCursorVisible(page, true);
      await actor.pause(900);
    });
    await actor.pause(600);

    const pcbBox = await pcbCanvas3d.boundingBox();
    if (pcbBox) {
      log("Orbiting KiCad 3D PCB assembly...");
      const px = pcbBox.x + pcbBox.width * 0.52;
      const py = pcbBox.y + pcbBox.height * 0.52;
      await actor.drag(px - 110, py + 15, px + 135, py - 40, { durationMs: 1200 });
      await actor.pause(2200);
    } else {
      await actor.pause(3400);
    }

    log("Recording complete.");
  },
};
