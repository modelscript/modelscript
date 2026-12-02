// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bridges `apps/web`'s app-shell contexts (`Theme`, `FeatureFlags`, `Capabilities`,
 * `ModelingPreferences`, `Toast`, `api.ts`, `react-router-dom`, and
 * `virtual:modelscript-language-ui`) into `@modelscript/editor`'s `EditorHostProvider`.
 */

import {
  EditorHostProvider,
  registerEditorLanguageUi,
  type EditorHostAdapter,
  type EditorLanguageUiRegistry,
} from "@modelscript/editor";
import React, { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ARTIFACT_PANEL_LOADERS,
  EDITOR_PANEL_LOADERS,
  LANGUAGE_SIMULATION_CARDS,
  LANGUAGE_STENCILS,
  LANGUAGE_TOOLBAR_BUTTONS,
} from "virtual:modelscript-language-ui";
import { createModelScriptShortLink, getSimulationJobResult } from "../api";
import { useCapabilities } from "../CapabilitiesContext";
import { useFeatureFlags } from "../FeatureFlagContext";
import { useModelingPreferences } from "../ModelingPreferencesContext";
import { useTheme } from "../theme";
import { useToast } from "./ToastContext";

const LazyCloudSimulationModal = React.lazy(() =>
  import("./cloud-sim/CloudSimulationModal").then((m) => ({ default: m.CloudSimulationModal })),
);
const LazyReqifViewer = React.lazy(() => import("./artifacts/ReqifViewer").then((m) => ({ default: m.ReqifViewer })));

registerEditorLanguageUi({
  editorPanels: EDITOR_PANEL_LOADERS as unknown as EditorLanguageUiRegistry["editorPanels"],
  artifactPanels: ARTIFACT_PANEL_LOADERS as unknown as EditorLanguageUiRegistry["artifactPanels"],
  simulationCards: LANGUAGE_SIMULATION_CARDS as unknown as EditorLanguageUiRegistry["simulationCards"],
  stencils: LANGUAGE_STENCILS as unknown as EditorLanguageUiRegistry["stencils"],
  toolbarButtons: LANGUAGE_TOOLBAR_BUTTONS,
});

export const WebEditorHostBridge: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { theme, toggleTheme } = useTheme();
  const { flags, isEnabled } = useFeatureFlags();
  const capabilities = useCapabilities();
  const { preferences, updatePreferences } = useModelingPreferences();
  const toast = useToast();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [heroExamples, setHeroExamples] = useState<Array<Record<string, unknown>>>([]);
  const isEditorRoute =
    /^\/(?:embed\/)?(?:editor|modelscript|sketch|studio)(?:\/|$)/.test(pathname) || pathname.includes("/studio");

  useEffect(() => {
    if (!isEditorRoute || heroExamples.length > 0) return;
    let cancelled = false;
    void import("../pages/modelscript-editor/constants").then((m) => {
      if (!cancelled) {
        setHeroExamples(m.HERO_EXAMPLES as unknown as Array<Record<string, unknown>>);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isEditorRoute, heroExamples.length]);

  const host = useMemo<EditorHostAdapter>(
    () => ({
      theme: theme === "light" ? "light" : "dark",
      toggleTheme,
      featureFlags: flags,
      isFeatureEnabled: (flag) => (Array.isArray(flag) ? flag.some((k) => isEnabled(k)) : isEnabled(flag as string)),
      capabilities: capabilities as unknown as Record<string, unknown>,
      modelingPreferences: preferences as unknown as Record<string, unknown>,
      updateModelingPreferences: (patch) => updatePreferences(patch as never),
      notify: (msg, level) => {
        if (level === "error") toast.error(msg);
        else if (level === "warning") toast.warning(msg);
        else if (level === "success") toast.success(msg);
        else toast.info(msg);
      },
      createShortLink: async (payload) => createModelScriptShortLink(payload),
      getSimulationJobResult: async (jobId) => {
        const res = await getSimulationJobResult(jobId);
        if (typeof res === "string") return { csv: res };
        return res ?? null;
      },
      heroExamples,
      navigate: (path) => navigate(path),
      renderCloudSimulationModal: (modalProps) => (
        <React.Suspense fallback={null}>
          <LazyCloudSimulationModal
            {...(modalProps as unknown as React.ComponentProps<typeof LazyCloudSimulationModal>)}
          />
        </React.Suspense>
      ),
      renderReqifViewer: (viewerProps) => (
        <React.Suspense fallback={null}>
          <LazyReqifViewer {...(viewerProps as unknown as React.ComponentProps<typeof LazyReqifViewer>)} />
        </React.Suspense>
      ),
    }),
    [theme, toggleTheme, flags, isEnabled, capabilities, preferences, updatePreferences, toast, navigate, heroExamples],
  );

  return <EditorHostProvider host={host}>{children}</EditorHostProvider>;
};
