// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isProfileEnabled, type McpToolsetProfile } from "./profiles.js";
import type { EcadBoardSession, QueriedModelicaElement, ServerContext } from "./types.js";

/**
 * Inserts or updates a KiCad board session on `ctx.ecadBoards` for live `ecad://*`
 * resource inspection and IDE handoff.
 */
export function upsertEcadBoardSession(
  ctx: ServerContext,
  input: {
    id?: string | undefined;
    name: string;
    kicadPcb: string;
    kicadSch?: string | undefined;
    drcSummary?: unknown;
    bomSummary?: unknown;
  },
): EcadBoardSession {
  if (!ctx.ecadBoards) {
    ctx.ecadBoards = new Map<string, EcadBoardSession>();
  }
  const baseId =
    (input.id ?? input.name ?? "board")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "board";
  const session: EcadBoardSession = {
    id: baseId,
    name: input.name,
    kicadPcb: input.kicadPcb,
    ...(input.kicadSch !== undefined ? { kicadSch: input.kicadSch } : {}),
    updatedAt: new Date().toISOString(),
    ...(input.drcSummary !== undefined ? { drcSummary: input.drcSummary } : {}),
    ...(input.bomSummary !== undefined ? { bomSummary: input.bomSummary } : {}),
  };
  ctx.ecadBoards.set(baseId, session);
  return session;
}

function extractEcadBoardId(uri: URL, suffix: string): string {
  const full = uri.href;
  const prefix = "ecad://boards/";
  const idx = full.indexOf(prefix);
  if (idx >= 0) {
    const rest = full.slice(idx + prefix.length);
    if (rest.endsWith(suffix)) {
      return decodeURIComponent(rest.slice(0, rest.length - suffix.length));
    }
  }
  const pathname = uri.pathname.replace(/^\/\/boards\//, "").replace(/^\/+/, "");
  if (pathname.endsWith(suffix)) {
    return decodeURIComponent(pathname.slice(0, pathname.length - suffix.length));
  }
  return decodeURIComponent(pathname);
}

/**
 * Register MCP resources for read-only access to loaded Modelica and ECAD model data.
 *
 * Exposes Modelica URI endpoints:
 * - `modelica://libraries`
 * - `modelica://classes`
 * - `modelica://classes/{name}`
 *
 * And ECAD URI endpoints:
 * - `ecad://boards`
 * - `ecad://boards/{id}/netlist`
 * - `ecad://boards/{id}/bom`
 * - `ecad://boards/{id}/drc`
 *
 * @param server - Target MCP server instance on which resources are registered.
 * @param ctx - Shared server context holding the active compiler `Context` and ECAD board sessions.
 * @param profiles - Optional active toolset profiles; falls back to `ctx.profiles` when omitted.
 */
export function registerResources(
  server: McpServer,
  ctx: ServerContext,
  profiles?: Set<McpToolsetProfile> | undefined,
): void {
  const activeProfiles = profiles ?? ctx.profiles;
  const includeModelica = isProfileEnabled(activeProfiles, "modelica", "core", "systems");
  const includeEcad = isProfileEnabled(activeProfiles, "ecad", "core");

  if (includeModelica) {
    // ── modelica://libraries ───────────────────────────────────────────────

    /**
     * Resource endpoint returning a JSON array of all libraries loaded in the active context.
     */
    server.resource("libraries", "modelica://libraries", async () => {
      // Require an initialized compiler context before enumerating libraries
      if (!ctx.current) {
        return {
          contents: [
            {
              uri: "modelica://libraries",
              mimeType: "application/json",
              text: JSON.stringify({ error: "No libraries loaded. Call modelica_load first." }),
            },
          ],
        };
      }

      // Collect each loaded library's display name and resolved path
      const libraries: { name: string; path: string }[] = [];
      for (const lib of ctx.current.listLibraries()) {
        libraries.push({
          name: lib.name ?? "<unknown>",
          path: lib.path,
        });
      }

      return {
        contents: [
          {
            uri: "modelica://libraries",
            mimeType: "application/json",
            text: JSON.stringify(libraries, null, 2),
          },
        ],
      };
    });

    // ── modelica://classes ─────────────────────────────────────────────────

    /**
     * Resource endpoint returning a JSON summary of all classes across loaded libraries and inline sources.
     */
    server.resource("classes", "modelica://classes", async () => {
      if (!ctx.current) {
        return {
          contents: [
            {
              uri: "modelica://classes",
              mimeType: "application/json",
              text: JSON.stringify({ error: "No libraries loaded. Call modelica_load first." }),
            },
          ],
        };
      }

      // Gather classes exported by each registered library package
      const classes: { name: string; kind: string; library: string }[] = [];
      for (const lib of ctx.current.listLibraries()) {
        const libWithElements = lib as {
          name?: string | undefined;
          elements?: Iterable<QueriedModelicaElement> | undefined;
        };
        for (const element of libWithElements.elements ?? []) {
          if (element && (element.isClassInstance || element.kind === "Class" || element.classKind)) {
            classes.push({
              name: element.name ?? "<anonymous>",
              kind: element.classKind ?? element.kind ?? "class",
              library: lib.name ?? "<unknown>",
            });
          }
        }
      }

      // Also include context-loaded classes (from load())
      for (const cls of ctx.current.classes as readonly QueriedModelicaElement[]) {
        classes.push({
          name: cls.name ?? "<anonymous>",
          kind: cls.classKind ?? cls.kind ?? "class",
          library: "<inline>",
        });
      }

      return {
        contents: [
          {
            uri: "modelica://classes",
            mimeType: "application/json",
            text: JSON.stringify(classes, null, 2),
          },
        ],
      };
    });

    // ── modelica://classes/{name} (resource template) ──────────────────────

    /**
     * Resource template endpoint returning detailed structural metadata (components and nested classes)
     * for a specific Modelica class queried by its qualified or simple name.
     */
    server.resource("class-details", "modelica://classes/{name}", async (uri) => {
      if (!ctx.current) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: "No libraries loaded. Call modelica_load first." }),
            },
          ],
        };
      }

      // Extract the target class name from the `modelica://classes/{name}` URI path
      const name = uri.pathname.replace(/^\/\/classes\//, "").replace(/^\//, "");

      const element = ctx.current.query(name) as QueriedModelicaElement | null | undefined;

      if (!element) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: `Class '${name}' not found.` }),
            },
          ],
        };
      }

      // Reject queries that resolve to a component usage rather than a class definition
      if (element.isClassInstance === false || (element.kind && element.kind === "Component")) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: `'${name}' is not a class.` }),
            },
          ],
        };
      }

      // Partition child elements into component declarations and nested class definitions
      const components: { name: string; type: string; description: string }[] = [];
      const childClasses: { name: string; kind: string }[] = [];

      for (const child of element.elements ?? []) {
        if (child.isComponentInstance || child.kind === "Component") {
          components.push({
            name: child.name ?? "",
            type: child.classInstance?.name ?? child.type ?? "",
            description: child.description ?? "",
          });
        } else if (child.isClassInstance || child.kind === "Class" || child.classKind) {
          childClasses.push({
            name: child.name ?? "",
            kind: child.classKind ?? child.kind ?? "class",
          });
        }
      }

      const info = {
        name,
        kind: element.classKind ?? "class",
        description: element.description ?? "",
        components,
        childClasses,
      };

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(info, null, 2),
          },
        ],
      };
    });
  }

  if (includeEcad) {
    // ── ecad://boards ──────────────────────────────────────────────────────

    server.resource("ecad-boards", "ecad://boards", async () => {
      const boards = Array.from(ctx.ecadBoards?.values() ?? []).map((b) => ({
        id: b.id,
        name: b.name,
        updatedAt: b.updatedAt,
        hasSchematic: Boolean(b.kicadSch),
      }));
      return {
        contents: [
          {
            uri: "ecad://boards",
            mimeType: "application/json",
            text: JSON.stringify(boards, null, 2),
          },
        ],
      };
    });

    // ── ecad://boards/{id}/netlist ─────────────────────────────────────────

    server.resource("ecad-board-netlist", "ecad://boards/{id}/netlist", async (uri) => {
      const id = extractEcadBoardId(uri, "/netlist");
      const session = ctx.ecadBoards?.get(id);
      if (!session) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: `ECAD board '${id}' not found.` }),
            },
          ],
        };
      }

      const { parseKiCadBoard } = await import("@modelscript/kicad");
      const board = parseKiCadBoard(session.kicadPcb);
      const netMap = new Map<string, string[]>();
      for (const net of board.nets) {
        if (net.name) {
          netMap.set(net.name, []);
        }
      }
      for (const fp of board.footprints) {
        for (const pad of fp.pads) {
          if (!pad.netName) continue;
          const list = netMap.get(pad.netName) ?? [];
          list.push(`${fp.refDes}.${pad.number}`);
          netMap.set(pad.netName, list);
        }
      }

      const nets = Array.from(netMap.entries()).map(([netName, pins]) => ({ netName, pins }));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ boardId: session.id, name: session.name, netCount: nets.length, nets }, null, 2),
          },
        ],
      };
    });

    // ── ecad://boards/{id}/bom ─────────────────────────────────────────────

    server.resource("ecad-board-bom", "ecad://boards/{id}/bom", async (uri) => {
      const id = extractEcadBoardId(uri, "/bom");
      const session = ctx.ecadBoards?.get(id);
      if (!session) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: `ECAD board '${id}' not found.` }),
            },
          ],
        };
      }

      const { parseKiCadBoard } = await import("@modelscript/kicad");
      const board = parseKiCadBoard(session.kicadPcb);
      const grouped = new Map<
        string,
        { value: string; footprint: string; mpn?: string | undefined; qty: number; refDes: string[] }
      >();
      for (const fp of board.footprints) {
        const key = `${fp.value}|${fp.libId}|${fp.mpn ?? ""}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.qty += 1;
          existing.refDes.push(fp.refDes);
        } else {
          grouped.set(key, {
            value: fp.value,
            footprint: fp.libId,
            ...(fp.mpn !== undefined ? { mpn: fp.mpn } : {}),
            qty: 1,
            refDes: [fp.refDes],
          });
        }
      }

      const items = Array.from(grouped.values());
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                boardId: session.id,
                name: session.name,
                componentCount: board.footprints.length,
                uniqueLineItems: items.length,
                items,
              },
              null,
              2,
            ),
          },
        ],
      };
    });

    // ── ecad://boards/{id}/drc ─────────────────────────────────────────────

    server.resource("ecad-board-drc", "ecad://boards/{id}/drc", async (uri) => {
      const id = extractEcadBoardId(uri, "/drc");
      const session = ctx.ecadBoards?.get(id);
      if (!session) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: `ECAD board '${id}' not found.` }),
            },
          ],
        };
      }

      if (session.drcSummary !== undefined) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ boardId: session.id, name: session.name, drc: session.drcSummary }, null, 2),
            },
          ],
        };
      }

      const { parseKiCadBoard, lintKiCadBoard } = await import("@modelscript/kicad");
      const board = parseKiCadBoard(session.kicadPcb);
      const diagnostics = lintKiCadBoard(board);
      const errorCount = diagnostics.filter((d) => d.severity === "error").length;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                boardId: session.id,
                name: session.name,
                drc: {
                  passed: errorCount === 0,
                  totalChecks: diagnostics.length,
                  violationCount: diagnostics.length,
                  errorCount,
                  violations: diagnostics,
                },
              },
              null,
              2,
            ),
          },
        ],
      };
    });
  }
}
