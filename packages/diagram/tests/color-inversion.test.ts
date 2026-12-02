// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { isDarkAuthoredMarkup, prepareDiagramRenderModel } from "../src/canvas-render-normalize.js";
import type { Graph, RenderDiagramInput } from "../src/canvas-types.js";
import {
  adaptColorForDarkMode,
  adaptSvgColors,
  adaptX6Markup,
  invertColorHelmlab,
  invertSvgColors,
} from "../src/color-inversion.js";

describe("Dark Mode Perceptual Color Adaptation Engine", () => {
  describe("Modelica Brand & Semantic Accent Colors (Hue & Chroma Preservation)", () => {
    it("preserves Modelica brand red dot (rgb(200, 16, 46)) with high contrast on dark backgrounds", () => {
      const input = "rgb(200, 16, 46)";
      const adapted = adaptColorForDarkMode(input);
      const m = adapted.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m, `Expected rgb output, got ${adapted}`);

      const [r, g, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10), parseInt(m[3]!, 10)];
      // Red must be dominant and high luminance (not crushed into black/maroon rgb(30, 0, 5))
      assert.ok(r >= 220, `Red channel should be bright, got ${r}`);
      assert.ok(r > g * 2, `Red channel should dominate green, got r=${r}, g=${g}`);
      assert.ok(r > b * 2, `Red channel should dominate blue, got r=${r}, b=${b}`);
      assert.ok(g < 140, `Green channel should remain low, got ${g}`);
    });

    it("preserves electrical domain blue pins (rgb(0, 0, 255)) as luminous cerulean", () => {
      const input = "rgb(0, 0, 255)";
      const adapted = adaptColorForDarkMode(input);
      const m = adapted.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m, `Expected rgb output, got ${adapted}`);

      const [r, g, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10), parseInt(m[3]!, 10)];
      assert.ok(b >= 220, `Blue channel should be bright, got ${b}`);
      assert.ok(b > r, `Blue channel should dominate red, got b=${b}, r=${r}`);
      assert.ok(g > 100, `Green channel should be lifted to maintain cerulean hue contrast, got ${g}`);
    });

    it("preserves warning yellow (rgb(255, 255, 0)) without turning to black", () => {
      const input = "rgb(255, 255, 0)";
      const adapted = adaptColorForDarkMode(input);
      assert.strictEqual(adapted, "rgb(255, 255, 0)");
    });

    it("preserves fluid cyan (rgb(0, 255, 255)) without turning to black", () => {
      const input = "rgb(0, 255, 255)";
      const adapted = adaptColorForDarkMode(input);
      assert.strictEqual(adapted, "rgb(0, 255, 255)");
    });

    it("preserves mechanical/ground green (rgb(0, 128, 0)) as vibrant emerald", () => {
      const input = "rgb(0, 128, 0)";
      const adapted = adaptColorForDarkMode(input);
      const m = adapted.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m, `Expected rgb output, got ${adapted}`);

      const [r, g, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10), parseInt(m[3]!, 10)];
      assert.ok(g >= 180, `Green channel should be bright, got ${g}`);
      assert.ok(g > r * 1.5, `Green should dominate red, got g=${g}, r=${r}`);
      assert.ok(g > b * 1.5, `Green should dominate blue, got g=${g}, b=${b}`);
    });
  });

  describe("Achromatic Neutral Inversion (Black, White, Greys)", () => {
    it("inverts pure black to clean off-white", () => {
      const input = "rgb(0, 0, 0)";
      const adapted = adaptColorForDarkMode(input);
      const m = adapted.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m);
      const [r, g, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10), parseInt(m[3]!, 10)];
      assert.ok(r >= 220 && r <= 245, `Expected off-white around 228-235, got ${r}`);
      assert.strictEqual(r, g);
      assert.strictEqual(g, b);
    });

    it("inverts pure white to dark surface tone", () => {
      const input = "rgb(255, 255, 255)";
      const adapted = adaptColorForDarkMode(input);
      const m = adapted.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m);
      const [r, g, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10), parseInt(m[3]!, 10)];
      assert.ok(r <= 25, `Expected dark charcoal <= 25, got ${r}`);
      assert.strictEqual(r, g);
      assert.strictEqual(g, b);
    });

    it("smoothly inverts mid-grey without crushing to near-black", () => {
      const input = "rgb(128, 128, 128)";
      const adapted = adaptColorForDarkMode(input);
      const m = adapted.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m);
      const [r, g, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10), parseInt(m[3]!, 10)];
      // Previous Helmlab crashed 128 down to 29!
      assert.ok(r >= 80 && r <= 140, `Mid-grey should remain well-balanced, got ${r}`);
      assert.strictEqual(r, g);
      assert.strictEqual(g, b);
    });

    it("supports hex formats (#000, #ffffff, #888888)", () => {
      const black = adaptColorForDarkMode("#000000");
      assert.ok(black.startsWith("rgb("));
      const m = black.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m && parseInt(m[1]!, 10) >= 220);
    });
  });

  describe("Alpha & Transparency Handling", () => {
    it("preserves alpha channel in rgba() format", () => {
      const input = "rgba(200, 16, 46, 0.65)";
      const adapted = adaptColorForDarkMode(input);
      assert.ok(adapted.startsWith("rgba("), `Expected rgba, got ${adapted}`);
      assert.ok(adapted.endsWith(", 0.65)"), `Expected alpha 0.65 preserved, got ${adapted}`);
    });

    it("preserves alpha channel in 8-digit hex format", () => {
      const input = "#c8102e80";
      const adapted = adaptColorForDarkMode(input);
      assert.ok(adapted.startsWith("rgba("), `Expected rgba, got ${adapted}`);
      const m = adapted.match(/,\s*([\d.]+)\)$/);
      assert.ok(m);
      const alpha = parseFloat(m[1]!);
      assert.ok(Math.abs(alpha - 0.5) < 0.05, `Expected alpha approx 0.5, got ${alpha}`);
    });
  });

  describe("Target Surface Awareness & Options", () => {
    it("returns color unchanged when isDark is false", () => {
      const red = "rgb(200, 16, 46)";
      assert.strictEqual(adaptColorForDarkMode(red, { isDark: false }), red);
      const black = "#000000";
      assert.strictEqual(adaptColorForDarkMode(black, { isDark: false }), black);
    });

    it("adapts contrast based on targetBg", () => {
      const red = "rgb(200, 16, 46)";
      const onBlack = adaptColorForDarkMode(red, { targetBg: "#000000" });
      const onSlate = adaptColorForDarkMode(red, { targetBg: "#1e293b" });
      assert.ok(onBlack.startsWith("rgb("));
      assert.ok(onSlate.startsWith("rgb("));
    });
  });

  describe("SVG Document & Full-Canvas Background Rect Adaptation", () => {
    it("converts Modelica root icon SVG accurately", () => {
      const modelicaSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <polygon fill="rgb(0, 0, 0)" points="-93,10 -73,24 62,-33" />
          <ellipse fill="rgb(200, 16, 46)" cx="40" cy="-37" rx="17" ry="17" />
        </svg>
      `;

      const adaptedSvg = adaptSvgColors(modelicaSvg, true);

      // Polygon black fill should be converted to off-white
      assert.ok(!adaptedSvg.includes('fill="rgb(0, 0, 0)"'));
      assert.ok(adaptedSvg.includes('fill="rgb(232, 232, 232)"') || adaptedSvg.includes('fill="rgb(228, 228, 228)"'));

      // Ellipse red fill should NOT be turned to pitch-black rgb(30, 0, 5)
      assert.ok(!adaptedSvg.includes("rgb(30, 0, 5)"));
      assert.ok(!adaptedSvg.includes("rgb(7, 0, 0)"));
      const redMatch = adaptedSvg.match(/<ellipse\b[^>]*fill="([^"]+)"/);
      assert.ok(redMatch, "Ellipse fill must be present");
      const redVals = redMatch[1]!.match(/\d+/g)?.map(Number);
      assert.ok(redVals && redVals[0]! >= 220, `Red channel should be bright, got ${redMatch[1]}`);
    });

    it("strips full-bleed white background rects to fill='none'", () => {
      const svgWithWhiteBg = `
        <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
          <rect width="200" height="200" fill="#ffffff" stroke="#000000" />
          <path d="M 10 10 L 50 50" stroke="#000000" />
        </svg>
      `;

      const adapted = adaptSvgColors(svgWithWhiteBg, true);
      // Background rect fill should be "none" to seamlessly blend with dark parent card
      assert.ok(adapted.includes('<rect width="200" height="200" fill="none"'));
      // Stroke should be adapted to off-white
      assert.ok(!adapted.includes('stroke="#000000"'));
    });

    it("strips Modelica discrete block beige backgrounds (#dfd3a9) to fill='none'", () => {
      const discreteSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <rect width="200" height="200" x="-100" y="-100" fill="#dfd3a9" stroke="#00007f" stroke-width="1" />
          <text x="0" y="-50" fill="#00007f">1</text>
        </svg>
      `;
      const adapted = adaptSvgColors(discreteSvg, true);
      assert.ok(adapted.includes('<rect width="200" height="200" x="-100" y="-100" fill="none"'));
      assert.ok(!adapted.includes('fill="#dfd3a9"'));
      assert.ok(!adapted.includes('stroke="#00007f"'));
    });

    it("strips Modelica integer and table peach/yellow backgrounds (#ffd5aa, #ffd788)", () => {
      const integerSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <rect width="200" height="200" x="-100" y="-100" fill="#ffd5aa" stroke="#ff7f00" />
        </svg>
      `;
      const tableSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <rect width="200" height="200" x="-100" y="-100" fill="#ffd788" stroke="#00007f" />
        </svg>
      `;
      assert.ok(adaptSvgColors(integerSvg, true).includes('fill="none"'));
      assert.ok(adaptSvgColors(tableSvg, true).includes('fill="none"'));
    });

    it("boosts contrast of neutral strokes (#5f5f5f, #c0c0c0) for maximum legibility on dark canvases", () => {
      const pkgSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <path d="M -80 0 L 80 0" stroke="#5f5f5f" stroke-width="1" />
          <line x1="0" y1="-80" x2="0" y2="80" stroke="#c0c0c0" stroke-width="1" />
        </svg>
      `;
      const adapted = adaptSvgColors(pkgSvg, true);
      const strokeMatches = Array.from(adapted.matchAll(/stroke="rgb\((\d+),\s*(\d+),\s*(\d+)\)"/g));
      assert.ok(strokeMatches.length >= 2, "Must adapt both strokes");
      const r1 = parseInt(strokeMatches[0]![1]!, 10);
      const r2 = parseInt(strokeMatches[1]![1]!, 10);
      // Both lines must be bright enough to be clearly visible against #121212 dark canvas
      assert.ok(r1 >= 170, `Stroke #5f5f5f must be bright in dark mode, got ${r1}`);
      assert.ok(r2 >= 140, `Stroke #c0c0c0 must remain legible in dark mode, got ${r2}`);
    });

    it("ensures text elements remain bright and legible in dark mode", () => {
      const textSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <text x="0" y="0" fill="#000000">Black Text</text>
          <text x="0" y="50" fill="#ffffff">White Text</text>
        </svg>
      `;
      const adapted = adaptSvgColors(textSvg, true);
      const fills = Array.from(adapted.matchAll(/fill="rgb\((\d+),\s*(\d+),\s*(\d+)\)"/g)).map((m) =>
        parseInt(m[1]!, 10),
      );
      assert.ok(fills.length >= 2);
      // Both black text and white text must be crisp and bright in dark mode
      for (const val of fills) {
        assert.ok(val >= 210, `Text must be bright on dark surface, got ${val}`);
      }
    });

    it("preserves white foreground glyphs with stroke='none' (e.g. Information 'i')", () => {
      const infoSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <ellipse rx="100" ry="100" cx="0" cy="0" fill="#4b8a49" stroke="none" />
          <path d="M 0 0 L 10 10" fill="#ffffff" stroke="none" />
          <circle cx="5" cy="5" r="3" fill="#ffffff" />
        </svg>
      `;
      const adapted = adaptSvgColors(infoSvg, true);
      assert.ok(!adapted.includes('fill="rgb(7, 7, 7)"'), "White foreground glyph must not be crushed to black");
      assert.ok(adapted.includes('fill="rgb(245, 245, 245)"'), "White glyph must be preserved as bright off-white");
    });

    it("preserves backwards-compatibility with invertSvgColors and invertColorHelmlab", () => {
      assert.strictEqual(typeof invertColorHelmlab("rgb(200, 16, 46)"), "string");
      assert.strictEqual(typeof invertSvgColors("<svg></svg>", true), "string");
      assert.strictEqual(invertSvgColors("<svg fill='#000'></svg>", false), "<svg fill='#000'></svg>");
    });

    it("strips MSL package rounded-rect card border (including inset 160x160/180x180 frames) in dark mode", () => {
      const mslPackageSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <rect x="-85" y="-85" width="170" height="170" rx="25" ry="25" fill="rgb(255, 255, 255)" stroke="rgb(95, 95, 95)" stroke-width="2" />
          <polygon fill="rgb(0, 0, 0)" points="-60,10 0,-40 60,10" />
          <ellipse fill="rgb(200, 16, 46)" cx="30" cy="-30" rx="14" ry="14" />
        </svg>
      `;
      const adapted = adaptSvgColors(mslPackageSvg, { isDark: true, targetBg: "#1e1e22", context: "icon" });
      assert.ok(adapted.includes('fill="none"'), "Package card white background must be stripped");
      assert.ok(adapted.includes('stroke="none"'), "Package card rounded border must be stripped");
    });

    it("strips full-canvas background and border rects on non-200 viewBox SVGs and supports named CSS colors", () => {
      const foreignSvg = `
        <svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
          <rect x="5" y="5" width="90" height="90" rx="8" fill="white" stroke="gray" />
          <path d="M 10 50 L 90 50" stroke="blue" stroke-width="1" />
        </svg>
      `;
      const adapted = adaptSvgColors(foreignSvg, {
        isDark: true,
        targetBg: "#1e1e22",
        context: "icon",
        iconSizePx: 20,
      });
      assert.ok(adapted.includes('<rect x="5" y="5" width="90" height="90" rx="8" fill="none" stroke="none"'));
      assert.ok(!adapted.includes('stroke="blue"'), "Named CSS color 'blue' must be adapted");
    });

    it("brightens electrical blue and boosts sub-pixel thin strokes in icon context", () => {
      const resistorSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <rect x="-70" y="-30" width="140" height="60" fill="rgb(255, 255, 255)" stroke="rgb(0, 0, 255)" stroke-width="2" />
          <line x1="-100" y1="0" x2="-70" y2="0" stroke="rgb(0, 0, 255)" />
        </svg>
      `;
      const canvasBlue = adaptColorForDarkMode(
        "rgb(0, 0, 255)",
        { isDark: true, targetBg: "#1e1e22", context: "canvas" },
        "stroke",
      );
      const iconBlue = adaptColorForDarkMode(
        "rgb(0, 0, 255)",
        { isDark: true, targetBg: "#1e1e22", context: "icon" },
        "stroke",
      );
      const cg = parseInt(canvasBlue.match(/rgb\(\d+,\s*(\d+)/)?.[1] ?? "0", 10);
      const ig = parseInt(iconBlue.match(/rgb\(\d+,\s*(\d+)/)?.[1] ?? "0", 10);
      assert.ok(ig > cg, `Icon context blue should be brighter than canvas blue (icon g=${ig}, canvas g=${cg})`);

      const adaptedIcon = adaptSvgColors(resistorSvg, {
        isDark: true,
        targetBg: "#1e1e22",
        context: "icon",
        iconSizePx: 20,
      });
      const swMatches = Array.from(adaptedIcon.matchAll(/stroke-width="([\d.]+)"/g)).map((m) => parseFloat(m[1]!));
      assert.ok(swMatches.length >= 2, "Both explicit and implicit strokes should receive icon stroke-width floor");
      for (const sw of swMatches) {
        assert.ok(sw >= 8, `Expected boosted stroke-width >= 8 in 200x200 viewBox for 20px icon, got ${sw}`);
      }
    });

    it("does not inflate stroke-width on vector-effect='non-scaling-stroke' elements", () => {
      const nonScalingSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <path d="M -80 0 Q -40 -60 0 0 T 80 0" fill="none" stroke="rgb(0,0,0)" stroke-width="1" vector-effect="non-scaling-stroke"/>
          <rect x="-70" y="-70" width="140" height="140" fill="none" stroke="rgb(0,0,255)" stroke-width="1.5" style="vector-effect: non-scaling-stroke;"/>
        </svg>
      `;
      const adapted = adaptSvgColors(nonScalingSvg, {
        isDark: true,
        targetBg: "#1e1e22",
        context: "icon",
        iconSizePx: 20,
      });
      assert.ok(
        adapted.includes('stroke-width="1"'),
        "Expected vector-effect='non-scaling-stroke' stroke-width=1 to be preserved",
      );
      assert.ok(
        adapted.includes('stroke-width="1.5"'),
        "Expected style vector-effect: non-scaling-stroke stroke-width=1.5 to be preserved",
      );
      assert.ok(!adapted.includes("rgb(0,0,0)"), "Dark stroke color should still be adapted for dark mode");
    });

    it("adapts vertical MSL package-card bevel gradients to elevated metallic dark bevel", () => {
      const modelicaRootSvg = `
        <svg viewBox="-105 -105 210 210" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="msx_def_1" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="rgb(200,200,200)"/>
              <stop offset="0.5" stop-color="rgb(248,248,248)"/>
              <stop offset="1" stop-color="rgb(200,200,200)"/>
            </linearGradient>
          </defs>
          <rect width="200" height="200" x="-100" y="-100" rx="25" ry="25" fill="url(#msx_def_1)" stroke="rgb(200,200,200)" />
        </svg>
      `;
      const internalPkgSvg = `
        <svg viewBox="-105 -105 210 210" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="msx_def_1" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="rgb(215,215,215)"/>
              <stop offset="0.5" stop-color="rgb(255,255,255)"/>
              <stop offset="1" stop-color="rgb(215,215,215)"/>
            </linearGradient>
          </defs>
          <rect width="200" height="200" x="-100" y="-100" rx="25" ry="25" fill="url(#msx_def_1)" />
        </svg>
      `;

      for (const svg of [modelicaRootSvg, internalPkgSvg]) {
        for (const opts of [true, { isDark: true, targetBg: "#1e1e22", context: "icon" as const, iconSizePx: 20 }]) {
          const adapted = adaptSvgColors(svg, opts);
          const stopColors = Array.from(adapted.matchAll(/stop-color="([^"]+)"/g)).map((m) => m[1]);
          assert.deepStrictEqual(
            stopColors,
            ["rgb(139, 139, 139)", "rgb(42, 42, 42)", "rgb(139, 139, 139)"],
            "Package card bevel gradient should map to elevated metallic dark bevel",
          );
        }
      }
    });

    it("leaves horizontal, chromatic, and dark-edge gradients on standard stop-color adaptation", () => {
      const otherGradientsSvg = `
        <svg viewBox="-100 -100 200 200" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="horiz" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stop-color="rgb(200,200,200)"/>
              <stop offset="0.5" stop-color="rgb(248,248,248)"/>
              <stop offset="1" stop-color="rgb(200,200,200)"/>
            </linearGradient>
            <linearGradient id="chrom" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="rgb(0,0,0)"/>
              <stop offset="0.5" stop-color="rgb(0,127,255)"/>
              <stop offset="1" stop-color="rgb(0,0,0)"/>
            </linearGradient>
            <linearGradient id="cyl" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="rgb(64,64,64)"/>
              <stop offset="0.5" stop-color="rgb(192,192,192)"/>
              <stop offset="1" stop-color="rgb(64,64,64)"/>
            </linearGradient>
          </defs>
        </svg>
      `;
      const adapted = adaptSvgColors(otherGradientsSvg, true);
      const horizBlock = adapted.match(/<linearGradient id="horiz"[\s\S]*?<\/linearGradient>/)?.[0] ?? "";
      const chromBlock = adapted.match(/<linearGradient id="chrom"[\s\S]*?<\/linearGradient>/)?.[0] ?? "";
      const cylBlock = adapted.match(/<linearGradient id="cyl"[\s\S]*?<\/linearGradient>/)?.[0] ?? "";

      assert.ok(!horizBlock.includes("rgb(42, 42, 42)"), "Horizontal gradient must not receive package bevel override");
      assert.ok(!horizBlock.includes("rgb(248,248,248)"), "Horizontal gradient must still be dark-adapted");
      assert.ok(!chromBlock.includes("rgb(0,0,0)"), "Dark stops in chromatic gradients must still be adapted");
      assert.ok(!chromBlock.includes("rgb(42, 42, 42)"), "Chromatic gradient must not receive package bevel override");
      assert.ok(cylBlock.includes(adaptColorForDarkMode("rgb(64,64,64)", { isDark: true }, "general")));
      assert.ok(cylBlock.includes(adaptColorForDarkMode("rgb(192,192,192)", { isDark: true }, "general")));
    });
  });

  describe("X6 Markup Tree Adaptation for Dark Mode Canvas (adaptX6Markup)", () => {
    it("inverts Modelica parameter value text (rgb(0,0,0)) to off-white and adds paint-order halo", () => {
      const markup = {
        tagName: "g",
        children: [
          {
            tagName: "text",
            textContent: "R=100",
            attrs: {
              style: "dominant-baseline: central; fill: rgb(0, 0, 0); stroke: none; font-size: 10px;",
              x: 10,
              y: 20,
            },
          },
        ],
      };

      const adapted = adaptX6Markup(markup, true) as any;
      const textNode = adapted.children[0];
      assert.ok(textNode, "Text node must exist");
      assert.ok(!textNode.attrs.style.includes("fill: rgb(0, 0, 0)"), "Black text must not remain black");
      assert.ok(textNode.attrs.style.includes("paint-order: stroke fill"), "Must add paint-order halo for contrast");
      assert.ok(textNode.attrs.style.includes("stroke: #121212"), "Must use canvas targetBg for halo");
    });

    it("shifts Modelica electrical blue lines (rgb(0,0,255)) to luminous cerulean", () => {
      const markup = {
        tagName: "path",
        attrs: {
          d: "M 0 0 L 10 10",
          stroke: "rgb(0, 0, 255)",
          style: "stroke: rgb(0, 0, 255) !important;",
        },
      };

      const adapted = adaptX6Markup(markup, true) as any;
      assert.ok(!adapted.attrs.stroke.includes("0, 0, 255"), "Dark blue stroke must be adapted");
      const m = adapted.attrs.stroke.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m, `Expected rgb stroke, got ${adapted.attrs.stroke}`);
      const [, r, g, b] = m.map(Number);
      assert.ok(b! >= 200, "Blue channel must be high");
      assert.ok(g! >= 90, "Green channel must be elevated for cerulean contrast");
    });

    it("inverts resistor white body fill (rgb(255,255,255)) to an elevated dark surface tone", () => {
      const markup = {
        tagName: "rect",
        attrs: {
          x: -10,
          y: -20,
          width: 20,
          height: 40,
          fill: "rgb(255, 255, 255)",
          stroke: "rgb(0, 0, 255)",
        },
      };

      const adapted = adaptX6Markup(markup, true) as any;
      assert.notStrictEqual(adapted.attrs.fill, "rgb(255, 255, 255)", "Must not remain glaring white");
      assert.notStrictEqual(adapted.attrs.fill, "none", "Component body must retain fill to mask grid lines");
      const m = adapted.attrs.fill.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      assert.ok(m, `Expected rgb fill, got ${adapted.attrs.fill}`);
      const [, r] = m.map(Number);
      assert.ok(r! >= 20 && r! <= 55, `Elevated surface fill expected 20-55, got ${r}`);
    });

    it("strips full-canvas bounding background rects to fill='none'", () => {
      const markup = {
        tagName: "rect",
        attrs: {
          x: -100,
          y: -100,
          width: 200,
          height: 200,
          fill: "#ffffff",
        },
      };

      const adapted = adaptX6Markup(markup, true) as any;
      assert.strictEqual(adapted.attrs.fill, "none", "Full canvas background rect must become transparent");
    });

    it("returns markup unchanged when isDark is false", () => {
      const markup = {
        tagName: "text",
        textContent: "L=0.5",
        attrs: {
          style: "fill: rgb(0, 0, 0);",
        },
      };

      const adapted = adaptX6Markup(markup, false) as any;
      assert.strictEqual(adapted.attrs.style, "fill: rgb(0, 0, 0);");
    });

    it("preserves dark-authored node.markup (e.g. GDSII die-shot and layer cards) when isDark is true", () => {
      const darkGdsiiNodeMarkup = {
        tagName: "svg",
        attrs: { width: 640, height: 640, viewBox: "0 0 640 640" },
        children: [
          {
            tagName: "rect",
            attrs: { x: 0, y: 0, width: 640, height: 640, fill: "#0b1120", stroke: "#334155" },
          },
          {
            tagName: "text",
            textContent: "UNIT_RECT",
            attrs: { x: 16, y: 26, fill: "#e2e8f0" },
          },
        ],
      };

      const lightCardMarkup = {
        tagName: "svg",
        attrs: { width: 240, height: 100, viewBox: "0 0 240 100" },
        children: [
          {
            tagName: "rect",
            attrs: { x: 0, y: 0, width: 240, height: 100, fill: "#ffffff", stroke: "#cbd5e1" },
          },
          {
            tagName: "text",
            textContent: "LightNode",
            attrs: { x: 16, y: 26, fill: "#0f172a" },
          },
        ],
      };

      assert.strictEqual(isDarkAuthoredMarkup(darkGdsiiNodeMarkup), true);
      assert.strictEqual(isDarkAuthoredMarkup(lightCardMarkup), false);

      const mockGraph = {} as unknown as Graph;
      const input: RenderDiagramInput = {
        nodes: [
          {
            id: "gdsii_die_shot",
            x: 40,
            y: 40,
            width: 640,
            height: 640,
            markup: darkGdsiiNodeMarkup,
          },
          {
            id: "light_card",
            x: 720,
            y: 40,
            width: 240,
            height: 100,
            markup: lightCardMarkup,
          },
        ],
        edges: [],
      };

      const result = prepareDiagramRenderModel(mockGraph, input, true);
      const gdsiiNode = result.nodes.find((n) => n.id === "gdsii_die_shot");
      const lightNode = result.nodes.find((n) => n.id === "light_card");
      assert.ok(gdsiiNode && lightNode);

      const gdsiiChildren = (gdsiiNode.markup as { children: Array<{ attrs: Record<string, unknown> }> }).children;
      assert.strictEqual(gdsiiChildren[0]?.attrs["fill"], "#0b1120");
      assert.strictEqual(gdsiiChildren[1]?.attrs["fill"], "#e2e8f0");
      assert.strictEqual(gdsiiChildren[1]?.attrs["style"], undefined);

      const lightChildren = (lightNode.markup as { children: Array<{ attrs: Record<string, unknown> }> }).children;
      assert.notStrictEqual(lightChildren[0]?.attrs["fill"], "#ffffff");
      assert.ok(String(lightChildren[1]?.attrs["style"] ?? "").includes("paint-order"));
    });
  });
});
