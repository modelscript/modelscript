// SPDX-License-Identifier: AGPL-3.0-or-later

export interface CachedPackageSnapshot {
  packageName: string;
  version: string;
  timestamp: number;
  symbolData: ArrayBuffer;
  manifest?: Record<string, unknown> | undefined;
}

const DB_NAME = "modelscript_cache";
const STORE_NAME = "package_symbols";
const DB_VERSION = 1;

/** 4-byte ASCII magic header: 'M', 'S', 'Y', 'M' (0x4D53594D) */
export const SYMBOL_BIN_MAGIC = 0x4d53594d;
/** Current binary serialization schema version */
export const CURRENT_SCHEMA_VERSION = 1;
/** Header size: 4 bytes magic + 2 bytes schema version + 2 bytes dialect + 4 bytes flags + 4 bytes payload length */
export const HEADER_SIZE_BYTES = 16;

/**
 * Validates that an ArrayBuffer begins with the MSYM magic bytes and matches the expected schema version.
 */
export function validateSymbolBinaryHeader(buffer: ArrayBuffer): {
  valid: boolean;
  schemaVersion?: number;
  dialect?: number;
  reason?: string;
} {
  if (buffer.byteLength < HEADER_SIZE_BYTES) {
    return { valid: false, reason: "Buffer smaller than 16-byte header" };
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, false);
  if (magic !== SYMBOL_BIN_MAGIC) {
    return { valid: false, reason: `Invalid magic bytes: 0x${magic.toString(16)} (expected 0x4D53594D)` };
  }
  const version = view.getUint16(4, false);
  if (version !== CURRENT_SCHEMA_VERSION) {
    return {
      valid: false,
      schemaVersion: version,
      reason: `Schema version mismatch: found v${version}, expected v${CURRENT_SCHEMA_VERSION}`,
    };
  }
  const dialect = view.getUint16(6, false);
  return { valid: true, schemaVersion: version, dialect };
}

/**
 * Wraps raw symbol data bytes in a 16-byte MSYM header.
 */
export function wrapWithSymbolBinaryHeader(symbolData: Uint8Array, dialectId = 1): ArrayBuffer {
  const totalLength = HEADER_SIZE_BYTES + symbolData.byteLength;
  const out = new ArrayBuffer(totalLength);
  const view = new DataView(out);
  // Magic: MSYM
  view.setUint32(0, SYMBOL_BIN_MAGIC, false);
  // Version
  view.setUint16(4, CURRENT_SCHEMA_VERSION, false);
  // Dialect (1: Modelica, 2: SysML2, etc.)
  view.setUint16(6, dialectId, false);
  // Flags
  view.setUint32(8, 0, false);
  // Payload length
  view.setUint32(12, symbolData.byteLength, false);

  new Uint8Array(out, HEADER_SIZE_BYTES).set(symbolData);
  return out;
}

/**
 * Lightweight IndexedDB wrapper for persisting serialized pre-baked package symbols (.sym.bin)
 * to achieve sub-15ms rehydration without network requests.
 */
export class PackageRehydrationCache {
  private static dbPromise: Promise<IDBDatabase> | null = null;

  private static getDB(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") {
      return Promise.reject(new Error("IndexedDB is unavailable in this environment"));
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "key" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  }

  /**
   * Retrieves a cached package symbol buffer from IndexedDB, validating the binary header.
   * If the header schema version is outdated, automatically flushes the record.
   */
  public static async getPackage(pkgName: string, version: string): Promise<ArrayBuffer | null> {
    try {
      const db = await this.getDB();
      const key = `${pkgName}@${version}`;
      return new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => {
          if (req.result && req.result.symbolData) {
            const buf = req.result.symbolData as ArrayBuffer;
            const validation = validateSymbolBinaryHeader(buf);
            if (validation.valid) {
              resolve(buf);
            } else {
              // Stale schema version or corrupted cache: evict
              console.warn(`[modelscript/embed] Evicting stale package cache for ${key}: ${validation.reason}`);
              store.delete(key);
              resolve(null);
            }
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  /**
   * Stores a package symbol buffer into IndexedDB.
   */
  public static async setPackage(
    pkgName: string,
    version: string,
    symbolData: ArrayBuffer,
    manifest?: Record<string, unknown>,
  ): Promise<void> {
    try {
      const db = await this.getDB();
      const key = `${pkgName}@${version}`;
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const record = {
          key,
          packageName: pkgName,
          version,
          timestamp: Date.now(),
          symbolData,
          manifest,
        };
        const req = store.put(record);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      console.warn("[modelscript/embed] Failed to store package in cache:", e);
    }
  }

  /**
   * Loads a package from cache or streams from local/intranet package API, populating cache on miss.
   */
  public static async loadOrFetch(
    pkgName: string,
    version: string,
    cdnBaseUrl = "/api/v1/packages",
  ): Promise<ArrayBuffer> {
    const cached = await this.getPackage(pkgName, version);
    if (cached) {
      return cached;
    }

    let cleanBaseUrl = cdnBaseUrl;
    while (cleanBaseUrl.endsWith("/")) {
      cleanBaseUrl = cleanBaseUrl.slice(0, -1);
    }
    const url = `${cleanBaseUrl}/${encodeURIComponent(pkgName)}/${encodeURIComponent(version)}/symbols.bin`;
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch package ${pkgName}@${version} from ${url} (status: ${resp.status})`);
    }
    const buffer = await resp.arrayBuffer();
    await this.setPackage(pkgName, version, buffer);
    return buffer;
  }
}

const SUPPORTED_REHYDRATION_LANGUAGES = new Set([
  "modelica",
  "sysml2",
  "step",
  "scad",
  "pscad",
  "olga",
  "csv",
  "owl2",
  "gensys",
  "simpack",
  "spice",
  "fmu",
  "ssp",
  "cfd",
  "fea",
  "simulink",
  "urdf",
  "plcopen",
  "opendss",
]);

export interface RehydrateEmbedsOptions {
  embedOrigin?: string | undefined;
  view?: string | undefined;
  /** Lazily upgrade offscreen embeds on scroll/click via IntersectionObserver (default: true) */
  lazy?: boolean | undefined;
  /** IntersectionObserver rootMargin when lazy rehydration is active (default: "200px 0px") */
  rootMargin?: string | undefined;
  /** Render zero-iframe poster preview cards that only mount an iframe when clicked */
  clickToActivate?: boolean | undefined;
}

function createCodeViewerElement(
  el: HTMLElement,
  dialect: string,
  code: string,
  options?: RehydrateEmbedsOptions,
): HTMLElement {
  const viewer = document.createElement("modelscript-editor");
  viewer.setAttribute("dialect", dialect);
  viewer.setAttribute("view", el.getAttribute("data-view") || options?.view || "diagram");
  viewer.setAttribute("code", code);
  if (options?.embedOrigin) {
    viewer.setAttribute("origin", options.embedOrigin);
  }
  const title = el.getAttribute("data-title") || el.getAttribute("title");
  if (title) viewer.setAttribute("title", title);
  const anchor = el.getAttribute("data-anchor");
  if (anchor) viewer.setAttribute("anchor", anchor);
  if (options?.clickToActivate || el.hasAttribute("data-poster")) {
    viewer.setAttribute("poster", el.getAttribute("data-poster") || "");
  }
  return viewer;
}

function createSvgViewerElement(
  svg: Element,
  code: string,
  snippetId: string,
  artifactId: string,
  options?: RehydrateEmbedsOptions,
  skipPoster = false,
): HTMLElement {
  const viewer = document.createElement("modelscript-editor");
  viewer.setAttribute("dialect", svg.getAttribute("data-dialect") || "modelica");
  viewer.setAttribute("view", svg.getAttribute("data-view") || options?.view || "diagram");
  if (code) viewer.setAttribute("code", code);
  if (snippetId) viewer.setAttribute("snippet-id", snippetId);
  if (artifactId) viewer.setAttribute("artifact-id", artifactId);
  if (options?.embedOrigin) {
    viewer.setAttribute("origin", options.embedOrigin);
  }
  const title = svg.getAttribute("data-title") || svg.getAttribute("title");
  if (title) viewer.setAttribute("title", title);
  if (!skipPoster && (options?.clickToActivate || svg.hasAttribute("data-poster"))) {
    viewer.setAttribute("poster", svg.getAttribute("data-poster") || "");
  }
  return viewer;
}

function mountSvgOverlayPoster(
  svg: Element,
  code: string,
  snippetId: string,
  artifactId: string,
  options?: RehydrateEmbedsOptions,
): void {
  const wrapper = document.createElement("div");
  wrapper.className = "ms-embed-svg-poster";
  wrapper.style.position = "relative";
  wrapper.style.display = "inline-block";
  wrapper.style.width = "100%";

  const title = svg.getAttribute("data-title") || svg.getAttribute("title") || "Interactive Engineering Model";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ms-embed-poster-btn";
  button.textContent = "▶ Run Interactive Model";
  button.setAttribute("aria-label", `Run interactive model: ${title}`);
  button.style.position = "absolute";
  button.style.bottom = "12px";
  button.style.right = "12px";
  button.style.zIndex = "10";
  button.style.padding = "8px 16px";
  button.style.borderRadius = "999px";
  button.style.border = "1px solid rgba(34, 211, 238, 0.5)";
  button.style.background = "#0e7490";
  button.style.color = "#ffffff";
  button.style.fontSize = "13px";
  button.style.fontWeight = "600";
  button.style.cursor = "pointer";
  button.style.boxShadow = "0 6px 18px rgba(14, 116, 144, 0.35)";

  svg.replaceWith(wrapper);
  wrapper.appendChild(svg);
  wrapper.appendChild(button);

  let activated = false;
  const activate = (ev?: { stopPropagation?: () => void }) => {
    ev?.stopPropagation?.();
    if (activated) return;
    activated = true;
    const viewer = createSvgViewerElement(svg, code, snippetId, artifactId, options, true);
    wrapper.replaceWith(viewer);
  };

  button.addEventListener("click", activate);
  wrapper.addEventListener("click", activate);
}

/**
 * Progressive-enhancement DOM rehydration helper for intranet documentation & wikis.
 * Scans a DOM subtree for static `<pre><code class="language-modelica">...</code></pre>` blocks
 * or `<svg data-modelscript-embed>` placeholders and upgrades them into interactive `<modelscript-editor>` elements.
 * When `IntersectionObserver` is available (and `lazy !== false`), embeds upgrade lazily on scroll or click.
 */
export function rehydrateEmbeds(root?: ParentNode, options?: RehydrateEmbedsOptions): number {
  const targetRoot = root ?? (typeof document !== "undefined" ? document : null);
  if (!targetRoot || typeof document === "undefined") return 0;

  const candidates: Array<{ target: Element; upgrade: () => void }> = [];
  const seenTargets = new Set<Element>();

  // 1. Collect <pre><code class="language-<dialect>"> blocks with data-modelscript-editor or matching dialect
  const codeNodes = Array.from(
    targetRoot.querySelectorAll("pre > code[class*='language-'], [data-modelscript-editor]"),
  );
  for (const node of codeNodes) {
    const el = node as HTMLElement;
    const classAttr = el.getAttribute("class") || "";
    const langMatch = classAttr.match(/language-([a-z0-9_-]+)/i);
    const dialect = (
      el.getAttribute("data-dialect") || (langMatch?.[1] ? langMatch[1].toLowerCase() : "modelica")
    ).toLowerCase();

    if (!el.hasAttribute("data-modelscript-editor") && !SUPPORTED_REHYDRATION_LANGUAGES.has(dialect)) {
      continue;
    }

    const code = el.getAttribute("data-code") || el.textContent?.trim() || "";
    if (!code) continue;

    const replaceTarget = el.parentElement?.tagName === "PRE" ? el.parentElement : el;
    if (seenTargets.has(replaceTarget)) continue;
    seenTargets.add(replaceTarget);

    candidates.push({
      target: replaceTarget,
      upgrade: () => {
        const viewer = createCodeViewerElement(el, dialect, code, options);
        replaceTarget.replaceWith(viewer);
      },
    });
  }

  // 2. Collect static <svg data-modelscript-embed> diagrams
  const svgNodes = Array.from(targetRoot.querySelectorAll("svg[data-modelscript-embed]"));
  for (const svg of svgNodes) {
    const code = svg.getAttribute("data-code") || "";
    const snippetId = svg.getAttribute("data-snippet-id") || "";
    const artifactId = svg.getAttribute("data-artifact-id") || "";
    if (!code && !snippetId && !artifactId) continue;
    if (seenTargets.has(svg)) continue;
    seenTargets.add(svg);

    candidates.push({
      target: svg,
      upgrade: () => {
        if (options?.clickToActivate) {
          mountSvgOverlayPoster(svg, code, snippetId, artifactId, options);
          return;
        }
        const viewer = createSvgViewerElement(svg, code, snippetId, artifactId, options);
        svg.replaceWith(viewer);
      },
    });
  }

  if (candidates.length === 0) return 0;

  if (options?.clickToActivate || options?.lazy === false || typeof IntersectionObserver === "undefined") {
    for (const candidate of candidates) {
      candidate.upgrade();
    }
    return candidates.length;
  }

  const pending = new Map<Element, { upgrade: () => void; onClick: () => void }>();
  const triggerUpgrade = (target: Element) => {
    const entry = pending.get(target);
    if (!entry) return;
    pending.delete(target);
    observer.unobserve(target);
    target.removeEventListener("click", entry.onClick);
    entry.upgrade();
    if (pending.size === 0) {
      observer.disconnect();
    }
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          triggerUpgrade(entry.target);
        }
      }
    },
    { rootMargin: options?.rootMargin ?? "200px 0px" },
  );

  for (const candidate of candidates) {
    const onClick = () => triggerUpgrade(candidate.target);
    pending.set(candidate.target, { upgrade: candidate.upgrade, onClick });
    candidate.target.addEventListener("click", onClick, { once: true });
    observer.observe(candidate.target);
  }

  return candidates.length;
}
