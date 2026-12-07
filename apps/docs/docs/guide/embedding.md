---
title: Embedding & Programmatic SDK
description: Guide to embedding interactive 2D schematics, 3D CAD views, and live simulation plots via Web Components, React hooks, and the programmatic TypeScript & WebAssembly compiler SDK.
---

# Embedding Artifacts & Programmatic Compiler SDK

The **ModelScript Embed Service** and **Core TypeScript / WebAssembly SDK** allow you to embed interactive 2D schematics, 3D CAD/STEP models, simulation trajectory charts, and in-process compiler/solver pipelines directly into external websites, desktop applications, custom test harnesses, and engineering portals.

---

## 1. Quick Start: Web Component (`<modelscript-viewer>` & `<modelscript-editor>`)

The simplest and cleanest way to embed a ModelScript model in any modern web page or documentation framework is using the custom Web Components (`<modelscript-viewer>` and `<modelscript-editor>`, or progressive enhancement via `rehydrateEmbeds()`):

```html
<script type="module" src="https://modelscript.net/static/embed.js"></script>

<modelscript-viewer
  dialect="modelica"
  view="diagram"
  anchor="R1"
  code="model RLC
  Modelica.Electrical.Analog.Basic.Resistor R1(R=100);
  Modelica.Electrical.Analog.Basic.Capacitor C1(C=1e-6);
equation
  connect(R1.p, C1.n);
end RLC;"
>
</modelscript-viewer>
```

### Supported Attributes

| Attribute     | Default        | Description                                                                                                                                    |
| :------------ | :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| `dialect`     | `"modelica"`   | Language dialect: `"modelica"`, `"sysml2"`, `"step"`, `"scad"`, `"pscad"`, `"olga"`, `"csv"`.                                                  |
| `view`        | `"diagram"`    | Initial visual mode: `"diagram"`, `"cad"`, `"plot"`, `"code"`, `"split-columns"`.                                                              |
| `anchor`      | `undefined`    | Target component element ID to visually highlight and auto-center (e.g. `"R1"` or `"chassis"`).                                                |
| `controls`    | `"none"`       | Set to `"parameters"` to display an interactive live parameter slider ribbon below the model.                                                  |
| `zoom-mode`   | `"ctrl-wheel"` | Scroll protection mode: `"ctrl-wheel"` (requires Ctrl/⌘ to zoom, preventing iframe page wheel-trapping), `"always"`, or `"click-to-interact"`. |
| `multi-file`  | `false`        | If set, the watermark pill routes the user to **ModelScript Studio** instead of **ModelScript Editor**.                                        |
| `artifact-id` | `undefined`    | Numerical ID of a published artifact on ModelScript.                                                                                           |

---

## 2. Zero-Config `<iframe>` Embed

For Markdown documents, Notion, or environments where custom scripts are restricted, use an `<iframe>` with a compressed `#m=...` permalink hash:

```html
<iframe
  src="https://modelscript.net/embed/editor?view=diagram&theme=dark#m=<compressed-token>"
  width="100%"
  height="500"
  frameborder="0"
  allow="clipboard-write"
>
</iframe>
```

---

## 3. Programmatic JavaScript SDK (`@modelscript/embed`)

For full programmatic control in React, Vue, Svelte, or vanilla TypeScript applications, build or link `@modelscript/embed` from the monorepo (`packages/embed`):

```bash
pnpm --filter @modelscript/embed run build
```

```typescript
import { ModelScriptEmbed } from "@modelscript/embed";

const embed = new ModelScriptEmbed({
  container: "#viewer-container",
  dialect: "modelica",
  view: "diagram",
  anchor: { elementId: "R1" },
  code: `model Example ... end Example;`,
});

// React to user interactions inside the embed
embed.on("ANCHOR_CLICKED", ({ anchor }) => {
  console.log("User focused element:", anchor.elementId);
});

// Update model code or trigger simulation dynamically
embed.setCode(`model Updated ... end Updated;`);
embed.triggerSimulate({ stopTime: 10.0 });
```

---

## 4. React Component SDK (`@modelscript/react`)

For native React applications, `@modelscript/react` (`packages/react`) provides first-class components and hooks for engineering inspection:

```bash
pnpm --filter @modelscript/react run build
```

```tsx
import { BlackboxInspector, StepResponseTestbench, type BlackboxVariable } from "@modelscript/react";

export function SimulationDashboard({
  fmuBuffer,
  inputs,
  outputs,
}: {
  fmuBuffer: ArrayBuffer;
  inputs: BlackboxVariable[];
  outputs: BlackboxVariable[];
}) {
  return (
    <div className="dashboard-grid">
      {/* Live inspection of FMU variables, inputs, outputs, and C-to-WASM compilation */}
      <BlackboxInspector
        modelName="MotorController"
        format="fmu"
        binaryBuffer={fmuBuffer}
        variables={[...inputs, ...outputs]}
        hasCoSimulation
        onCompiledWasm={(_runner, wasm) => console.log("Compiled WASM bytes:", wasm.byteLength)}
      />

      {/* Dynamic step response testbench with interactive input sliders & step execution */}
      <StepResponseTestbench
        modelName="MotorController"
        inputs={inputs}
        outputs={outputs}
        onStep={async (t, dt, currentInputs) => {
          console.log(`Step at t=${t}, dt=${dt}`, currentInputs);
          return { speed_out: currentInputs["voltage_in"] ?? 0 };
        }}
      />
    </div>
  );
}
```

---

## 5. Accelerated Rehydration (`IndexedDB`)

When loading models that depend on standard libraries (such as the Modelica Standard Library or KerML), `@modelscript/embed` utilizes pre-baked binary symbol tables (`.sym.bin`):

```typescript
import { PackageRehydrationCache } from "@modelscript/embed";

// Retrieves from local IndexedDB in <15ms or streams from CDN on cache miss
const symbolBuffer = await PackageRehydrationCache.loadOrFetch("Modelica", "4.0.0");
```

This bypasses parsing thousands of library classes on every page load, which substantially reduces startup time.

---

## 6. Live Parameter Slider Ribbon

Embeds can be made dynamically interactive without opening full code editors. Pass `controls="parameters"` or append `?controls=parameters` to any embed URL:

```html
<modelscript-viewer
  dialect="modelica"
  view="plot"
  controls="parameters"
  code="model RC
  parameter Real R = 100 \"Resistance\";
  parameter Real C = 1e-4 \"Capacitance\";
  Real v(start=5.0);
equation
  der(v) = -v / (R * C);
end RC;">
</modelscript-viewer>
```

The viewer automatically extracts top-level parameters from the model code, renders sleek glassmorphic range sliders with real-time numeric inputs, and re-executes simulations upon user adjustments with built-in 300ms debouncing.

---

## 7. Universal oEmbed API & Rich Social Cards

ModelScript embeds implement the standard [oEmbed specification](https://oembed.com/) (`GET /api/v1/oembed`), enabling drop-in interactive previews in Notion, Discord, Slack, and WordPress.

### Auto-Discovery

Every ModelScript post (`https://modelscript.net/p/:id`) includes standard auto-discovery `<link>` tags in the HTML header:

```html
<link
  rel="alternate"
  type="application/json+oembed"
  href="https://modelscript.net/api/v1/oembed?url=https%3A%2F%2Fmodelscript.net%2Fp%2F123&format=json"
  title="ModelScript Interactive Model"
/>
```

### Direct oEmbed Query

Clients can query the oEmbed endpoint directly using either a post URL or a ModelScript Editor permalink hash (`#m=...`):

```bash
curl "https://modelscript.net/api/v1/oembed?url=https%3A%2F%2Fmodelscript.net%2F%23m%3DeJy...&maxwidth=800&format=json"
```

Response:

```json
{
  "version": "1.0",
  "type": "rich",
  "provider_name": "ModelScript",
  "provider_url": "https://modelscript.net",
  "title": "Interactive Model Simulation",
  "width": 800,
  "height": 500,
  "html": "<iframe src=\"https://modelscript.net/embed/editor#m=eJy...\" width=\"100%\" height=\"500\" frameborder=\"0\" loading=\"lazy\" allow=\"clipboard-write\" style=\"border-radius:12px;border:1px solid rgba(255,255,255,0.1);max-width:800px;\"></iframe>"
}
```

---

## 8. WebGL Context Management & Mobile Scroll Protection

To guarantee rock-solid stability when multiple 3D CAD or WebGPU viewers exist on the same page:

- **Context Pooling (`CanvasContextPool`):** Restricts active WebGL contexts to 6 on mobile/Safari and 8 on desktop. Inactive canvases automatically sleep and display an ultra-crisp WebP raster snapshot with a glassmorphic `🧊 Click to re-activate 3D` overlay pill.
- **Scroll Hijacking Protection:** Embeds intercept wheel events and require holding `Ctrl` (Windows/Linux) or `⌘` (macOS) to zoom, displaying a non-intrusive badge hint if scrolling is attempted without the key.
- **Mobile Touch Passthrough:** Single-finger dragging vertically passes straight through to scroll the host webpage; two-finger pinch and drag gestures control 3D orbit and dolly zoom.

---

## 9. Programmatic TypeScript & WebAssembly Compiler SDK

Beyond visual UI embedding, you can embed the ModelScript compiler, linear-memory DAE arena, numerical solvers, grammar workbench, and FMI/SSP exchange engines directly inside Node.js services, browser WebWorkers, or custom verification pipelines.

### 9.1 Linear-Memory DAE Construction & Salsa Queries (`@modelscript/runtime`)

Use `DAEBuilder`, `printArenaDAE`, `foldArenaConstants`, `eliminateArenaAliases`, and `QueryEngine` to construct or lower Differential-Algebraic Equation systems in contiguous WebAssembly linear memory without allocating AST wrapper objects:

```typescript
import {
  BinOp,
  Causality,
  DAEBuilder,
  eliminateArenaAliases,
  EqKind,
  foldArenaConstants,
  printArenaDAE,
  UnaryOp,
  Variability,
  VarType,
} from "@modelscript/runtime";

// Allocate a Struct-of-Arrays DAE arena in linear memory
const dae = new DAEBuilder(undefined, "RLCDamper");

// Declare parameters and continuous state variables
dae.addVariable("R", VarType.Real, Variability.Parameter, Causality.Local, 10.0);
dae.addVariable("C", VarType.Real, Variability.Parameter, Causality.Local, 1e-3);
dae.addVariable("v", VarType.Real, Variability.Continuous, Causality.Local, 5.0);

// Emit equation: der(v) = -v / (R * C)
const rExpr = dae.addNameExpr("R");
const cExpr = dae.addNameExpr("C");
const vExpr = dae.addNameExpr("v");
const rcProd = dae.addBinaryExpr(BinOp.Mul, rExpr, cExpr);
const rhs = dae.addUnaryExpr(UnaryOp.Negate, dae.addBinaryExpr(BinOp.Div, vExpr, rcProd));
dae.addEquation(EqKind.Simple, dae.addDerExpr(vExpr), rhs);

// Run arena-level constant folding and alias elimination
foldArenaConstants(dae);
eliminateArenaAliases(dae);

console.log(printArenaDAE(dae));
```

### 9.2 Numerical Integration & Ensemble Sweeps (`@modelscript/simulate`)

Pass any `DAEBuilder` arena directly to `@modelscript/simulate` to run Tarjan Block Lower Triangular (BLT) Pantelides index reduction followed by stiff DAE/ODE integration (`cvode`, `ida`, `radau5`, `rodas4p`, `dopri5`):

```typescript
import { simulateArenaAsync } from "@modelscript/simulate";

const trajectory = await simulateArenaAsync(dae, {
  tStart: 0.0,
  tStop: 0.1,
  interval: 0.001,
  solver: "rodas4p",
  tolerance: 1e-6,
});

console.log("Final capacitor voltage v(0.1):", trajectory.series["v"]?.at(-1));
```

### 9.3 Custom Language Grammars & Static Lints (`@modelscript/dsl`)

Author custom engineering DSLs with `language()`, compile native `.wasm` GLR parsers via `buildParser`, and attach zero-allocation linear CST lint rules (`CompilerLint`):

```typescript
import { type CodeGraph, type CompilerLint, field, language, repeat, seq, token, type u32 } from "@modelscript/dsl";

export const thermalNetlistLints: Record<string, CompilerLint> = {
  nonPositiveConductance: {
    nodes: ["conductance_decl"],
    severity: "error",
    code: 8901,
    message: (target) => `Thermal conductance '${target.text}' must be strictly positive.`,
    query: (db: CodeGraph, node: u32) => {
      const valText = db.ast.fieldText(node, "value");
      if (Number(valText) <= 0) {
        db.diagnostic(node);
      }
    },
  },
};

export default language({
  name: "thermal_netlist",
  extensions: [".tnet"],
  rules: {
    source_file: ($) => repeat($.conductance_decl),
    conductance_decl: ($) => seq("G", field("name", $.ident), "=", field("value", $.number), ";"),
    ident: () => token(/[a-zA-Z_][a-zA-Z0-9_]*/),
    number: () => token(/-?[0-9]+(\.[0-9]+)?/),
  },
  lints: thermalNetlistLints,
});
```

### 9.4 FMI 2.0 / 3.0 FMU Packaging & SSP Co-Simulation (`@modelscript/exchange`)

Export flattened `DAEBuilder` models to portable FMI 2.0/3.0 Functional Mock-up Units (`.fmu` ZIP archives with C99 and WebAssembly sources) or orchestrate multi-FMU System Structure and Parameterization (`.ssp`) graphs:

```typescript
import { buildFmuArchive, type FmuOptions, generateFmu } from "@modelscript/exchange/fmu";

const options: FmuOptions = {
  modelIdentifier: "RLCDamper",
  fmuType: { modelExchange: true, coSimulation: true },
};

// Generate FMI modelDescription.xml metadata synchronously
const fmuResult = generateFmu(dae, options);

// Package a complete FMI 2.0 / 3.0 .fmu ZIP archive synchronously
const { archive, files } = buildFmuArchive(dae, {
  ...options,
  fmiVersion: "3",
  includeSources: true,
  includeWasm: true,
});
```
