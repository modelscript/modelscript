// SPDX-License-Identifier: AGPL-3.0-or-later
import { onMounted, ref } from "vue";

/**
 * Returns the active origin for the ModelScript platform.
 * In production (blog.modelscript.org), resolves to `https://modelscript.net`.
 * In local development, resolves to the local platform container (e.g. `http://localhost:3001`).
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
          port && port !== "5174" && port !== "4174" && port !== "5173" && port !== "4173" ? port : "3001";
        networkOrigin.value = `${protocol}//${hostname}:${targetPort}`;
      }
    }
  });

  return { networkOrigin };
}
