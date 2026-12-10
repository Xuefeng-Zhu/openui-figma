import type { ElementNode } from "@openuidev/lang-core";
import type { FigmaAPI, NativeFrame, NativePage } from "../figma-api";
import { componentView } from "./components";
import { loadFonts, reconcile } from "./reconcile";
import { frame, themes, type Theme } from "./view";

export interface RenderOptions {
  theme?: Theme;
  streaming?: boolean;
}

export class FigmaRenderer {
  private layers: ReturnType<typeof reconcile> = new Map();
  private pending = Promise.resolve();

  constructor(private readonly api: FigmaAPI, private readonly page: NativePage = api.currentPage) {}

  render(root: ElementNode | null, { theme = "light", streaming = false }: RenderOptions = {}): Promise<NativeFrame | null> {
    const update = this.pending.then(async () => {
      if (streaming && !root) return null;
      const palette = themes[theme];
      if (root) await loadFonts(this.api);
      const children = root ? [componentView(root, root.statementId ?? root.componentId ?? "root", palette)] : [];
      const views = root ? [
        frame("canvas", children, { fill: palette.canvas, padding: 24, radius: 16 }, "OpenUI"),
      ] : [];
      this.layers = reconcile(this.api, this.page, this.layers, views, streaming);
      const node = this.layers.values().next().value?.node;
      return node?.type === "FRAME" ? node : null;
    });
    this.pending = update.then(() => undefined, () => undefined);
    return update;
  }
}
