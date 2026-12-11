import type { FigmaAPI, NativeFrame, NativeNode, NativePage } from "../figma-api";
import { imageIdKey, type ImageFills } from "./images";
import { descriptionKey, legibleText, solid, statementKey, type Activation, type FrameLayer, type PaintedLayer, type View } from "./view";

type Parent = NativeFrame | NativePage;
interface Mounted {
  node: NativeNode;
  signature?: string;
  children: Map<string, Mounted>;
}

const regular: FontName = { family: "Inter", style: "Regular" };
const bold: FontName = { family: "Inter", style: "Bold" };
const fonts = new WeakMap<FigmaAPI, Promise<void>>();

export function loadFonts(api: FigmaAPI): Promise<void> {
  const existing = fonts.get(api);
  if (existing) return existing;
  const pending = Promise.all([api.loadFontAsync(regular), api.loadFontAsync(bold)])
    .then(() => undefined)
    .catch((error: unknown) => {
      fonts.delete(api);
      throw error;
    });
  fonts.set(api, pending);
  return pending;
}

const nodeTypes = { frame: "FRAME", text: "TEXT", rect: "RECTANGLE", ellipse: "ELLIPSE", vector: "VECTOR" };

function create(api: FigmaAPI, view: PaintedLayer): NativeNode {
  switch (view.kind) {
    case "frame": return api.createFrame();
    case "text": return api.createText();
    case "rect": return api.createRectangle();
    case "ellipse": return api.createEllipse();
    case "vector": return api.createVector();
  }
}

function styleFrame(node: NativeFrame, view: FrameLayer) {
  const { style } = view;
  const layout = style.layout === "row" ? "HORIZONTAL" : style.layout === "free" ? "NONE" : "VERTICAL";
  if (node.layoutMode === "HORIZONTAL" && node.layoutWrap === "WRAP" && layout !== "HORIZONTAL") {
    node.layoutWrap = "NO_WRAP";
  }
  node.layoutMode = layout;
  node.clipsContent = style.clip ?? false;
  node.fills = style.fill ? [solid(style.fill)] : [];
  node.strokes = style.stroke ? [solid(style.stroke)] : [];
  node.cornerRadius = style.radius ?? 0;

  if (style.width !== undefined || style.height !== undefined) {
    node.resize(style.width ?? Math.max(node.width, 0.01), style.height ?? Math.max(node.height, 0.01));
  }
  if (layout === "NONE") return;

  const horizontal = layout === "HORIZONTAL";
  const wrap = horizontal && !!style.wrap;
  if (horizontal) node.layoutWrap = wrap ? "WRAP" : "NO_WRAP";
  const [verticalPadding, horizontalPadding] = Array.isArray(style.padding)
    ? style.padding : [style.padding ?? 0, style.padding ?? 0];
  node.paddingTop = node.paddingBottom = verticalPadding;
  node.paddingLeft = node.paddingRight = horizontalPadding;
  node.itemSpacing = style.gap ?? 8;
  if (wrap) node.counterAxisSpacing = node.itemSpacing;
  node.primaryAxisAlignItems = style.justify ?? "MIN";
  node.counterAxisAlignItems = style.align === "BASELINE" && !horizontal ? "MIN" : style.align ?? "MIN";
  node.primaryAxisSizingMode = (horizontal ? style.width : style.height) === undefined ? "AUTO" : "FIXED";
  node.counterAxisSizingMode = (horizontal ? style.height : style.width) === undefined ? "AUTO" : "FIXED";
}

function applyStyle(images: ImageFills, mounted: Mounted, view: PaintedLayer) {
  const { node } = mounted;
  const signature = JSON.stringify(view.kind === "frame" ? { ...view, children: undefined } : view);
  if (mounted.signature === signature) return;
  node.name = view.name;
  node.visible = view.visible ?? (view.kind === "frame" ? view.style.visible : undefined) ?? true;
  node.setPluginData(descriptionKey, view.description ?? "");
  if (node.type === "FRAME" && view.kind === "frame") {
    node.setPluginData(statementKey, view.statementId ?? "");
    styleFrame(node, view);
  } else if (node.type === "TEXT" && view.kind === "text") {
    node.fontName = view.bold ? bold : regular;
    node.fontSize = view.size;
    node.fills = [solid(view.color)];
    node.textAlignHorizontal = view.align ?? "LEFT";
    node.textDecoration = view.strike ? "STRIKETHROUGH" : "NONE";
    if (view.width !== undefined) {
      node.textAutoResize = "HEIGHT";
      node.resize(view.width, Math.max(1, node.height));
    } else {
      node.textAutoResize = "WIDTH_AND_HEIGHT";
    }
    node.characters = view.text;
    // Changing characters can update the automatic layer name.
    node.name = view.name;
  } else if ((node.type === "RECTANGLE" || node.type === "ELLIPSE" || node.type === "VECTOR") &&
             (view.kind === "rect" || view.kind === "ellipse" || view.kind === "vector")) {
    node.fills = view.fill ? [solid(view.fill)] : [];
    node.strokes = view.stroke ? [solid(view.stroke)] : [];
    node.strokeWeight = view.strokeWeight ?? 1;
    node.opacity = view.opacity ?? 1;
    if (node.type === "VECTOR" && view.kind === "vector") {
      if (node.vectorPaths[0]?.data !== view.path) node.vectorPaths = [{ windingRule: "NONZERO", data: view.path }];
    } else if (node.type === "ELLIPSE" && view.kind === "ellipse") {
      node.arcData = view.arc ?? { startingAngle: 0, endingAngle: Math.PI * 2, innerRadius: 0 };
    } else if (node.type === "RECTANGLE" && view.kind === "rect") {
      node.cornerRadius = view.radius ?? 0;
      if (view.image) {
        images.paint(node, view.image, view.fill);
      } else {
        node.setPluginData(imageIdKey, "");
        node.setPluginData("imageAlt", "");
      }
    }
    if (view.position) {
      node.x = view.position.x;
      node.y = view.position.y;
    }
    if (view.geometry) {
      const { width, height, x, y } = view.geometry;
      if (node.width !== width || node.height !== height) node.resize(width, height);
      if (x !== undefined) node.x = x;
      if (y !== undefined) node.y = y;
    }
  }
  mounted.signature = signature;
}

interface ReconcileContext {
  api: FigmaAPI;
  images: ImageFills;
  loadImages: boolean;
  actions: Map<string, Activation>;
  created: NativeNode[];
}

export function reconcile(
  context: ReconcileContext,
  parent: Parent,
  previous: Map<string, Mounted>,
  views: View[],
  background?: RGB,
): Map<string, Mounted> {
  const { api, images, loadImages, actions, created } = context;
  const occurrences = new Map<string, number>();
  const order = new Map<string, View>();
  for (const view of views) {
    const occurrence = occurrences.get(view.key) ?? 0;
    occurrences.set(view.key, occurrence + 1);
    order.set(JSON.stringify([view.key, occurrence]), view);
  }

  // Leave unrelated page content in place.
  let start = 0;
  if (parent.type === "PAGE") {
    const first = previous.values().next().value?.node;
    const existing = first && !first.removed ? parent.children.findIndex((child) => child.id === first.id) : -1;
    start = existing < 0 ? parent.children.length : existing;
  }

  const next = new Map<string, Mounted>();
  for (const [key, view] of order) {
    let mounted = previous.get(key);
    if (view.kind === "retain") {
      if (!mounted || mounted.node.removed) continue;
      if (view.visible !== undefined && view.visible !== mounted.node.visible) {
        mounted.node.visible = view.visible;
        mounted.signature = undefined;
      }
    } else if (!mounted || mounted.node.removed || mounted.node.type !== nodeTypes[view.kind]) {
      if (mounted && !mounted.node.removed) mounted.node.remove();
      mounted = { node: create(api, view), children: new Map() };
      created.push(mounted.node);
    }
    const index = next.size;
    if (parent.children[start + index]?.id !== mounted.node.id) {
      parent.insertChild(start + index, mounted.node);
    }
    if (view.kind !== "retain") {
      applyStyle(images, mounted, view.kind === "text" && background ? legibleText(view, background) : view);
      if (mounted.node.type === "FRAME" && view.kind === "frame") {
        if (view.activate) actions.set(mounted.node.id, view.activate);
        mounted.children = reconcile(context, mounted.node, mounted.children, view.children, view.style.fill ?? background);
      } else if (loadImages && mounted.node.type === "RECTANGLE" && view.kind === "rect" && view.image) {
        images.load(mounted.node, view.image.src);
      }
    }
    next.set(key, mounted);
  }
  for (const [key, mounted] of previous) {
    if (!next.has(key) && !mounted.node.removed) mounted.node.remove();
  }
  return next;
}
