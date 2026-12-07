// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { SpaceDetailResponse, SpaceDomainPreset, SpaceIssueRecord, SpaceRecord } from "../src/api/spaces.js";
import "./test-setup.js";

const { ThemeProvider } = await import("@primer/react");
const { api } = await import("../src/api/client.js");
const { getSpaceChannelMessages, getSpaceIssues, listSpaces, syncSpaceUpstreamRepo } =
  await import("../src/api/spaces.js");
const { GitVaultSettingsSection } = await import("../src/pages/space/settings/GitVaultSettingsSection.js");
const { SpaceIssuesTab } = await import("../src/pages/space/SpaceIssuesTab.js");

function makeSpace(overrides: Partial<SpaceRecord> = {}): SpaceRecord {
  return {
    id: "sp_sync_1",
    slug: "demo",
    name: "Demo Engineering Space",
    tagline: "Modelica & SysML2 multiphysics verification space",
    description: "Demo space for upstream git sync and pagination tests.",
    owner_type: "organization",
    user_id: null,
    organization_id: 1,
    owner_namespace: "modelscript",
    owner_display_name: "ModelScript",
    owner_avatar_url: null,
    domain_preset: "cyber_physical",
    visibility: "public",
    avatar_url: null,
    banner_url: null,
    default_branch: "main",
    git_repo_path: "/var/data/spaces/modelscript/demo.git",
    meta_git_repo_path: "/var/data/spaces/modelscript/demo.space.git",
    enabled_tabs: ["overview", "code", "issues", "changes", "chat", "docs", "repos"],
    settings: {
      docsStorage: "sidecar",
      upstreamUrl: "https://github.com/modelscript/demo.git",
      lastSyncedAt: "2026-12-06T12:00:00Z",
    },
    follower_count: 15,
    member_count: 4,
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-12-06T12:00:00Z",
    ...overrides,
  };
}

function makePreset(): SpaceDomainPreset {
  return {
    id: "cyber_physical",
    name: "Cyber-Physical Systems",
    shortLabel: "CPS & Systems",
    icon: "cpu",
    accentColor: "#3b82f6",
    description: "Cyber-physical systems preset",
    replacesTools: ["GitHub", "Confluence"],
    complianceStandards: ["ISO 26262"],
    languages: ["modelica", "sysml2"],
    enabledTabs: ["overview", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: {
      language: "modelica",
      title: "Sample",
      code: "model Sample end Sample;",
    },
  };
}

function makeIssue(index: number): SpaceIssueRecord {
  return {
    id: `iss_${index}`,
    space_id: "sp_sync_1",
    issue_number: index,
    title: `Engineering Problem #${index}`,
    description: `Observed deviation on test case ${index}`,
    status: "open",
    severity: "standard",
    author_id: 1,
    author_username: "alice",
    impacted_models: ["Demo.Plant"],
    labels: [],
    linked_pr_number: null,
    closed_at: null,
    comments: [],
    created_at: "2026-12-06T10:00:00Z",
    updated_at: "2026-12-06T10:00:00Z",
  };
}

describe("Spaces Pagination, Chat History Cursor & Upstream Sync UI", () => {
  it("renders GitVaultSettingsSection with Living Docs Storage Mode, Import External Git Repository, and Sync Upstream button", () => {
    const space = makeSpace();
    const preset = makePreset();

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <GitVaultSettingsSection
            space={space}
            preset={preset}
            canAdmin={true}
            saving={false}
            defaultBranch="main"
            setDefaultBranch={() => {}}
            docsStorage="sidecar"
            setDocsStorage={() => {}}
            requireEcoSignoff={true}
            setRequireEcoSignoff={() => {}}
            requireSimCheck={true}
            setRequireSimCheck={() => {}}
            requireSignedCommits={true}
            setRequireSignedCommits={() => {}}
            cadDiffing={true}
            setCadDiffing={() => {}}
            daeDiffing={true}
            setDaeDiffing={() => {}}
            autoIndexOnPush={true}
            setAutoIndexOnPush={() => {}}
            allowPublicIssues={false}
            setAllowPublicIssues={() => {}}
            copiedCloneUrl={false}
            gitCloneUrl="https://modelscript.net/git/modelscript/demo.git"
            onCopyCloneUrl={() => {}}
            onSaveSpacePatch={async () => true}
            onSaveGitVault={async () => {}}
            upstreamUrl="https://github.com/modelscript/demo.git"
            lastSyncedAt="2026-12-06T12:00:00Z"
          />
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(html.includes("Living Docs Storage Mode"), "Must render Living Docs Storage Mode heading");
    assert.ok(
      html.includes('value="sidecar" selected=""') || html.includes('value="sidecar"'),
      "Must render sidecar option",
    );
    assert.ok(html.includes("Import External Git Repository"), "Must render Import External Git Repository card");
    assert.ok(html.includes("https://github.com/modelscript/demo.git"), "Must display configured upstreamUrl");
    assert.ok(html.includes("2026-12-06T12:00:00Z"), "Must display lastSyncedAt timestamp");
    assert.ok(html.includes("Sync Upstream"), "Must render Sync Upstream button");
  });

  it("renders Load more issues button in SpaceIssuesTab when a full page of 25 issues is loaded", () => {
    const space = makeSpace();
    const preset = makePreset();
    const detail25: SpaceDetailResponse = {
      space,
      preset,
      channels: [],
      pages: [],
      members: [],
      ecos: [],
      issues: Array.from({ length: 25 }, (_, i) => makeIssue(i + 1)),
      viewerState: { isFollowing: false, role: "owner", canWrite: true, canAdmin: true },
    };

    const html25 = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <SpaceIssuesTab
            detail={detail25}
            viewerState={{ canWrite: true, canAdmin: true, role: "owner" }}
            user={{ id: 1, username: "alice" }}
          />
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(html25.includes("Load more issues"), "Must render Load more issues button when 25 issues are present");

    const detail5: SpaceDetailResponse = {
      ...detail25,
      issues: Array.from({ length: 5 }, (_, i) => makeIssue(i + 1)),
    };

    const html5 = renderToStaticMarkup(
      <MemoryRouter>
        <ThemeProvider>
          <SpaceIssuesTab
            detail={detail5}
            viewerState={{ canWrite: true, canAdmin: true, role: "owner" }}
            user={{ id: 1, username: "alice" }}
          />
        </ThemeProvider>
      </MemoryRouter>,
    );

    assert.ok(
      !html5.includes("Load more issues"),
      "Must hide Load more issues button when fewer than 25 issues are present",
    );
  });

  describe("spaces API pagination, cursor, and upstream sync parameters", () => {
    const originalGet = api.get.bind(api);
    const originalPost = api.post.bind(api);

    afterEach(() => {
      api.get = originalGet;
      api.post = originalPost;
    });

    it("calls POST /spaces/:namespace/:slug/sync-upstream in syncSpaceUpstreamRepo", async () => {
      let calledUrl = "";
      let calledBody: unknown = null;
      api.post = (async (url: string, data?: unknown) => {
        calledUrl = url;
        calledBody = data;
        return {
          data: {
            success: true,
            defaultBranch: "main",
            headCommitSha: "abc12345def",
            upstreamUrl: "https://github.com/modelscript/demo.git",
            lastSyncedAt: "2026-12-06T12:00:00Z",
          },
        };
      }) as typeof api.post;

      const res = await syncSpaceUpstreamRepo("@modelscript", "demo", {
        sourceUrl: "https://github.com/modelscript/demo.git",
        defaultBranch: "main",
      });
      assert.equal(calledUrl, "/spaces/modelscript/demo/sync-upstream");
      assert.deepEqual(calledBody, {
        sourceUrl: "https://github.com/modelscript/demo.git",
        defaultBranch: "main",
      });
      assert.equal(res.success, true);
      assert.equal(res.headCommitSha, "abc12345def");
    });

    it("passes limit and offset in listSpaces", async () => {
      let calledUrl = "";
      let calledConfig: unknown = null;
      api.get = (async (url: string, config?: unknown) => {
        calledUrl = url;
        calledConfig = config;
        return { data: { spaces: [] } };
      }) as typeof api.get;

      await listSpaces({ limit: 24, offset: 48, search: "thermal" });
      assert.equal(calledUrl, "/spaces");
      assert.deepEqual((calledConfig as { params: Record<string, string> }).params, {
        search: "thermal",
        limit: "24",
        offset: "48",
      });
    });

    it("passes status, severity, limit, and offset in getSpaceIssues", async () => {
      let calledUrl = "";
      let calledConfig: unknown = null;
      api.get = (async (url: string, config?: unknown) => {
        calledUrl = url;
        calledConfig = config;
        return { data: { issues: [] } };
      }) as typeof api.get;

      await getSpaceIssues("modelscript", "demo", {
        status: "open",
        severity: "major",
        limit: 25,
        offset: 50,
      });
      assert.equal(calledUrl, "/spaces/modelscript/demo/issues");
      assert.deepEqual((calledConfig as { params: Record<string, string> }).params, {
        status: "open",
        severity: "major",
        limit: "25",
        offset: "50",
      });
    });

    it("passes limit, before, after and legacy parentMessageId in getSpaceChannelMessages", async () => {
      const calls: Array<{ url: string; params: Record<string, string> | undefined }> = [];
      api.get = (async (url: string, config?: { params?: Record<string, string> }) => {
        calls.push({ url, params: config?.params });
        return { data: { channel: {}, messages: [] } };
      }) as typeof api.get;

      await getSpaceChannelMessages("modelscript", "demo", "general", {
        limit: 50,
        before: "2026-12-06T12:00:00Z",
        after: "2026-12-06T11:00:00Z",
      });
      await getSpaceChannelMessages("modelscript", "demo", "general", "msg_parent_1");

      assert.equal(calls[0]?.url, "/spaces/modelscript/demo/channels/general/messages");
      assert.deepEqual(calls[0]?.params, {
        limit: "50",
        before: "2026-12-06T12:00:00Z",
        after: "2026-12-06T11:00:00Z",
      });
      assert.equal(calls[1]?.url, "/spaces/modelscript/demo/channels/general/messages");
      assert.deepEqual(calls[1]?.params, {
        parentMessageId: "msg_parent_1",
      });
    });
  });

  it("verifies pagination and cursor wiring in SpacesExplorePage, SpaceChatPage, SpacePage, and useSpaceSettings", () => {
    const exploreSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/pages/SpacesExplorePage.tsx"),
      "utf-8",
    );
    const chatSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/pages/SpaceChatPage.tsx"), "utf-8");
    const spacePageSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/pages/SpacePage.tsx"), "utf-8");
    const useSpaceSettingsSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/pages/space/settings/useSpaceSettings.ts"),
      "utf-8",
    );

    assert.ok(exploreSrc.includes("SPACES_PAGE_SIZE = 24"), "SpacesExplorePage must use limit = 24");
    assert.ok(
      exploreSrc.includes("Load more") && exploreSrc.includes("hasMore"),
      "SpacesExplorePage must track hasMore and render Load more",
    );
    assert.ok(
      chatSrc.includes("Load older messages") && chatSrc.includes("before: messages[0]?.created_at"),
      "SpaceChatPage must render Load older messages using before: messages[0]?.created_at",
    );
    assert.ok(
      spacePageSrc.includes("Load older messages") && spacePageSrc.includes("before: messages[0]?.created_at"),
      "SpacePage embedded chat must render Load older messages using before: messages[0]?.created_at",
    );
    assert.ok(
      useSpaceSettingsSrc.includes("syncingUpstream") &&
        useSpaceSettingsSrc.includes("upstreamUrl") &&
        useSpaceSettingsSrc.includes("lastSyncedAt") &&
        useSpaceSettingsSrc.includes("handleSyncUpstream") &&
        useSpaceSettingsSrc.includes("syncSpaceUpstreamRepo"),
      "useSpaceSettings must expose syncingUpstream, upstreamUrl, lastSyncedAt, and handleSyncUpstream",
    );
  });
});
