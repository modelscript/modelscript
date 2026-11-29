// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/scad — Full LSP Provider Suite:
 * - Hover documentation (`getScadHover`)
 * - Code completions (`getScadCompletions`)
 * - Signature help (`getScadSignatureHelp`)
 * - Document formatting (`formatScadDocument`)
 * - QuickFix code actions (`getScadCodeActions`)
 * - Semantic tokens (`computeScadSemanticTokensData`)
 */

// ── Shared Types & Built-in Catalog ──────────────────────────────────────────

export interface ScadLspRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface ScadHoverResult {
  contents: { kind: "markdown"; value: string };
  range: ScadLspRange;
}

export interface ScadCompletionItem {
  label: string;
  kind: number;
  detail?: string;
  documentation?: string | { kind: "markdown"; value: string };
  insertText?: string;
  insertTextFormat?: 1 | 2;
  filterText?: string;
  sortText?: string;
}

export interface ScadSignatureHelp {
  signatures: Array<{
    label: string;
    documentation?: string | { kind: "markdown"; value: string };
    parameters: Array<{ label: string; documentation?: string }>;
  }>;
  activeSignature: number;
  activeParameter: number;
}

export interface ScadCodeAction {
  title: string;
  kind: "quickfix";
  diagnostics?: unknown[];
  isPreferred?: boolean;
  edit: {
    changes: Record<string, Array<{ range: ScadLspRange; newText: string }>>;
  };
}

export interface ScadScannedDeclaration {
  kind: "module" | "function" | "variable";
  name: string;
  params?: Array<{ name: string; defaultValue?: string }>;
  detail: string;
  startOffset: number;
  endOffset: number;
}

interface ScadBuiltinDoc {
  name: string;
  category: "primitive" | "transform" | "boolean" | "extrude" | "function" | "special_var" | "utility";
  signature: string;
  description: string;
  parameters: Array<{ name: string; doc: string }>;
  snippet: string;
}

const SCAD_BUILTINS: Record<string, ScadBuiltinDoc> = {
  // ── 3D & 2D Primitives ──
  cube: {
    name: "cube",
    category: "primitive",
    signature: "cube(size = [1, 1, 1], center = false)",
    description: "Creates a 3D box/cube at the origin with side length `size` (scalar or `[x, y, z]` vector).",
    parameters: [
      { name: "size", doc: "Single side length or `[x, y, z]` dimensions vector." },
      { name: "center", doc: "If `true`, centers the cube on `[0, 0, 0]`; if `false`, places corner at origin." },
    ],
    snippet: "cube([${1:10}, ${2:10}, ${3:10}], center = ${4:false});",
  },
  sphere: {
    name: "sphere",
    category: "primitive",
    signature: "sphere(r = 1, d = undef, $fa, $fs, $fn)",
    description: "Creates a 3D sphere centered at the origin with radius `r` or diameter `d`.",
    parameters: [
      { name: "r", doc: "Radius of the sphere." },
      { name: "d", doc: "Diameter of the sphere (alternative to `r`)." },
      { name: "$fn", doc: "Number of mesh fragments around the circumference." },
    ],
    snippet: "sphere(r = ${1:10}, $fn = ${2:32});",
  },
  cylinder: {
    name: "cylinder",
    category: "primitive",
    signature: "cylinder(h = 1, r1 = 1, r2 = 1, r = undef, d = undef, d1 = undef, d2 = undef, center = false, $fn)",
    description: "Creates a cylinder or truncated cone centered about the Z axis.",
    parameters: [
      { name: "h", doc: "Height of the cylinder along the Z axis." },
      { name: "r", doc: "Uniform radius (overrides `r1`/`r2`)." },
      { name: "r1", doc: "Bottom radius at `z = 0`." },
      { name: "r2", doc: "Top radius at `z = h`." },
      { name: "center", doc: "If `true`, centers vertically around `z = 0`." },
    ],
    snippet: "cylinder(h = ${1:20}, r = ${2:10}, center = ${3:false}, $fn = ${4:32});",
  },
  polyhedron: {
    name: "polyhedron",
    category: "primitive",
    signature: "polyhedron(points = [], faces = [], convexity = 1)",
    description: "Creates an arbitrary 3D solid from a list of 3D vertex `points` and indexed polygonal `faces`.",
    parameters: [
      { name: "points", doc: "List of `[x, y, z]` 3D vertex coordinates." },
      { name: "faces", doc: "List of vertex index arrays defining outward-facing faces." },
      { name: "convexity", doc: "Maximum number of surface intersections for preview rendering." },
    ],
    snippet:
      "polyhedron(points = [${1:[0,0,0], [10,0,0], [0,10,0], [0,0,10]}], faces = [${2:[0,2,1], [0,1,3], [1,2,3], [2,0,3]}]);",
  },
  circle: {
    name: "circle",
    category: "primitive",
    signature: "circle(r = 1, d = undef, $fa, $fs, $fn)",
    description: "Creates a 2D circle in the XY plane centered at the origin.",
    parameters: [
      { name: "r", doc: "Circle radius." },
      { name: "d", doc: "Circle diameter (alternative to `r`)." },
      { name: "$fn", doc: "Number of polygon segments." },
    ],
    snippet: "circle(r = ${1:10}, $fn = ${2:32});",
  },
  square: {
    name: "square",
    category: "primitive",
    signature: "square(size = [1, 1], center = false)",
    description: "Creates a 2D square or rectangle in the XY plane.",
    parameters: [
      { name: "size", doc: "Single side length or `[x, y]` dimensions vector." },
      { name: "center", doc: "If `true`, centers the rectangle at `[0, 0]`." },
    ],
    snippet: "square([${1:10}, ${2:10}], center = ${3:false});",
  },
  polygon: {
    name: "polygon",
    category: "primitive",
    signature: "polygon(points = [], paths = undef, convexity = 1)",
    description: "Creates a 2D polygon in the XY plane from a list of `[x, y]` vertices and optional `paths`.",
    parameters: [
      { name: "points", doc: "List of `[x, y]` 2D vertex coordinates." },
      { name: "paths", doc: "Optional index loops defining outer boundary and holes." },
      { name: "convexity", doc: "Preview convexity hint." },
    ],
    snippet: "polygon(points = [${1:[0,0], [10,0], [5,10]}]);",
  },
  text: {
    name: "text",
    category: "primitive",
    signature:
      'text(text = "", size = 10, font = "", halign = "left", valign = "baseline", spacing = 1, direction = "ltr")',
    description: "Creates 2D vector stroke glyph geometry from a text string for extrusion or engraving.",
    parameters: [
      { name: "text", doc: "String to render as 2D vector glyphs." },
      { name: "size", doc: "Approximate ascent height of uppercase characters." },
      { name: "font", doc: "Optional font family / style name." },
      { name: "halign", doc: 'Horizontal alignment: `"left"`, `"center"`, or `"right"`.' },
      { name: "valign", doc: 'Vertical alignment: `"baseline"`, `"bottom"`, `"center"`, or `"top"`.' },
      { name: "spacing", doc: "Character advance spacing multiplier (default `1`)." },
      { name: "direction", doc: 'Text layout direction: `"ltr"`, `"rtl"`, `"ttb"`, or `"btt"`.' },
    ],
    snippet: 'text("${1:Label}", size = ${2:10}, halign = "${3:center}", valign = "${4:center}");',
  },
  torus: {
    name: "torus",
    category: "primitive",
    signature: "torus(R = 10, r = 2)",
    description: "ModelScript SCAD extension creating a 3D torus around the Z axis.",
    parameters: [
      { name: "R", doc: "Major radius from origin to tube centerline." },
      { name: "r", doc: "Minor tube cross-section radius." },
    ],
    snippet: "torus(R = ${1:10}, r = ${2:2});",
  },

  // ── Extrusions & 2D/3D Conversions ──
  linear_extrude: {
    name: "linear_extrude",
    category: "extrude",
    signature: "linear_extrude(height = 10, center = false, convexity = 10, twist = 0, slices = undef, scale = 1.0)",
    description:
      "Extrudes 2D child geometry along the Z axis into a 3D solid with optional helical `twist` and taper `scale`.",
    parameters: [
      { name: "height", doc: "Extrusion height along +Z (must be > 0)." },
      { name: "center", doc: "If `true`, spans `[-height/2, +height/2]` along Z." },
      { name: "twist", doc: "Rotation angle in degrees twisted over `height`." },
      { name: "scale", doc: "Scale factor applied at the top face relative to the base." },
      { name: "slices", doc: "Number of vertical subdivisions for twisted extrusions." },
    ],
    snippet: "linear_extrude(height = ${1:10}, center = ${2:false}) {\n  $0\n}",
  },
  rotate_extrude: {
    name: "rotate_extrude",
    category: "extrude",
    signature: "rotate_extrude(angle = 360, convexity = 2, $fa, $fs, $fn)",
    description: "Revolves 2D child geometry (located in `x >= 0`) around the Z axis to form a 3D body of revolution.",
    parameters: [
      { name: "angle", doc: "Sweep angle in degrees (default `360`)." },
      { name: "convexity", doc: "Preview convexity hint." },
      { name: "$fn", doc: "Number of angular revolution segments." },
    ],
    snippet: "rotate_extrude(angle = ${1:360}, $fn = ${2:48}) {\n  $0\n}",
  },
  offset: {
    name: "offset",
    category: "extrude",
    signature: "offset(r = undef, delta = undef, chamfer = false)",
    description: "Expands or insets 2D polygons outward/inward by radius `r` (rounded) or `delta` (mitered).",
    parameters: [
      { name: "r", doc: "Rounded offset radius (positive expands, negative shrinks)." },
      { name: "delta", doc: "Linear/mitered offset distance." },
      { name: "chamfer", doc: "When using `delta`, chamfers outer corners if `true`." },
    ],
    snippet: "offset(r = ${1:2}) {\n  $0\n}",
  },
  projection: {
    name: "projection",
    category: "extrude",
    signature: "projection(cut = false)",
    description:
      "Projects 3D child geometry onto the `z = 0` XY plane. When `cut = true`, computes the exact cross-section slice at `z = 0`; when `cut = false`, projects the full 3D silhouette onto XY.",
    parameters: [
      {
        name: "cut",
        doc: "If `true`, intersects triangles crossing `z = 0`; if `false`, projects all vertices to XY.",
      },
    ],
    snippet: "projection(cut = ${1:false}) {\n  $0\n}",
  },

  // ── Transformations ──
  translate: {
    name: "translate",
    category: "transform",
    signature: "translate(v = [0, 0, 0])",
    description: "Translates (moves) child geometry along the `[x, y, z]` vector `v`.",
    parameters: [{ name: "v", doc: "Translation vector `[x, y, z]` (or `[x, y]` for 2D)." }],
    snippet: "translate([${1:0}, ${2:0}, ${3:0}]) {\n  $0\n}",
  },
  rotate: {
    name: "rotate",
    category: "transform",
    signature: "rotate(a = 0, v = [0, 0, 1])",
    description:
      "Rotates child geometry by Euler angles `[rx, ry, rz]` in degrees, or by scalar angle `a` around axis `v`.",
    parameters: [
      { name: "a", doc: "Euler angle vector `[rx, ry, rz]` or scalar angle in degrees." },
      { name: "v", doc: "Rotation axis `[x, y, z]` when `a` is a scalar angle." },
    ],
    snippet: "rotate([${1:0}, ${2:0}, ${3:90}]) {\n  $0\n}",
  },
  scale: {
    name: "scale",
    category: "transform",
    signature: "scale(v = [1, 1, 1])",
    description: "Scales child geometry along each axis by scalar or `[sx, sy, sz]` vector `v`.",
    parameters: [{ name: "v", doc: "Uniform scale factor or `[sx, sy, sz]` per-axis scale vector." }],
    snippet: "scale([${1:1}, ${2:1}, ${3:1}]) {\n  $0\n}",
  },
  resize: {
    name: "resize",
    category: "transform",
    signature: "resize(newsize = [0, 0, 0], auto = false)",
    description: "Resizes child geometry to match target bounding box dimensions `newsize`.",
    parameters: [
      { name: "newsize", doc: "Target `[x, y, z]` bounding dimensions (`0` preserves axis unless `auto = true`)." },
      { name: "auto", doc: "Proportionally scales zero-specified axes when `true`." },
    ],
    snippet: "resize([${1:20}, ${2:20}, ${3:10}]) {\n  $0\n}",
  },
  mirror: {
    name: "mirror",
    category: "transform",
    signature: "mirror(v = [1, 0, 0])",
    description: "Mirrors child geometry across the plane through the origin with normal vector `v`.",
    parameters: [{ name: "v", doc: "Normal vector `[nx, ny, nz]` of the mirror plane." }],
    snippet: "mirror([${1:1}, ${2:0}, ${3:0}]) {\n  $0\n}",
  },
  multmatrix: {
    name: "multmatrix",
    category: "transform",
    signature: "multmatrix(m)",
    description: "Transforms child geometry by a 4×4 (or 3×4) affine transformation matrix `m`.",
    parameters: [{ name: "m", doc: "4×4 affine matrix as a list of 4 row vectors." }],
    snippet: "multmatrix([[1,0,0,${1:0}],[0,1,0,${2:0}],[0,0,1,${3:0}],[0,0,0,1]]) {\n  $0\n}",
  },
  color: {
    name: "color",
    category: "transform",
    signature: 'color(c = "red", alpha = 1.0)',
    description:
      "Assigns a preview display color (CSS/named string, `#RRGGBB`, or `[r, g, b, a]` in `[0, 1]`) to child geometry.",
    parameters: [
      { name: "c", doc: "Color name string, hex string, or `[r, g, b]` / `[r, g, b, a]` vector." },
      { name: "alpha", doc: "Opacity multiplier in `[0, 1]`." },
    ],
    snippet: 'color("${1:steelblue}", ${2:1.0}) {\n  $0\n}',
  },

  // ── Boolean & Constructive Operations ──
  union: {
    name: "union",
    category: "boolean",
    signature: "union()",
    description: "Creates the CSG boolean union (sum) of all child solids or 2D shapes.",
    parameters: [],
    snippet: "union() {\n  $0\n}",
  },
  difference: {
    name: "difference",
    category: "boolean",
    signature: "difference()",
    description: "Subtracts the second and all subsequent child geometries from the first child geometry.",
    parameters: [],
    snippet: "difference() {\n  $0\n}",
  },
  intersection: {
    name: "intersection",
    category: "boolean",
    signature: "intersection()",
    description: "Computes the CSG boolean intersection (overlapping volume/area) of all child geometries.",
    parameters: [],
    snippet: "intersection() {\n  $0\n}",
  },
  hull: {
    name: "hull",
    category: "boolean",
    signature: "hull()",
    description: "Computes the 3D (or 2D) convex hull enclosing all child geometries.",
    parameters: [],
    snippet: "hull() {\n  $0\n}",
  },
  minkowski: {
    name: "minkowski",
    category: "boolean",
    signature: "minkowski()",
    description: "Computes the Minkowski sum of child geometries (commonly used for rounding/filleting boxes).",
    parameters: [],
    snippet: "minkowski() {\n  $0\n}",
  },

  // ── Utilities & ModelScript Digital-Thread Extensions ──
  tag_port: {
    name: "tag_port",
    category: "utility",
    signature: "tag_port(name, type, normal = [0, 0, 1])",
    description:
      "ModelScript Digital-Thread operator tagging child CAD faces as a named CAE/CFD/Multibody boundary coupling port.",
    parameters: [
      { name: "name", doc: "Unique boundary port identifier." },
      { name: "type", doc: 'Physical patch type (e.g. `"inlet"`, `"outlet"`, `"wall"`, `"fixed_support"`).' },
      { name: "normal", doc: "Optional outward face normal filter `[nx, ny, nz]`." },
    ],
    snippet: 'tag_port("${1:port_name}", "${2:fixed_support}", [${3:0}, ${4:0}, ${5:1}]) {\n  $0\n}',
  },
  fillet: {
    name: "fillet",
    category: "utility",
    signature: ".fillet(r)",
    description: "ModelScript fluent CAD method applying a rounded edge fillet of radius `r` to a solid.",
    parameters: [{ name: "r", doc: "Fillet radius (must be > 0)." }],
    snippet: "fillet(${1:2.0})",
  },
  chamfer: {
    name: "chamfer",
    category: "utility",
    signature: ".chamfer(d)",
    description: "ModelScript fluent CAD method applying a 45° chamfer of distance `d` to a solid's edges.",
    parameters: [{ name: "d", doc: "Chamfer setback distance (must be > 0)." }],
    snippet: "chamfer(${1:1.5})",
  },
  children: {
    name: "children",
    category: "utility",
    signature: "children(index = undef)",
    description: "Instantiates child geometry passed to the enclosing user-defined module.",
    parameters: [{ name: "index", doc: "Optional 0-based child index or range; omits to instantiate all children." }],
    snippet: "children(${1:0});",
  },
  render: {
    name: "render",
    category: "utility",
    signature: "render(convexity = 1)",
    description: "Forces full CSG mesh evaluation and caching of child geometry.",
    parameters: [{ name: "convexity", doc: "Convexity hint for preview." }],
    snippet: "render() {\n  $0\n}",
  },
  surface: {
    name: "surface",
    category: "utility",
    signature: 'surface(file = "", center = false, invert = false, convexity = 1)',
    description: "Generates a 3D heightmap solid from a data or grayscale image file.",
    parameters: [
      { name: "file", doc: "Path to heightmap `.dat` or `.png` file." },
      { name: "center", doc: "Centers the heightmap on X and Y when `true`." },
      { name: "invert", doc: "Inverts height values when `true`." },
    ],
    snippet: 'surface(file = "${1:heightmap.dat}", center = ${2:true});',
  },
  import: {
    name: "import",
    category: "utility",
    signature: 'import(file = "", convexity = 3, layer = "")',
    description: "Imports external 3D (STL, OFF, 3MF) or 2D (DXF, SVG) geometry.",
    parameters: [
      { name: "file", doc: "Path to the external geometry file." },
      { name: "convexity", doc: "Convexity hint for preview." },
      { name: "layer", doc: "Optional layer name for DXF/SVG imports." },
    ],
    snippet: 'import("${1:part.stl}");',
  },
  echo: {
    name: "echo",
    category: "utility",
    signature: "echo(...values)",
    description: "Prints diagnostic values to the OpenSCAD console during evaluation.",
    parameters: [{ name: "values", doc: "One or more expressions or named values to print." }],
    snippet: 'echo(${1:"debug"}, ${2:x});',
  },
  assert: {
    name: "assert",
    category: "utility",
    signature: 'assert(condition, message = "")',
    description: "Verifies a parametric design invariant and halts evaluation if `condition` is false.",
    parameters: [
      { name: "condition", doc: "Boolean expression that must evaluate to `true`." },
      { name: "message", doc: "Optional failure message." },
    ],
    snippet: 'assert(${1:x > 0}, "${2:Dimension must be positive}");',
  },

  // ── Math, Vector, List & String Built-in Functions ──
  sin: {
    name: "sin",
    category: "function",
    signature: "sin(degrees)",
    description: "Returns the sine of an angle given in **degrees**.",
    parameters: [{ name: "degrees", doc: "Angle in degrees." }],
    snippet: "sin(${1:angle})",
  },
  cos: {
    name: "cos",
    category: "function",
    signature: "cos(degrees)",
    description: "Returns the cosine of an angle given in **degrees**.",
    parameters: [{ name: "degrees", doc: "Angle in degrees." }],
    snippet: "cos(${1:angle})",
  },
  tan: {
    name: "tan",
    category: "function",
    signature: "tan(degrees)",
    description: "Returns the tangent of an angle given in **degrees**.",
    parameters: [{ name: "degrees", doc: "Angle in degrees." }],
    snippet: "tan(${1:angle})",
  },
  asin: {
    name: "asin",
    category: "function",
    signature: "asin(x)",
    description: "Returns the arcsine of `x` in **degrees**.",
    parameters: [{ name: "x", doc: "Value in `[-1, 1]`." }],
    snippet: "asin(${1:x})",
  },
  acos: {
    name: "acos",
    category: "function",
    signature: "acos(x)",
    description: "Returns the arccosine of `x` in **degrees**.",
    parameters: [{ name: "x", doc: "Value in `[-1, 1]`." }],
    snippet: "acos(${1:x})",
  },
  atan: {
    name: "atan",
    category: "function",
    signature: "atan(x)",
    description: "Returns the arctangent of `x` in **degrees**.",
    parameters: [{ name: "x", doc: "Input tangent ratio." }],
    snippet: "atan(${1:x})",
  },
  atan2: {
    name: "atan2",
    category: "function",
    signature: "atan2(y, x)",
    description: "Returns the four-quadrant arctangent of `y / x` in **degrees** (`-180..180`).",
    parameters: [
      { name: "y", doc: "Y coordinate." },
      { name: "x", doc: "X coordinate." },
    ],
    snippet: "atan2(${1:y}, ${2:x})",
  },
  sqrt: {
    name: "sqrt",
    category: "function",
    signature: "sqrt(x)",
    description: "Returns the square root of `x`.",
    parameters: [{ name: "x", doc: "Non-negative number." }],
    snippet: "sqrt(${1:x})",
  },
  pow: {
    name: "pow",
    category: "function",
    signature: "pow(base, exponent)",
    description: "Returns `base` raised to the power `exponent`.",
    parameters: [
      { name: "base", doc: "Base value." },
      { name: "exponent", doc: "Exponent." },
    ],
    snippet: "pow(${1:base}, ${2:exp})",
  },
  abs: {
    name: "abs",
    category: "function",
    signature: "abs(x)",
    description: "Returns the absolute value of `x`.",
    parameters: [{ name: "x", doc: "Numeric value." }],
    snippet: "abs(${1:x})",
  },
  min: {
    name: "min",
    category: "function",
    signature: "min(a, b, ...)",
    description: "Returns the minimum value among arguments or elements of a numeric vector.",
    parameters: [{ name: "values", doc: "Numbers or a vector of numbers." }],
    snippet: "min(${1:a}, ${2:b})",
  },
  max: {
    name: "max",
    category: "function",
    signature: "max(a, b, ...)",
    description: "Returns the maximum value among arguments or elements of a numeric vector.",
    parameters: [{ name: "values", doc: "Numbers or a vector of numbers." }],
    snippet: "max(${1:a}, ${2:b})",
  },
  floor: {
    name: "floor",
    category: "function",
    signature: "floor(x)",
    description: "Rounds `x` down to the nearest integer `<= x`.",
    parameters: [{ name: "x", doc: "Numeric value." }],
    snippet: "floor(${1:x})",
  },
  ceil: {
    name: "ceil",
    category: "function",
    signature: "ceil(x)",
    description: "Rounds `x` up to the nearest integer `>= x`.",
    parameters: [{ name: "x", doc: "Numeric value." }],
    snippet: "ceil(${1:x})",
  },
  round: {
    name: "round",
    category: "function",
    signature: "round(x)",
    description: "Rounds `x` to the nearest integer.",
    parameters: [{ name: "x", doc: "Numeric value." }],
    snippet: "round(${1:x})",
  },
  ln: {
    name: "ln",
    category: "function",
    signature: "ln(x)",
    description: "Returns the natural logarithm (base *e*) of `x`.",
    parameters: [{ name: "x", doc: "Positive number." }],
    snippet: "ln(${1:x})",
  },
  log: {
    name: "log",
    category: "function",
    signature: "log(x)",
    description: "Returns the base-10 logarithm of `x`.",
    parameters: [{ name: "x", doc: "Positive number." }],
    snippet: "log(${1:x})",
  },
  exp: {
    name: "exp",
    category: "function",
    signature: "exp(x)",
    description: "Returns `e^x`.",
    parameters: [{ name: "x", doc: "Exponent." }],
    snippet: "exp(${1:x})",
  },
  sign: {
    name: "sign",
    category: "function",
    signature: "sign(x)",
    description: "Returns `-1`, `0`, or `+1` indicating the sign of `x`.",
    parameters: [{ name: "x", doc: "Numeric value." }],
    snippet: "sign(${1:x})",
  },
  norm: {
    name: "norm",
    category: "function",
    signature: "norm(v)",
    description: "Returns the Euclidean length (L2 norm) of vector `v`.",
    parameters: [{ name: "v", doc: "Numeric vector." }],
    snippet: "norm(${1:v})",
  },
  cross: {
    name: "cross",
    category: "function",
    signature: "cross(a, b)",
    description: "Returns the 3D cross product (or 2D scalar cross product) of vectors `a` and `b`.",
    parameters: [
      { name: "a", doc: "First vector." },
      { name: "b", doc: "Second vector." },
    ],
    snippet: "cross(${1:a}, ${2:b})",
  },
  len: {
    name: "len",
    category: "function",
    signature: "len(val)",
    description: "Returns the number of elements in a list or characters in a string.",
    parameters: [{ name: "val", doc: "List or string." }],
    snippet: "len(${1:list})",
  },
  concat: {
    name: "concat",
    category: "function",
    signature: "concat(...values)",
    description: "Concatenates lists and/or scalar values into a single flat list.",
    parameters: [{ name: "values", doc: "Values or lists to concatenate." }],
    snippet: "concat(${1:a}, ${2:b})",
  },
  lookup: {
    name: "lookup",
    category: "function",
    signature: "lookup(key, table)",
    description: "Performs linear interpolation of `key` in a sorted `[[k0, v0], [k1, v1], ...]` lookup table.",
    parameters: [
      { name: "key", doc: "Numeric lookup key." },
      { name: "table", doc: "List of `[key, value]` pairs." },
    ],
    snippet: "lookup(${1:key}, ${2:table})",
  },
  str: {
    name: "str",
    category: "function",
    signature: "str(...values)",
    description: "Converts all arguments to strings and concatenates them.",
    parameters: [{ name: "values", doc: "Values to stringify." }],
    snippet: "str(${1:value})",
  },
  chr: {
    name: "chr",
    category: "function",
    signature: "chr(code)",
    description: "Converts a Unicode code point (or vector of code points) to a string.",
    parameters: [{ name: "code", doc: "Integer code point or list of code points." }],
    snippet: "chr(${1:65})",
  },
  ord: {
    name: "ord",
    category: "function",
    signature: "ord(str)",
    description: "Returns the Unicode code point of the first character in `str`.",
    parameters: [{ name: "str", doc: "Non-empty string." }],
    snippet: 'ord(${1:"A"})',
  },
  search: {
    name: "search",
    category: "function",
    signature: "search(match_value, string_or_vector, num_returns_per_match = 1, index_col_num = 0)",
    description: "Searches for occurrences of `match_value` in a string or vector and returns matching indices.",
    parameters: [
      { name: "match_value", doc: "Target value or list of values to search for." },
      { name: "string_or_vector", doc: "Haystack string or list." },
      { name: "num_returns_per_match", doc: "Max matches returned (`0` for all)." },
      { name: "index_col_num", doc: "Column index when searching a list of lists." },
    ],
    snippet: "search(${1:target}, ${2:list})",
  },
  rands: {
    name: "rands",
    category: "function",
    signature: "rands(min_value, max_value, value_count, seed_value = undef)",
    description: "Generates a vector of pseudo-random numbers uniformly distributed in `[min_value, max_value]`.",
    parameters: [
      { name: "min_value", doc: "Lower bound." },
      { name: "max_value", doc: "Upper bound." },
      { name: "value_count", doc: "Number of random values to generate." },
      { name: "seed_value", doc: "Optional deterministic PRNG seed." },
    ],
    snippet: "rands(${1:0}, ${2:1}, ${3:10}, ${4:42})",
  },
  is_undef: {
    name: "is_undef",
    category: "function",
    signature: "is_undef(x)",
    description: "Returns `true` if `x` is `undef`.",
    parameters: [{ name: "x", doc: "Expression to test." }],
    snippet: "is_undef(${1:x})",
  },
  is_bool: {
    name: "is_bool",
    category: "function",
    signature: "is_bool(x)",
    description: "Returns `true` if `x` is a boolean (`true` or `false`).",
    parameters: [{ name: "x", doc: "Expression to test." }],
    snippet: "is_bool(${1:x})",
  },
  is_num: {
    name: "is_num",
    category: "function",
    signature: "is_num(x)",
    description: "Returns `true` if `x` is a finite number.",
    parameters: [{ name: "x", doc: "Expression to test." }],
    snippet: "is_num(${1:x})",
  },
  is_string: {
    name: "is_string",
    category: "function",
    signature: "is_string(x)",
    description: "Returns `true` if `x` is a string.",
    parameters: [{ name: "x", doc: "Expression to test." }],
    snippet: "is_string(${1:x})",
  },
  is_list: {
    name: "is_list",
    category: "function",
    signature: "is_list(x)",
    description: "Returns `true` if `x` is a list/vector.",
    parameters: [{ name: "x", doc: "Expression to test." }],
    snippet: "is_list(${1:x})",
  },
  is_function: {
    name: "is_function",
    category: "function",
    signature: "is_function(x)",
    description: "Returns `true` if `x` is a function literal.",
    parameters: [{ name: "x", doc: "Expression to test." }],
    snippet: "is_function(${1:x})",
  },

  // ── Special Variables & Constants ──
  $fn: {
    name: "$fn",
    category: "special_var",
    signature: "$fn = 32",
    description:
      "Fixed number of fragments used to tessellate circular arcs, cylinders, and spheres (overrides `$fa` and `$fs` when `> 0`).",
    parameters: [],
    snippet: "$fn = ${1:32};",
  },
  $fa: {
    name: "$fa",
    category: "special_var",
    signature: "$fa = 12",
    description: "Minimum angle (in degrees) for each fragment of a curved surface (default `12`).",
    parameters: [],
    snippet: "$fa = ${1:12};",
  },
  $fs: {
    name: "$fs",
    category: "special_var",
    signature: "$fs = 2",
    description: "Minimum arc length (in mm) for each fragment of a curved surface (default `2`).",
    parameters: [],
    snippet: "$fs = ${1:2};",
  },
  $t: {
    name: "$t",
    category: "special_var",
    signature: "$t",
    description: "Normalized animation time step in `[0, 1)`.",
    parameters: [],
    snippet: "$t",
  },
  $children: {
    name: "$children",
    category: "special_var",
    signature: "$children",
    description: "Number of child geometry statements passed to the current module.",
    parameters: [],
    snippet: "$children",
  },
  $preview: {
    name: "$preview",
    category: "special_var",
    signature: "$preview",
    description: "Boolean flag that is `true` in interactive preview mode and `false` during full render.",
    parameters: [],
    snippet: "$preview",
  },
  $vpr: {
    name: "$vpr",
    category: "special_var",
    signature: "$vpr = [rx, ry, rz]",
    description: "Viewport camera rotation angles in degrees.",
    parameters: [],
    snippet: "$vpr",
  },
  $vpt: {
    name: "$vpt",
    category: "special_var",
    signature: "$vpt = [x, y, z]",
    description: "Viewport camera translation target.",
    parameters: [],
    snippet: "$vpt",
  },
  $vpd: {
    name: "$vpd",
    category: "special_var",
    signature: "$vpd",
    description: "Viewport camera distance.",
    parameters: [],
    snippet: "$vpd",
  },
  $vpf: {
    name: "$vpf",
    category: "special_var",
    signature: "$vpf",
    description: "Viewport camera field-of-view angle in degrees.",
    parameters: [],
    snippet: "$vpf",
  },
  PI: {
    name: "PI",
    category: "special_var",
    signature: "PI ≈ 3.141592653589793",
    description: "Mathematical constant π.",
    parameters: [],
    snippet: "PI",
  },
};

const SCAD_KEYWORDS = new Set([
  "module",
  "function",
  "for",
  "intersection_for",
  "if",
  "else",
  "let",
  "each",
  "include",
  "use",
  "true",
  "false",
  "undef",
]);

const SCAD_PRIMITIVES = new Set([
  "cube",
  "sphere",
  "cylinder",
  "polyhedron",
  "circle",
  "square",
  "polygon",
  "text",
  "torus",
  "surface",
  "import",
]);

// ── Position & Lexing Helpers ────────────────────────────────────────────────

function offsetToPos(text: string, offset: number): { line: number; character: number } {
  let line = 0;
  let lastNl = -1;
  const clamped = Math.max(0, Math.min(text.length, offset));
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, character: clamped - lastNl - 1 };
}

function posToOffset(text: string, line: number, character: number): number {
  let curLine = 0;
  let i = 0;
  while (i < text.length && curLine < line) {
    if (text.charCodeAt(i) === 10) curLine++;
    i++;
  }
  return Math.min(text.length, i + Math.max(0, character));
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36; /* $ */
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipWsAndComments(text: string, pos: number): number {
  let i = pos;
  const len = text.length;
  while (i < len) {
    while (i < len && isWs(text.charCodeAt(i))) i++;
    if (i + 1 < len && text[i] === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      continue;
    }
    if (i + 1 < len && text[i] === "/" && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(len, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function findMatchingDelim(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let i = openIdx;
  const len = text.length;
  while (i < len) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < len && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < len) i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function splitTopLevelParams(raw: string): Array<{ name: string; defaultValue?: string }> {
  const result: Array<{ name: string; defaultValue?: string }> = [];
  const items: string[] = [];
  let cur = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (!inStr && ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    if (!inStr && ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      cur += ch;
      continue;
    }
    if (inStr) {
      if (ch === "\\" && i + 1 < raw.length) {
        cur += ch + raw[i + 1]!;
        i++;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      if (cur.trim()) items.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());

  for (const item of items) {
    const eqIdx = item.indexOf("=");
    if (eqIdx !== -1) {
      const name = item.slice(0, eqIdx).trim();
      const defaultValue = item
        .slice(eqIdx + 1)
        .replace(/\s+/g, " ")
        .trim();
      if (name) result.push({ name, defaultValue });
    } else {
      const name = item.replace(/\s+/g, " ").trim();
      if (name) result.push({ name });
    }
  }
  return result;
}

/**
 * Multi-line, comment- and string-aware scanner that extracts user `module`, `function`,
 * and top-level variable/parameter declarations from OpenSCAD source text.
 */
export function scanScadDeclarations(text: string): ScadScannedDeclaration[] {
  const decls: ScadScannedDeclaration[] = [];
  const len = text.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    i = skipWsAndComments(text, i);
    if (i >= len) break;

    const ch = text[i]!;
    if (ch === '"') {
      i++;
      while (i < len && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < len) i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i++;
      continue;
    }

    if (isIdentStart(text.charCodeAt(i))) {
      const wordStart = i;
      i++;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      const word = text.slice(wordStart, i);

      // 1. `module name(params...)`
      if (word === "module" && parenDepth === 0 && bracketDepth === 0) {
        const nameStart = skipWsAndComments(text, i);
        if (nameStart < len && isIdentStart(text.charCodeAt(nameStart))) {
          let nameEnd = nameStart + 1;
          while (nameEnd < len && isIdentPart(text.charCodeAt(nameEnd))) nameEnd++;
          const modName = text.slice(nameStart, nameEnd);
          const lparen = skipWsAndComments(text, nameEnd);
          if (text[lparen] === "(") {
            const rparen = findMatchingDelim(text, lparen, "(", ")");
            if (rparen !== -1) {
              const rawParams = text.slice(lparen + 1, rparen);
              const params = splitTopLevelParams(rawParams);
              const formattedParams = params
                .map((p) => (p.defaultValue !== undefined ? `${p.name} = ${p.defaultValue}` : p.name))
                .join(", ");
              decls.push({
                kind: "module",
                name: modName,
                params,
                detail: `(${formattedParams})`,
                startOffset: wordStart,
                endOffset: rparen + 1,
              });
              i = rparen + 1;
              continue;
            }
          }
        }
        continue;
      }

      // 2. `function name(params...) = expr;`
      if (word === "function" && parenDepth === 0 && bracketDepth === 0) {
        const nameStart = skipWsAndComments(text, i);
        if (nameStart < len && isIdentStart(text.charCodeAt(nameStart))) {
          let nameEnd = nameStart + 1;
          while (nameEnd < len && isIdentPart(text.charCodeAt(nameEnd))) nameEnd++;
          const fnName = text.slice(nameStart, nameEnd);
          const lparen = skipWsAndComments(text, nameEnd);
          if (text[lparen] === "(") {
            const rparen = findMatchingDelim(text, lparen, "(", ")");
            if (rparen !== -1) {
              const rawParams = text.slice(lparen + 1, rparen);
              const params = splitTopLevelParams(rawParams);
              const formattedParams = params
                .map((p) => (p.defaultValue !== undefined ? `${p.name} = ${p.defaultValue}` : p.name))
                .join(", ");
              let endOff = rparen + 1;
              const afterRparen = skipWsAndComments(text, rparen + 1);
              let exprPreview = "";
              if (text[afterRparen] === "=") {
                // Scan until top-level `;`
                let p = afterRparen + 1;
                let pDepth = 0;
                let bDepth = 0;
                while (p < len) {
                  const c = text[p]!;
                  if (c === "/" && text[p + 1] === "/") {
                    while (p < len && text[p] !== "\n") p++;
                    continue;
                  }
                  if (c === "/" && text[p + 1] === "*") {
                    p += 2;
                    while (p + 1 < len && !(text[p] === "*" && text[p + 1] === "/")) p++;
                    p += 2;
                    continue;
                  }
                  if (c === '"') {
                    p++;
                    while (p < len && text[p] !== '"') {
                      if (text[p] === "\\" && p + 1 < len) p += 2;
                      else p++;
                    }
                    p++;
                    continue;
                  }
                  if (c === "(") pDepth++;
                  else if (c === ")") pDepth--;
                  else if (c === "[") bDepth++;
                  else if (c === "]") bDepth--;
                  else if (c === ";" && pDepth === 0 && bDepth === 0) {
                    endOff = p + 1;
                    break;
                  }
                  p++;
                }
                exprPreview = text
                  .slice(afterRparen + 1, Math.max(afterRparen + 1, endOff - 1))
                  .replace(/\s+/g, " ")
                  .trim();
              }
              const detail = exprPreview ? `(${formattedParams}) = ${exprPreview}` : `(${formattedParams})`;
              decls.push({
                kind: "function",
                name: fnName,
                params,
                detail,
                startOffset: wordStart,
                endOffset: endOff,
              });
              i = endOff;
              continue;
            }
          }
        }
        continue;
      }

      // 3. Top-level variable / parameter declaration `name = expr;` (multi-line supported)
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !SCAD_KEYWORDS.has(word)) {
        const afterWord = skipWsAndComments(text, i);
        if (text[afterWord] === "=" && text[afterWord + 1] !== "=") {
          let p = afterWord + 1;
          let pDepth = 0;
          let bDepth = 0;
          let cDepth = 0;
          let semiPos = -1;
          while (p < len) {
            const c = text[p]!;
            if (c === "/" && text[p + 1] === "/") {
              while (p < len && text[p] !== "\n") p++;
              continue;
            }
            if (c === "/" && text[p + 1] === "*") {
              p += 2;
              while (p + 1 < len && !(text[p] === "*" && text[p + 1] === "/")) p++;
              p += 2;
              continue;
            }
            if (c === '"') {
              p++;
              while (p < len && text[p] !== '"') {
                if (text[p] === "\\" && p + 1 < len) p += 2;
                else p++;
              }
              p++;
              continue;
            }
            if (c === "(") pDepth++;
            else if (c === ")") pDepth--;
            else if (c === "[") bDepth++;
            else if (c === "]") bDepth--;
            else if (c === "{") cDepth++;
            else if (c === "}") cDepth--;
            else if (c === ";" && pDepth === 0 && bDepth === 0 && cDepth === 0) {
              semiPos = p;
              break;
            }
            p++;
          }
          if (semiPos !== -1) {
            const rawVal = text
              .slice(afterWord + 1, semiPos)
              .replace(/\/\/[^\n]*/g, "")
              .replace(/\/\*[\s\S]*?\*\//g, "")
              .replace(/\s+/g, " ")
              .trim();
            decls.push({
              kind: "variable",
              name: word,
              detail: rawVal,
              startOffset: wordStart,
              endOffset: semiPos + 1,
            });
            i = semiPos + 1;
            continue;
          }
        }
      }

      // Skip `include <...>` / `use <...>` path body
      if (word === "include" || word === "use") {
        const lt = skipWsAndComments(text, i);
        if (text[lt] === "<") {
          const gt = text.indexOf(">", lt + 1);
          if (gt !== -1) {
            i = gt + 1;
            continue;
          }
        }
      }
      continue;
    }

    i++;
  }

  return decls;
}

// ── 1. SCAD Hover ────────────────────────────────────────────────────────────

/**
 * Provides rich Markdown hover documentation for OpenSCAD built-in primitives, transforms,
 * booleans, math functions, special variables, and user-defined modules/functions/parameters.
 */
export function getScadHover(text: string, offset: number): ScadHoverResult | null {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let start = clamped;
  while (start > 0 && isIdentPart(text.charCodeAt(start - 1))) start--;
  let end = clamped;
  while (end < text.length && isIdentPart(text.charCodeAt(end))) end++;

  const token = text.slice(start, end);
  if (!token) return null;

  const range: ScadLspRange = {
    start: offsetToPos(text, start),
    end: offsetToPos(text, end),
  };

  // 1. Built-in primitives, transforms, booleans, functions, special vars
  const builtin = SCAD_BUILTINS[token];
  if (builtin) {
    const lines: string[] = ["```scad", builtin.signature, "```", "", builtin.description];
    if (builtin.parameters.length > 0) {
      lines.push("", "**Parameters:**");
      for (const p of builtin.parameters) {
        lines.push(`- \`${p.name}\` — ${p.doc}`);
      }
    }
    return {
      contents: { kind: "markdown", value: lines.join("\n") },
      range,
    };
  }

  // 2. User-defined modules, functions, and top-level variables/parameters
  const decls = scanScadDeclarations(text);
  const matching = decls.filter((d) => d.name === token);
  if (matching.length > 0) {
    const decl = matching[matching.length - 1]!;
    if (decl.kind === "module") {
      const paramLines = (decl.params ?? []).map((p) =>
        p.defaultValue !== undefined ? `- \`${p.name}\` = \`${p.defaultValue}\`` : `- \`${p.name}\``,
      );
      const md = [
        "```scad",
        `module ${decl.name}${decl.detail}`,
        "```",
        "",
        "User-defined OpenSCAD module.",
        ...(paramLines.length > 0 ? ["", "**Parameters:**", ...paramLines] : []),
      ].join("\n");
      return { contents: { kind: "markdown", value: md }, range };
    }
    if (decl.kind === "function") {
      const md = ["```scad", `function ${decl.name}${decl.detail}`, "```", "", "User-defined OpenSCAD function."].join(
        "\n",
      );
      return { contents: { kind: "markdown", value: md }, range };
    }
    const md = ["```scad", `${decl.name} = ${decl.detail};`, "```", "", "OpenSCAD parameter / variable binding."].join(
      "\n",
    );
    return { contents: { kind: "markdown", value: md }, range };
  }

  return null;
}

// ── 2. SCAD Completions ──────────────────────────────────────────────────────

/**
 * Provides LSP completion items for OpenSCAD built-in primitives, transforms, booleans,
 * math functions, special variables (`$fn`/`$fa`/`$fs`/`$t`), control keywords, and
 * user-defined modules, functions, and variables.
 */
export function getScadCompletions(text: string, offset: number): ScadCompletionItem[] {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let start = clamped;
  while (start > 0 && isIdentPart(text.charCodeAt(start - 1))) start--;
  const prefix = text.slice(start, clamped).toLowerCase();

  const items: ScadCompletionItem[] = [];
  const seen = new Set<string>();

  const matchesPrefix = (name: string): boolean => !prefix || name.toLowerCase().includes(prefix);
  const rankPrefix = (name: string, baseRank: string): string =>
    !prefix || name.toLowerCase().startsWith(prefix) ? `${baseRank}_0_${name}` : `${baseRank}_1_${name}`;

  // 1. User-defined declarations first (highest relevance)
  for (const decl of scanScadDeclarations(text)) {
    if (seen.has(decl.name) || !matchesPrefix(decl.name)) continue;
    seen.add(decl.name);
    if (decl.kind === "module") {
      const argSnippets = (decl.params ?? []).map((p, idx) => `$\{${idx + 1}:${p.defaultValue ?? p.name}}`).join(", ");
      items.push({
        label: decl.name,
        kind: 9, // Module
        detail: `module ${decl.name}${decl.detail}`,
        documentation: { kind: "markdown", value: `\`\`\`scad\nmodule ${decl.name}${decl.detail}\n\`\`\`` },
        insertText: `${decl.name}(${argSnippets});`,
        insertTextFormat: 2,
        sortText: rankPrefix(decl.name, "0"),
      });
    } else if (decl.kind === "function") {
      const argSnippets = (decl.params ?? []).map((p, idx) => `$\{${idx + 1}:${p.defaultValue ?? p.name}}`).join(", ");
      items.push({
        label: decl.name,
        kind: 3, // Function
        detail: `function ${decl.name}${decl.detail}`,
        documentation: { kind: "markdown", value: `\`\`\`scad\nfunction ${decl.name}${decl.detail}\n\`\`\`` },
        insertText: `${decl.name}(${argSnippets})`,
        insertTextFormat: 2,
        sortText: rankPrefix(decl.name, "0"),
      });
    } else {
      items.push({
        label: decl.name,
        kind: 6, // Variable
        detail: `= ${decl.detail}`,
        documentation: { kind: "markdown", value: `\`\`\`scad\n${decl.name} = ${decl.detail};\n\`\`\`` },
        insertText: decl.name,
        insertTextFormat: 1,
        sortText: rankPrefix(decl.name, "0"),
      });
    }
  }

  // 2. Built-in primitives, transforms, booleans, math functions, special variables
  for (const builtin of Object.values(SCAD_BUILTINS)) {
    if (seen.has(builtin.name) || !matchesPrefix(builtin.name)) continue;
    seen.add(builtin.name);
    const kind =
      builtin.category === "primitive"
        ? 7 // Class
        : builtin.category === "special_var"
          ? 21 // Constant / Special var
          : builtin.category === "function"
            ? 3 // Function
            : 2; // Method / Operator
    items.push({
      label: builtin.name,
      kind,
      detail: builtin.signature,
      documentation: {
        kind: "markdown",
        value: `\`\`\`scad\n${builtin.signature}\n\`\`\`\n\n${builtin.description}`,
      },
      insertText: builtin.snippet,
      insertTextFormat: 2,
      filterText: builtin.name,
      sortText: rankPrefix(builtin.name, builtin.category === "special_var" && prefix.startsWith("$") ? "0" : "1"),
    });
  }

  // 3. Language keywords
  const keywordSnippets: Record<string, string> = {
    module: "module ${1:part_name}(${2:size = 10}) {\n  $0\n}",
    function: "function ${1:calc}(${2:x}) = ${3:x * 2};",
    for: "for (${1:i} = [${2:0}:${3:5}]) {\n  $0\n}",
    intersection_for: "intersection_for (${1:i} = [${2:0}:${3:2}]) {\n  $0\n}",
    if: "if (${1:condition}) {\n  $0\n}",
    else: "else {\n  $0\n}",
    let: "let (${1:x} = ${2:0}) $0",
    include: "include <${1:lib.scad}>",
    use: "use <${1:lib.scad}>",
    true: "true",
    false: "false",
    undef: "undef",
  };
  for (const [kw, snippet] of Object.entries(keywordSnippets)) {
    if (seen.has(kw) || !matchesPrefix(kw)) continue;
    seen.add(kw);
    items.push({
      label: kw,
      kind: 14, // Keyword
      detail: `OpenSCAD keyword '${kw}'`,
      insertText: snippet,
      insertTextFormat: snippet.includes("$") ? 2 : 1,
      sortText: rankPrefix(kw, "2"),
    });
  }

  items.sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
  return items;
}

// ── 3. SCAD Signature Help ───────────────────────────────────────────────────

function findEnclosingScadCall(textBefore: string): { callee: string; argsSlice: string } | null {
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr = false;
  for (let i = textBefore.length - 1; i >= 0; i--) {
    const ch = textBefore[i]!;
    if (ch === '"' && textBefore[i - 1] !== "\\") {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "]") bracketDepth++;
    else if (ch === "[") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ")") parenDepth++;
    else if (ch === "(") {
      if (parenDepth > 0) {
        parenDepth--;
        continue;
      }
      if (bracketDepth > 0) continue;
      let nameEnd = i;
      while (nameEnd > 0 && isWs(textBefore.charCodeAt(nameEnd - 1))) nameEnd--;
      let nameStart = nameEnd;
      while (nameStart > 0 && isIdentPart(textBefore.charCodeAt(nameStart - 1))) nameStart--;
      const callee = textBefore.slice(nameStart, nameEnd);
      if (callee && !SCAD_KEYWORDS.has(callee)) {
        return { callee, argsSlice: textBefore.slice(i + 1) };
      }
      return null;
    }
  }
  return null;
}

function countActiveParamAndNamedKey(argsSlice: string): { commaIndex: number; namedKey?: string } {
  let commaIndex = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr = false;
  let lastSegmentStart = 0;

  for (let i = 0; i < argsSlice.length; i++) {
    const ch = argsSlice[i]!;
    if (ch === '"' && argsSlice[i - 1] !== "\\") {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      commaIndex++;
      lastSegmentStart = i + 1;
    }
  }

  const tail = argsSlice.slice(lastSegmentStart).trim();
  const namedMatch = /^([A-Za-z_$][A-Za-z0-9_]*)\s*=/.exec(tail);
  return {
    commaIndex,
    ...(namedMatch?.[1] ? { namedKey: namedMatch[1] } : {}),
  };
}

/**
 * Provides parameter signature help for OpenSCAD built-ins and user-defined `module`/`function` calls.
 */
export function getScadSignatureHelp(text: string, offset: number): ScadSignatureHelp | null {
  const clamped = Math.max(0, Math.min(text.length, offset));
  const searchStart = Math.max(0, clamped - 4000);
  const call = findEnclosingScadCall(text.slice(searchStart, clamped));
  if (!call) return null;

  const { commaIndex, namedKey } = countActiveParamAndNamedKey(call.argsSlice);

  // 1. Check built-ins
  const builtin = SCAD_BUILTINS[call.callee];
  if (builtin) {
    let activeParameter = commaIndex;
    if (namedKey) {
      const idx = builtin.parameters.findIndex((p) => p.name === namedKey);
      if (idx !== -1) activeParameter = idx;
    }
    return {
      signatures: [
        {
          label: builtin.signature,
          documentation: { kind: "markdown", value: builtin.description },
          parameters: builtin.parameters.map((p) => ({ label: p.name, documentation: p.doc })),
        },
      ],
      activeSignature: 0,
      activeParameter: Math.min(activeParameter, Math.max(0, builtin.parameters.length - 1)),
    };
  }

  // 2. Check user-defined modules & functions
  const decls = scanScadDeclarations(text);
  const found = decls.find((d) => (d.kind === "module" || d.kind === "function") && d.name === call.callee);
  if (found) {
    const params = found.params ?? [];
    let activeParameter = commaIndex;
    if (namedKey) {
      const idx = params.findIndex((p) => p.name === namedKey);
      if (idx !== -1) activeParameter = idx;
    }
    return {
      signatures: [
        {
          label: `${found.kind} ${found.name}${found.detail}`,
          documentation: `User-defined OpenSCAD ${found.kind}.`,
          parameters: params.map((p) => ({
            label: p.defaultValue !== undefined ? `${p.name} = ${p.defaultValue}` : p.name,
            documentation: p.defaultValue !== undefined ? `Default: \`${p.defaultValue}\`` : "Required parameter.",
          })),
        },
      ],
      activeSignature: 0,
      activeParameter: Math.min(activeParameter, Math.max(0, params.length - 1)),
    };
  }

  return null;
}

// ── 4. SCAD Document Formatter ───────────────────────────────────────────────

/**
 * Formats an OpenSCAD document using clean 2-space brace-based indentation,
 * preserving comments and string literals verbatim.
 */
export function formatScadDocument(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const rawLines = normalized.split("\n");
  const out: string[] = [];
  let braceDepth = 0;
  let parenBracketDepth = 0;
  let inBlockComment = false;
  let prevBlank = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      if (!prevBlank && out.length > 0) {
        out.push("");
        prevBlank = true;
      }
      continue;
    }
    prevBlank = false;

    // Preserve multi-line block comments cleanly
    if (inBlockComment) {
      const indent = "  ".repeat(braceDepth + (parenBracketDepth > 0 ? 1 : 0));
      const formattedComment = trimmed.startsWith("*") ? `${indent} ${trimmed}` : `${indent}${trimmed}`;
      out.push(formattedComment);
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }

    // Count leading closing delimiters to dedent before emitting this line
    let leadingCloseBraces = 0;
    let leadingCloseParens = 0;
    for (let k = 0; k < trimmed.length; k++) {
      const c = trimmed[k]!;
      if (c === "}") leadingCloseBraces++;
      else if (c === ")" || c === "]") leadingCloseParens++;
      else if (c !== " " && c !== "\t") break;
    }

    const effectiveBrace = Math.max(0, braceDepth - leadingCloseBraces);
    const effectiveCont = Math.max(0, parenBracketDepth - leadingCloseParens);
    const indentLevel = effectiveBrace + (effectiveCont > 0 ? 1 : 0);

    // Normalize minor spacing around `{` outside strings/comments
    let lineBody = trimmed;
    if (!lineBody.startsWith("//") && !lineBody.startsWith("/*")) {
      lineBody = lineBody.replace(/\)\s*\{/g, ") {").replace(/\}\s*else\s*\{/g, "} else {");
    }

    out.push(`${"  ".repeat(indentLevel)}${lineBody}`);

    // Update nesting depths by scanning code outside strings and comments
    let inStr = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (!inStr && ch === "/" && trimmed[i + 1] === "/") break;
      if (!inStr && ch === "/" && trimmed[i + 1] === "*") {
        const closeIdx = trimmed.indexOf("*/", i + 2);
        if (closeIdx === -1) {
          inBlockComment = true;
          break;
        }
        i = closeIdx + 1;
        continue;
      }
      if (ch === '"' && trimmed[i - 1] !== "\\") {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "(" || ch === "[") parenBracketDepth++;
      else if (ch === ")" || ch === "]") parenBracketDepth = Math.max(0, parenBracketDepth - 1);
    }
  }

  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

// ── 5. SCAD Code Actions (Quick Fixes) ───────────────────────────────────────

interface ScadDiagnosticLike {
  code?: string | number | undefined;
  standardCode?: string | number | undefined;
  numericCode?: number | undefined;
  message?: string | undefined;
  range?: ScadLspRange | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
}

function getDiagnosticRange(text: string, diag: ScadDiagnosticLike): ScadLspRange | null {
  if (diag?.range?.start && diag?.range?.end) {
    return diag.range as ScadLspRange;
  }
  if (typeof diag?.startOffset === "number" && typeof diag?.endOffset === "number") {
    return {
      start: offsetToPos(text, diag.startOffset),
      end: offsetToPos(text, diag.endOffset),
    };
  }
  if (typeof diag?.line === "number" && typeof diag?.column === "number") {
    const startLine = Math.max(0, diag.line - 1);
    const startChar = Math.max(0, diag.column - 1);
    const endLine = typeof diag?.endLine === "number" ? Math.max(0, diag.endLine - 1) : startLine;
    const endChar = typeof diag?.endColumn === "number" ? Math.max(0, diag.endColumn - 1) : startChar + 1;
    return {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    };
  }
  return null;
}

/**
 * Provides QuickFix Code Actions for common OpenSCAD `K10xx` lint diagnostics:
 * - `K1001`: declare undefined variable
 * - `K1002`: create stub function
 * - `K1003`: create stub module
 * - `K1005`: replace non-positive dimension with positive value
 * - `K1009`: wrap 2D shape in `linear_extrude(height = 1)` for 3D booleans
 * - `K1010`: fix invalid `$fn`/`$fa`/`$fs` mesh resolution parameter
 * - `K1013`: replace non-positive radius with positive value
 */
export function getScadCodeActions(
  text: string,
  diagnostics: ScadDiagnosticLike[],
  uri = "model.scad",
): ScadCodeAction[] {
  const actions: ScadCodeAction[] = [];
  const seenTitles = new Set<string>();
  const docEndPos = offsetToPos(text, text.length);

  const pushAction = (action: ScadCodeAction) => {
    if (seenTitles.has(action.title)) return;
    seenTitles.add(action.title);
    actions.push(action);
  };

  for (const diag of diagnostics ?? []) {
    const stdCode = String(diag?.standardCode ?? diag?.code ?? "");
    const ruleCode = String(diag?.code ?? "");
    const numCode = typeof diag?.numericCode === "number" ? diag.numericCode : undefined;
    const message = String(diag?.message ?? "");
    const diagRange = getDiagnosticRange(text, diag);

    // K1001: Undefined variable
    if (stdCode === "K1001" || ruleCode === "SCAD_UNDEFINED_VARIABLE" || numCode === 1001) {
      const m = /Undefined variable '([^']+)'/.exec(message);
      const varName = m?.[1];
      if (varName) {
        pushAction({
          title: `Declare variable '${varName} = 0;'`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                  newText: `${varName} = 0;\n`,
                },
              ],
            },
          },
        });
      }
    }

    // K1002: Undefined function
    if (stdCode === "K1002" || ruleCode === "SCAD_UNDEFINED_FUNCTION" || numCode === 1002) {
      const m = /Undefined function '([^']+)'/.exec(message);
      const fnName = m?.[1];
      if (fnName) {
        const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
        pushAction({
          title: `Create stub function '${fnName}()'`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: docEndPos, end: docEndPos },
                  newText: `${prefix}\nfunction ${fnName}(x = 0) = x;\n`,
                },
              ],
            },
          },
        });
      }
    }

    // K1003: Undefined module
    if (stdCode === "K1003" || ruleCode === "SCAD_UNDEFINED_MODULE" || numCode === 1003) {
      const m = /Undefined module '([^']+)'/.exec(message);
      const modName = m?.[1];
      if (modName) {
        const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
        pushAction({
          title: `Create stub module '${modName}()'`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: docEndPos, end: docEndPos },
                  newText: `${prefix}\nmodule ${modName}() {\n  cube([10, 10, 10]);\n}\n`,
                },
              ],
            },
          },
        });
      }
    }

    // K1005: Invalid non-positive dimension
    if ((stdCode === "K1005" || ruleCode === "SCAD_INVALID_DIMENSION" || numCode === 1005) && diagRange) {
      const m = /\((-?\d+(?:\.\d+)?)\)/.exec(message);
      const val = m?.[1] ? Number.parseFloat(m[1]) : 0;
      const replacement = val < 0 ? String(Math.abs(val)) : "1";
      pushAction({
        title: `Replace non-positive dimension with '${replacement}'`,
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: diagRange, newText: replacement }],
          },
        },
      });
    }

    // K1009: Mixed 2D / 3D boolean
    if ((stdCode === "K1009" || ruleCode === "SCAD_MIXED_2D_3D_BOOLEAN" || numCode === 1009) && diagRange) {
      const startOff = posToOffset(text, diagRange.start.line, diagRange.start.character);
      const insertPos = offsetToPos(text, startOff);
      pushAction({
        title: "Wrap 2D shape in 'linear_extrude(height = 1)'",
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [
              {
                range: { start: insertPos, end: insertPos },
                newText: "linear_extrude(height = 1) ",
              },
            ],
          },
        },
      });
    }

    // K1010: Invalid facet parameter ($fn, $fa, $fs)
    if ((stdCode === "K1010" || ruleCode === "SCAD_INVALID_FACET_PARAMETER" || numCode === 1010) && diagRange) {
      const m = /parameter '(\$f[nas])'/.exec(message);
      const param = m?.[1] ?? "$fn";
      const safeVal = param === "$fa" ? "12" : param === "$fs" ? "2" : "32";
      const slice = text.slice(
        posToOffset(text, diagRange.start.line, diagRange.start.character),
        posToOffset(text, diagRange.end.line, diagRange.end.character),
      );
      const newText = slice.includes("=") ? `${param} = ${safeVal}` : safeVal;
      pushAction({
        title: `Set '${param}' to positive default (${safeVal})`,
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: diagRange, newText }],
          },
        },
      });
    }

    // K1013: Non-positive radius
    if ((stdCode === "K1013" || ruleCode === "SCAD_NON_POSITIVE_RADIUS" || numCode === 1013) && diagRange) {
      const m = /found (-?\d+(?:\.\d+)?)\)/.exec(message);
      const val = m?.[1] ? Number.parseFloat(m[1]) : 0;
      const replacement = val < 0 ? String(Math.abs(val)) : "1";
      pushAction({
        title: `Replace non-positive radius with '${replacement}'`,
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: diagRange, newText: replacement }],
          },
        },
      });
    }
  }

  return actions;
}

// ── 6. SCAD Semantic Tokens ──────────────────────────────────────────────────

const TOKEN_TYPE_INDEX = new Map<string, number>([
  ["keyword", 0],
  ["type", 1],
  ["class", 2],
  ["variable", 3],
  ["parameter", 4],
  ["function", 5],
  ["string", 6],
  ["number", 7],
  ["operator", 8],
  ["comment", 9],
  ["namespace", 10],
  ["enumMember", 11],
]);

/**
 * Computes LSP delta-encoded semantic token data (`[deltaLine, deltaChar, length, typeIdx, modMask, ...]`)
 * for OpenSCAD source documents.
 */
export function computeScadSemanticTokensData(text: string): number[] {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const posAt = (offset: number): { line: number; char: number } => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (lineStarts[mid]! <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    const line = Math.max(0, lo - 1);
    return { line, char: offset - lineStarts[line]! };
  };

  const rawTokens: Array<{ line: number; char: number; length: number; typeIndex: number; modifier: number }> = [];
  const pushSpan = (startOff: number, endOff: number, typeName: string, modifier = 0) => {
    if (endOff <= startOff) return;
    const typeIndex = TOKEN_TYPE_INDEX.get(typeName);
    if (typeIndex === undefined) return;
    const sp = posAt(startOff);
    const ep = posAt(endOff);
    if (sp.line === ep.line) {
      rawTokens.push({ line: sp.line, char: sp.char, length: ep.char - sp.char, typeIndex, modifier });
      return;
    }
    for (let line = sp.line; line <= ep.line; line++) {
      const lStart = lineStarts[line]!;
      const rawEnd = line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : text.length;
      const lEnd = rawEnd > lStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
      const segStart = line === sp.line ? startOff : lStart;
      const segEnd = line === ep.line ? Math.min(endOff, lEnd) : lEnd;
      if (segEnd > segStart) {
        rawTokens.push({ line, char: segStart - lStart, length: segEnd - segStart, typeIndex, modifier });
      }
    }
  };

  // Pre-collect declared modules and functions for accurate call highlighting
  const userCallables = new Set<string>();
  for (const decl of scanScadDeclarations(text)) {
    if (decl.kind === "module" || decl.kind === "function") userCallables.add(decl.name);
  }

  let i = 0;
  const len = text.length;
  let parenDepth = 0;

  while (i < len) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      pushSpan(start, i, "comment");
      continue;
    }

    // Block comment
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      const close = text.indexOf("*/", i + 2);
      const end = close !== -1 ? close + 2 : len;
      pushSpan(start, end, "comment");
      i = end;
      continue;
    }

    // String literal
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < len) i += 2;
        else i++;
      }
      if (i < len && text[i] === '"') i++;
      pushSpan(start, i, "string");
      continue;
    }

    // Number literal
    const code = text.charCodeAt(i);
    if (
      (code >= 48 && code <= 57) ||
      (ch === "." && i + 1 < len && text.charCodeAt(i + 1) >= 48 && text.charCodeAt(i + 1) <= 57)
    ) {
      const start = i;
      while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      if (i < len && text[i] === ".") {
        i++;
        while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      }
      if (i < len && (text[i] === "e" || text[i] === "E")) {
        let ep = i + 1;
        if (ep < len && (text[ep] === "+" || text[ep] === "-")) ep++;
        if (ep < len && text.charCodeAt(ep) >= 48 && text.charCodeAt(ep) <= 57) {
          i = ep + 1;
          while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
        }
      }
      pushSpan(start, i, "number");
      continue;
    }

    // Identifier / keyword / built-in / special variable
    if (isIdentStart(code)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      const word = text.slice(start, i);

      // Peek next non-whitespace char
      let nextIdx = i;
      while (nextIdx < len && (text[nextIdx] === " " || text[nextIdx] === "\t")) nextIdx++;
      const nextCh = text[nextIdx];

      if (SCAD_KEYWORDS.has(word)) {
        pushSpan(start, i, "keyword");
        if (word === "include" || word === "use") {
          const lt = skipWsAndComments(text, i);
          if (text[lt] === "<") {
            const gt = text.indexOf(">", lt + 1);
            if (gt !== -1) {
              pushSpan(lt, gt + 1, "string");
              i = gt + 1;
            }
          }
        }
      } else if (word.startsWith("$")) {
        pushSpan(start, i, "parameter");
      } else if (SCAD_PRIMITIVES.has(word)) {
        pushSpan(start, i, "type");
      } else if (word in SCAD_BUILTINS) {
        pushSpan(start, i, SCAD_BUILTINS[word]!.category === "special_var" ? "enumMember" : "function");
      } else if (userCallables.has(word) || nextCh === "(") {
        pushSpan(start, i, "function");
      } else if (parenDepth > 0 && nextCh === "=" && text[nextIdx + 1] !== "=") {
        pushSpan(start, i, "parameter");
      } else {
        pushSpan(start, i, "variable");
      }
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }

    // Multi-char & single-char operators
    const two = text.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||") {
      pushSpan(i, i + 2, "operator");
      i += 2;
      continue;
    }
    if ("+-*/%^=<>!?:#%".includes(ch)) {
      pushSpan(i, i + 1, "operator");
      i++;
      continue;
    }

    i++;
  }

  rawTokens.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.char - b.char));
  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;
  let lastLine = -1;
  let lastEnd = -1;
  for (const tok of rawTokens) {
    if (tok.line > lastLine || tok.char >= lastEnd) {
      lastLine = tok.line;
      lastEnd = tok.char + tok.length;
      const deltaLine = tok.line - prevLine;
      const deltaChar = deltaLine === 0 ? tok.char - prevChar : tok.char;
      data.push(deltaLine, deltaChar, tok.length, tok.typeIndex, tok.modifier);
      prevLine = tok.line;
      prevChar = tok.char;
    }
  }
  return data;
}
