// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript browser web capabilities bridge with in-memory SSR/test fallback (`@modelscript/std/ui/web`).
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { Resource } from "./resource";
import { onCleanup } from "./signal";

export struct WebFetchResponse {
  status: i32;
  ok: bool;
  body: String;
  error: String;
}

export struct WebStorageEntry {
  key: String;
  val: String;
  active: bool;
}

export struct WebTimerEntry {
  id: i32;
  fireAtMs: i64;
  active: bool;
  cb: () => void;
}

function defaultMockFetch(method: String, url: String, body: String): WebFetchResponse {
  let _m = method;
  let _u = url;
  let _b = body;
  return WebFetchResponse {
    status: 501,
    ok: false,
    body: "",
    error: "No fetch handler registered",
  };
}

export class WebHostBridge {
  storage: Vector<WebStorageEntry>;
  timers: Vector<WebTimerEntry>;
  nextTimerId: i32;
  nowMs: i64;
  nextFetchId: i32;
  mockFetchFn: (String, String, String) => WebFetchResponse;
  clipboardText: String;
  lastDownloadName: String;
  lastDownloadMime: String;
  lastDownloadData: String;

  constructor() {
    this.storage = new Vector<WebStorageEntry>(16);
    this.timers = new Vector<WebTimerEntry>(16);
    this.nextTimerId = 1;
    this.nowMs = 0 as i64;
    this.nextFetchId = 1;
    this.mockFetchFn = defaultMockFetch;
    this.clipboardText = "";
    this.lastDownloadName = "";
    this.lastDownloadMime = "";
    this.lastDownloadData = "";
  }

  storageSet(key: String, val: String): void {
    let i: isize = 0;
    while (i < this.storage.len) {
      let entry = this.storage.getUnchecked(i);
      if (entry.active && entry.key == key) {
        entry.val = val;
        this.storage.setUnchecked(i, entry);
        return;
      }
      i += 1;
    }
    this.storage.push(WebStorageEntry {
      key: key,
      val: val,
      active: true,
    });
  }

  storageGet(key: String): String? {
    let i: isize = 0;
    while (i < this.storage.len) {
      let entry = this.storage.getUnchecked(i);
      if (entry.active && entry.key == key) {
        return entry.val;
      }
      i += 1;
    }
    return null;
  }

  storageRemove(key: String): void {
    let i: isize = 0;
    while (i < this.storage.len) {
      let entry = this.storage.getUnchecked(i);
      if (entry.active && entry.key == key) {
        entry.active = false;
        this.storage.setUnchecked(i, entry);
        return;
      }
      i += 1;
    }
  }

  storageClear(): void {
    this.storage = new Vector<WebStorageEntry>(16);
  }

  setTimeout(delayMs: i32, cb: () => void): i32 {
    let d: i64 = (delayMs as i64) if delayMs > 0 else (0 as i64);
    let id = this.nextTimerId;
    this.nextTimerId += 1;
    this.timers.push(WebTimerEntry {
      id: id,
      fireAtMs: this.nowMs + d,
      active: true,
      cb: cb,
    });
    return id;
  }

  clearTimeout(timerId: i32): void {
    let i: isize = 0;
    while (i < this.timers.len) {
      let entry = this.timers.getUnchecked(i);
      if (entry.active && entry.id == timerId) {
        entry.active = false;
        this.timers.setUnchecked(i, entry);
        return;
      }
      i += 1;
    }
  }

  flushTimers(nowMs: i64): i32 {
    if (nowMs > this.nowMs) {
      this.nowMs = nowMs;
    }
    let fired: i32 = 0;
    let i: isize = 0;
    while (i < this.timers.len) {
      let entry = this.timers.getUnchecked(i);
      if (entry.active && entry.fireAtMs <= this.nowMs) {
        entry.active = false;
        this.timers.setUnchecked(i, entry);
        let f = entry.cb;
        f();
        fired += 1;
      }
      i += 1;
    }
    return fired;
  }

  registerMockFetch(handler: (String, String, String) => WebFetchResponse): void {
    this.mockFetchFn = handler;
  }

  fetch(
    method: String,
    url: String,
    body: String,
    onDone: (WebFetchResponse) => void
  ): i32 {
    let reqId = this.nextFetchId;
    this.nextFetchId += 1;
    let h = this.mockFetchFn;
    let resp = h(method, url, body);
    onDone(resp);
    return reqId;
  }

  clipboardWrite(text: String): void {
    this.clipboardText = text;
  }

  clipboardLast(): String {
    return this.clipboardText;
  }

  downloadBlob(filename: String, mimeType: String, data: String): void {
    this.lastDownloadName = filename;
    this.lastDownloadMime = mimeType;
    this.lastDownloadData = data;
  }

  getLastDownloadName(): String {
    return this.lastDownloadName;
  }

  reset(): void {
    this.storage = new Vector<WebStorageEntry>(16);
    this.timers = new Vector<WebTimerEntry>(16);
    this.nextTimerId = 1;
    this.nowMs = 0 as i64;
    this.nextFetchId = 1;
    this.mockFetchFn = defaultMockFetch;
    this.clipboardText = "";
    this.lastDownloadName = "";
    this.lastDownloadMime = "";
    this.lastDownloadData = "";
  }
}

let gWebHost: WebHostBridge? = null;

export function defaultWebHost(): WebHostBridge {
  let host = gWebHost;
  if (host == null) {
    let created = new WebHostBridge();
    gWebHost = created;
    return created;
  }
  return host;
}

export function webStorageSet(key: String, val: String): void {
  defaultWebHost().storageSet(key, val);
}

export function webStorageGet(key: String): String? {
  return defaultWebHost().storageGet(key);
}

export function webStorageRemove(key: String): void {
  defaultWebHost().storageRemove(key);
}

export function webStorageClear(): void {
  defaultWebHost().storageClear();
}

export function webSetTimeout(delayMs: i32, cb: () => void): i32 {
  return defaultWebHost().setTimeout(delayMs, cb);
}

export function webClearTimeout(timerId: i32): void {
  defaultWebHost().clearTimeout(timerId);
}

export function webFlushTimers(nowMs: i64): i32 {
  return defaultWebHost().flushTimers(nowMs);
}

export function useTimeout(delayMs: i32, cb: () => void): i32 {
  let id = webSetTimeout(delayMs, cb);
  onCleanup(() => {
    webClearTimeout(id);
  });
  return id;
}

export function webRegisterMockFetch(
  handler: (String, String, String) => WebFetchResponse
): void {
  defaultWebHost().registerMockFetch(handler);
}

export function webFetch(
  method: String,
  url: String,
  body: String,
  onDone: (WebFetchResponse) => void
): i32 {
  return defaultWebHost().fetch(method, url, body, onDone);
}

export function webFetchIntoResource<T>(
  method: String,
  url: String,
  body: String,
  res: Resource<T>,
  parseFn: (String) => T
): i32 {
  res.beginLoad();
  let host = defaultWebHost();
  let reqId = host.nextFetchId;
  host.nextFetchId += 1;
  let h = host.mockFetchFn;
  let resp = h(method, url, body);
  if (resp.ok) {
    let parsed = parseFn(resp.body);
    res.resolve(parsed);
  } else {
    let msg: String = resp.error if resp.error.len > 0 else "HTTP error";
    res.reject(msg);
  }
  return reqId;
}

export function webClipboardWrite(text: String): void {
  defaultWebHost().clipboardWrite(text);
}

export function webClipboardLast(): String {
  return defaultWebHost().clipboardLast();
}

export function webDownloadBlob(filename: String, mimeType: String, data: String): void {
  defaultWebHost().downloadBlob(filename, mimeType, data);
}

export function webLastDownloadName(): String {
  return defaultWebHost().getLastDownloadName();
}
