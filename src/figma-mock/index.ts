import type {
  FigmaAPI, NativeEllipse, NativeFrame, NativeLine, NativeNode, NativePage,
  NativeRectangle, NativeText, NativeVector,
} from "../figma-api";

const defaultFont: FontName = { family: "Inter", style: "Regular" };
const fontKey = ({ family, style }: FontName) => `${family}/${style}`;
const pluginId = "1513361549067310042";
const pluginDataEncoder = new TextEncoder();

type MockParent = MockFrame | MockPage;
type MockScene = MockFrame | MockText | MockRectangle | MockEllipse | MockVector | MockLine;

class MockNode {
  removed = false;
  parent: MockParent | null = null;
  private readonly pluginData = new Map<string, string>();

  constructor(readonly api: FigmaMock, readonly id: string, public name: string) {}

  getPluginData(key: string): string {
    return this.pluginData.get(key) ?? "";
  }

  getPluginDataKeys(): string[] {
    return [...this.pluginData.keys()];
  }

  setPluginData(key: string, value: string): void {
    if (value && pluginDataEncoder.encode(pluginId + key + value).byteLength > 100_000) {
      throw new Error("Plugin data entries cannot exceed 100 kB");
    }
    if (value) this.pluginData.set(key, value);
    else this.pluginData.delete(key);
  }

  remove(): void {
    if (this.removed) return;
    if (this instanceof MockSceneNode && isMockScene(this)) {
      detach(this);
      this.api.stats.removed++;
    }
    this.removed = true;
  }
}

class MockSceneNode extends MockNode {
  x = 0;
  y = 0;
  width = 100;
  height = 100;
  opacity = 1;
  visible = true;
  layoutAlign: NativeNode["layoutAlign"] = "INHERIT";

  get absoluteBoundingBox(): Rect {
    let { x, y } = this;
    for (let parent = this.parent; parent instanceof MockFrame; parent = parent.parent) {
      x += parent.x;
      y += parent.y;
    }
    return { x, y, width: this.width, height: this.height };
  }

  resize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height < 0 ||
        (height === 0 && !(this instanceof MockLine))) {
      throw new Error(`Invalid node dimensions: ${width} × ${height}`);
    }
    this.width = width;
    this.height = height;
  }
}

class MockShape extends MockSceneNode {
  fills: readonly Paint[] = [];
  strokes: readonly Paint[] = [];
  effects: readonly Effect[] = [];
  strokeWeight = 1;
}

function moveChild(parent: MockParent, index: number, child: NativeNode): void {
  if (!(child instanceof MockSceneNode) || child.api !== parent.api || child.removed || parent.removed) {
    throw new Error("Cannot insert a foreign or removed node");
  }
  // Check the concrete classes before mutating either parent.
  if (!isMockScene(child)) throw new Error("Unsupported scene node");
  for (let ancestor: MockParent | null = parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor === child) throw new Error("Cannot insert a node into its own descendant");
  }
  if (!Number.isInteger(index) || index < 0 || index > parent.children.length) {
    throw new Error(`Invalid child index: ${index}`);
  }
  detach(child);
  parent.children.splice(index, 0, child);
  child.parent = parent;
}

function isMockScene(node: unknown): node is MockScene {
  return node instanceof MockFrame || node instanceof MockText || node instanceof MockRectangle ||
    node instanceof MockEllipse || node instanceof MockVector || node instanceof MockLine;
}

function detach(child: MockScene): void {
  if (!child.parent) return;
  const siblings = child.parent.children;
  siblings.splice(siblings.indexOf(child), 1);
  child.parent = null;
}

export class MockFrame extends MockShape implements NativeFrame {
  readonly type = "FRAME";
  readonly children: MockScene[] = [];
  cornerRadius = 0;
  layoutMode: NativeFrame["layoutMode"] = "NONE";
  layoutWrap: NativeFrame["layoutWrap"] = "NO_WRAP";
  primaryAxisSizingMode: NativeFrame["primaryAxisSizingMode"] = "FIXED";
  counterAxisSizingMode: NativeFrame["counterAxisSizingMode"] = "FIXED";
  primaryAxisAlignItems: NativeFrame["primaryAxisAlignItems"] = "MIN";
  counterAxisAlignItems: NativeFrame["counterAxisAlignItems"] = "MIN";
  itemSpacing = 0;
  counterAxisSpacing: number | null = null;
  paddingTop = 0;
  paddingRight = 0;
  paddingBottom = 0;
  paddingLeft = 0;
  clipsContent = true;

  appendChild(child: NativeNode): void { this.insertChild(this.children.length, child); }
  insertChild(index: number, child: NativeNode): void { moveChild(this, index, child); }
  override remove(): void {
    for (const child of [...this.children]) child.remove();
    super.remove();
  }
}

class MockText extends MockSceneNode implements NativeText {
  readonly type = "TEXT";
  fills: readonly Paint[] = [];
  textAutoResize: NativeText["textAutoResize"] = "WIDTH_AND_HEIGHT";
  textAlignHorizontal: NativeText["textAlignHorizontal"] = "LEFT";
  private font = { ...defaultFont };
  private size = 12;
  private content = "";
  private decoration: NativeText["textDecoration"] = "NONE";
  private readonly rangeFonts = new Map<number, FontName>();
  private readonly hyperlinks = new Map<number, HyperlinkTarget>();

  get fontName(): FontName { return this.font; }
  set fontName(font: FontName) {
    this.api.assertFontLoaded(font);
    this.font = { ...font };
    this.rangeFonts.clear();
  }
  get fontSize(): number { return this.size; }
  set fontSize(size: number) {
    this.api.assertFontLoaded(this.font);
    this.size = size;
  }
  get characters(): string { return this.content; }
  set characters(content: string) {
    this.api.assertFontLoaded(this.font);
    this.content = content;
  }
  get textDecoration(): NativeText["textDecoration"] { return this.decoration; }
  set textDecoration(decoration: NativeText["textDecoration"]) {
    this.api.assertFontLoaded(this.font);
    this.decoration = decoration;
  }

  setRangeFontName(start: number, end: number, font: FontName): void {
    this.api.assertFontLoaded(font);
    for (let i = start; i < end; i++) this.rangeFonts.set(i, font);
  }

  getRangeFontName(start: number, end: number): FontName | symbol {
    const font = this.rangeFonts.get(start) ?? this.font;
    for (let i = start + 1; i < end; i++) {
      if (fontKey(this.rangeFonts.get(i) ?? this.font) !== fontKey(font)) return Symbol.for("mixed");
    }
    return font;
  }

  setRangeHyperlink(start: number, end: number, hyperlink: HyperlinkTarget | null): void {
    for (let i = start; i < end; i++) {
      if (hyperlink) this.hyperlinks.set(i, hyperlink);
      else this.hyperlinks.delete(i);
    }
  }

  getRangeHyperlink(start: number, end: number): HyperlinkTarget | null | symbol {
    const hyperlink = this.hyperlinks.get(start);
    for (let i = start + 1; i < end; i++) {
      if (this.hyperlinks.get(i) !== hyperlink) return Symbol.for("mixed");
    }
    return hyperlink ?? null;
  }
}

class MockRectangle extends MockShape implements NativeRectangle {
  readonly type = "RECTANGLE";
  cornerRadius = 0;
}
class MockEllipse extends MockShape implements NativeEllipse {
  readonly type = "ELLIPSE";
  arcData: ArcData = { startingAngle: 0, endingAngle: 2 * Math.PI, innerRadius: 0 };
}
class MockVector extends MockShape implements NativeVector {
  readonly type = "VECTOR";
  vectorPaths: VectorPaths = [];
}
class MockLine extends MockShape implements NativeLine {
  readonly type = "LINE";
  override height = 0;
}

class MockPage extends MockNode implements NativePage {
  readonly type = "PAGE";
  private selected: MockScene[] = [];
  get selection(): MockScene[] {
    return this.selected.filter((node) => !node.removed);
  }
  set selection(nodes: readonly MockScene[]) {
    this.selected = [...nodes];
    if (this === this.api.currentPage) this.api.emit("selectionchange");
  }
  readonly children: MockScene[] = [];
  appendChild(child: NativeNode): void { this.insertChild(this.children.length, child); }
  insertChild(index: number, child: NativeNode): void { moveChild(this, index, child); }
  override remove(): void {
    if (this.removed) return;
    this.api.removePage(this);
    for (const child of [...this.children]) child.remove();
    super.remove();
  }
}

type MockEvent = "selectionchange" | "currentpagechange";

export class FigmaMock implements FigmaAPI {
  private readonly listeners = new Map<MockEvent, Set<() => void>>();
  readonly openedUrls: string[] = [];

  on(event: MockEvent, listener: () => void): void {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  emit(event: MockEvent): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  openExternal(url: string): void { this.openedUrls.push(url); }

  private nextId = 0;
  private readonly fonts = new Set<string>();
  private readonly images = new Map<string, string>();
  private readonly storage = new Map<string, unknown>();
  readonly clientStorage = {
    getAsync: async (key: string) => this.storage.get(key),
    setAsync: async (key: string, value: unknown) => { this.storage.set(key, value); },
  };
  readonly stats = { created: 0, removed: 0, fontLoads: [] as FontName[] };
  readonly root: { readonly type: "DOCUMENT"; readonly children: MockPage[] } = {
    type: "DOCUMENT", children: [],
  };
  currentPage: MockPage = this.createPage();
  readonly viewport = {
    lastZoom: [] as NativeNode[],
    scrollAndZoomIntoView(nodes: readonly NativeNode[]) {
      this.lastZoom = [...nodes];
    },
  };

  createPage(): MockPage {
    const page = new MockPage(this, this.id(), `Page ${this.root.children.length + 1}`);
    this.root.children.push(page);
    return page;
  }

  async setCurrentPageAsync(page: NativePage): Promise<void> {
    if (!(page instanceof MockPage) || page.api !== this || page.removed) {
      throw new Error("Cannot activate a foreign or removed page");
    }
    if (this.currentPage === page) return;
    this.currentPage = page;
    this.emit("currentpagechange");
    this.emit("selectionchange");
  }

  removePage(page: MockPage): void {
    const pages = this.root.children;
    if (pages.length === 1) throw new Error("Cannot remove the document's only page");
    pages.splice(pages.indexOf(page), 1);
    if (page === this.currentPage) this.currentPage = pages[0];
  }

  createFrame(): MockFrame { return this.create(MockFrame, "Frame"); }
  createText(): MockText { return this.create(MockText, "Text"); }
  createRectangle(): MockRectangle { return this.create(MockRectangle, "Rectangle"); }
  createEllipse(): MockEllipse { return this.create(MockEllipse, "Ellipse"); }
  createVector(): MockVector { return this.create(MockVector, "Vector"); }
  createLine(): MockLine { return this.create(MockLine, "Line"); }

  createImage(bytes: Uint8Array): Pick<Image, "hash"> {
    const key = bytes.join(",");
    const hash = this.images.get(key) ?? `mock-image-${this.images.size + 1}`;
    this.images.set(key, hash);
    return { hash };
  }

  async loadFontAsync(font: FontName): Promise<void> {
    this.stats.fontLoads.push({ ...font });
    await Promise.resolve();
    this.fonts.add(fontKey(font));
  }

  assertFontLoaded(font: FontName): void {
    if (!this.fonts.has(fontKey(font))) {
      throw new Error(`Cannot write to node with unloaded font "${font.family} ${font.style}"`);
    }
  }

  private id(): string { return `0:${++this.nextId}`; }

  private create<T extends MockScene>(
    Node: new (api: FigmaMock, id: string, name: string) => T,
    name: string,
  ): T {
    const node = new Node(this, this.id(), name);
    this.stats.created++;
    this.currentPage.appendChild(node);
    return node;
  }
}
