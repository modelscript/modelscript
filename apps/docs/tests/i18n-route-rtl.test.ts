// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isArabicRoutePath } from "../docs/.vitepress/theme/i18n/route-locale.js";

describe("Docs i18n route direction resolution", () => {
  it("isArabicRoutePath matches /blog/ar/ routes and excludes English blog and docs routes", () => {
    assert.equal(isArabicRoutePath("/blog/ar/2026-12-11-open-source-epanet-mezzeh-water"), true);
    assert.equal(isArabicRoutePath("/blog/ar/2026-12-11-open-source-epanet-mezzeh-water.html"), true);
    assert.equal(isArabicRoutePath("/blog/ar/"), true);
    assert.equal(isArabicRoutePath("/blog/ar"), true);
    assert.equal(isArabicRoutePath("/blog/2026-12-11-open-source-epanet-mezzeh-water"), false);
    assert.equal(isArabicRoutePath("/blog/"), false);
    assert.equal(isArabicRoutePath("/guide/getting-started"), false);
    assert.equal(isArabicRoutePath("/blog/architecture"), false);
  });
});
