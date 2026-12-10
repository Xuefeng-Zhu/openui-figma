import type { FigmaMock } from "../src/figma-mock";

type MockScene = ReturnType<FigmaMock["createFrame"]>["children"][number];

const round = (value: number) => +value.toFixed(3);
const rgb = (color: RGB) => "#" + [color.r, color.g, color.b]
  .map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("");
const paints = (items: readonly Paint[]) => items.map((paint) =>
  paint.type === "SOLID" ? rgb(paint.color) : paint.type,
).join(",");

export function serialize(nodes: readonly MockScene[]): string {
  function visit(node: MockScene, depth: number): string[] {
    const attrs: string[] = [];
    const data = node.getPluginDataKeys().sort().map((key) => `${key}=${JSON.stringify(node.getPluginData(key))}`);
    attrs.push(...data);
    if ("fills" in node && node.fills.length) attrs.push(`fill=${paints(node.fills)}`);
    if ("strokes" in node && node.strokes.length) attrs.push(`stroke=${paints(node.strokes)}/${node.strokeWeight}`);
    if ("cornerRadius" in node && node.cornerRadius) attrs.push(`radius=${node.cornerRadius}`);
    if (node.x || node.y) attrs.push(`xy=${round(node.x)},${round(node.y)}`);
    if (!node.visible) attrs.push("hidden");
    if (node.opacity !== 1) attrs.push(`opacity=${node.opacity}`);
    if (node.type === "TEXT") {
      attrs.push(`${node.fontName.family}/${node.fontName.style} ${node.fontSize}px`);
      if (node.textAutoResize === "HEIGHT") attrs.push(`width=${node.width}`);
      if (node.textAlignHorizontal !== "LEFT") attrs.push(node.textAlignHorizontal);
      if (typeof node.textDecoration === "string" && node.textDecoration !== "NONE") attrs.push(node.textDecoration);
      attrs.push(JSON.stringify(node.characters));
    } else if (node.type === "FRAME") {
      const horizontal = node.layoutMode === "HORIZONTAL";
      const widthFixed = horizontal ? node.primaryAxisSizingMode === "FIXED" : node.counterAxisSizingMode === "FIXED";
      const heightFixed = horizontal ? node.counterAxisSizingMode === "FIXED" : node.primaryAxisSizingMode === "FIXED";
      attrs.push(`${node.layoutMode} ${widthFixed ? round(node.width) : "hug"}x${heightFixed ? round(node.height) : "hug"}`);
      if (node.layoutMode !== "NONE") {
        if (node.paddingTop || node.paddingRight) attrs.push(`padding=${node.paddingTop},${node.paddingRight}`);
        attrs.push(`gap=${node.itemSpacing}`);
        if (node.layoutWrap === "WRAP") attrs.push(`wrap=${node.counterAxisSpacing}`);
        if (node.counterAxisAlignItems !== "MIN" || node.primaryAxisAlignItems !== "MIN") {
          attrs.push(`align=${node.counterAxisAlignItems}/${node.primaryAxisAlignItems}`);
        }
      }
      if (node.clipsContent) attrs.push("clip");
    } else if (node.type === "VECTOR") {
      for (const path of node.vectorPaths) attrs.push(`path=${path.data}`);
    } else {
      attrs.push(`${round(node.width)}x${round(node.height)}`);
      if (node.type === "ELLIPSE") {
        const { startingAngle, endingAngle, innerRadius } = node.arcData;
        if (startingAngle || endingAngle !== 2 * Math.PI || innerRadius) {
          attrs.push(`arc=${round(startingAngle)},${round(endingAngle)},${round(innerRadius)}`);
        }
      }
    }
    const line = `${"  ".repeat(depth)}${node.type} ${JSON.stringify(node.name)} ${attrs.join(" ")}`.trimEnd();
    return node.type === "FRAME" ? [line, ...node.children.flatMap((child) => visit(child, depth + 1))] : [line];
  }
  return nodes.flatMap((node) => visit(node, 0)).join("\n");
}
