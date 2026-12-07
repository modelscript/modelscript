// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module @modelscript/mcp
 *
 * Public entrypoint for the ModelScript Model Context Protocol (MCP) package.
 * Re-exports server factory helpers, virtual filesystem bridges, the polyglot
 * MCP host, read-only resource providers, compilation/simulation tool handlers,
 * and shared context types.
 */

// Server instantiation and initialization helpers
export * from "./factory.js";
// Virtual and local filesystem adapters for MCP workspaces
export * from "./filesystem.js";
// Declarative polyglot MCP manifest host and digital thread conflict resolver
export * from "./polyglot-server.js";
// Read-only MCP resource endpoints (libraries, classes, class details)
export * from "./resources.js";
// MCP tool registrations for compilation, simulation, verification, and synthesis
export * from "./tools.js";
export * from "./tools/biochem-tools.js";
export * from "./tools/cross-discipline-tools.js";
export * from "./tools/registry.js";
// Shared topology, quota accounting, and server context interfaces
export * from "./types.js";
// Deterministic execution sandbox for AI agents
export * from "./sandbox.js";
// Domain toolset profiles, async HITL jobs, and agent skills installer
export * from "./jobs.js";
export * from "./profiles.js";
export * from "./skills-installer.js";
