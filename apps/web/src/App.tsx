// SPDX-License-Identifier: AGPL-3.0-or-later

import { ModelScriptEditorLoadingScreen } from "@modelscript/editor/workbench/ModelScriptEditorLoadingScreen";
import { BaseStyles, Button, ThemeProvider } from "@primer/react";
import React, { Suspense } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { recordPageViewBeacon } from "./api/admin";
import { AuthProvider, useAuth } from "./AuthContext";
import { CapabilitiesProvider } from "./CapabilitiesContext";
import AdminRoute from "./components/AdminRoute";
import EnterpriseUpgradeModal from "./components/EnterpriseUpgradeModal";
import ErrorBoundary from "./components/ErrorBoundary";
import MaintenanceExperienceHost from "./components/MaintenanceExperienceHost";
import { OfflineBanner } from "./components/OfflineBanner";
import { RealtimeNotificationListener } from "./components/RealtimeNotificationListener";
import RequireAuth from "./components/RequireAuth";
import ScrollToTop, { scrollToTop } from "./components/ScrollToTop";
import { ToastProvider } from "./components/ToastContext";
import { FeatureFlagProvider, useFeatureFlag } from "./FeatureFlagContext";
import { InstanceBrandingProvider, useInstanceBranding } from "./InstanceBrandingContext";
import { ModelingPreferencesProvider } from "./ModelingPreferencesContext";
import { ThemeContextProvider, useTheme } from "./theme";
import { isModelScriptOrgHost } from "./util/host-mode";

const CHUNK_RELOAD_KEY = "modelscript:chunk-reload-attempted";

if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (event) => {
    try {
      if (!sessionStorage.getItem(CHUNK_RELOAD_KEY)) {
        sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
        event.preventDefault();
        window.location.reload();
      }
    } catch {
      // Ignore storage errors
    }
  });
}

type LazyComponent = Parameters<typeof React.lazy>[0] extends () => Promise<{ default: infer T }> ? T : never;

function lazyWithRetry<T extends LazyComponent>(importer: () => Promise<{ default: T }>): React.LazyExoticComponent<T> {
  return React.lazy(async () => {
    try {
      const mod = await importer();
      try {
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.removeItem(CHUNK_RELOAD_KEY);
        }
      } catch {
        // Ignore storage errors
      }
      return mod;
    } catch (err) {
      try {
        if (typeof window !== "undefined" && typeof sessionStorage !== "undefined") {
          if (!sessionStorage.getItem(CHUNK_RELOAD_KEY)) {
            sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
            window.location.reload();
            return new Promise<{ default: T }>(() => {});
          }
        }
      } catch {
        // Ignore storage errors
      }
      throw err;
    }
  });
}

// Lazy-loaded shell, host bridge, modals, and pages for optimal initial bundle transfer
const AppShell = lazyWithRetry(() => import("./components/AppShell"));
const CommandPalette = lazyWithRetry(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const KeyboardShortcutsModal = lazyWithRetry(() => import("./components/KeyboardShortcutsModal"));
const WebEditorHostBridge = lazyWithRetry(() =>
  import("./components/WebEditorHostBridge").then((m) => ({ default: m.WebEditorHostBridge })),
);
const AboutAccountPage = lazyWithRetry(() => import("./pages/AboutAccountPage"));
const AdminPage = lazyWithRetry(() => import("./pages/AdminPage"));
const BookmarksPage = lazyWithRetry(() => import("./pages/BookmarksPage"));
const EditProfilePage = lazyWithRetry(() => import("./pages/EditProfilePage"));
const EmbedModelScriptEditorPage = lazyWithRetry(() => import("./pages/EmbedModelScriptEditorPage"));
const RlhfAnnotatorPage = lazyWithRetry(() => import("./pages/RlhfAnnotatorPage"));
const RlhfQueuePage = lazyWithRetry(() => import("./pages/RlhfQueuePage"));
const RlhfArenaHubPage = lazyWithRetry(() => import("./pages/RlhfArenaHubPage"));
const DatasetsHubPage = lazyWithRetry(() => import("./pages/DatasetsHubPage"));
const DatasetBrowserPage = lazyWithRetry(() => import("./pages/DatasetBrowserPage"));
const ModelsHubPage = lazyWithRetry(() => import("./pages/ModelsHubPage"));
const WikiArticlePage = lazyWithRetry(() => import("./pages/WikiArticlePage"));
const QaPortalPage = lazyWithRetry(() => import("./pages/QaPortalPage"));
const QaThreadPage = lazyWithRetry(() => import("./pages/QaThreadPage"));
const TrainingRunsPage = lazyWithRetry(() => import("./pages/TrainingRunsPage"));
const LeaderboardsPage = lazyWithRetry(() => import("./pages/LeaderboardsPage"));
const RlvrEnvsHubPage = lazyWithRetry(() => import("./pages/RlvrEnvsHubPage"));
const VectorMemoryPage = lazyWithRetry(() => import("./pages/VectorMemoryPage"));
const ExplorePage = lazyWithRetry(() => import("./pages/ExplorePage"));
const FeedsPage = lazyWithRetry(() => import("./pages/FeedsPage"));
const FollowersPage = lazyWithRetry(() => import("./pages/FollowersPage"));
const FollowingPage = lazyWithRetry(() => import("./pages/FollowingPage"));
const HomeFeedPage = lazyWithRetry(() => import("./pages/HomeFeedPage"));
const IdeWorkspacePage = lazyWithRetry(() => import("./pages/IdeWorkspacePage"));
const LibraryListPage = lazyWithRetry(() => import("./pages/LibraryListPage"));
const LibraryVersionPage = lazyWithRetry(() => import("./pages/LibraryVersionPage"));
const LoginPage = lazyWithRetry(() => import("./pages/LoginPage"));
const LogoutPage = lazyWithRetry(() => import("./pages/LogoutPage"));
const NotFoundPage = lazyWithRetry(() => import("./pages/NotFoundPage"));
const NotificationsPage = lazyWithRetry(() => import("./pages/NotificationsPage"));
const OAuthCallbackPage = lazyWithRetry(() => import("./pages/OAuthCallbackPage"));
const PackageDetailPage = lazyWithRetry(() => import("./pages/PackageDetailPage"));
const PolyglotSweepsPage = lazyWithRetry(() => import("./pages/PolyglotSweepsPage"));
const ModelScriptEditorPage = lazyWithRetry(() => import("./pages/ModelScriptEditorPage"));
const PostActivityPage = lazyWithRetry(() => import("./pages/PostActivityPage"));
const PostDetailPage = lazyWithRetry(() => import("./pages/PostDetailPage"));
const ProfilePage = lazyWithRetry(() => import("./pages/ProfilePage"));
const PublicDatabasePage = lazyWithRetry(() => import("./pages/PublicDatabasePage"));
const ReferencesPage = lazyWithRetry(() => import("./pages/ReferencesPage"));
const RenderArtifactPage = lazyWithRetry(() => import("./pages/RenderArtifactPage"));
const RepositoryListPage = lazyWithRetry(() => import("./pages/RepositoryListPage"));
const ScriptDetailPage = lazyWithRetry(() => import("./pages/ScriptDetailPage"));
const ScriptsListPage = lazyWithRetry(() => import("./pages/ScriptsListPage"));
const SolutionPage = lazyWithRetry(() => import("./pages/SolutionPage"));
const SourceDetailPage = lazyWithRetry(() => import("./pages/SourceDetailPage"));
const SpatialCanvasPage = lazyWithRetry(() => import("./pages/SpatialCanvasPage"));
const PrivacyPage = lazyWithRetry(() => import("./pages/PrivacyPage"));
const CookiesPage = lazyWithRetry(() => import("./pages/CookiesPage"));
const ResetPasswordPage = lazyWithRetry(() => import("./pages/ResetPasswordPage"));
const SettingsPage = lazyWithRetry(() => import("./pages/SettingsPage"));
const SetupWizardPage = lazyWithRetry(() => import("./pages/SetupWizardPage"));
const SignupPage = lazyWithRetry(() => import("./pages/SignupPage"));
const TermsPage = lazyWithRetry(() => import("./pages/TermsPage"));
const VerifyEmailPage = lazyWithRetry(() => import("./pages/VerifyEmailPage"));
const TemplateDetailPage = lazyWithRetry(() => import("./pages/TemplateDetailPage"));
const WorkspacePage = lazyWithRetry(() => import("./pages/WorkspacePage"));
const SpaceChatPage = lazyWithRetry(() => import("./pages/SpaceChatPage"));
const NamespaceItemPage = lazyWithRetry(() => import("./pages/NamespaceItemPage"));
const SpacesExplorePage = lazyWithRetry(() => import("./pages/SpacesExplorePage"));
const ScadaConsolePage = lazyWithRetry(() => import("./pages/ScadaConsolePage"));

function isModelScriptRoute(pathname: string): boolean {
  return /^\/(?:embed\/)?(?:editor|modelscript|sketch)(?:\/|$)/.test(pathname);
}

/**
 * Skeleton loading placeholder rendered while lazy-loaded route bundles are fetched.
 * Renders the ModelScript loading screen directly on editor routes so the ModelScript skeleton
 * never flashes before the editor mounts.
 */
function PageLoadingFallback() {
  const location = useLocation();
  const { theme } = useTheme();

  if (isModelScriptRoute(location.pathname)) {
    return <ModelScriptEditorLoadingScreen colorMode={theme === "dark" ? "dark" : "light"} />;
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "16px",
        padding: "32px 24px",
        maxWidth: "800px",
        margin: "0 auto",
        width: "100%",
        boxSizing: "border-box",
      }}
    >
      <div className="skeleton" style={{ width: "200px", height: "28px", borderRadius: "6px" }} />
      <div className="skeleton" style={{ width: "100%", height: "140px", borderRadius: "10px" }} />
      <div className="skeleton" style={{ width: "85%", height: "90px", borderRadius: "10px" }} />
    </div>
  );
}

/**
 * Global keyboard shortcut listener (`Cmd/Ctrl+K` command palette, `?` shortcuts modal,
 * `/` search focus, and `g + <key>` chord navigation) and modal host.
 */
function GlobalModals() {
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = React.useState(false);
  const [isShortcutsModalOpen, setIsShortcutsModalOpen] = React.useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const hasCae = useFeatureFlag("cae_cloud_solver");
  const hasFeeds = useFeatureFlag("feeds_page");
  const hasRepos = useFeatureFlag("git_repositories");
  const hasSocial = useFeatureFlag("community_social");
  const hasExplore = useFeatureFlag("explore_page");
  const hasEditor = useFeatureFlag("modelscript_editor");
  const hasIde = useFeatureFlag("heavy_vscode_ide");
  const hasPackages = useFeatureFlag("package_browser");

  React.useEffect(() => {
    let pendingG = false;
    let pendingGTimer: ReturnType<typeof setTimeout> | null = null;

    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      const isInput =
        activeEl?.tagName === "INPUT" ||
        activeEl?.tagName === "TEXTAREA" ||
        (activeEl as HTMLElement)?.isContentEditable;

      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
        return;
      }

      if (isInput) return;

      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setIsShortcutsModalOpen((prev) => !prev);
        return;
      }

      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        const searchInput = document.querySelector(
          'input[type="search"], input[placeholder*="Search"]',
        ) as HTMLInputElement;
        if (searchInput) {
          searchInput.focus();
        } else {
          setIsCommandPaletteOpen(true);
        }
        return;
      }

      if ((e.key === "g" || e.key === "G") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        pendingG = true;
        if (pendingGTimer) clearTimeout(pendingGTimer);
        pendingGTimer = setTimeout(() => {
          pendingG = false;
        }, 1000);
        return;
      }

      if (pendingG) {
        pendingG = false;
        if (pendingGTimer) clearTimeout(pendingGTimer);
        const k = e.key.toLowerCase();
        const navWithScroll = (target: string) => {
          if (location.pathname === target) {
            scrollToTop({ smooth: true });
          } else {
            scrollToTop({ smooth: false });
            navigate(target);
          }
        };
        if (k === "h") {
          if (hasSocial) {
            e.preventDefault();
            navWithScroll("/home");
          }
        } else if (k === "e") {
          if (hasExplore) {
            e.preventDefault();
            navWithScroll("/explore");
          }
        } else if (k === "n") {
          if (hasSocial) {
            e.preventDefault();
            navWithScroll("/notifications");
          }
        } else if (k === "b") {
          if (hasSocial) {
            e.preventDefault();
            navWithScroll("/bookmarks");
          }
        } else if (k === "f") {
          if (hasFeeds) {
            e.preventDefault();
            navWithScroll("/feeds");
          }
        } else if (k === "p" || k === "m") {
          if (hasEditor) {
            e.preventDefault();
            navWithScroll("/editor");
          }
        } else if (k === "k") {
          if (hasPackages) {
            e.preventDefault();
            navWithScroll("/packages");
          }
        } else if (k === "r") {
          if (hasRepos) {
            e.preventDefault();
            navWithScroll("/repos");
          }
        } else if (k === "i") {
          if (hasIde) {
            e.preventDefault();
            navWithScroll("/studio");
          }
        } else if (k === "j") {
          if (hasCae) {
            e.preventDefault();
            navWithScroll("/jobs");
          }
        } else if (k === "s") {
          e.preventDefault();
          navWithScroll("/settings");
        }
      }
    };

    const handleOpenPalette = () => setIsCommandPaletteOpen(true);
    const handleClosePalette = () => setIsCommandPaletteOpen(false);
    const handleOpenShortcuts = () => setIsShortcutsModalOpen(true);
    const handleCloseShortcuts = () => setIsShortcutsModalOpen(false);

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("modelscript:open-command-palette", handleOpenPalette);
    window.addEventListener("modelscript:close-command-palette", handleClosePalette);
    window.addEventListener("modelscript:open-shortcuts", handleOpenShortcuts);
    window.addEventListener("modelscript:open-shortcuts-modal", handleOpenShortcuts);
    window.addEventListener("modelscript:close-shortcuts-modal", handleCloseShortcuts);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("modelscript:open-command-palette", handleOpenPalette);
      window.removeEventListener("modelscript:close-command-palette", handleClosePalette);
      window.removeEventListener("modelscript:open-shortcuts", handleOpenShortcuts);
      window.removeEventListener("modelscript:open-shortcuts-modal", handleOpenShortcuts);
      window.removeEventListener("modelscript:close-shortcuts-modal", handleCloseShortcuts);
      if (pendingGTimer) clearTimeout(pendingGTimer);
    };
  }, [navigate, hasCae, hasFeeds, hasRepos, hasSocial, hasExplore, hasEditor, hasIde, hasPackages, location.pathname]);

  return (
    <>
      {isCommandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            onOpenCompose={(detail?: unknown) =>
              window.dispatchEvent(new CustomEvent("modelscript:open-compose", { detail }))
            }
          />
        </Suspense>
      )}
      {isShortcutsModalOpen && (
        <Suspense fallback={null}>
          <KeyboardShortcutsModal isOpen={isShortcutsModalOpen} onClose={() => setIsShortcutsModalOpen(false)} />
        </Suspense>
      )}
      <EnterpriseUpgradeModal />
    </>
  );
}

function IdeFallbackNavigate() {
  const location = useLocation();
  const hasEditor = useFeatureFlag("modelscript_editor");
  const hasPackages = useFeatureFlag("package_browser");
  const params = useParams<{
    templateId?: string | undefined;
    provider?: string | undefined;
    namespace?: string | undefined;
    project?: string | undefined;
  }>();
  if (!hasEditor) {
    return <Navigate to={hasPackages ? "/packages" : "/login"} replace />;
  }
  const searchParams = new URLSearchParams(location.search);
  if (params.templateId && !searchParams.has("template")) {
    searchParams.set("template", params.templateId);
  }
  if (params.provider && params.namespace && params.project && !searchParams.has("repo")) {
    searchParams.set("repo", `${params.provider}/${params.namespace}/${params.project}`);
  }
  const qs = searchParams.toString();
  return <Navigate to={`/editor${qs ? `?${qs}` : ""}${location.hash}`} replace />;
}

function UserRootRouteGuard({ element }: { element: React.ReactElement }) {
  const { username, namespace } = useParams<{ username?: string | undefined; namespace?: string | undefined }>();
  const handle = username || namespace;
  const location = useLocation();

  if (!handle) {
    return <NotFoundPage />;
  }

  // Handle percent-encoded @ (%40) by redirecting to canonical /@...
  if (handle.startsWith("%40") || handle.toLowerCase().startsWith("%40")) {
    const cleanPath = location.pathname.replace(/^\/%40/i, "/@");
    return <Navigate to={`${cleanPath}${location.search}${location.hash}`} replace />;
  }

  // All user profile, org container, and space routes under /:handle MUST start with '@'
  if (!handle.startsWith("@")) {
    return <NotFoundPage />;
  }

  return element;
}

function PageViewTracker() {
  const location = useLocation();
  const navigate = useNavigate();
  const { justLoggedOut, clearJustLoggedOut } = useAuth();
  const hasAnalytics = useFeatureFlag("analytics_api");
  const lastPathRef = React.useRef<string>("");
  const visitedLogoutPageRef = React.useRef<boolean>(false);

  React.useEffect(() => {
    const handleLoggedOut = () => {
      visitedLogoutPageRef.current = false;
      navigate("/logout", { replace: true });
    };
    window.addEventListener("modelscript:logged-out", handleLoggedOut);
    return () => {
      window.removeEventListener("modelscript:logged-out", handleLoggedOut);
    };
  }, [navigate]);

  React.useEffect(() => {
    const pathname = location.pathname || "/";
    if (pathname === "/logout") {
      visitedLogoutPageRef.current = true;
    } else if (visitedLogoutPageRef.current && justLoggedOut) {
      visitedLogoutPageRef.current = false;
      clearJustLoggedOut();
    }

    if (!hasAnalytics) return;

    // Skip maintenance fallback and automated scanner probe paths
    const scannerProbeRe =
      /(?:^|\/)\.[^/]*|\.(?:php|asp|aspx|jsp|cgi|env|swp|swo|bak)(?:\/|$)|^\/(?:maintenance\.html|wp-admin|wp-login(?:\.php)?|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer)(?:\/|$)/i;
    if (pathname === lastPathRef.current || scannerProbeRe.test(pathname)) return;
    lastPathRef.current = pathname;
    recordPageViewBeacon(pathname, "web");
  }, [location.pathname, justLoggedOut, clearJustLoggedOut, hasAnalytics]);

  return null;
}

function SocialNotificationPoller() {
  const { user, token, refreshUnreadCount } = useAuth();
  const hasSocial = useFeatureFlag("community_social");

  React.useEffect(() => {
    if (!hasSocial || (!token && !user) || isModelScriptOrgHost()) {
      return;
    }
    refreshUnreadCount();
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      refreshUnreadCount();
    }, 10000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshUnreadCount();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [hasSocial, token, user, refreshUnreadCount]);

  return null;
}

export function InstanceAnnouncementBanner({
  initialBanner,
}: {
  initialBanner?: {
    instanceName?: string;
    maintenanceMode: boolean;
    maintenanceLevel?: "off" | "scheduled" | "read_only" | "lockdown";
    maintenanceEta?: string;
    announcementBanner: string;
    announcementLevel: "info" | "warning" | "critical";
    needsSetup?: boolean;
  };
}) {
  const location = useLocation();
  const branding = useInstanceBranding();
  const [dismissed, setDismissed] = React.useState(false);

  React.useEffect(() => {
    const handleUpdated = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, unknown> | undefined>).detail;
      if (detail && (detail["maintenanceMode"] || detail["maintenanceLevel"] === "scheduled")) {
        setDismissed(false);
      }
    };
    window.addEventListener("modelscript:branding-updated", handleUpdated);
    return () => {
      window.removeEventListener("modelscript:branding-updated", handleUpdated);
    };
  }, []);

  const banner =
    initialBanner ??
    (branding.loaded
      ? {
          instanceName: branding.instanceName,
          maintenanceMode: branding.maintenanceMode,
          maintenanceLevel: branding.maintenanceLevel,
          maintenanceEta: branding.maintenanceEta,
          announcementBanner: branding.announcementBanner,
          announcementLevel: branding.announcementLevel,
          needsSetup: branding.needsSetup,
        }
      : null);

  if (!banner || dismissed) return null;

  if (banner.needsSetup) {
    if (location.pathname.startsWith("/setup")) {
      return null;
    }
    return (
      <div
        role="status"
        data-testid="instance-setup-banner"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          padding: "10px 16px",
          fontSize: "13px",
          fontWeight: 600,
          backgroundColor: "var(--ms-status-info-bg)",
          borderBottom: "1px solid var(--ms-status-info-border)",
          color: "var(--ms-status-info-fg)",
        }}
      >
        <div>
          <strong style={{ marginRight: "8px" }}>First-boot setup:</strong>
          <span>
            Welcome to your new {banner.instanceName || "ModelScript Network"} instance! No administrator account has
            been configured yet.
          </span>
        </div>
        <Button as={Link} to="/setup" size="small" variant="primary" style={{ whiteSpace: "nowrap" }}>
          Launch Install Wizard →
        </Button>
      </div>
    );
  }

  const isScheduled = banner.maintenanceLevel === "scheduled";
  if (!banner.maintenanceMode && !isScheduled && !banner.announcementBanner) return null;

  const isCritical = banner.maintenanceMode || banner.announcementLevel === "critical";
  const isWarning = !isCritical && (isScheduled || banner.announcementLevel === "warning");

  return (
    <div
      role="status"
      data-testid="instance-announcement-banner"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        padding: "8px 16px",
        fontSize: "13px",
        fontWeight: 600,
        backgroundColor: isCritical
          ? "var(--ms-status-fail-bg)"
          : isWarning
            ? "var(--ms-status-warn-bg)"
            : "var(--ms-status-info-bg)",
        borderBottom: `1px solid ${
          isCritical
            ? "var(--ms-status-fail-border)"
            : isWarning
              ? "var(--ms-status-warn-border)"
              : "var(--ms-status-info-border)"
        }`,
        color: isCritical
          ? "var(--ms-status-fail-fg)"
          : isWarning
            ? "var(--ms-status-warn-fg)"
            : "var(--ms-status-info-fg)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        {banner.maintenanceMode && (
          <strong>{banner.maintenanceLevel === "lockdown" ? "Lockdown maintenance:" : "Maintenance mode:"}</strong>
        )}
        {!banner.maintenanceMode && isScheduled && <strong>Upcoming maintenance:</strong>}
        <span>{banner.announcementBanner || "Scheduled instance maintenance is currently in progress."}</span>
        {banner.maintenanceEta && (
          <span
            style={{
              padding: "1px 7px",
              borderRadius: "999px",
              fontSize: "11px",
              fontFamily: "var(--ms-font-mono)",
              background: "var(--ms-surface-hover)",
              border: "1px solid var(--ms-border)",
            }}
          >
            ETA: {banner.maintenanceEta}
          </span>
        )}
      </div>
      <Button size="small" variant="invisible" onClick={() => setDismissed(true)} style={{ color: "inherit" }}>
        Dismiss
      </Button>
    </div>
  );
}

function isEmbedRoutePath(pathname: string): boolean {
  return pathname === "/embed" || pathname.startsWith("/embed/");
}

function AppShellChrome() {
  const location = useLocation();
  const isEmbedRoute = isEmbedRoutePath(location.pathname);

  return (
    <>
      <ScrollToTop />
      <PageViewTracker />
      <SocialNotificationPoller />
      {!isEmbedRoute && <OfflineBanner />}
      <InstanceAnnouncementBanner />
      <MaintenanceExperienceHost />
      <GlobalModals />
      {!isEmbedRoute && <RealtimeNotificationListener />}
    </>
  );
}

/**
 * Core ModelScript Network React router and layout shell (powered by ModelScript).
 */
function App() {
  const { theme } = useTheme();
  const { user, isLoading, setSession, justLoggedOut } = useAuth();
  const hasIde = useFeatureFlag("heavy_vscode_ide");
  const hasCae = useFeatureFlag("cae_cloud_solver");
  const hasRepos = useFeatureFlag("git_repositories");
  const hasReferences = useFeatureFlag("references");
  const hasFeeds = useFeatureFlag("feeds_page");
  const hasSpaces = useFeatureFlag("spaces_hub");
  const hasSpaceChat = useFeatureFlag("space_chat");
  const hasMlArena = useFeatureFlag("ml_arena");
  const hasExplore = useFeatureFlag("explore_page");
  const hasEncyclopedia = useFeatureFlag("encyclopedia");
  const hasQa = useFeatureFlag("qa_portal");
  const hasSocial = useFeatureFlag("community_social");
  const hasEditor = useFeatureFlag("modelscript_editor");
  const hasDigitalTwins = useFeatureFlag("digital_twins");
  const hasOpenData = useFeatureFlag("public_open_data");
  const hasPackages = useFeatureFlag("package_browser");
  const hasSignup = useFeatureFlag("user_signup");

  const fallbackPath = hasPackages ? "/packages" : "/login";
  const defaultLandingPath = user
    ? hasSocial
      ? "/home"
      : fallbackPath
    : justLoggedOut
      ? "/logout"
      : hasExplore
        ? "/explore"
        : fallbackPath;

  return (
    <ThemeProvider colorMode={theme === "dark" ? "night" : "day"}>
      <BaseStyles
        style={{
          backgroundColor: "transparent",
          fontFamily: "var(--ms-font-sans)",
          color: "var(--ms-text-1)",
          minHeight: "100vh",
        }}
      >
        <div id="portal-root" />
        <ToastProvider>
          <BrowserRouter>
            <AppShellChrome />
            <ErrorBoundary>
              <Suspense fallback={<PageLoadingFallback />}>
                <WebEditorHostBridge>
                  <Routes>
                    <Route
                      path="/"
                      element={isLoading ? <PageLoadingFallback /> : <Navigate to={defaultLandingPath} replace />}
                    />
                    <Route path="/setup" element={<SetupWizardPage onLoginSuccess={setSession} />} />
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/logout" element={<LogoutPage />} />
                    <Route path="/signup" element={hasSignup ? <SignupPage /> : <Navigate to="/login" replace />} />
                    <Route path="/terms" element={<TermsPage />} />
                    <Route path="/privacy" element={<PrivacyPage />} />
                    <Route path="/cookies" element={<CookiesPage />} />
                    <Route path="/oauth/callback" element={<OAuthCallbackPage />} />
                    <Route path="/verify-email" element={<VerifyEmailPage />} />
                    <Route path="/reset-password" element={<ResetPasswordPage />} />
                    <Route
                      path="/render-artifact/:id"
                      element={hasEditor || hasSocial ? <RenderArtifactPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/embed/editor"
                      element={hasEditor ? <EmbedModelScriptEditorPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/annotate/queue"
                      element={hasMlArena ? <RlhfQueuePage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/annotate/:challengeId"
                      element={hasMlArena ? <RlhfAnnotatorPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/embed/annotate/:challengeId"
                      element={hasMlArena ? <RlhfAnnotatorPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/editor"
                      element={hasEditor ? <ModelScriptEditorPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/canvas"
                      element={hasEditor ? <SpatialCanvasPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/canvas/:boardId"
                      element={hasEditor ? <SpatialCanvasPage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route
                      path="/scada"
                      element={hasDigitalTwins ? <ScadaConsolePage /> : <Navigate to={fallbackPath} replace />}
                    />
                    <Route path="/biochem" element={<Navigate to="/editor" replace />} />
                    <Route
                      path="/solutions/:username/:slug"
                      element={hasSocial ? <SolutionPage /> : <Navigate to={fallbackPath} replace />}
                    />

                    {/* Social shell routes */}
                    <Route element={<AppShell />}>
                      <Route
                        path="/home"
                        element={
                          hasSocial ? (
                            user ? (
                              <HomeFeedPage />
                            ) : (
                              <Navigate
                                to={justLoggedOut ? "/logout" : hasExplore ? "/explore" : fallbackPath}
                                replace
                              />
                            )
                          ) : (
                            <Navigate to={fallbackPath} replace />
                          )
                        }
                      />
                      <Route
                        path="/explore"
                        element={
                          hasExplore ? (
                            <ExplorePage />
                          ) : (
                            <Navigate
                              to={user && hasSocial ? "/home" : hasOpenData ? "/open-data" : fallbackPath}
                              replace
                            />
                          )
                        }
                      />
                      <Route
                        path="/open-data"
                        element={hasOpenData ? <PublicDatabasePage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/stats"
                        element={
                          hasOpenData ? (
                            <PublicDatabasePage initialTab="analytics" />
                          ) : (
                            <Navigate to={fallbackPath} replace />
                          )
                        }
                      />
                      <Route
                        path="/arena"
                        element={hasMlArena ? <RlhfArenaHubPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/datasets"
                        element={hasMlArena ? <DatasetsHubPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/datasets/:shardId/browse"
                        element={hasMlArena ? <DatasetBrowserPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/models"
                        element={hasMlArena ? <ModelsHubPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/models/:name/:version"
                        element={hasMlArena ? <ModelsHubPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/runs"
                        element={hasMlArena ? <TrainingRunsPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/runs/:runUid"
                        element={hasMlArena ? <TrainingRunsPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/leaderboards"
                        element={hasMlArena ? <LeaderboardsPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/envs"
                        element={hasMlArena ? <RlvrEnvsHubPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/envs/:org/:name"
                        element={hasMlArena ? <RlvrEnvsHubPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/memory"
                        element={hasMlArena ? <VectorMemoryPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/wiki"
                        element={hasEncyclopedia ? <WikiArticlePage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/wiki/:domain/:slug"
                        element={hasEncyclopedia ? <WikiArticlePage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route path="/qa" element={hasQa ? <QaPortalPage /> : <Navigate to={fallbackPath} replace />} />
                      <Route
                        path="/qa/:id"
                        element={hasQa ? <QaThreadPage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/spaces"
                        element={hasSpaces ? <SpacesExplorePage /> : <Navigate to={fallbackPath} replace />}
                      />
                      <Route
                        path="/chat"
                        element={
                          hasSpaceChat ? (
                            <RequireAuth feature="Space Chat">
                              <SpaceChatPage />
                            </RequireAuth>
                          ) : (
                            <Navigate to={hasSpaces ? "/spaces" : hasExplore ? "/explore" : fallbackPath} replace />
                          )
                        }
                      />
                      <Route
                        path="/notifications"
                        element={
                          hasSocial ? (
                            <RequireAuth feature="your notifications">
                              <NotificationsPage />
                            </RequireAuth>
                          ) : (
                            <Navigate to={fallbackPath} replace />
                          )
                        }
                      />
                      <Route
                        path="/bookmarks"
                        element={
                          hasSocial ? (
                            <RequireAuth feature="your bookmarks">
                              <NotificationsPage initialView="saved" />
                            </RequireAuth>
                          ) : (
                            <Navigate to={fallbackPath} replace />
                          )
                        }
                      />
                      <Route
                        path="/bookmarks/feed"
                        element={
                          hasSocial ? (
                            <RequireAuth feature="your bookmarks">
                              <BookmarksPage />
                            </RequireAuth>
                          ) : (
                            <Navigate to={fallbackPath} replace />
                          )
                        }
                      />
                      <Route
                        path="/feeds"
                        element={
                          hasFeeds ? (
                            <RequireAuth feature="your RSS feeds">
                              <FeedsPage />
                            </RequireAuth>
                          ) : (
                            <Navigate
                              to={user && hasSocial ? "/home" : hasExplore ? "/explore" : fallbackPath}
                              replace
                            />
                          )
                        }
                      />

                      {/* Package browser (unscoped & @scope/name) */}
                      <Route
                        path="/packages"
                        element={hasPackages ? <LibraryListPage /> : <Navigate to="/login" replace />}
                      />
                      <Route
                        path="/packages/:name"
                        element={hasPackages ? <LibraryVersionPage /> : <Navigate to="/login" replace />}
                      />
                      <Route
                        path="/packages/:first/:second"
                        element={hasPackages ? <PackageDetailPage /> : <Navigate to="/login" replace />}
                      />
                      <Route
                        path="/packages/:scope/:name/:version"
                        element={hasPackages ? <PackageDetailPage /> : <Navigate to="/login" replace />}
                      />
                      <Route
                        path="/packages/:name/:version/classes/:className"
                        element={hasPackages ? <PackageDetailPage /> : <Navigate to="/login" replace />}
                      />
                      <Route
                        path="/packages/:scope/:name/:version/classes/:className"
                        element={hasPackages ? <PackageDetailPage /> : <Navigate to="/login" replace />}
                      />

                      {/* Studio */}
                      <Route path="/studio" element={hasIde ? <IdeWorkspacePage /> : <IdeFallbackNavigate />} />
                      <Route
                        path="/studio/:templateId"
                        element={hasIde ? <IdeWorkspacePage /> : <IdeFallbackNavigate />}
                      />

                      {/* Repositories */}
                      <Route
                        path="/repos"
                        element={hasRepos ? <RepositoryListPage /> : <Navigate to="/packages" replace />}
                      />
                      <Route
                        path="/repos/:provider/:namespace/:project/studio"
                        element={hasRepos && hasIde ? <IdeWorkspacePage /> : <IdeFallbackNavigate />}
                      />
                      <Route
                        path="/repos/:provider/:namespace/:project/*"
                        element={hasRepos ? <WorkspacePage /> : <Navigate to="/packages" replace />}
                      />

                      {/* Scholarly Reference Manager & Source URN Resolver */}
                      <Route
                        path="/references"
                        element={hasReferences ? <ReferencesPage /> : <Navigate to="/packages" replace />}
                      />
                      <Route
                        path="/sources/:identifier"
                        element={hasReferences ? <SourceDetailPage /> : <Navigate to="/packages" replace />}
                      />
                      <Route
                        path="/sources/*"
                        element={hasReferences ? <SourceDetailPage /> : <Navigate to="/packages" replace />}
                      />

                      {/* Cloud Jobs & HPC Queue */}
                      <Route
                        path="/jobs"
                        element={hasCae ? <ScriptsListPage /> : <Navigate to="/packages" replace />}
                      />
                      <Route
                        path="/jobs/templates/:id"
                        element={hasCae ? <TemplateDetailPage /> : <Navigate to="/packages" replace />}
                      />
                      <Route
                        path="/jobs/:id"
                        element={hasCae ? <ScriptDetailPage /> : <Navigate to="/packages" replace />}
                      />
                      <Route
                        path="/hpc/sweeps"
                        element={hasCae ? <PolyglotSweepsPage /> : <Navigate to="/packages" replace />}
                      />

                      {/* Instance Administration */}
                      <Route
                        path="/admin/*"
                        element={
                          <AdminRoute>
                            <AdminPage />
                          </AdminRoute>
                        }
                      />

                      <Route
                        path="/settings"
                        element={
                          <RequireAuth feature="your settings">
                            <SettingsPage />
                          </RequireAuth>
                        }
                      />
                      <Route
                        path="/settings/profile"
                        element={
                          <RequireAuth feature="your profile settings">
                            <EditProfilePage />
                          </RequireAuth>
                        }
                      />
                      <Route
                        path="/settings/:tab"
                        element={
                          <RequireAuth feature="your settings">
                            <SettingsPage />
                          </RequireAuth>
                        }
                      />
                      <Route
                        path="/posts/:id"
                        element={hasSocial ? <PostDetailPage /> : <Navigate to={fallbackPath} replace />}
                      />

                      {/* Canonical user profile, org container, and space routes with '@' guard */}
                      <Route
                        path="/:username"
                        element={
                          <UserRootRouteGuard
                            element={hasSocial ? <ProfilePage /> : <Navigate to={fallbackPath} replace />}
                          />
                        }
                      />
                      <Route
                        path="/:username/about"
                        element={
                          <UserRootRouteGuard
                            element={hasSocial ? <AboutAccountPage /> : <Navigate to={fallbackPath} replace />}
                          />
                        }
                      />
                      <Route
                        path="/:username/status/:id"
                        element={
                          <UserRootRouteGuard
                            element={hasSocial ? <PostDetailPage /> : <Navigate to={fallbackPath} replace />}
                          />
                        }
                      />
                      <Route
                        path="/:username/status/:id/activity"
                        element={
                          <UserRootRouteGuard
                            element={hasSocial ? <PostActivityPage /> : <Navigate to={fallbackPath} replace />}
                          />
                        }
                      />
                      <Route
                        path="/:username/followers"
                        element={
                          <UserRootRouteGuard
                            element={hasSocial ? <FollowersPage /> : <Navigate to={fallbackPath} replace />}
                          />
                        }
                      />
                      <Route
                        path="/:username/following"
                        element={
                          <UserRootRouteGuard
                            element={hasSocial ? <FollowingPage /> : <Navigate to={fallbackPath} replace />}
                          />
                        }
                      />
                      <Route
                        path="/:namespace/:spaceSlug"
                        element={
                          <UserRootRouteGuard
                            element={
                              hasSpaces || hasSocial ? <NamespaceItemPage /> : <Navigate to={fallbackPath} replace />
                            }
                          />
                        }
                      />
                      <Route
                        path="/:namespace/:spaceSlug/:version"
                        element={
                          hasPackages ? (
                            <UserRootRouteGuard element={<PackageDetailPage />} />
                          ) : (
                            <Navigate to="/login" replace />
                          )
                        }
                      />
                      <Route
                        path="/:namespace/:spaceSlug/:version/classes/:className"
                        element={
                          hasPackages ? (
                            <UserRootRouteGuard element={<PackageDetailPage />} />
                          ) : (
                            <Navigate to="/login" replace />
                          )
                        }
                      />
                      <Route path="*" element={<NotFoundPage />} />
                    </Route>
                  </Routes>
                </WebEditorHostBridge>
              </Suspense>
            </ErrorBoundary>
          </BrowserRouter>
        </ToastProvider>
      </BaseStyles>
    </ThemeProvider>
  );
}

/**
 * Top-level application wrapper providing theme, authentication, feature flag,
 * and modeling preference contexts around {@link App}.
 */
function AppWithTheme() {
  return (
    <ThemeContextProvider>
      <InstanceBrandingProvider>
        <CapabilitiesProvider>
          <AuthProvider>
            <FeatureFlagProvider>
              <ModelingPreferencesProvider>
                <App />
              </ModelingPreferencesProvider>
            </FeatureFlagProvider>
          </AuthProvider>
        </CapabilitiesProvider>
      </InstanceBrandingProvider>
    </ThemeContextProvider>
  );
}

export default AppWithTheme;
