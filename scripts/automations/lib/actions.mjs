// SPDX-License-Identifier: AGPL-3.0-or-later
/* global window, requestAnimationFrame */

/**
 * Choreographed Playwright interaction helpers for smooth, natural-looking
 * 60fps product demo recordings.
 *
 * Every pointer move triggers a vsync-locked 60fps cubic-bezier spline in the
 * cursor overlay while simultaneously dispatching 30 paced Playwright mouse
 * steps along the exact same curve so hover states, tooltips, and 3D drags
 * stay in perfect lockstep with zero CDP jitter.
 */

export const DEFAULT_MOUSE_STEPS = 30;

/**
 * Evaluates a 1D cubic-bezier easing curve `(x1, y1, x2, y2)` at progress `t ∈ [0, 1]`.
 *
 * Default `(0.42, 0, 0.18, 1)` accelerates smoothly from rest and glides to a
 * gentle precision stop — mimicking natural human hand motion.
 *
 * @param {number} t
 * @param {number} [x1=0.42]
 * @param {number} [y1=0.0]
 * @param {number} [x2=0.18]
 * @param {number} [y2=1.0]
 * @returns {number}
 */
function cubicBezierEase(t, x1 = 0.42, y1 = 0.0, x2 = 0.18, y2 = 1.0) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;

  const sampleCurve = (a, b, u) => (((1 - 3 * b + 3 * a) * u + (3 * b - 6 * a)) * u + 3 * a) * u;
  const sampleDeriv = (a, b, u) => (3 * (1 - 3 * b + 3 * a) * u + 2 * (3 * b - 6 * a)) * u + 3 * a;

  let u = t;
  for (let i = 0; i < 6; i++) {
    const err = sampleCurve(x1, x2, u) - t;
    if (Math.abs(err) < 1e-5) break;
    const d = sampleDeriv(x1, x2, u);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
  }
  u = Math.max(0, Math.min(1, u));
  return sampleCurve(y1, y2, u);
}

/**
 * Computes a gentle quadratic Bezier control point for a natural curved mouse path.
 *
 * @param {number} startX
 * @param {number} startY
 * @param {number} endX
 * @param {number} endY
 * @param {number | undefined} arcOverride
 */
function computeArcControlPoint(startX, startY, endX, endY, arcOverride) {
  const dx = endX - startX;
  const dy = endY - startY;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) {
    return { ctrlX: endX, ctrlY: endY };
  }
  // Subtle organic curve (6% of distance, capped at 48px), curving gently downward/outward.
  const arc = arcOverride ?? Math.min(48, dist * 0.075);
  const nx = -dy / dist;
  const ny = dx / dist;
  const sign = ny >= 0 ? 1 : -1;
  return {
    ctrlX: (startX + endX) / 2 + nx * arc * sign,
    ctrlY: (startY + endY) / 2 + ny * arc * sign,
  };
}

/**
 * High-level pointer and scroll choreographer wrapping a Playwright `Page`.
 */
export class Choreographer {
  /**
   * @param {import("playwright").Page} page
   * @param {{ defaultSteps?: number, log?: (msg: string) => void, clock?: () => number }} [options]
   */
  constructor(page, options = {}) {
    this.page = page;
    this.defaultSteps = options.defaultSteps ?? DEFAULT_MOUSE_STEPS;
    this.log = options.log ?? ((msg) => console.log(`  [scene] ${msg}`));
    this._createdAt = Date.now();
    this.clock = options.clock ?? (() => Date.now() - this._createdAt);
    /** @type {Array<Record<string, unknown>>} */
    this.events = [];
    this.x = 960;
    this.y = 540;
  }

  /**
   * Records a timestamped capture event for timeline assembly.
   *
   * @param {Record<string, unknown>} event
   */
  recordEvent(event) {
    const tMs = typeof event.tMs === "number" ? event.tMs : Math.round(this.clock());
    const entry = { ...event, tMs };
    this.events.push(entry);
    return entry;
  }

  /**
   * Marks a named editorial scene beat in the timeline.
   *
   * @param {string} id
   * @param {{
   *   label?: string,
   *   narration?: string,
   *   callout?: { title?: string, subtitle?: string, position?: string } | string,
   *   zoom?: { scale?: number, focus?: string | { x: number, y: number } },
   * }} [meta]
   */
  scene(id, meta = {}) {
    const label = meta.label ?? id;
    this.recordEvent({
      type: "scene",
      id,
      label,
      narration: meta.narration,
      callout: meta.callout,
      zoom: meta.zoom,
    });
    this.log(`Scene [${id}]: ${label}`);
  }

  /**
   * Wraps an asynchronous loading/waiting span so assembly can trim or speed-ramp it.
   *
   * @template T
   * @param {string} label
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async waitSpan(label, fn) {
    const startMs = Math.round(this.clock());
    try {
      return await fn();
    } finally {
      const endMs = Math.round(this.clock());
      this.events.push({
        type: "wait",
        label,
        startMs,
        endMs,
        tMs: startMs,
      });
    }
  }

  /**
   * Wraps a loading spinner, blank warmup, or transition span to be hard-cut during assembly.
   *
   * @template T
   * @param {string} label
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async cutSpan(label, fn) {
    const startMs = Math.round(this.clock());
    try {
      return await fn();
    } finally {
      const endMs = Math.round(this.clock());
      this.events.push({
        type: "cut",
        label,
        startMs,
        endMs,
        tMs: startMs,
      });
    }
  }

  /**
   * Returns a shallow copy of all recorded choreography events.
   *
   * @returns {Array<Record<string, unknown>>}
   */
  getEvents() {
    return [...this.events];
  }

  /**
   * Initializes the cursor at a visible starting point on screen.
   *
   * @param {number} [x=960]
   * @param {number} [y=220]
   */
  async primeCursor(x = 960, y = 220) {
    this.x = x;
    this.y = y;
    await this.page.mouse.move(x, y, { steps: 1 });
  }

  /**
   * Moves the mouse smoothly to `(x, y)` using `steps: 30` along a natural
   * ease-in-out cubic-bezier trajectory (`0.42, 0, 0.18, 1`), synchronized with
   * a vsync-locked 60fps spline in the custom cursor overlay.
   *
   * @param {number} x
   * @param {number} y
   * @param {{
   *   steps?: number,
   *   durationMs?: number,
   *   arc?: number,
   *   bezier?: [number, number, number, number],
   * }} [options]
   */
  async moveTo(x, y, options = {}) {
    const steps = Math.max(1, options.steps ?? this.defaultSteps);
    const startX = this.x;
    const startY = this.y;
    const dist = Math.hypot(x - startX, y - startY);

    if (dist < 1) {
      await this.page.mouse.move(x, y, { steps: 1 });
      this.x = x;
      this.y = y;
      return;
    }

    // Distance-proportional duration (520ms–980ms) for relaxed, natural travel.
    const durationMs = options.durationMs ?? Math.round(Math.min(980, Math.max(520, 380 + dist * 0.55)));
    const [x1, y1, x2, y2] = options.bezier ?? [0.42, 0, 0.18, 1];
    const { ctrlX, ctrlY } = computeArcControlPoint(startX, startY, x, y, options.arc);

    // Kick off the vsync-locked 60fps visual spline in the page compositor.
    await this.page
      .evaluate(
        (params) => {
          if (typeof window.__msGlideCursor === "function") {
            window.__msGlideCursor(params);
          }
        },
        { startX, startY, ctrlX, ctrlY, endX: x, endY: y, durationMs, x1, y1, x2, y2 },
      )
      .catch(() => {});

    // Simultaneously dispatch `steps` (default 30) paced Playwright mouse events along the same curve.
    const startTime = Date.now();
    for (let i = 1; i <= steps; i++) {
      const linearT = i / steps;
      const t = cubicBezierEase(linearT, x1, y1, x2, y2);
      const inv = 1 - t;
      const px = inv * inv * startX + 2 * inv * t * ctrlX + t * t * x;
      const py = inv * inv * startY + 2 * inv * t * ctrlY + t * t * y;

      await this.page.mouse.move(px, py, { steps: 1 });

      const remaining = linearT * durationMs - (Date.now() - startTime);
      if (remaining > 1) {
        await this.page.waitForTimeout(remaining);
      }
    }

    // Ensure the visual spline has cleanly reached its exact resting point.
    const tail = durationMs - (Date.now() - startTime);
    if (tail > 0) {
      await this.page.waitForTimeout(tail + 16);
    }

    this.x = x;
    this.y = y;
  }

  /**
   * Moves the mouse smoothly to the center (or offset) of a Playwright Locator.
   *
   * @param {import("playwright").Locator} locator
   * @param {{ steps?: number, durationMs?: number, offsetX?: number, offsetY?: number, timeout?: number }} [options]
   * @returns {Promise<{ x: number, y: number, box: { x: number, y: number, width: number, height: number } }>}
   */
  async moveToLocator(locator, options = {}) {
    await locator.waitFor({ state: "visible", timeout: options.timeout ?? 30_000 });
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) {
      throw new Error("Target locator is visible but has no bounding box.");
    }
    const targetX = box.x + box.width / 2 + (options.offsetX ?? 0);
    const targetY = box.y + box.height / 2 + (options.offsetY ?? 0);
    await this.moveTo(targetX, targetY, {
      steps: options.steps,
      durationMs: options.durationMs,
    });
    return { x: targetX, y: targetY, box };
  }

  /**
   * Smoothly travels to a locator (`steps: 30`), pauses briefly so the viewer
   * registers the hover, then clicks (triggering the radial glow pulse).
   *
   * @param {import("playwright").Locator} locator
   * @param {{
   *   steps?: number,
   *   durationMs?: number,
   *   hoverPauseMs?: number,
   *   afterPauseMs?: number,
   *   offsetX?: number,
   *   offsetY?: number,
   *   timeout?: number,
   * }} [options]
   */
  async clickLocator(locator, options = {}) {
    const { x, y, box } = await this.moveToLocator(locator, options);
    if (options.hoverPauseMs !== 0) {
      await this.pause(options.hoverPauseMs ?? 220);
    }
    this.recordEvent({
      type: "click",
      x: Math.round(x),
      y: Math.round(y),
      box: {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      },
    });
    await this.page.mouse.down();
    await this.pause(110);
    await this.page.mouse.up();
    this.x = x;
    this.y = y;
    if (options.afterPauseMs) {
      await this.pause(options.afterPauseMs);
    }
  }

  /**
   * Performs a smooth, paced pointer drag from `(startX, startY)` to `(endX, endY)`
   * using `steps: 30` with symmetric ease-in-out — ideal for orbiting a Three.js 3D camera.
   *
   * @param {number} startX
   * @param {number} startY
   * @param {number} endX
   * @param {number} endY
   * @param {{ steps?: number, durationMs?: number, holdMs?: number }} [options]
   */
  async drag(startX, startY, endX, endY, options = {}) {
    const steps = Math.max(1, options.steps ?? this.defaultSteps);
    await this.moveTo(startX, startY, { steps });
    await this.pause(options.holdMs ?? 150);
    const dragStartMs = Math.round(this.clock());
    await this.page.mouse.down();
    await this.pause(90);

    const durationMs = options.durationMs ?? 900;
    const [x1, y1, x2, y2] = [0.45, 0.05, 0.55, 0.95];
    const ctrlX = (startX + endX) / 2;
    const ctrlY = (startY + endY) / 2;

    await this.page
      .evaluate(
        (params) => {
          if (typeof window.__msGlideCursor === "function") {
            window.__msGlideCursor(params);
          }
        },
        { startX, startY, ctrlX, ctrlY, endX, endY, durationMs, x1, y1, x2, y2 },
      )
      .catch(() => {});

    const dx = endX - startX;
    const dy = endY - startY;
    const startTime = Date.now();

    for (let i = 1; i <= steps; i++) {
      const linearT = i / steps;
      const eased = cubicBezierEase(linearT, x1, y1, x2, y2);
      await this.page.mouse.move(startX + dx * eased, startY + dy * eased, { steps: 1 });
      const remaining = linearT * durationMs - (Date.now() - startTime);
      if (remaining > 1) {
        await this.page.waitForTimeout(remaining);
      }
    }

    const tail = durationMs - (Date.now() - startTime);
    if (tail > 0) {
      await this.page.waitForTimeout(tail + 16);
    }

    await this.pause(110);
    await this.page.mouse.up();
    const dragEndMs = Math.round(this.clock());
    this.events.push({
      type: "drag",
      startMs: dragStartMs,
      endMs: dragEndMs,
      tMs: dragStartMs,
      startX: Math.round(startX),
      startY: Math.round(startY),
      endX: Math.round(endX),
      endY: Math.round(endY),
    });
    this.x = endX;
    this.y = endY;
  }

  /**
   * Smoothly scrolls the page to a vertical Y offset using cubic easing.
   *
   * @param {number} targetY
   * @param {number} [durationMs=1100]
   */
  async smoothScrollTo(targetY, durationMs = 1100) {
    await this.page.evaluate(
      ({ y, duration }) =>
        new Promise((resolve) => {
          const startY = window.scrollY;
          const delta = y - startY;
          const start = performance.now();
          const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

          const step = (now) => {
            const elapsed = now - start;
            const progress = Math.min(1, elapsed / duration);
            window.scrollTo(0, startY + delta * easeInOutCubic(progress));
            if (progress < 1) {
              requestAnimationFrame(step);
            } else {
              resolve();
            }
          };
          requestAnimationFrame(step);
        }),
      { y: targetY, duration: durationMs },
    );
  }

  /**
   * Smoothly scrolls a locator into a nicely framed viewport position.
   *
   * @param {import("playwright").Locator} locator
   * @param {{ topOffset?: number, durationMs?: number }} [options]
   */
  async smoothScrollToLocator(locator, options = {}) {
    await locator.waitFor({ state: "visible", timeout: 30_000 });
    const topOffset = options.topOffset ?? 84;
    const targetY = await locator.evaluate(
      (el, offset) => Math.max(0, Math.round(el.getBoundingClientRect().top + window.scrollY - offset)),
      topOffset,
    );
    const startMs = Math.round(this.clock());
    await this.smoothScrollTo(targetY, options.durationMs ?? 1100);
    const endMs = Math.round(this.clock());
    this.events.push({
      type: "scroll",
      startMs,
      endMs,
      tMs: startMs,
    });
  }

  /**
   * Waits for a fixed duration in milliseconds.
   *
   * @param {number} ms
   */
  async pause(ms) {
    await this.page.waitForTimeout(ms);
  }
}
