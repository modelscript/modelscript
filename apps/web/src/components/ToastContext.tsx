// SPDX-License-Identifier: AGPL-3.0-or-later

import { AlertIcon, CheckCircleFillIcon, InfoIcon, XCircleFillIcon, XIcon } from "@primer/octicons-react";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import styled, { css, keyframes } from "styled-components";

const MAX_VISIBLE_TOASTS = 4;

export type ToastType = "success" | "error" | "info" | "warning";

export interface ToastOptions {
  id?: string | undefined;
  type?: ToastType | undefined;
  title?: string | undefined;
  message: React.ReactNode;
  duration?: number | undefined; // ms, defaults to 4000
  action?:
    | {
        label: string;
        onClick?: (() => void) | undefined;
        href?: string | undefined;
      }
    | undefined;
}

interface ToastItem extends ToastOptions {
  id: string;
  type: ToastType;
}

interface ToastTimerEntry {
  timerId: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number;
}

export interface ToastContextValue {
  toast: (options: string | ToastOptions) => string;
  show: (message: React.ReactNode, options?: { type?: ToastType | undefined; title?: string | undefined }) => string;
  showToast: (message: React.ReactNode, type?: ToastType, title?: string) => string;
  success: (message: React.ReactNode, title?: string) => string;
  error: (message: React.ReactNode, title?: string) => string;
  info: (message: React.ReactNode, title?: string) => string;
  warning: (message: React.ReactNode, title?: string) => string;
  dismiss: (id: string) => void;
}

export const ToastContext = createContext<ToastContextValue | null>(null);

const slideIn = keyframes`
  from {
    opacity: 0;
    transform: translateY(16px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
`;

const ToastViewport = styled.div`
  position: fixed;
  bottom: 24px;
  right: 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  z-index: 100000;
  max-width: 420px;
  width: calc(100vw - 48px);
  pointer-events: none;

  @media (max-width: 767px) {
    bottom: calc(136px + env(safe-area-inset-bottom, 0px)); /* Above mobile bottom bar and floating pill */
    right: 16px;
    left: 16px;
    width: auto;
  }
`;

const ToastCard = styled.div<{ $type: ToastType }>`
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px;
  background: var(--surface-overlay, rgba(14, 20, 36, 0.95));
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border: 1px solid var(--color-border-glass, rgba(255, 255, 255, 0.12));
  border-radius: var(--radius-lg, 12px);
  box-shadow:
    0 16px 36px -8px rgba(0, 0, 0, 0.5),
    var(--glow-card, 0 0 20px rgba(139, 92, 246, 0.12));
  color: var(--color-text-primary, #f1f5f9);
  animation: ${slideIn} 0.22s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  transition: all 0.2s ease;

  ${(props) =>
    props.$type === "success" &&
    css`
      border-left: 4px solid var(--color-status-verified, #10b981);
    `}
  ${(props) =>
    props.$type === "error" &&
    css`
      border-left: 4px solid var(--color-error, #f43f5e);
    `}
  ${(props) =>
    props.$type === "warning" &&
    css`
      border-left: 4px solid var(--color-accent-amber, #f59e0b);
    `}
  ${(props) =>
    props.$type === "info" &&
    css`
      border-left: 4px solid var(--color-accent-cyan, #06b6d4);
    `}
`;

const IconWrap = styled.div<{ $type: ToastType }>`
  flex-shrink: 0;
  margin-top: 1px;
  display: flex;
  align-items: center;
  justify-content: center;

  ${(props) =>
    props.$type === "success" &&
    css`
      color: var(--color-status-verified, #10b981);
    `}
  ${(props) =>
    props.$type === "error" &&
    css`
      color: var(--color-error, #f43f5e);
    `}
  ${(props) =>
    props.$type === "warning" &&
    css`
      color: var(--color-accent-amber, #f59e0b);
    `}
  ${(props) =>
    props.$type === "info" &&
    css`
      color: var(--color-accent-cyan, #06b6d4);
    `}
`;

const ContentWrap = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
`;

const Title = styled.div`
  font-size: 13px;
  font-weight: 700;
  color: var(--color-text-heading, #ffffff);
  line-height: 1.3;
`;

const Message = styled.div`
  font-size: 13px;
  color: var(--color-text-muted, #94a3b8);
  line-height: 1.4;
  word-break: break-word;

  a {
    color: var(--color-accent-cyan, #06b6d4);
    text-decoration: underline;
    font-weight: 500;

    &:hover {
      color: #38bdf8;
    }
  }
`;

const actionCommonStyles = css`
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid var(--color-border);
  color: var(--color-text-primary);
  border-radius: var(--radius-sm, 6px);
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  margin-top: 6px;
  align-self: flex-start;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: all 0.15s ease;

  &:hover {
    background: rgba(255, 255, 255, 0.15);
    border-color: var(--color-accent-cyan);
    color: var(--color-text-primary);
  }
`;

const ActionButton = styled.button`
  ${actionCommonStyles}
`;

const ActionLink = styled.a`
  ${actionCommonStyles}
`;

const CloseButton = styled.button`
  background: transparent;
  border: none;
  color: var(--color-text-tertiary, #64748b);
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  transition: color 0.15s ease;
  flex-shrink: 0;

  &:hover {
    color: var(--color-text-primary, #ffffff);
  }
`;

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, ToastTimerEntry>>(new Map());

  const clearToastTimer = useCallback((id: string) => {
    const entry = timersRef.current.get(id);
    if (entry?.timerId) {
      clearTimeout(entry.timerId);
    }
    timersRef.current.delete(id);
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      clearToastTimer(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    },
    [clearToastTimer],
  );

  const pauseTimer = useCallback((id: string) => {
    const entry = timersRef.current.get(id);
    if (!entry || entry.timerId === null) return;
    clearTimeout(entry.timerId);
    const elapsed = Date.now() - entry.startedAt;
    entry.remaining = Math.max(500, entry.remaining - elapsed);
    entry.timerId = null;
  }, []);

  const resumeTimer = useCallback(
    (id: string) => {
      const entry = timersRef.current.get(id);
      if (!entry || entry.timerId !== null) return;
      entry.startedAt = Date.now();
      entry.timerId = setTimeout(() => {
        dismiss(id);
      }, entry.remaining);
    },
    [dismiss],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const entry of timers.values()) {
        if (entry.timerId) {
          clearTimeout(entry.timerId);
        }
      }
      timers.clear();
    };
  }, []);

  const toast = useCallback(
    (options: string | ToastOptions) => {
      const id = typeof options === "object" && options.id ? options.id : `toast-${Date.now()}-${Math.random()}`;
      const item: ToastItem =
        typeof options === "string"
          ? { id, message: options, type: "info" }
          : {
              id,
              type: options.type || "info",
              title: options.title,
              message: options.message,
              duration: options.duration,
              action: options.action,
            };

      clearToastTimer(id);

      setToasts((prev) => {
        const filtered = prev.filter((t) => t.id !== id);
        const next = [...filtered, item];
        if (next.length > MAX_VISIBLE_TOASTS) {
          const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
          for (const oldToast of evicted) {
            clearToastTimer(oldToast.id);
          }
          return next.slice(-MAX_VISIBLE_TOASTS);
        }
        return next;
      });

      const duration = item.duration ?? 4000;
      if (duration > 0) {
        const timerId = setTimeout(() => {
          dismiss(id);
        }, duration);
        timersRef.current.set(id, {
          timerId,
          remaining: duration,
          startedAt: Date.now(),
        });
      }

      return id;
    },
    [clearToastTimer, dismiss],
  );

  const success = useCallback(
    (message: React.ReactNode, title?: string) => toast({ type: "success", message, title }),
    [toast],
  );

  const error = useCallback(
    (message: React.ReactNode, title?: string) => toast({ type: "error", message, title, duration: 6000 }),
    [toast],
  );

  const info = useCallback(
    (message: React.ReactNode, title?: string) => toast({ type: "info", message, title }),
    [toast],
  );

  const warning = useCallback(
    (message: React.ReactNode, title?: string) => toast({ type: "warning", message, title, duration: 5000 }),
    [toast],
  );

  const showToast = useCallback(
    (message: React.ReactNode, type: ToastType = "info", title?: string) => toast({ type, message, title }),
    [toast],
  );

  const show = useCallback(
    (message: React.ReactNode, options?: { type?: ToastType | undefined; title?: string | undefined }) =>
      toast({ type: options?.type || "info", message, title: options?.title }),
    [toast],
  );

  const value = useMemo(
    () => ({ toast, show, showToast, success, error, info, warning, dismiss }),
    [toast, show, showToast, success, error, info, warning, dismiss],
  );

  const visibleToasts = toasts.slice(-MAX_VISIBLE_TOASTS);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastViewport aria-live="polite" aria-atomic="true">
        {visibleToasts.map((t) => (
          <ToastCard
            key={t.id}
            $type={t.type}
            role="status"
            onMouseEnter={() => pauseTimer(t.id)}
            onMouseLeave={() => resumeTimer(t.id)}
          >
            <IconWrap $type={t.type}>
              {t.type === "success" && <CheckCircleFillIcon size={18} />}
              {t.type === "error" && <XCircleFillIcon size={18} />}
              {t.type === "warning" && <AlertIcon size={18} />}
              {t.type === "info" && <InfoIcon size={18} />}
            </IconWrap>
            <ContentWrap>
              {t.title && <Title>{t.title}</Title>}
              <Message>{t.message}</Message>
              {t.action &&
                (t.action.href ? (
                  <ActionLink
                    href={t.action.href}
                    onClick={(e) => {
                      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                        e.preventDefault();
                        if (t.action?.onClick) {
                          t.action.onClick();
                        } else if (typeof window !== "undefined" && t.action?.href) {
                          window.location.assign(t.action.href);
                        }
                      } else {
                        t.action?.onClick?.();
                      }
                      dismiss(t.id);
                    }}
                  >
                    {t.action.label}
                  </ActionLink>
                ) : (
                  <ActionButton
                    type="button"
                    onClick={() => {
                      t.action?.onClick?.();
                      dismiss(t.id);
                    }}
                  >
                    {t.action.label}
                  </ActionButton>
                ))}
            </ContentWrap>
            <CloseButton type="button" aria-label="Dismiss notification" onClick={() => dismiss(t.id)}>
              <XIcon size={14} />
            </CloseButton>
          </ToastCard>
        ))}
      </ToastViewport>
    </ToastContext.Provider>
  );
};

const fallbackToastContext: ToastContextValue = {
  toast: () => "",
  show: () => "",
  showToast: () => "",
  success: () => "",
  error: () => "",
  info: () => "",
  warning: () => "",
  dismiss: () => {},
};

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  return context || fallbackToastContext;
}
