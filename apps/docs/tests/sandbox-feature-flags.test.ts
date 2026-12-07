// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const THEME_DIR = path.resolve(__dirname, "../docs/.vitepress/theme");
const FEATURE_FLAGS_PATH = path.join(THEME_DIR, "data/feature-flags.ts");
const SANDBOX_VUE_PATH = path.join(THEME_DIR, "components/HomePolyglotSandbox.vue");
const VITEPRESS_CONFIG_PATH = path.resolve(__dirname, "../docs/.vitepress/config.ts");
const DOCS_EDITOR_MOUNT_PATH = path.join(THEME_DIR, "util/docs-editor-mount.tsx");

const SANDBOX_ENV_KEYS = [
  "FEATURE_FLAG_SANDBOX_RLVR_SLM",
  "VITE_FEATURE_FLAG_SANDBOX_RLVR_SLM",
  "FEATURE_FLAG_SANDBOX_AGENT_CHAT",
  "VITE_FEATURE_FLAG_SANDBOX_AGENT_CHAT",
  "FEATURE_FLAG_SANDBOX_AGENT_JSON",
  "VITE_FEATURE_FLAG_SANDBOX_AGENT_JSON",
  "FEATURE_FLAG_SANDBOX_AI",
  "VITE_FEATURE_FLAG_SANDBOX_AI",
  "FEATURE_FLAG_HPC_MODE",
  "VITE_FEATURE_FLAG_HPC_MODE",
  "FEATURE_FLAG_ENTERPRISE",
  "VITE_FEATURE_FLAG_ENTERPRISE",
];

async function importFlagsFresh(envOverrides: Record<string, string | undefined>) {
  const saved: Record<string, string | undefined> = {};
  for (const key of SANDBOX_ENV_KEYS) {
    saved[key] = process.env[key];
    Reflect.deleteProperty(process.env, key);
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  try {
    const cacheBust = `${Date.now()}-${Math.random()}`;
    return await import(`${FEATURE_FLAGS_PATH}?t=${cacheBust}`);
  } finally {
    for (const key of SANDBOX_ENV_KEYS) {
      if (saved[key] === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

describe("HomePolyglotSandbox flagship feature flags", () => {
  it("defaults RLVR/SLM, Agent Chat, and Agent JSON flags to false when unset", async () => {
    const flags = await importFlagsFresh({});
    assert.strictEqual(flags.isSandboxRlvrSlmEnabled, false);
    assert.strictEqual(flags.isSandboxAgentChatEnabled, false);
    assert.strictEqual(flags.isSandboxAgentJsonEnabled, false);
  });

  it("enables individual flags and supports FEATURE_FLAG_SANDBOX_AI umbrella flag", async () => {
    const rlvrOnly = await importFlagsFresh({ FEATURE_FLAG_SANDBOX_RLVR_SLM: "true" });
    assert.strictEqual(rlvrOnly.isSandboxRlvrSlmEnabled, true);
    assert.strictEqual(rlvrOnly.isSandboxAgentChatEnabled, false);
    assert.strictEqual(rlvrOnly.isSandboxAgentJsonEnabled, false);

    const chatOnly = await importFlagsFresh({ FEATURE_FLAG_SANDBOX_AGENT_CHAT: "true" });
    assert.strictEqual(chatOnly.isSandboxRlvrSlmEnabled, false);
    assert.strictEqual(chatOnly.isSandboxAgentChatEnabled, true);
    assert.strictEqual(chatOnly.isSandboxAgentJsonEnabled, false);

    const jsonOnly = await importFlagsFresh({ FEATURE_FLAG_SANDBOX_AGENT_JSON: "true" });
    assert.strictEqual(jsonOnly.isSandboxRlvrSlmEnabled, false);
    assert.strictEqual(jsonOnly.isSandboxAgentChatEnabled, false);
    assert.strictEqual(jsonOnly.isSandboxAgentJsonEnabled, true);

    const allEnabled = await importFlagsFresh({ FEATURE_FLAG_SANDBOX_AI: "true" });
    assert.strictEqual(allEnabled.isSandboxRlvrSlmEnabled, true);
    assert.strictEqual(allEnabled.isSandboxAgentChatEnabled, true);
    assert.strictEqual(allEnabled.isSandboxAgentJsonEnabled, true);
  });

  it("defines build-time Vite flags in config.ts and gates all three features in HomePolyglotSandbox.vue", () => {
    const configSrc = fs.readFileSync(VITEPRESS_CONFIG_PATH, "utf8");
    assert.match(configSrc, /__FEATURE_FLAG_SANDBOX_RLVR_SLM__/);
    assert.match(configSrc, /__FEATURE_FLAG_SANDBOX_AGENT_CHAT__/);
    assert.match(configSrc, /__FEATURE_FLAG_SANDBOX_AGENT_JSON__/);

    const sandboxSrc = fs.readFileSync(SANDBOX_VUE_PATH, "utf8");
    assert.match(sandboxSrc, /v-if="isSandboxRlvrSlmEnabled"\s+class="sb-ai-switch"/);
    assert.match(sandboxSrc, /v-if="isSandboxAgentChatEnabled"[\s\S]*?data-testid="sandbox-agent-chat-toggle"/);
    assert.match(sandboxSrc, /v-if="isSandboxAgentJsonEnabled \|\| isSandboxAgentChatEnabled"/);
    assert.match(sandboxSrc, /v-if="isSandboxAgentJsonEnabled"[\s\S]*?data-testid="verifier-tab-agent"/);
    assert.match(sandboxSrc, /v-if="isSandboxAgentChatEnabled"[\s\S]*?data-testid="verifier-tab-chat"/);
    assert.match(sandboxSrc, /v-if="isSandboxAgentChatEnabled && verifierTab === 'chat'"/);
    assert.match(sandboxSrc, /v-else-if="isSandboxAgentJsonEnabled && verifierTab === 'agent'"/);
  });

  it("defaults isHpcModeEnabled to false, enables via FEATURE_FLAG_HPC_MODE or VITE_FEATURE_FLAG_HPC_MODE, and wires config.ts and docs-editor-mount.tsx", async () => {
    const defaultFlags = await importFlagsFresh({});
    assert.strictEqual(defaultFlags.isHpcModeEnabled, false);

    const hpcEnabled = await importFlagsFresh({ FEATURE_FLAG_HPC_MODE: "true" });
    assert.strictEqual(hpcEnabled.isHpcModeEnabled, true);

    const viteHpcEnabled = await importFlagsFresh({ VITE_FEATURE_FLAG_HPC_MODE: "true" });
    assert.strictEqual(viteHpcEnabled.isHpcModeEnabled, true);

    const configSrc = fs.readFileSync(VITEPRESS_CONFIG_PATH, "utf8");
    assert.match(configSrc, /__FEATURE_FLAG_HPC_MODE__/);

    const mountSrc = fs.readFileSync(DOCS_EDITOR_MOUNT_PATH, "utf8");
    assert.match(mountSrc, /hpcModeEnabled=\{isHpcModeEnabled\}/);
  });

  it("hides the /enterprise page behind FEATURE_FLAG_ENTERPRISE / VITE_FEATURE_FLAG_ENTERPRISE by default", async () => {
    const defaultFlags = await importFlagsFresh({});
    assert.strictEqual(defaultFlags.isEnterpriseEnabled, false);

    const enabledViaFlag = await importFlagsFresh({ FEATURE_FLAG_ENTERPRISE: "true" });
    assert.strictEqual(enabledViaFlag.isEnterpriseEnabled, true);

    const enabledViaViteFlag = await importFlagsFresh({ VITE_FEATURE_FLAG_ENTERPRISE: "1" });
    assert.strictEqual(enabledViaViteFlag.isEnterpriseEnabled, true);

    const configSrc = fs.readFileSync(VITEPRESS_CONFIG_PATH, "utf8");
    assert.match(configSrc, /__FEATURE_FLAG_ENTERPRISE__/);
    assert.match(configSrc, /\.\.\.\(isEnterpriseEnabled \? \[\] : \["enterprise\.md"\]\)/);

    const themeIndexSrc = fs.readFileSync(path.join(THEME_DIR, "index.ts"), "utf8");
    assert.match(themeIndexSrc, /if \(__FEATURE_FLAG_ENTERPRISE__\)/);

    for (const comp of [
      "PlatformMegaMenu.vue",
      "HomeEnterpriseTeaser.vue",
      "HomePhysicalAi.vue",
      "BlogIndex.vue",
      "PostFooter.vue",
    ]) {
      const compSrc = fs.readFileSync(path.join(THEME_DIR, "components", comp), "utf8");
      assert.match(compSrc, /isEnterpriseEnabled/, `${comp} should gate /enterprise links with isEnterpriseEnabled`);
    }
  });
});
