# ModelScript (Native) VS Code Extension

Language support, LSP client, DAP debugger integration, and CLI workflow commands for native ModelScript (`.ms`) source files, powered by `msc`.

## Features

- **Syntax Highlighting** (`syntaxes/modelscript.tmLanguage.json`): TextMate grammar for ModelScript declarations, types, annotations (`@alloc`, `@value`, `@external`, `@effects`, etc.), comments, template literals with `${...}` interpolation, numeric/unit literals, and operators.
- **Language Configuration** (`language-configuration.json`): Comments, auto-closing/surrounding pairs, indentation rules, and `#region` folding.
- **Native LSP Client** (`msc --lsp`): Stdio language server powered by `vscode-languageclient` providing diagnostics, hover, go-to-definition, document symbols, and allocation-tier inlay hints, plus `**/*.ms` file watching.
- **Native DAP Debugger** (`msc --dap`): Debug adapter registered under debugger type `"modelscript"` with launch configuration (`program`, `stopOnEntry`, `args`, `cwd`).
- **Incremental Split Native Build** (`msc build`): Parallel `c23-split` compilation via `packages/compiler/bin/msc build` / `tools/host/msc-build.mjs`.
- **Lint & Auto-Fix** (`msc lint --fix`): Automated fixes for lint warnings, with support for `--dry-run`, `--rule=<id>`, `--disable-rule=<id>`, and `--warn-strict`.
- **Multi-Target Compiler Support**: Targets WASM (`--emit=wasm`, `--emit=wasm-mir`), C23 (`--emit=c23`, `--emit=c23-mir`, `--emit=c23-split`), direct native x86-64 (`x64-mir`: `--emit=elf-x64`, `--emit=x64-obj`), GPU (`--emit=wgsl-mir`, `--emit=spirv-mir`), and Lean 4 proof certificates (`--emit=lean`).

## Commands

- **ModelScript: Restart Language Server** (`modelscript.restartLsp`) — restarts `msc --lsp`
- **ModelScript: Build Current File** (`modelscript.buildCurrentFile`) — runs `msc build <file>`
- **ModelScript: Run Current Test File** (`modelscript.runCurrentTest`) — runs `msc test <file>`
- **ModelScript: Show Safety Audit** (`modelscript.showSafetyAudit`) — runs `msc check --audit-safety <file>`
- **ModelScript: Show Allocation Stats** (`modelscript.showAllocStats`) — runs `msc check --alloc-stats <file>`
- **ModelScript: Lint & Auto-Fix Current File** (`modelscript.lintFix`) — runs `msc lint --fix <file>`

## Debugging (DAP)

Add a launch configuration in `.vscode/launch.json` (or use the initial configuration from the Run and Debug panel):

```json
{
  "type": "modelscript",
  "request": "launch",
  "name": "Debug ModelScript File",
  "program": "${file}",
  "stopOnEntry": false
}
```

## Compiler Auto-Detection

When `modelscript.compilerPath` is empty, the extension searches in order:

1. `<workspace>/native/dist/msc_native`
2. `<workspace>/dist/msc_native`
3. `<workspace>/native/packages/compiler/bin/msc`
4. `node <workspace>/native/tools/host/run-wasm.mjs <workspace>/native/dist/msc.wasm`

For `modelscript.buildCurrentFile`, the extension prefers `<workspace>/native/packages/compiler/bin/msc build` (or `node <workspace>/native/tools/host/msc-build.mjs`) since the `msc` launcher dispatches split native builds to the host driver.

## Configuration

| Setting                             | Default | Description                                                                     |
| ----------------------------------- | ------- | ------------------------------------------------------------------------------- |
| `modelscript.compilerPath`          | `""`    | Custom path to `msc` binary or launcher script (supports `${workspaceFolder}`). |
| `modelscript.inlayHints.allocTiers` | `true`  | Enable allocation-tier inlay hints when supported by the server.                |
| `modelscript.lint.strict`           | `false` | Pass `--warn-strict` when running compiler check commands.                      |
| `modelscript.trace.server`          | `"off"` | LSP trace level (`"off"`, `"messages"`, or `"verbose"`).                        |

## Build, Test & Package

```sh
cd native/editors/vscode
npm install
npm run compile
node test/smoke.mjs
```

Run the extension via VS Code's Extension Development Host (`F5`), or package it with `npx @vscode/vsce package` to produce a `.vsix` archive.
