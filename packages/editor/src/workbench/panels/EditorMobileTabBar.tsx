// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CodeIcon,
  DownloadIcon,
  FileIcon,
  FlowchartIcon,
  KebabHorizontalIcon,
  LinkIcon,
  PlayIcon,
  ServerIcon,
  UnwrapIcon,
  UploadIcon,
} from "@primer/octicons-react";
import { ActionList, ActionMenu, IconButton } from "@primer/react";
import React from "react";
import { useEditorCapabilities as useCapabilities, useEditorFeatureFlag as useFeatureFlag } from "../../host";
import { getLanguageInfo, useVisibleEditorLanguages } from "../constants";
import { EditorView } from "./types";

export type MobileTab = "code" | "params" | "results" | "diagram" | "cad" | "inspector";

export interface EditorMobileTabBarProps {
  isNarrow: boolean;
  mobileTab: MobileTab;
  setMobileTab: (tab: MobileTab) => void;
  setTreeVisible: (visible: boolean) => void;
  setView: (view: EditorView) => void;
  setShowResultsView: (show: boolean) => void;
  setShowCadView: (show: boolean) => void;
  setShowAnalysisView?: ((show: boolean) => void) | undefined;
  onSimulate: () => void;
  simulationStatus: { status?: string } | null | undefined;
  dialect?: string | undefined;
  onSelectDialect?: ((dialect: string) => void) | undefined;
  onNewModel?: ((e?: React.MouseEvent) => void) | undefined;
  onOpenFile?: (() => void) | undefined;
  onSaveModel?: (() => void) | undefined;
  onAutoLayout?: (() => void) | undefined;
  onFlatten?: (() => void) | undefined;
  onOpenCloudModal?: (() => void) | undefined;
  hasParameterRibbon?: boolean | undefined;
}

const TAB_LABELS: Record<MobileTab, string> = {
  code: "Code",
  params: "Tune",
  results: "Results",
  diagram: "Diagram",
  cad: "3D",
  inspector: "Inspect",
};

export const EditorMobileTabBar: React.FC<EditorMobileTabBarProps> = ({
  isNarrow,
  mobileTab,
  setMobileTab,
  setTreeVisible,
  setView,
  setShowResultsView,
  setShowCadView,
  setShowAnalysisView,
  onSimulate,
  simulationStatus,
  dialect = "modelica",
  onSelectDialect,
  onNewModel,
  onOpenFile,
  onSaveModel,
  onAutoLayout,
  onFlatten,
  onOpenCloudModal,
  hasParameterRibbon = false,
}) => {
  const { hasCapability } = useCapabilities();
  const hasCloudSolverFlag = useFeatureFlag("cae_cloud_solver");
  const isCaeComputeEnabled = hasCloudSolverFlag && hasCapability("caeCompute");
  const visibleEditorLanguages = useVisibleEditorLanguages();
  const activeLangInfo = getLanguageInfo(dialect);
  const isModelScriptEditorRoute = typeof window !== "undefined" && window.location.pathname.startsWith("/editor");

  const visibleTabs = React.useMemo<MobileTab[]>(() => {
    const tabs: MobileTab[] = ["code", "params"];
    if (activeLangInfo.supportsSimulation) {
      tabs.push("results");
    }
    if (activeLangInfo.supportsDiagram) {
      tabs.push("diagram");
    }
    if (activeLangInfo.supports3d) {
      tabs.push("cad");
    }
    tabs.push("inspector");
    return tabs;
  }, [activeLangInfo.supportsSimulation, activeLangInfo.supportsDiagram, activeLangInfo.supports3d]);

  const selectTab = React.useCallback(
    (tab: MobileTab) => {
      setMobileTab(tab);
      switch (tab) {
        case "code":
          setTreeVisible(false);
          setView(EditorView.CODE);
          setShowAnalysisView?.(false);
          break;
        case "params":
          setTreeVisible(true);
          break;
        case "results":
          setTreeVisible(false);
          setView(EditorView.DIAGRAM);
          setShowResultsView(true);
          setShowCadView(false);
          setShowAnalysisView?.(false);
          break;
        case "diagram":
          setTreeVisible(false);
          setView(EditorView.DIAGRAM);
          setShowResultsView(false);
          setShowCadView(false);
          setShowAnalysisView?.(false);
          break;
        case "cad":
          setTreeVisible(false);
          setView(EditorView.DIAGRAM);
          setShowResultsView(false);
          setShowCadView(true);
          setShowAnalysisView?.(false);
          break;
        case "inspector":
          setTreeVisible(false);
          setView(EditorView.DIAGRAM);
          setShowResultsView(false);
          setShowCadView(false);
          setShowAnalysisView?.(true);
          break;
      }
    },
    [setMobileTab, setTreeVisible, setView, setShowResultsView, setShowCadView, setShowAnalysisView],
  );

  React.useEffect(() => {
    if (!isNarrow) return;
    if (!visibleTabs.includes(mobileTab)) {
      const fallback: MobileTab = activeLangInfo.supportsDiagram
        ? "diagram"
        : activeLangInfo.supports3d
          ? "cad"
          : activeLangInfo.supportsSimulation
            ? "results"
            : "inspector";
      selectTab(fallback);
    }
  }, [
    isNarrow,
    visibleTabs,
    mobileTab,
    activeLangInfo.supportsDiagram,
    activeLangInfo.supports3d,
    activeLangInfo.supportsSimulation,
    selectTab,
  ]);

  if (!isNarrow) return null;

  const isSimulating = simulationStatus?.status === "pending" || simulationStatus?.status === "processing";
  const hasToolsMenu = Boolean(
    onNewModel || onOpenFile || onSaveModel || onAutoLayout || onFlatten || onOpenCloudModal || onSelectDialect,
  );

  return (
    <div
      style={{
        position: "sticky",
        bottom: 0,
        left: 0,
        right: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: isNarrow ? "4px" : "6px",
        background: "var(--ms-surface-glass, var(--color-canvas-subtle))",
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
        borderTop: "1px solid var(--color-border-default)",
        paddingTop: "6px",
        paddingLeft: isNarrow ? "6px" : "8px",
        paddingRight: isNarrow ? "6px" : "8px",
        paddingBottom: hasParameterRibbon
          ? "calc(54px + env(safe-area-inset-bottom, 0px))"
          : "calc(6px + env(safe-area-inset-bottom, 0px))",
        flexShrink: 0,
        zIndex: 45,
      }}
    >
      <div
        role="tablist"
        aria-label="Editor view"
        style={{
          display: "flex",
          alignItems: "center",
          gap: isNarrow ? "2px" : "4px",
          overflowX: "auto",
          scrollbarWidth: "none",
          flex: 1,
          minWidth: 0,
        }}
      >
        {visibleTabs.map((tab) => {
          const active = mobileTab === tab;
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(tab)}
              style={{
                height: "28px",
                padding: isNarrow ? "0 5px" : "0 10px",
                fontSize: isNarrow ? "11px" : "12.5px",
                fontFamily: "inherit",
                fontWeight: active ? 600 : 500,
                borderRadius: "999px",
                border: `1px solid ${
                  active ? "color-mix(in srgb, var(--ms-brand, #0891b2) 45%, transparent)" : "transparent"
                }`,
                background: active ? "var(--ms-brand-soft, rgba(8, 145, 178, 0.14))" : "transparent",
                color: active ? "var(--ms-link, #0891b2)" : "var(--ms-text-2, inherit)",
                cursor: "pointer",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              {TAB_LABELS[tab]}
            </button>
          );
        })}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
        {activeLangInfo.supportsSimulation && (
          <button
            type="button"
            onClick={onSimulate}
            disabled={isSimulating}
            className="ms-btn ms-btn-primary"
            aria-label={isSimulating ? "Simulating" : "Simulate"}
            style={{
              height: "28px",
              padding: isNarrow ? "0 7px" : "0 10px",
              fontSize: isNarrow ? "11px" : "12px",
              borderRadius: "999px",
              display: "inline-flex",
              alignItems: "center",
              gap: "3px",
              flexShrink: 0,
            }}
          >
            {isSimulating ? (
              <>
                <span
                  style={{
                    display: "inline-block",
                    width: "11px",
                    height: "11px",
                    borderWidth: "2px",
                    borderStyle: "solid",
                    borderTopColor: "transparent",
                    borderRightColor: "currentColor",
                    borderBottomColor: "currentColor",
                    borderLeftColor: "currentColor",
                    borderRadius: "50%",
                    animation: "spin 0.8s linear infinite",
                  }}
                />
                <span>{isNarrow ? "Run…" : "Simulating…"}</span>
              </>
            ) : (
              <>
                <PlayIcon size={12} />
                <span>{isNarrow ? "Run" : "Simulate"}</span>
              </>
            )}
          </button>
        )}

        {!isModelScriptEditorRoute && (
          <button
            type="button"
            onClick={() => {
              if (navigator.share) {
                navigator
                  .share({
                    title: "Editor Simulation (powered by ModelScript)",
                    url: window.location.href,
                  })
                  .catch(() => {});
              } else {
                window.dispatchEvent(new CustomEvent("modelscript:open-share-modal"));
                navigator.clipboard?.writeText(window.location.href);
              }
            }}
            className="ms-btn ms-btn-secondary"
            style={{ width: "30px", height: "30px", padding: 0, flexShrink: 0 }}
            title="Share interactive model"
            aria-label="Share interactive model"
          >
            <LinkIcon size={14} />
          </button>
        )}

        {hasToolsMenu && (
          <ActionMenu>
            <ActionMenu.Anchor>
              <IconButton
                icon={KebabHorizontalIcon}
                size="small"
                variant="invisible"
                aria-label="Model tools and actions"
                title="Model tools and actions"
                style={{ flexShrink: 0 }}
              />
            </ActionMenu.Anchor>
            <ActionMenu.Overlay width="medium" align="end">
              <ActionList>
                {onNewModel && (
                  <ActionList.Item onSelect={() => onNewModel()}>
                    <ActionList.LeadingVisual>
                      <FileIcon />
                    </ActionList.LeadingVisual>
                    New Model
                  </ActionList.Item>
                )}
                {onOpenFile && (
                  <ActionList.Item onSelect={onOpenFile}>
                    <ActionList.LeadingVisual>
                      <UploadIcon />
                    </ActionList.LeadingVisual>
                    Open File…
                  </ActionList.Item>
                )}
                {onSaveModel && !isModelScriptEditorRoute && (
                  <ActionList.Item onSelect={onSaveModel}>
                    <ActionList.LeadingVisual>
                      <DownloadIcon />
                    </ActionList.LeadingVisual>
                    Download Model (.{activeLangInfo.ext})
                  </ActionList.Item>
                )}
                {activeLangInfo.supportsDiagram && onAutoLayout && (
                  <ActionList.Item
                    onSelect={() => {
                      if (mobileTab !== "diagram") selectTab("diagram");
                      onAutoLayout();
                    }}
                  >
                    <ActionList.LeadingVisual>
                      <FlowchartIcon />
                    </ActionList.LeadingVisual>
                    Auto-Layout Diagram
                  </ActionList.Item>
                )}
                {activeLangInfo.supportsSimulation && onFlatten && (
                  <ActionList.Item onSelect={onFlatten}>
                    <ActionList.LeadingVisual>
                      <UnwrapIcon />
                    </ActionList.LeadingVisual>
                    Flatten DAE
                  </ActionList.Item>
                )}
                {isCaeComputeEnabled && activeLangInfo.supportsSimulation && onOpenCloudModal && (
                  <ActionList.Item onSelect={onOpenCloudModal}>
                    <ActionList.LeadingVisual>
                      <ServerIcon />
                    </ActionList.LeadingVisual>
                    Cloud HPC Solver…
                  </ActionList.Item>
                )}
                {!isModelScriptEditorRoute && onSelectDialect && (
                  <>
                    <ActionList.Divider />
                    <ActionList.Group title="Engineering Dialect">
                      {visibleEditorLanguages.map((lang) => (
                        <ActionList.Item
                          key={lang.id}
                          selected={activeLangInfo.id === lang.id}
                          onSelect={() => onSelectDialect(lang.id)}
                        >
                          <ActionList.LeadingVisual>
                            <CodeIcon />
                          </ActionList.LeadingVisual>
                          {lang.name}
                          <ActionList.TrailingVisual>.{lang.ext}</ActionList.TrailingVisual>
                        </ActionList.Item>
                      ))}
                    </ActionList.Group>
                  </>
                )}
              </ActionList>
            </ActionMenu.Overlay>
          </ActionMenu>
        )}
      </div>
    </div>
  );
};
