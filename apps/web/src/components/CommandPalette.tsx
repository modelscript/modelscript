// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  dispatchEditorToolbarAction,
  getActiveToolbarContext,
  getEditorLanguageUi,
  resolveLanguageToolbarButtons,
} from "@modelscript/editor";
import { resolveToolbarIcon } from "@modelscript/editor/workbench/panels/LanguageToolbarButtons";
import {
  BellIcon,
  BookIcon,
  BookmarkIcon,
  CodeIcon,
  CommentDiscussionIcon,
  CpuIcon,
  GearIcon,
  GlobeIcon,
  HomeIcon,
  MoonIcon,
  PackageIcon,
  PaintbrushIcon,
  PersonAddIcon,
  PersonIcon,
  PlayIcon,
  PlusCircleIcon,
  RepoIcon,
  SearchIcon,
  ShieldLockIcon,
  SignInIcon,
  SignOutIcon,
  SunIcon,
  ZapIcon,
} from "@primer/octicons-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import styled from "styled-components";
import { useAuth } from "../AuthContext";
import { useFeatureFlag } from "../FeatureFlagContext";
import { useInstanceBranding } from "../InstanceBrandingContext";
import { getSearchCompletions } from "../api";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useTheme } from "../theme";
import { EditorIcon } from "./icons";

interface CommandItem {
  id: string;
  category: "Navigation" | "Actions" | "Encyclopedia" | "Q&A" | "Users" | "Packages" | "Repositories";
  title: string;
  subtitle?: string | undefined;
  icon: React.ReactNode;
  action: () => void;
}

const Overlay = styled.div`
  position: fixed;
  inset: 0;
  background: var(--color-overlay-backdrop, rgba(0, 0, 0, 0.65));
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  z-index: 9999;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 15vh;
  animation: fadeIn 0.15s ease-out;

  @keyframes fadeIn {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
`;

const PaletteCard = styled.div`
  width: 100%;
  max-width: 620px;
  background: var(--surface-overlay);
  backdrop-filter: blur(16px);
  border: 1px solid var(--color-border-glass);
  border-radius: 16px;
  box-shadow: var(--ms-shadow-pop);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: slideDown 0.15s ease-out;

  @keyframes slideDown {
    from {
      transform: translateY(-12px) scale(0.98);
    }
    to {
      transform: translateY(0) scale(1);
    }
  }
`;

const InputHeader = styled.div`
  display: flex;
  align-items: center;
  padding: 14px 16px;
  gap: 12px;
  border-bottom: 1px solid var(--color-border);

  input {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    font-size: 16px;
    color: var(--color-text-primary);
    font-family: inherit;

    &::placeholder {
      color: var(--color-text-muted);
    }
  }

  kbd {
    background: var(--ms-surface-hover);
    border: 1px solid var(--color-border);
    border-radius: 4px;
    padding: 2px 6px;
    font-size: 11px;
    color: var(--color-text-muted);
    font-family: var(--font-mono, monospace);
  }
`;

const ResultsList = styled.div`
  max-height: 380px;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
`;

const CategoryHeader = styled.div`
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--color-text-muted);
  padding: 8px 12px 4px 12px;
`;

const ResultItem = styled.div<{ $active: boolean }>`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-radius: 8px;
  cursor: pointer;
  background: ${(props) => (props.$active ? "var(--surface-selected, rgba(139, 92, 246, 0.15))" : "transparent")};
  color: ${(props) => (props.$active ? "var(--color-text-heading)" : "var(--color-text-primary)")};
  transition: all 0.1s ease;

  &:hover {
    background: var(--surface-selected, rgba(139, 92, 246, 0.15));
    color: var(--color-text-heading);
  }

  .left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;

    .icon {
      display: flex;
      align-items: center;
      justify-content: center;
      color: ${(props) => (props.$active ? "var(--color-accent-cyan)" : "var(--color-text-muted)")};
    }

    .info {
      display: flex;
      flex-direction: column;
      overflow: hidden;

      .title {
        font-size: 14px;
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .subtitle {
        font-size: 12px;
        color: var(--color-text-muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    }
  }

  .enter-hint {
    font-size: 11px;
    color: var(--color-text-muted);
    display: ${(props) => (props.$active ? "flex" : "none")};
    align-items: center;
    gap: 4px;
  }
`;

const Footer = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  border-top: 1px solid var(--color-border);
  background: var(--color-canvas-subtle);
  font-size: 12px;
  color: var(--color-text-muted);

  .keys {
    display: flex;
    align-items: center;
    gap: 12px;

    span {
      display: inline-flex;
      align-items: center;
      gap: 4px;

      kbd {
        background: var(--ms-surface-hover);
        border: 1px solid var(--color-border);
        border-radius: 4px;
        padding: 1px 5px;
        font-size: 10px;
        font-family: var(--font-mono, monospace);
      }
    }
  }
`;

interface UserCompletion {
  username: string;
  display_name?: string | undefined;
}

interface PackageCompletion {
  name: string;
  description?: string | undefined;
  latestVersion?: string | undefined;
}

interface RepoCompletion {
  id?: string | undefined;
  project?: string | undefined;
  name?: string | undefined;
  provider: string;
  namespace: string;
}

interface WikiArticleCompletion {
  slug: string;
  title: string;
  domain: string;
  tier: string;
}

interface QaThreadCompletion {
  id: string;
  title: string;
  domain: string;
  status: string;
  upvotes: number;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenCompose?: ((detail?: unknown) => void) | undefined;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ isOpen, onClose, onOpenCompose }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const { isAdmin, user, logout } = useAuth();
  const { theme, toggleTheme, isOverridden, clearThemeOverride } = useTheme();
  const branding = useInstanceBranding();
  const brandName =
    !branding.instanceName || branding.instanceName === "ModelScript" || branding.instanceName === "ModelScript Network"
      ? "ModelScript Network"
      : branding.instanceName;
  const hasIde = useFeatureFlag("heavy_vscode_ide");
  const hasCae = useFeatureFlag("cae_cloud_solver");
  const hasRepos = useFeatureFlag("git_repositories");
  const hasReferences = useFeatureFlag("references");
  const hasSocial = useFeatureFlag("community_social");
  const hasExplore = useFeatureFlag("explore_page");
  const hasEncyclopedia = useFeatureFlag("encyclopedia");
  const hasQa = useFeatureFlag("qa_portal");
  const hasEditor = useFeatureFlag("modelscript_editor");
  const hasPackages = useFeatureFlag("package_browser");
  const hasSignup = useFeatureFlag("user_signup");
  const [query, setQuery] = useState("");
  const [completions, setCompletions] = useState<{
    users: UserCompletion[];
    packages: PackageCompletion[];
    repositories: RepoCompletion[];
    wikiArticles: WikiArticleCompletion[];
    qaThreads: QaThreadCompletion[];
  }>({ users: [], packages: [], repositories: [], wikiArticles: [], qaThreads: [] });
  const [activeIndex, setActiveIndex] = useState(0);
  const cardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsListRef = useRef<HTMLDivElement>(null);

  useFocusTrap(cardRef, isOpen, { onEscape: onClose, initialFocusRef: inputRef });

  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [isOpen]);

  // Fetch completions when query changes
  useEffect(() => {
    if (!query.trim()) {
      setCompletions({ users: [], packages: [], repositories: [], wikiArticles: [], qaThreads: [] });
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const data = await getSearchCompletions(query, 6);
        const res = data as unknown as {
          users?: UserCompletion[] | undefined;
          packages?: PackageCompletion[] | undefined;
          repositories?: RepoCompletion[] | undefined;
          wikiArticles?: WikiArticleCompletion[] | undefined;
          qaThreads?: QaThreadCompletion[] | undefined;
        };
        setCompletions({
          users: hasSocial ? res.users || [] : [],
          packages: hasPackages ? res.packages || [] : [],
          repositories: hasRepos ? res.repositories || [] : [],
          wikiArticles: hasEncyclopedia ? res.wikiArticles || [] : [],
          qaThreads: hasQa ? res.qaThreads || [] : [],
        });
        setActiveIndex(0);
      } catch {
        // Fallback silently on network errors
      }
    }, 150);

    return () => clearTimeout(timer);
  }, [query, hasRepos, hasSocial, hasPackages, hasEncyclopedia, hasQa]);

  // Build items list
  const allItems: CommandItem[] = useMemo(() => {
    const defaultNavItems: CommandItem[] = [
      ...(user && hasSocial
        ? [
            {
              id: "nav-home",
              category: "Navigation" as const,
              title: "Home Timeline",
              subtitle: "View latest activity and models",
              icon: <HomeIcon size={16} />,
              action: () => {
                navigate("/home");
                onClose();
              },
            },
            {
              id: "nav-notifications",
              category: "Navigation" as const,
              title: "Notifications",
              subtitle: "Mentions, replies, and simulation alerts",
              icon: <BellIcon size={16} />,
              action: () => {
                navigate("/notifications");
                onClose();
              },
            },
            {
              id: "nav-bookmarks",
              category: "Navigation" as const,
              title: "Bookmarks",
              subtitle: "Saved models and engineering posts",
              icon: <BookmarkIcon size={16} />,
              action: () => {
                navigate("/bookmarks");
                onClose();
              },
            },
          ]
        : []),
      ...(hasExplore
        ? [
            {
              id: "nav-explore",
              category: "Navigation" as const,
              title: "Explore",
              subtitle: "Trending topics, simulation models, and researchers",
              icon: <GlobeIcon size={16} />,
              action: () => {
                navigate("/explore");
                onClose();
              },
            },
          ]
        : []),
      ...(hasEncyclopedia
        ? [
            {
              id: "nav-wiki",
              category: "Navigation" as const,
              title: "Encyclopedia",
              subtitle: "Federated engineering articles & transcluded knowledge",
              icon: <BookIcon size={16} />,
              action: () => {
                navigate("/wiki");
                onClose();
              },
            },
          ]
        : []),
      ...(hasQa
        ? [
            {
              id: "nav-qa",
              category: "Navigation" as const,
              title: "Q&A Portal",
              subtitle: "Branched Stack Overflow engineering Q&A",
              icon: <CommentDiscussionIcon size={16} />,
              action: () => {
                navigate("/qa");
                onClose();
              },
            },
          ]
        : []),
      ...(hasEditor
        ? [
            {
              id: "nav-modelscript",
              category: "Navigation" as const,
              title: "ModelScript",
              subtitle: "Draft, simulate, and visualize models in the browser",
              icon: <EditorIcon size={16} />,
              action: () => {
                navigate("/editor");
                onClose();
              },
            },
          ]
        : []),
      ...(hasPackages
        ? [
            {
              id: "nav-packages",
              category: "Navigation" as const,
              title: "Packages Registry",
              subtitle: "Browse Modelica and polyglot libraries",
              icon: <PackageIcon size={16} />,
              action: () => {
                navigate("/packages");
                onClose();
              },
            },
          ]
        : []),
      ...(hasRepos
        ? [
            {
              id: "nav-repos",
              category: "Navigation" as const,
              title: "Git Repositories",
              subtitle: "Manage connected engineering repositories",
              icon: <RepoIcon size={16} />,
              action: () => {
                navigate("/repos");
                onClose();
              },
            },
          ]
        : []),
      ...(hasReferences
        ? [
            {
              id: "nav-references",
              category: "Navigation" as const,
              title: "Scientific References & Citations",
              subtitle: "Browse bibliography, DOI sources, and BibTeX citations",
              icon: <BookIcon size={16} />,
              action: () => {
                navigate("/references");
                onClose();
              },
            },
          ]
        : []),
      ...(hasIde
        ? [
            {
              id: "nav-studio",
              category: "Navigation" as const,
              title: "Studio",
              subtitle: "Launch VS Code Web editor with WASM solvers and CAD viewers (/studio)",
              icon: <CodeIcon size={16} />,
              action: () => {
                navigate("/studio");
                onClose();
              },
            },
          ]
        : []),
      ...(hasCae
        ? [
            {
              id: "nav-hpc",
              category: "Navigation" as const,
              title: "Cloud Jobs & HPC Queue",
              subtitle: "Run SLURM jobs, simulation templates, and compute pipelines",
              icon: <CpuIcon size={16} />,
              action: () => {
                navigate("/jobs");
                onClose();
              },
            },
          ]
        : []),
      ...(user
        ? [
            {
              id: "nav-settings",
              category: "Navigation" as const,
              title: "Settings",
              subtitle: "Account preferences and access tokens",
              icon: <GearIcon size={16} />,
              action: () => {
                navigate("/settings");
                onClose();
              },
            },
          ]
        : []),
      ...(isAdmin || user?.account_type === "moderator" || user?.account_type === "auditor"
        ? [
            {
              id: "nav-admin",
              category: "Navigation" as const,
              title: "Instance Admin Console",
              subtitle: "Moderation queue, federation domains, DMCA, audit logs, and database migrations",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin");
                onClose();
              },
            },
            {
              id: "nav-admin-moderation",
              category: "Navigation" as const,
              title: "Admin: Moderation Queue",
              subtitle: "Review reported content and enforce takedowns",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/moderation");
                onClose();
              },
            },
            {
              id: "nav-admin-users",
              category: "Navigation" as const,
              title: "Admin: Users & Account Governance",
              subtitle: "Search accounts, manage roles, freeze or suspend violators",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/users");
                onClose();
              },
            },
            {
              id: "nav-admin-federation",
              category: "Navigation" as const,
              title: "Admin: Federation Domains & Circuit Breaker",
              subtitle: "Manage ActivityPub instance tiers (allow / silence / suspend) and S2S queue",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/federation");
                onClose();
              },
            },
            {
              id: "nav-admin-audit",
              category: "Navigation" as const,
              title: "Admin: Security Audit Logs",
              subtitle: "Inspect immutable SHA-256 hash-chained audit records",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/audit");
                onClose();
              },
            },
            {
              id: "nav-admin-database",
              category: "Navigation" as const,
              title: "Admin: Database & Hot WAL Backups",
              subtitle: "Create hot snapshots, upload/restore backups, and export migration bundles",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/database");
                onClose();
              },
            },
            {
              id: "nav-admin-settings",
              category: "Navigation" as const,
              title: "Admin: Instance Settings & Registration Invites",
              subtitle: "Configure registration policy, maintenance mode, auto-filters, and invite links",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/settings");
                onClose();
              },
            },
            {
              id: "nav-admin-system",
              category: "Navigation" as const,
              title: "Admin: System Health, Preflight & Support Bundle",
              subtitle: "Run preflight checks, test outbound SMTP mailer, and inspect Prometheus /metrics",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/admin/system");
                onClose();
              },
            },
            {
              id: "nav-admin-setup",
              category: "Navigation" as const,
              title: "Admin: First-Run Appliance Setup Wizard",
              subtitle: "Open the guided 4-step deployment & profile wizard (/setup)",
              icon: <ShieldLockIcon size={16} />,
              action: () => {
                navigate("/setup");
                onClose();
              },
            },
          ]
        : []),
    ];

    const devActionItems: CommandItem[] = import.meta.env.DEV
      ? [
          {
            id: "action-dev-toggle-bar",
            category: "Actions",
            title: "Dev: Toggle Dev Mode Toolbar",
            subtitle: "Expand or collapse the top purple developer bar (Ctrl+Shift+D)",
            icon: <ZapIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:toggle-dev-header"));
            },
          },
          {
            id: "action-dev-flags",
            category: "Actions",
            title: "Dev: Configure Feature Flags",
            subtitle: "Toggle runtime feature flags and local overrides",
            icon: <GearIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:open-dev-flags"));
            },
          },
          {
            id: "action-dev-reset-db",
            category: "Actions",
            title: "Dev: Reload & Seed Database",
            subtitle: "Reset development database and re-seed example data",
            icon: <CpuIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:open-reset-db"));
            },
          },
        ]
      : [];

    const isEngineeringRoute =
      location.pathname.startsWith("/editor") ||
      location.pathname.startsWith("/sketch") ||
      location.pathname.startsWith("/modelscript") ||
      location.pathname.startsWith("/render-artifact");

    const activeToolbarCtx = getActiveToolbarContext();
    const languageToolbarItems: CommandItem[] = activeToolbarCtx
      ? resolveLanguageToolbarButtons(
          getEditorLanguageUi().toolbarButtons[activeToolbarCtx.languageId],
          activeToolbarCtx.view,
          { target: "editor" },
        ).all.map((btn) => {
          const IconComp = resolveToolbarIcon(btn.icon);
          return {
            id: `action-lang-toolbar-${activeToolbarCtx.languageId}-${btn.id}`,
            category: "Actions" as const,
            title: btn.shortcut ? `${btn.label} (${btn.shortcut})` : btn.label,
            subtitle: btn.tooltip || `${activeToolbarCtx.languageId} • ${activeToolbarCtx.view} view`,
            icon: <IconComp size={16} />,
            action: () => {
              onClose();
              dispatchEditorToolbarAction(btn, activeToolbarCtx);
            },
          };
        })
      : [];

    const engineeringActionItems: CommandItem[] = isEngineeringRoute
      ? [
          ...languageToolbarItems,
          {
            id: "action-eng-simulate",
            category: "Actions",
            title: "Simulate Active Model",
            subtitle: "Compile and run numerical DAE solver in WebAssembly",
            icon: <PlayIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:editor-command", { detail: { action: "simulate" } }));
            },
          },
          {
            id: "action-eng-view-diagram",
            category: "Actions",
            title: "Switch View: Schematic Diagram",
            subtitle: "Focus interactive block/connector canvas",
            icon: <ZapIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(
                new CustomEvent("modelscript:editor-command", { detail: { action: "view:diagram" } }),
              );
            },
          },
          {
            id: "action-eng-view-3d",
            category: "Actions",
            title: "Switch View: 3D CAD Viewport",
            subtitle: "Inspect B-Rep geometry, section planes, and multibody kinematics",
            icon: <CpuIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:editor-command", { detail: { action: "view:3d" } }));
            },
          },
          {
            id: "action-eng-view-plot",
            category: "Actions",
            title: "Switch View: Simulation Oscilloscope",
            subtitle: "Open time-series trajectories, measurement cursors, and FFT",
            icon: <PlayIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(
                new CustomEvent("modelscript:editor-command", { detail: { action: "view:simulation" } }),
              );
            },
          },
          {
            id: "action-eng-view-inspector",
            category: "Actions",
            title: "Switch View: Model Inspector & Verification",
            subtitle: "Inspect flattened equations, causality, and formal verification",
            icon: <SearchIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(
                new CustomEvent("modelscript:editor-command", { detail: { action: "view:inspector" } }),
              );
            },
          },
          {
            id: "action-eng-view-split",
            category: "Actions",
            title: "Switch View: Split Canvas & Code",
            subtitle: "Side-by-side schematic canvas and Monaco source editor",
            icon: <CodeIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:editor-command", { detail: { action: "view:split" } }));
            },
          },
          {
            id: "action-eng-share",
            category: "Actions",
            title: "Share Stateful Permalink / Embed",
            subtitle: "Copy compressed #m=... URL with active view and parameter overrides",
            icon: <GlobeIcon size={16} />,
            action: () => {
              onClose();
              window.dispatchEvent(new CustomEvent("modelscript:open-share-modal"));
            },
          },
        ]
      : [];

    const defaultActionItems: CommandItem[] = [
      ...engineeringActionItems,
      ...(user
        ? [
            ...(hasSocial
              ? [
                  {
                    id: "action-compose",
                    category: "Actions" as const,
                    title: "Create New Post",
                    subtitle: "Share models, simulation results, or engineering queries",
                    icon: <PlusCircleIcon size={16} />,
                    action: () => {
                      onClose();
                      if (onOpenCompose) {
                        onOpenCompose();
                      } else {
                        window.dispatchEvent(new CustomEvent("modelscript:open-compose"));
                      }
                    },
                  },
                ]
              : []),
            {
              id: "action-logout",
              category: "Actions" as const,
              title: `Log out (@${user.username})`,
              subtitle: "Sign out of your account and clear local credentials",
              icon: <SignOutIcon size={16} />,
              action: () => {
                onClose();
                logout();
                navigate("/logout", { replace: true });
              },
            },
          ]
        : [
            {
              id: "action-login",
              category: "Actions" as const,
              title: "Sign in",
              subtitle: "Log in to post, follow, and save models",
              icon: <SignInIcon size={16} />,
              action: () => {
                navigate("/login");
                onClose();
              },
            },
            ...(hasSignup
              ? [
                  {
                    id: "action-signup",
                    category: "Actions" as const,
                    title: "Create account",
                    subtitle: `Join the ${brandName} community for free`,
                    icon: <PersonAddIcon size={16} />,
                    action: () => {
                      navigate("/signup");
                      onClose();
                    },
                  },
                ]
              : []),
          ]),
      ...(hasSocial || hasExplore
        ? [
            {
              id: "action-replay-product-tour",
              category: "Actions" as const,
              title: "Replay Product Tour",
              subtitle: `Interactive spotlight walkthrough of ${brandName}'s timeline, discovery, and modeling workspace`,
              icon: <ZapIcon size={16} />,
              action: () => {
                onClose();
                window.dispatchEvent(new CustomEvent("modelscript:start-product-tour"));
              },
            },
          ]
        : []),
      {
        id: "action-toggle-theme",
        category: "Actions" as const,
        title: theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme",
        subtitle: "Toggle appearance between dark and light color modes",
        icon: theme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />,
        action: () => {
          toggleTheme();
          onClose();
        },
      },
      ...(isOverridden
        ? [
            {
              id: "action-reset-theme",
              category: "Actions" as const,
              title: "Reset Theme to System Preference",
              subtitle: "Match the preferred color scheme from your operating system/browser",
              icon: <PaintbrushIcon size={16} />,
              action: () => {
                clearThemeOverride();
                onClose();
              },
            },
          ]
        : []),
      ...devActionItems,
    ];

    if (!query.trim()) {
      return [...defaultActionItems, ...defaultNavItems];
    }

    // Filtered static navigation and action items
    const matchingNav = defaultNavItems.filter(
      (item) =>
        item.title.toLowerCase().includes(query.toLowerCase()) ||
        (item.subtitle && item.subtitle.toLowerCase().includes(query.toLowerCase())),
    );

    const actionItems = defaultActionItems.filter(
      (item) =>
        item.title.toLowerCase().includes(query.toLowerCase()) ||
        (item.subtitle && item.subtitle.toLowerCase().includes(query.toLowerCase())),
    );

    // Entity completions
    const wikiItems: CommandItem[] = hasEncyclopedia
      ? (completions.wikiArticles || []).map((w) => ({
          id: `wiki-${w.slug}`,
          category: "Encyclopedia",
          title: w.title,
          subtitle: `${w.domain} · ${w.tier}`,
          icon: <BookIcon size={16} />,
          action: () => {
            navigate(`/wiki/${w.slug}`);
            onClose();
          },
        }))
      : [];

    const qaItems: CommandItem[] = hasQa
      ? (completions.qaThreads || []).map((q) => ({
          id: `qa-${q.id}`,
          category: "Q&A",
          title: q.title,
          subtitle: `${q.domain} · ${q.status} · ${q.upvotes} votes`,
          icon: <CommentDiscussionIcon size={16} />,
          action: () => {
            navigate(`/qa/${q.id}`);
            onClose();
          },
        }))
      : [];

    const userItems: CommandItem[] = hasSocial
      ? (completions.users || []).map((u) => ({
          id: `user-${u.username}`,
          category: "Users",
          title: u.display_name || u.username,
          subtitle: `@${u.username}`,
          icon: <PersonIcon size={16} />,
          action: () => {
            navigate(`/@${u.username}`);
            onClose();
          },
        }))
      : [];

    const packageItems: CommandItem[] = hasPackages
      ? (completions.packages || []).map((pkg) => ({
          id: `pkg-${pkg.name}`,
          category: "Packages",
          title: pkg.name,
          subtitle: pkg.description || `v${pkg.latestVersion || "1.0.0"}`,
          icon: <PackageIcon size={16} />,
          action: () => {
            navigate(`/packages/${pkg.name}`);
            onClose();
          },
        }))
      : [];

    const repoItems: CommandItem[] = hasRepos
      ? (completions.repositories || []).map((r) => ({
          id: `repo-${r.id || r.project}`,
          category: "Repositories",
          title: r.project || r.name || "",
          subtitle: `${r.provider}/${r.namespace}`,
          icon: <RepoIcon size={16} />,
          action: () => {
            navigate(`/repos/${r.provider}/${r.namespace}/${r.project || r.name}`);
            onClose();
          },
        }))
      : [];

    return [...matchingNav, ...actionItems, ...wikiItems, ...qaItems, ...userItems, ...packageItems, ...repoItems];
  }, [
    query,
    completions,
    location.pathname,
    navigate,
    onClose,
    onOpenCompose,
    isAdmin,
    user,
    logout,
    hasIde,
    hasCae,
    hasRepos,
    hasReferences,
    hasSocial,
    hasExplore,
    hasEncyclopedia,
    hasQa,
    hasEditor,
    hasPackages,
    hasSignup,
    brandName,
    theme,
    toggleTheme,
    isOverridden,
    clearThemeOverride,
  ]);

  // Window-level capture-phase Escape listener so Escape closes even if focus is on the navbar search button
  useEffect(() => {
    if (!isOpen) return;
    const isOuterLayerBlocked = (eventTarget: EventTarget | null): boolean => {
      const card = cardRef.current;
      const checkNode = (node: EventTarget | null): boolean => {
        if (!(node instanceof Element)) return false;
        if (card && card.contains(node)) return false;
        if (node.closest("#__primerPortalRoot__, [data-portal-root]")) return true;
        const dialog = node.closest('[role="dialog"][aria-modal="true"]');
        return Boolean(dialog && dialog !== card);
      };
      if (checkNode(document.activeElement) || checkNode(eventTarget)) {
        return true;
      }
      const openModals = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (openModals.length > 0 && card) {
        const topModal = openModals[openModals.length - 1];
        if (topModal && topModal !== card) return true;
      }
      return false;
    };

    const handleEscapeCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (isOuterLayerBlocked(e.target)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleEscapeCapture, true);
    return () => window.removeEventListener("keydown", handleEscapeCapture, true);
  }, [isOpen, onClose]);

  // Keyboard navigation
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const card = cardRef.current;
      const active = document.activeElement;
      if (
        active instanceof Element &&
        card &&
        !card.contains(active) &&
        Boolean(active.closest('#__primerPortalRoot__, [data-portal-root], [role="dialog"][aria-modal="true"]'))
      ) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => {
          const next = allItems.length > 0 ? (prev + 1) % allItems.length : 0;
          requestAnimationFrame(() => {
            const el = resultsListRef.current?.querySelector(`[data-result-index="${next}"]`);
            if (el && "scrollIntoView" in el) {
              (el as HTMLElement).scrollIntoView({ block: "nearest" });
            }
          });
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) => {
          const next = allItems.length > 0 ? (prev - 1 + allItems.length) % allItems.length : 0;
          requestAnimationFrame(() => {
            const el = resultsListRef.current?.querySelector(`[data-result-index="${next}"]`);
            if (el && "scrollIntoView" in el) {
              (el as HTMLElement).scrollIntoView({ block: "nearest" });
            }
          });
          return next;
        });
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (allItems[activeIndex]) {
          allItems[activeIndex].action();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, allItems, activeIndex, onClose]);

  if (!isOpen) return null;

  const activeItem = allItems[activeIndex];

  return (
    <Overlay onClick={onClose}>
      <PaletteCard
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        onClick={(e) => e.stopPropagation()}
      >
        <InputHeader>
          <SearchIcon size={18} fill="var(--color-fg-muted)" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-results"
            aria-activedescendant={activeItem ? `cmd-item-${activeItem.id}` : undefined}
            placeholder="Type a command or search models, packages, people..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>ESC</kbd>
        </InputHeader>

        <ResultsList ref={resultsListRef} id="command-palette-results" role="listbox" aria-label="Commands">
          {allItems.length === 0 ? (
            <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--color-fg-muted)" }}>
              No matching commands or entities found for &quot;{query}&quot;
            </div>
          ) : (
            allItems.map((item, index) => {
              const isFirstInCategory = index === 0 || allItems[index - 1]!.category !== item.category;
              return (
                <React.Fragment key={item.id}>
                  {isFirstInCategory && <CategoryHeader>{item.category}</CategoryHeader>}
                  <ResultItem
                    id={`cmd-item-${item.id}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    data-result-index={index}
                    $active={index === activeIndex}
                    onClick={item.action}
                    onMouseEnter={() => setActiveIndex(index)}
                  >
                    <div className="left">
                      <div className="icon">
                        {React.isValidElement(item.icon)
                          ? item.icon
                          : typeof item.icon === "function" ||
                              (typeof item.icon === "object" && item.icon !== null && "$$typeof" in item.icon)
                            ? React.createElement(
                                item.icon as unknown as React.ComponentType<{ size?: number | string }>,
                                {
                                  size: 16,
                                },
                              )
                            : item.icon}
                      </div>
                      <div className="info">
                        <span className="title">{item.title}</span>
                        {item.subtitle && <span className="subtitle">{item.subtitle}</span>}
                      </div>
                    </div>
                    <div className="enter-hint">
                      <span>Select</span>
                      <kbd>↵</kbd>
                    </div>
                  </ResultItem>
                </React.Fragment>
              );
            })
          )}
        </ResultsList>

        <Footer>
          <span>
            {brandName} Omnibar{branding.showPoweredBy ? " · Powered by ModelScript" : ""}
          </span>
          <div className="keys">
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> navigate
            </span>
            <span>
              <kbd>↵</kbd> select
            </span>
            <span>
              <kbd>esc</kbd> close
            </span>
          </div>
        </Footer>
      </PaletteCard>
    </Overlay>
  );
};
