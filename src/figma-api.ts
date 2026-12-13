type NamedNode = Pick<BaseNode, "id" | "name" | "removed" | "remove" | "getPluginData" | "setPluginData" | "getPluginDataKeys">;
type Geometry = Pick<RectangleNode, "x" | "y" | "width" | "height" | "resize" | "opacity" | "visible" | "layoutAlign">;
type Paints = Pick<RectangleNode, "fills" | "strokes" | "strokeWeight" | "effects">;
type FrameLayout = Pick<FrameNode,
  "layoutMode" | "layoutWrap" | "primaryAxisSizingMode" | "counterAxisSizingMode" |
  "primaryAxisAlignItems" | "counterAxisAlignItems" | "itemSpacing" | "counterAxisSpacing" |
  "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft" | "clipsContent"
>;

// A live page can also contain layer types that this renderer never creates.
type Child = Pick<SceneNode, "id" | "type">;

interface Children {
  readonly children: readonly Child[];
  appendChild(child: Child): void;
  insertChild(index: number, child: Child): void;
}

export type NativeFrame = NamedNode & Geometry & Paints & FrameLayout & Children &
  Pick<FrameNode, "type" | "cornerRadius">;
export type NativeText = NamedNode & Geometry & Partial<Pick<TextNode, "getStyledTextSegments">> &
  Pick<TextNode, "type" | "fills" | "fontName" | "fontSize" | "characters" | "textAutoResize" |
    "textAlignHorizontal" | "textDecoration" | "setRangeFontName" | "setRangeHyperlink">;
export type NativeRectangle = NamedNode & Geometry & Paints & Pick<RectangleNode, "type" | "cornerRadius">;
export type NativeEllipse = NamedNode & Geometry & Paints & Pick<EllipseNode, "type" | "arcData">;
export type NativeVector = NamedNode & Geometry & Paints & Pick<VectorNode, "type" | "vectorPaths">;
export type NativeLine = NamedNode & Geometry & Paints & Pick<LineNode, "type">;
export type NativePage = NamedNode & Children & Pick<PageNode, "type">;

export type NativeNode = NativeFrame | NativeText | NativeRectangle | NativeEllipse | NativeVector | NativeLine;

export interface FigmaAPI extends Pick<PluginAPI, "loadFontAsync"> {
  readonly currentPage: NativePage;
  readonly root: Pick<DocumentNode, "type"> & { readonly children: readonly NativePage[] };
  readonly viewport: { scrollAndZoomIntoView(nodes: readonly Pick<BaseNode, "id">[]): void };
  setCurrentPageAsync(page: NativePage): Promise<void>;
  createPage(): NativePage;
  createFrame(): NativeFrame;
  createText(): NativeText;
  createRectangle(): NativeRectangle;
  createEllipse(): NativeEllipse;
  createVector(): NativeVector;
  createLine(): NativeLine;
  createImage(data: Uint8Array): Pick<Image, "hash">;
}

type Assert<T extends true> = T;
export type PluginAPIIsCompatible = Assert<PluginAPI extends FigmaAPI ? true : false>;
