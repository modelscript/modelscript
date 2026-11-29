// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import InvertedSvg from "../../../components/InvertedSvg";
import { encodePackagePath } from "../../../util/url";
import { inferPackageDomains } from "../constants";

export interface PackageIconProps {
  name: string;
  version: string;
  domains?: string[] | undefined;
  description?: string | null | undefined;
  size?: number | undefined;
}

interface DomainThemeSpec {
  bg: string;
  border: string;
  color: string;
  ext: string;
}

function getDomainTheme(primaryDomain: string): DomainThemeSpec {
  switch (primaryDomain) {
    case "power":
    case "power-energy":
    case "electrical-power":
    case "pscad":
      return {
        bg: "linear-gradient(135deg, rgba(2, 132, 199, 0.16) 0%, rgba(6, 182, 212, 0.08) 100%)",
        border: "rgba(2, 132, 199, 0.35)",
        color: "#0284c7",
        ext: "PSCX",
      };
    case "robotics":
    case "mobility-auto":
    case "mobility-systems":
    case "urdf":
      return {
        bg: "linear-gradient(135deg, rgba(5, 150, 105, 0.16) 0%, rgba(16, 185, 129, 0.08) 100%)",
        border: "rgba(5, 150, 105, 0.35)",
        color: "#059669",
        ext: "URDF",
      };
    case "hydraulics":
    case "fluids-process":
    case "epanet":
    case "swmm":
      return {
        bg: "linear-gradient(135deg, rgba(14, 165, 233, 0.16) 0%, rgba(56, 189, 248, 0.08) 100%)",
        border: "rgba(14, 165, 233, 0.35)",
        color: "#0284c7",
        ext: "INP",
      };
    case "verification":
      return {
        bg: "linear-gradient(135deg, rgba(79, 70, 229, 0.16) 0%, rgba(129, 140, 248, 0.08) 100%)",
        border: "rgba(79, 70, 229, 0.35)",
        color: "#4f46e5",
        ext: "VERIF",
      };
    case "cad":
    case "cad-structures":
    case "step":
    case "scad":
      return {
        bg: "linear-gradient(135deg, rgba(8, 145, 178, 0.16) 0%, rgba(6, 182, 212, 0.08) 100%)",
        border: "rgba(8, 145, 178, 0.35)",
        color: "#0891b2",
        ext: primaryDomain === "scad" ? "SCAD" : "STEP",
      };
    case "sysml2":
    case "sysml":
      return {
        bg: "linear-gradient(135deg, rgba(147, 51, 234, 0.16) 0%, rgba(168, 85, 247, 0.08) 100%)",
        border: "rgba(147, 51, 234, 0.35)",
        color: "#9333ea",
        ext: "SYSML",
      };
    case "fmu":
    case "ssp":
      return {
        bg: "linear-gradient(135deg, rgba(225, 29, 72, 0.16) 0%, rgba(244, 63, 94, 0.08) 100%)",
        border: "rgba(225, 29, 72, 0.35)",
        color: "#e11d48",
        ext: primaryDomain === "fmu" ? "FMU" : "SSP",
      };
    case "dataset":
    case "csv":
      return {
        bg: "linear-gradient(135deg, rgba(37, 99, 235, 0.16) 0%, rgba(59, 130, 246, 0.08) 100%)",
        border: "rgba(37, 99, 235, 0.35)",
        color: "#2563eb",
        ext: "CSV",
      };
    case "life-sciences":
    case "sbml":
      return {
        bg: "linear-gradient(135deg, rgba(16, 185, 129, 0.16) 0%, rgba(5, 150, 105, 0.08) 100%)",
        border: "rgba(16, 185, 129, 0.35)",
        color: "#10b981",
        ext: "SBML",
      };
    case "systems-physics":
    case "modelica":
    default:
      return {
        bg: "linear-gradient(135deg, rgba(217, 119, 6, 0.16) 0%, rgba(245, 158, 11, 0.08) 100%)",
        border: "rgba(217, 119, 6, 0.35)",
        color: "#d97706",
        ext: "MO",
      };
  }
}

export const PackageIcon: React.FC<PackageIconProps> = ({ name, version, domains, description, size = 40 }) => {
  const rootClassName = name.includes("/") ? name.split("/")[1]! : name;
  const resolvedDomains = inferPackageDomains({ name, domains, description });
  const primaryDomain = resolvedDomains[0] || "modelica";
  const theme = getDomainTheme(primaryDomain);
  const labelScale = theme.ext.length <= 2 ? 0.36 : theme.ext.length === 3 ? 0.3 : theme.ext.length === 4 ? 0.25 : 0.21;
  const fontSize = Math.max(8, Math.round(size * labelScale));

  const fallbackBox = (
    <div
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: "10px",
        background: theme.bg,
        border: `1px solid ${theme.border}`,
        color: theme.color,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        fontWeight: 700,
        fontSize,
        lineHeight: 1,
        letterSpacing: "0.02em",
        userSelect: "none",
      }}
    >
      {theme.ext}
    </div>
  );

  const iconUrl = `/api/v1/libraries/${encodePackagePath(name)}/${encodeURIComponent(version)}/classes/${encodeURIComponent(rootClassName)}/icon.svg`;

  return (
    <InvertedSvg
      src={iconUrl}
      alt={`${name} icon`}
      width={size}
      height={size}
      style={{ flexShrink: 0 }}
      fallback={fallbackBox}
    />
  );
};
