// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildGenericSchematicSvg,
  CURATED_PACKAGES,
  DOMAIN_FILTERS,
  GALLERY_COMPONENTS,
  inferDomainForFqn,
  type EngineeringDomainId,
  type GalleryComponentItem,
  type PackageComponentSummary,
  type RegistryPackage,
} from "@modelscript/rotunda/componentGalleryCatalog";
import {
  CheckIcon,
  CodeIcon,
  CopyIcon,
  DownloadIcon,
  FileZipIcon,
  GlobeIcon,
  PackageIcon,
  SearchIcon,
  SyncIcon,
  TrashIcon,
  UploadIcon,
  VerifiedIcon,
  XIcon,
} from "@primer/octicons-react";
import { Button, IconButton, SegmentedControl, useTheme } from "@primer/react";
import DOMPurify from "dompurify";
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDropzone } from "react-dropzone";
import { useEditorToast as useToast } from "../host";
import { useFocusTrap } from "./hooks/useFocusTrap";
import { startPlacement } from "./placement";
import { publishCstWorkerForeignSymbols } from "./util/cst-edit-client";
import type { Translations } from "./util/i18n";
import {
  getClassIcons,
  getComponentCatalog,
  getMountedLibraries,
  globalClassIconCache,
  installDependency,
  searchClasses,
  setActiveStandard,
  uninstallDependency,
  type CatalogComponentInfo,
  type MountedLibraryEntry,
} from "./util/lsp-bridge";
import {
  fetchRegistryComponentIcon,
  fetchRegistryPackagesList,
  mergeLocalAndStreamedComponents,
  streamRegistryComponents,
} from "./util/registry-stream";
import { invertSvgColors, normalizeSvgForIcon } from "./util/x6";

export { CURATED_PACKAGES as CURATED_STDLIB_PACKAGES };
export type { PackageComponentSummary, RegistryPackage };

type HubViewMode = "components" | "libraries" | "import";

const COMPONENT_PAGE_SIZE = 72;

function extractSubpackageGroup(fqn: string): string | null {
  const parts = fqn.split(".");
  if (parts.length < 3) return null;
  if (parts[0] === "Modelica" && parts.length >= 4) {
    return `${parts[1]} · ${parts[2]}`;
  }
  return `${parts[0]} · ${parts[1]}`;
}

function catalogEntryToGalleryItem(entry: CatalogComponentInfo, mountedVer?: string): GalleryComponentItem {
  const domain = inferDomainForFqn(entry.fqn, entry.language);
  const parts = entry.fqn.split(".");
  const subPath = parts.length > 2 ? parts.slice(1, -1).join(" · ") : entry.packageName;
  const baseIdent = entry.name.replace(/[^A-Za-z0-9_]/g, "") || "comp";
  const instIdent = `${baseIdent.charAt(0).toLowerCase()}${baseIdent.slice(1)}1`;
  return {
    id: `cat:${entry.fqn}`,
    shortName: entry.name,
    fqn: entry.fqn,
    kind: entry.kind || "model",
    category: domain,
    packageName: entry.packageName,
    packageVersion: mountedVer || (entry.packageName === "Modelica" ? "4.1.0" : "1.0.0"),
    summary: entry.description || `${subPath} (${entry.kind || "model"})`,
    portsAndParams: parts.length > 2 ? parts.slice(0, -1).join(".") : `${entry.kind} · ${entry.packageName}`,
    declarationSnippet: `${entry.fqn} ${instIdent};`,
    keywords: [entry.name.toLowerCase(), entry.fqn.toLowerCase(), subPath.toLowerCase()],
    schematicSvg: buildGenericSchematicSvg(entry.name, entry.kind || "model", domain),
  };
}

export interface AddLibraryModalProps {
  isOpen: boolean;
  onDismiss: () => void;
  onAddLibrary: (item: File | string, type: "file" | "url") => void | Promise<void>;
  onInstallPackage?: ((packageName: string, version: string) => Promise<void>) | undefined;
  onUninstallPackage?: ((packageName: string) => Promise<void>) | undefined;
  onPlaceComponent?: ((snippet: string, className?: string) => void) | undefined;
  translations: Translations;
  documentUri?: string | undefined;
  dialect?: string | undefined;
  colorMode?: "dark" | "light" | undefined;
  initialViewMode?: HubViewMode | undefined;
}

function formatCompactCount(count?: number): string {
  if (!count) return "";
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  return String(count);
}

function formatSize(bytes?: number): string {
  if (!bytes) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function setComponentDragPreview(e: React.DragEvent, _svgMarkup: string, _shortName: string, _isDark: boolean): void {
  if (typeof document === "undefined") return;
  // Suppress the browser's cursor drag snapshot so only the canvas placement placeholder icon is shown.
  const blank = document.createElement("canvas");
  blank.width = 1;
  blank.height = 1;
  blank.style.position = "fixed";
  blank.style.top = "-10px";
  blank.style.left = "-10px";
  blank.style.pointerEvents = "none";
  document.body.appendChild(blank);
  try {
    e.dataTransfer.setDragImage(blank, 0, 0);
  } catch {
    // ignore unsupported environments
  }
  setTimeout(() => {
    if (blank.parentNode) blank.parentNode.removeChild(blank);
  }, 0);
}

/**
 * Renders a crisp engineering schematic SVG for a component card.
 * Uses batch-hydrated official LSP/MSL `Icon(...)` SVGs from `globalClassIconCache`
 * and falls back seamlessly to the curated schematic vector symbol.
 */
const SchematicPreview: React.FC<{
  fqn: string;
  cachedSvg: string | null;
  fallbackSvg: string;
  isDark: boolean;
}> = React.memo(function SchematicPreview({ fqn, cachedSvg, fallbackSvg, isDark }) {
  const activeSvg = cachedSvg ?? globalClassIconCache.get(fqn) ?? null;

  const sanitizedHtml = useMemo(() => {
    if (activeSvg && activeSvg.includes("<svg")) {
      const adapted = normalizeSvgForIcon(
        invertSvgColors(activeSvg, {
          isDark,
          targetBg: "#1e1e22",
          context: "icon",
          iconSizePx: 52,
        }),
      );
      return DOMPurify.sanitize(adapted, { USE_PROFILES: { svg: true, svgFilters: true } });
    }
    return DOMPurify.sanitize(fallbackSvg, { USE_PROFILES: { svg: true, svgFilters: true } });
  }, [activeSvg, fallbackSvg, isDark]);

  const isUsingLiveMsl = Boolean(activeSvg && activeSvg.includes("<svg"));

  return (
    <div
      style={{
        width: isUsingLiveMsl ? 52 : 76,
        height: isUsingLiveMsl ? 52 : 50,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: isDark ? "#e6edf3" : "#1e293b",
        overflow: "hidden",
      }}
      className={isUsingLiveMsl ? "modelica-icon" : undefined}
      dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
    />
  );
});

const DomainGlyph: React.FC<{ svgInner: string; size?: number }> = ({ svgInner, size = 14 }) => {
  const sanitizedInner = useMemo(() => {
    if (!svgInner) return "";
    return DOMPurify.sanitize(`<svg viewBox="0 0 16 16">${svgInner}</svg>`, {
      USE_PROFILES: { svg: true, svgFilters: true },
    }).replace(/^<svg[^>]*>|<\/svg>$/gi, "");
  }, [svgInner]);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      style={{ flexShrink: 0, display: "block" }}
      dangerouslySetInnerHTML={{ __html: sanitizedInner }}
    />
  );
};

const AddLibraryModal: React.FC<AddLibraryModalProps> = ({
  isOpen,
  onDismiss,
  onAddLibrary,
  onInstallPackage,
  onUninstallPackage,
  onPlaceComponent,
  colorMode: propColorMode,
  initialViewMode = "components",
}) => {
  const toast = useToast();
  const { colorMode: themeMode, resolvedColorMode } = useTheme();
  const isDark =
    propColorMode === "dark" ||
    (!propColorMode &&
      (themeMode === "dark" || themeMode === "night" || resolvedColorMode === "dark" || resolvedColorMode === "night"));

  const [viewMode, setViewMode] = useState<HubViewMode>(initialViewMode);

  useEffect(() => {
    if (isOpen) {
      setViewMode(initialViewMode);
    }
  }, [isOpen, initialViewMode]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDomain, setSelectedDomain] = useState<EngineeringDomainId>("all");
  const [packageFilter, setPackageFilter] = useState<string | null>(null);
  const [subpackageFilter, setSubpackageFilter] = useState<string | null>(null);
  const [mountedOnlyFilter, setMountedOnlyFilter] = useState(false);
  const [installedOnlyLibraries, setInstalledOnlyLibraries] = useState(false);
  const [sortBy, setSortBy] = useState<"popular" | "name">("popular");
  const [visibleCount, setVisibleCount] = useState<number>(COMPONENT_PAGE_SIZE);
  const [iconRev, setIconRev] = useState(0);

  // Authoritative mounted packages, local LSP fallback catalog & live Editor registry stream
  const [mountedMap, setMountedMap] = useState<Map<string, MountedLibraryEntry>>(new Map());
  const [catalogEntries, setCatalogEntries] = useState<CatalogComponentInfo[]>([]);
  const [remotePackages, setRemotePackages] = useState<RegistryPackage[]>([]);
  const [liveClassMatches, setLiveClassMatches] = useState<GalleryComponentItem[]>([]);
  const [isSearchingLive, setIsSearchingLive] = useState(false);

  // Live ModelScript Package Registry component stream state
  const [streamedRegistryItems, setStreamedRegistryItems] = useState<GalleryComponentItem[]>([]);
  const [registryTotal, setRegistryTotal] = useState<number | null>(null);
  const [registryHasMore, setRegistryHasMore] = useState(false);
  const [registryOffset, setRegistryOffset] = useState(0);
  const [isStreamingRegistry, setIsStreamingRegistry] = useState(false);
  const [registryDepsMap, setRegistryDepsMap] = useState<Record<string, Record<string, string>>>({});
  const [registrySubpackages, setRegistrySubpackages] = useState<Array<{ label: string; count: number }>>([]);
  const loadingNextPageRef = useRef(false);

  // Per-package selected version & active install/uninstall state
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>({});
  const [busyPackage, setBusyPackage] = useState<string | null>(null);
  const [busyComponentId, setBusyComponentId] = useState<string | null>(null);
  const [inspectedComponent, setInspectedComponent] = useState<GalleryComponentItem | null>(null);

  // Import state
  const [importUrl, setImportUrl] = useState("");
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const attemptedIconFqnsRef = useRef<Set<string>>(new Set());

  useFocusTrap({
    isOpen,
    containerRef: dialogRef,
    onEscape: () => {
      if (inspectedComponent) {
        setInspectedComponent(null);
      } else {
        onDismiss();
      }
    },
    initialFocusRef: searchInputRef,
  });

  const syncMountedState = useCallback(async (): Promise<number> => {
    const [res, catalog] = await Promise.all([getMountedLibraries(), getComponentCatalog()]);
    const next = new Map<string, MountedLibraryEntry>();
    for (const item of res.mounted) {
      next.set(item.name.toLowerCase(), item);
    }
    setMountedMap(next);
    if (catalog.length > 0) {
      setCatalogEntries(catalog);
    }
    return catalog.length;
  }, []);

  // Refresh mounted libraries, full MSL/workspace component catalog & remote packages when modal opens
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const pkgAbort = new AbortController();

    void syncMountedState().then((count) => {
      // If LSP worker was still booting on initial cold open, retry once it finishes initializing
      if (!cancelled && count === 0) {
        retryTimer = setTimeout(() => {
          if (!cancelled) {
            void syncMountedState();
          }
        }, 650);
      }
    });
    setTimeout(() => searchInputRef.current?.focus(), 40);

    fetchRegistryPackagesList(60, pkgAbort.signal)
      .then((pkgs) => {
        if (!cancelled && pkgs.length > 0) {
          setRemotePackages(pkgs);
        }
      })
      .catch(() => {
        // Offline / standalone mode uses curated catalog seamlessly
      });

    return () => {
      cancelled = true;
      pkgAbort.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [isOpen, syncMountedState]);

  // Stream components live from the ModelScript Package Registry (/api/v1/components) when modal opens or filters change
  useEffect(() => {
    if (!isOpen || viewMode !== "components" || mountedOnlyFilter) {
      if (mountedOnlyFilter) {
        setRegistryHasMore(false);
        setIsStreamingRegistry(false);
      }
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const delay = searchQuery.trim().length > 0 ? 120 : 0;

    setIsStreamingRegistry(true);
    const timer = setTimeout(() => {
      streamRegistryComponents(
        {
          q: searchQuery,
          domain: selectedDomain,
          packageName: packageFilter,
          subpackage: subpackageFilter,
          limit: COMPONENT_PAGE_SIZE,
          offset: 0,
          includeSvg: true,
        },
        controller.signal,
      )
        .then((res) => {
          if (cancelled) return;
          if (res.fromRegistry) {
            setStreamedRegistryItems(res.items);
            setRegistryTotal(res.total);
            setRegistryHasMore(res.hasMore);
            setRegistryOffset(res.items.length);
            if (Object.keys(res.packageDependencies).length > 0) {
              setRegistryDepsMap((prev) => ({ ...prev, ...res.packageDependencies }));
            }
            setRegistrySubpackages(
              res.availableSubpackages.map((s) => ({
                label: s.id.replace(/\./g, " · "),
                count: s.count,
              })),
            );
            if (res.items.length > 0) {
              setIconRev((r) => r + 1);
            }
          } else {
            setRegistryTotal(null);
            setRegistryHasMore(false);
          }
          setIsStreamingRegistry(false);
        })
        .catch(() => {
          if (!cancelled) {
            setIsStreamingRegistry(false);
          }
        });
    }, delay);

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [isOpen, viewMode, mountedOnlyFilter, searchQuery, selectedDomain, packageFilter, subpackageFilter]);

  const loadMoreRegistryItems = useCallback(() => {
    if (mountedOnlyFilter || !registryHasMore || loadingNextPageRef.current) return;
    loadingNextPageRef.current = true;
    setIsStreamingRegistry(true);
    void streamRegistryComponents({
      q: searchQuery,
      domain: selectedDomain,
      packageName: packageFilter,
      subpackage: subpackageFilter,
      limit: COMPONENT_PAGE_SIZE,
      offset: registryOffset,
      includeSvg: true,
    })
      .then((res) => {
        if (res.fromRegistry && res.items.length > 0) {
          setStreamedRegistryItems((prev) => mergeLocalAndStreamedComponents(prev, res.items));
          setRegistryOffset((prev) => prev + res.items.length);
          setRegistryHasMore(res.hasMore);
          setRegistryTotal(res.total);
          if (Object.keys(res.packageDependencies).length > 0) {
            setRegistryDepsMap((prev) => ({ ...prev, ...res.packageDependencies }));
          }
          setIconRev((r) => r + 1);
        } else {
          setRegistryHasMore(false);
        }
      })
      .finally(() => {
        loadingNextPageRef.current = false;
        setIsStreamingRegistry(false);
      });
  }, [
    mountedOnlyFilter,
    registryHasMore,
    registryOffset,
    searchQuery,
    selectedDomain,
    packageFilter,
    subpackageFilter,
  ]);

  // Reset subpackage filter when top-level domain or package filter changes
  useEffect(() => {
    setSubpackageFilter(null);
  }, [selectedDomain, packageFilter]);

  // Reset progressive render window & scroll position when filters or query change
  useEffect(() => {
    setVisibleCount(COMPONENT_PAGE_SIZE);
    if (scrollViewportRef.current) {
      scrollViewportRef.current.scrollTop = 0;
    }
  }, [searchQuery, selectedDomain, packageFilter, subpackageFilter, mountedOnlyFilter, viewMode]);

  // Escape handling is provided by useFocusTrap above

  // Live workspace class search fusion when user types >= 2 chars
  useEffect(() => {
    const q = searchQuery.trim();
    if (!isOpen || q.length < 2) {
      setLiveClassMatches([]);
      setIsSearchingLive(false);
      return;
    }

    let cancelled = false;
    setIsSearchingLive(true);
    const timer = setTimeout(() => {
      searchClasses(q, 60)
        .then((res) => {
          if (cancelled) return;
          const dynamicItems: GalleryComponentItem[] = [];
          for (const node of res.results) {
            const fqn = node.compositeName || node.name;
            if (!fqn || fqn.startsWith("__LIB__:")) continue;
            const kind = (node.classKind || "class").toLowerCase();
            if (kind === "package") continue;
            const rootPkg = fqn.split(".")[0] || "Workspace";
            const nodeLang = (node as { language?: string | undefined }).language;
            const domain = inferDomainForFqn(fqn, nodeLang);
            const mountedVer = mountedMap.get(rootPkg.toLowerCase())?.version || "1.0.0";
            if (node.iconSvg && node.iconSvg.includes("<svg")) {
              globalClassIconCache.set(fqn, node.iconSvg);
            }
            dynamicItems.push({
              id: `live:${fqn}`,
              shortName: node.name,
              fqn,
              kind,
              category: domain,
              packageName: rootPkg,
              packageVersion: mountedVer,
              summary: `${fqn}`,
              portsAndParams: `${kind} · ${rootPkg}`,
              declarationSnippet: `${fqn} ${node.name.charAt(0).toLowerCase()}${node.name.slice(1)}1;`,
              keywords: [node.name.toLowerCase(), fqn.toLowerCase()],
              schematicSvg: node.iconSvg || buildGenericSchematicSvg(node.name, kind, domain),
            });
            if (dynamicItems.length >= 40) break;
          }
          setLiveClassMatches(dynamicItems);
          setIsSearchingLive(false);
        })
        .catch(() => {
          if (!cancelled) {
            setLiveClassMatches([]);
            setIsSearchingLive(false);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, searchQuery, mountedMap]);

  // Unified merged package list (curated + any extra remote packages + any custom mounted packages)
  const allPackages = useMemo<RegistryPackage[]>(() => {
    const merged = new Map<string, RegistryPackage>();
    for (const pkg of CURATED_PACKAGES) {
      merged.set(pkg.name.toLowerCase(), pkg);
    }
    for (const remote of remotePackages) {
      const key = remote.name.toLowerCase();
      const existing = merged.get(key);
      if (existing) {
        const vers = Array.from(
          new Set([...(existing.versions || [existing.version]), ...(remote.versions || [remote.version])]),
        );
        merged.set(key, {
          ...existing,
          versions: vers,
          downloads: Math.max(existing.downloads ?? 0, remote.downloads ?? 0),
        });
      } else {
        merged.set(key, {
          ...remote,
          domain: remote.domain || inferDomainForFqn(remote.name, remote.language),
          versions: remote.versions?.length ? remote.versions : [remote.version || "1.0.0"],
        });
      }
    }
    for (const m of mountedMap.values()) {
      if (m.name === "Complex" || m.name === "ModelicaServices") continue;
      const key = m.name.toLowerCase();
      if (!merged.has(key)) {
        merged.set(key, {
          name: m.name,
          version: m.version,
          versions: [m.version],
          description: m.description || `Mounted workspace library (${m.language || "Modelica"})`,
          domain: inferDomainForFqn(m.name, m.language),
          language: m.language || "Modelica",
          verified: false,
        });
      }
    }
    return Array.from(merged.values());
  }, [remotePackages, mountedMap]);

  // Full merged Component Gallery (curated + pre-baked MSL & mounted workspace + live streamed Editor registry components)
  const allGalleryComponents = useMemo<GalleryComponentItem[]>(() => {
    const seen = new Set<string>();
    const out: GalleryComponentItem[] = [];
    for (const item of GALLERY_COMPONENTS) {
      seen.add(item.fqn.toLowerCase());
      out.push(item);
    }
    for (const entry of catalogEntries) {
      const key = entry.fqn.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const mountedVer = mountedMap.get(entry.packageName.toLowerCase())?.version;
      out.push(catalogEntryToGalleryItem(entry, mountedVer));
    }
    if (mountedOnlyFilter || streamedRegistryItems.length === 0) {
      return out;
    }
    return mergeLocalAndStreamedComponents(out, streamedRegistryItems);
  }, [catalogEntries, mountedMap, mountedOnlyFilter, streamedRegistryItems]);

  // Domain + package + search filtered components (before subpackage quick-pill refinement)
  const baseFilteredComponents = useMemo<GalleryComponentItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    let combined = allGalleryComponents;
    if (q.length >= 2 && liveClassMatches.length > 0) {
      const seen = new Set(allGalleryComponents.map((c) => c.fqn.toLowerCase()));
      const extras = liveClassMatches.filter((m) => !seen.has(m.fqn.toLowerCase()));
      if (extras.length > 0) {
        combined = [...allGalleryComponents, ...extras];
      }
    }

    return combined.filter((item) => {
      if (selectedDomain !== "all" && item.category !== selectedDomain) return false;
      if (packageFilter && item.packageName.toLowerCase() !== packageFilter.toLowerCase()) return false;
      if (mountedOnlyFilter && !mountedMap.has(item.packageName.toLowerCase())) return false;
      if (!q) return true;

      return (
        item.shortName.toLowerCase().includes(q) ||
        item.fqn.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        item.packageName.toLowerCase().includes(q) ||
        item.portsAndParams.toLowerCase().includes(q) ||
        item.keywords.some((kw) => kw.includes(q))
      );
    });
  }, [
    allGalleryComponents,
    searchQuery,
    selectedDomain,
    packageFilter,
    mountedOnlyFilter,
    mountedMap,
    liveClassMatches,
  ]);

  // Top subpackage pills when exploring a domain or package (e.g. "Electrical · Analog", "Blocks · Continuous")
  const availableSubpackages = useMemo<Array<{ label: string; count: number }>>(() => {
    if (selectedDomain === "all" && !packageFilter) return [];
    const counts = new Map<string, number>();
    for (const item of baseFilteredComponents) {
      const grp = extractSubpackageGroup(item.fqn);
      if (grp) {
        counts.set(grp, (counts.get(grp) ?? 0) + 1);
      }
    }
    if (!mountedOnlyFilter && registrySubpackages.length > 0) {
      for (const regSub of registrySubpackages) {
        const cur = counts.get(regSub.label) ?? 0;
        if (regSub.count > cur) {
          counts.set(regSub.label, regSub.count);
        }
      }
    }
    return Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
  }, [baseFilteredComponents, selectedDomain, packageFilter, mountedOnlyFilter, registrySubpackages]);

  // Final filtered Component Gallery items
  const filteredComponents = useMemo<GalleryComponentItem[]>(() => {
    if (!subpackageFilter) return baseFilteredComponents;
    return baseFilteredComponents.filter((item) => extractSubpackageGroup(item.fqn) === subpackageFilter);
  }, [baseFilteredComponents, subpackageFilter]);

  // Progressive visible slice for 60fps scrolling + batched official MSL & ModelScript Package Registry SVG hydration
  const visibleComponents = useMemo<GalleryComponentItem[]>(
    () => filteredComponents.slice(0, visibleCount),
    [filteredComponents, visibleCount],
  );

  useEffect(() => {
    if (!isOpen || viewMode !== "components" || visibleComponents.length === 0) return;
    const missingLocal: string[] = [];
    const missingRemote: GalleryComponentItem[] = [];
    for (const comp of visibleComponents) {
      if (globalClassIconCache.has(comp.fqn)) continue;
      if (attemptedIconFqnsRef.current.has(comp.fqn)) continue;
      const canFetchLocal = comp.packageName === "Modelica" || mountedMap.has(comp.packageName.toLowerCase());
      if (canFetchLocal) {
        attemptedIconFqnsRef.current.add(comp.fqn);
        missingLocal.push(comp.fqn);
      } else if (missingRemote.length < 16) {
        attemptedIconFqnsRef.current.add(comp.fqn);
        missingRemote.push(comp);
      }
    }
    if (missingLocal.length === 0 && missingRemote.length === 0) return;

    let cancelled = false;
    const remoteAbort = new AbortController();

    if (missingLocal.length > 0) {
      void getClassIcons(missingLocal.slice(0, 80)).then((icons) => {
        if (cancelled) return;
        if (Object.keys(icons).length > 0) {
          setIconRev((r) => r + 1);
        }
      });
    }

    if (missingRemote.length > 0) {
      void Promise.all(
        missingRemote.map((comp) =>
          fetchRegistryComponentIcon(comp.packageName, comp.packageVersion, comp.fqn, remoteAbort.signal),
        ),
      ).then((results) => {
        if (cancelled) return;
        if (results.some((svg) => svg !== null)) {
          setIconRev((r) => r + 1);
        }
      });
    }

    return () => {
      cancelled = true;
      remoteAbort.abort();
    };
  }, [isOpen, viewMode, visibleComponents, mountedMap]);

  // Pre-computed component counts per package for the Libraries tab
  const packageComponentCounts = useMemo<Map<string, number>>(() => {
    const counts = new Map<string, number>();
    for (const comp of allGalleryComponents) {
      const key = comp.packageName.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [allGalleryComponents]);

  // Filtered Editor Library cards (matches library name, description, language, AND its component names!)
  const filteredPackages = useMemo<RegistryPackage[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const matchingPkgFromComponents = new Set<string>();
    if (q) {
      for (const comp of allGalleryComponents) {
        if (
          comp.shortName.toLowerCase().includes(q) ||
          comp.fqn.toLowerCase().includes(q) ||
          comp.keywords.some((kw) => kw.includes(q))
        ) {
          matchingPkgFromComponents.add(comp.packageName.toLowerCase());
        }
      }
    }

    const list = allPackages.filter((pkg) => {
      if (selectedDomain !== "all" && pkg.domain && pkg.domain !== selectedDomain) return false;
      const isMounted = mountedMap.has(pkg.name.toLowerCase());
      if (installedOnlyLibraries && !isMounted) return false;
      if (!q) return true;
      return (
        pkg.name.toLowerCase().includes(q) ||
        (pkg.description || "").toLowerCase().includes(q) ||
        (pkg.language || "").toLowerCase().includes(q) ||
        matchingPkgFromComponents.has(pkg.name.toLowerCase())
      );
    });

    list.sort((a, b) => {
      if (sortBy === "name") return a.name.localeCompare(b.name);
      return (b.downloads ?? 0) - (a.downloads ?? 0);
    });
    return list;
  }, [allPackages, allGalleryComponents, searchQuery, selectedDomain, installedOnlyLibraries, mountedMap, sortBy]);

  // Install package (with automatic peer-dependency install & version bump per user preference)
  const executeInstallPackage = useCallback(
    async (pkgName: string, requestedVer?: string, silentToast = false): Promise<boolean> => {
      const pkgMeta = allPackages.find((p) => p.name.toLowerCase() === pkgName.toLowerCase());
      const targetVersion =
        requestedVer || selectedVersions[pkgName] || pkgMeta?.versions?.[0] || pkgMeta?.version || "1.0.0";
      const deps = pkgMeta?.dependencies ?? registryDepsMap[pkgName];

      const compareVer = (a: string, b: string): number => {
        const pa = a
          .replace(/^[^\d]*/, "")
          .split(".")
          .map((n) => Number.parseInt(n, 10) || 0);
        const pb = b
          .replace(/^[^\d]*/, "")
          .split(".")
          .map((n) => Number.parseInt(n, 10) || 0);
        for (let i = 0; i < 3; i++) {
          const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
          if (diff !== 0) return diff;
        }
        return 0;
      };

      setBusyPackage(pkgName);
      try {
        // Automatic peer-dependency install or version bump if required
        if (deps) {
          for (const [peerName, range] of Object.entries(deps)) {
            if (peerName === "Complex" || peerName === "ModelicaServices") continue;
            const reqClean = range.replace(/^[>=~^]+/, "").trim();
            if (!reqClean) continue;
            const currentPeer = mountedMap.get(peerName.toLowerCase());
            if (!currentPeer) {
              await installDependency(peerName, reqClean);
              toast.info(`Auto-installed peer '${peerName}@${reqClean}' for '${pkgName}'.`);
            } else if (compareVer(currentPeer.version, reqClean) < 0) {
              await installDependency(peerName, reqClean);
              toast.info(`Auto-bumped '${peerName}' to v${reqClean} for '${pkgName}'.`);
            }
          }
        }

        if (onInstallPackage) {
          await onInstallPackage(pkgName, targetVersion);
        } else {
          await installDependency(pkgName, targetVersion);
        }

        await syncMountedState();
        if (!silentToast) {
          toast.success(`Installed '${pkgName}@${targetVersion}' into Libraries.`);
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`Failed to install '${pkgName}': ${msg}`);
        return false;
      } finally {
        setBusyPackage(null);
      }
    },
    [allPackages, selectedVersions, registryDepsMap, mountedMap, onInstallPackage, syncMountedState, toast],
  );

  const executeUninstallPackage = useCallback(
    async (pkgName: string) => {
      setBusyPackage(pkgName);
      try {
        if (onUninstallPackage) {
          await onUninstallPackage(pkgName);
        } else {
          await uninstallDependency(pkgName);
        }
        await syncMountedState();
        toast.info(`Removed '${pkgName}' from Libraries.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`Failed to remove '${pkgName}': ${msg}`);
      } finally {
        setBusyPackage(null);
      }
    },
    [onUninstallPackage, syncMountedState, toast],
  );

  const executeToggleStandardProfile = useCallback(
    async (pkgName: string, nextActive: boolean) => {
      setBusyPackage(pkgName);
      try {
        await setActiveStandard(pkgName, nextActive);
        await syncMountedState();
        toast.info(`Standard pack '${pkgName}' is now ${nextActive ? "globally active" : "import-scoped"}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`Failed to update standard profile for '${pkgName}': ${msg}`);
      } finally {
        setBusyPackage(null);
      }
    },
    [syncMountedState, toast],
  );

  // Place component (auto-installs parent library if not mounted!)
  const handlePlaceComponent = useCallback(
    async (item: GalleryComponentItem) => {
      const isMounted = mountedMap.has(item.packageName.toLowerCase());
      setBusyComponentId(item.id);
      try {
        if (!isMounted) {
          const ok = await executeInstallPackage(item.packageName, item.packageVersion, true);
          if (!ok) return;
          toast.info(`Auto-installed '${item.packageName}@${item.packageVersion}' for '${item.shortName}'.`);
        }

        const cachedSvg = globalClassIconCache.get(item.fqn) || item.schematicSvg;
        if (onPlaceComponent) {
          onPlaceComponent(item.declarationSnippet, item.fqn);
          toast.success(`Added '${item.shortName}' to model.`);
        } else {
          startPlacement({
            className: item.fqn,
            classKind: item.kind,
            iconSvg: cachedSvg,
          });
          toast.info(`Click on the schematic canvas to place '${item.shortName}'.`);
        }
        onDismiss();
      } finally {
        setBusyComponentId(null);
      }
    },
    [mountedMap, executeInstallPackage, onPlaceComponent, onDismiss, toast],
  );

  // Drag component directly onto schematic canvas (auto-installs parent library if needed)
  const handleComponentDragStart = useCallback(
    (e: React.DragEvent, item: GalleryComponentItem) => {
      const iconSvg = globalClassIconCache.get(item.fqn) || item.schematicSvg;
      const inferredLang = item.packageName.toLowerCase().includes("sysml")
        ? "sysml2"
        : item.packageName.toLowerCase().includes("pscad")
          ? "pscad"
          : item.packageName.toLowerCase().includes("psse")
            ? "psse"
            : "modelica";
      if (inferredLang !== "pscad") {
        publishCstWorkerForeignSymbols({
          [item.fqn]: {
            cleanName: item.fqn,
            shortName: item.shortName,
            sourceLanguage: inferredLang,
            explicitLanguage: inferredLang,
            params: [],
          },
        });
      }
      const payload = {
        className: item.fqn,
        classKind: item.kind,
        iconSvg,
      };
      e.dataTransfer.setData("application/json", JSON.stringify(payload));
      e.dataTransfer.setData("text/plain", JSON.stringify(payload));
      e.dataTransfer.setData("application/vnd.modelscript.classname", item.fqn);
      e.dataTransfer.setData("application/vnd.modelscript.iconsvg", iconSvg);
      e.dataTransfer.effectAllowed = "copy";

      setComponentDragPreview(e, iconSvg, item.shortName, isDark);

      if (!mountedMap.has(item.packageName.toLowerCase())) {
        void executeInstallPackage(item.packageName, item.packageVersion, true);
      }

      startPlacement({
        className: item.fqn,
        classKind: item.kind,
        iconSvg,
        isDrag: true,
      });

      // Dismiss modal on next frame so drop lands directly on the schematic canvas
      requestAnimationFrame(() => {
        onDismiss();
      });
    },
    [isDark, mountedMap, executeInstallPackage, onDismiss],
  );

  // Dropzone for Import tab
  const onDropFiles = useCallback(
    async (acceptedFiles: File[]) => {
      const file = acceptedFiles[0];
      if (!file) return;
      setImportError(null);
      setIsImporting(true);
      try {
        await onAddLibrary(file, "file");
        await syncMountedState();
        onDismiss();
      } catch (err) {
        setImportError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsImporting(false);
      }
    },
    [onAddLibrary, syncMountedState, onDismiss],
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: onDropFiles,
    multiple: false,
  });

  const handleImportFromUrl = useCallback(async () => {
    const trimmed = importUrl.trim();
    if (!trimmed) return;
    setImportError(null);
    setIsImporting(true);
    try {
      await onAddLibrary(trimmed, "url");
      await syncMountedState();
      setImportUrl("");
      onDismiss();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsImporting(false);
    }
  }, [importUrl, onAddLibrary, syncMountedState, onDismiss]);

  if (!isOpen || typeof document === "undefined") return null;

  // Clean design tokens (zero Primer overflow bugs)
  const palette = {
    bg: "var(--ms-bg, #ffffff)",
    subtleBg: isDark ? "#121214" : "#f6f8fa",
    cardBg: "var(--ms-bg-elv, #ffffff)",
    cardHoverBg: "var(--ms-bg-soft, #f1f5f9)",
    stageBg: isDark ? "#121214" : "#f8fafc",
    border: "var(--ms-border, rgba(15, 23, 42, 0.12))",
    subtleBorder: "var(--ms-divider, rgba(15, 23, 42, 0.08))",
    fg: "var(--ms-text-1, #0f172a)",
    muted: "var(--ms-text-2, #475569)",
    accent: isDark ? "var(--ms-link, #22d3ee)" : "var(--ms-brand, #0e7490)",
    accentBg: "var(--ms-brand, #0e7490)",
    accentSoft: "var(--ms-brand-soft, rgba(8, 145, 178, 0.12))",
    success: "var(--ms-status-pass-fg, #047857)",
    successSoft: "var(--ms-status-pass-bg, rgba(5, 150, 105, 0.12))",
  };

  const mountedVisibleCount = Array.from(mountedMap.keys()).filter(
    (k) => k !== "complex" && k !== "modelicaservices",
  ).length;

  return createPortal(
    <div
      data-testid="add-library-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10000,
        backgroundColor: isDark ? "rgba(0, 0, 0, 0.68)" : "rgba(15, 23, 42, 0.48)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        boxSizing: "border-box",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{
          width: "100%",
          maxWidth: 1080,
          height: "min(760px, calc(100dvh - 32px))",
          backgroundColor: palette.bg,
          color: palette.fg,
          border: `1px solid ${palette.border}`,
          borderRadius: 16,
          boxShadow: "var(--ms-shadow-pop, 0 24px 64px rgba(15, 23, 42, 0.22))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          outline: "none",
          fontFamily: "var(--ms-font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif)",
        }}
      >
        {/* ── Top Header + Clean 3-Mode Segmented Control ── */}
        <div
          style={{
            padding: "14px 20px",
            borderBottom: `1px solid ${palette.border}`,
            backgroundColor: palette.subtleBg,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 8,
                background: "linear-gradient(135deg, #2563eb 0%, #0891b2 100%)",
                color: "#ffffff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <PackageIcon size={16} />
            </div>
            <div>
              <h2 id={titleId} style={{ margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.2 }}>
                {initialViewMode === "components" ? "Add Component" : "Add Library"}
              </h2>
              <div style={{ fontSize: 11.5, color: palette.muted }}>
                {initialViewMode === "components"
                  ? "Drag or place schematic components"
                  : "Manage Editor packages or import local/remote libraries"}
              </div>
            </div>
          </div>

          {initialViewMode !== "components" && (
            <SegmentedControl
              aria-label="Library hub view mode"
              size="small"
              onChange={(idx) => {
                const modes = ["libraries", "import"] as const;
                const next = modes[idx];
                if (next) setViewMode(next);
              }}
            >
              <SegmentedControl.Button selected={viewMode === "libraries"}>
                {`Libraries (${mountedVisibleCount}/${allPackages.length})`}
              </SegmentedControl.Button>
              <SegmentedControl.Button selected={viewMode === "import"}>Import</SegmentedControl.Button>
            </SegmentedControl>
          )}

          <IconButton
            icon={XIcon}
            aria-label={initialViewMode === "components" ? "Close Add Component" : "Close Add Library"}
            variant="invisible"
            size="small"
            onClick={onDismiss}
          />
        </div>

        {/* ── Search + Domain Filter Toolbar (Components & Libraries views) ── */}
        {viewMode !== "import" && (
          <div
            style={{
              padding: "12px 20px",
              borderBottom: `1px solid ${palette.border}`,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              backgroundColor: palette.bg,
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "0 12px",
                  height: 38,
                  borderRadius: 10,
                  border: `1px solid ${palette.border}`,
                  backgroundColor: palette.subtleBg,
                }}
              >
                <span style={{ color: palette.muted, display: "flex" }}>
                  <SearchIcon size={15} />
                </span>
                {packageFilter && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11.5,
                      fontWeight: 600,
                      padding: "2px 8px",
                      borderRadius: 6,
                      backgroundColor: palette.accentSoft,
                      color: isDark ? "#60a5fa" : "#2563eb",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {packageFilter}
                    <button
                      type="button"
                      onClick={() => setPackageFilter(null)}
                      aria-label="Clear package filter"
                      style={{
                        border: "none",
                        background: "none",
                        color: "inherit",
                        cursor: "pointer",
                        padding: 0,
                        display: "flex",
                      }}
                    >
                      <XIcon size={12} />
                    </button>
                  </span>
                )}
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={
                    viewMode === "components"
                      ? "Search 1,350+ schematic components (resistor, opamp, PID, gear, fluxtube, MOSFET, pump, UR5)..."
                      : "Search Editor libraries by name, domain, language, or included component..."
                  }
                  style={{
                    flex: 1,
                    border: "none",
                    outline: "none",
                    background: "transparent",
                    color: palette.fg,
                    fontSize: 13.5,
                    minWidth: 100,
                  }}
                />
                {(isStreamingRegistry || isSearchingLive) && (
                  <span style={{ fontSize: 11, color: palette.muted, whiteSpace: "nowrap" }}>
                    {isStreamingRegistry ? "Streaming…" : "Indexing…"}
                  </span>
                )}
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchQuery("")}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: palette.muted,
                      cursor: "pointer",
                      display: "flex",
                      padding: 2,
                    }}
                  >
                    <XIcon size={14} />
                  </button>
                )}
              </div>

              {viewMode === "components" ? (
                <button
                  type="button"
                  onClick={() => setMountedOnlyFilter((v) => !v)}
                  style={{
                    height: 38,
                    padding: "0 12px",
                    borderRadius: 10,
                    border: `1px solid ${mountedOnlyFilter ? palette.accent : palette.border}`,
                    backgroundColor: mountedOnlyFilter ? palette.accentSoft : palette.subtleBg,
                    color: mountedOnlyFilter ? (isDark ? "#60a5fa" : "#2563eb") : palette.muted,
                    fontSize: 12,
                    fontWeight: 550,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  {mountedOnlyFilter ? "Mounted only ✓" : "All packages"}
                </button>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    onClick={() => setInstalledOnlyLibraries((v) => !v)}
                    style={{
                      height: 38,
                      padding: "0 12px",
                      borderRadius: 10,
                      border: `1px solid ${installedOnlyLibraries ? palette.success : palette.border}`,
                      backgroundColor: installedOnlyLibraries ? palette.successSoft : palette.subtleBg,
                      color: installedOnlyLibraries ? palette.success : palette.muted,
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Installed ({mountedVisibleCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setSortBy((s) => (s === "popular" ? "name" : "popular"))}
                    style={{
                      height: 38,
                      padding: "0 12px",
                      borderRadius: 10,
                      border: `1px solid ${palette.border}`,
                      backgroundColor: palette.subtleBg,
                      color: palette.fg,
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Sort: {sortBy === "popular" ? "Popular" : "Name A–Z"}
                  </button>
                </div>
              )}
            </div>

            {/* Clean Vector Domain Filter Strip (no emojis, no scroll clutter) */}
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {DOMAIN_FILTERS.map((dom) => {
                const active = selectedDomain === dom.id;
                return (
                  <button
                    key={dom.id}
                    type="button"
                    onClick={() => setSelectedDomain(dom.id)}
                    style={{
                      border: `1px solid ${active ? dom.accent : palette.border}`,
                      backgroundColor: active ? `${dom.accent}1f` : "transparent",
                      color: active ? (isDark ? "#f0f6fc" : dom.accent) : palette.muted,
                      borderRadius: 999,
                      padding: "4px 10px",
                      fontSize: 11.5,
                      fontWeight: active ? 600 : 500,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      cursor: "pointer",
                      transition: "all 0.12s ease",
                    }}
                  >
                    <DomainGlyph svgInner={dom.svgInner} size={13} />
                    <span>{dom.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Subpackage Quick-Filter Pills (when exploring a specific domain or package) */}
            {viewMode === "components" && availableSubpackages.length > 1 && (
              <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                {availableSubpackages.map((grp) => {
                  const active = subpackageFilter === grp.label;
                  return (
                    <button
                      key={grp.label}
                      type="button"
                      onClick={() => setSubpackageFilter(active ? null : grp.label)}
                      style={{
                        border: `1px solid ${active ? palette.accent : palette.subtleBorder}`,
                        backgroundColor: active ? palette.accentSoft : palette.subtleBg,
                        color: active ? (isDark ? "#60a5fa" : "#2563eb") : palette.muted,
                        borderRadius: 6,
                        padding: "2px 8px",
                        fontSize: 11,
                        fontWeight: active ? 600 : 500,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        cursor: "pointer",
                      }}
                    >
                      <span>{grp.label}</span>
                      <span style={{ opacity: 0.72, fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10 }}>
                        {grp.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ── Main Scrollable Viewport ── */}
        <div
          ref={scrollViewportRef}
          onScroll={(e) => {
            if (viewMode !== "components") return;
            const el = e.currentTarget;
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 320) {
              if (visibleCount < filteredComponents.length) {
                setVisibleCount((prev) => prev + COMPONENT_PAGE_SIZE);
              }
              if (
                !mountedOnlyFilter &&
                registryHasMore &&
                visibleCount + COMPONENT_PAGE_SIZE >= filteredComponents.length - 36
              ) {
                loadMoreRegistryItems();
              }
            }
          }}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            padding: "16px 20px",
          }}
        >
          {/* ════════ VIEW 1: VISUAL COMPONENT GALLERY ════════ */}
          {viewMode === "components" && (
            <>
              {filteredComponents.length === 0 ? (
                <div
                  style={{
                    padding: "56px 24px",
                    textAlign: "center",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 10,
                  }}
                >
                  <div style={{ fontSize: 15, fontWeight: 600 }}>No matching schematic components</div>
                  <div style={{ fontSize: 13, color: palette.muted, maxWidth: 420 }}>
                    No components matched &ldquo;{searchQuery || subpackageFilter || selectedDomain}&rdquo;. Try
                    clearing active filters or check Editor Libraries to mount additional domain packages.
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery("");
                        setSelectedDomain("all");
                        setPackageFilter(null);
                        setSubpackageFilter(null);
                        setMountedOnlyFilter(false);
                      }}
                      style={{
                        padding: "7px 14px",
                        borderRadius: 8,
                        border: `1px solid ${palette.border}`,
                        backgroundColor: palette.subtleBg,
                        color: palette.fg,
                        fontSize: 12.5,
                        fontWeight: 550,
                        cursor: "pointer",
                      }}
                    >
                      Reset filters
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode("libraries")}
                      style={{
                        padding: "7px 14px",
                        borderRadius: 8,
                        border: "none",
                        backgroundColor: palette.accent,
                        color: "#ffffff",
                        fontSize: 12.5,
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Browse Editor Libraries
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div
                    data-icon-rev={iconRev}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fill, minmax(215px, 1fr))",
                      gap: 12,
                    }}
                  >
                    {visibleComponents.map((comp) => {
                      const isPkgMounted = mountedMap.has(comp.packageName.toLowerCase());
                      const isBusy = busyComponentId === comp.id;
                      const isSelected = inspectedComponent?.id === comp.id;
                      const cachedSvg = globalClassIconCache.get(comp.fqn) ?? null;

                      return (
                        <div
                          key={comp.id}
                          className="ms-modal-tile"
                          role="button"
                          tabIndex={0}
                          draggable={!isBusy}
                          onDragStart={(e) => handleComponentDragStart(e, comp)}
                          onClick={() => {
                            if (!isBusy) void handlePlaceComponent(comp);
                          }}
                          onKeyDown={(e) => {
                            if ((e.key === "Enter" || e.key === " ") && !isBusy) {
                              e.preventDefault();
                              void handlePlaceComponent(comp);
                            }
                          }}
                          title={`${comp.fqn}\nClick to place or drag onto schematic canvas`}
                          style={{
                            border: `1px solid ${isSelected ? palette.accent : palette.border}`,
                            borderRadius: 12,
                            backgroundColor: palette.cardBg,
                            display: "flex",
                            flexDirection: "column",
                            overflow: "hidden",
                            cursor: isBusy ? "wait" : "pointer",
                            transition: "border-color 0.14s ease, transform 0.14s ease, box-shadow 0.14s ease",
                            boxShadow: isSelected ? `0 0 0 2px ${palette.accentSoft}` : "none",
                          }}
                        >
                          {/* Graphical Schematic Blueprint Stage */}
                          <div
                            style={{
                              height: 82,
                              backgroundColor: palette.stageBg,
                              backgroundImage: isDark
                                ? "radial-gradient(rgba(255,255,255,0.08) 1px, transparent 1px)"
                                : "radial-gradient(rgba(15,23,42,0.08) 1px, transparent 1px)",
                              backgroundSize: "12px 12px",
                              borderBottom: `1px solid ${palette.subtleBorder}`,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              position: "relative",
                              padding: "6px 12px",
                            }}
                          >
                            <SchematicPreview
                              fqn={comp.fqn}
                              cachedSvg={cachedSvg}
                              fallbackSvg={comp.schematicSvg}
                              isDark={isDark}
                            />
                            <span
                              style={{
                                position: "absolute",
                                top: 6,
                                right: 7,
                                fontSize: 9.5,
                                fontWeight: 600,
                                textTransform: "uppercase",
                                letterSpacing: "0.03em",
                                padding: "1px 5px",
                                borderRadius: 4,
                                backgroundColor: isDark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.05)",
                                color: palette.muted,
                                fontFamily: "var(--ms-font-mono, monospace)",
                              }}
                            >
                              {comp.kind}
                            </span>
                          </div>

                          {/* Component Metadata + Place Button */}
                          <div
                            style={{
                              padding: "10px 12px",
                              display: "flex",
                              flexDirection: "column",
                              gap: 5,
                              flex: 1,
                            }}
                          >
                            <div
                              style={{
                                fontSize: 13.5,
                                fontWeight: 650,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {comp.shortName}
                            </div>
                            <div
                              style={{
                                fontSize: 11.5,
                                color: palette.muted,
                                lineHeight: 1.35,
                                display: "-webkit-box",
                                WebkitLineClamp: 2,
                                WebkitBoxOrient: "vertical",
                                overflow: "hidden",
                                minHeight: 31,
                              }}
                            >
                              {comp.summary}
                            </div>
                            <div
                              style={{
                                fontSize: 10.5,
                                color: "var(--fgColor-accent, var(--ms-brand))",
                                fontFamily: "var(--ms-font-mono, monospace)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {comp.portsAndParams}
                            </div>

                            <div
                              style={{
                                marginTop: "auto",
                                paddingTop: 7,
                                borderTop: `1px solid ${palette.subtleBorder}`,
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 6,
                              }}
                            >
                              <span
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 5,
                                  fontSize: 11,
                                  color: palette.muted,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                  minWidth: 0,
                                }}
                                title={
                                  isPkgMounted
                                    ? `${comp.packageName} (mounted)`
                                    : `Pulls in ${comp.packageName} library on place`
                                }
                              >
                                <span
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: "50%",
                                    backgroundColor: isPkgMounted ? palette.success : "#f59e0b",
                                    flexShrink: 0,
                                  }}
                                />
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                                  {isPkgMounted ? comp.packageName : `Pulls ${comp.packageName}`}
                                </span>
                              </span>

                              {isBusy && (
                                <span style={{ fontSize: 11, fontWeight: 600, color: palette.accent, flexShrink: 0 }}>
                                  Adding…
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {(visibleCount < filteredComponents.length || (!mountedOnlyFilter && registryHasMore)) && (
                    <div
                      style={{
                        marginTop: 16,
                        padding: "10px 14px",
                        borderRadius: 10,
                        border: `1px solid ${palette.subtleBorder}`,
                        backgroundColor: palette.subtleBg,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 12,
                        fontSize: 12,
                        color: palette.muted,
                      }}
                    >
                      <span>
                        Showing <strong>{visibleComponents.length.toLocaleString()}</strong> of{" "}
                        <strong>
                          {Math.max(
                            filteredComponents.length,
                            !mountedOnlyFilter && registryTotal !== null ? registryTotal : 0,
                          ).toLocaleString()}
                        </strong>{" "}
                        schematic components
                      </span>
                      <button
                        type="button"
                        disabled={isStreamingRegistry}
                        onClick={() => {
                          setVisibleCount((prev) => prev + COMPONENT_PAGE_SIZE);
                          if (
                            !mountedOnlyFilter &&
                            registryHasMore &&
                            visibleCount + COMPONENT_PAGE_SIZE >= filteredComponents.length - 36
                          ) {
                            loadMoreRegistryItems();
                          }
                        }}
                        style={{
                          padding: "5px 12px",
                          borderRadius: 7,
                          border: `1px solid ${palette.border}`,
                          backgroundColor: palette.cardBg,
                          color: palette.fg,
                          fontSize: 12,
                          fontWeight: 600,
                          cursor: isStreamingRegistry ? "wait" : "pointer",
                        }}
                      >
                        {isStreamingRegistry
                          ? "Streaming…"
                          : `Show more (+${Math.min(
                              COMPONENT_PAGE_SIZE,
                              Math.max(
                                filteredComponents.length - visibleCount,
                                !mountedOnlyFilter && registryTotal !== null
                                  ? registryTotal - visibleCount
                                  : COMPONENT_PAGE_SIZE,
                              ),
                            )})`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {/* ════════ VIEW 2: EDITOR LIBRARIES CATALOG ════════ */}
          {viewMode === "libraries" && (
            <>
              {searchQuery.trim().length > 0 && filteredComponents.length > 0 && (
                <div
                  style={{
                    marginBottom: 12,
                    padding: "8px 14px",
                    borderRadius: 10,
                    border: `1px solid ${palette.border}`,
                    backgroundColor: palette.subtleBg,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    fontSize: 12.5,
                  }}
                >
                  <span>
                    Found <strong>{filteredComponents.length.toLocaleString()}</strong> visual schematic components
                    matching &ldquo;{searchQuery.trim()}&rdquo;
                  </span>
                  <button
                    type="button"
                    onClick={() => setViewMode("components")}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: isDark ? "#60a5fa" : "#2563eb",
                      fontWeight: 600,
                      fontSize: 12.5,
                      cursor: "pointer",
                    }}
                  >
                    View Component Gallery →
                  </button>
                </div>
              )}

              {filteredPackages.length === 0 ? (
                <div style={{ padding: "48px 24px", textAlign: "center", color: palette.muted }}>
                  <div style={{ fontSize: 14.5, fontWeight: 600, color: palette.fg, marginBottom: 6 }}>
                    No matching libraries found
                  </div>
                  <div style={{ fontSize: 12.5, marginBottom: 12 }}>
                    Try adjusting your search or disabling the Installed filter.
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setSelectedDomain("all");
                      setInstalledOnlyLibraries(false);
                    }}
                    style={{
                      padding: "6px 14px",
                      borderRadius: 8,
                      border: `1px solid ${palette.border}`,
                      backgroundColor: palette.subtleBg,
                      color: palette.fg,
                      fontSize: 12.5,
                      cursor: "pointer",
                    }}
                  >
                    Show all libraries
                  </button>
                </div>
              ) : (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(410px, 1fr))",
                    gap: 12,
                  }}
                >
                  {filteredPackages.map((pkg) => {
                    const mountedInfo = mountedMap.get(pkg.name.toLowerCase());
                    const availableVersions = pkg.versions?.length ? pkg.versions : [pkg.version || "1.0.0"];
                    const chosenVer =
                      selectedVersions[pkg.name] || mountedInfo?.version || availableVersions[0] || "1.0.0";
                    const isInstalledSameVer = Boolean(mountedInfo && mountedInfo.version === chosenVer);
                    const isInstalledDiffVer = Boolean(mountedInfo && mountedInfo.version !== chosenVer);
                    const isBusy = busyPackage === pkg.name;

                    const domMeta = DOMAIN_FILTERS.find((d) => d.id === pkg.domain) || DOMAIN_FILTERS[0]!;
                    const pkgCompCount = packageComponentCounts.get(pkg.name.toLowerCase()) ?? 0;

                    return (
                      <div
                        key={pkg.name}
                        data-testid={`library-card-${pkg.name}`}
                        style={{
                          border: `1px solid ${mountedInfo ? (isDark ? "rgba(63,185,80,0.4)" : "rgba(26,127,55,0.35)") : palette.border}`,
                          borderRadius: 12,
                          padding: "14px 16px",
                          backgroundColor: palette.cardBg,
                          display: "flex",
                          flexDirection: "column",
                          gap: 10,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "flex-start",
                            justifyContent: "space-between",
                            gap: 10,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                            <div
                              style={{
                                width: 36,
                                height: 36,
                                borderRadius: 9,
                                backgroundColor: `${domMeta.accent}1f`,
                                color: domMeta.accent,
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                flexShrink: 0,
                              }}
                            >
                              <DomainGlyph svgInner={domMeta.svgInner} size={18} />
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span style={{ fontSize: 14.5, fontWeight: 650 }}>{pkg.name}</span>
                                {pkg.verified && (
                                  <span
                                    style={{ color: "#3b82f6", display: "inline-flex" }}
                                    title="Verified Standard Library"
                                  >
                                    <VerifiedIcon size={14} />
                                  </span>
                                )}
                                {pkg.language && (
                                  <span
                                    style={{
                                      fontSize: 10.5,
                                      padding: "1px 6px",
                                      borderRadius: 5,
                                      backgroundColor: palette.subtleBg,
                                      border: `1px solid ${palette.subtleBorder}`,
                                      color: palette.muted,
                                    }}
                                  >
                                    {pkg.language}
                                  </span>
                                )}
                                {(mountedInfo?.category === "standard-pack" || mountedInfo?.standardCode) && (
                                  <span
                                    data-testid={`stdpack-badge-${pkg.name}`}
                                    style={{
                                      fontSize: 10.5,
                                      fontWeight: 600,
                                      padding: "1px 6px",
                                      borderRadius: 5,
                                      backgroundColor: isDark ? "rgba(59,130,246,0.18)" : "rgba(37,99,235,0.1)",
                                      border: `1px solid ${isDark ? "rgba(96,165,250,0.4)" : "rgba(37,99,235,0.3)"}`,
                                      color: isDark ? "#93c5fd" : "#1d4ed8",
                                    }}
                                  >
                                    {mountedInfo.standardCode || "Standard Pack"}
                                  </span>
                                )}
                              </div>
                              <div
                                style={{ fontSize: 11.5, color: palette.muted, marginTop: 2, display: "flex", gap: 8 }}
                              >
                                {pkg.license && <span>{pkg.license}</span>}
                                {pkg.downloads ? (
                                  <span>
                                    <DownloadIcon size={11} /> {formatCompactCount(pkg.downloads)}
                                  </span>
                                ) : null}
                                {pkg.sizeBytes ? <span>{formatSize(pkg.sizeBytes)}</span> : null}
                              </div>
                            </div>
                          </div>

                          {/* Compact SemVer Selector */}
                          <select
                            aria-label={`Version for ${pkg.name}`}
                            value={chosenVer}
                            onChange={(e) => setSelectedVersions((prev) => ({ ...prev, [pkg.name]: e.target.value }))}
                            style={{
                              height: 28,
                              padding: "0 8px",
                              borderRadius: 6,
                              border: `1px solid ${palette.border}`,
                              backgroundColor: palette.subtleBg,
                              color: palette.fg,
                              fontSize: 11.5,
                              fontFamily: "var(--ms-font-mono, monospace)",
                              cursor: "pointer",
                              flexShrink: 0,
                            }}
                          >
                            {availableVersions.map((v) => (
                              <option key={v} value={v}>
                                v{v}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div style={{ fontSize: 12.5, color: palette.muted, lineHeight: 1.45 }}>
                          {pkg.description || "Editor engineering library package."}
                        </div>

                        <div
                          style={{
                            marginTop: "auto",
                            paddingTop: 8,
                            borderTop: `1px solid ${palette.subtleBorder}`,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          {pkgCompCount > 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                setPackageFilter(pkg.name);
                                setSelectedDomain("all");
                                setViewMode("components");
                              }}
                              style={{
                                border: "none",
                                background: "transparent",
                                color: isDark ? "#60a5fa" : "#2563eb",
                                fontSize: 12,
                                fontWeight: 550,
                                padding: 0,
                                cursor: "pointer",
                              }}
                            >
                              Browse {pkgCompCount.toLocaleString()} components →
                            </button>
                          ) : (
                            <span style={{ fontSize: 11.5, color: palette.muted }}>
                              {mountedInfo ? `Mounted v${mountedInfo.version}` : "Ready to mount"}
                            </span>
                          )}

                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            {(mountedInfo?.category === "standard-pack" || mountedInfo?.standardCode) && (
                              <button
                                type="button"
                                disabled={isBusy}
                                data-testid={`stdpack-toggle-${pkg.name}`}
                                title={
                                  mountedInfo.active
                                    ? "Globally enforced across workspace models (click to switch to import-scoped)"
                                    : "Import-scoped enforcement (click to enable globally across workspace)"
                                }
                                onClick={() => void executeToggleStandardProfile(pkg.name, !mountedInfo.active)}
                                style={{
                                  borderRadius: 7,
                                  padding: "5px 9px",
                                  fontSize: 11.5,
                                  fontWeight: 600,
                                  cursor: isBusy ? "wait" : "pointer",
                                  border: `1px solid ${mountedInfo.active ? (isDark ? "rgba(59,130,246,0.55)" : "rgba(37,99,235,0.45)") : palette.border}`,
                                  backgroundColor: mountedInfo.active
                                    ? isDark
                                      ? "rgba(59,130,246,0.22)"
                                      : "rgba(37,99,235,0.12)"
                                    : "transparent",
                                  color: mountedInfo.active ? (isDark ? "#93c5fd" : "#1d4ed8") : palette.muted,
                                }}
                              >
                                {mountedInfo.active ? "Profile: Active" : "Profile: Import-only"}
                              </button>
                            )}
                            {isInstalledSameVer ? (
                              <>
                                <span
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: 5,
                                    padding: "5px 10px",
                                    borderRadius: 7,
                                    backgroundColor: palette.successSoft,
                                    color: palette.success,
                                    fontSize: 12,
                                    fontWeight: 600,
                                  }}
                                >
                                  <CheckIcon size={13} />
                                  <span>Installed</span>
                                </span>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  title={`Remove ${pkg.name} from workspace`}
                                  onClick={() => void executeUninstallPackage(pkg.name)}
                                  style={{
                                    height: 29,
                                    padding: "0 8px",
                                    borderRadius: 7,
                                    border: `1px solid ${palette.border}`,
                                    backgroundColor: "transparent",
                                    color: palette.muted,
                                    cursor: isBusy ? "wait" : "pointer",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: 4,
                                    fontSize: 11.5,
                                  }}
                                >
                                  <TrashIcon size={12} />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy}
                                data-testid={`install-btn-${pkg.name}`}
                                onClick={() => void executeInstallPackage(pkg.name, chosenVer)}
                                style={{
                                  border: "none",
                                  borderRadius: 7,
                                  padding: "6px 13px",
                                  fontSize: 12,
                                  fontWeight: 600,
                                  backgroundColor: palette.accent,
                                  color: "#ffffff",
                                  cursor: isBusy ? "wait" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                }}
                              >
                                {isBusy ? (
                                  <>
                                    <SyncIcon size={12} />
                                    <span>Installing…</span>
                                  </>
                                ) : isInstalledDiffVer ? (
                                  <span>Switch to v{chosenVer}</span>
                                ) : (
                                  <>
                                    <DownloadIcon size={12} />
                                    <span>Add Library</span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* ════════ VIEW 3: UNIFIED LOCAL + URL IMPORT ════════ */}
          {viewMode === "import" && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 16 }}>
              {/* Local Archive / File Dropzone */}
              <div
                style={{
                  border: `1px solid ${palette.border}`,
                  borderRadius: 14,
                  padding: 20,
                  backgroundColor: palette.cardBg,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <FileZipIcon size={18} />
                  <span style={{ fontSize: 14.5, fontWeight: 650 }}>Local Archive or Model File</span>
                </div>
                <div style={{ fontSize: 12.5, color: palette.muted, lineHeight: 1.45 }}>
                  Drop a <code>.zip</code> library package, <code>.fmu</code> Functional Mock-up Unit, or source file (
                  <code>.mo</code>, <code>.msx</code>, <code>.sysml</code>) to mount it directly into the workspace VFS.
                </div>

                <div
                  {...getRootProps()}
                  style={{
                    flex: 1,
                    minHeight: 180,
                    border: `2px dashed ${isDragActive ? palette.accent : palette.border}`,
                    borderRadius: 12,
                    backgroundColor: isDragActive ? palette.accentSoft : palette.subtleBg,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    padding: 24,
                    cursor: "pointer",
                    textAlign: "center",
                    transition: "all 0.15s ease",
                  }}
                >
                  <input {...getInputProps()} />
                  <div
                    style={{
                      width: 42,
                      height: 42,
                      borderRadius: 10,
                      backgroundColor: palette.accentSoft,
                      color: palette.accent,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <UploadIcon size={20} />
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                    {isDragActive ? "Drop archive to mount" : "Click to browse or drag file here"}
                  </div>
                  <div style={{ fontSize: 11.5, color: palette.muted }}>
                    Supports .zip, .mo, .msx, .sysml, .fmu, .cir, .dss, .urdf, .step
                  </div>
                </div>
              </div>

              {/* Remote URL / GitHub Release Zip */}
              <div
                style={{
                  border: `1px solid ${palette.border}`,
                  borderRadius: 14,
                  padding: 20,
                  backgroundColor: palette.cardBg,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <GlobeIcon size={18} />
                  <span style={{ fontSize: 14.5, fontWeight: 650 }}>Import from Remote URL / GitHub</span>
                </div>
                <div style={{ fontSize: 12.5, color: palette.muted, lineHeight: 1.45 }}>
                  Fetch a <code>.zip</code> archive or raw <code>.mo</code> / <code>.sysml</code> library directly from
                  an HTTPS URL or GitHub release asset.
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                  <label htmlFor="editor-remote-url-input" style={{ fontSize: 12, fontWeight: 600 }}>
                    Archive or Raw File URL
                  </label>
                  <input
                    id="editor-remote-url-input"
                    type="url"
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                    placeholder="https://github.com/org/library/releases/download/v1.0.0/Library.zip"
                    style={{
                      height: 38,
                      padding: "0 12px",
                      borderRadius: 9,
                      border: `1px solid ${palette.border}`,
                      backgroundColor: palette.subtleBg,
                      color: palette.fg,
                      fontSize: 13,
                      outline: "none",
                    }}
                  />
                  <button
                    type="button"
                    disabled={!importUrl.trim() || isImporting}
                    onClick={() => void handleImportFromUrl()}
                    style={{
                      height: 38,
                      borderRadius: 9,
                      border: "none",
                      backgroundColor: !importUrl.trim() || isImporting ? palette.border : palette.accent,
                      color: "#ffffff",
                      fontSize: 13,
                      fontWeight: 600,
                      cursor: !importUrl.trim() || isImporting ? "not-allowed" : "pointer",
                      marginTop: 4,
                    }}
                  >
                    {isImporting ? "Fetching & Mounting…" : "Fetch & Mount Library"}
                  </button>
                </div>

                {importError && (
                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: 8,
                      backgroundColor: "rgba(239, 68, 68, 0.12)",
                      border: "1px solid rgba(239, 68, 68, 0.35)",
                      color: isDark ? "#fca5a5" : "#b91c1c",
                      fontSize: 12,
                    }}
                  >
                    {importError}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* ── Bottom Component Inspector Bar (when a component card is clicked) ── */}
        {viewMode === "components" && inspectedComponent && (
          <div
            style={{
              padding: "10px 20px",
              borderTop: `1px solid ${palette.border}`,
              backgroundColor: palette.subtleBg,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
              <div
                style={{
                  fontSize: 12,
                  fontFamily: "var(--ms-font-mono, monospace)",
                  fontWeight: 600,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {inspectedComponent.fqn}
              </div>
              <div style={{ fontSize: 11.5, color: palette.muted }}>
                <code>{inspectedComponent.declarationSnippet}</code>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Button
                size="small"
                leadingVisual={() => <CopyIcon size={12} />}
                onClick={async () => {
                  await navigator.clipboard.writeText(inspectedComponent.declarationSnippet);
                  toast.success("Copied component declaration.");
                }}
              >
                Copy Code
              </Button>
              <Button
                size="small"
                variant="primary"
                leadingVisual={() => <CodeIcon size={12} />}
                onClick={() => void handlePlaceComponent(inspectedComponent)}
              >
                Place in Model
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default AddLibraryModal;
