// SPDX-License-Identifier: AGPL-3.0-or-later

import Spinner from "@modelscript/editor/internal/Spinner";
import { CodeIcon, SyncIcon } from "@primer/octicons-react";
import { Button, Text } from "@primer/react";
import React, { useEffect, useState } from "react";
import { useInstanceBranding } from "../../../InstanceBrandingContext";
import { IframeWrapper, LoadingOverlay } from "../styles";

export interface IdeWorkbenchFrameProps {
  isLoading: boolean;
  reloadKey: number;
  workbenchUrl: string;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  onIframeLoad: () => void;
  onRetry?: (() => void) | undefined;
  onOpenInModelScriptEditor?: (() => void) | undefined;
}

export const IdeWorkbenchFrame: React.FC<IdeWorkbenchFrameProps> = ({
  isLoading,
  reloadKey,
  workbenchUrl,
  iframeRef,
  onIframeLoad,
  onRetry,
  onOpenInModelScriptEditor,
}) => {
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript";
  const [isSlowLoad, setIsSlowLoad] = useState(false);

  useEffect(() => {
    if (!isLoading) {
      setIsSlowLoad(false);
      return;
    }
    setIsSlowLoad(false);
    const timer = setTimeout(() => {
      setIsSlowLoad(true);
    }, 8000);
    return () => clearTimeout(timer);
  }, [isLoading, reloadKey]);

  return (
    <IframeWrapper>
      {isLoading && (
        <LoadingOverlay>
          <Spinner size="large" />
          <Text>Initializing {brandName} Studio &amp; ModelScript WebAssembly Solvers...</Text>
          {isSlowLoad && (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "10px", marginTop: 8 }}>
              <Text style={{ fontSize: "12px", color: "var(--color-fg-muted)" }}>
                Workbench is taking longer than expected to initialize.
              </Text>
              <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                {onRetry && (
                  <Button size="small" variant="default" leadingVisual={SyncIcon} onClick={onRetry}>
                    Retry
                  </Button>
                )}
                {onOpenInModelScriptEditor && (
                  <Button size="small" variant="primary" leadingVisual={CodeIcon} onClick={onOpenInModelScriptEditor}>
                    Open in ModelScript
                  </Button>
                )}
              </div>
            </div>
          )}
        </LoadingOverlay>
      )}
      <iframe
        key={reloadKey}
        ref={iframeRef}
        src={workbenchUrl}
        title={`${brandName} Studio Workbench`}
        allow="clipboard-read; clipboard-write"
        onLoad={onIframeLoad}
      />
    </IframeWrapper>
  );
};
