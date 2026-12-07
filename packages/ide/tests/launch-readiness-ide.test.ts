// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as vscode from "vscode";
import { WORKER_BOOTSTRAP_CODE } from "../src/desktop-client-main.js";
import { isAllowedExternalUrl, resolveContainedUri } from "../src/webview/shared/extension-lsp-bridge.js";

describe("Launch Readiness IDE Security & Desktop Boot", () => {
  it("WORKER_BOOTSTRAP_CODE parses as valid plain JavaScript without TypeScript syntax", () => {
    assert.doesNotThrow(() => {
      new Function(WORKER_BOOTSTRAP_CODE);
    });
    assert.ok(!WORKER_BOOTSTRAP_CODE.includes("as NodeJS.ErrnoException"));
  });

  it("resolveContainedUri rejects path traversal, absolute paths, backslashes, and NUL bytes", () => {
    const base = vscode.Uri.file("/workspace/project");
    assert.ok(resolveContainedUri(base, "models/pendulum.mo"));
    assert.ok(resolveContainedUri(base, "sub/../models/pendulum.mo"));
    assert.strictEqual(resolveContainedUri(base, "../secret.txt"), null);
    assert.strictEqual(resolveContainedUri(base, "a/../../secret.txt"), null);
    assert.strictEqual(resolveContainedUri(base, "/etc/passwd"), null);
    assert.strictEqual(resolveContainedUri(base, "C:\\Windows\\win.ini"), null);
    assert.strictEqual(resolveContainedUri(base, "foo\0bar"), null);
    assert.strictEqual(resolveContainedUri(base, ""), null);
  });

  it("isAllowedExternalUrl allows only http(s) URLs and rejects file/smb/javascript schemes", () => {
    assert.strictEqual(isAllowedExternalUrl("https://modelscript.org/docs"), true);
    assert.strictEqual(isAllowedExternalUrl("http://localhost:3000"), true);
    assert.strictEqual(isAllowedExternalUrl("file:///etc/passwd"), false);
    assert.strictEqual(isAllowedExternalUrl("smb://evil/share"), false);
    assert.strictEqual(isAllowedExternalUrl("javascript:alert(1)"), false);
    assert.strictEqual(isAllowedExternalUrl(""), false);
  });
});
