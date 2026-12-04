// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isModelScriptPlatformUrl, withThemeParam } from "../docs/.vitepress/theme/util/url-theme.js";

describe("Docs URL theme propagation", () => {
  it("withThemeParam appends or replaces ?theme= while preserving existing query and hash", () => {
    assert.equal(
      withThemeParam("https://modelscript.net/editor", "light"),
      "https://modelscript.net/editor?theme=light",
    );
    assert.equal(
      withThemeParam("https://modelscript.net/editor?lang=modelica#m=abc", "light"),
      "https://modelscript.net/editor?lang=modelica&theme=light#m=abc",
    );
    assert.equal(
      withThemeParam("http://localhost:3000/editor?standalone=1&theme=dark#m=xyz", "light"),
      "http://localhost:3000/editor?standalone=1&theme=light#m=xyz",
    );
    assert.equal(withThemeParam("/vscode/workbench#memfs:empty", "light"), "/vscode/workbench?theme=light#memfs:empty");
    assert.equal(
      withThemeParam("https://modelscript.net/packages", "dark"),
      "https://modelscript.net/packages?theme=dark",
    );
  });

  it("isModelScriptPlatformUrl identifies modelscript.net, local platform origin, and workbench URLs", () => {
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net"), true);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/editor"), true);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/studio"), true);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/packages"), true);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/explore"), true);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/@omar"), true);
    assert.equal(isModelScriptPlatformUrl("https://sub.modelscript.net/studio"), true);
    assert.equal(isModelScriptPlatformUrl("/vscode/workbench#memfs:empty"), true);
    assert.equal(isModelScriptPlatformUrl("http://localhost:3000/packages", "http://localhost:3000"), true);

    // Excluded links: API/static endpoints, docs site, hash-only, non-HTTP schemes, third-party domains
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/api/v1/oembed"), false);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.net/static/embed.js"), false);
    assert.equal(isModelScriptPlatformUrl("https://modelscript.org/guide/introduction"), false);
    assert.equal(isModelScriptPlatformUrl("/guide/introduction", "http://localhost:3000"), false);
    assert.equal(isModelScriptPlatformUrl("#section"), false);
    assert.equal(isModelScriptPlatformUrl("mailto:sales@modelscript.org"), false);
    assert.equal(isModelScriptPlatformUrl("javascript:void(0)"), false);
    assert.equal(isModelScriptPlatformUrl("https://github.com/modelscript/modelscript"), false);
  });
});
