// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Manages the Custom Text Editor representing the Modelica Diagram View.
// Communicates with the LSP server via the LanguageClient to get diagram data,
// and posts it to the webview for X6 rendering.

import { isOptimisticDiagramActionBatch, SerializedDiagramEditRunner } from "@modelscript/diagram/action-dispatch";
import { DiagramMethods } from "@modelscript/diagram/protocol";
import * as vscode from "vscode";
import { LanguageClient } from "vscode-languageclient/browser";
import { getNonce } from "./utils/nonce.js";

/**
 * Custom text editor provider that renders interactive graphical schematic diagrams
 * (Modelica, SysML v2, SSP, PSCAD) synchronized bi-directionally with source text.
 */
export class DiagramEditorProvider implements vscode.CustomTextEditorProvider {
  /** Custom editor view type identifier registered with VS Code. */
  public static readonly viewType = "modelscript.diagram";

  /** Set of currently open diagram webview panels across the workspace. */
  public readonly activeWebviews = new Set<vscode.WebviewPanel>();
  /** Optional callback invoked when a document is opened in the diagram editor. */
  public onDidOpenDocument?: ((uri: string) => void) | undefined;

  /** Singleton instance of the provider */
  public static instance: DiagramEditorProvider | undefined;

  /** Post simulation telemetry data to all active diagram webviews for a URI */

  public static postSimulationData(uri: string, simData: unknown): void {
    if (!DiagramEditorProvider.instance) return;
    DiagramEditorProvider.instance.postToActiveWebviews({
      type: "simulationData",
      uri,
      data: simData,
    });
  }

  /**
   * Initializes the diagram editor provider and registers the `modelscript.autoLayout` command.
   */
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly client: LanguageClient,
  ) {
    DiagramEditorProvider.instance = this;
    context.subscriptions.push(
      vscode.commands.registerCommand("modelscript.autoLayout", () => {
        for (const panel of this.activeWebviews) {
          if (panel.active) {
            panel.webview.postMessage({ type: "autoLayout" });
          }
        }
      }),
    );
  }

  /** Post a message to all active diagram webviews */

  public postToActiveWebviews(message: unknown): void {
    for (const panel of this.activeWebviews) {
      panel.webview.postMessage(message);
    }
  }

  /** Post a message to all active diagram webviews except the sender */

  public postToActiveWebviewsExcept(sourcePanel: vscode.WebviewPanel, message: unknown): void {
    for (const panel of this.activeWebviews) {
      if (panel !== sourcePanel) {
        panel.webview.postMessage(message);
      }
    }
  }

  /**
   * Resolves a custom text editor by binding the webview lifecycle, message handlers,
   * and incremental document synchronization to the backing `vscode.TextDocument`.
   */
  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,

    _token: vscode.CancellationToken,
  ): Promise<void> {
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "dist"),
        vscode.Uri.joinPath(this.context.extensionUri, "server", "dist"),
      ],
    };

    this.activeWebviews.add(webviewPanel);
    webviewPanel.onDidDispose(() => {
      this.activeWebviews.delete(webviewPanel);
    });

    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview);

    // Tracks the kind of edit that was just applied to the document.
    let pendingRenderHint: "none" | "immediate" | "debounced" | null = null;
    let updateTimeout: ReturnType<typeof setTimeout> | null = null;
    let diagramRequestNonce = 0;
    const uriString = document.uri.toString();
    this.onDidOpenDocument?.(uriString);
    const languageId =
      document.languageId && document.languageId !== "" ? document.languageId : uriString.split(".").pop() || "generic";
    let currentDiagramType = "All";
    let currentClassName: string | undefined = undefined;
    const rootLabel =
      document.uri.path
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "") || "Root";
    interface BreadcrumbEntry {
      id: string;
      label: string;
      diagramType?: string | undefined;
    }
    let breadcrumbStack: BreadcrumbEntry[] = [{ id: "", label: rootLabel, diagramType: currentDiagramType }];
    const postBreadcrumbs = () => {
      webviewPanel.webview.postMessage({
        type: "breadcrumbsUpdate",
        breadcrumbs: breadcrumbStack,
      });
    };
    const diagramEditRunner = new SerializedDiagramEditRunner();
    let isApplyingDiagramEdit = false;
    let isSpatialEditPending = false;
    let lastOptimisticEditTime = 0;
    let isAddComponentPending = false;
    let hasRenderedDiagramOnce = false;
    // True when a text-change-triggered update has been scheduled (debounced or immediate).
    // Prevents projectTreeChanged from scheduling a redundant second rebuild.
    let textChangeUpdatePending = false;

    /** Immediately request fresh diagram data (cancels any pending debounced request). */
    const immediateUpdate = (showLoading = false) => {
      if (updateTimeout) clearTimeout(updateTimeout);
      updateTimeout = null;
      textChangeUpdatePending = false;
      diagramRequestNonce++;
      const currentNonce = diagramRequestNonce;
      if (showLoading || !hasRenderedDiagramOnce) {
        webviewPanel.webview.postMessage({ type: "loading" });
      }
      this.requestDiagramData(
        webviewPanel,
        uriString,
        currentDiagramType,
        currentClassName,
        { isCanceled: () => diagramRequestNonce !== currentNonce },
        () => {
          hasRenderedDiagramOnce = true;
        },
      );
    };

    /** Request diagram data after a debounce (for external text changes like user typing). */
    const debouncedUpdate = (delayMs = 500, showLoading = false) => {
      if (updateTimeout) clearTimeout(updateTimeout);
      updateTimeout = setTimeout(() => {
        textChangeUpdatePending = false;
        diagramRequestNonce++;
        const currentNonce = diagramRequestNonce;
        if (showLoading || !hasRenderedDiagramOnce) {
          webviewPanel.webview.postMessage({ type: "loading" });
        }
        this.requestDiagramData(
          webviewPanel,
          uriString,
          currentDiagramType,
          currentClassName,
          { isCanceled: () => diagramRequestNonce !== currentNonce },
          () => {
            hasRenderedDiagramOnce = true;
          },
        );
      }, delayMs);
    };

    const applyCompoundEdits = async (
      uri: string,
      edits?: vscode.TextEdit[] | undefined,
      sidecar?: { uri: string; content: string } | undefined,
    ) => {
      const workspaceEdit = new vscode.WorkspaceEdit();
      const parsedUri = vscode.Uri.parse(uri);
      if (edits && edits.length > 0) {
        for (const edit of edits) {
          workspaceEdit.replace(parsedUri, edit.range, edit.newText);
        }
      }

      if (sidecar?.uri && typeof sidecar.content === "string") {
        try {
          const sidecarUri = vscode.Uri.parse(sidecar.uri);
          let sidecarDoc: vscode.TextDocument | undefined;
          try {
            sidecarDoc = await vscode.workspace.openTextDocument(sidecarUri);
          } catch {
            // Not opened / may not exist yet
          }
          if (sidecarDoc) {
            const lastLine = Math.max(0, sidecarDoc.lineCount - 1);
            const lastChar = sidecarDoc.lineCount > 0 ? sidecarDoc.lineAt(lastLine).text.length : 0;
            const fullRange = new vscode.Range(0, 0, lastLine, lastChar);
            workspaceEdit.replace(sidecarUri, fullRange, sidecar.content);
          } else {
            workspaceEdit.createFile(sidecarUri, {
              overwrite: true,
              contents: new TextEncoder().encode(sidecar.content),
            });
          }
        } catch (e) {
          console.error("[diagram] Error staging compound sidecar edit:", e);
          try {
            const sidecarUri = vscode.Uri.parse(sidecar.uri);
            await vscode.workspace.fs.writeFile(sidecarUri, new TextEncoder().encode(sidecar.content));
          } catch (fsErr) {
            console.error("[diagram] Error fallback-writing sidecar layout to disk:", fsErr);
          }
        }
      }

      isApplyingDiagramEdit = true;
      try {
        await vscode.workspace.applyEdit(workspaceEdit);
      } finally {
        isApplyingDiagramEdit = false;
      }
    };

    /**
     * Wait for the next `onDidChangeTextDocument` event for our document,
     * with a safety timeout. Replaces the old `setTimeout(50)` hack.
     *
     * Returns a promise that resolves once the change event fires (and
     * the `pendingRenderHint` is consumed by the change handler), or
     * after `timeoutMs` if the event never fires (e.g., text didn't
     * actually change despite edits, or the event was dropped).
     */
    let pendingDocChangeResolve: (() => void) | null = null;
    const waitForDocumentChange = (timeoutMs = 200): Promise<void> => {
      return new Promise<void>((resolve) => {
        pendingDocChangeResolve = resolve;
        setTimeout(() => {
          // Safety: if the event hasn't fired by now, resolve anyway
          if (pendingDocChangeResolve === resolve) {
            pendingDocChangeResolve = null;
            resolve();
          }
        }, timeoutMs);
      });
    };

    // Listen for messages from the webview (diagram mutations)
    webviewPanel.webview.onDidReceiveMessage(
      async (message) => {
        try {
          let actions: ({ type: string } & Record<string, unknown>)[] | undefined;
          let triggerSimulateAfterEdit = false;

          switch (message.type) {
            case "move":
              actions = [{ type: "move", items: message.items }];
              break;
            case "resize":
              actions = [
                {
                  type: "resize",
                  item: {
                    name: message.name,
                    x: message.x,
                    y: message.y,
                    width: message.width,
                    height: message.height,
                    rotation: message.rotation,
                    ...(typeof message.flipX === "boolean" ? { flipX: message.flipX } : {}),
                    ...(typeof message.flipY === "boolean" ? { flipY: message.flipY } : {}),
                    edges: message.edges,
                  },
                },
              ];
              break;
            case "connect":
              actions = [{ type: "connect", source: message.source, target: message.target, points: message.points }];
              break;
            case "reconnect":
              actions = [
                {
                  type: "reconnect",
                  ...(message.edgeId ? { edgeId: message.edgeId } : {}),
                  oldSource: message.oldSource,
                  oldTarget: message.oldTarget,
                  newSource: message.newSource,
                  newTarget: message.newTarget,
                  points: message.points,
                },
              ];
              break;
            case "moveEdge":
            case "edgeMove":
              actions = [{ type: "moveEdge", edges: message.edges }];
              break;
            case "disconnect":
            case "deleteEdge":
              actions = [
                {
                  type: "disconnect",
                  ...(message.id ? { id: message.id } : {}),
                  source: message.source,
                  target: message.target,
                },
              ];
              break;
            case "deleteComponents":
              actions = [{ type: "deleteComponents", names: message.names }];
              break;
            case "drop":
            case "addComponent":
              actions = [{ type: "addComponent", className: message.className, x: message.x, y: message.y }];
              isAddComponentPending = true;
              break;
            case "pasteSubgraph":
              actions = [{ type: "pasteSubgraph", nodes: message.nodes, edges: message.edges }];
              break;
            case "updateName":
              actions = [{ type: "updateName", oldName: message.oldName, newName: message.newName }];
              break;
            case "updateDescription":
              actions = [{ type: "updateDescription", name: message.name, description: message.description }];
              break;
            case "updateParameter":
              actions = [
                { type: "updateParameter", name: message.name, parameter: message.parameter, value: message.value },
              ];
              break;
            case "updateProperty":
              actions = [
                {
                  type: "updateProperty",
                  name: message.name,
                  key: message.key,
                  value: message.value,
                  previousValue: message.previousValue,
                },
              ];
              break;
            case "rotate":
              actions = [{ type: "rotate", item: { name: message.name, rotation: message.rotation } }];
              break;
            case "flip":
              if (Array.isArray(message.items)) {
                actions = [{ type: "move", items: message.items }];
              } else if (message.item && typeof message.item === "object") {
                actions = [{ type: "move", items: [message.item] }];
              } else if (message.name) {
                actions = [
                  {
                    type: "move",
                    items: [
                      {
                        name: message.name,
                        ...(typeof message.x === "number" ? { x: message.x } : {}),
                        ...(typeof message.y === "number" ? { y: message.y } : {}),
                        ...(typeof message.width === "number" ? { width: message.width } : {}),
                        ...(typeof message.height === "number" ? { height: message.height } : {}),
                        ...(typeof message.rotation === "number" ? { rotation: message.rotation } : {}),
                        ...(typeof message.flipX === "boolean" ? { flipX: message.flipX } : {}),
                        ...(typeof message.flipY === "boolean" ? { flipY: message.flipY } : {}),
                      },
                    ],
                  },
                ];
              }
              break;
            case "toggleDisable":
              actions = [{ type: "toggleDisable", name: message.name, disabled: message.disabled }];
              break;
            case "toggleBreakerState":
              actions = [
                {
                  type: "updateParameter",
                  name: message.name,
                  parameter: "Status",
                  value: message.targetStatus,
                },
              ];
              triggerSimulateAfterEdit = true;
              break;
            case "interactiveWrite":
              actions = [
                {
                  type: "updateParameter",
                  name: String(message.nodeId ?? message.name ?? ""),
                  parameter: String(message.variableName ?? message.parameter ?? ""),
                  value: message.value,
                },
              ];
              break;
            case "openLineGeometryEditor":
              vscode.commands.executeCommand("modelscript.openLineGeometryEditor", {
                uri: document.uri.toString(),
                componentName: message.name,
                defn: message.defn,
                params: message.parameters,
              });
              break;
            case "applyLineParameters":
              if (message.params && message.componentName) {
                actions = [
                  {
                    type: "updateParameter",
                    name: message.componentName,
                    parameter: "R",
                    value: message.params.R.toFixed(5),
                  },
                  {
                    type: "updateParameter",
                    name: message.componentName,
                    parameter: "L",
                    value: message.params.L.toFixed(6),
                  },
                  {
                    type: "updateParameter",
                    name: message.componentName,
                    parameter: "C",
                    value: message.params.C.toExponential(4),
                  },
                  {
                    type: "updateParameter",
                    name: message.componentName,
                    parameter: "length",
                    value: message.params.length.toFixed(1),
                  },
                ];
              }
              break;
            case "runSimulation":
              vscode.commands.executeCommand("modelscript.diagram.simulate", document.uri);
              break;
            case "openSpatialDiagram3D":
              void vscode.commands.executeCommand("modelscript.openSpatialDiagram3D");
              break;
            case "diagramEdit": {
              // Direct batch from the webview (already in actions format)
              actions = message.actions;
              const isOptimistic = actions?.every(
                (a) =>
                  a.type === "move" ||
                  a.type === "resize" ||
                  a.type === "rotate" ||
                  a.type === "flip" ||
                  a.type === "toggleDisable" ||
                  a.type === "moveEdge" ||
                  a.type === "updateParameter" ||
                  a.type === "updateProperty",
              );
              if (!isOptimistic) {
                const hasLocalPlaceholder = actions?.some((a) => a.type === "addComponent");
                if (hasLocalPlaceholder) {
                  isAddComponentPending = true;
                } else {
                  webviewPanel.webview.postMessage({ type: "loading" }); // Show spinner only for semantic/structural edits
                }
              }
              break;
            }
            case "changeDiagramType": {
              currentDiagramType = message.diagramType;
              immediateUpdate(true);
              break;
            }
            case "collabMessage": {
              this.postToActiveWebviewsExcept(webviewPanel, {
                type: "collabMessage",
                data: message.data,
              });
              break;
            }
            case "undo": {
              vscode.commands.executeCommand("undo").then(() => immediateUpdate(false));
              break;
            }
            case "redo": {
              vscode.commands.executeCommand("redo").then(() => immediateUpdate(false));
              break;
            }
            case "getProperties": {
              // On-demand property loading: fetch expensive data (parameters, docs, icon)
              // only when the user clicks a component node
              this.client
                .sendRequest(DiagramMethods.getComponentProperties, {
                  uri: uriString,
                  componentName: message.componentName,
                  className: currentClassName,
                })
                .then((props) => {
                  webviewPanel.webview.postMessage({
                    type: "componentProperties",
                    componentName: message.componentName,
                    properties: props,
                  });
                })
                .catch((e) => {
                  console.error("[diagram] Error fetching component properties:", e);
                  webviewPanel.webview.postMessage({
                    type: "componentProperties",
                    componentName: message.componentName,
                    properties: null,
                  });
                });
              break;
            }
            case "error":
              vscode.window.showInformationMessage(message.message);
              break;
            case "revealSource": {
              // Reveal the source location of a diagram element in the text editor.
              // The message contains byte offsets — we convert to Position using the document.
              const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriString);
              if (doc && typeof message.startOffset === "number") {
                const startPos = doc.positionAt(message.startOffset);
                const endPos = doc.positionAt(message.endOffset ?? message.startOffset);
                const selection = new vscode.Range(startPos, endPos);
                const visibleEditor = vscode.window.visibleTextEditors.find(
                  (e) => e.document.uri.toString() === uriString,
                );
                // Only sync the selection when the source is already visible; a click on the
                // diagram must never open or split a new code editor.
                if (visibleEditor) {
                  visibleEditor.selection = new vscode.Selection(startPos, endPos);
                  visibleEditor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
                }
              }
              break;
            }
            case "getPalette": {
              this.client
                .sendRequest(DiagramMethods.getPalette, {
                  uri: uriString,
                })
                .then((palette) => {
                  webviewPanel.webview.postMessage({
                    type: "palette",
                    palette,
                  });
                })
                .catch((e) => {
                  console.error("[diagram] Error fetching palette:", e);
                  webviewPanel.webview.postMessage({
                    type: "palette",
                    palette: null,
                  });
                });
              break;
            }
            case "getPropertySchema": {
              this.client
                .sendRequest(DiagramMethods.getPropertySchema, {
                  uri: uriString,
                  componentName: message.componentName,
                  className: currentClassName,
                })
                .then((schema) => {
                  webviewPanel.webview.postMessage({
                    type: "propertySchema",
                    componentName: message.componentName,
                    schema,
                  });
                })
                .catch((e) => {
                  console.error("[diagram] Error fetching property schema:", e);
                  webviewPanel.webview.postMessage({
                    type: "propertySchema",
                    componentName: message.componentName,
                    schema: null,
                  });
                });
              break;
            }
            case "validateConnection": {
              this.client
                .sendRequest(DiagramMethods.validateConnection, {
                  uri: uriString,
                  className: currentClassName,
                  diagramType: currentDiagramType,
                  sourceNode: message.sourceNode,
                  sourcePort: message.sourcePort,
                  targetNode: message.targetNode,
                  targetPort: message.targetPort,
                })
                .then((result) => {
                  webviewPanel.webview.postMessage({
                    type: "validateConnectionResult",
                    requestId: message.requestId,
                    result,
                  });
                })
                .catch(() => {
                  webviewPanel.webview.postMessage({
                    type: "validateConnectionResult",
                    requestId: message.requestId,
                    result: { compatible: true },
                  });
                });
              break;
            }
            case "drillDown": {
              const requestedLabel = String(
                message.label || message.componentName || message.nodeId || message.className || "Subdiagram",
              );
              this.client
                .sendRequest<{
                  targetUri?: string;
                  className?: string;
                  diagramType?: string;
                  label?: string;
                } | null>(DiagramMethods.drillDown, {
                  uri: uriString,
                  componentId: message.componentId,
                  componentName: message.componentName,
                  className: message.className ?? currentClassName,
                  nodeId: message.nodeId,
                })
                .then((res) => {
                  const targetClass =
                    res?.className ??
                    (typeof message.fallbackClassName === "string" ? message.fallbackClassName : undefined);
                  if (targetClass !== undefined && targetClass !== currentClassName) {
                    currentClassName = targetClass;
                    const nextDiagramType = res?.diagramType ?? currentDiagramType;
                    const crumbLabel =
                      res?.label ||
                      (requestedLabel.includes(".")
                        ? requestedLabel.split(".").pop() || requestedLabel
                        : requestedLabel);
                    const existingIdx = breadcrumbStack.findIndex((b) => b.id === targetClass);
                    if (existingIdx >= 0) {
                      breadcrumbStack = breadcrumbStack.slice(0, existingIdx + 1);
                    } else {
                      breadcrumbStack = [
                        ...breadcrumbStack,
                        { id: targetClass, label: crumbLabel, diagramType: nextDiagramType },
                      ];
                    }
                  }
                  if (res?.diagramType) {
                    currentDiagramType = res.diagramType;
                    webviewPanel.webview.postMessage({
                      type: "setDiagramType",
                      diagramType: res.diagramType,
                    });
                  }
                  postBreadcrumbs();
                  immediateUpdate();
                })
                .catch((e) => {
                  console.error("[diagram] Error during drillDown:", e);
                });
              break;
            }
            case "drillUp": {
              const targetDepth =
                typeof message.depth === "number" && message.depth >= 0
                  ? Math.min(message.depth, breadcrumbStack.length - 1)
                  : Math.max(0, breadcrumbStack.length - 2);
              breadcrumbStack = breadcrumbStack.slice(0, targetDepth + 1);
              const targetCrumb = breadcrumbStack[breadcrumbStack.length - 1];
              currentClassName = targetCrumb?.id ? targetCrumb.id : undefined;
              if (targetCrumb?.diagramType) {
                currentDiagramType = targetCrumb.diagramType;
                webviewPanel.webview.postMessage({
                  type: "setDiagramType",
                  diagramType: targetCrumb.diagramType,
                });
              }
              postBreadcrumbs();
              immediateUpdate();
              break;
            }
            case "navigateTo": {
              // Cross-diagram navigation: switch diagram type and optionally focus a class / sub-module.
              // E.g., double-click a StateDefinition in BDD → open StateMachine diagram,
              // or click 'More on Passive Elements' in PSCAD library → drill down into Passive sub-module.
              if (message.className !== undefined) {
                const nextClass = String(message.className);
                currentClassName = nextClass || undefined;
                if (!nextClass) {
                  breadcrumbStack = breadcrumbStack.slice(0, 1);
                } else {
                  const existingIdx = breadcrumbStack.findIndex((b) => b.id === nextClass);
                  if (existingIdx >= 0) {
                    breadcrumbStack = breadcrumbStack.slice(0, existingIdx + 1);
                  } else {
                    const label =
                      typeof message.label === "string" && message.label
                        ? message.label
                        : nextClass.split(".").pop() || nextClass;
                    breadcrumbStack = [
                      ...breadcrumbStack,
                      {
                        id: nextClass,
                        label,
                        diagramType: message.diagramType ?? currentDiagramType,
                      },
                    ];
                  }
                }
              }
              if (message.diagramType) {
                currentDiagramType = message.diagramType;
                // Update the diagram type dropdown in the webview
                webviewPanel.webview.postMessage({
                  type: "setDiagramType",
                  diagramType: message.diagramType,
                });
              }
              postBreadcrumbs();
              immediateUpdate();
              break;
            }
          }

          if (actions) {
            console.log("[diagramEditorProvider] received actions from webview:", actions);

            // Determine if this is a purely spatial edit (move/resize/edgeMove)
            // or a parameter-only edit (updateParameter). These don't change the
            // model topology — only annotation coordinates or modification values
            // change. They can be applied optimistically without showing a spinner
            // or triggering a diagram re-render.
            const isOptimisticOnly = isOptimisticDiagramActionBatch(actions);

            interface ApplyEditsResponse {
              seq?: number;
              sidecarUri?: string | undefined;
              sidecarContent?: string | undefined;
              edits?: vscode.TextEdit[] | undefined;
              renderHint?: "none" | "immediate" | "debounced" | null | undefined;
            }

            if (isOptimisticOnly) {
              // ── Optimistic path: silent text update, no spinner, no re-render ──
              await diagramEditRunner.enqueue(
                async (reqSeq) => {
                  const response = await this.client.sendRequest<ApplyEditsResponse | null>(DiagramMethods.applyEdits, {
                    uri: uriString,
                    className: currentClassName,
                    diagramType: currentDiagramType,
                    seq: reqSeq,
                    actions,
                  });

                  const sidecar =
                    response?.sidecarUri && typeof response.sidecarContent === "string"
                      ? { uri: response.sidecarUri, content: response.sidecarContent }
                      : undefined;
                  const hasEdits = Boolean(response?.edits && response.edits.length > 0);
                  const hasSidecar = Boolean(sidecar);

                  if (hasEdits || hasSidecar) {
                    // Mark as optimistic so onDidChangeTextDocument skips re-render
                    pendingRenderHint = "none";
                    lastOptimisticEditTime = Date.now();
                    await applyCompoundEdits(uriString, response?.edits, sidecar);
                    if (hasEdits) {
                      // Wait for the document change event to fire and consume the hint
                      await waitForDocumentChange();
                    }
                    // Consume the hint if the change event didn't fire
                    if (pendingRenderHint !== null) {
                      pendingRenderHint = null;
                      isSpatialEditPending = true;
                      lastOptimisticEditTime = Date.now();
                    }
                  }
                },
                (e) => {
                  console.error("[diagram] Error applying optimistic edit:", e);
                  pendingRenderHint = null;
                },
              );
            } else {
              // ── Semantic path: full re-render cycle with spinner ──
              diagramRequestNonce++; // Cancel incoming stale diagramData
              if (actions.some((a) => a.type === "addComponent")) {
                isAddComponentPending = true;
              }
              await diagramEditRunner.enqueue(
                async (reqSeq) => {
                  const response = await this.client.sendRequest<ApplyEditsResponse | null>(DiagramMethods.applyEdits, {
                    uri: uriString,
                    className: currentClassName,
                    diagramType: currentDiagramType,
                    seq: reqSeq,
                    actions,
                  });

                  console.log("[diagramEditorProvider] applyEdits LSP response:", response);

                  const sidecar =
                    response?.sidecarUri && typeof response.sidecarContent === "string"
                      ? { uri: response.sidecarUri, content: response.sidecarContent }
                      : undefined;
                  const hasEdits = Boolean(response?.edits && response.edits.length > 0);
                  const hasSidecar = Boolean(sidecar);

                  if (hasEdits || hasSidecar) {
                    pendingRenderHint = response?.renderHint ?? null;
                    await applyCompoundEdits(uriString, response?.edits, sidecar);
                    if (hasEdits) {
                      // Wait for the document change event to fire and consume the render hint
                      await waitForDocumentChange();
                    }

                    // If the document change event didn't fire (e.g. text didn't change despite edits)
                    if (pendingRenderHint !== null) {
                      const hint = pendingRenderHint;
                      pendingRenderHint = null;
                      const showLoading = !isAddComponentPending;
                      isAddComponentPending = false;
                      if (hint === "immediate") immediateUpdate(showLoading);
                      else if (hint === "debounced") debouncedUpdate();
                      else webviewPanel.webview.postMessage({ type: "stopLoading" });
                    }
                  } else {
                    // No edits generated or response was null.
                    // We must trigger an update to clear the loading spinner which was shown when the request was canceled.
                    const showLoading = !isAddComponentPending;
                    isAddComponentPending = false;
                    if (response?.renderHint === "immediate") immediateUpdate(showLoading);
                    else if (response?.renderHint === "debounced") debouncedUpdate();
                    else webviewPanel.webview.postMessage({ type: "stopLoading" });
                  }
                },
                (e) => {
                  console.error("[diagram] Error applying diagram edit:", e);
                  pendingRenderHint = null;
                  webviewPanel.webview.postMessage({ type: "stopLoading" }); // Always recover
                },
              );
            }
            if (triggerSimulateAfterEdit) {
              vscode.commands.executeCommand("modelscript.diagram.simulate", document.uri);
            }
          }
        } catch (e) {
          console.error("[diagram] Message handler error:", e);
          pendingRenderHint = null;
        }
      },
      undefined,
      this.context.subscriptions,
    );

    // React to text document changes
    const changeDocumentSubscription = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() !== document.uri.toString()) return;

      const hint = isApplyingDiagramEdit ? pendingRenderHint : null;
      if (isApplyingDiagramEdit) {
        pendingRenderHint = null; // Consume the flag only for our own edit
      }

      // Signal the waitForDocumentChange() promise that the event has fired
      if (isApplyingDiagramEdit && pendingDocChangeResolve) {
        const resolve = pendingDocChangeResolve;
        pendingDocChangeResolve = null;
        resolve();
      }

      if (hint === "none") {
        // Spatial edit — no re-render needed natively.
        // We set this flag to skip the subsequent projectTreeChanged event
        // and hide the spinner once the semantic pipeline has completed validating the edit.
        isSpatialEditPending = true;
        lastOptimisticEditTime = Date.now();
        return;
      }

      isSpatialEditPending = false;

      if (hint === "immediate") {
        // Semantic edit — immediate refresh without full-page spinner if in-place bounce placeholder is active
        const hasPlaceholder = isAddComponentPending;
        isAddComponentPending = false;
        immediateUpdate(!hasPlaceholder);
        return;
      }
      if (hint === "debounced") {
        textChangeUpdatePending = true;
        debouncedUpdate();
        return;
      }
      // External change (user typing) — debounced refresh.
      // Mark that a text-change update is pending so projectTreeChanged
      // doesn't schedule a redundant second rebuild.
      lastOptimisticEditTime = 0;
      textChangeUpdatePending = true;
      debouncedUpdate();
    });

    // React to semantic pipeline completions from the language server
    const projectTreeListener = this.client.onNotification("modelscript/projectTreeChanged", () => {
      if (isSpatialEditPending || (lastOptimisticEditTime > 0 && Date.now() - lastOptimisticEditTime < 2000)) {
        isSpatialEditPending = false;
        webviewPanel.webview.postMessage({ type: "stopLoading" }); // Hide spinner when edit finishes
        return;
      }
      // Skip if a text-change-triggered update is already pending —
      // it will fire soon and produce the same result without double work.
      if (textChangeUpdatePending) return;
      debouncedUpdate(100, false);
    });

    // Sync dark/light theme changes live to the diagram webview
    const colorThemeSubscription = vscode.window.onDidChangeActiveColorTheme(() => {
      immediateUpdate(false);
    });

    // Make sure we get rid of the listeners when our editor is closed.
    webviewPanel.onDidDispose(() => {
      changeDocumentSubscription.dispose();
      projectTreeListener.dispose();
      colorThemeSubscription.dispose();
    });

    // Initial load
    // Tell the webview the document language (enables diagram features/palette)
    webviewPanel.webview.postMessage({ type: "setLanguage", language: languageId });
    debouncedUpdate(50, true);
  }

  /**
   * Requests diagram layout and schematic data from the language server (reading any `.layout` sidecar file)
   * and posts the resulting diagram payload to the webview.
   */
  private async requestDiagramData(
    webviewPanel: vscode.WebviewPanel,
    uri: string,
    diagramType: string,
    className?: string,
    cancelToken?: { isCanceled: () => boolean },
    onSuccess?: () => void,
  ) {
    try {
      let sidecarContent: string | undefined;
      const candidates = [`${uri}.layout`];
      const lastDot = uri.lastIndexOf(".");
      if (lastDot !== -1) {
        candidates.push(`${uri.substring(0, lastDot)}.layout`);
      }
      for (const candidate of candidates) {
        try {
          const sidecarUri = vscode.Uri.parse(candidate);
          const bytes = await vscode.workspace.fs.readFile(sidecarUri);
          sidecarContent = new TextDecoder().decode(bytes);
          if (sidecarContent) break;
        } catch {
          // ignore if file doesn't exist
        }
      }

      const data = await this.client.sendRequest<{ isLoading?: boolean | undefined } & Record<string, unknown>>(
        DiagramMethods.getData,
        {
          uri,
          diagramType,
          className,
          sidecarContent,
        },
      );
      if (cancelToken?.isCanceled()) return;
      if (data) {
        if (data.isLoading) {
          webviewPanel.webview.postMessage({ type: "loading" });
          setTimeout(() => {
            if (!cancelToken?.isCanceled()) {
              this.requestDiagramData(webviewPanel, uri, diagramType, className, cancelToken);
            }
          }, 1500);
          return;
        }
        const isDark =
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;
        webviewPanel.webview.postMessage({ type: "diagramData", data, isDark, className });
        onSuccess?.();
      } else {
        webviewPanel.webview.postMessage({ type: "empty" });
      }
    } catch (e) {
      if (cancelToken?.isCanceled()) return;
      console.error("[diagram] Failed to get diagram data:", e);
      webviewPanel.webview.postMessage({ type: "error", message: String(e) });
    }
  }

  /**
   * Generates the HTML document and CSP headers for the interactive diagram webview.
   */
  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview
      .asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "dist", "diagram.js"))
      .with({ query: `v=${Date.now()}` });
    const runtimeWasmUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "server", "dist", "modelscript-core.wasm"),
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}' 'wasm-unsafe-eval'; img-src data: ${webview.cspSource}; font-src ${webview.cspSource}; connect-src ${webview.cspSource};">
  <title>Modelica Diagram</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      overflow: hidden;
      width: 100vw;
      height: 100vh;
      background: var(--vscode-editor-background, #0d1117);
      color: var(--vscode-foreground, #e6edf3);
    }
    #container {
      width: 100%;
      height: 100%;
    }
    #placeholder {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      color: var(--vscode-foreground, #ccc);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 14px;
      opacity: 0.6;
    }
    #spinner {
      position: absolute;
      top: 50%;
      left: 50%;
      width: 36px;
      height: 36px;
      margin: -18px 0 0 -18px;
      border: 3px solid var(--vscode-editorGutter-background, rgba(128,128,128,0.2));
      border-top-color: var(--vscode-foreground, #ccc);
      border-radius: 50%;
      animation: diagram-spin 0.7s linear infinite;
      display: none;
      z-index: 1000;
    }
    /* Unified selection box & transform controls */
    .x6-widget-selection-box,
    .x6-widget-selection-inner {
      border: 1.5px solid var(--vscode-focusBorder, #0284c7) !important;
      box-shadow: none !important;
      border-radius: 4px;
      background-color: transparent !important;
    }
    .x6-widget-selection-box-node {
      margin: -5px 0 0 -5px !important;
      padding: 4px !important;
      box-sizing: content-box !important;
      transform-origin: center center !important;
    }
    .x6-widget-selection-box-edge {
      display: none !important;
    }
    .x6-widget-transform {
      border: none !important;
    }
    .x6-widget-transform > div:not(.x6-widget-transform-rotate) {
      width: 10px !important;
      height: 10px !important;
      margin: -5px 0 0 -5px !important;
      background-color: var(--vscode-editor-background, #ffffff) !important;
      border: 1.5px solid var(--vscode-focusBorder, #0284c7) !important;
      border-radius: 2px !important;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
      transition: transform 0.12s cubic-bezier(0.2, 0.8, 0.2, 1), background-color 0.12s ease;
      cursor: inherit;
    }
    .x6-widget-transform > div:not(.x6-widget-transform-rotate)::after {
      content: "";
      position: absolute;
      inset: -5px;
      cursor: inherit;
    }
    .x6-widget-transform > div:not(.x6-widget-transform-rotate):hover {
      background-color: var(--vscode-focusBorder, #0284c7) !important;
      transform: scale(1.2);
    }
    .x6-widget-transform-rotate {
      display: block !important;
      position: absolute !important;
      top: -26px !important;
      left: 50% !important;
      width: 12px !important;
      height: 12px !important;
      margin: -6px 0 0 -6px !important;
      background-color: var(--vscode-editor-background, #ffffff) !important;
      border: 1.5px solid var(--vscode-focusBorder, #0284c7) !important;
      border-radius: 50% !important;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28) !important;
      cursor: crosshair !important;
      z-index: 10 !important;
      pointer-events: auto !important;
      transition: transform 0.12s cubic-bezier(0.2, 0.8, 0.2, 1), background-color 0.12s ease !important;
    }
    .x6-widget-transform-rotate::before {
      content: "";
      position: absolute;
      top: 10px;
      left: 50%;
      width: 1px;
      height: 20px;
      background-color: var(--vscode-focusBorder, #0284c7);
      transform: translateX(-50%);
      pointer-events: none;
    }
    .x6-widget-transform-rotate:hover {
      background-color: var(--vscode-focusBorder, #0284c7) !important;
      transform: scale(1.25);
    }
    /* Edge Selection and Vertex/Segment Handle Controls */
    @keyframes x6-edge-flow {
      to {
        stroke-dashoffset: -20;
      }
    }

    /* Universal base for all styles: crisp non-scaling stroke (prevents zoom blowout) */
    .x6-edge.x6-edge-selected path.connection {
      stroke: var(--vscode-focusBorder, #0284c7) !important;
      vector-effect: non-scaling-stroke !important;
    }

    .x6-edge-tool-vertex circle,
    circle.x6-edge-tool-vertex {
      cursor: grab !important;
      transition: fill 0.15s ease, r 0.15s ease;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.25));
    }

    .x6-edge-tool-vertex circle:hover,
    circle.x6-edge-tool-vertex:hover {
      fill: var(--vscode-focusBorder, #0284c7) !important;
      cursor: grab !important;
    }

    .x6-edge-tool-segment rect,
    rect.x6-edge-tool-segment {
      cursor: move !important;
      transition: opacity 0.15s ease, fill 0.15s ease;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.25));
    }

    .x6-edge-tool-segment rect:hover,
    rect.x6-edge-tool-segment:hover {
      fill: var(--vscode-focusBorder, #0284c7) !important;
      cursor: move !important;
    }

    /* ⚡ Minimalist CAD (Modelica, SPICE, PSCAD): Strict 1.5px non-scaling stroke, zero raster blur */
    [data-edge-selection="minimalist"] .x6-edge.x6-edge-selected path.connection {
      stroke-width: 1.5px !important;
      filter: none !important;
    }
    [data-edge-selection="minimalist"] .x6-edge-tool-vertex circle,
    [data-edge-selection="minimalist"] circle.x6-edge-tool-vertex {
      r: 3px !important;
      stroke-width: 1.5px !important;
    }
    [data-edge-selection="minimalist"] .x6-edge-tool-segment,
    [data-edge-selection="minimalist"] rect.x6-edge-tool-segment {
      display: none !important;
    }

    /* 📐 Interactive HUD (SysML v2, Simulink): Sleek 1.8px line, hover-only segment handles */
    [data-edge-selection="hud"] .x6-edge.x6-edge-selected path.connection {
      stroke-width: 1.8px !important;
      filter: drop-shadow(0 0 1.5px rgba(2, 132, 199, 0.35)) !important;
    }
    [data-edge-selection="hud"] .x6-edge-tool-segment rect,
    [data-edge-selection="hud"] rect.x6-edge-tool-segment {
      opacity: 0.15;
    }
    [data-edge-selection="hud"] .x6-edge:hover .x6-edge-tool-segment rect,
    [data-edge-selection="hud"] .x6-edge:hover rect.x6-edge-tool-segment {
      opacity: 1;
    }

    /* 🌊 Flow Trace (Olga, Fluids, SWMM): Animated marching dash to preserve physical conduit diameters */
    [data-edge-selection="trace"] .x6-edge.x6-edge-selected path.connection {
      stroke-width: 1.8px !important;
      stroke-dasharray: 6, 4 !important;
      animation: x6-edge-flow 1.2s linear infinite !important;
      filter: drop-shadow(0 0 2px rgba(2, 132, 199, 0.45)) !important;
    }

    /* 🌐 Precision Halo (Default / Ontologies): Crisp 1.5px core with soft translucent casing */
    [data-edge-selection="halo"] .x6-edge.x6-edge-selected path.connection,
    :not([data-edge-selection]) .x6-edge.x6-edge-selected path.connection {
      stroke-width: 1.5px !important;
      filter: drop-shadow(0 0 2px rgba(2, 132, 199, 0.5)) !important;
    }
    [data-edge-selection="halo"] .x6-edge-tool-segment rect,
    :not([data-edge-selection]) .x6-edge-tool-segment rect {
      opacity: 0.35;
    }
    [data-edge-selection="halo"] .x6-edge:hover .x6-edge-tool-segment rect,
    :not([data-edge-selection]) .x6-edge:hover rect.x6-edge-tool-segment {
      opacity: 1;
    }

    /* Highlight connected ports when an edge is selected */
    .x6-port.x6-port-edge-selected circle,
    .x6-port.x6-port-edge-selected rect {
      stroke: var(--vscode-focusBorder, #0284c7) !important;
      stroke-width: 2px !important;
      filter: drop-shadow(0 0 3px rgba(2, 132, 199, 0.6)) !important;
    }
    #toolbar {
      position: absolute;
      bottom: 14px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 100;
      display: flex;
      gap: 8px;
      background: var(--vscode-editorWidget-background, #1e1e22);
      border: 1px solid var(--vscode-widget-border, rgba(255, 255, 255, 0.12));
      border-radius: 10px;
      padding: 5px 10px;
      backdrop-filter: blur(12px);
      box-shadow: 0 8px 24px -4px rgba(0, 0, 0, 0.3);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 12px;
      align-items: center;
    }
    #toolbar select {
      background: var(--vscode-dropdown-background, #242429);
      color: var(--vscode-dropdown-foreground, #f4f4f5);
      border: 1px solid var(--vscode-dropdown-border, rgba(255, 255, 255, 0.12));
      border-radius: 6px;
      padding: 3px 6px;
      font-size: 12px;
      outline: none;
    }
    #breadcrumb-bar {
      position: absolute;
      top: 12px;
      left: 12px;
      z-index: 100;
      display: none;
      align-items: center;
      gap: 6px;
      background: var(--vscode-editorWidget-background, #1e1e22);
      border: 1px solid var(--vscode-widget-border, rgba(255, 255, 255, 0.12));
      border-radius: 10px;
      padding: 5px 12px;
      backdrop-filter: blur(12px);
      box-shadow: 0 8px 24px -4px rgba(0, 0, 0, 0.3);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 12px;
      color: var(--vscode-foreground, #f4f4f5);
    }
    .breadcrumb-item {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
      color: var(--vscode-textLink-foreground, #38bdf8);
      font-weight: 500;
      user-select: none;
    }
    .breadcrumb-item:hover {
      text-decoration: underline;
    }
    .breadcrumb-item.active {
      color: var(--vscode-foreground, #ccc);
      font-weight: 600;
      cursor: default;
      text-decoration: none;
    }
    .breadcrumb-separator {
      opacity: 0.5;
      font-size: 10px;
    }
    .breadcrumb-back-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ffffff);
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 3px;
      padding: 2px 8px;
      margin-left: 8px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s;
    }
    .breadcrumb-back-btn:hover {
      background: var(--vscode-button-secondaryHoverBackground, #45494e);
    }
    @keyframes diagram-spin { to { transform: rotate(360deg); } }

    @keyframes drop-placeholder-pulse {
      0%, 100% { opacity: 0.6; transform: scale(1); }
      50% { opacity: 0.9; transform: scale(1.04); }
    }
    @keyframes drop-placeholder-bounce {
      0% { opacity: 0; transform: scale(0.2); }
      40% { opacity: 1; transform: scale(1.18); }
      65% { transform: scale(0.92); }
      85% { transform: scale(1.04); }
      100% { opacity: 1; transform: scale(1); }
    }
    @keyframes drop-placeholder-appear {
      0% { opacity: 0; transform: scale(0.2); }
      40% { opacity: 1; transform: scale(1.18); }
      65% { transform: scale(0.92); }
      85% { transform: scale(1.04); }
      100% { opacity: 1; transform: scale(1); }
    }

    :root {
      --ms-prop-bg: var(--vscode-sideBar-background, #252526);
      --ms-prop-fg: var(--vscode-foreground, #ccc);
      --ms-prop-fg-muted: var(--vscode-descriptionForeground, #888);
      --ms-prop-border: var(--vscode-sideBarSectionHeader-border, #454545);
      --ms-prop-accent: var(--vscode-panelTitle-activeBorder, #007acc);
      --ms-prop-input-bg: var(--vscode-input-background, #3c3c3c);
      --ms-prop-input-fg: var(--vscode-input-foreground, #ccc);
      --ms-prop-input-border: var(--vscode-input-border, transparent);
      --ms-prop-dropdown-bg: var(--vscode-dropdown-background, #3c3c3c);
      --ms-prop-dropdown-fg: var(--vscode-dropdown-foreground, #ccc);
      --ms-prop-dropdown-border: var(--vscode-dropdown-border, #454545);
      --ms-prop-error: var(--vscode-errorForeground, #f85149);
      --ms-prop-conflict-bg: rgba(248, 81, 73, 0.12);
      --ms-prop-conflict-border: #f85149;
      --ms-prop-font-mono: var(--vscode-editor-font-family, monospace);
    }

    #properties-panel {
      position: absolute;
      top: 0;
      right: -340px;
      width: 340px;
      height: 100vh;
      background: var(--ms-prop-bg);
      border-left: 1px solid var(--ms-prop-border);
      color: var(--ms-prop-fg);
      transition: right 0.2s ease-in-out;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      z-index: 1100;
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 13px;
    }
    #properties-panel.open {
      right: 0;
    }
    .prop-icon-wrapper svg, .prop-icon-wrapper img, .prop-icon-wrapper image,
    .ms-prop-icon-wrapper svg, .ms-prop-icon-wrapper img, .ms-prop-icon-wrapper image {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
    }
    /* Modern VS Code UI scrolling */
    #properties-panel > .panel-body {
      flex: 1;
      overflow-y: auto;
      padding: 0;
    }
    .ms-prop-label {
      font-size: 11px;
      color: var(--ms-prop-fg-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ms-prop-label.is-modified {
      color: var(--ms-prop-fg);
      font-weight: 600;
    }
    .ms-prop-dot-modified {
      display: inline-block;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background-color: var(--ms-prop-accent);
      margin-right: 6px;
      flex-shrink: 0;
    }
    .ms-prop-btn-revert {
      background: transparent;
      border: none;
      cursor: pointer;
      padding: 0 4px;
      font-size: 12px;
      color: var(--ms-prop-fg-muted);
      line-height: 1;
      border-radius: 3px;
      transition: color 0.15s ease;
    }
    .ms-prop-btn-revert:hover {
      color: var(--ms-prop-accent);
    }
    .ms-prop-tabs-bar {
      display: flex;
      gap: 4px;
      border-bottom: 1px solid var(--ms-prop-border);
      padding: 0 12px;
      overflow-x: auto;
    }
    .ms-prop-tab-btn {
      padding: 6px 10px;
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: var(--ms-prop-fg-muted);
      cursor: pointer;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
      text-transform: uppercase;
      transition: all 0.15s ease;
    }
    .ms-prop-tab-btn.active {
      border-bottom-color: var(--ms-prop-accent);
      color: var(--ms-prop-fg);
    }
    .ms-prop-group {
      margin-bottom: 1px;
      border-bottom: 1px solid var(--ms-prop-border);
    }
    .ms-prop-group-summary {
      cursor: pointer;
      font-weight: 600;
      text-transform: uppercase;
      font-size: 11px;
      color: var(--ms-prop-fg-muted);
      padding: 8px 16px;
      list-style: none;
    }
    .ms-prop-row {
      display: flex;
      flex-direction: column;
      padding: 6px 16px;
      transition: opacity 0.15s ease;
    }
    .ms-prop-row.disabled {
      opacity: 0.45;
      pointer-events: none;
    }
    .ms-prop-conflict-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      background: var(--ms-prop-conflict-bg);
      border: 1px solid var(--ms-prop-conflict-border);
      border-radius: 4px;
      padding: 4px 8px;
      margin-top: 4px;
      font-size: 11px;
    }
    .ms-prop-btn-conflict {
      background: transparent;
      border: 1px solid var(--ms-prop-conflict-border);
      border-radius: 3px;
      color: var(--ms-prop-fg);
      font-size: 10px;
      padding: 2px 6px;
      cursor: pointer;
    }
    .ms-prop-btn-conflict:hover {
      background: rgba(248, 81, 73, 0.2);
    }
    /* Simple form UI legacy */
    .prop-group {
      margin-bottom: 12px;
    }
    .prop-label {
      display: block;
      margin-bottom: 4px;
      font-weight: 600;
      opacity: 0.8;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .prop-input {
      width: 100%;
      box-sizing: border-box;
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #ccc);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 4px 6px;
      font-family: inherit;
      font-size: 13px;
    }
    .prop-input:focus {
      outline: 1px solid var(--vscode-focusBorder, #007fd4);
      outline-offset: -1px;
    }
    select.prop-input {
      appearance: none;
    }

    /* Floating Canvas HUD */
    #canvas-hud {
      position: absolute;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 150;
      display: none;
      align-items: center;
      gap: 3px;
      background: var(--vscode-editorWidget-background, rgba(30, 41, 59, 0.9));
      border: 1px solid var(--vscode-widget-border, #334155);
      border-radius: 6px;
      padding: 3px 6px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 11px;
      backdrop-filter: blur(8px);
      user-select: none;
    }
    .hud-btn {
      background: transparent;
      color: var(--vscode-foreground, #cbd5e1);
      border: 1px solid transparent;
      border-radius: 4px;
      padding: 3px 7px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      transition: all 0.15s ease;
    }
    .hud-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(255, 255, 255, 0.1));
      color: #fff;
    }
    .hud-btn.active {
      background: var(--vscode-button-background, #0284c7);
      color: var(--vscode-button-foreground, #fff);
    }
    .hud-btn-accent {
      background: rgba(16, 185, 129, 0.2);
      border-color: rgba(16, 185, 129, 0.4);
      color: #34d399;
    }
    .hud-btn-accent:hover {
      background: rgba(16, 185, 129, 0.4);
      color: #6ee7b7;
    }
    .hud-divider {
      width: 1px;
      height: 16px;
      background: var(--vscode-widget-border, #475569);
      margin: 0 3px;
    }

    /* Diagram Context Menu */
    #diagram-context-menu {
      position: absolute;
      z-index: 1000;
      display: none;
      min-width: 190px;
      background: var(--vscode-menu-background, #1e293b);
      color: var(--vscode-menu-foreground, #e2e8f0);
      border: 1px solid var(--vscode-menu-border, #334155);
      border-radius: 6px;
      padding: 4px 0;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 12px;
      user-select: none;
    }
    .context-menu-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 12px;
      cursor: pointer;
      gap: 12px;
    }
    .context-menu-item:hover {
      background: var(--vscode-menu-selectionBackground, #0284c7);
      color: var(--vscode-menu-selectionForeground, #fff);
    }
    .context-menu-item .shortcut {
      opacity: 0.6;
      font-size: 10px;
      font-family: monospace;
    }
    .context-menu-divider {
      height: 1px;
      background: var(--vscode-menu-separatorBackground, #334155);
      margin: 4px 0;
    }

    /* Spotlight Omni-Insert Popover */
    #spotlight-omni-insert {
      position: absolute;
      z-index: 950;
      display: none;
      width: 300px;
      background: var(--vscode-editorWidget-background, #1e293b);
      border: 1px solid var(--vscode-focusBorder, #0284c7);
      border-radius: 8px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
      overflow: hidden;
      font-family: var(--vscode-font-family, sans-serif);
    }
    #spotlight-input {
      width: 100%;
      box-sizing: border-box;
      background: transparent;
      border: none;
      border-bottom: 1px solid var(--vscode-widget-border, #334155);
      padding: 8px 12px;
      font-size: 13px;
      color: var(--vscode-input-foreground, #fff);
      outline: none;
    }
    #spotlight-results {
      max-height: 220px;
      overflow-y: auto;
      padding: 4px 0;
    }
    .spotlight-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 12px;
      cursor: pointer;
      font-size: 12px;
      color: var(--vscode-foreground, #cbd5e1);
    }
    .spotlight-item:hover, .spotlight-item.selected {
      background: var(--vscode-list-activeSelectionBackground, #0284c7);
      color: #fff;
    }
    .spotlight-badge {
      font-size: 10px;
      opacity: 0.7;
      padding: 1px 4px;
      border-radius: 3px;
      background: rgba(255,255,255,0.1);
    }

    /* Wire Probe Tooltip */
    #wire-probe-tooltip {
      position: absolute;
      z-index: 800;
      display: none;
      pointer-events: none;
      background: rgba(15, 23, 42, 0.92);
      color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.4);
      border-radius: 4px;
      padding: 6px 10px;
      font-size: 11px;
      font-family: monospace;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(6px);
      max-width: 240px;
    }

    /* Pinned Sparkline Scope Cards */
    #pinned-scopes-container {
      position: absolute;
      top: 60px;
      right: 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      z-index: 700;
      pointer-events: none;
      max-height: calc(100vh - 80px);
      overflow-y: auto;
    }
    .pinned-scope-card {
      pointer-events: auto;
      width: 280px;
      background: rgba(15, 23, 42, 0.94);
      border: 1px solid rgba(56, 189, 248, 0.4);
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(6px);
      overflow: hidden;
      font-family: var(--vscode-font-family, sans-serif);
    }
    .scope-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 10px;
      background: rgba(30, 41, 59, 0.85);
      border-bottom: 1px solid rgba(51, 65, 85, 0.8);
      font-size: 11px;
      font-weight: 600;
      color: #f8fafc;
    }
    .scope-close-btn {
      background: transparent;
      border: none;
      color: #94a3b8;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
    }
    .scope-close-btn:hover {
      color: #f87171;
    }
    .scope-body {
      padding: 8px 10px;
    }
    .scope-metrics {
      display: flex;
      gap: 8px;
      font-family: monospace;
      font-size: 10px;
      color: #94a3b8;
      margin-bottom: 6px;
    }
    .scope-header-controls {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .scope-mode-select {
      background: rgba(15, 23, 42, 0.9);
      color: #e2e8f0;
      border: 1px solid rgba(100, 116, 139, 0.5);
      border-radius: 4px;
      padding: 1px 4px;
      font-size: 10px;
      font-family: var(--vscode-font-family, sans-serif);
      cursor: pointer;
      outline: none;
    }
    .scope-mode-select:hover,
    .scope-mode-select:focus {
      border-color: #38bdf8;
    }
    .pinned-sticky-card {
      pointer-events: auto;
      width: 220px;
      background: rgba(15, 23, 42, 0.94);
      border: 1px solid rgba(56, 189, 248, 0.35);
      border-radius: 6px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
      backdrop-filter: blur(6px);
      padding: 7px 10px;
      font-family: var(--vscode-font-family, sans-serif);
      color: #f8fafc;
    }
    .sticky-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 4px;
    }
    .sticky-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 600;
      color: #cbd5e1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sticky-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #10b981;
    }
    .sticky-dot.status-warning { background: #f59e0b; }
    .sticky-dot.status-error { background: #ef4444; }
    .sticky-dot.status-stale { background: #64748b; }
    .sticky-value-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
    }
    .sticky-value {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 15px;
      font-weight: 700;
      color: #38bdf8;
      letter-spacing: -0.01em;
    }
    .sticky-unit {
      font-size: 11px;
      color: #94a3b8;
      font-weight: 500;
    }
    .sticky-action-btn {
      background: transparent;
      border: none;
      color: #94a3b8;
      cursor: pointer;
      font-size: 12px;
      line-height: 1;
      padding: 0 3px;
    }
    .sticky-action-btn:hover {
      color: #38bdf8;
    }

    /* Landing-Page Parity: Viewport HUD (Bottom-Right) */
    .diagram-glass-pill {
      position: absolute;
      z-index: 200;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      height: 36px;
      padding: 0 6px;
      border-radius: 12px;
      background: var(--vscode-editorWidget-background, rgba(22, 27, 34, 0.88));
      border: 1px solid var(--vscode-widget-border, rgba(255, 255, 255, 0.14));
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      box-shadow: 0 8px 24px -4px rgba(0, 0, 0, 0.28);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 11px;
      user-select: none;
    }
    #diagram-viewport-hud {
      bottom: 16px;
      right: 16px;
      transition: right 0.2s ease-in-out;
    }
    #diagram-viewport-hud.panel-open {
      right: 356px;
    }
    .vhud-btn {
      background: transparent;
      color: var(--vscode-descriptionForeground, #94a3b8);
      border: none;
      border-radius: 7px;
      height: 26px;
      padding: 0 6px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      white-space: nowrap;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .vhud-icon-btn {
      width: 26px;
      padding: 0;
    }
    .vhud-pct-btn {
      min-width: 48px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--vscode-foreground, #e2e8f0);
    }
    .vhud-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(255, 255, 255, 0.08));
      color: var(--vscode-foreground, #ffffff);
    }
    .vhud-btn.active {
      background: rgba(8, 145, 178, 0.2);
      color: #22d3ee;
    }
    .hud-pill-divider {
      width: 1px;
      height: 14px;
      background: var(--vscode-widget-border, rgba(148, 163, 184, 0.28));
      margin: 0 3px;
      flex-shrink: 0;
    }
    .vhud-menu-anchor {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .vhud-dropdown {
      position: absolute;
      bottom: calc(100% + 8px);
      right: 0;
      min-width: 170px;
      background: var(--vscode-menu-background, #1e293b);
      color: var(--vscode-menu-foreground, #e2e8f0);
      border: 1px solid var(--vscode-menu-border, rgba(255, 255, 255, 0.14));
      border-radius: 8px;
      padding: 4px;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.42);
      display: none;
      flex-direction: column;
      gap: 1px;
      z-index: 300;
    }
    .vhud-dropdown.open {
      display: flex;
    }
    .vhud-dropdown-heading {
      padding: 4px 8px;
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--vscode-descriptionForeground, #94a3b8);
    }
    .vhud-dropdown-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      width: 100%;
      text-align: left;
      background: transparent;
      border: none;
      border-radius: 5px;
      padding: 5px 8px;
      font-size: 11.5px;
      color: var(--vscode-menu-foreground, #e2e8f0);
      cursor: pointer;
    }
    .vhud-dropdown-item:hover {
      background: var(--vscode-menu-selectionBackground, #0284c7);
      color: var(--vscode-menu-selectionForeground, #ffffff);
    }
    .vhud-dropdown-item.selected::before {
      content: "✓";
      margin-right: 4px;
      font-size: 10px;
    }
    .vhud-dropdown-trailing {
      font-size: 10px;
      opacity: 0.65;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .vhud-dropdown-divider {
      height: 1px;
      background: var(--vscode-menu-separatorBackground, rgba(148, 163, 184, 0.22));
      margin: 3px 0;
    }
  </style>
</head>
<body>
  <div id="canvas-hud" class="canvas-hud" style="display: none;">
    <button id="hud-select" class="hud-btn active" title="Select Tool (V)">↖</button>
    <div class="hud-divider"></div>
    <button id="hud-wire" class="hud-btn" title="Orthogonal Wire Tool (W)">⚡ Wire</button>
    <button id="hud-gnd" class="hud-btn" title="Insert Ground (G)">⏚ Gnd</button>
    <button id="hud-bus" class="hud-btn" title="Insert Busbar (B)">━ Bus</button>
    <button id="hud-breaker" class="hud-btn" title="Insert Breaker (K)">⎎ Brk</button>
    <button id="hud-resistor" class="hud-btn" title="Insert Resistor (R)">〰 R</button>
    <div class="hud-divider"></div>
    <button id="hud-omni" class="hud-btn" title="Search Component (Shift+A / Tab)">🔍 Search</button>
    <button id="hud-run" class="hud-btn hud-btn-accent" title="Run EMT Simulation (F5)">▶ Run</button>
  </div>
  <div id="diagram-context-menu"></div>
  <div id="spotlight-omni-insert">
    <input id="spotlight-input" type="text" placeholder="Search PSCAD components... (↵ to drop)" autocomplete="off" />
    <div id="spotlight-results"></div>
  </div>
  <div id="wire-probe-tooltip"></div>
  <div id="pinned-scopes-container"></div>
  <div id="diagram-viewport-hud" class="diagram-glass-pill" role="toolbar" aria-label="Viewport controls">
    <button id="vhud-zoom-out" class="vhud-btn vhud-icon-btn" type="button" aria-label="Zoom Out" title="Zoom Out (Ctrl+-)">−</button>
    <div class="vhud-menu-anchor">
      <button id="vhud-zoom-pct" class="vhud-btn vhud-pct-btn" type="button" aria-label="Zoom level" title="Zoom presets / Reset to 100% (Ctrl+0)">100%</button>
      <div id="vhud-zoom-menu" class="vhud-dropdown" role="menu">
        <button class="vhud-dropdown-item" type="button" data-zoom="0.5">50%</button>
        <button class="vhud-dropdown-item" type="button" data-zoom="0.75">75%</button>
        <button class="vhud-dropdown-item" type="button" data-zoom="1">100% <span class="vhud-dropdown-trailing">Ctrl+0</span></button>
        <button class="vhud-dropdown-item" type="button" data-zoom="1.5">150%</button>
        <button class="vhud-dropdown-item" type="button" data-zoom="2">200%</button>
        <div class="vhud-dropdown-divider"></div>
        <button class="vhud-dropdown-item" type="button" data-zoom="fit">Zoom to Fit <span class="vhud-dropdown-trailing">Shift+1</span></button>
      </div>
    </div>
    <button id="vhud-zoom-in" class="vhud-btn vhud-icon-btn" type="button" aria-label="Zoom In" title="Zoom In (Ctrl+=)">+</button>
    <button id="vhud-zoom-fit" class="vhud-btn vhud-icon-btn" type="button" aria-label="Zoom to Fit" title="Zoom to Fit (Shift+1)">⛶</button>
    <div class="hud-pill-divider"></div>
    <div class="vhud-menu-anchor">
      <button id="vhud-grid-btn" class="vhud-btn vhud-icon-btn" type="button" aria-label="Grid & Snapping Options" title="Grid & Snapping Options">⊞</button>
      <div id="vhud-grid-menu" class="vhud-dropdown" role="menu">
        <div class="vhud-dropdown-heading">Canvas Grid Style</div>
        <button class="vhud-dropdown-item selected" type="button" data-grid-mode="doubleMesh">Double Mesh (CAD)</button>
        <button class="vhud-dropdown-item" type="button" data-grid-mode="dot">Dot Matrix</button>
        <button class="vhud-dropdown-item" type="button" data-grid-mode="mesh">Fine Mesh</button>
        <button class="vhud-dropdown-item" type="button" data-grid-mode="none">Blank (No Grid)</button>
        <div class="vhud-dropdown-divider"></div>
        <button id="vhud-snap-toggle" class="vhud-dropdown-item selected" type="button">Snap to Grid <span class="vhud-dropdown-trailing" id="vhud-snap-state">ON</span></button>
      </div>
    </div>
    <button id="vhud-minimap-btn" class="vhud-btn vhud-icon-btn" type="button" aria-label="Toggle Minimap" aria-pressed="false" title="Toggle Minimap (M)">🗺</button>
  </div>
  <div id="toolbar" style="display: none;">
    <span>Diagram View:</span>
    <select id="diagramTypeSelect">
      <option value="All">All (Flat Canvas)</option>
      <option value="BDD">BDD (Block Definition)</option>
      <option value="IBD">IBD (Internal Block)</option>
      <option value="StateMachine">State Machine</option>
      <option value="Activity">Activity</option>
      <option value="UseCase">Use Case</option>
      <option value="Requirement">Requirement</option>
      <option value="Parametric">Parametric</option>
      <option value="Sequence">Sequence</option>
      <option value="Package">Package</option>
    </select>
  </div>
  <div id="breadcrumb-bar" style="display: none;"></div>
  <div id="container" data-wasm-url="${runtimeWasmUri}"></div>
  <div id="placeholder">Loading diagram...</div>
  <div id="spinner"></div>

  <div id="properties-panel">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, #454545); display: flex; align-items: center; justify-content: space-between;">
      <span id="properties-title" style="font-weight: 600; font-size: 11px; text-transform: uppercase; color: var(--vscode-sideBarTitle-foreground);">Properties</span>
    </div>
    <div class="panel-body" id="properties-content">
      <!-- injected dynamically -->
    </div>
  </div>

  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
