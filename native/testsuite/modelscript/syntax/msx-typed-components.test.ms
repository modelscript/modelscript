// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 tests: typed struct-prop PascalCase `.msx` components alongside classic `MsxProp?` components.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  MsxChild,
  MsxProp,
  VNode,
  msx,
  msxChild,
  msxProp,
  msxText,
  renderToString,
} from "@modelscript/std/ui";

struct LineItemProps {
  sku: String;
  qty: i32;
  active: bool;
}

struct PanelProps {
  title: String;
}

struct CardProps {
  heading: String;
  children: MsxChild?;
}

function unwrapOr(opt: String?, fallback: String): String {
  return opt if opt != null else fallback;
}

function LineItemRow(props: LineItemProps): VNode {
  let state = "on" if props.active else "off";
  let p = msxProp("data-sku", props.sku, msxProp("data-active", state, null));
  let qtyLabel: String = "3" if props.qty == 3 else "other";
  return msx("tr", p, msxChild(msx("td", null, msxChild(msxText(qtyLabel), null)), null));
}

function Panel(props: PanelProps, children: MsxChild?): VNode {
  let header = msx("h2", null, msxChild(msxText(props.title), null));
  return msx("section", null, msxChild(header, children));
}

function CardWithChildren(props: CardProps): VNode {
  let title = msx("h3", null, msxChild(msxText(props.heading), null));
  return msx("article", null, msxChild(title, props.children));
}

function Badge(props: MsxProp?, children: MsxChild?): VNode {
  let wrapper = msx("span", props, children);
  let label = unwrapOr(wrapper.getProp("label"), "default");
  return msx("span", msxProp("class", "badge", null), msxChild(msxText(label), children));
}

export function test_msx_typed_components(): i32 {
  arenaInit(4);
  let view = (
    <div>
      <LineItemRow sku="INV-1" qty={3} active={true} />
      <Panel title="Main"><p>"body"</p></Panel>
      <CardWithChildren heading="Info"><span>"child"</span></CardWithChildren>
      <Badge label="Classic" />
    </div>
  );
  let html = renderToString(view);
  let expected = "<div><tr data-sku=\"INV-1\" data-active=\"on\"><td>3</td></tr><section><h2>Main</h2><p>body</p></section><article><h3>Info</h3><span>child</span></article><span class=\"badge\">Classic</span></div>";
  if (html != expected) return 1;
  return 0;
}
