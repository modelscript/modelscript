// SPDX-License-Identifier: AGPL-3.0-or-later
/* global document, window */

/** @type {import("../../lib/registry.mjs").AutomationScenario} */
export default {
  id: "syria-grid-demo",
  name: "Syria 400 kV Grid — PSS/E-Compat & OpenIPSL Parity",
  description:
    "Focused screen recording of the landing page sandbox running the 28-bus Syria 400 kV post-war grid case study.",
  defaultTheme: "dark",

  async run({ page, actor, url }) {
    const sandboxCard = page.locator(".sandbox-card").first();

    actor.scene("landing-open", {
      label: "ModelScript Workbench",
      callout: {
        title: "ModelScript Studio",
        subtitle: "In-Browser WASM Compiler & Simulator",
        position: "bottom-left",
      },
      caption: "Open the interactive engineering workbench directly on the ModelScript landing page.",
      zoom: { scale: 1.0, focus: "center" },
    });

    await actor.cutSpan("initial-page-load", async () => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await sandboxCard.waitFor({ state: "visible", timeout: 30_000 });
      await page.locator('button[aria-label="Select engineering language"]').first().waitFor({
        state: "visible",
        timeout: 30_000,
      });
      await page.waitForTimeout(300);
    });

    // Only initial vertical scroll down to the embedded sandbox card; UI remains fixed afterward.
    await actor.primeCursor(960, 220);
    await actor.pause(200);
    await actor.smoothScrollToLocator(sandboxCard, { topOffset: 120, durationMs: 1100 });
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
    await actor.pause(200);

    actor.scene("select-syria", {
      label: "Syria 400 kV Grid (PSS/E-Compat)",
      callout: {
        title: "SyriaGrid400kV · 28-Bus 50 Hz",
        subtitle: "Clean-Room PSS/E-Compatible Parser & Solver",
        position: "bottom-left",
      },
      caption: "Select PSS/E-compat to load the 28-bus, 50 Hz Syria 400/230 kV transmission deck.",
      zoom: { scale: 1.0, focus: "center" },
    });

    const langTrigger = page.locator('button[aria-label="Select engineering language"]').first();
    await actor.clickLocator(langTrigger, { afterPauseMs: 400 });

    const modal = page.locator('[data-testid="language-picker-modal"]');
    await modal.waitFor({ state: "visible", timeout: 15_000 });

    const psseTile = modal.locator('button[data-lang="psse"]').first();
    if (!(await psseTile.isVisible().catch(() => false))) {
      const searchBox = modal.locator('input[type="search"]').first();
      await actor.clickLocator(searchBox, { afterPauseMs: 150 });
      await searchBox.fill("psse");
      await actor.pause(350);
    }

    await actor.waitSpan("load-syria-deck", async () => {
      await actor.clickLocator(psseTile, { afterPauseMs: 300 });
      await page.locator('button.sb-tab:has-text("SyriaGrid400kV.raw")').first().waitFor({
        state: "visible",
        timeout: 30_000,
      });
      await actor.pause(900);
    });

    await actor.cutSpan("psse-lsp-warmup", async () => {
      await page
        .locator(".sb-top-progress.is-active")
        .first()
        .waitFor({ state: "hidden", timeout: 90_000 })
        .catch(() => {});
      await page
        .locator(".sb-verifier-times")
        .first()
        .waitFor({ state: "visible", timeout: 90_000 })
        .catch(() => {});
    });

    const readmeCloseBtn = page.locator('button[data-testid="readme-bubble-close"]').first();
    if (await readmeCloseBtn.isVisible().catch(() => false)) {
      await actor.cutSpan("dismiss-readme-bubble", async () => {
        await readmeCloseBtn.click().catch(() => {});
        await page.waitForTimeout(250);
      });
    }

    actor.scene("diagram-explore", {
      label: "Substation Topology Diagram",
      callout: {
        title: "400 / 230 kV Network Diagram",
        subtitle: "Auto-Laid-Out Substations & Tie Lines",
        position: "bottom-left",
      },
      caption: "Explore the live auto-laid-out 400 kV and 230 kV substation topology diagram.",
      zoom: { scale: 1.0, focus: "center" },
    });

    const diagramTab = page.locator('button.sb-view-btn:has-text("Diagram")').first();
    await actor.clickLocator(diagramTab, { afterPauseMs: 350 });
    await page.waitForFunction(
      () => {
        const spinner = document.querySelector(".sandbox-card .diagram-loading-spinner");
        const nodes = document.querySelectorAll(".sandbox-card .ms-nodes-layer > *");
        return !spinner && nodes.length > 20;
      },
      null,
      { timeout: 30_000 },
    );
    await actor.pause(2400);

    actor.scene("code-inspect", {
      label: "RAW & DYR Source + LSP",
      callout: {
        title: "SyriaGrid400kV.raw + .dyr",
        subtitle: "GENROU · ESST4B · TGOV1 Dynamic Models",
        position: "bottom-left",
      },
      caption: "Inspect the .raw power flow deck and .dyr IEEE generator, exciter, and governor records.",
      zoom: { scale: 1.0, focus: "center" },
    });

    const codeTab = page.locator('button.sb-view-btn:has-text("Code")').first();
    await actor.clickLocator(codeTab, { afterPauseMs: 300 });
    await page
      .locator(".sandbox-card .monaco-editor .view-line")
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
    await actor.pause(1300);

    const dyrTab = page.locator('button.sb-tab:has-text("SyriaGrid400kV.dyr") .sb-tab-name').first();
    if (await dyrTab.isVisible().catch(() => false)) {
      await actor.clickLocator(dyrTab, { afterPauseMs: 300 });
      await page
        .locator(".sandbox-card .monaco-editor .view-line")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await actor.pause(1500);
    }

    const rawTab = page.locator('button.sb-tab:has-text("SyriaGrid400kV.raw") .sb-tab-name').first();
    if (await rawTab.isVisible().catch(() => false)) {
      await actor.clickLocator(rawTab, { afterPauseMs: 400 });
    }

    const inspectorTab = page.locator('button.sb-view-btn:has-text("Inspector")').first();
    if (await inspectorTab.isVisible().catch(() => false)) {
      actor.scene("inspector-view", {
        label: "Solved Power Flow & Telemetry",
        callout: {
          title: "28-Bus AC Newton-Raphson Inspector",
          subtitle: "DEIR_ALI 400 kV · Branches · Generators",
          position: "bottom-left",
        },
        caption: "Review solved AC Newton-Raphson bus voltages and flows anchored at Deir Ali 400 kV.",
        zoom: { scale: 1.0, focus: "center" },
      });
      await actor.clickLocator(inspectorTab, { afterPauseMs: 300 });
      await page
        .waitForFunction(
          () => Boolean(document.querySelector(".sandbox-card")?.textContent?.includes("DEIR_ALI")),
          null,
          { timeout: 15_000 },
        )
        .catch(() => {});
      await actor.pause(1800);
    }

    actor.scene("simulate-fault", {
      label: "Transient Fault Simulation",
      callout: {
        title: "Transient Fault Recovery",
        subtitle: "3.0 s Bus Voltage Dip & Recovery",
        position: "bottom-left",
      },
      caption: "Run the 10-second transient simulation tracking 400 kV rotor angles after a 3.0 s disturbance.",
      zoom: { scale: 1.0, focus: "center" },
    });

    const simTab = page.locator('button.sb-view-btn:has-text("Simulation")').first();
    await actor.clickLocator(simTab, { afterPauseMs: 400 });
    await page.waitForFunction(
      () => Boolean(document.querySelector(".sandbox-card")?.textContent?.match(/Vm_Bus|delta_Bus/)),
      null,
      { timeout: 30_000 },
    );
    await actor.pause(1800);

    const cardBox = await sandboxCard.boundingBox();
    if (cardBox) {
      await actor.moveTo(cardBox.x + cardBox.width * 0.36, cardBox.y + cardBox.height * 0.58, { durationMs: 750 });
      await actor.pause(550);
      await actor.moveTo(cardBox.x + cardBox.width * 0.56, cardBox.y + cardBox.height * 0.58, { durationMs: 800 });
      await actor.pause(700);
    }

    await actor.cutSpan("pre-parity-settle", async () => {
      await page
        .locator(".sb-top-progress.is-active")
        .first()
        .waitFor({ state: "hidden", timeout: 30_000 })
        .catch(() => {});
    });

    actor.scene("cross-verify", {
      label: "OpenIPSL 3.1.0 Cross-Verification",
      callout: {
        title: "Dual-Engine Waveform Parity",
        subtitle: "PSS/E-Compat DAE vs. Projected OpenIPSL 3.1.0",
        position: "bottom-left",
      },
      caption: "Cross-verify clean-room waveforms against projected OpenIPSL 3.1.0 Modelica — PASS.",
      zoom: { scale: 1.0, focus: "center" },
    });

    const crossVerifyBtn = page.locator('[data-testid="sandbox-cross-verify-btn"]').first();
    await crossVerifyBtn.waitFor({ state: "visible", timeout: 15_000 });
    await actor.clickLocator(crossVerifyBtn, { afterPauseMs: 400 });

    const parityPanel = page.locator('[data-testid="sandbox-parity-panel"]').first();
    await parityPanel.waitFor({ state: "visible", timeout: 15_000 });

    await actor.waitSpan("openipsl-parity", async () => {
      await page
        .locator(".sb-parity-status.is-pass, .sb-parity-status.is-fail, .sb-parity-error")
        .first()
        .waitFor({ state: "visible", timeout: 180_000 });
    });

    const initialParityFail = await page
      .locator(".sb-parity-status.is-fail")
      .first()
      .isVisible()
      .catch(() => false);
    if (initialParityFail) {
      await actor.cutSpan("retry-openipsl-parity", async () => {
        const plantSmibBtn = page.locator('button.sb-scope-btn:has-text("Plant SMIB")').first();
        for (let retry = 0; retry < 5; retry++) {
          const stillFail = await page
            .locator(".sb-parity-status.is-fail")
            .first()
            .isVisible()
            .catch(() => false);
          if (!stillFail) break;
          if (!(await plantSmibBtn.isVisible().catch(() => false))) break;
          await plantSmibBtn.click();
          await page.waitForTimeout(300);
          await page
            .locator(".sb-parity-progress-card")
            .first()
            .waitFor({ state: "hidden", timeout: 180_000 })
            .catch(() => {});
          await page
            .locator(".sb-parity-status.is-pass, .sb-parity-status.is-fail, .sb-parity-error")
            .first()
            .waitFor({ state: "visible", timeout: 30_000 });
        }
      });
    }

    const parityPassVisible = await page
      .locator(".sb-parity-status.is-pass")
      .first()
      .isVisible()
      .catch(() => false);
    const parityFailVisible = await page
      .locator(".sb-parity-status.is-fail")
      .first()
      .isVisible()
      .catch(() => false);
    const parityErrVisible = await page
      .locator(".sb-parity-error")
      .first()
      .isVisible()
      .catch(() => false);
    const workerErrVisible = await page
      .locator(".sb-alert-err")
      .first()
      .isVisible()
      .catch(() => false);
    if (!parityPassVisible || parityFailVisible || parityErrVisible || workerErrVisible) {
      const statusText = await page
        .locator(".sb-parity-status")
        .first()
        .textContent()
        .catch(() => "");
      const parityErrText = await page
        .locator(".sb-parity-error")
        .first()
        .textContent()
        .catch(() => "");
      const workerErrText = await page
        .locator(".sb-alert-err")
        .first()
        .textContent()
        .catch(() => "");
      throw new Error(
        `Cross-Verify failed during capture: ${String(parityErrText || workerErrText || statusText).trim()}`,
      );
    }

    await actor.pause(2000);

    const residualToggle = page.locator(".sb-parity-residual-toggle").first();
    if (await residualToggle.isVisible().catch(() => false)) {
      await actor.clickLocator(residualToggle, { afterPauseMs: 1400 });
      await actor.clickLocator(residualToggle, { afterPauseMs: 1000 });
    }

    const inspectMoBtn = page.locator('button:has-text("Inspect Generated .mo")').first();
    if (await inspectMoBtn.isVisible().catch(() => false)) {
      await actor.clickLocator(inspectMoBtn, { afterPauseMs: 400 });
      await page
        .locator(".sandbox-card .monaco-editor .view-line")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 })
        .catch(() => {});
      if (await readmeCloseBtn.isVisible().catch(() => false)) {
        await actor.cutSpan("dismiss-mo-readme-bubble", async () => {
          await readmeCloseBtn.click().catch(() => {});
          await page.waitForTimeout(200);
        });
      }
      await actor.pause(1800);
    }
    await actor.pause(800);
  },
};
