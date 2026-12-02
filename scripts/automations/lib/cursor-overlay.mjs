// SPDX-License-Identifier: AGPL-3.0-or-later
/* global window, document, requestAnimationFrame */

/**
 * World-class 2026 launch-film Playwright `addInitScript` cursor overlay:
 *   - 48px sculpted "glass-obsidian" vector pointer with crisp white rim,
 *     inner specular facet, and layered contact + ambient drop shadows
 *   - Second-order spring physics for tactile click squish/rebound overshoot
 *     and smooth velocity-reactive tilt
 *   - Lightweight Canvas2D tapered motion ribbon that appears only during
 *     fast pointer glides and vanishes cleanly at rest
 *   - Interactive hover-target lock-on halo (detects buttons, tabs, links)
 *     and active drag ring for 3D orbiting
 *   - Refined 4-layer click impact (contact flash + ModelScript cyan-teal
 *     bloom + primary shockwave ring + staggered echo ripple & micro-sparks)
 */

/**
 * @typedef {Object} CursorOverlayOptions
 * @property {number} [size=48] Cursor size in CSS pixels.
 * @property {string} [fillStart="#090d16"] Top gradient stop for the pointer body.
 * @property {string} [fillEnd="#1e293b"] Bottom gradient stop for the pointer body.
 * @property {string} [stroke="#ffffff"] High-contrast outer rim color.
 * @property {string} [brandRgb="8, 145, 178"] ModelScript brand teal-cyan RGB triplet (#0891b2).
 * @property {string} [accentRgb="56, 189, 248"] Luminous sky-cyan highlight RGB triplet (#38bdf8).
 * @property {string} [easing="cubic-bezier(0.42, 0, 0.18, 1)"] CSS cubic-bezier easing.
 */

/**
 * Installs the world-class custom cursor overlay on a Playwright BrowserContext or Page.
 *
 * @param {import("playwright").BrowserContext | import("playwright").Page} target
 * @param {CursorOverlayOptions} [options]
 */
export async function installCursorOverlay(target, options = {}) {
  const config = {
    size: options.size ?? 48,
    fillStart: options.fillStart ?? "#090d16",
    fillEnd: options.fillEnd ?? "#1e293b",
    stroke: options.stroke ?? "#ffffff",
    brandRgb: options.brandRgb ?? "8, 145, 178",
    accentRgb: options.accentRgb ?? "56, 189, 248",
    easing: options.easing ?? "cubic-bezier(0.42, 0, 0.18, 1)",
  };

  await target.addInitScript((cfg) => {
    if (window.__msCursorOverlayInstalled) return;
    window.__msCursorOverlayInstalled = true;

    const STYLE_ID = "ms-automation-cursor-style";
    const LAYER_ID = "ms-automation-cursor-layer";
    const TRAIL_ID = "ms-automation-cursor-trail";
    const HALO_ID = "ms-automation-cursor-halo";
    const RETICLE_ID = "ms-automation-cursor-reticle";
    const CURSOR_ID = "ms-automation-cursor";

    // Exact pointer tip sits at (8, 5) in the 48x48 viewBox.
    const tipOffsetX = (8 / 48) * cfg.size;
    const tipOffsetY = (5 / 48) * cfg.size;
    const haloSize = Math.round(cfg.size * 2.4);

    let layerEl = null;
    let trailCanvas = null;
    let trailCtx = null;
    let haloEl = null;
    let reticleEl = null;
    let cursorEl = null;

    let currentX = -140;
    let currentY = -140;
    let prevX = -140;
    let prevY = -140;
    let hasMoved = false;
    let isPressed = false;
    let isInteractiveHover = false;

    // Second-order spring state for tactile click squish & rebound.
    let scale = 1;
    let scaleVel = 0;
    let targetScale = 1;

    // Second-order spring state for velocity-reactive micro-tilt.
    let tilt = 0;
    let tiltVel = 0;

    // Subtle motion-trail ring buffer (points decay quickly when stationary).
    /** @type {{ x: number, y: number, t: number }[]} */
    const trailPoints = [];
    const TRAIL_LIFETIME_MS = 145;

    /**
     * Active vsync-locked spline animation driven by `window.__msGlideCursor`.
     * @type {{
     *   startX: number, startY: number,
     *   ctrlX: number, ctrlY: number,
     *   endX: number, endY: number,
     *   startTime: number, durationMs: number,
     *   x1: number, y1: number, x2: number, y2: number,
     * } | null}
     */
    let activeGlide = null;
    let rafActive = false;
    let lastTickTime = 0;
    let lastHoverCheck = 0;

    const evalCubicBezier = (t, x1, y1, x2, y2) => {
      if (t <= 0) return 0;
      if (t >= 1) return 1;
      const sample = (a, b, u) => (((1 - 3 * b + 3 * a) * u + (3 * b - 6 * a)) * u + 3 * a) * u;
      const deriv = (a, b, u) => (3 * (1 - 3 * b + 3 * a) * u + 2 * (3 * b - 6 * a)) * u + 3 * a;
      let u = t;
      for (let i = 0; i < 6; i++) {
        const err = sample(x1, x2, u) - t;
        if (Math.abs(err) < 1e-5) break;
        const d = deriv(x1, x2, u);
        if (Math.abs(d) < 1e-6) break;
        u -= err / d;
      }
      u = Math.max(0, Math.min(1, u));
      return sample(y1, y2, u);
    };

    const syncTrailCanvasSize = () => {
      if (!trailCanvas) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      if (trailCanvas.width !== Math.round(w * dpr) || trailCanvas.height !== Math.round(h * dpr)) {
        trailCanvas.width = Math.round(w * dpr);
        trailCanvas.height = Math.round(h * dpr);
        trailCanvas.style.width = `${w}px`;
        trailCanvas.style.height = `${h}px`;
        if (trailCtx) {
          trailCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
      }
    };

    const ensureMounted = () => {
      if (!document.head || !document.body) return false;

      if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = `
          html, body, body * {
            cursor: none !important;
          }

          #${LAYER_ID} {
            position: fixed;
            inset: 0;
            pointer-events: none;
            z-index: 2147483647;
            overflow: hidden;
          }

          #${TRAIL_ID} {
            position: fixed;
            inset: 0;
            pointer-events: none;
          }

          #${HALO_ID} {
            position: fixed;
            top: 0;
            left: 0;
            width: ${haloSize}px;
            height: ${haloSize}px;
            margin-left: -${(haloSize / 2).toFixed(1)}px;
            margin-top: -${(haloSize / 2).toFixed(1)}px;
            border-radius: 9999px;
            pointer-events: none;
            opacity: 0;
            will-change: transform, opacity;
            background: radial-gradient(
              circle,
              rgba(${cfg.accentRgb}, 0.22) 0%,
              rgba(${cfg.brandRgb}, 0.12) 40%,
              rgba(${cfg.brandRgb}, 0) 72%
            );
            transition: opacity 240ms ${cfg.easing};
          }

          #${HALO_ID}.is-visible {
            opacity: 1;
          }

          /* Subtle precision reticle ring that locks on over buttons/tabs and glows on drag */
          #${RETICLE_ID} {
            position: fixed;
            top: 0;
            left: 0;
            width: 34px;
            height: 34px;
            margin-left: -17px;
            margin-top: -17px;
            border-radius: 9999px;
            pointer-events: none;
            opacity: 0;
            border: 1.75px solid rgba(${cfg.accentRgb}, 0.65);
            background: radial-gradient(
              circle,
              rgba(${cfg.accentRgb}, 0.14) 0%,
              rgba(${cfg.brandRgb}, 0.04) 60%,
              transparent 100%
            );
            box-shadow: 0 0 14px 2px rgba(${cfg.accentRgb}, 0.26);
            will-change: transform, opacity;
            transition:
              opacity 180ms ${cfg.easing},
              border-color 180ms ease,
              box-shadow 180ms ease;
          }

          #${RETICLE_ID}.is-hover {
            opacity: 0.78;
          }

          #${RETICLE_ID}.is-dragging {
            opacity: 0.95;
            border-color: rgba(${cfg.accentRgb}, 0.95);
            box-shadow:
              0 0 0 2px rgba(255, 255, 255, 0.35),
              0 0 22px 4px rgba(${cfg.accentRgb}, 0.45);
          }

          #${CURSOR_ID} {
            position: fixed;
            top: 0;
            left: 0;
            width: ${cfg.size}px;
            height: ${cfg.size}px;
            margin-left: -${tipOffsetX.toFixed(2)}px;
            margin-top: -${tipOffsetY.toFixed(2)}px;
            pointer-events: none;
            user-select: none;
            opacity: 0;
            will-change: transform, opacity;
            transform: translate3d(-140px, -140px, 0) scale(1);
            transform-origin: ${tipOffsetX.toFixed(2)}px ${tipOffsetY.toFixed(2)}px;
            transition: opacity 220ms ${cfg.easing}, filter 160ms ease;
            filter:
              drop-shadow(0 12px 24px rgba(2, 6, 23, 0.32))
              drop-shadow(0 3px 7px rgba(2, 6, 23, 0.24))
              drop-shadow(0 0 8px rgba(${cfg.accentRgb}, 0.20));
          }

          #${CURSOR_ID}.is-visible {
            opacity: 1;
          }

          #${CURSOR_ID}.is-pressed {
            filter:
              drop-shadow(0 4px 10px rgba(2, 6, 23, 0.42))
              drop-shadow(0 0 18px rgba(${cfg.accentRgb}, 0.62));
          }

          /* Click Layer 1: White-hot precision contact dot */
          .ms-click-core {
            position: fixed;
            top: 0;
            left: 0;
            width: 18px;
            height: 18px;
            margin-left: -9px;
            margin-top: -9px;
            border-radius: 9999px;
            pointer-events: none;
            background: radial-gradient(
              circle,
              rgba(255, 255, 255, 1) 0%,
              rgba(${cfg.accentRgb}, 0.92) 48%,
              rgba(${cfg.accentRgb}, 0) 80%
            );
            will-change: transform, opacity;
            animation: ms-click-core-anim 340ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
          }

          /* Click Layer 2: Soft ModelScript brand bloom */
          .ms-click-bloom {
            position: fixed;
            top: 0;
            left: 0;
            width: 44px;
            height: 44px;
            margin-left: -22px;
            margin-top: -22px;
            border-radius: 9999px;
            pointer-events: none;
            background: radial-gradient(
              circle,
              rgba(${cfg.accentRgb}, 0.62) 0%,
              rgba(${cfg.brandRgb}, 0.34) 44%,
              rgba(${cfg.brandRgb}, 0) 76%
            );
            will-change: transform, opacity;
            animation: ms-click-bloom-anim 560ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
          }

          /* Click Layer 3: Crisp luminous primary shockwave ring */
          .ms-click-ring {
            position: fixed;
            top: 0;
            left: 0;
            width: 34px;
            height: 34px;
            margin-left: -17px;
            margin-top: -17px;
            border-radius: 9999px;
            pointer-events: none;
            border: 2.75px solid rgba(${cfg.accentRgb}, 0.96);
            box-shadow:
              0 0 0 1.5px rgba(255, 255, 255, 0.7),
              0 0 24px 6px rgba(${cfg.accentRgb}, 0.48),
              inset 0 0 12px 2px rgba(${cfg.brandRgb}, 0.32);
            will-change: transform, opacity;
            animation: ms-click-ring-anim 700ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
          }

          /* Click Layer 4: Staggered outer echo ripple */
          .ms-click-echo {
            position: fixed;
            top: 0;
            left: 0;
            width: 36px;
            height: 36px;
            margin-left: -18px;
            margin-top: -18px;
            border-radius: 9999px;
            pointer-events: none;
            border: 1.75px solid rgba(${cfg.brandRgb}, 0.75);
            box-shadow: 0 0 26px 4px rgba(${cfg.accentRgb}, 0.28);
            opacity: 0;
            will-change: transform, opacity;
            animation: ms-click-echo-anim 820ms cubic-bezier(0.16, 1, 0.3, 1) 70ms forwards;
          }

          /* Click Layer 5: Delicate radial light sparks */
          .ms-click-spark {
            position: fixed;
            top: 0;
            left: 0;
            width: 6px;
            height: 6px;
            margin-left: -3px;
            margin-top: -3px;
            border-radius: 9999px;
            pointer-events: none;
            background: rgba(255, 255, 255, 0.96);
            box-shadow: 0 0 10px 2px rgba(${cfg.accentRgb}, 0.85);
            will-change: transform, opacity;
            animation: ms-click-spark-anim 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
          }

          @keyframes ms-click-core-anim {
            0% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(0.35);
              opacity: 1;
            }
            100% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(2.1);
              opacity: 0;
            }
          }

          @keyframes ms-click-bloom-anim {
            0% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(0.25);
              opacity: 0.95;
            }
            38% {
              opacity: 0.72;
            }
            100% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(2.85);
              opacity: 0;
            }
          }

          @keyframes ms-click-ring-anim {
            0% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(0.32);
              opacity: 1;
            }
            38% {
              opacity: 0.88;
            }
            100% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(3.5);
              opacity: 0;
            }
          }

          @keyframes ms-click-echo-anim {
            0% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(0.42);
              opacity: 0.82;
            }
            100% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(4.35);
              opacity: 0;
            }
          }

          @keyframes ms-click-spark-anim {
            0% {
              transform: translate3d(var(--ms-x), var(--ms-y), 0) scale(1);
              opacity: 1;
            }
            100% {
              transform: translate3d(
                calc(var(--ms-x) + var(--ms-dx)),
                calc(var(--ms-y) + var(--ms-dy)),
                0
              ) scale(0.15);
              opacity: 0;
            }
          }
        `;
        document.head.appendChild(style);
      }

      layerEl = document.getElementById(LAYER_ID);
      if (!layerEl) {
        layerEl = document.createElement("div");
        layerEl.id = LAYER_ID;
        layerEl.setAttribute("aria-hidden", "true");
        document.body.appendChild(layerEl);
      }

      trailCanvas = document.getElementById(TRAIL_ID);
      if (!trailCanvas) {
        trailCanvas = document.createElement("canvas");
        trailCanvas.id = TRAIL_ID;
        layerEl.appendChild(trailCanvas);
        trailCtx = trailCanvas.getContext("2d");
        syncTrailCanvasSize();
      }

      haloEl = document.getElementById(HALO_ID);
      if (!haloEl) {
        haloEl = document.createElement("div");
        haloEl.id = HALO_ID;
        layerEl.appendChild(haloEl);
      }

      reticleEl = document.getElementById(RETICLE_ID);
      if (!reticleEl) {
        reticleEl = document.createElement("div");
        reticleEl.id = RETICLE_ID;
        layerEl.appendChild(reticleEl);
      }

      cursorEl = document.getElementById(CURSOR_ID);
      if (!cursorEl) {
        cursorEl = document.createElement("div");
        cursorEl.id = CURSOR_ID;
        cursorEl.innerHTML = `
          <svg
            width="${cfg.size}"
            height="${cfg.size}"
            viewBox="0 0 48 48"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <linearGradient id="ms-cursor-body" x1="8" y1="5" x2="36" y2="39" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="${cfg.fillStart}" />
                <stop offset="55%" stop-color="#131c2e" />
                <stop offset="100%" stop-color="${cfg.fillEnd}" />
              </linearGradient>
              <linearGradient id="ms-cursor-glass" x1="9" y1="6" x2="26" y2="26" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="rgba(255,255,255,0.34)" />
                <stop offset="60%" stop-color="rgba(${cfg.accentRgb},0.14)" />
                <stop offset="100%" stop-color="rgba(255,255,255,0)" />
              </linearGradient>
              <linearGradient id="ms-cursor-inner-rim" x1="8" y1="5" x2="35" y2="36" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="rgba(${cfg.accentRgb},0.72)" />
                <stop offset="100%" stop-color="rgba(${cfg.brandRgb},0.18)" />
              </linearGradient>
            </defs>
            <!-- Sculpted 2026 pointer body with crisp high-contrast white rim -->
            <path
              d="M8.5 5.6C8.1 4.4 9.3 3.4 10.4 4.1L38.6 21.4C39.8 22.1 39.4 23.9 38.0 24.2L26.0 27.1C25.2 27.3 24.5 27.9 24.2 28.7L18.9 40.2C18.3 41.4 16.5 41.2 16.1 39.8L8.5 5.6Z"
              fill="url(#ms-cursor-body)"
              stroke="${cfg.stroke}"
              stroke-width="3.0"
              stroke-linejoin="round"
            />
            <!-- Subtle inner brand rim & diagonal glass sheen -->
            <path
              d="M10.9 7.8L34.0 22.0L24.4 24.3C23.4 24.6 22.6 25.3 22.1 26.2L17.9 35.5L10.9 7.8Z"
              fill="url(#ms-cursor-glass)"
              stroke="url(#ms-cursor-inner-rim)"
              stroke-width="0.9"
              stroke-linejoin="round"
            />
          </svg>
        `;
        layerEl.appendChild(cursorEl);
      }

      return true;
    };

    const updateHoverState = (now) => {
      if (now - lastHoverCheck < 50) return;
      lastHoverCheck = now;
      if (typeof document.elementFromPoint !== "function") return;
      const el = document.elementFromPoint(currentX, currentY);
      isInteractiveHover = Boolean(
        el && el.closest('button, a, [role="tab"], [role="button"], input, select, summary'),
      );
    };

    const drawTrail = (now) => {
      if (!trailCtx || !trailCanvas) return;
      syncTrailCanvasSize();

      // Prune expired points.
      while (trailPoints.length > 0 && now - trailPoints[0].t > TRAIL_LIFETIME_MS) {
        trailPoints.shift();
      }

      const w = window.innerWidth;
      const h = window.innerHeight;
      trailCtx.clearRect(0, 0, w, h);

      if (trailPoints.length < 3) return;

      trailCtx.lineCap = "round";
      trailCtx.lineJoin = "round";
      for (let i = 1; i < trailPoints.length; i++) {
        const p0 = trailPoints[i - 1];
        const p1 = trailPoints[i];
        const age = (now - p1.t) / TRAIL_LIFETIME_MS;
        const life = Math.max(0, 1 - age);
        const segDist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        // Only show the gossamer light ribbon when actually gliding.
        if (segDist < 1.2) continue;
        const alpha = life * life * 0.28;
        const width = 1.5 + life * 6.5;
        trailCtx.beginPath();
        trailCtx.moveTo(p0.x, p0.y);
        trailCtx.lineTo(p1.x, p1.y);
        trailCtx.strokeStyle = `rgba(${cfg.accentRgb}, ${alpha.toFixed(3)})`;
        trailCtx.lineWidth = width;
        trailCtx.stroke();
      }
    };

    const paint = (now) => {
      if (!cursorEl) return;
      cursorEl.style.transform = `translate3d(${currentX.toFixed(2)}px, ${currentY.toFixed(2)}px, 0) rotate(${tilt.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
      if (haloEl) {
        const haloScale = isInteractiveHover ? 1.12 : 1.0;
        haloEl.style.transform = `translate3d(${currentX.toFixed(2)}px, ${currentY.toFixed(2)}px, 0) scale(${haloScale})`;
      }
      if (reticleEl) {
        const rScale = isPressed ? 0.88 : isInteractiveHover ? 1.0 : 0.72;
        reticleEl.style.transform = `translate3d(${currentX.toFixed(2)}px, ${currentY.toFixed(2)}px, 0) scale(${rScale})`;
        reticleEl.classList.toggle("is-hover", hasMoved && isInteractiveHover && !isPressed);
        reticleEl.classList.toggle("is-dragging", hasMoved && isPressed);
      }
      if (hasMoved) {
        if (!cursorEl.classList.contains("is-visible")) cursorEl.classList.add("is-visible");
        if (haloEl && !haloEl.classList.contains("is-visible")) haloEl.classList.add("is-visible");
      }
      drawTrail(now);
    };

    const tick = (now) => {
      if (!cursorEl) {
        rafActive = false;
        return;
      }

      const dtSec = lastTickTime ? Math.min(0.032, Math.max(0.004, (now - lastTickTime) / 1000)) : 1 / 60;
      lastTickTime = now;

      let keepRunning = false;
      prevX = currentX;
      prevY = currentY;

      if (activeGlide) {
        const g = activeGlide;
        const elapsed = Math.max(0, now - g.startTime);
        const linearT = g.durationMs > 0 ? Math.min(1, elapsed / g.durationMs) : 1;
        const t = evalCubicBezier(linearT, g.x1, g.y1, g.x2, g.y2);
        const inv = 1 - t;
        currentX = inv * inv * g.startX + 2 * inv * t * g.ctrlX + t * t * g.endX;
        currentY = inv * inv * g.startY + 2 * inv * t * g.ctrlY + t * t * g.endY;

        if (linearT >= 1) {
          currentX = g.endX;
          currentY = g.endY;
          activeGlide = null;
        } else {
          keepRunning = true;
        }
      }

      const vx = currentX - prevX;
      const vy = currentY - prevY;
      const speed = Math.hypot(vx, vy);
      if (hasMoved && speed > 1.5) {
        trailPoints.push({ x: currentX, y: currentY, t: now });
        if (trailPoints.length > 22) trailPoints.shift();
      }
      if (trailPoints.length > 0) {
        keepRunning = true;
      }

      // Second-order spring for natural velocity-reactive tilt (±8 deg max).
      const targetTilt = Math.max(-8, Math.min(8, vx * 0.48));
      const tiltAccel = (targetTilt - tilt) * 190 - tiltVel * 22;
      tiltVel += tiltAccel * dtSec;
      tilt += tiltVel * dtSec;
      if (Math.abs(targetTilt - tilt) > 0.04 || Math.abs(tiltVel) > 0.1) {
        keepRunning = true;
      } else {
        tilt = targetTilt;
        tiltVel = 0;
      }

      // Second-order spring for tactile click squish & crisp micro-rebound.
      const scaleAccel = (targetScale - scale) * 420 - scaleVel * 26;
      scaleVel += scaleAccel * dtSec;
      scale += scaleVel * dtSec;
      if (Math.abs(targetScale - scale) > 0.0015 || Math.abs(scaleVel) > 0.01) {
        keepRunning = true;
      } else {
        scale = targetScale;
        scaleVel = 0;
      }

      updateHoverState(now);
      paint(now);

      if (keepRunning) {
        requestAnimationFrame(tick);
      } else {
        rafActive = false;
        lastTickTime = 0;
      }
    };

    const ensureLoop = () => {
      if (!rafActive) {
        rafActive = true;
        lastTickTime = performance.now();
        requestAnimationFrame(tick);
      }
    };

    /**
     * Starts a vsync-locked 60fps cubic-bezier spline glide on the compositor thread.
     */
    window.__msGlideCursor = (params) => {
      if (!ensureMounted()) return;
      const startX = hasMoved ? currentX : params.startX;
      const startY = hasMoved ? currentY : params.startY;
      currentX = startX;
      currentY = startY;
      prevX = startX;
      prevY = startY;
      hasMoved = true;
      activeGlide = {
        startX,
        startY,
        ctrlX: params.ctrlX,
        ctrlY: params.ctrlY,
        endX: params.endX,
        endY: params.endY,
        startTime: performance.now(),
        durationMs: params.durationMs,
        x1: params.x1 ?? 0.42,
        y1: params.y1 ?? 0,
        x2: params.x2 ?? 0.18,
        y2: params.y2 ?? 1,
      };
      ensureLoop();
    };

    const spawnEffectEl = (className, x, y, fallbackMs, extraVars) => {
      if (!layerEl) return;
      const el = document.createElement("div");
      el.className = className;
      el.style.setProperty("--ms-x", `${x}px`);
      el.style.setProperty("--ms-y", `${y}px`);
      if (extraVars) {
        for (const [k, v] of Object.entries(extraVars)) {
          el.style.setProperty(k, v);
        }
      }
      layerEl.appendChild(el);
      el.addEventListener("animationend", () => el.remove(), { once: true });
      window.setTimeout(() => {
        if (el.isConnected) el.remove();
      }, fallbackMs);
    };

    const spawnClickBurst = (x, y) => {
      if (!ensureMounted() || !layerEl) return;
      spawnEffectEl("ms-click-core", x, y, 500);
      spawnEffectEl("ms-click-bloom", x, y, 750);
      spawnEffectEl("ms-click-ring", x, y, 920);
      spawnEffectEl("ms-click-echo", x, y, 1100);

      // 6 delicate radial light motes emanating cleanly from the click point.
      const sparkCount = 6;
      const baseAngle = -Math.PI / 6;
      for (let i = 0; i < sparkCount; i++) {
        const angle = baseAngle + (i * Math.PI * 2) / sparkCount;
        const radius = i % 2 === 0 ? 44 : 34;
        spawnEffectEl("ms-click-spark", x, y, 650, {
          "--ms-dx": `${(Math.cos(angle) * radius).toFixed(1)}px`,
          "--ms-dy": `${(Math.sin(angle) * radius).toFixed(1)}px`,
        });
      }
    };

    const onPointerMove = (event) => {
      if (!ensureMounted()) return;
      const now = performance.now();
      if (!hasMoved) {
        currentX = event.clientX;
        currentY = event.clientY;
        prevX = currentX;
        prevY = currentY;
        hasMoved = true;
        updateHoverState(now);
        paint(now);
        return;
      }
      if (activeGlide) return;
      currentX = event.clientX;
      currentY = event.clientY;
      ensureLoop();
    };

    const onPointerDown = (event) => {
      if (!ensureMounted()) return;
      activeGlide = null;
      currentX = event.clientX;
      currentY = event.clientY;
      hasMoved = true;
      isPressed = true;
      targetScale = 0.8;
      if (cursorEl) cursorEl.classList.add("is-pressed");
      ensureLoop();
      spawnClickBurst(currentX, currentY);
    };

    const onPointerUp = () => {
      isPressed = false;
      targetScale = 1;
      // Add a crisp upward spring impulse for a subtle physical rebound overshoot.
      scaleVel = 1.6;
      if (cursorEl) cursorEl.classList.remove("is-pressed");
      ensureLoop();
    };

    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("mousemove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointerup", onPointerUp, { capture: true, passive: true });
    window.addEventListener("resize", syncTrailCanvasSize, { passive: true });

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", ensureMounted, { once: true });
    } else {
      ensureMounted();
    }
  }, config);
}
