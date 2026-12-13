import type { NativeNode } from "../figma-api";
import { imageIdKey } from "./images";
import { descriptionKey, statementKey } from "./view";

function properties<T, K extends keyof T>(node: T, keys: K[]) {
  const saved = keys.map((key) => [key, node[key]] as const);
  return () => {
    for (const [key, value] of saved) {
      // Figma's mixed sentinel is read-only.
      if (typeof value !== "symbol" && node[key] !== value) node[key] = value;
    }
  };
}

// Capture live values, including changes made by the designer since the last paint.
// Only retained nodes with a changed style need a snapshot.
export function saveStyle(node: NativeNode) {
  const { width, height, name, visible } = node;
  const data = [descriptionKey, statementKey, imageIdKey, "imageAlt"]
    .map((key) => [key, node.getPluginData(key)] as const);
  const restore: (() => void)[] = [];
  if (node.type === "TEXT") {
    restore.push(properties(node, ["fontName", "fontSize", "characters", "textAlignHorizontal", "textDecoration", "fills", "textAutoResize"]));
    const spans = node.getStyledTextSegments?.(["fontName", "hyperlink"]);
    if (spans) restore.push(() => {
      for (const span of spans) {
        node.setRangeFontName(span.start, span.end, span.fontName);
        node.setRangeHyperlink(span.start, span.end, span.hyperlink);
      }
    });
  } else if (node.type === "FRAME") {
    restore.push(properties(node, ["layoutMode", "clipsContent", "fills", "strokes", "cornerRadius"]));
    if (node.layoutMode === "HORIZONTAL") restore.push(properties(node, ["layoutWrap", "counterAxisSpacing"]));
    if (node.layoutMode !== "NONE") restore.push(properties(node, [
      "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "itemSpacing",
      "primaryAxisAlignItems", "counterAxisAlignItems", "primaryAxisSizingMode", "counterAxisSizingMode",
    ]));
  } else {
    if (node.type === "RECTANGLE") restore.push(properties(node, ["cornerRadius"]));
    if (node.type === "VECTOR") restore.push(properties(node, ["vectorPaths"]));
    if (node.type === "ELLIPSE") restore.push(properties(node, ["arcData"]));
    restore.push(properties(node, ["fills", "strokes", "strokeWeight", "opacity", "x", "y"]));
  }
  return () => {
    if (node.width !== width || node.height !== height) node.resize(width, height);
    for (const apply of restore) apply();
    node.visible = visible;
    node.name = name;
    for (const [key, value] of data) {
      if (node.getPluginData(key) !== value) node.setPluginData(key, value);
    }
  };
}
