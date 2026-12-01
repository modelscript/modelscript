// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, grammar } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("Declarative 2D Diagram DSL Schema", () => {
  it("should allow declaring rich diagram configuration on grammar definition", () => {
    const testGrammar = grammar({
      name: "CircuitFlow",
      rules: {
        Root: ($) => $.Block,
        Block: ($) => "block",
        Wire: ($) => "wire",
        Port: ($) => "port",
      },
      diagram: {
        projections: {
          Schematic: {
            label: "Schematic Diagram",
            defaultLayout: "manual",
          },
          ComponentView: {
            label: "Internal Block Diagram",
            defaultLayout: "dagre",
          },
        },
        entities: {
          Block: {
            label: "Block",
            shape: "rect",
            style: {
              fill: "#e3f2fd",
              stroke: "#1565c0",
              strokeWidth: 2,
              rx: 4,
              ry: 4,
            },
            spatial: {
              annotationField: "Block",
              schema: "modelica",
              invertY: true,
            },
            ports: {
              group: "auto",
              style: { fill: "#43a047", stroke: "#ffffff", size: 6 },
            },
            compartments: [
              {
                header: "parameters",
                query: "Block",
                itemLabel: () => "R = 100",
              },
            ],
          },
        },
        connections: {
          Wire: {
            source: "Wire",
            target: "Wire",
            sourcePort: "Port",
            targetPort: "Port",
            style: {
              router: "manhattan",
              connector: "jumpover",
              stroke: "#0d47a1",
              strokeWidth: 2,
            },
          },
        },
        mutations: {
          createEdge: (src, tgt) => `wire ${src} -> ${tgt};\n`,
          createNode: (type, name, x, y) => `${type} ${name} @pos(${x}, ${y});\n`,
        },
      },
    });

    assert.strictEqual(testGrammar.name, "CircuitFlow");
    assert.ok(testGrammar.diagram !== undefined);
    assert.strictEqual(testGrammar.diagram?.projections?.Schematic.label, "Schematic Diagram");
    assert.strictEqual(testGrammar.diagram?.entities?.Block?.shape, "rect");
    assert.strictEqual(testGrammar.diagram?.entities?.Block?.spatial?.schema, "modelica");
    assert.strictEqual(testGrammar.diagram?.connections?.Wire?.style?.connector, "jumpover");
    assert.strictEqual(testGrammar.diagram?.mutations?.createEdge?.("A.p", "B.n"), "wire A.p -> B.n;\n");
  });

  it("should support SysML2 viewpoints, Modelica property value bindings, and DynamicSelect animation channels", () => {
    const cyberPhysicalGrammar = grammar({
      name: "CyberPhysicalSystem",
      rules: {
        Root: ($) => $.Component,
        Component: ($) => "component",
        Connection: ($) => "connection",
      },
      diagram: {
        // 1. SysML2 Views & Viewpoints
        projections: {
          StructuralView: {
            label: "Structural Hierarchy (BDD)",
            perspective: "StructuralViewpoint",
            expose: ["VehiclePkg::*"],
            filter: (db, node) => db.ast.getType(node) === 1,
            defaultLayout: "dagre",
          },
          InternalInterconnectView: {
            label: "Internal Block Diagram (IBD)",
            perspective: "InterconnectionViewpoint",
            expose: ["VehiclePkg::Powertrain::*"],
            filter: (db, node) => db.ast.getType(node) === 1,
            defaultLayout: "manual",
          },
          AnimationView: {
            label: "Simulation Animation (Live 60 FPS)",
            perspective: "DynamicBehaviorViewpoint",
            defaultLayout: "manual",
          },
        },

        // 2. Nodes with Modelica Parameter Bindings and DynamicSelect Animation Channels
        entities: {
          Component: {
            label: "%name",
            stereotype: "«part»",
            shape: "rect",

            // Parameter macro expansion & property value bindings
            propertyBindings: {
              label: "%name: %R Ω",
              tooltip: "Component: %name (%class)\nValue: %R",
              fillColor: "%customColor",
            },

            // DynamicSelect Simulation Animation Channels
            dynamics: {
              selectFunction: "DynamicSelect",
              channels: [
                {
                  attribute: "rotation",
                  signal: "phi", // Live simulation variable: shaft rotation angle
                  transform: (db, node, angle) => (angle * 180) / Math.PI,
                },
                {
                  attribute: "fill",
                  signal: "active", // Live state variable: boolean / integer state
                  transform: (db, node, active) => (active > 0.5 ? "#22c55e" : "#ef4444"),
                },
                {
                  attribute: "extent",
                  signal: "liquidLevel", // Live variable: tank level animation
                  transform: (db, node, level) => [
                    [0, 0],
                    [100, Math.max(0, Math.min(100, level))],
                  ],
                },
                {
                  attribute: "text",
                  signal: "voltage", // Live readout display
                  transform: (db, node, v) => `${v.toFixed(2)} V`,
                },
              ],
            },
          },
        },

        // 3. Edges with flow animation channels
        connections: {
          Connection: {
            source: "Component",
            target: "Component",
            style: {
              router: "manhattan",
              connector: "jumpover",
            },
            dynamics: {
              channels: [
                {
                  attribute: "stroke",
                  signal: "current",
                  transform: (db, edge, current) => (Math.abs(current) > 0.01 ? "#3b82f6" : "#9ca3af"),
                },
              ],
            },
          },
        },
      },
    });

    const d = cyberPhysicalGrammar.diagram;
    assert.ok(d !== undefined);

    // Verify SysML2 Views & Viewpoints
    assert.strictEqual(d?.projections?.StructuralView.perspective, "StructuralViewpoint");
    assert.deepStrictEqual(d?.projections?.StructuralView.expose, ["VehiclePkg::*"]);
    assert.strictEqual(d?.projections?.InternalInterconnectView.defaultLayout, "manual");

    // Verify Modelica Property Bindings
    const compNode = d?.entities?.Component;
    assert.strictEqual(compNode?.propertyBindings?.label, "%name: %R Ω");
    assert.ok(compNode?.propertyBindings?.tooltip?.includes("%name (%class)"));

    // Verify DynamicSelect Animation Channels
    const anim = compNode?.dynamics;
    assert.strictEqual(anim?.selectFunction, "DynamicSelect");
    assert.strictEqual(anim?.channels?.length, 4);

    const rotChannel = anim?.channels?.find((c) => c.attribute === "rotation");
    assert.strictEqual(rotChannel?.signal, "phi");
    const rotVal = rotChannel?.transform?.({} as any, 0, Math.PI) as number;
    assert.ok(Math.abs(rotVal - 180) < 1e-4);

    const fillChannel = anim?.channels?.find((c) => c.attribute === "fill");
    assert.strictEqual(fillChannel?.signal, "active");
    assert.strictEqual(fillChannel?.transform?.({} as any, 0, 1.0), "#22c55e");
    assert.strictEqual(fillChannel?.transform?.({} as any, 0, 0.0), "#ef4444");

    const textChannel = anim?.channels?.find((c) => c.attribute === "text");
    assert.strictEqual(textChannel?.signal, "voltage");
    assert.strictEqual(textChannel?.transform?.({} as any, 0, 12.3456), "12.35 V");

    const edgeAnim = d?.connections?.Connection?.dynamics;
    assert.strictEqual(edgeAnim?.channels?.[0].signal, "current");
    assert.strictEqual(edgeAnim?.channels?.[0].transform?.({} as any, 0, 1.5), "#3b82f6");
    assert.strictEqual(edgeAnim?.channels?.[0].transform?.({} as any, 0, 0.0), "#9ca3af");
  });

  it("should support dynamic in-model view discovery, graphic item annotations, and DynamicSelect AST evaluation", () => {
    const dynamicModelLang = grammar({
      name: "DynamicPolyglot",
      rules: {
        Root: ($) => choice($.ViewUsage, $.ClassDef),
        ViewUsage: ($) => "view",
        ViewpointDef: ($) => "viewpoint",
        ClassDef: ($) => "class",
      },
      diagram: {
        // 1. Dynamic In-Model View & Viewpoint Discovery (SysML2)
        inModelProjections: {
          rule: "ViewUsage",
          perspectiveRule: "ViewpointDef",
          nameField: "name",
          perspectiveField: "viewpoint",
          exposeField: "expose",
          filterField: "filter",
          evaluateFilter: () => true,
          evaluateExpose: () => ({ hasNext: () => false, next: () => 0, release: () => {} }),
        },

        // 2. Dynamic In-Model Graphic Annotations (Modelica Icon & Diagram)
        annotations: {
          annotationField: "annotationClause",
          iconSection: "Icon",
          diagramSection: "Diagram",
          primitives: {
            Rectangle: { extent: "extent", fill: "fillColor", stroke: "lineColor", radius: "radius" },
            Ellipse: { extent: "extent", fill: "fillColor", stroke: "lineColor" },
            Line: { points: "points", stroke: "color", thickness: "thickness" },
            Text: { extent: "extent", textString: "textString", color: "lineColor" },
          },
          resolveTemplate: (db, template) => template.replace("%name", "Resistor1"),
        },

        // 3. Dynamic In-Model DynamicSelect Evaluation
        dynamics: {
          selectFunction: "DynamicSelect",
          extractDynamicSelect: () => ({ staticExpr: 10, dynamicExpr: 20 }),
          evaluateDynamic: (db, exprNode, getState) => (getState("temp") > 100 ? "#ff0000" : "#00ff00"),
        },
      },
    });

    const d = dynamicModelLang.diagram;
    assert.ok(d?.inModelProjections !== undefined);
    assert.strictEqual(d?.inModelProjections?.rule, "ViewUsage");
    assert.strictEqual(d?.inModelProjections?.nameField, "name");

    assert.ok(d?.annotations !== undefined);
    assert.strictEqual(d?.annotations?.iconSection, "Icon");
    assert.strictEqual(d?.annotations?.primitives?.Rectangle?.extent, "extent");
    assert.strictEqual(d?.annotations?.resolveTemplate?.({} as any, "%name", 1), "Resistor1");

    assert.ok(d?.dynamics !== undefined);
    assert.strictEqual(d?.dynamics?.selectFunction, "DynamicSelect");
    assert.strictEqual(
      d?.dynamics?.evaluateDynamic?.({} as any, 20, (v) => (v === "temp" ? 150 : 0)),
      "#ff0000",
    );
    assert.strictEqual(
      d?.dynamics?.evaluateDynamic?.({} as any, 20, (v) => (v === "temp" ? 50 : 0)),
      "#00ff00",
    );
  });

  it("should support universal in-language expression evaluation without hardcoded functions or signal names", () => {
    const universalLang = grammar({
      name: "UniversalReactiveFlow",
      rules: {
        Root: ($) => choice($.Node, $.Wire),
        Node: ($) => "node",
        Wire: ($) => "wire",
      },
      diagram: {
        // Universal in-language expression evaluator: works identically for static design-time and live simulation
        evaluator: {
          evaluate: (db, exprNode, env) => {
            // Evaluates any in-language AST expression against the environment
            if (exprNode === 101) {
              const temp = env.getNumber("temp");
              return temp > 100 ? "#ef4444" : "#22c55e";
            }
            if (exprNode === 102) {
              const speed = env.getNumber("speed");
              return speed * 1.5;
            }
            return env.get("default");
          },
          splitStaticDynamic: (db, exprNode) => ({ staticNode: exprNode, dynamicNode: exprNode }),
        },

        entities: {
          Node: {
            label: "Node",
            shape: "rect",
            spatial: { autoLayout: "dagre" },
          },
        },
      },
    });

    const d = universalLang.diagram;
    assert.ok(d?.evaluator !== undefined);

    // Design-time environment (static defaults / parameters)
    const staticEnv = {
      get: () => "static",
      getNumber: (k: string) => (k === "temp" ? 25 : 0),
      getString: () => "",
      getBoolean: () => false,
    };
    assert.strictEqual(d?.evaluator?.evaluate?.({} as any, 101, staticEnv), "#22c55e");

    // Simulation runtime environment (live state stream)
    const liveSimEnv = {
      get: () => "live",
      getNumber: (k: string) => (k === "temp" ? 180 : 0),
      getString: () => "",
      getBoolean: () => false,
      time: 4.5,
    };
    assert.strictEqual(d?.evaluator?.evaluate?.({} as any, 101, liveSimEnv), "#ef4444");
  });

  it("should support dynamic node render functions and custom vector glyphs without hardcoded annotation structures", () => {
    const vectorLang = grammar({
      name: "VectorGlyphLang",
      rules: {
        Root: ($) => $.CustomGlyph,
        CustomGlyph: ($) => "glyph",
      },
      diagram: {
        entities: {
          CustomGlyph: {
            // Dynamic render function: constructs vector shapes from AST without any hardcoded annotation requirements
            render: () => [
              { type: "circle", cx: 50, cy: 50, r: 40, style: { fill: "#3b82f6", stroke: "#1d4ed8" } },
              { type: "path", d: "M 30 50 L 70 50 M 50 30 L 50 70", style: { stroke: "#ffffff", strokeWidth: 3 } },
              { type: "text", x: 50, y: 105, text: "Plus Gate", style: { textColor: "#1e293b" } },
            ],
          },
        },
      },
    });

    const d = vectorLang.diagram;
    assert.ok(d?.entities?.CustomGlyph?.render !== undefined);

    const elements = d?.entities?.CustomGlyph?.render?.({} as any, 1, {} as any);
    assert.strictEqual(elements?.length, 3);
    assert.strictEqual(elements?.[0].type, "circle");
    assert.strictEqual((elements?.[0] as any).r, 40);
    assert.strictEqual(elements?.[1].type, "path");
    assert.strictEqual(elements?.[2].type, "text");
    assert.strictEqual((elements?.[2] as any).text, "Plus Gate");
  });

  it("should maintain 100% parity with X6/SVG nested container hierarchy (svg, defs, g, linearGradient)", () => {
    const modelicaStyleLang = grammar({
      name: "ModelicaSchematic",
      rules: {
        Root: ($) => $.Resistor,
        Resistor: ($) => "resistor",
      },
      diagram: {
        entities: {
          Resistor: {
            // Hierarchical SVG container tree matching Modelica Icon markup
            render: () => [
              {
                tagName: "svg",
                attrs: { viewBox: "-100 -100 200 200", overflow: "visible" },
                children: [
                  {
                    tagName: "defs",
                    children: [
                      {
                        tagName: "linearGradient",
                        attrs: { id: "resistorGrad", x1: "0%", y1: "0%", x2: "100%", y2: "0%" },
                        children: [
                          { tagName: "stop", attrs: { offset: "0%", "stop-color": "#e0e7ff" } },
                          { tagName: "stop", attrs: { offset: "100%", "stop-color": "#818cf8" } },
                        ],
                      },
                    ],
                  },
                  {
                    tagName: "g",
                    attrs: { transform: "rotate(0)" },
                    children: [
                      {
                        tagName: "rect",
                        attrs: {
                          x: -70,
                          y: -20,
                          width: 140,
                          height: 40,
                          fill: "url(#resistorGrad)",
                          stroke: "#4338ca",
                          "stroke-width": 2,
                        },
                      },
                      {
                        tagName: "line",
                        attrs: { x1: -100, y1: 0, x2: -70, y2: 0, stroke: "#4338ca", "stroke-width": 2 },
                      },
                      {
                        tagName: "line",
                        attrs: { x1: 70, y1: 0, x2: 100, y2: 0, stroke: "#4338ca", "stroke-width": 2 },
                      },
                      {
                        tagName: "text",
                        textContent: "%name",
                        attrs: { x: 0, y: -30, "text-anchor": "middle", fill: "#1e1b4b" },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    const d = modelicaStyleLang.diagram;
    const rendered = d?.entities?.Resistor?.render?.({} as any, 1, {} as any);
    assert.strictEqual(rendered?.length, 1);

    const svgRoot = rendered?.[0];
    assert.strictEqual(svgRoot?.tagName, "svg");
    assert.strictEqual(svgRoot?.attrs?.viewBox, "-100 -100 200 200");
    assert.strictEqual(svgRoot?.children?.length, 2);

    const defs = svgRoot?.children?.[0];
    assert.strictEqual(defs?.tagName, "defs");
    assert.strictEqual(defs?.children?.[0].tagName, "linearGradient");

    const group = svgRoot?.children?.[1];
    assert.strictEqual(group?.tagName, "g");
    assert.strictEqual(group?.children?.length, 4);
    assert.strictEqual(group?.children?.[0].tagName, "rect");
    assert.strictEqual(group?.children?.[3].textContent, "%name");
  });

  it("should validate SysModel demo DSL diagram configuration with views, nodes, edges, ports, and mutations", () => {
    const sysModelGrammar = grammar({
      name: "SysModel",
      rules: {
        Program: ($) => $.ModelDef,
        ModelDef: ($) => "model",
        Decl: ($) => "decl",
        Equation: ($) => "equation",
      },
      diagram: {
        projections: {
          Schematic: {
            label: "Schematic Diagram",
            defaultLayout: "manual",
          },
          InternalBlockDiagram: {
            label: "Internal Block Diagram (IBD)",
            defaultLayout: "dagre",
          },
        },
        entities: {
          ModelDef: {
            label: "name",
            shape: "subsystem",
            style: {
              fill: "rgba(30, 41, 59, 0.7)",
              stroke: "#38bdf8",
              strokeWidth: 2,
              rx: 8,
              ry: 8,
            },
            spatial: { autoLayout: "dagre" },
          },
          Decl: {
            label: "name",
            stereotype: "«component»",
            shape: "rect",
            style: {
              fill: "#1e293b",
              stroke: "#3b82f6",
              strokeWidth: 2,
              rx: 6,
              ry: 6,
            },
            ports: {
              group: "auto",
              style: { fill: "#38bdf8", stroke: "#ffffff", size: 6 },
            },
            propertyBindings: {
              label: "%name: %type",
              tooltip: "Component: %name (%type)",
            },
            dynamics: {
              selectFunction: "DynamicSelect",
              channels: [
                {
                  attribute: "fill",
                  signal: "active",
                  transform: (_db, _node, active) => (active > 0.5 ? "#22c55e" : "#1e293b"),
                },
              ],
            },
          },
          Equation: {
            shape: "pill",
            style: {
              fill: "rgba(59, 130, 246, 0.1)",
              stroke: "#60a5fa",
              strokeWidth: 1,
            },
          },
        },
        connections: {
          Equation: {
            source: "lhs",
            target: "rhs",
            style: {
              router: "manhattan",
              connector: "jumpover",
              stroke: "#60a5fa",
              strokeWidth: 2,
            },
          },
        },
        mutations: {
          createNode: (type, name, _x, _y) => `  ${type} ${name};\n`,
          createEdge: (src, tgt) => `  ${src} = ${tgt};\n`,
        },
      },
    });

    const d = sysModelGrammar.diagram;
    assert.ok(d !== undefined);
    assert.strictEqual(d?.projections?.Schematic.label, "Schematic Diagram");
    assert.strictEqual(d?.projections?.InternalBlockDiagram.defaultLayout, "dagre");
    assert.strictEqual(d?.entities?.ModelDef?.shape, "subsystem");
    assert.strictEqual(d?.entities?.Decl?.stereotype, "«component»");
    assert.strictEqual(d?.entities?.Decl?.ports?.group, "auto");
    assert.strictEqual(d?.entities?.Decl?.propertyBindings?.label, "%name: %type");
    assert.strictEqual(d?.entities?.Decl?.dynamics?.channels?.[0].transform?.({} as any, 1, 1.0), "#22c55e");
    assert.strictEqual(d?.entities?.Decl?.dynamics?.channels?.[0].transform?.({} as any, 1, 0.0), "#1e293b");
    assert.strictEqual(d?.connections?.Equation?.style?.router, "manhattan");
    assert.strictEqual(d?.connections?.Equation?.style?.connector, "jumpover");
    assert.strictEqual(d?.mutations?.createNode?.("Real", "voltage", 10, 20), "  Real voltage;\n");
    assert.strictEqual(d?.mutations?.createEdge?.("power", "voltage * current"), "  power = voltage * current;\n");
  });
});
