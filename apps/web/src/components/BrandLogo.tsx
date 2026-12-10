// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { useTheme } from "../theme";

export interface BrandMarkProps {
  size?: number;
  logoUrl?: string | undefined;
  alt?: string | undefined;
  accentColor?: string | undefined;
}

/**
 * Renders the theme-aware ModelScript logo mark inside a rounded tile,
 * or a custom white-label image if `logoUrl` is configured.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ size = 36, logoUrl, alt = "ModelScript" }) => {
  const { theme } = useTheme();
  const trimmedUrl = (logoUrl || "").trim();
  const safeLogoUrl = React.useMemo(() => {
    if (!trimmedUrl) return null;
    // Allow safe http/https, relative paths, or safe data image URIs
    if (/^(?:https?:\/\/|\/(?!\/)|\.\/|data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,)/i.test(trimmedUrl)) {
      try {
        return encodeURI(decodeURI(trimmedUrl));
      } catch {
        return encodeURI(trimmedUrl);
      }
    }
    return null;
  }, [trimmedUrl]);

  const isCustomLogo =
    Boolean(safeLogoUrl) &&
    safeLogoUrl !== "/ms-logo.png" &&
    safeLogoUrl !== "/ms-logo-on-dark.png" &&
    safeLogoUrl !== "/network-logo.svg";

  const defaultLogoSrc = theme === "dark" ? "/ms-logo-on-dark.png" : "/ms-logo.png";
  const resolvedSrc = isCustomLogo && safeLogoUrl ? safeLogoUrl : defaultLogoSrc;

  return (
    <div
      className={isCustomLogo ? "modelscript-mark modelscript-mark--custom" : "modelscript-mark"}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        minWidth: `${size}px`,
        minHeight: `${size}px`,
        borderRadius: `${Math.round(size * 0.12)}px`,
      }}
    >
      <img
        src={resolvedSrc}
        alt={alt}
        width={size}
        height={size}
        style={{ width: `${size}px`, height: `${size}px`, objectFit: "cover", display: "block" }}
      />
    </div>
  );
};

export default BrandMark;
