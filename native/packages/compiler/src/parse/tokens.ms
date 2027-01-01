// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical token and operator kind constants (`TK_*`).

export const TK_EOF: i32 = 0;
export const TK_IDENT: i32 = 1;
export const TK_INT: i32 = 2;
export const TK_STR: i32 = 3;
export const TK_FLOAT: i32 = 4;
export const TK_FN: i32 = 10;       // fn | function
export const TK_STRUCT: i32 = 11;   // struct | class
export const TK_LET: i32 = 12;      // let | const
export const TK_IF: i32 = 13;
export const TK_ELSE: i32 = 14;
export const TK_WHILE: i32 = 15;
export const TK_RETURN: i32 = 16;
export const TK_TRUE: i32 = 17;
export const TK_FALSE: i32 = 18;
export const TK_AS: i32 = 19;
export const TK_EXPORT: i32 = 20;
export const TK_IMPORT: i32 = 21;
export const TK_FROM: i32 = 22;
export const TK_DECLARE: i32 = 23;
export const TK_BREAK: i32 = 24;
export const TK_CONTINUE: i32 = 25;
export const TK_METACLASS: i32 = 26;
export const TK_ENTITY: i32 = 27;
export const TK_FOR: i32 = 28;
export const TK_IR: i32 = 29;
export const TK_JUMP: i32 = 43;
export const TK_SWITCH: i32 = 44;
export const TK_CASE: i32 = 45;
export const TK_DEFAULT: i32 = 46;
export const TK_IN: i32 = 47;
export const TK_IS: i32 = 48;
export const TK_LPAREN: i32 = 30;
export const TK_RPAREN: i32 = 31;
export const TK_LBRACE: i32 = 32;
export const TK_RBRACE: i32 = 33;
export const TK_LBRACKET: i32 = 34;
export const TK_RBRACKET: i32 = 35;
export const TK_COMMA: i32 = 36;
export const TK_COLON: i32 = 37;
export const TK_SEMI: i32 = 38;
export const TK_DOT: i32 = 39;
export const TK_AT: i32 = 40;
export const TK_QUESTION: i32 = 41;
export const TK_PLUS: i32 = 50;
export const TK_MINUS: i32 = 51;
export const TK_STAR: i32 = 52;
export const TK_SLASH: i32 = 53;
export const TK_PERCENT: i32 = 54;
export const TK_EQ: i32 = 55;        // =
export const TK_EQEQ: i32 = 56;      // ==
export const TK_NEQ: i32 = 57;       // !=
export const TK_LT: i32 = 58;        // <
export const TK_LTE: i32 = 59;       // <=
export const TK_GT: i32 = 60;        // >
export const TK_GTE: i32 = 61;       // >=
export const TK_ANDAND: i32 = 62;    // &&
export const TK_OROR: i32 = 63;      // ||
export const TK_AMP: i32 = 64;       // &
export const TK_PIPE: i32 = 65;      // |
export const TK_SHL: i32 = 66;       // <<
export const TK_SHR: i32 = 67;       // >>
export const TK_TILDE: i32 = 68;     // ~
export const TK_BANG: i32 = 69;      // !
export const TK_PLUSEQ: i32 = 70;    // +=
export const TK_MINUSEQ: i32 = 71;   // -=
export const TK_CARET: i32 = 72;     // ^
export const TK_STAREQ: i32 = 73;    // *=
export const TK_SLASHEQ: i32 = 74;   // /=
export const TK_PERCENTEQ: i32 = 75; // %=
export const TK_AMPEQ: i32 = 76;     // &=
export const TK_PIPEEQ: i32 = 77;    // |=
export const TK_CARETEQ: i32 = 78;   // ^=
export const TK_PLUSPLUS: i32 = 79;  // ++
export const TK_MINUSMINUS: i32 = 80;// --
export const TK_DOTDOT: i32 = 81;    // ..
export const TK_QMARK_DOT: i32 = 82; // ?.
export const TK_QMARK_QMARK: i32 = 83;// ??
export const TK_DOTDOTDOT: i32 = 84; // ...
export const TK_ARROW: i32 = 85;     // =>
export const TK_SHLEQ: i32 = 86;     // <<=
export const TK_SHREQ: i32 = 87;     // >>=
export const TK_ANDANDEQ: i32 = 88;  // &&=
export const TK_OROREQ: i32 = 89;    // ||=
export const TK_QMARK_QMARKEQ: i32 = 90; // ??=

// Modal template literal token kinds (disjoint from TK_* 0..90 and LEX_KW_BASE 100+).
export const TOK_TMPL_NO_SUB: i32 = 91; // `plain`
export const TOK_TMPL_HEAD: i32 = 92;   // `...${
export const TOK_TMPL_MID: i32 = 93;    // }...${
export const TOK_TMPL_TAIL: i32 = 94;   // }...`

// Julia-parity broadcast-assign, linear-solve, postfix prime, and macro splice tokens.
export const TK_DOTEQ: i32 = 42;        // .=
export const TK_DOTPLUSEQ: i32 = 49;    // .+=
export const TK_DOTMINUSEQ: i32 = 95;   // .-=
export const TK_DOTSTAREQ: i32 = 96;    // .*=
export const TK_DOTSLASHEQ: i32 = 97;   // ./=
export const TK_BACKSLASH: i32 = 98;    // \
export const TK_PRIME: i32 = 99;        // '
export const TK_DOLLAR: i32 = 8;        // $
export const TK_DOLLAR_DOTS: i32 = 9;   // $...
