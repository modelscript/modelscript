// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Assembles a static build of the ModelScript Studio for deployment to GitHub Pages.
// The output directory (dist/static/) can be served by any static file server.

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { renderLandingPageHtml } from "./landing-page.js";
import { patchWebviewPreHtml, patchWorkerIframeHtml } from "./vscode-web-patches.js";

const __dirname = import.meta.dirname;
const APP_ROOT = existsSync(resolve(__dirname, "package.json")) ? __dirname : resolve(__dirname, "..");
const OUT_DIR = resolve(APP_ROOT, "dist", "static");
const VSCODE_WEB_DIR = resolve(APP_ROOT, "vscode-web");
const MODELSCRIPT_EXT_DIR = resolve(APP_ROOT, "dist", "extension");
const GITHUB_FS_EXT_DIR = resolve(APP_ROOT, "github-fs");
const STUDIO_BASE_PATH = (process.env["STUDIO_BASE_PATH"] ?? "").replace(/\/+$/, "");
const STUDIO_AIRGAPPED = process.env["MODELSCRIPT_AIRGAPPED"] === "true" || process.env["STUDIO_AIRGAPPED"] === "true";
const STUDIO_CNAME = (process.env["STUDIO_CNAME"] ?? "").trim();

if (!existsSync(VSCODE_WEB_DIR)) {
  console.error("VS Code Web not found. Run: npm run download-vscode");
  process.exit(1);
}

if (!existsSync(MODELSCRIPT_EXT_DIR)) {
  console.error(`ModelScript extension not found at ${MODELSCRIPT_EXT_DIR}. Run: npm run build-extension`);
  process.exit(1);
}

console.log("Assembling static IDE build...");

// Clean and create output directory
mkdirSync(OUT_DIR, { recursive: true });

// 1. Copy VS Code Web assets
console.log("  Copying VS Code Web assets...");
cpSync(VSCODE_WEB_DIR, join(OUT_DIR, "vscode-static"), { recursive: true });

for (const fileName of ["index.html", "index-no-csp.html"]) {
  const webviewPrePath = join(
    OUT_DIR,
    "vscode-static",
    "out",
    "vs",
    "workbench",
    "contrib",
    "webview",
    "browser",
    "pre",
    fileName,
  );
  if (existsSync(webviewPrePath)) {
    const raw = patchWebviewPreHtml(readFileSync(webviewPrePath, "utf-8"), { stripCloudflareConnectSrc: true });
    writeFileSync(webviewPrePath, raw, "utf-8");
  }
}

const workerIframePath = join(
  OUT_DIR,
  "vscode-static",
  "out",
  "vs",
  "workbench",
  "services",
  "extensions",
  "worker",
  "webWorkerExtensionHostIframe.html",
);
if (existsSync(workerIframePath)) {
  const raw = patchWorkerIframeHtml(readFileSync(workerIframePath, "utf-8"));
  writeFileSync(workerIframePath, raw, "utf-8");
}

// 2. Copy ModelScript extension
console.log("  Copying ModelScript extension...");
const extDestDir = join(OUT_DIR, "static", "devextensions");
mkdirSync(extDestDir, { recursive: true });
cpSync(MODELSCRIPT_EXT_DIR, extDestDir, { recursive: true });

// Ensure all discovered language WASM files from languages-manifest.json are present
const manifestPath = join(MODELSCRIPT_EXT_DIR, "server", "dist", "languages-manifest.json");
const serverDistDest = join(extDestDir, "server", "dist");
mkdirSync(serverDistDest, { recursive: true });

if (existsSync(manifestPath)) {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    writeFileSync(join(serverDistDest, "languages-manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");

    const repoRoot = resolve(__dirname, "..", "..", "..");
    for (const lang of manifest) {
      if (lang.tables) {
        const tablesCandidates = [
          join(MODELSCRIPT_EXT_DIR, "server", "dist", lang.tables),
          resolve(repoRoot, "languages", lang.id, "dist", "parser.tables.bin"),
        ];
        const foundTables = tablesCandidates.find(existsSync);
        if (foundTables) {
          cpSync(foundTables, join(serverDistDest, lang.tables));
          console.log(`  Copied ${lang.id} tables blob (${lang.tables}) to ${serverDistDest}`);
        } else {
          console.warn(`  Warning: tables blob for ${lang.id} (${lang.tables}) not found`);
        }
      }
      if (lang.wasm) {
        const langDir = resolve(repoRoot, "languages", lang.id);
        const candidates = [
          join(MODELSCRIPT_EXT_DIR, "server", "dist", lang.wasm),
          join(langDir, "dist", "parser.wasm"),
          join(langDir, "parser.wasm"),
        ];
        const found = candidates.find(existsSync);
        if (found) {
          cpSync(found, join(serverDistDest, lang.wasm));
          console.log(`  Copied ${lang.id} WASM parser (${lang.wasm}) to ${serverDistDest}`);
        } else {
          console.warn(`  Warning: WASM parser for ${lang.id} not found`);
        }
      }
    }
  } catch (err) {
    console.warn("  Warning: could not process languages-manifest.json:", err);
  }
}

// Ensure modelscript-core.wasm (shared parser, compiler, and BLT runtime) is copied
const coreWasmSrc = [
  join(MODELSCRIPT_EXT_DIR, "server", "dist", "modelscript-core.wasm"),
  resolve(__dirname, "..", "..", "..", "packages", "dsl", "dist", "modelscript-core.wasm"),
].find(existsSync);
const coreWasmDest = join(extDestDir, "server", "dist", "modelscript-core.wasm");
if (coreWasmSrc && existsSync(coreWasmSrc)) {
  cpSync(coreWasmSrc, coreWasmDest);
  console.log(`  Copied modelscript-core.wasm to ${coreWasmDest}`);
} else {
  console.warn("  Warning: modelscript-core.wasm not found, shared WASM runtime will be disabled");
}

// Ensure sundials.wasm and sundials.js (SUNDIALS CVODE solver) are copied
for (const file of ["sundials.wasm", "sundials.js"]) {
  const fileSrc = [
    join(MODELSCRIPT_EXT_DIR, "server", "dist", file),
    join(MODELSCRIPT_EXT_DIR, "wasm", file),
    resolve(__dirname, "..", "..", "..", "packages", "simulate", "src", "wasm", file),
    resolve(__dirname, "..", "..", "..", "packages", "simulate", "dist", "wasm", file),
  ].find(existsSync);
  if (fileSrc) {
    const destServer = join(extDestDir, "server", "dist", file);
    const destWasm = join(extDestDir, "wasm", file);
    mkdirSync(join(extDestDir, "wasm"), { recursive: true });
    cpSync(fileSrc, destServer);
    cpSync(fileSrc, destWasm);
    console.log(`  Copied ${file} to ${destServer} and ${destWasm}`);
  }
}

// Ensure standard library ZIPs & prebaked MSL icons are copied for static IDE builds
const repoRootForAssets = resolve(__dirname, "..", "..", "..");
for (const zipName of [
  "ModelicaStandardLibrary_v4.1.0.zip",
  "OpenIPSL_v3.1.0.zip",
  "SysML-v2-Release-2026-03.zip",
  "SPICE-Standard-1.0.0.zip",
]) {
  const destZip = join(serverDistDest, zipName);
  if (!existsSync(destZip)) {
    const zipSrc = [
      join(MODELSCRIPT_EXT_DIR, "server", "dist", zipName),
      resolve(repoRootForAssets, "scripts", zipName),
    ].find(existsSync);
    if (zipSrc) {
      cpSync(zipSrc, destZip);
      console.log(`  Copied ${zipName} to ${destZip}`);
    }
  }
}
for (const catalogName of [
  "msl-icons.json.gz",
  "msl-4.1.0-symbol-index.json.gz",
  "sysml2-kerml-snapshot.json.gz",
  "pscad-master-lib-symbols.json.gz",
  "pscad-master-lib-diagrams.json.gz",
]) {
  const destCatalog = join(serverDistDest, catalogName);
  if (!existsSync(destCatalog)) {
    const catalogSrc = [
      join(MODELSCRIPT_EXT_DIR, "server", "dist", catalogName),
      resolve(repoRootForAssets, "packages", "lsp", "dist", catalogName),
      resolve(repoRootForAssets, "packages", "lsp", "assets", catalogName),
    ].find(existsSync);
    if (catalogSrc) {
      cpSync(catalogSrc, destCatalog);
      console.log(`  Copied ${catalogName} to ${destCatalog}`);
    }
  }
}

// 3. Copy GitHub FS extension
console.log("  Copying GitHub FS extension...");
cpSync(GITHUB_FS_EXT_DIR, join(OUT_DIR, "static", "extensions", "github-fs"), {
  recursive: true,
  filter: (src) => !src.includes("node_modules") && !src.includes(".git"),
});

// 4. Generate the workbench HTML
console.log("  Generating workbench HTML...");
const TEST_WEB_DIR =
  [
    resolve(APP_ROOT, "..", "..", "node_modules", "@vscode", "test-web"),
    resolve(APP_ROOT, "node_modules", "@vscode", "test-web"),
    resolve(__dirname, "..", "..", "..", "node_modules", "@vscode", "test-web"),
  ].find(existsSync) || resolve(APP_ROOT, "..", "..", "node_modules", "@vscode", "test-web");

function getWorkbenchTemplate(): string {
  const esmPath = join(TEST_WEB_DIR, "views", "workbench-esm.html");
  if (existsSync(esmPath)) return readFileSync(esmPath, "utf-8");
  const amdPath = join(TEST_WEB_DIR, "views", "workbench.html");
  if (existsSync(amdPath)) return readFileSync(amdPath, "utf-8");
  throw new Error("No workbench template found in @vscode/test-web");
}

function escapeJSON(value: unknown): string {
  return JSON.stringify(value).replace(/"/g, "&quot;");
}

const DEFAULT_FILES_ASSOCIATIONS: Record<string, string> = {
  "*.cfg": "cfd",
  "*.cfgt": "cfd",
  "*.su2": "cfd",
  "*.inp": "fea",
  "*.inpt": "fea",
  "*.bdf": "fea",
  "*.swmm": "swmm",
  "*.epanet": "epanet",
  "*.jsbsim": "jsbsim",
  "*.sima": "sima",
  "*.plcopen": "plcopen",
  "*.st": "plcopen",
  "*.sbml": "sbml",
  "*.r5": "relap5",
  "*.oscal": "oscal",
  "*.oscal.json": "oscal",
  "*.oscal.xml": "oscal",
  "*.oscal.yaml": "oscal",
  "*.oscal.yml": "oscal",
  "*.dcm.json": "dicom-rt",
  "*.rtplan.json": "dicom-rt",
  "*.rtdose.json": "dicom-rt",
  "*.rtstruct.json": "dicom-rt",
  "*.igtl": "igtl",
  "*.igtl.json": "igtl",
  "*.igtl.xml": "igtl",
  "*.nii.json": "nifti",
  "*.nrrd": "nifti",
  "*.qif": "qif",
  "*.qif.xml": "qif",
  "*.qif.json": "qif",
  "*.ocpp": "ocpp",
  "*.ocpp.json": "ocpp",
  "*.oadr": "openadr",
  "*.oadr.xml": "openadr",
  "*.oadr.json": "openadr",
  "*.oadr.yaml": "openadr",
  "*.aml": "automationml",
  "*.amlx": "automationml",
  "*.osim": "opensim",
  "*.feb": "febio",
  "*.cellml": "cellml",
  "*.sedml": "sedml",
  "*.sbol": "sbol",
  "*.3mf": "three-mf",
  "*.amf": "three-mf",
};

function renderStaticWorkbench(): string {
  const galleryConfig = {
    serviceUrl: "https://open-vsx.org/vscode/gallery",
    itemUrl: "https://open-vsx.org/vscode/item",
    resourceUrlTemplate: "https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}",
    controlUrl: "",
    mcpUrl: "",
  };

  const config = {
    folderUri: {
      scheme: "github",
      authority: "",
      path: "/modelscript/modelscript",
      query: "ref=main",
    },
    additionalBuiltinExtensions: [
      { scheme: "##SCHEME##", authority: "##HOST##", path: `${STUDIO_BASE_PATH}/static/devextensions` },
      { scheme: "##SCHEME##", authority: "##HOST##", path: `${STUDIO_BASE_PATH}/static/extensions/github-fs` },
    ],
    productConfiguration: {
      enableTelemetry: false,
      nameShort: "ModelScript",
      nameLong: "Studio",
      chatParticipantRegistry: "",
      extensionAllowedProposedApi: ["modelscript.modelscript", "vscode.mermaid-markdown-features"],
      extensionEnabledApiProposals: {
        "vscode.mermaid-markdown-features": ["chatParticipantPrivate", "chatOutputRenderer"],
        "GitHub.vscode-pull-request-github": [],
        "github.vscode-pull-request-github": [],
      },
      ...(STUDIO_AIRGAPPED ? {} : { extensionsGallery: galleryConfig, extensionGallery: galleryConfig }),
    },
    configurationDefaults: {
      "editor.codeLens": true,
      "editor.semanticHighlighting.enabled": true,
      "workbench.iconTheme": "modelscript-file-icons",
      "security.workspace.trust.enabled": false,
      "security.workspace.trust.startupPrompt": "never",
      "security.workspace.trust.banner": "never",
      "files.associations": DEFAULT_FILES_ASSOCIATIONS,
      ...(STUDIO_AIRGAPPED ? { "modelscript.network.airgapped": true } : {}),
    },
  };

  const template = getWorkbenchTemplate();

  const esmMainPath = join(TEST_WEB_DIR, "out", "browser", "esm", "main.js");
  let mainScript: string;
  if (existsSync(esmMainPath)) {
    let mainJs = readFileSync(esmMainPath, "utf-8");
    mainJs = mainJs.replace(
      "./workbench.api",
      `${STUDIO_BASE_PATH}/vscode-static/out/vs/workbench/workbench.web.main.internal.js`,
    );
    mainScript = `<script src="${STUDIO_BASE_PATH}/vscode-static/out/nls.messages.js"></script>\n<script type="module">${mainJs}</script>`;
  } else {
    mainScript = `<script>document.body.textContent = 'Error: main.js not found';</script>`;
  }

  const html = template.replace(/\{\{([^}]+)\}\}/g, (_, key: string) => {
    switch (key) {
      case "WORKBENCH_WEB_CONFIGURATION":
        return escapeJSON(config);
      case "WORKBENCH_WEB_BASE_URL":
        return `${STUDIO_BASE_PATH}/vscode-static`;
      case "WORKBENCH_BUILTIN_EXTENSIONS":
        return escapeJSON([]);
      case "WORKBENCH_MAIN":
        return mainScript;
      default:
        return "undefined";
    }
  });

  const patchScript = `<script>
(function() {
  var originalWarn = console.warn;
  console.warn = function() {
    for (var i = 0; i < arguments.length; i++) {
      if (typeof arguments[i] === 'string' && (
        arguments[i].includes('ENOPRO: No file system provider found for resource') ||
        arguments[i].includes('No search provider registered for scheme: memfs') ||
        arguments[i].includes('No search provider registered for scheme: github') ||
        arguments[i].includes('Ignoring the error while validating workspace folder') ||
        arguments[i].includes('Overwriting grammar scope name to file mapping') ||
        arguments[i].includes('extensionEnabledApiProposals') ||
        arguments[i].includes('[AgentHost:remote] No remote agent connection available') ||
        arguments[i].includes("[CloudSandboxApi] No 'github' session with scopes") ||
        arguments[i].includes('[LM] Failed to request chat control data')
      )) return;
    }
    originalWarn.apply(console, arguments);
  };

  var hash = location.hash.replace(/^[#/]+/, '');
  if (!hash) hash = 'modelscript/modelscript';
  var el = document.getElementById('vscode-workbench-web-configuration');
  if (!el) return;
  var config = JSON.parse(el.getAttribute('data-settings'));
  var scheme = location.protocol.replace(':', '');
  var host = location.host;
  var basePath = ${JSON.stringify(STUDIO_BASE_PATH)};
  config.additionalBuiltinExtensions = [
    { scheme: scheme, authority: host, path: basePath + '/static/devextensions' },
    { scheme: scheme, authority: host, path: basePath + '/static/extensions/github-fs' },
  ];
  config.configurationDefaults = config.configurationDefaults || {};
  config.configurationDefaults["editor.codeLens"] = true;
  config.configurationDefaults["workbench.iconTheme"] = "modelscript-file-icons";
  config.configurationDefaults["files.associations"] = ${JSON.stringify(DEFAULT_FILES_ASSOCIATIONS)};
  var requestedTheme = null;
  try {
    var rawThemeParam = new URLSearchParams(location.search).get('theme');
    if (rawThemeParam) {
      var normalizedThemeParam = rawThemeParam.trim().toLowerCase();
      if (normalizedThemeParam === 'light' || normalizedThemeParam === 'dark') {
        requestedTheme = normalizedThemeParam;
      }
    }
  } catch (e) { /* ignore: invalid query string */ }
  if (requestedTheme) {
    config.configurationDefaults["workbench.colorTheme"] =
      requestedTheme === 'light' ? 'Default Light Modern' : 'Default Dark Modern';
    config.configurationDefaults["window.autoDetectColorScheme"] = false;
    document.documentElement.style.colorScheme = requestedTheme;
  }
  try {
    if (new URLSearchParams(location.search).get('open')) {
      config.configurationDefaults["workbench.startupEditor"] = "none";
    }
  } catch (e) { /* ignore: invalid query string */ }
  var activeMemfsTemplate = null;
  function readCachedArtifactPayload(artId) {
    try {
      var raw =
        sessionStorage.getItem('modelscript.artifact_' + artId) ||
        localStorage.getItem('modelscript.artifact_' + artId) ||
        localStorage.getItem('modelscript:ide:memfs:artifact-' + artId) ||
        localStorage.getItem('modelscript:ide:memfs:' + artId) ||
        sessionStorage.getItem('modelscript.artifact_scratch') ||
        localStorage.getItem('modelscript.artifact_scratch');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (e) { /* ignore: storage unavailable or malformed cached artifact metadata */ }
    return null;
  }
  if (hash.startsWith('memfs')) {
    var rawSpec = hash.split(':')[1] || 'empty';
    var qIdx = rawSpec.indexOf('?');
    var templateAndAnchor = qIdx !== -1 ? (rawSpec.slice(0, qIdx) || 'empty') : rawSpec;
    var query = qIdx !== -1 ? rawSpec.slice(qIdx + 1) : '';
    var templateParts = templateAndAnchor.split('&');
    var template = templateParts[0];
    activeMemfsTemplate = template;
    var anchorParam = null;
    for (var i = 1; i < templateParts.length; i++) {
      if (templateParts[i].startsWith('anchor=')) {
        anchorParam = decodeURIComponent(templateParts[i].slice(7));
        try {
          sessionStorage.setItem('modelscript.initialAnchor', anchorParam);
          localStorage.setItem('modelscript.initialAnchor', anchorParam);
        } catch (e) { /* ignore: storage unavailable in restricted/private contexts */ }
      }
    }
    if (template.startsWith('artifact-')) {
      var artId = template.slice(9);
      var parsed = readCachedArtifactPayload(artId);
      var cachedTitle = parsed && parsed.title ? parsed.title : null;
      document.title = (cachedTitle || ('Artifact #' + artId)) + (anchorParam ? ' (' + anchorParam + ')' : '') + ' — Studio';
    } else if (template.startsWith('package-')) {
      document.title = 'Package ' + template.slice(8) + (anchorParam ? ' (' + anchorParam + ')' : '') + ' — Studio';
    } else {
      document.title = 'New Project — Studio';
    }
    config.folderUri = { scheme: 'memfs', authority: '', path: '/' + template, query: query };
  } else {
    var parts = hash.split('@');
    var ownerRepo = parts[0];
    var ref = parts[1] || 'main';
    var p = ownerRepo.split('/');
    var owner = p[0] || 'modelscript';
    var repo = p[1] || 'modelscript';
    document.title = owner + '/' + repo + ' — Studio';
    config.folderUri = { scheme: 'github', authority: '', path: '/' + owner + '/' + repo, query: 'ref=' + ref };
  }
  
  var endpoint = location.protocol + '//' + location.host + basePath + '/vscode-static';
  config.productConfiguration = config.productConfiguration || {};
  config.productConfiguration.webEndpointUrlTemplate = endpoint;
  config.productConfiguration.webviewContentExternalBaseUrlTemplate = endpoint + '/out/vs/workbench/contrib/webview/browser/pre/';
  config.productConfiguration.chatParticipantRegistry = '';
  
  el.setAttribute('data-settings', JSON.stringify(config));

  function handleIncomingBridgeData(data) {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'MODELSCRIPT_AUTH_SYNC' && data.user) {
      try {
        sessionStorage.setItem('modelscript.user', JSON.stringify(data.user));
        localStorage.setItem('modelscript.user', JSON.stringify(data.user));
      } catch (e) { /* ignore: storage quota/access restricted in sandboxed context */ }
    }
    if (data.type === 'MODELSCRIPT_MOUNT_ARTIFACT' && data.artifactId) {
      try {
        sessionStorage.setItem('modelscript.artifact_' + data.artifactId, JSON.stringify(data));
        localStorage.setItem('modelscript.artifact_' + data.artifactId, JSON.stringify(data));
        localStorage.setItem('modelscript:ide:memfs:artifact-' + data.artifactId, JSON.stringify(data));
        if (data.title) {
          document.title = data.title + ' — Studio';
        }
      } catch (e) { /* ignore: storage quota/access restricted in sandboxed context */ }
    }
  }

  function checkOriginAllowed(origin) {
    if (!origin || origin === 'null') return false;
    try {
      var u = new URL(origin);
      if (u.origin === window.location.origin) return true;
      var currentHost = window.location.hostname;
      var isLocalHostPage =
        currentHost === 'localhost' || currentHost === '127.0.0.1' || currentHost === '[::1]' || currentHost === '::1';
      if (
        isLocalHostPage &&
        (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === '::1')
      ) {
        return true;
      }
      var defaults = (config && config.configurationDefaults) || {};
      var airgapped = Boolean(defaults['modelscript.network.airgapped']);
      var trustedList = Array.isArray(defaults['modelscript.security.trustedOrigins'])
        ? defaults['modelscript.security.trustedOrigins']
        : [];
      for (var i = 0; i < trustedList.length; i++) {
        var entry = String(trustedList[i] || '').trim().replace(/\\/+$/, '');
        if (!entry) continue;
        if (entry === u.origin) return true;
        if (entry.indexOf('*.') === 0 && (u.hostname === entry.slice(2) || u.hostname.endsWith('.' + entry.slice(2)))) return true;
        if (entry.indexOf('https://*.') === 0 && u.protocol === 'https:' && (u.hostname === entry.slice(10) || u.hostname.endsWith('.' + entry.slice(10)))) return true;
      }
      if (airgapped) return false;
      if (u.protocol === 'https:' && (
        u.hostname === 'modelscript.org' || u.hostname.endsWith('.modelscript.org') ||
        u.hostname === 'modelscript.net' || u.hostname.endsWith('.modelscript.net')
      )) return true;
    } catch (e) { /* ignore: malformed origin URL falls through to deny */ }
    return false;
  }

  var targetOrigin = window.location.origin;
  try {
    if (document.referrer && checkOriginAllowed(document.referrer)) {
      targetOrigin = new URL(document.referrer).origin;
    }
  } catch (e) { /* ignore: malformed referrer falls back to window.location.origin */ }

  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'MODELSCRIPT_READY' }, targetOrigin);
    }
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({ type: 'MODELSCRIPT_READY' }, targetOrigin);
    }
  } catch (e) { /* ignore: cross-origin parent/opener postMessage may throw */ }

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      var bridgeChannel = new BroadcastChannel('modelscript:host-bridge');
      var requestedThemeSynced = false;
      bridgeChannel.addEventListener('message', function(ev) {
        handleIncomingBridgeData(ev.data);
        if (ev.data && ev.data.type === 'MODELSCRIPT_IDE_HEARTBEAT') {
          if (requestedTheme && !requestedThemeSynced) {
            requestedThemeSynced = true;
            bridgeChannel.postMessage({ type: 'MODELSCRIPT_THEME_SYNC', theme: requestedTheme });
          }
          if (activeMemfsTemplate && activeMemfsTemplate.startsWith('artifact-')) {
            var artId = activeMemfsTemplate.slice(9);
            var cachedArtifact = readCachedArtifactPayload(artId);
            if (cachedArtifact && (cachedArtifact.files || cachedArtifact.viewConfig || cachedArtifact.viewType)) {
              bridgeChannel.postMessage({
                type: 'MODELSCRIPT_MOUNT_ARTIFACT',
                artifactId: cachedArtifact.artifactId || cachedArtifact.id || activeMemfsTemplate,
                title: cachedArtifact.title,
                viewType: cachedArtifact.viewType,
                viewConfig: cachedArtifact.viewConfig,
                files: cachedArtifact.files,
                primaryFile: cachedArtifact.primaryFile,
              });
            }
          }
        }
      });
      bridgeChannel.postMessage({ type: 'MODELSCRIPT_READY' });
      if (requestedTheme) {
        bridgeChannel.postMessage({ type: 'MODELSCRIPT_THEME_SYNC', theme: requestedTheme });
      }
    } catch (e) { /* ignore: BroadcastChannel unavailable in opaque/sandboxed origin */ }
  }

  window.addEventListener('message', function(ev) {
    if (!checkOriginAllowed(ev.origin)) return;
    handleIncomingBridgeData(ev.data);
  });
})();
</script>`;

  return html.replace("</head>", patchScript + "\n</head>");
}

// Write workbench HTML
const workbenchDir = join(OUT_DIR, "vscode", "workbench");
mkdirSync(workbenchDir, { recursive: true });
writeFileSync(join(workbenchDir, "index.html"), renderStaticWorkbench());

// 5. Generate 2-level tile landing page
console.log("  Generating 2-level tile landing page...");
const landingHtml = renderLandingPageHtml(STUDIO_BASE_PATH);

writeFileSync(join(OUT_DIR, "index.html"), landingHtml);

// 6. SPA fallback
writeFileSync(join(OUT_DIR, "404.html"), landingHtml);

// 7. CNAME for custom domain (bare hostname only; GitHub Pages rejects paths with '/')
if (STUDIO_CNAME && !STUDIO_CNAME.includes("/")) {
  writeFileSync(join(OUT_DIR, "CNAME"), `${STUDIO_CNAME}\n`);
}

// 8. Copy favicon from web
const webFavicon = resolve(__dirname, "..", "..", "web", "public", "favicon.ico");
if (existsSync(webFavicon)) {
  cpSync(webFavicon, join(OUT_DIR, "favicon.ico"));
}

// 9. Disable Jekyll processing (ensures all files like .wasm are served as-is)
writeFileSync(join(OUT_DIR, ".nojekyll"), "");

// 9. Override root .gitignore so binaries are tracked by GitHub Pages deployment
writeFileSync(join(OUT_DIR, ".gitignore"), "!*.wasm\n!*.zip\n");

// 10. serve.json for local preview (adds required CORS/PNA/COI headers)
writeFileSync(
  join(OUT_DIR, "serve.json"),
  JSON.stringify(
    {
      headers: [
        {
          source: "**/*",
          headers: [
            { key: "Access-Control-Allow-Origin", value: "*" },
            { key: "Access-Control-Allow-Private-Network", value: "true" },
            { key: "Cross-Origin-Resource-Policy", value: "cross-origin" },
            { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
            { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
          ],
        },
      ],
    },
    null,
    2,
  ) + "\n",
);

console.log(`Static IDE build complete: ${OUT_DIR}`);
