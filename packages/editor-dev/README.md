# @modelscript/editor-dev

Interactive ModelScript DSL grammar workbench and lightweight single-language editor dev server.

---

## Overview

`@modelscript/editor-dev` powers local language development workflows (`msx editor`, `pnpm run editor`):

- **Single-Language Editor Mode**: Launches the lightweight ModelScript UI editor for a target language (`--lang`), forwarding `--port`, `--file`, `--mode`, `--theme`, `--open`, and `--editor` options.
- **Grammar DSL Workbench Mode**: Serves a self-contained dual-editor HTTP workbench (default port `3002`) with live Monaco editing, in-browser DSL compilation (`getCompilerWorkerJs`), and LSP web worker diagnostics (`getLspWorkerJs`).

---

## Exports

| Symbol                | Kind      | Description                                                                   |
| :-------------------- | :-------- | :---------------------------------------------------------------------------- |
| `runEditorServer`     | Function  | Launches either the single-language UI editor or the grammar workbench server |
| `launchEditor`        | Function  | Alias for `runEditorServer`                                                   |
| `getIndexHtml`        | Function  | Generates the dual-editor workbench HTML shell                                |
| `getCompilerWorkerJs` | Function  | Generates the browser WebWorker source for live DSL compilation               |
| `getLspWorkerJs`      | Function  | Generates the browser WebWorker source for LSP diagnostics and completions    |
| `EditorDevOptions`    | Interface | Configuration options for `runEditorServer` / `launchEditor`                  |
| `EditorServerHandle`  | Interface | Handle with `close()` for shutting down the workbench HTTP server             |

---

## Programmatic Usage

```typescript
import { runEditorServer } from "@modelscript/editor-dev";

const handle = await runEditorServer({
  grammar: true,
  port: 3002,
});

await handle?.close();
```

---

## Scripts

```bash
pnpm --filter @modelscript/editor-dev run build      # Compile TypeScript and copy vendor assets
pnpm --filter @modelscript/editor-dev run typecheck  # Typecheck (tsc --noEmit)
pnpm --filter @modelscript/editor-dev run lint       # Run ESLint across src/
pnpm --filter @modelscript/editor-dev run clean      # Remove dist/ & tsbuildinfo
```

## License

AGPL-3.0-or-later
