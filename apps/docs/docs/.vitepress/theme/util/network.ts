// SPDX-License-Identifier: AGPL-3.0-or-later
import { useData } from "vitepress";
import { computed, onMounted, ref } from "vue";
import { isModelScriptPlatformUrl, type ThemeMode, withThemeParam } from "./url-theme";

export { isModelScriptPlatformUrl, withThemeParam, type ThemeMode };

/**
 * Returns the active VitePress theme (`"dark"` or `"light"`).
 */
export function useThemeMode() {
  const { isDark } = useData();
  return computed<ThemeMode>(() => (isDark.value ? "dark" : "light"));
}

/**
 * Returns the active origin for the ModelScript platform.
 * In production (modelscript.org), this resolves to `https://modelscript.net`.
 * In local development, it dynamically resolves to the local platform container (e.g. `http://localhost:3000`).
 */
export function useNetworkOrigin() {
  const networkOrigin = ref("https://modelscript.net");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      const isLocal =
        hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
      if (isLocal) {
        const targetPort =
          port && port !== "5173" && port !== "4173" && port !== "5174" && port !== "4174" ? port : "3000";
        networkOrigin.value = `${protocol}//${hostname}:${targetPort}`;
      }
    }
  });

  return { networkOrigin };
}

/**
 * Returns the URLs for ModelScript Editor and ModelScript Studio hosted on
 * `modelscript.net` (`/editor` and `/studio`).
 *
 * In local VitePress dev (`localhost:5173` / `4173`), Studio is served same-origin
 * via the VitePress proxy to `@modelscript/api` (`:3001`), while Editor opens on
 * the local `@modelscript/web` dev server (`:3000`) with `?standalone=1` so Vite HMR
 * does not collide with VitePress and auth/feed chrome stays hidden.
 */
export function useWorkbenchUrls() {
  const themeMode = useThemeMode();
  const rawEditorUrl = ref("https://modelscript.net/editor");
  const rawStudioUrl = ref("https://modelscript.net/studio");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      const isLocalHost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
      if (isLocalHost) {
        const targetPort =
          port && port !== "5173" && port !== "4173" && port !== "5174" && port !== "4174" ? port : "3000";
        rawEditorUrl.value = `${protocol}//${hostname}:${targetPort}/editor?standalone=1`;
        rawStudioUrl.value =
          port === "5173" || port === "4173"
            ? "/vscode/workbench#memfs:empty"
            : `${protocol}//${hostname}:${targetPort}/studio`;
      } else if ((hostname === "docs.localhost" || hostname === "blog.localhost") && !port) {
        rawEditorUrl.value = `${protocol}//localhost/editor`;
        rawStudioUrl.value = `${protocol}//localhost/studio`;
      }
    }
  });

  const editorUrl = computed(() => withThemeParam(rawEditorUrl.value, themeMode.value));
  const studioUrl = computed(() => withThemeParam(rawStudioUrl.value, themeMode.value));

  return { editorUrl, studioUrl };
}

/**
 * Appends optional query parameters and/or hash fragment onto a base editor URL or origin
 * (preserving existing query parameters such as `?standalone=1`).
 */
export function buildEditorHref(
  baseUrlOrOrigin: string,
  options?: { params?: Record<string, string>; hash?: string },
): string {
  const trimmed = baseUrlOrOrigin.replace(/\/$/, "");
  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const qIdx = withoutHash.indexOf("?");
  let basePath = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const existingQuery = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  try {
    const parsed = new URL(basePath);
    if ((parsed.pathname === "" || parsed.pathname === "/") && !/^editor\./i.test(parsed.hostname)) {
      basePath = `${basePath.replace(/\/$/, "")}/editor`;
    }
  } catch {
    if (!basePath.endsWith("/editor")) {
      basePath = `${basePath}/editor`;
    }
  }

  const mergedParams = new URLSearchParams(existingQuery);
  if (options?.params) {
    for (const [k, v] of Object.entries(options.params)) {
      mergedParams.set(k, v);
    }
  }
  const qs = mergedParams.toString();
  const cleanHash = options?.hash ? options.hash.replace(/^#/, "") : "";
  return `${basePath}${qs ? `?${qs}` : ""}${cleanHash ? `#${cleanHash}` : ""}`;
}

/**
 * Returns the active origin for the ModelScript Package Registry.
 * In production, resolves to `https://modelscript.net`.
 */
export function useRegistryOrigin() {
  const registryOrigin = ref("https://modelscript.net");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      if (hostname === "docs.localhost" && !port) {
        registryOrigin.value = `${protocol}//localhost`;
      } else if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") {
        registryOrigin.value = `${protocol}//${hostname}:3000`;
      }
    }
  });

  return { registryOrigin };
}

/**
 * Returns the active base URL for the ModelScript Blog.
 * In production (modelscript.org), resolves to `https://modelscript.org/blog`.
 * In local development, resolves to same-origin `/blog` (when served by `dev:web` or `docs.localhost`),
 * or `http://localhost:3000/blog` when running standalone `dev:docs` on port 5173/4173.
 */
export function useBlogOrigin() {
  const blogOrigin = ref("https://modelscript.org/blog");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      const isLocal =
        hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
      if (isLocal) {
        if (port === "5173" || port === "4173") {
          blogOrigin.value = `${protocol}//${hostname}:3000/blog`;
        } else {
          blogOrigin.value = `${protocol}//${hostname}${port ? `:${port}` : ""}/blog`;
        }
      }
    }
  });

  return { blogOrigin };
}
