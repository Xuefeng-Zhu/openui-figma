import type { FigmaAPI, NativeFrame, NativeNode, NativePage } from "../figma-api";
import { saveStyle } from "./rollback";
import { imageIdKey, type ImageFills } from "./images";
import { descriptionKey, legibleText, solid, statementKey, type Activation, type FrameLayer, type PaintedLayer, type View } from "./view";

type Parent = NativeFrame | NativePage;
type Stretch = "row" | "column";
interface Mounted {
  node: NativeNode;
  signature?: string;
  scalar?: { slot: string; text: string };
  children: Map<string, Mounted>;
  stretch?: Stretch;
}

const regular: FontName = { family: "Inter", style: "Regular" };
const bold: FontName = { family: "Inter", style: "Bold" };
const italic: FontName = { family: "Inter", style: "Italic" };
const boldItalic: FontName = { family: "Inter", style: "Bold Italic" };
const fonts = new WeakMap<FigmaAPI, Promise<void>>();
const italicFonts = new WeakMap<FigmaAPI, Promise<void>>();

function loadFontPair(api: FigmaAPI, cache: WeakMap<FigmaAPI, Promise<void>>, pair: FontName[]): Promise<void> {
  const existing = cache.get(api);
  if (existing) return existing;
  const pending = Promise.all(pair.map((font) => api.loadFontAsync(font))).then(() => undefined, (error: unknown) => {
    cache.delete(api);
    throw error;
  });
  cache.set(api, pending);
  return pending;
}

export async function loadFonts(api: FigmaAPI, views: View[]) {
  function usesItalic(view: View): boolean {
    if (view.kind === "frame") return view.children.some(usesItalic);
    return view.kind === "text" && !!view.spans?.some(({ kind }) => kind === "italic");
  }
  await Promise.all([
    loadFontPair(api, fonts, [regular, bold]),
    views.some(usesItalic) ? loadFontPair(api, italicFonts, [italic, boldItalic]) : undefined,
  ]);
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

function styleFrame(node: NativeFrame, view: FrameLayer, stretch?: Stretch) {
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
  const parentStretchAxis = stretch === "row" ? "height" : stretch === "column" ? "width" : undefined;
  const primary = horizontal ? "width" : "height";
  const counter = horizontal ? "height" : "width";
  node.primaryAxisSizingMode = style[primary] === undefined && parentStretchAxis !== primary ? "AUTO" : "FIXED";
  node.counterAxisSizingMode = style[counter] === undefined && parentStretchAxis !== counter ? "AUTO" : "FIXED";
}

function applyStyle(images: ImageFills, mounted: Mounted, view: PaintedLayer, beforeWrite?: () => void) {
  const { node } = mounted;
  const signature = JSON.stringify([mounted.stretch, view.kind === "frame" ? { ...view, children: undefined } : view]);
  if (mounted.signature === signature) return;
  beforeWrite?.();
  node.name = view.name;
  node.visible = view.visible ?? (view.kind === "frame" ? view.style.visible : undefined) ?? true;
  node.setPluginData(descriptionKey, view.description ?? "");
  if (node.type === "FRAME" && view.kind === "frame") {
    node.setPluginData(statementKey, view.statementId ?? "");
    styleFrame(node, view, mounted.stretch);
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
    if (view.spans && view.text.length) {
      node.setRangeHyperlink(0, view.text.length, null);
      for (const span of view.spans) {
        if (span.kind === "link") node.setRangeHyperlink(span.start, span.end, { type: "URL", value: span.url });
        else {
          const font = span.kind === "bold" ? bold : view.bold ? boldItalic : italic;
          node.setRangeFontName(span.start, span.end, font);
        }
      }
    }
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
  update: (() => void)[];
  undo: (() => void)[];
  obsolete: NativeNode[];
}

// A resolved scalar reference can insert text ahead of an existing literal.
// Match the old subsequence before falling back to ordinal keys for typing.
function alignScalars(previous: Map<string, Mounted>, order: Map<string, View>) {
  if (order.size <= previous.size) return previous;
  const old = [...previous].filter(([, layer]) => layer.scalar);
  if (!old.length) return previous;
  const aligned = new Map(previous);
  for (const [key] of old) aligned.delete(key);
  let index = 0;
  for (const [key, view] of order) {
    if (view.kind !== "text" || view.scalarSlot === undefined) continue;
    const layer = old[index][1];
    if (layer.scalar?.slot !== view.scalarSlot || layer.scalar.text !== view.text) continue;
    aligned.set(key, layer);
    if (++index === old.length) return aligned;
  }
  return previous;
}

export function reconcile(
  context: ReconcileContext,
  parent: Parent,
  previous: Map<string, Mounted>,
  views: View[],
  background?: RGB,
  stretch?: Stretch,
): Map<string, Mounted> {
  const { api, images, loadImages, actions, created, update, undo, obsolete } = context;
  const occurrences = new Map<string, number>();
  const order = new Map<string, View>();
  for (const view of views) {
    const occurrence = occurrences.get(view.key) ?? 0;
    occurrences.set(view.key, occurrence + 1);
    order.set(JSON.stringify([view.key, occurrence]), view);
  }

  previous = alignScalars(previous, order);

  // Leave unrelated page content in place.
  let start = 0;
  if (parent.type === "PAGE") {
    const first = previous.values().next().value?.node;
    const existing = first && !first.removed ? parent.children.findIndex((child) => child.id === first.id) : -1;
    start = existing < 0 ? parent.children.length : existing;
  }

  const next = new Map<string, Mounted>();
  for (const [key, view] of order) {
    const existing = previous.get(key);
    let mounted: Mounted;
    if (view.kind === "retain") {
      if (!existing || existing.node.removed) continue;
      mounted = { ...existing };
      const { visible } = view;
      if (visible !== undefined && visible !== mounted.node.visible) {
        update.push(() => {
          const old = mounted.node.visible;
          undo.push(() => { mounted.node.visible = old; });
          mounted.node.visible = visible;
        });
        mounted.signature = undefined;
      }
    } else if (!existing || existing.node.removed || existing.node.type !== nodeTypes[view.kind]) {
      if (existing && !existing.node.removed) obsolete.push(existing.node);
      mounted = { node: create(api, view), children: new Map(), stretch };
      created.push(mounted.node);
      applyStyle(images, mounted, view.kind === "text" && background ? legibleText(view, background) : view);
    } else {
      mounted = { ...existing, stretch };
    }
    const index = next.size;
    update.push(() => {
      if (parent.children[start + index]?.id !== mounted.node.id) {
        if (mounted.node === existing?.node) {
          const old = parent.children.findIndex((child) => child.id === mounted.node.id);
          if (old >= 0) undo.push(() => parent.insertChild(old, mounted.node));
        }
        parent.insertChild(start + index, mounted.node);
      }
    });
    function align(value: NativeNode["layoutAlign"]) {
      const old = mounted.node.layoutAlign;
      if (mounted.node === existing?.node) undo.push(() => { mounted.node.layoutAlign = old; });
      mounted.node.layoutAlign = value;
    }
    if (view.kind !== "retain") {
      if (view.kind === "text" && view.scalarSlot !== undefined) {
        mounted.scalar = { slot: view.scalarSlot, text: view.text };
      }
      if (mounted.node === existing?.node) {
        if (existing.stretch && existing.stretch !== stretch) {
          update.push(() => align("INHERIT"));
        }
        const styled = view.kind === "text" && background ? legibleText(view, background) : view;
        update.push(() => applyStyle(images, mounted, styled, () => {
          const restore = saveStyle(existing.node);
          undo.push(() => {
            try { restore(); } catch (error) {
              existing.signature = undefined;
              throw error;
            }
          });
        }));
      }
      if (stretch && (mounted.node !== existing?.node || existing.stretch !== stretch)) {
        update.push(() => align("STRETCH"));
      }
      if (mounted.node.type === "FRAME" && view.kind === "frame") {
        if (view.activate) actions.set(mounted.node.id, view.activate);
        const childStretch = view.style.stretchChildren && view.style.layout !== "free" ? view.style.layout ?? "column" : undefined;
        mounted.children = reconcile(context, mounted.node, mounted.children, view.children, view.style.fill ?? background, childStretch);
      } else if (loadImages && mounted.node.type === "RECTANGLE" && view.kind === "rect" && view.image) {
        const { node } = mounted;
        const { src } = view.image;
        update.push(() => images.load(node, src));
      }
    }
    next.set(key, mounted);
  }
  for (const [key, mounted] of previous) {
    if (!next.has(key) && !mounted.node.removed) obsolete.push(mounted.node);
  }
  return next;
}
