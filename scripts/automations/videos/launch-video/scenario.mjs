// SPDX-License-Identifier: AGPL-3.0-or-later
/* global document, window */

/**
 * Scenario: ModelScript Flagship Launch Video (Democratized Physical AI — 5-Scene Linear/Arc Showcase)
 *   1. cleanroom-wasm: 174 Formats & 93 Clean-Room Stdlibs in zero-install browser WASM (RoboticArmMultiBody.mo)
 *   2. anti-hack-rlvr: Block AI equation reward hacks (<5ms WASM GLR + CST span jump + Fix with Agent -> 4/4 Gates 1.00)
 *   3. zonotope-3d-proofs: Formal Zonotope reachability envelope (tcpY Bands) -> 3D Swept Path Tubes collision clearance
 *   4. polyglot-nelson-oppen: Merkle CSTs + TGG + 22 Nelson-Oppen theory oracles (SyriaGrid400kV.raw <-> SysML v2 <-> Report)
 *   5. democratized-flywheel: Open Commons Catalog & RLVR Datasets (Universities) + 100k Air-Gapped HPC Sweeps (Sovereign Labs)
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
 * Isolates a target root element (`#polyglot-sandbox` or `#showcase`) by hiding
 * existing sibling page chrome along its ancestor chain up to `document.body`,
 * while leaving future body-appended portals/dialogs completely untouched.
 *
 * @param {import("playwright").Page} page
 * @param {string} targetId
 */
async function isolateStageElement(page, targetId) {
  await page
    .evaluate((id) => {
      let cur = document.getElementById(id);
      while (cur && cur !== document.body) {
        const parent = cur.parentElement;
        if (parent) {
          for (const sib of Array.from(parent.children)) {
            if (
              sib !== cur &&
              sib.id !== "ms-automation-cursor-layer" &&
              sib.tagName !== "STYLE" &&
              sib.tagName !== "SCRIPT"
            ) {
              /** @type {HTMLElement} */ (sib).style.display = "none";
            }
          }
        }
        cur = parent;
      }
    }, targetId)
    .catch(() => {});
}

/**
 * Injects clean full-bleed studio framing on the homepage so `.sandbox-card--hero`
 * fills 1920x1080 edge-to-edge without VitePress marketing navbars or footer cards.
 *
 * @param {import("playwright").Page} page
 */
async function enableFullBleedWorkbenchStage(page) {
  await isolateStageElement(page, "polyglot-sandbox");
  await page
    .evaluate(() => {
      if (!document.getElementById("ms-studio-fullbleed")) {
        const style = document.createElement("style");
        style.id = "ms-studio-fullbleed";
        style.textContent = `
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            background: #0d1117 !important;
            overflow: hidden !important;
          }
          .VPNav, .VPLocalNav, .VPFooter, .VPSkipLink,
          .sbs-poster, .sbs-try-anchor, .sb-hero-meta {
            display: none !important;
          }
          .VPContent, .VPHome {
            padding: 0 !important;
            margin: 0 !important;
          }
          #polyglot-sandbox, #polyglot-sandbox .sbs-live {
            margin: 0 !important;
            padding: 0 !important;
            max-width: 100vw !important;
            width: 100vw !important;
            height: 100vh !important;
          }
          .sandbox-card--hero {
            --sb-stage-height: calc(100vh - 54px) !important;
            margin: 0 !important;
            max-width: 100vw !important;
            width: 100vw !important;
            height: 100vh !important;
            border-radius: 0 !important;
            border: none !important;
            box-shadow: none !important;
          }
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
        `;
        document.head.appendChild(style);
      }
      window.scrollTo(0, 0);
      window.dispatchEvent(new Event("resize"));
    })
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
  const langTrigger = sandboxCard.locator('button[aria-label="Select engineering language"]').first();
  await langTrigger.waitFor({ state: "visible", timeout: 20_000 });
  await langTrigger.click({ force: true }).catch(() => {});

  const filterInput = sandboxCard.locator('input[aria-label="Filter languages"]').first();
  const opened = await filterInput
    .waitFor({ state: "visible", timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) {
    await langTrigger.click({ force: true }).catch(() => {});
  }
  await filterInput.waitFor({ state: "visible", timeout: 10_000 });
  await filterInput.fill(query);
  await actor.pause(300);

  const option = sandboxCard
    .locator('[role="listbox"][aria-label="Engineering languages"] [role="option"]')
    .filter({ hasText: optionPattern })
    .first();
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click({ force: true }).catch(() => {});

  await page
    .waitForFunction(() => !document.querySelector(".sandbox-card--hero .sb-lang-switch-modal"), { timeout: 30_000 })
    .catch(() => {});
  await actor.pause(600);

  const readmeClose = sandboxCard.locator('[data-testid="readme-bubble-close"]').first();
  if (await readmeClose.isVisible().catch(() => false)) {
    await readmeClose.click().catch(() => {});
  }
}

/** @type {import("../../lib/registry.mjs").AutomationScenario} */
export default {
  id: "launch-video",
  name: "ModelScript — Democratizing Physical AI Across 174 Engineering Formats",
  description:
    "Linear/Arc-inspired flagship launch showcase: 174 clean-room WASM formats, anti-hack RLVR diagnostics, Zonotope & 3D path tubes, Merkle/TGG/Nelson-Oppen verification, and Open Commons + Air-Gapped Sovereign HPC sweeps.",
  defaultUrl: "http://localhost:4180/",
  defaultTheme: "dark",

  async run({ page, actor, url, log }) {
    const baseUrl = url.replace(/\/+$/, "");
    log("Loading ModelScript Studio workbench in dark mode...");
    await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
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
    const viewTablist = sandboxCard.locator('[role="tablist"][aria-label="Workbench view"]');
    const diagramTab = viewTablist.getByRole("tab", { name: /^Diagram$/i });
    const codeTab = viewTablist.getByRole("tab", { name: /^Code$/i });
    const simulationTab = viewTablist.getByRole("tab", { name: /^Simulation$/i });
    const threeDTab = viewTablist.getByRole("tab", { name: /^3D$/i });

    // Warm up WASM workbench & switch to full-bleed studio stage behind cutSpan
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

      await enableFullBleedWorkbenchStage(page);
      await actor.pause(450);

      if (await readmeBubbleClose.isVisible().catch(() => false)) {
        await readmeBubbleClose.click().catch(() => {});
        await actor.pause(250);
      }
      if (
        (await diagramTab.isVisible().catch(() => false)) &&
        (await diagramTab.getAttribute("aria-selected")) !== "true"
      ) {
        await diagramTab.click().catch(() => {});
      }
      await actor.pause(450);
      await setCursorVisible(page, true);
      await actor.primeCursor(980, 420);
    });

    // -------------------------------------------------------------------------
    // Scene 1: cleanroom-wasm (174 Formats & 93 Clean-Room Stdlibs in Browser WASM)
    // -------------------------------------------------------------------------
    actor.scene("cleanroom-wasm", {
      label: "174 Formats & 93 Clean-Room Stdlibs in WASM",
    });
    await actor.pause(950);

    const langTrigger = sandboxCard.locator('button[aria-label="Select engineering language"]').first();
    if (await langTrigger.isVisible().catch(() => false)) {
      await actor.clickLocator(langTrigger, { hoverPauseMs: 140, afterPauseMs: 380 });
      const filterInput = sandboxCard.locator('input[aria-label="Filter languages"]').first();
      if (
        await filterInput
          .waitFor({ state: "visible", timeout: 3500 })
          .then(() => true)
          .catch(() => false)
      ) {
        await filterInput.fill("PSS/E");
        await actor.pause(700);
        await filterInput.fill("SysML");
        await actor.pause(700);
        await filterInput.fill("");
        await actor.pause(850);
      }
      await page.keyboard.press("Escape").catch(() => {});
      await actor.pause(250);
    }

    await actor.moveTo(960, 500, { durationMs: 850 });
    await actor.pause(1500);

    // -------------------------------------------------------------------------
    // Scene 2: anti-hack-rlvr (Block AI Reward Hacks -> CST Span -> 4-Gate 1.00)
    // -------------------------------------------------------------------------
    await actor.cutSpan("code-tab-prep", async () => {
      await codeTab.click().catch(() => {});
      await sandboxCard
        .locator(".monaco-editor .view-line")
        .first()
        .waitFor({ state: "visible", timeout: 8000 })
        .catch(() => {});
      await actor.pause(350);
    });

    actor.scene("anti-hack-rlvr", {
      label: "Block AI Reward Hacks (<5ms 4-Gate Verifier)",
    });

    const faultTrigger = sandboxCard.locator("button.sb-fault-trigger").first();
    const faultMenu = sandboxCard.locator('[role="menu"][aria-label="Inject stackable faults"]').first();
    if (await faultTrigger.isVisible({ timeout: 5000 }).catch(() => false)) {
      log("Injecting reward-hack / structural contradiction fault...");
      await actor.clickLocator(faultTrigger, { hoverPauseMs: 110, afterPauseMs: 240 });
      const firstFaultOption = faultMenu.locator('button[role="menuitemcheckbox"].sb-fault-option').first();
      if (await firstFaultOption.isVisible().catch(() => false)) {
        await actor.clickLocator(firstFaultOption, { hoverPauseMs: 120, afterPauseMs: 200 });
        await page.keyboard.press("Escape").catch(() => {});
        await actor.pause(160);

        const diagItem = sandboxCard.locator(".sb-diag-item").first();
        if (
          await diagItem
            .waitFor({ state: "visible", timeout: 6000 })
            .then(() => true)
            .catch(() => false)
        ) {
          await actor.clickLocator(diagItem, { hoverPauseMs: 130, afterPauseMs: 280 });
        }
        await actor.pause(1350);

        const agentFixBtn = sandboxCard.locator("button.sb-agent-fix-btn").first();
        if (
          await agentFixBtn
            .waitFor({ state: "visible", timeout: 5000 })
            .then(() => true)
            .catch(() => false)
        ) {
          log("Applying targeted CST repair via Fix with Agent...");
          await actor.clickLocator(agentFixBtn, { hoverPauseMs: 140, afterPauseMs: 360 });
        }
        await sandboxCard
          .locator('[data-testid="verifier-clean-gates"]')
          .first()
          .waitFor({ state: "visible", timeout: 12_000 })
          .catch(() => {});
      }
    }
    await actor.pause(1900);

    // -------------------------------------------------------------------------
    // Scene 3: zonotope-3d-proofs (Formal Zonotope tcpY Envelope -> 3D Path Tubes)
    // -------------------------------------------------------------------------
    const collapseVerifierBtn = sandboxCard.locator('[aria-label="Collapse Verifier drawer"]').first();
    await actor.cutSpan("zonotope-verify-prep", async () => {
      if (await collapseVerifierBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
        await collapseVerifierBtn.click().catch(() => {});
        await actor.pause(180);
      }
      await simulationTab.click().catch(() => {});
      await actor.pause(250);
      const runSimBtn = sandboxCard.getByRole("button", { name: /^Run Simulation$/i }).first();
      if (await runSimBtn.isVisible({ timeout: 1800 }).catch(() => false)) {
        await runSimBtn.click().catch(() => {});
      }
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            const charts = card.querySelectorAll(".recharts-surface, svg.recharts-surface, canvas");
            return Array.from(charts).some((el) => {
              const r = el.getBoundingClientRect();
              return r.width >= 260 && r.height >= 160;
            });
          },
          { timeout: 45_000 },
        )
        .catch(() => {});
      const verifyModeBtn = sandboxCard.locator('button[title="Formal set-based reachability verification"]').first();
      if (
        await verifyModeBtn
          .waitFor({ state: "visible", timeout: 20_000 })
          .then(() => true)
          .catch(() => false)
      ) {
        await verifyModeBtn.click().catch(() => {});
        await actor.pause(220);
      }
      const verifySetBtn = sandboxCard.getByRole("button", { name: /^Verify Set$/i }).first();
      if (
        await verifySetBtn
          .waitFor({ state: "visible", timeout: 8000 })
          .then(() => true)
          .catch(() => false)
      ) {
        await verifySetBtn.click().catch(() => {});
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
      }
      const ensembleControls = sandboxCard.locator('[data-testid="ensemble-toolbar-controls"]').first();
      if (
        await ensembleControls
          .waitFor({ state: "visible", timeout: 12_000 })
          .then(() => true)
          .catch(() => false)
      ) {
        const bandsBtn = ensembleControls.getByRole("button", { name: /^Bands$/i }).first();
        if (await bandsBtn.isVisible().catch(() => false)) {
          await bandsBtn.click().catch(() => {});
        }
      }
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
          }
        }
        const hideBoxes = varTree.locator('input[type="checkbox"][aria-label="Hide variable"]');
        for (let i = 0; i < 6; i++) {
          const countNow = await hideBoxes.count().catch(() => 0);
          let hidOne = false;
          for (let j = 0; j < countNow; j++) {
            const cb = hideBoxes.nth(j);
            const txt = await cb
              .locator("xpath=ancestor::*[@role='treeitem'][1]")
              .textContent()
              .catch(() => "");
            if (txt && txt.trim() !== "tcpY") {
              await cb.click().catch(() => {});
              hidOne = true;
              break;
            }
          }
          if (!hidOne) break;
        }
      }
      await setCursorVisible(page, false);
      await actor.pause(450);
    });

    actor.scene("zonotope-3d-proofs", {
      label: "Zonotope Envelopes & 3D Swept Path Tubes",
    });
    await actor.pause(3100);

    const canvas3d = sandboxCard.locator("canvas:not(.ms-canvas2d-layer)").locator("visible=true").first();
    await actor.cutSpan("3d-tubes-warmup", async () => {
      await threeDTab.click().catch(() => {});
      await waitFor3dCanvas(sandboxCard, canvas3d, 45_000);
      const pathTubesBtn = sandboxCard.getByRole("button", { name: /Path Tubes/i }).first();
      if (
        await pathTubesBtn
          .waitFor({ state: "visible", timeout: 15_000 })
          .then(() => true)
          .catch(() => false)
      ) {
        if ((await pathTubesBtn.getAttribute("aria-pressed")) !== "true") {
          await pathTubesBtn.click().catch(() => {});
        }
      }
      await setCursorVisible(page, true);
      await actor.pause(1500);
    });

    const canvasBox = await canvas3d.boundingBox();
    if (canvasBox) {
      const cx = canvasBox.x + canvasBox.width * 0.52;
      const cy = canvasBox.y + canvasBox.height * 0.52;
      await actor.drag(cx - 115, cy + 12, cx + 135, cy - 30, { durationMs: 1600 });
      await setCursorVisible(page, false);
      await actor.pause(1900);
    } else {
      await actor.pause(3400);
    }

    // -------------------------------------------------------------------------
    // Scene 4: polyglot-nelson-oppen (PSS/E <-> SysML v2 <-> Bound Study Report)
    // -------------------------------------------------------------------------
    await actor.cutSpan("polyglot-psse-prep", async () => {
      await switchSandboxLanguage(page, sandboxCard, actor, "PSCAD", /PSCAD/i);
      const psseTab = sandboxCard.locator(".sb-tab", { hasText: "SyriaGrid400kV.raw" }).first();
      if (await psseTab.isVisible({ timeout: 8000 }).catch(() => false)) {
        await psseTab.click().catch(() => {});
        await actor.pause(350);
      }
      if (await readmeBubbleClose.isVisible().catch(() => false)) {
        await readmeBubbleClose.click().catch(() => {});
      }
      if (await collapseVerifierBtn.isVisible().catch(() => false)) {
        await collapseVerifierBtn.click().catch(() => {});
      }
      if (await simulationTab.isVisible().catch(() => false)) {
        await simulationTab.click().catch(() => {});
      }
      await page
        .waitForFunction(
          () => {
            const card = document.querySelector(".sandbox-card--hero");
            if (!card) return false;
            if ((card.textContent ?? "").includes("Preparing simulation")) return false;
            const charts = card.querySelectorAll(".recharts-surface, svg.recharts-surface, canvas");
            return Array.from(charts).some((el) => {
              const r = el.getBoundingClientRect();
              return r.width >= 260 && r.height >= 160;
            });
          },
          { timeout: 15_000 },
        )
        .catch(() => {});
      await setCursorVisible(page, true);
      await actor.pause(500);
    });

    actor.scene("polyglot-nelson-oppen", {
      label: "Merkle CST + TGG + 22 Nelson-Oppen Oracles",
    });
    await actor.pause(2400);

    const sysmlTab = sandboxCard.locator(".sb-tab", { hasText: "SyriaReconstructionStudy.sysml" }).first();
    const inspectorTab = viewTablist.getByRole("tab", { name: /^Inspector$/i }).first();
    if (await sysmlTab.isVisible({ timeout: 5000 }).catch(() => false)) {
      await actor.clickLocator(sysmlTab, { hoverPauseMs: 110, afterPauseMs: 320 });
      if (await diagramTab.isVisible().catch(() => false)) {
        await actor.clickLocator(diagramTab, { hoverPauseMs: 100, afterPauseMs: 280 });
        await actor.pause(1650);
      }
      if (await inspectorTab.isVisible().catch(() => false)) {
        await actor.clickLocator(inspectorTab, { hoverPauseMs: 100, afterPauseMs: 280 });
        await setCursorVisible(page, false);
        await actor.pause(2100);
      }
    } else {
      await actor.pause(4200);
    }

    // -------------------------------------------------------------------------
    // Scene 5: democratized-flywheel (Open Commons Catalog + Sovereign HPC Sweeps)
    // -------------------------------------------------------------------------
    await actor.cutSpan("commons-prep", async () => {
      await switchSandboxLanguage(page, sandboxCard, actor, "Modelica", /Modelica/i);
      if (await diagramTab.isVisible().catch(() => false)) {
        await diagramTab.click().catch(() => {});
      }
      await setCursorVisible(page, true);
      await actor.pause(450);
    });

    actor.scene("democratized-flywheel", {
      label: "Open Commons & Air-Gapped Sovereign HPC",
    });

    const addCompBtn = sandboxCard.getByRole("button", { name: /Add Component/i }).first();
    if (await addCompBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await actor.clickLocator(addCompBtn, { hoverPauseMs: 110, afterPauseMs: 350 });
      await page
        .evaluate(() => {
          const dlg = document.querySelector('[role="dialog"]');
          if (!dlg) return;
          const scrollers = Array.from(dlg.querySelectorAll("div")).filter(
            (el) => el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 160,
          );
          scrollers[0]?.scrollBy({ top: 340, behavior: "smooth" });
        })
        .catch(() => {});
      await actor.pause(2100);
    } else {
      await actor.pause(2200);
    }

    // Cut seamlessly to /enterprise#showcase for 100k-case Slurm HPC sweeps & Zero-Egress Appliance
    await actor.cutSpan("enterprise-hpc-nav", async () => {
      await page.goto(`${baseUrl}/enterprise.html`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await isolateStageElement(page, "showcase");
      await page
        .evaluate(() => {
          document.documentElement.classList.add("dark");
          const style = document.createElement("style");
          style.textContent = `
            html, body {
              background: #0d1117 !important;
              overflow: hidden !important;
            }
            .VPNav, .VPLocalNav, .VPFooter, #roi {
              display: none !important;
            }
            .VPContent, .VPHome {
              padding: 0 !important;
              margin: 0 !important;
            }
            #showcase, #showcase > section {
              padding-top: 28px !important;
              padding-bottom: 24px !important;
              margin: 0 !important;
            }
          `;
          document.head.appendChild(style);
          window.scrollTo(0, 0);
        })
        .catch(() => {});
      await actor.pause(550);
      await setCursorVisible(page, true);
    });

    const hpcSweepsTab = page.getByRole("tab", { name: /Sharded HPC sweeps/i }).first();
    const zeroEgressTab = page.getByRole("tab", { name: /Zero-egress appliance/i }).first();
    if (await hpcSweepsTab.isVisible({ timeout: 5000 }).catch(() => false)) {
      await actor.clickLocator(hpcSweepsTab, { hoverPauseMs: 120, afterPauseMs: 320 });
      await actor.pause(1850);
    }
    if (await zeroEgressTab.isVisible({ timeout: 3000 }).catch(() => false)) {
      await actor.clickLocator(zeroEgressTab, { hoverPauseMs: 120, afterPauseMs: 320 });
      await setCursorVisible(page, false);
      await actor.pause(1750);
    } else {
      await actor.pause(2000);
    }
  },
};
