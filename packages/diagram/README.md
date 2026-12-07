# @modelscript/diagram

ModelScript polyglot diagramming and visual schematic engine — AntV X6 interactive graph canvas, headless SVG schematic and icon renderer, declarative `PolyglotDiagramBuilder`, Sugiyama layered auto-layout, Topology-Shape-Metrics (TSM) and Manhattan A\* port routing, specialized domain layouts, perceptual dark-mode color inversion, semantic visual diffing, and real-time multi-user collaboration.

---

## Architecture & Capabilities

### 1. `PolyglotDiagramBuilder` (`@modelscript/diagram/builder`)

- **Language-Agnostic Graph Construction (`src/polyglot-diagram-builder.ts`)**: Reads any language's `SymbolIndex` and declarative `GraphicsConfig` (`node`, `edge`, `group`, `port-owner`, `compartment`, `port`) to produce AntV X6 cells or standalone SVG diagrams without language-specific glue code.
- **Modelica Graphical Annotations (`src/svg-renderer.ts`, `src/glyphs.ts`)**: Full coordinate-system interpreter for Modelica `Placement` (`transformation`, `iconTransformation`, `origin`, `extent`, `rotation`) and `Icon`/`Diagram` graphical primitives (`Line`, `Polygon`, `Rectangle`, `Ellipse`, `Text`, `Bitmap`, linear/radial gradients, and arrow markers).
- **Solder Dots & Junction Synthesis (`src/solder-dots.ts`)**: Automatically detects multi-branch wire T-junctions across orthogonal edge segments and synthesizes schematic junction nodes (`computeSolderDots`).

### 2. Auto-Layout & Obstacle-Avoiding Connector Routing

- **Sugiyama Layered & Incremental Layout (`@antv/layout`, `src/incremental-layout.ts`)**: Hierarchical Dagre/Sugiyama node placement that preserves existing user-authored `Placement` coordinates while automatically positioning newly added or unplaced components.
- **Topology-Shape-Metrics (TSM) Orthogonal Layout (`src/tsm-layout.ts`)**: Planarization, orthogonalization (Tamassia bend minimization), and compaction for dense physical schematics.
- **Manhattan A\* Port Router & ILP Port Assignment (`src/port-router.ts`, `src/port-ilp-solver.ts`)**:
  - `portOrthogonalRouter` (`port-orthogonal-astar`): Obstacle-avoiding orthogonal Manhattan A\* pathfinder with bend penalties, port normal exit stubs, collinear simplification (`simplifyCollinearPoints`), and edge-drag segment regularization (`regularizeOrthogonalPolyline`).
  - Connectors: `jumpover` (arc bridges at wire crossings), `fillet` (rounded orthogonal corners), and `smooth` / `bezier`.
  - `port-ilp-solver.ts`: Integer Linear Programming (ILP) port ordering and side assignment to minimize wire crossings before routing.

### 3. Specialized Multi-Domain Layouts

- **SysML v2 Diagrams**: Block Definition Diagrams (**BDD**), Internal Block Diagrams (**IBD**) with nested directional flow ports and conjugated port badges, **State Machine** diagrams, **Activity** diagrams, **Sequence** lifelines (`src/sequence-layout.ts`, `applySequenceLayout`), and **Swimlane** partition layouts (`src/swimlane-layout.ts`, `applySwimlaneLayout`).
- **Fault Tree Analysis (`src/fault-tree.ts`, `@modelscript/diagram/fault-tree`)**: IEC 61025 Fault Tree gate symbols (`AND`, `OR`, `XOR`, `VOTING k-out-of-n`, `INHIBIT`, `PRIORITY_AND`, basic/undeveloped/conditioning events), minimal cut-set highlighting, and top-event probability propagation.
- **OWL 2 Ontology Graphs**: Class hierarchy (`SubClassOf`), object property domain/range edges, and inferred axiom dashed overlays.
- **SSP 1.0 System Topology**: Multi-FMU architecture block diagrams with typed causal connectors and parameter mapping badges.
- **PSCAD, PSS/E & PowerFactory Power Grid Diagrams (`src/pscad-diagram-builder.ts`, `src/psse-diagram-builder.ts`, `src/powerfactory-diagram-builder.ts`)**: Electrical power system Single-Line Diagrams (SLD), busbars with voltage/loading/island heatmap coloring modes, multi-winding transformers, transmission lines, breakers, and Inverter-Based Resource (IBR) schematics.
- **Protection Coordination & Generator Capability Charts (`src/tcc-diagram-builder.ts`, `src/rx-diagram-builder.ts`, `src/pq-diagram-builder.ts`)**:
  - `buildTccDiagram`: Log-log Time-Current Characteristic (TCC) relay coordination charts with inverse-time 51/50 curves, fuse envelopes, cable $I^2t$ thermal damage limits, transformer inrush points, and CTI grading margins.
  - `buildRxDiagram`: Complex impedance plane ($R\text{–}X$) diagrams with Zone 1/2/3 mho circles, quadrilateral reach polygons, load encroachment blinders, and fault impedance loci.
  - `buildPqCapabilityDiagram`: Synchronous generator and IBR $P\text{–}Q$ reactive capability curves (armature current, field heating, SSSL, UEL, and operating points).
- **Pipeline, Water & Multiphase Fluid Networks (`src/olga-diagram-builder.ts`, `src/lps-diagram-builder.ts`, `src/water-network-diff.ts`)**: OLGA subsea flowline elevation bathymetry, PipelineStudio continental compressor networks, and spatial EPANET/SWMM water network topological diff overlays (`diffWaterNetworks`, `buildWaterDiffDiagram`).
- **SIMA Offshore Marine Schematics (`src/sima-diagram-builder.ts`)**: Multi-body floater geometry, fairlead attachments, catenary mooring line touchdown profiles, and anchor polar spread layouts.

### 4. Perceptual Dark-Mode Color Inversion

- **Helmlab Perceptual Color Adaptation (`src/color-inversion.ts`)**: Converts hardcoded light-theme Modelica RGB colors into perceptually uniform CIE Lab / Helmlab space, inverting lightness ($L^*$) while preserving hue and chroma so MSL component icons remain high-contrast and legible on dark IDE canvases (`#1e1e1e`) and blueprint themes.

### 5. Semantic Visual Diff Bundles (`@modelscript/diagram/visual-diff`)

- **Structural & Hydraulic Graph Diffing (`src/visual-diff-graph.ts`, `src/visual-diff-renderer.ts`, `src/water-network-diff.ts`)**: Computes semantic additions, deletions, parameter modifications, pipe resizing, pressure deltas, and re-routed connections between two model revisions (`added` in green, `removed` in red, `modified` in amber).
- **Standalone HTML Diff Bundles (`src/html-diff-bundle.ts`, `@modelscript/diagram/html-diff-bundle`)**: Generates self-contained, interactive dark-mode HTML visual pull-request review bundles with synchronized pan/zoom, side-by-side or overlay modes, and property inspection tables.

### 6. Real-Time Collaboration & Live Telemetry Animation

- **`CollabManager` & Presence Overlay (`src/collab-manager.ts`, `src/collab-overlay.ts`)**: Synchronizes multi-user remote cursors, viewport bounding boxes, component selection locks, and CRDT/OT diagram actions in real time.
- **Live Simulation Telemetry (`src/telemetry.ts`, `src/interactive.ts`)**: `animateCells` binds live simulation streams to schematic nodes and edges—animating wire flow particles, thermal/voltage colormaps, gauge needles, and interactive slider/toggle writeback controls (`defaultInteractiveStateManager`).

---

## Subpath Exports

| Subpath                                          | Module                                        | Description                                                                                     |
| :----------------------------------------------- | :-------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| `@modelscript/diagram`                           | `src/index.ts`                                | Interactive AntV X6 graph controller, drag-and-drop placement, and bidirectional code writeback |
| `@modelscript/diagram/builder`                   | `src/polyglot-diagram-builder.ts`             | Language-agnostic `PolyglotDiagramBuilder` and `GraphicsConfig` types                           |
| `@modelscript/diagram/polyglot-diagram-builders` | `src/polyglot-diagram-builder.ts`             | Consolidated polyglot diagram builder exports across all 106 languages                          |
| `@modelscript/diagram/svg`                       | `src/svg-renderer.ts`                         | Headless SVG schematic and Modelica icon renderer                                               |
| `@modelscript/diagram/browser`                   | `dist/diagram.browser.js`                     | Pre-bundled browser webview bundle for VS Code and web hosts                                    |
| `@modelscript/diagram/port-router`               | `src/port-router.ts`                          | Obstacle-avoiding Manhattan A\* router, jumpovers, and fillets                                  |
| `@modelscript/diagram/fault-tree`                | `src/fault-tree.ts`                           | IEC 61025 Fault Tree layout and gate renderers                                                  |
| `@modelscript/diagram/sequence-layout`           | `src/sequence-layout.ts`                      | Lifeline and message ordering layout for sequence diagrams                                      |
| `@modelscript/diagram/swimlane-layout`           | `src/swimlane-layout.ts`                      | Partitioned swimlane layout for activity workflows                                              |
| `@modelscript/diagram/visual-diff`               | `src/visual-diff-graph.ts`                    | Semantic diagram diff engine (`VisualDiffGraph`)                                                |
| `@modelscript/diagram/visual-diff-renderer`      | `src/visual-diff-renderer.ts`                 | Visual diff SVG/canvas renderer                                                                 |
| `@modelscript/diagram/html-diff-bundle`          | `src/html-diff-bundle.ts`                     | Self-contained interactive HTML visual diff generator                                           |
| `@modelscript/diagram/water-network-diff`        | `src/water-network-diff.ts`                   | Spatial EPANET/SWMM water network diff engine and diagram builder                               |
| `@modelscript/diagram/protocol`                  | `src/protocol.ts`                             | Typed RPC message protocol between IDE host and diagram webviews                                |
| `@modelscript/diagram/properties`                | `src/properties/`                             | Schematic property inspector schema, evaluator, and validator                                   |
| `@modelscript/diagram/action-dispatch`           | `src/action-dispatch.ts`                      | Command & action dispatcher for interactive diagram edits                                       |
| `@modelscript/diagram/glyphs`                    | `src/glyphs.ts`                               | Reusable schematic glyph primitives and icon paths                                              |
| `@modelscript/diagram/layout-storage`            | `src/layout-storage.ts`                       | Persistent layout coordinate storage helpers                                                    |
| `@modelscript/diagram/solder-dots`               | `src/solder-dots.ts`                          | Orthogonal wire T-junction solder-dot synthesis                                                 |
| `@modelscript/diagram/telemetry`                 | `src/telemetry.ts`                            | Live simulation telemetry animation bindings for cells                                          |
| `@modelscript/diagram/affine-matrix`             | `src/affine-matrix.ts`                        | 2D affine transform utilities for Modelica `Placement`                                          |
| `@modelscript/diagram/spinner`                   | `src/spinner.ts`                              | Loading/busy overlay primitives for diagram canvases                                            |
| `@modelscript/diagram/code-thumbnail-builder`    | `src/code-thumbnail-builder.ts`               | Compact code/schematic thumbnail SVG generator                                                  |
| `@modelscript/diagram/synthesis`                 | `src/synthesis/diagram-synthesis.ts`          | URI validation, Modelica `.mo` parsing, and polyglot schematic diagram synthesis                |
| `@modelscript/diagram/modelica-renderer`         | `src/rendering/modelica-artifact-renderer.ts` | 4-stage Modelica artifact SVG thumbnail renderer (Diagram, Icon, Simulation, Code)              |

Specialized scientific visualization subpath exports are also available: `./reaction-coordinate`, `./molecular`, `./climate-raster`, `./segy-trace`, `./crystallography`, `./plasma-fusion`, `./fits-astro`, `./accelerator-lattice`, `./hep-event`, `./quantum-chemistry`, `./neural-spike`, `./optical-bench`, `./nmodl`, and `./pk`.

---

## Programmatic Usage

```typescript
import { adaptColorForDarkMode, computeOrthogonalRoute, computeSolderDots } from "@modelscript/diagram";
import { PolyglotDiagramBuilder } from "@modelscript/diagram/builder";

// 1. Route an obstacle-avoiding orthogonal Manhattan A* wire between two ports
const route = computeOrthogonalRoute({ x: 100, y: 120 }, { x: 340, y: 260 }, [
  { x: 180, y: 100, width: 80, height: 120 },
]);

// 2. Synthesize T-junction solder dots and adapt schematic colors for dark mode
const dots = computeSolderDots([{ id: "e1", points: route }]);
const darkStroke = adaptColorForDarkMode("#0000ff");
```

---

## Scripts

```bash
# Compile TypeScript and bundle browser webview script (dist/diagram.browser.js)
pnpm --filter @modelscript/diagram run build

# Run unit tests (layout, port routing, SVG rendering, visual diff, color inversion)
pnpm --filter @modelscript/diagram run test

# Typecheck, lint, and clean
pnpm --filter @modelscript/diagram run typecheck
pnpm --filter @modelscript/diagram run lint
pnpm --filter @modelscript/diagram run clean
```
