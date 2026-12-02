# ModelScript Companion DCC / CAD / EDA / MATLAB Bridges

These scripts let `@modelscript/exchange` (`FreeCadBridge`, `BlenderBridge`, `KiCadIpcBridge`, `MatlabBridge`) and `@modelscript/mcp` (`bridge_*` tools) drive live desktop applications via JSON-RPC 2.0.

## 1. Blender (`blender_rpc_addon.py`)

```bash
blender --background --python packages/exchange/scripts/bridges/blender_rpc_addon.py -- --host 127.0.0.1 --port 8765
```

Then invoke via MCP (`bridge_blender_exec` with `endpoint: "http://127.0.0.1:8765"`) or TypeScript:

```ts
import { BlenderBridge } from "@modelscript/exchange";
const blender = new BlenderBridge("http://127.0.0.1:8765");
const info = await blender.getSceneInfo();
```

## 2. FreeCAD (`freecad_rpc_server.py`)

**HTTP mode:**

```bash
freecadcmd packages/exchange/scripts/bridges/freecad_rpc_server.py --mode http --host 127.0.0.1 --port 8766
```

**Stdio CLI mode (`CliJsonRpcTransport`):**

```ts
import { FreeCadBridge } from "@modelscript/exchange";
const fc = new FreeCadBridge({
  cli: { command: "freecadcmd", args: ["packages/exchange/scripts/bridges/freecad_rpc_server.py", "--mode", "stdio"] },
});
```

## 3. KiCad 9 IPC & MATLAB

Point `KiCadIpcBridge` (`bridge_kicad_ipc_sync`) or `MatlabBridge` (`bridge_matlab_eval`) at a local JSON-RPC 2.0 endpoint exposing `kicad.*` (`getBoardState`, `syncFootprints`, `runDrc`, `exportGerbers`) or `matlab.*` (`evalScript`, `runTests`, `getWorkspaceVar`, `checkCode`).
