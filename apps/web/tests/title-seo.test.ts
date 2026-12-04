// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isModelScriptOrgHost } from "../src/util/host-mode.js";
import { formatPageTitle, setActiveBrandName } from "../src/util/title.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("Title & SEO Infrastructure", () => {
  it("formats page titles correctly with default ModelScript Network brand suffix and white-label overrides", () => {
    setActiveBrandName("ModelScript Network");
    assert.equal(formatPageTitle("Dashboard"), "Dashboard | ModelScript Network");
    assert.equal(formatPageTitle("Explore"), "Explore | ModelScript Network");
    assert.equal(formatPageTitle(""), "ModelScript Network");
    assert.equal(formatPageTitle(undefined), "ModelScript Network");

    setActiveBrandName("ETH Aero Lab");
    assert.equal(formatPageTitle("Dashboard"), "Dashboard | ETH Aero Lab");
    assert.equal(formatPageTitle(undefined), "ETH Aero Lab");
    setActiveBrandName("ModelScript Network");
  });

  it("verifies public/robots.txt contains correct crawl rules and sitemap reference", () => {
    const robotsPath = path.resolve(__dirname, "../public/robots.txt");
    assert.ok(fs.existsSync(robotsPath), "robots.txt must exist in public directory");
    const content = fs.readFileSync(robotsPath, "utf-8");
    assert.ok(content.includes("User-agent: *"), "Must specify wildcard user agent");
    assert.ok(content.includes("Sitemap:"), "Must reference sitemap");
  });

  it("verifies public/sitemap.xml contains valid XML and core routes", () => {
    const sitemapPath = path.resolve(__dirname, "../public/sitemap.xml");
    assert.ok(fs.existsSync(sitemapPath), "sitemap.xml must exist in public directory");
    const content = fs.readFileSync(sitemapPath, "utf-8");
    assert.ok(content.includes('<?xml version="1.0" encoding="UTF-8"?>'), "Must have XML declaration");
    assert.ok(content.includes("<urlset"), "Must have urlset root");
    assert.ok(content.includes("/packages"), "Must list packages route");
    assert.ok(content.includes("/editor"), "Must list editor route");
    assert.ok(content.includes("/studio"), "Must list studio route");
    assert.ok(!content.includes("/explore"), "Must not list disabled explore route");
  });

  it("sets ModelScript Editor page title without ModelScript suffix on initial load and after mount", () => {
    const indexHtml = fs.readFileSync(path.resolve(__dirname, "../index.html"), "utf-8");
    const bootInitJs = fs.readFileSync(path.resolve(__dirname, "../public/boot-init.js"), "utf-8");
    const modelScriptEditorPage = fs.readFileSync(
      path.resolve(__dirname, "../src/pages/ModelScriptEditorPage.tsx"),
      "utf-8",
    );

    assert.ok(
      indexHtml.includes('<script src="/boot-init.js"></script>') && bootInitJs.includes('"ModelScript Editor"'),
      "index.html / boot-init.js must set initial document.title to ModelScript Editor for /editor routes",
    );
    assert.ok(
      modelScriptEditorPage.includes(
        'usePageTitle(currentTitle ? `${currentTitle} — ModelScript Editor` : "ModelScript Editor", { includeBrand: false })',
      ),
      "ModelScriptEditorPage must call usePageTitle with ModelScript Editor and includeBrand: false",
    );
  });

  it("detects standalone ModelScript hosts and ?standalone=1", () => {
    assert.equal(isModelScriptOrgHost({ hostname: "modelscript.org", port: "", search: "" }), true);
    assert.equal(isModelScriptOrgHost({ hostname: "localhost", port: "5173", search: "" }), true);
    assert.equal(isModelScriptOrgHost({ hostname: "localhost", port: "3001", search: "?standalone=1" }), true);
    assert.equal(isModelScriptOrgHost({ hostname: "localhost", port: "3001", search: "" }), false);
    assert.equal(isModelScriptOrgHost({ hostname: "modelscript.net", port: "", search: "" }), false);
  });
});
