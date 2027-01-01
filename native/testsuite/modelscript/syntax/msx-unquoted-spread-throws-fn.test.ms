// SPDX-License-Identifier: AGPL-3.0-or-later
// Batch 2 Track 2A tests: `.msx` unquoted text, spread props on typed components,
// and throwing function type signatures `(A) => B throws E`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  MsxChild,
  VNode,
  msx,
  msxChild,
  msxProp,
  msxText,
  renderToString,
} from "@modelscript/std/ui";

struct InputProps {
  id: String;
  placeholder: String;
  disabled: bool;
}

function Input(props: InputProps): VNode {
  let p = msxProp(
    "id",
    props.id,
    msxProp(
      "placeholder",
      props.placeholder,
      msxProp("disabled", props.disabled, null)
    )
  );
  return msx("input", p, null);
}

function mightFail(x: i32): i32 throws Error {
  if (x < 0) {
    throw Error.withMessage(ErrorKind.InvalidInput, 7, String.fromCString("neg" as usize));
  }
  return x * 2;
}

function runCallback(cb: (i32) => i32 throws Error, x: i32): i32 throws Error {
  return cb(x);
}

export function test_msx_unquoted_and_spread(): i32 {
  arenaInit(4);
  let baseProps = InputProps {
    id: "email",
    placeholder: "you@example.com",
    disabled: false,
  };
  let msg: String = "Body";
  let view = (
    <div>
      <h1>Hello World</h1>
      <h2>"Quoted"</h2>
      <p>{msg}</p>
      <Input {...baseProps} disabled={true} />
    </div>
  );
  let html = renderToString(view);
  let expected = "<div><h1>Hello World</h1><h2>Quoted</h2><p>Body</p><input id=\"email\" placeholder=\"you@example.com\" disabled></div>";
  if (html != expected) return 1;
  return 0;
}

export function test_throwing_fn_type(): i32 {
  arenaInit(4);
  let okVal = 0;
  try {
    okVal = runCallback(mightFail, 21);
  } catch (_e) {
    return 1;
  }
  if (okVal != 42) return 2;

  let caught = false;
  try {
    let _bad = runCallback(mightFail, -5);
  } catch (e) {
    caught = e.code == 7;
  }
  if (!caught) return 3;
  return 0;
}

export function main(): i32 {
  let r1 = test_msx_unquoted_and_spread();
  if (r1 != 0) return r1;
  let r2 = test_throwing_fn_type();
  if (r2 != 0) return 10 + r2;
  return 0;
}
