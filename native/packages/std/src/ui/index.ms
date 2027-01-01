// SPDX-License-Identifier: AGPL-3.0-or-later
// UI VNode, SSR HTML renderer, reactive store, reconciler, and binary DOM patch encoder barrel exports (`@modelscript/std/ui/index`).

export {
  VNodeKind,
  UiActionEntry,
  UiInputEntry,
  UiEventRegistry,
  registerUiAction,
  registerUiInput,
  dispatchUiEvent,
  unregisterUiEvent,
  clearUiEvents,
  activeUiEventCount,
  MsxProp,
  MsxChild,
  VNode,
  msxProp,
  msxChild,
  msxText,
  msxDynamicText,
  msxFragment,
  msxPortal,
  msx,
} from "./vnode";

export {
  escapeHtml,
  isVoidTag,
  renderToString,
  renderToStringHydratable,
} from "./ssr";

export {
  OP_CREATE_ELEM,
  OP_CREATE_TEXT,
  OP_SET_ATTR,
  OP_REMOVE_ATTR,
  OP_APPEND_CHILD,
  OP_SET_TEXT,
  OP_REMOVE_NODE,
  OP_BIND_EVENT,
  OP_HYDRATE_BIND,
  OP_INSERT_BEFORE,
  OP_SET_PROP,
  OP_MOUNT_PORTAL,
  DomPatchBuffer,
  encodeVNodeMount,
  encodeVNodeHydrate,
} from "./dom-patch";

export {
  SignalSubscriber,
  BatchFlusher,
  ReactiveStore,
  ReactiveSignal,
  batchUpdate,
} from "./store";

export {
  KeyedItem,
  diffVNode,
  reconcileKeyedList,
  showWhen,
} from "./reconcile";

export {
  RouteParam,
  RouteMatch,
  RouteListener,
  ClientRouter,
} from "./router";

export {
  VirtualRange,
  computeVirtualRange,
  renderVirtualContainer,
} from "./virtual-list";

export {
  Owner,
  ReactiveNode,
  Signal,
  Computed,
  Effect,
  UiContext,
  createSignal,
  createMemo,
  createEffect,
  createRoot,
  onCleanup,
  getCurrentOwner,
  runWithOwner,
  disposeOwner,
  untrack,
  batchSignals,
  createContext,
  provideContext,
  useContext,
} from "./signal";

export {
  ResourceStatus,
  Resource,
  createResource,
  ErrorBoundaryBody,
  renderErrorBoundary,
} from "./resource";

export {
  msxSignalText,
  msxSignalInt,
  msxMemoText,
  msxMemoInt,
  msxShow,
  msxFor,
  ReactiveDomRoot,
} from "./reactive-dom";

export {
  WebFetchResponse,
  WebStorageEntry,
  WebTimerEntry,
  WebHostBridge,
  defaultWebHost,
  webStorageSet,
  webStorageGet,
  webStorageRemove,
  webStorageClear,
  webSetTimeout,
  webClearTimeout,
  webFlushTimers,
  useTimeout,
  webRegisterMockFetch,
  webFetch,
  webFetchIntoResource,
  webClipboardWrite,
  webClipboardLast,
  webDownloadBlob,
  webLastDownloadName,
} from "./web";
