// SPDX-License-Identifier: AGPL-3.0-or-later
// CLI diagnostic explanation database for `msc explain <code>`.
// Covers parse errors (MSP0xxx), semantic/type errors (MSE0xxx), and lint warnings (MSW001-MSW018).
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function toUpperAsciiByte(c: u8): u8 {
  if (c >= ('a' as u8) && c <= ('z' as u8)) {
    return (c as i32 - 32) as u8;
  }
  return c;
}

function normalizeCodeEq(input: String, lit: u8*): bool {
  if (!input.isValid() || input.len <= 0) return false;
  let target = String.fromCString(lit as usize);
  if (input.len != target.len) return false;
  let n = input.len;
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      if (toUpperAsciiByte(input.data[i]) != target.data[i]) return false;
    }
  }
  return true;
}

function writeEntry(
  out: ByteBuffer,
  code: u8*,
  title: u8*,
  body: u8*,
  beforeCode: u8*,
  afterCode: u8*
): i32 {
  out.writeString(code);
  out.writeString(" -- " as u8*);
  out.writeString(title);
  out.writeString("\n\n" as u8*);
  out.writeString(body);
  out.writeString("\n\nBefore:\n  " as u8*);
  out.writeString(beforeCode);
  out.writeString("\n\nAfter:\n  " as u8*);
  out.writeString(afterCode);
  out.writeString("\n" as u8*);
  return 0;
}

function explainParse(code: String, out: ByteBuffer): i32 {
  if (normalizeCodeEq(code, "MSP0000" as u8*)) {
    return writeEntry(
      out,
      "MSP0000" as u8*,
      "Generic parse error" as u8*,
      "The parser encountered source text that does not match any valid ModelScript grammar rule." as u8*,
      "let = 42;" as u8*,
      "let x = 42;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0001" as u8*)) {
    return writeEntry(
      out,
      "MSP0001" as u8*,
      "Unexpected token" as u8*,
      "A token appeared where the grammar expected a different construct. Check for stray punctuation or misspelled keywords." as u8*,
      "function add(a: i32, , b: i32): i32 { return a + b; }" as u8*,
      "function add(a: i32, b: i32): i32 { return a + b; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0002" as u8*)) {
    return writeEntry(
      out,
      "MSP0002" as u8*,
      "Unexpected end of file" as u8*,
      "The file ended before the current declaration, block, or expression was closed." as u8*,
      "function f(): i32 { return 1;" as u8*,
      "function f(): i32 { return 1; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0003" as u8*)) {
    return writeEntry(
      out,
      "MSP0003" as u8*,
      "Missing closing delimiter" as u8*,
      "An opening '(', '[', or '{' does not have a matching closing delimiter before the end of the construct." as u8*,
      "if (x > 0 { return x; }" as u8*,
      "if (x > 0) { return x; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0004" as u8*)) {
    return writeEntry(
      out,
      "MSP0004" as u8*,
      "Missing semicolon" as u8*,
      "Statements and declarations in ModelScript must be terminated with ';'." as u8*,
      "let x: i32 = 1 let y: i32 = 2;" as u8*,
      "let x: i32 = 1; let y: i32 = 2;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0005" as u8*)) {
    return writeEntry(
      out,
      "MSP0005" as u8*,
      "Invalid literal" as u8*,
      "A numeric, character, or string literal is malformed or uses an unsupported prefix. Use backtick templates for string interpolation." as u8*,
      "let s = f\"hello {name}\";" as u8*,
      "let s = `hello ${name}`;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0006" as u8*)) {
    return writeEntry(
      out,
      "MSP0006" as u8*,
      "Expected identifier" as u8*,
      "A name was expected for a variable, function, field, or type declaration, but another token was found." as u8*,
      "function 123(): void {}" as u8*,
      "function helper(): void {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0007" as u8*)) {
    return writeEntry(
      out,
      "MSP0007" as u8*,
      "Expected type annotation" as u8*,
      "A ':' or 'as' introduced a type position, but no valid type syntax followed." as u8*,
      "let x: = 10;" as u8*,
      "let x: i32 = 10;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0008" as u8*)) {
    return writeEntry(
      out,
      "MSP0008" as u8*,
      "Expected expression" as u8*,
      "An operator, assignment, return statement, or argument list expected an expression operand." as u8*,
      "let x = 1 + ;" as u8*,
      "let x = 1 + 2;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0009" as u8*)) {
    return writeEntry(
      out,
      "MSP0009" as u8*,
      "Invalid declaration or modifier placement" as u8*,
      "A declaration keyword or modifier (such as 'export', 'private', or an attribute) is not allowed in this position." as u8*,
      "function f(): void { export let x = 1; }" as u8*,
      "export const x = 1; function f(): void {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSP0010" as u8*)) {
    return writeEntry(
      out,
      "MSP0010" as u8*,
      "Parse error limit reached" as u8*,
      "Too many syntax errors were encountered in a single file; recovery stopped to prevent cascading noise. Fix the earliest reported errors first." as u8*,
      "function f( { { { { ..." as u8*,
      "function f(): void {}" as u8*
    );
  }
  return -1;
}

function explainSemantic(code: String, out: ByteBuffer): i32 {
  if (normalizeCodeEq(code, "MSE0000" as u8*)) {
    return writeEntry(
      out,
      "MSE0000" as u8*,
      "Generic semantic error" as u8*,
      "The type checker rejected this construct due to a semantic rule violation." as u8*,
      "break;" as u8*,
      "while (cond) { break; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0001" as u8*)) {
    return writeEntry(
      out,
      "MSE0001" as u8*,
      "Unknown type" as u8*,
      "The referenced type name is not defined in scope or imported from another module." as u8*,
      "let x: Strng = \"hi\";" as u8*,
      "let x: String = \"hi\";" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0002" as u8*)) {
    return writeEntry(
      out,
      "MSE0002" as u8*,
      "Undefined identifier" as u8*,
      "A variable or constant name is used without a visible declaration in the current scope. Check for typos or missing imports." as u8*,
      "let count = 1; return coutn;" as u8*,
      "let count = 1; return count;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0003" as u8*)) {
    return writeEntry(
      out,
      "MSE0003" as u8*,
      "Undefined function" as u8*,
      "No function or method with this name is declared or imported in the current scope." as u8*,
      "let y = comupte(1);" as u8*,
      "let y = compute(1);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0004" as u8*)) {
    return writeEntry(
      out,
      "MSE0004" as u8*,
      "Argument type mismatch" as u8*,
      "An argument passed to a function or method does not match the parameter's declared type." as u8*,
      "function inc(x: i32): i32 { return x + 1; } inc(\"1\");" as u8*,
      "function inc(x: i32): i32 { return x + 1; } inc(1);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0005" as u8*)) {
    return writeEntry(
      out,
      "MSE0005" as u8*,
      "Arity mismatch" as u8*,
      "The number of arguments provided in a call does not match the callee's parameter list." as u8*,
      "function add(a: i32, b: i32): i32 { return a + b; } add(1);" as u8*,
      "function add(a: i32, b: i32): i32 { return a + b; } add(1, 2);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0006" as u8*)) {
    return writeEntry(
      out,
      "MSE0006" as u8*,
      "Type mismatch" as u8*,
      "The value's type is incompatible with the expected type in this binding, assignment, condition, or expression." as u8*,
      "let n: i32 = true;" as u8*,
      "let n: i32 = 1;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0007" as u8*)) {
    return writeEntry(
      out,
      "MSE0007" as u8*,
      "Return type mismatch" as u8*,
      "The expression returned from a function does not match the function's declared return type." as u8*,
      "function getId(): i32 { return \"abc\"; }" as u8*,
      "function getId(): i32 { return 42; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0008" as u8*)) {
    return writeEntry(
      out,
      "MSE0008" as u8*,
      "Invalid operator" as u8*,
      "The operator cannot be applied to operand values of the given type." as u8*,
      "let r = !42;" as u8*,
      "let r = !(42 == 0);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0009" as u8*)) {
    return writeEntry(
      out,
      "MSE0009" as u8*,
      "Invalid assignment target" as u8*,
      "The left-hand side of an assignment is not a mutable storage location (or is 'const'/'readonly')." as u8*,
      "const x = 1; x = 2;" as u8*,
      "let x = 1; x = 2;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0010" as u8*)) {
    return writeEntry(
      out,
      "MSE0010" as u8*,
      "Member access on non-struct type" as u8*,
      "Dot member access ('.field') was used on a primitive or type that has no fields or methods." as u8*,
      "let x: i32 = 5; let y = x.value;" as u8*,
      "let x: i32 = 5; let y = x;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0011" as u8*)) {
    return writeEntry(
      out,
      "MSE0011" as u8*,
      "Unknown field" as u8*,
      "The target struct or class does not define a field with this name. Check for typos." as u8*,
      "p.xCord" as u8*,
      "p.xCoord" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0012" as u8*)) {
    return writeEntry(
      out,
      "MSE0012" as u8*,
      "Cannot reassign SSA variable" as u8*,
      "An immutable SSA binding may only be assigned once. Introduce a new binding or use a mutable local." as u8*,
      "ssa x = 1; x = 2;" as u8*,
      "ssa x0 = 1; ssa x1 = 2;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0013" as u8*)) {
    return writeEntry(
      out,
      "MSE0013" as u8*,
      "SSA variable not dominated" as u8*,
      "An SSA variable is referenced on a control-flow path that does not pass through its definition." as u8*,
      "if (c) { ssa v = 1; } return v;" as u8*,
      "if (c) { return 1; } return 0;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0014" as u8*)) {
    return writeEntry(
      out,
      "MSE0014" as u8*,
      "Void function cannot return a value" as u8*,
      "Functions declared with return type 'void' must use bare 'return;' rather than returning an expression." as u8*,
      "function log(): void { return 0; }" as u8*,
      "function log(): void { return; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0015" as u8*)) {
    return writeEntry(
      out,
      "MSE0015" as u8*,
      "Missing return value" as u8*,
      "A non-void function has a control-flow path that exits without returning a value of the declared type." as u8*,
      "function abs(x: i32): i32 { if (x >= 0) return x; }" as u8*,
      "function abs(x: i32): i32 { if (x >= 0) return x; return -x; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0016" as u8*)) {
    return writeEntry(
      out,
      "MSE0016" as u8*,
      "Unknown branch target" as u8*,
      "A branch or jump references a block label that is not defined in the current function." as u8*,
      "br missing_lbl();" as u8*,
      "br exit_lbl(); exit_lbl(): return;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0017" as u8*)) {
    return writeEntry(
      out,
      "MSE0017" as u8*,
      "Branch argument count mismatch" as u8*,
      "A branch passes a different number of arguments than its target block label declares." as u8*,
      "br done(1, 2); done(x: i32): return x;" as u8*,
      "br done(1); done(x: i32): return x;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0018" as u8*)) {
    return writeEntry(
      out,
      "MSE0018" as u8*,
      "Requires constraint violated" as u8*,
      "A call or definition fails to satisfy a 'require' contract constraint checked at compile time." as u8*,
      "safeDiv(10, 0)" as u8*,
      "safeDiv(10, 2)" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0019" as u8*)) {
    return writeEntry(
      out,
      "MSE0019" as u8*,
      "Ontology consistency error" as u8*,
      "An ontology declaration or relation violates consistency rules (for example, a cycle or disjointness conflict)." as u8*,
      "ontology A extends B; ontology B extends A;" as u8*,
      "ontology A extends Base; ontology B extends Base;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0020" as u8*)) {
    return writeEntry(
      out,
      "MSE0020" as u8*,
      "Dependency injection wiring error" as u8*,
      "A required dependency could not be resolved or creates a circular injection graph." as u8*,
      "class Svc { @inject missing: UnknownDep; }" as u8*,
      "class Svc { @inject dep: RealDep; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0021" as u8*)) {
    return writeEntry(
      out,
      "MSE0021" as u8*,
      "Private or protected member access" as u8*,
      "This field or method is marked 'private' or 'protected' and cannot be accessed from the current scope." as u8*,
      "obj.secret" as u8*,
      "obj.getSecret()" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0022" as u8*)) {
    return writeEntry(
      out,
      "MSE0022" as u8*,
      "Member access on nullable type" as u8*,
      "The receiver has a nullable type ('T?'). Check for null or use optional chaining before accessing members." as u8*,
      "let n = user.name;" as u8*,
      "if (user != null) { let n = user.name; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0023" as u8*)) {
    return writeEntry(
      out,
      "MSE0023" as u8*,
      "Invalid method override" as u8*,
      "A method marked 'override' does not match any virtual/abstract method signature in its base class." as u8*,
      "override drawIt(): void {}" as u8*,
      "override draw(): void {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0024" as u8*)) {
    return writeEntry(
      out,
      "MSE0024" as u8*,
      "static_assert failed" as u8*,
      "A compile-time 'static_assert' condition evaluated to false." as u8*,
      "static_assert(sizeof(i32) == 8, \"bad width\");" as u8*,
      "static_assert(sizeof(i32) == 4, \"bad width\");" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0025" as u8*)) {
    return writeEntry(
      out,
      "MSE0025" as u8*,
      "static_assert condition is not constant" as u8*,
      "The condition of 'static_assert' must be evaluable at compile time without runtime inputs." as u8*,
      "static_assert(param > 0);" as u8*,
      "static_assert(LIMIT > 0);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0026" as u8*)) {
    return writeEntry(
      out,
      "MSE0026" as u8*,
      "Refinement predicate violated" as u8*,
      "A value does not satisfy the refinement predicate attached to its target type." as u8*,
      "let p: Positive = -1;" as u8*,
      "let p: Positive = 1;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0027" as u8*)) {
    return writeEntry(
      out,
      "MSE0027" as u8*,
      "Use of consumed (moved) value" as u8*,
      "A linear/affine value was already moved or consumed and cannot be used again." as u8*,
      "consume(tok); consume(tok);" as u8*,
      "consume(tok);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0028" as u8*)) {
    return writeEntry(
      out,
      "MSE0028" as u8*,
      "Unit dimension exponent overflow" as u8*,
      "A physical unit exponent exceeded the representable range during compile-time dimensional analysis." as u8*,
      "let bad = x * x * x * x * x * x * x * x * x;" as u8*,
      "let scaled: f64 = (x as f64) * ...;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSE0029" as u8*)) {
    return writeEntry(
      out,
      "MSE0029" as u8*,
      "Invalid alignment" as u8*,
      "Explicit memory alignment attributes must be a positive power of two (such as 1, 2, 4, 8, 16, or 32)." as u8*,
      "@align(6) struct S { x: i32; }" as u8*,
      "@align(8) struct S { x: i32; }" as u8*
    );
  }
  return -1;
}

function explainLint(code: String, out: ByteBuffer): i32 {
  if (normalizeCodeEq(code, "MSW001" as u8*)) {
    return writeEntry(
      out,
      "MSW001" as u8*,
      "Unused import (style, auto-fix)" as u8*,
      "An imported symbol is never referenced in this file. Remove it to keep dependencies clear." as u8*,
      "import { foo, bar } from \"./m\"; foo();" as u8*,
      "import { foo } from \"./m\"; foo();" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW002" as u8*)) {
    return writeEntry(
      out,
      "MSW002" as u8*,
      "Unreachable code (correctness)" as u8*,
      "A statement or switch arm follows an unconditional return, break, continue, or throw and can never execute." as u8*,
      "return 1; let x = 2;" as u8*,
      "return 1;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW003" as u8*)) {
    return writeEntry(
      out,
      "MSW003" as u8*,
      "Empty catch block (suspicious)" as u8*,
      "A catch block silently swallows errors. Handle the error or prefix the binding with '_' to mark it intentionally ignored." as u8*,
      "try { work(); } catch (e) {}" as u8*,
      "try { work(); } catch (_e) {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW004" as u8*)) {
    return writeEntry(
      out,
      "MSW004" as u8*,
      "Floating-point equality comparison (suspicious)" as u8*,
      "Direct '==' or '!=' on f32/f64 values is sensitive to rounding error. Compare the absolute difference against an epsilon." as u8*,
      "if (a == b) {}" as u8*,
      "if (abs(a - b) < 1e-6) {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW005" as u8*)) {
    return writeEntry(
      out,
      "MSW005" as u8*,
      "Prefer const (style, auto-fix)" as u8*,
      "This 'let' local is never reassigned after initialization. Declare it with 'const' to document immutability." as u8*,
      "let limit = 10;" as u8*,
      "const limit = 10;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW006" as u8*)) {
    return writeEntry(
      out,
      "MSW006" as u8*,
      "Redundant cast (style, auto-fix)" as u8*,
      "The expression already has the target type, so the 'as' cast has no effect." as u8*,
      "let x: i32 = (n as i32);" as u8*,
      "let x: i32 = n;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW007" as u8*)) {
    return writeEntry(
      out,
      "MSW007" as u8*,
      "Unused private member (style)" as u8*,
      "A private field or method is never read or called within its class. Remove it or prefix with '_'." as u8*,
      "class C { private unused: i32 = 0; }" as u8*,
      "class C {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW008" as u8*)) {
    return writeEntry(
      out,
      "MSW008" as u8*,
      "Shadowed local variable (suspicious)" as u8*,
      "A local variable in an inner block has the same name as an active outer binding, which can confuse readers." as u8*,
      "let x = 1; if (c) { let x = 2; }" as u8*,
      "let x = 1; if (c) { let innerX = 2; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW009" as u8*)) {
    return writeEntry(
      out,
      "MSW009" as u8*,
      "Self-assignment (correctness, auto-fix)" as u8*,
      "Assigning a variable or field to itself has no effect and often indicates a typo." as u8*,
      "this.count = this.count;" as u8*,
      "this.count = count;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW010" as u8*)) {
    return writeEntry(
      out,
      "MSW010" as u8*,
      "Identical if/else branches (suspicious)" as u8*,
      "Both branches of an 'if/else' statement execute identical code, usually indicating a copy-paste mistake." as u8*,
      "if (cond) { return 1; } else { return 1; }" as u8*,
      "if (cond) { return 1; } else { return 2; }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW011" as u8*)) {
    return writeEntry(
      out,
      "MSW011" as u8*,
      "Constant boolean condition (correctness)" as u8*,
      "A branch or loop condition is always 'true' or 'false'. Simplify the control flow." as u8*,
      "if (false) { deadCode(); }" as u8*,
      "// remove dead branch" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW012" as u8*)) {
    return writeEntry(
      out,
      "MSW012" as u8*,
      "Redundant boolean expression (style, auto-fix)" as u8*,
      "Comparing a boolean to 'true'/'false', double negation '!!x', or returning literal booleans in an if/else can be simplified." as u8*,
      "if (flag == true) { return true; } else { return false; }" as u8*,
      "return flag;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW013" as u8*)) {
    return writeEntry(
      out,
      "MSW013" as u8*,
      "Unsigned comparison tautology (correctness)" as u8*,
      "An unsigned integer is never negative, so checks like 'u >= 0' or 'u < 0' are always true or always false." as u8*,
      "if (u < 0) { handleNeg(); }" as u8*,
      "if (u == 0) { handleZero(); }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW014" as u8*)) {
    return writeEntry(
      out,
      "MSW014" as u8*,
      "Suspicious bitwise/comparison precedence (suspicious)" as u8*,
      "Comparison operators bind differently from bitwise operators; add parentheses to make intent unambiguous." as u8*,
      "if (flags & mask == 0) {}" as u8*,
      "if ((flags & mask) == 0) {}" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW015" as u8*)) {
    return writeEntry(
      out,
      "MSW015" as u8*,
      "Empty control-flow body (suspicious)" as u8*,
      "An 'if', 'else', 'while', or 'for' body is empty, which may be an unfinished block or stray semicolon." as u8*,
      "if (ready) {}" as u8*,
      "if (ready) { start(); }" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW016" as u8*)) {
    return writeEntry(
      out,
      "MSW016" as u8*,
      "Lossy narrowing cast (suspicious, --warn-strict)" as u8*,
      "Casting a wider integer to a narrower type without masking may silently truncate high bits." as u8*,
      "let b = wide as u8;" as u8*,
      "let b = (wide & 0xFF) as u8;" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW017" as u8*)) {
    return writeEntry(
      out,
      "MSW017" as u8*,
      "Ignored call return value (suspicious)" as u8*,
      "A non-void call result is discarded. Use the return value or assign it explicitly if discarding is intentional." as u8*,
      "parseInt(text);" as u8*,
      "let n = parseInt(text);" as u8*
    );
  }
  if (normalizeCodeEq(code, "MSW018" as u8*)) {
    return writeEntry(
      out,
      "MSW018" as u8*,
      "Needless clone or toString (perf)" as u8*,
      "Calling '.toString()' on a value that is already 'String', or '.clone()' on a temporary, wastes work." as u8*,
      "let copy = s.toString();" as u8*,
      "let copy = s;" as u8*
    );
  }
  return -1;
}

// Writes the explanation for `code` into `out`.
// Returns 0 for a known code, or 1 (with valid prefix guidance) for an unknown code.
export function explainCodeToBuffer(code: String, out: ByteBuffer): i32 {
  if (explainParse(code, out) == 0) return 0;
  if (explainSemantic(code, out) == 0) return 0;
  if (explainLint(code, out) == 0) return 0;

  out.writeString("error: unknown diagnostic code '" as u8*);
  if (code.isValid() && code.len > 0) {
    out.writeView(code);
  }
  out.writeString("'\nValid diagnostic code prefixes:\n" as u8*);
  out.writeString("  MSP0000-MSP0010  Parse and syntax errors\n" as u8*);
  out.writeString("  MSE0000-MSE0029  Semantic and type-check errors\n" as u8*);
  out.writeString("  MSW001-MSW018    Lint warnings\n" as u8*);
  out.writeString("Example: msc explain MSE0002\n" as u8*);
  return 1;
}

export function runCliExplain(code: String): i32 {
  let out = new ByteBuffer(512);
  let rc = explainCodeToBuffer(code, out);
  if (rc == 0) {
    print(out.data as usize, out.len as usize);
  } else {
    printError(out.data as usize, out.len as usize);
  }
  return rc;
}
