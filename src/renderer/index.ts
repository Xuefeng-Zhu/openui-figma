import type { ElementNode } from "@openuidev/lang-core";
import type { FigmaAPI, NativeFrame, NativePage } from "../figma-api";
import type { FigmaLibrary } from "../figma-library";
import { componentView, type ComponentOptions } from "./components";
import { loadFonts, reconcile } from "./reconcile";
import { frame, themes, type Activation, type Theme } from "./view";

export interface RenderOptions extends Pick<ComponentOptions, "actions" | "fieldErrors"> {
  theme?: Theme;
  streaming?: boolean;
}

export class FigmaRenderer {
  private layers: ReturnType<typeof reconcile> = new Map();
  private readonly activations = new Map<string, Activation>();
  private pending = Promise.resolve();

  constructor(
    private readonly api: FigmaAPI,
    private readonly page: NativePage = api.currentPage,
    private readonly library?: FigmaLibrary,
  ) {}

  get canvas(): NativeFrame | null {
    const node = this.layers.values().next().value?.node;
    return node?.type === "FRAME" && !node.removed ? node : null;
  }

  actionFor(nodeId: string): Activation | undefined {
    return this.activations.get(nodeId);
  }

  render(root: ElementNode | null, { theme = "light", streaming = false, ...components }: RenderOptions = {}): Promise<NativeFrame | null> {
    const update = this.pending.then(async () => {
      if (streaming && !root) return null;
      const palette = themes[theme];
      if (root) await loadFonts(this.api);
      const children = root ? [componentView(root, root.statementId ?? root.componentId ?? "root", palette, undefined, { ...components, library: this.library })] : [];
      const views = root ? [
        frame("canvas", children, { fill: palette.canvas, padding: 24, radius: 16 }, "OpenUI"),
      ] : [];
      this.activations.clear();
      this.layers = reconcile(this.api, this.page, this.layers, views, this.activations);
      return this.canvas;
    });
    this.pending = update.then(() => undefined, () => undefined);
    return update;
  }
}
