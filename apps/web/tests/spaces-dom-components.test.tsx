// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { SpaceRecord } from "../src/api/spaces.js";
import "./test-setup.js";

const { ThemeProvider } = await import("@primer/react");
const { SpaceCard } = await import("../src/components/spaces/SpaceCard.js");
const { SpaceListItem } = await import("../src/components/spaces/SpaceListItem.js");
const { ToastContext } = await import("../src/components/ToastContext.js");
const { SpaceAiTab } = await import("../src/pages/space/SpaceAiTab.js");

const NOOP_TOAST = {
  toast: () => "",
  show: () => "",
  showToast: () => "",
  success: () => "",
  error: () => "",
  info: () => "",
  warning: () => "",
  dismiss: () => {},
};

function makeSpace(overrides: Partial<SpaceRecord> = {}): SpaceRecord {
  return {
    id: "sp_1",
    slug: "bms-thermal-corpus",
    name: "BMS Thermal Corpus",
    tagline: "Versioned Modelica battery thermal training shards and RLVR checks",
    description: "Full multiphysics battery thermal dataset and verification suite.",
    owner_type: "organization",
    user_id: null,
    organization_id: 1,
    owner_namespace: "modelscript-ai",
    owner_display_name: "ModelScript AI",
    owner_avatar_url: null,
    domain_preset: "ai_dataset",
    visibility: "public",
    avatar_url: null,
    banner_url: null,
    default_branch: "main",
    git_repo_path: null,
    enabled_tabs: ["overview", "ai", "code", "issues", "changes", "docs", "repos"],
    settings: { languages: ["modelica", "modelscript", "sysml2", "parquet"] },
    follower_count: 42,
    member_count: 7,
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-02T00:00:00Z",
    ...overrides,
  };
}

describe("Spaces DOM Component Rendering", () => {
  it("renders SpaceCard with space name, preset badge, namespace link, and slug", () => {
    const aiSpace = makeSpace({
      name: "Multiphysics Pretrain Corpus",
      owner_namespace: "open-sim",
      slug: "multiphysics-corpus",
      domain_preset: "ai_dataset",
    });

    const aiHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <SpaceCard space={aiSpace} />
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(aiHtml.includes("Multiphysics Pretrain Corpus"), "SpaceCard must render space name");
    assert.ok(aiHtml.includes("AI Datasets &amp; Corpus"), "SpaceCard must render AI Dataset preset badge");
    assert.ok(aiHtml.includes('href="/@open-sim"'), "SpaceCard must render namespace link");
    assert.ok(aiHtml.includes("multiphysics-corpus"), "SpaceCard must render space slug");
    assert.ok(aiHtml.includes(".modelica"), "SpaceCard must render language pills");
    assert.ok(aiHtml.includes("42"), "SpaceCard must render follower count");

    const rlvrSpace = makeSpace({
      id: "sp_2",
      name: "Power Electronics RLVR Arena",
      owner_namespace: "grid-lab",
      slug: "power-rlvr",
      domain_preset: "rlvr_benchmark",
      owner_type: "user",
    });

    const rlvrHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <SpaceCard space={rlvrSpace} />
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(rlvrHtml.includes("Power Electronics RLVR Arena"), "SpaceCard must render RLVR space name");
    assert.ok(rlvrHtml.includes("RLVR &amp; Benchmarks"), "SpaceCard must render RLVR Benchmark preset badge");
    assert.ok(rlvrHtml.includes('href="/@grid-lab"'), "SpaceCard must render user namespace link");
    assert.ok(rlvrHtml.includes("power-rlvr"), "SpaceCard must render RLVR space slug");
  });

  it("renders SpaceListItem with space name, preset badge, namespace link, and tagline", () => {
    const space = makeSpace({
      name: "Aerospace Verification Bench",
      owner_namespace: "aero-org",
      slug: "flight-rlvr-bench",
      domain_preset: "rlvr_benchmark",
      tagline: "DO-178C and Modelica flight-dynamics RLVR tasks",
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <SpaceListItem space={space} />
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(html.includes("Aerospace Verification Bench"), "SpaceListItem must render space name");
    assert.ok(html.includes("RLVR &amp; Benchmarks"), "SpaceListItem must render RLVR Benchmark preset badge");
    assert.ok(html.includes('href="/@aero-org"'), "SpaceListItem must render namespace link");
    assert.ok(html.includes("/flight-rlvr-bench"), "SpaceListItem must render slug");
    assert.ok(html.includes("DO-178C and Modelica flight-dynamics RLVR tasks"), "SpaceListItem must render tagline");
  });

  it("renders SpaceAiTab with Datasets, RLVR, and Feedback Triage sections and respects write permissions", () => {
    const space = makeSpace({
      name: "Drivetrain Control Dataset",
      owner_namespace: "ev-team",
      slug: "drivetrain-ai",
      domain_preset: "ai_dataset",
    });

    const writerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <ToastContext.Provider value={NOOP_TOAST}>
            <SpaceAiTab
              space={space}
              viewerState={{ canWrite: true, canAdmin: false, role: "contributor" }}
              onOpenIssuesTab={() => {}}
            />
          </ToastContext.Provider>
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(writerHtml.includes('data-testid="space-ai-tab"'), "SpaceAiTab must render root testid");
    assert.ok(
      writerHtml.includes("AI Corpus, RLVR Sandbox &amp; Feedback Triage"),
      "SpaceAiTab must render main heading",
    );
    assert.ok(
      writerHtml.includes("Pre-Training &amp; SFT Datasets"),
      "SpaceAiTab must render Pre-Training & SFT Datasets section heading",
    );
    assert.ok(
      writerHtml.includes("RLVR Tasks &amp; Sandbox Rollouts"),
      "SpaceAiTab must render RLVR Tasks & Sandbox Rollouts section heading",
    );
    assert.ok(
      writerHtml.includes("Feedback Triage Summary"),
      "SpaceAiTab must render Feedback Triage Summary section heading",
    );
    assert.ok(writerHtml.includes("@ev-team/drivetrain-ai"), "SpaceAiTab must render @namespace/slug");
    assert.ok(writerHtml.includes("Compile Space Dataset"), "SpaceAiTab must show Compile action for writers");
    assert.ok(writerHtml.includes("Trigger Rollout Job"), "SpaceAiTab must show Rollout action for writers");
    assert.ok(writerHtml.includes("Open Issues &amp; Triage"), "SpaceAiTab must render triage button");

    const viewerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <ToastContext.Provider value={NOOP_TOAST}>
            <SpaceAiTab
              space={space}
              viewerState={{ canWrite: false, canAdmin: false, role: "viewer" }}
              onOpenIssuesTab={() => {}}
            />
          </ToastContext.Provider>
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(
      !viewerHtml.includes("Compile Space Dataset"),
      "SpaceAiTab must hide Compile action for read-only viewers",
    );
    assert.ok(!viewerHtml.includes("Trigger Rollout Job"), "SpaceAiTab must hide Rollout action for read-only viewers");
  });
});
