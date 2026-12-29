// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for SSR hydration markers, OP_HYDRATE_BIND encoding, and ClientRouter (`@modelscript/std/ui`).
import { Vector } from "@modelscript/std/coll/vector";
import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";
import {
  ClientRouter,
  DomPatchBuffer,
  OP_APPEND_CHILD,
  OP_CREATE_ELEM,
  OP_CREATE_TEXT,
  OP_HYDRATE_BIND,
  OP_SET_ATTR,
  encodeVNodeHydrate,
  encodeVNodeMount,
  msx,
  msxChild,
  msxFragment,
  msxProp,
  msxText,
  renderToString,
  renderToStringHydratable,
} from "../src/ui/index";

function readU32LE(bytes: String, offset: isize): i32 {
  unsafe {
    let b0 = bytes.data[offset] as i32;
    let b1 = bytes.data[offset + 1] as i32;
    let b2 = bytes.data[offset + 2] as i32;
    let b3 = bytes.data[offset + 3] as i32;
    return (b0 & 255) | ((b1 & 255) << 8) | ((b2 & 255) << 16) | ((b3 & 255) << 24);
  }
}

function collectElementIdsFromMount(patch: DomPatchBuffer): Vector<i32> {
  let ids = new Vector<i32>(8);
  let bytes = patch.toBytes();
  let pos: isize = 0;
  while (pos < bytes.len) {
    let op: i32 = 0;
    unsafe {
      op = (bytes.data[pos] as i32) & 255;
    }
    pos += 1;
    if (op == OP_CREATE_ELEM) {
      let id = readU32LE(bytes, pos);
      pos += 4;
      let slen = readU32LE(bytes, pos);
      pos += 4 + (slen as isize);
      ids.push(id);
    } else if (op == OP_CREATE_TEXT) {
      pos += 4;
      let slen = readU32LE(bytes, pos);
      pos += 4 + (slen as isize);
    } else if (op == OP_SET_ATTR) {
      pos += 4;
      let klen = readU32LE(bytes, pos);
      pos += 4 + (klen as isize);
      let vlen = readU32LE(bytes, pos);
      pos += 4 + (vlen as isize);
    } else if (op == OP_APPEND_CHILD) {
      pos += 8;
    } else {
      break;
    }
  }
  return ids;
}

export function test_ssr_hydratable_ids_match_mount(): i32 {
  arenaInit(4);
  // Pre-order IDs (Fragment is transparent, Text consumes an ID):
  //   div          -> 1
  //   Fragment     -> (transparent)
  //     "lead"     -> 2 (Text)
  //     span       -> 3
  //       "hi"     -> 4 (Text)
  //   br           -> 5 (void element)
  //   button       -> 6
  //     "go"       -> 7 (Text)
  let tree = msx(
    "div",
    msxProp("class", "card", null),
    msxChild(
      msxFragment(
        msxChild(
          msxText("lead"),
          msxChild(
            msx("span", null, msxChild(msxText("hi"), null)),
            null
          )
        )
      ),
      msxChild(
        msx("br", null, null),
        msxChild(
          msx("button", msxProp("type", "submit", null), msxChild(msxText("go"), null)),
          null
        )
      )
    )
  );

  let plain = renderToString(tree);
  let expectedPlain = "<div class=\"card\">lead<span>hi</span><br><button type=\"submit\">go</button></div>";
  if (assertTrue(plain == expectedPlain) != 0) return 1;

  let hydratable = renderToStringHydratable(tree);
  let expectedHydratable =
    "<div data-ms-id=\"1\" class=\"card\">lead<span data-ms-id=\"3\">hi</span><br data-ms-id=\"5\"><button data-ms-id=\"6\" type=\"submit\">go</button></div>";
  if (assertTrue(hydratable == expectedHydratable) != 0) return 2;

  let mountPatch = encodeVNodeMount(tree, 0);
  let mountElemIds = collectElementIdsFromMount(mountPatch);
  if (assertEqual(mountElemIds.len as i32, 4) != 0) return 3;
  if (assertEqual(mountElemIds.get(0), 1) != 0) return 4;
  if (assertEqual(mountElemIds.get(1), 3) != 0) return 5;
  if (assertEqual(mountElemIds.get(2), 5) != 0) return 6;
  if (assertEqual(mountElemIds.get(3), 6) != 0) return 7;
  return 0;
}

export function test_encode_vnode_hydrate_opcodes(): i32 {
  arenaInit(4);
  // Top-level Fragment wrapping Text + Element + nested Element:
  //   Fragment     -> (transparent)
  //     "intro"    -> 1 (Text)
  //     section    -> 2
  //       h1       -> 3
  //         "T"    -> 4 (Text)
  //       img      -> 5 (void)
  let tree = msxFragment(
    msxChild(
      msxText("intro"),
      msxChild(
        msx(
          "section",
          null,
          msxChild(
            msx("h1", null, msxChild(msxText("T"), null)),
            msxChild(msx("img", msxProp("src", "a.png", null), null), null)
          )
        ),
        null
      )
    )
  );

  let hydPatch = encodeVNodeHydrate(tree, 0);
  if (assertEqual(hydPatch.opCount, 3) != 0) return 1;

  let bytes = hydPatch.toBytes();
  if (assertEqual(bytes.len as i32, 15) != 0) return 2;

  let mountIds = collectElementIdsFromMount(encodeVNodeMount(tree, 0));
  if (assertEqual(mountIds.len as i32, 3) != 0) return 3;

  let i: isize = 0;
  while (i < 3) {
    let base = i * 5;
    let op: i32 = 0;
    unsafe {
      op = (bytes.data[base] as i32) & 255;
    }
    let id = readU32LE(bytes, base + 1);
    if (assertEqual(op, OP_HYDRATE_BIND) != 0) return 10 + (i as i32);
    if (assertEqual(id, mountIds.get(i)) != 0) return 20 + (i as i32);
    i += 1;
  }
  if (assertEqual(mountIds.get(0), 2) != 0) return 30;
  if (assertEqual(mountIds.get(1), 3) != 0) return 31;
  if (assertEqual(mountIds.get(2), 5) != 0) return 32;

  // Non-zero startId shifts sequence identically to encodeVNodeMount(tree, 10)
  let shifted = encodeVNodeHydrate(tree, 10);
  let shiftedBytes = shifted.toBytes();
  if (assertEqual(readU32LE(shiftedBytes, 1), 12) != 0) return 33;
  if (assertEqual(readU32LE(shiftedBytes, 6), 13) != 0) return 34;
  if (assertEqual(readU32LE(shiftedBytes, 11), 15) != 0) return 35;
  return 0;
}

export function test_client_router_matching_and_listeners(): i32 {
  arenaInit(4);
  let router = new ClientRouter();
  router.addRoute("/", 1);
  router.addRoute("/about", 2);
  router.addRoute("/invoices/:id", 3);
  router.addRoute("/orgs/:org/users/:user", 4);
  router.addRoute("/files/*", 5);

  if (assertTrue(router.currentPath() == "/") != 0) return 1;

  // Static root and trailing slashes
  let mRoot = router.matchPath("/");
  if (assertTrue(mRoot.matched) != 0) return 2;
  if (assertEqual(mRoot.routeId, 1) != 0) return 3;

  let mAbout = router.matchPath("/about/?ref=nav#top");
  if (assertTrue(mAbout.matched) != 0) return 4;
  if (assertEqual(mAbout.routeId, 2) != 0) return 5;
  if (assertTrue(mAbout.path == "/about/") != 0) return 6;

  // Dynamic :param with ?query and #hash stripped
  let mInv = router.matchPath("/invoices/42?tab=lines#top");
  if (assertTrue(mInv.matched) != 0) return 7;
  if (assertEqual(mInv.routeId, 3) != 0) return 8;
  let invId = mInv.param("id");
  if (assertTrue(invId != null && invId == "42") != 0) return 9;
  if (assertTrue(mInv.param("missing") == null) != 0) return 10;

  // Multiple params
  let mMulti = router.matchPath("/orgs/acme/users/ada#profile");
  if (assertTrue(mMulti.matched) != 0) return 11;
  if (assertEqual(mMulti.routeId, 4) != 0) return 12;
  let orgVal = mMulti.param("org");
  let userVal = mMulti.param("user");
  if (assertTrue(orgVal != null && orgVal == "acme") != 0) return 13;
  if (assertTrue(userVal != null && userVal == "ada") != 0) return 14;

  // Trailing wildcard *
  let mFile = router.matchPath("/files/a/b/c.pdf?dl=1");
  if (assertTrue(mFile.matched) != 0) return 15;
  if (assertEqual(mFile.routeId, 5) != 0) return 16;

  // Non-matching path
  let mMiss = router.matchPath("/unknown/path");
  if (assertFalse(mMiss.matched) != 0) return 17;
  if (assertEqual(mMiss.routeId, -1) != 0) return 18;

  // Navigation listeners & currentPath update
  let navCount: i32 = 0;
  let lastPath: String = "";
  router.onNavigate((p: String) => {
    navCount += 1;
    lastPath = p;
  });
  let navMatch = router.navigate("/invoices/99?print=1");
  if (assertTrue(navMatch.matched) != 0) return 19;
  if (assertEqual(navMatch.routeId, 3) != 0) return 20;
  let navId = navMatch.param("id");
  if (assertTrue(navId != null && navId == "99") != 0) return 21;
  if (assertTrue(router.currentPath() == "/invoices/99?print=1") != 0) return 22;
  if (assertEqual(navCount, 1) != 0) return 23;
  if (assertTrue(lastPath == "/invoices/99?print=1") != 0) return 24;

  return 0;
}
