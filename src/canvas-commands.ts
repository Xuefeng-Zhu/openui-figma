import { statementKey } from "./renderer/view";

export const canvasKey = "openuiCanvas";

function isCanvas(node: BaseNode): node is FrameNode {
  return node.type === "FRAME" && node.parent?.type === "PAGE" && (
    node.getPluginData(canvasKey) === "1" ||
    // Phase 1 canvases predate the marker but have a statement ID on the root component.
    (node.name === "OpenUI" && node.children.some((child) => !!child.getPluginData(statementKey)))
  );
}

export function findCanvas(page: PageNode, currentId?: string): FrameNode | undefined {
  if (page.selection.length === 1) {
    for (let node: BaseNode | null = page.selection[0]; node && node !== page; node = node.parent) {
      if (isCanvas(node)) return node;
    }
  }
  const canvases = page.children.filter(isCanvas);
  return canvases.find((canvas) => canvas.id === currentId) ?? canvases[canvases.length - 1];
}

// Previous sessions may contain hand-edited work. Leave it in place and start
// to the right of all managed frames, regardless of their layer order.
export function nextCanvasOrigin(page: PageNode): { x: number; y: number } | undefined {
  let origin: { x: number; y: number } | undefined;
  for (const node of page.children) {
    if (!isCanvas(node)) continue;
    const bounds = node.absoluteBoundingBox ?? node;
    const x = bounds.x + bounds.width + 32;
    if (!origin || x > origin.x) origin = { x, y: bounds.y };
  }
  return origin;
}

export function selectionOrigin(selection: readonly SceneNode[]): { x: number; y: number } | undefined {
  let origin: { x: number; y: number } | undefined;
  for (const node of selection) {
    const bounds = node.absoluteBoundingBox;
    if (!bounds) continue;
    origin = origin ? { x: Math.min(bounds.x, origin.x), y: Math.min(bounds.y, origin.y) } :
      { x: bounds.x, y: bounds.y };
  }
  return origin;
}

export function stripPluginData(node: SceneNode) {
  for (const key of node.getPluginDataKeys()) node.setPluginData(key, "");
  if ("children" in node) {
    for (const child of node.children) stripPluginData(child);
  }
}
