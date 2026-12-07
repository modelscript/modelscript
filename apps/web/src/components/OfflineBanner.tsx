// SPDX-License-Identifier: AGPL-3.0-or-later

import { CloudOfflineIcon, ZapIcon } from "@primer/octicons-react";
import React, { useEffect, useState } from "react";
import styled, { keyframes } from "styled-components";

const slideDown = keyframes`
  from {
    transform: translate(-50%, -20px);
    opacity: 0;
  }
  to {
    transform: translate(-50%, 0);
    opacity: 1;
  }
`;

const BannerContainer = styled.div`
  position: fixed;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 9999;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-radius: 999px;
  background: var(--surface-overlay, rgba(22, 27, 34, 0.95));
  border: 1px solid rgba(210, 153, 34, 0.45);
  box-shadow: var(--ms-shadow-pop, 0 8px 24px rgba(0, 0, 0, 0.4));
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  font-size: 12px;
  font-weight: 500;
  color: var(--color-text-primary, var(--ms-text-1));
  animation: ${slideDown} 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  pointer-events: none;
`;

const WarningDot = styled.span`
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: #d29922;
  box-shadow: 0 0 8px #d29922;
`;

export const OfflineBanner: React.FC = () => {
  const [isOffline, setIsOffline] = useState(typeof navigator !== "undefined" ? !navigator.onLine : false);
  const [isApiUnreachable, setIsApiUnreachable] = useState(false);

  useEffect(() => {
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    const handleApiUnreachable = (event: Event) => {
      const unreachable = Boolean((event as CustomEvent<{ unreachable?: boolean }>).detail?.unreachable);
      setIsApiUnreachable(unreachable);
      if (clearTimer) {
        clearTimeout(clearTimer);
        clearTimer = null;
      }
      if (unreachable) {
        clearTimer = setTimeout(() => {
          setIsApiUnreachable(false);
          clearTimer = null;
        }, 12_000);
      }
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("modelscript:api-unreachable", handleApiUnreachable);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("modelscript:api-unreachable", handleApiUnreachable);
      if (clearTimer) clearTimeout(clearTimer);
    };
  }, []);

  if (!isOffline && !isApiUnreachable) return null;

  return (
    <BannerContainer role="status" aria-live="polite">
      <WarningDot />
      <CloudOfflineIcon size={14} fill="#d29922" />
      <span>
        {isOffline ? "Offline Mode — Viewing cached models & packages." : "API temporarily unreachable — retrying…"}
      </span>
      <span style={{ color: "var(--color-fg-muted)", display: "inline-flex", alignItems: "center", gap: "3px" }}>
        <ZapIcon size={12} fill="#06b6d4" /> Local WASM active
      </span>
    </BannerContainer>
  );
};

export default OfflineBanner;
