// SPDX-License-Identifier: AGPL-3.0-or-later
import { onMounted, ref } from "vue";

/**
 * Returns the active origin for the ModelScript platform.
 * In production (modelscript.org), this resolves to `https://modelscript.net`.
 * In local development, it dynamically resolves to the local platform container (e.g. `http://localhost:3001`).
 */
export function useNetworkOrigin() {
  const networkOrigin = ref("https://modelscript.net");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      const isLocal =
        hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
      if (isLocal) {
        const targetPort = port && port !== "5173" && port !== "4173" ? port : "3001";
        networkOrigin.value = `${protocol}//${hostname}:${targetPort}`;
      }
    }
  });

  return { networkOrigin };
}

/**
 * Returns the URLs for ModelScript Editor and ModelScript Studio hosted on the
 * stateless `editor.modelscript.org` and `studio.modelscript.org` subdomains.
 *
 * In local VitePress dev (`localhost:5173` / `4173`), Studio is served same-origin
 * via the VitePress proxy to `@modelscript/api` (`:3000`), while Editor opens on
 * the local `@modelscript/web` dev server (`:3001`) with `?standalone=1` so Vite HMR
 * does not collide with VitePress and auth/feed chrome stays hidden.
 */
export function useWorkbenchUrls() {
  const editorUrl = ref("https://editor.modelscript.org");
  const studioUrl = ref("https://studio.modelscript.org");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      const isLocalHost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
      if (isLocalHost) {
        const targetPort = port && port !== "5173" && port !== "4173" ? port : "3001";
        editorUrl.value = `${protocol}//${hostname}:${targetPort}/editor?standalone=1`;
        studioUrl.value =
          port === "5173" || port === "4173"
            ? "/vscode/workbench#memfs:empty"
            : `${protocol}//${hostname}:${targetPort}/vscode/workbench#memfs:empty`;
      } else if (hostname === "docs.localhost" && !port) {
        editorUrl.value = `${protocol}//editor.localhost`;
        studioUrl.value = `${protocol}//studio.localhost`;
      }
    }
  });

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
 * Returns the active origin for the read-only federated ModelScript Package Registry.
 * In production, resolves to `https://registry.modelscript.org`.
 */
export function useRegistryOrigin() {
  const registryOrigin = ref("https://registry.modelscript.org");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      if (hostname === "docs.localhost" && !port) {
        registryOrigin.value = `${protocol}//registry.localhost`;
      } else if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") {
        registryOrigin.value = `${protocol}//${hostname}:3001`;
      }
    }
  });

  return { registryOrigin };
}

/**
 * Returns the active origin for the ModelScript Blog.
 * In production (modelscript.org), resolves to `https://blog.modelscript.org`.
 * In local development, resolves to `http://blog.localhost` (when on `docs.localhost`) or `http://localhost:5174`.
 */
export function useBlogOrigin() {
  const blogOrigin = ref("https://blog.modelscript.org");

  onMounted(() => {
    if (typeof window !== "undefined") {
      const { hostname, port, protocol } = window.location;
      const isLocal =
        hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
      if (isLocal) {
        if (hostname === "docs.localhost" && !port) {
          blogOrigin.value = `${protocol}//blog.localhost`;
        } else {
          blogOrigin.value = `${protocol}//${hostname}:5174`;
        }
      }
    }
  });

  return { blogOrigin };
}
