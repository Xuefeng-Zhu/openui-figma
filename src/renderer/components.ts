import { isElementNode, type ElementNode } from "@openuidev/lang-core";
import { elementFrame, label, pendingComponent, type Palette, type View } from "./view";

export function componentView(element: ElementNode, key: string, palette: Palette): View {
  function slot(name: string): View[] {
    const value = element.props[name];
    const values = Array.isArray(value) ? value : [value];
    return values.filter(isElementNode).map((child, index) =>
      componentView(child, JSON.stringify([name, child.statementId ?? child.componentId ?? index]), palette),
    );
  }
  switch (element.typeName) {
    case pendingComponent:
      return elementFrame(key, element, [label("Status", "Loading…", palette.secondary)], {
        width: 130, padding: 10, fill: palette.muted, radius: 8,
      });
    case "Stack":
      return elementFrame(key, element, slot("children"), { layout: element.props.direction === "row" ? "row" : "column" });
    case "TextContent":
      return elementFrame(key, element, [label("Text", String(element.props.text ?? ""), palette.text)], {});
    default:
      return elementFrame(key, element, ([] as View[]).concat(...Object.keys(element.props).map(slot)), {});
  }
}
