// SPDX-License-Identifier: AGPL-3.0-or-later

import { getLanguageInfo } from "@modelscript/editor/workbench/constants";
import { LanguageToolbarButtons } from "@modelscript/editor/workbench/panels/LanguageToolbarButtons";
import { LanguageIcon } from "@modelscript/editor/workbench/util/language-icons";
import {
  AlertIcon,
  BeakerIcon,
  BookmarkIcon,
  CodeIcon,
  DownloadIcon,
  KebabHorizontalIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  RepoForkedIcon,
  RepoIcon,
  SearchIcon,
  ShareIcon,
  SidebarCollapseIcon,
  SidebarExpandIcon,
  SparkleFillIcon,
  SunIcon,
  TerminalIcon,
  ZapIcon,
} from "@primer/octicons-react";
import { ActionList, ActionMenu, Button, IconButton, SegmentedControl } from "@primer/react";
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../../AuthContext";
import { EditorIcon } from "../../../components/icons";
import { useFeatureFlag } from "../../../FeatureFlagContext";
import { useInstanceBranding } from "../../../InstanceBrandingContext";
import { useTheme } from "../../../theme";
import { getExtensionForDialect } from "../../../util/editor-routing";
import { useVisibleModelScriptEditorLanguages, type HeroExample } from "../constants";
import {
  Badge,
  BrandLink,
  DocIdentity,
  DocMeta,
  DocTitleInput,
  NavCenter,
  NavDivider,
  NavLeft,
  NavRight,
  NavText,
  ModelScriptEditorNavbar as NavbarContainer,
  SearchTrigger,
  VrToggleButton,
} from "../styles";

export interface ModelScriptEditorNavbarProps {
  fromArtifactParam: string | null;
  currentTitle: string;
  currentLang?: string;
  lockedLanguage?: string | undefined;
  currentView?: string;
  diagramType?: string;
  isSplit?: boolean;
  canSplit?: boolean;
  splitOrientation?: "horizontal" | "vertical";
  onToggleSplit?: () => void;
  isVrMode?: boolean;
  onToggleVrMode?: () => void;
  showHypergraphOverlay?: boolean;
  onToggleHypergraphOverlay?: () => void;
  isAiOpen?: boolean;
  onToggleAi?: () => void;
  isDirty?: boolean;
  isSimulating?: boolean;
  publishLabel?: string;
  isSidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onTitleChange?: (newTitle: string) => void;
  onSelectExample: (ex: HeroExample) => void;
  onSelectLang?: (lang: string) => void;
  onSelectDiagramType?: (diagramType: string) => void;
  onViewChange?: (view: "diagram" | "code" | "split" | "simulation" | "3d" | "inspector" | "studio") => void;
  onSimulate?: () => void;
  onOpenInVsCode?: () => void;
  onBrandClick?: () => void;
  onNewModel?: () => void;
  onSaveToArtifact?: () => void;
  onCreateRepo?: () => void;
  runStatus?: {
    state: "idle" | "compiling" | "ok" | "error";
    errors?: number;
    message?: string;
  };
  onOpenProblems?: () => void;
  onDownloadModel: () => void;
  onCopyEmbed: () => void;
  onOpenShare: () => void;
  onPublishToFeed: () => void;
  hideSocialAndAuth?: boolean;
}

export const ModelScriptEditorNavbar: React.FC<ModelScriptEditorNavbarProps> = ({
  fromArtifactParam,
  currentTitle,
  currentLang = "modelica",
  lockedLanguage,
  currentView = "diagram",
  diagramType = "diagram",
  isVrMode = false,
  onToggleVrMode,
  showHypergraphOverlay = false,
  onToggleHypergraphOverlay,
  isAiOpen = false,
  onToggleAi,
  isDirty: _isDirty = false,
  isSimulating = false,
  runStatus,
  onOpenProblems,
  publishLabel,
  isSidebarOpen,
  onToggleSidebar,
  onTitleChange,
  onSelectExample: _onSelectExample,
  onSelectLang: _onSelectLang,
  onSelectDiagramType,
  onViewChange,
  onSimulate,
  onOpenInVsCode,
  onBrandClick,
  onNewModel,
  onSaveToArtifact,
  onCreateRepo,
  onDownloadModel,
  onCopyEmbed,
  onOpenShare,
  onPublishToFeed,
  hideSocialAndAuth = false,
}) => {
  const { user } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const branding = useInstanceBranding();
  const visibleModelScriptEditorLanguages = useVisibleModelScriptEditorLanguages();
  const customLogoSrc = theme === "dark" ? branding.brandLogoDarkUrl || branding.brandLogoUrl : branding.brandLogoUrl;
  const handleNewModel = onNewModel ?? onBrandClick;
  const homeUrl = (() => {
    if (typeof window !== "undefined") {
      const host = window.location.hostname.toLowerCase();
      if (
        import.meta.env.DEV ||
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "[::1]" ||
        host === "docs.localhost" ||
        host === "modelscript.org" ||
        host === "www.modelscript.org"
      ) {
        return "/";
      }
    }
    return branding.docsBaseUrl?.trim() || "https://modelscript.org";
  })();
  const isExternalHome = homeUrl !== "/";

  const isMac = typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/i.test(navigator.platform);

  const [draftTitle, setDraftTitle] = useState(currentTitle);
  useEffect(() => {
    setDraftTitle(currentTitle);
  }, [currentTitle]);

  const commitTitle = () => {
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      setDraftTitle(currentTitle);
      return;
    }
    if (trimmed !== currentTitle) {
      onTitleChange?.(trimmed);
    }
  };

  const currentLangOption = visibleModelScriptEditorLanguages.find((l) => l.id === currentLang) || {
    id: currentLang,
    label: currentLang.toUpperCase(),
    ext: getExtensionForDialect(currentLang),
  };

  const effectivePublishLabel = publishLabel || (fromArtifactParam ? "Post your fork" : "Post");

  const activeLangInfo = getLanguageInfo(currentLang);
  const hasMlArena = useFeatureFlag("ml_arena");
  const hasVrRotunda = useFeatureFlag("vr_rotunda");
  const hasModelScriptAi = useFeatureFlag("modelscript_ai");
  const hasSignup = useFeatureFlag("user_signup");
  const supportsDiagram = activeLangInfo.supportsDiagram ?? true;
  const supportsSimulation = activeLangInfo.supportsSimulation ?? true;
  const hasIconMode = Boolean(supportsDiagram && activeLangInfo.diagramTypes?.some((dt) => dt.id === "icon"));
  const supports3dView = Boolean(activeLangInfo.supports3d);
  const inspectorLabel =
    activeLangInfo.id === "owl2"
      ? "Reasoner"
      : activeLangInfo.id === "sysml2"
        ? "Requirements"
        : activeLangInfo.id === "csv"
          ? "Table"
          : "Inspector";

  type ViewTabId = "diagram" | "icon" | "3d" | "simulation" | "inspector" | "studio" | "code";
  const viewTabs: Array<{
    id: ViewTabId;
    label: string;
    title: string;
    onClick: () => void;
  }> = [];

  if (supportsDiagram) {
    viewTabs.push({
      id: "diagram",
      label: "Diagram",
      title: "Diagram schematic view (⌥1)",
      onClick: () => {
        onSelectDiagramType?.("diagram");
        onViewChange?.("diagram");
      },
    });
  }
  if (hasIconMode) {
    viewTabs.push({
      id: "icon",
      label: "Icon",
      title: "Icon graphical view",
      onClick: () => {
        onSelectDiagramType?.("icon");
        onViewChange?.("diagram");
      },
    });
  }
  if (supports3dView) {
    viewTabs.push({
      id: "3d",
      label: "3D",
      title: "3D CAD & multibody animation (⌥2)",
      onClick: () => onViewChange?.("3d"),
    });
  }
  if (supportsSimulation) {
    viewTabs.push({
      id: "simulation",
      label: "Simulation",
      title: "Simulation plots & variables (⌥3)",
      onClick: () => onViewChange?.("simulation"),
    });
  }
  viewTabs.push({
    id: "inspector",
    label: inspectorLabel,
    title: `${inspectorLabel} table & properties (⌥4)`,
    onClick: () => onViewChange?.("inspector"),
  });
  if (hasMlArena) {
    viewTabs.push({
      id: "studio",
      label: "AI Studio",
      title: "AI Training, Zonotope Certification, Annotation & DiskANN Studio (⌥7)",
      onClick: () => onViewChange?.("studio"),
    });
  }
  viewTabs.push({
    id: "code",
    label: "Code",
    title: "Source code editor (⌥5)",
    onClick: () => onViewChange?.("code"),
  });

  const isCodeView = currentView === "code";
  const activeTabId: ViewTabId = isCodeView
    ? "code"
    : currentView === "studio"
      ? "studio"
      : currentView === "inspector"
        ? "inspector"
        : currentView === "3d" && supports3dView
          ? "3d"
          : currentView === "simulation" && supportsSimulation
            ? "simulation"
            : supportsDiagram
              ? hasIconMode && diagramType === "icon"
                ? "icon"
                : "diagram"
              : supports3dView
                ? "3d"
                : supportsSimulation
                  ? "simulation"
                  : "inspector";

  const selectedIndex = viewTabs.findIndex((t) => t.id === activeTabId);

  return (
    <NavbarContainer>
      {/* Left: Sidebar toggle, brand, document title & language metadata */}
      <NavLeft>
        {onToggleSidebar && (
          <button
            type="button"
            className="nav-sidebar-toggle"
            data-active={isSidebarOpen !== false ? "true" : "false"}
            aria-pressed={isSidebarOpen !== false}
            aria-label={isSidebarOpen === false ? "Show Libraries sidebar" : "Hide Libraries sidebar"}
            title={
              isSidebarOpen === false
                ? `Show Libraries sidebar (${isMac ? "⌘B" : "Ctrl+B"})`
                : `Hide Libraries sidebar (${isMac ? "⌘B" : "Ctrl+B"})`
            }
            onClick={onToggleSidebar}
          >
            {isSidebarOpen === false ? <SidebarExpandIcon size={15} /> : <SidebarCollapseIcon size={15} />}
            <span className="nav-sidebar-toggle-label">Library</span>
          </button>
        )}
        <BrandLink
          href={homeUrl}
          target={isExternalHome ? "_blank" : undefined}
          rel={isExternalHome ? "noopener noreferrer" : undefined}
          title="ModelScript Home"
          aria-label="ModelScript"
        >
          <img
            src={customLogoSrc || (theme === "dark" ? "/ms-logo-on-dark.png" : "/ms-logo.png")}
            alt="ModelScript"
            height={22}
            style={{
              height: "22px",
              width: customLogoSrc ? "auto" : "22px",
              minWidth: "22px",
              maxWidth: "120px",
              objectFit: "contain",
              flexShrink: 0,
              display: "block",
              borderRadius: "12%",
            }}
            data-testid="modelscript-brand-icon"
          />
          {Boolean(customLogoSrc) && (
            <Badge data-testid="modelscript-brand-badge" title="ModelScript" className="nav-hide-xl">
              <EditorIcon size={13} style={{ marginRight: "3px" }} />
              <span>ModelScript</span>
            </Badge>
          )}
        </BrandLink>

        {handleNewModel && (
          <Button
            size="small"
            variant="default"
            leadingVisual={PlusIcon}
            onClick={handleNewModel}
            className="nav-icon-only-sm"
            data-testid="modelscript-new-model-btn"
            aria-label="New model"
            title="New workspace & New Model"
            style={{
              height: 28,
              padding: "0 8px",
              borderRadius: 8,
              fontWeight: 500,
              fontSize: 12,
              flexShrink: 0,
            }}
          >
            New
          </Button>
        )}

        <NavDivider />

        <DocIdentity>
          {onTitleChange ? (
            <DocTitleInput
              type="text"
              aria-label="Model title"
              title="Click to rename model"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  setDraftTitle(currentTitle);
                  e.currentTarget.blur();
                }
              }}
            />
          ) : (
            <span
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "var(--ms-text-1, var(--fgColor-default))",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {currentTitle}
            </span>
          )}

          <DocMeta
            data-testid="modelscript-language-badge"
            title={
              lockedLanguage
                ? `Single-language mode: ${currentLangOption.label} (${currentLangOption.ext})`
                : `Active language: ${currentLangOption.label} (${currentLangOption.ext})`
            }
          >
            <span>·</span>
            <LanguageIcon
              language={currentLangOption.id}
              uri={currentLangOption.ext}
              variant="library"
              size={16}
              darkMode={theme === "dark"}
            />
            <span>{currentLangOption.label}</span>
          </DocMeta>
        </DocIdentity>

        {fromArtifactParam && (
          <Link
            to={`/editor?fromArtifact=${fromArtifactParam}`}
            className="nav-hide-lg"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              fontSize: "11px",
              fontFamily: "var(--ms-font-mono, monospace)",
              padding: "2px 7px",
              borderRadius: "var(--ms-radius-pill, 999px)",
              background: "var(--ms-status-warn-bg, rgba(217, 119, 6, 0.12))",
              color: "var(--ms-status-warn-fg, #d97706)",
              border: "1px solid var(--ms-status-warn-border, rgba(217, 119, 6, 0.32))",
              textDecoration: "none",
              fontWeight: 600,
              flexShrink: 0,
            }}
            title={`Forked from Model #${fromArtifactParam}`}
          >
            <RepoForkedIcon size={12} /> #{fromArtifactParam}
          </Link>
        )}
      </NavLeft>

      {/* Right-aligned search bar + view switcher */}
      <NavCenter>
        {/* Command Palette / Global Search */}
        <SearchTrigger
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent("modelscript:open-command-palette"))}
          aria-label={`Search models & commands (${isMac ? "⌘K" : "Ctrl+K"})`}
          title={`Search models, packages & commands (${isMac ? "⌘K" : "Ctrl+K"})`}
        >
          <SearchIcon size={14} />
          <span className="search-label">Search…</span>
          <kbd>{isMac ? "⌘K" : "Ctrl+K"}</kbd>
        </SearchTrigger>

        {onViewChange && (
          <>
            <SegmentedControl
              size="small"
              aria-label="Workbench View"
              onChange={(idx) => {
                const target = viewTabs[idx];
                if (target) target.onClick();
              }}
            >
              {viewTabs.map((tab, idx) => (
                <SegmentedControl.Button
                  key={tab.id}
                  selected={idx === (selectedIndex !== -1 ? selectedIndex : 0)}
                  aria-label={tab.label}
                  title={tab.title}
                  onClick={tab.onClick}
                >
                  {tab.label}
                </SegmentedControl.Button>
              ))}
            </SegmentedControl>

            {hasMlArena && onToggleHypergraphOverlay && (
              <VrToggleButton
                type="button"
                role="button"
                data-testid="modelscript-zonotope-overlay-toggle"
                aria-pressed={showHypergraphOverlay}
                aria-label={
                  showHypergraphOverlay
                    ? "Hide Zonotope & Hypergraph Annotation Overlay"
                    : "Show Zonotope & Hypergraph Annotation Overlay"
                }
                $active={showHypergraphOverlay}
                onClick={onToggleHypergraphOverlay}
                title={
                  showHypergraphOverlay
                    ? "Hide Zonotope generator ribbon, brushes & hypergraph overlays"
                    : "Show Zonotope generator ribbon, brushes (Lock/Sync/Inv), 2D/3D tolerance cones & token overlay"
                }
              >
                <BeakerIcon size={13} />
                <span className="vr-label">Zonotope</span>
              </VrToggleButton>
            )}

            {hasVrRotunda && onToggleVrMode && (
              <VrToggleButton
                type="button"
                role="button"
                data-testid="modelscript-vr-rotunda-toggle"
                aria-pressed={isVrMode}
                aria-label={isVrMode ? "Exit VR Spatial Mode" : "Enter VR Spatial Mode"}
                $active={isVrMode}
                onClick={onToggleVrMode}
                title={
                  isVrMode
                    ? "Exit VR Spatial Mode and return to flat desktop view (⌥V)"
                    : "Enter VR Spatial Mode — 1:1 Diagram, 3D, Simulation, Inspector & Code stages (⌥V)"
                }
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="2" y="7" width="20" height="10" rx="3" />
                  <path d="M9 17l1.8-2.4a1.5 1.5 0 0 1 2.4 0L15 17" />
                  <circle cx="8" cy="12" r="1.4" />
                  <circle cx="16" cy="12" r="1.4" />
                </svg>
                <span className="vr-label">VR</span>
              </VrToggleButton>
            )}
          </>
        )}
      </NavCenter>

      {/* Right: Error pill, AI, Language Tools, Share, Options, Run CTA, Account */}
      <NavRight>
        {Boolean(runStatus && (runStatus.state === "error" || (runStatus.errors ?? 0) > 0)) && (
          <button
            type="button"
            onClick={onOpenProblems}
            title={`${runStatus?.errors ?? 1} issue${(runStatus?.errors ?? 1) > 1 ? "s" : ""} detected. Click to inspect.`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              height: 28,
              padding: "0 8px",
              borderRadius: 8,
              fontSize: 11,
              fontWeight: 600,
              background: "var(--ms-status-danger-bg, rgba(239, 68, 68, 0.12))",
              color: "var(--ms-status-danger-fg, #ef4444)",
              border: "1px solid var(--ms-status-danger-border, rgba(239, 68, 68, 0.3))",
              cursor: onOpenProblems ? "pointer" : "default",
              transition: "all 0.15s ease",
            }}
          >
            <AlertIcon size={12} />
            <span className="nav-hide-xs">
              {runStatus?.errors ?? 1} {(runStatus?.errors ?? 1) === 1 ? "error" : "errors"}
            </span>
            <span className="nav-show-xs" style={{ display: "none" }}>
              {runStatus?.errors ?? 1}
            </span>
          </button>
        )}

        {/* ModelScript AI Copilot Toggle */}
        {hasModelScriptAi && onToggleAi && (
          <VrToggleButton
            type="button"
            role="button"
            data-testid="modelscript-ai-copilot-toggle"
            aria-pressed={isAiOpen}
            aria-label={isAiOpen ? "Close ModelScript AI Copilot" : "Open ModelScript AI Copilot"}
            $active={isAiOpen}
            onClick={onToggleAi}
            title={
              isAiOpen
                ? "Close ModelScript AI Copilot (⌥A)"
                : "Open ModelScript AI Copilot — chat, verify fixes, contribute to DiskANN & escalate to RLHF Arena (⌥A)"
            }
          >
            <SparkleFillIcon size={13} />
            <span className="vr-label">AI</span>
          </VrToggleButton>
        )}

        {/* Language-specific tools (borderless, folds cleanly into Tools ▾) */}
        <LanguageToolbarButtons
          languageId={currentLang}
          activeView={activeTabId === "studio" ? "inspector" : activeTabId}
          maxPrimary={activeTabId === "icon" ? 6 : 0}
          autoFit
          plain
          languageLabel={currentLangOption.label}
        />

        {/* Unified Share & Export Menu */}
        <ActionMenu>
          <ActionMenu.Button
            size="small"
            variant="invisible"
            leadingVisual={ShareIcon}
            aria-label="Share and export"
            title="Share & Export"
            className="nav-icon-only-xl"
            style={{ height: 28, borderRadius: 8 }}
          >
            <NavText>Share</NavText>
          </ActionMenu.Button>
          <ActionMenu.Overlay width="medium">
            <ActionList>
              <ActionList.Item onSelect={onOpenShare}>
                <ActionList.LeadingVisual>
                  <ShareIcon />
                </ActionList.LeadingVisual>
                Share Link & Embeds…
                <ActionList.Description variant="inline">URL, iframe, custom tag</ActionList.Description>
              </ActionList.Item>
              <ActionList.Item onSelect={onCopyEmbed}>
                <ActionList.LeadingVisual>
                  <CodeIcon />
                </ActionList.LeadingVisual>
                Copy Embed Snippet
              </ActionList.Item>
              <ActionList.Divider />
              <ActionList.Item onSelect={onDownloadModel}>
                <ActionList.LeadingVisual>
                  <DownloadIcon />
                </ActionList.LeadingVisual>
                Download Model ({currentLangOption.ext})
              </ActionList.Item>
              {onSaveToArtifact && (
                <ActionList.Item onSelect={onSaveToArtifact}>
                  <ActionList.LeadingVisual>
                    <BookmarkIcon />
                  </ActionList.LeadingVisual>
                  Save to Cloud Library
                </ActionList.Item>
              )}
              {onCreateRepo && (
                <ActionList.Item onSelect={onCreateRepo}>
                  <ActionList.LeadingVisual>
                    <RepoIcon />
                  </ActionList.LeadingVisual>
                  Create Git Repository…
                </ActionList.Item>
              )}
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>

        {/* Global App Utilities Menu (Theme Toggle, Open in VS Code Workbench) */}
        <ActionMenu>
          <ActionMenu.Anchor>
            <IconButton
              icon={KebabHorizontalIcon}
              size="small"
              variant="invisible"
              aria-label="Workspace options"
              title="Appearance & workspace options"
              data-testid="modelscript-workspace-options-btn"
              style={{ height: 28, width: 28, borderRadius: 8 }}
            />
          </ActionMenu.Anchor>
          <ActionMenu.Overlay width="medium">
            <ActionList>
              <ActionList.Item onSelect={toggleTheme}>
                <ActionList.LeadingVisual>{theme === "dark" ? <SunIcon /> : <MoonIcon />}</ActionList.LeadingVisual>
                Switch to {theme === "dark" ? "light" : "dark"} mode
              </ActionList.Item>
              {onOpenInVsCode && (
                <>
                  <ActionList.Divider />
                  <ActionList.Item onSelect={onOpenInVsCode}>
                    <ActionList.LeadingVisual>
                      <TerminalIcon />
                    </ActionList.LeadingVisual>
                    Open in VS Code Workbench
                  </ActionList.Item>
                </>
              )}
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>

        <NavDivider />

        {/* Primary CTA: Language-Dependent Run Simulation (the only filled brand button) */}
        {supportsSimulation && onSimulate && (
          <Button
            size="small"
            variant="primary"
            className="nav-hide-mobile-run"
            leadingVisual={isSimulating ? undefined : PlayIcon}
            onClick={onSimulate}
            disabled={isSimulating}
            style={{
              fontWeight: 600,
              height: 28,
              padding: "0 10px",
              borderRadius: 8,
              background: isSimulating
                ? "var(--color-neutral-muted, var(--ms-text-3, #4b5563))"
                : "var(--ms-brand, #0e7490)",
              borderColor: isSimulating ? "transparent" : "var(--ms-brand-active, #155e75)",
              color: "#ffffff",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              flexShrink: 0,
              transition: "all 0.15s cubic-bezier(0.16, 1, 0.3, 1)",
            }}
            title={isSimulating ? "Simulation running…" : `Run Simulation (${isMac ? "⌘↵" : "F5"})`}
          >
            {isSimulating ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    width: 12,
                    height: 12,
                    borderWidth: 2,
                    borderStyle: "solid",
                    borderTopColor: "transparent",
                    borderRightColor: "#ffffff",
                    borderBottomColor: "#ffffff",
                    borderLeftColor: "#ffffff",
                    borderRadius: "50%",
                    animation: "spin 0.8s linear infinite",
                    display: "inline-block",
                  }}
                />
                Running…
              </span>
            ) : (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span>Run</span>
                <kbd
                  className="nav-hide-xl"
                  style={{
                    fontSize: 10,
                    fontWeight: 500,
                    fontFamily: "var(--ms-font-mono, monospace)",
                    opacity: 0.85,
                    padding: "1px 4px",
                    borderRadius: 4,
                    background: "rgba(255, 255, 255, 0.18)",
                    lineHeight: "12px",
                  }}
                >
                  {isMac ? "⌘↵" : "F5"}
                </kbd>
              </span>
            )}
          </Button>
        )}

        {/* Publish / Account (hidden on standalone modelscript.org) */}
        {!hideSocialAndAuth &&
          (user ? (
            <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
              <Button
                size="small"
                variant="default"
                leadingVisual={ZapIcon}
                onClick={onPublishToFeed}
                aria-label={effectivePublishLabel}
                title={effectivePublishLabel}
                className="nav-icon-only-xl"
                style={{ height: 28, borderRadius: 8, fontWeight: 600 }}
              >
                {effectivePublishLabel}
              </Button>
              <ActionMenu>
                <ActionMenu.Button
                  size="small"
                  variant="invisible"
                  style={{ padding: "0 4px", minWidth: 28, height: 28, borderRadius: 8 }}
                  aria-label="ModelScript Account & Workspaces"
                  title={`ModelScript Account (@${user.username || "user"})`}
                >
                  <img
                    src={user.avatar_url || (theme === "dark" ? "/ms-logo-on-dark.png" : "/ms-logo.png")}
                    alt={user.username || "User"}
                    width={22}
                    height={22}
                    style={{ borderRadius: "50%", display: "block" }}
                  />
                </ActionMenu.Button>
                <ActionMenu.Overlay width="medium">
                  <ActionList>
                    <ActionList.Item disabled>
                      <ActionList.Description variant="block">
                        Signed in as <strong>@{user.username || "user"}</strong>
                      </ActionList.Description>
                    </ActionList.Item>
                    <ActionList.Divider />
                    <ActionList.LinkItem as={Link} to="/home">
                      ModelScript Feed
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/repos">
                      My Workspaces & Repos
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/explore">
                      Explore Community Models
                    </ActionList.LinkItem>
                    <ActionList.Divider />
                    <ActionList.LinkItem as={Link} to="/runs">
                      AI Training Runs &amp; Triggers
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/datasets">
                      Datasets &amp; Certification
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/models">
                      Models &amp; Provenance
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/memory">
                      Vector Memory (DiskANN)
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/annotate/queue">
                      RLHF Annotator Queue
                    </ActionList.LinkItem>
                    <ActionList.Divider />
                    <ActionList.LinkItem as={Link} to="/settings">
                      Settings
                    </ActionList.LinkItem>
                    <ActionList.LinkItem as={Link} to="/logout">
                      Sign Out
                    </ActionList.LinkItem>
                  </ActionList>
                </ActionMenu.Overlay>
              </ActionMenu>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
              <Link to="/login" style={{ textDecoration: "none" }} className="nav-hide-lg">
                <Button size="small" variant="invisible" style={{ height: 28, borderRadius: 8 }}>
                  Sign In
                </Button>
              </Link>
              {hasSignup && (
                <Link to="/signup" style={{ textDecoration: "none" }} className="nav-hide-sm">
                  <Button
                    size="small"
                    variant="default"
                    style={{
                      height: 28,
                      borderRadius: 8,
                      fontWeight: 600,
                    }}
                  >
                    Sign Up
                  </Button>
                </Link>
              )}
            </div>
          ))}
      </NavRight>
    </NavbarContainer>
  );
};
