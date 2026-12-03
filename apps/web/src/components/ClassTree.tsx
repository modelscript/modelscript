// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ChevronDownIcon,
  ChevronRightIcon,
  CodeIcon,
  CpuIcon,
  DatabaseIcon,
  PackageIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import styled from "styled-components";
import { getIconUrl } from "../api";
import { formatClassKindLabel, type TreeNode } from "./classTreeUtils";
import InvertedSvg from "./InvertedSvg";

/* ─── styled components ─── */

const TreeItem = styled(Link)<{ $depth: number; $active?: boolean | undefined }>`
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  font-size: 13px;
  font-family: var(--ms-font-sans, system-ui, -apple-system, sans-serif);
  color: ${(p) => (p.$active ? "var(--color-text-heading)" : "var(--color-text-primary)")};
  background: ${(p) => (p.$active ? "var(--color-glass-bg-active, rgba(255, 255, 255, 0.08))" : "transparent")};
  font-weight: ${(p) => (p.$active ? 600 : 500)};
  text-decoration: none;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s ease;
  min-height: 28px;
  box-sizing: border-box;
  &:hover {
    background-color: var(--surface-row-hover);
    color: var(--color-accent-cyan, #06b6d4);
  }
`;

const TreeToggle = styled.button`
  background: none;
  border: none;
  cursor: pointer;
  color: var(--color-text-muted);
  padding: 0;
  display: flex;
  align-items: center;
  &:hover {
    color: var(--color-text-primary);
  }
`;

export function getKindBadgeStyle(
  kind: string,
  allowClassBadge = false,
): { bg: string; color: string; label?: string } | null {
  const k = kind
    .toLowerCase()
    .replace(/^owl2-/, "")
    .replace(/^ontology-/, "");
  if (k === "package" || k === "folder" || (!allowClassBadge && k === "class")) return null;
  const displayLabel = formatClassKindLabel(k);
  switch (displayLabel) {
    case "class":
      return { bg: "rgba(231, 76, 60, 0.15)", color: "#ef4444", label: "CLASS" };
    case "definedclass":
    case "defined class":
      return { bg: "rgba(243, 156, 18, 0.16)", color: "#f59e0b", label: "DEFINED" };
    case "objectproperty":
    case "object-property":
      return { bg: "rgba(52, 152, 219, 0.16)", color: "#3b82f6", label: "OBJ PROP" };
    case "dataproperty":
    case "data-property":
      return { bg: "rgba(46, 204, 113, 0.16)", color: "#10b981", label: "DATA PROP" };
    case "individual":
    case "namedindividual":
      return { bg: "rgba(155, 89, 182, 0.16)", color: "#a855f7", label: "INDIVIDUAL" };
    case "datatype":
      return { bg: "rgba(6, 182, 212, 0.15)", color: "#06b6d4", label: "DATATYPE" };
    case "model":
    case "dyr model":
    case "dynamic model":
      return {
        bg: "rgba(6, 182, 212, 0.15)",
        color: "var(--color-accent-cyan, #06b6d4)",
        label: displayLabel.toUpperCase(),
      };
    case "block":
    case "partdefinition":
    case "partusage":
    case "part def":
    case "part":
      return {
        bg: "rgba(59, 130, 246, 0.15)",
        color: "#3b82f6",
        label: displayLabel.startsWith("part") ? "PART" : "BLOCK",
      };
    case "element":
    case "component":
    case "device":
    case "unit op":
    case "equipment":
      return {
        bg: "rgba(59, 130, 246, 0.15)",
        color: "#3b82f6",
        label: displayLabel.toUpperCase(),
      };
    case "connector":
    case "portdefinition":
    case "portusage":
    case "port def":
    case "port":
      return {
        bg: "rgba(234, 179, 8, 0.15)",
        color: "#eab308",
        label: displayLabel.startsWith("port") ? "PORT" : "CONNECTOR",
      };
    case "record":
    case "type":
    case "attributedefinition":
    case "attr def":
    case "attribute":
      return {
        bg: "rgba(16, 185, 129, 0.15)",
        color: "#10b981",
        label: displayLabel.startsWith("attr") ? "ATTR" : displayLabel.toUpperCase(),
      };
    case "function":
    case "algorithm":
    case "actiondefinition":
    case "action def":
    case "subroutine":
    case "module":
      return {
        bg: "rgba(168, 85, 247, 0.15)",
        color: "#c084fc",
        label: displayLabel.startsWith("action") ? "ACTION" : displayLabel.toUpperCase(),
      };
    case "requirementdefinition":
    case "requirementusage":
    case "req def":
    case "protection":
      return {
        bg: "rgba(244, 63, 94, 0.15)",
        color: "#f43f5e",
        label: displayLabel === "protection" ? "PROTECTION" : "REQ",
      };
    default:
      return {
        bg: "var(--color-border-glass, rgba(148, 163, 184, 0.14))",
        color: "var(--color-text-muted, #64748b)",
        label: displayLabel.toUpperCase(),
      };
  }
}

export function getClassKindFallbackIcon(kind: string | undefined, size = 15): React.ReactElement {
  const k = (kind || "").toLowerCase();
  if (k.includes("sysml")) {
    return <WorkflowIcon size={size} style={{ color: "#a855f7", flexShrink: 0 }} />;
  }
  if (k.includes("cad") || k.includes("product") || k.includes("shape")) {
    return <PackageIcon size={size} style={{ color: "var(--color-accent-cyan, #06b6d4)", flexShrink: 0 }} />;
  }
  if (k === "function" || k === "algorithm") {
    return <CodeIcon size={size} style={{ color: "#c084fc", flexShrink: 0 }} />;
  }
  if (k === "connector" || k.includes("port")) {
    return <WorkflowIcon size={size} style={{ color: "#eab308", flexShrink: 0 }} />;
  }
  if (k === "model" || k === "block") {
    return <CpuIcon size={size} style={{ color: "var(--color-accent-cyan, #06b6d4)", flexShrink: 0 }} />;
  }
  if (k === "record" || k === "type") {
    return <DatabaseIcon size={size} style={{ color: "#3b82f6", flexShrink: 0 }} />;
  }
  return <PackageIcon size={size} style={{ color: "var(--color-text-muted)", flexShrink: 0 }} />;
}

/* ─── tree node component ─── */

export const ClassTreeNode: React.FC<{
  node: TreeNode;
  depth: number;
  libraryName: string;
  version: string;
  activeClassName?: string | undefined;
  isFiltered?: boolean | undefined;
}> = ({ node, depth, libraryName, version, activeClassName, isFiltered }) => {
  const [expanded, setExpanded] = useState(
    depth < 1 ||
      Boolean(isFiltered) ||
      (activeClassName ? activeClassName === node.fullName || activeClassName.startsWith(node.fullName + ".") : false),
  );

  useEffect(() => {
    if (isFiltered) {
      setExpanded(true);
    } else if (activeClassName && activeClassName.startsWith(node.fullName + ".")) {
      setExpanded(true);
    }
  }, [isFiltered, activeClassName, node.fullName]);

  const hasChildren = node.children.length > 0;
  const iconUrl = getIconUrl(libraryName, version, node.fullName);
  const isActive = activeClassName === node.fullName;
  const badgeStyle = getKindBadgeStyle(node.classKind);

  const fallbackIcon = getClassKindFallbackIcon(node.classKind, 15);

  return (
    <>
      <TreeItem
        to={`/packages/${libraryName}/${version}/classes/${node.fullName}`}
        $depth={depth}
        $active={isActive}
        onClick={() => {
          if (hasChildren && !expanded) {
            setExpanded(true);
          }
        }}
      >
        {hasChildren ? (
          <TreeToggle
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setExpanded(!expanded);
            }}
          >
            {expanded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          </TreeToggle>
        ) : (
          <span style={{ width: 14, flexShrink: 0 }} />
        )}
        <InvertedSvg src={iconUrl} fallback={fallbackIcon} alt="" width={16} height={16} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.name}</span>
        {badgeStyle && (
          <span
            style={{
              fontSize: "10px",
              fontWeight: 600,
              padding: "1px 5px",
              borderRadius: "4px",
              marginLeft: "auto",
              flexShrink: 0,
              textTransform: "uppercase",
              letterSpacing: "0.4px",
              background: badgeStyle.bg,
              color: badgeStyle.color,
            }}
          >
            {badgeStyle.label ?? formatClassKindLabel(node.classKind)}
          </span>
        )}
      </TreeItem>
      {expanded && hasChildren && (
        <div
          style={{
            borderLeft: "1px solid var(--color-border-subtle, rgba(255, 255, 255, 0.07))",
            marginLeft: 14,
            paddingLeft: 4,
          }}
        >
          {node.children.map((child) => (
            <ClassTreeNode
              key={child.fullName}
              node={child}
              depth={depth + 1}
              libraryName={libraryName}
              version={version}
              activeClassName={activeClassName}
              isFiltered={isFiltered}
            />
          ))}
        </div>
      )}
    </>
  );
};
