// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module lints/cst-lints
 *
 * Tier-1 native WebAssembly `CompilerLint` rules for Industry Foundation Classes (IFC).
 *
 * These rules are transpiled directly to AssemblyScript and compiled into
 * `@modelscript/ifc` WASM hooks via `@modelscript/dsl`'s `buildParser`, executing
 * directly over the arena-native linear-memory CST (`CodeGraph`).
 */

import type { CodeGraph, CompilerLint, u16, u32 } from "@modelscript/dsl";

interface IfcLintNodeIds {
  IfcFile: u16;
  HeaderSection: u16;
  HeaderEntity: u16;
  DataSection: u16;
  EntityInstance: u16;
  SimpleRecord: u16;
  ParameterList: u16;
  ListValue: u16;
  STRING: u16;
  REAL: u16;
  INTEGER: u16;
}

/**
 * Returns the `n`-th (0-based) named parameter node inside a `ParameterList` CST node,
 * skipping anonymous `,` separators, or `0` if fewer than `index + 1` arguments exist.
 */
function getParamAt(db: CodeGraph, paramListNode: u32, index: u32, $: IfcLintNodeIds): u32 {
  if (paramListNode == 0) return 0;
  let cur = db.ast.getFirstChild(paramListNode);
  let pos: u32 = 0;
  while (cur != 0) {
    const t = db.ast.getType(cur);
    if (t != 0 && !db.ast.textEquals(cur, ",")) {
      if (t == $.ParameterList) {
        let sub = db.ast.getFirstChild(cur);
        while (sub != 0) {
          if (!db.ast.textEquals(sub, ",")) {
            if (pos == index) return sub;
            pos++;
          }
          sub = db.ast.getNextSibling(sub);
        }
      } else {
        if (pos == index) return cur;
        pos++;
      }
    }
    cur = db.ast.getNextSibling(cur);
  }
  return 0;
}

/**
 * Tier-1 arena-native WASM `CompilerLint` rules for IFC SPF documents.
 */
export const allIfcCstLints: Record<string, CompilerLint<keyof IfcLintNodeIds>> = {
  /**
   * IFC1002: Missing mandatory `ISO-10303-21;` opening header tag.
   */
  missingIsoHeader: {
    nodes: ["HeaderSection"],
    severity: "error",
    code: 1002,
    message: () => "IFC exchange file is missing mandatory opening tag 'ISO-10303-21;'.",
    fixes: [
      {
        title: "Insert 'ISO-10303-21;' opening tag",
        kind: "quickfix",
        isPreferred: true,
        generateEdit: (_db, _node, _$, ctx) => {
          if (!ctx) return null;
          return {
            startOffset: ctx.startOffset,
            endOffset: ctx.startOffset,
            newText: "ISO-10303-21;\n",
          };
        },
      },
    ],
    query: (db: CodeGraph, node: u32) => {
      const isoTag = db.ast.getChildByFieldId(node, "isoTag");
      if (isoTag == 0 || db.ast.getByteLength(isoTag) == 0) {
        db.diagnostic(node);
      }
    },
  },

  /**
   * IFC1003: Missing mandatory `END-ISO-10303-21;` closing trailer tag.
   */
  missingIsoTrailer: {
    nodes: ["IfcFile"],
    severity: "error",
    code: 1003,
    message: () => "IFC exchange file is missing mandatory closing tag 'END-ISO-10303-21;'.",
    fixes: [
      {
        title: "Append 'END-ISO-10303-21;' closing tag",
        kind: "quickfix",
        isPreferred: true,
        generateEdit: (_db, _node, _$, ctx) => {
          if (!ctx) return null;
          return {
            startOffset: ctx.endOffset,
            endOffset: ctx.endOffset,
            newText: "\nEND-ISO-10303-21;",
          };
        },
      },
    ],
    query: (db: CodeGraph, node: u32) => {
      const trailer = db.ast.getChildByFieldId(node, "trailer");
      if (trailer == 0 || db.ast.getByteLength(trailer) == 0) {
        db.diagnostic(node);
      }
    },
  },

  /**
   * IFC1004: Missing mandatory `FILE_SCHEMA` header declaration.
   */
  missingFileSchema: {
    nodes: ["HeaderSection"],
    severity: "error",
    code: 1004,
    message: () => "IFC HEADER section is missing mandatory 'FILE_SCHEMA' declaration.",
    fixes: [
      {
        title: "Insert FILE_SCHEMA(('IFC4'));",
        kind: "quickfix",
        isPreferred: true,
        generateEdit: (_db, _node, _$, ctx) => {
          if (!ctx) return null;
          const endSecIdx = ctx.text.toUpperCase().lastIndexOf("ENDSEC;");
          const insertAt = endSecIdx >= 0 ? ctx.startOffset + endSecIdx : ctx.endOffset;
          return {
            startOffset: insertAt,
            endOffset: insertAt,
            newText: "FILE_SCHEMA(('IFC4'));\n",
          };
        },
      },
    ],
    query: (db: CodeGraph, node: u32) => {
      let foundSchema = false;
      for (const h of db.ast.getChildrenByFieldId(node, "headerEntity")) {
        const kw = db.ast.getChildByFieldId(h, "keyword");
        if (kw != 0 && db.ast.textEquals(kw, "FILE_SCHEMA")) {
          foundSchema = true;
        }
      }
      if (!foundSchema) {
        db.diagnostic(node);
      }
    },
  },

  /**
   * IFC1005: Unsupported `FILE_SCHEMA` version (expected IFC2X3, IFC4, or IFC4X3*).
   */
  unsupportedIfcSchema: {
    nodes: ["HeaderEntity"],
    severity: "error",
    code: 1005,
    message: (target) => `Unsupported IFC schema ${target.text}; expected 'IFC2X3', 'IFC4', or 'IFC4X3*'.`,
    query: (db: CodeGraph, node: u32, $) => {
      const kw = db.ast.getChildByFieldId(node, "keyword");
      if (kw == 0 || !db.ast.textEquals(kw, "FILE_SCHEMA")) return;
      const params = db.ast.getChildByFieldId(node, "parameters");
      if (params == 0) return;

      let cur = db.ast.getFirstChild(params);
      while (cur != 0) {
        if (db.ast.getType(cur) == $.ListValue) {
          let inner = db.ast.getFirstChild(cur);
          while (inner != 0) {
            if (db.ast.getType(inner) == $.ParameterList) {
              let item = db.ast.getFirstChild(inner);
              while (item != 0) {
                if (db.ast.getType(item) == $.STRING) {
                  if (
                    !db.ast.startsWith(item, "'IFC2X3") &&
                    !db.ast.startsWith(item, "'IFC4") &&
                    !db.ast.startsWith(item, "'ifc2x3") &&
                    !db.ast.startsWith(item, "'ifc4")
                  ) {
                    db.diagnostic(item);
                  }
                }
                item = db.ast.getNextSibling(item);
              }
            }
            inner = db.ast.getNextSibling(inner);
          }
        }
        cur = db.ast.getNextSibling(cur);
      }
    },
  },

  /**
   * IFC4004: EXPRESS WHERE `IfcExtrudedAreaSolid.ValidExtrusionDepth` (`Depth > 0`).
   */
  positiveExtrusionDepth: {
    nodes: ["SimpleRecord"],
    severity: "error",
    code: 4004,
    message: () => "EXPRESS WHERE rule 'IfcExtrudedAreaSolid.ValidExtrusionDepth' violated: Depth must be > 0.",
    query: (db: CodeGraph, node: u32, $) => {
      const kw = db.ast.getChildByFieldId(node, "keyword");
      if (kw == 0 || !db.ast.textEquals(kw, "IFCEXTRUDEDAREASOLID")) return;
      const params = db.ast.getChildByFieldId(node, "parameters");
      const depthNode = getParamAt(db, params, 3, $);
      if (depthNode == 0) return;
      const dt = db.ast.getType(depthNode);
      if (dt == $.REAL || dt == $.INTEGER) {
        if (db.ast.parseReal(depthNode) <= 0.0) {
          db.diagnostic(depthNode);
        }
      }
    },
  },

  /**
   * IFC4004: EXPRESS WHERE `IfcRectangleProfileDef.PositiveDimensions` (`XDim > 0`, `YDim > 0`).
   */
  positiveRectangleProfileDims: {
    nodes: ["SimpleRecord"],
    severity: "error",
    code: 4004,
    message: () =>
      "EXPRESS WHERE rule 'IfcRectangleProfileDef.PositiveDimensions' violated: XDim and YDim must be > 0.",
    query: (db: CodeGraph, node: u32, $) => {
      const kw = db.ast.getChildByFieldId(node, "keyword");
      if (kw == 0 || !db.ast.textEquals(kw, "IFCRECTANGLEPROFILEDEF")) return;
      const params = db.ast.getChildByFieldId(node, "parameters");
      const xNode = getParamAt(db, params, 3, $);
      const yNode = getParamAt(db, params, 4, $);
      if (xNode != 0) {
        const xt = db.ast.getType(xNode);
        if ((xt == $.REAL || xt == $.INTEGER) && db.ast.parseReal(xNode) <= 0.0) {
          db.diagnostic(xNode);
        }
      }
      if (yNode != 0) {
        const yt = db.ast.getType(yNode);
        if ((yt == $.REAL || yt == $.INTEGER) && db.ast.parseReal(yNode) <= 0.0) {
          db.diagnostic(yNode);
        }
      }
    },
  },

  /**
   * IFC4004: EXPRESS WHERE `IfcCircleProfileDef.PositiveRadius` (`Radius > 0`).
   */
  positiveCircleProfileRadius: {
    nodes: ["SimpleRecord"],
    severity: "error",
    code: 4004,
    message: () => "EXPRESS WHERE rule 'IfcCircleProfileDef.PositiveRadius' violated: Radius must be > 0.",
    query: (db: CodeGraph, node: u32, $) => {
      const kw = db.ast.getChildByFieldId(node, "keyword");
      if (kw == 0 || !db.ast.textEquals(kw, "IFCCIRCLEPROFILEDEF")) return;
      const params = db.ast.getChildByFieldId(node, "parameters");
      const rNode = getParamAt(db, params, 3, $);
      if (rNode == 0) return;
      const rt = db.ast.getType(rNode);
      if (rt == $.REAL || rt == $.INTEGER) {
        if (db.ast.parseReal(rNode) <= 0.0) {
          db.diagnostic(rNode);
        }
      }
    },
  },
};
