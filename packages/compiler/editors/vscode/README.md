# ModelScript VS Code Extension (`@modelscript/compiler`)

Lightweight VS Code extension backed by the self-hosted WASM Language Server in `packages/compiler` (`host/lsp-stdio.mjs` + `dist/msx-lsp-tblb.wasm`).

## Features

- Syntax highlighting & language configuration for `.ms` files
- Incremental diagnostics, hover, go-to-definition, references, document highlights, document & workspace symbols, completion, signature help, inlay hints, folding ranges, code actions, formatting, rename, and semantic tokens
- Optional polyglot attachment (`modelscript.lsp.polyglot`) for `.mo`, `.sysml`, `.kerml`, `.raw`, `.dyr`, and `.pscx`
- Optional `QDB1` warm snapshot cache via `modelscript.lsp.cacheFile` (`MSX_LSP_CACHE`)

## Development

```bash
cd packages/compiler/editors/vscode
node scripts/build.mjs
npx tsc --noEmit
node tests/smoke-lsp.mjs
```

Then open `packages/compiler/editors/vscode` in VS Code and press **F5** (or run `code --extensionDevelopmentPath=/path/to/packages/compiler/editors/vscode`).

## Packaging a Standalone `.vsix`

```bash
cd packages/compiler/editors/vscode
node scripts/build.mjs --bundle-server
npx @vscode/vsce package
```
