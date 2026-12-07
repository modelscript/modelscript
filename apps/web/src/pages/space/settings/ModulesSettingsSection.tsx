// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { Button, Heading, Text } from "@primer/react";
import React from "react";
import { StyledBox } from "../../workspace/styles";
import { FieldDescription, FieldLabel, FormRow } from "./styles";

export interface ModulesSettingsSectionProps {
  canAdmin: boolean;
  saving: boolean;
  enableAi: boolean;
  setEnableAi: (value: boolean) => void;
  enableCanvas: boolean;
  setEnableCanvas: (value: boolean) => void;
  enableCode: boolean;
  setEnableCode: (value: boolean) => void;
  enableIssues: boolean;
  setEnableIssues: (value: boolean) => void;
  enableChanges: boolean;
  setEnableChanges: (value: boolean) => void;
  enableChat: boolean;
  setEnableChat: (value: boolean) => void;
  enableDocs: boolean;
  setEnableDocs: (value: boolean) => void;
  enableRepos: boolean;
  setEnableRepos: (value: boolean) => void;
  landingTab: string;
  setLandingTab: (value: string) => void;
  onSaveModules: () => Promise<void>;
}

const MODULE_ITEMS: Array<{
  key: "ai" | "canvas" | "code" | "issues" | "changes" | "chat" | "docs" | "repos";
  title: string;
  description: string;
}> = [
  {
    key: "ai",
    title: "✨ AI, Datasets & RLVR Verification",
    description: "Compiled training shards, DiskANN memory curation, RLVR evaluation suites, and overlay patches.",
  },
  {
    key: "canvas",
    title: "🧭 Spatial Polyglot Canvas",
    description: "Multiplayer CRDT spatial whiteboard with live 3D CAD viewports, FMI wires, and VR Rotunda.",
  },
  {
    key: "code",
    title: "💻 Code & Git Vault Explorer",
    description: "Browse polyglot models, inspect symbol outlines, and launch the ModelScript Web Workbench.",
  },
  {
    key: "issues",
    title: "🐛 Issues & Problem Reports (ECR)",
    description: "Engineering problem reports, Jira bi-directional sync, and wiki/post escalations.",
  },
  {
    key: "changes",
    title: "🔗 Change Control & Pull Requests (ECO)",
    description: "Formal Engineering Change Orders, 21 CFR Part 11 signatures, BOM redline, and simulation gates.",
  },
  {
    key: "chat",
    title: "💬 Channels & Real-Time Chat",
    description: "Persistent Slack-speed topic channels, bot telemetry feeds, and mathematical entity previews.",
  },
  {
    key: "docs",
    title: "📄 Living Architecture Docs",
    description: "System requirements, architecture specs, and live Modelica/SysML2 code snippets.",
  },
  {
    key: "repos",
    title: "📦 Packages & Multi-Model PDM Registry",
    description: "Backing Git Vault, polyglot package distribution, and FMI 2.0/3.0 FMU simulation binaries.",
  },
];

export const ModulesSettingsSection: React.FC<ModulesSettingsSectionProps> = ({
  canAdmin,
  saving,
  enableAi,
  setEnableAi,
  enableCanvas,
  setEnableCanvas,
  enableCode,
  setEnableCode,
  enableIssues,
  setEnableIssues,
  enableChanges,
  setEnableChanges,
  enableChat,
  setEnableChat,
  enableDocs,
  setEnableDocs,
  enableRepos,
  setEnableRepos,
  landingTab,
  setLandingTab,
  onSaveModules,
}) => {
  const stateMap = {
    ai: [enableAi, setEnableAi] as const,
    canvas: [enableCanvas, setEnableCanvas] as const,
    code: [enableCode, setEnableCode] as const,
    issues: [enableIssues, setEnableIssues] as const,
    changes: [enableChanges, setEnableChanges] as const,
    chat: [enableChat, setEnableChat] as const,
    docs: [enableDocs, setEnableDocs] as const,
    repos: [enableRepos, setEnableRepos] as const,
  };

  return (
    <Box display="flex" flexDirection="column" gap={4}>
      <Box>
        <Heading
          as="h2"
          style={{
            fontSize: "24px",
            borderBottom: "1px solid var(--color-border-default)",
            paddingBottom: "8px",
            marginBottom: "8px",
          }}
        >
          Space Modules & Navigation Tabs
        </Heading>
        <Text color="var(--color-fg-muted)" style={{ fontSize: "13px", display: "block", marginBottom: "20px" }}>
          Enable or disable collaborative cyber-physical engineering modules for this Space.
        </Text>

        <StyledBox p={4} display="flex" flexDirection="column" gap={4}>
          <Box display="flex" flexDirection="column" gap={3}>
            {MODULE_ITEMS.map((item) => {
              const [checked, setChecked] = stateMap[item.key];
              return (
                <Box
                  key={item.key}
                  display="flex"
                  justifyContent="space-between"
                  alignItems="center"
                  p={3}
                  borderRadius={2}
                  style={{
                    border: "1px solid var(--color-border-default)",
                    background: "var(--color-canvas-subtle)",
                  }}
                >
                  <Box>
                    <Text style={{ fontWeight: 700, fontSize: "14px", display: "block" }}>{item.title}</Text>
                    <Text color="var(--color-fg-muted)" style={{ fontSize: "12.5px" }}>
                      {item.description}
                    </Text>
                  </Box>
                  <label style={{ cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => setChecked(e.target.checked)}
                      disabled={!canAdmin}
                      style={{ width: 18, height: 18 }}
                    />
                  </label>
                </Box>
              );
            })}
          </Box>

          <Box style={{ borderTop: "1px solid var(--color-border-default)", paddingTop: "16px" }}>
            <FormRow>
              <FieldLabel>Default Landing Tab</FieldLabel>
              <FieldDescription>The default module displayed when users navigate to this Space.</FieldDescription>
              <select
                value={landingTab}
                onChange={(e) => setLandingTab(e.target.value)}
                disabled={!canAdmin}
                style={{
                  padding: "8px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  background: "var(--color-canvas-default)",
                  color: "var(--color-fg-default)",
                  fontSize: "14px",
                  maxWidth: "280px",
                }}
              >
                <option value="overview">🧭 Overview & Cockpit</option>
                <option value="ai">✨ AI & RLVR</option>
                <option value="canvas">🗺️ Spatial Canvas</option>
                <option value="code">💻 Code & Git Vault</option>
                <option value="issues">🐛 Issues (ECR)</option>
                <option value="changes">⚡ Change Control (ECOs)</option>
                <option value="chat">💬 Channels & Chat</option>
                <option value="docs">📄 Living Architecture Docs</option>
                <option value="repos">📦 Packages & PDM</option>
              </select>
            </FormRow>
          </Box>

          {canAdmin && (
            <Box alignSelf="flex-start" mt={1}>
              <Button variant="primary" disabled={saving} onClick={() => void onSaveModules()}>
                {saving ? "Saving..." : "Save Module Settings"}
              </Button>
            </Box>
          )}
        </StyledBox>
      </Box>
    </Box>
  );
};
