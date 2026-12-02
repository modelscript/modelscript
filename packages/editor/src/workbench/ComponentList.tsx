// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CodeIcon,
  DatabaseIcon,
  GitBranchIcon,
  PersonIcon,
  ShieldCheckIcon,
  TagIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import { NavList, useTheme } from "@primer/react";
import DOMPurify from "dompurify";
import React from "react";
import { getKindBadgeStyle } from "../internal/kind-badge";
import { findDiagramNodeForCadPart } from "./util/cad-part-matching";
import type { Translations } from "./util/i18n";
import { LanguageIcon } from "./util/language-icons";
import { getClassIcon, globalClassIconCache, type DiagramNode } from "./util/lsp-bridge";
import { invertSvgColors, normalizeSvgForIcon } from "./util/x6";

export { findDiagramNodeForCadPart };

interface ComponentListProps {
  components: DiagramNode[] | null;
  onSelect: (name: string) => void;
  onHighlight?: (name: string | null) => void;
  selectedName?: string | null | undefined;
  language?: string | null | undefined;
  translations?: Translations | undefined;
  uri?: string | undefined;
  colorMode?: "dark" | "light" | undefined;
}

interface ComponentIconProps {
  iconSvg?: string | undefined;
  className?: string | undefined;
  kind?: string | undefined;
  size?: number | undefined;
  darkMode?: boolean | undefined;
  uri?: string | undefined;
  language?: string | null | undefined;
}

export interface SemanticKindIconContext {
  language?: string | null | undefined;
  uri?: string | null | undefined;
  className?: string | null | undefined;
  darkMode?: boolean | undefined;
  variant?: "library" | "component" | undefined;
}

export function getSemanticKindIcon(
  kind: string | undefined,
  size = 16,
  context?: SemanticKindIconContext,
): React.ReactElement {
  const k = (kind || "")
    .toLowerCase()
    .replace(/^owl2-/, "")
    .replace(/^ontology-/, "");
  switch (k) {
    case "class":
      if (context?.language || context?.uri || context?.className) {
        return (
          <LanguageIcon
            language={context.language}
            uri={context.uri}
            className={context.className}
            variant={context.variant ?? "component"}
            size={size}
            darkMode={context.darkMode ?? true}
          />
        );
      }
      return (
        <span style={{ color: "#ef4444", flexShrink: 0, display: "inline-flex" }}>
          <TagIcon size={size} />
        </span>
      );
    case "definedclass":
    case "defined_class":
      return (
        <span style={{ color: "#f59e0b", flexShrink: 0, display: "inline-flex" }}>
          <ShieldCheckIcon size={size} />
        </span>
      );
    case "objectproperty":
    case "object-property":
      return (
        <span style={{ color: "#3b82f6", flexShrink: 0, display: "inline-flex" }}>
          <GitBranchIcon size={size} />
        </span>
      );
    case "dataproperty":
    case "data-property":
    case "datatype":
      return (
        <span style={{ color: "#10b981", flexShrink: 0, display: "inline-flex" }}>
          <DatabaseIcon size={size} />
        </span>
      );
    case "individual":
    case "namedindividual":
      return (
        <span style={{ color: "#a855f7", flexShrink: 0, display: "inline-flex" }}>
          <PersonIcon size={size} />
        </span>
      );
    case "model":
    case "block":
    case "partdefinition":
    case "partusage":
      return (
        <LanguageIcon
          language={context?.language}
          uri={context?.uri}
          className={context?.className}
          variant={context?.variant ?? "component"}
          size={size}
          darkMode={context?.darkMode ?? true}
        />
      );
    case "connector":
    case "portdefinition":
    case "portusage":
      return (
        <span style={{ color: "#eab308", flexShrink: 0, display: "inline-flex" }}>
          <WorkflowIcon size={size} />
        </span>
      );
    case "record":
    case "type":
    case "attributedefinition":
      return (
        <span style={{ color: "#3b82f6", flexShrink: 0, display: "inline-flex" }}>
          <DatabaseIcon size={size} />
        </span>
      );
    case "function":
    case "algorithm":
    case "actiondefinition":
      return (
        <span style={{ color: "#c084fc", flexShrink: 0, display: "inline-flex" }}>
          <CodeIcon size={size} />
        </span>
      );
    default:
      return (
        <LanguageIcon
          language={context?.language}
          uri={context?.uri}
          className={context?.className}
          variant={context?.variant ?? "component"}
          size={size}
          darkMode={context?.darkMode ?? true}
        />
      );
  }
}

export interface ComponentDomainInfo {
  domain: string;
  color: string;
}

export function getComponentDomain(className = "", classKind = ""): ComponentDomainInfo {
  const combined = `${className} ${classKind}`.toLowerCase();
  if (
    combined.includes("analog") ||
    combined.includes("electrical") ||
    combined.includes("resistor") ||
    combined.includes("capacitor") ||
    combined.includes("inductor") ||
    combined.includes("voltage") ||
    combined.includes("ground") ||
    combined.includes("diode") ||
    combined.includes("transistor") ||
    combined.includes("opamp") ||
    combined.includes("spice") ||
    combined.includes("circuit")
  ) {
    return { domain: "Electrical", color: "#06b6d4" };
  }
  if (
    combined.includes("mechanic") ||
    combined.includes("multibody") ||
    combined.includes("rotational") ||
    combined.includes("translational") ||
    combined.includes("joint") ||
    combined.includes("inertia") ||
    combined.includes("spring") ||
    combined.includes("damper") ||
    combined.includes("mass") ||
    combined.includes("gear")
  ) {
    return { domain: "Mechanics", color: "#f59e0b" };
  }
  if (
    combined.includes("thermal") ||
    combined.includes("heattransfer") ||
    combined.includes("heat") ||
    combined.includes("temperature") ||
    combined.includes("conduction") ||
    combined.includes("radiation")
  ) {
    return { domain: "Thermal", color: "#f43f5e" };
  }
  if (
    combined.includes("block") ||
    combined.includes("continuous") ||
    combined.includes("discrete") ||
    combined.includes("logical") ||
    combined.includes("math") ||
    combined.includes("control") ||
    combined.includes("gain") ||
    combined.includes("integrator") ||
    combined.includes("limiter") ||
    combined.includes("pid")
  ) {
    return { domain: "Controls", color: "#a855f7" };
  }
  if (
    combined.includes("fluid") ||
    combined.includes("pipe") ||
    combined.includes("hydraulic") ||
    combined.includes("valve") ||
    combined.includes("tank") ||
    combined.includes("flow") ||
    combined.includes("pump")
  ) {
    return { domain: "Fluid", color: "#3b82f6" };
  }
  return { domain: "System", color: "#10b981" };
}

export const ComponentIcon = React.memo(function ComponentIcon(props: ComponentIconProps) {
  const { iconSvg: propSvg, className, kind, size = 18, darkMode, uri, language } = props;
  const cleanClassName = className?.startsWith("__LIB__:") ? className.slice("__LIB__:".length) : className;

  const [svg, setSvg] = React.useState<string | null>(
    propSvg ?? (cleanClassName ? (globalClassIconCache.get(cleanClassName) ?? null) : null),
  );

  React.useEffect(() => {
    if (propSvg) {
      setSvg(propSvg);
      if (cleanClassName) globalClassIconCache.set(cleanClassName, propSvg);
      return;
    }
    if (!cleanClassName) {
      setSvg(null);
      return;
    }
    if (globalClassIconCache.has(cleanClassName)) {
      setSvg(globalClassIconCache.get(cleanClassName) ?? null);
      return;
    }
    let cancelled = false;
    getClassIcon(cleanClassName, uri)
      .then((result) => {
        if (!cancelled) {
          setSvg(result);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSvg(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [propSvg, cleanClassName, uri]);

  const effectiveSvg = propSvg || svg;

  const sizedSvg = React.useMemo(() => {
    if (!effectiveSvg) return null;
    const displaySvg = invertSvgColors(effectiveSvg, {
      isDark: !!darkMode,
      targetBg: "#1e1e22",
      context: "icon",
      iconSizePx: size,
    });
    const rawSizedSvg = normalizeSvgForIcon(displaySvg);
    return DOMPurify.sanitize(rawSizedSvg, {
      USE_PROFILES: { svg: true, svgFilters: true },
    });
  }, [effectiveSvg, darkMode, size]);

  if (!sizedSvg) {
    return getSemanticKindIcon(kind, size - 2, {
      language,
      uri,
      className: cleanClassName,
      darkMode: !!darkMode,
      variant: "component",
    });
  }

  return (
    <div
      className="modelica-icon"
      style={{
        width: size,
        height: size,
        minWidth: size,
        minHeight: size,
        maxWidth: size,
        maxHeight: size,
        flexShrink: 0,
        overflow: "hidden",
        position: "relative",
      }}
      dangerouslySetInnerHTML={{ __html: sizedSvg }}
    />
  );
});

export interface CadPartIconProps {
  partName: string;
  displayName?: string | undefined;
  nodes: readonly DiagramNode[] | null | undefined;
  language?: string | null | undefined;
  uri?: string | undefined;
  darkMode?: boolean | undefined;
  size?: number | undefined;
}

/**
 * Renders the diagram/class SVG icon for a 3D part when matched to a diagram node,
 * falling back to the active language's component glyph for CAD-only parts.
 */
export const CadPartIcon = React.memo(function CadPartIcon({
  partName,
  displayName,
  nodes,
  language,
  uri,
  darkMode = false,
  size = 16,
}: CadPartIconProps) {
  const matched = React.useMemo(
    () => findDiagramNodeForCadPart(partName, nodes, displayName),
    [partName, nodes, displayName],
  );

  if (matched) {
    const rawClassName = matched.properties?.className;
    const rawKind = matched.properties?.classKind || rawClassName || "component";
    return (
      <ComponentIcon
        iconSvg={matched.properties?.iconSvg}
        className={rawClassName}
        kind={rawKind}
        darkMode={darkMode}
        uri={uri}
        language={language}
        size={size}
      />
    );
  }

  return (
    <LanguageIcon
      language={language}
      uri={uri}
      className={partName}
      variant="component"
      size={size}
      darkMode={darkMode}
    />
  );
});

const ComponentList = React.memo(function ComponentList(props: ComponentListProps) {
  const { components, onSelect, onHighlight, selectedName } = props;
  const { colorMode, resolvedColorMode } = useTheme();
  const isDark = props.colorMode
    ? props.colorMode === "dark"
    : colorMode === "dark" || colorMode === "night" || resolvedColorMode === "dark" || resolvedColorMode === "night";

  React.useEffect(() => {
    return () => {
      onHighlight?.(null);
    };
  }, [onHighlight]);

  if (!components) {
    return (
      <div className="p-3 text-center color-fg-muted">
        <em>{props.translations?.noClassSelected ?? "No class selected"}</em>
      </div>
    );
  }

  const validComponents = components.filter((c) => {
    if (!c.id || c.id.startsWith("__diagram_") || c.id.startsWith("solder_dot_") || c.id.startsWith("wire_crossing_"))
      return false;
    // Exclude synthetic junction dots or nodes without properties
    const shape = "shape" in c && typeof c.shape === "string" ? c.shape : undefined;
    if (!c.properties || shape === "circle") return false;
    const kind = c.properties?.classKind?.toLowerCase();
    // Exclude Modelica connectors from the top-level components list
    if (kind && kind.includes("connector")) return false;
    return true;
  });

  if (validComponents.length === 0) {
    return (
      <div
        className="p-3 text-center color-fg-muted"
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 4,
          padding: "14px 16px",
          fontSize: 12,
        }}
      >
        <span style={{ fontWeight: 500, color: "var(--fgColor-default, var(--ms-text-1))" }}>
          {props.translations?.noComponents ?? "No schematic components"}
        </span>
        <span style={{ fontSize: 11, opacity: 0.78, lineHeight: 1.4 }}>
          Drag from Libraries below or switch to Split view
        </span>
      </div>
    );
  }

  return (
    <NavList className="height-full overflow-auto" style={{ flex: 1 }}>
      {validComponents.map((component) => {
        const rawKind = component.properties?.classKind || component.properties?.className || "component";
        const nodeData =
          "data" in component && component.data && typeof component.data === "object"
            ? (component.data as { label?: string })
            : undefined;
        const displayName =
          component.properties?.name || component.properties?.description || nodeData?.label || component.id;
        const badgeStyle = getKindBadgeStyle(rawKind, true);
        const rawClassName = component.properties?.className || "";
        const shortTypeName = rawClassName.includes(".")
          ? rawClassName.split(".").pop()
          : rawClassName.toLowerCase() !== rawKind.toLowerCase()
            ? rawClassName
            : undefined;

        return (
          <NavList.Item
            key={component.id}
            as="button"
            type="button"
            aria-current={selectedName === component.id ? "page" : undefined}
            onClick={(e: React.MouseEvent) => {
              e.preventDefault();
              e.stopPropagation();
              if (component.id) onSelect(component.id);
            }}
            onMouseEnter={() => {
              if (component.id) onHighlight?.(component.id);
            }}
            onMouseLeave={() => {
              onHighlight?.(null);
            }}
            style={{
              borderRadius: 6,
              margin: "1px 6px",
              transition: "background-color 0.12s ease",
            }}
          >
            <NavList.LeadingVisual>
              <ComponentIcon
                iconSvg={component.properties?.iconSvg}
                className={rawClassName || component.properties?.className}
                kind={rawKind}
                darkMode={isDark}
                uri={props.uri}
                language={props.language}
                size={20}
              />
            </NavList.LeadingVisual>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                width: "100%",
                gap: "8px",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  flex: 1,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  fontFamily: "var(--ms-font-mono, monospace)",
                  fontWeight: selectedName === component.id ? 600 : 500,
                  fontSize: 11.5,
                  color: "var(--ms-text-1, var(--color-fg-default))",
                }}
                title={component.id ?? undefined}
              >
                {displayName}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                {shortTypeName && (
                  <span
                    style={{
                      fontSize: 10,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      color: "var(--ms-text-2, var(--color-fg-muted))",
                      background: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.04)",
                      padding: "1px 5px",
                      borderRadius: 4,
                      maxWidth: 96,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={rawClassName}
                  >
                    {shortTypeName}
                  </span>
                )}
                {!shortTypeName && badgeStyle && (
                  <span
                    style={{
                      fontSize: 9,
                      padding: "1px 6px",
                      borderRadius: 4,
                      background: badgeStyle.bg,
                      color: badgeStyle.color,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      fontWeight: 600,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      lineHeight: "15px",
                    }}
                  >
                    {badgeStyle.label ?? rawKind}
                  </span>
                )}
              </div>
            </div>
          </NavList.Item>
        );
      })}
    </NavList>
  );
});

export default ComponentList;
