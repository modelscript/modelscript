// SPDX-License-Identifier: AGPL-3.0-or-later

import { ArrowLeftIcon, CodeIcon, GitBranchIcon, LinkExternalIcon, ShareIcon, SyncIcon } from "@primer/octicons-react";
import { Button, IconButton, Label, Text } from "@primer/react";
import React from "react";
import { Link } from "react-router-dom";
import { Badge, BreadcrumbText, Toolbar, ToolbarLeft, ToolbarRight, ToolbarText } from "../styles";
import type { IdeArtifactMetadata, LspStatusState } from "../types";

export interface IdeToolbarProps {
  backUrl?: string | undefined;
  onBack: () => void;
  namespace?: string | undefined;
  project?: string | undefined;
  provider?: string | undefined;
  branchName?: string | undefined;
  displayTitle: string;
  artifactMetadata: IdeArtifactMetadata | null;
  packageNameFromHash: string | null;
  isDeprecated: boolean;
  lspStatus: LspStatusState | null;
  shareLabel?: string | undefined;
  onOpenInModelScriptEditor?: (() => void) | undefined;
  onRestartLsp: () => void;
  onShare: () => void;
  onReload: () => void;
  onOpenDedicatedTab: () => void;
}

export const IdeToolbar: React.FC<IdeToolbarProps> = ({
  backUrl,
  onBack,
  namespace,
  project,
  provider,
  branchName,
  displayTitle,
  artifactMetadata,
  packageNameFromHash,
  isDeprecated,
  lspStatus,
  shareLabel,
  onOpenInModelScriptEditor,
  onRestartLsp,
  onShare,
  onReload,
  onOpenDedicatedTab,
}) => {
  return (
    <Toolbar>
      <ToolbarLeft>
        {backUrl && (
          <IconButton
            aria-label="Back"
            icon={ArrowLeftIcon}
            size="small"
            variant="invisible"
            onClick={onBack}
            sx={{ color: "var(--color-fg-muted)" }}
          />
        )}

        <BreadcrumbText>
          <CodeIcon />
          {namespace && project ? (
            <>
              <Link to={`/repos/${provider || "github"}/${namespace}/${project}`}>{namespace}</Link>
              <span className="separator">/</span>
              <Link to={`/repos/${provider || "github"}/${namespace}/${project}`}>
                <strong>{project}</strong>
              </Link>
              {branchName && (
                <Badge>
                  <GitBranchIcon size={12} />
                  {branchName}
                </Badge>
              )}
            </>
          ) : (
            <>
              <Text style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" }}>{displayTitle}</Text>
              <Badge>memfs</Badge>
              {artifactMetadata?.viewType && (
                <Label variant="accent" style={{ textTransform: "uppercase" }}>
                  {artifactMetadata.viewType}
                </Label>
              )}
              {packageNameFromHash && <Label variant="accent">package</Label>}
              {isDeprecated && (
                <Label variant="attention" className="ide-hide-sm">
                  Deprecated
                </Label>
              )}
            </>
          )}
        </BreadcrumbText>
      </ToolbarLeft>

      <ToolbarRight>
        {lspStatus && (
          <Label
            variant={lspStatus.status === "ready" ? "success" : lspStatus.status === "loading" ? "attention" : "danger"}
            className="ide-hide-sm"
            style={{
              fontFamily: "var(--font-mono, monospace)",
              cursor: lspStatus.status === "error" || lspStatus.status === "offline" ? "pointer" : "default",
            }}
            title={lspStatus.message || "ModelScript Language Server"}
            onClick={lspStatus.status === "error" || lspStatus.status === "offline" ? onRestartLsp : undefined}
          >
            {lspStatus.status === "ready"
              ? "● LSP Ready"
              : lspStatus.status === "loading"
                ? "◐ Reconnecting…"
                : "⚠ LSP Offline (Restart)"}
          </Label>
        )}

        {onOpenInModelScriptEditor && (
          <Button
            size="small"
            variant="default"
            leadingVisual={CodeIcon}
            onClick={onOpenInModelScriptEditor}
            title="Open in ModelScript"
          >
            <ToolbarText>Open in ModelScript</ToolbarText>
          </Button>
        )}

        <Button
          size="small"
          variant="primary"
          leadingVisual={ShareIcon}
          onClick={onShare}
          title={shareLabel || "Share to Feed"}
        >
          <ToolbarText>{shareLabel || "Share to Feed"}</ToolbarText>
        </Button>

        <IconButton
          aria-label="Reload Workbench"
          icon={SyncIcon}
          size="small"
          variant="invisible"
          onClick={onReload}
          sx={{ color: "var(--color-fg-muted)" }}
        />

        <IconButton
          aria-label="Open in Dedicated Tab"
          icon={LinkExternalIcon}
          size="small"
          variant="invisible"
          onClick={onOpenDedicatedTab}
          sx={{ color: "var(--color-fg-muted)" }}
        />
      </ToolbarRight>
    </Toolbar>
  );
};
