// SPDX-License-Identifier: AGPL-3.0-or-later

// Core DSL APIs & Combinators
export * from "./dsl/index.js";

// Code Generation, Compilers & Rewriters
export * from "./codegen/index.js";

// Language Bindings (WASM / JS wrapper generator)
export * from "./bindings/javascript/index.js";

// Core Utilities & FileSystem Abstractions
export * as utils from "./utils/index.js";

// Browser-safe Cryptographic & Canonicalization Utilities (JCS, Base58, Multibase)
export { base58Decode, base58Encode, canonicalizeJcs, decodeMultibase, encodeMultibase } from "./utils/crypto.js";

import type { SyntaxNode } from "./utils/cst-facade.js";

// Language Tools (I18n, Semantic Diff)
export * from "./tools/index.js";

// Generalized CST Unparser & Surgical Patch Engine
export * from "./unparser/index.js";

// Lossless XML Concrete Syntax Tree, Streaming & Schema DSL
export * as xml from "./xml/index.js";

export type { SyntaxNode };

export type CSTNode = SyntaxNode;
