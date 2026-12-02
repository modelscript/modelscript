// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(", ");

function isElementFocusable(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) {
    return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
  }
  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter(isElementFocusable);
}

/** Module-level LIFO stack of active focus traps so only the topmost modal handles Escape/Tab. */
const activeTrapStack: symbol[] = [];

function isInsidePrimerPortal(node: EventTarget | null, container: HTMLElement): boolean {
  if (!(node instanceof Element)) return false;
  if (container.contains(node)) return false;
  return Boolean(node.closest("#__primerPortalRoot__, [data-portal-root]"));
}

export interface UseFocusTrapOptions {
  /** Whether the focus trap is currently active. */
  isOpen: boolean;
  /** Container element that bounds keyboard Tab cycling. */
  containerRef: React.RefObject<HTMLElement | null>;
  /** Optional callback invoked when the user presses Escape. */
  onEscape?: (() => void) | undefined;
  /** Optional element to receive focus when the trap activates. */
  initialFocusRef?: React.RefObject<HTMLElement | null> | undefined;
  /** Optional element to restore focus to when the trap closes or unmounts. */
  returnFocusRef?: React.RefObject<HTMLElement | null> | undefined;
}

/**
 * Traps keyboard Tab / Shift+Tab focus within `containerRef` while `isOpen` is true,
 * invokes `onEscape` on Escape, and restores focus to the previously focused element
 * when the modal closes or unmounts.
 */
export function useFocusTrap({
  isOpen,
  containerRef,
  onEscape,
  initialFocusRef,
  returnFocusRef,
}: UseFocusTrapOptions): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;

  const returnFocusRefRef = useRef(returnFocusRef);
  returnFocusRefRef.current = returnFocusRef;

  useEffect(() => {
    if (!isOpen || typeof document === "undefined") return;

    const trapId = Symbol("focus-trap");
    activeTrapStack.push(trapId);
    const isTopmost = () => activeTrapStack.length > 0 && activeTrapStack[activeTrapStack.length - 1] === trapId;

    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = window.requestAnimationFrame(() => {
      if (!isTopmost()) return;
      const container = containerRef.current;
      if (!container) return;
      if (isInsidePrimerPortal(document.activeElement, container)) return;
      const preferred = initialFocusRefRef.current?.current;
      if (preferred && isElementFocusable(preferred)) {
        preferred.focus();
        return;
      }
      if (container.contains(document.activeElement)) return;
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0]!.focus();
      } else {
        container.focus();
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmost()) return;
      if (event.isComposing || event.defaultPrevented) return;

      const container = containerRef.current;
      if (!container) return;

      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (isInsidePrimerPortal(active, container) || isInsidePrimerPortal(event.target, container)) {
        return;
      }

      if (event.key === "Escape") {
        if (onEscapeRef.current) {
          event.preventDefault();
          event.stopImmediatePropagation();
          onEscapeRef.current();
        }
        return;
      }

      if (event.key !== "Tab") return;

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        container.focus();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      if (!active || !container.contains(active)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey) {
        if (active === first || active === container) {
          event.preventDefault();
          event.stopImmediatePropagation();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        event.stopImmediatePropagation();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);

    return () => {
      const idx = activeTrapStack.lastIndexOf(trapId);
      if (idx !== -1) {
        activeTrapStack.splice(idx, 1);
      }
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", handleKeyDown, true);

      const restoreTarget = returnFocusRefRef.current?.current ?? previouslyFocused;
      if (restoreTarget && restoreTarget.isConnected && typeof restoreTarget.focus === "function") {
        window.requestAnimationFrame(() => {
          if (restoreTarget.isConnected) {
            restoreTarget.focus();
          }
        });
      }
    };
  }, [isOpen, containerRef]);
}
