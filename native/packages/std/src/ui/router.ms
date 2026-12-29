// SPDX-License-Identifier: AGPL-3.0-or-later
// Client-side SPA route matcher and navigation listener registry (`@modelscript/std/ui/router`).
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";

export struct RouteParam {
  key: String;
  value: String;

  new(key: String, value: String): RouteParam {
    return RouteParam { key: key, value: value };
  }
}

export struct RouteListener {
  cb: (String) => void;

  new(cb: (String) => void): RouteListener {
    return RouteListener { cb: cb };
  }
}

struct RouteEntry {
  pattern: String;
  routeId: i32;

  new(pattern: String, routeId: i32): RouteEntry {
    return RouteEntry { pattern: pattern, routeId: routeId };
  }
}

export class RouteMatch {
  matched: bool;
  routeId: i32;
  pattern: String;
  path: String;
  params: Vector<RouteParam>;

  constructor(
    matched: bool,
    routeId: i32,
    pattern: String,
    path: String,
    params: Vector<RouteParam>
  ) {
    this.matched = matched;
    this.routeId = routeId;
    this.pattern = pattern;
    this.path = path;
    this.params = params;
  }

  param(key: String): String? {
    let i: isize = 0;
    while (i < this.params.len) {
      let entry = this.params.getUnchecked(i);
      if (entry.key == key) {
        return entry.value;
      }
      i += 1;
    }
    return null;
  }
}

function stripQueryAndHash(raw: String): String {
  let qIdx = raw.indexOf(63u8);
  let hIdx = raw.indexOf(35u8);
  let end = raw.len;
  if (qIdx >= 0 && qIdx < end) {
    end = qIdx;
  }
  if (hIdx >= 0 && hIdx < end) {
    end = hIdx;
  }
  if (end < raw.len) {
    return raw.slice(0, end);
  }
  return raw;
}

function splitPathSegments(path: String): Vector<String> {
  let segs = new Vector<String>(8);
  let n = path.len;
  let i: isize = 0;
  unsafe {
    while (i < n) {
      while (i < n && path.data[i] == 47u8) {
        i += 1;
      }
      let start = i;
      while (i < n && path.data[i] != 47u8) {
        i += 1;
      }
      if (i > start) {
        segs.push(path.slice(start, i));
      }
    }
  }
  return segs;
}

function matchSegments(
  patSegs: Vector<String>,
  pathSegs: Vector<String>,
  outParams: Vector<RouteParam>
): bool {
  let i: isize = 0;
  while (i < patSegs.len) {
    let p = patSegs.getUnchecked(i);
    if (p == "*") {
      return true;
    }
    if (i >= pathSegs.len) {
      return false;
    }
    let s = pathSegs.getUnchecked(i);
    if (p.len > 1 && p.startsWith(":")) {
      outParams.push(RouteParam.new(p.slice(1, p.len), s));
    } else if (p != s) {
      return false;
    }
    i += 1;
  }
  return patSegs.len == pathSegs.len;
}

export class ClientRouter {
  routes: Vector<RouteEntry>;
  listeners: Vector<RouteListener>;
  activePath: String;

  constructor() {
    this.routes = new Vector<RouteEntry>(8);
    this.listeners = new Vector<RouteListener>(4);
    this.activePath = "/";
  }

  addRoute(pattern: String, routeId: i32): void {
    this.routes.push(RouteEntry.new(pattern, routeId));
  }

  matchPath(path: String): RouteMatch {
    let cleanPath = stripQueryAndHash(path);
    let pathSegs = splitPathSegments(cleanPath);
    let i: isize = 0;
    while (i < this.routes.len) {
      let entry = this.routes.getUnchecked(i);
      let patSegs = splitPathSegments(stripQueryAndHash(entry.pattern));
      let params = new Vector<RouteParam>(4);
      if (matchSegments(patSegs, pathSegs, params)) {
        return new RouteMatch(true, entry.routeId, entry.pattern, cleanPath, params);
      }
      i += 1;
    }
    return new RouteMatch(false, -1, "", cleanPath, new Vector<RouteParam>(0));
  }

  currentPath(): String {
    return this.activePath;
  }

  onNavigate(cb: (String) => void): void {
    this.listeners.push(RouteListener.new(cb));
  }

  navigate(path: String): RouteMatch {
    this.activePath = path;
    let m = this.matchPath(path);
    let count = this.listeners.len;
    let i: isize = 0;
    while (i < count) {
      let listener = this.listeners.getUnchecked(i);
      let cb = listener.cb;
      cb(path);
      i += 1;
    }
    return m;
  }
}
