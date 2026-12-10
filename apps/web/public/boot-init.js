// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronous head bootstrap for theme/accessibility attributes and surface title/favicon before first paint.

(function () {
  var urlTheme = null;
  try {
    var pathname = window.location.pathname || "";
    var search = window.location.search || "";
    var rawUrlTheme = search ? new URLSearchParams(search).get("theme") : null;
    if (rawUrlTheme) {
      var normalizedUrlTheme = rawUrlTheme.trim().toLowerCase();
      if (normalizedUrlTheme === "light" || normalizedUrlTheme === "dark") {
        urlTheme = normalizedUrlTheme;
      }
    }
    var isEmbed = /^\/embed(\/|$)/.test(pathname) || /[?&]embed=(?:1|true)\b/i.test(search);
    var t = localStorage.getItem("ms-theme");
    var theme;
    if (urlTheme) {
      theme = urlTheme;
      if (!isEmbed) {
        try {
          localStorage.setItem("ms-theme", urlTheme);
        } catch {
          // Ignore storage write errors
        }
      }
    } else if (t === "light" || t === "dark") {
      theme = t;
    } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
      theme = "light";
    } else {
      theme = "dark";
    }
    var root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.setAttribute("data-color-mode", theme);
    root.style.colorScheme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && theme === "light") {
      meta.setAttribute("content", "#ffffff");
    }

    var raw = localStorage.getItem("modelscript_display_accessibility");
    if (raw) {
      var p = JSON.parse(raw);
      if (p.fontScale === 90 || p.fontScale === 100 || p.fontScale === 110 || p.fontScale === 120) {
        root.style.fontSize = p.fontScale + "%";
        root.style.setProperty("--ui-font-scale", String(p.fontScale / 100));
      }
      if (p.compactDensity) root.setAttribute("data-density", "compact");
      if (p.reducedMotion) root.setAttribute("data-reduced-motion", "true");
      if (p.highContrast) root.setAttribute("data-high-contrast", "true");
    }
  } catch {
    var fallback =
      urlTheme || (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    document.documentElement.setAttribute("data-theme", fallback);
    document.documentElement.setAttribute("data-color-mode", fallback);
    document.documentElement.style.colorScheme = fallback;
  }
})();

(function () {
  var pathname = window.location.pathname || "";
  var hostname = (window.location.hostname || "").toLowerCase();
  var search = window.location.search || "";
  var isEditorPath = /^\/(?:embed\/)?(editor|modelscript|sketch)(\/|$)/.test(pathname);
  var isEditorHost = /^editor\.(?:modelscript\.org|localhost)$/.test(hostname);
  var isModelScriptSurface =
    isEditorPath ||
    isEditorHost ||
    hostname === "modelscript.org" ||
    hostname.endsWith(".modelscript.org") ||
    /^(?:docs|blog|studio|registry)\.localhost$/.test(hostname) ||
    /[?&]standalone=(?:1|true)\b/i.test(search);
  if (isModelScriptSurface) {
    document.title = isEditorPath || isEditorHost ? "ModelScript Editor" : "ModelScript";
    var isDark = document.documentElement.getAttribute("data-theme") === "dark";
    var iconHref = isDark ? "/ms-logo-on-dark.png" : "/ms-logo.png";
    var links = document.querySelectorAll('link[rel="icon"]');
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      var href = link.getAttribute("href") || "";
      if (
        link.getAttribute("type") === "image/svg+xml" ||
        href.indexOf("modelscript") !== -1 ||
        href.indexOf("ms-logo") !== -1
      ) {
        link.setAttribute("type", "image/png");
        link.setAttribute("href", iconHref);
      }
    }
  }
})();
