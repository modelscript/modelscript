// SPDX-License-Identifier: AGPL-3.0-or-later

import { ClaimDiagnosticsProvider } from "@modelscript/lsp/providers/claimDiagnosticsProvider";
import * as vscode from "vscode";
import { getNonce } from "./utils/nonce.js";

export interface IdeClaimRecord {
  id: string;
  source: {
    uri: string;
    sha256: string;
    mimeType: string;
  };
  anchor: {
    page?: number;
    bbox?: [number, number, number, number];
    lineRange?: [number, number];
    quote: string;
  };
  claim: {
    kind: string;
    statement: string;
    subjectHint: string;
    operator?: string;
    value?: number | string;
    valueMax?: number;
    unit?: string;
    confidence: number;
  };
  target?: {
    symbolUri: string;
    symbolName: string;
    domain: string;
    targetUnit?: string;
  };
  verification: {
    status: "pass" | "conflict" | "stale" | "ungrounded" | "waived";
    conflictSummary?: string;
    waiverReason?: string;
  };
  humanOverride?: {
    target?: { symbolUri: string; symbolName: string; domain: string };
    waived?: boolean;
    waiverReason?: string;
    updatedAt: string;
  };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Webview panel displaying an unstructured engineering document (Markdown, email,
 * text, or PDF) alongside an interactive overlay of extracted BFO/IOF claim triples.
 */
export class ClaimOverlayPanel {
  public static currentPanel: ClaimOverlayPanel | undefined;
  public static readonly viewType = "modelscript.claimOverlay";

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private _sourceUri: string | undefined;

  public static createOrShow(extensionUri: vscode.Uri, sourceUri?: string): void {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (ClaimOverlayPanel.currentPanel) {
      ClaimOverlayPanel.currentPanel._sourceUri = sourceUri ?? ClaimOverlayPanel.currentPanel._sourceUri;
      ClaimOverlayPanel.currentPanel._panel.reveal(column);
      void ClaimOverlayPanel.currentPanel.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(ClaimOverlayPanel.viewType, "Document Claim Overlay", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
    });

    ClaimOverlayPanel.currentPanel = new ClaimOverlayPanel(panel, sourceUri);
  }

  /**
   * Zero-CLI in-browser/IDE ingestion: extracts claims from the active Markdown/text/email
   * editor, matches against workspace `.mo` symbols, writes `.modelscript/claims.jsonld`,
   * and opens the overlay panel.
   */
  public static async ingestActiveDocument(extensionUri: vscode.Uri): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!editor || !folder) {
      void vscode.window.showWarningMessage("Open a Markdown, text, or email spec file inside a workspace first.");
      return;
    }

    const doc = editor.document;
    const relSrc = vscode.workspace.asRelativePath(doc.uri, false);
    const isPdf = /\.pdf$/i.test(relSrc);
    let content = doc.getText();
    if (isPdf) {
      try {
        const rawBytes = await vscode.workspace.fs.readFile(doc.uri);
        const pako = await import("pako");
        const latin1 = new TextDecoder("latin1").decode(rawBytes);
        const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
        const extractedLines: string[] = [];
        let sm: RegExpExecArray | null;
        while ((sm = streamRegex.exec(latin1)) !== null) {
          const rawStream = sm[1];
          if (!rawStream) continue;
          let decoded = rawStream;
          try {
            const bytes = Uint8Array.from(rawStream, (ch) => ch.charCodeAt(0) & 0xff);
            decoded = new TextDecoder("latin1").decode(pako.inflate(bytes));
          } catch {
            // Uncompressed stream
          }
          const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([^\]]+)\]\s*TJ/g;
          let tm: RegExpExecArray | null;
          while ((tm = tjRegex.exec(decoded)) !== null) {
            if (tm[1]) extractedLines.push(tm[1].replace(/\\([()\\])/g, "$1"));
            else if (tm[2]) {
              const parts = tm[2].match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g) ?? [];
              const joined = parts.map((p) => p.slice(1, -1).replace(/\\([()\\])/g, "$1")).join("");
              if (joined.trim()) extractedLines.push(joined);
            }
          }
        }
        if (extractedLines.length > 0) content = extractedLines.join("\n");
      } catch {
        // Fall back to text content
      }
    }
    const lines = content.split(/\r?\n/);

    // Simple FNV-1a hex fingerprint (browser-safe, zero Node crypto dependency)
    let hash = 0x811c9dc5;
    for (let i = 0; i < content.length; i++) {
      hash = Math.imul(hash ^ content.charCodeAt(i), 0x01000193);
    }
    const pseudoSha = (hash >>> 0).toString(16).padStart(8, "0");

    // Gather Modelica parameters from workspace
    const moFiles = await vscode.workspace.findFiles("**/*.mo", "**/node_modules/**", 20);
    const moSymbols: Array<{ name: string; uri: string; val?: number }> = [];
    for (const mf of moFiles) {
      try {
        const txt = new TextDecoder().decode(await vscode.workspace.fs.readFile(mf));
        const relMo = vscode.workspace.asRelativePath(mf, false);
        const modelName = txt.match(/model\s+([a-zA-Z_]\w*)/)?.[1] ?? relMo;
        const declRegex =
          /(?:parameter\s+)?(?:Real|Integer|Boolean)\s+([a-zA-Z_]\w*)\s*(?:\([^)]*\))?\s*(?:=\s*([-+]?\d+(?:\.\d+)?))?(?:\s*"[^"]*")?\s*;/g;
        let dm: RegExpExecArray | null;
        while ((dm = declRegex.exec(txt)) !== null) {
          const name = dm[1];
          if (!name) continue;
          const v = dm[2] !== undefined ? Number(dm[2]) : undefined;
          moSymbols.push({
            name,
            uri: `modelica://${relMo}#${modelName}.${name}`,
            ...(v !== undefined && !Number.isNaN(v) ? { val: v } : {}),
          });
        }
      } catch {
        // Ignore unreadable files
      }
    }

    const newClaims: IdeClaimRecord[] = [];
    const boundRegex =
      /^(?:[-*]\s*)?(.+?)\s+(must\s+(?:stay|remain|be)\s+(?:below|under|less\s+than|at\s+most)|must\s+not\s+exceed|<=|must\s+(?:stay|remain|be)\s+(?:above|over|greater\s+than|at\s+least)|>=|must\s+(?:hold|deliver|equal|be)|==|=)\s*([-+]?\d+(?:\.\d+)?)\s*([a-zA-Z°µ/%]+)?/i;

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]?.trim() ?? "";
      if (!raw || raw.startsWith("#")) continue;
      const m = raw.match(boundRegex);
      if (!m) continue;
      const subjectHint = (m[1] ?? "").replace(/^(the|a|an)\s+/i, "").trim();
      const opPhrase = (m[2] ?? "").toLowerCase();
      const val = Number(m[3]);
      const unit = m[4]?.trim();
      if (!subjectHint || Number.isNaN(val)) continue;
      const op =
        opPhrase.includes("below") || opPhrase.includes("under") || opPhrase.includes("exceed") || opPhrase === "<="
          ? "<="
          : opPhrase.includes("above") || opPhrase.includes("over") || opPhrase.includes("least") || opPhrase === ">="
            ? ">="
            : "==";

      const matched = moSymbols.find(
        (s) =>
          s.name.toLowerCase() === subjectHint.toLowerCase() ||
          subjectHint.toLowerCase().includes(s.name.toLowerCase()),
      );
      let status: IdeClaimRecord["verification"]["status"] = matched ? "pass" : "ungrounded";
      let conflictSummary: string | undefined;
      if (matched && matched.val !== undefined) {
        if (op === "<=" && matched.val > val) {
          status = "conflict";
          conflictSummary = `Observed ${matched.val} exceeds upper bound ${val}`;
        } else if (op === ">=" && matched.val < val) {
          status = "conflict";
          conflictSummary = `Observed ${matched.val} is below lower bound ${val}`;
        }
      }

      newClaims.push({
        id: `claim_${pseudoSha}_${i + 1}`,
        source: { uri: relSrc, sha256: pseudoSha, mimeType: "text/markdown" },
        anchor: { lineRange: [i + 1, i + 1], quote: raw },
        claim: {
          kind: "bound",
          statement: `${subjectHint} ${op} ${val}${unit ? ` ${unit}` : ""}`,
          subjectHint,
          operator: op,
          value: val,
          ...(unit ? { unit } : {}),
          confidence: 0.88,
        },
        ...(matched ? { target: { symbolUri: matched.uri, symbolName: matched.name, domain: "modelica" } } : {}),
        verification: { status, ...(conflictSummary ? { conflictSummary } : {}) },
      });
    }

    const claimsDir = vscode.Uri.joinPath(folder.uri, ".modelscript");
    const claimsUri = vscode.Uri.joinPath(claimsDir, "claims.jsonld");
    await vscode.workspace.fs.createDirectory(claimsDir);
    let existing: IdeClaimRecord[] = [];
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(claimsUri))) as {
        claims?: IdeClaimRecord[];
      };
      if (Array.isArray(parsed.claims)) existing = parsed.claims;
    } catch {
      // Fresh store
    }
    const byId = new Map<string, IdeClaimRecord>();
    for (const c of existing) byId.set(c.id, c);
    for (const c of newClaims) byId.set(c.id, c);

    const payload = {
      "@context": {
        bfo: "http://purl.obolibrary.org/obo/BFO_",
        iof: "https://spec.industrialontologies.org/ontology/core/Core/",
        ms: "https://modelscript.org/ontology/claims#",
      },
      "@type": "ms:ClaimGraph",
      version: "1.0.0",
      updatedAt: new Date().toISOString(),
      claims: Array.from(byId.values()),
    };
    await vscode.workspace.fs.writeFile(claimsUri, new TextEncoder().encode(`${JSON.stringify(payload, null, 2)}\n`));
    void vscode.window.showInformationMessage(`Ingested ${newClaims.length} claim(s) from ${relSrc}.`);
    ClaimOverlayPanel.createOrShow(extensionUri, relSrc);
  }

  private constructor(panel: vscode.WebviewPanel, sourceUri?: string) {
    this._panel = panel;
    this._sourceUri = sourceUri;

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.onDidReceiveMessage(
      async (msg: { type: string; sourceUri?: string; symbolUri?: string; symbolName?: string; claimId?: string }) => {
        if (msg.type === "refresh") {
          await this.refresh();
        } else if (msg.type === "selectSource" && msg.sourceUri) {
          this._sourceUri = msg.sourceUri;
          await this.refresh();
        } else if (msg.type === "openTargetSymbol" && msg.symbolUri) {
          await this.openTargetSymbol(msg.symbolUri, msg.symbolName);
        } else if (msg.type === "waiveClaim" && msg.claimId) {
          await this.waiveClaim(msg.claimId);
        } else if (msg.type === "restoreClaim" && msg.claimId) {
          await this.restoreClaim(msg.claimId);
        } else if (msg.type === "rebindClaim" && msg.claimId) {
          await this.rebindClaim(msg.claimId);
        } else if (msg.type === "applyVerifiedFix" && msg.claimId) {
          await this.applyVerifiedFix(msg.claimId);
        }
      },
      null,
      this._disposables,
    );

    void this.refresh();
  }

  public dispose(): void {
    ClaimOverlayPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      this._disposables.pop()?.dispose();
    }
  }

  private async getClaimStoreUris(folder: vscode.WorkspaceFolder): Promise<vscode.Uri[]> {
    const files: vscode.Uri[] = [vscode.Uri.joinPath(folder.uri, ".modelscript", "claims.jsonld")];
    if (typeof vscode.workspace.fs.readDirectory === "function") {
      try {
        const shardsDir = vscode.Uri.joinPath(folder.uri, ".modelscript", "claims");
        const entries = await vscode.workspace.fs.readDirectory(shardsDir);
        const shardNames = entries
          .filter(([name, fileType]) => name.endsWith(".jsonld") && fileType !== vscode.FileType.Directory)
          .map(([name]) => name)
          .sort();
        for (const name of shardNames) {
          files.push(vscode.Uri.joinPath(shardsDir, name));
        }
      } catch {
        // Non-fatal if .modelscript/claims shards directory does not exist
      }
    }
    return files;
  }

  private async loadClaimsFromWorkspace(): Promise<IdeClaimRecord[]> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return [];
    const files = await this.getClaimStoreUris(folder);
    const byId = new Map<string, IdeClaimRecord>();
    for (const uri of files) {
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { claims?: IdeClaimRecord[] };
        if (Array.isArray(parsed.claims)) {
          for (const c of parsed.claims) {
            if (c?.id) byId.set(c.id, c);
          }
        }
      } catch {
        // Non-fatal if monolithic store or shard file is missing/unreadable
      }
    }
    return Array.from(byId.values());
  }

  private async loadSourceBytes(sourceRelUri: string): Promise<Uint8Array | undefined> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return undefined;
    const targetUri = sourceRelUri.startsWith("file://")
      ? vscode.Uri.parse(sourceRelUri)
      : vscode.Uri.joinPath(folder.uri, sourceRelUri);
    try {
      return await vscode.workspace.fs.readFile(targetUri);
    } catch {
      return undefined;
    }
  }

  private async mutateClaimStore(updater: (claims: IdeClaimRecord[]) => IdeClaimRecord[]): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const files = await this.getClaimStoreUris(folder);
    const now = new Date().toISOString();
    let readableCount = 0;
    let lastError: unknown;
    for (const uri of files) {
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> & {
          claims?: IdeClaimRecord[];
        };
        readableCount++;
        const existing = Array.isArray(parsed.claims) ? parsed.claims : [];
        const nextClaims = updater(existing);
        if (JSON.stringify(nextClaims) === JSON.stringify(existing)) continue;
        const updated = {
          ...parsed,
          updatedAt: now,
          claims: nextClaims,
        };
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(`${JSON.stringify(updated, null, 2)}\n`));
      } catch (err) {
        lastError = err;
      }
    }
    if (readableCount > 0) {
      await this.refresh();
    } else {
      void vscode.window.showWarningMessage(`Failed to update .modelscript/claims.jsonld: ${String(lastError)}`);
    }
  }

  private async waiveClaim(claimId: string): Promise<void> {
    const reason = await vscode.window.showInputBox({
      prompt: "Enter waiver justification for this claim",
      placeHolder: "e.g., Mitigated by thermal heatsink derating in Rev 3",
    });
    if (!reason) return;
    const now = new Date().toISOString();
    await this.mutateClaimStore((claims) =>
      claims.map((c) =>
        c.id === claimId
          ? {
              ...c,
              verification: { ...c.verification, status: "waived", waiverReason: reason },
              humanOverride: {
                ...c.humanOverride,
                waived: true,
                waiverReason: reason,
                updatedAt: now,
              },
            }
          : c,
      ),
    );
  }

  private async restoreClaim(claimId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.mutateClaimStore((claims) =>
      claims.map((c) => {
        if (c.id !== claimId) return c;
        const { waiverReason: _removed, ...restVerif } = c.verification;
        const { humanOverride: prevOverride, ...restClaim } = c;
        return {
          ...restClaim,
          verification: {
            ...restVerif,
            status: c.verification.conflictSummary ? "conflict" : c.target ? "pass" : "ungrounded",
          },
          ...(prevOverride?.target ? { humanOverride: { target: prevOverride.target, updatedAt: now } } : {}),
        };
      }),
    );
  }

  private async rebindClaim(claimId: string): Promise<void> {
    const symbolUri = await vscode.window.showInputBox({
      prompt: "Enter target symbol URI (e.g. modelica://PublicPlant.mo#PublicPlant.R_L)",
      placeHolder: "modelica://path/to/model.mo#Model.symbol",
    });
    if (!symbolUri) return;
    const hashPart = symbolUri.split("#")[1] ?? "";
    const symbolName = hashPart.split(".").pop() || hashPart || symbolUri;
    const domain = symbolUri.split("://")[0] || "modelica";
    const now = new Date().toISOString();
    const newTarget = { symbolUri, symbolName, domain };
    await this.mutateClaimStore((claims) =>
      claims.map((c) =>
        c.id === claimId
          ? {
              ...c,
              target: newTarget,
              verification: {
                ...c.verification,
                status: c.verification.status === "ungrounded" ? "stale" : c.verification.status,
              },
              humanOverride: {
                ...c.humanOverride,
                target: newTarget,
                updatedAt: now,
              },
            }
          : c,
      ),
    );
  }

  private async applyVerifiedFix(claimId: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const allClaims = await this.loadClaimsFromWorkspace();
    const targetClaim = allClaims.find((c) => c.id === claimId);
    if (!targetClaim?.target || typeof targetClaim.claim.value !== "number") return;

    type LspClaimRecord = Parameters<typeof ClaimDiagnosticsProvider.suggestVerifiedRepair>[0];
    type LspClaimStore = Parameters<typeof ClaimDiagnosticsProvider.suggestVerifiedRepair>[1];
    const store = {
      "@context": {},
      "@type": "ms:ClaimGraph" as const,
      version: "1.0.0" as const,
      updatedAt: new Date().toISOString(),
      claims: allClaims,
    } as unknown as LspClaimStore;

    const repair = ClaimDiagnosticsProvider.suggestVerifiedRepair(targetClaim as unknown as LspClaimRecord, store);
    if (repair === null) {
      void vscode.window.showWarningMessage(
        "Cannot compute a verified unit-consistent repair satisfying all claims on this symbol.",
      );
      return;
    }

    const proposed = repair.proposedValue;
    const targetSymbolUri = targetClaim.target.symbolUri;
    const relPath = (targetSymbolUri.split("#")[0] ?? "").replace(/^[a-z0-9_-]+:\/\//i, "");
    if (!relPath) return;
    const fileUri = vscode.Uri.joinPath(folder.uri, relPath);
    try {
      const raw = new TextDecoder().decode(await vscode.workspace.fs.readFile(fileUri));
      const sym = targetClaim.target.symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const assignRegex = new RegExp(`(\\b${sym}\\b[^;=]*=\\s*)([-+]?\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?)`);
      if (!assignRegex.test(raw)) {
        void vscode.window.showWarningMessage(
          `Could not locate numeric assignment for '${targetClaim.target.symbolName}' in ${relPath}.`,
        );
        return;
      }
      const patched = raw.replace(assignRegex, `$1${proposed}`);
      await vscode.workspace.fs.writeFile(fileUri, new TextEncoder().encode(patched));
      await this.mutateClaimStore((claims) =>
        claims.map((c) => {
          const isSatisfiedSibling =
            c.id === claimId ||
            (c.target?.symbolUri === targetSymbolUri &&
              c.verification.status !== "waived" &&
              typeof c.claim.value === "number");
          if (!isSatisfiedSibling) return c;
          const { conflictSummary: _cleared, ...restVerif } = c.verification;
          return { ...c, verification: { ...restVerif, status: "pass" } };
        }),
      );
      const unitSuffix = repair.unit ? ` ${repair.unit}` : "";
      const siblingNote =
        repair.verifiedAcrossClaims > 1 ? ` (verified across ${repair.verifiedAcrossClaims} claims)` : "";
      void vscode.window.showInformationMessage(
        `Applied verified fix: ${repair.symbolName} = ${proposed}${unitSuffix} in ${relPath}${siblingNote}.`,
      );
    } catch (err) {
      void vscode.window.showWarningMessage(`Auto-repair failed: ${String(err)}`);
    }
  }

  private async openTargetSymbol(symbolUri: string, symbolName?: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const rawPath = (symbolUri.split("#")[0] ?? "").replace(/^[a-z0-9_-]+:\/\//i, "");
    if (!rawPath) return;
    const fileUri = vscode.Uri.joinPath(folder.uri, rawPath);
    try {
      const doc = await vscode.workspace.openTextDocument(fileUri);
      const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
      if (symbolName) {
        const text = doc.getText();
        const idx = text.indexOf(symbolName);
        if (idx >= 0) {
          const pos = doc.positionAt(idx);
          editor.selection = new vscode.Selection(pos, pos);
          editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        }
      }
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open target symbol '${symbolUri}': ${String(err)}`);
    }
  }

  public async refresh(): Promise<void> {
    const allClaims = await this.loadClaimsFromWorkspace();
    const sources = Array.from(new Set(allClaims.map((c) => c.source.uri)));
    const activeSource = this._sourceUri && sources.includes(this._sourceUri) ? this._sourceUri : sources[0];
    const activeClaims = activeSource ? allClaims.filter((c) => c.source.uri === activeSource) : [];
    const rawBytes = activeSource ? await this.loadSourceBytes(activeSource) : undefined;
    const isPdf = Boolean(activeSource && /\.pdf$/i.test(activeSource));
    const docContent = rawBytes && !isPdf ? new TextDecoder().decode(rawBytes) : "";
    const pdfBase64 =
      rawBytes && isPdf && typeof Buffer !== "undefined" ? Buffer.from(rawBytes).toString("base64") : undefined;
    this._panel.webview.html = this.renderHtml(sources, activeSource, docContent, activeClaims, pdfBase64);
  }

  private renderHtml(
    sources: string[],
    activeSource: string | undefined,
    docContent: string,
    claims: IdeClaimRecord[],
    pdfBase64?: string,
  ): string {
    const nonce = getNonce();
    const lines = docContent ? docContent.split(/\r?\n/) : [];
    const claimsByLine = new Map<number, IdeClaimRecord[]>();
    for (const c of claims) {
      const start = c.anchor.lineRange?.[0];
      if (start !== undefined) {
        const list = claimsByLine.get(start) ?? [];
        list.push(c);
        claimsByLine.set(start, list);
      }
    }

    const sourceOptions = sources
      .map((s) => `<option value="${escapeHtml(s)}"${s === activeSource ? " selected" : ""}>${escapeHtml(s)}</option>`)
      .join("");

    const isPdf = Boolean(activeSource && /\.pdf$/i.test(activeSource));
    const pdfAnchorsHtml =
      claims.length > 0
        ? claims
            .map((c) => {
              const status = c.verification.status;
              const pageLabel = c.anchor.page !== undefined ? `p. ${c.anchor.page}` : "PDF";
              const bboxLabel = c.anchor.bbox ? ` [${c.anchor.bbox.map((n) => Math.round(n)).join(",")}]` : "";
              return `<div class="line line--${status}"><span class="ln">${escapeHtml(pageLabel + bboxLabel)}</span><span class="txt">${escapeHtml(c.anchor.quote)}</span><span class="badge badge--${status}">${escapeHtml(status.toUpperCase())}</span></div>`;
            })
            .join("")
        : `<div class="empty">PDF loaded (${escapeHtml(activeSource ?? "")}). No extracted claim anchors yet.</div>`;

    const pdfBboxSvg =
      isPdf && claims.some((c) => c.anchor.bbox)
        ? (() => {
            const rects = claims
              .filter((c) => c.anchor.bbox)
              .map((c) => {
                const [x, y, w, h] = c.anchor.bbox!;
                const fill =
                  c.verification.status === "conflict"
                    ? "rgba(239,68,68,0.35)"
                    : c.verification.status === "pass"
                      ? "rgba(16,185,129,0.32)"
                      : "rgba(245,158,11,0.35)";
                const stroke =
                  c.verification.status === "conflict"
                    ? "#ef4444"
                    : c.verification.status === "pass"
                      ? "#10b981"
                      : "#f59e0b";
                const uriAttr = c.target
                  ? ` data-uri="${escapeHtml(c.target.symbolUri)}" data-name="${escapeHtml(c.target.symbolName)}"`
                  : "";
                return `<rect class="bbox-rect" x="${x}" y="${y}" width="${Math.max(12, w)}" height="${Math.max(10, h)}" rx="3" fill="${fill}" stroke="${stroke}" stroke-width="1.5"${uriAttr}><title>${escapeHtml(c.claim.statement)} — "${escapeHtml(c.anchor.quote)}"</title></rect>`;
              })
              .join("");
            return `<div class="pdf-overlay-map"><div class="pdf-overlay-caption">Interactive PDF BBox Overlay (click highlight to jump to model symbol)</div><svg viewBox="0 0 612 792" class="pdf-bbox-svg"><rect x="0" y="0" width="612" height="792" fill="var(--vscode-editorWidget-background)" stroke="var(--vscode-panel-border)" />${rects}</svg></div>`;
          })()
        : "";

    const pdfEmbedHtml = pdfBase64
      ? `<embed src="data:application/pdf;base64,${pdfBase64}" type="application/pdf" style="width:100%;height:50%;border:1px solid var(--vscode-panel-border);border-radius:6px;margin-bottom:10px;" />`
      : "";

    const docHtml = isPdf
      ? `${pdfEmbedHtml}${pdfBboxSvg}${pdfAnchorsHtml}`
      : lines.length > 0
        ? lines
            .map((line, idx) => {
              const lineNum = idx + 1;
              const lineClaims = claimsByLine.get(lineNum) ?? [];
              const status = lineClaims[0]?.verification.status;
              const cls = status ? `line line--${status}` : "line";
              const badge =
                lineClaims.length > 0
                  ? `<span class="badge badge--${status}">${escapeHtml(status?.toUpperCase() ?? "")}</span>`
                  : "";
              return `<div class="${cls}"><span class="ln">${lineNum}</span><span class="txt">${escapeHtml(line || " ")}</span>${badge}</div>`;
            })
            .join("")
        : `<div class="empty">No document loaded. Run <code>msx ingest &lt;spec&gt; --against &lt;model&gt; --apply</code> to populate <code>.modelscript/claims.jsonld</code>.</div>`;

    const cardsHtml = claims
      .map((c) => {
        const status = c.verification.status;
        const targetBtn = c.target
          ? `<button class="jump-btn" data-uri="${escapeHtml(c.target.symbolUri)}" data-name="${escapeHtml(c.target.symbolName)}">Jump to ${escapeHtml(c.target.symbolName)}</button>`
          : `<span class="ungrounded">Ungrounded</span>`;
        const rebindBtn = `<button class="sec-btn" data-action="rebindClaim" data-id="${escapeHtml(c.id)}">Re-bind</button>`;
        const waiveBtn =
          status === "waived"
            ? `<button class="sec-btn" data-action="restoreClaim" data-id="${escapeHtml(c.id)}">Restore</button>`
            : `<button class="sec-btn" data-action="waiveClaim" data-id="${escapeHtml(c.id)}">Waive</button>`;
        const fixBtn =
          status === "conflict" && c.target && typeof c.claim.value === "number"
            ? `<button class="jump-btn" data-action="applyVerifiedFix" data-id="${escapeHtml(c.id)}">Apply Verified Fix</button>`
            : "";
        return `<div class="claim-card claim-card--${status}">
          <div class="claim-head">
            <span class="badge badge--${status}">${escapeHtml(status.toUpperCase())}</span>
            <span class="triple-type">iof:RequirementSpecification</span>
          </div>
          <div class="claim-stmt">${escapeHtml(c.claim.statement)}</div>
          <div class="claim-quote">"${escapeHtml(c.anchor.quote)}"</div>
          ${c.verification.conflictSummary ? `<div class="claim-conflict">${escapeHtml(c.verification.conflictSummary)}</div>` : ""}
          ${c.verification.waiverReason ? `<div class="claim-quote">Waived: ${escapeHtml(c.verification.waiverReason)}</div>` : ""}
          <div class="claim-foot">${targetBtn} ${fixBtn} ${rebindBtn} ${waiveBtn}</div>
        </div>`;
      })
      .join("");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; object-src data: blob:; frame-src data: blob:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; }
    .toolbar { display: flex; gap: 8px; align-items: center; padding: 10px 14px; border-bottom: 1px solid var(--vscode-panel-border); }
    .layout { display: grid; grid-template-columns: 1.3fr 1fr; height: calc(100vh - 48px); }
    .doc-pane, .claims-pane { overflow: auto; padding: 12px; }
    .doc-pane { border-right: 1px solid var(--vscode-panel-border); font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .line { display: flex; gap: 8px; padding: 2px 6px; border-radius: 4px; align-items: center; }
    .line--pass { background: rgba(16, 185, 129, 0.14); }
    .line--conflict { background: rgba(239, 68, 68, 0.18); }
    .line--stale, .line--ungrounded { background: rgba(245, 158, 11, 0.16); }
    .ln { color: var(--vscode-editorLineNumber-foreground); min-width: 28px; text-align: right; user-select: none; }
    .txt { flex: 1; white-space: pre-wrap; }
    .badge { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; }
    .badge--pass { background: #10b98133; color: #34d399; }
    .badge--conflict { background: #ef444433; color: #f87171; }
    .badge--stale, .badge--ungrounded { background: #f59e0b33; color: #fbbf24; }
    .claim-card { border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 10px; margin-bottom: 10px; }
    .claim-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
    .triple-type { font-size: 11px; opacity: 0.7; }
    .claim-stmt { font-weight: 600; margin-bottom: 4px; }
    .claim-quote { font-size: 11px; opacity: 0.8; font-style: italic; margin-bottom: 6px; }
    .claim-conflict { font-size: 11px; color: #f87171; margin-bottom: 6px; }
    .jump-btn { cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; border-radius: 4px; font-size: 11px; }
    .sec-btn { cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 4px 8px; border-radius: 4px; font-size: 11px; margin-left: 4px; }
    .claim-foot { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    .empty { opacity: 0.75; padding: 20px; }
    .pdf-overlay-map { margin-bottom: 10px; }
    .pdf-overlay-caption { font-size: 11px; opacity: 0.75; margin-bottom: 4px; }
    .pdf-bbox-svg { width: 100%; max-height: 240px; border-radius: 6px; display: block; }
    .bbox-rect { cursor: pointer; }
  </style>
</head>
<body>
  <div class="toolbar">
    <strong>BFO/IOF Claim Overlay</strong>
    <select id="sourceSelect">${sourceOptions}</select>
    <button id="refreshBtn" class="jump-btn">Refresh</button>
  </div>
  <div class="layout">
    <div class="doc-pane">${docHtml}</div>
    <div class="claims-pane">${cardsHtml || '<div class="empty">No extracted claims for this document.</div>'}</div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById("refreshBtn")?.addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
    document.getElementById("sourceSelect")?.addEventListener("change", (e) => {
      vscode.postMessage({ type: "selectSource", sourceUri: e.target.value });
    });
    for (const btn of document.querySelectorAll(".jump-btn[data-uri], .bbox-rect[data-uri]")) {
      btn.addEventListener("click", () => {
        vscode.postMessage({
          type: "openTargetSymbol",
          symbolUri: btn.getAttribute("data-uri"),
          symbolName: btn.getAttribute("data-name"),
        });
      });
    }
    for (const btn of document.querySelectorAll("[data-action][data-id]")) {
      btn.addEventListener("click", () => {
        vscode.postMessage({
          type: btn.getAttribute("data-action"),
          claimId: btn.getAttribute("data-id"),
        });
      });
    }
  </script>
</body>
</html>`;
  }
}
