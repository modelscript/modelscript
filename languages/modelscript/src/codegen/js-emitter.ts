// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModuleGraph } from "../module-graph.js";
import type { ModelScriptCstNode } from "../queries.js";

/**
 * JavaScript code generator for ModelScript that lowers linear CST nodes
 * (including `struct` declarations and FLWOR comprehensions) into executable ES module code.
 */
export class JsEmitter {
  private indentLevel = 0;
  private varCounter = 0;

  /** Returns the current indentation whitespace prefix. */
  private indent(): string {
    return "  ".repeat(this.indentLevel);
  }

  /**
   * Recursively emits JavaScript source code for a ModelScript CST node.
   */
  emit(node: ModelScriptCstNode | null | undefined): string {
    if (!node) return "";

    switch (node.type) {
      case "SourceFile": {
        const statements: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child && child.type !== ";" && child.type !== "_EmptyStatement") {
            const code = this.emit(child);
            if (code.trim()) statements.push(code);
          }
        }
        return statements.join("\n");
      }

      // Unwrap transparent grammar wrapper nodes
      case "TopLevelDeclaration":
      case "Statement":
      case "Expression":
      case "PrimaryExpression": {
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child && child.type !== ";" && child.type !== "_EmptyStatement") {
            return this.emit(child);
          }
        }
        return "";
      }

      case "ImportDeclaration": {
        const specifiersNode = node.childForFieldName?.("specifiers");
        const sourceNode = node.childForFieldName?.("source");
        const specifiersText = specifiersNode ? this.emit(specifiersNode) : "{}";
        const sourceText = sourceNode ? sourceNode.text : '""';
        return `import ${specifiersText} from ${sourceText};`;
      }

      case "ExportListDeclaration": {
        const specifiersNode = node.childForFieldName?.("specifiers");
        const sourceNode = node.childForFieldName?.("source");
        const specifiersText = specifiersNode ? this.emit(specifiersNode) : "{}";
        if (sourceNode) {
          return `export ${specifiersText} from ${sourceNode.text};`;
        }
        return `export ${specifiersText};`;
      }

      case "DeclareFunctionDeclaration": {
        const name = node.childForFieldName?.("name")?.text || "fn";
        return `/* declare function ${name} */`;
      }

      case "ImportSpecifierList": {
        const specs: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "ImportSpecifier") {
            specs.push(this.emit(c));
          }
        }
        return `{ ${specs.join(", ")} }`;
      }

      case "ImportSpecifier": {
        const imported = node.childForFieldName?.("imported")?.text;
        const local = node.childForFieldName?.("local")?.text;
        const name = node.childForFieldName?.("name")?.text;
        if (imported && local) return `${imported} as ${local}`;
        return name || node.text;
      }

      case "StructDeclaration": {
        // Lower ModelScript struct into a JavaScript class with positional field constructor
        const isExported = !!node.childForFieldName?.("export");
        const name = node.childForFieldName?.("name")?.text || "AnonymousStruct";
        const fields: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child?.type === "StructField") {
            const fName = child.childForFieldName?.("name")?.text;
            if (fName) fields.push(fName);
          }
        }
        const prefix = isExported ? "export " : "";
        return `${prefix}class ${name} {\n${this.indent()}  constructor(${fields.join(", ")}) {\n${fields
          .map((f) => `${this.indent()}    this.${f} = ${f};`)
          .join("\n")}\n${this.indent()}  }\n${this.indent()}}`;
      }

      case "FunctionDeclaration": {
        const isExported = !!node.childForFieldName?.("export");
        const name = node.childForFieldName?.("name")?.text || "fn";
        const paramsNode = node.childForFieldName?.("parameters");
        const paramsText = paramsNode ? this.emit(paramsNode) : "";
        const bodyNode = node.childForFieldName?.("body");
        const bodyText = bodyNode ? this.emit(bodyNode) : "{}";
        return `${isExported ? "export " : ""}function ${name}(${paramsText}) ${bodyText}`;
      }

      case "ParameterList": {
        const params: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "Parameter") {
            params.push(this.emit(c));
          }
        }
        return params.join(", ");
      }

      case "Parameter": {
        return node.childForFieldName?.("name")?.text || "";
      }

      case "BlockStatement": {
        this.indentLevel++;
        const stmts: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child && child.type !== "{" && child.type !== "}") {
            const s = this.emit(child);
            if (s.trim()) stmts.push(`${this.indent()}${s}`);
          }
        }
        this.indentLevel--;
        return `{\n${stmts.join("\n")}\n${this.indent()}}`;
      }

      case "VariableDeclaration": {
        const isExported = !!node.childForFieldName?.("export");
        const name = node.childForFieldName?.("name")?.text || "";
        const valNode = node.childForFieldName?.("value");
        let isConst = false;
        for (let i = 0; i < node.childCount; i++) {
          if (node.child(i)?.text === "const") {
            isConst = true;
            break;
          }
        }
        const kw = isConst ? "const" : "let";
        const exp = isExported ? "export " : "";
        if (valNode) {
          return `${exp}${kw} ${name} = ${this.emit(valNode)};`;
        }
        return `${exp}let ${name};`;
      }

      case "AssignmentStatement": {
        const targetNode = node.childForFieldName?.("target");
        const op = node.childForFieldName?.("operator")?.text || "=";
        const valNode = node.childForFieldName?.("value");
        return `${this.emit(targetNode)} ${op} ${this.emit(valNode)};`;
      }

      case "ForUpdate": {
        const targetNode = node.childForFieldName?.("target");
        const op = node.childForFieldName?.("operator")?.text || "=";
        const valNode = node.childForFieldName?.("value");
        return `${this.emit(targetNode)} ${op} ${this.emit(valNode)}`;
      }

      case "ReturnStatement": {
        const valNode = node.childForFieldName?.("value");
        if (valNode) {
          return `return ${this.emit(valNode)};`;
        }
        return `return;`;
      }

      case "BreakStatement":
        return "break;";

      case "ContinueStatement":
        return "continue;";

      case "SwitchStatement": {
        const disc = this.emit(node.childForFieldName?.("discriminant"));
        const lines: string[] = [];
        lines.push(`switch (${disc}) {`);
        this.indentLevel++;
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "SwitchCase") {
            lines.push(this.emit(c));
          }
        }
        this.indentLevel--;
        lines.push(`${this.indent()}}`);
        return lines.join("\n");
      }

      case "SwitchCase": {
        const isDefault = node.child(0)?.text === "default";
        const testNode = isDefault ? null : node.childForFieldName?.("test");
        const header = testNode ? `${this.indent()}case ${this.emit(testNode)}:` : `${this.indent()}default:`;
        const stmts: string[] = [];
        this.indentLevel++;
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "Statement") {
            const s = this.emit(c);
            if (s.trim()) stmts.push(`${this.indent()}${s}`);
          }
        }
        this.indentLevel--;
        return stmts.length > 0 ? `${header}\n${stmts.join("\n")}` : header;
      }

      case "IfStatement": {
        const condNode = node.childForFieldName?.("condition");
        const consNode = node.childForFieldName?.("consequence");
        const altNode = node.childForFieldName?.("alternative");
        let res = `if (${this.emit(condNode)}) ${this.emit(consNode)}`;
        if (altNode) {
          res += ` else ${this.emit(altNode)}`;
        }
        return res;
      }

      case "WhileStatement": {
        const condNode = node.childForFieldName?.("condition");
        const bodyNode = node.childForFieldName?.("body");
        return `while (${this.emit(condNode)}) ${this.emit(bodyNode)}`;
      }

      case "ForStatement": {
        const initNode = node.childForFieldName?.("init");
        const condNode = node.childForFieldName?.("condition");
        const updateNode = node.childForFieldName?.("update");
        const bodyNode = node.childForFieldName?.("body");
        const initStr = initNode ? this.emit(initNode).replace(/;$/, "") : "";
        const condStr = condNode ? this.emit(condNode) : "";
        const updateStr = updateNode ? this.emit(updateNode).replace(/;$/, "") : "";
        return `for (${initStr}; ${condStr}; ${updateStr}) ${this.emit(bodyNode)}`;
      }

      case "ExpressionStatement": {
        const exprNode = node.childForFieldName?.("expression");
        return `${this.emit(exprNode)};`;
      }

      case "FLWORExpression": {
        return this.emitFLWOR(node);
      }

      case "TernaryExpression": {
        const cond = this.emit(node.childForFieldName?.("condition"));
        const cons = this.emit(node.childForFieldName?.("consequence"));
        const alt = this.emit(node.childForFieldName?.("alternative"));
        return `(${cond} ? ${cons} : ${alt})`;
      }

      case "AsExpression": {
        const expr = this.emit(node.childForFieldName?.("expression"));
        const t = node.childForFieldName?.("type")?.text?.trim();
        if (t === "i32" || t === "isize") return `((${expr}) | 0)`;
        if (t === "u32" || t === "usize") return `((${expr}) >>> 0)`;
        if (t === "i8") return `(((${expr}) << 24) >> 24)`;
        if (t === "u8") return `((${expr}) & 0xff)`;
        if (t === "i16") return `(((${expr}) << 16) >> 16)`;
        if (t === "u16") return `((${expr}) & 0xffff)`;
        if (t === "bool") return `Boolean(${expr})`;
        return `(${expr})`;
      }

      case "UpdateExpression": {
        const op = node.childForFieldName?.("operator")?.text || "++";
        const operand = this.emit(node.childForFieldName?.("operand"));
        const isPrefix = node.child(0)?.text === "++" || node.child(0)?.text === "--";
        return isPrefix ? `${op}${operand}` : `${operand}${op}`;
      }

      case "GenericCallExpression": {
        const callee = node.childForFieldName?.("callee")?.text || "load";
        const typeArg = node.childForFieldName?.("typeArg")?.text?.trim() || "i32";
        const argsNode = node.childForFieldName?.("arguments");
        const argsText = argsNode ? this.emit(argsNode) : "";
        return `__msx_${callee}("${typeArg}", ${argsText})`;
      }

      case "BinaryExpression": {
        const leftNode = node.childForFieldName?.("left");
        const opNode = node.childForFieldName?.("operator");
        const rightNode = node.childForFieldName?.("right");
        return `(${this.emit(leftNode)} ${opNode?.text || "+"} ${this.emit(rightNode)})`;
      }

      case "UnaryExpression": {
        const opNode = node.childForFieldName?.("operator");
        const operandNode = node.childForFieldName?.("operand");
        return `${opNode?.text || "!"}(${this.emit(operandNode)})`;
      }

      case "NewExpression": {
        const ctor = node.childForFieldName?.("constructor")?.text;
        const argsNode = node.childForFieldName?.("arguments");
        const argsText = argsNode ? this.emit(argsNode) : "";
        return `new ${ctor}(${argsText})`;
      }

      case "PostfixExpression": {
        const objNode = node.childForFieldName?.("object");
        const propNode = node.childForFieldName?.("property");
        if (objNode && propNode) {
          return `${this.emit(objNode)}.${propNode.text}`;
        }
        const calleeNode = node.childForFieldName?.("callee");
        const hasCallParen = node.children?.some((c) => c.type === "(" || c.text === "(");
        if (calleeNode && hasCallParen) {
          const argsNode = node.childForFieldName?.("arguments");
          const argsText = argsNode ? this.emit(argsNode) : "";
          return `${this.emit(calleeNode)}(${argsText})`;
        }
        const arrNode = node.childForFieldName?.("array");
        const idxNode = node.childForFieldName?.("index");
        if (arrNode && idxNode) {
          return `${this.emit(arrNode)}[${this.emit(idxNode)}]`;
        }
        return node.text;
      }

      case "ArgumentList": {
        const args: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "Argument") {
            args.push(this.emit(c));
          }
        }
        return args.join(", ");
      }

      case "Argument": {
        const val = node.childForFieldName?.("value");
        return val ? this.emit(val) : node.text;
      }

      case "ArrayLiteral": {
        const elems: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "Expression") {
            elems.push(this.emit(c));
          }
        }
        return `[${elems.join(", ")}]`;
      }

      case "ObjectLiteral": {
        const fields: string[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "ObjectField") {
            const key = c.childForFieldName?.("key")?.text;
            const val = c.childForFieldName?.("value");
            const shorthand = c.childForFieldName?.("shorthand")?.text;
            if (key && val) {
              fields.push(`${key}: ${this.emit(val)}`);
            } else if (shorthand) {
              fields.push(shorthand);
            }
          }
        }
        return `{ ${fields.join(", ")} }`;
      }

      case "ParenthesizedExpression": {
        const expr = node.childForFieldName?.("expression");
        return `(${this.emit(expr)})`;
      }

      case "IDENTIFIER":
      case "NUMBER":
      case "STRING":
      case "BOOLEAN": {
        return node.text;
      }

      default:
        return node.text || "";
    }
  }

  /**
   * Lowers a `FLWORExpression` (`for ... let ... where ... order by ... return ...`)
   * into an immediately-invoked arrow function (IIFE) that collects, filters, sorts,
   * and maps query results into an array.
   */
  private emitFLWOR(node: ModelScriptCstNode): string {
    const forClauses: ModelScriptCstNode[] = [];
    const letClauses: ModelScriptCstNode[] = [];
    let whereClause: ModelScriptCstNode | null = null;
    let orderByClause: ModelScriptCstNode | null = null;
    let returnClause: ModelScriptCstNode | null = null;

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (!child) continue;
      if (child.type === "ForClause") forClauses.push(child);
      else if (child.type === "LetClause") letClauses.push(child);
      else if (child.type === "WhereClause") whereClause = child;
      else if (child.type === "OrderByClause") orderByClause = child;
      else if (child.type === "ReturnClause") returnClause = child;
    }

    const resVar = `__res_${this.varCounter++}`;
    let code = "(() => {\n";
    code += `  const ${resVar} = [];\n`;

    // Nest for loops
    let loopsOpen = 0;
    for (const fc of forClauses) {
      const v = fc.childForFieldName?.("variable")?.text;
      const coll = this.emit(fc.childForFieldName?.("collection"));
      code += `  for (const ${v} of (${coll} || [])) {\n`;
      loopsOpen++;
    }

    // Let bindings
    for (const lc of letClauses) {
      const v = lc.childForFieldName?.("variable")?.text;
      const val = this.emit(lc.childForFieldName?.("value"));
      code += `    const ${v} = ${val};\n`;
    }

    // Where condition
    let whereOpen = false;
    if (whereClause) {
      const cond = this.emit(whereClause.childForFieldName?.("condition"));
      code += `    if (${cond}) {\n`;
      whereOpen = true;
    }

    // Order by or direct return
    const returnVal = this.emit(returnClause?.childForFieldName?.("value"));
    if (orderByClause) {
      const crit = this.emit(orderByClause.childForFieldName?.("criteria"));
      code += `      ${resVar}.push({ __criteria: ${crit}, __val: ${returnVal} });\n`;
    } else {
      code += `      ${resVar}.push(${returnVal});\n`;
    }

    if (whereOpen) {
      code += `    }\n`;
    }

    while (loopsOpen > 0) {
      code += `  }\n`;
      loopsOpen--;
    }

    if (orderByClause) {
      const dir = orderByClause.childForFieldName?.("direction")?.text || "asc";
      const isDesc = dir.startsWith("desc");
      if (isDesc) {
        code += `  ${resVar}.sort((a, b) => (b.__criteria > a.__criteria ? 1 : b.__criteria < a.__criteria ? -1 : 0));\n`;
      } else {
        code += `  ${resVar}.sort((a, b) => (a.__criteria > b.__criteria ? 1 : a.__criteria < b.__criteria ? -1 : 0));\n`;
      }
      code += `  return ${resVar}.map(i => i.__val);\n`;
    } else {
      code += `  return ${resVar};\n`;
    }

    code += `})()`;
    return code;
  }

  /**
   * Bundles a multi-file `ModuleGraph` into a single executable ES module string,
   * isolating non-entry module scopes in IIFEs and wiring imports/re-exports.
   */
  emitProject(graph: ModuleGraph): string {
    const chunks: string[] = [];

    for (const mod of graph.modules) {
      const isEntry = mod.id === graph.entryId;
      const bodyLines: string[] = [];

      // Bind imported symbols from dependency module objects
      for (const [localName, target] of mod.resolvedImports) {
        const srcMod = graph.byId.get(target.moduleId);
        if (!srcMod) continue;
        // Find which exported name on srcMod points to target
        let exportedKey = target.localName;
        for (const [expName, expTarget] of srcMod.resolvedExports) {
          if (expTarget.moduleId === target.moduleId && expTarget.localName === target.localName) {
            exportedKey = expName;
            break;
          }
        }
        bodyLines.push(`const ${localName} = __mod_${srcMod.prefix}.${exportedKey};`);
      }

      for (let i = 0; i < mod.rootNode.childCount; i++) {
        const child = mod.rootNode.child(i);
        if (!child || child.type === ";" || child.type === "_EmptyStatement") continue;
        const inner = child.type === "TopLevelDeclaration" ? child.child(0) : child;
        if (!inner) continue;
        if (inner.type === "ImportDeclaration" || inner.type === "ExportListDeclaration") {
          continue;
        }
        let emitted = this.emit(child);
        if (!isEntry && emitted.startsWith("export ")) {
          emitted = emitted.slice("export ".length);
        }
        if (emitted.trim()) bodyLines.push(emitted);
      }

      if (!isEntry) {
        const exportEntries: string[] = [];
        for (const [expName, target] of mod.resolvedExports) {
          if (target.moduleId === mod.id) {
            exportEntries.push(expName === target.localName ? expName : `${expName}: ${target.localName}`);
          } else {
            const srcMod = graph.byId.get(target.moduleId);
            if (srcMod) {
              exportEntries.push(`${expName}: __mod_${srcMod.prefix}.${target.localName}`);
            }
          }
        }
        chunks.push(
          `const __mod_${mod.prefix} = (() => {\n${bodyLines.map((l) => `  ${l}`).join("\n")}\n  return { ${exportEntries.join(", ")} };\n})();`,
        );
      } else {
        chunks.push(bodyLines.join("\n"));
        // Emit explicit re-exports on entry module if any
        for (const re of mod.reexports) {
          if (re.resolvedModuleId) {
            const srcMod = graph.byId.get(re.resolvedModuleId);
            if (srcMod) {
              chunks.push(`export const ${re.exportedName} = __mod_${srcMod.prefix}.${re.importedName};`);
            }
          }
        }
      }
    }

    return chunks.join("\n\n");
  }
}
