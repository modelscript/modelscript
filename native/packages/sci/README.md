# `@modelscript/sci`

Scientific, simulation, ML/NN, CAD/diagram, knowledge, and engineering domain libraries for native ModelScript.

## Relationship to `@modelscript/std`

`@modelscript/sci` separates domain-specific and scientific computing namespaces from the core/systems standard library (`@modelscript/std`):

- **`@modelscript/std`** — core runtime, memory, text, collections, I/O, networking, crypto, CLI, math primitives, testing, and OS/PAL namespaces.
- **`@modelscript/sci`** — higher-level scientific, numerical, AI/ML, geometry, ontology, interop, and domain-specific engineering namespaces.

Each module under `src/<ns>/index.ms` is currently a thin `export * from "@modelscript/std/<ns>";` re-export facade backed by `@modelscript/std`. All existing `@modelscript/std/*` imports remain intact for backward compatibility.

## Namespaces

| Import Path                          | Re-exported Target                   | Domain                                                                            |
| ------------------------------------ | ------------------------------------ | --------------------------------------------------------------------------------- |
| `@modelscript/sci/domain`            | `@modelscript/std/domain`            | Umbrella barrel combining all engineering domains                                 |
| `@modelscript/sci/domain/power`      | `@modelscript/std/domain/power`      | Power systems (RMS power flow/OPF/modal & EMT/dynamics/protection)                |
| `@modelscript/sci/domain/fluids`     | `@modelscript/std/domain/fluids`     | Fluids, CFD/FVM/LBM, hydraulics, RAN coverage, biochem, EM/FDTD, PBPK             |
| `@modelscript/sci/domain/robotics`   | `@modelscript/std/domain/robotics`   | DC motor DAE plant and Featherstone planar ABA                                    |
| `@modelscript/sci/domain/twin`       | `@modelscript/std/domain/twin`       | Digital twin, UKF/particle filter/HMC, PCE/Sobol UQ, RUL, MOR                     |
| `@modelscript/sci/domain/humanities` | `@modelscript/std/domain/humanities` | Digital humanities & multi-physics co-simulation                                  |
| `@modelscript/sci/cad`               | `@modelscript/std/cad`               | BVH, SDF/CSG, 2D GCS, STEP export/parsing, assembly mates                         |
| `@modelscript/sci/diagram`           | `@modelscript/std/diagram`           | Diagram scene IR, Sugiyama/force layout, orthogonal routing, SVG                  |
| `@modelscript/sci/knowledge`         | `@modelscript/std/knowledge`         | Taxonomy, reasoner, OWL/DL ontology, SHACL, SPARQL/BGP, SWRL, policy, temporal    |
| `@modelscript/sci/ml`                | `@modelscript/std/ml`                | Classical ML metrics, models, preprocessing, tokenization                         |
| `@modelscript/sci/nn`                | `@modelscript/std/nn`                | Neural network activations, layers, losses, optimizers, sampling, transformer ops |
| `@modelscript/sci/tensor`            | `@modelscript/std/tensor`            | Strided N-D tensors, `TensorF32`, lazy `TensorGraph` DAG & AD, transforms         |
| `@modelscript/sci/dae`               | `@modelscript/std/dae`               | SoA DAE engine, Pantelides, BLT/tearing, sparse Jacobian, FMU/HIL codegen         |
| `@modelscript/sci/exchange`          | `@modelscript/std/exchange`          | FMI master co-simulation, SSP archives, Gmsh/AASX packaging                       |
| `@modelscript/sci/interop`           | `@modelscript/std/interop`           | Polyglot language import adapters, digital thread hypergraph, GD&T stack          |
| `@modelscript/sci/solve`             | `@modelscript/std/solve`             | Unified solver dispatch, octagon/SAT verification helpers, proof certificates     |

## Notes

- Internal leaf submodules (e.g., `@modelscript/std/cad/bvh`) are not mirrored individually under `packages/sci/src/`; import the namespace barrels above (e.g., `@modelscript/sci/cad`), or use `@modelscript/std/<ns>/<file>` directly.
- Single-segment bare specifiers (e.g., `cad`) resolve via `@modelscript/std/<spec>` first in `packages/compiler/src/module/package.ms`; always import scientific facades using the scoped `@modelscript/sci/<ns>` path.
